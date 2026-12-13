import { realpath } from 'node:fs/promises'
import { join } from 'node:path'

import { PathCompare } from '../../shared/pathCompare'
import type { SnapinProjectsPort, SnapinSvnPort } from '../snapinsApi.types'
import type { TicketBindingSetting, TicketBindingTarget } from './ticketsSettings'
import type { TrackerProject } from './trackers/ticketTracker.types'

export interface CatalogProject { categoryId: string; categoryPath: string; projectPath: string; url: string | null }
export type Binding =
  | { state: 'bound'; by: 'url' | 'mount' | 'above' | 'manual'; target: CatalogProject; directory: string }
  | { state: 'ambiguous'; reason: string; candidates: CatalogProject[] }
  | { state: 'unbound'; reason: string }
  | { state: 'broken'; target: TicketBindingTarget }

/** SVN URL comparison: letter case, percent-encoding and trailing slashes never make two URLs differ. */
export class SvnUrls {
  static same(a: string, b: string): boolean { return SvnUrls.comparable(a) === SvnUrls.comparable(b) }

  /** True when `child` lies strictly beneath `parent`, on a segment boundary. */
  static isBelow(child: string, parent: string): boolean {
    return SvnUrls.comparable(child).startsWith(`${SvnUrls.comparable(parent)}/`)
  }

  /** The number of path segments, so a deeper URL above another counts as nearer. */
  static depth(url: string): number { return SvnUrls.comparable(url).split('/').length }

  /** Relative path segments from `parent` down to `child`, preserving decoded case; null when not strictly below or unsafe. */
  static relativeSegments(child: string, parent: string): string[] | null {
    if (!SvnUrls.isBelow(child, parent)) return null
    const parentParts = SvnUrls.decoded(parent).split('/')
    const childParts = SvnUrls.decoded(child).split('/')
    const relative = childParts.slice(parentParts.length)
    if (relative.length === 0 || relative.some((part) => part === '' || part === '.' || part === '..' || part.includes('\\'))) return null
    return relative
  }

  private static decoded(url: string): string {
    const trimmed = url.trim().replace(/\/+$/, '')
    try { return decodeURIComponent(trimmed) } catch { return trimmed }
  }

  private static comparable(url: string): string {
    return SvnUrls.decoded(url).toLowerCase()
  }
}

/**
 * Finds the catalog project a tracker project belongs to: a manual binding, the equal URL, the one project below,
 * the one project that mounts it, else the nearest project above. Each project's SVN URL and its externals are
 * read once per real path per process, the externals only for a tracker project no URL matched.
 */
export class TicketBinder {
  private static readonly externalsInFlightConst = 6
  private readonly projects: Pick<SnapinProjectsPort, 'projects'>
  private readonly svn: Pick<SnapinSvnPort, 'urlOf' | 'externals'>
  private readonly urls: Map<string, Promise<string | null>>
  private readonly mounts: Map<string, Promise<string[]>>

  constructor(ports: { projects: Pick<SnapinProjectsPort, 'projects'>; svn: Pick<SnapinSvnPort, 'urlOf' | 'externals'> }) {
    this.projects = ports.projects
    this.svn = ports.svn
    this.urls = new Map()
    this.mounts = new Map()
  }

