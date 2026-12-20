import type { CommitPanePorts } from "../versioning/commitPanePorts"
import type { TaskPanePorts } from "../taskView/taskPaneStore"
import type { TicketLogPort } from "../sessionActions/ticketLogList"
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react"

import { ScriptDuration } from "../../../lib-orchestrator/sessionManager/scripts/scriptDuration"
import type {
  SessionInfo,
  SessionSetupAgreement,
  SessionsSnapshot,
  SessionStepInfo,
  SessionWorkflowAction,
  SessionWorkflowInfo,
  SessionWorkflowStep,
  SessionWorkflowStepState,
  SessionWorkflowTarget,
  WorktreeCardPress,
  WorktreeCardState,
} from "../../../lib-orchestrator/sessionManager/sessionManagerApi.types"
import type { SnapshotStore } from "../ipc/snapshotStore"
import type { FinalizeAgreement } from "../overlays/finalize/finalizeCatalog"
import { StateCard, StateCardText } from "../sessionActions/stateCard"
import { ConflictList, type ConflictListPorts } from "./conflictList"
import "./workflow.css"

/** How a footer press went: done, refused with its sentence, or asking what the Finish dialog asks. */
export type WorkflowPressAnswer =
  | { kind: "done" }
  | { kind: "refused"; sentence: string }
  | { kind: "agreement"; setup: SessionSetupAgreement }
  | { kind: "working"; sentence: string }

export interface WorkflowPorts {
  requestRun?: (command: string, cwd: string) => Promise<string | null>
  clearHistory?: () => Promise<string | null>
  reviews?: CommitPanePorts
  tasks?: TaskPanePorts
  /** The action log of a ticket session; absent for a session of another computer. */
  ticketLog?: TicketLogPort
  openStep: (target: SessionWorkflowTarget, title: string) => void
  press: (action: SessionWorkflowAction, agreement: FinalizeAgreement, commit?: WorkflowCommit) => Promise<WorkflowPressAnswer>
  /** What the rows of the conflict list do. */
  conflicts: ConflictListPorts
}

export type WorkflowReviewProof = Omit<Extract<import("../../../lib-orchestrator/remoteControl/remoteReviewApi.types").RemoteReviewDecision, { kind: "finish" }>, "kind" | "workflow" | "operationId">
export interface WorkflowCommit {
  repositories?: import("../../../lib-orchestrator/worktrees/worktreeState").WorktreeRepositoryReview[]
  reviewVersion?: number
  acknowledgedFindings?: import("../../../lib-orchestrator/svn/svnCommitMessageCheck").CommitMessageFinding[]
  messageSource?: import("../../../lib-orchestrator/svn/svnCommitMessageCheck").CommitMessageSource
  selection: string[]
  message: string
  reviewed?: { proof: WorkflowReviewProof; workflowId: string; revision: number }
}

/** What the footer shows under its presses after the last one. */
type WorkflowFooterNote =
  | { kind: "none" }
  | { kind: "refused"; sentence: string }
  | { kind: "agreement"; action: SessionWorkflowAction; setup: SessionSetupAgreement }
  | { kind: "working"; action: SessionWorkflowAction; sentence: string }

/**
 * The workflow of the tab's own session: every word, state and action is the library's
 * (`SessionInfo.workflow`). The pane adds the glyph, the durations from the timestamps, and the live
 * line of a running step: the session's own step for a client stage, the run's last output line for
 * a run. It ticks once a second only while it is visible and the workflow is open.
 */
