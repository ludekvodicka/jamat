import { expect, test } from 'vitest'
import { SessionAutomationGroups as Groups, runCli } from '../../skills/codex/session-automation-groups/scripts/session-automation-groups.mjs'

const sessionId = '10000000-0000-4000-8000-000000000001'
const configIdentity = '20000000-0000-4000-8000-000000000001'
const request = { sessionId, configIdentity, channel: 'development', state: 'working', activeColor: 'magenta' }
const selfEnv = { JAMAT_V3_SESSION_ID: sessionId, JAMAT_V3_SESSION_CONTROLLER: configIdentity, JAMAT_V3_SESSION_CHANNEL: 'development' }

function world() {
  const session = { sessionId, group: 'automation', color: 'magenta', note: 'Ticket: #4\nWorktree: tree' }
  const calls = []
  const client = args => {
    calls.push(args)
    if (args[0] === 'status') return { ok: true, value: { identity: { configIdentity, runtimeChannel: 'development' } } }
    if (args[1] === 'list') return { ok: true, value: { sessions: [structuredClone(session)] } }
    if (args[1] === 'automation' && args[4] === '--state') session.automationState = args[5]
    else if (args[1] === 'note' && args[4] === '--note') session.note = args[5]
    else return { ok: false, error: { detail: `unexpected write ${args.join(' ')}` } }
    return { ok: true, value: {} }
  }
  return { session, calls, client }
}
const writes = calls => calls.filter(args => args[0] !== 'status' && args[1] !== 'list').map(args => args[1])

test('worker transitions write only the state and preserve the note, group and color', () => {
  const w = world()
  for (const state of ['working', 'waiting', 'working', 'waiting', 'completed', 'working', 'blocked']) {
    expect(Groups.apply(w.client, { ...request, state }).ok).toBe(true)
    expect(w.session.automationState).toBe(state)
  }
  expect([w.session.group, w.session.color]).toStrictEqual(['automation', 'magenta'])
  expect(w.session.note).toBe('Ticket: #4\nWorktree: tree')
  expect(writes(w.calls).every(verb => verb === 'automation')).toBeTruthy()
})

test('waiting on a working session changes only automationState; repeating it changes nothing', () => {
  const w = world()
  w.session.automationState = 'working'
  const result = Groups.apply(w.client, { ...request, state: 'waiting' })
  expect(result.ok, JSON.stringify(result)).toBe(true)
  expect(result.value).toStrictEqual({ sessionId, state: 'waiting', automationState: 'waiting', changed: ['automationState'] })
  expect(writes(w.calls)).toStrictEqual(['automation'])
  expect(w.calls.find(args => args[1] === 'automation').slice(0, 6)).toStrictEqual(['sessions', 'automation', '--session-id', sessionId, '--state', 'waiting'])
  expect(Groups.apply(w.client, { ...request, state: 'waiting' }).value.changed).toStrictEqual([])
  expect(writes(w.calls)).toStrictEqual(['automation'])
})

test('reconciliation changes no correct field, explicit note can replace or clear it', () => {
  const w = world()
  Groups.apply(w.client, request)
  expect(Groups.apply(w.client, request).value.changed).toStrictEqual([])
  expect(Groups.apply(w.client, { ...request, note: '' }).value.changed).toStrictEqual(['note'])
  expect(w.session.note).toBe('')
  w.session.note = null
  expect(Groups.apply(w.client, { ...request, note: '' }).value.changed).toStrictEqual([])
})

test('a note file with a final newline is written and read back trimmed, as the store keeps it', () => {
  const w = world()
  const client = args => args[1] === 'note' ? w.client([...args.slice(0, 5), args[5].trim()]) : w.client(args)
  const result = Groups.apply(client, { ...request, note: 'Waiting: approve the plan\r\n' })
  expect(result.ok, JSON.stringify(result)).toBe(true)
  expect(w.session.note).toBe('Waiting: approve the plan')
  expect(result.value.changed).toStrictEqual(['automationState', 'note'])
  expect(Groups.apply(client, { ...request, note: 'Waiting: approve the plan\n' }).value.changed).toStrictEqual([])
})

test('partial failure is named and a retry repairs only the outstanding field', () => {
  const w = world()
  const blocked = { ...request, state: 'blocked', note: 'Blocked: no access' }
  const result = Groups.apply(args => args[1] === 'note'
    ? { ok: false, error: { detail: 'unavailable' } } : w.client(args), blocked)
  expect(result.ok).toBe(false)
  expect(result.error.changed).toStrictEqual(['automationState'])
  expect(result.error.failedField).toBe('note')
  expect(result.error.observed.value.automationState).toBe('blocked')
  expect(Groups.apply(w.client, blocked).value.changed).toStrictEqual(['note'])
})

