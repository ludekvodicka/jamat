import { AgentSettings } from '../../../lib-orchestrator/clientApi/agentSettings'
import type { WorktreeSettingsValue } from '../../../lib-orchestrator/clientApi/worktreeSettings'
import type { RemoteControlTerminalDeliverFailureData } from '../../../lib-orchestrator/remoteControl/remoteControlApi.types'
import { RemoteControlDeliverConst } from '../../../lib-orchestrator/remoteControl/remoteControlProtocol'
import { RemoteControlTerminal } from '../../../lib-orchestrator/remoteControl/remoteControlTerminal'
import type { ContinuationStepOutcome } from '../../../lib-orchestrator/sessionManager/continuation/mainCopyContinuation'
import type { SessionRecordContinuation } from '../../../lib-orchestrator/sessionManager/records/sessionRecord.types'
import type { SessionInfo } from '../../../lib-orchestrator/sessionManager/sessionManagerApi.types'
import type { SessionTranscriptAccess } from '../sessionTranscript/sessionTranscriptAccess'

export type ContinuationDeliveryResult = ContinuationStepOutcome & { exited?: true }

export interface ContinuationDeliveryDeps {
  terminal: Pick<RemoteControlTerminal, 'deliver'>
  transcripts: Pick<SessionTranscriptAccess, 'read'>
  worktreeSettings: () => Pick<WorktreeSettingsValue, 'continuePrompt'>
  agentLanguage: () => string | undefined
  sessionOf?: (sessionId: string) => Pick<SessionInfo, 'life' | 'endedReason' | 'exitCode'> | null
  pause?: (milliseconds: number) => Promise<void>
  now?: () => number
  readyBudgetMs?: number
}

/**
 * Formats and delivers the post-continue prompt to a session resumed in the main copy (D7).
 *
 * Uses `RemoteControlTerminal.deliver` with paste input, readiness wait and transcript proof (the
 * `LimitRecoveryDelivery` pattern). Paths with shell metacharacters (`&`, `%`, `$`) pass verbatim
 * via callback replacement and bracketed paste.
 */
export class ContinuationDelivery {
  private static readonly retryMillisecondsConst = 2_000
  private readonly terminal: Pick<RemoteControlTerminal, 'deliver'>
  private readonly transcripts: Pick<SessionTranscriptAccess, 'read'>
  private readonly worktreeSettings: () => Pick<WorktreeSettingsValue, 'continuePrompt'>
  private readonly agentLanguage: () => string | undefined
  private readonly sessionOf: ContinuationDeliveryDeps['sessionOf']
  private readonly pause: (milliseconds: number) => Promise<void>
  private readonly now: () => number
  private readonly readyBudgetMs: number

  constructor(deps: ContinuationDeliveryDeps) {
    this.terminal = deps.terminal
    this.transcripts = deps.transcripts
    this.worktreeSettings = deps.worktreeSettings
    this.agentLanguage = deps.agentLanguage
    this.sessionOf = deps.sessionOf
    this.pause = deps.pause ?? ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)))
    this.now = deps.now ?? Date.now
    this.readyBudgetMs = deps.readyBudgetMs ?? RemoteControlDeliverConst.readyTimeoutMaximumMillisecondsConst
  }

  /** Formats the continue prompt with revisions, main-copy path and the configured agent language. */
  formatPrompt(continuation: Pick<SessionRecordContinuation, 'revisions' | 'mainDir'>, extraNote?: string): string {
    const revisions = continuation.revisions.length > 0
      ? continuation.revisions.map((revision) => `r${revision}`).join(', ')
      : 'no new revision'
    // Function replacements prevent `$&` / `$1` sequences in Windows paths from being interpreted.
    const body = this.worktreeSettings().continuePrompt
      .replaceAll('{revisions}', () => revisions)
      .replaceAll('{path}', () => continuation.mainDir)
    const combined = extraNote === undefined || extraNote.trim() === '' ? body : `${body}\n\n${extraNote.trim()}`
    return AgentSettings.appendLanguage(combined, this.agentLanguage(), '\n\n')
  }

  async deliver(sessionId: string, continuation: SessionRecordContinuation): Promise<ContinuationDeliveryResult> {
    if (continuation.delivered === true) return { ok: true }
    const text = this.formatPrompt(continuation)
    const since = this.now()
    const deadline = since + this.readyBudgetMs
    for (;;) {
      const delivered = await this.terminal.deliver(sessionId, text, {
        input: 'paste',
        readyTimeoutMs: Math.max(RemoteControlDeliverConst.readyTimeoutMinimumMillisecondsConst, deadline - this.now()),
        submitTimeoutMs: RemoteControlDeliverConst.submitTimeoutMillisecondsConst,
      }, { transcript: () => this.transcripts.read(sessionId) })
      if (delivered.ok) return { ok: true }
      if (RemoteControlTerminal.userTurnSince(await this.transcripts.read(sessionId), text, since))
        return { ok: true }
      const data = delivered.error.data as Partial<RemoteControlTerminalDeliverFailureData> | undefined
      const session = this.sessionOf?.(sessionId) ?? null
      if (session !== null && (session.life === 'ended' || session.life === 'lost') && data?.typed !== true) {
        const detail = session.endedReason
          ?? (session.exitCode !== undefined ? `The resumed session exited with code ${session.exitCode}` : delivered.error.detail)
        return { ok: false, reason: detail, exited: true }
      }
      if (data?.reason !== 'not-live' || data.typed === true || this.now() + ContinuationDelivery.retryMillisecondsConst >= deadline)
        return { ok: false, reason: delivered.error.detail }
      await this.pause(ContinuationDelivery.retryMillisecondsConst)
    }
  }
}
