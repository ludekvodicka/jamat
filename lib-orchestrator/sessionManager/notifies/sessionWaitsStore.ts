import { randomUUID } from 'node:crypto'
import { z } from 'zod'

import { JsonDocumentStore, type JsonDocumentReading } from '../../shared/jsonDocumentStore'
import { PathCompare } from '../../shared/pathCompare'
import { AutomationStates } from '../automationStates'
import type { AutomationState, SessionInfo } from '../sessionManagerApi.types'
import type { NotifySource, PendingNotify } from './sessionNotifier'
import type {
  PlanAttemptItemsSnapshot,
  SessionWaitInfo,
  SessionWaitRegisterResult,
  SessionWaitStatus,
  SessionWaitTrigger,
} from './sessionWaits.types'
import { SessionWaitText } from './sessionWaitText'

export interface SessionWaitEvent {
  id: string
  waitId: string
  sessionId: string
  text: string
  at: number
  attempts: number
  state: 'pending' | 'delivered' | 'expired'
}

export interface SessionWaitsDocument {
  schemaVersion: 1
  waits: SessionWaitInfo[]
  events: SessionWaitEvent[]
}

export interface SessionWaitsStoreDeps {
  now?: () => number
  report: (message: string) => void
  planAttemptsOf?: (path: string) => readonly PlanAttemptItemsSnapshot[]
  onChanged?: () => void
}

export type SessionWaitRegisterOutcome =
  | { ok: true; value: SessionWaitRegisterResult }
  | { ok: false; code: 'conflict' | 'invalid'; detail: string }

export type SessionWaitCheckNowOutcome =
  | { ok: true; triggered: boolean; detail?: string }
  | { ok: false; code: 'not-found' | 'invalid-trigger'; detail: string }

const finiteTimeSchema = z.number().finite().nonnegative()
const automationStateSchema = z.enum(AutomationStates.allConst as unknown as [AutomationState, ...AutomationState[]])

const ticketTriggerSchema = z.object({
  kind: z.literal('ticket'),
  url: z.string().min(1),
  ref: z.object({
    tracker: z.string().min(1),
    project: z.string().min(1),
    ticket: z.string().min(1),
  }),
  displayRef: z.string().min(1),
})

const sessionTriggerSchema = z.object({
  kind: z.literal('session'),
  watchedSessionId: z.string().min(1),
  onEnd: z.boolean(),
  onStates: z.array(automationStateSchema),
})

const svnRevTriggerSchema = z.object({
  kind: z.literal('svn-rev'),
  url: z.string().min(1),
  afterRevision: z.number().int().nonnegative(),
})

const planTriggerSchema = z.object({
  kind: z.literal('plan'),
  path: z.string().min(1),
  items: z.array(z.string().min(1)).optional(),
})

const timerTriggerSchema = z.object({
  kind: z.literal('timer'),
  mode: z.enum(['after', 'at', 'every']),
  nextAt: finiteTimeSchema,
  intervalMs: z.number().int().positive().optional(),
  attempt: z.number().int().nonnegative(),
  maxAttempts: z.number().int().positive(),
})

const triggerSchema: z.ZodType<SessionWaitTrigger> = z.discriminatedUnion('kind', [
  ticketTriggerSchema,
  sessionTriggerSchema,
  svnRevTriggerSchema,
  planTriggerSchema,
  timerTriggerSchema,
])

const waitSchema: z.ZodType<SessionWaitInfo> = z.object({
  id: z.string().min(1),
  sessionId: z.string().min(1),
  trigger: triggerSchema,
  note: z.string().optional(),
  createdAt: finiteTimeSchema,
  expiresAt: finiteTimeSchema,
  lastCheckedAt: finiteTimeSchema.optional(),
  status: z.enum(['active', 'degraded']),
  lastError: z.string().optional(),
})

