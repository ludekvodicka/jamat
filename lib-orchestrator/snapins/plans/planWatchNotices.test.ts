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
    watches.set(file, { sessionId: 'coord', text: '/pp:work plan' }, notices.keysOf(file), notices.phasesOf(file))
    attempts.push({ attemptId: 'a1', sessionId: 's1', holds: false, phase: 'completed' })
    runs.set('s1', [{ runId: 'r1', actions: [{ id: 'apply-items', kind: 'afterCommit.command', title: 'Apply', state: 'running' }] }])
    expect(notices.pending()).toEqual([])

    runs.set('s1', [{ runId: 'r1', actions: [{ id: 'apply-items', kind: 'afterCommit.command', title: 'Apply', state: 'done' }] }])
    const deliver = vi.fn(async () => 'delivered' as const)
    const notifier = new SessionNotifier({
      sources: [notices],
      watch: { watched: () => [], observe: async () => {} },
      sessions: () => [],
      groups: () => new Map(),
      port: {
        deliver,
        taken: async () => true,
        holding: vi.fn(),
        composerState: async () => 'empty',
        readDraft: async () => ({ ok: true, draft: null }),
        clearDraft: async () => ({ ok: true }),
      },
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
    watches.set(file, { sessionId: 'coord', text: '/pp:work plan' }, notices.keysOf(file), notices.phasesOf(file))
    attempts.push({ attemptId: 'a1', sessionId: 's1', holds: true, phase: 'review' })
    runs.set('s1', [{ runId: 'r1', actions: [{ id: 'apply-items', kind: 'afterCommit.command', title: 'Apply', state: 'done' }] }])
    const first = notices.pending()
    expect(first).toHaveLength(1)
    await notices.note(first.map((item) => item.id), 'delivered', 1_100)
    expect(notices.pending()).toEqual([])

    attempts[0] = { attemptId: 'a1', sessionId: 's1', holds: false, phase: 'ended' }
    const second = notices.pending()
    expect(second).toHaveLength(1)
    await notices.note(second.map((item) => item.id), 'delivered', 1_200)
    expect(notices.pending()).toEqual([])
  })

  it('wakes on Discard or WC end without a commit, stays quiet on Keep without publication, and wakes again after a Retry', async () => {
    watches.set(file, { sessionId: 'coord', text: '/pp:work plan' }, notices.keysOf(file), notices.phasesOf(file))
    attempts.push({ attemptId: 'kept', sessionId: 'sk', holds: true, phase: 'review' })
    expect(notices.pending()).toEqual([])

    attempts.push({ attemptId: 'discarded', sessionId: 'sd', holds: false, phase: 'ended' })
    const afterDiscard = notices.pending()
    expect(afterDiscard).toHaveLength(1)
    await notices.note(afterDiscard.map((item) => item.id), 'delivered', 1_100)

    attempts.push({ attemptId: 'wc', sessionId: 'sw', holds: false, phase: 'ended' })
    const afterWc = notices.pending()
    expect(afterWc).toHaveLength(1)
    await notices.note(afterWc.map((item) => item.id), 'delivered', 1_200)

    attempts.push({ attemptId: 'retryable', sessionId: 'sr', holds: false, phase: 'completed' })
    runs.set('sr', [{ runId: 'r1', actions: [{ id: 'apply-items', kind: 'afterCommit.command', title: 'Apply', state: 'failed' }] }])
    const afterFailed = notices.pending()
    expect(afterFailed.length).toBeGreaterThanOrEqual(1)
    await notices.note(afterFailed.map((item) => item.id), 'delivered', 1_300)

    runs.set('sr', [{ runId: 'r1', actions: [{ id: 'apply-items', kind: 'afterCommit.command', title: 'Apply', state: 'done' }] }])
    const afterRetry = notices.pending()
    expect(afterRetry).toHaveLength(1)
  })

  it('ignores states already true before the watch began and coalesces two ends in one pass into one delivery', async () => {
    attempts.push({ attemptId: 'prior', sessionId: 's0', holds: false, phase: 'completed' })
    runs.set('s0', [{ runId: 'r0', actions: [{ id: 'apply-items', kind: 'afterCommit.command', title: 'Apply', state: 'done' }] }])
    watches.set(file, { sessionId: 'coord', text: '/pp:work plan' }, notices.keysOf(file), notices.phasesOf(file))
    expect(notices.pending()).toEqual([])

    attempts.push({ attemptId: 'a1', sessionId: 's1', holds: false, phase: 'ended' })
    attempts.push({ attemptId: 'a2', sessionId: 's2', holds: false, phase: 'ended' })
    const deliver = vi.fn(async () => 'delivered' as const)
    const notifier = new SessionNotifier({
      sources: [notices],
      watch: { watched: () => [], observe: async () => {} },
      sessions: () => [],
      groups: () => new Map(),
      port: {
        deliver,
        taken: async () => true,
        holding: vi.fn(),
        composerState: async () => 'empty',
        readDraft: async () => ({ ok: true, draft: null }),
        clearDraft: async () => ({ ok: true }),
      },
      now: () => now,
      report: vi.fn(),
    })
    await notifier.tick()
    expect(deliver).toHaveBeenCalledTimes(1)
    expect(notices.pending()).toEqual([])
  })

  it('wakes on entering listed onPhases, stays quiet while staying, wakes again on re-entry, and keeps commit/release wakes separate', async () => {
    attempts.push({ attemptId: 'a1', sessionId: 's1', holds: true, phase: 'working' })
    watches.set(file, { sessionId: 'origin', text: 'check task', onPhases: ['review', 'waiting', 'blocked'] },
      notices.keysOf(file), notices.phasesOf(file))
    expect(notices.pending()).toEqual([])

    // Entering review wakes once.
    attempts[0] = { attemptId: 'a1', sessionId: 's1', holds: true, phase: 'review' }
    const onReview = notices.pending()
    expect(onReview).toHaveLength(1)
    await notices.note(onReview.map((item) => item.id), 'delivered', 1_100)

    // Staying in review adds nothing.
    expect(notices.pending()).toEqual([])

    // Leaving review to working and entering review again wakes once more.
    attempts[0] = { attemptId: 'a1', sessionId: 's1', holds: true, phase: 'working' }
    expect(notices.pending()).toEqual([])
    attempts[0] = { attemptId: 'a1', sessionId: 's1', holds: true, phase: 'review' }
    const onReenter = notices.pending()
    expect(onReenter).toHaveLength(1)
    await notices.note(onReenter.map((item) => item.id), 'delivered', 1_200)

    // Entering waiting and blocked each wake once.
    attempts[0] = { attemptId: 'a1', sessionId: 's1', holds: true, phase: 'waiting' }
    const onWaiting = notices.pending()
    expect(onWaiting).toHaveLength(1)
    await notices.note(onWaiting.map((item) => item.id), 'delivered', 1_300)

    attempts[0] = { attemptId: 'a1', sessionId: 's1', holds: true, phase: 'blocked' }
    const onBlocked = notices.pending()
    expect(onBlocked).toHaveLength(1)
    await notices.note(onBlocked.map((item) => item.id), 'delivered', 1_400)

    // Existing commit-action and release wakes still fire as separate events.
    attempts[0] = { attemptId: 'a1', sessionId: 's1', holds: false, phase: 'completed' }
    runs.set('s1', [{ runId: 'r1', actions: [{ id: 'apply-items', kind: 'afterCommit.command', title: 'Apply', state: 'done' }] }])
    const afterCommit = notices.pending()
    expect(afterCommit).toHaveLength(2)
  })

  it('treats a phase already active at watch-set time as seen', async () => {
    attempts.push({ attemptId: 'a1', sessionId: 's1', holds: true, phase: 'review' })
    watches.set(file, { sessionId: 'origin', text: 'check task', onPhases: ['review', 'waiting', 'blocked'] },
      notices.keysOf(file), notices.phasesOf(file))
    expect(notices.pending()).toEqual([])

    // Leaving review and entering it again wakes.
    attempts[0] = { attemptId: 'a1', sessionId: 's1', holds: true, phase: 'working' }
    expect(notices.pending()).toEqual([])
    attempts[0] = { attemptId: 'a1', sessionId: 's1', holds: true, phase: 'review' }
    const afterReenter = notices.pending()
    expect(afterReenter).toHaveLength(1)
    await notices.note(afterReenter.map((item) => item.id), 'delivered', 1_100)
  })

  it('stays quiet on review, waiting and blocked when onPhases is omitted', () => {
    attempts.push({ attemptId: 'c1', sessionId: 'sc', holds: true, phase: 'working' })
    watches.set(file, { sessionId: 'coord', text: '/pp:work coord' }, notices.keysOf(file), notices.phasesOf(file))
    for (const phase of ['review', 'waiting', 'blocked'] as const) {
      attempts[0] = { attemptId: 'c1', sessionId: 'sc', holds: true, phase }
      expect(notices.pending()).toEqual([])
    }
  })

  it('drives ticket item-key watches with the same phase, commit-action and release rules through SessionNotifier', async () => {
    const itemKey = 'tickets:abcdef0123456789'
    const ticketWatches = new PlanWatches(directory, { now: () => now, report: vi.fn(), normalizeKey: (key) => key, subject: 'Ticket watches' })
    const ticketAttempts: PlanWatchAttemptState[] = [{ attemptId: 'ta1', sessionId: 'ts1', holds: true, phase: 'working' }]
    const ticketRuns = new Map<string, Pick<CommitActionRunRow, 'runId' | 'actions'>[]>()
    const ticketNotices = new PlanWatchNotices({
      watches: ticketWatches,
      attempts: (key) => key === itemKey ? ticketAttempts : [],
      runs: (sessionId) => ticketRuns.get(sessionId) ?? [],
      now: () => now,
    })
    ticketWatches.set(itemKey, { sessionId: 'origin', text: 'ticket wake line', onPhases: ['review', 'waiting', 'blocked'] },
      ticketNotices.keysOf(itemKey), ticketNotices.phasesOf(itemKey))
    const deliver = vi.fn(async () => 'delivered' as const)
    const notifier = new SessionNotifier({
      sources: [notices, ticketNotices],
      watch: { watched: () => [], observe: async () => {} },
      sessions: () => [],
      groups: () => new Map(),
      port: {
        deliver,
        taken: async () => true,
        holding: vi.fn(),
        composerState: async () => 'empty',
        readDraft: async () => ({ ok: true, draft: null }),
        clearDraft: async () => ({ ok: true }),
      },
      now: () => now,
      report: vi.fn(),
    })

    // Enters review -> wakes once; staying in review does not repeat.
    ticketAttempts[0] = { attemptId: 'ta1', sessionId: 'ts1', holds: true, phase: 'review' }
    await notifier.tick()
    expect(deliver).toHaveBeenCalledTimes(1)
    expect(deliver).toHaveBeenLastCalledWith('origin', 'ticket wake line', 1_000)
    await notifier.tick()
    expect(deliver).toHaveBeenCalledTimes(1)

    // Commit action running holds the end wake until done; done + settled coalesces into one delivery.
    ticketAttempts[0] = { attemptId: 'ta1', sessionId: 'ts1', holds: false, phase: 'completed' }
    ticketRuns.set('ts1', [{ runId: 'r1', actions: [{ id: 'ticket-close', kind: 'ticket.close', title: 'Close #42', state: 'running' }] }])
    await notifier.tick()
    expect(deliver).toHaveBeenCalledTimes(1)
    ticketRuns.set('ts1', [{ runId: 'r1', actions: [{ id: 'ticket-close', kind: 'ticket.close', title: 'Close #42', state: 'done' }] }])
    await notifier.tick()
    expect(deliver).toHaveBeenCalledTimes(2)
    await notifier.tick()
    expect(deliver).toHaveBeenCalledTimes(2)
  })
})
