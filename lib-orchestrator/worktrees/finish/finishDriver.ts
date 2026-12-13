import { WorktreeLeaseHeld } from '../worktreeLease'
import { FinishStepPolicy } from './finishStepPolicy'
import { FinalizeSteps } from './finalizeSteps'
import { FinishFlow } from './finishFlow'
import { SyncExecution } from './syncExecution'
import { FinishState } from './finishState'
import { CheckExecution } from './checkExecution'
import { ReviewStep } from './reviewStep'
import { FinishCompletion } from './finishCompletion'
import { PublicationStep } from './publicationStep'
import { ConflictStep } from './conflictStep'
import { PreparationStep } from './preparationStep'
import type { FinishDriverDeps } from './finishDriver.types'
export type { FinishDriverDeps, FinishDriverPorts } from './finishDriver.types'
import { relative, resolve } from 'node:path'
import { SessionWorkflows } from '../../sessionManager/worktreeSessionRuntime'
import { SvnWaitHelper } from '../conflicts/svnWaitHelper'
import { ErrorText } from '../../shared/errorText'
import { PathCompare } from '../../shared/pathCompare'
import { SvnCommitMessageCheck } from '../../svn/svnCommitMessageCheck'
import { SvnWorktreeEvidence } from '../../svn/svnWorktreeEvidence'
import type { SessionRecord, SessionRecordCommitReceipt, SvnActionVerdict } from '../../sessionManager/worktreeSessionRecords'
import type { SessionConflictDelegated, SessionFinishPress, SessionsOpResult, SvnConflictDelegateRequest, SvnFinishWorktreeResult } from '../../sessionManager/sessionManagerApi.types'
import { SvnConflictFlow, type SvnOverrideSide } from '../conflicts/svnConflictFlow'
import { SvnConflictIdentity } from '../conflicts/svnConflictIdentity'
import { WorktreeWords } from '../view/worktreeWords'
import { SvnConflictWords } from '../conflicts/svnConflictWords'
import { SvnWorktreeRemoval } from '../removal/svnWorktreeRemoval'
import { BlockedRemovalRetry } from '../removal/blockedRemovalRetry'
import { WorktreeLifecycleMigration } from '../worktreeLifecycleMigration'
import { WorktreeRecovery } from '../worktreeRecovery'
import type { WorktreeLifecycle, SvnStepJournalEntry, WorktreeEvent } from '../worktreeState'
import type { FinishEnding, WorktreeStopPress } from '../worktreeExecution'
import { ContinueEligibility } from '../continueEligibility'
import { WorktreeTransitions } from '../worktreeTransitions'
import { WorktreePublication } from '../worktreePublication'
import { ChecksStep } from './checksStep'
import { CommitStep } from './commitStep'
import { ReviewCandidates } from './reviewCandidates'
import { VerifyStep } from './verifyStep'
import { DispositionStep } from './dispositionStep'
import { FinishProjection } from './finishProjection'
import { SvnRevisionLabels } from './svnRevisionLabels'
import type { MainCopyUpdate } from '../landing/mainCopyUpdate'
import { LandedRows } from '../landing/landedRows'
import { WorktreeAgentTasks } from '../worktreeAgentTasks'

export class FinishDriver {
  static readonly stopLimitMillisecondsConst = 60_000
  private readonly deps: FinishDriverDeps
  private readonly reviews: ReviewCandidates
  private readonly checks: ChecksStep
  private readonly commit: CommitStep
  private readonly verify: VerifyStep
  private readonly dispositions: DispositionStep
  private readonly conflicts: SvnConflictFlow
  private readonly flow: FinishFlow
  private readonly syncExecution: SyncExecution
  private readonly state: FinishState
  private readonly checkExecution: CheckExecution
  private readonly reviewStep: ReviewStep
  private readonly completion: FinishCompletion
  private readonly publication: PublicationStep
  private readonly conflictStep: ConflictStep
  private readonly preparation: PreparationStep
  private readonly driving = new Map<string, Promise<void>>()
  /** Sessions whose automatic main-copy UPDATE waits for the drive to end; one at a time per session. */
  private readonly updatesQueued = new Set<string>()

  constructor(deps: FinishDriverDeps) {
    this.deps = deps
    this.reviews = new ReviewCandidates(deps)
    this.checks = new ChecksStep(deps.records, deps.handoffs)
    this.commit = new CommitStep(deps)
    this.verify = new VerifyStep(deps.records, deps.svn)
    this.dispositions = new DispositionStep(deps.records, deps.svn)
    this.conflicts = new SvnConflictFlow({ svn: deps.svn, briefs: deps.resolver.briefs, handover: deps.results,
      resolutions: deps.resolutions, savedDirectoryOf: (id) => deps.results.savedDirectoryOf(id),
      withMarkers: deps.resolver.withMarkers, now: deps.now })
    this.state = new FinishState(deps)
    this.preparation = new PreparationStep(deps, this.state)
    this.checkExecution = new CheckExecution(deps, this.state, this.checks, this.preparation)
    this.reviewStep = new ReviewStep(deps, this.state, this.reviews)
    this.completion = new FinishCompletion(deps, this.state, (record) => this.conflictStep.stopHelper(record))
    this.publication = new PublicationStep(deps, this.state, this.completion, this.commit, this.verify, (id, entry) => this.recoverCommit(id, entry), this.preparation)
    this.conflictStep = new ConflictStep(deps, this.state, this.conflicts)
    this.syncExecution = new SyncExecution(deps, this.state)
    this.flow = new FinishFlow((id) => deps.records.get(id)?.worktreeLifecycle, {
      syncing: (id, state) => this.syncExecution.run(id, state),
      'worker-resolving': (id, state) => this.conflictStep.run(id, state),
      checking: (id) => this.checkExecution.runChecks(id),
      reviewing: (id, state) => this.reviewStep.run(id, state),
      'awaiting-idle': (id) => this.publication.publish(id),
      committing: (id) => this.publication.publish(id),
      verifying: (id) => this.publication.verifyCurrent(id),
      disposing: async (id, state) => {
        // An approved empty selection had nothing to prepare; the disposition proves the worktree clean itself.
        const empty = state.approvedAt !== undefined && state.review?.selection.length === 0
        if ((state.verified?.length ?? 0) === 0 && state.preparation?.checkedAt === undefined && !empty) {
          await this.preparation.invalidate(id, 'This older completion has no verified assembly. Prepare and confirm it before cleanup.')
          return false
        }
        const ending: FinishEnding = state.execution?.ending ?? 'remove'
        switch (ending) {
          case 'keep': {
            // The result is written before the phase leaves `finishing`, so a restart in between records it again.
            await this.completion.recordKept(id)
            await this.dispositions.run(id, deps.results.savedDirectoryOf(state.actionId!), 'keep')
            await deps.liveness(id, 'disposing')
            this.updateAfterLanding(id)
            return false
          }
          case 'remove': case 'continue': {
            await this.dispositions.run(id, deps.results.savedDirectoryOf(state.actionId!), ending)
            await deps.liveness(id, 'disposing')
            return true
          }
          default: throw new Error(`Unknown Finish ending: ${JSON.stringify(ending satisfies never)}`)
        }
      },
      'stopping-worker': (id) => this.completion.stop(id),
      removing: async (id) => {
        await this.completion.remove(id)
        this.updateAfterLanding(id)
        return true
      },
      recording: async (id) => {
        await this.completion.recordResult(id)
        this.updateAfterLanding(id)
        return false
      },
    }, async (id, state) => {
      if (state.execution?.pendingLog !== undefined) await this.state.keepAttempt(id, state.execution.pendingLog)
    })
  }

  async start(sessionId: string, press: SessionFinishPress): Promise<SessionsOpResult<{ actionId: string | null }>> {
    return this.deps.sync.withControl(sessionId, () => this.startCurrent(sessionId, press))
  }

