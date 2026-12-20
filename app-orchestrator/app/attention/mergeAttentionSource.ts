import type { AgentTaskInfo } from '../../../lib-orchestrator/agentTasks/agentTasksApi.types'
import type { SessionInfo, SessionsSnapshot, WorktreeCardChip } from '../../../lib-orchestrator/sessionManager/sessionManagerApi.types'
import type { TabRequestPort } from '../../../lib-orchestrator/shared/tabRequestPort.types'
import { FinishAttention } from '../sessions/finishAttention'
import type { AttentionItem, AttentionSource } from './attentionSource.types'

export interface MergeAttentionSourcePorts {
  snapshot(): Pick<SessionsSnapshot, 'reconciled' | 'sessions'>
  tabs: Pick<TabRequestPort, 'panelsOfSession'>
  openWorkflow(sessionId: string, tabTitle: string): Promise<string | null>
  showSession(sessionId: string, tabTitle: string): Promise<string | null>
  /** The agent tasks of this computer; a live Git merge resolver task stands for its session's merge wait. */
  agentTasks?(): readonly Pick<AgentTaskInfo, 'kind' | 'parentSessionId' | 'endedAt'>[]
}

/**
 * Live merge and Finish waits from the reconciled sessions snapshot:
 * - SVN worktree Finish, Discard, Update main copy and waiting merger runs (`FinishAttention.keyOf`)
 * - Git worktree merge conflict resolution or merge failure (`session.merge`)
 * - Any open Finish/Discard/Update/Git-finish/Main-finish section in `Session actions` with a waiting step
 */
export class MergeAttentionSource implements AttentionSource {
  private readonly ports: MergeAttentionSourcePorts

  constructor(ports: MergeAttentionSourcePorts) {
    this.ports = ports
  }

  read(): readonly AttentionItem[] {
    const snapshot = this.ports.snapshot()
    if (!snapshot.reconciled) return []
    const items: AttentionItem[] = []
    for (const session of snapshot.sessions) {
      const finishKey = FinishAttention.keyOf(session, snapshot.sessions)
      if (finishKey !== null) {
        items.push(this.fromFinish(session, finishKey, snapshot.sessions))
        continue
      }
      if (session.merge !== undefined && (session.merge.phase === 'resolving' || session.merge.failure !== undefined)) {
        // While its resolver task runs the person has nothing to do here; when it waits on them, its own item says so (V26).
        if (!this.resolverTaskLive(session.sessionId)) items.push(this.fromGitMerge(session, snapshot.sessions))
        continue
      }
      if (MergeAttentionSource.hasWaitingMergeAction(session)) {
        const chip = MergeAttentionSource.chipOf(session)
        items.push({
          key: `merge:${session.sessionId}:actions`,
          kind: 'merge-wait',
          sessionId: session.sessionId,
          panelId: this.panelIdOf(session.sessionId),
          title: session.tabTitle,
          endsByPersonOnly: true,
          ...chip === undefined ? {} : { chip },
          show: () => this.ports.openWorkflow(session.sessionId, session.tabTitle),
        })
      }
    }
    return items
  }

  private fromFinish(session: SessionInfo, finishKey: string, sessions: readonly SessionInfo[]): AttentionItem {
    if (finishKey.startsWith('merger:')) {
      const mergerId = finishKey.slice('merger:'.length)
      const merger = sessions.find((candidate) => candidate.sessionId === mergerId)
      if (merger !== undefined)
        return {
          key: `merge:${session.sessionId}:${finishKey}`,
          kind: 'merge-wait',
          sessionId: merger.sessionId,
          panelId: this.panelIdOf(merger.sessionId),
          title: merger.tabTitle,
          show: () => this.ports.showSession(merger.sessionId, merger.tabTitle),
        }
    }
    const chip = MergeAttentionSource.chipOf(session)
    return {
      key: `merge:${session.sessionId}:${finishKey}`,
      kind: 'merge-wait',
      sessionId: session.sessionId,
      panelId: this.panelIdOf(session.sessionId),
      title: session.tabTitle,
      endsByPersonOnly: true,
      ...chip === undefined ? {} : { chip },
      show: () => this.ports.openWorkflow(session.sessionId, session.tabTitle),
    }
  }

  private fromGitMerge(session: SessionInfo, sessions: readonly SessionInfo[]): AttentionItem {
    const merge = session.merge!
    const resolver = merge.phase === 'resolving' && merge.resolveSessionId !== undefined
      ? sessions.find((candidate) => candidate.sessionId === merge.resolveSessionId)
      : undefined
    if (resolver !== undefined)
      return {
        key: `merge:${session.sessionId}:git:${merge.phase}:${resolver.sessionId}`,
        kind: 'merge-wait',
        sessionId: resolver.sessionId,
        panelId: this.panelIdOf(resolver.sessionId),
        title: resolver.tabTitle,
        show: () => this.ports.showSession(resolver.sessionId, resolver.tabTitle),
      }
    return {
      key: `merge:${session.sessionId}:git:${merge.phase}:${merge.failure ?? ''}`,
      kind: 'merge-wait',
      sessionId: session.sessionId,
      panelId: this.panelIdOf(session.sessionId),
      title: session.tabTitle,
      show: () => session.actions !== undefined
        ? this.ports.openWorkflow(session.sessionId, session.tabTitle)
        : this.ports.showSession(session.sessionId, session.tabTitle),
    }
  }

  private resolverTaskLive(sessionId: string): boolean {
    return (this.ports.agentTasks?.() ?? []).some((task) =>
      task.kind === 'git-merge-resolver' && task.parentSessionId === sessionId && task.endedAt === null)
  }

  private panelIdOf(sessionId: string): string | null {
    return this.ports.tabs.panelsOfSession(sessionId)[0]?.panel.panelId ?? null
  }

  private static chipOf(session: SessionInfo): WorktreeCardChip | undefined {
    const open = (session.actions?.sections ?? []).filter((section) => section.open).reverse()
    const waiting = open.find((section) => section.card?.who === 'you')
      ?? open.find((section) => section.card !== undefined)
    return waiting?.card?.chip ?? session.workflow?.card?.chip
  }

  private static hasWaitingMergeAction(session: SessionInfo): boolean {
    return session.actions?.sections.some((section) => {
      if (!section.open) return false
      const kind = section.kind
      if (kind === 'before' || kind === 'script') return false
      else if (kind === 'finish' || kind === 'discard' || kind === 'update-main' || kind === 'git-finish' || kind === 'main-finish')
        return section.rounds.some((round) => round.steps.some((step) => step.state === 'waits'))
      else throw new Error(`Unknown workflow kind: ${JSON.stringify(kind satisfies never)}`)
    }) ?? false
  }
}
