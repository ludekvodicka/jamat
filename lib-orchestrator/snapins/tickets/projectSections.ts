import { SessionTreeHierarchy } from '../../sessionManager/sessionTreeHierarchy'
import type { SnapinAction, SnapinCell, SnapinItemView, SnapinSection, SnapinTableRow, SnapinTone } from '../snapinsApi.types'
import { OverviewSections, type OverviewTracker, type SnapshotProject } from './overviewSections'
import type { Binding } from './ticketBinder'
import { TicketGroups, type TicketGroup } from './ticketGroups'
import { TicketStates, type TicketFilter, type TicketState } from './ticketStates'
import type { TicketRef, TrackerTicket } from './trackers/ticketTracker.types'
import type { TriageProfile } from './triage/triageRunner'
import type { TriageProposal, TriageRun } from './triage/triageSchema'
import { WorkSpecBlock } from './workSpec'
import { WorkSections } from './workSections'

/** One active plan filter on a project tab, set when a sessions-tree plan row falls back here. */
export interface ProjectPlanFilter { key: string; path: string; label: string }
/** The person's filters of one project tab; kept in the source's memory per scope. */
export interface ProjectFilter { state: TicketFilter | 'all'; type: string; priority: string; search: string; plan?: ProjectPlanFilter | null }
export interface ProjectInput {
  now: number
  scope: string
  tracker: OverviewTracker
  entry: SnapshotProject
  binding: Extract<Binding, { state: 'bound' }>
  filter: ProjectFilter
  /** Every group of this binding, completed ones included until they are pruned. */
  groups: TicketGroup[]
  items: SnapinItemView[]
  limit: number
  /** The session prefix (`233-i42`) of a worker session, or null when it has none. */
  sessionNumber(sessionId: string): string | null
  /** Latest triage run of this binding, if any (U16). */
  triageRun?: TriageRun | null
  /** Current triage proposal of this binding, if any (U16). */
  proposal?: TriageProposal | null
}

/** Project tickets of one bound tracker project as snap-in sections; every label and count is composed here. */
export class ProjectSections {
  static readonly backConst: SnapinAction = { id: 'tickets.overview', label: 'Tickets overview', scope: 'kind', tone: 'secondary',
    opens: { scope: null, title: 'Tickets' } }
  private static readonly filterLabelsConst: Record<TicketFilter, string> = {
    ready: 'ready', blocked: 'blocked', waiting: 'waiting', session: 'in session', triaged: 'triaged',
  }

  static emptyFilter(): ProjectFilter { return { state: 'all', type: 'all', priority: 'all', search: '', plan: null } }

  static proposalScope(projectScope: string): string {
    return projectScope.startsWith('project:') ? `proposal:${projectScope.slice('project:'.length)}` : `proposal:${projectScope}`
  }

  static profileLabel(profile: TriageProfile): string {
    switch (profile) {
      case 'claude': return 'Claude'
      case 'codex': return 'Codex'
      default: throw new Error(`Unknown triage profile ${String(profile satisfies never)}`)
    }
  }

  /** Computes per-ticket local state (group, proposal membership) for every ticket of a binding. */
  static rowsOf(
    tickets: readonly TrackerTicket[],
    priorities: readonly string[] | null,
    groups: readonly TicketGroup[],
    items: readonly SnapinItemView[],
    proposal: TriageProposal | null | undefined,
  ): { ticket: TrackerTicket; group: TicketGroup | undefined; item: SnapinItemView | undefined; state: TicketState }[] {
    const proposedKeys = new Set<string>()
    const notReadyKeys = new Set<string>()
    if (proposal) {
      for (const group of proposal.groups)
        if (group.state !== 'rejected')
          for (const member of group.tickets) proposedKeys.add(TicketGroups.ticketKey(member.ref))
      for (const entry of proposal.notReady) notReadyKeys.add(TicketGroups.ticketKey(entry.ticket.ref))
    }
    return ProjectSections.sorted(tickets, priorities).map((ticket) => {
      const group = TicketGroups.holding(groups, ticket.ref)
      const item = group && items.find((view) => view.key === group.key)
      const ticketKey = TicketGroups.ticketKey(ticket.ref)
      return {
        ticket, group, item,
        state: TicketStates.ticket(ticket, { group, item, proposed: proposedKeys.has(ticketKey), notReady: notReadyKeys.has(ticketKey) }),
      }
    })
  }

