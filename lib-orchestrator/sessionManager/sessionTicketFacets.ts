import type { SessionTicketFacet, SessionTicketStage } from './sessionManagerApi.types'

/**
 * The one guard over a session's ticket facet: the wire schema, the create check, the records load
 * and the peer snapshot prove a facet against it. Web-safe (type imports only). A write of a malformed
 * facet is refused; a read of one is absent, so a newer computer's facet never costs a record.
 */
export class SessionTicketFacets {
  static readonly stagesConst = ['plan', 'plan-coop', 'implement'] as const satisfies readonly SessionTicketStage[]
  static readonly ticketsMaxConst = 40
  static readonly textMaxConst = 512
  static readonly pathMaxConst = 4_096

  static problemOf(value: unknown): string | null {
    const facet = SessionTicketFacets.record(value)
    if (facet === null) return 'the ticket facet must be an object'
    if (Object.keys(facet).some((key) => !['tickets', 'stage', 'group', 'plan'].includes(key)))
      return 'the ticket facet holds only tickets, stage, group and plan'
    if (!Array.isArray(facet.tickets) || facet.tickets.length === 0 || facet.tickets.length > SessionTicketFacets.ticketsMaxConst)
      return `the ticket facet names 1 to ${SessionTicketFacets.ticketsMaxConst} tickets`
    for (const entry of facet.tickets) {
      const ticket = SessionTicketFacets.record(entry)
      if (ticket === null || Object.keys(ticket).length !== 3
        || !['tracker', 'project', 'ticket'].every((key) => SessionTicketFacets.text(ticket[key], SessionTicketFacets.textMaxConst)))
        return 'each ticket of the facet is a tracker, a project and a ticket'
    }
    if (!(SessionTicketFacets.stagesConst as readonly unknown[]).includes(facet.stage))
      return `the ticket stage is one of ${SessionTicketFacets.stagesConst.join(', ')}`
    if (!SessionTicketFacets.text(facet.group, SessionTicketFacets.textMaxConst)) return 'the ticket facet names its group'
    if (facet.plan !== null) {
      const plan = SessionTicketFacets.record(facet.plan)
      if (plan === null || Object.keys(plan).length !== 2 || !SessionTicketFacets.text(plan.path, SessionTicketFacets.pathMaxConst)
        || typeof plan.ticket !== 'string' || plan.ticket.length > SessionTicketFacets.textMaxConst)
        return 'the ticket facet plan is null or a path and a ticket'
    }
    return null
  }

  static isFacet(value: unknown): value is SessionTicketFacet { return SessionTicketFacets.problemOf(value) === null }

  /** A copy of a valid facet, or absent. */
  static readOf(value: unknown): SessionTicketFacet | undefined {
    return SessionTicketFacets.isFacet(value) ? structuredClone(value) : undefined
  }

  private static record(value: unknown): Record<string, unknown> | null {
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
  }

  private static text(value: unknown, maximum: number): boolean {
    return typeof value === 'string' && value.length > 0 && value.length <= maximum
  }
}
