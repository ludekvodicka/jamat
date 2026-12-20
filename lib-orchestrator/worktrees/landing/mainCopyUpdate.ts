import { SvnFailures, type SvnFailureClass } from '../../svn/svnFailures'
import { WorktreeLifecycleMigration } from '../worktreeLifecycleMigration'
import { WorktreeRecovery } from '../worktreeRecovery'
import type { SvnStepJournalEntry, SvnStepKind, WorktreeWaitFailure } from '../worktreeState'
import { FinishState } from '../finish/finishState'

import { ErrorText } from '../../shared/errorText'
import { PathCompare } from '../../shared/pathCompare'
import type { SvnBackupRefusal, SvnConflictJournal, SvnConflictKind, SvnLandingPath, SvnWorktreeStatus } from '../../svn/svn.types'
import type { WorktreeBackupRecord } from '../worktreeExecution'
import { SvnWorktreeEvidence } from '../../svn/svnWorktreeEvidence'
import { SvnWorktreeManager } from '../../svn/svnWorktreeManager'
import { OperationOutcomes } from '../../sessionManager/worktreeSessionRuntime'
import type { NotifySource, PendingNotify, SessionSteps } from '../../sessionManager/worktreeSessionRuntime'
import type {
SessionRecord,
SessionRecordSvnAction,
SvnActionConflictSet,
SvnActionVerdict
} from '../../sessionManager/worktreeSessionRecords'
import type { SessionRecordsStore } from '../../sessionManager/worktreeSessionRecords'
import { SessionScriptDefinitions } from '../../sessionManager/worktreeSessionScripts'
import type {
SessionConflictResolved,
SessionFinishPress,
SessionsOpResult,
SvnActionNeed,
SvnConflictActor,
SvnConflictResolveRequest
} from '../../sessionManager/sessionManagerApi.types'
import { SvnConflictFlow } from '../conflicts/svnConflictFlow'
import { SvnConflictWords } from '../conflicts/svnConflictWords'
import { WaitHelperLink } from '../finish/waitHelperLink'
import { SvnConflictIdentity } from '../conflicts/svnConflictIdentity'
import { SvnResolverLauncher, type SvnResolverPort } from '../conflicts/svnResolverLauncher'
import { SvnResolverTiming } from '../conflicts/svnResolverTiming'
import { SvnActionStages } from '../finish/svnActionStages'
import { WorktreeStepLimits } from '../finish/worktreeStepLimits'
import type { MainCopyUpdated, WorktreeEnded } from '../finish/worktreeFinish.types'
import { type WorktreeResultsPort, WorktreeResultsStore } from '../results/worktreeResultsStore'

import type { SvnActionFlowDeps,SvnActionPort,SvnActionPorts } from '../finish/svnActionFlow'
import { WorktreeLeaseHeld, type WorktreeLease } from '../worktreeLease'
import type { WorktreeSvnCommands } from '../worktreeSvnCommands'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { copyFile, lstat, mkdir, readdir, readFile } from 'node:fs/promises'
import { dirname, join, relative, resolve } from 'node:path'
import { ErrnoCode } from '../../shared/errnoCode'
import { SetupInputs } from '../../projectSetup/setupInputs'
import { WorktreeFileHolders } from '../removal/worktreeFileHolders'
import { LandedRows } from './landedRows'
import { WorktreeUpdate, WorktreeUpdateFailure, type WorktreeUpdateScope } from '../worktreeUpdate'
import { WorktreeAgentTasks } from '../worktreeAgentTasks'

/** Structured refusal thrown out of `protect`/`recheckLateOverlaps` so UPDATE stops before `svn update` (D22). */
class BackupRefused extends Error {
  readonly refusal: SvnBackupRefusal

  constructor(refusal: SvnBackupRefusal, detail: string) {
    super(detail)
    this.refusal = refusal
  }
}

export class MainCopyUpdate {
  private readonly updates: WorktreeUpdate
  private readonly lease: Pick<WorktreeLease, 'within' | 'checkAndRelease'>
  private readonly commands: Pick<WorktreeSvnCommands, 'accept'>
  private readonly roots = new Map<string, Promise<unknown>>()
  private readonly admitting = new Map<string, Promise<unknown>>()
  private readonly rootOwners = new Map<string, { sessionId: string; title: string }>()
  private readonly liveNotices: Array<PendingNotify & { actionId: string; state: 'pending' | 'delivered' | 'expired' }> = []
  private readonly afterProtect?: SvnActionFlowDeps['afterProtect']
  private static readonly stepsPerDriveConst = 32
  private static readonly listedPathsConst = 20
  private static readonly diffPathsConst = 100
  /** What a person does with the conflicts a resolver did not settle: the wait draws their list with its options. */
  private static readonly settleByHandConst = 'settle each one in the conflict list below (edit the file and press Merge, or take one side)'
  private readonly runner: SvnActionPorts['runner']
  private readonly records: SessionRecordsStore
  private readonly svn: SvnActionPort
  private readonly conflicts: SvnConflictFlow
  private readonly resolver: SvnResolverPort
  private readonly results: WorktreeResultsPort
  private readonly logs: SvnActionPorts['logs']
  private readonly landedDue: (mainCopy: string) => void
  private readonly detach: (work: Promise<unknown>, what: string) => void
  private readonly changed: () => void
  private readonly steps: Pick<SessionSteps, 'at' | 'clear'>
  private readonly startRun: SvnActionFlowDeps['startRun']
  private readonly taskChoice: SvnActionFlowDeps['taskChoice']
  private readonly taskRunOf: SvnActionFlowDeps['taskRunOf']
  private readonly stopRun: (runId: string) => Promise<boolean>
  private readonly ended: WorktreeEnded
  private readonly mainCopyUpdated: (update: MainCopyUpdated) => void
  private readonly report: (message: string) => void
  private readonly newId: () => string
  private readonly now: () => number
  private readonly driving = new Map<string, Promise<void>>()
  private readonly localExecuting: Map<string, Promise<void>>
  constructor(deps: SvnActionFlowDeps & { lease: Pick<WorktreeLease, 'within' | 'checkAndRelease'>; commands: Pick<WorktreeSvnCommands, 'accept'> }) {
    this.updates = new WorktreeUpdate({ ...deps, targets: deps.svn.updateTargets })
    this.lease = deps.lease
    this.commands = deps.commands
    this.localExecuting = new Map()
    this.runner = deps.runner
    this.records = deps.records
    this.svn = deps.svn
    this.conflicts = new SvnConflictFlow({
      svn: deps.svn,
      briefs: deps.resolver.briefs,
      handover: deps.results,
      resolutions: deps.resolutions,
      savedDirectoryOf: (actionId) => deps.results.savedDirectoryOf(actionId),
      withMarkers: (root, paths) => deps.resolver.withMarkers(root, paths),
      now: deps.now,
    })
    this.resolver = deps.resolver
    this.results = deps.results
    this.ended = deps.ended
    this.mainCopyUpdated = deps.mainCopyUpdated ?? (() => {})
    this.afterProtect = deps.afterProtect
    this.landedDue = deps.landedDue
    this.detach = deps.detach
    this.changed = deps.changed
    this.steps = deps.steps
    this.startRun = deps.startRun
    this.taskChoice = deps.taskChoice
    this.taskRunOf = deps.taskRunOf
    this.stopRun = deps.stopRun
    this.logs = deps.logs
    this.report = deps.report
    this.newId = deps.newId
    this.now = deps.now
  }


  /** Pending changed-files notices for live main-copy sessions (D21, WS-UPD-03). */
  notifySource(): NotifySource {
    return {
      pending: () => this.liveNotices
        .filter((entry) => entry.state === 'pending')
        .map(({ id, sessionId, text, at, attempts }) => ({ id, sessionId, text, at, attempts })),
      note: async (ids, state) => {
        const selected = new Set(ids)
        for (const entry of this.liveNotices) {
          if (!selected.has(entry.id) || entry.state !== 'pending') continue
          if (state === 'attempted') entry.attempts += 1
          else if (state === 'delivered' || state === 'expired') entry.state = state
          else throw new Error(`Unknown notify state: ${JSON.stringify(state satisfies never)}`)
        }
      },
    }
  }

  /**
   * Also the UPDATE a published Finish starts by itself: it runs the rules and starts the resolver on
   * the text conflicts they leave, as a press does (2026-12-04).
   */
  async startUpdate(sessionId: string, mainCopy: string, requestedBy: SessionFinishPress['requestedBy'], wait = false): Promise<SessionsOpResult<{ actionId: string; queuedBehind?: string }>> {
    const present = typeof this.svn.present === 'function' ? await this.svn.present(mainCopy) : existsSync(mainCopy)
    if (!wait && !present)
      return { ok: false, code: 'svn-failed', detail: `Main copy missing at ${mainCopy}. Restore it or end this session; the worktree result is preserved.` }
    const current = this.records.get(sessionId)?.svnAction
    if (current !== undefined && current.stage !== 'main-update' && current.needs === undefined)
      return { ok: false, code: 'merge-pending', detail: 'An SVN action is already running' }
    const key = PathCompare.comparable(mainCopy)
    if (!wait) {
      // Serialize concurrent admissions for one main copy so two simultaneous presses queue cleanly instead of racing on the root lease.
      for (let pending = this.admitting.get(key); pending !== undefined; pending = this.admitting.get(key))
        await pending.catch(() => undefined)
      const active = this.activeUpdateOn(mainCopy, sessionId)
      if (active !== null) {
        const queued = await this.queueUpdate(sessionId, mainCopy, requestedBy, active)
        if (queued.ok) this.due(sessionId)
        return queued
      }
      const admission = (async (): Promise<SessionsOpResult<{ actionId: string; queuedBehind?: string }>> => {
        try {
          await this.lease.checkAndRelease(mainCopy)
          const answer = await this.lease.within(mainCopy, 'update', () => this.beginUpdate(sessionId, mainCopy, requestedBy, false), false)
          if (answer.ok) {
            const record = this.records.get(sessionId)
            this.rootOwners.set(key, { sessionId, title: record?.title || sessionId })
            this.due(sessionId)
          }
          return answer
        } catch (error) {
          if (error instanceof WorktreeLeaseHeld) return { ok: false, code: 'merge-pending', detail: error.message }
          throw error
        }
      })()
      this.admitting.set(key, admission)
      try {
        return await admission
      } finally {
        if (this.admitting.get(key) === admission) this.admitting.delete(key)
      }
    }
    if (this.roots.has(key))
      return { ok: false, code: 'merge-pending', detail: 'An UPDATE is already using this main copy; wait for it to end' }
    try {
      await this.lease.checkAndRelease(mainCopy)
      const answer = await this.lease.within(mainCopy, 'update', () => this.beginUpdate(sessionId, mainCopy, requestedBy, true), false)
      return answer
    } catch (error) {
      if (error instanceof WorktreeLeaseHeld) return { ok: false, code: 'merge-pending', detail: error.message }
      throw error
    }
  }

