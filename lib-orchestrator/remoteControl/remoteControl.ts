import type { AgentAccounts } from '../agentAccounts/agentAccounts'
import { WorktreeVocabulary } from '../worktrees/worktreeViews'
import type { AgentTaskAnswerBy, AgentTaskCommand, AgentTaskEvent, AgentTaskInfo, AgentTaskOpResult, AgentTaskRefusalCode, AgentTaskState,
  AgentTaskToolAnswer, AgentTaskToolRequest } from '../agentTasks/agentTasksApi.types'
import type {
  CatalogCategoryDto,
  CategoryInfo,
  DeletePreview,
  DeleteReport,
  DisplayEntry,
  ProjectEntry,
  ProjectListResult,
  ProjectSessionsResult,
  ProjectsOpErrorCode,
  ProjectsOpResult,
  RelocationReport,
} from '../projectManager/projectManagerApi.types'
import type {
  HostDebugStatus,
  HostPingResult,
  HostStopWarnings,
  AutomationState,
  SessionColorName,
  SessionCreated,
  SessionCreateOrigin,
  SessionCreateSpec,
  SessionDetailsSaved,
  SessionDetailsUpdate,
  SessionErasure,
  SessionGroup,
  SessionHistoryOpenSpec,
  SessionHistoryReference,
  SessionInfo,
  SessionParentKind,
  SessionScriptRequest,
  SessionScriptStart,
  SessionScriptsReading,
  SessionSetupAgreement,
  SessionsOpErrorCode,
  SessionFinishPress,
  SessionsOpResult,
  SessionsSnapshot,
  SessionWorktreeDirectory,
  SessionWorktreePreview,
  SessionWorktreeState,
  SessionConflictDelegated,
  SessionConflictList,
  SessionConflictResolved,
  SessionConflictsResolved,
  SvnConflictDelegateRequest,
  SvnConflictResolveRequest,
  SvnConflictsResolveRequest,
  WorktreeResultDto,
  WorktreeResultsFilter,
} from '../sessionManager/sessionManagerApi.types'
import { SessionTitle } from '../sessionManager/records/sessionTitle'
import type { SessionUncommittedCounts } from '../sessionUncommitted/sessionUncommitted.types'
import { RemoteControlActivityLog } from './remoteControlActivityLog'
import type { RemoteControlFiles } from './remoteControlFiles'
import type { RemoteControlOperationStore } from './remoteControlOperationStore'
import { type RemoteControlCallContext, RemoteControlRegistry, type RemoteControlRunContext } from './remoteControlRegistry'
import { RemoteControlRequestValidation } from './remoteControlRequestValidation'
import { RemoteControlBodySchemas } from './remoteControlSchemas'
import type {
  RemoteControlAgentsDto,
  RemoteControlError,
  RemoteControlOperation,
  RemoteControlOperationMap,
  RemoteControlProjectCategoryDto,
  RemoteControlProjectsDto,
  RemoteControlRequestBody,
  RemoteControlResponse,
  RemoteControlResponseBody,
  RemoteControlSessionCandidate,
  RemoteControlSessionCreateDto,
  RemoteControlSessionSelector,
  RemoteControlStepResult,
  RemoteControlSystemIdentity,
  RemoteControlTabCommandDto,
  RemoteControlTabDto,
  RemoteControlTabOpenFileDto,
  RemoteControlTabOpenCommitDto,
  RemoteControlCommitPath,
  RemoteControlCommitStatusDto,
  RemoteControlTerminalPeekDto,
  RemoteControlTerminalSendDto,
  RemoteControlTerminalDeliverDto,
  RemoteControlTerminalDeliverFailureData,
  RemoteControlTerminalDeliverInput,
  RemoteControlSessionTranscriptDto,
} from './remoteControlApi.types'
import { RemoteControlConst, RemoteControlDeliverConst } from './remoteControlProtocol'

export interface RemoteControlSystemPort {
  identity(): RemoteControlSystemIdentity
}

export interface RemoteControlProjectsPort {
  listCategories(): Promise<CategoryInfo[]>
  listProjects(
    categoryId: string,
    options?: { sort?: 'alpha' | 'recent'; fresh?: boolean },
  ): Promise<ProjectsOpResult<ProjectListResult>>
  getConfig(): Promise<ProjectsOpResult<CatalogCategoryDto[]>>
  saveConfig(categories: readonly CatalogCategoryDto[]): Promise<ProjectsOpResult>
  listProjectSessions(categoryId: string, projectName: string): Promise<ProjectsOpResult<ProjectSessionsResult>>
  createProject(categoryId: string, name: string, options?: { virtualFolderPrefix?: string }): Promise<ProjectsOpResult<ProjectEntry>>
  renameProject(categoryId: string, oldName: string, newName: string): Promise<ProjectsOpResult<RelocationReport>>
  moveProjectPrefix(categoryId: string, name: string, targetPrefix: string | null): Promise<ProjectsOpResult<RelocationReport>>
  archiveProject(categoryId: string, name: string): Promise<ProjectsOpResult<RelocationReport>>
  previewDelete(categoryId: string, name: string): Promise<ProjectsOpResult<DeletePreview>>
  executeDelete(token: string): Promise<ProjectsOpResult<DeleteReport>>
}

export interface RemoteControlSessionsPort {
  snapshot(): SessionsSnapshot
  notifies(filter: { sessionId?: string }): Promise<SessionsOpResult<RemoteControlResponseBody<'sessions.notifies'>>>
  children(sessionId: string): Promise<SessionsOpResult<RemoteControlResponseBody<'sessions.children'>>>
  createSession(spec: SessionCreateSpec, origin?: SessionCreateOrigin): Promise<SessionsOpResult<SessionCreated>>
  reopenSession(sessionId: string): Promise<SessionsOpResult>
  finalizeSession(sessionId: string, options?: { expect?: 'stop'; acknowledgeSetup?: string }): Promise<SessionsOpResult>
  removeSession(sessionId: string): Promise<SessionsOpResult>
  /** Whether an archived record exists for `sessionId` (so finalize -> close/remove/purge succeeds after auto-archive). */
  hasArchivedSession?(sessionId: string): boolean
  /** Remove, then erase what this computer keeps of the session's conversation. */
  eraseSession?(sessionId: string): Promise<SessionsOpResult<SessionErasure>>
  discardWorktree(sessionId: string): Promise<SessionsOpResult>
  /** A press of the Finish dialog on an SVN worktree; Discard only on a Git one. */
  finishWorktreeSession(sessionId: string, press: SessionFinishPress): Promise<SessionsOpResult<{ sessionId: string; actionId: string | null; joined?: true }>>
  /** UPDATE of the main copy of a landed row, or of the session's own main copy. */
  updateMain(sessionId: string, confirmLive: readonly string[] | undefined, requestedBy: SessionFinishPress['requestedBy'], keepWaiting?: true, options?: { deferQueued?: true; excludeFromBackups?: string })
    : Promise<SessionsOpResult<{ sessionId: string; actionId: string; queuedBehind?: string }>>
  /** Restores saved main-copy edits from a recorded UPDATE backup without overwriting newer edits (D22). */
  restoreBackup?(sessionId: string, actionId?: string): Promise<SessionsOpResult<{ restored: string[]; skippedNewer: string[] }>>
  /** Accepts an unproven landed row without proving it in the main copy (D23, S13). */
  acceptLanded?(sessionId: string): Promise<SessionsOpResult<{ sessionId: string; landing: 'accepted' }>>
  /** Deletes an excluded-only leftover of a deleted landed path after re-proving it removable (D23, S13). */
  deleteLeftover?(sessionId: string, path: string, confirm: readonly string[]): Promise<SessionsOpResult<{ sessionId: string; deleted: string }>>
  /** Retired review endpoint retained for callers that predate Session actions. */
  worktreeResults(filter: WorktreeResultsFilter): Promise<SessionsOpResult<{ results: WorktreeResultDto[] }>>
  acknowledgeWorktreeResult(actionId: string): Promise<SessionsOpResult<{ actionId: string }>>
  /** A worker's commit message, kept for its review; nothing opens. */
  proposeCommit(sessionId: string, message: string, directory?: string, actions?: readonly unknown[], ending?: import('../worktrees/worktreeExecution').FinishEnding)
    : Promise<SessionsOpResult<{ scopeRoot: string; findings?: string[] }>>
  retrySetup(sessionId: string, acknowledgeSetup?: string): Promise<SessionsOpResult>
  requestWorktreeCleanup(sessionId: string): Promise<SessionsOpResult>
  forkSession(sessionId: string, options?: { name?: string }): Promise<SessionsOpResult<{ sessionId: string; tabTitle: string }>>
  switchAccount?(sessionId: string, accountId: string): Promise<SessionsOpResult>
  restartSession(sessionId: string): Promise<SessionsOpResult>
  adoptOrphan(runtimeSessionId: string): Promise<SessionsOpResult>
  sessionReference(sessionId: string): Promise<SessionsOpResult<{ text: string }>>
  historyReferences(directory: SessionHistoryOpenSpec['directory']): Promise<SessionsOpResult<{ references: SessionHistoryReference[] }>>
  openHistorySession(spec: SessionHistoryOpenSpec): Promise<SessionsOpResult<{ sessionId: string; tabTitle: string }>>
  nextSessionNumber(projectPath: string): Promise<SessionsOpResult<{ token: string }>>
  allocateSessionNumber(projectPath: string): Promise<SessionsOpResult<{ token: string }>>
  worktreePreview(directory: SessionWorktreeDirectory): Promise<SessionsOpResult<SessionWorktreePreview>>
  worktreeOf(sessionId: string): Promise<SessionsOpResult<SessionWorktreeState>>
  /** The full conflict list of an SVN action; a run of the action answers its parent's. */
  syncWorktreeSession?(sessionId: string): Promise<SessionsOpResult<import('../sessionManager/sessionManagerApi.types').SessionWorktreeSyncResult>>
  conflictsOf(sessionId: string): Promise<SessionsOpResult<SessionConflictList>>
  resolveConflict(sessionId: string, request: SvnConflictResolveRequest): Promise<SessionsOpResult<SessionConflictResolved>>
  /** One option for several paths; absent where the composition predates it. */
  resolveConflicts?(sessionId: string, request: SvnConflictsResolveRequest): Promise<SessionsOpResult<SessionConflictsResolved>>
  /** Person delegates one conflict occurrence to the session agent (Let agent decide). */
  delegateConflict?(sessionId: string, request: SvnConflictDelegateRequest): Promise<SessionsOpResult<SessionConflictDelegated>>
  /** A visible helper terminal in the worktree of a waiting SVN action, briefed on why it waits. */
  solveWithAgent(sessionId: string): Promise<SessionsOpResult<SessionCreated>>
  /** Records the linked Solve-with-agent helper terminal's answers and repeats the waiting step when safe. */
  reportWaitHelper?(sessionId: string, request: import('../sessionManager/sessionManagerApi.types').SvnWaitHelperReportRequest): Promise<SessionsOpResult<import('../sessionManager/sessionManagerApi.types').SvnWaitHelperReportResult>>
  /** The window's Finish of a main-copy agent session, or a press in its Session actions section. */
  finishMainSession?(sessionId: string, choice?: import('../sessionManager/sessionManagerApi.types').SessionMainFinishChoice)
    : Promise<SessionsOpResult<{ sessionId: string; outcome: import('../sessionManager/sessionManagerApi.types').SessionMainFinishOutcome }>>
  retryContinuation?(sessionId: string): Promise<SessionsOpResult>
  startLinkedContinuation?(sessionId: string): Promise<SessionsOpResult<SessionCreated>>
  /** Ends a Finish that has published nothing yet; the worktree and its worker go on. */
  backToWork(sessionId: string, requestedBy: SessionFinishPress['requestedBy'], confirmStoppedRunId?: string): Promise<SessionsOpResult<{ sessionId: string; actionId: string | null }>>
  /** A requested run or service: a shell command for a running session, as its child. */
  runScript(parentId: string, request: SessionScriptRequest): Promise<SessionsOpResult<SessionScriptStart>>
  /** Stop one running inner run of this session. */
  stopScriptRun(parentId: string, runId: string): Promise<SessionsOpResult>
  scriptsOf(parentId: string, runId?: string): Promise<SessionsOpResult<SessionScriptsReading>>
  clearActions(sessionId: string): Promise<SessionsOpResult>
  /**
   * The same setter the details dialog uses. It is on the sessions port and the group beside it is
   * not, because a colour lives on the session RECORD, which this library owns, while a group lives
   * in the client's own state.
   */
  setSessionColor(sessionId: string, color: SessionColorName | null): Promise<SessionsOpResult>
  /** A bot's state of the session; `null` clears it. `changed` is false for a repeated write. */
  setAutomationState(sessionId: string, state: AutomationState | null): Promise<SessionsOpResult<{ changed: boolean }>>
  /** Set, change or clear a session's parent link after creation; `null` clears it. */
  setSessionParent(sessionId: string, parent: { sessionId: string; kind: SessionParentKind } | null): Promise<SessionsOpResult<{ changed: boolean }>>
  /**
   * The details dialog's Save, of which this library asks for one field: the note. The whole method
   * rather than a note-only one, because it is the production contract the client already holds and
   * a second entry point into the same record write would be a second set of rules about it.
   */
  setSessionDetails(
    sessionId: string,
    update: SessionDetailsUpdate,
  ): Promise<SessionsOpResult<SessionDetailsSaved>>
}

