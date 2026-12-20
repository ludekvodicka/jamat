import { ServiceControlIpc } from './remoteControl/serviceControlIpc'
import { AppRestartOperations } from './debug/appRestartOperations'
import { HostPingLoop } from './debug/hostPingLoop'
import { OriginalTreeRemoval } from './originalTreeRemoval'
import { FileViewerMediaView } from '../../lib-orchestrator/fileViewer/fileViewerMediaView'
import { SessionNotices } from './sessions/sessionNotices'
import { ServiceChannels } from '../../lib-orchestrator/clientApi/serviceChannels'
import { SessionEvents } from './sessions/sessionEvents'
import { StaleSessionTabs } from './sessions/staleSessionTabs'
import { SessionAttention } from './attention/sessionAttention'
import { ChangedPathHints } from './terminals/changedPathHints'
import { SessionSharedItems } from './tabs/sessionSharedItems'
import { RemoteSessionContent } from './remoteControl/remoteSessionContent'
import { PairingImport } from './remoteControl/pairingImport'
import { ServiceTabRequestsIpc } from './tabs/serviceTabRequestsIpc'
import type { RemoteControlListenerSettings } from '../../lib-orchestrator/remoteControl/remotePeerListener.types'
import { AccountProblem } from '../../lib-orchestrator/agentAccounts/accountProblem'
import { SessionTaskAccess } from './sessionTasks/sessionTaskAccess'

import { SessionViewItemsStore } from './tabs/sessionViewItemsStore'
import { RemoteContentPages } from './remoteControl/remoteContentPages'
import { RemoteChangesAccess } from './remoteControl/remoteChangesAccess'
import { RemoteSidebarAccess } from './remoteControl/remoteSidebarAccess'
import { RemoteContentAccess } from './remoteControl/remoteContentAccess'
import { RemoteReviewAccess } from './remoteControl/remoteReviewAccess'
import { RemoteSessionViews } from './remoteControl/remoteSessionViews'
import { RemoteSessionActions } from './remoteControl/remoteSessionActions'
import { CatalogSection } from '../../lib-orchestrator/projectManager/catalog/catalogSection'
import { AppClientUiReport } from '../../lib-orchestrator/shared/appClientUiReport'
import { DetectionRefusal } from '../../lib-orchestrator/terminalDetector/detectionRefusal'
import { randomUUID } from 'node:crypto'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { ConfigStore } from '../../lib-orchestrator/configStore/configStore'
import { FileChangesManager } from '../../lib-orchestrator/fileChangesManager/fileChangesManager'
import { VcsStatusView } from '../../lib-orchestrator/fileChangesManager/vcsStatusView'
import { GitCommitManager } from '../../lib-orchestrator/git/gitCommitManager'
import { GitInvoker } from '../../lib-orchestrator/git/gitInvoker'
import { SvnCommitManager } from '../../lib-orchestrator/svn/svnCommitManager'

import { FileViewer } from '../../lib-orchestrator/fileViewer/fileViewer'
import { PastedFileStore } from '../../lib-orchestrator/pastedFiles/pastedFileStore'
import { ProjectManager } from '../../lib-orchestrator/projectManager/projectManager'
import { RateMonitor } from '../../lib-orchestrator/rateMonitor/rateMonitor'
import { AgentCliUpdates } from '../../lib-orchestrator/agentCliUpdates/agentCliUpdates'
import { AgentCliUpdateSources } from '../../lib-orchestrator/agentCliUpdates/agentCliUpdateSources'
import { ServiceAgentCliUpdatesIpc } from './agentCliUpdates/serviceAgentCliUpdatesIpc'
import { RateMonitorSources } from '../../lib-orchestrator/rateMonitor/rateMonitorSources'
import { RemoteControl } from '../../lib-orchestrator/remoteControl/remoteControl'
import { RemoteControlFiles } from '../../lib-orchestrator/remoteControl/remoteControlFiles'
import { RemoteControlInstanceRegistry } from '../../lib-orchestrator/remoteControl/remoteControlInstanceRegistry'
import { RemoteControlTerminal } from '../../lib-orchestrator/remoteControl/remoteControlTerminal'
import {
  SessionManager,
  SessionNotifier,
  SessionWaitsStore,
  SvnRevWaitPoller,
  TicketWaitPoller,
} from '../../lib-orchestrator/sessionManager/sessionManager'
import { SessionEraseView } from '../../lib-orchestrator/sessionManager/sessionEraseView'
import { SessionModelReader } from '../../lib-orchestrator/sessionModelReader/sessionModelReader'
import { SessionDocumentsReader } from '../../lib-orchestrator/sessionDocuments/sessionDocumentsReader'
import { SessionTasks } from '../../lib-orchestrator/sessionTasks/sessionTasks'
import { SessionTranscriptReader } from '../../lib-orchestrator/sessionTranscriptReader/sessionTranscriptReader'
import { AntigravityConfigHome } from '../../lib-orchestrator/shared/antigravityConfigHome'
import { OrchestratorPaths } from '../../lib-orchestrator/shared/orchestratorPaths'
import { RunTools } from '../../lib-orchestrator/sessionManager/runToolsView'
import { AgentTasksComposition } from './agentTasks/agentTasksComposition'
import { AgentTasksOperations } from './agentTasks/agentTasksOperations'
import { AgentTaskAttentionSource } from './attention/agentTaskAttentionSource'
import { FedHostConnection, type HostConnectionSnapshot } from '../../lib-orchestrator/hostClient/hostConnection'
import { TerminalPortClient } from '../../lib-orchestrator/sessionManager/terminalPortClient'
import type { TerminalProcessEvent } from '../../lib-orchestrator/sessionManager/terminalProcess.types'
import type { ProcessCalls } from '../../lib-orchestrator/shared/processCalls'
import { HostDescriptorPaths } from '../../lib-orchestrator/hostClient/hostDescriptorPaths'
import type { ServiceCaller } from '../../lib-orchestrator/clientApi/serviceTransport.types'
import { RunawayTracker } from '../../lib-orchestrator/perfMonitor/runawayTracker'
import type { WorkerPerfSample } from './perf/workerPerfSampler'
import type { PerfMonitor } from '../../lib-orchestrator/perfMonitor/perfMonitor'
import type { PerfNames } from '../../lib-orchestrator/perfMonitor/perfNames'
import type { PerfWorkerName } from '../../lib-orchestrator/perfMonitor/perfRecord.types'
import { SnapinsManager } from '../../lib-orchestrator/snapins/snapinsManager'
import { BuiltInSnapins } from '../../lib-orchestrator/snapins/builtInSnapinsView'
import { SvnInvoker } from '../../lib-orchestrator/svn/svnInvoker'
import { SvnWorktreeManager } from '../../lib-orchestrator/svn/svnWorktreeManager'
import { SnapinsOperations } from './snapins/snapinsOperations'
import { TicketPlanOpener } from './snapins/ticketPlanOpener'
import { SessionTicketCloser } from './snapins/sessionTicketCloser'
import { TicketsOperations } from './snapins/ticketsOperations'
import { PlansOperations } from './snapins/plansOperations'
import { PlansSettingsSection } from './snapins/plansSettingsSection'
import { PlansSettingsOperations } from './snapins/plansSettingsOperations'
import { TicketsSettingsOperations } from './snapins/ticketsSettingsOperations'
import { SnapinsPorts } from './snapins/snapinsPorts'
import { SnapinsSettingsSection } from './snapins/snapinsSettingsSection'
import { TicketsSettingsSection } from './snapins/ticketsSettingsSection'
import { TortoiseCommitDialog } from '../../lib-orchestrator/shared/tortoiseCommitDialog'
import { OpenedPathsStore } from '../../lib-orchestrator/terminalDetector/register/openedPathsStore'
import { TerminalDetector } from '../../lib-orchestrator/terminalDetector/terminalDetector'
import type { AppClientUiEventArgs, AppClientUiIpcEventMap } from '../../lib-orchestrator/clientApi/appClientUiIpc'
import { AgentModels } from '../../lib-orchestrator/clientApi/agentModels'
import { AgentSettings, type AgentSettingsAgentId } from '../../lib-orchestrator/clientApi/agentSettings'
import { ErrorText } from '../../lib-orchestrator/shared/errorText'
import { TerminalTargetCodec } from '../../lib-orchestrator/clientApi/terminalTarget'
import { AgentSettingsSection } from './agents/agentSettingsSection'
import { AgentSettingsOperations } from './agents/agentSettingsOperations'
import { AgentAccounts } from '../../lib-orchestrator/agentAccounts/agentAccounts'
import { AntigravityLogins } from '../../lib-orchestrator/agentAccounts/antigravityLogins'
import { AgentTaskStates } from '../../lib-orchestrator/agentTasks/agentTaskStates'
import { AccountBroker } from '../../lib-orchestrator/agentAccounts/accountBroker'
import { AccountCallerLog, AccountUsageLog } from '../../lib-orchestrator/agentAccounts/accountCallerLogView'
import { builtInAccountProfiles } from '../../lib-orchestrator/agentAccounts/builtInAccountsView'
import { AccountsSection } from './accounts/accountsSection'
import { AccountsStorageSection } from './accounts/accountsStorageSection'
import { AccountsOperations } from './accounts/accountsOperations'
import { AccountBrokerCommand } from './accounts/accountBrokerCommand'
import { AutolauncherConnection } from './autolauncher/autolauncherConnection'
import { AutolauncherManager } from './autolauncher/autolauncherManager'
import { AutolauncherTarget } from './autolauncher/autolauncherTarget'
import { WindowsLauncherSetup } from './autolauncher/windowsLauncherSetup'
import { ClientStatePaths } from '../../lib-orchestrator/shared/clientStatePaths'
import { ReviewInteractionAccess } from './versioning/reviewInteractionAccess'
import { VersioningReviewStore } from './versioning/versioningReviewStore'
import { VersioningCommitMessageStore } from './versioning/versioningCommitMessageStore'
import { CommitActionsRunner } from './versioning/commitActionsRunner'
import { CommitActionsOperations } from './versioning/commitActionsOperations'
import { UnreadableCommitFilesNotice } from './versioning/unreadableCommitFilesNotice'
import { CompletedAttention } from './sessions/completedAttention'
import { FinishAttention } from './sessions/finishAttention'
import { AttentionOperations } from './attention/attentionOperations'
import { AttentionQueue } from './attention/attentionQueue'
import { CommitAttentionSource } from './attention/commitAttentionSource'
import { MergeAttentionSource } from './attention/mergeAttentionSource'
import { RemoteInboundSessions } from './attention/remoteInboundSessions'
import { ServiceAttentionIpc } from './attention/serviceAttentionIpc'
import { SessionWaitAttentionSource } from './attention/sessionWaitAttentionSource'
import { MainCopyUpdateNotice } from './sessions/mainCopyUpdateNotice'
import { ServiceContextCompactionIpc } from './contextCompaction/serviceContextCompactionIpc'
import { ContextCompactionCooldowns } from './contextCompaction/contextCompactionCooldowns'
import { DirectoryNotesOperations } from './directoryNotes/directoryNotesOperations'
import { ProjectTodosOperations } from './projectTodos/projectTodosOperations'
import { TimedSessionsStore } from '../../lib-orchestrator/timedSessions/timedSessionsStore'
import { TimedSessionsManager } from './timedSessions/timedSessionsManager'
import { TimedSessionsOperations } from './timedSessions/timedSessionsOperations'
import { FileDiffWorker } from './fileChanges/diff/fileDiffWorker'
import { FileChangesSettingsOperations } from './fileChanges/fileChangesSettingsOperations'
import { VersioningSettingsOperations } from './versioning/versioningSettingsOperations'
import { ServiceVersioningCommitIpc } from './versioning/serviceVersioningCommitIpc'
import { ExternalDiffLauncher } from './versioning/externalDiffLauncher'
import { VersioningCommitManager } from './versioning/versioningCommitManager'
import { VersioningWorkflowAccess } from './versioning/versioningWorkflowAccess'
import { SessionReviewPortAdapter } from './versioning/sessionReviewPortAdapter'
import { MainFinishPortAdapter } from './sessions/mainFinishPortAdapter'
import { WorktreeSettingsOperations } from './worktrees/worktreeSettingsOperations'
import { VersioningSettings } from '../../lib-orchestrator/versioning/versioningSettings'
import { WorktreeAgentTasks } from '../../lib-orchestrator/worktrees/worktreeAgentTasks'
import { VersioningSettingsSection } from './versioning/versioningSettingsSection'
import { WorktreeSettingsSection } from './worktrees/worktreeSettingsSection'
import { FileChangesAccess } from './fileChanges/fileChangesAccess'
import { ServiceFileChangesIpc } from './fileChanges/serviceFileChangesIpc'
import { FileViewerAccess } from './fileViewer/fileViewerAccess'
import { ServiceFileViewerIpc } from './fileViewer/serviceFileViewerIpc'
import { TokenUsageWorker } from './tokenUsage/tokenUsageWorker'
import { SvnAssemblyWorker } from './worktrees/svnAssemblyWorker'
import { SessionUncommittedWorker } from './sessionUncommitted/sessionUncommittedWorker'
import { SessionUncommittedOperations } from './sessionUncommitted/sessionUncommittedOperations'
import { ServiceSessionUncommittedIpc } from './sessionUncommitted/serviceSessionUncommittedIpc'
import { SessionUncommittedCandidates } from '../../lib-orchestrator/sessionManager/sessionUncommittedView'
import { TokenUsageOperations } from './tokenUsage/tokenUsageOperations'
import { RateMonitorOperations } from './rateMonitor/rateMonitorOperations'
import { SessionNotifyDelivery } from './sessions/sessionNotifyDelivery'
import { AntigravityLimitReader } from '../../lib-orchestrator/limitRecovery/antigravityLimitReader'
import { LimitRecovery } from '../../lib-orchestrator/limitRecovery/limitRecovery'
import { ClaudeLimitReader } from '../../lib-orchestrator/limitRecovery/claudeLimitReader'
import { ConversationMoversView } from '../../lib-orchestrator/projectManager/conversationMoversView'
import { ContinuationDelivery } from './continuation/continuationDelivery'
import { LimitRecoveryDelivery } from './limitRecovery/limitRecoveryDelivery'
import { LimitRecoveryOperations } from './limitRecovery/limitRecoveryOperations'
import { SessionLimitReads } from './limitRecovery/sessionLimitReads'
import { SessionNotifyOperations } from './sessions/sessionNotifyOperations'
import { SessionWaitOperations } from './sessions/sessionWaitOperations'
import { RemarkableManager } from './remarkable/remarkableManager'
import { ServiceRemarkableIpc } from './remarkable/serviceRemarkableIpc'
import { RemarkableSettingsSection } from './remarkable/settings/remarkableSettingsSection'
import { RemarkableStorageSection } from './remarkable/settings/remarkableStorageSection'
import { RemarkableCli } from './remarkable/sidecar/remarkableCli'
import { RemarkableSidecarInstaller } from './remarkable/sidecar/remarkableSidecarInstaller'
import { RemarkableSidecarSource } from './remarkable/sidecar/remarkableSidecarSource'
import { RemarkableCredentialStore } from './remarkable/storage/remarkableCredentialStore'
import { RemarkableRunStore } from './remarkable/storage/remarkableRunStore'
import { GatewayOutboundClient } from './remoteControl/gatewayOutboundClient'
import { GatewayPeerClient } from './remoteControl/gatewayPeerClient'
import { PeerWorkService } from './remoteControl/peerWorkService'
import { RemoteControlAudit } from './remoteControl/remoteControlAudit'
import type { PeerProcessIdentity } from '../../lib-orchestrator/remoteControl/peerProcess.types'
import { RemoteSessionSnapshots } from './remoteControl/remoteSessionSnapshots'
import { RemoteControlPairingManager } from './remoteControl/remoteControlPairingManager'
import { RemoteControlServer } from './remoteControl/remoteControlServer'
import { RemoteControlInstanceStore } from './remoteControl/remoteControlInstanceStore'
import { RemoteControlSettingsSection } from './remoteControl/remoteControlSettingsSection'
import { RemoteEndpointIdentityStore } from './remoteControl/remoteEndpointIdentityStore'
import { RemoteInboundApprovalManager } from './remoteControl/remoteInboundApprovalManager'
import { RemotePeerCredentialStore } from './remoteControl/remotePeerCredentialStore'
import { RemoteProfileLifecycle } from './remoteControl/remoteProfileLifecycle'
import { ServiceRemoteSettingsIpc } from './remoteControl/serviceRemoteSettingsIpc'
import { SessionModelOperations } from './sessionModel/sessionModelOperations'
import { SessionDocumentsOperations } from './sessionDocuments/sessionDocumentsOperations'
import { SessionTasksOperations } from './sessionTasks/sessionTasksOperations'
import { SessionTranscriptAccess } from './sessionTranscript/sessionTranscriptAccess'
import { HistoricSessionsOperations } from './sessions/historicSessionsOperations'
import { AgentMemoryOperations } from './agentMemory/agentMemoryOperations'
import { AgentMemory } from '../../lib-orchestrator/agentMemory/agentMemory'
import { HistoricSessions } from './sessions/history/historicSessions'
import { SkillLinkInstaller } from './skills/skillLinkInstaller'
import type { ScriptRunCollapsed } from '../../lib-orchestrator/clientApi/scriptRunHandOff.types'
import { TabControlBroker } from './tabs/tabControlBroker'
import { TabFileOpenResolver } from './tabs/tabFileOpenResolver'
import { AutomationGroupsCleanup } from './sessionGroups/automationGroupsCleanup'
import { DefaultSectionInsertion } from './sessionGroups/defaultSectionInsertion'
import { TicketsGroupTitle } from './sessionGroups/ticketsGroupTitle'
import { RemoteSessionGroups } from './sessionGroups/remoteSessionGroups'
import { SessionGroups } from '../../lib-orchestrator/sessionManager/sessionGroups'
import { SessionGroupsOperations } from './sessionGroups/sessionGroupsOperations'
import { SessionGroupsSection } from './sessionGroups/sessionGroupsSection'
import { UiSettingsOperations } from './uiSettings/uiSettingsOperations'
import { UiSettingsSection } from './uiSettings/uiSettingsSection'
import type { ShellPort } from '../../lib-orchestrator/shared/shellPort.types'
import type { ServiceTransport } from '../../lib-orchestrator/clientApi/serviceTransport.types'
import type { OrchestratorApi, OrchestratorPresentation } from '../../lib-orchestrator/clientApi/orchestratorApi.types'
import type { ConfigSections } from '../../lib-orchestrator/clientApi/configSections.types'
import type { ProcessCallContext } from '../../lib-orchestrator/shared/processCalls'

