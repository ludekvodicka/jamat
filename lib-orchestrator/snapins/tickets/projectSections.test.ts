import { describe, expect, it } from 'vitest'

import type { SnapinItemView, SnapinSection } from '../snapinsApi.types'
import type { OverviewTracker, SnapshotProject } from './overviewSections'
import { ProjectSections, type ProjectFilter, type ProjectInput } from './projectSections'
import type { TicketGroup } from './ticketGroups'
import { Proposals, type TriageProposal, type TriageRun } from './triage/triageSchema'
import type { TrackerCapabilities, TrackerKind, TrackerTicket } from './trackers/ticketTracker.types'

const ticket = (number: number, extra: Partial<TrackerTicket> = {}): TrackerTicket => ({
  ref: { tracker: 'fake-1', project: 'o/jamat', ticket: String(number) }, displayRef: `o/jamat#${number}`, url: `https://tracker.test/${number}`,
  number, title: `Ticket ${number}`, state: 'open', priority: null, type: null, labels: [], waiting: null, stage: null, blockedBy: [],
  assignee: null, authorId: null, createdAt: 0, updatedAt: 0, ...extra })
const ranked: TrackerCapabilities = { priority: { values: ['critical', 'high', 'normal', 'low'], high: ['critical', 'high'] },
  types: [{ value: 'bug', label: 'Bug', summary: true }], waiting: true, dependencies: 'read', write: { stage: false, comment: false, assign: false, close: false } }
const plain: TrackerCapabilities = { priority: null, types: null, waiting: false, dependencies: 'none', write: { stage: false, comment: false, assign: false, close: false } }

function input(tickets: TrackerTicket[], extra: { caps?: TrackerCapabilities; filter?: Partial<ProjectFilter>; groups?: TicketGroup[];
  items?: SnapinItemView[]; triageRun?: TriageRun | null; proposal?: TriageProposal | null } = {}): ProjectInput {
  const entry: SnapshotProject = { project: { key: 'o/jamat', name: 'o/jamat', url: 'https://tracker.test/o/jamat', locators: [] },
    fetchedAt: 1_000_000 - 3 * 60_000, totalOpen: tickets.length, tickets, error: null }
  const tracker: OverviewTracker = { instance: { id: 'fake-1', kind: 'fake', label: 'Fake', fields: {}, rule: { kind: 'all' }, writeTriage: false,
    assignOnStart: false }, kind: { kind: 'fake', title: 'Fake', capabilities: extra.caps ?? ranked } as TrackerKind,
  snapshot: { schemaVersion: 1, tracker: 'fake-1', fetchedAt: entry.fetchedAt, error: null, me: null, projects: [entry] }, fetching: false, projects: [] }
  return { now: 1_000_000, scope: 'project:aaaaaaaaaaaa', tracker, entry,
    binding: { state: 'bound', by: 'url', target: { categoryId: 'apps', categoryPath: '/catalog', projectPath: '/catalog/Jamat', url: null }, directory: '/catalog/Jamat' },
    filter: { ...ProjectSections.emptyFilter(), ...extra.filter }, groups: extra.groups ?? [], items: extra.items ?? [], limit: 4,
    triageRun: extra.triageRun, proposal: extra.proposal,
    sessionNumber: (sessionId) => sessionId === 's1' ? '233-i42' : null }
}
const table = (sections: SnapinSection[], title?: string) => sections.find((section): section is Extract<SnapinSection, { kind: 'table' }> =>
  section.kind === 'table' && section.title === title)!
const chips = (sections: SnapinSection[]) => (sections.find((section) => section.kind === 'choices' && section.id === 'state') as
  Extract<SnapinSection, { kind: 'choices' }>).options.map((option) => [option.value, option.count, option.selected])
const column = (sections: SnapinSection[], id: string) => table(sections).rows.map((row) => row.cells[id].text)

