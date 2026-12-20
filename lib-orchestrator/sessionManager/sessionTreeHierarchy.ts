import type { ProjectBinding } from '../projectManager/projectManagerApi.types'
import type { SessionInfo, SessionParentKind, SessionsSnapshot } from './sessionManagerApi.types'

export interface SessionTreeEntry {
  info: Pick<SessionInfo, 'sessionId' | 'title' | 'project' | 'parent' | 'script' | 'ticket' | 'source'>
}

/** Closed ticket groups over the known ticket groups of one plan, as the Tickets source counts them. */
export interface SessionTreePlanProgress {
  closed: number
  total: number
}

/**
 * The plan a session works on: a plan source file (`source.kind = plan`, absolute path, keyed by
 * `sourceKeyOf`) or the plan its ticket work spec names (path relative to the project, keyed by
 * `planKeyOf`). The session toolbar opens it and shows its progress under `key`.
 */
export interface SessionTreePlanRef {
  key: string
  path: string
  label: string
  /** The tracker and project of the first ticket for a ticket plan; empty for a plan source. */
  tracker: string
  project: string
  /** The plan item the session works on (`T2`), or null. */
  item: string | null
}

export interface SessionTreeNesting {
  subagents: boolean
  worktrees: boolean
  tickets: boolean
  /** Keep ticket and plan/task sessions in Tickets & Plans instead of nesting them under a parent outside it. */
  separateTickets?: boolean
}

export interface SessionTreeParent<T> {
  parent: T
  via: 'script' | 'session'
}

export interface SessionTreeProject<T> {
  id: string
  label: string
  path: string
  launch: Extract<ProjectBinding, { kind: 'project' }> | null
  entries: T[]
}

export interface SessionTreeCategory<T> {
  id: string
  label: string
  categoryId: string | null
  projects: readonly SessionTreeProject<T>[]
  sessions: readonly T[]
}

export class SessionTreeHierarchy {
  static readonly adHocRootConst = 'root:adhoc'
  static readonly noProjectRootConst = 'root:none'
  static readonly nestedConst: SessionTreeNesting = { subagents: true, worktrees: true, tickets: true }

  static linksOf<T extends SessionTreeEntry>(
    entries: readonly T[],
    nesting: SessionTreeNesting = SessionTreeHierarchy.nestedConst,
  ): ReadonlyMap<string, SessionTreeParent<T>> {
    const byId = new Map(entries.map(entry => [entry.info.sessionId, entry]))
    const links = new Map<string, SessionTreeParent<T>>()
    for (const entry of entries) {
      const runFor = entry.info.script?.parentId
      if (runFor !== undefined) {
        const parent = byId.get(runFor)
        if (parent !== undefined && parent !== entry && parent.info.script === undefined)
          links.set(entry.info.sessionId, { parent, via: 'script' })
      } else {
        const parent = SessionTreeHierarchy.ownParentOf(entry, byId, nesting)
        if (parent !== undefined && !SessionTreeHierarchy.reaches(parent, entry, byId, nesting))
          links.set(entry.info.sessionId, { parent, via: 'session' })
      }
    }
    return links
  }

  static childrenByParent<T extends SessionTreeEntry>(
    entries: readonly T[],
    links: ReadonlyMap<string, SessionTreeParent<T>>,
  ): Map<string, T[]> {
    const shown = new Set(entries.map(entry => entry.info.sessionId))
    const children = new Map<string, T[]>()
    for (const entry of entries) {
      const parentId = links.get(entry.info.sessionId)?.parent.info.sessionId
      if (parentId !== undefined && shown.has(parentId))
        children.set(parentId, [...(children.get(parentId) ?? []), entry])
    }
    return children
  }

  /** The top of the entry's family; `linksOf` never links a cycle, so the walk ends. */
  static sectionOf<T extends SessionTreeEntry>(entry: T, links: ReadonlyMap<string, SessionTreeParent<T>>): T {
    let top = entry
    for (let up = links.get(top.info.sessionId); up !== undefined; up = links.get(top.info.sessionId))
      top = up.parent
    return top
  }

