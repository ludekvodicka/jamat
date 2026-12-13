import { SessionGroups, type SessionGroupDefinition } from '../sessionManager/sessionGroups'
export type { SessionGroupDefinition } from '../sessionManager/sessionGroups'
import type { ProjectBinding } from '../projectManager/projectManagerApi.types'
import type { SessionGroup } from '../sessionManager/sessionManagerApi.types'
import { SessionTreeHierarchy } from '../sessionManager/sessionTreeHierarchy'
import { TerminalTargetCodec, type TerminalTarget } from './terminalTarget'

export type { SessionGroup }

export interface SessionGroupAssignment {
  key: string
  group: SessionGroup
}

/** What a save answers, letter for letter the store's own codes, in this package's type. */
export type SessionGroupsSaveResult =
  | { ok: true }
  | { ok: false; code: 'config-latched' | 'invalid-section'; detail: string }

/**
 * The sections of the sessions tree, as a value: which ones exist, what they are called and the
 * order they are stacked in, plus the assignment of one key to one of them.
 *
 * The list was a literal here until 2026-09-22 and is now the `sessionGroups` section of
 * `config.json`. What stayed is the rule for reading one, because the main process validates a write
 * and the renderer offers the controls, and the two disagreeing is a group the tab can produce and
 * the file refuses. The list below is what a computer that has never been told otherwise gets.
 *
 * Order is the array's order, top to bottom, and it is the whole reason `none` and `pinned` are IN
 * the list rather than implied around it: where Sessions sits is what decides which sections are
 * read above a person's own work and which below.
 *
 * The four bot sections (Automation, Waiting, Completed, Blocked) left the defaults on 2026-11-25:
 * a bot state is a chip on the session's own row, and the startup cleanup removes them from a
 * stored list. Tickets joined the defaults on top on 2026-12-07; a stored list gets it once from
 * `DefaultSectionInsertion`. It holds plan and task sessions too since 2026-12-08, titled Tickets & Plans;
 * `TicketsGroupTitle` renames a stored "Tickets" once. Scheduled sessions, the default group of timed
 * sessions, joined on 2026-12-12 through the same insertion.
 */
export class SessionsGroupsState {
  static readonly adHocRootConst = SessionTreeHierarchy.adHocRootConst
  static readonly noProjectRootConst = SessionTreeHierarchy.noProjectRootConst
  static readonly defaultsConst: readonly SessionGroupDefinition[] = [
    { id: 'tickets', title: 'Tickets & Plans' },
    { id: 'scheduled-sessions', title: 'Scheduled sessions' },
    { id: 'pinned', title: 'Pinned' },
    { id: 'priority', title: 'Priority' },
    { id: 'none', title: 'Sessions' },
  ]
  static readonly maxGroupsConst = SessionGroups.maxGroupsConst
  private static readonly sessionKeyPrefixConst = 'session:'

  /**
   * What the Groups submenu calls a section. It is the title everywhere but `none`, where the
   * heading answers "which sessions are these" and the menu entry answers "which group is this in",
   * and the honest word for the second one is that there is none.
   */
  static labelOf(definition: SessionGroupDefinition): string {
    return definition.id === SessionGroups.noneConst ? 'None' : definition.title
  }

  static isId(value: unknown): value is SessionGroup {
    return SessionGroups.isId(value)
  }

  static isDefinition(value: unknown): value is SessionGroupDefinition {
    return SessionGroups.isDefinition(value)
  }

  /**
   * A list the tree can draw: every id well-formed and distinct, every title readable, both
   * structural ids present, and not so many sections that the panel is nothing but headings.
   */
  static isList(value: unknown): value is readonly SessionGroupDefinition[] {
    return SessionsGroupsState.problemOf(value) === null
  }

  /** The same question as `isList`, answered with the sentence a refusal needs. */
  static problemOf(value: unknown): string | null {
    return SessionGroups.definitionsProblemOf(value)
  }

  /**
   * Total, like every section coercion: a list this build cannot draw is reported and replaced by
   * the defaults rather than latching the file. Nothing declares the list `damaged`, so a save over
   * a hand-edit that broke it is allowed - the settings tab IS the repair, and holding it off its
   * own value would leave the person with a tree they cannot fix from inside the app.
   */
  static coerceList(
    value: unknown,
    report: (message: string) => void,
  ): readonly SessionGroupDefinition[] {
    if (value === undefined) return structuredClone(SessionsGroupsState.defaultsConst)
    const problem = SessionsGroupsState.problemOf(value)
    if (problem === null) return structuredClone(value as readonly SessionGroupDefinition[])
    report(`Stored session groups are invalid (${problem}); using the default groups`)
    return structuredClone(SessionsGroupsState.defaultsConst)
  }

