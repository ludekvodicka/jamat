import type { SessionSvnActionInfo, SessionInfo, SessionWorkflowAction, SessionWorkflowCommand, SessionWorkflowInfo, SessionWorktreeState, WorktreeView, WorktreeQuestionView } from '../../sessionManager/sessionManagerApi.types'
import type { ContinueEligibilityResult } from '../continueEligibility'
import type { FinishEnding } from '../worktreeExecution'
import { WorkerResumePolicy, type FinishStep, type WorktreeLifecycle, type WorktreeWaitKind } from '../worktreeState'

export interface WorktreeActionEndingOptions {
  continueOffer?: ContinueEligibilityResult
  defaultEnding?: FinishEnding
  worktreeChangedFiles?: number
}
import { WorktreeTransitions } from '../worktreeTransitions'
import { WorktreePublication } from '../worktreePublication'
import { SvnConflictFlow } from '../conflicts/svnConflictFlow'
import type { SvnConflictOwner } from '../conflicts/svnConflictWords'
import { SvnMergerLauncher } from '../conflicts/svnMergerLauncher'
import type { SvnActionKind } from '../worktreeContracts'
import { SvnActionStages } from '../finish/svnActionStages'
import { WorktreeStepLimits, type WorktreeLimitedRole, type WorktreeStepLimit } from '../finish/worktreeStepLimits'
import { WorktreeVocabulary } from './worktreeVocabulary'

export class WorktreeWords {
  /** The label of the press that goes on from a wait without its own; a reason asking for it names this. */
  static readonly tryAgainConst = WorktreeVocabulary.retryConst
  static readonly stopHoldersConst = WorktreeVocabulary.stopHoldersFallbackConst
  static readonly recheckConst = WorktreeVocabulary.recheckFilesConst
  static readonly prepareAgainConst = WorktreeVocabulary.updateAndCheckAgainConst
  static readonly publishKeepConst = WorktreeVocabulary.publishKeepConst
  static readonly publishContinueConst = WorktreeVocabulary.publishContinueConst
  private static readonly syncBusyConst = 'Waiting for an idle worker: '
  // The work-state monitor counts a worker idle only after 15 s without working output, read every 2 s
  // while the window is visible and every 15 s while it is not.
  private static readonly idleDelayConst = 'Jamat continues by itself about 15 to 30 seconds after the worker stops'
  private static readonly syncBusyAfterConst = `. ${WorktreeWords.idleDelayConst}; press ${WorktreeVocabulary.syncNowConst} if it has already finished.`

  /** The reason of a `worker-busy` wait; the Finish goes on by itself once the worker is idle (UA1-J14-4). */
  static syncBusyOf(busy: string): string {
    return `${WorktreeWords.syncBusyConst}${busy}${WorktreeWords.syncBusyAfterConst}`
  }

  /** What holds the worker, read back from a `worker-busy` reason; null for a reason this build did not compose. */
  private static busyOf(reason: string): string | null {
    return reason.startsWith(WorktreeWords.syncBusyConst) && reason.endsWith(WorktreeWords.syncBusyAfterConst)
      ? reason.slice(WorktreeWords.syncBusyConst.length, -WorktreeWords.syncBusyAfterConst.length) : null
  }

  /** Why a review whose publication found incoming repository changes waits for a new update. */
  static incomingWaits(paths: readonly string[]): string {
    return `Repository changes are not in this worktree yet: ${paths.slice(0, 20).join(', ')}${paths.length > 20 ? ', …' : ''}. Press ${WorktreeWords.prepareAgainConst} before publication.`
  }

  /** Wait reason after automatic out-of-date publish rounds hit the limit (D16). */
  static repositoryMoved(rounds: number): string {
    return `The repository changed ${rounds} ${rounds === 1 ? 'time' : 'times'} during publishing. Press ${WorktreeVocabulary.syncAndCheckAgainConst}.`
  }

  /** Wait reason after automatic incoming sync rounds during conflict resolution hit the limit (WS-CNF-10, D16). */
  static syncRoundsExceeded(rounds: number): string {
    return `The repository changed during ${rounds} sync rounds. Press ${WorktreeVocabulary.syncAndCheckAgainConst}.`
  }

  /** Wait reason when an automatic out-of-date re-sync brought incoming edits on reviewed files (D16). */
  static baseChanged(paths: readonly string[], conflicts = false): string {
    if (paths.length > 0)
      return `The repository base changed, these files differ: ${paths.slice(0, 20).join(', ')}${paths.length > 20 ? ', …' : ''}. Review and approve again.`
    return conflicts
      ? 'The repository base changed and brought conflicts; resolve them, then review and approve again.'
      : 'The repository base changed; review and approve again.'
  }

  /** A review whose files changed after the person read them; the press that prepares them again. */
  static reviewChanged(paths: readonly string[]): string {
    return `Changed since this review was read: ${paths.slice(0, 20).join(', ')}${paths.length > 20 ? ', …' : ''}. Press ${WorktreeWords.recheckConst}, then review the changes again.`
  }

  /** The publication gate refused the worktree at preparation: what it named, one line each, and how to go on. */
  static refusedOf(problems: string): string {
    return `${problems.split('\n').join('; ')}. Delete leftover svn conflict files, remove conflict markers and settle conflicted paths in the worktree, then press ${WorktreeWords.recheckConst}.`
  }

  /** Wait reason and card headline when a pinned external carries worktree edits (D29, WS-EXT-01). */
  static pinnedExternalReason(mount: string, pinRevision?: number): string {
    return pinRevision === undefined
      ? `${mount} is pinned and has your edits`
      : `${mount} is pinned at r${pinRevision} and has your edits`
  }

  /** Confirmation prompt for `Drop external edits…` naming the edited files in the pinned external (D29). */
  static dropExternalEditsConfirm(mount: string, paths: readonly string[]): string {
    if (paths.length === 0)
      return `Save and revert your edits in ${mount}, then continue Finish? The pin stays unchanged.`
    const list = paths.slice(0, 10).join(', ') + (paths.length > 10 ? ', …' : '')
    return `Save and revert your edits in ${mount} (${list}), then continue Finish? The pin stays unchanged.`
  }