  /** Leaves the UPDATE queue on `Later`: returns the queued action to `main-update` so it does not run when the front UPDATE ends (D21). */
  async deferQueued(sessionId: string): Promise<SessionsOpResult<{ actionId: string }>> {
    const parent = this.records.get(sessionId)
    if (!parent) return OperationOutcomes.notFound(sessionId)
    if (this.records.latched) return OperationOutcomes.latched()
    const action = parent.svnAction
    if (action?.kind !== 'update-main' || action.queuedBehind === undefined || action.stage !== 'updating' || action.needs !== undefined)
      return { ok: false, code: 'review-stale', detail: 'No queued UPDATE is waiting for this session' }
    const written = await this.write(parent, { ...action, stage: 'main-update', queuedBehind: undefined, retryAt: undefined })
    if (!written) return OperationOutcomes.latched()
    return { ok: true, value: { actionId: action.actionId } }
  }

  private activeUpdateOn(mainCopy: string, exceptSessionId: string): { sessionId: string; title: string } | null {
    const key = PathCompare.comparable(mainCopy)
    const owner = this.rootOwners.get(key)
    if (owner !== undefined && owner.sessionId !== exceptSessionId) return owner
    const running = this.records.list().find((row) => row.sessionId !== exceptSessionId
      && row.svnAction?.kind === 'update-main'
      && row.svnAction.needs === undefined
      && row.svnAction.stage !== 'main-update'
      && row.svnAction.queuedBehind === undefined
      && PathCompare.comparable(row.svnAction.root) === key)
    if (running !== undefined) return { sessionId: running.sessionId, title: running.title || running.sessionId }
    if (this.roots.has(key)) {
      const queued = this.records.list().find((row) => row.sessionId !== exceptSessionId
        && row.svnAction?.kind === 'update-main'
        && row.svnAction.needs === undefined
        && row.svnAction.stage !== 'main-update'
        && PathCompare.comparable(row.svnAction.root) === key)
      if (queued !== undefined) return { sessionId: queued.sessionId, title: queued.title || queued.sessionId }
    }
    return null
  }

  private async queueUpdate(
    sessionId: string,
    mainCopy: string,
    requestedBy: SessionFinishPress['requestedBy'],
    behind: { sessionId: string; title: string },
  ): Promise<SessionsOpResult<{ actionId: string; queuedBehind: string }>> {
    const record = this.records.get(sessionId)
    if (!record) return OperationOutcomes.notFound(sessionId)
    if (this.records.latched) return OperationOutcomes.latched()
    const current = record.svnAction
    if (current !== undefined && current.stage !== 'main-update' && (current.needs === undefined || current.kind !== 'update-main'))
      return { ok: false, code: 'merge-pending', detail: `An SVN ${current.kind} of session ${sessionId} is ${current.stage}; wait for it to end` }
    const resuming = current?.kind === 'update-main' && this.updates.pending(sessionId)
    const action: SessionRecordSvnAction = resuming
      ? {
        ...current,
        stage: 'updating',
        queuedBehind: behind,
        retryAt: undefined,
        runId: undefined,
        verdict: undefined,
        needs: undefined,
        backupRefusal: undefined,
        ...current.backupRefusal === undefined ? {} : { updateProtection: undefined },
        rounds: { ...current.rounds, lock: 0 },
        resolverSpent: undefined,
      }
      : {
        kind: 'update-main',
        actionId: current?.needs === undefined ? current?.actionId ?? this.newId() : this.newId(),
        stage: 'updating',
        queuedBehind: behind,
        root: mainCopy,
        checks: [],
        checkCursor: 0,
        rootCursor: 0,
        rounds: { incoming: 0, outOfDate: 0, lock: 0 },
        evidence: [],
        requestedBy,
        startedAt: current?.startedAt ?? this.now(),
        stageAt: this.now(),
      }
    const written = await this.updateRecord(sessionId, (latest) => latest.svnAction?.kind === 'update-main' && MainCopyUpdate.running(latest) ? null
      : { ...latest, svnAction: MainCopyUpdate.movedOf(latest.svnAction, action, this.now()),
        ...latest.worktreeOutcome?.main === 'failed' ? { worktreeOutcome: { ...latest.worktreeOutcome, main: 'none' as const } } : {} })
    if (!written) return OperationOutcomes.latched()
    if (resuming) await this.updates.retry(sessionId)
    this.changed()
    return { ok: true, value: { actionId: action.actionId, queuedBehind: behind.sessionId } }
  }

  private serializedRoot<T>(root: string, work: () => Promise<T>): Promise<T> {
    const key = PathCompare.comparable(root)
    const prior = this.roots.get(key) ?? Promise.resolve()
    const next = prior.catch(() => undefined).then(() => this.lease.within(root, 'update', work))
    this.roots.set(key, next)
    void next.finally(() => { if (this.roots.get(key) === next) this.roots.delete(key) }).catch(() => undefined)
    return next
  }

  private async beginUpdate(sessionId: string, mainCopy: string, requestedBy: SessionFinishPress['requestedBy'], wait: boolean)
    : Promise<SessionsOpResult<{ actionId: string }>> {
    const record = this.records.get(sessionId)
    if (!record) return OperationOutcomes.notFound(sessionId)
    if (this.records.latched) return OperationOutcomes.latched()
    const other = this.records.list().find(row => row.sessionId !== sessionId && row.svnAction?.kind === 'update-main'
      && row.svnAction.needs === undefined && row.svnAction.stage !== 'main-update' && PathCompare.comparable(row.svnAction.root) === PathCompare.comparable(mainCopy))
    if (other !== undefined) return { ok: false, code: 'merge-pending', detail: `UPDATE is already running for ${other.sessionId}` }
    const current = record.svnAction
    if (current !== undefined && current.stage !== 'main-update' && (current.needs === undefined || current.kind !== 'update-main'))
      return { ok: false, code: 'merge-pending', detail: `An SVN ${current.kind} of session ${sessionId} is ${current.stage}; wait for it to end` }
    const interrupted = WorktreeRecovery.pending(record)
    if (interrupted.length > 0 && !this.held().has(sessionId)) {
      const entry = interrupted.find((row) => row.kind === 'commit') ?? interrupted[0]
      if (entry.kind === 'commit' || !await this.recoverStep(sessionId, entry))
        return { ok: false, code: 'svn-failed', detail: this.records.get(sessionId)?.svnAction?.needs?.reason ?? 'An interrupted SVN operation needs recovery first' }
      return { ok: true, value: { actionId: current!.actionId } }
    }
    if (wait && current?.stage === 'main-update') return { ok: true, value: { actionId: current.actionId } }
    const resuming = current?.kind === 'update-main' && this.updates.pending(sessionId)
    const heldFileLocked = !wait && current?.kind === 'update-main' && current.needs?.kind === 'locked'
      && /holds .+ in the main copy|in the main copy is held open/i.test(current.needs.reason)
    // Each start may run the resolver once more.
    const action: SessionRecordSvnAction = resuming
      ? { ...current, stage: heldFileLocked ? 'cleaning' : 'updating', retryAt: this.now(), runId: undefined, verdict: undefined, needs: undefined,
        backupRefusal: undefined, ...current.backupRefusal === undefined ? {} : { updateProtection: undefined },
        rounds: { ...current.rounds, lock: 0 }, resolverSpent: undefined }
      : {
      kind: 'update-main',
      actionId: current?.needs === undefined ? current?.actionId ?? this.newId() : this.newId(),
      stage: wait ? 'main-update' : heldFileLocked ? 'cleaning' : 'updating',
      retryAt: wait ? undefined : this.now(),
      root: mainCopy,
      checks: [],
      checkCursor: 0,
      rootCursor: 0,
      rounds: { incoming: 0, outOfDate: 0, lock: 0 },
      evidence: [],
      requestedBy,
      startedAt: current?.startedAt ?? this.now(),
      stageAt: this.now(),
    }
    const written = await this.updateRecord(sessionId, (latest) => latest.svnAction?.kind === 'update-main' && MainCopyUpdate.running(latest) ? null
      : { ...latest, svnAction: MainCopyUpdate.movedOf(latest.svnAction, action, this.now()),
        ...latest.worktreeOutcome?.main === 'failed' ? { worktreeOutcome: { ...latest.worktreeOutcome, main: 'none' as const } } : {} })
    if (!written) return OperationOutcomes.latched()
    if (resuming) await this.updates.retry(sessionId)
    if (!wait)
      try { await this.commands.accept(mainCopy) }
      catch (error) { await this.needs(this.records.get(sessionId)!, action, 'svn-failed', MainCopyUpdate.failureReasonOf(mainCopy, { detail: ErrorText.of(error) })) }
    this.changed()
    if (wait) return { ok: true, value: { actionId: action.actionId } }
    return { ok: true, value: { actionId: action.actionId } }
  }

async noteVerdict(parentId: string, verdict: { kind: 'succeeded' } | { kind: 'failed'; reason: string }): Promise<boolean> {
    const parent = this.records.get(parentId)
    const action = parent?.svnAction
    if (!parent || !action?.runId || !SessionScriptDefinitions.judging('action', parent)) return false
    const runId = action.runId
    const run = this.records.get(runId)
    // The resolver is an agent task (D8): no record holds its id, so its life is read off the task.
    const task = run === null ? this.taskRunOf(runId) : null
    const life = WorktreeAgentTasks.lifeOf(run, task)
    if (life === 'live' || life === 'starting') return false
    // Reconciliation judges gates before it captures ended runs. Commit recovery and revision
    // receipts need that saved output, including a settled failure to capture it.
    if (run !== null && !parent.scriptRuns?.some((entry) => entry.runId === runId)) return false
    // The resolver's pointer is written before its task starts, so a pass between the two finds
    // neither; while this process drives the action that is a run on its way, not a gone one.
    if (run === null && task === null && this.driving.has(parentId)) return false
    const savedRun = parent.scriptRuns?.find((entry) => entry.runId === runId)
    try {
      if (action.kind !== 'update-main')
        await this.results.keepAttempt(action.actionId, parentId, { runId, title: savedRun?.title ?? run?.title ?? action.stage })
    } catch (error) {
      await this.needs(parent, action, 'svn-failed', `The attempt log ${runId} could not be preserved: ${ErrorText.of(error)}. Keep the worktree and retry after fixing the result directory.`)
      return true
    }
    const exitCode = run?.exitCode ?? parent.scriptRuns?.find((entry) => entry.runId === runId)?.exitCode
    const recorded: SvnActionVerdict = verdict.kind === 'succeeded'
      ? { kind: 'succeeded', ...exitCode === undefined ? {} : { exitCode } }
      : { kind: 'failed', reason: verdict.reason, ...exitCode === undefined ? {} : { exitCode } }
    const written = await this.updateRecord(parentId, (latest) => {
      const now = latest.svnAction
      return now?.runId === runId && now.verdict === undefined && now.needs === undefined
        ? { ...latest, svnAction: { ...now, verdict: recorded } }
        : null
    })
    if (written) this.due(parentId)
    return written
  }

private async recoveryRefusal(parent: SessionRecord, reason: string): Promise<false> {
    if (parent.svnAction !== undefined) await this.needs(parent, parent.svnAction, 'svn-failed', reason)
    else {
      await this.records.update(parent.sessionId, (record) => {
        const before = record.worktreeLifecycle
        if (before === undefined) return null
        const next = { ...before, version: before.version + 1, phase: 'waiting' as const,
          wait: { kind: 'svn-failed' as const, reason, at: this.now() } }
        return { ...record, worktreeLifecycle: WaitHelperLink.relinkLifecycle(before, next, (id) => WaitHelperLink.isLive(this.records, id)) }
      })
      this.report(`Session ${parent.sessionId}: ${reason}`)
      this.changed()
    }
    return false
  }

async recoverStep(sessionId: string, entry: SvnStepJournalEntry): Promise<boolean> {
    return this.underDrive(sessionId, () => this.recoverStepCurrent(sessionId, entry))
  }

