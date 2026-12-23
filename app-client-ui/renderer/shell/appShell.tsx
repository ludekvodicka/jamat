import { RemoteSessionCommands } from "./remoteSessionCommands"
import { RemoteSessionTasksStore } from "../sessions/remoteSessionTasksStore"
import { SessionContentPanel } from "../panels/terminal/sessionContentPanel"
import { SessionWorkspaceTargets } from "../../shared/sessionWorkspace"
import { ProcessesPorts } from "../processes/processesPane"
import { WorkflowPortsOf } from "../workflow/workflowPorts"
import { CommitOpenStore } from "../versioning/commitOpenStore"
import { UncommittedStore } from "../versioning/uncommittedStore"
import {
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react"

import type {
  RateMonitorSnapshot,
} from "../../../lib-orchestrator/rateMonitor/rateMonitorApi.types"
import type {
  RemoteConnectionsSnapshot,
} from "../../../lib-orchestrator/remoteControl/remoteConnectionsApi.types"
import type {
  SessionAgentId,
  SessionInfo,
  SessionsSnapshot,
} from "../../../lib-orchestrator/sessionManager/sessionManagerApi.types"
import type { AppInfo } from "../../shared/appClientUiIpc"
import type { AutoUpdateApi } from "../../shared/electron/autoUpdate/common/autoUpdateApi"
import { AppClientUiReport } from "../../shared/appClientUiReport"
import {
  AppCommands,
  type CommandId,
  type NewSessionPlace,
} from "../../shared/commands"
import type { SidebarSide, SidebarsStateValue } from "../../shared/sidebarsState"
import { type TerminalTarget, TerminalTargetCodec } from "../../shared/terminalTarget"
import { PanelKeysConst } from "../../shared/tabTransfer"
import type { WindowInfo, WindowRole } from "../../shared/windowInfo"
import { CommandRegistry } from "../commands/commandRegistry"
import { ShellChord } from "./shellChord"
import { AgentSettingsStore } from "../contextCompaction/agentSettingsStore"
import { ContextCompactionController } from "../contextCompaction/contextCompactionController"
import { SessionCompact } from "../contextCompaction/sessionCompact"
import { PanelFileToolsRegistry } from "../fileViewer/panelFileToolsRegistry"
import { UnsavedChangesDialog } from "../fileViewer/unsavedChangesDialog"
import { UnsavedEditsContext, UnsavedEditsRegistry } from "../fileViewer/unsavedEditsRegistry"
import { PanelHistoryRegistry } from "./panelHistoryRegistry"
import { SnapshotStore } from "../ipc/snapshotStore"
import { ConfigurationOverlay } from "../overlays/configuration/configurationOverlay"
import type {
  ConfigurationOpenRequest,
  ConfigurationTabId,
} from "../overlays/configuration/configurationTab.types"
import { WorktreeSetupIntentStore } from "../overlays/configuration/worktreeSetupIntentStore"
import type { FinalizeAsk, FinalizeOpenRequest } from "../overlays/finalize/finalizeModel"
import { FinalizeOverlay } from "../overlays/finalize/finalizeOverlay"
import type { LauncherBinding } from "../overlays/launcher/launcherBinding"
import {
  type LauncherIntent,
  LauncherIntentStore,
  type LauncherPrefill,
} from "../overlays/launcher/launcherIntentStore"
import { LauncherOverlay } from "../overlays/launcher/launcherOverlay"
import { RemarkableOverlay } from "../overlays/remarkable/remarkableOverlay"
import { AgentMemoryDialog, type AgentMemorySession } from "../overlays/agentMemory/agentMemoryDialog"
import type { SessionDetailsOpenRequest } from "../overlays/sessionDetails/sessionDetailsModel"
import { SessionDetailsOverlay } from "../overlays/sessionDetails/sessionDetailsOverlay"
import { ProbePanel } from "../panels/probePanel"
import { UsagePanel } from "../usage/usagePanel"
import { TimedSessionsPanel } from "../timedSessions/timedSessionsPanel"
import { TimedSessionsSelectionStore } from "../timedSessions/timedSessionsSelectionStore"
import { DebugPanel } from "../debug/debugPanel"
import { SnapinPanel } from "../snapins/snapinPanel"
import { SessionFolder } from "../sessions/sessionFolder"
import { TerminalPanel, type TerminalPanelProps } from "../panels/terminal/terminalPanel"
import type { TerminalSplitPinsStore } from "../panels/terminal/split/useTerminalSplitPins"
import { WelcomePanel } from "../panels/welcomePanel"
import { SessionOperations } from "./sessionOperations"
import { WorkspacePanels } from "./workspacePanels"
import { PromptDraftCaret } from "../panels/terminal/draft/promptDraftPane"
import { ProjectTodosCaret } from "../projectTodos/projectTodosPanel"
import { WorkspaceChannels } from "./workspaceChannels"
import { SessionFinishRequests } from "../sessions/sessionFinishRequests"
import {
  FavoritesSheetController,
  SessionFavoritesStore,
  useFavoritesSheetOpen,
} from "../sessions/sessionFavoritesStore"
import { SessionsMarksStore } from "../sessions/sessionsMarksStore"
import { SessionTasksStore } from "../sessions/sessionTasksStore"
import { AgentTasksStore } from "../agentTasks/agentTasksStore"
import { RemoteSidebarPorts } from "../panels/terminal/remoteSidebarPorts"
import { HostStopConfirmation } from "../statusBar/hostStatusItem"
import { useSessionModel } from "../statusBar/sessionModelItem"
import { type SessionModelPorts, SessionModelStore } from "../sessionModel/sessionModelStore"
import { useSnapshotStore } from "../views/sessionsTree/useSessionsSnapshot"
import { AppShellItems } from "../statusBar/appShellItems"
import type { AttentionStatusPorts } from "../statusBar/attentionStatusItem"
import type { AttentionSnapshot } from "../../shared/attention"
import { useCurrentProject } from "../statusBar/currentProjectItem"
import { StatusBar } from "../statusBar/statusBar"
import { ActiveAgentTerminals, useActiveAgentTerminal } from "../statusBar/useActiveAgentTerminal"
import { SessionsTreeView } from "../views/sessionsTree/sessionsTreeView"
import { SessionsTreeModel } from "../views/sessionsTree/sessionsTreeModel"
import { SidebarProbeView } from "../views/sidebarProbeView"
import { ErrorBoundary } from "../widgets/errorBoundary"
import { AppShellSidebars } from "../widgets/sidebar/appShellSidebars"
import { SidebarRegistry } from "../widgets/sidebar/sidebarRegistry"
import { type SidebarsHandle, type SidebarsPorts, useSidebars } from "../widgets/sidebar/useSidebars"
import { PanelRegistry } from "../widgets/tabs/panelRegistry"
import { TabDecorationsStore } from "../widgets/tabs/tabDecorations"
import { TabDecorationsProvider } from "../widgets/tabs/tabDecorationsContext"
import { TabsController } from "../widgets/tabs/tabsController"
import { TabsHost } from "../widgets/tabs/tabsHost"
import { ActiveTerminalStore } from "./activeTerminalStore"
import type {
  AppShellHostStatus,
  AppShellRatePorts,
  AppShellRemotePorts,
  AppShellSessionPorts,
  HolderShellWiring,
  MainShellWiring,
  LateBoundCommandPort,
  WorkspaceShellWiring,
} from "./appShell.types"
import { LateBoundCommand } from "./lateBoundCommand"
import { PanelFocusRegistry } from "./panelFocusRegistry"
import { SplitPrimaryActionRegistry } from "./splitPrimaryActionRegistry"
import { SessionRefreshRegistry } from "./sessionRefreshRegistry"
import type { OpenTerminalPort } from "./sessionTabOpener"
import { TerminalDraftRegistry } from "./terminalDraftRegistry"
import { TerminalInputRegistry } from "./terminalInputRegistry"
import { SessionRestartChain } from "./sessionRestartChain"
import { WindowInfoStore } from "./windowInfoStore"
import { AppControl } from "../ipc/appControl"
import { UiSettingsStore } from "../uiSettings/uiSettingsStore"

interface WorkspaceShellProps {
  wiring: WorkspaceShellWiring
  sidebars: { registry: SidebarRegistry; handle: SidebarsHandle } | null
  hostStatus: AppShellHostStatus | null
}

interface RemarkableOpenRequest {
  requestId: number
  target: { panelId: string; sessionId: string }
}

interface MemoryOpenRequest {
  requestId: number
  sessions: readonly AgentMemorySession[]
  initialSession: string | null
}

export function MainShell(): React.JSX.Element
{
  const [wiring] = useState<MainShellWiring>(() => AppShellComposition.wire("main"))
  const sidebars = useSidebars(wiring.sidebarViews, wiring.sidebarPorts)

  useEffect(() => wiring.sidebarCommands.bind((side) => sidebars.toggle(side)),
    [wiring, sidebars])
  useEffect(() => wiring.favoritesCommands.bind(() =>
  {
    if (!sidebars.state.left.visible)
    {
      sidebars.toggle("left")
      wiring.favoritesSheet.setOpen(true)
    }
    else
      wiring.favoritesSheet.toggle()
  }), [wiring, sidebars])
  useEffect(() => wiring.restartChain.start(), [wiring])

  return (
    <WorkspaceShell
      wiring={wiring}
      sidebars={{ registry: wiring.sidebarViews, handle: sidebars }}
      hostStatus={{ ports: wiring.sessionPorts, snapshot: wiring.sessionsSnapshot }}
    />
  )
}

export function HolderShell(): React.JSX.Element
{
  const [wiring] = useState<HolderShellWiring>(() => AppShellComposition.wire("holder"))
  return <WorkspaceShell wiring={wiring} sidebars={null} hostStatus={null} />
}

interface WorkspaceStatusBarProps {
  appInfo: AppInfo | null
  wiring: WorkspaceShellWiring
  hostStatus: AppShellHostStatus | null
}

/**
 * Isolated status-bar subscriber so model polls, attention queue updates, window appearance changes
 * and active-terminal focus switches redraw only the bar rather than the whole shell and tab host.
 */
function WorkspaceStatusBar(props: WorkspaceStatusBarProps): React.JSX.Element
{
  const { wiring } = props
  const [windowInfo, setWindowInfo] = useState<WindowInfo | null>(() => WindowInfoStore.snapshot())
  // What both terminal widgets are about: the session of the tab in front, and whose agent it is.
  const focus = useActiveAgentTerminal(wiring.activeTerminal, wiring.sessionsSnapshot, wiring.remoteSnapshot)
  const currentProject = useCurrentProject(
    wiring.activeTerminal, wiring.sessionsSnapshot, wiring.remoteSnapshot,
  )
  const sessionModel = useSessionModel(wiring.sessionModel, focus)
  const attention = useSnapshotStore(wiring.attentionSnapshot).snapshot

  useEffect(() => wiring.sessionModel.setFocus(focus), [wiring, focus])
  useEffect(() => WindowInfoStore.subscribe(() => setWindowInfo(WindowInfoStore.current())), [])

  return (
    <StatusBar
      left={AppShellItems.left(props.appInfo, wiring.autoUpdate, props.hostStatus, currentProject, wiring.cliUpdates)}
      right={AppShellItems.right(props.appInfo, windowInfo, focus, {
        sessionModel,
        compact: wiring.contextCompact,
        rate: { ports: wiring.ratePorts, store: wiring.rateSnapshot },
        attention: { snapshot: attention, ports: wiring.attentionPorts },
      })}
    />
  )
}

/** The composition shared by both renderer roles, without any main-only readers or sidebars. */
function WorkspaceShell(props: WorkspaceShellProps): React.JSX.Element
{
  const [appInfo, setAppInfo] = useState<AppInfo | null>(null)
  const [launcherOpen, setLauncherOpen] = useState(false)
  const [settingsRequest, setSettingsRequest] = useState<ConfigurationOpenRequest | null>(null)
  const [detailsRequest, setDetailsRequest] = useState<SessionDetailsOpenRequest | null>(null)
  const [finalizeRequest, setFinalizeRequest] = useState<FinalizeOpenRequest | null>(null)
  const [remarkableRequest, setRemarkableRequest] = useState<RemarkableOpenRequest | null>(null)
  const [memoryRequest, setMemoryRequest] = useState<MemoryOpenRequest | null>(null)
  const overlayOpen = useRef(false)
  const { wiring } = props

  // Started here rather than in the main shell: a holder window draws session tabs too, and each
  // document has one reader of its own.
  useEffect(() => wiring.sessionsSnapshot.start(), [wiring])
  useEffect(() => wiring.remoteSnapshot.start(), [wiring])
  // The marks ride on that reader, in every workspace: a holder draws session tabs, and a tab now
  // carries the same mark a tree row does. The one reading of what is on screen lives here rather
  // than in the tree, because a window with no sidebar still has to put a mark out when its tab is
  // looked at.
  useEffect(() => wiring.sessionsMarks.start(), [wiring])
  useEffect(() => wiring.commitOpen.start(), [wiring])
  useEffect(() => wiring.uncommitted.start(), [wiring])
  useEffect(() => wiring.sessionFavorites.start(), [wiring])
  useEffect(() =>
  {
    wiring.remoteTasks.setWindowVisible(document.visibilityState === "visible")
    wiring.sessionTasks.setWindowVisible(document.visibilityState === "visible")
    const stopLocal = wiring.sessionTasks.start(), stopRemote = wiring.remoteTasks.start(), stopAgentTasks = wiring.agentTasks.start()
    return () => { stopLocal(); stopRemote(); stopAgentTasks() }
  }, [wiring])
  useEffect(() => window.appClient.onTabsVisibleTerminalTargets(
    (targetKeys) => wiring.sessionsMarks.setActiveTargets(new Set(targetKeys)),
  ), [wiring])
  // Beside it, and to every workspace for the same reason: the sessions tree keeps a row for as long
  // as its session has a tab somewhere, and the tabs of a holder count towards that too.
  useEffect(() => window.appClient.onTabsOpenTerminalTargets(
    (targetKeys) => wiring.sessionsMarks.setOpenTargets(new Set(targetKeys)),
  ), [wiring])
  // Beside it for the same reason: the bar of every workspace draws the rate limits, and one
  // document has one reader of them.
  useEffect(() => wiring.rateSnapshot.start(), [wiring])
  useEffect(() => wiring.attentionSnapshot.start(), [wiring])
  // The model poll is armed once per document and re-keyed whenever the tab in front changes; with
  // nothing in front it holds its timer down, so a window looking at a file asks nobody anything.
  useEffect(() => wiring.sessionModel.start(), [wiring])
  useEffect(() => wiring.agentSettings.start(), [wiring])
  useEffect(() => wiring.contextCompaction.start(), [wiring])
  // And it stands still while the whole window is out of sight, which is a different question from
  // "no agent terminal in front" and was the one this poll did not ask: the sessions poll and the
  // rate monitor both take it from the main process, and a holder minimised for the afternoon kept
  // asking every twenty seconds. Read from the document rather than over IPC, because what matters
  // here is whether THIS window is on screen.
  useEffect(() =>
  {
    const report = (): void =>
    {
      wiring.sessionModel.setWindowVisible(document.visibilityState === "visible")
      wiring.remoteTasks.setWindowVisible(document.visibilityState === "visible")
      wiring.sessionTasks.setWindowVisible(document.visibilityState === "visible")
    }
    report()
    document.addEventListener("visibilitychange", report)
    return () => document.removeEventListener("visibilitychange", report)
  }, [wiring])
  // The retitle half of a rename. A tab is named when it opens; this is what keeps an OPEN tab in
  // step with the record afterwards. It runs in every workspace window - a holder draws session
  // tabs too - and the controller writes only differences, so the windows converge on one snapshot
  // instead of re-saving layouts for names that already match.
  useEffect(() => wiring.sessionsSnapshot.subscribe(() =>
  {
    const sessions = wiring.sessionsSnapshot.current().snapshot?.sessions
    if (sessions !== undefined)
      wiring.controller.applySessionTitles(sessions)
  }), [wiring])
  useEffect(() => wiring.remoteSnapshot.subscribe(() =>
  {
    const endpoints = wiring.remoteSnapshot.current().snapshot?.outbound
    if (endpoints !== undefined)
      wiring.controller.applyRemoteSessionTitles(endpoints.map((endpoint) => ({
        remoteEndpointId: endpoint.remoteEndpointId,
        titles: endpoint.sessions?.sessions ?? [],
      })))
  }), [wiring])
  /*
   * "Never two overlays at once" used to hold by construction: every way in was a context menu,
   * and a menu cannot be opened while a card covers the window. That is no longer true of ANY of
   * them: the three launcher cards carry Ctrl+T, Ctrl+Shift+T and Ctrl+N, `settings.open` carries
   * Ctrl+, and the details card carries F2 - five registered accelerators, each firing wherever the
   * focus happens to be. The guard used to sit on F2 alone, on the stated ground that the others
   * had no key; they do, so a launcher key over a half-typed rename drew a second card on top of it
   * and gave Escape and Enter two owners.
   *
   * A ref rather than the state: each callback is bound once, so reading state inside it would
   * read the values of the render that bound it, for ever. The claim writes the ref itself rather
   * than waiting for the effect below, because two accelerators can land in one task and the
   * effect only runs after the commit - both would then be answered against the same stale value.
   */
  const claimOverlay = useCallback((): boolean =>
  {
    if (overlayOpen.current)
      return false
    overlayOpen.current = true
    return true
  }, [])
  /**
   * One overlay handing the claim straight to the next. The effect below only re-reads the claim
   * after a commit, so a card that closes itself and opens another in the same task would be
   * refused by its own claim - which is what happened to the launcher's way into the settings.
   */
  const releaseOverlay = useCallback((): void => { overlayOpen.current = false }, [])
  useEffect(() =>
  {
    overlayOpen.current = launcherOpen
      || settingsRequest !== null
      || detailsRequest !== null
      || finalizeRequest !== null
      || remarkableRequest !== null
      || memoryRequest !== null
  }, [launcherOpen, settingsRequest, detailsRequest, finalizeRequest, remarkableRequest, memoryRequest])
  useEffect(() => wiring.launcherCommands.bind(() =>
  {
    if (claimOverlay())
      setLauncherOpen(true)
  }), [wiring, claimOverlay])
  useEffect(() => wiring.settingsCommands.bind((tab) =>
  {
    if (claimOverlay())
      setSettingsRequest((current) => ({ requestId: (current?.requestId ?? 0) + 1, tab }))
  }), [wiring, claimOverlay])
  useEffect(() => wiring.detailsCommands.bind((target) =>
  {
    if (claimOverlay())
      setDetailsRequest((current) => ({ requestId: (current?.requestId ?? 0) + 1, ...target }))
  }), [wiring, claimOverlay])
  useEffect(() => wiring.finalizeCommands.bind((ask) =>
  {
    if (claimOverlay())
      setFinalizeRequest((current) => ({ requestId: (current?.requestId ?? 0) + 1, ask }))
  }), [wiring, claimOverlay])
  useEffect(() => wiring.remarkableCommands.bind(() =>
  {
    const target = wiring.activeTerminal.current()
    const agent = ActiveAgentTerminals.of(target, wiring.sessionsSnapshot.current().snapshot)
    const local = target !== null && TerminalTargetCodec.endpointOf(target.target) === null
      ? target
      : null
    if (local === null || agent?.life !== "live"
      || !wiring.terminalInputs.has(local.target.sessionId))
      {
      AppClientUiReport.error("Select a writable local agent terminal first")
      return
    }
    if (claimOverlay())
      setRemarkableRequest((current) => ({
        requestId: (current?.requestId ?? 0) + 1,
        target: { panelId: local.panelId, sessionId: local.target.sessionId },
      }))
  }), [wiring, claimOverlay])
  useEffect(() => wiring.memoryCommands.bind(() =>
  {
    const target = wiring.activeTerminal.current()
    const active = target !== null && target.target.kind === "local" ? target.target.sessionId : null
    if (claimOverlay())
      setMemoryRequest((current) => ({
        requestId: (current?.requestId ?? 0) + 1,
        sessions: AppShellComposition.memorySessionsOf(wiring.sessionsSnapshot.current().snapshot?.sessions ?? [], active),
        initialSession: active,
      }))
  }), [wiring, claimOverlay])

  useEffect(() =>
  {
    let disposed = false
    void window.appClient.appInfo().then((result) =>
    {
      if (disposed)
        return
      if (result.ok)
        setAppInfo(result.value)
      else
        AppClientUiReport.error(`app info unavailable: ${result.error}`)
    })
    return () =>
    {
      disposed = true
    }
  }, [])

  // Native menu accelerators are delivered only here; the local Escape alias registers no accelerator.
  useEffect(() => window.appClient.onMenuCommand((commandId) =>
  {
    wiring.commands.execute(commandId)
  }), [wiring])

  // The one exception to the line above, and it covers no action the menu delivers: `Alt+T` and a
  // direction is a CHORD, which Electron cannot register, so those four commands have no
  // accelerator for this listener to fire a second time.
  useEffect(() => new ShellChord((commandId) => wiring.commands.execute(commandId)).start(),
    [wiring])

  // What the main process could not do with the state file. The console of a packaged main process
  // is nowhere the user can look; this one is in the window they have open.
  useEffect(() => window.appClient.onAppError((message) =>
  {
    AppClientUiReport.error(`${message}`)
  }), [])

  useEffect(() => window.appClient.onTabsActivatePanel((panelId, params, title) =>
  {
    wiring.controller.activatePanel(panelId, params, title)
  }), [wiring])
  useEffect(() => window.appClient.onTabsControlCommand((command) =>
  {
    void WorkspacePanels.runTabControlCommand(wiring.controller, command, wiring.unsavedEdits)
      .catch((error: unknown) => WorkspacePanels.reportTabsError(error))
  }), [wiring])
  useEffect(() =>
  {
    const unsubscribeDirty = wiring.unsavedEdits.subscribeDirty((dirty) =>
    {
      void window.appClient.fileViewer.reportUnsavedState?.(dirty)
    })
    const unsubscribeQuery = window.appClient.onFileViewerUnsavedQuery?.((requestId) =>
    {
      void wiring.unsavedEdits.settle()
        .then((ok) => window.appClient.fileViewer.answerUnsavedQuery?.(requestId, ok ? "proceed" : "stay"))
        .catch(() => window.appClient.fileViewer.answerUnsavedQuery?.(requestId, "stay"))
    })
    return () =>
    {
      unsubscribeDirty()
      unsubscribeQuery?.()
      void window.appClient.fileViewer.reportUnsavedState?.(false)
    }
  }, [wiring])
  useEffect(() => window.appClient.onTabsClosePanel((panelId) =>
  {
    void WorkspacePanels.closeReleasedPanel(wiring.controller, panelId)
      .catch((error: unknown) => WorkspacePanels.reportTabsError(error))
      .catch((error: unknown) => WorkspacePanels.reportTabsError(error))
  }), [wiring])
  useEffect(() => window.appClient.onTabsHandOffPanel((panelId, params, title) =>
  {
    void wiring.controller.replacePanel(panelId, PanelKeysConst.terminal, title, params)
      .catch((error: unknown) => WorkspacePanels.reportTabsError(error))
  }), [wiring])
  useEffect(() => window.appClient.onTabsTerminalRestarted((targetKey) =>
  {
    wiring.refresh.restarted(targetKey)
  }), [wiring])
  useEffect(() => window.appClient.onTabsTransferIn((token) =>
  {
    void wiring.controller.receiveTransfer(token, { kind: "empty" })
      .catch((error: unknown) => WorkspacePanels.reportTabsError(error))
  }), [wiring])
  useEffect(() => window.appClient.onTabsTransferOut((panelId) =>
  {
    void WorkspacePanels.closeReleasedPanel(wiring.controller, panelId)
      .catch((error: unknown) => WorkspacePanels.reportTabsError(error))
  }), [wiring])

  // The debounce is 350 ms, so without this flush the last change before the window closes is lost.
  useEffect(() =>
  {
    const flush = (): void =>
    {
      wiring.controller.dispose()
      props.sidebars?.handle.flush()
    }
    window.addEventListener("beforeunload", flush)
    return () => window.removeEventListener("beforeunload", flush)
  }, [wiring, props.sidebars])

  return (
    <div
      className="jamat-shell"
      onKeyDownCapture={(event) =>
      {
        if (event.key !== "Escape" || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey
          || event.defaultPrevented || event.nativeEvent.isComposing || overlayOpen.current)
          return
        if (event.target instanceof Element && event.target.closest("[role=\"menu\"], [role=\"dialog\"]"))
          return
        if (!(event.target instanceof Element) || !event.target.closest(".file-viewer, .task-pane, .project-todos--pane, .prompt-draft"))
          return
        // A search, an open task or a typed text in the pane takes this Escape for itself.
        if (event.target.closest("[data-file-search-open=\"true\"], [data-own-escape=\"true\"]"))
          return
        if (!WorkspacePanels.hasActiveViewer(wiring.controller))
          return
        event.preventDefault()
        event.stopPropagation()
        wiring.commands.execute("tab.close")
      }}
    >
      <div className="jamat-shell__body">
        {props.sidebars === null
          ? null
          : AppShellSidebars.render("left", props.sidebars.registry, props.sidebars.handle)}
        <div className="jamat-shell__workspace">
          {/* Around the whole surface, so a tab and the content inside it share one store. */}
          <UnsavedEditsContext.Provider value={wiring.unsavedEdits}>
            <TabDecorationsProvider store={wiring.decorations}>
              <TabsHost
                registry={wiring.panels}
                controller={wiring.controller}
                commands={wiring.commands}
                sessionFacts={wiring.sessionFacts}
                panelFocus={wiring.panelFocus}
                onReady={() => void WorkspacePanels.restore(
                  wiring.controller,
                  wiring.sessionsSnapshot,
                  wiring.remoteSnapshot,
                )}
              />
            </TabDecorationsProvider>
          </UnsavedEditsContext.Provider>
        </div>
        {props.sidebars === null
          ? null
          : AppShellSidebars.render("right", props.sidebars.registry, props.sidebars.handle)}
      </div>
      <WorkspaceStatusBar appInfo={appInfo} wiring={wiring} hostStatus={props.hostStatus} />
      {launcherOpen && (
        <LauncherOverlay
          intents={wiring.intents}
          onOpenTerminal={(target, title, options) =>
            wiring.openTerminal(target, title, options)}
          // The card is replaced rather than covered: the claim it holds is handed straight on.
          onOpenRemoteSettings={() =>
          {
            setLauncherOpen(false)
            releaseOverlay()
            wiring.settingsCommands.open("remoteControlConnections")
          }}
          onClose={() => setLauncherOpen(false)}
        />
      )}
      {settingsRequest !== null && (
        <ConfigurationOverlay
          request={settingsRequest}
          worktreeSetupIntents={wiring.worktreeSetupIntents}
          onClose={() => setSettingsRequest(null)}
        />
      )}
      {detailsRequest !== null && (
        <SessionDetailsOverlay
          // Keyed so a fresh request is a fresh card: the baseline is captured at mount.
          key={detailsRequest.requestId}
          request={detailsRequest}
          snapshot={detailsRequest.remoteEndpointId === undefined ? wiring.sessionsSnapshot : { current: () => ({
            snapshot: wiring.remoteSnapshot.current().snapshot?.outbound.find((entry) => entry.remoteEndpointId === detailsRequest.remoteEndpointId)?.sessions ?? null, error: null }) }}
          save={(sessionId, update) => detailsRequest.remoteEndpointId === undefined
            ? AppControl.sessions("sessions.setDetails", { session: AppControl.sessionOf(sessionId), update })
            : RemoteSessionCommands.saveDetails(detailsRequest.remoteEndpointId, sessionId, update)}
          inputKey={TerminalTargetCodec.key(detailsRequest.remoteEndpointId === undefined
            ? { kind: "local", sessionId: detailsRequest.sessionId } : { kind: "remote", sessionId: detailsRequest.sessionId, remoteEndpointId: detailsRequest.remoteEndpointId })}
          sourceLabel={detailsRequest.remoteEndpointId === undefined ? undefined : wiring.remoteSnapshot.current().snapshot?.outbound.find((entry) => entry.remoteEndpointId === detailsRequest.remoteEndpointId)?.displayName}
          inputs={wiring.terminalInputs}
          onClose={() => setDetailsRequest(null)}
        />
      )}
      {finalizeRequest !== null && (
        <FinalizeOverlay
          key={finalizeRequest.requestId}
          request={finalizeRequest}
          onClose={() => setFinalizeRequest(null)}
        />
      )}
      {remarkableRequest !== null && (
        <RemarkableOverlay
          key={remarkableRequest.requestId}
          sessionId={remarkableRequest.target.sessionId}
          onInsert={(outputPath) =>
            wiring.terminalInputs.insert(remarkableRequest.target.sessionId, outputPath)}
          onClose={() => setRemarkableRequest(null)}
        />
      )}
      {memoryRequest !== null && (
        <AgentMemoryDialog
          key={memoryRequest.requestId}
          sessions={memoryRequest.sessions}
          initialSession={memoryRequest.initialSession}
          onClose={() => setMemoryRequest(null)}
        />
      )}
      <UnsavedChangesDialog registry={wiring.unsavedEdits} />
    </div>
  )
}

/** The sidebar's Favorites toggle button beside New session. */
function FavoritesAction(props: { controller: FavoritesSheetController; onClick: () => void }): React.JSX.Element
{
  const open = useFavoritesSheetOpen(props.controller)
  return (
    <button
      className="jamat-sidebar__action"
      type="button"
      data-favorites-toggle="true"
      aria-pressed={open}
      aria-label="Favorite sessions"
      title={AppShellComposition.hintOf("session.favorites")}
      onClick={props.onClick}
    >
      ★<span className="jamat-sidebar__action-label"> Favorites</span>
    </button>
  )
}

/** The sidebar's own launcher button, naming the key that does the same thing. */
function NewSessionAction(props: { onClick: () => void }): React.JSX.Element
{
  return (
    <button
      className="jamat-sidebar__action"
      type="button"
      title={AppShellComposition.hintOf("session.new")}
      onClick={props.onClick}
    >
      New session
    </button>
  )
}

class AppShellComposition
{
  /** What V1 typed and what both CLIs read as their own slash command; the Enter is the registry's. */
  private static readonly fileViewerPanelConst = lazy(async () => ({
    default: (await import("../fileViewer/fileViewerPanel")).FileViewerPanel,
  }))
  private static readonly directoryViewerPanelConst = lazy(async () => ({
    default: (await import("../fileViewer/directoryViewerPanel")).DirectoryViewerPanel,
  }))
  /** What the tab shows; a plain count is what a person reads back in a screenshot. */

  /**
   * The local agent sessions whose memory Tools > Memory files offers: the active one first, then the
   * running ones, then the rest, each by name.
   */
  static memorySessionsOf(sessions: readonly SessionInfo[], active: string | null): AgentMemorySession[]
  {
    const rank = (session: SessionInfo): number =>
      session.sessionId === active ? 0 : session.life === "live" || session.life === "starting" ? 1 : 2
    return sessions
      .filter((session) => session.kind === "agent" && session.agent !== undefined)
      .sort((one, other) => rank(one) - rank(other) || one.tabTitle.localeCompare(other.tabTitle))
      .map((session) => ({
        key: session.sessionId,
        label: `${session.tabTitle} (${session.agent?.agentId === "codex" ? "Codex" : session.agent?.agentId === "antigravity" ? "Antigravity" : "Claude"})`,
        target: { sessionId: session.sessionId },
      }))
  }

  static wire(role: "main"): MainShellWiring
  static wire(role: "holder"): HolderShellWiring
  static wire(role: WindowRole): MainShellWiring | HolderShellWiring
  {
    if (role === "main")
    {
      const sidebarCommands = new LateBoundCommand<SidebarSide>("sidebar")
      const favoritesCommands = new LateBoundCommand("favorite sessions")
      const favoritesSheet = new FavoritesSheetController()
      const common = AppShellComposition.workspaceWiring(role, sidebarCommands, favoritesCommands)
      const { sessionPorts, sessionsSnapshot, sessionsMarks, commitOpen, uncommitted, sessionFavorites, sessionTasks, remoteTasks, agentTasks } = common
      const restartChain = new SessionRestartChain({
        read: () =>
        {
          const snapshot = sessionsSnapshot.current().snapshot
          return Promise.resolve(snapshot === null
            ? { ok: false, error: "The sessions snapshot has not arrived" }
            : { ok: true, value: snapshot })
        },
        subscribe: (onChanged) => sessionsSnapshot.subscribe(onChanged),
        // Straight from the bridge, like the two below it: reopening left the tree's own ports
        // when Rerun became `Resume session`, and this chain is the other caller.
        reopen: (sessionId) => AppControl.sessionsDone("sessions.reopen", { session: AppControl.sessionOf(sessionId) }),
        reportError: (message) => sessionPorts.reportError(message),
        openSessionIds: () => WorkspaceChannels.openSessionIds(),
        publishSessionRestarted: (sessionId) =>
          WorkspaceChannels.publishTerminalRestarted(sessionId),
      })
      const sidebars = new SidebarRegistry()
      const openTasks = {
        read: () => WorkspacePanels.openTaskKeys(common.controller),
        subscribe: (listener: () => void) => common.controller.subscribePanels(listener),
      }
      const openWorkflows = {
        read: () => WorkspacePanels.openWorkflowSessionIds(common.controller),
        subscribe: (listener: () => void) => common.controller.subscribePanels(listener),
      }
      sidebars.register({
        key: "sessionsTree",
        side: "left",
        title: "Sessions",
        component: (props) =>
        {
          return (
            <SessionsTreeView
              {...props}
              ports={sessionPorts}
              snapshotStore={sessionsSnapshot}
              remotePorts={common.remotePorts}
              remoteSnapshotStore={common.remoteSnapshot}
              commands={common.commands}
              // The same accessor the tabs host reads: the row's menu and the tab's menu are drawn
              // from one answer about what a session is.
              sessionFacts={common.sessionFacts}
              marks={sessionsMarks}
              commitOpen={commitOpen}
              uncommitted={uncommitted}
              favorites={sessionFavorites}
              favoritesSheet={favoritesSheet}
              tasks={sessionTasks}
              remoteTasks={remoteTasks}
              agentTasks={agentTasks}
              onOpenTask={(target, task, title) => void WorkspacePanels.openTask(common.controller, target, task, title)}
              openTasks={openTasks}
              openWorkflows={openWorkflows}
              splitPrimaryActions={common.splitPrimaryActions}
              activeTerminal={common.activeTerminal}
              onLaunch={(intent) =>
                AppShellComposition.launch(common.intents, common.launcherCommands, intent)}
              // The row of a paired computer opens the card on the screen that answers what the row
              // cannot: offline and switched-off computers are drawn there and nowhere else.
              onOpenSettings={(tab) => common.settingsCommands.open(tab)}
              onOpenSessionActions={(target, title) => void WorkspacePanels.openSessionActions(common.controller, target, title)}
              onOpenTerminal={(target, title, intent) =>
                void common.openTerminal(target, title, WorkspacePanels.openOptionsOf(intent))
                  .then((outcome) => WorkspacePanels.reportPanelOpen(outcome))}
              // The tree never keeps the caret: what it puts in front is what gets typed into.
              onFocusTerminal={() =>
                common.panelFocus.focus(common.controller.activePanelId())}
              onCloseTerminal={(target) => AppShellComposition.closeTerminal(target)}
              onRerunTerminal={(target) => AppShellComposition.rerunTerminal(target)}
              onFinalizeAsk={(ask) => common.finalizeCommands.open(ask)}
              finishRequests={common.finishRequests}
            />
          )
        },
        headerAction: (
          <span className="jamat-sidebar__actions">
            <FavoritesAction
              controller={favoritesSheet}
              onClick={() => favoritesCommands.open()}
            />
            <NewSessionAction
              onClick={() =>
                AppShellComposition.launch(common.intents, common.launcherCommands, {})}
            />
          </span>
        ),
      })
      sidebars.register({
        key: "probeRight",
        side: "right",
        title: "Right Probe",
        component: SidebarProbeView,
      })
      return {
        ...common,
        role,
        sidebarViews: sidebars,
        sidebarPorts: AppShellComposition.sidebarPorts(),
        restartChain,
        sidebarCommands,
        favoritesSheet,
        favoritesCommands,
      }
    }
    else if (role === "holder")
      return { ...AppShellComposition.workspaceWiring(role, null, null), role }
    else
      throw new Error(`Unknown workspace role: ${JSON.stringify(role)}`)
  }

  private static workspaceWiring(
    role: WindowRole,
    sidebarCommands: LateBoundCommand<SidebarSide> | null,
    favoritesCommands: LateBoundCommand | null,
  ): WorkspaceShellWiring
  {
    const panels = new PanelRegistry()
    const fileTools = new PanelFileToolsRegistry()
    const panelHistory = new PanelHistoryRegistry()
    const panelFocus = new PanelFocusRegistry()
    const splitPrimaryActions = new SplitPrimaryActionRegistry()
    const sessionFavorites = new SessionFavoritesStore(
      SessionFavoritesStore.windowPorts((message) => AppClientUiReport.error(message)),
    )
    const sessionPorts = AppShellComposition.sessionPorts(sessionFavorites)
    const sessionsSnapshot = new SnapshotStore<SessionsSnapshot>(
      "The sessions snapshot",
      sessionPorts,
    )
    const sessionTasks = new SessionTasksStore(sessionsSnapshot, {
      list: (sessionIds) => AppControl.call("sessionTasks.list", { sessionIds: [...sessionIds] }),
      reportError: (message) => AppClientUiReport.error(message),
    })
    const remotePorts = AppShellComposition.remotePorts()
    const remoteSnapshot = new SnapshotStore<RemoteConnectionsSnapshot>(
      "The remote connections snapshot",
      remotePorts,
    )
    const remoteTasks = new RemoteSessionTasksStore(remoteSnapshot)
    const agentTasks = new AgentTasksStore(AgentTasksStore.windowPorts())
    const sessionsMarks = new SessionsMarksStore(sessionsSnapshot, remoteSnapshot)
    const commitOpen = new CommitOpenStore({ read: () => window.appClient.versioning.openCommitSessions(),
      subscribe: (onChanged) => (window.appClient.onCommitOpenSessionsChanged ?? window.appClient.onCommitChanged)(onChanged), reportError: (message) => AppClientUiReport.error(message) })
    const uncommitted = new UncommittedStore({ read: () => window.appClient.sessions.uncommitted(),
      subscribe: (onChanged) => window.appClient.onSessionsUncommittedChanged(onChanged), reportError: (message) => AppClientUiReport.error(message) })
    const ratePorts = AppShellComposition.ratePorts()
    const rateSnapshot = new SnapshotStore<RateMonitorSnapshot>("The rate limits", ratePorts)
    const attentionPorts: AttentionStatusPorts = {
      read: () => window.appClient.attention.get(),
      subscribe: (onChanged) => window.appClient.onAttentionChanged(onChanged),
      reportError: (message) => AppClientUiReport.error(message),
      next: () => window.appClient.attention.next(),
    }
    const attentionSnapshot = new SnapshotStore<AttentionSnapshot>("The attention queue", attentionPorts)
    const activeTerminal = new ActiveTerminalStore()
    const sessionModel = new SessionModelStore(AppShellComposition.sessionModelPorts())
    const agentSettings = new AgentSettingsStore({
      read: () => AppControl.value("agentSettings.get", {}),
      subscribe: (onChanged) => window.appClient.onAgentSettingsChanged(onChanged),
      setAutoCompact: (agentId, enabled) =>
        AppControl.library("agentSettings.setAutoCompact", { agentId: agentId, enabled: enabled }),
      reportError: (message) => AppClientUiReport.error(message),
    })
    panels.register({ key: PanelKeysConst.welcome, title: "Home", component: WelcomePanel })
    panels.register({
      key: PanelKeysConst.snapin,
      title: "Snap-in",
      component: (props) => <SnapinPanel {...props} onOpenSettings={(tab) => settingsCommands.open(tab)} />,
    })
    panels.register({
      key: PanelKeysConst.probe,
      title: WorkspacePanels.probeTitleConst,
      component: ProbePanel,
    })
    const timedSessionsSelection = new TimedSessionsSelectionStore()
    panels.register({
      key: PanelKeysConst.usage,
      title: "Usage",
      component: (props) => <ErrorBoundary what="Usage"><UsagePanel api={props.api} /></ErrorBoundary>,
    })
    panels.register({
      key: PanelKeysConst.timedSessions,
      title: "Timed sessions",
      component: (props) => (
        <ErrorBoundary what="Timed sessions">
          <TimedSessionsPanel
            api={props.api}
            selectionStore={timedSessionsSelection}
            onOpenHistoricSessions={() => commands.execute("session.history")}
          />
        </ErrorBoundary>
      ),
    })
    panels.register({
      key: PanelKeysConst.debug,
      title: "Debug",
      component: (props) => <ErrorBoundary what="Debug"><DebugPanel api={props.api} /></ErrorBoundary>,
    })
    const refresh = new SessionRefreshRegistry()
    const terminalInputs = new TerminalInputRegistry()
    const terminalDrafts = new TerminalDraftRegistry()
    const contextCompact = new SessionCompact(terminalInputs, {
      claimAutomatic: (sessionId) => window.appClient.contextCompaction.claimAutomatic(sessionId),
      noteManual: (sessionId, endpointId) => endpointId ? RemoteSidebarPorts.compact(endpointId, sessionId, "note") : window.appClient.contextCompaction.noteManual(sessionId),
      cooldown: (sessionId) => window.appClient.contextCompaction.cooldown(sessionId),
      deliver: (sessionId, endpointId) => endpointId ? RemoteSidebarPorts.compact(endpointId, sessionId, "deliver") : window.appClient.contextCompaction.deliver(sessionId),
      reportError: (message) => AppClientUiReport.error(message),
    })
    const contextCompaction = new ContextCompactionController(
      sessionsSnapshot,
      sessionModel,
      agentSettings,
      contextCompact,
      terminalDrafts,
      (message) => AppClientUiReport.error(message),
    )
    // Late-bound, so a test bridge installed after this wiring is still the one that answers.
    const splitPins: TerminalSplitPinsStore = {
      loadSplitPins: (sessionId) => window.appClient.state.loadSplitPins(sessionId),
      saveSplitPins: (sessionId, items) => window.appClient.state.saveSplitPins(sessionId, items),
    }
    // Stable across dockview parameter re-renders; inline closures here churn TerminalPanel's
    // memoized workflow/review ports and reset embedded commit reviews on every inner tab switch.
    const openPanelTerminal: NonNullable<TerminalPanelProps["openTerminal"]> = async (target, title) =>
    {
      const result = await WorkspacePanels.openTerminal(controller, target, title)
      return result.kind === "failed" ? result.detail : null
    }
    const openPanelFile: TerminalPanelProps["openFile"] = (source, documentKey, hint, location, target) =>
      WorkspacePanels.openFileViewer(controller, source, documentKey, hint, location, target)
    const openPanelDirectoryAt: TerminalPanelProps["openDirectoryAt"] = (sessionId, path, directoryKey, target) =>
      WorkspacePanels.openDirectoryAt(controller, sessionId, path, directoryKey, target)
    const sessionFacts: TerminalPanelProps["sessionFacts"] = (sessionId, endpointId) =>
      SessionOperations.sessionFactsOf(endpointId === undefined ? sessionsSnapshot : { current: () => ({
        snapshot: remoteSnapshot.current().snapshot?.outbound.find((entry) => entry.remoteEndpointId === endpointId)?.sessions ?? null, error: null }) },
      sessionId,
      endpointId === undefined ? (id) => sessionFavorites.has(id) : undefined)
    panels.register({
      key: PanelKeysConst.terminal,
      title: "Terminal",
      // Wrapped, because the panel throws during render by house rule and React unmounts the whole
      // root when a render throws: a params shape one tab cannot read used to take every other tab
      // in the window with it, and the layout that produced it is deliberately kept, so the next
      // start drew the same blank window with no UI left to clear it from.
      component: (props) => (
        <ErrorBoundary what="The terminal">
          <TerminalPanel
            {...props}
            refresh={refresh}
            inputs={terminalInputs}
            drafts={terminalDrafts}
            panelFocus={panelFocus}
            splitPrimaryActions={splitPrimaryActions}
            sessions={sessionsSnapshot}
            openTerminal={openPanelTerminal}
            remoteSessions={remoteSnapshot}
            sessionModel={sessionModel}
            settings={agentSettings}
            compact={contextCompact}
            compaction={contextCompaction}
            marks={sessionsMarks}
            commitOpen={commitOpen}
            uncommitted={uncommitted}
            fileTools={fileTools}
            history={panelHistory}
            splitPins={splitPins}
            openFile={openPanelFile}
            openDirectoryAt={openPanelDirectoryAt}
            // Declared below with the rest of the wiring; a panel renders only after it is built.
            commands={commands}
            favorites={sessionFavorites}
            sessionFacts={sessionFacts}
          />
        </ErrorBoundary>
      ),
    })
    panels.register({
      key: PanelKeysConst.fileViewer,
      title: "File",
      // Wrapped for the reason the terminal beside it is: the panel throws during render on a params
      // shape it cannot read, React unmounts the whole root when a render throws, and the layout
      // that produced it is deliberately kept - so the next start drew the same blank window with no
      // UI left to clear it from. `Suspense` does not catch a throw.
      component: (props) => (
        <ErrorBoundary what="The file viewer">
          <Suspense fallback={<p>Opening file...</p>}>
            <SessionContentPanel panelId={props.api.id} params={props.params as Record<string, unknown>} remote={remoteSnapshot}>
              {(ports, changesPorts) => <AppShellComposition.fileViewerPanelConst {...props} inputs={terminalInputs} fileTools={fileTools} history={panelHistory} ports={ports} changesPorts={changesPorts} />}
            </SessionContentPanel>
          </Suspense>
        </ErrorBoundary>
      ),
    })
    panels.register({
      key: PanelKeysConst.directoryViewer,
      title: "Project Folder",
      component: (props) => (
        <ErrorBoundary what="The project folder">
          <Suspense fallback={<p>Opening project folder...</p>}>
            <SessionContentPanel params={props.params as Record<string, unknown>} remote={remoteSnapshot}>
              {(ports) => <AppShellComposition.directoryViewerPanelConst
                ports={ports.directories!}
              {...props}
              openFile={(source, documentKey) =>
              {
                void WorkspacePanels.openFileViewer(controller, source, documentKey, undefined, undefined, SessionWorkspaceTargets.panel(props.params as Record<string, unknown>))
              }}
            />}
            </SessionContentPanel>
          </Suspense>
        </ErrorBoundary>
      ),
    })
    const openTerminal: OpenTerminalPort = (sessionId, title, options) =>
      WorkspacePanels.openTerminal(controller, { kind: "local", sessionId }, title, options)
    const launcherCommands = new LateBoundCommand("launcher")
    const settingsCommands = new LateBoundCommand<ConfigurationTabId | null>("settings")
    const detailsCommands = new LateBoundCommand<{ sessionId: string; remoteEndpointId?: string; session?: SessionInfo }>("session details")
    const finalizeCommands = new LateBoundCommand<FinalizeAsk>("finalize")
    const finishRequests = new SessionFinishRequests()
    const remarkableCommands = new LateBoundCommand("reMarkable")
    const memoryCommands = new LateBoundCommand("memory files")
    const intents = new LauncherIntentStore()
    const worktreeSetupIntents = new WorktreeSetupIntentStore()
    const unsavedEdits = new UnsavedEditsRegistry()
    const controller = new TabsController({
      registry: panels,
      saveLayout: (layout) => WorkspaceChannels.saveLayout(layout),
      clearLayout: () => WorkspaceChannels.clearLayout(),
      claimPanel: (panel, activate) => WorkspaceChannels.claimPanel(panel, activate),
      focusPanelContent: (panelId, target) => panelFocus.focus(panelId, target ?? "content"),
      reconcilePanels: (presence) => WorkspaceChannels.reconcilePanels(presence),
      releasePanel: (panelId) => WorkspaceChannels.releasePanel(panelId),
      // This document's own reading first, then the main process: local surfaces would draw the
      // previous tab during the round trip, and the cross-window answer cannot choose one window's
      // current row when another visible window has a different terminal in front.
      setActivePanel: (panelId) =>
      {
        activeTerminal.set(WorkspacePanels.activeTerminalOf(panelId))
        return WorkspaceChannels.setActivePanel(panelId)
      },
      tabDragStarted: (token, panel) => WorkspaceChannels.tabDragStarted(token, panel),
      transferPrepare: (token) => WorkspaceChannels.transferPrepare(token),
      transferCommit: (token) => WorkspaceChannels.transferCommit(token),
      transferAbort: (token) => WorkspaceChannels.transferAbort(token),
      movePanel: (panel, target) => WorkspaceChannels.movePanel(panel, target),
      mayReopen: (panel) => WorkspacePanels.mayReopen(panel, sessionsSnapshot.current().snapshot, remoteSnapshot.current().snapshot),
      reportError: (message) => AppClientUiReport.error(`${message}`),
      beforeClosePanel: (panelId) => unsavedEdits.settle({ panelId }),
    })
    const commands = AppShellComposition.commandsOf(
      role,
      controller,
      sidebarCommands,
      favoritesCommands,
      launcherCommands,
      settingsCommands,
      detailsCommands,
      remarkableCommands,
      memoryCommands,
      intents,
      worktreeSetupIntents,
      fileTools,
      panelHistory,
      timedSessionsSelection,
      { snapshot: sessionsSnapshot, remote: remoteSnapshot, openTerminal, compact: contextCompact, finishRequests, unsavedEdits, favorites: sessionFavorites },
    )
    return {
      panels,
      controller,
      sessionPorts,
      sessionsSnapshot,
      sessionTasks,
      remoteTasks,
      agentTasks,
      remotePorts,
      remoteSnapshot,
      sessionsMarks,
      commitOpen,
      uncommitted,
      sessionFavorites,
      ratePorts,
      rateSnapshot,
      attentionPorts,
      attentionSnapshot,
      autoUpdate: AppShellComposition.autoUpdatePorts(),
      cliUpdates: {
        read: () => window.appClient.agentCliUpdates.get(),
        subscribe: listener => window.appClient.onAgentCliUpdatesChanged(listener),
        reportError: message => AppClientUiReport.error(message),
        check: () => window.appClient.agentCliUpdates.check(),
        install: id => window.appClient.agentCliUpdates.install(id),
        restartableCount: agentId => SessionOperations.restartableOf(sessionsSnapshot.current().snapshot, agentId).length,
        restartSessions: (agentId, label) => SessionOperations.restartAgentSessions(sessionsSnapshot, agentId, label),
      },
      activeTerminal,
      sessionModel,
      agentSettings,
      decorations: new TabDecorationsStore(),
      commands,
      finishRequests,
      refresh,
      terminalInputs,
      panelFocus,
      unsavedEdits,
      splitPrimaryActions,
      contextCompact,
      contextCompaction,
      launcherCommands,
      settingsCommands,
      detailsCommands,
      finalizeCommands,
      remarkableCommands,
      memoryCommands,
      intents,
      worktreeSetupIntents,
      openTerminal: async (target, title, options) =>
      {
        const outcome = await WorkspacePanels.openTerminal(controller, target, title, options)
        if (target.kind === "remote" && outcome.kind === "focusedExisting")
          await WorkspaceChannels.publishTerminalRestarted(TerminalTargetCodec.key(target))
        return outcome
      },
      sessionFacts,
    }
  }

  private static sessionPorts(favorites: SessionFavoritesStore): AppShellSessionPorts
  {
    return {
      read: () => AppControl.snapshot(),
      subscribe: (onChanged) => window.appClient.onSessionsChanged(onChanged),
      reportError: (message) => AppClientUiReport.error(`${message}`),
      finalize: (sessionId) => AppControl.sessionsDone("sessions.finalize", { session: AppControl.sessionOf(sessionId) }),
      finishMain: (sessionId) => AppControl.sessions("sessions.finishMain", { session: AppControl.sessionOf(sessionId) }),
      remove: (sessionId) => AppControl.sessionsDone("sessions.remove", { session: AppControl.sessionOf(sessionId) }),
      erase: async (sessionId) =>
      {
        const answer = await AppControl.sessionsDone("sessions.remove", { session: AppControl.sessionOf(sessionId), erase: true })
        if (answer.ok && answer.value.ok && favorites.has(sessionId))
          void favorites.setFavorite(sessionId, false)
        return answer
      },
      retrySetup: (sessionId, acknowledgeSetup) =>
        AppControl.sessionsDone("sessions.retrySetup", { session: AppControl.sessionOf(sessionId), ...(acknowledgeSetup === undefined ? {} : { acknowledgeSetup: acknowledgeSetup }) }),
      adoptOrphan: (runtimeSessionId) => AppControl.sessionsDone("sessions.adoptOrphan", { runtimeSessionId: runtimeSessionId }),
      setSessionParent: (sessionId, parent) => AppControl.sessionsDone("sessions.parent", {
        session: AppControl.sessionOf(sessionId),
        parent,
      }),
      updateMain: (sessionId, confirmLive) => AppControl.sessions("sessions.updateMain", {
        session: AppControl.sessionOf(sessionId), ...(confirmLive === undefined ? {} : { confirmLive: [...confirmLive] }),
      }),
      startHost: () => AppControl.sessionsDone("host.start", {}),
      restartHost: async (hostInstanceId) =>
      {
        const answer = await AppControl.sessions("host.restart", { expectedHostInstanceId: hostInstanceId })
        const snapshot = await AppControl.snapshot()
        if (snapshot.ok && snapshot.value.host.hostInstanceId !== hostInstanceId)
          for (const session of snapshot.value.sessions)
            if (session.life === "live")
              await WorkspaceChannels.publishTerminalRestarted(session.sessionId)
        return answer
      },
      stopHost: (hostInstanceId) => AppControl.sessions("host.stop", { expectedHostInstanceId: hostInstanceId }),
      confirmHostStop: (liveCount, workingAgents = []) =>
        window.appClient.dialog.confirm("Stop AppHost?", HostStopConfirmation.textOf(liveCount, workingAgents)),
      confirmHostRestart: (liveCount) => window.appClient.dialog.confirm(
        "Restart AppHost?",
        `This will restart all ${liveCount} running terminal${liveCount === 1 ? "" : "s"} and automatically reopen their sessions. Agent conversations will resume by their saved IDs. Running commands will be interrupted.`,
      ),
      loadView: () => window.appClient.state.loadSessionsView(),
      saveView: (view) => window.appClient.state.saveSessionsView(view),
      loadCollapsedGroups: () => window.appClient.state.loadCollapsedSessionGroups(),
      saveCollapsedGroups: (groups) => window.appClient.state.saveCollapsedSessionGroups(groups),
      loadNesting: () => SessionsTreeModel.nestingOf(UiSettingsStore.current()),
      subscribeNesting: (onChanged) =>
        UiSettingsStore.subscribe((value) => onChanged(SessionsTreeModel.nestingOf(value))),
      loadShowHelperProcesses: () => SessionsTreeModel.showHelperProcessesOf(UiSettingsStore.current()),
      subscribeShowHelperProcesses: (onChanged) =>
        UiSettingsStore.subscribe((value) => onChanged(SessionsTreeModel.showHelperProcessesOf(value))),
      loadFilters: () => window.appClient.state.loadSessionFilters(),
      saveFilters: (filters) => window.appClient.state.saveSessionFilters(filters),
      loadGroupDefinitions: () => AppControl.value("sessionGroups.list", {}),
      loadGroups: () => window.appClient.state.loadSessionGroups(),
      assignGroup: (key, group) => window.appClient.state.assignSessionGroup(key, group),
      loadShownWhenRemote: () => window.appClient.state.loadShownWhenRemote(),
      setShownWhenRemote: (key, shown) => window.appClient.state.setShownWhenRemote(key, shown),
      subscribeGroups: (onChanged) => window.appClient.onSessionGroupsChanged(onChanged),
    }
  }

  private static remotePorts(): AppShellRemotePorts
  {
    return {
      disconnect: (endpointId, sessionIds) => window.appClient.remote.disconnect(endpointId, sessionIds),
      read: () => window.appClient.remote.snapshot(),
      subscribe: (onChanged) => window.appClient.onRemoteChanged(onChanged),
      reportError: (message) => AppClientUiReport.error(`${message}`),
      reopen: (remoteEndpointId, sessionId) =>
        window.appClient.remote.reopenSession(remoteEndpointId, sessionId),
      finalize: (remoteEndpointId, sessionId) =>
        window.appClient.remote.finalizeSession(remoteEndpointId, sessionId),
    }
  }

  private static closeTerminal(target: TerminalTarget): void
  {
    if (target.kind !== "local" && target.kind !== "remote")
      throw new Error(`Unknown terminal target: ${JSON.stringify(target)}`)
    void WorkspaceChannels.closeTerminalPanel(TerminalTargetCodec.key(target))
      .catch((error: unknown) => WorkspacePanels.reportTabsError(error))
  }

  private static rerunTerminal(target: TerminalTarget): void
  {
    if (target.kind !== "local" && target.kind !== "remote")
      throw new Error(`Unknown terminal target: ${JSON.stringify(target)}`)
    void WorkspaceChannels.publishTerminalRestarted(TerminalTargetCodec.key(target))
      .catch((error: unknown) => WorkspacePanels.reportTabsError(error))
  }

  private static ratePorts(): AppShellRatePorts
  {
    return {
      read: () => AppControl.value("rate.get", {}),
      subscribe: (onChanged) => window.appClient.onRateChanged(onChanged),
      refresh: () => AppControl.value("rate.refresh", {}),
      reportError: (message) => AppClientUiReport.error(`${message}`),
    }
  }

  private static autoUpdatePorts(): AutoUpdateApi
  {
    return {
      status: () => window.appClient.autoUpdate.status(),
      check: () => window.appClient.autoUpdate.check(),
      install: () => window.appClient.autoUpdate.install(),
      openReleasePage: () => window.appClient.autoUpdate.openReleasePage(),
      onChanged: (listener) => window.appClient.autoUpdate.onChanged(listener),
    }
  }

  /**
   * On demand, and only for the session this window is looking at. There is no snapshot and no
   * broadcast behind this: the main process knows which sessions exist, not which tab is in front of
   * which window, and a manager reading every live transcript on a clock would read for nobody.
   */
  private static sessionModelPorts(): SessionModelPorts
  {
    return {
      read: (sessionId, endpointId) => endpointId ? RemoteSidebarPorts.model(endpointId, sessionId) : AppControl.value("sessions.model", { sessionId }),
      reportError: (message) => AppClientUiReport.error(`${message}`),
    }
  }

  /** What a button says when the pointer rests on it: what it does, and the key that does it too. */
  static hintOf(id: CommandId): string
  {
    const command = AppCommands.byId(id)
    if (command.accelerator === undefined)
      return command.title
    return `${command.title} (${command.accelerator})`
  }

  /**
   * A place a row named, as the intent the launcher reads. A project gives it both screens' worth of
   * answer and it skips to the create form; a category gives it only where to stand.
   */
  private static intentOf(place: NewSessionPlace): LauncherIntent
  {
    if (place.kind === "project")
      return {
        prefill: {
          binding: {
            mode: "project",
            categoryId: place.project.categoryId,
            projectName: place.project.projectName,
            projectPath: place.project.projectPath,
          },
        },
      }
    else if (place.kind === "category") return { category: place.categoryId }
    else
      throw new Error(`Unknown new-session place: ${JSON.stringify(place)}`)
  }

  /**
   * Creation commands collect the new session's settings. A fork pins the source conversation
   * as the selected row in Continue/Fork; a reference attaches the clicked session so the new
   * session starts with an initial prompt pointing at it; a link names it as the new session's
   * parent. Every card also opens holding the clicked session's account and, when that session runs
   * in a worktree, that worktree as the place the new one starts.
   */
  private static launchBeside(
    sessions: SnapshotStore<SessionsSnapshot>,
    controller: TabsController,
    intents: LauncherIntentStore,
    launcherCommands: LateBoundCommandPort<void>,
    arg: { sessionId?: string } | undefined,
    options: { agentId: SessionAgentId | null; act: "fork" | "reference" | "link" | null },
  ): void
  {
    const info = SessionOperations.sessionInfoOf(
      sessions, WorkspacePanels.commandTargetOf(controller, arg))
    if (info === null) return
    const binding = AppShellComposition.bindingOf(info)
    // Both menus draw these items only for a session that names a directory, because the card has
    // to open somewhere: a session with none is one the control API founded without a directory.
    if (binding === null) return
    const agentId = options.agentId ?? info.agent?.agentId ?? null
    // The account belongs to the session's own agent; another agent's card picks its own default.
    const accountId = agentId !== null && agentId === info.agent?.agentId ? info.agent.accountId : undefined
    // A worktree waiting to be removed is about to go, so nothing new is started in it.
    const worktreePath = info.worktree !== undefined && info.worktree.cleanup?.phase !== "pending"
      ? SessionFolder.ofWorktreeStart(info.worktree) : undefined
    AppShellComposition.launch(intents, launcherCommands, {
      prefill: {
        binding,
        name: info.titleParts.name,
        ...(agentId === null ? {} : { agentId }),
        ...(accountId === undefined ? {} : { accountId }),
        ...(worktreePath === undefined ? {} : { worktreePath }),
        ...AppShellComposition.actPrefillOf(info, options.act),
      },
    })
  }

  /** What the act adds to the card: the session acted on, referenced, or linked under. */
  private static actPrefillOf(info: SessionInfo, act: "fork" | "reference" | "link" | null): Partial<LauncherPrefill>
  {
    if (act === null) return {}
    else if (act === "fork")
      return {
        session: {
          mode: "fork",
          sessionId: info.sessionId,
          agentId: info.agent?.agentId ?? null,
          nativeSessionId: info.agent?.nativeSessionId ?? null,
          number: info.titleParts.number,
          title: info.title,
          tabTitle: info.tabTitle,
        },
      }
    else if (act === "reference") return { reference: { sessionId: info.sessionId, title: info.title } }
    else if (act === "link") return { parent: { sessionId: info.sessionId, title: info.title } }
    else throw new Error(`Unknown new-session act: ${JSON.stringify(act satisfies never)}`)
  }

  /**
   * F3 and Shift+F3 run over every focused element, and the file editor answers both itself
   * (CodeMirror's find next and previous). There the key stays the editor's.
   */
  private static editorHoldsFocus(): boolean
  {
    const active = document.activeElement
    return active instanceof Element && active.closest(".cm-editor") !== null
  }

  /**
   * Where the card opens, from what the catalog made of this session's directory. A project is the
   * project; anything else it can name is an ad-hoc path, which is what the projects screen's own
   * `Home` row binds too. Null only for a session that names no directory at all.
   */
  private static bindingOf(info: SessionInfo): LauncherBinding | null
  {
    const project = info.project
    if (project.kind === "project")
      return {
        mode: "project",
        categoryId: project.categoryId,
        projectName: project.projectName,
        projectPath: project.projectPath,
      }
    else if (project.kind === "adHoc") return { mode: "adHoc", path: project.path }
    else if (project.kind === "none")
    {
      // The repository rather than the worktree: the card offers the worktree itself as the
      // Isolation choice `Same worktree`, so declining it still opens on the repository.
      const path = SessionFolder.ofDirectory(info.directory)
      return path === null ? null : { mode: "adHoc", path }
    }
    else
      throw new Error(`Unknown project binding: ${JSON.stringify(project)}`)
  }

  /** Every opening path is this one: write what was meant, then show the launcher. */
  private static launch(
    intents: LauncherIntentStore,
    launcherCommands: LateBoundCommandPort<void>,
    intent: LauncherIntent,
  ): void
  {
    intents.set(intent)
    launcherCommands.open()
  }

  private static sidebarPorts(): SidebarsPorts
  {
    return {
      load: async () =>
      {
        const result = await window.appClient.state.loadSidebars()
        // A state we could not even ask for is a state we must not overwrite, same as a damaged one.
        if (!result.ok)
          return { sidebars: null, failed: true }
        return result.value
      },
      save: (state: SidebarsStateValue) => WorkspaceChannels.saveSidebars(state),
      reportError: (message) => AppClientUiReport.error(`${message}`),
    }
  }

  private static commandsOf(
    role: WindowRole,
    controller: TabsController,
    sidebarCommands: LateBoundCommand<SidebarSide> | null,
    favoritesCommands: LateBoundCommand | null,
    launcherCommands: LateBoundCommand,
    settingsCommands: LateBoundCommand<ConfigurationTabId | null>,
    detailsCommands: LateBoundCommand<{ sessionId: string; remoteEndpointId?: string; session?: SessionInfo }>,
    remarkableCommands: LateBoundCommand,
    memoryCommands: LateBoundCommand,
    intents: LauncherIntentStore,
    worktreeSetupIntents: WorktreeSetupIntentStore,
    fileTools: PanelFileToolsRegistry,
    panelHistory: PanelHistoryRegistry,
    timedSessionsSelection: TimedSessionsSelectionStore,
    session: {
      snapshot: SnapshotStore<SessionsSnapshot>
      remote: SnapshotStore<RemoteConnectionsSnapshot>
      openTerminal: OpenTerminalPort
      compact: SessionCompact
      finishRequests: SessionFinishRequests
      unsavedEdits: UnsavedEditsRegistry
      favorites: SessionFavoritesStore
    },
  ): CommandRegistry
  {
    const remoteCommands = new RemoteSessionCommands({
      active: () =>
      {
        const id = controller.activePanelId()
        return id === null || controller.keyOf(id) === PanelKeysConst.welcome ? null : TerminalTargetCodec.read(controller.transferPayload(id).params)?.target ?? null
      },
      snapshot: () => session.remote.current().snapshot,
      details: (target, session) => detailsCommands.open({ sessionId: target.sessionId, remoteEndpointId: target.remoteEndpointId, session }),
      launch: (intent) => AppShellComposition.launch(intents, launcherCommands, intent),
      open: (target, title) => WorkspacePanels.openTerminal(controller, target, title),
      folder: (target, path) => WorkspacePanels.openDirectoryAt(controller, target.sessionId, path, WorkspacePanels.projectFolderKeyOf(path), target),
      compact: (target) => session.compact.manual(target.sessionId, target.remoteEndpointId),
      review: async (target, vcs) =>
      {
        await RemoteSessionCommands.openReview(target, vcs)
        const info = session.remote.current().snapshot?.outbound.find((entry) => entry.remoteEndpointId === target.remoteEndpointId)?.sessions?.sessions.find((entry) => entry.sessionId === target.sessionId)
        await WorkspacePanels.openTerminal(controller, target, info?.tabTitle ?? target.sessionId)
      },
    })
    const commands = new CommandRegistry((id, arg) => remoteCommands.dispatch(id, arg))
    commands.register("session.new", () =>
      AppShellComposition.launch(intents, launcherCommands, {}))
    // The tab menu's "New session" aimed at the tab in front, which also covers a paired
    // computer's tab: the dispatch above takes `session.newBeside` there.
    commands.register("session.newInProject", () =>
    {
      if (!AppShellComposition.editorHoldsFocus()) commands.execute("session.newBeside")
    })
    // The tab menu's "New linked session" aimed at the tab in front; a paired computer's tab
    // refuses it in the dispatch above, because a link is a local record field (`parent`).
    commands.register("session.newLinked", () =>
    {
      if (!AppShellComposition.editorHoldsFocus()) commands.execute("session.newLinkedBeside")
    })
    commands.register("session.history", () =>
      AppShellComposition.launch(intents, launcherCommands, { purpose: "history" }))
    // The same launcher, opened knowing as much as the row that asked for it did.
    commands.register("session.newHere", (arg) =>
      AppShellComposition.launch(intents, launcherCommands,
        AppShellComposition.intentOf(arg.place)))
    commands.register("settings.open", () => settingsCommands.open(null))
    commands.register("window.settings", () => settingsCommands.open("window"))
    // The settings card opened knowing which project, the same way the launcher is.
    commands.register("project.worktreeSetup", (arg) =>
    {
      worktreeSetupIntents.write({
        projectName: arg.project.projectName,
        projectPath: arg.project.projectPath,
      })
      settingsCommands.open("worktrees")
    })
    commands.register("tools.remarkable", () => remarkableCommands.open())
    commands.register("tools.memory", () => memoryCommands.open())
    commands.register("tools.usage", () => WorkspacePanels.openSingle(controller, PanelKeysConst.usage, "Usage"))
    commands.register("tools.timedSessions", (arg) =>
    {
      if (arg?.scheduleId) timedSessionsSelection.request(arg.scheduleId)
      WorkspacePanels.openSingle(controller, PanelKeysConst.timedSessions, "Timed sessions")
    })
    commands.register("debug.open", () => WorkspacePanels.openSingle(controller, PanelKeysConst.debug, "Debug"))
    if (role === "main")
    {
      if (sidebarCommands === null || favoritesCommands === null)
        throw new Error("The main shell has no sidebar command target")
      commands.register("view.toggleLeftSidebar", () => sidebarCommands.open("left"))
      commands.register("view.toggleRightSidebar", () => sidebarCommands.open("right"))
      commands.register("session.favorites", () => favoritesCommands.open())
    }
    else if (role === "holder")
    {
      if (sidebarCommands !== null || favoritesCommands !== null)
        throw new Error("A holder shell received a sidebar command target")
    }
    else
      throw new Error(`Unknown workspace role: ${JSON.stringify(role)}`)
    // The same launcher again, asking which computer first. The tree's action on a connected one
    // writes the same intent with that answer already in it.
    commands.register("session.newRemote", () =>
      AppShellComposition.launch(intents, launcherCommands, { purpose: "remote" }))
    // The menu named no panel: it made its tab active before opening, so the active one IS the one
    // the item was clicked on.
    commands.register("tab.keepOpen", () =>
    {
      const active = controller.activePanelId()
      if (active !== null)
        controller.keepOpen(active)
    })
    commands.register("tab.openProjectFolder", (arg) =>
      WorkspacePanels.openProjectFolder(controller, arg?.sessionId ?? null))
    commands.register("session.openInVsCode", (arg) =>
      WorkspacePanels.started("session.openInVsCode",
        SessionOperations.openInVsCode(WorkspacePanels.commandTargetOf(controller, arg))))
    commands.register("tab.copyProjectFolder", (arg) =>
      WorkspacePanels.started("tab.copyProjectFolder",
        SessionOperations.copyProjectFolder(session.snapshot,
          WorkspacePanels.commandTargetOf(controller, arg))))
    // The one item a paired computer's row shares with a local one: the block is composed from the
    // snapshot that computer already sent, so the endpoint on the argument is all that separates the
    // two routes.
    commands.register("session.copyReference", (arg) =>
      WorkspacePanels.started("session.copyReference",
        SessionOperations.copySessionReference(
          WorkspacePanels.commandTargetOf(controller, arg),
          arg?.remoteEndpointId ?? null)))
    // The project row's pair. They name a path outright, where the two above read one off a session,
    // and the session they carry is only what the directory grant is proved against.
    commands.register("project.openFolder", (arg) =>
      WorkspacePanels.openDirectoryAt(controller, arg.sessionId, arg.path,
        WorkspacePanels.projectFolderKeyOf(arg.path)))
    commands.register("project.copyFolderPath", (arg) =>
      WorkspacePanels.started("project.copyFolderPath",
        SessionOperations.copyPath(arg.path)))
    // The card needs only the session's id: it captures everything else off the snapshot itself.
    // The tree names the clicked session; the tab menu names nothing, and made its tab active
    // before executing, so there the active terminal IS the clicked one.
    commands.register("session.details", (arg) =>
    {
      const target = WorkspacePanels.commandTargetOf(controller, arg)
      if (target !== null) detailsCommands.open({ sessionId: target.sessionId })
    })
    commands.register("session.setColor", (arg) =>
      WorkspacePanels.started("session.setColor",
        SessionOperations.onSession(
          WorkspacePanels.commandTargetOf(controller, arg),
          (sessionId) => AppControl.sessionsDone("sessions.color", { session: AppControl.sessionOf(sessionId), color: arg.color }))))
    commands.register("session.toggleFavorite", (arg) =>
    {
      if (arg?.remoteEndpointId !== undefined) return
      const target = WorkspacePanels.commandTargetOf(controller, arg)
      if (target !== null) void session.favorites.toggle(target.sessionId)
    })
    commands.register("session.clearAutomationState", (arg) =>
      WorkspacePanels.started("session.clearAutomationState",
        SessionOperations.onSession(
          WorkspacePanels.commandTargetOf(controller, arg),
          (sessionId) => AppControl.sessionsDone("sessions.automation", { session: AppControl.sessionOf(sessionId), state: null }))))
    // The same launcher again, opened ON a session: the four below differ only in which agent they
    // fill in and whether they carry the conversation to fork.
    commands.register("session.newBeside", (arg) =>
      AppShellComposition.launchBeside(session.snapshot, controller, intents, launcherCommands, arg,
        { agentId: null, act: null }))
    commands.register("session.newInClaude", (arg) =>
      AppShellComposition.launchBeside(session.snapshot, controller, intents, launcherCommands, arg,
        { agentId: "claude", act: null }))
    commands.register("session.newInCodex", (arg) =>
      AppShellComposition.launchBeside(session.snapshot, controller, intents, launcherCommands, arg,
        { agentId: "codex", act: null }))
    commands.register("session.newInAntigravity", (arg) =>
      AppShellComposition.launchBeside(session.snapshot, controller, intents, launcherCommands, arg,
        { agentId: "antigravity", act: null }))
    commands.register("session.newReferenceBeside", (arg) =>
      AppShellComposition.launchBeside(session.snapshot, controller, intents, launcherCommands, arg,
        { agentId: null, act: "reference" }))
    commands.register("session.newReferenceInClaude", (arg) =>
      AppShellComposition.launchBeside(session.snapshot, controller, intents, launcherCommands, arg,
        { agentId: "claude", act: "reference" }))
    commands.register("session.newReferenceInCodex", (arg) =>
      AppShellComposition.launchBeside(session.snapshot, controller, intents, launcherCommands, arg,
        { agentId: "codex", act: "reference" }))
    commands.register("session.newReferenceInAntigravity", (arg) =>
      AppShellComposition.launchBeside(session.snapshot, controller, intents, launcherCommands, arg,
        { agentId: "antigravity", act: "reference" }))
    commands.register("session.newLinkedBeside", (arg) =>
      AppShellComposition.launchBeside(session.snapshot, controller, intents, launcherCommands, arg,
        { agentId: null, act: "link" }))
    commands.register("session.fork", (arg) =>
      AppShellComposition.launchBeside(session.snapshot, controller, intents, launcherCommands, arg,
        { agentId: null, act: "fork" }))
    commands.register("session.resume", (arg) =>
      WorkspacePanels.started("session.resume",
        SessionOperations.resumeSession(session.snapshot,
          WorkspacePanels.commandTargetOf(controller, arg), session.openTerminal)))
    commands.register("session.restart", (arg) =>
      WorkspacePanels.started("session.restart",
        SessionOperations.restartSession(session.snapshot,
          WorkspacePanels.commandTargetOf(controller, arg))))
    // Straight to the session's terminal in this window, not through the library: typing a slash
    // command is keystrokes, and the registry beside this one is where the panel offered its attach.
    commands.register("session.compact", (arg) =>
      SessionOperations.compactSession(session.compact,
        WorkspacePanels.commandTargetOf(controller, arg)))
    commands.register("session.showActions", (arg) =>
    {
      const target = WorkspacePanels.commandTargetOf(controller, arg)
      if (target !== null) WorkflowPortsOf.openWorkflow(target.sessionId)
    })
    commands.register("session.showTodos", (arg) =>
    {
      const target = WorkspacePanels.commandTargetOf(controller, arg)
      if (target !== null) void AppControl.call("projectTodos.open", { session: AppControl.sessionOf(target.sessionId) }).then((answer) =>
      {
        const detail = !answer.ok ? answer.error : !answer.value.ok ? answer.value.error.detail : null
        if (detail !== null) AppClientUiReport.error(`The project todo list could not open: ${detail}`)
      })
    })
    commands.register("session.showProcesses", (arg) =>
    {
      const target = WorkspacePanels.commandTargetOf(controller, arg)
      if (target !== null) ProcessesPorts.open(target.sessionId)
    })
    commands.register("session.showDraft", (arg) =>
    {
      const info = SessionOperations.sessionInfoOf(session.snapshot, WorkspacePanels.commandTargetOf(controller, arg))
      if (info !== null) void WorkspacePanels.showPromptDraft(controller, info.sessionId, info.tabTitle).then((refusal) =>
      {
        if (refusal !== null) AppClientUiReport.error(`The prompt draft could not open: ${refusal}`)
      })
    })
    // The row's own Finish, handed to the sessions tree that draws it.
    commands.register("session.finish", (arg) =>
    {
      const target = WorkspacePanels.commandTargetOf(controller, arg)
      if (target !== null && !session.finishRequests.request(target.sessionId))
        AppClientUiReport.error("Finish starts from the row of the session in the sessions tree, and no row for it is shown here; "
          + "clear the tree filter or use the main window")
    })
    commands.register("session.commitSvn", (arg) => WorkspacePanels.started("session.commitSvn",
      SessionOperations.commitSession(session.snapshot, WorkspacePanels.commandTargetOf(controller, arg), "svn")))
    commands.register("session.commitGit", (arg) => WorkspacePanels.started("session.commitGit",
      SessionOperations.commitSession(session.snapshot, WorkspacePanels.commandTargetOf(controller, arg), "git")))
    commands.register("tab.close", () =>
      WorkspacePanels.started("tab.close", WorkspacePanels.closeActive(controller, (sessionId) =>
        session.snapshot.current().snapshot?.sessions.find((one) => one.sessionId === sessionId)?.workflow?.open === true, session.unsavedEdits)))
    commands.register("tab.closeOthers", () => WorkspacePanels.closeOthers(controller))
    commands.register("tab.splitRight", () => controller.splitActivePanel("right"))
    commands.register("tab.splitDown", () => controller.splitActivePanel("below"))
    commands.register("tab.moveRight", () => controller.moveActivePanelInDirection("right"))
    commands.register("tab.moveLeft", () => controller.moveActivePanelInDirection("left"))
    commands.register("tab.moveUp", () => controller.moveActivePanelInDirection("above"))
    commands.register("tab.moveDown", () => controller.moveActivePanelInDirection("below"))
    commands.register("tab.moveToNewWindow", () =>
    {
      void controller.moveActivePanel({ kind: "newWindow" })
        .catch((error: unknown) => WorkspacePanels.reportTabsError(error))
    })
    commands.register("tab.resetLayout", () =>
      WorkspacePanels.started("tab.resetLayout", controller.resetLayout()))
    commands.register("view.maximizeToggle", () => controller.toggleMaximizeActiveGroup())
    commands.register("view.toggleTabSidebar", () => fileTools.toggle(controller.activePanelId()))
    commands.register("view.fileChanges", () => fileTools.openFileChanges(controller.activePanelId()))
    // With the caret in the split's todo list the key hides it, as Ctrl+D does for the draft.
    commands.register("view.projectTodos", () =>
    {
      if (ProjectTodosCaret.within(document.activeElement)) return WorkspacePanels.hideProjectTodos(controller)
      const refusal = WorkspacePanels.openProjectTodos(controller)
      if (refusal !== null) AppClientUiReport.error(refusal)
    })
    // With the caret in the draft the key hides it; the text stays in its buffer.
    commands.register("view.promptDraft", () =>
    {
      if (PromptDraftCaret.within(document.activeElement)) return WorkspacePanels.hidePromptDraft(controller)
      const refusal = WorkspacePanels.openPromptDraft(controller)
      if (refusal !== null) AppClientUiReport.error(refusal)
    })
    commands.register("view.fileBack", () => panelHistory.step(controller.activePanelId(), "back"))
    commands.register("view.fileForward", () => panelHistory.step(controller.activePanelId(), "forward"))
    commands.assertCovers(AppCommands.rendererFor(role))
    return commands
  }
}
