import { useEffect, useId, useRef, useState } from "react"

import {
  type TerminalThemeName,
  UiSettings,
  type UiSettingsNestingKey,
  type UiSettingsRange,
} from "../../../../../shared/uiSettings"
import { UiSettingsStore } from "../../../../uiSettings/uiSettingsStore"
import { ConfigurationSection } from "../../configurationSection"
import type { ConfigurationTabProps } from "../../configurationTab.types"
import {
  SettingsPage,
  SettingsPageHeader,
  SettingsRow,
  SettingsSaveBar,
  SettingsSwitch,
} from "../../settingsPrimitives"
import "./uiSettings.css"
import { UiSettingsEffects, type UiSettingsPorts } from "./uiSettingsEffects"
import { UiSettingsModel, type UiSettingsModelState } from "./uiSettingsModel"

/**
 * Appearance and document activation preferences share one saved UI section. Main reads document
 * activation from the saved config; appearance changes also preview in this window before saving.
 */
export function UiSettingsTab(props: ConfigurationTabProps): React.JSX.Element
{
  const [start] = useState(() => UiSettingsModel.initial())
  const [state, setState] = useState<UiSettingsModelState>(start.state)
  const stateRef = useRef<UiSettingsModelState>(start.state)
  const reportedDirty = useRef(false)
  const dirtyChange = useRef(props.onDirtyChange)
  dirtyChange.current = props.onDirtyChange
  const terminalSlider = useRef<HTMLInputElement | null>(null)
  const activateDocId = useId()
  const notifyCompleteId = useId()
  const notifySoundId = useId()
  const uiSliderId = useId()
  const fileViewerSliderId = useId()
  const terminalSliderId = useId()
  const terminalThemeId = useId()
  const scrollSliderId = useId()
  const terminalScrollSliderId = useId()
  const showHelpersId = useId()
  const nestingBaseId = useId()

  const [ports] = useState<UiSettingsPorts>(() =>
  {
    const self: UiSettingsPorts = {
      dispatch: (input) =>
      {
        const step = UiSettingsModel.transition(stateRef.current, input)
        stateRef.current = step.state
        setState(step.state)
        if (input.input === "saved" && input.ok && step.state.loaded !== null)
          UiSettingsStore.committed(step.state.loaded)
        const modified = UiSettingsModel.isModified(step.state)
        if (modified !== reportedDirty.current)
        {
          reportedDirty.current = modified
          dirtyChange.current(modified)
        }
        for (const effect of step.effects)
          void UiSettingsEffects.run(effect, self)
      },
    }
    return self
  })

  useEffect(() =>
  {
    for (const effect of start.effects)
      void UiSettingsEffects.run(effect, ports)
  }, [start, ports])

  useEffect(() =>
  {
    const node = terminalSlider.current
    if (node === null)
      return
    let settleTimer: ReturnType<typeof setTimeout> | null = null
    const released = (): void =>
    {
      if (settleTimer !== null) clearTimeout(settleTimer)
      settleTimer = setTimeout(() =>
      {
        settleTimer = null
        UiSettingsPreview.of(stateRef.current)
      }, UiSettingsPreview.settleMillisecondsConst)
    }
    node.addEventListener("change", released)
    return () =>
    {
      if (settleTimer !== null) clearTimeout(settleTimer)
      node.removeEventListener("change", released)
    }
  }, [])

  useEffect(() => () => UiSettingsStore.clearPreview(), [])

  const buffer = state.buffer
  const saving = state.saving !== null
  const modified = UiSettingsModel.isModified(state)
  const currentTheme = buffer?.terminalTheme ?? UiSettings.defaultTerminalThemeConst

  const chooseTheme = (name: TerminalThemeName): void =>
  {
    ports.dispatch({ input: "terminal-theme", name })
    UiSettingsPreview.of(stateRef.current)
  }

  return (
    <SettingsPage
      className="jamat-configuration-ui"
      header={(
        <SettingsPageHeader
          breadcrumb="Workspace"
          title="UI"
          description="Notifications, live text scaling, wheel scroll speed, terminal palette and sessions tree nesting."
        />
      )}
      footer={(
        <SettingsSaveBar
          dirty={modified}
          saving={saving}
          canSave={modified}
          resetLabel="Reset to defaults"
          resetDisabled={buffer === null || saving}
          onReset={() =>
          {
            ports.dispatch({ input: "reset" })
            UiSettingsPreview.of(stateRef.current)
          }}
          onDiscard={state.loaded !== null
            ? () =>
            {
              ports.dispatch({ input: "loaded", value: state.loaded! })
              UiSettingsPreview.of(stateRef.current)
            }
            : undefined}
          onSave={() => ports.dispatch({ input: "save" })}
        />
      )}
    >
      {state.problem !== null && (
        <p className="jamat-configuration__problem" role="alert">{state.problem}</p>
      )}
      {buffer === null && (
        <p className="jamat-configuration-ui__note">Reading config.json…</p>
      )}
      <ConfigurationSection title="Documents & notifications">
        <SettingsRow
          label="Activate session when an agent opens a document"
          htmlFor={activateDocId}
          description="Bring the document's session and window to the foreground. Commit activation is configured separately under Versioning."
        >
          <SettingsSwitch
            id={activateDocId}
            checked={buffer?.activateSessionOnDocument === true}
            disabled={buffer === null || saving}
            onChange={(checked) =>
            {
              ports.dispatch({ input: "activate-session-on-document", value: checked })
              UiSettingsPreview.of(stateRef.current)
            }}
          />
        </SettingsRow>
        <SettingsRow
          label="Notify when a session completes while Jamat is in the background"
          htmlFor={notifyCompleteId}
          description='Windows notice "Jamat session completed" when an agent finishes its turn and no Jamat window has focus.'
        >
          <SettingsSwitch
            id={notifyCompleteId}
            checked={buffer?.sessionCompletedNotice !== false}
            disabled={buffer === null || saving}
            onChange={(checked) => ports.dispatch({ input: "session-completed-notice", value: checked })}
          />
        </SettingsRow>
        <SettingsRow
          label="Play a sound"
          htmlFor={notifySoundId}
          nested
          disabled={buffer === null || saving || buffer.sessionCompletedNotice === false}
        >
          <SettingsSwitch
            id={notifySoundId}
            checked={buffer?.sessionCompletedNoticeSound === true}
            disabled={buffer === null || saving || buffer.sessionCompletedNotice === false}
            onChange={(checked) => ports.dispatch({ input: "session-completed-notice-sound", value: checked })}
          />
        </SettingsRow>
      </ConfigurationSection>

      <ConfigurationSection
        title="Text size"
        description="Interface and File viewer preview live as you drag; Terminal updates once you release."
      >
        <UiSettingsSlider
          disabled={buffer === null || saving}
          hint="Everything this window draws except the fixed-height status bar."
          id={uiSliderId}
          label="Interface text size"
          percent={buffer?.fontScalePercent ?? UiSettings.fontRangeConst.defaultPercent}
          range={UiSettings.fontRangeConst}
          onSlide={(percent) =>
          {
            ports.dispatch({ input: "ui-scale", percent })
            UiSettingsPreview.of(stateRef.current)
          }}
        />
        <UiSettingsSlider
          disabled={buffer === null || saving}
          hint="Markdown, source, hex and diff bodies. Toolbar chrome stays at interface size."
          id={fileViewerSliderId}
          label="File viewer text size"
          percent={buffer?.fileViewerFontScalePercent ?? UiSettings.fontRangeConst.defaultPercent}
          range={UiSettings.fontRangeConst}
          onSlide={(percent) =>
          {
            ports.dispatch({ input: "file-viewer-scale", percent })
            UiSettingsPreview.of(stateRef.current)
          }}
        />
        <UiSettingsSlider
          disabled={buffer === null || saving}
          hint="Terminal cells only. Applies after the slider settles to avoid ConPTY reflow glitches."
          id={terminalSliderId}
          label="Terminal text size"
          percent={buffer?.terminalFontScalePercent ?? UiSettings.fontRangeConst.defaultPercent}
          range={UiSettings.fontRangeConst}
          sliderRef={terminalSlider}
          onSlide={(percent) => ports.dispatch({ input: "terminal-scale", percent })}
        />
      </ConfigurationSection>

      <ConfigurationSection title="Scrolling">
        <UiSettingsSlider
          disabled={buffer === null || saving}
          hint="Wheel distance for lists, trees and documents. 100 % is native speed."
          id={scrollSliderId}
          label="Interface scroll speed"
          percent={buffer?.scrollSpeedPercent ?? UiSettings.scrollRangeConst.defaultPercent}
          range={UiSettings.scrollRangeConst}
          onSlide={(percent) =>
          {
            ports.dispatch({ input: "scroll-speed", percent })
            UiSettingsPreview.of(stateRef.current)
          }}
        />
        <UiSettingsSlider
          disabled={buffer === null || saving}
          hint="Terminal scrollback multiplier. Previews immediately while dragging."
          id={terminalScrollSliderId}
          label="Terminal scroll speed"
          percent={buffer?.terminalScrollSpeedPercent ?? UiSettings.scrollRangeConst.defaultPercent}
          range={UiSettings.scrollRangeConst}
          onSlide={(percent) =>
          {
            ports.dispatch({ input: "terminal-scroll-speed", percent })
            UiSettingsPreview.of(stateRef.current)
          }}
        />
      </ConfigurationSection>

      <ConfigurationSection
        title="Terminal colors"
        description="Applies immediately as a preview. Jamat uses the workspace palette; Jamat v1 matches V1."
      >
        <div className="jamat-configuration-ui__theme-cards">
          {UiSettings.terminalThemesConst.map((themeName) => (
            <button
              key={themeName}
              type="button"
              disabled={buffer === null || saving}
              className={themeName === currentTheme
                ? "jamat-configuration-ui__theme-card jamat-configuration-ui__theme-card--active"
                : "jamat-configuration-ui__theme-card"}
              onClick={() => chooseTheme(themeName)}
            >
              <div className={`jamat-configuration-ui__theme-preview jamat-configuration-ui__theme-preview--${themeName}`}>
                <span className="jamat-configuration-ui__theme-prompt">$</span>
                {" git status"}
              </div>
              <span className="jamat-configuration-ui__theme-name">
                {UiSettingsThemeConst.labels[themeName]}
              </span>
            </button>
          ))}
        </div>
        <SettingsRow label="Active palette" htmlFor={terminalThemeId}>
          <select
            className="jamat-settings-select jamat-configuration-ui__select"
            disabled={buffer === null || saving}
            id={terminalThemeId}
            value={currentTheme}
            onChange={(event) => chooseTheme(event.currentTarget.value as TerminalThemeName)}
          >
            {UiSettings.terminalThemesConst.map((name) => (
              <option key={name} value={name}>{UiSettingsThemeConst.labels[name]}</option>
            ))}
          </select>
        </SettingsRow>
      </ConfigurationSection>

      <ConfigurationSection
        title="Sessions tree"
        description="Display only, applied at once. Clearing a nesting toggle draws child rows beside their parent."
      >
        {UiSettingsNestingConst.rows.map((row) =>
        {
          const rowId = `${nestingBaseId}-${row.key}`
          return (
            <SettingsRow key={row.key} label={row.label} htmlFor={rowId}>
              <SettingsSwitch
                id={rowId}
                checked={buffer?.[row.key] !== false}
                disabled={buffer === null || saving}
                onChange={(checked) =>
                {
                  ports.dispatch({ input: "sessions-nest", key: row.key, value: checked })
                  UiSettingsPreview.of(stateRef.current)
                }}
              />
            </SettingsRow>
          )
        })}
        <SettingsRow
          label="Show background shells and script runs in tree"
          htmlFor={showHelpersId}
          description="Hidden by default and always available under Show › Processes."
        >
          <SettingsSwitch
            id={showHelpersId}
            checked={buffer?.sessionsShowHelperProcesses === true}
            disabled={buffer === null || saving}
            onChange={(checked) =>
            {
              ports.dispatch({ input: "sessions-show-helper-processes", value: checked })
              UiSettingsPreview.of(stateRef.current)
            }}
          />
        </SettingsRow>
      </ConfigurationSection>
    </SettingsPage>
  )
}

