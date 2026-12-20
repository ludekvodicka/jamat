import { z } from 'zod'
import type { AppOperationMap } from '../../../lib-orchestrator/clientApi/appOperationMap'
import type { RemoteControlStepResult } from '../../../lib-orchestrator/remoteControl/remoteControlApi.types'
import { RemoteControlOutcome } from '../../../lib-orchestrator/remoteControl/remoteControlOutcome'
import type { RemoteControlRegistry, RemoteControlRunContext } from '../../../lib-orchestrator/remoteControl/remoteControlRegistry'
import { RemoteControlZod } from '../../../lib-orchestrator/remoteControl/remoteControlSchemas'
import { SessionLimits } from '../../../lib-orchestrator/sessionManager/sessionLimits'
import { SessionTitle } from '../../../lib-orchestrator/sessionManager/records/sessionTitle'
import type { SessionInfo, SessionsOpResult, WorktreeResultDto, WorktreeResultsFilter } from '../../../lib-orchestrator/sessionManager/sessionManagerApi.types'
import { ErrorText } from '../../../lib-orchestrator/shared/errorText'
import type { PlanWatchesPort, TicketLogReader, TicketOpened, TicketOpener, TicketOpenRequest, TicketOpenWake } from '../../../lib-orchestrator/snapins/builtInSnapinsView'
import type { AttemptPhase, PlanWatchPhase, TicketAttemptActionDto, TicketAttemptDto, TicketAttemptsAnswer } from '../../../lib-orchestrator/snapins/snapinsApi.types'
import type { PlanFileAttempt } from '../../../lib-orchestrator/snapins/snapinsManager'
import type { CommitActionRunRow } from '../../../lib-orchestrator/versioning/commitActions'
import { AttemptProjection } from './attemptProjection'
import type { TicketCloser } from './sessionTicketCloser'
import type { TicketPlanOpener } from './ticketPlanOpener'

export interface TicketWakeDeps {
  watches: Pick<PlanWatchesPort, 'set' | 'clear' | 'get'>
  watchSeen(itemKey: string): readonly string[]
  watchPhases(itemKey: string): Readonly<Record<string, AttemptPhase>>
  attempts(itemKey: string): PlanFileAttempt[]
  worktreeResults(filter: WorktreeResultsFilter): Promise<SessionsOpResult<{ results: WorktreeResultDto[] }>>
  commitRuns(sessionId: string): CommitActionRunRow[]
  sessions(): readonly Pick<SessionInfo, 'sessionId' | 'kind' | 'title' | 'ticket'>[]
  cliCommand(): string
}

/**
 * `tickets.open`: the Tickets source's explicit open, the one entry the CLI and agents use (D1),
 * with automatic wake registration for the calling local agent session.
 * `tickets.attempts`: every attempt of a ticket by URL, oldest first, plus its active wake watch.
 * `tickets.close`: runs a continued ticket session's pending ticket close after test confirmation (D11).
 * `tickets.log`: a ticket session's action log.
 * `tickets.planProgress`: the plan counts the session toolbar shows (D16).
 * `tickets.openPlan`: resolves a session's plan file for FileViewer, or opens the Tickets snap-in filtered to that plan.
 * `tickets.ticketUrl`: the web address of one ticket, which the session toolbar opens in the browser.
 */
export class TicketsOperations {
  private static readonly defaultWatchPhasesConst: readonly PlanWatchPhase[] = ['review', 'waiting', 'blocked']
  private readonly opener: TicketOpener
  private readonly log: TicketLogReader
  private readonly planOpener: Pick<TicketPlanOpener, 'open'> | null
  private readonly closer: TicketCloser | null
  private readonly wake: TicketWakeDeps | null

  constructor(
    opener: TicketOpener,
    log: TicketLogReader,
    planOpener?: Pick<TicketPlanOpener, 'open'>,
    closer?: TicketCloser,
    wake?: TicketWakeDeps,
  ) {
    this.opener = opener
    this.log = log
    this.planOpener = planOpener ?? null
    this.closer = closer ?? null
    this.wake = wake ?? null
  }

