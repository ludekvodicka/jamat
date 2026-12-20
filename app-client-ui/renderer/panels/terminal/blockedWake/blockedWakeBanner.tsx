import { useEffect, useState } from "react"

import type {
  SessionBlockedNotifyInfo,
  SurfacedDeferralReason,
} from "../../../../../lib-orchestrator/sessionManager/sessionManagerApi.types"
import "./blockedWakeBanner.css"

export interface BlockedWakeBannerProps {
  items: readonly SessionBlockedNotifyInfo[]
  remote?: boolean
  onCopyAndSend?: (id: string) => Promise<string | null>
  onSendNow?: (id: string) => Promise<string | null>
  onDismiss?: (id: string) => Promise<string | null>
}

function titleOf(reason: SurfacedDeferralReason, remote: boolean): string
{
  const suffix = remote ? " (remote)" : ""
  if (reason === "foreign-draft") return `Wake blocked${suffix}: unsent draft in composer`
  else if (reason === "dialog") return `Wake deferred${suffix}: agent dialog is open`
  else if (reason === "not-live") return `Wake deferred${suffix}: session not live`
  else throw new Error(`Unknown blocked wake reason: ${JSON.stringify(reason satisfies never)}`)
}

function hintOf(item: SessionBlockedNotifyInfo, remote: boolean): string
{
  if (remote) return "Read-only on remote peer tab."
  if (item.reason === "foreign-draft")
  {
    if (!item.hasDraft) return "Composer is empty; click Send now or wait for auto-send."
    if (item.draftCopyable === false)
      return "Draft is clipped or contains a collapsed paste; clear the composer manually to auto-send."
    return "Clear the composer to auto-send within 10s, or copy your draft to clipboard and send now."
  } else if (item.reason === "dialog") return "Will deliver automatically after the dialog closes."
  else if (item.reason === "not-live") return "Restart the session to deliver, or Dismiss."
  else throw new Error(`Unknown blocked wake reason: ${JSON.stringify(item.reason satisfies never)}`)
}

/**
 * Compact top banner inside `.jamat-terminal` showing the oldest deferred wake from any
 * `NotifySource`. Action buttons are omitted on remote tabs.
 */
export function BlockedWakeBanner(props: BlockedWakeBannerProps): React.JSX.Element | null
{
  const current = props.items[0]
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => setError(null), [current?.id, current?.reason, current?.hasDraft, current?.draftCopyable])
  if (current === undefined) return null

  const remote = props.remote === true
  const run = async (action: ((id: string) => Promise<string | null>) | undefined): Promise<void> =>
  {
    if (action === undefined) return
    setBusy(true)
    setError(null)
    try { setError(await action(current.id)) }
    finally { setBusy(false) }
  }

  const showCopyAndSend = !remote && current.reason === "foreign-draft"
    && current.hasDraft && current.draftCopyable !== false && props.onCopyAndSend !== undefined
  const showSendNow = !remote && current.reason === "foreign-draft"
    && !current.hasDraft && props.onSendNow !== undefined
  const showDismiss = !remote && props.onDismiss !== undefined
  const hasActions = showCopyAndSend || showSendNow || showDismiss

  const className = [
    "jamat-blocked-wake",
    current.reason === "not-live" ? "jamat-blocked-wake--not-live" : "",
    remote ? "jamat-blocked-wake--remote" : "",
  ].filter(Boolean).join(" ")

  return (
    <div className={className} role="region" aria-label="Blocked wake" data-blocked-wake-reason={current.reason}>
      <div className="jamat-blocked-wake__body">
        <div className="jamat-blocked-wake__header">
          <p className="jamat-blocked-wake__title">{titleOf(current.reason, remote)}</p>
          {props.items.length > 1 && (
            <span className="jamat-blocked-wake__count">{`1 of ${props.items.length}`}</span>
          )}
        </div>
        <p className="jamat-blocked-wake__preview" title={current.text}>{current.text}</p>
        <p className="jamat-blocked-wake__hint">{hintOf(current, remote)}</p>
        {error !== null && <p className="jamat-blocked-wake__error" role="alert">{error}</p>}
      </div>
      {hasActions && (
        <div className="jamat-blocked-wake__actions">
          {showCopyAndSend && (
            <button
              className="jamat-blocked-wake__button jamat-blocked-wake__button--primary"
              type="button"
              disabled={busy}
              onClick={() => void run(props.onCopyAndSend)}
            >
              Copy draft &amp; send
            </button>
          )}
          {showSendNow && (
            <button
              className="jamat-blocked-wake__button jamat-blocked-wake__button--primary"
              type="button"
              disabled={busy}
              onClick={() => void run(props.onSendNow)}
            >
              Send now
            </button>
          )}
          {showDismiss && (
            <button
              className="jamat-blocked-wake__button"
              type="button"
              disabled={busy}
              onClick={() => void run(props.onDismiss)}
            >
              Dismiss
            </button>
          )}
        </div>
      )}
    </div>
  )
}