class UiSettingsThemeConst
{
  static readonly labels: Record<TerminalThemeName, string> = {
    original: "Jamat",
    soft: "Jamat v1",
    vscodeDark: "VS Code Dark",
  }
}

class UiSettingsNestingConst
{
  static readonly rows: readonly { key: UiSettingsNestingKey; label: string }[] = [
    { key: "sessionsNestSubagents", label: "Nest sub-agents" },
    { key: "sessionsNestWorktrees", label: "Nest worktree sessions" },
    { key: "sessionsNestTickets", label: "Nest ticket passes" },
  ]
}

class UiSettingsPreview
{
  static readonly settleMillisecondsConst = 200

  static of(state: UiSettingsModelState): void
  {
    if (state.buffer !== null)
      UiSettingsStore.preview(state.buffer)
  }
}

function UiSettingsSlider(props: {
  disabled: boolean
  hint: string
  id: string
  label: string
  percent: number
  range: UiSettingsRange
  sliderRef?: React.Ref<HTMLInputElement>
  onSlide: (percent: number) => void
}): React.JSX.Element
{
  return (
    <SettingsRow label={props.label} htmlFor={props.id} description={props.hint}>
      <div className="jamat-configuration-ui__slider-group">
        <input
          className="jamat-configuration-ui__slider"
          disabled={props.disabled}
          id={props.id}
          max={props.range.maxPercent}
          min={props.range.minPercent}
          ref={props.sliderRef}
          step={props.range.stepPercent}
          type="range"
          value={props.percent}
          aria-valuetext={`${props.percent} %`}
          onInput={(event) => props.onSlide(Number(event.currentTarget.value))}
        />
        <span className="jamat-configuration-ui__value">{`${props.percent} %`}</span>
      </div>
    </SettingsRow>
  )
}
