import type { TerminalInputControl } from '../../sessionManager/worktreeSessionRuntime'
import type { SvnWorktreeManager } from '../../svn/svnWorktreeManager'
import type { WorktreeLifecycle } from '../worktreeState'
import type { WorktreeSvnCommands } from '../worktreeSvnCommands'
import type { SvnActionFlowDeps } from './svnActionFlow'
import type { MainCopyUpdate } from '../landing/mainCopyUpdate'
import type { SyncStep } from './syncStep'
import type { WorkerHandoffs } from '../../sessionManager/worktreeSessionRuntime'
import type { WorkerEvidence } from './workerIdle'

export interface FinishDriverPorts {
  perf?: import('../../perfMonitor/perfSpans').PerfSpans
  commands: Pick<WorktreeSvnCommands, 'lease' | 'verify' | 'accept' | 'acceptInterrupted'>
  sync: Pick<SyncStep, 'run' | 'resolve' | 'withControl' | 'recover'> & Partial<Pick<SyncStep, 'stopHold'>>
  handoffs: Pick<WorkerHandoffs, 'checksFailed' | 'conflicts' | 'notifyCaller' | 'messageWanted'>
  idle(sessionId: string): boolean
  /** Why the worker does not count as idle, as a person reads it; null when it does. */
  busyReason(sessionId: string, evidence?: WorkerEvidence): string | null
  /** Takes a new reading of the worker's activity when the last one is too old for `busyReason` to trust. */
  reading(sessionId: string): Promise<void>
  terminals: TerminalInputControl
  awaitExit(sessionId: string): Promise<boolean>
  /** `awaitExit`, and then the record itself has ended: a removal judges the record, which follows the exit later. */
  awaitEnded(sessionId: string): Promise<boolean>
  liveness(sessionId: string, completedStep?: WorktreeLifecycle['step']): Promise<void>
  /** Seam `override-fault-hook` (WS-CNF-09): runs between file write and record write during conflict override. */
  beforeOverrideRecordWrite?(info: { sessionId: string; path: string; side: 'mine' | 'incoming' }): Promise<void>
  /** Seam `reconcile-between-writes` (WS-AGT-07): runs between writing the merger pointer and starting the task. */
  beforeMergerStart?(info: { sessionId: string; runId: string }): Promise<void>
}

export type FinishDriverDeps = SvnActionFlowDeps & FinishDriverPorts & {
  svn: SvnActionFlowDeps['svn'] & Pick<SvnWorktreeManager, 'publicationRows'> & Partial<Pick<SvnWorktreeManager, 'lockOwnerOf' | 'logEntriesSince'>>
  update: MainCopyUpdate
}
