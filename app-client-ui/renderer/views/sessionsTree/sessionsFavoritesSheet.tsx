import { useCallback, useEffect, useMemo, useRef, useState } from "react"

import type {
  SessionAgentId,
  SessionFavoriteRecord,
  SessionsSnapshot,
} from "../../../../lib-orchestrator/sessionManager/sessionManagerApi.types"
import { SessionTitle } from "../../../../lib-orchestrator/sessionManager/records/sessionTitle"
import type { SessionTreeCategory } from "../../../../lib-orchestrator/sessionManager/sessionTreeHierarchy"
import { AppClientUiReport } from "../../../shared/appClientUiReport"
import { ErrorText } from "../../../shared/errorText"
import type { TerminalTarget } from "../../../shared/terminalTarget"
import { AppControl } from "../../ipc/appControl"
import { AgentGlyph } from "../../sessions/agentGlyph"
import { type SessionFavoritesStore, useSessionFavorites } from "../../sessions/sessionFavoritesStore"
import { ContextMenu, type ContextMenuEntry, type ContextMenuPosition } from "../../widgets/contextMenu"
import { SignalGlyph } from "../../widgets/signalGlyph"
import { SessionNodeState } from "./sessionNodeState"
import {
  type FavoriteSessionItem,
  type FavoriteTreeEntry,
  SessionsFavoritesModel,
} from "./sessionsFavoritesModel"
import type { SessionOpenIntent } from "./sessionsTreeView"

export interface SessionsFavoritesSheetProps {
  open: boolean
  snapshot: SessionsSnapshot | null
  favorites: SessionFavoritesStore
  marks: ReadonlySet<string>
  onOpenTerminal: (target: TerminalTarget, tabTitle: string, intent: SessionOpenIntent) => void
  onClose: () => void
  onFocusTerminal: () => void
}

/**
 * Overlay sheet pinned to the top of the Sessions sidebar: shows every favorite session (running or
 * ended) in its category and project tree, filters live, and opens or resumes on click / Enter.
 */
