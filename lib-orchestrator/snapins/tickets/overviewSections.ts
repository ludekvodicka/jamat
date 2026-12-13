import { createHash } from 'node:crypto'

import type { SnapinAction, SnapinCell, SnapinSection, SnapinTableRow, SnapinTone } from '../snapinsApi.types'
import type { Binding } from './ticketBinder'
import type { TicketsUiState, TrackerSnapshot } from './ticketsStore'
import { TicketStats, type LocalFacts, type ProjectStats } from './ticketStats'
import type { TrackerErrorKind, TrackerInstance, TrackerKind } from './trackers/ticketTracker.types'

export type SnapshotProject = TrackerSnapshot['projects'][number]
export interface OverviewTracker {
  instance: TrackerInstance
  kind: TrackerKind
  snapshot: TrackerSnapshot | null
  fetching: boolean
  projects: { entry: SnapshotProject; binding: Binding }[]
}
export interface OverviewInput {
  now: number
  ui: TicketsUiState
  trackers: OverviewTracker[]
  /** Kinds that found their settings on this computer, offered while no tracker is connected. */
  detections: { kind: string; title: string }[]
  /** What Jamat knows about each project scope's tickets; absent counts as none. */
  local: ReadonlyMap<string, LocalFacts>
}

/** The Tickets overview as snap-in sections; every label and count is composed here. */
export class OverviewSections {
  static readonly staleMsConst = 5 * 60_000

  static of(input: OverviewInput): SnapinSection[] {
    const trackersAction: SnapinAction = { id: 'tickets.trackers', label: 'Trackers', scope: 'kind', tone: 'secondary',
      opens: { settings: 'snapins-trackers' } }
    const header: Extract<SnapinSection, { kind: 'header' }> = { kind: 'header', title: 'Tickets overview', actions: [trackersAction] }
    if (input.trackers.length === 0) return [header, { kind: 'notice', tone: 'info', text: 'No ticket tracker connected',
      actions: input.detections.map((entry): SnapinAction => ({ id: `tickets.addDetected:${entry.kind}`, label: `Add ${entry.title}`,
        scope: 'kind', tone: 'primary' })) }]
    const source = OverviewSections.source(input)
    const visible = input.trackers.filter((tracker) => source === 'all' || tracker.instance.id === source)
    const bound = visible.flatMap((tracker) => tracker.projects.flatMap(({ entry, binding }) => binding.state === 'bound'
      ? [{ tracker, entry, binding, name: OverviewSections.leaf(binding.target.projectPath),
        stats: TicketStats.project(entry, tracker.kind.capabilities,
          input.local.get(OverviewSections.projectScope(tracker.instance.id, entry.project.key)) ?? { triaged: 0, running: 0 }, input.now) }] : []))
    const unbound = visible.flatMap((tracker) => tracker.projects.flatMap(({ entry, binding }) => binding.state === 'bound'
      ? [] : [{ tracker, entry, binding }]))
      .filter(({ entry }) => input.ui.showEmpty || entry.tickets.length > 0)
    const sections: SnapinSection[] = [
      { ...header, detail: OverviewSections.updated(visible, input.now),
        actions: [{ id: 'tickets.refresh', label: 'Refresh', scope: 'kind', tone: 'secondary' }, trackersAction] },
      { kind: 'choices', id: 'source', label: 'Source', display: 'chips', actionId: 'tickets.source', options: [
        { value: 'all', label: 'All sources', selected: source === 'all' },
        ...input.trackers.map((tracker) => ({ value: tracker.instance.id, label: OverviewSections.chip(tracker),
          tone: OverviewSections.tone(tracker, input.now), selected: source === tracker.instance.id })),
      ] },
      ...input.trackers.flatMap((tracker): SnapinSection[] => tracker.snapshot?.error ? [{ kind: 'notice', tone: 'error',
        text: `${tracker.instance.label}: ${OverviewSections.errorText(tracker.snapshot.error.kind)} · ${tracker.snapshot.error.detail}`,
        actions: [{ id: `tickets.refresh:${tracker.instance.id}`, label: 'Retry', scope: 'kind', tone: 'secondary' },
          ...(tracker.snapshot.error.kind === 'auth' ? [{ ...trackersAction, id: 'tickets.settings', label: 'Settings' }] : [])] }] : []),
      OverviewSections.stats(bound.map((row) => row.stats), OverviewSections.summaryTypes(visible)),
      OverviewSections.projects(visible, bound.filter((row) => input.ui.showEmpty || row.stats.open > 0)),
    ]
    if (unbound.length) sections.push({ kind: 'table', title: `Not bound to a Jamat project · ${unbound.length}`,
      columns: [{ id: 'project', label: 'Project', align: 'start' }, { id: 'source', label: 'Source', align: 'start' },
        { id: 'open', label: 'Open', align: 'end' }, { id: 'reason', label: 'Reason', align: 'start' }],
      rows: unbound.map(({ tracker, entry, binding }) => ({ key: OverviewSections.projectScope(tracker.instance.id, entry.project.key),
        selectable: false, actions: [{ id: 'tickets.bind', label: 'Bind…', scope: 'item', tone: 'secondary' }],
        cells: { project: { text: entry.project.name }, source: { text: tracker.kind.kind, tag: true },
          open: { text: String(entry.tickets.length) }, reason: { text: OverviewSections.reason(binding) } } })),
      actions: [] })
    sections.push({ kind: 'choices', id: 'showEmpty', label: 'Show projects without tickets', display: 'check', actionId: 'tickets.showEmpty',
      options: [{ value: 'showEmpty', label: 'Show projects without tickets', selected: input.ui.showEmpty }] })
    return sections
  }

