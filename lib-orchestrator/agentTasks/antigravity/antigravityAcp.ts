import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { z } from 'zod'
import { ErrorText } from '../../shared/errorText'
import { JsonShape } from '../../shared/jsonShape'
import type { AgentTaskDriverHandle, AgentTaskDriverRun, AgentTaskSink, AgentTaskTurn, JamatMcpLaunch } from '../agentTaskDriver.types'
import type { AgentTaskErrorKind, AgentTaskPolicy } from '../agentTasksApi.types'
import type { JamatToolName } from '../jamatTools'
import type { DriverProcess } from '../shared/driverProcess'
import { JsonRpcError, JsonRpcLines, type JsonRpcLinesBreak } from '../shared/jsonRpcLines'
import { AntigravityPolicyHook } from './antigravityPolicyHook'

/** A failure that ends the task with its error kind. */
class AntigravityAcpFailure extends Error {
  readonly kind: AgentTaskErrorKind

  constructor(kind: AgentTaskErrorKind, detail: string) {
    super(detail)
    this.kind = kind
  }
}

export interface AntigravityAcpOptions {
  run: AgentTaskDriverRun
  sink: AgentTaskSink
  server: DriverProcess
  /** The Jamat tools this task offers; agy names them `mcp_jamat_<tool>`. */
  jamatTools: readonly JamatToolName[]
  /** Absolute path to the hook's per-task decision log; null when no hook was mounted. */
  decisionLog?: string | null
  /** Override for `session/load` timeout, injected by tests. */
  loadTimeoutMilliseconds?: number
  report(message: string): void
}

export type AntigravityPermissionRule = 'allow' | 'reject' | 'ask'

/**
 * One agy task over `agy acp` (D5), measured against agy 1.5.25: `initialize`, `session/new` with the
 * Jamat tools as its stdio MCP server `jamat`, or `session/load` of a conversation, then one
 * `session/prompt` per turn. agy asks through `session/request_permission`: the task's own Jamat
 * tools are allowed, a command follows `policy.shell` and goes to the approvals channel unless the
 * shell is denied, an edit follows `policy.writes`, and any other tool is asked. The result comes
 * through `result_submit` (capabilities `result: 'tool'`).
 */
export class AntigravityAcp {
  static readonly protocolVersionConst = 1
  static readonly mcpServerNameConst = 'jamat'
  static readonly jamatToolPrefixConst = 'mcp_jamat_'
  static readonly genericMcpToolConst = 'call_mcp_tool'
  /** ACP's `auth_required`. */
  static readonly authRequiredCodeConst = -32000
  static readonly summaryLimitConst = 500
  static readonly stderrTailConst = 2_000
  /** Replaying a long conversation can outlast the 10 s RPC limit, but must stay bounded. */
  static readonly loadTimeoutMillisecondsConst = 60_000
  private static readonly initializeConst = z.looseObject({ protocolVersion: z.number(), agentInfo: z.looseObject({ version: z.string() }).optional() })
  private static readonly sessionConst = z.looseObject({ sessionId: z.string().min(1) })
  private static readonly modelsConst = z.looseObject({ models: z.looseObject({ availableModels: z.array(z.looseObject({ modelId: z.string() })) }).optional() })
  private static readonly promptConst = z.looseObject({ stopReason: z.string(), usage: z.looseObject({ inputTokens: z.number(), outputTokens: z.number() }).optional() })
  private static readonly permissionConst = z.looseObject({
    toolCall: z.looseObject({
      name: z.string().optional(),
      kind: z.string().optional(),
      title: z.string().optional(),
      rawInput: z.unknown().optional(),
      args: z.unknown().optional(),
      locations: z.array(z.looseObject({ path: z.string().optional() })).optional(),
    }),
    options: z.array(z.looseObject({ optionId: z.string(), kind: z.string() })),
  })
  private static readonly updateConst = z.looseObject({ sessionId: z.string(), update: z.looseObject({ sessionUpdate: z.string() }) })

  private readonly options: AntigravityAcpOptions
  private readonly rpc: JsonRpcLines
  /** The open tool calls, so a call's end names its tool and a repeated start is shown once. */
  private readonly tools: Map<string, string>
  private sessionId: string | null
  private first: boolean
  /** A loaded conversation replays its history as updates until `session/load` answers. */
  private replaying: boolean
  private text: string
  private thinking: string
  private said: string
  private stderr: string
  private stopping: boolean
  /** True after Jamat rejected a permission or sent `session/cancel` in the current turn; agy cancels queued sibling calls without running `PreToolUse`. */
  private turnAborted: boolean
  /** Serialized per-call decision log checks; `promptEnded` waits on them before completing the turn. */
  private decisionChecks: Promise<void>

