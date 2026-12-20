import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { RemoteControlPeerConst } from '../../../lib-orchestrator/remoteControl/remoteControlPeerProtocol'
import { SessionWaitsStore } from '../../../lib-orchestrator/sessionManager/sessionManager'
import type { SessionInfo, SessionsSnapshot } from '../../../lib-orchestrator/sessionManager/sessionManagerApi.types'
import { RegistryBench } from '../remoteControl/fixtures/registryBench'
import { SessionWaitOperations } from './sessionWaitOperations'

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

describe('SessionWaitOperations', () => {
  const dirs: string[] = []

  function setup(options: {
    sessions?: SessionInfo[]
    planAttempts?: { set: string[]; applied: string[] }[]
  } = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'jamat-wait-ops-'))
    dirs.push(dir)
    const now = 1_700_000_000_000
    const store = new SessionWaitsStore(join(dir, 'session-waits.json'), {
      now: () => now,
      report: vi.fn(),
      planAttemptsOf: () => options.planAttempts ?? [],
    })
    const snapshot: SessionsSnapshot = {
      revision: 1,
      reconciled: true,
      host: { presence: 'running', hostVersion: null, hostInstanceId: null, liveCount: 1, lastStartError: null },
      categories: [],
      sessions: options.sessions ?? [makeSession({ sessionId: 's1' }), makeSession({ sessionId: 's2' })],
      orphans: [],
    }
    const ticketReader = {
      resolve: vi.fn(async (url: string) => {
        if (url.includes('/closed/'))
          return {
            ok: true as const,
            ref: { tracker: 't1', project: 'org/repo', ticket: '99' },
            displayRef: 'org/repo#99',
            canonicalUrl: url,
            state: 'closed' as const,
          }
        if (url.includes('/issues/'))
          return {
            ok: true as const,
            ref: { tracker: 't1', project: 'org/repo', ticket: '12' },
            displayRef: 'org/repo#12',
            canonicalUrl: url,
            state: 'open' as const,
          }
        return { ok: false as const, detail: 'Ticket URL does not match any configured tracker' }
      }),
    }
    const svnPoller = {
      resolveTarget: vi.fn(async (target: string) => {
        if (target.includes('bad')) return { ok: false as const, detail: 'Not an SVN working copy' }
        return { ok: true as const, url: 'http://svn.local/svn/repo/Project', lastChangedRevision: 2770, revision: 2771 }
      }),
    }
    const notifier = { nudge: vi.fn() }
    const bench = new RegistryBench()
    new SessionWaitOperations({
      store,
      sessions: { snapshot: () => snapshot },
      ticketReader,
      svnPoller,
      notifier,
      now: () => now,
    }).register(bench.registry)
    const call = (operation: string, body: unknown) => bench.call(operation, body, 'window')
    return { store, call, ticketReader, svnPoller, notifier, now }
  }

  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  it('registers all 5 trigger kinds, detects already-resolved, and rejects invalid inputs', async () => {
    const { call, now } = setup()

    // 1. ticket (open)
    const ticketRes = await call('sessions.wait', {
      sessionId: 's1',
      trigger: { kind: 'ticket', url: 'https://tracker.example/org/repo/issues/12' },
      note: 're-run build',
    })
    expect(ticketRes).toMatchObject({ ok: true, value: { status: 'registered', deduplicated: false } })

    // ticket (already closed -> already-resolved)
    const closedTicket = await call('sessions.wait', {
      sessionId: 's1',
      trigger: { kind: 'ticket', url: 'https://tracker.example/org/repo/closed/99' },
    })
    expect(closedTicket).toEqual({
      ok: true,
      value: { status: 'already-resolved', detail: expect.stringContaining('already closed') },
    })

    // ticket (unknown tracker URL -> invalid-request)
    const unknownTicket = await call('sessions.wait', {
      sessionId: 's1',
      trigger: { kind: 'ticket', url: 'https://unknown.example/foo' },
    })
    expect(unknownTicket).toMatchObject({ ok: false, error: { code: 'invalid-request' } })

    // 2. session (valid + self-wait refused)
    const sessRes = await call('sessions.wait', {
      sessionId: 's1',
      trigger: { kind: 'session', watchedSessionId: 's2', onEnd: true, onStates: [] },
    })
    expect(sessRes.ok).toBe(true)

    const selfWait = await call('sessions.wait', {
      sessionId: 's1',
      trigger: { kind: 'session', watchedSessionId: 's1', onEnd: true, onStates: [] },
    })
    expect(selfWait.ok).toBe(false)

    // 3. svn-rev (default remote baseline + already-resolved check)
    const svnDefault = await call('sessions.wait', {
      sessionId: 's1',
      trigger: { kind: 'svn-rev', target: 'Q:/wc/Project' },
    })
    expect(svnDefault).toMatchObject({
      ok: true,
      value: { status: 'registered', wait: { trigger: { kind: 'svn-rev', url: 'http://svn.local/svn/repo/Project', afterRevision: 2770 } } },
    })

    const svnResolved = await call('sessions.wait', {
      sessionId: 's1',
      trigger: { kind: 'svn-rev', target: 'Q:/wc/Project', afterRevision: 2765 },
    })
    expect(svnResolved).toEqual({
      ok: true,
      value: { status: 'already-resolved', detail: expect.stringContaining('r2770') },
    })

    // 4. plan
    const planRes = await call('sessions.wait', {
      sessionId: 's1',
      trigger: { kind: 'plan', path: 'Q:/proj/.aidocs/plans/p.md', items: ['U1'] },
    })
    expect(planRes.ok).toBe(true)

    // 5. timer
    const timerRes = await call('sessions.wait', {
      sessionId: 's1',
      trigger: { kind: 'timer', mode: 'every', everyMs: 30 * 60_000 },
    })
    expect(timerRes).toMatchObject({
      ok: true,
      value: { status: 'registered', wait: { trigger: { kind: 'timer', mode: 'every', nextAt: now + 30 * 60_000, maxAttempts: 30 } } },
    })

    // sessions.waits returns all 5
    const listed = await call('sessions.waits', { sessionId: 's1' })
    expect(listed.ok).toBe(true)
    if (!listed.ok) throw new Error('expected ok')
    expect((listed.value as { waits: unknown[] }).waits).toHaveLength(5)
  })

  it('handles idempotent sessions.unwait and sessions.waitCheckNow for timer vs non-timer waits', async () => {
    const { call, notifier } = setup()

    // Idempotent unwait when session has no waits
    const emptyUnwait = await call('sessions.unwait', { sessionId: 's1', all: true })
    expect(emptyUnwait).toEqual({ ok: true, value: { removed: 0 } })

    const ticket = await call('sessions.wait', {
      sessionId: 's1',
      trigger: { kind: 'ticket', url: 'https://tracker.example/org/repo/issues/12' },
    })
    const timer = await call('sessions.wait', {
      sessionId: 's1',
      trigger: { kind: 'timer', mode: 'every', everyMs: 30 * 60_000 },
    })
    const ticketWaitId = ((ticket as { value: { wait: { id: string } } }).value).wait.id
    const timerWaitId = ((timer as { value: { wait: { id: string } } }).value).wait.id

    // waitCheckNow rejects non-timer waits
    const nonTimerCheck = await call('sessions.waitCheckNow', { sessionId: 's1', id: ticketWaitId })
    expect(nonTimerCheck).toMatchObject({ ok: false, error: { code: 'invalid-request' } })

    // waitCheckNow fires timer wait and nudges notifier
    const timerCheck = await call('sessions.waitCheckNow', { sessionId: 's1', id: timerWaitId })
    expect(timerCheck).toEqual({ ok: true, value: { triggered: true } })
    expect(notifier.nudge).toHaveBeenCalledTimes(1)

    // Cancel all clears remaining waits
    const cleared = await call('sessions.unwait', { sessionId: 's1', all: true })
    expect(cleared).toEqual({ ok: true, value: { removed: 2 } })
  })

  it('erasing a session removes its persisted waits via forgetSession', async () => {
    const { store, call } = setup()
    await call('sessions.wait', {
      sessionId: 's1',
      trigger: { kind: 'timer', mode: 'every', everyMs: 30 * 60_000 },
    })
    expect(store.list('s1')).toHaveLength(1)
    expect(store.forgetSession('s1')).toBe(1)
    expect(store.list('s1')).toHaveLength(0)
  })

  it('keeps all wait RPCs local-only (excluded from RemoteControlPeerConst.controlOperations)', () => {
    const peerOps = RemoteControlPeerConst.controlOperations as readonly string[]
    expect(peerOps).not.toContain('sessions.wait')
    expect(peerOps).not.toContain('sessions.waits')
    expect(peerOps).not.toContain('sessions.unwait')
    expect(peerOps).not.toContain('sessions.waitCheckNow')
  })
})
