import { z } from 'zod'

/** The pre- and post-actions of a ticket session, in the order they run. */
export type TicketLogStep = 'resolved' | 'assigned' | 'worktree' | 'prompt' | 'closed' | 'moved' | 'released'
/** One action of an attempt, kept on its group so it outlives the session record. `prompt` names the session. */
export interface TicketLogEntry { at: number; attempt: string; step: TicketLogStep; state: 'done' | 'failed'; detail: string; sessionId?: string }
/** One row of a ticket session's Session actions. */
export interface TicketLogRow { at: number; title: string; state: 'done' | 'failed'; detail: string }

export const ticketLogEntrySchema: z.ZodType<TicketLogEntry> = z.object({
  at: z.number().finite().nonnegative(), attempt: z.string().min(1),
  step: z.enum(['resolved', 'assigned', 'worktree', 'prompt', 'closed', 'moved', 'released']),
  state: z.enum(['done', 'failed']), detail: z.string(), sessionId: z.string().optional(),
})

/** The action log of a ticket group: appended per attempt, read per session. */
export class TicketLog {
  /** A group keeps its newest entries; older attempts leave first. */
  static readonly entriesMaxConst = 200

  static appended(log: readonly TicketLogEntry[] | undefined, entry: TicketLogEntry): TicketLogEntry[] {
    return [...log ?? [], entry].slice(-TicketLog.entriesMaxConst)
  }

  static has(log: readonly TicketLogEntry[] | undefined, attempt: string, step: TicketLogStep): boolean {
    return (log ?? []).some((entry) => entry.attempt === attempt && entry.step === step)
  }

  /** The attempts whose prompt went to `sessionId`. */
  static attemptsOf(log: readonly TicketLogEntry[] | undefined, sessionId: string): string[] {
    return (log ?? []).filter((entry) => entry.step === 'prompt' && entry.sessionId === sessionId).map((entry) => entry.attempt)
  }

  static rowsOf(log: readonly TicketLogEntry[] | undefined, attempts: ReadonlySet<string>): TicketLogRow[] {
    return (log ?? []).filter((entry) => attempts.has(entry.attempt))
      .map((entry) => ({ at: entry.at, title: TicketLog.titleOf(entry.step), state: entry.state, detail: entry.detail }))
  }

  private static titleOf(step: TicketLogStep): string {
    switch (step) {
      case 'resolved': return 'Ticket resolved'
      case 'assigned': return 'Assigned'
      case 'worktree': return 'Worktree'
      case 'prompt': return 'Prompt sent'
      case 'closed': return 'Closed'
      case 'moved': return 'Moved to implement'
      case 'released': return 'Released'
      default: throw new Error(`Unknown ticket log step ${String(step satisfies never)}`)
    }
  }
}
