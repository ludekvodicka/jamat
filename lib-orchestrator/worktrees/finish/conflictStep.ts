import { ConflictJournals } from '../conflicts/conflictJournals'
import { ErrorText } from '../../shared/errorText'
import { AgentPresets } from '../../sessionManager/worktreeSessionRuntime'
import type { SessionRecord, SessionRecordSvnAction } from '../../sessionManager/worktreeSessionRecords'
import type { SessionsOpResult } from '../../sessionManager/sessionManagerApi.types'
import { SvnConflictFlow } from '../conflicts/svnConflictFlow'
import { SvnMergerLauncher } from '../conflicts/svnMergerLauncher'
import { SvnWaitHelper } from '../conflicts/svnWaitHelper'
import { WorkerResumePolicy, type WorktreeLifecycle } from '../worktreeState'
import type { WorktreeStopPress } from '../worktreeExecution'
import { FinishProjection } from './finishProjection'
import type { FinishDriverDeps } from './finishDriver.types'
import type { FinishState } from './finishState'
import type { WorktreeStepLimit } from './worktreeStepLimits'
import { WorktreeAgentTasks } from '../worktreeAgentTasks'
import { WorktreeVocabulary } from '../view/worktreeVocabulary'

export class ConflictStep {
  /** The person's press that records a stop Jamat cannot prove; every text asking for it names it. */
  static readonly confirmStoppedConst = WorktreeVocabulary.confirmStoppedConst
  /** Why a merger that never confirmed its conversation was stopped; the 008 merger sat at a Claude Code startup dialog. */
  static readonly unstartedConst = 'The merger did not confirm its start within 5 minutes, so Jamat stopped it (a startup dialog can hold a new Claude)'
  static readonly overdueConst = 'The merger made no settlement for twenty minutes'
  private readonly deps: Pick<FinishDriverDeps, 'commands' | 'startRun' | 'taskChoice' | 'idle' | 'newId' | 'now' | 'records' | 'results' | 'stopRun' | 'stopRefusal' | 'awaitExit' | 'taskRunOf' | 'beforeMergerStart'>
  private readonly state: Pick<FinishState, 'action' | 'keepAttempt' | 'wait' | 'write'>
  private readonly conflicts: Pick<SvnConflictFlow, 'recheck' | 'fix' | 'brief' | 'handOver' | 'remember'>
  /** The last look of this client process per session: a new process starts a new idle stretch of the worker. */
  private readonly looks = new Map<string, number>()
  /** Sessions currently between writing the merger pointer and completing `startRun` (WS-AGT-07, T-74/75). */
  private readonly startingMergers = new Set<string>()

  constructor(deps: ConflictStep['deps'], state: ConflictStep['state'], conflicts: Pick<SvnConflictFlow, 'recheck' | 'fix' | 'brief' | 'handOver' | 'remember'>) {
    this.deps = deps
    this.state = state
    this.conflicts = conflicts
  }

  isStartingMerger(sessionId: string): boolean {
    return this.startingMergers.has(sessionId)
  }

  async run(sessionId: string, state: WorktreeLifecycle): Promise<boolean> {
    if (state.execution?.verdict !== undefined && state.execution.runId !== undefined) {
      const verdict = state.execution.verdict
      const runId = state.execution.runId
      const task = this.deps.records.get(runId) === null ? this.deps.taskRunOf(runId) : null
      const why = verdict.kind !== 'failed' ? null
        : task !== null && !task.confirmed ? `The conflict merger never ran (${verdict.reason})`
        : verdict.reason.trim().length > 0 ? `The conflict merger could not finish: ${verdict.reason}`
        : null
      // A merger lost with its Host saved no log; it ended all the same, and the check goes on.
      await this.state.keepAttempt(sessionId, { runId, title: 'Conflict merger' })
      // The merger's end confirms nothing about the worker: the next update still waits for it to be idle.
      await this.checkConflicts(sessionId, false, false, why)
      return this.deps.records.get(sessionId)?.worktreeLifecycle?.step !== 'worker-resolving'
    }
    await this.supervise(sessionId)
    const current = this.deps.records.get(sessionId)?.worktreeLifecycle
    if (current?.step !== 'worker-resolving' || current.wait !== undefined) return current?.step !== 'worker-resolving'
    await this.fallback(sessionId)
    return false
  }

