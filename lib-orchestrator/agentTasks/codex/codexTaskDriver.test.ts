import type { spawn } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { AgentTaskResults } from '../agentTaskResults'
import { AgentTasks } from '../agentTasks'
import type { AgentTaskSpec } from '../agentTasksApi.types'
import { FakeDriver } from '../fixtures/fakeDriver'
import { AgentTaskStore } from '../records/agentTaskStore'
import { DriverRegister } from '../shared/driverRegister'
import { JsonRpcLines } from '../shared/jsonRpcLines'
import { CodexTaskDriver } from './codexTaskDriver'

const threadIdConst = 'thread-1'

type Answer = unknown | { error: { code: number; message: string } }

/** Settles each wait once its condition holds: checked at once, then after every request the fake server receives and every change of the facade. */
class Watch {
  private readonly waiting: Set<() => boolean>

  constructor() {
    this.waiting = new Set()
  }

  check(): void {
    for (const settled of this.waiting) if (settled()) this.waiting.delete(settled)
  }

  until(ready: () => boolean): Promise<void> {
    return new Promise((resolve) => {
      const settled = (): boolean => {
        if (!ready()) return false
        resolve()
        return true
      }
      if (!settled()) this.waiting.add(settled)
    })
  }
}

/** A child process whose stdio is an in-process `codex app-server` speaking the scripted answers. */
class FakeAppServer extends EventEmitter {
  static nextPid = 70_000
  readonly stdin: PassThrough
  readonly stdout: PassThrough
  readonly stderr: PassThrough
  readonly pid: number
  exitCode: number | null
  signalCode: NodeJS.Signals | null
  readonly requests: { method: string; params: Record<string, unknown> }[]
  readonly answers: Map<string, unknown>
  private readonly handlers: Map<string, (params: Record<string, unknown>) => Answer>
  private readonly waiting: Map<number, (result: unknown) => void>
  private readonly received: () => void
  private serverId: number
  private pending: string

  constructor(handlers: Record<string, (params: Record<string, unknown>) => Answer>, received: () => void) {
    super()
    this.received = received
    this.stdin = new PassThrough()
    this.stdout = new PassThrough()
    this.stderr = new PassThrough()
    this.pid = FakeAppServer.nextPid++
    this.exitCode = null
    this.signalCode = null
    this.requests = []
    this.answers = new Map()
    this.handlers = new Map(Object.entries({
      initialize: () => ({ userAgent: 'jamat/0.174.0 (Windows 10; x86_64) (jamat; 3)', codexHome: 'C:\\codex' }),
      getAuthStatus: () => ({ authMethod: 'chatgpt', authToken: null, requiresOpenaiAuth: true }),
      'thread/start': () => ({ thread: { id: threadIdConst } }),
      'thread/fork': () => ({ thread: { id: 'thread-forked' } }),
      'mcpServerStatus/list': () => ({ data: [{ name: 'jamat', runtimeStatus: 'connected' }], nextCursor: null }),
      'turn/start': () => ({ turn: { id: `turn-${this.requests.filter((one) => one.method === 'turn/start').length}` } }),
      ...handlers,
    }))
    this.waiting = new Map()
    this.serverId = 0
    this.pending = ''
    this.stdin.on('data', (chunk: Buffer) => this.receive(chunk.toString('utf8')))
    this.stdin.on('finish', () => this.exit(0))
  }

  kill(): boolean {
    this.exit(1)
    return true
  }

  exit(code: number): void {
    if (this.exitCode !== null) return
    this.exitCode = code
    setImmediate(() => {
      this.emit('exit', code, null)
      this.emit('close', code, null)
    })
  }

