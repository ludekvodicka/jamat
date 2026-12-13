import { useEffect, useId, useRef, useState } from "react"

import type { VersioningMode } from "../../../../../../lib-orchestrator/git/git.types"
import {
  FileChangesSettings,
  type FileChangesPrimaryVcs,
} from "../../../../../shared/fileChangesSettings"
import {
  VersioningSettings,
  type VersioningDiffTool,
  type VersioningFinishCommands,
} from "../../../../../shared/versioningSettings"
import { ConfigurationSection } from "../../configurationSection"
import type { ConfigurationTabProps } from "../../configurationTab.types"
import {
  SettingsPage,
  SettingsPageHeader,
  SettingsRow,
  SettingsSaveBar,
  SettingsSwitch,
} from "../../settingsPrimitives"
import {
  FileChangesSettingsEffects,
  type FileChangesSettingsPorts,
} from "../fileChanges/fileChangesSettingsEffects"
import {
  FileChangesSettingsModel,
  type FileChangesSettingsModelState,
} from "../fileChanges/fileChangesSettingsModel"
import "./versioningSettings.css"
import {
  VersioningSettingsEffects,
  type VersioningSettingsPorts,
} from "./versioningSettingsEffects"
import {
  VersioningSettingsModel,
  type VersioningSettingsModelState,
} from "./versioningSettingsModel"

const modeLabelsConst: Readonly<Record<VersioningMode, { title: string; detail: string }>> = {
  checkpoints: {
    title: "Checkpoints",
    detail: "Fresh SVN checkout or project Git branch for isolated sessions; AI checkpoints stay in .checkpoints/store.git.",
  },
  git: {
    title: "Project Git",
    detail: "Work goes straight into the project's own .git. Projects without .git refuse isolated sessions.",
  },
}

/**
 * Unified Versioning and File changes settings: four cohesive cards backed by one sticky Save bar
 * that writes `versioning` and/or `fileChanges` only when modified.
 */