import type { OrchestratorRuntime, OrchestratorEvent } from '../../lib-orchestrator/clientApi/orchestratorProcess.types'
export interface OrchestratorTransport { invoke(method: string, args: unknown[], context: ProcessCallContext): Promise<unknown>; event(target: string, name: string, payload: unknown): void }

export class OrchestratorHub {
  private readonly controlIpc: ServiceControlIpc
  private quitting: boolean
  private disposal: Promise<boolean> | null
  private readonly pingLoop: HostPingLoop
  private readonly fileMedia: FileViewerMediaView
  static readonly ipcChannelsConst = ServiceChannels.merge([
    ServiceControlIpc.channelsConst, ServiceRemoteSettingsIpc.channelsConst, ServiceTabRequestsIpc.channelsConst,
    ServiceVersioningCommitIpc.channelsConst, ServiceFileChangesIpc.channelsConst,
    ServiceFileViewerIpc.channelsConst, ServiceRemarkableIpc.channelsConst,
    ServiceContextCompactionIpc.channelsConst, ServiceAgentCliUpdatesIpc.channelsConst,
    ServiceAttentionIpc.channelsConst,
  ] as const)
  private static readonly describedAgentsConst: readonly AgentSettingsAgentId[] = ['claude', 'codex', 'antigravity']

  private readonly notices: SessionNotices
  private readonly unreadableCommitFiles: ReturnType<typeof UnreadableCommitFilesNotice.of>
  private readonly sessionEvents: SessionEvents
  private readonly staleTabs: StaleSessionTabs
  private readonly sessionAttention: SessionAttention
  readonly api: OrchestratorApi
  readonly transport: OrchestratorTransport
  private readonly shell: ShellPort
  private readonly serviceTransport: ServiceTransport
  private readonly gatewayCalls: ProcessCalls
  private readonly perf: PerfMonitor
  private readonly configStore: ConfigStore
  private readonly pastedFiles: PastedFileStore
  private readonly autolauncher: AutolauncherManager
  private readonly event: (event: OrchestratorEvent) => void
  private presentation: OrchestratorPresentation
  private readonly gatewayTerminals: TerminalPortClient
  private readonly hostConnection: FedHostConnection
  private hostConnectionDebug: HostConnectionSnapshot['debug'] | null
  private readonly sessionGroups: RemoteSessionGroups
  private readonly automationGroupsCleanup: AutomationGroupsCleanup
  private readonly ticketsGroupInsertion: DefaultSectionInsertion
  private readonly scheduledGroupInsertion: DefaultSectionInsertion
  private readonly ticketsGroupTitle: TicketsGroupTitle
  private readonly tabRequestsIpc: ServiceTabRequestsIpc
  private readonly tabControlBroker: TabControlBroker
  private readonly projects: ProjectManager
  private readonly sessions: SessionManager
  private readonly remoteControlServer: RemoteControlServer
  private readonly remoteControl: RemoteControl
  private readonly remoteConnections: GatewayOutboundClient
  private readonly remoteInbound: GatewayPeerClient
  private readonly peerWork: PeerWorkService
  private readonly peerProcessIdentity: () => PeerProcessIdentity
  private readonly remoteSettingsIpc: ServiceRemoteSettingsIpc
  private readonly remotePairing: RemoteControlPairingManager
  private readonly remoteInboundApproval: RemoteInboundApprovalManager
  private readonly remoteListener: GatewayPeerClient
  private readonly remoteListenerSettings: () => RemoteControlListenerSettings
  private readonly skillLinks: SkillLinkInstaller
  private readonly terminalDetector: TerminalDetector
  private readonly sessionViewItems: SessionViewItemsStore
  private readonly commits: VersioningCommitManager
  private readonly versioningCommitIpc: ServiceVersioningCommitIpc
  private readonly fileDiffWorker: FileDiffWorker
  private readonly svnAssemblyWorker: SvnAssemblyWorker
  private readonly uncommitted: SessionUncommittedWorker
  private readonly uncommittedOps: SessionUncommittedOperations
  private readonly sessionUncommittedIpc: ServiceSessionUncommittedIpc
  private readonly fileChanges: FileChangesManager
  private readonly fileViewer: FileViewer
  private readonly fileChangesAccess: FileChangesAccess
  private readonly fileChangesIpc: ServiceFileChangesIpc
  private readonly remoteChangesAccess: RemoteChangesAccess
  private readonly remoteContentAccess: RemoteContentAccess
  private readonly fileViewerAccess: FileViewerAccess
  private readonly fileViewerIpc: ServiceFileViewerIpc
  private readonly remarkable: RemarkableManager
  private readonly remarkableIpc: ServiceRemarkableIpc
  private readonly settingsOperations: readonly { register(registry: RemoteControl['registry']): void }[]
  private readonly contextCompactionIpc: ServiceContextCompactionIpc
  private readonly directoryNotes: DirectoryNotesOperations
  private readonly projectTodos: ProjectTodosOperations
  private readonly rateMonitor: RateMonitor
  private readonly cliUpdates: AgentCliUpdates
  private readonly cliUpdatesIpc: ServiceAgentCliUpdatesIpc
  private readonly tokenUsage: TokenUsageWorker
  private readonly sessionNotifier: SessionNotifier
  private readonly sessionWaits: SessionWaitsStore
  private readonly ticketWaitPoller: TicketWaitPoller
  private readonly svnRevWaitPoller: SvnRevWaitPoller
  private readonly limitRecovery: LimitRecovery
  /** Read by the session manager's work-state monitor before it is assigned, hence the optional calls. */
  private readonly sessionTasks: SessionTasksOperations
  private readonly snapins: SnapinsManager
  private readonly timedSessions: TimedSessionsManager
  /** Set once the commit actions runner exists; until then nothing holds a session out of the archive. */
  private archiveHeld: (sessionId: string) => boolean = () => false
  private readonly finishAttention: FinishAttention
  private readonly attention: AttentionQueue
  private readonly attentionIpc: ServiceAttentionIpc
  private readonly agentTasks: AgentTasksComposition
  private readonly agentTasksOps: AgentTasksOperations

  private remoteRevision: number
  private readonly accounts: AgentAccounts
  private readonly antigravityLogins: AntigravityLogins
  private readonly callerLog: AccountCallerLog

