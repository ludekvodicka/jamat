import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { AgentTaskResults } from '../../../lib-orchestrator/agentTasks/agentTaskResults'
import { AgentTasks, AgentTaskStore } from '../../../lib-orchestrator/agentTasks/agentTasks'
import { AgentTaskTools } from '../../../lib-orchestrator/agentTasks/agentTaskTools'
import { FakeDriver } from '../../../lib-orchestrator/agentTasks/fixtures/fakeDriver'
import { AgentTasksComposition } from './agentTasksComposition'

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20))

function composed(directory: string, sweep: () => Promise<number>, driver = new FakeDriver()): {
  composition: AgentTasksComposition; tasks: AgentTasks; driver: FakeDriver; lines: string[]; changed: string[] } {
  const results = new AgentTaskResults()
  const changed: string[] = []
  const tasks = new AgentTasks({ drivers: FakeDriver.registry(driver), results, store: new AgentTaskStore(directory, () => undefined),
    jamatMcp: FakeDriver.jamatMcp, onChanged: (taskId) => changed.push(taskId), report: () => undefined })
  const tools = new AgentTaskTools({ tasks, decisions: { conflictDecide: async () => ({ ok: false, detail: 'none' }) }, terminalLive: () => false })
  const lines: string[] = []
  const decisions = { conflictDecide: async () => ({ ok: false as const, detail: 'none' }), conflictOverride: async () => ({ ok: false as const, detail: 'none' }) }
  const composition = new AgentTasksComposition({ register: { sweep }, tasks, tools, results, decisions, log: (line) => lines.push(line) })
  return { composition, tasks, driver, lines, changed }
}