export function SessionsFavoritesSheet(props: SessionsFavoritesSheetProps): React.JSX.Element | null
{
  const { open, snapshot, favorites, marks, onOpenTerminal, onClose, onFocusTerminal } = props
  const favoriteIds = useSessionFavorites(favorites)
  const [records, setRecords] = useState<readonly SessionFavoriteRecord[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [query, setQuery] = useState("")
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set())
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [menu, setMenu] = useState<{ item: FavoriteSessionItem; position: ContextMenuPosition } | null>(null)
  const filterRef = useRef<HTMLInputElement>(null)
  const sheetRef = useRef<HTMLDivElement>(null)
  const selectedElement = useRef<HTMLDivElement>(null)
  const busyRef = useRef(false)

  const close = useCallback((): void =>
  {
    if (busyRef.current) return
    setMenu(null)
    onClose()
    onFocusTerminal()
  }, [onClose, onFocusTerminal])

  useEffect(() =>
  {
    if (!open) return
    setQuery("")
    setError(null)
    setMenu(null)
    setSelectedId(null)
    queueMicrotask(() => filterRef.current?.focus())
  }, [open])

  useEffect(() =>
  {
    if (!open) return
    const ids = [...favoriteIds]
    if (ids.length === 0)
    {
      setRecords([])
      setLoading(false)
      return
    }
    let active = true
    setLoading(true)
    setError(null)
    void AppControl.value("historicSessions.favorites", { sessionIds: ids }).then((answer) =>
    {
      if (!active) return
      if (!answer.ok) setError(answer.error)
      else setRecords(answer.value)
    }).catch((thrown: unknown) =>
    {
      if (active) setError(ErrorText.of(thrown))
    }).finally(() =>
    {
      if (active) setLoading(false)
    })
    return () => { active = false }
  }, [open, favoriteIds, snapshot?.revision])

  useEffect(() =>
  {
    if (!open) return
    const onMouseDown = (event: MouseEvent): void =>
    {
      const target = event.target instanceof HTMLElement ? event.target : null
      if (target === null) return
      if (sheetRef.current?.contains(target)) return
      if (target.closest("[data-favorites-toggle='true']")) return
      if (target.closest("[role='menu']")) return
      close()
    }
    document.addEventListener("mousedown", onMouseDown)
    return () => document.removeEventListener("mousedown", onMouseDown)
  }, [open, close])

  const allItems = useMemo(
    () => SessionsFavoritesModel.compose(favoriteIds, snapshot, records, marks),
    [favoriteIds, snapshot, records, marks],
  )
  const filteredItems = useMemo(
    () => SessionsFavoritesModel.filter(allItems, query),
    [allItems, query],
  )
  const categories = useMemo(
    () => SessionsFavoritesModel.tree(filteredItems, snapshot?.categories ?? []),
    [filteredItems, snapshot?.categories],
  )
  const flatItems = useMemo(
    () => SessionsFavoritesModel.flatOrder(categories, collapsed),
    [categories, collapsed],
  )
  const selected = flatItems.find((item) => item.sessionId === selectedId) ?? flatItems[0] ?? null
  const notRunningCount = allItems.filter((item) => !item.running).length

  useEffect(() => { selectedElement.current?.scrollIntoView({ block: "nearest" }) }, [selected?.sessionId])

  const toggleCollapse = useCallback((id: string): void =>
  {
    setCollapsed((current) =>
    {
      const next = new Set(current)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }, [])

  const openOrResume = useCallback(async (item: FavoriteSessionItem, action: "rerun" | "fork"): Promise<void> =>
  {
    if (busyRef.current) return
    if (item.running && action === "rerun")
    {
      onOpenTerminal({ kind: "local", sessionId: item.sessionId }, item.tabTitle, "preview")
      onClose()
      return
    }
    busyRef.current = true
    setBusyId(item.sessionId)
    setError(null)
    try
    {
      let openedSessionId: string
      let openedTabTitle: string
      const spec = SessionsFavoritesModel.openSpecOf(item, action)
      if (spec !== null)
      {
        const answer = await AppControl.sessions("sessions.openHistory", { spec })
        if (!answer.ok) throw new Error(answer.error)
        if (!answer.value.ok) throw new Error(answer.value.detail)
        openedSessionId = answer.value.value.sessionId
        openedTabTitle = answer.value.value.tabTitle
      }
      else if (action === "rerun")
      {
        const answer = await AppControl.sessionsDone("sessions.reopen", { session: AppControl.sessionOf(item.sessionId) })
        if (!answer.ok) throw new Error(answer.error)
        if (!answer.value.ok) throw new Error(answer.value.detail)
        openedSessionId = item.sessionId
        openedTabTitle = item.tabTitle
      }
      else if (action === "fork")
      {
        const answer = await AppControl.sessions("sessions.fork", { session: AppControl.sessionOf(item.sessionId) })
        if (!answer.ok) throw new Error(answer.error)
        if (!answer.value.ok) throw new Error(answer.value.detail)
        openedSessionId = answer.value.value.sessionId
        openedTabTitle = answer.value.value.tabTitle
      }
      else
        throw new Error(`Unknown favorite open action: ${JSON.stringify(action satisfies never)}`)

      const published = await window.appClient.tabs.publishTerminalRestarted(openedSessionId)
      if (!published.ok) AppClientUiReport.error(`terminal restart not published: ${published.error}`)
      onOpenTerminal({ kind: "local", sessionId: openedSessionId }, openedTabTitle, "permanent")
      onClose()
    }
    catch (thrown)
    {
      setError(ErrorText.of(thrown))
    }
    finally
    {
      busyRef.current = false
      setBusyId(null)
    }
  }, [onOpenTerminal, onClose])

  if (!open) return null

  const now = Date.now()
  const summary = allItems.length === 0
    ? "0 sessions"
    : `${allItems.length} ${allItems.length === 1 ? "session" : "sessions"}${notRunningCount > 0 ? ` · ${notRunningCount} not running` : ""}`

  return (
    <div
      className="jamat-favorites-backdrop"
      onClick={(event) =>
      {
        event.stopPropagation()
        if (event.target === event.currentTarget) close()
      }}
    >
      <div
        ref={sheetRef}
        className="jamat-favorites-sheet"
        role="dialog"
        aria-label="Favorite sessions"
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) =>
        {
          if (event.nativeEvent.isComposing || event.ctrlKey || event.altKey || event.metaKey) return
          if (event.key === "Escape")
          {
            event.preventDefault()
            event.stopPropagation()
            if (menu !== null) setMenu(null)
            else close()
          }
          else if (event.key === "ArrowDown" || event.key === "ArrowUp")
          {
            event.preventDefault()
            if (flatItems.length === 0) return
            const index = flatItems.findIndex((item) => item.sessionId === selected?.sessionId)
            const next = Math.max(0, Math.min(flatItems.length - 1, index + (event.key === "ArrowDown" ? 1 : -1)))
            setSelectedId(flatItems[next]?.sessionId ?? null)
          }
          else if (event.key === "Enter" && !(event.target instanceof HTMLButtonElement))
          {
            event.preventDefault()
            if (selected !== null) void openOrResume(selected, "rerun")
          }
        }}
      >
        <div className="jamat-favorites-sheet__head">
          <span className="jamat-favorites-sheet__heading">FAVORITES</span>
          <span className="jamat-favorites-sheet__summary">{summary}</span>
        </div>
        <div className="jamat-favorites-sheet__search">
          <input
            ref={filterRef}
            className="jamat-sessions__filter jamat-favorites-sheet__filter"
            type="text"
            aria-label="Filter favorites"
            placeholder="filter favorites…"
            value={query}
            onChange={(event) => { setQuery(event.target.value); setSelectedId(null) }}
          />
        </div>
        {error !== null && <p className="jamat-sessions__error" role="alert">{error}</p>}
        <div className="jamat-favorites-sheet__body" role="listbox" aria-label="Favorite sessions list" aria-busy={loading}>
          {allItems.length === 0 && !loading && (
            <p className="jamat-sessions__empty">
              No favorites yet. Right-click a session and choose Add to favorites.
            </p>
          )}
          {allItems.length === 0 && loading && (
            <p className="jamat-sessions__empty">Loading favorites…</p>
          )}
          {allItems.length > 0 && flatItems.length === 0 && categories.length === 0 && (
            <p className="jamat-sessions__empty">No favorites match this filter.</p>
          )}
          {categories.map((category) => (
            <FavoriteCategoryBlock
              key={category.id}
              category={category}
              collapsed={collapsed}
              selectedId={selected?.sessionId ?? null}
              selectedElement={selectedElement}
              busyId={busyId}
              now={now}
              onToggle={toggleCollapse}
              onSelect={setSelectedId}
              onOpen={(item, action) => void openOrResume(item, action)}
              onMenu={(item, position) => { setSelectedId(item.sessionId); setMenu({ item, position }) }}
            />
          ))}
        </div>
        <div className="jamat-favorites-sheet__foot">
          ↑↓ select · Enter open or resume · Esc close
        </div>
        {menu !== null && (
          <ContextMenu
            position={menu.position}
            ariaLabel="Favorite session actions"
            className="jamat-tab-menu"
            items={favoriteMenuItems(menu.item, favorites, (action) => void openOrResume(menu.item, action))}
            onClose={() => setMenu(null)}
          />
        )}
      </div>
    </div>
  )
}

