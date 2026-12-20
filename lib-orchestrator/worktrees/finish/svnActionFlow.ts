import type { SvnStepRunner } from '../svnStepRunner'
import type { FinishEnding } from '../worktreeExecution'

import type { SvnLandingPath } from '../../svn/svn.types'
import type { SvnConflictResolutions } from '../../svn/svnConflictResolutions'
import { SvnWorktreeManager } from '../../svn/svnWorktreeManager'
import type { FinishScriptsFlow } from '../../sessionManager/worktreeSessionRuntime'
import { ScriptRunLauncher } from '../../sessionManager/worktreeSessionRuntime'
import type { SessionSteps } from '../../sessionManager/worktreeSessionRuntime'
import type { SessionRecordsStore } from '../../sessionManager/worktreeSessionRecords'
import type { ScriptLogStore } from '../../sessionManager/worktreeSessionScripts'
import type { SessionsOpResult } from '../../sessionManager/sessionManagerApi.types'
import { type SvnResolverPort } from '../conflicts/svnResolverLauncher'
import { SvnWorktreeRemoval } from '../removal/svnWorktreeRemoval'
import { type WorktreeResultsPort } from '../results/worktreeResultsStore'
import type { AgentTaskRunReader, WorktreeTaskRuns } from '../worktreeAgentTasks'
import { SvnRevisionLabels } from './svnRevisionLabels'
import type { MainCopyUpdated, WorktreeEnded } from './worktreeFinish.types'

/** The svn reads an action decides its next stage with, named so a test can hand it a scripted set. */
export type SvnActionPort = Pick<SvnWorktreeManager,
  | 'landingPaths' | 'landingProof' | 'saveLocalPaths' | 'present' | 'updateTargets' | 'assembly'
  | 'ownerCheck' | 'scheduleMissing' | 'headRevisionOf' | 'revisionOf' | 'status' | 'changes' | 'resolveWorking' | 'incoming' | 'locked'
  | 'publicationRows' | 'publicationHashes' | 'advancePublished' | 'logSince' | 'prepareCommit' | 'unprepareCommit' | 'revertSetup' | 'commitHashes' | 'reviewRoots' | 'fingerprint' | 'lowerBounds' | 'conflictSet' | 'logOf' | 'hashes' | 'baseAbove' | 'mountStates'>
  & Partial<Pick<SvnWorktreeManager, 'removalStatus' | 'isBackupExcluded' | 'pinnedExternalRevisions' | 'dropExternalEdits'>>

/** What `SessionManager` hands the lifecycle for its SVN actions. */
export interface SvnActionPorts {
  runner: Pick<SvnStepRunner, 'run' | 'note'>
  logs: Pick<ScriptLogStore, 'writeCommitFiles' | 'read' | 'write'>
  svn: SvnActionPort
  labels: Pick<SvnRevisionLabels, 'ownCommits' | 'afterReview' | 'inferred'>
  removal: Pick<SvnWorktreeRemoval, 'remove'> & Partial<Pick<SvnWorktreeRemoval, 'stopHolders'>>
  resolver: SvnResolverPort
  /** The option executor that settles a conflicted path at Check again. */
  resolutions: Pick<SvnConflictResolutions, 'apply' | 'recoverLocked'>
  /** Where every ending writes its durable result, and where the saved copies of its conflicts go. */
  results: WorktreeResultsPort
  ended: WorktreeEnded
  /**
   * A committed ending left a landed row, or an UPDATE ended: the main copy is read again at once,
   * whether it holds what its landed rows wait for, and how far behind HEAD it is.
   */
  landedDue: (mainCopy: string) => void
  /** An UPDATE recorded on a landed row; optional: the tests and smokes tell nobody. */
  mainCopyUpdated?: (update: MainCopyUpdated) => void
  /**
   * A committed Finish used the worker's commit message proposals for the roots it reviewed, so they
   * go, each with the revisions its root received; Keep with a publication spends them too. A partial
   * Finish reports `proven: false`: the proposals stay and their commit actions do not run. A Finish
   * that committed nothing and Discard leave them.
   */
  proposalsSpent: (sessionId: string, spent: { roots: readonly { scopeRoot: string; revisions: readonly string[] }[]; proven: boolean; ending?: FinishEnding }) => void
  proposalOf?: (sessionId: string, scopeRoot: string) => string | null
  /** Runs a client stage off the caller: it reads svn, and the reconcile loop must not wait for it. */
  detach: (work: Promise<unknown>, what: string) => void
  /** The record moved outside an operation, so the snapshot is composed again. */
  changed: () => void
  /** What this client does for the session now, one step before each client read. */
  steps: Pick<SessionSteps, 'at' | 'clear'>
}

export interface SvnWaitHelperLaunch {
  parentSessionId: string
  cwd: string
  /** Worktree root that file writes of this visible helper are confined to (WS-AGT-15, V13, V27). */
  writeRoot?: string
  title: string
  prompt: string
}

export interface SvnActionFlowDeps extends SvnActionPorts {
  records: SessionRecordsStore
  runs: Pick<ScriptRunLauncher, 'launch'>
  /** The resolver and the merger run as agent tasks under the run id their pointer names (D8). */
  startRun: WorktreeTaskRuns['startRun']
  /** Starts a visible Solve-with-agent helper terminal under the waiting session. */
  startWaitHelper?: (request: SvnWaitHelperLaunch) => Promise<SessionsOpResult<{ sessionId: string; title: string }>>
  /** What a proposal reads of this machine (D15): the drivers, the agent settings and the default Claude account. */
  taskChoice: WorktreeTaskRuns['choice']
  /** The task-run state reader: a run id no record holds is read off its agent task (V9). */
  taskRunOf: AgentTaskRunReader
  stopRun: (runId: string, manuallyStopped?: boolean) => Promise<boolean>
  /** The Host's words for the last refused stop of a run; optional: tests and smokes may not say. */
  stopRefusal?: (runId: string) => string | undefined
  checks: Pick<FinishScriptsFlow, 'declaredAfter'>
  stop: (sessionId: string) => Promise<SessionsOpResult>
  /** Seam `main-copy-writer` (U44): optional hook run inside the main-copy lease right after `protect` and before overlap recheck + `svn update`. */
  afterProtect?: (context: { sessionId: string; actionId: string; root: string; landedPaths: readonly SvnLandingPath[] }) => Promise<void>
  report: (message: string) => void
  newId: () => string
  now: () => number
}
