import type { SessionViewOpenRequest } from "../../../lib-orchestrator/remoteControl/remoteSessionApi.types"
import { TabControlTask, type TabControlTaskRef } from "../../shared/tabControl"
import { SharedSessionViews } from "../panels/terminal/sharedSessionViews"
import { SessionWorkspaceKeys } from "../../shared/sessionWorkspace"
import type {
  FileViewerDocumentSource,
  FileViewerLocation,
} from "../../../lib-orchestrator/fileViewer/fileViewerApi.types"
import type { RemoteConnectionsSnapshot } from "../../../lib-orchestrator/remoteControl/remoteConnectionsApi.types"
import type { SessionsSnapshot } from "../../../lib-orchestrator/sessionManager/sessionManagerApi.types"
import { AppClientUiReport } from "../../shared/appClientUiReport"
import type { TabControlCommand, TabControlCommandResult } from "../../shared/tabControl"
import { PanelKeysConst, type WorkspacePanelPresence } from "../../shared/tabTransfer"
import { type TerminalTarget, TerminalTargetCodec } from "../../shared/terminalTarget"
import { ErrorText } from "../../shared/errorText"
import type { FileViewerBaselineHint } from "../fileViewer/fileViewerPanel.types"
import type { SnapshotStore } from "../ipc/snapshotStore"
import type { SessionOpenIntent } from "../views/sessionsTree/sessionsTreeView"
import { TabsController } from "../widgets/tabs/tabsController"
import { PanelSplitParams, type PanelSplitItem } from "../widgets/tabs/panelSplit"
import { PanelSidebarParams } from "../widgets/tabs/panelSidebar"
import type { UnsavedEditsRegistry } from "../fileViewer/unsavedEditsRegistry"
import type { ActiveTerminalReading } from "./activeTerminalStore"
import type { PanelOpenOutcome } from "./appShell.types"

/**
 * The panels of one workspace: opening them, finding the one a command is about, and the tab
 * control the main process drives them with.
 *
 * Away from the shell's composition, which was the reason that class could not be described without
 * an "and": it wired the workspace AND registered the commands AND did all of this. Everything here
 * takes the controller it acts on; nothing here knows how the workspace was assembled.
 */
export class WorkspacePanels
{
  static readonly probeTitleConst = "Lifecycle Probe"

  static openTaskKeys(controller: TabsController): ReadonlySet<string>
  {
    return new Set(controller.openPanels().flatMap((panel) => panel.key === PanelKeysConst.terminal
      ? PanelSplitParams.of(panel.params).items.flatMap((item) =>
      {
          switch (item.kind)
          {
            case "task": return [item.key]
            case "file":
            case "commit":
            case "workflow":
            case "todos":
            case "processes":
            case "draft": return []
            default: throw new Error(`Unknown split item: ${JSON.stringify(item satisfies never)}`)
          }
        })
      : []))
  }

  /** Local sessions whose Session actions item is currently active in a terminal split view. */
  static openWorkflowSessionIds(controller: TabsController): ReadonlySet<string>
  {
    return new Set(controller.openPanels().flatMap((panel) =>
    {
      if (panel.key !== PanelKeysConst.terminal) return []
      const split = PanelSplitParams.of(panel.params)
      return split.items.flatMap((item) =>
      {
        switch (item.kind)
        {
          case "workflow": return item.target === undefined && split.active === item.key ? [item.sessionId] : []
          case "task":
          case "file":
          case "commit":
          case "todos":
          case "processes":
          case "draft": return []
          default: throw new Error(`Unknown split item: ${JSON.stringify(item satisfies never)}`)
        }
      })
    }))
  }

  static openFileViewer(
    controller: TabsController,
    source: FileViewerDocumentSource,
    documentKey: string,
    baselineHint?: FileViewerBaselineHint,
    location?: FileViewerLocation,
    target?: TerminalTarget,
  ): Promise<PanelOpenOutcome>
  {
    const title = WorkspacePanels.leafOf(source.path, "File")
    const params = {
      sessionId: source.sessionId,
      source,
      ...(target?.kind === "remote" ? { target } : {}),
      ...(baselineHint === undefined ? {} : { baselineHint }),
      ...(location === undefined ? {} : { location }),
    }
    return controller.openPanel(
      PanelKeysConst.fileViewer,
      title,
      params,
      `${PanelKeysConst.fileViewer}:${documentKey}`,
    )
      .then((outcome) =>
      {
        WorkspacePanels.reportPanelOpen(outcome)
        return outcome
      })
  }

  /**
   * Which session a command acts on. An explicit argument names the session of a clicked tree row -
   * one that may have no tab in this window, so there is no panel to name - and no argument means
   * the paths that existed before the tree: the session behind the active tab.
   */
  static commandTargetOf(
    controller: TabsController,
    arg: { sessionId?: string; remoteEndpointId?: string } | undefined,
  ): { sessionId: string; panelId: string | null } | null
  {
    if (arg?.remoteEndpointId !== undefined) return null
    if (arg?.sessionId !== undefined)
      return { sessionId: arg.sessionId, panelId: null }
    const active = WorkspacePanels.activeTerminalOf(controller.activePanelId())
    if (active === null)
      return null
    if (active.target.kind === "local")
      return { sessionId: active.target.sessionId, panelId: active.panelId }
    else if (active.target.kind === "remote")
      return null
    else
      throw new Error(`Unknown terminal target: ${JSON.stringify(active.target)}`)
  }

