import { query as sdkQuery, type ApiKeySource, type EffortLevel, type Options, type Query, type SDKSystemMessage, type SDKUserMessage,
  type SpawnedProcess, type SpawnOptions } from '@anthropic-ai/claude-agent-sdk'
import { spawn } from 'node:child_process'
import { ErrorText } from '../../shared/errorText'
import { AgentCommandView, type AgentCommand } from '../../sessionManager/agentCommandView'
import type { AgentTaskDriver, AgentTaskDriverCapabilities, AgentTaskDriverHandle, AgentTaskDriverRun, AgentTaskSink,
  AgentTaskTurn } from '../agentTaskDriver.types'
import type { AgentTaskConversation, AgentTaskErrorKind, AgentTaskSpec } from '../agentTasksApi.types'
import { AgentTaskResults } from '../agentTaskResults'
import { JamatTools } from '../jamatTools'
import { DriverEnvironment } from '../shared/driverEnvironment'
import { DriverProcess } from '../shared/driverProcess'
import type { DriverRegister } from '../shared/driverRegister'
import { ClaudeTaskEvents } from './claudeTaskEvents'
import { ClaudeTaskPolicy } from './claudeTaskPolicy'

export interface ClaudeTaskDriverOptions {
  register: DriverRegister
  /** Where `claude` is looked up: the orchestrator's environment. */
  environment: NodeJS.ProcessEnv
  report(message: string): void
  /** Injected by tests; the Agent SDK's `query` otherwise. */
  query?: typeof sdkQuery
  spawn?: typeof spawn
  command?(environment: NodeJS.ProcessEnv): Promise<AgentCommand | null>
}

/** The user messages of one task, handed to the SDK as its streaming input; one per turn. */
class ClaudeTaskInput implements AsyncIterable<SDKUserMessage> {
  private readonly queued: SDKUserMessage[]
  private wake: (() => void) | null
  private ended: boolean

  constructor() {
    this.queued = []
    this.wake = null
    this.ended = false
  }

  push(message: SDKUserMessage): void {
    this.queued.push(message)
    this.wake?.()
  }

  end(): void {
    this.ended = true
    this.wake?.()
  }

  async *[Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    for (;;) {
      const next = this.queued.shift()
      if (next !== undefined) yield next
      else if (this.ended) return
      else await new Promise<void>((resolve) => { this.wake = resolve })
      this.wake = null
    }
  }
}

interface ClaudeTaskHeld {
  process: DriverProcess | null
  /** The last characters the CLI wrote to stderr. */
  stderr: string
}

/**
 * Claude over the Agent SDK on the installed `claude` (D4): one CLI process per task, fed one user
 * message per turn, with the Jamat policy as `canUseTool`, the result kind as `outputFormat` and the
 * Jamat tools as the stdio MCP server `jamat`. The spawn hook strips provider keys again and enters
 * the process in the register; a runtime that reports an API key fails the task before its turn (D3).
 */
export class ClaudeTaskDriver implements AgentTaskDriver {
  /**
   * `none` is what the SDK reports for a claude.ai login; `ANTHROPIC_API_KEY`, `apiKeyHelper` and
   * `/login managed key` are API keys, and the other members are legacy values no current CLI sends.
   */
  static readonly subscriptionSourcesConst: ReadonlySet<ApiKeySource> = new Set<ApiKeySource>(['none'])
  static readonly capabilitiesConst: AgentTaskDriverCapabilities = {
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'], result: 'native', fork: true, forkStored: false, terminalTools: true,
    enforces: { shellDeny: true, shellAsk: true, writesNone: true, writePaths: true },
  }
  static readonly mcpServerNameConst = 'jamat'
  static readonly stderrTailConst = 2_000

  readonly agentId = 'claude'
  readonly capabilities = ClaudeTaskDriver.capabilitiesConst
  private readonly options: ClaudeTaskDriverOptions
  private readonly query: typeof sdkQuery
  private readonly spawnImpl: typeof spawn
  private readonly command: (environment: NodeJS.ProcessEnv) => Promise<AgentCommand | null>

  constructor(options: ClaudeTaskDriverOptions) {
    this.options = options
    this.query = options.query ?? sdkQuery
    this.spawnImpl = options.spawn ?? spawn
    this.command = options.command ?? ((environment) => AgentCommandView.resolve('claude', environment))
  }

