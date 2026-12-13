import type {
  SessionShellState,
  SessionSubagentState,
} from "../../../../lib-orchestrator/sessionTasks/sessionTasksApi.types"
import { AgentGlyph } from "../../sessions/agentGlyph"
import { SignalGlyph } from "../../widgets/signalGlyph"
import type { SessionPaint } from "./sessionNodeState"
import type { AgentTaskState } from "../../../../lib-orchestrator/agentTasks/agentTasksApi.types"
import { SessionsTreeActionButton } from "./sessionsTreeActionButton"
import type {
  AgentTaskRowNode,
  ScriptRunNode,
  SessionProcessesMore,
  SessionProcessesNode,
  TaskRowNode,
} from "./sessionsTreeModel"

/** Retained processes (inner runs, their history, background shells and sub-agents), at most three rows. */
export function SessionTaskRows(props: {
  processes: SessionProcessesNode
  renderRun?: (sessionId: string) => React.JSX.Element | null
  renderHistory?: (run: ScriptRunNode) => React.JSX.Element
  onOpen: (row: TaskRowNode, title: string) => void
  /** Opens an agent task's pane; without it an agent task row is drawn but opens nothing. */
  onOpenAgentTask?: (row: AgentTaskRowNode, title: string) => void
  /** Closes an ended agent task row that stays until dismissed (`interrupted`, `failed`, `result-invalid`). */
  onCloseAgentTask?: (row: AgentTaskRowNode) => void
  onOpenProcesses?: () => void
}): React.JSX.Element
{
  const { processes } = props
  return (
    <div className="jamat-sessions__tasks">
      {processes.rows.map((item) =>
      {
        switch (item.kind)
        {
          case "run":
            return props.renderRun?.(item.sessionId) ?? null
          case "history":
            return props.renderHistory?.(item.run) ?? null
          case "task":
            return <TaskRow key={item.row.id} row={item.row} numberPrefix={processes.numberPrefix} onOpen={props.onOpen} />
          case "agent-task":
            return <AgentTaskRow key={item.row.id} row={item.row} numberPrefix={processes.numberPrefix} onOpen={props.onOpenAgentTask} onClose={props.onCloseAgentTask} />
          default:
            throw new Error(`Unknown process row: ${JSON.stringify(item satisfies never)}`)
        }
      })}
      {processes.more !== null && (
        <MoreRow
          more={processes.more}
          numberPrefix={processes.numberPrefix}
          onOpenProcesses={props.onOpenProcesses}
        />
      )}
    </div>
  )
}

function MoreRow(props: {
  more: SessionProcessesMore
  numberPrefix: string | null
  onOpenProcesses?: () => void
}): React.JSX.Element
{
  const { more, numberPrefix } = props
  const text = `and ${more.count} more…`
  if (!more.opens)
    return (
      <div className="jamat-sessions__task jamat-sessions__task--more" data-processes-more={more.count}>
        {numberPrefix !== null && <span className="jamat-sessions__task-number">{numberPrefix}</span>}
        <span className="jamat-sessions__task-more-count">{text}</span>
      </div>
    )
  const open = (): void => props.onOpenProcesses?.()
  return (
    <div
      className="jamat-sessions__task jamat-sessions__task--more"
      data-processes-more={more.count}
      role="button"
      tabIndex={0}
      onClick={open}
      onKeyDown={(event) =>
      {
        if (event.key !== "Enter" && event.key !== " ") return
        event.preventDefault()
        open()
      }}
    >
      {numberPrefix !== null && <span className="jamat-sessions__task-number">{numberPrefix}</span>}
      <span className="jamat-sessions__task-more-count">{text}</span>
      <span className="jamat-sessions__task-more-link">open processes</span>
    </div>
  )
}

function TaskRow(props: { row: TaskRowNode; numberPrefix: string | null; onOpen: (row: TaskRowNode, title: string) => void }): React.JSX.Element
{
  const { row } = props
  const open = (): void => props.onOpen(row, SessionTaskOpen.titleOf(row))
  return (
    <div
      className="jamat-sessions__task"
      data-task={row.id}
      data-depth={row.depth}
      data-state={row.state}
      role="button"
      tabIndex={0}
      onClick={open}
      onKeyDown={(event) =>
      {
        if (event.key !== "Enter" && event.key !== " ") return
        event.preventDefault()
        open()
      }}
    >
      <TaskGlyph state={row.state} />
      {props.numberPrefix !== null && <span className="jamat-sessions__task-number">{props.numberPrefix}</span>}
      <TaskRowText row={row} />
    </div>
  )
}

/** An agent task of the session: its title and state; a click opens its pane. Ended sticky rows offer Close. */
function AgentTaskRow(props: {
  row: AgentTaskRowNode
  numberPrefix: string | null
  onOpen?: (row: AgentTaskRowNode, title: string) => void
  onClose?: (row: AgentTaskRowNode) => void
}): React.JSX.Element
{
  const { row } = props
  const open = (): void => props.onOpen?.(row, row.title)
  const glyph = AgentTaskGlyphs.of(row.state)
  const agentName = AgentGlyph.nameOf(row.agentId)
  return (
    <div
      className="jamat-sessions__task"
      data-task={row.id}
      data-depth={1}
      data-state={row.state}
      role="button"
      tabIndex={0}
      onClick={(event) =>
      {
        if (event.target instanceof Element && event.target.closest("button")) return
        open()
      }}
      onKeyDown={(event) =>
      {
        if (event.target !== event.currentTarget) return
        if (event.key !== "Enter" && event.key !== " ") return
        event.preventDefault()
        open()
      }}
    >
      <span className={`jamat-sessions__glyph jamat-sessions__glyph--paint-${glyph.paint}`} data-paint={glyph.paint} title={glyph.title} aria-label={glyph.title}>
        <SignalGlyph glyph={glyph.character} />
      </span>
      {props.numberPrefix !== null && <span className="jamat-sessions__task-number">{props.numberPrefix}</span>}
      <span className="jamat-sessions__task-type" title={`${agentName} agent task`}>{agentName}</span>
      <span className="jamat-sessions__task-description" title={row.title}>{row.title}</span>
      {row.closeStamp !== undefined && props.onClose !== undefined && (
        <span className="jamat-sessions__actions">
          <SessionsTreeActionButton label="Close" ariaLabel={`Close ${row.title}`} onClick={() => props.onClose?.(row)} />
        </span>
      )}
    </div>
  )
}