  /**
   * One directory tab per project, whichever row asked for it. Folded the way the tree already folds
   * a project path, because the two rows for one project - the sessions tree's and the tabs tree's -
   * and the same row after a restart that met another session first are all the same directory.
   * Not `FileViewer.panelKeyOf`: that hashes the session in as well, and the session here is only
   * what the grant is proved against.
   */
  static projectFolderKeyOf(path: string): string
  {
    return `project:${path.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase()}`
  }

  /** The last segment, which is all a tab has room for; the whole path stays in the panel. */
  static leafOf(path: string, fallback: string): string
  {
    return path.split(/[/\\]/).filter(Boolean).pop() ?? fallback
  }

  /**
   * A directory tab at one path, opened from a detection the main process already proved. The panel
   * id comes from the key main derived from the session and that path, so asking for the same
   * directory twice activates the tab that is open instead of stacking a second one, exactly as the
   * project folder does for a session. What lands in the layout is the address only: the panel asks
   * `directory-at` for a fresh grant every time it mounts.
   */
  static openDirectoryAt(
    controller: TabsController,
    sessionId: string,
    path: string,
    directoryKey: string,
    target?: TerminalTarget,
  ): void
  {
    void controller.openPanel(
      PanelKeysConst.directoryViewer,
      WorkspacePanels.leafOf(path, "Directory"),
      { sessionId, path, ...(target?.kind === "remote" ? { target } : {}) },
      `${PanelKeysConst.directoryViewer}:${target?.kind === "remote" ? SessionWorkspaceKeys.of(target, directoryKey) : directoryKey}`,
    ).then((outcome) => WorkspacePanels.reportPanelOpen(outcome))
  }

  /**
   * The tree names the session; the tab menu names nothing, and there the session is read off the
   * active panel's own params - which any panel of a session's carries, the file and directory
   * viewers included, so that fallback is deliberately wider than the terminal reading.
   */
  static openProjectFolder(controller: TabsController, target: string | null): void
  {
    const sessionId = target ?? WorkspacePanels.activePanelSessionId(controller)
    if (sessionId === null) return
    void controller.openPanel(
      PanelKeysConst.directoryViewer,
      "Project Folder",
      { sessionId },
      `${PanelKeysConst.directoryViewer}:${sessionId}`,
    ).then((outcome) => WorkspacePanels.reportPanelOpen(outcome))
  }

  static activePanelSessionId(controller: TabsController): string | null
  {
    const activePanelId = controller.activePanelId()
    if (activePanelId === null || controller.keyOf(activePanelId) === PanelKeysConst.welcome) return null
    const sessionId = controller.transferPayload(activePanelId).params.sessionId
    return typeof sessionId === "string" && sessionId.length > 0 ? sessionId : null
  }

  /** A file viewer, or a file, sub-agent, shell, todo or draft view active in a terminal split: what Escape closes. */
  static hasActiveViewer(controller: TabsController): boolean
  {
    const panelId = controller.activePanelId()
    if (panelId === null) return false
    const key = controller.keyOf(panelId)
    if (key === PanelKeysConst.fileViewer) return true
    if (key !== PanelKeysConst.terminal) return false
    const split = PanelSplitParams.of(controller.transferPayload(panelId).params)
    return split.items.some((item) => item.key === split.active && (item.kind === "file" || item.kind === "task" || item.kind === "todos" || item.kind === "draft"))
  }

  /** `workflowOpen` answers whether a session's workflow is open; such an item stays like a pinned one. */
  static async closeActive(
    controller: TabsController,
    workflowOpen: (sessionId: string) => boolean = () => false,
    unsavedEdits?: UnsavedEditsRegistry,
  ): Promise<void>
  {
    const panelId = controller.activePanelId()
    if (panelId === null)
      return
    let splitClosed = false
    if (controller.keyOf(panelId) === PanelKeysConst.terminal)
    {
      const before = PanelSplitParams.of(controller.transferPayload(panelId).params)
      const activeBefore = before.items.find((item) => item.key === before.active)
      if (activeBefore !== undefined && !PanelSplitParams.isPinned(before, activeBefore.key)
        && PanelSplitParams.closeRefusalOf(activeBefore, workflowOpen) === null)
      {
        if (unsavedEdits !== undefined && !await unsavedEdits.settle({ panelId, documentKey: activeBefore.key }))
          return
        controller.applyPanelParameters(panelId, (params) =>
        {
          const split = PanelSplitParams.of(params)
          const active = split.items.find((item) => item.key === split.active)
          if (active === undefined || PanelSplitParams.isPinned(split, active.key)
            || PanelSplitParams.closeRefusalOf(active, workflowOpen) !== null)
            return params
          splitClosed = true
          return PanelSplitParams.merged(params, PanelSplitParams.closed(split, active.key))
        })
      }
    }
    if (!splitClosed)
      await controller.hidePanel(panelId)
  }

