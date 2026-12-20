import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { AgentTaskResults } from './agentTaskResults'
import { AgentTasks } from './agentTasks'
import { AgentTaskTools, type AgentTaskDecisionPort } from './agentTaskTools'
import { FakeDriver } from './fixtures/fakeDriver'
import { JamatTools, type JamatConflictDecideInput } from './jamatTools'
import { AgentTaskStore, type AgentTaskRecord } from './records/agentTaskStore'
import type { AgentTaskSpec } from './agentTasksApi.types'

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

interface Setup {
  tasks: AgentTasks
  tools: AgentTaskTools
  driver: FakeDriver
  store: AgentTaskStore
  decided: JamatConflictDecideInput[]
  live: Set<string>
}

function setup(driver = new FakeDriver(), directory = mkdtempSync(join(tmpdir(), 'agent-task-tools-'))): Setup {
  const results = new AgentTaskResults()
  results.register('git-merge-resolution', z.object({ summary: z.string() }))
  const store = new AgentTaskStore(directory, () => undefined)
  const tasks = new AgentTasks({ drivers: FakeDriver.registry(driver), results, store, jamatMcp: FakeDriver.jamatMcp,
    onChanged: () => undefined, report: () => undefined })
  const decided: JamatConflictDecideInput[] = []
  const decisions: Pick<AgentTaskDecisionPort, 'conflictDecide'> = {
    conflictDecide: async (_task, input) => {
      decided.push(input)
      return { ok: true, text: 'Settled; 2 paths are left', overrideOptions: [{ option: 'mine', label: 'Keep mine' }] }
    },
  }
  const live = new Set<string>()
  const tools = new AgentTaskTools({ tasks, decisions, terminalLive: (taskId) => live.has(taskId) })
  return { tasks, tools, driver, store, decided, live }
}

async function started(tasks: AgentTasks, spec: AgentTaskSpec, taskId = 't1'): Promise<string> {
  const answer = await tasks.start(spec, { taskId, env: {} })
  if (!answer.ok) throw new Error(answer.detail)
  await flush()
  return tasks.toolHolder(taskId)!.token
}

const decide = { path: 'src/a.ts', kind: 'text', option: 'merged', reason: 'Both sides add an import; kept both.' }

