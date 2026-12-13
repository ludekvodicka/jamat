import { SmokeHarness, SmokeRun } from './smokeHarness'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RemoteControlInstanceStore } from '../../app-orchestrator/app/remoteControl/remoteControlInstanceStore'
import { RemoteControlServer } from '../../app-orchestrator/app/remoteControl/remoteControlServer'
import { AgentTaskResults } from '../../lib-orchestrator/agentTasks/agentTaskResults'
import { AgentTasks, AgentTaskStore } from '../../lib-orchestrator/agentTasks/agentTasks'
import { AgentTaskTools } from '../../lib-orchestrator/agentTasks/agentTaskTools'
import type { AgentTaskEvent, AgentTaskInfo, AgentTaskSpec } from '../../lib-orchestrator/agentTasks/agentTasksApi.types'
import { BuiltInDriversView, DriverRegister } from '../../lib-orchestrator/agentTasks/builtInDriversView'
import { JamatTools } from '../../lib-orchestrator/agentTasks/jamatTools'
import { RemoteControl, type RemoteControlDeps } from '../../lib-orchestrator/remoteControl/remoteControl'
import type { RemoteControlSystemIdentity } from '../../lib-orchestrator/remoteControl/remoteControlApi.types'
import { RemoteControlInstanceRegistry } from '../../lib-orchestrator/remoteControl/remoteControlInstanceRegistry'
import { RunTools } from '../../lib-orchestrator/sessionManager/runToolsView'
import { AntigravityConfigHome } from '../../lib-orchestrator/shared/antigravityConfigHome'
import { ClientStatePaths } from '../../lib-orchestrator/shared/clientStatePaths'
import { ConfigIdentityStore } from '../../lib-orchestrator/shared/configIdentityStore'
import { WorktreeAgentTasks } from '../../lib-orchestrator/worktrees/worktreeAgentTasks'

/** One answer of the fake model: a JavaScript `exec` call of Codex's code mode, or a final message. */
type ModelStep = { exec: string } | { message: string }

/** What the fake model was asked, kept per request. */
interface ModelRequest {
  model: string
  effort: string | null
  tools: string
  schema: Record<string, unknown> | null
  lastUserText: string
  toolOutputs: string
}

/**
 * The Codex driver on the real `codex` binary, against the fake Responses server of
 * `smoke:codex-identity` (no subscription spend), with a real `jamat-mcp` reaching this isolated
 * instance's control server. It proves the subscription check on the real `getAuthStatus` (D3),
 * that a stdio MCP server given in `thread/start` config connects (E9), that every patch asks
 * before it applies (E10) so a path set holds, a shell deny that removes the shell tool, and one
 * `operator_ask` round trip into a completed, nonce-checked result.
 */
class SmokeAgentTasks extends SmokeHarness {
  protected override get waitMilliseconds(): number {
    return SmokeAgentTasks.waitMillisecondsConst
  }

  private static readonly waitMillisecondsConst = 90_000
  private static readonly channelConst = 'development'
  private static readonly modelConst = 'gpt-6.1-sol'
  private static readonly markerConst = 'MARKER-4242'
  private static readonly repoRootConst = join(import.meta.dirname, '..', '..')

  private readonly root: string
  private readonly workspace: string
  private readonly reports: string[]
  private readonly requests: ModelRequest[]
  private readonly api: Server
  private readonly tasks: AgentTasks
  private readonly register: DriverRegister
  private readonly stateDirectory: string
  private readonly control: RemoteControlServer
  private script: ModelStep[]
  private port: number