  /**
   * One tab per session, for free: the panel id is derived from the key and the params, so a second
   * request for the same session activates the tab that is already open rather than attaching twice.
   * The title is written here when the tab opens - the panel reads no snapshot - and kept in step
   * afterwards by the shell's snapshot effect calling `applySessionTitles`.
   */
  static openTerminal(
    controller: TabsController,
    target: TerminalTarget,
    title: string,
    options?: { preview?: true; activate?: boolean; preservePreview?: true },
  ): Promise<PanelOpenOutcome>
  {
    return controller.openPanel(
      PanelKeysConst.terminal,
      title,
      TerminalTargetCodec.params(target),
      undefined,
      options,
    )
  }

  static async openTask(controller: TabsController, target: TerminalTarget, task: TabControlTaskRef, title: string): Promise<void>
  {
    const outcome = await WorkspacePanels.openTerminal(controller, target, title)
    if (outcome.kind === "failed") { WorkspacePanels.reportPanelOpen(outcome); return }
    const key = TabControlTask.keyOf(target.sessionId, task)
    const result = await WorkspacePanels.tabControlResult(controller, { kind: "open-task", requestId: crypto.randomUUID(), panelId: outcome.panelId,
      target, item: { sessionId: target.sessionId, task, title, key: target.kind === "remote" ? SessionWorkspaceKeys.of(target, key) : key } })
    if (result.kind === "failed")
    {
      const forwarded = await window.appClient.tabs.openSessionTask(target, task, title)
      if (!forwarded.ok) { AppClientUiReport.error(forwarded.error); return }
    }
    // An agent task belongs to this computer's window and is never shared (D18).
    if (task.kind !== "agent-task") await WorkspacePanels.shareItem(target, { kind: "task", task })
  }

  /** The project todo list in the split of the local terminal in front; a sentence when it cannot open. */
  static openProjectTodos(controller: TabsController): string | null
  {
    return WorkspacePanels.openBesideLocalTerminal(controller, (sessionId) => PanelSplitParams.todosItemOf(sessionId),
      "The project todo list opens beside a local terminal; activate one first.")
  }

  /** The prompt draft in the split of the local terminal in front (opened or brought forward), with the caret in it. */
  static openPromptDraft(controller: TabsController): string | null
  {
    return WorkspacePanels.openBesideLocalTerminal(controller, (sessionId) => PanelSplitParams.draftItemOf(sessionId),
      "The prompt draft opens beside a local terminal; activate one first.")
  }

  /** Hides the project todo list of the local terminal in front; see `hideBesideLocalTerminal`. */
  static hideProjectTodos(controller: TabsController): void
  {
    WorkspacePanels.hideBesideLocalTerminal(controller, (sessionId) => PanelSplitParams.todosItemOf(sessionId))
  }

  /** Hides the prompt draft of the local terminal in front; its text stays in its buffer. */
  static hidePromptDraft(controller: TabsController): void
  {
    WorkspacePanels.hideBesideLocalTerminal(controller, (sessionId) => PanelSplitParams.draftItemOf(sessionId))
  }

  /**
   * Closes the item of the local terminal in front and gives the caret back to the terminal. Only
   * that item goes, never through `tab.close`, which closes the whole tab once the split is empty, so
   * a repeated press never closes the tab.
   */
  private static hideBesideLocalTerminal(controller: TabsController, itemOf: (sessionId: string) => PanelSplitItem): void
  {
    const active = WorkspacePanels.activeTerminalOf(controller.activePanelId())
    if (active === null || active.target.kind !== "local") return
    const key = itemOf(active.target.sessionId).key
    controller.applyPanelParameters(active.panelId, (params) =>
    {
      const split = PanelSplitParams.of(params)
      return split.items.some((item) => item.key === key) ? PanelSplitParams.merged(params, PanelSplitParams.closed(split, key)) : params
    })
    requestAnimationFrame(() => controller.focusPanelContent(active.panelId, "primary"))
  }

  /** The prompt draft of a local session, in its own tab (opened or brought forward) with the caret in it. */
  static async showPromptDraft(controller: TabsController, sessionId: string, title: string): Promise<string | null>
  {
    const outcome = await WorkspacePanels.openTerminal(controller, { kind: "local", sessionId }, title)
    if (outcome.kind === "failed") return outcome.detail
    return WorkspacePanels.placeInSplit(controller, outcome.panelId, PanelSplitParams.draftItemOf(sessionId))
  }

  private static openBesideLocalTerminal(controller: TabsController, itemOf: (sessionId: string) => PanelSplitItem,
    refusalWithoutTerminal: string): string | null
  {
    const active = WorkspacePanels.activeTerminalOf(controller.activePanelId())
    if (active === null || active.target.kind !== "local") return refusalWithoutTerminal
    return WorkspacePanels.placeInSplit(controller, active.panelId, itemOf(active.target.sessionId))
  }