  /**
   * Check again, the merger's end and Resolve with agent. The answer is a refusal the press shows,
   * or null. While the worker holds the conflicts Jamat handed it, Check again only reads what changed:
   * it took the set from the worker before, ended the merger fallback and offered Resolve with agent (008).
   */
  async checkConflicts(sessionId: string, agent = false, confirmed = false, why: string | null = null): Promise<string | null> {
    let action = this.state.action(sessionId)
    await this.deps.commands.verify(action.root)
    if (action.merger !== undefined && action.merger.endedAt === undefined) {
      const runId = action.merger.runId
      const life = this.lifeOf(runId)
      // A merger task keeps no script run: its own end time stands in for the captured one (D8).
      const endedAt = this.deps.records.get(sessionId)?.scriptRuns?.find((entry) => entry.runId === runId && entry.endedAt !== undefined)?.endedAt
        ?? (this.deps.records.get(runId) === null ? this.deps.taskRunOf(runId)?.endedAt ?? undefined : undefined)
      if (life !== 'live' && life !== 'starting' && endedAt !== undefined) {
        await this.state.keepAttempt(sessionId, { runId, title: 'Conflict merger' })
        action = { ...action, merger: { ...action.merger, endedAt } }
      }
    }
    const record = this.deps.records.get(sessionId)
    const lifecycle = record?.worktreeLifecycle
    const workerLive = record?.life === 'live' || record?.life === 'starting'
    const workerHolds = !agent && workerLive && action.merger === undefined && lifecycle?.wait === undefined
      && lifecycle?.handoff?.key.startsWith(`conflicts:${lifecycle.actionId}:`) === true
    if (action.merger !== undefined && action.merger.endedAt === undefined || workerHolds) {
      // A failed read answers the press; a wait would stop the drive and with it the merger's limits.
      const checked = await this.conflicts.recheck(action, () => {})
      const set = checked.ok ? checked.value : checked.set
      if (set !== undefined)
        await this.state.write(sessionId, (current) => ({ ...current, syncConflictSet: set, syncJournals: ConflictStep.conflictJournals(current, set) }))
      if (!checked.ok) return checked.detail
      const anyForAgent = checked.value.more > 0 || checked.value.entries.some(SvnMergerLauncher.forAgent)
      if (!workerHolds || SvnConflictFlow.unsettled(checked.value) && anyForAgent) return null
      action = this.state.action(sessionId)
    }
    const checked = await this.conflicts.fix({ ...action, conflictSet: action.conflictSet === undefined ? undefined : { ...action.conflictSet, waited: true } },
      () => {}, (path, journal, kind) => this.state.write(sessionId, (current) => ConflictJournals.record(current, path, journal, kind)), agent)
    // A crash must retain the guard's wait before it records that the one-time guard was consumed.
    if (checked.kind === 'needs')
      await this.state.wait(sessionId, checked.need === 'conflict' ? 'conflict-person' : 'svn-failed', why === null ? checked.reason : `${why}; ${checked.reason}`)
    await this.state.write(sessionId, (current) => ({ ...current, syncConflictSet: checked.action.conflictSet, syncJournals: ConflictStep.conflictJournals(current, checked.action.conflictSet),
      ...(checked.kind === 'settled' ? { phase: 'finishing', step: 'syncing', wait: undefined } : {}),
      execution: { ...current.execution!, merger: checked.action.merger, runId: undefined, verdict: undefined, limit: undefined,
        ...(checked.kind === 'settled' ? { checkCursor: 0, checkBefore: undefined, confirmBusy: confirmed, mergerFailed: undefined } : {}) } }))
    switch (checked.kind) {
      case 'settled': return null
      case 'merge': await this.startMerger(sessionId, 'person'); return null
      case 'needs': return null
      case 'applied': throw new Error('A checked conflict set cannot apply a fresh rule')
      default: throw new Error(`Unknown conflict check: ${JSON.stringify(checked satisfies never)}`)
    }
  }