  static outcome(session: SessionInfo | undefined, section: import('../../sessionManager/sessionManagerApi.types').SessionWorkflowInfo | undefined,
    acceptedAt: number, saved?: { result: string; revisions: readonly { repository: string; revision: number }[]; lines: readonly string[] }):
    { kind: 'waiting' | 'uncertain'; detail: string } | { kind: 'running' } | { kind: 'done'; revision: string; output: string } {
    if (section?.open) {
      if (section.rounds.some((round) => round.steps.some((step) => step.state === 'waits' || step.state === 'failed'))
        && !section.rounds.some((round) => round.steps.some((step) => step.state === 'running')))
        return { kind: 'waiting', detail: section.summary }
      return { kind: 'running' }
    }
    const outcome = session?.worktree?.outcome
    if (outcome && outcome.at >= acceptedAt) {
      if (outcome.result === 'committed' || outcome.result === 'nothing')
        return { kind: 'done', revision: outcome.revisions.join(', '), output: outcome.lines.join('\n') }
      return { kind: 'waiting', detail: outcome.lines.join('\n') || outcome.result }
    }
    if (section && !section.open && session?.retiredWorktree)
      return { kind: 'done', revision: session.retiredWorktree.revisions.join(', '), output: section.summary }
    if (section && !section.open && section.kind === 'git-finish' && section.revisions?.length)
      return { kind: 'done', revision: section.revisions.join(', '), output: section.summary }
    if (saved) {
      if (saved.result === 'committed' || saved.result === 'nothing' || saved.result === 'never-started' || saved.result === 'discarded')
        return { kind: 'done', revision: saved.revisions.map((entry) => `${entry.repository}:r${entry.revision}`).join(', '), output: saved.lines.join('\n') }
      return { kind: 'waiting', detail: saved.lines.join('\n') || saved.result }
    }
    return { kind: 'uncertain', detail: 'The original Finish outcome is not available. Verify its source result before another approval.' }
  }

  static legacyActionTitle(action: SessionSvnActionInfo): string {
    const stage = action.stage
    if (action.kind === 'update-main') {
      if (stage === 'updating') return 'Updating the main copy'
      else if (stage === 'resolving') return 'Claude resolves the conflicts of the main-copy update'
      else if (stage === 'verifying') return 'Checking the files the conflict resolver edited in the main copy'
      else if (stage === 'diffing') return 'Showing the merge of the resolved files'
      else if (stage === 'recording') return 'Reading whether the main copy holds the landed revisions'
    }
    if (stage === 'committing') return 'Committing the selected files'
    else if (stage === 'changes') return 'Review the changes in Session actions'
    else if (stage === 'main-update') return 'Update the main copy from Session actions'
    else if (stage === 'stopping') return 'Stopping the session before its Finish'
    else if (stage === 'evidence') return 'Reading what the worktree committed'
    else if (stage === 'checks') return "Running the project's checks"
    else if (stage === 'updating') return 'Updating the worktree to HEAD before the review'
    else if (stage === 'cleaning') return 'Running svn cleanup in the worktree'
    else if (stage === 'resolving') return 'Claude resolves the conflicts of the update'
    else if (stage === 'merging') return 'The merger settles the conflicts the rules left'
    else if (stage === 'verifying') return 'Checking the files the conflict resolver edited'
    else if (stage === 'fixing') return `Checking the conflicts after ${WorktreeVocabulary.checkConflictsConst}`
    else if (stage === 'diffing') return 'Showing the merge of the resolved files'
    else if (stage === 'reviewing')
      return action.review === null
        ? 'Waiting for the commit review'
        : `Waiting for the commit review ${action.review.index} of ${action.review.count}: ${action.review.scopeRoot}`
    else if (stage === 'removing') return 'Removing the worktree'
    else if (stage === 'recording') return 'Writing how the Finish ended'
    else
      throw new Error(`Unknown SVN action stage: ${JSON.stringify(stage satisfies never)}`)
  }

  static wait(kind: WorktreeWaitKind): { title: string; tone: 'wait' | 'error' } {
    switch (kind) {
      case 'review': case 'waiting-for-review': return { title: 'Ready for validation', tone: 'wait' }
      case 'conflict-person': return { title: 'Conflicts need your decision', tone: 'wait' }
      case 'checks-failed': return { title: 'Checks failed', tone: 'error' }
      case 'repository-busy': return { title: 'Repository keeps changing', tone: 'wait' }
      case 'published-with-differences': return { title: 'Published with differences', tone: 'error' }
      case 'worker-lost': return { title: 'Worker needs to be resumed', tone: 'error' }
      case 'changed-outside': return { title: 'Worktree changed outside Finish', tone: 'wait' }
      case 'removal-blocked': return { title: 'Worktree removal is blocked', tone: 'wait' }
      // Written when the Host lost a run of the Finish, or cannot account for its children.
      case 'host-unhealthy': return { title: 'Processes may still run', tone: 'error' }
      case 'svn-failed': return { title: 'SVN step failed', tone: 'error' }
      case 'locked': return { title: 'Working copy is locked', tone: 'wait' }
      case 'auth': return { title: 'SVN sign-in needed', tone: 'error' }
      case 'pinned-external': return { title: 'A selected external is pinned', tone: 'wait' }
      case 'partially-landed': return { title: 'Some repositories were published', tone: 'wait' }
      case 'never-started': return { title: 'The worker never started', tone: 'error' }
      case 'worker-busy': return { title: 'The worker is not idle', tone: 'wait' }
      case 'discard-requested': return { title: 'Discard requested', tone: 'wait' }
      case 'install-failed': return { title: 'Install failed', tone: 'error' }
      default: throw new Error(`Unknown worktree wait: ${JSON.stringify(kind satisfies never)}`)
    }
  }

  static step(step: FinishStep | undefined): string {
    switch (step) {
      case undefined: return 'Worktree'
      case 'syncing': return 'Updating the worktree to HEAD before the review'
      case 'worker-resolving': return 'The worker is resolving conflicts'
      case 'checking': return "Running the project's checks"
      case 'reviewing': return 'Ready for validation'
      case 'awaiting-idle': return 'Waiting for the worker to become idle'
      case 'committing': return 'Committing the approved files'
      case 'verifying': return 'Verifying the published files'
      case 'disposing': return 'Preserving and reverting setup and check changes'
      case 'stopping-worker': return 'Stopping the worker after verification'
      case 'removing': return 'Removing the worktree'
      case 'recording': return 'Recording the Finish result'
      default: throw new Error(`Unknown Finish step: ${JSON.stringify(step satisfies never)}`)
    }
  }

