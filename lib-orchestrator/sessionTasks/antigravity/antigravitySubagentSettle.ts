import { AntigravityShellScan } from './antigravityShellScan'

/**
 * Whether one Antigravity sub-agent has finished, from its own transcript rows in order.
 *
 * A text-only `DONE` answer ends the sub-agent's turn. It is finished only when no background task
 * it started is still running: Antigravity ends the turn with a line such as `Running the final 5
 * tests.` while the task runs, and the task's completion message wakes it again (2026-12-16, a
 * worker that read as finished for an hour turned its parent session idle).
 */
export class AntigravitySubagentSettle {
  private readonly subagentId: string
  private readonly openTasks = new Set<string>()
  private answeredAt: number | null = null

  constructor(subagentId: string) {
    this.subagentId = subagentId
  }

  apply(row: Record<string, unknown>, at: number): void {
    if (row['type'] === 'PLANNER_RESPONSE') {
      const toolCalls = Array.isArray(row['tool_calls']) ? row['tool_calls'] : []
      const text = typeof row['content'] === 'string' ? row['content'].trim() : ''
      if (toolCalls.length > 0) this.answeredAt = null
      else if (text.length > 0 && row['status'] === 'DONE') this.answeredAt = at
      return
    }
    const task = AntigravityShellScan.taskEventOf(row)
    if (task === null || task.conversationId !== this.subagentId) return
    if (task.event === 'launched') this.openTasks.add(task.taskId)
    else if (task.event === 'ended') this.openTasks.delete(task.taskId)
    else throw new Error(`Unknown Antigravity task event: ${JSON.stringify(task.event satisfies never)}`)
  }

  /** When the sub-agent finished; null while it works or waits on a background task of its own. */
  settledAt(): number | null {
    return this.openTasks.size === 0 ? this.answeredAt : null
  }
}