  /**
   * A drive's look at a live merger, also after a restart or a refused stop: one with no path an agent
   * may settle left is stopped and the conflicts are checked as after its end. One that never confirmed
   * its conversation within the start limit writes `execution.limit.reachedAt` and asks the person (D20).
   */
  async supervise(sessionId: string): Promise<string | null> {
    const state = this.deps.records.get(sessionId)?.worktreeLifecycle
    const merger = state?.execution?.merger
    if (state === undefined || merger === undefined || merger.endedAt !== undefined || state.execution!.runId !== merger.runId) return null
    const record = this.deps.records.get(merger.runId)
    const task = this.deps.taskRunOf(merger.runId)
    const agent = record?.agent
    const confirmed = this.handedOff(merger.runId) || (agent !== undefined && AgentPresets.identityConfirmed(agent)) || task?.confirmed === true
    if (confirmed && state.execution!.limit?.role === 'merger-start')
      await this.state.write(sessionId, (current) => ({
        ...current,
        execution: current.execution === undefined ? undefined : { ...current.execution, limit: undefined },
      }))
    const now = this.deps.now()
    const verdict = SvnMergerLauncher.supervise(state.syncConflictSet, merger, confirmed, now, state.execution!.limit)
    switch (verdict) {
      case null: return null
      case 'spent': return this.endMerger(sessionId, null)
      case 'unstarted': {
        const existing = state.execution!.limit
        const baseLimit: WorktreeStepLimit = existing?.role === 'merger-start' && existing.runId === merger.runId
          ? existing
          : { role: 'merger-start', runId: merger.runId, startedAt: merger.startedAt }
        await this.state.write(sessionId, (current) => ({
          ...current,
          execution: current.execution === undefined ? undefined : {
            ...current.execution,
            limit: { ...baseLimit, reachedAt: now },
          },
        }))
        return null
      }
      default: throw new Error(`Unknown merger verdict: ${JSON.stringify(verdict satisfies never)}`)
    }
  }

  /** Stops the live merger on the person's `Stop merger` press at a start or idle limit (D20). */
  async stopMergerAtLimit(sessionId: string, role: 'merger-start' | 'merger'): Promise<SessionsOpResult<{ actionId: string | null }>> {
    const state = this.deps.records.get(sessionId)?.worktreeLifecycle
    const merger = state?.execution?.merger
    if (state === undefined || merger === undefined || merger.endedAt !== undefined || state.execution!.runId !== merger.runId)
      return { ok: false, code: 'review-stale', detail: 'No merger is running to stop' }
    const why = role === 'merger-start' ? ConflictStep.unstartedConst : ConflictStep.overdueConst
    const refusal = await this.endMerger(sessionId, why)
    if (refusal !== null) return { ok: false, code: 'merge-pending', detail: refusal }
    return { ok: true, value: { actionId: state.actionId } }
  }

  /**
   * Stops the live merger, keeps its log and checks the conflicts as after its end, `why` leading the
   * wait for anything left. A stop the Host refuses while the run lives answers its refusal; one Jamat
   * cannot prove waits for the person's confirmation, which goes on with Check again.
   */
  private async endMerger(sessionId: string, why: string | null): Promise<string | null> {
    const record = this.deps.records.get(sessionId)!
    const merger = record.worktreeLifecycle?.execution?.merger
    if (merger === undefined || merger.endedAt !== undefined || record.worktreeLifecycle!.execution!.runId !== merger.runId) {
      if (why !== null) await this.state.wait(sessionId, 'conflict-person', why)
      return null
    }
    try { await this.stopHelper(record, false, 'commit') }
    catch (error) {
      const life = this.lifeOf(merger.runId)
      if (life === 'live' || life === 'starting') return ErrorText.of(error)
      await this.state.wait(sessionId, 'host-unhealthy', ErrorText.of(error))
      return null
    }
    await this.state.keepAttempt(sessionId, { runId: merger.runId, title: 'Conflict merger' })
    await this.state.write(sessionId, (current) => ({ ...current, execution: { ...current.execution!, runId: undefined, verdict: undefined, limit: undefined,
      merger: current.execution!.merger === undefined ? undefined : { ...current.execution!.merger, endedAt: this.deps.now() } } }))
    return this.checkConflicts(sessionId, false, false, why)
  }

  static conflictJournals(state: WorktreeLifecycle, set: SessionRecordSvnAction['conflictSet']): WorktreeLifecycle['syncJournals'] {
    const journals = { ...state.syncJournals }
    for (const entry of set?.entries ?? []) delete journals[entry.occurrenceId === undefined ? entry.path : `${entry.occurrenceId}:${entry.path}`]
    return Object.keys(journals).length === 0 ? undefined : journals
  }

