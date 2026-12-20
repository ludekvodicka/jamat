import type { CommitMessageSource, CommitMessageFinding } from '../svn/svnCommitMessageCheck'
import type { SvnBackupRefusal } from '../svn/svn.types'
import type { SessionRecordScriptStep } from '../sessionManager/sessionScriptTypes'
import type { SvnActionVerdict, SvnActionConflicts, SvnActionFixed, SvnActionMerger, SvnActionNotice, SvnActionRoot, SvnLabelledRevision, SvnFinishWorktreeResult, SvnActionPass } from './worktreeContracts'
import type { WorktreeHolderInfo } from '../sessionManager/sessionManagerApi.types'
import type { WorktreeStepLimit } from './finish/worktreeStepLimits'

/** What Finish does with the worktree and its session after publishing. Absent on disk means `'remove'`. */
export type FinishEnding = 'remove' | 'keep' | 'continue'

/** A press that has to stop the run of the current step before it goes on. */
export type WorktreeStopPress = 'back-to-work' | 'keep' | 'discard' | 'commit'

/** Saved main-copy overlap backup with post-update file hashes so restore never overwrites newer edits (D22, S12). */
export interface WorktreeBackupRecord {
  actionId?: string
  directory: string
  files: { path: string; after: string }[]
}

export interface WorktreeExecution {
  /** The ended or lost run whose stop Jamat cannot prove; only that run can be confirmed stopped by hand. */
  stopRefusedRunId?: string
  /** The press the refused stop interrupted; the manual confirmation goes on with it. */
  stopRefusedPress?: WorktreeStopPress
  updateProtection?: { before: string[]; overlaps: string[]; saved: string[] }
  neverStartedReason?: string
  /**
   * What Finish does after verified publication: `'remove'` (or absent) removes the worktree and ends
   * the session, `'keep'` keeps the worktree and worker, `'continue'` removes the worktree and
   * switches the session into the main copy.
   */
  ending?: FinishEnding
  removalLines?: string[]
  /** Processes detected holding the worktree on the last blocked removal, shown above Stop these programs and try again. */
  removalHolders?: WorktreeHolderInfo[]
  /** What the published set does not hold, read before removal; ignored files never count (D18). */
  unpublished?: { paths: string[]; sessions: string[]; at: number }
  /** Pinned external with worktree edits that blocked preparation or review (D29, WS-EXT-01). */
  pinnedExternal?: { mount: string; pinRevision?: number; paths: string[] }
  flowVersion?: 1
  commit?: { selection: string[]; message: string; messageSource?: CommitMessageSource; acknowledgedFindings?: CommitMessageFinding[]; hashes: Record<string, string>; preparedAdds?: string[]; files?: { targetsFile: string; messageFile: string } }
  marked?: string[]
  /** The run a run stage waits on, or the last run of a stage that moved on. */
  runId?: string
  /** Absent while the run is judged; then the next client step reads the disk. */
  verdict?: SvnActionVerdict
  /** The worktree the action works in; the main copy for `update-main`. */
  root: string
  /** `scripts.after` frozen at the press, scriptId `checks`. */
  checks: SessionRecordScriptStep[]
  checkCursor: number
  /** The worktree the checks passed on, so Finish again reviews without running them. */
  checksPassed?: { fingerprint: string; at: number }
  /** BASE of `root` before the last update. */
  baseRevision?: number
  /**
   * The text conflicts the resolver was started on, the changed paths before it started (its edits
   * outside the conflicts are measured against them) and when it was started (its time limit).
   */
  conflicts?: SvnActionConflicts
  /** No resolver may start before the next press: the one of this press ran, or nobody pressed (an UPDATE a Finish started). */
  resolverSpent?: true
  /** What Jamat's rules settled in this action, oldest first, at most 200; it outlives the set an update clears. */
  fixed?: SvnActionFixed[]
  /** The merger's brief of the set, absolute (`ScriptLogStore.mergeBriefPathOf`), once it was written. */
  mergeBrief?: string
  /**
   * The last merger of this action: its run, the set it was started on (`conflictSet.readAt`; one
   * merger starts by itself per set), when it started and ended, and when the check after it ran.
   */
  merger?: SvnActionMerger
  /** True when the conflict merger could not start or ended without settling conflicts. */
  mergerFailed?: true
  /** The caller's wake-up line for this wait (`worktree.notify`); the next wait writes a new id. */
  notice?: SvnActionNotice
  /** Number of candidate files counted when preparation began, shown on the preparing card. */
  preparingFiles?: number
  /** Repository HEAD revision targeted while `step === 'syncing'`, shown on the syncing card before the update journal opens. */
  syncTargetRevision?: number
  /** The review plan, mounts first. */
  roots?: SvnActionRoot[]
  /**
   * The repository of every working copy of the worktree by its mount (`''` for the worktree itself),
   * read with the review, unchanged roots too: a label names the mount whenever two of them share a
   * name, also when only one of them published (UA1-J13-5).
   */
  mounts?: { own: string; repository: string }[]
  rootCursor: number
  /** Automatic round counters for this Finish execution (D16). */
  rounds?: { outOfDate: number; incoming: number; lock: number }
  /** A locked working copy relaunches the update then. */
  retryAt?: number
  /** This worktree's commits, labelled. */
  evidence: SvnLabelledRevision[]
  removal?: SvnFinishWorktreeResult
  /** When the last removal attempt began: the step of a retried removal counts from it, never from the first. */
  removalAt?: number
  requestedBy: 'window' | 'cli' | 'peer'
  /** When this press started; the stop limit and the receipts of its reviews are counted from it. */
  startedAt: number
  /** The stages this action left, oldest first, at most 40 (`SvnActionStages.passesMaxConst`). */
  passes?: SvnActionPass[]
  /** When the current stage, or the current run of a run stage, began. */
  stageAt?: number
  preparationRound?: number
  /**
   * The install a Finish runs again by itself when only the dependency inputs changed since the last setup:
   * its steps, the step it is at, the inputs it answers, and when it ended. An ended refresh is spent for
   * this sync; inputs that change again wait for the person.
   */
  refresh?: { steps: SessionRecordScriptStep[]; cursor: number; paths: string[]; endedAt?: number }
  checkStartedAt?: number
  checkLogPath?: string
  checkBefore?: Record<string, string>
  /** Snapshot of worktree status/hashes captured before a `Fix with helper` run, used to attribute helper edits (WS-CHK-06, V12). */
  helperBefore?: Record<string, string>
  /** Worktree-relative `/` paths changed, added, or deleted by `Fix with helper` during this Finish (WS-CHK-06, V12). */
  helperChanged?: string[]
  confirmBusy?: boolean
  reviewWaitAt?: number
  pendingLog?: { runId: string; title: string }
  /** Active step/agent time limit; `reachedAt` flips the state card to YOU with Keep waiting / Stop (D20). */
  limit?: WorktreeStepLimit
  /** UPDATE queued behind another session's running UPDATE of the same main copy (D21, S11). */
  queuedBehind?: { sessionId: string; title: string }
  /** True when the landed scope could not be built (e.g., unknown move end) and UPDATE fell back to whole-owner update (D21). */
  updateScopeFallback?: true
  /** Number of landed paths targeted by this path-limited UPDATE (WS-UPD-03). */
  updateLandedCount?: number
  /** Main-copy-relative `/` paths actually changed by this UPDATE, for live-session notices (D21). */
  updateChangedPaths?: string[]
  /** Structured refusal when backup before UPDATE could not proceed (D22, S12). */
  backupRefusal?: SvnBackupRefusal
  /** Backup path and post-update file hashes recorded after UPDATE saves overlapping edits (D22, S12). */
  backup?: WorktreeBackupRecord
  /** Landed paths where the UPDATE resolver kept the person's local text (D23, S13). */
  keptMine?: string[]
}