  private constructor(root: string) {
    super()
    this.root = root
    this.workspace = join(root, 'workspace')
    mkdirSync(join(this.workspace, 'allowed'), { recursive: true })
    const osLocalState = join(root, 'os-local-state')
    process.env.LOCALAPPDATA = osLocalState
    process.env.XDG_STATE_HOME = osLocalState
    process.env.JAMAT_V3_LOCAL_STATE_DIR = join(root, 'state')
    this.reports = []
    this.requests = []
    this.script = []
    this.port = 0
    this.api = createServer((request, response) => this.answer(request, response))
    const configIdentity = ConfigIdentityStore.loadOrCreate(join(root, 'config'), SmokeAgentTasks.channelConst).configIdentity
    const report = (message: string): void => { this.reports.push(message) }
    this.stateDirectory = join(root, 'agent-tasks')
    this.register = BuiltInDriversView.register(this.stateDirectory, report)
    const results = new AgentTaskResults()
    WorktreeAgentTasks.registerResults(results)
    const runTools = new RunTools({ resourcesRoot: null, applicationRoot: SmokeAgentTasks.repoRootConst, environment: process.env })
    const instance = { configIdentity, channel: SmokeAgentTasks.channelConst } as const
    this.tasks = new AgentTasks({
      drivers: BuiltInDriversView.create({
        register: this.register,
        environment: process.env,
        directory: this.stateDirectory,
        antigravityStore: () => AntigravityConfigHome.resolve(),
        node: () => runTools.node(),
        report,
      }), results,
      store: new AgentTaskStore(this.stateDirectory, report),
      jamatMcp: (task) => {
        const tool = runTools.jamatMcp()
        return tool.ok ? { ok: true, launch: JamatTools.launchOf(task, { tool, instance, environment: process.env }) } : tool
      },
      onChanged: () => undefined, report,
    })
    const tools = new AgentTaskTools({ tasks: this.tasks, decisions: { conflictDecide: async () => ({ ok: false, detail: 'no conflicts in this smoke' }) },
      terminalLive: () => false })
    const identity: RemoteControlSystemIdentity = { configIdentity, runtimeChannel: SmokeAgentTasks.channelConst, instanceId: 'agent-tasks-smoke',
      startedAt: Date.now(), applicationVersion: 'smoke' }
    this.control = new RemoteControlServer({
      identity,
      control: new RemoteControl({ ...SmokeAgentTasks.unusedPorts(), system: { identity: () => identity },
        agentTasks: { list: () => ({ tasks: this.tasks.list() }), read: (taskId, afterSeq) => this.tasks.read(taskId, afterSeq),
          command: (taskId, command, by) => this.tasks.command(taskId, command, by), openInTerminal: (taskId) => this.tasks.openInTerminal(taskId),
          tool: (request) => tools.call(request) },
        onError: report }),
      terminal: SmokeAgentTasks.unused('terminal'),
      descriptorFile: ClientStatePaths.controlInstanceDescriptorFile(configIdentity, SmokeAgentTasks.channelConst, identity.instanceId, identity.startedAt),
      compatibilityDescriptorFile: ClientStatePaths.controlDescriptorFile(configIdentity, SmokeAgentTasks.channelConst),
      instanceStore: new RemoteControlInstanceStore(RemoteControlInstanceRegistry.fileOf(configIdentity, SmokeAgentTasks.channelConst,
        identity.instanceId, identity.startedAt)),
      auditFile: ClientStatePaths.controlAuditFile(configIdentity, SmokeAgentTasks.channelConst),
      onError: report,
    })
  }

  static async run(): Promise<void> {
    const root = mkdtempSync(join(tmpdir(), 'jamat-v3-agent-tasks-smoke-'))
    const smoke = new SmokeAgentTasks(root)
    try {
      await smoke.execute()
    } finally {
      await smoke.retire()
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
    }
  }

  /** The ports a task call never reaches: any use of them fails the smoke by name. */
  private static unusedPorts(): Omit<RemoteControlDeps, 'system' | 'agentTasks' | 'onError'> {
    return {
      projects: SmokeAgentTasks.unused('projects'), sessions: SmokeAgentTasks.unused('sessions'), host: SmokeAgentTasks.unused('host'),
      groups: SmokeAgentTasks.unused('groups'), tabs: SmokeAgentTasks.unused('tabs'), terminal: SmokeAgentTasks.unused('terminal'),
      transcript: SmokeAgentTasks.unused('transcript'), agents: SmokeAgentTasks.unused('agents'),
    }
  }

  private static unused<T>(name: string): T {
    return new Proxy({}, { get: (_target, key) => () => { throw new Error(`${name}.${String(key)} is not part of this smoke`) } }) as T
  }