const eventSchema: z.ZodType<SessionWaitEvent> = z.object({
  id: z.string().min(1),
  waitId: z.string().min(1),
  sessionId: z.string().min(1),
  text: z.string().min(1),
  at: finiteTimeSchema,
  attempts: z.number().int().nonnegative(),
  state: z.enum(['pending', 'delivered', 'expired']),
})

const documentSchema: z.ZodType<SessionWaitsDocument, unknown> = z.object({
  schemaVersion: z.literal(1),
  waits: z.array(waitSchema),
  events: z.array(eventSchema),
})

/**
 * Persistent local-only wait subscriptions (`session-waits.json`) and `NotifySource`.
 * Synchronous atomic writes keep `pending()` current on the same `SessionNotifier` pass.
 */
export class SessionWaitsStore extends JsonDocumentStore<SessionWaitsDocument> implements NotifySource {
  static readonly defaultTtlMsConst = 14 * 86_400_000
  static readonly minEveryIntervalMsConst = 5 * 60_000
  static readonly defaultMaxAttemptsConst = 30
  static readonly maxAttemptsLimitConst = 1_000
  static readonly maxWaitsPerSessionConst = 20
  static readonly maxNoteCharactersConst = 400
  static readonly watchedEndDebounceMsConst = 30_000
  private static readonly settledKeepMaxConst = 50

  private document: SessionWaitsDocument
  private readonly now: () => number
  private readonly planAttemptsOf: (path: string) => readonly PlanAttemptItemsSnapshot[]
  private readonly onChanged: (() => void) | undefined
  /** Tracks first continuous observation of a watched session as `ended`/`lost` for restart debouncing. */
  private readonly watchedEndedSince: Map<string, number>

  constructor(file: string, deps: SessionWaitsStoreDeps) {
    super(file, deps.report)
    this.now = deps.now ?? Date.now
    this.planAttemptsOf = deps.planAttemptsOf ?? (() => [])
    this.onChanged = deps.onChanged
    this.watchedEndedSince = new Map()
    this.document = this.readDocumentSync()
  }

  protected get subject(): string { return 'Session waits' }
  protected get movesUnreadableAside(): boolean { return true }
  protected get refusalConsequence(): string { return 'session waits will not be saved until the file is repaired' }
  protected get readFailureConsequence(): string { return 'earlier session waits could not be restored' }
  protected emptyDocument(): SessionWaitsDocument { return { schemaVersion: 1, waits: [], events: [] } }
  protected writeFailureMessage(detail: string): string { return `Session waits could not be saved: ${detail}` }
  protected coerce(parsed: unknown): JsonDocumentReading<SessionWaitsDocument> {
    return { document: documentSchema.parse(parsed), damaged: false }
  }

  register(input: {
    sessionId: string
    trigger: SessionWaitTrigger
    note?: string
    sessions?: readonly SessionInfo[]
    reconciled?: boolean
  }): SessionWaitRegisterOutcome {
    const now = this.now()
    const sessionId = input.sessionId.trim()
    if (sessionId.length === 0) return { ok: false, code: 'invalid', detail: 'sessionId is required' }

    const note = input.note === undefined ? undefined : input.note.trim()
    if (note !== undefined && note.length > SessionWaitsStore.maxNoteCharactersConst)
      return { ok: false, code: 'invalid', detail: `Note must be at most ${SessionWaitsStore.maxNoteCharactersConst} characters` }

    const normalized = SessionWaitsStore.normalizeTrigger(sessionId, input.trigger, now)
    if (!normalized.ok) return normalized
    const trigger = normalized.trigger

    const resolved = this.checkAlreadyResolved(trigger, input.sessions, input.reconciled ?? true, now)
    if (resolved !== null) return { ok: true, value: { status: 'already-resolved', detail: resolved } }

    const triggerKey = SessionWaitsStore.triggerKeyOf(trigger)
    const existing = this.document.waits.find((wait) =>
      wait.sessionId === sessionId && SessionWaitsStore.triggerKeyOf(wait.trigger) === triggerKey)
    if (existing !== undefined)
      return { ok: true, value: { status: 'registered', wait: structuredClone(existing), deduplicated: true } }

    const activeCount = this.document.waits.filter((wait) => wait.sessionId === sessionId).length
    if (activeCount >= SessionWaitsStore.maxWaitsPerSessionConst)
      return {
        ok: false,
        code: 'conflict',
        detail: `Session ${sessionId} already has the maximum of ${SessionWaitsStore.maxWaitsPerSessionConst} active waits`,
      }

    const record: SessionWaitInfo = {
      id: randomUUID(),
      sessionId,
      trigger,
      ...(note !== undefined && note.length > 0 ? { note } : {}),
      createdAt: now,
      expiresAt: now + SessionWaitsStore.defaultTtlMsConst,
      status: 'active',
    }
    const next: SessionWaitsDocument = {
      ...this.document,
      waits: [...this.document.waits, record],
    }
    if (!this.save(next)) return { ok: false, code: 'conflict', detail: 'Session waits could not be saved' }
    this.onChanged?.()
    return { ok: true, value: { status: 'registered', wait: structuredClone(record), deduplicated: false } }
  }

