import { FinishProjection } from './finish/finishProjection'
import { WorktreeVocabulary } from './view/worktreeVocabulary'
import { WorktreeWords } from './view/worktreeWords'
import { WorktreeViews } from './view/worktreeView'
import { WorktreeRecordView } from './view/worktreeRecordView'
import { WorktreeDue } from './worktreeDue'
import { WorktreeAgentTasks, type AgentTaskRunReader } from './worktreeAgentTasks'
import { WorktreeTransitions } from './worktreeTransitions'
import { WorktreePublication } from './worktreePublication'
import { PathCompare } from '../shared/pathCompare'
import type { SessionRecord, SessionRecordWorktree, SvnActionVerdict } from '../sessionManager/worktreeSessionRecords'
import type { SessionConflictDelegated, SessionConflictList, SessionConflictResolved, SessionConflictsResolved, SessionCreated, SessionFinishChoice, SessionFinishPress, SessionsOpResult, SessionSvnConflictInfo, SessionWorktreeInfo, SessionWorktreePlace, SessionWorktreePreviewStart, SessionWorktreeState, SvnConflictDelegateRequest, SvnConflictResolveRequest, SvnConflictsResolveRequest } from '../sessionManager/sessionManagerApi.types'
import { SessionScriptDefinitions } from '../sessionManager/worktreeSessionScripts'
import { SvnActionStages } from './finish/svnActionStages'
import { SvnConflictWords } from './conflicts/svnConflictWords'
import { SvnConflictFlow, type SvnOverrideOption } from './conflicts/svnConflictFlow'
import type { WorktreeChoicesInput, WorktreeFinisher } from './finish/worktreeFinish.types'
import type { WorktreeActions, WorktreeDueChange, WorktreeLifecycleDeps, WorktreePlaceRequest, WorktreeRequest } from './worktreeLifecycle.types'

export class WorktreeLifecycle {
  private readonly withControl: WorktreeLifecycleDeps['withControl']
  private readonly dirty: WorktreeLifecycleDeps['dirty']
  private readonly syncPort: WorktreeLifecycleDeps['sync']
  private readonly recordsPort: WorktreeLifecycleDeps['records']
  private readonly finishersPort: WorktreeLifecycleDeps['finishers']
  private readonly actionsPort: WorktreeLifecycleDeps['actions']
  private readonly provisionPort: WorktreeLifecycleDeps['provision']
  private readonly changedPort: WorktreeLifecycleDeps['changed']
  private readonly stopPort: WorktreeLifecycleDeps['stop']
  private readonly awaitExitPort: WorktreeLifecycleDeps['awaitExit']
  private readonly refreshPort: WorktreeLifecycleDeps['refresh']
  private readonly activityOfPort: WorktreeLifecycleDeps['activityOf']
  private readonly checksPort: WorktreeLifecycleDeps['checks']
  private readonly whileFinishingPort: WorktreeLifecycleDeps['whileFinishing']
  private readonly requestCleanupPort: WorktreeLifecycleDeps['requestCleanup']
  private readonly removePort: WorktreeLifecycleDeps['remove']
  private readonly mainCopyOfPort: WorktreeLifecycleDeps['mainCopyOf']
  private readonly onQueuePort: WorktreeLifecycleDeps['onQueue']
  private readonly stepOfPort: WorktreeLifecycleDeps['stepOf']
  private readonly workflowOfPort: WorktreeLifecycleDeps['workflowOf']
  private readonly actionsOfPort: WorktreeLifecycleDeps['actionsOf']
  private readonly addBackupExcludePort: WorktreeLifecycleDeps['addBackupExclude']
  private readonly now: () => number

  constructor(deps: WorktreeLifecycleDeps) {
    this.withControl = deps.withControl
    this.dirty = deps.dirty
    this.syncPort = deps.sync
    this.recordsPort = deps.records
    this.finishersPort = deps.finishers
    this.actionsPort = deps.actions
    this.provisionPort = deps.provision
    this.changedPort = deps.changed
    this.stopPort = deps.stop
    this.awaitExitPort = deps.awaitExit
    this.refreshPort = deps.refresh
    this.activityOfPort = deps.activityOf
    this.checksPort = deps.checks
    this.whileFinishingPort = deps.whileFinishing
    this.requestCleanupPort = deps.requestCleanup
    this.removePort = deps.remove
    this.mainCopyOfPort = deps.mainCopyOf
    this.onQueuePort = deps.onQueue
    this.stepOfPort = deps.stepOf
    this.workflowOfPort = deps.workflowOf
    this.actionsOfPort = deps.actionsOf
    this.addBackupExcludePort = deps.addBackupExclude
    this.now = deps.now ?? (() => Date.now())
  }