  private async recoverStepCurrent(sessionId: string, entry: SvnStepJournalEntry): Promise<boolean> {
      const parent = this.records.get(sessionId)
      const action = parent?.svnAction
      if (parent === null) return false
      if (action?.kind === 'update-main' && (entry.kind === 'resolve' || entry.kind === 'revert')
        && entry.stepId.startsWith(`${action.actionId}-conflict-`) && entry.cwd !== undefined && PathCompare.isInside(action.root, entry.cwd)) {
        const read = await this.conflicts.read(action)
        if (!read.ok) return this.recoveryRefusal(parent, `Inspect the interrupted conflict choice: ${read.detail}`)
        if (!await this.write(parent, { ...MainCopyUpdate.withSet(action, read.value), stage: 'fixing',
          needs: { kind: 'conflict', reason: 'An interrupted conflict choice needs inspection; resume its saved option before updating again', at: this.now() } })) return false
        await this.records.update(sessionId, (latest) => latest.worktreeLifecycle === undefined ? null : {
          ...latest, worktreeLifecycle: { ...latest.worktreeLifecycle, journal: latest.worktreeLifecycle.journal.map((row) => row.runId === entry.runId
            ? { ...row, endedAt: this.now(), outcome: 'other', output: 'Interrupted conflict write retained for explicit inspection; no automatic replay' } : row) },
        })
        return false
      }
      if (parent.worktreeLifecycle?.update !== undefined && !parent.worktreeLifecycle.update.completed && action?.kind === 'update-main') {
        const read = await this.conflicts.read(action)
        if (!read.ok) return this.recoveryRefusal(parent, read.detail)
        if (!await this.updates.recover(sessionId, entry, true))
          return this.recoveryRefusal(parent, 'The interrupted update no longer matches its saved repository step')
        // The interrupted run becomes a pass of its own, so the workflow names it (UA1-J09-7).
        await this.write(parent, { ...action, runId: entry.runId, verdict: { kind: 'failed', reason: 'svn update was interrupted when the client stopped' } })
        await this.write(parent, { ...MainCopyUpdate.withSet(action, read.value), stage: 'updating', runId: undefined,
          verdict: undefined, needs: undefined, retryAt: this.now() })
        return true
      }
      if (action === undefined || !entry.stepId.startsWith(`${action.actionId}-`) || entry.cwd === undefined
        || PathCompare.comparable(entry.cwd) !== PathCompare.comparable(action.root))
        return this.recoveryRefusal(parent, 'The interrupted SVN step no longer matches its owning action; retain the worktree for inspection')
      const kind = entry.kind
      if ((kind !== 'update' && kind !== 'cleanup' && kind !== 'diff') || entry.cwd === undefined || entry.args === undefined) {
        await this.needs(parent, action, 'svn-failed', 'The interrupted SVN step lacks a supported replay command; inspect the worktree before continuing')
        return false
      }
      const stage = kind === 'update' ? 'updating' : kind === 'cleanup' ? 'cleaning' : 'diffing'
      if (action.stage !== stage)
        return this.recoveryRefusal(parent, 'The interrupted SVN step no longer matches the current stage; retain its evidence for inspection')
      if (kind === 'update' && entry.targetRevision === undefined) {
        await this.needs(parent, action, 'svn-failed', 'The interrupted update has no fixed revision; inspect the worktree before continuing')
        return false
      }
      if (action.kind === 'update-main' && kind === 'cleanup')
        return this.recoveryRefusal(parent, 'An interrupted main-copy cleanup needs inspection by the person; Jamat will not repeat it automatically')
      let current = action
      try {
        if (kind === 'update' && current.updateProtection === undefined) current = (await this.protect(parent, current)).action
        if (kind !== 'diff' && current.kind !== 'update-main') {
          const cleanup = await this.runner.run(sessionId, 'cleanup', entry.cwd, ['cleanup', '--', '.'],
            { stepId: `${entry.stepId}-recovery-cleanup`, attempt: entry.attempt })
          if (!cleanup.ok) { await this.needs(parent, current, cleanup.failure === 'locked' ? 'locked' : 'svn-failed', cleanup.output); return false }
        }
        const read = await this.conflicts.read(current)
        if (!read.ok) { await this.needs(parent, current, 'svn-failed', read.detail); return false }
        current = { ...MainCopyUpdate.withSet(current, read.value), runId: undefined, verdict: undefined, retryAt: undefined, needs: undefined }
        if (!await this.write(parent, current)) return false
        const args = kind === 'update' ? ['update', '-r', String(entry.targetRevision), '--accept', 'postpone', '--', '.'] : [...entry.args]
        const result = await this.runner.run(sessionId, kind, entry.cwd, args, { stepId: entry.stepId, attempt: entry.attempt + 1,
          baseRevision: entry.baseRevision, targetRevision: entry.targetRevision })
        if (current.kind !== 'update-main') await this.results.keepAttempt(current.actionId, sessionId, { runId: result.runId, title: `Recovered svn ${kind}` })
        const written = await this.records.update(sessionId, (latest) => {
          const state = latest.worktreeLifecycle
          if (state === undefined || latest.svnAction?.actionId !== current.actionId) return null
          const next = WorktreeLifecycleMigration.shadow({ ...latest, svnAction: { ...current, runId: result.runId,
            verdict: result.ok ? { kind: 'succeeded', exitCode: result.exitCode } : { kind: 'failed', exitCode: result.exitCode, reason: result.output } } }, latest)
          return { ...next, worktreeLifecycle: { ...next.worktreeLifecycle!, journal: state.journal.map((row) =>
            (row.runId === entry.runId || (row.endedAt === undefined && row.kind === 'cleanup' && row.cwd === entry.cwd))
              ? { ...row, endedAt: this.now(), outcome: 'other' } : row) } }
        })
        if (written) this.report(`Recovered the sync of ${parent.title || sessionId}: ${read.value.entries.length} conflicts; resumed r${entry.targetRevision ?? read.value.revision}`)
        return written
      } catch (error) {
        await this.needs(parent, current, 'svn-failed', `SVN recovery failed: ${ErrorText.of(error)}`)
        return false
      }
  }

async resolveConflict(sessionId: string, request: SvnConflictResolveRequest & { by: SvnConflictActor; mergerRunId?: string })
    : Promise<SessionsOpResult<SessionConflictResolved>> {
    let resume = false
    const answer = await this.underDrive<SessionsOpResult<SessionConflictResolved>>(sessionId, async () => {
      const parent = this.records.get(sessionId)
      if (!parent) return OperationOutcomes.notFound(sessionId)
      if (this.records.latched) return OperationOutcomes.latched()
      const action = parent.svnAction
      if (action === undefined || !SvnConflictFlow.open(action.conflictSet))
        return { ok: false, code: 'not-found', detail: `Session ${sessionId} has no conflicts of an SVN action` }
      const resolved = await this.conflicts.resolve(action, request, (path, journal, kind) => this.noteJournal(sessionId, action.actionId, path, journal, kind))
      if (!resolved.ok) return resolved
      const keptMine = action.kind === 'update-main' && request.option === 'keep-mine'
        ? [...new Set([...resolved.value.action.keptMine ?? [], request.path.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')])]
        : resolved.value.action.keptMine
      // Once the last open conflict of a main-copy UPDATE is settled, continue the update and
      // recording automatically instead of waiting for another Update press.
      const autoResume = action.kind === 'update-main' && resolved.value.left === 0
      const pending = autoResume && this.updates.pending(sessionId)
      const nextAction: SessionRecordSvnAction = autoResume
        ? {
          ...resolved.value.action,
          ...keptMine === undefined ? {} : { keptMine },
          stage: pending ? 'updating' : 'recording',
          needs: undefined,
          runId: undefined,
          verdict: undefined,
          retryAt: pending ? this.now() : undefined,
          rounds: { ...resolved.value.action.rounds, lock: 0 },
        }
        : { ...resolved.value.action, ...keptMine === undefined ? {} : { keptMine } }
      if (!await this.updateRecord(sessionId, (latest) => {
        if (latest.svnAction?.actionId !== action.actionId) return null
        const memory = latest.worktreeLifecycle?.conflictMemory ?? latest.worktree?.conflictMemory
        const settled = resolved.value.action.conflictSet?.entries.filter((entry) => entry.path === request.path && entry.state === 'settled') ?? []
        const paths = memory?.paths.filter((entry) => !settled.some((done) => SvnConflictIdentity.same(done, entry)))
        return { ...latest, svnAction: SvnActionStages.passedOf(latest.svnAction, nextAction, this.now()),
          ...resolved.value.state === 'settled' && latest.worktreeLifecycle && memory ? {
            worktreeLifecycle: { ...latest.worktreeLifecycle, conflictMemory: paths!.length > 0 ? { ...memory, paths: paths! } : undefined },
            ...latest.worktree === undefined ? {} : { worktree: { ...latest.worktree, conflictMemory: undefined } },
          } : {} }
      })) return OperationOutcomes.latched()
      if (pending) await this.updates.retry(sessionId)
      if (autoResume) resume = true
      this.changed()
      // The last settlement ends the merger's stage: its run is stopped after this answer went out,
      // and its verdict takes the Finish on.
      const merger = SvnActionStages.agentRunOf(action)
      if (action.stage === 'merging' && merger !== null && resolved.value.left === 0)
        this.detach(this.stopRun(merger), `The merger ${merger} of session ${sessionId}`)
      return { ok: true, value: { sessionId, path: request.path, kind: resolved.value.kind, state: resolved.value.state, left: resolved.value.left } }
    })
    if (resume) this.due(sessionId)
    return answer
  }

private async noteJournal(sessionId: string, actionId: string, path: string, journal: SvnConflictJournal, kind: SvnConflictKind): Promise<void> {
    await this.updateRecord(sessionId, (latest) => {
      const now = latest.svnAction
      const set = now?.conflictSet
      if (now?.actionId !== actionId || set === undefined) return null
      return { ...latest, svnAction: { ...now, conflictSet: { ...set, entries: set.entries.map((entry) => SvnConflictIdentity.same(entry, { path, kind }) ? { ...entry, journal } : entry) } } }
    })
  }

private async underDrive<T>(sessionId: string, work: () => Promise<T>): Promise<T> {
    for (let running = this.localExecuting.get(sessionId) ?? this.driving.get(sessionId); running !== undefined;
      running = this.localExecuting.get(sessionId) ?? this.driving.get(sessionId)) await running
    const root = this.records.get(sessionId)?.svnAction?.root
    const result = root === undefined ? work() : this.lease.within(root, 'update', work)
    const held = result.then(() => undefined, () => undefined)
    this.driving.set(sessionId, held)
    try {
      return await result
    } finally {
      if (this.driving.get(sessionId) === held) this.driving.delete(sessionId)
      if (this.steps.clear(sessionId)) this.changed()
    }
  }

due(sessionId: string): void {
    this.detach(this.drive(sessionId), `The SVN action of session ${sessionId}`)
  }

held(): ReadonlySet<string> {
    return new Set([...this.driving.keys(), ...this.localExecuting.keys()])
  }

drive(sessionId: string): Promise<void> {
    if (this.localExecuting.has(sessionId)) return Promise.resolve()
    const running = this.driving.get(sessionId)
    if (running !== undefined) return running
    const root = this.records.get(sessionId)?.svnAction?.root
    if (root === undefined) return Promise.resolve()
    const work = this.serializedRoot(root, () => this.driveSteps(sessionId)).catch((error: unknown) => this.leaseRefused(sessionId, error)).finally(() => {
      this.driving.delete(sessionId)
      // A step never outlives its drive.
      if (this.steps.clear(sessionId)) this.changed()
    })
    this.driving.set(sessionId, work)
    return work
  }

  /**
   * A drive the root lease refused ran no step, so the UPDATE would keep drawing a running step with
   * no button; it waits as `locked` with the refusal, and the next press tries again.
   */
  private async leaseRefused(sessionId: string, error: unknown): Promise<void> {
    if (!(error instanceof WorktreeLeaseHeld)) throw error
    const parent = this.records.get(sessionId)
    const action = parent?.svnAction
    if (!parent || action?.kind !== 'update-main' || action.needs !== undefined || action.stage === 'main-update') return
    await this.needs(parent, action, 'locked', `${action.root} could not be taken for this UPDATE: ${error.message} Press UPDATE again once it is free.`)
  }

private async driveSteps(sessionId: string): Promise<void> {
    const initial = this.records.get(sessionId)
    const initialAction = initial?.svnAction
    if (initial === null || initialAction?.kind !== 'update-main' || initialAction.needs !== undefined || initialAction.stage === 'main-update') return
    const key = PathCompare.comparable(initialAction.root)
    this.rootOwners.set(key, { sessionId, title: initial.title || sessionId })
    try {
      if (initialAction.queuedBehind !== undefined) {
        const promoted: SessionRecordSvnAction = {
          ...initialAction,
          queuedBehind: undefined,
          retryAt: this.now(),
          stageAt: this.now(),
        }
        if (!await this.write(initial, promoted)) return
        try { await this.commands.accept(promoted.root) }
        catch (error) {
          await this.needs(this.records.get(sessionId)!, promoted, 'svn-failed', MainCopyUpdate.failureReasonOf(promoted.root, { detail: ErrorText.of(error) }))
          return
        }
      }
      const afterPromote = this.records.get(sessionId)
      if (afterPromote !== null) for (const entry of WorktreeRecovery.pending(afterPromote).filter((row) => row.endedAt === undefined))
        if (!await this.recoverStepCurrent(sessionId, entry)) return
      for (let step = 0; step < MainCopyUpdate.stepsPerDriveConst; step += 1) {
        const parent = this.records.get(sessionId)
        const action = parent?.svnAction
        if (!parent || action?.kind !== 'update-main' || action.needs !== undefined || action.stage === 'main-update') return
        let moved: boolean
        try {
          moved = await this.step(parent, action)
        } catch (error) {
          await this.failed(sessionId, action, error)
          return
        }
        if (!moved) return
      }
    } finally {
      if (this.rootOwners.get(key)?.sessionId === sessionId) this.rootOwners.delete(key)
    }
  }

private async updated(parent: SessionRecord, action: SessionRecordSvnAction, verdict: SvnActionVerdict): Promise<void> {
    const mainCopy = true
    const again = 'press Update again'
    const checkAgain = 'press Update again'
    if (verdict.kind === 'failed') {
      const output = action.runId === undefined ? verdict.reason : (await this.logs.read(parent.sessionId, action.runId, 1024 * 1024))?.text ?? verdict.reason
      const failureClass = SvnFailures.classify(output, verdict.exitCode ?? null)
      if (failureClass === 'auth' || failureClass === 'forbidden') {
        const failure = MainCopyUpdate.failureOf(output, 'update', parent, failureClass)
        return this.needs(parent, action, 'svn-failed', output, failure)
      }
      const heldFile = MainCopyUpdate.heldFilePathOf(action.root, output)
      if (heldFile !== null) {
        const fileLabel = PathCompare.isInside(action.root, heldFile) ? relative(action.root, heldFile).replace(/\\/g, '/') || heldFile : heldFile
        const lookup = await new WorktreeFileHolders().below(heldFile)
        const holders = lookup.kind === 'found'
          ? WorktreeFileHolders.holdersOf(lookup.files[0]?.holders ?? lookup.processes)
          : ''
        const reason = holders !== ''
          ? `${holders} holds ${fileLabel} in the main copy; close it, then ${again}`
          : `${fileLabel} in the main copy is held open by another program; close it, then ${again}`
        return this.needs(parent, action, 'locked', reason)
      }
      this.steps.at(parent.sessionId, { kind: 'read', read: 'lock' })
      const liveBusy = SvnFailures.isLiveContention(output)
      const locked = liveBusy || await this.svn.locked(action.root)
      const delays = SvnWorktreeManager.lockRetryDelaysConst
      const lock = action.rounds.lock
      if (locked && lock < delays.length && parent.worktreeLifecycle?.stoppedFailure === undefined) {
        await this.write(parent, { ...action, verdict: undefined, rounds: { ...action.rounds, lock: lock + 1 }, retryAt: this.now() + delays[lock] })
        return
      }
      if (locked && mainCopy)
        return this.needs(parent, action, 'locked', liveBusy
          ? `${action.root} is busy because another SVN operation is using this shared working copy; wait for it to finish, then ${again}`
          : MainCopyUpdate.lockedReasonOf(parent, action))
      if (locked && lock === delays.length)
        return this.launch(parent, { ...action, stage: 'cleaning', rounds: { ...action.rounds, lock: lock + 1 } })
      if (locked)
        return this.needs(parent, action, 'locked', `${action.root} is still locked after svn cleanup; close what works in it, then ${again}`)
    }
    this.steps.at(parent.sessionId, { kind: 'read', read: 'conflicts' })
    const read = await this.conflicts.read(action)
    if (!read.ok) return this.needs(parent, action, 'svn-failed', `svn cannot report the conflicts of ${action.root}: ${read.detail}`)
    let set = read.value
    if (verdict.kind === 'failed' && !SvnConflictFlow.open(set)) {
      const output = action.runId === undefined ? verdict.reason : (await this.logs.read(parent.sessionId, action.runId, 1024 * 1024))?.text ?? verdict.reason
      const failure = MainCopyUpdate.failureOf(output, 'update', parent)
      return this.needs(parent, action, 'svn-failed',
        failure.class === 'network' ? output : `svn update of ${action.root} failed (${verdict.reason}); its log is under Scripts`,
        failure)
    }
    let next = MainCopyUpdate.withSet(action, set)
    // The lossless rules first: a text conflict that is one only by line ends, or that merges cleanly
    // once they are ignored, never reaches the resolver or the person (Finish 072).
    if (next.conflictSet?.entries.some((entry) => entry.state === 'rule')) {
      while (next.conflictSet?.entries.some((entry) => entry.state === 'rule')) {
        this.steps.at(parent.sessionId, { kind: 'read', read: 'conflicts' })
        const fixed = await this.conflicts.fix(next, () => {}, async () => {})
        next = fixed.action
        if (fixed.kind === 'needs') return this.needs(parent, next, fixed.need, fixed.reason)
        if (fixed.kind !== 'applied') break
      }
      const reread = await this.conflicts.read(next)
      if (!reread.ok) return this.needs(parent, next, 'svn-failed', `svn cannot report the conflicts of ${action.root}: ${reread.detail}`)
      set = reread.value
      next = MainCopyUpdate.withSet(next, set)
    }
    const status = await this.svn.status(action.root)
    if (!status.ok) return this.needs(parent, next, 'svn-failed', `svn cannot report the state of ${action.root}: ${status.detail}`)
    const older = MainCopyUpdate.olderOf(next, status.value)
    const named = older.length === 0 ? '' : `; ${SvnConflictWords.olderOf(older)}`
    if (SvnConflictFlow.open(set) && !SvnConflictFlow.forAgent(set))
      return this.needs(parent, next, 'conflict', `${SvnConflictWords.reasonOf(set, checkAgain)}${named}`)
    if (SvnConflictFlow.open(set) && next.resolverSpent === true)
      return this.needs(parent, next, 'conflict', `${SvnConflictWords.agentReasonOf(SvnConflictFlow.toPerson(set))}${named}`)
    if (SvnConflictFlow.open(set)) return this.launchResolver(parent, next, status.value)
    return this.advance(parent, { ...next, stage: 'recording' })
  }

  /**
   * The wait on a lock in a main copy names the root its svn update ran in. A lock that Jamat's own
   * update left when the client stopped says so, and the person still runs svn cleanup: another
   * svn client may hold that lock by now (UA1-J09-7).
   */
  private static lockedReasonOf(record: SessionRecord, action: SessionRecordSvnAction): string {
    const journal = record.worktreeLifecycle?.journal ?? []
    const cwd = journal.find((entry) => entry.runId === action.runId)?.cwd ?? action.root
    const interrupted = journal.some((entry) => entry.kind === 'update' && entry.stepId.startsWith(`${action.actionId}-`) && entry.cwd !== undefined
      && PathCompare.comparable(entry.cwd) === PathCompare.comparable(cwd) && WorktreeRecovery.interrupted(record, entry.runId))
    const again = 'press Update again'
    if (!interrupted) return `${cwd} is locked by another svn client; let it finish, or run svn cleanup there yourself, then ${again}`
    const own = relative(action.root, cwd).replace(/\\/g, '/') || '.'
    return `${own} in ${action.root} is still locked by Jamat's own svn update, which was interrupted when the client stopped. `
      + `Jamat never runs svn cleanup in a main copy: if no other svn client works there, run svn cleanup in ${cwd} yourself, then ${again}`
  }

  /**
   * The paths in the conflict sets of the other UPDATEs of this main copy. A waiting UPDATE keeps the
   * set it left, and the next UPDATE takes those paths into its own set, so they go on from press to
   * press until settled and never count as conflicts from before.
   */
  private static leftOpenOf(records: readonly SessionRecord[], action: SessionRecordSvnAction): Set<string> {
    return new Set(records.flatMap((record) => {
      const other = record.svnAction
      return other?.kind === 'update-main' && other.actionId !== action.actionId
        && PathCompare.comparable(other.root) === PathCompare.comparable(action.root)
        ? other.conflictSet?.entries.map((entry) => entry.path) ?? [] : []
    }))
  }

  /** The conflicts svn marked before this UPDATE and still marks; its set and its resolver leave them out. */
  private static olderOf(action: SessionRecordSvnAction, status: SvnWorktreeStatus): string[] {
    const before = action.updateProtection?.before ?? []
    return [...status.textConflicts, ...status.otherConflicts].filter((path) => before.includes(path))
  }

private static withSet(action: SessionRecordSvnAction, set: SvnActionConflictSet): SessionRecordSvnAction {
    if (SvnConflictFlow.open(set)) return { ...action, conflictSet: set }
    const next = { ...action }
    delete next.conflictSet
    return next
  }

private async launchResolver(parent: SessionRecord, action: SessionRecordSvnAction, status: SvnWorktreeStatus): Promise<void> {
    const paths = status.textConflicts.filter((path) => !(action.updateProtection?.before ?? []).includes(path))
    const unsafe = paths.filter((path) => !SvnWorktreeEvidence.takesArgument(path))
    if (unsafe.length > 0)
      return this.needs(parent, action, 'conflict',
        `${MainCopyUpdate.listed('svn cannot take the names of these conflicted files', unsafe)}; resolve them in an SVN client, then ${'press Update again'}`)
    const text = SvnResolverLauncher.briefOf({ kind: action.kind, title: parent.title, root: action.root, paths })
    const brief = await this.resolver.briefs.writeBrief(parent.sessionId, action.actionId, text)
    if (!brief.ok)
      return this.needs(parent, action, 'conflict',
        `${MainCopyUpdate.listed('conflicts after the update', paths)}; the brief for a resolver could not be written (${brief.detail})`)
    // Every driver is asked (D15, V12): a machine without Claude still resolves on Codex.
    const choice = await this.taskChoice()
    const draft = SvnResolverLauncher.draftOf({ parentId: parent.sessionId, root: action.root, paths, brief: text,
      briefFile: this.resolver.briefs.briefPathOf(parent.sessionId, action.actionId) })
    const proposal = await WorktreeAgentTasks.propose(parent, draft, choice, 'fallback')
    if (!proposal.ok)
      return this.needs(parent, action, 'conflict',
        `${MainCopyUpdate.listed('conflicts after the update', paths)}; nobody can resolve them here (${proposal.reasons.join('; ')})`)
    const runId = this.newId()
    const startedAt = this.now()
    const pointed: SessionRecordSvnAction = {
      ...action,
      stage: 'resolving',
      runId,
      conflicts: { paths: [...paths], before: [...status.changed], at: startedAt },
      limit: { role: 'resolver', runId, startedAt },
      resolverSpent: true,
      verdict: undefined,
      retryAt: undefined,
    }
    if (!await this.write(parent, pointed)) return
    // The resolver's row speaks from here, and its start takes a while.
    if (this.steps.clear(parent.sessionId)) this.changed()
    const created = await this.startRun({ ...draft, ...proposal.value }, runId)
    if (created.ok) return
    // A refused start stores no task, so nothing will run under the pointer: the person settles the files.
    const latest = this.records.get(parent.sessionId)
    const now = latest?.svnAction
    if (!latest || now?.actionId !== action.actionId || now.runId !== runId || now.verdict !== undefined) return
    return this.needs(latest, now, 'resolver-failed',
      `the conflict resolver could not start (${created.detail}); ${MainCopyUpdate.settleByHandConst}, then ${'press Update again'}`)
  }

private async verifying(parent: SessionRecord, action: SessionRecordSvnAction): Promise<void> {
    const conflicts = action.conflicts
    if (conflicts === undefined) throw new Error(`The SVN ${action.kind} of session ${parent.sessionId} verifies a resolver it holds no conflicts of`)
    const again = 'press Update again'
    this.steps.at(parent.sessionId, { kind: 'read', read: 'markers', count: conflicts.paths.length })
    const marked = await this.resolver.withMarkers(action.root, conflicts.paths)
    // svn still marks these files after a hand edit; an option of the conflict list settles them.
    if (marked.length > 0)
      return this.needs(parent, action, 'resolver-failed',
        `${MainCopyUpdate.listed('the resolver left conflicts in', marked)}; ${MainCopyUpdate.settleByHandConst}, then ${again}`)
    const detectedKeptMine = await MainCopyUpdate.detectKeptMine(action.root, conflicts.paths, action.updateProtection?.saved ?? [])
    this.steps.at(parent.sessionId, { kind: 'read', read: 'resolve', count: conflicts.paths.length })
    const resolved = await this.svn.resolveWorking(action.root, conflicts.paths)
    if (!resolved.ok)
      return resolved.code === 'refused'
        ? this.needs(parent, action, 'conflict', `${resolved.detail}; resolve them in an SVN client, then ${again}`)
        : this.needs(parent, action, 'svn-failed', `svn resolve in ${action.root} failed: ${resolved.detail}`)
    this.steps.at(parent.sessionId, { kind: 'read', read: 'conflicts' })
    const left = await this.svn.status(action.root)
    if (!left.ok) return this.needs(parent, action, 'svn-failed', `svn cannot report the state of ${action.root}: ${left.detail}`)
    const older = MainCopyUpdate.olderOf(action, left.value)
    const still = [...left.value.textConflicts, ...left.value.otherConflicts].filter((path) => !older.includes(path))
    if (still.length > 0)
      return this.needs(parent, action, 'conflict', MainCopyUpdate.listed('conflicts are still marked after the resolver', still))
    const mergedKeptMine = [...new Set([...action.keptMine ?? [], ...detectedKeptMine])]
    const settled = action.conflictSet === undefined ? action : { ...action, conflictSet: SvnConflictFlow.settledBy(action.conflictSet, 'agent') }
    return this.launch(parent, { ...settled, ...mergedKeptMine.length === 0 ? {} : { keptMine: mergedKeptMine }, stage: 'diffing' })
  }

  /** A record holding a task's id is its hand-off terminal (D13, D16): the person steers it, so no time limit applies. */
  private handedOff(runId: string): boolean {
    return this.records.get(runId) !== null && this.taskRunOf(runId) !== null
  }

  /** Extends the active UPDATE resolver limit by one period on the person's `Keep waiting` press (D20). */
  async keepWaiting(sessionId: string): Promise<SessionsOpResult<{ actionId: string }>> {
    const parent = this.records.get(sessionId)
    if (!parent) return OperationOutcomes.notFound(sessionId)
    if (this.records.latched) return OperationOutcomes.latched()
    const action = parent.svnAction
    if (action?.kind !== 'update-main' || action.stage !== 'resolving' || action.needs !== undefined)
      return { ok: false, code: 'review-stale', detail: 'No UPDATE resolver limit is active' }
    const limit = SvnResolverTiming.limitOf(action)
    if (limit === null)
      return { ok: false, code: 'review-stale', detail: 'No UPDATE resolver limit is active' }
    const nextLimit = WorktreeStepLimits.kept(limit, this.now())
    if (!await this.write(parent, { ...action, limit: nextLimit })) return OperationOutcomes.latched()
    return { ok: true, value: { actionId: action.actionId } }
  }

  private async resolverOverdue(parent: SessionRecord, action: SessionRecordSvnAction): Promise<void> {
    if (action.runId !== undefined && this.handedOff(action.runId)) return
    await this.write(parent, SvnResolverTiming.markReached(action, this.now()))
  }

private async recordUpdate(parent: SessionRecord, action: SessionRecordSvnAction): Promise<void> {
    if (this.updates.pending(parent.sessionId)) {
      await this.advance(parent, { ...action, stage: 'updating', runId: undefined, verdict: undefined, retryAt: this.now() })
      return
    }
    const revision = await this.svn.revisionOf(action.root)
    if (!revision.ok) return this.needs(parent, action, 'svn-failed', MainCopyUpdate.failureReasonOf(action.root, revision))
    const by = action.requestedBy === 'window' ? 'person' : 'agent'
    // The revision each root of the main copy was updated to, the external mounts among them: a result
    // that published only to an external holds that mount's revision, not the root's (UA1-J13-7).
    const update = this.records.get(parent.sessionId)?.worktreeLifecycle?.update
    const recordedRevision = update?.completed === true && update.actionId === action.actionId
      ? Math.max(revision.value, update.revision) : revision.value
    const repositories = update?.completed === true && update.actionId === action.actionId
      ? update.units.map((unit) => ({ repository: unit.target.repository, revision: unit.target.revision })) : []
    const landed = LandedRows.landingOf(this.records.get(parent.sessionId) ?? parent)?.landed ?? []
    const depNotice = SetupInputs.installNoticeOf(landed.flatMap((entry) => entry.paths ?? []))
    const backup = action.updateProtection !== undefined && action.updateProtection.saved.length > 0
      ? await MainCopyUpdate.captureBackup(action.actionId, action.root, action.updateProtection.saved, this.results.savedDirectoryOf(action.actionId))
      : undefined
    const keptMine = (action.keptMine?.length ?? 0) > 0 ? [...action.keptMine!] : undefined
    const extraLines = [
      ...[LandedRows.savedOf(action.updateProtection)].flatMap((saved) => saved === null ? [] : [`${WorktreeResultsStore.updateLinePrefixConst}${saved}`]),
      ...backup === undefined ? [] : [`${WorktreeResultsStore.updateLinePrefixConst}The saved backup stays until you remove this result.`],
      ...keptMine === undefined ? [] : [`${WorktreeResultsStore.updateLinePrefixConst}your version of ${keptMine.join(', ')} kept in the main copy`],
      ...depNotice === null ? [] : [`${WorktreeResultsStore.updateLinePrefixConst}${depNotice}`],
    ]
    const gained = await this.results.mainUpdated(action.root, { revision: recordedRevision, by, at: this.now(),
      ...repositories.length === 0 ? {} : { repositories } }, async (revisions) => {
      const proof = await this.svn.landingProof(action.root, revisions, keptMine === undefined ? undefined : { keptMine })
      return proof.ok ? proof.value : { holds: false, reason: proof.detail }
    }, { parentId: parent.sessionId, runs: MainCopyUpdate.runsOf(this.records.get(parent.sessionId) ?? parent, action),
      lines: extraLines, ...backup === undefined ? {} : { backup }, ...keptMine === undefined ? {} : { keptMine } })
    const written = await this.updateRecord(parent.sessionId, (latest) => {
      if (latest.svnAction?.actionId !== action.actionId) return null
      const next: SessionRecord = { ...latest }
      delete next.svnAction
      if (next.retiredWorktree !== undefined && keptMine !== undefined)
        next.retiredWorktree = { ...next.retiredWorktree, keptMine: [...new Set([...next.retiredWorktree.keptMine ?? [], ...keptMine])] }
      if (next.worktreeOutcome !== undefined && (depNotice !== null || backup !== undefined || keptMine !== undefined))
        next.worktreeOutcome = {
          ...next.worktreeOutcome,
          ...depNotice === null ? {} : { lines: [...next.worktreeOutcome.lines, depNotice] },
          ...backup === undefined ? {} : { backup },
          ...keptMine === undefined ? {} : { keptMine },
        }
      if (next.retiredWorktree !== undefined && (next.retiredWorktree.landed?.length ?? 0) === 0)
        next.completed = true
      return next
    })
    if (!written) return
    const changedPaths = this.changedPathsOf(parent.sessionId, action)
    this.enqueueLiveMainCopyNotices(parent.sessionId, action, recordedRevision, changedPaths)
    this.changed()
    // A Finish whose removal Windows refused has landed as well; its UPDATE runs before the worktree goes (J8).
    if (parent.retiredWorktree !== undefined || parent.worktreeLifecycle?.wait?.kind === 'removal-blocked')
      this.mainCopyUpdated({ sessionId: parent.sessionId, title: parent.title, mainCopy: action.root,
        revision: recordedRevision, by, log: (gained.find((result) => result.sessionId === parent.sessionId) ?? gained[0])?.logs[0]?.path ?? null })
    this.landedDue(action.root)
    if (parent.retiredWorktree !== undefined && (parent.retiredWorktree.landed?.length ?? 0) === 0)
      this.ended(parent.sessionId)
  }

  /**
   * The SVN runs of this UPDATE: those journaled since it left a landed row's offer, else since it
   * started. The runs of the Finish before the offer belong to its result already.
   */
  private static runsOf(record: SessionRecord, action: SessionRecordSvnAction): { runId: string; title: string }[] {
    const since = action.passes?.filter((pass) => pass.stage === 'main-update').at(-1)?.endedAt ?? action.startedAt
    return (record.worktreeLifecycle?.journal ?? []).filter((entry) => entry.startedAt >= since).map((entry) => ({ runId: entry.runId,
      title: `Update main copy: ${record.scriptRuns?.find((run) => run.runId === entry.runId)?.title ?? `svn ${entry.kind}`}` }))
  }

private async advance(parent: SessionRecord, action: SessionRecordSvnAction): Promise<void> {
    await this.write(parent, { ...action, verdict: undefined })
  }

private updateRecord(sessionId: string, compose: (latest: SessionRecord) => SessionRecord | null): Promise<boolean> {
    return this.records.update(sessionId, (latest) => {
      const next = compose(latest)
      if (next === null) return null
      const shadow = WorktreeLifecycleMigration.shadow(next, latest)
      const cleaned = next.svnAction !== undefined && next.svnAction.actionId !== latest.svnAction?.actionId && shadow.worktreeLifecycle !== undefined
        ? { ...shadow, worktreeLifecycle: { ...shadow.worktreeLifecycle, stoppedFailure: undefined } } : shadow
      return WaitHelperLink.relinkUpdateAction(latest, cleaned, (id) => WaitHelperLink.isLive(this.records, id))
    })
  }

private async write(parent: SessionRecord, action: SessionRecordSvnAction): Promise<boolean> {
    const written = await this.updateRecord(parent.sessionId, (latest) => latest.svnAction?.actionId === action.actionId
      ? { ...latest, svnAction: SvnActionStages.passedOf(latest.svnAction, action, this.now()) }
      : null)
    if (written) this.changed()
    return written
  }

private static movedOf(previous: SessionRecordSvnAction | undefined, next: SessionRecordSvnAction, now: number): SessionRecordSvnAction {
    return previous?.actionId === next.actionId ? SvnActionStages.passedOf(previous, next, now) : { ...next, stageAt: now }
  }

private static listed(what: string, paths: readonly string[]): string {
    const shown = paths.slice(0, MainCopyUpdate.listedPathsConst)
    const more = paths.length > shown.length ? ` and ${paths.length - shown.length} more` : ''
    return `${what}: ${shown.join(', ')}${more}`
  }

  static running(record: SessionRecord): boolean { return SvnActionStages.running(record) }

  private async step(parent: SessionRecord, action: SessionRecordSvnAction): Promise<boolean> {
    if (action.verdict !== undefined) { await this.judge(parent, action, action.verdict); return true }
    switch (action.stage) {
      case 'main-update': return false
      case 'verifying': await this.verifying(parent, action); return true
      case 'recording': await this.recordUpdate(parent, action); return this.updates.pending(parent.sessionId)
      case 'updating': case 'cleaning': case 'resolving': case 'diffing':
        if (SvnResolverLauncher.overdue(action, this.now())) { await this.resolverOverdue(parent, action); return false }
        if (!SvnActionStages.launchLost(action) && (action.retryAt === undefined || this.now() < action.retryAt)) return false
        // A launch the client lost begins again now; its step showed the stopped client's start (I41, Mirabia 118).
        await this.launch(parent, { ...action, retryAt: undefined, ...SvnActionStages.launchLost(action) ? { stageAt: this.now() } : {} }); return true
      case 'changes': case 'reviewing': case 'stopping': case 'evidence': case 'fixing': case 'removing': case 'committing': case 'checks': case 'merging':
        throw new Error('Finish stages belong to FinishDriver')
      default: throw new Error('Unknown UPDATE stage')
    }
  }

  private async judge(parent: SessionRecord, action: SessionRecordSvnAction, verdict: SvnActionVerdict): Promise<void> {
    switch (action.stage) {
      case 'updating': return this.updated(parent, action, verdict)
      case 'cleaning':
        if (verdict.kind === 'failed') return this.needs(parent, action, 'locked', verdict.reason)
        return this.launch(parent, { ...action, stage: 'updating' })
      case 'resolving': {
        if (verdict.kind === 'failed') {
          const runId = action.runId
          const runRecord = runId === undefined ? null : this.records.get(runId)
          const task = runId === undefined || runRecord !== null ? null : this.taskRunOf(runId)
          if ((task !== null && !task.confirmed) || runRecord?.exitReason === 'spawn-failed')
            return this.needs(parent, action, 'resolver-failed',
              `the conflict resolver never ran (${verdict.reason}); ${MainCopyUpdate.settleByHandConst}, then press Update again`)
        }
        return this.advance(parent, { ...action, stage: 'verifying', limit: undefined })
      }
      case 'diffing': return this.advance(parent, { ...action, stage: 'recording' })
      default: throw new Error('The UPDATE stage waits on no run')
    }
  }

  private async failed(sessionId: string, action: SessionRecordSvnAction, error: unknown): Promise<void> {
    const parent = this.records.get(sessionId)
    if (parent !== null) {
      if (error instanceof BackupRefused) {
        await this.needs(parent, { ...action, backupRefusal: error.refusal }, 'svn-failed', error.message)
        return
      }
      const detail = ErrorText.of(error)
      const failure = MainCopyUpdate.failureOf(detail, 'update', parent)
      await this.needs(parent, action, 'svn-failed', MainCopyUpdate.failureReasonOf(action.root, { detail }),
        failure.class === 'other' ? undefined : failure)
    }
  }

  static heldFilePathOf(root: string, output: string): string | null {
    if (!/E720032|E720005|being used by another process|sharing violation/i.test(output)) return null
    const moved = /Can't (?:move '[^']*' to|open file|remove file) '([^']+)'/i.exec(output)
    if (moved?.[1]) return resolve(root, moved[1])
    const item = /file-install\s+([^\s)]+)/i.exec(output)
    if (item?.[1]) return resolve(root, item[1])
    return null
  }