  /** Full wait records for RPC/CLI inspection (includes `lastCheckedAt`). */
  list(sessionId?: string): readonly SessionWaitInfo[] {
    const filtered = sessionId === undefined
      ? this.document.waits
      : this.document.waits.filter((wait) => wait.sessionId === sessionId)
    return structuredClone(filtered)
  }

  /**
   * Snapshot projection for `SessionInfo.waits`: omits `lastCheckedAt` so routine 60 s polls never
   * churn `SessionManager.recompose` snapshots when wait state did not change.
   */
  snapshotFor(sessionId: string): readonly SessionWaitInfo[] {
    return this.document.waits
      .filter((wait) => wait.sessionId === sessionId)
      .map((wait) => {
        const copy = structuredClone(wait)
        delete copy.lastCheckedAt
        return copy
      })
  }

  /** Active (non-degraded) waits, optionally filtered by trigger kind, for external pollers. */
  activeWaits<TKind extends SessionWaitTrigger['kind']>(
    kind: TKind,
  ): readonly (SessionWaitInfo & { trigger: Extract<SessionWaitTrigger, { kind: TKind }> })[] {
    return this.document.waits
      .filter((wait): wait is SessionWaitInfo & { trigger: Extract<SessionWaitTrigger, { kind: TKind }> } =>
        wait.status === 'active' && wait.trigger.kind === kind)
      .map((wait) => structuredClone(wait))
  }

  cancel(sessionId: string, id: string): boolean {
    const remaining = this.document.waits.filter((wait) => !(wait.sessionId === sessionId && wait.id === id))
    if (remaining.length === this.document.waits.length) return false
    this.watchedEndedSince.delete(id)
    if (!this.save({ ...this.document, waits: remaining })) return false
    this.onChanged?.()
    return true
  }

  cancelAll(sessionId: string): number {
    const removedIds = this.document.waits.filter((wait) => wait.sessionId === sessionId).map((wait) => wait.id)
    if (removedIds.length === 0) return 0
    for (const id of removedIds) this.watchedEndedSince.delete(id)
    const remaining = this.document.waits.filter((wait) => wait.sessionId !== sessionId)
    if (!this.save({ ...this.document, waits: remaining })) return 0
    this.onChanged?.()
    return removedIds.length
  }

  /** Removes every wait and pending wake event belonging to an erased session. */
  forgetSession(sessionId: string): number {
    const removedWaits = this.document.waits.filter((wait) => wait.sessionId === sessionId)
    const remainingWaits = this.document.waits.filter((wait) => wait.sessionId !== sessionId)
    const remainingEvents = this.document.events.filter((event) => event.sessionId !== sessionId)
    if (remainingWaits.length === this.document.waits.length && remainingEvents.length === this.document.events.length) return 0
    for (const wait of removedWaits) this.watchedEndedSince.delete(wait.id)
    if (!this.save({ ...this.document, waits: remainingWaits, events: remainingEvents })) return 0
    this.onChanged?.()
    return removedWaits.length
  }

