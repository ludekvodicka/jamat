import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { SvnResult } from '../../svn/svn.types'
import type { SessionsSnapshot } from '../../sessionManager/sessionManagerApi.types'
import type { SnapinCard, SnapinItemView, SnapinSection, SnapinsSettings } from '../snapinsApi.types'
import type { SnapinContext } from '../shared/snapinContract'
import { SnapinsManager } from '../snapinsManager'
import { OverviewSections } from './overviewSections'
import { ProjectSections } from './projectSections'
import { TicketGroups } from './ticketGroups'
import { TicketProposals } from './ticketProposals'
import { TicketsSettingsSchema, type TicketsSettings } from './ticketsSettings'
import { TicketsSnapin } from './ticketsSnapin'
import { TicketsTestFixtures } from './ticketsTestFixtures'
import { TicketsStore } from './ticketsStore'
import type { TrackerKind, TrackerListing, TrackerResult, TrackerTicket } from './trackers/ticketTracker.types'
import { TrackerRegistry } from './trackers/trackerRegistry'
import type { TriageRunAnswer, TriageRunner, TriageRunRequest } from './triage/triageRunner'
import { Proposals, type TriageOutput } from './triage/triageSchema'

const svnRoot = 'http://svn.test/svn/applications'

function ticket(number: number, extra: Partial<TrackerTicket> = {}): TrackerTicket {
  return {
    ref: { tracker: 'fake-1', project: 'o/jamat', ticket: String(number) },
    displayRef: `o/jamat#${number}`,
    url: `https://tracker.test/o/jamat/${number}`,
    number,
    title: `Ticket ${number}`,
    state: 'open',
    priority: 'normal',
    type: 'bug',
    labels: [],
    waiting: null,
    stage: null,
    blockedBy: [],
    assignee: null,
    authorId: null,
    createdAt: 100,
    updatedAt: 200,
    ...extra,
  }
}

