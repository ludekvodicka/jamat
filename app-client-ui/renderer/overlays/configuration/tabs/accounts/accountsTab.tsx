import { useEffect, useRef, useState } from "react"
import type { AccountView } from "../../../../../../lib-orchestrator/agentAccounts/agentAccountsApi.types"
import type { AntigravityLoginsView } from "../../../../../../lib-orchestrator/agentAccounts/antigravityLoginsApi.types"
import { AppClientUiReport } from "../../../../../shared/appClientUiReport"
import { ErrorText } from "../../../../../shared/errorText"
import { AppControl } from "../../../../ipc/appControl"
import { IpcSnapshotReader } from "../../../../ipc/ipcSnapshotReader"
import type { ConfigurationTabProps } from "../../configurationTab.types"
import { ConfigurationSection } from "../../configurationSection"
import {
  SettingsPage,
  SettingsPageHeader,
  SettingsStatusFooter,
  SettingsStatusPill,
  type SettingsPillTone,
} from "../../settingsPrimitives"
import { AccountsTabModel, type AccountAction } from "./accountsTabModel"
import type { UsageAccount, UsageSnapshot } from "../../../../../../lib-orchestrator/rateMonitor/usageApi.types"
import { UsageModel } from "../../../../usage/usageModel"
import { QuotaWindow } from "../../../../usage/usageParts"
import "./accountsTab.css"

function accountStateTone(state: AccountView["state"]): SettingsPillTone
{
  if (state === "active") return "ok"
  else if (state === "pending-login" || state === "needs-login") return "attention"
  else if (state === "disabled") return "neutral"
  else
    throw new Error(`Unknown account state: ${String(state)}`)
}

function AccountQuota({ label, quota, now }: { label: string; quota: UsageAccount | undefined; now: number }): React.JSX.Element
{
  if (quota === undefined) return <p className="jamat-accounts__note">No quota reading</p>
  const note = UsageModel.readingNote(quota)
  return (
    <div className="jamat-accounts__quota" role="group" aria-label={`${label} quota`}>
      <QuotaWindow label={`${label} 5-hour used`} name="5h" window={UsageModel.window(quota, UsageModel.sessionMinutesConst)} now={now} />
      <QuotaWindow label={`${label} weekly used`} name="Week" window={UsageModel.window(quota, UsageModel.weeklyMinutesConst)} now={now} />
      {note !== null && <SettingsStatusPill tone="neutral">{note}</SettingsStatusPill>}
    </div>
  )
}

function accountScope(account: AccountView): string
{
  return `account/${account.agentId}/${account.accountId}`
}

function antigravitySlotScope(slotId: string): string
{
  return `antigravity/${slotId}`
}

const antigravityScopeConst = "antigravity"

function antigravityStatusText(view: AntigravityLoginsView): string
{
  if (!view.currentPresent)
    return view.loginInProgress ? "Current login: waiting for sign-in in Login: Antigravity…" : "Current login: none (cleared)"
  const active = view.logins.find((slot) => slot.id === view.activeSlotId)
  const detail = view.currentEmail ? ` (${view.currentEmail}${view.currentPlanTier ? ` · ${view.currentPlanTier}` : ""})` : ""
  return active ? `Current login: stored as ${active.label}${detail}` : `Current login: signed in, not stored${detail}`
}