  private async startCurrent(sessionId: string, press: SessionFinishPress): Promise<SessionsOpResult<{ actionId: string | null }>> {
    const initial = this.deps.records.get(sessionId)
    if (initial?.worktreeLifecycle?.unreadable !== undefined)
      return { ok: false, code: 'invalid-spec', detail: initial.worktreeLifecycle.unreadable }
    if (press.ending === 'continue' && initial !== null) {
      const eligibility = ContinueEligibility.of(initial, press.requestedBy === 'peer' ? 'remote' : 'local')
      if (!eligibility.ok) return { ok: false, code: 'invalid-spec', detail: `${eligibility.refusal}: ${eligibility.reason}` }
    }
    if (initial?.worktree?.kind !== 'svn') return { ok: false, code: 'invalid-spec', detail: 'Finish requires an SVN worktree' }
    // The press answers before its steps run, so a second press can meet this Finish's own svn write.
    try { await this.deps.commands.lease.checkAndRelease(initial.worktree.worktreePath) }
    catch (error) {
      if (error instanceof WorktreeLeaseHeld) return { ok: false, code: 'merge-pending', detail: error.message }
      throw error
    }
    const result = await this.deps.commands.lease.within(initial.worktree.worktreePath, 'finish', async (): Promise<SessionsOpResult<{ actionId: string | null }>> => {
      let record = this.deps.records.get(sessionId)!
      if (press.choice === 'merge') return { ok: false, code: 'invalid-spec', detail: 'Use Commit for an SVN worktree' }
      if (press.choice === 'commit' && !FinalizeSteps.prepares(record))
        return { ok: false, code: 'never-started', detail: FinishDriver.neverStarted(record) }
      const prior = record.worktreeLifecycle ?? WorktreeLifecycleMigration.fromOld(record)
      if (press.choice === 'commit' && prior?.stoppedFailure !== undefined && press.requestedBy !== 'window')
        return { ok: false, code: 'svn-failed', detail: prior.stoppedFailure }
      if (press.requestedBy !== 'window' && prior?.owner === 'person' && (prior.phase === 'finishing' || prior.phase === 'waiting')) {
        const changed = await this.deps.svn.present(initial.worktree!.worktreePath)
          ? await this.deps.svn.changes(initial.worktree!.worktreePath) : { ok: true as const, value: [] }
        if (!changed.ok) return { ok: false, code: 'svn-failed', detail: changed.detail }
        if (press.choice === 'commit' || changed.value.length > 0 || (prior.conflictMemory?.paths.length ?? 0) > 0)
          return { ok: false, code: 'person-only', detail: 'The person holds this Finish' }
      }
      if (press.choice === 'discard' && press.requestedBy !== 'window' && prior !== null) {
        const requested = await this.requestDiscard(sessionId, initial.worktree!.worktreePath, prior, press.reason)
        if (requested !== null) return requested
      }
      if (press.choice === 'commit') {
        // A removal that failed past its rename left only `<name>.deleting`: Retry resumes it, and the
        // removal proves the identity of that aside itself.
        const aside = prior?.step === 'removing' && !await this.deps.svn.present(record.worktree!.worktreePath)
        const owner = aside ? { ok: true as const } : await this.deps.svn.ownerCheck(SvnWorktreeRemoval.locationOf(record.worktree!))
        if (!owner.ok) return { ok: false, code: 'svn-failed', detail: owner.detail }
        if (press.acknowledgeSetup !== undefined || prior?.execution === undefined || prior.step !== undefined && FinishStepPolicy.steps[prior.step].prepare) {
          const declared = await this.deps.checks.declaredAfter(record, press.acknowledgeSetup)
          if (!declared.ok) return declared.result
        }
      }
      await this.activate(sessionId, press)
      if (press.choice === 'commit' && prior?.stoppedFailure !== undefined)
        await this.state.write(sessionId, (state) => ({ ...state, stoppedFailure: undefined, retryFrom: state.journal.length }))
      record = this.deps.records.get(sessionId)!
      let state = record.worktreeLifecycle!
      const actor = press.requestedBy === 'window' ? 'person' : 'agent'
      if (press.choice === 'keep' || press.choice === 'discard') {
        const changes = await this.deps.svn.present(initial.worktree!.worktreePath)
          ? await this.deps.svn.changes(initial.worktree!.worktreePath) : { ok: true as const, value: [] }
        if (!changes.ok) return { ok: false, code: 'svn-failed', detail: changes.detail }
        state = this.deps.records.get(sessionId)!.worktreeLifecycle!
        const dirty = changes.value.length > 0 || (state.conflictMemory?.paths.length ?? 0) > 0
        const event: WorktreeEvent = press.choice === 'keep' ? { kind: 'keep', dirty }
          : { kind: 'discard', dirty, permit: actor === 'person' ? { kind: 'discard', by: 'person', at: this.deps.now() }
            : { kind: 'clean', provedAt: this.deps.now(), allowed: [] } }
        const transition = WorktreeTransitions.next(state, event, actor)
        if (!transition.ok) return { ok: false, code: 'person-only', detail: transition.refusal }
        try { await this.conflictStep.stopHelper(record, false, press.choice) }
        catch (error) { return { ok: false, code: 'merge-pending', detail: ErrorText.of(error) } }
        if (!await this.deps.records.update(sessionId, (record) => {
          const current = record.worktreeLifecycle
          if (current === undefined || current.actionId !== state.actionId) return null
          const latest = WorktreeTransitions.next(current, event, actor)
          if (!latest.ok) return null
          const observed = event.kind === 'keep' ? { publication: { ...WorktreePublication.retain(latest.state).publication!, remaining: SvnWorktreeEvidence.unpublished(changes.value) } } : {}
          return { ...record, worktreeLifecycle: { ...latest.state, ...observed, version: current.version + 1 } }
        })) return { ok: false, code: 'review-stale', detail: 'The Finish changed while stopping its helper; read it again' }
        this.deps.changed()
        if (press.choice === 'keep') await this.completion.recordResult(sessionId, 'kept')
      }
      else if (press.choice === 'commit') {
        if (press.confirmEnvironment === true) {
          if (actor !== 'person') return { ok: false, code: 'person-only', detail: 'Only the person confirms the refreshed worktree environment' }
          if (!await this.preparation.confirmEnvironment(sessionId)) return { ok: false, code: 'review-stale', detail: 'Environment inputs changed; prepare again' }
          return { ok: true, value: { actionId: state.actionId } }
        }
        if (press.refreshPreparation === true) {
          if (state.phase !== 'active' && (state.step === undefined || !FinishStepPolicy.steps[state.step].prepare))
            return { ok: false, code: 'merge-pending', detail: 'Preparation cannot replace a running publication or recovery' }
          if (state.step === 'checking' && state.execution?.runId !== undefined && state.execution.verdict === undefined)
            return { ok: false, code: 'merge-pending', detail: 'Wait for the current check to end' }
          await this.deps.commands.accept(initial.worktree!.worktreePath)
          await this.state.write(sessionId, (current) => ({ ...current, phase: 'finishing', step: 'checking', wait: undefined,
            preparation: undefined, approvedAt: undefined, review: undefined, checks: undefined,
            execution: { ...current.execution!, preparationRound: 0, checkCursor: 0, checkBefore: undefined, runId: undefined, verdict: undefined, refresh: undefined } }))
          return { ok: true, value: { actionId: state.actionId } }
        }
        // Only the person blesses svn changes made outside Jamat; the review that follows shows them. Once a
        // commit may have run, its approval stays: recovery and verification judge the publication against it.
        if (state.wait?.kind === 'changed-outside') {
          if (actor !== 'person') return { ok: false, code: 'person-only', detail: 'Only the person accepts svn changes made outside Jamat' }
          await this.deps.commands.accept(initial.worktree!.worktreePath)
          if (WorktreeTransitions.beforeCommit(state))
            await this.state.write(sessionId, (current) => ({ ...current, review: undefined, approvedAt: undefined,
              ...FinishStepPolicy.requiresApproval(current.step) ? { step: 'syncing' as const, preparation: undefined } : {} }))
          state = this.deps.records.get(sessionId)!.worktreeLifecycle!
        }
        if (press.reviewCorrection === true) {
          if (actor !== 'person' || state.wait?.kind !== 'published-with-differences')
            return { ok: false, code: 'person-only', detail: 'A corrective publication requires the person to review a published difference' }
          await this.deps.commands.accept(initial.worktree!.worktreePath)
          await this.state.write(sessionId, (current) => ({ ...current, actionId: this.deps.newId(), corrective: true,
            phase: 'finishing', step: 'syncing', wait: undefined, review: undefined, approvedAt: undefined,
            owner: actor, hasWindow: true, execution: { ...current.execution!, evidence: [], runId: undefined, verdict: undefined, checkCursor: 0 } }))
        }
        else if (press.overrideChecks === true) {
          if (actor !== 'person') return { ok: false, code: 'person-only', detail: 'Only the person may explicitly accept failed checks' }
          if (!await this.preparation.checked(sessionId, true))
            return { ok: false, code: 'review-stale', detail: 'The failed checks no longer describe this assembly; prepare again' }
          if (actor !== 'person' || !await this.checks.override(sessionId, actor))
            return { ok: false, code: 'person-only', detail: 'Only the person may explicitly accept failed checks' }
          await this.reviewStep.review(sessionId)
          return { ok: true, value: { actionId: state.actionId } }
        }
        if (press.reviewCorrection === true) return { ok: true, value: { actionId: this.deps.records.get(sessionId)!.worktreeLifecycle!.actionId } }
        if (actor === 'agent' && state.owner === 'person' && (state.phase === 'finishing' || state.phase === 'waiting'))
          return { ok: false, code: 'person-only', detail: 'The person holds this Finish' }
        if (press.selection !== undefined && actor !== 'person')
          return { ok: false, code: 'person-only', detail: 'Approve the selection in Session actions' }
        if (state.step === 'checking' && state.execution?.runId !== undefined && state.execution.verdict === undefined)
          return { ok: false, code: 'merge-pending', detail: 'The declared check is still running' }
        if (press.reviewVersion !== undefined && state.version !== press.reviewVersion)
          return { ok: false, code: 'review-stale', detail: 'This review is outdated' }
        if (press.selection !== undefined) {
          // Only a review takes a selection; the staleness read below would send a later step back to it.
          if (state.step !== 'reviewing') return { ok: false, code: 'review-stale', detail: 'This review is outdated' }
          const invalid = await this.preparation.refuseStale(sessionId, 'assembly')
          if (invalid !== null) return { ok: false, code: 'review-stale', detail: invalid }
          if (state.preparation?.checkedAt === undefined) {
            const reason = 'Checks have not finished for this assembly'
            await this.preparation.invalidate(sessionId, reason)
            return { ok: false, code: 'review-stale', detail: reason }
          }
          const findings = press.selection.length === 0 || press.repositories !== undefined ? []
            : SvnCommitMessageCheck.blocking(press.message ?? '')
          if (findings.length > 0)
            return { ok: false, code: 'message-unchecked', detail: findings.map(SvnCommitMessageCheck.wordOf).join('; ') }
          if (press.reviewVersion === undefined) return { ok: false, code: 'review-stale', detail: 'Open the current review before approving it' }
          if (state.wait?.kind === 'waiting-for-review' || state.wait?.kind === 'review') {
            await this.state.write(sessionId, (current) => ({ ...current, phase: 'finishing', wait: undefined, hasWindow: true }), false)
            state = this.deps.records.get(sessionId)!.worktreeLifecycle!
          }
          const selection = press.selection.map((path) => relative(initial.worktree!.worktreePath, path).replace(/\\/g, '/') || '.')
          // Approve persists last, so a throw inside it left nothing approved: a refusal with its reason, never
          // the uncertain "may have accepted" outcome (Finish 072).
          const ending: FinishEnding | undefined = press.ending ?? (press.keepWorktree === true ? 'keep' : undefined)
          let approved: Awaited<ReturnType<ReviewCandidates['approve']>>
          try {
            approved = await this.reviews.approve(sessionId, { selection, message: press.message ?? '', source: press.messageSource ?? 'unknown',
              acknowledged: [...press.acknowledgedFindings ?? []], repositories: press.repositories, reviewVersion: press.reviewVersion,
              ...ending === undefined ? {} : { ending } })
          }
          catch (error) { return { ok: false, code: 'svn-failed', detail: ErrorText.of(error) } }
          if (!approved.ok) return approved
          await this.state.write(sessionId, (current) => ({ ...current, execution: { ...current.execution!, confirmBusy: press.confirmWorking }, owner: actor }))
          await this.reviewStep.prepareRoots(sessionId)
        }
        else if (state.step === 'reviewing' && state.review !== undefined) {
          await this.state.write(sessionId, (current) => ({ ...current, phase: 'finishing', step: 'syncing', wait: undefined,
            owner: actor, hasWindow: actor === 'person', review: undefined, approvedAt: undefined, preparation: undefined,
            execution: { ...current.execution!, reviewWaitAt: current.wait?.kind === 'waiting-for-review' ? current.wait.at : current.execution?.reviewWaitAt,
              checkCursor: 0, checkBefore: undefined, runId: undefined, verdict: undefined } }))
        }
        else if (state.step === 'worker-resolving') {
          const refused = await this.conflictStep.checkConflicts(sessionId, press.agent === true, press.confirmWorking)
          if (refused !== null) return { ok: false, code: 'svn-failed', detail: refused }
          const stopRefused = await this.conflictStep.supervise(sessionId)
          if (stopRefused !== null) return { ok: false, code: 'merge-pending', detail: stopRefused }
        }
        else {
          if (state.step === 'awaiting-idle' && press.confirmWorking === true) {
            if (actor !== 'person') return { ok: false, code: 'person-only', detail: 'Only the person confirms publication while the worker is not idle' }
            await this.state.write(sessionId, (current) => ({ ...current, busyConfirmedFor: current.approvedAt }))
          }
          if (state.execution?.stopRefusedRunId !== undefined && state.execution.stopRefusedRunId === state.execution.runId)
            try { await this.conflictStep.stopHelper(record, false, 'commit') }
            catch (error) { return { ok: false, code: 'merge-pending', detail: ErrorText.of(error) } }
          await this.state.write(sessionId, (current) => ({ ...current, phase: 'finishing', step: WorktreeTransitions.resumeStep(current.step),
            wait: undefined, owner: actor, hasWindow: actor === 'person', execution: { ...current.execution!, confirmBusy: press.confirmWorking,
              stopRefusedRunId: undefined, stopRefusedPress: undefined,
              ...(WorktreeTransitions.resumeStep(current.step) === 'syncing'
                ? { checkCursor: 0, checkBefore: undefined, runId: undefined, verdict: undefined } : {}) } }))
        }
      }
      else throw new Error(`Unknown Finish choice: ${JSON.stringify(press.choice satisfies never)}`)
      return { ok: true, value: { actionId: this.deps.records.get(sessionId)?.worktreeLifecycle?.actionId ?? null } }
    })
    if (!result.ok) return result
    // The press answers once its action is saved; sync and preparation took 88 s in the Mirabia
    // worktree and the control request gave up after 60 s while the Finish went on (2026-10-30).
    this.due(sessionId)
    return result
  }

