import { realpath } from 'node:fs/promises'
import { resolve } from 'node:path'
import { z } from 'zod'
import type { AppOperationMap } from '../../../lib-orchestrator/clientApi/appOperationMap'
import type { RemoteControlStepResult } from '../../../lib-orchestrator/remoteControl/remoteControlApi.types'
import { RemoteControlOutcome } from '../../../lib-orchestrator/remoteControl/remoteControlOutcome'
import type { RemoteControlRegistry } from '../../../lib-orchestrator/remoteControl/remoteControlRegistry'
import { RemoteControlZod } from '../../../lib-orchestrator/remoteControl/remoteControlSchemas'
import { SessionLimits } from '../../../lib-orchestrator/sessionManager/sessionLimits'
import { SessionTitle } from '../../../lib-orchestrator/sessionManager/records/sessionTitle'
import type { SessionInfo, SessionsOpResult, SvnActionNeed, WorktreeResultDto, WorktreeResultsFilter } from '../../../lib-orchestrator/sessionManager/sessionManagerApi.types'
import { SessionTreeHierarchy } from '../../../lib-orchestrator/sessionManager/sessionTreeHierarchy'
import { PathCompare } from '../../../lib-orchestrator/shared/pathCompare'
import type { PlanSourceLookup, PlanWatch, PlanWatchesPort, SourceOpener } from '../../../lib-orchestrator/snapins/builtInSnapinsView'
import type { AttemptRecord } from '../../../lib-orchestrator/snapins/shared/snapinContract'
import type { PlanAttemptAfterCommit, PlanAttemptDto, PlanAttemptPhase, PlanAttemptResult, PlanAttemptsAnswer, PlanAttemptTicketClose, PlanWatchAnswer, PlanWatchDto, PlanWatchRequest } from '../../../lib-orchestrator/snapins/snapinsApi.types'
import type { PlanFileAttempt } from '../../../lib-orchestrator/snapins/snapinsManager'
import type { CommitActionRunRow, CommitActionRunState } from '../../../lib-orchestrator/versioning/commitActions'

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
      description: 'Register, replace or clear the one wake line of a plan or task file (local only). Setting replaces any prior watch and carries its pending wakes forward.',
      input: z.strictObject({
        path: RemoteControlZod.text(4_096),
        sessionId: RemoteControlZod.text(128).optional(),
        text: RemoteControlZod.text(SessionLimits.worktreeNotifyCharacters)
          .regex(/^[^\x00-\x1f\x7f\u2028\u2029]+$/, { error: 'text must be one line without control characters' })
          .optional(),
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
      const phase = PlansOperations.phaseOf(record, session, holds, wtResults)
      const result = PlansOperations.resultOf(record, session, wtResults, runs)
      const revisions = [...new Set([
        ...wtResults.flatMap((row) => row.revisions.map((rev) => String(rev.revision))),
        ...runs.flatMap((run) => run.revisions),
      ])]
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
        detail: PlansOperations.detailOf(phase, record, session, wtResults),
        createdAt: record.createdAt,
        settledAt: phase === 'settled' ? (record.completedAt ?? record.endedAt ?? wtResults.at(-1)?.at ?? record.goneObservedAt ?? null) : null,
      })
    }
    const watch = this.deps.watches.get(file)
    return { ok: true as const, value: { path: file, watch: watch === null ? null : this.watchDto(watch), attempts } }
  }

  private async watch(body: PlanWatchRequest): Promise<RemoteControlStepResult<PlanWatchAnswer>> {
    const clear = body.clear === true
    if (clear && (body.sessionId !== undefined || body.text !== undefined))
      return { ok: false, error: { code: 'invalid-request', detail: 'clear cannot be combined with sessionId or text' } }
    if (!clear && (body.sessionId === undefined || body.text === undefined))
      return { ok: false, error: { code: 'invalid-request', detail: 'sessionId and text are required unless clear is true' } }
    const file = await realpath(body.path).catch(() => resolve(body.path))
    const projects = await this.deps.projects()
    if (!projects.some((project) => PathCompare.isInside(project.projectPath, file)))
      return RemoteControlOutcome.of<PlanWatchAnswer>({ ok: false, code: 'outside-catalog', detail: `${file} lies in no catalog project` })
    if (clear) {
      const removed = this.deps.watches.clear(file)
      return { ok: true, value: { path: file, watch: null, replaced: removed === null ? null : this.replacedDto(removed) } }
    }
    const target = this.deps.sessions().find((session) => session.sessionId === body.sessionId)
    if (target === undefined)
      return { ok: false, error: { code: 'invalid-request', detail: `Session ${body.sessionId} does not exist` } }
    if (target.kind !== 'agent')
      return { ok: false, error: { code: 'invalid-request', detail: `Session ${target.title} is not an agent session` } }
    const { watch, replaced } = this.deps.watches.set(file, { sessionId: body.sessionId!, text: body.text! }, this.deps.watchSeen?.(file) ?? [])
    return { ok: true, value: { path: file, watch: this.watchDto(watch), replaced: replaced === null ? null : this.replacedDto(replaced) } }
  }

  private watchDto(watch: PlanWatch): PlanWatchDto {
    return {
      sessionId: watch.sessionId,
      title: this.sessionTitle(watch.sessionId),
      text: watch.text,
      since: watch.since,
      pending: watch.events.filter((event) => event.state === 'pending').length,
      expired: watch.events.filter((event) => event.state === 'expired').length,
    }
  }

  private replacedDto(watch: PlanWatch): { sessionId: string; title: string | null } {
    return { sessionId: watch.sessionId, title: this.sessionTitle(watch.sessionId) }
  }

  private sessionTitle(sessionId: string): string | null {
    return this.deps.sessions().find((session) => session.sessionId === sessionId)?.title ?? null
  }

  private static phaseOf(record: AttemptRecord, session: SessionInfo | undefined, holds: boolean, wtResults: readonly WorktreeResultDto[]): PlanAttemptPhase {
    if (!holds) return 'settled'
    if (record.mode === 'wt' && session?.worktreeView?.phase === 'kept') return 'kept'
    if (record.mode === 'wt' && (wtResults.at(-1)?.result === 'failed' || PlansOperations.finishFailedNeed(session?.svnAction?.needsKind ?? null)))
      return 'finish-failed'
    if (record.phase === 'pending') return 'starting'
    if (record.phase === 'review'
      || (record.mode === 'wt' && (session?.worktreeView?.phase === 'finishing' || session?.worktreeView?.phase === 'waiting'))) return 'review'
    return 'working'
  }

  private static finishFailedNeed(need: SvnActionNeed | null): boolean {
    if (need === null) return false
    switch (need) {
      case 'check-failed': case 'resolver-failed': case 'svn-failed': case 'partial':
      case 'removal-blocked': case 'pinned-external': case 'locked': return true
      case 'conflict': case 'incoming': case 'out-of-date': case 'review-cancelled':
      case 'review-interrupted': case 'not-stopped': case 'worker-busy': return false
      default: throw new Error(`Unknown SVN action need ${need satisfies never}`)
    }
  }

  private static resultOf(record: AttemptRecord, session: SessionInfo | undefined, wtResults: readonly WorktreeResultDto[],
    runs: readonly CommitActionRunRow[]): PlanAttemptResult | null {
    if (record.mode === 'wt') {
      if (wtResults.some((row) => row.result === 'committed')) return 'published'
      for (let index = wtResults.length - 1; index >= 0; index -= 1) {
        const kind = wtResults[index]!.result
        switch (kind) {
          case 'partial': case 'not-committed': case 'discarded': case 'nothing': case 'never-started': return kind
          case 'kept': case 'failed': case 'committed': break
          default: throw new Error(`Unknown worktree result ${kind satisfies never}`)
        }
      }
      if (record.phase === 'completed') return 'published'
      if (record.phase === 'ended') {
        if (record.endedReason === 'never-created' || record.endedReason?.startsWith('create-refused:')) return 'never-started'
        if (record.endedReason === 'discarded') return 'discarded'
        if (record.endedReason === 'partial' || record.endedReason === 'not-committed') return record.endedReason
      }
      return null
    } else if (record.mode === 'wc') {
      if (record.phase === 'completed' || runs.some((run) => run.revisions.length > 0)
        || record.outcome?.kind === 'closed' || record.outcome?.kind === 'published') return 'published'
      if (record.phase === 'ended' || (record.phase === 'review'
        && (record.attention === 'not-published' || session?.life === 'ended' || session?.life === 'lost')))
        return record.startedAt === undefined ? 'never-started' : 'not-committed'
      return null
    } else throw new Error(`Unknown attempt mode ${record.mode satisfies never}`)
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

  private static detailOf(phase: PlanAttemptPhase, record: AttemptRecord, session: SessionInfo | undefined,
    wtResults: readonly WorktreeResultDto[]): string | null {
    if (phase === 'finish-failed') return session?.svnAction?.needs ?? wtResults.at(-1)?.lines.at(-1) ?? record.outcome?.detail ?? null
    if (record.phase === 'blocked') return record.outcome?.detail ?? null
    if (record.phase === 'ended') return record.endedReason ?? record.outcome?.detail ?? null
    return record.attention ?? record.outcome?.detail ?? session?.svnAction?.needs ?? null
  }
}
