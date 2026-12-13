import type { SessionTimedFacet } from './sessionManagerApi.types'

/**
 * The one guard over a session's timedSession facet: the wire schema, the create check, the records
 * load and the peer snapshot prove a facet against it, as they do the ticket and source facets.
 * Web-safe (type imports only).
 */
export class SessionTimedFacets {
  static readonly idMaxConst = 128
  static readonly nameMaxConst = 160

  static problemOf(value: unknown): string | null {
    const facet = SessionTimedFacets.record(value)
    if (facet === null) return 'the timedSession facet must be an object'
    if (Object.keys(facet).length !== 3 || !['scheduleId', 'runId', 'scheduleName'].every((key) => key in facet))
      return 'the timedSession facet holds exactly scheduleId, runId and scheduleName'
    if (!SessionTimedFacets.text(facet.scheduleId, SessionTimedFacets.idMaxConst))
      return 'the timedSession facet names its scheduleId'
    if (!SessionTimedFacets.text(facet.runId, SessionTimedFacets.idMaxConst))
      return 'the timedSession facet names its runId'
    if (!SessionTimedFacets.text(facet.scheduleName, SessionTimedFacets.nameMaxConst))
      return 'the timedSession facet names its scheduleName'
    return null
  }

  static isFacet(value: unknown): value is SessionTimedFacet {
    return SessionTimedFacets.problemOf(value) === null
  }

  static readOf(value: unknown): SessionTimedFacet | undefined {
    return SessionTimedFacets.isFacet(value) ? structuredClone(value) : undefined
  }

  private static record(value: unknown): Record<string, unknown> | null {
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
  }

  private static text(value: unknown, maximum: number): boolean {
    return typeof value === 'string' && value.length > 0 && value.length <= maximum
  }
}