  constructor(options: AntigravityAcpOptions) {
    this.options = options
    this.tools = new Map()
    this.sessionId = null
    this.first = true
    this.replaying = false
    this.text = ''
    this.thinking = ''
    this.said = ''
    this.stderr = ''
    this.stopping = false
    this.turnAborted = false
    this.decisionChecks = Promise.resolve()
    options.server.child.stderr.on('data', (chunk: Buffer) => { this.stderr = (this.stderr + chunk.toString('utf8')).slice(-AntigravityAcp.stderrTailConst) })
    this.rpc = JsonRpcLines.start(options.server.child, { notification: (method, params) => this.notification(method, params), broken: (problem) => this.broken(problem) })
    this.rpc.onRequest('session/request_permission', (params) => this.permission(params))
    void options.server.exited.then((code) => {
      if (!this.stopping) this.options.sink.failed('driver-crashed', this.withStderr(`agy acp exited (${code ?? 'signal'})`))
    })
  }

  /** What Jamat answers a permission agy asks for: the jamat tools by the allow-list, commands and edits by the policy. */
  static ruleOf(
    policy: AgentTaskPolicy,
    jamatTools: readonly JamatToolName[],
    tool: { name: string; kind: string; rawInput?: unknown; args?: unknown; locations?: readonly { path?: unknown }[] },
    cwd = '',
  ): AntigravityPermissionRule {
    const jamatTool = AntigravityAcp.jamatToolOf(tool)
    if (jamatTool !== null) return (jamatTools as readonly string[]).includes(jamatTool) ? 'allow' : 'reject'
    if (tool.kind === 'execute' || tool.name === 'run_command') {
      const shell = policy.shell
      // agy asks only for what the person's own agy settings do not allow; that request goes to the person.
      if (shell === 'allow' || shell === 'ask') return 'ask'
      else if (shell === 'deny') return 'reject'
      else throw new Error(`Unknown shell policy: ${JSON.stringify(shell satisfies never)}`)
    }
    if (tool.kind === 'edit' || tool.name === 'write_file' || tool.name === 'edit_file')
      return AntigravityAcp.editAllowed(policy.writes, tool, cwd) ? 'allow' : 'reject'
    return 'ask'
  }

  private static editAllowed(
    writes: AgentTaskPolicy['writes'],
    tool: { rawInput?: unknown; args?: unknown; locations?: readonly { path?: unknown }[] },
    cwd: string,
  ): boolean {
    if (writes === 'any') return true
    else if (writes === 'none') return false
    else if (typeof writes === 'object' && writes !== null && 'paths' in writes) {
      const target = AntigravityAcp.pathOf(tool.rawInput) ?? AntigravityAcp.pathOf(tool.args)
      if (target !== null) return AntigravityPolicyHook.pathInside(target, writes.paths, cwd)
      const locations = tool.locations ?? []
      return locations.length > 0 && locations.every((one) => typeof one.path === 'string' && AntigravityPolicyHook.pathInside(one.path, writes.paths, cwd))
    } else throw new Error(`Unknown write policy: ${JSON.stringify(writes satisfies never)}`)
  }

  private static pathOf(input: unknown): string | null {
    const record = JsonShape.record(input)
    if (record === null) return null
    const path = AntigravityAcp.stringOf(record, ['Path', 'path', 'file_path'])
    return path !== null && path !== '' ? path : null
  }

  /** The Jamat tool name targeted directly (`mcp_jamat_<tool>`) or through `call_mcp_tool` on server `jamat`, else null. */
  private static jamatToolOf(tool: { name: string; rawInput?: unknown }): string | null {
    if (tool.name.startsWith(AntigravityAcp.jamatToolPrefixConst))
      return tool.name.slice(AntigravityAcp.jamatToolPrefixConst.length)
    if (tool.name !== AntigravityAcp.genericMcpToolConst) return null
    const input = JsonShape.record(tool.rawInput)
    if (input === null) return null
    const server = AntigravityAcp.stringOf(input, ['ServerName', 'serverName', 'server_name'])
    if (server !== AntigravityAcp.mcpServerNameConst) return null
    return AntigravityAcp.stringOf(input, ['ToolName', 'toolName', 'tool_name']) ?? ''
  }

