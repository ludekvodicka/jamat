import type { RemoteSessionTasksStore } from "../../sessions/remoteSessionTasksStore"
import type { AgentTasksStore } from "../../agentTasks/agentTasksStore"
import type { AgentTaskInfo } from "../../../../lib-orchestrator/agentTasks/agentTasksApi.types"
import type { RemoteTaskListing } from "../../../../lib-orchestrator/remoteControl/remoteTaskApi.types"
import type { TabControlTaskRef } from "../../../shared/tabControl"
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
} from "react"

import type {
  OrphanInfo,
  SessionInfo,
  SessionMainFinishOutcome,
  SessionOutcome,
  SessionParentKind,
  SessionSetupAgreement,
  SessionsOpResult,
  SessionsSnapshot,
  SessionWorkflowAction,
  SessionWorkflowActionId,
  SessionWorktreeCleanupPhase,
  SvnFinishPhase,
  SvnFinishResult,
} from "../../../../lib-orchestrator/sessionManager/sessionManagerApi.types"
import type {
  RemoteConnectionsSnapshot,
} from "../../../../lib-orchestrator/remoteControl/remoteConnectionsApi.types"
import type { AutomationState, SessionTicketStage } from "../../../../lib-orchestrator/sessionManager/sessionManagerApi.types"
import { SessionGroups } from "../../../../lib-orchestrator/sessionManager/sessionGroups"
import type {
  RemoteControlResponse,
} from "../../../../lib-orchestrator/remoteControl/remoteControlApi.types"
import type { IpcResult, LoadSessionsViewResult } from "../../../shared/appClientUiIpc"
import { AppClientUiReport } from "../../../shared/appClientUiReport"
import { AppCommands } from "../../../shared/commands"
import { ErrorText } from "../../../shared/errorText"
import {
  SessionsGroupsState,
  type SessionGroup,
  type SessionGroupDefinition,
} from "../../../shared/sessionsGroupsState"
import { type SessionsTabsView, SessionsViewState } from "../../../shared/sessionsViewState"
import { SessionsFilterState, type SessionsFilterValue } from "../../../shared/sessionsFilterState"
import { type TerminalTarget, TerminalTargetCodec } from "../../../shared/terminalTarget"
import type { CommandRegistry } from "../../commands/commandRegistry"
import { SessionCommandRun } from "../../commands/sessionCommandRun"
import { IpcFailure } from "../../ipc/ipcFailure"
import { AppControl } from "../../ipc/appControl"
import type { SnapshotStore } from "../../ipc/snapshotStore"
import type {
  ConfigurationTabId,
} from "../../overlays/configuration/configurationTab.types"
import type { FinalizeAgreement } from "../../overlays/finalize/finalizeCatalog"
import { type FinalizeAsk, FinalizeAsks } from "../../overlays/finalize/finalizeModel"
import { WorkflowPortsOf } from "../../workflow/workflowPorts"
import { sessionAsks } from "../../sessionActions/sessionAsks"
import type { LauncherIntent } from "../../overlays/launcher/launcherIntentStore"
import type { ActiveTerminalStore } from "../../shell/activeTerminalStore"
import type { SplitPrimaryActionRegistry, SplitPrimaryActionView } from "../../shell/splitPrimaryActionRegistry"
import { AgentGlyph } from "../../sessions/agentGlyph"
import { SessionDrag } from "../../sessions/sessionDrag"
import type { SessionFinishRequests } from "../../sessions/sessionFinishRequests"
import {
  type FavoritesSheetController,
  type SessionFavoritesStore,
  useFavoritesSheetOpen,
  useSessionFavorites,
} from "../../sessions/sessionFavoritesStore"
import type { SessionsMarksStore } from "../../sessions/sessionsMarksStore"
import type { SessionTasksStore } from "../../sessions/sessionTasksStore"
import type { ContextMenuSubmenu, ContextMenuEntry, ContextMenuPosition } from "../../widgets/contextMenu"
import { ContextMenu } from "../../widgets/contextMenu"
import { ErrorBoundary } from "../../widgets/errorBoundary"
import { SignalGlyph } from "../../widgets/signalGlyph"
import type { SidebarViewProps } from "../../widgets/sidebar/sidebarRegistry"
import type { TabSessionFacts } from "../../widgets/tabs/tabContextMenu"
import {
  type RemoteSessionsComputerTree,
  type RemoteSessionsSections,
  RemoteSessionsTreeModel,
} from "./remoteSessionsTreeModel"
import { FinalizeAwait, type FinalizeAwaited } from "./finalizeAwait"
import { type QuestionRevealTree, SessionsQuestionReveal } from "./sessionsQuestionReveal"
import { SessionRowTooltip, useSessionRowTooltip } from "./sessionRowTooltip"
import { SessionStepRow } from "./sessionStepRow"
import { SessionTaskRows } from "./sessionTaskRows"
import { SessionsTreeActionButton } from "./sessionsTreeActionButton"
import { SessionsTreeGroupLabel } from "./sessionsTreeGroupLabel"
import {
  type SessionAction,
  type SessionGlyph,
  type SessionLandingBadge,
  type SessionMainUpdateBadge,
  type SessionMergeBadge,
  SessionNodeState,
  type SessionLaunchBadge,
} from "./sessionNodeState"
import "./sessionsTree.css"
import { SessionsTreeContextMenu, SessionsTreeMenuItems } from "./sessionsTreeContextMenu"
import { MoveParentDialog } from "./moveParentDialog"
import { SwitchAccountDialog } from "./switchAccountDialog"
import { StartSourceDialog, type StartSourceTarget } from "./startSourceDialog"
import type { AccountView } from "../../../../lib-orchestrator/agentAccounts/agentAccountsApi.types"
import {
  type GroupRowFacts,
  SessionsTreeGroupItems,
  SessionsTreeGroupMenu,
} from "./sessionsTreeGroupMenu"
import {
  type AgentTaskRowNode,
  ClosedAgentTasks,
  type ScriptRunNode,
  type ScriptRunOpen,
  type ScriptsBadgeNode,
  type SessionBadges,
  type SessionsNesting,
  SessionsTreeModel,
  type SessionWorkflowPrimaryAction,
  type TreeNode,
  type TreeResult,
  type TreeStateGroup,
  type WaitingChildrenBadge,
  type WorktreeBadge,
} from "./sessionsTreeModel"
import { useSessionsSnapshot, useSnapshotStore } from "./useSessionsSnapshot"
import { useSessionStateFlash } from "./useSessionStateFlash"
import { CommitOpenStore, useCommitOpen } from "../../versioning/commitOpenStore"
import { UncommittedStore, useUncommittedSessions } from "../../versioning/uncommittedStore"
import { SessionsFilterMenu } from "./sessionsFilterMenu"
import { SessionsSavedFilters } from "./sessionsSavedFilters"
import { useSavedSessionsFilters, type SavedSessionsFiltersPorts } from "./useSavedSessionsFilters"
import { SessionsTreeCursors } from "./sessionsTreeCursors"
import { SessionsFavoritesSheet } from "./sessionsFavoritesSheet"
import { useSessionsGroups, type SessionsGroupsPorts } from "./useSessionsGroups"

/** Everything the tree changes in the main process, apart from the shared snapshot document. */
export interface SessionsTreePorts extends SavedSessionsFiltersPorts, SessionsGroupsPorts {
  reportError: (message: string) => void
  finalize: (sessionId: string) => Promise<IpcResult<SessionsOpResult>>
  /**
   * The Finish of a running local session. The library stops it, or, for an agent in a main copy
   * with changes of its own, keeps it running and waits in Session actions (`choose`).
   */
  finishMain: (sessionId: string) => Promise<IpcResult<SessionsOpResult<{ sessionId: string; outcome: SessionMainFinishOutcome }>>>
  remove: (sessionId: string) => Promise<IpcResult<SessionsOpResult>>
  /** Prune: remove, and erase the conversation and Jamat's files of the session from this computer. */
  erase: (sessionId: string) => Promise<IpcResult<SessionsOpResult>>
  /** The hash answers a `setup-not-acknowledged` refusal, and travels no further than one call. */
  retrySetup: (sessionId: string, acknowledgeSetup?: string) => Promise<IpcResult<SessionsOpResult>>
  /** A refusal over live sessions in the main copy names them; the confirmation overlay asks again with their ids. */
  updateMain: (sessionId: string, confirmLive?: readonly string[]) => Promise<IpcResult<SessionsOpResult<{ sessionId: string; actionId: string }>>>
  adoptOrphan: (runtimeSessionId: string) => Promise<IpcResult<SessionsOpResult>>
  /** Set, change or clear a local session's parent link; `null` detaches it. */
  setSessionParent?: (
    sessionId: string,
    parent: { sessionId: string; kind: SessionParentKind } | null,
  ) => Promise<IpcResult<SessionsOpResult>>
  /**
   * The remembered arrangement of the panel: together, by tab presentation, or by work state. It is
   * stored, unlike the filter above it, because it is how the panel is READ rather than what is
   * being looked for today.
   */
  loadView: () => Promise<IpcResult<LoadSessionsViewResult>>
  saveView: (view: SessionsTabsView) => Promise<IpcResult<boolean>>
  loadCollapsedGroups: () => Promise<IpcResult<readonly SessionGroup[]>>
  saveCollapsedGroups: (groups: readonly SessionGroup[]) => Promise<IpcResult<boolean>>
  /** The three nesting toggles of Settings, a preview included, so a cleared box redraws at once. */
  loadNesting: () => SessionsNesting
  subscribeNesting: (onChanged: (nesting: SessionsNesting) => void) => () => void
  /** Whether plain background shells and requested script runs appear in the tree, preview included. */
  loadShowHelperProcesses: () => boolean
  subscribeShowHelperProcesses: (onChanged: (show: boolean) => void) => () => void
}

export interface SessionsTreeRemotePorts {
  disconnect: (remoteEndpointId: string, sessionIds?: readonly string[]) => Promise<IpcResult<void>>
  reopen: (remoteEndpointId: string, sessionId: string) => Promise<IpcResult<RemoteControlResponse>>
  finalize: (remoteEndpointId: string, sessionId: string) => Promise<IpcResult<RemoteControlResponse>>
}

/**
 * How long the tab the tree opens is meant to last. A look costs a tab that the next look reuses;
 * saying so takes a deliberate gesture, and the tree has exactly one, the double-click.
 */
export type SessionOpenIntent = "preview" | "permanent"

export interface SessionsTreeViewProps extends SidebarViewProps {
  ports: SessionsTreePorts
  snapshotStore: SnapshotStore<SessionsSnapshot>
  remotePorts: SessionsTreeRemotePorts
  remoteSnapshotStore: SnapshotStore<RemoteConnectionsSnapshot>
  /** What the row menu's items run through: the same registry the tab menu executes against. */
  commands: CommandRegistry
  /**
   * What the clicked row's session is, for that row's menu - the same accessor the tabs host
   * reads, asked when the menu opens and never subscribed to: a menu lives for a moment.
   */
  sessionFacts: (sessionId: string, remoteEndpointId?: string) => TabSessionFacts | null
  /**
   * What each session is marked as, computed once per window rather than here. The tree stopped
   * owning it the day a tab had to draw the same fact with the sidebar closed.
   */
  marks: SessionsMarksStore
  commitOpen: CommitOpenStore
  /** The grey `*` of local sessions; the shell starts its reader. */
  uncommitted: UncommittedStore
  favorites?: SessionFavoritesStore
  favoritesSheet?: FavoritesSheetController
  /** The shell owns polling; the tree reports the local sessions it draws. */
  tasks: SessionTasksStore
  remoteTasks?: Pick<RemoteSessionTasksStore, "current" | "agentTasks" | "subscribe" | "setDrawn">
  /** This computer's agent tasks by parent session; the shell starts its reader. */
  agentTasks?: Pick<AgentTasksStore, "current" | "subscribe">
  onOpenTask: (target: TerminalTarget, task: TabControlTaskRef, title: string) => void
  openTasks: {
    read: () => ReadonlySet<string>
    subscribe: (listener: () => void) => () => void
  }
  /** Local sessions whose Session actions item is currently active in a split view. */
  openWorkflows?: {
    read: () => ReadonlySet<string>
    subscribe: (listener: () => void) => () => void
  }
  /** Active split-pane primary actions (Commit files, Publish verified changes) for mounted tabs. */
  splitPrimaryActions?: SplitPrimaryActionRegistry
  /** The terminal panel THIS workspace window has in front. */
  activeTerminal: ActiveTerminalStore
  /** Writes the intent and opens the launcher; what the launcher then does is its own business. */
  onLaunch: (intent: LauncherIntent) => void
  /** A row is how a session already running is looked at; the tab is the only place it is visible. */
  onOpenSessionActions?: (target: TerminalTarget, title: string) => void
  onOpenTerminal: (target: TerminalTarget, tabTitle: string, intent: SessionOpenIntent) => void
  /**
   * And the way back out: a stop that the library accepted leaves nothing to look at, so whatever
   * was drawing that session goes with it. Called on the stop alone - a session that ends by itself
   * keeps its tab, because the exit code is written there.
   */
  onCloseTerminal: (target: TerminalTarget) => void
  /**
   * And the way back in: a rerun the library accepted put a runtime behind a session whose tab is
   * still drawing the dead screen it was left with. The panel reads no snapshot by decision, so
   * being told is the only way it finds out.
   */
  onRerunTerminal: (target: TerminalTarget) => void
  /** Opens the finalize dialog with questions captured from the snapshot at click time. */
  onFinalizeAsk: (ask: FinalizeAsk) => void
  /** A tab's Finish, run here as the row's own Finish so the two never differ. */
  finishRequests?: SessionFinishRequests
  /** Opens the confirmation an UPDATE needs while live sessions work in its main copy. */
  /**
   * Opens the settings card on one of its screens. A prop rather than a command, for the same reason
   * `onLaunch` beside it is one: the tab a row asks for is a renderer type, and the command catalog
   * is shared with the main process, which has never heard of a settings screen.
   */
  onOpenSettings: (tab: ConfigurationTabId) => void
  /**
   * Hands the keyboard back to the terminal the window has in front. The tree is read with the
   * mouse and typed into in exactly one place, so holding the focus is never what it is for: a row
   * clicked to look at a session is a session somebody is about to type into, and a click that
   * changes nothing at all should still not leave the caret on a button in here.
   */
  onFocusTerminal: () => void
}

type SessionTreeNode = Extract<TreeNode, { kind: "session" }>
type GroupTreeNode = Extract<TreeNode, { kind: "category" | "project" }>

/**
 * What the panel has to draw. The arrangement gets decided once, where the trees
 * are built, so the drawing reads it off this type instead of asking the same question again.
 */
interface AssignedGroupTree {
  key: SessionGroup
  title: string
  tree: TreeResult
  remote: RemoteSessionsSections | null
}

/**
 * `sections` is the order the panel stacks in, `none` included, because where Sessions sits among
 * the others is one of the things a person sets. `assigned` holds a built tree for each of the
 * others; the two are separate because the default section is not one tree but whichever
 * arrangement the view chose.
 */
type SessionsTrees = {
  sections: readonly SessionGroupDefinition[]
  assigned: readonly AssignedGroupTree[]
} & (
  | { view: "together"; both: TreeResult; remote: RemoteSessionsSections | null }
  | { view: "states"; groups: readonly {
      key: TreeStateGroup
      title: string
      tree: TreeResult
      remote: RemoteSessionsSections | null
    }[] })

type PendingConfirm =
  | {
      kind: "session"
      targetKey: string
      target: TerminalTarget
      action: SessionAction
      live: boolean
      endedAt: number | null
    }
  | {
      kind: "workflow"
      targetKey: string
      target: Extract<TerminalTarget, { kind: "local" }>
      workflowId: string
      actionId: SessionWorkflowActionId
      label: string
    }
  | {
      kind: "split"
      targetKey: string
      target: TerminalTarget
      key: string
      label: string
    }

/**
 * The row menu's whole world, captured when it opens: a short-lived menu does not follow the
 * snapshot. Except for a session's script runs, read again from every new tree: a run the menu
 * listed may have gone into its parent's history since, and an item for it would open a tab on a
 * session that no longer exists. A menu whose row is gone closes. Two kinds, because the tree has two
 * kinds of row - a session, and the category or project above it - and never more than one menu on
 * screen at a time.
 */
type TreeMenuState =
  | {
      kind: "session"
      position: ContextMenuPosition
      node: SessionTreeNode
      facts: TabSessionFacts
    }
  | {
      kind: "remote-session"
      facts: TabSessionFacts | null
      position: ContextMenuPosition
      node: SessionTreeNode
    }
  /** A paired computer THIS one dials, named by the endpoint a session would be started on. */
  | {
      kind: "remote-computer"
      position: ContextMenuPosition
      remoteEndpointId: string
      displayName: string
    }
  | { kind: "group"; position: ContextMenuPosition; facts: GroupRowFacts }

/**
 * What a right-click on a paired computer's row opens. The inbound section gets none: those rows are
 * another computer's connection TO this one, and nothing there is this computer's to start.
 */
type RemoteRowMenu = (
  remoteEndpointId: string,
  displayName: string,
  position: ContextMenuPosition,
) => void

/** What every row below needs from the view, as one prop instead of six threaded through the tree. */
interface SessionsTreeChrome {
  /** `hiddenWhenRemote` is given for a local session row only, the one row that offers the mark. */
  groupItem: (key: string, group: SessionGroup, hiddenWhenRemote?: boolean) => ContextMenuSubmenu
  shownWhenRemote: ReadonlySet<string>
  favoriteIds: ReadonlySet<string>
  pending: PendingConfirm | null
  collapsed: ReadonlySet<string>
  /** The one target THIS workspace window has in front. */
  inFront: string | null
  /**
   * The `sessionId:action` pairs whose call is still out. A button is drawn dead for its own pair,
   * because the library serializes operations: the second click of a pair reaches a record the
   * first one has already moved, and is answered with a refusal for an action that worked.
   */
  inFlight: ReadonlySet<string>
  /** Accepted live Finish calls waiting for their snapshot to reach an ended state. */
  awaitingAsk: ReadonlyMap<string, FinalizeAwaited>
  toggle: (nodeId: string) => void
  /** `chosen`: picked from a menu, which is deliberate already, so a Finish acts without arming first. */
  request: (node: SessionTreeNode, action: SessionAction, chosen?: boolean) => void
  requestWorkflow: (node: SessionTreeNode) => void
  requestSplitPrimary: (node: SessionTreeNode) => void
  launch: (intent: LauncherIntent) => void
  openTask: (target: TerminalTarget, task: TabControlTaskRef, title: string) => void
  closeAgentTask: (target: TerminalTarget, row: AgentTaskRowNode) => void
  openProcesses: (sessionId: string) => void
  openActions: (node: SessionTreeNode) => void
  supportsActions: (target: TerminalTarget) => boolean
  openTerminal: (target: TerminalTarget, tabTitle: string, intent: SessionOpenIntent) => void
  scriptParentOf: (target: TerminalTarget) => { sessionId: string; waiting: boolean } | null
  openMenu: (node: SessionTreeNode, position: ContextMenuPosition) => void
  openGroupMenu: (facts: GroupRowFacts, position: ContextMenuPosition) => void
  openRemoteMenu: RemoteRowMenu
  disconnect: (remoteEndpointId: string, sessionIds?: readonly string[]) => void
  openSettings: (tab: ConfigurationTabId) => void
  dropTargetId: string | null
  draggedSessionId: () => string | null
  startDrag: (sessionId: string) => void
  endDrag: () => void
  setDropTarget: (sessionId: string | null) => void
  canDropOn: (parentId: string) => boolean
  canDropChildOn: (childId: string, parentId: string) => boolean
  reparentSession: (childId: string, parentId: string) => void
}

