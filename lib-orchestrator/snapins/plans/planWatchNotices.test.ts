import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { SessionNotifier } from '../../sessionManager/notifies/sessionNotifier'
import type { CommitActionRunRow } from '../../versioning/commitActions'
import { PlanWatches } from './planWatches'
import { PlanWatchNotices, type PlanWatchAttemptState } from './planWatchNotices'

describe('PlanWatchNotices', () => {
  let directory: string
  let file: string
  let now: number
  let watches: PlanWatches
  let attempts: PlanWatchAttemptState[]
  let runs: Map<string, Pick<CommitActionRunRow, 'runId' | 'actions'>[]>
  let notices: PlanWatchNotices

  beforeEach(async () => {
    directory = await realpath(await mkdtemp(join(tmpdir(), 'plan-watch-notices-')))
    file = join(directory, 'plan.md')
    now = 1_000
    watches = new PlanWatches(directory, { now: () => now, report: vi.fn() })
    attempts = []
    runs = new Map()
    notices = new PlanWatchNotices({
      watches,
      attempts: () => attempts,
      runs: (sessionId) => runs.get(sessionId) ?? [],
      now: () => now,
    })
  })
  afterEach(async () => { await rm(directory, { recursive: true, force: true }) })

  it('wakes once after Apply items finishes, ignores pending/running runs, and never repeats on the next pass', async () => {
    watches.set(file, { sessionId: 'coord', text: '/pp:work plan' }, notices.keysOf(file))
    attempts.push({ attemptId: 'a1', sessionId: 's1', holds: false })
    runs.set('s1', [{ runId: 'r1', actions: [{ id: 'apply-items', kind: 'afterCommit.command', title: 'Apply', state: 'running' }] }])
    expect(notices.pending()).toEqual([])

    runs.set('s1', [{ runId: 'r1', actions: [{ id: 'apply-items', kind: 'afterCommit.command', title: 'Apply', state: 'done' }] }])
    const deliver = vi.fn(async () => 'delivered' as const)
    const notifier = new SessionNotifier({
      sources: [notices],
      watch: { watched: () => [], observe: async () => {} },
      sessions: () => [],
      groups: () => new Map(),
      port: { deliver, taken: async () => true, holding: vi.fn() },
      now: () => now,
      report: vi.fn(),
    })
    await notifier.tick()
    expect(deliver).toHaveBeenCalledTimes(1)
    expect(deliver).toHaveBeenCalledWith('coord', '/pp:work plan', 1_000)

    await notifier.tick()
    expect(deliver).toHaveBeenCalledTimes(1)
    expect(notices.pending()).toEqual([])
  })

  it('wakes on Publish+Keep while still holding, and wakes again when the kept worktree is later discarded', async () => {
    watches.set(file, { sessionId: 'coord', text: '/pp:work plan' }, notices.keysOf(file))
    attempts.push({ attemptId: 'a1', sessionId: 's1', holds: true })
    runs.set('s1', [{ runId: 'r1', actions: [{ id: 'apply-items', kind: 'afterCommit.command', title: 'Apply', state: 'done' }] }])
    const first = notices.pending()
    expect(first).toHaveLength(1)
    await notices.note(first.map((item) => item.id), 'delivered', 1_100)
    expect(notices.pending()).toEqual([])

    attempts[0] = { attemptId: 'a1', sessionId: 's1', holds: false }
    const second = notices.pending()
    expect(second).toHaveLength(1)
    await notices.note(second.map((item) => item.id), 'delivered', 1_200)
    expect(notices.pending()).toEqual([])
  })

  it('wakes on Discard or WC end without a commit, stays quiet on Keep without publication, and wakes again after a Retry', async () => {
    watches.set(file, { sessionId: 'coord', text: '/pp:work plan' }, notices.keysOf(file))
    attempts.push({ attemptId: 'kept', sessionId: 'sk', holds: true })
    expect(notices.pending()).toEqual([])

    attempts.push({ attemptId: 'discarded', sessionId: 'sd', holds: false })
    const afterDiscard = notices.pending()
    expect(afterDiscard).toHaveLength(1)
    await notices.note(afterDiscard.map((item) => item.id), 'delivered', 1_100)

    attempts.push({ attemptId: 'wc', sessionId: 'sw', holds: false })
    const afterWc = notices.pending()
    expect(afterWc).toHaveLength(1)
    await notices.note(afterWc.map((item) => item.id), 'delivered', 1_200)

    attempts.push({ attemptId: 'retryable', sessionId: 'sr', holds: false })
    runs.set('sr', [{ runId: 'r1', actions: [{ id: 'apply-items', kind: 'afterCommit.command', title: 'Apply', state: 'failed' }] }])
    const afterFailed = notices.pending()
    expect(afterFailed.length).toBeGreaterThanOrEqual(1)
    await notices.note(afterFailed.map((item) => item.id), 'delivered', 1_300)

    runs.set('sr', [{ runId: 'r1', actions: [{ id: 'apply-items', kind: 'afterCommit.command', title: 'Apply', state: 'done' }] }])
    const afterRetry = notices.pending()
    expect(afterRetry).toHaveLength(1)
  })

  it('ignores states already true before the watch began and coalesces two ends in one pass into one delivery', async () => {
    attempts.push({ attemptId: 'prior', sessionId: 's0', holds: false })
    runs.set('s0', [{ runId: 'r0', actions: [{ id: 'apply-items', kind: 'afterCommit.command', title: 'Apply', state: 'done' }] }])
    watches.set(file, { sessionId: 'coord', text: '/pp:work plan' }, notices.keysOf(file))
    expect(notices.pending()).toEqual([])

    attempts.push({ attemptId: 'a1', sessionId: 's1', holds: false })
    attempts.push({ attemptId: 'a2', sessionId: 's2', holds: false })
    const deliver = vi.fn(async () => 'delivered' as const)
    const notifier = new SessionNotifier({
      sources: [notices],
      watch: { watched: () => [], observe: async () => {} },
      sessions: () => [],
      groups: () => new Map(),
      port: { deliver, taken: async () => true, holding: vi.fn() },
      now: () => now,
      report: vi.fn(),
    })
    await notifier.tick()
    expect(deliver).toHaveBeenCalledTimes(1)
    expect(notices.pending()).toEqual([])
  })
})
