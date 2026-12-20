import { realpath, stat } from 'node:fs/promises'
import { resolve } from 'node:path'
import { z } from 'zod'
import type { AppOperationMap } from '../../../lib-orchestrator/clientApi/appOperationMap'
import type { RemoteControlStepResult } from '../../../lib-orchestrator/remoteControl/remoteControlApi.types'
import { RemoteControlOutcome } from '../../../lib-orchestrator/remoteControl/remoteControlOutcome'
import type { RemoteControlRegistry } from '../../../lib-orchestrator/remoteControl/remoteControlRegistry'
import { RemoteControlZod } from '../../../lib-orchestrator/remoteControl/remoteControlSchemas'
import { SessionLimits } from '../../../lib-orchestrator/sessionManager/sessionLimits'
import { SessionTitle } from '../../../lib-orchestrator/sessionManager/records/sessionTitle'
import type { SessionInfo, SessionsOpResult, WorktreeResultDto, WorktreeResultsFilter } from '../../../lib-orchestrator/sessionManager/sessionManagerApi.types'
import { SessionTreeHierarchy } from '../../../lib-orchestrator/sessionManager/sessionTreeHierarchy'
import { PathCompare } from '../../../lib-orchestrator/shared/pathCompare'
import type { PlanSourceLookup, PlanWatch, PlanWatchesPort, SourceOpener } from '../../../lib-orchestrator/snapins/builtInSnapinsView'
import type { AttemptPhase, PlanAttemptAfterCommit, PlanAttemptDto, PlanAttemptsAnswer, PlanAttemptTicketClose, PlanWatchAnswer, PlanWatchDto, PlanWatchPhase, PlanWatchRequest } from '../../../lib-orchestrator/snapins/snapinsApi.types'
import type { PlanFileAttempt } from '../../../lib-orchestrator/snapins/snapinsManager'
import type { CommitActionRunRow, CommitActionRunState } from '../../../lib-orchestrator/versioning/commitActions'
import { AttemptProjection } from './attemptProjection'

export interface PlansOperationsDeps {
  opener: SourceOpener
  progress(): { path: string; applied: number; total: number }[]
  attempts(path: string): PlanFileAttempt[]
  sources: PlanSourceLookup
  worktreeResults(filter: WorktreeResultsFilter): Promise<SessionsOpResult<{ results: WorktreeResultDto[] }>>
  commitRuns(sessionId: string): CommitActionRunRow[]
  projects(): Promise<{ projectPath: string }[]>
  watches: Pick<PlanWatchesPort, 'set' | 'clear' | 'get'>
  sessions(): readonly Pick<SessionInfo, 'sessionId' | 'kind' | 'title'>[]
  watchSeen?(path: string): readonly string[]
  watchPhases?(path: string): Readonly<Record<string, AttemptPhase>>
}

/**
 * `plans.open`: the plans source's explicit open of a plan or task file, the entry the CLI and agents use.
 * `plans.attempts`: every attempt of any snap-in kind whose items name a file, oldest first, plus its watch.
 * `plans.progress`: the counts of the sessions tree's plan rows, applied over stored items per file.
 */
export class PlansOperations {
  private readonly deps: PlansOperationsDeps

  constructor(deps: PlansOperationsDeps) {
    this.deps = deps
  }

