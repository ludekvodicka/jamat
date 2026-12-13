import type { RemoteInboundConnectionDto } from '../../../lib-orchestrator/remoteControl/remoteConnectionsApi.types'
import type { SessionInfo } from '../../../lib-orchestrator/sessionManager/sessionManagerApi.types'

/**
 * Local session IDs that an inbound remote connection currently has attached, plus their script
 * runs (mergers, merge resolvers, setup/after scripts) - the same membership Remote connections
 * uses in the session tree.
 */
export class RemoteInboundSessions {
  static of(
    inbound: readonly Pick<RemoteInboundConnectionDto, 'activeSessionIds'>[],
    sessions: readonly Pick<SessionInfo, 'sessionId' | 'script'>[],
  ): ReadonlySet<string> {
    const attached = new Set<string>()
    for (const entry of inbound)
      for (const sessionId of entry.activeSessionIds) attached.add(sessionId)
    if (attached.size === 0) return attached
    for (const session of sessions)
      if (session.script !== undefined && attached.has(session.script.parentId)) attached.add(session.sessionId)
    return attached
  }
}
