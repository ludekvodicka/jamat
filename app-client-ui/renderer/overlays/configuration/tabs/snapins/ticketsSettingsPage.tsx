import { useEffect, useId, useRef, useState } from "react"
import { SessionTitle } from "../../../../../../lib-orchestrator/sessionManager/records/sessionTitle"
import type { AppOperationMap } from "../../../../../../lib-orchestrator/clientApi/appOperationMap"
import type { TicketsStageSettings } from "../../../../../../lib-orchestrator/snapins/builtInSnapinsView"
import { AgentModels } from "../../../../../shared/agentModels"
import { ErrorText } from "../../../../../shared/errorText"
import { AppControl } from "../../../../ipc/appControl"
import { ConfigurationSection } from "../../configurationSection"
import type { ConfigurationTabProps } from "../../configurationTab.types"
import { SettingsCard, SettingsCardEffects, type SettingsCardEffect, type SettingsCardInput, type SettingsCardPorts } from "../../settingsCard"
import { SettingsPage, SettingsPageHeader, SettingsSaveBar } from "../../settingsPrimitives"
import "./snapinsSettings.css"

type View = AppOperationMap["tickets.settings.get"]["response"]
type Effect = SettingsCardEffect<View>
type Input = SettingsCardInput<View> | { input: "edit"; value: View }
type Stage = keyof TicketsStageSettings["stageDefaults"]
type Defaults = TicketsStageSettings["stageDefaults"][Stage]

const stages = [
  { id: "plan", label: "Plan", planDepth: true },
  { id: "plan-coop", label: "Plan coop", planDepth: true },
  { id: "implement", label: "Implement", planDepth: false },
] as const

const agents = [
  { id: "antigravity", label: "Antigravity" },
  { id: "claude", label: "Claude" },
  { id: "codex", label: "Codex" },
] as const

