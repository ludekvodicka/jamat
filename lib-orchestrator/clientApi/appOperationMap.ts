import type { RateMonitorDebugStatus, RateMonitorSnapshot } from '../rateMonitor/rateMonitorApi.types'
import type { AccountBrokerAnswer, AccountBrokerRequest, AccountCallersView, AccountUsageReport } from '../agentAccounts/accountBrokerApi.types'
import type { AntigravityLoginsView, AntigravitySwitchResult } from '../agentAccounts/antigravityLoginsApi.types'
import type { AttemptItems, PlanAttemptsAnswer, PlanWatchAnswer, PlanWatchRequest, SnapinKindState, SnapinPressed, SnapinPressValue, SnapinsSettings, SnapinsSettingsScope, SnapinsSettingsView, SnapinView, TicketAttemptsAnswer } from '../snapins/snapinsApi.types'
import type { FileViewerDocumentSource } from '../fileViewer/fileViewerApi.types'
import type { PlansSettings, SourceOpened, SourceOpenRequest, TicketLogRow, TicketOpened, TicketOpenRequest, TicketPlanProgress, TicketRef, TicketsStageSettings } from '../snapins/builtInSnapinsView'
import type { CommitActionsView } from '../versioning/commitActions'
import type { RemoteControlOperationMap } from '../remoteControl/remoteControlApi.types'
import type { AgentTaskState } from '../agentTasks/agentTasksApi.types'
import type {
  SessionErasure,
  SessionScriptOutput,
  SessionWaitCreateRequest,
  SessionWaitInfo,
  SessionWaitRegisterResult,
} from '../sessionManager/sessionManagerApi.types'
import type { AgentMemoryListing, AgentMemoryLocation, AgentMemoryText } from '../agentMemory/agentMemoryApi.types'
import type { SessionModelReading } from '../sessionModelReader/sessionModelReaderApi.types'
import type { SessionDocumentOpened, SessionDocumentsReading } from '../sessionDocuments/sessionDocumentsApi.types'
import type {
  SessionShellOutput,
  SessionSubagentTranscript,
  SessionTaskListing,
} from '../sessionTasks/sessionTasksApi.types'
import type {
  DirectoryNote,
  DirectoryNotesImportResult,
  DirectoryNotesSnapshot,
} from './directoryNotes'
import type {
  TimedSchedulePreview,
  TimedSessionCloseRequest,
  TimedSessionCloseResult,
  TimedSessionCreateRequest,
  TimedSessionDeleteRequest,
  TimedSessionGetRequest,
  TimedSessionHistoryRequest,
  TimedSessionHistoryResult,
  TimedSessionPreviewRequest,
  TimedSessionRunNowRequest,
  TimedSessionRunNowResult,
  TimedSessionSetEnabledRequest,
  TimedSessionsListView,
  TimedSessionUpdateRequest,
  TimedSessionView,
} from '../timedSessions/timedSessionsApi.types'
import type { ProjectTodoOperation, ProjectTodosPlace, ProjectTodosQuery, ProjectTodosSnapshot } from './projectTodos'
import type { RemoteControlSessionSelector } from '../remoteControl/remoteControlApi.types'
import type { TabControlTodosOpenedDto } from '../shared/tabRequestPort.types'
import type { AgentSettingsAgentId, AgentSettingsValue } from './agentSettings'
import type { FileChangesSettingsValue } from './fileChangesSettings'
import type { HistoricSession, HistoricSessionGroup, SessionFavoriteRecord } from './historicSessions'
import type { SessionGroupDefinition } from './sessionsGroupsState'
import type { TabControlTaskRef } from './tabControl'
import type { UiSettingsValue } from './uiSettings'
import type { VersioningSettingsField, VersioningSettingsValue } from '../versioning/versioningSettings'
import type { WorktreeSettingsValue } from './worktreeSettings'

/** Whose memory: a session of this client, or an agent and a project directory, as Historic sessions knows them. */
export type AgentMemoryTarget = { sessionId: string } | AgentMemoryLocation

/** The session toolbar's plan button: try the plan file in FileViewer, else open Tickets filtered to the plan. */
export interface TicketPlanOpenRequest {
  tracker: string
  project: string
  path: string
  sessionIds: string[]
}

