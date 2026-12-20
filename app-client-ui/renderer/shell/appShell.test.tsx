import { act, cleanup, fireEvent, render, waitFor, within } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { AppControl } from "../ipc/appControl"

import type { FileChangesWorkingTreeSnapshot } from "../../../lib-orchestrator/fileChangesManager/fileChangesManagerApi.types"
import type { FileViewerDocument } from "../../../lib-orchestrator/fileViewer/fileViewerApi.types"
import type { VersioningCommitDraftDto } from "../../shared/versioningCommit"
import type { RateMonitorSnapshot } from "../../../lib-orchestrator/rateMonitor/rateMonitorApi.types"
import type { SessionsSnapshot } from "../../../lib-orchestrator/sessionManager/sessionManagerApi.types"
import type {
  SessionModelInfo,
} from "../../../lib-orchestrator/sessionModelReader/sessionModelReaderApi.types"
import type {
  AppClientUiBridge,
  IpcResult,
  LoadSidebarsResult,
} from "../../shared/appClientUiIpc"
import { AppClientUiReport } from "../../shared/appClientUiReport"
import type { BareCommandId, CommandDescriptor } from "../../shared/commands"
import type { AttentionSnapshot } from "../../shared/attention"
import { SessionsGroupsState } from "../../shared/sessionsGroupsState"
import type { SessionsTabsView } from "../../shared/sessionsViewState"
import { SidebarsState, type SidebarsStateValue } from "../../shared/sidebarsState"
import type { TabControlAck, TabControlCommand } from "../../shared/tabControl"
import type { TabMoveTarget, TabTransferLease, TabTransferPayload } from "../../shared/tabTransfer"
import { TerminalTargetCodec } from "../../shared/terminalTarget"
import type { WindowAppearance, WindowInfo } from "../../shared/windowInfo"
import { CommandRegistry } from "../commands/commandRegistry"
import { ConfigurationLastTab } from "../overlays/configuration/configurationLastTab"
import type { FinalizeAsk } from "../overlays/finalize/finalizeModel"
import { SessionsFixtures } from "../sessions/fixtures/sessionsFixtures"
import { TabsController } from "../widgets/tabs/tabsController"
import { type ActiveTerminalReading, ActiveTerminalStore } from "./activeTerminalStore"
import { HolderShell, MainShell } from "./appShell"
import { LateBoundCommand } from "./lateBoundCommand"
import { TerminalInputRegistry } from "./terminalInputRegistry"
import { WindowInfoStore } from "./windowInfoStore"
import { WorkspacePanels } from "./workspacePanels"
import { ControlBridgeFixture } from "../ipc/fixtures/controlBridgeFixture"
import { AppShellSidebars } from "../widgets/sidebar/appShellSidebars"

const remarkableOverlayMock = vi.hoisted(() => ({
  outputPath: "Q:\\Jamat\\remarkable\\imports\\page 1.png",
  props: null as null | { onInsert: (path: string) => boolean; onClose: () => void },
}))

vi.mock("../overlays/remarkable/remarkableOverlay", () => ({
  RemarkableOverlay: (props: { onInsert: (path: string) => boolean; onClose: () => void }) =>
  {
    remarkableOverlayMock.props = props
    return (
      <div aria-label="Remarkable" className="jamat-remarkable" role="dialog">
        <button type="button" onClick={() => props.onInsert(remarkableOverlayMock.outputPath)}>
          Insert path
        </button>
        <button type="button" onClick={props.onClose}>Close</button>
      </div>
    )
  },
}))

/**
 * xterm measures the DOM and draws into a canvas jsdom does not have. What the shell is asked here is
 * which panel a session's tab is, so the surface inside it is stood in for.
 */
vi.mock("@xterm/xterm", () => ({
  Terminal: class
  {
    cols = 80
    rows = 24
    readonly parser = { registerOscHandler: (): void => {} }
    /** The width table the surface registers on every terminal it opens. */
    readonly unicode = { activeVersion: "6" }
    /** Only what the buffer scan reads before jsdom's zero-sized screen rect ends it. */
    readonly buffer = { active: { getLine: () => undefined, viewportY: 0, length: 0 } }
    /** Read per wheel event by the repeat the attachment installs. */
    attachCustomKeyEventHandler(): void {}
    attachCustomWheelEventHandler(): void {}
    onData(): void {}
    onSelectionChange(): void {}
    getSelection(): string { return "" }
    clearSelection(): void {}
    loadAddon(): void {}
    open(): void {}
    reset(): void {}
    resize(): void {}
    write(): void {}
    focus(): void {}
    dispose(): void {}
  },
}))

vi.mock("@xterm/addon-fit", () => ({ FitAddon: class { fit(): void {} } }))

/** Only what the shell reaches for, so a channel it stops calling shows up as an unused stub. */
/** The session and project answers of the stub, by the names the shell's operations reach them. */
type ShellStubCalls = Record<string, (...args: any[]) => Promise<IpcResult<any>>>

class AppClientStub
{
  /** One provider answering and one that never will: both halves of the bar's widget at once. */
  private static readonly rateSnapshotConst: RateMonitorSnapshot = {
    revision: 1,
    providers: {
      claude: {
        kind: "ok",
        fetchedAt: Date.now(),
        windows: [
          { durationMinutes: 300, usedPercent: 42, resetsAt: null },
          { durationMinutes: 10_080, usedPercent: 12, resetsAt: null },
        ],
      },
      codex: { kind: "unconfigured", reason: "codex is not installed" },
    },
  }

  /** One agent session with a transcript to read, so the model widget has something to draw. */
  private static readonly sessionModelConst: Readonly<Record<string, SessionModelInfo>> = {
    "s-working": {
      model: "claude-sonnet-4-5-20260101",
      modelLabel: "Sonnet 4.5",
      effortLevel: "high",
      contextTokens: 90_000,
      contextWindow: 1_000_000,
    },
  }

  readonly sessionModelReads: string[] = []
  readonly savedLayouts: string[] = []
  readonly savedSidebars: SidebarsStateValue[] = []
  /** `{ ok: true, value: false }`: the channel worked and the store refused the write. */
  sidebarSavesRefused = false
  readonly savedSessionsViews: SessionsTabsView[] = []
  readonly readinessOrder: string[] = []
  readonly transferCalls: string[] = []
  readonly movedPanels: { panel: TabTransferPayload; target: TabMoveTarget }[] = []
  readonly tabControlAcks: TabControlAck[] = []
  /** What one detected directory answers with, so the composer's own derivations are the only unknown. */
  static readonly detectedDirectoryConst = {
    requestId: "request-1",
    detectionId: "detection-1",
    path: "D:/reports/nightly-logs",
    name: "nightly-logs",
    directoryKey: "proved-directory-key",
  }

  readonly rootDirectorySessions: string[] = []
  readonly directoryAtReads: { sessionId: string; path: string }[] = []
  readonly openedDirectories: { requestId: string; detectionId: string }[] = []
  readonly claimedPanels: { panelId: string; title: string }[] = []
  layoutClears = 0
  transferLease: TabTransferLease | null = null
  sessionSnapshotReads = 0
  sessionSnapshotSubscriptions = 0
  rateSnapshotReads = 0
  sidebarLoads = 0
  layoutFailed = false
  windowInfo: WindowInfo = {
    windowId: "main",
    role: "main",
    name: null,
    color: null,
  }
  private menuCommand: ((commandId: BareCommandId) => void) | null = null
  /** A set, not one slot: the bridge pushes to every listener, and a document each brings one. */
  private readonly sessionsChanged = new Set<() => void>()
  private readonly attentionChanged = new Set<() => void>()
  // An input stamped in the future reads as "idle 0s" for the whole test, so the bar text stays fixed.
  attentionSnapshot: AttentionSnapshot = { revision: 0, items: [], timing: { lastInputAt: 8.64e15, switchAt: null, reason: "nothing-waiting" } }
  private tabsActivatePanel: ((panelId: string) => void) | null = null
  private tabsClosePanel: ((panelId: string) => void) | null = null
  private tabsSessionRestarted: ((sessionId: string) => void) | null = null
  private tabsVisibleSessions: ((sessionIds: readonly string[]) => void) | null = null
  private tabsTransferIn: ((token: string) => void) | null = null
  private tabsTransferOut: ((panelId: string) => void) | null = null
  private tabsControlCommand: ((command: TabControlCommand) => void) | null = null
  private windowChanged: (() => void) | null = null
  private readonly panelBySession = new Map<string, string>()
  /** What the tab menu's handlers asked for, and the answer this stub gives the one question. */
  readonly restarted: string[] = []
  readonly reopened: string[] = []
  /** Every UPDATE the window asked for, with the live sessions it confirmed. */
  readonly updates: { sessionId: string; confirmLive: readonly string[] | null }[] = []
  /** Every session a tab was told to attach to again, in the order it was told. */
  readonly restartsPublished: string[] = []
  readonly forked: { sessionId: string; name?: string }[] = []
  readonly copied: string[] = []
  readonly referenced: string[] = []
  readonly remoteReferenced: string[] = []
  readonly asked: { message: string; detail: string }[] = []
  confirmAnswer = true

    private readonly sidebars: { sidebars: SidebarsStateValue | null; failed: boolean }
  private readonly transportFails: boolean
  private readonly sessionsSnapshot: SessionsSnapshot
constructor(
    sidebars: { sidebars: SidebarsStateValue | null; failed: boolean },
    transportFails = false,
    sessionsSnapshot: SessionsSnapshot = SessionsFixtures.mixed(),
  )
  {
    this.sidebars = sidebars
    this.transportFails = transportFails
    this.sessionsSnapshot = sessionsSnapshot
  }