  async fallback(sessionId: string): Promise<void> {
    const record = this.deps.records.get(sessionId)!
    const state = record.worktreeLifecycle!
    const at = this.deps.now()
    const resuming = state.facts.worker.liveness === 'dead' && state.facts.worker.resumeFailures < 2 && state.facts.worker.resumeMode !== undefined
    const workerLost = WorkerResumePolicy.isLost(state) || (record.life === 'ended' || record.life === 'lost') && !resuming
    const fallback = SvnMergerLauncher.fallback(state, this.deps.idle(sessionId), at, this.looks.get(sessionId), workerLost)
    this.looks.set(sessionId, at)
    if (fallback.changed)
      await this.state.write(sessionId, (current) => ({
        ...current,
        conflictProgress: fallback.progress,
        ...current.execution?.limit?.role === 'merger' && fallback.progress.owner === 'merger'
          ? { execution: { ...current.execution, limit: undefined } }
          : {},
      }))
    const mergerId = state.execution?.merger?.endedAt === undefined ? state.execution?.merger?.runId : undefined
    switch (fallback.action) {
      case 'merger': await this.startMerger(sessionId, workerLost ? 'worker-lost' : 'idle-limit'); break
      case 'limit':
        if (mergerId === undefined || !this.handedOff(mergerId))
          await this.state.write(sessionId, (current) => ({
            ...current,
            execution: current.execution === undefined ? undefined : { ...current.execution, limit: fallback.limit },
          }))
        break
      case 'wait': break
      default: throw new Error(`Unknown fallback: ${JSON.stringify(fallback.action satisfies never)}`)
    }
  }

  async startMerger(sessionId: string, startedBy: NonNullable<SessionRecordSvnAction['merger']>['startedBy']): Promise<void> {
    const record = this.deps.records.get(sessionId)!
    const action = this.state.action(sessionId)
    if (action.merger !== undefined && action.merger.endedAt === undefined) return
    const brief = await this.conflicts.brief(record, action)
    if (!brief.ok || brief.value.mergeBrief === undefined) {
      await this.state.write(sessionId, (current) => ({ ...current, syncConflictSet: current.syncConflictSet === undefined ? undefined : SvnConflictFlow.toPerson(current.syncConflictSet),
        execution: { ...current.execution!, mergerFailed: true } }))
      await this.state.wait(sessionId, 'conflict-person', brief.ok ? 'No merger brief was written' : brief.detail)
      return
    }
    // Every driver is asked (D15, V12): a machine without Claude still merges on Codex.
    const draft = SvnMergerLauncher.draftOf({ parentId: sessionId, root: action.root, cwd: SvnWaitHelper.cwdOf(record, action.root),
      set: action.conflictSet!, briefFile: brief.value.mergeBrief, savedDir: this.deps.results.savedDirectoryOf(action.actionId) })
    const proposal = await WorktreeAgentTasks.propose(record, draft, await this.deps.taskChoice(), 'fallback')
    if (!proposal.ok) {
      await this.state.write(sessionId, (current) => ({ ...current, syncConflictSet: current.syncConflictSet === undefined ? undefined : SvnConflictFlow.toPerson(current.syncConflictSet),
        execution: { ...current.execution!, mergerFailed: true } }))
      await this.state.wait(sessionId, 'conflict-person', `Conflicts need your choice (no merger runs here: ${proposal.reasons.join('; ')})`)
      return
    }
    const handed = await this.conflicts.handOver(brief.value)
    if (!handed.ok) {
      await this.state.write(sessionId, (current) => ({ ...current, syncConflictSet: current.syncConflictSet === undefined ? undefined : SvnConflictFlow.toPerson(current.syncConflictSet),
        execution: { ...current.execution!, mergerFailed: true } }))
      await this.state.wait(sessionId, 'conflict-person', handed.detail)
      return
    }
    const runId = this.deps.newId()
    // The pointer and agent ownership are written before the task starts (D6, D8): a drive right after
    // sees the merger's paths as `agent`, and a crash in between leaves a run id no task holds, judged lost.
    // Guard against concurrent reconcile passes marking this in-flight merger as failed (WS-AGT-07, V36e).
    this.startingMergers.add(sessionId)
    try {
      await this.state.write(sessionId, (current) => ({ ...current, phase: 'finishing', wait: undefined,
        syncConflictSet: current.syncConflictSet === undefined ? undefined : SvnConflictFlow.toAgent({ ...current.syncConflictSet, waited: undefined }),
        conflictProgress: { ...SvnMergerLauncher.fallback(current, this.deps.idle(sessionId), this.deps.now()).progress,
          owner: 'merger', milliseconds: 0, observedAt: this.deps.now() },
        execution: { ...current.execution!, ...FinishProjection.evidence(brief.value), runId, mergerFailed: undefined,
          merger: { runId, setAt: action.conflictSet!.readAt, startedAt: this.deps.now(), startedBy } } }))
      await this.deps.beforeMergerStart?.({ sessionId, runId })
      const created = await this.deps.startRun({ ...draft, ...proposal.value }, runId)
      if (!created.ok) {
        await this.state.write(sessionId, (current) => ({ ...current,
          syncConflictSet: current.syncConflictSet === undefined ? undefined : SvnConflictFlow.toPerson(current.syncConflictSet),
          execution: { ...current.execution!, runId: undefined, merger: undefined, mergerFailed: true } }))
        await this.state.wait(sessionId, 'conflict-person', created.detail)
      }
    } finally {
      this.startingMergers.delete(sessionId)
    }
  }