export function WorkflowPane(props: {
  ref?: React.Ref<HTMLElement>
  session: SessionInfo | null
  /** Where the run sessions are read from, for the live line of a running run. */
  sessions: Pick<SnapshotStore<SessionsSnapshot>, "current" | "subscribe">
  visible: boolean
  ports: WorkflowPorts
}): React.JSX.Element
{
  const workflow = props.session?.workflow
  const now = useSecondTicks(props.visible && workflow?.open === true)
  const runLines = useRunLines(props.sessions, workflow)
  const workflowStateKey = WorkflowFooterNotes.stateKeyOf(workflow)
  const workflowStateKeyRef = useRef(workflowStateKey)
  workflowStateKeyRef.current = workflowStateKey
  const [noteState, setNoteState] = useState<{ value: WorkflowFooterNote; stateKey: string }>({ value: { kind: "none" }, stateKey: workflowStateKey })
  const note = noteState.value.kind !== "none" && noteState.stateKey === workflowStateKey ? noteState.value : { kind: "none" as const }
  const setNote = (value: WorkflowFooterNote): void => setNoteState({ value, stateKey: workflowStateKeyRef.current })
  const [busy, setBusy] = useState(false)
  const [pressing, setPressing] = useState<SessionWorkflowAction | null>(null)
  const [pendingCard, setPendingCard] = useState<{ key: string; state: WorktreeCardState } | null>(null)
  const [stepsOpen, setStepsOpen] = useState(false)
  const inFlight = useRef(false)
  const conflictsRef = useRef<HTMLElement>(null)
  const ports = props.ports
  const action = props.session?.svnAction
  const conflicts = action?.conflicts ?? null
  const summary = action?.summary ?? null
  // The list belongs to the newest conflict step; an older round's step only says it waited.
  const conflictStep = (workflow?.rounds ?? []).flatMap((round) => round.steps).filter((step) => step.target.kind === "conflicts").at(-1)?.key
  const showsConflicts = (step: SessionWorkflowStep): boolean => step.key === conflictStep && conflicts !== null && summary !== null
  const current = WorkflowPlaces.currentStepOf(workflow)
  const stepActions = current === null ? [] : (workflow?.actions ?? []).filter((action) => action.place === "step")
  const footerActions = (workflow?.actions ?? []).filter((action) => !stepActions.includes(action))
  const actionButton = (action: SessionWorkflowAction): React.JSX.Element => (
    <button
      key={action.id}
      type="button"
      className={`workflow__action${action.primary ? " workflow__action--primary" : ""}`}
      disabled={busy}
      onClick={() => void press(action, {})}
    >
      {action.label}
    </button>
  )
  const press = async (action: SessionWorkflowAction, agreement: FinalizeAgreement): Promise<void> =>
  {
    if (inFlight.current) return
    inFlight.current = true
    setBusy(true)
    setPressing(action)
    setNote({ kind: "none" })
    try
    {
      const answer = await ports.press(action, agreement)
      if (answer.kind !== "done" || action.id === "later" || action.id === "open-in-vscode" || action.id === "open-folder" || action.id === "open-worker" || action.id === "show-saved-copies" || action.id === "open-merger")
        setPendingCard(null)
      setNote(WorkflowFooterNotes.of(action, answer))
    }
    catch (error) { setPendingCard(null); setNote({ kind: "refused", sentence: String(error) }) }
    finally
    {
      inFlight.current = false
      setBusy(false)
      setPressing(null)
    }
  }
  const cardPending = workflow?.card !== undefined && pendingCard !== null && pendingCard.state === workflow.card.state
    ? pendingCard.key : null
  useEffect(() =>
  {
    setPendingCard((held) => held !== null && held.state !== workflow?.card?.state ? null : held)
  }, [workflow?.card?.state])
  const handleCardPress = (cardPress: WorktreeCardPress): void =>
  {
    if (workflow?.card !== undefined)
      setPendingCard({ key: StateCardText.pressKey(cardPress), state: workflow.card.state })
    void press(cardPress, {})
  }
  if (workflow === undefined)
    return (
      <section className="workflow" ref={props.ref} tabIndex={-1} aria-label="Workflow">
        <p className="workflow__empty">Nothing runs for this session now.</p>
      </section>
    )
  if (workflow.card !== undefined)
  {
    const totalSteps = workflow.rounds.reduce((sum, round) => sum + round.steps.length, 0)
    return (
      <section className="workflow" ref={props.ref} tabIndex={-1} aria-label="Workflow" data-open={workflow.open}>
        <StateCard
          card={workflow.card}
          pending={cardPending}
          refusal={note.kind === "refused" ? note.sentence : null}
          onPress={handleCardPress}
        />
        {(note.kind === "agreement" || note.kind === "working") && (
          <WorkflowFooterNoteView note={note} busy={busy} onAgree={(action, agreement) => void press(action, agreement)} />
        )}
        {totalSteps > 0 && (
          <div className="session-actions__folded-steps">
            <button type="button" className="session-actions__toggle session-actions__steps-toggle" aria-expanded={stepsOpen}
              onClick={() => setStepsOpen((open) => !open)}>
              {stepsOpen ? `Hide steps (${totalSteps})` : `Show steps (${totalSteps})`}
            </button>
            {stepsOpen && (
              <div className="workflow__rounds">
                {workflow.rounds.map((round, index) => (
                  <section key={`${index}:${round.title}`} className="workflow__round" aria-label={round.title}>
                    {workflow.rounds.length > 1 && <h3 className="workflow__round-title">{round.title}</h3>}
                    <ol className="workflow__steps">
                      {round.steps.map((step) => (
                        <li key={step.key}>
                          <WorkflowStepRow
                            step={step}
                            now={now}
                            live={WorkflowLive.textOf(step, props.session?.step?.text ?? null, runLines)}
                            opens={step.target.kind === "conflicts" ? showsConflicts(step) : step.target.kind !== "none"}
                            onOpen={() => step.target.kind === "conflicts"
                              ? WorkflowConflicts.reveal(conflictsRef.current)
                              : props.ports.openStep(step.target, step.title)}
                          />
                        </li>
                      ))}
                    </ol>
                  </section>
                ))}
              </div>
            )}
          </div>
        )}
      </section>
    )
  }
  return (
    <section className="workflow" ref={props.ref} tabIndex={-1} aria-label="Workflow" data-open={workflow.open}>
      <header className="workflow__header">
        <h2 className="workflow__title">{workflow.title}</h2>
        <p className="workflow__summary">{workflow.summary}</p>
      </header>
      <div className="workflow__rounds">
        {workflow.rounds.map((round, index) => (
          <section key={`${index}:${round.title}`} className="workflow__round" aria-label={round.title}>
            {workflow.rounds.length > 1 && <h3 className="workflow__round-title">{round.title}</h3>}
            <ol className="workflow__steps">
              {round.steps.map((step) => (
                <li key={step.key}>
                  <WorkflowStepRow
                    step={step}
                    now={now}
                    live={WorkflowLive.textOf(step, props.session?.step?.text ?? null, runLines)}
                    opens={step.target.kind === "conflicts" ? showsConflicts(step) : step.target.kind !== "none"}
                    onOpen={() => step.target.kind === "conflicts"
                      ? WorkflowConflicts.reveal(conflictsRef.current)
                      : props.ports.openStep(step.target, step.title)}
                  />
                  {step.key === current && stepActions.length > 0
                    && <div className="workflow__step-actions" role="group" aria-label={`${step.title} actions`}>
                      {stepActions.map(actionButton)}
                      {pressing !== null && stepActions.some((action) => action.id === pressing.id)
                        && <p role="status" className="workflow__summary">{pressing.label}: sent, Jamat works on it</p>}
                    </div>}
                  {showsConflicts(step) && conflicts !== null && summary !== null
                    && <ConflictList ref={conflictsRef} summary={summary} conflicts={conflicts}
                      mergeBrief={action?.mergeBrief ?? null}
                      ports={ports.conflicts} />}
                </li>
              ))}
            </ol>
          </section>
        ))}
      </div>
      {(footerActions.length > 0 || note.kind !== "none") && (
        <footer className="workflow__footer">
          {footerActions.map(actionButton)}
          {pressing !== null && footerActions.some((action) => action.id === pressing.id)
            && <p role="status" className="workflow__summary">{pressing.label}: sent, Jamat works on it</p>}
          <WorkflowFooterNoteView note={note} busy={busy} onAgree={(action, agreement) => void press(action, agreement)} />
        </footer>
      )}
    </section>
  )
}

