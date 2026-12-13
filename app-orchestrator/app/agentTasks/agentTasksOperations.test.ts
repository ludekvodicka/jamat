import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { AgentTaskResults } from '../../../lib-orchestrator/agentTasks/agentTaskResults'
import { AgentTasks, AgentTaskStore, type AgentTaskSessionsPort } from '../../../lib-orchestrator/agentTasks/agentTasks'
import { AgentTaskTools } from '../../../lib-orchestrator/agentTasks/agentTaskTools'
import { FakeDriver } from '../../../lib-orchestrator/agentTasks/fixtures/fakeDriver'
import type { TabControlTaskItem } from '../../../lib-orchestrator/clientApi/tabControl'
import { RemoteControlConst } from '../../../lib-orchestrator/remoteControl/remoteControlProtocol'
import type { SessionInfo, SessionsSnapshot } from '../../../lib-orchestrator/sessionManager/sessionManagerApi.types'
import { RegistryBench } from '../remoteControl/fixtures/registryBench'
import { AgentTasksOperations, type AgentTasksWindowPorts } from './agentTasksOperations'

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20))

function sessionOf(sessionId: string, tabTitle: string): SessionInfo {
  return { sessionId, tabTitle } as SessionInfo
}

/** The hand-off terminal joins the window's sessions, as the session manager's snapshot would show it. */
function sessionsPort(sessions: SessionInfo[]): AgentTaskSessionsPort {
  return {
    terminalOf: () => null,
    resume: async (request) => {
      sessions.push(sessionOf(request.sessionId, `One - 003 - ${request.spec.title}`))
      return { ok: true }
    },
    environmentOf: async () => ({ ok: true, env: {} }),
  }
}

function setup(sessions: SessionInfo[] = [sessionOf('parent-1', 'One - 001 - parent')], directory = mkdtempSync(join(tmpdir(), 'agent-tasks-operations-'))): {
  operations: AgentTasksOperations; driver: FakeDriver; tasks: AgentTasks; tick(): void
  opened: { tabTitle: string; item: TabControlTaskItem; intentId: string | undefined }[]; shown: { sessionId: string; tabTitle: string }[]
  overrides: { parentSessionId: string; subject: string; option: string }[]; refuseOverride: { detail: string | null } } {
  const driver = new FakeDriver()
  let now = 1_000
  const tasks = new AgentTasks({ drivers: FakeDriver.registry(driver), results: new AgentTaskResults(),
    store: new AgentTaskStore(directory, () => undefined), sessions: sessionsPort(sessions),
    jamatMcp: FakeDriver.jamatMcp, onChanged: () => undefined, report: () => undefined, now: () => now })
  const tools = new AgentTaskTools({ tasks, decisions: { conflictDecide: async () => ({ ok: false, detail: 'none' }) }, terminalLive: () => false })
  const opened: { tabTitle: string; item: TabControlTaskItem; intentId: string | undefined }[] = []
  const shown: { sessionId: string; tabTitle: string }[] = []
  const window: AgentTasksWindowPorts = {
    sessions: { snapshot: () => ({ sessions } as SessionsSnapshot) },
    tabs: {
      openTask: async (tabTitle, item, intentId) => {
        opened.push({ tabTitle, item, intentId })
        return { ok: true, value: { kind: 'task-opened', panelId: 'panel-1', windowId: 'main' } }
      },
      showSession: async (sessionId, tabTitle) => {
        shown.push({ sessionId, tabTitle })
        return 'panel-2'
      },
    },
  }
  const overrides: { parentSessionId: string; subject: string; option: string }[] = []
  const refuseOverride: { detail: string | null } = { detail: null }
  const decisions = { conflictOverride: async (task: { taskId: string; parentSessionId: string }, decision: { subject: string }, option: string) => {
    if (refuseOverride.detail !== null) return { ok: false as const, detail: refuseOverride.detail }
    overrides.push({ parentSessionId: task.parentSessionId, subject: decision.subject, option })
    return { ok: true as const }
  } }
  return { operations: new AgentTasksOperations(tasks, tools, window, decisions), driver, tasks, tick: () => { now += 1 }, opened, shown, overrides, refuseOverride }
}