  /**
   * Ends a Finish that has published nothing yet and leaves the worktree and its live worker as they are.
   * With `confirmStoppedRunId`, the person confirms the stop Jamat could not prove; when that refusal
   * interrupted Keep, Discard or Try again, that press goes on instead of the return to work.
   */
  async backToWork(sessionId: string, actor: 'person' | 'agent', confirmStoppedRunId?: string): Promise<SessionsOpResult<{ actionId: string | null }>> {
    const initial = this.deps.records.get(sessionId)
    if (initial?.worktree?.kind !== 'svn') return { ok: false, code: 'invalid-spec', detail: 'Back to work requires an SVN worktree' }
    const press = initial.worktreeLifecycle?.execution?.stopRefusedPress
    if (confirmStoppedRunId !== undefined && press !== undefined && press !== 'back-to-work') {
      const confirmed = await this.confirmStopped(initial.worktree.worktreePath, sessionId, actor, confirmStoppedRunId, press)
      return confirmed.ok ? this.start(sessionId, { choice: press, requestedBy: 'window' }) : confirmed
    }
    return this.deps.commands.lease.within(initial.worktree.worktreePath, 'finish', async (): Promise<SessionsOpResult<{ actionId: string | null }>> => {
      const record = this.deps.records.get(sessionId)!
      const state = record.worktreeLifecycle
      if (state === undefined) return { ok: false, code: 'invalid-spec', detail: 'No Finish runs in this worktree' }
      const refused = confirmStoppedRunId === undefined ? null : FinishDriver.confirmationRefusal(state, actor, confirmStoppedRunId)
      if (refused !== null) return refused
      const transition = WorktreeTransitions.next(state, { kind: 'back-to-work' }, actor)
      if (!transition.ok) return { ok: false, code: 'person-only', detail: transition.refusal }
      try { await this.conflictStep.stopHelper(record, confirmStoppedRunId !== undefined) }
      catch (error) { return { ok: false, code: 'merge-pending', detail: ErrorText.of(error) } }
      if (!await this.deps.records.update(sessionId, (latest) => {
        const current = latest.worktreeLifecycle
        if (current === undefined || current.actionId !== state.actionId || current.step !== state.step) return null
        const next = WorktreeTransitions.next(current, { kind: 'back-to-work' }, actor)
        return next.ok ? { ...latest, worktreeLifecycle: next.state, ...latest.svnAction?.kind === 'update-main' ? {} : { svnAction: undefined } } : null
      })) return { ok: false, code: 'review-stale', detail: 'The Finish changed; read it again' }
      this.deps.changed()
      if (state.wait?.kind === 'checks-failed' && state.checks?.passed === false)
        await this.deps.handoffs.checksFailed(sessionId, state.checks.at, state.checks.logPath)
      return { ok: true, value: { actionId: state.actionId } }
    })
  }

  private async confirmStopped(root: string, sessionId: string, actor: 'person' | 'agent', runId: string, press: WorktreeStopPress): Promise<SessionsOpResult<null>> {
    return this.deps.commands.lease.within(root, 'finish', async (): Promise<SessionsOpResult<null>> => {
      const record = this.deps.records.get(sessionId)!
      const state = record.worktreeLifecycle
      if (state === undefined) return { ok: false, code: 'invalid-spec', detail: 'No Finish runs in this worktree' }
      const refused = FinishDriver.confirmationRefusal(state, actor, runId)
      if (refused !== null) return refused
      try { await this.conflictStep.stopHelper(record, true, press) }
      catch (error) { return { ok: false, code: 'merge-pending', detail: ErrorText.of(error) } }
      return { ok: true, value: null }
    })
  }