export function WorkflowStepRow(props: { step: SessionWorkflowStep; now: number; live: string | null; progress?: number | null; opens: boolean; onOpen: () => void }): React.JSX.Element
{
  const { step } = props
  const progress = props.progress ?? null
  const body = (
    <>
      <span className="workflow__glyph" aria-label={WorkflowStepGlyphs.labelOf(step.state)}>{WorkflowStepGlyphs.of(step.state)}</span>
      <span className="workflow__step-title">{step.title}</span>
      <span className="workflow__time">{WorkflowDurations.textOf(step, props.now)}</span>
      {(props.live ?? step.detail) !== "" && <span className="workflow__detail">{props.live ?? step.detail}</span>}
      {progress !== null && <span className="workflow__bar" role="progressbar" aria-valuemin={0} aria-valuemax={100}
        aria-valuenow={Math.round(progress * 100)}>
        <span className="workflow__bar-fill" style={{ "--step-fraction": progress } as React.CSSProperties} /></span>}
    </>
  )
  if (!props.opens)
    return <div className="workflow__step" data-state={step.state}>{body}</div>
  return (
    <button type="button" className="workflow__step workflow__step--opens" data-state={step.state} onClick={props.onOpen}>
      {body}
    </button>
  )
}

/** The refusal, or the agreement and still-working questions the Finish dialog asks, under the presses. */
export function WorkflowFooterNoteView(props: {
  note: WorkflowFooterNote
  busy: boolean
  onAgree: (action: SessionWorkflowAction, agreement: FinalizeAgreement) => void
}): React.JSX.Element | null
{
  const note = props.note
  const kind = note.kind
  switch (kind)
  {
    case "none": return null
    case "refused": return <p className="workflow__refusal" role="alert">{note.sentence}</p>
    case "agreement":
      return (
        <div className="workflow__agreement" role="group" aria-label="Command agreement">
          <p>This project asks to run these commands in its worktrees before the Finish goes on:</p>
          <ul>{note.setup.commands.map((command, index) => <li key={index}><code>{command}</code></li>)}</ul>
          <button type="button" className="workflow__action workflow__action--primary" disabled={props.busy}
            onClick={() => props.onAgree(note.action, { acknowledgeSetup: note.setup.hash })}>Agree and finish</button>
        </div>
      )
    case "working":
      return (
        <div className="workflow__agreement" role="group" aria-label="Session still works">
          <p role="alert">{note.sentence}</p>
          <button type="button" className="workflow__action workflow__action--primary" disabled={props.busy}
            onClick={() => props.onAgree(note.action, { confirmWorking: true })}>Finish anyway</button>
        </div>
      )
    default: throw new Error(`Unknown workflow footer note: ${JSON.stringify(kind satisfies never)}`)
  }
}

