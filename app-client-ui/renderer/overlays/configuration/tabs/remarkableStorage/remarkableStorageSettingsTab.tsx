import { useEffect, useId, useRef, useState } from "react"

import {
  RemarkableStorageSettings,
  type RemarkableStorageScope,
} from "../../../../../shared/remarkableStorageSettings"
import { ConfigurationSection } from "../../configurationSection"
import type { ConfigurationTabProps } from "../../configurationTab.types"
import { SettingsPage, SettingsPageHeader, SettingsSaveBar } from "../../settingsPrimitives"
import "./remarkableStorageSettings.css"
import {
  RemarkableStorageSettingsEffects,
  type RemarkableStorageSettingsPorts,
} from "./remarkableStorageSettingsEffects"
import {
  RemarkableStorageSettingsModel,
  type RemarkableStorageSettingsModelState,
} from "./remarkableStorageSettingsModel"

export function RemarkableStorageSettingsTab(props: ConfigurationTabProps): React.JSX.Element
{
  const [start] = useState(() => RemarkableStorageSettingsModel.initial())
  const [state, setState] = useState<RemarkableStorageSettingsModelState>(start.state)
  const stateRef = useRef(start.state)
  const reportedDirty = useRef(false)
  const dirtyChange = useRef(props.onDirtyChange)
  const mounted = useRef(true)
  dirtyChange.current = props.onDirtyChange
  const scopeName = useId()
  const directoryId = useId()
  const problemId = useId()

  useEffect(() =>
  {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  const [ports] = useState<RemarkableStorageSettingsPorts>(() =>
  {
    const self: RemarkableStorageSettingsPorts = {
      dispatch: (input) =>
      {
        if (!mounted.current) return
        const step = RemarkableStorageSettingsModel.transition(stateRef.current, input)
        stateRef.current = step.state
        setState(step.state)
        const modified = RemarkableStorageSettingsModel.isModified(step.state)
        if (modified !== reportedDirty.current)
        {
          reportedDirty.current = modified
          dirtyChange.current(modified)
        }
        for (const effect of step.effects)
          void RemarkableStorageSettingsEffects.run(effect, self)
      },
    }
    return self
  })

  useEffect(() =>
  {
    for (const effect of start.effects)
      void RemarkableStorageSettingsEffects.run(effect, ports)
  }, [ports, start.effects])

  const saving = state.saving !== null
  const disabled = state.buffer === null || saving
  const scope = state.buffer?.scope ?? RemarkableStorageSettings.defaultScopeConst
  const problem = RemarkableStorageSettingsModel.problemOf(state)
  const modified = RemarkableStorageSettingsModel.isModified(state)
  const canSave = RemarkableStorageSettingsModel.canSave(state)

  return (
    <SettingsPage
      className="jamat-configuration-remarkable-storage"
      header={(
        <SettingsPageHeader
          breadcrumb="Devices & Network › reMarkable"
          title="Storage"
          description="Choose where imported tablet pages are saved and how paths are pasted into terminals."
        />
      )}
      footer={(
        <SettingsSaveBar
          dirty={modified}
          saving={saving}
          canSave={canSave}
          validationMessage={problem !== null ? "Fix folder path" : null}
          resetLabel="Reset to default"
          resetDisabled={disabled}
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
        <p className="jamat-configuration-remarkable-storage__note">Reading config.json…</p>
      )}
      <ConfigurationSection
        title="Location"
        description="Where imported pages are kept."
      >
        <div className="jamat-configuration-remarkable-storage__cards" role="radiogroup" aria-label="Where imported pages are kept">
          {RemarkableStorageScopeText.optionsConst.map((option) =>
          {
            const selected = scope === option.value
            return (
              <div
                key={option.value}
                className={selected
                  ? "jamat-configuration-remarkable-storage__card jamat-configuration-remarkable-storage__card--selected"
                  : "jamat-configuration-remarkable-storage__card"}
              >
                <label className="jamat-configuration-remarkable-storage__choice">
                  <input
                    type="radio"
                    name={scopeName}
                    value={option.value}
                    disabled={disabled}
                    checked={selected}
                    onChange={() => ports.dispatch({ input: "scope", value: option.value })}
                  />
                  <span className="jamat-configuration-remarkable-storage__label">{option.title}</span>
                  <span className="jamat-configuration-remarkable-storage__hint">{option.hint}</span>
                </label>

                {option.value === "project" && (
                  <div className="jamat-configuration-remarkable-storage__nested">
                    <div className="jamat-configuration-remarkable-storage__row">
                      <div className="jamat-configuration-remarkable-storage__heading">
                        <label htmlFor={directoryId}>Folder inside the project</label>
                        <span>Relative to the directory the terminal runs in. Created on first import.</span>
                      </div>
                      <input
                        id={directoryId}
                        className={problem !== null
                          ? "jamat-settings-input jamat-settings-input--mono jamat-settings-input--invalid jamat-configuration-remarkable-storage__input"
                          : "jamat-settings-input jamat-settings-input--mono jamat-configuration-remarkable-storage__input"}
                        type="text"
                        spellCheck={false}
                        disabled={disabled || scope !== "project"}
                        aria-invalid={problem !== null}
                        aria-describedby={problem === null ? undefined : problemId}
                        value={state.buffer?.projectDirectory ?? ""}
                        placeholder={RemarkableStorageSettings.defaultProjectDirectoryConst}
                        onChange={(event) => ports.dispatch({
                          input: "project-directory",
                          value: event.currentTarget.value,
                        })}
                      />
                    </div>
                    {problem !== null && (
                      <p className="jamat-configuration-remarkable-storage__bad" id={problemId}>
                        {problem}
                      </p>
                    )}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      </ConfigurationSection>
    </SettingsPage>
  )
}

class RemarkableStorageScopeText
{
  static readonly optionsConst: readonly {
    value: RemarkableStorageScope
    title: string
    hint: string
  }[] = [
    {
      value: "global",
      title: "On this machine",
      hint: "One folder for every project, cleaned after 30 days. The terminal gets the full path.",
    },
    {
      value: "project",
      title: "In the project",
      hint: "Beside the work it belongs to, kept until you delete it. The terminal gets a short path.",
    },
  ]
}
