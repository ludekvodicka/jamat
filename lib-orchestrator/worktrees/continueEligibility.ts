import type { SessionRecord } from '../sessionManager/worktreeSessionRecords'

export type ContinueRefusal =
  | 'not-svn'
  | 'not-agent'
  | 'unconfirmed-conversation'
  | 'plan-stage'
  | 'remote-peer'

export type ContinueEligibilityResult =
  | { ok: true }
  | { ok: false; refusal: ContinueRefusal; reason: string }

/**
 * Decides whether a session may use the `continue` Finish ending (D9):
 * local SVN worktree agent session (Claude, Codex or agy) with a confirmed conversation id and
 * a ticket stage other than `plan` or `plan-coop`.
 */
export class ContinueEligibility {
  static of(
    record: Pick<SessionRecord, 'kind' | 'agent' | 'worktree' | 'ticket'>,
    caller: 'local' | 'remote',
  ): ContinueEligibilityResult {
    if (caller === 'remote')
      return { ok: false, refusal: 'remote-peer', reason: 'Continue in the main copy is local only' }
    if (caller !== 'local')
      throw new Error(`Unknown caller: ${JSON.stringify(caller satisfies never)}`)
    if (record.worktree?.kind !== 'svn')
      return { ok: false, refusal: 'not-svn', reason: 'Continue in the main copy requires an SVN worktree' }
    if (record.kind !== 'agent' || record.agent === undefined)
      return { ok: false, refusal: 'not-agent', reason: 'Continue in the main copy requires an agent session' }
    switch (record.agent.agentId) {
      case 'claude':
      case 'codex':
      case 'antigravity':
        break
      default:
        return { ok: false, refusal: 'not-agent', reason: `Agent ${String(record.agent.agentId)} cannot continue in the main copy` }
    }
    if (!record.agent.nativeSessionId || record.agent.nativeSessionId.trim() === ''
      || record.agent.nativeSessionIdSource === undefined)
      return {
        ok: false,
        refusal: 'unconfirmed-conversation',
        reason: 'This session has no confirmed conversation id to resume in the main copy',
      }
    if (record.ticket !== undefined && (record.ticket.stage === 'plan' || record.ticket.stage === 'plan-coop'))
      return {
        ok: false,
        refusal: 'plan-stage',
        reason: 'Plan-stage ticket sessions do not continue in the main copy',
      }
    return { ok: true }
  }
}
