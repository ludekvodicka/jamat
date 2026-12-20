/** Opaque: only the adapter that issued a ref reads its parts. */
export interface TicketRef { tracker: string; project: string; ticket: string }
/** The work stage of a ticket: what its session is asked to do. */
export type TicketStage = 'plan' | 'plan-coop' | 'implement'
/** Whether `tickets.open` registered a wake for the calling session, and why when it did not. */
export type TicketOpenWake =
  | { registered: true; sessionId: string }
  | { registered: false; reason: string }
/** `tickets.open`: a ticket URL, and work spec fields that apply to the one session this open starts (never written to the ticket). */
export interface TicketOpenRequest {
  url: string
  stage?: TicketStage
  isolation?: 'wt' | 'wc'
  agent?: 'claude' | 'codex' | 'antigravity'
  model?: string
  effort?: string
  parentSessionId?: string
  /** Calling local agent session to wake on phase/end; `false` disables the default wake explicitly. */
  wake?: false | { sessionId: string }
}
/** The ticket session an open started, or the live one it found (`reused`). `title` is the session title, `NNN-i<N> - Title`. */
export interface TicketOpened {
  sessionId: string
  title: string
  reused: boolean
  stage: TicketStage
  worktree: string | null
  ticket: string
  url: string
  wake?: TicketOpenWake
}
/** Item keys and ticket metadata resolved for one ticket URL (`tickets.attempts`, `tickets.open` wake). */
export type TicketUrlResolutionResult =
  | { ok: true; value: { itemKeys: string[]; primaryKey: string; ticket: string | null; url: string } }
  | { ok: false; code: 'unknown-url' | 'unavailable'; detail: string }
/**
 * Per plan, the ticket groups the Tickets source knows (D16): `closed` of `total` completed. `key` is
 * `SessionTreeHierarchy.planKeyOf` of the group's first open ticket and its work spec plan path.
 */
export interface TicketPlanProgress { plans: { key: string; closed: number; total: number }[] }
/** The web address of one ticket, for the session toolbar's ticket button. */
export type TicketUrlResult =
  | { ok: true; value: { url: string } }
  | { ok: false; code: 'unavailable' | 'not-found'; detail: string }
/** Where a Tickets project tab should open when filtered to one plan, or the overview when unbound. */
export interface TicketPlanSnapinTarget { scope?: string; title: string }
export type TicketPlanFocusResult =
  | { ok: true; value: TicketPlanSnapinTarget }
  | { ok: false; code: 'unavailable'; detail: string }
