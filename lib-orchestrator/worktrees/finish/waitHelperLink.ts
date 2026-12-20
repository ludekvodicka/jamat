import type { SessionRecord, SessionRecordsStore } from '../../sessionManager/worktreeSessionRecords'
import type { WorktreeLifecycle } from '../worktreeState'

/**
 * Keeps a live Solve-with-agent helper terminal linked to the current wait of its SVN action across
 * every wait transition (Retry checks, Check again, Try again, invalidation, recovery, wait-kind
 * change, or main-copy UPDATE needs), while leaving ready-review waits and ended helpers unlinked.
 */
export class WaitHelperLink {
  static isLive(records: Pick<SessionRecordsStore, 'get'>, sessionId: string): boolean {
    const record = records.get(sessionId)
    return record !== null && (record.life === 'live' || record.life === 'starting')
  }

  static relinkLifecycle(
    before: WorktreeLifecycle,
    after: WorktreeLifecycle,
    helperLive: (sessionId: string) => boolean,
  ): WorktreeLifecycle {
    const helper = after.waitHelper
    if (helper === undefined || helper.sessionId === undefined) return after
    // Explicit helper writes (solveWithAgent, reportWaitHelper) own waitHelper directly.
    if (helper !== before.waitHelper) return after
    if (after.actionId === null || helper.actionId !== after.actionId) return after
    if (after.phase !== 'waiting' || after.wait === undefined) {
      if (helper.repeating === true && after.step === 'reviewing')
        return { ...after, waitHelper: { ...helper, repeating: undefined } }
      return after
    }
    const wait = after.wait
    const reviewReady = wait.kind === 'waiting-for-review'
      || (wait.kind === 'review' && after.review !== undefined && after.preparation?.checkedAt !== undefined)
    if (reviewReady)
      return helper.repeating === true ? { ...after, waitHelper: { ...helper, repeating: undefined } } : after
    // Same unchanged wait (e.g. continued removal retry or unrelated metadata write): keep processed/handoff intact.
    if (before.phase === 'waiting' && before.wait?.at === wait.at && before.wait?.kind === wait.kind)
      return after
    if (!helperLive(helper.sessionId))
      return helper.repeating === true ? { ...after, waitHelper: { ...helper, repeating: undefined } } : after
    return {
      ...after,
      waitHelper: {
        ...helper,
        waitAt: wait.at,
        waitKind: wait.kind,
        processed: undefined,
        repeating: undefined,
        handoff: undefined,
      },
    }
  }

  static relinkUpdateAction(
    before: SessionRecord,
    after: SessionRecord,
    helperLive: (sessionId: string) => boolean,
  ): SessionRecord {
    const action = after.svnAction
    const lifecycle = after.worktreeLifecycle
    const helper = lifecycle?.waitHelper
    if (action?.kind !== 'update-main' || action.needs === undefined || lifecycle === undefined
      || helper === undefined || helper.sessionId === undefined || helper.actionId !== action.actionId)
      return after
    if (helper !== before.worktreeLifecycle?.waitHelper) return after
    if (before.svnAction?.kind === 'update-main' && before.svnAction.actionId === action.actionId
      && before.svnAction.needs?.at === action.needs.at && before.svnAction.needs?.kind === action.needs.kind)
      return after
    if (!helperLive(helper.sessionId)) return after
    return {
      ...after,
      worktreeLifecycle: {
        ...lifecycle,
        waitHelper: {
          ...helper,
          waitAt: action.needs.at,
          waitKind: 'conflict-person',
          processed: undefined,
          repeating: undefined,
          handoff: undefined,
        },
      },
    }
  }
}
