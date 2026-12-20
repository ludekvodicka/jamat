import { useEffect, useRef, useState } from "react"
import { createPortal } from "react-dom"
import type {
  SessionInfo,
  SessionParentKind,
  SessionsOpResult,
} from "../../../../lib-orchestrator/sessionManager/sessionManagerApi.types"
import type { IpcResult } from "../../../shared/appClientUiIpc"
import { ErrorText } from "../../../shared/errorText"
import "../../overlays/sessionDetails/sessionDetails.css"

const parentKindsConst: readonly { kind: SessionParentKind; label: string }[] = [
  { kind: "subsession", label: "Sub-session" },
  { kind: "worker", label: "Worker" },
  { kind: "worktree", label: "Worktree" },
  { kind: "ticket", label: "Ticket" },
]

export function MoveParentDialog(props: {
  sessionId: string
  sessionTitle: string
  currentParentId: string | null
  candidates: readonly Pick<SessionInfo, "sessionId" | "title" | "life">[]
  onSubmit: (parentId: string, kind: SessionParentKind) => Promise<IpcResult<SessionsOpResult>>
  onClose: () => void
}): React.JSX.Element
{
  const [parentId, setParentId] = useState(
    () => props.candidates.find((candidate) => candidate.sessionId !== props.currentParentId)?.sessionId
      ?? props.candidates[0]?.sessionId ?? "",
  )
  const [kind, setKind] = useState<SessionParentKind>("subsession")
  const [problem, setProblem] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const running = useRef(false)
  const active = useRef(true)
  useEffect(() =>
  {
    active.current = true
    return () => { active.current = false }
  }, [])
  const submit = async (): Promise<void> =>
  {
    if (running.current || !parentId) return
    running.current = true
    setBusy(true)
    setProblem(null)
    try
    {
      const result = await props.onSubmit(parentId, kind)
      if (!active.current) return
      if (!result.ok) setProblem(result.error)
      else if (!result.value.ok) setProblem(result.value.detail)
      else props.onClose()
    }
    catch (error) { if (active.current) setProblem(ErrorText.of(error)) }
    finally { running.current = false; if (active.current) setBusy(false) }
  }
  const close = (): void => { if (!running.current) props.onClose() }
  return createPortal(<div className="jamat-session-details" onMouseDown={event => { if (event.target === event.currentTarget) close() }}>
    <div className="jamat-session-details__card" role="dialog" aria-modal="true" aria-label="Move under session"
      onKeyDown={event =>
      {
        event.stopPropagation()
        if (event.key === "Escape") { event.preventDefault(); close() }
        else if (event.key === "Tab")
        {
          const controls = [...event.currentTarget.querySelectorAll<HTMLElement>("select:not(:disabled), button:not(:disabled)")]
          const index = controls.indexOf(document.activeElement as HTMLElement)
          if (controls.length > 0)
          {
            event.preventDefault()
            controls[(index + (event.shiftKey ? controls.length - 1 : 1)) % controls.length]?.focus()
          }
        }
      }}>
      <header className="jamat-session-details__head"><span className="jamat-session-details__title">Move under session</span></header>
      <div className="jamat-session-details__body">
        <p>Nest {props.sessionTitle} under another session in this project.</p>
        <label className="jamat-session-details__field">Parent session
          <select autoFocus aria-label="Parent session" value={parentId} disabled={busy} onChange={event => setParentId(event.target.value)}>
            {props.candidates.map((candidate) => (
              <option key={candidate.sessionId} value={candidate.sessionId}>
                {candidate.title}{candidate.sessionId === props.currentParentId ? " (current)" : ""}
              </option>
            ))}
          </select>
        </label>
        <label className="jamat-session-details__field">Link kind
          <select aria-label="Link kind" value={kind} disabled={busy} onChange={event => setKind(event.target.value as SessionParentKind)}>
            {parentKindsConst.map((entry) => <option key={entry.kind} value={entry.kind}>{entry.label}</option>)}
          </select>
        </label>
        {problem && <p className="jamat-session-details__error" role="alert">{problem}</p>}
        <div className="jamat-session-details__actions">
          <button className="jamat-session-details__button jamat-session-details__button--primary" type="button" disabled={busy || !parentId} onClick={() => void submit()}>Move</button>
          <button className="jamat-session-details__button" type="button" disabled={busy} onClick={close}>Cancel</button>
        </div>
      </div>
    </div>
  </div>, document.body)
}