  private static failureReasonOf(root: string, failure: { code?: string; detail: string }): string {
    if (!existsSync(root))
      return `Main copy missing at ${root}. Restore it or end this session; the worktree result is preserved.`
    if (failure.code === 'not-a-working-copy' || /E155007|is not a working copy/i.test(failure.detail))
      return `${root} is not an SVN working copy.`
    return failure.detail
  }

  private static failureOf(
    output: string,
    operation: SvnStepKind,
    parent: SessionRecord,
    failureClass?: SvnFailureClass,
  ): WorktreeWaitFailure {
    const updateUrl = parent.worktreeLifecycle?.update?.units[parent.worktreeLifecycle.update.cursor]?.target.url
      ?? parent.worktreeLifecycle?.update?.units[0]?.target.url
    const fallbackUrl = updateUrl ?? parent.worktree?.branch ?? parent.retiredWorktree?.landed?.[0]?.repository
    return FinishState.failureOf(output, operation, { url: fallbackUrl, failureClass })
  }

  private async needs(
    parent: SessionRecord,
    action: SessionRecordSvnAction,
    kind: SvnActionNeed,
    reason: string,
    failure?: WorktreeWaitFailure,
  ): Promise<void> {
    this.steps.clear(parent.sessionId)
    await this.write(parent, { ...action, conflictSet: action.conflictSet === undefined ? undefined : SvnConflictFlow.toPerson(action.conflictSet),
      limit: undefined, verdict: undefined, retryAt: undefined, needs: { kind, reason, at: this.now(), ...failure === undefined ? {} : { failure } } })
    this.report('Session ' + parent.sessionId + ': UPDATE waits (' + kind + '): ' + reason)
  }

