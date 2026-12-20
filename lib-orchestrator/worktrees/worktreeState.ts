import type { CommitMessageFinding, CommitMessageSource } from '../svn/svnCommitMessageCheck'
import type { SessionFinishPress, SessionSetupAgreement } from '../sessionManager/sessionManagerApi.types'
import type { SvnConflictKind, SvnConflictOption } from '../svn/svn.types'
import type { SvnFailureClass } from '../svn/svnFailures'
import type { VersioningDraftIdentity } from '../versioning/versioningDraftIdentity'
import type { SessionRecordConflictMemory, SvnActionConflictSet, WorkerHandoff } from './worktreeContracts'
import type { WorktreeExecution } from './worktreeExecution'
import type { WorktreeRemovalPermit } from './removal/worktreeRemovalPermit'

export type WorktreePhase = 'active' | 'finishing' | 'waiting' | 'landed' | 'kept' | 'removed'
export type FinishStep = 'syncing' | 'worker-resolving' | 'checking' | 'reviewing' | 'awaiting-idle'
  | 'committing' | 'verifying' | 'disposing' | 'stopping-worker' | 'removing' | 'recording'
export type WorktreeWaitKind = 'review' | 'waiting-for-review' | 'conflict-person' | 'checks-failed'
  | 'repository-busy' | 'published-with-differences' | 'worker-lost' | 'changed-outside' | 'removal-blocked'
  | 'host-unhealthy' | 'svn-failed' | 'locked' | 'auth' | 'pinned-external' | 'partially-landed' | 'never-started'
  | 'worker-busy' | 'discard-requested' | 'install-failed'
export type WorktreeActor = 'person' | 'remote-person' | 'worker' | 'agent' | 'jamat'
export type SvnStepKind = 'checkout' | 'update' | 'cleanup' | 'status' | 'diff' | 'commit' | 'revert' | 'resolve'

export class WorkerResumePolicy {
  static onDeath(step: FinishStep | undefined): 'resume-and-redeliver' | 'resume-quiet' | 'resume-after-step' | 'none' {
    switch (step) {
      case undefined: case 'syncing': case 'checking': case 'worker-resolving': return 'resume-and-redeliver'
      case 'reviewing': case 'awaiting-idle': return 'resume-quiet'
      case 'committing': case 'verifying': case 'disposing': return 'resume-after-step'
      case 'stopping-worker': case 'removing': case 'recording': return 'none'
      default: throw new Error(`Unknown finish step: ${JSON.stringify(step satisfies never)}`)
    }
  }

  /** True when the worker is lost, either as the primary wait or recorded beside another wait (WS-AGT-20, V29). */
  static isLost(state: WorktreeLifecycle | undefined): boolean {
    return state !== undefined && (state.wait?.kind === 'worker-lost' || state.facts.worker.lostAt !== undefined)
  }
}

export interface WorktreeWaitFailure {
  class: SvnFailureClass
  operation?: SvnStepKind
  url?: string
  repository?: string
  path?: string
  user?: string
  detail?: string
}

export interface WorktreePublishRow {
  root: string
  repository: string
  mount: string
  state: 'pending' | 'committed' | 'failed' | 'unknown'
  revision?: number
  failure?: WorktreeWaitFailure
  /** A post-commit hook that failed after the revision exists (WS-PUB-11). */
  warning?: string
}

export interface WorktreeRepositoryReview {
  root: string
  repository: string
  repositoryName: string
  expectedPrefix: string
  paths: string[]
  message: string
  source: CommitMessageSource
  acknowledged: CommitMessageFinding[]
}

export interface WorktreeDroppedDecision {
  path: string
  kind: SvnConflictKind
  by: 'agent' | 'merger'
  settledWith?: SvnConflictOption
  saved?: string
}

