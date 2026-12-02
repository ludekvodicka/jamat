import type { AttentionItemView, AttentionKind, AttentionSnapshot } from "../../shared/attention"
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

export class AttentionStatusText
{
  static tooltipOf(items: readonly AttentionItemView[]): string
  {
    return ["Click to cycle through waiting items:", ...items.map((item) => `${AttentionStatusText.kindOf(item.kind)}: ${item.title}`)].join("\n")
  }

  static kindOf(kind: AttentionKind): string
  {
    if (kind === "commit-review") return "Commit review"
    else if (kind === "merge-wait") return "Merge / Finish waits"
    else if (kind === "setup-approval") return "Setup approval"
    else if (kind === "agent-waiting") return "Agent waiting"
    else throw new Error(`Unknown attention kind: ${JSON.stringify(kind satisfies never)}`)
  }
}