  private async launch(parent: SessionRecord, action: SessionRecordSvnAction): Promise<void> {
    const kind = action.stage === 'updating' ? 'update' : action.stage === 'cleaning' ? 'cleanup' : action.stage === 'diffing' ? 'diff' : null
    if (kind === null) throw new Error('Unsupported UPDATE command')
    let landedPaths: SvnLandingPath[] = []
    let beforeHashes: Map<string, string> | null = null
    if (kind === 'update') {
      landedPaths = await this.readLandedPaths(parent, action)
      if (action.updateProtection === undefined) {
        const protectedResult = await this.protect(parent, action, landedPaths)
        action = protectedResult.action
        beforeHashes = protectedResult.hashes
      } else {
        beforeHashes = await MainCopyUpdate.hashLandedPaths(landedPaths)
      }
      if (this.afterProtect !== undefined)
        await this.afterProtect({ sessionId: parent.sessionId, actionId: action.actionId, root: action.root, landedPaths })
      // Overlap recheck right before `svn update` (D21, WS-UPD-03): save any late main-copy edit written after `protect`.
      action = await this.recheckLateOverlaps(parent, action, landedPaths, beforeHashes)
    }
    const base = await this.svn.revisionOf(action.root)
    if (!base.ok) {
      const failure = MainCopyUpdate.failureOf(base.detail, kind, parent)
      return this.needs(parent, action, 'svn-failed', MainCopyUpdate.failureReasonOf(action.root, base),
        failure.class === 'other' ? undefined : failure)
    }
    const target = kind === 'update' ? await this.svn.headRevisionOf(action.root) : null
    if (target !== null && !target.ok) {
      const failure = MainCopyUpdate.failureOf(target.detail, 'update', parent)
      return this.needs(parent, action, 'svn-failed', MainCopyUpdate.failureReasonOf(action.root, target), failure)
    }
    const hasExternalLanded = kind === 'update' && landedPaths.some((entry) =>
      entry.root !== null && PathCompare.comparable(entry.root) !== PathCompare.comparable(action.root))
    const pinnedExternals = hasExternalLanded && this.svn.pinnedExternalRevisions !== undefined
      ? await this.svn.pinnedExternalRevisions(action.root)
      : undefined
    const builtScope = kind === 'update' ? MainCopyUpdate.scopeOf(landedPaths, pinnedExternals) : { scope: undefined, fallback: false }
    const next: SessionRecordSvnAction = {
      ...action,
      baseRevision: base.value,
      runId: undefined,
      verdict: undefined,
      retryAt: undefined,
      needs: undefined,
      updateScopeFallback: builtScope.fallback ? true : undefined,
      updateLandedCount: builtScope.scope === undefined ? undefined : builtScope.scope.paths.length,
    }
    const args = kind === 'update' ? ['update', '-r', String(target!.value), '--accept', 'postpone', '--', '.']
      : kind === 'cleanup' ? ['cleanup', '--', '.'] : ['diff', '--old', '.@BASE', '--new', '.', '--', ...(action.conflicts?.paths ?? []).slice(0, MainCopyUpdate.diffPathsConst)]
    if (!await this.write(parent, next)) return
    if (kind === 'update') {
      try {
        const result = await this.updates.run(parent.sessionId, next.actionId, next.root, target!.value, next.updateProtection?.before, builtScope.scope)
        const mergedChanged = [...new Set([...next.updateChangedPaths ?? [], ...result.updatedPaths])]
        await this.write(parent, {
          ...next,
          runId: result.runId,
          ...mergedChanged.length === 0 ? {} : { updateChangedPaths: mergedChanged },
          verdict: { kind: 'succeeded', exitCode: 0 },
        })
      } catch (error) {
        if (!(error instanceof WorktreeUpdateFailure)) throw error
        await this.write(parent, { ...next, runId: error.result.runId,
          verdict: { kind: 'failed', exitCode: error.result.exitCode, reason: error.message } })
      }
      return
    }
    const result = await this.runner.run(parent.sessionId, kind, next.root, args, { stepId: next.actionId + '-' + kind,
      attempt: next.rounds.lock + 1, baseRevision: next.baseRevision, ...target?.ok ? { targetRevision: target.value } : {} })
    await this.write(parent, { ...next, runId: result.runId,
      verdict: result.ok ? { kind: 'succeeded', exitCode: result.exitCode } : { kind: 'failed', exitCode: result.exitCode, reason: result.output } })
  }

