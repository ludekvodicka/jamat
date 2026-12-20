import { spawn } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { z } from 'zod'
import { AgentCommandView, type AgentCommand } from '../../sessionManager/agentCommandView'
import { ErrorText } from '../../shared/errorText'
import type { AgentTaskDriver, AgentTaskDriverCapabilities, AgentTaskDriverHandle, AgentTaskDriverRun, AgentTaskSink,
  AgentTaskTurn, JamatMcpLaunch } from '../agentTaskDriver.types'
import type { AgentTaskConversation, AgentTaskErrorKind, AgentTaskSpec } from '../agentTasksApi.types'
import { JamatTools } from '../jamatTools'
import { DriverProcess } from '../shared/driverProcess'
import type { DriverRegister } from '../shared/driverRegister'
import { JsonRpcError, JsonRpcLines, type JsonRpcLinesBreak } from '../shared/jsonRpcLines'
import { CodexTaskPolicy, type CodexTaskPolicyContext } from './codexTaskPolicy'

export interface CodexTaskDriverOptions {
  register: DriverRegister
  /** Where `codex` is looked up: the orchestrator's environment. */
  environment: NodeJS.ProcessEnv
  report(message: string): void
  /** Injected by tests. */
  spawn?: typeof spawn
  platform?: NodeJS.Platform
  /** Where the server process starts; the agent tasks directory of the register by default. */
  workDirectory?: string
  command?(environment: NodeJS.ProcessEnv): Promise<AgentCommand | null>
}

/** A failure that ends the task with its error kind; anything else thrown while opening is a crash. */
class CodexTaskFailure extends Error {
  readonly kind: AgentTaskErrorKind

  constructor(kind: AgentTaskErrorKind, detail: string) {
    super(detail)
    this.kind = kind
  }
}

/** The used subset of the app-server's answers and notifications, read with zod (0.174.0 schema). */
class CodexWire {
  static readonly initializeConst = z.looseObject({ userAgent: z.string() })
  static readonly authConst = z.looseObject({ authMethod: z.string().nullable(), requiresOpenaiAuth: z.boolean().nullable().optional() })
  static readonly threadConst = z.looseObject({ thread: z.looseObject({ id: z.string().min(1) }) })
  static readonly turnConst = z.looseObject({ turn: z.looseObject({ id: z.string().min(1) }) })
  static readonly mcpConst = z.looseObject({ data: z.array(z.looseObject({ name: z.string(), runtimeStatus: z.string().nullable() })) })
  static readonly itemConst = z.looseObject({ threadId: z.string(), turnId: z.string(), item: z.looseObject({ type: z.string(), id: z.string() }) })
  static readonly turnCompletedConst = z.looseObject({ threadId: z.string(), turn: z.looseObject({ id: z.string(), status: z.string(),
    error: z.looseObject({ message: z.string(), codexErrorInfo: z.unknown().optional() }).nullable().optional() }) })
  static readonly usageConst = z.looseObject({ threadId: z.string(),
    tokenUsage: z.looseObject({ total: z.looseObject({ inputTokens: z.number(), outputTokens: z.number() }) }) })
  static readonly commandApprovalConst = z.looseObject({ threadId: z.string(), itemId: z.string(), command: z.string().nullable().optional() })
  static readonly fileApprovalConst = z.looseObject({ threadId: z.string(), itemId: z.string() })
  static readonly elicitationConst = z.looseObject({ serverName: z.string(), message: z.string().optional(), _meta: z.unknown().optional() })

  static parse<T>(schema: z.ZodType<T>, value: unknown, what: string): T {
    const parsed = schema.safeParse(value)
    if (!parsed.success) throw new CodexTaskFailure('driver-incompatible', `The Codex app-server answered ${what} in a shape this Jamat does not read`)
    return parsed.data
  }
}

/** One task on one `codex app-server`: the handshake, the thread, its turns, events and approvals. */
class CodexTaskSession {
  static readonly summaryLimitConst = 500
  private readonly run: AgentTaskDriverRun
  private readonly sink: AgentTaskSink
  private readonly server: DriverProcess
  private readonly rpc: JsonRpcLines
  private readonly report: (message: string) => void
  private readonly context: CodexTaskPolicyContext
  /** The paths of each patch, from its item, for the approval that follows it. */
  private readonly patches: Map<string, string[]>
  private threadId: string | null
  private turnId: string | null
  private turn: AgentTaskTurn
  private lastMessage: string
  private total: { inputTokens: number; outputTokens: number } | null
  private counted: { inputTokens: number; outputTokens: number }
  private stderr: string
  private stopping: boolean