/**
 * Where a created session is filed in the sessions tree. A port rather than a method on the sessions
 * port beside it, because the assignment is not the session manager's: the client keeps it in its
 * own state, keyed by terminal target, and keys projects and categories the same way. The library
 * knows only that a group can be named at create and has to land somewhere.
 *
 * Reads use the current assignment cache. Writes may cross the shell boundary asynchronously;
 * synchronous return values remain supported for existing embedders.
 */
export interface RemoteControlSessionGroupsPort {
  /** Absent on older embedders; omission must not be presented as the default group list. */
  definitions?(): readonly import('../sessionManager/sessionGroups').SessionGroupDefinition[]
  read(sessions: readonly SessionInfo[]): ReadonlyMap<string, SessionGroup | null>
  assign(sessionId: string, group: SessionGroup): RemoteControlStepResult<{ group: SessionGroup }> | Promise<RemoteControlStepResult<{ group: SessionGroup }>>
  /** A fork keeps the section its parent was put in by hand. */
  inherit(parentSessionId: string, sessionId: string): void | Promise<void>
}

/** The Host as the session manager reaches it: its state, a timed hello, and the explicit actions. */
export interface RemoteControlHostPort {
  debugStatus(): HostDebugStatus
  pingHost(): Promise<HostPingResult>
  startHost(): Promise<SessionsOpResult>
  restartHost(expectedHostInstanceId: string): Promise<SessionsOpResult<HostStopWarnings>>
  stopHost(expectedHostInstanceId: string): Promise<SessionsOpResult<HostStopWarnings>>
}

/**
 * Who asked for a tab: a person clicking in a window has it in front at once, anything else waits
 * until the person in front of this computer stops typing.
 */
export type RemoteControlTabRequester = 'person' | 'agent'

export interface RemoteControlTabsPort {
  commitStatus?(commitSessionId: string): RemoteControlStepResult<RemoteControlCommitStatusDto>
  cancelCommit?(commitSessionId: string): Promise<RemoteControlStepResult<RemoteControlCommitStatusDto>>
  openCommit(sessionId: string, tabTitle: string, vcs: 'svn' | 'git', scope: string | null,
    proposal: string | null, options: { paths?: readonly RemoteControlCommitPath[]; intentId?: string; fresh?: true; wakeOnClose?: true }): Promise<RemoteControlStepResult<RemoteControlTabOpenCommitDto>>
  list(): Promise<readonly RemoteControlTabDto[]>
  open(sessionId: string, tabTitle: string, requestedBy: RemoteControlTabRequester): Promise<RemoteControlStepResult<RemoteControlTabCommandDto>>
  openFile(
    sessionId: string,
    tabTitle: string,
    path: string,
    intentId?: string,
  ): Promise<RemoteControlStepResult<RemoteControlTabOpenFileDto>>
  focus(panelId: string): Promise<RemoteControlStepResult<RemoteControlTabCommandDto>>
  close(panelId: string): Promise<RemoteControlStepResult<RemoteControlTabCommandDto>>
}

export interface RemoteControlTerminalPort {
  peek(
    sessionId: string,
    options: { cols?: number; rows?: number; timeoutMs?: number },
  ): Promise<RemoteControlStepResult<RemoteControlTerminalPeekDto>>
  send(
    sessionId: string,
    text: string,
    options: { enter: boolean; timeoutMs?: number },
  ): Promise<RemoteControlStepResult<RemoteControlTerminalSendDto>>
  deliver(
    sessionId: string,
    text: string,
    options: RemoteControlTerminalDeliverOptions,
    proof: RemoteControlTerminalDeliverProofPort,
  ): Promise<RemoteControlStepResult<RemoteControlTerminalDeliverDto>>
}

export interface RemoteControlTerminalDeliverOptions {
  input: RemoteControlTerminalDeliverInput
  readyTimeoutMs: number
  submitTimeoutMs: number
  /** Absent means false: Enter, exactly as before the option existed. */
  queue?: boolean
}

/** The target session's transcript, which the submit phase reads for its strongest proof. */
export interface RemoteControlTerminalDeliverProofPort {
  transcript(): Promise<RemoteControlSessionTranscriptDto['reading']>
}

export interface RemoteControlTranscriptPort {
  read(sessionId: string): Promise<RemoteControlSessionTranscriptDto['reading']>
}

/**
 * What THIS computer can start an agent on, answered from its own settings and its own catalog. A
 * controller composes the model offer out of this rather than out of its own list, which would
 * describe the wrong machine's CLI versions. It carries no secret: what a person may choose, and
 * what this computer has chosen.
 */
export interface RemoteControlAgentsPort {
  describe(): RemoteControlAgentsDto
}

/** The agent tasks of this computer (D17); without it every task operation answers `unavailable`. */
export interface RemoteControlAgentTasksPort {
  list(): { tasks: AgentTaskInfo[] }
  read(taskId: string, afterSeq: number): Promise<{ info: AgentTaskInfo; events: AgentTaskEvent[] } | null>
  command(taskId: string, command: AgentTaskCommand, by: AgentTaskAnswerBy): Promise<AgentTaskOpResult<{ state: AgentTaskState }>>
  /** The hand-off terminal's session (D13); a window caller is also shown its tab. */
  openInTerminal(taskId: string, by: AgentTaskAnswerBy): Promise<AgentTaskOpResult<{ sessionId: string }>>
  tool(request: AgentTaskToolRequest): Promise<AgentTaskToolAnswer>
  /** Whether a task holds the id: Solve with agent answers a task id where a session id stood (V14). Absent: none does. */
  holds?(taskId: string): boolean
  /** The task's pane in its parent session's split, as a tab open; absent where no window shows panes. */
  openPane?(taskId: string, intentId: string): Promise<RemoteControlStepResult<RemoteControlTabCommandDto>>
}

