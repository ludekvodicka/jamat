import { SessionTitle } from "../../../lib-orchestrator/sessionManager/records/sessionTitle"
import type { SessionWorkflowBody, WorktreeHolderReason } from "../../../lib-orchestrator/sessionManager/sessionManagerApi.types"
import type { WorkflowPorts } from "../workflow/workflowPane"
import type { TaskPanePorts } from "../taskView/taskPaneStore"
import { ScriptOutputView } from "../taskView/scriptOutputView"
import { useTaskPane } from "../taskView/taskPaneStore"
import { ConflictList, type ConflictListPorts } from "../workflow/conflictList"
import "../taskView/taskView.css"

export function StepBody(props: {
  body: SessionWorkflowBody
  sessionId: string
  title: string
  visible: boolean
  ports: Pick<WorkflowPorts, "reviews" | "tasks">
  conflicts: ConflictListPorts
  conflictFilter?: "all" | "open" | "fixed"
  onClose?: () => void
}): React.JSX.Element | null
{
  const body = props.body
  switch (body.kind)
  {
    case "sessions": return <>
      <p>{body.liveUnknown === true ? "The Host cannot be reached, so which sessions still run in the main copy is unknown. The update changes files under any that do."
        : body.sessions.length === 0 ? "No other live sessions work in the main copy." : "These sessions work in the main copy. The update changes files under them."}</p>
      <ul aria-label="Live sessions in the main copy">{body.sessions.map((session) => <li key={session.sessionId}>{SessionTitle.displayOf(session.title) || session.sessionId}</li>)}</ul>
    </>
    // Review changes is drawn with the step's other presses.
    case "commit": return props.ports.reviews === undefined ? <p role="status">Finish review is unavailable for this session workspace. Update the source client to approve it here.</p> : null
    case "commands": return <ul aria-label="Setup commands">{body.commands.map((command, index) => <li key={index}><code>{command}</code></li>)}</ul>
    case "files": {
      const uncertainPaths = body.uncertainPaths ?? []
      const uncertainMore = body.uncertainMore ?? 0
      const hasConfirmed = body.paths.length > 0 || body.more > 0
      const hasUncertain = uncertainPaths.length > 0 || uncertainMore > 0
      return <>
        {(hasConfirmed || !hasUncertain) && <>
          <ul aria-label="Changed files">{body.paths.map((path) => <li key={path}><code>{path}</code></li>)}</ul>
          {body.more > 0 && <p>{body.more} more {body.more === 1 ? "file" : "files"}</p>}
        </>}
        {hasUncertain && <>
          <p className="session-actions__uncertain-label">Possibly another session&apos;s (matched by command or time)</p>
          <ul aria-label="Possibly another session's files">{uncertainPaths.map((path) => <li key={path}><code>{path}</code></li>)}</ul>
          {uncertainMore > 0 && <p>{uncertainMore} more {uncertainMore === 1 ? "file" : "files"}</p>}
        </>}
      </>
    }
    case "log": return props.ports.tasks === undefined ? <p role="status">Task output is unavailable for this session workspace.</p> : <StepLog ports={props.ports.tasks} key={body.runId} sessionId={props.sessionId} runId={body.runId} title={props.title} visible={props.visible} onClose={props.onClose} />
    case "conflicts": return body.conflicts === undefined || body.summary === undefined ? null
      : body.readOnly === true ? <><p>{body.summary}</p><ul>{body.conflicts.entries.map((entry) =>
        <li key={`${entry.kind}:${entry.path}`}>{entry.path}: {entry.description}</li>)}</ul>
        {body.conflicts.more > 0 && <p>{body.conflicts.more} more conflicts</p>}</>
        : <ConflictList summary={body.summary} conflicts={body.conflicts} mergeBrief={body.mergeBrief ?? null} owner={body.owner ?? "person"}
          filter={props.conflictFilter} ports={props.conflicts} />
    case "holders": return <>
      <p>Programs holding the worktree:</p>
      <ul aria-label="Programs holding the worktree">{body.processes.map((holder) => <li key={`${holder.pid}:${holder.startedAt ?? "unknown"}`}>
        <code>{holder.name}</code> (PID {holder.pid}, {holderStartTime(holder.startedAt)}) - {holder.reasons.map(holderReasonLabel).join(", ")}
      </li>)}</ul>
    </>
    default: throw new Error(`Unknown step body: ${JSON.stringify(body satisfies never)}`)
  }
}

function holderStartTime(startedAt: number | null): string
{
  if (startedAt === null) return "start time unknown"
  return `started ${new Date(startedAt).toISOString().replace("T", " ").replace(/\.\d{3}Z$/, " UTC")}`
}

function holderReasonLabel(reason: WorktreeHolderReason): string
{
  switch (reason)
  {
    case "executable": return "executable inside"
    case "command-line": return "command line names the worktree"
    case "restart-manager": return "Restart Manager holder"
    default: throw new Error(`Unknown holder reason: ${JSON.stringify(reason satisfies never)}`)
  }
}

function StepLog(props: { ports: TaskPanePorts; sessionId: string; runId: string; title: string; visible: boolean; onClose?: () => void }): React.JSX.Element
{
  const view = useTaskPane({ sessionId: props.sessionId, task: { kind: "script", runId: props.runId } }, props.ports, props.visible)
  switch (view.kind)
  {
    case "loading": return <p>Reading output…</p>
    case "failed": case "none": return <p role="status">{view.reason}</p>
    case "script": return <ScriptOutputView output={view.output} title={props.title} runId={props.runId} error={view.error} openTerminal={props.ports.openTerminal} onClose={props.onClose} />
    case "transcript": case "output": throw new Error("A log body requires script output")
    default: throw new Error(`Unknown log view: ${JSON.stringify(view satisfies never)}`)
  }
}