  private async execute(): Promise<void> {
    await new Promise<void>((resolve) => this.api.listen(0, '127.0.0.1', resolve))
    const address = this.api.address()
    if (address === null || typeof address === 'string') throw new Error('The fake Responses server has no port')
    this.port = address.port
    await this.control.start()
    this.check('the isolated instance published its control descriptor', existsSync(ClientStatePaths.controlDescriptorFile(
      ConfigIdentityStore.loadOrCreate(join(this.root, 'config'), SmokeAgentTasks.channelConst).configIdentity, SmokeAgentTasks.channelConst)))
    await this.checkForeignProvider()
    await this.checkOperatorRoundTrip()
    await this.checkWait('every driver process left the register', () => this.registered() === 0)
    console.log(`\nsmoke-agent-tasks: ${this.passed} checks passed`)
  }

  /** A provider without OpenAI sign-in reports `authMethod` null on the real binary: the task fails before any model request. */
  private async checkForeignProvider(): Promise<void> {
    const home = this.codexHome('foreign', false)
    this.script = [{ message: 'should never be asked' }]
    const info = await this.runTask('t-foreign', this.specOf({ questions: false, result: null }), home)
    this.check(`a provider without OpenAI sign-in fails subscription-violation (${JSON.stringify(info.outcome)})`,
      info.outcome?.kind === 'failed' && info.outcome.error === 'subscription-violation')
    this.check('the refused task sent no model request', this.requests.length === 0)
    this.check('the auth method was reported', this.reports.some((line) => /^Agent task t-foreign: Codex \S+, authMethod none$/.test(line)))
  }

  private async checkOperatorRoundTrip(): Promise<void> {
    const home = this.codexHome('chatgpt', true)
    const patch = (path: string, text: string): string => JSON.stringify(`*** Begin Patch\n*** Add File: ${path}\n+${text}\n*** End Patch\n`)
    this.script = [
      { exec: `text(await tools.apply_patch(${patch('allowed/inside.txt', 'alpha')}))\n`
        + `try { text(await tools.apply_patch(${patch('outside.txt', 'beta')})) } catch (error) { text(String(error)) }` },
      { exec: `text(await tools.mcp__jamat__operator_ask({ question: 'Which marker do you want?' }))` },
      { message: 'I asked the person and wait for the answer.' },
    ]
    const spec = this.specOf({ questions: true, result: { kind: WorktreeAgentTasks.gitMergeResolutionKindConst },
      policy: { shell: 'deny', writes: { paths: [join(this.workspace, 'allowed')] }, approvals: 'ask' } })
    const started = await this.tasks.start(spec, { taskId: 't-ask', env: this.envOf(home) })
    this.check(`the Codex task started (${started.ok ? 'ok' : started.detail})`, started.ok)
    await this.checkWait('the task waits for the answer to its question', () => this.tasks.info('t-ask')?.state === 'waiting-person'
      || !this.live('t-ask'))
    const info = this.tasks.info('t-ask')!
    this.check(`the task asked one question (${info.state} ${JSON.stringify(info.outcome)})`,
      info.pending.length === 1 && info.pending[0]!.kind === 'question' && info.pending[0]!.text === 'Which marker do you want?')
    this.check('the jamat server connected before the first turn (E9)', this.reports.some((line) => line === 'Agent task t-ask: mcp jamat connected'))
    this.check('the subscription login passed the check', this.reports.some((line) => /^Agent task t-ask: Codex \S+, authMethod chatgpt$/.test(line)))
    this.check('the native thread id is known', info.nativeSessionId !== null && info.cliVersion !== null)
    const first = this.requests[0]!
    this.check(`the model and effort reached the request (${first.model} ${first.effort})`, first.model === SmokeAgentTasks.modelConst && first.effort === 'high')
    this.check('shell deny removed the shell tool', !first.tools.includes('### `exec_command`') && first.tools.includes('### `apply_patch`'))
    this.check('the result schema reached the request without $schema and with the turn nonce',
      first.schema !== null && !('$schema' in first.schema) && JSON.stringify(first.schema).includes('"turnNonce"'))
    this.check('the patch inside the write path set applied', existsSync(join(this.workspace, 'allowed', 'inside.txt')))
    this.check('the patch outside the write path set was declined (E10)', !existsSync(join(this.workspace, 'outside.txt')))
    const patches = (await this.events('t-ask')).filter((event) => event.kind === 'tool' && event.tool === 'apply_patch' && event.status !== 'started')
    this.check(`each patch asked once and ended by its answer (${patches.map((event) => event.kind === 'tool' ? event.status : '').join(',')})`,
      patches.length === 2 && patches.some((event) => event.kind === 'tool' && event.status === 'done')
      && patches.some((event) => event.kind === 'tool' && event.status === 'failed'))
    this.script = [{ message: '' }]
    const answered = await this.tasks.command('t-ask', { kind: 'answer', requestId: info.pending[0]!.requestId, text: SmokeAgentTasks.markerConst }, 'cli')
    this.check('the answer was taken', answered.ok)
    await this.checkWait('the task ended after the answer', () => !this.live('t-ask'))
    const ended = this.tasks.info('t-ask')!
    this.check(`the task completed with the answered marker (${JSON.stringify(ended.outcome)})`, ended.outcome?.kind === 'completed'
      && JSON.stringify(ended.outcome.result) === JSON.stringify({ summary: SmokeAgentTasks.markerConst, resolvedPaths: [] }))
    this.check('the second turn told the model the answer', this.requests.at(-1)!.lastUserText.includes(SmokeAgentTasks.markerConst))
    this.check('the operator_ask call returned the waiting text to the model',
      this.requests.some((request) => request.toolOutputs.includes(AgentTaskTools.askedTextConst)))
  }