export function AccountsTab(props: ConfigurationTabProps): React.JSX.Element
{
  const [accounts, setAccounts] = useState<readonly AccountView[] | null>(null)
  const [antigravityLogins, setAntigravityLogins] = useState<AntigravityLoginsView | null>(null)
  const [antigravityReadProblem, setAntigravityReadProblem] = useState<string | null>(null)
  const [label, setLabel] = useState("")
  const [antigravityLabel, setAntigravityLabel] = useState("")
  const [confirmClearAntigravity, setConfirmClearAntigravity] = useState(false)
  const [removingAntigravity, setRemovingAntigravity] = useState<string | null>(null)
  const [rename, setRename] = useState<{ accountId: string; label: string } | null>(null)
  const [removing, setRemoving] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  // A refusal shows beside the control that caused it: the page-level alert is out of view once the list scrolls.
  const [problem, setProblem] = useState<{ text: string; scope: string | null } | null>(null)
  const [copied, setCopied] = useState<string | null>(null)
  const [usage, setUsage] = useState<UsageSnapshot | null>(null)
  const [usageProblem, setUsageProblem] = useState<string | null>(null)
  const [readProblem, setReadProblem] = useState<string | null>(null)
  const reader = useRef<IpcSnapshotReader<readonly AccountView[]> | null>(null)
  const antigravityReader = useRef<IpcSnapshotReader<AntigravityLoginsView> | null>(null)
  const mounted = useRef(false)
  const writing = useRef(false)
  const reportedDirty = useRef(false)
  const dirtyChange = useRef(props.onDirtyChange)
  dirtyChange.current = props.onDirtyChange

  useEffect(() =>
  {
    mounted.current = true
    const listeners = new Set<() => void>()
    const stopChannel = window.appClient.onAgentSettingsChanged(() =>
    {
      for (const listener of listeners) listener()
    })
    const subscribe = (listener: () => void): (() => void) =>
    {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    }
    const snapshot = new IpcSnapshotReader({
      subject: "Accounts",
      read: () => AppControl.value("accounts.list", {}),
      subscribe,
      reportError: (message) => AppClientUiReport.error(message),
    }, setAccounts, setReadProblem)
    const antigravitySnapshot = new IpcSnapshotReader({
      subject: "Antigravity logins",
      read: () => AppControl.value("accounts.antigravity.list", {}),
      subscribe,
      reportError: (message) => AppClientUiReport.error(message),
    }, setAntigravityLogins, setAntigravityReadProblem)
    reader.current = snapshot
    antigravityReader.current = antigravitySnapshot
    const stop = snapshot.start()
    const stopAntigravity = antigravitySnapshot.start()
    return () =>
    {
      mounted.current = false
      reader.current = null
      antigravityReader.current = null
      stop()
      stopAntigravity()
      stopChannel()
    }
  }, [])

  useEffect(() => new IpcSnapshotReader({
    subject: "Account quota",
    read: () => AppControl.value("usage.get", {}),
    subscribe: (listener) => window.appClient.onUsageChanged(listener),
    reportError: (message) => AppClientUiReport.error(message),
  }, setUsage, setUsageProblem).start(), [])

  const dirty = label !== "" || antigravityLabel !== "" || rename !== null
  useEffect(() =>
  {
    if (dirty === reportedDirty.current) return
    reportedDirty.current = dirty
    dirtyChange.current(dirty)
  }, [dirty])

  async function run(action: AccountAction, scope: string | null = null): Promise<void>
  {
    if (writing.current) return
    writing.current = true
    setBusy(true)
    setProblem(null)
    try
    {
      const failure = await AccountsTabModel.run(action)
      if (!mounted.current) return
      setProblem(failure === null ? null : { text: failure, scope })
      if (failure === null)
      {
        setLabel("")
        setAntigravityLabel("")
        setConfirmClearAntigravity(false)
        setRemovingAntigravity(null)
        setRename(null)
        setRemoving(null)
      }
    }
    catch (error) { if (mounted.current) setProblem({ text: ErrorText.of(error), scope }) }
    finally
    {
      writing.current = false
      if (mounted.current)
      {
        setBusy(false)
        reader.current?.refresh()
        antigravityReader.current?.refresh()
      }
    }
  }

  async function copyLink(account: AccountView, link: string): Promise<void>
  {
    setCopied(null)
    const written = await window.appClient.clipboard.writeText(link)
    if (!mounted.current) return
    if (written.ok) setCopied(account.accountId)
    else setProblem({ text: `Copying the sign-in link failed: ${written.error}`, scope: accountScope(account) })
  }

  function scopedProblem(scope: string | null): React.JSX.Element | null
  {
    if (problem === null || problem.scope !== scope) return null
    return <p className="jamat-configuration__problem" role="alert">{problem.text}</p>
  }

  return (
    <SettingsPage
      className="jamat-accounts"
      header={(
        <SettingsPageHeader
          breadcrumb="Agents"
          title="Accounts"
          description="Isolated Claude and Codex profiles with live quota meters, plus saved Antigravity OS logins."
        />
      )}
      footer={(
        <SettingsStatusFooter>
          Account actions apply immediately. Identity comes from local account metadata and does not verify token validity.
        </SettingsStatusFooter>
      )}
    >
      {scopedProblem(null)}
      {readProblem && <p className="jamat-configuration__problem" role="alert">{readProblem}</p>}

      <ConfigurationSection
        title="Add account"
        description="Complete sign-in in the Login terminal tab Jamat opens. For Claude, copy the sign-in link into that account's browser profile."
      >
        <form
          className="jamat-accounts__form"
          onSubmit={(event) => { event.preventDefault(); void run({ kind: "add", agentId: "claude", label }) }}
        >
          <label className="jamat-accounts__field">
            Account label
            <input
              className="jamat-settings-input"
              value={label}
              maxLength={100}
              placeholder="e.g. Work, Personal…"
              disabled={busy}
              onChange={(event) => setLabel(event.target.value)}
            />
          </label>
          <button
            type="submit"
            className="jamat-configuration__button jamat-configuration__button--primary"
            disabled={busy || !label.trim()}
          >
            Add Claude account
          </button>
          <button
            type="button"
            className="jamat-configuration__button"
            disabled={busy || !label.trim()}
            onClick={() => void run({ kind: "add", agentId: "codex", label })}
          >
            Add Codex account
          </button>
        </form>
      </ConfigurationSection>

      {accounts === null && <p className="jamat-accounts__note">Reading accounts…</p>}
      {usageProblem && <p className="jamat-accounts__note">Quota is not available: {usageProblem}</p>}

      {accounts?.map((account) => (
        <ConfigurationSection
          key={`${account.agentId}/${account.accountId}`}
          title={`${account.agentId}: ${account.label}`}
          headerAction={(
            <div className="jamat-accounts__badges">
              {account.isMain && <SettingsStatusPill tone="accent">Main</SettingsStatusPill>}
              <SettingsStatusPill tone={accountStateTone(account.state)} dot>
                {AccountsTabModel.stateLabel(account.state)}
              </SettingsStatusPill>
            </div>
          )}
        >
          <p className="jamat-accounts__identity">
            {account.identity?.label ?? "No identity recorded"} · {AccountsTabModel.stateLabel(account.state)}
          </p>
          {usage !== null && (
            <AccountQuota
              label={account.label}
              now={usage.capturedAt}
              quota={usage.accounts.find((item) =>
                item.key.agentId === account.agentId && item.key.accountId === account.accountId)}
            />
          )}
          {account.profileProblem && (
            <p role="alert" className="jamat-configuration__problem">{account.profileProblem}</p>
          )}
          {account.loginLink !== undefined && (
            <div className="jamat-accounts__actions">
              <button
                type="button"
                className="jamat-configuration__button"
                onClick={() => void copyLink(account, account.loginLink!)}
              >
                Copy sign-in link
              </button>
              {copied === account.accountId && (
                <span className="jamat-accounts__copied" role="status">
                  Copied. Open it in the browser profile of this account.
                </span>
              )}
            </div>
          )}
          {!account.isMain && (
            <div className="jamat-accounts__actions">
              {AccountsTabModel.canLogin(account.state) && (
                <button
                  type="button"
                  disabled={busy}
                  className="jamat-configuration__button jamat-configuration__button--primary"
                  onClick={() => void run({ kind: "login", accountId: account.accountId }, accountScope(account))}
                >
                  Log in again
                </button>
              )}
              <button
                type="button"
                disabled={busy}
                className="jamat-configuration__button"
                onClick={() => setRename({ accountId: account.accountId, label: account.label })}
              >
                Rename
              </button>
              <button
                type="button"
                disabled={busy}
                className="jamat-configuration__button"
                onClick={() => void run({ kind: "enable", accountId: account.accountId, enabled: account.state === "disabled" }, accountScope(account))}
              >
                {account.state === "disabled" ? "Enable" : "Disable"}
              </button>
              <button
                type="button"
                disabled={busy}
                className="jamat-configuration__button jamat-configuration__button--danger"
                onClick={() => setRemoving(account.accountId)}
              >
                Remove
              </button>
            </div>
          )}
          {rename?.accountId === account.accountId && (
            <form
              className="jamat-accounts__form"
              onSubmit={(event) => { event.preventDefault(); void run({ kind: "rename", ...rename }, accountScope(account)) }}
            >
              <label className="jamat-accounts__field">
                New label
                <input
                  className="jamat-settings-input"
                  value={rename.label}
                  maxLength={100}
                  disabled={busy}
                  onChange={(event) => setRename({ ...rename, label: event.target.value })}
                />
              </label>
              <button
                type="submit"
                disabled={busy || !rename.label.trim()}
                className="jamat-configuration__button jamat-configuration__button--primary"
              >
                Save label
              </button>
              <button
                type="button"
                disabled={busy}
                className="jamat-configuration__button"
                onClick={() => setRename(null)}
              >
                Cancel rename
              </button>
            </form>
          )}
          {removing === account.accountId && (
            <div className="jamat-settings-confirm" role="group" aria-label="Confirm account removal">
              <p className="jamat-settings-confirm__text">
                Remove {account.label} and its private profile? The main profile stays untouched.
              </p>
              <div className="jamat-settings-confirm__actions">
                <button
                  type="button"
                  disabled={busy}
                  className="jamat-configuration__button jamat-configuration__button--danger"
                  onClick={() => void run({ kind: "remove", accountId: account.accountId }, accountScope(account))}
                >
                  Confirm remove
                </button>
                <button
                  type="button"
                  disabled={busy}
                  className="jamat-configuration__button"
                  onClick={() => setRemoving(null)}
                >
                  Cancel removal
                </button>
              </div>
            </div>
          )}
          {scopedProblem(accountScope(account))}
        </ConfigurationSection>
      ))}

      <ConfigurationSection
        title="Antigravity logins"
        description="Save and switch OS credential manager sign-ins for agy."
        headerAction={antigravityLogins?.available
          ? (
            <button
              type="button"
              className="jamat-configuration__button"
              disabled={busy}
              onClick={() => { antigravityReader.current?.refresh(); reader.current?.refresh() }}
            >
              Refresh status
            </button>
          )
          : undefined}
      >
        {antigravityReadProblem && (
          <p className="jamat-configuration__problem" role="alert">{antigravityReadProblem}</p>
        )}
        {scopedProblem(antigravityScopeConst)}
        {antigravityLogins === null && !antigravityReadProblem && (
          <p className="jamat-accounts__note">Reading Antigravity logins…</p>
        )}
        {antigravityLogins !== null && !antigravityLogins.available && (
          <p className="jamat-accounts__note">
            {antigravityLogins.unavailableReason ?? "Antigravity login switching is not available."}
          </p>
        )}
        {antigravityLogins !== null && antigravityLogins.available && (
          <>
            <div className="jamat-accounts__status-box">
              <span>{antigravityStatusText(antigravityLogins)}</span>
              <SettingsStatusPill tone={antigravityLogins.currentPresent ? "ok" : "neutral"} dot>
                {antigravityLogins.currentPresent ? "Signed in" : "None"}
              </SettingsStatusPill>
            </div>
            {antigravityLogins.runningSessionCount > 0 && (
              <p className="jamat-settings-warning">
                {antigravityLogins.runningSessionCount} Antigravity {antigravityLogins.runningSessionCount === 1 ? "session is" : "sessions are"} running.
                Restart or open a new session after switching to use the new login.
              </p>
            )}
            <form
              className="jamat-accounts__form"
              onSubmit={(event) => { event.preventDefault(); void run({ kind: "antigravity-store", label: antigravityLabel }, antigravityScopeConst) }}
            >
              <label className="jamat-accounts__field">
                Store current login as
                <input
                  className="jamat-settings-input"
                  value={antigravityLabel}
                  maxLength={80}
                  placeholder="Slot name…"
                  disabled={busy || !antigravityLogins.currentPresent}
                  onChange={(event) => setAntigravityLabel(event.target.value)}
                />
              </label>
              <button
                type="submit"
                className="jamat-configuration__button jamat-configuration__button--primary"
                disabled={busy || !antigravityLogins.currentPresent || !antigravityLabel.trim()}
              >
                Store current login
              </button>
            </form>
            <div className="jamat-accounts__actions">
              <button
                type="button"
                className="jamat-configuration__button jamat-configuration__button--danger"
                disabled={busy || !antigravityLogins.currentPresent}
                onClick={() => setConfirmClearAntigravity(true)}
              >
                Clear current login
              </button>
              <button
                type="button"
                className="jamat-configuration__button"
                disabled={busy || antigravityLogins.currentPresent}
                onClick={() => void run({ kind: "antigravity-login" }, antigravityScopeConst)}
              >
                New login
              </button>
            </div>
            {confirmClearAntigravity && (
              <div className="jamat-settings-confirm" role="group" aria-label="Confirm clearing Antigravity login">
                <p className="jamat-settings-confirm__text">
                  Clear the active Antigravity login from Windows Credential Manager without running /logout? Store it first if you want to switch back later.
                </p>
                <div className="jamat-settings-confirm__actions">
                  <button
                    type="button"
                    disabled={busy}
                    className="jamat-configuration__button jamat-configuration__button--danger"
                    onClick={() => void run({ kind: "antigravity-clear" }, antigravityScopeConst)}
                  >
                    Confirm clear
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    className="jamat-configuration__button"
                    onClick={() => setConfirmClearAntigravity(false)}
                  >
                    Cancel clear
                  </button>
                </div>
              </div>
            )}
            <p className="jamat-accounts__note">
              To add another account: store the current login, clear it (without /logout), click New login to sign in with agy, then store the new login once status updates.
            </p>
            {antigravityLogins.logins.length === 0
              ? <p className="jamat-accounts__note">No saved Antigravity logins yet.</p>
              : (
                <ul className="jamat-accounts__saved-list">
                  {antigravityLogins.logins.map((slot) => (
                    <li key={slot.id} className="jamat-accounts__saved-item">
                      <div className="jamat-accounts__saved-meta">
                        <strong>{slot.label}</strong>
                        {slot.email && <span>{slot.email}{slot.planTier ? ` · ${slot.planTier}` : ""}</span>}
                        {slot.active && <SettingsStatusPill tone="ok" dot>Active</SettingsStatusPill>}
                      </div>
                      {slot.quota !== null && (
                        <div className="jamat-accounts__quota" role="group" aria-label={`${slot.label} saved quota`}>
                          <QuotaWindow label={`${slot.label} 5-hour used`} name="5h" window={slot.quota.session} now={antigravityLogins.capturedAt} />
                          <QuotaWindow label={`${slot.label} weekly used`} name="Week" window={slot.quota.weekly} now={antigravityLogins.capturedAt} />
                          <SettingsStatusPill tone="neutral">
                            seen {UsageModel.relative(slot.quota.capturedAt, antigravityLogins.capturedAt)}
                          </SettingsStatusPill>
                        </div>
                      )}
                      <div className="jamat-accounts__actions">
                        <button
                          type="button"
                          disabled={busy || slot.active}
                          className="jamat-configuration__button jamat-configuration__button--primary"
                          onClick={() => void run({ kind: "antigravity-switch", slotId: slot.id }, antigravitySlotScope(slot.id))}
                        >
                          Switch login
                        </button>
                        {antigravityLogins.reopenableSessionCount > 0 && (
                          <button
                            type="button"
                            disabled={busy || slot.active}
                            className="jamat-configuration__button"
                            onClick={() => void run({ kind: "antigravity-switch", slotId: slot.id, reopenRunning: true }, antigravitySlotScope(slot.id))}
                          >
                            {antigravityLogins.reopenableSessionCount === 1
                              ? "Switch & reopen"
                              : `Switch & reopen (${antigravityLogins.reopenableSessionCount})`}
                          </button>
                        )}
                        <button
                          type="button"
                          disabled={busy || !antigravityLogins.currentPresent}
                          className="jamat-configuration__button"
                          onClick={() => void run({ kind: "antigravity-update", slotId: slot.id }, antigravitySlotScope(slot.id))}
                        >
                          Update
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          className="jamat-configuration__button jamat-configuration__button--danger"
                          onClick={() => setRemovingAntigravity(slot.id)}
                        >
                          Remove
                        </button>
                      </div>
                      {removingAntigravity === slot.id && (
                        <div className="jamat-settings-confirm" role="group" aria-label={`Confirm removing ${slot.label}`}>
                          <p className="jamat-settings-confirm__text">
                            Remove saved Antigravity login {slot.label}? The active login stays untouched.
                          </p>
                          <div className="jamat-settings-confirm__actions">
                            <button
                              type="button"
                              disabled={busy}
                              className="jamat-configuration__button jamat-configuration__button--danger"
                              onClick={() => void run({ kind: "antigravity-remove", slotId: slot.id }, antigravitySlotScope(slot.id))}
                            >
                              Confirm remove
                            </button>
                            <button
                              type="button"
                              disabled={busy}
                              className="jamat-configuration__button"
                              onClick={() => setRemovingAntigravity(null)}
                            >
                              Cancel remove
                            </button>
                          </div>
                        </div>
                      )}
                      {scopedProblem(antigravitySlotScope(slot.id))}
                    </li>
                  ))}
                </ul>
              )}
          </>
        )}
      </ConfigurationSection>
    </SettingsPage>
  )
}