  private async readLandedPaths(parent: SessionRecord, action: SessionRecordSvnAction): Promise<SvnLandingPath[]> {
    const ownLanding = LandedRows.landingOf(parent)
    const landed = ownLanding !== null && PathCompare.comparable(ownLanding.mainCopy) === PathCompare.comparable(action.root) && ownLanding.landed.length > 0
      ? ownLanding.landed
      : this.records.list().flatMap((record) => {
        const landing = LandedRows.landingOf(record)
        return landing !== null && PathCompare.comparable(landing.mainCopy) === PathCompare.comparable(action.root) ? landing.landed : []
      })
    if (landed.length === 0) return []
    const paths = await this.svn.landingPaths(action.root, landed)
    if (!paths.ok) throw new Error(paths.detail)
    return paths.value
  }

  private static scopeOf(landedPaths: readonly SvnLandingPath[], pinnedExternals?: ReadonlyMap<string, number>): { scope?: WorktreeUpdateScope; fallback: boolean } {
    if (landedPaths.length === 0) return { scope: undefined, fallback: false }
    if (landedPaths.some((entry) => entry.root === null || entry.copyFrom?.path === null))
      return { scope: undefined, fallback: true }
    const paths = landedPaths.map((entry) => {
      const pinned = pinnedExternals?.get(PathCompare.comparable(entry.root!))
      return {
        path: entry.path,
        revision: pinned !== undefined && pinned < entry.revision ? pinned : entry.revision,
        root: entry.root!,
        action: entry.action,
        ...entry.copyFrom?.path == null ? {} : { pair: entry.copyFrom.path },
        ...entry.action === 'A' || entry.action === 'R' ? { add: true } : {},
      }
    })
    return { scope: { paths }, fallback: false }
  }

