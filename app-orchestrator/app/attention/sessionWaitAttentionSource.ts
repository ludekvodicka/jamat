import type { SessionsSnapshot } from '../../../lib-orchestrator/sessionManager/sessionManagerApi.types'
import type { TabRequestPort } from '../../../lib-orchestrator/shared/tabRequestPort.types'
import type { AttentionItem, AttentionSource } from './attentionSource.types'

export interface SessionWaitAttentionSourcePorts {
  snapshot(): Pick<SessionsSnapshot, 'reconciled' | 'sessions'>
  tabs: Pick<TabRequestPort, 'panelsOfSession'>
  openWorkflow(sessionId: string, tabTitle: string): Promise<string | null>
  showSession(sessionId: string, tabTitle: string): Promise<string | null>
}

/**
 * Live session-level waits from the reconciled sessions snapshot:
 * - `setup-approval`: a session blocked until the person approves its setup commands in Session actions.
 * - `agent-waiting`: a live non-script agent session waiting for an answer or permission (`activity === 'waiting'`).
 * - `wake-blocked`: a non-working agent session with a surfaced `foreign-draft` or `not-live` blocked wake (`dialog` is covered by `agent-waiting`).
 */
export class SessionWaitAttentionSource implements AttentionSource {
  private readonly ports: SessionWaitAttentionSourcePorts

  constructor(ports: SessionWaitAttentionSourcePorts) {
    this.ports = ports
  }

  read(): readonly AttentionItem[] {
    const snapshot = this.ports.snapshot()
    if (!snapshot.reconciled) return []
    const items: AttentionItem[] = []
    for (const session of snapshot.sessions) {
      if (session.awaitsSetupApproval === true)
        items.push({
          key: `setup:${session.sessionId}`,
          kind: 'setup-approval',
          sessionId: session.sessionId,
          panelId: this.panelIdOf(session.sessionId),
          title: session.tabTitle,
          endsByPersonOnly: true,
          show: () => this.ports.openWorkflow(session.sessionId, session.tabTitle),
        })
      if (session.script === undefined && session.kind === 'agent' && session.life === 'live' && session.activity === 'waiting')
        items.push({
          key: `agent-waiting:${session.sessionId}`,
          kind: 'agent-waiting',
          sessionId: session.sessionId,
          panelId: this.panelIdOf(session.sessionId),
          title: session.tabTitle,
          show: () => this.ports.showSession(session.sessionId, session.tabTitle),
        })
      const blocked = session.blockedNotifies ?? []
      const surfaced = blocked.find((item) => item.reason === 'foreign-draft' || item.reason === 'not-live')
      if (session.script === undefined && surfaced !== undefined && session.activity !== 'working')
        items.push({
          key: `wake-blocked:${session.sessionId}`,
          kind: 'wake-blocked',
          sessionId: session.sessionId,
          panelId: this.panelIdOf(session.sessionId),
          title: session.tabTitle,
          show: () => this.ports.showSession(session.sessionId, session.tabTitle),
        })
    }
    return items
  }

  private panelIdOf(sessionId: string): string | null {
    return this.ports.tabs.panelsOfSession(sessionId)[0]?.panel.panelId ?? null
  }
}