/**
 * The sessions tree: the first surface that shows what the session manager knows.
 *
 * It decides nothing about a session - which glyph, which project, which actions and what a filter
 * hides are all `SessionsTreeModel`'s answers. What lives here is the chrome the model has no
 * opinion about: what is collapsed, what is typed into the filter, which destructive action is
 * waiting for its second click, and which failures are worth a line of text.
 */
const emptyRemoteTasks: ReadonlyMap<string, RemoteTaskListing> = new Map()
const emptyAgentTasks: ReadonlyMap<string, readonly AgentTaskInfo[]> = new Map()
const emptyRemoteAgentTasks: ReadonlyMap<string, ReadonlyMap<string, readonly AgentTaskInfo[]>> = new Map()
const emptyWorkflows: ReadonlySet<string> = new Set()
const emptySplitPrimaryActions: ReadonlyMap<string, SplitPrimaryActionView> = new Map()

export function SessionsTreeView(props: SessionsTreeViewProps): React.JSX.Element
{
  const {
    ports,
    remotePorts,
    snapshotStore,
    remoteSnapshotStore,
    onLaunch,
    onOpenSettings,
    sessionFacts,
    onFinalizeAsk,
  } = props
  const { snapshot, error, refresh } = useSessionsSnapshot(snapshotStore)
  const {
    snapshot: remoteSnapshot,
    error: remoteError,
    refresh: refreshRemote,
  } = useSnapshotStore(remoteSnapshotStore)
  const marksView = useSyncExternalStore(
    useCallback((listener) => props.marks.subscribe(listener), [props.marks]),
    useCallback(() => props.marks.current(), [props.marks]),
    useCallback(() => props.marks.current(), [props.marks]),
  )
  const marks = marksView.marks
  const localCommitOpen = useCommitOpen(props.commitOpen)
  const commitOpenRef = useRef<ReadonlySet<string>>(localCommitOpen)
  const commitOpen = useMemo(() =>
  {
    const next = CommitOpenStore.withRemote(localCommitOpen, remoteSnapshot)
    if (CommitOpenStore.sameIds(commitOpenRef.current, next)) return commitOpenRef.current
    commitOpenRef.current = next
    return next
  }, [localCommitOpen, remoteSnapshot])
  const localUncommitted = useUncommittedSessions(props.uncommitted)
  const uncommitted = useMemo(() => UncommittedStore.withRemote(localUncommitted, remoteSnapshot), [localUncommitted, remoteSnapshot])
  const favoriteIds = useSessionFavorites(props.favorites)
  const favoritesOpen = useFavoritesSheetOpen(props.favoritesSheet)
  const taskListings = useSyncExternalStore(
    useCallback((listener) => props.tasks.subscribe(listener), [props.tasks]),
    useCallback(() => props.tasks.current(), [props.tasks]),
    useCallback(() => props.tasks.current(), [props.tasks]),
  )
  const remoteTaskListings = useSyncExternalStore(useCallback((changed) => props.remoteTasks?.subscribe(changed) ?? (() => {}), [props.remoteTasks]),
    useCallback(() => props.remoteTasks?.current() ?? emptyRemoteTasks, [props.remoteTasks]))
  const remoteAgentTasks = useSyncExternalStore(useCallback((changed) => props.remoteTasks?.subscribe(changed) ?? (() => {}), [props.remoteTasks]),
    useCallback(() => props.remoteTasks?.agentTasks() ?? emptyRemoteAgentTasks, [props.remoteTasks]))
  useEffect(() => () => props.remoteTasks?.setDrawn([]), [props.remoteTasks])
  const agentTasks = useSyncExternalStore(useCallback((changed) => props.agentTasks?.subscribe(changed) ?? (() => {}), [props.agentTasks]),
    useCallback(() => props.agentTasks?.current() ?? emptyAgentTasks, [props.agentTasks]))
  useEffect(() => () => props.tasks.setDrawn(new Set()), [props.tasks])
  const [openTaskKeys, setOpenTaskKeys] = useState(() => props.openTasks.read())
  useEffect(() =>
  {
    const changed = (): void =>
    {
      const next = props.openTasks.read()
      setOpenTaskKeys((current) => current.size === next.size && [...current].every((key) => next.has(key))
        ? current : next)
    }
    const stop = props.openTasks.subscribe(changed)
    changed()
    return stop
  }, [props.openTasks])
  const [openWorkflowSessionIds, setOpenWorkflowSessionIds] = useState<ReadonlySet<string>>(
    () => props.openWorkflows?.read() ?? emptyWorkflows,
  )
  useEffect(() =>
  {
    const workflows = props.openWorkflows
    if (workflows === undefined)
    {
      setOpenWorkflowSessionIds(emptyWorkflows)
      return
    }
    const changed = (): void =>
    {
      const next = workflows.read()
      setOpenWorkflowSessionIds((current) => current.size === next.size && [...current].every((id) => next.has(id))
        ? current : next)
    }
    const stop = workflows.subscribe(changed)
    changed()
    return stop
  }, [props.openWorkflows])
  const splitPrimaryMap = useSyncExternalStore(
    useCallback((listener) => props.splitPrimaryActions?.subscribe(listener) ?? (() => {}), [props.splitPrimaryActions]),
    useCallback(() => props.splitPrimaryActions?.current() ?? emptySplitPrimaryActions, [props.splitPrimaryActions]),
    useCallback(() => props.splitPrimaryActions?.current() ?? emptySplitPrimaryActions, [props.splitPrimaryActions]),
  )
  const [expiryRevision, expireTasks] = useReducer((value: number) => value + 1, 0)
  const [closedAgentTasks, setClosedAgentTasks] = useState<ReadonlyMap<string, number>>(() => ClosedAgentTasks.read())
  useEffect(() =>
  {
    const onStorage = (event: StorageEvent): void =>
    {
      if (event.key === null || event.key === ClosedAgentTasks.storageKeyConst) setClosedAgentTasks(ClosedAgentTasks.read())
    }
    window.addEventListener("storage", onStorage)
    return () => window.removeEventListener("storage", onStorage)
  }, [])
  const closeAgentTask = useCallback((target: TerminalTarget, row: AgentTaskRowNode): void =>
  {
    if (row.closeStamp === undefined) return
    const key = SessionsTreeModel.taskKeyOf(target, row.task)
    setClosedAgentTasks((current) => ClosedAgentTasks.close(current, key, row.closeStamp!))
  }, [])
  const visibleTargetKeys = marksView.activeTargetKeys
  // Every session with a tab open in any workspace window, not only the one in front. The tree keeps
  // such a row whatever the state filter says; see `TreeViewState.tabbed`.
  const tabbedTargetKeys = marksView.openTargetKeys
  const activeTerminal = useSyncExternalStore(
    useCallback((listener) => props.activeTerminal.subscribe(listener), [props.activeTerminal]),
    useCallback(() => props.activeTerminal.current(), [props.activeTerminal]),
    useCallback(() => props.activeTerminal.current(), [props.activeTerminal]),
  )
  const activeTargetKey = activeTerminal === null
    ? null
    : TerminalTargetCodec.key(activeTerminal.target)
  const [filters, setFilters] = useState<SessionsFilterValue>(SessionsFilterState.defaultConst)
  const savedFilters = useSavedSessionsFilters(ports)
  const groupState = useSessionsGroups(ports)
  const assignments = groupState.groups
  const sections = groupState.definitions
  const ticketsSection = sections.some((section) => section.id === SessionGroups.ticketsConst)
  const [namingFilter, setNamingFilter] = useState(false)
  const [filterMenu, setFilterMenu] = useState<{ position: ContextMenuPosition; savedId: string | null } | null>(null)
  const [groupingMenu, setGroupingMenu] = useState<ContextMenuPosition | null>(null)
  const [view, setView] = useState<SessionsTabsView>(SessionsViewState.defaultConst)
  const [nesting, setNesting] = useState(() => ports.loadNesting())
  const [showHelperProcesses, setShowHelperProcesses] = useState(() => ports.loadShowHelperProcesses())
  const [filterText, setFilterText] = useState("")
  // ONE set for both trees. A project node keeps its id wherever it is drawn, because it is the same
  // project: folding it away is a statement about that project, not about the section it happens to
  // be in. Two sets would give one twisty two answers in one panel, and a third for `together`.
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set())
  const collapsedRef = useRef<ReadonlySet<string>>(collapsed)
  collapsedRef.current = collapsed
  const collapsedLoaded = useRef(false)
  const touchedSections = useRef(new Set<SessionGroup>())
  const questionReveal = useRef(new SessionsQuestionReveal())
  const [pending, setPending] = useState<PendingConfirm | null>(null)
  const [menu, setMenu] = useState<TreeMenuState | null>(null)
  const [switchAccount, setSwitchAccount] = useState<{ sessionId: string; accounts: readonly AccountView[] } | null>(null)
  const [moveParent, setMoveParent] = useState<{ sessionId: string; sessionTitle: string; currentParentId: string | null } | null>(null)
  const [startSource, setStartSource] = useState<StartSourceTarget | null>(null)
  const draggedSessionRef = useRef<string | null>(null)
  const [dropTargetId, setDropTargetId] = useState<string | null>(null)
  const [orphansOpen, setOrphansOpen] = useState(false)
  /**
   * The failure of ONE operation, named by the `sessionId:action` it belongs to. Keyed rather than
   * kept as a single string because this surface admits several operations at once, which is what
   * `IpcFailure.of`'s own label parameter exists for: a later operation answering `ok` used to
   * write `null` over the reason an earlier one had left on screen, before anybody read it.
   */
  const [opError, setOpError] = useState<{ key: string; text: string } | null>(null)
  /**
   * The live-children question about a session of a paired computer, which has no Session actions
   * here. A local session's questions (live children, a setup to agree, a worker that still works)
   * are asked in its own Session actions through `sessionAsks`, never above the tree (AiAssistant #11).
   */
  const [childrenAsk, setChildrenAsk] = useState<{
    node: SessionTreeNode
    action: SessionAction
    sentence: string
    confirmLabel: string
  } | null>(null)
  const [inFlight, setInFlight] = useState<ReadonlySet<string>>(() => new Set())
  const [awaitingAsk, changeAwaitingAsk] = useReducer(
    (state: ReadonlyMap<string, FinalizeAwaited>, input: Parameters<typeof FinalizeAwait.reduce>[1]) =>
      FinalizeAwait.reduce(state, input),
    new Map<string, FinalizeAwaited>() as ReadonlyMap<string, FinalizeAwaited>,
  )
  const cursors = useRef(new SessionsTreeCursors())
  const currentSnapshots = useRef({ snapshot, remoteSnapshot })

  const trees = useMemo((): SessionsTrees | null =>
  {
    if (!snapshot)
      return null
    const local = RemoteSessionsTreeModel.locallyShown(snapshot, remoteSnapshot, groupState.shownWhenRemote)
    // Read once per build, so both trees answer "how long ago did this close" against one moment.
    const now = Date.now()
    /*
     * Which cursor a build compares against. A group's is keyed by its id under a prefix, because an
     * id is now whatever a person typed and `waiting` could otherwise name both a section of the
     * tree and one of the four state groups beside it.
     */
    const cursorOf = (stateGroup?: TreeStateGroup, group: SessionGroup = "none"): string =>
      group === "none" ? stateGroup ?? "both" : `group:${group}`
    const build = (stateGroup?: TreeStateGroup, group: SessionGroup = "none"): TreeResult => SessionsTreeModel.build(
      local,
      { filters, filterText, now, inFront: visibleTargetKeys, tabbed: tabbedTargetKeys, stateGroup,
        assignments, group, ticketsSection, nesting, showHelperProcesses, openTaskKeys, closedAgentTasks, openWorkflows: openWorkflowSessionIds, splitPrimaryActions: splitPrimaryMap },
      marks,
      cursors.current.localOf(cursorOf(stateGroup, group)),
      undefined,
      commitOpen,
      taskListings,
      uncommitted,
      agentTasks,
    )
    const remote = (stateGroup?: TreeStateGroup, group: SessionGroup = "none"): RemoteSessionsSections | null => remoteSnapshot === null
      ? null
      : RemoteSessionsTreeModel.build(
          remoteSnapshot, snapshot,
          { filters, filterText, now, inFront: visibleTargetKeys, tabbed: tabbedTargetKeys, stateGroup,
            assignments, group, ticketsSection, nesting, showHelperProcesses, openTaskKeys, closedAgentTasks, splitPrimaryActions: splitPrimaryMap },
          marks, cursors.current.remoteOf(cursorOf(stateGroup, group)), remoteTaskListings, commitOpen, uncommitted, remoteAgentTasks,
        )
    /*
     * A section nothing is assigned to is not built. Every revision used to build all four of them
     * plus the current view's, five to eight whole trees over every session, to discover that four
     * of them were empty - which is the ordinary case, because a group is a thing somebody has to
     * choose. The map is the whole evidence: a session reaches a section only through a key that
     * names it, so a section no key names can hold nothing.
     */
    const chosen = new Set(assignments.values())
    // Tickets is filled by the sessions' own facets rather than by a key that names it.
    if (ticketsSection && [...local.sessions, ...remoteSnapshot?.outbound.flatMap((entry) => entry.sessions?.sessions ?? []) ?? []]
      .some((session) => session.ticket !== undefined || session.source !== undefined))
      chosen.add(SessionGroups.ticketsConst)
    const assigned = sections.filter((section) => section.id !== "none")
      .map(({ id, title }) => chosen.has(id)
        ? { key: id, title, tree: build(undefined, id), remote: remote(undefined, id) }
        : { key: id, title, tree: SessionsTreeModel.emptyConst, remote: null })
    if (view === "together")
      return { sections, assigned, view, both: build(), remote: remote() }
    else if (view === "states")
      return { sections, assigned, view, groups: SessionsTreeModel.groupsConst.map((group) => ({
        ...group, tree: build(group.key), remote: remote(group.key),
      })) }
    else
      throw new Error(`Unknown sessions view: ${JSON.stringify(view)}`)
  }, [snapshot, remoteSnapshot, filters, filterText, marks, view, visibleTargetKeys, tabbedTargetKeys, commitOpen, uncommitted, assignments, groupState.shownWhenRemote, sections, ticketsSection, taskListings, remoteTaskListings, remoteAgentTasks, agentTasks, nesting, showHelperProcesses, openTaskKeys, closedAgentTasks, openWorkflowSessionIds, splitPrimaryMap, expiryRevision])

  useEffect(() =>
  {
    if (trees === null) return
    const expiries = SessionsTreeChoices.allTreesOf(trees).flatMap((tree) =>
      tree.nextTaskExpiryAt === null ? [] : [tree.nextTaskExpiryAt])
    if (expiries.length === 0) return
    const timer = setTimeout(expireTasks, Math.max(0, Math.min(...expiries) - Date.now()))
    return () => clearTimeout(timer)
  }, [trees])

  // The task poll asks only what is on screen: a session the filter hides or a folded group holds
  // has no rows to draw, and a tree of a thousand ended sessions would otherwise be read in full.
  const drawnSessionIds = useMemo(
    () => trees === null
      ? new Set<string>()
      : SessionsTreeModel.drawnSessionIdsOf(SessionsTreeChoices.drawnLocalTreesOf(trees, collapsed), collapsed),
    [trees, collapsed],
  )
  useEffect(() => props.tasks.setDrawn(drawnSessionIds), [props.tasks, drawnSessionIds])
  const drawnRemoteTargets = useMemo(() =>
  {
    const targets = new Map<string, Extract<TerminalTarget, { kind: "remote" }>>()
    if (!trees) return []
    const visit = (nodes: readonly TreeNode[]): void =>
    {
      for (const node of nodes)
      {
        if (node.kind === "session" && node.target.kind === "remote") targets.set(TerminalTargetCodec.key(node.target), node.target)
        if (!collapsed.has(node.id)) visit(node.children)
      }
    }
    for (const tree of SessionsTreeChoices.revealTreesOf(trees))
      if (tree.above.every((id) => !collapsed.has(id))) visit(tree.nodes)
    return [...targets.values()]
  }, [trees, collapsed])
  useEffect(() => props.remoteTasks?.setDrawn(drawnRemoteTargets), [props.remoteTasks, drawnRemoteTargets])


  /*
   * The cursor moves AFTER the commit, never during the render that produced the tree. React may run
   * a `useMemo` factory and then throw the result away, and a cursor written in there would be
   * holding a tree that never reached the DOM - so the next build would compare live rows against
   * one nobody saw, and hand out new objects for rows that had not moved.
   */
  useEffect(() =>
  {
    if (trees === null) return
    for (const group of trees.assigned)
      cursors.current.record(`group:${group.key}`, group.tree, group.remote?.previous ?? null)
    if (trees.view === "together")
      cursors.current.record("both", trees.both, trees.remote?.previous ?? null)
    else if (trees.view === "states")
      for (const group of trees.groups)
        cursors.current.record(group.key, group.tree, group.remote?.previous ?? null)
    else
      throw new Error(`Unknown sessions view: ${JSON.stringify(trees)}`)
  }, [trees])

  const persistCollapsedSections = useCallback((next: ReadonlySet<string>): void =>
  {
    void ports.saveCollapsedGroups(SessionsTreeChoices.collapsedSectionsOf(next))
      .then((answer) =>
      {
        if (!answer.ok)
          ports.reportError(`Collapsed session groups could not be stored: ${answer.error}`)
      })
      .catch((thrown: unknown) =>
        ports.reportError(`Collapsed session groups could not be stored: ${ErrorText.of(thrown)}`))
  }, [ports])

  /*
   * A session that starts waiting for an answer opens whatever it is folded inside. After the
   * commit rather than during the build, for the reason the cursor above is: a `useMemo` factory
   * React throws away must not have moved anything, and this moves the person's own folding.
   */
  useEffect(() =>
  {
    if (trees === null) return
    const open = questionReveal.current.groupsToOpen(SessionsTreeChoices.revealTreesOf(trees))
    if (open.size === 0) return
    if (!collapsedLoaded.current)
      for (const nodeId of open)
      {
        const section = SessionsTreeChoices.sectionGroupOf(nodeId)
        if (section !== null) touchedSections.current.add(section)
      }
    const current = collapsedRef.current
    const next = SessionsTreeChoices.revealed(current, open)
    if (next === current) return
    const sectionsChanged = [...open].some((nodeId) =>
      SessionsTreeChoices.sectionGroupOf(nodeId) !== null && current.has(nodeId))
    collapsedRef.current = next
    setCollapsed(next)
    if (sectionsChanged) persistCollapsedSections(next)
  }, [trees, persistCollapsedSections])

  // The click callback stays stable across snapshot ticks, while its ask still reads the document
  // that produced the committed rows. A snapshot dependency here would redraw every memoized row.
  useLayoutEffect(() =>
  {
    currentSnapshots.current = { snapshot, remoteSnapshot }
  }, [snapshot, remoteSnapshot])

  useEffect(() =>
  {
    if (pending === null) return
    const found = FinalizeAwait.findOf(pending.target, snapshot, remoteSnapshot)
    if (found.state === "unknown-yet") return
    else if (found.state === "gone") setPending(null)
    else if (found.state === "found")
    {
      if (pending.kind === "session")
      {
        const live = SessionNodeState.isLive(found.info.life)
        if (live !== pending.live || (found.info.endedAt ?? null) !== pending.endedAt)
          setPending(null)
      }
      else if (pending.kind === "workflow")
      {
        const hasYouCard = SessionNodeState.actionsMarkOf(found.info.actions)?.who === "you"
        const primary = openWorkflowSessionIds.has(pending.target.sessionId) || hasYouCard
          ? SessionNodeState.primaryWorkflowActionOf(found.info.actions)
          : null
        if (primary === null || primary.workflowId !== pending.workflowId
          || primary.action.id !== pending.actionId || primary.action.label !== pending.label)
          setPending(null)
      }
      else if (pending.kind === "split")
      {
        const primary = splitPrimaryMap.get(pending.targetKey)
        if (primary === undefined || primary.key !== pending.key
          || primary.label !== pending.label || primary.disabled)
          setPending(null)
      }
      else
        throw new Error(`Unknown pending confirmation kind: ${JSON.stringify(pending satisfies never)}`)
    }
    else
      throw new Error(`Unknown pending confirmation state: ${JSON.stringify(found)}`)
  }, [pending, snapshot, remoteSnapshot, openWorkflowSessionIds, splitPrimaryMap])

  useEffect(() =>
  {
    if (awaitingAsk.size === 0) return
    const settled: string[] = []
    for (const [targetKey, awaited] of awaitingAsk)
    {
      const found = FinalizeAwait.findOf(awaited.target, snapshot, remoteSnapshot)
      if (found.state === "unknown-yet") continue
      else if (found.state === "gone")
      {
        settled.push(targetKey)
        continue
      }
      else if (found.state === "found")
      {
        if (SessionNodeState.isLive(found.info.life)) continue
        settled.push(targetKey)
        const ask = FinalizeAwait.askOf(awaited, snapshot, remoteSnapshot)
        if (ask !== null) onFinalizeAsk(ask)
      }
      else
        throw new Error(`Unknown finalize await state: ${JSON.stringify(found)}`)
    }
    if (settled.length > 0)
      changeAwaitingAsk({ kind: "settled", targetKeys: settled })
  }, [awaitingAsk, snapshot, remoteSnapshot, onFinalizeAsk])

  // Read once, and a read that answers nothing leaves the default standing: this is how the panel
  // looks, so it never latches and never stops the panel from drawing.
  useEffect(() =>
  {
    let disposed = false
    void ports.loadView()
      .then((answer) =>
      {
        if (disposed)
          return
        if (!answer.ok)
          ports.reportError(`The sessions view could not be read: ${answer.error}`)
        else if (answer.value.sessionsView !== null)
          setView(answer.value.sessionsView)
      })
      .catch((thrown: unknown) =>
        ports.reportError(`The sessions view could not be read: ${ErrorText.of(thrown)}`))
    return () => { disposed = true }
  }, [ports])

  useEffect(() =>
  {
    let disposed = false
    void ports.loadCollapsedGroups()
      .then((answer) =>
      {
        if (disposed) return
        collapsedLoaded.current = true
        if (!answer.ok)
        {
          ports.reportError(`Collapsed session groups could not be read: ${answer.error}`)
          return
        }
        const pending = answer.value.filter((group) => !touchedSections.current.has(group))
        if (pending.length === 0) return
        const next = new Set(collapsedRef.current)
        for (const group of pending) next.add(SessionsTreeChoices.sectionCollapseIdOf(group))
        collapsedRef.current = next
        setCollapsed(next)
        if (touchedSections.current.size > 0) persistCollapsedSections(next)
      })
      .catch((thrown: unknown) =>
      {
        if (disposed) return
        collapsedLoaded.current = true
        ports.reportError(`Collapsed session groups could not be read: ${ErrorText.of(thrown)}`)
      })
    return () => { disposed = true }
  }, [ports, persistCollapsedSections])

  // Stored on the press, with no debounce: this is one click now and then, which is the whole reason
  // it is a key of its own rather than a field of the sidebar state written on every drag.
  const switchView = useCallback((next: SessionsTabsView): void =>
  {
    setView(next)
    void ports.saveView(next)
      .then((answer) =>
      {
        if (!answer.ok)
          ports.reportError(`The sessions view could not be stored: ${answer.error}`)
      })
      .catch((thrown: unknown) =>
        ports.reportError(`The sessions view could not be stored: ${ErrorText.of(thrown)}`))
  }, [ports])

  // Every preview of any appearance field arrives here; an unchanged answer keeps the object, so a
  // dragged font slider rebuilds no tree.
  useEffect(() => ports.subscribeNesting((next) => setNesting((current) =>
    current.subagents === next.subagents && current.worktrees === next.worktrees && current.tickets === next.tickets
      ? current
      : next)), [ports])
  useEffect(() => ports.subscribeShowHelperProcesses((next) => setShowHelperProcesses((current) =>
    current === next ? current : next)), [ports])

  // `onDone` runs only when the library accepted: a stop that was refused leaves a session running,
  // and closing what shows it would hide the one thing still worth looking at. A call that answers
  // null handed its refusal to a question the person now sees, so it leaves no line either.
  const run = useCallback((
    key: string,
    label: string,
    call: () => Promise<IpcResult<SessionsOpResult | RemoteControlResponse> | null>,
    onDone?: () => void,
  ) =>
  {
    // Written before the call goes out, so the button is dead by the time a second click could land.
    setInFlight((current) => new Set(current).add(key))
    const settle = (failure: string | null): void =>
    {
      setInFlight((current) =>
      {
        const next = new Set(current)
        next.delete(key)
        return next
      })
      // Only this operation's own line is written or cleared. Another one's reason stays until its
      // own call answers.
      setOpError((current) =>
      {
        if (failure !== null) return { key, text: failure }
        return current?.key === key ? null : current
      })
    }
    void call()
      .then((answer) =>
      {
        if (answer === null)
        {
          settle(null)
          return
        }
        const failure = SessionsTreeOperation.failureOf(answer, label)
        settle(failure)
        if (failure === null)
          onDone?.()
      })
      .catch((thrown: unknown) => settle(`${label} failed: ${ErrorText.of(thrown)}`))
  }, [])

  /**
   * Retry setup is the one operation whose refusal is a question. A project that edited its
   * `.worktree.json` after the create agreed to it gets `setup-not-acknowledged` back, carrying the
   * commands and the hash - and before this existed there was nowhere to answer it: the create
   * path's blocks live in the launcher, and a failed install lives here. The only way out was
   * starting an unrelated worktree session to re-agree.
   *
   * The hash travels with ONE call and no further, exactly as it does on the create path.
   */
  const retrySetup = useCallback((key: string, sessionId: string, acknowledgeSetup?: string) =>
  {
    sessionAsks.clear(sessionId, key)
    setInFlight((current) => new Set(current).add(key))
    void ports.retrySetup(sessionId, acknowledgeSetup)
      .then((answer) =>
      {
        setInFlight((current) =>
        {
          const next = new Set(current)
          next.delete(key)
          return next
        })
        const asking = SessionsTreeOperation.setupAskOf(answer)
        if (asking !== null)
        {
          SessionsTreeAsks.setup(sessionId, key, asking, () => retrySetup(key, sessionId, asking.hash))
          setOpError((current) => (current?.key === key ? null : current))
          return
        }
        const failure = SessionsTreeOperation.failureOf(answer, "Retry setup")
        setOpError((current) =>
        {
          if (failure !== null) return { key, text: failure }
          return current?.key === key ? null : current
        })
      })
      .catch((thrown: unknown) =>
      {
        setInFlight((current) =>
        {
          const next = new Set(current)
          next.delete(key)
          return next
        })
        setOpError({ key, text: `Retry setup failed: ${ErrorText.of(thrown)}` })
      })
  }, [ports])

  /**
   * UPDATE opens its waiting step; the step names the live sessions the person confirms.
   */
  const updateMain = useCallback((key: string, sessionId: string) =>
  {
    setInFlight((current) => new Set(current).add(key))
    const settle = (failure: string | null): void =>
    {
      setInFlight((current) =>
      {
        const next = new Set(current)
        next.delete(key)
        return next
      })
      setOpError((current) =>
      {
        if (failure !== null) return { key, text: failure }
        return current?.key === key ? null : current
      })
    }
    void ports.updateMain(sessionId)
      .then((answer) =>
      {
        settle(IpcFailure.of(answer, "Update main copy"))
        if (answer.ok && answer.value.ok) WorkflowPortsOf.openWorkflow(answer.value.value.sessionId)
      })
      .catch((thrown: unknown) => settle(`Update main copy failed: ${ErrorText.of(thrown)}`))
  }, [ports])

  const { onCloseTerminal, onOpenTerminal, onRerunTerminal } = props
  // The Finish dialog names the section a row is drawn in. Assignments are pruned to the sections
  // they were read with, so an id missing here is a section removed since, shown by its id.
  const sectionLabelOf = useCallback((group: SessionGroup): string =>
  {
    const section = sections.find((candidate) => candidate.id === group)
    return section === undefined ? group : SessionsGroupsState.labelOf(section)
  }, [sections])
  const perform = useCallback((
    node: SessionTreeNode,
    action: SessionAction,
  ): void =>
  {
    // Only the running form of Finish reaches this operation path, so an accepted Finish takes its
    // terminal with it. Ended Finish is a dialog request and returns before `perform`.
    const targetKey = TerminalTargetCodec.key(node.target)
    // Before the scope split, because it does not belong to either side of it: the tab is this
    // computer's whether the session runs here or on a paired one, and nothing is asked of a
    // library, so there is no call to track in flight and nothing that can be refused.
    if (action === "close")
    {
      onCloseTerminal(node.target)
      return
    }
    const key = SessionsTreeActions.keyOf(targetKey, action)
    const onStopped = node.live
      ? () =>
      {
          onCloseTerminal(node.target)
          changeAwaitingAsk({ kind: "accepted", targetKey, awaited: { target: node.target, group: sectionLabelOf(node.group) } })
        }
      : undefined
    if (node.operationScope === "local")
    {
      if (node.target.kind !== "local")
        throw new Error(`A local operation received a remote target: ${JSON.stringify(node.target)}`)
      const sessionId = node.target.sessionId
      if (action === "finalize" && node.live)
      {
        // The library decides: a main-copy agent with changes of its own waits in Session actions.
        let outcome: SessionMainFinishOutcome | null = null
        run(key, "Finish", async (): Promise<IpcResult<SessionsOpResult>> =>
        {
          const answer = await ports.finishMain(sessionId)
          if (!answer.ok || !answer.value.ok) return answer as IpcResult<SessionsOpResult>
          outcome = answer.value.value.outcome
          return { ok: true, value: { ok: true, value: undefined } }
        }, () =>
        {
          if (outcome === "stopped") onStopped?.()
          else WorkflowPortsOf.openWorkflow(sessionId)
        })
      }
      else if (action === "finalize")
        run(
          key,
          "Finish",
          () => ports.finalize(sessionId),
          onStopped,
        )
      // Local resume runs through the shell's session command, outside this row action handler.
      else if (action === "remove")
        run(key, "End session", () => ports.remove(sessionId), () => onCloseTerminal(node.target))
      else if (action === "erase")
        run(key, "Purge", () => ports.erase(sessionId), () => onCloseTerminal(node.target))
      else if (action === "retrySetup")
        retrySetup(key, sessionId)
      else if (action === "updateMain")
        updateMain(key, sessionId)
      else
        throw new Error(`Unknown local session action: ${JSON.stringify(action)}`)
    }
    else if (node.operationScope === "remote")
    {
      if (node.target.kind !== "remote")
        throw new Error(`A remote operation received a local target: ${JSON.stringify(node.target)}`)
      const target = node.target
      if (action === "finalize")
        run(
          key,
          "Finish",
          () => remotePorts.finalize(target.remoteEndpointId, target.sessionId),
          onStopped,
        )
      else if (action === "reopen")
        run(
          key,
          "Rerun",
          () => remotePorts.reopen(target.remoteEndpointId, target.sessionId),
          () => onRerunTerminal(target),
        )
      else
        throw new Error(`Unknown remote session action: ${JSON.stringify(action)}`)
    }
    else
      throw new Error(`Unknown operation scope: ${JSON.stringify(node.operationScope)}`)
  }, [ports, remotePorts, run, retrySetup, updateMain, onCloseTerminal, onRerunTerminal, sectionLabelOf])

  const pressWorkflow = useCallback((
    targetKey: string,
    sessionId: string,
    workflowId: string,
    action: SessionWorkflowAction,
    agreement: FinalizeAgreement = {},
  ): void =>
  {
    const key = SessionsTreeActions.workflowKeyOf(targetKey, action.id)
    sessionAsks.clear(sessionId, key)
    setInFlight((current) => new Set(current).add(key))
    const settle = (failure: string | null): void =>
    {
      setInFlight((current) =>
      {
        const next = new Set(current)
        next.delete(key)
        return next
      })
      setOpError((current) =>
      {
        if (failure !== null) return { key, text: failure }
        return current?.key === key ? null : current
      })
    }
    void WorkflowPortsOf.press(sessionId, action, agreement)
      .then((answer) =>
      {
        const kind = answer.kind
        switch (kind)
        {
          case "done":
            settle(null)
            return
          case "refused":
            settle(answer.sentence)
            return
          case "agreement":
            settle(null)
            SessionsTreeAsks.setup(sessionId, key, answer.setup,
              () => pressWorkflow(targetKey, sessionId, workflowId, action, { acknowledgeSetup: answer.setup.hash }))
            return
          case "working":
            settle(null)
            sessionAsks.post(sessionId, { key, label: "Session still works", sentence: answer.sentence,
              confirm: { label: "Finish anyway", run: () => pressWorkflow(targetKey, sessionId, workflowId, action, { confirmWorking: true }) } })
            WorkflowPortsOf.openWorkflow(sessionId)
            return
          default:
            throw new Error(`Unknown workflow press answer: ${JSON.stringify(kind satisfies never)}`)
        }
      })
      .catch((thrown: unknown) => settle(`${action.label} failed: ${ErrorText.of(thrown)}`))
  }, [])

  const requestWorkflow = useCallback((node: SessionTreeNode): void =>
  {
    if (!node.interactive || node.target.kind !== "local" || node.workflowPrimary === null) return
    const primary = node.workflowPrimary
    const targetKey = TerminalTargetCodec.key(node.target)
    const key = SessionsTreeActions.workflowKeyOf(targetKey, primary.actionId)
    if (inFlight.has(key)) return
    if (awaitingAsk.has(targetKey)) return
    if (!SessionsTreeActions.isWorkflowArmed(node, primary, pending))
    {
      WorkflowPortsOf.openWorkflow(node.target.sessionId)
      setPending({
        kind: "workflow",
        targetKey,
        target: node.target,
        workflowId: primary.workflowId,
        actionId: primary.actionId,
        label: primary.label,
      })
      return
    }
    setPending(null)
    const found = FinalizeAwait.findOf(node.target, currentSnapshots.current.snapshot, currentSnapshots.current.remoteSnapshot)
    if (found.state !== "found") return
    const current = SessionNodeState.primaryWorkflowActionOf(found.info.actions)
    if (current === null || current.workflowId !== primary.workflowId
      || current.action.id !== primary.actionId || current.action.label !== primary.label) return
    pressWorkflow(targetKey, node.target.sessionId, current.workflowId, current.action)
  }, [pending, inFlight, awaitingAsk, pressWorkflow])

  const requestSplitPrimary = useCallback((node: SessionTreeNode): void =>
  {
    if (!node.interactive || node.splitPrimary === null || node.splitPrimary.disabled) return
    const primary = node.splitPrimary
    const targetKey = TerminalTargetCodec.key(node.target)
    if (!SessionsTreeActions.isSplitArmed(node, primary, pending))
    {
      onOpenTerminal(node.target, node.tabTitle, "preview")
      setPending({
        kind: "split",
        targetKey,
        target: node.target,
        key: primary.key,
        label: primary.label,
      })
      return
    }
    setPending(null)
    props.splitPrimaryActions?.run(targetKey, primary.key)
  }, [pending, onOpenTerminal, props.splitPrimaryActions])

  // A confirmed action acts on the second click of the same button. Ended Finish returns through
  // the dialog path before confirmation; live Finish, worktree Finish and Remove remain armed.
  const request = useCallback((
    node: SessionTreeNode,
    action: SessionAction,
    /** Chosen from a tab menu, which is deliberate already; the row button arms first. */
    chosen = false,
    /** Confirmed through the live-children guard banner. */
    confirmedChildren = false,
  ): void =>
  {
    if (!node.interactive) return
    // A pair still out is not asked again. The library serializes operations, so the second call
    // would reach a record the first has already moved and be refused for an action that worked.
    const targetKey = TerminalTargetCodec.key(node.target)
    if (inFlight.has(SessionsTreeActions.keyOf(targetKey, action))) return
    if (awaitingAsk.has(targetKey)) return
    /**
     * Asks before a press that would end a session whose children still run, in that session's Session
     * actions. A Finish that only opens Session actions asks nothing: the press there ends it (r2541 asked
     * above the tree even then, AiAssistant #11). True: asked, the press waits for the answer.
     */
    const childrenAsked = (): boolean =>
    {
      if (confirmedChildren || node.badges.waitingChildren === null || !SessionsTreeActions.closesSession(action)) return false
      const verb = SessionsTreeActions.childrenConfirmVerbOf(action)
      const descriptions = node.badges.waitingChildren.children.map((child) => child.description).join(", ")
      const sentence = `${node.title} is waiting for ${descriptions}. ${verb} anyway?`
      setPending(null)
      if (node.target.kind === "local")
      {
        sessionAsks.post(node.target.sessionId, { key: SessionsTreeActions.keyOf(targetKey, action), label: "Live child sessions", sentence,
          confirm: { label: `${verb} anyway`, run: () => requestRef.current(node, action, true, true) } })
        WorkflowPortsOf.openWorkflow(node.target.sessionId)
      }
      else setChildrenAsk({ node, action, sentence, confirmLabel: `${verb} anyway` })
      return true
    }
    setChildrenAsk(null)
    const armedFor = (live: boolean, endedAt: number | null): boolean => pending?.kind === "session"
      && pending.targetKey === targetKey && pending.action === action && pending.live === live && pending.endedAt === endedAt
    let currentNode = node
    if (action === "finalize")
    {
      const current = currentSnapshots.current
      const found = FinalizeAwait.findOf(node.target, current.snapshot, current.remoteSnapshot)
      if (found.state === "unknown-yet" || found.state === "gone") return
      else if (found.state === "found")
      {
        // A running or waiting action lives in the session's workflow tab, which Finish… brings forward.
        if (SessionNodeState.opensWorkflow(found.info, found.scope) && node.target.kind === "local")
        {
          setPending(null)
          WorkflowPortsOf.openWorkflow(node.target.sessionId)
          return
        }
        if (node.target.kind === "local" && found.info.worktree !== undefined)
        {
          const sessionId = node.target.sessionId
          const asked = SessionsTreeOperation.preparesOf(found.info.worktree) ? null
            : FinalizeAsks.of(found.info, node.target, found.scope, sectionLabelOf(node.group))
          if (asked !== null)
          {
            if (childrenAsked()) return
            setPending(null)
            onOpenTerminal(node.target, found.info.tabTitle, "preview")
            onFinalizeAsk(asked)
            return
          }
          const live = SessionNodeState.isLive(found.info.life)
          // A running SVN worktree chooses in Session actions, Commit & merge or Discard; nothing starts before.
          if (found.info.worktree.kind === "svn" && live)
          {
            setPending(null)
            WorkflowPortsOf.openWorkflow(sessionId)
            return
          }
          if (childrenAsked()) return
          // No dialog asks first and Finish starts the commit at once, so a stray click only arms it.
          const endedAt = found.info.endedAt ?? null
          if (!confirmedChildren && !chosen && !armedFor(live, endedAt))
          {
            setPending({ kind: "session", targetKey, target: node.target, action, live, endedAt })
            return
          }
          setPending(null)
          // The answer comes once the Finish is saved; Session actions shows its steps while they run.
          WorkflowPortsOf.openWorkflow(sessionId)
          run(SessionsTreeActions.keyOf(targetKey, action), "Finish", async () =>
          {
            const answer = await AppControl.sessionsDone("sessions.finishWorktree", {
              session: AppControl.sessionOf(sessionId), choice: "commit",
            })
            if (answer.ok && !answer.value.ok && answer.value.code === "never-started")
            {
              const latest = currentSnapshots.current
              const current = FinalizeAwait.findOf(node.target, latest.snapshot, latest.remoteSnapshot)
              if (current.state === "found")
              {
                const ask = FinalizeAsks.of(current.info, node.target, current.scope, sectionLabelOf(node.group))
                if (ask !== null)
                {
                  onOpenTerminal(node.target, current.info.tabTitle, "preview")
                  onFinalizeAsk(ask)
                  return null
                }
              }
            }
            return answer
          })
          return
        }
        const live = SessionNodeState.isLive(found.info.life)
        if (live && !found.info.admits.includes("finalize")) return
        currentNode = {
          ...node,
          tabTitle: found.info.tabTitle,
          live,
          endedAt: found.info.endedAt ?? null,
        }
        // A running session with a question of its own (an SVN worktree) opens the dialog too.
        const ask = FinalizeAsks.of(found.info, node.target, found.scope, sectionLabelOf(node.group))
        if ((!live || ask !== null) && childrenAsked()) return
        if (!live || ask !== null)
        {
          setPending(null)
          if (ask !== null)
          {
            onOpenTerminal(node.target, found.info.tabTitle, "preview")
            onFinalizeAsk(ask)
          }
          return
        }
      }
      else
        throw new Error(`Unknown finalize request state: ${JSON.stringify(found)}`)
    }
    if (childrenAsked()) return
    // A confirmation is given over the terminal it is about, so the first accepted click puts it
    // on screen. A blocked duplicate above has no visual side effect.
    onOpenTerminal(currentNode.target, currentNode.tabTitle, "preview")
    if (!SessionsTreeActions.confirms(currentNode, action))
    {
      perform(currentNode, action)
      return
    }
    // A Finish chosen from a menu is deliberate already; Prune and Remove always take the second click
    // unless already confirmed through the live-children guard.
    if (confirmedChildren || armedFor(currentNode.live, currentNode.endedAt) || (chosen && action === "finalize"))
    {
      setPending(null)
      perform(currentNode, action)
      return
    }
    setPending({
      kind: "session",
      targetKey,
      target: currentNode.target,
      action,
      live: currentNode.live,
      endedAt: currentNode.endedAt,
    })
  }, [pending, perform, onOpenTerminal, inFlight, awaitingAsk, onFinalizeAsk, sectionLabelOf])
  const requestRef = useRef(request)
  requestRef.current = request

  const { finishRequests } = props
  useEffect(() => finishRequests?.subscribe((sessionId) =>
  {
    const node = trees === null ? null : SessionsTreeChoices.sessionNodeOf(trees, TerminalTargetCodec.key({ kind: "local", sessionId }))
    if (node === null) return false
    request(node, "finalize", true)
    return true
  }), [finishRequests, trees, request])

  const toggle = useCallback((nodeId: string) =>
  {
    const next = SessionsTreeChoices.toggled(collapsedRef.current, nodeId)
    collapsedRef.current = next
    setCollapsed(next)
    const section = SessionsTreeChoices.sectionGroupOf(nodeId)
    if (section !== null)
    {
      if (!collapsedLoaded.current) touchedSections.current.add(section)
      persistCollapsedSections(next)
    }
  }, [persistCollapsedSections])

  // The facts are captured HERE, when the menu opens. A session the snapshot no longer names
  // gets no menu at all: an item acting on a guess would be worse than none.
  const openMenu = useCallback((
    node: SessionTreeNode,
    position: ContextMenuPosition,
  ) =>
  {
    if (!node.interactive) return
    if (node.operationScope === "remote")
      setMenu({ kind: "remote-session", position, node, facts: sessionFacts(node.sessionId, TerminalTargetCodec.endpointOf(node.target) ?? undefined) })
    else if (node.operationScope === "local")
    {
      const facts = sessionFacts(node.sessionId)
      if (facts !== null)
        setMenu({
          kind: "session",
          position,
          node,
          facts,
        })
    }
    else
      throw new Error(`Unknown operation scope: ${JSON.stringify(node.operationScope)}`)
  }, [sessionFacts])

  const openGroupMenu = useCallback((facts: GroupRowFacts, position: ContextMenuPosition) =>
  {
    if (SessionsTreeGroupItems.any(facts))
      setMenu({ kind: "group", position, facts })
  }, [])

  // The endpoint and the name are the whole of it: what a paired computer offers does not depend on
  // its sessions, and the row is only drawn while that computer is connected.
  const openRemoteMenu = useCallback((
    remoteEndpointId: string,
    displayName: string,
    position: ContextMenuPosition,
  ) =>
  {
    setMenu({ kind: "remote-computer", position, remoteEndpointId, displayName })
  }, [])

  const shownMenu = useMemo(
    () => menu === null || trees === null ? menu : SessionsTreeChoices.currentMenu(menu, trees),
    [menu, trees],
  )
  useEffect(() =>
  {
    if (menu !== null && shownMenu === null) setMenu(null)
  }, [menu, shownMenu])

  /*
   * Held stable across a tick, which is the other half of the identity `SessionsTreeModel.build`
   * keeps. `TreeRow` is memoized, so a row is re-rendered when its node OR this object moves; a
   * fresh literal every render made the node identity buy nothing, and the whole tree re-rendered on
   * every poll. What is in here moves when a person does something - opens a menu, arms an action,
   * collapses a row, brings a tab to the front - and not when a session prints a line.
   */
  const chrome: SessionsTreeChrome = useMemo(() => ({
    groupItem: (key, group, hiddenWhenRemote) => ({
      key: "groups", label: "Groups", disabled: !groupState.ready || groupState.saving,
      children: [
        ...[
          ...sections.filter((section) => section.id === "none"),
          ...sections.filter((section) => section.id !== "none"),
        ].map((section) => ({
          key: section.id, label: SessionsGroupsState.labelOf(section), checked: group === section.id,
          disabled: !groupState.ready || groupState.saving,
          onSelect: () => groupState.assign(key, section.id),
        })),
        ...(hiddenWhenRemote === undefined ? [] : [{ kind: "separator" as const, key: "hidden-when-remote-separator" }, {
          key: "hidden-when-remote", label: "Hidden when remote", checked: hiddenWhenRemote,
          title: "While a remote computer is connected to this session, show it only under Remote connections",
          disabled: !groupState.ready || groupState.saving,
          onSelect: () => groupState.showWhenRemote(key, hiddenWhenRemote),
        }]),
      ],
    }),
    shownWhenRemote: groupState.shownWhenRemote,
    favoriteIds,
    pending,
    collapsed,
    inFront: activeTargetKey,
    inFlight,
    awaitingAsk,
    toggle,
    request,
    requestWorkflow,
    requestSplitPrimary,
    launch: onLaunch,
    openTask: props.onOpenTask,
    closeAgentTask,
    openProcesses: (sessionId) => SessionCommandRun.at(props.commands, "session.showProcesses", sessionId),
    openActions: (node) =>
    {
      if (props.onOpenSessionActions) props.onOpenSessionActions(node.target, node.tabTitle)
      else onOpenTerminal(node.target, node.tabTitle, "permanent")
    },
    supportsActions: (target) =>
    {
      if (target.kind === "local") return true
      else if (target.kind === "remote") return remoteSnapshot?.outbound.find((entry) => entry.remoteEndpointId === target.remoteEndpointId)
        ?.workspaceCapabilities?.includes("session-workspace.actions") === true
      else throw new Error(`Unknown session target: ${JSON.stringify(target)}`)
    },
    openTerminal: onOpenTerminal,
    scriptParentOf: (target) =>
    {
      const runId = target.sessionId
      let sessions: readonly SessionInfo[]
      switch (target.kind)
      {
        case "local": sessions = currentSnapshots.current.snapshot?.sessions ?? []; break
        case "remote": sessions = currentSnapshots.current.remoteSnapshot?.outbound.find((entry) => entry.remoteEndpointId === target.remoteEndpointId)?.sessions?.sessions ?? []; break
        default: throw new Error(`Unknown session target: ${JSON.stringify(target satisfies never)}`)
      }
      const run = sessions.find((session) => session.sessionId === runId)
      const parent = sessions.find((session) => session.sessionId === run?.script?.parentId
        || session.scripts?.runs.some((candidate) => candidate.runId === runId))
      return parent === undefined ? null : { sessionId: parent.sessionId, waiting: parent.scripts?.waitingOn !== undefined }
    },
    openMenu,
    openGroupMenu,
    openRemoteMenu,
    openSettings: onOpenSettings,
    dropTargetId,
    draggedSessionId: () => draggedSessionRef.current,
    startDrag: (sessionId) => { draggedSessionRef.current = sessionId },
    endDrag: () =>
    {
      draggedSessionRef.current = null
      setDropTargetId(null)
    },
    setDropTarget: setDropTargetId,
    canDropOn: (parentId) =>
    {
      const sessions = currentSnapshots.current.snapshot?.sessions ?? []
      const dragged = draggedSessionRef.current
      if (dragged === null)
      {
        const target = sessions.find((session) => session.sessionId === parentId)
        return target !== undefined && target.script === undefined
      }
      return SessionsTreeModel.canReparent(sessions, dragged, parentId)
    },
    canDropChildOn: (childId, parentId) =>
      SessionsTreeModel.canReparent(currentSnapshots.current.snapshot?.sessions ?? [], childId, parentId),
    reparentSession: (childId, parentId) =>
    {
      if (ports.setSessionParent === undefined) return
      run(`${childId}:reparent`, "Move under session", () => ports.setSessionParent!(childId, { sessionId: parentId, kind: "subsession" }))
    },
    disconnect: (remoteEndpointId, sessionIds) =>
    {
      void remotePorts.disconnect(remoteEndpointId, sessionIds).then((answer) =>
      {
        if (!answer.ok) throw new Error(answer.error)
        const entry = remoteSnapshot?.outbound.find((endpoint) => endpoint.remoteEndpointId === remoteEndpointId)
        for (const sessionId of sessionIds ?? entry?.selectedSessionIds ?? [])
          onCloseTerminal({ kind: "remote", remoteEndpointId, sessionId })
      }).catch((error: unknown) => AppClientUiReport.error(String(error)))
    },
  }), [
    pending, collapsed, activeTargetKey, inFlight, awaitingAsk, dropTargetId,
    toggle, request, requestWorkflow, requestSplitPrimary, onLaunch, onOpenTerminal, props.onOpenTask, closeAgentTask, props.commands, props.onOpenSessionActions, openMenu, openGroupMenu, openRemoteMenu,
    onOpenSettings, remotePorts, remoteSnapshot, onCloseTerminal, ports.setSessionParent, run,
    groupState.ready, groupState.saving, groupState.assign, groupState.showWhenRemote, groupState.shownWhenRemote, sections, favoriteIds,
  ])

  const resetFilters = (): void =>
  {
    setFilters(SessionsFilterState.allConst)
    setFilterText("")
  }

  return (
    <section
      className="jamat-sessions"
      aria-label="Sessions"
      // Anything that is not the armed button itself takes the question back. Without it an armed
      // Remove would sit there through a filter change and answer the next click on a row it no
      // longer belongs to.
      onClick={(event) =>
      {
        const clicked = event.target instanceof HTMLElement ? event.target : null
        const insidePanel = clicked !== null && event.currentTarget.contains(clicked)
        if (insidePanel && !clicked.closest("[data-confirm]"))
          setPending(null)
        /*
         * And then the keyboard goes back where it is used. One handler for the whole panel rather
         * than one per row, because the rule is about the tree and not about a control in it: a row,
         * a twisty, a filter chip and the padding between them all leave the caret on something that
         * does nothing with it. The filter box is the single exception and keeps what the click just
         * gave it. A row that puts ANOTHER session in front is not undone by this: that panel takes
         * the caret when it becomes active, which happens after this click.
         *
         * A portal event still bubbles through this React tree although its target is no DOM child
         * of the panel. `insidePanel` keeps menu choices out of both the cancellation and focus rule.
         */
        if (insidePanel
          && clicked.closest("input, textarea") === null)
          props.onFocusTerminal()
      }}
    >
      <header className="jamat-sessions__head">
        {/* No row of its own for the one verb: `New session` sits on the sidebar's title line,
            which was already drawn and had space to its right. */}
        <SessionsSavedFilters
          saved={savedFilters.saved} filters={filters} filterText={filterText}
          naming={namingFilter} saving={savedFilters.saving} onReset={resetFilters}
          onApply={(saved) => { setFilters(saved.filters); setFilterText(saved.filterText) }}
          onMenu={(savedId, position) => { setMenu(null); setFilterMenu({ savedId, position }) }}
          onCancel={() => setNamingFilter(false)}
          onSave={(name) =>
          {
            void savedFilters.save([...savedFilters.saved, {
              id: crypto.randomUUID(), name, filters, filterText,
            }]).then((stored) => { if (stored) setNamingFilter(false) })
          }}
        />
        <input
          className="jamat-sessions__filter"
          type="text"
          aria-label="Filter sessions"
          placeholder="filter sessions…"
          value={filterText}
          onChange={(event) => setFilterText(event.target.value)}
        />
      </header>

      {savedFilters.error !== null && <p className="jamat-sessions__error" role="alert">
        {savedFilters.error}
        {!savedFilters.ready && <button className="jamat-sessions__retry" type="button" onClick={savedFilters.reload}>Retry</button>}
      </p>}
      {groupState.error !== null && <p className="jamat-sessions__error" role="alert">
        {groupState.error}
        {!groupState.ready && <button className="jamat-sessions__retry" type="button" onClick={groupState.reload}>Retry</button>}
      </p>}

      {error !== null && (
        <p className="jamat-sessions__error">
          {error}
          <button className="jamat-sessions__retry" type="button" onClick={refresh}>Retry</button>
        </p>
      )}
      {remoteError !== null && (
        <p className="jamat-sessions__error">
          {remoteError}
          <button className="jamat-sessions__retry" type="button" onClick={refreshRemote}>
            Retry
          </button>
        </p>
      )}
      {childrenAsk !== null && (
        <div className="jamat-sessions__setup-ask" role="group" aria-label="Live child sessions">
          <p role="alert">{childrenAsk.sentence}</p>
          <p className="jamat-sessions__setup-ask-actions">
            <button
              type="button"
              onClick={() =>
              {
                const confirmed = childrenAsk
                setChildrenAsk(null)
                request(confirmed.node, confirmed.action, true, true)
              }}
            >{childrenAsk.confirmLabel}</button>
            <button type="button" onClick={() => setChildrenAsk(null)}>Cancel</button>
          </p>
        </div>
      )}
      {opError !== null && <p className="jamat-sessions__error">{opError.text}</p>}

      {/* The rows branch exhaustively on a dozen discriminants and throw on anything else, which is
          right and is why this is here: without it one value out of a record nobody planned for
          takes the whole window, not the panel. */}
      <ErrorBoundary what="The sessions tree" onError={ports.reportError}>
        <div className="jamat-sessions__body">
          {trees === null
            ? <p className="jamat-sessions__empty">Reading sessions…</p>
            : <TreeBodies trees={trees} chrome={chrome} />}
        </div>
      </ErrorBoundary>

      {/* Nothing about the Host: that reading is one component in the status bar, and a second copy
          of it here was a second thing to keep in step with the first. */}
      <footer className="jamat-sessions__foot">
        {snapshot !== null && snapshot.orphans.length > 0 && (
          <Orphans
            orphans={snapshot.orphans}
            open={orphansOpen}
            onToggle={() => setOrphansOpen((current) => !current)}
            onAdopt={(runtimeSessionId) =>
              run(`orphan:${runtimeSessionId}`, "Adopt", () => ports.adoptOrphan(runtimeSessionId))}
          />
        )}
        <button
          className="jamat-sessions__foot-button jamat-sessions__view-toggle"
          type="button"
          aria-haspopup="menu" aria-expanded={groupingMenu !== null}
          title={SessionsViewState.labelsConst[view]}
          onClick={(event) =>
          {
            const box = event.currentTarget.getBoundingClientRect()
            setMenu(null)
            setFilterMenu(null)
            setGroupingMenu({ x: box.left, y: box.top })
          }}
          onContextMenu={(event) =>
          {
            event.preventDefault()
            switchView(SessionsViewState.defaultConst)
            setGroupingMenu(null)
          }}
        >
          Grouping
        </button>
        <button className="jamat-sessions__foot-button jamat-sessions__filter-toggle" type="button"
          aria-haspopup="menu" aria-expanded={filterMenu !== null}
          data-active={!SessionsFilterState.equal(filters, SessionsFilterState.defaultConst) || filterText.trim() !== ""}
          title="Filter sessions. Right-click to restore default filters (Active)."
          onClick={(event) =>
          {
            const box = event.currentTarget.getBoundingClientRect()
            setMenu(null)
            setGroupingMenu(null)
            setFilterMenu({ position: { x: box.left, y: box.top }, savedId: null })
          }}
          onContextMenu={(event) =>
          {
            event.preventDefault()
            setFilters(SessionsFilterState.defaultConst)
            setFilterText("")
            setFilterMenu(null)
          }}
        >Filter</button>
      </footer>

      {groupingMenu !== null && <ContextMenu position={groupingMenu} ariaLabel="Session grouping"
        items={(Object.keys(SessionsViewState.labelsConst) as SessionsTabsView[]).map((choice) => ({
          key: choice, label: SessionsViewState.labelsConst[choice], checked: view === choice,
          onSelect: () => switchView(choice),
        }))}
        onClose={() => setGroupingMenu(null)}
      />}

      {filterMenu !== null && <SessionsFilterMenu {...filterMenu}
        filters={filters} saved={savedFilters.saved} canSave={savedFilters.ready && !savedFilters.saving}
        onChange={setFilters} onReset={resetFilters} onSave={() => setNamingFilter(true)}
        onDelete={(id) => { void savedFilters.save(savedFilters.saved.filter((saved) => saved.id !== id)) }}
        onClose={() => setFilterMenu(null)}
      />}

      {shownMenu !== null && (
        <TreeMenu
          menu={shownMenu}
          commands={props.commands}
          chrome={chrome}
          sessions={snapshot?.sessions ?? []}
          canReparent={ports.setSessionParent !== undefined}
          onSwitchAccount={(sessionId, accounts) => setSwitchAccount({ sessionId, accounts })}
          onMoveParent={(sessionId, sessionTitle, currentParentId) => setMoveParent({ sessionId, sessionTitle, currentParentId })}
          onDetachParent={(sessionId) =>
          {
            if (ports.setSessionParent === undefined) return
            run(`${sessionId}:detach`, "Detach", () => ports.setSessionParent!(sessionId, null))
          }}
          onStartSource={setStartSource}
          onClose={() => setMenu(null)}
        />
      )}
      {switchAccount !== null && <SwitchAccountDialog key={switchAccount.sessionId} {...switchAccount} onClose={() => setSwitchAccount(null)} />}
      {moveParent !== null && ports.setSessionParent !== undefined && (
        <MoveParentDialog
          key={moveParent.sessionId}
          sessionId={moveParent.sessionId}
          sessionTitle={moveParent.sessionTitle}
          currentParentId={moveParent.currentParentId}
          candidates={SessionsTreeModel.parentCandidatesOf(snapshot?.sessions ?? [], moveParent.sessionId)}
          onSubmit={(parentId, kind) => ports.setSessionParent!(moveParent.sessionId, { sessionId: parentId, kind })}
          onClose={() => setMoveParent(null)}
        />
      )}
      {startSource !== null && <StartSourceDialog target={startSource} onClose={() => setStartSource(null)} />}
      {props.favorites !== undefined && props.favoritesSheet !== undefined && (
        <SessionsFavoritesSheet
          open={favoritesOpen}
          snapshot={snapshot}
          favorites={props.favorites}
          marks={marks}
          onOpenTerminal={onOpenTerminal}
          onClose={() => props.favoritesSheet?.setOpen(false)}
          onFocusTerminal={props.onFocusTerminal}
        />
      )}
    </section>
  )
}