  private static stringOf(record: Record<string, unknown>, keys: readonly string[]): string | null {
    for (const key of keys) if (typeof record[key] === 'string') return record[key]
    return null
  }

  /** The `mcpServers` entry of `session/new`; ACP takes the environment as name and value pairs. */
  static mcpServersOf(mcp: JamatMcpLaunch | null): { name: string; command: string; args: string[]; env: { name: string; value: string }[] }[] {
    if (mcp === null) return []
    return [{ name: AntigravityAcp.mcpServerNameConst, command: mcp.command, args: [...mcp.args],
      env: Object.entries(mcp.env).map(([name, value]) => ({ name, value })) }]
  }

  /** One turn's message: the prompt, the person's standing instructions before the first, and how to hand in the result. */
  static messageOf(turn: AgentTaskTurn, systemAppend: string | undefined, first: boolean): string {
    const prompt = first && systemAppend !== undefined ? `${systemAppend}\n\n${turn.prompt}` : turn.prompt
    if (turn.schema === null) return prompt
    return `${prompt}\n\nWhen you are done, call the Jamat tool result_submit with your result as its arguments, in this JSON schema, `
      + `with the turnNonce of this turn, ${turn.nonce}, then end your turn:\n${JSON.stringify(turn.schema)}`
  }

  static async initializeRpc(rpc: JsonRpcLines): Promise<{ protocolVersion: number; cliVersion: string | null }> {
    let raw: unknown
    try {
      raw = await rpc.request('initialize', {
        protocolVersion: AntigravityAcp.protocolVersionConst,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      })
    } catch (error) {
      throw new AntigravityAcpFailure('driver-incompatible', `agy acp did not complete its handshake: ${ErrorText.of(error)}`)
    }
    const initialize = AntigravityAcp.read(AntigravityAcp.initializeConst, raw, 'initialize')
    if (initialize.protocolVersion !== AntigravityAcp.protocolVersionConst)
      throw new AntigravityAcpFailure('driver-incompatible', `agy acp speaks ACP ${initialize.protocolVersion}, this Jamat ${AntigravityAcp.protocolVersionConst}`)
    return { protocolVersion: initialize.protocolVersion, cliVersion: initialize.agentInfo?.version ?? null }
  }

  /** Whether a `session/fork` ACP error means the source conversation does not exist on disk. */
  static isMissingForkError(error: unknown): boolean {
    if (!(error instanceof JsonRpcError) || error.code === AntigravityAcp.authRequiredCodeConst) return false
    return /not found|does not exist|no such|no conversation|missing|unknown (?:session|conversation)|failed to load/i.test(error.message)
  }

  /** Forks a stored conversation over an initialized ACP connection (`session/fork`, D6, D7). */
  static async forkRpc(
    rpc: JsonRpcLines,
    input: { sessionId: string; cwd: string; mcpServers: ReturnType<typeof AntigravityAcp.mcpServersOf> },
    timeoutMilliseconds: number | null = JsonRpcLines.timeoutMillisecondsConst,
  ): Promise<{ sessionId: string; raw: unknown }> {
    let raw: unknown
    try {
      raw = await rpc.request('session/fork', input, timeoutMilliseconds)
    } catch (error) {
      if (error instanceof JsonRpcError && error.code === AntigravityAcp.authRequiredCodeConst)
        throw new AntigravityAcpFailure('login-missing', ErrorText.of(error))
      throw new AntigravityAcpFailure('driver-crashed', ErrorText.of(error))
    }
    const session = AntigravityAcp.read(AntigravityAcp.sessionConst, raw, 'session/fork')
    return { sessionId: session.sessionId, raw }
  }