export class WorkflowFooterNotes
{
  static of(action: SessionWorkflowAction, answer: WorkflowPressAnswer): WorkflowFooterNote
  {
    const kind = answer.kind
    switch (kind)
    {
      case "done": return { kind: "none" }
      case "refused": return { kind: "refused", sentence: answer.sentence }
      case "agreement": return { kind: "agreement", action, setup: answer.setup }
      case "working": return { kind: "working", action, sentence: answer.sentence }
      default: throw new Error(`Unknown workflow press answer: ${JSON.stringify(kind satisfies never)}`)
    }
  }

  /**
   * The workflow state a footer note belongs to. When the section leaves that state (a step finishes
   * or fails, the section closes, or its badge changes), an earlier refusal or wait line clears.
   */
  static stateKeyOf(workflow: SessionWorkflowInfo | undefined): string
  {
    if (workflow === undefined) return ""
    const steps = workflow.rounds.flatMap((round) => round.steps.map((step) => `${step.key}:${step.state}`)).join(",")
    return `${workflow.workflowId}\0${String(workflow.open)}\0${workflow.badge}\0${steps}`
  }
}

export function useSecondTicks(enabled: boolean): number
{
  const [now, setNow] = useState(() => Date.now())
  useEffect(() =>
  {
    if (!enabled) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1_000)
    return () => clearInterval(timer)
  }, [enabled])
  return now
}

/**
 * The last output line of each running run step, read from the snapshot. A string is the store's
 * value, so the pane draws again only when a line moved, never for another session's change.
 */
