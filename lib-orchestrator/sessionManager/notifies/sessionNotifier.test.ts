import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { ScriptLogStore } from '../scripts/scriptLogStore'
import type { SessionInfo } from '../sessionManagerApi.types'
import {
  SessionNotifier,
  type SessionNotifyComposerState,
  type SessionNotifyDeliverResult,
} from './sessionNotifier'
import { SessionNotifyStore } from './sessionNotifyStore'
import { type WorktreeResultRecord, WorktreeResultsStore } from '../../worktrees/worktreeResults'

describe('lib-orchestrator/sessionManager/notifies/sessionNotifier', () => {
  const minuteConst = 60_000
  const created: string[] = []

  afterEach(() => {
    vi.useRealTimers()
    for (const directory of created.splice(0)) rmSync(directory, { recursive: true, force: true })
  })

  type Answer = SessionNotifyDeliverResult
  const retry: Answer = { kind: 'deferred', reason: 'transient' }
  const idlePort = {
    composerState: async (): Promise<SessionNotifyComposerState> => 'empty',
    readDraft: async () => ({ ok: true as const, draft: null }),
    clearDraft: async () => ({ ok: true as const }),
  }

  function harness(options: {
    composerState?: (sessionId: string) => Promise<SessionNotifyComposerState> | SessionNotifyComposerState
    lastUserInputAt?: (sessionId: string) => number | null
    onChanged?: () => void
  } = {}): {
    store: WorktreeResultsStore
    notifier: SessionNotifier
    clock: { now: number }
    typed: { sessionId: string; text: string }[]
    answers: Answer[]
    takes: boolean[]
    checked: { sessionId: string; text: string; since: number }[]
    holds: string[]
    reports: string[]
    composerReads: string[]
    put: (actionId: string, notify?: { sessionId: string; text: string }) => Promise<void>
    stateOf: (actionId: string) => WorktreeResultRecord['notify']
    notifies: SessionNotifyStore
    reloadNotifies: () => SessionNotifyStore
    snapshot: { sessions: SessionInfo[]; groups: Map<string, string | null> }
  } {
    const root = mkdtempSync(join(tmpdir(), 'jamat-v3-worktree-notify-'))
    created.push(root)
    const clock = { now: 1_000 }
    const store = new WorktreeResultsStore(join(root, 'results'), {
      now: () => clock.now, logs: new ScriptLogStore(join(root, 'logs')), report: () => undefined,
    })
    const typed: { sessionId: string; text: string }[] = []
    const answers: Answer[] = []
    const takes: boolean[] = []
    const checked: { sessionId: string; text: string; since: number }[] = []
    const holds: string[] = []
    const reports: string[] = []
    const composerReads: string[] = []
    const reloadNotifies = () => new SessionNotifyStore(join(root, 'notifies'), { now: () => clock.now, report: () => undefined })
    const notifies = reloadNotifies()
    const snapshot = { sessions: [] as SessionInfo[], groups: new Map<string, string | null>() }
    const notifier = new SessionNotifier({
      sources: [store.notifySource(), notifies],
      watch: notifies,
      sessions: () => snapshot.sessions,
      groups: () => snapshot.groups,
      port: {
        deliver: async (sessionId, text) => {
          typed.push({ sessionId, text })
          return answers.shift() ?? 'delivered'
        },
        taken: async (sessionId, text, since) => {
          checked.push({ sessionId, text, since })
          return takes.shift() ?? false
        },
        holding: (sessionId, held) => { holds.push(`${held ? 'hold' : 'release'} ${sessionId}`) },
        composerState: async (sessionId) => {
          composerReads.push(sessionId)
          return options.composerState ? await options.composerState(sessionId) : 'text'
        },
        readDraft: async () => ({ ok: true, draft: null }),
        clearDraft: async () => ({ ok: true }),
        lastUserInputAt: options.lastUserInputAt,
      },
      now: () => clock.now,
      report: (message) => { reports.push(message) },
      onChanged: options.onChanged,
    })
    return {
      store, notifier, clock, typed, answers, takes, checked, holds, reports, composerReads, notifies, reloadNotifies, snapshot,
      put: async (actionId, notify = { sessionId: 'coordinator', text: 'wake' }) => {
        await store.put(WorktreeResultsStore.recordOf({
          actionId, action: 'finish', result: 'committed', sessionId: 'worker', title: 'worker', worktreePath: 'W', mainCopy: 'M',
          directoryId: null, removal: 'removed', revisions: [], lines: [], logs: [], at: clock.now, caller: { notify },
        }))
      },
      stateOf: (actionId) => store.list({}).find((record) => record.actionId === actionId)?.notify ?? null,
    }
  }

  it('types the line once into an empty composer and the result says delivered', async () => {
    const it_ = harness()
    await it_.put('a1')

    await it_.notifier.tick()
    await it_.notifier.tick()

    expect(it_.typed).toEqual([{ sessionId: 'coordinator', text: 'wake' }])
    expect(it_.stateOf('a1')).toMatchObject({ state: 'delivered', at: 1_000 })
  })

  it('types nothing over a draft and tries again at 1, 5, 15 and 30 minutes, then every 30', async () => {
    const it_ = harness()
    await it_.put('a1')
    it_.answers.push(retry, retry, retry, retry, retry)
    const tries: number[] = []
    for (let minute = 0; minute <= 60; minute += 1) {
      it_.clock.now = 1_000 + minute * minuteConst
      const before = it_.typed.length
      await it_.notifier.tick()
      if (it_.typed.length > before) tries.push(minute)
    }

    expect(tries).toEqual([0, 1, 5, 15, 30, 60])
    expect(it_.stateOf('a1')).toMatchObject({ state: 'delivered', attempts: 5 })
  })

  it('expires a line whose session does not run after 24 hours', async () => {
    const it_ = harness()
    await it_.put('a1')
    it_.answers.push(...Array.from({ length: 60 }, () => retry))

    for (let hour = 0; hour <= 24; hour += 1) {
      it_.clock.now = 1_000 + hour * 60 * minuteConst
      await it_.notifier.tick()
    }
    it_.clock.now += 1
    await it_.notifier.tick()

    expect(it_.stateOf('a1')).toMatchObject({ state: 'expired', at: it_.clock.now })
    const typed = it_.typed.length
    await it_.notifier.tick()
    expect(it_.typed).toHaveLength(typed)
  })

  it('types one line for two results of the same coordinator and text, and both say delivered', async () => {
    const it_ = harness()
    await it_.put('a1')
    await it_.put('a2')
    await it_.put('a3', { sessionId: 'coordinator', text: 'another line' })

    await it_.notifier.tick()

    expect(it_.typed).toEqual([{ sessionId: 'coordinator', text: 'wake' }, { sessionId: 'coordinator', text: 'another line' }])
    expect(['a1', 'a2', 'a3'].map((actionId) => it_.stateOf(actionId)?.state)).toEqual(['delivered', 'delivered', 'delivered'])
  })

  it('types one line for a wait and a result of the same text that are due together, and notes both sources', async () => {
    const it_ = harness()
    await it_.put('a1')
    const noted: string[] = []
    const waits = {
      pending: () => noted.length === 0 ? [{ id: 'n1', sessionId: 'coordinator', text: 'wake', at: 1_000, attempts: 0 }] : [],
      note: async (ids: readonly string[], state: string) => { noted.push(...ids.map((id) => `${id} ${state}`)) },
    }
    const notifier = new SessionNotifier({
      sources: [it_.store.notifySource(), waits],
      watch: { watched: () => [], observe: async () => undefined },
      sessions: () => [],
      groups: () => new Map(),
      port: { deliver: async (sessionId, text) => { it_.typed.push({ sessionId, text }); return 'delivered' }, taken: async () => true, holding: () => undefined, ...idlePort },
      now: () => it_.clock.now,
      report: () => undefined,
    })

    await notifier.tick()

    expect(it_.typed).toEqual([{ sessionId: 'coordinator', text: 'wake' }])
    expect(noted).toEqual(['n1 delivered'])
    expect(it_.stateOf('a1')?.state).toBe('delivered')
  })

  // Mirabia 133: a handoff marked delivered on typing sat 83 s before its turn while Jamat counted the
  // worker idle. A typed line is delivered on record at once, so neither a pass nor a restart types it
  // again, and holds the idle gate until its turn shows, for at most the hold.
  it('records a typed line delivered at once and holds the idle gate until its turn shows, never typing it again (Mirabia 133)', async () => {
    const it_ = harness()
    await it_.put('a1')
    it_.answers.push('typed')

    await it_.notifier.tick()
    expect(it_.stateOf('a1')).toMatchObject({ state: 'delivered' })
    expect(it_.holds).toEqual(['hold coordinator'])
    for (let pass = 0; pass < 8; pass += 1) {
      it_.clock.now += 10_000
      await it_.notifier.tick()
    }
    expect(it_.holds).toEqual(['hold coordinator'])
    it_.takes.push(true)
    it_.clock.now += 10_000
    await it_.notifier.tick()

    expect(it_.typed).toHaveLength(1)
    expect(it_.holds).toEqual(['hold coordinator', 'release coordinator'])
    expect(it_.checked.every((check) => check.since === 1_000 && check.text === 'wake')).toBe(true)
    await it_.notifier.tick()
    expect(it_.checked).toHaveLength(10)
  })

  it('releases a typed line whose turn never shows after the hold, which covers twice the measured 83 s, and on stop', async () => {
    expect(SessionNotifier.holdMillisecondsConst).toBeGreaterThanOrEqual(2 * 83_000)
    const it_ = harness()
    await it_.put('a1')
    it_.answers.push('typed')
    await it_.notifier.tick()
    it_.clock.now += SessionNotifier.holdMillisecondsConst - 1
    await it_.notifier.tick()
    expect(it_.holds).toEqual(['hold coordinator'])
    it_.clock.now += 1
    await it_.notifier.tick()
    expect(it_.holds).toEqual(['hold coordinator', 'release coordinator'])
    expect(it_.typed).toHaveLength(1)

    const stopped = harness()
    await stopped.put('a2')
    stopped.answers.push('typed')
    await stopped.notifier.tick()
    stopped.notifier.stop()
    expect(stopped.holds).toEqual(['hold coordinator', 'release coordinator'])
  })

  it('expires the line at once when the target session no longer exists', async () => {
    const it_ = harness()
    await it_.put('a1')
    it_.answers.push('gone')

    await it_.notifier.tick()

    expect(it_.stateOf('a1')).toMatchObject({ state: 'expired', at: 1_000 })
  })

  it('counts a delivery that threw as refused, and a result without a line is never typed', async () => {
    const it_ = harness()
    await it_.store.put(WorktreeResultsStore.recordOf({
      actionId: 'quiet', action: 'discard', result: 'discarded', sessionId: 'worker', title: 'worker', worktreePath: 'W', mainCopy: 'M',
      directoryId: null, removal: 'removed', revisions: [], lines: [], logs: [], at: 1_000, caller: undefined,
    }))
    await it_.put('a1')
    const throwing = new SessionNotifier({
      sources: [it_.store.notifySource()],
      watch: { watched: () => [], observe: async () => undefined },
      sessions: () => [],
      groups: () => new Map(),
      port: { deliver: () => Promise.reject(new Error('socket closed')), taken: async () => true, holding: () => undefined, ...idlePort },
      now: () => it_.clock.now,
      report: () => undefined,
    })

    await throwing.tick()

    expect(it_.stateOf('a1')).toMatchObject({ state: 'pending', attempts: 1 })
    expect(it_.stateOf('quiet')).toBeNull()
  })

  it('paces the tries from the result', () => {
    expect([0, 1, 2, 3, 4, 5, 6].map(SessionNotifier.offsetOf)).toEqual(
      [0, 1, 5, 15, 30, 60, 90].map((minutes) => minutes * minuteConst))
  })

  it('delivers a result and an end once, noting both sources even with the same item id', async () => {
    const it_ = harness()
    await it_.notifies.watch('child', { sessionId: 'coordinator', text: 'wake', onGroups: [] })
    await it_.notifies.observe('child', { life: 'gone', group: null, state: null }, it_.clock.now)
    const id = it_.notifies.pending()[0].id
    await it_.put(id)
    await it_.notifier.tick()
    await it_.notifier.tick()

    expect(it_.typed).toEqual([{ sessionId: 'coordinator', text: 'wake' }])
    expect(it_.stateOf(id)).toMatchObject({ state: 'delivered', at: 1_000 })
    expect(it_.notifies.list({})[0].events).toEqual([{ cause: 'ended', at: 1_000, state: 'delivered', attempts: 0, settledAt: 1_000 }])
  })

  it('delivers a newly observed end in the same pass together with a result', async () => {
    const it_ = harness()
    await it_.put('a1')
    await it_.notifies.watch('child', { sessionId: 'coordinator', text: 'wake', onGroups: [] })
    it_.snapshot.sessions = [{ sessionId: 'child', life: 'ended' } as SessionInfo]

    await it_.notifier.tick()

    expect(it_.typed).toEqual([{ sessionId: 'coordinator', text: 'wake' }])
    expect(it_.stateOf('a1')?.state).toBe('delivered')
    expect(it_.notifies.list({})[0].events[0]).toMatchObject({ cause: 'ended', state: 'delivered' })
  })

  it('keeps both sources pending over a draft on the same retry pace', async () => {
    const it_ = harness()
    await it_.put('a1')
    await it_.notifies.watch('child', { sessionId: 'coordinator', text: 'wake', onGroups: [] })
    it_.answers.push(retry, retry)
    await it_.notifier.tick()
    it_.clock.now += minuteConst - 1
    await it_.notifier.tick()
    expect(it_.typed).toHaveLength(1)
    expect(it_.stateOf('a1')).toMatchObject({ state: 'pending', attempts: 1 })
    expect(it_.notifies.pending()[0].attempts).toBe(1)
    it_.clock.now += 1
    await it_.notifier.tick()
    expect(it_.typed).toHaveLength(2)
    expect(it_.notifies.pending()[0].attempts).toBe(2)
    it_.clock.now = 1_000 + 5 * minuteConst
    await it_.notifier.tick()
    expect(it_.typed).toHaveLength(3)
    expect(it_.stateOf('a1')).toMatchObject({ state: 'delivered', attempts: 2 })
    expect(it_.notifies.list({})[0].events[0]).toMatchObject({ state: 'delivered', attempts: 2 })
  })

  it('delivers a group when any source item is due, keeping target and text separate', async () => {
    const it_ = harness()
    await it_.put('a1')
    it_.answers.push(retry)
    await it_.notifier.tick()
    it_.clock.now += 1
    await it_.notifies.watch('child', { sessionId: 'coordinator', text: 'wake', onGroups: [] })
    await it_.notifies.watch('other', { sessionId: 'other-parent', text: 'wake', onGroups: [] })
    await it_.notifies.watch('another-line', { sessionId: 'coordinator', text: 'another line', onGroups: [] })
    await it_.notifier.tick()

    expect(it_.typed.slice(1)).toEqual([
      { sessionId: 'coordinator', text: 'wake' }, { sessionId: 'other-parent', text: 'wake' },
      { sessionId: 'coordinator', text: 'another line' },
    ])
    expect(it_.stateOf('a1')).toMatchObject({ state: 'delivered', attempts: 1 })
    expect(it_.notifies.pending()).toEqual([])
  })

  it('expires old items in each source without expiring a fresh event with the same line', async () => {
    const it_ = harness()
    await it_.put('a1')
    await it_.notifies.watch('old', { sessionId: 'coordinator', text: 'wake', onGroups: [] })
    await it_.notifies.observe('old', { life: 'gone', group: null, state: null }, it_.clock.now)
    it_.clock.now += SessionNotifier.giveUpMillisecondsConst + 1
    await it_.notifies.watch('fresh', { sessionId: 'coordinator', text: 'wake', onGroups: [] })
    await it_.notifier.tick()

    expect(it_.typed).toEqual([{ sessionId: 'coordinator', text: 'wake' }])
    expect(it_.stateOf('a1')?.state).toBe('expired')
    expect(it_.notifies.list({ sessionId: 'old' })[0].events[0].state).toBe('expired')
    expect(it_.notifies.list({ sessionId: 'fresh' })[0].events[0].state).toBe('delivered')
  })

  it('expires both sources when their target is gone', async () => {
    const it_ = harness()
    await it_.put('a1')
    await it_.notifies.watch('child', { sessionId: 'coordinator', text: 'wake', onGroups: [] })
    it_.answers.push('gone')
    await it_.notifier.tick()

    expect(it_.typed).toHaveLength(1)
    expect(it_.stateOf('a1')?.state).toBe('expired')
    expect(it_.notifies.list({})[0].events[0]).toMatchObject({ state: 'expired', settledAt: 1_000 })
  })

  it.each(['ended', 'lost', 'missing'] as const)('observes an end after restart when the snapshot says %s', async (life) => {
    const it_ = harness()
    await it_.notifies.watch('child', { sessionId: 'coordinator', text: 'wake', onGroups: [] })
    const reloaded = it_.reloadNotifies()
    await reloaded.load()
    const notifier = new SessionNotifier({
      sources: [reloaded], watch: reloaded,
      sessions: () => life === 'missing' ? [] : [{ sessionId: 'child', life } as SessionInfo],
      groups: () => new Map(),
      port: { deliver: async (sessionId, text) => { it_.typed.push({ sessionId, text }); return 'delivered' }, taken: async () => true, holding: () => undefined, ...idlePort },
      now: () => it_.clock.now, report: () => undefined,
    })

    await notifier.tick()
    await notifier.tick()

    expect(it_.typed).toEqual([{ sessionId: 'coordinator', text: 'wake' }])
    expect(reloaded.list({})[0].events).toHaveLength(1)
    expect(reloaded.list({})[0].events[0]).toMatchObject({ cause: 'ended', state: 'delivered' })
  })

  it('reads the group map each pass, including a session born into a named group', async () => {
    const it_ = harness()
    await it_.notifies.watch('child', { sessionId: 'coordinator', text: 'wake', onGroups: ['review'] })
    it_.snapshot.sessions = [{ sessionId: 'child', life: 'starting' } as SessionInfo]
    it_.snapshot.groups.set('child', 'review')
    await it_.notifier.tick()
    await it_.notifier.tick()
    it_.snapshot.groups.set('child', 'other')
    await it_.notifier.tick()
    it_.snapshot.groups.set('child', 'review')
    await it_.notifier.tick()

    expect(it_.typed).toHaveLength(2)
    expect(it_.notifies.list({})[0].events.map((event) => event.cause)).toEqual(['group:review', 'group:review'])
  })

  it('reads the bot state each pass and wakes the coordinator once per entry', async () => {
    const it_ = harness()
    await it_.notifies.watch('child', { sessionId: 'coordinator', text: 'wake', onGroups: [], onStates: ['waiting'] })
    it_.snapshot.sessions = [{ sessionId: 'child', life: 'live', automationState: 'working' } as SessionInfo]
    await it_.notifier.tick()
    expect(it_.typed).toEqual([])
    it_.snapshot.sessions = [{ sessionId: 'child', life: 'live', automationState: 'waiting' } as SessionInfo]
    await it_.notifier.tick()
    await it_.notifier.tick()
    expect(it_.typed).toEqual([{ sessionId: 'coordinator', text: 'wake' }])
    // A state this build does not know reads as none.
    it_.snapshot.sessions = [{ sessionId: 'child', life: 'live', automationState: 'paused' } as unknown as SessionInfo]
    await it_.notifier.tick()
    expect(it_.notifies.watched()[0].seenState).toBeNull()
    expect(it_.notifies.list({})[0].events.map((event) => event.cause)).toEqual(['state:waiting'])
  })

  it('joins overlapping passes so observation and delivery each run once', async () => {
    const it_ = harness()
    await it_.notifies.watch('child', { sessionId: 'coordinator', text: 'wake', onGroups: [] })
    let finish!: (answer: 'delivered') => void
    const delivered = new Promise<'delivered'>((resolve) => { finish = resolve })
    let reached!: () => void
    const delivering = new Promise<void>((resolve) => { reached = resolve })
    const notifier = new SessionNotifier({
      sources: [it_.notifies], watch: it_.notifies, sessions: () => [], groups: () => new Map(),
      port: { deliver: async () => { reached(); return delivered }, taken: async () => true, holding: () => undefined, ...idlePort }, now: () => it_.clock.now, report: () => undefined,
    })
    const first = notifier.tick()
    await delivering
    expect(notifier.tick()).toBe(first)
    finish('delivered')
    await first
    expect(it_.notifies.list({})[0].events).toHaveLength(1)
    expect(it_.notifies.pending()).toEqual([])
  })

  it('starts one ten-second timer and stops scheduling when stopped', async () => {
    vi.useFakeTimers()
    const it_ = harness()
    const snapshot = vi.fn(() => [])
    const notifier = new SessionNotifier({
      sources: [], watch: it_.notifies, sessions: snapshot, groups: () => new Map(),
      port: { deliver: async () => 'delivered', taken: async () => true, holding: () => undefined, ...idlePort }, now: () => it_.clock.now, report: () => undefined,
    })
    notifier.start()
    notifier.start()
    await vi.advanceTimersByTimeAsync(9_999)
    expect(snapshot).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(snapshot).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(snapshot).toHaveBeenCalledTimes(2)
    notifier.stop()
    await vi.advanceTimersByTimeAsync(20_000)
    expect(snapshot).toHaveBeenCalledTimes(2)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('tracks surfaced foreign-draft deferrals and delivers on the 10 s pass once composer empties and user is quiet', async () => {
    let composer: SessionNotifyComposerState = 'text'
    let lastInput: number | null = 1_000
    let changes = 0
    const it_ = harness({
      composerState: () => composer,
      lastUserInputAt: () => lastInput,
      onChanged: () => { changes += 1 },
    })
    await it_.put('a1')
    it_.answers.push({ kind: 'deferred', reason: 'foreign-draft', draft: 'half typed', hasDraft: true, draftCopyable: true })
    await it_.notifier.tick()

    const blocked = it_.notifier.blockedOf('coordinator')
    expect(blocked).toHaveLength(1)
    expect(blocked[0]).toMatchObject({
      id: SessionNotifier.idOf(SessionNotifier.keyOf('coordinator', 'wake')),
      reason: 'foreign-draft',
      text: 'wake',
      since: 1_000,
      deferredAt: 1_000,
      hasDraft: true,
    })
    expect(changes).toBe(1)

    // Still typing: stays deferred.
    it_.clock.now += 10_000
    await it_.notifier.tick()
    expect(it_.typed).toHaveLength(1)

    // Composer clears and user has not typed for >= 10 s: delivers immediately without waiting for 1/30 min backoff.
    composer = 'empty'
    lastInput = it_.clock.now - 10_000
    it_.clock.now += 10_000
    await it_.notifier.tick()
    expect(it_.typed).toHaveLength(2)
    expect(it_.stateOf('a1')?.state).toBe('delivered')
    expect(it_.notifier.blockedOf('coordinator')).toEqual([])
    expect(changes).toBe(2)
  })

  it('debounces fast-path delivery until two consecutive empty passes when user typed recently, and reads composer once per session per pass', async () => {
    let composer: SessionNotifyComposerState = 'text'
    let lastInput = 1_000
    const it_ = harness({
      composerState: () => composer,
      lastUserInputAt: () => lastInput,
    })
    await it_.put('a1', { sessionId: 'coordinator', text: 'wake one' })
    await it_.put('a2', { sessionId: 'coordinator', text: 'wake two' })
    it_.answers.push(
      { kind: 'deferred', reason: 'foreign-draft', draft: 'draft', hasDraft: true, draftCopyable: true },
      { kind: 'deferred', reason: 'foreign-draft', draft: 'draft', hasDraft: true, draftCopyable: true },
    )
    await it_.notifier.tick()
    expect(it_.notifier.blockedOf('coordinator')).toHaveLength(2)

    // User just cleared composer 2 s ago -> first empty pass holds, composer read only once for both wakes.
    composer = 'empty'
    it_.clock.now += 10_000
    lastInput = it_.clock.now - 2_000
    await it_.notifier.tick()
    expect(it_.composerReads).toEqual(['coordinator'])
    expect(it_.typed).toHaveLength(2)
    expect(it_.notifier.blockedOf('coordinator').every((entry) => entry.hasDraft === false)).toBe(true)

    // User types again -> streak resets.
    composer = 'text'
    it_.clock.now += 10_000
    lastInput = it_.clock.now - 1_000
    await it_.notifier.tick()
    expect(it_.typed).toHaveLength(2)

    // First empty pass after typing again -> holds; second consecutive empty pass -> delivers even if input was recent.
    composer = 'empty'
    it_.clock.now += 10_000
    lastInput = it_.clock.now - 2_000
    await it_.notifier.tick()
    expect(it_.typed).toHaveLength(2)

    it_.clock.now += 10_000
    lastInput = it_.clock.now - 2_000
    await it_.notifier.tick()
    expect(it_.typed).toHaveLength(4)
    expect(it_.notifier.blockedOf('coordinator')).toEqual([])
  })

  it('delivers not-live deferred wakes on the 10 s fast path once the reopened session composer reads empty', async () => {
    let composer: SessionNotifyComposerState = 'not-live'
    const it_ = harness({
      composerState: () => composer,
      lastUserInputAt: () => null,
    })
    await it_.put('a1')
    it_.answers.push({ kind: 'deferred', reason: 'not-live' })
    await it_.notifier.tick()
    expect(it_.notifier.blockedOf('coordinator')).toMatchObject([{ reason: 'not-live', hasDraft: false }])

    composer = 'empty'
    it_.clock.now += 10_000
    await it_.notifier.tick()
    expect(it_.typed).toHaveLength(2)
    expect(it_.stateOf('a1')?.state).toBe('delivered')
    expect(it_.notifier.blockedOf('coordinator')).toEqual([])
  })

  it('keeps surfaced deferrals alive up to 14 days while expiring transient failures at 24 hours', async () => {
    const it_ = harness({ composerState: () => 'text' })
    await it_.put('surfaced', { sessionId: 'coordinator', text: 'keep me' })
    await it_.put('transient', { sessionId: 'coordinator', text: 'drop me' })
    it_.answers.push(
      { kind: 'deferred', reason: 'foreign-draft', draft: 'note', hasDraft: true, draftCopyable: true },
      { kind: 'deferred', reason: 'transient' },
    )
    await it_.notifier.tick()

    // Past 24 hours: transient expires, surfaced stays alive.
    it_.clock.now = 1_000 + SessionNotifier.giveUpMillisecondsConst + 1
    it_.answers.push({ kind: 'deferred', reason: 'foreign-draft', draft: 'note', hasDraft: true, draftCopyable: true })
    await it_.notifier.tick()
    expect(it_.stateOf('transient')?.state).toBe('expired')
    expect(it_.stateOf('surfaced')?.state).toBe('pending')
    expect(it_.notifier.blockedOf('coordinator')).toHaveLength(1)

    // Past 14 days: surfaced expires too.
    it_.clock.now = 1_000 + SessionNotifier.surfacedGiveUpMsConst + 1
    await it_.notifier.tick()
    expect(it_.stateOf('surfaced')?.state).toBe('expired')
    expect(it_.notifier.blockedOf('coordinator')).toEqual([])
  })

  it('classifies persisted attempted wakes on first pass after restart so 14-day deferrals survive and transient ones expire', async () => {
    const it_ = harness({ composerState: () => 'text' })
    await it_.put('surfaced', { sessionId: 'coordinator', text: 'keep after restart' })
    await it_.put('transient', { sessionId: 'coordinator', text: 'expire after restart' })
    it_.answers.push(
      { kind: 'deferred', reason: 'foreign-draft', draft: 'note', hasDraft: true, draftCopyable: true },
      { kind: 'deferred', reason: 'transient' },
    )
    await it_.notifier.tick()

    // Simulate restart 26 hours later with a fresh SessionNotifier sharing the persisted store.
    it_.clock.now = 1_000 + 26 * 60 * minuteConst
    const restartAnswers: Answer[] = [
      { kind: 'deferred', reason: 'foreign-draft', draft: 'note', hasDraft: true, draftCopyable: true },
      { kind: 'deferred', reason: 'transient' },
    ]
    const restarted = new SessionNotifier({
      sources: [it_.store.notifySource()],
      watch: { watched: () => [], observe: async () => undefined },
      sessions: () => [],
      groups: () => new Map(),
      port: {
        deliver: async () => restartAnswers.shift() ?? 'delivered',
        taken: async () => true,
        holding: () => undefined,
        ...idlePort,
      },
      now: () => it_.clock.now,
      report: () => undefined,
    })

    await restarted.tick()
    expect(it_.stateOf('surfaced')?.state).toBe('pending')
    expect(restarted.blockedOf('coordinator')).toMatchObject([{
      id: SessionNotifier.idOf(SessionNotifier.keyOf('coordinator', 'keep after restart')),
      reason: 'foreign-draft',
    }])
    expect(it_.stateOf('transient')?.state).toBe('expired')
  })

  it('dismisses every coalesced source item, clears blockedOf, and returns not-found for stale ids', async () => {
    let changes = 0
    const it_ = harness({ composerState: () => 'text', onChanged: () => { changes += 1 } })
    await it_.put('a1')
    await it_.notifies.watch('child', { sessionId: 'coordinator', text: 'wake', onGroups: [] })
    await it_.notifies.observe('child', { life: 'gone', group: null, state: null }, it_.clock.now)
    it_.answers.push({ kind: 'deferred', reason: 'foreign-draft', draft: 'draft', hasDraft: true, draftCopyable: true })
    await it_.notifier.tick()

    const id = it_.notifier.blockedOf('coordinator')[0].id
    expect(await it_.notifier.dismiss('coordinator', id)).toBe('dismissed')
    expect(it_.stateOf('a1')?.state).toBe('expired')
    expect(it_.notifies.list({})[0].events[0].state).toBe('expired')
    expect(it_.notifier.blockedOf('coordinator')).toEqual([])
    expect(changes).toBe(2)
    expect(await it_.notifier.dismiss('coordinator', id)).toBe('not-found')
  })

  it('serializes deliverNow with an in-flight tick so the same line is never typed twice', async () => {
    const it_ = harness()
    await it_.put('a1')
    let releaseFirst!: (answer: Answer) => void
    const firstDeliver = new Promise<Answer>((resolve) => { releaseFirst = resolve })
    let reachedFirst!: () => void
    const firstStarted = new Promise<void>((resolve) => { reachedFirst = resolve })
    const calls: string[] = []
    const notifier = new SessionNotifier({
      sources: [it_.store.notifySource()],
      watch: { watched: () => [], observe: async () => undefined },
      sessions: () => [],
      groups: () => new Map(),
      port: {
        deliver: async (_sessionId, text) => {
          calls.push(text)
          if (calls.length === 1) {
            reachedFirst()
            return firstDeliver
          }
          return 'delivered'
        },
        taken: async () => true,
        holding: () => undefined,
        ...idlePort,
      },
      now: () => it_.clock.now,
      report: () => undefined,
    })

    const id = SessionNotifier.idOf(SessionNotifier.keyOf('coordinator', 'wake'))
    const tickPromise = notifier.tick()
    await firstStarted
    const sendNowPromise = notifier.deliverNow('coordinator', id)

    // Still only one deliver call while tick is in flight.
    expect(calls).toHaveLength(1)
    releaseFirst('delivered')
    await tickPromise
    expect(await sendNowPromise).toBe('not-found')
    expect(calls).toHaveLength(1)
    expect(it_.stateOf('a1')?.state).toBe('delivered')
  })

  it('invokes beforePass with sessions, reconciled flag, and timestamp before reading sources.pending()', async () => {
    const order: string[] = []
    const observed: { count: number; reconciled: boolean; now: number }[] = []
    let clock = 50_000
    const pendingItems: { id: string; sessionId: string; text: string; at: number; attempts: number }[] = []
    const delivered: string[] = []
    const notifier = new SessionNotifier({
      sources: [{
        pending: () => {
          order.push('pending')
          return pendingItems
        },
        note: async (ids, state) => {
          if (state === 'delivered') delivered.push(...ids)
        },
      }],
      watch: { watched: () => [], observe: async () => undefined },
      sessions: () => [],
      reconciled: () => false,
      beforePass: (sessions, reconciled, now) => {
        order.push('beforePass')
        observed.push({ count: sessions.length, reconciled, now })
        pendingItems.push({ id: 'w1', sessionId: 's1', text: 'wake from beforePass', at: now, attempts: 0 })
      },
      groups: () => new Map(),
      port: {
        deliver: async () => 'delivered',
        taken: async () => true,
        holding: () => undefined,
        ...idlePort,
      },
      now: () => clock,
      report: () => undefined,
    })

    await notifier.tick()
    expect(order).toEqual(['beforePass', 'pending'])
    expect(observed).toEqual([{ count: 0, reconciled: false, now: 50_000 }])
    expect(delivered).toEqual(['w1'])
  })
})
