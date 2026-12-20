import { ErrorText } from '../../shared/errorText'
import type { CommitAction, CommitActionHandler } from '../../versioning/commitActions'
import type { TicketsSettings } from './ticketsSettings'
import type { TicketRef } from './trackers/ticketTracker.types'
import type { TrackerRegistry } from './trackers/trackerRegistry'

interface ClosePayload { tickets: TicketRef[]; comment: string; attempt?: string; items?: string[] }

export interface TicketCloseActionDeps {
  /** The ids applied so far on `attemptId`, for a conditional plan-session close. */
  appliedOf?(attemptId: string): readonly string[] | null
  /** Invoked with every ticket ref that closed before return (including partial progress before a failure). */
  onClosed?(refs: readonly TicketRef[], revisions: readonly string[]): void
}

/**
 * The commit action `ticket.close`: after the commit it closes the listed tickets in order, each with
 * the worker's comment and the committed revisions. When `attempt` and `items` are present, it closes
 * only if every required item is applied on that attempt; otherwise it ends `skipped` naming the
 * missing items so a later Retry after Apply items can close it.
 */
export class TicketCloseAction implements CommitActionHandler {
  static readonly kindConst = 'ticket.close'
  private static readonly ticketsMaxConst = 40
  private static readonly commentMaxConst = 8_000
  readonly kind: string
  private readonly trackers: Pick<TrackerRegistry, 'kind' | 'open'>
  private readonly settings: { read(): TicketsSettings }
  private readonly appliedOf: ((attemptId: string) => readonly string[] | null) | undefined
  private readonly onClosed: ((refs: readonly TicketRef[], revisions: readonly string[]) => void) | undefined

  constructor(trackers: Pick<TrackerRegistry, 'kind' | 'open'>, settings: { read(): TicketsSettings }, deps?: TicketCloseActionDeps) {
    this.kind = TicketCloseAction.kindConst
    this.trackers = trackers
    this.settings = settings
    this.appliedOf = deps?.appliedOf
    this.onClosed = deps?.onClosed
  }

  /** Seeds a conditional close for one ticket of a plan session: runs after Apply items. */
  static whenApplied(attemptId: string, ticket: TicketRef, items: readonly string[], title: string): CommitAction {
    const ref = `${ticket.project}#${ticket.ticket}`
    return {
      id: `ticket-close:${ref}`,
      kind: TicketCloseAction.kindConst,
      title: `Close ${ref}`,
      payload: { tickets: [{ ...ticket }], comment: `Closed by ${title}.`, attempt: attemptId, items: [...items] },
    }
  }

  validate(payload: unknown): string | null {
    const parsed = TicketCloseAction.parse(payload)
    if (typeof parsed === 'string') return parsed
    const known = this.settings.read().trackers
    const unknown = parsed.tickets.find((ref) => !known.some((tracker) => tracker.id === ref.tracker))
    return unknown ? `unknown tracker ${unknown.tracker}` : null
  }

  async run(payload: Record<string, unknown>, committed: { root: string; revisions: readonly string[] }, signal: AbortSignal)
    : Promise<{ ok: true; detail?: string; skipped?: true } | { ok: false; detail: string }> {
    const parsed = TicketCloseAction.parse(payload)
    if (typeof parsed === 'string') return { ok: false, detail: parsed }
    if (parsed.attempt !== undefined && parsed.items !== undefined) {
      const applied = this.appliedOf?.(parsed.attempt) ?? []
      const missing = parsed.items.filter((id) => !applied.includes(id))
      if (missing.length > 0)
        return { ok: true, skipped: true, detail: `left open: ${missing.join(', ')} not applied` }
    }
    const settings = this.settings.read()
    const opened = []
    for (const ref of parsed.tickets) {
      const instance = settings.trackers.find((tracker) => tracker.id === ref.tracker)
      if (!instance) return { ok: false, detail: `unknown tracker ${ref.tracker}` }
      if (!instance.writeTriage) return { ok: false, detail: `writing is off for ${instance.label}` }
      if (this.trackers.kind(instance.kind)?.capabilities.write.close !== true) return { ok: false, detail: `${instance.label} cannot close tickets` }
      const tracker = this.trackers.open(instance)
      if (!tracker) return { ok: false, detail: `tracker ${ref.tracker} has the unknown kind ${instance.kind}` }
      opened.push({ ref, tracker })
    }
    const comment = committed.revisions.length === 0 ? parsed.comment
      : `${parsed.comment}\n\nClosed against ${committed.revisions.map((revision) => `r${revision}`).join(', ')}.`
    const closedRefs: TicketRef[] = []
    for (const { ref, tracker } of opened) {
      const result = await tracker.close(ref, comment, signal)
        .catch((error: unknown) => ({ ok: false as const, error: { detail: ErrorText.of(error) } }))
      if (!result.ok) {
        if (closedRefs.length > 0) this.onClosed?.(closedRefs, committed.revisions)
        return { ok: false, detail: `${ref.project}#${ref.ticket}: ${result.error.detail}` }
      }
      closedRefs.push(ref)
    }
    if (closedRefs.length > 0) this.onClosed?.(closedRefs, committed.revisions)
    return { ok: true }
  }

  private static parse(payload: unknown): ClosePayload | string {
    if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return 'the payload must be an object'
    const { tickets, comment, attempt, items } = payload as Record<string, unknown>
    if (!Array.isArray(tickets) || tickets.length === 0 || tickets.length > TicketCloseAction.ticketsMaxConst)
      return `name 1 to ${TicketCloseAction.ticketsMaxConst} tickets`
    const refs: TicketRef[] = []
    for (const entry of tickets) {
      if (typeof entry !== 'object' || entry === null) return 'each ticket needs tracker, project and ticket'
      const { tracker, project, ticket } = entry as Record<string, unknown>
      if (typeof tracker !== 'string' || !tracker || typeof project !== 'string' || !project || typeof ticket !== 'string' || !ticket)
        return 'each ticket needs tracker, project and ticket'
      refs.push({ tracker, project, ticket })
    }
    if (typeof comment !== 'string' || !comment.trim()) return 'the closing comment is empty'
    if (comment.length > TicketCloseAction.commentMaxConst) return `the closing comment is limited to ${TicketCloseAction.commentMaxConst} characters`
    if (attempt !== undefined || items !== undefined) {
      if (typeof attempt !== 'string' || !attempt
        || !Array.isArray(items) || items.length === 0 || !items.every((id) => typeof id === 'string' && id.length > 0))
        return 'attempt and items must both be non-empty when closing conditionally'
      return { tickets: refs, comment, attempt, items: items as string[] }
    }
    return { tickets: refs, comment }
  }
}