  static presentation(state: WorktreeLifecycle): Pick<WorktreeView, 'title' | 'tone' | 'actions'> {
    if (state.unreadable !== undefined) return { title: 'Saved worktree state requires a compatible client; inspect the preserved record before recovery', tone: 'error',
      actions: [{ id: 'open-in-vscode', label: WorktreeVocabulary.openInVsCodeConst, primary: false }] }
    const published = (WorktreePublication.retain(state).publication?.revisions.length ?? 0) > 0
    if (state.execution?.limit?.reachedAt !== undefined && (state.phase === 'finishing' || state.phase === 'waiting'))
      return { title: WorktreeWords.limitTitleOf(state, state.execution.limit), tone: 'wait', actions: WorktreeWords.actions(state) }
    if (state.wait?.kind === 'removal-blocked' && published)
      return { title: 'Changes published; worktree removal is blocked', tone: 'wait', actions: WorktreeWords.actions(state) }
    const row = state.pendingSetupAgreement !== undefined ? { title: "The project's Finish checks changed", tone: 'wait' as const }
      : state.environment?.pending ? { title: 'Refresh the worktree environment', tone: 'wait' as const }
      : WorktreeWords.syncedOnly(state) ? { title: 'Worktree synced; Finish not started', tone: 'running' as const }
      : state.step === 'reviewing' && state.knownIncoming !== undefined ? { title: `${WorktreeWords.prepareAgainConst} for incoming changes`, tone: 'wait' as const }
      // A preparation that found nothing to publish leaves none; its review follows in the same drive.
      : state.step === 'reviewing' && state.preparation?.checkedAt === undefined && (state.wait !== undefined || state.preparation !== undefined)
        ? { title: 'Preparation needs to run again', tone: 'wait' as const }
      : state.step === 'reviewing' && state.wait === undefined
      ? WorktreeWords.reviewReady(state) ? WorktreeWords.wait('review') : { title: 'Preparing the synced review', tone: 'running' as const }
      : state.wait === undefined ? { title: SvnActionStages.installOf(state.execution ?? {}) !== null ? 'Installing dependencies for changed inputs'
        // An owner without declared checks runs none while its review is prepared (D15).
        : state.step === 'checking' && state.execution?.checks.length === 0 ? 'Preparing the synced review'
        // The badge named the worker while the merger worked (008).
        : state.step === 'worker-resolving' && state.execution?.merger !== undefined && state.execution.merger.endedAt === undefined ? 'The merger is resolving conflicts'
        : WorktreeWords.step(state.step), tone: 'running' as const }
      : state.wait.kind === 'conflict-person' && state.syncConflictSet !== undefined && !SvnConflictFlow.unsettled(state.syncConflictSet)
        ? { title: 'Conflicts settled', tone: 'wait' as const } : WorktreeWords.wait(state.wait.kind)
    switch (state.phase) {
      case 'active': return { title: 'Worktree active', tone: 'running', actions: [] }
      case 'kept': {
        const conflicts = (state.syncConflictSet?.entries.filter((entry) => entry.state !== 'settled').length ?? state.conflictMemory?.paths.length ?? 0) + (state.syncConflictSet?.more ?? 0)
        const kept = state.execution?.ending === 'keep' ? 'Published, worktree kept' : 'Worktree kept'
        return { title: conflicts === 0 ? kept : `${kept} with ${conflicts} conflict${conflicts === 1 ? '' : 's'}`, tone: 'done', actions: WorktreeWords.actions(state) }
      }
      case 'removed': return { title: state.execution?.neverStartedReason === undefined ? 'Worktree removed' : 'Never started; nothing to land', tone: 'done', actions: [] }
      case 'landed': return { title: state.execution?.evidence.length === 0 && !published ? 'Nothing to land' : 'Changes published', tone: 'done', actions: [] }
      case 'waiting': case 'finishing': return { ...row, actions: WorktreeWords.actions(state) }
      default: throw new Error(`Unknown worktree phase: ${JSON.stringify(state.phase satisfies never)}`)
    }
  }

  /**
   * What holds the step at the idle gate: publication, or the sync after the worker settled the
   * conflicts Jamat handed it. Null before the first look and for every other step.
   */
  static idleWaitOf(state: WorktreeLifecycle): string | null {
    if (state.awaitingIdleReason === undefined) return null
    if (state.step === 'awaiting-idle')
      return `The worker is not idle: ${state.awaitingIdleReason}. ${WorktreeWords.idleDelayConst}; press ${WorktreeVocabulary.publishNowConst} if it has already finished.`
    if (state.step === 'syncing' && state.wait === undefined)
      return `The worker is ending its turn on the conflicts Jamat handed it: ${state.awaitingIdleReason}. ${WorktreeWords.idleDelayConst}; press ${WorktreeVocabulary.syncNowConst} if it has already finished.`
    return null
  }

  /**
   * The worker owns the open conflicts while its handoff for them stands, with no wait for the person
   * and no merger; "need you" there sent the person to a press the sync did not need.
   */
  /** Who settles the conflicts of an action: the person, unless Jamat handed a Finish's conflicts to the worker. */
  static conflictOwnerOf(state: WorktreeLifecycle | undefined, kind: SvnActionKind): SvnConflictOwner {
    if (state === undefined || kind === 'update-main') return 'person'
    return state.step === 'worker-resolving' && state.wait === undefined && state.execution?.merger === undefined
      && state.handoff?.key.startsWith(`conflicts:${state.actionId}:`) === true ? 'worker' : 'person'
  }

  /**
   * A ready or worker sync without conflicts leaves `finishing`/`checking` with an action id and no
   * execution (svn-worktrees.md, Sync before Finish): nothing runs until a Finish press adopts it.
   */
  static syncedOnly(state: WorktreeLifecycle): boolean {
    return state.phase === 'finishing' && state.step === 'checking' && state.execution === undefined && state.wait === undefined
  }

  static reviewReady(state: WorktreeLifecycle): boolean {
    return state.review !== undefined && state.preparation?.checkedAt !== undefined
      && (state.hasWindow === true || state.wait?.kind === 'waiting-for-review' || state.wait?.kind === 'review')
  }

