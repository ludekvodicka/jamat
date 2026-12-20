import { WorktreeLeaseHeld } from '../worktreeLease'
import { WorktreeSvnCommands } from '../worktreeSvnCommands'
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
import { randomUUID } from 'node:crypto'
import { readFile, rename, rm, writeFile } from 'node:fs/promises'
import { relative, resolve } from 'node:path'
import { ErrnoCode } from '../../shared/errnoCode'
import { SessionWorkflows } from '../../sessionManager/worktreeSessionRuntime'
import { SvnWaitHelper } from '../conflicts/svnWaitHelper'
import { ErrorText } from '../../shared/errorText'
import { PathCompare } from '../../shared/pathCompare'
import { VersioningDraftIdentities } from '../../versioning/versioningDraftIdentity'
import { SvnCommitMessageCheck } from '../../svn/svnCommitMessageCheck'
import type { SvnRemovalRow } from '../../svn/svn.types'
import { SvnWorktreeEvidence } from '../../svn/svnWorktreeEvidence'
import type { SessionRecord, SessionRecordCommitReceipt, SessionRecordSvnAction, SvnActionVerdict } from '../../sessionManager/worktreeSessionRecords'
import type { SessionConflictDelegated, SessionFinishPress, SessionSetupAgreement, SessionsOpResult, SvnConflictDelegateRequest, SvnFinishWorktreeResult, SvnWaitHelperReportRequest, SvnWaitHelperReportResult } from '../../sessionManager/sessionManagerApi.types'
import { SvnConflictFlow, type SvnOverrideSide } from '../conflicts/svnConflictFlow'
import { SvnConflictIdentity } from '../conflicts/svnConflictIdentity'
import { WorktreeVocabulary } from '../view/worktreeVocabulary'
import { WorktreeWords } from '../view/worktreeWords'
import { SvnConflictWords } from '../conflicts/svnConflictWords'
import type { WorktreeRemovalPermit } from '../removal/worktreeRemovalPermit'
import { SvnWorktreeRemoval } from '../removal/svnWorktreeRemoval'
import { BlockedRemovalRetry } from '../removal/blockedRemovalRetry'
import { WorktreeLifecycleMigration } from '../worktreeLifecycleMigration'
import { WorktreeRecovery } from '../worktreeRecovery'
import type { WorktreeLifecycle, WorktreeWaitHelperState, SvnStepJournalEntry, WorktreeEvent } from '../worktreeState'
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
import { WorktreeStepLimits, type WorktreeLimitedRole } from './worktreeStepLimits'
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
  /** Serializes concurrent Finish presses on one session so a second press joins or sees the first approval instead of hitting the lease (WS-CON-03, D24). */
  private readonly starting = new Map<string, Promise<unknown>>()
  /** Sessions whose automatic main-copy UPDATE waits for the drive to end; one at a time per session. */
  private readonly updatesQueued = new Set<string>()
  /** In-flight Solve-with-agent launches by session id, so concurrent presses share one start. */
  private readonly startingWaitHelper = new Map<string, Promise<SessionsOpResult<{ sessionId: string; title: string }>>>()
  /** Active helper-stop scopes (Keep, Discard, stop/removal) by session id. */
  private readonly stoppingWaitHelpers = new Map<string, number>()
  /** Single-use proof that the press just verified the assembly with freshness for this approval (WS-PUB-06). */
  private readonly freshAssembly = new Map<string, number>()

  constructor(deps: FinishDriverDeps) {
    this.deps = deps
    this.reviews = new ReviewCandidates(deps)
    this.checks = new ChecksStep(deps.records, deps.handoffs)
    this.commit = new CommitStep(deps)
    this.verify = new VerifyStep(deps.records, deps.svn, deps.now)
    this.dispositions = new DispositionStep(deps.records, deps.svn, deps.now)
    this.conflicts = new SvnConflictFlow({ svn: deps.svn, briefs: deps.resolver.briefs, handover: deps.results,
      resolutions: deps.resolutions, savedDirectoryOf: (id) => deps.results.savedDirectoryOf(id),
      withMarkers: deps.resolver.withMarkers, now: deps.now })
    this.state = new FinishState(deps)
    this.preparation = new PreparationStep(deps, this.state)
    this.reviewStep = new ReviewStep(deps, this.state, this.reviews, this.verify)
    this.checkExecution = new CheckExecution(deps, this.state, this.checks, this.preparation, (id) => this.reviewStep.prepareRoots(id))
    this.completion = new FinishCompletion(deps, this.state, (record) => this.conflictStep.stopHelper(record),
      (sessionId, run) => this.whileStoppingHelpers(sessionId, run))
    this.publication = new PublicationStep(deps, this.state, this.completion, this.commit, this.verify,
      (id, entry) => this.recoverCommit(id, entry), this.preparation,
      (id, approvedAt) => {
        const verified = this.freshAssembly.get(id)
        this.freshAssembly.delete(id)
        return verified === approvedAt
      })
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
            if (!await this.completion.stopHelpers(id, 'wait')) return false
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

  static runs(prior: WorktreeLifecycle | null | undefined): prior is WorktreeLifecycle & { actionId: string } {
    return WorktreeTransitions.runs(prior)
  }

  static startsOnly(press: SessionFinishPress): boolean {
    return WorktreeTransitions.startsOnly(press)
  }

  start(sessionId: string, press: SessionFinishPress): Promise<SessionsOpResult<{ actionId: string | null; joined?: true }>> {
    if (press.choice === 'commit' && press.keepWaiting === true)
      return this.keepWaiting(sessionId)
    if (press.choice === 'commit' && press.stopStep !== undefined)
      return this.stopStep(sessionId, press.stopStep)
    const previous = this.starting.get(sessionId)
    const run = previous === undefined
      ? this.deps.sync.withControl(sessionId, () => this.startCurrent(sessionId, press))
      : previous.catch(() => undefined).then(() => this.deps.sync.withControl(sessionId, () => this.startCurrent(sessionId, press)))
    const tracked = run.finally(() => { if (this.starting.get(sessionId) === tracked) this.starting.delete(sessionId) })
    this.starting.set(sessionId, tracked)
    return run
  }

  private async keepWaiting(sessionId: string): Promise<SessionsOpResult<{ actionId: string | null }>> {
    const record = this.deps.records.get(sessionId)
    const state = record?.worktreeLifecycle
    if (state?.unreadable !== undefined)
      return { ok: false, code: 'invalid-spec', detail: state.unreadable }
    const limit = state?.execution?.limit
    if (state === undefined || limit === undefined)
      return { ok: false, code: 'review-stale', detail: 'No step limit is active on this Finish' }
    const nextLimit = WorktreeStepLimits.kept(limit, this.deps.now())
    await this.deps.records.update(sessionId, (latest) => {
      const current = latest.worktreeLifecycle
      if (current?.execution?.limit === undefined) return null
      return {
        ...latest,
        worktreeLifecycle: {
          ...current,
          version: current.version + 1,
          execution: { ...current.execution, limit: nextLimit },
        },
      }
    })
    this.deps.changed()
    return { ok: true, value: { actionId: state.actionId } }
  }

  private async stopStep(sessionId: string, role: WorktreeLimitedRole): Promise<SessionsOpResult<{ actionId: string | null }>> {
    const record = this.deps.records.get(sessionId)
    const state = record?.worktreeLifecycle
    if (state?.unreadable !== undefined)
      return { ok: false, code: 'invalid-spec', detail: state.unreadable }
    if (state?.execution === undefined)
      return { ok: false, code: 'review-stale', detail: 'No Finish execution is active' }
    switch (role) {
      case 'check':
      case 'install': {
        const runId = state.execution.runId
        if (state.step !== 'checking' || runId === undefined || state.execution.verdict !== undefined)
          return { ok: false, code: 'review-stale', detail: `No running ${role} to stop` }
        const stopped = await this.deps.stopRun(runId)
        const exited = stopped && await this.deps.awaitExit(runId)
        if (!stopped || !exited) {
          const run = this.deps.records.get(runId)
          const task = run === null ? this.deps.taskRunOf(runId) : null
          const life = WorktreeAgentTasks.lifeOf(run, task)
          const refusal = ConflictStep.hostWordsOf(this.deps.stopRefusal?.(runId))
          const detail = !stopped
            ? `The Host did not stop the ${role} run ${runId}${refusal === undefined ? '' : `: ${refusal}`}`
            : `The ${role} run ${runId} has not exited yet`
          if (life !== 'live' && life !== 'starting') {
            const unproven = `${ConflictStep.unprovenOf(life ?? 'lost', FinishDriver.runWordOf(state, runId), refusal)} Stop them, then press ${ConflictStep.confirmStoppedConst}.`
            await this.state.write(sessionId, (current) => ({
              ...current,
              execution: current.execution === undefined ? undefined : {
                ...current.execution,
                limit: undefined,
                stopRefusedRunId: runId,
                stopRefusedPress: 'commit',
              },
            }))
            await this.state.wait(sessionId, 'host-unhealthy', unproven)
          }
          this.deps.changed()
          return { ok: false, code: 'merge-pending', detail }
        }
        await this.state.write(sessionId, (current) => ({
          ...current,
          execution: current.execution === undefined ? undefined : {
            ...current.execution,
            limit: undefined,
            verdict: { kind: 'failed', reason: role === 'install' ? 'The install was stopped' : 'The declared check was stopped', stopped: true },
          },
        }))
        this.deps.changed()
        await this.drive(sessionId)
        return { ok: true, value: { actionId: state.actionId } }
      }
      case 'helper': {
        const helperId = state.waitHelper?.sessionId ?? (state.execution.limit?.role === 'helper' ? state.execution.limit.runId : undefined)
        if (helperId === undefined)
          return { ok: false, code: 'review-stale', detail: 'No helper terminal is active' }
        const stopped = await this.deps.stop(helperId)
        if (!stopped.ok)
          return { ok: false, code: 'merge-pending', detail: `The helper could not be stopped: ${stopped.detail}` }
        if (!await this.deps.awaitExit(helperId))
          return { ok: false, code: 'merge-pending', detail: `The helper ${helperId} has not exited yet` }
        await this.deps.records.update(sessionId, (latest) => {
          const current = latest.worktreeLifecycle
          if (current?.execution === undefined) return null
          return {
            ...latest,
            worktreeLifecycle: {
              ...current,
              version: current.version + 1,
              execution: { ...current.execution, limit: current.execution.limit?.role === 'helper' ? undefined : current.execution.limit },
            },
          }
        })
        this.deps.changed()
        return { ok: true, value: { actionId: state.actionId } }
      }
      case 'sync-hold': {
        if (state.step !== 'syncing')
          return { ok: false, code: 'review-stale', detail: 'No sync hold is active' }
        if (this.deps.sync.stopHold?.(sessionId) !== true)
          return { ok: false, code: 'review-stale', detail: 'No sync hold is active' }
        await this.driving.get(sessionId)
        this.deps.changed()
        return { ok: true, value: { actionId: state.actionId } }
      }
      case 'commit': {
        if (state.step !== 'committing')
          return { ok: false, code: 'review-stale', detail: 'No commit is running to stop' }
        if (!this.commit.stopCommit(sessionId))
          return { ok: false, code: 'review-stale', detail: 'No commit is running to stop' }
        await this.driving.get(sessionId)
        this.deps.changed()
        return { ok: true, value: { actionId: state.actionId } }
      }
      case 'merger-start':
      case 'merger':
        return this.conflictStep.stopMergerAtLimit(sessionId, role)
      case 'resolver':
        return { ok: false, code: 'invalid-spec', detail: 'Stop the UPDATE resolver through its agent run' }
      default:
        throw new Error(`Unknown limited role: ${JSON.stringify(role satisfies never)}`)
    }
  }

  private async startCurrent(sessionId: string, press: SessionFinishPress): Promise<SessionsOpResult<{ actionId: string | null; joined?: true }>> {
    const initial = this.deps.records.get(sessionId)
    if (initial?.worktreeLifecycle?.unreadable !== undefined)
      return { ok: false, code: 'invalid-spec', detail: initial.worktreeLifecycle.unreadable }
    if (press.ending === 'continue' && initial !== null) {
      const eligibility = ContinueEligibility.of(initial, press.requestedBy === 'peer' ? 'remote' : 'local')
      if (!eligibility.ok) return { ok: false, code: 'invalid-spec', detail: `${eligibility.refusal}: ${eligibility.reason}` }
    }
    if (initial?.worktree?.kind !== 'svn') return { ok: false, code: 'invalid-spec', detail: 'Finish requires an SVN worktree' }
    // Before `lease.checkAndRelease`, which otherwise refuses a second press with `merge-pending` (WS-CON-03, D24).
    const priorBeforeLease = initial.worktreeLifecycle
    if (FinishDriver.runs(priorBeforeLease) && FinishDriver.startsOnly(press))
      return { ok: true, value: { actionId: priorBeforeLease.actionId, joined: true } }
    if (press.reviewVersion !== undefined && priorBeforeLease?.approvedAt !== undefined)
      return { ok: false, code: 'review-stale', detail: `already approved by ${priorBeforeLease.approvedBy ?? 'another client'}` }
    // The press answers before its steps run, so a second press can meet this Finish's own svn write.
    try { await this.deps.commands.lease.checkAndRelease(initial.worktree.worktreePath) }
    catch (error) {
      if (error instanceof WorktreeLeaseHeld) return { ok: false, code: 'merge-pending', detail: error.message }
      throw error
    }
    const result = await this.deps.commands.lease.within(initial.worktree.worktreePath, 'finish', async (): Promise<SessionsOpResult<{ actionId: string | null; joined?: true }>> => {
      let record = this.deps.records.get(sessionId)!
      if (press.choice === 'merge') return { ok: false, code: 'invalid-spec', detail: 'Use Commit for an SVN worktree' }
      if (press.choice === 'remove' && press.requestedBy !== 'window')
        return { ok: false, code: 'person-only', detail: 'Only the person can remove a worktree with unpublished files' }
      const prior = record.worktreeLifecycle ?? WorktreeLifecycleMigration.fromOld(record)
      if (FinishDriver.runs(prior) && FinishDriver.startsOnly(press))
        return { ok: true, value: { actionId: prior.actionId, joined: true } }
      if (press.reviewVersion !== undefined && prior?.approvedAt !== undefined)
        return { ok: false, code: 'review-stale', detail: `already approved by ${prior.approvedBy ?? 'another client'}` }
      if (press.choice === 'discard' && (WorktreePublication.hasPublished(prior ?? undefined) || (record.worktreeOutcome?.revisions.length ?? 0) > 0))
        return { ok: false, code: 'published', detail: 'Already published revisions cannot be discarded; use Remove worktree… instead' }
      if (press.choice === 'commit' && prior?.step !== 'removing' && !FinalizeSteps.prepares(record))
        return { ok: false, code: 'never-started', detail: FinishDriver.neverStarted(record) }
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
      let pendingAgreement: SessionSetupAgreement | undefined
      if (press.choice === 'commit') {
        // A removal that failed past its rename left only `<name>.deleting`: Retry resumes it, and the
        // removal proves the identity of that aside itself.
        const aside = prior?.step === 'removing' && !await this.deps.svn.present(record.worktree!.worktreePath)
        const owner = aside ? { ok: true as const } : await this.deps.svn.ownerCheck(SvnWorktreeRemoval.locationOf(record.worktree!))
        if (!owner.ok) return { ok: false, code: 'svn-failed', detail: owner.detail }
        if (press.acknowledgeSetup !== undefined || prior?.execution === undefined || prior.step !== undefined && FinishStepPolicy.steps[prior.step].prepare) {
          const declared = await this.deps.checks.declaredAfter(record, press.acknowledgeSetup)
          if (!declared.ok) {
            if (press.requestedBy === 'window' && !declared.result.ok && declared.result.code === 'setup-not-acknowledged' && declared.result.setup !== undefined)
              pendingAgreement = declared.result.setup
            else
              return declared.result
          }
        }
      }
      await this.activate(sessionId, press, pendingAgreement !== undefined)
      if (press.choice === 'commit' && prior?.stoppedFailure !== undefined)
        await this.state.write(sessionId, (state) => ({ ...state, stoppedFailure: undefined, retryFrom: state.journal.length }))
      record = this.deps.records.get(sessionId)!
      let state = record.worktreeLifecycle!
      const actor = press.requestedBy === 'window' ? 'person' : 'agent'
      if (press.choice === 'keep' || press.choice === 'discard') {
        const choice = press.choice
        const changes = await this.deps.svn.present(initial.worktree!.worktreePath)
          ? await this.deps.svn.changes(initial.worktree!.worktreePath) : { ok: true as const, value: [] }
        if (!changes.ok) return { ok: false, code: 'svn-failed', detail: changes.detail }
        state = this.deps.records.get(sessionId)!.worktreeLifecycle!
        const dirty = changes.value.length > 0 || (state.conflictMemory?.paths.length ?? 0) > 0
        const event: WorktreeEvent = choice === 'keep' ? { kind: 'keep', dirty }
          : { kind: 'discard', dirty, permit: actor === 'person' ? { kind: 'discard', by: 'person', at: this.deps.now() }
            : { kind: 'clean', provedAt: this.deps.now(), allowed: [] } }
        const transition = WorktreeTransitions.next(state, event, actor)
        if (!transition.ok) return { ok: false, code: 'person-only', detail: transition.refusal }
        const transitioned = await this.whileStoppingHelpers(sessionId, async (): Promise<SessionsOpResult<null>> => {
          try {
            await this.conflictStep.stopHelper(record, false, choice)
            await this.completion.stopHelpers(sessionId, 'throw')
          }
          catch (error) { return { ok: false, code: 'merge-pending', detail: ErrorText.of(error) } }
          if (!await this.deps.records.update(sessionId, (record) => {
            const current = record.worktreeLifecycle
            if (current === undefined || current.actionId !== state.actionId) return null
            const latest = WorktreeTransitions.next(current, event, actor)
            if (!latest.ok) return null
            const observed = event.kind === 'keep' ? { publication: { ...WorktreePublication.retain(latest.state).publication!, remaining: SvnWorktreeEvidence.unpublished(changes.value) } } : {}
            return { ...record, worktreeLifecycle: { ...latest.state, ...observed, version: current.version + 1 } }
          })) return { ok: false, code: 'review-stale', detail: 'The Finish changed while stopping its helper; read it again' }
          return { ok: true, value: null }
        })
        if (!transitioned.ok) return transitioned
        this.deps.changed()
        if (press.choice === 'keep') await this.completion.recordResult(sessionId, 'kept')
      }
      else if (press.choice === 'remove') {
        const root = initial.worktree!.worktreePath
        const present = await this.deps.svn.present(root)
        let rows: SvnRemovalRow[] = []
        if (present) {
          if (this.deps.svn.removalStatus !== undefined) {
            const status = await this.deps.svn.removalStatus(root)
            if (!status.ok) return { ok: false, code: 'svn-failed', detail: status.detail }
            rows = status.value
          } else {
            const changes = await this.deps.svn.changes(root)
            if (!changes.ok) return { ok: false, code: 'svn-failed', detail: changes.detail }
            rows = changes.value.map((row) => ({ ...row, ignored: false }))
          }
        }
        const otherSessions = SvnWorktreeRemoval.otherLiveSessionsOf(this.deps.records, sessionId, root)
        const excluded = (entry: string): boolean => this.deps.svn.isBackupExcluded?.(entry) ?? false
        const unpublished = SvnWorktreeRemoval.unpublishedOf(rows, [], excluded, otherSessions.map((other) => ({ sessionId: other.sessionId, paths: [] })))
        const at = this.deps.now()
        const reason = WorktreeWords.unpublishedFilesText(unpublished.paths, unpublished.sessions)
        if (unpublished.sessions.length > 0) {
          await this.state.write(sessionId, (current) => ({
            ...current,
            phase: 'waiting',
            step: current.step ?? 'disposing',
            wait: { kind: 'removal-blocked', reason, at },
            execution: { ...current.execution!, unpublished: { paths: unpublished.paths, sessions: unpublished.sessions, at } },
          }))
          if (press.confirmUnpublished !== undefined)
            return { ok: false, code: 'live-refused', detail: reason }
          return { ok: true, value: { actionId: state.actionId } }
        }
        if (unpublished.paths.length > 0) {
          if (press.confirmUnpublished === undefined) {
            await this.state.write(sessionId, (current) => ({
              ...current,
              phase: 'waiting',
              step: current.step ?? 'disposing',
              wait: { kind: 'removal-blocked', reason, at },
              execution: { ...current.execution!, unpublished: { paths: unpublished.paths, sessions: [], at } },
            }))
            return { ok: true, value: { actionId: state.actionId } }
          }
          if (!SvnWorktreeRemoval.samePathList(unpublished.paths, press.confirmUnpublished)) {
            await this.state.write(sessionId, (current) => ({
              ...current,
              phase: 'waiting',
              step: current.step ?? 'disposing',
              wait: { kind: 'removal-blocked', reason, at },
              execution: { ...current.execution!, unpublished: { paths: unpublished.paths, sessions: [], at } },
            }))
            return { ok: false, code: 'review-stale', detail: 'Unpublished files changed since the confirmation list was shown; check the updated list' }
          }
        }
        const permit: WorktreeRemovalPermit = unpublished.paths.length > 0
          ? { kind: 'confirmed-unpublished', by: 'person', at, paths: unpublished.paths }
          : { kind: 'clean', provedAt: at, allowed: [] }
        const transitioned = await this.whileStoppingHelpers(sessionId, async (): Promise<SessionsOpResult<null>> => {
          try {
            await this.conflictStep.stopHelper(record, false, 'discard')
            await this.completion.stopHelpers(sessionId, 'throw')
          }
          catch (error) { return { ok: false, code: 'merge-pending', detail: ErrorText.of(error) } }
          if (!await this.deps.records.update(sessionId, (latest) => {
            const current = latest.worktreeLifecycle
            if (current === undefined || current.actionId !== state.actionId) return null
            return {
              ...latest,
              worktreeLifecycle: {
                ...current,
                version: current.version + 1,
                phase: 'finishing',
                step: 'stopping-worker',
                wait: undefined,
                purpose: 'finish',
                owner: 'person',
                removalPermit: permit,
                rebase: undefined,
                update: undefined,
                updateFailure: undefined,
                execution: current.execution === undefined ? undefined : { ...current.execution, unpublished: undefined },
              },
            }
          })) return { ok: false, code: 'review-stale', detail: 'The Finish changed while stopping its helper; read it again' }
          return { ok: true, value: null }
        })
        if (!transitioned.ok) return transitioned
        this.deps.changed()
      }
      else if (press.choice === 'commit') {
        if (pendingAgreement !== undefined) {
          const reason = `The project's Finish checks changed: ${pendingAgreement.commands.join('; ')}`
          await this.state.write(sessionId, (current) => ({
            ...current,
            phase: 'waiting',
            step: current.step ?? 'syncing',
            pendingSetupAgreement: pendingAgreement,
            wait: { kind: 'review', reason, at: this.deps.now() },
          }))
          return { ok: true, value: { actionId: state.actionId } }
        }
        if (state.pendingSetupAgreement !== undefined) {
          await this.state.write(sessionId, (current) => ({
            ...current,
            phase: 'finishing',
            step: current.step ?? 'syncing',
            pendingSetupAgreement: undefined,
            wait: undefined,
          }))
          return { ok: true, value: { actionId: state.actionId } }
        }
        if (state.execution?.helperBefore !== undefined) {
          await this.recordHelperChanges(sessionId)
          state = this.deps.records.get(sessionId)!.worktreeLifecycle!
        }
        if (press.repairLock === true) {
          const root = initial.worktree!.worktreePath
          const mainCopy = initial.worktree!.repositoryRoot
          if (!WorktreeSvnCommands.isWorktreeRoot(root) || PathCompare.comparable(root) === PathCompare.comparable(mainCopy))
            return { ok: false, code: 'invalid-spec', detail: 'Jamat never runs svn cleanup in a main copy; run svn cleanup yourself, then retry' }
          const previousRepairs = state.journal.filter((entry) => entry.kind === 'cleanup' && entry.stepId.startsWith(`${state.actionId}-repair-lock`)).length
          const attempt = previousRepairs + 1
          const cleanup = await this.deps.runner.run(sessionId, 'cleanup', root, ['cleanup', '--', '.'],
            { stepId: `${state.actionId}-repair-lock-${attempt}`, attempt },
            { title: 'Repair worktree lock (svn cleanup)' })
          if (!cleanup.ok) {
            const failure = FinishState.failureOf(cleanup.output, 'cleanup', { url: initial.worktree?.branch, failureClass: cleanup.failure })
            const wait = FinishState.svnWaitOf(failure, cleanup.output, this.deps.now())
            await this.state.wait(sessionId, wait.kind, wait.reason, false, wait.failure)
            return { ok: true, value: { actionId: state.actionId } }
          }
          await this.state.write(sessionId, (current) => ({
            ...current,
            phase: 'finishing',
            step: current.step ?? 'syncing',
            wait: undefined,
            stoppedFailure: undefined,
            retryFrom: current.journal.length,
          }))
          return { ok: true, value: { actionId: state.actionId } }
        }
        if (press.confirmEnvironment === true) {
          if (actor !== 'person') return { ok: false, code: 'person-only', detail: 'Only the person confirms the refreshed worktree environment' }
          if (!await this.preparation.confirmEnvironment(sessionId)) return { ok: false, code: 'review-stale', detail: 'Environment inputs changed; prepare again' }
          return { ok: true, value: { actionId: state.actionId } }
        }
        if (press.dropExternalEdits !== undefined) {
          if (actor !== 'person') return { ok: false, code: 'person-only', detail: 'Only the person can drop edits in a pinned external' }
          if (state.wait?.kind !== 'pinned-external')
            return { ok: false, code: 'review-stale', detail: 'This Finish is no longer waiting on a pinned external' }
          if (state.execution?.pinnedExternal !== undefined && state.execution.pinnedExternal.mount !== press.dropExternalEdits)
            return { ok: false, code: 'review-stale', detail: `Pinned external changed (${state.execution.pinnedExternal.mount}); check the updated card` }
          if (this.deps.svn.dropExternalEdits === undefined)
            return { ok: false, code: 'svn-failed', detail: 'Dropping pinned external edits is not supported by this SVN adapter' }
          const dropped = await this.deps.svn.dropExternalEdits(
            initial.worktree!.worktreePath,
            press.dropExternalEdits,
            this.deps.results.savedDirectoryOf(state.actionId!),
          )
          if (!dropped.ok) return { ok: false, code: 'svn-failed', detail: dropped.detail }
          await this.deps.commands.accept(initial.worktree!.worktreePath)
          await this.state.write(sessionId, (current) => ({
            ...current,
            phase: 'finishing',
            step: 'checking',
            wait: undefined,
            preparation: undefined,
            approvedAt: undefined,
            review: undefined,
            checks: undefined,
            execution: {
              ...current.execution!,
              pinnedExternal: undefined,
              preparationRound: 0,
              checkCursor: 0,
              checkBefore: undefined,
              runId: undefined,
              verdict: undefined,
              refresh: undefined,
            },
          }))
          return { ok: true, value: { actionId: state.actionId } }
        }
        if (press.refreshPreparation === true) {
          if (state.phase !== 'active' && (state.step === undefined || !FinishStepPolicy.steps[state.step].prepare))
            return { ok: false, code: 'merge-pending', detail: 'Preparation cannot replace a running publication or recovery' }
          if (state.step === 'checking' && state.execution?.runId !== undefined && state.execution.verdict === undefined)
            return { ok: false, code: 'merge-pending', detail: 'Wait for the current check to end' }
          await this.deps.commands.accept(initial.worktree!.worktreePath)
          await this.state.write(sessionId, (current) => ({ ...current, phase: 'finishing', step: current.step === 'syncing' ? 'syncing' : 'checking', wait: undefined,
            ...current.step === 'syncing' ? { update: undefined, updateFailure: undefined } : {},
            waitHelper: current.waitHelper === undefined ? undefined : { ...current.waitHelper, repeating: undefined },
            preparation: undefined, approvedAt: undefined, review: undefined, checks: undefined,
            execution: { ...current.execution!, pinnedExternal: undefined, preparationRound: 0, checkCursor: 0, checkBefore: undefined, runId: undefined, verdict: undefined, refresh: undefined } }))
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
            publishRows: undefined, approvedBy: undefined,
            owner: actor, hasWindow: true, execution: { ...current.execution!, evidence: [], roots: undefined, rootCursor: 0, runId: undefined, verdict: undefined, checkCursor: 0 } }))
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
        if (press.stopHolders !== undefined) {
          if (actor !== 'person') return { ok: false, code: 'person-only', detail: 'Only the person may stop programs holding the worktree' }
          if (state.wait?.kind !== 'removal-blocked' || state.step !== 'removing')
            return { ok: false, code: 'review-stale', detail: 'This removal is no longer waiting on programs holding the worktree' }
          const listed = state.execution?.removalHolders ?? []
          const targets = press.stopHolders.filter((target) =>
            listed.some((holder) => holder.pid === target.pid && holder.startedAt === target.startedAt))
          if (targets.length === 0)
            return { ok: false, code: 'review-stale', detail: 'The listed programs changed; check the current list and try again' }
          this.completion.queueStopHolders(sessionId, targets)
          await this.state.write(sessionId, (current) => ({ ...current, phase: 'finishing', step: 'removing', wait: undefined,
            owner: actor, hasWindow: true, execution: { ...current.execution!, confirmBusy: press.confirmWorking,
              stopRefusedRunId: undefined, stopRefusedPress: undefined } }))
          return { ok: true, value: { actionId: state.actionId } }
        }
        if (actor === 'agent' && state.owner === 'person' && (state.phase === 'finishing' || state.phase === 'waiting'))
          return { ok: false, code: 'person-only', detail: 'The person holds this Finish' }
        if (press.selection !== undefined && actor !== 'person')
          return { ok: false, code: 'person-only', detail: 'Approve the selection in Session actions' }
        if (state.step === 'checking' && state.execution?.runId !== undefined && state.execution.verdict === undefined)
          return { ok: false, code: 'merge-pending', detail: 'The declared check is still running' }
        if (press.reviewVersion !== undefined && state.version !== press.reviewVersion)
          return { ok: false, code: 'review-stale', detail: 'This review is outdated' }
        if (press.identity !== undefined && state.review?.identity !== undefined
          && !VersioningDraftIdentities.same(press.identity, state.review.identity))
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
              approvedBy: press.requestedBy,
              ...press.identity === undefined ? {} : { identity: press.identity },
              ...ending === undefined ? {} : { ending } })
          }
          catch (error) { return { ok: false, code: 'svn-failed', detail: ErrorText.of(error) } }
          if (!approved.ok) return approved
          const approvedAt = this.deps.records.get(sessionId)?.worktreeLifecycle?.approvedAt
          if (approvedAt !== undefined) this.freshAssembly.set(sessionId, approvedAt)
          if (press.confirmWorking !== undefined || this.deps.records.get(sessionId)?.worktreeLifecycle?.owner !== actor)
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
          const resettingBusy = state.wait?.kind === 'repository-busy'
          await this.state.write(sessionId, (current) => ({ ...current, phase: 'finishing', step: WorktreeTransitions.resumeStep(current.step),
            wait: undefined, owner: actor, hasWindow: actor === 'person',
            ...resettingBusy ? { outOfDate: 0, rebase: undefined } : {},
            waitHelper: current.waitHelper === undefined ? undefined : { ...current.waitHelper, repeating: undefined },
            execution: { ...current.execution!, confirmBusy: press.confirmWorking,
              stopRefusedRunId: undefined, stopRefusedPress: undefined, limit: undefined,
              ...resettingBusy ? { rounds: { outOfDate: 0, incoming: 0, lock: current.execution?.rounds?.lock ?? 0 } } : {},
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
        return next.ok ? { ...latest, worktreeLifecycle: { ...next.state, pendingSetupAgreement: undefined }, ...latest.svnAction?.kind === 'update-main' ? {} : { svnAction: undefined } } : null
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

  private async activate(sessionId: string, press?: SessionFinishPress, deferChecks = false): Promise<void> {
    const record = this.deps.records.get(sessionId)!
    const state = record.worktreeLifecycle ?? WorktreeLifecycleMigration.fromOld(record)
    if (state === null) throw new Error('The worktree lifecycle is unavailable')
    if (state.execution !== undefined && state.phase !== 'kept' && state.phase !== 'removed') return
    const old = record.svnAction?.kind === 'update-main' ? undefined : record.svnAction
    const declared = deferChecks || press?.choice === 'discard' || press?.choice === 'keep' || press?.choice === 'remove' ? { ok: true as const, steps: [] }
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
        ...actionId === state.actionId ? {} : { corrective: undefined, publishRows: undefined, approvedBy: undefined, publication: state.publication && { ...state.publication, remaining: undefined } },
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
    await this.checkLimits(sessionId)
    return this.deps.commands.lease.within(root, 'finish', async () => {
      try {
        const current = this.deps.records.get(sessionId)!
        if (current.worktreeLifecycle?.phase === 'finishing')
          for (const entry of WorktreeRecovery.pending(current).filter((row) => row.kind !== 'commit'))
            if (!await this.recoverStep(sessionId, entry)) return false
        return await this.flow.advance(sessionId) === 'yield'
      } catch (error: unknown) {
        const latest = this.deps.records.get(sessionId)
        if (latest?.worktreeLifecycle?.wait?.kind !== 'changed-outside') {
          const detail = ErrorText.of(error)
          const step = latest?.worktreeLifecycle?.step
          const operation = step === 'committing' ? 'commit' : step === 'syncing' || step === 'worker-resolving' ? 'update' : 'status'
          const failure = FinishState.failureOf(detail, operation, { url: latest?.worktree?.branch })
          const wait = FinishState.svnWaitOf(failure, detail, this.deps.now())
          await this.state.wait(sessionId, wait.kind, wait.reason, false, wait.failure)
        }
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

  /** Checks in-flight step limits (including blocked sync/commit and live helpers) without acquiring the lease. */
  async checkLimits(sessionId: string): Promise<boolean> {
    const record = this.deps.records.get(sessionId)
    const state = record?.worktreeLifecycle
    if (record === null || record === undefined || state?.execution === undefined) return false
    const now = this.deps.now()
    const helperId = state.waitHelper?.sessionId
    const helperRecord = helperId === undefined ? null : this.deps.records.get(helperId)
    const helperLimit = SvnWaitHelper.limitOf(state, helperRecord)
    if (helperLimit !== null && WorktreeStepLimits.reached(helperLimit, now)) {
      await this.deps.records.update(sessionId, (latest) => {
        const current = latest.worktreeLifecycle
        if (current?.execution === undefined) return null
        return {
          ...latest,
          worktreeLifecycle: {
            ...current,
            version: current.version + 1,
            execution: { ...current.execution, limit: { ...helperLimit, reachedAt: now } },
          },
        }
      })
      this.deps.changed()
      return true
    }
    if (helperLimit === null && state.execution.limit?.role === 'helper') {
      await this.deps.records.update(sessionId, (latest) => {
        const current = latest.worktreeLifecycle
        if (current?.execution?.limit?.role !== 'helper') return null
        return {
          ...latest,
          worktreeLifecycle: {
            ...current,
            version: current.version + 1,
            execution: { ...current.execution, limit: undefined },
          },
        }
      })
      this.deps.changed()
      return false
    }
    const activeLimit = state.execution.limit
    if (activeLimit !== undefined && WorktreeStepLimits.reached(activeLimit, now)) {
      await this.deps.records.update(sessionId, (latest) => {
        const current = latest.worktreeLifecycle
        if (current?.execution?.limit === undefined || current.execution.limit.reachedAt !== undefined) return null
        return {
          ...latest,
          worktreeLifecycle: {
            ...current,
            version: current.version + 1,
            execution: { ...current.execution, limit: { ...current.execution.limit, reachedAt: now } },
          },
        }
      })
      this.deps.changed()
      return true
    }
    return false
  }

  due(sessionId: string): void {
    if (this.driving.has(sessionId)) {
      this.deps.detach(this.checkLimits(sessionId), `Checking step limits of ${sessionId}`)
      return
    }
    this.deps.detach(this.drive(sessionId), `Finishing worktree ${sessionId}`)
  }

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
        if (!started.ok) {
          this.deps.report(`Session ${sessionId}: UPDATE of ${due.mainCopy} did not start after the Finish (${started.detail})`)
          await this.deps.records.update(sessionId, (latest) => latest.worktreeOutcome === undefined ? null : {
            ...latest,
            worktreeOutcome: {
              ...latest.worktreeOutcome,
              main: 'failed',
              lines: [...latest.worktreeOutcome.lines, `Main copy update failed: ${started.detail}`],
            },
          })
          this.deps.changed()
        }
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
  keepWaitingUpdate(sessionId: string) { return this.deps.update.keepWaiting(sessionId) }
  deferQueuedUpdate(sessionId: string) { return this.deps.update.deferQueued(sessionId) }
  restoreBackup(sessionId: string, actionId?: string) { return this.deps.update.restoreBackup(sessionId, actionId) }
  mainCopyUpdateNotices() { return this.deps.update.notifySource() }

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
      const selectionSet = new Set(selection)
      await this.state.write(sessionId, (state) => ({ ...state, phase: 'finishing', step: 'verifying', wait: undefined, approvedAt: this.deps.now(),
        review: { version: state.version + 1, selection, deletions: [...deletions, ...(state.review?.deletions ?? []).filter((path) => !selectionSet.has(path))], hashes: { ...state.review?.hashes, ...hashes.value },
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
    const task = run === null ? this.deps.taskRunOf(runId) : null
    const life = WorktreeAgentTasks.lifeOf(run, task)
    if (life === 'live' || life === 'starting') return false
    if (run !== null && !this.deps.records.get(sessionId)?.scriptRuns?.some((entry) => entry.runId === runId)) return false
    // A merger pointer is written before `startRun` finishes; do not judge an in-flight start as lost (WS-AGT-07, T-74/75).
    if (run === null && task === null && (this.driving.has(sessionId) || this.conflictStep.isStartingMerger(sessionId))) return false
    // A lost run, or an ended one whose children the Host cannot account for, is judged all the same:
    // refusing its verdict left the step running for ever. The Finish waits for the person instead.
    const unproven = await this.deps.stopRun(runId) ? null
      : `${ConflictStep.unprovenOf(life ?? 'lost', FinishDriver.runWordOf(state, runId), ConflictStep.hostWordsOf(this.deps.stopRefusal?.(runId)))} Stop them, then press ${ConflictStep.confirmStoppedConst}.`
    const saved = await this.deps.commands.lease.within(state.execution.root, 'finish', async () => {
      const latest = this.deps.records.get(sessionId)?.worktreeLifecycle
      if (latest?.actionId !== state.actionId || latest.execution?.runId !== runId || latest.phase !== 'finishing' || latest.step !== state.step) return false
      // Recheck live run/task state inside the lease in case the merger or run started while waiting for the lease (WS-AGT-07).
      const latestRun = this.deps.records.get(runId)
      const latestTask = latestRun === null ? this.deps.taskRunOf(runId) : null
      const latestLife = WorktreeAgentTasks.lifeOf(latestRun, latestTask)
      if (latestLife === 'live' || latestLife === 'starting') return false
      if (latestRun !== null && !this.deps.records.get(sessionId)?.scriptRuns?.some((entry) => entry.runId === runId)) return false
      if (latestRun === null && latestTask === null && (this.driving.has(sessionId) || this.conflictStep.isStartingMerger(sessionId))) return false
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
  async overrideConflict(sessionId: string, request: { runId?: string; path: string; side: SvnOverrideSide }): Promise<SessionsOpResult<{ path: string }>> {
    const root = this.deps.records.get(sessionId)?.worktree?.worktreePath
    if (root === undefined) return { ok: false, code: 'not-found', detail: 'The session has no worktree' }
    const result = await this.deps.commands.lease.within(root, 'resolve', async (): Promise<SessionsOpResult<{ path: string }>> => {
      const state = this.deps.records.get(sessionId)?.worktreeLifecycle
      if (state === undefined || state.actionId === null)
        return { ok: false, code: 'invalid-spec', detail: 'This decision belongs to a merger this Finish no longer runs' }
      const merger = state.execution?.merger
      const entries = state.syncConflictSet?.entries ?? []
      const entry = entries.find((candidate) => candidate.path === request.path && (candidate.kind === 'text' || candidate.kind === 'diverged'))
        ?? entries.find((candidate) => candidate.path === request.path)
      const workerSettled = entry !== undefined && (entry.by === 'agent' || entry.overriddenFrom === 'agent')
      if (workerSettled) {
        if (request.runId !== undefined && request.runId !== '' && request.runId !== sessionId && request.runId !== state.actionId && request.runId !== merger?.runId)
          return { ok: false, code: 'invalid-spec', detail: 'This decision belongs to a merger this Finish no longer runs' }
      } else if (merger === undefined || merger.runId !== request.runId)
        return { ok: false, code: 'invalid-spec', detail: 'This decision belongs to a merger this Finish no longer runs' }
      if (merger !== undefined && merger.endedAt === undefined)
        return { ok: false, code: 'merge-pending', detail: 'The merger still works; override its decision once it ended' }
      if (!WorktreeTransitions.beforeCommit(state) || (state.step !== 'worker-resolving' && state.step !== 'reviewing'))
        return { ok: false, code: 'merge-pending', detail: `The Finish is ${state.step ?? state.phase}; a decision can be overridden only while its conflicts or its review wait` }
      if (entry === undefined) return { ok: false, code: 'invalid-spec', detail: `${request.path} is not a conflict of this Finish` }
      const target = resolve(root, entry.path)
      const priorBytes = await readFile(target).catch((error: unknown) => {
        if (ErrnoCode.of(error) === 'ENOENT') return null
        throw error
      })
      const overridden = await this.conflicts.override(this.state.action(sessionId), entry, request.side)
      if (!overridden.ok) return overridden
      const settledWith = FinishDriver.optionOfSide(request.side)
      const reviewing = state.step === 'reviewing'
      const waitReason = `You chose ${SvnConflictWords.sideLabelOf(request.side)} for ${request.path}, so the review was cancelled; `
        + `press ${WorktreeVocabulary.recheckFilesConst} to run the checks again before you publish`
      const waitAt = this.deps.now()
      try {
        await this.deps.commands.accept(root)
        await this.deps.beforeOverrideRecordWrite?.({ sessionId, path: request.path, side: request.side })
        await this.state.write(sessionId, (current) => ({
          ...current,
          syncConflictSet: current.syncConflictSet === undefined ? undefined : {
            ...current.syncConflictSet,
            entries: current.syncConflictSet.entries.map((candidate) => SvnConflictIdentity.same(candidate, entry)
              ? {
                ...candidate,
                by: 'person' as const,
                ...candidate.overriddenFrom !== undefined ? {} : (candidate.by === 'merger' || candidate.by === 'agent' ? { overriddenFrom: candidate.by } : {}),
                settledWith,
              } : candidate),
          },
          ...reviewing ? {
            preparation: undefined,
            review: undefined,
            approvedAt: undefined,
            checks: undefined,
            ...current.wait?.kind === 'worker-lost' ? {} : { phase: 'waiting' as const, wait: { kind: 'review' as const, reason: waitReason, at: waitAt } },
          } : {},
        }))
      } catch (error) {
        await FinishDriver.restoreFile(target, priorBytes).catch(() => {})
        await this.deps.commands.accept(root).catch(() => {})
        throw error
      }
      if (reviewing && this.deps.records.get(sessionId)?.worktreeLifecycle?.wait?.kind !== 'worker-lost')
        await this.deps.handoffs.notifyCaller(sessionId, `review: ${waitReason}`)
      return { ok: true, value: { path: request.path } }
    })
    if (result.ok) this.deps.changed()
    return result
  }

  private static async restoreFile(target: string, bytes: Buffer | null): Promise<void> {
    if (bytes === null) { await rm(target, { force: true }); return }
    const temporary = `${target}.jamat-restore-${randomUUID()}.tmp`
    try {
      await writeFile(temporary, bytes)
      await rename(temporary, target)
    } finally { await rm(temporary, { force: true }) }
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
        return { ok: false, code: 'invalid-spec', detail: `${request.path} has no option Jamat can run; resolve it in an SVN client, then press ${WorktreeVocabulary.checkConflictsConst}` }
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
   * Solve with agent: opens a visible agent terminal as a `worker` child of the waiting session in
   * `SvnWaitHelper.cwdOf`. Reuses an already-live helper terminal for the same action instead of
   * starting a second one, and shares one in-flight launch across concurrent presses for the same
   * session. If the terminal cannot start, Finish keeps waiting and releases the guard.
   */
  async solveWithAgent(sessionId: string): Promise<SessionsOpResult<{ sessionId: string; title: string }>> {
    const pending = this.startingWaitHelper.get(sessionId)
    if (pending !== undefined) return pending
    const work = this.solveWithAgentCurrent(sessionId).finally(() => { this.startingWaitHelper.delete(sessionId) })
    this.startingWaitHelper.set(sessionId, work)
    return work
  }

  private async solveWithAgentCurrent(sessionId: string): Promise<SessionsOpResult<{ sessionId: string; title: string }>> {
    const record = this.deps.records.get(sessionId)
    const action = record === null ? undefined : FinishProjection.action(record)
    if (record === null || action?.needs === undefined || !SvnWaitHelper.offered(action))
      return { ok: false, code: 'invalid-spec', detail: `${WorktreeVocabulary.fixWithHelperConst} needs a Finish that waits for the person` }
    if (this.stoppingWaitHelpers.has(sessionId))
      return { ok: false, code: 'review-stale', detail: `The Finish is stopping its helpers; ${WorktreeVocabulary.fixWithHelperConst} did not start` }
    const tracked = record.worktreeLifecycle?.waitHelper
    if (tracked?.sessionId !== undefined && tracked.actionId === action.actionId) {
      const existing = this.deps.records.get(tracked.sessionId)
      if (existing !== null && (existing.life === 'live' || existing.life === 'starting'))
        return this.reuseWaitHelper(sessionId, record, action, tracked, existing)
    }
    if (this.deps.startWaitHelper === undefined)
      return { ok: false, code: 'invalid-spec', detail: `${WorktreeVocabulary.fixWithHelperConst} terminal launch is not available in this client` }
    const wait = record.worktreeLifecycle?.wait
    const waitAt = action.kind === 'update-main' ? action.needs.at : wait?.at
    const waitKind = action.kind === 'update-main' ? 'conflict-person' as const : wait?.kind
    if (waitAt === undefined || waitKind === undefined || record.worktreeLifecycle === undefined)
      return { ok: false, code: 'invalid-spec', detail: `${WorktreeVocabulary.fixWithHelperConst} needs a Finish that waits for the person` }
    const cli = this.deps.resolver.cli()
    if (!cli.ok) return { ok: false, code: 'invalid-spec', detail: cli.detail }
    const briefFile = this.deps.resolver.briefs.helpBriefPathOf(sessionId, action.actionId)
    const text = SvnWaitHelper.briefOf({
      title: record.title,
      sessionId,
      action,
      need: action.needs,
      workflow: SessionWorkflows.of(record, (runId) => this.deps.records.get(runId)),
      logOf: (runId) => this.deps.resolver.briefs.pathOf(sessionId, runId),
      cli: cli.command,
    })
    const written = await this.deps.resolver.briefs.writeHelpBrief(sessionId, action.actionId, text)
    if (!written.ok) return { ok: false, code: 'invalid-spec', detail: written.detail }
    if (this.stoppingWaitHelpers.has(sessionId) || !FinishDriver.sameWait(this.deps.records.get(sessionId), action, waitAt))
      return { ok: false, code: 'review-stale', detail: `The Finish changed while ${WorktreeVocabulary.fixWithHelperConst} was updating the brief` }
    if (this.stoppingWaitHelpers.has(sessionId) || !FinishDriver.sameWait(this.deps.records.get(sessionId), action, waitAt))
      return { ok: false, code: 'review-stale', detail: `The Finish changed while ${WorktreeVocabulary.fixWithHelperConst} was starting` }
    const cwd = SvnWaitHelper.cwdOf(record, action.root)
    const title = SvnWaitHelper.titleOf(action.root)
    const prompt = SvnWaitHelper.promptOf(briefFile)
    const helperBefore = action.kind === 'update-main' ? undefined
      : record.worktreeLifecycle.execution?.helperBefore ?? await this.captureHelperSnapshot(action.root)
    const started = await this.deps.startWaitHelper({ parentSessionId: sessionId, cwd, writeRoot: action.root, title, prompt })
    if (!started.ok) return started
    let linked = false
    const saved = await this.deps.records.update(sessionId, (latest) => {
      if (this.stoppingWaitHelpers.has(sessionId) || !FinishDriver.sameWait(latest, action, waitAt) || latest.worktreeLifecycle === undefined)
        return null
      linked = true
      return {
        ...latest,
        worktreeLifecycle: {
          ...latest.worktreeLifecycle,
          version: latest.worktreeLifecycle.version + 1,
          waitHelper: { sessionId: started.value.sessionId, actionId: action.actionId, waitAt, originWaitAt: waitAt, briefWaitAt: waitAt, briefWaitKind: waitKind, waitKind },
          ...latest.worktreeLifecycle.execution === undefined ? {} : {
            execution: {
              ...latest.worktreeLifecycle.execution,
              ...helperBefore === undefined ? {} : { helperBefore: latest.worktreeLifecycle.execution.helperBefore ?? helperBefore },
              limit: { role: 'helper' as const, runId: started.value.sessionId, startedAt: this.deps.now() },
            },
          },
        },
      }
    })
    if (saved && linked) {
      this.deps.changed()
      return { ok: true, value: { sessionId: started.value.sessionId, title: started.value.title } }
    }
    return this.stopUnlinkedWaitHelper(sessionId, started.value.sessionId)
  }

  private async whileStoppingHelpers<T>(sessionId: string, work: () => Promise<T>): Promise<T> {
    this.stoppingWaitHelpers.set(sessionId, (this.stoppingWaitHelpers.get(sessionId) ?? 0) + 1)
    try {
      const starting = this.startingWaitHelper.get(sessionId)
      if (starting !== undefined) await starting.catch(() => {})
      return await work()
    } finally {
      const remaining = (this.stoppingWaitHelpers.get(sessionId) ?? 1) - 1
      if (remaining <= 0) this.stoppingWaitHelpers.delete(sessionId)
      else this.stoppingWaitHelpers.set(sessionId, remaining)
    }
  }

  private async stopUnlinkedWaitHelper(sessionId: string, helperSessionId: string): Promise<SessionsOpResult<never>> {
    const stopped = await this.deps.stop(helperSessionId)
    if (!stopped.ok) {
      const detail = `The Finish changed while ${WorktreeVocabulary.fixWithHelperConst} was starting, and the helper terminal ${helperSessionId} could not be stopped: ${stopped.detail}`
      this.deps.report(`Session ${sessionId}: ${detail}`)
      return { ok: false, code: 'review-stale', detail }
    }
    if (!await this.deps.awaitExit(helperSessionId)) {
      const detail = `The Finish changed while ${WorktreeVocabulary.fixWithHelperConst} was starting, and the helper terminal ${helperSessionId} has not exited yet`
      this.deps.report(`Session ${sessionId}: ${detail}`)
      return { ok: false, code: 'review-stale', detail }
    }
    return { ok: false, code: 'review-stale', detail: `The Finish changed while ${WorktreeVocabulary.fixWithHelperConst} was starting; the helper terminal was stopped` }
  }

  private static sameWait(record: SessionRecord | null, action: SessionRecordSvnAction, waitAt: number | undefined): boolean {
    if (record === null || waitAt === undefined || record.worktreeLifecycle === undefined) return false
    const kind = action.kind
    switch (kind) {
      case 'update-main':
        return record.svnAction?.kind === 'update-main' && record.svnAction.actionId === action.actionId
          && record.svnAction.needs?.at === waitAt && SvnWaitHelper.offered(record.svnAction)
      case 'finish':
      case 'discard': {
        const state = record.worktreeLifecycle
        if (state.phase !== 'waiting' || state.actionId !== action.actionId || state.wait?.at !== waitAt) return false
        const currentAction = FinishProjection.action(record)
        return currentAction !== undefined && SvnWaitHelper.offered(currentAction)
      }
      default: throw new Error(`Unknown SVN action kind: ${JSON.stringify(kind satisfies never)}`)
    }
  }

  /**
   * Reuses a live Solve-with-agent helper terminal without starting a second one. When the current
   * wait is unchanged since the last brief given to that terminal, simply returns it so the tab
   * opens without resending the same brief. When the wait moved, links the helper to the current
   * wait, writes a fresh brief and queues a persisted terminal handoff delivered only into an empty
   * composer (never submitting half-typed user text).
   */
  private async reuseWaitHelper(
    sessionId: string,
    record: SessionRecord,
    action: SessionRecordSvnAction,
    tracked: WorktreeWaitHelperState,
    existing: SessionRecord,
  ): Promise<SessionsOpResult<{ sessionId: string; title: string }>> {
    const wait = record.worktreeLifecycle?.wait
    const waitAt = action.kind === 'update-main' ? action.needs?.at : wait?.at
    const waitKind = action.kind === 'update-main' ? 'conflict-person' as const : wait?.kind
    const briefedAt = tracked.briefWaitAt ?? tracked.originWaitAt ?? tracked.waitAt
    const briefedKind = tracked.briefWaitKind ?? tracked.waitKind
    const waitChanged = waitAt !== undefined && waitKind !== undefined
      && (briefedAt !== waitAt || briefedKind !== waitKind || tracked.waitAt !== waitAt || tracked.waitKind !== waitKind)
    if (!waitChanged)
      return { ok: true, value: { sessionId: existing.sessionId, title: existing.title } }
    const cli = this.deps.resolver.cli()
    if (!cli.ok) return { ok: false, code: 'invalid-spec', detail: cli.detail }
    const briefFile = this.deps.resolver.briefs.helpBriefPathOf(sessionId, action.actionId)
    const text = SvnWaitHelper.briefOf({
      title: record.title,
      sessionId,
      action,
      need: action.needs!,
      workflow: SessionWorkflows.of(record, (runId) => this.deps.records.get(runId)),
      logOf: (runId) => this.deps.resolver.briefs.pathOf(sessionId, runId),
      cli: cli.command,
    })
    const written = await this.deps.resolver.briefs.writeHelpBrief(sessionId, action.actionId, text)
    if (!written.ok) return { ok: false, code: 'invalid-spec', detail: written.detail }
    if (this.stoppingWaitHelpers.has(sessionId) || !FinishDriver.sameWait(this.deps.records.get(sessionId), action, waitAt))
      return { ok: false, code: 'review-stale', detail: `The Finish changed while ${WorktreeVocabulary.fixWithHelperConst} was updating the brief` }
    const helperBefore = action.kind === 'update-main' ? undefined
      : record.worktreeLifecycle?.execution?.helperBefore ?? await this.captureHelperSnapshot(action.root)
    const handoff = {
      id: randomUUID(),
      key: `wait-helper:${action.actionId}:${waitAt}`,
      text: SvnWaitHelper.followUpPromptOf(briefFile, action.needs!.kind, action.kind),
      at: this.deps.now(),
      attempts: 0,
      state: 'pending' as const,
    }
    await this.state.write(sessionId, (current) => {
      const base = current.waitHelper ?? tracked
      if (action.kind === 'update-main')
        return {
          ...current,
          waitHelper: {
            ...base,
            waitAt,
            originWaitAt: base.originWaitAt ?? base.waitAt,
            briefWaitAt: waitAt,
            briefWaitKind: waitKind,
            waitKind,
            processed: undefined,
            repeating: undefined,
            handoff,
          },
        }
      if (current.actionId !== action.actionId || current.wait?.at !== waitAt) return current
      return {
        ...current,
        waitHelper: {
          ...base,
          waitAt,
          originWaitAt: base.originWaitAt ?? base.waitAt,
          briefWaitAt: waitAt,
          briefWaitKind: waitKind,
          waitKind,
          processed: undefined,
          repeating: undefined,
          handoff,
        },
        ...current.execution === undefined ? {} : {
          execution: {
            ...current.execution,
            ...helperBefore === undefined ? {} : { helperBefore: current.execution.helperBefore ?? helperBefore },
            limit: { role: 'helper' as const, runId: existing.sessionId, startedAt: this.deps.now() },
          },
        },
      }
    })
    return { ok: true, value: { sessionId: existing.sessionId, title: existing.title } }
  }

  /**
   * Accepts the Solve-with-agent helper terminal's done report with its four answers, attaches them
   * to the waiting Finish and repeats the waiting step itself when safe. Never publishes, never
   * accepts person-only confirmations (`environment.pending`, `worker-busy`, etc.), and never
   * continues a `changed-outside` wait. Refuses reports for another session, another action, or an
   * older wait without modifying Finish state.
   */
  async reportWaitHelper(sessionId: string, request: SvnWaitHelperReportRequest): Promise<SessionsOpResult<SvnWaitHelperReportResult>> {
    const initial = this.deps.records.get(sessionId)
    if (initial === null) return { ok: false, code: 'not-found', detail: `Session ${sessionId} was not found` }
    const preflight = FinishDriver.helperReportRefusal(initial, request)
    if (preflight !== null) return preflight
    const result = {
      cause: request.cause.trim(),
      changed: request.changed.trim(),
      nextPress: request.nextPress.trim(),
      avoidance: request.avoidance.trim(),
    }
    if (initial.svnAction?.kind === 'update-main' && initial.svnAction.actionId === request.actionId && initial.svnAction.needs !== undefined) {
      const helper = initial.worktreeLifecycle!.waitHelper!
      await this.state.write(sessionId, (current) => ({
        ...current,
        waitHelper: { ...helper, result, processed: true, repeating: undefined, handoff: undefined },
      }))
      const after = this.deps.records.get(sessionId)!.worktreeLifecycle!
      return { ok: true, value: { sessionId, repeated: false, phase: after.phase, step: after.step, wait: after.wait } }
    }
    if (initial.worktree?.kind !== 'svn')
      return { ok: false, code: 'invalid-spec', detail: `Session ${sessionId} has no SVN worktree` }
    return this.deps.commands.lease.within(initial.worktree.worktreePath, 'commit', async (): Promise<SessionsOpResult<SvnWaitHelperReportResult>> => {
      const record = this.deps.records.get(sessionId)
      if (record === null) return { ok: false, code: 'not-found', detail: `Session ${sessionId} was not found` }
      const refusal = FinishDriver.helperReportRefusal(record, request)
      if (refusal !== null) return refusal
      const state = record.worktreeLifecycle!
      const helper = state.waitHelper!
      const waitKind = state.wait!.kind
      const repeatable = FinishDriver.canRepeatWait(state)
      await this.recordHelperChanges(sessionId)
      await this.state.write(sessionId, (current) => ({
        ...current,
        waitHelper: { ...helper, result, processed: true, handoff: undefined, ...repeatable ? { repeating: true as const } : { repeating: undefined } },
        execution: current.execution === undefined ? undefined : {
          ...current.execution,
          limit: current.execution.limit?.role === 'helper' ? undefined : current.execution.limit,
        },
      }))
      if (repeatable) {
        if (waitKind === 'install-failed') {
          await this.deps.commands.accept(record.worktree!.worktreePath)
          await this.state.write(sessionId, (current) => ({
            ...current,
            phase: 'finishing',
            step: 'checking',
            wait: undefined,
            execution: { ...current.execution!, runId: undefined, verdict: undefined, limit: undefined },
          }))
          await this.drive(sessionId)
        } else if (waitKind === 'checks-failed' || waitKind === 'review') {
          await this.deps.commands.accept(record.worktree!.worktreePath)
          await this.state.write(sessionId, (current) => ({
            ...current,
            phase: 'finishing',
            step: 'checking',
            wait: undefined,
            preparation: undefined,
            approvedAt: undefined,
            review: undefined,
            checks: undefined,
            execution: { ...current.execution!, preparationRound: 0, checkCursor: 0, checkBefore: undefined, runId: undefined, verdict: undefined, refresh: undefined },
          }))
          await this.drive(sessionId)
        } else if (waitKind === 'conflict-person') {
          await this.conflictStep.checkConflicts(sessionId, false, false)
          const mid = this.deps.records.get(sessionId)?.worktreeLifecycle
          if (mid?.phase === 'finishing' && mid.wait === undefined) await this.drive(sessionId)
        } else if (waitKind === 'locked' || waitKind === 'svn-failed' || waitKind === 'repository-busy') {
          await this.state.write(sessionId, (current) => ({
            ...current,
            phase: 'finishing',
            wait: undefined,
          }))
          await this.drive(sessionId)
        }
      }
      const after = this.deps.records.get(sessionId)!.worktreeLifecycle!
      return {
        ok: true,
        value: {
          sessionId,
          repeated: repeatable,
          phase: after.phase,
          ...(after.step === undefined ? {} : { step: after.step }),
          ...(after.wait === undefined ? {} : { wait: after.wait }),
        },
      }
    })
  }

  private async captureHelperSnapshot(root: string): Promise<Record<string, string> | undefined> {
    const changed = await this.deps.svn.changes(root).catch(() => null)
    if (changed === null || !changed.ok) return undefined
    const paths = changed.value.map((row) => row.path)
    const hashes = paths.length === 0 ? { ok: true as const, value: {} as Record<string, string> }
      : await this.deps.svn.commitHashes(root, paths, 'node').catch(() => null)
    if (hashes === null || !hashes.ok) return undefined
    const snapshot: Record<string, string> = {}
    for (const row of changed.value)
      snapshot[row.path] = `${row.kind}:${row.deleted ? 'D:' : ''}${hashes.value[row.path] ?? ''}`
    return snapshot
  }

  private async recordHelperChanges(sessionId: string): Promise<void> {
    const record = this.deps.records.get(sessionId)
    const before = record?.worktreeLifecycle?.execution?.helperBefore
    const root = record?.worktree?.worktreePath
    if (before === undefined || root === undefined) return
    const after = await this.captureHelperSnapshot(root)
    const diff = after === undefined ? [] : SvnWaitHelper.diffChanged(before, after)
    await this.state.write(sessionId, (current) => {
      if (current.execution === undefined) return current
      const merged = [...new Set([...current.execution.helperChanged ?? [], ...diff])].sort()
      return {
        ...current,
        execution: {
          ...current.execution,
          helperBefore: undefined,
          ...merged.length === 0 ? {} : { helperChanged: merged },
        },
      }
    })
  }

  /** Whether Jamat may safely repeat this waiting step without person confirmation or publication. */
  private static canRepeatWait(state: WorktreeLifecycle): boolean {
    const wait = state.wait
    if (wait === undefined) return false
    if (state.environment?.pending === true) return false
    const kind = wait.kind
    switch (kind) {
      case 'checks-failed': case 'install-failed': return true
      case 'review': return !WorktreeWords.reviewReady(state)
      case 'conflict-person': return true
      case 'locked': case 'svn-failed': case 'repository-busy': return WorktreeTransitions.beforeCommit(state)
      case 'waiting-for-review': case 'changed-outside': case 'worker-busy': case 'published-with-differences':
      case 'worker-lost': case 'removal-blocked': case 'host-unhealthy': case 'auth': case 'pinned-external':
      case 'partially-landed': case 'never-started': case 'discard-requested':
        return false
      default: throw new Error(`Unknown worktree wait: ${JSON.stringify(kind satisfies never)}`)
    }
  }

  private static helperReportRefusal(record: SessionRecord, request: SvnWaitHelperReportRequest): SessionsOpResult<never> | null {
    const state = record.worktreeLifecycle
    const helper = state?.waitHelper
    const isUpdate = record.svnAction?.kind === 'update-main'
    const currentActionId = isUpdate ? record.svnAction!.actionId : state?.actionId
    const currentWaitAt = isUpdate ? record.svnAction!.needs?.at : state?.phase === 'waiting' ? state.wait?.at : undefined
    if (state === undefined && !isUpdate)
      return { ok: false, code: 'invalid-spec', detail: `Session ${record.sessionId} has no active SVN worktree Finish` }
    if (currentActionId !== request.actionId)
      return { ok: false, code: 'review-stale', detail: `Report targets action ${request.actionId}, but the current action is ${currentActionId ?? 'none'}` }
    if (helper === undefined || helper.sessionId === undefined)
      return { ok: false, code: 'review-stale', detail: `No visible ${WorktreeVocabulary.fixWithHelperConst} helper terminal is linked to this wait` }
    if (helper.actionId !== request.actionId)
      return { ok: false, code: 'review-stale', detail: `The linked helper belongs to action ${helper.actionId}, not ${request.actionId}` }
    if (helper.sessionId !== request.helperSessionId)
      return { ok: false, code: 'invalid-spec', detail: `Report came from session ${request.helperSessionId}, not the linked helper session ${helper.sessionId}` }
    if (currentWaitAt === undefined)
      return { ok: false, code: 'review-stale', detail: `The action is no longer waiting (phase is ${state?.phase ?? 'unknown'})` }
    if (helper.processed === true)
      return { ok: false, code: 'review-stale', detail: 'This wait was already reported and handled' }
    if (!isUpdate && state?.wait?.kind === 'waiting-for-review' && helper.waitKind !== 'waiting-for-review')
      return { ok: false, code: 'review-stale', detail: 'This wait already passed to review' }
    if (currentWaitAt !== helper.waitAt || (!isUpdate && state?.wait?.kind !== helper.waitKind))
      return { ok: false, code: 'review-stale', detail: `Report targets an older wait (${request.waitAt}); the current wait started at ${currentWaitAt}` }
    if (request.waitAt !== helper.waitAt && request.waitAt !== helper.briefWaitAt && request.waitAt !== helper.originWaitAt)
      return { ok: false, code: 'review-stale', detail: `Report targets an older wait (${request.waitAt}), not the active wait (${helper.waitAt})` }
    return null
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
      const recovered = await this.commit.recover(entry, root.path, root.bounds?.repository)
      if (recovered.kind === 'ambiguous') {
        const uncertain = { repository: root.bounds!.repository, revisions: recovered.candidates }
        await this.state.write(sessionId, (current) => ({ ...current,
          publishRows: WorktreePublication.updatePublishRow(current.publishRows, root.path, (row) => ({ ...row, state: 'unknown' })),
          journal: current.journal.map((row) => row.runId === entry.runId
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
          publishRows: WorktreePublication.updatePublishRow(current.publishRows, root.path, (row) => ({ ...row, state: 'pending', failure: undefined })),
          journal: current.journal.map((row) => row.runId === entry.runId ? { ...row, endedAt: row.endedAt ?? this.deps.now(), outcome: row.outcome ?? 'other', recovered: 'not-landed', uncertain: undefined } : row.endedAt === undefined ? { ...row, endedAt: this.deps.now(), outcome: 'other' } : row) }))
        await this.reviewStep.review(sessionId)
        await this.state.wait(sessionId, 'review', 'No commit landed before the restart; review and approve again')
        return false
      }
      if (recovered.kind !== 'landed') throw new Error(`Unknown recovery: ${JSON.stringify(recovered satisfies never)}`)
      await this.commit.receipt(sessionId, root.path, recovered.revision, root.selection!.map((path) => relative(root.path, path).replace(/\\/g, '/') || '.'))
      await this.state.write(sessionId, (current) => ({ ...current, phase: 'finishing', step: 'verifying', wait: undefined,
        publishRows: WorktreePublication.updatePublishRow(current.publishRows, root.path, (row) => ({ ...row, state: 'committed', revision: recovered.revision, failure: undefined })),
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
        wait: { kind: 'conflict-person', at: this.deps.now(), reason: `Interrupted conflict write. Release file holders and press ${WorktreeVocabulary.checkConflictsConst}: Jamat cleans up only its own SVN queue and leaves working text in place; for an unknown queue it saves copies and names them before any manual cleanup.` },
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