describe('AgentTasksOperations', () => {
  it('lists newest first and reads the events of one task', async () => {
    const { operations, tasks, tick } = setup()
    await tasks.start(FakeDriver.spec(), { taskId: 'older', env: {} })
    tick()
    await tasks.start(FakeDriver.spec(), { taskId: 'newer', env: {} })
    await flush()
    expect(operations.list().tasks.map((task) => task.taskId)).toEqual(['newer', 'older'])
    const page = await operations.read('older', 0)
    expect(page?.info.taskId).toBe('older')
    expect(page?.events.map((event) => event.kind)).toEqual(['state', 'state'])
    expect(await operations.read('missing', 0)).toBeNull()
  })

  it('passes commands with their caller and tool calls to their owners', async () => {
    const { operations, tasks, driver } = setup()
    await tasks.start(FakeDriver.spec(), { taskId: 't1', env: {} })
    await flush()
    const asked = driver.last().sink.permission({ tool: 'Bash', summary: 'ls' })
    const requestId = tasks.info('t1')!.pending[0]!.requestId
    expect(await operations.command('t1', { kind: 'permission', requestId, allow: true }, 'peer')).toEqual({ ok: true, value: { state: 'running' } })
    expect(await asked).toEqual({ allow: true })
    expect(await operations.command('t1', { kind: 'permission', requestId, allow: false }, 'window'))
      .toEqual({ ok: false, code: 'already-answered', detail: 'Already answered by peer' })
    expect(await operations.tool({ taskId: 't1', token: 'wrong', tool: 'operator_ask', input: { question: 'Which?' } }))
      .toEqual({ ok: false, text: 'Refused' })
  })

  it('opens the pane of a task in its parent split, or the session tab a record holds for its id', async () => {
    const { operations, tasks, opened, shown } = setup([sessionOf('parent-1', 'One - 001 - parent'), sessionOf('handed', 'One - 002 - handed')])
    await tasks.start(FakeDriver.spec({ title: 'Resolve merge feature', link: { parentSessionId: 'parent-1', terminal: {} } }), { taskId: 't1', env: {} })
    await flush()
    expect(await operations.openRun('t1', 'intent-1')).toEqual({ ok: true, value: { panelId: 'panel-1' } })
    expect(opened).toEqual([{ tabTitle: 'One - 001 - parent', intentId: 'intent-1', item: {
      key: 'task:parent-1:agent-task:t1', title: 'Resolve merge feature', sessionId: 'parent-1', task: { kind: 'agent-task', taskId: 't1' } } }])
    expect(await operations.openRun('handed', 'intent-2')).toEqual({ ok: true, value: { panelId: 'panel-2' } })
    expect(shown).toEqual([{ sessionId: 'handed', tabTitle: 'One - 002 - handed' }])
    expect(await operations.openRun('missing', 'intent-3')).toMatchObject({ ok: false, error: { code: 'not-found' } })
  })

  /** V14: Solve with agent shows its task as a tab open answer, so `sessions.solveWithAgent` keeps its `tabOpen` shape. */
  it('tells a task id from any other and opens the task pane as a tab open', async () => {
    const { operations, tasks, opened } = setup()
    await tasks.start(FakeDriver.spec({ title: 'Solve tree', link: { parentSessionId: 'parent-1', terminal: {} } }), { taskId: 'solve-1', env: {} })
    await flush()
    expect(operations.holds('solve-1')).toBe(true)
    expect(operations.holds('parent-1')).toBe(false)
    expect(await operations.openPane('solve-1', 'intent-solve')).toEqual({ ok: true, value: { kind: 'opened', panelId: 'panel-1', windowId: 'main' } })
    expect(opened).toEqual([{ tabTitle: 'One - 001 - parent', intentId: 'intent-solve', item: {
      key: 'task:parent-1:agent-task:solve-1', title: 'Solve tree', sessionId: 'parent-1', task: { kind: 'agent-task', taskId: 'solve-1' } } }])
    expect(await operations.openPane('missing', 'intent-missing')).toMatchObject({ ok: false, error: { code: 'not-found' } })
  })

  it('serves agentTasks.openRun to the window only', async () => {
    const { operations, tasks } = setup()
    await tasks.start(FakeDriver.spec({ link: { parentSessionId: 'parent-1', terminal: {} } }), { taskId: 't1', env: {} })
    await flush()
    const bench = new RegistryBench()
    operations.register(bench.registry)
    expect(bench.registry.isWrite('agentTasks.openRun')).toBe(true)
    expect(await bench.call('agentTasks.openRun', { taskId: 't1' })).toEqual({ ok: true, value: { panelId: 'panel-1' } })
    expect(await bench.call('agentTasks.openRun', { taskId: 't1', extra: true })).toMatchObject({ ok: false, error: { code: 'invalid-request' } })
    const cli = await bench.registry.execute({ protocol: RemoteControlConst.protocol, requestId: 'r1', operation: 'agentTasks.openRun',
      operationId: 'op-cli', body: { taskId: 't1' } }, { callerId: 'cli', callerKind: 'local-cli', allowedOperations: bench.registry.names() })
    expect(cli).toMatchObject({ ok: false, error: { code: 'forbidden' } })
  })

  it('opens a task in a terminal for every caller and shows its session tab to the window only', async () => {
    const { operations, tasks, driver, shown } = setup()
    await tasks.start(FakeDriver.spec({ title: 'Resolve merge feature' }), { taskId: 't1', env: {} })
    await tasks.start(FakeDriver.spec({ title: 'Resolve merge other' }), { taskId: 't2', env: {} })
    await flush()
    for (const run of driver.runs) run.sink.nativeId(`native-${run.run.taskId}`, '2.1.337')
    expect(await operations.openInTerminal('t1', 'peer')).toEqual({ ok: true, value: { sessionId: 't1' } })
    expect(shown).toEqual([])
    expect(await operations.openInTerminal('t2', 'window')).toEqual({ ok: true, value: { sessionId: 't2' } })
    expect(shown).toEqual([{ sessionId: 't2', tabTitle: 'One - 003 - Resolve merge other' }])
    expect(tasks.info('t2')?.state).toBe('handed-off')
  })

  /** U17: Continue stays local (D17); it resumes an interrupted task on this computer's profile. */
  it('serves agentTasks.continue to the window only and resumes an interrupted task', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'agent-tasks-operations-'))
    const first = setup(undefined, directory)
    await first.tasks.start(FakeDriver.spec(), { taskId: 't1', env: {} })
    await flush()
    first.driver.last().sink.nativeId('native-1', '2.1.337')
    await first.tasks.flush()
    const { operations, tasks, driver } = setup(undefined, directory)
    await tasks.load()
    const bench = new RegistryBench()
    operations.register(bench.registry)
    expect(bench.registry.isWrite('agentTasks.continue')).toBe(true)
    const cli = await bench.registry.execute({ protocol: RemoteControlConst.protocol, requestId: 'r1', operation: 'agentTasks.continue',
      operationId: 'op-cli', body: { taskId: 't1' } }, { callerId: 'cli', callerKind: 'local-cli', allowedOperations: bench.registry.names() })
    expect(cli).toMatchObject({ ok: false, error: { code: 'forbidden' } })
    expect(await bench.call('agentTasks.continue', { taskId: 't1' })).toEqual({ ok: true, value: { state: 'starting' } })
    await flush()
    expect(driver.last().run.spec.conversation).toEqual({ mode: 'resume', nativeSessionId: 'native-1' })
    expect(tasks.info('t1')?.state).toBe('running')
    expect(await bench.call('agentTasks.continue', { taskId: 't1' })).toMatchObject({ ok: false, error: { code: 'conflict', data: { sourceCode: 'not-live' } } })
  })

  /** U20: Override stays local (D17); it applies an option the decision names through its consumer, then records who chose it. */
  it('serves agentTasks.override to the window only, applies a named option and records it on the decision', async () => {
    const { operations, tasks, overrides, refuseOverride } = setup()
    await tasks.start(FakeDriver.spec({ tools: ['conflict_decide'] }), { taskId: 't1', env: {} })
    await flush()
    const text = await tasks.recordDecision('t1', { subject: 'src/a.ts', choice: 'merged', reason: 'both kept',
      overrideOptions: [{ option: 'mine', label: 'Keep mine' }, { option: 'incoming', label: 'Take incoming' }] })
    const tree = await tasks.recordDecision('t1', { subject: 'lib', choice: 'keep-both', reason: 'both kept', overrideOptions: [] })
    if (!text.ok || !tree.ok) throw new Error('decisions not recorded')
    const bench = new RegistryBench()
    operations.register(bench.registry)
    expect(bench.registry.isWrite('agentTasks.override')).toBe(true)
    const cli = await bench.registry.execute({ protocol: RemoteControlConst.protocol, requestId: 'r1', operation: 'agentTasks.override',
      operationId: 'op-cli', body: { taskId: 't1', decisionId: text.value.decisionId, option: 'mine' } },
      { callerId: 'cli', callerKind: 'local-cli', allowedOperations: bench.registry.names() })
    expect(cli).toMatchObject({ ok: false, error: { code: 'forbidden' } })

    expect(await bench.call('agentTasks.override', { taskId: 't1', decisionId: text.value.decisionId, option: 'mine' }))
      .toEqual({ ok: true, value: { decisionId: text.value.decisionId } })
    expect(overrides).toEqual([{ parentSessionId: 'parent-1', subject: 'src/a.ts', option: 'mine' }])
    expect(tasks.info('t1')?.decisions[0]).toMatchObject({ choice: 'merged', overrides: [{ option: 'mine', by: 'window' }] })

    // A tree decision names no side: the pane names Open in terminal instead, and nothing reaches the consumer.
    expect(await bench.call('agentTasks.override', { taskId: 't1', decisionId: tree.value.decisionId, option: 'mine' }))
      .toMatchObject({ ok: false, error: { detail: 'lib keeps no side to choose; change it in a terminal (Open in terminal)' } })
    // A refusal of the consumer (the Finish checks) records nothing.
    refuseOverride.detail = 'The Finish is checking; a decision can be overridden only while its conflicts or its review wait'
    expect(await bench.call('agentTasks.override', { taskId: 't1', decisionId: text.value.decisionId, option: 'incoming' }))
      .toMatchObject({ ok: false, error: { detail: refuseOverride.detail } })
    expect(overrides).toHaveLength(1)
    expect(tasks.info('t1')?.decisions[0].overrides).toHaveLength(1)
  })

  it('refuses Open in terminal, conflict override and openRun on a parentless task with a named reason', async () => {
    const { operations, tasks, driver, overrides, opened, shown } = setup()
    await tasks.start(FakeDriver.spec({ kind: 'ticket-triage', link: { parentSessionId: null, terminal: {} } }), { taskId: 'bg-1', env: {} })
    await flush()
    driver.last().sink.nativeId('native-bg', '2.1.337')
    const decision = await tasks.recordDecision('bg-1', { subject: 'src/a.ts', choice: 'merged', reason: 'test',
      overrideOptions: [{ option: 'mine', label: 'Keep mine' }] })
    if (!decision.ok) throw new Error('decision not recorded')

    expect(await operations.openInTerminal('bg-1', 'window')).toEqual({ ok: false, code: 'unsupported', detail: 'The agent task has no parent session' })
    expect(await operations.override('bg-1', decision.value.decisionId, 'mine', 'window'))
      .toEqual({ ok: false, code: 'unsupported', detail: 'The agent task has no parent session' })
    expect(await operations.openRun('bg-1', 'intent-bg')).toEqual({ ok: false, error: { code: 'not-found', detail: 'The agent task has no parent session' } })
    expect(overrides).toEqual([])
    expect(opened).toEqual([])
    expect(shown).toEqual([])
  })
})