  /**
   * A lost worker's wait leads with Resume worker, the press its reason names, and always keeps Keep
   * and Discard, which the reason names too. Its wait offered no resume, and Back to work left the
   * worker dead (UA1-J14R-3).
   */
  static actions(state: WorktreeLifecycle, endingOptions?: WorktreeActionEndingOptions): SessionWorkflowAction[] {
    const actions = WorktreeWords.stepActions(state, endingOptions)
    if (state.unreadable !== undefined || !WorkerResumePolicy.isLost(state)) return actions
    if (state.wait?.kind !== 'worker-lost')
      return actions.some((action) => action.id === 'resume-worker') ? actions
        : [...actions, { id: 'resume-worker', label: WorktreeVocabulary.resumeWorkerConst, primary: false, place: 'step' }]
    const decisions = WorktreeWords.decisions(state).filter((decision) => !actions.some((action) => action.id === decision.id))
    return [{ id: 'resume-worker', label: WorktreeVocabulary.resumeWorkerConst, primary: true, place: 'step' },
      ...actions.map((action) => ({ ...action, primary: false })), ...decisions]
  }

  private static decisions(state: WorktreeLifecycle): SessionWorkflowAction[] {
    const keep: SessionWorkflowAction = { id: 'keep', label: WorktreeVocabulary.keepWorktreeConst, primary: false }
    if (WorktreePublication.hasPublished(state))
      return [keep, { id: 'remove-worktree', label: WorktreeVocabulary.removeWorktreeConst, primary: false }]
    return [keep, { id: 'discard', label: WorktreeVocabulary.discardWorktreeConst, primary: false,
      confirm: WorktreeWords.discardConfirm(WorktreePublication.uncertain(state)) }]
  }

