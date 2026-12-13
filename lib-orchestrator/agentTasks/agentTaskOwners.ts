import type { SessionLife } from '../sessionManager/records/sessionRecord.types'

/** A PTY session as the owners read it from the session snapshot. */
export interface AgentTaskTerminal {
  sessionId: string
  life: SessionLife
  nativeSessionId: string | null
}

/**
 * Who holds the conversation of a task besides its driver (D13): a live PTY session that took the
 * task id (the hand-off terminal), or one that names the same native id (a terminal the person
 * opened from history). Read from the sessions at every call, so the token of a handed-off task
 * holds only while its terminal lives and is refused once it ends or its record goes (D9).
 */
export class AgentTaskOwners {
  private readonly terminals: () => readonly AgentTaskTerminal[]

  constructor(terminals: () => readonly AgentTaskTerminal[]) {
    this.terminals = terminals
  }

  /** The live PTY session that holds the task id, else one that names its native id; null when none does. */
  terminalOf(task: { taskId: string; nativeSessionId: string | null }): string | null {
    const live = this.terminals().filter((terminal) => AgentTaskOwners.live(terminal.life))
    const owner = live.find((terminal) => terminal.sessionId === task.taskId)
      ?? live.find((terminal) => task.nativeSessionId !== null && terminal.nativeSessionId === task.nativeSessionId)
    return owner?.sessionId ?? null
  }

  /** Whether the hand-off terminal of the task, the session under its id, runs. */
  terminalLive(taskId: string): boolean {
    return this.terminals().some((terminal) => terminal.sessionId === taskId && AgentTaskOwners.live(terminal.life))
  }

  private static live(life: SessionLife): boolean {
    if (life === 'starting' || life === 'live') return true
    else if (life === 'ended' || life === 'lost') return false
    else throw new Error(`Unknown session life: ${JSON.stringify(life satisfies never)}`)
  }
}
