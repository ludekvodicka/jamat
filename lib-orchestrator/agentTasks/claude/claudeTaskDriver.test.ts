import type { Options, Query, SDKMessage, SDKUserMessage, SpawnOptions } from '@anthropic-ai/claude-agent-sdk'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { AgentTaskResults } from '../agentTaskResults'
import { AgentTasks } from '../agentTasks'
import type { AgentTaskSpec } from '../agentTasksApi.types'
import { FakeDriver } from '../fixtures/fakeDriver'
import { AgentTaskStore } from '../records/agentTaskStore'
import type { DriverProcess } from '../shared/driverProcess'
import { DriverRegister } from '../shared/driverRegister'
import { ClaudeTaskDriver } from './claudeTaskDriver'

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20))

type Script = (turn: number, message: SDKUserMessage) => SDKMessage[]

/** A stand-in for the SDK's `query`: it answers each streamed user message with the script's messages. */
class FakeQuery {
  options: Options | null
  turns: string[]
  interrupted: number
  closed: number
  private readonly init: SDKMessage | null
  private readonly script: Script

  constructor(init: SDKMessage | null, script: Script) {
    this.options = null
    this.turns = []
    this.interrupted = 0
    this.closed = 0
    this.init = init
    this.script = script
  }

  readonly query = (params: { prompt: string | AsyncIterable<SDKUserMessage>; options?: Options }): Query => {
    this.options = params.options ?? null
    const fake = this
    const prompt = params.prompt as AsyncIterable<SDKUserMessage>
    async function* messages(): AsyncGenerator<SDKMessage, void> {
      for await (const message of prompt) {
        if (fake.turns.length === 0 && fake.init !== null) yield fake.init
        fake.turns.push(message.message.content as string)
        for (const reply of fake.script(fake.turns.length - 1, message)) yield reply
      }
    }
    return Object.assign(messages(), {
      interrupt: async () => { fake.interrupted += 1 },
      close: () => { fake.closed += 1 },
    }) as unknown as Query
  }
}

function init(apiKeySource: string, servers: { name: string; status: string }[] = []): SDKMessage {
  return { type: 'system', subtype: 'init', apiKeySource, claude_code_version: '2.1.337', cwd: '/work', tools: [], mcp_servers: servers,
    model: 'claude', permissionMode: 'default', slash_commands: [], output_style: 'default', skills: [], plugins: [],
    uuid: '00000000-0000-0000-0000-000000000000', session_id: 'native-1' } as unknown as SDKMessage
}

function result(fields: Record<string, unknown>): SDKMessage {
  return { type: 'result', subtype: 'success', duration_ms: 1, duration_api_ms: 1, is_error: false, num_turns: 1, result: 'done',
    stop_reason: null, total_cost_usd: 0, usage: { input_tokens: 10, output_tokens: 5 }, modelUsage: {}, permission_denials: [],
    uuid: '00000000-0000-0000-0000-000000000001', session_id: 'native-1', ...fields } as unknown as SDKMessage
}

function assistantText(text: string): SDKMessage {
  return { type: 'assistant', message: { content: [{ type: 'text', text }] }, parent_tool_use_id: null,
    uuid: '00000000-0000-0000-0000-000000000002', session_id: 'native-1' } as unknown as SDKMessage
}

function nonceOf(message: SDKUserMessage): string {
  return /turnNonce of this turn is ([0-9a-f]+)/.exec(message.message.content as string)![1]!
}

function setup(fake: FakeQuery, claude = { path: 'claude.exe', command: 'claude.exe', prefixArgs: [] as string[] }): {
  tasks: AgentTasks; driver: ClaudeTaskDriver; reports: string[] } {
  const directory = mkdtempSync(join(tmpdir(), 'claude-task-'))
  const reports: string[] = []
  const driver = new ClaudeTaskDriver({ register: new DriverRegister(join(directory, DriverRegister.fileNameConst), () => undefined),
    environment: {}, report: (message) => reports.push(message), query: fake.query, command: async () => claude })
  const results = new AgentTaskResults()
  results.register('summary', z.object({ summary: z.string() }))
  const tasks = new AgentTasks({ drivers: { of: (agentId) => agentId === 'claude' ? driver : null }, results,
    store: new AgentTaskStore(join(directory, 'tasks'), () => undefined), jamatMcp: FakeDriver.jamatMcp,
    onChanged: () => undefined, report: (message) => reports.push(message) })
  return { tasks, driver, reports }
}

function spec(overrides: Partial<AgentTaskSpec> = {}): AgentTaskSpec {
  return FakeDriver.spec({ questions: false, ...overrides })
}

