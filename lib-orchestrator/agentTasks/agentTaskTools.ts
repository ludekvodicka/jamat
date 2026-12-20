import { createHash, timingSafeEqual } from 'node:crypto'
import type { AgentTasks, AgentTaskToolHolder } from './agentTasks'
import type { AgentTaskDecision, AgentTaskOverrideOption, AgentTaskSpec, AgentTaskToolAnswer, AgentTaskToolRequest } from './agentTasksApi.types'
import { JamatTools, type JamatConflictDecideInput } from './jamatTools'

/** Where a consumer's tool takes effect; the composition wires each tool to its owner. */
export interface AgentTaskDecisionPort {
  /**
   * Applies one conflict decision for the task; `text` goes back to the model, `overrideOptions` are
   * what the person may choose instead later (D16).
   */
  conflictDecide(task: { taskId: string; spec: AgentTaskSpec }, input: JamatConflictDecideInput)
    : Promise<{ ok: true; text: string; overrideOptions: readonly AgentTaskOverrideOption[] } | { ok: false; detail: string }>
  /** Applies the person's override of one decision the task recorded; refused where the consumer cannot apply it now. */
  conflictOverride(task: { taskId: string; parentSessionId: string }, decision: AgentTaskDecision, option: string)
    : Promise<{ ok: true } | { ok: false; detail: string }>
}

export interface AgentTaskToolsOptions {
  tasks: AgentTasks
  decisions: Pick<AgentTaskDecisionPort, 'conflictDecide'>
  /** Whether the hand-off terminal of a task still runs; its token stays valid while it does (D9). */
  terminalLive(taskId: string): boolean
}

/**
 * The endpoint behind `jamat-mcp`: one Jamat tool call, checked against the task-bound token and the
 * task's allow-list before it reaches the facade or a consumer's port (D9, D10).
 */
export class AgentTaskTools {
  /** The same answer for an unknown task, a wrong token and a task that may no longer act. */
  static readonly refusedConst: AgentTaskToolAnswer = { ok: false, text: 'Refused' }
  static readonly askedTextConst = 'Your question waits for the person. End your turn now; the answer starts your next turn.'
  static readonly submittedTextConst = 'The result was accepted. End your turn now.'
  private readonly options: AgentTaskToolsOptions

  constructor(options: AgentTaskToolsOptions) {
    this.options = options
  }

  static sameToken(expected: string, given: string): boolean {
    return timingSafeEqual(createHash('sha256').update(expected).digest(), createHash('sha256').update(given).digest())
  }

  async call(request: AgentTaskToolRequest): Promise<AgentTaskToolAnswer> {
    const task = this.options.tasks.toolHolder(request.taskId)
    if (task === null || !AgentTaskTools.sameToken(task.token, request.token) || !this.mayAct(task)) return AgentTaskTools.refusedConst
    if (!(JamatTools.allowedFor(task.spec, task.capabilities) as readonly string[]).includes(request.tool))
      return { ok: false, text: `The tool ${request.tool} is not available to this task` }
    const parsed = JamatTools.parse(request.tool, request.input)
    if (!parsed.ok) return { ok: false, text: parsed.detail }
    const tool = parsed.tool
    switch (tool.name) {
      case 'operator_ask': return this.ask(task, tool.input.question)
      case 'result_submit': return this.submit(task, tool.input)
      case 'conflict_decide': return this.decide(task, tool.input)
      default: throw new Error(`Unknown Jamat tool: ${JSON.stringify(tool satisfies never)}`)
    }
  }

  private mayAct(task: AgentTaskToolHolder): boolean {
    const state = task.state
    switch (state) {
      case 'starting': case 'running': case 'waiting-person': return true
      case 'handed-off': return this.options.terminalLive(task.taskId)
      case 'cancelling': case 'handing-off': case 'completed': case 'result-invalid':
      case 'failed': case 'cancelled': case 'interrupted': return false
      default: throw new Error(`Unknown agent task state: ${JSON.stringify(state satisfies never)}`)
    }
  }

  private ask(task: AgentTaskToolHolder, question: string): AgentTaskToolAnswer {
    const asked = this.options.tasks.ask(task.taskId, question)
    return asked.ok ? { ok: true, text: AgentTaskTools.askedTextConst } : { ok: false, text: asked.detail }
  }

  private submit(task: AgentTaskToolHolder, value: Record<string, unknown>): AgentTaskToolAnswer {
    const submitted = this.options.tasks.submit(task.taskId, value)
    return submitted.ok ? { ok: true, text: AgentTaskTools.submittedTextConst } : { ok: false, text: `The result was not accepted: ${submitted.detail}` }
  }

  private async decide(task: AgentTaskToolHolder, input: JamatConflictDecideInput): Promise<AgentTaskToolAnswer> {
    if (task.spec.link.parentSessionId === null) return { ok: false, text: 'The agent task has no parent session' }
    const applied = await this.options.decisions.conflictDecide({ taskId: task.taskId, spec: task.spec }, input)
    if (!applied.ok) return { ok: false, text: applied.detail }
    const recorded = await this.options.tasks.recordDecision(task.taskId,
      { subject: input.path, choice: input.option, reason: input.reason, overrideOptions: applied.overrideOptions })
    return recorded.ok ? { ok: true, text: applied.text } : { ok: false, text: recorded.detail }
  }
}