export type TicketPlanOpened =
  | { kind: 'file'; source: FileViewerDocumentSource; documentKey: string; title: string }
  | { kind: 'snapin'; panelId: string }

/** A write that answers nothing but that it was done. */
type Done = Record<string, never>

/**
 * The operations this client registers beside the protocol's, as a typed map: a request and a
 * response per name. Main registers against it (`registry.registrar<AppOperationMap>()`), and the
 * window calls against it through `renderer/ipc/appControl`, so the two cannot disagree.
 */
export interface AppOperationMap {
  'usage.tokens': { request: import('../tokenUsage/tokenUsageApi.types').TokenUsageQuery; response: import('../tokenUsage/tokenUsageApi.types').TokenUsageResult }
  'usage.refresh': { request: Record<string, never>; response: Done }
  'usage.rescan': { request: Record<string, never>; response: Done }
  'usage.history': { request: { agentId: 'claude' | 'codex' | 'antigravity'; from: number; to: number; burnWindow: import('../rateMonitor/usageApi.types').PoolBurnWindow }; response: import('../rateMonitor/usageApi.types').PoolSeries }
  'usage.get': { request: Record<string, never>; response: import('../rateMonitor/usageApi.types').UsageSnapshot }
  'usage.callers': { request: Record<string, never>; response: AccountCallersView }
  'accounts.add': { request: { agentId: 'claude' | 'codex'; label: string }; response: { accountId: string } }
  'accounts.login': { request: { accountId: string }; response: { sessionId: string } }
  'accounts.rename': { request: { accountId: string; label: string }; response: Done }
  'accounts.setEnabled': { request: { accountId: string; enabled: boolean }; response: Done }
  'accounts.remove': { request: { accountId: string }; response: Done }
  /** Local only: never in `RemoteControlPeerConst.controlOperations`. */
  'accounts.routes': { request: Record<string, never>; response: readonly import('../agentAccounts/quotaRoutes').AccountRouteView[] }
  /** Local only: never in `RemoteControlPeerConst.controlOperations`. */
  'accounts.antigravity.list': { request: Record<string, never>; response: AntigravityLoginsView }
  'accounts.antigravity.store': { request: { label: string }; response: { slotId: string } }
  'accounts.antigravity.update': { request: { slotId: string }; response: Done }
  'accounts.antigravity.clear': { request: Record<string, never>; response: Done }
  'accounts.antigravity.login': { request: Record<string, never>; response: { sessionId: string } }
  'accounts.antigravity.switch': { request: { slotId: string; reopenRunning?: boolean }; response: AntigravitySwitchResult }
  'accounts.antigravity.remove': { request: { slotId: string }; response: Done }
  /** Local only: never in `RemoteControlPeerConst.controlOperations`. */
  'accounts.pick': { request: AccountBrokerRequest; response: AccountBrokerAnswer }
  'accounts.report': { request: AccountUsageReport; response: { recorded: true } }
  'snapins.passWake': { request: { passDirectory: string }; response: { woken: true } }
  'snapins.list': { request: Record<string, never>; response: { kinds: { kind: string; title: string; state: SnapinKindState }[] } }
  'snapins.view': { request: { kind: string; scope?: string }; response: SnapinView }
  'snapins.press': { request: { kind: string; scope?: string; actionId: string; itemKeys?: string[]; value?: SnapinPressValue }
    response: SnapinPressed }
  'snapins.open': { request: { kind: string; scope?: string; title: string }; response: { panelId: string } }
  'snapins.settings.get': { request: Record<string, never>; response: SnapinsSettingsView }
  /** Local only: the items of the attempt a session works for; with `set`, replaces its item set (a ticket session names its file). */
  'sessions.items': { request: { sessionId: string; set?: { ids: string[]; path?: string } }; response: { items: AttemptItems | null } }
  /** Local only: replaces the ids the session reports delivered, a subset of its item set. */
  'sessions.deliver': { request: { sessionId: string; items: string[] }; response: { items: AttemptItems } }
  'snapins.settings.save': { request: { settings: SnapinsSettings; scope?: SnapinsSettingsScope }; response: { saved: true } }
  'tickets.settings.get': { request: Record<string, never>; response: { settings: TicketsStageSettings; defaults: TicketsStageSettings } }
  'tickets.settings.save': { request: { settings: TicketsStageSettings }; response: { saved: true } }
  /** Opens a ticket session at once, or answers the live one of the same stage. */
  'tickets.open': { request: TicketOpenRequest; response: TicketOpened }
  /** Local only: every attempt of the ticket named by `url`, oldest first, plus its active wake watch. */
  'tickets.attempts': { request: { url: string }; response: TicketAttemptsAnswer }
  /** Runs a continued ticket session's pending ticket close after the person confirms the test (D11). */
  'tickets.close': { request: { session: RemoteControlSessionSelector }; response: { sessionId: string; closed: true; revisions: string[] } }
  'tickets.log': { request: { sessionId: string }; response: { rows: TicketLogRow[] } }
  /** Opens a plan or task file in its own session at once. */
  'plans.open': { request: SourceOpenRequest; response: SourceOpened }
  /** Local only: every attempt of any snap-in kind whose items name this file, oldest first, plus its watch. */
  'plans.attempts': { request: { path: string }; response: PlanAttemptsAnswer }
  /** Local only: registers, replaces or clears the one wake line of a plan or task file. */
  'plans.watch': { request: PlanWatchRequest; response: PlanWatchAnswer }
  'plans.progress': { request: Record<string, never>; response: TicketPlanProgress }
  'plans.settings.get': { request: Record<string, never>; response: { settings: PlansSettings; defaults: PlansSettings } }
  'plans.settings.save': { request: { settings: PlansSettings }; response: { saved: true } }
  /** Local only: the plan counts the Tickets section of the sessions tree draws. */
  'tickets.planProgress': { request: Record<string, never>; response: TicketPlanProgress }
  /** Local only: resolves a session's plan file for FileViewer, or falls back to the Tickets snap-in filtered to that plan. */
  'tickets.openPlan': { request: TicketPlanOpenRequest; response: TicketPlanOpened }
  /** Local only: the web address of one ticket a session works on, for the session toolbar. */
  'tickets.ticketUrl': { request: TicketRef; response: { url: string } }
  /**
   * Local only, never in `RemoteControlPeerConst.controlOperations`: the commit actions of a session's
   * proposal for one SVN root (none without `scopeRoot`) and the runs after its commits.
   */
  'commitActions.read': { request: { sessionId: string; scopeRoot?: string }; response: CommitActionsView }
  'commitActions.check': { request: { sessionId: string; scopeRoot: string; actionId: string; checked: boolean }; response: { checked: boolean } }
  'commitActions.checkChoice': { request: { sessionId: string; scopeRoot: string; actionId: string; choiceId: string; checked: boolean }; response: { checked: boolean } }
  /** Retry of a failed action, or Run of one skipped because its commit was not proven. */
  'commitActions.retry': { request: { runId: string; actionId: string }; response: { started: true } }
  'historicSessions.appJamat': {
    request: { lastUsedSince?: number | null }
    response: HistoricSessionGroup[]
  }
  'historicSessions.favorites': {
    request: { sessionIds: string[] }
    response: SessionFavoriteRecord[]
  }
  'historicSessions.project': {
    request: { categoryId: string; projectName: string; lastUsedSince?: number | null }
    response: HistoricSession[]
  }
  /** Prune: erase a conversation of the history, every Jamat record naming it included; local only. */
  'historicSessions.prune': {
    request: { agentId: AgentSettingsAgentId; nativeSessionId: string; projectPath: string; createdAt: number }
    response: SessionErasure
  }
  'agentMemory.list': { request: { target: AgentMemoryTarget }; response: AgentMemoryListing }
  'agentMemory.read': { request: { target: AgentMemoryTarget; name: string }; response: AgentMemoryText }
  'agentMemory.write': { request: { target: AgentMemoryTarget; name: string; text: string; expectedModifiedAt: number }; response: { modifiedAt: number } }
  'agentMemory.delete': { request: { target: AgentMemoryTarget; name: string }; response: { indexLinesRemoved: number } }
  'uiSettings.get': { request: Record<string, never>; response: UiSettingsValue }
  'uiSettings.save': { request: { value: UiSettingsValue }; response: Done }
  'sessionGroups.list': { request: Record<string, never>; response: readonly SessionGroupDefinition[] }
  'sessionGroups.save': { request: { groups: readonly SessionGroupDefinition[] }; response: Done }
  'agentSettings.get': { request: Record<string, never>; response: AgentSettingsValue }
  'agentSettings.save': { request: { value: AgentSettingsValue }; response: Done }
  'agentSettings.setAutoCompact': { request: { agentId: AgentSettingsAgentId; enabled: boolean }; response: Done }
  'worktreeSettings.get': { request: Record<string, never>; response: WorktreeSettingsValue }
  'worktreeSettings.save': { request: { value: WorktreeSettingsValue }; response: Done }
  'projectSetup.get': { request: { projectPath: string }; response: { setup: string[] | null } }
  'projectSetup.save': { request: { projectPath: string; setup: string[] }; response: Done }
  'fileChangesSettings.get': { request: Record<string, never>; response: FileChangesSettingsValue }
  'fileChangesSettings.save': { request: { value: FileChangesSettingsValue }; response: Done }
  'versioningSettings.get': { request: Record<string, never>; response: VersioningSettingsValue }
  'versioningSettings.save': { request: { value: VersioningSettingsValue; field?: VersioningSettingsField }; response: Done }
  'rate.get': { request: Record<string, never>; response: RateMonitorSnapshot }
  'rate.refresh': { request: Record<string, never>; response: RateMonitorSnapshot }
  'rate.debugStatus': { request: Record<string, never>; response: RateMonitorDebugStatus }
  /** Local only: the attention queue's state and recent decisions; never in `RemoteControlPeerConst.controlOperations`. */
  'attention.debugStatus': { request: Record<string, never>; response: import('./attention').AttentionDebugStatus }
  'sessions.model': { request: { sessionId: string }; response: SessionModelReading }
  'sessions.documents': { request: { sessionId: string }; response: SessionDocumentsReading }
  'sessions.openDocument': { request: { sessionId: string; path: string }; response: SessionDocumentOpened }
  /** Local only: never in `RemoteControlPeerConst.controlOperations`. */
  'app.restart': { request: Record<string, never>; response: Done }
  /** Local only: the owning computer runs the recovery; never in `RemoteControlPeerConst.controlOperations`. */
  'sessions.limitRecovery': { request: { sessionId: string; action: import('../limitRecovery/limitRecoveryApi.types').LimitRecoveryAction }; response: Done }
  /** Local only: act on a surfaced blocked wake-up line; never in `RemoteControlPeerConst.controlOperations`. */
  'sessions.notifyAction': {
    request: { sessionId: string; id: string; action: 'read-draft' | 'send-now' | 'dismiss'; clearDraft?: string }
    response: { ok: true; draft?: string | null; outcome?: 'delivered' | 'typed' | 'deferred' | 'gone' | 'dismissed' }
  }
  /** Local only: register, list, cancel, or trigger persistent session waits; never in `RemoteControlPeerConst.controlOperations`. */
  'sessions.wait': { request: SessionWaitCreateRequest; response: SessionWaitRegisterResult }
  'sessions.waits': { request: { sessionId?: string }; response: { waits: readonly SessionWaitInfo[] } }
  'sessions.unwait': { request: { sessionId: string; id?: string; all?: true }; response: { removed: number } }
  'sessions.waitCheckNow': { request: { sessionId: string; id: string }; response: { triggered: boolean; detail?: string } }
  'sessions.scriptOutput': { request: { sessionId: string; runId: string }; response: SessionScriptOutput }
  /** Local only: never in `RemoteControlPeerConst.controlOperations`. */
  'sessions.scriptLastLines': { request: { sessionId: string }; response: readonly { runId: string; line: string | null }[] }
  'sessionTasks.list': { request: { sessionIds: string[] }; response: Record<string, SessionTaskListing> }
  'sessionTasks.transcript': {
    request: { sessionId: string; subagentId: string; known?: string }
    response: SessionSubagentTranscript
  }
  'sessionTasks.shellOutput': {
    request: { sessionId: string; shellId: string; known?: string }
    response: SessionShellOutput
  }
  'sessionTasks.open': {
    request: { sessionId: string; task: TabControlTaskRef; title: string }
    response: { panelId: string }
  }
  'sessionTasks.openWorkflow': {
    request: { sessionId: string }
    response: { panelId: string }
  }
  'sessionTasks.openProcesses': {
    request: { sessionId: string }
    response: { panelId: string }
  }
  /**
   * Window only, never in `RemoteControlPeerConst.controlOperations`: an agent task's pane in its
   * parent's split, or the session tab of the terminal it was handed to (a record holds its id).
   */
  'agentTasks.openRun': {
    request: { taskId: string }
    response: { panelId: string }
  }
  /**
   * Window only (D17): an interrupted task continues headless by its native id, on its own profile,
   * with a turn that says it was interrupted. Refused while a terminal owns the conversation.
   */
  'agentTasks.continue': {
    request: { taskId: string }
    response: { state: AgentTaskState }
  }
  /**
   * Window only (D17): the person overrides one decision of a task with an option the decision names,
   * such as the saved side of a file the SVN merger settled (D16). Refused during the checks and later.
   */
  'agentTasks.override': {
    request: { taskId: string; decisionId: string; option: string }
    response: { decisionId: string }
  }
  'directoryNotes.get': {
    request: { sessionId: string }
    response: DirectoryNotesSnapshot
  }
  'directoryNotes.save': { request: { sessionId: string; notes: readonly DirectoryNote[] }; response: Done }
  'directoryNotes.importPrompt': { request: { sessionId: string }; response: DirectoryNotesImportResult }
  /** Exactly one of `session` and `project` (any directory inside a catalog project). */
  'projectTodos.list': {
    request: { session?: RemoteControlSessionSelector; project?: string; filter?: ProjectTodosQuery }
    response: ProjectTodosSnapshot
  }
  'projectTodos.apply': {
    request: { session?: RemoteControlSessionSelector; project?: string; operation: ProjectTodoOperation }
    response: ProjectTodosSnapshot
  }
  'projectTodos.restore': {
    request: { session?: RemoteControlSessionSelector; project?: string; id: string }
    response: ProjectTodosSnapshot
  }
  'projectTodos.open': { request: { session: RemoteControlSessionSelector; view?: ProjectTodosPlace }; response: TabControlTodosOpenedDto }
  /** Local only: Timed sessions scheduler operations; never in `RemoteControlPeerConst.controlOperations`. */
  'timedSessions.list': { request: Record<string, never>; response: TimedSessionsListView }
  'timedSessions.get': { request: TimedSessionGetRequest; response: TimedSessionView }
  'timedSessions.preview': { request: TimedSessionPreviewRequest; response: TimedSchedulePreview }
  'timedSessions.create': { request: TimedSessionCreateRequest; response: TimedSessionView }
  'timedSessions.update': { request: TimedSessionUpdateRequest; response: TimedSessionView }
  'timedSessions.delete': { request: TimedSessionDeleteRequest; response: { scheduleId: string; deleted: true } }
  'timedSessions.setEnabled': { request: TimedSessionSetEnabledRequest; response: TimedSessionsListView }
  'timedSessions.runNow': { request: TimedSessionRunNowRequest; response: TimedSessionRunNowResult }
  'timedSessions.close': { request: TimedSessionCloseRequest; response: TimedSessionCloseResult }
  'timedSessions.history': { request: TimedSessionHistoryRequest; response: TimedSessionHistoryResult }
}

/** Everything the window can call: the protocol's operations and the client's own. */
export type AppControlOperationMap = RemoteControlOperationMap & AppOperationMap

export type AppControlOperation = keyof AppControlOperationMap & string
export type AppControlRequest<K extends AppControlOperation> = AppControlOperationMap[K]['request']
export type AppControlResponse<K extends AppControlOperation> = AppControlOperationMap[K]['response']
