import type { RemoteControlTerminalDeliverFailureData } from '../../../lib-orchestrator/remoteControl/remoteControlApi.types'
import { RemoteControlDeliverConst } from '../../../lib-orchestrator/remoteControl/remoteControlProtocol'
import { RemoteControlTerminal } from '../../../lib-orchestrator/remoteControl/remoteControlTerminal'
import type {
  SessionManager,
  SessionNotifyClearDraftResult,
  SessionNotifyComposerState,
  SessionNotifyDeliverResult,
  SessionNotifyPort,
  SessionNotifyReadDraftResult,
} from '../../../lib-orchestrator/sessionManager/sessionManager'
import type { SessionTranscriptAccess } from '../sessionTranscript/sessionTranscriptAccess'

/**
 * The wake-up line, typed through the same terminal the control API delivers
 * through, so it shares its one-delivery-at-a-time guard. Only into an empty composer: a draft, a
 * dialog or a session that does not run returns a typed deferral. A line that reached the composer
 * without a proven submit is `typed`: delivered on record, never typed again, and holding the
 * session's idle gate as pending input until its turn shows in the transcript.
 */
export class SessionNotifyDelivery implements SessionNotifyPort {
  /** Short: a composer that is not empty now is tried again on the notifier's pace, not waited for. */
  private static readonly readyTimeoutMillisecondsConst = 5_000
  private readonly sessions: Pick<
    SessionManager,
    'snapshot' | 'deliveryPending' | 'terminalComposer' | 'terminalComposerContent' | 'lastUserInputAt'
  >
  private readonly terminal: Pick<RemoteControlTerminal, 'deliver' | 'resubmitDraft' | 'take'>
  private readonly transcripts: Pick<SessionTranscriptAccess, 'read'>
  /** Normalized composer text of lines that stopped at `draft-remains`, keyed by session and text. */
  private readonly stuckDrafts: Map<string, string>

  constructor(
    sessions: Pick<
      SessionManager,
      'snapshot' | 'deliveryPending' | 'terminalComposer' | 'terminalComposerContent' | 'lastUserInputAt'
    >,
    terminal: Pick<RemoteControlTerminal, 'deliver' | 'resubmitDraft' | 'take'>,
    transcripts: Pick<SessionTranscriptAccess, 'read'>,
  ) {
    this.sessions = sessions
    this.terminal = terminal
    this.transcripts = transcripts
    this.stuckDrafts = new Map()
  }

  async deliver(sessionId: string, text: string, since: number): Promise<SessionNotifyDeliverResult> {
    const key = SessionNotifyDelivery.keyOf(sessionId, text)
    const session = this.sessions.snapshot().sessions.find((candidate) => candidate.sessionId === sessionId)
    // A shell has no composer to type into, so it never will have one.
    if (session === undefined || session.kind !== 'agent') return 'gone'
    // Ended/lost sessions keep silent 24 h transient retries; only starting/live sessions with a dead runtime surface `not-live`.
    if (session.life === 'ended' || session.life === 'lost') return { kind: 'deferred', reason: 'transient' }
    else if (session.life !== 'live' && session.life !== 'starting')
      throw new Error(`Unknown session life: ${JSON.stringify(session.life satisfies never)}`)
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
    if (data?.typed === true) {
      if (data.reason === 'draft-remains' && data.composer?.state === 'text')
        this.stuckDrafts.set(key, RemoteControlTerminal.normalized(data.composer.text))
      else if (data.reason === 'text-not-visible')
        this.stuckDrafts.set(key, '')
      return 'typed'
    }
    const reason = data?.reason
    if (reason === undefined) return { kind: 'deferred', reason: 'transient' }
    if (reason === 'shell-session') return 'gone'
    else if (reason === 'foreign-draft') return this.foreignDraftDeferral(sessionId, data)
    else if (reason === 'dialog') return { kind: 'deferred', reason: 'dialog' }
    else if (reason === 'not-live') {
      const current = this.sessions.snapshot().sessions.find((candidate) => candidate.sessionId === sessionId)
      if (current !== undefined && (current.life === 'live' || current.life === 'starting'))
        return { kind: 'deferred', reason: 'not-live' }
      return { kind: 'deferred', reason: 'transient' }
    } else if (
      reason === 'in-flight'
      || reason === 'read-only'
      || reason === 'not-ready'
      || reason === 'disconnected'
      || reason === 'reattached'
      || reason === 'exited'
      || reason === 'failed'
      || reason === 'text-not-visible'
      || reason === 'draft-remains'
      || reason === 'unproven'
    ) return { kind: 'deferred', reason: 'transient' }
    else throw new Error(`Unknown deliver failure reason: ${JSON.stringify(reason satisfies never)}`)
  }