  /** The scope of one tracker project's tab: 12 hex digits of SHA-256 over the tracker id and the project key. */
  static projectScope(tracker: string, project: string): string {
    return `project:${createHash('sha256').update(`${tracker}\n${project}`).digest('hex').slice(0, 12)}`
  }

  /** The chosen source, or all sources when the chosen tracker is gone. */
  static source(input: Pick<OverviewInput, 'ui' | 'trackers'>): string {
    return input.trackers.some((tracker) => tracker.instance.id === input.ui.source) ? input.ui.source : 'all'
  }

  private static projects(visible: OverviewTracker[],
    rows: { tracker: OverviewTracker; entry: SnapshotProject; binding: Extract<Binding, { state: 'bound' }>; name: string; stats: ProjectStats }[])
    : Extract<SnapinSection, { kind: 'table' }> {
    const types = OverviewSections.summaryTypes(visible)
    const sorted = [...rows].sort((a, b) => b.stats.open - a.stats.open || a.name.localeCompare(b.name))
    const most = Math.max(0, ...sorted.map((row) => row.stats.open))
    const absent: SnapinCell = { text: '—' }
    const count = (value: number | null, tone?: SnapinTone): SnapinCell => value === null ? absent
      : value > 0 && tone ? { text: String(value), tone } : { text: String(value) }
    return { kind: 'table', columns: [
      { id: 'project', label: 'Project', align: 'start' }, { id: 'source', label: 'Source', align: 'start' },
      { id: 'open', label: 'Open', align: 'end' }, { id: 'high', label: 'High', align: 'end' },
      ...types.map((type) => ({ id: `type:${type.value}`, label: type.label, align: 'end' as const })),
      { id: 'waiting', label: 'Waiting', align: 'end' }, { id: 'oldest', label: 'Oldest', align: 'end' },
      { id: 'triaged', label: 'Triaged', align: 'end' }, { id: 'running', label: 'Running', align: 'end' },
    ], rows: sorted.map(({ tracker, entry, binding, name, stats }): SnapinTableRow => ({
      key: OverviewSections.projectScope(tracker.instance.id, entry.project.key), selectable: false, actions: [],
      open: { id: 'tickets.openProject', label: 'Open', scope: 'item', tone: 'secondary',
        opens: { scope: OverviewSections.projectScope(tracker.instance.id, entry.project.key), title: `${name} tickets` } },
      cells: {
        project: { text: binding.by === 'url' ? name : `${name} · ${binding.by}` },
        source: { text: tracker.kind.kind, tag: true },
        open: { text: String(stats.open), bar: most === 0 ? 0 : stats.open / most },
        high: count(stats.high),
        ...Object.fromEntries(types.map((type) => [`type:${type.value}`,
          stats.types === null || !(type.value in stats.types) ? absent : count(stats.types[type.value])])),
        waiting: count(stats.waiting, 'attention'),
        oldest: stats.oldestDays === null ? absent : { text: `${stats.oldestDays} d` },
        triaged: count(stats.triaged),
        running: count(stats.running, 'active'),
      } })),
    actions: [], empty: 'No bound project has open tickets',
    footnote: 'Sorted by open tickets · “—” = the source has no such field' }
  }