/** Whichever of the two row menus is open. One at a time, which is what the one state field says. */
function TreeMenu(props: {
  menu: TreeMenuState
  commands: CommandRegistry
  chrome: SessionsTreeChrome
  sessions: readonly SessionInfo[]
  canReparent: boolean
  onSwitchAccount: (sessionId: string, accounts: readonly AccountView[]) => void
  onMoveParent: (sessionId: string, sessionTitle: string, currentParentId: string | null) => void
  onDetachParent: (sessionId: string) => void
  onStartSource: (target: StartSourceTarget) => void
  onClose: () => void
}): React.JSX.Element
{
  const { menu, commands, onClose } = props
  if (menu.kind === "session")
  {
    const sessionInfo = props.sessions.find((candidate) => candidate.sessionId === menu.node.sessionId)
    const parentItems: ContextMenuEntry[] = []
    if (props.canReparent && sessionInfo !== undefined && sessionInfo.script === undefined)
    {
      if (SessionsTreeModel.parentCandidatesOf(props.sessions, sessionInfo.sessionId).length > 0)
        parentItems.push({
          key: "session-move-parent",
          label: "Move under session…",
          onSelect: () => props.onMoveParent(sessionInfo.sessionId, sessionInfo.title, sessionInfo.parent?.sessionId ?? null),
        })
      if (sessionInfo.parent !== undefined)
        parentItems.push({
          key: "session-detach-parent",
          label: "Detach",
          onSelect: () => props.onDetachParent(sessionInfo.sessionId),
        })
    }
    return (
      <SessionsTreeContextMenu
        position={menu.position}
        commands={commands}
        sessionId={menu.node.sessionId}
        facts={menu.facts}
        actions={menu.node.actions}
        // A nested row is filed in its parent's group, so a group of its own would change nothing on screen.
        groupItem={menu.node.filedWithParent
          ? undefined
          : props.chrome.groupItem(SessionsTreeModel.groupKeyOf(menu.node), menu.node.group,
            !props.chrome.shownWhenRemote.has(SessionsTreeModel.groupKeyOf(menu.node)))}
        parentItems={parentItems.length > 0 ? parentItems : undefined}
        // A Finish picked from the menu acts at once, as the tab menu's Finish does; Prune still arms.
        timedSession={menu.node.timedSession ?? null}
        onAction={(action) => props.chrome.request(menu.node, action, action === "finalize")}
        onSwitchAccount={accounts => props.onSwitchAccount(menu.node.sessionId, accounts)}
        onClose={onClose}
      />
    )
  }
  else if (menu.kind === "group")
    return (
      <SessionsTreeGroupMenu
        position={menu.position}
        commands={commands}
        facts={menu.facts}
        groupItem={menu.facts.groupKey === undefined ? undefined : props.chrome.groupItem(menu.facts.groupKey, menu.facts.group ?? "none")}
        onStartSource={(target) => { onClose(); props.onStartSource(target) }}
        onClose={onClose}
      />
    )
  else if (menu.kind === "remote-session")
    return (
      <ContextMenu
        position={menu.position}
        ariaLabel="Remote session actions"
        className="jamat-tab-menu"
        items={RemoteSessionMenu.items(menu.node, props.chrome, commands, menu.facts)}
        onClose={onClose}
      />
    )
  else if (menu.kind === "remote-computer")
    return (
      <ContextMenu
        position={menu.position}
        ariaLabel="Remote computer actions"
        className="jamat-tab-menu"
        items={RemoteComputerMenu.items(menu, props.chrome)}
        onClose={onClose}
      />
    )
  else
    throw new Error(`Unknown tree menu: ${JSON.stringify(menu)}`)
}

