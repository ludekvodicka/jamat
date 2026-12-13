import { useEffect, useState } from "react"

import type { AppOperationMap } from "../../../lib-orchestrator/clientApi/appOperationMap"
import type { IpcResult } from "../../shared/appClientUiIpc"

export type TicketLogRow = AppOperationMap["tickets.log"]["response"]["rows"][number]
/** The local action log of ticket sessions; a session of another computer has none. */
export interface TicketLogPort { read(sessionId: string): Promise<IpcResult<{ rows: TicketLogRow[] }>> }

/**
 * The pre- and post-actions of a ticket session (ticket resolved, assigned, worktree, prompt sent,
 * closed, moved or released) with their results. Draws nothing while there is nothing to show.
 */
export function TicketLogList(props: { port: TicketLogPort | undefined; sessionId: string; refreshKey?: unknown }): React.JSX.Element | null
{
  const [rows, setRows] = useState<TicketLogRow[]>([])
  const [error, setError] = useState<string | null>(null)
  const { port, sessionId } = props
  useEffect(() =>
  {
    if (!port) return
    let current = true
    void port.read(sessionId).then((answer) =>
    {
      if (!current) return
      if (answer.ok) { setRows(answer.value.rows); setError(null) }
      else setError(answer.error)
    })
    return () => { current = false }
  }, [port, sessionId, props.refreshKey])
  if (!port || (rows.length === 0 && error === null)) return null
  return <section className="commit-actions-list" aria-label="Ticket actions">
    <h3 className="workflow__round-title">Ticket</h3>
    {rows.length > 0 && <ul className="commit-actions-list__rows">{rows.map((row, index) => <li key={`${row.at}:${index}`}>
      <span>{row.title}</span>
      <span className={row.state === "failed" ? "workflow__refusal" : undefined}>{row.state === "failed" ? `failed: ${row.detail}` : row.detail}</span>
      <time dateTime={new Date(row.at).toISOString()}>{new Date(row.at).toLocaleTimeString()}</time>
    </li>)}</ul>}
    {error !== null && <p role="alert" className="workflow__refusal">{error}</p>}
  </section>
}
