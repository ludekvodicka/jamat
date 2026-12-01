import { expect, it, vi } from 'vitest'

import { WorkflowPortsOf } from './workflowPorts'

// UA1-J12-3: an approval whose answer the channel lost kept "Committing" beside a bare timeout.
it('names an approval the channel left unanswered by what the source proved before the connection was lost', () => {
  const lost = (accepted: boolean) => ({ ok: false as const, error: 'Remote session view request timed out', channelLost: { computer: 'Peer PC', accepted } })
  expect(WorkflowPortsOf.reviewResult(lost(true))).toEqual({ kind: 'refused',
    sentence: 'The source accepted the approval; the outcome is unknown until the connection to Peer PC returns.' })
  expect(WorkflowPortsOf.reviewResult(lost(false))).toEqual({ kind: 'refused',
    sentence: 'No answer from Peer PC: the connection is lost, so whether the source accepted the approval is unknown until it returns.' })
  expect(WorkflowPortsOf.reviewResult({ ok: false, error: 'Shared Finish approval is unsupported by this peer' }))
    .toEqual({ kind: 'refused', sentence: 'Shared Finish approval is unsupported by this peer' })
})

// The worker-lost wait named Resume and offered no such press (UA1-J14R-3): Resume worker is the row's
// Resume session, the reopen and then the reattach of every panel that holds the session.
it('resumes the worker as the Resume session of the row does, and names a refused reopen', async () => {
  const call = vi.fn((operation: string, body: unknown) => Promise.resolve({ ok: true as const, value: { ok: true as const, value: { operation, body } } }))
  const publishTerminalRestarted = vi.fn(() => Promise.resolve({ ok: true as const, value: undefined }))
  Object.defineProperty(window, 'appClient', { configurable: true, value: { control: { call }, tabs: { publishTerminalRestarted } } })
  const action = { id: 'resume-worker' as const, label: 'Resume worker', primary: true, command: { operation: 'sessions.reopen' as const, body: {} } }
  expect(await WorkflowPortsOf.press('w1', action, {})).toEqual({ kind: 'done' })
  expect(call).toHaveBeenCalledWith('sessions.reopen', { session: { kind: 'sessionId', sessionId: 'w1' } })
  expect(publishTerminalRestarted).toHaveBeenCalledWith('w1')
  call.mockImplementationOnce(() => Promise.resolve(({ ok: true as const, value: { ok: false as const, error: { code: 'invalid-spec', detail: 'cannot be reopened',
    data: { sourceCode: 'invalid-spec' } } } }) as never))
  publishTerminalRestarted.mockClear()
  expect(await WorkflowPortsOf.press('w1', action, {})).toMatchObject({ kind: 'refused', sentence: expect.stringContaining('cannot be reopened') as unknown })
  expect(publishTerminalRestarted).not.toHaveBeenCalled()
})

it('settles targets per kind through sessions.resolveConflicts, forwards confirm only when asked, and prefixes later refusals and throws (D16, V4)', async () => {
  const call = vi.fn((_operation: string, _body: unknown) => Promise.resolve({ ok: true as const, value: { ok: true as const, value: { sessionId: 'w1', settled: [], left: 0 } } }))
  Object.defineProperty(window, 'appClient', { configurable: true, value: { control: { call } } })
  const ports = WorkflowPortsOf.conflictsOf('w1', () => null)

  expect(await ports.resolveAll!([
    { path: 'src/a.ts', kind: 'text' },
    { path: 'src/p.ts', kind: 'property' },
    { path: 'src/b.ts', kind: 'text' },
  ], 'take-incoming', false)).toBeNull()
  expect(call.mock.calls).toEqual([
    ['sessions.resolveConflicts', { session: { kind: 'sessionId', sessionId: 'w1' }, paths: ['src/a.ts', 'src/b.ts'], kind: 'text', option: 'take-incoming' }],
    ['sessions.resolveConflicts', { session: { kind: 'sessionId', sessionId: 'w1' }, paths: ['src/p.ts'], kind: 'property', option: 'take-incoming' }],
  ])

  call.mockClear()
  call.mockResolvedValueOnce({ ok: true as const, value: { ok: true as const, value: { sessionId: 'w1', settled: [], left: 1 } } })
    .mockResolvedValueOnce({ ok: true as const, value: { ok: false as const, error: { code: 'conflict', detail: 'file locked', data: { sourceCode: 'locked' } } } } as never)
  expect(await ports.resolveAll!([
    { path: 'src/a.ts', kind: 'text' },
    { path: 'src/b.ts', kind: 'text' },
    { path: 'src/p.ts', kind: 'property' },
    { path: 'docs', kind: 'tree' },
  ], 'keep-mine', true)).toBe('2 settled before this. Settle failed: file locked')
  expect(call.mock.calls).toEqual([
    ['sessions.resolveConflicts', { session: { kind: 'sessionId', sessionId: 'w1' }, paths: ['src/a.ts', 'src/b.ts'], kind: 'text', option: 'keep-mine', confirm: true }],
    ['sessions.resolveConflicts', { session: { kind: 'sessionId', sessionId: 'w1' }, paths: ['src/p.ts'], kind: 'property', option: 'keep-mine', confirm: true }],
  ])

  call.mockClear()
  call.mockResolvedValueOnce({ ok: true as const, value: { ok: true as const, value: { sessionId: 'w1', settled: [], left: 1 } } })
    .mockRejectedValueOnce(new Error('IPC down'))
  expect(await ports.resolveAll!([
    { path: 'src/a.ts', kind: 'text' },
    { path: 'src/p.ts', kind: 'property' },
  ], 'take-incoming', false)).toBe('1 settled before this. Settle failed: IPC down')

  call.mockClear()
  call.mockRejectedValueOnce(new Error('IPC down'))
  expect(await ports.resolveAll!([
    { path: 'src/a.ts', kind: 'text' },
  ], 'take-incoming', false)).toBe('Settle failed: IPC down')
})

it('delegates one conflict through sessions.delegateConflict and formats refusals and errors', async () => {
  const call = vi.fn((_operation: string, _body: unknown) => Promise.resolve({ ok: true as const, value: { ok: true as const, value: { sessionId: 'w1', path: 'flows', delegatedTo: 'worker' } } }))
  Object.defineProperty(window, 'appClient', { configurable: true, value: { control: { call } } })
  const ports = WorkflowPortsOf.conflictsOf('w1', () => null)

  expect(await ports.delegateToAgent!('AppWorkerAgentUi/renderer/flows')).toBeNull()
  expect(call).toHaveBeenLastCalledWith('sessions.delegateConflict', {
    session: { kind: 'sessionId', sessionId: 'w1' }, path: 'AppWorkerAgentUi/renderer/flows',
  })

  expect(await ports.delegateToAgent!('src/both.txt', 'property')).toBeNull()
  expect(call).toHaveBeenLastCalledWith('sessions.delegateConflict', {
    session: { kind: 'sessionId', sessionId: 'w1' }, path: 'src/both.txt', kind: 'property',
  })

  call.mockRejectedValueOnce(new Error('IPC down'))
  expect(await ports.delegateToAgent!('flows')).toBe('Let agent decide failed: IPC down')
})
