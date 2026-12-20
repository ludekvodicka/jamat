import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { PlanWatches } from './planWatches'

describe('PlanWatches', () => {
  let directory: string
  let now: number

  beforeEach(async () => {
    directory = await realpath(await mkdtemp(join(tmpdir(), 'plan-watches-')))
    now = 1_000
  })
  afterEach(async () => { await rm(directory, { recursive: true, force: true }) })

  it('persists one watch per file, carries pending events across replacement and clears cleanly', async () => {
    const file = join(directory, 'plan.md')
    const store = new PlanWatches(directory, { now: () => now, report: vi.fn() })
    const first = store.set(file, { sessionId: 's1', text: 'wake 1' }, ['a1:r1:done'])
    expect(first.replaced).toBeNull()
    expect(first.watch).toMatchObject({ path: file, sessionId: 's1', text: 'wake 1', since: 1_000, seen: ['a1:r1:done'], events: [] })
    expect(store.addEvent(file, 'a1:r1:done', 1_100)).toBe(false)
    expect(store.addEvent(file, 'a2:r2:done', 1_200)).toBe(true)
    expect(store.addEvent(file, 'a2:r2:done', 1_300)).toBe(false)
    expect(store.addEvent(file, 'a3:released', 1_400)).toBe(true)
    const firstEventId = store.get(file)!.events[0]!.id
    await store.note([firstEventId], 'delivered', 1_500)

    now = 2_000
    const second = store.set(file.toUpperCase(), { sessionId: 's2', text: 'wake 2' }, ['a4:r4:done'])
    expect(second.replaced?.sessionId).toBe('s1')
    expect(store.all()).toHaveLength(1)
    expect(second.watch.events).toHaveLength(1)
    expect(second.watch.events[0]).toMatchObject({ key: 'a3:released', state: 'pending' })
    expect(second.watch.seen).toEqual(expect.arrayContaining(['a1:r1:done', 'a2:r2:done', 'a3:released', 'a4:r4:done']))

    const reloaded = new PlanWatches(directory, { now: () => now, report: vi.fn() })
    expect(reloaded.get(file)).toEqual(second.watch)
    expect(reloaded.clear(file)?.sessionId).toBe('s2')
    expect(reloaded.clear(file)).toBeNull()
    expect(reloaded.all()).toEqual([])
  })

  it('tracks attempted, delivered and expired state transitions', async () => {
    const file = join(directory, 'plan.md')
    const store = new PlanWatches(directory, { now: () => now, report: vi.fn() })
    store.set(file, { sessionId: 's1', text: 'wake' }, [])
    store.addEvent(file, 'k1', 1_000)
    store.addEvent(file, 'k2', 1_100)
    const [e1, e2] = store.get(file)!.events
    await store.note([e1!.id], 'attempted', 1_200)
    await store.note([e1!.id], 'expired', 2_000)
    await store.note([e2!.id], 'delivered', 2_100)
    expect(store.get(file)!.events).toEqual([
      expect.objectContaining({ id: e1!.id, attempts: 1, state: 'expired' }),
      expect.objectContaining({ id: e2!.id, attempts: 0, state: 'delivered' }),
    ])
  })

  it('loads an older watches.json without onPhases or seenPhases and carries pending events on replacement', async () => {
    const file = join(directory, 'legacy.md')
    await writeFile(join(directory, 'watches.json'), JSON.stringify({
      schemaVersion: 1,
      watches: [{
        path: file,
        sessionId: 's1',
        text: 'wake 1',
        since: 900,
        seen: ['a0:released'],
        events: [{ id: 'ev-1', key: 'a0:released', at: 950, attempts: 0, state: 'pending' }],
      }],
    }), 'utf8')
    const store = new PlanWatches(directory, { now: () => now, report: vi.fn() })
    const loaded = store.get(file)
    expect(loaded).toEqual({
      path: file,
      sessionId: 's1',
      text: 'wake 1',
      onPhases: [],
      since: 900,
      seen: ['a0:released'],
      seenPhases: {},
      events: [{ id: 'ev-1', key: 'a0:released', at: 950, attempts: 0, state: 'pending' }],
    })
    expect(store.observePhases(file, { a1: 'review' }, 1_100)).toBe(false)

    const replaced = store.set(file, { sessionId: 's2', text: 'wake 2', onPhases: ['review', 'waiting', 'review'] }, [], { a1: 'review' })
    expect(replaced.watch.onPhases).toEqual(['review', 'waiting'])
    expect(replaced.watch.seenPhases).toEqual({ a1: 'review' })
    expect(replaced.watch.events).toEqual([{ id: 'ev-1', key: 'a0:released', at: 950, attempts: 0, state: 'pending' }])
  })

  it('tracks phase transitions in observePhases: entering wakes, staying does not, leaving and re-entering wakes again', async () => {
    const file = join(directory, 'plan.md')
    const store = new PlanWatches(directory, { now: () => now, report: vi.fn() })
    store.set(file, { sessionId: 's1', text: 'wake', onPhases: ['review', 'blocked'] }, [], { a1: 'working' })

    expect(store.observePhases(file, { a1: 'working' }, 1_100)).toBe(false)
    expect(store.get(file)!.events).toEqual([])

    expect(store.observePhases(file, { a1: 'review' }, 1_200)).toBe(true)
    expect(store.get(file)!.events).toHaveLength(1)
    expect(store.get(file)!.events[0]).toMatchObject({ key: 'a1:phase:review', state: 'pending' })

    // Staying in review adds nothing.
    expect(store.observePhases(file, { a1: 'review' }, 1_300)).toBe(false)
    expect(store.get(file)!.events).toHaveLength(1)
    await store.note([store.get(file)!.events[0]!.id], 'delivered', 1_350)

    // Leaving review updates seenPhases without waking.
    expect(store.observePhases(file, { a1: 'working' }, 1_400)).toBe(true)
    expect(store.get(file)!.events).toHaveLength(1)

    // Re-entering review adds a second wake even though an earlier review event is in settled history.
    expect(store.observePhases(file, { a1: 'review' }, 1_500)).toBe(true)
    expect(store.get(file)!.events).toHaveLength(2)
    expect(store.get(file)!.events[1]).toMatchObject({ key: 'a1:phase:review', state: 'pending' })

    // Unlisted phase (waiting) updates seenPhases without waking; listed phase (blocked) wakes.
    expect(store.observePhases(file, { a1: 'waiting' }, 1_600)).toBe(true)
    expect(store.get(file)!.events).toHaveLength(2)
    expect(store.observePhases(file, { a1: 'blocked' }, 1_700)).toBe(true)
    expect(store.get(file)!.events).toHaveLength(3)
    expect(store.get(file)!.events[2]).toMatchObject({ key: 'a1:phase:blocked', state: 'pending' })
  })

  it('supports exact item keys (such as ticket group keys) with normalizeKey and persists across reload', () => {
    const itemKey = 'tickets:0123456789abcdef'
    const store = new PlanWatches(directory, { now: () => now, report: vi.fn(), normalizeKey: (key) => key, subject: 'Ticket watches' })
    const saved = store.set(itemKey, { sessionId: 'origin', text: 'ticket wake', onPhases: ['review', 'waiting', 'blocked'] }, [], { a1: 'pending' })
    expect(saved.watch.path).toBe(itemKey)
    expect(store.get(itemKey)?.sessionId).toBe('origin')
    expect(store.observePhases(itemKey, { a1: 'review' }, 1_200)).toBe(true)
    expect(store.get(itemKey)?.events).toHaveLength(1)

    const reloaded = new PlanWatches(directory, { now: () => now, report: vi.fn(), normalizeKey: (key) => key, subject: 'Ticket watches' })
    expect(reloaded.get(itemKey)).toEqual(store.get(itemKey))
    expect(reloaded.clear(itemKey)?.sessionId).toBe('origin')
    expect(reloaded.get(itemKey)).toBeNull()
  })
})