export type { RemoteControlCallContext, RemoteControlRunContext } from './remoteControlRegistry'

export interface RemoteControlDeps {
  perf?: import('../perfMonitor/perfSpans').PerfSpans
  onRegistered?(name: string): void
  accounts?: Pick<AgentAccounts, 'list' | 'exists'>
  system: RemoteControlSystemPort
  projects: RemoteControlProjectsPort
  sessions: RemoteControlSessionsPort
  host: RemoteControlHostPort
  groups: RemoteControlSessionGroupsPort
  tabs: RemoteControlTabsPort
  terminal: RemoteControlTerminalPort
  transcript: RemoteControlTranscriptPort
  agents: RemoteControlAgentsPort
  agentTasks?: RemoteControlAgentTasksPort
  /** The source half of `files pull`; without it both file operations answer `unavailable`. */
  files?: Pick<RemoteControlFiles, 'list' | 'read'>
  /** Per-session uncommitted claim counts for `sessions.list`; omitted for sessions not yet decided. */
  uncommittedCounts?: () => Readonly<Record<string, SessionUncommittedCounts>>
  onError: (message: string) => void
  operationStore?: RemoteControlOperationStore
}

/**
 * The protocol's operations, registered into the one registry every caller goes through. The client
 * adds its own operations to `registry` at composition; this class names none of them.
 */
export class RemoteControl {
  readonly registry: RemoteControlRegistry
  readonly activity = new RemoteControlActivityLog()

  constructor(private readonly deps: RemoteControlDeps) {
    this.registry = new RemoteControlRegistry({
      perf: deps.perf, onRegistered: deps.onRegistered,
      onError: deps.onError,
      ...(deps.operationStore === undefined ? {} : { operationStore: deps.operationStore }),
      onWritten: (operation, context, body) => this.activity.publish('operation.completed', {
        operation,
        callerKind: context.callerKind,
        ...RemoteControl.sessionOf(body),
      }),
    })
    this.registerProtocol()
  }

  async execute(input: unknown, context: RemoteControlCallContext): Promise<RemoteControlResponse> {
    return await this.registry.execute(input, context) as RemoteControlResponse
  }

  /** What the client registered beside the protocol, for the descriptor's `registryOperations`. */
  clientOperations(): string[] {
    const protocol: readonly string[] = [...RemoteControlConst.descriptorOperations, ...RemoteControlConst.optionalOperations]
    return this.registry.names().filter((name) => !protocol.includes(name))
  }

