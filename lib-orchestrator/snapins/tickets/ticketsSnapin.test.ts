import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { VersioningMode } from '../../git/git.types'
import type { SessionInfo, SessionsSnapshot, WorktreeResultDto } from '../../sessionManager/sessionManagerApi.types'
import type { SvnResult } from '../../svn/svn.types'
import type { SnapinFormField, SnapinItemView, SnapinSection } from '../snapinsApi.types'
import type { AttemptRecord, LaunchSpec, SnapinContext, SnapinItem, SnapinPressRequest } from '../shared/snapinContract'
import { OverviewSections } from './overviewSections'
import { ProjectSections } from './projectSections'
import { TicketGroups } from './ticketGroups'
import { TicketsStore } from './ticketsStore'
import { TicketsSnapin, type TicketsSnapinDeps } from './ticketsSnapin'
import { TicketsSettingsSchema, type TicketsSettings } from './ticketsSettings'
import { TicketsTestFixtures } from './ticketsTestFixtures'
import type { TicketRef, TrackerInstance, TrackerKind, TrackerListing, TrackerResult, TrackerTicket } from './trackers/ticketTracker.types'
import { TrackerRegistry } from './trackers/trackerRegistry'
import { SvnteaTrackerKind } from './svntea/svnteaTracker'
import { WorkSpecBlock } from './workSpec'
import { SessionTitle } from '../../sessionManager/records/sessionTitle'
import { SessionTreeHierarchy } from '../../sessionManager/sessionTreeHierarchy'
import { SnapinsManager } from '../snapinsManager'

const svnRoot = 'http://svn.test/svn/applications'
const day = 86_400_000

function ticket(tracker: string, project: string, number: number, extra: Partial<TrackerTicket> = {}): TrackerTicket {
  return { ref: { tracker, project, ticket: String(number) }, displayRef: `${project}#${number}`, url: `https://tracker.test/${project}/${number}`,
    number, title: `Ticket ${number}`, state: 'open', priority: null, type: null, labels: [], waiting: null, stage: null, blockedBy: [],
    assignee: null, authorId: null, createdAt: 0, updatedAt: 0, ...extra }
}

function kindOf(kind: string, options: { priority?: boolean; detect?: boolean } = {}) {
  const list = vi.fn(async (): Promise<TrackerResult<TrackerListing>> => ({ ok: true, value: { projects: [] } }))
  const definition: TrackerKind = {
    kind, title: kind[0].toUpperCase() + kind.slice(1), rules: ['all', 'assignedToMe'],
    fields: [{ id: 'url', label: 'Server URL', kind: 'text', required: true }],
    capabilities: { priority: options.priority ? { values: ['high', 'normal'], high: ['high'] } : null,
      types: [{ value: 'bug', label: 'Bug', summary: true }], waiting: false, dependencies: 'none',
      write: { stage: false, comment: false, assign: false, close: false } },
    defaults: { rule: { kind: 'all' }, writeTriage: false, assignOnStart: false, fields: { url: 'https://default.test' } },
    validate: () => null,
    detect: async () => options.detect ? { label: `${kind} here`, fields: { url: 'https://found.test' } } : null,
    refOf: async () => null,
    open: () => ({ list, whoami: async () => ({ ok: true, value: { id: '1', label: 'Me' } }), read: async () => ({ ok: true, value: [] }),
      setStage: async () => ({ ok: true, value: { label: '' } }), upsertMarkedComment: async () => ({ ok: true, value: undefined }),
      assign: async () => ({ ok: true, value: undefined }),
      close: async () => ({ ok: true, value: { alreadyClosed: false } }),
      labelUsage: async () => ({ ok: true, value: [] }),
      relabel: async () => ({ ok: true, value: undefined }) }),
  }
  return { definition, list }
}

const instance = (id: string, kind: string): TrackerInstance => ({ id, kind, label: kind[0].toUpperCase() + kind.slice(1), fields: {},
  rule: { kind: 'all' }, writeTriage: false, assignOnStart: false })
const listing = (...projects: { key: string; url: string | null; tickets: TrackerTicket[] }[]): TrackerResult<TrackerListing> =>
  ({ ok: true, value: { projects: projects.map(({ key, url, tickets }) => ({ totalOpen: tickets.length, tickets,
    project: { key, name: key, url: `https://tracker.test/${key}`, locators: url === null ? [] : [{ kind: 'svn' as const, url }] } })) } })