export function useRunLines(
  sessions: Pick<SnapshotStore<SessionsSnapshot>, "current" | "subscribe">,
  workflow: SessionWorkflowInfo | undefined,
): ReadonlyMap<string, string>
{
  const runIds = WorkflowLive.runningRunsOf(workflow).join("\n")
  const read = useCallback((): string =>
  {
    if (runIds === "") return ""
    const wanted = new Set(runIds.split("\n"))
    const lines = (sessions.current().snapshot?.sessions ?? [])
      .filter((session) => wanted.has(session.sessionId) && session.step !== undefined)
      .map((session) => [session.sessionId, session.step?.text ?? ""])
    return JSON.stringify(lines)
  }, [sessions, runIds])
  const subscribe = useCallback((listener: () => void) => sessions.subscribe(listener), [sessions])
  const value = useSyncExternalStore(subscribe, read)
  return new Map(value === "" ? [] : JSON.parse(value) as [string, string][])
}

export class WorkflowPlaces
{
  /** The key of the newest step that waits or runs: the step whose presses are drawn under it; null when none does. */
  static currentStepOf(workflow: SessionWorkflowInfo | undefined): string | null
  {
    return (workflow?.rounds ?? []).flatMap((round) => round.steps)
      .filter((step) => step.state === "waits" || step.state === "running").at(-1)?.key ?? null
  }
}

export class WorkflowConflicts
{
  /** A click on the conflict step brings its list into view. */
  static reveal(list: HTMLElement | null): void
  {
    if (list === null) return
    list.scrollIntoView?.({ block: "nearest" })
    list.focus({ preventScroll: true })
  }
}

export class WorkflowLive
{
  /** The run ids of the running steps that have a run. */
  static runningRunsOf(workflow: SessionWorkflowInfo | undefined): string[]
  {
    return (workflow?.rounds ?? []).flatMap((round) => round.steps)
      .flatMap((step) => step.state === "running" && "runId" in step.target ? [step.target.runId] : [])
  }

  /** The session's step in one line: its text, then the exact work it does. */
  static stepTextOf(sessionStep: SessionStepInfo | null | undefined): string | null
  {
    if (sessionStep === null || sessionStep === undefined) return null
    return sessionStep.detail === null ? sessionStep.text : `${sessionStep.text} · ${sessionStep.detail}`
  }

  /** The done share of a running client stage, or null where the library counted no total. */
  static fractionOf(step: SessionWorkflowStep, sessionStep: SessionStepInfo | null | undefined): number | null
  {
    if (step.state !== "running" || step.target.kind !== "none") return null
    const progress = sessionStep?.progress ?? null
    if (progress === null || progress.total === null || progress.total === 0) return null
    return Math.min(1, Math.max(0, progress.done / progress.total))
  }

  /** A running client stage says the session's step; a running run its last output line; anything else its detail. */
  static textOf(step: SessionWorkflowStep, sessionStep: string | null, runLines: ReadonlyMap<string, string>): string | null
  {
    if (step.state !== "running") return null
    const target = step.target
    const kind = target.kind
    switch (kind)
    {
      case "none": return sessionStep
      case "run": case "agent": case "commit": return runLines.get(target.runId) ?? null
      case "conflicts": return null
      default: throw new Error(`Unknown workflow target: ${JSON.stringify(kind satisfies never)}`)
    }
  }
}

export class WorkflowDurations
{
  static textOf(step: SessionWorkflowStep, now: number): string
  {
    if (step.startedAt === null) return ""
    if (step.state === "running") return ScriptDuration.elapsedText(now - step.startedAt)
    return step.endedAt === null ? "" : ScriptDuration.text(step.endedAt - step.startedAt)
  }
}

export class WorkflowStepGlyphs
{
  static of(state: SessionWorkflowStepState): string
  {
    switch (state)
    {
      case "pending": return "○"
      case "running": return "◐"
      case "done": return "✓"
      case "failed": return "✕"
      case "waits": return "!"
      case "skipped": return "-"
      default: throw new Error(`Unknown workflow step state: ${JSON.stringify(state satisfies never)}`)
    }
  }

  static labelOf(state: SessionWorkflowStepState): string
  {
    switch (state)
    {
      case "pending": return "Pending"
      case "running": return "Running"
      case "done": return "Done"
      case "failed": return "Failed"
      case "waits": return "Waits for you"
      case "skipped": return "Skipped"
      default: throw new Error(`Unknown workflow step state: ${JSON.stringify(state satisfies never)}`)
    }
  }
}
