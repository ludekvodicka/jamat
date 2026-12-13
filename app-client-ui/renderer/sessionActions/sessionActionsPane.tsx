import { useCallback, useEffect, useRef, useState } from "react"

import type { SessionInfo, SessionsSnapshot, SessionWorkflowAction, SessionWorkflowInfo, SessionWorkflowStep } from "../../../lib-orchestrator/sessionManager/sessionManagerApi.types"
import type { SnapshotStore } from "../ipc/snapshotStore"
import { ErrorText } from "../../shared/errorText"
import type { FinalizeAgreement } from "../overlays/finalize/finalizeCatalog"
import { WorkflowPane, WorkflowStepRow, WorkflowPlaces, WorkflowLive, WorkflowFooterNotes, WorkflowFooterNoteView,
  useRunLines, useSecondTicks, type WorkflowPorts } from "../workflow/workflowPane"
import { CommitPane, type CommitPaneDraftState } from "../versioning/commitPane"
import { CommitPaneChannel } from "../versioning/commitPanePorts"
import { CommitActionsList } from "../versioning/commitActionsList"
import { TicketLogList } from "./ticketLogList"
import type { CommitRepositoryMessageItem } from "../versioning/commitTargetsList"
import type { FileViewerChangedOpen } from "../fileViewer/fileViewerPanel.types"
import type { SplitPrimaryAction } from "../shell/splitPrimaryActionRegistry"
import { StepBody } from "./stepBody"
import { useFollowEnd } from "../taskView/useFollowEnd"
import { WorktreeValidation } from "./worktreeValidation"
import "./sessionActions.css"

const repositoryKey = (repository: { root: string; repository: string }): string => JSON.stringify([repository.root, repository.repository])
const hasMessageBody = (message: string): boolean => message.trim().replace(/^\[[^\]\s]+\](?:\s|$)/, "").trim() !== ""
/** Where a repository's working copy sits under the review scope, as the file list names its group: empty for the scope itself. */
const mountOf = (scopeRoot: string, root: string): string =>
{
  const scope = scopeRoot.replace(/\\/g, "/").replace(/\/+$/, "")
  const path = root.replace(/\\/g, "/").replace(/\/+$/, "")
  if (path.toLowerCase() === scope.toLowerCase()) return ""
  return path.toLowerCase().startsWith(`${scope.toLowerCase()}/`) ? path.slice(scope.length + 1) : root
}

interface ActionsPaneProps {
  ref?: React.Ref<HTMLElement>
  session: SessionInfo | null
  sessions: Pick<SnapshotStore<SessionsSnapshot>, "current" | "subscribe">
  visible: boolean
  unavailable?: string | null
  ports: WorkflowPorts
  /** Reports the embedded review's primary commit action while Review changes is shown. */
  onPrimaryAction?: (action: SplitPrimaryAction | null) => void
  onOpenChanged?: (value: FileViewerChangedOpen) => string | null
  onOpenSeparately?: (vcs: "svn" | "git", scopeRoot: string) => void
}

