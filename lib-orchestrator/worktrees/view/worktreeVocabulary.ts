import type { SessionWorkflowActionId } from '../../sessionManager/sessionManagerApi.types'

/**
 * Single label per SVN worktree operation (D11). Every library press, wait reason, CLI line and
 * state card reads its label from here so no operation carries two labels and no label names two
 * distinct operations.
 */
export class WorktreeVocabulary {
  static readonly finishConst = 'Finish'
  static readonly updateAndCheckAgainConst = 'Update and check again'
  static readonly runChecksAgainConst = 'Run checks again'
  static readonly recheckFilesConst = 'Recheck files'
  static readonly checkConflictsConst = 'Check conflicts'
  static readonly retryConst = 'Retry'
  static readonly retryAfterSignInConst = 'Retry after sign-in'
  static readonly retryUncertainConst = 'Retry…'
  static readonly verifyAgainConst = 'Verify again'
  static readonly syncAndCheckAgainConst = 'Sync and check again'
  static readonly publishTheRestConst = 'Publish the rest'
  static readonly tryRemovalAgainConst = 'Try removal again'
  static readonly repairAndRetryConst = 'Repair and retry'
  static readonly syncNowConst = 'Sync now…'
  static readonly publishNowConst = 'Publish now…'
  static readonly reviewAndPublishConst = 'Review and publish'
  static readonly reviewDecisionConst = 'Review the decision'
  static readonly completeWithoutCommitConst = 'Complete without commit'
  static readonly publishAndRemoveConst = 'Publish and remove worktree'
  static readonly publishContinueConst = 'Publish, continue in main copy'
  static readonly publishKeepConst = 'Publish, keep worktree'
  static readonly publishDespiteFailedChecksConst = 'Publish despite failed checks…'
  static readonly reviewCorrectiveChangesConst = 'Review corrective changes…'
  static readonly environmentIsReadyConst = 'Environment is ready…'
  static readonly confirmChecksPolicyConst = 'Confirm checks policy…'
  static readonly installAndContinueConst = 'Install and continue'
  static readonly readInputsAgainConst = 'Read inputs again'
  static readonly backToWorkConst = 'Back to work'
  static readonly resumeWorkerConst = 'Resume worker'
  static readonly keepWorktreeConst = 'Keep worktree'
  static readonly discardWorktreeConst = 'Discard worktree…'
  static readonly removeWorktreeConst = 'Remove worktree…'
  static readonly mergeWithAgentConst = 'Merge with agent'
  static readonly fixWithHelperConst = 'Fix with helper'
  static readonly resolveInEditorConst = 'Resolve in editor'
  static readonly openInVsCodeConst = 'Open in VS Code'
  static readonly openFolderConst = 'Open folder'
  static readonly openWorkerConst = 'Open worker'
  static readonly openMergerConst = 'Open merger'
  static readonly agreeAndRunConst = 'Agree and run'
  static readonly acknowledgeAndContinueConst = 'Acknowledge and continue'
  static readonly retrySetupConst = 'Retry setup'
  static readonly updateMainCopyConst = 'Update main copy'
  static readonly laterConst = 'Later'
  static readonly endSessionConst = 'End session…'
  static readonly acceptAsLandedConst = 'Accept as landed'
  static readonly deleteLeftoverConst = 'Delete leftover…'
  static readonly openReviewReadOnlyConst = 'Open review (read only)'
  static readonly closeConst = 'Close'
  static readonly deleteLeftoverAndRecheckConst = 'Delete leftover and recheck…'
  static readonly showSavedCopiesConst = 'Show saved copies'
  static readonly leaveOutOfBackupsConst = 'Leave it out of backups'
  static readonly restoreSavedChangesConst = 'Restore saved changes…'
  static readonly dropExternalEditsConst = 'Drop external edits…'
  static readonly continueInMainCopyConst = 'Continue in main copy'
  static readonly startLinkedSessionConst = 'Start linked session'
  static readonly keepWaitingConst = 'Keep waiting'
  static readonly confirmStoppedConst = 'I stopped it, continue'
  static readonly stopHoldersFallbackConst = 'Stop holding programs and remove'

  static stopOf(what: string): string { return `Stop ${what}` }

  static stopHoldersOf(names: readonly string[]): string {
    const unique = [...new Set(names.map((name) => name.trim()).filter((name) => name.length > 0))]
    if (unique.length === 0) return WorktreeVocabulary.stopHoldersFallbackConst
    const shown = unique.length === 1 ? unique[0] : `${unique[0]} and ${unique.length - 1} more`
    return `Stop ${shown} and remove`
  }

  /** The IDs an older peer reads (D14); any new ID added for state cards stays outside this set. */
  private static readonly legacyActionIdsConst: ReadonlySet<string> = new Set<string>([
    'refresh-preparation', 'prepare-worktree', 'confirm-environment', 'review-correction',
    'override-checks', 'finish-again', 'stop-holders', 'keep', 'discard', 'retry-setup',
    'stop-agent', 'open-in-vscode', 'resolve-with-agent', 'open-merger', 'solve-with-agent',
    'agree-setup', 'cancel-setup', 'update-main', 'later', 'remove-row', 'back-to-work',
    'confirm-stopped', 'stop-run', 'remove-run', 'confirm-busy', 'resume-worker',
    'commit-close', 'commit-continue', 'commit-explicit', 'close-session', 'cancel-finish', 'check-finish',
    'continue-main', 'start-linked-session',
  ])

  static legacyActionId(id: SessionWorkflowActionId): boolean {
    return WorktreeVocabulary.legacyActionIdsConst.has(id)
  }
}