  constructor(runtime: OrchestratorRuntime, shell: ShellPort, transport: ServiceTransport, gatewayCalls: ProcessCalls, perf: PerfMonitor, names: PerfNames, event: (event: OrchestratorEvent) => void) {
    this.presentation = { anythingVisible: false, accepting: [], seen: [], front: null, lastActivePanel: null }
    this.remoteRevision = 0
    this.shell = shell
    this.quitting = false
    this.disposal = null
    this.serviceTransport = transport
    this.gatewayCalls = gatewayCalls
    this.perf = perf
    this.event = event
    const context = runtime
    const applicationRoot = runtime.applicationRoot
    const build = runtime.build
    const configIdentity = runtime.config.identity.configIdentity
    const channel = runtime.config.runtimeChannel
    const perfNames = names

    this.notices = new SessionNotices(shell, id => this.tabTitleOf(id), (...args) => this.tabControlBroker.openWorkflow(...args), message => this.report(message))
    this.sessionEvents = new SessionEvents({
      refreshCommits: () => this.commits?.workflowChanged(),
      wakeSnapins: () => this.snapins?.wake(),
      notices: () => this.sessionAttention.seen(),
      attentionSeen: () => this.sessionAttention.refresh(),
      publishSessions: () => { this.broadcast('sessions:changed'); this.publishProjection() },
      publishControl: () => this.remoteControlServer.publishEvent('sessions.changed'),
      publishInbound: () => this.remoteInbound.publishEvent('sessions.changed'),
      publishActivity: () => this.remoteControl.activity.publish('sessions.changed'),
      titleOf: id => this.tabTitleOf(id), scriptRunCollapsed: (...args) => this.scriptRunCollapsed(...args), report: message => this.report(message),
    })
    this.staleTabs = new StaleSessionTabs({
      openSessionIds: () => [...new Set(this.shell.tabs.snapshot().flatMap((panel) => panel.sessionId !== null
        && this.shell.tabs.panelsOfTerminalTarget(TerminalTargetCodec.key({ kind: 'local', sessionId: panel.sessionId })).length > 0
        ? [panel.sessionId] : []))],
      knows: (sessionId) => this.sessions?.knowsSession(sessionId) ?? null,
      close: (sessionId) => this.closeTerminalPanels(TerminalTargetCodec.key({ kind: 'local', sessionId })),
    })
    this.finishAttention = new FinishAttention({ show: (notice) => {
      this.notices.show(notice)
    } })
    const workerPerf = (name: PerfWorkerName) => (sample: WorkerPerfSample): void => {
      this.perf.record([{ ...sample, v: 1, at: Date.now(), process: `worker:${name}`, pid: process.pid, build }])
    }
    this.hostConnection = new FedHostConnection()
    this.hostConnectionDebug = null
    this.gatewayTerminals = new TerminalPortClient(this.gatewayCalls, {
      userInput: marks => this.sessions.terminalActivity.userInput(marks),
      pendingInputHint: counts => this.sessions.terminalActivity.pendingInputHint(counts),
    })

    const configStore = this.configStore = ConfigStore.load(context.config.configDir, {
      // Without a snapshots directory the store is read-only and every save throws.
      snapshotsDirectory: OrchestratorPaths.configSnapshotsDirectory(configIdentity, channel),
      report: (message) => this.report(message),
      // Whose the key-less snapshots are is the consumer's to say, and on this machine they are the
      // catalog's: it was the only writer of config.json until `ui` arrived.
      legacySnapshotSection: CatalogSection.spec.key,
      statTtlMilliseconds: 1_000,
    })
    this.projects = new ProjectManager({
      claudeHomes: () => accounts.homesOf('claude'),
      configStore,
      configIdentity,
      channel,
      onError: (message) => this.report(message),
      removeTree: (path, onProgress) => OriginalTreeRemoval.remove(path, onProgress),
    })
    const launcherDirectory = join(dirname(OrchestratorPaths.defaultMachineRoot()), 'JamatLauncher')
    this.autolauncher = new AutolauncherManager({
      configDir: context.config.configDir, configIdentity, runtimeChannel: channel,
      ...AutolauncherTarget.recipe(runtime.isPackaged, applicationRoot, process.execPath,
        process.env.JAMAT_V3_SOURCE_CHECKOUT),
    }, launcherDirectory, process.platform === 'win32', new WindowsLauncherSetup(
      runtime.isPackaged ? join(runtime.resourcesPath, 'launcher') : join(applicationRoot, 'out', 'launcher'),
      launcherDirectory,
    ), new AutolauncherConnection(), snapshot => this.broadcast('autolauncher:changed', snapshot),
    runtime.isPackaged ? join(runtime.resourcesPath, 'launcher', 'node.exe') : join(applicationRoot, 'out', 'launcher', 'node.exe'))
    this.fileDiffWorker = new FileDiffWorker(context.fileDiffWorkerPath, undefined, workerPerf('fileDiff'))
    this.svnAssemblyWorker = new SvnAssemblyWorker(context.svnAssemblyWorkerPath, undefined, workerPerf('svnAssembly'))
    this.uncommitted = new SessionUncommittedWorker(context.sessionUncommittedWorkerPath,
      { cacheFile: join(OrchestratorPaths.directory(configIdentity, channel), 'session-claims.json') }, undefined, workerPerf('sessionUncommitted'))
    this.uncommittedOps = new SessionUncommittedOperations({
      worker: this.uncommitted,
      activities: () => this.sessions.snapshot().sessions,
      candidates: () => SessionUncommittedCandidates.of(this.sessions.recordsInTree(), this.sessions.snapshot().sessions),
      changed: () => { this.broadcast('sessions:uncommitted-changed'); this.remoteInbound?.publishEvent('sessions.changed') },
      log: (line) => AppClientUiReport.warning(line),
    })
    this.fileChanges = new FileChangesManager({
      perf: this.perf,
      diffExecutor: this.fileDiffWorker,
      transcriptResolver: this.projects.transcripts,
      statusObserved: (root, entries) => this.uncommittedOps.observeStatus(root, entries),
    })
    this.fileViewer = new FileViewer()
    this.fileMedia = new FileViewerMediaView(this.fileViewer)
    const sessionGroupsOperations = new SessionGroupsOperations(configStore, this.shell.sessionGroups, () => this.broadcast('state:session-groups-changed'))
    this.settingsOperations = [
      new UiSettingsOperations(configStore,
        () => { this.publishConfigSections(); this.broadcast('ui:settings-changed') },
        ui => this.event({ kind: 'config', value: { ui } })),
      // The same event an assignment sends, because a tree reads both back together: which sections
      // exist and which session is in one are two halves of one picture, and a window that learned
      // about the first alone would redraw with rows still filed under a section it just lost.
      sessionGroupsOperations,
      new AgentSettingsOperations(configStore, () => this.broadcast('agents:settings-changed')),
      new WorktreeSettingsOperations(configStore, (projectPath) => this.projects.authorizeProjectPath(projectPath)),
      new FileChangesSettingsOperations(configStore),
      new VersioningSettingsOperations(configStore),
    ]
    const antigravityAccountFile = join(OrchestratorPaths.directory(configIdentity, channel), 'antigravity-account.json')
    const accounts = new AgentAccounts({
      ...builtInAccountProfiles(process.env, antigravityAccountFile),
      accountsRoot: AccountsStorageSection.rootOf(configStore.readSection(AccountsStorageSection.spec), context.config.configDir),
      rates: () => this.rateMonitor?.snapshot?.()?.accounts ?? [],
      history: range => this.rateMonitor?.readHistory(range) ?? Promise.resolve([]),
      stored: () => configStore.readSection(AccountsSection.spec),
      store: value => {
        const result = configStore.saveSection(AccountsSection.spec, value)
        if (!result.ok) throw new Error(result.detail)
      },
      login: {
        open: async request => {
          const created = await this.sessions.createCommandSession({ directory: { mode: 'adHoc', path: request.home },
            account: { agentId: request.agentId, accountId: request.accountId }, title: `Login: ${request.label}` }, request.command, request.prepare)
          if (!created.ok) throw new AccountProblem(created.detail)
          await this.tabControlBroker.openTab(created.value.sessionId, created.value.tabTitle, { activate: true })
          return { sessionId: created.value.sessionId }
        },
        result: id => this.sessions.terminalResult(id),
        stop: async id => {
          const stopped = await this.sessions.stopSession(id)
          if (!stopped.ok) throw new AccountProblem(stopped.detail)
        },
      },
      hasRunningSession: (agentId, accountId) => this.sessions.hasAccountSession(agentId, accountId),
      onChanged: () => { this.broadcast('agents:settings-changed'); this.broadcast('usage:changed'); this.rateMonitor?.accountsChanged() },
    })
    this.accounts = accounts
    this.cliUpdates = new AgentCliUpdates(
      AgentCliUpdateSources.create(process.env, join(accounts.homeOf('claude', 'main'), 'settings.json')),
      () => this.broadcast('agentCliUpdates:changed'),
    )
    this.cliUpdatesIpc = new ServiceAgentCliUpdatesIpc(this.cliUpdates)
    const statusLineRates = RateMonitorSources.statusLine(join(OrchestratorPaths.directory(configIdentity, channel), 'rates'),
      (sessionId, launchId, at) => {
        const account = this.sessions.accountForLaunch(sessionId, launchId, at)
        if (account === null) return null
        if (account.agentId === 'antigravity') {
          const switchedAt = this.antigravityLogins?.switchedAt() ?? 0
          const startedAt = this.sessions.launchStartedAt(sessionId, launchId)
          if (switchedAt > 0 && (at <= switchedAt || (startedAt !== null && startedAt < switchedAt))) return null
        }
        return account.agentId === 'claude' || account.agentId === 'codex' || account.agentId === 'antigravity'
          ? { agentId: account.agentId, accountId: account.accountId }
          : null
      }, { sessionExists: (sessionId) => this.sessions.hasKnownSession(sessionId) })
    const rolloutRates = RateMonitorSources.rollouts(accounts.homeOf('codex', 'main'), () => accounts.list())
    this.rateMonitor = new RateMonitor({
      perf: this.perf,
      readings: async () => [...await statusLineRates.read(), ...await rolloutRates.read()],
      accounts: () => accounts.list(),
      sourceForAccount: (account, hooks) => RateMonitorSources.forAccount(account,
        accounts.homeOf(account.agentId, account.accountId), hooks, accounts.homeOf(account.agentId, 'main'),
        undefined, read => accounts.withProfile(account.agentId, account.accountId, read)),
      readingFloorAt: key => key.agentId === 'antigravity' && key.accountId === 'main'
        ? (this.antigravityLogins?.switchedAt() || null)
        : null,
      configIdentity,
      channel,
      // The same path the session snapshot takes: every workspace window draws the widget and the
      // Debug tab draws the section, and the monitor only says this when the content moved.
      onChanged: () => { this.antigravityLogins?.ratesChanged(); this.broadcast('rate:changed'); this.broadcast('usage:changed'); this.sessions?.ratesChanged(); this.limitRecovery?.ratesChanged() },
      onError: (message) => this.report(message),
    })
    const remoteIdentity = {
      configIdentity,
      runtimeChannel: channel,
      instanceId: randomUUID(),
      startedAt: Date.now(),
      applicationVersion: context.appVersion,
    }
    this.sessions = new SessionManager({
      archiveHeld: (sessionId) => this.archiveHeld(sessionId),
      connection: this.hostConnection,
      connectionDebug: () => {
        if (!this.hostConnectionDebug) throw new Error('Gateway connection diagnostics are not ready')
        return this.hostConnectionDebug
      },
      terminals: this.gatewayTerminals,
      terminalsFeed: this.gatewayTerminals,
      closeTerminals: () => this.gatewayTerminals.close(),
      perf: this.perf,
      accounts,
      rates: () => this.rateMonitor.snapshot().accounts ?? [],
      limitRecovery: (sessionId) => this.limitRecovery?.infoOf(sessionId) ?? null,
      blockedNotifies: (sessionId) => this.sessionNotifier?.blockedOf(sessionId) ?? [],
      waits: (sessionId) => this.sessionWaits?.snapshotFor(sessionId) ?? [],
      childWork: async (sessionId) => await this.sessionTasks?.runningWorkOf(sessionId) ?? null,
      instanceId: remoteIdentity.instanceId,
      skillRoots: () => this.skillLinks.roots(),
      // Electron's app path is this package; `app-host` stands beside it. It is named here rather
      // than measured in the library, which is bundled into `out/main` and can only measure that.
      applicationRoot,
      // The other place a Host can come from, and the only composer that has one: an installed
      // client ships the Host as a bundle under `resources/host`. In a development run there is no
      // such bundle - `runtime.resourcesPath` then names Electron's own resources - so it is `null`
      // and the source entry beside `applicationRoot` is what starts.
      resourcesRoot: runtime.isPackaged ? runtime.resourcesPath : null,
      configDir: context.config.configDir,
      configIdentity,
      channel,
      autoStartHost: !context.smoke,
      onChanged: () => {
        accounts.sessionsChanged()
        this.antigravityLogins?.sessionsChanged()
        this.sessionEvents.changed()
        this.uncommittedOps.sessionsChanged()
        this.reconcileTabs()
        this.pruneSessionViewItems()
        if (this.sessionNotifier !== undefined && (this.sessions.workerHandoffs().pending().some((item) => item.attempts === 0)
          || this.sessions.mainCopyUpdateNotices().pending().some((item) => item.attempts === 0)))
          this.sessionNotifier.nudge()
      },
      onError: (message) => this.report(message),
      // A session whose worktree ended, or whose Commit & close left nothing, goes as Remove takes it, and Remove's caller closes the tab.
      onRemovedItself: (sessionId) => {
        this.commits?.closeSessionReviews(sessionId)
        this.sessionWaits?.forgetSession(sessionId)
        this.closeTerminalPanels(TerminalTargetCodec.key({ kind: 'local', sessionId }))
        this.pruneSessionViewItems()
      },
      onMainCopyUpdated: (update) => this.notices.update(MainCopyUpdateNotice.of(update)),
      onScriptCollapsed: (event) => { this.staleTabs.collapsedRun(event.runId); this.sessionEvents.scriptCollapsed(event) },
      removeTree: (path, onProgress) => OriginalTreeRemoval.remove(path, onProgress),
      svnAssembly: this.svnAssemblyWorker,
      // Read per launch rather than captured once: `readSection` re-reads whenever the file's mtime
      // moved, so the switch in the tab reaches the next launch without a notification of its own.
      // The same shape and the same reason as `yoloFor` below: read per operation, so switching
      // the mode in the tab reaches the next one without a notification of its own.
      versioningModeOf: () => configStore.readSection(VersioningSettingsSection.spec).mode,
      processPriorityOf: () => AgentSettings.processPriorityOf(configStore.readSection(AgentSettingsSection.spec)),
      platformSettingsOf: () => configStore.readSection(WorktreeSettingsSection.spec),
      backupExcludesOf: () => configStore.readSection(WorktreeSettingsSection.spec).backupExcludes,
      addBackupExclude: (pattern) => {
        const trimmed = pattern.trim()
        if (trimmed === '') return { ok: false, detail: 'Backup exclude pattern must be non-empty' }
        const current = configStore.readSection(WorktreeSettingsSection.spec, { fresh: true })
        if (current.backupExcludes.includes(trimmed)) return { ok: true }
        const saved = configStore.saveSection(WorktreeSettingsSection.spec, {
          ...current,
          backupExcludes: [...current.backupExcludes, trimmed],
        })
        return saved.ok ? { ok: true } : { ok: false, detail: saved.detail }
      },
      yoloFor: (agentId) =>
        AgentSettings.yoloFor(configStore.readSection(AgentSettingsSection.spec), agentId),
      modelFor: (agentId) =>
        AgentSettings.modelFor(configStore.readSection(AgentSettingsSection.spec), agentId) ?? AgentModels.launchDefaultOf(agentId),
      effortFor: (agentId) =>
        AgentSettings.effortFor(configStore.readSection(AgentSettingsSection.spec), agentId),
      // The same view the two transcript readers below take, for the same reason: resolving a Codex
      // rollout is not free, and a view of one's own has no memo behind its index.
      transcripts: this.projects.transcripts,
      erase: {
        agents: SessionEraseView.agents({
          claudeHomes: () => accounts.homesOf('claude'),
          codexHome: accounts.homesOf('codex')[0],
          temporaryRoot: process.env.CLAUDE_CODE_TMPDIR || tmpdir(),
          transcripts: this.projects.transcripts,
        }),
        sessionFiles: (sessionId) => {
          this.sessionWaits?.forgetSession(sessionId)
          return this.pastedFiles.removeSession(sessionId)
        },
      },
    })
    const modelReader = new SessionModelReader({
      transcripts: this.projects.transcripts,
      claudeContextSnapshots: OrchestratorPaths.claudeContextSnapshotsDirectory(configIdentity, channel),
      antigravityContextSnapshots: OrchestratorPaths.antigravityContextSnapshotsDirectory(configIdentity, channel),
    })
    const historicSessions = new HistoricSessions(this.projects, this.sessions, modelReader)
    const sessionModel = new SessionModelOperations(modelReader, this.sessions)
    const sessionTasks = new SessionTasksOperations(new SessionTasks(this.projects.transcripts), this.sessions,
      {
        openTask: (tabTitle, item, intentId) => this.tabControlBroker.openTask(tabTitle, item, intentId),
        openWorkflow: (sessionId, tabTitle, intentId) => this.tabControlBroker.openWorkflow(sessionId, tabTitle, intentId),
        openProcesses: (sessionId, tabTitle) => this.tabControlBroker.openProcesses(sessionId, tabTitle),
      })
    this.sessionTasks = sessionTasks
    const transcriptReader = new SessionTranscriptReader({ transcripts: this.projects.transcripts })
    const transcriptAccess = new SessionTranscriptAccess(this.sessions, transcriptReader)
    const workspaceCallerOwnerIdOf = (caller: ServiceCaller): string | null =>
      this.serviceTransport.isCurrent(caller) && (caller.role === 'main' || caller.role === 'workspace')
        && this.presentation.accepting.includes(caller.windowId) ? caller.windowId : null
    const remarkableCredentialStore = new RemarkableCredentialStore(
      ClientStatePaths.remarkableCredentialFile(configIdentity, channel),
      configIdentity,
      channel,
      this.shell.cipher,
    )
    const remarkableInstaller = new RemarkableSidecarInstaller({
      sourceDirectory: RemarkableSidecarSource.resolve(
        runtime.isPackaged,
        applicationRoot,
        runtime.resourcesPath,
      ),
      toolsDirectory: ClientStatePaths.remarkableToolsDirectory(),
    })
    this.remarkable = new RemarkableManager({
      readSettings: () => configStore.readSection(RemarkableSettingsSection.spec),
      readStorage: () => configStore.readSection(RemarkableStorageSection.spec),
      workingContext: (sessionId) => this.sessions.workingContext(sessionId),
      credentialStore: remarkableCredentialStore,
      installer: remarkableInstaller,
      cli: new RemarkableCli({ executable: remarkableInstaller }),
      runStore: new RemarkableRunStore({
        runsDirectory: ClientStatePaths.remarkableRunsDirectory(configIdentity, channel),
        importsDirectory: ClientStatePaths.remarkableImportsDirectory(configIdentity, channel),
      }),
    })
    this.remarkableIpc = new ServiceRemarkableIpc(
      this.remarkable,
      configStore,
      remarkableCredentialStore,
      workspaceCallerOwnerIdOf,
    )
    this.fileChangesAccess = new FileChangesAccess(
      this.fileChanges,
      this.fileViewer,
      this.sessions,
      configStore,
    )
    this.fileChangesIpc = new ServiceFileChangesIpc(this.fileChangesAccess, workspaceCallerOwnerIdOf)
    const commitGit = new GitInvoker({ perf: this.perf })
    const reviewInteractions = new ReviewInteractionAccess()
    const externalDiff = new ExternalDiffLauncher({
      readBaseline: (request) => this.fileChanges.readBaseline(request),
      fileAccess: (owner, snapshot, file) => this.fileChangesAccess.ownedFileAccess(owner, snapshot, file),
      toolOf: () => configStore.readSection(VersioningSettingsSection.spec).diffTool,
      reportError: (detail) => AppClientUiReport.error(detail),
    })
    const commitReviews = new VersioningReviewStore(join(ClientStatePaths.directory(configIdentity, channel), 'commit-reviews.json'), (message) => this.report(message))
    const commitMessages = new VersioningCommitMessageStore(ClientStatePaths.commitMessagesFile(configIdentity, channel), (message) => this.report(message))
    const commitActions: CommitActionsRunner = new CommitActionsRunner(join(ClientStatePaths.directory(configIdentity, channel), 'commit-actions.json'),
      { report: (message) => this.report(message), changed: () => {
        this.broadcast('versioning:commit-changed')
        this.snapins?.wake()
      } })
    this.unreadableCommitFiles = UnreadableCommitFilesNotice.of([commitReviews.movedAside, commitMessages.movedAside])
    this.commits = new VersioningCommitManager({
      workflow: new VersioningWorkflowAccess(this.sessions, this.sessions.worktreeResultsStore()),
      interactions: reviewInteractions,
      splitReview: async (sessionId, vcs, scopeRoot, operationId) => {
      const title = this.sessions.snapshot().sessions.find((session) => session.sessionId === sessionId)?.tabTitle ?? 'Commit review'
      const answer = await this.tabControlBroker.openCommit(sessionId, title, vcs, scopeRoot, null, { intentId: operationId })
      if (!answer.ok) throw new Error(answer.error.detail)
      if (!answer.value.commitSessionId) throw new Error('The source did not create a separate review')
      return answer.value.commitSessionId
    },
      externalDiff: (owner, request) => externalDiff.launch(owner, request),
      externalDiffAvailable: () => {
        const tool = configStore.readSection(VersioningSettingsSection.spec).diffTool
        return tool.kind === 'external' && VersioningSettings.isDiffTool(tool)
      },
      reviews: commitReviews,
      messages: commitMessages,
      actions: commitActions,
      sessions: this.sessions,
      vcsStatus: new VcsStatusView(),
      fileAccess: (owner, snapshot, file) => this.fileChangesAccess.ownedFileAccess(owner, snapshot, file),
      snapshotOf: (owner, snapshot) => this.fileChangesAccess.ownedWorkingTreeSnapshot(owner, snapshot),
      git: new GitCommitManager(commitGit),
      svn: new SvnCommitManager(this.sessions.svnCommands, (root, paths, work) => this.sessions.withinSvnWrite(root, paths, work)),
      tortoise: new TortoiseCommitDialog(),
      onChanged: () => {
        this.broadcast('versioning:commit-changed')
        this.tabControlBroker.commitsChanged()
        this.remoteControl.activity.publish('commits.changed')
        // A paired viewer re-reads a shared review only on this event, so every draft change sends it,
        // the person's message edits included; open-session changes alone would leave its text stale.
        this.remoteInbound?.publishEvent('sessions.changed')
      },
      onOpenSessionsChanged: () => {
        this.broadcast('versioning:commit-open-sessions-changed')
        this.tabControlBroker.commitsChanged()
        this.remoteInbound?.publishEvent('sessions.changed')
      },
      committed: (receipt) => {
        this.sessions.noteCommitted(receipt)
        this.uncommittedOps.committed(receipt)
      },
    })
    this.versioningCommitIpc = new ServiceVersioningCommitIpc(this.commits, workspaceCallerOwnerIdOf, this.fileChangesAccess, async (sessionId, vcs, scope) => {
      const info = this.sessions.snapshot().sessions.find((session) => session.sessionId === sessionId)
      if (info?.life !== 'live') return { ok: false, error: { code: 'not-found', detail: 'The session is not live' } }
      return this.tabControlBroker.openCommit(sessionId, info.tabTitle, vcs, scope ?? null, null, { showRefusal: true })
    }, reviewInteractions)
    this.sessionUncommittedIpc = new ServiceSessionUncommittedIpc(this.uncommittedOps, workspaceCallerOwnerIdOf)
    const changedPathHints = new ChangedPathHints(this.fileChanges)
    this.terminalDetector = new TerminalDetector({
      workingContext: (sessionId) => this.sessions.workingContext(sessionId),
      // Names only. What an agent wrote about narrows which file a half-written token means, and it
      // authorizes opening none of them: every open still goes the file viewer's proven way.
      changedPaths: (context) => changedPathHints.read(context),
      register: OpenedPathsStore.load(
        OrchestratorPaths.terminalOpenedPathsFile(configIdentity, channel),
        (message) => this.report(message),
      ),
    })
    const sessionViewItems = this.sessionViewItems = new SessionViewItemsStore(join(ClientStatePaths.directory(configIdentity, channel), 'session-view-items.json'), (message) => this.report(message))
    const itemPages = new RemoteContentPages()
    sessionViewItems.subscribe(() => {
      this.event({ kind: 'session-items-changed' })
      this.remoteInbound.publishEvent('tabs.changed')
    })
    const tabFileResolver = new TabFileOpenResolver(this.sessions, this.fileViewer, this.terminalDetector)
    this.attention = new AttentionQueue({
      front: () => this.presentation.front,
      lastActivePanel: () => this.presentation.lastActivePanel,
      focus: async (panelId) => {
        // The return puts the person back to typing where they were.
        const focused = await this.tabControlBroker.focus(panelId, { caret: true })
        if (!focused.ok) this.report(`The tab before the attention queue could not be brought back: ${focused.error.detail}`)
      },
      inBackground: (operation) => this.tabControlBroker.inBackground(operation),
      autoSwitchEnabled: () => configStore.readSection(VersioningSettingsSection.spec).activateSessionOnCommit !== false,
      idleMilliseconds: () => VersioningSettings.idleMilliseconds(configStore.readSection(VersioningSettingsSection.spec)),
      returnEnabled: () => configStore.readSection(VersioningSettingsSection.spec).returnToPreviousSessionAfterCommit !== false,
      returnWindowMilliseconds: () => VersioningSettings.returnWindowMilliseconds(configStore.readSection(VersioningSettingsSection.spec)),
      ignoredLocalSessions: () => RemoteInboundSessions.of(this.remoteInbound?.snapshot() ?? [], this.sessions.snapshot().sessions),
      onChanged: () => this.broadcast('attention:changed'),
      report: (message) => this.report(message),
    })
    this.attentionIpc = new ServiceAttentionIpc(this.attention)
    this.tabControlBroker = new TabControlBroker(
      this.shell.tabs,
      tabFileResolver,
      this.commits,
      this.attention,
      {
        recordOpen: (open) => sessionViewItems.record(open),
        reportError: (message) => this.report(message),
        activateSessionOnCommit: () => configStore.readSection(VersioningSettingsSection.spec).activateSessionOnCommit !== false,
        activateSessionOnDocument: () => configStore.readSection(UiSettingsSection.spec).activateSessionOnDocument === true,
      },
    )
    const openWorkflow = async (sessionId: string, tabTitle: string): Promise<string | null> => {
      const opened = await this.tabControlBroker.openWorkflow(sessionId, tabTitle)
      return opened.ok ? opened.value.panelId : null
    }
    this.attention.register(new CommitAttentionSource({
      commits: this.commits,
      snapshot: () => this.sessions.snapshot(),
      projected: () => this.tabControlBroker.pendingProjectedReviews(),
      isOpening: (sessionId) => this.tabControlBroker.isOpeningCommit(sessionId),
      tabs: this.shell.tabs,
      showLocal: (review, title) => this.tabControlBroker.showCommitReview(review, title),
      showProjected: (id) => this.tabControlBroker.showProjectedReview(id),
    }))
    this.attention.register(new MergeAttentionSource({
      snapshot: () => this.sessions.snapshot(),
      tabs: this.shell.tabs,
      openWorkflow,
      showSession: (sessionId, tabTitle) => this.tabControlBroker.showSession(sessionId, tabTitle),
      agentTasks: () => this.agentTasks?.tasks.list() ?? [],
    }))
    this.attention.register(new SessionWaitAttentionSource({
      snapshot: () => this.sessions.snapshot(),
      tabs: this.shell.tabs,
      openWorkflow,
      showSession: (sessionId, tabTitle) => this.tabControlBroker.showSession(sessionId, tabTitle),
    }))
    this.sessionAttention = new SessionAttention(() => this.sessions.snapshot(), this.finishAttention, this.completedAttention(configStore), this.attention, this.shell.tabs, message => this.report(message))
    this.sessions.setReviewPort(new SessionReviewPortAdapter(this.commits))
    this.fileViewerAccess = new FileViewerAccess({
      viewer: this.fileViewer,
      sessions: this.sessions,
      restoreExternal:
      (ownerId, source, supportsDiff) =>
        this.fileChangesAccess.restoreExternal(ownerId, source, supportsDiff),
      // A detected panel proves itself again out of the register of opens, which main alone writes
      // and keeps across restarts for a week: a stored layout path that it never proved still
      // refuses rather than reopening itself unchecked.
      restoreDetected: (ownerId, source, supportsDiff) =>
        this.terminalDetector.wasOpened(source.path)
          ? this.fileViewer.openDetected(ownerId, source.sessionId, null, source.path, supportsDiff)
          : Promise.resolve({
            ok: false as const,
            code: 'proof-expired' as const,
            detail: DetectionRefusal.detailOf('file'),
          }),
      allowsDetected: (path) => this.terminalDetector.wasOpened(path),
      restoreWorkingTree: (ownerId, source) => this.fileChangesAccess.restoreWorkingTree(ownerId, source),
    })
    const sharedItems = new SessionSharedItems(this.sessions, this.fileViewer, sessionTasks, sessionViewItems)
    const peerAudit = new RemoteControlAudit(ClientStatePaths.controlAuditFile(configIdentity, channel), message => this.report(message))
    this.remoteContentAccess = new RemoteContentAccess(this.fileViewerAccess, this.fileViewer, tabFileResolver, this.sessions, peerAudit)
    this.remoteChangesAccess = new RemoteChangesAccess(this.fileChangesAccess,
      (view, source) => this.remoteContentAccess.allowsSource(view, source),
      (view, source) => this.remoteContentAccess.admitSource(view, source))
    this.fileViewerIpc = new ServiceFileViewerIpc(this.fileViewer, this.fileViewerAccess, workspaceCallerOwnerIdOf)
    this.tabRequestsIpc = new ServiceTabRequestsIpc(this.tabControlBroker, workspaceCallerOwnerIdOf,
      { page: (sessionId, cursor) => sessionViewItems.page(sessionId, cursor),
        open: (owner, sessionId, body) => sharedItems.open(owner, sessionId, body) },
    )
    const pastedFiles = this.pastedFiles = new PastedFileStore(OrchestratorPaths.pastedFilesDirectory(configIdentity, channel))
    const remoteTerminal = new RemoteControlTerminal(this.sessions, this.sessions.terminals, {
      onError: (message) => this.report(message),
      files: pastedFiles,
    })
    this.contextCompactionIpc = new ServiceContextCompactionIpc(remoteTerminal, transcriptAccess,
      new ContextCompactionCooldowns(OrchestratorPaths.contextCompactionCooldownsFile(configIdentity, channel), (message) => this.report(message)))
    this.sessions.setMainFinishPort(new MainFinishPortAdapter({ sessions: this.sessions, fileChanges: this.fileChanges,
      terminal: remoteTerminal, transcripts: transcriptAccess, commits: this.commits, uncommitted: this.uncommitted,
      commandOf: (vcs) => VersioningSettings.finishCommandOf(configStore.readSection(VersioningSettingsSection.spec), vcs) }))
    this.directoryNotes = new DirectoryNotesOperations(
      configStore,
      this.sessions,
      remoteTerminal,
      (directory) => this.broadcast('directoryNotes:changed', directory),
    )
    this.projectTodos = new ProjectTodosOperations({
      sessions: this.sessions,
      openTodos: (sessionId, tabTitle, view) => this.tabControlBroker.openTodos(sessionId, tabTitle, view),
      now: () => new Date(),
      user: ProjectTodosOperations.osUser(),
      onChanged: (project) => {
        this.broadcast('projectTodos:changed', project)
        this.remoteControl.activity.publish('projectTodos.changed', { project })
      },
    })
    const sessionGroups = this.sessionGroups = new RemoteSessionGroups(
      () => configStore.readSection(SessionGroupsSection.spec),
      this.shell.sessionGroups,
      () => this.broadcast('state:session-groups-changed'),
    )
    this.automationGroupsCleanup = new AutomationGroupsCleanup({
      assignments: this.shell.sessionGroups,
      sections: sessionGroupsOperations,
      log: (message) => console.log(message),
      report: (message) => this.report(message),
    })
    this.ticketsGroupInsertion = new DefaultSectionInsertion({
      sections: sessionGroupsOperations,
      section: SessionGroups.ticketsConst,
      markerFile: OrchestratorPaths.ticketsGroupInsertedFile(configIdentity, channel),
      log: (message) => console.log(message),
      report: (message) => this.report(message),
    })
    this.scheduledGroupInsertion = new DefaultSectionInsertion({
      sections: sessionGroupsOperations,
      section: SessionGroups.scheduledConst,
      markerFile: OrchestratorPaths.scheduledGroupInsertedFile(configIdentity, channel),
      log: (message) => console.log(message),
      report: (message) => this.report(message),
    })
    this.ticketsGroupTitle = new TicketsGroupTitle({
      sections: sessionGroupsOperations,
      markerFile: OrchestratorPaths.ticketsGroupTitledFile(configIdentity, channel),
      log: (message) => console.log(message),
      report: (message) => this.report(message),
    })
    const ticketsDirectory = join(OrchestratorPaths.snapinsDirectory(configIdentity, channel), 'tickets')
    const snapinDefinitions = BuiltInSnapins.all({ perf: { clientBuild: build,
      directories: [OrchestratorPaths.clientPerfDirectory(configIdentity, channel), HostDescriptorPaths.perfDirectory(configIdentity, channel)],
      hostProcess: () => {
        const { hostPid, hostStartedAt } = this.sessions.processTree()
        return hostPid !== null && hostStartedAt !== null ? { pid: hostPid, startedAt: hostStartedAt } : null
      },
    }, plans: {
      directory: OrchestratorPaths.snapinsDirectory(configIdentity, channel),
      settings: { read: () => configStore.readSection(PlansSettingsSection.spec) },
      report: (message) => this.report(message),
    }, tickets: {
      directory: ticketsDirectory,
      settings: { read: () => configStore.readSection(TicketsSettingsSection.spec),
        save: (next) => configStore.saveSection(TicketsSettingsSection.spec, next) },
      // Closures: agent tasks are composed after the snap-ins (S18).
      triage: BuiltInSnapins.triageRunner({
        start: async (spec, caller) => {
          const started = await this.sessions.startBackgroundRun(spec, caller, randomUUID())
          return started.ok ? { ok: true, taskId: started.value.sessionId } : { ok: false, detail: started.detail }
        },
        whenEnded: (taskId) => this.agentTasks.tasks.whenEnded(taskId),
        cancel: async (taskId) => { await this.agentTasks.tasks.command(taskId, { kind: 'cancel' }, 'jamat') },
      }, join(ticketsDirectory, 'triage')),
      report: (message) => this.report(message),
    } })
    const snapinsPorts = SnapinsPorts.of({ sessions: this.sessions, svn: new SvnWorktreeManager(new SvnInvoker({ perf: this.perf })),
      projects: this.projects, tabs: this.tabControlBroker,
      versioningMode: () => configStore.readSection(VersioningSettingsSection.spec).mode })
    this.snapins = new SnapinsManager({ definitions: snapinDefinitions, perf: this.perf,
      ports: snapinsPorts,
      settings: () => configStore.readSection(SnapinsSettingsSection.spec),
      agentLanguage: () => AgentSettings.agentLanguageOf(configStore.readSection(AgentSettingsSection.spec)),
      presentation: SnapinsPorts.presentation({ sessions: this.sessions }),
      directory: OrchestratorPaths.snapinsDirectory(configIdentity, channel),
      onChanged: (kind) => this.broadcast('snapins:changed', { kind }), report: (message) => this.report(message),
    })
    this.sessionWaits = new SessionWaitsStore(OrchestratorPaths.sessionWaitsFile(configIdentity, channel), {
      now: () => Date.now(),
      report: (message) => this.report(message),
      planAttemptsOf: (path) => this.snapins.attemptsOf(path).flatMap((row) =>
        row.record.items === undefined ? [] : [row.record.items]),
      onChanged: () => this.sessions.notifyChanged(),
    })
    const ticketWaitReader = BuiltInSnapins.ticketWaitReader({ read: () => configStore.readSection(TicketsSettingsSection.spec) })
    this.ticketWaitPoller = new TicketWaitPoller({
      store: this.sessionWaits,
      reader: ticketWaitReader,
      now: () => Date.now(),
      report: (message) => this.report(message),
      onFired: () => this.sessionNotifier.nudge(),
    })
    this.svnRevWaitPoller = new SvnRevWaitPoller({
      store: this.sessionWaits,
      svn: new SvnInvoker({ perf: this.perf }),
      now: () => Date.now(),
      report: (message) => this.report(message),
      onFired: () => this.sessionNotifier.nudge(),
    })
    this.archiveHeld = (sessionId) => commitActions.unsettled(sessionId)
    commitActions.register(BuiltInSnapins.ticketCloseAction(
      { read: () => configStore.readSection(TicketsSettingsSection.spec) },
      {
        appliedOf: (attemptId) => this.snapins.attemptItems(attemptId)?.applied ?? null,
        onClosed: (refs, revisions) => {
          this.ticketWaitPoller.nudgeClosed(refs, revisions)
          this.sessionNotifier.nudge()
        },
      },
    ))
    commitActions.register(BuiltInSnapins.ticketStageAction({ read: () => configStore.readSection(TicketsSettingsSection.spec) }))
    commitActions.register(BuiltInSnapins.afterCommitAction({
      items: (attemptId) => this.snapins.attemptItems(attemptId),
      markApplied: (attemptId, ids) => this.snapins.markApplied(attemptId, ids),
      commandOf: (source) => source === 'ticket' ? configStore.readSection(TicketsSettingsSection.spec).afterCommit
        : configStore.readSection(PlansSettingsSection.spec).afterCommit[source],
    }))
    const snapinsRoot = OrchestratorPaths.snapinsDirectory(configIdentity, channel)
    const planWatches = BuiltInSnapins.planWatches(join(snapinsRoot, 'plans'),
      { now: () => Date.now(), report: (message) => this.report(message) })
    const planWatchNotices = BuiltInSnapins.planWatchNotices({
      watches: planWatches,
      attempts: (path) => this.snapins.attemptsOf(path).map((row) => ({
        attemptId: row.record.attemptId,
        sessionId: row.session?.sessionId ?? row.record.sessionId ?? null,
        holds: row.holds,
        phase: row.record.phase,
      })),
      runs: (sessionId) => commitActions.runs(sessionId),
      now: () => Date.now(),
    })
    const ticketWatches = BuiltInSnapins.planWatches(join(snapinsRoot, 'tickets'),
      { now: () => Date.now(), report: (message) => this.report(message), normalizeKey: (key) => key, subject: 'Ticket watches' })
    const ticketWatchNotices = BuiltInSnapins.planWatchNotices({
      watches: ticketWatches,
      attempts: (itemKey) => this.snapins.attemptsOfItem('tickets', itemKey).map((row) => ({
        attemptId: row.record.attemptId,
        sessionId: row.session?.sessionId ?? row.record.sessionId ?? null,
        holds: row.holds,
        phase: row.record.phase,
      })),
      runs: (sessionId) => commitActions.runs(sessionId),
      now: () => Date.now(),
    })
    const sessionNotifyDelivery = new SessionNotifyDelivery(this.sessions, remoteTerminal, transcriptAccess)
    this.sessionNotifier = new SessionNotifier({
      sources: [this.sessions.worktreeResultsStore().notifySource(), this.sessions.sessionNotifyStore(), this.sessions.svnWaitNotices(), this.sessions.mainCopyUpdateNotices(), this.sessions.workerHandoffs(),
        this.commits.notifySource(), planWatchNotices, ticketWatchNotices, this.sessionWaits],
      watch: this.sessions.sessionNotifyStore(),
      sessions: () => this.sessions.snapshot().sessions,
      reconciled: () => this.sessions.snapshot().reconciled,
      beforePass: (sessions, reconciled, now) => this.sessionWaits.evaluate(sessions, reconciled, now),
      groups: (sessions) => sessionGroups.read(sessions),
      port: sessionNotifyDelivery,
      now: () => Date.now(),
      report: (message) => this.report(message),
      onChanged: () => {
        this.sessions.notifyChanged()
        this.attention.refresh()
      },
    })
    const limitDelivery = new LimitRecoveryDelivery(remoteTerminal, transcriptAccess)
    const continuationDelivery = new ContinuationDelivery({
      terminal: remoteTerminal,
      transcripts: transcriptAccess,
      worktreeSettings: () => configStore.readSection(WorktreeSettingsSection.spec),
      agentLanguage: () => AgentSettings.agentLanguageOf(configStore.readSection(AgentSettingsSection.spec)),
      sessionOf: (sessionId) => this.sessions.snapshot().sessions.find((session) => session.sessionId === sessionId) ?? null,
    })
    const agyBackupsDir = join(OrchestratorPaths.directory(configIdentity, channel), 'agy-backups')
    this.sessions.setContinuationPort({
      onConverted: (sessionId, info) => {
        if (info.worktreePath !== undefined) commitActions.reroot(sessionId, info.worktreePath, info.mainDir)
      },
      move: async (sessionId, continuation) => {
        const session = this.sessions.snapshot().sessions.find((entry) => entry.sessionId === sessionId)
        const agentId = session?.agent?.agentId
        const nativeSessionId = session?.agent?.nativeSessionId
        if (agentId === undefined || nativeSessionId === undefined || continuation.worktreePath === undefined)
          return { kind: 'unchanged' }
        return ConversationMoversView.of(agentId, { backupsDirectory: agyBackupsDir })
          .move(nativeSessionId, continuation.worktreePath, continuation.mainDir)
      },
      deliver: (sessionId, continuation) => continuationDelivery.deliver(sessionId, continuation),
      linkedPrompt: (sessionId, continuation) => {
        const session = this.sessions.snapshot().sessions.find((entry) => entry.sessionId === sessionId)
        const extra = session?.agent?.agentId === 'antigravity' && session.agent.nativeSessionId !== undefined
          ? `Previous conversation transcript: ${AntigravityConfigHome.transcriptFile(undefined, session.agent.nativeSessionId)}`
          : undefined
        return continuationDelivery.formatPrompt(continuation, extra)
      },
    })
    this.limitRecovery = new LimitRecovery({
      sessions: {
        list: () => this.sessions.snapshot().sessions,
        switchAccount: async (sessionId, accountId) => {
          const switched = await this.sessions.switchAccount(sessionId, accountId)
          return switched.ok ? { ok: true } : { ok: false, detail: switched.detail }
        },
        changed: () => this.sessions.limitRecoveryChanged(),
      },
      limits: new SessionLimitReads(
        this.sessions,
        new ClaudeLimitReader(this.projects.transcripts),
        new AntigravityLimitReader(this.projects.transcripts, () => this.rateMonitor.snapshot().accounts ?? []),
      ),
      accounts,
      rates: () => this.rateMonitor.snapshot().accounts ?? [],
      refreshRates: () => void this.rateMonitor.refresh().catch(error => this.report(`Quota refresh failed: ${ErrorText.of(error)}`)),
      deliver: (sessionId, text) => limitDelivery.deliver(sessionId, text),
      report: (message) => this.report(message),
    })
    const runTools = new RunTools({ resourcesRoot: runtime.isPackaged ? runtime.resourcesPath : null, applicationRoot, environment: process.env })
    this.agentTasks = AgentTasksComposition.create({
      directory: OrchestratorPaths.agentTasksDirectory(configIdentity, channel),
      instance: { configIdentity, channel },
      environment: process.env,
      runTools,
      conflicts: this.sessions,
      // Read per call: a hand-off terminal that exits or is removed takes its task's token with it (V27).
      terminals: () => this.sessions.snapshot().sessions.map((session) =>
        ({ sessionId: session.sessionId, life: session.life, nativeSessionId: session.agent?.nativeSessionId ?? null })),
      sessions: {
        resume: (request) => this.sessions.resumeAgentTask(request),
        environmentOf: (spec, taskId) => this.sessions.agentTaskEnvironment(spec, taskId),
      },
      agentLanguage: () => AgentSettings.agentLanguageOf(configStore.readSection(AgentSettingsSection.spec)),
      changed: () => {
        this.broadcast('agentTasks:changed')
        this.remoteInbound?.publishEvent('sessions.changed')
        this.attention.refresh()
        this.sessions.agentTasksChanged()
      },
      report: (message) => this.report(message),
      log: (line) => console.log(line),
    })
    // The worktree consumers and ticket triage register their result kinds before their first start, then run through the sessions (D8, D16).
    WorktreeAgentTasks.registerResults(this.agentTasks.results)
    BuiltInSnapins.registerTriageResult(this.agentTasks.results)
    this.sessions.setAgentTasks(this.agentTasks.tasks)
    this.agentTasksOps = new AgentTasksOperations(this.agentTasks.tasks, this.agentTasks.tools, { sessions: this.sessions, tabs: this.tabControlBroker }, this.agentTasks.decisions)
    this.attention.register(new AgentTaskAttentionSource({
      tasks: () => this.agentTasks.tasks.list(),
      snapshot: () => this.sessions.snapshot(),
      tabs: this.shell.tabs,
      open: async (taskId) => {
        const opened = await this.agentTasksOps.openRun(taskId, randomUUID())
        return opened.ok ? opened.value.panelId : null
      },
    }))
    const remoteControl = new RemoteControl({
      perf: this.perf, onRegistered: name => perfNames.registerOperations([name]),
      accounts,
      system: { identity: () => remoteIdentity },
      projects: this.projects,
      sessions: this.sessions,
      host: this.sessions,
      // A create or a repaint may name the section its session is filed under. Read per call, like
      // every other section of the config this object takes: a person may have just edited it.
      groups: sessionGroups,
      tabs: this.tabControlBroker,
      terminal: remoteTerminal,
      transcript: transcriptAccess,
      agentTasks: this.agentTasksOps,
      files: new RemoteControlFiles(this.sessions),
      uncommittedCounts: () => this.uncommittedOps.counts(),
      // The answer is composed HERE, from this computer's settings and this computer's catalog: a
      // controller asking what to start an agent on is asking about the machine that will run it,
      // and its own list would name the CLI versions of the wrong one. Read per call for the same
      // reason `yoloFor` is - the settings tab reaches the next question without a notification.
      agents: {
        describe: () => {
          const settings = configStore.readSection(AgentSettingsSection.spec)
          return {
            agents: OrchestratorHub.describedAgentsConst.map((agentId) => ({
              agentId,
              configuredModel: AgentSettings.modelFor(settings, agentId) ?? AgentModels.launchDefaultOf(agentId),
              models: AgentModels.optionsFor(agentId).map((option) => ({
                id: option.id,
                label: option.label,
                kind: option.kind,
                context: option.context,
                efforts: option.efforts,
                ...(option.note === undefined ? {} : { note: option.note }),
              })),
            })),
          }
        },
      },
      onError: (message) => this.report(message),
    })
    this.remoteControl = remoteControl
    this.controlIpc = new ServiceControlIpc(remoteControl.registry)
    HistoricSessionsOperations.register(remoteControl.registry, historicSessions, this.sessions)
    AgentMemoryOperations.register(remoteControl.registry, new AgentMemory({
      claudeHome: accounts.homesOf('claude')[0],
      codexHome: accounts.homesOf('codex')[0],
      antigravityConfigHome: AntigravityConfigHome.globalConfigDirectory(),
    }), this.sessions)
    for (const operations of this.settingsOperations) operations.register(remoteControl.registry)
    const openSnapin = (kind: string, scope: string | undefined, title: string) =>
      this.tabControlBroker.openSnapin(kind, title, scope)
    new SnapinsOperations(this.snapins, configStore, openSnapin).register(remoteControl.registry)
    const ticketCliCommand = (): string => {
      const cli = runTools.agentCli()
      if (cli.ok) return cli.command
      if (runtime.isPackaged) {
        const packaged = new RunTools({ resourcesRoot: runtime.resourcesPath, applicationRoot: runtime.resourcesPath, environment: process.env }).agentCli()
        if (packaged.ok) return packaged.command
      }
      const resolved = runTools.resolve('jamat-cli')
      if (resolved.ok) return [`"${resolved.command.replaceAll('\\', '/')}"`, ...resolved.prefixArgs.map((arg) => `"${arg.replaceAll('\\', '/')}"`)].join(' ')
      return 'jamat-v3'
    }
    const ticketOpener = BuiltInSnapins.ticketOpener(snapinDefinitions, () => this.snapins.contextOf('tickets'))
    new TicketsOperations(
      ticketOpener,
      BuiltInSnapins.ticketLog(snapinDefinitions, () => this.snapins.contextOf('tickets')),
      new TicketPlanOpener({
        sessions: this.sessions,
        viewer: this.fileViewer,
        detector: this.terminalDetector,
        tickets: ticketOpener,
        openSnapin,
      }),
      new SessionTicketCloser(this.sessions, commitActions),
      {
        watches: ticketWatches,
        watchSeen: (itemKey) => ticketWatchNotices.keysOf(itemKey),
        watchPhases: (itemKey) => ticketWatchNotices.phasesOf(itemKey),
        attempts: (itemKey) => this.snapins.attemptsOfItem('tickets', itemKey),
        worktreeResults: (filter) => this.sessions.worktreeResults(filter),
        commitRuns: (sessionId) => commitActions.runs(sessionId),
        sessions: () => this.sessions.snapshot().sessions,
        cliCommand: ticketCliCommand,
      },
    ).register(remoteControl.registry)
    new SessionDocumentsOperations({
      reader: new SessionDocumentsReader(this.projects.transcripts),
      sessions: this.sessions,
      viewer: this.fileViewer,
      detector: this.terminalDetector,
    }).register(remoteControl.registry)
    new TicketsSettingsOperations(configStore, () => this.snapins.wake()).register(remoteControl.registry)
    new PlansSettingsOperations(configStore, () => this.snapins.wake()).register(remoteControl.registry)
    new PlansOperations({
      opener: BuiltInSnapins.sourceOpener(snapinDefinitions, () => this.snapins.contextOf('plans')),
      progress: () => this.snapins.itemProgress(),
      attempts: (path) => this.snapins.attemptsOf(path),
      sources: BuiltInSnapins.planSourceLookup(snapinDefinitions),
      worktreeResults: (filter) => this.sessions.worktreeResults(filter),
      commitRuns: (sessionId) => commitActions.runs(sessionId),
      projects: () => snapinsPorts.projects.projects(),
      watches: planWatches,
      sessions: () => this.sessions.snapshot().sessions,
      watchSeen: (path) => planWatchNotices.keysOf(path),
      watchPhases: (path) => planWatchNotices.phasesOf(path),
    }).register(remoteControl.registry)
    new CommitActionsOperations(commitMessages, commitActions, () => this.broadcast('versioning:commit-changed')).register(remoteControl.registry)
    this.tokenUsage = new TokenUsageWorker(context.tokenUsageWorkerPath, async rescan => ({
      kind: 'scan', rescan, cacheFile: join(OrchestratorPaths.directory(configIdentity, channel), 'token-usage.json'),
      configDir: context.config.configDir, claudeHome: accounts.homeOf('claude', 'main'), codexHome: accounts.homeOf('codex', 'main'),
      antigravityHome: AntigravityConfigHome.resolve(),
      records: this.sessions.usageRecords(), accounts: await accounts.list(),
    }), { changed: () => this.broadcast('usage:changed'), progressed: progress => this.broadcast('usage:progress', progress) },
    workerPerf('tokenUsage'))
    const usageLog = new AccountUsageLog(OrchestratorPaths.accountUsageDirectory(configIdentity, channel))
    new TokenUsageOperations(this.tokenUsage, accounts, usageLog).register(remoteControl.registry)
    new RateMonitorOperations(this.rateMonitor, this.accounts).register(remoteControl.registry)
    new AttentionOperations(this.attention).register(remoteControl.registry)
    this.callerLog = new AccountCallerLog(OrchestratorPaths.accountCallersDirectory(configIdentity, channel))
    const broker = new AccountBroker({ accounts, mainConfigDir: process.env.CLAUDE_CONFIG_DIR || null, log: this.callerLog, usage: usageLog,
      reportCommand: (request, accountId, provider) => AccountBrokerCommand.report(this.skillLinks.roots()[0]!, configIdentity, channel, request, accountId, provider),
      now: Date.now, onLogged: () => this.broadcast('usage:callers-changed'), onReported: () => this.broadcast('usage:changed'),
      onError: message => this.report(message) })
    this.sessions.setAccountBroker(broker)
    this.antigravityLogins = new AntigravityLogins({
      keyring: AntigravityLogins.windowsKeyring(join(OrchestratorPaths.directory(configIdentity, channel), 'antigravity-keyring')),
      accountFile: antigravityAccountFile,
      quotaFile: join(OrchestratorPaths.directory(configIdentity, channel), 'antigravity-login-quotas.json'),
      runningSessionCount: () => this.sessions.snapshot().sessions.filter(session =>
        session.agent?.agentId === 'antigravity' && (session.life === 'live' || session.life === 'starting')).length
        + this.agentTasks.tasks.list().filter(task => task.agentId === 'antigravity' && AgentTaskStates.live(task.state)).length,
      reopenableSessionCount: () => this.sessions.snapshot().sessions.filter(session =>
        session.agent?.agentId === 'antigravity' && session.life === 'live' && session.admits.includes('restart')).length,
      stopRunningSessions: async () => {
        const targets = this.sessions.snapshot().sessions.filter(session =>
          session.agent?.agentId === 'antigravity' && session.life === 'live' && session.admits.includes('restart'))
        const outcomes = await Promise.all(targets.map(async session => ({
          session,
          result: await this.sessions.stopAndWaitSession(session.sessionId, 'restart'),
        })))
        const stopped: { sessionId: string; title: string }[] = []
        const failed: string[] = []
        for (const { session, result } of outcomes) {
          if (result.ok) stopped.push({ sessionId: session.sessionId, title: session.tabTitle })
          else failed.push(`${session.tabTitle}: ${result.detail}`)
        }
        return { stopped, failed }
      },
      // A live agy task would write its old token back over the switched credential; it ends, it is not reopened.
      cancelRunningTasks: () => this.agentTasks.tasks.cancelAll('account-switch', 'antigravity'),
      reopenSessions: async sessions => {
        let reopened = 0
        const failed: string[] = []
        for (const session of sessions) {
          const result = await this.sessions.reopenSession(session.sessionId)
          if (result.ok) reopened += 1
          else failed.push(`${session.title}: ${result.detail}`)
        }
        return { reopened, failed }
      },
      rates: () => this.rateMonitor?.snapshot?.()?.accounts ?? [],
      resetRates: switchedAt => this.rateMonitor.resetAccount('antigravity', 'main', switchedAt),
      openLogin: async () => {
        const created = await this.sessions.createCommandSession(
          { directory: { mode: 'adHoc', path: homedir() }, title: 'Login: Antigravity' },
          'agy',
        )
        if (!created.ok) throw new AccountProblem(created.detail)
        await this.tabControlBroker.openTab(created.value.sessionId, created.value.tabTitle, { activate: true })
        return { sessionId: created.value.sessionId }
      },
      loginResult: sessionId => this.sessions.terminalResult(sessionId),
      onChanged: () => {
        accounts.invalidateProbe('antigravity', 'main')
        this.broadcast('agents:settings-changed')
        this.broadcast('usage:changed')
      },
    })
    new AccountsOperations(accounts, broker, () => AccountBrokerCommand.of(this.skillLinks.roots()[0]!, configIdentity, channel), this.antigravityLogins)
      .register(remoteControl.registry)
    sessionModel.register(remoteControl.registry)
    new LimitRecoveryOperations(this.limitRecovery).register(remoteControl.registry)
    new SessionNotifyOperations(this.sessionNotifier, sessionNotifyDelivery).register(remoteControl.registry)
    new SessionWaitOperations({
      store: this.sessionWaits,
      sessions: this.sessions,
      ticketReader: ticketWaitReader,
      svnPoller: this.svnRevWaitPoller,
      notifier: this.sessionNotifier,
    }).register(remoteControl.registry)
    new AppRestartOperations(this.shell).register(remoteControl.registry)
    sessionTasks.register(remoteControl.registry)
    this.agentTasksOps.register(remoteControl.registry)
    this.directoryNotes.register(remoteControl.registry)
    this.projectTodos.register(remoteControl.registry)
    const describeAgents = () => {
      const settings = configStore.readSection(AgentSettingsSection.spec)
      return {
        agents: OrchestratorHub.describedAgentsConst.map((agentId) => ({
          agentId,
          configuredModel: AgentSettings.modelFor(settings, agentId) ?? AgentModels.launchDefaultOf(agentId) ?? null,
          models: AgentModels.optionsFor(agentId).map((option) => ({
            id: option.id,
            label: option.label,
            kind: option.kind,
            context: option.context,
            efforts: option.efforts,
            ...(option.note === undefined ? {} : { note: option.note }),
          })),
        })),
      }
    }
    this.timedSessions = new TimedSessionsManager({
      configStore,
      store: new TimedSessionsStore({
        directory: OrchestratorPaths.timedSessionsDirectory(configIdentity, channel),
        report: (message) => this.report(message),
      }),
      sessions: this.sessions,
      assignGroup: async (sessionId, groupId) => {
        const assigned = await sessionGroups.assign(sessionId, groupId)
        return assigned.ok ? { ok: true } : { ok: false, detail: assigned.error.detail }
      },
      openTab: async (sessionId, tabTitle) => {
        await this.tabControlBroker.openTab(sessionId, tabTitle, { activate: false })
      },
      pickAccount: async () => {
        const answer = await broker.pick({ caller: 'jamat-timed-sessions', purpose: 'background' })
        return answer.account.id
      },
      describeAgents,
      onChanged: () => {
        this.broadcast('timedSessions:changed')
        this.remoteControl.activity.publish('timedSessions.changed')
      },
      report: (message) => this.report(message),
    })
    new TimedSessionsOperations(this.timedSessions).register(remoteControl.registry)
    const credentials = RemotePeerCredentialStore.loadOrCreate(
      ClientStatePaths.remotePeerCredentialsFile(),
      ClientStatePaths.remoteMachineIdentityFile(),
    )
    const peerIdentity = RemoteEndpointIdentityStore.loadOrCreate(
      ClientStatePaths.remoteEndpointIdentityFile(configIdentity, channel),
      credentials.machineIdentity(),
      configIdentity,
      channel,
    ).identity(credentials.machineIdentity())
    this.remoteListenerSettings = () =>
      configStore.readSection(RemoteControlSettingsSection.spec).listener
    this.remotePairing = new RemoteControlPairingManager(
      configStore,
      credentials,
      peerIdentity,
      ClientStatePaths.remotePairingBundleFile(configIdentity, channel),
      this.shell,
    )
    this.remoteConnections = new GatewayOutboundClient(this.gatewayCalls,
      () => configStore.readSection(RemoteControlSettingsSection.spec).profiles,
      () => this.remoteChanged(false),
      (remoteEndpointId, sessionId) =>
        this.closeTerminalPanels(TerminalTargetCodec.key({ kind: 'remote', remoteEndpointId, sessionId })),
    )
    const taskAccess = new SessionTaskAccess(sessionTasks)
    const sessionActions = new RemoteSessionActions(() => this.sessions.snapshot(), remoteControl.registry, (runId) => this.agentTasks.tasks.info(runId) !== null)
    let sourceViews: RemoteSessionViews
    const sidebarAccess = new RemoteSidebarAccess(remoteControl.registry, transcriptAccess, (view) => sourceViews.isActive(view), this.contextCompactionIpc)
    const reviewAccess = new RemoteReviewAccess(this.commits, reviewInteractions, this.fileChangesAccess, (view) => sourceViews.isActive(view), (view, source) => this.remoteContentAccess.admitSource(view, source),
      async (sessionId, vcs, result, openId) => {
        await sessionViewItems.record({ sessionId, openId, key: result.value.draftId, title: result.value.title,
          item: { kind: 'review', reviewId: result.value.draftId, vcs, scopeRoot: result.value.scopeRoot } })
      })
    const content = new RemoteSessionContent(sidebarAccess, reviewAccess, taskAccess, itemPages, sessionViewItems, sharedItems, this.remoteContentAccess, this.remoteChangesAccess, RemoteContentAccess.owner)
    sourceViews = new RemoteSessionViews({
        read: (view, request) => content.read(view, request),
        release: view => content.release(view),
        exists: (sessionId) => this.sessions.snapshot().sessions.some((session) => session.sessionId === sessionId),
        press: (view, body, operationId) => sessionActions.press(view, body, operationId),
      })
    this.peerWork = new PeerWorkService({
      views: sourceViews,
      snapshots: new RemoteSessionSnapshots(() => this.sessions.snapshot(), () => this.commits.discovery(), () => this.uncommittedOps.snapshot()),
      control: remoteControl, files: pastedFiles,
      audit: peerAudit,
      unknownPeer: (claimant, remoteAddress) => this.remoteInboundApproval.request(claimant, remoteAddress),
      bound: (host, port) => {
        this.publishPairingEndpoint(host, port)
        try { return JSON.stringify(this.remotePairing.bundle()) } catch { return null }
      },
    })
    this.remoteInbound = new GatewayPeerClient(this.gatewayCalls, () => { this.remoteChanged(false); this.attention.refresh() }, () => this.peerWork.flush())
    this.remoteListener = this.remoteInbound
    this.peerProcessIdentity = () => ({ identity: peerIdentity, ...credentials.privateProcessCredentials(),
      bundleText: (() => { try { return JSON.stringify(this.remotePairing.bundle()) } catch { return null } })() })
    this.remoteInboundApproval = new RemoteInboundApprovalManager({
      credentials,
      shell: this.shell,
      onChanged: async () => {
        await this.remoteInbound.updateTrust(credentials.inboundPeers().map(peer => peer.identity))
        this.remoteChanged()
      },
      onError: (message) => this.report(message),
    })
    const pairingImport = new PairingImport(this.remotePairing, () => this.remoteConnections.reloadProfiles())
    this.remoteControlServer = new RemoteControlServer({
      identity: remoteIdentity,
      control: remoteControl,
      terminal: remoteTerminal,
      descriptorFile: ClientStatePaths.controlInstanceDescriptorFile(
        configIdentity,
        channel,
        remoteIdentity.instanceId,
        remoteIdentity.startedAt,
      ),
      compatibilityDescriptorFile: ClientStatePaths.controlDescriptorFile(configIdentity, channel),
      instanceStore: new RemoteControlInstanceStore(
        RemoteControlInstanceRegistry.fileOf(
          configIdentity,
          channel,
          remoteIdentity.instanceId,
          remoteIdentity.startedAt,
        ),
      ),
      auditFile: ClientStatePaths.controlAuditFile(configIdentity, channel),
      onError: (message) => this.report(message),
      local: {
        snapshot: () => ({
          revision: this.remoteRevision,
          outbound: this.remoteConnections.snapshot().outbound,
          inbound: this.remoteInbound.snapshot(),
        }),
        execute: (remoteEndpointId, request) =>
          this.remoteConnections.execute(remoteEndpointId, request),
        pairingBundle: () => this.remotePairing.bundle(),
        importPairing: bundle => pairingImport.run(bundle),
      },
    })
    this.remoteSettingsIpc = new ServiceRemoteSettingsIpc({
      configStore,
      identity: peerIdentity,
      listener: this.remoteListener,
      lifecycle: new RemoteProfileLifecycle({
        configStore,
        connections: this.remoteConnections,
      }),
      pairing: this.remotePairing,
      credentials,
      inbound: this.remoteInbound,
      connections: this.remoteConnections,
      networkState: () => this.remoteConnections.networkState(),
      onChanged: () => this.remoteChanged(),
    })
    this.skillLinks = new SkillLinkInstaller({
      repoRoot: applicationRoot,
      homeRoot: homedir(),
      skip: process.env.JAMAT_V3_SKIP_SKILL_LINKS === '1',
      privateStateRoot: context.privateStateRoot,
      ...(process.env.CODEX_HOME === undefined ? {} : { codexHome: process.env.CODEX_HOME }),
      antigravityConfigHome: AntigravityConfigHome.globalConfigDirectory(),
      report: (message) => this.report(`Skill link: ${message}`),
    })
    this.pingLoop = new HostPingLoop({
      ping: () => this.sessions.pingHost(),
      publish: value => this.event({ kind: 'host-ping-result', value }),
    })
    this.publishConfigSections()
    this.api = {
      viewerPath: (...args) => this.fileViewer.path(...args),
      viewerImageDragPath: (...args) => this.fileViewer.imageDragPath(...args),
      viewerOpenDetected: (...args) => this.fileViewer.openDetected(...args),
      viewerReleaseGrant: (...args) => this.fileViewer.releaseGrant(...args),
      mediaMetadata: resourceId => this.fileMedia.metadata(resourceId),
      mediaOpen: request => this.fileMedia.open(request),
      mediaCancel: requestId => this.fileMedia.cancel(requestId),
      stopMedia: () => this.fileMedia.stop(),
      viewerOpenWorkspace: (...args) => this.fileViewer.openWorkspace(...args),
      viewerMediaResource: (...args) => this.fileViewer.mediaResource(...args),
      viewerRelease: (...args) => this.fileViewer.release(...args),
      detect: (...args) => this.terminalDetector.detect(...args),
      detectionPath: (...args) => this.terminalDetector.pathOf(...args),
      markOpened: (...args) => this.terminalDetector.markOpened(...args),
      workingContext: (...args) => this.sessions.workingContext(...args),
      conflictRoot: (...args) => this.sessions.conflictRootOf(...args),
      sessionsSnapshot: () => this.sessions.snapshot(),
      processTree: (...args) => this.sessions.processTree(...args),
      pingHost: (...args) => this.sessions.pingHost(...args),
      setDebugVisible: visible => this.pingLoop.setWindowVisible(visible),
      setDebugSection: section => this.pingLoop.setActiveSection(section),
      stopDebugPing: () => this.pingLoop.stop(),
      saveImage: (...args) => this.pastedFiles.saveImage(...args),
      remoteSessionView: (...args) => this.remoteConnections.sessionView(...args),
      remoteViewEpoch: (...args) => this.remoteConnections.viewEpoch(...args),
      remoteAuthorizeView: (...args) => this.remoteConnections.authorizeView(...args),
      remotePasteImage: (...args) => this.remoteConnections.pasteImage(...args),
      remotePasteFile: (...args) => this.remoteConnections.pasteFile(...args),
      controlIsWrite: (...args) => this.remoteControl.registry.isWrite(...args),
      controlNames: (...args) => this.remoteControl.registry.names(...args),
      autolauncherGet: (...args) => this.autolauncher.get(...args),
      autolauncherInspect: (...args) => this.autolauncher.inspect(...args),
      autolauncherEnable: (...args) => this.autolauncher.enable(...args),
      autolauncherDisable: (...args) => this.autolauncher.disable(...args),
      checkTreeRemoval: milliseconds => OriginalTreeRemoval.check(milliseconds),
      executeDiff: input => this.fileDiffWorker.execute(input),
      controlExecute: (...args) => this.remoteControl.registry.execute(...args),
      initializeInbound: () => this.remoteInbound.initialize(this.peerProcessIdentity()),
      initializeOutbound: () => { const identity = this.peerProcessIdentity(); return this.remoteConnections.initialize({ identity: identity.identity, privateKey: identity.privateKey }) },
      configureServices: () => { for (const service of [this.controlIpc, this.remoteSettingsIpc, this.tabRequestsIpc, this.versioningCommitIpc, this.fileChangesIpc, this.fileViewerIpc, this.remarkableIpc, this.contextCompactionIpc, this.cliUpdatesIpc, this.attentionIpc, this.sessionUncommittedIpc]) { service.setTransport(this.serviceTransport); service.setPerfSpans(this.perf) } },
      initializeRemoteSettingsIpc: () => this.remoteSettingsIpc.initialize(),
      initializeTabRequestsIpc: () => this.tabRequestsIpc.initialize(),
      initializeVersioningCommitIpc: () => this.versioningCommitIpc.initialize(),
      initializeFileChangesIpc: () => this.fileChangesIpc.initialize(),
      initializeFileViewerIpc: () => this.fileViewerIpc.initialize(),
      initializeRemarkableIpc: () => this.remarkableIpc.initialize(),
      initializeContextCompactionIpc: () => this.contextCompactionIpc.initialize(),
      initializeCliUpdatesIpc: () => this.cliUpdatesIpc.initialize(),
      initializeAttentionIpc: () => this.attentionIpc.initialize(),
      initializeSessionUncommittedIpc: () => this.sessionUncommittedIpc.initialize(),
      initializeAgentTasks: () => this.agentTasks.start(),
      beginStopRemarkable: () => this.remarkable.beginStop(),
      beginStopFileDiffWorker: () => this.fileDiffWorker.beginStop(),
      beginStopTokenUsage: () => this.tokenUsage.beginStop(),
      beginStopSessionUncommitted: () => { this.uncommittedOps.stop(); this.uncommitted.beginStop() },
      beginStopRemoteControlServer: () => this.remoteControlServer.beginStop(),
      beginStopPeerWork: () => this.peerWork.beginStop(),
      beginStopRemoteListener: () => this.remoteListener.beginStop(),
      stopRemarkable: () => this.remarkable.stop(),
      stopFileDiffWorker: () => this.fileDiffWorker.stop(),
      stopTokenUsage: () => this.tokenUsage.stop(),
      stopRemoteControlServer: () => this.remoteControlServer.stop(),
      stopPeerWork: () => this.peerWork.stop(),
      stopRemoteListener: () => this.remoteListener.stop(),
      stopInbound: () => this.remoteInbound.stop(),
      stopRemoteConnections: () => this.remoteConnections.stop(),
      stopCliUpdates: () => this.cliUpdates.stop(),
      stopAccounts: () => { this.accounts.stop(); this.antigravityLogins.stop() },
      stopRateMonitor: () => this.rateMonitor.stop(),
      stopSessionNotifier: () => this.sessionNotifier.stop(),
      stopLimitRecovery: () => this.limitRecovery.stop(),
      stopProjectTodos: () => this.projectTodos.stop(),
      stopAgentTasks: () => this.agentTasks.stop(),
      stopSnapins: () => this.snapins.stop(),
      stopSessions: () => this.sessions.stop(),
      stopSvnAssemblyWorker: () => this.svnAssemblyWorker.stop(),
      stopSessionUncommitted: () => this.uncommitted.stop(),
      cancelTabs: () => this.tabControlBroker.cancelAll(),
      disposeGroups: () => this.sessionGroups.dispose(),
      disposeNotices: () => {
        this.notices.dispose()
      },
      stopAttention: () => this.attention.stop(),
      personActive: () => this.attention.personActive(),
      openSnapin: kind => this.openSnapin(kind),
      tabsChanged: () => { this.remoteControlServer.publishEvent('tabs.changed'); this.remoteControl.activity.publish('tabs.changed'); this.attention.refresh() },
      revokeCommitOwner: windowId => this.commits.revokeOwner(windowId),
      revokeOwner: windowId => { this.fileChangesAccess.revokeOwner(windowId); this.fileViewer.revokeOwner(windowId) },
      setPresentation: value => { this.presentation = structuredClone(value); this.sessions.setWindowVisible(value.anythingVisible); this.rateMonitor.setWindowVisible(value.anythingVisible); this.uncommittedOps.setVisible(value.anythingVisible); this.sessionAttention.refresh() },
      startBackground: () => this.startBackground(),
      runaway: row => { const notice = RunawayTracker.notice(row, async sessionId => { const opened = await this.tabControlBroker.open(sessionId, this.tabTitleOf(sessionId) ?? `Session ${row.session}`, 'person'); if (!opened.ok) throw new Error(`The session could not be opened: ${opened.error.detail}`) }); this.notices.show(notice, notice.click) },
      hostConnection: value => { this.hostConnectionDebug = value.debug; this.hostConnection.update(value.descriptor, value.leaseId) },
      hostClosed: () => this.hostConnection.update(null, null),
      snapinDefinitions: () => BuiltInSnapins.menu().map(({ kind, title }) => ({ kind, title }))
    }
    this.transport = { invoke: (method, args, context) => this.peerWork.invoke(method, args, context), event: (target, name, payload) => this.gatewayEvent(target, name, payload) }
  }

