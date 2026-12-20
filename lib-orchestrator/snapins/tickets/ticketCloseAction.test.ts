import { describe, expect, it, vi } from 'vitest'

import { TicketCloseAction } from './ticketCloseAction'
import { TicketsSettingsSchema, type TicketsSettings } from './ticketsSettings'
import type { TicketRef, TicketTracker, TrackerInstance, TrackerKind, TrackerResult } from './trackers/ticketTracker.types'
import { TrackerRegistry } from './trackers/trackerRegistry'

const signal = new AbortController().signal
const ref = (ticket: string): TicketRef => ({ tracker: 'fake-1', project: 'o/jamat', ticket })

function fixture(options: {
  writeTriage?: boolean
  canClose?: boolean
  appliedOf?: (attemptId: string) => readonly string[] | null
  onClosed?: (refs: readonly TicketRef[], revisions: readonly string[]) => void
} = {}) {
  const closed = new Set<string>()
  const comments: { ticket: string; comment: string }[] = []
  const close = vi.fn(async (entry: TicketRef, comment: string): Promise<TrackerResult<{ alreadyClosed: boolean }>> => {
    if (failing.has(entry.ticket)) return { ok: false, error: { kind: 'other', detail: 'PATCH answered 503' } }
    if (closed.has(entry.ticket)) return { ok: true, value: { alreadyClosed: true } }
    comments.push({ ticket: entry.ticket, comment })
    closed.add(entry.ticket)
    return { ok: true, value: { alreadyClosed: false } }
  })
  const failing = new Set<string>()
  const kind = { kind: 'fake', title: 'Fake', rules: ['all'], fields: [], validate: () => null, detect: async () => null, refOf: async () => null,
    defaults: { rule: { kind: 'all' }, writeTriage: true, assignOnStart: false, fields: {} },
    capabilities: { priority: null, types: null, waiting: false, dependencies: 'none',
      write: { stage: false, comment: false, assign: false, close: options.canClose ?? true } },
    open: (): TicketTracker => ({ close, whoami: vi.fn(), list: vi.fn(), read: vi.fn(), setStage: vi.fn(), upsertMarkedComment: vi.fn(), assign: vi.fn(), labelUsage: vi.fn(), relabel: vi.fn() }) } as TrackerKind
  const instance: TrackerInstance = { id: 'fake-1', kind: 'fake', label: 'GitLab ČVUT', fields: {}, rule: { kind: 'all' },
    writeTriage: options.writeTriage ?? true, assignOnStart: false }
  const settings: TicketsSettings = { ...TicketsSettingsSchema.empty(), trackers: [instance] }
  const deps = options.appliedOf || options.onClosed
    ? { appliedOf: options.appliedOf, onClosed: options.onClosed }
    : undefined
  const action = new TicketCloseAction(new TrackerRegistry([kind]), { read: () => settings }, deps)
  return { action, close, closed, comments, failing }
}

