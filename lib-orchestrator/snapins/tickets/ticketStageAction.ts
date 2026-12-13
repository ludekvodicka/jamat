import { ErrorText } from '../../shared/errorText'
import type { CommitActionHandler } from '../../versioning/commitActions'
import type { TicketsSettings } from './ticketsSettings'
import type { TicketRef, TicketStage } from './trackers/ticketTracker.types'
import type { TrackerRegistry } from './trackers/trackerRegistry'

interface StagePayload { tickets: TicketRef[]; stage: TicketStage }

/**
 * The commit action `ticket.stage`: after the commit of a plan-stage session it moves the listed
 * tickets to the next stage, in order. It stops at the first failure and names that ticket; a
 * tracker with writing off, or one that cannot write stages, is refused before any call.
 */
export class TicketStageAction implements CommitActionHandler {
  static readonly kindConst = 'ticket.stage'
  private static readonly ticketsMaxConst = 40
  private static readonly stagesConst: readonly TicketStage[] = ['plan', 'plan-coop', 'implement']
  readonly kind: string
  private readonly trackers: Pick<TrackerRegistry, 'kind' | 'open'>
  private readonly settings: { read(): TicketsSettings }

  constructor(trackers: Pick<TrackerRegistry, 'kind' | 'open'>, settings: { read(): TicketsSettings }) {
    this.kind = TicketStageAction.kindConst
    this.trackers = trackers
    this.settings = settings
  }

  validate(payload: unknown): string | null {
    const parsed = TicketStageAction.parse(payload)
    if (typeof parsed === 'string') return parsed
    const known = this.settings.read().trackers
    const unknown = parsed.tickets.find((ref) => !known.some((tracker) => tracker.id === ref.tracker))
    return unknown ? `unknown tracker ${unknown.tracker}` : null
  }

  /** A stage move needs no proven revision: the person's Run of an unproven commit moves the tickets too. */
  async run(payload: Record<string, unknown>, _committed: { root: string; revisions: readonly string[] }, signal: AbortSignal)
    : Promise<{ ok: true } | { ok: false; detail: string }> {
    const parsed = TicketStageAction.parse(payload)
    if (typeof parsed === 'string') return { ok: false, detail: parsed }
    const settings = this.settings.read()
    const opened = []
    for (const ref of parsed.tickets) {
      const instance = settings.trackers.find((tracker) => tracker.id === ref.tracker)
      if (!instance) return { ok: false, detail: `unknown tracker ${ref.tracker}` }
      if (!instance.writeTriage) return { ok: false, detail: `writing is off for ${instance.label}` }
      if (this.trackers.kind(instance.kind)?.capabilities.write.stage !== true) return { ok: false, detail: `${instance.label} cannot write ticket stages` }
      const tracker = this.trackers.open(instance)
      if (!tracker) return { ok: false, detail: `tracker ${ref.tracker} has the unknown kind ${instance.kind}` }
      opened.push({ ref, tracker })
    }
    for (const { ref, tracker } of opened) {
      const result = await tracker.setStage(ref, parsed.stage, signal)
        .catch((error: unknown) => ({ ok: false as const, error: { detail: ErrorText.of(error) } }))
      if (!result.ok) return { ok: false, detail: `${ref.project}#${ref.ticket}: ${result.error.detail}` }
    }
    return { ok: true }
  }

  private static parse(payload: unknown): StagePayload | string {
    if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return 'the payload must be an object'
    const { tickets, stage } = payload as Record<string, unknown>
    if (!Array.isArray(tickets) || tickets.length === 0 || tickets.length > TicketStageAction.ticketsMaxConst)
      return `name 1 to ${TicketStageAction.ticketsMaxConst} tickets`
    const refs: TicketRef[] = []
    for (const entry of tickets) {
      if (typeof entry !== 'object' || entry === null) return 'each ticket needs tracker, project and ticket'
      const { tracker, project, ticket } = entry as Record<string, unknown>
      if (typeof tracker !== 'string' || !tracker || typeof project !== 'string' || !project || typeof ticket !== 'string' || !ticket)
        return 'each ticket needs tracker, project and ticket'
      refs.push({ tracker, project, ticket })
    }
    const known = TicketStageAction.stagesConst.find((entry) => entry === stage)
    if (known === undefined) return 'the stage must be plan, plan-coop or implement'
    return { tickets: refs, stage: known }
  }
}
