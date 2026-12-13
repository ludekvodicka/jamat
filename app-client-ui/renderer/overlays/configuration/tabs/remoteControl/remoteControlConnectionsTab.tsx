import { useId } from "react"

import { RemoteControlSettings } from "../../../../../shared/remoteControlSettings"
import type {
  RemoteSettingsInboundPeerDto,
  RemoteSettingsProfileDto,
} from "../../../../../shared/remoteSettingsSnapshot"
import { ConfigurationSection } from "../../configurationSection"
import type { ConfigurationTabProps } from "../../configurationTab.types"
import { SettingsStatusPill } from "../../settingsPrimitives"
import type { RemoteControlSettingsPorts } from "./remoteControlSettingsEffects"
import {
  RemoteControlSettingsModel,
  type RemoteControlSettingsModelState,
} from "./remoteControlSettingsModel"
import {
  RemoteControlSettingsScreen,
  RemoteOutcomeLine,
  type RemoteControlBodyProps,
} from "./remoteControlSettingsScreen"

export function RemoteControlConnectionsTab(props: ConfigurationTabProps): React.JSX.Element
{
  return (
    <RemoteControlSettingsScreen
      title="Remote connections"
      description="Inspect and control outbound computers this machine dials and inbound peers allowed in."
      footerNote="Connection commands apply immediately; revoking an inbound peer disconnects it."
      onDirtyChange={props.onDirtyChange}
      onNavigate={props.onNavigate}
      Body={ConnectionsBody}
    />
  )
}

function ConnectionsBody(props: RemoteControlBodyProps): React.JSX.Element
{
  const { state, snapshot, ports } = props
  return (
    <>
      <ConfigurationSection
        title="Computers this one reaches"
        headerAction={<SettingsStatusPill tone="neutral">{snapshot.profiles.length}</SettingsStatusPill>}
      >
        {snapshot.profiles.length === 0 && (
          <p className="jamat-configuration-remote__note">
            No computer is paired with this one yet. Connect computer is where one is added.
          </p>
        )}
        {snapshot.profiles.map((profile) => (
          <PairedRow key={profile.profileId} profile={profile} state={state} ports={ports} />
        ))}
      </ConfigurationSection>
      <ConfigurationSection
        title="Computers allowed in"
        headerAction={<SettingsStatusPill tone="neutral">{snapshot.inbound.length}</SettingsStatusPill>}
      >
        {snapshot.inbound.length === 0 && (
          <p className="jamat-configuration-remote__note">
            No computer may reach this one. One is added when somebody here answers Allow on the
            dialog an unknown computer’s first connection raises.
          </p>
        )}
        {snapshot.inbound.map((peer) => (
          <AllowedInRow
            key={`${peer.remoteComputerId} ${peer.remoteEndpointId}`}
            peer={peer}
            state={state}
            ports={ports}
          />
        ))}
      </ConfigurationSection>
    </>
  )
}

function statusClassOf(status: RemoteSettingsProfileDto["status"]): string
{
  if (status === "connected")
    return "jamat-configuration-remote__status jamat-configuration-remote__status--ok"
  else if (status === "connecting")
    return "jamat-configuration-remote__status jamat-configuration-remote__status--accent"
  else if (status === "offline")
    return "jamat-configuration-remote__status jamat-configuration-remote__status--danger"
  else
    return "jamat-configuration-remote__status"
}

