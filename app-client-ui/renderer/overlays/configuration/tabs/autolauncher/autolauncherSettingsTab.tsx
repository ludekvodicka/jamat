import type { AutolauncherSnapshot } from "../../../../../shared/autolauncher"
import { ConfigurationSection } from "../../configurationSection"
import type { ConfigurationTabProps } from "../../configurationTab.types"
import {
  SettingsPage,
  SettingsPageHeader,
  SettingsStatusFooter,
  SettingsStatusPill,
} from "../../settingsPrimitives"
import { useAutolauncherSettings } from "./useAutolauncherSettings"
import { AutolauncherTargetDetails, AutolauncherTargetEditor } from "./autolauncherTargetEditor"
import "./autolauncherSettings.css"

export function AutolauncherSettingsTab(props: ConfigurationTabProps): React.JSX.Element
{
  const { state, setInvitation, setRecipe, confirmTemporary, enable, retrySavedConnection, disable, refresh } = useAutolauncherSettings(props.onDirtyChange)
  const { snapshot } = state
  const busy = state.pending !== null || (snapshot !== null && snapshot.operation !== "idle")
  const locked = snapshot === null || !snapshot.supported || busy
  const otherProfile = snapshot !== null && snapshot.installed && !snapshot.installedForThisProfile
  const canRetrySavedConnection = state.failedCommand === "enable" && snapshot?.connectionReady === true
  const invalidTarget = state.checking || !state.selection || state.inspection?.availability.state !== "available"
    || !!state.inspection.warning && !state.selection.temporaryPathConfirmed

  return (
    <SettingsPage
      className="jamat-configuration-autolauncher"
      header={(
        <SettingsPageHeader
          breadcrumb="Devices & Network"
          title="Autolauncher"
          description="Start this Jamat remotely from the Jamat relay even when Jamat is closed (Windows UAC on apply)."
          action={(
            <button className="jamat-configuration__button" type="button" disabled={busy} onClick={refresh}>
              Refresh status
            </button>
          )}
        />
      )}
      footer={(
        <SettingsStatusFooter>
          You must remain signed in to Windows. Enabling, updating or disabling Autolauncher may show a Windows administrator permission prompt (UAC).
        </SettingsStatusFooter>
      )}
    >
      <ConfigurationSection title="Remote startup">
        {snapshot === null && (
          <p className="jamat-configuration-autolauncher__status-line" role="status">Reading Autolauncher status…</p>
        )}
        {snapshot !== null && !snapshot.supported && (
          <p className="jamat-configuration-autolauncher__note">Autolauncher is available on Windows only.</p>
        )}
        {snapshot !== null && (
          <>
            <div className="jamat-configuration-autolauncher__summary">
              <div className="jamat-configuration-autolauncher__stat">
                <span className="jamat-configuration-autolauncher__stat-label">Installation</span>
                <SettingsStatusPill tone={snapshot.installedForThisProfile ? "ok" : snapshot.installed ? "attention" : "neutral"} dot>
                  {installationText(snapshot)}
                </SettingsStatusPill>
              </div>
              <div className="jamat-configuration-autolauncher__stat">
                <span className="jamat-configuration-autolauncher__stat-label">Launcher</span>
                <SettingsStatusPill tone={snapshot.running ? "ok" : "neutral"} dot>
                  {snapshot.running ? "Running" : "Stopped"}
                </SettingsStatusPill>
              </div>
              <div className="jamat-configuration-autolauncher__stat">
                <span className="jamat-configuration-autolauncher__stat-label">MiniWol connection</span>
                <SettingsStatusPill tone={snapshot.connectionReady ? "accent" : "attention"}>
                  {snapshot.connectionReady ? "Configured" : "Invitation required"}
                </SettingsStatusPill>
              </div>
            </div>
            {snapshot.launcherUrl !== null && (
              <dl className="jamat-configuration-autolauncher__details">
                <dt>Launcher address</dt><dd>{snapshot.launcherUrl}</dd>
              </dl>
            )}
          </>
        )}
      </ConfigurationSection>

      {snapshot !== null && (
        <details className="jamat-configuration-autolauncher__details-box">
          <summary className="jamat-configuration-autolauncher__details-trigger">
            <span>Profile &amp; installed target details</span>
            <span className="jamat-configuration-autolauncher__details-meta">
              {snapshot.installedTarget ? "Profile & installed" : "Profile"}
            </span>
          </summary>
          <div className="jamat-configuration-autolauncher__details-body">
            <p className="jamat-configuration-autolauncher__note">
              The selected target uses this profile and runtime channel.
            </p>
            <dl className="jamat-configuration-autolauncher__details">
              <dt>Profile directory</dt><dd>{snapshot.target.configDir}</dd>
              <dt>Profile identity</dt><dd>{snapshot.target.configIdentity}</dd>
              <dt>Runtime channel</dt><dd>{channelText(snapshot.target.runtimeChannel)}</dd>
            </dl>
            {snapshot.installedTarget && (
              <AutolauncherTargetDetails view={snapshot.installedTarget} />
            )}
          </div>
        </details>
      )}

      {snapshot?.currentTarget.recipe && (
        <ConfigurationSection
          title="Selected target"
          headerAction={state.inspection
            ? (
              <SettingsStatusPill
                tone={state.inspection.availability.state === "available" ? "ok" : "danger"}
              >
                {state.inspection.availability.state === "available" ? "Available" : state.inspection.availability.state}
              </SettingsStatusPill>
            )
            : undefined}
        >
          <AutolauncherTargetEditor
            snapshot={snapshot}
            recipe={state.selection?.recipe ?? snapshot.currentTarget.recipe}
            disabled={locked}
            onChange={setRecipe}
          />
          {state.checking && (
            <p className="jamat-configuration-autolauncher__status-line">Checking target…</p>
          )}
          {state.inspection && <AutolauncherTargetDetails view={state.inspection} />}
          {state.inspection?.warning && (
            <div className="jamat-configuration-autolauncher__warning">
              <p>{state.inspection.warning}</p>
              <label className="jamat-configuration-autolauncher__checkbox">
                <input
                  type="checkbox"
                  disabled={locked}
                  checked={state.selection?.temporaryPathConfirmed ?? false}
                  onChange={(event) => confirmTemporary(event.target.checked)}
                />
                Keep this exact temporary location
              </label>
            </div>
          )}
          <p className="jamat-configuration-autolauncher__note">
            Applying a target updates the installed launcher and may show Windows UAC. The existing pairing and key are kept.
          </p>
        </ConfigurationSection>
      )}

      <ConfigurationSection title="Setup">
        <label className="jamat-configuration-autolauncher__invitation">
          <span>MiniWol invitation</span>
          <input
            className="jamat-settings-input"
            type="password"
            autoComplete="off"
            spellCheck={false}
            aria-describedby="autolauncher-invitation-hint"
            placeholder="Paste the one-time invitation from the Jamat relay"
            value={state.invitation}
            disabled={locked}
            onChange={(event) => setInvitation(event.target.value)}
          />
        </label>
        <p id="autolauncher-invitation-hint" className="jamat-configuration-autolauncher__note">
          Copy a one-time invitation for this PC from the Jamat relay (Nastavit spouštění Jamatu), paste it here, then enable
          Autolauncher. {snapshot?.connectionReady && "Leave this empty to keep the existing connection."}
        </p>
        {otherProfile && (
          <p className="jamat-configuration-autolauncher__warning" role="note">
            Autolauncher currently starts another profile: <strong>{snapshot.installedConfigDir ?? "Unknown profile directory"}</strong>.
            {" "}Replacing it will make remote startup open this Jamat instead.
            {" "}To disable it, open Settings &gt; Autolauncher in the Jamat profile that owns this installation.
          </p>
        )}
        {state.readProblem !== null && <p className="jamat-configuration__problem" role="alert">{state.readProblem}</p>}
        {state.problem !== null && <p className="jamat-configuration__problem" role="alert">{state.problem}</p>}
        {snapshot?.problem && snapshot.problem !== state.problem && (
          <p className="jamat-configuration__problem" role="alert">{snapshot.problem}</p>
        )}
        {canRetrySavedConnection && (
          <p className="jamat-configuration-autolauncher__note">
            A MiniWol connection is saved. Retry installation with that connection, or paste a new invitation to replace it.
          </p>
        )}
        {state.outcome !== null && <p className="jamat-settings-success" role="status">{state.outcome}</p>}
        {busy && (
          <p className="jamat-configuration-autolauncher__status-line" role="status">
            {pendingText(state.pending, snapshot?.operation ?? "idle")}
          </p>
        )}
        <div className="jamat-configuration__actions">
          <button
            className="jamat-configuration__button jamat-configuration__button--primary"
            type="button"
            disabled={locked || invalidTarget || (!snapshot?.connectionReady && state.invitation.trim().length === 0)}
            onClick={canRetrySavedConnection ? retrySavedConnection : enable}
          >
            {canRetrySavedConnection ? "Retry with saved connection"
              : otherProfile ? "Replace other profile with this Jamat"
              : snapshot?.installed ? "Apply target and update launcher" : "Enable for this Jamat"}
          </button>
          <button
            className="jamat-configuration__button jamat-configuration__button--danger"
            type="button"
            disabled={locked || !snapshot?.installed || !snapshot.installedForThisProfile}
            onClick={disable}
          >
            Disable
          </button>
        </div>
      </ConfigurationSection>
    </SettingsPage>
  )
}

function installationText(snapshot: AutolauncherSnapshot): string
{
  if (!snapshot.installed) return "Not installed"
  return snapshot.installedForThisProfile ? "Installed for this Jamat" : "Installed for another profile"
}

function channelText(channel: AutolauncherSnapshot["target"]["runtimeChannel"]): string
{
  if (channel === "development") return "Development"
  else if (channel === "production") return "Production"
  else throw new Error("Unknown Autolauncher runtime channel")
}

function pendingText(pending: "enable" | "disable" | null, operation: AutolauncherSnapshot["operation"]): string
{
  if (pending === "enable") return "Installing Autolauncher. Complete the Windows permission prompt if shown…"
  else if (pending === "disable") return "Disabling Autolauncher. Complete the Windows permission prompt if shown…"
  else if (pending !== null) throw new Error("Unknown Autolauncher command")
  if (operation === "installing") return "Installing Autolauncher…"
  else if (operation === "removing") return "Disabling Autolauncher…"
  else if (operation === "idle") return ""
  else throw new Error("Unknown Autolauncher operation")
}