  recover(recovery: { run(): Promise<void> }): Promise<void> { return recovery.run() }

  place(request: WorktreePlaceRequest) { return this.provisionPort.place(request) }
  create(request: WorktreeRequest) { return this.provisionPort.create(request) }
  purgeReserved(worktree: SessionRecordWorktree) { return this.provisionPort.purgeReserved(worktree) }
  previewStart(ownerDir: string): Promise<SessionWorktreePreviewStart | undefined> {
    return this.provisionPort.previewStart === undefined
      ? Promise.resolve(undefined)
      : this.provisionPort.previewStart(ownerDir)
  }

  finisherOf(record: SessionRecord): Promise<WorktreeFinisher> {
    return this.registration(record.worktree?.kind ?? 'git').load()
  }

  choicesOf(input: WorktreeChoicesInput): readonly SessionFinishChoice[] {
    return this.registration(input.worktree.kind ?? 'git').choices(input)
  }

  private registration(kind: import('../sessionManager/sessionManagerApi.types').SessionWorktreeKind) {
    const entry = this.finishersPort.get(kind)
    if (entry === undefined) throw new Error(`No finisher for worktree kind ${JSON.stringify(kind)}`)
    return entry
  }

  async keep(sessionId: string): Promise<SessionsOpResult> {
    const record = this.recordsPort()?.get(sessionId)
    if (!record) return { ok: false, code: 'not-found', detail: `No session ${sessionId}` }
    const finisher = await this.finisherOf(record)
    if (finisher.ownsChecks) {
      const result = await this.press(sessionId, { choice: 'keep', requestedBy: 'cli' })
      return result.ok ? { ok: true, value: undefined } : result
    }
    return finisher.keep(sessionId)
  }

  requestCleanup(sessionId: string): Promise<SessionsOpResult> {
    const refusal = this.unreadable(sessionId)
    return refusal === undefined ? this.requestCleanupPort(sessionId) : Promise.resolve(refusal)
  }

  static onRunVerdict(actions: Pick<WorktreeActions, 'noteVerdict'>, sessionId: string, verdict: SvnActionVerdict): Promise<boolean> {
    return actions.noteVerdict(sessionId, verdict)
  }

  static due(records: readonly SessionRecord[], now: number, clientStartedAt: number, held: ReadonlySet<string>,
    tasks: AgentTaskRunReader = WorktreeAgentTasks.noTasks): WorktreeDueChange[] {
    return WorktreeDue.of(records, now, clientStartedAt, held, tasks)
  }

  async infoOf(sessionId: string): Promise<SessionsOpResult<SessionWorktreeState>> {
    const record = this.recordsPort()?.get(sessionId)
    if (!record) return { ok: false, code: 'not-found', detail: `No session ${sessionId}` }
    const retired = record.retiredWorktree
    const finish = WorktreeLifecycle.legacyFinishOf(record)
    return {
      ok: true,
      value: WorktreeWords.withCommands({
        sessionId,
        ...record.worktreeLifecycle === undefined ? {} : { worktreeView: WorktreeViews.of(record.worktreeLifecycle) },
        worktree: record.worktree === undefined ? null : WorktreeLifecycle.worktreePlaceOf(record.worktree),
        retired: retired === undefined
          ? null
          : { worktreePath: retired.worktreePath, revisions: retired.revisions, removedAt: retired.removedAt },
        finish: finish === undefined ? null : { phase: finish.phase, scopeRoot: finish.scopeRoot ?? null },
        action: FinishProjection.action(record) === undefined ? null
          : SvnActionStages.infoOf(FinishProjection.action(record)!, WorktreeWords.conflictOwnerOf(record.worktreeLifecycle, FinishProjection.action(record)!.kind)),
        outcome: record.worktreeOutcome ?? null,
        cleanup: record.worktreeCleanup === undefined
          ? null
          : { phase: record.worktreeCleanup.phase, reason: record.worktreeCleanup.reason ?? null },
        receipts: (record.commitReceipts ?? []).map(({ scopeRoot, revision, at }) => ({ scopeRoot, revision, at })),
        step: this.stepOfPort(record),
        workflow: this.workflowOfPort(record),
        actions: this.actionsOfPort(record),
      }),
    }
  }

