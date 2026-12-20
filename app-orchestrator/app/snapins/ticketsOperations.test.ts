import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BuiltInSnapins, type PlanWatchesPort } from '../../../lib-orchestrator/snapins/builtInSnapinsView'
import type { AttemptRecord } from '../../../lib-orchestrator/snapins/shared/snapinContract'
import type { PlanFileAttempt } from '../../../lib-orchestrator/snapins/snapinsManager'
import type { SessionInfo, SessionsSnapshot, WorktreeResultDto } from '../../../lib-orchestrator/sessionManager/sessionManagerApi.types'
import { SessionLimits } from '../../../lib-orchestrator/sessionManager/sessionLimits'
import type { CommitActionRunRow } from '../../../lib-orchestrator/versioning/commitActions'
import { RegistryBench } from '../remoteControl/fixtures/registryBench'
import { CommitActionsRunner } from '../versioning/commitActionsRunner'
import { SessionTicketCloser } from './sessionTicketCloser'
import { TicketsOperations, type TicketWakeDeps } from './ticketsOperations'

const tempDirs: string[] = []
afterEach(async () => { for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true }) })

async function makeTicketWatches(now = () => 5_000): Promise<PlanWatchesPort> {
  const dir = await mkdtemp(join(tmpdir(), 'jamat-ticket-watches-'))
  tempDirs.push(dir)
  return BuiltInSnapins.planWatches(dir, { now, report: vi.fn(), normalizeKey: (key) => key, subject: 'Ticket watches' })
}