interface SectionStats {
  count: number
  attentionCount: number
  waitingCount: number
}

function addNodeStats(nodes: readonly TreeNode[], stats: SectionStats): void
{
  for (const node of nodes)
  {
    if (node.kind === "session")
    {
      if (!node.innerRun)
      {
        stats.count += 1
        if (node.glyph === "waiting")
        {
          stats.waitingCount += 1
          stats.attentionCount += 1
        }
        else if (node.badges.attention)
          stats.attentionCount += 1
      }
      addNodeStats(node.children, stats)
    }
    else if (node.kind === "category" || node.kind === "project")
      addNodeStats(node.children, stats)
    else
      throw new Error(`Unknown tree node: ${JSON.stringify(node satisfies never)}`)
  }
}

function addRemoteStats(remote: RemoteSessionsSections | null, stats: SectionStats): void
{
  if (remote === null) return
  for (const computer of [...remote.outbound, ...remote.inbound])
    for (const endpoint of computer.endpoints)
      addNodeStats(endpoint.tree.nodes, stats)
}

function sectionStatsOf(nodes: readonly TreeNode[], remote: RemoteSessionsSections | null): SectionStats
{
  const stats: SectionStats = { count: 0, attentionCount: 0, waitingCount: 0 }
  addNodeStats(nodes, stats)
  addRemoteStats(remote, stats)
  return stats
}

