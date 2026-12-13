import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BuiltInSnapins } from '../../../lib-orchestrator/snapins/builtInSnapinsView'
import type { SessionInfo, SessionsSnapshot } from '../../../lib-orchestrator/sessionManager/sessionManagerApi.types'
import { RegistryBench } from '../remoteControl/fixtures/registryBench'
import { CommitActionsRunner } from '../versioning/commitActionsRunner'
import { SessionTicketCloser } from './sessionTicketCloser'
import { TicketsOperations } from './ticketsOperations'

const tempDirs: string[] = []
afterEach(async () => { for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true }) })

describe('TicketsOperations', () => {
  it('registers tickets.open as a write with a strict body and passes the request to the opener', async () => {
    const opened = { sessionId: 's1', title: '281-i42 - Checkout fails', reused: false, stage: 'implement' as const, worktree: 'Q:/wt',
      ticket: 'o/jamat#42', url: 'https://tracker.test/o/jamat/issues/42' }
    const open = vi.fn(async () => ({ ok: true as const, value: opened }))
    const bench = new RegistryBench()
    new TicketsOperations({ open, planProgress: async () => ({ plans: [] }) }, { rows: vi.fn() }).register(bench.registry)
    expect(bench.registry.isWrite('tickets.open')).toBe(true)
    const request = { url: 'https://tracker.test/o/jamat/issues/42', stage: 'plan', isolation: 'wc', agent: 'claude', model: 'opus', effort: 'high' }
    expect(await bench.call('tickets.open', request)).toEqual({ ok: true, value: opened })
    expect(open).toHaveBeenCalledWith(request)
    for (const body of [{}, { url: '' }, { url: 'x', stage: 'review' }, { url: 'x', isolation: 'vm' }, { url: 'x', agent: 'gpt' }, { url: 'x', extra: 1 }])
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
})
