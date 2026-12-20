import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { TimedSessionsStore } from './timedSessionsStore'
import type { TimedSessionRunRecord } from './timedSessionsApi.types'

describe('TimedSessionsStore', () => {
  const dirs: string[] = []

  afterEach(async () => {
    for (const dir of dirs.splice(0))
      await rm(dir, { recursive: true, force: true })
  })

  async function makeDir(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'jamat-timed-store-'))
    dirs.push(dir)
    return dir
  }

  function makeRun(index: number, overrides: Partial<TimedSessionRunRecord> = {}): TimedSessionRunRecord {
    const baseMs = Date.parse('2026-12-11T07:00:00.000Z') + index * 60_000
    return {
      runId: `run-${String(index).padStart(4, '0')}`,
      scheduleId: 'sched-1',
      scheduleName: 'Morning scan',
      trigger: 'schedule',
      scheduledFor: new Date(baseMs).toISOString(),
      at: new Date(baseMs).toISOString(),
      status: 'started',
      sessionId: `sess-${index}`,
      sessionTitle: `100 - Morning scan`,
      ...overrides,
    }
  }

  it('persists and reloads runtime state atomically and prunes removed schedule ids', async () => {
    const dir = await makeDir()
    const reports: string[] = []
    const store = new TimedSessionsStore({ directory: dir, report: (m) => reports.push(m) })
    await store.load()
    const run = makeRun(1)
    await store.updateState((state) => {
      state.lastEvaluatedAt = '2026-12-11T07:30:00.000Z'
      state.schedules['sched-1'] = { lastFiredSlot: '2026-12-11T07:30', lastRun: run }
      state.schedules['stale'] = { lastFiredSlot: '2026-12-10T07:30', lastRun: null }
    })
    await store.pruneSchedules(new Set(['sched-1']))

    const reloaded = new TimedSessionsStore({ directory: dir, report: (m) => reports.push(m) })
    const state = await reloaded.load()
    expect(state.lastEvaluatedAt).toBe('2026-12-11T07:30:00.000Z')
    expect(Object.keys(state.schedules)).toEqual(['sched-1'])
    expect(state.schedules['sched-1']?.lastFiredSlot).toBe('2026-12-11T07:30')
    expect(reports).toEqual([])
  })

  it('recovers gracefully from corrupt state.json and skips corrupt history lines', async () => {
    const dir = await makeDir()
    const reports: string[] = []
    await writeFile(join(dir, 'state.json'), '{not-json', 'utf8')
    await writeFile(
      join(dir, 'history.jsonl'),
      `not-json\n${JSON.stringify(makeRun(1))}\n{"bad":true}\n`,
      'utf8',
    )
    const nowMs = Date.parse('2026-12-11T12:00:00.000Z')
    const store = new TimedSessionsStore({ directory: dir, report: (m) => reports.push(m), now: () => nowMs })
    const state = await store.load()
    expect(state).toEqual({ lastEvaluatedAt: null, schedules: {} })
    expect(reports).toHaveLength(1)

    const history = await store.readHistory()
    expect(history).toHaveLength(1)
    expect(history[0]?.runId).toBe('run-0001')
  })

  it('orders history newest-first with runId tie-break and compacts to 500 entries / 30 days', async () => {
    const dir = await makeDir()
    const nowMs = Date.parse('2026-12-11T12:00:00.000Z')
    const store = new TimedSessionsStore({ directory: dir, report: () => undefined, now: () => nowMs })

    // Equal timestamps: must sort descending by runId deterministically
    const sameAt = '2026-12-11T08:00:00.000Z'
    await store.appendRun(makeRun(1, { runId: 'run-a', at: sameAt }))
    await store.appendRun(makeRun(2, { runId: 'run-b', at: sameAt }))
    // Expired run (> 30 days old)
    await store.appendRun(makeRun(3, { runId: 'run-old', at: '2026-10-01T08:00:00.000Z' }))
    // Different schedule
    await store.appendRun(makeRun(4, { runId: 'run-other', scheduleId: 'sched-2', at: '2026-12-11T09:00:00.000Z' }))

    const all = await store.readHistory()
    expect(all.map((r) => r.runId)).toEqual(['run-other', 'run-b', 'run-a'])

    const onlySched1 = await store.readHistory({ scheduleId: 'sched-1' })
    expect(onlySched1.map((r) => r.runId)).toEqual(['run-b', 'run-a'])

    // Test 500-entry cap compaction
    for (let i = 0; i < 520; i += 1)
      await store.appendRun(makeRun(i + 10, { at: new Date(nowMs - (600 - i) * 1_000).toISOString() }))
    await store.compact()
    const compacted = await store.readHistory({ limit: 600 })
    expect(compacted).toHaveLength(TimedSessionsStore.maxHistoryEntriesConst)
  })

  it('folds append-only auto-closed lines onto their run, bounds notes, preserves old lines and compacts cleanly', async () => {
    const dir = await makeDir()
    const nowMs = Date.parse('2026-12-14T12:00:00.000Z')
    const store = new TimedSessionsStore({ directory: dir, report: () => undefined, now: () => nowMs })

    // Old single-line entry without autoClosed still reads cleanly alongside folded entries.
    const oldRun = makeRun(1, { runId: 'run-old-format', at: '2026-12-14T07:00:00.000Z' })
    const closedRun = makeRun(2, { runId: 'run-closed', at: '2026-12-14T08:00:00.000Z' })
    const blankNoteRun = makeRun(3, { runId: 'run-blank-note', at: '2026-12-14T09:00:00.000Z' })
    await store.appendRun(oldRun)
    await store.appendRun(closedRun)
    await store.appendRun(blankNoteRun)

    const longNote = `  ${'A'.repeat(TimedSessionsStore.maxAutoCloseNoteCharactersConst + 250)}  `
    await store.appendRunAutoClose({
      runId: 'run-closed',
      scheduleId: 'sched-1',
      at: '2026-12-14T08:04:00.000Z',
      note: longNote,
    })
    await store.appendRunAutoClose({
      runId: 'run-blank-note',
      scheduleId: 'sched-1',
      at: '2026-12-14T09:03:00.000Z',
      note: '   ',
    })
    // Orphan auto-closed line with no matching launch line must be ignored and dropped on compaction.
    await store.appendRunAutoClose({
      runId: 'run-orphan',
      scheduleId: 'sched-1',
      at: '2026-12-14T09:05:00.000Z',
      note: 'Orphan',
    })

    const rawBefore = (await readFile(join(dir, 'history.jsonl'), 'utf8')).trim().split('\n')
    expect(rawBefore).toHaveLength(6)
    expect('autoClosed' in JSON.parse(rawBefore[1]!)).toBe(false)
    expect(JSON.parse(rawBefore[3]!)).toMatchObject({ kind: 'auto-closed', runId: 'run-closed' })

    const folded = await store.readHistory()
    expect(folded.map((entry) => entry.runId)).toEqual(['run-blank-note', 'run-closed', 'run-old-format'])
    expect(folded[0]?.autoClosed).toEqual({ at: '2026-12-14T09:03:00.000Z' })
    expect(folded[1]?.autoClosed?.at).toBe('2026-12-14T08:04:00.000Z')
    expect(folded[1]?.autoClosed?.note?.length).toBe(TimedSessionsStore.maxAutoCloseNoteCharactersConst)
    expect(folded[1]?.autoClosed?.note?.endsWith('…')).toBe(true)
    expect(folded[2]?.autoClosed).toBeUndefined()

    await store.compact()
    const rawAfter = (await readFile(join(dir, 'history.jsonl'), 'utf8')).trim().split('\n')
    // 3 start lines + 2 auto-closed lines; orphan line removed.
    expect(rawAfter).toHaveLength(5)
    expect(await store.readHistory()).toEqual(folded)

    // Verify state.json strips any autoClosed field so older builds never reject state.json.
    await store.updateState((state) => {
      state.schedules['sched-1'] = { lastFiredSlot: '2026-12-14T08:00', lastRun: folded[1]! }
    })
    const diskState = JSON.parse(await readFile(join(dir, 'state.json'), 'utf8')) as {
      schedules: Record<string, { lastRun: Record<string, unknown> }>
    }
    expect('autoClosed' in diskState.schedules['sched-1']!.lastRun).toBe(false)
  })
})