export function VersioningSettingsTab(props: ConfigurationTabProps): React.JSX.Element
{
  const [vStart] = useState(() => VersioningSettingsModel.initial())
  const [vState, setVState] = useState<VersioningSettingsModelState>(vStart.state)
  const vStateRef = useRef(vStart.state)

  const [fcStart] = useState(() => FileChangesSettingsModel.initial())
  const [fcState, setFcState] = useState<FileChangesSettingsModelState>(fcStart.state)
  const fcStateRef = useRef(fcStart.state)

  // Preserve custom diff arguments when temporarily clearing executable path.
  const [preservedDiffArgs, setPreservedDiffArgs] = useState<string>("\"$1\" \"$2\"")

  const mounted = useRef(true)
  const reportedDirty = useRef(false)
  const dirtyChange = useRef(props.onDirtyChange)
  dirtyChange.current = props.onDirtyChange

  const modeId = useId()
  const primaryVcsId = useId()
  const activateId = useId()
  const idleId = useId()
  const returnId = useId()
  const withinId = useId()
  const closeId = useId()
  const diffExecId = useId()
  const diffArgsId = useId()
  const finishSvnId = useId()
  const finishGitId = useId()

  useEffect(() =>
  {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  const syncDirty = (): void =>
  {
    const modified = VersioningSettingsModel.isModified(vStateRef.current)
      || FileChangesSettingsModel.isModified(fcStateRef.current)
    if (modified !== reportedDirty.current)
    {
      reportedDirty.current = modified
      dirtyChange.current(modified)
    }
  }

  const [vPorts] = useState<VersioningSettingsPorts>(() =>
  {
    const self: VersioningSettingsPorts = {
      dispatch: (input) =>
      {
        if (!mounted.current) return
        const step = VersioningSettingsModel.transition(vStateRef.current, input)
        vStateRef.current = step.state
        setVState(step.state)
        syncDirty()
        for (const effect of step.effects)
          void VersioningSettingsEffects.run(effect, self)
      },
    }
    return self
  })

  const [fcPorts] = useState<FileChangesSettingsPorts>(() =>
  {
    const self: FileChangesSettingsPorts = {
      dispatch: (input) =>
      {
        if (!mounted.current) return
        const step = FileChangesSettingsModel.transition(fcStateRef.current, input)
        fcStateRef.current = step.state
        setFcState(step.state)
        syncDirty()
        for (const effect of step.effects)
          void FileChangesSettingsEffects.run(effect, self)
      },
    }
    return self
  })

  useEffect(() =>
  {
    for (const effect of vStart.effects)
      void VersioningSettingsEffects.run(effect, vPorts)
    for (const effect of fcStart.effects)
      void FileChangesSettingsEffects.run(effect, fcPorts)
  }, [vStart.effects, vPorts, fcStart.effects, fcPorts])

  const vModified = VersioningSettingsModel.isModified(vState)
  const fcModified = FileChangesSettingsModel.isModified(fcState)
  const modified = vModified || fcModified
  const saving = vState.saving !== null || fcState.saving !== null
  const vDisabled = vState.buffer === null || saving
  const fcDisabled = fcState.buffer === null || saving

  const mode = vState.buffer?.mode ?? VersioningSettings.defaultModeConst
  const primaryVcs = fcState.buffer?.primaryVcs ?? FileChangesSettings.defaultPrimaryVcsConst
  const activateOnCommit = vState.buffer?.activateSessionOnCommit !== false
  const returnAfterCommit = vState.buffer?.returnToPreviousSessionAfterCommit !== false
  const switchIdle = vState.buffer?.switchAfterIdleSeconds ?? VersioningSettings.defaultSwitchAfterIdleSecondsConst
  const returnWithin = vState.buffer?.returnToPreviousSessionWithinMinutes ?? VersioningSettings.defaultReturnWithinMinutesConst
  const closeOnSuccess = vState.buffer?.closeCommitOnSuccess !== false

  const tool = vState.buffer?.diffTool ?? VersioningSettings.defaultValue().diffTool
  const externalTool = tool.kind === "external"
    ? tool
    : { kind: "external" as const, command: "", argumentTemplate: preservedDiffArgs }
  const diffValid = VersioningSettings.isDiffTool(tool)

  const commands = vState.buffer?.finishCommitCommands ?? VersioningSettings.defaultFinishCommitCommandsConst
  const commandsValid = VersioningSettings.isFinishCommands(commands)

  const allValid = diffValid && commandsValid
  const validationMessage = !diffValid
    ? "Fix external diff arguments"
    : !commandsValid
      ? "Fix Finish commit commands"
      : null

  const updateDiffTool = (value: VersioningDiffTool): void =>
  {
    if (value.kind === "external")
      setPreservedDiffArgs(value.argumentTemplate)
    vPorts.dispatch({ input: "diffTool", value })
  }

  const updateFinishCommand = (vcs: keyof VersioningFinishCommands, value: string): void =>
    vPorts.dispatch({ input: "finishCommitCommands", value: { ...commands, [vcs]: value } })

  const saveAll = (): void =>
  {
    if (vModified)
      vPorts.dispatch({ input: "save" })
    if (fcModified)
      fcPorts.dispatch({ input: "save" })
  }

  const resetAll = (): void =>
  {
    vPorts.dispatch({ input: "reset" })
    fcPorts.dispatch({ input: "reset" })
  }

  const discardAll = (): void =>
  {
    if (vState.loaded !== null)
      vPorts.dispatch({ input: "loaded", value: vState.loaded })
    if (fcState.loaded !== null)
      fcPorts.dispatch({ input: "loaded", value: fcState.loaded })
  }

  return (
    <SettingsPage
      className="jamat-configuration-versioning"
      header={(
        <SettingsPageHeader
          breadcrumb="Git & SVN"
          title="Versioning"
          description="AI checkpoint storage, File changes primary VCS, commit review behavior, external diff and Finish commands."
        />
      )}
      footer={(
        <SettingsSaveBar
          dirty={modified}
          saving={saving}
          canSave={modified && allValid}
          validationMessage={validationMessage}
          resetLabel="Reset to defaults"
          resetDisabled={(vState.buffer === null && fcState.buffer === null) || saving}
          onReset={resetAll}
          onDiscard={vState.loaded !== null || fcState.loaded !== null ? discardAll : undefined}
          onSave={saveAll}
        />
      )}
    >
      {vState.problem !== null && (
        <p className="jamat-configuration__problem" role="alert">{vState.problem}</p>
      )}
      {fcState.problem !== null && (
        <p className="jamat-configuration__problem" role="alert">{fcState.problem}</p>
      )}
      {(vState.buffer === null || fcState.buffer === null) && (
        <p className="jamat-configuration-versioning__note">Reading config.json…</p>
      )}

      <ConfigurationSection title="Version control">
        <SettingsRow
          label="Where AI work is versioned"
          htmlFor={modeId}
          description={modeLabelsConst[mode].detail}
        >
          <select
            id={modeId}
            className="jamat-settings-select jamat-configuration-versioning__select"
            disabled={vDisabled}
            value={mode}
            onChange={(event) => vPorts.dispatch({
              input: "mode",
              value: event.currentTarget.value as VersioningMode,
            })}
          >
            {VersioningSettings.modeOptionsConst.map((value) => (
              <option key={value} value={value}>{modeLabelsConst[value].title}</option>
            ))}
          </select>
        </SettingsRow>

        <SettingsRow
          label="Primary version control"
          htmlFor={primaryVcsId}
          description="Used by File changes when both Git and SVN exist and the caller has no temporary choice."
        >
          <select
            id={primaryVcsId}
            className="jamat-settings-select jamat-configuration-versioning__select"
            disabled={fcDisabled}
            value={primaryVcs}
            onChange={(event) => fcPorts.dispatch({
              input: "primary-vcs",
              value: event.currentTarget.value as FileChangesPrimaryVcs,
            })}
          >
            {FileChangesSettings.primaryVcsOptionsConst.map((value) => (
              <option key={value} value={value}>{value === "git" ? "Git" : "SVN"}</option>
            ))}
          </select>
        </SettingsRow>
      </ConfigurationSection>

      <ConfigurationSection title="Commit dialog">
        <SettingsRow
          label="Activate session when an agent opens a commit dialog"
          htmlFor={activateId}
          description="When disabled, the dialog opens in the background and the session shows a red exclamation mark."
        >
          <SettingsSwitch
            id={activateId}
            checked={activateOnCommit}
            disabled={vDisabled}
            onChange={(checked) => vPorts.dispatch({ input: "activateSessionOnCommit", value: checked })}
          />
        </SettingsRow>

        <SettingsRow
          label="Switch after idle without typing"
          htmlFor={idleId}
          description="Waiting reviews, merges or approvals hold while you type and come forward after this delay. 0 switches immediately."
          nested
        >
          <span className="jamat-settings-number">
            <input
              id={idleId}
              className="jamat-settings-input jamat-settings-number__input"
              type="number"
              min={0}
              max={VersioningSettings.maxSwitchAfterIdleSecondsConst}
              step={1}
              disabled={vDisabled}
              value={switchIdle}
              onChange={(event) => vPorts.dispatch({
                input: "switchAfterIdleSeconds",
                value: Number(event.currentTarget.value),
              })}
            />
            <span className="jamat-settings-number__unit">sec</span>
          </span>
        </SettingsRow>

        <SettingsRow
          label="Return to the previous session after the commit"
          htmlFor={returnId}
          description="After an automatic switch, return when the commit succeeds or closes."
          nested
          disabled={vDisabled || !activateOnCommit}
        >
          <SettingsSwitch
            id={returnId}
            checked={returnAfterCommit}
            disabled={vDisabled || !activateOnCommit}
            onChange={(checked) => vPorts.dispatch({
              input: "returnToPreviousSessionAfterCommit",
              value: checked,
            })}
          />
        </SettingsRow>

        <SettingsRow
          label="Only within opening window"
          htmlFor={withinId}
          description="Reviews open longer stay in front. 0 disables the time limit."
          nested
          disabled={vDisabled || !activateOnCommit || !returnAfterCommit}
        >
          <span className="jamat-settings-number">
            <input
              id={withinId}
              className="jamat-settings-input jamat-settings-number__input"
              type="number"
              min={0}
              max={VersioningSettings.maxReturnWithinMinutesConst}
              step={1}
              disabled={vDisabled || !activateOnCommit || !returnAfterCommit}
              value={returnWithin}
              onChange={(event) => vPorts.dispatch({
                input: "returnToPreviousSessionWithinMinutes",
                value: Number(event.currentTarget.value),
              })}
            />
            <span className="jamat-settings-number__unit">min</span>
          </span>
        </SettingsRow>

        <SettingsRow
          label="Close commit dialog after a successful commit"
          htmlFor={closeId}
          description="Failed commits and SVN updates always keep the dialog open for review."
        >
          <SettingsSwitch
            id={closeId}
            checked={closeOnSuccess}
            disabled={vDisabled}
            onChange={(checked) => vPorts.dispatch({ input: "closeCommitOnSuccess", value: checked })}
          />
        </SettingsRow>
      </ConfigurationSection>

      <ConfigurationSection
        title="External diff viewer"
        description="Adds Show external diff to commit file menus. Internal diff and double-click are unchanged."
        headerAction={(
          <button
            className="jamat-configuration__button"
            type="button"
            disabled={vDisabled}
            onClick={() => updateDiffTool(VersioningSettings.tortoiseMerge())}
          >
            TortoiseMerge preset
          </button>
        )}
      >
        <SettingsRow label="Executable" htmlFor={diffExecId} stacked>
          <input
            id={diffExecId}
            className="jamat-settings-input jamat-settings-input--mono jamat-configuration-versioning__field-input"
            disabled={vDisabled}
            placeholder="Leave empty to use internal diff viewer only"
            value={externalTool.command}
            onChange={(event) => updateDiffTool(event.currentTarget.value.trim()
              ? { ...externalTool, command: event.currentTarget.value }
              : { kind: "internal" })}
          />
        </SettingsRow>
        <SettingsRow
          label="Arguments"
          htmlFor={diffArgsId}
          description="Use $1 for the original file and $2 for the working file. Quote arguments containing spaces."
          stacked
          disabled={vDisabled || tool.kind === "internal"}
        >
          <input
            id={diffArgsId}
            className={!diffValid
              ? "jamat-settings-input jamat-settings-input--mono jamat-settings-input--invalid jamat-configuration-versioning__field-input"
              : "jamat-settings-input jamat-settings-input--mono jamat-configuration-versioning__field-input"}
            disabled={vDisabled || tool.kind === "internal"}
            value={externalTool.argumentTemplate}
            onChange={(event) => updateDiffTool({ ...externalTool, argumentTemplate: event.currentTarget.value })}
          />
        </SettingsRow>
        {!diffValid && (
          <p role="alert" className="jamat-settings-alert">
            Enter arguments containing $1 and $2 with matching quotes.
          </p>
        )}
      </ConfigurationSection>

      <ConfigurationSection
        title="Finish commit commands"
        description="Typed into a main-copy session when choosing Commit & close or Commit & continue. Slash commands such as /commit-svn work too."
      >
        <SettingsRow label="SVN" htmlFor={finishSvnId} stacked>
          <input
            id={finishSvnId}
            className={!commandsValid
              ? "jamat-settings-input jamat-settings-input--invalid jamat-configuration-versioning__field-input"
              : "jamat-settings-input jamat-configuration-versioning__field-input"}
            disabled={vDisabled}
            value={commands.svn}
            onChange={(event) => updateFinishCommand("svn", event.currentTarget.value)}
          />
        </SettingsRow>
        <SettingsRow label="Git" htmlFor={finishGitId} stacked>
          <input
            id={finishGitId}
            className={!commandsValid
              ? "jamat-settings-input jamat-settings-input--invalid jamat-configuration-versioning__field-input"
              : "jamat-settings-input jamat-configuration-versioning__field-input"}
            disabled={vDisabled}
            value={commands.git}
            onChange={(event) => updateFinishCommand("git", event.currentTarget.value)}
          />
        </SettingsRow>
        {!commandsValid && (
          <p role="alert" className="jamat-settings-alert">
            Enter one line for each, at most {VersioningSettings.maxFinishCommandLengthConst} characters.
          </p>
        )}
      </ConfigurationSection>
    </SettingsPage>
  )
}
