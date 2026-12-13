import type { RemoteControlTerminalDeliverFailureData } from '../../../lib-orchestrator/remoteControl/remoteControlApi.types'
import { RemoteControlDeliverConst } from '../../../lib-orchestrator/remoteControl/remoteControlProtocol'
import { RemoteControlTerminal } from '../../../lib-orchestrator/remoteControl/remoteControlTerminal'
import type { SessionManager, SessionNotifyPort } from '../../../lib-orchestrator/sessionManager/sessionManager'
import type { SessionTranscriptAccess } from '../sessionTranscript/sessionTranscriptAccess'

/**
 * The wake-up line, typed through the same terminal the control API delivers
 * through, so it shares its one-delivery-at-a-time guard. Only into an empty composer: a draft, a
 * dialog or a session that does not run is tried again later. A line that reached the composer
 * without a proven submit is `typed`: delivered on record, never typed again, and holding the
 * session's idle gate as pending input until its turn shows in the transcript.
 */
export class SessionNotifyDelivery implements SessionNotifyPort {
  /** Short: a composer that is not empty now is tried again on the notifier's pace, not waited for. */
  private static readonly readyTimeoutMillisecondsConst = 5_000
  private readonly sessions: Pick<SessionManager, 'snapshot' | 'deliveryPending'>
  private readonly terminal: Pick<RemoteControlTerminal, 'deliver' | 'resubmitDraft'>
  private readonly transcripts: Pick<SessionTranscriptAccess, 'read'>
  /** Normalized composer text of lines that stopped at `draft-remains`, keyed by session and text. */
  private readonly stuckDrafts = new Map<string, string>()

  constructor(
    sessions: Pick<SessionManager, 'snapshot' | 'deliveryPending'>,
    terminal: Pick<RemoteControlTerminal, 'deliver' | 'resubmitDraft'>,
    transcripts: Pick<SessionTranscriptAccess, 'read'>,
  ) {
    this.sessions = sessions
    this.terminal = terminal
    this.transcripts = transcripts
  }

  async deliver(sessionId: string, text: string, since: number): Promise<'delivered' | 'typed' | 'retry' | 'gone'> {
    const key = SessionNotifyDelivery.keyOf(sessionId, text)
    const session = this.sessions.snapshot().sessions.find((candidate) => candidate.sessionId === sessionId)
    // A shell has no composer to type into, so it never will have one.
    if (session === undefined || session.kind !== 'agent') return 'gone'
    if (session.life !== 'live' && session.life !== 'starting') return 'retry'
    // A line whose turn already shows, for example typed just before a crash, is not typed twice.
    if (RemoteControlTerminal.userTurnSince(await this.transcripts.read(sessionId), text, since)) {
      this.stuckDrafts.delete(key)
      return 'delivered'
    }
    const delivered = await this.terminal.deliver(sessionId, text, {
      input: 'paste',
      readyTimeoutMs: SessionNotifyDelivery.readyTimeoutMillisecondsConst,
      submitTimeoutMs: RemoteControlDeliverConst.submitTimeoutMillisecondsConst,
      queue: true,
    }, { transcript: () => this.transcripts.read(sessionId) })
    if (delivered.ok) {
      this.stuckDrafts.delete(key)
      return 'delivered'
    }
    const data = delivered.error.data as Partial<RemoteControlTerminalDeliverFailureData> | undefined
    if (data?.typed !== true) return 'retry'
    if (data.reason === 'draft-remains' && data.composer?.state === 'text')
      this.stuckDrafts.set(key, RemoteControlTerminal.normalized(data.composer.text))
    else if (data.reason === 'text-not-visible')
      this.stuckDrafts.set(key, '')
    return 'typed'
  }

  async taken(sessionId: string, text: string, since: number): Promise<boolean> {
    const key = SessionNotifyDelivery.keyOf(sessionId, text)
    if (RemoteControlTerminal.userTurnSince(await this.transcripts.read(sessionId), text, since)) {
      this.stuckDrafts.delete(key)
      return true
    }
    const expectedDraft = this.stuckDrafts.get(key)
    if (expectedDraft === undefined) return false
    const outcome = await this.terminal.resubmitDraft(sessionId, text, {
      input: 'paste',
      expectedDraft,
      submitTimeoutMs: RemoteControlDeliverConst.submitTimeoutMillisecondsConst,
      queue: true,
    }, { transcript: () => this.transcripts.read(sessionId) })
    if (outcome === 'delivered') {
      this.stuckDrafts.delete(key)
      return true
    }
    else if (outcome === 'draft-remains') return false
    else if (outcome === 'unproven' || outcome === 'gone') {
      this.stuckDrafts.delete(key)
      return false
    } else
      throw new Error(`Unknown resubmit outcome: ${JSON.stringify(outcome satisfies never)}`)
  }

  holding(sessionId: string, held: boolean): void {
    if (!held) {
      const prefix = `${sessionId}\n`
      for (const key of this.stuckDrafts.keys())
        if (key.startsWith(prefix)) this.stuckDrafts.delete(key)
    }
    this.sessions.deliveryPending(sessionId, held)
  }

  private static keyOf(sessionId: string, text: string): string {
    return `${sessionId}\n${text}`
  }
}