  /**
   * An agent's Discard of a worktree with changes: the worker cannot prove they are worthless, so
   * Jamat records its request as a wait and the person confirms Discard in Session actions. A clean
   * worktree answers null and is discarded as before.
   */
  private async requestDiscard(sessionId: string, root: string, prior: WorktreeLifecycle, reason: string | undefined)
    : Promise<SessionsOpResult<{ actionId: string | null }> | null> {
    const changes = await this.deps.svn.present(root) ? await this.deps.svn.changes(root) : { ok: true as const, value: [] }
    if (!changes.ok) return { ok: false, code: 'svn-failed', detail: changes.detail }
    if (changes.value.length === 0 && (prior.conflictMemory?.paths.length ?? 0) === 0) return null
    const event: WorktreeEvent = { kind: 'request-discard', at: this.deps.now(),
      reason: reason ?? 'The worker asks to discard this worktree and its uncommitted changes.' }
    const refused = WorktreeTransitions.next(prior, event, 'agent')
    if (!refused.ok) return { ok: false, code: 'merge-pending', detail: refused.refusal }
    if (!await this.deps.records.update(sessionId, (record) => {
      const current = record.worktreeLifecycle
      if (current === undefined || current.version !== prior.version) return null
      const next = WorktreeTransitions.next(current, event, 'agent')
      return next.ok ? { ...record, worktreeLifecycle: next.state } : null
    })) return { ok: false, code: 'review-stale', detail: 'The worktree changed while the Discard request was written; read it again' }
    this.deps.changed()
    return { ok: true, value: { actionId: prior.actionId } }
  }

  private static confirmationRefusal(state: WorktreeLifecycle, actor: 'person' | 'agent', runId: string): SessionsOpResult<never> | null {
    return actor !== 'person' || state.execution?.runId !== runId || state.execution.stopRefusedRunId !== runId
      ? { ok: false, code: 'person-only', detail: 'Only the person can confirm the current refused run was stopped manually' } : null
  }

  private async activate(sessionId: string, press?: SessionFinishPress): Promise<void> {
    const record = this.deps.records.get(sessionId)!
    const state = record.worktreeLifecycle ?? WorktreeLifecycleMigration.fromOld(record)
    if (state === null) throw new Error('The worktree lifecycle is unavailable')
    if (state.execution !== undefined && state.phase !== 'kept' && state.phase !== 'removed') return
    const old = record.svnAction?.kind === 'update-main' ? undefined : record.svnAction
    const declared = press?.choice === 'discard' || press?.choice === 'keep' ? { ok: true as const, steps: [] }
      : await this.deps.checks.declaredAfter(record, press?.acknowledgeSetup)
    if (!declared.ok) throw new Error(declared.result.ok ? 'Checks were refused' : declared.result.detail)
    // A ready or worker sync starts its action without an execution; its update, journal and saved
    // copies carry that id, and a new one left the update unfinished under another action (worker-agent 031).
    const started = (state.phase === 'finishing' || state.phase === 'waiting') && state.actionId !== null ? state.actionId : undefined
    const actionId = old?.actionId ?? started ?? this.deps.newId()
    const execution: NonNullable<WorktreeLifecycle['execution']> = old === undefined ? {
      root: record.worktree!.worktreePath, checks: declared.steps.map((step) => ({ ...step, scriptId: 'checks' as const })),
      checkCursor: 0, rootCursor: 0, evidence: [], requestedBy: press?.requestedBy ?? 'cli', startedAt: this.deps.now(),
      ...(press?.ending !== undefined && press.ending !== 'remove' ? { ending: press.ending } : {}),
      ...(record.worktree?.agentStartedAt === undefined ? { neverStartedReason: FinishDriver.neverStarted(record) } : {}),
    } : { ...FinishProjection.evidence(old), checks: old.checks.map((step) => ({ ...step, scriptId: 'checks' as const })) }
    const legacyCommit = old?.commit
    const review = legacyCommit === undefined ? state.review : { version: state.version + 1,
      selection: legacyCommit.selection.map((path) => relative(execution.root, path).replace(/\\/g, '/') || '.'),
      hashes: legacyCommit.hashes, message: legacyCommit.message, source: legacyCommit.messageSource ?? 'unknown',
      acknowledged: legacyCommit.acknowledgedFindings ?? [], headMovedBy: 0 }
    const step = old === undefined ? undefined : old.kind === 'discard' ? 'stopping-worker'
      : old.stage === 'stopping' || old.stage === 'evidence' || old.stage === 'committing' && old.runId === undefined
        || (old.stage === 'removing' || old.stage === 'recording') && state.removalPermit === undefined || old.stage === 'verifying' && old.commit === undefined ? 'syncing' : state.step
    if (old !== undefined && step === 'syncing' && old.stage !== 'updating' && old.stage !== 'cleaning' && old.stage !== 'diffing') {
      execution.runId = undefined
      execution.verdict = undefined
      execution.checkBefore = undefined
      execution.checkCursor = 0
    }
    let removalPermit = state.removalPermit
    if (old?.kind === 'discard' && removalPermit === undefined) {
      const changes = await this.deps.svn.changes(record.worktree!.worktreePath)
      if (!changes.ok) throw new Error(changes.detail)
      if (old.requestedBy === 'window') removalPermit = { kind: 'discard', by: 'person', at: old.startedAt }
      else if (changes.value.length === 0 && (state.conflictMemory?.paths.length ?? 0) === 0) removalPermit = { kind: 'clean', provedAt: this.deps.now(), allowed: [] }
    }
    if (!await this.deps.records.update(sessionId, (latest) => latest.worktreeLifecycle?.version !== record.worktreeLifecycle?.version ? null
      : ({ ...latest, svnAction: latest.svnAction?.kind === 'update-main' ? latest.svnAction : undefined,
      worktreeLifecycle: { ...state, legacyCommit: undefined, actionId, execution, removalPermit, version: state.version + 1,
        purpose: press?.choice === 'discard' || old?.kind === 'discard' ? 'discard' : 'finish',
        ...actionId === state.actionId ? {} : { corrective: undefined, publication: state.publication && { ...state.publication, remaining: undefined } },
        phase: state.phase === 'kept' || old === undefined ? 'active' : state.phase, step,
        wait: old === undefined ? undefined : state.wait, approvedAt: legacyCommit === undefined ? state.approvedAt : old!.startedAt,
        review: old === undefined ? undefined : review,
        owner: old === undefined ? press?.requestedBy === 'window' ? 'person' : 'agent' : state.owner,
        hasWindow: old === undefined ? press?.requestedBy === 'window' : state.hasWindow, ownerSince: old === undefined ? this.deps.now() : state.ownerSince,
        syncConflictSet: state.syncConflictSet ?? old?.conflictSet } }))) throw new Error('The Finish could not be saved')
  }

  async drive(sessionId: string): Promise<void> {
    const pending = this.driving.get(sessionId)
    if (pending !== undefined) return pending
    let yielded = false
    const work = this.deps.sync.withControl(sessionId, async () => { yielded = await this.driveCurrent(sessionId) })
      .finally(() => {
        this.driving.delete(sessionId)
        this.deps.changed()
        if (yielded) this.due(sessionId)
      })
    this.driving.set(sessionId, work)
    return work
  }

  private async driveCurrent(sessionId: string): Promise<boolean> {
    const record = this.deps.records.get(sessionId)
    if (record?.svnAction?.kind === 'update-main') {
      await this.deps.update.drive(sessionId)
      const now = this.deps.records.get(sessionId)
      // The UPDATE a blocked removal started may wait for a press; the removal and the result go on beside it (J8).
      if (now?.svnAction?.kind === 'update-main' && !FinishDriver.removingAfterPublication(now.worktreeLifecycle)) return false
    }
    if (record?.svnAction !== undefined && record.worktree?.kind === 'svn')
      await this.deps.commands.lease.within(record.worktree.worktreePath, 'finish', () => this.activate(sessionId))
    const root = this.deps.records.get(sessionId)?.worktreeLifecycle?.execution?.root
    if (root === undefined) return false
    return this.deps.commands.lease.within(root, 'finish', async () => {
      try {
        const current = this.deps.records.get(sessionId)!
        if (current.worktreeLifecycle?.phase === 'finishing')
          for (const entry of WorktreeRecovery.pending(current).filter((row) => row.kind !== 'commit'))
            if (!await this.recoverStep(sessionId, entry)) return false
        return await this.flow.advance(sessionId) === 'yield'
      } catch (error: unknown) {
        if (this.deps.records.get(sessionId)?.worktreeLifecycle?.wait?.kind !== 'changed-outside')
          await this.state.wait(sessionId, 'svn-failed', ErrorText.of(error))
        return false
      }
    })
  }