  install(): void
  {
    // `satisfies`, like the preload: a channel added to the bridge without a stub here is a
    // compile error, instead of every mount throwing into an unhandled rejection at run time.
    const bridge = {
      perf: { batch: () => Promise.resolve({ ok: true as const, value: undefined }) },
      appInfo: () => Promise.resolve({
        ok: true as const,
        value: {
          appVersion: "0.0.0",
          platform: "win32",
          configDir: "C:/config",
          configIdentity: "identity",
          runtimeChannel: "development" as const,
        },
      }),
      rendererReady: () =>
      {
        this.readinessOrder.push("rendererReady")
        return Promise.resolve({ ok: true as const, value: undefined })
      },
      windows: {
        info: () => Promise.resolve({
          ok: true as const,
          value: this.windowInfo,
        }),
        saveAppearance: (appearance) =>
        {
          this.windowInfo = { ...this.windowInfo, ...appearance }
          this.windowChanged?.()
          return Promise.resolve({ ok: true as const, value: this.windowInfo })
        },
      },
      state: {
        loadLayout: () =>
        {
          this.readinessOrder.push("loadLayout")
          return Promise.resolve({
            ok: true as const,
            value: { layout: null, failed: this.layoutFailed },
          })
        },
        saveLayout: (layout: string) =>
        {
          this.savedLayouts.push(layout)
          return Promise.resolve({ ok: true as const, value: true })
        },
        clearLayout: () =>
        {
          this.readinessOrder.push("clearLayout")
          this.layoutClears += 1
          return Promise.resolve({ ok: true as const, value: true })
        },
        loadSidebars: () => this.loadAnswer(),
        saveSidebars: (state: SidebarsStateValue) =>
        {
          this.savedSidebars.push(state)
          return Promise.resolve({ ok: true as const, value: !this.sidebarSavesRefused })
        },
        loadSessionsView: () =>
          Promise.resolve({ ok: true as const, value: { sessionsView: null } }),
        loadSessionFilters: () => Promise.resolve({ ok: true as const, value: [] }),
        loadSessionPins: () => Promise.resolve({ ok: true as const, value: [] }),
        saveSessionPins: () => Promise.resolve({ ok: true as const, value: true }),
        loadSessionGroups: () => Promise.resolve({ ok: true as const, value: [] }),
        assignSessionGroup: () => Promise.resolve({ ok: true as const, value: true }),
        loadShownWhenRemote: () => Promise.resolve({ ok: true as const, value: [] }),
        setShownWhenRemote: () => Promise.resolve({ ok: true as const, value: true }),
        loadSessionFavorites: () => Promise.resolve({ ok: true as const, value: [] }),
        setSessionFavorite: () => Promise.resolve({ ok: true as const, value: true }),
        loadCollapsedSessionGroups: () => Promise.resolve({ ok: true as const, value: [] }),
        saveCollapsedSessionGroups: () => Promise.resolve({ ok: true as const, value: true }),
        loadSplitPins: () => Promise.resolve({ ok: true as const, value: [] }),
        saveSplitPins: () => Promise.resolve({ ok: true as const, value: true }),
        saveSessionFilters: () => Promise.resolve({ ok: true as const, value: true }),
        saveSessionsView: (view: SessionsTabsView) =>
        {
          this.savedSessionsViews.push(view)
          return Promise.resolve({ ok: true as const, value: true })
        },
        loadNewSessionAgent: () =>
          Promise.resolve({ ok: true as const, value: "claude" as const }),
        saveNewSessionAgent: () => Promise.resolve({ ok: true as const, value: true }),
      },
      dialog: {
        pickDirectory: () =>
        {
          throw new Error("No test of the shell picks a directory")
        },
        confirm: (message: string, detail: string) =>
        {
          this.asked.push({ message, detail })
          return Promise.resolve({ ok: true as const, value: this.confirmAnswer })
        },
      },
      control: this.control(),
      tabs: {
        openSharedItem: vi.fn(),
        sessionItems: () => Promise.resolve({ ok: true as const, value: { epoch: "catalog", revision: 0, after: 0, next: null, items: [] } }),
        claimPanel: (panel) =>
        {
          this.claimedPanels.push({ panelId: panel.panelId, title: panel.title })
          if (panel.sessionId !== null)
            this.panelBySession.set(panel.sessionId, panel.panelId)
          return Promise.resolve({
            ok: true as const,
            value: { kind: "granted" as const },
          })
        },
        reconcilePanels: (panels) =>
        {
          this.readinessOrder.push("reconcilePanels")
          return Promise.resolve({
            ok: true as const,
            value: {
              acceptedPanelIds: panels.map((panel) => panel.panelId),
              rejectedPanelIds: [],
            },
          })
        },
        releasePanel: () => Promise.resolve({ ok: true as const, value: undefined }),
        setActivePanel: () =>
        {
          this.readinessOrder.push("setActivePanel")
          return Promise.resolve({ ok: true as const, value: undefined })
        },
        openSessionIds: () => Promise.resolve({ ok: true as const, value: [] }),
        closeTerminalPanel: (targetKey) =>
        {
          const panelId = this.panelBySession.get(targetKey)
          if (panelId)
            this.tabsClosePanel?.(panelId)
          return Promise.resolve({ ok: true as const, value: undefined })
        },
        publishTerminalRestarted: (targetKey) =>
        {
          this.restartsPublished.push(targetKey)
          this.tabsSessionRestarted?.(targetKey)
          return Promise.resolve({ ok: true as const, value: undefined })
        },
        dragStarted: () => Promise.resolve({ ok: true as const, value: undefined }),
        transferPrepare: (token) =>
        {
          this.transferCalls.push(`prepare:${token}`)
          return Promise.resolve({ ok: true as const, value: this.transferLease })
        },
        transferCommit: (token) =>
        {
          this.transferCalls.push(`commit:${token}`)
          return Promise.resolve({ ok: true as const, value: undefined })
        },
        transferAbort: (token) =>
        {
          this.transferCalls.push(`abort:${token}`)
          return Promise.resolve({ ok: true as const, value: undefined })
        },
        movePanel: (panel, target) =>
        {
          this.movedPanels.push({ panel, target })
          return Promise.resolve({ ok: true as const, value: undefined })
        },
        openSessionTask: vi.fn(),
        projectReview: vi.fn(), projectedReviewChanged: vi.fn(),
        openSessionActions: () => Promise.resolve({ ok: true as const, value: undefined }),
        controlAck: (ack) =>
        {
          this.tabControlAcks.push(ack)
          return Promise.resolve({ ok: true as const, value: undefined })
        },
      },
      // The workspace shell reaches none of it: the bridge is one superset for both documents.
      debug: {
        sectionActive: () => Promise.resolve({ ok: true as const, value: undefined }),
        blockLoop: () => Promise.resolve({ ok: false as const, error: "debug.blockLoop requires --smoke" }),
      },
      versioning: {
        revertCommitFile: () => { return Promise.reject(new Error("unused")) },
        openTortoise: () => { return Promise.reject(new Error("unused")) },
        externalDiff: () => { return Promise.reject(new Error("unused")) },
        openDraft: () => { return Promise.reject(new Error("unused")) },
        openCommitTab: () => { return Promise.reject(new Error("unused")) },
        commitFiles: () => { return Promise.reject(new Error("unused")) },
        readCommit: () => { return Promise.reject(new Error("unused")) },
        decideCommit: () => { return Promise.reject(new Error("unused")) },
        editCommit: () => { return Promise.reject(new Error("unused")) },
        cancelCommit: () => { return Promise.reject(new Error("unused")) },
        setCommitMessage: () => { return Promise.reject(new Error("unused")) },
        runCommit: () => { return Promise.reject(new Error("unused")) },
        closeCommit: () => Promise.resolve({ ok: true, value: undefined }),
        openCommitSessions: () => Promise.resolve({ ok: true, value: { revision: 0, sessionIds: [] } }),
      },
      sessions: {
        uncommitted: () => Promise.resolve({ ok: true, value: { revision: 0, sessions: {} } }),
      },
      fileChanges: {
        list: () =>
        {
          throw new Error("No test of the shell lists file changes")
        },
        workingTree: () =>
        {
          throw new Error("No test of the shell lists working tree changes")
        },
        scopedWorkingTree: () =>
        {
          throw new Error("No test of the shell lists scoped working tree changes")
        },
        history: () =>
        {
          throw new Error("No test of the shell reads file changes history")
        },
        diff: () =>
        {
          throw new Error("No test of the shell reads a file diff")
        },
        openFile: () =>
        {
          throw new Error("No test of the shell opens a changed file")
        },
      },
      fileViewer: {
        openWorkspace: () => { throw new Error("No test of the shell opens a workspace file") },
        restore: () => { throw new Error("No test of the shell restores a file") },
        text: () => { throw new Error("No test of the shell reads file text") },
        version: () => { throw new Error("No test of the shell polls a file version") },
        toggleTask: () => { throw new Error("No test of the shell toggles a task") },
        save: () => { throw new Error("No test of the shell saves a file") },
        chunk: () => { throw new Error("No test of the shell reads file bytes") },
        rootDirectory: (sessionId) =>
        {
          return Promise.resolve({
            ok: true as const,
            value: {
              ok: true as const,
              value: {
                directoryId: `workspace-directory-${sessionId}`,
                rootPath: "C:/work",
                path: "C:/work",
                relativePath: "",
                canGoParent: false,
                entries: [],
                truncated: false,
              },
            },
          })
        },
        projectDirectory: (sessionId) =>
        {
          this.rootDirectorySessions.push(sessionId)
          return Promise.resolve({
            ok: true as const,
            value: {
              ok: true as const,
              value: {
                directoryId: `directory-${sessionId}`,
                rootPath: "C:/",
                path: "C:/work",
                relativePath: "work",
                canGoParent: true,
                entries: [],
                truncated: false,
              },
            },
          })
        },
        directoryAt: (sessionId, path) =>
        {
          this.directoryAtReads.push({ sessionId, path })
          return Promise.resolve({
            ok: true as const,
            value: {
              ok: true as const,
              value: {
                directoryId: `detected-directory-${sessionId}`,
                rootPath: "D:/",
                path,
                relativePath: "logs",
                canGoParent: true,
                entries: [],
                truncated: false,
              },
            },
          })
        },
        documentDirectory: () => { throw new Error("No test of the shell opens a file directory") },
        directoryEntry: () => { throw new Error("No test of the shell enters a directory") },
        parentDirectory: () => { throw new Error("No test of the shell leaves a directory") },
        openEntry: () => { throw new Error("No test of the shell opens a directory file") },
        mediaResource: () => { throw new Error("No test of the shell opens media") },
        relativeResource: () => { throw new Error("No test of the shell opens Markdown media") },
        relativeText: () => { throw new Error("No test of the shell opens a diagram file") },
        copyPath: () => { throw new Error("No test of the shell copies a file path") },
        exportDocument: () => { throw new Error("No test of the shell exports a document") },
        startImageDrag: () => { throw new Error("No test of the shell drags an image") },
        startResourceDrag: () => { throw new Error("No test of the shell drags a document image") },
        openExternal: () => { throw new Error("No test of the shell opens an external URL") },
        registerHtmlPreview: () => { throw new Error("No test of the shell registers an HTML preview") },
        releaseHtmlPreview: () => { throw new Error("No test of the shell releases an HTML preview") },
        reportUnsavedState: () => Promise.resolve({ ok: true as const, value: undefined }),
        answerUnsavedQuery: () => Promise.resolve({ ok: true as const, value: undefined }),
        release: () => { throw new Error("No test of the shell releases a file") },
      },
      contextCompaction: {
        claimAutomatic: () => Promise.resolve({ ok: true as const, value: true }),
        cooldown: () => Promise.resolve({ ok: true, value: null }),
        noteManual: () => Promise.resolve({ ok: true as const, value: undefined }),
        deliver: () => Promise.resolve({ ok: true as const, value: { kind: "delivered" as const, proof: "working" as const } }),
      },
      remote: {
        requestSidebar: vi.fn(), readSidebarPage: vi.fn(),
        requestReviews: vi.fn(), readReviewPage: vi.fn(),
        requestTasks: vi.fn(), readTaskPage: vi.fn(),
        startImageDrag: vi.fn(),
      exportFile: () => { throw new Error("Unexpected remote export") },
        mediaResource: () => { throw new Error("Unexpected remote media") },
        requestChanges: vi.fn(),
      readChangesPage: vi.fn(),
      openSharedItem: vi.fn(),
    requestItems: vi.fn(),
    readItemsPage: vi.fn(),
    requestFiles: () => { throw new Error("Unexpected remote file read") },
        readFilePage: () => { throw new Error("Unexpected remote file page") },
        readView: () => { throw new Error("unused") },
        openView: () => { throw new Error("unused") },
        closeView: () => { throw new Error("unused") },
        pressAction: () => { throw new Error("unused") },
        snapshot: () => Promise.resolve({
          ok: true as const,
          value: { revision: 0, outbound: [], inbound: [] },
        }),
        connect: () => Promise.resolve({ ok: true as const, value: { ok: true as const, value: undefined } }),
        selectSession: () => Promise.resolve({ ok: true as const, value: { ok: true as const, value: undefined } }),
        disconnect: () => Promise.resolve({ ok: true as const, value: undefined }),
        release: () => Promise.resolve({ ok: true as const, value: undefined }),
        describeAgents: () => { throw new Error("No test of the shell describes remote agents") },
        listAccounts: () => Promise.resolve({ ok: true as const, value: { protocol: "appjamat-v3-control.v1" as const,
          requestId: "accounts", operation: "accounts.list" as const, operationId: null, ok: true as const, value: [] } }),
        listProjects: () => { throw new Error("No test of the shell lists remote projects") },
        createSession: () => { throw new Error("No test of the shell creates a remote session") },
        sessionCommand: () => { throw new Error("No test of the shell sends a remote session command") },
        listAgentTasks: () => { throw new Error("No test of the shell lists remote agent tasks") },
        readAgentTask: () => { throw new Error("No test of the shell reads a remote agent task") },
        answerAgentTask: () => { throw new Error("No test of the shell answers a remote agent task") },
        permitAgentTask: () => { throw new Error("No test of the shell answers a remote agent task permission") },
        cancelAgentTask: () => { throw new Error("No test of the shell cancels a remote agent task") },
        openAgentTaskInTerminal: () => { throw new Error("No test of the shell opens a remote agent task in a terminal") },
        reopenSession: () => { throw new Error("No test of the shell reopens a remote session") },
        finalizeSession: () => { throw new Error("No test of the shell finalizes a remote session") },
        sessionReference: (endpointId: string, sessionId: string) =>
        {
          this.remoteReferenced.push(`${endpointId}:${sessionId}`)
          return Promise.resolve({
            ok: true as const,
            value: { ok: true as const, value: { text: `AppJamatV3 session remote ${sessionId}` } },
          })
        },
        terminalAttach: () => { throw new Error("No test of the shell attaches a remote terminal") },
        terminalInput: () => { throw new Error("No test of the shell writes to a remote terminal") },
        terminalResize: () => { throw new Error("No test of the shell resizes a remote terminal") },
        terminalActive: () => { throw new Error("No test of the shell activates a remote terminal") },
        terminalDetach: () => { throw new Error("No test of the shell detaches a remote terminal") },
        terminalClipboardPaste: () => { throw new Error("No test of the shell pastes into a remote terminal") },
      },
      remoteSettings: {
        get: () => { throw new Error("No test of the shell reads the remote settings") },
        saveListener: () => { throw new Error("No test of the shell saves the remote listener") },
        connectPairing: () => { throw new Error("No test of the shell connects a computer") },
        setProfileEndpoint: () =>
        {
          throw new Error("No test of the shell moves a remote endpoint")
        },
        retryProfile: () => { throw new Error("No test of the shell retries a remote dial") },
        forgetProfile: () => { throw new Error("No test of the shell forgets a paired computer") },
        revokeInbound: () => { throw new Error("No test of the shell revokes inbound access") },
      },
      autolauncher: {
        inspect: () => { throw new Error("No test of the shell inspects an Autolauncher target") },
        get: () => { throw new Error("No test of the shell reads Autolauncher settings") },
        enable: () => { throw new Error("No test of the shell enables Autolauncher") },
        disable: () => { throw new Error("No test of the shell disables Autolauncher") },
      },
      onAutolauncherChanged: () => () => undefined,
      onMenuCommand: (callback: (commandId: BareCommandId) => void) =>
      {
        this.menuCommand = callback
        return () => { this.menuCommand = null }
      },
      onAppError: () => () => undefined,
      onWindowChanged: (callback: () => void) =>
      {
        this.windowChanged = callback
        return () => { this.windowChanged = null }
      },
      onSessionsChanged: (callback: () => void) =>
      {
        this.sessionSnapshotSubscriptions += 1
        this.sessionsChanged.add(callback)
        return () =>
        {
          if (this.sessionsChanged.delete(callback))
            this.sessionSnapshotSubscriptions -= 1
        }
      },
      onSessionGroupsChanged: () => () => undefined,
      onSessionFavoritesChanged: () => () => undefined,
      onRemoteChanged: () => () => undefined,
      onTabsActivatePanel: (callback: (panelId: string) => void) =>
      {
        this.tabsActivatePanel = callback
        return () => { this.tabsActivatePanel = null }
      },
      onTabsClosePanel: (callback: (panelId: string) => void) =>
      {
        this.tabsClosePanel = callback
        return () => { this.tabsClosePanel = null }
      },
      onFileViewerUnsavedQuery: () => () => undefined,
      onTabsHandOffPanel: () => () => undefined,
      onTabsTerminalRestarted: (callback: (targetKey: string) => void) =>
      {
        this.tabsSessionRestarted = callback
        return () => { this.tabsSessionRestarted = null }
      },
      onTabsVisibleTerminalTargets: (callback: (targetKeys: readonly string[]) => void) =>
      {
        this.tabsVisibleSessions = callback
        return () => { this.tabsVisibleSessions = null }
      },
      // Subscribed at mount and driven by nothing here: what the shell does with the value is one
      // hand-off to the marks store, and that store's own test is where it is asserted.
      onTabsOpenTerminalTargets: () => () => undefined,
      onTabsTransferIn: (callback: (token: string) => void) =>
      {
        this.tabsTransferIn = callback
        return () => { this.tabsTransferIn = null }
      },
      onTabsTransferOut: (callback: (panelId: string) => void) =>
      {
        this.tabsTransferOut = callback
        return () => { this.tabsTransferOut = null }
      },
      onTabsControlCommand: (callback) =>
      {
        this.tabsControlCommand = callback
        return () => { this.tabsControlCommand = null }
      },
      onDirectoryNotesChanged: () => () => undefined,
      onProjectTodosChanged: () => () => undefined,
      onAgentTasksChanged: () => () => undefined,
      onUiSettingsChanged: () => () => undefined,
      onCommitChanged: () => () => undefined,
      onSessionsUncommittedChanged: () => () => undefined,
      onCommitOpenSessionsChanged: () => () => undefined,
      onAgentSettingsChanged: () => () => undefined,
      onRateChanged: () => () => undefined,
      onUsageChanged: () => () => undefined,
      onUsageProgress: () => () => undefined,
      onUsageCallersChanged: () => () => undefined,
      onSnapinsChanged: () => () => undefined,
      onHostPingResult: () => () => undefined,
      // Answered rather than refused: opening a session's tab is how the shell's two panel-id
      // derivations are compared. What the surface then draws is the panel's own business.
      terminal: {
        attach: () => Promise.resolve({ ok: true as const, value: { ok: true as const } }),
        input: () => Promise.resolve({ ok: true as const, value: undefined }),
        resize: () => Promise.resolve({ ok: true as const, value: undefined }),
        active: () => Promise.resolve({ ok: true as const, value: undefined }),
        detach: () => Promise.resolve({ ok: true as const, value: undefined }),
        clipboardPaste: () => Promise.resolve({ ok: true as const, value: { kind: "empty" as const } }),
        clipboardWrite: () => Promise.resolve({ ok: true as const, value: true }),
      },
      terminalMenu: {
        detect: () => Promise.resolve({
          ok: true as const,
          value: {
            requestId: AppClientStub.detectedDirectoryConst.requestId,
            detections: [{
              kind: "directory" as const,
              detectionId: AppClientStub.detectedDirectoryConst.detectionId,
              path: AppClientStub.detectedDirectoryConst.path,
              name: AppClientStub.detectedDirectoryConst.name,
              via: "direct" as const,
              children: [],
              childrenTruncated: false,
            }],
          },
        }),
        openFile: () => { throw new Error("No test of the shell opens a detected file") },
        openExternal: () => { throw new Error("No test of the shell opens a detection outside") },
        openDirectory: (requestId: string, detectionId: string) =>
        {
          this.openedDirectories.push({ requestId, detectionId })
          return Promise.resolve({
            ok: true as const,
            value: {
              ok: true as const,
              value: {
                sessionId: "s-working",
                path: AppClientStub.detectedDirectoryConst.path,
                directoryKey: AppClientStub.detectedDirectoryConst.directoryKey,
              },
            },
          })
        },
        openVsCode: () => { throw new Error("No test of the shell opens VS Code") },
        openProjectVsCode: () => { throw new Error("No test of the shell opens a project in VS Code") },
        openProjectFolder: () => { throw new Error("No test of the shell opens a project folder") },
        openConflictFile: () => { throw new Error("No test of the shell opens a conflicted file") },
        openMergeBrief: () => { throw new Error("No test of the shell opens a merger brief") },
      },
      remarkable: AppClientStub.remarkable(),
      clipboard: {
        writeText: (text: string) =>
        {
          this.copied.push(text)
          return Promise.resolve({ ok: true as const, value: undefined })
        },
        writeRich: (text: string) =>
        {
          this.copied.push(text)
          return Promise.resolve({ ok: true as const, value: true })
        },
        writeImage: () => { throw new Error("No test of the shell copies an image") },
      },
      onTerminalFrame: () => () => undefined,
      onRemoteTerminalFrame: () => () => undefined,
      autoUpdate: {
        status: () => Promise.resolve({
          running: "0.0.0",
          mode: "off" as const,
          releasePage: false,
          state: { kind: "off" as const, reason: "Development run" },
        }),
        check: () => Promise.resolve(),
        install: () => Promise.resolve(),
        openReleasePage: () => Promise.resolve(),
        onChanged: () => () => undefined,
      },
        agentCliUpdates: {
          get: () => Promise.resolve({ ok: true as const, value: { revision: 0, agents: [] } }),
          check: () => Promise.resolve({ ok: true as const, value: undefined }),
          install: () => Promise.resolve({ ok: true as const, value: undefined }),
        },
        onAgentCliUpdatesChanged: () => () => undefined,
        attention: {
          get: () => Promise.resolve({ ok: true as const, value: this.attentionSnapshot }),
          next: () => Promise.resolve({ ok: true as const, value: undefined }),
          submitted: () => Promise.resolve({ ok: true as const, value: undefined }),
        },
        onAttentionChanged: (listener: () => void) =>
        {
          this.attentionChanged.add(listener)
          return () => { this.attentionChanged.delete(listener) }
        },
        onTimedSessionsChanged: () => () => undefined,
    } satisfies Window["appClient"]
    ;(window as unknown as { appClient: Window["appClient"] }).appClient = bridge
  }

  /** `ok: false` is the transport failing, which must latch the same way a damaged file does. */
  private loadAnswer(): Promise<IpcResult<LoadSidebarsResult>>
  {
    this.sidebarLoads += 1
    if (this.transportFails)
      return Promise.resolve({ ok: false as const, error: "main process is gone" })
    return Promise.resolve({ ok: true as const, value: this.sidebars })
  }

  run(commandId: BareCommandId): void
  {
    if (!this.menuCommand)
      throw new Error("The shell subscribed to no menu command")
    act(() => this.menuCommand?.(commandId))
  }

  pushSessionsChanged(): void
  {
    act(() =>
    {
      for (const listener of [...this.sessionsChanged]) listener()
    })
  }

  pushAttentionChanged(snapshot: AttentionSnapshot): void
  {
    this.attentionSnapshot = snapshot
    act(() =>
    {
      for (const listener of [...this.attentionChanged]) listener()
    })
  }

  activatePanel(panelId: string): void
  {
    act(() => this.tabsActivatePanel?.(panelId))
  }

  closePanel(panelId: string): void
  {
    act(() => this.tabsClosePanel?.(panelId))
  }

  restartSession(sessionId: string): void
  {
    act(() => this.tabsSessionRestarted?.(sessionId))
  }

  setVisibleSessions(sessionIds: readonly string[]): void
  {
    act(() => this.tabsVisibleSessions?.(sessionIds))
  }

  transferIn(token: string): void
  {
    act(() => this.tabsTransferIn?.(token))
  }

  transferOut(panelId: string): void
  {
    act(() => this.tabsTransferOut?.(panelId))
  }

  controlTabs(command: TabControlCommand): void
  {
    act(() => this.tabsControlCommand?.(command))
  }

  pushWindowAppearance(appearance: WindowAppearance): void
  {
    this.windowInfo = { ...this.windowInfo, ...appearance }
    act(() => this.windowChanged?.())
  }

  private static remarkable(): AppClientUiBridge["remarkable"]
  {
    const success = () => Promise.resolve({
      ok: true as const,
      value: { ok: true as const, value: undefined },
    })
    const unavailable = () => Promise.resolve({
      ok: true as const,
      value: {
        ok: false as const,
        code: "invalid-operation" as const,
        detail: "No reMarkable operation is active in this shell test",
        retryable: false,
      },
    })
    return {
      getSettings: () => Promise.resolve({
        ok: true,
        value: { value: { timeoutMilliseconds: 180_000 }, passwordConfigured: false },
      }),
      saveSettings: success,
      saveImport: success,
      getStorage: () => Promise.resolve({
        ok: true as const,
        value: { scope: "global" as const, projectDirectory: ".remarkable" },
      }),
      saveStorage: success,
      setPassword: success,
      clearPassword: success,
      detectFingerprint: unavailable,
      testConnection: success,
      dependenciesStatus: () => Promise.resolve({
        ok: true,
        value: { kind: "missing", detail: "No reMarkable sidecar is installed in this shell test" },
      }),
      installDependencies: unavailable,
      startOperation: unavailable,
      pages: unavailable,
      render: unavailable,
      preview: unavailable,
      release: () => Promise.resolve({ ok: true, value: undefined }),
    }
  }

  /**
   * The launcher reads three of these the moment it opens and the settings tab reads the catalog as
   * soon as it is drawn; the rest still throw, so the day the shell reaches one the test says which
   * rather than handing back an answer nothing produced.
   */
  private static projects(): ShellStubCalls
  {
    const refuse = (name: string) => () =>
    {
      throw new Error(`The shell called projects.${name}, which nothing in the renderer uses yet`)
    }
    return {
      getConfig: () => Promise.resolve({
        ok: true as const,
        value: { ok: true as const, value: [] },
      }),
      saveConfig: refuse("saveConfig"),
      categories: () => Promise.resolve({ ok: true as const, value: [] }),
      list: () => Promise.resolve({
        ok: true as const,
        value: {
          ok: true as const,
          value: {
            entries: [],
            projects: [],
            virtualFolders: [],
            truncated: false,
            available: true,
          },
        },
      }),
      sessions: () => Promise.resolve({
        ok: true as const,
        value: { ok: true as const, value: { claude: [], codex: [], merged: [] } },
      }),
      create: refuse("create"),
      rename: refuse("rename"),
      movePrefix: refuse("movePrefix"),
      archive: refuse("archive"),
      deletePreview: refuse("deletePreview"),
      deleteProject: refuse("deleteProject"),
    }
  }

  /**
   * The tree and the status item read the snapshot the moment they mount, and the create screen
   * reads the number it would propose as soon as a project row opens it. The stop is answered
   * because it is what the shell closes a session's tab from; the rest still names itself when it
   * is reached.
   */
  /** What the shell's session operations answer; a test spies on one through `sessionCalls`. */
  readonly sessionCalls: ShellStubCalls = this.sessions()

  /**
   * The control channel, each operation handed to the session or project stub below in the shape
   * the window reads it.
   */
  private control(): AppClientUiBridge["control"]
  {
    const sessions = this.sessionCalls
    const projects = AppClientStub.projects()
    type Body = Record<string, any>
    const session = (body: Body): string => (body.session as { sessionId: string }).sessionId
    return ControlBridgeFixture.routes({
      "sessions.list": { value: () => sessions.snapshot() },
      "agentTasks.list": { value: async () => ({ ok: true, value: { tasks: [] } }) },
      "sessions.create": { library: (body: Body) => sessions.create(body.spec) },
      "sessions.historyReferences": { library: (body: Body) => sessions.historyReferences(body.directory) },
      "sessions.openHistory": { library: (body: Body) => sessions.openHistory(body.spec) },
      "sessions.reopen": { library: (body: Body) => sessions.reopen(session(body)) },
      "sessions.finalize": { library: (body: Body) => sessions.finalize(session(body)) },
      // The library's answer for a session without changes of its own: it stops, as finalize does.
      "sessions.finishMain": { library: async (body: Body) =>
      {
        const stopped = await sessions.finalize(session(body))
        return stopped.ok && (stopped.value as { ok: boolean }).ok
          ? { ok: true, value: { ok: true, value: { sessionId: session(body), outcome: "stopped" } } } : stopped
      } },
      "sessions.remove": { library: (body: Body) => sessions.remove(session(body)) },
      "sessions.fork": {
        library: (body: Body) => sessions.fork(session(body), body.name === undefined ? undefined : { name: body.name as string }),
      },
      "sessions.restart": { library: (body: Body) => sessions.restart(session(body)) },
      "sessions.color": { library: (body: Body) => sessions.setColor(session(body), body.color) },
      "sessions.setDetails": { library: (body: Body) => sessions.setDetails(session(body), body.update) },
      "sessions.discardWorktree": { library: (body: Body) => sessions.discardWorktree(session(body)) },
      "sessions.retrySetup": { library: (body: Body) => sessions.retrySetup(session(body), body.acknowledgeSetup) },
      "sessions.adoptOrphan": { library: (body: Body) => sessions.adoptOrphan(body.runtimeSessionId) },
      "sessions.updateMain": { library: (body: Body) => sessions.updateMain(session(body), body.confirmLive) },
      "sessions.nextNumber": { library: (body: Body) => sessions.nextNumber(body.projectPath) },
      "sessions.allocateNumber": { library: (body: Body) => sessions.allocateNumber(body.projectPath) },
      "sessions.reference": { library: (body: Body) => sessions.reference(session(body)) },
      "host.start": { library: () => sessions.startHost() },
      "host.stop": { library: (body: Body) => sessions.stopHost(body.expectedHostInstanceId) },
      "host.restart": { library: (body: Body) => sessions.restartHost(body.expectedHostInstanceId) },
      "projects.config": { library: () => projects.getConfig() },
      "projects.saveConfig": { library: (body: Body) => projects.saveConfig(body.categories) },
      "projects.categories": { value: () => projects.categories() },
      "projects.listing": { library: (body: Body) => projects.list(body.categoryId, body.sort) },
      "projects.sessions": { library: (body: Body) => projects.sessions(body.categoryId, body.projectName) },
      "historicSessions.project": { library: () => Promise.resolve({ ok: true, value: { ok: true, value: [] } }) },
      // Answered rather than thrown: the sessions tree reads which sections it has before it can draw one.
      "sessionGroups.list": { value: () => Promise.resolve({ ok: true, value: SessionsGroupsState.defaultsConst }) },
      "rate.get": {
        value: () =>
        {
          this.rateSnapshotReads += 1
          return Promise.resolve({ ok: true, value: AppClientStub.rateSnapshotConst })
        },
      },
      "sessions.model": {
        value: (body: Body) =>
        {
          const sessionId = body.sessionId as string
          this.sessionModelReads.push(sessionId)
          const info = AppClientStub.sessionModelConst[sessionId]
          return Promise.resolve({
            ok: true,
            value: info === undefined
              ? { kind: "none", reason: "nothing has been written yet" }
              : { kind: "ok", info },
          })
        },
      },
      "sessions.transcript": {
        value: (body: Body) => Promise.resolve({
          ok: true,
          value: {
            sessionId: session(body),
            transcriptContentUntrusted: true,
            reading: { kind: "none", code: "transcript-not-found", reason: "nothing has been written yet" },
          },
        }),
      },
      // The commit review reads its split and its close options when it opens.
      "versioningSettings.get": { value: () => Promise.resolve({ ok: true, value: { mode: "checkpoints", diffTool: { kind: "internal" } } }) },
      "agentSettings.get": {
        value: () => Promise.resolve({ ok: true, value: { claude: { yolo: false }, codex: { yolo: false } } }),
      },
      "historicSessions.appJamat": { value: () => Promise.resolve({ ok: true, value: [] }) },
    })
  }