  static categories<T extends SessionTreeEntry>(
    roots: readonly T[],
    catalog: SessionsSnapshot['categories'],
  ): readonly SessionTreeCategory<T>[] {
    const categories = new Map<string, { label: string; projects: Map<string, SessionTreeProject<T>> }>()
    const adHoc = new Map<string, SessionTreeProject<T>>()
    const loose: T[] = []
    for (const entry of roots) {
      const binding = entry.info.project
      const group = SessionTreeHierarchy.projectGroupOf(binding)
      if (binding.kind === 'project') {
        let category = categories.get(binding.categoryId)
        if (category === undefined) {
          category = { label: catalog.find(c => c.id === binding.categoryId)?.label ?? binding.categoryId, projects: new Map() }
          categories.set(binding.categoryId, category)
        }
        SessionTreeHierarchy.push(category.projects, group.rootId,
          { path: binding.projectPath, label: binding.projectName, launch: binding }, entry)
      } else if (binding.kind === 'adHoc')
        SessionTreeHierarchy.push(adHoc, group.rootId,
          { path: binding.path, label: binding.path.replace(/\\/g, '/').replace(/\/+$/, '').split('/').pop() || binding.path, launch: null }, entry)
      else if (binding.kind === 'none')
        loose.push(entry)
      else
        throw new Error(`Unknown project binding: ${JSON.stringify(binding)}`)
    }
    const index = (id: string): number => {
      const found = catalog.findIndex(c => c.id === id)
      return found < 0 ? catalog.length : found
    }
    const ordered = (projects: Map<string, SessionTreeProject<T>>): SessionTreeProject<T>[] =>
      [...projects.values()].sort((a, b) => a.label.localeCompare(b.label))
    const nodes: SessionTreeCategory<T>[] = [...categories.entries()]
      .sort(([a], [b]) => index(a) - index(b))
      .map(([id, category]) => ({ id: `category:${id}`, categoryId: id, label: category.label,
        projects: ordered(category.projects), sessions: [] }))
    if (adHoc.size > 0)
      nodes.push({ id: SessionTreeHierarchy.adHocRootConst, categoryId: null, label: 'AD-HOC', projects: ordered(adHoc), sessions: [] })
    if (loose.length > 0)
      nodes.push({ id: SessionTreeHierarchy.noProjectRootConst, categoryId: null, label: 'NO PROJECT', projects: [], sessions: loose })
    return nodes
  }

  /**
   * The plan of one session, or null: a plan source wins over a ticket plan because its path is
   * absolute. A task source has no plan. The tree no longer groups by plan; the session toolbar
   * reads this to open the plan and to look up its progress.
   */
  static planOf(info: Pick<SessionInfo, 'ticket' | 'source'>): SessionTreePlanRef | null {
    const source = info.source
    if (source?.kind === 'plan')
      return { key: SessionTreeHierarchy.sourceKeyOf(source.path), path: source.path,
        label: SessionTreeHierarchy.planLabelOf(source.path), tracker: '', project: '', item: source.label }
    const facet = info.ticket
    const first = facet?.tickets[0]
    if (facet === undefined || first === undefined || facet.plan === null) return null
    return { key: SessionTreeHierarchy.planKeyOf(first, facet.plan.path), path: facet.plan.path,
      label: SessionTreeHierarchy.planLabelOf(facet.plan.path), tracker: first.tracker, project: first.project,
      item: facet.plan.ticket === '' ? null : facet.plan.ticket }
  }

  /**
   * What ties ticket sessions to one plan: the tracker and project of the first ticket and the plan
   * path its work spec names. A plan path is relative to its project, so the path alone would join
   * two projects' plans of the same name. The Tickets source keys its plan progress the same way.
   */
  static planKeyOf(ticket: { tracker: string; project: string }, path: string): string {
    return `${ticket.tracker}/${ticket.project}:${path.replaceAll('\\', '/')}`
  }

  /** What ties plan source sessions to one plan: the plan file's absolute path, compared like a path. */
  static sourceKeyOf(path: string): string {
    return `source:${path.replaceAll('\\', '/').toLowerCase()}`
  }

  /** A plan file's name without its folder and `.md`, which is what a plan is called in a list of them. */
  static planLabelOf(path: string): string {
    const name = path.replaceAll('\\', '/').split('/').filter((part) => part.length > 0).pop() ?? path
    return name.replace(/\.md$/i, '') || name
  }

  static sorted<T extends SessionTreeEntry>(entries: readonly T[]): readonly T[] {
    return [...entries].sort((a, b) => a.info.title.localeCompare(b.info.title)
      || a.info.sessionId.localeCompare(b.info.sessionId))
  }