describe('TicketsSnapin', () => {
  let directory: string
  let settings: TicketsSettings
  let now: number
  let ctx: SnapinContext
  const report = vi.fn()
  const made: TicketsSnapin[] = []

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'tickets-snapin-'))
    settings = TicketsSettingsSchema.empty()
    now = 100 * day
    const catalog: Record<string, string> = { '/catalog/Jamat': `${svnRoot}/Jamat`, '/catalog/Tools': `${svnRoot}/Tools` }
    ctx = { sessions: {} as SnapinContext['sessions'], log: vi.fn(), now: () => now, changed: vi.fn(), invalidate: vi.fn(), items: () => [], startNow: vi.fn(),
      svn: { urlOf: async (dir: string): Promise<SvnResult<string>> => catalog[dir] ? { ok: true, value: catalog[dir] }
        : { ok: false, code: 'not-a-working-copy', detail: dir }, listAtHead: async () => ({ ok: true, value: [] }),
      changedNames: async () => ({ ok: true, value: [] }), externals: async () => ({ ok: true, value: [] }) },
      projects: { projects: async () => Object.keys(catalog).map((projectPath) => ({ categoryId: 'apps', categoryPath: '/catalog', projectPath })) } }
    report.mockClear()
  })
  afterEach(async () => {
    await TicketsTestFixtures.stopped(made)
    await rm(directory, { recursive: true, force: true })
  })

  function snapinOf(...kinds: TrackerKind[]): TicketsSnapin {
    const deps: TicketsSnapinDeps = { directory, trackers: new TrackerRegistry(kinds), report, settings: {
      read: () => structuredClone(settings),
      save: (next) => {
        const checked = TicketsSettingsSchema.check(next, kinds)
        if (!checked.ok) return checked
        settings = checked.value
        return { ok: true }
      } } }
    const snapin = new TicketsSnapin(deps)
    made.push(snapin)
    return snapin
  }
  const settle = (snapin: TicketsSnapin) => TicketsTestFixtures.fetched(snapin)
  const sections = (snapin: TicketsSnapin) => snapin.sections(ctx, {}, { scope: null, items: [], limit: 4 })
  const tables = (all: SnapinSection[]) => all.filter((section): section is Extract<SnapinSection, { kind: 'table' }> => section.kind === 'table')
  const projectsTable = (all: SnapinSection[]) => tables(all).find((table) => table.title === undefined)!
  const unboundTable = (all: SnapinSection[]) => tables(all).find((table) => table.title?.startsWith('Not bound'))
  const cards = (all: SnapinSection[]) => (all.find((section) => section.kind === 'stats') as Extract<SnapinSection, { kind: 'stats' }>).cards
  const chips = (all: SnapinSection[]) => (all.find((section) => section.kind === 'choices' && section.id === 'source') as
    Extract<SnapinSection, { kind: 'choices' }>).options

  it('constructs without dependencies for metadata calls and lists as unavailable', async () => {
    const snapin = new TicketsSnapin()
    expect(snapin).toMatchObject({ kind: 'tickets', title: 'Tickets', colour: 'cyan', menuOrder: 10 })
    expect(await snapin.list(ctx)).toEqual({ ok: false, detail: 'The Tickets source is unavailable' })
    expect(await snapin.settings.fields({}, ctx)).toEqual([])
    expect(snapin.settings.validate({})).toBeNull()
    expect(await snapin.press(ctx, {}, { actionId: 'tickets.refresh', scope: null, itemKeys: [] })).toMatchObject({ kind: 'refused' })
  })

  it('offers a detected kind while no tracker is connected and saves it with the kind defaults', async () => {
    const fake = kindOf('fake', { detect: true })
    const quiet = kindOf('quiet')
    const snapin = snapinOf(fake.definition, quiet.definition)
    expect(await snapin.list(ctx)).toEqual({ ok: true, items: [] })
    const empty = await sections(snapin)
    expect(empty).toEqual([{ kind: 'header', title: 'Tickets overview', actions: [{ id: 'tickets.trackers', label: 'Trackers', scope: 'kind',
      tone: 'secondary', opens: { settings: 'snapins-trackers' } }] }, { kind: 'notice', tone: 'info',
      text: 'No ticket tracker connected', actions: [{ id: 'tickets.addDetected:fake', label: 'Add Fake', scope: 'kind', tone: 'primary' }] }])
    expect(await snapin.press(ctx, {}, { actionId: 'tickets.addDetected:fake', scope: null, itemKeys: [] })).toEqual({ kind: 'done' })
    expect(settings.trackers).toEqual([{ id: 'fake-1', kind: 'fake', label: 'fake here', fields: { url: 'https://found.test' },
      rule: { kind: 'all' }, writeTriage: false, assignOnStart: false }])
    await settle(snapin)
    expect(fake.list).toHaveBeenCalledOnce()
    expect(await snapin.press(ctx, {}, { actionId: 'tickets.addDetected:quiet', scope: null, itemKeys: [] }))
      .toMatchObject({ kind: 'refused', code: 'refused' })
  })

  it('fetches on show at most once in 5 minutes, refreshes on request, and splits bound and unbound projects', async () => {
    const fake = kindOf('fake', { priority: true })
    fake.list.mockResolvedValue(listing(
      { key: 'o/jamat', url: `${svnRoot}/Jamat`, tickets: [ticket('fake-1', 'o/jamat', 1, { priority: 'high', type: 'bug', createdAt: now - 68 * day }),
        ticket('fake-1', 'o/jamat', 2, { createdAt: now - day })] },
      { key: 'o/house', url: `${svnRoot}/House`, tickets: [ticket('fake-1', 'o/house', 3)] }))
    settings.trackers = [instance('fake-1', 'fake')]
    const snapin = snapinOf(fake.definition)
    snapin.shown(ctx, {}, null)
    snapin.shown(ctx, {}, null)
    await settle(snapin)
    expect(fake.list).toHaveBeenCalledOnce()
    expect(ctx.invalidate).toHaveBeenCalled()
    now += 4 * 60_000
    snapin.shown(ctx, {}, null)
    await settle(snapin)
    expect(fake.list).toHaveBeenCalledOnce()
    expect(await snapin.press(ctx, {}, { actionId: 'tickets.refresh', scope: null, itemKeys: [] })).toEqual({ kind: 'done' })
    await settle(snapin)
    expect(fake.list).toHaveBeenCalledTimes(2)
    const all = await sections(snapin)
    expect(all[0]).toMatchObject({ kind: 'header', title: 'Tickets overview', detail: 'Updated 0 min ago' })
    expect(chips(all)).toEqual([{ value: 'all', label: 'All sources', selected: true },
      { value: 'fake-1', label: 'Fake · 3', tone: 'done', selected: false }])
    expect(projectsTable(all).rows).toEqual([expect.objectContaining({ selectable: false, cells: {
      project: { text: 'Jamat' }, source: { text: 'fake', tag: true }, open: { text: '2', bar: 1 }, high: { text: '1' },
      'type:bug': { text: '1' }, waiting: { text: '—' }, oldest: { text: '68 d' }, triaged: { text: '0' }, running: { text: '0' } } })])
    expect(projectsTable(all).columns.map((column) => column.label))
      .toEqual(['Project', 'Source', 'Open', 'High', 'Bug', 'Waiting', 'Oldest', 'Triaged', 'Running'])
    expect(unboundTable(all)).toMatchObject({ title: 'Not bound to a Jamat project · 1', rows: [{ cells: { project: { text: 'o/house' },
      open: { text: '1' }, reason: { text: 'no catalog project has this SVN URL' } } }] })
    expect(cards(all)).toEqual([{ label: 'Open', value: '2' }, { label: 'Projects with tickets', value: '1' }, { label: 'High', value: '1' },
      { label: 'Bug', value: '1' }, { label: 'Running in sessions', value: '0', tone: 'active' }])
    now += 6 * 60_000
    expect(chips(await sections(snapin))[1]).toMatchObject({ tone: 'attention' })
  })

  it('draws an absent field as a dash and sums a summary card only over the sources that have it', async () => {
    const ranked = kindOf('ranked', { priority: true })
    const plain = kindOf('plain')
    ranked.list.mockResolvedValue(listing({ key: 'r/jamat', url: `${svnRoot}/Jamat`,
      tickets: [ticket('ranked-1', 'r/jamat', 1, { priority: 'high' }), ticket('ranked-1', 'r/jamat', 2, { priority: 'high' })] }))
    plain.list.mockResolvedValue(listing({ key: 'p/tools', url: `${svnRoot}/Tools`, tickets: [ticket('plain-1', 'p/tools', 5)] }))
    settings.trackers = [instance('ranked-1', 'ranked'), instance('plain-1', 'plain')]
    const snapin = snapinOf(ranked.definition, plain.definition)
    snapin.shown(ctx, {}, null)
    await settle(snapin)
    const all = await sections(snapin)
    expect(projectsTable(all).rows.map((row) => [row.cells.project.text, row.cells.source.text, row.cells.high.text]))
      .toEqual([['Jamat', 'ranked', '2'], ['Tools', 'plain', '—']])
    expect(cards(all)).toContainEqual({ label: 'High', value: '2' })
    expect(cards(all)).toContainEqual({ label: 'Open', value: '3' })
  })

  it('keeps the last snapshot of a failing tracker, marks it red with a Retry notice, and keeps the other rows', async () => {
    const fake = kindOf('fake')
    const other = kindOf('other')
    fake.list.mockResolvedValue(listing({ key: 'f/jamat', url: `${svnRoot}/Jamat`, tickets: [ticket('fake-1', 'f/jamat', 1)] }))
    other.list.mockResolvedValue(listing({ key: 'x/tools', url: `${svnRoot}/Tools`, tickets: [ticket('other-1', 'x/tools', 2)] }))
    settings.trackers = [instance('fake-1', 'fake'), instance('other-1', 'other')]
    const snapin = snapinOf(fake.definition, other.definition)
    snapin.shown(ctx, {}, null)
    await settle(snapin)
    fake.list.mockResolvedValue({ ok: false, error: { kind: 'unreachable', detail: 'connection refused' } })
    expect(await snapin.press(ctx, {}, { actionId: 'tickets.refresh', scope: null, itemKeys: [] })).toEqual({ kind: 'done' })
    await settle(snapin)
    const all = await sections(snapin)
    expect(chips(all)[1]).toMatchObject({ value: 'fake-1', label: 'Fake · 1', tone: 'error' })
    expect(chips(all)[2]).toMatchObject({ value: 'other-1', tone: 'done' })
    expect(all).toContainEqual({ kind: 'notice', tone: 'error', text: 'Fake: unreachable · connection refused',
      actions: [{ id: 'tickets.refresh:fake-1', label: 'Retry', scope: 'kind', tone: 'secondary' }] })
    expect(projectsTable(all).rows.map((row) => row.cells.project.text)).toEqual(['Jamat', 'Tools'])
    fake.list.mockResolvedValue(listing({ key: 'f/jamat', url: `${svnRoot}/Jamat`, tickets: [] }))
    expect(await snapin.press(ctx, {}, { actionId: 'tickets.refresh:fake-1', scope: null, itemKeys: [] })).toEqual({ kind: 'done' })
    await settle(snapin)
    expect(other.list).toHaveBeenCalledTimes(2)
    expect(fake.list).toHaveBeenCalledTimes(3)
    expect((await sections(snapin)).some((section) => section.kind === 'notice')).toBe(false)
  })

  it('limits the rows to the chosen source and keeps the choice for a new instance on the same directory', async () => {
    const fake = kindOf('fake')
    const other = kindOf('other')
    fake.list.mockResolvedValue(listing({ key: 'f/jamat', url: `${svnRoot}/Jamat`, tickets: [ticket('fake-1', 'f/jamat', 1)] }))
    other.list.mockResolvedValue(listing({ key: 'x/tools', url: `${svnRoot}/Tools`, tickets: [ticket('other-1', 'x/tools', 2)] }))
    settings.trackers = [instance('fake-1', 'fake'), instance('other-1', 'other')]
    const snapin = snapinOf(fake.definition, other.definition)
    snapin.shown(ctx, {}, null)
    await settle(snapin)
    expect(await snapin.press(ctx, {}, { actionId: 'tickets.source', scope: null, itemKeys: [], value: 'gone-1' }))
      .toMatchObject({ kind: 'refused', code: 'invalid-value' })
    expect(await snapin.press(ctx, {}, { actionId: 'tickets.source', scope: null, itemKeys: [], value: 'fake-1' })).toEqual({ kind: 'done' })
    expect(projectsTable(await sections(snapin)).rows.map((row) => row.cells.project.text)).toEqual(['Jamat'])
    const again = snapinOf(fake.definition, other.definition)
    const reopened = await sections(again)
    expect(chips(reopened).find((option) => option.selected)?.value).toBe('fake-1')
    expect(projectsTable(reopened).rows.map((row) => row.cells.project.text)).toEqual(['Jamat'])
  })

  it('shows projects without tickets only on request', async () => {
    const fake = kindOf('fake')
    fake.list.mockResolvedValue(listing({ key: 'f/jamat', url: `${svnRoot}/Jamat`, tickets: [] }, { key: 'f/house', url: null, tickets: [] }))
    settings.trackers = [instance('fake-1', 'fake')]
    const snapin = snapinOf(fake.definition)
    snapin.shown(ctx, {}, null)
    await settle(snapin)
    const hidden = await sections(snapin)
    expect(projectsTable(hidden).rows).toEqual([])
    expect(unboundTable(hidden)).toBeUndefined()
    expect(await snapin.press(ctx, {}, { actionId: 'tickets.showEmpty', scope: null, itemKeys: [], value: 'showEmpty' })).toEqual({ kind: 'done' })
    const shown = await sections(snapin)
    expect(projectsTable(shown).rows.map((row) => row.cells.project.text)).toEqual(['Jamat'])
    expect(unboundTable(shown)?.rows[0]?.cells.reason.text).toBe('the tracker project has no SVN URL')
    expect(shown.at(-1)).toMatchObject({ kind: 'choices', id: 'showEmpty', options: [{ value: 'showEmpty', selected: true }] })
  })

  describe('Trackers tab', () => {
    const trackersOf = (snapin: TicketsSnapin) => snapin.sections(ctx, {}, { scope: 'trackers', items: [], limit: 4 })
    const form = (all: SnapinSection[]) => all.find((section): section is Extract<SnapinSection, { kind: 'form' }> => section.kind === 'form')!
    const field = (all: SnapinSection[], id: string) => form(all).fields.find((entry) => entry.id === id) as SnapinFormField
    const formValues = (all: SnapinSection[]) => Object.fromEntries(form(all).fields.flatMap((entry): [string, unknown][] => {
      switch (entry.kind) {
        case 'checks': case 'tags': return [[entry.id, entry.values]]
        case 'note': case 'choicePerRow': return []
        default: return [[entry.id, entry.value]]
      }
    }))

    it('shows a selected tracker with the fields, rule and toggles its kind describes', async () => {
      const kind = new SvnteaTrackerKind({ fetch: vi.fn(), readText: vi.fn(), home: () => '/home', now: () => now, exists: async () => false })
      settings.trackers = [{ ...instance(`${kind.kind}-1`, kind.kind), label: 'Tracker', fields: { configPath: '~/cfg.json' },
        writeTriage: true, assignOnStart: true }]
      const snapin = snapinOf(kind)
      expect(await snapin.press(ctx, {}, { actionId: 'tickets.select', scope: 'trackers', itemKeys: [`${kind.kind}-1`] })).toEqual({ kind: 'done' })
      const all = await trackersOf(snapin)
      expect(all[0]).toEqual({ kind: 'header', title: 'Trackers', actions: [] })
      expect(field(all, 'field:configPath')).toMatchObject({ kind: 'text', value: '~/cfg.json' })
      expect(field(all, 'rule')).toMatchObject({ kind: 'checks', values: ['all'] })
      expect(field(all, 'writeTriage')).toMatchObject({ kind: 'toggle', value: true })
      expect(field(all, 'assignOnStart')).toEqual({ kind: 'toggle', id: 'assignOnStart', label: 'Assign on start', value: true, disabledUnless: 'writeTriage' })
      expect(field(all, 'preview')).toMatchObject({ kind: 'note', text: 'Not loaded yet' })
      const list = tables(all)[0]
      expect(list.rows).toEqual([expect.objectContaining({ key: `${kind.kind}-1`, cells: expect.objectContaining({
        tracker: { text: 'Tracker', tone: 'active', press: { actionId: 'tickets.select', itemKeys: [`${kind.kind}-1`] } },
        summary: { text: 'all tickets · write on · assign on start' } }) })])
    })

    it('refuses a rule option the kind does not offer and leaves the config unchanged', async () => {
      const fake = kindOf('fake')
      settings.trackers = [instance('fake-1', 'fake')]
      const snapin = snapinOf(fake.definition)
      const before = structuredClone(settings)
      const values = formValues(await trackersOf(snapin))
      expect(await snapin.press(ctx, {}, { actionId: 'tickets.saveTracker:fake-1', scope: 'trackers', itemKeys: [],
        value: { ...values, rule: ['mentionsMe'] } as never })).toMatchObject({ kind: 'refused', code: 'invalid-value' })
      expect(settings).toEqual(before)
    })

    it('saves Assign on start off with Write triage off, saves a rule change and refetches that tracker', async () => {
      const fake = kindOf('fake')
      fake.list.mockResolvedValue(listing({ key: 'f/jamat', url: `${svnRoot}/Jamat`, tickets: [ticket('fake-1', 'f/jamat', 1)] }))
      settings.trackers = [{ ...instance('fake-1', 'fake'), writeTriage: true, assignOnStart: true }]
      const snapin = snapinOf(fake.definition)
      snapin.shown(ctx, {}, 'trackers')
      await settle(snapin)
      expect(field(await trackersOf(snapin), 'preview')).toMatchObject({ text: '1 of 1 open tickets in 1 bound projects concern us' })
      const values = formValues(await trackersOf(snapin))
      expect(await snapin.press(ctx, {}, { actionId: 'tickets.saveTracker:fake-1', scope: 'trackers', itemKeys: [],
        value: { ...values, writeTriage: false, rule: ['assignedToMe'] } as never })).toEqual({ kind: 'done' })
      expect(settings.trackers[0]).toMatchObject({ writeTriage: false, assignOnStart: false, rule: { kind: 'any', assignedToMe: true } })
      await settle(snapin)
      expect(fake.list).toHaveBeenCalledTimes(2)
      expect(fake.list.mock.calls[1]).toEqual([expect.objectContaining({ rule: { kind: 'any', assignedToMe: true } })])
      const all = await trackersOf(snapin)
      expect(field(all, 'writeTriage')).toMatchObject({ value: false })
      expect(field(all, 'assignOnStart')).toMatchObject({ value: false, disabledUnless: 'writeTriage' })
      expect(chips(await sections(snapin))[1]).toMatchObject({ label: 'Fake · 1 mine' })
    })

    it('binds a Not bound project manually through its dialog, and keeps a project unbound on request', async () => {
      const fake = kindOf('fake')
      fake.list.mockResolvedValue(listing({ key: 'personal/houseComputer', url: `${svnRoot}/House`, tickets: [ticket('fake-1', 'personal/houseComputer', 5)] }))
      settings.trackers = [instance('fake-1', 'fake')]
      const snapin = snapinOf(fake.definition)
      snapin.shown(ctx, {}, null)
      await settle(snapin)
      const row = unboundTable(await sections(snapin))!.rows[0]
      expect(row.actions).toEqual([{ id: 'tickets.bind', label: 'Bind…', scope: 'item', tone: 'secondary' }])
      const asked = await snapin.press(ctx, {}, { actionId: 'tickets.bind', scope: null, itemKeys: [row.key] })
      expect(asked).toMatchObject({ kind: 'input', form: { title: 'Bind personal/houseComputer', submit: 'Bind' } })
      const choice = asked.kind === 'input' ? asked.form.fields[0] : null
      if (choice?.kind !== 'choicePerRow') throw new Error('Expected a per-row choice')
      expect(choice.rows).toEqual([{ key: row.key, label: 'personal/houseComputer', value: 'auto' }])
      expect(choice.options.map((option) => option.label)).toEqual(['automatic', 'not bound', 'Jamat', 'Tools'])
      const jamat = choice.options[2].value
      expect(await snapin.press(ctx, {}, { actionId: 'tickets.bind', scope: null, itemKeys: [row.key], value: { bindings: { [row.key]: jamat } } }))
        .toEqual({ kind: 'done' })
      expect(settings.bindings).toEqual([{ tracker: 'fake-1', project: 'personal/houseComputer', target: { categoryId: 'apps', projectPath: '/catalog/Jamat' } }])
      const bound = await sections(snapin)
      expect(projectsTable(bound).rows.map((entry) => entry.cells.project.text)).toEqual(['Jamat · manual'])
      expect(unboundTable(bound)).toBeUndefined()
      expect(await snapin.press(ctx, {}, { actionId: 'tickets.bind', scope: null, itemKeys: [row.key], value: { bindings: { [row.key]: 'none' } } }))
        .toEqual({ kind: 'done' })
      expect(unboundTable(await sections(snapin))!.rows[0].cells.reason.text).toBe('kept unbound')
    })

    it('adds a draft of a kind without detection, saves it only on Save, and shows the validator refusal', async () => {
      const fake = kindOf('fake')
      fake.definition.validate = (fields) => fields.url?.startsWith('https://') ? null : 'The server URL must start with https://'
      const snapin = snapinOf(fake.definition)
      const before = await trackersOf(snapin)
      expect(before.find((section) => section.kind === 'choices')).toMatchObject({ actionId: 'tickets.addTracker',
        options: [{ value: 'fake', label: '+ Add Fake', selected: false }] })
      expect(await snapin.press(ctx, {}, { actionId: 'tickets.addTracker', scope: 'trackers', itemKeys: [], value: 'fake' })).toEqual({ kind: 'done' })
      expect(settings.trackers).toEqual([])
      const draft = await trackersOf(snapin)
      expect(form(draft)).toMatchObject({ title: 'New Fake tracker', actions: [{ id: 'tickets.saveTracker:fake-1', label: 'Save' }] })
      expect(tables(draft)[0].rows[0].cells.tracker.text).toBe('Fake (not saved)')
      const values = formValues(draft)
      expect(await snapin.press(ctx, {}, { actionId: 'tickets.saveTracker:fake-1', scope: 'trackers', itemKeys: [],
        value: { ...values, 'field:url': 'http://plain.test' } as never })).toEqual({ kind: 'refused', code: 'refused',
        detail: 'The server URL must start with https://' })
      expect(settings.trackers).toEqual([])
      expect(await snapin.press(ctx, {}, { actionId: 'tickets.saveTracker:fake-1', scope: 'trackers', itemKeys: [],
        value: { ...values, 'field:url': 'https://tracker.test' } as never })).toEqual({ kind: 'done' })
      expect(settings.trackers).toEqual([{ id: 'fake-1', kind: 'fake', label: 'Fake', fields: { url: 'https://tracker.test' },
        rule: { kind: 'all' }, writeTriage: false, assignOnStart: false }])
      expect(tables(await trackersOf(snapin))[0].rows.map((entry) => entry.cells.tracker.text)).toEqual(['Fake'])
    })

    it('invalidates the snap-in listing on saveTracker even when a fetch is already in flight', async () => {
      const fake = kindOf('fake')
      let finishFetch!: (result: TrackerResult<TrackerListing>) => void
      fake.list.mockImplementation(() => new Promise((resolve) => { finishFetch = resolve }))
      settings.trackers = [instance('fake-1', 'fake')]
      const snapin = snapinOf(fake.definition)
      snapin.shown(ctx, {}, 'trackers')
      const values = formValues(await trackersOf(snapin))
      vi.mocked(ctx.invalidate).mockClear()
      expect(await snapin.press(ctx, {}, { actionId: 'tickets.saveTracker:fake-1', scope: 'trackers', itemKeys: [],
        value: { ...values, label: 'Renamed' } as never })).toEqual({ kind: 'done' })
      expect(ctx.invalidate).toHaveBeenCalledOnce()
      finishFetch(listing())
      await settle(snapin)
    })

    it('previews and runs stage label migration from the Trackers page and previews 0 on a second run', async () => {
      const fake = kindOf('fake')
      fake.definition.capabilities = { ...fake.definition.capabilities, write: { ...fake.definition.capabilities.write, stage: true } }
      const usageState = [
        { ref: { tracker: 'fake-1', project: 'o/jamat', ticket: '1' }, displayRef: 'o/jamat#1', labels: ['effort/plan'] },
        { ref: { tracker: 'fake-1', project: 'o/jamat', ticket: '2' }, displayRef: 'o/jamat#2', labels: ['effort/plan-coop-deep'] },
        { ref: { tracker: 'fake-1', project: 'o/jamat', ticket: '3' }, displayRef: 'o/jamat#3', labels: ['effort/plan', 'stage/implement'] },
      ]
      fake.list.mockImplementation(async () => listing({
        key: 'o/jamat',
        url: `${svnRoot}/Jamat`,
        tickets: usageState.map((entry) => ticket('fake-1', 'o/jamat', Number(entry.ref.ticket), { labels: [...entry.labels] })),
      }))
      fake.definition.open = () => ({
        list: fake.list,
        whoami: async () => ({ ok: true, value: { id: '1', label: 'Me' } }),
        read: async () => ({ ok: true, value: [] }),
        setStage: async () => ({ ok: true, value: { label: '' } }),
        upsertMarkedComment: async () => ({ ok: true, value: undefined }),
        assign: async () => ({ ok: true, value: undefined }),
        close: async () => ({ ok: true, value: { alreadyClosed: false } }),
        labelUsage: async () => ({ ok: true, value: structuredClone(usageState) }),
        relabel: async (target, step) => {
          const entry = usageState.find((item) => item.ref.ticket === target.ticket)!
          entry.labels = entry.labels.filter((label) => !step.remove.includes(label))
          if (step.add !== null && !entry.labels.includes(`stage/${step.add}`)) entry.labels.push(`stage/${step.add}`)
          return { ok: true, value: undefined }
        },
      })
      settings.trackers = [{ ...instance('fake-1', 'fake'), writeTriage: true }]
      const snapin = snapinOf(fake.definition)
      snapin.shown(ctx, {}, 'trackers')
      await settle(snapin)
      const before = await trackersOf(snapin)
      expect(before).toContainEqual({
        kind: 'notice', tone: 'warning', text: '3 tickets still use effort/*',
        actions: [{ id: 'tickets.migrateStages:fake-1', label: 'Move to stage/*…', scope: 'kind', tone: 'primary' }],
      })

      const previewed = await snapin.press(ctx, {}, { actionId: 'tickets.migrateStages:fake-1', scope: 'trackers', itemKeys: [] })
      expect(previewed.kind).toBe('input')
      if (previewed.kind !== 'input') throw new Error('Expected migration preview dialog')
      expect(previewed.form.submit).toBe('Move to stage/*')
      expect(previewed.form.fields.find((entry) => entry.id === 'conflicts')).toMatchObject({
        kind: 'note', tone: 'attention', text: 'o/jamat#3: keeps stage/implement, drops effort/plan',
      })

      expect(await snapin.press(ctx, {}, { actionId: 'tickets.migrateStages:fake-1', scope: 'trackers', itemKeys: [], value: {} }))
        .toEqual({ kind: 'done' })
      await settle(snapin)
      expect(usageState.map((entry) => entry.labels)).toEqual([['stage/plan'], ['stage/plan-coop'], ['stage/implement']])

      const after = await trackersOf(snapin)
      expect(after).toContainEqual({ kind: 'notice', tone: 'info', text: 'Moved 3 tickets to stage/*.' })
      expect(after.some((section) => section.kind === 'notice' && section.text.includes('still use effort/*'))).toBe(false)

      const secondPreview = await snapin.press(ctx, {}, { actionId: 'tickets.migrateStages:fake-1', scope: 'trackers', itemKeys: [] })
      expect(secondPreview).toMatchObject({ kind: 'input', form: { submit: null } })
    })
  })
  describe('Project tickets and ticket groups', () => {
    let read: ReturnType<typeof vi.fn<(refs: TicketRef[], depth?: 'state' | 'full') => Promise<TrackerResult<TrackerTicket[]>>>>
    let whoami: ReturnType<typeof vi.fn<() => Promise<TrackerResult<{ id: string; label: string }>>>>
    let assign: ReturnType<typeof vi.fn<(ref: TicketRef, userId: string | null) => Promise<TrackerResult<void>>>>
    let views: SnapinItemView[]
    let versioning: VersioningMode
    let snapshot: SessionsSnapshot
    let results: WorktreeResultDto[]
    const scope = OverviewSections.projectScope('fake-1', 'o/jamat')

    function fakeKind(tickets: TrackerTicket[]) {
      const fake = kindOf('fake', { priority: true })
      fake.list.mockImplementation(async () => listing({ key: 'o/jamat', url: `${svnRoot}/Jamat`, tickets }))
      fake.definition.capabilities = { ...fake.definition.capabilities, waiting: true, dependencies: 'read',
        write: { ...fake.definition.capabilities.write, assign: true } }
      read = vi.fn(async (refs: TicketRef[]): Promise<TrackerResult<TrackerTicket[]>> => ({ ok: true,
        value: refs.map((entry) => tickets.find((candidate) => candidate.ref.ticket === entry.ticket)!) }))
      whoami = vi.fn(async (): Promise<TrackerResult<{ id: string; label: string }>> => ({ ok: true, value: { id: '1', label: 'Me' } }))
      assign = vi.fn(async (): Promise<TrackerResult<void>> => ({ ok: true, value: undefined }))
      fake.definition.open = () => ({ list: fake.list, whoami, read,
        setStage: async () => ({ ok: true, value: { label: '' } }), upsertMarkedComment: async () => ({ ok: true, value: undefined }),
        assign,
        close: async () => ({ ok: true, value: { alreadyClosed: false } }),
        labelUsage: async () => ({ ok: true, value: [] }),
        relabel: async () => ({ ok: true, value: undefined }) })
      return fake
    }

    async function shownSnapin(tickets: TrackerTicket[]) {
      const fake = fakeKind(tickets)
      settings.trackers = [instance('fake-1', 'fake')]
      const snapin = snapinOf(fake.definition)
      snapin.shown(ctx, {}, null)
      await settle(snapin)
      return { snapin, fake }
    }
    const projectOf = (snapin: TicketsSnapin) => snapin.sections(ctx, {}, { scope, items: views, limit: 4 })
    const press = (snapin: TicketsSnapin, actionId: string, itemKeys: string[] = [], value?: SnapinPressRequest['value']) =>
      snapin.press(ctx, {}, { actionId, scope, itemKeys, ...(value === undefined ? {} : { value }) })
    const groups = async () => {
      const state = await new TicketsStore(directory, { report }).read()
      if (!state.ok) throw new Error(state.latched)
      return state.document.groups
    }
    async function solved(snapin: TicketsSnapin, keys: string[], value: Record<string, string | boolean>) {
      const answer = await press(snapin, 'tickets.solve', keys, value)
      if (answer.kind !== 'done') throw new Error(JSON.stringify(answer))
      const group = (await groups()).find((entry) => entry.key === answer.enqueue?.[0])!
      const [item] = (await snapin.list(ctx) as { ok: true; items: SnapinItem[] }).items.filter((entry) => entry.key === group.key)
      return { answer, group, item }
    }
    const view = (key: string, extra: Partial<SnapinItemView>): SnapinItemView => ({ key, title: 'Group', state: '', tone: 'neutral', selectable: true,
      actions: [], scope, ...extra })

    beforeEach(() => {
      views = []
      versioning = 'checkpoints'
      results = []
      snapshot = { revision: 0, reconciled: true, sessions: [], categories: [], orphans: [],
        host: { presence: 'running', hostVersion: null, hostInstanceId: null, liveCount: 0, lastStartError: null } }
      ctx.sessions = { snapshot: () => snapshot, versioningMode: () => versioning, openTerminal: vi.fn(), createSession: vi.fn(),
        worktreeResults: vi.fn(async () => ({ ok: true as const, value: { results } })), acknowledgeWorktreeResult: vi.fn(), seedCommitActions: vi.fn(async () => ({ ok: true as const, value: { seeded: 0 } })) }
      ctx.items = () => views
    })

    it('ticketUrl answers the stored member URL without a tracker read, then reads the tracker, and refuses an unknown tracker', async () => {
      const tickets = [ticket('fake-1', 'o/jamat', 42), ticket('fake-1', 'o/jamat', 48)]
      const { snapin } = await shownSnapin(tickets)
      await solved(snapin, ['42'], { level: 'implement', mode: 'wt' })
      read.mockClear()
      expect(await snapin.ticketUrl(tickets[0]!.ref)).toEqual({ ok: true, value: { url: 'https://tracker.test/o/jamat/42' } })
      expect(read).not.toHaveBeenCalled()
      expect(await snapin.ticketUrl(tickets[1]!.ref)).toEqual({ ok: true, value: { url: 'https://tracker.test/o/jamat/48' } })
      expect(read).toHaveBeenCalledWith([tickets[1]!.ref], 'state', expect.any(AbortSignal))
      read.mockResolvedValueOnce({ ok: false, error: { kind: 'not-found', detail: 'no issue 49' } })
      expect(await snapin.ticketUrl({ tracker: 'fake-1', project: 'o/jamat', ticket: '49' }))
        .toEqual({ ok: false, code: 'not-found', detail: 'tracker not-found: no issue 49' })
      expect(await snapin.ticketUrl({ tracker: 'gone', project: 'o/jamat', ticket: '1' }))
        .toEqual({ ok: false, code: 'unavailable', detail: 'Tracker gone is not configured' })
      expect(await new TicketsSnapin().ticketUrl(tickets[0]!.ref)).toMatchObject({ ok: false, code: 'unavailable' })
    })

    it('opens a project tab from its overview row and fetches only that project, once in 5 minutes', async () => {
      const { snapin, fake } = await shownSnapin([ticket('fake-1', 'o/jamat', 42)])
      expect(projectsTable(await sections(snapin)).rows[0].open).toEqual({ id: 'tickets.openProject', label: 'Open', scope: 'item', tone: 'secondary',
        opens: { scope, title: 'Jamat tickets' } })
      now += 6 * 60_000
      snapin.shown(ctx, {}, scope)
      // `shown` registers the project fetch only after `scopedOf` resolves, so there is nothing to await
      // yet; the snapshot is cached in memory, and the wait covers no file I/O.
      await vi.waitFor(() => expect(fake.list).toHaveBeenCalledTimes(2))
      await settle(snapin)
      expect(fake.list.mock.calls[1]).toEqual([expect.objectContaining({ projects: ['o/jamat'] })])
      snapin.shown(ctx, {}, scope)
      await new Promise((resolve) => setTimeout(resolve, 20))
      await settle(snapin)
      expect(fake.list).toHaveBeenCalledTimes(2)
      const all = await projectOf(snapin)
      expect(all[0]).toMatchObject({ kind: 'header', title: 'Jamat', detail: 'Fake o/jamat · 1 open · bound by SVN URL · updated 0 min ago' })
    })

    it('answers one notice with a back action once the binding is gone', async () => {
      const { snapin } = await shownSnapin([ticket('fake-1', 'o/jamat', 42)])
      settings.bindings = [{ tracker: 'fake-1', project: 'o/jamat', target: { categoryId: 'apps', projectPath: '/catalog/Tools' } }]
      expect((await projectOf(snapin))[0]).toMatchObject({ kind: 'header', title: 'Tools' })
      settings.bindings = [{ tracker: 'fake-1', project: 'o/jamat', target: null }]
      expect(await projectOf(snapin)).toEqual(ProjectSections.gone())
    })

    it('keeps the filters of a project tab in memory per scope', async () => {
      const { snapin } = await shownSnapin([ticket('fake-1', 'o/jamat', 41, { blockedBy: [ticket('fake-1', 'o/jamat', 51).ref] }),
        ticket('fake-1', 'o/jamat', 42), ticket('fake-1', 'o/jamat', 51)])
      expect(await press(snapin, 'tickets.filterState', [], 'blocked')).toEqual({ kind: 'done' })
      const rows = (all: SnapinSection[]) => tables(all).find((table) => table.title === undefined)!.rows.map((row) => row.key)
      expect(rows(await projectOf(snapin))).toEqual(['41'])
      expect(await press(snapin, 'tickets.filterState', [], 'all')).toEqual({ kind: 'done' })
      expect(await press(snapin, 'tickets.search', [], '#42')).toEqual({ kind: 'done' })
      expect(rows(await projectOf(snapin))).toEqual(['42'])
      expect(await press(snapin, 'tickets.filterState', [], 'sideways')).toMatchObject({ kind: 'refused', code: 'invalid-value' })
      expect(await snapin.press(ctx, {}, { actionId: 'tickets.search', scope: null, itemKeys: [], value: 'x' })).toMatchObject({ kind: 'refused' })
    })

    it('asks level and mode, preselecting a level all tickets share and WT for an SVN project in checkpoints mode', async () => {
      const { snapin } = await shownSnapin([ticket('fake-1', 'o/jamat', 42, { stage: 'plan' }), ticket('fake-1', 'o/jamat', 48, { stage: 'plan' }),
        ticket('fake-1', 'o/jamat', 50, { stage: 'implement' })])
      const asked = await press(snapin, 'tickets.solve', ['42', '48'])
      expect(asked).toMatchObject({ kind: 'input', form: { title: 'Solve 2 tickets as one session', submit: 'Solve' } })
      const fields = asked.kind === 'input' ? asked.form.fields : []
      expect(fields.find((field) => field.id === 'level')).toMatchObject({ kind: 'select', value: 'plan', required: true })
      expect(fields.find((field) => field.id === 'mode')).toMatchObject({ kind: 'select', value: 'wt' })
      expect(fields.find((field) => field.id === 'rule')).toMatchObject({ kind: 'note', label: 'WT' })
      expect(fields.some((field) => field.id === 'confirm')).toBe(false)
      const mixed = await press(snapin, 'tickets.solve', ['42', '50'])
      expect(mixed.kind === 'input' && mixed.form.fields.find((field) => field.id === 'level')).toMatchObject({ value: '', required: true })
      versioning = 'git'
      const git = await press(snapin, 'tickets.solve', ['42'])
      expect(git.kind === 'input' && git.form.fields.find((field) => field.id === 'mode')).toMatchObject({ value: 'wc' })
    })

    it('needs a confirmation naming a blocked or waiting member before it creates the group', async () => {
      const { snapin } = await shownSnapin([ticket('fake-1', 'o/jamat', 41, { blockedBy: [ticket('fake-1', 'o/jamat', 51).ref] }),
        ticket('fake-1', 'o/jamat', 42), ticket('fake-1', 'o/jamat', 51)])
      const asked = await press(snapin, 'tickets.solve', ['41', '42'])
      const fields = asked.kind === 'input' ? asked.form.fields : []
      expect(fields.find((field) => field.id === 'problems')).toMatchObject({ kind: 'note', text: '#41 is blocked by #51' })
      expect(fields.find((field) => field.id === 'confirm')).toMatchObject({ kind: 'toggle', value: false })
      expect(await press(snapin, 'tickets.solve', ['41', '42'], { level: 'implement', mode: 'wt' }))
        .toMatchObject({ kind: 'refused', code: 'invalid-value' })
      const { group } = await solved(snapin, ['41', '42'], { level: 'implement', mode: 'wt', confirm: true })
      expect(group.confirmed).toEqual([TicketGroups.ticketKey(ticket('fake-1', 'o/jamat', 41).ref)])
      const inside = await press(snapin, 'tickets.solve', ['51'])
      expect(inside.kind).toBe('input')
    })

    it('creates one group per selection, queues it, and refuses a ticket of a group in Work', async () => {
      const { snapin } = await shownSnapin([ticket('fake-1', 'o/jamat', 42), ticket('fake-1', 'o/jamat', 48), ticket('fake-1', 'o/jamat', 50)])
      const { answer, group, item } = await solved(snapin, ['48', '42'], { level: 'implement', mode: 'wt' })
      expect(answer).toEqual({ kind: 'done', enqueue: [TicketGroups.keyOf('fake-1', [ticket('fake-1', 'o/jamat', 42).ref, ticket('fake-1', 'o/jamat', 48).ref])] })
      expect(item).toEqual({ key: group.key, title: 'Ticket 42', group: 'Jamat', mode: 'wt', projectDirectory: '/catalog/Jamat', scope,
        selectable: true, actions: [], payload: {} })
      expect(await press(snapin, 'tickets.solve', ['48', '50'], { level: 'implement', mode: 'wt' }))
        .toMatchObject({ kind: 'refused', code: 'invalid-items' })
      const table = tables(await projectOf(snapin)).find((entry) => entry.title === undefined)!
      expect(table.rows.map((row) => [row.key, row.selectable, row.cells.session.text])).toEqual([['42', false, 'ready to start'],
        ['48', false, 'ready to start'], ['50', true, '—']])
    })

    it('holds a group whose catalog project left the catalog, without a directory', async () => {
      const { snapin } = await shownSnapin([ticket('fake-1', 'o/jamat', 42)])
      const { group } = await solved(snapin, ['42'], { level: 'implement', mode: 'wc' })
      ctx.projects = { projects: async () => [{ categoryId: 'apps', categoryPath: '/catalog', projectPath: '/catalog/Tools' }] }
      const listed = await snapin.list(ctx)
      expect(listed).toEqual({ ok: true, items: [expect.objectContaining({ key: group.key, projectDirectory: '', selectable: false,
        hold: 'binding broken: bind the project again' })] })
    })

    it('launches with the open members, names the session after the first numbered one and holds what changed', async () => {
      const tickets = [ticket('fake-1', 'o/jamat', 42, { title: 'Checkout fails' }), ticket('fake-1', 'o/jamat', 48)]
      const { snapin } = await shownSnapin(tickets)
      const { group, item } = await solved(snapin, ['42', '48'], { level: 'plan', mode: 'wt' })
      const spec = await snapin.launchSpec(ctx, {}, item, 'abcdef12-3456-7890-abcd-ef1234567890')
      expect(spec).toMatchObject({ title: '+1 Checkout fails', number: 'i42', worktreeSlug: 'abcdef12',
        directory: { mode: 'project', categoryId: 'apps', projectPath: '/catalog/Jamat' },
        work: { kind: 'tickets', schema: 1, level: 'plan', title: 'Checkout fails', tracker: { id: 'fake-1', adapter: 'fake' },
          tickets: [{ ref: 'o/jamat#42', number: 42, key: tickets[0].ref }, { ref: 'o/jamat#48', number: 48 }] } })
      tickets[0] = { ...tickets[0], state: 'closed' }
      expect(await snapin.launchSpec(ctx, {}, item, 'abcdef12-0000')).toMatchObject({ title: 'Checkout fails', number: 'i48',
        work: { tickets: [{ ref: 'o/jamat#48' }] } })
      tickets[1] = { ...tickets[1], state: 'closed' }
      expect(await snapin.launchSpec(ctx, {}, item, 'a')).toEqual({ hold: 'all tickets of this group are closed' })
      tickets[1] = { ...tickets[1], state: 'open', waiting: 'user' }
      expect(await snapin.launchSpec(ctx, {}, item, 'a')).toEqual({ hold: 'needs review: o/jamat#48 is waiting/user' })
      tickets[1] = { ...tickets[1], waiting: null, assignee: { id: '9', label: 'user #9' } }
      expect(await snapin.launchSpec(ctx, {}, item, 'a')).toEqual({ hold: 'o/jamat#48 is assigned to user #9' })
      read.mockResolvedValueOnce({ ok: false, error: { kind: 'unreachable', detail: 'connection refused' } })
      expect(await snapin.launchSpec(ctx, {}, item, 'a')).toEqual({ hold: 'tracker unreachable: connection refused' })
      whoami.mockResolvedValueOnce({ ok: false, error: { kind: 'auth', detail: 'token expired' } })
      expect(await snapin.launchSpec(ctx, {}, item, 'a')).toEqual({ hold: 'tracker auth: token expired' })
      expect(group.title).toBe('Checkout fails')
    })

    it('starts the stage prompt with the agent of the work spec and the ticket facet, and holds a project without SVN or Git', async () => {
      const body = ['Fix it', WorkSpecBlock.openConst, 'agent: antigravity model: gemini-4-neon-xhigh', 'plan: .aidocs/plans/p.md#T1',
        WorkSpecBlock.closeConst].join('\n')
      const tickets = [ticket('fake-1', 'o/jamat', 42, { body }), ticket('fake-1', 'o/jamat', 48)]
      const { snapin } = await shownSnapin(tickets)
      settings.stagePrompts.implement = 'Implement {pass} now'
      const { group, item } = await solved(snapin, ['42', '48'], { level: 'implement', mode: 'wt' })
      const spec = await snapin.launchSpec(ctx, {}, item, 'abcdef12-3456')
      expect(spec).toMatchObject({ promptTemplate: 'Implement {pass} now', number: 'i42',
        task: { agent: { agentId: 'antigravity', model: 'gemini-4-neon-xhigh' } },
        session: { ticket: { tickets: [tickets[0]!.ref, tickets[1]!.ref], stage: 'implement', group: group.key,
          plan: { path: '.aidocs/plans/p.md', ticket: 'T1' } } },
        work: { stage: 'implement', depth: 'standard', plan: { path: '.aidocs/plans/p.md', ticket: 'T1' } } })
      expect(read.mock.calls[0]?.[1]).toBe('full')
      // D16: the group keeps the plan its work spec named, and the plan counts it.
      const planKey = SessionTreeHierarchy.planKeyOf(tickets[0]!.ref, '.aidocs/plans/p.md')
      expect((await groups())[0]?.planKey).toBe(planKey)
      expect(await snapin.planProgress()).toEqual({ plans: [{ key: planKey, closed: 0, total: 1 }] })
      const store = snapin['runtime']!.store
      await store.update((doc) => ({ ...doc, groups: doc.groups.map((entry) => ({ ...entry, completedAt: 1 })) }))
      expect(await snapin.planProgress()).toEqual({ plans: [{ key: planKey, closed: 1, total: 1 }] })
      await store.update((doc) => ({ ...doc, groups: doc.groups.map(({ completedAt: _done, ...entry }) => entry) }))

      tickets[0] = { ...tickets[0]!, body: `${WorkSpecBlock.openConst}\nagent: claude\n${WorkSpecBlock.closeConst}` }
      expect(await snapin.launchSpec(ctx, {}, item, 'abcdef12-0001')).toMatchObject({ task: { agent: { agentId: 'claude' } } })
      // A launch whose work spec names no plan keeps the plan the group had.
      expect((await groups())[0]?.planKey).toBe(planKey)
      expect((await snapin.launchSpec(ctx, {}, item, 'abcdef12-0002') as LaunchSpec).task?.agent).toEqual({ agentId: 'claude' })

      ctx.svn = { ...ctx.svn, urlOf: async (dir: string): Promise<SvnResult<string>> => ({ ok: false, code: 'not-a-working-copy', detail: dir }) }
      expect(await snapin.launchSpec(ctx, {}, item, 'a')).toEqual({ hold: 'Jamat has no SVN or Git working copy' })
    })

    it('loads a stored plan-coop-deep group as plan-coop at depth deep and launches the plan coop prompt', async () => {
      const { snapin } = await shownSnapin([ticket('fake-1', 'o/jamat', 42)])
      const { group, item } = await solved(snapin, ['42'], { level: 'plan-coop-deep', mode: 'wc' })
      expect(group).toMatchObject({ workStage: 'plan-coop', depth: 'deep' })
      expect(await snapin.launchSpec(ctx, {}, item, 'abcdef12-3456')).toMatchObject({ promptTemplate: settings.stagePrompts['plan-coop'],
        session: { ticket: { stage: 'plan-coop' } }, work: { stage: 'plan-coop', depth: 'deep' } })
    })

    it('focusPlan filters a bound project tab to one plan, clears on tickets.clearPlan, and falls back to overview when unbound', async () => {
      const t42 = { ...ticket('fake-1', 'o/jamat', 42), planPath: '.aidocs/plans/p.md' }
      const t48 = { ...ticket('fake-1', 'o/jamat', 48), planPath: '.aidocs/plans/other.md' }
      const { snapin } = await shownSnapin([t42, t48])
      expect(await snapin.boundProjectPath('fake-1', 'o/jamat', ctx)).toBe('/catalog/Jamat')
      const focused = await snapin.focusPlan({ tracker: 'fake-1', project: 'o/jamat', path: '.aidocs/plans/p.md' }, ctx)
      expect(focused).toEqual({ ok: true, value: { scope, title: 'Jamat tickets' } })
      const filtered = await projectOf(snapin)
      expect(filtered.some((section) => section.kind === 'notice' && section.text === 'Filtered to plan p')).toBe(true)
      expect(tables(filtered)[0]!.rows.map((row) => row.key)).toEqual(['42'])
      expect(await snapin.press(ctx, {}, { actionId: 'tickets.clearPlan', itemKeys: [], scope })).toEqual({ kind: 'done' })
      expect(tables(await projectOf(snapin))[0]!.rows.map((row) => row.key)).toEqual(['42', '48'])
      expect(await snapin.focusPlan({ tracker: 'fake-1', project: 'o/unknown', path: '.aidocs/plans/p.md' }, ctx))
        .toEqual({ ok: true, value: { title: 'Tickets' } })
    })

    it('numbers a group without tracker numbers after its attempt', async () => {
      const unnumbered = { ...ticket('fake-1', 'o/jamat', 7), number: null, displayRef: 'o/jamat!7' }
      const { snapin } = await shownSnapin([unnumbered])
      const { item } = await solved(snapin, ['7'], { level: 'implement', mode: 'wc' })
      expect(await snapin.launchSpec(ctx, {}, item, 'abcdef12-3456')).toMatchObject({ number: 't703710', title: 'Ticket 7' })
      expect(SessionTitle.isCustomNumber('t703710')).toBe(true)
    })

    it('shows the Work row of each phase', async () => {
      const { snapin } = await shownSnapin([ticket('fake-1', 'o/jamat', 42), ticket('fake-1', 'o/jamat', 48)])
      const { group } = await solved(snapin, ['42'], { level: 'plan', mode: 'wt' })
      const state = async () => tables(await projectOf(snapin)).find((entry) => entry.title === 'Work · Jamat')!.rows[0]
      views = [view(group.key, { phase: 'queued' })]
      expect((await state()).cells.state.text).toBe('queued')
      snapshot.sessions = [{ ...{} as SessionInfo, sessionId: 's1', titleParts: { number: '233-i42', name: 'Ticket 42' } }]
      views = [view(group.key, { phase: 'working', sessionId: 's1', attemptId: 'a1' })]
      expect((await state()).cells.state.text).toBe('running · 233-i42')
      views = [view(group.key, { phase: 'waiting', sessionId: 's1', attemptId: 'a1', detail: 'plan approval: docs/plan.md' })]
      expect((await state()).cells.state.text).toBe('waiting for you · plan approval: docs/plan.md')
      views = [view(group.key, { phase: 'ready' })]
      expect(await state()).toMatchObject({ cells: { state: { text: 'ready to start' } },
        actions: [{ id: 'shared.solveSelected', label: 'Start', scope: 'item', tone: 'primary' }] })
    })

    describe('tickets.open', () => {
      const url = (number: number) => `https://tracker.test/o/jamat/issues/${number}`
      async function openable(tickets: TrackerTicket[], extra: { house?: TrackerTicket[] } = {}) {
        const fake = fakeKind(tickets)
        fake.list.mockImplementation(async () => listing({ key: 'o/jamat', url: `${svnRoot}/Jamat`, tickets },
          { key: 'o/house', url: `${svnRoot}/House`, tickets: extra.house ?? [] }))
        fake.definition.refOf = async (address) => {
          const match = /^https:\/\/tracker\.test\/(o\/\w+)\/issues\/(\d+)$/.exec(address)
          return match ? { tracker: 'fake-1', project: match[1]!, ticket: match[2]! } : null
        }
        read = vi.fn(async (refs: TicketRef[]): Promise<TrackerResult<TrackerTicket[]>> => ({ ok: true,
          value: refs.map((entry) => [...tickets, ...extra.house ?? []].find((candidate) => candidate.ref.project === entry.project && candidate.ref.ticket === entry.ticket)!) }))
        settings.trackers = [{ ...instance('fake-1', 'fake'), writeTriage: true, assignOnStart: true }]
        const snapin = snapinOf(fake.definition)
        snapin.shown(ctx, {}, null)
        await settle(snapin)
        let sessions = 0
        const specs: LaunchSpec[] = []
        // What the manager's explicit start does: list, run the launch spec, create the session and show it.
        const startNow = vi.fn(async (key: string) => {
          const listed = await snapin.list(ctx) as { ok: true; items: SnapinItem[] }
          const item = listed.items.find((entry) => entry.key === key)!
          const spec = await snapin.launchSpec(ctx, {}, item, `a${sessions + 1}`)
          if ('hold' in spec) return { ok: false as const, detail: spec.hold }
          const sessionId = `s${++sessions}`
          specs.push(spec)
          snapshot.sessions.push({ ...SessionInfoOf(sessionId), title: `281-${spec.number} - ${spec.title}`,
            worktree: { worktreePath: `Q:/wt/${sessionId}` } } as SessionInfo)
          views = [view(key, { phase: 'pending', sessionId, attemptId: `a${sessions}` })]
          return { ok: true as const, attemptId: `a${sessions}`, sessionId }
        })
        ctx.startNow = startNow
        return { snapin, startNow, fake, specs }
      }
      const SessionInfoOf = (sessionId: string) => ({ sessionId, life: 'live', kind: 'agent', title: '', tabTitle: '', titleParts: { number: '', name: '' },
        directory: { mode: 'adHoc', path: 'Q:/unused' } })

      it('refuses an unknown URL, a closed ticket and an unbound project, each with its reason', async () => {
        const { snapin, startNow } = await openable([ticket('fake-1', 'o/jamat', 42), ticket('fake-1', 'o/jamat', 43, { state: 'closed' })],
          { house: [ticket('fake-1', 'o/house', 7)] })
        expect(await snapin.open({ url: 'https://elsewhere.test/x/issues/1' }, ctx)).toMatchObject({ ok: false, code: 'unknown-url' })
        expect(await snapin.open({ url: url(43) }, ctx)).toEqual({ ok: false, code: 'closed', detail: 'o/jamat#43 is closed' })
        expect(await snapin.open({ url: 'https://tracker.test/o/house/issues/7' }, ctx)).toMatchObject({ ok: false, code: 'unbound',
          detail: 'o/house is not bound to a catalog project (no catalog project has this SVN URL): bind it in Settings › Snap-ins › Trackers' })
        expect(await snapin.open({ url: url(42), agent: 'claude', model: 'gemini-4-neon-high' }, ctx))
          .toEqual({ ok: false, code: 'invalid-request', detail: 'Model gemini-4-neon-high is not a model of claude' })
        expect(startNow).not.toHaveBeenCalled()
        expect(await groups()).toEqual([])
      })

      it('opens a ticket once: a second open answers the same session and starts nothing more', async () => {
        const { snapin, startNow } = await openable([ticket('fake-1', 'o/jamat', 42, { title: 'Checkout fails' })])
        const first = await snapin.open({ url: url(42) }, ctx)
        expect(first).toEqual({ ok: true, value: { sessionId: 's1', title: '281-i42 - Checkout fails', reused: false, stage: 'implement',
          worktree: 'Q:/wt/s1', ticket: 'o/jamat#42', url: 'https://tracker.test/o/jamat/42' } })
        expect(await snapin.open({ url: url(42) }, ctx)).toMatchObject({ ok: true, value: { sessionId: 's1', reused: true } })
        expect(startNow).toHaveBeenCalledOnce()
        const [group] = await groups()
        expect(group).toMatchObject({ workStage: 'implement', depth: 'standard', mode: 'wt', stage: 'work', openSteps: ['resolved', 'assigned', 'session', 'prompt'] })
        expect(group!.overrides).toBeUndefined()
      })

      it('continues an open interrupted after the assignment with the session step and assigns nothing again', async () => {
        const tickets = [ticket('fake-1', 'o/jamat', 42)]
        const { snapin, startNow } = await openable(tickets)
        startNow.mockImplementationOnce(async (key: string) => {
          const item = (await snapin.list(ctx) as { ok: true; items: SnapinItem[] }).items.find((entry) => entry.key === key)!
          await snapin.launchSpec(ctx, {}, item, 'abcdef12-9999')
          return { ok: false as const, detail: 'Snap-ins are stopping' }
        })
        expect(await snapin.open({ url: url(42) }, ctx)).toEqual({ ok: false, code: 'not-started', detail: 'Snap-ins are stopping' })
        expect(assign).toHaveBeenCalledOnce()
        expect((await groups())[0]?.openSteps).toEqual(['resolved', 'assigned'])
        tickets[0] = { ...tickets[0]!, assignee: { id: '1', label: 'Me' } }

        expect(await snapin.open({ url: url(42) }, ctx)).toMatchObject({ ok: true, value: { sessionId: 's1', reused: false } })
        expect(assign).toHaveBeenCalledOnce()
        expect(await groups()).toHaveLength(1)
        expect((await groups())[0]?.openSteps).toEqual(['resolved', 'assigned', 'session', 'prompt'])
      })

      it('refuses to open the implement stage while the plan-stage session is live, naming that session', async () => {
        const { snapin, startNow } = await openable([ticket('fake-1', 'o/jamat', 42)])
        expect(await snapin.open({ url: url(42), stage: 'plan' }, ctx)).toMatchObject({ ok: true, value: { stage: 'plan' } })
        expect(await snapin.open({ url: url(42), stage: 'implement' }, ctx)).toMatchObject({ ok: false, code: 'stage-open', sessionId: 's1' })
        // Without --stage the live plan session is the answer.
        expect(await snapin.open({ url: url(42) }, ctx)).toMatchObject({ ok: true, value: { sessionId: 's1', reused: true, stage: 'plan' } })
        snapshot.sessions[0] = { ...snapshot.sessions[0]!, life: 'ended' }
        // The attempt still waits for review: the group is not restarted under it.
        views = [view(views[0]!.key, { phase: 'review', sessionId: 's1', attemptId: 'a1' })]
        expect(await snapin.open({ url: url(42), stage: 'implement' }, ctx)).toMatchObject({ ok: false, code: 'attempt-open' })
        expect(await groups()).toEqual([expect.objectContaining({ workStage: 'plan' })])
        views = [view(views[0]!.key, { phase: 'ended', sessionId: 's1', attemptId: 'a1' })]
        snapshot.sessions[0] = { ...snapshot.sessions[0]!, worktreeView: { phase: 'removed' } as SessionInfo['worktreeView'] }
        expect(await snapin.open({ url: url(42), stage: 'implement' }, ctx)).toMatchObject({ ok: true, value: { sessionId: 's2', stage: 'implement' } })
        expect(startNow).toHaveBeenCalledTimes(2)
        expect(await groups()).toEqual([expect.objectContaining({ workStage: 'implement', level: 'implement' })])
      })

      it('drops the overrides of an open whose start was refused, so no later session takes them', async () => {
        const { snapin, startNow } = await openable([ticket('fake-1', 'o/jamat', 42)])
        startNow.mockResolvedValueOnce({ ok: false, detail: 'working copy busy' })
        expect(await snapin.open({ url: url(42), agent: 'claude' }, ctx)).toEqual({ ok: false, code: 'not-started', detail: 'working copy busy' })
        expect((await groups())[0]?.overrides).toBeUndefined()
      })

      it('opens a member repository ticket in its member directory (WT and WC) while keeping group root tickets in the root', async () => {
        const mirabia = '/catalog/Mirabia'
        const backend = join(mirabia, 'SrvMirabiaBackend')
        const kit = '/catalog/KitV2'
        const cms = join(kit, 'CmsTemplateWagtail')
        const urls: Record<string, string> = {
          [mirabia]: `${svnRoot}/Mirabia`,
          [backend]: `${svnRoot}/Mirabia/SrvMirabiaBackend`,
          [kit]: `${svnRoot}/KitV2`,
          [cms]: `${svnRoot}/KitV2/CmsTemplateWagtail`,
        }
        ctx.projects = { projects: async () => [
          { categoryId: 'apps', categoryPath: '/catalog', projectPath: mirabia },
          { categoryId: 'apps', categoryPath: '/catalog', projectPath: kit },
        ] }
        ctx.svn = { ...ctx.svn, urlOf: async (dir: string): Promise<SvnResult<string>> => urls[dir]
          ? { ok: true, value: urls[dir]! } : { ok: false, code: 'not-a-working-copy', detail: dir } }
        const memberTicket = ticket('fake-1', 'o/cms', 11, { title: 'CMS fix' })
        const productMemberTicket = ticket('fake-1', 'o/srv', 12, { title: 'Backend fix' })
        const productRootTicket = ticket('fake-1', 'o/mirabia', 13, { title: 'Product root' })
        const fake = fakeKind([memberTicket, productMemberTicket, productRootTicket])
        fake.list.mockImplementation(async () => listing(
          { key: 'o/cms', url: `${svnRoot}/KitV2/CmsTemplateWagtail`, tickets: [memberTicket] },
          { key: 'o/srv', url: `${svnRoot}/Mirabia/SrvMirabiaBackend`, tickets: [productMemberTicket] },
          { key: 'o/mirabia', url: `${svnRoot}/Mirabia`, tickets: [productRootTicket] },
        ))
        fake.definition.refOf = async (address) => {
          const match = /^https:\/\/tracker\.test\/(o\/\w+)\/issues\/(\d+)$/.exec(address)
          return match ? { tracker: 'fake-1', project: match[1]!, ticket: match[2]! } : null
        }
        read = vi.fn(async (refs: TicketRef[]): Promise<TrackerResult<TrackerTicket[]>> => ({ ok: true,
          value: refs.map((entry) => [memberTicket, productMemberTicket, productRootTicket]
            .find((candidate) => candidate.ref.project === entry.project && candidate.ref.ticket === entry.ticket)!) }))
        settings.trackers = [{ ...instance('fake-1', 'fake'), writeTriage: false, assignOnStart: false }]
        const snapin = snapinOf(fake.definition)
        snapin.shown(ctx, {}, null)
        await settle(snapin)
        const launched: { item: SnapinItem; spec: LaunchSpec }[] = []
        let sessions = 0
        ctx.startNow = vi.fn(async (key: string) => {
          const listed = await snapin.list(ctx) as { ok: true; items: SnapinItem[] }
          const item = listed.items.find((entry) => entry.key === key)!
          const spec = await snapin.launchSpec(ctx, {}, item, `a${sessions + 1}`)
          if ('hold' in spec) return { ok: false as const, detail: spec.hold }
          const sessionId = `s${++sessions}`
          launched.push({ item, spec })
          snapshot.sessions.push({ ...SessionInfoOf(sessionId), title: `281-${spec.number} - ${spec.title}` } as SessionInfo)
          return { ok: true as const, attemptId: `a${sessions}`, sessionId }
        })

        // Collection member in WT and product member in WC both launch with cwd = member directory.
        expect(await snapin.open({ url: 'https://tracker.test/o/cms/issues/11', isolation: 'wt' }, ctx)).toMatchObject({ ok: true })
        expect(await snapin.open({ url: 'https://tracker.test/o/srv/issues/12', isolation: 'wc' }, ctx)).toMatchObject({ ok: true })
        // Product group root repository launches without cwd.
        expect(await snapin.open({ url: 'https://tracker.test/o/mirabia/issues/13', isolation: 'wt' }, ctx)).toMatchObject({ ok: true })

        expect(launched[0]!.item).toMatchObject({ group: 'KitV2', mode: 'wt', projectDirectory: cms })
        expect(launched[0]!.spec.directory).toEqual({ mode: 'project', categoryId: 'apps', projectPath: kit, cwd: cms })
        expect(launched[1]!.item).toMatchObject({ group: 'Mirabia', mode: 'wc', projectDirectory: backend })
        expect(launched[1]!.spec.directory).toEqual({ mode: 'project', categoryId: 'apps', projectPath: mirabia, cwd: backend })
        expect(launched[2]!.item).toMatchObject({ group: 'Mirabia', mode: 'wt', projectDirectory: mirabia })
        expect(launched[2]!.spec.directory).toEqual({ mode: 'project', categoryId: 'apps', projectPath: mirabia })
        expect(await snapin.boundProjectPath('fake-1', 'o/cms', ctx)).toBe(cms)
        expect(await snapin.boundProjectPath('fake-1', 'o/mirabia', ctx)).toBe(mirabia)
      })

      it('opens once through the real snap-in manager: a second and a concurrent open answer the same session', async () => {
        const root = await mkdtemp(join(tmpdir(), 'tickets-open-manager-'))
        const project = join(root, 'Jamat')
        await mkdir(project, { recursive: true })
        vi.stubEnv('JAMAT_V3_LOCAL_STATE_DIR', root)
        const catalog = { categoryId: 'apps', categoryPath: root, projectPath: project }
        ctx.projects = { projects: async () => [catalog] }
        ctx.svn = { ...ctx.svn, urlOf: async (dir: string): Promise<SvnResult<string>> => (await realpath(dir)) === (await realpath(project))
          ? { ok: true, value: `${svnRoot}/Jamat` } : { ok: false, code: 'not-a-working-copy', detail: dir } }
        const created: string[] = []
        const createSession = vi.fn(async (spec: Parameters<SnapinContext['sessions']['createSession']>[0],
          origin: Parameters<SnapinContext['sessions']['createSession']>[1]) => {
          const sessionId = `w${created.push(origin.callerOperationId!)}`
          snapshot.sessions.push({ sessionId, callerOperationId: origin.callerOperationId, life: 'live', kind: 'agent',
            title: `281-${spec.number} - ${spec.title}`, tabTitle: '', directory: { mode: 'adHoc', path: project } } as SessionInfo)
          return { ok: true as const, value: { sessionId, tabTitle: 'Worker' } }
        })
        const { snapin } = await openable([ticket('fake-1', 'o/jamat', 42, { title: 'Checkout fails' })])
        const manager = new SnapinsManager({ definitions: [snapin], directory: join(root, 'orchestrator', 'fixture', 'development', 'snapins'),
          settings: () => ({ limit: 4, agents: ['claude'], workerPrompts: { claude: 'Work {pass}' }, kinds: {} }), onChanged: vi.fn(), report,
          now: () => now, ports: { sessions: { ...ctx.sessions, createSession }, svn: ctx.svn, projects: ctx.projects } })
        try {
          manager.wake()
          // The tick itself, not a 1 s poll: it writes the snap-in state files.
          while (manager['ticking']) await manager['ticking']
          expect(manager.list().kinds[0]?.state).toBe('idle')
          const real = manager.contextOf('tickets')!
          const first = await snapin.open({ url: url(42) }, real)
          expect(first).toMatchObject({ ok: true, value: { sessionId: 'w1', reused: false, title: '281-i42 - Checkout fails' } })
          expect(await snapin.open({ url: url(42) }, real)).toMatchObject({ ok: true, value: { sessionId: 'w1', reused: true } })
          expect(createSession).toHaveBeenCalledOnce()
          expect(createSession.mock.calls[0]![0]).toMatchObject({ ticket: { stage: 'implement', tickets: [{ ticket: '42' }] },
            agent: { agentId: 'antigravity', model: 'gemini-4-neon-high' } })

          // The session ended and its attempt settled: two concurrent opens of the next stage start one session.
          snapshot.sessions[0] = { ...snapshot.sessions[0]!, life: 'ended' }
          await manager['kinds'].get('tickets')!.store.update((doc) => {
            doc.attempts[0]!.phase = 'ended'
            return doc
          })
          const [a, b] = await Promise.all([snapin.open({ url: url(42), stage: 'plan' }, real), snapin.open({ url: url(42), stage: 'plan' }, real)])
          expect(createSession).toHaveBeenCalledTimes(2)
          expect([a, b].map((answer) => answer.ok && answer.value.sessionId)).toEqual(['w2', 'w2'])
          expect((await groups())[0]?.overrides).toBeUndefined()
        } finally {
          await manager.stop()
          vi.unstubAllEnvs()
          await rm(root, { recursive: true, force: true })
        }
      })

      const writable = (fake: { definition: TrackerKind }) => {
        fake.definition.capabilities = { ...fake.definition.capabilities, write: { stage: true, comment: true, assign: true, close: true } }
      }
      const attemptOf = (itemKey: string, attemptId: string, sessionId: string): AttemptRecord => ({ attemptId, itemKey, title: 'Group', group: 'Jamat',
        mode: 'wt', projectDirectory: '/catalog/Jamat', agentId: 'antigravity', phase: 'review', createdAt: now, appliedThrough: 0, leaseHeld: false, sessionId })

      it('seeds the Finish of an implement session with applying its items, then closing its tickets, and of a plan session with moving them to implement', async () => {
        const { snapin, fake, specs } = await openable([ticket('fake-1', 'o/jamat', 42), ticket('fake-1', 'o/jamat', 43)])
        writable(fake)
        expect(await snapin.open({ url: url(42) }, ctx)).toMatchObject({ ok: true })
        expect(await snapin.open({ url: url(43), stage: 'plan' }, ctx)).toMatchObject({ ok: true })
        expect(specs.map((spec) => spec.finishActions)).toEqual([
          [{ id: 'apply-items', kind: 'afterCommit.command', title: 'Apply items', payload: { attempt: expect.any(String), source: 'ticket' } },
            { id: 'ticket-close', kind: 'ticket.close', title: 'Close #42',
            payload: { tickets: [{ tracker: 'fake-1', project: 'o/jamat', ticket: '42' }], comment: 'Done in the Jamat ticket session i42 - Ticket 42.' } }],
          [{ id: 'ticket-stage', kind: 'ticket.stage', title: 'Move #43 to implement',
            payload: { tickets: [{ tracker: 'fake-1', project: 'o/jamat', ticket: '43' }], stage: 'implement' } }],
        ])
        expect(() => TicketsSnapin.finishActionOf({ workStage: 'huge' as never }, [], '')).toThrow('Unknown ticket stage huge')
      })

      it('seeds only applying the items when the tracker cannot close or its writing is off, and nothing for a plan stage then', async () => {
        const { snapin, fake, specs } = await openable([ticket('fake-1', 'o/jamat', 42), ticket('fake-1', 'o/jamat', 43)])
        expect(await snapin.open({ url: url(42) }, ctx)).toMatchObject({ ok: true })
        writable(fake)
        settings.trackers[0] = { ...settings.trackers[0]!, writeTriage: false, assignOnStart: false }
        expect(await snapin.open({ url: url(43), stage: 'plan' }, ctx)).toMatchObject({ ok: true })
        expect(specs.map((spec) => spec.finishActions)).toEqual([
          [{ id: 'apply-items', kind: 'afterCommit.command', title: 'Apply items', payload: { attempt: expect.any(String), source: 'ticket' } }], undefined])
      })

      it('moves the group to implement after a plan Finish, and the next open starts the implement session', async () => {
        const { snapin, startNow } = await openable([ticket('fake-1', 'o/jamat', 42)])
        expect(await snapin.open({ url: url(42), stage: 'plan' }, ctx)).toMatchObject({ ok: true, value: { sessionId: 's1', stage: 'plan' } })
        const [planned] = await groups()
        results = [{ tag: 'a1', result: 'committed' } as WorktreeResultDto]
        snapshot.sessions[0] = { ...snapshot.sessions[0]!, life: 'ended', worktree: { kind: 'svn' } as SessionInfo['worktree'],
          worktreeView: { phase: 'landed' } as SessionInfo['worktreeView'] }
        expect(await snapin.evidence(ctx, attemptOf(planned!.key, 'a1', 's1'))).toEqual({ published: true, detail: '1 ticket moved to implement' })
        expect(await groups()).toEqual([expect.objectContaining({ workStage: 'implement', level: 'implement', advancedAttempt: 'a1' })])
        expect((await groups())[0]!.completedAt).toBeUndefined()
        views = [view(planned!.key, { phase: 'completed', sessionId: 's1', attemptId: 'a1' })]
        const work = async () => tables(await projectOf(snapin)).find((entry) => entry.title === 'Work · Jamat')!.rows[0]
        expect((await work()).cells.state.text).toBe('ready to start')

        expect(await snapin.open({ url: url(42) }, ctx)).toMatchObject({ ok: true, value: { sessionId: 's2', stage: 'implement', reused: false } })
        expect(startNow).toHaveBeenCalledTimes(2)
      })

      it('moves the group on when the person commits the plan after the agent exited, and then completes the implement group', async () => {
        const tickets = [ticket('fake-1', 'o/jamat', 42)]
        const { snapin } = await openable(tickets)
        expect(await snapin.open({ url: url(42), stage: 'plan' }, ctx)).toMatchObject({ ok: true, value: { sessionId: 's1' } })
        snapshot.sessions[0] = { ...snapshot.sessions[0]!, life: 'ended', worktree: { kind: 'svn', worktreePath: 'Q:/wt/s1' } as SessionInfo['worktree'],
          worktreeView: { phase: 'landed' } as SessionInfo['worktreeView'] }
        views = [view(views[0]!.key, { phase: 'ended', sessionId: 's1', attemptId: 'a1', endedReason: 'ended-without-result', mode: 'wt' })]
        results = [{ tag: 'a1', result: 'committed' } as WorktreeResultDto]
        await snapin.list(ctx)
        expect((await groups())[0]).toMatchObject({ workStage: 'implement', advancedAttempt: 'a1' })
        const asked = vi.mocked(ctx.sessions.worktreeResults).mock.calls.length
        now += 60_000
        await snapin.list(ctx)
        expect(vi.mocked(ctx.sessions.worktreeResults).mock.calls.length).toBe(asked)

        expect(await snapin.open({ url: url(42) }, ctx)).toMatchObject({ ok: true, value: { sessionId: 's2', stage: 'implement' } })
        snapshot.sessions[1] = { ...snapshot.sessions[1]!, life: 'ended', worktree: { kind: 'svn', worktreePath: 'Q:/wt/s2' } as SessionInfo['worktree'],
          worktreeView: { phase: 'landed' } as SessionInfo['worktreeView'] }
        views = [view(views[0]!.key, { phase: 'ended', sessionId: 's2', attemptId: 'a2', endedReason: 'ended-without-result', mode: 'wt' })]
        results = [{ tag: 'a2', result: 'committed' } as WorktreeResultDto]
        tickets[0] = { ...tickets[0]!, state: 'closed' }
        await snapin.list(ctx)
        expect((await groups())[0]).toMatchObject({ closed: 1, completedAt: now })
        expect((await snapin.logOf('s2', ctx)).at(-1)).toMatchObject({ title: 'Closed', detail: '1 ticket closed' })
      })

      it('opens the implement stage of a ticket whose label already says implement, even if its group still reads plan', async () => {
        const tickets = [ticket('fake-1', 'o/jamat', 42)]
        const { snapin } = await openable(tickets)
        expect(await snapin.open({ url: url(42), stage: 'plan' }, ctx)).toMatchObject({ ok: true, value: { stage: 'plan' } })
        snapshot.sessions[0] = { ...snapshot.sessions[0]!, life: 'ended', worktreeView: { phase: 'removed' } as SessionInfo['worktreeView'] }
        views = [view(views[0]!.key, { phase: 'ended', sessionId: 's1', attemptId: 'a1' })]
        tickets[0] = { ...tickets[0]!, stage: 'implement' }
        expect(await snapin.open({ url: url(42) }, ctx)).toMatchObject({ ok: true, value: { sessionId: 's2', stage: 'implement' } })
      })

      it('moves a WC plan group on when its worker published the plan', async () => {
        const body = `${WorkSpecBlock.openConst}
isolation: wc
${WorkSpecBlock.closeConst}`
        const { snapin } = await openable([ticket('fake-1', 'o/jamat', 42, { body })])
        expect(await snapin.open({ url: url(42), stage: 'plan' }, ctx)).toMatchObject({ ok: true })
        const [planned] = await groups()
        const attempt = { ...attemptOf(planned!.key, 'a1', 's1'), mode: 'wc' as const }
        expect(await snapin.evidence(ctx, { ...attempt, outcome: { kind: 'ready', detail: '', at: now } })).toEqual({ published: false })
        expect(await snapin.evidence(ctx, { ...attempt, outcome: { kind: 'published', detail: '', at: now } }))
          .toEqual({ published: true, detail: '1 ticket moved to implement' })
      })

      it('keeps the assignment after a bare agent exit with an open worktree, and refuses a second open naming that session', async () => {
        const { snapin, startNow } = await openable([ticket('fake-1', 'o/jamat', 42)])
        expect(await snapin.open({ url: url(42) }, ctx)).toMatchObject({ ok: true, value: { sessionId: 's1' } })
        expect(assign).toHaveBeenCalledOnce()
        snapshot.sessions[0] = { ...snapshot.sessions[0]!, life: 'ended', worktree: { kind: 'svn', worktreePath: 'Q:/wt/s1' } as SessionInfo['worktree'],
          worktreeView: { phase: 'active' } as SessionInfo['worktreeView'] }
        views = [view(views[0]!.key, { phase: 'ended', sessionId: 's1', attemptId: 'a1', endedReason: 'ended-without-result', mode: 'wt' })]
        await snapin.list(ctx)
        expect(await snapin.open({ url: url(42) }, ctx)).toEqual({ ok: false, code: 'worktree-open', sessionId: 's1',
          detail: 'o/jamat#42 still has the worktree of 281-i42 - Ticket 42: Finish or Discard it first' })
        expect(startNow).toHaveBeenCalledOnce()
        expect(assign).toHaveBeenCalledOnce()
        expect((await groups())[0]).toMatchObject({ assigned: [TicketGroups.ticketKey({ tracker: 'fake-1', project: 'o/jamat', ticket: '42' })] })
      })

      it('releases on a Discard after the agent exited: unassigns what Jamat assigned and opens again', async () => {
        const { snapin } = await openable([ticket('fake-1', 'o/jamat', 42, { assignee: null })])
        expect(await snapin.open({ url: url(42) }, ctx)).toMatchObject({ ok: true, value: { sessionId: 's1' } })
        snapshot.sessions[0] = { ...snapshot.sessions[0]!, life: 'ended', worktree: { kind: 'svn', worktreePath: 'Q:/wt/s1' } as SessionInfo['worktree'],
          worktreeView: { phase: 'removed' } as SessionInfo['worktreeView'] }
        views = [view(views[0]!.key, { phase: 'ended', sessionId: 's1', attemptId: 'a1', endedReason: 'ended-without-result', mode: 'wt' })]
        read.mockImplementation(async (refs: TicketRef[]) => ({ ok: true, value: refs.map((entry) => ticket('fake-1', 'o/jamat', Number(entry.ticket),
          { assignee: { id: '1', label: 'Me' } })) }))
        results = [{ tag: 'a1', result: 'discarded' } as WorktreeResultDto]
        assign.mockClear()
        await snapin.list(ctx)
        expect(assign.mock.calls.map(([ref, userId]) => [ref.ticket, userId])).toEqual([['42', null]])
        expect((await groups())[0]).toMatchObject({ releasedAttempt: 'a1', assigned: [] })
        assign.mockClear()
        await snapin.list(ctx)
        expect(assign).not.toHaveBeenCalled()
      })

      it('shows the pre- and post-actions of each session of a ticket in its action log', async () => {
        const tickets = [ticket('fake-1', 'o/jamat', 42, { title: 'Checkout fails' })]
        const { snapin } = await openable(tickets)
        expect(await snapin.open({ url: url(42), stage: 'plan' }, ctx)).toMatchObject({ ok: true, value: { sessionId: 's1' } })
        tickets[0] = { ...tickets[0]!, assignee: { id: '1', label: 'Me' } }
        const [planned] = await groups()
        results = [{ tag: 'a1', result: 'committed' } as WorktreeResultDto]
        snapshot.sessions[0] = { ...snapshot.sessions[0]!, life: 'ended', worktree: { kind: 'svn' } as SessionInfo['worktree'],
          worktreeView: { phase: 'landed' } as SessionInfo['worktreeView'] }
        await snapin.evidence(ctx, attemptOf(planned!.key, 'a1', 's1'))
        views = [view(planned!.key, { phase: 'completed', sessionId: 's1', attemptId: 'a1' })]
        expect(await snapin.open({ url: url(42) }, ctx)).toMatchObject({ ok: true, value: { sessionId: 's2' } })
        const titles = async (sessionId: string) => (await snapin.logOf(sessionId, ctx)).map((row) => [row.title, row.state, row.detail])
        expect(await titles('s1')).toEqual([
          ['Ticket resolved', 'done', 'o/jamat#42 Checkout fails'],
          ['Assigned', 'done', 'o/jamat#42 to Me'],
          ['Worktree', 'done', 'Q:/wt/s1'],
          ['Prompt sent', 'done', 'plan stage prompt'],
          ['Moved to implement', 'done', '1 ticket moved to implement'],
        ])
        expect(await titles('s2')).toEqual([
          ['Ticket resolved', 'done', 'o/jamat#42 Checkout fails'],
          ['Worktree', 'done', 'Q:/wt/s2'],
          ['Prompt sent', 'done', 'implement stage prompt'],
        ])
        expect(await snapin.logOf('elsewhere', ctx)).toEqual([])
      })

      it('opens a WC work spec in the project copy and gives the session the overrides of this open only', async () => {
        const body = `${WorkSpecBlock.openConst}\nisolation: wc\n${WorkSpecBlock.closeConst}`
        const { snapin } = await openable([ticket('fake-1', 'o/jamat', 42, { body })])
        expect(await snapin.open({ url: url(42), agent: 'codex' }, ctx)).toMatchObject({ ok: true })
        const [group] = await groups()
        expect(group).toMatchObject({ mode: 'wc' })
        expect(group!.overrides).toBeUndefined()
      })

      it('records parentSessionId on the ticket launchSpec once and omits unknown parents', async () => {
        const { snapin, specs } = await openable([ticket('fake-1', 'o/jamat', 42)])
        snapshot.sessions.push({ sessionId: 'caller-1', title: '177 - Caller', life: 'live' } as SessionInfo)
        expect(await snapin.open({ url: url(42), parentSessionId: 'caller-1' }, ctx)).toMatchObject({ ok: true })
        expect(specs.at(-1)?.session).toMatchObject({ parent: { sessionId: 'caller-1', kind: 'ticket' } })
        expect((await groups())[0]?.parentSessionId).toBeUndefined()

        const { snapin: snapin2, specs: specs2 } = await openable([ticket('fake-1', 'o/jamat', 43)])
        expect(await snapin2.open({ url: url(43), parentSessionId: 'missing-caller' }, ctx)).toMatchObject({ ok: true })
        expect(specs2.at(-1)?.session?.parent).toBeUndefined()
      })

      it('resolves a ticket URL to its active group key, single-ticket fallback key, or unknown-url', async () => {
        const { snapin } = await openable([ticket('fake-1', 'o/jamat', 42), ticket('fake-1', 'o/jamat', 43)])
        const beforeOpen = await snapin.resolveTicketUrl(url(42))
        expect(beforeOpen).toEqual({
          ok: true,
          value: {
            itemKeys: [TicketGroups.keyOf('fake-1', [{ tracker: 'fake-1', project: 'o/jamat', ticket: '42' }])],
            primaryKey: TicketGroups.keyOf('fake-1', [{ tracker: 'fake-1', project: 'o/jamat', ticket: '42' }]),
            ticket: null,
            url: url(42),
          },
        })
        expect(await snapin.open({ url: url(42) }, ctx)).toMatchObject({ ok: true })
        const [group] = await groups()
        expect(await snapin.resolveTicketUrl(url(42))).toEqual({
          ok: true,
          value: { itemKeys: [group!.key], primaryKey: group!.key, ticket: 'o/jamat#42', url: 'https://tracker.test/o/jamat/42' },
        })
        expect(await snapin.resolveTicketUrl('https://elsewhere.test/o/jamat/issues/42')).toMatchObject({
          ok: false,
          code: 'unknown-url',
        })
      })
    })

    describe('completion and release', () => {
      async function running(mode: 'wt' | 'wc') {
        const tickets = [ticket('fake-1', 'o/jamat', 42), ticket('fake-1', 'o/jamat', 48)]
        const { snapin } = await shownSnapin(tickets)
        const { group } = await solved(snapin, ['42', '48'], { level: 'implement', mode })
        const attempt: AttemptRecord = { attemptId: 'a1', itemKey: group.key, title: group.title, group: 'Jamat', mode, projectDirectory: '/catalog/Jamat',
          agentId: 'claude', phase: 'review', createdAt: now, appliedThrough: 0, leaseHeld: mode === 'wc', sessionId: 's1' }
        snapshot.sessions = [{ ...{} as SessionInfo, sessionId: 's1', life: 'ended', titleParts: { number: '233-i42', name: '' },
          ...(mode === 'wt' ? { worktree: { kind: 'svn' } as SessionInfo['worktree'], worktreeView: { phase: 'landed' } as SessionInfo['worktreeView'] } : {}) }]
        return { snapin, group, attempt, tickets }
      }
      const result = (kind: WorktreeResultDto['result'], tag = 'a1') => ({ tag, result: kind } as WorktreeResultDto)

      it('publishes a committed WT result once every ticket is closed, and counts the closed ones before', async () => {
        const { snapin, group, attempt, tickets } = await running('wt')
        results = [result('committed')]
        tickets[0] = { ...tickets[0], state: 'closed' }
        expect(await snapin.evidence(ctx, attempt)).toEqual({ published: false })
        expect((await groups())[0].closed).toBe(1)
        views = [view(group.key, { phase: 'review', attemptId: 'a1', sessionId: 's1' })]
        const work = async () => tables(await projectOf(snapin)).find((entry) => entry.title === 'Work · Jamat')!.rows[0]
        expect((await work()).cells.state.text).toBe('waits for review · 1 of 2 closed')
        tickets[1] = { ...tickets[1], state: 'closed' }
        expect(await snapin.evidence(ctx, attempt)).toEqual({ published: true, detail: '2 tickets closed' })
        expect((await groups())[0]).toMatchObject({ closed: 2, completedAt: now })
        views = [view(group.key, { phase: 'completed', attemptId: 'a1' })]
        expect((await work()).cells.state.text).toBe('done · 2 of 2 closed')
      })

      it('discards a discarded WT result and publishes nothing for a Git worktree or an open WT ending', async () => {
        const { snapin, attempt } = await running('wt')
        results = [result('discarded')]
        expect(await snapin.evidence(ctx, attempt)).toEqual({ discarded: true })
        results = [result('committed'), result('discarded', 'other')]
        snapshot.sessions[0] = { ...snapshot.sessions[0], worktree: { kind: 'git' } as SessionInfo['worktree'] }
        expect(await snapin.evidence(ctx, attempt)).toEqual({ published: false })
        snapshot.sessions[0] = { ...snapshot.sessions[0], worktree: { kind: 'svn' } as SessionInfo['worktree'],
          worktreeView: { phase: 'active' } as SessionInfo['worktreeView'] }
        expect(await snapin.evidence(ctx, attempt)).toEqual({ published: false })
      })

      it('releases a group whose WT was discarded: only the assignment Jamat made is undone, once', async () => {
        const { snapin, group, attempt, tickets } = await running('wt')
        settings.trackers[0] = { ...settings.trackers[0]!, writeTriage: true, assignOnStart: true }
        await snapin['runtime']!.store.update((doc) => ({ ...doc, groups: doc.groups.map((entry) => ({ ...entry,
          assigned: [TicketGroups.ticketKey(tickets[0]!.ref)] })) }))
        tickets[0] = { ...tickets[0]!, assignee: { id: '1', label: 'Me' } }
        tickets[1] = { ...tickets[1]!, assignee: { id: '1', label: 'Me' } }
        results = [result('discarded')]
        expect(await snapin.evidence(ctx, attempt)).toEqual({ discarded: true })
        expect(assign.mock.calls.map(([ref, userId]) => [ref.ticket, userId])).toEqual([['42', null]])
        expect((await groups())[0]).toMatchObject({ releasedAttempt: 'a1', assigned: [] })
        expect((await snapin.logOf('s1', ctx)).at(-1)).toMatchObject({ title: 'Released', state: 'done', detail: 'unassigned o/jamat#42' })
        assign.mockClear()
        expect(await snapin.evidence(ctx, attempt)).toEqual({ discarded: true })
        expect(assign).not.toHaveBeenCalled()
        expect(group.key).toBeTruthy()
      })

      it('writes one release when a Release press and a listing release the same attempt at once', async () => {
        const { snapin, group, tickets } = await running('wt')
        settings.trackers[0] = { ...settings.trackers[0]!, writeTriage: true, assignOnStart: true }
        await snapin['runtime']!.store.update((doc) => ({ ...doc, groups: doc.groups.map((entry) => ({ ...entry,
          assigned: [TicketGroups.ticketKey(tickets[0]!.ref)] })) }))
        tickets[0] = { ...tickets[0]!, assignee: { id: '1', label: 'Me' } }
        views = [view(group.key, { phase: 'ended', attemptId: 'a1', sessionId: 's1', endedReason: 'ended-without-result', mode: 'wt' })]
        results = [result('discarded')]
        await Promise.all([press(snapin, 'tickets.release', [group.key]), snapin.list(ctx)])
        expect((await groups())[0]!.log?.filter((entry) => entry.step === 'released')).toHaveLength(1)
      })

      it('publishes a WC attempt with outcome closed and every ticket closed, but not outcome ready or a failed read', async () => {
        const { snapin, attempt, tickets } = await running('wc')
        tickets[0] = { ...tickets[0], state: 'closed' }
        tickets[1] = { ...tickets[1], state: 'closed' }
        expect(await snapin.evidence(ctx, { ...attempt, outcome: { kind: 'ready', detail: '', at: now } })).toEqual({ published: false })
        read.mockResolvedValueOnce({ ok: false, error: { kind: 'unreachable', detail: 'down' } })
        expect(await snapin.evidence(ctx, { ...attempt, outcome: { kind: 'closed', detail: '', at: now } })).toEqual({ published: false })
        expect((await groups())[0].closed).toBe(0)
        expect(await snapin.evidence(ctx, { ...attempt, outcome: { kind: 'closed', detail: '', at: now } }))
          .toEqual({ published: true, detail: '2 tickets closed' })
      })

      it('lists a completed group in Work for 14 days, then prunes it', async () => {
        const { group } = await running('wc')
        await new TicketsStore(directory, { report }).update((doc) => ({ ...doc,
          groups: doc.groups.map((entry) => ({ ...entry, closed: 2, completedAt: now })) }))
        const reopened = snapinOf()
        now += 14 * day
        expect(await reopened.list(ctx)).toMatchObject({ ok: true, items: [{ key: group.key }] })
        now += 1
        expect(await reopened.list(ctx)).toEqual({ ok: true, items: [] })
        expect(await groups()).toEqual([])
      })

      it('releases an ended group back to ready to start, with its WC lease, and refuses while the attempt works', async () => {
        const { snapin, group } = await running('wc')
        views = [view(group.key, { phase: 'working', attemptId: 'a1', sessionId: 's1' })]
        expect(await press(snapin, 'tickets.release', [group.key])).toEqual({ kind: 'refused', code: 'refused',
          detail: 'The worker session is still open: close the worker session first' })
        views = [view(group.key, { phase: 'review', attemptId: 'a1' })]
        expect(await press(snapin, 'tickets.release', [group.key])).toMatchObject({ kind: 'refused' })
        views = [view(group.key, { phase: 'ended', attemptId: 'a1', endedReason: 'ended-without-result', mode: 'wc' })]
        const work = async () => tables(await projectOf(snapin)).find((entry) => entry.title === 'Work · Jamat')!.rows[0]
        expect(await work()).toMatchObject({ cells: { state: { text: 'ended without a result' } },
          actions: [{ id: 'shared.restart', label: 'Retry' }, { id: 'tickets.release', label: 'Release tickets' }] })
        expect(await press(snapin, 'tickets.release', [group.key])).toEqual({ kind: 'done', release: [group.key] })
        expect((await groups())[0].releasedAttempt).toBe('a1')
        expect(await work()).toMatchObject({ cells: { state: { text: 'ready to start' } }, actions: [{ id: 'shared.solveSelected', label: 'Start' }] })
        // Writing is off on this tracker, so Release made no tracker calls.
        expect(read).not.toHaveBeenCalled()
        expect(assign).not.toHaveBeenCalled()
      })

      it('assigns open members on start when writing and assignOnStart are on, and holds on assign failure', async () => {
        const tickets = [ticket('fake-1', 'o/jamat', 42), ticket('fake-1', 'o/jamat', 48)]
        const { snapin } = await shownSnapin(tickets)
        settings.trackers[0] = { ...settings.trackers[0]!, writeTriage: true, assignOnStart: true }
        const { group, item } = await solved(snapin, ['42', '48'], { level: 'implement', mode: 'wt' })

        const spec = await snapin.launchSpec(ctx, {}, item, 'abcdef12-3456')
        expect(assign.mock.calls.map(([ref, userId]) => [ref.ticket, userId])).toEqual([['42', '1'], ['48', '1']])
        expect(spec).toMatchObject({ work: { tracker: { assigned: true } } })
        expect((await groups())[0]?.assigned).toEqual([TicketGroups.ticketKey(tickets[0]!.ref), TicketGroups.ticketKey(tickets[1]!.ref)])

        // Assign off or writing off: no assign call.
        assign.mockClear()
        settings.trackers[0] = { ...settings.trackers[0]!, writeTriage: true, assignOnStart: false }
        expect(await snapin.launchSpec(ctx, {}, item, 'abcdef12-0001')).toMatchObject({ work: { tracker: { assigned: false } } })
        expect(assign).not.toHaveBeenCalled()
        settings.trackers[0] = { ...settings.trackers[0]!, writeTriage: false, assignOnStart: false }
        expect(await snapin.launchSpec(ctx, {}, item, 'abcdef12-0002')).toMatchObject({ work: { tracker: { assigned: false } } })
        expect(assign).not.toHaveBeenCalled()

        // Failure on #48 holds and returns no launch spec.
        settings.trackers[0] = { ...settings.trackers[0]!, writeTriage: true, assignOnStart: true }
        assign.mockImplementation(async (ref) => ref.ticket === '48'
          ? { ok: false, error: { kind: 'other', detail: 'PATCH answered 503' } } : { ok: true, value: undefined })
        expect(await snapin.launchSpec(ctx, {}, item, 'abcdef12-0003'))
          .toEqual({ hold: 'could not assign o/jamat#48: PATCH answered 503' })
        expect(group.key).toBeTruthy()
      })

      it('unassigns on Release only what Jamat assigned and is still ours, a person\'s assignment staying, and keeps the group ended if unassign fails', async () => {
        const { snapin, group, tickets } = await running('wc')
        settings.trackers[0] = { ...settings.trackers[0]!, writeTriage: true, assignOnStart: true }
        // Jamat assigned #42; a person assigned #48 to the same tracker user before the open.
        await snapin['runtime']!.store.update((doc) => ({ ...doc, groups: doc.groups.map((entry) => ({ ...entry,
          assigned: [TicketGroups.ticketKey(tickets[0]!.ref)] })) }))
        tickets[0] = { ...tickets[0]!, assignee: { id: '1', label: 'Me' } }
        tickets[1] = { ...tickets[1]!, assignee: { id: '1', label: 'Me' } }
        views = [view(group.key, { phase: 'ended', attemptId: 'a1', endedReason: 'ended-without-result', mode: 'wc' })]

        // Failure keeps the group ended with its detail.
        assign.mockResolvedValueOnce({ ok: false, error: { kind: 'other', detail: 'PATCH answered 503' } })
        expect(await press(snapin, 'tickets.release', [group.key])).toEqual({
          kind: 'refused', code: 'refused', detail: 'could not unassign o/jamat#42: PATCH answered 503',
        })
        expect((await groups())[0]?.releasedAttempt).toBeUndefined()

        // Success unassigns #42 and leaves #48, which a person assigned, alone.
        assign.mockClear()
        assign.mockResolvedValue({ ok: true, value: undefined })
        expect(await press(snapin, 'tickets.release', [group.key])).toEqual({ kind: 'done', release: [group.key] })
        expect(assign.mock.calls.map(([ref, userId]) => [ref.ticket, userId])).toEqual([['42', null]])
        expect((await groups())[0]).toMatchObject({ releasedAttempt: 'a1', assigned: [] })
      })

      it('still unassigns tickets Jamat assigned at start on Release after Write triage is turned off (D11)', async () => {
        const tickets = [ticket('fake-1', 'o/jamat', 42), ticket('fake-1', 'o/jamat', 48)]
        const { snapin } = await shownSnapin(tickets)
        settings.trackers[0] = { ...settings.trackers[0]!, writeTriage: true, assignOnStart: true }
        const { group, item } = await solved(snapin, ['42', '48'], { level: 'implement', mode: 'wc' })
        assign.mockResolvedValue({ ok: true, value: undefined })
        expect(await snapin.launchSpec(ctx, {}, item, 'abcdef12-0010')).toMatchObject({ work: { tracker: { assigned: true } } })
        expect((await groups())[0]?.assigned).toEqual([
          TicketGroups.ticketKey(tickets[0]!.ref),
          TicketGroups.ticketKey(tickets[1]!.ref),
        ])

        // Turn Write triage off while the worker runs; Release still undoes the assignments Jamat made.
        settings.trackers[0] = { ...settings.trackers[0]!, writeTriage: false, assignOnStart: false }
        tickets[0] = { ...tickets[0]!, assignee: { id: '1', label: 'Me' } }
        tickets[1] = { ...tickets[1]!, assignee: { id: '1', label: 'Me' } }
        views = [view(group.key, { phase: 'ended', attemptId: 'abcdef12-0010', endedReason: 'ended-without-result', mode: 'wc' })]
        assign.mockClear()
        expect(await press(snapin, 'tickets.release', [group.key])).toEqual({ kind: 'done', release: [group.key] })
        expect(assign.mock.calls.map(([ref, userId]) => [ref.ticket, userId])).toEqual([['42', null], ['48', null]])
        expect((await groups())[0]).toMatchObject({ releasedAttempt: 'abcdef12-0010', assigned: [] })
      })

      it('resolves plan-session ticket references via snapshot, binding or probe and refuses read-only, unknown or malformed refs', async () => {
        const fake = kindOf('fake')
        fake.definition.capabilities = { ...fake.definition.capabilities, write: { ...fake.definition.capabilities.write, close: true } }
        const probeRead = vi.fn(async (refs: TicketRef[]): Promise<TrackerResult<TrackerTicket[]>> => {
          const hit = refs.find((r) => r.project === 'extra/Repo' && r.ticket === '7')
          return hit ? { ok: true, value: [ticket(hit.tracker, hit.project, 7)] } : { ok: true, value: [] }
        })
        fake.definition.open = () => ({
          list: fake.list, whoami: async () => ({ ok: true, value: { id: '1', label: 'Me' } }),
          read: probeRead, setStage: async () => ({ ok: true, value: { label: '' } }),
          upsertMarkedComment: async () => ({ ok: true, value: undefined }), assign: async () => ({ ok: true, value: undefined }),
          close: async () => ({ ok: true, value: { alreadyClosed: false } }), labelUsage: async () => ({ ok: true, value: [] }),
          relabel: async () => ({ ok: true, value: undefined }),
        })
        settings.trackers = [{ ...instance('fake-1', 'fake'), writeTriage: true }]
        settings.bindings = [{ tracker: 'fake-1', project: 'o/bound', target: { categoryId: 'apps', projectPath: directory } }]
        const snapin = snapinOf(fake.definition)

        expect(await snapin.resolveTicket('../bad#1')).toMatchObject({ ok: false })
        expect(await snapin.resolveTicket('o/bound#0')).toMatchObject({ ok: false })
        expect(await snapin.resolveTicket('O/Bound#12')).toEqual({ ok: true, ticket: { tracker: 'fake-1', project: 'o/bound', ticket: '12' } })
        expect(await snapin.resolveTicket('extra/Repo#7')).toEqual({ ok: true, ticket: { tracker: 'fake-1', project: 'extra/Repo', ticket: '7' } })
        expect(await snapin.resolveTicket('nobody/Repo#1')).toMatchObject({ ok: false, detail: 'no configured tracker holds nobody/Repo' })

        settings.trackers = [{ ...instance('fake-1', 'fake'), writeTriage: false }]
        expect(await snapin.resolveTicket('o/bound#12')).toMatchObject({ ok: false, detail: expect.stringContaining('writing is off') })
      })
    })
  })
})
