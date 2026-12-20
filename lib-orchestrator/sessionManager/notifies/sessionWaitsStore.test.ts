import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { SessionLimits } from '../sessionLimits'
import type { SessionInfo } from '../sessionManagerApi.types'
import type { PlanAttemptItemsSnapshot } from './sessionWaits.types'
import { SessionWaitsStore } from './sessionWaitsStore'
import { SessionWaitText } from './sessionWaitText'

function makeSession(overrides: Partial<SessionInfo> & { sessionId: string }): SessionInfo {
  return {
    kind: 'agent',
    title: overrides.sessionId,
    titleParts: { number: null, name: overrides.sessionId },
    tabTitle: overrides.sessionId,
    directory: { mode: 'adHoc', path: 'Q:/proj' },
    project: { kind: 'project', categoryId: 'cat', projectName: 'proj', projectPath: 'Q:/proj' },
    life: 'live',
    activity: 'idle',
    admits: [],
    ...overrides,
  }
}

describe('SessionWaitsStore', () => {
  const dirs: string[] = []

  function tempFile(): string {
    const dir = mkdtempSync(join(tmpdir(), 'jamat-waits-'))
    dirs.push(dir)
    return join(dir, 'session-waits.json')
  }

  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  it('deduplicates identical waits per session before checking the 20-wait cap', () => {
    const now = 1_700_000_000_000
    const file = tempFile()
    const store = new SessionWaitsStore(file, { now: () => now, report: vi.fn() })
    const trigger = {
      kind: 'ticket' as const,
      url: 'https://tracker.example/org/repo/issues/12',
      ref: { tracker: 't1', project: 'org/repo', ticket: '12' },
      displayRef: 'org/repo#12',
    }

    const first = store.register({ sessionId: 's1', trigger })
    expect(first.ok).toBe(true)
    if (!first.ok || first.value.status !== 'registered') throw new Error('expected registered')
    expect(first.value.deduplicated).toBe(false)

    const second = store.register({ sessionId: 's1', trigger })
    expect(second.ok).toBe(true)
    if (!second.ok || second.value.status !== 'registered') throw new Error('expected registered')
    expect(second.value.deduplicated).toBe(true)
    expect(second.value.wait.id).toBe(first.value.wait.id)
    expect(store.list('s1')).toHaveLength(1)

    // Fill up to 20 waits total (1 already registered + 19 more)
    for (let i = 100; i < 119; i++) {
      const res = store.register({
        sessionId: 's1',
        trigger: {
          kind: 'ticket',
          url: `https://tracker.example/org/repo/issues/${i}`,
          ref: { tracker: 't1', project: 'org/repo', ticket: `${i}` },
          displayRef: `org/repo#${i}`,
        },
      })
      expect(res.ok).toBe(true)
    }

    // Deduplicating an existing wait still succeeds at cap
    const dedupAtCap = store.register({ sessionId: 's1', trigger })
    expect(dedupAtCap.ok).toBe(true)
    if (!dedupAtCap.ok || dedupAtCap.value.status !== 'registered') throw new Error('expected deduplicated')
    expect(dedupAtCap.value.deduplicated).toBe(true)

    // 21st distinct wait is refused with conflict
    const overCap = store.register({
      sessionId: 's1',
      trigger: {
        kind: 'ticket',
        url: 'https://tracker.example/org/repo/issues/999',
        ref: { tracker: 't1', project: 'org/repo', ticket: '999' },
        displayRef: 'org/repo#999',
      },
    })
    expect(overCap.ok).toBe(false)
    if (overCap.ok) throw new Error('expected conflict')
    expect(overCap.code).toBe('conflict')
    expect(overCap.detail).toContain('20')
  })

  it('rejects self-wait and returns already-resolved for ended watched session', () => {
    const now = 1_700_000_000_000
    const store = new SessionWaitsStore(tempFile(), { now: () => now, report: vi.fn() })
    const sessions = [
      makeSession({ sessionId: 's1' }),
      makeSession({ sessionId: 's2', life: 'ended' }),
      makeSession({ sessionId: 's3', life: 'ended', awaitsSetupApproval: true }),
    ]

    const selfWait = store.register({
      sessionId: 's1',
      trigger: { kind: 'session', watchedSessionId: 's1', onEnd: true, onStates: [] },
      sessions,
    })
    expect(selfWait.ok).toBe(false)

    const ended = store.register({
      sessionId: 's1',
      trigger: { kind: 'session', watchedSessionId: 's2', onEnd: true, onStates: [] },
      sessions,
    })
    expect(ended).toEqual({ ok: true, value: { status: 'already-resolved', detail: expect.stringContaining('already ended') } })

    // awaitsSetupApproval must NOT be treated as ended
    const awaitingSetup = store.register({
      sessionId: 's1',
      trigger: { kind: 'session', watchedSessionId: 's3', onEnd: true, onStates: [] },
      sessions,
    })
    expect(awaitingSetup.ok).toBe(true)
    if (!awaitingSetup.ok) throw new Error('expected ok')
    expect(awaitingSetup.value.status).toBe('registered')
  })

  it('debounces watched session ended across transient restarts before firing', () => {
    let now = 1_700_000_000_000
    const store = new SessionWaitsStore(tempFile(), { now: () => now, report: vi.fn() })
    const target = makeSession({ sessionId: 's1' })
    const watched = makeSession({ sessionId: 's2', life: 'live' })

    const reg = store.register({
      sessionId: 's1',
      trigger: { kind: 'session', watchedSessionId: 's2', onEnd: true, onStates: [] },
      sessions: [target, watched],
    })
    expect(reg.ok && reg.value.status === 'registered').toBe(true)

    // Brief ended during restart: does not fire yet
    store.evaluate([target, makeSession({ sessionId: 's2', life: 'ended', endedAt: now })], true, now)
    expect(store.pending()).toHaveLength(0)

    // Session recovers -> debounce resets
    now += 10_000
    store.evaluate([target, makeSession({ sessionId: 's2', life: 'live' })], true, now)
    expect(store.pending()).toHaveLength(0)

    // Truly ends -> fires after debounce window
    now += 10_000
    const endAt = now
    store.evaluate([target, makeSession({ sessionId: 's2', life: 'ended', endedAt: endAt })], true, now)
    expect(store.pending()).toHaveLength(0)
    now += SessionWaitsStore.watchedEndDebounceMsConst
    store.evaluate([target, makeSession({ sessionId: 's2', life: 'ended', endedAt: endAt })], true, now)
    expect(store.pending()).toHaveLength(1)
    expect(store.pending()[0]!.text).toContain('Watched session s2 ended')
    expect(store.list('s1')).toHaveLength(0)
  })

  it('enforces timer 5-minute floor, attempt k/30, skips while working or pending, and limits catch-up to 1', async () => {
    let now = 1_700_000_000_000
    const store = new SessionWaitsStore(tempFile(), { now: () => now, report: vi.fn() })

    const tooFast = store.register({
      sessionId: 's1',
      trigger: { kind: 'timer', mode: 'every', nextAt: now + 60_000, intervalMs: 60_000, attempt: 0, maxAttempts: 30 },
    })
    expect(tooFast.ok).toBe(false)

    const intervalMs = 30 * 60_000
    const reg = store.register({
      sessionId: 's1',
      trigger: { kind: 'timer', mode: 'every', nextAt: now + intervalMs, intervalMs, attempt: 0, maxAttempts: 30 },
      note: 'check upstream',
    })
    expect(reg.ok && reg.value.status === 'registered').toBe(true)
    if (!reg.ok || reg.value.status !== 'registered') throw new Error('expected registered')
    const waitId = reg.value.wait.id

    // Skip tick while working without incrementing attempts
    now += intervalMs
    store.evaluate([makeSession({ sessionId: 's1', activity: 'working' })], true, now)
    expect(store.pending()).toHaveLength(0)
    expect(store.list('s1')[0]!.trigger).toMatchObject({ kind: 'timer', attempt: 0 })

    // 4-hour jump -> at most 1 catch-up emitted, nextAt jumps to firedAt + interval
    now += 4 * 60 * 60_000
    store.evaluate([makeSession({ sessionId: 's1', activity: 'idle' })], true, now)
    expect(store.pending()).toHaveLength(1)
    expect(store.pending()[0]!.text).toContain('attempt 1/30')
    expect(store.pending()[0]!.text).toContain('Note: check upstream')
    expect(store.list('s1')[0]!.trigger).toMatchObject({ kind: 'timer', attempt: 1, nextAt: now + intervalMs })

    // Next interval arrives while first wake is still pending (e.g. blocked by draft): skip without consuming attempt (V31)
    now += intervalMs
    store.evaluate([makeSession({ sessionId: 's1', activity: 'idle' })], true, now)
    expect(store.pending()).toHaveLength(1)
    expect(store.list('s1')[0]!.trigger).toMatchObject({ kind: 'timer', attempt: 1 })

    // Dismissing the pending wake keeps future recurring ticks scheduled
    await store.note([store.pending()[0]!.id], 'expired', now)
    expect(store.pending()).toHaveLength(0)
    expect(store.list('s1')).toHaveLength(1)

    // Next interval fires attempt 2/30
    now += intervalMs
    store.evaluate([makeSession({ sessionId: 's1', activity: 'idle' })], true, now)
    expect(store.pending()).toHaveLength(1)
    expect(store.pending()[0]!.text).toContain('attempt 2/30')

    // Deliver attempt 2 and test checkNow
    await store.note([store.pending()[0]!.id], 'delivered', now)
    const check = store.checkNow('s1', waitId, makeSession({ sessionId: 's1', activity: 'idle' }))
    expect(check).toEqual({ ok: true, triggered: true })
    expect(store.pending()).toHaveLength(1)
    expect(store.pending()[0]!.text).toContain('attempt 3/30')
  })

  it('preserves waits across human turns and ended/lost restarts, cleans up on completion, reconciled absence, or erasure', () => {
    let now = 1_700_000_000_000
    const store = new SessionWaitsStore(tempFile(), { now: () => now, report: vi.fn() })
    const intervalMs = 30 * 60_000

    store.register({
      sessionId: 's1',
      trigger: { kind: 'timer', mode: 'every', nextAt: now + intervalMs, intervalMs, attempt: 0, maxAttempts: 30 },
    })
    store.register({
      sessionId: 's1',
      trigger: {
        kind: 'ticket',
        url: 'https://tracker.example/org/repo/issues/1',
        ref: { tracker: 't1', project: 'org/repo', ticket: '1' },
        displayRef: 'org/repo#1',
      },
    })

    // Unreconciled empty snapshot on startup keeps waits (V29)
    store.evaluate([], false, now)
    expect(store.list('s1')).toHaveLength(2)

    // Human chat turn (working -> idle) preserves waits
    store.evaluate([makeSession({ sessionId: 's1', activity: 'working' })], true, now)
    store.evaluate([makeSession({ sessionId: 's1', activity: 'idle' })], true, now)
    expect(store.list('s1')).toHaveLength(2)

    // Target ended/lost across reboot preserves waits (V40a)
    store.evaluate([makeSession({ sessionId: 's1', life: 'ended' })], true, now)
    store.evaluate([makeSession({ sessionId: 's1', life: 'lost' })], true, now)
    expect(store.list('s1')).toHaveLength(2)

    // automationState === 'completed' clears recurring timer only
    store.evaluate([makeSession({ sessionId: 's1', automationState: 'completed' })], true, now)
    expect(store.list('s1')).toHaveLength(1)
    expect(store.list('s1')[0]!.trigger.kind).toBe('ticket')

    // Target completed === true clears remaining waits (V40a)
    store.evaluate([makeSession({ sessionId: 's1', completed: true })], true, now)
    expect(store.list('s1')).toHaveLength(0)

    // Re-add and verify reconciled absence clears waits
    store.register({
      sessionId: 's2',
      trigger: {
        kind: 'ticket',
        url: 'https://tracker.example/org/repo/issues/2',
        ref: { tracker: 't1', project: 'org/repo', ticket: '2' },
        displayRef: 'org/repo#2',
      },
    })
    store.evaluate([], true, now)
    expect(store.list('s2')).toHaveLength(0)

    // Re-add and verify forgetSession clears waits and pending events
    store.register({
      sessionId: 's3',
      trigger: {
        kind: 'ticket',
        url: 'https://tracker.example/org/repo/issues/3',
        ref: { tracker: 't1', project: 'org/repo', ticket: '3' },
        displayRef: 'org/repo#3',
      },
    })
    expect(store.forgetSession('s3')).toBe(1)
    expect(store.list('s3')).toHaveLength(0)

    // Re-add and verify 14-day TTL expiry
    store.register({
      sessionId: 's4',
      trigger: {
        kind: 'ticket',
        url: 'https://tracker.example/org/repo/issues/4',
        ref: { tracker: 't1', project: 'org/repo', ticket: '4' },
        displayRef: 'org/repo#4',
      },
    })
    now += SessionWaitsStore.defaultTtlMsConst + 1
    store.evaluate([makeSession({ sessionId: 's4' })], true, now)
    expect(store.list('s4')).toHaveLength(0)
  })

  it('evaluates plan waits via itemProgress union and ignores zero attempts', () => {
    const now = 1_700_000_000_000
    let attempts: PlanAttemptItemsSnapshot[] = []
    const store = new SessionWaitsStore(tempFile(), {
      now: () => now,
      report: vi.fn(),
      planAttemptsOf: () => attempts,
    })

    // Zero attempts: neither already-resolved nor fired
    const reg = store.register({
      sessionId: 's1',
      trigger: { kind: 'plan', path: 'Q:/proj/.aidocs/plans/p1.md', items: ['U1', 'U2'] },
    })
    expect(reg.ok && reg.value.status === 'registered').toBe(true)
    store.evaluate([makeSession({ sessionId: 's1' })], true, now)
    expect(store.pending()).toHaveLength(0)

    // Partial applied: still waiting
    attempts = [{ set: ['U1', 'U2'], applied: ['U1'] }]
    store.evaluate([makeSession({ sessionId: 's1' })], true, now)
    expect(store.pending()).toHaveLength(0)

    // All listed items applied across attempts: fires
    attempts = [{ set: ['U1'], applied: ['U1'] }, { set: ['U2'], applied: ['U2'] }]
    store.evaluate([makeSession({ sessionId: 's1' })], true, now)
    expect(store.pending()).toHaveLength(1)
    expect(store.pending()[0]!.text).toContain('Plan Q:/proj/.aidocs/plans/p1.md (U1, U2) settled.')

    // Registering again now returns already-resolved
    const again = store.register({
      sessionId: 's1',
      trigger: { kind: 'plan', path: 'Q:/proj/.aidocs/plans/p1.md', items: ['U1', 'U2'] },
    })
    expect(again).toEqual({ ok: true, value: { status: 'already-resolved', detail: expect.stringContaining('already settled') } })
  })

  it('persists waits across reloads and omits lastCheckedAt from snapshotFor', () => {
    const now = 1_700_000_000_000
    const file = tempFile()
    const onChanged = vi.fn()
    const store = new SessionWaitsStore(file, { now: () => now, report: vi.fn(), onChanged })
    const reg = store.register({
      sessionId: 's1',
      trigger: {
        kind: 'ticket',
        url: 'https://tracker.example/org/repo/issues/9',
        ref: { tracker: 't1', project: 'org/repo', ticket: '9' },
        displayRef: 'org/repo#9',
      },
    })
    if (!reg.ok || reg.value.status !== 'registered') throw new Error('expected registered')
    const waitId = reg.value.wait.id
    onChanged.mockClear()

    // Check-time-only update must not trigger onChanged (V32)
    store.recordPollSuccess(waitId, now + 60_000)
    expect(onChanged).not.toHaveBeenCalled()
    expect(store.list('s1')[0]!.lastCheckedAt).toBe(now + 60_000)
    expect(store.snapshotFor('s1')[0]!.lastCheckedAt).toBeUndefined()

    const reloaded = new SessionWaitsStore(file, { now: () => now + 60_000, report: vi.fn() })
    expect(reloaded.list('s1')).toHaveLength(1)
    expect(reloaded.list('s1')[0]!.id).toBe(waitId)
  })

  it('caps formatted wake lines safely within 800 characters without newlines', () => {
    const longUrl = `https://tracker.example/${'segment/'.repeat(60)}issues/42`
    const longNote = `line1\nline2\t${'word '.repeat(200)}`
    const line = SessionWaitText.forTicket('org/repo#42', longUrl, ['r2770'], longNote)
    expect(line.length).toBeLessThanOrEqual(SessionLimits.worktreeNotifyCharacters)
    expect(line).not.toMatch(/[\r\n\t]/)
    expect(line.endsWith('...')).toBe(true)
  })
})
