import { useCallback, useEffect, useRef, useState } from "react"

import type { CommitActionProposalRow, CommitActionRunRow, CommitActionRunState, CommitActionsView } from "../../../lib-orchestrator/versioning/commitActions"
import type { IpcResult } from "../../shared/appClientUiIpc"

/** The local commit-actions operations; a review of another computer has none. */
export interface CommitActionsPort {
  read(sessionId: string, scopeRoot: string | null): Promise<IpcResult<CommitActionsView>>
  check(sessionId: string, scopeRoot: string, actionId: string, checked: boolean): Promise<IpcResult<unknown>>
  checkChoice(sessionId: string, scopeRoot: string, actionId: string, choiceId: string, checked: boolean): Promise<IpcResult<unknown>>
  retry(runId: string, actionId: string): Promise<IpcResult<unknown>>
}

const pollMillisecondsConst = 1_500
/** From this many choices an action offers All and None. */
const allNoneFromConst = 6
const unsettledStates: readonly CommitActionRunState[] = ["pending", "running", "failed", "skipped", "unknown-kind"]

/**
 * The commit actions of a session: the proposal's rows of one root, each on one line with its checkbox
 * and its choices as toggle chips, and the results of their runs with a state, Retry or Run. Draws
 * nothing while there is nothing to show.
 */
export function CommitActionsList(props: {
  port: CommitActionsPort | undefined
  sessionId: string
  /** The root of one proposal; null lists the runs of every root and no proposal. */
  scopeRoot: string | null
  showProposal: boolean
  /** A heading over the list, for a place that shows nothing else about commits. */
  title?: string
  /** Which runs to show; absent shows none. */
  runs?: (run: CommitActionRunRow) => boolean
  disabled?: boolean
  /** A change of this value reads the actions again. */
  refreshKey?: unknown
  /** True while a shown run still needs the person or has not reported; null until the current read answered. */
  onUnsettled?: (unsettled: boolean | null) => void
}): React.JSX.Element | null
{
  const [view, setView] = useState<CommitActionsView | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loaded, setLoaded] = useState(false)
  const { port, sessionId, scopeRoot } = props
  const unsettledReport = useRef(props.onUnsettled)
  unsettledReport.current = props.onUnsettled
  const read = useCallback(async (): Promise<void> =>
  {
    if (!port) return
    const answer = await port.read(sessionId, scopeRoot)
    if (answer.ok) { setView(answer.value); setError(null) }
    else setError(answer.error)
    setLoaded(true)
  }, [port, sessionId, scopeRoot])
  useEffect(() =>
  {
    setLoaded(false)
    void read()
  }, [read, props.refreshKey])
  const runs = view === null || props.runs === undefined ? [] : view.runs.filter(props.runs)
  const working = runs.some((run) => run.actions.some((action) => action.state === "pending" || action.state === "running"))
  const unsettled = runs.some((run) => run.actions.some((action) => unsettledStates.includes(action.state)))
  useEffect(() =>
  {
    if (!working) return
    const timer = setInterval(() => { void read() }, pollMillisecondsConst)
    return () => clearInterval(timer)
  }, [working, read])
  useEffect(() => { unsettledReport.current?.(loaded ? unsettled : null) }, [loaded, unsettled])
  if (!port) return null
  const proposal = props.showProposal && view !== null && scopeRoot !== null ? view.proposal : []
  if (proposal.length === 0 && runs.length === 0 && error === null) return null
  const checkChoices = async (action: CommitActionProposalRow, checked: boolean): Promise<void> =>
  {
    // One after the other: each call rewrites the stored proposal of this root.
    for (const choice of (action.choices ?? []).filter((held) => held.checked !== checked))
    {
      const answer = await port.checkChoice(sessionId, scopeRoot!, action.id, choice.id, checked)
      if (!answer.ok) { setError(answer.error); break }
    }
    await read()
  }
  return <section className="commit-actions-list" aria-label="Commit actions">
    {props.title !== undefined && <h3 className="workflow__round-title">{props.title}</h3>}
    {proposal.length > 0 && <ul className="commit-actions-list__rows">{proposal.map((action) =>
    {
      const choices = action.choices ?? []
      const choicesLocked = props.disabled === true || !action.checked
      const checkedCount = choices.filter((choice) => choice.checked).length
      return <li key={action.id} className="commit-actions-list__action">
        <label className="commit-actions-list__title" title={action.kind}><input type="checkbox" checked={action.checked} disabled={props.disabled === true}
          onChange={(event) =>
          {
            const checked = event.target.checked
            void port.check(sessionId, scopeRoot!, action.id, checked).then((answer) => answer.ok ? read() : setError(answer.error))
          }} />{action.title}</label>
        {choices.length > 0 && <>
          <ul className="commit-actions-list__choices" aria-label={`Choices of ${action.title}`}>
            {choices.map((choice) => <li key={choice.id}><label className="commit-actions-list__chip" title={choice.label}>
              <input type="checkbox" checked={choice.checked} disabled={choicesLocked} onChange={(event) =>
              {
                const checked = event.target.checked
                void port.checkChoice(sessionId, scopeRoot!, action.id, choice.id, checked).then((answer) => answer.ok ? read() : setError(answer.error))
              }} />{choice.label}</label></li>)}
          </ul>
          <span className="commit-actions-list__count">{action.checked ? `${checkedCount} / ${choices.length}` : "off"}</span>
          {choices.length >= allNoneFromConst && <span className="commit-actions-list__bulk">
            <button type="button" disabled={choicesLocked || checkedCount === choices.length} onClick={() => { void checkChoices(action, true) }}>All</button>
            <button type="button" disabled={choicesLocked || checkedCount === 0} onClick={() => { void checkChoices(action, false) }}>None</button>
          </span>}
        </>}
      </li>
    })}</ul>}
    {runs.map((run) => <ul key={run.runId} className="commit-actions-list__rows" aria-label={`Commit actions after ${run.revisions.map((revision) => `r${revision}`).join(", ") || "a commit"}`}>
      {run.actions.map((action) =>
      {
        const detail = detailOf(action.state, action.detail)
        return <li key={action.id}>
          <span className="commit-actions-list__run-title">{action.title}</span>
          <span className={`commit-actions-list__state commit-actions-list__state--${action.state}`}>{stateText(action.state)}</span>
          {detail !== null && <span className={`commit-actions-list__detail commit-actions-list__detail--${action.state}`}>{detail}</span>}
          {(action.state === "failed" || action.state === "skipped" || action.state === "unknown-kind") && <button type="button" className="workflow__action commit-actions-list__retry"
            onClick={() => { void port.retry(run.runId, action.id).then((answer) => answer.ok ? read() : setError(answer.error)) }}>
            {action.state === "failed" ? "Retry" : "Run"}</button>}
        </li>
      })}
    </ul>)}
    {error !== null && <p role="alert" className="commit-warning">{error}</p>}
  </section>
}

function stateText(state: CommitActionRunState): string
{
  switch (state)
  {
    case "pending": return "waiting"
    case "running": return "running"
    case "done": return "done"
    case "failed": return "failed"
    case "skipped": return "skipped"
    case "unknown-kind": return "unknown kind"
    default: throw new Error(`Unknown commit action state ${String(state satisfies never)}`)
  }
}

function detailOf(state: CommitActionRunState, detail: string | undefined): string | null
{
  switch (state)
  {
    case "pending":
    case "running":
    case "done":
    case "unknown-kind": return detail ?? null
    case "failed": return detail ?? "no detail"
    case "skipped": return detail ?? "commit not proven"
    default: throw new Error(`Unknown commit action state ${String(state satisfies never)}`)
  }
}