  private static stepActions(state: WorktreeLifecycle, endingOptions?: WorktreeActionEndingOptions): SessionWorkflowAction[] {
    if (state.unreadable !== undefined) return []
    const [keep, discard] = WorktreeWords.decisions(state)
    const back: SessionWorkflowAction[] = WorktreeTransitions.beforeCommit(state) ? [{ id: 'back-to-work', label: WorktreeVocabulary.backToWorkConst, primary: false }, ...WorktreeWords.confirmStopped(state)] : []
    if (state.execution?.limit?.reachedAt !== undefined && (state.phase === 'finishing' || state.phase === 'waiting')) {
      const limit = state.execution.limit
      const stopWord = WorktreeWords.limitStopWordOf(limit.role)
      return [
        { id: 'keep-waiting', label: WorktreeVocabulary.keepWaitingConst, primary: true, place: 'step', role: limit.role },
        { id: 'stop-step', label: WorktreeVocabulary.stopOf(stopWord), primary: false, place: 'step', role: limit.role,
          ...limit.runId === undefined ? {} : { runId: limit.runId } },
        ...limit.role === 'commit' ? [] : [...back, keep, discard],
      ]
    }
    const mergerFailed = state.execution?.mergerFailed === true || state.execution?.merger?.endedAt !== undefined
    const helper = state.wait !== undefined && !(state.wait.kind === 'conflict-person' && state.step === 'worker-resolving'
      && !mergerFailed && (state.syncConflictSet?.entries ?? []).some(SvnMergerLauncher.forAgent))
    const alternate: SessionWorkflowAction[] = [...(state.verified?.length ?? 0) > 0 ? [{ id: 'update-main' as const, label: WorktreeVocabulary.updateMainCopyConst, primary: false, confirmLive: [] }] : [],
      ...back, ...helper ? [{ id: 'solve-with-agent' as const, label: WorktreeVocabulary.fixWithHelperConst, primary: false }] : [],
      { id: 'open-in-vscode', label: WorktreeVocabulary.openInVsCodeConst, primary: false }, keep, discard]
    // A new preparation updates the worktree first, so Discard of a kept one does not wait behind it.
    if (state.phase === 'kept') return [...state.execution?.neverStartedReason === undefined
      ? [{ id: 'prepare-worktree' as const, label: WorktreeVocabulary.updateAndCheckAgainConst, primary: true }] : [], discard]
    if (state.wait?.kind === 'discard-requested') return [{ ...discard, primary: true },
      { id: 'prepare-worktree', label: WorktreeVocabulary.finishConst, primary: false }, keep]
    if (state.phase === 'waiting' && state.step === undefined) return [
      { id: 'open-in-vscode', label: WorktreeVocabulary.openInVsCodeConst, primary: false }, keep, discard]
    if (state.stoppedFailure !== undefined) return [{ id: 'finish-again', label: WorktreeVocabulary.retryConst, primary: true, place: 'step' }, ...alternate]
    if (state.pendingSetupAgreement !== undefined)
      return [
        { id: 'acknowledge-checks', label: WorktreeVocabulary.acknowledgeAndContinueConst, primary: true, place: 'step', acknowledgeSetup: state.pendingSetupAgreement.hash },
        ...back,
        keep,
        discard,
      ]
    if (state.environment?.pending) return [
      { id: 'confirm-environment', label: state.environment.checksPolicy === undefined ? WorktreeVocabulary.environmentIsReadyConst : WorktreeVocabulary.confirmChecksPolicyConst, primary: true, place: 'step',
        confirm: state.environment.checksPolicy === undefined ? 'Does the worktree environment match the listed dependency inputs? If a dependency changed, install it first. Automated checks run next.'
          : 'Checks changed in the worktree. Continue using the main working copy checks? The new worktree checks will not run. Confirm that dependencies and the environment are also ready.' },
      { id: 'refresh-preparation', label: WorktreeVocabulary.readInputsAgainConst, primary: false }, ...alternate]
    if (state.step === 'worker-resolving') {
      const merger = state.execution?.merger
      const resolve: SessionWorkflowAction[] = state.wait !== undefined && (merger === undefined || merger.endedAt !== undefined)
        && (state.syncConflictSet?.entries ?? []).some(SvnMergerLauncher.forAgent) ? [{ id: 'resolve-with-agent', label: WorktreeVocabulary.mergeWithAgentConst, primary: false, place: 'step' }] : []
      return [{ id: 'finish-again', label: WorktreeVocabulary.checkConflictsConst, primary: true, place: 'step' }, ...resolve,
        ...(merger === undefined ? [] : [{ id: 'open-merger' as const, label: WorktreeVocabulary.openMergerConst, primary: false, runId: merger.runId },
          ...merger.endedAt === undefined ? [{ id: 'stop-agent' as const, label: WorktreeVocabulary.stopOf('merger'), primary: false, runId: merger.runId }] : []]), ...alternate]
    }
    if (state.step === 'reviewing') {
      const publishable = WorktreeWords.reviewReady(state) && state.knownIncoming === undefined
      const needsPreparation = state.preparation?.checkedAt === undefined && state.knownIncoming === undefined
        && (state.wait !== undefined || state.preparation !== undefined)
      const tools: SessionWorkflowAction[] = [
        ...back.map((action) => action.id === 'back-to-work' ? { ...action, place: 'step' as const } : action),
        { id: 'open-in-vscode', label: WorktreeVocabulary.openInVsCodeConst, primary: false, place: 'step' },
      ]
      const empty = state.review?.selection.length === 0
      const publishActions: SessionWorkflowAction[] = []
      if (publishable) {
        if (empty) {
          publishActions.push({ id: 'finish-again', label: WorktreeVocabulary.completeWithoutCommitConst, primary: true, place: 'step', requiresCommit: true })
        } else {
          const canContinue = endingOptions?.continueOffer?.ok === true
          const requested = endingOptions?.defaultEnding ?? 'remove'
          const preferred: FinishEnding = requested === 'continue' && !canContinue ? 'remove' : requested
          const removeAction: SessionWorkflowAction = {
            id: 'finish-again',
            label: WorktreeVocabulary.publishAndRemoveConst,
            primary: preferred === 'remove',
            place: 'step',
            requiresCommit: true,
            ending: 'remove',
          }
          const continueOffer = endingOptions?.continueOffer
          const continueAction: SessionWorkflowAction | null = continueOffer === undefined ? null : {
            id: 'finish-again',
            label: WorktreeVocabulary.publishContinueConst,
            primary: preferred === 'continue',
            place: 'step',
            requiresCommit: true,
            ending: 'continue',
            note: continueOffer.ok
              ? 'Updates the main copy, removes the worktree and resumes this session in the main copy'
              : continueOffer.reason,
            ...continueOffer.ok ? {} : { disabledReason: continueOffer.reason },
          }
          const keepAction: SessionWorkflowAction = {
            id: 'finish-again',
            label: WorktreeVocabulary.publishKeepConst,
            primary: preferred === 'keep',
            place: 'step',
            requiresCommit: true,
            ending: 'keep',
            keepWorktree: true,
            note: 'Updates the main copy; the worktree and its agent stay for more work',
          }
          const ordered = [removeAction, ...continueAction === null ? [] : [continueAction], keepAction]
          publishActions.push(...ordered.filter((item) => item.primary), ...ordered.filter((item) => !item.primary))
        }
      }
      return [...publishActions,
        { id: 'refresh-preparation', label: WorktreeVocabulary.recheckFilesConst, primary: needsPreparation, place: 'step',
          ...needsPreparation ? {} : { note: 'Only after you edit files in the worktree' } },
        { id: 'prepare-worktree', label: WorktreeVocabulary.updateAndCheckAgainConst, primary: state.knownIncoming !== undefined, place: 'step',
          ...state.knownIncoming === undefined ? { note: 'Only to take newer repository changes first' } : {} }, ...tools, keep, discard]
    }
    // A stopped check or install waits with Retry and Fix with helper; Back to work ended the Finish
    // with nothing to press (worktree 103, J17).
    if (state.step === 'checking' && state.execution?.runId !== undefined && state.execution.verdict === undefined)
      return [{ id: 'stop-run', label: SvnActionStages.installOf(state.execution) === null ? WorktreeVocabulary.stopOf('check') : WorktreeVocabulary.stopOf('install'), primary: false, place: 'step',
        runId: state.execution.runId }, ...WorktreeWords.confirmStopped(state)]
    if (state.wait?.kind === 'published-with-differences') return [{ id: 'finish-again', label: WorktreeVocabulary.verifyAgainConst, primary: true },
      { id: 'review-correction', label: WorktreeVocabulary.reviewCorrectiveChangesConst, primary: false, confirm: 'Sync and review a corrective publication while retaining the original revision?' }, ...alternate]
    if (state.wait?.kind === 'checks-failed') return [{ id: 'finish-again', label: WorktreeVocabulary.runChecksAgainConst, primary: true, place: 'step' },
      { id: 'override-checks', label: WorktreeVocabulary.publishDespiteFailedChecksConst, primary: false, overrideChecks: true, confirm: 'Continue despite the failed checks?' },
      ...alternate.map((action) => action.id === 'back-to-work' ? { ...action, note: 'Sends the check log to the worker' } : action)]
    if (state.wait?.kind === 'worker-busy') return [{ id: 'finish-again', label: WorktreeVocabulary.syncNowConst, primary: true, place: 'step', confirmWorking: true,
      confirm: `Sync although ${WorktreeWords.busyOf(state.wait.reason) ?? 'the worker is not idle'}?` },
      ...alternate]
    if (state.wait?.kind === 'pinned-external') {
      const pinned = state.execution?.pinnedExternal
      return [
        { id: 'open-in-vscode', label: WorktreeVocabulary.openInVsCodeConst, primary: true },
        { id: 'refresh-preparation', label: WorktreeVocabulary.recheckFilesConst, primary: false, place: 'step' },
        ...back,
        ...pinned === undefined ? [] : [{
          id: 'drop-external-edits' as const,
          label: WorktreeVocabulary.dropExternalEditsConst,
          primary: false,
          place: 'step' as const,
          external: pinned.mount,
          confirm: WorktreeWords.dropExternalEditsConfirm(pinned.mount, pinned.paths),
        }],
        keep,
        discard,
      ]
    }
    if (state.wait?.kind === 'removal-blocked') {
      const unpublished = state.execution?.unpublished
      if (unpublished !== undefined && (unpublished.paths.length > 0 || unpublished.sessions.length > 0))
        return [
          { id: 'keep', label: WorktreeVocabulary.keepWorktreeConst, primary: true },
          ...unpublished.sessions.length === 0 ? [{
            id: 'remove-worktree' as const,
            label: WorktreeVocabulary.removeWorktreeConst,
            primary: false,
            confirmUnpublished: unpublished.paths,
            confirm: WorktreeWords.removeUnpublishedConfirm(unpublished.paths),
          }] : [],
          ...(state.verified?.length ?? 0) > 0 ? [{ id: 'update-main' as const, label: WorktreeVocabulary.updateMainCopyConst, primary: false, confirmLive: [] }] : [],
          { id: 'open-in-vscode', label: WorktreeVocabulary.openInVsCodeConst, primary: false },
        ]
      const holders = (state.execution?.removalHolders ?? [])
        .filter((holder): holder is typeof holder & { startedAt: number } => holder.startedAt !== null)
      const stopHolders = holders.map((holder) => ({ pid: holder.pid, startedAt: holder.startedAt }))
      if (stopHolders.length > 0)
        return [
          { id: 'stop-holders', label: WorktreeVocabulary.stopHoldersOf(holders.map((holder) => holder.name)), primary: true, place: 'step', stopHolders },
          { id: 'finish-again', label: WorktreeVocabulary.tryRemovalAgainConst, primary: false, place: 'step' },
          ...alternate,
        ]
    }
    if (state.wait !== undefined) return [{ id: 'finish-again', label: WorktreeWords.waitRetryLabelOf(state.wait.kind), primary: true, place: 'step' }, ...alternate]
    if (state.step === 'syncing' && state.awaitingIdleReason !== undefined) return [{ id: 'finish-again', label: WorktreeVocabulary.syncNowConst, primary: false, place: 'step',
      confirmWorking: true, confirm: `Sync although ${state.awaitingIdleReason}?` }, ...alternate]
    if (state.step === 'awaiting-idle') return [{ id: 'finish-again', label: WorktreeVocabulary.retryConst, primary: true, place: 'step' },
      { id: 'confirm-busy', label: WorktreeVocabulary.publishNowConst, primary: false, place: 'step',
        confirm: `Publish although ${state.awaitingIdleReason ?? 'the worker is not idle'}? Jamat holds input to the worker and checks the reviewed files again before the commit.` },
      ...back, keep, discard]
    if (WorktreeWords.syncedOnly(state)) return [{ id: 'finish-again', label: WorktreeVocabulary.finishConst, primary: true, place: 'step' }, ...alternate]
    if (state.phase === 'finishing' && state.execution === undefined)
      return [{ id: 'finish-again', label: WorktreeVocabulary.retryConst, primary: true, place: 'step' }, ...alternate]
    return []
  }

