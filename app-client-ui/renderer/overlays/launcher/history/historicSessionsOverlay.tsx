import { useEffect, useMemo, useRef, useState } from "react"

import { SessionTitle } from "../../../../../lib-orchestrator/sessionManager/records/sessionTitle"
import type { SessionHistoryOpenSpec } from "../../../../../lib-orchestrator/sessionManager/sessionManagerApi.types"
import { ErrorText } from "../../../../shared/errorText"
import { SessionsGroupsState } from "../../../../shared/sessionsGroupsState"
import type { TerminalTarget } from "../../../../shared/terminalTarget"
import type { PanelOpenOutcome } from "../../../shell/appShell.types"
import { ContextMenu, type ContextMenuEntry, type ContextMenuPosition } from "../../../widgets/contextMenu"
import { AgentMemoryDialog } from "../../agentMemory/agentMemoryDialog"
import { HistoricSessionsEffects } from "./historicSessionsEffects"
import { HistoricSessionsModel, type HistoricSessionRow } from "./historicSessionsModel"
import "./history.css"

export function HistoricSessionsOverlay(props: {
  onOpenTerminal: (target: TerminalTarget, title: string) => Promise<PanelOpenOutcome>
  onClose: () => void
}): React.JSX.Element
{
  const [rows, setRows] = useState<HistoricSessionRow[]>([])
  const [query, setQuery] = useState("")
  const [range, setRange] = useState<typeof HistoricSessionsModel.rangesConst[number]>("7d")
  const [source, setSource] = useState<typeof HistoricSessionsModel.sourcesConst[number]>("AppJamat")
  const [displayedSource, setDisplayedSource] = useState(source)
  const [selectedKey, setSelectedKey] = useState<string | null>(null)
  const [action, setAction] = useState<NonNullable<SessionHistoryOpenSpec["action"]>>("rerun")
  const [loading, setLoading] = useState(true)
  const [progress, setProgress] = useState({ completed: 0, total: 0 })
  const [errors, setErrors] = useState<string[]>([])
  const [failure, setFailure] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [menu, setMenu] = useState<{ row: HistoricSessionRow; position: ContextMenuPosition } | null>(null)
  const [pruning, setPruning] = useState<HistoricSessionRow | null>(null)
  const [memoryOf, setMemoryOf] = useState<HistoricSessionRow | null>(null)
  const [notice, setNotice] = useState<string[]>([])
  const [favoriteIds, setFavoriteIds] = useState<ReadonlySet<string>>(() => new Set())
  const [effects] = useState(() => new HistoricSessionsEffects())
  const busyRef = useRef(false)
  const handedOff = useRef(false)
  const filter = useRef<HTMLInputElement>(null)
  const card = useRef<HTMLDivElement>(null)
  const selectedElement = useRef<HTMLDivElement>(null)
  const filtered = useMemo(() => HistoricSessionsModel.filtered(rows, query), [rows, query])
  const selected = filtered.find((row) => row.key === selectedKey) ?? filtered[0]
  const canOpen = selected !== undefined && !busy && !loading

  useEffect(() =>
  {
    const restore = document.activeElement
    filter.current?.focus()
    return () =>
    {
      if (!handedOff.current && restore instanceof HTMLElement) restore.focus()
    }
  }, [])

  useEffect(() =>
  {
    const loadFavorites = window.appClient?.state?.loadSessionFavorites
    if (typeof loadFavorites !== "function") return
    let active = true
    const refreshFavorites = (): void =>
    {
      void loadFavorites().then((answer) =>
      {
        if (!active || !answer.ok) return
        setFavoriteIds(new Set(answer.value
          .map((key) => SessionsGroupsState.sessionIdOf(key))
          .filter((id): id is string => id !== null)))
      }).catch(() => {})
    }
    const unsubscribe = window.appClient?.onSessionFavoritesChanged?.(refreshFavorites)
    refreshFavorites()
    return () => { active = false; unsubscribe?.() }
  }, [])

  useEffect(() =>
  {
    let active = true
    setLoading(true)
    setErrors([])
    setProgress({ completed: 0, total: 0 })
    void HistoricSessionsEffects.load(
      source,
      source === "Favorites" ? null : HistoricSessionsModel.lastUsedSince(range),
      () => active,
      (detail) => setErrors((current) => [...current, detail]),
      (completed, total) => setProgress({ completed, total }),
    ).then((loaded) =>
    {
      if (active) { setRows(loaded); setDisplayedSource(source) }
    }).catch((error: unknown) =>
    {
      if (active) { setRows([]); setErrors((current) => [...current, ErrorText.of(error)]) }
    }).finally(() => { if (active) setLoading(false) })
    return () => { active = false }
  }, [range, source])

  useEffect(() => { selectedElement.current?.scrollIntoView({ block: "nearest" }) }, [selected?.key])

  const close = (): void => { if (!busyRef.current) props.onClose() }
  const prune = async (row: HistoricSessionRow): Promise<void> =>
  {
    if (busyRef.current) return
    busyRef.current = true
    setBusy(true)
    setFailure(null)
    setNotice([])
    try
    {
      const answer = await HistoricSessionsEffects.prune(row)
      if (row.sessionId !== undefined && favoriteIds.has(row.sessionId))
        void window.appClient?.state?.setSessionFavorite?.(SessionsGroupsState.localSessionKeyOf(row.sessionId), false)
      setRows((current) => current.filter((one) => one.agentId !== row.agentId || one.nativeSessionId !== row.nativeSessionId))
      setNotice([`Purged ${row.label}: ${answer.erased.length} item(s) deleted.`,
        ...answer.leftovers.map((line) => `Left: ${line}`), ...answer.notes])
      setPruning(null)
    }
    catch (error)
    {
      setFailure(ErrorText.of(error))
    }
    finally
    {
      busyRef.current = false
      setBusy(false)
      filter.current?.focus()
    }
  }
  const toggleFavorite = async (row: HistoricSessionRow): Promise<void> =>
  {
    const sessionId = row.sessionId
    if (sessionId === undefined) return
    const next = !favoriteIds.has(sessionId)
    try
    {
      const answer = await window.appClient.state.setSessionFavorite(SessionsGroupsState.localSessionKeyOf(sessionId), next)
      if (!answer.ok) throw new Error(answer.error)
      if (!answer.value) throw new Error("The client state refused the write.")
      setFavoriteIds((current) =>
      {
        const updated = new Set(current)
        if (next) updated.add(sessionId)
        else updated.delete(sessionId)
        return updated
      })
      if (!next && displayedSource === "Favorites")
        setRows((current) => current.filter((one) => one.sessionId !== sessionId))
    }
    catch (error)
    {
      setFailure(ErrorText.of(error))
    }
  }
  const open = async (row = selected): Promise<void> =>
  {
    if (!row || busyRef.current || loading) return
    busyRef.current = true
    setSelectedKey(row.key)
    setBusy(true)
    setFailure(null)
    try
    {
      await effects.openRow(row, action, props.onOpenTerminal)
      handedOff.current = true
      props.onClose()
    }
    catch (error)
    {
      setFailure(ErrorText.of(error))
    }
    finally
    {
      busyRef.current = false
      setBusy(false)
    }
  }

  return (
    <div className="jamat-launcher" onMouseDown={(event) => { if (event.target === event.currentTarget) close() }}>
      <div className="jamat-launcher__card jamat-launcher__card--wide jamat-launcher-history" role="dialog"
        aria-modal="true" aria-label="Historic sessions" ref={card} onKeyDown={(event) =>
        {
          if (event.nativeEvent.isComposing || event.ctrlKey || event.altKey || event.metaKey) return
          // The menu and the question are dismissed first; the card closes on the Escape after them.
          if (event.key === "Escape")
          {
            event.preventDefault()
            event.stopPropagation()
            if (menu !== null) setMenu(null)
            else if (pruning !== null) { if (!busy) setPruning(null) }
            else close()
          }
          else if (event.key === "ArrowDown" || event.key === "ArrowUp")
          {
            event.preventDefault()
            if (busy || effects.hasStarted()) return
            const index = filtered.findIndex((row) => row.key === selected?.key)
            const next = Math.max(0, Math.min(filtered.length - 1, index + (event.key === "ArrowDown" ? 1 : -1)))
            setSelectedKey(filtered[next]?.key ?? null)
          }
          else if (event.key === "Enter" && !(event.target instanceof HTMLButtonElement))
          {
            event.preventDefault()
            void open()
          }
          else if (event.key === "Tab")
          {
            const controls = Array.from(card.current?.querySelectorAll<HTMLElement>("input:not(:disabled),button:not(:disabled)") ?? [])
            const index = controls.indexOf(document.activeElement as HTMLElement)
            event.preventDefault()
            controls[(index + (event.shiftKey ? -1 : 1) + controls.length) % controls.length]?.focus()
          }
        }}>
        <header className="jamat-launcher__head">
          <span className="jamat-launcher__title">Historic sessions</span>
          <span className="jamat-launcher-history__count">{filtered.length} / {rows.length}</span>
          <button className="jamat-launcher__close" type="button" aria-label="Close Historic sessions" disabled={busy} onClick={close}>×</button>
        </header>
        <div className="jamat-launcher-history__toolbar">
          <input ref={filter} aria-label="Filter historic sessions" placeholder="Filter by root, directory, session, model or id…"
            value={query} disabled={busy || effects.hasStarted()} role="combobox" aria-expanded="true" aria-controls="historic-sessions-list"
            aria-autocomplete="list" aria-activedescendant={selected ? `historic-session-${filtered.indexOf(selected)}` : undefined}
            onChange={(event) => { setQuery(event.target.value); setSelectedKey(null) }} />
          <div className="jamat-launcher-history__actions" role="group" aria-label="History source" title="AppJamat reads saved session records; All includes external Claude, Codex and Antigravity history; Favorites lists ended favorite sessions">
            {HistoricSessionsModel.sourcesConst.map((value) => (
              <button key={value} type="button" aria-pressed={source === value} disabled={busy || effects.hasStarted()}
                onClick={() =>
                {
                  if (value !== source) { setSource(value); setLoading(true) }
                  filter.current?.focus()
                }}>{HistoricSessionsModel.sourceLabelOf(value)}</button>
            ))}
          </div>
          <div className="jamat-launcher-history__actions" role="group" aria-label="Last used range" title={source === "Favorites" ? "Favorites are never cut by age" : "Filter by last use; 1m is 30 days"}>
            {HistoricSessionsModel.rangesConst.map((value) => (
              <button key={value} type="button" aria-pressed={range === value} disabled={busy || effects.hasStarted() || source === "Favorites"}
                onClick={() =>
                {
                  if (value !== range) { setRange(value); setLoading(true) }
                  filter.current?.focus()
                }}>{value}</button>
            ))}
          </div>
          <div className="jamat-launcher-history__actions" role="group" aria-label="Session action">
            <button type="button" aria-pressed={action === "rerun"} disabled={busy || effects.hasStarted()}
              onClick={() => { setAction("rerun"); filter.current?.focus() }}>Re-run</button>
            <button type="button" aria-pressed={action === "fork"} disabled={busy || effects.hasStarted()}
              onClick={() => { setAction("fork"); filter.current?.focus() }}>Fork</button>
          </div>
        </div>
        {errors.length > 0 && <div className="jamat-launcher-history__errors" role="status">{errors.map((error, i) => <p key={i}>{error}</p>)}</div>}
        <div className="jamat-launcher-history__table">
          <div className="jamat-launcher-history__columns" aria-hidden="true">
            <span>Root</span><span>Directory</span><span>Session</span><span>Model</span><span>Created</span><span>Last used</span><span>Ended ↓</span>
          </div>
          <div className="jamat-launcher-history__list" id="historic-sessions-list" role="listbox" aria-label="Historic sessions" aria-busy={loading}>
            {filtered.map((row, index) => (
              <div key={row.key} id={`historic-session-${index}`} ref={row === selected ? selectedElement : undefined}
                role="option" aria-selected={row === selected}
                className={`jamat-launcher-history__row${row === selected ? " jamat-launcher-history__row--selected" : ""}`}
                onClick={() => { if (!busy && !effects.hasStarted()) setSelectedKey(row.key) }}
                onDoubleClick={() => { if (!effects.hasStarted()) void open(row) }}
                onContextMenu={(event) =>
                {
                  event.preventDefault()
                  if (busy || effects.hasStarted()) return
                  setSelectedKey(row.key)
                  setMenu({ row, position: { x: event.clientX, y: event.clientY } })
                }}>
                <span title={row.root.path}>{row.root.label}</span>
                <span title={row.project.path}>{row.project.name}</span>
                {/* The id on the hover, because it is what a search by id was typed from: a row
                    found that way has to be confirmable as the right one without opening it. */}
                <span title={`${SessionTitle.displayOf(row.label)}\n${row.nativeSessionId}`}>
                  {row.sessionId !== undefined && favoriteIds.has(row.sessionId) && <span className="jamat-launcher-history__star" aria-label="Favorite">★ </span>}
                  {SessionTitle.displayOf(row.label)}
                </span>
                <span title={displayedSource === "AppJamat" || displayedSource === "Favorites" ? `Model saved at launch: ${row.model ?? "Unknown"}` : row.model ?? "Model was not recorded"}>{row.model ?? "Unknown"}<small>{row.agentId === "claude" ? "Claude" : row.agentId === "codex" ? "Codex" : "Antigravity"}</small></span>
                <time dateTime={new Date(row.createdAt).toISOString()}>{row.createdLabel}</time>
                <time dateTime={row.lastActivity === null ? undefined : new Date(row.lastActivity).toISOString()} title={displayedSource === "AppJamat" || displayedSource === "Favorites" ? row.lastActivity === null ? "User input time was not recorded; filtered by end or creation time." : "Last user input recorded by AppJamat" : "Transcript last modified"}>{row.lastUsedLabel}</time>
                <time dateTime={row.endedInstant === null ? undefined : new Date(row.endedInstant).toISOString()} title={row.endedTitle}>{row.endedLabel}</time>
              </div>
            ))}
            {filtered.length === 0 && <p className="jamat-launcher-history__empty">{loading ? "Loading sessions…" : rows.length === 0 ? displayedSource === "Favorites" ? "No ended favorite sessions yet." : displayedSource === "AppJamat" && range !== "all" ? "No sessions found in this time range. Choose a wider range or all." : "No historic sessions found." : "No sessions match this filter."}</p>}
          </div>
        </div>
        {failure && <p className="jamat-launcher__error" role="alert">{failure}</p>}
        {notice.length > 0 && <div className="jamat-launcher-history__notice" role="status">{notice.map((line, i) => <p key={i}>{line}</p>)}</div>}
        {pruning !== null && <div className="jamat-launcher-history__prune" role="alertdialog" aria-label="Purge session">
          <span>Purge <strong>{SessionTitle.displayOf(pruning.label)}</strong>? Its transcript, prompt history and Jamat records are deleted from this computer for good.</span>
          <button type="button" className="jamat-launcher-history__danger" disabled={busy} onClick={() => { void prune(pruning) }}>{busy ? "Purging…" : "Purge"}</button>
          <button type="button" disabled={busy} onClick={() => { setPruning(null); filter.current?.focus() }}>Cancel</button>
        </div>}
        {menu !== null && <ContextMenu position={menu.position} ariaLabel="Historic session actions" className="jamat-tab-menu"
          items={(() =>
          {
            const top: ContextMenuEntry[] = [
              ...(menu.row.sessionId === undefined ? [] : [{
                key: "favorite",
                label: favoriteIds.has(menu.row.sessionId) ? "★ Remove from favorites" : "★ Add to favorites",
                onSelect: () => { void toggleFavorite(menu.row) },
              }]),
              ...(menu.row.nativeSessionId.length === 0 ? [] : [{ key: "memory", label: "Memory files…", onSelect: () => setMemoryOf(menu.row) }]),
            ]
            const bottom: ContextMenuEntry[] = menu.row.nativeSessionId.length === 0
              ? []
              : [{ key: "prune", label: "Purge session…", title: "Permanently deletes the transcript, prompt history and Jamat records of this conversation from this computer", onSelect: () => setPruning(menu.row) }]
            return top.length > 0 && bottom.length > 0
              ? [...top, { kind: "separator" as const, key: "prune-separator" }, ...bottom]
              : [...top, ...bottom]
          })()}
          onClose={() => setMenu(null)} />}
        {memoryOf !== null && <AgentMemoryDialog key={memoryOf.key} initialSession={memoryOf.key}
          sessions={[{ key: memoryOf.key, label: memoryOf.label,
            target: { agentId: memoryOf.agentId, projectPath: memoryOf.project.path, nativeSessionId: memoryOf.nativeSessionId } }]}
          onClose={() => { setMemoryOf(null); filter.current?.focus() }} />}
        <footer className="jamat-launcher__foot">
          <span role="status">{loading ? progress.total > 0 ? `Loading history… (${progress.completed}/${progress.total} projects)` : "Loading history…" : "↑ ↓ Select · Enter Open · Esc Close"}</span>
          <button type="button" className="jamat-launcher-history__submit" disabled={!canOpen} onClick={() => { void open() }}>
            {busy ? "Opening…" : effects.hasStarted() ? "Open started session" : action === "rerun" ? "Re-run session" : "Fork session"}
          </button>
        </footer>
      </div>
    </div>
  )
}