  private sessions(): ShellStubCalls
  {
    const refuse = (name: string) => () =>
    {
      throw new Error(`The shell called sessions.${name}, which nothing in the renderer uses yet`)
    }
    return {
      snapshot: () =>
      {
        this.sessionSnapshotReads += 1
        return Promise.resolve({ ok: true as const, value: SessionsFixtures.present(this.sessionsSnapshot) })
      },
      create: refuse("create"),
      // This project has no recorded history, so the fork card contains only its source row.
      historyReferences: () => Promise.resolve({
        ok: true as const,
        value: { ok: true as const, value: { references: [] } },
      }),
      openHistory: refuse("openHistory"),
      reopen: (sessionId: string) =>
      {
        this.reopened.push(sessionId)
        return Promise.resolve({ ok: true as const, value: { ok: true as const, value: undefined } })
      },
      finalize: () => Promise.resolve({
        ok: true as const,
        value: { ok: true as const, value: undefined },
      }),
      remove: refuse("remove"),
      fork: (sessionId: string, options?: { name?: string }) =>
      {
        this.forked.push({ sessionId, ...(options?.name === undefined ? {} : { name: options.name }) })
        return Promise.resolve({
          ok: true as const,
          value: {
            ok: true as const,
            value: { sessionId: "forked-1", tabTitle: "AppJamatV3 - 008" },
          },
        })
      },
      restart: (sessionId: string) =>
      {
        this.restarted.push(sessionId)
        return Promise.resolve({
          ok: true as const,
          value: { ok: true as const, value: undefined },
        })
      },
      setColor: refuse("setColor"),
      setDetails: refuse("setDetails"),
      discardWorktree: refuse("discardWorktree"),
      retrySetup: refuse("retrySetup"),
      adoptOrphan: refuse("adoptOrphan"),
      // The first window press opens the wait; its step sends confirmation on the next press.
      updateMain: (sessionId: string, confirmLive?: readonly string[]) =>
      {
        this.updates.push({ sessionId, confirmLive: confirmLive ?? null })
        return Promise.resolve({
          ok: true as const,
          value: { ok: true as const, value: { sessionId, actionId: "update-1" } },
        })
      },
      nextNumber: () => Promise.resolve({
        ok: true as const,
        value: { ok: true as const, value: { token: "number-4" } },
      }),
      allocateNumber: refuse("allocateNumber"),
      startHost: refuse("startHost"),
      stopHost: refuse("stopHost"),
      restartHost: () =>
      {
        this.sessionsSnapshot.host.hostInstanceId = "replacement-host"
        return Promise.resolve({ ok: true as const, value: { ok: true as const, value: { warnings: [] } } })
      },
      reference: (sessionId: string) =>
      {
        this.referenced.push(sessionId)
        return Promise.resolve({
          ok: true as const,
          value: { ok: true as const, value: { text: `AppJamatV3 session local ${sessionId}` } },
        })
      },
    }
  }
}

class Sidebars
{
  static of(container: HTMLElement, title: string): HTMLElement
  {
    const dock = container.querySelector(`[aria-label="${title}"]`)
    if (!(dock instanceof HTMLElement))
      throw new Error(`The shell renders no sidebar titled ${JSON.stringify(title)}`)
    return dock
  }

  static hidden(container: HTMLElement, title: string): boolean
  {
    return Sidebars.of(container, title).classList.contains("jamat-sidebar--hidden")
  }

  static localState(container: HTMLElement, title: string): string
  {
    const button = Sidebars.of(container, title).querySelector(".jamat-sidebar-probe__button")
    if (!(button instanceof HTMLElement))
      throw new Error("The sidebar view renders no local-state button")
    return button.textContent ?? ""
  }
}