function PairedRow(props: {
  profile: RemoteSettingsProfileDto
  state: RemoteControlSettingsModelState
  ports: RemoteControlSettingsPorts
}): React.JSX.Element
{
  const { profile, state, ports } = props
  const hostId = useId()
  const portId = useId()
  const last = state.outcome
  const outcome = last !== null
    && "profileId" in last.command
    && last.command.profileId === profile.profileId
    ? last
    : null
  const edit = state.endpointEdit?.profileId === profile.profileId ? state.endpointEdit : null
  const armed = state.forgetAsk === profile.profileId
  const locked = RemoteControlSettingsModel.locked(state)
  const busy = locked || state.running !== null

  return (
    <div className="jamat-configuration-remote__computer" data-profile={profile.profileId}>
      <div className="jamat-configuration-remote__computer-head">
        <div className="jamat-configuration-remote__computer-id">
          <strong>{profile.displayName}</strong>
          <span className="jamat-configuration-remote__endpoint">
            {`${profile.endpoint.host}:${profile.endpoint.port}`}
          </span>
        </div>
        <span className={statusClassOf(profile.status)}>
          {RemoteControlSettingsModel.statusTextOf(profile.status)}
        </span>
      </div>

      {profile.error !== null && (
        <p className="jamat-configuration-remote__error-line">{`Last error: ${profile.error}`}</p>
      )}

      <details className="jamat-configuration-remote__details">
        <summary>
          {`Details · ${profile.applicationVersion ?? "not answered yet"} · Last connected ${RemoteMoment.orAbsent(profile.lastConnectedAt, "never")}`}
        </summary>
        <dl className="jamat-configuration-remote__facts">
          <dt>Fingerprint</dt>
          <dd><code>{profile.fingerprint}</code></dd>
          <dt>Last connected</dt>
          <dd>{RemoteMoment.orAbsent(profile.lastConnectedAt, "never")}</dd>
          <dt>Next retry</dt>
          <dd>{RemoteMoment.orAbsent(profile.nextRetryAt, "none waiting")}</dd>
          <dt>Version over there</dt>
          <dd>{profile.applicationVersion ?? "not answered yet"}</dd>
          <dt>Last error</dt>
          <dd>{profile.error ?? "none"}</dd>
        </dl>
      </details>

      {edit !== null && (
        <div className="jamat-configuration-remote__fields">
          <label htmlFor={hostId}>Host</label>
          <input
            id={hostId}
            className="jamat-settings-input jamat-settings-input--mono"
            type="text"
            spellCheck={false}
            disabled={busy}
            value={edit.host}
            onChange={(event) => ports.dispatch({
              input: "endpoint-host",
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
            disabled={busy}
            value={edit.port}
            onChange={(event) => ports.dispatch({
              input: "endpoint-port",
              value: event.currentTarget.value,
            })}
          />
        </div>
      )}

      {outcome !== null && <RemoteOutcomeLine outcome={outcome} />}

      <div className="jamat-configuration-remote__card-actions">
        <button
          className={profile.status === "connected"
            ? "jamat-configuration__button"
            : "jamat-configuration__button jamat-configuration__button--primary"}
          type="button"
          disabled={busy}
          onClick={() => ports.dispatch({ input: "profile-retry", profileId: profile.profileId })}
        >
          Connect
        </button>
        {edit === null && (
          <button
            className="jamat-configuration__button"
            type="button"
            disabled={busy}
            onClick={() => ports.dispatch({
              input: "endpoint-open",
              profileId: profile.profileId,
              endpoint: profile.endpoint,
            })}
          >
            Edit endpoint
          </button>
        )}
        {edit !== null && (
          <>
            <button
              className="jamat-configuration__button jamat-configuration__button--primary"
              type="button"
              disabled={busy}
              onClick={() => ports.dispatch({ input: "endpoint-save" })}
            >
              Save endpoint
            </button>
            <button
              className="jamat-configuration__button"
              type="button"
              onClick={() => ports.dispatch({ input: "endpoint-cancel" })}
            >
              Cancel
            </button>
          </>
        )}
        <button
          className="jamat-configuration__button jamat-configuration__button--danger"
          type="button"
          disabled={busy}
          onClick={() => ports.dispatch(armed
            ? { input: "forget-confirm" }
            : { input: "forget-ask", profileId: profile.profileId })}
        >
          {armed ? "Confirm forget" : "Forget"}
        </button>
        {armed && (
          <button
            className="jamat-configuration__button"
            type="button"
            onClick={() => ports.dispatch({ input: "forget-cancel" })}
          >
            Keep
          </button>
        )}
      </div>
    </div>
  )
}

function AllowedInRow(props: {
  peer: RemoteSettingsInboundPeerDto
  state: RemoteControlSettingsModelState
  ports: RemoteControlSettingsPorts
}): React.JSX.Element
{
  const { peer, state, ports } = props
  const last = state.outcome
  const outcome = last !== null
    && last.command.command === "inbound-revoke"
    && last.command.remoteEndpointId === peer.remoteEndpointId
    ? last
    : null
  const busy = RemoteControlSettingsModel.locked(state) || state.running !== null

  return (
    <div className="jamat-configuration-remote__computer" data-inbound={peer.remoteEndpointId}>
      <div className="jamat-configuration-remote__computer-head">
        <div className="jamat-configuration-remote__computer-id">
          <strong>{peer.displayName}</strong>
        </div>
        <span
          className={peer.connected
            ? "jamat-configuration-remote__live jamat-configuration-remote__live--now"
            : "jamat-configuration-remote__live"}
        >
          {peer.connected ? "connected now" : "not connected"}
        </span>
      </div>
      <dl className="jamat-configuration-remote__facts">
        <dt>Fingerprint</dt>
        <dd><code>{peer.fingerprint}</code></dd>
        <dt>Allowed</dt>
        <dd>{RemoteMoment.of(peer.addedAt)}</dd>
      </dl>
      {outcome !== null && <RemoteOutcomeLine outcome={outcome} />}
      <div className="jamat-configuration-remote__card-actions">
        <button
          className="jamat-configuration__button jamat-configuration__button--danger"
          type="button"
          disabled={busy}
          onClick={() => ports.dispatch({
            input: "inbound-revoke",
            remoteComputerId: peer.remoteComputerId,
            remoteEndpointId: peer.remoteEndpointId,
          })}
        >
          Revoke
        </button>
      </div>
    </div>
  )
}

class RemoteMoment
{
  static of(timestamp: number): string
  {
    return new Date(timestamp).toLocaleString()
  }

  static orAbsent(timestamp: number | null, absent: string): string
  {
    if (timestamp === null) return absent
    return RemoteMoment.of(timestamp)
  }
}