  static of(input: ProjectInput): SnapinSection[] {
    const { tracker, entry, filter } = input
    const caps = tracker.kind.capabilities
    const name = OverviewSections.leaf(input.binding.target.projectPath)
    const rows = ProjectSections.rowsOf(entry.tickets, caps.priority?.values ?? null, input.groups, input.items, input.proposal)
    const others = rows.filter(({ ticket, group }) => ProjectSections.matches(ticket, filter, group))
    const shown = others.filter(({ state }) => filter.state === 'all' || TicketStates.filterOf(state) === filter.state)
    const workGroups = filter.plan ? input.groups.filter((group) => group.planKey === filter.plan!.key) : input.groups
    const counts = new Map<TicketFilter, number>()
    for (const { state } of others) counts.set(TicketStates.filterOf(state), (counts.get(TicketStates.filterOf(state)) ?? 0) + 1)
    const offered = TicketStates.filtersConst.filter((key) => {
      switch (key) {
        case 'ready': case 'session': return true
        case 'blocked': return caps.dependencies !== 'none' || (counts.get(key) ?? 0) > 0
        case 'waiting': return caps.waiting || (counts.get(key) ?? 0) > 0
        case 'triaged': return (counts.get(key) ?? 0) > 0
        default: throw new Error(`Unknown ticket filter ${String(key satisfies never)}`)
      }
    })
    const activeProposalGroups = input.proposal ? input.proposal.groups.filter((group) => group.state !== 'rejected').length : 0
    const sections: SnapinSection[] = [{ kind: 'header', title: name, detail: ProjectSections.detail(input, name),
      back: ProjectSections.backConst,
      actions: [
        { id: 'tickets.triage', label: 'Use LLM to decide…', scope: 'kind', tone: 'primary' },
        ...(input.proposal ? [{
          id: 'tickets.openProposal',
          label: `Proposal (${activeProposalGroups} group${activeProposalGroups === 1 ? '' : 's'})`,
          scope: 'kind' as const,
          tone: 'secondary' as const,
          opens: { scope: ProjectSections.proposalScope(input.scope), title: `Proposal · ${name}` },
        }] : []),
        { id: `tickets.refresh:${tracker.instance.id}`, label: '⟳', scope: 'kind', tone: 'secondary' },
      ] }]
    if (tracker.snapshot?.error) sections.push({ kind: 'notice', tone: 'error',
      text: `${tracker.instance.label}: ${tracker.snapshot.error.detail}`,
      actions: [{ id: `tickets.refresh:${tracker.instance.id}`, label: 'Retry', scope: 'kind', tone: 'secondary' }] })
    else if (entry.error) sections.push({ kind: 'notice', tone: 'error', text: `${entry.project.name}: ${entry.error.detail}`,
      actions: [{ id: `tickets.refresh:${tracker.instance.id}`, label: 'Retry', scope: 'kind', tone: 'secondary' }] })
    sections.push(...ProjectSections.triageSections(input, name))
    if (filter.plan) sections.push({ kind: 'notice', tone: 'info', text: `Filtered to plan ${filter.plan.label}`,
      actions: [{ id: 'tickets.clearPlan', label: 'Show all tickets', scope: 'kind', tone: 'secondary' }] })
    sections.push({ kind: 'choices', id: 'state', label: 'State', display: 'chips', actionId: 'tickets.filterState', options: [
      { value: 'all', label: 'all', count: others.length, selected: filter.state === 'all' },
      ...offered.map((key) => ({ value: key, label: ProjectSections.filterLabelsConst[key], count: counts.get(key) ?? 0,
        selected: filter.state === key })),
    ] })
    if (caps.types) sections.push({ kind: 'choices', id: 'type', label: 'Type', display: 'menu', actionId: 'tickets.filterType',
      options: [{ value: 'all', label: 'Type: all', selected: filter.type === 'all' },
        ...caps.types.map((type) => ({ value: type.value, label: type.label, selected: filter.type === type.value }))] })
    if (caps.priority) sections.push({ kind: 'choices', id: 'priority', label: 'Priority', display: 'menu', actionId: 'tickets.filterPriority',
      options: [{ value: 'all', label: 'Priority: all', selected: filter.priority === 'all' },
        ...caps.priority.values.map((value) => ({ value, label: value, selected: filter.priority === value }))] })
    sections.push({ kind: 'search', actionId: 'tickets.search', value: filter.search, placeholder: 'Filter by text or #number…' })
    const absent: SnapinCell = { text: '—' }
    sections.push({ kind: 'table', columns: [
      { id: 'number', label: '#', align: 'end' }, { id: 'priority', label: 'Prio', align: 'start' }, { id: 'type', label: 'Type', align: 'start' },
      { id: 'title', label: 'Title', align: 'start' }, { id: 'state', label: 'State', align: 'start' }, { id: 'stage', label: 'Stage', align: 'start' },
      { id: 'session', label: 'Session', align: 'start' },
    ], rows: shown.map(({ ticket, group, item, state }): SnapinTableRow => ({
      key: ticket.ref.ticket, selectable: !group, actions: [],
      cells: {
        number: { text: ticket.number === null ? ticket.displayRef : String(ticket.number) },
        priority: ticket.priority === null ? absent : { text: ticket.priority,
          ...(caps.priority?.high.includes(ticket.priority) ? { tone: 'attention' as const } : {}) },
        type: ticket.type === null ? absent : { text: ticket.type },
        title: { text: ticket.title },
        state: { ...ProjectSections.stateText(ticket, state, input.tracker), chip: true },
        stage: ticket.stage === null ? absent : { text: TicketGroups.levelLabel(ticket.stage), chip: true },
        session: group && group.stage === 'work' ? ProjectSections.sessionCell(group, item, input) : absent,
      } })),
    actions: [
      { id: 'tickets.solve', label: 'Solve as one session…', scope: 'selection', tone: 'primary' },
      { id: 'tickets.estimate', label: 'Estimate level (LLM)', scope: 'selection', tone: 'secondary' },
    ],
    selectionLabel: 'number', empty: entry.tickets.length ? 'No ticket matches the filters' : 'No open tickets',
    footnote: caps.priority ? 'Sorted by priority, then number' : 'Sorted by number' })
    sections.push(...WorkSections.of({ name, groups: workGroups, items: input.items, limit: input.limit, sessionNumber: input.sessionNumber }))
    return sections
  }

