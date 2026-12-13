import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { TicketsSettingsSchema } from './ticketsSettings'
import { TicketsStore, type TrackerSnapshot } from './ticketsStore'
import type { TriageProposal } from './triage/triageSchema'
import type { TrackerKind } from './trackers/ticketTracker.types'

describe('TicketsStore', () => {
  let directory: string
  const report = vi.fn()
  const store = () => new TicketsStore(directory, { report })
  const snapshot = (tracker: string): TrackerSnapshot => ({ schemaVersion: 1, tracker, fetchedAt: 1000, error: null,
    me: { id: '7', label: 'Me' }, projects: [{ fetchedAt: 1000, totalOpen: 1, error: null,
      project: { key: 'o/r', name: 'o/r', url: 'https://tracker.test/o/r', locators: [{ kind: 'svn', url: 'http://svn.test/svn/o/r' }] },
      tickets: [{ ref: { tracker, project: 'o/r', ticket: '4' }, displayRef: 'o/r#4', url: 'https://tracker.test/o/r/issues/4', number: 4,
        title: 'Four', state: 'open', priority: 'high', type: 'bug', labels: ['type/bug'], waiting: null, stage: null, blockedBy: [],
        assignee: null, authorId: '7', createdAt: 10, updatedAt: 20 }] }] })

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'tickets-store-'))
    report.mockClear()
  })
  afterEach(async () => { await rm(directory, { recursive: true, force: true }) })

  it('reads absence as the empty schema 1 document and persists the first update', async () => {
    const source = store()
    const empty = await source.read()
    expect(empty).toEqual({ ok: true, document: { schemaVersion: 1, ui: { source: 'all', showEmpty: false, tracker: null },
      groups: [], proposals: [], runs: [] } })
    expect(await source.update((doc) => ({ ...doc, ui: { ...doc.ui, showEmpty: true } }))).toBe(true)
    expect(await store().read()).toMatchObject({ ok: true, document: { ui: { showEmpty: true } } })
  })

  it.each([JSON.stringify({ schemaVersion: 2, ui: { source: 'all', showEmpty: false, tracker: null }, groups: [], proposals: [], runs: [] }), '{'])(
    'latches an unreadable state, refuses writes and leaves the file as it was: %s', async (raw) => {
      await writeFile(join(directory, 'tickets.json'), raw)
      const source = store()
      expect(await source.read()).toHaveProperty('latched')
      expect(await source.update((doc) => doc)).toBe(false)
      expect(await readFile(join(directory, 'tickets.json'), 'utf8')).toBe(raw)
      expect(report).toHaveBeenCalledWith(expect.stringContaining('latched'))
    },
  )

  const proposal = (id: string): TriageProposal => ({
    id, binding: 'project:aaaaaaaaaaaa', tracker: 'fake-1', project: 'o/r', createdAt: 1000,
    profile: 'claude', model: null, inputCount: 0, fingerprints: {}, groups: [], notReady: [],
  })

  it('gives each update a fresh copy, so a change to the argument never reaches the stored state', async () => {
    const source = store()
    await source.update((doc) => {
      doc.proposals.push(proposal('leaked'))
      return { ...doc, proposals: [] }
    })
    expect(await source.read()).toMatchObject({ ok: true, document: { proposals: [] } })
    const read = await source.read()
    if (!read.ok) throw new Error(read.latched)
    read.document.proposals.push(proposal('outside'))
    expect(await source.read()).toMatchObject({ ok: true, document: { proposals: [] } })
  })

  it('applies two concurrent updates in order', async () => {
    const source = store()
    const first = source.update((doc) => ({ ...doc, proposals: [...doc.proposals, proposal('a')] }))
    const second = source.update((doc) => ({ ...doc, proposals: [...doc.proposals, proposal('b')] }))
    expect(await Promise.all([first, second])).toEqual([true, true])
    expect(await store().read()).toMatchObject({ ok: true, document: { proposals: [{ id: 'a' }, { id: 'b' }] } })
  })

  it('refuses an update whose result breaks the schema and keeps the previous state', async () => {
    const source = store()
    expect(await source.update((doc) => ({ ...doc, schemaVersion: 2 as 1 }))).toBe(false)
    expect(await source.read()).toMatchObject({ ok: true, document: { schemaVersion: 1 } })
    expect(await source.update((doc) => doc)).toBe(true)
  })

  it('saves a tracker snapshot and reads a corrupt or foreign one as none', async () => {
    const source = store()
    expect(await source.snapshot('fake-1')).toBeNull()
    expect(await source.saveSnapshot(snapshot('fake-1'))).toBe(true)
    expect(await store().snapshot('fake-1')).toEqual(snapshot('fake-1'))
    await writeFile(join(directory, 'trackers', 'fake-1.json'), '{"schemaVersion":1')
    expect(await store().snapshot('fake-1')).toBeNull()
    await writeFile(join(directory, 'trackers', 'fake-2.json'), JSON.stringify(snapshot('fake-1')))
    expect(await store().snapshot('fake-2')).toBeNull()
    expect(await source.saveSnapshot(snapshot('fake-1'))).toBe(true)
    expect(await source.read()).toHaveProperty('ok', true)
  })

  it('reads a snapshot saved before stages: each ticket level is its stage (plan-coop-deep as plan-coop), an unknown one none', async () => {
    const saved = snapshot('fake-1')
    const legacy = (level: string | null) => ({ ...saved, projects: saved.projects.map((project) => ({ ...project,
      tickets: project.tickets.map(({ stage: _stage, ...rest }) => ({ ...rest, level })) })) })
    await mkdir(join(directory, 'trackers'), { recursive: true })
    for (const [level, stage] of [['plan-coop-deep', 'plan-coop'], ['implement', 'implement'], ['huge', null], [null, null]] as const) {
      await writeFile(join(directory, 'trackers', 'fake-1.json'), JSON.stringify(legacy(level)))
      const read = await store().snapshot('fake-1')
      expect(read?.projects[0]!.tickets[0]).toMatchObject({ stage })
      expect(read?.projects[0]!.tickets[0]).not.toHaveProperty('level')
    }
  })

  it('refuses a snapshot id that would leave the trackers directory', async () => {
    await mkdir(join(directory, 'trackers'), { recursive: true })
    const source = store()
    expect(await source.saveSnapshot(snapshot('../escape'))).toBe(false)
    expect(await source.snapshot('../escape')).toBeNull()
  })
})