function defaultSectionStatsOf(trees: SessionsTrees): SectionStats
{
  if (trees.view === "together") return sectionStatsOf(trees.both.nodes, null)
  else if (trees.view === "states")
  {
    const stats: SectionStats = { count: 0, attentionCount: 0, waitingCount: 0 }
    for (const group of trees.groups)
    {
      addNodeStats(group.tree.nodes, stats)
      addRemoteStats(group.remote, stats)
    }
    return stats
  }
  else
    throw new Error(`Unknown sessions view: ${JSON.stringify(trees satisfies never)}`)
}

function SectionHeading(props: {
  title: string
  open: boolean
  stats: SectionStats
  onToggle: () => void
}): React.JSX.Element
{
  const foldedAttention = !props.open && props.stats.attentionCount > 0
  return (
    <h3 className="jamat-sessions__section-heading">
      <button
        className={`jamat-sessions__section-toggle${foldedAttention ? " jamat-sessions__section-toggle--attention" : ""}`}
        type="button"
        aria-expanded={props.open}
        aria-label={`${props.open ? "Collapse" : "Expand"} ${props.title}`}
        onClick={props.onToggle}
      >
        <span className="jamat-sessions__section-twisty" aria-hidden="true">
          {props.open ? "▾" : "▸"}
        </span>
        <span className="jamat-sessions__section">{props.title}</span>
        {props.stats.count > 0 && (
          <span className="jamat-sessions__section-count" aria-hidden="true">
            {props.stats.count}
          </span>
        )}
        {foldedAttention && (
          <span
            className={`jamat-sessions__section-attention${props.stats.waitingCount > 0 ? " jamat-sessions__section-attention--waiting" : ""}`}
            title={props.stats.waitingCount > 0
              ? `${props.stats.attentionCount} needing attention (${props.stats.waitingCount} waiting)`
              : `${props.stats.attentionCount} unread`}
            aria-label={`${props.stats.attentionCount} needing attention`}
          >
            <span className="jamat-sessions__section-attention-mark" aria-hidden="true" />
            {props.stats.attentionCount}
          </span>
        )}
      </button>
    </h3>
  )
}

function AssignedGroupBody({ group, chrome }: { group: AssignedGroupTree; chrome: SessionsTreeChrome }): React.JSX.Element | null
{
  if (group.tree.nodes.length === 0
    && (group.remote?.outbound.length ?? 0) + (group.remote?.inbound.length ?? 0) === 0)
    return null
  const collapseId = SessionsTreeChoices.sectionCollapseIdOf(group.key)
  const open = !chrome.collapsed.has(collapseId)
  const stats = sectionStatsOf(group.tree.nodes, group.remote)
  return (
    <section
      className={`jamat-sessions__assigned-group${open ? "" : " jamat-sessions__assigned-group--collapsed"}`}
      aria-label={group.title}
    >
      <SectionHeading title={group.title} open={open} stats={stats} onToggle={() => chrome.toggle(collapseId)} />
      {open && (
        <>
          {group.tree.nodes.length > 0 && <TreeBody result={group.tree} chrome={chrome} />}
          <RemoteBodies remote={group.remote} chrome={chrome} />
        </>
      )}
    </section>
  )
}

function TreeBodies(props: {
  trees: SessionsTrees
  chrome: SessionsTreeChrome
}): React.JSX.Element
{
  const { trees, chrome } = props
  return <div className="jamat-sessions__stack">
    {trees.sections.map((section) =>
    {
      if (section.id === "none")
      {
        const collapseId = SessionsTreeChoices.sectionCollapseIdOf(section.id)
        const open = !chrome.collapsed.has(collapseId)
        return <section
          key={section.id}
          className={`jamat-sessions__default-group${open ? "" : " jamat-sessions__default-group--collapsed"}`}
          aria-label={section.title}
        >
          <SectionHeading title={section.title} open={open} stats={defaultSectionStatsOf(trees)} onToggle={() => chrome.toggle(collapseId)} />
          {open && <DefaultTreeBody trees={trees} chrome={chrome} />}
        </section>
      }
      const group = trees.assigned.find((entry) => entry.key === section.id)!
      return <AssignedGroupBody key={section.id} group={group} chrome={chrome} />
    })}
    {/* Another computer is a PLACE, not a section of this person's work, so it sits after every
        section they composed rather than inside the one that happens to be first. It was drawn at
        the end of Sessions, which put it above a group added later. In `states` there is no block
        to move: those rows are inside the state group their work state puts them in. */}
    {trees.view !== "states" && <RemoteBodies remote={trees.remote} chrome={chrome} />}
  </div>
}

function DefaultTreeBody({ trees, chrome }: { trees: SessionsTrees; chrome: SessionsTreeChrome }): React.JSX.Element
{
  if (trees.view === "states")
    return <>
      {trees.groups.map((group) => <section key={group.key} aria-label={group.title}>
        <h3 className="jamat-sessions__section">{group.title}</h3>
        {(group.tree.nodes.length > 0
          || (group.remote?.outbound.length ?? 0) + (group.remote?.inbound.length ?? 0) === 0)
          && <TreeBody result={group.tree} chrome={chrome} empty="No sessions in this group." />}
        <RemoteBodies remote={group.remote} chrome={chrome} />
      </section>)}
    </>
  if (trees.view === "together")
    return <TreeBody result={trees.both} chrome={chrome} />
  else
    throw new Error(`Unknown sessions view: ${JSON.stringify(trees)}`)
}

function RemoteBodies(props: {
  remote: RemoteSessionsSections | null
  chrome: SessionsTreeChrome
}): React.JSX.Element | null
{
  const { remote, chrome } = props
  if (remote === null) return null
  return <>
    <RemoteSection title="Remote" computers={remote.outbound} chrome={chrome}
      sessionEmpty="No sessions." onRowMenu={chrome.openRemoteMenu} />
    <RemoteSection title="Remote connections" computers={remote.inbound} chrome={chrome}
      sessionEmpty="No attached sessions." onRowMenu={null} />
  </>
}

function RemoteSection(props: {
  title: string
  computers: readonly RemoteSessionsComputerTree[]
  chrome: SessionsTreeChrome
  sessionEmpty: string
  onRowMenu: RemoteRowMenu | null
}): React.JSX.Element | null
{
  if (props.computers.length === 0) return null
  return (
    <>
      <h3 className="jamat-sessions__section">{props.title}</h3>
      <div>
        {props.computers.map((computer) => (
          <RemoteComputer
            key={computer.id}
            computer={computer}
            chrome={props.chrome}
            sessionEmpty={props.sessionEmpty}
            onRowMenu={props.onRowMenu}
          />
        ))}
      </div>
    </>
  )
}

function RemoteComputer(props: {
  computer: RemoteSessionsComputerTree
  chrome: SessionsTreeChrome
  sessionEmpty: string
  onRowMenu: RemoteRowMenu | null
}): React.JSX.Element
{
  const { computer, chrome, onRowMenu } = props
  const open = !chrome.collapsed.has(computer.id)
  const only = computer.endpoints.length === 1 ? computer.endpoints[0] : null
  return (
    <div>
      {/* The computer row is the endpoint's own row whenever there is one of them, which is what
          the endpoint level collapsing away means; with several, each endpoint carries its menu. */}
      <RemoteGroupRow
        id={computer.id}
        label={computer.label}
        status={only?.status ?? null}
        open={open}
        onToggle={chrome.toggle}
        onContextMenu={onRowMenu === null || only === null
          ? null
          : (position) => onRowMenu(only.remoteEndpointId, computer.label, position)}
      />
      {open && (
        <div className="jamat-sessions__children">
          {only === null
            ? computer.endpoints.map((endpoint) => (
                <RemoteEndpoint
                  key={endpoint.id}
                  endpoint={endpoint}
                  chrome={chrome}
                  sessionEmpty={props.sessionEmpty}
                  onContextMenu={onRowMenu === null
                    ? null
                    : (position) =>
                        onRowMenu(endpoint.remoteEndpointId, computer.label, position)}
                />
              ))
            : <TreeBody result={only.tree} chrome={chrome} empty={props.sessionEmpty} />}
        </div>
      )}
    </div>
  )
}

function RemoteEndpoint(props: {
  endpoint: RemoteSessionsComputerTree["endpoints"][number]
  chrome: SessionsTreeChrome
  sessionEmpty: string
  onContextMenu: ((position: ContextMenuPosition) => void) | null
}): React.JSX.Element
{
  const { endpoint, chrome } = props
  const open = !chrome.collapsed.has(endpoint.id)
  return (
    <div>
      <RemoteGroupRow
        id={endpoint.id}
        label={endpoint.label}
        status={endpoint.status}
        open={open}
        onToggle={chrome.toggle}
        onContextMenu={props.onContextMenu}
      />
      {open && (
        <div className="jamat-sessions__children">
          <TreeBody result={endpoint.tree} chrome={chrome} empty={props.sessionEmpty} />
        </div>
      )}
    </div>
  )
}

/**
 * The one thing on a group row that folds it away. A button of its own rather than the whole row:
 * the row is what a person points AT to read it, and while the name was part of the control every
 * misaimed click cost the reader the tree they were looking at. The arrow is decoration, so the
 * button takes its name from the group it belongs to.
 */
function TreeTwisty(props: {
  open: boolean
  label: string
  onToggle: () => void
}): React.JSX.Element
{
  return (
    <button
      className="jamat-sessions__twisty"
      type="button"
      aria-expanded={props.open}
      aria-label={`${props.open ? "Collapse" : "Expand"} ${props.label}`}
      onClick={props.onToggle}
    >
      {props.open ? "▾" : "▸"}
    </button>
  )
}

function RemoteGroupRow(props: {
  id: string
  label: string
  status: RemoteSessionsComputerTree["endpoints"][number]["status"] | null
  open: boolean
  onToggle: (id: string) => void
  onContextMenu: ((position: ContextMenuPosition) => void) | null
}): React.JSX.Element
{
  const onContextMenu = props.onContextMenu
  return (
    <div
      className="jamat-sessions__group-row"
      onContextMenu={onContextMenu === null
        ? undefined
        : (event) =>
        {
            event.preventDefault()
            onContextMenu({ x: event.clientX, y: event.clientY })
          }}
    >
      <TreeTwisty
        open={props.open}
        label={props.label}
        onToggle={() => props.onToggle(props.id)}
      />
      <span className="jamat-sessions__group">
        <span className="jamat-sessions__label">{props.label}</span>
        {props.status !== null && (
          <span
            className={`jamat-sessions__remote-status jamat-sessions__remote-status--${props.status}`}
          >
            {props.status}
          </span>
        )}
      </span>
    </div>
  )
}

/**
 * `empty` names the section rather than the state it is empty for. Under a heading of its own, both
 * default sentences are about the tree ABOVE: "No sessions yet." is answered by the sessions there,
 * and a tabs section reading "No session matches this filter." reads as that tree's answer repeated.
 */
function TreeBody(props: {
  result: TreeResult
  chrome: SessionsTreeChrome
  empty?: string
}): React.JSX.Element
{
  const { result, chrome, empty } = props
  if (result.emptyState === "noSessions")
    return <p className="jamat-sessions__empty">{empty ?? "No sessions yet."}</p>
  else if (result.emptyState === "noMatch")
    return <p className="jamat-sessions__empty">{empty ?? "No session matches this filter."}</p>
  else if (result.emptyState === "none")
    return (
      <div>
        {result.nodes.map((node) => <TreeRow key={node.id} node={node} chrome={chrome} />)}
      </div>
    )
  else
    throw new Error(`Unknown tree empty state: ${JSON.stringify(result.emptyState)}`)
}

/**
 * Memoized, and this is the consumer `SessionsTreeModel.withIdentity` was written for. It keeps the
 * previous node OBJECT for every row a tick did not move, which changes nothing at all unless
 * something compares that identity - and nothing did: every row was a plain function re-invoked on
 * every parent render, so the fingerprint pass was a `JSON.stringify` per node per tick buying
 * nothing. The `chrome` beside it is held in a `useMemo` for the same reason; a fresh object there
 * would defeat this on its own.
 */
const TreeRow = memo(function TreeRow(
  props: { node: TreeNode; chrome: SessionsTreeChrome },
): React.JSX.Element
{
  const { node, chrome } = props
  if (node.kind === "category")
  {
    if (node.children.length === 1 && node.children[0].kind === "project")
      return <CompactCategoryProjectRow category={node} project={node.children[0]} chrome={chrome} />
    return (
      <GroupRow
        node={node}
        launch={node.categoryId === null
          ? null
          : { category: node.categoryId }}
        chrome={chrome}
      />
    )
  }
  else if (node.kind === "project")
    return (
      <GroupRow
        node={node}
        title={node.path}
        launch={node.launch === null
          ? null
          : {
              prefill: {
                binding: {
                  mode: "project",
                  categoryId: node.launch.categoryId,
                  projectName: node.launch.projectName,
                  projectPath: node.launch.projectPath,
                },
              },
            }}
        chrome={chrome}
      />
    )
  else if (node.kind === "session")
    return <SessionRow node={node} chrome={chrome} />
  else
    throw new Error(`Unknown tree node: ${JSON.stringify(node satisfies never)}`)
})

