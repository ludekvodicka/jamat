import { z } from 'zod'
import type { AgentTasks } from '../../../lib-orchestrator/agentTasks/agentTasks'
import type { AgentTaskDecisionPort, AgentTaskTools } from '../../../lib-orchestrator/agentTasks/agentTaskTools'
import type { AgentTaskAnswerBy, AgentTaskCommand, AgentTaskEvent, AgentTaskInfo, AgentTaskOpResult, AgentTaskState, AgentTaskToolAnswer,
  AgentTaskToolRequest } from '../../../lib-orchestrator/agentTasks/agentTasksApi.types'
import type { AppOperationMap } from '../../../lib-orchestrator/clientApi/appOperationMap'
import { TabControlTask } from '../../../lib-orchestrator/clientApi/tabControl'
import type { RemoteControlRegistry } from '../../../lib-orchestrator/remoteControl/remoteControlRegistry'
import type { RemoteControlStepResult, RemoteControlTabCommandDto } from '../../../lib-orchestrator/remoteControl/remoteControlApi.types'
import { RemoteControl } from '../../../lib-orchestrator/remoteControl/remoteControl'
import { RemoteControlZod } from '../../../lib-orchestrator/remoteControl/remoteControlSchemas'
import type { SessionManager } from '../../../lib-orchestrator/sessionManager/sessionManager'
import type { TabControlBroker, TabControlTaskOpenedDto } from '../tabs/tabControlBroker'

/** What opening a task needs of the window: the sessions and their tabs. */
export interface AgentTasksWindowPorts {
  sessions: Pick<SessionManager, 'snapshot'>
  tabs: Pick<TabControlBroker, 'openTask' | 'showSession'>
}

/**
 * The one door to the agent tasks of this orchestrator: the control operations (U9) and the
 * window-only operations call it, never the facade directly.
 */
export class AgentTasksOperations {
  private readonly tasks: Pick<AgentTasks, 'list' | 'read' | 'command' | 'info' | 'openInTerminal' | 'recordOverride'>
  private readonly tools: Pick<AgentTaskTools, 'call'>
  private readonly window: AgentTasksWindowPorts
  private readonly decisions: Pick<AgentTaskDecisionPort, 'conflictOverride'>

  constructor(tasks: AgentTasksOperations['tasks'], tools: Pick<AgentTaskTools, 'call'>, window: AgentTasksWindowPorts,
    decisions: Pick<AgentTaskDecisionPort, 'conflictOverride'>) {
    this.tasks = tasks
    this.tools = tools
    this.window = window
    this.decisions = decisions
  }

  /** The window-only operations; the protocol ones are `RemoteControl`'s and call the methods below. */
  register(registry: Pick<RemoteControlRegistry, 'registrar'>): void {
    const op = registry.registrar<AppOperationMap>()
    op('agentTasks.openRun', {
      kind: 'write',
      description: "Open an agent task: its pane in the parent session's split, or the session tab of the terminal it was handed to.",
      input: z.strictObject({ taskId: RemoteControlZod.text() }),
      run: async (body, context) => context.callerKind === 'window'
        ? this.openRun(body.taskId, JSON.stringify([context.callerId, context.operationId]))
        : { ok: false, error: { code: 'forbidden', detail: `agentTasks.openRun is not allowed for ${context.callerKind}` } },
    })
    // Local only (D17): a Continue runs headless on this computer's profile, which a peer does not choose.
    op('agentTasks.continue', {
      kind: 'write',
      description: 'Continue an interrupted agent task headless by its native id, on its own profile.',
      input: z.strictObject({ taskId: RemoteControlZod.text() }),
      run: async (body, context) => context.callerKind === 'window'
        ? RemoteControl.taskOutcome(await this.tasks.command(body.taskId, { kind: 'continue' }, 'window'))
        : { ok: false, error: { code: 'forbidden', detail: `agentTasks.continue is not allowed for ${context.callerKind}` } },
    })
    // Local only (D17): an override changes a file in this computer's worktree before the person's review.
    op('agentTasks.override', {
      kind: 'write',
      description: 'Override one decision of an agent task with an option it names, such as the other side of a conflicted file the merger settled.',
      input: z.strictObject({ taskId: RemoteControlZod.text(), decisionId: RemoteControlZod.text(), option: RemoteControlZod.text() }),
      run: async (body, context) => context.callerKind === 'window'
        ? RemoteControl.taskOutcome(await this.override(body.taskId, body.decisionId, body.option, 'window'))
        : { ok: false, error: { code: 'forbidden', detail: `agentTasks.override is not allowed for ${context.callerKind}` } },
    })
  }