describe("app-client-ui/renderer/shell/appShell", () =>
{
  // Unmounted BEFORE the stub goes away: dockview's onReady lands a tick late, and a shell that
  // reaches for window.appClient after the test removed it throws into nobody's hands.
  afterEach(() =>
  {
    // Real again for the next test: the three negative sidebar tests below move the clock rather
    // than sleeping on it, and a fake clock left installed would stop the next mount settling.
    vi.useRealTimers()
    cleanup()
    // The settings card reopens where it was last left, and that outlives an unmount by design:
    // without this, a case that opened Window hands the next one a Window tab it never set up.
    ConfigurationLastTab.reset()
    WindowInfoStore.reset()
    AppShellTest.clearPalette()
    remarkableOverlayMock.props = null
    vi.restoreAllMocks()
    delete (window as unknown as { appClient?: unknown }).appClient
  })

  async function mount(
    stored: { sidebars: SidebarsStateValue | null; failed: boolean },
    transportFails = false,
  )
  {
    const client = new AppClientStub(stored, transportFails)
    client.install()
    const view = render(<MainShell />)
    await waitFor(() => expect(view.container.querySelector(".jamat-sidebar")).toBeTruthy())
    return { client, view }
  }

  async function mountHolder()
  {
    const client = new AppClientStub({ sidebars: null, failed: false })
    client.install()
    const view = render(<HolderShell />)
    await waitFor(() => expect(view.container.querySelector(".jamat-shell__workspace")).toBeTruthy())
    return { client, view }
  }

  function activeTarget(sessionId: string): {
    activate: (sessionId: string) => void
  }
  {
    let reading: ActiveTerminalReading = {
      panelId: `terminal:${JSON.stringify(TerminalTargetCodec.params({ kind: "local", sessionId }))}`,
      target: { kind: "local", sessionId },
    }
    vi.spyOn(ActiveTerminalStore.prototype, "current").mockImplementation(() => reading)
    return {
      activate: (nextSessionId) =>
      {
        reading = {
          panelId: `terminal:${JSON.stringify(TerminalTargetCodec.params({
            kind: "local",
            sessionId: nextSessionId,
          }))}`,
          target: { kind: "local", sessionId: nextSessionId },
        }
      },
    }
  }

  function transferPanel(
    key: "probe" | "terminal" | "directoryViewer" = "probe",
  ): TabTransferPayload
  {
    if (key === "directoryViewer")
      return {
        panelId: "directoryViewer:detected-key",
        key,
        title: "logs",
        params: { sessionId: "s-working", path: "D:/logs" },
        sessionId: "s-working",
      }
    else if (key === "probe")
      return {
        panelId: "probe:stable-id",
        key,
        title: "Transferred Probe",
        params: { serial: 1, sidebar: { width: 280 } },
        sessionId: null,
      }
    else if (key === "terminal")
      return {
        panelId: "terminal:stable-id",
        key,
        title: "Transferred Terminal",
        params: { sessionId: "s-working" },
        sessionId: "s-working",
      }
    else
      throw new Error(`Unknown transfer panel key: ${JSON.stringify(key)}`)
  }

  it("draws the left sidebar open and the right one closed but present", async () =>
  {
    const { view } = await mount({ sidebars: null, failed: false })

    expect(Sidebars.hidden(view.container, "Sessions")).toBe(false)
    expect(Sidebars.hidden(view.container, "Right Probe")).toBe(true)
  })

  it.each([
    ["svn", "restart"], ["git", "restart"], ["svn", "preview replacement"], ["git", "preview replacement"],
  ] as const)("restores a %s commit diff after %s so Escape closes only the file", async (vcs, reopen) =>
  {
    const { client, view } = await mount({ sidebars: null, failed: false })
    const draft: VersioningCommitDraftDto = { draftId: "focus-review", sessionId: "s-working", vcs, source: vcs,
      scopeRoot: "C:/work", scopeTooltip: "C:/work", message: "Review this change", editedByPerson: false,
      proposedByAgent: true, phase: { kind: "editing" }, revision: 1 }
    const snapshot: FileChangesWorkingTreeSnapshot = { snapshotId: "focus-snapshot", sessionId: draft.sessionId, createdAt: 1,
      source: { requested: vcs, selected: vcs, available: [vcs], fallbackReason: null },
      defaultBaseline: { baselineId: "base", kind: vcs === "svn" ? "svn-base" : "git-head", revision: "HEAD", label: "Base", createdAt: null },
      entries: [{ fileId: "report", path: "C:/work/report.ts", displayPath: "report.ts", nodeKind: "file", status: "modified",
        location: "workspace", previousPath: null, previousDisplayPath: null, modifiedAt: 1, sources: ["vcs"], gitState: null }],
      externalRoots: [], warnings: [] }
    const document: FileViewerDocument = { documentId: "focus-file", documentKey: "focus-file", path: "C:/work/report.ts",
      source: { kind: "workspace", sessionId: draft.sessionId, path: "C:/work/report.ts" }, name: "report.ts",
      size: 1, contentVersion: "1:1", kind: { kind: "text" }, modes: ["raw", "diff"] }
    vi.spyOn(window.appClient.versioning, "openDraft").mockResolvedValue({ ok: true,
      value: { ok: true, value: { draftId: draft.draftId, scopeRoot: draft.scopeRoot, title: "Commit review" }, messageApplied: true } })
    vi.spyOn(window.appClient.versioning, "readCommit").mockResolvedValue({ ok: true, value: draft })
    vi.spyOn(window.appClient.versioning, "commitFiles").mockResolvedValue({ ok: true, value: { ok: true, value: snapshot } })
    const run = vi.spyOn(window.appClient.versioning, "runCommit")
    const close = vi.spyOn(window.appClient.versioning, "closeCommit")
    vi.spyOn(window.appClient.fileChanges, "list").mockResolvedValue({ ok: true,
      value: { ok: false, code: "invalid-context", detail: "Changelog unavailable" } })
    vi.spyOn(window.appClient.fileChanges, "workingTree").mockResolvedValue({ ok: true, value: { ok: true, value: snapshot } })
    vi.spyOn(window.appClient.fileChanges, "openFile").mockResolvedValue({ ok: true, value: { ok: true, value: document } })
    vi.spyOn(window.appClient.fileChanges, "diff").mockResolvedValue({ ok: true,
      value: { ok: true, kind: "source-unavailable", detail: "Fixture baseline unavailable" } })
    vi.spyOn(window.appClient.fileViewer, "restore").mockResolvedValue({ ok: true, value: { ok: true, value: document } })
    vi.spyOn(window.appClient.fileViewer, "text").mockResolvedValue({ ok: true,
      value: { ok: true, kind: "text", text: "changed", contentVersion: "1:1" } })
    vi.spyOn(window.appClient.fileViewer, "version").mockResolvedValue({ ok: true, value: { ok: true, kind: "unchanged" } })
    vi.spyOn(window.appClient.fileViewer, "release").mockResolvedValue({ ok: true, value: undefined })
    AppShellTest.openSession(view.container, "Alpha worktree")
    await view.findByLabelText("Terminal for session s-working")
    expect(AppShellTest.previewTabTitles(view.container)).toEqual(["AppJamatV3 - Alpha worktree"])
    client.controlTabs({ kind: "open-commit", requestId: "focus-commit", panelId: "terminal:{\"sessionId\":\"s-working\"}",
      vcs, scopeRoot: draft.scopeRoot, title: "Commit review", messageApplied: true })
    const row = (await view.findByLabelText("Include report.ts")).closest("[role=\"row\"]")
    if (!(row instanceof HTMLElement)) throw new Error("Commit file row is missing")
    expect(AppShellTest.previewTabTitles(view.container)).toEqual(["AppJamatV3 - Alpha worktree"])
    row.focus()
    fireEvent.doubleClick(row)
    const viewer = await view.findByLabelText("Split file")
    await waitFor(() => expect(viewer).toHaveFocus())
    let restored = view
    if (reopen === "restart")
    {
      act(() => void window.dispatchEvent(new Event("beforeunload")))
      await waitFor(() => expect(client.savedLayouts.at(-1)).toContain("focus-file"))
      const saved = client.savedLayouts.at(-1)!
      view.unmount()
      vi.spyOn(window.appClient.state, "loadLayout").mockResolvedValue({ ok: true, value: { layout: saved, failed: false } })
    }
    else if (reopen === "preview replacement")
    {
      AppShellTest.openSession(view.container, "Beta worktree")
      await view.findByLabelText("Terminal for session s-waiting")
      await waitFor(() => expect(view.queryByLabelText("Terminal for session s-working")).toBeNull())
      expect(view.queryByLabelText("Split file")).toBeNull()
    }
    else
      throw new Error(`Unknown reopen path: ${String(reopen)}`)
    await waitFor(() => expect(close).toHaveBeenCalledOnce())
    close.mockClear()
    const openDraft = vi.mocked(window.appClient.versioning.openDraft)
    openDraft.mockClear()
    if (reopen === "restart")
      restored = render(<MainShell />)
    else if (reopen === "preview replacement")
      AppShellTest.openSession(view.container, "Alpha worktree")
    else
      throw new Error(`Unknown reopen path: ${String(reopen)}`)
    const restoredViewer = await restored.findByLabelText("Split file")
    expect(AppShellTest.previewTabTitles(restored.container))
      .toEqual(reopen === "preview replacement" ? ["AppJamatV3 - Alpha worktree"] : [])
    const terminal = restored.getByLabelText("Terminal for session s-working")
    await waitFor(() => expect(openDraft).toHaveBeenCalledWith("s-working", vcs, "C:/work", undefined, undefined, undefined))
    await waitFor(() => expect(restoredViewer).toHaveFocus())
    expect(fireEvent.keyDown(restoredViewer.ownerDocument.activeElement!, { key: "Escape" })).toBe(false)
    await waitFor(() => expect(restored.queryByLabelText("Split file")).toBeNull())
    // The commit pane reads its files again once it is in front, so its button comes after the file closes.
    expect(await within(restored.getByRole("region", { name: `${vcs.toUpperCase()} commit dialog` })).findByRole("button", { name: "Commit files" })).toBeVisible()
    expect(restored.getByRole("textbox", { name: "Commit message" })).toHaveValue("Review this change")
    expect(restored.getByLabelText("Terminal for session s-working")).toBe(terminal)
    expect(run).not.toHaveBeenCalled()
    expect(close).not.toHaveBeenCalled()
  })

  it.each(["split", "tab"] as const)("closes a focused %s viewer with Escape but leaves terminal and dialog Escape alone", async (placement) =>
  {
    const { client, view } = await mount({ sidebars: null, failed: false })
    // A missing source auto-closes; an expired proof keeps the viewer available for Escape.
    vi.spyOn(window.appClient.fileViewer, "restore").mockResolvedValue({
      ok: true, value: { ok: false, code: "proof-expired", detail: "Open the path again." },
    })
    vi.spyOn(window.appClient.fileChanges, "list").mockResolvedValue({
      ok: true, value: { ok: false, code: "invalid-context", detail: "File changes unavailable" },
    })
    AppShellTest.openSession(view.container, "Alpha worktree")
    const terminal = await view.findByLabelText("Terminal for session s-working")
    const source = { kind: "workspace" as const, sessionId: "s-working", path: "C:/work/report.md" }
    if (placement === "split")
      client.controlTabs({ kind: "open-file", requestId: "file-escape", panelId: "terminal:{\"sessionId\":\"s-working\"}",
        source, documentKey: "file-escape", title: "report.md" })
    else if (placement === "tab")
    {
      client.transferLease = { token: "file-escape", panel: {
        panelId: "fileViewer:file-escape", key: "fileViewer", title: "report.md",
        params: { sessionId: "s-working", source }, sessionId: "s-working",
      } }
      client.transferIn("file-escape")
    }
    else
      throw new Error(`Unknown viewer placement: ${String(placement)}`)
    const label = placement === "split" ? "Split file" : "File viewer"
    const viewer = await view.findByLabelText(label)
    expect(await view.findByText("proof-expired: Open the path again.")).toBeVisible()
    const close = vi.spyOn(WorkspacePanels, "closeActive")

    const reachedTerminal = vi.fn()
    terminal.addEventListener("keydown", reachedTerminal)
    expect(fireEvent.keyDown(terminal, { key: "Escape" })).toBe(true)
    expect(reachedTerminal).toHaveBeenCalledTimes(1)
    expect(view.getByLabelText(label)).toBe(viewer)
    expect(close).not.toHaveBeenCalled()
    terminal.removeEventListener("keydown", reachedTerminal)

    viewer.focus()
    expect(document.activeElement).toBe(viewer)
    fireEvent.keyDown(viewer, { key: "Escape", shiftKey: true })
    expect(close).not.toHaveBeenCalled()
    client.run("session.new")
    fireEvent.keyDown(view.getByRole("textbox", { name: "Filter projects" }), { key: "Escape" })
    expect(view.container.querySelector(".jamat-launcher")).toBeNull()
    expect(view.getByLabelText(label)).toBe(viewer)
    expect(close).not.toHaveBeenCalled()

    if (placement === "split")
    {
      AppShellTest.rightClickTerminal(view.container, "s-working")
      const menu = await view.findByRole("menu", { name: "Terminal actions" })
      fireEvent.keyDown(menu, { key: "Escape" })
      await waitFor(() => expect(view.queryByRole("menu", { name: "Terminal actions" })).toBeNull())
      expect(view.getByLabelText(label)).toBe(viewer)
      expect(close).not.toHaveBeenCalled()
    }

    const reachedContent = vi.fn()
    fireEvent.keyDown(terminal, { key: "f", ctrlKey: true })
    expect(view.queryByRole("textbox", { name: "Find in file" })).toBeNull()
    fireEvent.keyDown(viewer, { key: "f", ctrlKey: true })
    const search = view.getByRole("textbox", { name: "Find in file" })
    expect(search).toHaveFocus()
    fireEvent.keyDown(search, { key: "Escape" })
    expect(view.queryByRole("textbox", { name: "Find in file" })).toBeNull()
    expect(viewer).toHaveFocus()
    expect(close).not.toHaveBeenCalled()
    viewer.focus()
    viewer.addEventListener("keydown", reachedContent)
    expect(fireEvent.keyDown(viewer, { key: "Escape" })).toBe(false)
    expect(reachedContent).not.toHaveBeenCalled()
    await waitFor(() => expect(view.queryByLabelText(label)).toBeNull())
    expect(close).toHaveBeenCalledTimes(1)
    expect(view.getByLabelText("Terminal for session s-working")).toBe(terminal)
    fireEvent.keyDown(terminal, { key: "Escape" })
    expect(close).toHaveBeenCalledTimes(1)
    viewer.removeEventListener("keydown", reachedContent)
  })

  it.each([
    { key: "task:s-working:subagent:a1", task: { kind: "subagent", subagentId: "a1" }, title: "Explore: Read the docs" },
    { key: "task:s-working:shell:b1", task: { kind: "shell", shellId: "b1" }, title: "$ grep -rl etherscan" },
    { key: "task:s-working:script:r1", task: { kind: "script", runId: "r1" }, title: "Setup project" },
  ] as const)("focuses an opened $task.kind view and closes it with Escape", async ({ key, task, title }) =>
  {
    const { client, view } = await mount({ sidebars: null, failed: false })
    vi.spyOn(window.appClient.fileChanges, "list").mockResolvedValue({
      ok: true, value: { ok: false, code: "invalid-context", detail: "File changes unavailable" },
    })
    AppShellTest.openSession(view.container, "Alpha worktree")
    const terminal = await view.findByLabelText("Terminal for session s-working")
    client.controlTabs({ kind: "open-task", requestId: "task-escape", panelId: "terminal:{\"sessionId\":\"s-working\"}",
      item: { key, title, sessionId: "s-working", task } })
    const pane = await view.findByLabelText(title, { selector: ".task-pane" })
    const close = vi.spyOn(WorkspacePanels, "closeActive")

    await waitFor(() => expect(pane).toHaveFocus())
    const reachedTerminal = vi.fn()
    terminal.addEventListener("keydown", reachedTerminal)
    expect(fireEvent.keyDown(terminal, { key: "Escape" })).toBe(true)
    expect(reachedTerminal).toHaveBeenCalledTimes(1)
    expect(close).not.toHaveBeenCalled()
    terminal.removeEventListener("keydown", reachedTerminal)

    expect(fireEvent.keyDown(document.activeElement!, { key: "Escape" })).toBe(false)
    await waitFor(() => expect(view.container.querySelector(".task-pane")).toBeNull())
    expect(close).toHaveBeenCalledTimes(1)
    expect(view.getByLabelText("Terminal for session s-working")).toBe(terminal)
  })

  it("opens the prompt draft with the caret in it, closes it with Escape or a second press and keeps its text", async () =>
  {
    const commandsOf = AppShellTest.captureCommands()
    const { view } = await mount({ sidebars: null, failed: false })
    vi.spyOn(window.appClient.fileChanges, "list").mockResolvedValue({
      ok: true, value: { ok: false, code: "invalid-context", detail: "File changes unavailable" },
    })
    AppShellTest.openSession(view.container, "Alpha worktree")
    const terminal = await view.findByLabelText("Terminal for session s-working")
    try
    {
      act(() => void commandsOf().execute("view.promptDraft"))
      const editor = await view.findByRole("textbox", { name: "Prompt draft" })
      await waitFor(() => expect(editor).toHaveFocus())
      fireEvent.change(editor, { target: { value: "1. yes\n2. no" } })

      expect(fireEvent.keyDown(editor, { key: "Escape" })).toBe(false)
      await waitFor(() => expect(view.queryByRole("textbox", { name: "Prompt draft" })).toBeNull())
      expect(view.getByLabelText("Terminal for session s-working")).toBe(terminal)

      act(() => void commandsOf().execute("view.promptDraft"))
      const again = await view.findByRole("textbox", { name: "Prompt draft" })
      expect(again).toHaveValue("1. yes\n2. no")

      // Without the caret the key only puts it in the draft; with the caret there, it hides the draft.
      again.blur()
      act(() => void commandsOf().execute("view.promptDraft"))
      await waitFor(() => expect(again).toHaveFocus())
      act(() => void commandsOf().execute("view.promptDraft"))
      await waitFor(() => expect(view.queryByRole("textbox", { name: "Prompt draft" })).toBeNull())
      expect(view.getByLabelText("Terminal for session s-working")).toBe(terminal)
      act(() => void commandsOf().execute("view.promptDraft"))
      expect(await view.findByRole("textbox", { name: "Prompt draft" })).toHaveValue("1. yes\n2. no")
    }
    finally { localStorage.removeItem("prompt-draft:s-working") }
  })

  it.each([false, true])("focuses the same task again after tree focus, with an inactive parent: %s", async (inactive) =>
  {
    const { client, view } = await mount({ sidebars: null, failed: false })
    vi.spyOn(window.appClient.fileChanges, "list").mockResolvedValue({
      ok: true, value: { ok: false, code: "invalid-context", detail: "File changes unavailable" },
    })
    AppShellTest.keepSession(view.container, "Alpha worktree")
    const terminal = await view.findByLabelText("Terminal for session s-working")
    const open = (): void => client.controlTabs({ kind: "open-task", requestId: "reopen-task",
      panelId: "terminal:{\"sessionId\":\"s-working\"}", item: { key: "task:s-working:subagent:a1",
        title: "Explore: Read the docs", sessionId: "s-working", task: { kind: "subagent", subagentId: "a1" } } })
    open()
    const pane = await view.findByLabelText("Explore: Read the docs", { selector: ".task-pane" })
    await waitFor(() => expect(pane).toHaveFocus())
    if (inactive)
    {
      AppShellTest.openSession(view.container, "Beta worktree")
      await view.findByLabelText("Terminal for session s-waiting")
    }
    const treeFilter = view.getByRole("textbox", { name: "Filter sessions" })
    treeFilter.focus()
    expect(treeFilter).toHaveFocus()

    open()
    await act(async () => { await new Promise<void>((resolve) => requestAnimationFrame(() => resolve())) })
    expect(view.getByLabelText("Explore: Read the docs", { selector: ".task-pane" })).toBe(pane)
    expect(pane).toHaveFocus()
    expect(fireEvent.keyDown(document.activeElement!, { key: "Escape" })).toBe(false)
    await waitFor(() => expect(view.container.querySelector(".task-pane")).toBeNull())
    expect(view.getByLabelText("Terminal for session s-working")).toBe(terminal)
  })

  it("retains an old script row for inactive split items in this window and removes it after Escape or closing the parent", async () =>
  {
    const source = SessionsFixtures.mixed()
    const run = SessionsFixtures.setupCollapsed().sessions.find((info) => info.sessionId === "s-installed")!.scripts!.runs[0]
    const snapshot = { ...source, sessions: source.sessions.map((info) => info.sessionId !== "s-working" ? info : {
      ...info, scripts: { runs: [{ ...run, runId: "old-run", endedAt: Date.now() - 40_000 }] },
    }) }
    const client = new AppClientStub({ sidebars: null, failed: false }, false, snapshot)
    client.install()
    const view = render(<MainShell />)
    vi.spyOn(window.appClient.fileChanges, "list").mockResolvedValue({
      ok: true, value: { ok: false, code: "invalid-context", detail: "File changes unavailable" },
    })
    await view.findByText("Alpha worktree")
    const row = (): Element | null => view.container.querySelector("[data-script-run=\"old-run\"]")
    expect(row()).toBeNull()
    AppShellTest.openSession(view.container, "Alpha worktree")
    await view.findByLabelText("Terminal for session s-working")
    const open = (): void => client.controlTabs({ kind: "open-task", requestId: "old-script",
      panelId: "terminal:{\"sessionId\":\"s-working\"}", item: { key: "task:s-working:script:old-run",
        title: "Old script", sessionId: "s-working", task: { kind: "script", runId: "old-run" } } })
    open()
    await waitFor(() => expect(row()).toBeTruthy())
    client.controlTabs({ kind: "open-task", requestId: "other-task", panelId: "terminal:{\"sessionId\":\"s-working\"}",
      item: { key: "task:s-working:shell:other", title: "$ other", sessionId: "s-working",
        task: { kind: "shell", shellId: "other" } } })
    await view.findByLabelText("$ other", { selector: ".task-pane" })
    expect(row()).toBeTruthy()
    fireEvent.click(view.getByRole("tab", { name: /Old script/ }))
    const pane = await view.findByLabelText("Old script", { selector: ".task-pane" })
    fireEvent.keyDown(pane, { key: "Escape" })
    await waitFor(() => expect(row()).toBeNull())
    open()
    await waitFor(() => expect(row()).toBeTruthy())
    client.controlTabs({ kind: "close-panel", requestId: "close-parent", panelId: "terminal:{\"sessionId\":\"s-working\"}" })
    await waitFor(() => expect(row()).toBeNull())
  })

  it("hands the caret to the next split item, so Escape closes them one after another", async () =>
  {
    const { client, view } = await mount({ sidebars: null, failed: false })
    vi.spyOn(window.appClient.fileChanges, "list").mockResolvedValue({
      ok: true, value: { ok: false, code: "invalid-context", detail: "File changes unavailable" },
    })
    AppShellTest.openSession(view.container, "Alpha worktree")
    await view.findByLabelText("Terminal for session s-working")
    for (const shellId of ["b1", "b2"])
      client.controlTabs({ kind: "open-task", requestId: `task-${shellId}`, panelId: "terminal:{\"sessionId\":\"s-working\"}",
        item: { key: `task:s-working:shell:${shellId}`, title: `$ shell ${shellId}`, sessionId: "s-working",
          task: { kind: "shell", shellId } } })
    await view.findByLabelText("$ shell b2", { selector: ".task-pane" })
    fireEvent.click(view.getByRole("tab", { name: /\$ shell b1/ }))
    const first = await view.findByLabelText("$ shell b1", { selector: ".task-pane" })
    first.focus()

    expect(fireEvent.keyDown(first, { key: "Escape" })).toBe(false)
    const second = await view.findByLabelText("$ shell b2", { selector: ".task-pane" })
    await waitFor(() => expect(second).toHaveFocus())
    expect(fireEvent.keyDown(second, { key: "Escape" })).toBe(false)
    await waitFor(() => expect(view.container.querySelector(".task-pane")).toBeNull())
  })

  /**
   * A holder reads the sessions document like every other workspace - its terminal tabs draw their
   * session's work state - and that is the whole of what it shares with main. The sidebars, the
   * restart chain and the Host reading stay where the one window that owns them is.
   */
  it("builds a holder without main-only sidebars, restart chain or Host status", async () =>
  {
    const { client, view } = await mountHolder()
    await waitFor(() => expect(view.container.textContent).toContain("v0.0.0"))
    await new Promise((resolve) => setTimeout(resolve, 150))

    expect(view.container.querySelector(".jamat-sidebar")).toBeNull()
    expect(view.container.textContent).not.toContain("Host v")
    expect(client.sidebarLoads).toBe(0)
    expect(client.sessionSnapshotReads).toBe(1)
    expect(client.sessionSnapshotSubscriptions).toBe(1)
    // The rate limits are the machine's, so a holder draws them too - once, like the sessions.
    expect(client.rateSnapshotReads).toBe(1)
  })

  it("flushes only the tab controller when a holder closes", async () =>
  {
    const { client } = await mountHolder()

    vi.useFakeTimers()
    act(() => void window.dispatchEvent(new Event("beforeunload")))
    act(() => void vi.advanceTimersByTime(400))

    expect(client.sidebarLoads).toBe(0)
    expect(client.savedSidebars).toEqual([])
  })

  it("opens the launcher and settings overlays in a holder", async () =>
  {
    const { client, view } = await mountHolder()

    client.run("session.new")
    expect(view.container.querySelector(".jamat-launcher")).toBeTruthy()
    const launcher = view.container.querySelector(".jamat-launcher__card")
    if (!(launcher instanceof HTMLElement))
      throw new Error("The holder drew no launcher card")
    act(() => void fireEvent.keyDown(view.getByRole("textbox", { name: "Filter projects" }), { key: "Escape" }))

    client.run("settings.open")
    expect(view.container.querySelector(".jamat-configuration")).toBeTruthy()
  })

  it("receives a command transfer through the same durable transaction as a drop", async () =>
  {
    const { client, view } = await mountHolder()
    await waitFor(() => expect(client.readinessOrder).toContain("rendererReady"))
    const payload = transferPanel()
    client.transferLease = { token: "token-1", panel: payload }

    client.transferIn("token-1")

    await waitFor(() => expect(client.transferCalls).toEqual([
      "prepare:token-1",
      "commit:token-1",
    ]))
    expect(view.container.textContent).toContain("Transferred Probe")
    expect(view.container.textContent).not.toContain("Home")
    expect(client.savedLayouts.at(-1)).toContain("probe:stable-id")
    expect(client.savedLayouts.at(-1)).not.toContain("welcome:{}")
  })

  it("removes a transferred plain tab without invoking the runtime close operation", async () =>
  {
    const { client, view } = await mountHolder()
    await waitFor(() => expect(client.readinessOrder).toContain("rendererReady"))
    const payload = transferPanel("terminal")
    client.transferLease = { token: "token-1", panel: payload }
    client.transferIn("token-1")
    await waitFor(() => expect(client.transferCalls).toContain("commit:token-1"))
    const clearsBefore = client.layoutClears

    client.transferOut(payload.panelId)

    await waitFor(() => expect(client.layoutClears).toBe(clearsBefore + 1))
    expect(view.container.textContent).not.toContain("Transferred Terminal")
  })

  it("clears the saved layout when the source closes the last session tab in a holder", async () =>
  {
    const { client, view } = await mountHolder()
    await waitFor(() => expect(client.readinessOrder).toContain("rendererReady"))
    const payload = transferPanel("terminal")
    client.transferLease = { token: "finished-session", panel: payload }
    client.transferIn("finished-session")
    await waitFor(() => expect(client.transferCalls).toContain("commit:finished-session"))
    expect(client.savedLayouts.at(-1)).toContain(payload.panelId)
    const clearsBefore = client.layoutClears

    client.closePanel(payload.panelId)

    await waitFor(() => expect(view.container.textContent).not.toContain("Transferred Terminal"))
    await waitFor(() => expect(client.layoutClears).toBe(clearsBefore + 1))
  })

  it("keeps Move to New Window inert on Home and sends the exact active payload otherwise", async () =>
  {
    const { client } = await mountHolder()
    await waitFor(() => expect(client.readinessOrder).toContain("rendererReady"))

    client.run("tab.moveToNewWindow")
    expect(client.movedPanels).toEqual([])

    const payload = transferPanel()
    client.transferLease = { token: "token-1", panel: payload }
    client.transferIn("token-1")
    await waitFor(() => expect(client.transferCalls).toContain("commit:token-1"))
    client.run("tab.moveToNewWindow")
    await waitFor(() => expect(client.movedPanels).toEqual([
      { panel: payload, target: { kind: "newWindow" } },
    ]))
  })

  it("opens one stable project directory tab for the active session", async () =>
  {
    const { client, view } = await mountHolder()
    await waitFor(() => expect(client.readinessOrder).toContain("rendererReady"))
    const payload = transferPanel("terminal")
    client.transferLease = { token: "token-1", panel: payload }
    client.transferIn("token-1")
    await waitFor(() => expect(client.transferCalls).toContain("commit:token-1"))

    client.run("tab.openProjectFolder")

    await waitFor(() => expect(client.rootDirectorySessions).toEqual(["s-working"]))
    await waitFor(() => expect(client.savedLayouts.some((layout) =>
      layout.includes("directoryViewer:s-working"))).toBe(true))
    expect(view.getAllByText("Project Folder")).toHaveLength(1)

    client.run("tab.openProjectFolder")
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(client.rootDirectorySessions).toEqual(["s-working"])
    expect(view.getAllByText("Project Folder")).toHaveLength(1)
  })

  it("proves a detected directory again where it lands and keeps one tab for it", async () =>
  {
    const { client, view } = await mountHolder()
    await waitFor(() => expect(client.readinessOrder).toContain("rendererReady"))
    const payload = transferPanel("directoryViewer")
    client.transferLease = { token: "token-1", panel: payload }

    client.transferIn("token-1")

    await waitFor(() => expect(client.directoryAtReads).toEqual([
      { sessionId: "s-working", path: "D:/logs" },
    ]))
    const layout = client.savedLayouts.at(-1) ?? ""
    expect(layout).toContain("directoryViewer:detected-key")
    expect(layout).toContain("D:/logs")
    expect(layout).not.toContain("detected-directory")
    expect(client.rootDirectorySessions).toEqual([])

    // Asking for the same directory again is the same panel id, so it lands on the open tab.
    client.activatePanel(payload.panelId)

    expect(view.getAllByRole("region", { name: "Directory" })).toHaveLength(1)
    expect(client.directoryAtReads).toHaveLength(1)
  })

  /*
   * The tab a detected directory becomes, built here rather than read out of a payload a transfer
   * happened to carry: the id is the key main derived from the session AND the path, so two
   * detected directories of one session are two tabs, and the title is the leaf that fits on one.
   */
  it("builds a detected directory tab from the proved key and the leaf of its path", async () =>
  {
    const { client, view } = await mount({ sidebars: null, failed: false })
    AppShellTest.openSession(view.container, "Alpha worktree")
    await waitFor(() => expect(view.container
      .querySelector("[aria-label=\"Terminal for session s-working\"]")).toBeTruthy())

    AppShellTest.rightClickTerminal(view.container, "s-working")
    const open = await waitFor(() => AppShellTest.menuItem("Open D:/reports/nightly-logs in tab"))
    act(() => void fireEvent.click(open))

    await waitFor(() => expect(client.openedDirectories)
      .toEqual([{ requestId: "request-1", detectionId: "detection-1" }]))
    await waitFor(() => expect(client.claimedPanels).toContainEqual({
      panelId: "directoryViewer:proved-directory-key",
      title: "nightly-logs",
    }))
    await waitFor(() => expect(client.directoryAtReads)
      .toEqual([{ sessionId: "s-working", path: "D:/reports/nightly-logs" }]))
  })

  it("reports renderer readiness only after dockview requested its stored layout", async () =>
  {
    const { client } = await mount({ sidebars: null, failed: false })

    await waitFor(() => expect(client.readinessOrder).toContain("rendererReady"))
    expect(client.readinessOrder).toEqual([
      "loadLayout",
      "reconcilePanels",
      "clearLayout",
      "setActivePanel",
      "rendererReady",
    ])
  })

  it("reports renderer readiness after a failed restore without reconciling or writing", async () =>
  {
    const client = new AppClientStub({ sidebars: SidebarsState.default(), failed: false })
    client.layoutFailed = true
    client.install()
    render(<MainShell />)

    await waitFor(() => expect(client.readinessOrder).toContain("rendererReady"))
    expect(client.readinessOrder).toEqual(["loadLayout", "setActivePanel", "rendererReady"])
    expect(client.savedLayouts).toEqual([])
  })

  /**
   * The boot's only snapshot publication can land BEFORE restore created the panels: subscribe does
   * not replay, and the revision gate refuses a refetch, so a restored tab would keep a pre-rename
   * title until the next sessions event. The gate here holds the layout back until the snapshot has
   * been published, and what it pins is the one catch-up call after the restore.
   */
  it("applies the session titles once more after the layout restore", async () =>
  {
    const applied = vi.spyOn(TabsController.prototype, "applySessionTitles")
    const client = new AppClientStub({ sidebars: null, failed: false })
    client.install()
    let release = (): void => undefined
    const gate = new Promise<void>((resolve) => { release = resolve })
    vi.spyOn(window.appClient.state, "loadLayout").mockImplementation(async () =>
    {
      await gate
      return { ok: true as const, value: { layout: null, failed: false } }
    })
    const view = render(<MainShell />)

    // The snapshot is published while the restore is still waiting on its layout.
    await waitFor(() => expect(view.container.querySelector("[data-session=\"s-working\"]"))
      .toBeTruthy())
    const before = applied.mock.calls.length
    release()

    await waitFor(() => expect(client.readinessOrder).toContain("rendererReady"))
    expect(applied.mock.calls.length).toBeGreaterThan(before)
    // The catch-up carries the pairs of the snapshot that arrived early, read off the store.
    expect(applied.mock.calls.at(-1)?.[0]).toEqual(SessionsFixtures.mixed().sessions)
  })

  /**
   * The substrate the terminal widgets and sessions tint read. Main answers with a cross-window set,
   * so the surfaces of THIS document read a value this document writes before the call leaves.
   */
  it("writes the active terminal of this window before the main process is told", async () =>
  {
    const client = new AppClientStub({ sidebars: null, failed: false })
    client.install()
    const wrote = vi.spyOn(ActiveTerminalStore.prototype, "set")
    const told = vi.spyOn(window.appClient.tabs, "setActivePanel")
    const view = render(<MainShell />)
    await waitFor(() => expect(view.container.querySelector(".jamat-sidebar")).toBeTruthy())
    const row = Sidebars.of(view.container, "Sessions").querySelector("[data-session=\"s-working\"]")
    if (!(row instanceof HTMLElement))
      throw new Error("The sessions tree drew no row for the live session")
    const open = [...row.querySelectorAll("button")]
      .find((node) => node.textContent === "Alpha worktree")
    if (!open)
      throw new Error("The session row draws no title to open it by")

    fireEvent.click(open)

    const panelId = "terminal:{\"sessionId\":\"s-working\"}"
    await waitFor(() => expect(told.mock.calls.map(([id]) => id)).toContain(panelId))
    // The restore wrote first, with the welcome panel in front: a panel of any other kind is no
    // terminal, and the same wrap says so.
    expect(wrote.mock.calls[0][0]).toBeNull()
    const written = wrote.mock.calls.findIndex(([reading]) => reading !== null)
    expect(wrote.mock.calls[written][0]).toEqual({
      panelId,
      target: { kind: "local", sessionId: "s-working" },
    })
    expect(wrote.mock.invocationCallOrder[written]).toBeLessThan(
      told.mock.invocationCallOrder[told.mock.calls.findIndex(([id]) => id === panelId)],
    )
  })

  it("moves the sessions tint with this window while cross-window visibility stays stale", async () =>
  {
    const client = new AppClientStub({ sidebars: null, failed: false })
    client.install()
    const view = render(<MainShell />)
    await waitFor(() => expect(view.container.querySelector("[data-session=\"s-working\"]"))
      .toBeTruthy())
    const current = (sessionId: string) => Sidebars.of(view.container, "Sessions")
      .querySelector(`[data-session="${sessionId}"] > .jamat-sessions__row`)
      ?.getAttribute("aria-current") ?? null

    client.setVisibleSessions(["s-working"])
    expect(current("s-working")).toBeNull()

    AppShellTest.openSession(view.container, "Alpha worktree")
    await waitFor(() => expect(current("s-working")).toBe("true"))

    AppShellTest.openSession(view.container, "Beta worktree")
    await waitFor(() => expect(current("s-waiting")).toBe("true"))
    expect(current("s-working")).toBeNull()
  })

  it("executes tab control commands through the existing opener and acknowledges the result", async () =>
  {
    const { client } = await mount({ sidebars: null, failed: false })
    await waitFor(() => expect(client.readinessOrder).toContain("rendererReady"))
    const panelId = "terminal:{\"sessionId\":\"s-working\"}"

    client.controlTabs({
      kind: "open-session",
      requestId: "open-1",
      sessionId: "s-working",
      tabTitle: "Alpha - 001",
    })
    await waitFor(() => expect(client.tabControlAcks).toContainEqual({
      requestId: "open-1",
      result: { kind: "opened", panelId },
    }))
    expect(client.claimedPanels.filter((panel) => panel.panelId === panelId)).toHaveLength(1)

    client.controlTabs({
      kind: "open-session",
      requestId: "open-2",
      sessionId: "s-working",
      tabTitle: "Alpha - 001",
    })
    await waitFor(() => expect(client.tabControlAcks).toContainEqual({
      requestId: "open-2",
      result: { kind: "opened", panelId },
    }))
    expect(client.claimedPanels.filter((panel) => panel.panelId === panelId)).toHaveLength(1)

    client.controlTabs({ kind: "focus-panel", requestId: "focus-1", panelId })
    await waitFor(() => expect(client.tabControlAcks).toContainEqual({
      requestId: "focus-1",
      result: { kind: "focused", panelId },
    }))

    client.controlTabs({ kind: "close-panel", requestId: "close-1", panelId })
    await waitFor(() => expect(client.tabControlAcks).toContainEqual({
      requestId: "close-1",
      result: { kind: "closed", panelId },
    }))
  })

  // The command target is bound on every render, and an accelerator can arrive before the first
  // one commits - which is why the throw in `LateBoundCommand` is not dead code.
  it("toggles a side through the menu command it registered", async () =>
  {
    const { client, view } = await mount({ sidebars: null, failed: false })

    client.run("view.toggleLeftSidebar")

    expect(Sidebars.hidden(view.container, "Sessions")).toBe(true)
  })

  // Closing a global sidebar hides it; the content behind it is the surface that outlives tabs.
  it("keeps the view of a closed sidebar alive with its own state", async () =>
  {
    const { client, view } = await mount({ sidebars: null, failed: false })
    const button = Sidebars.of(view.container, "Right Probe")
      .querySelector(".jamat-sidebar-probe__button")
    if (!(button instanceof HTMLElement))
      throw new Error("The sidebar view renders no local-state button")

    fireEvent.click(button)
    expect(Sidebars.localState(view.container, "Right Probe")).toBe("Local state: 1")

    client.run("view.toggleRightSidebar")
    client.run("view.toggleRightSidebar")

    expect(Sidebars.hidden(view.container, "Right Probe")).toBe(true)
    expect(Sidebars.localState(view.container, "Right Probe")).toBe("Local state: 1")
  })

  // The debounce would otherwise eat the last change before the window closes.
  it("flushes the pending sidebar state when the window is closing", async () =>
  {
    const { client } = await mount({ sidebars: null, failed: false })

    client.run("view.toggleRightSidebar")
    expect(client.savedSidebars).toEqual([])

    act(() => void window.dispatchEvent(new Event("beforeunload")))

    await vi.waitFor(() => expect(client.savedSidebars).toHaveLength(1))
    expect(client.savedSidebars[0].right.visible).toBe(true)
  })

  /*
   * The shell's own half of the refusal, which the hook's test cannot see: this wiring used to
   * answer `result.ok` - "the channel worked" - where the hook asks "was it stored". A drag the
   * store refused then moved the cursor anyway and was never offered again, so the width on screen
   * and the width on disk parted with nothing said.
   */
  it("offers a refused sidebar state again rather than recording it as stored", async () =>
  {
    const { client } = await mount({ sidebars: null, failed: false })
    client.sidebarSavesRefused = true

    client.run("view.toggleRightSidebar")
    await vi.waitFor(() => expect(client.savedSidebars).toHaveLength(1))

    client.run("view.toggleRightSidebar")
    client.run("view.toggleRightSidebar")

    await vi.waitFor(() => expect(client.savedSidebars.length).toBeGreaterThan(1))
    expect(client.savedSidebars.at(-1)?.right.visible).toBe(true)
  })

  it("writes nothing after a state the main process could not read", async () =>
  {
    const { client } = await mount({ sidebars: null, failed: true })

    vi.useFakeTimers()
    client.run("view.toggleRightSidebar")
    act(() => void window.dispatchEvent(new Event("beforeunload")))
    act(() => void vi.advanceTimersByTime(400))

    expect(client.savedSidebars).toEqual([])
  })

  // `ok: false` never reached the store, so its latch cannot protect this path - the renderer's
  // own has to.
  it("latches when the load fails in transport rather than on disk", async () =>
  {
    const { client } = await mount({ sidebars: null, failed: false }, true)

    vi.useFakeTimers()
    client.run("view.toggleRightSidebar")
    act(() => void window.dispatchEvent(new Event("beforeunload")))
    act(() => void vi.advanceTimersByTime(400))

    expect(client.savedSidebars).toEqual([])
  })

  it("opens the launcher overlay from its menu command", async () =>
  {
    const { client, view } = await mount({ sidebars: null, failed: false })
    expect(view.container.querySelector(".jamat-launcher")).toBeNull()

    client.run("session.new")

    expect(view.container.querySelector(".jamat-launcher")).toBeTruthy()
  })

  /**
   * The tree's own verb, moved onto the sidebar's title line so it costs no row of its own. It is
   * the same launcher the menu command opens, opened with no project behind it.
   */
  it("opens the launcher from the sessions sidebar title line", async () =>
  {
    const { view } = await mount({ sidebars: null, failed: false })
    const actions = [...Sidebars.of(view.container, "Sessions").querySelectorAll(".jamat-sidebar__action")]
    const action = actions.find((node) => node.textContent === "New session")
    if (!(action instanceof HTMLElement))
      throw new Error("The sessions sidebar draws no New session header action")
    expect(action.textContent).toBe("New session")
    // Read off the catalog rather than written here twice: the tooltip is where somebody learns the
    // key, so it has to be the key the catalog registers.
    expect(action.title).toBe("New Session (Ctrl+T)")

    fireEvent.click(action)

    expect(view.container.querySelector(".jamat-launcher")).toBeTruthy()
    // With no project behind it, which is the whole difference from the row opener below: the card
    // is standing on the screen that picks a project rather than on the one that starts a session.
    expect(view.container.querySelector(".jamat-launcher-projects")).toBeTruthy()
    expect(view.container.querySelector(".jamat-launcher-create")).toBeNull()
  })

  // One flag, one card: a second Ctrl+N must not stack a second overlay over the first.
  it("draws one overlay however often the command runs", async () =>
  {
    const { client, view } = await mount({ sidebars: null, failed: false })

    client.run("session.new")
    client.run("session.new")

    expect(view.container.querySelectorAll(".jamat-launcher")).toHaveLength(1)
  })

  it("takes the overlay away again when it closes itself", async () =>
  {
    const { client, view } = await mount({ sidebars: null, failed: false })
    client.run("session.new")
    const card = view.container.querySelector(".jamat-launcher__card")
    if (!(card instanceof HTMLElement))
      throw new Error("The shell drew no launcher card")

    act(() => void fireEvent.keyDown(view.getByRole("textbox", { name: "Filter projects" }), { key: "Escape" }))

    expect(view.container.querySelector(".jamat-launcher")).toBeNull()
  })

  it("opens the configuration overlay from its menu command", async () =>
  {
    const { client, view } = await mount({ sidebars: null, failed: false })
    expect(view.container.querySelector(".jamat-configuration")).toBeNull()

    client.run("settings.open")

    expect(view.container.querySelector(".jamat-configuration")).toBeTruthy()
  })

  it("opens the Window tab from the window settings command", async () =>
  {
    AppShellTest.installPalette()
    const client = new AppClientStub({ sidebars: null, failed: false })
    client.install()
    await WindowInfoStore.start()
    const view = render(<HolderShell />)

    client.run("window.settings")

    expect(view.container.querySelector(".jamat-configuration__pane")?.getAttribute("aria-label"))
      .toBe("Window")
  })

  it("takes the configuration overlay away again when it closes itself", async () =>
  {
    const { client, view } = await mount({ sidebars: null, failed: false })
    client.run("settings.open")
    const card = view.container.querySelector(".jamat-configuration__card")
    if (!(card instanceof HTMLElement))
      throw new Error("The shell drew no configuration card")

    act(() => void fireEvent.keyDown(card, { key: "Escape" }))

    expect(view.container.querySelector(".jamat-configuration")).toBeNull()
  })

  /**
   * The third overlay, opened the way the tab menu opens it: for the session of the tab in front.
   * With nothing of a session's in front there is nothing to edit, so the command opens nothing.
   */
  it("opens the session details card for the session of the tab in front", async () =>
  {
    const { client, view } = await mount({ sidebars: null, failed: false })
    client.run("session.details")
    expect(view.container.querySelector(".jamat-session-details")).toBeNull()

    AppShellTest.openSession(view.container, "Alpha worktree")
    await waitFor(() => expect(view.container
      .querySelector("[aria-label=\"Terminal for session s-working\"]")).toBeTruthy())

    client.run("session.details")

    const input = await waitFor(() =>
    {
      const found = view.container.querySelector(".jamat-session-details__name")
      if (!(found instanceof HTMLInputElement))
        throw new Error("The shell drew no session details card")
      return found
    })
    // The card captured the session it was opened for, off this document's own snapshot.
    expect(input.value).toBe("Alpha worktree")

    const card = view.container.querySelector(".jamat-session-details__card")
    if (!(card instanceof HTMLElement))
      throw new Error("The shell drew no session details card")
    act(() => void fireEvent.keyDown(card, { key: "Escape" }))
    expect(view.container.querySelector(".jamat-session-details")).toBeNull()
  })

  /**
   * The other direction, and the one the guard used to be blind to: `session.new` carries Ctrl+N,
   * `settings.open` carries Ctrl+, and `tab.new` carries Ctrl+T. All three fire wherever the
   * focus is, so each of them lands on the open rename card, and drawing a second one over it
   * gives Escape and Enter two owners while a half-typed name is still on screen.
   */
  it("leaves the open details card alone when the other overlay commands run", async () =>
  {
    const { client, view } = await mount({ sidebars: null, failed: false })
    AppShellTest.openSession(view.container, "Alpha worktree")
    await waitFor(() => expect(view.container
      .querySelector("[aria-label=\"Terminal for session s-working\"]")).toBeTruthy())
    client.run("session.details")
    const input = await waitFor(() =>
    {
      const found = view.container.querySelector(".jamat-session-details__name")
      if (!(found instanceof HTMLInputElement))
        throw new Error("The shell drew no session details card")
      return found
    })
    act(() => void fireEvent.change(input, { target: { value: "Half typed" } }))

    client.run("session.new")
    client.run("settings.open")

    expect(view.container.querySelector(".jamat-launcher")).toBeNull()
    expect(view.container.querySelector(".jamat-configuration")).toBeNull()
    expect(view.container.querySelectorAll(".jamat-session-details")).toHaveLength(1)
    expect(view.container.querySelector(".jamat-session-details__name")).toBe(input)
  })

  /**
   * F2 is registered, so it fires wherever the focus is - including onto the card it opened. The
   * card is keyed by the request id, so an ungated second run would re-key it, and a re-keyed card
   * is a fresh one: the name being typed would go without a trace of why.
   */
  it("leaves the open details card alone when its own command runs again", async () =>
  {
    const { client, view } = await mount({ sidebars: null, failed: false })
    AppShellTest.openSession(view.container, "Alpha worktree")
    await waitFor(() => expect(view.container
      .querySelector("[aria-label=\"Terminal for session s-working\"]")).toBeTruthy())
    client.run("session.details")
    const input = await waitFor(() =>
    {
      const found = view.container.querySelector(".jamat-session-details__name")
      if (!(found instanceof HTMLInputElement))
        throw new Error("The shell drew no session details card")
      return found
    })
    act(() => void fireEvent.change(input, { target: { value: "Half typed" } }))

    client.run("session.details")

    expect(view.container.querySelectorAll(".jamat-session-details")).toHaveLength(1)
    // The same element, not merely one that looks the same: a remount replaces the node.
    expect(view.container.querySelector(".jamat-session-details__name")).toBe(input)
    expect(input.value).toBe("Half typed")
  })

  // The other half of the same guard, and the one the overlay rule is written for: a key reaches
  // the shell while the launcher covers the window, and a second card must not be drawn over it.
  it("opens no details card while another overlay is up", async () =>
  {
    const { client, view } = await mount({ sidebars: null, failed: false })
    AppShellTest.openSession(view.container, "Alpha worktree")
    await waitFor(() => expect(view.container
      .querySelector("[aria-label=\"Terminal for session s-working\"]")).toBeTruthy())
    client.run("session.new")
    expect(view.container.querySelector(".jamat-launcher")).toBeTruthy()

    client.run("session.details")

    expect(view.container.querySelector(".jamat-session-details")).toBeNull()
    expect(view.container.querySelectorAll(".jamat-launcher")).toHaveLength(1)
  })

  it("opens a finalize request through its late-bound shell command", async () =>
  {
    const openFinalize = AppShellTest.captureLateBound<FinalizeAsk>("finalize")
    const { view } = await mount({ sidebars: null, failed: false })

    act(() => openFinalize().open(AppShellTest.finalizeAsk()))

    expect(view.container.querySelectorAll(".jamat-finalize")).toHaveLength(1)
    expect(view.container.querySelector(".jamat-finalize__session")?.textContent)
      .toBe("Dirty worktree")
  })

  it("requests Session actions from an ended worktree row on its confirming second click", async () =>
  {
    const client = new AppClientStub(
      { sidebars: null, failed: false },
      false,
      SessionsFixtures.stoppedWorktree(),
    )
    client.install()
    const original = window.appClient.control.call
    const control = vi.spyOn(window.appClient.control, "call").mockImplementation((operation, body) =>
    {
      if (operation === "sessions.finishWorktree")
        return Promise.resolve(ControlBridgeFixture.valueOf(operation, { ok: true, value: undefined }))
      else if (operation === "sessionTasks.openWorkflow")
        return Promise.resolve(ControlBridgeFixture.valueOf(operation, { ok: true, value: { panelId: "terminal:s-dirty" } }))
      return Promise.resolve(original(operation, body))
    })
    const view = render(<MainShell />)
    const tree = await waitFor(() => Sidebars.of(view.container, "Sessions"))
    const row = await waitFor(() =>
    {
      const found = tree.querySelector("[data-session=\"s-dirty\"]")
      if (!(found instanceof HTMLElement)) throw new Error("The tree drew no stopped worktree")
      return found
    })
    const finish = [...row.querySelectorAll("button")]
      .find((button) => button.textContent === "Finish…")
    if (!(finish instanceof HTMLElement)) throw new Error("The row offered no Finish action")

    fireEvent.click(finish)
    expect(control).not.toHaveBeenCalledWith("sessions.finishWorktree", expect.anything())
    const confirm = [...row.querySelectorAll("button")].find((button) => button.textContent === "Finish?")
    if (!(confirm instanceof HTMLElement)) throw new Error("The row did not arm its Finish")
    fireEvent.click(confirm)

    await waitFor(() => expect(control).toHaveBeenCalledWith("sessionTasks.openWorkflow", { sessionId: "s-dirty" }))
    expect(control).toHaveBeenCalledWith("sessions.finishWorktree", {
      session: { kind: "sessionId", sessionId: "s-dirty" }, choice: "commit",
    })
    expect(view.container.querySelector(".jamat-finalize")).toBeNull()
    expect(finish.textContent).toBe("Finish…")
  })

  it("offers only Open actions on a row with an open section, and confirms the live list there", async () =>
  {
    const snapshot = SessionsFixtures.svnWorktrees()
    const landed = snapshot.sessions.find((session) => session.sessionId === "s-landed")!
    landed.actions = { sections: [{ kind: "update-main", workflowId: "update-1", title: "Update main copy", badge: "waits", summary: "", open: true,
      rounds: [{ title: "Update", steps: [{ key: "main-update", title: "Update main copy", detail: "", state: "waits", startedAt: null, endedAt: null,
        target: { kind: "none" }, body: { kind: "sessions", sessions: [{ sessionId: "s-coordinator", title: "020 - Coordinator", number: "020" }] } }] }],
      actions: [{ id: "update-main", label: "Update", primary: true, place: "step", confirmLive: ["s-coordinator"] },
        { id: "later", label: "Later", primary: false, place: "step" }],
    }] }
    const client = new AppClientStub({ sidebars: null, failed: false }, false, snapshot)
    client.install()
    vi.spyOn(window.appClient.fileChanges, "list").mockResolvedValue({
      ok: true, value: { ok: false, code: "invalid-context", detail: "The worktree was removed" },
    })
    const original = window.appClient.control.call
    vi.spyOn(window.appClient.control, "call").mockImplementation(async (operation, body) =>
    {
      if (operation === "sessionTasks.openWorkflow")
      {
        client.controlTabs({ kind: "open-session", requestId: "update-tab", sessionId: "s-landed", tabTitle: "Landed" })
        await waitFor(() => expect(client.tabControlAcks).toContainEqual({ requestId: "update-tab", result: {
          kind: "opened", panelId: "terminal:{\"sessionId\":\"s-landed\"}",
        } }))
        client.controlTabs({ kind: "open-workflow", requestId: "update-step", panelId: "terminal:{\"sessionId\":\"s-landed\"}", sessionId: "s-landed" })
        return ControlBridgeFixture.valueOf(operation, { ok: true, value: { panelId: "terminal:{\"sessionId\":\"s-landed\"}" } })
      }
      if (operation === "sessionTasks.list") return ControlBridgeFixture.valueOf(operation, { ok: true, value: {} })
      return original(operation, body)
    })
    const view = render(<MainShell />)
    const tree = await waitFor(() => Sidebars.of(view.container, "Sessions"))
    const row = await waitFor(() =>
    {
      const found = tree.querySelector("[data-session=\"s-landed\"]")
      if (!(found instanceof HTMLElement)) throw new Error("The tree drew no landed row")
      return found
    })
    // The open section runs the update, so the row offers only the way to it.
    expect([...row.querySelectorAll("button.jamat-sessions__action")].map((button) => button.textContent)).toEqual(["Open actions"])
    const open = [...row.querySelectorAll("button")].find((button) => button.textContent === "Open actions")
    if (!(open instanceof HTMLElement)) throw new Error("The landed row offered no Open actions")

    fireEvent.click(open)

    expect((await view.findByRole("list", { name: "Live sessions in the main copy" })).textContent).toBe("020 - Coordinator")
    expect(view.container.querySelector("[role=\"dialog\"]")).toBeNull()
    // Once Session actions is open, the row button also switches to the section's primary action.
    expect([...row.querySelectorAll("button.jamat-sessions__action")].map((button) => button.textContent)).toEqual(["Update"])
    fireEvent.click(within(view.getByRole("region", { name: "Session actions" })).getByRole("button", { name: "Update" }))
    await waitFor(() => expect(client.updates).toEqual([{ sessionId: "s-landed", confirmLive: ["s-coordinator"] }]))
  })

  it("executes the open Session actions primary button from the sessions row after two-click confirmation", async () =>
  {
    const snapshot = SessionsFixtures.svnWorktrees()
    const landed = snapshot.sessions.find((session) => session.sessionId === "s-landed")!
    landed.actions = { sections: [{ kind: "update-main", workflowId: "update-1", title: "Update main copy", badge: "waits", summary: "", open: true,
      rounds: [{ title: "Update", steps: [{ key: "main-update", title: "Update main copy", detail: "", state: "waits", startedAt: null, endedAt: null,
        target: { kind: "none" }, body: { kind: "sessions", sessions: [{ sessionId: "s-coordinator", title: "020 - Coordinator", number: "020" }] } }] }],
      actions: [{ id: "update-main", label: "Update", primary: true, place: "step", confirmLive: ["s-coordinator"] },
        { id: "later", label: "Later", primary: false, place: "step" }],
    }] }
    const client = new AppClientStub({ sidebars: null, failed: false }, false, snapshot)
    client.install()
    vi.spyOn(window.appClient.fileChanges, "list").mockResolvedValue({
      ok: true, value: { ok: false, code: "invalid-context", detail: "The worktree was removed" },
    })
    const original = window.appClient.control.call
    vi.spyOn(window.appClient.control, "call").mockImplementation(async (operation, body) =>
    {
      if (operation === "sessionTasks.openWorkflow")
      {
        client.controlTabs({ kind: "open-session", requestId: "update-tab", sessionId: "s-landed", tabTitle: "Landed" })
        await waitFor(() => expect(client.tabControlAcks).toContainEqual({ requestId: "update-tab", result: {
          kind: "opened", panelId: "terminal:{\"sessionId\":\"s-landed\"}",
        } }))
        client.controlTabs({ kind: "open-workflow", requestId: "update-step", panelId: "terminal:{\"sessionId\":\"s-landed\"}", sessionId: "s-landed" })
        return ControlBridgeFixture.valueOf(operation, { ok: true, value: { panelId: "terminal:{\"sessionId\":\"s-landed\"}" } })
      }
      if (operation === "sessionTasks.list") return ControlBridgeFixture.valueOf(operation, { ok: true, value: {} })
      return original(operation, body)
    })
    const view = render(<MainShell />)
    const tree = await waitFor(() => Sidebars.of(view.container, "Sessions"))
    const row = await waitFor(() =>
    {
      const found = tree.querySelector("[data-session=\"s-landed\"]")
      if (!(found instanceof HTMLElement)) throw new Error("The tree drew no landed row")
      return found
    })

    fireEvent.click(within(row).getByRole("button", { name: "Open actions" }))
    await waitFor(() => expect([...row.querySelectorAll("button.jamat-sessions__action")].map((button) => button.textContent)).toEqual(["Update"]))

    fireEvent.click(within(row).getByRole("button", { name: "Update" }))
    expect([...row.querySelectorAll("button.jamat-sessions__action")].map((button) => button.textContent)).toEqual(["Update?"])
    expect(client.updates).toEqual([])

    fireEvent.click(within(row).getByRole("button", { name: "Update?" }))
    await waitFor(() => expect(client.updates).toEqual([{ sessionId: "s-landed", confirmLive: ["s-coordinator"] }]))
  })

  it("projects Commit files from an active CommitPane split onto the sessions row and commits on confirm", async () =>
  {
    const { client, view } = await mount({ sidebars: null, failed: false })
    const draft: VersioningCommitDraftDto = {
      draftId: "draft-commit-row", sessionId: "s-working", vcs: "svn", source: "svn",
      scopeRoot: "C:/work", scopeTooltip: "C:/work", message: "[App] Ship row commit",
      messageSource: "agent-proposal", proposedByAgent: true, editedByPerson: false,
      phase: { kind: "editing" }, revision: 1,
    }
    const commitFiles: FileChangesWorkingTreeSnapshot = {
      snapshotId: "snap-commit-row", sessionId: "s-working", createdAt: 1,
      source: { requested: "svn", selected: "svn", available: ["svn"], fallbackReason: null },
      defaultBaseline: { baselineId: "base", kind: "svn-base", revision: "HEAD", label: "Base", createdAt: null },
      entries: [{
        fileId: "file:a.ts", path: "C:/work/a.ts", displayPath: "a.ts", nodeKind: "file", status: "modified",
        location: "workspace", previousPath: null, previousDisplayPath: null, modifiedAt: 1, sources: ["vcs"], gitState: null,
      }],
      externalRoots: [], warnings: [],
    }
    vi.spyOn(window.appClient.versioning, "openDraft").mockResolvedValue({
      ok: true, value: { ok: true, value: { draftId: draft.draftId, scopeRoot: draft.scopeRoot, title: "Commit SVN" }, messageApplied: true },
    })
    vi.spyOn(window.appClient.versioning, "readCommit").mockResolvedValue({ ok: true, value: draft })
    vi.spyOn(window.appClient.versioning, "commitFiles").mockResolvedValue({
      ok: true, value: { ok: true, value: commitFiles, checkedPaths: ["C:/work/a.ts"] },
    })
    vi.spyOn(window.appClient.versioning, "editCommit").mockResolvedValue({ ok: true, value: { ok: true, value: draft } })
    const runCommit = vi.spyOn(window.appClient.versioning, "runCommit").mockResolvedValue({
      ok: true, value: { ok: true, revision: "r99" },
    })

    client.controlTabs({ kind: "open-session", requestId: "open-s", sessionId: "s-working", tabTitle: "Working" })
    await waitFor(() => expect(client.tabControlAcks).toContainEqual({
      requestId: "open-s", result: { kind: "opened", panelId: "terminal:{\"sessionId\":\"s-working\"}" },
    }))
    client.controlTabs({
      kind: "open-commit",
      requestId: "open-c",
      panelId: "terminal:{\"sessionId\":\"s-working\"}",
      vcs: "svn",
      scopeRoot: "C:/work",
      title: "Commit SVN",
      messageApplied: true,
    })

    const tree = await waitFor(() => Sidebars.of(view.container, "Sessions"))
    const row = await waitFor(() =>
    {
      const found = tree.querySelector("[data-session=\"s-working\"]")
      if (!(found instanceof HTMLElement)) throw new Error("The tree drew no working row")
      return found
    })
    await waitFor(() =>
    {
      const button = within(row).queryByRole("button", { name: "Commit files" })
      expect(button).not.toBeNull()
      expect(button).toBeEnabled()
    })

    fireEvent.click(within(row).getByRole("button", { name: "Commit files" }))
    expect([...row.querySelectorAll("button.jamat-sessions__action")].map((button) => button.textContent)).toEqual(["Commit files?"])
    expect(runCommit).not.toHaveBeenCalled()

    fireEvent.click(within(row).getByRole("button", { name: "Commit files?" }))
    await waitFor(() => expect(runCommit).toHaveBeenCalledWith(expect.objectContaining({
      draftId: "draft-commit-row",
      snapshotId: "snap-commit-row",
      fileIds: ["file:a.ts"],
      message: "[App] Ship row commit",
      includeExternals: true,
    })))
  })

  it("draws a running Finish as its mark, which opens the actions, and offers no Open actions press (Finish 072)", async () =>
  {
    const snapshot = SessionsFixtures.svnWorktrees()
    const landed = snapshot.sessions.find((session) => session.sessionId === "s-landed")!
    landed.actions = { sections: [{ kind: "finish", workflowId: "finish-1", title: "Finish", badge: "committing", summary: "Committing r814", open: true,
      rounds: [{ title: "Finish", steps: [{ key: "committing", title: "Commit", detail: "", state: "running", startedAt: 1, endedAt: null,
        target: { kind: "none" } }] }], actions: [] }] }
    const client = new AppClientStub({ sidebars: null, failed: false }, false, snapshot)
    client.install()
    const opened: unknown[] = []
    const original = window.appClient.control.call
    vi.spyOn(window.appClient.control, "call").mockImplementation((operation, body) =>
    {
      if (operation === "sessionTasks.openWorkflow")
      {
        opened.push(body)
        return Promise.resolve(ControlBridgeFixture.valueOf(operation, { ok: true, value: { panelId: "terminal:{\"sessionId\":\"s-landed\"}" } }))
      }
      if (operation === "sessionTasks.list") return Promise.resolve(ControlBridgeFixture.valueOf(operation, { ok: true, value: {} }))
      return Promise.resolve(original(operation, body))
    })
    const view = render(<MainShell />)
    const tree = await waitFor(() => Sidebars.of(view.container, "Sessions"))
    const row = await waitFor(() =>
    {
      const found = tree.querySelector("[data-session=\"s-landed\"]")
      if (!(found instanceof HTMLElement)) throw new Error("The tree drew no landed row")
      return found
    })
    expect([...row.querySelectorAll("button.jamat-sessions__action")].map((button) => button.textContent)).toEqual([])
    const mark = row.querySelector(".jamat-sessions__finish--running")
    if (!(mark instanceof HTMLElement)) throw new Error("The row drew no running mark")
    expect(mark).toMatchObject({ textContent: "actions", title: "Committing r814" })
    expect(mark.getAttribute("role")).toBe("button")
    fireEvent.click(mark)
    await waitFor(() => expect(opened).toHaveLength(1))
  })

  it("does not open finalize while another overlay owns the shell", async () =>
  {
    const openFinalize = AppShellTest.captureLateBound<FinalizeAsk>("finalize")
    const { client, view } = await mount({ sidebars: null, failed: false })
    client.run("session.new")
    expect(view.container.querySelector(".jamat-launcher")).toBeTruthy()

    act(() => openFinalize().open(AppShellTest.finalizeAsk()))

    expect(view.container.querySelector(".jamat-finalize")).toBeNull()
    expect(view.container.querySelectorAll(".jamat-launcher")).toHaveLength(1)
  })

  it.each([
    ["no terminal", null],
    ["a shell terminal", "s-shell"],
    ["a non-live agent terminal", "s-lost"],
  ] as const)("refuses Remarkable for %s before mounting its IPC owner", async (_label, sessionId) =>
  {
    if (sessionId === null)
      vi.spyOn(ActiveTerminalStore.prototype, "current").mockReturnValue(null)
    else
      activeTarget(sessionId)
    const has = vi.spyOn(TerminalInputRegistry.prototype, "has").mockReturnValue(true)
    const report = vi.spyOn(AppClientUiReport, "error").mockImplementation(() => undefined)
    const { client, view } = await mount({ sidebars: null, failed: false })
    await waitFor(() => expect(view.container.querySelector("[data-session=\"s-working\"]")).toBeTruthy())

    client.run("tools.remarkable")

    expect(view.container.querySelector(".jamat-remarkable")).toBeNull()
    expect(remarkableOverlayMock.props).toBeNull()
    expect(report).toHaveBeenCalledWith("Select a writable local agent terminal first")
    expect(has).not.toHaveBeenCalled()
  })

  it("refuses a remote terminal before mounting the Remarkable overlay", async () =>
  {
    const panelId = `terminal:${JSON.stringify(TerminalTargetCodec.params({
      kind: "remote",
      remoteEndpointId: "remote-a",
      sessionId: "s-working",
    }))}`
    const remote = WorkspacePanels.activeTerminalOf(panelId)
    expect(remote).toEqual({
      panelId,
      target: { kind: "remote", remoteEndpointId: "remote-a", sessionId: "s-working" },
    })
    vi.spyOn(ActiveTerminalStore.prototype, "current").mockReturnValue(remote)
    const has = vi.spyOn(TerminalInputRegistry.prototype, "has").mockReturnValue(true)
    vi.spyOn(AppClientUiReport, "error").mockImplementation(() => undefined)
    const { client, view } = await mount({ sidebars: null, failed: false })

    client.run("tools.remarkable")

    expect(view.container.querySelector(".jamat-remarkable")).toBeNull()
    expect(has).not.toHaveBeenCalled()
  })

  it("refuses a live agent terminal that has no writable input target", async () =>
  {
    activeTarget("s-working")
    const has = vi.spyOn(TerminalInputRegistry.prototype, "has").mockReturnValue(false)
    const report = vi.spyOn(AppClientUiReport, "error").mockImplementation(() => undefined)
    const { client, view } = await mount({ sidebars: null, failed: false })
    await waitFor(() => expect(view.container.querySelector("[data-session=\"s-working\"]")).toBeTruthy())

    client.run("tools.remarkable")

    expect(has).toHaveBeenCalledWith("s-working")
    expect(view.container.querySelector(".jamat-remarkable")).toBeNull()
    expect(report).toHaveBeenCalledWith("Select a writable local agent terminal first")
  })

  it("opens Remarkable for a live Codex terminal", async () =>
  {
    activeTarget("s-waiting")
    vi.spyOn(TerminalInputRegistry.prototype, "has").mockReturnValue(true)
    const { client, view } = await mount({ sidebars: null, failed: false })
    await waitFor(() => expect(view.container.querySelector("[data-session=\"s-waiting\"]")).toBeTruthy())

    client.run("tools.remarkable")

    expect(view.container.querySelectorAll(".jamat-remarkable")).toHaveLength(1)
  })

  it("opens Remarkable in a holder workspace", async () =>
  {
    activeTarget("s-working")
    vi.spyOn(TerminalInputRegistry.prototype, "has").mockReturnValue(true)
    const { client, view } = await mountHolder()
    await waitFor(() => expect(client.sessionModelReads).toContain("s-working"))

    client.run("tools.remarkable")

    expect(view.container.querySelectorAll(".jamat-remarkable")).toHaveLength(1)
  })

  it("inserts the rendered path only into the session captured before the active tab changes", async () =>
  {
    const active = activeTarget("s-working")
    vi.spyOn(TerminalInputRegistry.prototype, "has").mockReturnValue(true)
    const insert = vi.spyOn(TerminalInputRegistry.prototype, "insert").mockReturnValue(true)
    const { client, view } = await mount({ sidebars: null, failed: false })
    await waitFor(() => expect(view.container.querySelector("[data-session=\"s-working\"]")).toBeTruthy())
    client.run("tools.remarkable")
    expect(remarkableOverlayMock.props).not.toBeNull()

    active.activate("s-waiting")
    let accepted = false
    act(() =>
    {
      accepted = remarkableOverlayMock.props?.onInsert(remarkableOverlayMock.outputPath) ?? false
    })

    expect(accepted).toBe(true)
    expect(insert).toHaveBeenCalledTimes(1)
    expect(insert).toHaveBeenCalledWith("s-working", remarkableOverlayMock.outputPath)
  })

  it("returns insertion refusal for captured session A without falling through to active session B", async () =>
  {
    const active = activeTarget("s-working")
    vi.spyOn(TerminalInputRegistry.prototype, "has").mockReturnValue(true)
    const insert = vi.spyOn(TerminalInputRegistry.prototype, "insert")
      .mockImplementation((sessionId) => sessionId !== "s-working")
    const { client, view } = await mount({ sidebars: null, failed: false })
    await waitFor(() => expect(view.container.querySelector("[data-session=\"s-working\"]")).toBeTruthy())
    client.run("tools.remarkable")

    active.activate("s-waiting")
    let accepted = true
    act(() =>
    {
      accepted = remarkableOverlayMock.props?.onInsert(remarkableOverlayMock.outputPath) ?? true
    })

    expect(accepted).toBe(false)
    expect(insert).toHaveBeenCalledTimes(1)
    expect(insert).toHaveBeenCalledWith("s-working", remarkableOverlayMock.outputPath)
    expect(view.container.querySelectorAll(".jamat-remarkable")).toHaveLength(1)
  })

  it.each([
    ["session.new", ".jamat-launcher"],
    ["session.history", ".jamat-launcher-history"],
    ["settings.open", ".jamat-configuration"],
    ["session.details", ".jamat-session-details"],
  ] as const)("does not open Remarkable over %s", async (command, selector) =>
  {
    vi.spyOn(TerminalInputRegistry.prototype, "has").mockReturnValue(true)
    const { client, view } = await mount({ sidebars: null, failed: false })
    AppShellTest.openSession(view.container, "Alpha worktree")
    await waitFor(() => expect(view.container
      .querySelector("[aria-label=\"Terminal for session s-working\"]")).toBeTruthy())
    client.run(command)
    expect(view.container.querySelector(selector)).toBeTruthy()

    client.run("tools.remarkable")

    expect(view.container.querySelector(".jamat-remarkable")).toBeNull()
    expect(view.container.querySelector(selector)).toBeTruthy()
  })

  it("keeps Remarkable as the sole overlay when all other overlay commands run", async () =>
  {
    vi.spyOn(TerminalInputRegistry.prototype, "has").mockReturnValue(true)
    const { client, view } = await mount({ sidebars: null, failed: false })
    AppShellTest.openSession(view.container, "Alpha worktree")
    await waitFor(() => expect(view.container
      .querySelector("[aria-label=\"Terminal for session s-working\"]")).toBeTruthy())
    client.run("tools.remarkable")
    const remarkable = view.container.querySelector(".jamat-remarkable")
    expect(remarkable).toBeTruthy()

    client.run("session.new")
    client.run("settings.open")
    client.run("session.details")
    client.run("session.history")

    expect(view.container.querySelector(".jamat-launcher")).toBeNull()
    expect(view.container.querySelector(".jamat-configuration")).toBeNull()
    expect(view.container.querySelector(".jamat-session-details")).toBeNull()
    expect(view.container.querySelector(".jamat-remarkable")).toBe(remarkable)
  })

  // A window saved before the tree existed names a view nobody registers any more. It degrades to
  // the side's first registered view rather than failing the restore, which is what lets this
  // change ship without a state migration.
  it("opens a state that still names the retired probe with the sessions tree", async () =>
  {
    const stored = SidebarsState.coerce({
      left: { visible: false, width: 300, activeView: "probeLeft" },
      right: { visible: true, width: 280, activeView: "probeRight" },
    })
    const { view } = await mount({ sidebars: stored, failed: false })

    await waitFor(() => expect(Sidebars.hidden(view.container, "Right Probe")).toBe(false))
    expect(Sidebars.hidden(view.container, "Sessions")).toBe(true)
    expect(Sidebars.of(view.container, "Right Probe").style.width).toBe("280px")
  })

  /**
   * The version and the Host stand together, because both say what this window is running on; the
   * channel keeps the other end of the bar to itself. The gap between the groups is read as an item
   * rather than assumed from the order.
   *
   * The sessions panel used to draw the same reading in its own footer, so the two had to agree
   * about a Host neither of them owned. It is asserted here, in the same test, because it is the
   * same fact: the bar is where this is drawn, and nowhere else is.
   */
  it("reads the Host into the status bar beside the version, and nowhere else", async () =>
  {
    const { view } = await mount({ sidebars: null, failed: false })
    const bar = view.container.querySelector("[aria-label=\"Status\"]")
    if (!(bar instanceof HTMLElement))
      throw new Error("The shell drew no status bar")

    // The welcome panel is in front, so neither terminal widget is drawn and the right group is the
    // channel alone. What separates the pieces on screen is layout, and layout leaves no characters.
    await waitFor(() => expect(AppShellTest.barText(bar)).toEqual([
      "v0.0.0",
      "Updates off",
      "CLI updates",
      "Host v2026.08.04.09.30 · 4 live",
      "|",
      "development",
      "idle 0s",
    ]))
    expect(Sidebars.of(view.container, "Sessions").textContent).not.toContain("Host")
  })

  it("reattaches every restored live session after restarting the Host from the status bar", async () =>
  {
    const { client, view } = await mount({ sidebars: null, failed: false })
    const item = await waitFor(() =>
    {
      const found = view.container.querySelector(".jamat-host-status")
      expect(found?.textContent).toContain("live")
      return found as HTMLElement
    })
    client.restartsPublished.length = 0
    fireEvent.contextMenu(item)
    fireEvent.click(document.querySelector("[role=\"menuitem\"]") as HTMLElement)
    await waitFor(() => expect(client.asked).toHaveLength(1))
    expect(client.asked[0]?.detail).toContain("automatically reopen")
    await waitFor(() => expect(client.restartsPublished).toEqual(
      SessionsFixtures.mixed().sessions.filter((session) => session.life === "live").map((session) => session.sessionId),
    ))
  })

  /**
   * Both terminal widgets are about the tab in front, so both arrive with it and both leave with it:
   * the right group reflows once per switch rather than twice. This is the supersession of the
   * earlier "draw the usage widget unconditionally" decision, and the order is the contract - the
   * model reading stands before the usage it explains, and the channel keeps the edge.
   */
  it("draws the session model before the usage widget, and only for a terminal tab", async () =>
  {
    const { client, view } = await mount({ sidebars: null, failed: false })
    const bar = view.container.querySelector("[aria-label=\"Status\"]")
    if (!(bar instanceof HTMLElement))
      throw new Error("The shell drew no status bar")
    await waitFor(() => expect(AppShellTest.barText(bar)).toContain("development"))
    expect(AppShellTest.barText(bar).join("")).not.toContain("S: 42%")

    AppShellTest.openSession(view.container, "Alpha worktree")

    // Claude's own line, and the arrow to its usage page: the tab in front is a Claude terminal.
    // The Compact button is part of the model item's own text: it sits inside the widget, and since
    // it no longer waits for a fill threshold it is there for every live session.
    await waitFor(() => expect(AppShellTest.barText(bar)).toEqual([
      "v0.0.0",
      "Updates off",
      "CLI updates",
      "Host v2026.08.04.09.30 · 4 live",
      "NodeJs / AppJamatV3 / Alpha worktree",
      "|",
      "Sonnet 4.5 · high · 90k / 1M · 9%Compact",
      "S: 42% [████░░░░░░], W: 12% [█░░░░░░░░░]↗",
      "development",
      "idle 0s",
    ]))
    expect(client.sessionModelReads).toEqual(["s-working"])
  })

  /**
   * The one case that would otherwise leave a separator standing on its own for the life of the tab:
   * a session whose transcript says nothing yet, or nothing ever. The usage widget still draws,
   * because what is left of a provider's limits is true whether or not this session has spoken -
   * and this tab is a Codex one, so what it draws is the placeholder of a provider with nothing
   * behind it. That is the one reading the narrowing does NOT hide: hiding it there would leave a
   * user with no credentials no way of ever learning the reading exists.
   */
  it("draws no model slot at all for a terminal whose session has said nothing", async () =>
  {
    const { view } = await mount({ sidebars: null, failed: false })
    const bar = view.container.querySelector("[aria-label=\"Status\"]")
    if (!(bar instanceof HTMLElement))
      throw new Error("The shell drew no status bar")

    AppShellTest.openSession(view.container, "Beta worktree")

    await waitFor(() => expect(AppShellTest.barText(bar)).toEqual([
      "v0.0.0",
      "Updates off",
      "CLI updates",
      "Host v2026.08.04.09.30 · 4 live",
      "NodeJs / AppJamatV3 / Beta worktree",
      "|",
      "-",
      "development",
      "idle 0s",
    ]))
  })

  it("shows the window name and reacts to a pushed appearance", async () =>
  {
    const client = new AppClientStub({ sidebars: null, failed: false })
    client.windowInfo = {
      windowId: "holder-1",
      role: "holder",
      name: "Review",
      color: AppShellTest.color(1),
    }
    client.install()
    await WindowInfoStore.start()
    const view = render(<HolderShell />)
    const bar = view.container.querySelector("[aria-label=\"Status\"]")
    if (!(bar instanceof HTMLElement))
      throw new Error("The shell drew no status bar")

    await waitFor(() => expect(bar.textContent).toContain("Review"))
    expect(document.documentElement.style.getPropertyValue("--window-color"))
      .toBe(AppShellTest.color(1))

    client.pushWindowAppearance({ name: "Logs", color: AppShellTest.color(2) })

    await waitFor(() => expect(bar.textContent).toContain("Logs"))
    expect(document.title).toBe("Jamat V3 - Logs")
  })

  it("shares one sessions reader between the tree, Host status and restart chain", async () =>
  {
    const { client, view } = await mount({ sidebars: null, failed: false })

    await waitFor(() => expect(view.container.querySelector("[data-session=\"s-working\"]"))
      .toBeTruthy())
    expect(client.sessionSnapshotReads).toBe(1)
    expect(client.sessionSnapshotSubscriptions).toBe(1)

    client.pushSessionsChanged()
    await waitFor(() => expect(client.sessionSnapshotReads).toBe(2))
    await new Promise((resolve) => setTimeout(resolve, 150))

    expect(client.sessionSnapshotReads).toBe(2)
    expect(client.sessionSnapshotSubscriptions).toBe(1)
  })

  /**
   * One reader per DOCUMENT, and no more. Each of the three below is its own window in the real
   * application, so three readers is the floor rather than a leak; what the rule forbids is a second
   * reader inside one of them, which is why the counts move by exactly three.
   */
  it("gives one main and two holder documents one sessions reader each", async () =>
  {
    const client = new AppClientStub({ sidebars: null, failed: false })
    client.install()
    render(<><MainShell /><HolderShell /><HolderShell /></>)

    await waitFor(() => expect(client.sessionSnapshotReads).toBe(3))
    expect(client.sessionSnapshotSubscriptions).toBe(3)

    client.pushSessionsChanged()

    await waitFor(() => expect(client.sessionSnapshotReads).toBe(6))
    expect(client.sessionSnapshotSubscriptions).toBe(3)
  })

  /**
   * The other opener, and the one that carries something: a project row writes the project into the
   * intent, so the card skips the screen that picks one and opens on the screen that starts a
   * session. Reaching that screen is what asks the Host for a number, which is why the shell's stub
   * answers `nextNumber` at all.
   */
  it("opens the launcher on the create screen from a project row", async () =>
  {
    const { view } = await mount({ sidebars: null, failed: false })
    const button = [...Sidebars.of(view.container, "Sessions").querySelectorAll("button")]
      .find((node) => node.getAttribute("aria-label") === "+ Session in AppJamatV3")
    if (!(button instanceof HTMLElement))
      throw new Error("The sessions tree drew no launch button on a project row")

    fireEvent.click(button)

    expect(view.container.querySelector(".jamat-launcher")).toBeTruthy()
    await waitFor(() =>
      expect(view.container.querySelector(".jamat-launcher-create")).toBeTruthy())
  })

  /**
   * The two halves of one derivation, compared by running them: the tab is opened from the params
   * the tree hands over, and closed from a panel id this file builds again from the same session.
   * `panelIdOf` is the params stringified, so a key added on one side and not the other closes
   * nothing at all while every other test stays green.
   */
  it("takes the tab of an ordinary session away when that session is stopped", async () =>
  {
    const snapshot = SessionsFixtures.mixed()
    delete snapshot.sessions.find((session) => session.sessionId === "s-working")!.worktree
    const client = new AppClientStub({ sidebars: null, failed: false }, false, snapshot)
    client.install()
    const view = render(<MainShell />)
    await waitFor(() => expect(view.container.querySelector("[data-session=\"s-working\"]")).toBeTruthy())
    const tree = Sidebars.of(view.container, "Sessions")
    const row = tree.querySelector("[data-session=\"s-working\"]")
    if (!(row instanceof HTMLElement))
      throw new Error("The sessions tree drew no row for the live session")
    const open = [...row.querySelectorAll("button")]
      .find((node) => node.textContent === "Alpha worktree")
    if (!open)
      throw new Error("The session row draws no title to open it by")

    fireEvent.click(open)
    await waitFor(() => expect(view.container
      .querySelector("[aria-label=\"Terminal for session s-working\"]")).toBeTruthy())

    // Twice: Finish is armed by the first click and acts on the second.
    const finish = [...row.querySelectorAll("button")].find((node) => node.textContent === "Finish")
    if (!finish)
      throw new Error("The session row offers no finish")
    fireEvent.click(finish)
    fireEvent.click(finish)

    await waitFor(() => expect(view.container
      .querySelector("[aria-label=\"Terminal for session s-working\"]")).toBeNull())
  })

  /**
   * The question is the client's and the operation is the library's. It is asked only while
   * something is running, because that is when a restart throws away an answer somebody waits for.
   */
  it("asks before restarting a live session, and restarts it once the answer is yes", async () =>
  {
    const { client, view } = await mount({ sidebars: null, failed: false })
    AppShellTest.openSession(view.container, "Alpha worktree")
    await waitFor(() => expect(view.container
      .querySelector("[aria-label=\"Terminal for session s-working\"]")).toBeTruthy())

    client.run("session.restart")

    await waitFor(() => expect(client.restarted).toEqual(["s-working"]))
    expect(client.asked).toEqual([{
      message: "Restart this session?",
      detail: "The process running now will be stopped, and the conversation resumed in a new one.",
    }])
  })

  it("restarts nothing when the question is answered no", async () =>
  {
    const { client, view } = await mount({ sidebars: null, failed: false })
    client.confirmAnswer = false
    AppShellTest.openSession(view.container, "Alpha worktree")
    await waitFor(() => expect(view.container
      .querySelector("[aria-label=\"Terminal for session s-working\"]")).toBeTruthy())

    client.run("session.restart")

    await waitFor(() => expect(client.asked).toHaveLength(1))
    expect(client.restarted).toEqual([])
  })

  // Nothing is running, so there is no answer to lose and nothing to ask about.
  it("restarts an interrupted session without asking", async () =>
  {
    const { client, view } = await mount({ sidebars: null, failed: false })
    AppShellTest.openSession(view.container, "Lost claude")
    await waitFor(() => expect(view.container
      .querySelector("[aria-label=\"Terminal for session s-lost\"]")).toBeTruthy())

    client.run("session.restart")

    await waitFor(() => expect(client.restarted).toEqual(["s-lost"]))
    expect(client.asked).toEqual([])
  })

  /*
   * The commands that start work beside a session ask before they act, and this is the one whose
   * answer only the library can compose: the card collects a name, the fork itself is the library's
   * from the record. Nothing is forked until the card is submitted, and what the card opens on is
   * Continue/Fork with that session standing as its chosen row.
   */
  it("opens the fork card on the session of the tab in front and forks what it names", async () =>
  {
    const { client, view } = await mount({ sidebars: null, failed: false })
    AppShellTest.openSession(view.container, "Alpha worktree")
    await waitFor(() => expect(view.container
      .querySelector("[aria-label=\"Terminal for session s-working\"]")).toBeTruthy())

    client.run("session.fork")

    await waitFor(() =>
      expect(view.container.querySelector(".jamat-launcher-create")).toBeTruthy())
    expect(client.forked).toEqual([])
    // The session it would branch is the row the list stands on, and the name field opens holding
    // that session's name.
    expect(AppShellTest.launcherRow(view.container)).toBe("Alpha worktreethis sessionC")
    expect(AppShellTest.launcherName(view.container)).toBe("Alpha worktree")

    fireEvent.click(AppShellTest.launcherStart(view.container))

    await waitFor(() =>
      expect(client.forked).toEqual([{ sessionId: "s-working", name: "Alpha worktree" }]))
    await waitFor(() => expect(view.container
      .querySelector("[aria-label=\"Terminal for session forked-1\"]")).toBeTruthy())
  })

  it("copies the project folder of the tab in front", async () =>
  {
    const { client, view } = await mount({ sidebars: null, failed: false })
    AppShellTest.openSession(view.container, "Alpha worktree")
    await waitFor(() => expect(view.container
      .querySelector("[aria-label=\"Terminal for session s-working\"]")).toBeTruthy())

    client.run("tab.copyProjectFolder")

    await waitFor(() => expect(client.copied).toEqual(["C:/Projects/NodeJs/AppJamatV3"]))
  })

  /**
   * The block a person hands to a SECOND agent. Nothing about it is composed here - the library
   * writes the text - so what these two hold is the route: a bare argument asks this machine, an
   * endpoint asks what the paired computer last sent, and both end in the same clipboard.
   */
  it("copies the session id of the tab in front", async () =>
  {
    const { client, view } = await mount({ sidebars: null, failed: false })
    AppShellTest.openSession(view.container, "Alpha worktree")
    await waitFor(() => expect(view.container
      .querySelector("[aria-label=\"Terminal for session s-working\"]")).toBeTruthy())

    client.run("session.copyReference")

    await waitFor(() => expect(client.referenced).toEqual(["s-working"]))
    expect(client.copied).toEqual(["AppJamatV3 session local s-working"])
    expect(client.remoteReferenced).toEqual([])
  })

  it("asks the paired computer for a session id named with an endpoint", async () =>
  {
    const commandsOf = AppShellTest.captureCommands()
    const { client, view } = await mount({ sidebars: null, failed: false })
    await waitFor(() => expect(view.container.textContent).toContain("Alpha worktree"))

    act(() => void commandsOf().execute("session.copyReference", {
      sessionId: "s-remote",
      remoteEndpointId: "endpoint-a",
    }))

    await waitFor(() => expect(client.remoteReferenced).toEqual(["endpoint-a:s-remote"]))
    expect(client.copied).toEqual(["AppJamatV3 session remote s-remote"])
    expect(client.referenced).toEqual([])
  })

  /**
   * The explicit target the tree's menu will send. The tab in front is a LIVE session, whose
   * restart asks first - so the question not being asked is the proof the argument won over the
   * active-tab fallback.
   */
  it("restarts the named session rather than the one behind the active tab", async () =>
  {
    const commandsOf = AppShellTest.captureCommands()
    const { client, view } = await mount({ sidebars: null, failed: false })
    AppShellTest.openSession(view.container, "Alpha worktree")
    await waitFor(() => expect(view.container
      .querySelector("[aria-label=\"Terminal for session s-working\"]")).toBeTruthy())

    act(() => void commandsOf().execute("session.restart", { sessionId: "s-lost" }))

    await waitFor(() => expect(client.restarted).toEqual(["s-lost"]))
    expect(client.asked).toEqual([])
  })

  // The Compact precedent: a window holding no live terminal for the session refuses with a log.
  it("opens the named session actions through the existing local control operation without a terminal", async () =>
  {
    const commandsOf = AppShellTest.captureCommands()
    await mount({ sidebars: null, failed: false })
    const call = vi.spyOn(AppControl, "call").mockResolvedValue({ ok: true, value: { ok: true, value: { panelId: "history" } } } as never)
    act(() => void commandsOf().execute("session.showActions", { sessionId: "s-lost" }))
    await waitFor(() => expect(call).toHaveBeenCalledWith("sessionTasks.openWorkflow", { sessionId: "s-lost" }))
  })

  it("clears the bot state of the named session through sessions.automation", async () =>
  {
    const commandsOf = AppShellTest.captureCommands()
    await mount({ sidebars: null, failed: false })
    const call = vi.spyOn(AppControl, "call").mockResolvedValue({ ok: true, value: { ok: true, value: { sessionId: "s-lost", automationState: null } } } as never)
    act(() => void commandsOf().execute("session.clearAutomationState", { sessionId: "s-lost" }))
    await waitFor(() => expect(call).toHaveBeenCalledWith("sessions.automation",
      { session: { kind: "sessionId", sessionId: "s-lost" }, state: null }))
  })

  it("reports a refused clear through the command error path and keeps the chip", async () =>
  {
    const commandsOf = AppShellTest.captureCommands()
    await mount({ sidebars: null, failed: false })
    const errors = vi.spyOn(console, "error").mockImplementation(() => {})
    vi.spyOn(AppControl, "call").mockResolvedValue({ ok: true, value: { ok: false, error: { code: "operation-failed", detail: "no such session", data: { sourceCode: "not-found" } } } } as never)
    act(() => void commandsOf().execute("session.clearAutomationState", { sessionId: "s-lost" }))
    await waitFor(() => expect(errors).toHaveBeenCalledWith(expect.stringContaining("no such session")))
  })

  it("logs and does nothing for a compact whose named session has no terminal here", async () =>
  {
    const commandsOf = AppShellTest.captureCommands()
    await mount({ sidebars: null, failed: false })
    const errors = vi.spyOn(console, "error").mockImplementation(() => {})

    act(() => void commandsOf().execute("session.compact", { sessionId: "s-working" }))

    expect(errors).toHaveBeenCalledWith(
      "[app-client-ui] compact: no live terminal is attached for session s-working",
    )
  })

  // A tree row needs no open tab: the target names no panel, and the new tab lands by default.
  it("forks a named session with no open tab and opens a tab for what came back", async () =>
  {
    const commandsOf = AppShellTest.captureCommands()
    const { client, view } = await mount({ sidebars: null, failed: false })
    await waitFor(() => expect(view.container.textContent).toContain("Alpha worktree"))

    act(() => void commandsOf().execute("session.fork", { sessionId: "s-working" }))

    await waitFor(() =>
      expect(view.container.querySelector(".jamat-launcher-create")).toBeTruthy())
    fireEvent.click(AppShellTest.launcherStart(view.container))

    await waitFor(() =>
      expect(client.forked).toEqual([{ sessionId: "s-working", name: "Alpha worktree" }]))
    await waitFor(() => expect(view.container
      .querySelector("[aria-label=\"Terminal for session forked-1\"]")).toBeTruthy())
  })

  it("resumes the named stopped session directly while another session has the active tab", async () =>
  {
    const commandsOf = AppShellTest.captureCommands()
    const { client, view } = await mount({ sidebars: null, failed: false })
    await waitFor(() => expect(view.container.textContent).toContain("Lost claude"))
    AppShellTest.openSession(view.container, "Alpha worktree")
    await view.findByLabelText("Terminal for session s-working")

    // The restart chain reopens lost sessions of its own accord, so what this test reads is what
    // the command added: everything before the click belongs to the shell's own startup.
    const before = { reopened: client.reopened.length, published: client.restartsPublished.length }
    act(() => void commandsOf().execute("session.resume", { sessionId: "s-lost" }))

    await waitFor(() => expect(client.reopened.slice(before.reopened)).toEqual(["s-lost"]))
    expect(view.container.querySelector(".jamat-launcher")).toBeNull()
    expect(client.asked).toEqual([])
    expect(client.restartsPublished.slice(before.published)).toEqual(["s-lost"])
    await waitFor(() => expect(view.container
      .querySelector("[aria-label=\"Terminal for session s-lost\"]")).toBeTruthy())
  })

  it.each(["claude", "codex"] as const)("resumes an exited %s session from its active tab without a picker", async (agentId) =>
  {
    const snapshot = SessionsFixtures.mixed()
    const ended = snapshot.sessions.find((session) => session.sessionId === "s-ended")!
    ended.agent = { agentId, nativeSessionId: "native-ended" }
    expect(ended.exitCode).toBe(1)
    const client = new AppClientStub({ sidebars: null, failed: false }, false, snapshot)
    client.install()
    const view = render(<MainShell />)
    await waitFor(() => expect(view.container.textContent).toContain("Ended codex"))
    AppShellTest.openSession(view.container, "Ended codex")
    await view.findByLabelText("Terminal for session s-ended")
    const published = vi.spyOn(window.appClient.tabs, "publishTerminalRestarted")
    const reopened = vi.spyOn(client.sessionCalls, "reopen")

    client.run("session.resume")

    await waitFor(() => expect(reopened).toHaveBeenCalledWith("s-ended"))
    await waitFor(() => expect(published).toHaveBeenCalledWith("s-ended"))
    expect(reopened.mock.invocationCallOrder[0]).toBeLessThan(published.mock.invocationCallOrder[0])
    expect(view.container.querySelector(".jamat-launcher")).toBeNull()
    expect(client.asked).toEqual([])
    expect(view.getAllByLabelText("Terminal for session s-ended")).toHaveLength(1)
  })

  it("reports a refused resume without publishing a restart or opening its terminal", async () =>
  {
    const commandsOf = AppShellTest.captureCommands()
    const { client, view } = await mount({ sidebars: null, failed: false })
    await waitFor(() => expect(view.container.textContent).toContain("Ended codex"))
    const reopened = vi.spyOn(client.sessionCalls, "reopen").mockResolvedValue({
      ok: true, value: { ok: false, code: "live-refused", detail: "The session is already running." },
    })
    const published = vi.spyOn(window.appClient.tabs, "publishTerminalRestarted")
    const errors = vi.spyOn(AppClientUiReport, "error").mockImplementation(() => {})

    act(() => void commandsOf().execute("session.resume", { sessionId: "s-ended" }))

    await waitFor(() => expect(errors).toHaveBeenCalledWith(
      "Resuming the session failed: live-refused: The session is already running.",
    ))
    expect(reopened).toHaveBeenCalledWith("s-ended")
    expect(published).not.toHaveBeenCalledWith("s-ended")
    expect(view.queryByLabelText("Terminal for session s-ended")).toBeNull()
    expect(view.container.querySelector(".jamat-launcher")).toBeNull()
  })

  /*
   * The other three of that block. They start nothing themselves: what arrives is an ordinary create
   * from the card, which is what makes it a session of the tree with a number rather than the
   * unnamed plain tab this used to open.
   */
  it("opens the create card on the session a new-beside command names", async () =>
  {
    const commandsOf = AppShellTest.captureCommands()
    const { view } = await mount({ sidebars: null, failed: false })
    await waitFor(() => expect(view.container.textContent).toContain("Alpha worktree"))

    act(() => void commandsOf().execute("session.newBeside", { sessionId: "s-working" }))

    await waitFor(() =>
      expect(view.container.querySelector(".jamat-launcher-create")).toBeTruthy())
    // A fresh session in the same place: nothing is being acted on, so no row stands for one.
    expect(AppShellTest.launcherRow(view.container)).toBeNull()
    expect(AppShellTest.launcherName(view.container)).toBe("Alpha worktree")
  })

  it("opens the create card prefilled with the referenced session and chosen agent on a reference command", async () =>
  {
    const commandsOf = AppShellTest.captureCommands()
    const { view } = await mount({ sidebars: null, failed: false })
    await waitFor(() => expect(view.container.textContent).toContain("Alpha worktree"))

    act(() => void commandsOf().execute("session.newReferenceInAntigravity", { sessionId: "s-working" }))

    await waitFor(() =>
      expect(view.container.querySelector(".jamat-launcher-create")).toBeTruthy())
    expect(AppShellTest.launcherRow(view.container)).toBeNull()
    expect(AppShellTest.launcherName(view.container)).toBe("Alpha worktree")
    expect(view.container.textContent).toContain("Reference")
    expect(view.container.textContent).toContain("Alpha worktree")
    expect(view.getByRole("button", { name: /Antigravity/ }).getAttribute("aria-pressed")).toBe("true")
  })

  // F3 and Shift+F3 aim at the tab in front: the native menu sends no session.
  it.each([
    ["session.newInProject", false],
    ["session.newLinked", true],
  ] as const)("opens %s on the active session in its worktree, focused on the name", async (id, linked) =>
  {
    const commandsOf = AppShellTest.captureCommands()
    const { view } = await mount({ sidebars: null, failed: false })
    await waitFor(() => expect(view.container.textContent).toContain("Alpha worktree"))
    AppShellTest.openSession(view.container, "Alpha worktree")
    await view.findByLabelText("Terminal for session s-working")

    act(() => void commandsOf().execute(id))

    await waitFor(() =>
      expect(view.container.querySelector(".jamat-launcher-create")).toBeTruthy())
    expect(AppShellTest.launcherName(view.container)).toBe("Alpha worktree")
    await waitFor(() => expect(document.activeElement).toBe(view.getByRole("textbox", { name: "Session name" })))
    expect(view.getByRole("button", { name: /Same worktree/ }).getAttribute("aria-pressed")).toBe("true")
    expect(view.container.textContent).toContain(".worktrees/alpha")
    expect(view.container.textContent?.includes("Linked to")).toBe(linked)
  })

  it.each([false, true])("opens a document without switching sessions when the target tab already exists: %s", async (existing) =>
  {
    const { client, view } = await mount({ sidebars: null, failed: false })
    // Keep the restored item so this exercises background placement, not missing-file cleanup.
    vi.spyOn(window.appClient.fileViewer, "restore").mockResolvedValue({
      ok: true, value: { ok: false, code: "proof-expired", detail: "Open the path again." },
    })
    vi.spyOn(window.appClient.fileChanges, "list").mockResolvedValue({
      ok: true, value: { ok: false, code: "invalid-context", detail: "File changes unavailable" },
    })
    if (existing)
    {
      AppShellTest.keepSession(view.container, "Beta worktree")
      await view.findByLabelText("Terminal for session s-waiting")
    }
    AppShellTest.openSession(view.container, "Alpha worktree")
    await view.findByLabelText("Terminal for session s-working")
    const activeTitle = (): string | null | undefined => view.container.querySelector(".jamat-tab.is-active .jamat-tab__title")?.textContent
    expect(activeTitle()).toBe("AppJamatV3 - Alpha worktree")
    const panelId = "terminal:{\"sessionId\":\"s-waiting\"}"
    client.controlTabs({ kind: "open-session", requestId: "background-session", sessionId: "s-waiting",
      tabTitle: "AppJamatV3 - Beta worktree", activate: false })
    await waitFor(() => expect(client.tabControlAcks).toContainEqual({ requestId: "background-session", result: { kind: "opened", panelId } }))
    client.controlTabs({ kind: "open-file", requestId: "background-file", panelId,
      source: { kind: "workspace", sessionId: "s-waiting", path: "C:/work/report.md" }, documentKey: "background-file", title: "report.md" })
    await waitFor(() => expect(client.tabControlAcks).toContainEqual({ requestId: "background-file", result: { kind: "file-opened", panelId } }))
    expect(activeTitle()).toBe("AppJamatV3 - Alpha worktree")
    await waitFor(() => expect(client.savedLayouts.at(-1)).toContain("background-file"))
    const layout = JSON.parse(client.savedLayouts.at(-1)!) as { panels: Record<string, { params: { split: { items: unknown[] } } }> }
    expect(layout.panels[panelId].params.split.items).toContainEqual(expect.objectContaining({ key: "background-file" }))
    AppShellTest.openSession(view.container, "Beta worktree")
    await view.findByLabelText("Split file")
    expect(await view.findByText("proof-expired: Open the path again.")).toBeVisible()
    expect(activeTitle()).toBe("AppJamatV3 - Beta worktree")
    expect(AppShellTest.previewTabTitles(view.container)).toEqual(["AppJamatV3 - Alpha worktree"])
  })

  it.each([false, true])("keeps an existing preview replaceable after a CLI document open with activation %s", async (activate) =>
  {
    const { client, view } = await mount({ sidebars: null, failed: false })
    vi.spyOn(window.appClient.fileViewer, "restore").mockResolvedValue({
      ok: true, value: { ok: false, code: "proof-expired", detail: "Open the path again." },
    })
    vi.spyOn(window.appClient.fileChanges, "list").mockResolvedValue({
      ok: true, value: { ok: false, code: "invalid-context", detail: "File changes unavailable" },
    })
    AppShellTest.openSession(view.container, "Alpha worktree")
    await view.findByLabelText("Terminal for session s-working")
    AppShellTest.keepSession(view.container, "Beta worktree")
    await view.findByLabelText("Terminal for session s-waiting")
    const panelId = "terminal:{\"sessionId\":\"s-working\"}"
    client.controlTabs({ kind: "open-session", requestId: "preview-session", sessionId: "s-working",
      tabTitle: "AppJamatV3 - Alpha worktree", activate })
    await waitFor(() => expect(client.tabControlAcks).toContainEqual({ requestId: "preview-session", result: { kind: "opened", panelId } }))
    expect(AppShellTest.previewTabTitles(view.container)).toEqual(["AppJamatV3 - Alpha worktree"])
    client.controlTabs({ kind: "open-file", requestId: "preview-file", panelId,
      source: { kind: "workspace", sessionId: "s-working", path: "C:/work/report.md" }, documentKey: "preview-file", title: "report.md" })
    await waitFor(() => expect(client.tabControlAcks).toContainEqual({ requestId: "preview-file", result: { kind: "file-opened", panelId } }))
    expect(view.container.querySelector(".jamat-tab.is-active .jamat-tab__title")?.textContent)
      .toBe(activate ? "AppJamatV3 - Alpha worktree" : "AppJamatV3 - Beta worktree")
    expect(AppShellTest.previewTabTitles(view.container)).toEqual(["AppJamatV3 - Alpha worktree"])

    client.controlTabs({ kind: "close-panel", requestId: "close-beta", panelId: "terminal:{\"sessionId\":\"s-waiting\"}" })
    await waitFor(() => expect(view.queryByLabelText("Terminal for session s-waiting")).toBeNull())
    AppShellTest.openSession(view.container, "Beta worktree")
    await view.findByLabelText("Terminal for session s-waiting")
    expect(view.queryByLabelText("Terminal for session s-working")).toBeNull()
    AppShellTest.openSession(view.container, "Alpha worktree")
    await view.findByLabelText("Split file")
    expect(await view.findByText("proof-expired: Open the path again.")).toBeVisible()
    expect(AppShellTest.previewTabTitles(view.container)).toEqual(["AppJamatV3 - Alpha worktree"])
  })

  it("opens a tab from the tree as a preview", async () =>
  {
    const { view } = await mount({ sidebars: null, failed: false })
    await waitFor(() => expect(view.container.textContent).toContain("Alpha worktree"))

    AppShellTest.openSession(view.container, "Alpha worktree")

    await waitFor(() => expect(view.container
      .querySelector("[aria-label=\"Terminal for session s-working\"]")).toBeTruthy())
    expect(AppShellTest.previewTabTitles(view.container)).toEqual(["AppJamatV3 - Alpha worktree"])
  })

  // The browser sends both clicks before the double: the tab opens provisionally and is then kept.
  it("keeps the tab the tree row was double-clicked on", async () =>
  {
    const { view } = await mount({ sidebars: null, failed: false })
    await waitFor(() => expect(view.container.textContent).toContain("Alpha worktree"))

    AppShellTest.openSession(view.container, "Alpha worktree")
    AppShellTest.openSession(view.container, "Alpha worktree")
    AppShellTest.keepSession(view.container, "Alpha worktree")

    await waitFor(() => expect(view.container
      .querySelector("[aria-label=\"Terminal for session s-working\"]")).toBeTruthy())
    await waitFor(() => expect(AppShellTest.previewTabTitles(view.container)).toEqual([]))
  })

  // One preview per window: the second row REPLACES the first rather than stacking beside it.
  it("replaces the preview when another row is clicked", async () =>
  {
    const { view } = await mount({ sidebars: null, failed: false })
    await waitFor(() => expect(view.container.textContent).toContain("Alpha worktree"))

    AppShellTest.openSession(view.container, "Alpha worktree")
    await waitFor(() => expect(view.container
      .querySelector("[aria-label=\"Terminal for session s-working\"]")).toBeTruthy())
    AppShellTest.openSession(view.container, "Beta worktree")

    await waitFor(() => expect(AppShellTest.previewTabTitles(view.container))
      .toEqual(["AppJamatV3 - Beta worktree"]))
    expect(view.container.querySelector("[aria-label=\"Terminal for session s-working\"]")).toBeNull()
  })

  it("isolates WorkspaceShell from status-bar model, attention and active-terminal updates", async () =>
  {
    const { view, client } = await mount({ sidebars: null, failed: false })
    await waitFor(() => expect(view.container.textContent).toContain("Alpha worktree"))
    const bar = view.container.querySelector("[aria-label=\"Status\"]")
    if (!(bar instanceof HTMLElement))
      throw new Error("The shell drew no status bar")
    await waitFor(() => expect(bar.textContent).toContain("v0.0.0"))

    const sidebarRenderSpy = vi.spyOn(AppShellSidebars, "render")
    sidebarRenderSpy.mockClear()

    // Focus switch + sessionModel load updates the status bar without re-rendering WorkspaceShell.
    AppShellTest.openSession(view.container, "Alpha worktree")
    await waitFor(() => expect(bar.textContent).toContain("Sonnet 4.5"))
    expect(bar.textContent).toContain("AppJamatV3")
    expect(sidebarRenderSpy).not.toHaveBeenCalled()

    // Attention queue update renders in the status bar without re-rendering WorkspaceShell.
    client.pushAttentionChanged({
      revision: 1,
      items: [{
        key: "att-1",
        kind: "commit-review",
        sessionId: "s-working",
        title: "Alpha worktree",
      }],
      timing: { lastInputAt: Date.now(), switchAt: null, reason: "holding" },
    })
    await waitFor(() => expect(bar.textContent).toContain("! 1"))
    expect(sidebarRenderSpy).not.toHaveBeenCalled()

    // Switching active terminal updates status bar project/model without re-rendering WorkspaceShell.
    AppShellTest.openSession(view.container, "Beta worktree")
    await waitFor(() => expect(bar.textContent).not.toContain("Sonnet 4.5"))
    expect(sidebarRenderSpy).not.toHaveBeenCalled()
    sidebarRenderSpy.mockRestore()
  })
})