  async initialize(): Promise<void> {
    await this.api.initializeInbound()
    if (this.quitting) return
    await this.api.initializeOutbound()
    if (this.quitting) return
    this.api.configureServices()
    this.controlIpc.initialize()
    for (const initialize of [this.api.initializeRemoteSettingsIpc, this.api.initializeTabRequestsIpc,
      this.api.initializeVersioningCommitIpc, this.api.initializeFileChangesIpc, this.api.initializeFileViewerIpc,
      this.api.initializeRemarkableIpc, this.api.initializeContextCompactionIpc, this.api.initializeCliUpdatesIpc,
      this.api.initializeAttentionIpc, this.api.initializeSessionUncommittedIpc]) initialize()
    // Before any background start: a driver a crash left behind goes before its task loads (D6).
    try { await this.api.initializeAgentTasks() }
    catch (error) { this.report(`Agent tasks could not load: ${ErrorText.of(error)}`) }
    this.publishProjection()
  }

  /** Main published new panels: a restored or moved tab may draw a session whose record is gone. */
  shellChanged(): void { this.reconcileTabs() }

  private reconcileTabs(): void {
    try { this.staleTabs.reconcile() }
    catch (error) { this.report(`Tabs of removed sessions could not be closed: ${ErrorText.of(error)}`) }
  }