describe('AgentTaskTools', () => {
  it('refuses a wrong token and an unknown task without detail', async () => {
    const { tasks, tools } = setup()
    const token = await started(tasks, FakeDriver.spec())
    expect(token).toMatch(/^[0-9a-f]{64}$/)
    expect(await tools.call({ taskId: 't1', token: 'f'.repeat(64), tool: 'operator_ask', input: { question: 'Why?' } })).toEqual({ ok: false, text: 'Refused' })
    expect(await tools.call({ taskId: 'nope', token, tool: 'operator_ask', input: { question: 'Why?' } })).toEqual({ ok: false, text: 'Refused' })
    expect(tasks.info('t1')?.pending).toEqual([])
  })

  it('refuses a tool outside the allow-list, and operator_ask on a task without questions', async () => {
    const { tasks, tools, decided } = setup()
    const token = await started(tasks, FakeDriver.spec({ questions: false }))
    expect(await tools.call({ taskId: 't1', token, tool: 'conflict_decide', input: decide }))
      .toEqual({ ok: false, text: 'The tool conflict_decide is not available to this task' })
    expect(await tools.call({ taskId: 't1', token, tool: 'operator_ask', input: { question: 'Keep mine?' } }))
      .toEqual({ ok: false, text: 'The tool operator_ask is not available to this task' })
    expect(decided).toEqual([])
    expect(tasks.info('t1')?.pending).toEqual([])
  })

  it('records one pending question and tells the model to end its turn', async () => {
    const { tasks, tools } = setup()
    const token = await started(tasks, FakeDriver.spec())
    expect(await tools.call({ taskId: 't1', token, tool: 'operator_ask', input: { question: 'Keep mine?' } }))
      .toEqual({ ok: true, text: AgentTaskTools.askedTextConst })
    expect(tasks.info('t1')?.pending).toMatchObject([{ kind: 'question', text: 'Keep mine?' }])
  })

  it('answers an input the tool schema refuses as an error to the model', async () => {
    const { tasks, tools } = setup()
    const token = await started(tasks, FakeDriver.spec())
    const answer = await tools.call({ taskId: 't1', token, tool: 'operator_ask', input: { question: '' } })
    expect(answer.ok).toBe(false)
    expect(answer.text).toContain('operator_ask')
  })

  it('refuses result_submit with a wrong nonce, accepts the current one and completes with it', async () => {
    const { tasks, tools, driver } = setup(new FakeDriver('claude', { result: 'tool' }))
    const token = await started(tasks, FakeDriver.spec({ result: { kind: 'git-merge-resolution' } }))
    const nonce = driver.last().turns[0]!.nonce
    const stale = await tools.call({ taskId: 't1', token, tool: 'result_submit', input: { summary: 'ok', turnNonce: 'old' } })
    expect(stale).toEqual({ ok: false, text: 'The result was not accepted: the result carries the turnNonce of an earlier turn' })
    expect(await tools.call({ taskId: 't1', token, tool: 'result_submit', input: { summary: 'ok', turnNonce: nonce } }))
      .toEqual({ ok: true, text: AgentTaskTools.submittedTextConst })
    driver.last().sink.turnEnded({ structured: undefined, text: 'submitted' })
    await flush()
    expect(tasks.info('t1')?.outcome).toEqual({ kind: 'completed', result: { summary: 'ok' } })
  })

  it('offers no result_submit to a driver whose result comes natively', async () => {
    const { tasks, tools, driver } = setup()
    const token = await started(tasks, FakeDriver.spec({ result: { kind: 'git-merge-resolution' } }))
    const answer = await tools.call({ taskId: 't1', token, tool: 'result_submit', input: { summary: 'ok', turnNonce: driver.last().turns[0]!.nonce } })
    expect(answer).toEqual({ ok: false, text: 'The tool result_submit is not available to this task' })
  })

  it('calls the decision port once for a valid conflict_decide and records the decision', async () => {
    const { tasks, tools, decided } = setup()
    const token = await started(tasks, FakeDriver.spec({ tools: ['conflict_decide'] }))
    expect(await tools.call({ taskId: 't1', token, tool: 'conflict_decide', input: decide })).toEqual({ ok: true, text: 'Settled; 2 paths are left' })
    expect(decided).toEqual([decide])
    expect(tasks.info('t1')?.decisions).toMatchObject([{ subject: 'src/a.ts', choice: 'merged', reason: decide.reason,
      overrideOptions: [{ option: 'mine', label: 'Keep mine' }], overrides: [] }])
    expect((await tasks.read('t1', 0))?.events.filter((event) => event.kind === 'decision')).toHaveLength(1)
    expect(tasks.info('t1')?.actions).toContain('override')

    // The person's override keeps the decision, adds who chose which side, and shows as a decision event again (U20).
    const decisionId = tasks.info('t1')!.decisions[0].decisionId
    expect(await tasks.recordOverride('t1', decisionId, 'mine', 'window')).toMatchObject({ ok: true })
    expect(tasks.info('t1')?.decisions[0]).toMatchObject({ choice: 'merged', overrides: [{ option: 'mine', by: 'window' }] })
    expect((await tasks.read('t1', 0))?.events.filter((event) => event.kind === 'decision')).toHaveLength(2)
    expect(await tasks.recordOverride('t1', 'other', 'mine', 'window')).toMatchObject({ ok: false, code: 'not-found' })
  })

  it('refuses a reason over 1,000 characters before the port', async () => {
    const { tasks, tools, decided } = setup()
    const token = await started(tasks, FakeDriver.spec({ tools: ['conflict_decide'] }))
    const answer = await tools.call({ taskId: 't1', token, tool: 'conflict_decide', input: { ...decide, reason: 'x'.repeat(1_001) } })
    expect(answer.ok).toBe(false)
    expect(decided).toEqual([])
  })

  it('refuses an ended task, and a handed-off one once its terminal is gone', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'agent-task-tools-'))
    const first = setup(new FakeDriver(), directory)
    const token = await started(first.tasks, FakeDriver.spec({ tools: ['conflict_decide'] }))
    first.driver.last().sink.turnEnded({ structured: undefined, text: 'done' })
    await flush()
    expect(first.tasks.info('t1')?.state).toBe('completed')
    expect(await first.tools.call({ taskId: 't1', token, tool: 'conflict_decide', input: decide })).toEqual({ ok: false, text: 'Refused' })
    await first.tasks.flush()
    const record = { ...(await first.store.load()).records[0]!, state: 'handed-off', outcome: { kind: 'handed-off', sessionId: 't1' } } satisfies AgentTaskRecord
    await first.store.write(record)
    const second = setup(new FakeDriver(), directory)
    await second.tasks.load()
    expect(await second.tools.call({ taskId: 't1', token, tool: 'conflict_decide', input: decide })).toEqual({ ok: false, text: 'Refused' })
    second.live.add('t1')
    expect(await second.tools.call({ taskId: 't1', token, tool: 'conflict_decide', input: decide })).toEqual({ ok: true, text: 'Settled; 2 paths are left' })
    expect(second.decided).toEqual([decide])
  })

  it('refuses conflict_decide while a task is cancelling or handing-off (WS-AGT-06, T-71)', async () => {
    let releaseStop: (() => void) | null = null
    const pausingDriver = new FakeDriver()
    const origStart = pausingDriver.start.bind(pausingDriver)
    pausingDriver.start = async (run, sink) => {
      const handle = await origStart(run, sink)
      return {
        ...handle,
        stop: async (grace) => {
          await new Promise<void>((resolve) => { releaseStop = resolve })
          return handle.stop(grace)
        },
      }
    }
    const { tasks, tools, decided } = setup(pausingDriver)
    const token = await started(tasks, FakeDriver.spec({ tools: ['conflict_decide'] }))
    const cancelling = tasks.command('t1', { kind: 'cancel' }, 'window')
    expect(tasks.info('t1')?.state).toBe('cancelling')
    expect(await tools.call({ taskId: 't1', token, tool: 'conflict_decide', input: decide })).toEqual({ ok: false, text: 'Refused' })
    expect(decided).toEqual([])
    releaseStop!()
    await cancelling
    expect(tasks.info('t1')?.state).toBe('cancelled')
  })

  it('starts the driver with the jamat-mcp launch of exactly the allowed tools, and fails the task when it cannot be resolved', async () => {
    const { tasks, driver } = setup(new FakeDriver('claude', { result: 'tool' }))
    await started(tasks, FakeDriver.spec({ tools: ['conflict_decide'], result: { kind: 'git-merge-resolution' } }))
    expect(driver.last().run.mcp?.args).toEqual(['--task', 't1', '--tools', 'operator_ask,conflict_decide,result_submit'])
    await started(tasks, FakeDriver.spec({ questions: false }), 't2')
    expect(driver.last().run.mcp).toBeNull()
    const failing = new AgentTasks({ drivers: FakeDriver.registry(driver), results: new AgentTaskResults(),
      store: new AgentTaskStore(mkdtempSync(join(tmpdir(), 'agent-task-tools-')), () => undefined),
      jamatMcp: () => ({ ok: false, detail: 'The packaged jamat-mcp is missing' }), onChanged: () => undefined, report: () => undefined })
    const runs = driver.runs.length
    expect(await failing.start(FakeDriver.spec(), { taskId: 't3', env: {} })).toMatchObject({ ok: true })
    await flush()
    expect(failing.info('t3')?.outcome).toEqual({ kind: 'failed', error: 'mcp-unavailable', detail: 'The packaged jamat-mcp is missing' })
    expect(driver.runs).toHaveLength(runs)
  })
})

