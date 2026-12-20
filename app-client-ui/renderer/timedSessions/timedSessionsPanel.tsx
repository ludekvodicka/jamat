import { useCallback, useEffect, useMemo, useState } from "react"
import type { DockviewPanelApi } from "dockview"
import type { AccountView } from "../../../lib-orchestrator/agentAccounts/agentAccountsApi.types"
import type { SessionGroupDefinition } from "../../../lib-orchestrator/clientApi/sessionsGroupsState"
import type { RemoteControlAgentsDto } from "../../../lib-orchestrator/remoteControl/remoteControlApi.types"
import type {
  TimedSessionDraft,
  TimedSessionRunRecord,
  TimedSessionsListView,
  TimedSessionView,
} from "../../../lib-orchestrator/timedSessions/timedSessionsApi.types"
import { AppControl } from "../ipc/appControl"
import { IpcSnapshotReader } from "../ipc/ipcSnapshotReader"
import { TimedSessionEditor, type TimedProjectOption } from "./timedSessionEditor"
import { TimedSessionsModel, type TimedEditorState } from "./timedSessionsModel"
import type { TimedSessionsSelectionStore } from "./timedSessionsSelectionStore"
import "./timedSessionsPanel.css"

export interface TimedSessionsPanelProps {
  api?: Pick<DockviewPanelApi, "isVisible" | "onDidVisibilityChange">
  selectionStore?: TimedSessionsSelectionStore
  onOpenHistoricSessions?: () => void
}