  /**
   * Whether an id names a section that exists. The list has to be handed in: this file knows what a
   * group may look like and the config knows which ones there are, and a guard that answered from
   * the defaults would call a group the person added unknown.
   */
  static isGroup(
    value: unknown,
    definitions: readonly SessionGroupDefinition[],
  ): value is SessionGroup {
    return typeof value === 'string' && definitions.some((definition) => definition.id === value)
  }

  /**
   * Shape only, because this is what the STORE of the assignments checks, and that file is written
   * by windows that may be older than the group list beside it. An assignment naming a section that
   * no longer exists is not damage, it is a group somebody removed; `pruned` below is what drops it,
   * and `groupOf` reads it as no group in the meantime.
   */
  static isValid(value: unknown): value is readonly SessionGroupAssignment[] {
    if (!Array.isArray(value)) return false
    const keys = new Set<string>()
    for (const assignment of value) {
      if (assignment === null || typeof assignment !== 'object'
        || typeof assignment.key !== 'string' || assignment.key.length === 0 || assignment.key.length > 4096
        || !SessionGroups.isId(assignment.group) || keys.has(assignment.key)) return false
      keys.add(assignment.key)
    }
    return true
  }

  static coerce(value: unknown, report: (message: string) => void): readonly SessionGroupAssignment[] {
    if (value === undefined) return []
    if (SessionsGroupsState.isValid(value)) return structuredClone(value)
    report('Stored session groups are invalid; using no assignments')
    return []
  }

  /**
   * The assignments that still name a section, which is what a removed group leaves behind. Whoever
   * SAVES the list calls it, so the file stops carrying the name of a section nobody can see;
   * whoever READS it calls it, so a tree drawn from a file another window wrote cannot hide a
   * session in a section that is not drawn.
   *
   * A stored `none` is dropped too. Builds before 2026-09-30 wrote it when a person picked None, and
   * it then outranked the project and root above it, so pinning a root left those sessions behind.
   */
  static pruned(
    assignments: readonly SessionGroupAssignment[],
    definitions: readonly SessionGroupDefinition[],
  ): readonly SessionGroupAssignment[] {
    return assignments.filter((assignment) => assignment.group !== SessionGroups.noneConst
      && SessionsGroupsState.isGroup(assignment.group, definitions))
  }

  /**
   * The section of one session: what its own key holds, then the section it falls into by itself
   * (`derived`, Tickets for a ticket session), then what its project and root hold. `keys` is
   * `keysOf`'s list, the session's own key first.
   */
  static groupOf(
    keys: readonly string[],
    assignments: ReadonlyMap<string, SessionGroup> | undefined,
    derived: SessionGroup | null = null,
  ): SessionGroup {
    const [own, ...inherited] = keys
    const manual = own === undefined ? undefined : assignments?.get(own)
    if (manual !== undefined) return manual
    if (derived !== null) return derived
    for (const key of inherited) {
      const group = assignments?.get(key)
      if (group !== undefined) return group
    }
    return SessionGroups.noneConst
  }

  static projectGroupOf(binding: ProjectBinding): { rootId: string; path: string | null } {
    return SessionTreeHierarchy.projectGroupOf(binding)
  }

  static projectKeyOf(rootId: string, path: string): string {
    return SessionTreeHierarchy.projectKeyOf(rootId, path)
  }

  static keysOf(target: TerminalTarget, binding: ProjectBinding, namespace = ''): readonly string[] {
    const group = SessionsGroupsState.projectGroupOf(binding)
    const parentKeys = [
      ...(group.path === null ? [] : [SessionsGroupsState.projectKeyOf(group.rootId, group.path)]),
      group.rootId,
    ]
    return [
      SessionsGroupsState.sessionKeyOf(target),
      ...parentKeys.map((key) => namespace.length === 0 ? key : `${namespace}/${key}`),
    ]
  }