class AppShellTest
{
  private static readonly paletteTokensConst = [
    "red", "orange", "amber", "green", "teal", "cyan",
    "sky", "blue", "indigo", "violet", "magenta", "rose",
  ] as const

  static color(index: number): string
  {
    return `#${index.toString(16).padStart(6, "0")}`
  }

  /** What the launcher's create card is holding in its name field. */
  static launcherName(container: HTMLElement): string
  {
    const input = container.querySelector(".jamat-launcher-create__name-input")
    if (!(input instanceof HTMLInputElement))
      throw new Error("The launcher drew no name field")
    return input.value
  }

  /** The row Continue/Fork stands on, or null where the card is acting on no session at all. */
  static launcherRow(container: HTMLElement): string | null
  {
    const row = container.querySelector(
      ".jamat-launcher-create__session-row.jamat-launcher__row--selected")
    return row === null ? null : row.textContent
  }

  static launcherStart(container: HTMLElement): HTMLElement
  {
    const button = container.querySelector(".jamat-launcher__start-button")
    if (!(button instanceof HTMLElement))
      throw new Error("The launcher drew no start button")
    return button
  }

  /** The bar as a run of text per item, with the gap between the two groups read as an item too. */
  static barText(bar: HTMLElement): (string | null)[]
  {
    return [...bar.children].map((node) =>
      node.classList.contains("jamat-status__spacer") ? "|" : node.textContent)
  }