  async composerState(sessionId: string): Promise<SessionNotifyComposerState> {
    const session = this.sessions.snapshot().sessions.find((candidate) => candidate.sessionId === sessionId)
    if (session === undefined || session.kind !== 'agent') return 'not-live'
    if (session.life === 'ended' || session.life === 'lost') return 'not-live'
    else if (session.life !== 'live' && session.life !== 'starting')
      throw new Error(`Unknown session life: ${JSON.stringify(session.life satisfies never)}`)
    const read = await this.sessions.terminalComposer(sessionId)
    if (!read.ok) {
      if (read.code === 'unknown-session' || read.code === 'not-live' || read.code === 'not-agent') return 'not-live'
      else if (read.code === 'no-projection') return 'working'
      else throw new Error(`Unknown terminalComposer error: ${JSON.stringify(read.code satisfies never)}`)
    }
    const reading = read.reading
    if (!reading.alive) return 'not-live'
    if (reading.hint === 'blocked' || reading.hint === 'waiting') return 'dialog'
    const composer = reading.composer
    if (composer.state === 'empty') return 'empty'
    else if (composer.state === 'text') return 'text'
    else if (composer.state === 'absent') return 'working'
    else throw new Error(`Unknown composer state: ${JSON.stringify(composer satisfies never)}`)
  }

  async readDraft(sessionId: string): Promise<SessionNotifyReadDraftResult> {
    const read = await this.sessions.terminalComposerContent(sessionId)
    if (!read.ok) {
      if (read.code === 'unknown-session') return { ok: false, code: 'unavailable', detail: 'The session no longer exists' }
      else if (read.code === 'not-live') return { ok: false, code: 'unavailable', detail: 'The session is not live' }
      else if (read.code === 'not-agent') return { ok: false, code: 'unavailable', detail: 'The session is not an agent session' }
      else if (read.code === 'no-projection' || read.code === 'no-viewport')
        return { ok: false, code: 'unavailable', detail: 'The terminal composer is not readable right now' }
      else throw new Error(`Unknown terminalComposerContent error: ${JSON.stringify(read.code satisfies never)}`)
    }
    const reading = read.reading
    if (!reading.alive) return { ok: false, code: 'unavailable', detail: 'The session is not alive' }
    if (reading.hint === 'blocked' || reading.hint === 'waiting')
      return { ok: false, code: 'conflict', detail: 'The agent is showing a dialog' }
    const content = reading.content
    if (content.kind === 'empty') return { ok: true, draft: null }
    else if (content.kind === 'text') return { ok: true, draft: content.text }
    else if (content.kind === 'clipped')
      return { ok: false, code: 'conflict', detail: 'The prompt is taller than the window shows; copy and clear it manually' }
    else if (content.kind === 'placeholder')
      return { ok: false, code: 'conflict', detail: 'The prompt holds a collapsed paste or an image; copy and clear it manually' }
    else if (content.kind === 'absent')
      return { ok: false, code: 'conflict', detail: 'No whole prompt box was recognized' }
    else throw new Error(`Unknown composer content: ${JSON.stringify(content satisfies never)}`)
  }

