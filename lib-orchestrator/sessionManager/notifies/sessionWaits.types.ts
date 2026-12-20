import type { AutomationState } from '../sessionManagerApi.types'

/** Opaque ticket reference shared with the neutral ticket wait reader. */
export interface SessionWaitTicketRef {
  tracker: string
  project: string
  ticket: string
}

export type SessionWaitTrigger =
  | { kind: 'ticket'; url: string; ref: SessionWaitTicketRef; displayRef: string }
  | { kind: 'session'; watchedSessionId: string; onEnd: boolean; onStates: readonly AutomationState[] }
  | { kind: 'svn-rev'; url: string; afterRevision: number }
  | { kind: 'plan'; path: string; items?: readonly string[] }
  | { kind: 'timer'; mode: 'after' | 'at' | 'every'; nextAt: number; intervalMs?: number; attempt: number; maxAttempts: number }

export type SessionWaitStatus = 'active' | 'degraded'

export interface SessionWaitInfo {
  id: string
  sessionId: string
  trigger: SessionWaitTrigger
  note?: string
  createdAt: number
  expiresAt: number
  lastCheckedAt?: number
  status: SessionWaitStatus
  lastError?: string
}

export type SessionWaitCreateTrigger =
  | { kind: 'ticket'; url: string }
  | { kind: 'session'; watchedSessionId: string; onEnd: boolean; onStates: readonly AutomationState[] }
  | { kind: 'svn-rev'; target: string; afterRevision?: number }
  | { kind: 'plan'; path: string; items?: readonly string[] }
  | { kind: 'timer'; mode: 'after'; afterMs: number }
  | { kind: 'timer'; mode: 'at'; at: number }
  | { kind: 'timer'; mode: 'every'; everyMs: number; maxAttempts?: number }

export interface SessionWaitCreateRequest {
  sessionId: string
  trigger: SessionWaitCreateTrigger
  note?: string
}

export type SessionWaitRegisterResult =
  | { status: 'registered'; wait: SessionWaitInfo; deduplicated: boolean }
  | { status: 'already-resolved'; detail: string }

export interface PlanAttemptItemsSnapshot {
  set: readonly string[]
  applied: readonly string[]
}

export interface TicketWaitSnapshot {
  ref: SessionWaitTicketRef
  displayRef: string
  url: string
  state: 'open' | 'closed'
}

export type TicketWaitResolveResult =
  | { ok: true; ref: SessionWaitTicketRef; displayRef: string; canonicalUrl: string; state: 'open' | 'closed' }
  | { ok: false; detail: string }

export type TicketWaitReadOutcome =
  | TicketWaitSnapshot
  | { error: string; permanent: boolean }

/**
 * Neutral ticket read contract consumed by `TicketWaitPoller` and `SessionWaitOperations`.
 * Kept here so `sessionManager/notifies` never imports `snapins/`.
 */
export interface TicketWaitReader {
  resolve(url: string, signal?: AbortSignal): Promise<TicketWaitResolveResult>
  readStates(refs: readonly SessionWaitTicketRef[], signal: AbortSignal): Promise<ReadonlyMap<string, TicketWaitReadOutcome>>
}