  private static limitStopWordOf(role: WorktreeLimitedRole): string {
    switch (role) {
      case 'check': return 'check'
      case 'install': return 'install'
      case 'sync-hold': return 'sync'
      case 'commit': return 'publish'
      case 'merger-start': case 'merger': return 'merger'
      case 'resolver': return 'resolver'
      case 'helper': return 'helper'
      default: throw new Error(`Unknown limited role: ${JSON.stringify(role satisfies never)}`)
    }
  }

  private static limitTitleOf(state: WorktreeLifecycle, limit: WorktreeStepLimit): string {
    const minutes = WorktreeStepLimits.minutesOf(limit)
    const role = limit.role
    switch (role) {
      case 'check': {
        const name = state.execution?.checks[state.execution.checkCursor]?.name
        return name === undefined ? `Check runs for ${minutes} min` : `Check ${name} runs for ${minutes} min`
      }
      case 'install': return `Install runs for ${minutes} min`
      case 'sync-hold': return `Sync runs for ${minutes} min`
      case 'commit': return `Publishing runs for ${minutes} min`
      case 'merger-start': return `The merger runs for ${minutes} min`
      case 'merger': return `The merger runs for ${minutes} min`
      case 'resolver': return `The resolver runs for ${minutes} min`
      case 'helper': return `The helper runs for ${minutes} min`
      default: throw new Error(`Unknown limited role: ${JSON.stringify(role satisfies never)}`)
    }
  }

  private static waitRetryLabelOf(kind: WorktreeWaitKind): string {
    switch (kind) {
      case 'checks-failed': return WorktreeVocabulary.runChecksAgainConst
      case 'conflict-person': return WorktreeVocabulary.checkConflictsConst
      case 'changed-outside': return WorktreeVocabulary.recheckFilesConst
      case 'repository-busy': return WorktreeVocabulary.syncAndCheckAgainConst
      case 'published-with-differences': return WorktreeVocabulary.verifyAgainConst
      case 'partially-landed': return WorktreeVocabulary.publishTheRestConst
      case 'removal-blocked': return WorktreeVocabulary.tryRemovalAgainConst
      case 'auth': return WorktreeVocabulary.retryAfterSignInConst
      case 'worker-busy': return WorktreeVocabulary.syncNowConst
      case 'install-failed': return WorktreeVocabulary.retryConst
      case 'review': case 'waiting-for-review': case 'worker-lost': case 'host-unhealthy':
      case 'svn-failed': case 'locked': case 'pinned-external': case 'never-started': case 'discard-requested':
        return WorktreeVocabulary.retryConst
      default: throw new Error(`Unknown worktree wait: ${JSON.stringify(kind satisfies never)}`)
    }
  }

  /**
   * Discard cannot take back what a partial publication already committed: the confirm names those
   * revisions and says the rest goes with the worktree. `remaining` is unknown until a press measured it.
   * `uncertain` names the revisions an interrupted commit may have landed as, none of them proven ours.
   * `mounts` names the mount of a repository whose name another one of the worktree has, as the result does.
   */
  /** Wait reason and card summary for unpublished files or live sessions blocking removal (D18). */
  static unpublishedFilesText(paths: readonly string[], sessions: readonly string[]): string {
    const fileText = paths.length === 0 ? ''
      : `${paths.length} ${paths.length === 1 ? 'file was' : 'files were'} not published: ${paths.slice(0, 10).join(', ')}${paths.length > 10 ? ', …' : ''}.`
    const sessionText = sessions.length === 0 ? ''
      : `${sessions.length === 1 ? 'Session' : 'Sessions'} ${sessions.join(', ')} still ${sessions.length === 1 ? 'works' : 'work'} in this worktree.`
    if (sessionText !== '' && fileText !== '') return `${sessionText} ${fileText}`
    return sessionText || fileText || 'Unpublished files remain in this worktree.'
  }

  /** Confirmation prompt for `Remove worktree…` naming the exact unpublished files (D18). */
  static removeUnpublishedConfirm(paths: readonly string[]): string {
    const list = paths.slice(0, 10).join(', ') + (paths.length > 10 ? ', …' : '')
    return `Remove this worktree and its ${paths.length} unpublished ${paths.length === 1 ? 'file' : 'files'} (${list})? Already published revisions stay in SVN.`
  }

