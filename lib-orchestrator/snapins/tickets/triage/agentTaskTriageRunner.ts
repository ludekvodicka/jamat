import type { AgentTaskBackgroundSpec, AgentTaskInfo } from '../../../agentTasks/agentTasksApi.types'
import type { TriageRunAnswer, TriageRunner, TriageRunRequest } from './triageRunner'

/** Narrow port to the agent task layer, built by the composition root (D16, S7). */
export interface TriageTaskPort {
  start(spec: AgentTaskBackgroundSpec, caller: string): Promise<{ ok: true; taskId: string } | { ok: false; detail: string }>
  whenEnded(taskId: string): Promise<AgentTaskInfo | null>
  /** Cancels the task as `'consumer'`. */
  cancel(taskId: string): Promise<void>
}

/**
 * Adapts the neutral `TriageRunner` port onto the agent task layer without importing any value from
 * `agentTasks/` (D16, S7). Each run executes in a fresh empty working directory with untrusted
 * input, shell denied, writes none, approvals ask, no tools and no questions.
 */
export class AgentTaskTriageRunner implements TriageRunner {
  static readonly kindConst = 'ticket-triage' as const
  private readonly tasks: TriageTaskPort
  private readonly emptyFolder: () => Promise<string>
  private readonly removeFolder?: (directory: string) => Promise<void>

  constructor(tasks: TriageTaskPort, emptyFolder: () => Promise<string>, removeFolder?: (directory: string) => Promise<void>) {
    this.tasks = tasks
    this.emptyFolder = emptyFolder
    this.removeFolder = removeFolder
  }

  async run(request: TriageRunRequest): Promise<TriageRunAnswer> {
    if (request.signal.aborted) return { kind: 'cancelled' }
    const cwd = await this.emptyFolder()
    try {
      if (request.signal.aborted) return { kind: 'cancelled' }
      const spec: AgentTaskBackgroundSpec = {
        kind: AgentTaskTriageRunner.kindConst,
        title: 'Ticket triage',
        conversation: { mode: 'new' },
        agent: { agentId: request.profile, ...(request.model ? { model: request.model } : {}) },
        cwd,
        readableDirs: [],
        systemAppend: request.instructions,
        prompt: request.prompt,
        questions: false,
        tools: [],
        input: 'untrusted',
        policy: { shell: 'deny', writes: 'none', approvals: 'ask' },
        result: { kind: AgentTaskTriageRunner.kindConst },
      }
      const started = await this.tasks.start(spec, request.caller)
      if (!started.ok) return { kind: 'failed', reason: started.detail, raw: '' }
      const onAbort = (): void => { void this.tasks.cancel(started.taskId) }
      if (request.signal.aborted) onAbort()
      else request.signal.addEventListener('abort', onAbort, { once: true })
      try {
        const outcome = (await this.tasks.whenEnded(started.taskId))?.outcome
        if (outcome === undefined || outcome === null) return { kind: 'failed', reason: 'the task left no record', raw: '' }
        switch (outcome.kind) {
          case 'completed': return { kind: 'ok', value: outcome.result, raw: JSON.stringify(outcome.result) ?? '' }
          case 'result-invalid': return { kind: 'failed', reason: outcome.detail, raw: outcome.raw }
          case 'failed': return { kind: 'failed', reason: `${outcome.error}: ${outcome.detail}`, raw: '' }
          case 'cancelled': return { kind: 'cancelled' }
          case 'handed-off': return { kind: 'failed', reason: `the task was opened in terminal session ${outcome.sessionId}`, raw: '' }
          case 'interrupted': return { kind: 'failed', reason: 'the task was interrupted by a client restart', raw: '' }
          default: throw new Error(`Unknown agent task outcome ${JSON.stringify(outcome satisfies never)}`)
        }
      } finally {
        request.signal.removeEventListener('abort', onAbort)
      }
    } finally {
      await this.removeFolder?.(cwd)
    }
  }
}