test('a failed sessions automation fails before the note is replaced', () => {
  const w = world()
  const result = Groups.apply(args => args[1] === 'automation'
    ? { ok: false, error: { detail: 'sessions.automation is unavailable' } } : w.client(args), { ...request, note: 'new' })
  expect(result.ok).toBe(false)
  expect(result.error.failedField).toBe('automationState')
  expect(result.error.changed).toStrictEqual([])
  expect(w.session.note).toBe('Ticket: #4\nWorktree: tree')
  expect(writes(w.calls)).toStrictEqual([])
})

test('wrong controller, unknown session and invalid identity cannot mutate a session', () => {
  for (const change of [{ configIdentity: sessionId }, { sessionId: configIdentity }, { sessionId: undefined }]) {
    const w = world()
    expect(Groups.apply(w.client, { ...request, ...change }).ok).toBe(false)
    expect(w.session.automationState).toBe(undefined)
  }
})

test('a claimed write must pass read-back; idle and ended are not semantic outcomes', () => {
  const w = world()
  expect(Groups.apply(args => args[1] === 'automation'
    ? { ok: true, value: {} } : w.client(args), request).ok).toBe(false)
  for (const state of ['idle', 'ended', 'landed', 'unknown'])
    expect(() => Groups.presentation(state)).toThrow(/Unknown automation state/)
})

test('an unknown state is refused before any CLI call', () => {
  const launch = () => { throw new Error('must not launch') }
  for (const state of ['idle', 'automation', 'done']) {
    const result = runCli(['apply', '--self', '--state', state], selfEnv, launch)
    expect(result.ok).toBe(false)
    expect(result.error.detail).toMatch(/Unknown automation state/)
  }
  const w = world()
  expect(() => Groups.apply(w.client, { ...request, state: 'idle' })).toThrow(/Unknown automation state/)
  expect(w.calls).toStrictEqual([])
})

test('describe answers the state and the active color', () => {
  const launch = () => { throw new Error('must not launch') }
  expect(runCli(['describe', '--state', 'working'], {}, launch)).toStrictEqual({ ok: true, value: { state: 'working', color: 'blue' } })
  expect(runCli(['describe', '--state', 'blocked', '--active-color', 'magenta'], {}, launch)).toStrictEqual({ ok: true, value: { state: 'blocked', color: 'magenta' } })
  expect(runCli(['describe', '--state', 'working', '--active-color', 'purple'], {}, launch).ok).toBe(false)
})

test('describe is offline and CLI refuses unsafe or contradictory selectors before launching', () => {
  const launch = () => { throw new Error('must not launch') }
  for (const args of [
    ['apply', '--self', '--state', 'completed'],
    ['apply', '--self', '--session-id', sessionId, '--state', 'working'],
    ['describe', '--state', 'working', '--state', 'waiting'],
    ['describe', '--state', 'completed', '--note', 'x'],
  ]) expect(runCli(args, {}, launch).ok).toBe(false)
  expect(runCli(['apply', '--self', '--state', 'working', '--channel', 'production'], selfEnv, launch).ok).toBe(false)
})

test('apply --self writes the state and the note through the CLI wrapper and leaves group and color', () => {
  const w = world()
  const launched = []
  const launch = (_node, [wrapper, ...args]) => {
    launched.push(wrapper)
    expect(args.slice(-4)).toStrictEqual(['--config-identity', configIdentity, '--channel', 'development'])
    const envelope = w.client(args.slice(0, -4))
    return { status: envelope.ok ? 0 : 2, stdout: JSON.stringify(envelope) }
  }
  const result = runCli(['apply', '--self', '--state', 'waiting', '--note', 'Waiting: review', '--jamat-cli', 'stub.mjs'],
    selfEnv, launch)
  expect(result.ok, JSON.stringify(result)).toBe(true)
  expect(result.value.changed).toStrictEqual(['automationState', 'note'])
  expect(launched.every(wrapper => wrapper === 'stub.mjs')).toBeTruthy()
  expect([w.session.automationState, w.session.group, w.session.color, w.session.note]).toStrictEqual(['waiting', 'automation', 'magenta', 'Waiting: review'])
})