  private async runTask(taskId: string, spec: AgentTaskSpec, home: string): Promise<AgentTaskInfo> {
    const started = await this.tasks.start(spec, { taskId, env: this.envOf(home) })
    if (!started.ok) throw new Error(`${taskId} was refused: ${started.code} ${started.detail}`)
    await this.checkWait(`${taskId} ended`, () => !this.live(taskId))
    return this.tasks.info(taskId)!
  }

  private live(taskId: string): boolean {
    const state = this.tasks.info(taskId)?.state
    return state === 'starting' || state === 'running' || state === 'waiting-person' || state === 'cancelling' || state === 'handing-off'
  }

  private async events(taskId: string): Promise<AgentTaskEvent[]> {
    return (await this.tasks.read(taskId, 0))?.events ?? []
  }

  private specOf(overrides: Partial<AgentTaskSpec>): AgentTaskSpec {
    return {
      kind: 'git-merge-resolver', title: 'Agent tasks smoke', agent: { agentId: 'codex', accountId: 'main', model: SmokeAgentTasks.modelConst, effort: 'high' },
      conversation: { mode: 'new' }, cwd: this.workspace, readableDirs: [], prompt: 'Follow the smoke script.', questions: false, tools: [],
      policy: { shell: 'allow', writes: 'any', approvals: 'ask' }, result: null, input: 'trusted',
      link: { parentSessionId: 'agent-tasks-smoke', terminal: {} }, ...overrides,
    }
  }