  /**
   * A sync that waited for a busy worker goes on once the worker is idle, as a Finish press would
   * without its confirmation (UA1-J14-4). The owner of the activity calls this after each look.
   */
  async workerIdle(sessionId: string): Promise<void> {
    const state = this.deps.records.get(sessionId)?.worktreeLifecycle
    const root = state?.execution?.root
    if (state?.phase !== 'waiting' || state.wait?.kind !== 'worker-busy' || root === undefined
      || this.driving.has(sessionId) || !this.deps.idle(sessionId)) return
    const resumed = await this.deps.sync.withControl(sessionId, () => this.deps.commands.lease.within(root, 'finish', async () => {
      const current = this.deps.records.get(sessionId)?.worktreeLifecycle
      if (current?.phase !== 'waiting' || current.wait?.kind !== 'worker-busy' || !this.deps.idle(sessionId)) return false
      await this.state.write(sessionId, (latest) => ({ ...latest, phase: 'finishing', wait: undefined }))
      return true
    }))
    if (resumed) await this.drive(sessionId)
  }

  due(sessionId: string): void { this.deps.detach(this.drive(sessionId), `Finishing worktree ${sessionId}`) }

  retryRemovalDue(sessionId: string): void { this.deps.detach(this.retryRemoval(sessionId), `Removing the worktree of ${sessionId} again`) }

  /**
   * A removal Windows refused goes on by itself once the holder lets go (I67, Jamat#50): no person has
   * to press Try again. `BlockedRemovalRetry` paces the attempts and decides which Finish qualifies;
   * this re-reads that under the lease, and the removal proves the directory identity and the permit
   * again as on Try again. A removal still blocked keeps its wait and its first time, and its caller is
   * not told again.
   */
  retryRemoval(sessionId: string): Promise<void> {
    const pending = this.driving.get(sessionId)
    if (pending !== undefined) return pending
    let removed = false
    const work = this.deps.sync.withControl(sessionId, async () => { removed = await this.retryRemovalCurrent(sessionId) })
      .finally(() => {
        this.driving.delete(sessionId)
        this.deps.changed()
        if (removed) this.due(sessionId)
      })
    this.driving.set(sessionId, work)
    return work
  }

  private async retryRemovalCurrent(sessionId: string): Promise<boolean> {
    const root = this.deps.records.get(sessionId)?.worktreeLifecycle?.execution?.root
    if (root === undefined) return false
    try {
      return await this.deps.commands.lease.within(root, 'finish', async () => {
        const record = this.deps.records.get(sessionId)
        if (record === null || !BlockedRemovalRetry.waiting(record, this.deps.records.list())) return false
        // The attempt counts before its first read, so a read that throws waits for the next due time too.
        await this.state.write(sessionId, (current) => ({ ...current, execution: { ...current.execution!, removalAt: this.deps.now() } }))
        await this.completion.remove(sessionId, true)
        this.updateAfterLanding(sessionId)
        return this.deps.records.get(sessionId)?.worktreeLifecycle?.step === 'recording'
      })
    } catch (error) {
      // Another client holds the worktree, or a read failed; the wait stays. The attempt counts either way,
      // so a lease held for long is asked at the retry pace, not on every reconcile pass.
      await this.deps.records.update(sessionId, (record) => {
        const state = record.worktreeLifecycle
        return state?.execution === undefined ? null
          : { ...record, worktreeLifecycle: { ...state, version: state.version + 1, execution: { ...state.execution, removalAt: this.deps.now() } } }
      })
      this.deps.report(`Session ${sessionId}: the worktree removal was not tried again: ${ErrorText.of(error)}`)
      return false
    }
  }

  /** The Finish published and now only stops its worker, removes the worktree or records the result. */
  private static removingAfterPublication(state: WorktreeLifecycle | undefined): boolean {
    const step = state?.step
    switch (step) {
      case 'stopping-worker': case 'removing': case 'recording': return true
      case undefined: case 'syncing': case 'worker-resolving': case 'checking': case 'reviewing': case 'awaiting-idle':
      case 'committing': case 'verifying': case 'disposing': return false
      default: throw new Error(`Unknown Finish step: ${JSON.stringify(step satisfies never)}`)
    }
  }

  /**
   * A Finish that published updates its main copy at once, with no press and no list of the sessions
   * working there: the person already asked for the change to land (Finish 072). Overlap protection
   * keeps the copies a running session's files need; a refused start leaves the UPDATE offer.
   */
  private updateAfterLanding(sessionId: string): void {
    if (this.updatesQueued.has(sessionId) || this.landingUpdateOf(sessionId) === null) return
    this.updatesQueued.add(sessionId)
    // Outside this drive's lease scope, after the drive: an svn write in the main copy checks every lease
    // its scope holds under it, and the worktree that lease names is gone.
    this.deps.detach(this.deps.commands.lease.outside(async () => {
      try {
        await this.settled(sessionId)
        // The drive that ended may have started or recorded an UPDATE of this landing meanwhile.
        const due = this.landingUpdateOf(sessionId)
        if (due === null) return
        const started = await this.deps.update.startUpdate(sessionId, due.mainCopy, due.requestedBy, false)
        if (!started.ok) this.deps.report(`Session ${sessionId}: UPDATE of ${due.mainCopy} did not start after the Finish (${started.detail})`)
      } finally { this.updatesQueued.delete(sessionId) }
    }), `Updating the main copy of ${sessionId}`)
  }

  /** The main copy the automatic UPDATE of this landing goes to, or null when none is due. */
  private landingUpdateOf(sessionId: string): { mainCopy: string; requestedBy: SessionFinishPress['requestedBy'] } | null {
    const record = this.deps.records.get(sessionId)
    const state = record?.worktreeLifecycle
    const outcome = record?.worktreeOutcome?.result
    // A removal Windows refused no longer holds the UPDATE back: run 098's r980 reached its main copy only
    // with another run's UPDATE 49 minutes later (J8). The UPDATE needs no worktree, only the publication.
    const ending: FinishEnding = state?.execution?.ending ?? 'remove'
    let keptPublished: boolean
    switch (ending) {
      case 'keep': keptPublished = state?.phase === 'kept'; break
      case 'remove': case 'continue': keptPublished = false; break
      default: throw new Error(`Unknown Finish ending: ${JSON.stringify(ending satisfies never)}`)
    }
    const ended = state?.phase === 'landed' || keptPublished
      || state?.phase === 'waiting' && state.wait?.kind === 'removal-blocked' && state.step === 'removing' && state.purpose !== 'discard'
    if (record === null || state === undefined || !ended || outcome !== 'committed' && outcome !== 'partial') return null
    // An UPDATE of this landing runs or waits for a press already, or one recorded what it proved.
    if (record.svnAction?.kind === 'update-main' || state.actionId !== null && this.deps.results.updateRecorded(state.actionId)) return null
    const mainCopy = LandedRows.landingOf(record)?.mainCopy
    return mainCopy === undefined ? null : { mainCopy, requestedBy: state.execution?.requestedBy ?? 'window' }
  }
  held(): ReadonlySet<string> { return new Set([...this.driving.keys(), ...this.deps.update.held()]) }
  async settled(sessionId: string): Promise<SvnFinishWorktreeResult | null> {
    let pending = this.driving.get(sessionId)
    while (pending !== undefined) {
      await pending
      pending = this.driving.get(sessionId)
    }
    return this.completion.endingOf(sessionId)
  }
  endingOf(actionId: string): SvnFinishWorktreeResult | null { return this.completion.endingOf(actionId) }
  startUpdate(...args: Parameters<MainCopyUpdate['startUpdate']>) { return this.deps.update.startUpdate(...args) }

