import { describe, expect, it } from 'vitest'
import { AgentTaskPty, type AgentTaskPtySpec } from './agentTaskPty'
import { FakeDriver } from './fixtures/fakeDriver'

const directory = { mode: 'adHoc' as const, path: 'Q:/Work/App' }

/** A snap-in worker as `PassLauncher.taskOf` writes it: a terminal asks nothing more of it. */
function worker(overrides: Partial<AgentTaskPtySpec> = {}): AgentTaskPtySpec {
  return {
    kind: 'snapin-worker', title: 'Todo', agent: { agentId: 'codex' }, conversation: { mode: 'new' }, cwd: 'Q:/Work/App',
    readableDirs: [], prompt: 'Work "Q:/state/passes/a1"', questions: false, tools: [], policy: AgentTaskPty.policyConst,
    result: null, input: 'trusted', link: { parentSessionId: null, terminal: {} }, ...overrides,
  }
}

describe('AgentTaskPty', () => {
  it('builds the create of a plain worker: a new conversation of its agent with the prompt first, on the default account', () => {
    expect(AgentTaskPty.createSpecOf(worker(), directory)).toEqual({ ok: true, value: {
      kind: 'agent', directory, title: 'Todo', agent: { agentId: 'codex', mode: 'new', initialPrompt: 'Work "Q:/state/passes/a1"' } } })
  })

  it('carries the account, model, effort, conversation and parent a spec names', () => {
    const fork = AgentTaskPty.createSpecOf(FakeDriver.spec({ questions: false, policy: AgentTaskPty.policyConst, agent: { agentId: 'claude', accountId: 'work', model: 'opus', effort: 'high' },
      conversation: { mode: 'fork', nativeSessionId: 'n1' }, link: { parentSessionId: 'p1', terminal: { parent: { sessionId: 'p1', kind: 'worker' } } } }), directory)
    expect(fork).toEqual({ ok: true, value: { kind: 'agent', directory, title: 'Resolve merge feature', parent: { sessionId: 'p1', kind: 'worker' },
      agent: { agentId: 'claude', accountId: 'work', mode: 'fork', forkParentId: 'n1', initialPrompt: 'Resolve it', model: 'opus', effort: 'high' } } })
    expect(AgentTaskPty.createSpecOf(worker({ conversation: { mode: 'resume', nativeSessionId: 'n2' } }), directory))
      .toMatchObject({ ok: true, value: { agent: { agentId: 'codex', mode: 'resume', nativeSessionId: 'n2' } } })
  })

  it.each([
    [{ result: { kind: 'probe' } }, ['result']],
    [{ input: 'untrusted' as const }, ['input']],
    [{ tools: ['conflict_decide' as const] }, ['tools']],
    [{ questions: true }, ['questions']],
    [{ policy: { shell: 'deny' as const, writes: 'none' as const, approvals: 'ask' as const } }, ['policy']],
    [{ policy: { shell: 'ask' as const, writes: { paths: ['Q:/Work/App/a.ts'] }, approvals: 'ask' as const } }, ['policy']],
    [{ readableDirs: ['Q:/state'], systemAppend: 'Be brief' }, ['readableDirs', 'systemAppend']],
    [{ link: { parentSessionId: 'p1', terminal: { scriptOf: { sessionId: 'p1', phase: 'after' as const, scriptId: 'merge-resolve' as const, name: 'resolver' }, permission: 'merger' as const } } },
      ['link.terminal.scriptOf', 'link.terminal.permission']],
  ])('refuses a spec a terminal cannot honor, naming each field: %j', (overrides, fields) => {
    expect(AgentTaskPty.createSpecOf(worker(overrides as Partial<AgentTaskPtySpec>), directory))
      .toEqual({ ok: false, fields, detail: `A terminal session cannot honor ${fields.join(', ')} of the spec` })
  })
})