  /** The task's environment: this process's, with the profile's `CODEX_HOME` and the token refresh kept on the fake server. */
  private envOf(home: string): Record<string, string> {
    const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined))
    return { ...env, CODEX_HOME: home, CODEX_REFRESH_TOKEN_URL_OVERRIDE: `http://127.0.0.1:${this.port}/oauth/token` }
  }

  /**
   * A Codex home on the fake provider. With `chatgpt` it holds a file login of unsigned tokens, so
   * `getAuthStatus` answers `chatgpt`; the apps connector is off, so nothing leaves this machine.
   */
  private codexHome(name: string, chatgpt: boolean): string {
    const home = join(this.root, `codex-${name}`)
    mkdirSync(home, { recursive: true })
    writeFileSync(join(home, 'config.toml'), [
      `model="${SmokeAgentTasks.modelConst}"`, 'model_provider="jamat_agent_tasks_smoke"', 'check_for_update_on_startup=false',
      'cli_auth_credentials_store="file"', '[features]', 'apps=false',
      '[model_providers.jamat_agent_tasks_smoke]', 'name="Jamat agent tasks smoke"', `base_url="http://127.0.0.1:${this.port}/v1"`,
      'wire_api="responses"', `requires_openai_auth=${chatgpt}`,
    ].join('\n'))
    if (!chatgpt) return home
    const encode = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url')
    const token = (claims: Record<string, unknown>): string => `${encode({ alg: 'none', typ: 'JWT' })}.${encode(claims)}.smoke`
    const claims = { exp: Math.floor(Date.now() / 1000) + 86_400,
      'https://api.openai.com/auth': { chatgpt_plan_type: 'plus', chatgpt_account_id: 'smoke-account', chatgpt_user_id: 'smoke-user' } }
    writeFileSync(join(home, 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt', OPENAI_API_KEY: null,
      tokens: { id_token: token({ email: 'smoke@example.invalid', ...claims }), access_token: token(claims), refresh_token: 'smoke-refresh', account_id: 'smoke-account' },
      last_refresh: new Date().toISOString() }))
    return home
  }

  private answer(request: IncomingMessage, response: ServerResponse): void {
    let body = ''
    request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8') })
    request.on('end', () => {
      if (request.method !== 'POST' || request.url?.endsWith('/responses') !== true) {
        response.writeHead(404).end()
        return
      }
      const input = JSON.parse(body) as { model: string; reasoning?: { effort?: string }; text?: { format?: { schema?: Record<string, unknown> } };
        input?: { type: string; role?: string; content?: { type: string; text?: string }[]; output?: unknown }[] }
      const items = input.input ?? []
      const userTexts = items.filter((item) => item.role === 'user').flatMap((item) => (item.content ?? []).map((part) => part.text ?? ''))
      this.requests.push({ model: input.model, effort: input.reasoning?.effort ?? null, tools: JSON.stringify(items[0] ?? {}),
        schema: input.text?.format?.schema ?? null, lastUserText: userTexts.at(-1) ?? '',
        toolOutputs: JSON.stringify(items.filter((item) => item.type === 'custom_tool_call_output').map((item) => item.output)) })
      const step = this.script.shift() ?? { message: '' }
      const index = this.requests.length
      const item = 'exec' in step
        ? { type: 'custom_tool_call', id: `ctc_${index}`, call_id: `call_${index}`, name: 'exec', input: step.exec, status: 'completed' }
        : { type: 'message', id: `msg_${index}`, role: 'assistant', status: 'completed',
          content: [{ type: 'output_text', text: step.message === '' ? this.resultOf(userTexts.at(-1) ?? '') : step.message, annotations: [] }] }
      const result = { id: `resp_${index}`, object: 'response', status: 'completed', output: [item], usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } }
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      for (const event of [
        { type: 'response.created', response: { ...result, status: 'in_progress', output: [] } },
        { type: 'response.output_item.added', output_index: 0, item },
        { type: 'response.output_item.done', output_index: 0, item },
        { type: 'response.completed', response: result },
      ]) response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
      response.end()
    })
  }

  /** The final message of a turn: the answer the person gave, with the nonce the turn's message names. */
  private resultOf(userText: string): string {
    const nonce = /turnNonce of this turn is ([0-9a-f]+)/.exec(userText)?.[1] ?? 'no-nonce'
    const summary = userText.includes(SmokeAgentTasks.markerConst) ? SmokeAgentTasks.markerConst : 'unknown'
    return JSON.stringify({ summary, resolvedPaths: [], turnNonce: nonce })
  }

  private registered(): number {
    const file = join(this.stateDirectory, DriverRegister.fileNameConst)
    if (!existsSync(file)) return 0
    const entries: unknown = JSON.parse(readFileSync(file, 'utf8'))
    return Array.isArray(entries) ? entries.length : 0
  }

  private async retire(): Promise<void> {
    await this.tasks.cancelAll('quit').catch(() => undefined)
    await this.tasks.flush().catch(() => undefined)
    await this.control.stop().catch(() => undefined)
    this.api.closeAllConnections()
    await new Promise<void>((resolve) => this.api.close(() => resolve()))
    if (this.reports.length > 0) console.log(`reports:\n  ${this.reports.join('\n  ')}`)
  }
}

void SmokeAgentTasks.run().catch((error: unknown) => SmokeRun.failed('agent-tasks', error))
