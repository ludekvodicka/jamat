import { useEffect, useRef, useState } from "react"
import { createPortal } from "react-dom"
import { AppControl } from "../../ipc/appControl"
import { ErrorText } from "../../../shared/errorText"
import "../../overlays/sessionDetails/sessionDetails.css"

/** Where a start from the sessions tree begins: a plan row names its file, a project row its directory. */
export interface StartSourceTarget { path: string; owner: string | null; title: string }

/**
 * Starts a plan or task session from the Tickets & Plans section. It opens the file without items: the session's
 * prompt declares the items it works (`sessions items --self --set`). A refusal stays in the dialog, word for word.
 */
export function StartSourceDialog(props: { target: StartSourceTarget; onClose: () => void }): React.JSX.Element
{
  const [kind, setKind] = useState<"plan" | "task">("plan")
  const [path, setPath] = useState(props.target.path)
  const [number, setNumber] = useState("")
  const [title, setTitle] = useState(props.target.title)
  const [mode, setMode] = useState<"" | "wt" | "wc">("")
  const [agent, setAgent] = useState<"" | "claude" | "codex" | "antigravity">("")
  const [problem, setProblem] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const running = useRef(false)
  const active = useRef(true)
  useEffect(() =>
  {
    active.current = true
    return () => { active.current = false }
  }, [])
  const ready = path.trim() !== "" && title.trim() !== ""
  const submit = async (): Promise<void> =>
  {
    if (running.current || !ready) return
    running.current = true
    setBusy(true)
    setProblem(null)
    try
    {
      const result = await AppControl.value("plans.open", { kind, path: path.trim(), title: title.trim(),
        ...(props.target.owner === null ? {} : { owner: props.target.owner }), ...(number.trim() ? { number: number.trim() } : {}),
        ...(mode ? { isolation: mode } : {}), ...(agent ? { agent } : {}) })
      if (!active.current) return
      if (result.ok) props.onClose()
      else setProblem(result.error)
    }
    catch (error) { if (active.current) setProblem(ErrorText.of(error)) }
    finally { running.current = false; if (active.current) setBusy(false) }
  }
  const close = (): void => { if (!running.current) props.onClose() }
  return createPortal(<div className="jamat-session-details" onMouseDown={event => { if (event.target === event.currentTarget) close() }}>
    <div className="jamat-session-details__card" role="dialog" aria-modal="true" aria-label="Start plan or task session"
      onKeyDown={event =>
      {
        event.stopPropagation()
        if (event.key === "Escape") { event.preventDefault(); close() }
      }}>
      <header className="jamat-session-details__head"><span className="jamat-session-details__title">Start plan or task session</span></header>
      <div className="jamat-session-details__body">
        <p>The session opens the file in its project and declares the items it works when it starts.</p>
        <label className="jamat-session-details__field">Kind
          <select aria-label="Kind" value={kind} disabled={busy} onChange={event => setKind(event.target.value === "task" ? "task" : "plan")}>
            <option value="plan">Plan</option><option value="task">Task</option>
          </select>
        </label>
        <label className="jamat-session-details__field">File
          <input autoFocus aria-label="File" value={path} disabled={busy} placeholder="Absolute path of the plan or task file"
            onChange={event => setPath(event.target.value)} />
        </label>
        <label className="jamat-session-details__field">Reference
          <input aria-label="Reference" value={number} disabled={busy} placeholder="p261208-003e.T2 (optional)" onChange={event => setNumber(event.target.value)} />
        </label>
        <label className="jamat-session-details__field">Title
          <input aria-label="Title" value={title} disabled={busy} onChange={event => setTitle(event.target.value)} />
        </label>
        <label className="jamat-session-details__field">Mode
          <select aria-label="Mode" value={mode} disabled={busy} onChange={event => setMode(event.target.value === "wt" || event.target.value === "wc" ? event.target.value : "")}>
            <option value="">Default</option><option value="wt">Own worktree (WT)</option><option value="wc">Project working copy (WC)</option>
          </select>
        </label>
        <label className="jamat-session-details__field">Agent
          <select aria-label="Agent" value={agent} disabled={busy} onChange={event =>
          {
            const value = event.target.value
            setAgent(value === "claude" || value === "codex" || value === "antigravity" ? value : "")
          }}>
            <option value="">Default</option><option value="antigravity">Antigravity</option><option value="claude">Claude</option><option value="codex">Codex</option>
          </select>
        </label>
        {problem && <p className="jamat-session-details__error" role="alert">{problem}</p>}
        <div className="jamat-session-details__actions">
          <button className="jamat-session-details__button jamat-session-details__button--primary" type="button" disabled={busy || !ready} onClick={() => void submit()}>Start</button>
          <button className="jamat-session-details__button" type="button" disabled={busy} onClick={close}>Cancel</button>
        </div>
      </div>
    </div>
  </div>, document.body)
}