  async foreignCommit(sessionId: string, receipts: readonly SessionRecordCommitReceipt[]): Promise<void> {
    const record = this.deps.records.get(sessionId)
    if (record?.worktree?.kind !== 'svn') return
    const root = record.worktree.worktreePath
    await this.deps.commands.lease.within(root, 'finish', async () => {
      const current = this.deps.records.get(sessionId)
      if (current?.worktree?.kind !== 'svn' || PathCompare.comparable(current.worktree.worktreePath) !== PathCompare.comparable(root)) return
      await this.activate(sessionId)
      const known = receipts.filter((receipt) => receipt.revision !== null && receipt.paths.length > 0 && PathCompare.isInside(root, receipt.scopeRoot))
      if (known.length === 0) { await this.state.wait(sessionId, 'published-with-differences', 'The external commit has no proven revision or path receipt'); return }
      const deletions = new Set<string>()
      for (const receipt of known) {
        const publication = await this.deps.svn.publicationRows(receipt.scopeRoot, receipt.paths, receipt.revision!)
        if (!publication.ok) throw new Error(publication.detail)
        for (const path of receipt.paths)
          if (publication.value.changed.some((row) => row.action === 'D' && (row.path === path || path.startsWith(row.path + '/'))))
            deletions.add(relative(root, resolve(receipt.scopeRoot, path)).replace(/\\/g, '/') || '.')
      }
      const selection = known.flatMap((receipt) => receipt.paths.map((path) => relative(root, resolve(receipt.scopeRoot, path)).replace(/\\/g, '/') || '.'))
      const hashes = await this.deps.svn.commitHashes(root, selection, 'node')
      if (!hashes.ok) throw new Error(hashes.detail)
      const roots = known.map((receipt) => ({ path: receipt.scopeRoot, own: relative(root, receipt.scopeRoot).replace(/\\/g, '/'), changed: [],
        selection: receipt.paths.map((path) => resolve(receipt.scopeRoot, path)) }))
      const bounds = await this.deps.svn.lowerBounds(roots)
      if (!bounds.ok) throw new Error(bounds.detail)
      // These receipts already exist; current HEAD is not a lower bound preceding their publication.
      const accepted = roots.map((scope, index) => ({ ...scope, bounds: { ...bounds.value[scope.own], since: known[index].revision! - 1 } }))
      await this.state.write(sessionId, (state) => ({ ...state, phase: 'finishing', step: 'verifying', wait: undefined, approvedAt: this.deps.now(),
        review: { version: state.version + 1, selection, deletions: [...deletions, ...(state.review?.deletions ?? []).filter((path) => !selection.includes(path))], hashes: { ...state.review?.hashes, ...hashes.value },
          message: state.review?.message ?? '', source: state.review?.source ?? 'unknown', acknowledged: state.review?.acknowledged ?? [], headMovedBy: 0 },
        execution: { ...state.execution!, rootCursor: 0, roots: accepted,
          evidence: SvnRevisionLabels.merged(state.execution!.evidence, known.map((receipt, index) => ({ repository: bounds.value[roots[index].own].repository,
            revision: receipt.revision!, label: 'receipt' as const, paths: receipt.paths.map((path) => FinishState.repositoryPath(bounds.value[roots[index].own].base, path)) }))) } }))
    })
    this.due(sessionId)
  }

  async noteVerdict(sessionId: string, verdict: SvnActionVerdict): Promise<boolean> {
    const record = this.deps.records.get(sessionId)
    if (record?.svnAction?.kind === 'update-main') return this.deps.update.noteVerdict(sessionId, verdict)
    if (record?.worktree?.kind === 'svn' && record.worktreeLifecycle?.execution === undefined && record.svnAction !== undefined)
      await this.deps.commands.lease.within(record.worktree.worktreePath, 'finish', () => this.activate(sessionId))
    const state = this.deps.records.get(sessionId)?.worktreeLifecycle
    if (state?.execution === undefined) return false
    const runId = state.execution.runId
    if (runId === undefined || state.phase !== 'finishing' || (state.step === undefined || !FinishStepPolicy.steps[state.step].verdict)) return false
    const run = this.deps.records.get(runId)
    // A run no record holds may be an agent task (D8): read its life off the task.
    const life = WorktreeAgentTasks.lifeOf(run, run === null ? this.deps.taskRunOf(runId) : null)
    if (life === 'live' || life === 'starting') return false
    if (run !== null && !this.deps.records.get(sessionId)?.scriptRuns?.some((entry) => entry.runId === runId)) return false
    // A lost run, or an ended one whose children the Host cannot account for, is judged all the same:
    // refusing its verdict left the step running for ever. The Finish waits for the person instead.
    const unproven = await this.deps.stopRun(runId) ? null
      : `${ConflictStep.unprovenOf(life ?? 'lost', FinishDriver.runWordOf(state, runId), ConflictStep.hostWordsOf(this.deps.stopRefusal?.(runId)))} Stop them, then press ${ConflictStep.confirmStoppedConst}.`
    const saved = await this.deps.commands.lease.within(state.execution.root, 'finish', async () => {
      const latest = this.deps.records.get(sessionId)?.worktreeLifecycle
      if (latest?.actionId !== state.actionId || latest.execution?.runId !== runId || latest.phase !== 'finishing' || latest.step !== state.step) return false
      await this.state.write(sessionId, (current) => ({ ...current, execution: { ...current.execution!,
        ...(unproven === null ? { verdict } : { verdict: { kind: 'failed' as const, reason: unproven }, stopRefusedRunId: runId,
          stopRefusedPress: current.execution!.stopRefusedRunId === runId ? current.execution!.stopRefusedPress : undefined }),
        ...(state.step === 'worker-resolving' && current.execution!.merger !== undefined
          ? { merger: { ...current.execution!.merger, endedAt: this.deps.now() } } : {}) } }))
      if (unproven !== null) await this.state.wait(sessionId, 'host-unhealthy', unproven)
      return true
    })
    if (saved && unproven === null) this.due(sessionId)
    return saved
  }

  private static runWordOf(state: WorktreeLifecycle, runId: string): string {
    if (state.step === 'worker-resolving') return 'The merger'
    const check = state.step === 'checking' ? state.execution?.checks[state.execution.checkCursor]?.name : undefined
    return check === undefined ? `The Finish run ${runId}` : `The check ${check}`
  }

  async resolveConflict(sessionId: string, request: Parameters<MainCopyUpdate['resolveConflict']>[1]) {
    const state = this.deps.records.get(sessionId)?.worktreeLifecycle
    const requestedBy = request.by === 'person' ? 'window' as const : 'cli' as const
    // A ready or worker sync hands its conflicts to the worker before any Finish holds an execution (worker-agent 031).
    if (state?.execution === undefined && state?.step === 'worker-resolving' && state.syncConflictSet !== undefined
      && this.deps.records.get(sessionId)?.svnAction?.kind !== 'update-main') {
      if (request.mergerRunId !== undefined)
        return { ok: false as const, code: 'invalid-spec' as const, detail: `Task ${request.mergerRunId} is not the live merger of session ${sessionId}` }
      return this.deps.sync.resolve(sessionId, { ...request, requestedBy })
    }
    if (state?.execution === undefined || this.deps.records.get(sessionId)?.svnAction?.kind === 'update-main') {
      if (request.mergerRunId !== undefined)
        return { ok: false as const, code: 'invalid-spec' as const, detail: `Task ${request.mergerRunId} is not the live merger of session ${sessionId}` }
      return this.deps.update.resolveConflict(sessionId, request)
    }
    let awaitingMerger = false
    const resolved = await this.deps.commands.lease.within(state.execution.root, 'resolve', async () => {
      const current = this.deps.records.get(sessionId)?.worktreeLifecycle
      const merger = current?.execution?.merger
      if (request.mergerRunId !== undefined && (merger === undefined || merger.endedAt !== undefined || merger.runId !== request.mergerRunId))
        return { ok: false as const, code: 'invalid-spec' as const, detail: `Task ${request.mergerRunId} is not the live merger of session ${sessionId}` }
      awaitingMerger = merger !== undefined && merger.endedAt === undefined
      const resolved = await this.deps.sync.resolve(sessionId, { ...request, requestedBy })
      // The last path settlement cannot outrun the merger's captured verdict and handover guards.
      if (resolved.ok && awaitingMerger) await this.state.write(sessionId, (latest) => ({ ...latest, step: 'worker-resolving' }))
      return resolved
    })
    // The drive goes on after the answer: it stops a merger with nothing left to settle, which may be the caller itself.
    if (resolved.ok) this.due(sessionId)
    return resolved
  }