  /**
   * Confirmation prompt for Discard before any revision is published (D17: once anything is published,
   * Discard is refused and `Remove worktree…` with the unpublished list is offered instead).
   * `uncertain` names the revisions an interrupted commit may have landed as, none of them proven ours.
   */
  static discardConfirm(uncertain: readonly string[], counts?: { changedFiles?: number; conflicts?: number }): string {
    const warning = uncertain.length === 0 ? ''
      : `An interrupted commit may have landed: ${uncertain.join('; ')}. Jamat could not prove which one is ours; inspect them first. `
    return `${warning}${WorktreeWords.discardQuestion(counts)}`
  }

  private static discardQuestion(counts?: { changedFiles?: number; conflicts?: number }): string {
    const files = counts?.changedFiles ?? 0
    const conflicts = counts?.conflicts ?? 0
    if (files > 0 && conflicts > 0)
      return `Discard this worktree and its ${files} changed ${files === 1 ? 'file' : 'files'} (${conflicts} ${conflicts === 1 ? 'conflict' : 'conflicts'})?`
    if (files > 0)
      return `Discard this worktree and its ${files} changed ${files === 1 ? 'file' : 'files'}?`
    if (conflicts > 0)
      return `Discard this worktree and its ${conflicts} open ${conflicts === 1 ? 'conflict' : 'conflicts'}?`
    return 'Discard this worktree and its uncommitted changes?'
  }

  /** Offered only for an ended or lost run whose stop Jamat could not prove; the confirm names the press it goes on with. */
  private static confirmStopped(state: WorktreeLifecycle): SessionWorkflowAction[] {
    const runId = state.execution?.runId
    if (runId === undefined || state.execution?.stopRefusedRunId !== runId) return []
    const press = state.execution.stopRefusedPress ?? 'back-to-work'
    let then: string
    switch (press) {
      case 'back-to-work': then = 'Return to work?'; break
      case 'keep': then = 'Then keep the worktree?'; break
      case 'discard': then = 'Then discard the worktree?'; break
      case 'commit': then = `Then ${WorktreeWords.tryAgainConst.toLowerCase()}?`; break
      default: throw new Error(`Unknown stop press: ${JSON.stringify(press satisfies never)}`)
    }
    return [{ id: 'confirm-stopped', label: WorktreeVocabulary.confirmStoppedConst, primary: false, runId,
      confirm: `Confirm that this run and all its child processes have stopped. ${then}` }]
  }

  static command(action: SessionWorkflowAction): SessionWorkflowCommand | undefined {
    switch (action.id) {
      case 'refresh-preparation': return { operation: 'sessions.finishWorktree', body: { choice: 'commit', refreshPreparation: true } }
      case 'confirm-environment': return { operation: 'sessions.finishWorktree', body: { choice: 'commit', confirmEnvironment: true } }
      case 'later': return action.deferQueued === true ? { operation: 'sessions.updateMain', body: { deferQueued: true } } : undefined
      case 'open-in-vscode': case 'open-merger': case 'open-folder': case 'open-worker':
      case 'resolve-in-editor': case 'review-publish': case 'show-saved-copies': case 'reload-review':
        return undefined
      case 'agree-setup': case 'retry-setup': return { operation: 'sessions.retrySetup', body: action.acknowledgeSetup === undefined ? {} : { acknowledgeSetup: action.acknowledgeSetup } }
      case 'acknowledge-checks': return { operation: 'sessions.finishWorktree', body: { choice: 'commit', acknowledgeSetup: action.acknowledgeSetup } }
      case 'cancel-setup': return { operation: 'sessions.discardWorktree', body: {} }
      case 'keep': case 'discard': return { operation: 'sessions.finishWorktree', body: { choice: action.id } }
      case 'remove-worktree': return {
        operation: 'sessions.finishWorktree',
        body: {
          choice: 'remove',
          ...action.confirmUnpublished === undefined ? {} : { confirmUnpublished: action.confirmUnpublished },
        },
      }
      case 'prepare-worktree': return { operation: 'sessions.finishWorktree', body: { choice: 'commit' } }
      case 'review-correction': return { operation: 'sessions.finishWorktree', body: { choice: 'commit', reviewCorrection: true } }
      case 'override-checks': return { operation: 'sessions.finishWorktree', body: { choice: 'commit', overrideChecks: true } }
      case 'finish-again': return { operation: 'sessions.finishWorktree', body: { choice: 'commit', ...(action.overrideChecks ? { overrideChecks: true } : {}),
        ...(action.confirmWorking ? { confirmWorking: true } : {}) } }
      case 'repair-and-retry': return { operation: 'sessions.finishWorktree', body: { choice: 'commit', repairLock: true } }
      case 'drop-external-edits': return { operation: 'sessions.finishWorktree', body: { choice: 'commit', dropExternalEdits: action.external } }
      case 'keep-waiting': return action.role === 'resolver'
        ? { operation: 'sessions.updateMain', body: { keepWaiting: true } }
        : { operation: 'sessions.finishWorktree', body: { choice: 'commit', keepWaiting: true } }
      case 'stop-step': return {
        operation: 'sessions.finishWorktree',
        body: { choice: 'commit', ...action.role === undefined ? {} : { stopStep: action.role } },
      }
      case 'stop-holders': return action.stopHolders === undefined || action.stopHolders.length === 0
        ? undefined
        : { operation: 'sessions.finishWorktree', body: { choice: 'commit', stopHolders: action.stopHolders } }
      case 'confirm-busy': return { operation: 'sessions.finishWorktree', body: { choice: 'commit', confirmWorking: true } }
      case 'back-to-work': return { operation: 'sessions.backToWork', body: {} }
      case 'confirm-stopped': return { operation: 'sessions.backToWork', body: { confirmStoppedRunId: action.runId } }
      case 'resolve-with-agent': return { operation: 'sessions.finishWorktree', body: { choice: 'commit', agent: true } }
      case 'update-main': return { operation: 'sessions.updateMain', body: { confirmLive: action.confirmLive } }
      case 'leave-out-of-backups': return { operation: 'sessions.updateMain', body: { excludeFromBackups: action.pattern } }
      case 'restore-backup': return { operation: 'sessions.restoreBackup', body: action.actionId === undefined ? {} : { actionId: action.actionId } }
      case 'accept-landed': return { operation: 'sessions.acceptLanded', body: {} }
      case 'delete-leftover': return { operation: 'sessions.deleteLeftover', body: { path: action.path, confirm: action.confirmPaths } }
      case 'close-landed': return WorktreeWords.command({ ...action, id: 'remove-row' })
      case 'open-review-readonly': return undefined
      case 'solve-with-agent': return { operation: 'sessions.solveWithAgent', body: {} }
      case 'resume-worker': return { operation: 'sessions.reopen', body: {} }
      case 'commit-close': case 'commit-continue': case 'commit-explicit': return { operation: 'sessions.finishMain', body: { mainChoice: action.id } }
      case 'close-session': return { operation: 'sessions.finishMain', body: { mainChoice: 'close' } }
      case 'cancel-finish': return { operation: 'sessions.finishMain', body: { mainChoice: 'cancel' } }
      case 'check-finish': return { operation: 'sessions.finishMain', body: { mainChoice: 'check' } }
      case 'continue-main': return { operation: 'sessions.retryContinuation', body: {} }
      case 'start-linked-session': return { operation: 'sessions.startLinkedContinuation', body: {} }
      case 'stop-agent': case 'stop-run': return action.runId === undefined ? undefined : { operation: 'sessions.finalize', sessionId: action.runId, body: { expect: 'stop' } }
      case 'remove-run': return action.runId === undefined ? undefined : { operation: 'sessions.remove', sessionId: action.runId, body: {} }
      case 'remove-row': return { operation: 'sessions.remove', body: {} }
      default: throw new Error(`Unknown workflow action: ${JSON.stringify(action.id satisfies never)}`)
    }
  }

