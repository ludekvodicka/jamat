import type { SessionInfo, SessionSvnActionInfo, SessionsSnapshot } from '../../../lib-orchestrator/sessionManager/sessionManagerApi.types'

/** One Windows notification: whose workflow a click opens, the wait it tells, and its two lines. */
export interface FinishAttentionNotice {
  sessionId: string
  key: string
  title: string
  body: string
}

/** Where a notice goes; SessionNotices sends it through ShellPort. */
export interface FinishAttentionPort {
  show(notice: FinishAttentionNotice): void
}

/**
 * Tells the person, once, when a local worktree Finish, Discard or waiting main-copy UPDATE starts to
 * wait for them, or its merger waits for an answer at its tab. A transition of the snapshot: one key
 * per session, and a notice when a key appears or changes. The first reconciled snapshot (the records
 * and the Host read) only primes, so a client restart repeats nothing that was already waiting. Only
 * this client's own sessions are read, never a peer's.
 */
export class FinishAttention {
  private readonly told = new Map<string, string>()
  private readonly port: FinishAttentionPort
  private primed: boolean

  constructor(port: FinishAttentionPort) {
    this.port = port
    this.primed = false
  }

  /** Called on every sessions change with the local snapshot. */
  seen(snapshot: Pick<SessionsSnapshot, 'reconciled' | 'sessions'>): void {
    if (!snapshot.reconciled) return
    const sessions = snapshot.sessions
    const present = new Set<string>()
    for (const session of sessions) {
      const key = FinishAttention.keyOf(session, sessions)
      if (key === null) continue
      present.add(session.sessionId)
      if (this.primed && this.told.get(session.sessionId) !== key) this.port.show(FinishAttention.noticeOf(session, key))
      this.told.set(session.sessionId, key)
    }
    for (const sessionId of [...this.told.keys()]) if (!present.has(sessionId)) this.told.delete(sessionId)
    this.primed = true
  }

  /** Whether the wait a notice told is still the one the session waits on. */
  waits(sessionId: string, key: string): boolean {
    return this.told.get(sessionId) === key
  }

  /**
   * `needs:<kind>:<wait>` while a worktree action (Finish, Discard or waiting main-copy UPDATE) waits
   * for the person, where the wait is the workflow's waiting step, so a settlement in the window that
   * rewrites the reason tells nothing new; `merger:<runId>` while the merger's own activity is
   * `waiting`; else null. A running UPDATE and the passive offer have `needs === null` and tell nothing.
   */
  static keyOf(session: SessionInfo, sessions: readonly SessionInfo[]): string | null {
    const action = session.svnAction
    // D5: a waiting UPDATE tells; a running one and the passive offer have no needs.
    if (action?.kind === 'update-main') return action.needs === null ? null : FinishAttention.needsKeyOf(session, action)
    const wait = session.worktreeView?.wait
    // `worker-busy` resumes by itself once the worker stops (UA1-J14-4), so it neither notifies nor enters AttentionQueue.
    if (wait !== undefined) return wait.kind === 'worker-busy' ? null : `lifecycle:${wait.kind}:${wait.at}`
    if (action === undefined) return null
    if (action.needs !== null) return action.needsKind === 'worker-busy' ? null : FinishAttention.needsKeyOf(session, action)
    const runId = action.stage === 'merging' ? action.mergerRunId ?? null : null
    if (runId === null) return null
    return sessions.find((candidate) => candidate.sessionId === runId)?.activity === 'waiting' ? `merger:${runId}` : null
  }

  private static needsKeyOf(session: SessionInfo, action: SessionSvnActionInfo): string {
    const waiting = session.workflow?.rounds.flatMap((round) => round.steps).filter((step) => step.state === 'waits').at(-1)?.key
    return `needs:${action.needsKind ?? 'unknown'}:${session.workflow?.workflowId ?? ''}:${waiting ?? action.needs}`
  }

  private static titleOf(kind: SessionSvnActionInfo['kind'] | undefined): string {
    switch (kind) {
      case undefined: case 'finish': return 'Finish waits'
      case 'discard': return 'Discard waits'
      case 'update-main': return 'Update waits'
      default: throw new Error(`Unknown SVN action kind: ${JSON.stringify(kind satisfies never)}`)
    }
  }

  private static noticeOf(session: SessionInfo, key: string): FinishAttentionNotice {
    const action = session.svnAction
    if (key.startsWith('merger:'))
      return { sessionId: session.sessionId, key, title: `The merger of ${session.title} waits for you`, body: 'It asks for an answer in its tab.' }
    return {
      sessionId: session.sessionId,
      key,
      title: `${FinishAttention.titleOf(session.worktreeView?.wait?.kind === 'discard-requested' ? 'discard' : action?.kind)}: ${session.title}`,
      // An `update-main` notice body reads only the UPDATE action; a lifecycle reason beside it belongs to the Finish.
      body: action?.kind === 'update-main'
        ? action.summary ?? action.needs ?? ''
        : session.worktreeView?.wait?.reason ?? action?.summary ?? session.workflow?.summary ?? action?.needs ?? '',
    }
  }
}