export function SessionActionsPane(props: ActionsPaneProps): React.JSX.Element
{
  const [dismissedReview, setDismissedReview] = useState<string | null>(null)
  const [expandedSections, setExpandedSections] = useState<Record<string, boolean>>({})
  const [expandedSteps, setExpandedSteps] = useState<Record<string, Record<string, boolean>>>({})
  const [clearing, setClearing] = useState(false)
  const [clearError, setClearError] = useState<string | null>(null)
  const [container, setContainer] = useState<HTMLElement | null>(null)
  const outerRef = props.ref
  const ref = useCallback((node: HTMLElement | null) =>
  {
    setContainer(node)
    if (typeof outerRef === "function") outerRef(node)
    else if (outerRef) outerRef.current = node
  }, [outerRef])
  useFollowEnd(container)
  const sections = !props.unavailable && props.session?.actions !== undefined
    ? props.session.actions.sections.map((section) =>
    {
        const current = WorkflowPlaces.currentStepOf(section)
        const review = section.open && props.ports.reviews !== undefined ? section.rounds.flatMap((round) => round.steps)
          .find((step) => step.key === current && step.body?.kind === "commit") : undefined
        return { section, review, reviewKey: review === undefined ? null : `${section.workflowId}:${review.key}` }
      })
    : []
  const pending = sections.findLast((entry) => entry.review !== undefined)
  const activeReview = pending?.reviewKey !== dismissedReview ? pending?.reviewKey ?? null : null
  const onPrimaryActionRef = useRef(props.onPrimaryAction)
  onPrimaryActionRef.current = props.onPrimaryAction
  useEffect(() =>
  {
    if (activeReview === null) onPrimaryActionRef.current?.(null)
  }, [activeReview])
  useEffect(() => () => { onPrimaryActionRef.current?.(null) }, [])
  if (props.unavailable) return <section ref={props.ref} tabIndex={-1} aria-label="Session actions"><p role="status">{props.unavailable}</p></section>
  if (props.session?.actions === undefined) return <WorkflowPane {...props} />
  return <section ref={ref} tabIndex={-1} aria-label="Session actions" className={`session-actions${activeReview === null ? "" : " session-actions--review"}`}
    onKeyDown={(event) =>
    {
      if (activeReview === null || event.key !== "Escape" || event.nativeEvent.isComposing || event.repeat || event.altKey || event.ctrlKey || event.metaKey
        || (event.target instanceof Element && event.target.closest("[role=\"menu\"]"))) return
      event.preventDefault()
      event.stopPropagation()
      setDismissedReview(activeReview)
    }}>
    <div className="session-actions__toolbar" role="toolbar" aria-label="Session actions tools" hidden={activeReview !== null}>
      <button type="button" className="workflow__action" title="Clear completed actions and their saved logs"
        disabled={!props.ports.clearHistory || clearing || !sections.some(({ section }) => !section.open && section.actions.length === 0)} onClick={() =>
        {
          setClearing(true)
          setClearError(null)
          void Promise.resolve().then(() => props.ports.clearHistory!())
            .then(setClearError)
            .catch((error: unknown) => setClearError(ErrorText.of(error)))
            .finally(() => setClearing(false))
        }}>{clearing ? "Clearing…" : "Clear"}</button>
      <button type="button" className="workflow__action" disabled={sections.length === 0} onClick={() =>
      {
        setExpandedSections(Object.fromEntries(sections.map(({ section }) => [section.workflowId, false])))
        setExpandedSteps(Object.fromEntries(sections.map(({ section }) => [section.workflowId,
          Object.fromEntries(section.rounds.flatMap((round) => round.steps).map((step) => [step.key, false]))])))
      }}>Collapse all</button>
      {clearError !== null && <p role="alert" className="workflow__refusal">{clearError}</p>}
    </div>
    {props.session.actions.sections.length === 0 && <p className="workflow__empty">No session actions recorded.</p>}
    {sections.map(({ section, review, reviewKey }) => <ActionsSection key={section.workflowId} {...props} section={section} review={review}
      expanded={expandedSections[section.workflowId]} expandedSteps={expandedSteps[section.workflowId] ?? {}}
      onExpand={(value) => setExpandedSections((held) => ({ ...held, [section.workflowId]: value }))}
      onExpandStep={(key, value) => setExpandedSteps((held) => ({ ...held, [section.workflowId]: { ...held[section.workflowId], [key]: value } }))}
      reviewOpen={reviewKey !== null && reviewKey === activeReview} hidden={activeReview !== null && reviewKey !== activeReview}
      onReview={() => setDismissedReview(null)} onCloseReview={() => setDismissedReview(reviewKey)} />)}
    {activeReview === null && props.session.ticket !== undefined && <TicketLogList port={props.ports.ticketLog} sessionId={props.session.sessionId}
      refreshKey={`${props.session.worktreeView?.version ?? 0}:${props.session.actions.sections.length}:${props.session.life}`} />}
    {activeReview === null && <CommitActionsList port={props.ports.reviews?.commitActions} sessionId={props.session.sessionId} scopeRoot={null}
      showProposal={false} runs={() => true} title="Commit actions"
      refreshKey={`${props.session.worktreeView?.version ?? 0}:${props.session.actions.sections.length}:${props.session.continuation?.step ?? ""}:${props.session.life}`} />}
  </section>
}

