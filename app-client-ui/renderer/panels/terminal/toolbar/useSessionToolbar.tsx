import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import type { SessionInfo } from "../../../../../lib-orchestrator/sessionManager/sessionManagerApi.types"
import type { SessionDocuments } from "../../../../../lib-orchestrator/sessionDocuments/sessionDocumentsApi.types"
import type { FileViewerDocumentSource } from "../../../../../lib-orchestrator/fileViewer/fileViewerApi.types"
import { PanelKeysConst } from "../../../../shared/tabTransfer"
import { TerminalTargetCodec, type TerminalTarget } from "../../../../shared/terminalTarget"
import type { CommandRegistry } from "../../../commands/commandRegistry"
import { SessionCommandRun } from "../../../commands/sessionCommandRun"
import { AppControl } from "../../../ipc/appControl"
import { type SessionFavoritesStore, useIsSessionFavorite } from "../../../sessions/sessionFavoritesStore"
import { FinalizeAsks } from "../../../overlays/finalize/finalizeModel"
import { SessionNodeState } from "../../../views/sessionsTree/sessionNodeState"
import { StartSourceDialog, type StartSourceTarget } from "../../../views/sessionsTree/startSourceDialog"
import { CommandMenuEntries } from "../../../widgets/commandMenuEntries"
import type { ContextMenuAction, ContextMenuEntry } from "../../../widgets/contextMenu"
import { TabContextMenu, TabContextMenuItems, TabMenuActions, type TabSessionFacts } from "../../../widgets/tabs/tabContextMenu"
import type { PanelSplitItem } from "../../../widgets/tabs/panelSplit"
import type { SessionToolbarProps } from "./sessionToolbar"
import { SessionToolbarModel } from "./sessionToolbarModel"

/** A pending commit review the split does not show yet, with what opens it. */
export interface SessionToolbarReview {
  key: string
  label: string
  title: string
  open: () => void
}

export interface SessionToolbarInput {
  target: TerminalTarget
  params: Record<string, unknown>
  info: SessionInfo | null
  commands: CommandRegistry
  favorites?: Pick<SessionFavoritesStore, "has" | "subscribe">
  sessionFacts: (sessionId: string, remoteEndpointId?: string) => TabSessionFacts | null
  split: {
    items: readonly PanelSplitItem[]
    open: (item: PanelSplitItem) => string | null
    close: (key: string) => string | null
  }
  openFile: (source: FileViewerDocumentSource, documentKey: string) => void
  actions: { shown: boolean; open: () => void }
  /** The prompt draft in the split; null where nothing can be pasted into a local agent's prompt. */
  draft: { shown: boolean; toggle: () => void } | null
  reviews: readonly SessionToolbarReview[]
  sidebar: { visible: boolean; toggle: () => void } | null
  onRefused: (reason: string | null) => void
}

/**
 * Builds the toolbar of one session panel from what the panel already holds. The panel keeps its
 * split, sidebar and notes; this reads the plan progress, opens the plan and the ticket, and sorts
 * the tab menu's commands into the toolbar's menus.
 */