  /**
   * The registry the shell wired, captured at the one call every composition makes. The tests above
   * hand the explicit target to the same `execute` the tree's row menu calls, without mounting the
   * tree. Restored by the suite's `restoreAllMocks`.
   */
  static captureCommands(): () => CommandRegistry
  {
    let captured: CommandRegistry | null = null
    const record = (registry: CommandRegistry): void => { captured = registry }
    // eslint-disable-next-line typescript/unbound-method -- forwarded via .call(this, ...) inside prototype spy
    const original = CommandRegistry.prototype.assertCovers
    vi.spyOn(CommandRegistry.prototype, "assertCovers")
      .mockImplementation(function (this: CommandRegistry, commands: readonly CommandDescriptor[])
      {
        record(this)
        original.call(this, commands)
      })
    return () =>
    {
      if (captured === null)
        throw new Error("The shell wired no command registry")
      return captured
    }
  }

  static captureLateBound<T>(subject: string): () => LateBoundCommand<T>
  {
    let captured: LateBoundCommand<T> | null = null
    // eslint-disable-next-line typescript/unbound-method -- forwarded via .call(this, ...) inside prototype spy
    const bind = LateBoundCommand.prototype.bind
    vi.spyOn(LateBoundCommand.prototype, "bind").mockImplementation(function (
      this: LateBoundCommand<unknown>,
      target: (argument: unknown) => void,
    )
    {
      bind.call(this, target)
      if ((this as unknown as { subject: string }).subject === subject)
        captured = this as LateBoundCommand<T>
    })
    return () =>
    {
      if (captured === null)
        throw new Error(`The shell did not bind its ${subject} command`)
      return captured
    }
  }