  async open(): Promise<void> {
    const { run, sink } = this.options
    const spec = run.spec
    const signal = run.signal
    const onAbort = (): void => {
      this.stopping = true
      this.rpc.close()
    }
    if (signal?.aborted) {
      onAbort()
      return
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      const { cliVersion } = await AntigravityAcp.initializeRpc(this.rpc)
      this.options.report(`Antigravity ${cliVersion ?? 'unknown'}, ACP`)
      const conversation = spec.conversation
      const mode = conversation.mode
      const mcpServers = AntigravityAcp.mcpServersOf(run.mcp)
      let opened: unknown
      if (mode === 'new') opened = await this.call('session/new', { cwd: spec.cwd, mcpServers })
      else if (mode === 'resume') {
        const sessionId = 'nativeSessionId' in conversation ? conversation.nativeSessionId : ''
        const timeout = this.options.loadTimeoutMilliseconds ?? AntigravityAcp.loadTimeoutMillisecondsConst
        this.replaying = true
        try {
          opened = { sessionId, ...(JsonShape.record(await this.call('session/load', { sessionId, cwd: spec.cwd, mcpServers }, timeout)) ?? {}) }
        } finally {
          this.replaying = false
        }
      } else if (mode === 'fork') {
        try {
          const raw = await this.rpc.request('session/fork', { sessionId: conversation.nativeSessionId, cwd: spec.cwd, mcpServers })
          opened = AntigravityAcp.read(AntigravityAcp.sessionConst, raw, 'session/fork') && raw
        } catch (error) {
          if (AntigravityAcp.isMissingForkError(error)) {
            this.stopping = true
            this.rpc.close()
            void this.options.server.stop(0)
            sink.forkMissing(ErrorText.of(error))
            return
          }
          if (error instanceof JsonRpcError && error.code === AntigravityAcp.authRequiredCodeConst)
            throw new AntigravityAcpFailure('login-missing', ErrorText.of(error))
          throw error instanceof AntigravityAcpFailure ? error : new AntigravityAcpFailure('driver-crashed', ErrorText.of(error))
        }
      } else throw new Error(`Unknown conversation mode: ${JSON.stringify(mode satisfies never)}`)
      const session = AntigravityAcp.read(AntigravityAcp.sessionConst, opened, 'the session')
      this.sessionId = session.sessionId
      if (this.stopping || signal?.aborted) return
      await this.configure(AntigravityAcp.modelsConst.safeParse(opened).data?.models?.availableModels.map((model) => model.modelId) ?? null)
      if (this.stopping || signal?.aborted) return
      sink.nativeId(session.sessionId, cliVersion)
      this.prompt(run.turn)
    } catch (error) {
      if (this.stopping || signal?.aborted) return
      const kind = error instanceof AntigravityAcpFailure ? error.kind : 'driver-crashed'
      this.refuse(kind, kind === 'driver-crashed' || kind === 'driver-incompatible' ? this.withStderr(ErrorText.of(error)) : ErrorText.of(error))
    } finally {
      signal?.removeEventListener('abort', onAbort)
    }
  }

  handle(): AgentTaskDriverHandle {
    return {
      nextTurn: async (turn) => { this.prompt(turn) },
      interrupt: async () => {
        if (this.sessionId !== null) {
          this.turnAborted = true
          this.rpc.notify('session/cancel', { sessionId: this.sessionId })
        }
      },
      stop: (graceMilliseconds) => {
        this.stopping = true
        this.rpc.close()
        return this.options.server.stop(graceMilliseconds)
      },
    }
  }

  /** The model and the effort as `thought_level`. */
  private async configure(models: readonly string[] | null): Promise<void> {
    const spec = this.options.run.spec
    const sessionId = this.sessionId!
    const model = spec.agent.model
    if (model !== undefined) {
      if (models !== null && !models.includes(model)) throw new AntigravityAcpFailure('model-unavailable', `agy offers no model ${model}`)
      try { await this.rpc.request('session/set_model', { sessionId, modelId: model }) }
      catch (error) { throw new AntigravityAcpFailure('model-unavailable', `agy did not take the model ${model}: ${ErrorText.of(error)}`) }
    }
    if (spec.agent.effort !== undefined) await this.call('session/set_config_option', { sessionId, configId: 'thought_level', value: spec.agent.effort })
  }

  private prompt(turn: AgentTaskTurn): void {
    if (this.stopping) return
    this.said = ''
    this.turnAborted = false
    const text = AntigravityAcp.messageOf(turn, this.options.run.spec.systemAppend, this.first)
    this.first = false
    void this.rpc.request('session/prompt', { sessionId: this.sessionId, prompt: [{ type: 'text', text }] }, null)
      .then((answer) => this.promptEnded(answer), (error: unknown) => this.promptFailed(error))
  }