  /**
   * The key one SESSION is assigned under. Here rather than at each place that spells it, because
   * the main process writes one at a fork and the tree reads one when it draws: the same rule in
   * two programs, and a prefix that drifted would silently assign nothing.
   */
  static sessionKeyOf(target: TerminalTarget): string {
    return `${SessionsGroupsState.sessionKeyPrefixConst}${TerminalTargetCodec.key(target)}`
  }

  /** What this key holds ON ITS OWN, as opposed to what it inherits. Null = nothing was said. */
  static ownGroupOf(
    assignments: readonly SessionGroupAssignment[],
    key: string,
  ): SessionGroup | null {
    return assignments.find((assignment) => assignment.key === key)?.group ?? null
  }

  /**
   * One assignment written over the list, replacing whatever that key held. `none` removes the key,
   * so the row inherits from its project and root again rather than being held out of them.
   */
  static assigned(
    assignments: readonly SessionGroupAssignment[],
    key: string,
    group: SessionGroup,
  ): readonly SessionGroupAssignment[] {
    const others = assignments.filter((assignment) => assignment.key !== key)
    return group === SessionGroups.noneConst ? others : [...others, { key, group }]
  }

  /**
   * The session keys a person took out of the default Hidden when remote, so they stay in their own
   * sections while a remote computer has them attached. Session keys only: the mark is offered on a
   * session row alone, so a project or root key here was written by something this build does not know.
   */
  static isShownWhenRemoteList(value: unknown): value is readonly string[] {
    if (!Array.isArray(value)) return false
    const keys = new Set<string>()
    for (const key of value) {
      if (!SessionsGroupsState.isSessionKey(key) || keys.has(key)) return false
      keys.add(key)
    }
    return true
  }

  static isSessionKey(value: unknown): value is string {
    return typeof value === 'string' && value.length <= 4096
      && value.startsWith(SessionsGroupsState.sessionKeyPrefixConst)
      && value.length > SessionsGroupsState.sessionKeyPrefixConst.length
  }

  static coerceShownWhenRemote(value: unknown, report: (message: string) => void): readonly string[] {
    if (value === undefined) return []
    if (SessionsGroupsState.isShownWhenRemoteList(value)) return structuredClone(value)
    report('Stored Shown when remote sessions are invalid; hiding every attached session')
    return []
  }

  static withShownWhenRemote(keys: readonly string[], key: string, shown: boolean): readonly string[] {
    const others = keys.filter((held) => held !== key)
    return shown ? [...others, key] : others
  }

  /** Local session keys marked as favorites, surviving Finish so archived sessions stay reachable. */
  static isFavoritesList(value: unknown): value is readonly string[] {
    return SessionsGroupsState.isShownWhenRemoteList(value)
  }

  static coerceFavorites(value: unknown, report: (message: string) => void): readonly string[] {
    if (value === undefined) return []
    if (SessionsGroupsState.isFavoritesList(value)) return structuredClone(value)
    report('Stored favorite sessions are invalid; using no favorites')
    return []
  }

  static withFavorite(keys: readonly string[], key: string, favorite: boolean): readonly string[] {
    const others = keys.filter((held) => held !== key)
    return favorite ? [...others, key] : others
  }

  static localSessionKeyOf(sessionId: string): string {
    return SessionsGroupsState.sessionKeyOf({ kind: 'local', sessionId })
  }

  static sessionIdOf(key: string): string | null {
    if (!SessionsGroupsState.isSessionKey(key)) return null
    const raw = key.slice(SessionsGroupsState.sessionKeyPrefixConst.length)
    return raw.startsWith('remote:') ? null : raw
  }

  /**
   * The session group sections folded in the tree, stored as distinct well-formed group ids.
   * Shape-validated like assignments: a removed section id is pruned on group edits and ignored on read.
   */
  static isCollapsedGroupsList(value: unknown): value is readonly SessionGroup[] {
    if (!Array.isArray(value)) return false
    const seen = new Set<string>()
    for (const id of value) {
      if (!SessionGroups.isId(id) || seen.has(id)) return false
      seen.add(id)
    }
    return true
  }

  static coerceCollapsedGroups(value: unknown, report: (message: string) => void): readonly SessionGroup[] {
    if (value === undefined) return []
    if (SessionsGroupsState.isCollapsedGroupsList(value)) return structuredClone(value)
    report('Stored collapsed session groups are invalid; expanding every section')
    return []
  }
}
