import type { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { WorktreeAgentTasks } from '../../worktrees/worktreeAgentTasks'
import { AgentTaskResults } from '../agentTaskResults'
import { AgentTaskSpecCheck } from '../agentTaskSpecCheck'
import { AgentTasks } from '../agentTasks'
import { AgentTaskTools } from '../agentTaskTools'
import type { AgentTaskSpec } from '../agentTasksApi.types'
import { FakeDriver } from '../fixtures/fakeDriver'
import { AgentTaskStore } from '../records/agentTaskStore'
import { DriverRegister } from '../shared/driverRegister'
import { AntigravityAcp } from './antigravityAcp'
import { AntigravityPolicyHook, type AntigravityHookDecision, type AntigravityTaskPolicy } from './antigravityPolicyHook'
import { AntigravityTaskDriver } from './antigravityTaskDriver'

/** Settles each wait once its condition holds: checked at once, then after every answer the fake agy receives and every change of the facade. */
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

/** One line of the recorded `agy acp` probe (agy 1.5.25, 2026-12-05): an answer, a notification, a request, a hook decision, or the test's `result_submit`. */
type FixtureLine = { answer: string; result: unknown } | { send: unknown } | { ask: { id: string; method: string; params: unknown } }
  | { decide: AntigravityHookDecision } | { submit: true }

const fixture: FixtureLine[] = readFileSync(join(import.meta.dirname, 'fixtures', 'acpSession.jsonl'), 'utf8')
  .split('\n').filter((line) => line.trim() !== '').map((line) => JSON.parse(line) as FixtureLine)
const recordedSessionConst = (fixture.find((line) => 'answer' in line && line.answer === 'session/new') as { result: { sessionId: string } }).result.sessionId
const recordedForkSessionConst = (fixture.find((line) => 'answer' in line && line.answer === 'session/fork') as { result: { sessionId: string } }).result.sessionId

/** What the test does for the scripted agy: the model's `result_submit`, and hearing of each answer of the client. */
interface FakeAgyScript {
  submit(prompt: string): Promise<void>
  answered(): void
  onRequest?(method: string, respond: (result: unknown) => void, params: Record<string, unknown>, submit: (prompt: string) => Promise<void>,
    reject?: (code: number, message: string) => void): boolean
}

/** A child whose stdio is a scripted agy: the ACP probe replayed. */
class FakeAgy extends EventEmitter {
  static nextPid = 80_000
  readonly stdin: PassThrough
  readonly stdout: PassThrough
  readonly stderr: PassThrough
  readonly pid: number
  readonly args: readonly string[]
  readonly env: Readonly<Record<string, string | undefined>>
  exitCode: number | null
  signalCode: NodeJS.Signals | null
  readonly requests: { method: string; params: Record<string, unknown> }[]
  /** What the client answered each request of agy, in order. */
  readonly answered: unknown[]
  private readonly script: FakeAgyScript
  private readonly waiting: ((result: unknown) => void)[]
  private pending: string

  constructor(args: readonly string[], env: Readonly<Record<string, string | undefined>>, script: FakeAgyScript) {
    super()
    this.args = args
    this.env = env
    this.script = script
    this.stdin = new PassThrough()
    this.stdout = new PassThrough()
    this.stderr = new PassThrough()
    this.pid = FakeAgy.nextPid++
    this.exitCode = null
    this.signalCode = null
    this.requests = []
    this.answered = []
    this.waiting = []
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

  private receive(text: string): void {
    this.pending += text
    for (let newline = this.pending.indexOf('\n'); newline !== -1; newline = this.pending.indexOf('\n')) {
      const message = JSON.parse(this.pending.slice(0, newline)) as { id?: number | string; method?: string; params?: Record<string, unknown>; result?: unknown }
      this.pending = this.pending.slice(newline + 1)
      if (message.method === undefined) {
        this.answered.push(message.result)
        this.script.answered()
        this.waiting.shift()?.(message.result)
      } else if (message.id !== undefined) {
        this.requests.push({ method: message.method, params: message.params ?? {} })
        this.script.answered()
        void this.answer(message.id, message.method, message.params ?? {})
      } else {
        this.requests.push({ method: message.method, params: message.params ?? {} })
        this.script.answered()
      }
    }
  }

  private async answer(id: number | string, method: string, params: Record<string, unknown>): Promise<void> {
    if (this.script.onRequest?.(method, (result) => this.write(id, result), params, (prompt) => this.script.submit(prompt),
      (code, message) => this.writeError(id, code, message)) === true) return
    if (method === 'session/prompt') {
      const prompt = (params.prompt as { text: string }[])[0]!.text
      for (const line of fixture) {
        if ('answer' in line && line.answer !== 'session/prompt') continue
        if ('send' in line) this.stdout.write(`${JSON.stringify(line.send)}\n`)
        else if ('decide' in line) this.recordDecision(line.decide)
        else if ('ask' in line) await new Promise((resolve) => {
          this.waiting.push(resolve)
          this.stdout.write(`${JSON.stringify(line.ask)}\n`)
        })
        else if ('submit' in line) await this.script.submit(prompt)
        else this.write(id, line.result)
      }
      return
    }
    const recorded = fixture.find((line) => 'answer' in line && line.answer === method) as { result: unknown } | undefined
    this.write(id, recorded?.result ?? {})
  }

  private write(id: number | string, result: unknown): void {
    this.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`)
  }

  private writeError(id: number | string, code: number, message: string): void {
    this.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } })}\n`)
  }

  recordDecision(decision: AntigravityHookDecision): void {
    const policyFile = this.env[AntigravityPolicyHook.policyVariableConst]
    if (policyFile === undefined) return
    const policy = JSON.parse(readFileSync(policyFile, 'utf8')) as AntigravityTaskPolicy
    appendFileSync(policy.decisionLog, `${JSON.stringify(decision)}\n`, 'utf8')
  }
}

function setup(options: {
  loadTimeoutMilliseconds?: number
  forkTimeoutMilliseconds?: number
  onRequest?: FakeAgyScript['onRequest']
  hookReady?: boolean
  hookPrepare?: () => Promise<boolean>
  storeHome?: () => string
} = {}): {
  tasks: AgentTasks; driver: AntigravityTaskDriver; directory: string; geminiDir: string; storeDir: string
  agents: FakeAgy[]; submitted: string[]; until(ready: () => boolean): Promise<void>
} {
  const directory = mkdtempSync(join(tmpdir(), 'agy-task-'))
  const tasksDir = join(directory, 'tasks')
  const geminiDir = join(tasksDir, AntigravityTaskDriver.geminiDirectoryNameConst)
  const storeDir = join(directory, 'store', 'antigravity-cli')
  const watch = new Watch()
  const agents: FakeAgy[] = []
  const submitted: string[] = []
  const results = new AgentTaskResults()
  results.register('summary', z.object({ summary: z.string() }))
  let tools: AgentTaskTools | null = null
  let tasks: AgentTasks | null = null
  const script: FakeAgyScript = {
    answered: () => watch.check(),
    onRequest: options.onRequest,
    /** What `jamat-mcp` does for the model's `result_submit`: the call through the tool endpoint with the task token. */
    submit: async (prompt: string) => {
      const nonce = /turnNonce of this turn, ([0-9a-f]+),/.exec(prompt)?.[1] ?? 'none'
      const answer = await tools!.call({ taskId: 't1', token: tasks!.toolHolder('t1')!.token, tool: 'result_submit', input: { summary: 'resolved', turnNonce: nonce } })
      submitted.push(answer.text)
    },
  }
  const spawnImpl = ((_command: string, args: readonly string[], spawnOptions?: { env?: Record<string, string | undefined> }) => {
    const agent = new FakeAgy(args, spawnOptions?.env ?? {}, script)
    agents.push(agent)
    return agent
  }) as unknown as typeof spawn
  let ready = options.hookReady ?? true
  const baseHook = new AntigravityPolicyHook({
    directory: geminiDir,
    storeHome: options.storeHome ?? (() => storeDir),
    node: () => ({ ok: true, command: process.execPath }),
    report: () => undefined,
  })
  const hook = {
    get ready() { return ready && baseHook.launchArgs() !== null },
    prepare: async () => {
      ready = options.hookPrepare ? await options.hookPrepare() : ready
      return ready && baseHook.launchArgs() !== null
    },
    launchArgs: () => baseHook.launchArgs(),
    writePolicy: (taskDir: string, policy: AntigravityTaskPolicy) => baseHook.writePolicy(taskDir, policy),
  } as unknown as AntigravityPolicyHook
  const driver = new AntigravityTaskDriver({ register: new DriverRegister(join(directory, DriverRegister.fileNameConst), () => undefined),
    environment: {}, directory: tasksDir, antigravityStore: options.storeHome ?? (() => storeDir),
    node: () => ({ ok: true, command: process.execPath }), hook,
    report: () => undefined, spawn: spawnImpl, loadTimeoutMilliseconds: options.loadTimeoutMilliseconds,
    forkTimeoutMilliseconds: options.forkTimeoutMilliseconds,
    command: async () => ({ path: 'agy.exe', command: 'agy.exe', prefixArgs: [] }) })
  tasks = new AgentTasks({ drivers: { of: (agentId) => agentId === 'antigravity' ? driver : null }, results,
    store: new AgentTaskStore(tasksDir, () => undefined), jamatMcp: FakeDriver.jamatMcp,
    onChanged: () => watch.check(), report: () => undefined })
  tools = new AgentTaskTools({ tasks, decisions: { conflictDecide: async () => ({ ok: false, detail: 'none' }) }, terminalLive: () => false })
  return { tasks, driver, directory: tasksDir, geminiDir, storeDir, agents, submitted, until: (readyCheck) => watch.until(readyCheck) }
}

function spec(overrides: Partial<AgentTaskSpec> = {}): AgentTaskSpec {
  return FakeDriver.spec({ agent: { agentId: 'antigravity', accountId: 'main' }, ...overrides })
}

describe('AntigravityTaskDriver', () => {
  it('refuses shell deny, writes none and a write path set when the hook is not ready', async () => {
    const it_ = setup({ hookReady: false })
    expect(await it_.tasks.start(spec({ policy: { shell: 'deny', writes: 'any', approvals: 'ask' } }), { taskId: 't1', env: {} }))
      .toEqual({ ok: false, code: 'policy-unenforceable', detail: 'The antigravity driver cannot deny shell commands' })
    for (const writes of ['none', { paths: [spec().cwd] }] as const) {
      const refused = await it_.tasks.start(spec({ policy: { shell: 'ask', writes, approvals: 'ask' } }), { taskId: 't1', env: {} })
      expect(refused).toMatchObject({ ok: false, code: 'policy-unenforceable', detail: expect.stringContaining('file writes') })
    }
    expect(it_.agents).toEqual([])
    expect(it_.tasks.list()).toEqual([])
  })

  it('reports enforced capabilities when the hook is ready and accepts a merger spec, and falls back when not ready', async () => {
    const readyRun = setup({ hookReady: true })
    expect(readyRun.driver.capabilities.enforces).toEqual({ shellDeny: true, shellAsk: true, writesNone: true, writePaths: true })
    const mergerSpec = spec({
      kind: 'svn-merger',
      policy: { shell: 'deny', writes: { paths: [join(spec().cwd, 'a.ts')] }, approvals: 'ask' },
      tools: ['conflict_decide'],
    })
    expect(AgentTaskSpecCheck.problemOf(mergerSpec, readyRun.driver.capabilities)).toBeNull()

    const unreadyRun = setup({ hookReady: false })
    expect(unreadyRun.driver.capabilities.enforces).toEqual({ shellDeny: false, shellAsk: true, writesNone: false, writePaths: false })
    expect(AgentTaskSpecCheck.problemOf(mergerSpec, unreadyRun.driver.capabilities))
      .toEqual({ error: 'policy-unenforceable', detail: 'The antigravity driver cannot deny shell commands' })

    const { agent: _agent, conversation: _conversation, ...draft } = mergerSpec
    const proposal = await WorktreeAgentTasks.propose(
      {
        sessionId: 's1', kind: 'agent', title: '015 - agy', createdAt: 0, life: 'ended', binding: null,
        directory: { mode: 'adHoc', path: mergerSpec.cwd },
        agent: { agentId: 'antigravity', launchMode: 'new', nativeSessionId: 'agy-1', nativeSessionIdSource: 'antigravity-statusline' },
      },
      draft,
      {
        capabilitiesOf: (agentId) => agentId === 'antigravity' ? unreadyRun.driver.capabilities : FakeDriver.allCapabilitiesConst,
        effortFor: () => undefined,
        yoloFor: () => false,
        fallbacks: async () => [{ agentId: 'claude', accountId: 'second' }, { agentId: 'codex', accountId: 'third' }],
      },
    )
    expect(proposal).toEqual({ ok: true, value: { agent: { agentId: 'claude', accountId: 'second' }, conversation: { mode: 'new' } } })
  })

  it('refuses a restricted spec in availability when prepare now fails and spawns no process', async () => {
    const it_ = setup({ hookReady: true, hookPrepare: async () => false })
    const refused = await it_.tasks.start(spec({ policy: { shell: 'deny', writes: 'none', approvals: 'ask' } }), { taskId: 't1', env: {} })
    expect(refused).toEqual({ ok: false, code: 'policy-unenforceable', detail: 'The Jamat policy hook for agy is not ready' })
    expect(it_.agents).toEqual([])
    expect(it_.tasks.list()).toEqual([])
  })

  it('runs the recorded ACP probe: native id from session/new, a run_command permission the person rejects, result_submit completing', async () => {
    const it_ = setup()
    const readableDir = join(it_.directory, 'briefs')
    await it_.tasks.start(spec({ questions: false, readableDirs: [readableDir], result: { kind: 'summary' },
      agent: { agentId: 'antigravity', accountId: 'main', effort: 'high', model: 'gemini-4-neon-high' } }),
      { taskId: 't1', env: { PATH: 'p', GEMINI_API_KEY: 'secret' } })
    // agy asks the permission inside its prompt, after every request before it.
    await it_.until(() => (it_.tasks.info('t1')?.pending.length ?? 0) > 0)
    const agy = it_.agents[0]!
    expect(agy.args).toEqual(['acp', '--gemini-dir', it_.geminiDir, '--app-data-dir', relative(it_.geminiDir, it_.storeDir)])
    const policyFile = agy.env[AntigravityPolicyHook.policyVariableConst]
    expect(policyFile).toBe(join(it_.directory, 't1', AntigravityPolicyHook.policyFileNameConst))
    expect(JSON.parse(readFileSync(policyFile!, 'utf8'))).toEqual({
      shell: 'allow',
      writes: 'any',
      cwd: spec().cwd,
      readableDirs: [readableDir],
      decisionLog: join(it_.directory, 't1', AntigravityPolicyHook.decisionsFileNameConst),
    })
    expect(it_.tasks.info('t1')).toMatchObject({ nativeSessionId: recordedSessionConst, cliVersion: '1.5.25' })
    expect(agy.requests.map((request) => request.method)).toEqual(['initialize', 'session/new', 'session/set_model', 'session/set_config_option', 'session/prompt'])
    expect(agy.requests[1]!.params).toEqual({ cwd: spec().cwd, mcpServers: [{ name: 'jamat', command: 'jamat-mcp', args: ['--task', 't1', '--tools', 'result_submit'], env: [] }] })
    expect(agy.requests[3]!.params).toEqual({ sessionId: recordedSessionConst, configId: 'thought_level', value: 'high' })
    const pending = it_.tasks.info('t1')?.pending ?? []
    expect(pending).toEqual([expect.objectContaining({ kind: 'permission', tool: 'run_command', summary: 'svn --version --quiet' })])
    await it_.tasks.command('t1', { kind: 'permission', requestId: pending[0]!.requestId, allow: false }, 'window')
    await it_.tasks.whenEnded('t1')
    expect(agy.answered).toEqual([{ outcome: { outcome: 'selected', optionId: 'deny' } }, { outcome: { outcome: 'selected', optionId: 'allow' } }])
    expect(it_.submitted).toEqual([AgentTaskTools.submittedTextConst])
    expect(it_.tasks.info('t1')).toMatchObject({ state: 'completed', outcome: { kind: 'completed', result: { summary: 'resolved' } } })
    const events = (await it_.tasks.read('t1', 0))?.events ?? []
    expect(events.filter((event) => event.kind === 'tool').map((event) => event.kind === 'tool' ? `${event.tool}:${event.status}` : ''))
      .toEqual(['run_command:started', 'run_command:failed', 'mcp_jamat_result_submit:started', 'mcp_jamat_result_submit:done'])
    expect(events.some((event) => event.kind === 'thinking')).toBe(true)
    expect(events.some((event) => event.kind === 'usage' && event.inputTokens === 25362)).toBe(true)
  })

  it('answers each permission by the policy: jamat tools by the allow-list, commands by the shell rule, edits by the write rule', () => {
    const policy = { shell: 'allow', writes: 'any', approvals: 'ask' } as const
    expect(AntigravityAcp.ruleOf(policy, ['operator_ask'], { name: 'mcp_jamat_operator_ask', kind: 'other' })).toBe('allow')
    expect(AntigravityAcp.ruleOf(policy, ['operator_ask'], { name: 'mcp_jamat_conflict_decide', kind: 'other' })).toBe('reject')
    expect(AntigravityAcp.ruleOf(policy, ['result_submit'], { name: 'call_mcp_tool', kind: 'other', rawInput: { ServerName: 'jamat', ToolName: 'result_submit', Arguments: {} } })).toBe('allow')
    expect(AntigravityAcp.ruleOf(policy, ['result_submit'], { name: 'call_mcp_tool', kind: 'other', rawInput: { ServerName: 'jamat', ToolName: 'conflict_decide', Arguments: {} } })).toBe('reject')
    expect(AntigravityAcp.ruleOf(policy, ['result_submit'], { name: 'call_mcp_tool', kind: 'other', rawInput: { ServerName: 'ologs', ToolName: 'result_submit', Arguments: {} } })).toBe('ask')
    expect(AntigravityAcp.ruleOf(policy, ['result_submit'], { name: 'call_mcp_tool', kind: 'other', rawInput: { ToolName: 'result_submit' } })).toBe('ask')
    expect(AntigravityAcp.ruleOf(policy, ['result_submit'], { name: 'call_mcp_tool', kind: 'other' })).toBe('ask')
    expect(AntigravityAcp.ruleOf(policy, [], { name: 'run_command', kind: 'execute' })).toBe('ask')
    expect(AntigravityAcp.ruleOf({ ...policy, shell: 'deny' }, [], { name: 'run_command', kind: 'execute' })).toBe('reject')
    expect(AntigravityAcp.ruleOf(policy, [], { name: 'write_file', kind: 'edit' })).toBe('allow')
    expect(AntigravityAcp.ruleOf({ ...policy, writes: 'none' }, [], { name: 'write_file', kind: 'edit' })).toBe('reject')
    const workspace = join(tmpdir(), 'agy-rule-workspace')
    const allowed = join(workspace, 'a.ts')
    const outside = join(workspace, 'b.ts')
    const pathPolicy = { ...policy, writes: { paths: [allowed] } }
    expect(AntigravityAcp.ruleOf(pathPolicy, [], { name: 'edit_file', kind: 'edit', rawInput: { Path: allowed } }, workspace)).toBe('allow')
    expect(AntigravityAcp.ruleOf(pathPolicy, [], { name: 'edit_file', kind: 'edit', rawInput: { path: 'a.ts' } }, workspace)).toBe('allow')
    expect(AntigravityAcp.ruleOf(pathPolicy, [], { name: 'write_file', kind: 'other', args: { file_path: allowed } }, workspace)).toBe('allow')
    expect(AntigravityAcp.ruleOf(pathPolicy, [], { name: 'edit_file', kind: 'edit', locations: [{ path: allowed }] }, workspace)).toBe('allow')
    expect(AntigravityAcp.ruleOf(pathPolicy, [], { name: 'edit_file', kind: 'edit', rawInput: { Path: outside } }, workspace)).toBe('reject')
    expect(AntigravityAcp.ruleOf(pathPolicy, [], { name: 'edit_file', kind: 'edit', rawInput: { Path: `${allowed}.bak` } }, workspace)).toBe('reject')
    expect(AntigravityAcp.ruleOf(pathPolicy, [], { name: 'edit_file', kind: 'edit', locations: [{ path: allowed }, { path: outside }] }, workspace)).toBe('reject')
    expect(AntigravityAcp.ruleOf(pathPolicy, [], { name: 'edit_file', kind: 'edit' }, workspace)).toBe('reject')
    expect(AntigravityAcp.ruleOf(pathPolicy, [], { name: 'edit_file', kind: 'edit', rawInput: { Path: allowed } })).toBe('reject')
    expect(AntigravityAcp.ruleOf(policy, [], { name: 'mcp_ologs_get_profile', kind: 'other' })).toBe('ask')
  })

  it('reports shellDeny and write rules false while the hook is not ready', () => {
    const it_ = setup({ hookReady: false })
    expect(it_.driver.capabilities.enforces).toEqual({ shellDeny: false, shellAsk: true, writesNone: false, writePaths: false })
  })

  it('aborts a stalled session/load when cancelled during resume and sends no session/prompt', async () => {
    const it_ = setup({ onRequest: (method) => method === 'session/load' })
    await it_.tasks.start(spec({ questions: false, conversation: { mode: 'resume', nativeSessionId: 'prev-1' } }), { taskId: 't1', env: {} })
    await it_.until(() => it_.agents[0]?.requests.some((request) => request.method === 'session/load') === true)
    await it_.tasks.cancelAll('account-switch', 'antigravity')
    expect(it_.tasks.info('t1')).toMatchObject({ state: 'cancelled', outcome: { kind: 'cancelled', by: 'account-switch' } })
    expect(it_.agents[0]!.requests.map((request) => request.method)).toEqual(['initialize', 'session/load'])
  })

  it('times out a stalled session/load after its finite limit', async () => {
    const it_ = setup({ loadTimeoutMilliseconds: 30, onRequest: (method) => method === 'session/load' })
    await it_.tasks.start(spec({ questions: false, conversation: { mode: 'resume', nativeSessionId: 'prev-1' } }), { taskId: 't1', env: {} })
    await it_.tasks.whenEnded('t1')
    expect(it_.tasks.info('t1')).toMatchObject({ state: 'failed', outcome: { kind: 'failed', error: 'driver-crashed', detail: expect.stringContaining('session/load got no answer within 30 ms') } })
    expect(it_.agents[0]!.requests.map((request) => request.method)).toEqual(['initialize', 'session/load'])
  })

  it('skips configure and session/prompt when cancelled before open finishes', async () => {
    let seenNew: (respond: (result: unknown) => void) => void = () => undefined
    const gotNew = new Promise<(result: unknown) => void>((resolve) => { seenNew = resolve })
    const it_ = setup({
      onRequest: (method, respond) => {
        if (method !== 'session/new') return false
        seenNew(respond)
        return true
      },
    })
    await it_.tasks.start(spec({ questions: false, agent: { agentId: 'antigravity', accountId: 'main', effort: 'high' } }), { taskId: 't1', env: {} })
    const answerNew = await gotNew
    const cancelling = it_.tasks.command('t1', { kind: 'cancel' }, 'window')
    answerNew({ sessionId: recordedSessionConst })
    expect(await cancelling).toEqual({ ok: true, value: { state: 'cancelled' } })
    expect(it_.agents[0]!.requests.map((request) => request.method)).toEqual(['initialize', 'session/new'])
  })

  it('allows the task own Jamat tool routed through call_mcp_tool without asking, while another MCP server still asks', async () => {
    const it_ = setup({
      onRequest: (method, respond, params, submit) => {
        if (method !== 'session/prompt') return false
        const agy = it_.agents[0]!
        const prompt = (params.prompt as { text: string }[])[0]!.text
        const ask = (id: string, rawInput: Record<string, unknown>) => agy.stdout.write(`${JSON.stringify({
          jsonrpc: '2.0', id, method: 'session/request_permission',
          params: {
            sessionId: recordedSessionConst,
            toolCall: { sessionUpdate: 'tool_call', toolCallId: `call_${id}`, name: 'call_mcp_tool', kind: 'other', title: `MCP Tool ${String(rawInput.ToolName)}`, rawInput },
            options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }],
          },
        })}\n`)
        ask('10', { ServerName: 'jamat', ToolName: 'result_submit', Arguments: { summary: 'ok' } })
        ask('11', { ServerName: 'ologs', ToolName: 'result_submit', Arguments: {} })
        void it_.until(() => agy.answered.length >= 2).then(async () => {
          await submit(prompt)
          respond({ stopReason: 'end_turn' })
        })
        return true
      },
    })
    await it_.tasks.start(spec({ questions: false, result: { kind: 'summary' } }), { taskId: 't1', env: {} })
    await it_.until(() => (it_.tasks.info('t1')?.pending.length ?? 0) === 1)
    const agy = it_.agents[0]!
    expect(agy.answered).toEqual([{ outcome: { outcome: 'selected', optionId: 'allow' } }])
    const pending = it_.tasks.info('t1')?.pending ?? []
    expect(pending).toEqual([expect.objectContaining({ kind: 'permission', tool: 'call_mcp_tool', summary: 'MCP Tool result_submit' })])
    await it_.tasks.command('t1', { kind: 'permission', requestId: pending[0]!.requestId, allow: false }, 'window')
    await it_.tasks.whenEnded('t1')
    expect(agy.answered).toEqual([{ outcome: { outcome: 'selected', optionId: 'allow' } }, { outcome: { outcome: 'selected', optionId: 'deny' } }])
    expect(it_.tasks.info('t1')).toMatchObject({ state: 'completed', outcome: { kind: 'completed', result: { summary: 'resolved' } } })
  })

  it('passes a completed write_file whose toolCallId is logged and allows a line written after in_progress before completion', async () => {
    const it_ = setup({
      onRequest: (method, respond, params, submit) => {
        if (method !== 'session/prompt') return false
        const agy = it_.agents[0]!
        const prompt = (params.prompt as { text: string }[])[0]!.text
        const send = (update: Record<string, unknown>) => agy.stdout.write(`${JSON.stringify({
          jsonrpc: '2.0', method: 'session/update', params: { sessionId: recordedSessionConst, update },
        })}\n`)
        send({ sessionUpdate: 'tool_call', toolCallId: 'call_write_1', name: 'write_file', status: 'in_progress', kind: 'edit', rawInput: { Path: 'a.txt' } })
        // Line lands after in_progress but before completed: check runs at completion and passes.
        agy.recordDecision({ id: 'call_write_1', tool: 'write_file', decision: 'allow' })
        send({ sessionUpdate: 'tool_call_update', toolCallId: 'call_write_1', name: 'write_file', status: 'completed', kind: 'edit', rawOutput: 'ok' })
        void submit(prompt).then(() => respond({ stopReason: 'end_turn' }))
        return true
      },
    })
    await it_.tasks.start(spec({ questions: false, result: { kind: 'summary' } }), { taskId: 't1', env: {} })
    await it_.tasks.whenEnded('t1')
    expect(it_.tasks.info('t1')).toMatchObject({ state: 'completed', outcome: { kind: 'completed', result: { summary: 'resolved' } } })
  })

  it('fails with policy-unenforceable and stops the process when a completed or failed tool call has no decision line', async () => {
    for (const status of ['completed', 'failed'] as const) {
      const it_ = setup({
        onRequest: (method, respond, params, submit) => {
          if (method !== 'session/prompt') return false
          const agy = it_.agents[0]!
          const prompt = (params.prompt as { text: string }[])[0]!.text
          agy.recordDecision({ id: 'call_other', tool: 'read_file', decision: 'allow' })
          agy.stdout.write(`${JSON.stringify({
            jsonrpc: '2.0', method: 'session/update',
            params: { sessionId: recordedSessionConst, update: { sessionUpdate: 'tool_call_update', toolCallId: 'call_undecided', name: 'run_command', status, kind: 'execute' } },
          })}\n`)
          void submit(prompt).then(() => respond({ stopReason: 'end_turn' }))
          return true
        },
      })
      await it_.tasks.start(spec({ questions: false, result: { kind: 'summary' } }), { taskId: 't1', env: {} })
      await it_.tasks.whenEnded('t1')
      expect(it_.tasks.info('t1')).toMatchObject({
        state: 'failed',
        outcome: { kind: 'failed', error: 'policy-unenforceable', detail: 'agy ran run_command without a Jamat policy decision; the task was stopped' },
      })
      if (it_.agents[0]!.exitCode === null) await new Promise((resolve) => it_.agents[0]!.once('exit', resolve))
      expect(it_.agents[0]!.exitCode).not.toBeNull()
    }
  })

  it('fails with policy-unenforceable when the decision log is unreadable', async () => {
    const it_ = setup({
      onRequest: (method, respond) => {
        if (method !== 'session/prompt') return false
        const agy = it_.agents[0]!
        // Put a directory at the decision log path so readFile fails with EISDIR.
        mkdirSync(join(it_.directory, 't1', AntigravityPolicyHook.decisionsFileNameConst), { recursive: true })
        agy.stdout.write(`${JSON.stringify({
          jsonrpc: '2.0', method: 'session/update',
          params: { sessionId: recordedSessionConst, update: { sessionUpdate: 'tool_call_update', toolCallId: 'call_unreadable', name: 'write_file', status: 'completed', kind: 'edit' } },
        })}\n`)
        respond({ stopReason: 'end_turn' })
        return true
      },
    })
    await it_.tasks.start(spec({ questions: false }), { taskId: 't1', env: {} })
    await it_.tasks.whenEnded('t1')
    expect(it_.tasks.info('t1')).toMatchObject({
      state: 'failed',
      outcome: { kind: 'failed', error: 'policy-unenforceable', detail: expect.stringContaining('write_file') },
    })
    if (it_.agents[0]!.exitCode === null) await new Promise((resolve) => it_.agents[0]!.once('exit', resolve))
    expect(it_.agents[0]!.exitCode).not.toBeNull()
  })

  it('allows edit_file permission requests inside writes.paths and rejects ones outside without prompting the person', async () => {
    const allowedFile = join(spec().cwd, 'allowed.ts')
    const outsideFile = join(spec().cwd, 'outside.ts')
    const it_ = setup({
      onRequest: (method, respond, params, submit) => {
        if (method !== 'session/prompt') return false
        const agy = it_.agents[0]!
        const prompt = (params.prompt as { text: string }[])[0]!.text
        const askEdit = (id: string, target: string) => {
          agy.recordDecision({ id: `call_${id}`, tool: 'edit_file', decision: target === allowedFile ? 'allow' : 'deny' })
          agy.stdout.write(`${JSON.stringify({
            jsonrpc: '2.0', id, method: 'session/request_permission',
            params: {
              sessionId: recordedSessionConst,
              toolCall: { sessionUpdate: 'tool_call', toolCallId: `call_${id}`, name: 'edit_file', kind: 'edit', title: target, rawInput: { Path: target } },
              options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }],
            },
          })}\n`)
        }
        askEdit('20', allowedFile)
        askEdit('21', outsideFile)
        void it_.until(() => agy.answered.length >= 2).then(async () => {
          agy.stdout.write(`${JSON.stringify({
            jsonrpc: '2.0', method: 'session/update',
            params: { sessionId: recordedSessionConst, update: { sessionUpdate: 'tool_call_update', toolCallId: 'call_20', name: 'edit_file', status: 'completed', kind: 'edit', rawOutput: 'ok' } },
          })}\n`)
          agy.stdout.write(`${JSON.stringify({
            jsonrpc: '2.0', method: 'session/update',
            params: { sessionId: recordedSessionConst, update: { sessionUpdate: 'tool_call_update', toolCallId: 'call_21', name: 'edit_file', status: 'failed', kind: 'edit', rawOutput: 'denied' } },
          })}\n`)
          await submit(prompt)
          respond({ stopReason: 'end_turn' })
        })
        return true
      },
    })
    await it_.tasks.start(spec({
      questions: false,
      result: { kind: 'summary' },
      policy: { shell: 'deny', writes: { paths: [allowedFile] }, approvals: 'ask' },
    }), { taskId: 't1', env: {} })
    await it_.tasks.whenEnded('t1')
    expect(it_.agents[0]!.answered).toEqual([
      { outcome: { outcome: 'selected', optionId: 'allow' } },
      { outcome: { outcome: 'selected', optionId: 'deny' } },
    ])
    expect(it_.tasks.info('t1')).toMatchObject({ state: 'completed', outcome: { kind: 'completed', result: { summary: 'resolved' } } })
  })

  it('skips decision check for an output-less failed sibling canceled after a rejected permission, while still catching executed calls', async () => {
    const it_ = setup({
      onRequest: (method, respond, params, submit) => {
        if (method !== 'session/prompt') return false
        const agy = it_.agents[0]!
        const prompt = (params.prompt as { text: string }[])[0]!.text
        agy.recordDecision({ id: 'call_denied', tool: 'run_command', decision: 'force_ask' })
        agy.stdout.write(`${JSON.stringify({
          jsonrpc: '2.0', id: '30', method: 'session/request_permission',
          params: {
            sessionId: recordedSessionConst,
            toolCall: { sessionUpdate: 'tool_call', toolCallId: 'call_denied', name: 'run_command', kind: 'execute', title: 'dir', rawInput: { CommandLine: 'dir' } },
            options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }],
          },
        })}\n`)
        void it_.until(() => agy.answered.length >= 1).then(async () => {
          agy.stdout.write(`${JSON.stringify({
            jsonrpc: '2.0', method: 'session/update',
            params: { sessionId: recordedSessionConst, update: { sessionUpdate: 'tool_call_update', toolCallId: 'call_denied', name: 'run_command', status: 'failed', kind: 'execute', rawOutput: 'user denied permission' } },
          })}\n`)
          agy.stdout.write(`${JSON.stringify({
            jsonrpc: '2.0', method: 'session/update',
            params: { sessionId: recordedSessionConst, update: { sessionUpdate: 'tool_call_update', toolCallId: 'call_canceled_sibling', name: 'edit_file', status: 'failed', kind: 'edit', rawInput: { Path: 'a.ts' } } },
          })}\n`)
          agy.stdout.write(`${JSON.stringify({
            jsonrpc: '2.0', method: 'session/update',
            params: { sessionId: recordedSessionConst, update: { sessionUpdate: 'tool_call_update', toolCallId: 'call_canceled_sibling_msg', name: 'run_command', status: 'failed', kind: 'execute', rawOutput: { error: 'Tool call cancelled' } } },
          })}\n`)
          await submit(prompt)
          respond({ stopReason: 'end_turn' })
        })
        return true
      },
    })
    await it_.tasks.start(spec({
      questions: false,
      result: { kind: 'summary' },
      policy: { shell: 'deny', writes: 'any', approvals: 'ask' },
    }), { taskId: 't1', env: {} })
    await it_.tasks.whenEnded('t1')
    expect(it_.tasks.info('t1')).toMatchObject({ state: 'completed', outcome: { kind: 'completed', result: { summary: 'resolved' } } })

    const leaked = setup({
      onRequest: (method, respond) => {
        if (method !== 'session/prompt') return false
        const agy = leaked.agents[0]!
        agy.recordDecision({ id: 'call_denied', tool: 'run_command', decision: 'force_ask' })
        agy.stdout.write(`${JSON.stringify({
          jsonrpc: '2.0', id: '31', method: 'session/request_permission',
          params: {
            sessionId: recordedSessionConst,
            toolCall: { sessionUpdate: 'tool_call', toolCallId: 'call_denied', name: 'run_command', kind: 'execute', title: 'dir', rawInput: { CommandLine: 'dir' } },
            options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }],
          },
        })}\n`)
        void leaked.until(() => agy.answered.length >= 1).then(() => {
          agy.stdout.write(`${JSON.stringify({
            jsonrpc: '2.0', method: 'session/update',
            params: { sessionId: recordedSessionConst, update: { sessionUpdate: 'tool_call_update', toolCallId: 'call_leaked', name: 'edit_file', status: 'failed', kind: 'edit', rawOutput: 'disk error' } },
          })}\n`)
          respond({ stopReason: 'end_turn' })
        })
        return true
      },
    })
    await leaked.tasks.start(spec({ questions: false, policy: { shell: 'deny', writes: 'any', approvals: 'ask' } }), { taskId: 't1', env: {} })
    await leaked.tasks.whenEnded('t1')
    expect(leaked.tasks.info('t1')).toMatchObject({
      state: 'failed',
      outcome: { kind: 'failed', error: 'policy-unenforceable', detail: 'agy ran edit_file without a Jamat policy decision; the task was stopped' },
    })
  })

  it('forks a conversation via session/fork with the jamat MCP server, then configures model and effort before prompting', async () => {
    const it_ = setup({
      onRequest: (method, respond, params, submit) => {
        if (method !== 'session/prompt') return false
        const prompt = (params.prompt as { text: string }[])[0]!.text
        void submit(prompt).then(() => respond({ stopReason: 'end_turn' }))
        return true
      },
    })
    await it_.tasks.start(spec({
      questions: false,
      result: { kind: 'summary' },
      conversation: { mode: 'fork', nativeSessionId: 'parent-conv-1' },
      agent: { agentId: 'antigravity', accountId: 'main', model: 'gemini-4-neon-high', effort: 'xhigh' },
    }), { taskId: 't1', env: {} })
    await it_.tasks.whenEnded('t1')
    const agy = it_.agents[0]!
    expect(agy.requests.map((request) => request.method))
      .toEqual(['initialize', 'session/fork', 'session/set_model', 'session/set_config_option', 'session/prompt'])
    expect(agy.requests[1]!.params).toEqual({
      sessionId: 'parent-conv-1',
      cwd: spec().cwd,
      mcpServers: [{ name: 'jamat', command: 'jamat-mcp', args: ['--task', 't1', '--tools', 'result_submit'], env: [] }],
    })
    expect(agy.requests[2]!.params).toEqual({ sessionId: recordedForkSessionConst, modelId: 'gemini-4-neon-high' })
    expect(agy.requests[3]!.params).toEqual({ sessionId: recordedForkSessionConst, configId: 'thought_level', value: 'xhigh' })
    expect(it_.tasks.info('t1')).toMatchObject({
      state: 'completed',
      nativeSessionId: recordedForkSessionConst,
      outcome: { kind: 'completed', result: { summary: 'resolved' } },
    })
  })

  it('falls back to a new conversation when session/fork reports the source conversation does not exist', async () => {
    const it_ = setup({
      onRequest: (method, respond, params, submit, reject) => {
        if (method === 'session/fork') {
          reject?.(-32001, 'conversation parent-missing was not found')
          return true
        }
        if (method === 'session/prompt') {
          const prompt = (params.prompt as { text: string }[])[0]!.text
          void submit(prompt).then(() => respond({ stopReason: 'end_turn' }))
          return true
        }
        return false
      },
    })
    await it_.tasks.start(spec({ questions: false, result: { kind: 'summary' }, conversation: { mode: 'fork', nativeSessionId: 'parent-missing' } }), { taskId: 't1', env: {} })
    await it_.tasks.whenEnded('t1')
    expect(it_.tasks.info('t1')).toMatchObject({
      state: 'completed',
      nativeSessionId: recordedSessionConst,
      outcome: { kind: 'completed', result: { summary: 'resolved' } },
    })
    expect(it_.agents).toHaveLength(2)
    expect(it_.agents[0]!.requests.map((request) => request.method)).toEqual(['initialize', 'session/fork'])
    expect(it_.agents[1]!.requests.map((request) => request.method)).toContain('session/new')
  })

  it('fails with driver-crashed and the agy detail when session/fork returns a non-missing ACP error', async () => {
    const it_ = setup({
      onRequest: (method, _respond, _params, _submit, reject) => {
        if (method !== 'session/fork') return false
        reject?.(-32001, 'cannot fork locked conversation')
        return true
      },
    })
    await it_.tasks.start(spec({ questions: false, conversation: { mode: 'fork', nativeSessionId: 'parent-locked' } }), { taskId: 't1', env: {} })
    await it_.tasks.whenEnded('t1')
    expect(it_.tasks.info('t1')).toMatchObject({
      state: 'failed',
      outcome: { kind: 'failed', error: 'driver-crashed', detail: expect.stringContaining('cannot fork locked conversation') },
    })
  })

  it('forkStored forks a stored conversation without --gemini-dir or a turn and stops the process', async () => {
    const it_ = setup()
    const result = await it_.tasks.forkStored('antigravity', { nativeSessionId: 'parent-stored-1', cwd: spec().cwd })
    expect(result).toEqual({ ok: true, nativeSessionId: recordedForkSessionConst })
    expect(it_.agents).toHaveLength(1)
    const agy = it_.agents[0]!
    expect(agy.args).toEqual(['acp'])
    expect(agy.requests.map((request) => request.method)).toEqual(['initialize', 'session/fork'])
    expect(agy.requests[1]!.params).toEqual({ sessionId: 'parent-stored-1', cwd: spec().cwd, mcpServers: [] })
    expect(agy.exitCode).not.toBeNull()
  })

  it('forkStored returns ok false with the agy detail on an ACP error or a timeout and stops the process', async () => {
    const errored = setup({
      onRequest: (method, _respond, _params, _submit, reject) => {
        if (method !== 'session/fork') return false
        reject?.(-32001, 'cannot fork locked conversation')
        return true
      },
    })
    expect(await errored.tasks.forkStored('antigravity', { nativeSessionId: 'locked-1', cwd: spec().cwd }))
      .toEqual({ ok: false, detail: expect.stringContaining('cannot fork locked conversation') })
    expect(errored.agents[0]!.exitCode).not.toBeNull()

    const timedOut = setup({
      forkTimeoutMilliseconds: 30,
      onRequest: (method) => method === 'session/fork',
    })
    expect(await timedOut.tasks.forkStored('antigravity', { nativeSessionId: 'stalled-1', cwd: spec().cwd }))
      .toEqual({ ok: false, detail: expect.stringContaining('session/fork got no answer within 30 ms') })
    expect(timedOut.agents[0]!.exitCode).not.toBeNull()
  })
})