  private registerProtocol(): void {
    const op = this.registry.registrar<RemoteControlOperationMap>()
    const kindOf = (name: RemoteControlOperation): 'read' | 'write' =>
      RemoteControlRequestValidation.isMutating(name) ? 'write' : 'read'
    const define = <K extends RemoteControlOperation>(
      name: K,
      description: string,
      run: (body: RemoteControlRequestBody<K>, context: RemoteControlRunContext) =>
        Promise<RemoteControlStepResult<RemoteControlResponseBody<K>>>,
    ): void => op(name, { kind: kindOf(name), description, input: RemoteControlBodySchemas[name], run })
    const bySession = <K extends RemoteControlOperation>(
      name: K,
      description: string,
      run: (session: SessionInfo, body: RemoteControlRequestBody<K>, context: RemoteControlRunContext) =>
        Promise<RemoteControlStepResult<RemoteControlResponseBody<K>>>,
    ): void => define(name, description, async (body, context) => {
      const session = this.session((body as { session: RemoteControlSessionSelector }).session)
      if (!session.ok) return session
      return run(session.value, body, context)
    })

    define('system.hello', 'Who answers, the protocol, and the operations this caller may use.', async (_body, context) =>
      RemoteControl.success({
        ...this.deps.system.identity(),
        protocol: RemoteControlConst.protocol,
        operations: RemoteControlConst.operations.filter((operation) => context.allowedOperations.includes(operation)),
        optionalOperations: RemoteControlConst.optionalOperations.filter((operation) => context.allowedOperations.includes(operation)),
      }))
    define('system.status', 'Counts of sessions and tabs, the Host state and the revision of the sessions snapshot.', async () => {
      const snapshot = this.deps.sessions.snapshot()
      const tabs = await this.deps.tabs.list()
      return RemoteControl.success({
        identity: this.deps.system.identity(),
        sessions: {
          revision: snapshot.revision,
          reconciled: snapshot.reconciled,
          count: snapshot.sessions.length,
          host: snapshot.host,
        },
        tabs: { count: tabs.length },
      })
    })
    define('system.operations', 'Every operation with its kind, description and the JSON Schema of its body.', async (_body, context) =>
      RemoteControl.success({
        operations: this.registry.catalog().filter((entry) => context.allowedOperations.includes(entry.name)),
      }))
    define('system.calls', 'The latest 100 calls of every caller, the window included, oldest first.', async () =>
      RemoteControl.success({ calls: this.registry.latestCalls() }))
    define('system.events', 'The activity log after `after`, waiting at most `waitMs` (up to 30000) for a first entry.', async (body) =>
      RemoteControl.success(await this.activity.read(body.after, body.waitMs ?? 0)))
    define('projects.list', 'The catalog categories and the projects of each, or of one category.', async (body) =>
      this.projectsList(body.categoryId, body.sort))
    define('projects.config', "The catalog's roots as the settings edit them.", async () =>
      RemoteControl.projectsOutcome(await this.deps.projects.getConfig()))
    define('projects.saveConfig', "Replace the catalog's roots; every other section of the config stays.", async (body) =>
      RemoteControl.projectsOutcome(await this.deps.projects.saveConfig(body.categories), () => ({})))
    define('projects.categories', 'The categories of the catalog and whether each root is reachable.', async () =>
      RemoteControl.success(await this.deps.projects.listCategories()))
    define('projects.listing', "One category's projects with its groups, as the launcher draws them.", async (body) =>
      RemoteControl.projectsOutcome(await this.deps.projects.listProjects(body.categoryId, { sort: body.sort, fresh: body.fresh })))
    define('projects.sessions', 'The provider conversations of one project.', async (body) =>
      RemoteControl.projectsOutcome(await this.deps.projects.listProjectSessions(body.categoryId, body.projectName)))
    define('projects.create', 'Create a project directory in a category, optionally under a virtual folder.', async (body) =>
      RemoteControl.projectsOutcome(await this.deps.projects.createProject(
        body.categoryId,
        body.name,
        body.virtualFolderPrefix === null ? undefined : { virtualFolderPrefix: body.virtualFolderPrefix },
      )))
    define('projects.rename', 'Rename a project and carry its Claude and Codex history along.', async (body) =>
      RemoteControl.projectsOutcome(await this.deps.projects.renameProject(body.categoryId, body.oldName, body.newName)))
    define('projects.movePrefix', 'Move a project under another virtual folder, or to the root with null.', async (body) =>
      RemoteControl.projectsOutcome(await this.deps.projects.moveProjectPrefix(body.categoryId, body.name, body.targetPrefix)))
    define('projects.archive', "Move a project into its category's archive.", async (body) =>
      RemoteControl.projectsOutcome(await this.deps.projects.archiveProject(body.categoryId, body.name)))
    define('projects.deletePreview', 'What a delete would remove, and the token that alone confirms it.', async (body) =>
      RemoteControl.projectsOutcome(await this.deps.projects.previewDelete(body.categoryId, body.name)))
    define('projects.delete', "Delete a project and its histories, named by a preview's token.", async (body) =>
      RemoteControl.projectsOutcome(await this.deps.projects.executeDelete(body.token)))
    define('sessions.list', 'The sessions snapshot, each session with its group.', async (_body, context) => {
      const snapshot = this.deps.sessions.snapshot()
      const groups = this.deps.groups.read(snapshot.sessions)
      const uncommitted = this.deps.uncommittedCounts?.()
      // Ended sessions are never pruned; with them the answer outgrew the 1 MiB peer frame, and a frame
      // too large to seal closes the whole connection.
      const sessions = context.callerKind === 'remote-peer'
        ? snapshot.sessions.filter((session) => session.life !== 'ended')
        : snapshot.sessions
      return RemoteControl.success({
        ...snapshot,
        ...(this.deps.groups.definitions === undefined ? {} : { sessionGroups: this.deps.groups.definitions() }),
        sessions: sessions.map((session) => {
          const counts = uncommitted?.[session.sessionId]
          return {
            ...session,
            group: groups.get(session.sessionId) ?? null,
            callerOperationId: session.callerOperationId ?? null,
            ...(counts === undefined ? {} : { uncommitted: { files: counts.files, outsideAidocs: counts.outsideAidocs } }),
          }
        }),
      })
    })
    define('sessions.create', 'Create a session; optionally open its tab and file it under a group.', async (body, context) => {
      const account = body.spec.agent?.accountId === undefined ? body.spec.account
        : { agentId: body.spec.agent.agentId, accountId: body.spec.agent.accountId }
      if (account && !(account.agentId === 'claude' || account.agentId === 'codex'
        ? this.deps.accounts?.exists(account.agentId, account.accountId)
        : account.accountId === 'main'))
        return RemoteControl.sessionError({ ok: false, code: 'invalid-spec', detail: 'account not found' })
      if (body.spec.notify !== undefined && context.callerKind === 'remote-peer')
        return RemoteControl.error('forbidden', 'Session notify is local only')
      const openTab = body.openTab === true
      /*
       * Opening the tab IS `tabs.open`, whoever asks for it. A peer granted `control:sessions.create`
       * and nothing else got the tab for free through this flag, and the only thing that ever
       * objected was the CLI's own argument parser - which a peer never goes through. Refused before
       * the session is created, so a request that may not open a tab leaves nothing behind either.
       */
      if (openTab && !context.allowedOperations.includes('tabs.open'))
        return RemoteControl.error('forbidden', `tabs.open is not allowed for ${context.callerKind}`)
      const origin = context.operationId === null ? undefined : { callerOperationId: context.operationId }
      const spec = context.callerKind === 'remote-peer' && body.spec.worktree !== undefined
        ? { ...body.spec, acknowledgeSetup: undefined, deferSetupAgreement: true as const } : body.spec
      return this.sessionCreate(spec, openTab ? RemoteControl.tabRequesterOf(context) : null, body.group, origin)
    })
    bySession('sessions.reopen', 'Start an ended session again in its own conversation.', async (session) =>
      this.sessionMutation(session.sessionId, () => this.deps.sessions.reopenSession(session.sessionId)))
    bySession('sessions.finalize', "Do the next Finish step: stop a running session, or finish an ended session's worktree.", async (session, body, context) => {
      if (context.callerKind === 'remote-peer' && body.acknowledgeSetup !== undefined)
        return RemoteControl.error('forbidden', 'Approve setup commands through the source Session actions view')
      const result = await this.deps.sessions.finalizeSession(session.sessionId, {
        ...(body.expect === undefined ? {} : { expect: body.expect }),
        ...(body.acknowledgeSetup === undefined ? {} : { acknowledgeSetup: body.acknowledgeSetup }),
      })
      // The next step is not what the caller expected: its request conflicts with the session's state.
      if (!result.ok && result.code === 'live-refused')
        return RemoteControl.error('conflict', result.detail, { sourceCode: result.code })
      if (!result.ok) return RemoteControl.sessionError(result)
      return RemoteControl.success({ sessionId: session.sessionId })
    })
    bySession('sessions.worktree', "One session's worktree, its finish, its last outcome, its cleanup and its commit receipts.", async (session) => {
      const state = await this.deps.sessions.worktreeOf(session.sessionId)
      if (!state.ok) return RemoteControl.sessionError(state)
      return RemoteControl.success(state.value)
    })
    bySession('sessions.sync', 'Sync an SVN worktree to HEAD and return its conflicts in this call.', async (session) => {
      if (this.deps.sessions.syncWorktreeSession === undefined) return RemoteControl.error('unavailable', 'Worktree sync is unavailable')
      const result = await this.deps.sessions.syncWorktreeSession(session.sessionId)
      return result.ok ? RemoteControl.success(result.value) : RemoteControl.sessionError(result)
    })
    bySession('sessions.conflicts', "The full conflict list of a session's SVN action: summary, and each path's description, state and options.", async (session) => {
      const list = await this.deps.sessions.conflictsOf(session.sessionId)
      if (!list.ok) return RemoteControl.sessionError(list)
      return RemoteControl.success(list.value)
    })
    bySession('sessions.resolveConflict', 'Settle one conflicted path of a waiting SVN Finish or main-copy UPDATE with an option it admits; Jamat saves, runs and journals it.', async (session, body, context) => {
      if (context.callerKind === 'remote-peer' && body.confirm === true)
        return RemoteControl.error('forbidden', 'Confirm conflict choices through the source Session actions view')
      const result = await this.deps.sessions.resolveConflict(session.sessionId, {
        path: body.path,
        ...body.kind === undefined ? {} : { kind: body.kind },
        ...body.occurrenceId === undefined ? {} : { occurrenceId: body.occurrenceId },
        option: body.option,
        confirm: body.confirm === true,
        requestedBy: RemoteControl.requestedByOf(context),
      })
      if (!result.ok) return RemoteControl.worktreeRefusal(result)
      return RemoteControl.success(result.value)
    })
    bySession('sessions.resolveConflicts', 'Settle several conflicted paths of a waiting SVN Finish or main-copy UPDATE with one option, or every open path; each is checked first, then settled as sessions.resolveConflict settles it.', async (session, body, context) => {
      if (context.callerKind === 'remote-peer') return RemoteControl.error('forbidden', 'Settling several conflicts at once is local only')
      if (this.deps.sessions.resolveConflicts === undefined) return RemoteControl.error('unavailable', 'Settling several conflicts at once is unavailable')
      const result = await this.deps.sessions.resolveConflicts(session.sessionId, {
        paths: body.paths,
        ...body.kind === undefined ? {} : { kind: body.kind },
        option: body.option,
        ...body.confirm === true ? { confirm: true } : {},
        requestedBy: RemoteControl.requestedByOf(context),
      })
      if (!result.ok) return RemoteControl.worktreeRefusal(result)
      return RemoteControl.success(result.value)
    })
    bySession('sessions.delegateConflict', 'Delegate one open conflict of an SVN Finish to the session agent (Let agent decide), authorizing any admitted option including keep-mine. Local window only.', async (session, body, context) => {
      if (context.callerKind !== 'window')
        return RemoteControl.error('forbidden', 'Only the person in the Jamat window can delegate a conflict to the agent')
      if (this.deps.sessions.delegateConflict === undefined)
        return RemoteControl.error('unavailable', 'Delegating conflicts to the agent is unavailable')
      const result = await this.deps.sessions.delegateConflict(session.sessionId, {
        path: body.path,
        ...body.kind === undefined ? {} : { kind: body.kind },
        requestedBy: RemoteControl.requestedByOf(context),
      })
      if (!result.ok) return RemoteControl.worktreeRefusal(result)
      return RemoteControl.success(result.value)
    })
    bySession('sessions.solveWithAgent', 'Open a visible helper terminal in the worktree of a waiting SVN Finish, Discard or failed UPDATE resolver (or reopen the live helper terminal), briefed on why it waits.', async (session, _body, context) => {
      if (context.callerKind === 'remote-peer') return RemoteControl.error('forbidden', `${WorktreeVocabulary.fixWithHelperConst} is local only`)
      const created = await this.deps.sessions.solveWithAgent(session.sessionId)
      if (!created.ok) return RemoteControl.sessionError(created)
      const { sessionId, tabTitle } = created.value
      return RemoteControl.success({ sessionId, tabTitle, tabOpen: await this.solveOpen(sessionId, tabTitle, context) })
    })
    bySession('sessions.reportWaitHelper', 'Record the Solve-with-agent helper terminal answers and repeat the waiting Finish step when safe.', async (session, body, context) => {
      if (context.callerKind === 'remote-peer') return RemoteControl.error('forbidden', `Reporting ${WorktreeVocabulary.fixWithHelperConst} completion is local only`)
      if (this.deps.sessions.reportWaitHelper === undefined)
        return RemoteControl.error('unavailable', `Reporting ${WorktreeVocabulary.fixWithHelperConst} completion is unavailable`)
      const result = await this.deps.sessions.reportWaitHelper(session.sessionId, {
        helperSessionId: body.helperSessionId,
        actionId: body.actionId,
        waitAt: body.waitAt,
        cause: body.cause,
        changed: body.changed,
        nextPress: body.nextPress,
        avoidance: body.avoidance,
      })
      if (!result.ok) return RemoteControl.worktreeRefusal(result)
      return RemoteControl.success(result.value)
    })
    define('sessions.remove', 'Close an ended session row from the Sessions tree (archiving agent conversations into History), with its SVN worktree when nothing is left in it; changes keep both. erase: true permanently purges the agent conversation and Jamat files of the session on this computer.', async (body, context) => {
      const resolved = this.session(body.session)
      let sessionId: string
      if (resolved.ok) sessionId = resolved.value.sessionId
      else if (resolved.error.code === 'not-found' && body.session.kind === 'sessionId'
        && this.deps.sessions.hasArchivedSession?.(body.session.sessionId) === true)
        sessionId = body.session.sessionId
      else return resolved
      if (body.erase === true) {
        if (context.callerKind === 'remote-peer') return RemoteControl.error('forbidden', 'Erasing a session is local only')
        if (this.deps.sessions.eraseSession === undefined) return RemoteControl.error('unavailable', 'Erasing a session is unavailable')
        const erased = await this.deps.sessions.eraseSession(sessionId)
        if (!erased.ok && (erased.code === 'live-refused' || erased.code === 'dirty' || erased.code === 'locked'))
          return RemoteControl.error('conflict', erased.detail, { sourceCode: erased.code })
        if (!erased.ok) return RemoteControl.sessionError(erased)
        return RemoteControl.success({ sessionId, erasure: erased.value })
      }
      const result = await this.deps.sessions.removeSession(sessionId)
      /*
       * A live runtime is a conflict with the caller's request, not a failure of it: the caller
       * stops or finalizes the session first. It is never stopped here on the caller's behalf. An SVN
       * worktree with changes, or one a process holds, is the same kind of conflict.
       */
      if (!result.ok && (result.code === 'live-refused' || result.code === 'dirty' || result.code === 'locked'))
        return RemoteControl.error('conflict', result.detail, { sourceCode: result.code })
      if (!result.ok) return RemoteControl.sessionError(result)
      return RemoteControl.success({ sessionId })
    })
    bySession('sessions.discardWorktree', 'The Finish Discard: the worktree goes with its uncommitted work, nothing is brought home.', async (session) =>
      this.worktreeMutation(session.sessionId, () => this.deps.sessions.discardWorktree(session.sessionId)))
    bySession('sessions.cleanupWorktree', 'Remove an SVN worktree once its session ended, judged at the next pass; changes keep it.', async (session) =>
      this.worktreeMutation(session.sessionId, () => this.deps.sessions.requestWorktreeCleanup(session.sessionId)))
    bySession('sessions.finishWorktree', 'Finish an SVN or Git worktree through Changes, or Keep or Discard it. Dirty nonwindow requests wait for review.', async (session, body, context) => {
      if (context.callerKind === 'remote-peer' && (body.acknowledgeSetup !== undefined || body.selection !== undefined || body.message !== undefined || body.confirmWorking === true || body.stopHolders !== undefined || body.confirmUnpublished !== undefined || body.dropExternalEdits !== undefined || body.choice === 'remove' || body.keepWorktree === true || body.ending !== undefined || body.overrideChecks === true || body.reviewCorrection === true || body.confirmEnvironment === true))
        return RemoteControl.error('forbidden', 'Approve Finish through the source review in Session actions')
      const ending = body.ending ?? (body.keepWorktree === true ? 'keep' as const : undefined)
      const result = await this.deps.sessions.finishWorktreeSession(session.sessionId, {
        choice: body.choice,
        ...(body.acknowledgeSetup === undefined ? {} : { acknowledgeSetup: body.acknowledgeSetup }),
        ...(body.selection === undefined ? {} : { selection: body.selection }),
        ...(body.message === undefined ? {} : { message: body.message }),
        ...(body.messageSource === undefined ? {} : { messageSource: body.messageSource }),
        ...(body.acknowledgedFindings === undefined ? {} : { acknowledgedFindings: body.acknowledgedFindings }),
        ...(body.repositories === undefined ? {} : { repositories: body.repositories }),
        ...(body.confirmWorking === undefined ? {} : { confirmWorking: body.confirmWorking }),
        ...(body.stopHolders === undefined ? {} : { stopHolders: body.stopHolders }),
        ...(body.confirmUnpublished === undefined ? {} : { confirmUnpublished: body.confirmUnpublished }),
        ...(ending === undefined ? {} : { ending }),
        ...(body.reviewCorrection === undefined ? {} : { reviewCorrection: body.reviewCorrection }),
        ...(body.overrideChecks === undefined ? {} : { overrideChecks: body.overrideChecks }),
        ...(body.refreshPreparation === undefined ? {} : { refreshPreparation: body.refreshPreparation }),
        ...(body.confirmEnvironment === undefined ? {} : { confirmEnvironment: body.confirmEnvironment }),
        ...(body.repairLock === undefined ? {} : { repairLock: body.repairLock }),
        ...(body.keepWaiting === undefined ? {} : { keepWaiting: body.keepWaiting }),
        ...(body.stopStep === undefined ? {} : { stopStep: body.stopStep }),
        ...(body.dropExternalEdits === undefined ? {} : { dropExternalEdits: body.dropExternalEdits }),
        ...(body.agent === undefined ? {} : { agent: body.agent }),
        ...(body.reviewVersion === undefined ? {} : { reviewVersion: body.reviewVersion }),
        ...(body.reason === undefined ? {} : { reason: body.reason }),
        requestedBy: RemoteControl.requestedByOf(context),
      })
      if (!result.ok) return RemoteControl.worktreeRefusal(result)
      const current = await this.deps.sessions.worktreeOf(session.sessionId)
      return RemoteControl.success({ ...result.value, ...(current.ok && current.value.worktreeView !== undefined
        ? { worktreeView: current.value.worktreeView } : {}) })
    })
    bySession('sessions.backToWork', 'End an SVN Finish that has published nothing yet; the worktree and its worker go on working.', async (session, body, context) => {
      const result = await this.deps.sessions.backToWork(session.sessionId, RemoteControl.requestedByOf(context), body.confirmStoppedRunId)
      if (!result.ok) return RemoteControl.worktreeRefusal(result)
      const current = await this.deps.sessions.worktreeOf(session.sessionId)
      return RemoteControl.success({ ...result.value, ...(current.ok && current.value.worktreeView !== undefined
        ? { worktreeView: current.value.worktreeView } : {}) })
    })
    bySession('sessions.finishMain', "Finish an agent session in a main copy: one with changes of its own waits in Session actions for Commit & close, Commit & continue, Close session or Back to work; a commit types the configured command into the session.", async (session, body, context) => {
      if (context.callerKind === 'remote-peer') return RemoteControl.error('forbidden', 'Finish of a main copy is local only')
      if (this.deps.sessions.finishMainSession === undefined) return RemoteControl.error('unavailable', 'Finish of a main copy is unavailable')
      const result = await this.deps.sessions.finishMainSession(session.sessionId, body.mainChoice)
      if (!result.ok && result.code === 'live-refused')
        return RemoteControl.error('conflict', result.detail, { sourceCode: result.code })
      if (!result.ok) return RemoteControl.sessionError(result)
      return RemoteControl.success(result.value)
    })
    bySession('sessions.retryContinuation', 'Retry a failed Continue-in-main-copy switch from its failed step.', async (session, _body, context) => {
      if (context.callerKind === 'remote-peer') return RemoteControl.error('forbidden', 'Continue in main copy is local only')
      if (this.deps.sessions.retryContinuation === undefined) return RemoteControl.error('unavailable', 'Continue in main copy is unavailable')
      const result = await this.deps.sessions.retryContinuation(session.sessionId)
      if (!result.ok) return RemoteControl.sessionError(result)
      return RemoteControl.success({ sessionId: session.sessionId })
    })
    bySession('sessions.startLinkedContinuation', 'Start a new linked main-copy session after a refused conversation move.', async (session, _body, context) => {
      if (context.callerKind === 'remote-peer') return RemoteControl.error('forbidden', 'Continue in main copy is local only')
      if (this.deps.sessions.startLinkedContinuation === undefined) return RemoteControl.error('unavailable', 'Continue in main copy is unavailable')
      const result = await this.deps.sessions.startLinkedContinuation(session.sessionId)
      if (!result.ok) return RemoteControl.sessionError(result)
      return RemoteControl.success({ sessionId: session.sessionId, createdSessionId: result.value.sessionId })
    })
    bySession('sessions.updateMain', 'UPDATE of the main copy a landed row was cut from, or a session works in, as visible runs of that session.', async (session, body, context) => {
      if (context.callerKind === 'remote-peer' && body.confirmLive !== undefined)
        return RemoteControl.error('forbidden', 'Confirm live sessions through the source Session actions view')
      const updateOptions = body.deferQueued === undefined && body.excludeFromBackups === undefined
        ? undefined
        : {
          ...body.deferQueued === undefined ? {} : { deferQueued: body.deferQueued },
          ...body.excludeFromBackups === undefined ? {} : { excludeFromBackups: body.excludeFromBackups },
        }
      const result = await this.deps.sessions.updateMain(session.sessionId, body.confirmLive, RemoteControl.requestedByOf(context), body.keepWaiting, updateOptions)
      if (!result.ok) return RemoteControl.worktreeRefusal(result)
      return RemoteControl.success(result.value)
    })
    bySession('sessions.restoreBackup', 'Restore saved main-copy edits from an UPDATE backup without overwriting files modified since the update.', async (session, body) => {
      if (this.deps.sessions.restoreBackup === undefined) return RemoteControl.error('unavailable', 'Restoring saved backups is unavailable')
      const result = await this.deps.sessions.restoreBackup(session.sessionId, body.actionId)
      if (!result.ok) return RemoteControl.worktreeRefusal(result)
      return RemoteControl.success(result.value)
    })
    bySession('sessions.acceptLanded', 'Accept an unproven landed row as published without proving it in the main copy.', async (session) => {
      if (this.deps.sessions.acceptLanded === undefined) return RemoteControl.error('unavailable', 'Accepting a landed row is unavailable')
      const result = await this.deps.sessions.acceptLanded(session.sessionId)
      if (!result.ok) return RemoteControl.worktreeRefusal(result)
      return RemoteControl.success(result.value)
    })
    bySession('sessions.deleteLeftover', 'Delete a confirmed excluded-only leftover of a deleted landed path in the main copy.', async (session, request) => {
      if (this.deps.sessions.deleteLeftover === undefined) return RemoteControl.error('unavailable', 'Deleting a leftover is unavailable')
      const result = await this.deps.sessions.deleteLeftover(session.sessionId, request.path, request.confirm)
      if (!result.ok) return RemoteControl.worktreeRefusal(result)
      return RemoteControl.success(result.value)
    })
    bySession('sessions.worktreeReview', "Retired worktree review endpoint; use Session actions and Changes.", async () => {
      return RemoteControl.worktreeRefusal({ ok: false, code: 'review-unavailable', detail: 'Worktree review runs are retired. Review the synced changes in Session actions.' })
    })
    define('sessions.notifies', 'Watched local sessions and their notification events.', async (body) =>
      RemoteControl.outcome(await this.deps.sessions.notifies(body)))
    define('sessions.children', 'Local sessions whose parent link names this session, with its kind and whether they share its project.', async (body) =>
      RemoteControl.outcome(await this.deps.sessions.children(body.sessionId)))
    bySession('sessions.parent', "Set, change or clear a session's parent link after creation; null clears it.", async (session, body) => {
      const result = await this.deps.sessions.setSessionParent(session.sessionId, body.parent)
      if (!result.ok) return RemoteControl.sessionError(result)
      const stored = this.session({ kind: 'sessionId', sessionId: session.sessionId })
      return RemoteControl.success({
        sessionId: session.sessionId,
        parent: stored.ok ? stored.value.parent ?? null : null,
      })
    })
    define('sessions.worktreeResults', 'How SVN worktrees ended, also of removed sessions, by tag, session or not yet acknowledged.', async (body) =>
      RemoteControl.outcome(await this.deps.sessions.worktreeResults({
        ...(body.tag === undefined ? {} : { tag: body.tag }),
        ...(body.sessionId === undefined ? {} : { sessionId: body.sessionId }),
        ...(body.unacknowledged === undefined ? {} : { unacknowledged: body.unacknowledged }),
      })))
    define('sessions.acknowledgeWorktreeResult', 'Mark a worktree result as read: it goes a day later instead of after 30.', async (body) =>
      RemoteControl.outcome(await this.deps.sessions.acknowledgeWorktreeResult(body.actionId)))
    bySession('sessions.proposeCommit', "Store a worker's commit message for its worktree; nothing opens and nothing is committed.", async (session, body) => {
      const result = await this.deps.sessions.proposeCommit(session.sessionId, body.message, body.directory, body.actions, body.ending)
      if (!result.ok) return RemoteControl.worktreeRefusal(result)
      return RemoteControl.success(result.value)
    })
    bySession('sessions.retrySetup', 'Run the failed dependency install of a worktree session again.', async (session, body, context) => {
      if (context.callerKind === 'remote-peer' && body.acknowledgeSetup !== undefined)
        return RemoteControl.error('forbidden', 'Approve setup commands through the source Session actions view')
      return this.sessionMutation(session.sessionId, () => this.deps.sessions.retrySetup(session.sessionId, body.acknowledgeSetup))
    })
    bySession('sessions.transcript', "The session's conversation as its agent's transcript holds it; untrusted text.", async (session) =>
      RemoteControl.success({
        sessionId: session.sessionId,
        transcriptContentUntrusted: true,
        reading: await this.deps.transcript.read(session.sessionId),
      }))
    bySession('sessions.clearActions', 'Clear completed session actions and their logs, preserving active work.', async (session) =>
      this.sessionMutation(session.sessionId, () => this.deps.sessions.clearActions(session.sessionId)))
    bySession('sessions.scripts', "The session's script runs, and with runId that run's saved log; untrusted text.", async (session, body) => {
      const read = await this.deps.sessions.scriptsOf(session.sessionId, body.runId)
      if (!read.ok) return RemoteControl.sessionError(read)
      return RemoteControl.success({ ...read.value, logContentUntrusted: true })
    })
    bySession('sessions.runScript', 'Run a shell command for a running session as its child, judged by its exit code or as a service.', async (session, body) => {
      const started = await this.deps.sessions.runScript(session.sessionId, {
        command: body.command,
        ...(body.cwd === undefined ? {} : { cwd: body.cwd }),
        ...(body.title === undefined ? {} : { title: body.title }),
        ...(body.kind === undefined ? {} : { kind: body.kind }),
      })
      if (!started.ok) return RemoteControl.sessionError(started)
      return RemoteControl.success({
        sessionId: session.sessionId,
        runId: started.value.runId,
        ...(body.kind === 'service' ? { reused: started.value.reused } : {}),
      })
    })
    bySession('sessions.stopScript', 'Stop one running inner run of this session.', async (session, body) => {
      const stopped = await this.deps.sessions.stopScriptRun(session.sessionId, body.runId)
      if (!stopped.ok) return RemoteControl.sessionError(stopped)
      return RemoteControl.success({ sessionId: session.sessionId, runId: body.runId })
    })
    bySession('sessions.color', "Paint the session's row with a colour of the palette.", async (session, body) => {
      const result = await this.deps.sessions.setSessionColor(session.sessionId, body.color)
      if (!result.ok) return RemoteControl.sessionError(result)
      return RemoteControl.success({ sessionId: session.sessionId, color: body.color })
    })
    bySession('sessions.automation', "Set or clear the session's bot state, drawn as a chip in its row.", async (session, body) => {
      const result = await this.deps.sessions.setAutomationState(session.sessionId, body.state)
      if (!result.ok) return RemoteControl.sessionError(result)
      return RemoteControl.success({ sessionId: session.sessionId, automationState: body.state })
    })
    bySession('sessions.group', 'File the session under a section of the sessions tree.', async (session, body) => {
      /*
       * The same port a create files a new session with, so a session moved after the fact lands in
       * the same place and through the same broadcast as one born there. A refused write fails the
       * whole request here, unlike inside a create: there the session exists whatever the state file
       * says, and here the move is the entire request.
       */
      const assigned = await this.deps.groups.assign(session.sessionId, body.group)
      if (!assigned.ok) return assigned
      return RemoteControl.success({ sessionId: session.sessionId, group: assigned.value.group })
    })
    bySession('sessions.note', "Read the session's note.", async (session) =>
      RemoteControl.success({ sessionId: session.sessionId, note: session.note ?? null }))
    bySession('sessions.setNote', "Write the session's note; null clears it.", async (session, body) => {
      const written = await this.deps.sessions.setSessionDetails(session.sessionId, { note: body.note })
      if (!written.ok) return RemoteControl.sessionError(written)
      /*
       * Answered from the snapshot rather than from the request, so the caller is told what the
       * record HOLDS: the library trims a note and keeps no empty one, and a caller that sent
       * spaces would otherwise be told they are there.
       */
      const stored = this.session({ kind: 'sessionId', sessionId: session.sessionId })
      return RemoteControl.success({
        sessionId: session.sessionId,
        note: stored.ok ? stored.value.note ?? null : null,
      })
    })
    bySession('sessions.fork', "Fork the session's conversation into a new session; it keeps the parent's group.", async (session, body) => {
      const forked = await this.deps.sessions.forkSession(
        session.sessionId,
        body.name === undefined ? undefined : { name: body.name },
      )
      if (!forked.ok) return RemoteControl.sessionError(forked)
      await this.deps.groups.inherit(session.sessionId, forked.value.sessionId)
      return RemoteControl.success(forked.value)
    })
    bySession('sessions.switchAccount', 'Resume the same conversation on the explicitly selected account.', async (session, body) =>
      this.deps.sessions.switchAccount ? this.sessionMutation(session.sessionId, () => this.deps.sessions.switchAccount!(session.sessionId, body.accountId))
        : RemoteControl.error('unavailable', 'Account switching is unavailable'))
    bySession('sessions.restart', 'Stop what runs and resume the same conversation in a fresh process.', async (session) =>
      this.sessionMutation(session.sessionId, () => this.deps.sessions.restartSession(session.sessionId)))
    bySession('sessions.setDetails', 'Save the name, the note and the colour of a session as one write.', async (session, body) =>
      RemoteControl.outcome(await this.deps.sessions.setSessionDetails(session.sessionId, body.update)))
    define('sessions.adoptOrphan', 'Take a runtime the Host runs and no record names into the list.', async (body) => {
      const adopted = await this.deps.sessions.adoptOrphan(body.runtimeSessionId)
      if (!adopted.ok) return RemoteControl.sessionError(adopted)
      return RemoteControl.success({ runtimeSessionId: body.runtimeSessionId })
    })
    bySession('sessions.reference', 'The session written down for a second agent.', async (session) =>
      RemoteControl.outcome(await this.deps.sessions.sessionReference(session.sessionId)))
    define('sessions.historyReferences', 'The sessions of this list that ran a provider conversation in one project.', async (body) =>
      RemoteControl.outcome(await this.deps.sessions.historyReferences(body.directory)))
    define('sessions.openHistory', 'Open a provider conversation from the project history as a session.', async (body) =>
      RemoteControl.outcome(await this.deps.sessions.openHistorySession(body.spec)))
    define('sessions.nextNumber', 'The number the next session of a project would take; takes nothing.', async (body) =>
      RemoteControl.outcome(await this.deps.sessions.nextSessionNumber(body.projectPath)))
    define('sessions.worktreePreview', 'Where a worktree of a directory would stand and the number its session would take; takes nothing.',
      async (body) => RemoteControl.outcome(await this.deps.sessions.worktreePreview(body.directory)))
    define('sessions.allocateNumber', 'Take the next number of a project.', async (body) =>
      RemoteControl.outcome(await this.deps.sessions.allocateSessionNumber(body.projectPath)))
    define('host.status', 'The Host as this client sees it, without its token.', async () =>
      RemoteControl.success(this.deps.host.debugStatus()))
    define('host.ping', 'One timed hello to the Host.', async () => RemoteControl.success(await this.deps.host.pingHost()))
    define('host.start', 'Start the Host when none runs.', async () =>
      RemoteControl.outcome(await this.deps.host.startHost(), () => ({})))
    define('host.restart', 'Restart the Host the caller saw; a different running Host is refused.', async (body) =>
      RemoteControl.outcome(await this.deps.host.restartHost(body.expectedHostInstanceId)))
    define('host.stop', 'Stop the Host the caller saw, with every session it runs.', async (body) =>
      RemoteControl.outcome(await this.deps.host.stopHost(body.expectedHostInstanceId)))
    define('agents.describe', 'What this computer can start an agent on: its catalog and its configured models.', async () =>
      RemoteControl.success(this.deps.agents.describe()))
    define('accounts.list', 'Main and added accounts with their login state.', async body => {
      const accounts = await this.deps.accounts?.list(body.excludeAccount) ?? []
      return RemoteControl.success(accounts.map(account => ({ agentId: account.agentId, accountId: account.accountId,
        label: account.label, isMain: account.isMain, state: account.state, profileProblem: account.profileProblem,
        ...(account.defaultChoice === undefined ? {} : { defaultChoice: {
          noFreeAccount: account.defaultChoice.noFreeAccount, resetsAt: account.defaultChoice.resetsAt } }),
        ...(account.loginLink === undefined ? {} : { loginLink: account.loginLink }),
        ...(account.quota === undefined ? {} : { quota: { sessionUsedPercent: account.quota.sessionUsedPercent,
          weeklyUsedPercent: account.quota.weeklyUsedPercent, weeklyResetsAt: account.quota.weeklyResetsAt } }),
        identity: account.identity === null ? null : { key: account.identity.key, label: account.identity.label } })))
    })
    define('tabs.list', 'The open panels of every window, with the commit reviews they hold.', async () =>
      RemoteControl.success({ tabs: await this.deps.tabs.list() }))
    bySession('tabs.open', "Open or focus the session's terminal tab.", async (session, _body, context) =>
      this.deps.tabs.open(session.sessionId, session.tabTitle, RemoteControl.tabRequesterOf(context)))
    bySession('tabs.openFile', "Open a file in the session's terminal split.", async (session, body, context) =>
      this.deps.tabs.openFile(session.sessionId, session.tabTitle, body.path, JSON.stringify([context.callerId, context.operationId])))
    bySession('files.list', "The regular files a path or a last-segment pattern names inside the session's filesystem root, with size and SHA-256.", async (session, body) =>
      this.deps.files === undefined ? RemoteControl.error('unavailable', 'File transfer is unavailable')
        : this.deps.files.list(session.sessionId, body.path))
    bySession('files.read', 'One chunk of a file files.list named, refused when the file changed since.', async (session, body) =>
      this.deps.files === undefined ? RemoteControl.error('unavailable', 'File transfer is unavailable')
        : this.deps.files.read(session.sessionId, { path: body.path, version: body.version, offset: body.offset, length: body.length }))
    bySession('tabs.openCommit', "Open a Jamat commit review for a live session; the commit stays the person's act.", async (session, body, context) => {
      if (session.life !== 'live') return RemoteControl.error('not-found', 'The session is not live')
      return this.deps.tabs.openCommit(session.sessionId, session.tabTitle, body.vcs,
        body.scope ?? null, body.message ?? null,
        { ...(body.paths === undefined ? {} : { paths: body.paths }), intentId: JSON.stringify([context.callerId, context.operationId]),
          // The CLI caller is an agent waiting on a new review: an already ended draft still shown in a
          // pane is replaced instead of answering its old outcome, and the review's close line wakes it.
          ...(context.callerKind === 'local-cli' ? { fresh: true as const, wakeOnClose: true as const } : {}) })
    })
    define('tabs.commitStatus', 'The state of one commit review.', async (body) =>
      this.deps.tabs.commitStatus?.(body.commitSessionId)
        ?? RemoteControl.error('unavailable', 'Commit status is unavailable'))
    define('tabs.cancelCommit', 'Close one commit review without committing.', async (body) =>
      await this.deps.tabs.cancelCommit?.(body.commitSessionId)
        ?? RemoteControl.error('unavailable', 'Commit cancellation is unavailable'))
    define('tabs.focus', 'Bring a panel to the front.', async (body) => this.deps.tabs.focus(body.panelId))
    define('tabs.close', 'Close a panel.', async (body) => this.deps.tabs.close(body.panelId))
    bySession('terminal.peek', "The session's screen as text; untrusted output.", async (session, body) =>
      this.deps.terminal.peek(session.sessionId, {
        ...(body.cols === undefined ? {} : { cols: body.cols }),
        ...(body.rows === undefined ? {} : { rows: body.rows }),
        ...(body.timeoutMs === undefined ? {} : { timeoutMs: body.timeoutMs }),
      }))
    bySession('terminal.send', 'Write raw text to the session, optionally followed by Enter.', async (session, body) =>
      this.deps.terminal.send(session.sessionId, body.text, {
        enter: body.enter === true,
        ...(body.timeoutMs === undefined ? {} : { timeoutMs: body.timeoutMs }),
      }))
    bySession('terminal.deliver', "Type a message into an agent's composer and prove it was submitted.", async (session, body) => {
      if (session.kind !== 'agent' || session.agent === undefined)
        return RemoteControl.error(
          'invalid-request',
          'terminal.deliver needs an agent session',
          RemoteControl.deliverRefusal('validate', 'shell-session'),
        )
      if (session.life !== 'live' && session.life !== 'starting')
        return RemoteControl.error('not-found', 'The session is not live', RemoteControl.deliverRefusal('attach', 'not-live'))
      const sessionId = session.sessionId
      return this.deps.terminal.deliver(sessionId, body.text, {
        input: body.input ?? 'paste',
        readyTimeoutMs: body.readyTimeoutMs ?? RemoteControlDeliverConst.readyTimeoutMillisecondsConst,
        submitTimeoutMs: body.submitTimeoutMs ?? RemoteControlDeliverConst.submitTimeoutMillisecondsConst,
        queue: body.queue === true,
      }, { transcript: () => this.deps.transcript.read(sessionId) })
    })
    const agentTasks = <K extends RemoteControlOperation>(name: K, description: string,
      run: (port: RemoteControlAgentTasksPort, body: RemoteControlRequestBody<K>, context: RemoteControlRunContext) =>
        Promise<RemoteControlStepResult<RemoteControlResponseBody<K>>>): void =>
      define(name, description, async (body, context) => {
        const port = this.deps.agentTasks
        return port === undefined ? RemoteControl.error('unavailable', 'Agent tasks are not served by this build') : run(port, body, context)
      })
    agentTasks('agentTasks.list', 'Every agent task of this computer, newest first.', async (port) => RemoteControl.success(port.list()))
    agentTasks('agentTasks.read', 'One agent task and at most 256 of its events after afterSeq.', async (port, body) => {
      const page = await port.read(body.taskId, body.afterSeq ?? 0)
      return page === null ? RemoteControl.error('not-found', `No agent task ${body.taskId}`) : RemoteControl.success(page)
    })
    agentTasks('agentTasks.answer', 'Answer one pending question of an agent task.', async (port, body, context) =>
      RemoteControl.taskOutcome(await port.command(body.taskId, { kind: 'answer', requestId: body.requestId, text: body.text },
        RemoteControl.requestedByOf(context))))
    agentTasks('agentTasks.permission', 'Allow or deny one pending tool permission of an agent task.', async (port, body, context) =>
      RemoteControl.taskOutcome(await port.command(body.taskId, { kind: 'permission', requestId: body.requestId, allow: body.allow },
        RemoteControl.requestedByOf(context))))
    agentTasks('agentTasks.cancel', 'Cancel a live agent task.', async (port, body, context) =>
      RemoteControl.taskOutcome(await port.command(body.taskId, { kind: 'cancel' }, RemoteControl.requestedByOf(context))))
    agentTasks('agentTasks.openInTerminal', 'Move an agent task, running or ended, into a terminal session on this computer that resumes its conversation.',
      async (port, body, context) => RemoteControl.taskOutcome(await port.openInTerminal(body.taskId, RemoteControl.requestedByOf(context))))
    // The endpoint of `jamat-mcp`, which reaches Jamat as a loopback CLI caller (D9); a window or a peer has no task token.
    agentTasks('agentTasks.tool', 'One Jamat tool call of jamat-mcp, bound to its task by the token in the body.', async (port, body, context) =>
      context.callerKind === 'local-cli'
        ? RemoteControl.success(await port.tool(body))
        : RemoteControl.error('forbidden', `agentTasks.tool is not allowed for ${context.callerKind}`))
    const missing =[...RemoteControlConst.operations, ...RemoteControlConst.optionalOperations]
      .filter((name) => !this.registry.has(name))
    if (missing.length > 0) throw new Error(`Protocol operations without a registration: ${missing.join(', ')}`)
  }