  /**
   * The person's override of one decision (D16): only an option the decision names, applied by its
   * consumer first, then kept on the decision with who chose it. Window only (D17).
   */
  async override(taskId: string, decisionId: string, option: string, by: AgentTaskAnswerBy): Promise<AgentTaskOpResult<{ decisionId: string }>> {
    const info = this.tasks.info(taskId)
    if (info === null) return { ok: false, code: 'not-found', detail: `No agent task ${taskId}` }
    if (info.parentSessionId === null) return { ok: false, code: 'unsupported', detail: 'The agent task has no parent session' }
    const decision = info.decisions.find((one) => one.decisionId === decisionId)
    if (decision === undefined) return { ok: false, code: 'not-found', detail: `Agent task ${taskId} has no decision ${decisionId}` }
    if (!decision.overrideOptions.some((one) => one.option === option))
      return { ok: false, code: 'unsupported', detail: decision.overrideOptions.length === 0
        ? `${decision.subject} keeps no side to choose; change it in a terminal (Open in terminal)` : `${option} is no choice for ${decision.subject}` }
    const applied = await this.decisions.conflictOverride({ taskId, parentSessionId: info.parentSessionId }, decision, option)
    if (!applied.ok) return { ok: false, code: 'invalid-spec', detail: applied.detail }
    const recorded = await this.tasks.recordOverride(taskId, decisionId, option, by)
    return recorded.ok ? { ok: true, value: { decisionId } } : recorded
  }

  /** Newest first, ties by id. */
  list(): { tasks: AgentTaskInfo[] } {
    return { tasks: this.tasks.list().sort((left, right) => right.createdAt - left.createdAt || left.taskId.localeCompare(right.taskId)) }
  }

  read(taskId: string, afterSeq: number): Promise<{ info: AgentTaskInfo; events: AgentTaskEvent[] } | null> {
    return this.tasks.read(taskId, afterSeq)
  }

  command(taskId: string, command: AgentTaskCommand, by: AgentTaskAnswerBy): Promise<AgentTaskOpResult<{ state: AgentTaskState }>> {
    return this.tasks.command(taskId, command, by)
  }

  /** The window sees the terminal take the task's place: its session tab is shown once it runs. */
  async openInTerminal(taskId: string, by: AgentTaskAnswerBy): Promise<AgentTaskOpResult<{ sessionId: string }>> {
    const opened = await this.tasks.openInTerminal(taskId)
    if (opened.ok && by === 'window') {
      const session = this.window.sessions.snapshot().sessions.find((one) => one.sessionId === opened.value.sessionId)
      if (session !== undefined) await this.window.tabs.showSession(session.sessionId, session.tabTitle)
    }
    return opened
  }

  tool(request: AgentTaskToolRequest): Promise<AgentTaskToolAnswer> {
    return this.tools.call(request)
  }

  /**
   * A session record that holds the task id is the terminal the task was handed to, so its tab
   * opens; otherwise the task's pane opens in its parent's split, so it is reachable before rows exist.
   */
  async openRun(taskId: string, intentId: string): Promise<RemoteControlStepResult<{ panelId: string }>> {
    const sessions = this.window.sessions.snapshot().sessions
    const handedTo = sessions.find((session) => session.sessionId === taskId)
    if (handedTo !== undefined) {
      const panelId = await this.window.tabs.showSession(taskId, handedTo.tabTitle)
      return panelId === null ? AgentTasksOperations.failed(`The session ${taskId} could not be shown`) : { ok: true, value: { panelId } }
    }
    const opened = await this.paneOf(taskId, intentId)
    return opened.ok ? { ok: true, value: { panelId: opened.value.panelId } } : opened
  }

  holds(taskId: string): boolean {
    return this.tasks.info(taskId) !== null
  }

  /** The task's pane in its parent's split, answered as a tab open: Solve with agent shows its task there (V14). */
  async openPane(taskId: string, intentId: string): Promise<RemoteControlStepResult<RemoteControlTabCommandDto>> {
    const opened = await this.paneOf(taskId, intentId)
    return opened.ok ? { ok: true, value: { kind: 'opened', panelId: opened.value.panelId, windowId: opened.value.windowId } } : opened
  }

  private async paneOf(taskId: string, intentId: string): Promise<RemoteControlStepResult<TabControlTaskOpenedDto>> {
    const info = this.tasks.info(taskId)
    if (info === null) return { ok: false, error: { code: 'not-found', detail: `No agent task ${taskId}` } }
    if (info.parentSessionId === null) return { ok: false, error: { code: 'not-found', detail: 'The agent task has no parent session' } }
    const parent = this.window.sessions.snapshot().sessions.find((session) => session.sessionId === info.parentSessionId)
    if (parent === undefined) return { ok: false, error: { code: 'not-found', detail: `The parent session ${info.parentSessionId} of agent task ${taskId} does not exist` } }
    const task = { kind: 'agent-task' as const, taskId }
    return this.window.tabs.openTask(parent.tabTitle,
      { key: TabControlTask.keyOf(parent.sessionId, task), title: info.title, sessionId: parent.sessionId, task }, intentId)
  }

  private static failed(detail: string): RemoteControlStepResult<never> {
    return { ok: false, error: { code: 'operation-failed', detail } }
  }
}