  register(registry: Pick<RemoteControlRegistry, 'registrar'>): void {
    const op = registry.registrar<AppOperationMap>()
    op('plans.progress', {
      kind: 'read',
      description: 'Per plan or task file of a source row, the item ids applied after a commit over the ids its sessions stored.',
      input: z.strictObject({}),
      run: async () => ({ ok: true, value: { plans: this.deps.progress().filter((file) => file.total > 0)
        .map((file) => ({ key: SessionTreeHierarchy.sourceKeyOf(file.path), closed: file.applied, total: file.total }))
        .sort((a, b) => a.key.localeCompare(b.key)) } }),
    })
    op('plans.attempts', {
      kind: 'read',
      description: 'List every attempt of any snap-in kind whose items name this catalog file, oldest first, with phase, result, items, revisions, after-commit state, tickets and watch.',
      input: z.strictObject({ path: RemoteControlZod.text(4_096) }),
      run: async (body) => this.attempts(body.path),
    })
    op('plans.watch', {
      kind: 'write',
      description: 'Register, replace or clear the one wake line of a plan or task file (local only). Setting replaces any prior watch and carries its pending wakes forward; optional onPhases also wakes when an attempt enters review, waiting or blocked.',
      input: z.strictObject({
        path: RemoteControlZod.text(4_096),
        sessionId: RemoteControlZod.text(128).optional(),
        text: RemoteControlZod.text(SessionLimits.worktreeNotifyCharacters)
          .regex(/^[^\x00-\x1f\x7f\u2028\u2029]+$/, { error: 'text must be one line without control characters' })
          .optional(),
        onPhases: z.array(z.enum(['review', 'waiting', 'blocked'] satisfies PlanWatchPhase[],
          { error: 'phase must be review, waiting or blocked' })).max(3, { error: 'onPhases names at most 3 phases' }).optional(),
        clear: z.literal(true).optional(),
      }),
      run: async (body) => this.watch(body),
    })
    op('plans.open', {
      kind: 'write',
      description: 'Open a plan or task file in its own session at once: bind the owner directory (default the file\'s) to the nearest '
        + 'catalog project, store the item ids the session works, and start it in a worktree or the working copy with the prompt of '
        + 'its kind. An item another open attempt of the same file holds refuses. caller (a WC start only) is the one session the '
        + 'working-copy check skips.',
      input: z.strictObject({
        kind: z.enum(['plan', 'task'], { error: 'kind must be plan or task' }),
        path: RemoteControlZod.text(4_096),
        owner: RemoteControlZod.text(4_096).optional(),
        items: z.array(z.string().max(64)).max(1_000).optional(),
        label: RemoteControlZod.text(32).optional(),
        number: RemoteControlZod.text(40).optional(),
        title: RemoteControlZod.text(200),
        isolation: z.enum(['wt', 'wc'], { error: 'isolation must be wt or wc' }).optional(),
        caller: RemoteControlZod.text(128).optional(),
        parentSessionId: RemoteControlZod.text(128).optional(),
        agent: z.enum(['claude', 'codex', 'antigravity'], { error: 'agent must be claude, codex or antigravity' }).optional(),
        model: RemoteControlZod.text(200).optional(),
        effort: RemoteControlZod.text(40).optional(),
        tickets: z.array(z.strictObject({ ref: RemoteControlZod.text(200), items: z.array(z.string().max(64)).min(1).max(200) })).max(40).optional(),
      }),
      run: async (body) => RemoteControlOutcome.of(await this.deps.opener.open(body)),
    })
  }

  private async attempts(rawPath: string): Promise<RemoteControlStepResult<PlanAttemptsAnswer>> {
    const file = await realpath(rawPath).catch(() => resolve(rawPath))
    const projects = await this.deps.projects()
    if (!projects.some((project) => PathCompare.isInside(project.projectPath, file)))
      return RemoteControlOutcome.of<PlanAttemptsAnswer>({ ok: false, code: 'outside-catalog', detail: `${file} lies in no catalog project` })
    const rows = this.deps.attempts(file)
    const attempts: PlanAttemptDto[] = []
    for (const { source, record, session, holds } of rows) {
      const sessionId = session?.sessionId ?? record.sessionId ?? null
      const title = session?.title ?? record.title
      const planSource = source === 'plans' ? await this.deps.sources.sourceOf(record.itemKey) : null
      const number = planSource?.number ?? SessionTitle.partsOf(title).reference ?? null
      const label = planSource?.label ?? session?.source?.label ?? null
      const wtResultAnswer = record.mode === 'wt'
        ? await this.deps.worktreeResults({ tag: record.attemptId, includeLandingProof: false })
        : null
      const wtResults = wtResultAnswer?.ok
        ? wtResultAnswer.value.results.filter((row) => row.tag === record.attemptId).sort((a, b) => a.at - b.at)
        : []
      const runs = sessionId === null ? [] : this.deps.commitRuns(sessionId)
      const phase = AttemptProjection.phaseOf(record, session, holds, wtResults)
      const result = AttemptProjection.resultOf(record, session, wtResults, runs)
      const revisions = AttemptProjection.revisionsOf(wtResults, runs)
      const afterCommitAction = [...runs].reverse().flatMap((run) => [...run.actions].reverse())
        .find((action) => action.kind === 'afterCommit.command')
      const afterCommit = afterCommitAction === undefined ? 'none' : PlansOperations.afterCommitStateOf(afterCommitAction.state)
      const tickets = (planSource?.tickets ?? []).map((ticket) => {
        const expectedId = `ticket-close:${ticket.ref.toLowerCase()}`
        const action = [...runs].reverse().flatMap((run) => [...run.actions].reverse())
          .find((entry) => entry.kind === 'ticket.close' && entry.id.toLowerCase() === expectedId)
        return { ref: ticket.ref, items: [...ticket.items], close: action === undefined ? 'none' : PlansOperations.ticketCloseStateOf(action.state) }
      })
      const items = record.items ?? { set: [], delivered: [], applied: [] }
      attempts.push({
        attemptId: record.attemptId,
        source,
        sessionId,
        title,
        number,
        label,
        mode: record.mode,
        phase,
        result,
        blocked: record.phase === 'blocked' ? (record.outcome?.detail ?? null) : null,
        revisions,
        mainUpdating: wtResults.some((row) => row.mainUpdating),
        items: { set: [...items.set], delivered: [...items.delivered], applied: [...items.applied] },
        afterCommit,
        afterCommitDetail: afterCommitAction?.detail ?? null,
        tickets,
        trail: record.trail ?? null,
        detail: AttemptProjection.detailOf(phase, record, session, wtResults),
        createdAt: record.createdAt,
        settledAt: AttemptProjection.settledAtOf(phase, record, wtResults),
      })
    }
    const watch = this.deps.watches.get(file)
    return { ok: true as const, value: { path: file, watch: watch === null ? null : this.watchDto(watch), attempts } }
  }