export interface WorktreeReviewSnapshot {
  repositories?: WorktreeRepositoryReview[]
  version: number
  selection: string[]
  hashes: Record<string, string>
  message: string
  source: CommitMessageSource
  acknowledged: CommitMessageFinding[]
  headMovedBy: number
  deletions?: string[]
  /** Unversioned setup or check outputs the session never changed; the review leaves them in the worktree. */
  setupOutputs?: string[]
  /** Conflict paths dropped by an agent decision (e.g. take-incoming), kept for review and Override (WS-CNF-02, #108). */
  droppedDecisions?: WorktreeDroppedDecision[]
  /** Why no agent commit message proposal arrived (WS-REV-03, M3-8). */
  proposalReason?: string
  /** Attribution of worktree-relative `/` paths touched by a Finish helper or conflict merger (WS-CHK-06, V12). */
  changedBy?: Record<string, 'helper' | 'merger'>
  /** Finish review draft identity (D15, V25). */
  identity?: VersioningDraftIdentity
}

export interface SvnStepJournalEntry {
  stepId: string
  kind: SvnStepKind
  attempt: number
  baseRevision?: number
  cwd?: string
  args?: string[]
  targetRevision?: number
  preparedAdds?: string[]
  paths?: string[]
  messageHash?: string
  /** The message a commit was sent with, so the durable result keeps what each repository received. */
  message?: string
  author?: string
  revision?: number
  startedAt: number
  endedAt?: number
  recovered?: 'not-landed'
  /** An interrupted commit that several revisions may hold: none is proven ours, so it stays open for a person to inspect. */
  uncertain?: { repository: string; revisions: number[] }
  output?: string
  logPath?: string
  outcome?: 'ok' | SvnFailureClass
  runId: string
}

export interface WorktreeWaitHelperResult {
  cause: string
  changed: string
  nextPress: string
  avoidance: string
}

export interface WorktreeWaitHelperState {
  /** Session id of the visible Solve-with-agent helper terminal. */
  sessionId?: string
  /** Legacy task id written by builds where Solve with agent ran as a background agent task. */
  taskId?: string
  actionId: string
  /** Wait timestamp currently attached to this helper; updated whenever the same action enters a new wait while this helper lives. */
  waitAt: number
  /** Wait timestamp when this helper terminal started (embedded in its initial brief command). */
  originWaitAt?: number
  /** Wait timestamp of the last brief written/handed to this helper terminal. */
  briefWaitAt?: number
  /** Wait kind of the last brief written/handed to this helper terminal. */
  briefWaitKind?: WorktreeWaitKind
  waitKind: WorktreeWaitKind
  result?: WorktreeWaitHelperResult
  processed?: true
  /** True while a repeat triggered by this helper's report is still running. */
  repeating?: true
  /** Persisted terminal notification telling the live helper about an updated brief without submitting a user draft. */
  handoff?: WorkerHandoff
}

