import type { SDKAssistantMessage, SDKMessage, SDKResultMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import type { AgentTaskSink } from '../agentTaskDriver.types'
import type { AgentTaskErrorKind } from '../agentTasksApi.types'

/**
 * Turns the Agent SDK's messages of one task into layer events and turn ends. A message the layer
 * has no use for is reported once per type and skipped, so a newer CLI adds noise, never a failure.
 */
export class ClaudeTaskEvents {
  static readonly summaryLimitConst = 500
  /** The assistant errors that end the task with one of the layer's error kinds; any other stays text. */
  private static readonly assistantErrorsConst: Readonly<Partial<Record<NonNullable<SDKAssistantMessage['error']>, AgentTaskErrorKind>>> = {
    authentication_failed: 'login-missing',
    oauth_org_not_allowed: 'login-missing',
    rate_limit: 'usage-limit',
    billing_error: 'usage-limit',
    model_not_found: 'model-unavailable',
  }

  private readonly sink: AgentTaskSink
  private readonly report: (message: string) => void
  /** The tool of each open tool call, so its result names the tool. */
  private readonly tools: Map<string, string>
  private readonly skipped: Set<string>

  constructor(sink: AgentTaskSink, report: (message: string) => void) {
    this.sink = sink
    this.report = report
    this.tools = new Map()
    this.skipped = new Set()
  }

  /** One line of what a tool call does: the command, the file, else its input as JSON. */
  static summaryOf(tool: string, input: unknown): string {
    const fields = typeof input === 'object' && input !== null ? input as Record<string, unknown> : {}
    const named = [fields.command, fields.file_path, fields.notebook_path, fields.path, fields.pattern, fields.url]
      .find((value): value is string => typeof value === 'string' && value !== '')
    return ClaudeTaskEvents.clip(named ?? (input === undefined ? tool : JSON.stringify(input)))
  }

  static clip(text: string): string {
    return text.length > ClaudeTaskEvents.summaryLimitConst ? `${text.slice(0, ClaudeTaskEvents.summaryLimitConst)}...` : text
  }

  map(message: SDKMessage): void {
    const type = message.type
    if (type === 'assistant') this.assistant(message)
    else if (type === 'user') this.user(message)
    else if (type === 'result') this.result(message)
    else this.skip(`${type}${'subtype' in message && typeof message.subtype === 'string' ? `/${message.subtype}` : ''}`)
  }

  private assistant(message: SDKAssistantMessage): void {
    // A subagent's own frames stay inside its tool call; the task shows the call and its result.
    if (message.parent_tool_use_id !== null) return
    for (const block of message.message.content) {
      const kind = block.type
      if (kind === 'text') {
        if (block.text.trim() !== '') this.sink.event({ kind: 'text', text: block.text })
      } else if (kind === 'thinking') {
        if (block.thinking.trim() !== '') this.sink.event({ kind: 'thinking', text: block.thinking })
      } else if (kind === 'tool_use') {
        this.tools.set(block.id, block.name)
        this.sink.event({ kind: 'tool', tool: block.name, summary: ClaudeTaskEvents.summaryOf(block.name, block.input), status: 'started' })
      } else this.skip(`assistant/${kind}`)
    }
    const error = message.error
    if (error === undefined) return
    const kind = ClaudeTaskEvents.assistantErrorsConst[error]
    if (kind !== undefined) this.sink.failed(kind, `Claude reported ${error}`)
  }

  private user(message: SDKUserMessage): void {
    if (message.parent_tool_use_id !== null) return
    const content = message.message.content
    if (typeof content === 'string') return
    for (const block of content) {
      if (block.type !== 'tool_result') continue
      const tool = this.tools.get(block.tool_use_id)
      if (tool === undefined) continue
      this.tools.delete(block.tool_use_id)
      this.sink.event({ kind: 'tool', tool, summary: ClaudeTaskEvents.resultTextOf(block.content), status: block.is_error === true ? 'failed' : 'done' })
    }
  }

  private result(message: SDKResultMessage): void {
    this.sink.event({ kind: 'usage', inputTokens: message.usage.input_tokens, outputTokens: message.usage.output_tokens })
    const subtype = message.subtype
    if (subtype === 'success') this.sink.turnEnded({ structured: message.structured_output, text: message.result })
    // The layer's repair turn (D12) handles a result the runtime could not shape; the turn itself ended.
    else if (subtype === 'error_max_structured_output_retries') this.sink.turnEnded({ structured: undefined, text: message.errors.join('\n') })
    else if (subtype === 'error_during_execution' || subtype === 'error_max_turns' || subtype === 'error_max_budget_usd') {
      const reason = message.startup_failure_reason
      const detail = [subtype, reason, ...message.errors].filter((part) => part !== undefined && part !== '').join(': ')
      if (ClaudeTaskEvents.isMissingForkDetail(reason, detail)) this.sink.forkMissing(detail)
      else this.sink.failed('driver-crashed', detail)
    } else throw new Error(`Unknown Claude result: ${JSON.stringify(subtype satisfies never)}`)
  }

  static isMissingForkDetail(startupReason: string | undefined, detail: string): boolean {
    return startupReason === 'resume_target_not_found'
      || /resume_target_not_found|no conversation found with session id/i.test(detail)
  }

  private skip(kind: string): void {
    if (this.skipped.has(kind)) return
    this.skipped.add(kind)
    this.report(`Claude task: skipped the SDK message ${kind}`)
  }

  private static resultTextOf(content: unknown): string {
    if (typeof content === 'string') return ClaudeTaskEvents.clip(content.trim())
    if (!Array.isArray(content)) return ''
    return ClaudeTaskEvents.clip(content.map((part: unknown) =>
      typeof part === 'object' && part !== null && 'text' in part && typeof part.text === 'string' ? part.text : '').join('\n').trim())
  }
}