  private async promptEnded(answer: unknown): Promise<void> {
    await this.decisionChecks
    if (this.stopping) return
    this.flush()
    const parsed = AntigravityAcp.promptConst.safeParse(answer)
    if (!parsed.success) return this.refuse('driver-incompatible', 'agy answered session/prompt in a shape this Jamat does not read')
    const usage = parsed.data.usage
    if (usage !== undefined) this.options.sink.event({ kind: 'usage', inputTokens: usage.inputTokens, outputTokens: usage.outputTokens })
    // `cancelled` answers an interrupt, which is the layer's own; every other reason ends the turn and the layer judges it.
    if (parsed.data.stopReason !== 'cancelled') this.options.sink.turnEnded({ structured: undefined, text: this.said })
  }

  private promptFailed(error: unknown): void {
    if (this.stopping) return
    const kind = error instanceof JsonRpcError && error.code === AntigravityAcp.authRequiredCodeConst ? 'login-missing' : 'driver-crashed'
    this.options.sink.failed(kind, this.withStderr(ErrorText.of(error)))
  }

  private notification(method: string, params: unknown): void {
    if (method !== 'session/update' || this.replaying) return
    const parsed = AntigravityAcp.updateConst.safeParse(params)
    if (!parsed.success || parsed.data.sessionId !== this.sessionId) return
    const update = parsed.data.update
    const kind = update.sessionUpdate
    if (kind === 'agent_message_chunk') {
      if (this.thinking !== '') this.flush()
      this.text += AntigravityAcp.chunkOf(update.content)
    } else if (kind === 'agent_thought_chunk') {
      if (this.text !== '') this.flush()
      this.thinking += AntigravityAcp.chunkOf(update.content)
    } else if (kind === 'tool_call' || kind === 'tool_call_update') this.toolCall(update)
    // Commands, usage, titles and mode changes carry nothing a task shows.
  }

  private toolCall(update: Record<string, unknown>): void {
    const id = typeof update.toolCallId === 'string' ? update.toolCallId : null
    if (id === null) return
    this.flush()
    const name = typeof update.name === 'string' ? update.name : typeof update.title === 'string' ? update.title : 'tool'
    const status = update.status
    if (!this.tools.has(id)) {
      this.tools.set(id, name)
      this.options.sink.event({ kind: 'tool', tool: name, summary: AntigravityAcp.summaryOf(update), status: 'started' })
    }
    if (status !== 'completed' && status !== 'failed') return
    this.tools.delete(id)
    const output = typeof update.rawOutput === 'string' ? update.rawOutput : AntigravityAcp.summaryOf(update)
    this.options.sink.event({ kind: 'tool', tool: name, summary: AntigravityAcp.clip(output), status: status === 'completed' ? 'done' : 'failed' })
    const decisionLog = this.options.decisionLog
    if (typeof decisionLog === 'string' && decisionLog !== '' && !this.canceledAfterAbort(status, update))
      this.decisionChecks = this.decisionChecks.then(() => this.verifyDecision(decisionLog, id, name))
  }

  private canceledAfterAbort(status: 'completed' | 'failed', update: Record<string, unknown>): boolean {
    if (status !== 'failed' || !this.turnAborted) return false
    const raw = update.rawOutput
    if (raw === undefined || raw === null || raw === '') return true
    if (typeof raw === 'string') return /cancel|abort|reject|denied/i.test(raw)
    const record = JsonShape.record(raw)
    if (record === null) return false
    const keys = Object.keys(record)
    if (keys.length === 0) return true
    const text = [record.error, record.message, record.reason].find((value): value is string => typeof value === 'string')
    return text !== undefined && /cancel|abort|reject|denied/i.test(text)
  }

  private async verifyDecision(decisionLog: string, toolCallId: string, name: string): Promise<void> {
    if (this.stopping) return
    const text = await readFile(decisionLog, 'utf8').catch(() => null)
    if (this.stopping) return
    if (text === null)
      return this.refuse('policy-unenforceable', `agy ran ${name} without a readable Jamat policy decision log; the task was stopped`)
    const decided = AntigravityPolicyHook.decisionsOf(text)
    const entry = decided.get(toolCallId)
    if (entry === undefined)
      return this.refuse('policy-unenforceable', `agy ran ${name} without a Jamat policy decision; the task was stopped`)
    if (entry.decision === 'deny' && (entry.tool === 'write_file' || entry.tool === 'edit_file') && entry.path !== undefined)
      this.options.sink.event({ kind: 'write-refused', path: entry.path })
  }