/**
 * A root or a project: the same row, with only the name and the actions that belong to it.
 *
 * The twisty, the name and the launch action are three things side by side, and only the first of
 * them is a button: a button within a button is not markup a browser keeps, and a name that folded
 * its own group away turned every missed click into a collapsed tree.
 */
function GroupRow(props: {
  node: GroupTreeNode
  title?: string
  launch?: LauncherIntent | null
  chrome: SessionsTreeChrome
}): React.JSX.Element
{
  const { node, chrome, launch = null } = props
  const open = !chrome.collapsed.has(node.id)
  return (
    <div>
      {/* On the row rather than on this container: the children hang in the sibling below, so a
          right-click on a project never bubbles a second menu out of its category's. */}
      <div
        className="jamat-sessions__group-row"
        onContextMenu={(event) =>
        {
          event.preventDefault()
          chrome.openGroupMenu(GroupRowMenu.factsOf(node), { x: event.clientX, y: event.clientY })
        }}
      >
        <TreeTwisty open={open} label={node.label} onToggle={() => chrome.toggle(node.id)} />
        <span className="jamat-sessions__group" title={props.title}>
          <SessionsTreeGroupLabel node={node} />
        </span>
        {launch !== null && (
          <span className="jamat-sessions__group-actions">
            <LaunchButton intent={launch} label={node.label} chrome={chrome} />
          </span>
        )}
      </div>
      {open && (
        <div className="jamat-sessions__children">
          {node.children.map((child) => <TreeRow key={child.id} node={child} chrome={chrome} />)}
        </div>
      )}
    </div>
  )
}

/**
 * A category holding a single visible project rendered as `Category › Project` on one row: the
 * twisty folds the project, while right-clicking the category part opens the category menu and
 * right-clicking the project part or row opens the project menu.
 */
function CompactCategoryProjectRow(props: {
  category: Extract<TreeNode, { kind: "category" }>
  project: Extract<TreeNode, { kind: "project" }>
  chrome: SessionsTreeChrome
}): React.JSX.Element
{
  const { category, project, chrome } = props
  const open = !chrome.collapsed.has(project.id)
  const launch: LauncherIntent | null = project.launch === null
    ? null
    : {
        prefill: {
          binding: {
            mode: "project",
            categoryId: project.launch.categoryId,
            projectName: project.launch.projectName,
            projectPath: project.launch.projectPath,
          },
        },
      }
  return (
    <div>
      <div
        className="jamat-sessions__group-row jamat-sessions__group-row--compact"
        onContextMenu={(event) =>
        {
          event.preventDefault()
          chrome.openGroupMenu(GroupRowMenu.factsOf(project), { x: event.clientX, y: event.clientY })
        }}
      >
        <TreeTwisty open={open} label={project.label} onToggle={() => chrome.toggle(project.id)} />
        <span className="jamat-sessions__group jamat-sessions__group--compact" title={project.path}>
          <span
            className="jamat-sessions__label jamat-sessions__compact-category"
            onContextMenu={(event) =>
            {
              event.preventDefault()
              event.stopPropagation()
              chrome.openGroupMenu(GroupRowMenu.factsOf(category), { x: event.clientX, y: event.clientY })
            }}
          >
            {category.label}
          </span>
          <span className="jamat-sessions__compact-sep" aria-hidden="true">›</span>
          <span className="jamat-sessions__label jamat-sessions__compact-project">
            {project.label}
          </span>
        </span>
        {launch !== null && (
          <span className="jamat-sessions__group-actions">
            <LaunchButton intent={launch} label={project.label} chrome={chrome} />
          </span>
        )}
      </div>
      {open && (
        <div className="jamat-sessions__children">
          {project.children.map((child) => <TreeRow key={child.id} node={child} chrome={chrome} />)}
        </div>
      )}
    </div>
  )
}

/**
 * What a group row hands its menu: the place a new session would be started in, and the folder the
 * row holds. A category has the first and never the second; a project holds a folder whether or not
 * the catalog names it, which is why the two are read apart rather than as one "is this a project".
 */
class GroupRowMenu
{
  static factsOf(node: GroupTreeNode): GroupRowFacts
  {
    if (node.kind === "category")
      return {
        place: node.categoryId === null ? null : { kind: "category", categoryId: node.categoryId },
        groupKey: SessionsTreeModel.groupKeyOf(node), group: node.group,
        folder: null,
      }
    else if (node.kind === "project")
      return {
        place: node.launch === null ? null : { kind: "project", project: node.launch },
        groupKey: SessionsTreeModel.groupKeyOf(node), group: node.group,
        folder: node.folderSessionId === null
          ? null
          : { path: node.path, sessionId: node.folderSessionId },
        ...(node.launch === null ? {} : { start: { label: "Start plan or task session…",
          target: { path: "", owner: node.launch.projectPath, title: "" } } }),
      }
    else
      throw new Error(`Unknown group node: ${JSON.stringify(node satisfies never)}`)
  }
}

/**
 * The launcher opened knowing where. A project skips to New Session; a category opens the project
 * name strip in that root. The accessible name says which row, because the buttons carry one label.
 */
function LaunchButton(props: {
  intent: LauncherIntent
  label: string
  chrome: SessionsTreeChrome
}): React.JSX.Element
{
  const { intent, label, chrome } = props
  return (
    <SessionsTreeActionButton
      label="+ Session"
      ariaLabel={`+ Session in ${label}`}
      onClick={() => chrome.launch(intent)}
    />
  )
}

/**
 * A session, and under it whatever was installed for it. The install is drawn nested rather than
 * beside it because it is something that happened TO this session: as a sibling it reads as a
 * second session the user started and does not recognise. A session child of the same project hangs
 * here the same way, with no twisty on this row, and carries its own runs under it.
 */
function SessionRow(props: {
  node: SessionTreeNode
  chrome: SessionsTreeChrome
}): React.JSX.Element
{
  const { node, chrome } = props
  // What the panel is asked at a glance: of everything listed here, which one am I in. The row says
  // it, not the title, because the tint is about the whole line and a person reads the line.
  const targetKey = TerminalTargetCodec.key(node.target)
  const inFront = chrome.inFront === targetKey
  const marked = node.badges.attention
  const inlineActions = SessionsTreeActions.inlineOf(node, chrome.pending)
  const splitPrimary = SessionsTreeActions.splitPrimaryOf(node, chrome.pending)
  const workflowPrimary = splitPrimary === null ? SessionsTreeActions.workflowPrimaryOf(node, chrome.pending) : null
  const confirming = (splitPrimary !== null && SessionsTreeActions.isSplitArmed(node, splitPrimary, chrome.pending))
    || (workflowPrimary !== null && SessionsTreeActions.isWorkflowArmed(node, workflowPrimary, chrome.pending))
    || inlineActions.some((action) => SessionsTreeActions.isArmed(node, action, chrome.pending))
  const flash = useSessionStateFlash(node.glyph)
  const tooltip = useSessionRowTooltip()
  const finishedRuns = node.scriptHistoryRows
  const nestedProcesses = node.processes?.placement === "nested" ? node.processes : null
  const besideProcesses = node.processes?.placement === "beside" ? node.processes : null
  const nonProcessChildren = node.children.filter((child) => !(child.kind === "session" && child.innerRun))
  const runChildren = new Map(node.children.flatMap((child) =>
    child.kind === "session" && child.innerRun ? [[child.sessionId, child] as const] : []))
  const renderRun = (sessionId: string): React.JSX.Element | null =>
  {
    const child = runChildren.get(sessionId)
    return child === undefined ? null : <TreeRow key={child.id} node={child} chrome={chrome} />
  }
  const renderHistory = (run: ScriptRunNode): React.JSX.Element => (
    <ScriptRunRow
      key={run.runId}
      parentId={node.sessionId}
      run={run}
      interactive={node.interactive}
      onOpen={() => chrome.openTask(node.target, { kind: "script", runId: run.runId }, run.title)}
    />
  )
  return (
    <div className="jamat-sessions__session" data-session={targetKey}>
      {/* On the row rather than on this container, so a right-click on a nested install lands on
          the install's own row and never bubbles a second menu out of its parent's. */}
      <div
        className={`jamat-sessions__row${inFront ? " jamat-sessions__row--in-front" : ""}${
          confirming ? " jamat-sessions__row--confirming" : ""}${
          node.operationScope === "local" && chrome.dropTargetId === node.sessionId ? " jamat-sessions__row--drop-target" : ""}`}
        aria-current={inFront ? "true" : undefined}
        data-session-color={node.color ?? undefined}
        data-interactive={node.interactive}
        onClick={(event) =>
        {
          if (node.interactive && event.target instanceof Element && !event.target.closest("button"))
            ScriptRunOpens.openRow(node, chrome, "preview")
        }}
        onDoubleClick={(event) =>
        {
          if (node.interactive && event.target instanceof Element && !event.target.closest("button"))
            ScriptRunOpens.openRow(node, chrome, "permanent")
        }}
        onContextMenu={(event) =>
        {
          event.preventDefault()
          chrome.openMenu(node, { x: event.clientX, y: event.clientY })
        }}
        draggable
        onDragStart={(event) =>
        {
          SessionDrag.write(event.dataTransfer, node.target)
          event.dataTransfer.effectAllowed = node.operationScope === "local" ? "copyMove" : "copy"
          if (node.operationScope === "local") chrome.startDrag(node.sessionId)
        }}
        onDragEnd={() => chrome.endDrag()}
        onDragOver={(event) =>
        {
          if (node.operationScope !== "local" || !SessionDrag.carries(event.dataTransfer)) return
          if (!chrome.canDropOn(node.sessionId)) return
          event.preventDefault()
          event.dataTransfer.dropEffect = "move"
          if (chrome.dropTargetId !== node.sessionId) chrome.setDropTarget(node.sessionId)
        }}
        onDragLeave={(event) =>
        {
          if (chrome.dropTargetId !== node.sessionId) return
          if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return
          chrome.setDropTarget(null)
        }}
        onDrop={(event) =>
        {
          chrome.setDropTarget(null)
          if (node.operationScope !== "local" || !SessionDrag.carries(event.dataTransfer)) return
          const dropped = SessionDrag.targetOf(event.dataTransfer)
          const childId = dropped === null ? chrome.draggedSessionId() : dropped.kind === "local" ? dropped.sessionId : null
          chrome.endDrag()
          if (childId === null || !chrome.canDropChildOn(childId, node.sessionId)) return
          event.preventDefault()
          chrome.reparentSession(childId, node.sessionId)
        }}
      >
        {/* The one-shot tint that says this row's state moved. An element of its own rather than a
            class on the row, because the key is what restarts it, and it lies UNDER the text and
            over every background rule above: a session's own colour and the current-row tint are
            facts about this line that a blink is not allowed to erase. */}
        {flash > 0 && (
          <span key={flash} className="jamat-sessions__flash" aria-hidden="true" />
        )}
        <span
          className={`jamat-sessions__glyph jamat-sessions__glyph--paint-${
            node.badges.commitOpen ? "danger" : SessionNodeState.rowPaintOf(node.glyph, marked, node.badges.automationState)}`}
          data-glyph={node.glyph}
          data-paint={node.badges.commitOpen ? "danger" : SessionNodeState.rowPaintOf(node.glyph, marked, node.badges.automationState)}
          title={node.badges.commitOpen ? "Commit review required" : SessionNodeState.glyphTitleOf(node.glyph, marked)}
          aria-label={node.badges.commitOpen ? "Commit review required" : SessionNodeState.glyphTitleOf(node.glyph, marked)}
        >
          <SignalGlyph glyph={node.badges.commitOpen ? "!" : SessionNodeState.characterOf(node.glyph, marked)} />
        </span>
        <button
          type="button"
          className="jamat-sessions__title"
          // Bright only where the session wants a person: a question waiting, or a result not yet seen.
          data-attention={node.glyph === "waiting" || marked}
          disabled={!node.interactive}
          {...tooltip.anchorProps}
          onClick={() => ScriptRunOpens.openRow(node, chrome, "preview")}
          onDoubleClick={() => ScriptRunOpens.openRow(node, chrome, "permanent")}
        >
          <span className="jamat-sessions__title-inner">
            {node.titleId !== null && <span className="jamat-sessions__title-id">{node.titleId}</span>}
            {node.titleName.length > 0 && <span className="jamat-sessions__title-name">{node.titleName}</span>}
          </span>
        </button>
        {tooltip.open && (
          <SessionRowTooltip
            id={tooltip.id}
            anchor={tooltip.anchor}
            title={node.title}
            note={node.note}
            worktree={node.worktreeLine}
            landing={node.badges.landing?.title ?? null}
            account={node.badges.accountLabel}
            timedSchedule={node.timedSession?.scheduleName ?? null}
            waitingChildren={node.badges.waitingChildren?.title ?? null}
          />
        )}
        <Badges badges={node.badges} />
        <Pills glyph={node.glyph} badges={node.badges} />
        {node.glyph === "ended" && (
          <ExitPill
            outcome={node.outcome}
            exitCode={node.exitCode}
            endedReason={node.endedReason}
          />
        )}
        {node.actionsMark !== undefined && <span className={`jamat-sessions__finish jamat-sessions__actions-chip ${node.actionsMark.waiting
          ? "jamat-sessions__actions-chip--waiting" : "jamat-sessions__finish--running"}`}
          data-wt-chip-who={node.actionsMark.who ?? undefined}
          title={node.actionsMark.title} {...WorkflowMarks.propsOf(node.target.kind === "local" && node.actionsMark.taskId !== undefined
            ? () => chrome.openTask(node.target, { kind: "agent-task", taskId: node.actionsMark!.taskId! }, node.actionsMark!.taskTitle ?? node.actionsMark!.text)
            : node.target.kind === "local" && !node.actionsMark.waiting
              ? () => WorkflowPortsOf.openWorkflow(node.sessionId) : null)}>
          {node.actionsMark.text}</span>}
        {node.scriptsBadge !== null && node.actionsMark === undefined && (
          <ScriptsBadge
            parentId={node.sessionId}
            target={node.target}
            badge={node.scriptsBadge}
            interactive={node.interactive}
            chrome={chrome}
          />
        )}
        {node.launch !== null && (
          <span
            className={`jamat-sessions__launch jamat-sessions__launch--${node.launch}`}
            data-launch={node.launch}
            title={node.launchTitle ?? undefined}
          >
            {SessionsTreeGlyphs.launchTextOf(node.launch)}
          </span>
        )}
        {node.merge !== null && node.actionsMark === undefined && (
          <span
            className={`jamat-sessions__merge jamat-sessions__merge--${node.merge}`}
            data-merge={node.merge}
            title={node.mergeTitle ?? undefined}
            aria-label={node.mergeTitle ?? undefined}
          >
            {SessionsTreeGlyphs.mergeTextOf(node.merge)}
          </span>
        )}
        {node.badges.worktree !== null && node.actionsMark === undefined && <WorktreeFinishMark worktree={node.badges.worktree}
          onOpen={node.target.kind === "local" ? () => WorkflowPortsOf.openWorkflow(node.sessionId) : null} />}
        {node.badges.worktree !== null && <WorktreeCleanupMark worktree={node.badges.worktree} />}
        {node.badges.mainUpdate !== null && node.actionsMark === undefined && <MainUpdateMark update={node.badges.mainUpdate} />}
        {node.badges.landing !== null && node.badges.mainUpdate === null && node.actionsMark === undefined && <LandingMark landing={node.badges.landing}
          onOpen={null} />}
        {node.badges.ticket !== null && <TicketChip ticket={node.badges.ticket} />}
        {node.badges.waitingChildren !== null && <WaitingChildrenChip waiting={node.badges.waitingChildren} />}
        {node.badges.automationState !== null && <AutomationChip state={node.badges.automationState} note={node.note} />}
        {node.badges.worktree !== null && <WorktreeMark worktree={node.badges.worktree} />}
        {node.badges.worktree === null && node.badges.ticket?.isolation === "wc" && (
          <span className="jamat-sessions__worktree" data-ticket-copy title="Works in the project copy" aria-label="Works in the project copy">
            <span className="jamat-sessions__worktree-mark">WC</span>
          </span>
        )}
        {node.target.kind === "local" && chrome.favoriteIds.has(node.sessionId) && (
          <span className="jamat-sessions__favorite" title="Favorite session" aria-label="Favorite session">★</span>
        )}
        {node.badges.agentId !== null && (
          <AgentMark
            agentId={node.badges.agentId}
            accountLabel={node.badges.accountLabel}
            uncommitted={node.badges.commitOpen ? null : node.badges.uncommitted}
          />
        )}
        <span className="jamat-sessions__actions">
          {/* The waiting chip is hidden while the buttons show, so its children open from here, first
              in the strip and away from Finish at its end. */}
          {node.badges.waitingChildren?.children.map((child) => (
            <SessionsTreeActionButton
              key={`child:${child.sessionId}`}
              label={`⧗ ${child.label}`}
              ariaLabel={`Open child session ${child.label}`}
              title={`Open ${child.description}`}
              accent
              onClick={() => chrome.openTerminal(child.open.target, child.open.tabTitle, "preview")}
              onDoubleClick={() => chrome.openTerminal(child.open.target, child.open.tabTitle, "permanent")}
            />
          ))}
          {splitPrimary !== null && (
            <SplitPrimaryButton node={node} primary={splitPrimary} chrome={chrome} />
          )}
          {splitPrimary === null && workflowPrimary !== null && (
            <span className="jamat-sessions__workflow-primary">
              <WorkflowPrimaryButton node={node} primary={workflowPrimary} chrome={chrome} />
            </span>
          )}
          {splitPrimary === null && workflowPrimary === null && SessionsTreeActions.opensActions(node, chrome.pending) && (
            <SessionsTreeActionButton
              label={node.actionsMark?.primary === "Update main copy" && node.badges.landing?.behind != null && node.badges.landing.behind > 0
                ? `Update main copy (${node.badges.landing.behind})`
                : "Open actions"}
              title={node.actionsMark?.title}
              onClick={() => WorkflowPortsOf.openWorkflow(node.sessionId)}
            />
          )}
          {inlineActions.map((action) => (
            <ActionButton
              key={action}
              node={node}
              action={action}
              label={action === "finalize" ? node.finalizeLabel
                : action === "updateMain" && node.badges.landing?.behind != null && node.badges.landing.behind > 0
                  ? `Update main copy (${node.badges.landing.behind})`
                  : null}
              chrome={chrome}
            />
          ))}
        </span>
      </div>
      {(node.step !== null || nestedProcesses !== null || nonProcessChildren.length > 0 || finishedRuns.length > 0) && (
        <div className="jamat-sessions__children">
          {node.step !== null && <SessionStepRow step={node.step} />}
          {nestedProcesses !== null && (
            <SessionTaskRows
              processes={nestedProcesses}
              renderRun={renderRun}
              renderHistory={renderHistory}
              onOpen={(row, title) => chrome.openTask(node.target, row.task, title)}
              onOpenAgentTask={(row, title) => chrome.openTask(node.target, row.task, title)}
              onCloseAgentTask={(row) => chrome.closeAgentTask(node.target, row)}
              onOpenProcesses={() => chrome.openProcesses(node.sessionId)}
            />
          )}
          {nonProcessChildren.map((child) => <TreeRow key={child.id} node={child} chrome={chrome} />)}
          {finishedRuns.map((run) => renderHistory(run))}
        </div>
      )}
      {/* Outside the indented container: with `Nest sub-agents` cleared the rows stand at this
          row's level, after its family, and carry its number instead. */}
      {besideProcesses !== null && (
        <SessionTaskRows
          processes={besideProcesses}
          renderRun={renderRun}
          renderHistory={renderHistory}
          onOpen={(row, title) => chrome.openTask(node.target, row.task, title)}
          onOpenAgentTask={(row, title) => chrome.openTask(node.target, row.task, title)}
          onCloseAgentTask={(row) => chrome.closeAgentTask(node.target, row)}
          onOpenProcesses={() => chrome.openProcesses(node.sessionId)}
        />
      )}
    </div>
  )
}

