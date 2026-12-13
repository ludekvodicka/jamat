import type { SessionSourceFacet, SessionSourceKind } from './sessionManagerApi.types'

/**
 * The one guard over a session's source facet: the wire schema, the create check, the records load and the
 * peer snapshot prove a facet against it, as they do the ticket facet. Web-safe (type imports only). A write
 * of a malformed facet is refused; a read of one is absent, so a newer computer's facet never costs a record.
 */
export class SessionSourceFacets {
  static readonly kindsConst = ['plan', 'task'] as const satisfies readonly SessionSourceKind[]
  static readonly pathMaxConst = 4_096
  static readonly labelMaxConst = 32
  static readonly callerMaxConst = 128

  static problemOf(value: unknown): string | null {
    const facet = SessionSourceFacets.record(value)
    if (facet === null) return 'the source facet must be an object'
    if (Object.keys(facet).length !== 4 || !['kind', 'path', 'label', 'caller'].every((key) => key in facet))
      return 'the source facet holds exactly kind, path, label and caller'
    if (!(SessionSourceFacets.kindsConst as readonly unknown[]).includes(facet.kind))
      return `the source kind is one of ${SessionSourceFacets.kindsConst.join(', ')}`
    if (!SessionSourceFacets.text(facet.path, SessionSourceFacets.pathMaxConst)) return 'the source facet names its file path'
    if (facet.label !== null && !SessionSourceFacets.text(facet.label, SessionSourceFacets.labelMaxConst))
      return `the source label is null or 1 to ${SessionSourceFacets.labelMaxConst} characters`
    if (facet.caller !== null && !SessionSourceFacets.text(facet.caller, SessionSourceFacets.callerMaxConst))
      return 'the source caller is null or a session id'
    return null
  }

  static isFacet(value: unknown): value is SessionSourceFacet { return SessionSourceFacets.problemOf(value) === null }

  /** A copy of a valid facet, or absent. */
  static readOf(value: unknown): SessionSourceFacet | undefined {
    return SessionSourceFacets.isFacet(value) ? structuredClone(value) : undefined
  }

  private static record(value: unknown): Record<string, unknown> | null {
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
  }

  private static text(value: unknown, maximum: number): boolean {
    return typeof value === 'string' && value.length > 0 && value.length <= maximum
  }
}