  /** `item` made active in the split of `panelId`, with the caret in it; a sentence when it cannot be. */
  private static placeInSplit(controller: TabsController, panelId: string, item: PanelSplitItem): string | null
  {
    let refusal: string | null = null
    const applied = controller.applyPanelParameters(panelId, (params) =>
    {
      const opened = PanelSplitParams.opened(PanelSplitParams.of(params), item)
      if (!opened.ok) { refusal = opened.refusal; return params }
      return PanelSplitParams.merged(params, opened.state)
    })
    if (!applied) return `Unknown panel: ${panelId}`
    if (refusal === null) requestAnimationFrame(() => controller.focusPanelContent(panelId))
    return refusal
  }

  static async openSessionActions(controller: TabsController, target: TerminalTarget, title: string): Promise<void>
  {
    const outcome = await WorkspacePanels.openTerminal(controller, target, title)
    if (outcome.kind === "failed") { WorkspacePanels.reportPanelOpen(outcome); return }
    const applied = controller.applyPanelParameters(outcome.panelId, (params) =>
    {
      const reading = TerminalTargetCodec.read(params)
      if (!reading || TerminalTargetCodec.key(reading.target) !== TerminalTargetCodec.key(target)) return params
      const item = PanelSplitParams.workflowItemOf(target.sessionId, target.kind === "remote" ? target : undefined)
      const opened = PanelSplitParams.opened(PanelSplitParams.of(params), item)
      return opened.ok ? PanelSplitParams.merged(params, opened.state) : params
    })
    if (applied)
    {
      requestAnimationFrame(() => controller.focusPanelContent(outcome.panelId))
      await WorkspacePanels.shareItem(target, { kind: "workflow" })
    }
    else
    {
      const result = await window.appClient.tabs.openSessionActions(target)
      if (!result.ok) AppClientUiReport.error(result.error)
      else await WorkspacePanels.shareItem(target, { kind: "workflow" })
    }
  }

  private static async shareItem(target: TerminalTarget, item: SessionViewOpenRequest["item"]): Promise<void>
  {
    const openId = crypto.randomUUID()
    try
    {
      SharedSessionViews.remember(target, openId)
      if (target.kind === "local")
      {
        if (!window.appClient.tabs.openSharedItem) return
        const result = await window.appClient.tabs.openSharedItem(target.sessionId, { openId, item })
        if (!result.ok) throw new Error(result.error)
      }
      else if (target.kind === "remote")
      {
        if (!window.appClient.remote.openSharedItem) return
        const opened = await window.appClient.remote.openView(target.remoteEndpointId, target.sessionId)
        if (!opened.ok) throw new Error(opened.error)
        if (!opened.value.ok) throw new Error(opened.value.error.detail)
        try
        {
          const result = await window.appClient.remote.openSharedItem(target.remoteEndpointId, opened.value.value.viewId, { openId, item })
          if (!result.ok) throw new Error(result.error)
          if (!result.value.ok) throw new Error(result.value.error.detail)
        }
        finally { await window.appClient.remote.closeView(target.remoteEndpointId, opened.value.value.viewId) }
      }
      else throw new Error(`Unknown session target: ${JSON.stringify(target)}`)
    }
    catch (error) { AppClientUiReport.error(`Shared session item open failed: ${ErrorText.of(error)}`) }
  }

  static async runTabControlCommand(
    controller: TabsController,
    command: TabControlCommand,
    unsavedEdits?: UnsavedEditsRegistry,
  ): Promise<void>
  {
    let result: TabControlCommandResult
    try
    {
      const shared = command.sharedOpen
      const target = shared ? { kind: "local" as const, sessionId: shared.sessionId } : null
      if (shared && target && SharedSessionViews.consumed(target, shared.openId) && "panelId" in command)
      {
        if (command.kind === "open-file") result = { kind: "file-opened", panelId: command.panelId }
        else if (command.kind === "open-task") result = { kind: "task-opened", panelId: command.panelId }
        else if (command.kind === "open-workflow") result = { kind: "workflow-opened", panelId: command.panelId }
        else if (command.kind === "open-commit") result = { kind: "commit-opened", panelId: command.panelId }
        else if (command.kind === "open-snapin") result = await WorkspacePanels.tabControlResult(controller, command, unsavedEdits)
        else throw new Error("Shared identity is only valid for a semantic open")
      }
      else
      {
        result = await WorkspacePanels.tabControlResult(controller, command, unsavedEdits)
        if (shared && target && result.kind !== "failed") SharedSessionViews.remember(target, shared.openId)
      }
    }
    catch (error)
    {
      result = { kind: "failed", detail: ErrorText.of(error) }
    }
    const acknowledged = await window.appClient.tabs.controlAck({
      requestId: command.requestId,
      result,
    })
    if (!acknowledged.ok)
      throw new Error(acknowledged.error)
  }