  static conversationOf(conversation: AgentTaskConversation): Pick<Options, 'resume' | 'forkSession'> {
    const mode = conversation.mode
    if (mode === 'new') return {}
    else if (mode === 'resume') return { resume: conversation.nativeSessionId }
    else if (mode === 'fork') return { resume: conversation.nativeSessionId, forkSession: true }
    else throw new Error(`Unknown conversation mode: ${JSON.stringify(mode satisfies never)}`)
  }

  /** Untrusted input disables filesystem settings and external MCP configs; trusted tasks keep CLAUDE.md and user settings (R3). */
  static trustOptionsOf(input: AgentTaskSpec['input']): Pick<Options, 'settingSources' | 'strictMcpConfig'> {
    if (input === 'trusted') return {}
    else if (input === 'untrusted') return { settingSources: [], strictMcpConfig: true }
    else throw new Error(`Unknown input trust: ${JSON.stringify(input satisfies never)}`)
  }

  /**
   * The SDK takes one output schema for the whole process, but the nonce is new every turn (D12). The
   * schema therefore asks for a string `turnNonce`, each turn's message names the value, and the layer
   * still refuses any value but this turn's.
   */
  static formatOf(turn: AgentTaskTurn): Options['outputFormat'] {
    if (turn.schema === null) return undefined
    const schema = structuredClone(turn.schema) as { properties?: Record<string, unknown> }
    schema.properties = { ...schema.properties, [AgentTaskResults.nonceKeyConst]: { type: 'string', description: 'The turnNonce the latest message names' } }
    return { type: 'json_schema', schema: schema as Record<string, unknown> }
  }

  static messageOf(turn: AgentTaskTurn): SDKUserMessage {
    const text = turn.schema === null ? turn.prompt
      : `${turn.prompt}\n\nThe ${AgentTaskResults.nonceKeyConst} of this turn is ${turn.nonce}; put it in your structured result.`
    return { type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null }
  }

  static jamatConnected(message: SDKSystemMessage): boolean {
    return message.mcp_servers.some((server) => server.name === ClaudeTaskDriver.mcpServerNameConst && server.status === 'connected')
  }

  async availability(_spec: AgentTaskSpec): Promise<{ error: AgentTaskErrorKind; detail: string } | null> {
    try {
      return await this.command(this.options.environment) === null ? { error: 'cli-missing', detail: 'claude was not found on PATH' } : null
    } catch (error) {
      return { error: 'cli-missing', detail: ErrorText.of(error) }
    }
  }

  async start(run: AgentTaskDriverRun, sink: AgentTaskSink): Promise<AgentTaskDriverHandle> {
    const claude = await this.command(this.options.environment)
    if (claude === null) throw new Error('claude was not found on PATH')
    const input = new ClaudeTaskInput()
    input.push(ClaudeTaskDriver.messageOf(run.turn))
    const held: ClaudeTaskHeld = { process: null, stderr: '' }
    const stream = this.query({ prompt: input, options: this.optionsOf(run, claude, sink, held) })
    void this.read(run, stream, sink, held)
    return {
      nextTurn: async (turn) => { input.push(ClaudeTaskDriver.messageOf(turn)) },
      interrupt: async () => { await stream.interrupt() },
      stop: async (graceMilliseconds) => {
        input.end()
        const stopped = held.process === null ? true : await held.process.stop(graceMilliseconds)
        stream.close()
        return stopped
      },
    }
  }

  /** The spawn hook of the SDK: the terminal's `claude`, without provider keys, in the register (D3, D6). */
  spawnOf(taskId: string, claude: AgentCommand, cwd: string, options: SpawnOptions, held: ClaudeTaskHeld): SpawnedProcess {
    const driver = DriverProcess.start({ taskId, command: claude.command, args: [...claude.prefixArgs, ...options.args],
      cwd: options.cwd ?? cwd, env: options.env }, this.options.register, this.spawnImpl)
    held.process = driver
    // Read so a full pipe never blocks the CLI; the tail explains an exit the SDK reports only by its code.
    driver.child.stderr.on('data', (chunk: Buffer) => { held.stderr = (held.stderr + chunk.toString('utf8')).slice(-ClaudeTaskDriver.stderrTailConst) })
    return driver.child
  }