  static projectGroupOf(binding: ProjectBinding): { rootId: string; path: string | null } {
    if (binding.kind === 'project') return { rootId: `category:${binding.categoryId}`, path: binding.projectPath }
    else if (binding.kind === 'adHoc') return { rootId: SessionTreeHierarchy.adHocRootConst, path: binding.path }
    else if (binding.kind === 'none') return { rootId: SessionTreeHierarchy.noProjectRootConst, path: null }
    else throw new Error(`Unknown project binding: ${JSON.stringify(binding)}`)
  }

  static projectKeyOf(rootId: string, path: string): string {
    const normalized = path.replaceAll('\\', '/').replace(/\/+$/, '')
    return `project:${rootId}/${/^[a-z]:/i.test(normalized) ? normalized.toLowerCase() : normalized}`
  }

  static sameProject(a: ProjectBinding, b: ProjectBinding): boolean {
    if (a.kind === 'project') {
      if (b.kind !== 'project' || a.categoryId !== b.categoryId) return false
      return SessionTreeHierarchy.projectKeyOf(`category:${a.categoryId}`, a.projectPath)
        === SessionTreeHierarchy.projectKeyOf(`category:${b.categoryId}`, b.projectPath)
    } else if (a.kind === 'adHoc') {
      if (b.kind !== 'adHoc') return false
      return SessionTreeHierarchy.projectKeyOf(SessionTreeHierarchy.adHocRootConst, a.path)
        === SessionTreeHierarchy.projectKeyOf(SessionTreeHierarchy.adHocRootConst, b.path)
    } else if (a.kind === 'none')
      return false
    else
      throw new Error(`Unknown project binding: ${JSON.stringify(a satisfies never)}`)
  }

  static projectTextOf(project: ProjectBinding): string {
    if (project.kind === 'project') return `${project.projectName} ${project.projectPath}`
    else if (project.kind === 'adHoc') return project.path
    else if (project.kind === 'none') return ''
    else throw new Error(`Unknown project binding: ${JSON.stringify(project)}`)
  }

  private static push<T extends SessionTreeEntry>(
    projects: Map<string, SessionTreeProject<T>>,
    rootId: string,
    seed: Omit<SessionTreeProject<T>, 'id' | 'entries'>,
    entry: T,
  ): void {
    const id = SessionTreeHierarchy.projectKeyOf(rootId, seed.path)
    const found = projects.get(id)
    if (found !== undefined)
      found.entries.push(entry)
    else
      projects.set(id, { ...seed, id, entries: [entry] })
  }

  private static ownParentOf<T extends SessionTreeEntry>(
    entry: T,
    byId: ReadonlyMap<string, T>,
    nesting: SessionTreeNesting,
  ): T | undefined {
    const link = entry.info.parent
    if (link === undefined || !link.sameProject || !SessionTreeHierarchy.nests(link.kind, nesting))
      return undefined
    const parent = byId.get(link.sessionId)
    if (parent === undefined || parent === entry || parent.info.script !== undefined)
      return undefined
    if (nesting.separateTickets === true && SessionTreeHierarchy.inTickets(entry.info) && !SessionTreeHierarchy.inTickets(parent.info))
      return undefined
    return parent
  }

  private static inTickets(info: Pick<SessionInfo, 'ticket' | 'source'>): boolean {
    return info.ticket !== undefined || info.source !== undefined
  }

  /**
   * Whether `target` is among `from` and its ancestors. A child is linked only when it is not, so a
   * parent record pointing back down the chain leaves its sessions as roots instead of a loop.
   */
  private static reaches<T extends SessionTreeEntry>(
    from: T,
    target: T,
    byId: ReadonlyMap<string, T>,
    nesting: SessionTreeNesting,
  ): boolean {
    const seen = new Set<T>()
    for (let at: T | undefined = from; at !== undefined && !seen.has(at); at = SessionTreeHierarchy.ownParentOf(at, byId, nesting)) {
      if (at === target) return true
      seen.add(at)
    }
    return false
  }

  private static nests(kind: SessionParentKind, nesting: SessionTreeNesting): boolean {
    switch (kind) {
      case 'worktree': return nesting.worktrees
      case 'ticket': return nesting.tickets
      case 'worker':
      case 'subsession': return nesting.subagents
      default: throw new Error(`Unknown session parent kind: ${JSON.stringify(kind satisfies never)}`)
    }
  }
}