describe('TicketCloseAction', () => {
  it('closes each ticket with the comment and the revisions, and a second run finds them closed and answers ok', async () => {
    const f = fixture()
    const payload = { tickets: [ref('42'), ref('55')], comment: 'Fixed: checkout reports its exit code.' }
    expect(f.action.validate(payload)).toBeNull()
    expect(await f.action.run(payload, { root: 'C:/repo', revisions: ['1234'] }, signal)).toEqual({ ok: true })
    expect(f.comments).toEqual([{ ticket: '42', comment: 'Fixed: checkout reports its exit code.\n\nClosed against r1234.' },
      { ticket: '55', comment: 'Fixed: checkout reports its exit code.\n\nClosed against r1234.' }])
    expect(await f.action.run(payload, { root: 'C:/repo', revisions: ['1234'] }, signal)).toEqual({ ok: true })
    expect(f.comments).toHaveLength(2)
    expect(f.close).toHaveBeenCalledTimes(4)
  })

  it('stops at a failing ticket and names it, the first one staying closed', async () => {
    const f = fixture()
    f.failing.add('55')
    expect(await f.action.run({ tickets: [ref('42'), ref('55'), ref('60')], comment: 'Fixed.' }, { root: 'C:/repo', revisions: ['7'] }, signal))
      .toEqual({ ok: false, detail: 'o/jamat#55: PATCH answered 503' })
    expect([...f.closed]).toEqual(['42'])
    expect(f.close).toHaveBeenCalledTimes(2)
  })

  it('refuses a tracker with writing off without any call, and an unknown tracker at validation', async () => {
    const off = fixture({ writeTriage: false })
    expect(await off.action.run({ tickets: [ref('42')], comment: 'Fixed.' }, { root: 'C:/repo', revisions: ['7'] }, signal))
      .toEqual({ ok: false, detail: 'writing is off for GitLab ČVUT' })
    expect(off.close).not.toHaveBeenCalled()
    const f = fixture()
    expect(f.action.validate({ tickets: [{ tracker: 'gone-1', project: 'o/jamat', ticket: '42' }], comment: 'Fixed.' })).toBe('unknown tracker gone-1')
    expect(f.action.validate({ tickets: [], comment: 'Fixed.' })).toBe('name 1 to 40 tickets')
    expect(f.action.validate({ tickets: Array.from({ length: 41 }, (_, index) => ref(String(index + 1))), comment: 'x' })).toBe('name 1 to 40 tickets')
    expect(f.action.validate({ tickets: [ref('42')], comment: ' ' })).toBe('the closing comment is empty')
    await expect(fixture({ canClose: false }).action.run({ tickets: [ref('42')], comment: 'Fixed.' }, { root: 'C:/repo', revisions: ['7'] }, signal))
      .resolves.toEqual({ ok: false, detail: 'GitLab ČVUT cannot close tickets' })
  })

  it('leaves out the revision line when the person runs a close whose commit was not proven', async () => {
    const f = fixture()
    expect(await f.action.run({ tickets: [ref('42')], comment: 'Fixed.' }, { root: 'C:/repo', revisions: [] }, signal)).toEqual({ ok: true })
    expect(f.comments).toEqual([{ ticket: '42', comment: 'Fixed.' }])
  })

  it('closes a conditional plan ticket only when every required item is applied, otherwise skips naming missing items', async () => {
    let applied = ['U1']
    const f = fixture({ appliedOf: (attemptId) => attemptId === 'a1' ? applied : [] })
    const first = TicketCloseAction.whenApplied('a1', ref('21'), ['U1'], 'H1')
    const second = TicketCloseAction.whenApplied('a1', ref('22'), ['U1', 'U2'], 'H1')
    expect(first.id).toBe('ticket-close:o/jamat#21')
    expect(second.id).toBe('ticket-close:o/jamat#22')
    expect(f.action.validate(first.payload)).toBeNull()
    expect(await f.action.run(first.payload, { root: 'C:/repo', revisions: ['100'] }, signal)).toEqual({ ok: true })
    expect(await f.action.run(second.payload, { root: 'C:/repo', revisions: ['100'] }, signal))
      .toEqual({ ok: true, skipped: true, detail: 'left open: U2 not applied' })
    expect([...f.closed]).toEqual(['21'])

    applied = ['U1', 'U2']
    expect(await f.action.run(second.payload, { root: 'C:/repo', revisions: ['100'] }, signal)).toEqual({ ok: true })
    expect([...f.closed]).toEqual(['21', '22'])
  })

  it('invokes onClosed for all closed tickets and for tickets closed prior to a failure', async () => {
    const closedEvents: { refs: readonly TicketRef[]; revisions: readonly string[] }[] = []
    const f = fixture({ onClosed: (refs, revisions) => closedEvents.push({ refs, revisions }) })
    expect(await f.action.run({ tickets: [ref('42'), ref('55')], comment: 'Fixed.' }, { root: 'C:/repo', revisions: ['1234'] }, signal))
      .toEqual({ ok: true })
    expect(closedEvents).toEqual([{ refs: [ref('42'), ref('55')], revisions: ['1234'] }])

    closedEvents.length = 0
    f.failing.add('60')
    expect(await f.action.run({ tickets: [ref('43'), ref('60'), ref('61')], comment: 'Fixed.' }, { root: 'C:/repo', revisions: ['1235'] }, signal))
      .toEqual({ ok: false, detail: 'o/jamat#60: PATCH answered 503' })
    expect(closedEvents).toEqual([{ refs: [ref('43')], revisions: ['1235'] }])
  })
})
