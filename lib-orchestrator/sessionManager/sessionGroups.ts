import type { SessionGroup, SessionInfo } from './sessionManagerApi.types'

export interface SessionGroupDefinition {
  id: SessionGroup
  title: string
}

/**
 * What a group id may look like, and the two ids nothing may take away.
 *
 * This was the closed list of six names until 2026-09-22, when the sections of the sessions tree
 * became something a person edits. A closed list cannot survive that: the names live in the client's
 * config now, the person adds and removes them, and a validator carrying its own copy of six strings
 * would refuse a section the tree beside it is drawing.
 *
 * So the question this answers changed, and that is the whole point of the file. It used to be "is
 * this one of the groups", which only the client holding the list can answer now. It is "could this
 * be a group at all", which is a property of the id, is the same on every computer, and is what lets
 * the control protocol and the CLI refuse nonsense before a round trip. A well-formed id that the
 * target does not have is refused by the target, by name, which is the only place that knows.
 */
export class SessionGroups {
  static readonly maxGroupsConst = 24

  static isDefinition(value: unknown): value is SessionGroupDefinition {
    if (value === null || typeof value !== 'object') return false
    const definition = value as { id?: unknown; title?: unknown }
    return SessionGroups.isId(definition.id) && SessionGroups.isTitle(definition.title)
  }

  static definitionsProblemOf(value: unknown): string | null {
    if (!Array.isArray(value)) return 'session groups must be an array'
    if (value.length > SessionGroups.maxGroupsConst)
      return `session groups must hold at most ${SessionGroups.maxGroupsConst} groups`
    const ids = new Set<string>()
    for (const definition of value) {
      if (!SessionGroups.isDefinition(definition))
        return `every session group needs an id (${SessionGroups.idRuleConst}) and a title of at most `
          + `${SessionGroups.titleMaxLengthConst} characters`
      if (ids.has(definition.id)) return `session group ${JSON.stringify(definition.id)} is listed twice`
      ids.add(definition.id)
    }
    for (const id of SessionGroups.structuralConst)
      if (!ids.has(id)) return `session groups must keep ${JSON.stringify(id)}`
    return null
  }

  static isList(value: unknown): value is readonly SessionGroupDefinition[] {
    return SessionGroups.definitionsProblemOf(value) === null
  }
  /** No group: a session put back into Sessions on purpose, which outranks what its project says. */
  static readonly noneConst: SessionGroup = 'none'
  /** What the pin-only surfaces write, and the reason this one cannot be removed either. */
  static readonly pinnedConst: SessionGroup = 'pinned'
  /**
   * The two a person may MOVE but not remove or rename. Moving them is the point: where Sessions and
   * Pinned sit is what decides which sections are read above the person's own work and which below.
   */
  static readonly structuralConst: readonly SessionGroup[] = ['none', 'pinned']
  /**
   * The section ticket sessions fill on their own: a session whose record carries a ticket facet is
   * drawn here unless a person put that session somewhere by hand. Not structural: a person hides it
   * by removing it from the list, and adding a section titled Tickets brings it back.
   */
  static readonly ticketsConst: SessionGroup = 'tickets'
  /**
   * Where a timed session is put when its schedule names no group. An ordinary section otherwise: a
   * person moves, renames or removes it, and with it removed those sessions sit under their projects.
   * The id is its title's slug, so adding a section under that title brings it back.
   */
  static readonly scheduledConst: SessionGroup = 'scheduled-sessions'
  static readonly idMaxLengthConst = 64
  static readonly titleMaxLengthConst = 40
  /**
   * Lowercase with single hyphens, because an id is typed on a command line: `--group Waiting`
   * failing on the shift key is not a refusal worth having. The capitals a person wants to read are
   * the title's, which is a separate field for exactly that reason.
   */
  static readonly idPatternConst = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
  /** The sentence a refusal says. Three callers were otherwise about to word it three ways. */
  static readonly idRuleConst =
    'a group id is lowercase letters, digits and single hyphens, at most 64 characters'

  static isId(value: unknown): value is SessionGroup {
    return typeof value === 'string'
      && value.length <= SessionGroups.idMaxLengthConst
      && SessionGroups.idPatternConst.test(value)
  }

  /**
   * The section a session falls into by itself, which outranks what its project and root hold but not
   * what its own key holds (D15): Tickets for a session with a ticket facet, while the list has
   * Tickets. A person who removed Tickets from the list gets those sessions back under their projects.
   */
  static derivedOf(info: Pick<SessionInfo, 'ticket' | 'source'>, ticketsShown: boolean): SessionGroup | null {
    return ticketsShown && (info.ticket !== undefined || info.source !== undefined) ? SessionGroups.ticketsConst : null
  }

  static isStructural(id: SessionGroup): boolean {
    return SessionGroups.structuralConst.includes(id)
  }

  static isTitle(value: unknown): value is string {
    return typeof value === 'string'
      && value.trim().length > 0
      && value.length <= SessionGroups.titleMaxLengthConst
  }
}