/** An agent task's state as one character, one paint and its words, the shapes the other task rows use. */
export class AgentTaskGlyphs
{
  static of(state: AgentTaskState): { character: string; paint: SessionPaint; title: string }
  {
    switch (state)
    {
      case "starting":
      case "running": return { character: "●", paint: "accent", title: "Running" }
      case "waiting-person": return { character: "●", paint: "attention", title: "Waits for you" }
      case "cancelling": return { character: "●", paint: "muted", title: "Cancelling" }
      case "handing-off": return { character: "●", paint: "muted", title: "Moving to a terminal" }
      case "completed": return { character: "✓", paint: "ok", title: "Done" }
      case "result-invalid": return { character: "×", paint: "danger", title: "Result not valid" }
      case "failed": return { character: "×", paint: "danger", title: "Failed" }
      case "cancelled": return { character: "■", paint: "muted", title: "Cancelled" }
      case "handed-off": return { character: "■", paint: "muted", title: "Moved to a terminal" }
      case "interrupted": return { character: "?", paint: "muted", title: "Interrupted" }
      default: throw new Error(`Unknown agent task state: ${JSON.stringify(state satisfies never)}`)
    }
  }
}

function TaskRowText(props: { row: TaskRowNode }): React.JSX.Element
{
  const { row } = props
  const task = row.task
  switch (task.kind)
  {
    case "subagent":
      return (
        <>
          <span className="jamat-sessions__task-type">{row.label}</span>
          <span className="jamat-sessions__task-description" title={row.description}>{row.description}</span>
          {row.detail !== null && (
            <span className="jamat-sessions__task-step" title={row.detail}>{row.detail}</span>
          )}
        </>
      )
    case "shell":
      return (
        <>
          <span className="jamat-sessions__task-description" title={row.description === "" ? row.label : row.description}>
            {row.label}
          </span>
          {row.runs === "agent" && (
            <span className="jamat-sessions__task-tag" title="Background shell running an agent">agent</span>
          )}
          {row.runs === "server" && (
            <span className="jamat-sessions__task-tag" title="Background shell running a dev instance">server</span>
          )}
        </>
      )
    default:
      throw new Error(`Unknown session task: ${JSON.stringify(task satisfies never)}`)
  }
}

function TaskGlyph(props: { state: TaskRowNode["state"] }): React.JSX.Element
{
  const paint = SessionTaskGlyphs.paintOf(props.state)
  const title = SessionTaskGlyphs.titleOf(props.state)
  return (
    <span
      className={`jamat-sessions__glyph jamat-sessions__glyph--paint-${paint}`}
      data-paint={paint}
      title={title}
      aria-label={title}
    >
      <SignalGlyph glyph={SessionTaskGlyphs.characterOf(props.state)} />
    </span>
  )
}

class SessionTaskOpen
{
  /** The operation refuses a longer title; a strip tab shows far less anyway. */
  private static readonly titleMaxConst = 200

  /** A sub-agent's `type: description`; a shell's `$ <command>`. */
  static titleOf(row: TaskRowNode): string
  {
    let title: string
    switch (row.task.kind)
    {
      case "subagent":
        title = `${row.label}: ${row.description}`
        break
      case "shell":
        title = row.label
        break
      default: throw new Error(`Unknown session task: ${JSON.stringify(row.task satisfies never)}`)
    }
    return title.length <= SessionTaskOpen.titleMaxConst ? title : `${title.slice(0, SessionTaskOpen.titleMaxConst - 1)}…`
  }

}

/** A sub-agent's or shell's state as one character and one paint, the shapes a script run's row uses. */
export class SessionTaskGlyphs
{
  static characterOf(state: SessionSubagentState | SessionShellState): string
  {
    switch (state)
    {
      case "running": return "●"
      case "done": return "✓"
      case "failed": return "×"
      case "stopped":
      case "killed": return "■"
      case "unfinished": return "?"
      default: throw new Error(`Unknown task state: ${JSON.stringify(state satisfies never)}`)
    }
  }

  static paintOf(state: SessionSubagentState | SessionShellState): SessionPaint
  {
    switch (state)
    {
      case "running": return "accent"
      case "done": return "ok"
      case "failed": return "danger"
      case "stopped":
      case "killed":
      case "unfinished": return "muted"
      default: throw new Error(`Unknown task state: ${JSON.stringify(state satisfies never)}`)
    }
  }

  static titleOf(state: SessionSubagentState | SessionShellState): string
  {
    switch (state)
    {
      case "running": return "Running"
      case "done": return "Done"
      case "failed": return "Failed"
      case "stopped": return "Stopped"
      case "killed": return "Killed"
      case "unfinished": return "Did not finish"
      default: throw new Error(`Unknown task state: ${JSON.stringify(state satisfies never)}`)
    }
  }
}