  /** Where the conflict paths of a session's SVN action are: the main copy its UPDATE works in, else its worktree. */
  conflictRootOf(sessionId: string): SessionsOpResult<{ root: string; place: 'main copy' | 'worktree' }> {
    const record = this.recordsPort()?.get(sessionId)
    if (!record) return { ok: false, code: 'not-found', detail: `No session ${sessionId}` }
    if (record.svnAction?.kind === 'update-main') return { ok: true, value: { root: record.svnAction.root, place: 'main copy' } }
    if (record.worktree === undefined) return { ok: false, code: 'invalid-spec', detail: `Session ${sessionId} has no worktree` }
    return { ok: true, value: { root: record.worktree.worktreePath, place: 'worktree' } }
  }

  async conflictsOf(sessionId: string): Promise<SessionsOpResult<SessionConflictList>> {
    const record = this.recordsPort()?.get(sessionId)
    if (!record) return { ok: false, code: 'not-found', detail: `No session ${sessionId}` }
    const parent = record.svnAction === undefined && record.scriptOf !== undefined
      ? this.recordsPort()?.get(record.scriptOf.sessionId) ?? record
      : record
    const lifecycle = parent.worktreeLifecycle
    const action = parent.svnAction?.kind === 'update-main' ? parent.svnAction : lifecycle?.syncConflictSet !== undefined && lifecycle.actionId !== null
      ? { actionId: lifecycle.actionId, stage: 'fixing' as const, conflictSet: lifecycle.syncConflictSet } : parent.svnAction
    const set = action?.conflictSet
    if (action === undefined || !SvnConflictWords.open(set))
      return { ok: false, code: 'not-found', detail: `Session ${sessionId} has no conflicts of an SVN action` }
    const listed = SvnConflictWords.listOf(set, set.entries.length, parent.svnAction?.kind === 'update-main' ? 'main-copy' : 'worktree')
    return { ok: true, value: {
      sessionId: parent.sessionId,
      actionId: action.actionId,
      stage: action.stage,
      summary: SvnConflictWords.summaryOf(set, WorktreeWords.conflictOwnerOf(lifecycle, parent.svnAction?.kind ?? 'finish')),
      entries: listed.entries,
      more: listed.more,
    } }
  }

  async resolveConflict(sessionId: string, request: SvnConflictResolveRequest): Promise<SessionsOpResult<SessionConflictResolved>> {
    const actions = await this.actionsPort()
    const record = this.recordsPort()?.get(sessionId)
    if (!record) return { ok: false, code: 'not-found', detail: `No session ${sessionId}` }
    const run = record.svnAction === undefined && record.scriptOf !== undefined
    const parentId = run && record.scriptOf !== undefined ? record.scriptOf.sessionId : sessionId
    const refusal = this.unreadable(parentId)
    if (refusal !== undefined) return refusal
    // A run of the session settling its parent's conflicts is the merger; the session's own call is its worker's.
    const by = run ? 'merger' : request.requestedBy === 'window' ? 'person' : 'agent'
    const resolved = await actions.resolveConflict(parentId, { ...request, by })
    this.changedPort()
    return resolved
  }

  /**
   * One `conflict_decide` of an agent task (D16): settled `by: 'merger'` only when the task is the live
   * merger of the parent's Finish, its hand-off terminal included (same run id, D8). Any other task is
   * refused, so a resolver or a stale merger cannot settle a path.
   */
  async resolveConflictAsRun(runId: string, parentId: string, request: Pick<SvnConflictResolveRequest, 'path' | 'kind' | 'option'>)
    : Promise<SessionsOpResult<SessionConflictResolved & { sides: readonly SvnOverrideOption[] }>> {
    const actions = await this.actionsPort()
    const record = this.recordsPort()?.get(parentId)
    if (!record) return { ok: false, code: 'not-found', detail: `No session ${parentId}` }
    const refusal = this.unreadable(parentId)
    if (refusal !== undefined) return refusal
    const merger = record.worktreeLifecycle?.execution?.merger
    if (merger === undefined || merger.endedAt !== undefined || merger.runId !== runId)
      return { ok: false, code: 'invalid-spec', detail: `Task ${runId} is not the live merger of session ${parentId}` }
    const resolved = await actions.resolveConflict(parentId, { path: request.path, ...request.kind === undefined ? {} : { kind: request.kind },
      option: request.option, confirm: false, requestedBy: 'cli', by: 'merger', mergerRunId: runId })
    this.changedPort()
    if (!resolved.ok) return resolved
    // The sides the person may choose instead are the settled entry's data (D16): a file side for text and diverged only.
    const settledKind = resolved.value.kind ?? request.kind
    const entry = this.recordsPort()?.get(parentId)?.worktreeLifecycle?.syncConflictSet?.entries.find((candidate) => candidate.path === request.path
      && (settledKind === undefined || candidate.kind === settledKind) && candidate.state === 'settled' && candidate.by === 'merger')
    return { ok: true, value: { ...resolved.value, sides: entry === undefined ? [] : SvnConflictFlow.overrideSidesOf(entry) } }
  }