export type ConcernRule = { kind: 'all' } | { kind: 'any'; assignedToMe?: true; createdByMe?: true; mentionsMe?: true; labels?: string[] }
export type ConcernOption = 'all' | 'assignedToMe' | 'createdByMe' | 'mentionsMe' | 'hasLabel'
export interface TrackerCapabilities {
  priority: { values: string[]; high: string[] } | null
  types: { value: string; label: string; summary: boolean }[] | null
  waiting: boolean
  dependencies: 'none' | 'read'
  /** `stage`: the adapter writes the stage label; `close`: it closes a ticket with a comment, the commit action `ticket.close`. */
  write: { stage: boolean; comment: boolean; assign: boolean; close: boolean }
}
export interface TrackerProject { key: string; name: string; url: string; locators: { kind: 'svn' | 'git'; url: string }[] }
/** One open ticket and its attached labels, read for stage-label migration. */
export interface LabelUsage { ref: TicketRef; displayRef: string; labels: string[] }
/** One ticket relabel step: attach `add` first (when non-null), then detach every label in `remove`. */
export interface RelabelStep { ref: TicketRef; displayRef: string; add: TicketStage | null; remove: string[] }
export interface TrackerTicket {
  ref: TicketRef
  displayRef: string
  url: string
  number: number | null
  title: string
  state: 'open' | 'closed'
  priority: string | null
  type: string | null
  labels: string[]
  waiting: string | null
  /** The stage label; an older label family the adapter still reads maps to its stage. */
  stage: TicketStage | null
  blockedBy: TicketRef[]
  assignee: { id: string; label: string } | null
  authorId: string | null
  createdAt: number
  updatedAt: number
  /** Plan path from the ticket's work spec block, when the listing carried the ticket body. */
  planPath?: string
  /** Only with depth 'full'. */
  body?: string
  /** Only with depth 'full': the newest comments, oldest first. */
  comments?: { author: string; at: number; body: string }[]
}
export type TrackerErrorKind = 'unreachable' | 'auth' | 'not-installed' | 'rate-limited' | 'not-found' | 'conflict' | 'other'
export type TrackerError = { kind: TrackerErrorKind; detail: string; retryAt?: number }
export type TrackerResult<T> = { ok: true; value: T } | { ok: false; error: TrackerError }
export interface TrackerListing {
  projects: { project: TrackerProject; totalOpen: number; tickets: TrackerTicket[]; error?: TrackerError }[]
}
export interface TrackerInstance {
  id: string
  kind: string
  label: string
  fields: Record<string, string>
  rule: ConcernRule
  writeTriage: boolean
  /** False whenever `writeTriage` is false. */
  assignOnStart: boolean
}
export interface TrackerKind {
  kind: string
  title: string
  capabilities: TrackerCapabilities
  rules: ConcernOption[]
  fields: { id: string; label: string; kind: 'text' | 'secret'; required: boolean; hint?: string }[]
  defaults: { rule: ConcernRule; writeTriage: boolean; assignOnStart: boolean; fields: Record<string, string> }
  validate(fields: Record<string, string>): string | null
  detect(): Promise<{ label: string; fields: Record<string, string> } | null>
  /** The ticket a URL of this kind names on one of `instances` (each of this kind), or null. */
  refOf(url: string, instances: readonly TrackerInstance[]): Promise<TicketRef | null>
  open(instance: TrackerInstance): TicketTracker
}
export interface TicketTracker {
  whoami(signal: AbortSignal): Promise<TrackerResult<{ id: string; label: string }>>
  list(request: { rule: ConcernRule; projects?: string[]; signal: AbortSignal }): Promise<TrackerResult<TrackerListing>>
  /** Answers the refs in their order; the first ref that cannot be read fails the whole read. */
  read(refs: TicketRef[], depth: 'state' | 'full', signal: AbortSignal): Promise<TrackerResult<TrackerTicket[]>>
  /**
   * Sets the ticket's one stage label, removing every other stage label and the older family it reads
   * as a stage; null removes them all. Returns the written label text.
   */
  setStage(ref: TicketRef, stage: TicketStage | null, signal: AbortSignal): Promise<TrackerResult<{ label: string }>>
  /** Edits an existing comment containing `marker` in place, skips an unchanged body, or posts a new comment. */
  upsertMarkedComment(ref: TicketRef, marker: string, body: string, signal: AbortSignal): Promise<TrackerResult<void>>
  /** Assigns the ticket to `userId`, or clears the assignee when `userId` is null. */
  assign(ref: TicketRef, userId: string | null, signal: AbortSignal): Promise<TrackerResult<void>>
  /**
   * Comments, then closes. A ticket that is already closed answers `alreadyClosed` and gets no
   * comment, so a retried close never posts the comment twice.
   */
  close(ref: TicketRef, comment: string, signal: AbortSignal): Promise<TrackerResult<{ alreadyClosed: boolean }>>
  /** Open tickets of `project` carrying stage or legacy stage-family labels, with their attached label names. */
  labelUsage(project: TrackerProject, signal: AbortSignal): Promise<TrackerResult<LabelUsage[]>>
  /** Applies one relabel step: ensures and attaches `plan.add` first (if set), then detaches every label in `plan.remove`. */
  relabel(ref: TicketRef, plan: RelabelStep, signal: AbortSignal): Promise<TrackerResult<void>>
}