  /** The notice of a scope whose tracker project is no longer bound, with the way back. */
  static gone(): SnapinSection[] {
    return [{ kind: 'notice', tone: 'warning', text: 'This project is no longer bound',
      actions: [ProjectSections.backConst] }]
  }

  /** `#42` matches number 42 only; any other text matches titles, letter case ignored. */
  static matches(ticket: TrackerTicket, filter: Pick<ProjectFilter, 'type' | 'priority' | 'search' | 'plan'>, group?: Pick<TicketGroup, 'planKey'>): boolean {
    if (filter.plan && !ProjectSections.matchesPlan(ticket, filter.plan.key, group)) return false
    if (filter.type !== 'all' && ticket.type !== filter.type) return false
    if (filter.priority !== 'all' && ticket.priority !== filter.priority) return false
    const text = filter.search.trim()
    if (text === '') return true
    const number = /^#(\d+)$/.exec(text)
    if (number) return ticket.number === Number(number[1])
    return ticket.title.toLowerCase().includes(text.toLowerCase())
  }

  private static matchesPlan(ticket: TrackerTicket, planKey: string, group?: Pick<TicketGroup, 'planKey'>): boolean {
    if (group?.planKey === planKey) return true
    const path = ticket.planPath ?? (ticket.body === undefined ? undefined : WorkSpecBlock.parse(ticket.body).spec.plan?.path)
    return path !== undefined && SessionTreeHierarchy.planKeyOf(ticket.ref, path) === planKey
  }