  /**
   * The person's override of one merger decision (D16): the saved side of a `text` or `diverged`
   * path back in the worktree, before the commit. Refused while the Finish checks, commits or after.
   */
  async overrideConflict(parentId: string, request: { runId?: string; path: string; side: string }): Promise<SessionsOpResult<{ path: string }>> {
    const refusal = this.unreadable(parentId)
    if (refusal !== undefined) return refusal
    const actions = await this.actionsPort()
    if (actions.overrideConflict === undefined) return { ok: false, code: 'invalid-spec', detail: 'Overriding a merger decision is unavailable' }
    const side = request.side
    if (side !== 'mine' && side !== 'incoming') return { ok: false, code: 'invalid-spec', detail: `${side} is no side of a conflicted file` }
    const overridden = await actions.overrideConflict(parentId, { runId: request.runId, path: request.path, side })
    this.changedPort()
    return overridden
  }

  async delegateConflict(sessionId: string, request: SvnConflictDelegateRequest): Promise<SessionsOpResult<SessionConflictDelegated>> {
    const refusal = this.unreadable(sessionId)
    if (refusal !== undefined) return refusal
    const actions = await this.actionsPort()
    if (actions.delegateConflict === undefined)
      return { ok: false, code: 'invalid-spec', detail: 'Delegating conflicts to the agent is unavailable' }
    const delegated = await actions.delegateConflict(sessionId, request)
    this.changedPort()
    return delegated
  }

  /**
   * One option for several paths, settled one after another as `resolveConflict` settles each, so an
   * agent does not pay one CLI round trip per path (Mirabia 133: 12 calls, 47 s of gaps). Every path
   * is checked first, so a wrong list settles nothing; a refusal later stops the call with the paths
   * before it settled and names them.
   */
  async resolveConflicts(sessionId: string, request: SvnConflictsResolveRequest): Promise<SessionsOpResult<SessionConflictsResolved>> {
    const list = await this.conflictsOf(sessionId)
    if (!list.ok) return list
    const open = list.value.entries.filter((entry) => entry.state !== 'settled')
    const twice = (path: string): boolean => open.filter((entry) => entry.path === path).length > 1
    let targets: { path: string; kind?: SessionSvnConflictInfo['kind'] }[]
    if (request.paths === 'all') {
      const listed = open.filter((entry) => entry.state !== 'rule')
      if (listed.length === 0) return { ok: false, code: 'invalid-spec', detail: 'No open conflict is left to settle; Jamat\'s rules settle the rest' }
      const refusing = listed.filter((entry) => !entry.options.some((option) => option.id === request.option))
      if (refusing.length > 0) return { ok: false, code: 'invalid-spec',
        detail: `${request.option} is not an option of ${refusing.map((entry) => JSON.stringify(entry.path)).join(', ')}; settle those paths one by one` }
      targets = listed.map((entry) => ({ path: entry.path, ...twice(entry.path) ? { kind: entry.kind } : {} }))
    } else {
      if (request.paths.length === 0) return { ok: false, code: 'invalid-spec', detail: 'Name at least one conflicted path' }
      if (new Set(request.paths).size !== request.paths.length) return { ok: false, code: 'invalid-spec', detail: 'A path is named twice' }
      const unknown = request.paths.filter((path) => !open.some((entry) => entry.path === path && (request.kind === undefined || entry.kind === request.kind)))
      if (unknown.length > 0) return { ok: false, code: 'invalid-spec',
        detail: `${unknown.map((path) => JSON.stringify(path)).join(', ')} ${unknown.length === 1 ? 'is' : 'are'} not an open conflict of this action; read sessions conflicts` }
      const ambiguous = request.kind === undefined ? request.paths.filter(twice) : []
      if (ambiguous.length > 0) return { ok: false, code: 'invalid-spec',
        detail: `${ambiguous.map((path) => JSON.stringify(path)).join(', ')} ${ambiguous.length === 1 ? 'holds' : 'hold'} two open conflicts; name the kind` }
      targets = request.paths.map((path) => ({ path, ...request.kind === undefined ? {} : { kind: request.kind } }))
    }
    const settled: SessionConflictsResolved['settled'] = []
    let left = open.length
    for (const target of targets) {
      const resolved = await this.resolveConflict(sessionId, { path: target.path, ...target.kind === undefined ? {} : { kind: target.kind },
        option: request.option, confirm: request.confirm === true, requestedBy: request.requestedBy })
      if (!resolved.ok) return settled.length === 0 ? resolved : { ...resolved,
        detail: `Settled ${settled.map((entry) => JSON.stringify(entry.path)).join(', ')}, then stopped at ${JSON.stringify(target.path)}: ${resolved.detail}` }
      settled.push({ path: resolved.value.path, kind: target.kind ?? open.find((entry) => entry.path === target.path)!.kind, state: resolved.value.state })
      left = resolved.value.left
    }
    return { ok: true, value: { sessionId: list.value.sessionId, settled, left } }
  }