  private static isBehindDirtySplit(
    previous: ReturnType<typeof PanelSplitParams.of>,
    incomingKey: string,
    panelId: string,
    unsavedEdits?: UnsavedEditsRegistry,
  ): boolean
  {
    return previous.active !== null
      && previous.active !== incomingKey
      && unsavedEdits?.hasDirty({ panelId, documentKey: previous.active }) === true
  }

  private static keepSplitBehind(
    previous: ReturnType<typeof PanelSplitParams.of>,
    next: ReturnType<typeof PanelSplitParams.of>,
  ): ReturnType<typeof PanelSplitParams.of>
  {
    return previous.active === null
      ? next
      : { ...next, active: previous.active, history: previous.history, forward: previous.forward, recent: previous.recent }
  }

  static async tabControlResult(
    controller: TabsController,
    command: TabControlCommand,
    unsavedEdits?: UnsavedEditsRegistry,
  ): Promise<TabControlCommandResult>
  {
    if (command.kind === "open-snapin")
    {
      if (controller.keyOf(command.panelId) === PanelKeysConst.snapin)
      {
        controller.activatePanel(command.panelId)
        return { kind: "snapin-opened", panelId: command.panelId }
      }
      const outcome = await controller.openPanel(PanelKeysConst.snapin, command.title,
        command.scope === undefined ? { kind: command.snapinKind } : { kind: command.snapinKind, scope: command.scope }, command.panelId)
      if (outcome.kind === "opened" || outcome.kind === "focusedExisting") return { kind: "snapin-opened", panelId: outcome.panelId }
      else if (outcome.kind === "failed") return outcome
      else throw new Error(`Unknown panel open outcome: ${JSON.stringify(outcome satisfies never)}`)
    }
    else if (command.kind === "open-session")
    {
      const outcome = await WorkspacePanels.openTerminal(
        controller,
        { kind: "local", sessionId: command.sessionId },
        command.tabTitle,
        { preservePreview: true, ...(command.activate === undefined ? {} : { activate: command.activate }) },
      )
      if (outcome.kind === "opened")
        return { kind: "opened", panelId: outcome.panelId }
      else if (outcome.kind === "focusedExisting")
        return {
          kind: "focused-existing",
          panelId: outcome.panelId,
          windowId: outcome.windowId,
        }
      else if (outcome.kind === "failed")
        return outcome
      else
        throw new Error(`Unknown panel open outcome: ${JSON.stringify(outcome)}`)
    }
    else if (command.kind === "open-file")
    {
      if (controller.keyOf(command.panelId) !== PanelKeysConst.terminal)
        return { kind: "failed", detail: `Not a terminal panel: ${command.panelId}` }
      try
      {
        const applied = controller.applyPanelParameters(command.panelId, (params) =>
        {
          const previous = PanelSplitParams.of(params)
          const behind = WorkspacePanels.isBehindDirtySplit(previous, command.documentKey, command.panelId, unsavedEdits)
          const result = PanelSplitParams.opened(previous, {
            kind: "file",
            key: command.documentKey,
            title: command.title,
            source: command.source,
          })
          if (!result.ok)
            throw new Error(result.refusal)
          return PanelSplitParams.merged(params, behind ? WorkspacePanels.keepSplitBehind(previous, result.state) : result.state)
        })
        return applied
          ? { kind: "file-opened", panelId: command.panelId }
          : { kind: "failed", detail: `Unknown panel: ${command.panelId}` }
      }
      catch (error)
      {
        return { kind: "failed", detail: ErrorText.of(error) }
      }
    }
    else if (command.kind === "open-task")
    {
      if (controller.keyOf(command.panelId) !== PanelKeysConst.terminal)
        return { kind: "failed", detail: `Not a terminal panel: ${command.panelId}` }
      let refusal: string | null = null
      let openedBehind = false
      const applied = controller.applyPanelParameters(command.panelId, (params) =>
      {
        const target = command.target ?? { kind: "local" as const, sessionId: command.item.sessionId }
        const reading = TerminalTargetCodec.read(params)
        if (!reading || TerminalTargetCodec.key(reading.target) !== TerminalTargetCodec.key(target)) { refusal = "The session terminal target has changed"; return params }
        const previous = PanelSplitParams.of(params)
        const item = { kind: "task" as const, ...command.item, ...(command.target ? { target: command.target } : {}) }
        const behind = WorkspacePanels.isBehindDirtySplit(previous, item.key, command.panelId, unsavedEdits)
        const result = PanelSplitParams.opened(previous, item)
        if (!result.ok) { refusal = result.refusal; return params }
        openedBehind = behind
        return PanelSplitParams.merged(params, behind ? WorkspacePanels.keepSplitBehind(previous, result.state) : result.state)
      })
      if (!applied) return { kind: "failed", detail: `Unknown panel: ${command.panelId}` }
      if (refusal !== null) return { kind: "failed", detail: refusal }
      if (!openedBehind)
      {
        controller.activatePanel(command.panelId)
        requestAnimationFrame(() => controller.focusPanelContent(command.panelId))
      }
      return { kind: "task-opened", panelId: command.panelId }
    }
    else if (command.kind === "open-workflow")
    {
      if (controller.keyOf(command.panelId) !== PanelKeysConst.terminal)
        return { kind: "failed", detail: `Not a terminal panel: ${command.panelId}` }
      let refusal: string | null = null
      let openedBehind = false
      const applied = controller.applyPanelParameters(command.panelId, (params) =>
      {
        const target = command.target ?? { kind: "local" as const, sessionId: command.sessionId }
        const reading = TerminalTargetCodec.read(params)
        if (reading === null || TerminalTargetCodec.key(reading.target) !== TerminalTargetCodec.key(target))
        {
          refusal = "The session terminal target has changed"
          return params
        }
        const previous = PanelSplitParams.of(params)
        const item = PanelSplitParams.workflowItemOf(target.sessionId, target.kind === "remote" ? target : undefined)
        const behind = WorkspacePanels.isBehindDirtySplit(previous, item.key, command.panelId, unsavedEdits)
        const result = PanelSplitParams.opened(previous, item)
        if (!result.ok) { refusal = result.refusal; return params }
        openedBehind = behind
        return PanelSplitParams.merged(params, behind ? WorkspacePanels.keepSplitBehind(previous, result.state) : result.state)
      })
      if (!applied) return { kind: "failed", detail: `Unknown panel: ${command.panelId}` }
      if (refusal !== null) return { kind: "failed", detail: refusal }
      if (!openedBehind)
      {
        controller.activatePanel(command.panelId)
        requestAnimationFrame(() => controller.focusPanelContent(command.panelId))
      }
      return { kind: "workflow-opened", panelId: command.panelId }
    }
    else if (command.kind === "open-todos")
    {
      if (controller.keyOf(command.panelId) !== PanelKeysConst.terminal)
        return { kind: "failed", detail: `Not a terminal panel: ${command.panelId}` }
      let refusal: string | null = null
      let openedBehind = false
      const applied = controller.applyPanelParameters(command.panelId, (params) =>
      {
        const reading = TerminalTargetCodec.read(params)
        if (reading === null || reading.target.kind !== "local" || reading.target.sessionId !== command.sessionId)
        {
          refusal = "The session terminal target has changed"
          return params
        }
        if (command.view === "sidebar")
          return PanelSidebarParams.merged(params, { ...PanelSidebarParams.of(params), visible: true, activeView: "todos" })
        else if (command.view === "split")
        {
          const previous = PanelSplitParams.of(params)
          const item = PanelSplitParams.todosItemOf(command.sessionId)
          const behind = WorkspacePanels.isBehindDirtySplit(previous, item.key, command.panelId, unsavedEdits)
          const result = PanelSplitParams.opened(previous, item)
          if (!result.ok) { refusal = result.refusal; return params }
          openedBehind = behind
          return PanelSplitParams.merged(params, behind ? WorkspacePanels.keepSplitBehind(previous, result.state) : result.state)
        }
        else throw new Error(`Unknown todo list place: ${JSON.stringify(command.view satisfies never)}`)
      })
      if (!applied) return { kind: "failed", detail: `Unknown panel: ${command.panelId}` }
      if (refusal !== null) return { kind: "failed", detail: refusal }
      if (!openedBehind)
      {
        controller.activatePanel(command.panelId)
        requestAnimationFrame(() => controller.focusPanelContent(command.panelId))
      }
      return { kind: "todos-opened", panelId: command.panelId }
    }
    else if (command.kind === "open-processes")
    {
      if (controller.keyOf(command.panelId) !== PanelKeysConst.terminal)
        return { kind: "failed", detail: `Not a terminal panel: ${command.panelId}` }
      let refusal: string | null = null
      let openedBehind = false
      const applied = controller.applyPanelParameters(command.panelId, (params) =>
      {
        const reading = TerminalTargetCodec.read(params)
        if (reading === null || reading.target.kind !== "local" || reading.target.sessionId !== command.sessionId)
        {
          refusal = "The session terminal target has changed"
          return params
        }
        const previous = PanelSplitParams.of(params)
        const item = PanelSplitParams.processesItemOf(command.sessionId)
        const behind = WorkspacePanels.isBehindDirtySplit(previous, item.key, command.panelId, unsavedEdits)
        const result = PanelSplitParams.opened(previous, item)
        if (!result.ok) { refusal = result.refusal; return params }
        openedBehind = behind
        return PanelSplitParams.merged(params, behind ? WorkspacePanels.keepSplitBehind(previous, result.state) : result.state)
      })
      if (!applied) return { kind: "failed", detail: `Unknown panel: ${command.panelId}` }
      if (refusal !== null) return { kind: "failed", detail: refusal }
      if (!openedBehind)
      {
        controller.activatePanel(command.panelId)
        requestAnimationFrame(() => controller.focusPanelContent(command.panelId))
      }
      return { kind: "processes-opened", panelId: command.panelId }
    }
    else if (command.kind === "open-commit")
    {
      if (controller.keyOf(command.panelId) !== PanelKeysConst.terminal)
        return { kind: "failed", detail: `Not a terminal panel: ${command.panelId}` }
      let refusal: string | null = null
      let openedBehind = false
      const applied = controller.applyPanelParameters(command.panelId, (params) =>
      {
        const previous = PanelSplitParams.of(params)
        if (command.target && TerminalTargetCodec.key(TerminalTargetCodec.read(params)?.target ?? { kind: "local", sessionId: "" }) !== TerminalTargetCodec.key(command.target))
        {
          refusal = "The review belongs to another session target"
          return params
        }
        // The session's shared opens may have put the review in first, under its draft id as the key,
        // so a review already held is found by its draft and brought forward as it is.
        const held = command.reviewId === undefined ? undefined
          : previous.items.find((item) => item.kind === "commit" && item.reviewId === command.reviewId)
        const key = command.itemKey ?? PanelSplitParams.commitKeyOf(command.vcs, command.scopeRoot, command.paths)
        const behindDirty = WorkspacePanels.isBehindDirtySplit(previous, held?.key ?? key, command.panelId, unsavedEdits)
        const behind = (command.activate === false && command.splitFront !== true) || behindDirty
        openedBehind = behindDirty
        if (held !== undefined)
          return behind ? params : PanelSplitParams.merged(params, PanelSplitParams.activated(previous, held.key))
        if (command.existingOnly && !previous.items.some((item) => item.key === key))
        {
          refusal = "The commit dialog is no longer open"
          return params
        }
        const result = PanelSplitParams.opened(previous, {
          kind: "commit", key, title: command.title,
          ...(command.target ? { target: command.target } : {}), ...(command.reviewId ? { reviewId: command.reviewId } : {}), ...(command.openId ? { openId: command.openId } : {}),
          vcs: command.vcs, scopeRoot: command.scopeRoot,
          ...(command.paths === undefined ? {} : { paths: command.paths }),
        })
        if (!result.ok) { refusal = result.refusal; return params }
        return PanelSplitParams.merged(params, behind && previous.active !== null
          ? WorkspacePanels.keepSplitBehind(previous, result.state) : result.state)
      })
      if (applied && refusal === null && command.activate !== false && !openedBehind)
      {
        controller.activatePanel(command.panelId)
        requestAnimationFrame(() => controller.focusPanelContent(command.panelId))
      }
      return refusal !== null ? { kind: "failed", detail: refusal }
        : applied ? { kind: "commit-opened", panelId: command.panelId } : { kind: "failed", detail: `Unknown panel: ${command.panelId}` }
    }
    else if (command.kind === "focus-panel")
    {
      if (!controller.activatePanel(command.panelId))
        return { kind: "failed", detail: `Unknown panel: ${command.panelId}` }
      // The panel's own focus on activation can run while it is still hidden, so it reaches nothing.
      if (command.caret === true) requestAnimationFrame(() => controller.focusPanelContent(command.panelId, "primary"))
      return { kind: "focused", panelId: command.panelId }
    }
    else if (command.kind === "close-panel")
    {
      if (controller.keyOf(command.panelId) === null)
        return { kind: "failed", detail: `Unknown panel: ${command.panelId}` }
      if (unsavedEdits?.hasDirty({ panelId: command.panelId }))
        return { kind: "failed", detail: "The tab has unsaved changes" }
      await controller.hidePanel(command.panelId)
      return controller.keyOf(command.panelId) === null
        ? { kind: "closed", panelId: command.panelId }
        : { kind: "failed", detail: `Panel remained open: ${command.panelId}` }
    }
    else
      throw new Error(`Unknown tab control command: ${JSON.stringify(command)}`)
  }