describe('ClaudeTaskDriver', () => {
  it('fails a runtime that reports an API key before its turn reaches the model', async () => {
    const fake = new FakeQuery(init('ANTHROPIC_API_KEY'), () => [assistantText('should not show'), result({})])
    const { tasks, reports } = setup(fake)
    await tasks.start(spec(), { taskId: 't1', env: {} })
    await flush()
    expect(tasks.info('t1')).toMatchObject({ state: 'failed', outcome: { kind: 'failed', error: 'subscription-violation' }, nativeSessionId: null })
    expect((await tasks.read('t1', 0))?.events.some((event) => event.kind === 'text')).toBe(false)
    expect(reports).toContain('Agent task t1: Claude 2.1.337, apiKeySource ANTHROPIC_API_KEY')
  })

  it('fails mcp-unavailable when the jamat server did not connect', async () => {
    const fake = new FakeQuery(init('none', [{ name: 'jamat', status: 'failed' }]), () => [result({})])
    const { tasks } = setup(fake)
    await tasks.start(spec({ questions: true }), { taskId: 't1', env: {} })
    await flush()
    expect(tasks.info('t1')).toMatchObject({ outcome: { kind: 'failed', error: 'mcp-unavailable' } })
    expect(fake.options?.mcpServers).toEqual({ jamat: { type: 'stdio', command: 'jamat-mcp', args: ['--task', 't1', '--tools', 'operator_ask'],
      env: {}, alwaysLoad: true } })
  })

  it('completes on structured output that carries the turn nonce', async () => {
    const fake = new FakeQuery(init('none'), (_turn, message) => [assistantText('working'),
      result({ structured_output: { summary: 'merged', turnNonce: nonceOf(message) } })])
    const { tasks } = setup(fake)
    await tasks.start(spec({ result: { kind: 'summary' } }), { taskId: 't1', env: {} })
    await flush()
    expect(tasks.info('t1')).toMatchObject({ state: 'completed', outcome: { kind: 'completed', result: { summary: 'merged' } },
      nativeSessionId: 'native-1', cliVersion: '2.1.337' })
    const format = fake.options?.outputFormat as unknown as { schema: { properties: Record<string, unknown>; required: string[] } }
    expect(format.schema.properties.turnNonce).toEqual({ type: 'string', description: 'The turnNonce the latest message names' })
    expect(format.schema.required).toContain('turnNonce')
    expect(fake.options).toMatchObject({ permissionMode: 'default', disallowedTools: [], pathToClaudeCodeExecutable: 'claude.exe' })
    const events = (await tasks.read('t1', 0))?.events ?? []
    expect(events.map((event) => event.kind).filter((kind) => kind !== 'state')).toEqual(['text', 'usage'])
    expect(events.at(-1)).toMatchObject({ kind: 'state', state: 'completed' })
  })

  it('takes the repair turn after error_max_structured_output_retries', async () => {
    const fake = new FakeQuery(init('none'), (turn, message) => turn === 0
      ? [result({ subtype: 'error_max_structured_output_retries', errors: ['no valid output'] })]
      : [result({ structured_output: { summary: 'repaired', turnNonce: nonceOf(message) } })])
    const { tasks } = setup(fake)
    await tasks.start(spec({ result: { kind: 'summary' } }), { taskId: 't1', env: {} })
    await flush()
    expect(fake.turns).toHaveLength(2)
    expect(fake.turns[1]).toContain('Your result was not accepted')
    expect(nonceOf({ message: { content: fake.turns[0] } } as SDKUserMessage)).not.toBe(nonceOf({ message: { content: fake.turns[1] } } as SDKUserMessage))
    expect(tasks.info('t1')).toMatchObject({ outcome: { kind: 'completed', result: { summary: 'repaired' } } })
  })

  it('maps the conversation: fork sets forkSession, resume only resume', () => {
    expect(ClaudeTaskDriver.conversationOf({ mode: 'fork', nativeSessionId: 'n1' })).toEqual({ resume: 'n1', forkSession: true })
    expect(ClaudeTaskDriver.conversationOf({ mode: 'resume', nativeSessionId: 'n1' })).toEqual({ resume: 'n1' })
    expect(ClaudeTaskDriver.conversationOf({ mode: 'new' })).toEqual({})
  })

  it('denies under the policy through canUseTool and passes provider-free options', async () => {
    const fake = new FakeQuery(init('none'), () => [])
    const { tasks } = setup(fake)
    await tasks.start(spec({ policy: { shell: 'deny', writes: 'none', approvals: 'ask' }, conversation: { mode: 'fork', nativeSessionId: 'n1' } }),
      { taskId: 't1', env: { PATH: 'p', ANTHROPIC_API_KEY: 'secret' } })
    await flush()
    expect(fake.options).toMatchObject({ resume: 'n1', forkSession: true, env: { PATH: 'p' }, disallowedTools: ['Bash', 'PowerShell', 'Edit', 'Write', 'NotebookEdit'] })
    expect(fake.options?.env).not.toHaveProperty('ANTHROPIC_API_KEY')
    expect(fake.options).not.toHaveProperty('settingSources')
    expect(fake.options).not.toHaveProperty('strictMcpConfig')
    const denied = await fake.options!.canUseTool!('Bash', { command: 'ls' }, { signal: new AbortController().signal, toolUseID: 'u1' } as never)
    expect(denied).toMatchObject({ behavior: 'deny' })
    await tasks.cancelAll('consumer')
  })

  it('sets settingSources [] and strictMcpConfig true only on untrusted input', async () => {
    const fake = new FakeQuery(init('none'), () => [])
    const { tasks } = setup(fake)
    await tasks.start(spec({ input: 'untrusted', policy: { shell: 'deny', writes: 'none', approvals: 'ask' } }), { taskId: 't1', env: {} })
    await flush()
    expect(fake.options).toMatchObject({ settingSources: [], strictMcpConfig: true })
    await tasks.cancelAll('consumer')

    expect(ClaudeTaskDriver.trustOptionsOf('trusted')).toEqual({})
    expect(ClaudeTaskDriver.trustOptionsOf('untrusted')).toEqual({ settingSources: [], strictMcpConfig: true })
    expect(() => ClaudeTaskDriver.trustOptionsOf('other' as never)).toThrow('Unknown input trust')
  })

  it('starts the spawn without provider keys even when the SDK hands them in, and registers it', async () => {
    const fake = new FakeQuery(null, () => [])
    const node = { path: process.execPath, command: process.execPath, prefixArgs: [] as string[] }
    const { driver } = setup(fake, node)
    const held: { process: DriverProcess | null; stderr: string } = { process: null, stderr: '' }
    const options: SpawnOptions = { command: process.execPath, args: ['-e', 'process.stdout.write(JSON.stringify(Object.keys(process.env)))'],
      cwd: tmpdir(), env: { ...process.env, ANTHROPIC_API_KEY: 'secret', claude_code_oauth_token: 'secret' }, signal: new AbortController().signal }
    const child = driver.spawnOf('t1', node, tmpdir(), options, held)
    let text = ''
    child.stdout.on('data', (chunk: Buffer) => { text += chunk.toString('utf8') })
    await new Promise<void>((resolve) => child.once('exit', () => resolve()))
    await flush()
    const names = (JSON.parse(text) as string[]).map((name) => name.toUpperCase())
    expect(names).not.toContain('ANTHROPIC_API_KEY')
    expect(names).not.toContain('CLAUDE_CODE_OAUTH_TOKEN')
    expect(names).toContain('PATH')
  })

  it('reports cli-missing when claude is not on PATH', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'claude-task-'))
    const driver = new ClaudeTaskDriver({ register: new DriverRegister(join(directory, 'drivers.json'), () => undefined), environment: {},
      report: () => undefined, command: async () => null })
    expect(await driver.availability(spec())).toEqual({ error: 'cli-missing', detail: 'claude was not found on PATH' })
  })

  it('falls back to a new conversation when a Claude fork target does not exist', async () => {
    const calls: Options[] = []
    const query = (params: { prompt: string | AsyncIterable<SDKUserMessage>; options?: Options }): Query => {
      const options = params.options ?? {}
      calls.push(options)
      const prompt = params.prompt as AsyncIterable<SDKUserMessage>
      async function* messages(): AsyncGenerator<SDKMessage, void> {
        for await (const message of prompt) {
          if (options.forkSession) {
            yield result({ subtype: 'error_during_execution', startup_failure_reason: 'resume_target_not_found', errors: ['No conversation found with session ID: missing-1'] })
            return
          }
          yield init('none')
          yield result({ structured_output: { summary: 'recovered', turnNonce: nonceOf(message) } })
        }
      }
      return Object.assign(messages(), { interrupt: async () => undefined, close: () => undefined }) as unknown as Query
    }
    const directory = mkdtempSync(join(tmpdir(), 'claude-task-fork-fallback-'))
    const driver = new ClaudeTaskDriver({ register: new DriverRegister(join(directory, DriverRegister.fileNameConst), () => undefined),
      environment: {}, report: () => undefined, query, command: async () => ({ path: 'claude.exe', command: 'claude.exe', prefixArgs: [] }) })
    const results = new AgentTaskResults()
    results.register('summary', z.object({ summary: z.string() }))
    const tasks = new AgentTasks({ drivers: { of: (agentId) => agentId === 'claude' ? driver : null }, results,
      store: new AgentTaskStore(join(directory, 'tasks'), () => undefined), jamatMcp: FakeDriver.jamatMcp,
      onChanged: () => undefined, report: () => undefined })

    await tasks.start(spec({ result: { kind: 'summary' }, conversation: { mode: 'fork', nativeSessionId: 'missing-1' } }), { taskId: 't1', env: {} })
    await tasks.whenEnded('t1')
    expect(calls).toHaveLength(2)
    expect(calls[0]).toMatchObject({ resume: 'missing-1', forkSession: true })
    expect(calls[1]?.resume).toBeUndefined()
    expect(calls[1]?.forkSession).toBeUndefined()
    expect(tasks.info('t1')).toMatchObject({ state: 'completed', outcome: { kind: 'completed', result: { summary: 'recovered' } } })
  })
})