  constructor(run: AgentTaskDriverRun, sink: AgentTaskSink, server: DriverProcess, report: (message: string) => void, capabilities: AgentTaskDriverCapabilities) {
    this.run = run
    this.sink = sink
    this.server = server
    this.report = report
    this.context = { policy: run.spec.policy, cwd: run.spec.cwd, jamatTools: JamatTools.allowedFor(run.spec, capabilities) }
    this.patches = new Map()
    this.threadId = null
    this.turnId = null
    this.turn = run.turn
    this.lastMessage = ''
    this.total = null
    this.counted = { inputTokens: 0, outputTokens: 0 }
    this.stderr = ''
    this.stopping = false
    // Read so a full pipe never blocks the server; the tail explains an exit.
    server.child.stderr.on('data', (chunk: Buffer) => { this.stderr = (this.stderr + chunk.toString('utf8')).slice(-CodexTaskDriver.stderrTailConst) })
    this.rpc = JsonRpcLines.start(server.child, { notification: (method, params) => this.notification(method, params), broken: (problem) => this.broken(problem) })
    this.rpc.onRequest('item/commandExecution/requestApproval', (params) => this.commandApproval(params))
    this.rpc.onRequest('item/fileChange/requestApproval', (params) => this.fileApproval(params))
    this.rpc.onRequest('mcpServer/elicitation/request', (params) => this.elicitation(params))
    void server.exited.then((code) => {
      if (!this.stopping) this.sink.failed('driver-crashed', this.withStderr(`The Codex app-server exited (${code ?? 'signal'})`))
    })
  }

  /** The handshake, the subscription check, the thread and its first turn; a failure ends the task and the process. */
  async open(): Promise<void> {
    try {
      const initialize = CodexWire.parse(CodexWire.initializeConst, await this.handshake('initialize',
        { clientInfo: { name: 'jamat', title: 'Jamat', version: '3' }, capabilities: null }), 'initialize')
      this.rpc.notify('initialized', {})
      const cliVersion = CodexTaskDriver.versionOf(initialize.userAgent)
      const auth = CodexWire.parse(CodexWire.authConst, await this.handshake('getAuthStatus', { includeToken: false, refreshToken: false }), 'getAuthStatus')
      this.report(`Codex ${cliVersion ?? 'unknown'}, authMethod ${auth.authMethod ?? 'none'}`)
      if (auth.authMethod === null || !CodexTaskDriver.subscriptionMethodsConst.has(auth.authMethod))
        throw new CodexTaskFailure('subscription-violation', auth.authMethod === null
          ? 'Codex runs on no ChatGPT login (a provider without OpenAI sign-in)' : `Codex authenticates with ${auth.authMethod}, not the ChatGPT subscription login`)
      const spec = this.run.spec
      let rawThread: unknown
      try {
        rawThread = await this.rpc.request(CodexTaskDriver.threadMethodOf(spec.conversation),
          CodexTaskDriver.threadParamsOf(spec, this.run.mcp))
      } catch (error) {
        if (spec.conversation.mode === 'fork' && error instanceof JsonRpcError
          && /not found|does not exist|no such|missing|unknown thread/i.test(error.message)) {
          this.stopping = true
          this.rpc.close()
          void this.server.stop(0)
          this.sink.forkMissing(ErrorText.of(error))
          return
        }
        throw new CodexTaskFailure('driver-crashed', ErrorText.of(error))
      }
      const thread = CodexWire.parse(CodexWire.threadConst, rawThread, 'the thread')
      this.threadId = thread.thread.id
      if (this.run.mcp !== null) await this.jamatConnected()
      this.sink.nativeId(thread.thread.id, cliVersion)
      await this.startTurn(this.turn)
    } catch (error) {
      const kind = error instanceof CodexTaskFailure ? error.kind : 'driver-crashed'
      // Codex writes warnings to stderr; only a crash or a broken protocol is explained by them.
      this.refuse(kind, kind === 'driver-crashed' || kind === 'driver-incompatible' ? this.withStderr(ErrorText.of(error)) : ErrorText.of(error))
    }
  }