  static finalizeAsk(): FinalizeAsk
  {
    return {
      target: { kind: "local", sessionId: "s-dirty" },
      scope: "local",
      sessionTitle: "Dirty worktree",
      session: { glyph: "ended", group: "Sessions", note: null },
      questions: [{
        specId: "worktree",
        question: {
          label: "Worktree",
          chosenDefault: "merge",
          choices: [{
            id: "merge",
            title: "Merge back",
            note: "commits, merges and removes the worktree",
            glyph: "⇤",
            submitLabel: "Merge",
          }],
        },
      }],
    }
  }

  /** Opens a session's terminal the way a user does: by clicking its title in the tree. */
  static openSession(container: HTMLElement, title: string): void
  {
    const open = [...Sidebars.of(container, "Sessions").querySelectorAll("button")]
      .find((node) => node.textContent === title)
    if (!open)
      throw new Error(`The sessions tree draws no row titled ${JSON.stringify(title)}`)
    fireEvent.click(open)
  }

  /** The gesture that says keep it: the row's double-click, which opens permanently. */
  static keepSession(container: HTMLElement, title: string): void
  {
    const open = [...Sidebars.of(container, "Sessions").querySelectorAll("button")]
      .find((node) => node.textContent === title)
    if (!open)
      throw new Error(`The sessions tree draws no row titled ${JSON.stringify(title)}`)
    fireEvent.doubleClick(open)
  }

