import { useEffect, useState } from "react"
import type { AttentionItemView, AttentionKind, AttentionSnapshot, AttentionSwitchReason, AttentionTiming } from "../../shared/attention"
import type { IpcResult } from "../../shared/appClientUiIpc"
import { ErrorText } from "../../shared/errorText"
import { IpcFailure } from "../ipc/ipcFailure"
import type { SnapshotStorePorts } from "../ipc/snapshotStore"
import "./attentionStatusItem.css"

export interface AttentionStatusPorts extends SnapshotStorePorts<AttentionSnapshot> {
  next: () => Promise<IpcResult<void>>
}

/**
 * Live count of items waiting for the person's action, pinned to the far right edge of the status
 * bar so clicking through items never moves under the pointer. Uses danger tone when a commit
 * review or merge/Finish waits, and attention tone for setup approvals or waiting agents.
 */
export function AttentionStatusItem(props: { items: readonly AttentionItemView[]; ports: AttentionStatusPorts }): React.JSX.Element
{
  const urgent = props.items.some((item) => item.kind === "commit-review" || item.kind === "merge-wait")
  const next = async (): Promise<void> =>
  {
    try { IpcFailure.unwrap(await props.ports.next()) }
    catch (error) { props.ports.reportError(`The next waiting item could not be shown: ${ErrorText.of(error)}`) }
  }
  return (
    <button type="button" className={`jamat-attention${urgent ? " jamat-attention--urgent" : ""}`}
      title={AttentionStatusText.tooltipOf(props.items)} aria-label={`${props.items.length} waiting for you, show the next one`}
      onClick={() => void next()}>
      {`! ${props.items.length}`}
    </button>
  )
}

/**
 * How long the attention queue has seen no key, click, scroll or window focus, and the countdown to the next
 * automatic switch to a `! N` item, both as the queue in app-orchestrator counts them. Redraws
 * itself once a second; the queue sends a new timing only when a whole second changes.
 */
export function AttentionTimingItem(props: { timing: AttentionTiming }): React.JSX.Element
{
  const [now, setNow] = useState(() => Date.now())
  useEffect(() =>
  {
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [])
  return (
    <span className="jamat-attention-timing" title={AttentionStatusText.timingTooltipOf(props.timing, now)}>
      {AttentionStatusText.timingOf(props.timing, now)}
    </span>
  )
}

export class AttentionStatusText
{
  static timingOf(timing: AttentionTiming, now: number): string
  {
    const idle = `idle ${AttentionStatusText.durationOf(now - timing.lastInputAt)}`
    const reason = timing.reason
    if (reason === "quiet" || reason === "cooldown")
      return timing.switchAt === null ? `${idle} · ${reason}` : `${idle} · ! in ${AttentionStatusText.durationOf(timing.switchAt - now)}`
    else if (reason === "holding") return `${idle} · held`
    else if (reason === "unfocused") return `${idle} · unfocused`
    else if (reason === "off") return `${idle} · auto off`
    else if (reason === "nothing-waiting") return idle
    else throw new Error(`Unknown switch reason: ${JSON.stringify(reason satisfies never)}`)
  }

  static timingTooltipOf(timing: AttentionTiming, now: number): string
  {
    const lines = [
      `No key, click, scroll or window focus for ${AttentionStatusText.durationOf(now - timing.lastInputAt)} (as the attention queue counts it; a mouse move does not count).`,
      AttentionStatusText.reasonOf(timing.reason),
    ]
    if (timing.switchAt !== null) lines.push(`The next waiting item comes forward in ${AttentionStatusText.durationOf(timing.switchAt - now)}.`)
    return lines.join("\n")
  }

  static reasonOf(reason: AttentionSwitchReason): string
  {
    if (reason === "quiet") return "Auto-switch waits for the quiet time after the last input."
    else if (reason === "cooldown") return "Every waiting item was visited; auto-switch waits for the 10 minute revisit cooldown."
    else if (reason === "holding") return "You are in the panel of a waiting item, so nothing else comes forward."
    else if (reason === "unfocused") return "No Jamat window has the focus: after one waiting item came forward in its tab, nothing more moves until you are back."
    else if (reason === "off") return "Auto-switch is off (Configuration > Versioning)."
    else if (reason === "nothing-waiting") return "Nothing waits for you."
    else throw new Error(`Unknown switch reason: ${JSON.stringify(reason satisfies never)}`)
  }

  /** Whole seconds, never negative: `45s`, `3m05s`, `2h10m`. */
  static durationOf(milliseconds: number): string
  {
    const seconds = Math.max(0, Math.round(milliseconds / 1000))
    if (seconds < 60) return `${seconds}s`
    if (seconds < 3600) return `${Math.floor(seconds / 60)}m${String(seconds % 60).padStart(2, "0")}s`
    return `${Math.floor(seconds / 3600)}h${String(Math.floor(seconds / 60) % 60).padStart(2, "0")}m`
  }

  static tooltipOf(items: readonly AttentionItemView[]): string
  {
    return ["Click to cycle through waiting items:", ...items.map((item) => `${AttentionStatusText.labelOf(item)}: ${item.title}`)].join("\n")
  }

  static labelOf(item: Pick<AttentionItemView, "kind" | "chip">): string
  {
    if (item.chip !== undefined)
    {
      const who = item.chip.who
      switch (who)
      {
        case "you": return `YOU · ${item.chip.state}`
        case "jamat": return `JAMAT · ${item.chip.state}`
        case "agent": return `AGENT · ${item.chip.state}`
        case null: return item.chip.state
        default: throw new Error(`Unknown attention chip actor: ${JSON.stringify(who satisfies never)}`)
      }
    }
    return AttentionStatusText.kindOf(item.kind)
  }

  static kindOf(kind: AttentionKind): string
  {
    if (kind === "commit-review") return "Commit review"
    else if (kind === "merge-wait") return "Merge / Finish waits"
    else if (kind === "setup-approval") return "Setup approval"
    else if (kind === "agent-waiting") return "Agent waiting"
    else if (kind === "wake-blocked") return "Wake blocked"
    else throw new Error(`Unknown attention kind: ${JSON.stringify(kind satisfies never)}`)
  }
}