  /**
   * Solve with agent: opens a visible agent terminal in the worktree (or reuses the live one) and
   * returns its session id and tab title so `sessions.solveWithAgent` opens its terminal tab.
   */
  async solveWithAgent(sessionId: string): Promise<SessionsOpResult<SessionCreated>> {
    const refusal = this.unreadable(sessionId)
    if (refusal !== undefined) return refusal
    const started = await (await this.actionsPort()).solveWithAgent(sessionId)
    return started.ok ? { ok: true, value: { sessionId: started.value.sessionId, tabTitle: started.value.title } } : started
  }

  async reportWaitHelper(sessionId: string, request: import('../sessionManager/sessionManagerApi.types').SvnWaitHelperReportRequest): Promise<SessionsOpResult<import('../sessionManager/sessionManagerApi.types').SvnWaitHelperReportResult>> {
    const refusal = this.unreadable(sessionId)
    if (refusal !== undefined) return refusal
    const actions = await this.actionsPort()
    if (actions.reportWaitHelper === undefined)
      return { ok: false, code: 'invalid-spec', detail: `Reporting ${WorktreeVocabulary.fixWithHelperConst} completion is not available in this client` }
    return actions.reportWaitHelper(sessionId, request)
  }

  async backToWork(sessionId: string, requestedBy: SessionFinishPress['requestedBy'], confirmStoppedRunId?: string): Promise<SessionsOpResult<{ sessionId: string; actionId: string | null }>> {
    let actor: 'person' | 'agent'
    switch (requestedBy) {
      case 'window': actor = 'person'; break
      case 'cli': case 'peer': actor = 'agent'; break
      default: throw new Error(`Unknown Finish source: ${JSON.stringify(requestedBy satisfies never)}`)
    }
    const result = await (await this.actionsPort()).backToWork(sessionId, actor, confirmStoppedRunId)
    this.changedPort()
    return result.ok ? { ok: true, value: { sessionId, actionId: result.value.actionId } } : result
  }


  static decorate(info: import('../sessionManager/sessionManagerApi.types').SessionInfo): void { WorktreeWords.decorate(info) }

  static viewOf(record: SessionRecord) {
    return WorktreeViews.of(record.worktreeLifecycle)
  }

  static worktreePlaceOf(worktree: SessionRecordWorktree): SessionWorktreePlace {
    return WorktreeRecordView.worktreePlaceOf(worktree)
  }

  static legacyFinishOf(record: SessionRecord): SessionWorktreeInfo['finish'] {
    return WorktreeRecordView.legacyFinishOf(record)
  }

  async setupPaths(sessionId: string, paths: readonly string[]): Promise<SessionsOpResult<string[]>> {
    const refusal = this.unreadable(sessionId)
    if (refusal !== undefined) return refusal
    const record = this.recordsPort()?.get(sessionId)
    if (!record?.worktree) return { ok: true, value: [] }
    return this.registration(record.worktree.kind ?? 'git').session.setupPaths(record, paths)
  }