  handle(): AgentTaskDriverHandle {
    return {
      nextTurn: (turn) => this.startTurn(turn),
      interrupt: async () => {
        if (this.threadId !== null && this.turnId !== null) await this.rpc.request('turn/interrupt', { threadId: this.threadId, turnId: this.turnId })
      },
      stop: (graceMilliseconds) => {
        this.stopping = true
        this.rpc.close()
        return this.server.stop(graceMilliseconds)
      },
    }
  }

  private async startTurn(turn: AgentTaskTurn): Promise<void> {
    this.turn = turn
    this.lastMessage = ''
    this.counted = this.total ?? this.counted
    const started = CodexWire.parse(CodexWire.turnConst, await this.call('turn/start', CodexTaskDriver.turnParamsOf(this.threadId!, this.run.spec, turn)), 'turn/start')
    this.turnId = started.turn.id
  }

  /** `jamat` must be connected before the first turn; a lazily started server is asked again until it settles. */
  private async jamatConnected(): Promise<void> {
    const deadline = Date.now() + CodexTaskDriver.mcpWaitMillisecondsConst
    for (;;) {
      const listed = CodexWire.parse(CodexWire.mcpConst, await this.call('mcpServerStatus/list',
        { threadId: this.threadId, serverName: CodexTaskDriver.mcpServerNameConst, detail: 'toolsAndAuthOnly' }), 'mcpServerStatus/list')
      const status = listed.data.find((server) => server.name === CodexTaskDriver.mcpServerNameConst)?.runtimeStatus ?? null
      this.report(`mcp ${CodexTaskDriver.mcpServerNameConst} ${status ?? 'not listed'}`)
      if (status === 'connected') return
      const settling = status === 'starting' || status === 'notStarted'
      if (!settling || Date.now() >= deadline) throw new CodexTaskFailure('mcp-unavailable', `jamat-mcp did not connect (${status ?? 'not listed'})`)
      await new Promise((resolve) => setTimeout(resolve, CodexTaskDriver.mcpPollMillisecondsConst))
    }
  }

  private async handshake(method: string, params: unknown): Promise<unknown> {
    try { return await this.rpc.request(method, params) }
    catch (error) { throw new CodexTaskFailure('driver-incompatible', `The Codex app-server did not complete its handshake: ${ErrorText.of(error)}`) }
  }

  private async call(method: string, params: unknown): Promise<unknown> {
    try { return await this.rpc.request(method, params) }
    catch (error) { throw error instanceof JsonRpcError ? new CodexTaskFailure('driver-crashed', ErrorText.of(error)) : error }
  }

  private notification(method: string, params: unknown): void {
    if (method === 'item/started') this.itemStarted(params)
    else if (method === 'item/completed') this.itemCompleted(params)
    else if (method === 'thread/tokenUsage/updated') {
      const usage = CodexWire.usageConst.safeParse(params)
      if (usage.success && usage.data.threadId === this.threadId) this.total = usage.data.tokenUsage.total
    } else if (method === 'turn/completed') this.turnCompleted(params)
    // Every other notification (about ninety kinds in 0.174.0) carries nothing a task shows.
  }

  private itemStarted(params: unknown): void {
    const parsed = CodexWire.itemConst.safeParse(params)
    if (!parsed.success || parsed.data.threadId !== this.threadId) return
    const item = parsed.data.item
    const type = item.type
    if (type === 'commandExecution')
      this.sink.event({ kind: 'tool', tool: CodexTaskPolicy.shellToolConst, summary: CodexTaskSession.clip(CodexTaskSession.text(item.command)), status: 'started' })
    else if (type === 'fileChange') {
      const paths = CodexTaskSession.pathsOf(item.changes)
      this.patches.set(item.id, paths)
      this.sink.event({ kind: 'tool', tool: CodexTaskPolicy.patchToolConst, summary: CodexTaskSession.clip(paths.join(', ')), status: 'started' })
    } else if (type === 'mcpToolCall')
      this.sink.event({ kind: 'tool', tool: CodexTaskPolicy.mcpToolOf(CodexTaskSession.text(item.server), CodexTaskSession.text(item.tool)),
        summary: CodexTaskSession.clip(JSON.stringify(item.arguments ?? {})), status: 'started' })
  }