  /** Triggers an immediate evaluation for one `timer` wait when idle and no prior wake is pending. */
  checkNow(sessionId: string, id: string, target?: SessionInfo): SessionWaitCheckNowOutcome {
    const wait = this.document.waits.find((entry) => entry.sessionId === sessionId && entry.id === id)
    if (wait === undefined) return { ok: false, code: 'not-found', detail: `Wait ${id} was not found for session ${sessionId}` }
    if (wait.trigger.kind !== 'timer')
      return { ok: false, code: 'invalid-trigger', detail: 'Check now is only supported for timer waits' }
    if (this.hasPendingEventForWait(wait.id))
      return { ok: true, triggered: false, detail: 'A wake for this timer is already pending delivery' }
    if (target !== undefined && target.activity === 'working')
      return { ok: true, triggered: false, detail: 'Session is currently working' }

    const now = this.now()
    const nextWaits: SessionWaitInfo[] = []
    const nextEvents = [...this.document.events]
    for (const entry of this.document.waits) {
      if (entry.id !== wait.id) {
        nextWaits.push(entry)
        continue
      }
      const fired = SessionWaitsStore.fireTimerWait(entry, wait.trigger, now)
      nextEvents.push(fired.event)
      if (fired.updated !== null) nextWaits.push(fired.updated)
    }
    if (!this.save({ ...this.document, waits: nextWaits, events: nextEvents }))
      return { ok: true, triggered: false, detail: 'Session waits could not be saved' }
    this.onChanged?.()
    return { ok: true, triggered: true }
  }

  /** Fires an external (`ticket` or `svn-rev`) wait, queuing its wake and removing the one-shot wait. */
  fireExternal(id: string, text: string, at: number): boolean {
    const wait = this.document.waits.find((entry) => entry.id === id)
    if (wait === undefined) return false
    const remaining = this.document.waits.filter((entry) => entry.id !== id)
    const event: SessionWaitEvent = {
      id: randomUUID(),
      waitId: wait.id,
      sessionId: wait.sessionId,
      text,
      at,
      attempts: 0,
      state: 'pending',
    }
    if (!this.save({ ...this.document, waits: remaining, events: [...this.document.events, event] })) return false
    this.onChanged?.()
    return true
  }

  /** Updates check timestamp; emits `onChanged` and saves only when clearing a prior error/degraded state. */
  recordPollSuccess(id: string, at: number): void {
    const index = this.document.waits.findIndex((entry) => entry.id === id)
    if (index < 0) return
    const current = this.document.waits[index]!
    if (current.status === 'active' && current.lastError === undefined) {
      this.document.waits[index] = { ...current, lastCheckedAt: at }
      return
    }
    const updated: SessionWaitInfo = { ...current, lastCheckedAt: at, status: 'active' }
    delete updated.lastError
    const waits = this.document.waits.map((entry, i) => i === index ? updated : entry)
    if (this.save({ ...this.document, waits })) this.onChanged?.()
  }

  recordPollError(id: string, error: string, permanent: boolean, at: number): void {
    const index = this.document.waits.findIndex((entry) => entry.id === id)
    if (index < 0) return
    const current = this.document.waits[index]!
    const nextStatus: SessionWaitStatus = permanent ? 'degraded' : current.status
    const changed = current.status !== nextStatus || current.lastError !== error
    const updated: SessionWaitInfo = { ...current, lastCheckedAt: at, status: nextStatus, lastError: error }
    if (!changed) {
      this.document.waits[index] = updated
      return
    }
    const waits = this.document.waits.map((entry, i) => i === index ? updated : entry)
    if (this.save({ ...this.document, waits })) this.onChanged?.()
  }