  /**
   * What the tree means, in the controller's vocabulary. A permanent open passes no option at all,
   * so nothing but the tree can turn a tab provisional by accident.
   */
  static openOptionsOf(intent: SessionOpenIntent): { preview: true } | undefined
  {
    if (intent === "preview")
      return { preview: true }
    else if (intent === "permanent")
      return undefined
    else
      throw new Error(`Unknown session open intent: ${JSON.stringify(intent)}`)
  }

  /** A replaced preview comes back only while its session is still in the snapshot that draws it. */
  static mayReopen(
    panel: WorkspacePanelPresence,
    sessions: SessionsSnapshot | null,
    remote: RemoteConnectionsSnapshot | null,
  ): boolean
  {
    if (panel.key !== PanelKeysConst.terminal)
      return true
    const target = TerminalTargetCodec.read(panel.params)?.target
    if (target === undefined)
      return false
    else if (target.kind === "local")
      return sessions?.sessions.some((session) => session.sessionId === target.sessionId) ?? false
    else if (target.kind === "remote")
      return remote?.outbound.find((endpoint) => endpoint.remoteEndpointId === target.remoteEndpointId)
        ?.sessions?.sessions.some((session) => session.sessionId === target.sessionId) ?? false
    else
      throw new Error(`Unknown terminal target: ${JSON.stringify(target satisfies never)}`)
  }