  notify(method: string, params: unknown): void {
    this.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`)
  }

  /** A request of the server; resolves with what the client answered. */
  ask(method: string, params: unknown): Promise<unknown> {
    const id = ++this.serverId
    return new Promise((resolve) => {
      this.waiting.set(id, resolve)
      this.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    })
  }

  sent(method: string): Record<string, unknown>[] {
    return this.requests.filter((one) => one.method === method).map((one) => one.params)
  }

  private receive(text: string): void {
    this.pending += text
    for (let newline = this.pending.indexOf('\n'); newline !== -1; newline = this.pending.indexOf('\n')) {
      const message = JSON.parse(this.pending.slice(0, newline)) as { id?: number; method?: string; params?: Record<string, unknown>; result?: unknown; error?: unknown }
      this.pending = this.pending.slice(newline + 1)
      if (message.method === undefined) {
        this.waiting.get(message.id!)?.(message.error === undefined ? message.result : { error: message.error })
        continue
      }
      this.requests.push({ method: message.method, params: message.params ?? {} })
      this.received()
      if (message.id === undefined) continue
      const handler = this.handlers.get(message.method)
      const answer = handler === undefined ? { error: { code: -32601, message: 'unknown' } } : handler(message.params ?? {})
      const body = typeof answer === 'object' && answer !== null && 'error' in answer ? answer : { result: answer }
      this.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, ...body })}\n`)
    }
  }
}

function setup(handlers: Record<string, (params: Record<string, unknown>) => Answer> = {}): {
  tasks: AgentTasks; directory: string; server: FakeAppServer; spawned: { command: string; args: readonly string[]; cwd: unknown }[]; reports: string[]
  until(ready: () => boolean): Promise<void>; turnStarted(): Promise<void> } {
  const directory = mkdtempSync(join(tmpdir(), 'codex-task-'))
  const watch = new Watch()
  const server = new FakeAppServer(handlers, () => watch.check())
  const spawned: { command: string; args: readonly string[]; cwd: unknown }[] = []
  const spawnImpl = ((command: string, args: readonly string[], options: { cwd?: unknown }) => {
    if (command === 'taskkill') {
      server.exit(1)
      const killer = Object.assign(new EventEmitter(), { unref: () => undefined })
      setImmediate(() => killer.emit('exit', 0))
      return killer
    }
    spawned.push({ command, args, cwd: options.cwd })
    return server
  }) as unknown as typeof spawn
  const reports: string[] = []
  const driver = new CodexTaskDriver({ register: new DriverRegister(join(directory, DriverRegister.fileNameConst), () => undefined),
    environment: { ComSpec: 'C:\\Windows\\cmd.exe' }, report: (message) => reports.push(message), spawn: spawnImpl, platform: 'win32',
    command: async () => ({ path: 'codex.cmd', command: 'codex.cmd', prefixArgs: [] }) })
  const results = new AgentTaskResults()
  results.register('summary', z.object({ summary: z.string() }))
  const tasks = new AgentTasks({ drivers: { of: (agentId) => agentId === 'codex' ? driver : null }, results,
    store: new AgentTaskStore(join(directory, 'tasks'), () => undefined), jamatMcp: FakeDriver.jamatMcp,
    onChanged: () => watch.check(), report: (message) => reports.push(message) })
  return { tasks, directory, server, spawned, reports, until: (ready) => watch.until(ready),
    // The driver knows the thread before it asks for the first turn, so a thread notification after this is read.
    turnStarted: () => watch.until(() => server.sent('turn/start').length > 0) }
}

function spec(overrides: Partial<AgentTaskSpec> = {}): AgentTaskSpec {
  return FakeDriver.spec({ agent: { agentId: 'codex', accountId: 'main' }, questions: false, ...overrides })
}

function nonceOf(params: Record<string, unknown>): string {
  const input = params.input as { text: string }[]
  return /turnNonce of this turn is ([0-9a-f]+)/.exec(input[0]!.text)![1]!
}