  /** By the tracker's priority order (unknown last), then by number. */
  static sorted(tickets: readonly TrackerTicket[], priorities: readonly string[] | null): TrackerTicket[] {
    const rank = (ticket: TrackerTicket) => {
      const index = priorities && ticket.priority !== null ? priorities.indexOf(ticket.priority) : -1
      return index < 0 ? Number.MAX_SAFE_INTEGER : index
    }
    return [...tickets].sort((a, b) => rank(a) - rank(b) || (a.number ?? Number.MAX_SAFE_INTEGER) - (b.number ?? Number.MAX_SAFE_INTEGER)
      || a.displayRef.localeCompare(b.displayRef))
  }

  /** A blocker named as the tracker lists it: its number inside the same project, else its full reference. */
  static blockerText(blocker: TicketRef, ticket: TrackerTicket, tracker: Pick<OverviewTracker, 'snapshot'>): string {
    for (const project of tracker.snapshot?.projects ?? []) {
      const found = project.tickets.find((entry) => TicketGroups.sameRef(entry.ref, blocker))
      if (found) return found.ref.project === ticket.ref.project && found.number !== null ? `#${found.number}` : found.displayRef
    }
    return 'an unlisted ticket'
  }

  static stateText(ticket: TrackerTicket, state: TicketState, tracker: Pick<OverviewTracker, 'snapshot'>): { text: string; tone: SnapinTone } {
    switch (state) {
      case 'ready': return { text: 'ready', tone: 'done' }
      case 'blocked': return { text: `blocked by ${ticket.blockedBy.map((blocker) => ProjectSections.blockerText(blocker, ticket, tracker)).join(', ')}`,
        tone: 'error' }
      case 'waiting': return { text: `waiting/${ticket.waiting}`, tone: 'attention' }
      case 'queued': return { text: 'queued', tone: 'neutral' }
      case 'in-session': return { text: 'in session', tone: 'active' }
      case 'proposed': return { text: 'proposed', tone: 'neutral' }
      case 'accepted': return { text: 'accepted', tone: 'neutral' }
      case 'not-ready': return { text: 'not ready', tone: 'attention' }
      default: throw new Error(`Unknown ticket state ${String(state satisfies never)}`)
    }
  }

  private static sessionCell(group: TicketGroup, item: SnapinItemView | undefined, input: ProjectInput): SnapinCell {
    const state = TicketStates.group(group, item, input.groups, input.items)
    const number = item?.sessionId ? input.sessionNumber(item.sessionId) : null
    const short = WorkSections.shortText(state)
    return { text: number ? `${number} · ${short}` : short, chip: true, tone: WorkSections.tone(state),
      ...(item?.attemptId ? { press: { actionId: 'shared.openWorker', itemKeys: [group.key] } } : {}) }
  }

  private static detail(input: ProjectInput, name: string): string {
    const by = (() => {
      switch (input.binding.by) {
        case 'url': return 'bound by SVN URL'
        case 'mount': return 'bound by svn:externals mount'
        case 'above': return 'bound by SVN URL above'
        case 'manual': return `bound by hand to ${name}`
        default: throw new Error(`Unknown binding ${String(input.binding.by satisfies never)}`)
      }
    })()
    const updated = input.tracker.fetching ? 'updating…' : input.entry.fetchedAt > 0
      ? `updated ${Math.max(0, Math.floor((input.now - input.entry.fetchedAt) / 60_000))} min ago` : 'not loaded yet'
    return `${input.tracker.instance.label} ${input.entry.project.name} · ${input.entry.tickets.length} open · ${by} · ${updated}`
  }

