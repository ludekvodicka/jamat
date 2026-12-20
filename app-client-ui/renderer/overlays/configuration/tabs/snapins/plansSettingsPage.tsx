import { useEffect, useId, useRef, useState } from "react"
import { SessionTitle } from "../../../../../../lib-orchestrator/sessionManager/records/sessionTitle"
import type { AppOperationMap } from "../../../../../../lib-orchestrator/clientApi/appOperationMap"
import type { PlansSettings } from "../../../../../../lib-orchestrator/snapins/builtInSnapinsView"
import { AgentModels } from "../../../../../shared/agentModels"
import { ErrorText } from "../../../../../shared/errorText"
import { AppControl } from "../../../../ipc/appControl"
import { ConfigurationSection } from "../../configurationSection"
import type { ConfigurationTabProps } from "../../configurationTab.types"
import { SettingsCard, SettingsCardEffects, type SettingsCardEffect, type SettingsCardInput, type SettingsCardPorts } from "../../settingsCard"
import { SettingsPage, SettingsPageHeader, SettingsSaveBar } from "../../settingsPrimitives"
import "./snapinsSettings.css"

type View = AppOperationMap["plans.settings.get"]["response"]
type Effect = SettingsCardEffect<View>
type Input = SettingsCardInput<View> | { input: "edit"; value: View }
type Kind = keyof PlansSettings["defaults"]
type Defaults = PlansSettings["defaults"][Kind]

const kinds = [
  { id: "plan", label: "Plan" },
  { id: "task", label: "Task" },
] as const

const agents = [
  { id: "antigravity", label: "Antigravity" },
  { id: "claude", label: "Claude" },
  { id: "codex", label: "Codex" },
] as const

