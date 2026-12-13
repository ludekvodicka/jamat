import { PathCompare } from '../../shared/pathCompare'
import type { SessionInfo } from '../../sessionManager/sessionManagerApi.types'
import { isOpen } from './admission'
import type { AttemptItems, AttemptRecord } from './snapinContract'
import { WorktreeEnding } from './worktreeEnding'

/**
 * The items of one attempt: the opaque ids of the file it works (plan units, a task's `done`), the subset its
 * session reports delivered, and the subset an after-commit action applied. Jamat never reads the file's format;
 * these rules are the whole of what it knows about an id.
 */
export class AttemptItemsRules {
  static readonly idConst = /^[A-Za-z0-9._-]{1,32}$/
  static readonly maxConst = 200

  /** Why a list of ids is no item list, or null. Ids are command-line arguments later, so the shape is strict. */
  static problemOf(ids: readonly string[]): string | null {
    if (ids.length > AttemptItemsRules.maxConst) return `at most ${AttemptItemsRules.maxConst} items`
    const bad = ids.find((id) => !AttemptItemsRules.idConst.test(id))
    if (bad !== undefined) return `item ${JSON.stringify(bad)} is not 1 to 32 letters, digits, '.', '_' or '-'`
    if (new Set(ids).size !== ids.length) return 'an item is named twice'
    return null
  }

  /**
   * Whether an attempt still holds its items: while it runs or waits for review, and after it ended while its
   * worktree stays open (Keep, a crashed session). A WC attempt has no worktree, so its end or an unpublished
   * review whose session ended releases them.
   */
  static holds(record: AttemptRecord, session: Pick<SessionInfo, 'worktreeView' | 'life'> | undefined): boolean {
    if (record.mode === 'wc' && record.phase === 'review'
      && (record.attention === 'not-published' || session?.life === 'ended' || session?.life === 'lost')) return false
    if (isOpen(record) || record.phase === 'review') return true
    return record.phase === 'ended' && record.mode === 'wt' && WorktreeEnding.of(session) === 'open'
  }

  /** The first other attempt that holds one of `ids` of the same file, of any snap-in kind. */
  static holderOf(attempts: readonly { record: AttemptRecord; session: Pick<SessionInfo, 'worktreeView' | 'life'> | undefined }[],
    path: string, ids: readonly string[], exceptAttemptId: string | null): { record: AttemptRecord; ids: string[] } | null {
    const file = PathCompare.comparable(path)
    for (const { record, session } of attempts) {
      if (record.attemptId === exceptAttemptId || record.items === undefined || PathCompare.comparable(record.items.path) !== file) continue
      if (!AttemptItemsRules.holds(record, session)) continue
      const shared = ids.filter((id) => record.items!.set.includes(id))
      if (shared.length) return { record, ids: shared }
    }
    return null
  }

  /** The set replaced: delivered ids outside the new set are dropped, applied ones stay as history. */
  static withSet(items: AttemptItems | undefined, path: string, set: readonly string[]): AttemptItems {
    return { path, set: [...set], delivered: (items?.delivered ?? []).filter((id) => set.includes(id)), applied: [...items?.applied ?? []] }
  }
}