  /** What the tabs in italics say, which is the only place the preview state is visible. */
  static previewTabTitles(container: HTMLElement): string[]
  {
    return [...container.querySelectorAll(".jamat-tab.is-preview .jamat-tab__title")]
      .map((node) => node.textContent ?? "")
  }

  /** The right click that opens the terminal menu, on the surface the attachment listens on. */
  static rightClickTerminal(container: HTMLElement, sessionId: string): void
  {
    const surface = container
      .querySelector(`[aria-label="Terminal for session ${sessionId}"] .jamat-terminal__screen`)
    if (!(surface instanceof HTMLElement))
      throw new Error(`The shell draws no terminal surface for ${sessionId}`)
    fireEvent.contextMenu(surface)
  }

  /** The menu is a portal on the body, so it is looked for there and not in the render container. */
  static menuItem(label: string): HTMLElement
  {
    const found = [...document.body.querySelectorAll("[role=\"menuitem\"]")]
      .find((node) => node.textContent === label)
    if (!(found instanceof HTMLElement))
      throw new Error(`The terminal menu draws no item labelled ${JSON.stringify(label)}`)
    return found
  }

  static installPalette(): void
  {
    AppShellTest.paletteTokensConst.forEach((token, index) =>
      document.documentElement.style.setProperty(
        `--window-color-${token}`,
        AppShellTest.color(index + 1),
      ))
  }

  static clearPalette(): void
  {
    for (const token of AppShellTest.paletteTokensConst)
      document.documentElement.style.removeProperty(`--window-color-${token}`)
    document.documentElement.style.removeProperty("--window-color")
    document.title = ""
  }
}
