import { useEffect, useId, useRef, useState } from "react"

import { type WindowAppearance, WindowAppearanceLimits } from "../../../../../shared/windowInfo"
import { WindowInfoStore } from "../../../../shell/windowInfoStore"
import { ConfigurationSection } from "../../configurationSection"
import type { ConfigurationTabProps } from "../../configurationTab.types"
import {
  SettingsPage,
  SettingsPageHeader,
  SettingsRow,
  SettingsSaveBar,
} from "../../settingsPrimitives"
import "./windowSettings.css"
import { WindowPalette } from "./windowPalette"

export function WindowSettingsTab(props: ConfigurationTabProps): React.JSX.Element
{
  const [initial] = useState(() => WindowSettingsTabState.appearance())
  const [loaded, setLoaded] = useState<WindowAppearance>(initial)
  const [buffer, setBuffer] = useState<WindowAppearance>(initial)
  const [saving, setSaving] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const dirtyChange = useRef(props.onDirtyChange)
  dirtyChange.current = props.onDirtyChange
  const nameId = useId()
  const palette = WindowPalette.read()
  const modified = !saving && !WindowSettingsTabState.equals(loaded, buffer)
  const modifiedRef = useRef(modified)
  modifiedRef.current = modified

  useEffect(() =>
  {
    dirtyChange.current(modified)
  }, [modified])

  useEffect(() => WindowInfoStore.subscribe(() =>
  {
    const appearance = WindowSettingsTabState.appearance()
    setLoaded(appearance)
    if (!modifiedRef.current)
      setBuffer(appearance)
    setProblem(null)
  }), [])

  const save = async (): Promise<void> =>
  {
    setSaving(true)
    setProblem(null)
    const answer = await window.appClient.windows.saveAppearance(buffer)
    if (!answer.ok)
    {
      setSaving(false)
      setProblem(answer.error)
      return
    }
    const appearance = WindowSettingsTabState.fromInfo(answer.value)
    setLoaded(appearance)
    setBuffer(appearance)
    setSaving(false)
  }

  const noneEntry = palette.find((entry) => entry.color === null)
  const colorEntries = palette.filter((entry) => entry.color !== null)
  const selectedName = palette.find((entry) => entry.color === buffer.color)?.name ?? "Default"
  const previewTitle = buffer.name && buffer.name.trim().length > 0
    ? `Jamat - ${buffer.name.trim()}`
    : "Jamat"

  return (
    <SettingsPage
      className="jamat-configuration-window"
      header={(
        <SettingsPageHeader
          breadcrumb="Window"
          title="Window"
          description="Give this window a persistent name and titlebar accent color to tell workspaces apart."
        />
      )}
      footer={(
        <SettingsSaveBar
          dirty={modified}
          saving={saving}
          canSave={modified}
          onDiscard={() => setBuffer(loaded)}
          onSave={() => void save()}
        />
      )}
    >
      {problem !== null && (
        <p className="jamat-configuration__problem" role="alert">{problem}</p>
      )}
      <div
        className="jamat-configuration-window__preview"
        style={buffer.color === null ? undefined : { backgroundColor: buffer.color }}
      >
        <span className="jamat-configuration-window__preview-title">
          <span className="jamat-configuration-window__preview-dot" aria-hidden="true" />
          {previewTitle}
        </span>
        <span className="jamat-configuration-window__preview-meta">
          {`Preview · ${selectedName}`}
        </span>
      </div>
      <ConfigurationSection title="Identity">
        <SettingsRow
          label="Window name"
          htmlFor={nameId}
          description="Named windows remain available from the Window menu after they are closed."
        >
          <input
            className="jamat-settings-input jamat-configuration-window__name"
            disabled={saving}
            id={nameId}
            maxLength={WindowAppearanceLimits.nameCharacters}
            placeholder="Unnamed window"
            type="text"
            value={buffer.name ?? ""}
            onChange={(event) => setBuffer({ ...buffer, name: event.currentTarget.value })}
          />
        </SettingsRow>
      </ConfigurationSection>
      <ConfigurationSection
        title="Color"
        description="Tints this window's chrome so multiple Jamat windows are recognizable at a glance."
      >
        <div
          className="jamat-configuration-window__palette"
          role="radiogroup"
          aria-label="Window color"
        >
          {noneEntry && (
            <div className="jamat-configuration-window__palette-top">
              <button
                aria-label={noneEntry.name}
                aria-checked={buffer.color === null}
                className={buffer.color === null
                  ? "jamat-configuration-window__none jamat-configuration-window__none--selected"
                  : "jamat-configuration-window__none"}
                disabled={saving}
                role="radio"
                title={noneEntry.name}
                type="button"
                onClick={() => setBuffer({ ...buffer, color: null })}
              >
                {buffer.color === null && <span aria-hidden="true">✓</span>}
                <span>None (default)</span>
              </button>
            </div>
          )}
          <div className="jamat-configuration-window__grid">
            {colorEntries.map((entry) =>
            {
              const selected = entry.color === buffer.color
              return (
                <button
                  aria-label={entry.name}
                  aria-checked={selected}
                  className={selected
                    ? "jamat-configuration-window__swatch jamat-configuration-window__swatch--selected"
                    : "jamat-configuration-window__swatch"}
                  disabled={saving}
                  key={entry.name}
                  role="radio"
                  style={entry.color === null ? undefined : { backgroundColor: entry.color }}
                  title={entry.name}
                  type="button"
                  onClick={() => setBuffer({ ...buffer, color: entry.color })}
                >
                  {selected && <span className="jamat-configuration-window__check" aria-hidden="true">✓</span>}
                  <span>{entry.name}</span>
                </button>
              )
            })}
          </div>
        </div>
      </ConfigurationSection>
    </SettingsPage>
  )
}

class WindowSettingsTabState
{
  static appearance(): WindowAppearance
  {
    return WindowSettingsTabState.fromInfo(WindowInfoStore.current())
  }

  static fromInfo(info: WindowAppearance): WindowAppearance
  {
    return { name: info.name, color: info.color }
  }

  static equals(one: WindowAppearance, other: WindowAppearance): boolean
  {
    return (one.name ?? "") === (other.name ?? "") && one.color === other.color
  }
}
