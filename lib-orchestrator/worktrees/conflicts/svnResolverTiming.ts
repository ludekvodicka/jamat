import type { SessionRecordSvnAction } from '../../sessionManager/worktreeSessionRecords'
import { WorktreeStepLimits, type WorktreeStepLimit } from '../finish/worktreeStepLimits'

export class SvnResolverTiming {
  static readonly limitMillisecondsConst = WorktreeStepLimits.limitOf('resolver')

  static limitOf(action: SessionRecordSvnAction): WorktreeStepLimit | null {
    if (action.stage !== 'resolving' || action.needs !== undefined || action.verdict !== undefined || action.conflicts === undefined)
      return null
    if (action.limit?.role === 'resolver') return action.limit
    return {
      role: 'resolver',
      ...action.runId === undefined ? {} : { runId: action.runId },
      startedAt: action.conflicts.at,
    }
  }

  static overdue(action: SessionRecordSvnAction, now: number): boolean {
    const limit = SvnResolverTiming.limitOf(action)
    return limit !== null && WorktreeStepLimits.reached(limit, now)
  }

  static markReached(action: SessionRecordSvnAction, now: number): SessionRecordSvnAction {
    const limit = SvnResolverTiming.limitOf(action)
    if (limit === null) return action
    return { ...action, limit: { ...limit, reachedAt: now } }
  }
}