  static decorate(info: SessionInfo): void {
    for (const section of [...info.actions?.sections ?? [], ...info.workflow === undefined ? [] : [info.workflow]]) WorktreeWords.commandSection(section)
    if (info.svnAction !== undefined) {
      const action = info.svnAction
      action.title = action.kind === 'update-main' ? action.needs ?? WorktreeWords.legacyActionTitle(action) : info.worktreeView?.title ?? WorktreeWords.legacyActionTitle(action)
      if (action.kind === 'update-main' && info.worktreeView !== undefined)
        info.worktreeView = { ...info.worktreeView, title: action.title, tone: action.needs === null ? 'running' : 'wait' }
    }
    if (info.worktree !== undefined) info.worktree.questions = { local: WorktreeWords.question(info, true), remote: WorktreeWords.question(info, false) }
  }

  /**
   * The `sessions worktree` answer with the press of every button, as `decorate` gives the snapshot:
   * a worker reads what each action sends instead of guessing it from its label (027-i111).
   */
  static withCommands(value: SessionWorktreeState): SessionWorktreeState {
    const view = value.worktreeView
    for (const section of [...value.actions?.sections ?? [], ...value.workflow === null ? [] : [value.workflow]]) WorktreeWords.commandSection(section)
    return view?.actions === undefined ? value
      : { ...value, worktreeView: { ...view, actions: view.actions.map((action) => ({ ...action, command: WorktreeWords.command(action) })) } }
  }

  private static commandSection(section: SessionWorkflowInfo): void {
    section.actions = section.actions.map((action) => ({ ...action, command: WorktreeWords.command(action) }))
    if (section.card !== undefined) {
      const decoratePress = <T extends SessionWorkflowAction>(press: T): T => {
        const command = WorktreeWords.command(press)
        return command === undefined ? press : { ...press, command }
      }
      section.card = {
        ...section.card,
        primary: section.card.primary === null ? null : decoratePress(section.card.primary),
        alternatives: section.card.alternatives.map(decoratePress),
        more: section.card.more.map(decoratePress),
      }
    }
    if (section.validation?.runs !== undefined)
      section.validation = { ...section.validation, runs: section.validation.runs.map((run) => ({ ...run, stop: { ...run.stop, command: WorktreeWords.command(run.stop) } })) }
  }

  private static startsWorkflow(kind: 'svn' | 'git'): NonNullable<WorktreeQuestionView['startsWorkflow']> {
    switch (kind) {
      case 'svn': return ['commit', 'discard']
      case 'git': return ['merge']
      default: throw new Error(`Unknown worktree kind: ${JSON.stringify(kind satisfies never)}`)
    }
  }

  static question(session: SessionInfo, local: boolean): WorktreeQuestionView | null {
    const worktree = session.worktree
    if (worktree === undefined || session.life !== 'ended' && session.life !== 'lost' && !(local && worktree.liveFinish === true)) return null
    if (session.svnAction !== undefined && (session.svnAction.needs === null || local)) return null
    const choices: WorktreeQuestionView['choices'] = []
    for (const choice of worktree.choices) {
      switch (choice) {
        case 'commit': if (session.admits.includes('finalize')) choices.push({ id: choice, title: 'Prepare for completion', note: 'updates the worktree and externals, resolves conflicts and runs checks; then waits while you run the app, review and confirm publication', glyph: '✓', submitLabel: 'Prepare' }); break
        case 'merge': if (session.admits.includes('finalize')) choices.push({ id: choice, title: 'Merge back', note: `reviews the worktree changes, then merges into ${worktree.branch}'s base and removes the worktree`, glyph: '⇤', submitLabel: 'Merge' }); break
        case 'keep': choices.push(worktree.cleanup?.phase === 'pending' ? { id: choice, title: 'Remove automatically', note: worktree.cleanup.summary, glyph: '↻', submitLabel: null }
          : { id: choice, title: 'Keep worktree', note: 'decide later; the row keeps Finish…', glyph: '—', submitLabel: null, closeLabel: WorktreeVocabulary.keepWorktreeConst }); break
        case 'discard': if (local && (session.admits.includes('discardWorktree') || worktree.liveFinish === true)) choices.push({ id: choice, title: 'Discard worktree', note: WorktreeWords.discardNote(worktree.kind), glyph: '✕', submitLabel: 'Discard worktree', danger: true }); break
        case 'remove': break
        default: throw new Error(`Unknown Finish choice: ${JSON.stringify(choice satisfies never)}`)
      }
    }
    if (!choices.some((choice) => choice.submitLabel !== null)) return null
    return { label: 'Worktree', choices, chosenDefault: choices.find((choice) => choice.id === 'commit' || choice.id === 'merge')?.id ?? 'keep',
      ...(local ? { startsWorkflow: WorktreeWords.startsWorkflow(worktree.kind) } : {}) }
  }

  private static discardNote(kind: 'svn' | 'git'): string {
    switch (kind) {
      case 'svn': return 'removes the worktree and its uncommitted changes; nothing is saved'
      case 'git': return 'throws the branch, the directory and its unmeasured changes away'
      default: throw new Error(`Unknown worktree kind: ${JSON.stringify(kind satisfies never)}`)
    }
  }
}
