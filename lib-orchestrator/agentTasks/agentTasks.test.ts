import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { AgentSettings } from '../clientApi/agentSettings'
import { AgentTaskOwners, type AgentTaskTerminal } from './agentTaskOwners'
import { AgentTaskResults } from './agentTaskResults'
import { AgentTasks, type AgentTaskSessionsPort, type AgentTaskTerminalResume } from './agentTasks'
import { AgentTaskStates } from './agentTaskStates'
import { AgentTaskTools } from './agentTaskTools'
import { FakeDriver } from './fixtures/fakeDriver'
import { AgentTaskStore } from './records/agentTaskStore'
import type { AgentTaskSpec } from './agentTasksApi.types'

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

/** The sessions a facade meets: the PTY sessions the owners read, the hand-off terminals it started and the profile it continues on. */
class FakeSessions {
  readonly terminals: AgentTaskTerminal[] = []
  readonly resumed: AgentTaskTerminalResume[] = []
  readonly owners = new AgentTaskOwners(() => this.terminals)
  resumeRefusal: string | null = null
  profileGone = false

  port(): AgentTaskSessionsPort {
    return {
      terminalOf: (task) => this.owners.terminalOf(task),
      resume: async (request) => {
        if (this.resumeRefusal !== null) return { ok: false, detail: this.resumeRefusal }
        this.resumed.push(request)
        this.terminals.push({ sessionId: request.sessionId, life: 'starting', nativeSessionId: request.nativeSessionId })
        return { ok: true }
      },
      environmentOf: async (_spec, taskId) => this.profileGone ? { ok: false, detail: 'The claude profile work of the task is gone' }
        : { ok: true, env: { JAMAT_V3_SESSION_ID: taskId } },
    }
  }
}

function setup(
  driver = new FakeDriver(),
  sessions = new FakeSessions(),
  directory = mkdtempSync(join(tmpdir(), 'agent-tasks-')),
  agentLanguage?: () => string | undefined,
):
  { tasks: AgentTasks; driver: FakeDriver; changed: string[]; sessions: FakeSessions; reports: string[] } {
  const results = new AgentTaskResults()
  results.register('git-merge-resolution', z.object({ summary: z.string() }))
  const changed: string[] = []
  const reports: string[] = []
  const store = new AgentTaskStore(directory, () => undefined)
  const tasks = new AgentTasks({ drivers: FakeDriver.registry(driver), results, store, jamatMcp: FakeDriver.jamatMcp,
    sessions: sessions.port(), agentLanguage, onChanged: (id) => changed.push(id), report: (message) => reports.push(message) })
  return { tasks, driver, changed, sessions, reports }
}

/** A task the restart left interrupted with its conversation named, loaded by a second facade on the same folder. */
async function interrupted(
  sessions = new FakeSessions(),
  nativeId: string | null = 'native-1',
  agentLanguage?: () => string | undefined,
): Promise<ReturnType<typeof setup>> {
  const directory = mkdtempSync(join(tmpdir(), 'agent-tasks-'))
  const first = setup(new FakeDriver(), new FakeSessions(), directory, agentLanguage)
  await started(first.tasks, FakeDriver.spec({ result: { kind: 'git-merge-resolution' } }))
  if (nativeId !== null) first.driver.last().sink.nativeId(nativeId, '2.1.337')
  await first.tasks.flush()
  const second = setup(new FakeDriver(), sessions, directory, agentLanguage)
  await second.tasks.load()
  return second
}

async function started(tasks: AgentTasks, spec: AgentTaskSpec = FakeDriver.spec(), taskId = 't1'): Promise<void> {
  const answer = await tasks.start(spec, { taskId, env: {} })
  expect(answer).toEqual({ ok: true, value: { taskId } })
  await flush()
}