  private pruneSessionViewItems(): void {
    if (!this.sessionViewItems) return
    const isKnown = (sessionId: string): boolean => this.sessions.hasKnownSession(sessionId)
    if (!this.sessionViewItems.hasItemsOutside(isKnown)) return
    void this.sessionViewItems.pruneItems(isKnown).catch((error: unknown) =>
      this.report(`Shared session opens could not be pruned: ${ErrorText.of(error)}`))
  }

  publishProjection(): void {
    if (this.sessions) this.event({ kind: 'projection', value: { processTree: this.sessions.processTree(), snapins: this.api.snapinDefinitions() } })
  }

  beginQuit(): void {
    if (this.quitting) return
    this.quitting = true
    this.api.stopDebugPing()
    this.api.stopMedia()
    this.api.beginStopRemarkable()
    this.api.beginStopFileDiffWorker()
    this.api.beginStopTokenUsage()
    this.api.beginStopSessionUncommitted()
    this.api.beginStopRemoteControlServer()
    this.api.beginStopPeerWork()
    this.api.beginStopRemoteListener()
    this.api.stopRemoteConnections()
    this.api.cancelTabs()
    this.api.disposeGroups()
    this.api.disposeNotices()
    this.api.stopAttention()
  }

  dispose(): Promise<boolean> {
    return this.disposal ??= this.drain()
  }