  /**
   * Evaluates lifecycle cleanup and in-memory triggers (`session`, `plan`, `timer`) on each
   * `SessionNotifier` pass.
   */
  evaluate(sessions: readonly SessionInfo[], reconciled: boolean, now: number): void {
    if (this.document.waits.length === 0) return
    const byId = new Map(sessions.map((session) => [session.sessionId, session]))
    const nextWaits: SessionWaitInfo[] = []
    const addedEvents: SessionWaitEvent[] = []
    let waitsMutated = false
    let uiMutated = false

    for (const wait of this.document.waits) {
      const target = byId.get(wait.sessionId)
      if (target === undefined) {
        if (reconciled) {
          this.watchedEndedSince.delete(wait.id)
          waitsMutated = true
          uiMutated = true
          continue
        }
        nextWaits.push(wait)
        continue
      }

      if (now > wait.expiresAt || target.completed === true) {
        this.watchedEndedSince.delete(wait.id)
        waitsMutated = true
        uiMutated = true
        continue
      }

      if (wait.trigger.kind === 'timer' && wait.trigger.mode === 'every' && target.automationState === 'completed') {
        this.watchedEndedSince.delete(wait.id)
        waitsMutated = true
        uiMutated = true
        continue
      }

      // Human turns (target.activity === 'working') never cancel waits; ended/lost targets keep waits
      // across restarts until absence from a reconciled snapshot, completion, cancel, or 14-day TTL.
      const trigger = wait.trigger
      if (trigger.kind === 'session') {
        const wakeText = this.evalSession(wait, trigger, byId, reconciled, now)
        if (wakeText !== null) {
          this.watchedEndedSince.delete(wait.id)
          addedEvents.push(SessionWaitsStore.makeEvent(wait, wakeText, now))
          waitsMutated = true
          uiMutated = true
          continue
        }
        nextWaits.push(wait)
      } else if (trigger.kind === 'plan') {
        if (SessionWaitsStore.isPlanSettled(this.planAttemptsOf(trigger.path), trigger.items)) {
          addedEvents.push(SessionWaitsStore.makeEvent(wait, SessionWaitText.forPlan(trigger.path, trigger.items, wait.note), now))
          waitsMutated = true
          uiMutated = true
          continue
        }
        nextWaits.push(wait)
      } else if (trigger.kind === 'timer') {
        if (now < trigger.nextAt) {
          nextWaits.push(wait)
          continue
        }
        if (this.hasPendingEventForWait(wait.id) || (trigger.mode === 'every' && target.activity === 'working')) {
          if (trigger.mode === 'every') {
            const intervalMs = trigger.intervalMs ?? SessionWaitsStore.minEveryIntervalMsConst
            nextWaits.push({ ...wait, trigger: { ...trigger, nextAt: now + intervalMs } })
            waitsMutated = true
            uiMutated = true
          } else nextWaits.push(wait)
          continue
        }
        const fired = SessionWaitsStore.fireTimerWait(wait, trigger, now)
        addedEvents.push(fired.event)
        if (fired.updated !== null) nextWaits.push(fired.updated)
        waitsMutated = true
        uiMutated = true
      } else if (trigger.kind === 'ticket' || trigger.kind === 'svn-rev') {
        nextWaits.push(wait)
      } else throw new Error(`Unknown wait trigger: ${JSON.stringify(trigger satisfies never)}`)
    }

    if (!waitsMutated && addedEvents.length === 0) return
    const next: SessionWaitsDocument = {
      schemaVersion: 1,
      waits: nextWaits,
      events: addedEvents.length === 0 ? this.document.events : [...this.document.events, ...addedEvents],
    }
    if (this.save(next) && uiMutated) this.onChanged?.()
  }