  /**
   * The person's override of one merger decision (D16, V13, V20): the saved side over the worktree
   * file under the worktree lease, accepted as Jamat's change, and the entry settled by the person with
   * that side. Only before the commit, once the merger ended, while the conflicts or the review wait;
   * refused while the checks run and later. An override during the review cancels it: its
   * preparation, checks and approval go, and the Finish waits on `review` until the checks run again.
   */
  async overrideConflict(sessionId: string, request: { runId: string; path: string; side: SvnOverrideSide }): Promise<SessionsOpResult<{ path: string }>> {
    const root = this.deps.records.get(sessionId)?.worktree?.worktreePath
    if (root === undefined) return { ok: false, code: 'not-found', detail: 'The session has no worktree' }
    const result = await this.deps.commands.lease.within(root, 'resolve', async (): Promise<SessionsOpResult<{ path: string }>> => {
      const state = this.deps.records.get(sessionId)?.worktreeLifecycle
      const merger = state?.execution?.merger
      if (state === undefined || state.actionId === null || merger === undefined || merger.runId !== request.runId)
        return { ok: false, code: 'invalid-spec', detail: 'This decision belongs to a merger this Finish no longer runs' }
      if (merger.endedAt === undefined) return { ok: false, code: 'merge-pending', detail: 'The merger still works; override its decision once it ended' }
      if (!WorktreeTransitions.beforeCommit(state) || (state.step !== 'worker-resolving' && state.step !== 'reviewing'))
        return { ok: false, code: 'merge-pending', detail: `The Finish is ${state.step ?? state.phase}; a decision can be overridden only while its conflicts or its review wait` }
      const entries = state.syncConflictSet?.entries ?? []
      const entry = entries.find((candidate) => candidate.path === request.path && (candidate.kind === 'text' || candidate.kind === 'diverged'))
        ?? entries.find((candidate) => candidate.path === request.path)
      if (entry === undefined) return { ok: false, code: 'invalid-spec', detail: `${request.path} is not a conflict of this Finish` }
      const overridden = await this.conflicts.override(this.state.action(sessionId), entry, request.side)
      if (!overridden.ok) return overridden
      await this.deps.commands.accept(root)
      const settledWith = FinishDriver.optionOfSide(request.side)
      const reviewing = state.step === 'reviewing'
      await this.state.write(sessionId, (current) => ({ ...current,
        syncConflictSet: current.syncConflictSet === undefined ? undefined : { ...current.syncConflictSet,
          entries: current.syncConflictSet.entries.map((candidate) => SvnConflictIdentity.same(candidate, entry) ? { ...candidate, by: 'person' as const, settledWith } : candidate) },
        ...reviewing ? { preparation: undefined, review: undefined, approvedAt: undefined, checks: undefined } : {} }))
      if (reviewing)
        await this.state.wait(sessionId, 'review', `You chose ${SvnConflictWords.sideLabelOf(request.side)} for ${request.path}, so the review was cancelled; `
          + `press ${WorktreeWords.recheckConst} to run the checks again before you publish`)
      return { ok: true, value: { path: request.path } }
    })
    if (result.ok) this.deps.changed()
    return result
  }

  private static optionOfSide(side: SvnOverrideSide): 'keep-mine' | 'take-incoming' {
    switch (side) {
      case 'mine': return 'keep-mine'
      case 'incoming': return 'take-incoming'
      default: throw new Error(`Unknown conflict side: ${JSON.stringify(side satisfies never)}`)
    }
  }

  /**
   * Person hands one open conflict occurrence to the agent (`sessions.delegateConflict`, kept for older
   * clients): records `agentAuthorized`, which every agent has anyway (2026-12-04), then wakes the live
   * worker with a fresh handoff or starts a merger when the worker is not live.
   */
  async delegateConflict(sessionId: string, request: SvnConflictDelegateRequest): Promise<SessionsOpResult<SessionConflictDelegated>> {
    if (request.requestedBy !== 'window')
      return { ok: false, code: 'person-only', detail: 'Only you can let the agent decide a conflict, in the window' }
    const initial = this.deps.records.get(sessionId)
    if (initial?.svnAction?.kind === 'update-main')
      return { ok: false, code: 'invalid-spec', detail: 'Main-copy UPDATE conflicts cannot be delegated to a worktree worker' }
    const root = initial?.worktree?.worktreePath
    if (root === undefined) return { ok: false, code: 'not-found', detail: 'The session has no worktree' }
    const result = await this.deps.commands.lease.within(root, 'resolve', async (): Promise<SessionsOpResult<SessionConflictDelegated>> => {
      const record = this.deps.records.get(sessionId)
      const state = record?.worktreeLifecycle
      if (record === null || record === undefined || state?.step !== 'worker-resolving' || state.syncConflictSet === undefined || state.actionId === null)
        return { ok: false, code: 'merge-pending', detail: 'No Finish conflict step is waiting for a choice' }
      const set = state.syncConflictSet
      const matching = set.entries.filter((candidate) => candidate.path === request.path && (request.kind === undefined || candidate.kind === request.kind))
      const open = matching.filter((candidate) => candidate.state !== 'settled')
      if (open.length > 1)
        return { ok: false, code: 'invalid-spec', detail: `${request.path} has a ${open.map((candidate) => candidate.kind).join(' and a ')} conflict; name the kind` }
      const entry = open[0] ?? matching[0]
      if (entry === undefined) return { ok: false, code: 'invalid-spec', detail: `${request.path} is not a conflict of this Finish` }
      if (entry.state === 'settled') return { ok: false, code: 'invalid-spec', detail: `${request.path} is settled already` }
      if (entry.options.length === 0)
        return { ok: false, code: 'invalid-spec', detail: `${request.path} has no option Jamat can run; resolve it in an SVN client, then press Check again` }
      const liveMerger = state.execution?.merger !== undefined && state.execution.merger.endedAt === undefined
      const liveWorker = record.life === 'live'
      if (!liveWorker && !liveMerger && state.execution === undefined)
        return { ok: false, code: 'invalid-spec', detail: 'The worker is not running; start Finish before letting an agent resolve conflicts' }
      const delegatedTo: 'worker' | 'merger' = liveMerger ? 'merger' : liveWorker ? 'worker' : 'merger'
      const nextEntries = set.entries.map((candidate) => candidate === entry
        ? { ...candidate, agentAuthorized: true as const, ...(delegatedTo === 'merger' ? { state: 'agent' as const } : {}) }
        : candidate)
      const nextSet = { ...set, entries: nextEntries }
      if (delegatedTo === 'worker') {
        await this.state.write(sessionId, (current) => ({ ...current, phase: 'finishing', step: 'worker-resolving', wait: undefined, syncConflictSet: nextSet }))
        await this.deps.handoffs.conflicts(sessionId, `delegated-${entry.occurrenceId ?? entry.path}-${this.deps.now()}`)
        return { ok: true, value: { sessionId, path: entry.path, delegatedTo: 'worker' } }
      }
      await this.state.write(sessionId, (current) => ({ ...current, phase: 'finishing', step: 'worker-resolving', wait: undefined, syncConflictSet: nextSet }))
      if (!liveMerger) {
        await this.conflictStep.startMerger(sessionId, 'person')
        const after = this.deps.records.get(sessionId)?.worktreeLifecycle
        if (after?.execution?.merger === undefined || after.execution.merger.endedAt !== undefined)
          return { ok: false, code: 'svn-failed', detail: after?.wait?.reason ?? 'No agent is available to decide this conflict' }
      }
      return { ok: true, value: { sessionId, path: entry.path, delegatedTo: 'merger' } }
    })
    if (result.ok) { this.deps.changed(); this.due(sessionId) }
    return result
  }

  /**
   * Solve with agent (D19): the helper task beside the waiting action, on the worker's agent (D15).
   * Its id is new and no pointer names it, so the action keeps waiting and nothing judges the task.
   * When no agent can take it, the refusal names why each could not.
   */
  async solveWithAgent(sessionId: string): Promise<SessionsOpResult<{ taskId: string; title: string }>> {
    const record = this.deps.records.get(sessionId)
    const action = record === null ? undefined : FinishProjection.action(record)
    if (record === null || action?.needs === undefined || !SvnWaitHelper.offered(action))
      return { ok: false, code: 'invalid-spec', detail: 'Solve with agent needs a Finish that waits for the person' }
    const cli = this.deps.resolver.cli()
    if (!cli.ok) return { ok: false, code: 'invalid-spec', detail: cli.detail }
    const draft = SvnWaitHelper.draftOf(record, { root: action.root, briefFile: this.deps.resolver.briefs.helpBriefPathOf(sessionId, action.actionId) })
    const proposal = await WorktreeAgentTasks.propose(record, draft, await this.deps.taskChoice(), 'fallback')
    if (!proposal.ok) return { ok: false, code: 'invalid-spec', detail: `No agent can solve this wait: ${proposal.reasons.join('; ')}` }
    const text = SvnWaitHelper.briefOf({ title: record.title, sessionId, action, need: action.needs,
      workflow: SessionWorkflows.of(record, (runId) => this.deps.records.get(runId)),
      logOf: (runId) => this.deps.resolver.briefs.pathOf(sessionId, runId), cli: cli.command, instance: this.deps.resolver.instance })
    const written = await this.deps.resolver.briefs.writeHelpBrief(sessionId, action.actionId, text)
    if (!written.ok) return { ok: false, code: 'invalid-spec', detail: written.detail }
    const taskId = this.deps.newId()
    const started = await this.deps.startRun({ ...draft, ...proposal.value }, taskId)
    return started.ok ? { ok: true, value: { taskId, title: draft.title } } : started
  }