  register(registry: Pick<RemoteControlRegistry, 'registrar'>): void {
    const op = registry.registrar<AppOperationMap>()
    op('tickets.open', {
      kind: 'write',
      description: 'Open a ticket session by its ticket URL: resolve the ticket, bind its project, and start its session at once in its own '
        + 'worktree (or the working copy), with the prompt of its stage and the agent of its work spec; answer the live session of the same stage '
        + 'instead of a second one. stage, isolation, agent, model and effort apply to this session only. Optional wake names the calling local agent '
        + 'session to wake on review, waiting, blocked or end, or false to disable.',
      input: z.strictObject({
        url: RemoteControlZod.text(2_048),
        stage: z.enum(['plan', 'plan-coop', 'implement'], { error: 'stage must be plan, plan-coop or implement' }).optional(),
        isolation: z.enum(['wt', 'wc'], { error: 'isolation must be wt or wc' }).optional(),
        agent: z.enum(['claude', 'codex', 'antigravity'], { error: 'agent must be claude, codex or antigravity' }).optional(),
        model: RemoteControlZod.text(200).optional(),
        effort: RemoteControlZod.text(40).optional(),
        parentSessionId: RemoteControlZod.text(128).optional(),
        wake: z.union([z.literal(false), z.strictObject({ sessionId: RemoteControlZod.text(128) })]).optional(),
      }),
      run: async (body, context) => this.open(body, context),
    })
    op('tickets.attempts', {
      kind: 'read',
      description: 'List every attempt of the ticket named by url, oldest first, with phase, attemptPhase, result, revisions, commit actions and active wake watch.',
      input: z.strictObject({ url: RemoteControlZod.text(2_048) }),
      run: async (body) => this.attempts(body.url),
    })
    op('tickets.close', {
      kind: 'write',
      description: "Run a continued ticket session's pending ticket close after the person confirms the test.",
      input: z.strictObject({ session: RemoteControlZod.sessionSelector }),
      run: async (body) => this.closer
        ? RemoteControlOutcome.of(await this.closer.close(body.session), (code) =>
          code === 'not-found' ? 'not-found' : code === 'ambiguous' ? 'invalid-request' : 'operation-failed')
        : { ok: false, error: { code: 'operation-failed', detail: 'Ticket closing is unavailable' } },
    })
    op('tickets.log', {
      kind: 'read',
      description: "Read a ticket session's pre- and post-actions (ticket resolved, assigned, worktree, prompt sent, closed, moved or released) "
        + 'with their results; a session that is no ticket session answers no rows.',
      input: z.strictObject({ sessionId: RemoteControlZod.text(128) }),
      run: async (body) => ({ ok: true, value: { rows: await this.log.rows(body.sessionId) } }),
    })
    op('tickets.planProgress', {
      kind: 'read',
      description: 'Per plan, the ticket groups the Tickets source knows and how many of them are completed.',
      input: z.strictObject({}),
      run: async () => ({ ok: true, value: await this.opener.planProgress() }),
    })
    op('tickets.openPlan', {
      kind: 'write',
      description: 'Open the plan of a session: resolve its plan file for FileViewer, or open the Tickets snap-in filtered to that plan.',
      input: z.strictObject({
        // Empty for a plan source, whose path is absolute.
        tracker: z.string().max(128),
        project: z.string().max(256),
        path: RemoteControlZod.text(4_096),
        sessionIds: z.array(RemoteControlZod.text(128)).max(200),
      }),
      run: async (body) => this.planOpener
        ? this.planOpener.open(body)
        : { ok: false, error: { code: 'operation-failed', detail: 'Plan opening is unavailable' } },
    })
    op('tickets.ticketUrl', {
      kind: 'read',
      description: 'The web address of one ticket a session works on, by its tracker, project and ticket.',
      input: z.strictObject({
        tracker: RemoteControlZod.text(128),
        project: RemoteControlZod.text(256),
        ticket: RemoteControlZod.text(128),
      }),
      run: async (body) => this.opener.ticketUrl
        ? RemoteControlOutcome.of(await this.opener.ticketUrl(body))
        : { ok: false, error: { code: 'operation-failed', detail: 'The Tickets source is unavailable' } },
    })
  }