describe('TicketsOperations', () => {
  it('registers tickets.open as a write with a strict body and passes the request to the opener', async () => {
    const opened = { sessionId: 's1', title: '281-i42 - Checkout fails', reused: false, stage: 'implement' as const, worktree: 'Q:/wt',
      ticket: 'o/jamat#42', url: 'https://tracker.test/o/jamat/issues/42' }
    const open = vi.fn(async () => ({ ok: true as const, value: opened }))
    const bench = new RegistryBench()
    new TicketsOperations({ open, planProgress: async () => ({ plans: [] }) }, { rows: vi.fn() }).register(bench.registry)
    expect(bench.registry.isWrite('tickets.open')).toBe(true)
    const request = { url: 'https://tracker.test/o/jamat/issues/42', stage: 'plan', isolation: 'wc', agent: 'claude', model: 'opus', effort: 'high', parentSessionId: 's0' }
    expect(await bench.call('tickets.open', request)).toEqual({ ok: true, value: { ...opened, wake: { registered: false, reason: 'opened from the window' } } })
    expect(open).toHaveBeenCalledWith(request)
    for (const body of [{}, { url: '' }, { url: 'x', stage: 'review' }, { url: 'x', isolation: 'vm' }, { url: 'x', agent: 'gpt' }, { url: 'x', wake: true }, { url: 'x', wake: { sessionId: '' } }, { url: 'x', extra: 1 }])
      expect(await bench.call('tickets.open', body)).toMatchObject({ ok: false, error: { code: 'invalid-request' } })
    expect(open).toHaveBeenCalledOnce()
  })

  it('answers a refusal with its reason and the source code and fields as data', async () => {
    const bench = new RegistryBench()
    new TicketsOperations({ open: async () => ({ ok: false, code: 'stage-open', detail: 'o/jamat#42 has an open plan session', sessionId: 's1' }),
      planProgress: async () => ({ plans: [] }) }, { rows: vi.fn() }).register(bench.registry)
    expect(await bench.call('tickets.open', { url: 'https://tracker.test/o/jamat/issues/42' })).toEqual({ ok: false, error: {
      code: 'operation-failed', detail: 'o/jamat#42 has an open plan session', data: { sourceCode: 'stage-open', sessionId: 's1' } } })
  })

  it('answers unavailable when no Tickets source or context exists', async () => {
    const bench = new RegistryBench()
    new TicketsOperations(BuiltInSnapins.ticketOpener([], () => null), BuiltInSnapins.ticketLog([], () => null)).register(bench.registry)
    expect(await bench.call('tickets.open', { url: 'https://tracker.test/o/jamat/issues/42' }))
      .toMatchObject({ ok: false, error: { data: { sourceCode: 'unavailable' } } })
    expect(await bench.call('tickets.planProgress', {})).toEqual({ ok: true, value: { plans: [] } })
    expect(await bench.call('tickets.log', { sessionId: 's1' })).toEqual({ ok: true, value: { rows: [] } })
  })

  it('answers the plan counts as a read with an empty strict body', async () => {
    const plans = [{ key: 'svntea/o/jamat:.aidocs/plans/x.md', closed: 2, total: 5 }]
    const bench = new RegistryBench()
    new TicketsOperations({ open: async () => { throw new Error('not opened') }, planProgress: async () => ({ plans }) }, { rows: vi.fn() })
      .register(bench.registry)
    expect(bench.registry.isWrite('tickets.planProgress')).toBe(false)
    expect(await bench.call('tickets.planProgress', {})).toEqual({ ok: true, value: { plans } })
    expect(await bench.call('tickets.planProgress', { extra: 1 })).toMatchObject({ ok: false, error: { code: 'invalid-request' } })
  })

  it('registers tickets.log as a read that answers the action log of one session', async () => {
    const rowsOf = [{ at: 1, title: 'Ticket resolved', state: 'done' as const, detail: 'o/jamat#42 Checkout fails' }]
    const rows = vi.fn(async () => rowsOf)
    const bench = new RegistryBench()
    new TicketsOperations({ open: vi.fn(), planProgress: vi.fn() }, { rows }).register(bench.registry)
    expect(bench.registry.isWrite('tickets.log')).toBe(false)
    expect(await bench.call('tickets.log', { sessionId: 's1' })).toEqual({ ok: true, value: { rows: rowsOf } })
    expect(rows).toHaveBeenCalledWith('s1')
    for (const body of [{}, { sessionId: '' }, { sessionId: 's1', extra: 1 }])
      expect(await bench.call('tickets.log', body)).toMatchObject({ ok: false, error: { code: 'invalid-request' } })
  })

  it('registers tickets.openPlan as a write with a strict body and delegates to the plan opener', async () => {
    const fileResult = {
      kind: 'file' as const,
      source: { kind: 'detected' as const, sessionId: 's1', path: 'Q:/Apps/Jamat/.aidocs/plans/p.md' },
      documentKey: 'plan-key',
      title: 'p.md',
    }
    const openPlan = vi.fn(async () => ({ ok: true as const, value: fileResult }))
    const bench = new RegistryBench()
    new TicketsOperations({ open: vi.fn(), planProgress: vi.fn() }, { rows: vi.fn() }, { open: openPlan }).register(bench.registry)
    expect(bench.registry.isWrite('tickets.openPlan')).toBe(true)
    const request = { tracker: 'tracker-1', project: 'o/jamat', path: '.aidocs/plans/p.md', sessionIds: ['s1'] }
    expect(await bench.call('tickets.openPlan', request)).toEqual({ ok: true, value: fileResult })
    expect(openPlan).toHaveBeenCalledWith(request)
    for (const body of [{}, { tracker: '', project: '', path: '', sessionIds: [] }, { ...request, extra: 1 }])
      expect(await bench.call('tickets.openPlan', body)).toMatchObject({ ok: false, error: { code: 'invalid-request' } })
    expect(openPlan).toHaveBeenCalledOnce()
  })

  it('registers tickets.ticketUrl as a read with a strict body and keeps the source refusal code', async () => {
    const ticketUrl = vi.fn(async (ref: { ticket: string }) => ref.ticket === '42'
      ? { ok: true as const, value: { url: 'https://tracker.test/o/jamat/issues/42' } }
      : { ok: false as const, code: 'not-found' as const, detail: 'Ticket 7 was not found in o/jamat' })
    const bench = new RegistryBench()
    new TicketsOperations({ open: vi.fn(), planProgress: vi.fn(), ticketUrl }, { rows: vi.fn() }).register(bench.registry)
    expect(bench.registry.isWrite('tickets.ticketUrl')).toBe(false)
    const request = { tracker: 'tracker-1', project: 'o/jamat', ticket: '42' }
    expect(await bench.call('tickets.ticketUrl', request)).toEqual({ ok: true, value: { url: 'https://tracker.test/o/jamat/issues/42' } })
    expect(ticketUrl).toHaveBeenCalledWith(request)
    expect(await bench.call('tickets.ticketUrl', { ...request, ticket: '7' }))
      .toMatchObject({ ok: false, error: { code: 'not-found', data: { sourceCode: 'not-found' } } })
    for (const body of [{}, { ...request, ticket: '' }, { ...request, extra: 1 }])
      expect(await bench.call('tickets.ticketUrl', body)).toMatchObject({ ok: false, error: { code: 'invalid-request' } })
    expect(ticketUrl).toHaveBeenCalledTimes(2)
  })

  it('answers tickets.ticketUrl unavailable without a Tickets source', async () => {
    const bench = new RegistryBench()
    new TicketsOperations(BuiltInSnapins.ticketOpener([], () => null), BuiltInSnapins.ticketLog([], () => null)).register(bench.registry)
    expect(await bench.call('tickets.ticketUrl', { tracker: 't', project: 'p', ticket: '1' }))
      .toMatchObject({ ok: false, error: { code: 'operation-failed', data: { sourceCode: 'unavailable' } } })
  })

  it('registers tickets.close, runs a pending ticket.close once, refuses a second call and refuses sessions without a ticket', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'jamat-tickets-close-'))
    tempDirs.push(dir)
    const closeHandler = vi.fn(async () => ({ ok: true as const }))
    const runner = new CommitActionsRunner(join(dir, 'commit-actions.json'), { report: vi.fn() })
    runner.register({ kind: 'ticket.close', validate: () => null, run: closeHandler })
    const closeAction = { action: { id: 'ticket-close', kind: 'ticket.close', title: 'Close #42', payload: { tickets: [{ tracker: 't1', project: 'o/jamat', ticket: '42' }], comment: 'Done.' } }, checked: true }
    runner.committed({ sessionId: 's-ticket', root: 'Q:/Apps/Jamat', revisions: ['123'], proven: true, defer: 'waiting for test confirmation' }, [closeAction])

    const makeSession = (sessionId: string, number: string, hasTicket: boolean): SessionInfo => ({
      sessionId,
      tabTitle: `${number} - Work`,
      titleParts: { number, label: 'Work' },
      ...(hasTicket ? { ticket: { tickets: [{ tracker: 't1', project: 'o/jamat', ticket: '42' }], stage: 'implement' as const, group: 'g1', plan: null } } : {}),
    }) as unknown as SessionInfo
    const snapshot: SessionsSnapshot = { sessions: [
      makeSession('s-ticket', '001', true),
      makeSession('s-no-pending', '002', true),
      makeSession('s-plain', '003', false),
    ] } as unknown as SessionsSnapshot

    const bench = new RegistryBench()
    new TicketsOperations({ open: vi.fn(), planProgress: vi.fn() }, { rows: vi.fn() }, undefined,
      new SessionTicketCloser({ snapshot: () => snapshot }, runner)).register(bench.registry)
    expect(bench.registry.isWrite('tickets.close')).toBe(true)

    expect(await bench.call('tickets.close', { session: { kind: 'sessionId', sessionId: 's-ticket' } }))
      .toEqual({ ok: true, value: { sessionId: 's-ticket', closed: true, revisions: ['123'] } })
    expect(closeHandler).toHaveBeenCalledExactlyOnceWith(closeAction.action.payload, { root: 'Q:/Apps/Jamat', revisions: ['123'] }, expect.any(AbortSignal))

    expect(await bench.call('tickets.close', { session: { kind: 'sessionId', sessionId: 's-ticket' } }))
      .toMatchObject({ ok: false, error: { code: 'operation-failed', data: { sourceCode: 'already-closed' } } })
    expect(await bench.call('tickets.close', { session: { kind: 'sessionId', sessionId: 's-plain' } }))
      .toMatchObject({ ok: false, error: { code: 'operation-failed', data: { sourceCode: 'no-ticket' } } })
    expect(await bench.call('tickets.close', { session: { kind: 'number', number: '002' } }))
      .toMatchObject({ ok: false, error: { code: 'operation-failed', data: { sourceCode: 'no-pending-close' } } })
    expect(await bench.call('tickets.close', { session: { kind: 'sessionId', sessionId: 'missing' } }))
      .toMatchObject({ ok: false, error: { code: 'not-found', data: { sourceCode: 'not-found' } } })
  })

  it('registers a wake on tickets.open for a local agent session, respects --no-wake/window/missing/reused ownership, and never fails the open', async () => {
    const itemKey = 'tickets:0123456789abcdef'
    const url = 'https://tracker.test/o/jamat/issues/148'
    const watches = await makeTicketWatches(() => 10_000)
    let sessions: Pick<SessionInfo, 'sessionId' | 'kind' | 'title' | 'ticket'>[] = [
      { sessionId: 'origin-1', kind: 'agent', title: '177 - Origin 1' },
      { sessionId: 'origin-2', kind: 'agent', title: '178 - Origin 2' },
      { sessionId: 'shell-1', kind: 'shell', title: '179 - Shell' },
      { sessionId: 's-ticket', kind: 'agent', title: '368-i148 - Ticket wake',
        ticket: { tickets: [{ tracker: 't1', project: 'o/jamat', ticket: '148' }], stage: 'implement', group: itemKey, plan: null } },
    ]
    let reused = false
    let openedTitle = '368-i148 - Ticket wake'
    const open = vi.fn(async () => ({
      ok: true as const,
      value: { sessionId: 's-ticket', title: openedTitle, reused, stage: 'implement' as const, worktree: 'Q:/wt', ticket: 'o/jamat#148', url },
    }))
    const wakeDeps: TicketWakeDeps = {
      watches,
      watchSeen: () => ['old-a:released'],
      watchPhases: () => ({ a1: 'pending' }),
      attempts: () => [],
      worktreeResults: async () => ({ ok: true, value: { results: [] } }),
      commitRuns: () => [],
      sessions: () => sessions,
      cliCommand: () => 'node "Q:/Apps/Jamat/skills/claude/appjamat-v3/scripts/jamat-v3.mjs"',
    }
    const bench = new RegistryBench()
    new TicketsOperations({ open, planProgress: async () => ({ plans: [] }) }, { rows: vi.fn() }, undefined, undefined, wakeDeps).register(bench.registry)

    // Catalog advertises wake so the CLI can detect support on newer controllers.
    const schema = bench.registry.catalog().find((entry) => entry.name === 'tickets.open')?.inputSchema as { properties?: Record<string, unknown> } | undefined
    expect(schema?.properties).toHaveProperty('wake')

    // Local agent open registers wake on review, waiting and blocked with Jamat's one-line read instruction.
    expect(await bench.call('tickets.open', { url, wake: { sessionId: 'origin-1' } }, 'local-cli')).toEqual({
      ok: true,
      value: { sessionId: 's-ticket', title: openedTitle, reused: false, stage: 'implement', worktree: 'Q:/wt', ticket: 'o/jamat#148', url,
        wake: { registered: true, sessionId: 'origin-1' } },
    })
    expect(open).toHaveBeenLastCalledWith({ url })
    const stored = watches.get(itemKey)
    expect(stored).toMatchObject({
      path: itemKey,
      sessionId: 'origin-1',
      onPhases: ['review', 'waiting', 'blocked'],
      seen: ['old-a:released'],
      seenPhases: { a1: 'pending' },
    })
    expect(stored!.text).not.toMatch(/[\r\n]/)
    expect(stored!.text.length).toBeLessThanOrEqual(SessionLimits.worktreeNotifyCharacters)
    expect(stored!.text).toContain('368-i148 - Ticket wake')
    expect(stored!.text).toContain(url)
    expect(stored!.text).toContain(`node "Q:/Apps/Jamat/skills/claude/appjamat-v3/scripts/jamat-v3.mjs" tickets attempts --url "${url}"`)
    expect(stored!.text).toContain('report to the person without editing files or committing')

    // Reused open by another agent does NOT take the wake while origin-1 still exists.
    reused = true
    expect(await bench.call('tickets.open', { url, wake: { sessionId: 'origin-2' } }, 'local-cli')).toMatchObject({
      ok: true,
      value: { reused: true, wake: { registered: false, reason: 'already watched by 177 - Origin 1' } },
    })
    expect(watches.get(itemKey)?.sessionId).toBe('origin-1')

    // Once origin-1 no longer exists, a reused open takes over and drops origin-1's stale pending events.
    watches.addEvent(itemKey, 'stale:released', 10_500)
    sessions = sessions.filter((entry) => entry.sessionId !== 'origin-1')
    expect(await bench.call('tickets.open', { url, wake: { sessionId: 'origin-2' } }, 'local-cli')).toMatchObject({
      ok: true,
      value: { reused: true, wake: { registered: true, sessionId: 'origin-2' } },
    })
    expect(watches.get(itemKey)).toMatchObject({ sessionId: 'origin-2', events: [] })

    // Disabled by caller, omitted wake, window caller, shell session, missing session, and self-open never fail the open.
    expect(await bench.call('tickets.open', { url, wake: false }, 'local-cli')).toMatchObject({
      ok: true, value: { wake: { registered: false, reason: 'disabled by caller' } },
    })
    expect(await bench.call('tickets.open', { url }, 'local-cli')).toMatchObject({
      ok: true, value: { wake: { registered: false, reason: 'no calling session' } },
    })
    expect(await bench.call('tickets.open', { url, wake: { sessionId: 'origin-2' } }, 'window')).toMatchObject({
      ok: true, value: { wake: { registered: false, reason: 'opened from the window' } },
    })
    expect(await bench.call('tickets.open', { url, wake: { sessionId: 'shell-1' } }, 'local-cli')).toMatchObject({
      ok: true, value: { wake: { registered: false, reason: 'calling session 179 - Shell is not an agent session' } },
    })
    expect(await bench.call('tickets.open', { url, wake: { sessionId: 'gone-9' } }, 'local-cli')).toMatchObject({
      ok: true, value: { wake: { registered: false, reason: 'calling session gone-9 does not exist' } },
    })
    expect(await bench.call('tickets.open', { url, wake: { sessionId: 's-ticket' } }, 'local-cli')).toMatchObject({
      ok: true, value: { wake: { registered: false, reason: 'calling session is the ticket session itself' } },
    })

    // Long session titles truncate cleanly to fit the 800-character limit while preserving URL and command.
    reused = false
    openedTitle = `368-i148 - ${'Very long title '.repeat(80)}`
    expect(await bench.call('tickets.open', { url, wake: { sessionId: 'origin-2' } }, 'local-cli')).toMatchObject({
      ok: true, value: { wake: { registered: true, sessionId: 'origin-2' } },
    })
    const longStored = watches.get(itemKey)!
    expect(longStored.text.length).toBeLessThanOrEqual(SessionLimits.worktreeNotifyCharacters)
    expect(longStored.text).toContain(`tickets attempts --url "${url}"`)

    // A watch-store write failure never fails tickets.open.
    const failingBench = new RegistryBench()
    new TicketsOperations({ open, planProgress: async () => ({ plans: [] }) }, { rows: vi.fn() }, undefined, undefined, {
      ...wakeDeps,
      watches: { get: (k) => watches.get(k), clear: (k) => watches.clear(k), set: () => { throw new Error('disk full') } },
    }).register(failingBench.registry)
    expect(await failingBench.call('tickets.open', { url, wake: { sessionId: 'origin-2' } }, 'local-cli')).toMatchObject({
      ok: true, value: { sessionId: 's-ticket', wake: { registered: false, reason: 'disk full' } },
    })
  })

  it('registers tickets.attempts as a read returning attempts oldest-first with phase, attemptPhase, actions and active watch', async () => {
    const itemKey = 'tickets:0123456789abcdef'
    const url = 'https://tracker.test/o/jamat/issues/148'
    const watches = await makeTicketWatches(() => 20_000)
    watches.set(itemKey, { sessionId: 'origin', text: 'wake text', onPhases: ['review', 'waiting', 'blocked'] }, [], {})
    const record1: AttemptRecord = {
      attemptId: 'a1', itemKey, title: '368-i148 - Plan', group: 'Jamat', mode: 'wt', projectDirectory: 'Q:/Apps/Jamat',
      agentId: 'antigravity', phase: 'completed', createdAt: 100, completedAt: 200, appliedThrough: 2, leaseHeld: false, sessionId: 's1', trail: 'Q:/trail-1',
    }
    const record2: AttemptRecord = {
      attemptId: 'a2', itemKey, title: '369-i148 - Impl', group: 'Jamat', mode: 'wt', projectDirectory: 'Q:/Apps/Jamat',
      agentId: 'antigravity', phase: 'waiting', createdAt: 300, appliedThrough: 3, leaseHeld: false, sessionId: 's2',
      outcome: { kind: 'analysis', waiting: 'user', detail: 'Needs API decision', at: 350 },
    }
    const rows: PlanFileAttempt[] = [
      { source: 'tickets', record: record1, session: undefined, holds: false },
      { source: 'tickets', record: record2, session: { sessionId: 's2', title: '369-i148 - Impl', life: 'live', worktreeView: { phase: 'active' } } as SessionInfo, holds: true },
    ]
    const wtResult = { tag: 'a1', result: 'committed', at: 190, mainUpdating: false, lines: [],
      revisions: [{ repository: 'http://svn/Jamat', revision: 2604, label: 'main' }] } as unknown as WorktreeResultDto
    const run: CommitActionRunRow = {
      runId: 'r1', root: 'Q:/Apps/Jamat', revisions: ['2604'], at: 195,
      actions: [{ id: 'ticket-stage', kind: 'ticket.stage', title: 'Move #148 to implement', state: 'done' }],
    }
    const bench = new RegistryBench()
    new TicketsOperations(
      {
        open: vi.fn(),
        planProgress: async () => ({ plans: [] }),
        resolveTicketUrl: async (raw) => raw === url
          ? { ok: true, value: { itemKeys: [itemKey], primaryKey: itemKey, ticket: 'o/jamat#148', url } }
          : { ok: false, code: 'unknown-url', detail: `${raw} is unknown` },
      },
      { rows: vi.fn() },
      undefined,
      undefined,
      {
        watches,
        watchSeen: () => [],
        watchPhases: () => ({}),
        attempts: (key) => key === itemKey ? rows : [],
        worktreeResults: async (filter) => ({ ok: true, value: { results: filter.tag === 'a1' ? [wtResult] : [] } }),
        commitRuns: (sessionId) => sessionId === 's1' ? [run] : [],
        sessions: () => [{ sessionId: 'origin', kind: 'agent', title: '177 - Origin' }],
        cliCommand: () => 'jamat-v3',
      },
    ).register(bench.registry)

    expect(bench.registry.isWrite('tickets.attempts')).toBe(false)
    expect(await bench.call('tickets.attempts', { url })).toEqual({
      ok: true,
      value: {
        url,
        ticket: 'o/jamat#148',
        watch: { sessionId: 'origin', title: '177 - Origin', text: 'wake text', onPhases: ['review', 'waiting', 'blocked'], since: 20_000, pending: 0, expired: 0 },
        attempts: [
          {
            attemptId: 'a1', sessionId: 's1', title: '368-i148 - Plan', number: 'i148', mode: 'wt',
            phase: 'settled', attemptPhase: 'completed', result: 'published', waiting: null, blocked: null,
            revisions: ['2604'], mainUpdating: false,
            actions: [{ id: 'ticket-stage', kind: 'ticket.stage', title: 'Move #148 to implement', state: 'done' }],
            trail: 'Q:/trail-1', detail: null, createdAt: 100, settledAt: 200,
          },
          {
            attemptId: 'a2', sessionId: 's2', title: '369-i148 - Impl', number: 'i148', mode: 'wt',
            phase: 'working', attemptPhase: 'waiting', result: null, waiting: 'Needs API decision', blocked: null,
            revisions: [], mainUpdating: false, actions: [],
            trail: null, detail: 'Needs API decision', createdAt: 300, settledAt: null,
          },
        ],
      },
    })
    expect(await bench.call('tickets.attempts', { url: 'https://unknown.test/x/issues/1' })).toMatchObject({
      ok: false, error: { code: 'operation-failed', data: { sourceCode: 'unknown-url' } },
    })
  })
})
