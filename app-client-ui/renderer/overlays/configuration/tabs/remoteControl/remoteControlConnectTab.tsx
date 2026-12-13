import { useId } from "react"

import { ConfigurationSection } from "../../configurationSection"
import type { ConfigurationTabProps } from "../../configurationTab.types"
import { SettingsStatusPill } from "../../settingsPrimitives"
import { RemoteControlSettingsModel } from "./remoteControlSettingsModel"
import {
  RemoteControlSettingsScreen,
  RemoteOutcomeLine,
  type RemoteControlBodyProps,
} from "./remoteControlSettingsScreen"

export function RemoteControlConnectTab(props: ConfigurationTabProps): React.JSX.Element
{
  return (
    <RemoteControlSettingsScreen
      title="Connect computer"
      description="Pair another computer by pasting its pairing bundle or entering host:port."
      footerNote="Pairing saves the peer and pins its public key without dialling automatically."
      onDirtyChange={props.onDirtyChange}
      onNavigate={props.onNavigate}
      Body={ConnectBody}
    />
  )
}

function ConnectBody(props: RemoteControlBodyProps): React.JSX.Element
{
  const { state, ports, onNavigate } = props
  const connectId = useId()
  const outcome = state.outcome?.command.command === "pairing-connect" ? state.outcome : null
  const locked = RemoteControlSettingsModel.locked(state)
  const busy = locked || state.running !== null
  const trimmed = state.pairing.text.trim()
  const detectedMode = trimmed.length === 0
    ? null
    : trimmed.startsWith("{")
      ? "Bundle detected"
      : "Address (verify fingerprint)"

  return (
    <>
      <ConfigurationSection title="Address or pairing bundle">
        <div className="jamat-configuration-remote__bundle-head">
          <label className="jamat-configuration-remote__bundle-label" htmlFor={connectId}>
            The computer to reach
          </label>
          {detectedMode !== null && (
            <SettingsStatusPill tone={trimmed.startsWith("{") ? "accent" : "attention"}>
              {detectedMode}
            </SettingsStatusPill>
          )}
        </div>
        <textarea
          id={connectId}
          className="jamat-settings-textarea jamat-configuration-remote__bundle"
          rows={3}
          spellCheck={false}
          placeholder="Paste a pairing bundle, or type host:port"
          disabled={busy}
          value={state.pairing.text}
          onChange={(event) => ports.dispatch({
            input: "pairing-text",
            value: event.currentTarget.value,
          })}
        />
        <p className="jamat-configuration-remote__note">
          A pasted bundle carries that computer’s key, so it is pinned before the first dial. A
          typed host:port pins whatever answers at that address, so read the fingerprint you are
          shown back to the person there before you confirm.
        </p>
        {outcome !== null && (
          <RemoteOutcomeLine
            outcome={outcome}
            action={!outcome.failed && onNavigate
              ? (
                <button
                  type="button"
                  className="jamat-configuration__button jamat-configuration__button--ghost"
                  onClick={() => onNavigate("remoteControlConnections")}
                >
                  Open Remote connections →
                </button>
              )
              : undefined}
          />
        )}
        <div className="jamat-configuration__actions">
          <button
            className="jamat-configuration__button jamat-configuration__button--primary"
            type="button"
            disabled={busy}
            onClick={() => ports.dispatch({ input: "pairing-connect" })}
          >
            {state.running?.command === "pairing-connect" ? "Connecting…" : "Connect"}
          </button>
        </div>
      </ConfigurationSection>
      <ConfigurationSection title="After you connect">
        <p className="jamat-configuration-remote__note">
          Saving a computer does not connect it automatically. Open Remote computers, press Connect,
          then choose the sessions to add to your tree. If the connection needs approval, somebody
          at that computer allows this one in, then you press Connect again.
        </p>
      </ConfigurationSection>
    </>
  )
}