  private async drain(): Promise<boolean> {
    this.beginQuit()
    let recordsSettled = false
    const steps: { subject: string; run: () => void | Promise<void> }[] = [
      { subject: 'the agent CLI updater', run: () => this.api.stopCliUpdates() },
      { subject: 'the reMarkable manager', run: () => this.api.stopRemarkable() },
      { subject: 'the file diff worker', run: () => this.api.stopFileDiffWorker() },
      { subject: 'the token usage worker', run: () => this.api.stopTokenUsage() },
      { subject: 'the accounts manager', run: () => this.api.stopAccounts() },
      { subject: 'the rate monitor', run: () => this.api.stopRateMonitor() },
      { subject: 'the session notifier', run: () => this.api.stopSessionNotifier() },
      { subject: 'the ticket wait poller', run: () => this.ticketWaitPoller.stop() },
      { subject: 'the SVN revision wait poller', run: () => this.svnRevWaitPoller.stop() },
      { subject: 'the limit recovery', run: () => this.api.stopLimitRecovery() },
      { subject: 'the project todo watchers', run: () => this.api.stopProjectTodos() },
      { subject: 'the timed sessions scheduler', run: () => this.timedSessions.stop() },
      { subject: 'the snap-ins manager', run: () => this.api.stopSnapins() },
      { subject: 'the agent tasks', run: () => this.api.stopAgentTasks() },
      { subject: 'the control server', run: () => this.api.stopRemoteControlServer() },
      { subject: 'the peer listener', run: () => this.api.stopRemoteListener() },
      { subject: 'the inbound registry', run: () => this.api.stopInbound() },
      { subject: 'the session manager', run: async () => {
        await this.api.stopSessions()
        recordsSettled = this.sessions.recordsSettled()
        if (recordsSettled) console.log('Orchestrator session records settled commit confirmed')
        else AppClientUiReport.error('Orchestrator session records settlement is unconfirmed')
      } },
      { subject: 'the accepted peer work', run: () => this.api.stopPeerWork() },
      { subject: 'the svn assembly worker', run: () => this.api.stopSvnAssemblyWorker() },
      { subject: 'the session uncommitted worker', run: () => this.api.stopSessionUncommitted() },
    ]
    const settle = async (step: typeof steps[number]): Promise<void> => {
      try { await step.run() }
      catch (error) { AppClientUiReport.error(step.subject + ' did not stop cleanly: ' + ErrorText.of(error)) }
    }
    // Leave one second inside the utility's fifteen-second stop budget for its perf writer.
    let expired = false
    let timer!: ReturnType<typeof setTimeout>
    const deadline = new Promise<void>(resolve => {
      timer = setTimeout(() => {
        expired = true
        AppClientUiReport.error('Orchestration disposal exceeded 14000 ms; work remains unsettled. Session records settlement ' + (recordsSettled ? 'was confirmed' : 'is unconfirmed') + '.')
        for (const step of steps.splice(0)) void settle(step)
        resolve()
      }, 14_000)
    })
    const drain = async (): Promise<void> => {
      while (!expired && steps.length > 0) await settle(steps.shift()!)
    }
    try { await Promise.race([drain(), deadline]) }
    finally { clearTimeout(timer) }
    return recordsSettled
  }