  private async protect(parent: SessionRecord, action: SessionRecordSvnAction, preloadedPaths?: readonly SvnLandingPath[])
    : Promise<{ action: SessionRecordSvnAction; hashes: Map<string, string> }> {
    const before = await this.svn.status(action.root)
    if (!before.ok) throw new Error(MainCopyUpdate.failureReasonOf(action.root, before))
    const landedPaths = preloadedPaths ?? await this.readLandedPaths(parent, action)
    const roots = [...new Set(landedPaths.flatMap((path) => path.root === null ? [] : [path.root]))]
    const overlaps: string[] = []
    const saved: string[] = []
    for (const root of roots) {
      const changed = await this.svn.changes(root)
      if (!changed.ok) throw new Error(changed.detail)
      const own = landedPaths.filter((path) => path.root === root)
      const local = changed.value.filter((row) => own.some((path) => PathCompare.isInside(resolve(root, path.path), resolve(root, row.path))
        || PathCompare.isInside(resolve(root, row.path), resolve(root, path.path)))).map((row) => row.path)
      if (local.length === 0) continue
      const copied = await this.svn.saveLocalPaths(root, local, this.results.savedDirectoryOf(action.actionId))
      if (!copied.ok) {
        if (copied.refusal !== undefined) throw new BackupRefused(copied.refusal, copied.detail)
        throw new Error(copied.detail)
      }
      saved.push(copied.value); overlaps.push(...local.map((path) => resolve(root, path)))
    }
    const hashes = await MainCopyUpdate.hashLandedPaths(landedPaths)
    const jamat = MainCopyUpdate.leftOpenOf(this.records.list(), action)
    const older = [...before.value.textConflicts, ...before.value.otherConflicts].filter((path) => !jamat.has(path))
    const protectedAction = { ...action, updateProtection: { before: older, overlaps, saved } }
    if (!await this.write(parent, protectedAction)) throw new Error('UPDATE protection could not be saved')
    if (overlaps.length > 0) this.report(`${overlaps.length} of your files overlap landed revisions; copy saved: ${saved.join(', ')}`)
    return { action: protectedAction, hashes }
  }

  /** Re-hashes landed paths right before `svn update`; saves any path edited since `protect` (WS-UPD-03, D21). */
  private async recheckLateOverlaps(
    parent: SessionRecord,
    action: SessionRecordSvnAction,
    landedPaths: readonly SvnLandingPath[],
    beforeHashes: ReadonlyMap<string, string>,
  ): Promise<SessionRecordSvnAction> {
    if (landedPaths.length === 0) return action
    const afterHashes = await MainCopyUpdate.hashLandedPaths(landedPaths)
    const lateByRoot = new Map<string, string[]>()
    for (const entry of landedPaths) {
      if (entry.root === null) continue
      const absolute = resolve(entry.root, entry.path)
      const key = PathCompare.comparable(absolute)
      if (beforeHashes.get(key) === afterHashes.get(key)) continue
      let list = lateByRoot.get(entry.root)
      if (list === undefined) { list = []; lateByRoot.set(entry.root, list) }
      if (!list.includes(entry.path)) list.push(entry.path)
    }
    if (lateByRoot.size === 0) return action
    const existing = action.updateProtection ?? { before: [], overlaps: [], saved: [] }
    const nextOverlaps = [...existing.overlaps]
    const nextSaved = [...existing.saved]
    for (const [root, local] of lateByRoot) {
      const copied = await this.svn.saveLocalPaths(root, local, this.results.savedDirectoryOf(action.actionId))
      if (!copied.ok) {
        if (copied.refusal !== undefined) throw new BackupRefused(copied.refusal, copied.detail)
        throw new Error(copied.detail)
      }
      nextSaved.push(copied.value)
      for (const rel of local) {
        const abs = resolve(root, rel)
        if (!nextOverlaps.some((known) => PathCompare.comparable(known) === PathCompare.comparable(abs)))
          nextOverlaps.push(abs)
      }
    }
    const updatedAction: SessionRecordSvnAction = {
      ...action,
      updateProtection: { ...existing, overlaps: nextOverlaps, saved: nextSaved },
    }
    if (!await this.write(parent, updatedAction)) throw new Error('Late UPDATE overlap protection could not be saved')
    this.report(`Late edits in ${[...lateByRoot.values()].flat().join(', ')} saved before svn update: ${nextSaved.at(-1)}`)
    return updatedAction
  }

