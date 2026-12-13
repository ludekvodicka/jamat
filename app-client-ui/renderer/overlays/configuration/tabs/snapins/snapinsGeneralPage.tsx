import { useId, useState } from "react"
import type { SnapinsSettings } from "../../../../../../lib-orchestrator/snapins/snapinsApi.types"
import { ConfigurationSection } from "../../configurationSection"
import { SettingsRow, SettingsStatusPill, SettingsSwitch } from "../../settingsPrimitives"

const workerAgentsConst = [
  { id: "claude", label: "Claude" },
  { id: "codex", label: "Codex" },
  { id: "antigravity", label: "Antigravity" },
] as const

export function SnapinsGeneralPage({ settings, onChange }: {
  settings: SnapinsSettings
  onChange: (value: SnapinsSettings) => void
}): React.JSX.Element
{
  const limitId = useId()
  const promptPrefix = useId()
  const [expandedDisabled, setExpandedDisabled] = useState<ReadonlySet<string>>(() => new Set())

  const toggleExpanded = (id: string): void =>
  {
    setExpandedDisabled((current) =>
    {
      const next = new Set(current)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  return (
    <>
      <ConfigurationSection title="Capacity">
        <SettingsRow
          label="Concurrent worker limit"
          htmlFor={limitId}
          description="Maximum parallel snap-in runs across all enabled agents (1 to 32)."
        >
          <input
            id={limitId}
            aria-label="Concurrent worker limit"
            className="jamat-settings-input jamat-settings-number__input"
            type="number"
            min={1}
            max={32}
            value={settings.limit}
            onChange={(event) => onChange({ ...settings, limit: Number(event.target.value) })}
          />
        </SettingsRow>
      </ConfigurationSection>

      <ConfigurationSection
        title="Workers"
        description="Enable which coding agents may run snap-in passes and customize each worker's brief prompt."
      >
        <div className="snapins-settings__workers">
          {workerAgentsConst.map((agent) =>
          {
            const prompt = settings.workerPrompts[agent.id] ?? ""
            const enabled = settings.agents.includes(agent.id)
            const invalid = enabled && (!prompt.trim() || !prompt.includes("{pass}"))
            const showPrompt = enabled || expandedDisabled.has(agent.id)
            const toggleId = `${promptPrefix}-enable-${agent.id}`
            const textareaId = `${promptPrefix}-prompt-${agent.id}`
            return (
              <div
                key={agent.id}
                className={enabled
                  ? "snapins-settings__worker snapins-settings__worker--enabled"
                  : "snapins-settings__worker"}
              >
                <div className="snapins-settings__worker-head">
                  <label className="snapins-settings__worker-toggle" htmlFor={toggleId}>
                    <SettingsSwitch
                      id={toggleId}
                      checked={enabled}
                      onChange={(checked) => onChange({
                        ...settings,
                        agents: checked
                          ? [...settings.agents, agent.id]
                          : settings.agents.filter((id) => id !== agent.id),
                      })}
                    />
                    <span>{agent.label}</span>
                    <SettingsStatusPill tone={enabled ? "ok" : "neutral"}>
                      {enabled ? "Enabled" : "Disabled"}
                    </SettingsStatusPill>
                  </label>
                  {!enabled && (
                    <button
                      type="button"
                      className="jamat-configuration__button jamat-configuration__button--ghost"
                      onClick={() => toggleExpanded(agent.id)}
                    >
                      {showPrompt ? "▾ Hide prompt" : "▸ Edit prompt"}
                    </button>
                  )}
                </div>

                {showPrompt && (
                  <div className="snapins-settings__worker-prompt">
                    <label className="snapins-settings__worker-prompt-label" htmlFor={textareaId}>
                      {`${agent.label} worker prompt`}
                    </label>
                    <textarea
                      id={textareaId}
                      className={invalid
                        ? "jamat-settings-textarea snapins-settings__prompt-input jamat-settings-textarea--invalid"
                        : "jamat-settings-textarea snapins-settings__prompt-input"}
                      aria-label={`${agent.label} worker prompt`}
                      rows={3}
                      value={prompt}
                      onChange={(event) => onChange({
                        ...settings,
                        workerPrompts: { ...settings.workerPrompts, [agent.id]: event.target.value },
                      })}
                    />
                  </div>
                )}

                {invalid && (
                  <p role="alert" className="jamat-settings-alert">
                    {`${agent.label} cannot start: enter a worker prompt containing {pass}.`}
                  </p>
                )}
              </div>
            )
          })}
        </div>
        <div className="snapins-settings__tokens">
          <span>Required token:</span>
          <span className="jamat-settings-code-chip">{"{pass}"}</span>
          <span>Empty prompts restore the default when settings load.</span>
        </div>
      </ConfigurationSection>
    </>
  )
}
