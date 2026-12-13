import { useEffect, useRef, useState } from "react"

import type { SessionGroup, SessionGroupDefinition } from "../../../../../shared/sessionsGroupsState"
import { ConfigurationSection } from "../../configurationSection"
import type { ConfigurationTabProps } from "../../configurationTab.types"
import { SettingsPage, SettingsPageHeader, SettingsSaveBar } from "../../settingsPrimitives"
import "./sessionGroupsSettings.css"
import {
  SessionGroupsSettingsEffects,
  type SessionGroupsSettingsPorts,
} from "./sessionGroupsSettingsEffects"
import {
  SessionGroupsSettingsModel,
  type SessionGroupsSettingsModelState,
} from "./sessionGroupsSettingsModel"

/**
 * The sections of the sessions tree: add one, name it, order it, take it away.
 */
export function SessionGroupsSettingsTab(props: ConfigurationTabProps): React.JSX.Element
{
  const [start] = useState(() => SessionGroupsSettingsModel.initial())
  const [state, setState] = useState<SessionGroupsSettingsModelState>(start.state)
  const stateRef = useRef(start.state)
  const reportedDirty = useRef(false)
  const dirtyChange = useRef(props.onDirtyChange)
  dirtyChange.current = props.onDirtyChange
  const [removing, setRemoving] = useState<SessionGroup | null>(null)
  const [newTitle, setNewTitle] = useState("")
  const [addProblem, setAddProblem] = useState<string | null>(null)

  const [ports] = useState<SessionGroupsSettingsPorts>(() =>
  {
    const self: SessionGroupsSettingsPorts = {
      dispatch: (input) =>
      {
        const step = SessionGroupsSettingsModel.transition(stateRef.current, input)
        stateRef.current = step.state
        setState(step.state)
        const modified = SessionGroupsSettingsModel.isModified(step.state)
        if (modified !== reportedDirty.current)
        {
          reportedDirty.current = modified
          dirtyChange.current(modified)
        }
        for (const effect of step.effects)
          void SessionGroupsSettingsEffects.run(effect, self)
      },
    }
    return self
  })

  useEffect(() =>
  {
    for (const effect of start.effects)
      void SessionGroupsSettingsEffects.run(effect, ports)
  }, [ports, start.effects])

  const groups = state.buffer
  const problem = SessionGroupsSettingsModel.problemOf(state)
  const modified = SessionGroupsSettingsModel.isModified(state)

  const addGroup = (): void =>
  {
    if (groups === null || newTitle.trim().length === 0)
      return
    const beforeCount = groups.length
    ports.dispatch({ input: "add", title: newTitle })
    if ((stateRef.current.buffer?.length ?? 0) === beforeCount)
    {
      setAddProblem("Enter a group name containing letters or digits so a CLI id can be created.")
      return
    }
    setAddProblem(null)
    setNewTitle("")
  }

  return (
    <SettingsPage
      className="jamat-configuration-session-groups"
      header={(
        <SettingsPageHeader
          breadcrumb="Workspace"
          title="Session groups"
          description="Order of sections in the sessions tree. Empty sections stay hidden; CLI ids are fixed at creation."
        />
      )}
      footer={(
        <SettingsSaveBar
          dirty={modified}
          saving={state.saving !== null}
          canSave={modified && problem === null}
          resetLabel="Restore defaults"
          resetDisabled={groups === null || state.saving !== null}
          validationMessage={problem !== null ? "Fix validation error" : null}
          onReset={() =>
          {
            setRemoving(null)
            ports.dispatch({ input: "reset" })
          }}
          onDiscard={state.loaded !== null
            ? () =>
            {
              setRemoving(null)
              ports.dispatch({ input: "loaded", value: state.loaded! })
            }
            : undefined}
          onSave={() => ports.dispatch({ input: "save" })}
        />
      )}
    >
      {state.problem !== null && (
        <p className="jamat-configuration__problem" role="alert">{state.problem}</p>
      )}
      <ConfigurationSection
        title="Sessions tree sections"
        description="Built-in sections (Pinned, Sessions) can be reordered to control what sits above or below your own groups."
      >
        {groups === null
          ? <p className="jamat-configuration-session-groups__note">Reading config.json…</p>
          : (
              <>
                <div className="jamat-configuration-session-groups__header" aria-hidden="true">
                  <span>Section name</span>
                  <span>CLI --group</span>
                  <span className="jamat-configuration-session-groups__header-order">Order</span>
                  <span>Action</span>
                </div>
                <ul className="jamat-configuration-session-groups__rows">
                  {groups.map((definition, index) => (
                    <SessionGroupRow
                      definition={definition}
                      first={index === 0}
                      key={definition.id}
                      last={index === groups.length - 1}
                      ports={ports}
                      removing={removing === definition.id}
                      onRemoving={setRemoving}
                    />
                  ))}
                </ul>
              </>
            )}
        <div className="jamat-configuration-session-groups__add">
          <input
            className="jamat-configuration-session-groups__title jamat-configuration-session-groups__add-field"
            value={newTitle}
            aria-label="Name of the new group"
            placeholder="New group name…"
            disabled={groups === null}
            onChange={(event) =>
            {
              setNewTitle(event.target.value)
              if (addProblem !== null)
                setAddProblem(null)
            }}
            onKeyDown={(event) =>
            {
              if (event.key === "Enter")
              {
                event.preventDefault()
                addGroup()
              }
            }}
          />
          <button
            className="jamat-configuration__button"
            disabled={groups === null || newTitle.trim().length === 0}
            type="button"
            onClick={addGroup}
          >
            Add group
          </button>
        </div>
        {addProblem !== null && (
          <p className="jamat-configuration-session-groups__refusal" role="status">{addProblem}</p>
        )}
        <p className="jamat-configuration-session-groups__note">
          The id beside each name is what <code>--group</code> takes on the command line.
        </p>
      </ConfigurationSection>
      {problem !== null && (
        <p className="jamat-configuration-session-groups__refusal" role="status">{problem}</p>
      )}
    </SettingsPage>
  )
}