  private gatewayEvent(target: string, name: string, payload: unknown): void {
    if (target === 'peers') this.remoteInbound.event(name, payload)
    else if (target === 'outbound') this.remoteConnections.event(name, payload)
    else if (target === 'peer-work') this.peerWork.event(name, payload)
    else if (target === 'terminals') this.gatewayTerminals.receive({ name, payload } as TerminalProcessEvent)
    else if (target === 'diagnostics') {
      if (typeof payload !== 'string') throw new Error('Invalid gateway diagnostic')
      if (name === 'host-error') this.sessions.noteHostError(payload)
      else if (name === 'terminal-error') this.report(payload)
      else throw new Error(`Unknown gateway diagnostic: ${name}`)
    } else throw new Error(`Unknown main event target: ${target}`)
  }
  private configSections(): ConfigSections { return { ui: this.configStore.readSection(UiSettingsSection.spec) } }
  private publishConfigSections(): void { this.event({ kind: 'config', value: this.configSections() }) }
  private closeTerminalPanels(key: string): void { this.event({ kind: 'close-terminal', key }) }
  private scriptRunCollapsed(...args: Parameters<ScriptRunCollapsed>): void { this.event({ kind: 'script-collapsed', args }) }

  private report(message: string): void { AppClientUiReport.error(message); this.broadcast('app:error', message) }
  private broadcast<K extends keyof AppClientUiIpcEventMap>(
    channel: K,
    ...args: AppClientUiEventArgs<K>
  ): void {
    this.serviceTransport.publish(channel, 'all', ...args)
  }
  private startBackground(): void {
    if (this.quitting) return
    if (this.unreadableCommitFiles !== null) this.shell.notify({ id: randomUUID(), ...this.unreadableCommitFiles, silent: false })
    const skipSkillLinks = this.skillLinks.skipReason()
    if (skipSkillLinks !== null) this.report(`skill links skipped: ${skipSkillLinks}`)
    else this.skillLinks.install()
    void this.remoteControlServer.start().catch((error: unknown) =>
      this.report(`Remote control server could not start: ${ErrorText.of(error)}`))
    // Reports its own failure, the same as the three starts below it: a listener that cannot bind
    // leaves the client working and says so in its own state.
    void this.startRemoteListener().catch(error => this.report(`Remote peer listener failed: ${ErrorText.of(error)}`))
    // Finishing an interrupted rename is not worth delaying the window for, and it reports its own
    // failures; a rejection here would only mean the sweep itself is broken.
    void this.projects.start()
    // Same reasoning, and the manager reports through the same channel: reaching the Host, reading
    // what it has and possibly starting one all take longer than a window should wait for.
    void this.sessions.start().then(() => { if (!this.quitting) this.pruneSessionViewItems() })
    // The cache first, and then a live read of whatever it could not answer for. The windows are
    // already up by this line, so a provider whose cached success is older than one interval is read
    // now, and on a machine with no cache at all that is both of them. The monitor reports its own
    // failures.
    void this.rateMonitor.start()
    this.cliUpdates.start()
    this.sessionNotifier.start()
    this.ticketWaitPoller.start()
    this.svnRevWaitPoller.start()
    this.limitRecovery.start()
    this.snapins.wake()
    // Each reports its own failure; the next start tries again. One after the other: all rewrite the
    // stored session groups. The scheduler comes last, because its first launch is put in one of them.
    void this.automationGroupsCleanup.start().then(() => this.ticketsGroupInsertion.start())
      .then(() => this.ticketsGroupTitle.start()).then(() => this.scheduledGroupInsertion.start())
      .finally(() => this.timedSessions.start())
    void this.callerLog.prune(Date.now()).catch(error => this.report(`Caller log prune failed: ${ErrorText.of(error)}`))
  }

