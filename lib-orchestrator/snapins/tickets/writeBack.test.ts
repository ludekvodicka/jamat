import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { SvnResult } from '../../svn/svn.types'
import type { SessionsSnapshot } from '../../sessionManager/sessionManagerApi.types'
import type { SnapinCard, SnapinSection } from '../snapinsApi.types'
import type { SnapinContext } from '../shared/snapinContract'
import { OverviewSections } from './overviewSections'
import { ProjectSections } from './projectSections'
import { TicketGroups } from './ticketGroups'
import { TicketsSettingsSchema, type TicketsSettings } from './ticketsSettings'
import { TicketsSnapin } from './ticketsSnapin'
import { TicketsTestFixtures } from './ticketsTestFixtures'
import { TicketsStore } from './ticketsStore'
import type { TicketRef, TicketStage, TrackerKind, TrackerListing, TrackerResult, TrackerTicket } from './trackers/ticketTracker.types'
import { TrackerRegistry } from './trackers/trackerRegistry'
import { Proposals, type TriageOutput } from './triage/triageSchema'
import { WriteBack } from './writeBack'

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

describe('WriteBack and U18 proposal tracker write-back', () => {
  let directory: string
  let now: number
  let tickets: TrackerTicket[]
  let settings: TicketsSettings
  let ctx: SnapinContext
  let setStage: ReturnType<typeof vi.fn<(ref: TicketRef, stage: TicketStage | null) => Promise<TrackerResult<{ label: string }>>>>
  let upsertMarkedComment: ReturnType<typeof vi.fn<(ref: TicketRef, marker: string, body: string) => Promise<TrackerResult<void>>>>
  const report = vi.fn()
  const made: TicketsSnapin[] = []
  const projectScope = OverviewSections.projectScope('fake-1', 'o/jamat')
  const proposalScope = ProjectSections.proposalScope(projectScope)

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'tickets-writeback-'))
    now = Date.parse('2026-12-05T10:42:00.000Z')
    tickets = []
    settings = {
      ...TicketsSettingsSchema.empty(),
      trackers: [{ id: 'fake-1', kind: 'fake', label: 'Fake', fields: {}, rule: { kind: 'all' }, writeTriage: true, assignOnStart: true }],
    }
    setStage = vi.fn(async (_ref: TicketRef, level: TicketStage | null): Promise<TrackerResult<{ label: string }>> =>
      ({ ok: true, value: { label: level === null ? '' : `stage/${level}` } }))
    upsertMarkedComment = vi.fn(async (): Promise<TrackerResult<void>> => ({ ok: true, value: undefined }))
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
      items: () => [],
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
        priority: null, types: null, waiting: true, dependencies: 'read',
        write: { stage: true, comment: true, assign: false, close: true },
      },
      defaults: { rule: { kind: 'all' }, writeTriage: true, assignOnStart: true, fields: {} },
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
        read: async (refs) => ({ ok: true, value: refs.map((ref) => tickets.find((t) => t.ref.ticket === ref.ticket)!).filter(Boolean) }),
        setStage: (ref, level) => setStage(ref, level),
        upsertMarkedComment: (ref, marker, body) => upsertMarkedComment(ref, marker, body),
        assign: async () => ({ ok: true, value: undefined }),
        close: async () => ({ ok: true, value: { alreadyClosed: false } }),
        labelUsage: async () => ({ ok: true, value: [] }),
        relabel: async () => ({ ok: true, value: undefined }),
      }),
    }
  }

  async function seed(output: TriageOutput): Promise<TicketsSnapin> {
    const snapin = new TicketsSnapin({
      directory,
      trackers: new TrackerRegistry([fakeKind()]),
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

  const cardByKey = async (snapin: TicketsSnapin, key: string): Promise<SnapinCard> => {
    const sections = await snapin.sections(ctx, {}, { scope: proposalScope, items: [], limit: 4 })
    const cards = sections.find((section): section is Extract<SnapinSection, { kind: 'cards' }> => section.kind === 'cards')!
    return cards.cards.find((card) => card.key === key)!
  }

  it('answers Accept before any tracker write, then writes the stage label (plan-coop-deep as stage plan-coop) and marked comment; writes nothing when writing is off', async () => {
    tickets = [ticket(52), ticket(77), ticket(38)]
    const snapin = await seed({
      groups: [
        { id: 'g1', title: 'Native review', tickets: ['52', '77', '38'], level: 'plan-coop-deep', after: [], modeHint: null, modeReason: '', reason: 'shared cause' },
      ],
      notReady: [],
    })

    const answer = await snapin.press(ctx, {}, { actionId: 'tickets.proposalAccept', scope: proposalScope, itemKeys: ['g1'] })
    expect(answer).toEqual({ kind: 'done' })
    // Accept answered before any tracker call ran.
    expect(setStage).not.toHaveBeenCalled()
    expect(upsertMarkedComment).not.toHaveBeenCalled()

    await snapin['runtime']!.writeBack.whenIdle()
    expect(setStage).toHaveBeenCalledTimes(3)
    expect(setStage).toHaveBeenCalledWith(tickets[0]!.ref, 'plan-coop')
    expect(upsertMarkedComment).toHaveBeenCalledTimes(3)
    expect(upsertMarkedComment.mock.calls[0]![1]).toBe(WriteBack.markerConst)
    expect(upsertMarkedComment.mock.calls[0]![2]).toContain('Jamat triage')
    expect(upsertMarkedComment.mock.calls[0]![2]).toContain(WriteBack.markerConst)
    expect(upsertMarkedComment.mock.calls[0]![2]).toContain('Group 1 of 1: Native review (plan coop deep, WT)')

    const card = await cardByKey(snapin, 'g1')
    expect(card.lines).toContainEqual({ text: 'Tracker: stage/plan-coop + triage comment written on 3 of 3 tickets', tone: 'done' })

    const stored = await new TicketsStore(directory, { report }).read()
    expect(stored.ok && stored.document.groups[0]?.writeBack).toEqual({
      '38': { state: 'written', label: 'stage/plan-coop' },
      '52': { state: 'written', label: 'stage/plan-coop' },
      '77': { state: 'written', label: 'stage/plan-coop' },
    })
    await snapin.stop()

    // With writing off: nothing is written and card says "triage kept in Jamat only".
    setStage.mockClear()
    upsertMarkedComment.mockClear()
    settings.trackers[0]!.writeTriage = false
    const offDir = await mkdtemp(join(tmpdir(), 'tickets-writeback-off-'))
    const offMade: TicketsSnapin[] = []
    try {
      const offSnapin = new TicketsSnapin({
        directory: offDir,
        trackers: new TrackerRegistry([fakeKind()]),
        report,
        settings: { read: () => structuredClone(settings), save: () => ({ ok: true }) },
      })
      offMade.push(offSnapin)
      await offSnapin.press(ctx, {}, { actionId: 'tickets.refresh', scope: null, itemKeys: [] })
      await TicketsTestFixtures.fetched(offSnapin)
      const proposal = Proposals.of({
        id: 'p2', binding: projectScope, tracker: 'fake-1', project: 'o/jamat', createdAt: now, profile: 'claude', model: null,
        output: { groups: [{ id: 'g1', title: 'Local only', tickets: ['52'], level: 'implement', after: [], modeHint: null, modeReason: '', reason: 'r' }], notReady: [] },
        tickets, defaultMode: { mode: 'wt', rule: 'SVN' },
      })
      await offSnapin['runtime']!.store.update((doc) => ({ ...doc, proposals: [proposal] }))
      expect(await offSnapin.press(ctx, {}, { actionId: 'tickets.proposalAccept', scope: proposalScope, itemKeys: ['g1'] })).toEqual({ kind: 'done' })
      await offSnapin['runtime']!.writeBack.whenIdle()
      expect(setStage).not.toHaveBeenCalled()
      expect(upsertMarkedComment).not.toHaveBeenCalled()
      const offCard = await cardByKey(offSnapin, 'g1')
      expect(offCard.lines).toContainEqual({ text: 'Tracker: triage kept in Jamat only', tone: 'neutral' })
    } finally {
      await TicketsTestFixtures.stopped(offMade)
      await rm(offDir, { recursive: true, force: true })
    }
  })

  it('records 503 failure per ticket, retries only failed tickets, and does not block Queue accepted', async () => {
    tickets = [ticket(32), ticket(33)]
    let fail33 = true
    upsertMarkedComment.mockImplementation(async (ref) => ref.ticket === '33' && fail33
      ? { ok: false, error: { kind: 'other', detail: '503 Service Unavailable' } }
      : { ok: true, value: undefined })

    const snapin = await seed({
      groups: [{ id: 'g1', title: 'Parser', tickets: ['32', '33'], level: 'implement', after: [], modeHint: null, modeReason: '', reason: 'one branch' }],
      notReady: [],
    })

    expect(await snapin.press(ctx, {}, { actionId: 'tickets.proposalAccept', scope: proposalScope, itemKeys: ['g1'] })).toEqual({ kind: 'done' })
    await snapin['runtime']!.writeBack.whenIdle()

    const failedCard = await cardByKey(snapin, 'g1')
    expect(failedCard.lines).toContainEqual({ text: 'Tracker write failed on #33: 503 Service Unavailable', tone: 'error' })
    expect(failedCard.actions).toContainEqual({ id: 'tickets.proposalRetryWrite', label: 'Retry', scope: 'item', tone: 'secondary' })

    // Queue accepted still works despite the failed write-back.
    const key = TicketGroups.keyOf('fake-1', [tickets[0]!.ref, tickets[1]!.ref])
    expect(await snapin.press(ctx, {}, { actionId: 'tickets.proposalQueue', scope: proposalScope, itemKeys: [] }))
      .toEqual({ kind: 'done', enqueue: [key] })

    // Retry rewrites only #33, never #32.
    setStage.mockClear()
    upsertMarkedComment.mockClear()
    fail33 = false
    expect(await snapin.press(ctx, {}, { actionId: 'tickets.proposalRetryWrite', scope: proposalScope, itemKeys: ['g1'] })).toEqual({ kind: 'done' })
    await snapin['runtime']!.writeBack.whenIdle()
    expect(setStage).toHaveBeenCalledTimes(1)
    expect(setStage).toHaveBeenCalledWith(tickets[1]!.ref, 'implement')
    expect(upsertMarkedComment).toHaveBeenCalledTimes(1)
    expect(upsertMarkedComment.mock.calls[0]![0]).toEqual(tickets[1]!.ref)

    const fixedCard = await cardByKey(snapin, 'g1')
    expect(fixedCard.lines).toContainEqual({ text: 'Tracker: stage/implement + triage comment written on 2 of 2 tickets', tone: 'done' })
    expect(fixedCard.actions.some((action) => action.id === 'tickets.proposalRetryWrite')).toBe(false)
    await snapin.stop()
  })

  it('withdraws the stage label it set and edits the comment to withdrawal text on Un-accept, and re-accept edits the same marked comment', async () => {
    tickets = [ticket(42)]
    const snapin = await seed({
      groups: [{ id: 'g1', title: 'Fix', tickets: ['42'], level: 'plan', after: [], modeHint: null, modeReason: '', reason: 'r1' }],
      notReady: [],
    })

    expect(await snapin.press(ctx, {}, { actionId: 'tickets.proposalAccept', scope: proposalScope, itemKeys: ['g1'] })).toEqual({ kind: 'done' })
    await snapin['runtime']!.writeBack.whenIdle()

    setStage.mockClear()
    upsertMarkedComment.mockClear()
    expect(await snapin.press(ctx, {}, { actionId: 'tickets.proposalUnaccept', scope: proposalScope, itemKeys: ['g1'] })).toEqual({ kind: 'done' })
    await snapin['runtime']!.writeBack.whenIdle()
    expect(setStage).toHaveBeenCalledWith(tickets[0]!.ref, null)
    expect(upsertMarkedComment).toHaveBeenCalledWith(
      tickets[0]!.ref,
      WriteBack.markerConst,
      `Jamat triage\n${WriteBack.markerConst}\nJamat triage withdrawn on 2026-12-05.`,
    )

    // Edit level and re-accept -> writes new level and edits marked comment with the same marker.
    setStage.mockClear()
    upsertMarkedComment.mockClear()
    expect(await snapin.press(ctx, {}, { actionId: 'tickets.proposalLevel', scope: proposalScope, itemKeys: ['g1'], value: 'implement' }))
      .toEqual({ kind: 'done' })
    expect(await snapin.press(ctx, {}, { actionId: 'tickets.proposalAccept', scope: proposalScope, itemKeys: ['g1'] })).toEqual({ kind: 'done' })
    await snapin['runtime']!.writeBack.whenIdle()
    expect(setStage).toHaveBeenCalledWith(tickets[0]!.ref, 'implement')
    expect(upsertMarkedComment).toHaveBeenCalledWith(tickets[0]!.ref, WriteBack.markerConst, expect.stringContaining('(implement, WT)'))
    await snapin.stop()
  })

  it('posts one marked comment with no level when a not-ready row is accepted', async () => {
    tickets = [ticket(30, { waiting: 'user' })]
    const snapin = await seed({
      groups: [],
      notReady: [{ ticket: '30', reason: 'waiting for user decision' }],
    })

    const beforeSections = await snapin.sections(ctx, {}, { scope: proposalScope, items: [], limit: 4 })
    const beforeTable = beforeSections.find((section): section is Extract<SnapinSection, { kind: 'table' }> => section.kind === 'table')!
    expect(beforeTable.rows[0]!.actions).toEqual([{ id: 'tickets.proposalAcceptNotReady', label: 'Accept', scope: 'item', tone: 'secondary' }])

    expect(await snapin.press(ctx, {}, { actionId: 'tickets.proposalAcceptNotReady', scope: proposalScope, itemKeys: ['30'] }))
      .toEqual({ kind: 'done' })
    await snapin['runtime']!.writeBack.whenIdle()

    expect(setStage).not.toHaveBeenCalled()
    expect(upsertMarkedComment).toHaveBeenCalledOnce()
    expect(upsertMarkedComment).toHaveBeenCalledWith(
      tickets[0]!.ref,
      WriteBack.markerConst,
      `Jamat triage\n${WriteBack.markerConst}\nStatus: not ready\nReason: waiting for user decision`,
    )

    const afterSections = await snapin.sections(ctx, {}, { scope: proposalScope, items: [], limit: 4 })
    const afterTable = afterSections.find((section): section is Extract<SnapinSection, { kind: 'table' }> => section.kind === 'table')!
    expect(afterTable.rows[0]!.cells.status).toEqual({ text: 'comment written', tone: 'done' })
    expect(afterTable.rows[0]!.actions).toEqual([])
    await snapin.stop()
  })

  it('keeps the written tracker status on an earlier accepted card after Write triage is turned off (D10)', async () => {
    tickets = [ticket(41), ticket(42)]
    const snapin = await seed({
      groups: [
        { id: 'g1', title: 'Written first', tickets: ['41'], level: 'implement', after: [], modeHint: null, modeReason: '', reason: 'r1' },
        { id: 'g2', title: 'Accepted after off', tickets: ['42'], level: 'plan', after: [], modeHint: null, modeReason: '', reason: 'r2' },
      ],
      notReady: [],
    })

    expect(await snapin.press(ctx, {}, { actionId: 'tickets.proposalAccept', scope: proposalScope, itemKeys: ['g1'] })).toEqual({ kind: 'done' })
    await snapin['runtime']!.writeBack.whenIdle()
    expect((await cardByKey(snapin, 'g1')).lines)
      .toContainEqual({ text: 'Tracker: stage/implement + triage comment written on 1 of 1 ticket', tone: 'done' })

    // Turn Write triage off and accept the second group: g1 keeps its written status while g2 reads Jamat-only.
    settings.trackers[0]!.writeTriage = false
    setStage.mockClear()
    upsertMarkedComment.mockClear()
    expect(await snapin.press(ctx, {}, { actionId: 'tickets.proposalAccept', scope: proposalScope, itemKeys: ['g2'] })).toEqual({ kind: 'done' })
    await snapin['runtime']!.writeBack.whenIdle()
    expect(setStage).not.toHaveBeenCalled()
    expect(upsertMarkedComment).not.toHaveBeenCalled()

    expect((await cardByKey(snapin, 'g1')).lines)
      .toContainEqual({ text: 'Tracker: stage/implement + triage comment written on 1 of 1 ticket', tone: 'done' })
    expect((await cardByKey(snapin, 'g1')).lines.some((line) => line.text.includes('triage kept in Jamat only'))).toBe(false)
    expect((await cardByKey(snapin, 'g2')).lines)
      .toContainEqual({ text: 'Tracker: triage kept in Jamat only', tone: 'neutral' })
    await snapin.stop()
  })
})