function ActionsSection(props: ActionsPaneProps & { section: SessionWorkflowInfo; review?: SessionWorkflowStep; reviewOpen: boolean; hidden: boolean
  expanded?: boolean; expandedSteps: Record<string, boolean>; onExpand: (value: boolean) => void; onExpandStep: (key: string, value: boolean) => void
  onReview: () => void; onCloseReview: () => void }): React.JSX.Element
  {
  const section = props.section
  // A closed section that still offers presses, such as a kept worktree's Discard, starts open too.
  const initiallyExpanded = useRef(section.open || section.actions.length > 0)
  const expanded = props.expanded ?? initiallyExpanded.current
  // A section drawn closed that starts to run or wait again opens, or its progress stays hidden
  // under a bare heading (Mirabia 167, 2026-11-16). Collapsing it later is the person's choice.
  const wasOpen = useRef(section.open)
  const expand = useRef(props.onExpand)
  expand.current = props.onExpand
  useEffect(() =>
  {
    if (section.open && !wasOpen.current) expand.current(true)
    wasOpen.current = section.open
  }, [section.open])
  const workflowStateKey = WorkflowFooterNotes.stateKeyOf(section)
  const workflowStateKeyRef = useRef(workflowStateKey)
  workflowStateKeyRef.current = workflowStateKey
  const [noteState, setNoteState] = useState<{ value: ReturnType<typeof WorkflowFooterNotes.of>; stateKey: string }>({ value: { kind: "none" }, stateKey: workflowStateKey })
  const note = noteState.value.kind !== "none" && noteState.stateKey === workflowStateKey ? noteState.value : { kind: "none" as const }
  const setNote = (value: ReturnType<typeof WorkflowFooterNotes.of>): void => setNoteState({ value, stateKey: workflowStateKeyRef.current })
  const [busy, setBusy] = useState(false)
  /** The press that waits for its answer; a Finish step can take seconds before the record moves (UA1-J09-8). */
  const [pressing, setPressing] = useState<SessionWorkflowAction | null>(null)
  /** The step that waited when Publish was pressed; the press answers only after the whole drive, removal included. */
  const [pressedStep, setPressedStep] = useState<string | null>(null)
  const [confirm, setConfirm] = useState<SessionWorkflowAction | null>(null)
  /** The step whose presses Later folded into its line; the step itself still waits. */
  const [deferred, setDeferred] = useState<{ key: string; line: string } | null>(null)
  const repositoryReviews: NonNullable<CommitPaneDraftState["repositories"]> = props.review?.body?.kind === "commit" ? props.review.body.repositories ?? [] : []
  // A peer of an older build sends no separateMessages, only its several repositories.
  const multipleRepositories = repositoryReviews.length > 1 || props.review?.body?.kind === "commit" && props.review.body.separateMessages === true && repositoryReviews.length > 0
  const [repositoryMessages, setRepositoryMessages] = useState<Record<string, string>>({})
  const [openRepositories, setOpenRepositories] = useState<Record<string, boolean>>({})
  const [repositoryDrafts, setRepositoryDrafts] = useState<CommitPaneDraftState["repositories"]>()
  const repositories = (repositoryDrafts ?? repositoryReviews).map((repository) => ({ ...repository, acknowledged: [] }))
  const unsavedRepositories = repositories.some((repository) => repositoryMessages[repositoryKey(repository)] !== undefined
    && repositoryMessages[repositoryKey(repository)] !== repository.message)
  const draft = useRef<CommitPaneDraftState | null>(null)
  const [draftState, setDraftState] = useState<CommitPaneDraftState | null>(null)
  const reviewVersion = useRef<{ key: string; version: number | undefined } | null>(null)
  const [reviewReload, setReviewReload] = useState(0)
  if (!props.reviewOpen) reviewVersion.current = null
  if (props.reviewOpen && props.review !== undefined && reviewVersion.current?.key !== props.review.key)
    reviewVersion.current = { key: props.review.key, version: props.session?.worktreeView?.version }
  const outdated = reviewVersion.current !== null && reviewVersion.current.version !== props.session?.worktreeView?.version
  // Nothing is missing from a selection that has not loaded yet; it named every file while the dialog opened (UA1-J13-7).
  const missingSelection = (state: CommitPaneDraftState): string[] => !state.ready ? [] : section.validation?.requiredSelection?.filter((path) =>
    !state.checked.some((selected) => selected.replace(/\\/g, "/") === path.replace(/\\/g, "/"))) ?? []
  /** Why Publish waits on a repository message, naming the repository as its field does (UA1-J12-7). */
  const reviewScope = props.review?.body?.kind === "commit" ? props.review.body.scopeRoot : null
  const repositoryEmpty = (repository: (typeof repositories)[number]): boolean =>
  {
    const findings = "findings" in repository ? repository.findings ?? [] : []
    if (!findings.some((finding) => finding.id === "empty")) return false
    const local = repositoryMessages[repositoryKey(repository)]
    return local === undefined || local === repository.message || !hasMessageBody(local)
  }
  const repositoryWaits = (state: CommitPaneDraftState): string[] => !multipleRepositories || reviewScope === null ? [] : repositories
    .filter((repository) => state.checked.some((path) => path.replace(/\\/g, "/").startsWith(repository.root.replace(/\\/g, "/") + "/")))
    .flatMap((repository) =>
    {
      const label = `${repository.repositoryName} (${mountOf(reviewScope, repository.root) || "."})`
      return repositoryEmpty(repository) ? [`Enter a commit message for ${label}.`] : []
    })
  const messageEmpty = (state: CommitPaneDraftState): boolean => multipleRepositories
    ? repositories.some(repositoryEmpty)
    : state.messageFindings?.some((finding) => finding.id === "empty") === true
  const reviewPane = useRef<HTMLElement>(null)
  const historyPane = useRef<HTMLDivElement>(null)
  const visible = props.visible && expanded && !props.hidden && !props.reviewOpen
  useEffect(() =>
  {
    if (props.visible && !props.hidden)
      (props.reviewOpen ? reviewPane.current : historyPane.current)?.focus({ preventScroll: true })
  }, [props.reviewOpen, props.visible, props.hidden])
  const now = useSecondTicks(visible && section.open)
  const lines = useRunLines(props.sessions, section)
  const current = WorkflowPlaces.currentStepOf(section)
  // Two clicks in one task both reach an enabled button before `busy` draws (UA1-J12-6): the second
  // is dropped here, and the first sends the version it saw, not one a later render cleared.
  // A button sends the review it was drawn with: `draft` follows one effect later, and a click in
  // between read a review whose file list had not loaded. An agreement answered later has only `draft`.
  const inFlight = useRef(false)
  const press = async (action: SessionWorkflowAction, agreement: FinalizeAgreement, drawn?: CommitPaneDraftState): Promise<void> =>
  {
    if (inFlight.current) return
    inFlight.current = true
    const pressedVersion = reviewVersion.current?.version
    setBusy(true)
    setPressing(action)
    setPressedStep(current)
    setNote({ kind: "none" })
    try
    {
      if (action.requiresCommit && outdated)
      {
        setNote({ kind: "refused", sentence: "This review is outdated" })
        return
      }
      const state = action.requiresCommit ? drawn ?? draft.current : null
      const flushed = state === null ? null : await state.flush()
      const reviewed = state?.review ? await state.review() : null
      if (reviewed !== null && "lost" in reviewed)
      {
        setNote({ kind: "refused", sentence: CommitPaneChannel.notSentOf(reviewed.lost) })
        return
      }
      const proof = reviewed
      const revision = props.sessions.current().snapshot?.revision
      if (state !== null && (flushed === null || state.review !== undefined && (!proof || revision === undefined)))
      {
        setNote({ kind: "refused", sentence: "The shared review changed. Read the source selection and message again." })
        return
      }
      const sent = (flushed?.repositories ?? repositoryDrafts ?? repositoryReviews).map((repository) => ({ ...repository, acknowledged: [] }))
      const answer = await props.ports.press(action, agreement, state === null ? undefined : {
        ...(multipleRepositories ? { repositories: sent } : {}),
        selection: [...state.checked], message: proof?.message ?? state.message, messageSource: state.messageSource ?? "unknown",
        ...pressedVersion === undefined ? {} : { reviewVersion: pressedVersion },
        acknowledgedFindings: [],
        ...(proof ? { reviewed: { proof, workflowId: section.workflowId, revision: revision! } } : {}),
      })
      if (action.requiresCommit)
      {
        const kind = answer.kind
        switch (kind)
        {
          // Their notes and the agreement press live in the history footer.
          case "done": case "agreement": case "working": props.onCloseReview(); break
          case "refused": break
          default: throw new Error(`Unknown press answer: ${JSON.stringify(kind satisfies never)}`)
        }
      }
      if (action.id === "later" && action.deferred !== undefined && answer.kind === "done" && current !== null) setDeferred({ key: current, line: action.deferred })
      setNote(WorkflowFooterNotes.of(action, answer))
    }
    catch (error) { setNote({ kind: "refused", sentence: String(error) }) }
    finally { inFlight.current = false; setBusy(false); setPressing(null) }
  }
  const reviewBody = props.review?.body
  const partial = (state?: CommitPaneDraftState): boolean => reviewBody?.kind === "commit" && reviewBody.partial !== undefined
    && state !== undefined && state.checked.length > 0 && state.checked.length < state.selectable
  /** Why a press cannot run now; the button's `disabled` and Ctrl+Enter read the same answer. */
  const blocked = (action: SessionWorkflowAction, state?: CommitPaneDraftState): boolean => busy || action.requiresCommit === true
    && (outdated || state?.ready !== true || missingSelection(state).length > 0 || repositoryWaits(state).length > 0
      || !multipleRepositories && state.checked.length > 0 && state.messageFindings?.some((finding) => finding.id === "empty") === true
      || !multipleRepositories && (state.checked.length > 0 ? !state.message.trim() : state.hasChanges))
  const reviewSubmit = props.reviewOpen
    ? section.actions.find((action) => action.requiresCommit && action.primary) ?? section.actions.find((action) => action.requiresCommit)
    : undefined
  const reviewSubmitLabel = reviewSubmit === undefined ? null
    : reviewSubmit.requiresCommit === true && partial(draftState ?? undefined) && reviewBody?.kind === "commit" && reviewBody.partial !== undefined
      ? reviewBody.partial.label : reviewSubmit.label
  const reviewSubmitBlocked = reviewSubmit === undefined ? true : blocked(reviewSubmit, draftState ?? undefined)
  const onPrimaryActionRef = useRef(props.onPrimaryAction)
  onPrimaryActionRef.current = props.onPrimaryAction
  const submitReviewRef = useRef<() => void>(() => {})
  submitReviewRef.current = () =>
  {
    const state = draft.current
    if (reviewSubmit === undefined || state === null || blocked(reviewSubmit, state)) return
    void press(reviewSubmit, agreementOf(reviewSubmit), state)
  }
  useEffect(() =>
  {
    if (!props.reviewOpen) return
    if (reviewSubmit === undefined || reviewSubmitLabel === null)
    {
      onPrimaryActionRef.current?.(null)
      return
    }
    onPrimaryActionRef.current?.({
      key: `workflow-review:${section.workflowId}:${reviewSubmit.id}`,
      label: reviewSubmitLabel,
      title: reviewSubmit.note ?? section.summary ?? null,
      disabled: reviewSubmitBlocked,
      run: () => { submitReviewRef.current() },
    })
  }, [props.reviewOpen, section.workflowId, section.summary, reviewSubmit?.id, reviewSubmit?.note, reviewSubmitLabel, reviewSubmitBlocked])
  /** What a press agrees to by itself: the publication carries its Finish ending with its approval. */
  const agreementOf = (action: SessionWorkflowAction): FinalizeAgreement =>
    action.ending !== undefined ? { ending: action.ending }
      : action.keepWorktree === true ? { keepWorktree: true } : {}
  const buttons = (actions: SessionWorkflowAction[], state?: CommitPaneDraftState, compactNotes = false): React.JSX.Element => <>
    {actions.map((action) => <button key={`${action.id}:${action.label}`} type="button"
      className={`workflow__action${action.primary ? " workflow__action--primary" : ""}${action.confirm ? " session-actions__danger" : ""}`}
      title={action.note}
      disabled={blocked(action, state)}
      onClick={() => action.confirm === undefined ? void press(action, agreementOf(action), state) : setConfirm(action)}>
      {action.requiresCommit === true && action.keepWorktree !== true && action.ending !== "keep" && action.ending !== "continue" && partial(state) && reviewBody?.kind === "commit" && reviewBody.partial !== undefined
        ? reviewBody.partial.label : action.label}</button>)}
    {!compactNotes && actions.some((action) => !action.primary && action.note !== undefined) && <ul className="workflow__action-notes">
      {actions.filter((action) => !action.primary && action.note !== undefined).map((action) => <li key={`${action.id}:${action.label}`}>{action.label}: {action.note}</li>)}
    </ul>}
    {confirm !== null && actions.some((action) => action.id === confirm.id) && <div className="session-actions__confirm" role="alert">
      <p>{confirm.confirm}</p>
      <button type="button" className="workflow__action session-actions__danger" disabled={busy}
        onClick={() => { setConfirm(null); void press(confirm, agreementOf(confirm), state) }}>Confirm {confirm.label}</button>
      <button type="button" className="workflow__action" onClick={() => setConfirm(null)}>Cancel</button>
    </div>}
    {pressing !== null && actions.some((action) => action.id === pressing.id)
      && <p role="status" className="workflow__summary">{pressing.label}: sent, Jamat works on it</p>}
  </>
  const reviewButton = (open: () => void): React.JSX.Element =>
    <button type="button" className="workflow__action workflow__action--primary" disabled={busy} onClick={open}>Review changes</button>
  const repositoryOpen = (repository: (typeof repositories)[number]): boolean => openRepositories[repositoryKey(repository)] ?? true
  const repositoryMessageItems: CommitRepositoryMessageItem[] | undefined = multipleRepositories && reviewBody?.kind === "commit"
    ? repositories.map((repository) =>
    {
      const key = repositoryKey(repository)
      const displayPath = mountOf(reviewBody.scopeRoot, repository.root)
      const findings = "findings" in repository ? repository.findings ?? [] : []
      return {
        root: repository.root,
        displayPath,
        repositoryName: repository.repositoryName,
        source: repository.source,
        expectedPrefix: repository.expectedPrefix,
        value: repositoryMessages[key] ?? (repository.message || `${repository.expectedPrefix} `),
        findings: repositoryEmpty(repository) ? findings : findings.filter((finding) => finding.id !== "empty"),
        disabled: busy,
        actions: <CommitActionsList port={props.ports.reviews?.commitActions} sessionId={props.session!.sessionId} scopeRoot={repository.root}
          showProposal disabled={busy} />,
        open: repositoryOpen(repository),
        onToggle: (next) => setOpenRepositories((held) => ({ ...held, [key]: next })),
        onChange: (message) =>
        {
          setOpenRepositories((held) => held[key] === true ? held : { ...held, [key]: true })
          setRepositoryMessages((messages) => ({ ...messages, [key]: message }))
          void draft.current?.saveRepositoryMessage?.(repository.root, message)
            .catch((error: unknown) => setNote({ kind: "refused", sentence: ErrorText.of(error) }))
        },
      }
    }) : undefined
  return <section className={`session-actions__section${props.reviewOpen ? " session-actions__section--review" : ""}`} aria-label={section.title} hidden={props.hidden}>
    <div ref={historyPane} tabIndex={-1} hidden={props.reviewOpen}>
    <button className="session-actions__heading" type="button" aria-expanded={expanded} onClick={() => props.onExpand(!expanded)}>{section.title}
      {section.open && section.badge !== "" && <span className="session-actions__state">{section.badge}</span>}
      {section.startedAt !== undefined && <time className="session-actions__time" dateTime={new Date(section.startedAt).toISOString()}>
        {new Date(section.startedAt).toLocaleString()}</time>}</button>
    {expanded && <>
      <p className="workflow__summary">{section.summary}</p>
      {section.validation && <WorktreeValidation value={section.validation} ports={props.ports} />}
      {section.rounds.map((round, index) => <section key={index} aria-label={round.title}>
        {section.rounds.length > 1 && <h3 className="workflow__round-title">{round.title}</h3>}
        <ol className="workflow__steps">{round.steps.map((step) =>
        {
          // If the review is dismissed with Escape while the press is still running, the record leaves
          // the person's wait only after Finish has checked the approved files again; until then draw it running.
          const publishing = step.key === current && step.key === pressedStep && pressing?.requiresCommit === true
          const openReview = step === props.review ? () => { reviewVersion.current = { key: step.key, version: props.session?.worktreeView?.version }; props.onReview() } : undefined
          return <li key={step.key}>
          <ActionsStep step={publishing ? { ...step, state: "running" } : step} sectionKind={section.kind} sessionId={props.session!.sessionId} now={now} visible={visible} ports={props.ports}
            expanded={props.expandedSteps[step.key]} onExpand={(value) => props.onExpandStep(step.key, value)}
            onReview={openReview} busy={busy}
            live={publishing ? `${pressing.label}: sent, Jamat works on it` : WorkflowLive.textOf(step, WorkflowLive.stepTextOf(props.session?.step), lines)}
            progress={WorkflowLive.fractionOf(step, props.session?.step)} />
          {step.key === current && publishing && openReview !== undefined && <div className="workflow__step-actions">{reviewButton(openReview)}</div>}
          {step.key === current && !publishing && <div className="workflow__step-actions" role="group" aria-label={`${step.title} actions`}>
            {openReview !== undefined && reviewButton(openReview)}
            {deferred?.key === step.key ? <>
              <p role="status" className="workflow__summary">{deferred.line}</p>
              <button type="button" className="session-actions__toggle" onClick={() => setDeferred(null)}>
                Show {section.actions.filter((action) => action.place === "step" && !action.requiresCommit && action.id !== "later").map((action) => action.label).join(", ")}
              </button>
            </> : buttons(section.actions.filter((action) => action.place === "step" && !action.requiresCommit))}</div>}
        </li>
        })}</ol>
      </section>)}
      <footer className="workflow__footer">{buttons(section.actions.filter((action) => action.place !== "step" || current === null))}
        <WorkflowFooterNoteView note={note} busy={busy} onAgree={(action, agreement) => void press(action, agreement)} />
      </footer>
    </>}
    </div>
    {reviewBody?.kind === "commit" && props.ports.reviews !== undefined && <section ref={reviewPane} tabIndex={-1} className="session-actions__review" aria-label="Review changes" hidden={!props.reviewOpen}
      onKeyDown={(event) =>
      {
        if (event.key !== "Enter" || !(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey || event.repeat
          || event.nativeEvent.isComposing || confirm !== null || (event.target instanceof Element && event.target.closest("[role=\"menu\"]"))) return
        const submit = section.actions.find((action) => action.requiresCommit)
        const state = draft.current
        if (submit === undefined || state === null || blocked(submit, state)) return
        event.preventDefault()
        event.stopPropagation()
        if (submit.confirm === undefined) void press(submit, {}, state)
        else setConfirm(submit)
      }}>
      <header className="session-actions__review-header">
        <div className="session-actions__review-heading">
          <h2 className="workflow__title">Review changes</h2>
          <span className="workflow__summary">{section.title}</span>
          {section.badge !== "" && <span className="workflow__summary session-actions__review-badge" role="status">{section.badge}</span>}
        </div>
        <button type="button" className="workflow__action" disabled={busy} onClick={props.onCloseReview}>Back to Session actions</button>
      </header>
      {section.validation && <div className="session-actions__review-tools">
        <div className="workflow__actions">{buttons(section.actions.filter((action) => action.place === "step" && !action.requiresCommit), undefined, true)}</div>
        <WorktreeValidation value={section.validation} ports={props.ports} />
      </div>}
      {reviewBody.marked !== undefined && reviewBody.marked.length > 0 && <p className="workflow__refusal" role="status">
        Changed during update. Review again: {reviewBody.marked.join(", ")}
      </p>}
      {outdated && <div><p role="status">This review is outdated. Reload the files before approving.</p>
        <button type="button" className="workflow__action" disabled={busy} onClick={() =>
        {
          draft.current = null
          reviewVersion.current = { key: props.review!.key, version: props.session?.worktreeView?.version }
          setRepositoryDrafts(undefined)
          setReviewReload((value) => value + 1)
        }}>Reload current review</button></div>}
      {note.kind === "refused" && <p role="alert">{note.sentence}</p>}
      <CommitPane ports={props.ports.reviews} key={`${props.review!.key}:${reviewReload}`} reviewOnly sessionId={props.session!.sessionId}
        repositoryMessages={repositoryMessageItems}
        fixedSelection={section.validation?.requiredSelection !== undefined && section.validation.requiredSelection.length > 0 ? section.validation.requiredSelection : undefined}
        item={{ kind: "commit", key: `actions:${reviewBody.scopeRoot}`, title: props.review!.title, vcs: reviewBody.vcs, scopeRoot: reviewBody.scopeRoot }}
        onDraftState={(state) =>
        {
          draft.current = state
          setDraftState(state)
          setRepositoryDrafts(state.repositories)
          setRepositoryMessages((messages) =>
          {
            const pending = Object.entries(messages).filter(([key, message]) => state.repositories?.some((repository) => repositoryKey(repository) === key && repository.message !== message))
            return pending.length === Object.keys(messages).length ? messages : Object.fromEntries(pending)
          })
        }} unsentText={unsavedRepositories} onReloadEdits={() => setNote({ kind: "none" })} onClose={props.onCloseReview}
          footer={(state) => <div className="commit-actions">{missingSelection(state).length > 0 && <div role="status" className="session-actions__missing">
            <p>Include the whole verified change set. Missing:</p>
            <ul aria-label="Missing from the selection">{missingSelection(state).map((path) => <li key={path} title={path}>{mountOf(reviewBody.scopeRoot, path) || "."}</li>)}</ul>
          </div>}{repositoryWaits(state).map((wait) => <p key={wait} role="status" className="session-actions__missing">{wait}</p>)}
          {reviewBody.messageRequest !== undefined && messageEmpty(state) && <p role="status" className="workflow__summary">
            {reviewBody.messageRequest.text} <time dateTime={new Date(reviewBody.messageRequest.at).toISOString()}>
            {new Date(reviewBody.messageRequest.at).toLocaleTimeString()}</time></p>}
          {partial(state) && <p role="status" className="workflow__summary">
            {state.checked.length} of {state.selectable} files checked. {reviewBody.partial!.note}</p>}
          {buttons(section.actions.filter((action) => action.requiresCommit), state)}</div>}
        onOpenChanged={props.onOpenChanged ?? (() => "The file viewer is unavailable")}
        onOpenSeparately={(root) => props.onOpenSeparately?.(reviewBody.vcs, root)} />
    </section>}
  </section>
}

function ActionsStep(props: { step: SessionWorkflowStep; sectionKind: SessionWorkflowInfo["kind"]; sessionId: string; now: number; visible: boolean; live: string | null; progress: number | null; ports: WorkflowPorts
  onReview?: () => void; busy: boolean; expanded?: boolean; onExpand: (value: boolean) => void }): React.JSX.Element
  {
  const { step } = props
  const detailsToggle = useRef<HTMLButtonElement>(null)
  const conflictBody = step.body?.kind === "conflicts" && step.body.readOnly !== true
    && step.body.conflicts !== undefined && step.body.summary !== undefined ? step.body : null
  const openConflicts = conflictBody === null ? 0
    : conflictBody.conflicts!.entries.filter((entry) => entry.state !== "settled" && entry.state !== "rule").length + conflictBody.conflicts!.more
  const fixedConflicts = conflictBody === null ? 0
    : conflictBody.conflicts!.entries.filter((entry) => entry.state === "settled" || entry.state === "rule").length
  const inlineConflicts = openConflicts > 0
  const initiallyExpanded = useRef(step.state === "waits" && !inlineConflicts)
  const wasWaiting = useRef(step.state === "waits")
  const expand = useRef(props.onExpand)
  expand.current = props.onExpand
  useEffect(() =>
  {
    if (step.state === "waits" && !wasWaiting.current && !inlineConflicts) expand.current(true)
    wasWaiting.current = step.state === "waits"
  }, [step.state, inlineConflicts])
  const expanded = props.expanded ?? initiallyExpanded.current
  const conflictsPorts = props.ports.conflicts
  const hasDetailsToggle = step.body !== undefined && step.body.kind !== "commit" && (!inlineConflicts || fixedConflicts > 0)
  return <>
    <WorkflowStepRow step={step} now={props.now} live={props.live} progress={props.progress}
      opens={step.body?.kind === "commit" ? props.onReview !== undefined && !props.busy : hasDetailsToggle || step.target.kind === "agent"}
      onOpen={() =>
      {
        if (step.body?.kind === "commit") { if (!props.busy) props.onReview?.() }
        else if (step.body === undefined) props.ports.openStep(step.target, step.title)
        else if (hasDetailsToggle) props.onExpand(!expanded)
      }} />
    {step.body?.kind === "commit" && <StepBody ports={props.ports} body={step.body} sessionId={props.sessionId} title={step.title} visible={props.visible}
      conflicts={conflictsPorts} />}
    {inlineConflicts && conflictBody !== null && <div className="session-actions__conflicts">
      <StepBody ports={props.ports} body={conflictBody} sessionId={props.sessionId} title={step.title} visible={props.visible}
        conflicts={conflictsPorts} conflictFilter="open" />
    </div>}
    {hasDetailsToggle && <button ref={detailsToggle} type="button" className="session-actions__toggle" aria-expanded={expanded}
      onClick={() => props.onExpand(!expanded)}>
      {inlineConflicts
        ? `${expanded ? "Hide" : "Show"} ${fixedConflicts} fixed: ${step.title}`
        : `${expanded ? "Hide details" : "Show details"}: ${step.title}`}
    </button>}
    {expanded && hasDetailsToggle && step.body !== undefined && step.body.kind !== "commit" && <div className="session-actions__body">
      <StepBody ports={props.ports} body={step.body} sessionId={props.sessionId} title={step.title} visible={props.visible}
        conflicts={conflictsPorts} conflictFilter={inlineConflicts ? "fixed" : "all"}
        onClose={() => { props.onExpand(false); detailsToggle.current?.focus({ preventScroll: true }) }} />
    </div>}
  </>
}

