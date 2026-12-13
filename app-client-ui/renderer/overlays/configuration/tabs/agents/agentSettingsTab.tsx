import { useEffect, useId, useRef, useState } from "react"

import { AgentModels } from "../../../../../shared/agentModels"
import {
  AgentSettings,
  type AgentContextCompactionSettings,
  type AgentSettingsAgentId,
} from "../../../../../shared/agentSettings"
import { ConfigurationSection } from "../../configurationSection"
import type { ConfigurationTabProps } from "../../configurationTab.types"
import {
  SettingsPage,
  SettingsPageHeader,
  SettingsRow,
  SettingsSaveBar,
  SettingsStatusPill,
  SettingsSwitch,
} from "../../settingsPrimitives"
import "./agentSettings.css"
import { AgentSettingsEffects, type AgentSettingsPorts } from "./agentSettingsEffects"
import { AgentSettingsModel, type AgentSettingsModelState } from "./agentSettingsModel"

export function AgentSettingsTab(props: ConfigurationTabProps): React.JSX.Element
{
  const [start] = useState(() => AgentSettingsModel.initial())
  const [state, setState] = useState<AgentSettingsModelState>(start.state)
  const [activeAgentId, setActiveAgentId] = useState<AgentSettingsAgentId>("claude")
  const stateRef = useRef(start.state)
  const reportedDirty = useRef(false)
  const dirtyChange = useRef(props.onDirtyChange)
  dirtyChange.current = props.onDirtyChange
  const claudeId = useId()
  const codexId = useId()
  const antigravityId = useId()
  const claudeModelId = useId()
  const codexModelId = useId()
  const antigravityModelId = useId()
  const claudeModelListId = useId()
  const codexModelListId = useId()
  const antigravityModelListId = useId()
  const claudeEffortId = useId()
  const codexEffortId = useId()
  const antigravityEffortId = useId()
  const claudeContextPanelId = useId()
  const codexContextPanelId = useId()
  const antigravityContextPanelId = useId()
  const claudeAutoCompactId = useId()
  const codexAutoCompactId = useId()
  const antigravityAutoCompactId = useId()
  const claudeAutoCompactEnabledId = useId()
  const codexAutoCompactEnabledId = useId()
  const antigravityAutoCompactEnabledId = useId()
  const claudeTabId = useId()
  const codexTabId = useId()
  const antigravityTabId = useId()
  const claudePanelId = useId()
  const codexPanelId = useId()
  const antigravityPanelId = useId()
  const agentLanguageId = useId()
  const processPriorityId = useId()

  const [ports] = useState<AgentSettingsPorts>(() =>
  {
    const self: AgentSettingsPorts = {
      dispatch: (input) =>
      {
        const step = AgentSettingsModel.transition(stateRef.current, input)
        stateRef.current = step.state
        setState(step.state)
        const modified = AgentSettingsModel.isModified(step.state)
        if (modified !== reportedDirty.current)
        {
          reportedDirty.current = modified
          dirtyChange.current(modified)
        }
        for (const effect of step.effects)
          void AgentSettingsEffects.run(effect, self)
      },
    }
    return self
  })

  useEffect(() =>
  {
    for (const effect of start.effects)
      void AgentSettingsEffects.run(effect, ports)
  }, [ports, start.effects])

  const saving = state.saving !== null
  const modified = AgentSettingsModel.isModified(state)
  const values = state.buffer ?? AgentSettings.defaultValue()

  const contextLabel = (tokens: number): string =>
    tokens >= 1_000_000 ? `${tokens / 1_000_000}M` : `${tokens / 1_000}k`

  const providers = {
    claude: {
      agentId: "claude" as const,
      label: "Claude",
      tabId: claudeTabId,
      panelId: claudePanelId,
      yoloId: claudeId,
      modelId: claudeModelId,
      modelListId: claudeModelListId,
      effortId: claudeEffortId,
      contextPanelId: claudeContextPanelId,
      autoCompactId: claudeAutoCompactId,
      autoCompactEnabledId: claudeAutoCompactEnabledId,
      value: values.claude,
      contextCompaction: AgentSettings.contextCompactionFor(values, "claude"),
      modelSyntax: (
        <>Claude also accepts aliases, so <code>opus</code> always means the newest Opus.</>
      ),
      effortRule: "The effort follows the model and reaches the same new sessions.",
      specialNote: (
        <>
          Claude also shows a Bypass Permissions warning on every launch. To skip it, set
          {" "}<code>&quot;skipDangerousModePermissionPrompt&quot;: true</code> in your own
          {" "}<code>~/.claude/settings.json</code>. Jamat does not write to that file.
        </>
      ),
    },
    codex: {
      agentId: "codex" as const,
      label: "Codex",
      tabId: codexTabId,
      panelId: codexPanelId,
      yoloId: codexId,
      modelId: codexModelId,
      modelListId: codexModelListId,
      effortId: codexEffortId,
      contextPanelId: codexContextPanelId,
      autoCompactId: codexAutoCompactId,
      autoCompactEnabledId: codexAutoCompactEnabledId,
      value: values.codex,
      contextCompaction: AgentSettings.contextCompactionFor(values, "codex"),
      modelSyntax: <>Codex takes exact model ids.</>,
      effortRule: "Codex refuses an effort level its model does not support.",
      specialNote: null,
    },
    antigravity: {
      agentId: "antigravity" as const,
      label: "Antigravity",
      tabId: antigravityTabId,
      panelId: antigravityPanelId,
      yoloId: antigravityId,
      modelId: antigravityModelId,
      modelListId: antigravityModelListId,
      effortId: antigravityEffortId,
      contextPanelId: antigravityContextPanelId,
      autoCompactId: antigravityAutoCompactId,
      autoCompactEnabledId: antigravityAutoCompactEnabledId,
      value: values.antigravity,
      contextCompaction: AgentSettings.contextCompactionFor(values, "antigravity"),
      modelSyntax: <>Antigravity takes any model id accepted by <code>agy --model</code> (see <code>agy models</code>).</>,
      effortRule: "The effort follows the model and reaches the same new sessions.",
      specialNote: null,
    },
  }
  const providerTabs = [providers.claude, providers.codex, providers.antigravity]

  const thresholdProblemOf = (settings: AgentContextCompactionSettings): string | null =>
  {
    if (settings.panelPercent < 1 || settings.panelPercent > 100)
      return "Context warning threshold must be between 1 and 100 %."
    if (settings.autoPercent < 1 || settings.autoPercent > 100)
      return "Auto-compact threshold must be between 1 and 100 %."
    if (settings.autoPercent < settings.panelPercent)
      return "Auto-compact threshold must be at or above the context warning threshold."
    return null
  }

  return (
    <SettingsPage
      className="jamat-configuration-agents"
      header={(
        <SettingsPageHeader
          breadcrumb="Agents"
          title="AI agents"
          description="Per-provider permissions, default model, context thresholds and global defaults for all agents."
        />
      )}
      footer={(
        <SettingsSaveBar
          dirty={modified}
          saving={saving}
          canSave={modified}
          resetLabel="Reset to default"
          resetDisabled={state.buffer === null || saving}
          onReset={() => ports.dispatch({ input: "reset" })}
          onDiscard={state.loaded !== null
            ? () => ports.dispatch({ input: "loaded", value: state.loaded! })
            : undefined}
          onSave={() => ports.dispatch({ input: "save" })}
        />
      )}
    >
      {state.problem !== null && (
        <p className="jamat-configuration__problem" role="alert">{state.problem}</p>
      )}
      {state.buffer === null && (
        <p className="jamat-configuration-agents__note">Reading config.json…</p>
      )}

      <div className="jamat-configuration-agents__provider-shell">
        <div className="jamat-settings-tabs" role="tablist" aria-label="AI agent providers">
          {providerTabs.map((provider) =>
          {
            const selected = provider.agentId === activeAgentId
            return (
              <button
                key={provider.agentId}
                id={provider.tabId}
                className={selected
                  ? "jamat-settings-tabs__tab jamat-settings-tabs__tab--active"
                  : "jamat-settings-tabs__tab"}
                type="button"
                role="tab"
                aria-selected={selected}
                aria-controls={provider.panelId}
                onClick={() => setActiveAgentId(provider.agentId)}
              >
                {provider.label}
              </button>
            )
          })}
        </div>

        {providerTabs.map((activeProvider) =>
        {
          const isCurrent = activeProvider.agentId === activeAgentId
          const modelValue = activeProvider.value.model ?? ""
          const effortValue = activeProvider.value.effort ?? ""
          const selectedModel = AgentModels.optionOf(activeProvider.agentId, modelValue)
          const launchDefault = AgentModels.launchDefaultOf(activeProvider.agentId)
          const levels = selectedModel === undefined
            ? AgentModels.effortsFor(activeProvider.agentId)
            : selectedModel.efforts
          const thresholdProblem = thresholdProblemOf(activeProvider.contextCompaction)
          return (
            <section
              key={activeProvider.agentId}
              id={activeProvider.panelId}
              className="jamat-configuration-agents__panel"
              role="tabpanel"
              aria-labelledby={activeProvider.tabId}
              hidden={!isCurrent}
            >
              {isCurrent && (
                <>
                  <ConfigurationSection
                    title="Permissions"
                    tone="accent"
                    headerAction={activeProvider.value.yolo
                      ? <SettingsStatusPill tone="attention">YOLO on</SettingsStatusPill>
                      : undefined}
                  >
                    <SettingsRow
                      label="Run in YOLO mode"
                      htmlFor={activeProvider.yoloId}
                      description={`Started from Jamat, ${activeProvider.label} asks for nothing and may do anything you may.`}
                    >
                      <SettingsSwitch
                        id={activeProvider.yoloId}
                        ariaLabel={`${activeProvider.label} - run in yolo mode`}
                        checked={activeProvider.value.yolo}
                        disabled={state.buffer === null || saving}
                        onChange={(checked) => ports.dispatch({
                          input: "yolo",
                          agentId: activeProvider.agentId,
                          value: checked,
                        })}
                      />
                    </SettingsRow>
                    <p className="jamat-configuration-agents__note">
                      Yolo skips every permission prompt and pre-approves the session directory, so
                      {" "}{activeProvider.label} can read, write and run whatever it decides to. It
                      applies to the next launch of every {activeProvider.label} session, including
                      the ones already on the tree.
                    </p>
                    {activeProvider.specialNote !== null && (
                      <p className="jamat-configuration-agents__note">{activeProvider.specialNote}</p>
                    )}
                  </ConfigurationSection>

                  <ConfigurationSection title="Model" tone="accent">
                    <SettingsRow
                      label="Default model"
                      htmlFor={activeProvider.modelId}
                      description={`Left empty, Jamat starts ${activeProvider.label} with ${launchDefault}.`}
                    >
                      <div className="jamat-configuration-agents__model-stack">
                        <input
                          id={activeProvider.modelId}
                          aria-label={`${activeProvider.label} - default model`}
                          className="jamat-settings-input jamat-settings-input--mono jamat-configuration-agents__model"
                          type="text"
                          list={activeProvider.modelListId}
                          spellCheck={false}
                          autoComplete="off"
                          placeholder={`${launchDefault} (default)`}
                          disabled={state.buffer === null || saving}
                          value={modelValue}
                          onChange={(event) => ports.dispatch({
                            input: "model",
                            agentId: activeProvider.agentId,
                            value: event.currentTarget.value,
                          })}
                        />
                        <datalist id={activeProvider.modelListId}>
                          {AgentModels.optionsFor(activeProvider.agentId).map((option) => (
                            <option key={option.id} value={option.id}>{option.label}</option>
                          ))}
                        </datalist>
                        {selectedModel !== undefined && (
                          <p className="jamat-configuration-agents__model-detail">
                            {contextLabel(selectedModel.context)} context
                            {selectedModel.efforts.length > 0 && ` · effort: ${selectedModel.efforts.join(", ")}`}
                            {selectedModel.note !== undefined && ` · ${selectedModel.note}`}
                          </p>
                        )}
                      </div>
                    </SettingsRow>

                    <SettingsRow
                      label="Default effort"
                      htmlFor={activeProvider.effortId}
                      description={levels.length === 0
                        ? `${selectedModel?.label ?? activeProvider.label} takes no effort level.`
                        : "How hard the agent thinks before it answers."}
                      disabled={levels.length === 0}
                    >
                      <select
                        id={activeProvider.effortId}
                        aria-label={`${activeProvider.label} - default effort`}
                        className="jamat-settings-select jamat-configuration-agents__effort"
                        disabled={state.buffer === null || saving || levels.length === 0}
                        value={effortValue}
                        onChange={(event) => ports.dispatch({
                          input: "effort",
                          agentId: activeProvider.agentId,
                          value: event.currentTarget.value,
                        })}
                      >
                        <option value="">agent&apos;s own default</option>
                        {levels.map((level) => <option key={level} value={level}>{level}</option>)}
                        {effortValue !== "" && !levels.includes(effortValue) && (
                          <option value={effortValue}>{effortValue} (not offered by this model)</option>
                        )}
                      </select>
                    </SettingsRow>

                    <p className="jamat-configuration-agents__note">
                      Applied to NEW {activeProvider.label} sessions only; reopening keeps any
                      {" "}<code>/model</code> choice. Any id can be typed. {activeProvider.modelSyntax}
                      {" "}{activeProvider.effortRule}
                    </p>
                  </ConfigurationSection>

                  <ConfigurationSection title="Context" tone="accent">
                    <SettingsRow
                      label="Show context warning panel at"
                      htmlFor={activeProvider.contextPanelId}
                      description={`The warning covers the top of every local ${activeProvider.label} terminal at this usage.`}
                    >
                      <span className="jamat-configuration-agents__percent">
                        <input
                          id={activeProvider.contextPanelId}
                          aria-label={`${activeProvider.label} - show context panel at`}
                          className="jamat-settings-input"
                          type="number"
                          min={1}
                          max={100}
                          step={1}
                          disabled={state.buffer === null || saving}
                          value={activeProvider.contextCompaction.panelPercent}
                          onChange={(event) => ports.dispatch({
                            input: "contextPanelPercent",
                            agentId: activeProvider.agentId,
                            value: Number(event.currentTarget.value),
                          })}
                        />
                        <span className="jamat-settings-number__unit">%</span>
                      </span>
                    </SettingsRow>

                    <SettingsRow
                      label="Auto-compact at"
                      htmlFor={activeProvider.autoCompactId}
                      description="Must be at or above the context panel threshold."
                    >
                      <span className="jamat-configuration-agents__percent">
                        <input
                          id={activeProvider.autoCompactId}
                          aria-label={`${activeProvider.label} - auto-compact at`}
                          className={thresholdProblem !== null
                            ? "jamat-settings-input jamat-settings-input--invalid"
                            : "jamat-settings-input"}
                          type="number"
                          min={1}
                          max={100}
                          step={1}
                          disabled={state.buffer === null || saving}
                          value={activeProvider.contextCompaction.autoPercent}
                          onChange={(event) => ports.dispatch({
                            input: "autoCompactPercent",
                            agentId: activeProvider.agentId,
                            value: Number(event.currentTarget.value),
                          })}
                        />
                        <span className="jamat-settings-number__unit">%</span>
                      </span>
                    </SettingsRow>

                    <SettingsRow
                      label="Enable auto-compact"
                      htmlFor={activeProvider.autoCompactEnabledId}
                      description="After a working turn becomes idle, Jamat checks fresh context and runs /compact."
                    >
                      <SettingsSwitch
                        id={activeProvider.autoCompactEnabledId}
                        ariaLabel={`${activeProvider.label} - enable auto-compact`}
                        checked={activeProvider.contextCompaction.enabled}
                        disabled={state.buffer === null || saving}
                        onChange={(checked) => ports.dispatch({
                          input: "autoCompactEnabled",
                          agentId: activeProvider.agentId,
                          value: checked,
                        })}
                      />
                    </SettingsRow>
                    {thresholdProblem !== null && (
                      <p className="jamat-settings-inline-error">{thresholdProblem}</p>
                    )}
                  </ConfigurationSection>
                </>
              )}
            </section>
          )
        })}
      </div>

      <p className="jamat-configuration-agents__global-heading">Global (applies to all agents)</p>

      <ConfigurationSection title="Language">
        <SettingsRow
          label="Agent language"
          htmlFor={agentLanguageId}
          description="Language for agent explanations, questions and reports in prompts Jamat composes."
        >
          <input
            id={agentLanguageId}
            className="jamat-settings-input jamat-configuration-agents__model"
            type="text"
            maxLength={AgentSettings.agentLanguageMaxLengthConst}
            autoComplete="off"
            placeholder="English (default)"
            disabled={state.buffer === null || saving}
            value={values.agentLanguage ?? ""}
            onChange={(event) => ports.dispatch({
              input: "agentLanguage",
              value: event.currentTarget.value,
            })}
          />
        </SettingsRow>
        <p className="jamat-configuration-agents__note">
          When set (for example <code>Czech</code>), Jamat appends one language rule to composed
          prompts. Code, commits, tickets and UI language stay unaffected. Leave empty for English.
        </p>
      </ConfigurationSection>

      <ConfigurationSection title="Processor priority">
        <SettingsRow
          label="Agent sessions and script runs"
          htmlFor={processPriorityId}
          description="Applies to Claude, Codex, Antigravity and script runs, and to everything they start."
        >
          <select
            id={processPriorityId}
            className="jamat-settings-select jamat-configuration-agents__effort"
            disabled={state.buffer === null || saving}
            value={state.buffer === null ? "below-normal" : AgentSettings.processPriorityOf(state.buffer)}
            onChange={(event) => ports.dispatch({
              input: "processPriority",
              value: event.currentTarget.value === "normal" ? "normal" : "below-normal",
            })}
          >
            <option value="below-normal">Below normal (recommended)</option>
            <option value="normal">Normal</option>
          </select>
        </SettingsRow>
        <p className="jamat-configuration-agents__note">
          Below normal keeps Jamat responsive during heavy builds and tests. Changes reach running
          sessions within 15 seconds; interactive shells always stay normal priority.
        </p>
      </ConfigurationSection>
    </SettingsPage>
  )
}