  /** The session a write named, for the activity log; nothing when the body names none. */
  private static sessionOf(body: unknown): { session?: unknown } {
    const value = body !== null && typeof body === 'object' ? (body as { session?: unknown }).session : undefined
    return value === undefined ? {} : { session: value }
  }

  private async projectsList(
    categoryId?: string,
    sort?: 'alpha' | 'recent',
  ): Promise<RemoteControlStepResult<RemoteControlProjectsDto>> {
    const categories = await this.deps.projects.listCategories()
    const selected = categoryId === undefined
      ? categories
      : categories.filter((category) => category.id === categoryId)
    if (categoryId !== undefined && selected.length === 0)
      return RemoteControl.error('not-found', `No category ${JSON.stringify(categoryId)}`)
    const listings: RemoteControlProjectCategoryDto[] = await Promise.all(selected.map(
      async (category) => {
        const listing = await this.deps.projects.listProjects(
          category.id,
          sort === undefined ? undefined : { sort },
        )
        return {
          category,
          listing: listing.ok
            ? { ok: true, value: { ...listing.value, entries: RemoteControl.withoutGroups(listing.value.entries) } }
            : listing,
        }
      },
    ))
    return RemoteControl.success({ categories: listings })
  }

  /**
   * A container's projects, at the level the container stood on. A peer built before the `group`
   * entry existed throws on the kind it does not know, and it gets the same projects under the same
   * `container/project` names it drew for a flattened container before that entry was added.
   */
  private static withoutGroups(entries: readonly DisplayEntry[]): DisplayEntry[] {
    return entries.flatMap((entry) => {
      if (entry.kind === 'group') return RemoteControl.withoutGroups(entry.entries)
      else if (entry.kind === 'project' || entry.kind === 'virtualFolder') return [entry]
      else throw new Error(`Unknown display entry: ${JSON.stringify(entry)}`)
    })
  }