  async finish(record: SessionRecord, acknowledgeSetup: string | undefined,
    press: SessionFinishPress = { choice: 'merge', requestedBy: 'cli' }, continuation = false): Promise<SessionsOpResult> {
    const sessionId = record.sessionId
    const refusal = this.unreadable(sessionId)
    if (refusal !== undefined) return refusal
    const finisher = await this.finisherOf(record)
    if (finisher.ownsChecks) {
      const pressed = await this.press(sessionId, {
        ...acknowledgeSetup === undefined ? {} : { acknowledgeSetup },
        ...press, choice: 'commit',
      })
      this.changedPort()
      return pressed.ok ? { ok: true, value: undefined } : pressed
    }
    if (record.finishChecks !== undefined && record.finishChecks.result === undefined)
      return { ok: true, value: undefined }
    let accept: (() => Promise<SessionsOpResult>) | undefined
    if (!continuation && finisher.prepare !== undefined) {
      const prepared = await finisher.prepare(sessionId, press, { deferAccept: true })
      if (!prepared.ok) return prepared
      if (!prepared.value.ready) return { ok: true, value: undefined }
      accept = prepared.value.accept
    }
    if (record.life === 'live' || record.life === 'starting') {
      if (this.activityOfPort(record) === 'working' && press.confirmWorking !== true)
        return { ok: false, code: 'session-working', detail: `Session ${sessionId} is still working; finish it anyway, or wait until it is ready` }
      const stopped = await this.stopPort(sessionId)
      if (!stopped.ok) return stopped
      if (!await this.awaitExitPort(sessionId))
        return { ok: false, code: 'live-refused', detail: `Session ${sessionId} is still stopping; Finish waits for its exit` }
      await this.refreshPort()
      const refreshed = this.recordsPort()?.get(sessionId)
      if (refreshed !== null && refreshed !== undefined && (refreshed.life === 'live' || refreshed.life === 'starting'))
        return { ok: false, code: 'live-refused', detail: 'This session is still running; stop it first' }
    }
    const gated = await this.checksPort(sessionId, acknowledgeSetup, null)
    if (!gated.ok) return gated
    const checks = gated.value
    if (checks.kind === 'refused') return checks.result
    else if (checks.kind === 'started' || checks.kind === 'running') {
      if (accept !== undefined) {
        const accepted = await accept()
        if (!accepted.ok) return accepted
      }
      return { ok: true, value: undefined }
    }
    else if (checks.kind === 'none' || checks.kind === 'passed') {
      if (accept !== undefined) {
        const accepted = await accept()
        if (!accepted.ok) return accepted
      }
      return this.whileFinishingPort(sessionId, async () => {
        const finished = await finisher.finish(sessionId, press)
        return finished.ok ? { ok: true, value: undefined } : finished
      })
    }
    else throw new Error(`Unknown Finish checks gate: ${JSON.stringify(checks satisfies never)}`)
  }

  async sync(sessionId: string, trigger: 'ready' | 'finish' | 'worker', confirmed = false) {
    const refusal = this.unreadable(sessionId)
    if (refusal !== undefined) return refusal
    return await this.syncPort?.(sessionId, trigger, confirmed) ?? { ok: false as const, code: 'invalid-spec' as const, detail: 'This worktree does not support sync' }
  }

  async press(sessionId: string, press: SessionFinishPress): Promise<SessionsOpResult<{ sessionId: string; actionId: string | null; joined?: true }>> {
    const record = this.recordsPort()?.get(sessionId)
    if (record != null && this.withControl !== undefined && (await this.finisherOf(record)).ownsChecks)
      return this.withControl(record, () => this.pressCurrent(sessionId, press))
    return this.pressCurrent(sessionId, press)
  }