export function TimedSessionsPanel(props: TimedSessionsPanelProps): React.JSX.Element
{
  const { api, selectionStore, onOpenHistoricSessions } = props
  const [visible, setVisible] = useState(api?.isVisible ?? true)
  const [snapshot, setSnapshot] = useState<TimedSessionsListView | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [filterText, setFilterText] = useState("")
  const [projectFilter, setProjectFilter] = useState("")
  const [editor, setEditor] = useState<TimedEditorState | null>(null)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [actionMessage, setActionMessage] = useState<string | null>(null)
  const [history, setHistory] = useState<readonly TimedSessionRunRecord[]>([])
  const [dismissedCatchUpAt, setDismissedCatchUpAt] = useState<string | null>(null)

  // Catalog metadata loaded for editor pickers
  const [projects, setProjects] = useState<readonly TimedProjectOption[]>([])
  const [agents, setAgents] = useState<RemoteControlAgentsDto | null>(null)
  const [accounts, setAccounts] = useState<readonly AccountView[]>([])
  const [groups, setGroups] = useState<readonly SessionGroupDefinition[]>([])

  useEffect(() =>
  {
    if (!api) return
    setVisible(api.isVisible)
    const subscription = api.onDidVisibilityChange((event) => setVisible(event.isVisible))
    return () => subscription.dispose()
  }, [api])

  useEffect(() =>
  {
    if (!visible) return undefined
    return new IpcSnapshotReader({
      subject: "Timed sessions",
      read: () => AppControl.value("timedSessions.list", {}),
      subscribe: (changed) => window.appClient.onTimedSessionsChanged(changed),
      reportError: (message) => console.error(message),
    }, setSnapshot, setError).start()
  }, [visible])

  // Consume external selection intents (e.g. Sessions tree -> Open schedule…)
  useEffect(() =>
  {
    if (!selectionStore) return
    const pending = selectionStore.take()
    if (pending !== null)
    {
      setSelectedId(pending)
      setEditor(null)
    }
    return selectionStore.subscribe((scheduleId) =>
    {
      setSelectedId(scheduleId)
      setEditor(null)
    })
  }, [selectionStore])

  // Load projects, agents, accounts, groups once visible (for editor + account labels)
  useEffect(() =>
  {
    if (!visible) return
    let active = true
    void Promise.all([
      AppControl.value("projects.list", {}),
      AppControl.value("agents.describe", {}),
      AppControl.value("accounts.list", {}),
      AppControl.value("sessionGroups.list", {}),
    ]).then(([projRes, agentsRes, accountsRes, groupsRes]) =>
    {
      if (!active) return
      if (projRes.ok)
      {
        const flat: TimedProjectOption[] = []
        for (const cat of projRes.value.categories)
          if (cat.listing.ok)
            for (const proj of cat.listing.value.projects)
              flat.push({ categoryId: cat.category.id, categoryName: cat.category.label, projectName: proj.name, projectPath: proj.path })
        setProjects(flat)
      }
      if (agentsRes.ok) setAgents(agentsRes.value)
      if (accountsRes.ok) setAccounts(accountsRes.value)
      if (groupsRes.ok) setGroups(groupsRes.value)
    })
    return () => { active = false }
  }, [visible])

  const schedules = snapshot?.schedules ?? []
  const filtered = useMemo(
    () => TimedSessionsModel.filterViews(schedules, filterText, projectFilter),
    [schedules, filterText, projectFilter],
  )

  const selected: TimedSessionView | null = useMemo(() =>
  {
    if (selectedId !== null)
    {
      const found = schedules.find((entry) => entry.schedule.id === selectedId)
      if (found) return found
    }
    return filtered[0] ?? schedules[0] ?? null
  }, [schedules, filtered, selectedId])

  const selectedScheduleId = selected?.schedule.id ?? null

  useEffect(() =>
  {
    if (!visible || selectedScheduleId === null)
    {
      setHistory([])
      return
    }
    let active = true
    void AppControl.value("timedSessions.history", { scheduleId: selectedScheduleId, limit: 20 }).then((res) =>
    {
      if (active && res.ok) setHistory(res.value.runs)
    })
    return () => { active = false }
  }, [visible, selectedScheduleId, snapshot?.revision])

  const projectFilterOptions = useMemo(() =>
  {
    const seen = new Map<string, string>()
    for (const view of schedules)
    {
      const key = TimedSessionsModel.projectFilterKeyOf(view.schedule.target)
      if (!seen.has(key)) seen.set(key, TimedSessionsModel.targetDisplayOf(view.schedule.target))
    }
    return [...seen.entries()].sort((a, b) => a[1].localeCompare(b[1]))
  }, [schedules])

  const activeCount = schedules.filter((entry) => entry.schedule.enabled).length
  const pausedCount = schedules.length - activeCount
  const nextGlobal = TimedSessionsModel.nextGlobalFire(schedules, snapshot?.pausedAll ?? false)

  const handleTogglePausedAll = useCallback(async (): Promise<void> =>
  {
    if (!snapshot) return
    setActionMessage(null)
    const res = await AppControl.call("timedSessions.setEnabled", { pausedAll: !snapshot.pausedAll })
    if (!res.ok) setActionMessage(res.error)
    else if (!res.value.ok) setActionMessage(res.value.error.detail)
    else setSnapshot(res.value.value)
  }, [snapshot])

  const handleToggleSchedule = useCallback(async (scheduleId: string, enabled: boolean): Promise<void> =>
  {
    setActionMessage(null)
    const res = await AppControl.call("timedSessions.setEnabled", { scheduleId, enabled })
    if (!res.ok) setActionMessage(res.error)
    else if (!res.value.ok) setActionMessage(res.value.error.detail)
    else setSnapshot(res.value.value)
  }, [])

  const handleRunNow = useCallback(async (scheduleId: string): Promise<void> =>
  {
    setActionMessage(null)
    const res = await AppControl.call("timedSessions.runNow", { scheduleId })
    if (!res.ok) setActionMessage(res.error)
    else if (!res.value.ok) setActionMessage(`Launch failed: ${res.value.error.detail}`)
    else setActionMessage(`Started session ${res.value.value.run.sessionTitle ?? res.value.value.run.sessionId ?? ""}`)
  }, [])

  const handleDelete = useCallback(async (view: TimedSessionView): Promise<void> =>
  {
    const confirmed = await window.appClient.dialog.confirm(
      `Delete timed session "${view.schedule.name}"?`,
      "Future scheduled runs will stop. Any sessions already running will stay open.",
    )
    if (!confirmed.ok || !confirmed.value) return
    setActionMessage(null)
    const res = await AppControl.call("timedSessions.delete", { scheduleId: view.schedule.id })
    if (!res.ok) setActionMessage(res.error)
    else if (!res.value.ok) setActionMessage(res.value.error.detail)
    else
    {
      if (selectedId === view.schedule.id) setSelectedId(null)
      setEditor(null)
    }
  }, [selectedId])

  const handleSave = useCallback(async (draft: TimedSessionDraft, runNow: boolean): Promise<void> =>
  {
    if (!editor) return
    setSaving(true)
    setSaveError(null)
    setActionMessage(null)
    try
    {
      const res = editor.mode === "edit" && editor.editingScheduleId
        ? await AppControl.call("timedSessions.update", { scheduleId: editor.editingScheduleId, schedule: draft })
        : await AppControl.call("timedSessions.create", { schedule: draft })
      if (!res.ok)
      {
        setSaveError(res.error)
        return
      }
      if (!res.value.ok)
      {
        setSaveError(res.value.error.detail)
        return
      }
      const savedId = res.value.value.schedule.id
      setSelectedId(savedId)
      setEditor(null)
      if (runNow)
        await handleRunNow(savedId)
    }
    finally
    {
      setSaving(false)
    }
  }, [editor, handleRunNow])

  const handleOpenSession = useCallback(async (sessionId: string): Promise<void> =>
  {
    setActionMessage(null)
    const opened = await AppControl.call("tabs.open", { session: { kind: "sessionId", sessionId } })
    if (!opened.ok)
    {
      if (onOpenHistoricSessions) onOpenHistoricSessions()
      else setActionMessage(opened.error)
      return
    }
    if (opened.value.ok) return
    if (onOpenHistoricSessions) onOpenHistoricSessions()
    else setActionMessage(opened.value.error.detail)
  }, [onOpenHistoricSessions])

  const accountLabelOf = (view: TimedSessionView): string =>
  {
    const acc = view.schedule.launch.account
    if (!acc || acc.mode === "default") return "Default"
    if (acc.mode === "auto") return "Auto (broker)"
    const found = accounts.find((entry) => entry.agentId === view.schedule.launch.agentId && entry.accountId === acc.accountId)
    return found?.label ?? acc.accountId
  }

  const catchUpNotice = snapshot?.lastCatchUpNotice && snapshot.lastCatchUpNotice.at !== dismissedCatchUpAt
    ? snapshot.lastCatchUpNotice
    : null

  return (
    <main className="jamat-timed">
      <header className="jamat-timed__header">
        <div className="jamat-timed__header-left">
          <h1 className="jamat-timed__title">Timed sessions</h1>
          {snapshot?.pausedAll ? (
            <span className="jamat-timed__pill jamat-timed__pill--warn">All paused</span>
          ) : (
            <>
              <span className="jamat-timed__pill jamat-timed__pill--ok">{activeCount} active</span>
              {pausedCount > 0 && (
                <span className="jamat-timed__pill jamat-timed__pill--warn">{pausedCount} paused</span>
              )}
            </>
          )}
          {nextGlobal && (
            <span className="jamat-timed__next-fire">
              Next fire: {TimedSessionsModel.formatDateTime(nextGlobal.iso)} ({TimedSessionsModel.formatRelativeCountdown(nextGlobal.iso)})
            </span>
          )}
        </div>
        <div className="jamat-timed__header-actions">
          <button
            type="button"
            className="jamat-timed__btn"
            disabled={!snapshot}
            onClick={() => void handleTogglePausedAll()}
          >
            {snapshot?.pausedAll ? "Resume all" : "Pause all"}
          </button>
          <button
            type="button"
            className="jamat-timed__btn jamat-timed__btn--primary"
            onClick={() =>
            {
              setSaveError(null)
              setEditor(TimedSessionsModel.emptyEditor(projects[0]))
            }}
          >
            + New schedule
          </button>
        </div>
      </header>

      {error && <div role="alert" className="jamat-timed__alert">{error}</div>}
      {actionMessage && <div role="status" className="jamat-timed__status-banner">{actionMessage}</div>}

      {catchUpNotice && (
        <div className="jamat-timed__catchup" role="status">
          <div>
            <div className="jamat-timed__catchup-kicker">CATCH-UP ON WAKE</div>
            <div className="jamat-timed__catchup-title">
              {catchUpNotice.runs.length} missed {catchUpNotice.runs.length === 1 ? "schedule" : "schedules"} fired on wake
            </div>
            <div className="jamat-timed__mono-muted">
              {catchUpNotice.runs.map((run) => `${run.scheduleName} (${run.sessionTitle ?? run.sessionId ?? "started"})`).join(" · ")}
            </div>
          </div>
          <button
            type="button"
            className="jamat-timed__btn"
            onClick={() => setDismissedCatchUpAt(catchUpNotice.at)}
          >Dismiss</button>
        </div>
      )}

      {!snapshot && !error && <p role="status" className="jamat-timed__loading">Loading timed sessions…</p>}

      {snapshot && (
        <div className="jamat-timed__body">
          {/* LEFT MASTER LIST */}
          <aside className="jamat-timed__list-pane" aria-label="Timed schedules">
            <div className="jamat-timed__filters">
              <input
                type="search"
                aria-label="Filter schedules"
                className="jamat-timed__input"
                placeholder="Filter by name, project or agent…"
                value={filterText}
                onChange={(event) => setFilterText(event.target.value)}
              />
              <select
                aria-label="Filter by project"
                className="jamat-timed__select jamat-timed__project-filter"
                value={projectFilter}
                onChange={(event) => setProjectFilter(event.target.value)}
              >
                <option value="">All projects</option>
                {projectFilterOptions.map(([key, label]) => (
                  <option key={key} value={key}>{label}</option>
                ))}
              </select>
            </div>

            {schedules.length === 0 ? (
              <div className="jamat-timed__empty-card">
                <div className="jamat-timed__section-label">EMPTY STATE</div>
                <div className="jamat-timed__empty-title">No timed sessions yet</div>
                <p className="jamat-timed__empty-copy">Create one here or ask any agent in a session:</p>
                <code className="jamat-timed__empty-quote">"Schedule this workflow every weekday at 7:30"</code>
              </div>
            ) : filtered.length === 0 ? (
              <p className="jamat-timed__loading">No schedules match the current filter.</p>
            ) : (
              <ul className="jamat-timed__cards">
                {filtered.map((view) =>
                {
                  const isSelected = editor === null && selected?.schedule.id === view.schedule.id
                  const isFailed = view.waiting === null && view.lastRun?.status === "failed"
                  return (
                    <li key={view.schedule.id}>
                      <div
                        role="button"
                        tabIndex={0}
                        aria-current={isSelected ? "true" : undefined}
                        className={`jamat-timed__card${isSelected ? " jamat-timed__card--selected" : ""}${!view.schedule.enabled ? " jamat-timed__card--paused" : ""}${isFailed ? " jamat-timed__card--failed" : ""}`}
                        onClick={() => { setSelectedId(view.schedule.id); setEditor(null) }}
                        onKeyDown={(event) =>
                        {
                          if (event.key === "Enter" || event.key === " ")
                          {
                            event.preventDefault()
                            setSelectedId(view.schedule.id)
                            setEditor(null)
                          }
                        }}
                      >
                        <div className="jamat-timed__card-top">
                          <span className="jamat-timed__card-name">{view.schedule.name}</span>
                          <button
                            type="button"
                            role="switch"
                            aria-checked={view.schedule.enabled}
                            aria-label={`Toggle ${view.schedule.name}`}
                            className={`jamat-timed__switch${view.schedule.enabled ? " jamat-timed__switch--on" : ""}`}
                            onClick={(event) =>
                            {
                              event.stopPropagation()
                              void handleToggleSchedule(view.schedule.id, !view.schedule.enabled)
                            }}
                          >
                            <span className="jamat-timed__switch-knob" />
                          </button>
                        </div>

                        <div className="jamat-timed__card-project">
                          {TimedSessionsModel.targetDisplayOf(view.schedule.target)}
                        </div>

                        <div className="jamat-timed__card-badges">
                          <span className={`jamat-timed__chip${view.schedule.schedule.kind === "once" ? " jamat-timed__chip--accent" : ""}`}>
                            {view.summary}
                          </span>
                          <span className="jamat-timed__chip">
                            {view.schedule.launch.agentId}
                            {view.schedule.launch.model ? ` · ${view.schedule.launch.model}` : ""}
                            {" · "}
                            {view.schedule.isolation.mode.toUpperCase()}
                          </span>
                        </div>

                        <div className="jamat-timed__card-foot">
                          <span className={`jamat-timed__last-status${isFailed ? " jamat-timed__last-status--error" : view.waiting !== null || view.lastRun?.status === "skipped" || !view.schedule.enabled ? " jamat-timed__last-status--warn" : view.lastRun?.status === "started" ? " jamat-timed__last-status--ok" : ""}`}>
                            {!view.schedule.enabled
                              ? `⏸ Paused${view.lastRun ? ` · Last: ${view.lastRun.status}` : ""}`
                              : view.waiting !== null
                                ? `⏳ Waiting for the Host: ${view.waiting.reason}`
                              : view.lastRun === null
                                ? `○ Not run yet${view.schedule.schedule.kind === "once" ? " · auto-disables after fire" : ""}`
                                : view.lastRun.status === "started"
                                  ? `● Last: ${TimedSessionsModel.formatCompactTime(view.lastRun.at)} (${view.lastRun.sessionTitle ?? view.lastRun.sessionId ?? "started"})`
                                  : view.lastRun.status === "failed"
                                    ? `✕ Failed: ${view.lastRun.reason ?? "launch failed"}`
                                    : `● Skipped: ${view.lastRun.reason ?? "skipped"}`}
                          </span>
                          {view.schedule.origin?.kind === "cli" && (
                            <span className="jamat-timed__origin-tag">CLI</span>
                          )}
                        </div>
                      </div>
                    </li>
                  )
                })}
              </ul>
            )}
          </aside>

          {/* RIGHT DETAIL OR EDITOR PANE */}
          <div className="jamat-timed__detail-pane">
            {editor !== null ? (
              <TimedSessionEditor
                initial={editor}
                localTimezone={snapshot.localTimezone}
                projects={projects}
                agents={agents}
                accounts={accounts}
                groups={groups}
                saving={saving}
                saveError={saveError}
                onCancel={() => { setEditor(null); setSaveError(null) }}
                onSave={(draft, runNow) => void handleSave(draft, runNow)}
              />
            ) : selected === null ? (
              <div className="jamat-timed__empty-detail">
                Select a schedule or click <strong>+ New schedule</strong> to create one.
              </div>
            ) : (
              <section className="jamat-timed__detail" aria-label="Schedule details">
                <header className="jamat-timed__detail-header">
                  <div>
                    <h2 className="jamat-timed__detail-title">{selected.schedule.name}</h2>
                    <div className="jamat-timed__mono-muted">
                      id: {selected.schedule.id}
                      {selected.schedule.origin && (
                        <>
                          {" · created via "}
                          {selected.schedule.origin.kind.toUpperCase()}
                          {selected.schedule.origin.sessionId ? ` (session ${selected.schedule.origin.sessionId})` : ""}
                        </>
                      )}
                    </div>
                  </div>
                  <div className="jamat-timed__detail-actions">
                    <button
                      type="button"
                      className="jamat-timed__btn jamat-timed__btn--ok"
                      onClick={() => void handleRunNow(selected.schedule.id)}
                    >▶ Run now</button>
                    <button
                      type="button"
                      className="jamat-timed__btn"
                      onClick={() =>
                      {
                        setSaveError(null)
                        setEditor(TimedSessionsModel.editorFromSchedule(selected.schedule, "edit"))
                      }}
                    >Edit</button>
                    <button
                      type="button"
                      className="jamat-timed__btn"
                      onClick={() =>
                      {
                        setSaveError(null)
                        setEditor(TimedSessionsModel.editorFromSchedule(selected.schedule, "clone"))
                      }}
                    >Clone</button>
                    <button
                      type="button"
                      className="jamat-timed__btn jamat-timed__btn--danger"
                      onClick={() => void handleDelete(selected)}
                    >Delete</button>
                  </div>
                </header>

                {selected.waiting !== null && (
                  <div className="jamat-timed__alert jamat-timed__alert--wait" role="status">
                    Run due {TimedSessionsModel.formatDateTime(selected.waiting.scheduledFor)} waits for the Host and is
                    retried automatically: {selected.waiting.reason}
                  </div>
                )}

                {selected.waiting === null && selected.lastRun?.status === "failed" && (
                  <div className="jamat-timed__failed-card" role="alert">
                    <div className="jamat-timed__failed-kicker">LAUNCH FAILED</div>
                    <div className="jamat-timed__failed-reason">{selected.lastRun.reason ?? "Launch refused"}</div>
                    <div className="jamat-timed__failed-actions">
                      <button
                        type="button"
                        className="jamat-timed__btn"
                        onClick={() =>
                        {
                          setSaveError(null)
                          setEditor(TimedSessionsModel.editorFromSchedule(selected.schedule, "edit"))
                        }}
                      >Edit rule</button>
                      <button
                        type="button"
                        className="jamat-timed__btn jamat-timed__btn--accent"
                        onClick={() => void handleRunNow(selected.schedule.id)}
                      >Retry now</button>
                    </div>
                  </div>
                )}

                {/* SCHEDULE + UPCOMING RUNS */}
                <div className="jamat-timed__info-card jamat-timed__schedule-card">
                  <div className="jamat-timed__schedule-left">
                    <div className="jamat-timed__section-label">SCHEDULE</div>
                    <div className="jamat-timed__schedule-summary">{selected.summary}</div>
                    <div className="jamat-timed__mono-muted">
                      {selected.normalizedCron ? `cron: ${selected.normalizedCron} · ` : ""}
                      {selected.resolvedTimezone}
                      {selected.schedule.timezone === "local" ? " (local)" : ""}
                    </div>
                  </div>
                  <div className="jamat-timed__schedule-right">
                    <div className="jamat-timed__section-label">UPCOMING RUNS</div>
                    {!selected.schedule.enabled ? (
                      <div className="jamat-timed__mono-muted">Schedule is paused</div>
                    ) : selected.upcoming.length === 0 ? (
                      <div className="jamat-timed__mono-muted">No upcoming runs</div>
                    ) : (
                      <ol className="jamat-timed__upcoming-list">
                        {selected.upcoming.slice(0, 3).map((iso) => (
                          <li key={iso}>{TimedSessionsModel.formatDateTime(iso)}</li>
                        ))}
                      </ol>
                    )}
                  </div>
                </div>

                {/* METADATA GRID */}
                <div className="jamat-timed__info-card jamat-timed__meta-grid">
                  <div>
                    <div className="jamat-timed__section-label">PROJECT &amp; ISOLATION</div>
                    <div className="jamat-timed__meta-value">
                      <span>{TimedSessionsModel.targetDisplayOf(selected.schedule.target)}</span>
                      <span className="jamat-timed__chip">{selected.schedule.isolation.mode.toUpperCase()}</span>
                    </div>
                  </div>
                  <div>
                    <div className="jamat-timed__section-label">AGENT &amp; ACCOUNT</div>
                    <div className="jamat-timed__meta-value">
                      {selected.schedule.launch.agentId}
                      {selected.schedule.launch.model ? ` · ${selected.schedule.launch.model}` : ""}
                      {selected.schedule.launch.effort ? ` (${selected.schedule.launch.effort})` : ""}
                      {" · "}
                      {accountLabelOf(selected)}
                    </div>
                  </div>
                  <div>
                    <div className="jamat-timed__section-label">SESSION APPEARANCE</div>
                    <div className="jamat-timed__meta-value">
                      {selected.schedule.launch.color ?? "default color"}
                      {" · "}
                      {TimedSessionsModel.groupLabelOf(groups, selected.schedule.launch.groupId)}
                      {" · "}
                      {selected.schedule.launch.openTab ? "tab: auto-open" : "tab: background"}
                    </div>
                  </div>
                  <div>
                    <div className="jamat-timed__section-label">POLICIES</div>
                    <div className="jamat-timed__meta-value">
                      Overlap: {TimedSessionsModel.overlapLabelOf(selected.schedule.policies.onOverlap)}
                      {" · Missed: "}
                      {selected.schedule.policies.onMissed.mode === "skip"
                        ? "Skip"
                        : `Catch up ≤ ${Math.round(selected.schedule.policies.onMissed.maxWindowMinutes / 60)}h`}
                      {" · Auto close: "}
                      {selected.schedule.policies.autoClose === true ? "Allowed" : "Off"}
                    </div>
                  </div>
                </div>

                {/* PROMPT PREVIEW */}
                <div className="jamat-timed__block">
                  <div className="jamat-timed__section-label">INITIAL PROMPT</div>
                  <pre className="jamat-timed__prompt-box">{selected.schedule.launch.prompt}</pre>
                </div>

                {/* RECENT RUNS HISTORY */}
                <div className="jamat-timed__block">
                  <div className="jamat-timed__section-label">RECENT RUNS</div>
                  <div className="jamat-timed__info-card jamat-timed__history-card">
                    {history.length === 0 ? (
                      <div className="jamat-timed__mono-muted">No runs recorded yet.</div>
                    ) : (
                      <table className="jamat-timed__history-table">
                        <thead>
                          <tr>
                            <th>TIME</th>
                            <th>TRIGGER</th>
                            <th>STATUS</th>
                            <th>SESSION / DETAIL</th>
                          </tr>
                        </thead>
                        <tbody>
                          {history.map((run) => (
                            <tr key={run.runId}>
                              <td>{TimedSessionsModel.formatCompactTime(run.at)}</td>
                              <td className={run.trigger === "catch-up" ? "jamat-timed__trigger--catchup" : ""}>{run.trigger}</td>
                              <td>
                                {run.autoClosed ? (
                                  <span className="jamat-timed__run-pill jamat-timed__run-pill--closed">
                                    auto-closed
                                  </span>
                                ) : (
                                  <span className={`jamat-timed__run-pill jamat-timed__run-pill--${run.status}`}>
                                    {run.status}
                                  </span>
                                )}
                              </td>
                              <td>
                                {run.sessionId ? (
                                  <div className="jamat-timed__history-detail">
                                    <div className="jamat-timed__history-session-row">
                                      <button
                                        type="button"
                                        className="jamat-timed__session-link"
                                        onClick={() => void handleOpenSession(run.sessionId!)}
                                      >
                                        {run.sessionTitle ?? run.sessionId} →
                                      </button>
                                      {run.autoClosed && (
                                        <span className="jamat-timed__mono-muted">
                                          closed {TimedSessionsModel.formatCompactTime(run.autoClosed.at)}
                                        </span>
                                      )}
                                    </div>
                                    {run.autoClosed?.note && (
                                      <div className="jamat-timed__history-note">{run.autoClosed.note}</div>
                                    )}
                                  </div>
                                ) : (
                                  <span className="jamat-timed__mono-muted">{run.reason ?? "—"}</span>
                                )}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    )}
                  </div>
                </div>
              </section>
            )}
          </div>
        </div>
      )}
    </main>
  )
}