  private itemCompleted(params: unknown): void {
    const parsed = CodexWire.itemConst.safeParse(params)
    if (!parsed.success || parsed.data.threadId !== this.threadId) return
    const item = parsed.data.item
    const type = item.type
    const status = item.status === 'completed' ? 'done' : 'failed'
    if (type === 'agentMessage') {
      const text = CodexTaskSession.text(item.text)
      this.lastMessage = text
      if (text.trim() !== '') this.sink.event({ kind: 'text', text })
    } else if (type === 'reasoning') {
      const text = [...CodexTaskSession.strings(item.summary), ...CodexTaskSession.strings(item.content)].join('\n').trim()
      if (text !== '') this.sink.event({ kind: 'thinking', text })
    } else if (type === 'commandExecution')
      this.sink.event({ kind: 'tool', tool: CodexTaskPolicy.shellToolConst, status,
        summary: CodexTaskSession.clip(CodexTaskSession.text(item.aggregatedOutput).trim() || CodexTaskSession.text(item.command)) })
    else if (type === 'fileChange') {
      this.patches.delete(item.id)
      this.sink.event({ kind: 'tool', tool: CodexTaskPolicy.patchToolConst, status, summary: CodexTaskSession.clip(CodexTaskSession.pathsOf(item.changes).join(', ')) })
    } else if (type === 'mcpToolCall')
      this.sink.event({ kind: 'tool', tool: CodexTaskPolicy.mcpToolOf(CodexTaskSession.text(item.server), CodexTaskSession.text(item.tool)), status,
        summary: CodexTaskSession.clip(JSON.stringify(item.result ?? item.error ?? {})) })
  }

  private turnCompleted(params: unknown): void {
    const parsed = CodexWire.turnCompletedConst.safeParse(params)
    if (!parsed.success || parsed.data.threadId !== this.threadId) return
    const turn = parsed.data.turn
    const status = turn.status
    if (status === 'completed') {
      if (this.total !== null)
        this.sink.event({ kind: 'usage', inputTokens: this.total.inputTokens - this.counted.inputTokens, outputTokens: this.total.outputTokens - this.counted.outputTokens })
      this.sink.turnEnded({ structured: this.structuredOf(this.lastMessage), text: this.lastMessage })
    } else if (status === 'failed') {
      const error = turn.error ?? null
      this.sink.failed(CodexTaskDriver.errorKindOf(error?.codexErrorInfo), `Codex turn failed: ${error?.message ?? 'no reason given'}`)
    } else if (status === 'interrupted' || status === 'inProgress') {
      // An interrupt is the layer's own; an in-progress turn is not an end.
    } else this.report(`skipped the turn status ${status}`)
  }

  /** Under an output schema the final message is the JSON; a message that is not is no result, and the layer repairs. */
  private structuredOf(text: string): unknown {
    if (this.turn.schema === null) return undefined
    try { return JSON.parse(text) as unknown }
    catch { return undefined }
  }

  private async commandApproval(params: unknown): Promise<unknown> {
    const request = CodexWire.parse(CodexWire.commandApprovalConst, params, 'a command approval')
    return CodexTaskPolicy.command(this.context.policy, request.command ?? '(a command Codex did not name)', this.sink)
  }

  private fileApproval(params: unknown): unknown {
    const request = CodexWire.parse(CodexWire.fileApprovalConst, params, 'a file change approval')
    return CodexTaskPolicy.fileChange(this.context, this.patches.get(request.itemId) ?? null, this.sink)
  }

  private elicitation(params: unknown): Promise<unknown> {
    const request = CodexWire.parse(CodexWire.elicitationConst, params, 'an elicitation')
    const meta = typeof request._meta === 'object' && request._meta !== null ? request._meta as Record<string, unknown> : {}
    return CodexTaskPolicy.elicitation(this.context, {
      serverName: request.serverName,
      kind: typeof meta.codex_approval_kind === 'string' ? meta.codex_approval_kind : null,
      tool: typeof meta.tool_name === 'string' ? meta.tool_name : null,
      summary: CodexTaskSession.clip(meta.tool_params === undefined ? request.message ?? '' : JSON.stringify(meta.tool_params)),
    }, this.sink)
  }