describe('TicketsSettingsSchema', () => {
  const instance = (extra: Record<string, unknown> = {}) => ({ id: 'fake-1', kind: 'fake', label: 'Fake', fields: { path: 'x' },
    rule: { kind: 'all' }, writeTriage: true, assignOnStart: true, ...extra })
  const kind: Pick<TrackerKind, 'kind' | 'rules' | 'validate'> = { kind: 'fake', rules: ['all', 'assignedToMe'],
    validate: (fields) => fields.path ? null : 'path is required' }

  it('forces assignOnStart off when writeTriage is off', () => {
    expect(TicketsSettingsSchema.parse({ trackers: [instance({ writeTriage: false })], bindings: [] }))
      .toMatchObject({ ok: true, value: { trackers: [{ writeTriage: false, assignOnStart: false }] } })
    expect(TicketsSettingsSchema.parse({ trackers: [instance()], bindings: [] }))
      .toMatchObject({ ok: true, value: { trackers: [{ assignOnStart: true }] } })
  })

  it('refuses a duplicate tracker id, an id that is not <kind>-<n> and a project bound twice', () => {
    expect(TicketsSettingsSchema.parse({ trackers: [instance(), instance()], bindings: [] }))
      .toEqual({ ok: false, detail: 'Tracker id fake-1 is used twice' })
    expect(TicketsSettingsSchema.parse({ trackers: [instance({ id: 'other-1' })], bindings: [] })).toHaveProperty('ok', false)
    expect(TicketsSettingsSchema.parse({ trackers: [instance({ id: 'fake' })], bindings: [] })).toHaveProperty('ok', false)
    const bound = { tracker: 'fake-1', project: 'o/r', target: null }
    expect(TicketsSettingsSchema.parse({ trackers: [instance()], bindings: [bound, { ...bound, target: { categoryId: 'c', projectPath: '/p' } }] }))
      .toEqual({ ok: false, detail: 'Project o/r of tracker fake-1 is bound twice' })
  })

  it('checks each tracker against its kind', () => {
    expect(TicketsSettingsSchema.check({ trackers: [instance()], bindings: [] }, [kind])).toHaveProperty('ok', true)
    expect(TicketsSettingsSchema.check({ trackers: [instance()], bindings: [] }, [])).toHaveProperty('ok', false)
    expect(TicketsSettingsSchema.check({ trackers: [instance({ rule: { kind: 'any', mentionsMe: true } })], bindings: [] }, [kind]))
      .toEqual({ ok: false, detail: 'Tracker fake-1 does not offer the concern rule option mentionsMe' })
    expect(TicketsSettingsSchema.check({ trackers: [instance({ rule: { kind: 'any' } })], bindings: [] }, [kind])).toHaveProperty('ok', false)
    expect(TicketsSettingsSchema.check({ trackers: [instance({ fields: {} })], bindings: [] }, [kind]))
      .toEqual({ ok: false, detail: 'Tracker fake-1: path is required' })
  })
})
