import { useId } from "react"

import { RemoteControlSettings } from "../../../../../shared/remoteControlSettings"
import { ConfigurationSection } from "../../configurationSection"
import type { ConfigurationTabProps } from "../../configurationTab.types"
import {
  SettingsRow,
  SettingsSaveBar,
  SettingsStatusPill,
  SettingsSwitch,
} from "../../settingsPrimitives"
import { RemoteControlSettingsModel } from "./remoteControlSettingsModel"
import {
  RemoteControlSettingsScreen,
  RemoteOutcomeLine,
  type RemoteControlBodyProps,
} from "./remoteControlSettingsScreen"

export function RemoteControlThisComputerTab(props: ConfigurationTabProps): React.JSX.Element
{
  return (
    <RemoteControlSettingsScreen
      title="This computer"
      description="Configure this machine's network listener, inspect its public identity and copy its pairing bundle."
      onDirtyChange={props.onDirtyChange}
      onNavigate={props.onNavigate}
      headerAction={({ snapshot }) =>
      {
        const runtime = snapshot.listener.runtime
        if (runtime.status === "listening")
          return <SettingsStatusPill tone="ok" dot>{`Listening :${runtime.actualPort}`}</SettingsStatusPill>
        else if (runtime.status === "starting")
          return <SettingsStatusPill tone="accent" dot>Starting…</SettingsStatusPill>
        else if (runtime.status === "failed")
          return <SettingsStatusPill tone="danger" dot>Listener failed</SettingsStatusPill>
        else
          return <SettingsStatusPill tone="neutral" dot>Disabled</SettingsStatusPill>
      }}
      renderFooter={({ state, ports }) =>
      {
        const locked = RemoteControlSettingsModel.locked(state)
        const saving = state.listener.saving !== null
        const disabled = locked || state.listener.buffer === null || saving
        const modified = RemoteControlSettingsModel.isModified(state)
        return (
          <SettingsSaveBar
            dirty={modified}
            saving={saving}
            canSave={!locked && modified}
            resetLabel="Reset to default"
            resetDisabled={disabled}
            onReset={() => ports.dispatch({ input: "reset" })}
            onSave={() => ports.dispatch({ input: "save" })}
          />
        )
      }}
      Body={ThisComputerBody}
    />
  )
}

function ThisComputerBody(props: RemoteControlBodyProps): React.JSX.Element
{
  const { state, snapshot, ports } = props
  const enabledId = useId()
  const bindHostId = useId()
  const portId = useId()
  const advertisedHostId = useId()
  const copyOutcome = state.outcome?.command.command === "copy-bundle" ? state.outcome : null
  const locked = RemoteControlSettingsModel.locked(state)
  const saving = state.listener.saving !== null
  const buffer = state.listener.buffer
  const disabled = locked || buffer === null || saving
  const runtime = snapshot.listener.runtime
  const listening = runtime.status === "listening"
  const copyDisabled = locked || snapshot.bundleText === null || state.running !== null
  const runtimeClass = runtime.status === "listening"
    ? "jamat-configuration-remote__runtime jamat-configuration-remote__runtime--ok"
    : runtime.status === "failed"
      ? "jamat-configuration-remote__runtime jamat-configuration-remote__runtime--danger"
      : "jamat-configuration-remote__runtime"

  return (
    <>
      <ConfigurationSection title="Listener">
        {state.listener.problem !== null && (
          <p className="jamat-configuration__problem" role="alert">{state.listener.problem}</p>
        )}
        <SettingsRow
          label="Let paired computers reach this one"
          htmlFor={enabledId}
          description="Nothing listens on the network until this is on and the bind below succeeds."
        >
          <SettingsSwitch
            id={enabledId}
            disabled={disabled}
            checked={buffer?.enabled ?? false}
            onChange={(checked) => ports.dispatch({
              input: "listener-enabled",
              value: checked,
            })}
          />
        </SettingsRow>
        <div className="jamat-configuration-remote__fields">
          <label htmlFor={bindHostId}>Bind address</label>
          <input
            id={bindHostId}
            className="jamat-settings-input jamat-settings-input--mono"
            type="text"
            spellCheck={false}
            placeholder="0.0.0.0"
            disabled={disabled}
            value={buffer?.bindHost ?? ""}
            onChange={(event) => ports.dispatch({
              input: "listener-bind-host",
              value: event.currentTarget.value,
            })}
          />
          <label htmlFor={portId}>Port</label>
          <input
            id={portId}
            className="jamat-settings-input"
            type="number"
            min={RemoteControlSettings.portMinConst}
            max={RemoteControlSettings.portMaxConst}
            step={1}
            disabled={disabled}
            value={buffer?.port ?? RemoteControlSettings.defaultValue().listener.port}
            onChange={(event) => ports.dispatch({
              input: "listener-port",
              value: Number(event.currentTarget.value),
            })}
          />
          <label htmlFor={advertisedHostId}>Advertised address</label>
          <input
            id={advertisedHostId}
            className="jamat-settings-input jamat-settings-input--mono"
            type="text"
            spellCheck={false}
            placeholder="LAN or VPN IP (e.g. 10.0.0.10)"
            disabled={disabled}
            value={buffer?.advertisedHost ?? ""}
            onChange={(event) => ports.dispatch({
              input: "listener-advertised-host",
              value: event.currentTarget.value,
            })}
          />
        </div>
        <p className="jamat-configuration-remote__note">
          The advertised address is what the pairing bundle tells the other computer to dial, so it
          is the one this machine is reachable at rather than the one it binds.
        </p>
        <p className={runtimeClass}>
          {`Listener: ${RemoteControlSettingsModel.runtimeTextOf(runtime)}`}
        </p>
      </ConfigurationSection>

      <ConfigurationSection title="Identity">
        <dl className="jamat-configuration-remote__facts">
          <dt>Name</dt>
          <dd>{snapshot.identity.displayName}</dd>
          <dt>Fingerprint</dt>
          <dd><code>{snapshot.identity.fingerprint}</code></dd>
        </dl>
        <p className="jamat-configuration-remote__note">
          The fingerprint is what the person at the other computer reads back before they trust
          this one. The name proves nothing and is only there to tell two machines apart.
        </p>
      </ConfigurationSection>

      <ConfigurationSection title="Pairing bundle">
        {!listening && (
          <p className="jamat-configuration-remote__warning">
            Nothing is listening here, so a bundle copied now points the other computer at an
            address that will refuse it. Turn the listener on above first.
          </p>
        )}
        {snapshot.bundleText === null && (
          <p className="jamat-configuration-remote__warning">
            No pairing bundle has been published, so there is nothing to copy. It is written at
            start and again after every successful bind.
          </p>
        )}
        <p className="jamat-configuration-remote__note">
          The bundle is what somebody at the other computer pastes into its Connect computer
          screen. It carries this computer’s public key and its advertised address, and no secret
          of any kind.
        </p>
        {copyOutcome !== null && <RemoteOutcomeLine outcome={copyOutcome} />}
        <div className="jamat-configuration__actions">
          <button
            className="jamat-configuration__button"
            type="button"
            disabled={copyDisabled}
            onClick={() => ports.dispatch({ input: "copy-bundle" })}
          >
            Copy pairing bundle
          </button>
        </div>
      </ConfigurationSection>
    </>
  )
}
