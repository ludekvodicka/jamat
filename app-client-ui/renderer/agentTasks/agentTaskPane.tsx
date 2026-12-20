import { useState } from "react"

import type { AgentTaskAction, AgentTaskDecision, AgentTaskEvent, AgentTaskInfo, AgentTaskOutcome, AgentTaskPending } from "../../../lib-orchestrator/agentTasks/agentTasksApi.types"
import { useAgentTaskPane, type AgentTaskPanePorts, type AgentTaskPaneStore } from "./agentTaskPaneStore"
import "../taskView/taskView.css"
import "./agentTaskPane.css"

/**
 * One agent task in its parent's split (D18): what it runs on, its events with thinking folded, the
 * requests waiting on the person, its result and the actions the library offers in `info.actions`
 * that the target takes (`view.actions`: a peer's pane never offers Continue or Override).
 */
export function AgentTaskPane(props: {
  ref?: React.Ref<HTMLElement>
  taskId: string
  title: string
  visible: boolean
  ports: AgentTaskPanePorts
}): React.JSX.Element
{
  const { view, store } = useAgentTaskPane(props.taskId, props.ports, props.visible)
  const info = view.info
  const actions = view.actions
  return (
    <section className="task-pane agent-task-pane" ref={props.ref} tabIndex={-1} aria-label={props.title}>
      {info === null
        ? <p className={view.error === null ? "task-pane__note" : "task-pane__note task-pane__note--failed"}>{view.error ?? "Reading the agent task…"}</p>
        : (
          <div className="task-view">
            <header className="task-view__header">
              <div className="task-view__heading">
                <span className="task-view__title">{info.title}</span>
                <span className="agent-task-pane__actions">
                  {actions.includes("continue") && <button type="button" className="agent-task-pane__button" onClick={() => { void store.continue() }}>Continue</button>}
                  {actions.includes("open-in-terminal") && <button type="button" className="agent-task-pane__button" onClick={() => { void store.openInTerminal() }}>Open in terminal</button>}
                  {actions.includes("cancel") && <button type="button" className="agent-task-pane__button" onClick={() => { void store.cancel() }}>Cancel</button>}
                </span>
              </div>
              <span className="task-view__facts" data-state={info.state}>{AgentTaskPaneText.factsOf(info)}</span>
              {view.error !== null && <p className="task-view__failed" role="alert">{view.error}</p>}
            </header>
            {info.pending.length > 0 && (
              <div className="agent-task-pane__requests">
                {info.pending.map((request) => <AgentTaskRequest key={request.requestId} request={request} actions={actions} store={store} />)}
              </div>
            )}
            {info.decisions.length > 0 && (
              <div className="agent-task-pane__decisions" role="list" aria-label="Decisions">
                {info.decisions.map((decision) => (
                  <AgentTaskDecisionRow key={decision.decisionId} decision={decision} overridable={actions.includes("override")}
                    inTerminal={actions.includes("open-in-terminal")} store={store} />
                ))}
              </div>
            )}
            <div className="task-view__entries">
              {view.events.map((event) => <AgentTaskEventRow key={event.seq} event={event} />)}
              {info.outcome !== null && <AgentTaskOutcomeView outcome={info.outcome} />}
            </div>
          </div>
        )}
    </section>
  )
}

/** A request the target cannot answer is shown without its controls. */
function AgentTaskRequest(props: { request: AgentTaskPending; actions: readonly AgentTaskAction[]; store: AgentTaskPaneStore }): React.JSX.Element
{
  const [text, setText] = useState("")
  const request = props.request
  const kind = request.kind
  if (kind === "question")
    return (
      <div className="agent-task-pane__request" role="group" aria-label="Question">
        <div className="task-view__label">The agent asks</div>
        <div className="task-view__text">{request.text}</div>
        {props.actions.includes("answer") && <>
          <textarea className="agent-task-pane__answer" aria-label="Answer" value={text} onChange={(event) => setText(event.target.value)} />
          <button type="button" className="agent-task-pane__button" disabled={text.trim() === ""}
            onClick={() => { void props.store.answer(request.requestId, text) }}>Send</button>
        </>}
      </div>
    )
  else if (kind === "permission")
    return (
      <div className="agent-task-pane__request" role="group" aria-label="Permission">
        <div className="task-view__label">The agent asks to run</div>
        <div className="task-view__line"><span className="task-view__tool">{request.tool}</span><span className="task-view__summary">{request.summary}</span></div>
        {props.actions.includes("permission") && <div className="agent-task-pane__choices">
          <button type="button" className="agent-task-pane__button" onClick={() => { void props.store.permission(request.requestId, true) }}>Allow</button>
          <button type="button" className="agent-task-pane__button" onClick={() => { void props.store.permission(request.requestId, false) }}>Deny</button>
        </div>}
      </div>
    )
  else throw new Error(`Unknown agent task request: ${JSON.stringify(kind satisfies never)}`)
}

/**
 * One decision with its reason and, while the library offers `override`, the options the decision
 * names as data (D16). A decision that names none says where it is changed instead.
 */
