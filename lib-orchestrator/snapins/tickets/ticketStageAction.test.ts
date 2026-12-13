import { describe, expect, it, vi } from 'vitest'

import { TicketStageAction } from './ticketStageAction'
import { TicketsSettingsSchema, type TicketsSettings } from './ticketsSettings'
import type { TicketRef, TicketStage, TicketTracker, TrackerInstance, TrackerKind, TrackerResult } from './trackers/ticketTracker.types'
import { TrackerRegistry } from './trackers/trackerRegistry'

const signal = new AbortController().signal
const ref = (ticket: string): TicketRef => ({ tracker: 'fake-1', project: 'o/jamat', ticket })

function fixture(options: { writeTriage?: boolean; canStage?: boolean } = {}) {
  const failing = new Set<string>()
  const staged: { ticket: string; stage: TicketStage | null }[] = []
  const setStage = vi.fn(async (entry: TicketRef, stage: TicketStage | null): Promise<TrackerResult<{ label: string }>> => {
    if (failing.has(entry.ticket)) return { ok: false, error: { kind: 'other', detail: 'POST answered 503' } }
    staged.push({ ticket: entry.ticket, stage })
    return { ok: true, value: { label: `stage/${String(stage)}` } }
  })
  const kind = { kind: 'fake', title: 'Fake', rules: ['all'], fields: [], validate: () => null, detect: async () => null, refOf: async () => null,
    defaults: { rule: { kind: 'all' }, writeTriage: true, assignOnStart: false, fields: {} },
    capabilities: { priority: null, types: null, waiting: false, dependencies: 'none',
      write: { stage: options.canStage ?? true, comment: false, assign: false, close: false } },
    open: (): TicketTracker => ({ setStage, whoami: vi.fn(), list: vi.fn(), read: vi.fn(), close: vi.fn(), upsertMarkedComment: vi.fn(), assign: vi.fn(), labelUsage: vi.fn(), relabel: vi.fn() }) } as TrackerKind
  const instance: TrackerInstance = { id: 'fake-1', kind: 'fake', label: 'GitLab ČVUT', fields: {}, rule: { kind: 'all' },
    writeTriage: options.writeTriage ?? true, assignOnStart: false }
  const settings: TicketsSettings = { ...TicketsSettingsSchema.empty(), trackers: [instance] }
  const action = new TicketStageAction(new TrackerRegistry([kind]), { read: () => settings })
  return { action, setStage, staged, failing }
}

describe('TicketStageAction', () => {
  it('moves each ticket to the stage after the commit, also when the commit was not proven', async () => {
    const f = fixture()
    const payload = { tickets: [ref('42'), ref('55')], stage: 'implement' }
    expect(f.action.kind).toBe('ticket.stage')
    expect(f.action.validate(payload)).toBeNull()
    expect(await f.action.run(payload, { root: 'C:/repo', revisions: ['1234'] }, signal)).toEqual({ ok: true })
    expect(await f.action.run(payload, { root: 'C:/repo', revisions: [] }, signal)).toEqual({ ok: true })
    expect(f.staged).toEqual([{ ticket: '42', stage: 'implement' }, { ticket: '55', stage: 'implement' },
      { ticket: '42', stage: 'implement' }, { ticket: '55', stage: 'implement' }])
  })

  it('stops at a failing ticket and names it', async () => {
    const f = fixture()
    f.failing.add('55')
    expect(await f.action.run({ tickets: [ref('42'), ref('55'), ref('60')], stage: 'implement' }, { root: 'C:/repo', revisions: ['7'] }, signal))
      .toEqual({ ok: false, detail: 'o/jamat#55: POST answered 503' })
    expect(f.staged).toEqual([{ ticket: '42', stage: 'implement' }])
  })

  it('refuses writing off and a tracker that cannot write stages before any call, and checks the payload', async () => {
    const off = fixture({ writeTriage: false })
    expect(await off.action.run({ tickets: [ref('42')], stage: 'implement' }, { root: 'C:/repo', revisions: ['7'] }, signal))
      .toEqual({ ok: false, detail: 'writing is off for GitLab ČVUT' })
    expect(off.setStage).not.toHaveBeenCalled()
    const unable = fixture({ canStage: false })
    expect(await unable.action.run({ tickets: [ref('42')], stage: 'implement' }, { root: 'C:/repo', revisions: ['7'] }, signal))
      .toEqual({ ok: false, detail: 'GitLab ČVUT cannot write ticket stages' })
    expect(unable.setStage).not.toHaveBeenCalled()
    const f = fixture()
    expect(f.action.validate({ tickets: [{ tracker: 'gone-1', project: 'o/jamat', ticket: '42' }], stage: 'implement' })).toBe('unknown tracker gone-1')
    expect(f.action.validate({ tickets: [], stage: 'implement' })).toBe('name 1 to 40 tickets')
    expect(f.action.validate({ tickets: [ref('42')], stage: 'huge' })).toBe('the stage must be plan, plan-coop or implement')
    expect(f.action.validate('x')).toBe('the payload must be an object')
  })
})