  /** The terminal behind the active tab: what the widgets that read this are about is its session. */
  static activeTerminalOf(panelId: string | null): ActiveTerminalReading | null
  {
    const read = TerminalTargetCodec.read(WorkspacePanels.terminalParamsIn(panelId))
    if (panelId === null || read === null)
      return null
    return { panelId, target: read.target }
  }

  /**
   * The parameters a panel id was derived from, for the two readers above. The id is the key and the
   * serialized params, so anything that is not a terminal panel answers null and neither of them
   * has to know how the derivation is spelled.
   */
  static terminalParamsIn(
    panelId: string | null,
  ): Record<string, unknown> | null
  {
    if (panelId === null)
      return null
    const marker = `${PanelKeysConst.terminal}:`
    if (!panelId.startsWith(marker))
      return null
    const params: unknown = JSON.parse(panelId.slice(marker.length))
    if (typeof params !== "object" || params === null || Array.isArray(params))
      return null
    return params as Record<string, unknown>
  }

  /** One Usage, Timed sessions or Debug tab per client: a second open focuses the tab wherever it is. */
  static openSingle(
    controller: TabsController,
    key: typeof PanelKeysConst.usage | typeof PanelKeysConst.timedSessions | typeof PanelKeysConst.debug,
    title: string,
  ): void
  {
    void controller.openPanel(key, title, {}).then((outcome) => WorkspacePanels.reportPanelOpen(outcome))
  }