  private async sessionCreate(
    spec: SessionCreateSpec,
    openTab: RemoteControlTabRequester | null,
    group: SessionGroup | undefined,
    origin: SessionCreateOrigin | undefined,
  ): Promise<RemoteControlStepResult<RemoteControlSessionCreateDto>> {
    const created = await this.deps.sessions.createSession(spec, origin)
    if (!created.ok) return RemoteControl.sessionError(created)
    const value: RemoteControlSessionCreateDto = {
      session: created.value,
      tabOpen: null,
      groupAssign: null,
    }
    /*
     * Before the tab, so the first tree the session appears in already has it in its section. The
     * other order draws it under Sessions for a tick and moves it, which is the flicker `color` at
     * create exists to avoid one field over.
     */
    if (group !== undefined) value.groupAssign = await this.deps.groups.assign(created.value.sessionId, group)
    if (openTab === null) return RemoteControl.success(value)
    value.tabOpen = await this.deps.tabs.open(created.value.sessionId, created.value.tabTitle, openTab)
    return RemoteControl.success(value)
  }

  private static tabRequesterOf(context: Pick<RemoteControlCallContext, 'callerKind'>): RemoteControlTabRequester {
    return context.callerKind === 'window' ? 'person' : 'agent'
  }

  /**
   * What Solve with agent opens (V14). An agent task has no terminal, so a window caller gets its pane
   * in the parent's split; any other caller gets nothing opened, because a pane takes the focus and an
   * agent's open must not (`attention-queue.md`): the task row shows under the session instead. An id
   * no task holds is a session, whose tab opens as before.
   */
  private async solveOpen(sessionId: string, tabTitle: string, context: RemoteControlRunContext)
    : Promise<RemoteControlStepResult<RemoteControlTabCommandDto> | null> {
    const tasks = this.deps.agentTasks
    if (tasks?.holds?.(sessionId) !== true) return this.deps.tabs.open(sessionId, tabTitle, RemoteControl.tabRequesterOf(context))
    if (context.callerKind !== 'window' || tasks.openPane === undefined) return null
    return tasks.openPane(sessionId, JSON.stringify([context.callerId, context.operationId]))
  }

