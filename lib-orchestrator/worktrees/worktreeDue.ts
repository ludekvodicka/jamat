import { SvnResolverTiming } from './conflicts/svnResolverTiming'
import { SvnWaitHelper } from './conflicts/svnWaitHelper'
import type { SessionRecord } from '../sessionManager/worktreeSessionRecords'
import { SessionScriptDefinitions } from '../sessionManager/worktreeSessionScripts'
import { SvnActionStages } from './finish/svnActionStages'
import { WorktreeCleanupPacing } from './removal/worktreeCleanupPacing'
import { BlockedRemovalRetry } from './removal/blockedRemovalRetry'
import { FinishStepPolicy } from './finish/finishStepPolicy'
import { WorktreeStepLimits, type WorktreeStepLimit } from './finish/worktreeStepLimits'
import type { WorktreeDueChange } from './worktreeLifecycle.types'
import { WorktreeAgentTasks, type AgentTaskRunReader } from './worktreeAgentTasks'

export class WorktreeDue {
  /** A Git merge resolver (a one-shot run or an agent task) ends by itself; one still running then is stuck, and nothing else would end it. */
  static readonly gitResolverLimitMillisecondsConst = 20 * 60_000

  static of(records: readonly SessionRecord[], now: number, clientStartedAt: number, held: ReadonlySet<string>,
    tasks: AgentTaskRunReader = WorktreeAgentTasks.noTasks): WorktreeDueChange[] {
    const changes: WorktreeDueChange[] = []
    for (const record of records) {
      if (record.worktreeLifecycle?.unreadable !== undefined) continue
      if (WorktreeDue.cleanupDue(record, records, now, clientStartedAt))
        changes.push({ kind: 'clean-worktree', sessionId: record.sessionId })
      if (!held.has(record.sessionId) && BlockedRemovalRetry.due(record, records, now, clientStartedAt))
        changes.push({ kind: 'retry-removal', sessionId: record.sessionId })
      const state = record.worktreeLifecycle
      if (state?.execution !== undefined) {
        const activeLimit = state.execution.limit
        const helperRecord = state.waitHelper?.sessionId === undefined
          ? null
          : records.find((candidate) => candidate.sessionId === state.waitHelper!.sessionId) ?? null
        const helperLimit = SvnWaitHelper.limitOf(state, helperRecord)
        const limitReached = (activeLimit !== undefined && WorktreeStepLimits.reached(activeLimit, now))
          || (helperLimit !== undefined && helperLimit !== null && WorktreeStepLimits.reached(helperLimit, now))
        const checkRunning = state.step === 'checking' && state.execution.runId !== undefined && state.execution.verdict === undefined
        const checkLimit: WorktreeStepLimit | null = !checkRunning ? null
          : activeLimit !== undefined && activeLimit.runId === state.execution.runId && (activeLimit.role === 'check' || activeLimit.role === 'install')
            ? activeLimit
            : {
              role: state.execution.refresh !== undefined && state.execution.refresh.endedAt === undefined ? 'install' : 'check',
              runId: state.execution.runId,
              startedAt: state.execution.checkStartedAt ?? records.find((run) => run.sessionId === state.execution!.runId)?.createdAt ?? state.execution.startedAt,
            }
        const checkWaitingOnLimit = checkLimit !== null && !WorktreeStepLimits.reached(checkLimit, now)
        if (limitReached || (!held.has(record.sessionId)
          && (state.phase === 'finishing' && state.step !== undefined && FinishStepPolicy.steps[state.step].background && !checkWaitingOnLimit
            || state.wait?.kind === 'worker-lost' && state.step === 'worker-resolving'))) {
          changes.push({ kind: 'svn-action-due', sessionId: record.sessionId })
          continue
        }
      }
      const resolver = WorktreeDue.overdueGitResolver(record, records, now, tasks)
      if (resolver !== null) changes.push({ kind: 'stop-script-run', runId: resolver })
      const action = record.svnAction
      if (action !== undefined && !held.has(record.sessionId)
        && (SvnActionStages.clientDue(action, now) || SvnResolverTiming.overdue(action, now)))
        changes.push({ kind: 'svn-action-due', sessionId: record.sessionId })
    }
    return changes
  }

  /** The resolver's record first and its task second (D8): a task past the limit is stopped through the same change. */
  private static overdueGitResolver(record: SessionRecord, records: readonly SessionRecord[], now: number, tasks: AgentTaskRunReader): string | null {
    const merge = record.worktreeMerge
    if (record.worktree?.kind === 'svn' || merge?.phase !== 'resolving' || merge.failure !== undefined || merge.resolveSessionId === undefined) return null
    const runId = merge.resolveSessionId
    const run = records.find((candidate) => candidate.sessionId === runId) ?? null
    // A record that holds a task's id is its hand-off terminal (D13): the person steers it, so it never ends by itself.
    if (run !== null && tasks(runId) !== null) return null
    const task = run === null ? tasks(runId) : null
    const life = WorktreeAgentTasks.lifeOf(run, task)
    if (life !== 'live' && life !== 'starting') return null
    const createdAt = run?.createdAt ?? task!.createdAt
    return now - createdAt >= WorktreeDue.gitResolverLimitMillisecondsConst ? runId : null
  }

  private static cleanupDue(
    record: SessionRecord,
    records: readonly SessionRecord[],
    now: number,
    clientStartedAt: number,
  ): boolean {
    const cleanup = record.worktreeCleanup
    if (cleanup?.phase !== 'pending' || record.worktree?.kind !== 'svn') return false
    if (record.svnAction !== undefined || record.worktreeLifecycle?.execution !== undefined && (record.worktreeLifecycle.phase === 'finishing' || record.worktreeLifecycle.phase === 'waiting') || record.pendingOperationId !== undefined) return false
    // Between two steps no run of the chain is live, and the next one is about to start in there.
    if (SessionScriptDefinitions.judging('finish', record)) return false
    if (!WorktreeCleanupPacing.processGone(record) || !WorktreeCleanupPacing.runsGone(record, records)
      || !WorktreeCleanupPacing.settled(record, now, clientStartedAt)) return false
    return WorktreeCleanupPacing.due(cleanup, now, clientStartedAt)
  }
}