describe('TicketProposals, ProposalSections and U17 workflow', () => {
  let directory: string
  let now: number
  let tickets: TrackerTicket[]
  let views: SnapinItemView[]
  let settings: TicketsSettings
  let ctx: SnapinContext
  const report = vi.fn()
  const made: TicketsSnapin[] = []
  const projectScope = OverviewSections.projectScope('fake-1', 'o/jamat')
  const proposalScope = ProjectSections.proposalScope(projectScope)

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'ticket-proposals-'))
    now = new Date(2026, 11, 5, 10, 42, 0).getTime()
    tickets = []
    views = []
    settings = {
      ...TicketsSettingsSchema.empty(),
      trackers: [{ id: 'fake-1', kind: 'fake', label: 'Fake', fields: {}, rule: { kind: 'all' }, writeTriage: false, assignOnStart: false }],
    }
    const snapshot: SessionsSnapshot = {
      revision: 0, reconciled: true, sessions: [], categories: [], orphans: [],
      host: { presence: 'running', hostVersion: null, hostInstanceId: null, liveCount: 0, lastStartError: null },
    }
    ctx = {
      sessions: {
        snapshot: () => snapshot,
        versioningMode: () => 'checkpoints',
        openTerminal: vi.fn(),
        createSession: vi.fn(),
        worktreeResults: vi.fn(async () => ({ ok: true as const, value: { results: [] } })),
        acknowledgeWorktreeResult: vi.fn(), seedCommitActions: vi.fn(),
      },
      log: vi.fn(),
      now: () => now,
      changed: vi.fn(),
      invalidate: vi.fn(),
      startNow: vi.fn(),
      items: () => views,
      svn: {
        urlOf: async (): Promise<SvnResult<string>> => ({ ok: true, value: `${svnRoot}/Jamat` }),
        listAtHead: async () => ({ ok: true, value: [] }),
        changedNames: async () => ({ ok: true, value: [] }),
        externals: async () => ({ ok: true, value: [] }),
      },
      projects: { projects: async () => [{ categoryId: 'apps', categoryPath: '/catalog', projectPath: '/catalog/Jamat' }] },
    }
    report.mockClear()
  })

  afterEach(async () => {
    await TicketsTestFixtures.stopped(made)
    await rm(directory, { recursive: true, force: true })
  })

  function fakeKind(): TrackerKind {
    return {
      kind: 'fake', title: 'Fake', rules: ['all'], fields: [],
      capabilities: {
        priority: { values: ['high', 'normal'], high: ['high'] },
        types: [{ value: 'bug', label: 'Bug', summary: true }],
        waiting: true, dependencies: 'read',
        write: { stage: false, comment: false, assign: false, close: false },
      },
      defaults: { rule: { kind: 'all' }, writeTriage: false, assignOnStart: false, fields: {} },
      validate: () => null,
      detect: async () => null,
      refOf: async () => null,
      open: () => ({
        whoami: async () => ({ ok: true, value: { id: '1', label: 'Me' } }),
        list: async (): Promise<TrackerResult<TrackerListing>> => ({
          ok: true,
          value: {
            projects: [{
              project: { key: 'o/jamat', name: 'o/jamat', url: 'https://tracker.test/o/jamat', locators: [{ kind: 'svn', url: `${svnRoot}/Jamat` }] },
              totalOpen: tickets.length,
              tickets: structuredClone(tickets),
            }],
          },
        }),
        read: async (refs) => ({
          ok: true,
          value: refs.map((ref) => tickets.find((t) => t.ref.ticket === ref.ticket)!).filter(Boolean),
        }),
        setStage: async () => ({ ok: true, value: { label: '' } }),
        upsertMarkedComment: async () => ({ ok: true, value: undefined }),
        assign: async () => ({ ok: true, value: undefined }),
        close: async () => ({ ok: true, value: { alreadyClosed: false } }),
        labelUsage: async () => ({ ok: true, value: [] }),
        relabel: async () => ({ ok: true, value: undefined }),
      }),
    }
  }

  async function seed(output: TriageOutput, runner?: TriageRunner): Promise<TicketsSnapin> {
    const snapin = new TicketsSnapin({
      directory,
      trackers: new TrackerRegistry([fakeKind()]),
      triage: runner,
      readDocs: async () => ({ claudeMd: null, readmeMd: null }),
      report,
      settings: { read: () => structuredClone(settings), save: () => ({ ok: true }) },
    })
    made.push(snapin)
    await snapin.press(ctx, {}, { actionId: 'tickets.refresh', scope: null, itemKeys: [] })
    await TicketsTestFixtures.fetched(snapin)
    const proposal = Proposals.of({
      id: 'p1',
      binding: projectScope,
      tracker: 'fake-1',
      project: 'o/jamat',
      createdAt: now,
      profile: 'claude',
      model: null,
      output,
      tickets,
      defaultMode: { mode: 'wt', rule: 'the project supports SVN worktrees' },
    })
    await snapin['runtime']!.store.update((doc) => ({ ...doc, proposals: [proposal] }))
    return snapin
  }

  const proposalView = (snapin: TicketsSnapin) => snapin.sections(ctx, {}, { scope: proposalScope, items: [], limit: 4 })
  const projectView = (snapin: TicketsSnapin) => snapin.sections(ctx, {}, { scope: projectScope, items: views, limit: 4 })
  const cardsOf = (sections: SnapinSection[]): Extract<SnapinSection, { kind: 'cards' }> =>
    sections.find((section): section is Extract<SnapinSection, { kind: 'cards' }> => section.kind === 'cards')!
  const cardByKey = (sections: SnapinSection[], key: string): SnapinCard =>
    cardsOf(sections).cards.find((card) => card.key === key)!
  const workTable = (sections: SnapinSection[]) =>
    sections.find((section): section is Extract<SnapinSection, { kind: 'table' }> => section.kind === 'table' && section.title === 'Work · Jamat')

  it('lists no item on Accept, enqueues only implement groups on Queue accepted, and shows Start on plan groups', async () => {
    tickets = [ticket(42), ticket(48), ticket(52)]
    const snapin = await seed({
      groups: [
        { id: 'g1', title: 'Quick fix', tickets: ['42'], level: 'implement', after: [], modeHint: 'wt', modeReason: 'clean', reason: 'small fix' },
        { id: 'g2', title: 'Contract change', tickets: ['48', '52'], level: 'plan-coop', after: [], modeHint: null, modeReason: '', reason: 'needs review' },
      ],
      notReady: [],
    })

    // Project header shows Proposal (2 groups) and Proposal tab shows header with counts.
    const projHeader = (await projectView(snapin))[0]
    expect(projHeader).toMatchObject({
      kind: 'header',
      actions: expect.arrayContaining([expect.objectContaining({ id: 'tickets.openProposal', label: 'Proposal (2 groups)' })]),
    })
    const propSections = await proposalView(snapin)
    expect(propSections[0]).toMatchObject({
      kind: 'header',
      title: 'Proposal · Jamat',
      detail: 'Claude · 2026-12-05 10:42 · 3 tickets → 2 groups, 0 not ready',
    })

    // Accept both groups -> lists no snap-in items yet and queues nothing.
    expect(await snapin.press(ctx, {}, { actionId: 'tickets.proposalAccept', scope: proposalScope, itemKeys: ['g1'] })).toEqual({ kind: 'done' })
    expect(await snapin.press(ctx, {}, { actionId: 'tickets.proposalAccept', scope: proposalScope, itemKeys: ['g2'] })).toEqual({ kind: 'done' })
    expect(await snapin.list(ctx)).toEqual({ ok: true, items: [] })

    // Queue accepted moves both to Work and answers enqueue with the implement group's key only.
    const queued = await snapin.press(ctx, {}, { actionId: 'tickets.proposalQueue', scope: proposalScope, itemKeys: [] })
    const g1Key = TicketGroups.keyOf('fake-1', [tickets[0]!.ref])
    const g2Key = TicketGroups.keyOf('fake-1', [tickets[1]!.ref, tickets[2]!.ref])
    expect(queued).toEqual({ kind: 'done', enqueue: [g1Key] })

    const listed = await snapin.list(ctx)
    expect(listed.ok && listed.items.map((item) => item.key)).toEqual([g1Key, g2Key])
    views = [
      { key: g1Key, title: 'Quick fix', state: 'queued', tone: 'neutral', selectable: true, actions: [], scope: projectScope, phase: 'queued' },
      { key: g2Key, title: 'Contract change', state: 'ready', tone: 'neutral', selectable: true, actions: [], scope: projectScope, phase: 'ready' },
    ]
    const work = workTable(await projectView(snapin))!
    expect(work.rows[0]).toMatchObject({ key: g1Key, cells: { state: { text: 'queued' } } })
    expect(work.rows[1]).toMatchObject({
      key: g2Key,
      cells: { state: { text: 'ready to start' } },
      actions: [{ id: 'shared.solveSelected', label: 'Start', scope: 'item', tone: 'primary' }],
    })
  })

  it('hides Start and shows waits for group 1 on a dependent plan group until its predecessor completes', async () => {
    tickets = [ticket(42), ticket(52)]
    const snapin = await seed({
      groups: [
        { id: 'g1', title: 'Base', tickets: ['42'], level: 'plan', after: [], modeHint: null, modeReason: '', reason: 'first' },
        { id: 'g2', title: 'Follow-up', tickets: ['52'], level: 'plan-coop', after: ['g1'], modeHint: null, modeReason: '', reason: 'second' },
      ],
      notReady: [],
    })

    const initialSections = await proposalView(snapin)
    expect(cardByKey(initialSections, 'g2').badges).toContainEqual({ text: 'after 1', tone: 'active' })

    expect(await snapin.press(ctx, {}, { actionId: 'tickets.proposalAcceptAll', scope: proposalScope, itemKeys: [] })).toEqual({ kind: 'done' })
    expect(await snapin.press(ctx, {}, { actionId: 'tickets.proposalQueue', scope: proposalScope, itemKeys: [] })).toEqual({ kind: 'done' })

    const g1Key = TicketGroups.keyOf('fake-1', [tickets[0]!.ref])
    const g2Key = TicketGroups.keyOf('fake-1', [tickets[1]!.ref])
    const listed = await snapin.list(ctx)
    expect(listed.ok && listed.items.find((item) => item.key === g2Key)?.after).toEqual([g1Key])

    // While g1 has only an ended attempt (not completed), g2 shows waits for group 1 without Start.
    views = [
      { key: g1Key, title: 'Base', state: 'ended', tone: 'neutral', selectable: true, actions: [], scope: projectScope, phase: 'ended', attemptId: 'a1' },
      { key: g2Key, title: 'Follow-up', state: 'ready', tone: 'neutral', selectable: true, actions: [], scope: projectScope, phase: 'ready' },
    ]
    const waitingRow = workTable(await projectView(snapin))!.rows.find((row) => row.key === g2Key)!
    expect(waitingRow.cells.state.text).toBe('waits for group 1')
    expect(waitingRow.actions.some((action) => action.id === 'shared.solveSelected')).toBe(false)

    // Once g1 completes, g2 becomes ready to start with Start.
    views = [
      { key: g1Key, title: 'Base', state: 'done', tone: 'done', selectable: false, actions: [], scope: projectScope, phase: 'completed', attemptId: 'a1' },
      { key: g2Key, title: 'Follow-up', state: 'ready', tone: 'neutral', selectable: true, actions: [], scope: projectScope, phase: 'ready' },
    ]
    const readyRow = workTable(await projectView(snapin))!.rows.find((row) => row.key === g2Key)!
    expect(readyRow.cells.state.text).toBe('ready to start')
    expect(readyRow.actions).toContainEqual({ id: 'shared.solveSelected', label: 'Start', scope: 'item', tone: 'primary' })
  })

  it('edits groups: moves a ticket to a new group marked edited by you, removes an emptied group, and shows level changes', async () => {
    tickets = [ticket(42), ticket(50), ticket(55)]
    const snapin = await seed({
      groups: [
        { id: 'g1', title: 'Group one', tickets: ['42', '50'], level: 'plan', after: [], modeHint: null, modeReason: '', reason: 'original llm reason' },
        { id: 'g2', title: 'Solo', tickets: ['55'], level: 'implement', after: ['g1'], modeHint: null, modeReason: '', reason: 'solo reason' },
      ],
      notReady: [],
    })

    // Level picker edit keeps originalReason and shows "Level changed by you: plan → implement".
    expect(await snapin.press(ctx, {}, { actionId: 'tickets.proposalLevel', scope: proposalScope, itemKeys: ['g1'], value: 'implement' }))
      .toEqual({ kind: 'done' })
    const afterLevel = cardByKey(await proposalView(snapin), 'g1')
    expect(afterLevel.badges).toContainEqual({ text: 'edited by you', tone: 'attention' })
    expect(afterLevel.lines.map((line) => line.text)).toContain('original llm reason')
    expect(afterLevel.lines.map((line) => line.text)).toContain('Level changed by you: plan → implement')

    // Edit form offers title, members (stay / other unlocked group / new / untriaged), position, after.
    const formAnswer = await snapin.press(ctx, {}, { actionId: 'tickets.proposalEdit', scope: proposalScope, itemKeys: ['g1'] })
    expect(formAnswer.kind).toBe('input')
    if (formAnswer.kind === 'input') {
      const members = formAnswer.form.fields.find((field) => field.id === 'members')
      expect(members?.kind).toBe('choicePerRow')
      if (members?.kind === 'choicePerRow')
        expect(members.options.map((option) => option.value)).toEqual(['stay', 'group:g2', 'new', 'untriaged'])
    }

    // Move #50 from g1 to a new group -> creates g3 marked "edited by you".
    expect(await snapin.press(ctx, {}, {
      actionId: 'tickets.proposalEdit', scope: proposalScope, itemKeys: ['g1'],
      value: { title: 'Group one edited', members: { '42': 'stay', '50': 'new' }, position: 1, after: [] },
    })).toEqual({ kind: 'done' })
    const afterSplit = cardsOf(await proposalView(snapin)).cards
    expect(afterSplit).toHaveLength(3)
    const created = afterSplit.find((card) => card.members.some((member) => member.text === '#50'))!
    expect(created.badges).toContainEqual({ text: 'edited by you', tone: 'attention' })

    // Move g2's sole ticket (#55) to untriaged -> empty g2 is removed.
    expect(await snapin.press(ctx, {}, {
      actionId: 'tickets.proposalEdit', scope: proposalScope, itemKeys: ['g2'],
      value: { title: 'Solo', members: { '55': 'untriaged' }, position: 2, after: [] },
    })).toEqual({ kind: 'done' })
    expect(cardsOf(await proposalView(snapin)).cards.map((card) => card.key)).not.toContain('g2')

    // Cyclic after is refused.
    expect(await snapin.press(ctx, {}, {
      actionId: 'tickets.proposalEdit', scope: proposalScope, itemKeys: ['g1'],
      value: { title: 'Group one edited', after: [created.key] },
    })).toEqual({ kind: 'done' })
    expect(await snapin.press(ctx, {}, {
      actionId: 'tickets.proposalEdit', scope: proposalScope, itemKeys: [created.key],
      value: { title: created.title, after: ['g1'] },
    })).toMatchObject({ kind: 'refused', code: 'invalid-value' })
  })

  it('detects outdated proposals: closed ticket leaves its group, changed updatedAt marks ticket, new open ticket counts as not triaged', async () => {
    tickets = [ticket(39), ticket(52, { updatedAt: 1_000 }), ticket(77, { updatedAt: 1_000 })]
    const snapin = await seed({
      groups: [
        { id: 'g1', title: 'Work', tickets: ['39', '52'], level: 'implement', after: [], modeHint: null, modeReason: '', reason: 'r1' },
        { id: 'g2', title: 'Other', tickets: ['77'], level: 'plan', after: [], modeHint: null, modeReason: '', reason: 'r2' },
      ],
      notReady: [],
    })

    // Fresh proposal has no Outdated banner.
    expect((await proposalView(snapin)).some((section) => section.kind === 'notice' && section.text.startsWith('Outdated:'))).toBe(false)

    // #39 closes, #52 and #77 change updatedAt, and #99 opens.
    tickets = [ticket(52, { updatedAt: 2_000 }), ticket(77, { updatedAt: 2_000 }), ticket(99, { updatedAt: 3_000 })]
    await snapin.press(ctx, {}, { actionId: 'tickets.refresh', scope: null, itemKeys: [] })
    await TicketsTestFixtures.fetched(snapin)

    const propSections = await proposalView(snapin)
    const banner = propSections.find((section): section is Extract<SnapinSection, { kind: 'notice' }> => section.kind === 'notice')!
    expect(banner.text).toBe('Outdated: #39 closed and left its group · #52 and #77 changed since 10:42 · 1 new ticket not triaged')
    expect(banner.actions).toEqual([{ id: 'tickets.proposalRerun', label: 'Re-run unaccepted', scope: 'kind', tone: 'secondary' }])

    // #39 left g1; #52 is marked changed.
    expect(cardByKey(propSections, 'g1').members).toEqual([{ text: '#52 (changed)', tone: 'attention' }])
    expect(cardByKey(propSections, 'g2').members).toEqual([{ text: '#77 (changed)', tone: 'attention' }])

    // #99 counts as not triaged (state 'ready') in Project tickets.
    const projTable = (await projectView(snapin))
      .find((section): section is Extract<SnapinSection, { kind: 'table' }> => section.kind === 'table' && section.title === undefined)!
    expect(projTable.rows.find((row) => row.key === '99')?.cells.state.text).toBe('ready')
  })

  it('asks confirmation naming edited groups on Re-run unaccepted and runs only over unaccepted and not-triaged tickets', async () => {
    tickets = [ticket(10), ticket(20), ticket(30)]
    const requests: TriageRunRequest[] = []
    const runner: TriageRunner = {
      run: async (request): Promise<TriageRunAnswer> => {
        requests.push(request)
        return {
          kind: 'ok',
          value: {
            groups: [{ id: 'g1', title: 'Fresh unaccepted', tickets: ['20', '30'], level: 'implement', after: [], modeHint: null, modeReason: '', reason: 'new' }],
            notReady: [],
          },
          raw: '{}',
        }
      },
    }
    const snapin = await seed({
      groups: [
        { id: 'g1', title: 'Accepted group', tickets: ['10'], level: 'implement', after: [], modeHint: null, modeReason: '', reason: 'keep' },
        { id: 'g2', title: 'Edited unaccepted', tickets: ['20'], level: 'plan', after: [], modeHint: null, modeReason: '', reason: 'old' },
      ],
      notReady: [],
    }, runner)

    // Accept g1, edit g2; #30 is a newly opened/not-triaged ticket.
    expect(await snapin.press(ctx, {}, { actionId: 'tickets.proposalAccept', scope: proposalScope, itemKeys: ['g1'] })).toEqual({ kind: 'done' })
    expect(await snapin.press(ctx, {}, { actionId: 'tickets.proposalLevel', scope: proposalScope, itemKeys: ['g2'], value: 'implement' }))
      .toEqual({ kind: 'done' })

    // Without confirmation: answers input naming the edited group.
    const ask = await snapin.press(ctx, {}, { actionId: 'tickets.proposalRerun', scope: proposalScope, itemKeys: [] })
    expect(ask.kind).toBe('input')
    if (ask.kind === 'input') {
      const edits = ask.form.fields.find((field) => field.id === 'edits')
      expect(edits).toMatchObject({ kind: 'note', text: expect.stringContaining('Group 2: Edited unaccepted') })
    }

    // Unconfirmed submit is refused.
    expect(await snapin.press(ctx, {}, { actionId: 'tickets.proposalRerun', scope: proposalScope, itemKeys: [], value: { confirm: false } }))
      .toMatchObject({ kind: 'refused', code: 'invalid-value' })

    // Confirmed: runs over #20 and #30 only (excluding accepted #10) and preserves accepted g1 after finish.
    expect(await snapin.press(ctx, {}, { actionId: 'tickets.proposalRerun', scope: proposalScope, itemKeys: [], value: { confirm: true } }))
      .toEqual({ kind: 'done' })
    await snapin['runtime']!.triage!.whenIdle(projectScope)

    expect(requests).toHaveLength(1)
    expect(requests[0]!.prompt).toContain('"id": "20"')
    expect(requests[0]!.prompt).toContain('"id": "30"')
    expect(requests[0]!.prompt).not.toContain('"id": "10"')
    expect(requests[0]!.prompt).toContain('Accepted group')

    const cards = cardsOf(await proposalView(snapin)).cards
    expect(cards.map((card) => [card.title, card.badges.at(-1)?.text])).toEqual([
      ['Accepted group', 'accepted'],
      ['Fresh unaccepted', 'proposed'],
    ])
    await snapin.stop()
  })

  it('shows tracker level conflict line when all members share a tracker level different from proposal, and supports Reject', async () => {
    tickets = [ticket(42, { stage: 'plan' }), ticket(48, { stage: 'plan' }), ticket(60)]
    const snapin = await seed({
      groups: [
        { id: 'g1', title: 'Has tracker level', tickets: ['42', '48'], level: 'implement', after: [], modeHint: null, modeReason: '', reason: 'small' },
        { id: 'g2', title: 'To reject', tickets: ['60'], level: 'implement', after: [], modeHint: null, modeReason: '', reason: 'misc' },
      ],
      notReady: [],
    })

    const card = cardByKey(await proposalView(snapin), 'g1')
    expect(card.pickers.find((picker) => picker.id === 'level')?.value).toBe('plan')
    expect(card.lines.map((line) => line.text)).toContain('tracker: plan, proposal: implement')

    // Reject g2 -> #60 returns to not triaged ('ready').
    expect(await snapin.press(ctx, {}, { actionId: 'tickets.proposalReject', scope: proposalScope, itemKeys: ['g2'] })).toEqual({ kind: 'done' })
    const projTable = (await projectView(snapin))
      .find((section): section is Extract<SnapinSection, { kind: 'table' }> => section.kind === 'table' && section.title === undefined)!
    expect(projTable.rows.find((row) => row.key === '60')?.cells.state.text).toBe('ready')
  })

  it('drops an un-accepted queued group from SnapinsManager queue at the next tick and refuses un-accept with an attempt', async () => {
    tickets = [ticket(42), ticket(48)]
    const managerDir = await mkdtemp(join(tmpdir(), 'ticket-proposals-mgr-'))
    const realProject = join(managerDir, 'Jamat')
    const snapinsDir = join(managerDir, 'orchestrator', 'fixture', 'development', 'snapins')
    await mkdir(realProject, { recursive: true })
    vi.stubEnv('JAMAT_V3_LOCAL_STATE_DIR', managerDir)
    ctx.projects = { projects: async () => [{ categoryId: 'apps', categoryPath: managerDir, projectPath: realProject }] }
    ctx.svn = {
      ...ctx.svn,
      urlOf: async (dir: string): Promise<SvnResult<string>> => dir === realProject
        ? { ok: true, value: `${svnRoot}/Jamat` }
        : { ok: false, code: 'not-a-working-copy', detail: dir },
    }
    try {
      const snapin = await seed({
        groups: [
          { id: 'g1', title: 'First', tickets: ['42'], level: 'implement', after: [], modeHint: null, modeReason: '', reason: 'r1' },
          { id: 'g2', title: 'Second', tickets: ['48'], level: 'implement', after: ['g1'], modeHint: null, modeReason: '', reason: 'r2' },
        ],
        notReady: [],
      })
      const snapinSettings: SnapinsSettings = { limit: 1, agents: ['claude'], workerPrompts: { claude: 'run {pass}' }, kinds: {} }
      const createSession = vi.fn(async () => ({ ok: true as const, value: { sessionId: 's1', tabTitle: 'Worker' } }))
      const manager = new SnapinsManager({
        definitions: [snapin],
        directory: snapinsDir,
        settings: () => snapinSettings,
        onChanged: vi.fn(),
        report,
        now: () => now,
        ports: {
          sessions: { ...ctx.sessions, createSession },
          svn: ctx.svn,
          projects: ctx.projects,
        },
      })
      // Awaits the ticks a wake or press started, not a condition polled within vi.waitFor's 1 s: a tick
      // writes the pass inbox and the state files, and on a loaded machine that takes longer than 1 s.
      const ticked = async (): Promise<void> => { while (manager['ticking']) await manager['ticking'] }

      // Reconcile manager first.
      manager.wake()
      await ticked()
      expect(manager.list().kinds[0]?.state).toBe('idle')

      // Accept both and queue: g1 starts (gets an attempt), g2 stays queued (held waiting for g1).
      expect(await manager.press('tickets', 'tickets.proposalAcceptAll', [], { scope: proposalScope })).toEqual({ ok: true, value: { accepted: true } })
      expect(await manager.press('tickets', 'tickets.proposalQueue', [], { scope: proposalScope })).toEqual({ ok: true, value: { accepted: true } })
      await ticked()
      expect(createSession).toHaveBeenCalledOnce()

      const g1Key = TicketGroups.keyOf('fake-1', [tickets[0]!.ref])
      const g2Key = TicketGroups.keyOf('fake-1', [tickets[1]!.ref])
      expect(manager['kinds'].get('tickets')!.store.current.queue.map((entry) => entry.itemKey)).toEqual([g2Key])

      // Un-accept of g1 (which already has an attempt) is refused.
      expect(await manager.press('tickets', 'tickets.proposalUnaccept', ['g1'], { scope: proposalScope }))
        .toMatchObject({ ok: false, code: 'refused' })

      // Un-accept of queued g2 succeeds and drops g2 from the queue at the next tick.
      expect(await manager.press('tickets', 'tickets.proposalUnaccept', ['g2'], { scope: proposalScope }))
        .toEqual({ ok: true, value: { accepted: true } })
      await ticked()
      expect(manager['kinds'].get('tickets')!.store.current.queue).toEqual([])

      const stored = await new TicketsStore(directory, { report }).read()
      expect(stored.ok && stored.document.groups.map((group) => group.key)).toEqual([g1Key])
      await manager.stop()
    } finally {
      vi.unstubAllEnvs()
      await rm(managerDir, { recursive: true, force: true })
    }
  })

  it('reconciles empty proposed groups cleanly when all members close', () => {
    const t1 = ticket(1)
    const t2 = ticket(2)
    const proposal = Proposals.of({
      id: 'p1', binding: projectScope, tracker: 'fake-1', project: 'o/jamat',
      createdAt: now, profile: 'claude', model: null,
      output: {
        groups: [
          { id: 'g1', title: 'Closed', tickets: ['1'], level: 'implement', after: [], modeHint: null, modeReason: '', reason: 'r1' },
          { id: 'g2', title: 'Open', tickets: ['2'], level: 'plan', after: ['g1'], modeHint: null, modeReason: '', reason: 'r2' },
        ],
        notReady: [],
      },
      tickets: [t1, t2],
      defaultMode: { mode: 'wt', rule: 'SVN' },
    })
    const reconciled = TicketProposals.reconcile(proposal, [t2], [])
    expect(reconciled.closed.map((member) => member.number)).toEqual([1])
    expect(reconciled.proposal.groups.map((group) => [group.id, group.position, group.after])).toEqual([['g2', 1, []]])
  })

  it('updates the mode rule line to the WC rule when the mode picker switches from WT to WC and back (D12)', async () => {
    tickets = [ticket(42)]
    const snapin = await seed({
      groups: [{ id: 'g1', title: 'Fix', tickets: ['42'], level: 'implement', after: [], modeHint: 'wc', modeReason: 'small edit', reason: 'simple' }],
      notReady: [],
    })
    const before = cardByKey(await proposalView(snapin), 'g1')
    expect(before.lines.some((line) => line.text.includes('WT: the project supports SVN worktrees · LLM hint: WC (small edit)'))).toBe(true)

    expect(await snapin.press(ctx, {}, { actionId: 'tickets.proposalMode', scope: proposalScope, itemKeys: ['g1'], value: 'wc' }))
      .toEqual({ kind: 'done' })
    const wcCard = cardByKey(await proposalView(snapin), 'g1')
    expect(wcCard.lines.some((line) => line.text === 'WC: the session works in the project working copy · LLM hint: WC (small edit)')).toBe(true)
    expect(wcCard.lines.some((line) => line.text.includes('worktree'))).toBe(false)

    expect(await snapin.press(ctx, {}, { actionId: 'tickets.proposalMode', scope: proposalScope, itemKeys: ['g1'], value: 'wt' }))
      .toEqual({ kind: 'done' })
    const wtCard = cardByKey(await proposalView(snapin), 'g1')
    expect(wtCard.lines.some((line) => line.text === 'WT: the session gets its own worktree · LLM hint: WC (small edit)')).toBe(true)
  })
})