/** Settings › Snap-ins › Plans and tasks: per source kind its first prompt, work defaults and after-commit command. */
export function PlansSettingsPage(props: ConfigurationTabProps): React.JSX.Element
{
  const idPrefix = useId()
  const [start] = useState(() => SettingsCard.initial<View, Effect>())
  const [state, setState] = useState(start.state)
  const [activeKind, setActiveKind] = useState<Kind>("plan")
  const [afterCommitDrafts, setAfterCommitDrafts] = useState<Record<Kind, string>>({ plan: "", task: "" })
  const syncedAfterCommit = useRef<PlansSettings["afterCommit"] | null>(null)
  const stateRef = useRef(state)
  const dirtyChange = useRef(props.onDirtyChange)
  dirtyChange.current = props.onDirtyChange
  const reportedDirty = useRef(false)
  const live = useRef(false)

  const [ports] = useState<SettingsCardPorts<Input>>(() =>
  {
    const self: SettingsCardPorts<Input> = {
      dispatch: (input) =>
      {
        if (!live.current) return
        let current = stateRef.current
        if (input.input === "save" && current.buffer && current.saving === null)
        {
          const view = current.buffer
          const prompts = { ...view.settings.prompts }
          for (const { id } of kinds)
            if (!prompts[id].trim()) prompts[id] = view.defaults.prompts[id]
          current = { ...current, buffer: { ...view, settings: { ...view.settings, prompts } } }
        }
        const step = SettingsCard.transition<View, Effect>(current, input, (value) => ({ ...value, settings: value.defaults }))
          ?? (input.input === "edit" ? SettingsCard.step<View, Effect>({ ...current, buffer: input.value }) : null)
        if (!step) throw new Error(`Unknown plans settings input ${JSON.stringify(input)}`)
        stateRef.current = step.state
        setState(step.state)
        const dirty = SettingsCard.isModified(step.state, same)
        if (dirty !== reportedDirty.current)
        {
          reportedDirty.current = dirty
          dirtyChange.current(dirty)
        }
        for (const effect of step.effects) void run(effect, self)
      },
    }
    return self
  })

  useEffect(() =>
  {
    live.current = true
    for (const effect of start.effects) void run(effect, ports)
    return () => { live.current = false }
  }, [ports, start.effects])

  const view = state.buffer
  const settings = view?.settings

  useEffect(() =>
  {
    if (settings && syncedAfterCommit.current !== settings.afterCommit)
    {
      const next = { ...afterCommitDrafts }
      let changed = false
      for (const { id } of kinds)
      {
        const parsed = next[id].split("\n").map((line) => line.trim()).filter((line) => line !== "")
        if (JSON.stringify(parsed) !== JSON.stringify(settings.afterCommit[id]))
        {
          next[id] = settings.afterCommit[id].join("\n")
          changed = true
        }
      }
      if (changed) setAfterCommitDrafts(next)
      syncedAfterCommit.current = settings.afterCommit
    }
  }, [settings, afterCommitDrafts])

  const invalid = settings && kinds.find(({ id }) =>
    settings.prompts[id].trim() && !settings.prompts[id].includes("{pass}"))
  const dirty = SettingsCard.isModified(state, same)
  const currentKind = kinds.find((entry) => entry.id === activeKind) ?? kinds[0]

  function edit(value: PlansSettings): void
  {
    if (view) ports.dispatch({ input: "edit", value: { ...view, settings: value } })
  }

  return (
    <SettingsPage
      className="snapins-settings"
      wide
      header={(
        <SettingsPageHeader
          breadcrumb="Automation › Snap-ins"
          title="Plans and tasks"
          description="Default work spec, opening prompts and post-commit commands for plan and task sessions."
          action={(
            <div className="snapins-settings__preview">
              <span className="snapins-settings__preview-label">Preview</span>
              <output aria-label="Session name preview">
                {SessionTitle.displayOf(SessionTitle.compose(SessionTitle.composeNumber("281", "003e.H2"), "System articles"))}
              </output>
            </div>
          )}
        />
      )}
      footer={(
        <SettingsSaveBar
          dirty={dirty}
          saving={state.saving !== null}
          canSave={dirty && !invalid}
          validationMessage={invalid ? `${invalid.label} prompt needs {pass}` : null}
          resetLabel="Reset to defaults"
          resetDisabled={!settings || state.saving !== null}
          onReset={() => ports.dispatch({ input: "reset" })}
          onDiscard={state.loaded !== null
            ? () => ports.dispatch({ input: "loaded", value: state.loaded! })
            : undefined}
          onSave={() => ports.dispatch({ input: "save" })}
        />
      )}
    >
      {state.problem && <p role="alert" className="jamat-configuration__problem">{state.problem}</p>}
      {!settings && <p className="snapins-settings__note">Reading plan and task settings…</p>}
      {settings && (
        <>
          <ConfigurationSection
            title="Default work spec"
            description="Used when opening from Tickets & Plans or plans open without explicit overrides."
          >
            <div className="snapins-settings__table-scroll">
              <table className="snapins-settings__defaults">
                <thead>
                  <tr>
                    {["Kind", "Agent", "Model", "Effort", "Isolation"].map((label) => (
                      <th key={label} scope="col">{label}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {kinds.map(({ id, label }) => (
                    <DefaultsRow
                      key={id}
                      label={label}
                      value={settings.defaults[id]}
                      onChange={(value) => edit({ ...settings, defaults: { ...settings.defaults, [id]: value } })}
                    />
                  ))}
                </tbody>
              </table>
            </div>
          </ConfigurationSection>

          <ConfigurationSection
            title="Prompts"
            description="Select Plan or Task to edit its opening prompt. Empty restores the default on save."
            headerAction={(
              <button
                type="button"
                className="jamat-configuration__button jamat-configuration__button--ghost"
                aria-label={`Reset ${currentKind.label} prompt to default`}
                onClick={() => edit({
                  ...settings,
                  prompts: { ...settings.prompts, [currentKind.id]: view.defaults.prompts[currentKind.id] },
                })}
              >
                Reset to default
              </button>
            )}
          >
            <div className="snapins-settings__prompt-bar">
              <div className="jamat-settings-tabs jamat-settings-tabs--compact" role="tablist" aria-label="Plan and task prompts">
                {kinds.map(({ id, label }) =>
                {
                  const kindInvalid = Boolean(settings.prompts[id].trim() && !settings.prompts[id].includes("{pass}"))
                  return (
                    <button
                      key={id}
                      type="button"
                      role="tab"
                      aria-selected={id === activeKind}
                      className={id === activeKind
                        ? "jamat-settings-tabs__tab jamat-settings-tabs__tab--active"
                        : "jamat-settings-tabs__tab"}
                      onClick={() => setActiveKind(id)}
                    >
                      <span>{label}</span>
                      {kindInvalid && <span className="jamat-settings-tabs__dot" aria-hidden="true" />}
                    </button>
                  )
                })}
              </div>
              <div className="snapins-settings__tokens">
                <span>Required token:</span>
                <span className="jamat-settings-code-chip">{"{pass}"}</span>
              </div>
            </div>

            <div className="snapins-settings__prompt" role="tabpanel">
              <label className="snapins-settings__prompt-label" htmlFor={`${idPrefix}-${currentKind.id}`}>
                {`${currentKind.label} prompt`}
              </label>
              <textarea
                id={`${idPrefix}-${currentKind.id}`}
                className={invalid?.id === currentKind.id
                  ? "jamat-settings-textarea snapins-settings__prompt-input jamat-settings-textarea--invalid"
                  : "jamat-settings-textarea snapins-settings__prompt-input"}
                aria-label={`${currentKind.label} prompt`}
                rows={5}
                value={settings.prompts[currentKind.id]}
                onChange={(event) => edit({
                  ...settings,
                  prompts: { ...settings.prompts, [currentKind.id]: event.target.value },
                })}
              />
            </div>
            {invalid && (
              <p role="alert" className="jamat-settings-alert">
                {`${invalid.label} prompt must contain {pass}.`}
              </p>
            )}
          </ConfigurationSection>

          <ConfigurationSection
            title="After-commit command"
            description="Runs after a Finish that committed, without a shell, one argument per line. Empty runs nothing."
          >
            {kinds.map(({ id, label }) => (
              <div key={id} className="snapins-settings__prompt">
                <label className="snapins-settings__prompt-label" htmlFor={`${idPrefix}-after-${id}`}>
                  {`${label} after-commit command`}
                </label>
                <textarea
                  id={`${idPrefix}-after-${id}`}
                  className="jamat-settings-textarea snapins-settings__command-input"
                  aria-label={`${label} after-commit command`}
                  rows={3}
                  spellCheck={false}
                  placeholder="One argument per line (leave empty to skip)"
                  value={afterCommitDrafts[id]}
                  onChange={(event) =>
                  {
                    const raw = event.target.value
                    setAfterCommitDrafts((current) => ({ ...current, [id]: raw }))
                    edit({
                      ...settings,
                      afterCommit: {
                        ...settings.afterCommit,
                        [id]: raw.split("\n").map((line) => line.trim()).filter((line) => line !== ""),
                      },
                    })
                  }}
                />
              </div>
            ))}
            <div className="snapins-settings__tokens">
              <span>Placeholders:</span>
              <span className="jamat-settings-code-chip">{"{path}"}</span>
              <span className="jamat-settings-code-chip">{"{items}"}</span>
              <span className="jamat-settings-code-chip">{"{revision}"}</span>
            </div>
          </ConfigurationSection>
        </>
      )}
    </SettingsPage>
  )
}

function DefaultsRow({ label, value, onChange }: {
  label: string
  value: Defaults
  onChange: (value: Defaults) => void
}): React.JSX.Element
{
  const models = AgentModels.optionsFor(value.agent)
  const efforts = value.model === undefined
    ? AgentModels.effortsFor(value.agent)
    : AgentModels.optionOf(value.agent, value.model)?.efforts ?? []
  return (
    <tr>
      <th scope="row">{label}</th>
      <td>
        <select
          className="jamat-settings-select"
          aria-label={`${label} agent`}
          value={value.agent}
          onChange={(event) =>
          {
            const agent = agents.find((entry) => entry.id === event.target.value)
            if (!agent) throw new Error(`Unknown agent ${event.target.value}`)
            onChange({ agent: agent.id, isolation: value.isolation })
          }}
        >
          {agents.map((agent) => <option key={agent.id} value={agent.id}>{agent.label}</option>)}
        </select>
      </td>
      <td>
        <select
          className="jamat-settings-select"
          aria-label={`${label} model`}
          value={value.model ?? ""}
          onChange={(event) =>
          {
            const { model: _model, effort: _effort, ...rest } = value
            onChange(event.target.value ? { ...rest, model: event.target.value } : rest)
          }}
        >
          <option value="">Agent default</option>
          {models.map((model) => <option key={model.id} value={model.id}>{model.label}</option>)}
        </select>
      </td>
      <td>
        <select
          className="jamat-settings-select"
          aria-label={`${label} effort`}
          value={value.effort ?? ""}
          disabled={!efforts.length}
          onChange={(event) =>
          {
            const { effort: _effort, ...rest } = value
            onChange(event.target.value ? { ...rest, effort: event.target.value } : rest)
          }}
        >
          <option value="">Default</option>
          {efforts.map((effort) => <option key={effort} value={effort}>{effort}</option>)}
        </select>
      </td>
      <td>
        <select
          className="jamat-settings-select"
          aria-label={`${label} isolation`}
          value={value.isolation}
          onChange={(event) => onChange({ ...value, isolation: event.target.value as Defaults["isolation"] })}
        >
          <option value="wt">Own worktree (WT)</option>
          <option value="wc">Project working copy (WC)</option>
        </select>
      </td>
    </tr>
  )
}

function same(left: View, right: View): boolean { return JSON.stringify(left.settings) === JSON.stringify(right.settings) }

async function run(effect: Effect, ports: SettingsCardPorts<Input>): Promise<void>
{
  try
  {
    switch (effect.effect)
    {
      case "load": return await SettingsCardEffects.load(() => AppControl.value("plans.settings.get", {}), ports, {
        loaded: (value) => ({ input: "loaded" as const, value }),
        failed: (detail) => ({ input: "failed" as const, detail }),
      })
      case "save": return await SettingsCardEffects.save(
        effect.value,
        (value) => AppControl.library("plans.settings.save", { settings: value.settings }),
        ports,
        {
          saved: (ok, detail) => ({ input: "saved" as const, ok, detail }),
          failed: (detail) => ({ input: "failed" as const, detail }),
        },
      )
      default: throw new Error(`Unknown plans settings effect ${JSON.stringify(effect satisfies never)}`)
    }
  }
  catch (error) { ports.dispatch({ input: "failed", detail: ErrorText.of(error) }) }
}