  static reportPanelOpen(outcome: PanelOpenOutcome): void
  {
    if (outcome.kind === "failed")
      AppClientUiReport.error(`${outcome.detail}`)
    else if (outcome.kind === "opened" || outcome.kind === "focusedExisting")
      return
    else
      throw new Error(`Unknown panel open outcome: ${JSON.stringify(outcome)}`)
  }

  static reportTabsError(error: unknown): void
  {
    AppClientUiReport.error(`tabs operation failed: ${ErrorText.of(error)}`)
  }

  /**
   * A command handler starts work and does not wait for it, so a rejection has no caller left.
   *
   * Every one of these already reports the failures it HANDLES - through `IpcFailure.of`, or through
   * `reportTabsError`. Where the promise itself rejected the user got nothing: `tab.close` left the
   * tab standing and said so nowhere, `tab.promote` left the record promoted with the old tab still
   * keyed as plain, `tab.resetLayout` stopped halfway through the panels it was closing.
   */
  static started(what: string, work: Promise<unknown>): void
  {
    void work.catch((error: unknown) =>
      AppClientUiReport.error(`${what} failed: ${ErrorText.of(error)}`))
  }

  static async closeReleasedPanel(controller: TabsController, panelId: string): Promise<void>
  {
    await controller.hidePanel(panelId, { silent: true })
    if (controller.panelCount() === 0)
      await controller.clearLayoutOrThrow()
    else
      await controller.flushLayoutOrThrow()
  }

  static closeOthers(controller: TabsController): void
  {
    const panelId = controller.activePanelId()
    if (panelId)
      void controller.closeOtherPanels(panelId)
  }

  static async restore(
    controller: TabsController,
    sessionsSnapshot: SnapshotStore<SessionsSnapshot>,
    remoteSnapshot: SnapshotStore<RemoteConnectionsSnapshot>,
  ): Promise<void>
  {
    try
    {
      const loaded = await window.appClient.state.loadLayout()
      if (loaded.ok)
        await controller.restoreAndReconcile(loaded.value.layout, loaded.value.failed)
      else
      {
        AppClientUiReport.error(`layout unavailable: ${loaded.error}`)
        await controller.restoreAndReconcile(null, true)
      }
      // The boot's only snapshot publication can land BEFORE these panels existed to hear it -
      // subscribe does not replay, and the revision gate refuses a refetch - so a restored tab
      // would keep a pre-rename title until the next sessions event. One catch-up closes the gap.
      const sessions = sessionsSnapshot.current().snapshot?.sessions
      if (sessions !== undefined)
        controller.applySessionTitles(sessions)
      const remote = remoteSnapshot.current().snapshot?.outbound
      if (remote !== undefined)
        controller.applyRemoteSessionTitles(remote.map((endpoint) => ({
          remoteEndpointId: endpoint.remoteEndpointId,
          titles: endpoint.sessions?.sessions ?? [],
        })))
    }
    catch (error)
    {
      AppClientUiReport.error(`layout restore failed: ${ErrorText.of(error)}`)
    }
    finally
    {
      try
      {
        const ready = await window.appClient.rendererReady()
        if (!ready.ok)
          AppClientUiReport.error(`renderer readiness unavailable: ${ready.error}`)
      }
      catch (error)
      {
        AppClientUiReport.error(`renderer readiness failed: ${ErrorText.of(error)}`)
      }
    }
  }
}