  private async watch(body: PlanWatchRequest): Promise<RemoteControlStepResult<PlanWatchAnswer>> {
    const clear = body.clear === true
    if (clear && (body.sessionId !== undefined || body.text !== undefined || body.onPhases !== undefined))
      return { ok: false, error: { code: 'invalid-request', detail: 'clear cannot be combined with sessionId, text or onPhases' } }
    if (!clear && (body.sessionId === undefined || body.text === undefined))
      return { ok: false, error: { code: 'invalid-request', detail: 'sessionId and text are required unless clear is true' } }
    if (clear) {
      const file = await realpath(body.path).catch(() => resolve(body.path))
      const projects = await this.deps.projects()
      if (!projects.some((project) => PathCompare.isInside(project.projectPath, file)))
        return RemoteControlOutcome.of<PlanWatchAnswer>({ ok: false, code: 'outside-catalog', detail: `${file} lies in no catalog project` })
      const removed = this.deps.watches.clear(file)
      return { ok: true, value: { path: file, watch: null, replaced: removed === null ? null : this.replacedDto(removed) } }
    }
    const file = await PlansOperations.realFile(body.path)
    if (file === null)
      return RemoteControlOutcome.of<PlanWatchAnswer>({ ok: false, code: 'not-a-file', detail: `${body.path} is no file` })
    const projects = await this.deps.projects()
    if (!projects.some((project) => PathCompare.isInside(project.projectPath, file)))
      return RemoteControlOutcome.of<PlanWatchAnswer>({ ok: false, code: 'outside-catalog', detail: `${file} lies in no catalog project` })
    const target = this.deps.sessions().find((session) => session.sessionId === body.sessionId)
    if (target === undefined)
      return { ok: false, error: { code: 'invalid-request', detail: `Session ${body.sessionId} does not exist` } }
    if (target.kind !== 'agent')
      return { ok: false, error: { code: 'invalid-request', detail: `Session ${target.title} is not an agent session` } }
    const onPhases = body.onPhases === undefined ? [] : [...new Set(body.onPhases)]
    const seenPhases = this.deps.watchPhases?.(file)
      ?? Object.fromEntries(this.deps.attempts(file).map((row) => [row.record.attemptId, row.record.phase]))
    const { watch, replaced } = this.deps.watches.set(
      file,
      { sessionId: body.sessionId!, text: body.text!, onPhases },
      this.deps.watchSeen?.(file) ?? [],
      seenPhases,
    )
    return { ok: true, value: { path: file, watch: this.watchDto(watch), replaced: replaced === null ? null : this.replacedDto(replaced) } }
  }

  private static async realFile(path: string): Promise<string | null> {
    try {
      const real = await realpath(path)
      return (await stat(real)).isFile() ? real : null
    } catch { return null }
  }

  private watchDto(watch: PlanWatch): PlanWatchDto {
    return AttemptProjection.watchDtoOf(watch, this.deps.sessions())
  }

  private replacedDto(watch: PlanWatch): { sessionId: string; title: string | null } {
    return { sessionId: watch.sessionId, title: this.sessionTitle(watch.sessionId) }
  }

  private sessionTitle(sessionId: string): string | null {
    return this.deps.sessions().find((session) => session.sessionId === sessionId)?.title ?? null
  }

  private static afterCommitStateOf(state: CommitActionRunState): PlanAttemptAfterCommit {
    switch (state) {
      case 'pending': return 'pending'
      case 'running': return 'running'
      case 'done': return 'done'
      case 'failed': case 'unknown-kind': return 'failed'
      case 'skipped': return 'skipped'
      default: throw new Error(`Unknown commit action state ${state satisfies never}`)
    }
  }

  private static ticketCloseStateOf(state: CommitActionRunState): PlanAttemptTicketClose {
    switch (state) {
      case 'pending': case 'running': return 'pending'
      case 'done': return 'done'
      case 'skipped': return 'skipped'
      case 'failed': case 'unknown-kind': return 'failed'
      default: throw new Error(`Unknown commit action state ${state satisfies never}`)
    }
  }
}