  pending(): PendingNotify[] {
    return this.document.events
      .filter((event) => event.state === 'pending')
      .map((event) => ({
        id: event.id,
        sessionId: event.sessionId,
        text: event.text,
        at: event.at,
        attempts: event.attempts,
      }))
  }

  async note(ids: readonly string[], state: 'delivered' | 'attempted' | 'expired', _at: number): Promise<void> {
    if (ids.length === 0) return
    const selected = new Set(ids)
    let changed = false
    const updated = this.document.events.map((event): SessionWaitEvent => {
      if (!selected.has(event.id) || event.state !== 'pending') return event
      changed = true
      if (state === 'attempted') return { ...event, attempts: event.attempts + 1 }
      else if (state === 'delivered' || state === 'expired') return { ...event, state }
      else throw new Error(`Unknown session wait notify state: ${JSON.stringify(state satisfies never)}`)
    })
    if (!changed) return
    const pending = updated.filter((event) => event.state === 'pending')
    const settled = updated.filter((event) => event.state !== 'pending').slice(-SessionWaitsStore.settledKeepMaxConst)
    this.save({ ...this.document, events: [...settled, ...pending] })
  }

  static isPlanSettled(attempts: readonly PlanAttemptItemsSnapshot[], items?: readonly string[]): boolean {
    if (attempts.length === 0) return false
    const setUnion = new Set<string>()
    const appliedUnion = new Set<string>()
    for (const attempt of attempts) {
      for (const id of attempt.set) setUnion.add(id)
      for (const id of attempt.applied) appliedUnion.add(id)
    }
    if (items !== undefined && items.length > 0) return items.every((id) => appliedUnion.has(id))
    return setUnion.size > 0 && [...setUnion].every((id) => appliedUnion.has(id))
  }

  static triggerKeyOf(trigger: SessionWaitTrigger): string {
    if (trigger.kind === 'ticket')
      return `ticket:${trigger.ref.tracker}\0${trigger.ref.project}\0${trigger.ref.ticket}`
    else if (trigger.kind === 'session')
      return `session:${trigger.watchedSessionId}\0${trigger.onEnd ? 1 : 0}\0${[...trigger.onStates].sort().join(',')}`
    else if (trigger.kind === 'svn-rev')
      return `svn-rev:${trigger.url.replace(/\/+$/, '')}\0${trigger.afterRevision}`
    else if (trigger.kind === 'plan') {
      const scope = trigger.items !== undefined && trigger.items.length > 0
        ? [...new Set(trigger.items)].sort().join(',')
        : '*'
      return `plan:${PathCompare.comparable(trigger.path)}\0${scope}`
    } else if (trigger.kind === 'timer') {
      if (trigger.mode === 'every') return `timer:every:${trigger.intervalMs ?? 0}:${trigger.maxAttempts}`
      else if (trigger.mode === 'after') return `timer:after:${trigger.nextAt}`
      else if (trigger.mode === 'at') return `timer:at:${trigger.nextAt}`
      else throw new Error(`Unknown timer mode: ${JSON.stringify(trigger.mode satisfies never)}`)
    } else throw new Error(`Unknown wait trigger: ${JSON.stringify(trigger satisfies never)}`)
  }