  /**
   * Reuses `RemoteControlTerminal.take` so the draft is verified under the per-session delivery lock
   * and erased with DEL only (never Esc/Ctrl+U/Ctrl+C). A changed draft refuses before any byte leaves.
   */
  async clearDraft(sessionId: string, expectedDraft: string): Promise<SessionNotifyClearDraftResult> {
    const taken = await this.terminal.take(sessionId, async (text) => {
      if (text !== expectedDraft)
        return { ok: false, detail: 'The composer draft changed before it could be cleared' }
      return { ok: true }
    })
    if (taken.kind === 'taken' || taken.kind === 'empty') return { ok: true }
    else if (taken.kind === 'partial') return { ok: false, code: 'conflict', detail: taken.detail }
    else if (taken.kind === 'refused') {
      if (
        taken.reason === 'keep-refused'
        || taken.reason === 'dialog'
        || taken.reason === 'no-prompt'
        || taken.reason === 'too-tall'
        || taken.reason === 'placeholder'
        || taken.reason === 'in-flight'
      ) return { ok: false, code: 'conflict', detail: taken.detail }
      else if (
        taken.reason === 'unknown-session'
        || taken.reason === 'not-live'
        || taken.reason === 'not-agent'
        || taken.reason === 'unreadable'
        || taken.reason === 'read-only'
        || taken.reason === 'unavailable'
        || taken.reason === 'failed'
      ) return { ok: false, code: 'unavailable', detail: taken.detail }
      else throw new Error(`Unknown take refusal: ${JSON.stringify(taken.reason satisfies never)}`)
    } else throw new Error(`Unknown take result: ${JSON.stringify(taken satisfies never)}`)
  }

  lastUserInputAt(sessionId: string): number | null {
    return this.sessions.lastUserInputAt(sessionId)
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
    } else if (outcome === 'draft-remains') return false
    else if (outcome === 'unproven' || outcome === 'gone') {
      this.stuckDrafts.delete(key)
      return false
    } else throw new Error(`Unknown resubmit outcome: ${JSON.stringify(outcome satisfies never)}`)
  }

  holding(sessionId: string, held: boolean): void {
    if (!held) {
      const prefix = `${sessionId}\n`
      for (const key of this.stuckDrafts.keys())
        if (key.startsWith(prefix)) this.stuckDrafts.delete(key)
    }
    this.sessions.deliveryPending(sessionId, held)
  }

  private async foreignDraftDeferral(
    sessionId: string,
    data: Partial<RemoteControlTerminalDeliverFailureData> | undefined,
  ): Promise<SessionNotifyDeliverResult> {
    const fallbackDraft = data?.composer?.state === 'text' ? data.composer.text : undefined
    const read = await this.sessions.terminalComposerContent(sessionId)
    if (read.ok && read.reading.alive) {
      const content = read.reading.content
      if (content.kind === 'text')
        return { kind: 'deferred', reason: 'foreign-draft', draft: content.text, hasDraft: true, draftCopyable: true }
      else if (content.kind === 'clipped' || content.kind === 'placeholder')
        return { kind: 'deferred', reason: 'foreign-draft', draft: fallbackDraft, hasDraft: true, draftCopyable: false }
      else if (content.kind === 'empty')
        return { kind: 'deferred', reason: 'foreign-draft', hasDraft: false, draftCopyable: false }
      else if (content.kind === 'absent')
        return { kind: 'deferred', reason: 'foreign-draft', draft: fallbackDraft, hasDraft: fallbackDraft !== undefined && fallbackDraft.length > 0, draftCopyable: false }
      else throw new Error(`Unknown composer content: ${JSON.stringify(content satisfies never)}`)
    }
    return {
      kind: 'deferred',
      reason: 'foreign-draft',
      draft: fallbackDraft,
      hasDraft: fallbackDraft !== undefined && fallbackDraft.length > 0,
      draftCopyable: false,
    }
  }

  private static keyOf(sessionId: string, text: string): string {
    return `${sessionId}\n${text}`
  }
}
