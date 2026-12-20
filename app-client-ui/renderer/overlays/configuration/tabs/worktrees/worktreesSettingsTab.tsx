import { useEffect, useId, useRef, useState } from "react"

import { SetupFamilies } from "../../../../../../lib-orchestrator/projectSetup/setupFamilies"
import type { FinishEnding } from "../../../../../../lib-orchestrator/worktrees/worktreeExecution"
import { WorktreeSettings } from "../../../../../shared/worktreeSettings"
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
import "./worktreesSettings.css"
import {
  WorktreesSettingsEffects,
  type WorktreesSettingsPorts,
} from "./worktreesSettingsEffects"
import {
  WorktreesSettingsModel,
  type WorktreesSettingsModelState,
  type WorktreesProjectState,
} from "./worktreesSettingsModel"

const newlineConst = "\n"

/**
 * What a session installs after its worktree is cut, Finish defaults, and optional project-level
 * `.worktree.json` editing.
 */
export function WorktreesSettingsTab(props: ConfigurationTabProps): React.JSX.Element
{
  const [start] = useState(() => WorktreesSettingsModel.initial())
  const [state, setState] = useState<WorktreesSettingsModelState>(start.state)
  const stateRef = useRef(start.state)
  const reportedDirty = useRef(false)
  const dirtyChange = useRef(props.onDirtyChange)
  const mounted = useRef(true)
  dirtyChange.current = props.onDirtyChange
  const pnpmId = useId()
  const endingId = useId()
  const promptId = useId()
  const excludesId = useId()
  const intents = useRef(props.worktreeSetupIntents)

  useEffect(() =>
  {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  const [ports] = useState<WorktreesSettingsPorts>(() =>
  {
    const self: WorktreesSettingsPorts = {
      dispatch: (input) =>
      {
        if (!mounted.current) return
        const step = WorktreesSettingsModel.transition(stateRef.current, input)
        stateRef.current = step.state
        setState(step.state)
        const modified = WorktreesSettingsModel.isModified(step.state)
        if (modified !== reportedDirty.current)
        {
          reportedDirty.current = modified
          dirtyChange.current(modified)
        }
        for (const effect of step.effects)
          void WorktreesSettingsEffects.run(effect, self)
      },
    }
    return self
  })

  useEffect(() =>
  {
    for (const effect of start.effects)
      void WorktreesSettingsEffects.run(effect, ports)
    const intent = intents.current?.consume() ?? null
    if (intent !== null) ports.dispatch({ input: "project-opened", intent })
  }, [intents, ports, start.effects])

  const saving = state.saving !== null
  const machineModified = WorktreesSettingsModel.machineModified(state)
  const globalVirtualStore = state.buffer?.node.pnpm.globalVirtualStore ?? false
  const finishEnding: FinishEnding = state.buffer?.finishEnding ?? "remove"
  const continuePrompt = state.buffer?.continuePrompt ?? WorktreeSettings.defaultContinuePromptConst

  return (
    <SettingsPage
      className="jamat-configuration-worktrees"
      header={(
        <SettingsPageHeader
          breadcrumb="Git & SVN"
          title="Worktrees"
          description="Setup acceleration for new worktrees, Finish defaults and optional project-scoped .worktree.json."
        />
      )}
      footer={(
        <SettingsSaveBar
          dirty={machineModified}
          saving={saving}
          canSave={machineModified}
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

      {state.project !== null && (
        <ProjectSetupCard project={state.project} ports={ports} />
      )}

      <ConfigurationSection
        title="This machine"
        description="Stored in config.json and applied to new worktrees unless a project declares .worktree.json."
      >
        {state.buffer === null && (
          <p className="jamat-configuration-worktrees__note">Reading config.json…</p>
        )}
        <SettingsRow
          label="pnpm: global virtual store"
          htmlFor={pnpmId}
          description={<code>{`${SetupFamilies.pnpmGlobalVirtualStoreVariableConst}=true`}</code>}
        >
          <SettingsSwitch
            id={pnpmId}
            checked={globalVirtualStore}
            disabled={state.buffer === null || saving}
            onChange={(checked) => ports.dispatch({
              input: "pnpm-global-virtual-store",
              value: checked,
            })}
          />
        </SettingsRow>
        <p className="jamat-configuration-worktrees__note">
          Set for detected <code>pnpm install</code> and every script, agent and terminal inside that
          worktree. Existing worktrees keep their original value. Next.js projects with Turbopack
          also need <code>turbopack.root</code> above the store.
        </p>
      </ConfigurationSection>

      <ConfigurationSection title="Finish">
        <SettingsRow
          label="Default Finish ending"
          htmlFor={endingId}
          description="Preselected in Finish unless a worker proposal or .worktree.json chooses another ending."
        >
          <select
            id={endingId}
            className="jamat-settings-select jamat-configuration-worktrees__select"
            disabled={state.buffer === null || saving}
            value={finishEnding}
            onChange={(event) => ports.dispatch({
              input: "finish-ending",
              value: event.currentTarget.value as FinishEnding,
            })}
          >
            <option value="remove">Publish and remove worktree</option>
            <option value="continue">Publish, continue in main copy</option>
            <option value="keep">Publish, keep worktree</option>
          </select>
        </SettingsRow>

        <SettingsRow
          label="Prompt after continuing in the main copy"
          htmlFor={promptId}
          stacked
          headAction={(
            <button
              className="jamat-configuration__button jamat-configuration__button--ghost"
              type="button"
              disabled={state.buffer === null || saving || continuePrompt === WorktreeSettings.defaultContinuePromptConst}
              onClick={() => ports.dispatch({
                input: "continue-prompt",
                value: WorktreeSettings.defaultContinuePromptConst,
              })}
            >
              Reset prompt
            </button>
          )}
        >
          <textarea
            id={promptId}
            className="jamat-settings-textarea jamat-configuration-worktrees__prompt"
            rows={4}
            disabled={state.buffer === null || saving}
            value={continuePrompt}
            onChange={(event) => ports.dispatch({
              input: "continue-prompt",
              value: event.currentTarget.value,
            })}
            onBlur={() => ports.dispatch({ input: "continue-prompt-blur" })}
          />
        </SettingsRow>
        <p className="jamat-configuration-worktrees__note">
          Placeholders: <code>{"{revisions}"}</code> and <code>{"{path}"}</code>. Clearing the text restores the default.
        </p>
      </ConfigurationSection>

      <ConfigurationSection title="Backups">
        <SettingsRow
          label="Left out of backups"
          htmlFor={excludesId}
          stacked
          headAction={(
            <button
              className="jamat-configuration__button jamat-configuration__button--ghost"
              type="button"
              disabled={state.buffer === null || saving || sameLines(
                state.buffer.backupExcludes, WorktreeSettings.defaultBackupExcludesConst)}
              onClick={() => ports.dispatch({
                input: "backup-excludes",
                value: [...WorktreeSettings.defaultBackupExcludesConst],
              })}
            >
              Reset patterns
            </button>
          )}
        >
          <BackupExcludesField
            id={excludesId}
            value={state.buffer?.backupExcludes ?? null}
            disabled={state.buffer === null || saving}
            onChange={(value) => ports.dispatch({ input: "backup-excludes", value })}
          />
        </SettingsRow>
        <p className="jamat-configuration-worktrees__note">
          One glob per line, relative to the working copy root, for example <code>**/.aidocs/temp</code>.
          A match leaves out its whole subtree from the copy saved before a main copy UPDATE and from
          setup output checks, and stops blocking a landed row when a deleted path leaves only matching
          content behind. The content stays on disk: <code>svn update</code> never deletes
          unversioned files. <code>*</code> and <code>**</code> do not match names that start with a dot.
        </p>
      </ConfigurationSection>

      <details className="jamat-configuration-worktrees__details">
        <summary className="jamat-configuration-worktrees__summary">
          <span>Setup precedence &amp; built-in families</span>
          <span className="jamat-configuration-worktrees__summary-meta">
            {`${SetupFamilies.catalogConst.length} families`}
          </span>
        </summary>
        <div className="jamat-configuration-worktrees__reference">
          <ol className="jamat-configuration-worktrees__tiers">
            <li>
              <code>.worktree.json</code> in the project
              <span>travels with the repository, and beats everything</span>
            </li>
            <li>
              this machine
              <span>the switches above</span>
            </li>
            <li>
              the family&apos;s built-in default
              <span>read-only</span>
            </li>
          </ol>
          <p className="jamat-configuration-worktrees__note">
            A project matching no family installs nothing, and its session row says so.
          </p>
          <div className="jamat-configuration-worktrees__families">
            <table>
              <thead>
                <tr>
                  <th scope="col">Family</th>
                  <th scope="col">Installs with</th>
                  <th scope="col">Picked by</th>
                </tr>
              </thead>
              <tbody>
                {SetupFamilies.catalogConst.map((family) => (
                  <tr key={family.familyId} data-family={family.familyId}>
                    <td>{family.title}</td>
                    <td>
                      {family.tools.map((tool) => <code key={tool.toolId}>{tool.command}</code>)
                        .reduce<React.ReactNode[]>(
                        (all, entry, index) => index === 0 ? [entry] : [...all, " | ", entry],
                        [],
                      )}
                    </td>
                    <td>{family.tools.map((tool) => tool.marker).join(", ")}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </details>
    </SettingsPage>
  )
}

function sameLines(left: readonly string[], right: readonly string[]): boolean
{
  return left.length === right.length && left.every((line, index) => line === right[index])
}

/**
 * The backup exclude patterns as raw text, so Enter and a half-typed line work; the model gets the
 * trimmed non-empty lines. The text is replaced only when the buffer changes from outside the field
 * (load, reset, discard), which is a list this field did not send.
 */
function BackupExcludesField(props: {
  id: string
  value: readonly string[] | null
  disabled: boolean
  onChange: (value: string[]) => void
}): React.JSX.Element
{
  const [draftText, setDraftText] = useState(() => props.value?.join(newlineConst) ?? "")
  const typed = useRef<readonly string[] | null>(null)

  useEffect(() =>
  {
    if (props.value !== null && props.value !== typed.current)
      setDraftText(props.value.join(newlineConst))
  }, [props.value])

  return (
    <textarea
      id={props.id}
      className="jamat-settings-textarea jamat-configuration-worktrees__excludes"
      rows={3}
      spellCheck={false}
      placeholder="**/.aidocs/temp"
      disabled={props.disabled}
      value={draftText}
      onChange={(event) =>
      {
        const raw = event.currentTarget.value
        const value = raw.split(newlineConst).map((line) => line.trim()).filter((line) => line !== "")
        setDraftText(raw)
        typed.current = value
        props.onChange(value)
      }}
    />
  )
}

/**
 * Project-scoped `.worktree.json` setup editor. Holds raw multiline draft text locally so Enter
 * and trailing spaces work naturally, while dispatching parsed command lines to the model.
 */
function ProjectSetupCard(props: {
  project: WorktreesProjectState
  ports: WorktreesSettingsPorts
}): React.JSX.Element
{
  const { project, ports } = props
  const saving = project.saving !== null
  const [draftText, setDraftText] = useState<string>(
    () => project.buffer === null ? "" : project.buffer.join(newlineConst),
  )
  const syncedLoadedRef = useRef(project.loaded)
  const syncedNullRef = useRef(project.buffer === null)

  useEffect(() =>
  {
    if (project.buffer !== null && (syncedNullRef.current || syncedLoadedRef.current !== project.loaded))
    {
      syncedNullRef.current = false
      syncedLoadedRef.current = project.loaded
      setDraftText(project.buffer.join(newlineConst))
    }
  }, [project.buffer, project.loaded])

  return (
    <ConfigurationSection
      title={`This project: ${project.intent.projectName}`}
      description={`${project.intent.projectPath} (.worktree.json)`}
      tone="accent"
      headerAction={<SettingsStatusPill tone="accent">Repository file</SettingsStatusPill>}
    >
      {project.problem !== null && (
        <p className="jamat-configuration__problem" role="alert">{project.problem}</p>
      )}
      {project.buffer === null && !project.readOnly && (
        <p className="jamat-configuration-worktrees__note">Reading .worktree.json…</p>
      )}
      {project.buffer !== null && (
        <>
          <textarea
            className="jamat-settings-textarea jamat-configuration-worktrees__setup"
            aria-label="Setup commands, one per line"
            rows={4}
            spellCheck={false}
            placeholder="One setup command per line (e.g. pnpm install)"
            disabled={saving}
            value={draftText}
            onChange={(event) =>
            {
              const raw = event.currentTarget.value
              setDraftText(raw)
              ports.dispatch({
                input: "project-edited",
                setup: raw.split(newlineConst).map((line) => line.trim()).filter((line) => line !== ""),
              })
            }}
          />
          <p className="jamat-configuration-worktrees__note">
            {project.loaded === null
              ? "This project declares nothing of its own; the family default installs it."
              : "Saving changes what this project declares, so the next session in it asks once "
                + "whether these commands may run."}
          </p>
          <div className="jamat-configuration__actions">
            <button
              className="jamat-configuration__button jamat-configuration__button--primary"
              type="button"
              disabled={saving}
              onClick={() => ports.dispatch({ input: "project-save" })}
            >
              {saving ? "Saving…" : "Save .worktree.json"}
            </button>
          </div>
        </>
      )}
    </ConfigurationSection>
  )
}