function favoriteMenuItems(
  item: FavoriteSessionItem,
  favorites: SessionFavoritesStore,
  onOpen: (action: "rerun" | "fork") => void,
): readonly ContextMenuEntry[]
{
  const openItems: ContextMenuEntry[] = item.running
    ? [{ key: "open", label: "Open session", onSelect: () => onOpen("rerun") }]
    : [
        { key: "resume", label: "Resume session", onSelect: () => onOpen("rerun") },
        { key: "fork", label: "Fork session", onSelect: () => onOpen("fork") },
      ]
  return [
    ...openItems,
    { kind: "separator", key: "sep:favorite" },
    {
      key: "unfavorite",
      label: "★ Remove from favorites",
      onSelect: () => void favorites.setFavorite(item.sessionId, false),
    },
  ]
}

function FavoriteCategoryBlock(props: {
  category: SessionTreeCategory<FavoriteTreeEntry>
  collapsed: ReadonlySet<string>
  selectedId: string | null
  selectedElement: React.RefObject<HTMLDivElement | null>
  busyId: string | null
  now: number
  onToggle: (id: string) => void
  onSelect: (id: string) => void
  onOpen: (item: FavoriteSessionItem, action: "rerun" | "fork") => void
  onMenu: (item: FavoriteSessionItem, position: ContextMenuPosition) => void
}): React.JSX.Element
{
  const { category, collapsed, selectedId, selectedElement, busyId, now, onToggle, onSelect, onOpen, onMenu } = props
  if (category.projects.length === 1 && category.sessions.length === 0)
  {
    const only = category.projects[0]
    const open = !collapsed.has(only.id)
    return (
      <div>
        <div className="jamat-sessions__group-row jamat-sessions__group-row--compact">
          <button
            className="jamat-sessions__twisty"
            type="button"
            aria-expanded={open}
            aria-label={`${open ? "Collapse" : "Expand"} ${category.label} ${only.label}`}
            onClick={() => onToggle(only.id)}
          >
            {open ? "▾" : "▸"}
          </button>
          <span className="jamat-sessions__group jamat-sessions__group--compact" title={only.path}>
            <span className="jamat-sessions__label jamat-sessions__compact-category">{category.label}</span>
            <span className="jamat-sessions__compact-sep" aria-hidden="true">›</span>
            <span className="jamat-sessions__label jamat-sessions__compact-project">{only.label}</span>
          </span>
        </div>
        {open && (
          <div className="jamat-sessions__children">
            {only.entries.map((entry) => (
              <FavoriteSessionRow
                key={entry.item.sessionId}
                item={entry.item}
                selected={entry.item.sessionId === selectedId}
                selectedRef={entry.item.sessionId === selectedId ? selectedElement : undefined}
                busy={busyId === entry.item.sessionId}
                now={now}
                onSelect={() => onSelect(entry.item.sessionId)}
                onOpen={(action) => onOpen(entry.item, action)}
                onMenu={(position) => onMenu(entry.item, position)}
              />
            ))}
          </div>
        )}
      </div>
    )
  }

  const open = !collapsed.has(category.id)
  return (
    <div>
      <div className="jamat-sessions__group-row">
        <button
          className="jamat-sessions__twisty"
          type="button"
          aria-expanded={open}
          aria-label={`${open ? "Collapse" : "Expand"} ${category.label}`}
          onClick={() => onToggle(category.id)}
        >
          {open ? "▾" : "▸"}
        </button>
        <span className="jamat-sessions__group">
          <span className="jamat-sessions__label">{category.label}</span>
        </span>
      </div>
      {open && (
        <div className="jamat-sessions__children">
          {category.projects.map((project) =>
          {
            const projectOpen = !collapsed.has(project.id)
            return (
              <div key={project.id}>
                <div className="jamat-sessions__group-row">
                  <button
                    className="jamat-sessions__twisty"
                    type="button"
                    aria-expanded={projectOpen}
                    aria-label={`${projectOpen ? "Collapse" : "Expand"} ${project.label}`}
                    onClick={() => onToggle(project.id)}
                  >
                    {projectOpen ? "▾" : "▸"}
                  </button>
                  <span className="jamat-sessions__group" title={project.path}>
                    <span className="jamat-sessions__label">{project.label}</span>
                  </span>
                </div>
                {projectOpen && (
                  <div className="jamat-sessions__children">
                    {project.entries.map((entry) => (
                      <FavoriteSessionRow
                        key={entry.item.sessionId}
                        item={entry.item}
                        selected={entry.item.sessionId === selectedId}
                        selectedRef={entry.item.sessionId === selectedId ? selectedElement : undefined}
                        busy={busyId === entry.item.sessionId}
                        now={now}
                        onSelect={() => onSelect(entry.item.sessionId)}
                        onOpen={(action) => onOpen(entry.item, action)}
                        onMenu={(position) => onMenu(entry.item, position)}
                      />
                    ))}
                  </div>
                )}
              </div>
            )
          })}
          {category.sessions.map((entry) => (
            <FavoriteSessionRow
              key={entry.item.sessionId}
              item={entry.item}
              selected={entry.item.sessionId === selectedId}
              selectedRef={entry.item.sessionId === selectedId ? selectedElement : undefined}
              busy={busyId === entry.item.sessionId}
              now={now}
              onSelect={() => onSelect(entry.item.sessionId)}
              onOpen={(action) => onOpen(entry.item, action)}
              onMenu={(position) => onMenu(entry.item, position)}
            />
          ))}
        </div>
      )}
    </div>
  )
}