  private evalSession(
    wait: SessionWaitInfo,
    trigger: Extract<SessionWaitTrigger, { kind: 'session' }>,
    byId: ReadonlyMap<string, SessionInfo>,
    reconciled: boolean,
    now: number,
  ): string | null {
    const watched = byId.get(trigger.watchedSessionId)
    if (watched !== undefined && watched.automationState !== undefined && trigger.onStates.includes(watched.automationState)) {
      const label = watched.tabTitle || watched.title || trigger.watchedSessionId
      return SessionWaitText.forSession(label, { kind: 'state', state: watched.automationState }, wait.note)
    }
    if (!trigger.onEnd) return null
    if (watched === undefined) {
      if (!reconciled) return null
      return SessionWaitText.forSession(trigger.watchedSessionId, { kind: 'ended' }, wait.note)
    }
    if ((watched.life === 'ended' || watched.life === 'lost') && !watched.awaitsSetupApproval) {
      const label = watched.tabTitle || watched.title || trigger.watchedSessionId
      if (watched.completed === true) return SessionWaitText.forSession(label, { kind: 'ended' }, wait.note)
      if (watched.endedAt !== undefined && now - watched.endedAt >= SessionWaitsStore.watchedEndDebounceMsConst)
        return SessionWaitText.forSession(label, { kind: 'ended' }, wait.note)
      const firstSeen = this.watchedEndedSince.get(wait.id) ?? now
      this.watchedEndedSince.set(wait.id, firstSeen)
      if (now - firstSeen >= SessionWaitsStore.watchedEndDebounceMsConst)
        return SessionWaitText.forSession(label, { kind: 'ended' }, wait.note)
      return null
    }
    this.watchedEndedSince.delete(wait.id)
    return null
  }

  private checkAlreadyResolved(
    trigger: SessionWaitTrigger,
    sessions: readonly SessionInfo[] | undefined,
    reconciled: boolean,
    now: number,
  ): string | null {
    if (trigger.kind === 'session') {
      if (sessions === undefined) return null
      const watched = sessions.find((session) => session.sessionId === trigger.watchedSessionId)
      if (watched !== undefined && watched.automationState !== undefined && trigger.onStates.includes(watched.automationState))
        return `Watched session ${watched.tabTitle || trigger.watchedSessionId} is already in state ${watched.automationState}`
      if (trigger.onEnd) {
        if (watched === undefined && reconciled)
          return `Watched session ${trigger.watchedSessionId} is no longer present`
        if (watched !== undefined && (watched.life === 'ended' || watched.life === 'lost') && !watched.awaitsSetupApproval) {
          const settled = watched.completed === true
            || watched.outcome !== undefined
            || watched.endedAt === undefined
            || now - watched.endedAt >= SessionWaitsStore.watchedEndDebounceMsConst
          if (settled) return `Watched session ${watched.tabTitle || trigger.watchedSessionId} has already ended`
        }
      }
      return null
    } else if (trigger.kind === 'plan') {
      if (SessionWaitsStore.isPlanSettled(this.planAttemptsOf(trigger.path), trigger.items))
        return `Plan ${trigger.path} is already settled`
      return null
    } else if (trigger.kind === 'ticket' || trigger.kind === 'svn-rev' || trigger.kind === 'timer') return null
    else throw new Error(`Unknown wait trigger: ${JSON.stringify(trigger satisfies never)}`)
  }

  private hasPendingEventForWait(waitId: string): boolean {
    return this.document.events.some((event) => event.waitId === waitId && event.state === 'pending')
  }

  private save(next: SessionWaitsDocument): boolean {
    if (!this.writeDocumentSync(next)) return false
    this.document = next
    return true
  }

  private static makeEvent(wait: SessionWaitInfo, text: string, at: number): SessionWaitEvent {
    return {
      id: randomUUID(),
      waitId: wait.id,
      sessionId: wait.sessionId,
      text,
      at,
      attempts: 0,
      state: 'pending',
    }
  }

  private static fireTimerWait(
    wait: SessionWaitInfo,
    trigger: Extract<SessionWaitTrigger, { kind: 'timer' }>,
    now: number,
  ): { event: SessionWaitEvent; updated: SessionWaitInfo | null } {
    const nextAttempt = trigger.attempt + 1
    const text = SessionWaitText.forTimer(trigger, nextAttempt, wait.note)
    const event = SessionWaitsStore.makeEvent(wait, text, now)
    if (trigger.mode === 'after' || trigger.mode === 'at' || nextAttempt >= trigger.maxAttempts)
      return { event, updated: null }
    const intervalMs = trigger.intervalMs ?? SessionWaitsStore.minEveryIntervalMsConst
    return {
      event,
      updated: {
        ...wait,
        trigger: {
          ...trigger,
          attempt: nextAttempt,
          nextAt: now + intervalMs,
        },
      },
    }
  }