function AgentTaskDecisionRow(props: { decision: AgentTaskDecision; overridable: boolean; inTerminal: boolean; store: AgentTaskPaneStore }): React.JSX.Element
{
  const decision = props.decision
  const chosen = decision.overrides.at(-1)
  const chosenLabel = chosen === undefined ? null : decision.overrideOptions.find((one) => one.option === chosen.option)?.label ?? chosen.option
  return (
    <div className="agent-task-pane__decision" role="listitem" aria-label={decision.subject}>
      <div className="task-view__line"><span className="task-view__tool">{decision.subject}</span><span className="task-view__summary">{decision.choice}</span></div>
      <div className="task-view__text">{decision.reason}</div>
      {chosenLabel !== null && chosen !== undefined && <div className="task-view__marker">{`Overridden by ${chosen.by}: ${chosenLabel}`}</div>}
      {props.overridable && decision.overrideOptions.length > 0 && (
        <div className="agent-task-pane__choices" role="group" aria-label={`Override ${decision.subject}`}>
          {decision.overrideOptions.map((one) => (
            <button key={one.option} type="button" className="agent-task-pane__button"
              onClick={() => { void props.store.override(decision.decisionId, one.option) }}>{one.label}</button>
          ))}
        </div>
      )}
      {props.overridable && decision.overrideOptions.length === 0 && (
        <div className="task-view__note">{props.inTerminal ? "No side to choose here; change it with Open in terminal" : "No side to choose here; change it in a terminal"}</div>
      )}
    </div>
  )
}

function AgentTaskEventRow(props: { event: AgentTaskEvent }): React.JSX.Element | null
{
  const event = props.event
  const kind = event.kind
  if (kind === "text") return <div className="task-view__text">{event.text}</div>
  else if (kind === "thinking") return <details className="agent-task-pane__thinking"><summary className="task-view__marker">Thinking</summary><div className="task-view__text">{event.text}</div></details>
  else if (kind === "tool") return <div className="task-view__line" data-status={event.status}><span className="task-view__tool">{event.tool}</span><span className="task-view__summary">{event.summary}</span><span className="task-view__marker">{event.status}</span></div>
  else if (kind === "permission") return <div className="task-view__marker">{event.answer === undefined ? `Asks to run ${event.tool}` : `${event.tool}: ${event.answer.allow ? "allowed" : "denied"} by ${event.answer.by}`}</div>
  else if (kind === "question") return <div className="task-view__marker">{event.answer === undefined ? `Asks: ${event.text}` : `Answered by ${event.answer.by}: ${event.answer.text}`}</div>
  else if (kind === "usage") return <div className="task-view__cut">{`Tokens: ${event.inputTokens} in, ${event.outputTokens} out`}</div>
  else if (kind === "decision") return <div className="task-view__line"><span className="task-view__tool">{`${event.decision.subject}: ${event.decision.choice}`}</span><span className="task-view__summary">{event.decision.reason}</span></div>
  else if (kind === "write-refused") return <div className="task-view__failed">{`Write refused outside allowed paths: ${event.path}`}</div>
  else if (kind === "state") return <div className="task-view__divider">{event.detail === undefined ? event.state : `${event.state}: ${event.detail}`}</div>
  else if (kind === "truncated") return <div className="task-view__cut">{`${event.dropped} earlier events were dropped`}</div>
  else throw new Error(`Unknown agent task event: ${JSON.stringify(kind satisfies never)}`)
}

function AgentTaskOutcomeView(props: { outcome: AgentTaskOutcome }): React.JSX.Element
{
  const outcome = props.outcome
  const kind = outcome.kind
  if (kind === "completed")
  {
    const fields = typeof outcome.result === "object" && outcome.result !== null ? Object.entries(outcome.result as Record<string, unknown>) : []
    return (
      <div className="agent-task-pane__result" aria-label="Result">
        <div className="task-view__label">Result</div>
        {fields.length === 0 && <div className="task-view__note">Completed</div>}
        {fields.map(([name, value]) => <div key={name} className="task-view__line"><span className="task-view__tool">{name}</span><span className="task-view__text">{typeof value === "string" ? value : JSON.stringify(value)}</span></div>)}
      </div>
    )
  }
  else if (kind === "result-invalid") return <div className="task-view__failed" aria-label="Result">{`The result was not valid: ${outcome.detail}`}</div>
  else if (kind === "failed") return <div className="task-view__failed" aria-label="Result">{`Failed (${outcome.error}): ${outcome.detail}`}</div>
  else if (kind === "cancelled") return <div className="task-view__note" aria-label="Result">{`Cancelled by ${outcome.by}`}</div>
  else if (kind === "handed-off") return <div className="task-view__note" aria-label="Result">{`Moved to the terminal of session ${outcome.sessionId}`}</div>
  else if (kind === "interrupted") return <div className="task-view__note" aria-label="Result">Interrupted</div>
  else throw new Error(`Unknown agent task outcome: ${JSON.stringify(kind satisfies never)}`)
}

class AgentTaskPaneText
{
  static factsOf(info: AgentTaskInfo): string
  {
    return [info.agentId, info.model ?? "default model", ...info.effort === null ? [] : [info.effort], info.state].join(" · ")
  }
}
