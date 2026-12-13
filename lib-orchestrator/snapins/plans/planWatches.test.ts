import { mkdtemp, realpath, rm } from 'node:fs/promises'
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
})