describe('JamatTools.launchOf', () => {
  it('carries the token in the environment, never in argv, and keeps the state directory override', () => {
    const launch = JamatTools.launchOf({ taskId: 't1', token: 'secret', tools: ['operator_ask', 'conflict_decide'] }, {
      tool: { command: 'node.exe', prefixArgs: ['mcp/start.cjs'], env: {} },
      instance: { configIdentity: 'cfg', channel: 'production' },
      environment: { JAMAT_V3_LOCAL_STATE_DIR: 'Q:/state', ANTHROPIC_API_KEY: 'sk' },
    })
    expect(launch).toEqual({
      command: 'node.exe',
      args: ['mcp/start.cjs', '--config-identity', 'cfg', '--channel', 'production', '--task', 't1', '--tools', 'operator_ask,conflict_decide'],
      env: { JAMAT_V3_LOCAL_STATE_DIR: 'Q:/state', JAMAT_V3_TASK_TOKEN: 'secret' },
    })
    expect(JamatTools.launchOf({ taskId: 't1', token: 'secret', tools: ['operator_ask'] }, {
      tool: { command: 'node', prefixArgs: [], env: {} }, instance: { configIdentity: 'cfg', channel: 'development' }, environment: {},
    }).env).toEqual({ JAMAT_V3_TASK_TOKEN: 'secret' })
  })
})
