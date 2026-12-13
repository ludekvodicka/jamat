import { useEffect, useRef, useState } from "react"

import { AppClientUiReport } from "../../../../../shared/appClientUiReport"
import type { RemoteSettingsSnapshotDto } from "../../../../../shared/remoteSettingsSnapshot"
import { IpcSnapshotReader } from "../../../../ipc/ipcSnapshotReader"
import type { ConfigurationTabId } from "../../configurationTab.types"
import { SettingsPage, SettingsPageHeader, SettingsStatusFooter } from "../../settingsPrimitives"
import "./remoteControlSettings.css"
import {
  RemoteControlSettingsEffects,
  type RemoteControlSettingsPorts,
} from "./remoteControlSettingsEffects"
import {
  RemoteControlSettingsModel,
  type RemoteControlSettingsModelState,
  type RemoteControlSettingsOutcome,
} from "./remoteControlSettingsModel"

/** What a screen's own body is handed, once there is a document to draw at all. */
export interface RemoteControlBodyProps {
  state: RemoteControlSettingsModelState
  snapshot: RemoteSettingsSnapshotDto
  ports: RemoteControlSettingsPorts
  onNavigate?: (tab: ConfigurationTabId) => void
}

/**
 * Shared state, snapshot reader and Settings chrome wrapper for the three Network screens.
 */
export function RemoteControlSettingsScreen(props: {
  title: string
  description: string
  footerNote?: string
  onDirtyChange: (dirty: boolean) => void
  onNavigate?: (tab: ConfigurationTabId) => void
  headerAction?: (body: RemoteControlBodyProps) => React.ReactNode
  renderFooter?: (body: RemoteControlBodyProps) => React.ReactNode
  Body: (body: RemoteControlBodyProps) => React.JSX.Element
}): React.JSX.Element
{
  const [start] = useState(() => RemoteControlSettingsModel.initial())
  const [state, setState] = useState<RemoteControlSettingsModelState>(start.state)
  const stateRef = useRef(start.state)
  const reportedDirty = useRef(false)
  const dirtyChange = useRef(props.onDirtyChange)
  const mounted = useRef(true)
  dirtyChange.current = props.onDirtyChange

  useEffect(() =>
  {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  const [ports] = useState<RemoteControlSettingsPorts>(() =>
  {
    const self: RemoteControlSettingsPorts = {
      dispatch: (input) =>
      {
        if (!mounted.current) return
        const step = RemoteControlSettingsModel.transition(stateRef.current, input)
        stateRef.current = step.state
        setState(step.state)
        const modified = RemoteControlSettingsModel.isModified(step.state)
        if (modified !== reportedDirty.current)
        {
          reportedDirty.current = modified
          dirtyChange.current(modified)
        }
        for (const effect of step.effects)
          void RemoteControlSettingsEffects.run(effect, self)
      },
    }
    return self
  })

  useEffect(() =>
  {
    const reader = new IpcSnapshotReader<RemoteSettingsSnapshotDto>(
      {
        subject: "The remote control settings",
        read: () => window.appClient.remoteSettings.get(),
        subscribe: (onChanged) => window.appClient.onRemoteChanged(onChanged),
        reportError: (message) => AppClientUiReport.error(message),
      },
      (snapshot) => ports.dispatch({ input: "snapshot", value: snapshot }),
      (problem) => ports.dispatch({ input: "read-problem", problem }),
    )
    return reader.start()
  }, [ports])

  const snapshot = state.snapshot
  const Body = props.Body
  const bodyProps: RemoteControlBodyProps | null = snapshot === null
    ? null
    : { state, snapshot, ports, onNavigate: props.onNavigate }

  const footer = bodyProps !== null && props.renderFooter
    ? props.renderFooter(bodyProps)
    : props.footerNote
      ? <SettingsStatusFooter>{props.footerNote}</SettingsStatusFooter>
      : undefined

  return (
    <SettingsPage
      className="jamat-configuration-remote"
      header={(
        <SettingsPageHeader
          breadcrumb="Devices & Network › Network"
          title={props.title}
          description={props.description}
          action={bodyProps !== null && props.headerAction ? props.headerAction(bodyProps) : undefined}
        />
      )}
      footer={footer}
    >
      {state.readProblem !== null && (
        <p className="jamat-configuration__problem" role="alert">{state.readProblem}</p>
      )}
      {snapshot === null && (
        <p className="jamat-configuration-remote__note">Reading remote control settings…</p>
      )}
      {snapshot !== null && snapshot.sectionDamaged && (
        <p className="jamat-configuration__problem" role="alert">
          The remoteControl section of config.json holds something its owner cannot read. Nothing
          here can be written until that file is repaired by hand.
        </p>
      )}
      {bodyProps !== null && <Body {...bodyProps} />}
    </SettingsPage>
  )
}

export function RemoteOutcomeLine(props: {
  outcome: RemoteControlSettingsOutcome
  action?: React.ReactNode
}): React.JSX.Element
{
  const { outcome } = props
  if (outcome.failed)
    return <p className="jamat-configuration__problem" role="alert">{outcome.text}</p>
  return (
    <div className="jamat-settings-success" role="status">
      <span>{outcome.text}</span>
      {props.action && <>{" "}{props.action}</>}
    </div>
  )
}