  private broken(problem: JsonRpcLinesBreak): void {
    if (this.stopping) return
    const kind = problem.kind
    if (kind === 'line-too-long') this.refuse('driver-incompatible', problem.detail)
    else if (kind === 'closed') {
      // The exit of the process reports the end with its code and stderr.
    } else throw new Error(`Unknown JSON-RPC break: ${JSON.stringify(kind satisfies never)}`)
  }

  /** Ends the task at once, without a grace: nothing of the turn reaches the model after it. */
  private refuse(error: AgentTaskErrorKind, detail: string): void {
    this.stopping = true
    this.rpc.close()
    void this.server.stop(0)
    this.sink.failed(error, detail)
  }

  private withStderr(detail: string): string {
    const tail = this.stderr.trim()
    return tail === '' ? detail : `${detail}: ${tail}`
  }

  private static pathsOf(changes: unknown): string[] {
    if (!Array.isArray(changes)) return []
    const paths: string[] = []
    for (const change of changes) {
      if (typeof change !== 'object' || change === null) continue
      const entry = change as { path?: unknown; kind?: unknown }
      if (typeof entry.path === 'string') paths.push(entry.path)
      if (typeof entry.kind === 'object' && entry.kind !== null) {
        const movePath = (entry.kind as { move_path?: unknown }).move_path
        if (typeof movePath === 'string' && movePath !== '') paths.push(movePath)
      }
    }
    return paths
  }

  private static strings(value: unknown): string[] {
    return Array.isArray(value) ? value.filter((one): one is string => typeof one === 'string') : []
  }

  private static text(value: unknown): string {
    return typeof value === 'string' ? value : ''
  }

  private static clip(text: string): string {
    return text.length > CodexTaskSession.summaryLimitConst ? `${text.slice(0, CodexTaskSession.summaryLimitConst)}...` : text
  }
}

/**
 * Codex over `codex app-server` (D5): one server process per task, the subscription check of
 * `getAuthStatus` before the thread (D3), the Jamat policy through the server's approval requests
 * (`codexTaskPolicy.ts`), the result kind as the turn's `outputSchema`, and the Jamat tools as the
 * stdio MCP server `jamat` in the thread's config. `CODEX_HOME` comes with the account's launch
 * environment, so the task runs on the profile's own login.
 */