  private optionsOf(run: AgentTaskDriverRun, claude: AgentCommand, sink: AgentTaskSink, held: ClaudeTaskHeld): Options {
    const spec = run.spec
    const format = ClaudeTaskDriver.formatOf(run.turn)
    return {
      pathToClaudeCodeExecutable: claude.path,
      spawnClaudeCodeProcess: (options) => this.spawnOf(run.taskId, claude, spec.cwd, options, held),
      cwd: spec.cwd,
      env: DriverEnvironment.of(run.env),
      additionalDirectories: [...spec.readableDirs],
      ...(spec.agent.model === undefined ? {} : { model: spec.agent.model }),
      ...(spec.agent.effort === undefined ? {} : { effort: spec.agent.effort as EffortLevel }),
      ...ClaudeTaskDriver.conversationOf(spec.conversation),
      ...(format === undefined ? {} : { outputFormat: format }),
      ...(run.mcp === null ? {} : {
        // `alwaysLoad` holds `system/init` until the server connected (at most 5 s), so init can judge it.
        mcpServers: { [ClaudeTaskDriver.mcpServerNameConst]: { type: 'stdio' as const, command: run.mcp.command, args: [...run.mcp.args],
          env: { ...run.mcp.env }, alwaysLoad: true } },
      }),
      systemPrompt: { type: 'preset', preset: 'claude_code', ...(spec.systemAppend === undefined ? {} : { append: spec.systemAppend }) },
      // Omitted, Claude Code may start in auto mode, where a classifier answers instead of `canUseTool`.
      permissionMode: 'default',
      ...ClaudeTaskDriver.trustOptionsOf(spec.input),
      disallowedTools: ClaudeTaskPolicy.disallowedOf(spec.policy),
      canUseTool: (tool, input) => ClaudeTaskPolicy.decide(
        { policy: spec.policy, cwd: spec.cwd, jamatTools: JamatTools.allowedFor(spec, this.capabilities) }, tool, input, sink),
    }
  }

  private async read(run: AgentTaskDriverRun, stream: Query, sink: AgentTaskSink, held: ClaudeTaskHeld): Promise<void> {
    const events = new ClaudeTaskEvents(sink, (message) => this.options.report(`Agent task ${run.taskId}: ${message}`))
    let initialized = false
    try {
      for await (const message of stream)
        if (message.type === 'system' && message.subtype === 'init') {
          initialized = true
          const jamat = message.mcp_servers.find((server) => server.name === ClaudeTaskDriver.mcpServerNameConst)
          this.options.report(`Agent task ${run.taskId}: Claude ${message.claude_code_version}, apiKeySource ${message.apiKeySource}`
            + `${jamat === undefined ? '' : `, mcp ${jamat.name} ${jamat.status}`}`)
          if (!ClaudeTaskDriver.subscriptionSourcesConst.has(message.apiKeySource))
            return this.refuse(sink, held, 'subscription-violation', `Claude authenticates with ${message.apiKeySource}, not the subscription login`)
          if (run.mcp !== null && !ClaudeTaskDriver.jamatConnected(message))
            return this.refuse(sink, held, 'mcp-unavailable', `jamat-mcp did not connect (${jamat?.status ?? 'not listed'})`)
          sink.nativeId(message.session_id, message.claude_code_version)
        } else events.map(message)
      const detail = ClaudeTaskDriver.withStderr('Claude ended the conversation', held)
      if (!initialized && run.spec.conversation.mode === 'fork' && ClaudeTaskEvents.isMissingForkDetail(undefined, detail)) {
        void held.process?.stop(0)
        sink.forkMissing(detail)
      } else sink.failed('driver-crashed', detail)
    } catch (error) {
      const detail = ClaudeTaskDriver.withStderr(ErrorText.of(error), held)
      if (!initialized && run.spec.conversation.mode === 'fork' && ClaudeTaskEvents.isMissingForkDetail(undefined, detail)) {
        void held.process?.stop(0)
        sink.forkMissing(detail)
      } else sink.failed('driver-crashed', detail)
    }
  }

  static withStderr(detail: string, held: ClaudeTaskHeld): string {
    const tail = held.stderr.trim()
    return tail === '' ? detail : `${detail}: ${tail}`
  }

  /** Ends the task before its turn reaches the model: the process goes at once, without a grace. */
  private refuse(sink: AgentTaskSink, held: ClaudeTaskHeld, error: AgentTaskErrorKind, detail: string): void {
    void held.process?.stop(0)
    sink.failed(error, detail)
  }
}
