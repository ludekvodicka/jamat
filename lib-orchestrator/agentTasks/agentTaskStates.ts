import type { AgentTaskAction, AgentTaskLiveState, AgentTaskPending, AgentTaskSpec, AgentTaskState } from './agentTasksApi.types'

/** The one state table of a task; a move outside it is a bug and throws. */
export class AgentTaskStates {
  static readonly liveConst: readonly AgentTaskLiveState[] = ['starting', 'running', 'waiting-person', 'cancelling', 'handing-off']

  /**
   * An ended task with a native id moves to `handed-off` (Open in terminal) and an interrupted one to
   * `starting` (Continue, U17); nothing else leaves an end.
   */
  private static readonly movesConst: Readonly<Record<AgentTaskState, readonly AgentTaskState[]>> = {
    'starting': ['running', 'cancelling', 'handing-off', 'failed', 'cancelled', 'interrupted'],
    'running': ['waiting-person', 'cancelling', 'handing-off', 'completed', 'result-invalid', 'failed', 'cancelled', 'interrupted'],
    'waiting-person': ['running', 'cancelling', 'handing-off', 'failed', 'cancelled', 'interrupted'],
    'cancelling': ['cancelled', 'failed', 'interrupted'],
    'handing-off': ['handed-off', 'interrupted', 'failed'],
    'completed': ['handed-off'],
    'result-invalid': ['handed-off'],
    'failed': ['handed-off'],
    'cancelled': ['handed-off'],
    'interrupted': ['handed-off', 'starting'],
    'handed-off': [],
  }

  static live(state: AgentTaskState): state is AgentTaskLiveState {
    return (AgentTaskStates.liveConst as readonly AgentTaskState[]).includes(state)
  }

  static canMove(from: AgentTaskState, to: AgentTaskState): boolean {
    return AgentTaskStates.movesConst[from].includes(to)
  }

  static checkMove(from: AgentTaskState, to: AgentTaskState): void {
    if (!AgentTaskStates.canMove(from, to)) throw new Error(`Agent task cannot move from ${from} to ${to}`)
  }

  /** What row and pane offer; decided here so every surface offers the same. */
  static actionsOf(task: { state: AgentTaskState; nativeSessionId: string | null; pending: readonly AgentTaskPending[]; decisions: readonly unknown[];
    spec: Pick<AgentTaskSpec, 'link'> }): AgentTaskAction[] {
    const actions: AgentTaskAction[] = []
    const state = task.state
    const canOpenInTerminal = task.nativeSessionId !== null && task.spec.link.parentSessionId !== null
    if (state === 'starting' || state === 'running' || state === 'waiting-person') {
      if (task.pending.some((one) => one.kind === 'question')) actions.push('answer')
      if (task.pending.some((one) => one.kind === 'permission')) actions.push('permission')
      actions.push('cancel')
      if (canOpenInTerminal) actions.push('open-in-terminal')
    } else if (state === 'cancelling' || state === 'handing-off' || state === 'handed-off') {
      // nothing: the task is on its way out, or a terminal owns it now
    } else if (state === 'completed' || state === 'result-invalid' || state === 'failed' || state === 'cancelled' || state === 'interrupted') {
      if (canOpenInTerminal) actions.push('open-in-terminal')
      if (state === 'interrupted' && task.nativeSessionId !== null) actions.push('continue')
    } else throw new Error(`Unknown agent task state: ${JSON.stringify(state satisfies never)}`)
    if (task.decisions.length > 0 && state !== 'handed-off') actions.push('override')
    return actions
  }
}