  private async pressCurrent(sessionId: string, press: SessionFinishPress): Promise<SessionsOpResult<{ sessionId: string; actionId: string | null; joined?: true }>> {
    const refusal = this.unreadable(sessionId)
    if (refusal !== undefined) return refusal
    const record = this.recordsPort()?.get(sessionId)
    if (!record) return { ok: false, code: 'not-found', detail: `No session ${sessionId}` }
    if (press.reviewVersion !== undefined && press.reviewVersion !== record.worktreeLifecycle?.version) {
      if (record.worktreeLifecycle?.approvedAt !== undefined)
        return { ok: false, code: 'review-stale', detail: `already approved by ${record.worktreeLifecycle.approvedBy ?? 'another client'}` }
      return { ok: false, code: 'review-stale', detail: 'This review is outdated' }
    }
    const worktree = record.worktree
    if (worktree === undefined) return { ok: false, code: 'invalid-spec', detail: `Session ${sessionId} has no worktree` }
    const finisher = await this.finisherOf(record)
    const state = finisher.ownsChecks ? record.worktreeLifecycle : undefined
    let actor: 'person' | 'agent'
    switch (press.requestedBy) {
      case 'window': actor = 'person'; break
      case 'cli': case 'peer': actor = 'agent'; break
      default: throw new Error(`Unknown Finish source: ${JSON.stringify(press.requestedBy satisfies never)}`)
    }
    if (state !== undefined && (press.choice === 'keep' || press.choice === 'discard')) {
      if (press.choice === 'discard' && (WorktreePublication.hasPublished(state) || (record.worktreeOutcome?.revisions.length ?? 0) > 0))
        return { ok: false, code: 'published', detail: 'Already published revisions cannot be discarded; use Remove worktree… instead' }
      const dirty = await this.dirty?.(record) ?? true
      if (this.recordsPort()?.get(sessionId)?.worktreeLifecycle?.version !== state.version)
        return { ok: false, code: 'review-stale', detail: 'This review is outdated' }
      const at = this.now()
      // An agent's Discard of a dirty worktree is a request the driver records for the person, unless the person holds the Finish.
      const requested = press.choice === 'discard' && actor === 'agent' && dirty && state.owner !== 'person' && state.owner !== 'remote-person'
      const transition = requested ? null : WorktreeTransitions.next(state, press.choice === 'keep' ? { kind: 'keep', dirty }
        : { kind: 'discard', dirty, permit: actor === 'agent' ? { kind: 'clean', provedAt: at, allowed: [] } : { kind: 'discard', by: 'person', at } }, actor)
      if (transition !== null && !transition.ok) return { ok: false, code: 'person-only', detail: transition.refusal }
    }
    if (actor === 'agent' && (press.choice === 'commit' || press.choice === 'merge') && (state?.owner === 'person' || state?.owner === 'remote-person')
      && (state.phase === 'finishing' || state.phase === 'waiting')
      && !(WorktreeTransitions.runs(state) && WorktreeTransitions.startsOnly(press)))
      return { ok: false, code: 'person-only', detail: `The person holds this Finish${state.ownerSince === undefined ? '' : ` since ${new Date(state.ownerSince).toLocaleTimeString()}`}` }
    if (!finisher.ownsChecks) {
      let result: SessionsOpResult
      if (press.choice === 'keep') result = await finisher.keep(sessionId)
      else if (press.choice === 'discard') {
        if (record.life === 'live' || record.life === 'starting') {
          const stopped = await this.stopPort(sessionId)
          if (!stopped.ok) return stopped
          if (!await this.awaitExitPort(sessionId))
            return { ok: false, code: 'live-refused', detail: `Session ${sessionId} is still stopping; Discard waits for its exit` }
          await this.refreshPort()
        }
        result = await this.discardAndWait(sessionId)
      }
      else if (press.choice === 'commit' || press.choice === 'merge')
        result = await this.finish(record, press.acknowledgeSetup, press)
      else if (press.choice === 'remove')
        result = { ok: false, code: 'invalid-spec', detail: 'Remove worktree requires an SVN worktree' }
      else throw new Error(`Unknown finish choice: ${JSON.stringify(press.choice satisfies never)}`)
      this.changedPort()
      return result.ok ? { ok: true, value: { sessionId, actionId: null } } : result
    }
    const pressed = await (await this.finisherOf(record)).finish(sessionId, press)
    this.changedPort()
    return pressed.ok ? { ok: true, value: { sessionId, actionId: pressed.value.actionId, ...pressed.value.joined === true ? { joined: true as const } : {} } } : pressed
  }

  async discardAndWait(sessionId: string): Promise<SessionsOpResult> {
    const refusal = this.unreadable(sessionId)
    if (refusal !== undefined) return refusal
    const record = this.recordsPort()?.get(sessionId)
    if (!record) return { ok: false, code: 'not-found', detail: `No session ${sessionId}` }
    if ((await this.finisherOf(record)).ownsChecks)
      return this.whileFinishingPort(sessionId, () => this.finisherOf(record).then((finisher) => finisher.discard(sessionId)))
    // The checks run in the worktree a Discard would take away under them.
    if (SessionScriptDefinitions.judging('finish', record))
      return {
        ok: false,
        code: 'merge-pending',
        detail: `Session ${sessionId}: its Finish checks are running; wait for them to end, or stop the check`,
      }
    return this.whileFinishingPort(sessionId, () => this.finisherOf(record).then((finisher) => finisher.discard(sessionId)))
  }