  private async sessionMutation(
    sessionId: string,
    mutate: () => Promise<SessionsOpResult>,
  ): Promise<RemoteControlStepResult<{ sessionId: string }>> {
    const result = await mutate()
    if (!result.ok) return RemoteControl.sessionError(result)
    return RemoteControl.success({ sessionId })
  }

  /**
   * A running session or a finish in progress stands in the way of a worktree's ending: a conflict
   * the caller waits out or resolves, as for `sessions.remove`.
   */
  private async worktreeMutation(
    sessionId: string,
    mutate: () => Promise<SessionsOpResult>,
  ): Promise<RemoteControlStepResult<{ sessionId: string }>> {
    const result = await mutate()
    if (!result.ok) return RemoteControl.worktreeRefusal(result)
    return RemoteControl.success({ sessionId })
  }

  /**
   * A running session, an action in progress, a session that still works or live sessions in a main
   * copy stand in the way of a worktree's ending or an UPDATE: a conflict the caller waits out or
   * confirms. A client with no commit dialog to review in is unavailable.
   */
  /** Only a press from a window opens the editor on the worktree; a script never gets a window it did not ask for. */
  private static requestedByOf(context: RemoteControlCallContext): SessionFinishPress['requestedBy'] {
    if (context.callerKind === 'window') return 'window'
    else if (context.callerKind === 'local-cli') return 'cli'
    else if (context.callerKind === 'remote-peer') return 'peer'
    else throw new Error(`Unknown caller kind: ${JSON.stringify(context.callerKind satisfies never)}`)
  }

