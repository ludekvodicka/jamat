import { SessionWorkspaceKeys, type SessionFilePorts } from "../../../shared/sessionWorkspace"
import { SessionPromptInsert } from "../../../../lib-orchestrator/sessionManager/sessionPromptInsert"
import { SharedSessionViews } from "./sharedSessionViews"
import type { SessionOpen } from "../../../shared/sessionViewItems"
import { UiSettingsStore } from "../../uiSettings/uiSettingsStore"
import type { TerminalTarget } from "../../../shared/terminalTarget"
import { useSnapshotStore } from "../../views/sessionsTree/useSessionsSnapshot"
import type { IDockviewPanelProps } from "dockview"
import { useSyncExternalStore, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"

import type { FileChangesVcsId } from "../../../../lib-orchestrator/fileChangesManager/fileChangesManagerApi.types"
import type {
  FileViewerDocument,
  FileViewerDocumentSource,
  FileViewerLocation,
} from "../../../../lib-orchestrator/fileViewer/fileViewerApi.types"
import type {
  SessionColorName,
  SessionInfo,
  SessionOutcome,
  SessionsSnapshot,
  SessionWorktreeInfo,
} from "../../../../lib-orchestrator/sessionManager/sessionManagerApi.types"
import type {
  RemoteConnectionsSnapshot,
} from "../../../../lib-orchestrator/remoteControl/remoteConnectionsApi.types"
import { ErrorText } from "../../../shared/errorText"
import { VersioningCommitPaths } from "../../../shared/versioningCommit"
import { TabControlTask, type TabControlTaskRef } from "../../../shared/tabControl"
import {
  type TerminalPanelReading,
  TerminalTargetCodec,
} from "../../../shared/terminalTarget"
import { FileToolsSidebar } from "../../fileViewer/fileToolsSidebar"
import { CommitPane } from "../../versioning/commitPane"
import { TaskPane } from "../../taskView/taskPane"
import { AgentTaskPane } from "../../agentTasks/agentTaskPane"
import { SessionActionsPane } from "../../sessionActions/sessionActionsPane"
import { SessionWorkspaceProviders } from "./sessionWorkspaceProviders"
import { SessionDrag } from "../../sessions/sessionDrag"
import { SessionOperations } from "../../shell/sessionOperations"
import { type CommitOpenStore, useSessionCommitOpen } from "../../versioning/commitOpenStore"
import { UncommittedStore, useSessionUncommitted } from "../../versioning/uncommittedStore"
import type { SessionUncommittedEntry } from "../../../../lib-orchestrator/sessionUncommitted/sessionUncommitted.types"
import { FileViewerPane } from "../../fileViewer/fileViewerPane"
import { useHasDirtyEdits, useUnsavedEditsRegistry } from "../../fileViewer/unsavedEditsRegistry"
import type { AgentSettingsStore } from "../../contextCompaction/agentSettingsStore"
import { ContextCompactionPanel } from "../../contextCompaction/contextCompactionPanel"
import { AppControl } from "../../ipc/appControl"
import { BlockedWakeBanner } from "./blockedWake/blockedWakeBanner"
import { LimitRecoveryPanel } from "./limitRecovery/limitRecoveryPanel"
import { LimitRecoveryText } from "./limitRecovery/limitRecoveryText"
import type { LimitRecoveryAction } from "../../../../lib-orchestrator/limitRecovery/limitRecoveryApi.types"
import type { SessionCompact } from "../../contextCompaction/sessionCompact"
import type { ContextCompactionController } from "../../contextCompaction/contextCompactionController"
import type { FileViewerBaselineHint } from "../../fileViewer/fileViewerPanel.types"
import { PanelFileToolsRegistry } from "../../fileViewer/panelFileToolsRegistry"
import { FileViewerScrollTop } from "../../fileViewer/fileViewerScrollRestore"
import type { PanelHistoryDirection, PanelHistoryRegistry } from "../../shell/panelHistoryRegistry"
import { useFileChanges } from "../../fileViewer/useFileChanges"
import { useWorkingTreeChanges } from "../../fileViewer/useWorkingTreeChanges"
import type { SnapshotStore } from "../../ipc/snapshotStore"
import type { SessionModelStore } from "../../sessionModel/sessionModelStore"
import type { PanelFocusRegistry, PanelFocusTarget } from "../../shell/panelFocusRegistry"
import type { SplitPrimaryAction, SplitPrimaryActionRegistry } from "../../shell/splitPrimaryActionRegistry"
import type { PanelOpenOutcome } from "../../shell/appShell.types"
import type { SessionRefreshRegistry } from "../../shell/sessionRefreshRegistry"
import type { TerminalDraftRegistry } from "../../shell/terminalDraftRegistry"
import { TerminalInputRegistry, type PromptInsertMode, type PromptInsertResult } from "../../shell/terminalInputRegistry"
import type { SessionsMarksStore } from "../../sessions/sessionsMarksStore"
import type { SessionFavoritesStore } from "../../sessions/sessionFavoritesStore"
import { useSessionMarked } from "../../sessions/useSessionMarked"
import { type SessionGlyph, SessionNodeState } from "../../views/sessionsTree/sessionNodeState"
import type { TabBadge, TabDecorations, TabSignal } from "../../widgets/tabs/tabDecorations"
import { useTabDecorationsPublisher } from "../../widgets/tabs/tabDecorationsContext"
import { SidebarDock } from "../../widgets/sidebar/sidebarDock"
import { ContextMenu } from "../../widgets/contextMenu"
import { PanelSidebarLayout, usePanelSidebar } from "../../widgets/tabs/panelSidebar"
import {
  type PanelSplitItem,
  type PanelSplitReading,
  PanelSplitLayout,
  PanelSplitParams,
  PanelSplitStrip,
  usePanelSplit,
} from "../../widgets/tabs/panelSplit"
import "./terminalPanel.css"
import { SessionToolbar } from "./toolbar/sessionToolbar"
import { useSessionToolbar } from "./toolbar/useSessionToolbar"
import type { CommandRegistry } from "../../commands/commandRegistry"
import type { TabSessionFacts } from "../../widgets/tabs/tabContextMenu"
import { type TerminalAgentActions, TerminalContextMenu, TerminalMenuItems } from "./menu/terminalContextMenu"
import { TerminalSelectionPrompts } from "./menu/terminalSelectionPrompts"
import { TerminalSlashCommand } from "./menu/terminalSlashCommand"
import { FileViewerPrompts } from "../../fileViewer/fileViewerPrompts"
import { AgentSettings } from "../../../shared/agentSettings"
import { TerminalClipboard } from "./input/terminalClipboard"
import { TerminalNotesPanel } from "./notes/terminalNotesPanel"
import { useTerminalNotes } from "./notes/useTerminalNotes"
import { ProjectTodosPanel } from "../../projectTodos/projectTodosPanel"
import { ProcessesPane, ProcessesPorts } from "../../processes/processesPane"
import { PromptDraftPane } from "./draft/promptDraftPane"
import { TerminalPostMortem } from "./view/terminalPostMortem"
import { TerminalTransports } from "./attach/terminalTransport"
import { useTerminalHostInstance, useTerminalSessionInfo } from "./attach/useTerminalSessionInfo"
import { type TerminalSplitPinsStore, useTerminalSplitPins } from "./split/useTerminalSplitPins"
import { TerminalSplitMarks } from "./split/terminalSplitMarks"
import {
  type TerminalMenuContext,
  type TerminalSurfaceState,
  useTerminalAttachment,
} from "./attach/useTerminalAttachment"

/**
 * What a lost screen offers: another attach to a session that is still running, a fresh start for one
 * that is not, or nothing at all where neither would work.
 */
type TerminalRecovery = "reconnect" | "restart" | null

export type TerminalPanelProps = IDockviewPanelProps & {
  /** How the shell tells this panel that it started the session again. */
  refresh: SessionRefreshRegistry
  /** Where this panel offers its session's terminal to synthetic terminal commands. */
  inputs: TerminalInputRegistry
  /** And where it reports the keys, so a synthetic command never lands in a half-written prompt. */
  drafts: TerminalDraftRegistry
  /** And where it offers the caret, for the clicks dockview reports no activation for. */
  panelFocus: PanelFocusRegistry
  /** Reports the active split pane's primary button (Commit files, Publish verified changes) to the sessions tree. */
  splitPrimaryActions?: SplitPrimaryActionRegistry
  /** Read for the tab's mark alone. What is on the screen still comes from the attach. */
  sessions: SnapshotStore<SessionsSnapshot>
  openTerminal?: (target: TerminalTarget, title: string) => Promise<string | null>
  remoteSessions: SnapshotStore<RemoteConnectionsSnapshot>
  sessionModel: SessionModelStore
  settings: AgentSettingsStore
  compact: SessionCompact
  compaction: Pick<ContextCompactionController, "inspect">
  /** What this window has seen. A tab draws the same mark a tree row does, off the same answer. */
  marks: SessionsMarksStore
  commitOpen: CommitOpenStore
  /** The grey `*` of a local session; a remote tab draws none. */
  uncommitted: UncommittedStore
  fileTools: PanelFileToolsRegistry
  history: PanelHistoryRegistry
  /** Where the session's pinned split items outlive the tab. */
  splitPins: TerminalSplitPinsStore
  openFile: (
    source: FileViewerDocumentSource,
    documentKey: string,
    baselineHint?: FileViewerBaselineHint,
    location?: FileViewerLocation,
    target?: TerminalTarget,
  ) => Promise<PanelOpenOutcome>
  /** A directory tab at a path the main process proved, opened from the terminal's menu. */
  openDirectoryAt: (sessionId: string, path: string, directoryKey: string, target?: TerminalTarget) => void
  /** What the session toolbar's menus run, the same registry the tab menu runs. */
  commands: CommandRegistry
  /** Favorite session marks for the toolbar star toggle. */
  favorites?: SessionFavoritesStore
  /** What the session admits, read the way the tab menu reads it. */
  sessionFacts: (sessionId: string, remoteEndpointId?: string) => TabSessionFacts | null
}

/**
 * A session, on screen at last.
 *
 * The SCREEN draws what the attach sends and asks nothing else: the panel holds no standing opinion
 * about whether a session is alive, and nothing below the tab is decided by the sessions document.
 * The TAB is the one exception, and it is not the screen: its first mark is the session's own work
 * state, read from the same document the tree reads, because a tab that stays blank while a row two
 * inches away turns green is one session drawn two ways.
 *
 * What has moved is that a dead panel is no longer a FINAL state. A session a restart interrupted
 * can be started again from here, on a click, and the only thing the panel learns from that is the
 * answer to its own next attach - which is where every other thing it knows comes from too.
 *
 * The panel is never remounted by hiding, revealing, dragging or splitting a tab; the lifecycle
 * probe panel beside this one is the proof, and it is what lets an attach live as long as the tab.
 */
export function TerminalPanel(props: TerminalPanelProps): React.JSX.Element
{
  const holder = useRef<HTMLDivElement | null>(null)
  const reading = TerminalPanelState.readingOf(props.params as Record<string, unknown>)
  const target = reading.target
  const targetKey = TerminalTargetCodec.key(target)
  const sessionId = target.sessionId
  /*
    * Local or remote, decided once. What the panel asks of it is not what the attachment asks -
    * there is no attach here - but it is the same fact, and it used to be re-decided at six sites
    * in this file beside the eleven in the hook.
    */
  const transport = useMemo(() => TerminalTransports.of(target), [targetKey])
  const localTools = transport.localTools
  const workspace = useMemo(() => SessionWorkspaceProviders.forTarget(target, props.remoteSessions), [targetKey, props.remoteSessions])
  useEffect(() => workspace.start(), [workspace])
  const contentRevision = useSyncExternalStore(useCallback((listener) => workspace.subscribe(listener), [workspace]),
    useCallback(() => workspace.contentRevision(), [workspace]))
  const openTerminalRef = useRef(props.openTerminal)
  openTerminalRef.current = props.openTerminal
  const hasOpenTerminal = props.openTerminal !== undefined
  const taskPorts = useMemo(() =>
  {
    if (!workspace.tasks) return null
    return { ...workspace.tasks, ...(hasOpenTerminal ? { openTerminal: (runId: string) => openTerminalRef.current!({ ...target, sessionId: runId }, "Script output") } : {}) }
  }, [workspace, contentRevision, hasOpenTerminal, targetKey])
  // A peer's Open in terminal starts the terminal on the peer; this window then attaches to it as to any of its sessions.
  const agentTaskPorts = useMemo(() =>
  {
    const ports = workspace.agentTasks
    if (ports === null || target.kind === "local" || !hasOpenTerminal) return ports
    return { ...ports, showTerminal: (sessionId: string, title: string) => { void openTerminalRef.current!({ ...target, sessionId }, title) } }
  }, [workspace, contentRevision, hasOpenTerminal, targetKey])
  const [attachEpoch, setAttachEpoch] = useState(0)
  const [restartNote, setRestartNote] = useState<string | null>(null)
  const [menu, setMenu] = useState<TerminalMenuContext | null>(null)
  /**
   * What the terminal menu refused, said where the person who clicked is looking. It reached
   * `console.error` alone before, and the sentence it carries has an instruction in it: a detection
   * has a time to live, so the answer to "nothing opened" is usually "right-click it again".
   * A paste that put nothing in the prompt says why here too.
   */
  const [menuNote, setMenuNote] = useState<string | null>(null)
  /** Raised by a split tab's Reload and read by the file pane in front. */
  const [splitReload, setSplitReload] = useState(0)
  const restarting = useRef(false)
  const info = useTerminalSessionInfo(props.sessions, props.remoteSessions, target)
  const readAgent = useCallback(() => info?.agent?.agentId ?? null, [info])
  const openMenu = useCallback((context: TerminalMenuContext | null) =>
  {
    // A new right click is a new question, so the last refusal stops being the answer to it.
    setMenuNote(null)
    setMenu(context)
  }, [])
  // Local only, like the registry beside it: what reads this types into a local session's prompt,
  // and a remote screen's keys are that machine's business.
  const { drafts } = props
  const onTyped = useCallback(
    (data: string) => { if (localTools) drafts.typed(sessionId, data) },
    [drafts, localTools, sessionId],
  )
  // The same signal for the split's task pane, which follows a running sub-agent only while on screen.
  const [panelVisible, setPanelVisible] = useState(props.api.isVisible)
  const resync = useCallback(() => setAttachEpoch((epoch) => epoch + 1), [])
  const { state, focus, sendCommand, setActive, setVisible } = useTerminalAttachment(
    target,
    holder,
    attachEpoch,
    readAgent,
    openMenu,
    onTyped,
    setMenuNote,
    workspace.paths?.detect,
    resync,
  )
  const publish = useTabDecorationsPublisher(props.api.id)
  const glyph = info === null
    ? null
    : SessionNodeState.glyphOf(info.life, info.kind, info.activity, info.activityDetail, info.compacting, info.shellsRunning, info.script?.scriptId)
  const outcome = info?.outcome ?? null
  const endedAt = info?.endedAt ?? null
  const color = info?.color ?? null
  const marked = useSessionMarked(props.marks, targetKey)
  const sessionCommit = useSessionCommitOpen(props.commitOpen, sessionId, localTools)
  const commitOpen = sessionCommit.open
  const uncommitted = useSessionUncommitted(props.uncommitted, localTools ? sessionId : null)
  // Two strings rather than the object: a new snapshot is a new object, and the tab would publish
  // again on every tick for a worktree that did not move.
  const worktreeKind = info?.worktree?.kind ?? null
  const worktreePath = info?.worktree?.worktreePath ?? null
  const worktreeCleanup = info?.worktree?.cleanup?.summary ?? null
  const sidebar = usePanelSidebar(props, "workingTree")
  // The workflow of an action that runs or waits stays; the snapshot says which.
  const workflowOpen = info?.actions?.sections.some((section) => section.open) ?? info?.workflow?.open === true
  const closable = useCallback((item: PanelSplitItem): string | null =>
    PanelSplitParams.closeRefusalOf(item, (id) => id === sessionId && workflowOpen), [sessionId, workflowOpen])
  const split = usePanelSplit(props, closable)
  const unsavedEdits = useUnsavedEditsRegistry()
  const panelId = props.api.id
  const pendingReviews = sessionCommit.reviews
  const hiddenReviews = pendingReviews.filter((review) =>
    !split.state.items.some((item) => TerminalSplitMarks.shows(review, item, sessionId)))
  const reviewItemOf = useCallback((review: (typeof pendingReviews)[number]): PanelSplitItem => review.workflow
    ? PanelSplitParams.workflowItemOf(sessionId, target) : {
      kind: "commit" as const, key: SessionWorkspaceKeys.of(target, review.draftId), target, reviewId: review.draftId,
      vcs: review.vcs, scopeRoot: review.scopeRoot, paths: review.paths, title: `Commit ${review.vcs.toUpperCase()}`,
    }, [sessionId, target])
  // A session whose `!` says a review waits shows that review when somebody switches to it: its item
  // in the split comes forward, or opens when the split no longer holds it (a restored layout). Read
  // through a ref, because the activation listener below is subscribed once per terminal. A Finish review
  // has no draft until its pane mounts, so a split without that pane in front reads it from the workflow.
  const finishReviewId = TerminalPanelState.finishReviewOf(info)
  const pendingFront = useRef<() => void>(() => {})
  pendingFront.current = () =>
  {
    const review = pendingReviews.find((candidate) => candidate.sessionId === sessionId)
    const dirtyActive = split.state.active !== null && unsavedEdits?.hasDirty({ panelId, documentKey: split.state.active }) === true
    if (review === undefined)
    {
      if (finishReviewId !== null) setMenuNote(split.open(PanelSplitParams.workflowItemOf(sessionId, target.kind === "remote" ? target : undefined), !dirtyActive))
      return
    }
    const shown = split.state.items.find((item) => TerminalSplitMarks.shows(review, item, sessionId))
    if (shown === undefined) setMenuNote(split.open(reviewItemOf(review), !dirtyActive))
    else if (split.state.active !== shown.key && !dirtyActive) split.activate(shown.key)
  }
  const [sharedOverflow, setSharedOverflow] = useState<readonly SessionOpen[]>([])
  const shared = useRef<SharedSessionViews | null>(null)
  const sharedSplit = useRef(split)
  sharedSplit.current = split
  useEffect(() =>
  {
    const ports = workspace.items
    if (!ports) return
    const reader = new SharedSessionViews(target, ports, localStorage,
      (item) =>
      {
        const activeKey = sharedSplit.current.state.active
        const dirtyActive = activeKey !== null && unsavedEdits?.hasDirty({ panelId, documentKey: activeKey }) === true
        const activate = dirtyActive
          ? false
          : item.kind === "commit" ? false : UiSettingsStore.current().activateSessionOnDocument === true
        return sharedSplit.current.open(item, activate)
      }, setSharedOverflow,
      (detail) => setMenuNote(detail))
    shared.current = reader
    return reader.start()
  }, [workspace, targetKey, contentRevision, panelId, unsavedEdits])

  useTerminalSplitPins(sessionId, localTools, split, props.splitPins)
  const actionsShown = split.state.items.some((item) => item.kind === "workflow")
  const actionSessions = workspace.sessions ?? props.sessions
  // A local panel reads its own session through `info`; it listens to every session only while a
  // workflow item shows them. Listening always re-rendered every open panel on each change of any session.
  const actionState = useSnapshotStore(actionSessions, Boolean(workspace.sessions) || actionsShown)
  useEffect(() =>
  {
    if (!workspace.sessions || !actionsShown) return
    const stop = workspace.sessions.start()
    return stop
  }, [workspace, actionsShown])
  const actionInfo = workspace.sessions ? actionState.snapshot?.sessions.find((session) => session.sessionId === sessionId) ?? null : info
  const splitRef = useRef(split)
  const commitPanes = useRef<HTMLDivElement>(null)
  const splitPane = useRef<HTMLElement | null>(null)
  // React detaches a ref before it removes the element, so the caret is still inside the pane that
  // is going. Its successor takes the caret, and Escape closes the split's items one after another.
  const splitPaneHadFocus = useRef(false)
  const detachSplitPane = useCallback((): void =>
  {
    splitPaneHadFocus.current = splitPane.current?.contains(document.activeElement) === true
    splitPane.current = null
  }, [])
  const attachFilePane = useCallback((element: HTMLElement | null) =>
  {
    if (element === null) return detachSplitPane()
    splitPane.current = element
    if (props.api.isActive) element.focus()
  }, [detachSplitPane, props.api])
  const visibleCommitPane = useCallback(
    () => commitPanes.current?.querySelector<HTMLElement>(".commit-pane-slot:not([hidden]) .commit-pane") ?? null,
    [],
  )
  // Switching to a session is going back to work in it: a commit waiting for its message takes the
  // caret, and a file open beside the terminal does not, because it is read rather than typed into.
  const focusPanel = useCallback((target: PanelFocusTarget = "primary") =>
  {
    let pane: HTMLElement | null
    switch (target)
    {
      case "primary": pane = visibleCommitPane() ?? splitPane.current?.querySelector<HTMLElement>(".session-actions__review:not([hidden])") ?? null; break
      case "content": pane = splitPane.current ?? visibleCommitPane(); break
      default: throw new Error(`Unknown panel focus target: ${String(target satisfies never)}`)
    }
    if (pane) pane.focus()
    else focus()
  }, [focus, visibleCommitPane])
  const focusSplitPane = useCallback(() => focusPanel("content"), [focusPanel])
  useLayoutEffect(() => { splitRef.current = split }, [split])
  // The file in front gives its offset to a move away from it, so returning to it lands there.
  const splitReading = useCallback((): PanelSplitReading | undefined =>
  {
    const current = splitRef.current
    const active = current.state.items.find((item) => item.key === current.state.active)
    return active?.kind === "file"
      ? { key: active.key, scrollTop: FileViewerScrollTop.inViewer(splitPane.current) }
      : undefined
  }, [])
  const stepSplit = useCallback((direction: PanelHistoryDirection): void =>
  {
    const run = (): void =>
    {
      const current = splitRef.current
      const reading = splitReading()
      if (direction === "back") setMenuNote(current.back(reading))
      else if (direction === "forward") setMenuNote(current.forward(reading))
      else throw new Error(`Unknown history direction: ${String(direction satisfies never)}`)
    }
    const activeKey = splitRef.current.state.active
    if (activeKey === null || unsavedEdits === null || !unsavedEdits.hasDirty({ panelId, documentKey: activeKey }))
    {
      run()
      return
    }
    void unsavedEdits.settle({ panelId, documentKey: activeKey }).then((ok) => { if (ok) run() })
  }, [panelId, splitReading, unsavedEdits])
  useEffect(() => props.history.register(props.api.id, stepSplit), [props.api.id, props.history, stepSplit])
  // Runs after the new pane's ref is attached and the commit slots' `hidden` is written.
  useLayoutEffect(() =>
  {
    if (!splitPaneHadFocus.current) return
    splitPaneHadFocus.current = false
    // A commit closing in a session no longer in front (the attention queue has just returned the
    // person to their own tab) must not take the caret away from the tab in front.
    if (props.api.isActive) focusSplitPane()
  }, [focusSplitPane, split.state.active])
  const toolsTab = PanelFileToolsRegistry.terminalTab(sidebar.state.activeView)
  // An ended session can still read as `live` until its attach goes, and nothing typed reaches it.
  const writable = state.status === "live" && !state.ended
  const agentId = info?.agent?.agentId ?? null
  const pasteText = useCallback((text: string, preserveWhitespace = false): boolean =>
  {
    const bytes = TerminalClipboard.pasteOf(preserveWhitespace ? text : text.trim())
    if (bytes === null || !writable || !sendCommand(bytes)) return false
    // Reported like typed keys: the pasted note is standing in the prompt and must hold off a compact.
    onTyped(bytes)
    setTimeout(focus, 0)
    return true
  }, [focus, onTyped, sendCommand, writable])
  // Read when the Enter goes out, not when it was scheduled: a status move inside the delay re-makes it.
  const pressEnter = useRef((): void => {})
  useLayoutEffect(() =>
  {
    pressEnter.current = () => { if (sendCommand(TerminalInputRegistry.enterConst)) onTyped(TerminalInputRegistry.enterConst) }
  }, [onTyped, sendCommand])
  const insertPrompt = useCallback((text: string, mode: PromptInsertMode): PromptInsertResult =>
  {
    const refusal = info ? SessionPromptInsert.refusal(info) : "not-live"
    if (refusal !== null) return { ok: false, reason: refusal }
    if (!pasteText(text, true)) return { ok: false, reason: "not-writable" }
    if (!props.api.isActive) props.api.setActive()
    // A menu closed by the same click hands the caret back to the viewer after pasteText's focus.
    setTimeout(() => requestAnimationFrame(focus), 0)
    switch (mode)
    {
      case "insert": break
      case "submit": setTimeout(() => pressEnter.current(), TerminalInputRegistry.enterDelayMillisecondsConst); break
      default: throw new Error(`Unknown prompt insert mode: ${String(mode satisfies never)}`)
    }
    return { ok: true }
  }, [focus, info, pasteText, props.api])
  const { settings } = props
  const agentActions = useMemo<TerminalAgentActions>(() =>
  {
    const submit = (prompt: string): void =>
    {
      const inserted = insertPrompt(prompt, "submit")
      if (!inserted.ok) setMenuNote(FileViewerPrompts.refusal(sessionId, inserted.reason))
    }
    return {
      ask: (request, selection) =>
      {
        const value = settings.current().value
        const language = value === null ? undefined : AgentSettings.agentLanguageOf(value)
        submit(TerminalSelectionPrompts.promptOf(request, selection, language))
      },
      run: (command) => submit(TerminalSlashCommand.promptOf(command)),
    }
  }, [insertPrompt, sessionId, settings])
  // A session row dropped from the sessions tree pastes what its "Copy unique session id" copies.
  const onSessionDragOver = useCallback((event: React.DragEvent): void =>
  {
    if (!SessionDrag.carries(event.dataTransfer)) return
    event.preventDefault()
    event.dataTransfer.dropEffect = writable ? "copy" : "none"
  }, [writable])
  const onSessionDrop = useCallback((event: React.DragEvent): void =>
  {
    if (!SessionDrag.carries(event.dataTransfer)) return
    event.preventDefault()
    const dropped = SessionDrag.targetOf(event.dataTransfer)
    if (dropped === null || !writable) return
    void SessionOperations.sessionReferenceText(dropped.sessionId, TerminalTargetCodec.endpointOf(dropped), "Pasting the session id")
      .then((reference) =>
      {
        if (reference.kind === "refused") setMenuNote(reference.detail)
        else if (reference.kind === "text") setMenuNote(pasteText(reference.text) ? null : "The session id was not pasted: the terminal does not accept input.")
        else throw new Error(`Unknown session reference answer: ${JSON.stringify(reference)}`)
      })
      .catch((error: unknown) => setMenuNote(ErrorText.of(error)))
  }, [pasteText, writable])
  const notes = useTerminalNotes({
    sessionId, ports: workspace.notes,
    enabled: workspace.notes !== null && sidebar.state.visible && toolsTab === "notes",
    paste: pasteText,
    // The prompt was erased through the main process, which this window's draft count never saw.
    onTaken: () => { if (localTools) drafts.cleared(sessionId) },
  })
  const activeItem = split.state.items.find((item) => item.key === split.state.active) ?? null
  const activeItemKey = activeItem?.key ?? null
  const activeFileKey = activeItem?.kind === "file" ? activeItem.key : undefined
  const activeFileDirty = useHasDirtyEdits({ panelId, documentKey: activeFileKey }) && activeFileKey !== undefined
  const heldFilePane = useRef<{ itemKey: string | null; revision: number; files: SessionFilePorts | null }>({
    itemKey: null,
    revision: contentRevision,
    files: workspace.files,
  })
  if (!activeFileDirty || heldFilePane.current.itemKey !== (activeFileKey ?? null))
    heldFilePane.current = { itemKey: activeFileKey ?? null, revision: contentRevision, files: workspace.files }
  const filePaneRevision = activeFileDirty ? heldFilePane.current.revision : contentRevision
  const filePanePorts = activeFileDirty ? heldFilePane.current.files : workspace.files
  const splitPrimaryByItem = useRef(new Map<string, SplitPrimaryAction>())
  const activeItemKeyRef = useRef(activeItemKey)
  activeItemKeyRef.current = activeItemKey
  const splitPrimaryActions = props.splitPrimaryActions
  const reportSplitPrimary = useCallback((itemKey: string, action: SplitPrimaryAction | null): void =>
  {
    if (action === null) splitPrimaryByItem.current.delete(itemKey)
    else splitPrimaryByItem.current.set(itemKey, action)
    if (itemKey === activeItemKeyRef.current)
      splitPrimaryActions?.set(targetKey, action)
  }, [splitPrimaryActions, targetKey])
  useEffect(() =>
  {
    splitPrimaryActions?.set(targetKey, activeItemKey === null ? null : splitPrimaryByItem.current.get(activeItemKey) ?? null)
  }, [splitPrimaryActions, targetKey, activeItemKey])
  useEffect(() => () => { splitPrimaryActions?.delete(targetKey) }, [splitPrimaryActions, targetKey])
  const [splitDiffItemKey, setSplitDiffItemKey] = useState<string | null>(null)
  const handleSplitDiffModeChange = useCallback((active: boolean) =>
  {
    setSplitDiffItemKey(active ? activeItemKey : null)
  }, [activeItemKey])
  const activeItemDiff = activeItem?.kind === "file"
    && (activeItem.baselineHint !== undefined || splitDiffItemKey === activeItem.key)
  const requiredWorkingTreeSource = panelVisible && workspace.changes !== null && activeItem?.kind === "file"
    ? activeItem.baselineHint?.workingTreeSource
    : undefined
  // One read for all readers. Only enable Changelog polling when the sidebar shows it, post-mortem
  // is on screen, or the active split file actually needs diff/baseline history (never for plain
  // `.md`/`.mdext`/task/todo split items). A hidden tab reads nothing.
  const changes = useFileChanges(
    sessionId,
    workspace.changes,
    panelVisible && workspace.changes !== null && (
      (sidebar.state.visible && toolsTab === "fileChanges")
      || TerminalPanelState.showsPostMortem(state)
      || activeItemDiff
    ),
  )
  const workingTree = useWorkingTreeChanges(
    sessionId,
    workspace.changes?.workingTree ?? null,
    panelVisible && workspace.changes !== null && sidebar.state.visible && toolsTab === "workingTree",
    requiredWorkingTreeSource,
  )

  const openSplitItem = useCallback((item: PanelSplitItem, reading?: PanelSplitReading): string | null =>
  {
    const activeKey = splitRef.current.state.active
    // Same-key metadata updates (zoom, wrap, diff baseline) never leave the active document.
    if (activeKey !== null && item.key !== activeKey
      && unsavedEdits !== null && unsavedEdits.hasDirty({ panelId, documentKey: activeKey }))
    {
      void unsavedEdits.settle({ panelId, documentKey: activeKey }).then((ok) =>
      {
        if (!ok) return
        const refusal = splitRef.current.open(item, true, reading)
        if (refusal !== null) setMenuNote(refusal)
      })
      return null
    }
    return splitRef.current.open(item, true, reading)
  }, [panelId, unsavedEdits])
  const rememberSplitReading = useCallback((reading: PanelSplitReading): void =>
    splitRef.current.rememberReading(reading), [])
  const openInSplit = useCallback((
    document: FileViewerDocument,
    baselineHint?: FileViewerBaselineHint,
    location?: FileViewerLocation,
  ): string | null =>
  {
    const refusal = openSplitItem({ kind: "file", key: document.documentKey, title: document.name, source: document.source,
      ...(target.kind === "remote" ? { target } : {}), baselineHint, location }, splitReading())
    if (refusal === null && workspace.share)
    {
      const openId = crypto.randomUUID()
      try
      {
        SharedSessionViews.remember(target, openId)
        void workspace.share({ openId, item: { kind: "file", documentId: document.documentId } }).then((answer) => { if (!answer.ok) setMenuNote(answer.error) })
      }
      catch (error) { setMenuNote(String(error)) }
    }
    return refusal
  }, [openSplitItem, splitReading, targetKey, workspace])

  const openSharedWorkflow = useCallback(() =>
  {
    const refusal = splitRef.current.open(PanelSplitParams.workflowItemOf(sessionId, target))
    setMenuNote(refusal)
    if (refusal || !workspace.share) return
    const openId = crypto.randomUUID()
    try
    {
      SharedSessionViews.remember(target, openId)
      void workspace.share({ openId, item: { kind: "workflow" } }).then((answer) => { if (!answer.ok) setMenuNote(answer.error) })
    }
    catch (error) { setMenuNote(String(error)) }
  }, [sessionId, targetKey, workspace])

  const todosPorts = workspace.todos
  const openTodosInSplit = useCallback(() =>
  {
    setMenuNote(splitRef.current.open(PanelSplitParams.todosItemOf(sessionId)))
  }, [sessionId])
  const processesPorts = useMemo(() => localTools ? ProcessesPorts.local() : null, [localTools])
  const draftKey = PanelSplitParams.draftItemOf(sessionId).key
  const draftShown = split.state.items.some((item) => item.key === draftKey)
  // The button closes the draft only when it is in front; held behind another item, it comes forward.
  const toggleDraft = useCallback((): void =>
  {
    if (splitRef.current.state.active === draftKey) setMenuNote(splitRef.current.close(draftKey))
    else setMenuNote(openSplitItem(PanelSplitParams.draftItemOf(sessionId), splitReading()))
  }, [draftKey, openSplitItem, sessionId, splitReading])
  const sendDraft = useCallback((prompt: string): string | null =>
  {
    const inserted = insertPrompt(prompt, "insert")
    return inserted.ok ? null : FileViewerPrompts.refusal(sessionId, inserted.reason)
  }, [insertPrompt, sessionId])
  const openTaskInSplit = useCallback((task: TabControlTaskRef, title: string): void =>
  {
    const trimmed = title.length <= 200 ? title : `${title.slice(0, 199)}…`
    setMenuNote(openSplitItem({
      kind: "task",
      key: TabControlTask.keyOf(sessionId, task),
      title: trimmed,
      sessionId,
      task,
    }, splitReading()))
  }, [openSplitItem, sessionId, splitReading])

  const workflowPorts = useMemo(() => ({ ...workspace.actions(setMenuNote, (document) => openInSplit(document)),
    tasks: taskPorts ?? undefined }), [workspace, openInSplit, taskPorts])

  // A tab behind the one in front has no pane to reload; bringing it forward reads it from disk.
  const reloadSplitItem = useCallback((key: string): void =>
  {
    if (key === splitRef.current.state.active) setSplitReload((value) => value + 1)
    else splitRef.current.activate(key)
  }, [])
  const copySplitPath = useCallback((key: string): void =>
  {
    const item = splitRef.current.state.items.find((candidate) => candidate.key === key)
    if (item?.kind !== "file") return
    void window.appClient.clipboard.writeText(item.source.path).then((answer) =>
      setMenuNote(answer.ok ? null : `Copy path failed: ${answer.error}`))
  }, [])
  const copySplitId = useCallback((key: string): void =>
  {
    const item = splitRef.current.state.items.find((candidate) => candidate.key === key)
    if (item?.kind !== "task") return
    void window.appClient.clipboard.writeText(TabControlTask.idOf(item.task)).then((answer) =>
      setMenuNote(answer.ok ? null : `Copy id failed: ${answer.error}`))
  }, [])

  // A commit pane stays mounted while hidden, so no ref detach records the caret it held.
  const closeCommitItem = useCallback((key: string): void =>
  {
    const current = splitRef.current
    if (key === current.state.active && commitPanes.current?.contains(document.activeElement) === true)
      splitPaneHadFocus.current = true
    current.close(key)
  }, [])

  const openCommitItem = useCallback((vcs: FileChangesVcsId, scopeRoot = "."): void =>
  {
    void workspace.openCommit(vcs, scopeRoot).then(setMenuNote).catch((error) => setMenuNote(ErrorText.of(error)))
  }, [workspace])

  const detach = useCallback(async (key: string): Promise<void> =>
  {
    const capture = splitRef.current.capture(key)
    if (capture === null || capture.item.kind !== "file") return
    if (workspace.files === null) { setMenuNote("Opening this source file in another tab is unavailable."); return }
    let detached: PanelOpenOutcome
    try
    {
      detached = await props.openFile(
        capture.item.source,
        capture.item.key,
        capture.item.baselineHint,
        capture.item.location,
        target,
      )
    }
    catch (error)
    {
      setMenuNote(ErrorText.of(error))
      return
    }
    if (detached.kind === "failed")
      setMenuNote(detached.detail)
    else if (detached.kind === "opened" || detached.kind === "focusedExisting")
    {
      setMenuNote(splitRef.current.closeCaptured(capture)
        ? null
        : "The split changed while the full tab was opening, so its item was kept.")
    }
    else
      throw new Error(`Unknown panel open outcome: ${JSON.stringify(detached)}`)
  }, [props.openFile, workspace, targetKey])

  // The chain restarts sessions with no tab as well; a panel that IS open says so, and is told to
  // attach again once its own session came back. What that produced is still its own attach's answer.
  const { refresh } = props
  useEffect(
    () => refresh.registerRefresh(targetKey, () => setAttachEpoch((epoch) => epoch + 1)),
    [refresh, targetKey],
  )

  // The panel that HOLDS the attach is the one that offers the way into it, so a command can reach
  // this session without knowing an attach id or owning one. What it registers refuses
  // by itself while the surface is not live, and the unregister retires this entry alone.
  const { inputs } = props
  useEffect(() =>
  {
    switch (target.kind)
    {
      case "local": return inputs.registerPrompt(sessionId, insertPrompt)
      case "remote": return
      default: throw new Error(`Unknown terminal target: ${String(target satisfies never)}`)
    }
  }, [inputs, target.kind, sessionId, insertPrompt])
  useEffect(() =>
  {
    return inputs.register(targetKey, {
      writable: () => state.status === "live",
      write: sendCommand,
      focus,
    })
  }, [focus, inputs, targetKey, sendCommand, state.status])

  // The same way in, for the caret alone, and for every terminal rather than the local ones: a
  // remote screen is typed into too. What reads it is a tab or a tree row that was clicked while
  // this panel was ALREADY in front - dockview reports no activation for that, and the click has
  // just taken the focus for the element under it.
  const { panelFocus } = props
  useEffect(
    () => panelFocus.register(props.api.id, focusPanel),
    [focusPanel, panelFocus, props.api.id],
  )

  /**
   * Start the session again, into this same tab. The panel id is derived from the session id, so
   * nothing about the layout moves; what the reopen produced is learnt from the fresh attach the
   * bumped epoch mints, and a refusal is a sentence under the button rather than a state of its own.
   */
  const restart = useCallback(async (): Promise<void> =>
  {
    if (restarting.current) return
    restarting.current = true
    let refusal: string | null
    // The latch is released whatever happened. Only a returned refusal used to release it, so a
    // rejected invoke - a handler that is not there, a frame torn down mid-call - left the ref true
    // and every later click a no-op, on a button that still looked live and said nothing.
    try
    {
      refusal = await transport.reopen()
    }
    catch (error)
    {
      setRestartNote(ErrorText.of(error))
      return
    }
    finally
    {
      restarting.current = false
    }
    if (refusal !== null)
    {
      setRestartNote(refusal)
      return
    }
    setRestartNote(null)
    setAttachEpoch((epoch) => epoch + 1)
  }, [transport])

  /**
   * The session never stopped, so nothing is started: the transport prepares its channel and the
   * screen is asked for again. A remote one dials and selects the session first, which is what
   * Disconnect and Connect session did by hand. The bumped epoch builds a fresh terminal.
   */
  const reconnect = useCallback(async (): Promise<void> =>
  {
    if (restarting.current) return
    restarting.current = true
    let refusal: string | null
    try
    {
      refusal = await transport.reconnect()
    }
    catch (error)
    {
      setRestartNote(ErrorText.of(error))
      return
    }
    finally
    {
      restarting.current = false
    }
    if (refusal !== null)
    {
      setRestartNote(refusal)
      return
    }
    setRestartNote(null)
    setAttachEpoch((epoch) => epoch + 1)
  }, [transport])

  /*
   * A remote screen that stays on `connecting` is offered Reconnect after a short wait. A normal
   * connect ends well inside it, so the button does not flash on every open.
   */
  const [connectStalled, setConnectStalled] = useState(false)
  const remoteTarget = target.kind === "remote"
  useEffect(() =>
  {
    setConnectStalled(false)
    if (!remoteTarget || state.ended || state.status !== "connecting") return
    const timer = setTimeout(() => setConnectStalled(true), TerminalPanelState.reconnectOfferMillisecondsConst)
    return () => clearTimeout(timer)
  }, [remoteTarget, state.ended, state.status, attachEpoch])

  useEffect(
    () => publish(TerminalPanelState.decorationsOf(state, glyph, color, marked, commitOpen, uncommitted,
      worktreeKind === null || worktreePath === null ? null : { kind: worktreeKind, worktreePath, cleanup: worktreeCleanup })),
    [publish, state, glyph, color, marked, commitOpen, uncommitted, worktreeKind, worktreePath, worktreeCleanup],
  )

  useEffect(() =>
  {
    if (!localTools && !workspace.files && !taskPorts) return
    return props.fileTools.register(props.api.id, {
      toggle: sidebar.toggle,
      open: sidebar.open,
    })
  }, [localTools, workspace.files, taskPorts, props.api.id, props.fileTools, sidebar.open, sidebar.toggle])

  // Activating a tab is what puts the caret back where someone is about to type. `terminal.focus()`
  // is what reaches the hidden textarea xterm actually listens on. A tab that OPENS active never
  // fires that event - it was already active before this subscribed - so the state is read once as
  // well: a session created from the launcher is one somebody is about to type into.
  useEffect(() =>
  {
    if (props.api.isActive)
    {
      setActive(true)
      focusPanel()
    }
    const disposable = props.api.onDidActiveChange((event) =>
    {
      setActive(event.isActive)
      if (event.isActive)
      {
        pendingFront.current()
        focusPanel()
      }
    })
    return () =>
    {
      setActive(false)
      disposable.dispose()
    }
    // attachEpoch is in here because the bump disposes one terminal and builds another. Nothing else
    // in the list moves with it, and the tab was already active, so no activation event fires: the
    // panel was left holding a live terminal that owned no focus and typing went nowhere.
  }, [props.api, focusPanel, setActive, attachEpoch])

  /*
   * VISIBILITY, which is not activity: a split shows two panels and only one of them is active, and
   * a terminal nobody is looking at is the one that may hold its output instead of parsing it. Read
   * once as well as subscribed, for the same reason as the pair above - a panel that opens hidden,
   * which is what restoring a saved layout does to every tab but one, fires no change.
   *
   * The target key is in the list although nothing moves it on a mounted panel: the attach effect
   * inside `useTerminalAttachment` is keyed on it and starts each run believing it is visible, so a
   * run of that effect without a run of this one would leave a hidden panel parsing again.
   *
   * **The panel's own flag, not its group's.** dockview can leave one panel reading `isVisible`
   * while its group is hidden - close a tab in a group that a maximize put away, and the successor
   * is opened without the group's state being consulted. Reading `api.group.api.isVisible` as well
   * would catch that, and would also make a terminal in a floating or popped-out group depend on
   * what dockview says about a group that is on screen in another window. Holding output is always
   * safe and a frozen terminal never is, so the narrower signal wins and the cost of the corner
   * case is one panel parsing off screen until its next visibility event.
   */
  useEffect(() =>
  {
    setVisible(props.api.isVisible)
    setPanelVisible(props.api.isVisible)
    const disposable = props.api.onDidVisibilityChange((event) =>
    {
      setVisible(event.isVisible)
      setPanelVisible(event.isVisible)
    })
    return () => disposable.dispose()
  }, [props.api, setVisible, attachEpoch, targetKey])

  const life = info?.life ?? null
  const runtime = info?.runtime ?? null
  const previousLife = useRef(life)
  // The runtime the record named when the current attach was minted, not the one it named last
  // render: a reconnect lost after the record had already moved on must still attach again.
  // Declared first: the commit after a bump must not judge the new attach by the old runtime.
  const attachedRuntime = useRef(runtime)
  useEffect(() => { attachedRuntime.current = runtime }, [attachEpoch])
  useEffect(() =>
  {
    const awaited = TerminalPanelState.awaitsRuntime(state, previousLife.current) && life === "live"
    const relaunched = TerminalPanelState.relaunched(state, attachedRuntime.current, runtime)
    previousLife.current = life
    // A working screen is attached to whatever the record names now.
    if (state.status === "live" && !state.ended) attachedRuntime.current = runtime
    if (awaited || relaunched) setAttachEpoch((epoch) => epoch + 1)
  }, [life, runtime, state])

  /*
   * An attach refused because the Host was not reachable, which a client started before the Host
   * published its descriptor meets, over a session that runs on (UA1-J13-6). The panel attaches again
   * by itself once the snapshot names a running Host, and against the same Host a few times more,
   * spaced out, before the Reconnect it draws is the person's.
   */
  const hostInstance = useTerminalHostInstance(props.sessions, props.remoteSessions, target)
  const hostRetries = useRef<{ host: string | null; count: number }>({ host: null, count: 0 })
  useEffect(() =>
  {
    if (state.status === "live") hostRetries.current = { host: hostInstance, count: 0 }
    if (!TerminalPanelState.awaitsHost(state) || hostInstance === null) return
    if (hostRetries.current.host !== hostInstance) hostRetries.current = { host: hostInstance, count: 0 }
    const retries = hostRetries.current
    if (retries.count >= TerminalPanelState.hostRetriesConst) return
    const timer = setTimeout(() =>
    {
      retries.count += 1
      setAttachEpoch((epoch) => epoch + 1)
    }, retries.count * TerminalPanelState.hostRetryMillisecondsConst)
    return () => clearTimeout(timer)
  }, [state, hostInstance])

  // Checkout and setup run before the agent and the terminal stays empty meanwhile, so every open of
  // the tab shows them in Session actions, whoever opened it (tree, snap-in, CLI). Once per setup:
  // a re-render must not take the split's front away from the item the person chose since. A Finish
  // that waits for its review does the same, once per review, also over Session actions left behind.
  const setupWorkflowId = TerminalPanelState.setupWorkflowOf(info)
  const ownWorkflowId = setupWorkflowId ?? finishReviewId
  const ownWorkflowShown = useRef<string | null>(null)
  useEffect(() =>
  {
    if (ownWorkflowId === null || ownWorkflowShown.current === ownWorkflowId) return
    ownWorkflowShown.current = ownWorkflowId
    if (setupWorkflowId !== null && actionsShown) return
    const activeKey = split.state.active
    const dirtyActive = activeKey !== null && unsavedEdits?.hasDirty({ panelId, documentKey: activeKey }) === true
    const refusal = split.open(PanelSplitParams.workflowItemOf(sessionId, target.kind === "remote" ? target : undefined), !dirtyActive)
    if (refusal !== null) setMenuNote(refusal)
  }, [ownWorkflowId, setupWorkflowId, actionsShown, split, unsavedEdits, panelId, sessionId, target])

  const actOnLimit = useCallback(async (action: LimitRecoveryAction): Promise<string | null> =>
  {
    const answer = await AppControl.value("sessions.limitRecovery", { sessionId, action })
    return answer.ok ? null : answer.error
  }, [sessionId])
  const copyDraftAndSendWake = useCallback(async (id: string): Promise<string | null> =>
  {
    const read = await AppControl.value("sessions.notifyAction", { sessionId, id, action: "read-draft" })
    if (!read.ok) return read.error
    const draft = read.value.draft ?? null
    if (draft !== null && draft.length > 0)
    {
      const copied = await window.appClient.clipboard.writeText(draft)
      if (!copied.ok) return `Copy draft failed: ${copied.error}`
    }
    const sent = await AppControl.value("sessions.notifyAction", {
      sessionId,
      id,
      action: "send-now",
      ...(draft !== null && draft.length > 0 ? { clearDraft: draft } : {}),
    })
    if (!sent.ok) return sent.error
    if (sent.value.outcome === "deferred") return "Wake could not be delivered yet; composer is busy or changed."
    return null
  }, [sessionId])
  const sendWakeNow = useCallback(async (id: string): Promise<string | null> =>
  {
    const sent = await AppControl.value("sessions.notifyAction", { sessionId, id, action: "send-now" })
    if (!sent.ok) return sent.error
    if (sent.value.outcome === "deferred") return "Wake could not be delivered yet; composer is not empty."
    return null
  }, [sessionId])
  const dismissWake = useCallback(async (id: string): Promise<string | null> =>
  {
    const dismissed = await AppControl.value("sessions.notifyAction", { sessionId, id, action: "dismiss" })
    return dismissed.ok ? null : dismissed.error
  }, [sessionId])
  const commands = props.commands
  // The waiting session is cancelled first: at its reset it would continue by itself, beside the new
  // Claude session and in the same files.
  const continueInClaude = useCallback(async (): Promise<string | null> =>
  {
    const refused = await actOnLimit("cancel")
    if (refused !== null) return refused
    commands.execute("session.newReferenceInClaude", { sessionId })
    return null
  }, [actOnLimit, commands, sessionId])
  const handsToClaude = target.kind === "local" && agentId !== null && agentId !== "claude"
    && info?.admits.includes("newBeside") === true
  const toolbar = useSessionToolbar({
    target,
    params: props.params as Record<string, unknown>,
    info,
    commands: props.commands,
    favorites: props.favorites,
    sessionFacts: props.sessionFacts,
    split: {
      items: split.state.items,
      open: (item) => openSplitItem(item, splitReading()),
      close: (key) => split.close(key),
    },
    openFile: (source, documentKey) => void props.openFile(source, documentKey),
    actions: { shown: actionsShown, open: openSharedWorkflow },
    draft: localTools && agentId !== null ? { shown: draftShown, toggle: toggleDraft } : null,
    reviews: hiddenReviews.map((review) =>
    {
      const checkedCount = review.paths?.filter((path) => VersioningCommitPaths.checked(path)).length
      return {
        key: review.draftId,
        label: `Open ${review.vcs.toUpperCase()} review: ${review.scopeRoot}${checkedCount === undefined ? "" : ` (${checkedCount} selected ${checkedCount === 1 ? "path" : "paths"})`}`,
        title: JSON.stringify(review.paths ?? [review.scopeRoot]),
        open: () => setMenuNote(split.open(reviewItemOf(review), true)),
      }
    }),
    sidebar: localTools || workspace.files !== null || taskPorts !== null
      ? { visible: sidebar.state.visible, toggle: sidebar.toggle }
      : null,
    onRefused: setMenuNote,
  })
  const setupRunning = info?.actions?.sections.find((section) => section.kind === "before" && section.open && section.card?.state === "setup-running")?.card?.happened ?? null
  const note = TerminalPanelState.noteOf(state, outcome, life, info?.awaitsSetupApproval === true, info?.endedReason, setupRunning)
  const recovery = TerminalPanelState.recoveryOf(state, info, connectStalled)
  const terminal = (
    <section className="jamat-terminal" aria-label={transport.label} onDragOver={onSessionDragOver} onDrop={onSessionDrop}>
      {sharedOverflow.length > 0 && <details><summary>Shared opens ({sharedOverflow.length})</summary>
        {sharedOverflow.map((item) => <button type="button" key={item.openId} onClick={() => shared.current?.openPending(item.openId)}>{item.title}</button>)}
      </details>}
      {info?.blockedNotifies !== undefined && info.blockedNotifies.length > 0 && (
        <BlockedWakeBanner
          items={info.blockedNotifies}
          remote={target.kind === "remote"}
          {...(target.kind === "remote" ? {} : {
            onCopyAndSend: copyDraftAndSendWake,
            onSendNow: sendWakeNow,
            onDismiss: dismissWake,
          })}
        />
      )}
      <div className="jamat-terminal__screen" ref={holder} />
      {(localTools || workspace.notes) && (
        <ContextCompactionPanel
          remoteEndpointId={target.kind === "remote" ? target.remoteEndpointId : undefined}
          session={info}
          sessionModel={props.sessionModel}
          settings={props.settings}
          compact={props.compact}
          controller={props.compaction}
        />
      )}
      {info?.limitRecovery !== undefined && LimitRecoveryText.drawable(info.limitRecovery) && (
        <LimitRecoveryPanel info={info.limitRecovery} {...(target.kind === "remote" ? {} : { act: actOnLimit })}
          {...(handsToClaude ? { continueInClaude } : {})} />
      )}
      {recovery !== null && (
        <div className="jamat-terminal__interrupted">
          <p className="jamat-terminal__interrupted-text">
            {recovery === "reconnect"
              ? state.status === "connecting"
                ? "The remote terminal has not connected yet."
                : TerminalPanelState.awaitsHost(state)
                  ? "This terminal could not reach the Host. The session is still running; it attaches again once the Host is reachable."
                  : "This terminal lost its screen. The session is still running."
              : "This session was forcibly interrupted."}
          </p>
          <button
            className="jamat-terminal__restart"
            type="button"
            onClick={() => { if (recovery === "reconnect") void reconnect(); else void restart() }}
          >
            {recovery === "reconnect" ? "Reconnect" : "Restart session"}
          </button>
          {restartNote !== null && <p className="jamat-terminal__note">{restartNote}</p>}
        </div>
      )}
      {note !== null && <p className="jamat-terminal__note">{note}</p>}
      {menuNote !== null && <p className="jamat-terminal__note">{menuNote}</p>}
      {workspace.transcript && outcome !== null && TerminalPanelState.showsPostMortem(state) && (
        <TerminalPostMortem read={workspace.transcript}
          sessionId={sessionId}
          outcome={outcome}
          endedAt={endedAt}
          changes={changes}
        />
      )}
      {menu?.kind === "local" && (localTools || workspace.paths) && (
        <TerminalContextMenu
          key={menu.clickId}
          context={menu}
          sessionId={sessionId}
          ports={{
            openFile: localTools ? window.appClient.terminalMenu.openFile : workspace.paths!.openFile,
            openDirectory: localTools ? window.appClient.terminalMenu.openDirectory : workspace.paths!.openDirectory,
            release: workspace.files!.viewer.release,
            copyText: window.appClient.clipboard.writeText,
            openUrl: window.appClient.fileViewer.openExternal,
            ...(localTools ? { native: window.appClient.terminalMenu } : {}),
          }}
          openInSplit={(document, location) => openInSplit(document, undefined, location)}
          openDirectoryAt={(id, path, key) => props.openDirectoryAt(id, path, key, target)}
          onRefused={setMenuNote}
          {...(localTools && agentId !== null ? { agent: agentActions } : {})}
          onClose={() => setMenu(null)}
        />
      )}
      {menu?.kind === "remote" && (
        <ContextMenu
          key={menu.clickId}
          position={menu.position}
          ariaLabel="Remote terminal actions"
          items={TerminalMenuItems.documentHalf(menu)}
          onClose={() => setMenu(null)}
        />
      )}
    </section>
  )
  /*
   * One tree shape for every state, and the reason is the remote panel: whether it has tools
   * depends on what the connected peer offers, so the shape changed when the connection came and
   * went. A new parent mounts a new screen holder, while the xterm stays in the old one and the
   * attachment effect does not run again: a black screen that no resize or mouse event reaches.
   * Only the sidebar itself depends on the tools now.
   */
  const content = (
    <PanelSplitLayout
      ratio={split.state.ratio}
      strip={(
        <PanelSplitStrip
          items={split.state.items}
          active={split.state.active}
          preview={split.state.preview}
          marks={TerminalSplitMarks.of(split.state.items, sessionId, pendingReviews, actionInfo)}
          onActivate={(key) => { split.activate(key, splitReading()); requestAnimationFrame(focusSplitPane) }}
          onKeepOpen={split.keepOpen}
          onSetPinned={split.setPinned}
          onReload={reloadSplitItem}
          onCopyPath={copySplitPath}
          onCopyId={copySplitId}
          onClose={(key) =>
          {
            const refusal = split.close(key)
            if (refusal !== null) setMenuNote(refusal)
          }}
          onDetach={(key) => { void detach(key) }}
          beforeLeave={unsavedEdits === null ? undefined : (leavingKey) => unsavedEdits.settle({ panelId, documentKey: leavingKey })}
        />
      )}
      pane={activeItem === null
        ? null
        : (<>
          {(activeItem.kind === "file" && filePanePorts === null
            || activeItem.kind === "task" && (activeItem.task.kind === "agent-task" ? agentTaskPorts === null : workspace.tasks === null)
            || activeItem.kind === "commit" && workspace.reviews === null || activeItem.kind === "todos" && workspace.todos === null
            || activeItem.kind === "processes" && processesPorts === null
            || activeItem.kind === "draft" && !localTools)
            && <p role="status">This pane is unavailable for this session workspace.</p>}
          {activeItem.kind === "file" && filePanePorts !== null && <FileViewerPane ports={filePanePorts} visible={panelVisible}
            panelId={panelId}
            insertPrompt={localTools ? insertPrompt : undefined}
            key={`${activeItem.key}:${filePaneRevision}`}
            ref={attachFilePane}
            item={activeItem}
            changes={changes}
            workingTree={workingTree}
            backPath={PanelSplitParams.backTargetOf(split.state)?.source.path ?? null}
            reloadRequest={splitReload}
            onBack={() => stepSplit("back")}
            onClose={() =>
            {
              const closeItem = (): void => { split.close(activeItem.key) }
              if (unsavedEdits === null || !unsavedEdits.hasDirty({ panelId, documentKey: activeItem.key }))
              {
                closeItem()
                return
              }
              void unsavedEdits.settle({ panelId, documentKey: activeItem.key }).then((ok) => { if (ok) closeItem() })
            }}
            onOpenItem={openSplitItem}
            onRememberReading={rememberSplitReading}
            onRefused={setMenuNote}
            onDiffModeChange={handleSplitDiffModeChange}
          />}
          {activeItem.kind === "task" && activeItem.task.kind !== "agent-task" && taskPorts !== null && <TaskPane key={activeItem.key} ports={taskPorts} ref={attachFilePane} item={activeItem} visible={panelVisible} />}
          {activeItem.kind === "task" && activeItem.task.kind === "agent-task" && agentTaskPorts !== null
            && <AgentTaskPane key={activeItem.key} ports={agentTaskPorts} ref={attachFilePane} taskId={activeItem.task.taskId} title={activeItem.title} visible={panelVisible} />}
          {/* A sibling diff must not release the review draft or reset its checked paths. */}
          {split.state.items.filter((item) => item.kind === "workflow").map((item) =>
            <div key={item.key} className="commit-pane-slot" hidden={item.key !== activeItem.key}>
              <SessionActionsPane ref={item.key === activeItem.key ? attachFilePane : undefined}
                session={item.sessionId === sessionId ? actionInfo : null} sessions={actionSessions} unavailable={workspace.status() ?? actionState.error ?? (actionInfo === null ? "Reading Session actions…" : null)} visible={panelVisible && item.key === activeItem.key} ports={workflowPorts}
                onPrimaryAction={(action) => reportSplitPrimary(item.key, action)}
                onOpenChanged={(value) => openInSplit(value.document, value.baselineHint ?? undefined)} onOpenSeparately={openCommitItem} />
            </div>)}
          {/* Kept mounted behind other inner tabs, so the filter and an open task survive a switch. */}
          {todosPorts !== null && split.state.items.filter((item) => item.kind === "todos").map((item) =>
            <div key={item.key} className="commit-pane-slot" hidden={item.key !== activeItem.key}>
              <ProjectTodosPanel key={item.sessionId} sessionId={item.sessionId} ports={todosPorts} variant="pane"
                ref={item.key === activeItem.key ? attachFilePane : undefined} />
            </div>)}
          {processesPorts !== null && split.state.items.filter((item) => item.kind === "processes").map((item) =>
            <div key={item.key} className="commit-pane-slot" hidden={item.key !== activeItem.key}>
              <ProcessesPane key={item.sessionId} ref={item.key === activeItem.key ? attachFilePane : undefined}
                sessionId={item.sessionId} runs={info?.scripts?.runs ?? []}
                visible={panelVisible && item.key === activeItem.key}
                ports={processesPorts} onOpen={openTaskInSplit} />
            </div>)}
          {/* Kept mounted behind other inner tabs, so the caret and the undo history survive a switch. */}
          {localTools && split.state.items.filter((item) => item.kind === "draft").map((item) =>
            <div key={item.key} className="commit-pane-slot" hidden={item.key !== activeItem.key}>
              <PromptDraftPane key={item.sessionId} ref={item.key === activeItem.key ? attachFilePane : undefined}
                sessionId={item.sessionId}
                sendRefusal={writable ? null : "The terminal does not accept input."}
                onSend={sendDraft} />
            </div>)}
          <div ref={commitPanes} className="commit-pane-slots">{split.state.items.map((item) =>
          {
            if (item.kind === "file" || item.kind === "task" || item.kind === "workflow" || item.kind === "todos" || item.kind === "processes" || item.kind === "draft") return null
            else if (item.kind === "commit") return workspace.reviews === null ? null : <div key={item.key} className="commit-pane-slot" hidden={item.key !== activeItem.key}>
              <CommitPane ports={workspace.reviews} sessionId={sessionId} item={item} visible={panelVisible && item.key === activeItem.key} onClose={() => closeCommitItem(item.key)}
                onPrimaryAction={(action) => reportSplitPrimary(item.key, action)}
                onOpenChanged={(value) => openInSplit(value.document, value.baselineHint ?? undefined)}
                onOpenReview={(review) =>
                {
 setMenuNote(split.open({ kind: "commit", key: SessionWorkspaceKeys.of(target, review.draftId),
                  target, reviewId: review.draftId, vcs: item.vcs, scopeRoot: review.scopeRoot, title: review.title }, true))
}}
                onOpenSeparately={(root) => openCommitItem(item.vcs, root)} />
            </div>
            else throw new Error(`Unknown split item: ${JSON.stringify(item)}`)
          })}</div>
        </>)}
      onResize={split.resize}
    >
      {terminal}
    </PanelSplitLayout>
  )
  const hasTools = localTools || workspace.files !== null || taskPorts !== null
  return (
    // The toolbar spans the whole panel, the Tools sidebar included, so its right end does not move
    // when the sidebar opens; the column keeps one shape in every state.
    <div className="jamat-session-panel">
      <SessionToolbar {...toolbar.props} />
      <div className="jamat-session-panel__body">
        <PanelSidebarLayout
          side="right"
          sidebar={hasTools && (
            <SidebarDock
              side="right"
              title="Tools"
              width={sidebar.state.width}
              hidden={!sidebar.state.visible}
              onResize={sidebar.resize}
              onClose={sidebar.toggle}
            >
              <FileToolsSidebar key={contentRevision} changesPorts={workspace.changes ?? undefined} release={workspace.files?.viewer.release} directoryPorts={workspace.files?.directories}
                sessionId={sessionId}
                documentId={null}
                selected={toolsTab}
                visible={panelVisible && sidebar.state.visible}
                changes={changes}
                workingTree={workingTree}
                onSelect={sidebar.open}
                onOpenCommit={workspace.reviews && info?.life === "live" ? openCommitItem : undefined}
                onOpenChanged={(value) =>
                {
                  setMenuNote(openInSplit(value.document, value.baselineHint ?? undefined))
                  void workspace.files?.viewer.release(value.document.documentId)
                }}
                onOpenDocument={(document) =>
                {
                  setMenuNote(openInSplit(document))
                  void workspace.files?.viewer.release(document.documentId)
                }}
                notes={workspace.notes ? (
                  <TerminalNotesPanel
                    model={notes}
                    canPaste={writable}
                    canImport={writable && agentId !== null}
                  />
                ) : undefined}
                todos={workspace.todos ? (
                  <ProjectTodosPanel key={sessionId} sessionId={sessionId} ports={workspace.todos} variant="sidebar" onOpenInSplit={openTodosInSplit} />
                ) : undefined}
              />
            </SidebarDock>
          )}
        >
          {content}
        </PanelSidebarLayout>
      </div>
      {toolbar.dialog}
    </div>
  )
}

class TerminalPanelState
{
  /**
   * The panel id is derived from these params, so a missing one would open a second tab that looks
   * like the first and attaches to nothing. It is a wiring mistake and it says so.
   */
  static readingOf(params: Record<string, unknown>): TerminalPanelReading
  {
    const reading = TerminalTargetCodec.read(params)
    if (reading === null)
      throw new Error(`A terminal panel was opened without a session target: ${JSON.stringify(params)}`)
    return reading
  }

  /**
   * Whether starting the session again is worth offering. An `unknown-session` has no record left
   * to reopen, so the reopen would answer `not-found` every time; an exit code is the session
   * finishing rather than being interrupted, and there the code is what the panel is for reading.
   */
  /**
   * The way back from a lost screen, and there are two of them.
   *
   * A screen can be lost while the SESSION is not: a frame the Host refused, a socket that will not
   * come back on its own. Reopening such a session is refused - `live-refused`, in those words, under
   * a button labelled Restart - and what it actually wants is another attach, which this panel mints
   * by itself. So a running session is offered a reconnect and nothing is asked of the library.
   *
   * Whether a session that is NOT running can come back is the library's answer, and `admits` is
   * where it is written. Deciding it here alone made this surface and the sessions tree answer
   * differently about one operation, and a button whose only answer is a refusal is worse than no
   * button. A session whose snapshot has not arrived keeps the old answer rather than losing the
   * offer to a missing read.
   *
   * `connectStalled` is a remote screen that stayed on `connecting` past the panel's wait. It is
   * offered a reconnect too: the screen it waits for may never come, and Reconnect runs the whole
   * connection process again.
   */
  static recoveryOf(state: TerminalSurfaceState, info: SessionInfo | null, connectStalled: boolean): TerminalRecovery
  {
    if (state.ended || state.refusalCode === "unknown-session") return null
    if (state.status === "connecting") return connectStalled ? "reconnect" : null
    if (state.status !== "lost") return null
    // `live` alone, not `starting`: a starting record belongs to the reconciler, which is the same
    // reason the library admits no restart under one.
    if (info?.life === "live") return "reconnect"
    if (info === null || info.admits.includes("restart")) return "restart"
    return null
  }

  /**
   * Nothing while it simply works: a line under every terminal is a line nobody reads.
   *
   * The verdict comes first where there is one. A session somebody finished is killed to end it, so
   * the code it left behind is whatever the platform gives a killed process, and reporting that
   * number tells the reader their own Finish went wrong. Where the library has nothing to say - a
   * panel with no record behind it - the code is still the best the panel has.
   */
  static noteOf(state: TerminalSurfaceState, outcome: SessionOutcome | null, life: SessionInfo["life"] | null,
    awaitsSetupApproval: boolean, endedReason?: string, setupRunning?: string | null): string | null
    {
    // No runtime stands behind it yet, so the refused attach says nothing about the session.
    if (awaitsSetupApproval) return "Setup waits for your approval of its commands in Session actions."
    if (life === "ended" && state.status === "lost" && state.refusalCode === "not-live" && endedReason !== undefined)
      return TerminalPanelState.withDetail("The session has ended", endedReason)
    if (TerminalPanelState.awaitsRuntime(state, life)) return setupRunning ?? "The session is starting."
    if (outcome === "finished" && state.ended) return "The session finished."
    if (state.exitCode !== null) return `The session ended with exit code ${state.exitCode}.`
    // It is over and the Host had no code to give for it, which a signalled process leaves behind.
    if (state.ended) return TerminalPanelState.withDetail("The session has ended", state.detail)
    if (state.status === "live") return null
    if (state.status === "connecting") return TerminalPanelState.withDetail("Connecting", state.detail)
    if (state.status === "read-only")
      return TerminalPanelState.withDetail("Read-only: what you type is not being sent", state.detail)
    if (TerminalPanelState.awaitsHost(state))
      return TerminalPanelState.withDetail("Not connected to the Host: what you type is not sent", state.detail)
    if (state.status === "lost") return TerminalPanelState.withDetail("This terminal is gone", state.detail)
    throw new Error(`Unknown terminal status: ${JSON.stringify(state.status)}`)
  }

  private static withDetail(text: string, detail: string | null): string
  {
    return detail === null ? `${text}.` : `${text}. ${detail}`
  }

  /**
   * The two marks a session tab carries. The tab has room for marks, not for the sentence: the note
   * under the screen carries that.
   *
   * The first says what the SESSION is doing and comes from the document the tree reads, so the two
   * cannot disagree. The second says what THIS attachment is doing, and only while the record still
   * claims the session runs: once the record itself says ended or lost, the attachment saying so
   * again is the same sentence twice, drawn as two crosses beside each other.
   *
   * With no record to read - a snapshot that has not arrived, a session removed from it - the first
   * mark falls back to the attachment, because a blank tab beside a dead screen says less than the
   * mark the panel already had.
   */
  static decorationsOf(
    state: TerminalSurfaceState,
    glyph: SessionGlyph | null,
    color: SessionColorName | null,
    marked: boolean,
    commitOpen: boolean,
    /** Files the session changed and has not committed: a grey `*` that the red one replaces. */
    uncommitted: SessionUncommittedEntry | null,
    /** `cleanup` is the library's sentence for a worktree that waits to be removed or was kept. */
    worktree: Pick<SessionWorktreeInfo, "kind" | "worktreePath"> & { cleanup: string | null } | null,
  ): TabDecorations
  {
    const attachment = glyph === "starting" && TerminalPanelState.awaitsRuntime(state, "starting")
      ? null
      : TerminalPanelState.attachmentSignalOf(state)
    // The first badge a session tab has ever published: a commit review that waits for the person.
    // Uncommitted changes share its key, so the two never take both badge slots.
    const badges: TabBadge[] = commitOpen
      ? [{ key: "vcs", text: "*", tone: "danger", title: "Commit review pending" }]
      : uncommitted === null ? [] : [{ key: "vcs", text: "*", tone: "muted", title: UncommittedStore.titleOf(uncommitted) }]
    // A badge and not the second slot: that slot carries the attachment, which a worktree session
    // needs as much as any other.
    if (worktree !== null)
      badges.push({
        key: "worktree",
        text: "WT",
        tone: "accent",
        title: `${SessionNodeState.worktreeKindLabelOf(worktree.kind)} worktree ${worktree.worktreePath}${
          worktree.cleanup === null ? "" : `; ${worktree.cleanup}`}`,
      })
    // Undefined rather than null where there is none: the tab puts it straight on an attribute, and
    // an attribute set to nothing is an attribute the CSS still matches.
    const painted = color === null ? {} : { color }
    if (commitOpen)
      return { primary: { glyph: "!", tone: "danger", title: "Commit review required" },
        secondary: glyph === null ? attachment : TerminalPanelState.sessionSignalOf(glyph, marked), badges, ...painted }
    if (glyph === null)
      return { primary: attachment, secondary: null, badges, ...painted }
    return {
      primary: TerminalPanelState.sessionSignalOf(glyph, marked),
      secondary: glyph === "ended" || glyph === "lost" ? null : attachment,
      badges,
      ...painted,
    }
  }

  /**
   * The session's own state, spelled with the tree's character, the tree's colour and the tree's
   * wording. There is no second derivation here on purpose: a paint IS a tone, so the tab reads
   * the same ladder the row does and the two cannot disagree about one session.
   *
   * This is also where a tab gained an unseen mark at all - it had none before the ladder.
   */
  private static sessionSignalOf(glyph: SessionGlyph, marked: boolean): TabSignal
  {
    return {
      glyph: SessionNodeState.characterOf(glyph, marked),
      tone: SessionNodeState.paintOf(glyph, marked),
      title: SessionNodeState.glyphTitleOf(glyph, marked),
    }
  }

  /**
   * Whether there is nothing left to look at, which is the one case the post-mortem is for.
   *
   * While the Host is up it still holds the dead runtime, so an attach replays the screen the session
   * exited on and that is better than anything a block can compose. `not-live` is the Host answering
   * that it has no such runtime at all, which is what its next start leaves behind - and until now
   * that was an empty panel with an exit code under it.
   */
  static showsPostMortem(state: TerminalSurfaceState): boolean
  {
    return state.status === "lost" && state.refusalCode === "not-live"
  }

  /**
   * The Host holds no runtime YET: a worktree session's checkout and setup run before its agent
   * starts, and a tab opened meanwhile is refused `not-live`; a restart leaves the screen of the run
   * before it. Neither is a lost terminal; the panel attaches again when the record goes live.
   */
  static awaitsRuntime(state: TerminalSurfaceState, life: SessionInfo["life"] | null): boolean
  {
    return life === "starting" && (state.ended || state.status === "lost" && state.refusalCode === "not-live")
  }

  /**
   * The key that opens Session actions for a session's setup: while setup runs or waits for
   * approval, keyed by workflowId; when a setup or blocking before-script step fails, keyed by
   * the failed step's runId so Session actions opens once per failed run, stays closed when
   * closed by the person, and opens again if a retry fails on a new run (WS-CRT-05 / issue 127, V35a).
   */
  static setupWorkflowOf(info: SessionInfo | null): string | null
  {
    const sections = info?.actions?.sections ?? (info?.workflow === undefined ? [] : [info.workflow])
    const before = sections.find((section) => section.kind === "before" && (section.open || section.actions.length > 0))
    if (before === undefined) return null
    if (!before.open)
    {
      const currentRound = before.rounds.at(-1)
      const failedStep = currentRound?.steps.findLast((step) => step.state === "failed")
      if (failedStep === undefined) return null
      const runKey = failedStep.target.kind === "run" ? failedStep.target.runId : failedStep.key
      return `${before.workflowId}:failed:${runKey}`
    }
    return before.workflowId
  }

  /** Names the review an open Finish waits on, whose files Session actions shows, else null: a later round is another review. */
  static finishReviewOf(info: SessionInfo | null): string | null
  {
    const sections = info?.actions?.sections ?? (info?.workflow === undefined ? [] : [info.workflow])
    for (const section of sections)
    {
      const step = section.open ? section.rounds.flatMap((round) => round.steps)
        .findLast((candidate) => candidate.state === "waits" && candidate.body?.kind === "commit") : undefined
      if (step !== undefined) return `${section.workflowId}:${step.key}`
    }
    return null
  }

  /**
   * The record moved to another runtime: a restart or a resume relaunched it. An attach made while
   * the record still named the old one replays that dead screen, so 023 showed its last generation
   * after a restart; the screen attaches again to the runtime the record names now. `before` is the
   * runtime of the current attach, so a reconnect lost after the record moved on still attaches again.
   */
  static relaunched(state: TerminalSurfaceState, before: string | null, now: string | null): boolean
  {
    return now !== null && now !== before && (before !== null || state.ended || state.status === "lost")
  }

  static readonly reconnectOfferMillisecondsConst = 3_000
  static readonly hostRetriesConst = 3
  static readonly hostRetryMillisecondsConst = 2_000

  /** The attach was refused because the Host could not be reached; the session itself may run on. */
  static awaitsHost(state: TerminalSurfaceState): boolean
  {
    return !state.ended && state.status === "lost" && state.refusalCode === "host-unreachable"
  }

  /** Nothing while the screen is simply attached and writable. */
  private static attachmentSignalOf(state: TerminalSurfaceState): TabSignal | null
  {
    if (state.ended)
      return {
        glyph: "✕",
        tone: "muted",
        title: state.exitCode === null
          ? "The session has ended"
          : `Ended with exit code ${state.exitCode}`,
      }
    if (state.status === "read-only")
      return { glyph: "◌", tone: "attention", title: "Read-only: input is not being sent" }
    if (state.status === "lost")
      return { glyph: "!", tone: "danger", title: "This terminal is gone" }
    if (state.status === "connecting")
      return { glyph: "·", tone: "muted", title: "Connecting" }
    if (state.status === "live")
      return null
    throw new Error(`Unknown terminal status: ${JSON.stringify(state.status)}`)
  }
}