  private openSnapin(kind: string): void {
    const definition = BuiltInSnapins.all().find((entry) => entry.kind === kind)
    if (!definition) { this.report(`Unknown snap-in ${kind}`); return }
    void this.tabControlBroker.openSnapin(kind, definition.title).then((answer) => {
      if (!answer.ok) this.report(answer.error.detail)
    }).catch((error: unknown) => this.report(ErrorText.of(error)))
  }

  private completedAttention(configStore: ConfigStore): CompletedAttention {
    return new CompletedAttention({
      settings: () => {
        const ui = configStore.readSection(UiSettingsSection.spec)
        return { enabled: ui.sessionCompletedNotice !== false, sound: ui.sessionCompletedNoticeSound === true }
      },
      background: () => this.presentation.front === null,
      show: notice => this.notices.show(notice, async () => {
        const shown = await this.tabControlBroker.showSession(notice.sessionId, this.tabTitleOf(notice.sessionId) ?? notice.body)
        if (shown === null) throw new Error(`The session ${notice.sessionId} could not be shown`)
      }, notice.silent),
    })
  }

  private tabTitleOf(sessionId: string): string | null {
    return this.sessions.snapshot().sessions.find((session) => session.sessionId === sessionId)?.tabTitle ?? null
  }

  private remoteChanged(notifyGateway = true): void {
    this.event({ kind: 'remote-changed' })
    this.remoteRevision += 1
    if (notifyGateway) this.remoteConnections.notifyChanged()
  }

  private async startRemoteListener(): Promise<void> {
    const listener = this.remoteListenerSettings()
    // The bundle file exists even when nothing is listening: `remote pairing export` has to answer
    // either way. A bind that succeeds rewrites it with the port that was really taken.
    this.publishPairingEndpoint(listener.advertisedHost, listener.port)
    const applied = await this.remoteListener.apply(listener)
    if (!applied.ok)
      this.report(`Remote peer listener could not start: ${applied.detail}`)
  }

  private publishPairingEndpoint(host: string, port: number): void {
    try {
      this.remotePairing.publish({ host, port })
    } catch (error) {
      // A bundle that could not be written costs pairing over the CLI, not the listener that is up.
      this.report(`Remote pairing bundle could not be published: ${ErrorText.of(error)}`)
    }
  }

  
}
