import { describe, expect, it, vi } from 'vitest'
import type { AgentTaskBackgroundSpec, AgentTaskInfo, AgentTaskOutcome } from '../../../agentTasks/agentTasksApi.types'
import { AgentTaskTriageRunner, type TriageTaskPort } from './agentTaskTriageRunner'
import type { TriageRunRequest } from './triageRunner'

function requestOf(overrides: Partial<TriageRunRequest> = {}): TriageRunRequest {
  return {
    profile: 'claude',
    model: null,
    instructions: 'Return JSON matching the schema.',
    prompt: 'Tickets data',
    signal: new AbortController().signal,
    caller: 'jamat-tickets-triage',
    ...overrides,
  }
}

function infoWith(outcome: AgentTaskOutcome | null): AgentTaskInfo {
  return {
    taskId: 'task-1', kind: 'ticket-triage', title: 'Ticket triage', parentSessionId: null,
    agentId: 'claude', accountId: 'main', model: null, effort: null, cwd: 'Q:/empty',
    state: outcome === null ? 'failed' : outcome.kind, nativeSessionId: null, cliVersion: null,
    createdAt: 1, updatedAt: 2, endedAt: 2, pending: [], decisions: [], outcome, actions: [],
  }
}

describe('lib-orchestrator/snapins/tickets/triage/agentTaskTriageRunner', () => {
  it('builds the read-only untrusted spec and returns ok with the value and JSON raw text on completed', async () => {
    const starts: { spec: AgentTaskBackgroundSpec; caller: string }[] = []
    const removed: string[] = []
    const resultValue = { groups: [{ id: 'g1', title: 'Auth', tickets: ['1'], level: 'implement' }], notReady: [] }
    const port: TriageTaskPort = {
      start: async (spec, caller) => { starts.push({ spec, caller }); return { ok: true, taskId: 'task-1' } },
      whenEnded: async () => infoWith({ kind: 'completed', result: resultValue }),
      cancel: vi.fn(async () => undefined),
    }
    const runner = new AgentTaskTriageRunner(port, async () => 'Q:/empty/run-1', async (dir) => { removed.push(dir) })

    const answer = await runner.run(requestOf())
    expect(answer).toEqual({ kind: 'ok', value: resultValue, raw: JSON.stringify(resultValue) })
    expect(starts).toEqual([{
      caller: 'jamat-tickets-triage',
      spec: {
        kind: 'ticket-triage',
        title: 'Ticket triage',
        conversation: { mode: 'new' },
        agent: { agentId: 'claude' },
        cwd: 'Q:/empty/run-1',
        readableDirs: [],
        systemAppend: 'Return JSON matching the schema.',
        prompt: 'Tickets data',
        questions: false,
        tools: [],
        input: 'untrusted',
        policy: { shell: 'deny', writes: 'none', approvals: 'ask' },
        result: { kind: 'ticket-triage' },
      },
    }])
    expect(starts[0]!.spec.agent).not.toHaveProperty('model')
    expect(removed).toEqual(['Q:/empty/run-1'])

    await runner.run(requestOf({ profile: 'codex', model: 'gpt-5.4' }))
    expect(starts[1]!.spec.agent).toEqual({ agentId: 'codex', model: 'gpt-5.4' })
  })

  it('maps every agent task outcome kind and throws on an unknown kind', async () => {
    const runWith = async (info: AgentTaskInfo | null) => {
      const port: TriageTaskPort = {
        start: async () => ({ ok: true, taskId: 'task-1' }),
        whenEnded: async () => info,
        cancel: async () => undefined,
      }
      return new AgentTaskTriageRunner(port, async () => 'Q:/empty').run(requestOf())
    }

    expect(await runWith(infoWith({ kind: 'result-invalid', detail: 'bad json', raw: '{broken' })))
      .toEqual({ kind: 'failed', reason: 'bad json', raw: '{broken' })
    expect(await runWith(infoWith({ kind: 'failed', error: 'usage-limit', detail: 'quota exhausted' })))
      .toEqual({ kind: 'failed', reason: 'usage-limit: quota exhausted', raw: '' })
    expect(await runWith(infoWith({ kind: 'handed-off', sessionId: 'sess-7' })))
      .toEqual({ kind: 'failed', reason: 'the task was opened in terminal session sess-7', raw: '' })
    expect(await runWith(infoWith({ kind: 'interrupted' })))
      .toEqual({ kind: 'failed', reason: 'the task was interrupted by a client restart', raw: '' })
    expect(await runWith(infoWith({ kind: 'cancelled', by: 'consumer' })))
      .toEqual({ kind: 'cancelled' })
    expect(await runWith(null))
      .toEqual({ kind: 'failed', reason: 'the task left no record', raw: '' })
    expect(await runWith(infoWith(null)))
      .toEqual({ kind: 'failed', reason: 'the task left no record', raw: '' })
    await expect(runWith(infoWith({ kind: 'mystery' } as unknown as AgentTaskOutcome)))
      .rejects.toThrow('Unknown agent task outcome')
  })

  it('cancels once when the signal aborts and handles a refused start without calling whenEnded or cancel', async () => {
    const controller = new AbortController()
    let resolveEnded: (info: AgentTaskInfo | null) => void = () => undefined
    const cancel = vi.fn(async () => { resolveEnded(infoWith({ kind: 'cancelled', by: 'consumer' })) })
    const port: TriageTaskPort = {
      start: async () => ({ ok: true, taskId: 'task-42' }),
      whenEnded: () => new Promise((resolve) => { resolveEnded = resolve }),
      cancel,
    }
    const runner = new AgentTaskTriageRunner(port, async () => 'Q:/empty')
    const pending = runner.run(requestOf({ signal: controller.signal }))
    await new Promise((resolve) => setImmediate(resolve))
    controller.abort()
    controller.abort()
    expect(await pending).toEqual({ kind: 'cancelled' })
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(cancel).toHaveBeenCalledWith('task-42')

    const whenEnded = vi.fn(async () => null)
    const cancelRefused = vi.fn(async () => undefined)
    const refusedRunner = new AgentTaskTriageRunner({
      start: async () => ({ ok: false, detail: 'No claude driver runs agent tasks' }),
      whenEnded,
      cancel: cancelRefused,
    }, async () => 'Q:/empty')
    expect(await refusedRunner.run(requestOf()))
      .toEqual({ kind: 'failed', reason: 'No claude driver runs agent tasks', raw: '' })
    expect(whenEnded).not.toHaveBeenCalled()
    expect(cancelRefused).not.toHaveBeenCalled()
  })
})