describe('AgentTasks', () => {
  it('ends a task without a result kind completed with a null result once its turn ends', async () => {
    const { tasks, driver } = setup()
    await started(tasks)
    expect(tasks.info('t1')?.state).toBe('running')
    driver.last().sink.event({ kind: 'text', text: 'done' })
    driver.last().sink.turnEnded({ structured: undefined, text: 'done' })
    await flush()
    expect(tasks.info('t1')).toMatchObject({ state: 'completed', outcome: { kind: 'completed', result: null } })
    expect(driver.last().stopped).toBe(1)
    expect((await tasks.read('t1', 0))?.events.map((event) => event.kind)).toEqual(['state', 'state', 'text', 'state'])
  })

  it('refuses before spawn and stores nothing', async () => {
    const { tasks, driver } = setup(new FakeDriver('claude', { enforces: { shellDeny: true, shellAsk: true, writesNone: true, writePaths: false } }))
    const answer = await tasks.start(FakeDriver.spec({ policy: { shell: 'deny', writes: { paths: [process.cwd()] }, approvals: 'ask' } }), { taskId: 't1', env: {} })
    expect(answer).toMatchObject({ ok: false, code: 'policy-unenforceable' })
    const untrusted = await tasks.start(FakeDriver.spec({ input: 'untrusted', policy: { shell: 'ask', writes: 'none', approvals: 'ask' } }), { taskId: 't2', env: {} })
    expect(untrusted).toMatchObject({ ok: false, code: 'invalid-spec' })
    const effort = await tasks.start(FakeDriver.spec({ agent: { agentId: 'claude', accountId: 'main', effort: 'ultra' } }), { taskId: 't3', env: {} })
    expect(effort).toMatchObject({ ok: false, code: 'invalid-spec' })
    driver.unavailable = { error: 'login-missing', detail: 'not logged in' }
    expect(await tasks.start(FakeDriver.spec(), { taskId: 't4', env: {} })).toMatchObject({ ok: false, code: 'login-missing' })
    expect(tasks.list()).toEqual([])
    expect(driver.runs).toEqual([])
  })

  it('answers a permission once and tells a second caller who was first', async () => {
    const { tasks, driver } = setup()
    await started(tasks)
    const allowed = driver.last().sink.permission({ tool: 'Bash', summary: 'svn status' })
    const pending = tasks.info('t1')!.pending[0]!
    expect(tasks.info('t1')).toMatchObject({ state: 'waiting-person', actions: ['permission', 'cancel'] })
    expect(await tasks.command('t1', { kind: 'permission', requestId: pending.requestId, allow: true }, 'peer')).toEqual({ ok: true, value: { state: 'running' } })
    expect(await allowed).toEqual({ allow: true })
    expect(await tasks.command('t1', { kind: 'permission', requestId: pending.requestId, allow: false }, 'window'))
      .toEqual({ ok: false, code: 'already-answered', detail: 'Already answered by peer' })
  })

  it('allows a permission unasked under an allow-all policy', async () => {
    const { tasks, driver } = setup()
    await started(tasks, FakeDriver.spec({ policy: { shell: 'ask', writes: 'any', approvals: 'allow-all' } }))
    expect(await driver.last().sink.permission({ tool: 'Bash', summary: 'ls' })).toEqual({ allow: true })
    expect(tasks.info('t1')?.pending).toEqual([])
  })

  it('throws on a move outside the state table', () => {
    expect(() => AgentTaskStates.checkMove('completed', 'running')).toThrow('cannot move from completed to running')
    expect(AgentTaskStates.canMove('interrupted', 'starting')).toBe(true)
  })

  it('completes with a result that carries the current nonce and removes the nonce', async () => {
    const { tasks, driver } = setup()
    await started(tasks, FakeDriver.spec({ result: { kind: 'git-merge-resolution' } }))
    const turn = driver.last().turns[0]!
    expect(turn.schema).toMatchObject({ required: expect.arrayContaining(['turnNonce']) })
    driver.last().sink.turnEnded({ structured: { summary: 'ok', turnNonce: turn.nonce }, text: '' })
    await flush()
    expect(tasks.info('t1')?.outcome).toEqual({ kind: 'completed', result: { summary: 'ok' } })
  })

  it('repairs a stale nonce once, then ends result-invalid with the raw text', async () => {
    const { tasks, driver } = setup()
    await started(tasks, FakeDriver.spec({ result: { kind: 'git-merge-resolution' } }))
    const first = driver.last().turns[0]!
    driver.last().sink.turnEnded({ structured: { summary: 'ok', turnNonce: 'old' }, text: 'first' })
    await flush()
    expect(driver.last().turns).toHaveLength(2)
    expect(driver.last().turns[1]!.nonce).not.toBe(first.nonce)
    expect(driver.last().turns[1]!.prompt).toContain('earlier turn')
    driver.last().sink.turnEnded({ structured: { summary: 'ok', turnNonce: first.nonce }, text: 'second' })
    await flush()
    expect(tasks.info('t1')?.outcome).toMatchObject({ kind: 'result-invalid', raw: 'second' })
  })

  it('repairs text without a result once', async () => {
    const { tasks, driver } = setup()
    await started(tasks, FakeDriver.spec({ result: { kind: 'git-merge-resolution' } }))
    driver.last().sink.turnEnded({ structured: undefined, text: 'just text' })
    await flush()
    driver.last().sink.turnEnded({ structured: undefined, text: 'still text' })
    await flush()
    expect(tasks.info('t1')?.outcome).toMatchObject({ kind: 'result-invalid', raw: 'still text' })
  })

  it('waits on the person when a turn ends with a pending question, and the answer starts the next turn', async () => {
    const { tasks, driver } = setup()
    await started(tasks, FakeDriver.spec({ result: { kind: 'git-merge-resolution' } }))
    const asked = tasks.ask('t1', 'Keep mine?')
    if (!asked.ok) throw new Error(asked.detail)
    driver.last().sink.turnEnded({ structured: { summary: 'ignored', turnNonce: driver.last().turns[0]!.nonce }, text: '' })
    await flush()
    expect(tasks.info('t1')).toMatchObject({ state: 'waiting-person', outcome: null, actions: ['answer', 'cancel'] })
    expect(await tasks.command('t1', { kind: 'answer', requestId: asked.value.requestId, text: 'yes' }, 'window')).toEqual({ ok: true, value: { state: 'running' } })
    expect(driver.last().turns[1]!.prompt).toContain('The person answered: yes')
    expect(await tasks.command('t1', { kind: 'answer', requestId: asked.value.requestId, text: 'no' }, 'peer'))
      .toMatchObject({ ok: false, code: 'already-answered' })
  })

  it('cancels a running task, denies its pending permission and stops its process', async () => {
    const { tasks, driver } = setup()
    await started(tasks)
    expect(await tasks.command('t1', { kind: 'override', decisionId: 'd1', option: 'mine' }, 'window'))
      .toMatchObject({ ok: false, code: 'unsupported', detail: expect.stringContaining('sessions.overrideConflict') })
    const denied = driver.last().sink.permission({ tool: 'Edit', summary: 'a.ts' })
    expect(await tasks.command('t1', { kind: 'cancel' }, 'window')).toEqual({ ok: true, value: { state: 'cancelled' } })
    expect(await denied).toEqual({ allow: false, reason: 'The task was cancelled' })
    expect(tasks.info('t1')?.outcome).toEqual({ kind: 'cancelled', by: 'person' })
    expect(driver.last().stopped).toBe(1)
    expect(await tasks.command('t1', { kind: 'cancel' }, 'window')).toMatchObject({ ok: false, code: 'not-live' })
  })

  it('ends every live task interrupted for the quit drain so Continue works after restart', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'agent-tasks-'))
    const first = setup(new FakeDriver(), new FakeSessions(), directory)
    await started(first.tasks, FakeDriver.spec(), 't1')
    first.driver.last().sink.nativeId('native-1', '2.1.337')
    await started(first.tasks, FakeDriver.spec(), 't2')
    await first.tasks.cancelAll('quit')
    await first.tasks.flush()
    expect(first.tasks.list().map((info) => [info.taskId, info.state, info.outcome])).toEqual([
      ['t1', 'interrupted', { kind: 'interrupted' }],
      ['t2', 'interrupted', { kind: 'interrupted' }],
    ])
    const second = setup(new FakeDriver(), new FakeSessions(), directory)
    await second.tasks.load()
    expect(second.tasks.info('t1')).toMatchObject({ state: 'interrupted', outcome: { kind: 'interrupted' }, actions: ['open-in-terminal', 'continue'] })
    expect(await second.tasks.command('t1', { kind: 'continue' }, 'window')).toEqual({ ok: true, value: { state: 'starting' } })
    await flush()
    expect(second.driver.last().run.spec.conversation).toEqual({ mode: 'resume', nativeSessionId: 'native-1' })
  })

  it('ends a still-starting task interrupted when quit arrives before start resolves', async () => {
    const driver = new FakeDriver()
    const origStart = driver.start.bind(driver)
    let releaseStart: () => void = () => undefined
    const starting = new Promise<void>((resolve) => { releaseStart = resolve })
    let sawAbort = false
    driver.start = async (run, sink) => {
      run.signal?.addEventListener('abort', () => { sawAbort = true; releaseStart() }, { once: true })
      await starting
      return origStart(run, sink)
    }
    const { tasks } = setup(driver)
    expect(await tasks.start(FakeDriver.spec(), { taskId: 't-start', env: {} })).toEqual({ ok: true, value: { taskId: 't-start' } })
    await tasks.cancelAll('quit')
    expect(sawAbort).toBe(true)
    expect(tasks.info('t-start')).toMatchObject({ state: 'interrupted', outcome: { kind: 'interrupted' } })
  })

  it('moves a task that hears from its model while it still starts to running first', async () => {
    const driver = new FakeDriver()
    const start = driver.start.bind(driver)
    let permission: Promise<unknown> = Promise.resolve()
    driver.start = async (run, sink) => {
      permission = sink.permission({ tool: 'shell', summary: 'svn up' })
      return start(run, sink)
    }
    const { tasks } = setup(driver)
    await started(tasks)
    const info = tasks.info('t1')!
    expect(info.state).toBe('waiting-person')
    expect((await tasks.read('t1', 0))?.events.filter((event) => event.kind === 'state').map((event) => event.kind === 'state' ? event.state : ''))
      .toEqual(['starting', 'running', 'waiting-person'])
    await tasks.command('t1', { kind: 'permission', requestId: info.pending[0]!.requestId, allow: true }, 'window')
    expect(await permission).toEqual({ allow: true })
    expect(tasks.info('t1')?.state).toBe('running')
  })

  it('cancels only the live tasks of one agent for an account switch', async () => {
    const claude = new FakeDriver('claude')
    const agy = new FakeDriver('antigravity')
    const results = new AgentTaskResults()
    const tasks = new AgentTasks({ drivers: FakeDriver.registry(claude, agy), results, jamatMcp: FakeDriver.jamatMcp,
      store: new AgentTaskStore(mkdtempSync(join(tmpdir(), 'agent-tasks-')), () => undefined), onChanged: () => undefined, report: () => undefined })
    await started(tasks, FakeDriver.spec(), 'claude-1')
    await started(tasks, FakeDriver.spec({ agent: { agentId: 'antigravity', accountId: 'main' } }), 'agy-1')
    await tasks.cancelAll('account-switch', 'antigravity')
    expect(tasks.info('agy-1')?.outcome).toEqual({ kind: 'cancelled', by: 'account-switch' })
    expect(tasks.info('claude-1')?.state).toBe('running')
    expect(agy.last().stopped).toBe(1)
    expect(claude.last().stopped).toBe(0)
  })

  it('fails a task whose driver throws at start, and ignores the sink after the end', async () => {
    const driver = new FakeDriver()
    driver.startError = new Error('spawn ENOENT')
    const { tasks } = setup(driver)
    await started(tasks)
    expect(tasks.info('t1')?.outcome).toEqual({ kind: 'failed', error: 'driver-crashed', detail: 'spawn ENOENT' })
  })

  it('pushes a change per state, never per text event', async () => {
    const { tasks, driver, changed } = setup()
    await started(tasks)
    const before = changed.length
    driver.last().sink.event({ kind: 'text', text: 'a' })
    driver.last().sink.event({ kind: 'thinking', text: 'b' })
    expect(changed.length).toBe(before)
  })

  it('persists a task and loads it after a restart as interrupted with its events', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'agent-tasks-'))
    const driver = new FakeDriver()
    const make = (): AgentTasks => new AgentTasks({ drivers: FakeDriver.registry(driver), results: new AgentTaskResults(),
      store: new AgentTaskStore(directory, () => undefined), jamatMcp: FakeDriver.jamatMcp, onChanged: () => undefined, report: () => undefined })
    const first = make()
    await started(first)
    driver.last().sink.nativeId('native-1', '2.1.337')
    driver.last().sink.event({ kind: 'text', text: 'working' })
    await first.flush()
    const second = make()
    const loaded = await second.load()
    expect(loaded.interrupted).toEqual(['t1'])
    expect(second.info('t1')).toMatchObject({ state: 'interrupted', nativeSessionId: 'native-1', actions: ['open-in-terminal', 'continue'] })
    expect((await second.read('t1', 0))?.events.map((event) => event.kind)).toEqual(['state', 'state', 'text', 'state'])
  })

  describe('Open in terminal (D13, D14)', () => {
    it('denies the pending permission, interrupts and stops a running task, then starts the terminal under the task id', async () => {
      const { tasks, driver, sessions } = setup()
      await started(tasks)
      driver.last().sink.nativeId('native-1', '2.1.337')
      const denied = driver.last().sink.permission({ tool: 'Bash', summary: 'svn status' })
      expect(tasks.info('t1')?.actions).toContain('open-in-terminal')
      expect(await tasks.command('t1', { kind: 'open-in-terminal' }, 'window')).toEqual({ ok: true, value: { state: 'handed-off' } })
      expect(await denied).toEqual({ allow: false, reason: 'moved to terminal' })
      expect(driver.last().interrupted).toBe(1)
      expect(driver.last().graces).toEqual([AgentTasks.handOffGraceMillisecondsConst])
      expect(sessions.resumed).toEqual([{ sessionId: 't1', spec: FakeDriver.spec(), nativeSessionId: 'native-1' }])
      expect(tasks.info('t1')).toMatchObject({ state: 'handed-off', pending: [], outcome: { kind: 'handed-off', sessionId: 't1' }, actions: [] })
      const states = (await tasks.read('t1', 0))?.events.flatMap((event) => event.kind === 'state' ? [event.state] : [])
      expect(states).toEqual(['starting', 'running', 'waiting-person', 'handing-off', 'handed-off'])
    })

    it('ends a driver that does not stop within the grace interrupted, and starts no terminal', async () => {
      const driver = new FakeDriver()
      driver.stopAnswer = false
      const { tasks, sessions } = setup(driver)
      await started(tasks)
      driver.last().sink.nativeId('native-1', '2.1.337')
      expect(await tasks.openInTerminal('t1')).toEqual({ ok: false, code: 'driver-crashed', detail: 'The driver did not stop; no terminal was started' })
      expect(sessions.resumed).toEqual([])
      expect(tasks.info('t1')).toMatchObject({ state: 'interrupted', outcome: { kind: 'interrupted' }, actions: ['open-in-terminal', 'continue'] })
    })

    it('hands a completed task off directly, keeps a terminal that refused as it was, and focuses a conversation a live terminal owns', async () => {
      const { tasks, driver, sessions } = setup()
      await started(tasks)
      driver.last().sink.nativeId('native-1', '2.1.337')
      driver.last().sink.turnEnded({ structured: undefined, text: 'done' })
      await flush()
      sessions.resumeRefusal = 'account not found'
      expect(await tasks.openInTerminal('t1')).toEqual({ ok: false, code: 'terminal-failed', detail: 'The terminal could not start: account not found' })
      expect(tasks.info('t1')?.state).toBe('completed')
      sessions.resumeRefusal = null
      expect(await tasks.openInTerminal('t1')).toEqual({ ok: true, value: { sessionId: 't1' } })
      expect(driver.last().interrupted).toBe(0)
      expect(tasks.info('t1')?.outcome).toEqual({ kind: 'handed-off', sessionId: 't1' })
      expect(await tasks.openInTerminal('t1')).toEqual({ ok: true, value: { sessionId: 't1' } })
      expect(sessions.resumed).toEqual([{ sessionId: 't1', spec: FakeDriver.spec(), nativeSessionId: 'native-1', afterEnd: true }])

      await started(tasks, FakeDriver.spec(), 't2')
      driver.last().sink.nativeId('native-2', '2.1.337')
      sessions.terminals.push({ sessionId: 'person-1', life: 'live', nativeSessionId: 'native-2' })
      expect(await tasks.openInTerminal('t2')).toEqual({ ok: true, value: { sessionId: 'person-1' } })
      expect(tasks.info('t2')?.state).toBe('running')
      expect(sessions.resumed).toHaveLength(1)
    })

    it('refuses a task that has no conversation yet, and one without a sessions port', async () => {
      const { tasks, sessions } = setup()
      await started(tasks)
      expect(tasks.info('t1')?.actions).not.toContain('open-in-terminal')
      expect(await tasks.openInTerminal('t1')).toEqual({ ok: false, code: 'not-live', detail: 'The task has no conversation yet; cancel it or wait' })
      expect(sessions.resumed).toEqual([])
      const bare = new AgentTasks({ drivers: FakeDriver.registry(new FakeDriver()), results: new AgentTaskResults(), jamatMcp: FakeDriver.jamatMcp,
        store: new AgentTaskStore(mkdtempSync(join(tmpdir(), 'agent-tasks-')), () => undefined), onChanged: () => undefined, report: () => undefined })
      await started(bare)
      expect(await bare.openInTerminal('t1')).toMatchObject({ ok: false, code: 'unsupported' })
    })

    it('refuses Open in terminal and conflict_decide for a parentless task, and omits open-in-terminal from its actions', async () => {
      const { tasks, driver, sessions } = setup()
      const tools = new AgentTaskTools({ tasks, decisions: { conflictDecide: async () => ({ ok: true, text: 'applied', overrideOptions: [] }) },
        terminalLive: () => false })
      await started(tasks, FakeDriver.spec({ kind: 'ticket-triage', tools: ['conflict_decide'], link: { parentSessionId: null, terminal: {} } }), 'bg-1')
      driver.last().sink.nativeId('native-bg', '2.1.337')
      expect(tasks.info('bg-1')?.parentSessionId).toBeNull()
      expect(tasks.info('bg-1')?.actions).not.toContain('open-in-terminal')
      expect(await tasks.openInTerminal('bg-1')).toEqual({ ok: false, code: 'unsupported', detail: 'The agent task has no parent session' })
      expect(sessions.resumed).toEqual([])
      const token = tasks.toolHolder('bg-1')!.token
      expect(await tools.call({ taskId: 'bg-1', token, tool: 'conflict_decide', input: { path: 'a.ts', option: 'merged', reason: 'both' } }))
        .toEqual({ ok: false, text: 'The agent task has no parent session' })
    })

    it('gives the terminal of a task with a consumer tool the jamat-mcp launch and the task folder, and none to a task without one', async () => {
      const { tasks } = setup()
      await started(tasks, FakeDriver.spec({ tools: ['conflict_decide'] }), 'merger')
      await started(tasks, FakeDriver.spec(), 'plain')
      expect(tasks.terminalToolsOf('merger')).toEqual({ launch: FakeDriver.jamatMcp({ taskId: 'merger', tools: ['conflict_decide'] }).launch,
        directory: expect.stringContaining('merger') })
      expect(tasks.terminalToolsOf('plain')).toBeNull()
      expect(tasks.terminalToolsOf('missing')).toBeNull()
      const agy = setup(new FakeDriver('claude', { terminalTools: false }))
      await started(agy.tasks, FakeDriver.spec({ tools: ['conflict_decide'] }), 'merger')
      expect(agy.tasks.terminalToolsOf('merger')).toBeNull()
    })

    /** V27: the token of a handed-off task holds while its terminal lives and is refused once the terminal ends. */
    it('accepts a Jamat tool call of a handed-off task while its terminal lives and refuses it once the terminal ends', async () => {
      const { tasks, driver, sessions } = setup()
      const tools = new AgentTaskTools({ tasks, decisions: { conflictDecide: async () => ({ ok: true, text: 'applied', overrideOptions: [] }) },
        terminalLive: (taskId) => sessions.owners.terminalLive(taskId) })
      await started(tasks, FakeDriver.spec({ tools: ['conflict_decide'] }))
      driver.last().sink.nativeId('native-1', '2.1.337')
      expect(await tasks.openInTerminal('t1')).toMatchObject({ ok: true })
      const token = tasks.toolHolder('t1')!.token
      const call = { taskId: 't1', token, tool: 'conflict_decide', input: { path: 'a.ts', option: 'merged', reason: 'both sides kept' } }
      expect(await tools.call(call)).toEqual({ ok: true, text: 'applied' })
      sessions.terminals[0]!.life = 'ended'
      expect(await tools.call(call)).toEqual(AgentTaskTools.refusedConst)
      sessions.terminals.length = 0
      expect(await tools.call(call)).toEqual(AgentTaskTools.refusedConst)
    })
  })

  describe('Continue (U17)', () => {
    it('resumes an interrupted task headless by its native id with a fresh nonce and the interruption named, and runs it', async () => {
      const { tasks, driver } = await interrupted()
      expect(tasks.info('t1')?.actions).toEqual(['open-in-terminal', 'continue'])
      expect(await tasks.command('t1', { kind: 'continue' }, 'window')).toEqual({ ok: true, value: { state: 'starting' } })
      await flush()
      const run = driver.last().run
      expect(run.spec.conversation).toEqual({ mode: 'resume', nativeSessionId: 'native-1' })
      expect(run.env).toEqual({ JAMAT_V3_SESSION_ID: 't1' })
      expect(run.turn.prompt).toBe(AgentTasks.continuePromptConst)
      expect(run.turn.schema).toMatchObject({ required: expect.arrayContaining(['turnNonce']) })
      expect(tasks.info('t1')).toMatchObject({ state: 'running', outcome: null, endedAt: null, pending: [] })
      driver.last().sink.turnEnded({ structured: { summary: 'finished', turnNonce: run.turn.nonce }, text: '' })
      await flush()
      expect(tasks.info('t1')?.outcome).toEqual({ kind: 'completed', result: { summary: 'finished' } })
      expect(await tasks.command('t1', { kind: 'continue' }, 'window')).toMatchObject({ ok: false, code: 'not-live' })
    })

    it('refuses while a terminal owns the conversation or when the profile is gone, and offers nothing without a native id', async () => {
      const owned = new FakeSessions()
      owned.terminals.push({ sessionId: 'person-1', life: 'live', nativeSessionId: 'native-1' })
      const first = await interrupted(owned)
      expect(await first.tasks.command('t1', { kind: 'continue' }, 'window'))
        .toEqual({ ok: false, code: 'not-live', detail: 'The conversation runs in the terminal of session person-1' })
      expect(first.driver.runs).toEqual([])

      const gone = new FakeSessions()
      gone.profileGone = true
      const second = await interrupted(gone)
      expect(await second.tasks.command('t1', { kind: 'continue' }, 'window'))
        .toEqual({ ok: false, code: 'login-missing', detail: 'The claude profile work of the task is gone' })
      expect(second.tasks.info('t1')?.state).toBe('interrupted')

      const unnamed = await interrupted(new FakeSessions(), null)
      expect(unnamed.tasks.info('t1')?.actions).toEqual([])
      expect(await unnamed.tasks.command('t1', { kind: 'continue' }, 'window')).toMatchObject({ ok: false, code: 'unsupported' })
      expect(unnamed.driver.runs).toEqual([])
    })
  })

  describe('agentLanguage', () => {
    it('appends the language sentence once on turn 1 outside untrusted delimiters when configured, and leaves unset tasks unchanged', async () => {
      const sentence = AgentSettings.languageSentenceOf('Czech')!
      const triagePrompt = 'Triage these tickets.\n<<<UNTRUSTED_DATA_START>>>\n#125\n<<<UNTRUSTED_DATA_END>>>'
      const configured = setup(new FakeDriver(), new FakeSessions(), undefined, () => 'Czech')
      await started(configured.tasks, FakeDriver.spec({ prompt: triagePrompt }), 't1')
      const expected = `${triagePrompt}\n\n${sentence}`
      expect(configured.driver.last().run.turn.prompt).toBe(expected)
      expect(configured.driver.last().run.spec.prompt).toBe(expected)
      expect(configured.driver.last().run.turn.prompt.indexOf(sentence))
        .toBeGreaterThan(configured.driver.last().run.turn.prompt.indexOf('<<<UNTRUSTED_DATA_END>>>'))

      await started(configured.tasks, FakeDriver.spec({ prompt: expected }), 't2')
      expect(configured.driver.last().run.turn.prompt).toBe(expected)

      const unset = setup(new FakeDriver(), new FakeSessions(), undefined, () => undefined)
      await started(unset.tasks, FakeDriver.spec({ prompt: triagePrompt }), 't3')
      expect(unset.driver.last().run.turn.prompt).toBe(triagePrompt)
    })

    it('still refuses an empty prompt as invalid-spec when agentLanguage is set', async () => {
      const { tasks, driver } = setup(new FakeDriver(), new FakeSessions(), undefined, () => 'Czech')
      const answer = await tasks.start(FakeDriver.spec({ prompt: '   ' }), { taskId: 't1', env: {} })
      expect(answer).toMatchObject({ ok: false, code: 'invalid-spec' })
      expect(driver.runs).toEqual([])
    })

    it('does not re-append the sentence on Continue after an interruption', async () => {
      const { tasks, driver } = await interrupted(new FakeSessions(), 'native-1', () => 'Czech')
      expect(await tasks.command('t1', { kind: 'continue' }, 'window')).toEqual({ ok: true, value: { state: 'starting' } })
      await flush()
      expect(driver.last().run.turn.prompt).toBe(AgentTasks.continuePromptConst)
    })
  })

  describe('forkStored (D7)', () => {
    it('delegates to a driver whose capabilities declare forkStored and refuses agents that fork in their CLI', async () => {
      const directory = mkdtempSync(join(tmpdir(), 'agent-tasks-fork-stored-'))
      const claude = new FakeDriver('claude', { forkStored: false })
      const codex = new FakeDriver('codex', { forkStored: false })
      const agy = new FakeDriver('antigravity', { forkStored: true })
      const calls: { nativeSessionId: string; cwd: string }[] = []
      agy.forkStoredHandler = async (input) => {
        calls.push(input)
        return { ok: true, nativeSessionId: 'forked-agy-1' }
      }
      const tasks = new AgentTasks({
        drivers: FakeDriver.registry(claude, codex, agy),
        results: new AgentTaskResults(),
        store: new AgentTaskStore(directory, () => undefined),
        jamatMcp: FakeDriver.jamatMcp,
        onChanged: () => undefined,
        report: () => undefined,
      })

      expect(await tasks.forkStored('antigravity', { nativeSessionId: 'parent-1', cwd: FakeDriver.spec().cwd }))
        .toEqual({ ok: true, nativeSessionId: 'forked-agy-1' })
      expect(calls).toEqual([{ nativeSessionId: 'parent-1', cwd: FakeDriver.spec().cwd }])
      expect(await tasks.forkStored('claude', { nativeSessionId: 'c1', cwd: FakeDriver.spec().cwd }))
        .toEqual({ ok: false, detail: 'claude forks in its CLI and does not fork stored conversations through agent tasks' })
      expect(await tasks.forkStored('codex', { nativeSessionId: 'x1', cwd: FakeDriver.spec().cwd }))
        .toEqual({ ok: false, detail: 'codex forks in its CLI and does not fork stored conversations through agent tasks' })
    })
  })
})