  async resolve(tracker: string, project: TrackerProject, manual: readonly TicketBindingSetting[]): Promise<Binding> {
    const catalog = await this.catalog()
    const svn = project.locators.find((locator) => locator.kind === 'svn')
    const own = manual.find((entry) => entry.tracker === tracker && entry.project === project.key)
    if (own) {
      if (own.target === null) return { state: 'unbound', reason: 'kept unbound' }
      const target = own.target
      const found = catalog.find((entry) => entry.categoryId === target.categoryId
        && PathCompare.comparable(entry.projectPath) === PathCompare.comparable(target.projectPath))
      return found ? { state: 'bound', by: 'manual', target: found, directory: TicketBinder.memberDirectory(found, svn?.url ?? null) }
        : { state: 'broken', target }
    }
    if (!svn) return { state: 'unbound', reason: 'the tracker project has no SVN URL' }
    const exact = catalog.filter((entry) => entry.url !== null && SvnUrls.same(entry.url, svn.url))
    const below = exact.length ? exact : catalog.filter((entry) => entry.url !== null && SvnUrls.isBelow(entry.url, svn.url))
    if (below.length === 1) return { state: 'bound', by: 'url', target: below[0], directory: below[0].projectPath }
    if (below.length) return { state: 'ambiguous', reason: 'pick one', candidates: below }
    // A shared module may be mounted whole or by one of its subdirectories.
    const mounts = (await this.mounted(catalog)).filter((entry) => entry.urls.some((url) => SvnUrls.same(url, svn.url) || SvnUrls.isBelow(url, svn.url)))
    if (mounts.length === 1) return { state: 'bound', by: 'mount', target: mounts[0].project, directory: mounts[0].project.projectPath }
    if (mounts.length) return { state: 'ambiguous', reason: `shared module · mounted in ${mounts.length} projects · pick one`,
      candidates: mounts.map((entry) => entry.project) }
    // A member of a group is cataloged under the group that contains it, while sessions start in the member directory.
    const above = catalog.filter((entry): entry is CatalogProject & { url: string } => entry.url !== null && SvnUrls.isBelow(svn.url, entry.url))
    const longest = Math.max(0, ...above.map((entry) => SvnUrls.depth(entry.url)))
    const nearest = above.filter((entry) => SvnUrls.depth(entry.url) === longest)
    if (nearest.length === 1) return { state: 'bound', by: 'above', target: nearest[0], directory: TicketBinder.memberDirectory(nearest[0], svn.url) }
    if (nearest.length) return { state: 'ambiguous', reason: 'pick one', candidates: nearest }
    return { state: 'unbound', reason: 'no catalog project has this SVN URL' }
  }

  private static memberDirectory(target: CatalogProject, svnUrl: string | null): string {
    if (target.url === null || svnUrl === null) return target.projectPath
    const relative = SvnUrls.relativeSegments(svnUrl, target.url)
    return relative === null ? target.projectPath : join(target.projectPath, ...relative)
  }

  private async mounted(catalog: CatalogProject[]): Promise<{ project: CatalogProject; urls: string[] }[]> {
    const found: { project: CatalogProject; urls: string[] }[] = new Array(catalog.length)
    let next = 0
    const read = async (): Promise<void> => {
      while (next < catalog.length) {
        const index = next++
        found[index] = { project: catalog[index], urls: await this.externalsOf(catalog[index].projectPath) }
      }
    }
    await Promise.all(Array.from({ length: Math.min(TicketBinder.externalsInFlightConst, catalog.length) }, read))
    return found
  }

  /** A failed read counts as no mounts. */
  private async externalsOf(directory: string): Promise<string[]> {
    const key = PathCompare.comparable(await realpath(directory).catch(() => directory))
    let urls = this.mounts.get(key)
    if (!urls) {
      urls = this.svn.externals(directory).then((answer) => answer.ok ? answer.value : [], () => [])
      this.mounts.set(key, urls)
    }
    return urls
  }

  private async catalog(): Promise<CatalogProject[]> {
    return Promise.all((await this.projects.projects()).map(async (entry) => ({ ...entry, url: await this.urlOf(entry.projectPath) })))
  }

  private async urlOf(directory: string): Promise<string | null> {
    const key = PathCompare.comparable(await realpath(directory).catch(() => directory))
    let url = this.urls.get(key)
    if (!url) {
      url = this.svn.urlOf(directory).then((answer) => answer.ok ? answer.value : null, () => null)
      this.urls.set(key, url)
    }
    return url
  }
}