  private async permission(params: unknown): Promise<unknown> {
    const parsed = AntigravityAcp.read(AntigravityAcp.permissionConst, params, 'a permission request')
    const call = parsed.toolCall
    const name = call.name ?? call.title ?? 'tool'
    const rule = AntigravityAcp.ruleOf(
      this.options.run.spec.policy,
      this.options.jamatTools,
      { name, kind: call.kind ?? 'other', rawInput: call.rawInput, args: call.args, locations: call.locations },
      this.options.run.spec.cwd,
    )
    if (rule === 'reject' && (call.kind === 'edit' || name === 'write_file' || name === 'edit_file')) {
      const target = AntigravityAcp.pathOf(call.rawInput) ?? AntigravityAcp.pathOf(call.args)
      const paths = target !== null ? [resolve(this.options.run.spec.cwd, target)]
        : (call.locations ?? []).flatMap((one) => typeof one.path === 'string' && one.path !== '' ? [resolve(this.options.run.spec.cwd, one.path)] : [])
      for (const path of paths) this.options.sink.event({ kind: 'write-refused', path })
    }
    let allow: boolean
    if (rule === 'allow') allow = true
    else if (rule === 'reject') allow = false
    else if (rule === 'ask') allow = (await this.options.sink.permission({ tool: name, summary: AntigravityAcp.summaryOf(call) })).allow
    else throw new Error(`Unknown permission rule: ${JSON.stringify(rule satisfies never)}`)
    const kinds = allow ? ['allow_once', 'allow_always'] : ['reject_once', 'reject_always']
    const option = kinds.map((kind) => parsed.options.find((one) => one.kind === kind)).find((one) => one !== undefined)
    if (!allow || option === undefined) this.turnAborted = true
    return option === undefined ? { outcome: { outcome: 'cancelled' } } : { outcome: { outcome: 'selected', optionId: option.optionId } }
  }

  private flush(): void {
    if (this.thinking.trim() !== '') this.options.sink.event({ kind: 'thinking', text: this.thinking })
    if (this.text.trim() !== '') {
      this.options.sink.event({ kind: 'text', text: this.text })
      this.said = this.said === '' ? this.text : `${this.said}\n${this.text}`
    }
    this.text = ''
    this.thinking = ''
  }

  private async call(method: string, params: unknown, timeoutMilliseconds: number | null = JsonRpcLines.timeoutMillisecondsConst): Promise<unknown> {
    try { return await this.rpc.request(method, params, timeoutMilliseconds) }
    catch (error) {
      if (error instanceof JsonRpcError && error.code === AntigravityAcp.authRequiredCodeConst) throw new AntigravityAcpFailure('login-missing', ErrorText.of(error))
      throw new AntigravityAcpFailure('driver-crashed', ErrorText.of(error))
    }
  }

  private broken(problem: JsonRpcLinesBreak): void {
    if (this.stopping) return
    const kind = problem.kind
    if (kind === 'line-too-long') this.refuse('driver-incompatible', problem.detail)
    else if (kind === 'closed') {
      // The exit of the process reports the end with its code and stderr.
    } else throw new Error(`Unknown JSON-RPC break: ${JSON.stringify(kind satisfies never)}`)
  }

  private refuse(error: AgentTaskErrorKind, detail: string): void {
    this.stopping = true
    this.rpc.close()
    void this.options.server.stop(0)
    this.options.sink.failed(error, detail)
  }

  private withStderr(detail: string): string {
    const tail = this.stderr.trim()
    return tail === '' ? detail : `${detail}: ${tail}`
  }

  private static read<T>(schema: z.ZodType<T>, value: unknown, what: string): T {
    const parsed = schema.safeParse(value)
    if (!parsed.success) throw new AntigravityAcpFailure('driver-incompatible', `agy acp answered ${what} in a shape this Jamat does not read`)
    return parsed.data
  }

  private static chunkOf(content: unknown): string {
    const record = JsonShape.record(content) ?? {}
    return record.type === 'text' && typeof record.text === 'string' ? record.text : ''
  }

  /** One line of a tool call: the command, the path, else its title or its input as JSON. */
  private static summaryOf(call: Record<string, unknown>): string {
    const input = JsonShape.record(call.rawInput) ?? {}
    const named = [input.CommandLine, input.command, input.Path, input.path, call.title]
      .find((value): value is string => typeof value === 'string' && value !== '')
    return AntigravityAcp.clip(named ?? JSON.stringify(call.rawInput ?? {}))
  }

  private static clip(text: string): string {
    return text.length > AntigravityAcp.summaryLimitConst ? `${text.slice(0, AntigravityAcp.summaryLimitConst)}...` : text
  }
}