function FavoriteSessionRow(props: {
  item: FavoriteSessionItem
  selected: boolean
  selectedRef?: React.RefObject<HTMLDivElement | null>
  busy: boolean
  now: number
  onSelect: () => void
  onOpen: (action: "rerun" | "fork") => void
  onMenu: (position: ContextMenuPosition) => void
}): React.JSX.Element
{
  const { item, selected, selectedRef, busy, now, onSelect, onOpen, onMenu } = props
  const agentLabel = AgentGlyph.nameOf(item.agentId)
  const agentLetter = AgentGlyph.markOf(item.agentId)
  const age = item.running ? null : SessionsFavoritesModel.ageLabel(item.endedAt, item.lastActivity, item.createdAt, now)
  return (
    <div
      ref={selectedRef}
      role="option"
      aria-selected={selected}
      data-favorite-session={item.sessionId}
      data-running={item.running}
      className={`jamat-sessions__row jamat-favorites-row${selected ? " jamat-favorites-row--selected" : ""}${
        item.running ? "" : " jamat-favorites-row--parked"}`}
      data-session-color={item.color ?? undefined}
      data-interactive="true"
      onMouseEnter={onSelect}
      onClick={(event) =>
      {
        if (event.target instanceof Element && event.target.closest("button")) return
        onSelect()
        onOpen("rerun")
      }}
      onContextMenu={(event) =>
      {
        event.preventDefault()
        onMenu({ x: event.clientX, y: event.clientY })
      }}
    >
      {item.running && item.glyph !== null
        ? (
          <span
            className={`jamat-sessions__glyph jamat-sessions__glyph--paint-${SessionNodeState.paintOf(item.glyph, item.marked)}`}
            title={SessionNodeState.glyphTitleOf(item.glyph, item.marked)}
            aria-label={SessionNodeState.glyphTitleOf(item.glyph, item.marked)}
          >
            <SignalGlyph glyph={SessionNodeState.characterOf(item.glyph, item.marked)} />
          </span>
        )
        : (
          <span className="jamat-favorites-row__parked-glyph" title="Not running" aria-label="Not running">
            <svg viewBox="0 0 10 10" width="9" height="9" aria-hidden="true">
              <circle cx="5" cy="5" r="3.6" fill="none" stroke="currentColor" strokeWidth="1.2" strokeDasharray="1.8 1.8" />
            </svg>
          </span>
        )}
      <span className="jamat-favorites-row__title" title={SessionTitle.displayOf(item.title)}>{SessionTitle.displayOf(item.title)}</span>
      {item.running && item.accountLabel !== undefined && (
        <span className="jamat-sessions__account">{item.accountLabel}</span>
      )}
      {!item.running && age !== null && (
        <span className="jamat-favorites-row__age" title={item.endedAt !== null ? `Ended ${new Date(item.endedAt).toLocaleString()}` : undefined}>
          {busy ? "…" : age}
        </span>
      )}
      {!item.running && (
        <span className="jamat-favorites-row__actions">
          <button
            type="button"
            className="jamat-favorites-row__action"
            disabled={busy}
            onClick={(event) => { event.stopPropagation(); onOpen("rerun") }}
          >
            Resume
          </button>
          <button
            type="button"
            className="jamat-favorites-row__action"
            disabled={busy}
            onClick={(event) => { event.stopPropagation(); onOpen("fork") }}
          >
            Fork
          </button>
        </span>
      )}
      <FavoriteAgentLetter agentId={item.agentId} label={agentLabel} letter={agentLetter} />
    </div>
  )
}

function FavoriteAgentLetter(props: { agentId: SessionAgentId; label: string; letter: string }): React.JSX.Element
{
  return (
    <span className="jamat-sessions__agent" data-agent={props.agentId} title={props.label} aria-label={props.label}>
      {props.letter}
    </span>
  )
}