export interface WorktreeLifecycle {
  publication?: import('./worktreePublication').WorktreePublicationFacts
  legacyCommit?: true
  unreadable?: string
    preparation?: { format: 1; manifest: string; content: string; metadata: string; commands: string; environment?: string;
    checks: 'pending' | 'passed' | 'none' | 'overridden'; checkedAt?: number; attempt: number; unverifiedInputs?: string[] }
  preparationIntent?: { root: string; paths: string[]; at: number }
    preparationAdds?: { root: string; paths: string[] }[]
    environment?: { inputs: string; commands?: string; checksPolicy?: string; at: number; source: 'setup' | 'person'; pending?: true; paths: string[]
      inputHashes?: Record<string, string> }
  /** Changed main-copy `.worktree.json` checks awaiting window acknowledgement (WS-ENV-01, #110). */
  pendingSetupAgreement?: SessionSetupAgreement
  update?: import('./worktreeContracts').WorktreeUpdateState
  updateFailure?: string
  execution?: WorktreeExecution
  version: number
  actionId: string | null
  phase: WorktreePhase
  step?: FinishStep
  wait?: { kind: WorktreeWaitKind; reason: string; at: number; failure?: WorktreeWaitFailure }
  outOfDate: number
  /** Active automatic out-of-date rebase round: keeps the person's approval across a disjoint clean sync and check rerun (D16). */
  rebase?: { approvedAt: number; reviewVersion: number; repository?: string }
  /** One row per repository of the approved set, externals first, the owner last (D17). */
  publishRows?: WorktreePublishRow[]
  approvedBy?: SessionFinishPress['requestedBy']
  corrective?: true
  stoppedFailure?: string
  retryFrom?: number
  review?: WorktreeReviewSnapshot
  approvedAt?: number
  /**
   * Since when a step waits for an idle worker without a wait for the person: publication, or the sync
   * after the worker settled the conflicts Jamat handed it. A completed sync clears it.
   */
  awaitingIdleAt?: number
  /** Why the worker did not count as idle at the last look of that step. */
  awaitingIdleReason?: string
  /** The `approvedAt` of the approval the person confirmed to publish under a busy worker. */
  busyConfirmedFor?: number
  incoming?: Array<{ revision: number; author: string | null }>
  /** Repository paths a refused publication found changed upstream; Recheck keeps them until an update completes. */
  knownIncoming?: { paths: string[]; at: number }
  handoff?: WorkerHandoff
  workerNotice?: WorkerHandoff
  checks?: { passed: boolean; logPath: string; at: number; overridden: boolean; configured?: boolean }
  checkBaseline?: Record<string, string>
  verified?: Array<{ root: string; revision: number; repository?: string; base?: string; paths: string[]; at: number }>
  differences?: string[]
  conflictProgress?: { generation?: string; owner: 'worker' | 'merger'; settled: number; observedAt: number; idle: boolean; milliseconds: number }
  ownerSince?: number
  journal: SvnStepJournalEntry[]
  owner?: WorktreeActor
  purpose?: 'finish' | 'discard'
  hasWindow?: boolean
  removalPermit?: WorktreeRemovalPermit
  syncConflictSet?: SvnActionConflictSet
  syncJournals?: Record<string, import('../svn/svn.types').SvnConflictJournal>
  conflictMemory?: SessionRecordConflictMemory
  waitHelper?: WorktreeWaitHelperState
  facts: {
    worker: { liveness: 'alive' | 'dead' | 'stopped'; resumeFailures: number; ready?: { at: number; hashes: Record<string, string> };
      diedAt?: number; diedDuring?: FinishStep; deathReason?: string; resumedAt?: number;
      resumeMode?: 'resume-and-redeliver' | 'resume-quiet' | 'resume-after-step';
      lostReason?: string; lostAt?: number; lostPhase?: 'active' | 'kept' }
    syncedAt?: { revision: number; at: number; headMovedBy?: number }
    fingerprint?: string
  }
}

export type WorktreeEvent =
  | { kind: 'finish'; actionId: string; at: number; ready: boolean; confirmed?: boolean; hasWindow: boolean }
  | { kind: 'ready'; at: number; hashes: Record<string, string> }
  | { kind: 'synced'; at: number; revision: number; conflicts: number; incomingPaths?: readonly string[] }
  | { kind: 'resolved' }
  | { kind: 'checks-passed'; review: WorktreeReviewSnapshot }
  | { kind: 'review-opened' }
  | { kind: 'approve'; reviewVersion: number }
  | { kind: 'correct'; brief: string }
  | { kind: 'idle' }
  | { kind: 'confirm-busy' }
  | { kind: 'committed' }
  | { kind: 'out-of-date'; at: number }
  | { kind: 'verified' }
  | { kind: 'disposed'; permit: WorktreeRemovalPermit }
  | { kind: 'worker-stopped' }
  | { kind: 'removed' }
  | { kind: 'recorded' }
  | { kind: 'keep'; dirty: boolean }
  | { kind: 'discard'; dirty: boolean; permit: WorktreeRemovalPermit }
  /** The worker asks the person to discard a dirty worktree; nothing is removed until the person's Discard. */
  | { kind: 'request-discard'; reason: string; at: number }
  | { kind: 'wait'; wait: NonNullable<WorktreeLifecycle['wait']> }
  | { kind: 'retry' }
  | { kind: 'back-to-work' }
  | { kind: 'worker-died'; at: number }
  | { kind: 'worker-resumed'; at: number }
  | { kind: 'resume-failed'; at: number }

export type WorktreeEffect =
  | { kind: 'svn'; step: SvnStepKind }
  | { kind: 'deliver-worker'; brief: string }
  | { kind: 'run-checks' }
  | { kind: 'stop-worker' }
  | { kind: 'resume-worker' }
  | { kind: 'remove'; permit: WorktreeRemovalPermit }
  | { kind: 'notify'; text: string }
  | { kind: 'write-result' }