/**
 * A finished run with no record left. Only a local row can read its saved output.
 */
function ScriptRunRow(props: {
  parentId: string
  run: ScriptRunNode
  onOpen: () => void
  interactive: boolean
}): React.JSX.Element
{
  const { run } = props
  const opens = props.interactive
  const paint = SessionNodeState.runPaintOf(run.state)
  return (
    <div className="jamat-sessions__session" data-script-run={run.runId}>
      <div
        className="jamat-sessions__row"
        data-interactive={opens}
        title={run.logDetail ?? run.summary}
        onClick={(event) =>
        {
          if (opens && event.target instanceof Element && !event.target.closest("button"))
            props.onOpen()
        }}
      >
        <span className={`jamat-sessions__glyph jamat-sessions__glyph--paint-${paint}`} data-paint={paint} aria-hidden="true">
          <SignalGlyph glyph={SessionNodeState.runCharacterOf(run.state)} />
        </span>
        <button
          type="button"
          className="jamat-sessions__title"
          disabled={!opens}
          onClick={() => props.onOpen()}
        >
          {run.summary}
        </button>
      </div>
    </div>
  )
}

/**
 * The library's one badge about a session's scripts, in its words. A badge with a terminal or a
 * saved log behind it is a button that opens it; the others are words only.
 */
function ScriptsBadge(props: {
  parentId: string
  target: TerminalTarget
  badge: ScriptsBadgeNode
  interactive: boolean
  chrome: SessionsTreeChrome
}): React.JSX.Element
{
  const { badge, chrome } = props
  const className = `jamat-sessions__script jamat-sessions__script--${badge.state}`
  const open = props.interactive ? badge.open : null
  const logRunId = props.interactive ? badge.logRunId : null
  if (logRunId !== null)
    return (
      <button
        type="button"
        className={className}
        data-script-badge={badge.state}
        title={badge.title}
        onClick={() => chrome.openTask(props.target, { kind: "script", runId: logRunId }, badge.text)}
      >
        {badge.text}
      </button>
    )
  if (open === null)
    return <span className={className} data-script-badge={badge.state} title={badge.title}>{badge.text}</span>
  return (
    <button
      type="button"
      className={className}
      data-script-badge={badge.state}
      title={badge.title}
      onClick={() => ScriptRunOpens.openBadge(props.parentId, open, chrome, "preview")}
      onDoubleClick={() => ScriptRunOpens.openBadge(props.parentId, open, chrome, "permanent")}
    >
      {badge.text}
    </button>
  )
}

/**
 * The agent mark at the right edge of an agent row, after `WT` when present, with no empty slot
 * reserved when absent. Uncommitted changes tint it with the modified color and append the file list
 * to its tooltip.
 */
function AgentMark(props: {
  agentId: NonNullable<SessionBadges["agentId"]>
  accountLabel: string | undefined
  uncommitted: SessionBadges["uncommitted"]
}): React.JSX.Element
{
  const { agentId, accountLabel, uncommitted } = props
  const baseTitle = accountLabel === undefined ? agentId : `${agentId} · ${accountLabel}`
  const title = uncommitted === null ? baseTitle : `${baseTitle}\n${UncommittedStore.titleOf(uncommitted)}`
  return (
    <span
      className={uncommitted === null ? "jamat-sessions__agent" : "jamat-sessions__agent jamat-sessions__agent--uncommitted"}
      title={title}
      aria-label={uncommitted === null ? undefined : "Uncommitted session changes"}
      data-uncommitted={uncommitted === null ? undefined : ""}
    >
      {AgentGlyph.markOf(agentId)}
    </span>
  )
}

/**
 * A bot's state of the session, outlined and text only so it reads as automation's mark rather than
 * one of the row's own filled pills. Placed left of the worktree and agent marks.
 */
function AutomationChip(props: { state: AutomationState; note: string | null }): React.JSX.Element
{
  const text = SessionsTreeGlyphs.automationTextOf(props.state)
  return (
    <span
      className={`jamat-sessions__automation jamat-sessions__automation--${props.state}`}
      data-automation={props.state}
      title={props.note ?? text}
    >
      {text}
    </span>
  )
}

/** Live child sessions started by this session, drawn beside the bot chip until the last child ends. */
function WaitingChildrenChip(props: { waiting: WaitingChildrenBadge }): React.JSX.Element
{
  return (
    <span
      className="jamat-sessions__waiting-children"
      data-waiting-children={props.waiting.numbers}
      title={props.waiting.title}
      aria-label={props.waiting.title}
    >
      {`\u29d7 ${props.waiting.numbers}`}
    </span>
  )
}

/** The work stage of a ticket session, before its bot chip (D16). */
function TicketChip(props: { ticket: { stage: SessionTicketStage; isolation: "wt" | "wc" } }): React.JSX.Element
{
  const text = SessionsTreeGlyphs.ticketStageTextOf(props.ticket.stage)
  return (
    <span className="jamat-sessions__ticket" data-ticket-stage={props.ticket.stage} title={`Ticket stage: ${text}`}>
      {text}
    </span>
  )
}

function Badges(props: { badges: SessionBadges }): React.JSX.Element
{
  const { badges } = props
  return (
    <>
      {badges.accountExhausted && <span className="jamat-sessions__pill" data-account-exhausted>Account exhausted</span>}
      {badges.accountLabel !== undefined && (
        <span className="jamat-sessions__pill" data-account-badge title={`Account: ${badges.accountLabel}`}>
          {badges.accountLabel}
        </span>
      )}
      {badges.commitOpen && (
        <span
          className="jamat-sessions__vcs is-commit-open"
          title="Commit review pending"
          aria-label="Commit review pending"
        >
          *
        </span>
      )}
    </>
  )
}

/**
 * The one place the unseen mark is NOT on the character: a lost runtime is drawn in danger at the
 * top of the ladder, so its colour cannot also say whether anybody has looked. The pill every lost
 * row already carries takes that job instead - full danger while unseen, dimmed once seen - so the
 * row still gains no mark of its own.
 */
function InterruptedPill(props: { unseen: boolean }): React.JSX.Element
{
  const title = props.unseen
    ? "The session's runtime disappeared without exiting - not seen since"
    : "The session's runtime disappeared without exiting"
  return (
    <span
      className={`jamat-sessions__pill jamat-sessions__pill--interrupted${
        props.unseen ? "" : " jamat-sessions__pill--interrupted-seen"}`}
      title={title}
      aria-label={title}
    >
      interrupted
    </span>
  )
}

/**
 * The words a row carries beside its glyph. `interrupted` is what the red mark means and the reason
 * such a row is in the daily view at all; the other two say which of the two things the row is and
 * whether the person is done with it.
 */
function Pills(props: { glyph: SessionGlyph; badges: SessionBadges }): React.JSX.Element
{
  const { glyph, badges } = props
  return (
    <>
      {glyph === "lost" && <InterruptedPill unseen={badges.attention} />}
      {badges.completed && (
        <span
          className="jamat-sessions__pill jamat-sessions__pill--completed"
          title="Marked completed by you"
          aria-label="Marked completed by you"
        >
          completed
        </span>
      )}
    </>
  )
}

/**
 * How it ended, drawn from the verdict rather than from the number.
 *
 * A session somebody finished is killed to end it, so its code is whatever the platform gives a
 * killed process - `0xC000013A` on Windows. Reading the number here is what put a red `exit
 * -1073741510` beside a `completed` pill on the same row, two statements contradicting each other
 * about one session. The code is still shown where it means something, which is a session that
 * ended by itself and failed; a finished one keeps it in the tooltip and says nothing.
 */
function ExitPill(props: {
  outcome: SessionOutcome | null
  exitCode: number | null
  endedReason: string | null
}): React.JSX.Element | null
{
  const { outcome, exitCode, endedReason } = props
  const code = exitCode === null ? "no exit code" : `exit ${exitCode}`
  if (outcome === "finished")
    return (
      <span
        className="jamat-sessions__pill jamat-sessions__exit jamat-sessions__pill--exit-clean"
        title={code}
      >
        finished
      </span>
    )
  // `interrupted` is already the row's own pill beside this one, so saying it twice adds nothing.
  else if (outcome === "interrupted" || outcome === null) return null
  else if (outcome === "failed")
    return (
      <span
        className="jamat-sessions__pill jamat-sessions__exit jamat-sessions__pill--exit"
        title={endedReason ?? undefined}
      >
        {code}
      </span>
    )
  else
    throw new Error(`Unknown session outcome: ${JSON.stringify(outcome)}`)
}

/** Drawn for every worktree session of either kind, so a row says where it runs. */
function WorktreeMark(props: { worktree: WorktreeBadge }): React.JSX.Element
{
  const { worktree } = props
  const title = SessionsTreeGlyphs.worktreeTitleOf(worktree)
  return (
    <span
      className="jamat-sessions__worktree"
      data-worktree-kind={worktree.kind}
      title={title}
      aria-label={title}
    >
      <span className="jamat-sessions__worktree-mark">WT</span>
    </span>
  )
}

/** Why a worktree is still there after its session's end, beside how its last finish ended. */
function WorktreeCleanupMark(props: { worktree: WorktreeBadge }): React.JSX.Element | null
{
  const { cleanup } = props.worktree
  if (cleanup === null) return null
  return (
    <span
      className={`jamat-sessions__cleanup jamat-sessions__cleanup--${cleanup.phase}`}
      data-cleanup={cleanup.phase}
      title={cleanup.title}
      aria-label={cleanup.title}
    >
      {SessionsTreeGlyphs.cleanupTextOf(cleanup.phase)}
    </span>
  )
}

/** A landed row: how far its main copy is behind HEAD; the title says what it lacks and what brings it in. */
function LandingMark(props: { landing: SessionLandingBadge; onOpen: (() => void) | null }): React.JSX.Element
{
  const { landing } = props
  return (
    <span className="jamat-sessions__landing" data-landing="true" title={landing.title} aria-label={landing.title} {...WorkflowMarks.propsOf(props.onOpen)}>
      {landing.text}
    </span>
  )
}

/** An UPDATE of a main copy that runs, or that waits for the person. */
function MainUpdateMark(props: { update: SessionMainUpdateBadge }): React.JSX.Element
{
  const { update } = props
  return (
    <span
      className={`jamat-sessions__finish jamat-sessions__finish--${update.waiting ? "needs" : "updating"}`}
      data-main-update={update.waiting ? "waiting" : "running"}
      title={update.title}
      aria-label={update.title}
    >
      {update.waiting ? "update waits for you" : "updating main…"}
    </span>
  )
}

/**
 * What a running SVN finish is doing, why one waits for you, or else how the last one ended. On a
 * local row a click brings the session's workflow forward.
 */
function WorktreeFinishMark(props: { worktree: WorktreeBadge; onOpen: (() => void) | null }): React.JSX.Element | null
{
  const { finish, outcome, needs } = props.worktree
  const opens = WorkflowMarks.propsOf(props.onOpen)
  if (needs !== null)
    return (
      <span
        className={`jamat-sessions__finish jamat-sessions__finish--${needs.tone === "error" ? "failed" : "needs"}`}
        data-finish-needs="true"
        title={needs.title}
        aria-label={needs.title}
        {...opens}
      >
        {needs.text}
      </span>
    )
  if (finish !== null)
    return (
      <span
        className={`jamat-sessions__finish jamat-sessions__finish--${finish.phase}`}
        data-finish={finish.phase}
        title={finish.title}
        aria-label={finish.title}
        {...opens}
      >
        {SessionsTreeGlyphs.finishTextOf(finish.phase)}
      </span>
    )
  if (outcome !== null)
    return (
      <span
        className={`jamat-sessions__finish jamat-sessions__finish--${outcome.result}`}
        data-finish-outcome={outcome.result}
        title={outcome.title}
        aria-label={outcome.title}
        {...opens}
      >
        {SessionsTreeGlyphs.outcomeTextOf(outcome.result)}
      </span>
    )
  return null
}

/** The finish mark of a local row opens the session's workflow, and never the row's own click. */
class WorkflowMarks
{
  static propsOf(onOpen: (() => void) | null): React.HTMLAttributes<HTMLSpanElement>
  {
    if (onOpen === null) return {}
    return {
      role: "button",
      tabIndex: 0,
      onClick: (event) =>
      {
        event.stopPropagation()
        onOpen()
      },
      onKeyDown: (event) =>
      {
        if (event.key !== "Enter" && event.key !== " ") return
        event.preventDefault()
        event.stopPropagation()
        onOpen()
      },
    }
  }
}

/** The name comes with the click: acting on a row shows it, and a tab is opened under a name. */
function ActionButton(props: {
  node: SessionTreeNode
  action: SessionAction
  /** The row's own wording where the action has one; null takes the action's plain name. */
  label: string | null
  chrome: SessionsTreeChrome
}): React.JSX.Element
{
  const { node, action, label, chrome } = props
  const targetKey = TerminalTargetCodec.key(node.target)
  const confirms = SessionsTreeActions.confirms(node, action)
  const armed = SessionsTreeActions.isArmed(node, action, chrome.pending)
  // Close is drawn on every completed row, so a row whose tab is already gone keeps its place in
  // the line rather than shifting the buttons beside it - and says what it is waiting for instead
  // of doing nothing when clicked.
  const nothingToClose = action === "close" && !node.badges.tabbed
  const busy = chrome.inFlight.has(SessionsTreeActions.keyOf(targetKey, action))
    || (action === "finalize" && chrome.awaitingAsk.has(targetKey))
  return (
    <SessionsTreeActionButton
      label={armed
        ? SessionsTreeActions.confirmLabelOf(node, action, label)
        : label ?? SessionNodeState.actionLabelOf(action)}
      title={nothingToClose ? "This session has no tab open" : undefined}
      armed={armed}
      // Dead while its own call is out. `reopen`, `retrySetup` and `adoptOrphan` act on the FIRST
      // click, so without this a second one fires a second call, and the library - which runs one
      // operation at a time - refuses it for an action that had already worked.
      disabled={busy || nothingToClose}
      // The marker is on both steps of a two-click action: the click that ARMS it must not be the
      // click that cancels it.
      confirm={confirms ? action : undefined}
      onClick={() => chrome.request(node, action)}
    />
  )
}

/** The primary button of the session's active split pane (Commit files, Publish verified changes), armed on first click. */
function SplitPrimaryButton(props: {
  node: SessionTreeNode
  primary: SplitPrimaryActionView
  chrome: SessionsTreeChrome
}): React.JSX.Element
{
  const { node, primary, chrome } = props
  const armed = SessionsTreeActions.isSplitArmed(node, primary, chrome.pending)
  const displayLabel = primary.label === "Update main copy" && node.badges.landing?.behind != null && node.badges.landing.behind > 0
    ? `${primary.label} (${node.badges.landing.behind})`
    : primary.label
  return (
    <SessionsTreeActionButton
      label={armed ? SessionsTreeActions.workflowConfirmLabelOf(displayLabel) : displayLabel}
      title={primary.title ?? undefined}
      armed={armed}
      disabled={primary.disabled}
      confirm={`split:${primary.key}`}
      onClick={() => chrome.requestSplitPrimary(node)}
    />
  )
}

/** The primary action of the session's active Session actions split view, armed on first click. */
function WorkflowPrimaryButton(props: {
  node: SessionTreeNode
  primary: SessionWorkflowPrimaryAction
  chrome: SessionsTreeChrome
}): React.JSX.Element
{
  const { node, primary, chrome } = props
  const targetKey = TerminalTargetCodec.key(node.target)
  const armed = SessionsTreeActions.isWorkflowArmed(node, primary, chrome.pending)
  const busy = chrome.inFlight.has(SessionsTreeActions.workflowKeyOf(targetKey, primary.actionId))
    || chrome.awaitingAsk.has(targetKey)
  const displayLabel = primary.label === "Update main copy" && node.badges.landing?.behind != null && node.badges.landing.behind > 0
    ? `${primary.label} (${node.badges.landing.behind})`
    : primary.label
  return (
    <SessionsTreeActionButton
      label={armed ? SessionsTreeActions.workflowConfirmLabelOf(displayLabel) : displayLabel}
      title={primary.title ?? undefined}
      armed={armed}
      disabled={busy}
      confirm={`workflow:${primary.actionId}`}
      onClick={() => chrome.requestWorkflow(node)}
    />
  )
}

function Orphans(props: {
  orphans: readonly OrphanInfo[]
  open: boolean
  onToggle: () => void
  onAdopt: (runtimeSessionId: string) => void
}): React.JSX.Element
{
  return (
    <div>
      <button
        className="jamat-sessions__foot-button"
        type="button"
        aria-expanded={props.open}
        onClick={props.onToggle}
      >
        {`Orphans (${props.orphans.length})`}
      </button>
      {props.open && props.orphans.map((orphan) => (
        <div className="jamat-sessions__orphan" key={orphan.runtimeSessionId}>
          <span className="jamat-sessions__orphan-id">{orphan.runtimeSessionId}</span>
          <button
            className="jamat-sessions__foot-button"
            type="button"
            onClick={() => props.onAdopt(orphan.runtimeSessionId)}
          >
            Adopt
          </button>
        </div>
      ))}
    </div>
  )
}

class SessionsTreeChoices
{
  private static readonly sectionCollapsePrefixConst = "section:"

  static sectionCollapseIdOf(group: SessionGroup): string
  {
    return `${SessionsTreeChoices.sectionCollapsePrefixConst}${group}`
  }

  static sectionGroupOf(nodeId: string): SessionGroup | null
  {
    if (!nodeId.startsWith(SessionsTreeChoices.sectionCollapsePrefixConst)) return null
    const group = nodeId.slice(SessionsTreeChoices.sectionCollapsePrefixConst.length)
    return SessionsGroupsState.isId(group) ? group : null
  }

  static collapsedSectionsOf(collapsed: ReadonlySet<string>): SessionGroup[]
  {
    return [...collapsed].flatMap((nodeId) =>
    {
      const group = SessionsTreeChoices.sectionGroupOf(nodeId)
      return group === null ? [] : [group]
    })
  }

  static toggled(collapsed: ReadonlySet<string>, nodeId: string): ReadonlySet<string>
  {
    const next = new Set(collapsed)
    if (!next.delete(nodeId))
      next.add(nodeId)
    return next
  }

  /** The same set back when none of those groups was folded, so a tick that reveals nothing redraws nothing. */
  static revealed(collapsed: ReadonlySet<string>, open: ReadonlySet<string>): ReadonlySet<string>
  {
    const folded = [...open].filter((nodeId) => collapsed.has(nodeId))
    if (folded.length === 0) return collapsed
    const next = new Set(collapsed)
    for (const nodeId of folded) next.delete(nodeId)
    return next
  }