describe('CodexTaskDriver', () => {
  it('fails an API key login before any thread exists, and reports the auth method', async () => {
    const it_ = setup({ getAuthStatus: () => ({ authMethod: 'apikey', authToken: null, requiresOpenaiAuth: true }) })
    await it_.tasks.start(spec(), { taskId: 't1', env: { PATH: 'p', OPENAI_API_KEY: 'secret' } })
    await it_.tasks.whenEnded('t1')
    expect(it_.tasks.info('t1')).toMatchObject({ state: 'failed', outcome: { kind: 'failed', error: 'subscription-violation' }, nativeSessionId: null })
    expect(it_.server.sent('thread/start')).toEqual([])
    expect(it_.reports).toContain('Agent task t1: Codex 0.174.0, authMethod apikey')
    expect(it_.spawned).toEqual([{ command: 'C:\\Windows\\cmd.exe', args: ['/d', '/q', '/c', 'codex', 'app-server'], cwd: it_.directory }])
  })

  it('fails a provider without OpenAI sign-in as a subscription violation too', async () => {
    const it_ = setup({ getAuthStatus: () => ({ authMethod: null, authToken: null, requiresOpenaiAuth: false }) })
    await it_.tasks.start(spec(), { taskId: 't1', env: {} })
    await it_.tasks.whenEnded('t1')
    expect(it_.tasks.info('t1')?.outcome).toMatchObject({ kind: 'failed', error: 'subscription-violation' })
  })

  it('fails mcp-unavailable when jamat is not listed, after the thread got the server in its config', async () => {
    const it_ = setup({ 'mcpServerStatus/list': () => ({ data: [], nextCursor: null }) })
    await it_.tasks.start(spec({ questions: true }), { taskId: 't1', env: {} })
    await it_.tasks.whenEnded('t1')
    expect(it_.tasks.info('t1')?.outcome).toMatchObject({ kind: 'failed', error: 'mcp-unavailable', detail: 'jamat-mcp did not connect (not listed)' })
    expect(it_.server.sent('thread/start')[0]).toMatchObject({ approvalPolicy: 'untrusted', sandbox: 'workspace-write',
      config: { 'mcp_servers.jamat.command': 'jamat-mcp', 'mcp_servers.jamat.args': ['--task', 't1', '--tools', 'operator_ask'], 'mcp_servers.jamat.env': {} } })
    expect(it_.server.sent('turn/start')).toEqual([])
  })

  it('declines a command unasked under shell deny and turns the shell tool off', async () => {
    const it_ = setup()
    await it_.tasks.start(spec({ policy: { shell: 'deny', writes: 'none', approvals: 'ask' } }), { taskId: 't1', env: {} })
    await it_.turnStarted()
    expect(it_.server.sent('thread/start')[0]).toMatchObject({ sandbox: 'read-only', config: { 'features.shell_tool': false } })
    const answer = await it_.server.ask('item/commandExecution/requestApproval', { threadId: threadIdConst, turnId: 'turn-1', itemId: 'i1', command: 'svn up' })
    expect(answer).toEqual({ decision: 'decline' })
    expect(it_.tasks.info('t1')?.pending).toEqual([])
    await it_.tasks.cancelAll('consumer')
  })

  it('asks the person before a command under shell ask and passes the answer back', async () => {
    const it_ = setup()
    await it_.tasks.start(spec({ policy: { shell: 'ask', writes: 'any', approvals: 'ask' } }), { taskId: 't1', env: {} })
    await it_.turnStarted()
    const answer = it_.server.ask('item/commandExecution/requestApproval', { threadId: threadIdConst, turnId: 'turn-1', itemId: 'i1', command: 'svn up' })
    await it_.until(() => it_.tasks.info('t1')?.state === 'waiting-person')
    const pending = it_.tasks.info('t1')?.pending ?? []
    expect(pending).toEqual([expect.objectContaining({ kind: 'permission', tool: 'shell', summary: 'svn up' })])
    expect(it_.tasks.info('t1')?.state).toBe('waiting-person')
    await it_.tasks.command('t1', { kind: 'permission', requestId: pending[0]!.requestId, allow: true }, 'window')
    expect(await answer).toEqual({ decision: 'accept' })
    await it_.tasks.cancelAll('consumer')
  })

  it('accepts a patch inside the write path set and declines one outside it, by the paths of its item', async () => {
    const it_ = setup()
    const root = process.platform === 'win32' ? 'C:\\work' : '/work'
    await it_.tasks.start(spec({ policy: { shell: 'allow', writes: { paths: [join(root, 'src')] }, approvals: 'ask' } }), { taskId: 't1', env: {} })
    await it_.turnStarted()
    // The driver reads its stdout in order, so each item is known before the approval written after it.
    it_.server.notify('item/started', { threadId: threadIdConst, turnId: 'turn-1', item: { type: 'fileChange', id: 'p1', changes: [{ path: join(root, 'src', 'a.ts') }] } })
    it_.server.notify('item/started', { threadId: threadIdConst, turnId: 'turn-1', item: { type: 'fileChange', id: 'p2', changes: [{ path: join(root, 'src', 'b.ts') }, { path: join(root, 'other.ts') }] } })
    expect(await it_.server.ask('item/fileChange/requestApproval', { threadId: threadIdConst, turnId: 'turn-1', itemId: 'p1' })).toEqual({ decision: 'accept' })
    expect(await it_.server.ask('item/fileChange/requestApproval', { threadId: threadIdConst, turnId: 'turn-1', itemId: 'p2' })).toEqual({ decision: 'decline' })
    await it_.tasks.cancelAll('consumer')
  })

  it('checks move_path rename targets against the write path set', async () => {
    const it_ = setup()
    const root = process.platform === 'win32' ? 'C:\\work' : '/work'
    await it_.tasks.start(spec({ cwd: join(root, 'src'), policy: { shell: 'allow', writes: { paths: [join(root, 'src')] }, approvals: 'ask' } }), { taskId: 't1', env: {} })
    await it_.turnStarted()
    it_.server.notify('item/started', { threadId: threadIdConst, turnId: 'turn-1', item: { type: 'fileChange', id: 'm-null',
      changes: [{ path: join(root, 'src', 'a.ts'), kind: { type: 'update', move_path: null } }] } })
    it_.server.notify('item/started', { threadId: threadIdConst, turnId: 'turn-1', item: { type: 'fileChange', id: 'm-in',
      changes: [{ path: join(root, 'src', 'a.ts'), kind: { type: 'update', move_path: join(root, 'src', 'b.ts') } }] } })
    it_.server.notify('item/started', { threadId: threadIdConst, turnId: 'turn-1', item: { type: 'fileChange', id: 'm-out',
      changes: [{ path: join(root, 'src', 'a.ts'), kind: { type: 'update', move_path: join(root, 'outside.ts') } }] } })
    it_.server.notify('item/started', { threadId: threadIdConst, turnId: 'turn-1', item: { type: 'fileChange', id: 'm-rel',
      changes: [{ path: join(root, 'src', 'a.ts'), kind: { type: 'update', move_path: '../outside.ts' } }] } })
    expect(await it_.server.ask('item/fileChange/requestApproval', { threadId: threadIdConst, turnId: 'turn-1', itemId: 'm-null' })).toEqual({ decision: 'accept' })
    expect(await it_.server.ask('item/fileChange/requestApproval', { threadId: threadIdConst, turnId: 'turn-1', itemId: 'm-in' })).toEqual({ decision: 'accept' })
    expect(await it_.server.ask('item/fileChange/requestApproval', { threadId: threadIdConst, turnId: 'turn-1', itemId: 'm-out' })).toEqual({ decision: 'decline' })
    expect(await it_.server.ask('item/fileChange/requestApproval', { threadId: threadIdConst, turnId: 'turn-1', itemId: 'm-rel' })).toEqual({ decision: 'decline' })
    await it_.tasks.cancelAll('consumer')
  })

  it('accepts the call of its own Jamat tool and asks for another MCP tool', async () => {
    const it_ = setup()
    await it_.tasks.start(spec({ questions: true }), { taskId: 't1', env: {} })
    await it_.turnStarted()
    const own = await it_.server.ask('mcpServer/elicitation/request', { threadId: threadIdConst, serverName: 'jamat', mode: 'form', message: 'Allow?',
      _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: 'operator_ask', tool_params: { question: 'q' } }, requestedSchema: {} })
    expect(own).toEqual({ action: 'accept', content: {}, _meta: null })
    const foreign = it_.server.ask('mcpServer/elicitation/request', { threadId: threadIdConst, serverName: 'ologs', mode: 'form', message: 'Allow?',
      _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: 'get_profile', tool_params: { id: 1 } }, requestedSchema: {} })
    await it_.until(() => (it_.tasks.info('t1')?.pending.length ?? 0) > 0)
    const pending = it_.tasks.info('t1')?.pending ?? []
    expect(pending).toEqual([expect.objectContaining({ kind: 'permission', tool: 'mcp__ologs__get_profile' })])
    await it_.tasks.command('t1', { kind: 'permission', requestId: pending[0]!.requestId, allow: false }, 'window')
    expect(await foreign).toEqual({ action: 'decline', content: null, _meta: null })
    await it_.tasks.cancelAll('consumer')
  })

  it('completes when turn/completed carries output with this turn\'s nonce, with effort and a schema without $schema', async () => {
    const it_ = setup()
    await it_.tasks.start(spec({ result: { kind: 'summary' }, agent: { agentId: 'codex', accountId: 'main', effort: 'high', model: 'gpt-5.6-sol' } }),
      { taskId: 't1', env: {} })
    await it_.turnStarted()
    const turn = it_.server.sent('turn/start')[0]!
    expect(turn).toMatchObject({ threadId: threadIdConst, effort: 'high' })
    expect(turn.outputSchema).not.toHaveProperty('$schema')
    expect(it_.server.sent('thread/start')[0]).toMatchObject({ model: 'gpt-5.6-sol', cwd: spec().cwd })
    const text = JSON.stringify({ summary: 'merged', turnNonce: nonceOf(turn) })
    it_.server.notify('thread/tokenUsage/updated', { threadId: threadIdConst, turnId: 'turn-1', tokenUsage: { total: { inputTokens: 100, outputTokens: 20 } } })
    it_.server.notify('item/completed', { threadId: threadIdConst, turnId: 'turn-1', item: { type: 'agentMessage', id: 'm1', text } })
    it_.server.notify('turn/completed', { threadId: threadIdConst, turn: { id: 'turn-1', status: 'completed', error: null } })
    await it_.tasks.whenEnded('t1')
    expect(it_.tasks.info('t1')).toMatchObject({ state: 'completed', outcome: { kind: 'completed', result: { summary: 'merged' } },
      nativeSessionId: threadIdConst, cliVersion: '0.174.0' })
    const events = (await it_.tasks.read('t1', 0))?.events ?? []
    expect(events.filter((event) => event.kind !== 'state')).toEqual([expect.objectContaining({ kind: 'text', text }),
      expect.objectContaining({ kind: 'usage', inputTokens: 100, outputTokens: 20 })])
  })

  it('forks the parent thread by its id', async () => {
    const it_ = setup()
    await it_.tasks.start(spec({ conversation: { mode: 'fork', nativeSessionId: 'parent-thread' } }), { taskId: 't1', env: {} })
    await it_.turnStarted()
    expect(it_.server.sent('thread/fork')).toEqual([expect.objectContaining({ threadId: 'parent-thread' })])
    expect(it_.tasks.info('t1')?.nativeSessionId).toBe('thread-forked')
    await it_.tasks.cancelAll('consumer')
  })

  it('fails driver-incompatible on a line over 1 MiB', async () => {
    const it_ = setup()
    await it_.tasks.start(spec(), { taskId: 't1', env: {} })
    await it_.turnStarted()
    it_.server.stdout.write(Buffer.alloc(JsonRpcLines.lineBytesConst + 1, 0x61))
    await it_.tasks.whenEnded('t1')
    expect(it_.tasks.info('t1')?.outcome).toMatchObject({ kind: 'failed', error: 'driver-incompatible' })
  })

  it('fails driver-crashed with the stderr tail when the server exits during a turn', async () => {
    const it_ = setup()
    await it_.tasks.start(spec(), { taskId: 't1', env: {} })
    await it_.turnStarted()
    // Listeners run in the order they were added, so the driver holds the tail once this resolves.
    const read = once(it_.server.stderr, 'data')
    it_.server.stderr.write('panic: lost\n')
    await read
    it_.server.exit(3)
    await it_.tasks.whenEnded('t1')
    expect(it_.tasks.info('t1')?.outcome).toMatchObject({ kind: 'failed', error: 'driver-crashed', detail: 'The Codex app-server exited (3): panic: lost' })
  })

  it('maps a failed turn by its Codex error', async () => {
    const it_ = setup()
    await it_.tasks.start(spec(), { taskId: 't1', env: {} })
    await it_.turnStarted()
    it_.server.notify('turn/completed', { threadId: threadIdConst, turn: { id: 'turn-1', status: 'failed',
      error: { message: 'You have hit your usage limit', codexErrorInfo: 'usageLimitExceeded' } } })
    await it_.tasks.whenEnded('t1')
    expect(it_.tasks.info('t1')?.outcome).toMatchObject({ kind: 'failed', error: 'usage-limit', detail: 'Codex turn failed: You have hit your usage limit' })
  })
})
