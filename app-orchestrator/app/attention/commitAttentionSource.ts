import type { SessionInfo } from '../../../lib-orchestrator/sessionManager/sessionManagerApi.types'
import type { TabRequestPort } from '../../../lib-orchestrator/shared/tabRequestPort.types'
import type { VersioningCommitOpenSessions } from '../../../lib-orchestrator/versioning/versioningCommit'
import type { VersioningCommitManager } from '../versioning/versioningCommitManager'
import type { AttentionItem, AttentionSource } from './attentionSource.types'

export type LocalCommitReview = NonNullable<VersioningCommitOpenSessions['reviews']>[number]

export interface ProjectedCommitAttention {
  id: string
  sessionId: string
  panelId: string | null
  title: string
}

export interface CommitAttentionSourcePorts {
  commits: Pick<VersioningCommitManager, 'openSessions'>
  snapshot(): { reconciled: boolean; sessions: readonly Pick<SessionInfo, 'sessionId' | 'tabTitle'>[] }
  projected(): readonly ProjectedCommitAttention[]
  isOpening?(sessionId: string): boolean
  tabs: Pick<TabRequestPort, 'panelsOfSession'>
  showLocal(review: LocalCommitReview, title: string): Promise<string | null>
  showProjected(id: string): Promise<string | null>
}

/**
 * Live pending commit reviews: local non-workflow drafts from `VersioningCommitManager` and
 * projected remote reviews held by `TabControlBroker`. Finish reviews (`workflow: true`) live
 * inside Session actions and are owned by `MergeAttentionSource` so one waiting Finish is never
 * counted twice.
 */
export class CommitAttentionSource implements AttentionSource {
  private readonly ports: CommitAttentionSourcePorts

  constructor(ports: CommitAttentionSourcePorts) {
    this.ports = ports
  }

  read(): readonly AttentionItem[] {
    const items: AttentionItem[] = []
    const snapshot = this.ports.snapshot()
    if (snapshot.reconciled) {
      const titles = new Map(snapshot.sessions.map((session) => [session.sessionId, session.tabTitle]))
      for (const review of this.ports.commits.openSessions().reviews ?? []) {
        if (review.workflow || this.ports.isOpening?.(review.sessionId) === true) continue
        const title = titles.get(review.sessionId)
        if (title === undefined) continue
        const panelId = this.ports.tabs.panelsOfSession(review.sessionId)[0]?.panel.panelId ?? null
        items.push({
          key: `commit:${review.draftId}`,
          kind: 'commit-review',
          sessionId: review.sessionId,
          panelId,
          title,
          endsByPersonOnly: true,
          show: () => this.ports.showLocal(review, title),
        })
      }
    }
    for (const projected of this.ports.projected()) {
      if (projected.panelId === null) continue
      items.push({
        key: `commit:${projected.id}`,
        kind: 'commit-review',
        sessionId: projected.sessionId,
        panelId: projected.panelId,
        title: projected.title,
        endsByPersonOnly: true,
        remote: true,
        show: () => this.ports.showProjected(projected.id),
      })
    }
    return items
  }
}