  async recoverCommit(sessionId: string, entry: SvnStepJournalEntry): Promise<boolean> {
    const record = this.deps.records.get(sessionId)
    if (record?.worktree?.kind !== 'svn') return false
    return this.deps.commands.lease.within(record.worktree.worktreePath, 'commit', async () => {
      await this.activate(sessionId)
      const state = this.deps.records.get(sessionId)!.worktreeLifecycle!
      const action = this.state.action(sessionId)
      const root = action.roots?.[action.rootCursor]
      if (root === undefined || entry.stepId !== `${state.actionId}-commit-${root.own || '.'}` && entry.stepId !== `${state.actionId}-commit-${action.rootCursor}` || entry.cwd !== root.path) {
        await this.state.wait(sessionId, 'svn-failed', 'The commit journal no longer matches its owning Finish'); return false
      }
      const recovered = await this.commit.recover(entry, root.path)
      if (recovered.kind === 'ambiguous') {
        const uncertain = { repository: root.bounds!.repository, revisions: recovered.candidates }
        await this.state.write(sessionId, (current) => ({ ...current, journal: current.journal.map((row) => row.runId === entry.runId
          ? { ...row, uncertain: recovered.candidates.length === 0 ? undefined : uncertain } : row) }))
        const named = WorktreePublication.uncertain(this.deps.records.get(sessionId)!.worktreeLifecycle!)
        await this.state.wait(sessionId, 'svn-failed', named.length === 0 ? recovered.reason
          : `${recovered.reason}. Candidates: ${named.join('; ')}. Jamat marks none of them as published without proof; inspect them in the repository.`)
        return false
      }
      await this.conflictStep.preserveRecoveryConflicts(sessionId)
      // The killed client may have left its lock, or moved some selected nodes on, before it died.
      await this.deps.commands.acceptInterrupted(root.path, root.selection ?? [])
      const cleanup = await this.deps.runner.run(sessionId, 'cleanup', root.path, ['cleanup', '--', '.'], { stepId: `${entry.stepId}-recovery-cleanup`, attempt: entry.attempt })
      if (!cleanup.ok) { await this.state.wait(sessionId, 'svn-failed', cleanup.output); return false }
      if (recovered.kind === 'not-landed') {
        const restored = await this.deps.svn.unprepareCommit(root.path, entry.preparedAdds ?? [])
        if (!restored.ok) throw new Error(restored.detail)
        await this.state.write(sessionId, (current) => ({ ...current, step: 'reviewing', approvedAt: undefined, review: undefined,
          journal: current.journal.map((row) => row.runId === entry.runId ? { ...row, endedAt: row.endedAt ?? this.deps.now(), outcome: row.outcome ?? 'other', recovered: 'not-landed', uncertain: undefined } : row.endedAt === undefined ? { ...row, endedAt: this.deps.now(), outcome: 'other' } : row) }))
        await this.reviewStep.review(sessionId)
        await this.state.wait(sessionId, 'review', 'No commit landed before the restart; review and approve again')
        return false
      }
      if (recovered.kind !== 'landed') throw new Error(`Unknown recovery: ${JSON.stringify(recovered satisfies never)}`)
      await this.commit.receipt(sessionId, root.path, recovered.revision, root.selection!.map((path) => relative(root.path, path).replace(/\\/g, '/') || '.'))
      await this.state.write(sessionId, (current) => ({ ...current, phase: 'finishing', step: 'verifying', wait: undefined,
        execution: { ...current.execution!, runId: entry.runId, evidence: SvnRevisionLabels.merged(current.execution!.evidence,
          [{ repository: root.bounds!.repository, revision: recovered.revision, label: 'receipt', paths: entry.paths }]) },
        journal: current.journal.map((row) => row.runId === entry.runId ? { ...row, endedAt: row.endedAt ?? this.deps.now(), outcome: 'ok', revision: recovered.revision, uncertain: undefined }
          : row.endedAt === undefined ? { ...row, endedAt: this.deps.now(), outcome: 'other' } : row) }))
      return true
    })
  }

  async recoverStep(sessionId: string, entry: SvnStepJournalEntry): Promise<boolean> {
    const record = this.deps.records.get(sessionId)
    if (record?.worktree?.kind !== 'svn' || record.svnAction?.kind === 'update-main') return this.deps.update.recoverStep(sessionId, entry)
    return this.deps.commands.lease.within(record.worktree.worktreePath, 'update', async () => {
    await this.activate(sessionId)
    const state = this.deps.records.get(sessionId)!.worktreeLifecycle!
    if (entry.kind === 'update' && state.preparation !== undefined && state.step !== 'syncing'
      && state.preparation.checkedAt !== undefined && state.preparation.checkedAt >= entry.startedAt) {
      await this.state.write(sessionId, (current) => ({ ...current, journal: current.journal.map((row) => row.runId === entry.runId
        ? { ...row, endedAt: this.deps.now(), outcome: 'other', output: 'Older update intent superseded by the retained verified preparation; no SVN replay performed' } : row) }))
      return true
    }
    if (entry.kind === 'cleanup' && !entry.stepId.startsWith(`${state.actionId}-conflict-`) && entry.cwd !== undefined && PathCompare.isInside(record.worktree!.worktreePath, entry.cwd)
      && entry.stepId.startsWith(`${state.actionId}-`)) {
      const cleanup = await this.deps.runner.run(sessionId, 'cleanup', entry.cwd, ['cleanup', '--', '.'],
        { stepId: entry.stepId, attempt: entry.attempt + 1 })
      if (!cleanup.ok) { await this.state.wait(sessionId, 'locked', cleanup.output); return false }
      await this.state.write(sessionId, (current) => ({ ...current, journal: current.journal.map((row) => row.runId === entry.runId
        ? { ...row, endedAt: this.deps.now(), outcome: 'ok' } : row) }))
      return true
    }
    if ((entry.kind === 'resolve' || entry.kind === 'revert' || entry.kind === 'cleanup') && entry.cwd !== undefined
      && PathCompare.isInside(record.worktree!.worktreePath, entry.cwd) && entry.stepId.startsWith(`${state.actionId}-conflict-`)) {
      await this.state.write(sessionId, (current) => ({ ...current, step: 'worker-resolving', phase: 'waiting',
        wait: { kind: 'conflict-person', at: this.deps.now(), reason: `Interrupted conflict write. Release file holders and press ${SvnConflictWords.checkAgainConst}: Jamat cleans up only its own SVN queue and leaves working text in place; for an unknown queue it saves copies and names them before any manual cleanup.` },
        journal: current.journal.map((row) => row.runId === entry.runId ? { ...row, endedAt: this.deps.now(), outcome: 'other' } : row) }))
      return false
    }
    if (state.update !== undefined && !state.update.completed) {
      await this.conflictStep.preserveRecoveryConflicts(sessionId)
      if (!await this.deps.sync.recover(sessionId, entry)) {
        await this.state.wait(sessionId, 'svn-failed', 'The interrupted update no longer matches its saved repository step'); return false
      }
      await this.state.write(sessionId, (current) => ({ ...current, step: 'syncing', phase: 'finishing', wait: undefined }))
      return true
    }
    if (entry.kind !== 'update' || entry.cwd !== state.execution!.root || entry.targetRevision === undefined || !entry.stepId.startsWith(`${state.actionId}-`)) {
      await this.state.wait(sessionId, 'svn-failed', 'The interrupted SVN step lacks its current owner and fixed target'); return false
    }
      await this.conflictStep.preserveRecoveryConflicts(sessionId)
      const cleanup = await this.deps.runner.run(sessionId, 'cleanup', entry.cwd!, ['cleanup', '--', '.'], { stepId: `${entry.stepId}-recovery-cleanup`, attempt: entry.attempt })
      if (!cleanup.ok) { await this.state.wait(sessionId, 'svn-failed', cleanup.output); return false }
      const result = await this.deps.runner.run(sessionId, 'update', entry.cwd!, ['update', '-r', String(entry.targetRevision), '--accept', 'postpone', '--', '.'],
        { stepId: entry.stepId, attempt: entry.attempt + 1, targetRevision: entry.targetRevision, baseRevision: entry.baseRevision })
      await this.deps.results.keepAttempt(state.actionId!, sessionId, { runId: result.runId, title: 'Recovered svn update' })
      await this.conflictStep.preserveRecoveryConflicts(sessionId)
      await this.state.write(sessionId, (current) => ({ ...current, step: 'syncing', phase: 'finishing', wait: undefined,
        journal: current.journal.map((row) => row.runId === entry.runId || row.endedAt === undefined && row.cwd === entry.cwd ? { ...row, endedAt: this.deps.now(), outcome: 'other' } : row) }))
      if (!result.ok && result.failure !== 'conflict') { await this.state.wait(sessionId, 'svn-failed', result.output); return false }
      return true
    })
  }

  private static neverStarted(record: SessionRecord): string {
    return `The agent never started: ${record.endedReason ?? record.launchWait?.reason ?? 'no agent start was recorded'}. Nothing to land.`
  }
}