  /** A record holding a task's id is its hand-off terminal (D13, D16): the person steers it, so no time limit ends it. */
  private handedOff(runId: string): boolean {
    return this.deps.records.get(runId) !== null && this.deps.taskRunOf(runId) !== null
  }

  /**
   * Stops the run of the current step before `press` goes on. A run that still runs only refuses: its
   * root stays alive and readable, so the person repeats the press. A run that ended or was lost without
   * a proven stop is marked for the person's manual confirmation, which then goes on with `press`.
   */
  async stopHelper(record: SessionRecord, manuallyStopped = false, press: WorktreeStopPress = 'back-to-work'): Promise<void> {
    const runId = record.worktreeLifecycle?.execution?.runId
    if (runId === undefined || await this.deps.stopRun(runId, manuallyStopped) && await this.deps.awaitExit(runId)) return
    const life = this.lifeOf(runId)
    const refusal = ConflictStep.hostWordsOf(this.deps.stopRefusal?.(runId))
    if ((life === 'live' || life === 'starting') && manuallyStopped)
      throw new Error(`The Finish run ${runId} still runs, so its stop cannot be confirmed by hand. Press Stop again.`)
    if (life === 'live' || life === 'starting')
      throw new Error(`The Host did not stop the Finish run ${runId}${refusal === undefined ? '' : `: ${refusal}`}. Press Stop again.`)
    await this.state.write(record.sessionId, (current) => current.execution?.runId !== runId ? current
      : { ...current, execution: { ...current.execution, stopRefusedRunId: runId, stopRefusedPress: press } })
    throw new Error(`${ConflictStep.unprovenOf(life ?? 'lost', `The Finish run ${runId}`, refusal)} Stop them, then press ${ConflictStep.confirmStoppedConst}.`)
  }

  /** A run's life: its record first, its agent task second (D8). */
  private lifeOf(runId: string): SessionRecord['life'] | undefined {
    const run = this.deps.records.get(runId)
    return WorktreeAgentTasks.lifeOf(run, run === null ? this.deps.taskRunOf(runId) : null)
  }

  /** Why Jamat cannot prove that the run named `what` stopped, ended with a full stop. */
  static unprovenOf(life: SessionRecord['life'], what: string, refusal: string | undefined): string {
    switch (life) {
      case 'lost': return `${what} was lost when its Host stopped; its processes may still run, and Jamat cannot prove that they ended.`
      case 'ended': return `${what} ended, but Jamat cannot prove that its child processes stopped${refusal === undefined ? '' : `: ${refusal}`}; they may still run.`
      case 'live': case 'starting': return `${what} still runs${refusal === undefined ? '' : `: ${refusal}`}.`
      default: throw new Error(`Unknown session life: ${JSON.stringify(life satisfies never)}`)
    }
  }

  /** The Host's own words, without the transport's prefix. */
  static hostWordsOf(detail: string | undefined): string | undefined {
    return detail?.replace(/^runtime\.stop answered \d+: /, '')
  }

  async preserveRecoveryConflicts(sessionId: string): Promise<void> {
    const record = this.deps.records.get(sessionId)!
    const read = await this.conflicts.remember(this.state.action(sessionId), record.worktreeLifecycle?.conflictMemory ?? record.worktree?.conflictMemory)
    if (!read.ok) throw new Error(read.detail)
    if (!await this.deps.records.update(sessionId, (latest) => latest.worktree === undefined ? null : { ...latest,
      worktree: { ...latest.worktree, conflictMemory: undefined },
      worktreeLifecycle: { ...latest.worktreeLifecycle!, version: latest.worktreeLifecycle!.version + 1,
        syncConflictSet: read.value.set, conflictMemory: read.value.memory } })) throw new Error('Recovery conflict evidence could not be saved')
  }
}