/**
 * One section row with five fixed grid children so columns align across built-in and custom rows.
 */
function SessionGroupRow(props: {
  definition: SessionGroupDefinition
  first: boolean
  last: boolean
  ports: SessionGroupsSettingsPorts
  removing: boolean
  onRemoving: (id: SessionGroup | null) => void
}): React.JSX.Element
{
  const { definition, ports } = props
  const fixed = SessionGroupsSettingsModel.isFixed(definition)
  return (
    <li className="jamat-configuration-session-groups__entry">
      <input
        className="jamat-configuration-session-groups__title"
        value={definition.title}
        disabled={fixed}
        aria-label={`Name of ${definition.id}`}
        title={fixed
          ? `${definition.title} is always a section and cannot be renamed or removed. Move it to `
            + "decide where the others sit around it."
          : undefined}
        onChange={(event) =>
          ports.dispatch({ input: "rename", id: definition.id, title: event.target.value })}
      />
      <code className="jamat-configuration-session-groups__id" title="--group on the command line">
        {definition.id}
      </code>
      <button
        className="jamat-configuration__button jamat-configuration-session-groups__move"
        disabled={props.first}
        type="button"
        aria-label={`Move ${definition.title} up`}
        onClick={() => ports.dispatch({ input: "move", id: definition.id, delta: -1 })}
      >
        ↑
      </button>
      <button
        className="jamat-configuration__button jamat-configuration-session-groups__move"
        disabled={props.last}
        type="button"
        aria-label={`Move ${definition.title} down`}
        onClick={() => ports.dispatch({ input: "move", id: definition.id, delta: 1 })}
      >
        ↓
      </button>
      {fixed
        ? <span className="jamat-configuration-session-groups__locked">Built-in</span>
        : props.removing
          ? (
            <div className="jamat-configuration-session-groups__confirm-cell">
              <button
                className="jamat-configuration__button jamat-configuration__button--danger"
                type="button"
                aria-label={`Remove ${definition.title} and unfile its sessions`}
                onClick={() =>
                {
                  ports.dispatch({ input: "remove", id: definition.id })
                  props.onRemoving(null)
                }}
              >
                Confirm
              </button>
              <button
                className="jamat-configuration__button jamat-configuration-session-groups__cancel"
                type="button"
                aria-label="Cancel removal"
                onClick={() => props.onRemoving(null)}
              >
                ×
              </button>
            </div>
          )
          : (
            <button
              className="jamat-configuration__button"
              type="button"
              aria-label={`Remove ${definition.title}`}
              onClick={() => props.onRemoving(definition.id)}
            >
              Remove
            </button>
          )}
    </li>
  )
}