  private static triageSections(input: ProjectInput, name: string): SnapinSection[] {
    const sections: SnapinSection[] = []
    const run = input.triageRun ?? null
    if (run !== null) {
      switch (run.state) {
        case 'running':
          sections.push({
            kind: 'progress',
            title: `Triage running · ${ProjectSections.profileLabel(run.profile)} · ${run.ticketCount} ticket${run.ticketCount === 1 ? '' : 's'}`,
            startedAt: run.startedAt,
            deadlineAt: run.deadlineAt,
            rows: [{ label: 'Note', value: 'Tab may be closed' }],
            actions: [{ id: 'tickets.cancelTriage', label: 'Cancel', scope: 'kind', tone: 'danger' }],
          })
          return sections
        case 'failed':
          sections.push({
            kind: 'notice',
            tone: 'error',
            text: run.error ? `Triage failed: ${run.error}` : 'Triage failed',
            actions: [
              { id: 'tickets.triageRaw', label: 'Show raw output', scope: 'kind', tone: 'secondary' },
              { id: 'tickets.triage', label: 'Run again', scope: 'kind', tone: 'primary' },
            ],
          })
          break
        case 'interrupted':
          sections.push({
            kind: 'notice',
            tone: 'warning',
            text: run.error ?? 'Interrupted, run again',
            actions: [{ id: 'tickets.triage', label: 'Run again', scope: 'kind', tone: 'primary' }],
          })
          break
        case 'done':
        case 'cancelled':
          break
        default: throw new Error(`Unknown triage run state ${String(run.state satisfies never)}`)
      }
    }
    const proposal = input.proposal ?? null
    if (proposal !== null) {
      const placed = ProjectSections.placedCountOf(proposal, run)
      sections.push({
        kind: 'notice',
        tone: 'info',
        text: `${proposal.groups.length} group${proposal.groups.length === 1 ? '' : 's'} · ${proposal.notReady.length} not ready · ${placed} of ${proposal.inputCount} tickets placed`,
        actions: [{
          id: 'tickets.openProposal',
          label: 'Open proposal',
          scope: 'kind',
          tone: 'primary',
          opens: { scope: ProjectSections.proposalScope(input.scope), title: `${name} triage proposal` },
        }],
      })
    }
    return sections
  }

  /** Counts only tickets placed from this run (excluding locked groups preserved from earlier runs), never exceeding `proposal.inputCount`. */
  private static placedCountOf(proposal: TriageProposal, run: TriageRun | null): number {
    const active = proposal.groups.filter((group) => group.state !== 'rejected')
    if (run !== null && run.proposalId === proposal.id && run.ticketKeys.length > 0) {
      const runKeys = new Set(run.ticketKeys)
      const placed = new Set<string>()
      for (const group of active)
        for (const member of group.tickets) if (runKeys.has(member.ref.ticket)) placed.add(member.ref.ticket)
      for (const entry of proposal.notReady) if (runKeys.has(entry.ticket.ref.ticket)) placed.add(entry.ticket.ref.ticket)
      return Math.min(proposal.inputCount, placed.size)
    }
    const activeCount = active.reduce((sum, group) => sum + group.tickets.length, 0) + proposal.notReady.length
    if (activeCount <= proposal.inputCount) return activeCount
    const proposedCount = active.filter((group) => group.state === 'proposed')
      .reduce((sum, group) => sum + group.tickets.length, 0) + proposal.notReady.length
    return Math.min(proposal.inputCount, proposedCount > 0 ? proposedCount : activeCount)
  }

}