  private async open(body: TicketOpenRequest, context: RemoteControlRunContext): Promise<RemoteControlStepResult<TicketOpened>> {
    const { wake: _wake, ...openRequest } = body
    const opened = await this.opener.open(openRequest)
    if (!opened.ok) return RemoteControlOutcome.of(opened)
    const wake = await this.registerWake(body, context, opened.value)
    return { ok: true, value: { ...opened.value, wake } }
  }

  private async registerWake(body: TicketOpenRequest, context: RemoteControlRunContext, opened: TicketOpened): Promise<TicketOpenWake> {
    if (context.callerKind === 'window')
      return { registered: false, reason: 'opened from the window' }
    if (body.wake === false)
      return { registered: false, reason: 'disabled by caller' }
    if (body.wake === undefined)
      return { registered: false, reason: 'no calling session' }
    if (!this.wake)
      return { registered: false, reason: 'ticket watches are unavailable' }
    const targetSessionId = body.wake.sessionId
    if (targetSessionId === opened.sessionId)
      return { registered: false, reason: 'calling session is the ticket session itself' }
    try {
      const sessions = this.wake.sessions()
      const target = sessions.find((session) => session.sessionId === targetSessionId)
      if (target === undefined)
        return { registered: false, reason: `calling session ${targetSessionId} does not exist` }
      if (target.kind !== 'agent')
        return { registered: false, reason: `calling session ${target.title} is not an agent session` }
      const openedSession = sessions.find((session) => session.sessionId === opened.sessionId)
      let itemKey = openedSession?.ticket?.group ?? null
      if (itemKey === null && this.opener.resolveTicketUrl) {
        const resolved = await this.opener.resolveTicketUrl(opened.url)
        if (resolved.ok) itemKey = resolved.value.primaryKey
      }
      if (itemKey === null)
        return { registered: false, reason: 'ticket group key could not be resolved' }
      const existing = this.wake.watches.get(itemKey)
      if (opened.reused && existing !== null && existing.sessionId !== targetSessionId) {
        const holder = sessions.find((session) => session.sessionId === existing.sessionId)
        if (holder !== undefined)
          return { registered: false, reason: `already watched by ${holder.title}` }
      }
      const text = TicketsOperations.wakeText(opened.title, opened.url, this.wake.cliCommand())
      if (text === null)
        return { registered: false, reason: 'wake line exceeds the 800-character limit' }
      // Drop pending wakes from a prior watcher session when starting a new attempt or taking over a gone watcher.
      if (existing !== null && (!opened.reused || existing.sessionId !== targetSessionId))
        this.wake.watches.clear(itemKey)
      const seen = this.wake.watchSeen(itemKey)
      const seenPhases = this.wake.watchPhases(itemKey)
      this.wake.watches.set(itemKey, {
        sessionId: targetSessionId,
        text,
        onPhases: TicketsOperations.defaultWatchPhasesConst,
      }, seen, seenPhases)
      return { registered: true, sessionId: targetSessionId }
    } catch (error) {
      return { registered: false, reason: ErrorText.of(error) }
    }
  }