  /** The open menu with the script runs its session's row has now, or null when that row is gone. */
  static currentMenu(menu: TreeMenuState, trees: SessionsTrees): TreeMenuState | null
  {
    if (menu.kind === "session" || menu.kind === "remote-session")
    {
      const node = SessionsTreeChoices.sessionNodeOf(trees, TerminalTargetCodec.key(menu.node.target))
      if (node === null) return null
      return menu
    }
    else if (menu.kind === "group" || menu.kind === "remote-computer") return menu
    else throw new Error(`Unknown tree menu: ${JSON.stringify(menu)}`)
  }

  static sessionNodeOf(trees: SessionsTrees, targetKey: string): SessionTreeNode | null
  {
    const find = (nodes: readonly TreeNode[]): SessionTreeNode | null =>
    {
      for (const node of nodes)
      {
        if (node.kind === "session" && TerminalTargetCodec.key(node.target) === targetKey) return node
        const found = find(node.children)
        if (found !== null) return found
      }
      return null
    }
    for (const tree of SessionsTreeChoices.revealTreesOf(trees))
    {
      const found = find(tree.nodes)
      if (found !== null) return found
    }
    return null
  }

  /**
   * Every tree on screen, each with the groups standing above it. Which trees exist is the view's
   * choice, and the remote sections hang two group rows deeper than the local ones.
   */
  /** Every local tree currently expanded on screen, polled through local task readers. */
  static drawnLocalTreesOf(trees: SessionsTrees, collapsed: ReadonlySet<string>): TreeResult[]
  {
    const assigned = trees.assigned
      .filter((group) => !collapsed.has(SessionsTreeChoices.sectionCollapseIdOf(group.key)))
      .map((group) => group.tree)
    if (collapsed.has(SessionsTreeChoices.sectionCollapseIdOf("none"))) return assigned
    if (trees.view === "together") return [...assigned, trees.both]
    else if (trees.view === "states") return [...assigned, ...trees.groups.map((group) => group.tree)]
    else
      throw new Error(`Unknown sessions view: ${JSON.stringify(trees)}`)
  }

  /** Every local tree on screen, polled through local task readers. */
  static localTreesOf(trees: SessionsTrees): TreeResult[]
  {
    const assigned = trees.assigned.map((group) => group.tree)
    if (trees.view === "together") return [...assigned, trees.both]
    else if (trees.view === "states") return [...assigned, ...trees.groups.map((group) => group.tree)]
    else
      throw new Error(`Unknown sessions view: ${JSON.stringify(trees)}`)
  }

  static allTreesOf(trees: SessionsTrees): TreeResult[]
  {
    const sections = trees.assigned.map((group) => group.remote)
    if (trees.view === "together") sections.push(trees.remote)
    else if (trees.view === "states") sections.push(...trees.groups.map((group) => group.remote))
    else throw new Error(`Unknown sessions view: ${JSON.stringify(trees)}`)
    return [...SessionsTreeChoices.localTreesOf(trees), ...sections.flatMap((section) => section === null ? []
      : [...section.outbound, ...section.inbound].flatMap((computer) => computer.endpoints.map((endpoint) => endpoint.tree)))]
  }

  static revealTreesOf(trees: SessionsTrees): QuestionRevealTree[]
  {
    const found: QuestionRevealTree[] = []
    const local = (tree: TreeResult, above: readonly string[]): void => { found.push({ above, nodes: tree.nodes }) }
    const remote = (sections: RemoteSessionsSections | null, above: readonly string[]): void =>
    {
      if (sections === null) return
      for (const computer of [...sections.outbound, ...sections.inbound])
        for (const endpoint of computer.endpoints)
          found.push({ above: [...above, computer.id, endpoint.id], nodes: endpoint.tree.nodes })
    }
    for (const group of trees.assigned)
    {
      const above = [SessionsTreeChoices.sectionCollapseIdOf(group.key)]
      local(group.tree, above)
      remote(group.remote, above)
    }
    const defaultAbove = [SessionsTreeChoices.sectionCollapseIdOf("none")]
    if (trees.view === "together")
    {
      local(trees.both, defaultAbove)
      remote(trees.remote, [])
    }
    else if (trees.view === "states")
      for (const group of trees.groups)
      {
        local(group.tree, defaultAbove)
        remote(group.remote, defaultAbove)
      }
    else
      throw new Error(`Unknown sessions view: ${JSON.stringify(trees)}`)
    return found
  }
}

class SessionsTreeActions
{
  /**
   * A running Finish, a worktree Finish and Remove require a second click; ended Finish without a
   * worktree opens its decision dialog.
   */
  private static readonly confirmedConst: readonly SessionAction[] =
    ["finalize", "remove", "erase"]

  static confirms(node: SessionTreeNode, action: SessionAction): boolean
  {
    return SessionsTreeActions.confirmedConst.includes(action)
      && (action !== "finalize" || node.live || node.badges.worktree !== null)
  }

  static closesSession(action: SessionAction): boolean
  {
    switch (action)
    {
      case "finalize":
      case "remove":
      case "erase":
      case "close": return true
      case "reopen":
      case "retrySetup":
      case "updateMain": return false
      default: throw new Error(`Unknown session action: ${JSON.stringify(action satisfies never)}`)
    }
  }

  static childrenConfirmVerbOf(action: SessionAction): string
  {
    switch (action)
    {
      case "finalize": return "Finish"
      case "remove": return "Remove"
      case "erase": return "Purge"
      case "close": return "Close"
      case "reopen":
      case "retrySetup":
      case "updateMain": throw new Error(`Non-closing action cannot ask children confirmation: ${action}`)
      default: throw new Error(`Unknown session action: ${JSON.stringify(action satisfies never)}`)
    }
  }

  static isArmed(
    node: SessionTreeNode,
    action: SessionAction,
    pending: PendingConfirm | null,
  ): boolean
  {
    return pending?.kind === "session"
      && SessionsTreeActions.confirms(node, action)
      && pending.targetKey === TerminalTargetCodec.key(node.target)
      && pending.action === action
      && pending.live === node.live
      && pending.endedAt === node.endedAt
  }

  static isWorkflowArmed(
    node: SessionTreeNode,
    primary: SessionWorkflowPrimaryAction,
    pending: PendingConfirm | null,
  ): boolean
  {
    return pending?.kind === "workflow"
      && pending.targetKey === TerminalTargetCodec.key(node.target)
      && pending.workflowId === primary.workflowId
      && pending.actionId === primary.actionId
      && pending.label === primary.label
  }

  static isSplitArmed(
    node: SessionTreeNode,
    primary: SplitPrimaryActionView,
    pending: PendingConfirm | null,
  ): boolean
  {
    return pending?.kind === "split"
      && !primary.disabled
      && pending.targetKey === TerminalTargetCodec.key(node.target)
      && pending.key === primary.key
      && pending.label === primary.label
  }

  /** One operation, named the same way wherever it is tracked: in flight, and on its error line. */
  static keyOf(targetKey: string, action: SessionAction): string
  {
    return `${targetKey}:${action}`
  }

  static workflowKeyOf(targetKey: string, actionId: SessionWorkflowActionId): string
  {
    return `${targetKey}:workflow:${actionId}`
  }

  private static isDestructiveArmed(targetKey: string, pending: PendingConfirm | null): boolean
  {
    return pending?.kind === "session" && pending.targetKey === targetKey
      && (pending.action === "remove" || pending.action === "erase")
  }

  static splitPrimaryOf(
    node: SessionTreeNode,
    pending: PendingConfirm | null,
  ): SplitPrimaryActionView | null
  {
    if (SessionsTreeActions.isDestructiveArmed(TerminalTargetCodec.key(node.target), pending)) return null
    return node.splitPrimary
  }

  static workflowPrimaryOf(
    node: SessionTreeNode,
    pending: PendingConfirm | null,
  ): SessionWorkflowPrimaryAction | null
  {
    if (SessionsTreeActions.isDestructiveArmed(TerminalTargetCodec.key(node.target), pending)) return null
    return node.workflowPrimary
  }

  static inlineOf(
    node: SessionTreeNode,
    pending: PendingConfirm | null,
  ): readonly SessionAction[]
  {
    const targetKey = TerminalTargetCodec.key(node.target)
    if (SessionsTreeActions.isDestructiveArmed(targetKey, pending) && pending?.kind === "session") return [pending.action]
    // An open Session actions section or active primary split button owns the row's action.
    if (node.splitPrimary !== null || node.workflowPrimary !== null) return []
    if (node.actionsMark !== undefined && node.target.kind === "local" && node.opensWorkflow) return []
    return node.actions.filter((action) =>
    {
      if (action === "finalize" || action === "close" || action === "updateMain") return true
      else if (action === "remove")
        return !node.live && !node.actions.includes("finalize")
          && (node.innerRun || node.outcome === "finished" || node.badges.completed)
      else if (action === "reopen" || action === "retrySetup" || action === "erase") return false
      else
        throw new Error(`Unknown session action: ${JSON.stringify(action)}`)
    })
  }

  /** Only a step that waits for the person offers the press; a running Finish says so and opens from its mark (Finish 072). */
  static opensActions(node: SessionTreeNode, pending: PendingConfirm | null): boolean
  {
    if (SessionsTreeActions.isDestructiveArmed(TerminalTargetCodec.key(node.target), pending)) return false
    return node.actionsMark?.waiting === true && node.target.kind === "local"
  }

  static workflowConfirmLabelOf(label: string): string
  {
    return `${label.replace(/…$/, "")}?`
  }

  /** Ending an SVN worktree session keeps a changed worktree and cleans an empty one (WS-RMV-15). */
  static confirmLabelOf(node: SessionTreeNode, action: SessionAction, label: string | null): string
  {
    if (action === "remove" && node.badges.worktree?.kind === "svn")
      return node.badges.worktree.changed === true ? "End session (worktree kept)?" : "End & clean worktree?"
    if (action === "erase") return node.live ? "Finish and purge?" : node.badges.worktree?.kind === "svn" ? "Purge with worktree?" : "Purge?"
    return `${(label ?? SessionNodeState.actionLabelOf(action)).replace(/…$/, "")}?`
  }
}

class ScriptRunOpens
{
  /**
   * A session whose own launch waits on a run has nothing on its own terminal yet, so the row opens
   * the run's, in the mode the row's own terminal would have taken.
   */
  static openRow(node: SessionTreeNode, chrome: SessionsTreeChrome, intent: SessionOpenIntent): void
  {
    const parent = chrome.scriptParentOf(node.target)
    if (parent !== null && !parent.waiting)
    {
      chrome.openTask({ ...node.target, sessionId: parent.sessionId }, { kind: "script", runId: node.sessionId }, node.title)
      return
    }
    const opened = node.waitingOn ?? { target: node.target, tabTitle: node.tabTitle }
    chrome.openTerminal(opened.target, opened.tabTitle, intent)
  }

  static openBadge(parentId: string, open: ScriptRunOpen, chrome: SessionsTreeChrome, intent: SessionOpenIntent): void
  {
    if (chrome.scriptParentOf(open.target)?.waiting !== true)
      chrome.openTask({ ...open.target, sessionId: parentId }, { kind: "script", runId: open.target.sessionId }, open.tabTitle)
    else
      chrome.openTerminal(open.target, open.tabTitle, intent)
  }

}

class SessionsTreeOperation
{
  /**
   * The commands and the hash of a `setup-not-acknowledged`, or null for every other answer. It is
   * read off the result rather than off a code alone, because the payload IS the reason that code
   * exists: without the commands there is nothing to show and without the hash nothing to answer.
   */
  static setupAskOf(
    answer: IpcResult<SessionsOpResult>,
  ): SessionSetupAgreement | null
  {
    if (!answer.ok || answer.value.ok) return null
    if (answer.value.code !== "setup-not-acknowledged") return null
    return answer.value.setup ?? null
  }

  /** The row presses Prepare at once only where the library offers it; otherwise it asks what is left. */
  static preparesOf(worktree: NonNullable<SessionInfo["worktree"]>): boolean
  {
    return worktree.choices.includes("commit") || worktree.choices.includes("merge")
  }

  /** Both shapes, local and remote, are `IpcFailure`'s to read; this only names the operation. */
  static failureOf(
    answer: IpcResult<SessionsOpResult | RemoteControlResponse>,
    label: string,
  ): string | null
  {
    return IpcFailure.of(answer, label)
  }
}

class RemoteSessionMenu
{
  static items(
    node: SessionTreeNode,
    chrome: SessionsTreeChrome,
    commands: CommandRegistry,
    facts: TabSessionFacts | null,
  ): readonly ContextMenuEntry[]
  {
    const items: ContextMenuEntry[] = [{
      key: "open",
      label: "Open",
      onSelect: () => chrome.openTerminal(node.target, node.tabTitle, "permanent"),
    }]
    // The one catalog command a remote row runs, and it runs the SAME one a local row does: what is
    // copied is composed from the snapshot this computer already holds, so the endpoint is the whole
    // of the difference. Its title is read off the catalog rather than repeated here.
    const endpointId = TerminalTargetCodec.endpointOf(node.target)
    if (endpointId === null)
      throw new Error(`A remote row was drawn for a local session: ${node.sessionId}`)
    if (facts) items.push(...SessionsTreeMenuItems.forNode(commands, node.sessionId, facts, [], () => {}, endpointId))
    items.push({ key: "session-actions", label: "Session actions", disabled: !chrome.supportsActions(node.target), onSelect: () => chrome.openActions(node) })
    items.push({ key: "disconnect", label: "Disconnect",
      onSelect: () => chrome.disconnect(endpointId, [node.sessionId]) })
    items.push({
      key: "copy-reference",
      label: AppCommands.byId("session.copyReference").title,
      onSelect: () => commands.execute("session.copyReference", {
        sessionId: node.sessionId,
        remoteEndpointId: endpointId,
      }),
    })
    for (const action of node.actions)
      items.push({
        key: action,
        label: action === "finalize"
          ? node.finalizeLabel ?? SessionNodeState.actionLabelOf(action)
          : SessionNodeState.actionLabelOf(action),
        onSelect: () => chrome.request(node, action),
      })
    if (!node.filedWithParent)
      items.push({ kind: "separator", key: "tree-groups" }, chrome.groupItem(SessionsTreeModel.groupKeyOf(node), node.group))
    return items
  }
}

/**
 * The two things a connected computer's row offers. Neither acts on a session, which is why this is
 * a menu of its own rather than items filtered out of the session one.
 */
class RemoteComputerMenu
{
  static items(
    menu: Extract<TreeMenuState, { kind: "remote-computer" }>,
    chrome: SessionsTreeChrome,
  ): readonly { key: string; label: string; onSelect: () => void }[]
  {
    return [
      {
        key: "new-session",
        label: "New session…",
        // The target is already known here, so the card has no computer to ask about. Writing the
        // intent is the whole of it: what the launcher then does with it is the launcher's.
        onSelect: () => chrome.launch({
          purpose: "remote",
          remote: { remoteEndpointId: menu.remoteEndpointId, displayName: menu.displayName },
        }),
      },
      {
        key: "disconnect",
        label: "Disconnect",
        onSelect: () => chrome.disconnect(menu.remoteEndpointId),
      },
      {
        key: "connect-session",
        label: "Connect session…",
        onSelect: () => chrome.launch({ purpose: "remote" }),
      },
      {
        key: "remote-settings",
        // Where everything this row does NOT say is read: a computer that is offline has no row in
        // the tree at all, and the settings card is where its last success, its next retry, its
        // version and a manual retry live.
        label: "Open Remote connections settings",
        onSelect: () => chrome.openSettings("remoteControlConnections"),
      },
    ]
  }
}

class SessionsTreeGlyphs
{
  static worktreeTitleOf(worktree: WorktreeBadge): string
  {
    if (worktree.kind === "git") return `Git worktree ${worktree.path}, branch ${worktree.branch}`
    else if (worktree.kind === "svn")
      return `SVN worktree ${worktree.path}, a checkout of ${worktree.branch}`
    else
      throw new Error(`Unknown worktree kind: ${JSON.stringify(worktree.kind satisfies never)}`)
  }

  static finishTextOf(phase: SvnFinishPhase): string
  {
    if (phase === "updating") return "updating…"
    else if (phase === "reviewing") return "reviewing…"
    else if (phase === "main-updating") return "updating main…"
    else if (phase === "removing") return "removing…"
    else
      throw new Error(`Unknown finish phase: ${JSON.stringify(phase satisfies never)}`)
  }

  static outcomeTextOf(result: SvnFinishResult): string
  {
    if (result === "committed") return "committed"
    else if (result === "partial") return "partly committed"
    else if (result === "not-committed") return "not committed"
    else if (result === "out-of-date") return "out of date"
    else if (result === "updated") return "updated"
    else if (result === "conflict") return "update conflict"
    else if (result === "nothing") return "nothing to commit"
    else if (result === "failed") return "finish failed"
    else if (result === "interrupted") return "finish interrupted"
    else
      throw new Error(`Unknown finish result: ${JSON.stringify(result satisfies never)}`)
  }

  /** Short on purpose; the title carries the reason and what to do about it. */
  static cleanupTextOf(phase: SessionWorktreeCleanupPhase): string
  {
    if (phase === "kept") return "kept"
    else if (phase === "pending") return "waiting to remove"
    else
      throw new Error(`Unknown cleanup phase: ${JSON.stringify(phase satisfies never)}`)
  }

  /** One word, the same shape the scripts badge beside it uses. */
  static mergeTextOf(merge: SessionMergeBadge): string
  {
    if (merge === "merging") return "merging…"
    else if (merge === "conflict") return "conflict"
    else if (merge === "merge-failed") return "merge failed"
    else
      throw new Error(`Unknown session merge badge: ${JSON.stringify(merge)}`)
  }

  /**
   * Two words rather than one, because the row already says `starting` and this is what corrects it:
   * nothing is starting while the Host is still refusing the launch. Why it is refused is in the
   * title, which carries the Host's own sentence.
   */
  static automationTextOf(state: AutomationState): string
  {
    if (state === "working") return "auto"
    else if (state === "waiting") return "wait"
    else if (state === "blocked") return "block"
    else if (state === "completed") return "done"
    else
      throw new Error(`Unknown automation state: ${JSON.stringify(state satisfies never)}`)
  }

  static ticketStageTextOf(stage: SessionTicketStage): string
  {
    if (stage === "implement") return "implement"
    else if (stage === "plan") return "plan"
    else if (stage === "plan-coop") return "plan coop"
    else
      throw new Error(`Unknown ticket stage: ${JSON.stringify(stage satisfies never)}`)
  }

  static launchTextOf(launch: SessionLaunchBadge): string
  {
    if (launch === "waiting") return "waiting for the host"
    else
      throw new Error(`Unknown session launch badge: ${JSON.stringify(launch)}`)
  }
}

/** The setup a retry or a workflow press asks to agree, asked in the session's own Session actions. */
class SessionsTreeAsks
{
  static setup(sessionId: string, key: string, setup: SessionSetupAgreement, run: () => void): void
  {
    sessionAsks.post(sessionId, { key, label: "Setup agreement", sentence: "This project asks to run its own setup before the session starts:",
      commands: setup.commands, confirm: { label: "Run these commands", run } })
    WorkflowPortsOf.openWorkflow(sessionId)
  }
}