describe('ProjectSections', () => {
  it('draws the header, the state chip of each row and the stage', () => {
    const sections = ProjectSections.of(input([ticket(30, { waiting: 'user' }), ticket(41, { blockedBy: [ticket(51).ref] }),
      ticket(42, { stage: 'plan' }), ticket(51), ticket(77, { stage: 'plan-coop' })]))
    expect(sections[0]).toMatchObject({ kind: 'header', title: 'Jamat', back: { label: 'Tickets overview', opens: { scope: null } },
      detail: 'Fake o/jamat · 5 open · bound by SVN URL · updated 3 min ago',
      actions: [{ id: 'tickets.triage', label: 'Use LLM to decide…' }, { id: 'tickets.refresh:fake-1', label: '⟳' }] })
    expect(column(sections, 'state')).toEqual(['waiting/user', 'blocked by #51', 'ready', 'ready', 'ready'])
    expect(column(sections, 'stage')).toEqual(['—', '—', 'plan', '—', 'plan coop'])
    expect(table(sections).actions).toEqual([
      { id: 'tickets.solve', label: 'Solve as one session…', scope: 'selection', tone: 'primary' },
      { id: 'tickets.estimate', label: 'Estimate level (LLM)', scope: 'selection', tone: 'secondary' },
    ])
    expect(table(sections).rows.every((row) => row.selectable)).toBe(true)
  })

  it('names a binding found above the tracker project in the header', () => {
    const above = { ...input([ticket(1)]), binding: { state: 'bound' as const, by: 'above' as const,
      target: { categoryId: 'apps', categoryPath: '/catalog', projectPath: '/catalog/Mirabia', url: null }, directory: '/catalog/Mirabia/Srv' } }
    expect(ProjectSections.of(above)[0]).toMatchObject({ detail: 'Fake o/jamat · 1 open · bound by SVN URL above · updated 3 min ago' })
  })

  it('counts each state chip over the rows the other filters leave, and filters by the chosen state', () => {
    const tickets = [...Array.from({ length: 41 }, (_, index) => ticket(index + 1)),
      ...[60, 61, 62].map((number) => ticket(number, { blockedBy: [ticket(1).ref] })),
      ...[70, 71, 72].map((number) => ticket(number, { waiting: 'user' }))]
    const all = ProjectSections.of(input(tickets))
    expect(chips(all)).toEqual([['all', 47, true], ['ready', 41, false], ['blocked', 3, false], ['waiting', 3, false], ['session', 0, false]])
    const blocked = ProjectSections.of(input(tickets, { filter: { state: 'blocked' } }))
    expect(table(blocked).rows).toHaveLength(3)
    expect(chips(blocked).map(([value, count]) => [value, count])).toEqual(chips(all).map(([value, count]) => [value, count]))
  })

  it('matches #42 to number 42 only and other text to titles without letter case', () => {
    const tickets = [ticket(42, { title: 'Checkout' }), ticket(4, { title: 'Ticket #42 follow-up' }), ticket(5, { title: 'Background WorkTree removal' })]
    expect(column(ProjectSections.of(input(tickets, { filter: { search: '#42' } })), 'number')).toEqual(['42'])
    expect(column(ProjectSections.of(input(tickets, { filter: { search: 'worktree' } })), 'number')).toEqual(['5'])
  })

  it('sorts by the tracker priority order, then number, and leaves out priority where the tracker has none', () => {
    const tickets = [ticket(9, { priority: 'normal' }), ticket(3, { priority: 'low' }), ticket(8, { priority: 'high' }), ticket(2, { priority: 'high' })]
    const sections = ProjectSections.of(input(tickets))
    expect(column(sections, 'number')).toEqual(['2', '8', '9', '3'])
    expect(sections.some((section) => section.kind === 'choices' && section.id === 'priority')).toBe(true)
    const bare = ProjectSections.of(input([ticket(9), ticket(3)], { caps: plain }))
    expect(column(bare, 'number')).toEqual(['3', '9'])
    expect(column(bare, 'priority')).toEqual(['—', '—'])
    expect(bare.some((section) => section.kind === 'choices' && (section.id === 'priority' || section.id === 'type'))).toBe(false)
    expect(chips(bare).map(([value]) => value)).toEqual(['all', 'ready', 'session'])
  })

  it('marks the tickets of a group in Work with its session and keeps them out of the selection', () => {
    const group: TicketGroup = { key: 'tickets:0123456789abcdef', binding: 'project:aaaaaaaaaaaa', target: { categoryId: 'apps', projectPath: '/catalog/Jamat' },
      title: 'Ticket 42', level: 'implement', workStage: 'implement', depth: 'standard', mode: 'wt', position: 1, after: [], origin: 'manual', stage: 'work', confirmed: [], writeBack: {},
      assigned: [], closed: 0, members: [42, 48].map((number) => ({ ref: ticket(number).ref, displayRef: `o/jamat#${number}`, url: '', number,
        title: `Ticket ${number}` })) }
    const item: SnapinItemView = { key: group.key, title: group.title, state: 'working', tone: 'active', selectable: true, actions: [],
      phase: 'working', sessionId: 's1', attemptId: 'a1' }
    const sections = ProjectSections.of(input([ticket(42), ticket(46), ticket(48)], { groups: [group], items: [item] }))
    const rows = table(sections).rows
    expect(rows.map((row) => [row.key, row.selectable, row.cells.session.text, row.cells.state.text])).toEqual([
      ['42', false, '233-i42 · running', 'in session'], ['46', true, '—', 'ready'], ['48', false, '233-i42 · running', 'in session']])
    expect(rows[0].cells.session.press).toEqual({ actionId: 'shared.openWorker', itemKeys: [group.key] })
    expect(chips(sections)).toContainEqual(['session', 2, false])
    expect(table(sections, 'Work · Jamat')).toMatchObject({ detail: 'limit 4 · 1 running · 0 waiting for you',
      rows: [{ key: group.key, cells: { tickets: { text: '#42, #48' }, state: { text: 'running · 233-i42' } } }] })
  })

  it('says a scope whose project is no longer bound, with the way back', () => {
    expect(ProjectSections.gone()).toEqual([{ kind: 'notice', tone: 'warning', text: 'This project is no longer bound',
      actions: [{ id: 'tickets.overview', label: 'Tickets overview', scope: 'kind', tone: 'secondary', opens: { scope: null, title: 'Tickets' } }] }])
  })

  it('excludes locked accepted groups from earlier runs when counting placed tickets in the triage done notice (D9)', () => {
    const t1 = ticket(1)
    const t2 = ticket(2)
    const t3 = ticket(3)
    const base = Proposals.of({
      id: 'p-rerun', binding: 'project:aaaaaaaaaaaa', tracker: 'fake-1', project: 'o/jamat', createdAt: 900_000,
      profile: 'codex', model: null, tickets: [t3], defaultMode: { mode: 'wt', rule: 'SVN' },
      output: { groups: [{ id: 'g3', title: 'New group', tickets: ['3'], level: 'implement', after: [], modeHint: null, modeReason: '', reason: 'new' }], notReady: [] },
    })
    const locked = Proposals.of({
      id: 'p-old', binding: 'project:aaaaaaaaaaaa', tracker: 'fake-1', project: 'o/jamat', createdAt: 800_000,
      profile: 'claude', model: null, tickets: [t1, t2], defaultMode: { mode: 'wt', rule: 'SVN' },
      output: {
        groups: [
          { id: 'g1', title: 'Locked 1', tickets: ['1'], level: 'implement', after: [], modeHint: null, modeReason: '', reason: 'old 1' },
          { id: 'g2', title: 'Locked 2', tickets: ['2'], level: 'plan', after: [], modeHint: null, modeReason: '', reason: 'old 2' },
        ],
        notReady: [],
      },
    })
    const merged: TriageProposal = {
      ...base,
      groups: [
        { ...locked.groups[0]!, state: 'accepted', groupKey: 'tickets:k1', position: 1 },
        { ...locked.groups[1]!, state: 'accepted', groupKey: 'tickets:k2', position: 2 },
        { ...base.groups[0]!, position: 3 },
      ],
    }
    const run: TriageRun = {
      id: 'r-rerun', binding: 'project:aaaaaaaaaaaa', tracker: 'fake-1', project: 'o/jamat', profile: 'codex', model: null,
      ticketKeys: ['3'], ticketCount: 1, startedAt: 890_000, deadlineAt: 1_490_000, endedAt: 900_000, state: 'done', proposalId: 'p-rerun',
    }
    const noticeOf = (sections: SnapinSection[]) => sections.find((section): section is Extract<SnapinSection, { kind: 'notice' }> =>
      section.kind === 'notice' && section.text.includes('tickets placed'))!

    expect(noticeOf(ProjectSections.of(input([t1, t2, t3], { triageRun: run, proposal: merged }))).text)
      .toBe('3 groups · 0 not ready · 1 of 1 tickets placed')
    // Even if the new group is also accepted or run metadata is absent, placed never exceeds inputCount.
    const allAccepted: TriageProposal = { ...merged, groups: merged.groups.map((group) => ({ ...group, state: 'accepted' })) }
    expect(noticeOf(ProjectSections.of(input([t1, t2, t3], { triageRun: run, proposal: allAccepted }))).text)
      .toBe('3 groups · 0 not ready · 1 of 1 tickets placed')
    expect(noticeOf(ProjectSections.of(input([t1, t2, t3], { proposal: merged }))).text)
      .toBe('3 groups · 0 not ready · 1 of 1 tickets placed')
  })

  it('filters tickets and Work groups to one plan and offers Show all tickets to clear it', () => {
    const planKey = 'fake-1/o/jamat:.aidocs/plans/feature.md'
    const planGroup: TicketGroup = { key: 'tickets:1111111111111111', binding: 'project:aaaaaaaaaaaa', target: { categoryId: 'apps', projectPath: '/catalog/Jamat' },
      title: 'Grouped plan ticket', level: 'implement', workStage: 'implement', depth: 'standard', mode: 'wt', position: 1, after: [], origin: 'manual', stage: 'work', confirmed: [], writeBack: {},
      assigned: [], closed: 0, planKey, members: [{ ref: ticket(10).ref, displayRef: 'o/jamat#10', url: '', number: 10, title: 'Ticket 10' }] }
    const otherGroup: TicketGroup = { ...planGroup, key: 'tickets:2222222222222222', title: 'Other work', planKey: 'fake-1/o/jamat:.aidocs/plans/other.md',
      members: [{ ref: ticket(30).ref, displayRef: 'o/jamat#30', url: '', number: 30, title: 'Ticket 30' }] }
    const sections = ProjectSections.of(input(
      [ticket(10), ticket(20, { planPath: '.aidocs/plans/feature.md' }), ticket(30, { planPath: '.aidocs/plans/other.md' }), ticket(40)],
      { groups: [planGroup, otherGroup], filter: { plan: { key: planKey, path: '.aidocs/plans/feature.md', label: 'feature' } } },
    ))
    const notice = sections.find((section): section is Extract<SnapinSection, { kind: 'notice' }> =>
      section.kind === 'notice' && section.text === 'Filtered to plan feature')
    expect(notice).toEqual({ kind: 'notice', tone: 'info', text: 'Filtered to plan feature',
      actions: [{ id: 'tickets.clearPlan', label: 'Show all tickets', scope: 'kind', tone: 'secondary' }] })
    expect(column(sections, 'number')).toEqual(['10', '20'])
    expect(table(sections, 'Work · Jamat').rows.map((row) => row.key)).toEqual([planGroup.key])
  })
})