export function TicketsSettingsPage(props: ConfigurationTabProps): React.JSX.Element
{
  const promptIdPrefix = useId()
  const [start] = useState(() => SettingsCard.initial<View, Effect>())
  const [state, setState] = useState(start.state)
  const [activeStage, setActiveStage] = useState<Stage>("plan")
  const [afterCommitDraft, setAfterCommitDraft] = useState("")
  const syncedAfterCommit = useRef<readonly string[] | null>(null)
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
          const stagePrompts = { ...view.settings.stagePrompts }
          for (const { id } of stages)
            if (!stagePrompts[id].trim()) stagePrompts[id] = view.defaults.stagePrompts[id]
          current = { ...current, buffer: { ...view, settings: { ...view.settings, stagePrompts } } }
        }
        const step = SettingsCard.transition<View, Effect>(current, input, (value) => ({ ...value, settings: value.defaults }))
          ?? (input.input === "edit" ? SettingsCard.step<View, Effect>({ ...current, buffer: input.value }) : null)
        if (!step) throw new Error(`Unknown tickets settings input ${JSON.stringify(input)}`)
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
      const parsedDraft = afterCommitDraft.split("\n").map((line) => line.trim()).filter((line) => line !== "")
      if (JSON.stringify(parsedDraft) !== JSON.stringify(settings.afterCommit))
        setAfterCommitDraft(settings.afterCommit.join("\n"))
      syncedAfterCommit.current = settings.afterCommit
    }
  }, [settings, afterCommitDraft])

  const invalid = settings && stages.find(({ id }) =>
    settings.stagePrompts[id].trim() && !settings.stagePrompts[id].includes("{pass}"))
  const dirty = SettingsCard.isModified(state, same)
  const currentStage = stages.find((entry) => entry.id === activeStage) ?? stages[0]

  function edit(value: TicketsStageSettings): void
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
          title="Tickets"
          description="Default work spec, stage prompts and post-commit hook when a ticket does not override them."
          action={(
            <div className="snapins-settings__preview">
              <span className="snapins-settings__preview-label">Preview</span>
              <output aria-label="Session name preview">
                {SessionTitle.displayOf(SessionTitle.compose(SessionTitle.composeNumber("281", "i42"), "Update project settings"))}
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
      {!settings && <p className="snapins-settings__note">Reading Tickets settings…</p>}
      {settings && (
        <>
          <ConfigurationSection
            title="Default work spec"
            description="Used when neither the ticket nor the project sets a value."
          >
            <div className="snapins-settings__table-scroll">
              <table className="snapins-settings__defaults">
                <thead>
                  <tr>
                    {["Stage", "Agent", "Model", "Effort", "Plan depth", "Isolation"].map((label) => (
                      <th key={label} scope="col">{label}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {stages.map(({ id, label, planDepth }) => (
                    <WorkSpecRow
                      key={id}
                      label={label}
                      planDepth={planDepth}
                      value={settings.stageDefaults[id]}
                      onChange={(value) => edit({ ...settings, stageDefaults: { ...settings.stageDefaults, [id]: value } })}
                    />
                  ))}
                </tbody>
              </table>
            </div>
          </ConfigurationSection>

          <ConfigurationSection
            title="Stage prompts"
            description="Select a stage to edit its opening prompt. Empty restores the default on save."
            headerAction={(
              <button
                type="button"
                className="jamat-configuration__button jamat-configuration__button--ghost"
                aria-label={`Reset ${currentStage.label} prompt to default`}
                onClick={() => edit({
                  ...settings,
                  stagePrompts: { ...settings.stagePrompts, [currentStage.id]: view.defaults.stagePrompts[currentStage.id] },
                })}
              >
                Reset to default
              </button>
            )}
          >
            <div className="snapins-settings__prompt-bar">
              <div className="jamat-settings-tabs jamat-settings-tabs--compact" role="tablist" aria-label="Ticket stage prompts">
                {stages.map(({ id, label }) =>
                {
                  const stageInvalid = Boolean(settings.stagePrompts[id].trim() && !settings.stagePrompts[id].includes("{pass}"))
                  return (
                    <button
                      key={id}
                      type="button"
                      role="tab"
                      aria-selected={id === activeStage}
                      className={id === activeStage
                        ? "jamat-settings-tabs__tab jamat-settings-tabs__tab--active"
                        : "jamat-settings-tabs__tab"}
                      onClick={() => setActiveStage(id)}
                    >
                      <span>{label}</span>
                      {stageInvalid && <span className="jamat-settings-tabs__dot" aria-hidden="true" />}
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
              <label className="snapins-settings__prompt-label" htmlFor={`${promptIdPrefix}-${currentStage.id}`}>
                {`${currentStage.label} prompt`}
              </label>
              <textarea
                id={`${promptIdPrefix}-${currentStage.id}`}
                className={invalid?.id === currentStage.id
                  ? "jamat-settings-textarea snapins-settings__prompt-input jamat-settings-textarea--invalid"
                  : "jamat-settings-textarea snapins-settings__prompt-input"}
                aria-label={`${currentStage.label} prompt`}
                rows={5}
                value={settings.stagePrompts[currentStage.id]}
                onChange={(event) => edit({
                  ...settings,
                  stagePrompts: { ...settings.stagePrompts, [currentStage.id]: event.target.value },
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
            description="Runs after an implement Finish commits, before closing the ticket, without a shell (one argument per line). Empty runs nothing."
          >
            <div className="snapins-settings__prompt">
              <label className="snapins-settings__prompt-label" htmlFor={`${promptIdPrefix}-after`}>
                Implement after-commit command
              </label>
              <textarea
                id={`${promptIdPrefix}-after`}
                className="jamat-settings-textarea snapins-settings__command-input"
                aria-label="Implement after-commit command"
                rows={4}
                spellCheck={false}
                placeholder="One argument per line (leave empty to skip)"
                value={afterCommitDraft}
                onChange={(event) =>
                {
                  const raw = event.target.value
                  setAfterCommitDraft(raw)
                  edit({
                    ...settings,
                    afterCommit: raw.split("\n").map((line) => line.trim()).filter((line) => line !== ""),
                  })
                }}
              />
            </div>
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

function WorkSpecRow({ label, planDepth, value, onChange }: {
  label: string
  planDepth: boolean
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
            onChange({ agent: agent.id, depth: value.depth, isolation: value.isolation })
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
        {planDepth
          ? (
            <select
              className="jamat-settings-select"
              aria-label={`${label} plan depth`}
              value={value.depth}
              onChange={(event) => onChange({ ...value, depth: event.target.value as Defaults["depth"] })}
            >
              <option value="standard">Standard</option>
              <option value="deep">Deep</option>
            </select>
          )
          : <span className="snapins-settings__dash" aria-label={`${label} plan depth not used`}>—</span>}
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
      case "load": return await SettingsCardEffects.load(() => AppControl.value("tickets.settings.get", {}), ports, {
        loaded: (value) => ({ input: "loaded" as const, value }),
        failed: (detail) => ({ input: "failed" as const, detail }),
      })
      case "save": return await SettingsCardEffects.save(
        effect.value,
        (value) => AppControl.library("tickets.settings.save", { settings: value.settings }),
        ports,
        {
          saved: (ok, detail) => ({ input: "saved" as const, ok, detail }),
          failed: (detail) => ({ input: "failed" as const, detail }),
        },
      )
      default: throw new Error(`Unknown tickets settings effect ${JSON.stringify(effect satisfies never)}`)
    }
  }
  catch (error) { ports.dispatch({ input: "failed", detail: ErrorText.of(error) }) }
}
