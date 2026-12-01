import type { SessionManager } from '../../../lib-orchestrator/sessionManager/sessionManager'
import type { SessionActivity } from '../../../lib-orchestrator/sessionManager/sessionManagerApi.types'
import type { TabRequestPort } from '../../../lib-orchestrator/shared/tabRequestPort.types'
import { SessionsAttentionModel } from '../../../lib-orchestrator/clientApi/sessionsAttentionModel'
import type { AttentionQueue } from './attentionQueue'
import type { CompletedAttention } from '../sessions/completedAttention'
import type { FinishAttention } from '../sessions/finishAttention'
import { ErrorText } from '../../../lib-orchestrator/shared/errorText'

export class SessionAttention {
  private readonly snapshot: SessionManager['snapshot']
  private readonly finish: Pick<FinishAttention, 'seen'>
  private readonly completed: Pick<CompletedAttention, 'seen'>
  private readonly queue: Pick<AttentionQueue, 'refresh' | 'turnStarted'>
  private readonly tabs: Pick<TabRequestPort, 'panelsOfSession'>
  private readonly report: (message: string) => void
  private readonly previous = new Map<string, SessionActivity | null>()

  constructor(
    snapshot: SessionManager['snapshot'],
    finish: Pick<FinishAttention, 'seen'>,
    completed: Pick<CompletedAttention, 'seen'>,
    queue: Pick<AttentionQueue, 'refresh' | 'turnStarted'>,
    tabs: Pick<TabRequestPort, 'panelsOfSession'>,
    report: (message: string) => void,
  ) {
    this.snapshot = snapshot
    this.finish = finish
    this.completed = completed
    this.queue = queue
    this.tabs = tabs
    this.report = report
  }

  refresh(): void {
    this.queue.refresh()
  }

  /** Called on every sessions change. */
  seen(): void {
    try { this.finish.seen(this.snapshot()) }
    catch (error) { this.report(`A waiting Finish could not be told: ${ErrorText.of(error)}`) }
    try { this.completed.seen(this.snapshot()) }
    catch (error) { this.report(`A completed session could not be told: ${ErrorText.of(error)}`) }
    try { this.turns() }
    catch (error) { this.report(`A started agent turn could not be told: ${ErrorText.of(error)}`) }
  }

  private turns(): void {
    const snapshot = this.snapshot()
    if (!snapshot.reconciled) return
    const present = new Set<string>()
    for (const session of snapshot.sessions) {
      if (session.script !== undefined || session.kind !== 'agent' || session.life !== 'live') continue
      present.add(session.sessionId)
      const before = this.previous.get(session.sessionId)
      this.previous.set(session.sessionId, session.activity)
      if (SessionsAttentionModel.started(before, session.activity))
        this.queue.turnStarted(this.tabs.panelsOfSession(session.sessionId).map(owner => owner.panel.panelId))
    }
    for (const sessionId of [...this.previous.keys()]) if (!present.has(sessionId)) this.previous.delete(sessionId)
  }
}