  private static stats(rows: ProjectStats[], types: { value: string; label: string }[]): Extract<SnapinSection, { kind: 'stats' }> {
    const total = TicketStats.summary(rows)
    const cards: Extract<SnapinSection, { kind: 'stats' }>['cards'] = [
      { label: 'Open', value: String(total.open) },
      { label: 'Projects with tickets', value: String(rows.filter((row) => row.open > 0).length) },
    ]
    if (total.high !== null) cards.push({ label: 'High', value: String(total.high) })
    for (const type of types)
      if (total.types !== null && type.value in total.types) cards.push({ label: type.label, value: String(total.types[type.value]) })
    if (total.waiting !== null || total.blocked !== null) {
      const waiting = (total.waiting ?? 0) + (total.blocked ?? 0)
      cards.push({ label: 'Waiting / blocked', value: String(waiting), ...(waiting > 0 ? { tone: 'attention' as const } : {}) })
    }
    cards.push({ label: 'Running in sessions', value: String(total.running), tone: 'active' })
    return { kind: 'stats', cards }
  }

  private static summaryTypes(trackers: OverviewTracker[]): { value: string; label: string }[] {
    const types: { value: string; label: string }[] = []
    for (const tracker of trackers)
      for (const type of tracker.kind.capabilities.types ?? [])
        if (type.summary && !types.some((known) => known.value === type.value)) types.push({ value: type.value, label: type.label })
    return types
  }

  private static chip(tracker: OverviewTracker): string {
    if (!tracker.snapshot || tracker.snapshot.fetchedAt === 0) return tracker.fetching ? `${tracker.instance.label} · loading` : tracker.instance.label
    const concerning = tracker.snapshot.projects.reduce((total, project) => total + project.tickets.length, 0)
    switch (tracker.instance.rule.kind) {
      case 'all': return `${tracker.instance.label} · ${concerning}`
      case 'any': return `${tracker.instance.label} · ${concerning} mine`
      default: throw new Error(`Unknown concern rule ${JSON.stringify(tracker.instance.rule satisfies never)}`)
    }
  }

  /** The chip dot: loading, failed, never fetched, stale after 5 minutes, or fresh. */
  static tone(tracker: Pick<OverviewTracker, 'fetching' | 'snapshot'>, now: number): SnapinTone {
    if (tracker.fetching) return 'active'
    if (tracker.snapshot?.error) return 'error'
    if (!tracker.snapshot || tracker.snapshot.fetchedAt === 0) return 'neutral'
    return now - tracker.snapshot.fetchedAt > OverviewSections.staleMsConst ? 'attention' : 'done'
  }

  private static updated(trackers: OverviewTracker[], now: number): string {
    if (trackers.some((tracker) => tracker.fetching)) return 'Updating…'
    const fetched = trackers.flatMap((tracker) => tracker.snapshot && tracker.snapshot.fetchedAt > 0 ? [tracker.snapshot.fetchedAt] : [])
    if (!fetched.length) return 'Not loaded yet'
    return `Updated ${Math.max(0, Math.floor((now - Math.min(...fetched)) / 60_000))} min ago`
  }

  private static reason(binding: Exclude<Binding, { state: 'bound' }>): string {
    switch (binding.state) {
      case 'unbound': case 'ambiguous': return binding.reason
      case 'broken': return `the bound project ${binding.target.projectPath} is no longer in the catalog`
      default: throw new Error(`Unknown binding ${JSON.stringify(binding satisfies never)}`)
    }
  }

  private static errorText(kind: TrackerErrorKind): string {
    switch (kind) {
      case 'unreachable': return 'unreachable'
      case 'auth': return 'sign-in refused'
      case 'not-installed': return 'not set up'
      case 'rate-limited': return 'rate limited'
      case 'not-found': return 'not found'
      case 'conflict': return 'conflict'
      case 'other': return 'failed'
      default: throw new Error(`Unknown tracker error ${String(kind satisfies never)}`)
    }
  }

  static leaf(path: string): string { return path.split(/[\\/]/).filter(Boolean).pop() ?? path }
}