export function useSessionToolbar(input: SessionToolbarInput): { props: SessionToolbarProps; dialog: React.ReactNode }
{
  const { target, params, info, commands, sessionFacts, split, openFile, onRefused } = input
  const sessionId = target.sessionId
  const local = target.kind === "local"
  const endpoint = TerminalTargetCodec.endpointOf(target) ?? undefined
  const progress = usePlanProgress(local && ((info?.ticket?.plan ?? null) !== null || info?.source?.kind === "plan"))
  const [planKey, setPlanKey] = useState<string | null>(null)
  const [startSource, setStartSource] = useState<StartSourceTarget | null>(null)

  const plan = SessionToolbarModel.planOf(info, progress)
  const planShown = planKey !== null && split.items.some((item) => item.key === planKey)
  const openPlan = useCallback(async (where: "split" | "tab"): Promise<void> =>
  {
    if (plan === null) return
    const answer = await AppControl.call("tickets.openPlan", {
      tracker: plan.ref.tracker, project: plan.ref.project, path: plan.ref.path, sessionIds: [sessionId],
    })
    if (!answer.ok) return onRefused(answer.error)
    if (!answer.value.ok) return onRefused(answer.value.error.detail)
    const opened = answer.value.value
    if (opened.kind === "file")
    {
      if (where === "tab") return openFile(opened.source, opened.documentKey)
      setPlanKey(opened.documentKey)
      onRefused(split.open({ kind: "file", key: opened.documentKey, title: opened.title, source: opened.source }))
    }
    // The orchestrator already focused the Tickets snap-in filtered to the plan.
    else if (opened.kind === "snapin") return
    else
      throw new Error(`Unknown plan open result: ${JSON.stringify(opened satisfies never)}`)
  }, [plan, sessionId, split, openFile, onRefused])

  const documents = useSessionDocuments(sessionId, local ? info : null, split, onRefused)

  const openTicket = useCallback(async (index: number): Promise<void> =>
  {
    const ticket = info?.ticket?.tickets[index]
    if (ticket === undefined) return
    const answer = await AppControl.value("tickets.ticketUrl", ticket)
    if (!answer.ok) return onRefused(answer.error)
    const opened = await window.appClient.fileViewer.openExternal(answer.value.url)
    onRefused(opened.ok ? null : opened.error)
  }, [info, onRefused])

  const facts = sessionFacts(sessionId, endpoint)
  const canFavorite = local && info !== null && info.kind === "agent" && info.script === undefined && info.parent === undefined
  const isFavorite = useIsSessionFavorite(input.favorites, sessionId, canFavorite)
  const descriptors = facts === null ? [] : TabContextMenuItems.forPanel(PanelKeysConst.terminal, params, facts, false)
  const menuActions = TabMenuActions.of(commands, params, facts)
  const finishOffered = local && info !== null && FinalizeAsks.rowActionsOf(info, "local").includes("finalize")
  const mark = info === null ? null : SessionNodeState.actionsMarkOf(info.actions)
  const ticket = SessionToolbarModel.ticketOf(info)
  const waits = SessionToolbarModel.waitsOf(info)

  const checkNowWait = useCallback(async (id: string): Promise<void> =>
  {
    const answer = await AppControl.call("sessions.waitCheckNow", { sessionId, id })
    if (!answer.ok) return onRefused(answer.error)
    if (!answer.value.ok) return onRefused(answer.value.error.detail)
    onRefused(null)
  }, [sessionId, onRefused])

  const cancelWait = useCallback(async (id: string): Promise<void> =>
  {
    const answer = await AppControl.call("sessions.unwait", { sessionId, id })
    if (!answer.ok) return onRefused(answer.error)
    if (!answer.value.ok) return onRefused(answer.value.error.detail)
    onRefused(null)
  }, [sessionId, onRefused])

  const cancelAllWaits = useCallback(async (): Promise<void> =>
  {
    const answer = await AppControl.call("sessions.unwait", { sessionId, all: true })
    if (!answer.ok) return onRefused(answer.error)
    if (!answer.value.ok) return onRefused(answer.value.error.detail)
    onRefused(null)
  }, [sessionId, onRefused])

  const props: SessionToolbarProps = {
    plan: plan === null ? null : {
      ...plan,
      pressed: planShown,
      disabled: local ? null : "The plan is a file of the other computer",
      onToggle: () =>
      {
        if (planShown && planKey !== null) onRefused(split.close(planKey))
        else void openPlan("split")
      },
      entries: (): readonly ContextMenuEntry[] => [
        { key: "split", label: "Open in split", onSelect: () => void openPlan("split") },
        { key: "tab", label: "Open as tab", onSelect: () => void openPlan("tab") },
        // A plan source names an absolute file, which a new session can start on; a ticket plan is the ticket's.
        ...plan.ref.tracker === "" ? [
          { kind: "separator" as const, key: "separator:start" },
          { key: "start", label: "Start another session on this plan…",
            onSelect: () => setStartSource({ path: plan.ref.path, owner: null, title: plan.ref.label }) },
        ] : [],
      ],
    },
    ticket: ticket === null ? null : { ...ticket, onOpen: (index) => void openTicket(index) },
    documents,
    worktree: info?.worktree === undefined ? null : { title: `Worktree: ${info.worktree.worktreePath}` },
    waits: waits === null ? null : local
      ? {
          ...waits,
          onCheckNow: (id) => void checkNowWait(id),
          onCancel: (id) => void cancelWait(id),
          onCancelAll: () => void cancelAllWaits(),
        }
      : waits,
    reviews: input.reviews.length === 0 ? null : {
      count: input.reviews.length,
      entries: () => input.reviews.map((review) => ({ key: review.key, label: review.label, title: review.title, onSelect: review.open })),
    },
    menus: SessionToolbarModel.menusOf(descriptors).map((menu) => ({
      id: menu.id,
      label: menu.label,
      entries: () => CommandMenuEntries.of(menu.descriptors, facts?.color ?? null, menuActions),
    })),
    favorite: !canFavorite ? null : {
      active: isFavorite,
      onToggle: () => SessionCommandRun.at(commands, "session.toggleFavorite", sessionId),
    },
    actions: {
      pressed: input.actions.shown,
      waiting: mark?.waiting === true,
      title: mark?.title ?? "",
      disabled: null,
      onOpen: input.actions.open,
    },
    draft: input.draft === null ? null : { pressed: input.draft.shown, onToggle: input.draft.toggle },
    finish: !finishOffered ? null : {
      label: SessionNodeState.finalizeLabelOf(info.life, info.worktree?.liveFinish === true),
      onFinish: () => SessionCommandRun.at(commands, "session.finish", sessionId),
    },
    more: facts === null ? null : (position, onClose, anchor) => (
      <TabContextMenu position={position} commands={commands} panelKey={PanelKeysConst.terminal} params={params}
        facts={sessionFacts(sessionId, endpoint)} preview={false} onClose={onClose} anchor={anchor} />
    ),
    sidebar: input.sidebar === null ? null : { visible: input.sidebar.visible, onToggle: input.sidebar.toggle },
  }
  const dialog = startSource === null ? null : <StartSourceDialog target={startSource} onClose={() => setStartSource(null)} />
  return { props, dialog }
}