describe('AgentTasksComposition', () => {
  it('kills the registered survivors before the store loads, then reports both counts', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'agent-tasks-composition-'))
    const first = composed(directory, async () => 0)
    await first.tasks.start(FakeDriver.spec(), { taskId: 'left-running', env: {} })
    await flush()
    await first.tasks.flush()
    // A crash: the old process is gone, its driver survives until the next start sweeps it.
    let survivor = true
    const order: string[] = []
    const second = composed(directory, async () => {
      order.push('sweep')
      survivor = false
      return 1
    })
    const original = second.tasks.load.bind(second.tasks)
    const load = vi.spyOn(second.tasks, 'load').mockImplementation(async () => {
      order.push(`load with the survivor ${survivor ? 'alive' : 'gone'}`)
      return original()
    })
    await second.composition.start()
    expect(order).toEqual(['sweep', 'load with the survivor gone'])
    expect(load).toHaveBeenCalledOnce()
    expect(second.lines).toEqual(['Agent tasks: swept 1 driver processes, loaded 1 tasks'])
    expect(second.tasks.info('left-running')?.state).toBe('interrupted')
  })

  it('ends a running task interrupted at stop, writes its record before returning, and allows Continue after load', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'agent-tasks-composition-'))
    const { composition, tasks, driver } = composed(directory, async () => 0)
    await composition.start()
    await tasks.start(FakeDriver.spec(), { taskId: 't1', env: {} })
    await flush()
    driver.last().sink.nativeId('native-quit-1', '2.1.337')
    expect(tasks.info('t1')?.state).toBe('running')
    await composition.stop()
    expect(tasks.info('t1')?.outcome).toEqual({ kind: 'interrupted' })
    expect(driver.last().stopped).toBe(1)
    expect(JSON.parse(readFileSync(join(directory, 't1', AgentTaskStore.taskFileNameConst), 'utf8'))).toMatchObject({ state: 'interrupted' })

    const reloadedDriver = new FakeDriver()
    const reloaded = new AgentTasks({
      drivers: FakeDriver.registry(reloadedDriver),
      results: new AgentTaskResults(),
      store: new AgentTaskStore(directory, () => undefined),
      jamatMcp: FakeDriver.jamatMcp,
      sessions: {
        terminalOf: () => null,
        resume: async () => ({ ok: true }),
        environmentOf: async (_spec, taskId) => ({ ok: true, env: { JAMAT_V3_SESSION_ID: taskId } }),
      },
      onChanged: () => undefined,
      report: () => undefined,
    })
    await reloaded.load()
    expect(reloaded.info('t1')).toMatchObject({ state: 'interrupted', actions: ['open-in-terminal', 'continue'] })
    expect(await reloaded.command('t1', { kind: 'continue' }, 'window')).toEqual({ ok: true, value: { state: 'starting' } })
    await flush()
    expect(reloadedDriver.last().run.spec.conversation).toEqual({ mode: 'resume', nativeSessionId: 'native-quit-1' })
  })

  it('pushes once per state change and never per text event', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'agent-tasks-composition-'))
    const { tasks, driver, changed } = composed(directory, async () => 0)
    await tasks.start(FakeDriver.spec(), { taskId: 't1', env: {} })
    await flush()
    const started = changed.length
    for (const text of ['one', 'two', 'three']) driver.last().sink.event({ kind: 'text', text })
    driver.last().sink.event({ kind: 'thinking', text: 'hmm' })
    expect(changed).toHaveLength(started)
    driver.last().sink.turnEnded({ structured: undefined, text: 'done' })
    await flush()
    expect(changed).toHaveLength(started + 1)
    expect(tasks.info('t1')?.state).toBe('completed')
  })

  it('builds the layer on the built-in drivers with the jamat-mcp launch of the instance', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'agent-tasks-composition-'))
    const composition = AgentTasksComposition.create({ directory, instance: { configIdentity: 'identity-1', channel: 'development' },
      environment: { PATH: '' }, runTools: { jamatMcp: () => ({ ok: false, detail: 'no jamat-mcp here' }), node: () => ({ ok: true, command: process.execPath }) },
      conflicts: { resolveConflictAsRun: async () => ({ ok: false, code: 'not-found', detail: 'none' }), overrideConflict: async () => ({ ok: false, code: 'not-found', detail: 'none' }) },
      terminals: () => [],
      sessions: { resume: async () => ({ ok: false, detail: 'none' }), environmentOf: async () => ({ ok: false, detail: 'none' }) },
      changed: () => undefined, report: () => undefined, log: () => undefined })
    await composition.start()
    expect(await composition.tasks.start(FakeDriver.spec(), { taskId: 't1', env: {} }))
      .toMatchObject({ ok: false, code: 'cli-missing' })
    expect(composition.tasks.list()).toEqual([])
  })

  it('settles a merger decision through the session manager for the task and its parent, and names the sides to override (U19, U20)', async () => {
    const calls: unknown[] = []
    const decisions = AgentTasksComposition.decisionsOf({
      resolveConflictAsRun: async (runId, parentId, request) => {
        calls.push(['decide', runId, parentId, request])
        return runId === 'm1' ? { ok: true as const, value: { sessionId: parentId, path: request.path, state: 'settled' as const, left: 1, sides: [{ option: 'mine' as const, label: 'Keep mine' }] } }
          : { ok: false as const, code: 'invalid-spec' as const, detail: `Task ${runId} is not the live merger of session ${parentId}` }
      },
      overrideConflict: async (parentId, request) => { calls.push(['override', parentId, request]); return { ok: true as const, value: { path: request.path } } },
    })
    const spec = FakeDriver.spec({ link: { parentSessionId: 's1', terminal: {} } })
    expect(await decisions.conflictDecide({ taskId: 'm1', spec }, { path: 'src/a.ts', option: 'merged', reason: 'both sides kept' }))
      .toEqual({ ok: true, text: 'src/a.ts is settled; 1 path is left', overrideOptions: [{ option: 'mine', label: 'Keep mine' }] })
    expect(await decisions.conflictDecide({ taskId: 'other', spec }, { path: 'src/a.ts', option: 'merged', reason: 'x' }))
      .toEqual({ ok: false, detail: 'Task other is not the live merger of session s1' })
    expect(await decisions.conflictDecide({ taskId: 'bg', spec: FakeDriver.spec({ link: { parentSessionId: null, terminal: {} } }) },
      { path: 'src/a.ts', option: 'merged', reason: 'x' })).toEqual({ ok: false, detail: 'The agent task has no parent session' })
    expect(await decisions.conflictOverride({ taskId: 'm1', parentSessionId: 's1' },
      { decisionId: 'd1', subject: 'src/a.ts', choice: 'merged', reason: 'x', overrideOptions: [], overrides: [] }, 'mine')).toEqual({ ok: true })
    expect(calls).toEqual([['decide', 'm1', 's1', { path: 'src/a.ts', option: 'merged' }], ['decide', 'other', 's1', { path: 'src/a.ts', option: 'merged' }],
      ['override', 's1', { runId: 'm1', path: 'src/a.ts', side: 'mine' }]])
  })
})