  /** A task refusal under the protocol's codes; `sourceCode` keeps the layer's own (`already-answered` names the first caller). */
  static taskOutcome<T>(result: AgentTaskOpResult<T>): RemoteControlStepResult<T> {
    if (result.ok) return RemoteControl.success(result.value)
    return RemoteControl.error(RemoteControl.taskCodeOf(result.code), result.detail, { sourceCode: result.code })
  }

  private static taskCodeOf(code: AgentTaskRefusalCode): RemoteControlError['code'] {
    if (code === 'not-found') return 'not-found'
    else if (code === 'already-answered' || code === 'not-live') return 'conflict'
    else if (code === 'invalid-spec') return 'invalid-request'
    else if (code === 'unsupported') return 'unavailable'
    else if (code === 'cli-missing' || code === 'login-missing' || code === 'subscription-violation' || code === 'usage-limit'
      || code === 'model-unavailable' || code === 'mcp-unavailable' || code === 'driver-incompatible' || code === 'driver-crashed'
      || code === 'policy-unenforceable' || code === 'terminal-failed') return 'operation-failed'
    else throw new Error(`Unknown agent task refusal: ${JSON.stringify(code satisfies never)}`)
  }

  private static worktreeRefusal(result: Extract<SessionsOpResult<unknown>, { ok: false }>): RemoteControlStepResult<never> {
    if (result.code === 'live-sessions')
      return RemoteControl.error('conflict', result.detail, { sourceCode: result.code, liveSessions: result.liveSessions ?? [] })
    if (result.code === 'live-refused' || result.code === 'merge-pending' || result.code === 'session-working'
      || result.code === 'message-unchecked' || result.code === 'message-edited' || result.code === 'person-only'
      || result.code === 'published')
      return RemoteControl.error('conflict', result.detail, { sourceCode: result.code })
    if (result.code === 'review-unavailable')
      return RemoteControl.error('unavailable', result.detail, { sourceCode: result.code })
    return RemoteControl.sessionError(result)
  }

  private session(
    selector: RemoteControlSessionSelector,
  ): RemoteControlStepResult<SessionInfo> {
    const sessions = this.deps.sessions.snapshot().sessions
    if (selector.kind === 'sessionId') {
      const found = sessions.find((session) => session.sessionId === selector.sessionId)
      return found
        ? RemoteControl.success(found)
        : RemoteControl.error('not-found', `No session ${JSON.stringify(selector.sessionId)}`)
    } else if (selector.kind === 'number') {
      const found = sessions.filter((session) => SessionTitle.matchesSelector(session.titleParts, selector.number))
      if (found.length === 1) return RemoteControl.success(found[0])
      if (found.length === 0)
        return RemoteControl.error('not-found', `No session numbered ${selector.number}`)
      const candidates: RemoteControlSessionCandidate[] = found.map((session) => ({
        sessionId: session.sessionId,
        number: session.titleParts.number,
        tabTitle: session.tabTitle,
        project: session.project,
      }))
      return RemoteControl.error(
        'conflict',
        `Session number ${selector.number} is ambiguous`,
        { candidates },
      )
    } else
      throw new Error(`Unknown session selector: ${JSON.stringify(selector)}`)
  }

  private static sessionError(result: Extract<SessionsOpResult<unknown>, { ok: false }> & {
    setup?: SessionSetupAgreement
  }): RemoteControlStepResult<never> {
    return RemoteControl.error(
      RemoteControl.remoteCodeOf(result.code),
      result.detail,
      {
        sourceCode: result.code,
        ...(result.setup === undefined ? {} : { setup: result.setup }),
      },
    )
  }

  /**
   * A worktree whose state stands in the way of the request is a conflict the caller resolves: the
   * detail carries the finish's own lines, and `sourceCode` the library's code. Every other code the
   * library names is a failure of the operation.
   */
  private static remoteCodeOf(code: SessionsOpErrorCode): RemoteControlError['code'] {
    if (code === 'not-found') return 'not-found'
    if (code === 'worktree-updated' || code === 'worktree-conflict' || code === 'worktree-removed' || code === 'published') return 'conflict'
    return 'operation-failed'
  }

  /**
   * A library result as an answer: its value, or its refusal as `sessionError` words it. `empty` gives
   * the value of a result that carries none.
   */
  private static outcome<T, V = T>(
    result: SessionsOpResult<T>,
    empty?: (value: T) => V,
  ): RemoteControlStepResult<V> {
    if (!result.ok) return RemoteControl.sessionError(result)
    return RemoteControl.success(empty === undefined ? result.value as unknown as V : empty(result.value))
  }

  /** A project manager result as an answer, its refusal under its own code in `sourceCode`. */
  private static projectsOutcome<T, V = T>(
    result: ProjectsOpResult<T>,
    empty?: (value: T) => V,
  ): RemoteControlStepResult<V> {
    if (!result.ok)
      return RemoteControl.error(RemoteControl.projectsCodeOf(result.code), result.detail, { sourceCode: result.code })
    return RemoteControl.success(empty === undefined ? result.value as unknown as V : empty(result.value))
  }

  private static projectsCodeOf(code: ProjectsOpErrorCode): RemoteControlError['code'] {
    if (code === 'category-not-found' || code === 'project-not-found') return 'not-found'
    if (code === 'target-exists' || code === 'relocation-in-progress' || code === 'locked'
      || code === 'stale-preview' || code === 'preview-expired') return 'conflict'
    return 'operation-failed'
  }

  private static deliverRefusal(
    stage: RemoteControlTerminalDeliverFailureData['stage'],
    reason: RemoteControlTerminalDeliverFailureData['reason'],
  ): Record<string, unknown> {
    const data: RemoteControlTerminalDeliverFailureData = {
      stage,
      reason,
      typed: false,
      entered: 0,
      hint: null,
      composer: null,
    }
    return { ...data }
  }

  private static success<T>(value: T): RemoteControlStepResult<T> {
    return { ok: true, value }
  }

  private static error(
    code: RemoteControlError['code'],
    detail: string,
    data?: Record<string, unknown>,
  ): RemoteControlStepResult<never> {
    return { ok: false, error: { code, detail, ...(data === undefined ? {} : { data }) } }
  }

}
