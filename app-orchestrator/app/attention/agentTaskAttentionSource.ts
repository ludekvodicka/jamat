import type { AgentTaskInfo } from '../../../lib-orchestrator/agentTasks/agentTasksApi.types'
import type { SessionsSnapshot } from '../../../lib-orchestrator/sessionManager/sessionManagerApi.types'
import type { TabRequestPort } from '../../../lib-orchestrator/shared/tabRequestPort.types'
import type { AttentionItem, AttentionSource } from './attentionSource.types'

export interface AgentTaskAttentionSourcePorts {
  tasks(): readonly Pick<AgentTaskInfo, 'taskId' | 'title' | 'parentSessionId' | 'state'>[]
  snapshot(): Pick<SessionsSnapshot, 'sessions'>
  tabs: Pick<TabRequestPort, 'panelsOfSession'>
  /** Opens the task's pane (`agentTasks.openRun`): the panel that shows it, or null. */
  open(taskId: string): Promise<string | null>
}

/**
 * An agent task that waits on the person (a question or a tool permission, state `waiting-person`)
 * is one `agent-waiting` item, `agent-task:<taskId>`, gone once the task runs again (D18).
 */
export class AgentTaskAttentionSource implements AttentionSource {
  private readonly ports: AgentTaskAttentionSourcePorts

  constructor(ports: AgentTaskAttentionSourcePorts) {
    this.ports = ports
  }

  static keyOf(taskId: string): string {
    return `agent-task:${taskId}`
  }

  read(): readonly AttentionItem[] {
    const sessions = this.ports.snapshot().sessions
    return this.ports.tasks().flatMap((task) => {
      if (task.state !== 'waiting-person' || task.parentSessionId === null) return []
      const parent = sessions.find((session) => session.sessionId === task.parentSessionId)
      return [{
        key: AgentTaskAttentionSource.keyOf(task.taskId),
        kind: 'agent-waiting' as const,
        sessionId: task.parentSessionId,
        panelId: this.ports.tabs.panelsOfSession(task.parentSessionId)[0]?.panel.panelId ?? null,
        title: parent === undefined ? task.title : `${parent.tabTitle} · ${task.title}`,
        show: () => this.ports.open(task.taskId),
      }]
    })
  }
}
