import { useEffect, useState } from "react"
import type { AccountView } from "../../../lib-orchestrator/agentAccounts/agentAccountsApi.types"
import type { SessionGroupDefinition } from "../../../lib-orchestrator/clientApi/sessionsGroupsState"
import type { RemoteControlAgentsDto } from "../../../lib-orchestrator/remoteControl/remoteControlApi.types"
import type { SessionAgentId, SessionColorName } from "../../../lib-orchestrator/sessionManager/sessionManagerApi.types"
import type {
  TimedSchedulePreview,
  TimedScheduleSpec,
  TimedScheduleWeekday,
  TimedSessionDraft,
  TimedSessionOverlapPolicy,
} from "../../../lib-orchestrator/timedSessions/timedSessionsApi.types"
import { AppControl } from "../ipc/appControl"
import { TimedSessionsModel, type TimedEditorState } from "./timedSessionsModel"

export interface TimedProjectOption {
  categoryId: string
  categoryName: string
  projectName: string
  projectPath: string
}

export interface TimedSessionEditorProps {
  initial: TimedEditorState
  localTimezone: string
  projects: readonly TimedProjectOption[]
  agents: RemoteControlAgentsDto | null
  accounts: readonly AccountView[]
  groups: readonly SessionGroupDefinition[]
  saving: boolean
  saveError: string | null
  onCancel: () => void
  onSave: (draft: TimedSessionDraft, runNow: boolean) => void
}

const scheduleModesConst: readonly { kind: TimedScheduleSpec["kind"]; label: string }[] = [
  { kind: "daily", label: "Daily" },
  { kind: "weekly", label: "Weekly" },
  { kind: "monthly", label: "Monthly" },
  { kind: "interval", label: "Interval" },
  { kind: "once", label: "Once" },
  { kind: "cron", label: "Cron" },
]

