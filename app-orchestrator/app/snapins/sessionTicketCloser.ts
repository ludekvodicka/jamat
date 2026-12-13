import type { RemoteControlSessionSelector } from '../../../lib-orchestrator/remoteControl/remoteControlApi.types'
import type { SessionManager } from '../../../lib-orchestrator/sessionManager/sessionManager'
import type { CommitActionsRunner } from '../versioning/commitActionsRunner'

export type TicketCloseFailureCode =
  | 'not-found'
  | 'ambiguous'
  | 'no-ticket'
  | 'already-closed'
  | 'no-pending-close'
  | 'close-failed'

export type TicketCloseResult =
  | { ok: true; value: { sessionId: string; closed: true; revisions: string[] } }
  | { ok: false; code: TicketCloseFailureCode; detail: string }

export interface TicketCloser {
  close(session: RemoteControlSessionSelector): Promise<TicketCloseResult>
}

/**
 * Runs a continued ticket session's pending `ticket.close` commit action through the one
 * `CommitActionsRunner` that also backs Session actions' Run button (D11).
 */
export class SessionTicketCloser implements TicketCloser {
  private static readonly closeKindConst = 'ticket.close'
  private readonly sessions: Pick<SessionManager, 'snapshot'>
  private readonly actions: Pick<CommitActionsRunner, 'runs' | 'retry' | 'settled'>

  constructor(sessions: Pick<SessionManager, 'snapshot'>, actions: Pick<CommitActionsRunner, 'runs' | 'retry' | 'settled'>) {
    this.sessions = sessions
    this.actions = actions
  }

  async close(selector: RemoteControlSessionSelector): Promise<TicketCloseResult> {
    const resolved = this.sessionOf(selector)
    if (!resolved.ok) return resolved
    const session = resolved.session
    if (session.ticket === undefined)
      return { ok: false, code: 'no-ticket', detail: 'This session has no ticket' }

    const entries = this.actions.runs(session.sessionId).flatMap((run) =>
      run.actions.filter((action) => action.kind === SessionTicketCloser.closeKindConst).map((action) => ({ run, action })))
    const pending = [...entries].reverse().find(({ action }) =>
      action.state === 'skipped' || action.state === 'failed' || action.state === 'unknown-kind')
    if (pending === undefined) {
      if (entries.some(({ action }) => action.state === 'done'))
        return { ok: false, code: 'already-closed', detail: 'The ticket was already closed for this session' }
      if (entries.some(({ action }) => action.state === 'pending' || action.state === 'running'))
        return { ok: false, code: 'already-closed', detail: 'The ticket close is already running for this session' }
      return { ok: false, code: 'no-pending-close', detail: 'This session has no pending ticket close' }
    }

    const started = this.actions.retry(pending.run.runId, pending.action.id)
    if (!started.ok) return { ok: false, code: 'close-failed', detail: started.detail }
    await this.actions.settled()
    const after = this.actions.runs(session.sessionId)
      .find((run) => run.runId === pending.run.runId)
      ?.actions.find((action) => action.id === pending.action.id)
    if (after?.state === 'done')
      return { ok: true, value: { sessionId: session.sessionId, closed: true, revisions: [...pending.run.revisions] } }
    return { ok: false, code: 'close-failed', detail: after?.detail ?? 'The ticket close did not complete' }
  }

  private sessionOf(selector: RemoteControlSessionSelector) {
    const sessions = this.sessions.snapshot().sessions
    let found: typeof sessions
    if (selector.kind === 'sessionId') found = sessions.filter((session) => session.sessionId === selector.sessionId)
    else if (selector.kind === 'number') found = sessions.filter((session) => session.titleParts.number === selector.number)
    else throw new Error(`Unknown session selector: ${JSON.stringify(selector satisfies never)}`)
    if (found.length === 1) return { ok: true as const, session: found[0]! }
    const name = selector.kind === 'number' ? selector.number : selector.sessionId
    if (found.length === 0) return { ok: false as const, code: 'not-found' as const, detail: `No session ${JSON.stringify(name)}` }
    return { ok: false as const, code: 'ambiguous' as const, detail: `Session number ${JSON.stringify(name)} is ambiguous; name it by session id` }
  }
}