  async removeWithSession(sessionId: string): Promise<SessionsOpResult> {
    const refusal = this.unreadable(sessionId)
    if (refusal !== undefined) return refusal
    const record = this.recordsPort()?.get(sessionId)
    if (!record?.worktree) return this.removePort(sessionId)
    return this.registration(record.worktree.kind ?? 'git').session.removeWithSession(record)
  }

  async updateMain(sessionId: string, confirmLive: readonly string[] | undefined, requestedBy: SessionFinishPress['requestedBy'], keepWaiting?: true, options?: { deferQueued?: true; excludeFromBackups?: string })
    : Promise<SessionsOpResult<{ sessionId: string; actionId: string; queuedBehind?: string }>> {
    return this.onQueuePort(async () => {
      const refusal = this.unreadable(sessionId)
      if (refusal !== undefined) return refusal
      const actions = await this.actionsPort()
      const record = this.recordsPort()?.get(sessionId)
      if (!record) return { ok: false, code: 'not-found', detail: `No session ${sessionId}` }
      if (keepWaiting === true) {
        if (actions.keepWaitingUpdate === undefined)
          return { ok: false, code: 'invalid-spec', detail: 'Keep waiting on an UPDATE resolver is unavailable' }
        const kept = await actions.keepWaitingUpdate(sessionId)
        return kept.ok ? { ok: true, value: { sessionId, actionId: kept.value.actionId } } : kept
      }
      if (options?.deferQueued === true) {
        if (actions.deferQueuedUpdate === undefined)
          return { ok: false, code: 'invalid-spec', detail: 'Leaving the UPDATE queue is unavailable' }
        const deferred = await actions.deferQueuedUpdate(sessionId)
        return deferred.ok ? { ok: true, value: { sessionId, actionId: deferred.value.actionId } } : deferred
      }
      if (options?.excludeFromBackups !== undefined) {
        if (this.addBackupExcludePort === undefined)
          return { ok: false, code: 'invalid-spec', detail: 'Adding a backup exclude is unavailable' }
        const added = this.addBackupExcludePort(options.excludeFromBackups)
        if (!added.ok) return { ok: false, code: 'invalid-spec', detail: added.detail }
      }
      const mainCopy = await this.mainCopyOfPort(record)
      if (!mainCopy.ok) return mainCopy
      // Same-session duplicate UPDATE still refuses; another session's UPDATE on the same main copy queues behind it (D21, V18).
      if (record.svnAction?.kind === 'update-main' && SvnActionStages.running(record)
        && PathCompare.comparable(record.svnAction.root) === PathCompare.comparable(mainCopy.value))
        return { ok: false, code: 'merge-pending', detail: `An UPDATE of ${mainCopy.value} runs for session ${record.sessionId}; wait for it to end` }
      // A press starts the UPDATE whatever sessions work in the main copy: overlap protection keeps their
      // files' copies. `confirmLive` from older callers is accepted and no longer compared (Finish 072).
      const wait = requestedBy === 'window' && confirmLive === undefined && options?.excludeFromBackups === undefined
      const started = await actions.startUpdate(sessionId, mainCopy.value, requestedBy, wait)
      return started.ok
        ? { ok: true, value: { sessionId, actionId: started.value.actionId, ...started.value.queuedBehind === undefined ? {} : { queuedBehind: started.value.queuedBehind } } }
        : started
    })
  }

  async restoreBackup(sessionId: string, actionId?: string): Promise<SessionsOpResult<{ restored: string[]; skippedNewer: string[] }>> {
    return this.onQueuePort(async () => {
      const refusal = this.unreadable(sessionId)
      if (refusal !== undefined) return refusal
      const actions = await this.actionsPort()
      if (actions.restoreBackup === undefined)
        return { ok: false, code: 'invalid-spec', detail: 'Restoring saved changes is unavailable' }
      return actions.restoreBackup(sessionId, actionId)
    })
  }


  private unreadable(sessionId: string): { ok: false; code: 'invalid-spec'; detail: string } | undefined {
    const reason = this.recordsPort()?.get(sessionId)?.worktreeLifecycle?.unreadable
    return reason === undefined ? undefined : { ok: false, code: 'invalid-spec', detail: reason }
  }
}