export function TimedSessionEditor(props: TimedSessionEditorProps): React.JSX.Element
{
  const [state, setState] = useState<TimedEditorState>(props.initial)
  const [preview, setPreview] = useState<TimedSchedulePreview | null>(null)
  const [validationError, setValidationError] = useState<string | null>(null)

  useEffect(() => { setState(props.initial); setValidationError(null) }, [props.initial])

  const specJson = JSON.stringify(TimedSessionsModel.scheduleSpecOf(state))
  useEffect(() =>
  {
    let active = true
    const spec = JSON.parse(specJson) as TimedScheduleSpec
    void AppControl.value("timedSessions.preview", {
      schedule: spec,
      timezone: state.timezone || "local",
      count: 3,
    }).then((result) =>
    {
      if (!active) return
      if (result.ok) setPreview(result.value)
      else setPreview({ valid: false, error: result.error, normalizedCron: null, summary: "", resolvedTimezone: props.localTimezone, upcoming: [] })
    })
    return () => { active = false }
  }, [specJson, state.timezone, props.localTimezone])

  const agentCatalog = props.agents?.agents.find((entry) => entry.agentId === state.agentId)
  const modelOptions = agentCatalog?.models ?? []
  const selectedModel = modelOptions.find((entry) => entry.id === state.model)
  const effortOptions = selectedModel
    ? selectedModel.efforts
    : [...new Set(modelOptions.flatMap((entry) => entry.efforts))]
  const agentAccounts = props.accounts.filter((entry) => entry.agentId === state.agentId && entry.state === "active")

  const update = (patch: Partial<TimedEditorState>): void =>
  {
    setValidationError(null)
    setState((prev) => ({ ...prev, ...patch }))
  }

  const toggleWeekday = (day: TimedScheduleWeekday): void =>
  {
    const exists = state.weeklyDays.includes(day)
    const next = exists
      ? state.weeklyDays.filter((entry) => entry !== day)
      : [...state.weeklyDays, day].sort((a, b) => a - b)
    if (next.length > 0) update({ weeklyDays: next })
  }

  const pickDirectory = async (): Promise<void> =>
  {
    const picked = await window.appClient.dialog.pickDirectory("Select working folder for timed session")
    if (picked.ok && picked.value !== null)
      update({ targetMode: "adHoc", adHocPath: picked.value.path })
  }

  const handleSubmit = (runNow: boolean): void =>
  {
    const built = TimedSessionsModel.draftOf(state)
    if (!built.ok)
    {
      setValidationError(built.error)
      return
    }
    if (preview !== null && !preview.valid)
    {
      setValidationError(preview.error ?? "Schedule is invalid")
      return
    }
    props.onSave(built.draft, runNow)
  }

  return (
    <section className="jamat-timed__editor" aria-label={state.mode === "edit" ? "Edit timed session" : "New timed session"}>
      <header className="jamat-timed__editor-header">
        <div>
          <h2 className="jamat-timed__editor-title">
            {state.mode === "edit" ? "Edit timed session" : "New timed session"}
          </h2>
          {state.editingScheduleId && (
            <span className="jamat-timed__mono-muted">{state.editingScheduleId}</span>
          )}
        </div>
      </header>

      <div className="jamat-timed__editor-columns">
        {/* LEFT COLUMN: WHAT TO LAUNCH */}
        <div className="jamat-timed__editor-col">
          <div className="jamat-timed__section-label">WHAT TO LAUNCH</div>

          <label className="jamat-timed__field">
            <span className="jamat-timed__label">Name</span>
            <input
              type="text"
              className="jamat-timed__input"
              value={state.name}
              onChange={(event) => update({ name: event.target.value })}
              placeholder="Morning MHC security scan"
            />
          </label>

          <div className="jamat-timed__row">
            <div className="jamat-timed__field jamat-timed__field--grow">
              <div className="jamat-timed__label-bar">
                <span className="jamat-timed__label">Project</span>
                <button
                  type="button"
                  className="jamat-timed__link-btn"
                  onClick={() => update({ targetMode: state.targetMode === "project" ? "adHoc" : "project" })}
                >
                  {state.targetMode === "project" ? "Use folder…" : "Use catalog project"}
                </button>
              </div>
              {state.targetMode === "project" ? (
                <select
                  aria-label="Project"
                  className="jamat-timed__select"
                  value={state.projectKey}
                  onChange={(event) =>
                  {
                    const found = props.projects.find((item) =>
                      TimedSessionsModel.projectKeyOf(item.categoryId, item.projectPath) === event.target.value)
                    if (found)
                      update({ projectKey: event.target.value, categoryId: found.categoryId, projectPath: found.projectPath })
                    else
                      update({ projectKey: "", categoryId: "", projectPath: "" })
                  }}
                >
                  <option value="">Select project…</option>
                  {props.projects.map((item) =>
                  {
                    const key = TimedSessionsModel.projectKeyOf(item.categoryId, item.projectPath)
                    return <option key={key} value={key}>{item.categoryName} / {item.projectName}</option>
                  })}
                </select>
              ) : (
                <div className="jamat-timed__path-row">
                  <input
                    type="text"
                    aria-label="Folder path"
                    className="jamat-timed__input"
                    value={state.adHocPath}
                    onChange={(event) => update({ adHocPath: event.target.value })}
                    placeholder="D:/Work/..."
                  />
                  <button type="button" className="jamat-timed__btn" onClick={() => void pickDirectory()}>Browse…</button>
                </div>
              )}
            </div>

            <div className="jamat-timed__field">
              <span className="jamat-timed__label">Workspace</span>
              <div className="jamat-timed__segmented" role="group" aria-label="Workspace isolation">
                <button
                  type="button"
                  aria-pressed={state.isolationMode === "wc"}
                  className={`jamat-timed__seg-btn${state.isolationMode === "wc" ? " jamat-timed__seg-btn--active" : ""}`}
                  onClick={() => update({ isolationMode: "wc" })}
                >WC</button>
                <button
                  type="button"
                  aria-pressed={state.isolationMode === "wt"}
                  className={`jamat-timed__seg-btn${state.isolationMode === "wt" ? " jamat-timed__seg-btn--active" : ""}`}
                  onClick={() => update({ isolationMode: "wt" })}
                >WT</button>
              </div>
            </div>
          </div>

          {state.isolationMode === "wt" && (
            <label className="jamat-timed__field">
              <span className="jamat-timed__label">Worktree slug prefix</span>
              <input
                type="text"
                className="jamat-timed__input"
                value={state.slugPrefix}
                onChange={(event) => update({ slugPrefix: event.target.value })}
                placeholder="weekly-cve-audit"
              />
            </label>
          )}

          <div className="jamat-timed__grid-4">
            <label className="jamat-timed__field">
              <span className="jamat-timed__label">Agent</span>
              <select
                aria-label="Agent"
                className="jamat-timed__select"
                value={state.agentId}
                onChange={(event) =>
                {
                  const nextAgent = event.target.value as SessionAgentId
                  update({
                    agentId: nextAgent,
                    model: "",
                    effort: "",
                    accountMode: nextAgent !== "claude" && state.accountMode === "auto" ? "default" : state.accountMode,
                    accountId: "",
                  })
                }}
              >
                <option value="claude">Claude</option>
                <option value="codex">Codex</option>
                <option value="antigravity">Antigravity</option>
              </select>
            </label>

            <label className="jamat-timed__field">
              <span className="jamat-timed__label">Model</span>
              <select
                aria-label="Model"
                className="jamat-timed__select"
                value={state.model}
                onChange={(event) => update({ model: event.target.value, effort: "" })}
              >
                <option value="">Default</option>
                {modelOptions.map((item) => (
                  <option key={item.id} value={item.id}>{item.label}</option>
                ))}
              </select>
            </label>

            <label className="jamat-timed__field">
              <span className="jamat-timed__label">Effort</span>
              <select
                aria-label="Effort"
                className="jamat-timed__select"
                value={state.effort}
                disabled={effortOptions.length === 0}
                onChange={(event) => update({ effort: event.target.value })}
              >
                <option value="">Default</option>
                {effortOptions.map((level) => (
                  <option key={level} value={level}>{level}</option>
                ))}
              </select>
            </label>

            <label className="jamat-timed__field">
              <span className="jamat-timed__label">Account</span>
              <select
                aria-label="Account"
                className="jamat-timed__select"
                value={state.accountMode === "pinned" ? `pinned:${state.accountId}` : state.accountMode}
                onChange={(event) =>
                {
                  const value = event.target.value
                  if (value === "default" || value === "auto")
                    update({ accountMode: value, accountId: "" })
                  else if (value.startsWith("pinned:"))
                    update({ accountMode: "pinned", accountId: value.slice("pinned:".length) })
                }}
              >
                <option value="default">Default</option>
                {state.agentId === "claude" && <option value="auto">Auto (broker)</option>}
                {agentAccounts.map((acc) => (
                  <option key={acc.accountId} value={`pinned:${acc.accountId}`}>{acc.label}</option>
                ))}
              </select>
            </label>
          </div>

          <label className="jamat-timed__field">
            <div className="jamat-timed__label-bar">
              <span className="jamat-timed__label">Initial prompt</span>
              <span className="jamat-timed__mono-muted">tokens: {"{date} {time} {weekday} {project}"}</span>
            </div>
            <textarea
              aria-label="Initial prompt"
              className="jamat-timed__textarea"
              rows={5}
              value={state.prompt}
              onChange={(event) => update({ prompt: event.target.value })}
              placeholder="Instructions delivered to the agent on launch…"
            />
          </label>

          <div className="jamat-timed__grid-3">
            <label className="jamat-timed__field">
              <span className="jamat-timed__label">Session title template</span>
              <input
                type="text"
                className="jamat-timed__input"
                value={state.titleTemplate}
                onChange={(event) => update({ titleTemplate: event.target.value })}
                placeholder="Morning scan {date}"
              />
            </label>

            <label className="jamat-timed__field">
              <span className="jamat-timed__label">Group</span>
              <select
                aria-label="Group"
                className="jamat-timed__select"
                value={state.groupId}
                onChange={(event) => update({ groupId: event.target.value })}
              >
                {TimedSessionsModel.groupOptionsOf(props.groups, state.groupId).map((group) => (
                  <option key={group.id} value={group.id}>{group.label}</option>
                ))}
              </select>
            </label>

            <label className="jamat-timed__field">
              <span className="jamat-timed__label">Color</span>
              <select
                aria-label="Color"
                className="jamat-timed__select"
                value={state.color}
                onChange={(event) => update({ color: event.target.value as SessionColorName | "" })}
              >
                <option value="">None</option>
                {TimedSessionsModel.colorsConst.map((color) => (
                  <option key={color} value={color}>{color}</option>
                ))}
              </select>
            </label>
          </div>

          <label className="jamat-timed__checkbox">
            <input
              type="checkbox"
              checked={state.openTab}
              onChange={(event) => update({ openTab: event.target.checked })}
            />
            <span>Open terminal tab automatically when launched</span>
          </label>
          <label className="jamat-timed__checkbox">
            <input
              type="checkbox"
              checked={state.automationWorking}
              onChange={(event) => update({ automationWorking: event.target.checked })}
            />
            <span>Set initial bot state chip to working</span>
          </label>
        </div>

        {/* RIGHT COLUMN: WHEN TO RUN & POLICIES */}
        <div className="jamat-timed__editor-col">
          <div className="jamat-timed__section-label">WHEN TO RUN</div>

          <div className="jamat-timed__mode-tabs" role="tablist" aria-label="Schedule mode">
            {scheduleModesConst.map((item) => (
              <button
                key={item.kind}
                type="button"
                role="tab"
                aria-selected={state.scheduleKind === item.kind}
                className={`jamat-timed__mode-tab${state.scheduleKind === item.kind ? " jamat-timed__mode-tab--active" : ""}`}
                onClick={() => update({ scheduleKind: item.kind })}
              >
                {item.label}
              </button>
            ))}
          </div>

          {state.scheduleKind === "weekly" && (
            <div className="jamat-timed__field">
              <span className="jamat-timed__label">Days of week</span>
              <div className="jamat-timed__weekdays">
                {TimedSessionsModel.weekdaysConst.map(({ day, label }) =>
                {
                  const active = state.weeklyDays.includes(day)
                  return (
                    <button
                      key={day}
                      type="button"
                      aria-pressed={active}
                      className={`jamat-timed__day-pill${active ? " jamat-timed__day-pill--active" : ""}`}
                      onClick={() => toggleWeekday(day)}
                    >{label}</button>
                  )
                })}
              </div>
              <div className="jamat-timed__quick-days">
                <span>Quick:</span>
                <button type="button" className="jamat-timed__link-btn" onClick={() => update({ weeklyDays: [1, 2, 3, 4, 5] })}>Weekdays</button>
                <button type="button" className="jamat-timed__link-btn" onClick={() => update({ weeklyDays: [1, 2, 3, 4, 5, 6, 7] })}>Every day</button>
                <button type="button" className="jamat-timed__link-btn" onClick={() => update({ weeklyDays: [6, 7] })}>Weekends</button>
              </div>
            </div>
          )}

          {state.scheduleKind === "monthly" && (
            <label className="jamat-timed__field">
              <span className="jamat-timed__label">Day of month</span>
              <select
                aria-label="Day of month"
                className="jamat-timed__select"
                value={state.monthlyDay === "last" ? "last" : String(state.monthlyDay)}
                onChange={(event) => update({ monthlyDay: event.target.value === "last" ? "last" : Number(event.target.value) })}
              >
                {Array.from({ length: 31 }, (_, i) => i + 1).map((day) => (
                  <option key={day} value={String(day)}>Day {day}</option>
                ))}
                <option value="last">Last day of month</option>
              </select>
            </label>
          )}

          {(state.scheduleKind === "daily" || state.scheduleKind === "weekly" || state.scheduleKind === "monthly") && (
            <div className="jamat-timed__row">
              <label className="jamat-timed__field">
                <span className="jamat-timed__label">Time (24h)</span>
                <input
                  type="time"
                  aria-label="Time (24h)"
                  className="jamat-timed__input jamat-timed__input--mono"
                  value={TimedSessionsModel.formatTimeInput(state.hour, state.minute)}
                  onChange={(event) =>
                  {
                    const [h, m] = event.target.value.split(":").map(Number)
                    if (Number.isInteger(h) && Number.isInteger(m)) update({ hour: h, minute: m })
                  }}
                />
              </label>
              <label className="jamat-timed__field jamat-timed__field--grow">
                <span className="jamat-timed__label">Timezone</span>
                <select
                  aria-label="Timezone"
                  className="jamat-timed__select"
                  value={TimedSessionsModel.commonTimezonesConst.includes(state.timezone) ? state.timezone : "local"}
                  onChange={(event) => update({ timezone: event.target.value })}
                >
                  <option value="local">Local PC time ({props.localTimezone})</option>
                  {TimedSessionsModel.commonTimezonesConst.filter((tz) => tz !== "local").map((tz) => (
                    <option key={tz} value={tz}>{tz}</option>
                  ))}
                </select>
              </label>
            </div>
          )}

          {state.scheduleKind === "interval" && (
            <div className="jamat-timed__row">
              <label className="jamat-timed__field">
                <span className="jamat-timed__label">Every</span>
                <input
                  type="number"
                  min={1}
                  max={state.intervalUnit === "hours" ? 168 : 10_080}
                  aria-label="Interval value"
                  className="jamat-timed__input"
                  value={state.intervalValue}
                  onChange={(event) => update({ intervalValue: Math.max(1, Number(event.target.value) || 1) })}
                />
              </label>
              <label className="jamat-timed__field">
                <span className="jamat-timed__label">Unit</span>
                <select
                  aria-label="Interval unit"
                  className="jamat-timed__select"
                  value={state.intervalUnit}
                  onChange={(event) => update({ intervalUnit: event.target.value as "minutes" | "hours" })}
                >
                  <option value="minutes">minutes</option>
                  <option value="hours">hours</option>
                </select>
              </label>
            </div>
          )}

          {state.scheduleKind === "once" && (
            <label className="jamat-timed__field">
              <span className="jamat-timed__label">Run at (local date &amp; time)</span>
              <input
                type="datetime-local"
                aria-label="Run at"
                className="jamat-timed__input jamat-timed__input--mono"
                value={state.onceDateTime}
                onChange={(event) => update({ onceDateTime: event.target.value })}
              />
            </label>
          )}

          {state.scheduleKind === "cron" && (
            <div className="jamat-timed__row">
              <label className="jamat-timed__field jamat-timed__field--grow">
                <span className="jamat-timed__label">Cron expression (5 fields: min hr dom mon dow)</span>
                <input
                  type="text"
                  aria-label="Cron expression"
                  className="jamat-timed__input jamat-timed__input--mono"
                  value={state.cronExpression}
                  onChange={(event) => update({ cronExpression: event.target.value })}
                  placeholder="30 7 * * 1-5"
                />
              </label>
              <label className="jamat-timed__field">
                <span className="jamat-timed__label">Timezone</span>
                <select
                  aria-label="Timezone"
                  className="jamat-timed__select"
                  value={TimedSessionsModel.commonTimezonesConst.includes(state.timezone) ? state.timezone : "local"}
                  onChange={(event) => update({ timezone: event.target.value })}
                >
                  <option value="local">Local ({props.localTimezone})</option>
                  {TimedSessionsModel.commonTimezonesConst.filter((tz) => tz !== "local").map((tz) => (
                    <option key={tz} value={tz}>{tz}</option>
                  ))}
                </select>
              </label>
            </div>
          )}

          {/* LIVE PREVIEW CARD */}
          <div className={`jamat-timed__preview${preview && !preview.valid ? " jamat-timed__preview--invalid" : ""}`}>
            {preview === null && <div className="jamat-timed__mono-muted">Validating schedule…</div>}
            {preview !== null && preview.valid && (
              <>
                <div className="jamat-timed__preview-status jamat-timed__preview-status--ok">
                  ✓ VALID SCHEDULE{preview.normalizedCron ? ` · CRON: ${preview.normalizedCron}` : ""}
                </div>
                <div className="jamat-timed__preview-heading">Next {preview.upcoming.length} scheduled fires:</div>
                {preview.upcoming.length === 0 ? (
                  <div className="jamat-timed__mono-muted">No upcoming fires (timestamp is in the past)</div>
                ) : (
                  <ul className="jamat-timed__upcoming-list">
                    {preview.upcoming.map((iso) => (
                      <li key={iso}>{TimedSessionsModel.formatDateTime(iso)}</li>
                    ))}
                  </ul>
                )}
              </>
            )}
            {preview !== null && !preview.valid && (
              <>
                <div className="jamat-timed__preview-status jamat-timed__preview-status--error">✕ INVALID SCHEDULE</div>
                <div className="jamat-timed__error-text">{preview.error}</div>
              </>
            )}
          </div>

          <div className="jamat-timed__section-label">EXECUTION POLICIES</div>

          <label className="jamat-timed__field">
            <span className="jamat-timed__label">If previous session is still running</span>
            <select
              aria-label="Overlap policy"
              className="jamat-timed__select"
              value={state.onOverlap}
              onChange={(event) => update({ onOverlap: event.target.value as TimedSessionOverlapPolicy })}
            >
              <option value="skip">Skip this run (recommended)</option>
              <option value="replace-completed">Replace a completed run</option>
              <option value="allow">Allow parallel session</option>
            </select>
          </label>

          <label className="jamat-timed__checkbox">
            <input
              type="checkbox"
              checked={state.autoClose}
              onChange={(event) => update({ autoClose: event.target.checked })}
            />
            <span>Allow auto close</span>
          </label>
          <div className="jamat-timed__hint">
            Tells the session it may close itself once completed and idle when nothing needs a person.
          </div>

          <div className="jamat-timed__row">
            <label className="jamat-timed__field jamat-timed__field--grow">
              <span className="jamat-timed__label">If missed while PC slept or Jamat was closed</span>
              <select
                aria-label="Missed run policy"
                className="jamat-timed__select"
                value={state.onMissedMode}
                onChange={(event) => update({ onMissedMode: event.target.value as "skip" | "catch-up" })}
              >
                <option value="catch-up">Catch up once on wake</option>
                <option value="skip">Skip missed runs</option>
              </select>
            </label>
            {state.onMissedMode === "catch-up" && (
              <label className="jamat-timed__field">
                <span className="jamat-timed__label">Window</span>
                <select
                  aria-label="Catch-up window"
                  className="jamat-timed__select"
                  value={String(state.missedWindowMinutes)}
                  onChange={(event) => update({ missedWindowMinutes: Number(event.target.value) })}
                >
                  {TimedSessionsModel.missedWindowOptionsConst.map((opt) => (
                    <option key={opt.minutes} value={String(opt.minutes)}>{opt.label}</option>
                  ))}
                </select>
              </label>
            )}
          </div>
          <div className="jamat-timed__hint">Max 1 catch-up run after wake; never stacks missed days.</div>
        </div>
      </div>

      {(validationError || props.saveError) && (
        <div role="alert" className="jamat-timed__alert">{validationError ?? props.saveError}</div>
      )}

      <footer className="jamat-timed__editor-footer">
        <button type="button" className="jamat-timed__btn" onClick={props.onCancel} disabled={props.saving}>
          Cancel
        </button>
        <div className="jamat-timed__footer-actions">
          <button
            type="button"
            className="jamat-timed__btn jamat-timed__btn--ok"
            onClick={() => handleSubmit(true)}
            disabled={props.saving}
          >Save &amp; Run now</button>
          <button
            type="button"
            className="jamat-timed__btn jamat-timed__btn--primary"
            onClick={() => handleSubmit(false)}
            disabled={props.saving}
          >Save schedule</button>
        </div>
      </footer>
    </section>
  )
}
