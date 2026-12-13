import { useCallback, useRef, useSyncExternalStore } from "react"

import type {
  SessionAgentId,
  SessionInfo,
  SessionsSnapshot,
} from "../../../lib-orchestrator/sessionManager/sessionManagerApi.types"
import type { RemoteConnectionsSnapshot } from "../../../lib-orchestrator/remoteControl/remoteConnectionsApi.types"
import { TerminalTargetCodec } from "../../shared/terminalTarget"
import type { SnapshotStore } from "../ipc/snapshotStore"
import type { ActiveTerminalReading, ActiveTerminalStore } from "../shell/activeTerminalStore"

export interface ActiveAgentTerminal {
  accountId?: string
  remoteEndpointId?: string
  sessionId: string
  agentId: SessionAgentId
  life: "starting" | "live" | "ended" | "lost"
}

/**
 * What the bar of THIS window needs to know about the tab in front of it: the session, whose agent it
 * is, and whether it is still running. Null is "nothing to say about the active tab" - no tab, a tab
 * that is not a local terminal, a shell session, or a session this window's snapshot has no record
 * of.
 *
 * The join belongs here rather than in the store, and that is what makes V1's race impossible: the
 * panel id carries the source-aware target atomically, and the agent is a property of the snapshot
 * record rather than a message that can arrive after the tab has already changed.
 */
export function useActiveAgentTerminal(
  active: ActiveTerminalStore,
  sessions: SnapshotStore<SessionsSnapshot>,
  remote?: SnapshotStore<RemoteConnectionsSnapshot>,
): ActiveAgentTerminal | null
{
  const subscribe = useCallback((onChanged: () => void) =>
  {
    const stopActive = active.subscribe(onChanged)
    const stopSessions = sessions.subscribe(onChanged)
    const stopRemote = remote?.subscribe(onChanged)
    return () =>
    {
      stopActive()
      stopSessions()
      stopRemote?.()
    }
  }, [active, sessions, remote])
  // Held rather than rebuilt: a busy agent moves the sessions document several times a second, and a
  // fresh object on every read would be a fresh identity - the bar would then re-render for every
  // revision, including the ones that said nothing about this tab.
  const held = useRef<ActiveAgentTerminal | null>(null)
  const read = useCallback((): ActiveAgentTerminal | null =>
  {
    const next = ActiveAgentTerminals.of(active.current(), sessions.current().snapshot, remote?.current().snapshot)
    if (!ActiveAgentTerminals.same(held.current, next))
      held.current = next
    return held.current
  }, [active, sessions, remote])
  return useSyncExternalStore(subscribe, read, read)
}

export class ActiveAgentTerminals
{
  static of(
    reading: ActiveTerminalReading | null,
    snapshot: SessionsSnapshot | null,
    remote?: RemoteConnectionsSnapshot | null,
  ): ActiveAgentTerminal | null
  {
    if (reading === null) return null
    const info = ActiveAgentTerminals.infoOf(reading, snapshot, remote)
    if (info === null)
      return null
    const endpointId = TerminalTargetCodec.endpointOf(reading.target)
    const agent = ActiveAgentTerminals.agentOf(info)
    return agent === null ? null : { ...agent, ...(endpointId ? { remoteEndpointId: endpointId } : {}) }
  }

  /** The record of the tab in front, from this window's snapshot or its connected peer's; null when neither has it. */
  static infoOf(
    reading: ActiveTerminalReading,
    snapshot: SessionsSnapshot | null,
    remote?: RemoteConnectionsSnapshot | null,
  ): SessionInfo | null
  {
    const endpointId = TerminalTargetCodec.endpointOf(reading.target)
    const endpoint = endpointId === null ? null : remote?.outbound.find((entry) => entry.remoteEndpointId === endpointId)
    const source = endpointId === null ? snapshot : endpoint?.status === "connected" ? endpoint.sessions : null
    return source?.sessions.find((session) => session.sessionId === reading.target.sessionId) ?? null
  }

  private static agentOf(info: SessionInfo): ActiveAgentTerminal | null
  {
    if (info.kind === "shell")
      return null
    else if (info.kind === "agent")
    {
      // A record that names no agent is one nothing can be drawn about, the same as a shell.
      if (info.agent === undefined)
        return null
      return { sessionId: info.sessionId, agentId: info.agent.agentId, life: info.life,
        ...(info.agent.accountId && info.agent.accountId !== "main" ? { accountId: info.agent.accountId } : {}) }
    }
    else
      throw new Error(`Unknown session kind: ${JSON.stringify(info)}`)
  }

  static same(left: ActiveAgentTerminal | null, right: ActiveAgentTerminal | null): boolean
  {
    if (left === null || right === null)
      return left === right
    return left.sessionId === right.sessionId && left.remoteEndpointId === right.remoteEndpointId
      && left.agentId === right.agentId
      && left.accountId === right.accountId
      && left.life === right.life
  }
}