  private static async hashLandedPaths(landedPaths: readonly SvnLandingPath[]): Promise<Map<string, string>> {
    const hashes = new Map<string, string>()
    for (const entry of landedPaths) {
      if (entry.root === null) continue
      const absolute = resolve(entry.root, entry.path)
      const key = PathCompare.comparable(absolute)
      if (hashes.has(key)) continue
      hashes.set(key, await MainCopyUpdate.diskHashOf(absolute))
    }
    return hashes
  }

  private static async diskHashOf(absolute: string): Promise<string> {
    const info = await lstat(absolute).catch((error: unknown) => ErrnoCode.of(error) === 'ENOENT' ? null : 'err' as const)
    if (info === null) return 'missing'
    if (info === 'err') return 'unreadable'
    if (info.isSymbolicLink()) return 'link'
    if (info.isDirectory()) return 'dir'
    return createHash('sha256').update(await readFile(absolute)).digest('hex')
  }

  private changedPathsOf(parentId: string, action: SessionRecordSvnAction): string[] {
    if ((action.updateChangedPaths?.length ?? 0) > 0) return [...action.updateChangedPaths!]
    const update = this.records.get(parentId)?.worktreeLifecycle?.update
    if (update !== undefined) {
      const scoped = update.units.flatMap((unit) => unit.paths ?? []).filter((path) => path !== '.')
      if (scoped.length > 0) return [...new Set(scoped)]
    }
    return []
  }

  private enqueueLiveMainCopyNotices(parentId: string, action: SessionRecordSvnAction, revision: number, changedPaths: readonly string[]): void {
    const update = this.records.get(parentId)?.worktreeLifecycle?.update
    const paths = changedPaths.length > 0
      ? changedPaths
      : [...new Set((update?.units ?? []).flatMap((unit) => unit.paths ?? []).filter((path) => path !== '.'))]
    if (paths.length === 0) return
    const liveSessions = this.records.list().filter((other) => {
      if (other.sessionId === parentId || other.life !== 'live' || other.scriptOf !== undefined || other.worktree !== undefined)
        return false
      const dir = MainCopyUpdate.sessionDirectoryOf(other)
      return dir !== null && PathCompare.isInside(action.root, dir)
    })
    if (liveSessions.length === 0) return
    const shown = paths.slice(0, MainCopyUpdate.listedPathsConst).join(', ')
      + (paths.length > MainCopyUpdate.listedPathsConst ? ` and ${paths.length - MainCopyUpdate.listedPathsConst} more` : '')
    const text = `Main copy ${action.root} updated to r${revision}; changed files: ${shown}`
    for (const target of liveSessions) {
      if (this.liveNotices.some((entry) => entry.actionId === action.actionId && entry.sessionId === target.sessionId)) continue
      this.liveNotices.push({
        id: randomUUID(),
        actionId: action.actionId,
        sessionId: target.sessionId,
        text,
        at: this.now(),
        attempts: 0,
        state: 'pending',
      })
    }
  }

  private static sessionDirectoryOf(record: SessionRecord): string | null {
    const dir = record.directory
    switch (dir.mode) {
      case 'project': return dir.projectPath
      case 'adHoc': return dir.path
      case 'default': return null
      default: throw new Error(`Unknown directory mode: ${JSON.stringify(dir satisfies never)}`)
    }
  }

  /**
   * Restores saved main-copy edits from a recorded UPDATE backup, copying a file back only when the
   * current bytes on disk still match its post-update hash; modified files are listed in `skippedNewer` (D22, S12).
   */
  async restoreBackup(sessionId: string, actionId?: string): Promise<SessionsOpResult<{ restored: string[]; skippedNewer: string[] }>> {
    const record = this.records.get(sessionId)
    let found = await this.results.backupOf?.({ actionId, sessionId }) ?? null
    if (found === null && record !== null) {
      const outcomeBackup = record.worktreeOutcome?.backup
      const actionBackup = record.svnAction?.backup
      const candidate = outcomeBackup !== undefined && (actionId === undefined || outcomeBackup.actionId === actionId)
        ? outcomeBackup
        : actionBackup !== undefined && (actionId === undefined || actionBackup.actionId === actionId)
          ? actionBackup
          : undefined
      const mainCopy = LandedRows.landingOf(record)?.mainCopy ?? record.retiredWorktree?.ownerDir
        ?? record.worktree?.repositoryRoot ?? record.svnAction?.root
      if (candidate !== undefined && mainCopy !== undefined)
        found = { mainCopy, backup: candidate }
    }
    if (found === null || found.backup.files.length === 0)
      return {
        ok: false,
        code: 'not-found',
        detail: actionId === undefined
          ? `No saved backup exists for session ${sessionId}`
          : `No saved backup exists for action ${actionId}`,
      }
    const sources = await MainCopyUpdate.savedSourcesOf(found.backup.directory, found.mainCopy)
    const restored: string[] = []
    const skippedNewer: string[] = []
    for (const file of found.backup.files) {
      const target = resolve(found.mainCopy, file.path)
      if (!PathCompare.isInside(found.mainCopy, target)) {
        skippedNewer.push(file.path)
        continue
      }
      const current = await MainCopyUpdate.diskHashOf(target)
      if (current !== file.after) {
        skippedNewer.push(file.path)
        continue
      }
      const source = sources.get(file.path)
      if (source === undefined || !existsSync(source)) {
        skippedNewer.push(file.path)
        continue
      }
      await mkdir(dirname(target), { recursive: true })
      await copyFile(source, target)
      restored.push(file.path)
    }
    return { ok: true, value: { restored, skippedNewer } }
  }

  /** Detects conflicted paths whose resolved bytes still equal the person's pre-update saved bytes (D23, WS-LND-11). */
  private static async detectKeptMine(mainCopy: string, paths: readonly string[], savedDirs: readonly string[]): Promise<string[]> {
    if (paths.length === 0 || savedDirs.length === 0) return []
    const savedMap = new Map<string, string>()
    for (const dir of savedDirs) {
      const sources = await MainCopyUpdate.savedSourcesOf(dir, mainCopy)
      for (const [rel, file] of sources) savedMap.set(rel, file)
    }
    const kept: string[] = []
    for (const raw of paths) {
      const rel = raw.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
      const savedFile = savedMap.get(rel)
      if (savedFile === undefined) continue
      const currentHash = await MainCopyUpdate.diskHashOf(resolve(mainCopy, rel))
      const savedHash = await MainCopyUpdate.diskHashOf(savedFile)
      if (currentHash === savedHash && currentHash !== 'missing' && currentHash !== 'unreadable') kept.push(rel)
    }
    return kept
  }

  /** Captures the post-update hash of every file saved by `protect` / `recheckLateOverlaps` (D22, S12). */
  private static async captureBackup(
    actionId: string,
    mainCopy: string,
    savedDirs: readonly string[],
    fallbackDirectory: string,
  ): Promise<WorktreeBackupRecord | undefined> {
    const hashes = new Map<string, string>()
    for (const dir of savedDirs) {
      const sources = await MainCopyUpdate.savedSourcesOf(dir, mainCopy)
      for (const rel of sources.keys()) {
        const abs = resolve(mainCopy, rel)
        hashes.set(rel, await MainCopyUpdate.diskHashOf(abs))
      }
    }
    if (hashes.size === 0) return undefined
    const directory = savedDirs.length === 1 ? savedDirs[0] : fallbackDirectory
    return {
      actionId,
      directory,
      files: [...hashes.entries()].map(([path, after]) => ({ path, after })),
    }
  }

  /** Maps main-copy-relative `/` paths to their saved working copy file under an overlap or saved directory. */
  private static async savedSourcesOf(directory: string, mainCopy: string): Promise<Map<string, string>> {
    const map = new Map<string, string>()
    if (!existsSync(directory)) return map
    const entries = await readdir(directory, { withFileTypes: true })
    const pathDirs: string[] = []
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory()) continue
      if (entry.name.startsWith('path-')) pathDirs.push(join(directory, entry.name))
      else if (entry.name.startsWith('overlap-')) {
        const nested = await readdir(join(directory, entry.name), { withFileTypes: true }).catch(() => [])
        for (const inner of nested.sort((a, b) => a.name.localeCompare(b.name)))
          if (inner.isDirectory() && inner.name.startsWith('path-'))
            pathDirs.push(join(directory, entry.name, inner.name))
      }
    }
    for (const pathDir of pathDirs) {
      const stateFile = join(pathDir, 'state.json')
      if (!existsSync(stateFile)) continue
      const state = JSON.parse(await readFile(stateFile, 'utf8')) as { root?: string; path?: string }
      if (typeof state.root !== 'string' || typeof state.path !== 'string') continue
      const dirJson = join(pathDir, 'directory.json')
      if (existsSync(dirJson)) {
        const items = JSON.parse(await readFile(dirJson, 'utf8')) as Array<{ path: string; hash: string | null; excluded?: true }>
        for (const item of items) {
          if (item.excluded || item.hash === null) continue
          const savedFile = join(pathDir, 'working', item.path)
          if (!existsSync(savedFile)) continue
          const abs = resolve(state.root, state.path, item.path)
          const rel = relative(mainCopy, abs).replace(/\\/g, '/')
          map.set(rel, savedFile)
        }
      } else {
        const workingFile = join(pathDir, 'working')
        const info = await lstat(workingFile).catch(() => null)
        if (info?.isFile()) {
          const abs = resolve(state.root, state.path)
          const rel = relative(mainCopy, abs).replace(/\\/g, '/')
          map.set(rel, workingFile)
        }
      }
    }
    return map
  }

}