export class CodexTaskDriver implements AgentTaskDriver {
  /** A ChatGPT login, or ChatGPT tokens a host hands in; every other mode is a key or a foreign provider. */
  static readonly subscriptionMethodsConst: ReadonlySet<string> = new Set(['chatgpt', 'chatgptAuthTokens'])
  /**
   * The efforts are `AgentModels`' Codex levels. A patch asks before it applies and names its paths,
   * so a path set is enforced (E10, `smoke:agent-tasks`); the hand-off terminal does not load the
   * Jamat tools yet.
   */
  static readonly capabilitiesConst: AgentTaskDriverCapabilities = {
    efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], result: 'native', fork: true, forkStored: false, terminalTools: false,
    enforces: { shellDeny: true, shellAsk: true, writesNone: true, writePaths: true },
  }
  static readonly mcpServerNameConst = 'jamat'
  static readonly stderrTailConst = 2_000
  static readonly mcpWaitMillisecondsConst = 10_000
  static readonly mcpPollMillisecondsConst = 250

  readonly agentId = 'codex'
  readonly capabilities = CodexTaskDriver.capabilitiesConst
  private readonly options: CodexTaskDriverOptions
  private readonly spawnImpl: typeof spawn
  private readonly platform: NodeJS.Platform
  private readonly workDirectory: string
  private readonly command: (environment: NodeJS.ProcessEnv) => Promise<AgentCommand | null>

  constructor(options: CodexTaskDriverOptions) {
    this.options = options
    this.spawnImpl = options.spawn ?? spawn
    this.platform = options.platform ?? process.platform
    this.workDirectory = options.workDirectory ?? options.register.directory
    this.command = options.command ?? ((environment) => AgentCommandView.resolve('codex', environment, this.platform))
  }

  static threadMethodOf(conversation: AgentTaskConversation): 'thread/start' | 'thread/resume' | 'thread/fork' {
    const mode = conversation.mode
    if (mode === 'new') return 'thread/start'
    else if (mode === 'resume') return 'thread/resume'
    else if (mode === 'fork') return 'thread/fork'
    else throw new Error(`Unknown conversation mode: ${JSON.stringify(mode satisfies never)}`)
  }

  /** The `jamat` server as config overrides; the token stays in its environment table, never in argv. */
  static mcpConfigOf(mcp: JamatMcpLaunch | null): Record<string, unknown> {
    if (mcp === null) return {}
    const prefix = `mcp_servers.${CodexTaskDriver.mcpServerNameConst}`
    return { [`${prefix}.command`]: mcp.command, [`${prefix}.args`]: [...mcp.args], [`${prefix}.env`]: { ...mcp.env } }
  }

  static threadParamsOf(spec: AgentTaskSpec, mcp: JamatMcpLaunch | null): Record<string, unknown> {
    const conversation = spec.conversation
    return {
      ...(conversation.mode === 'new' ? {} : { threadId: conversation.nativeSessionId }),
      cwd: spec.cwd,
      approvalPolicy: CodexTaskPolicy.approvalPolicyConst,
      sandbox: CodexTaskPolicy.sandboxOf(spec.policy),
      config: { ...CodexTaskDriver.mcpConfigOf(mcp), ...CodexTaskPolicy.configOf(spec.policy) },
      ...(spec.agent.model === undefined ? {} : { model: spec.agent.model }),
      ...(spec.systemAppend === undefined ? {} : { developerInstructions: spec.systemAppend }),
    }
  }

  /** `$schema` stays out: the schema goes verbatim into the model request's strict `json_schema` format. */
  static turnParamsOf(threadId: string, spec: AgentTaskSpec, turn: AgentTaskTurn): Record<string, unknown> {
    const text = turn.schema === null ? turn.prompt : `${turn.prompt}\n\nThe turnNonce of this turn is ${turn.nonce}; put it in your structured result.`
    let schema: Record<string, unknown> | null = null
    if (turn.schema !== null) {
      const { $schema: _draft, ...rest } = turn.schema as Record<string, unknown>
      schema = rest
    }
    return {
      threadId, input: [{ type: 'text', text, text_elements: [] }],
      ...(spec.agent.effort === undefined ? {} : { effort: spec.agent.effort }),
      ...(schema === null ? {} : { outputSchema: schema }),
    }
  }

  /** `jamat/0.174.0 (Windows ...)`: the version of the server, named after the client that asked. */
  static versionOf(userAgent: string): string | null {
    return /^[^/\s]+\/(\S+)/.exec(userAgent)?.[1] ?? null
  }

  static errorKindOf(info: unknown): AgentTaskErrorKind {
    if (info === 'usageLimitExceeded' || info === 'rateLimitExceeded') return 'usage-limit'
    if (info === 'unauthorized') return 'login-missing'
    if (info === 'modelNotFound') return 'model-unavailable'
    return 'driver-crashed'
  }

  async availability(_spec: AgentTaskSpec): Promise<{ error: AgentTaskErrorKind; detail: string } | null> {
    try {
      return await this.command(this.options.environment) === null ? { error: 'cli-missing', detail: 'codex was not found on PATH' } : null
    } catch {
      // A shim without its PowerShell host still runs through cmd.exe below.
      return null
    }
  }

  async start(run: AgentTaskDriverRun, sink: AgentTaskSink): Promise<AgentTaskDriverHandle> {
    mkdirSync(this.workDirectory, { recursive: true })
    const server = await DriverProcess.spawn({ taskId: run.taskId, ...this.invocation(), cwd: this.workDirectory, env: run.env },
      this.options.register, this.spawnImpl)
    const session = new CodexTaskSession(run, sink, server, (message) => this.options.report(`Agent task ${run.taskId}: ${message}`), this.capabilities)
    await session.open()
    return session.handle()
  }

  /**
   * As the rate monitor starts it: on Windows `codex` is an npm shim, so it goes through cmd.exe. The
   * process starts in Jamat's own directory, because `cmd /c` searches the current directory before
   * `PATH` and Codex reads a `.codex` folder beside it as project config; the task's own directory
   * reaches Codex as the thread's `cwd`.
   */
  private invocation(): { command: string; args: string[] } {
    if (this.platform === 'win32') return { command: this.options.environment.ComSpec ?? 'cmd.exe', args: ['/d', '/q', '/c', 'codex', 'app-server'] }
    return { command: 'codex', args: ['app-server'] }
  }
}