  private async attempts(rawUrl: string): Promise<RemoteControlStepResult<TicketAttemptsAnswer>> {
    if (!this.wake || !this.opener.resolveTicketUrl)
      return RemoteControlOutcome.of<TicketAttemptsAnswer>({ ok: false, code: 'unavailable', detail: 'Ticket attempts are unavailable' })
    const resolved = await this.opener.resolveTicketUrl(rawUrl)
    if (!resolved.ok) return RemoteControlOutcome.of<TicketAttemptsAnswer>(resolved)
    const { itemKeys, primaryKey, ticket, url } = resolved.value
    const rows = itemKeys.flatMap((key) => this.wake!.attempts(key))
      .sort((a, b) => a.record.createdAt - b.record.createdAt)
    const attempts: TicketAttemptDto[] = []
    for (const { record, session, holds } of rows) {
      const sessionId = session?.sessionId ?? record.sessionId ?? null
      const title = session?.title ?? record.title
      const number = SessionTitle.partsOf(title).reference ?? null
      const wtResultAnswer = record.mode === 'wt'
        ? await this.wake.worktreeResults({ tag: record.attemptId, includeLandingProof: false })
        : null
      const wtResults = wtResultAnswer?.ok
        ? wtResultAnswer.value.results.filter((row) => row.tag === record.attemptId).sort((a, b) => a.at - b.at)
        : []
      const runs = sessionId === null ? [] : this.wake.commitRuns(sessionId)
      const phase = AttemptProjection.phaseOf(record, session, holds, wtResults)
      const result = AttemptProjection.resultOf(record, session, wtResults, runs)
      const actionsById = new Map<string, TicketAttemptActionDto>()
      for (const run of runs)
        for (const action of run.actions)
          actionsById.set(action.id, {
            id: action.id,
            kind: action.kind,
            title: action.title,
            state: action.state,
            ...(action.detail === undefined ? {} : { detail: action.detail }),
          })
      attempts.push({
        attemptId: record.attemptId,
        sessionId,
        title,
        number,
        mode: record.mode,
        phase,
        attemptPhase: record.phase,
        result,
        waiting: record.phase === 'waiting' ? (record.outcome?.detail ?? null) : null,
        blocked: record.phase === 'blocked' ? (record.outcome?.detail ?? null) : null,
        revisions: AttemptProjection.revisionsOf(wtResults, runs),
        mainUpdating: wtResults.some((row) => row.mainUpdating),
        actions: [...actionsById.values()],
        trail: record.trail ?? null,
        detail: AttemptProjection.detailOf(phase, record, session, wtResults),
        createdAt: record.createdAt,
        settledAt: AttemptProjection.settledAtOf(phase, record, wtResults),
      })
    }
    const watch = this.wake.watches.get(primaryKey)
      ?? itemKeys.map((key) => this.wake!.watches.get(key)).find((entry) => entry !== null)
      ?? null
    return {
      ok: true,
      value: {
        url,
        ticket,
        watch: watch === null ? null : AttemptProjection.watchDtoOf(watch, this.wake.sessions()),
        attempts,
      },
    }
  }

  private static cleanLine(value: string): string {
    return value.replace(/[\x00-\x1f\x7f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim()
  }

  private static wakeText(rawTitle: string, rawUrl: string, cli: string): string | null {
    const url = TicketsOperations.cleanLine(rawUrl)
    const command = `${TicketsOperations.cleanLine(cli)} tickets attempts --url ${JSON.stringify(url)}`
    const suffix = `Run ${command} to read its current state, then report to the person without editing files or committing.`
    const title = TicketsOperations.cleanLine(rawTitle) || 'ticket session'
    const build = (name: string, includeUrl: boolean): string =>
      `Jamat: ticket session "${name}"${includeUrl ? ` (${url})` : ''} changed state. ${suffix}`
    const full = build(title, true)
    if (full.length <= SessionLimits.worktreeNotifyCharacters) return full
    const budgetWithUrl = SessionLimits.worktreeNotifyCharacters - build('', true).length
    if (budgetWithUrl >= 12) return build(`${title.slice(0, budgetWithUrl - 1)}…`, true)
    const withoutParen = build(title, false)
    if (withoutParen.length <= SessionLimits.worktreeNotifyCharacters) return withoutParen
    const budgetNoParen = SessionLimits.worktreeNotifyCharacters - build('', false).length
    if (budgetNoParen >= 12) return build(`${title.slice(0, budgetNoParen - 1)}…`, false)
    return null
  }
}