  private static normalizeTrigger(
    sessionId: string,
    trigger: SessionWaitTrigger,
    now: number,
  ): { ok: true; trigger: SessionWaitTrigger } | { ok: false; code: 'invalid'; detail: string } {
    if (trigger.kind === 'session') {
      const watchedId = trigger.watchedSessionId.trim()
      if (watchedId.length === 0) return { ok: false, code: 'invalid', detail: 'watchedSessionId is required' }
      if (watchedId === sessionId) return { ok: false, code: 'invalid', detail: 'A session cannot wait on itself' }
      const onStates = [...new Set(trigger.onStates)].sort()
      if (!trigger.onEnd && onStates.length === 0)
        return { ok: false, code: 'invalid', detail: 'Session wait requires onEnd or at least one automation state' }
      return { ok: true, trigger: { kind: 'session', watchedSessionId: watchedId, onEnd: trigger.onEnd, onStates } }
    } else if (trigger.kind === 'plan') {
      const path = trigger.path.trim()
      if (path.length === 0) return { ok: false, code: 'invalid', detail: 'Plan path is required' }
      const items = trigger.items === undefined
        ? undefined
        : [...new Set(trigger.items.map((item) => item.trim()).filter((item) => item.length > 0))]
      return {
        ok: true,
        trigger: items !== undefined && items.length > 0 ? { kind: 'plan', path, items } : { kind: 'plan', path },
      }
    } else if (trigger.kind === 'timer') {
      if (trigger.mode === 'every') {
        const intervalMs = trigger.intervalMs
        if (intervalMs === undefined || !Number.isFinite(intervalMs) || intervalMs < SessionWaitsStore.minEveryIntervalMsConst)
          return {
            ok: false,
            code: 'invalid',
            detail: `Timer --every interval must be at least ${SessionWaitsStore.minEveryIntervalMsConst / 60_000} minutes`,
          }
        const maxAttempts = trigger.maxAttempts
        if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > SessionWaitsStore.maxAttemptsLimitConst)
          return {
            ok: false,
            code: 'invalid',
            detail: `Timer --max-attempts must be an integer between 1 and ${SessionWaitsStore.maxAttemptsLimitConst}`,
          }
        return {
          ok: true,
          trigger: {
            kind: 'timer',
            mode: 'every',
            nextAt: trigger.nextAt > now ? trigger.nextAt : now + intervalMs,
            intervalMs,
            attempt: 0,
            maxAttempts,
          },
        }
      } else if (trigger.mode === 'after' || trigger.mode === 'at') {
        if (!Number.isFinite(trigger.nextAt) || trigger.nextAt <= now)
          return { ok: false, code: 'invalid', detail: 'Timer target time must be in the future' }
        return {
          ok: true,
          trigger: {
            kind: 'timer',
            mode: trigger.mode,
            nextAt: trigger.nextAt,
            attempt: 0,
            maxAttempts: 1,
          },
        }
      } else throw new Error(`Unknown timer mode: ${JSON.stringify(trigger.mode satisfies never)}`)
    } else if (trigger.kind === 'ticket') {
      return { ok: true, trigger }
    } else if (trigger.kind === 'svn-rev') {
      if (!Number.isInteger(trigger.afterRevision) || trigger.afterRevision < 0)
        return { ok: false, code: 'invalid', detail: 'SVN afterRevision must be a non-negative integer' }
      return { ok: true, trigger: { kind: 'svn-rev', url: trigger.url.replace(/\/+$/, ''), afterRevision: trigger.afterRevision } }
    } else throw new Error(`Unknown wait trigger: ${JSON.stringify(trigger satisfies never)}`)
  }
}