/** The Documents menu: the current plan, a submenu per folder of written documents, then the documents only read. */
function documentEntriesOf(documents: SessionDocuments | null, open: (path: string) => void): readonly ContextMenuEntry[]
{
  if (documents === null) return []
  const menu = SessionToolbarModel.documentsOf(documents)
  const action = (row: { path: string; label: string; title: string }, key: string): ContextMenuEntry =>
    ({ key, label: row.label, title: row.title, onSelect: () => open(row.path) })
  const blocks: ContextMenuEntry[][] = [
    menu.plan === null ? [] : [action(menu.plan, "plan")],
    menu.folders.map((folder) => ({
      key: `folder:${folder.label}`,
      label: `${folder.label} (${folder.documents.length})`,
      children: folder.documents.map((row) => action(row, `document:${row.path}`) as ContextMenuAction),
    })),
    menu.referenced.length === 0 ? [] : [{
      key: "referenced",
      label: `Read or named (${menu.referenced.length})`,
      title: "Documents this session read, or a prompt or command named, without writing them",
      children: menu.referenced.map((row) => action(row, `referenced:${row.path}`) as ContextMenuAction),
    }],
  ]
  return blocks.filter((block) => block.length > 0)
    .flatMap((block, index) => index === 0 ? block : [{ kind: "separator" as const, key: `separator:${index}` }, ...block])
}

/**
 * The Documents menu of a local agent session (null for any other): its list is read when the panel
 * opens, when the agent's activity changes (a finished turn may have written a document) and when
 * the menu opens; a row opens its document in the panel's split.
 */
function useSessionDocuments(
  sessionId: string,
  info: SessionInfo | null,
  split: SessionToolbarInput["split"],
  onRefused: (reason: string | null) => void,
): SessionToolbarProps["documents"]
{
  const enabled = info?.kind === "agent"
  const activity = info?.activity ?? null
  const [value, setValue] = useState<SessionDocuments | null>(null)
  const [revision, setRevision] = useState(0)
  const refresh = useCallback(() => setRevision((current) => current + 1), [])
  useEffect(() =>
  {
    if (!enabled) return
    let disposed = false
    void AppControl.value("sessions.documents", { sessionId }).then((answer) =>
    {
      if (!disposed) setValue(answer.ok && answer.value.kind === "ok" ? answer.value.documents : null)
    })
    return () => { disposed = true }
  }, [enabled, sessionId, activity, revision])

  const open = useCallback(async (path: string): Promise<void> =>
  {
    const answer = await AppControl.call("sessions.openDocument", { sessionId, path })
    if (!answer.ok) return onRefused(answer.error)
    if (!answer.value.ok) return onRefused(answer.value.error.detail)
    const opened = answer.value.value
    onRefused(split.open({ kind: "file", key: opened.documentKey, title: opened.title, source: opened.source }))
  }, [sessionId, split, onRefused])
  // The rows stay one array while the list is the same, so an open menu is not measured again on every draw of the panel.
  const openRef = useRef(open)
  useEffect(() => { openRef.current = open })
  const entries = useMemo(() => documentEntriesOf(enabled ? value : null, (path) => void openRef.current(path)), [enabled, value])
  return enabled ? { onOpen: refresh, entries: () => entries } : null
}

/**
 * The Tickets and plans sources' counts per plan key, read while the panel's session works a plan and
 * again on every change of a snap-in: a ticket session applies the items of its plan too.
 */
function usePlanProgress(enabled: boolean): ReadonlyMap<string, { closed: number; total: number }>
{
  const [progress, setProgress] = useState<ReadonlyMap<string, { closed: number; total: number }>>(() => new Map())
  const [revision, setRevision] = useState(0)
  useEffect(() => enabled ? window.appClient.onSnapinsChanged(() => setRevision((value) => value + 1)) : undefined, [enabled])
  useEffect(() =>
  {
    if (!enabled) return
    let disposed = false
    void Promise.all([AppControl.value("tickets.planProgress", {}), AppControl.value("plans.progress", {})]).then(([tickets, plans]) =>
    {
      if (disposed) return
      setProgress(SessionToolbarModel.progressOf(tickets.ok ? tickets.value.plans : [], plans.ok ? plans.value.plans : []))
    })
    return () => { disposed = true }
  }, [enabled, revision])
  return useMemo(() => enabled ? progress : new Map(), [enabled, progress])
}
