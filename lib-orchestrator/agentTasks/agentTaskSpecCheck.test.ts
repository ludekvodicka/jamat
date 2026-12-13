import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { AgentTaskSpecCheck } from './agentTaskSpecCheck'
import { FakeDriver } from './fixtures/fakeDriver'

const all = FakeDriver.allCapabilitiesConst
const root = resolve('work')

describe('AgentTaskSpecCheck', () => {
  it('accepts a spec its driver enforces', () => {
    expect(AgentTaskSpecCheck.problemOf(FakeDriver.spec(), all)).toBeNull()
  })

  it('refuses a write path set the driver cannot limit', () => {
    const spec = FakeDriver.spec({ policy: { shell: 'deny', writes: { paths: [`${root}/a.ts`] }, approvals: 'ask' } })
    expect(AgentTaskSpecCheck.problemOf(spec, { ...all, enforces: { ...all.enforces, writePaths: false } }))
      .toEqual({ error: 'policy-unenforceable', detail: 'The claude driver cannot limit file writes to a path set' })
  })

  it('refuses untrusted input unless shell deny, writes none, approvals ask and no conflict_decide', () => {
    expect(AgentTaskSpecCheck.problemOf(FakeDriver.spec({ input: 'untrusted', policy: { shell: 'ask', writes: 'none', approvals: 'ask' } }), all))
      .toEqual({ error: 'invalid-spec', detail: 'Untrusted input needs shell deny, not ask' })
    expect(AgentTaskSpecCheck.problemOf(FakeDriver.spec({ input: 'untrusted', policy: { shell: 'deny', writes: 'any', approvals: 'ask' } }), all)?.detail)
      .toBe('Untrusted input needs writes none')
    expect(AgentTaskSpecCheck.problemOf(FakeDriver.spec({ input: 'untrusted', policy: { shell: 'deny', writes: 'none', approvals: 'allow-all' } }), all))
      .toEqual({ error: 'invalid-spec', detail: 'Untrusted input needs approvals ask, not allow-all' })
    expect(AgentTaskSpecCheck.problemOf(FakeDriver.spec({ input: 'untrusted', tools: ['conflict_decide'], policy: { shell: 'deny', writes: 'none', approvals: 'ask' } }), all)?.detail)
      .toContain('conflict_decide')
    expect(AgentTaskSpecCheck.problemOf(FakeDriver.spec({ input: 'untrusted', policy: { shell: 'deny', writes: 'none', approvals: 'ask' } }), all)).toBeNull()
  })

  it('refuses an unknown effort, an unsupported fork and an empty prompt', () => {
    expect(AgentTaskSpecCheck.problemOf(FakeDriver.spec({ agent: { agentId: 'claude', accountId: 'main', effort: 'ultra' } }), all)?.error).toBe('invalid-spec')
    expect(AgentTaskSpecCheck.problemOf(FakeDriver.spec({ conversation: { mode: 'fork', nativeSessionId: 'abc' } }), { ...all, fork: false })?.detail)
      .toBe('The claude driver cannot fork a conversation')
    expect(AgentTaskSpecCheck.problemOf(FakeDriver.spec({ prompt: '  ' }), all)?.detail).toBe('The prompt is empty')
  })

  it('refuses shell rules the driver cannot enforce', () => {
    const none = { ...all, enforces: { shellDeny: false, shellAsk: false, writesNone: false, writePaths: false } }
    expect(AgentTaskSpecCheck.problemOf(FakeDriver.spec({ policy: { shell: 'ask', writes: 'any', approvals: 'ask' } }), none)?.error).toBe('policy-unenforceable')
    expect(AgentTaskSpecCheck.problemOf(FakeDriver.spec({ policy: { shell: 'deny', writes: 'any', approvals: 'ask' } }), none)?.error).toBe('policy-unenforceable')
    expect(AgentTaskSpecCheck.problemOf(FakeDriver.spec({ policy: { shell: 'allow', writes: 'none', approvals: 'ask' } }), none)?.error).toBe('policy-unenforceable')
    expect(AgentTaskSpecCheck.problemOf(FakeDriver.spec({ policy: { shell: 'allow', writes: 'any', approvals: 'allow-all' } }), none)).toBeNull()
  })
})
