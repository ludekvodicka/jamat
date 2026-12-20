import { createHash } from 'node:crypto'

import { ErrorText } from '../../shared/errorText'
import { AutomationStates } from '../automationStates'
import type {
  AutomationState,
  NotifyDeferralReason,
  SessionBlockedNotifyInfo,
  SessionInfo,
  SurfacedDeferralReason,
} from '../sessionManagerApi.types'

export type { NotifyDeferralReason, SessionBlockedNotifyInfo, SurfacedDeferralReason }

export type SessionNotifyDeliverResult =
  | 'delivered'
  | 'typed'
  | 'gone'
  | { kind: 'deferred'; reason: NotifyDeferralReason; draft?: string; hasDraft?: boolean; draftCopyable?: boolean }

export type SessionNotifyComposerState = 'empty' | 'text' | 'dialog' | 'working' | 'not-live'

export type SessionNotifyReadDraftResult =
  | { ok: true; draft: string | null }
  | { ok: false; code: 'conflict' | 'unavailable'; detail: string }

export type SessionNotifyClearDraftResult =
  | { ok: true }
  | { ok: false; code: 'conflict' | 'unavailable'; detail: string }

export type SessionNotifyDeliverNowOutcome = 'delivered' | 'typed' | 'deferred' | 'gone' | 'not-found'

/**
 * Types one line into a session. `delivered`: the agent took it (a proven submit, or its transcript
 * already holds the line as a user turn written since `since`). `typed`: the text reached the agent,
 * but nothing proves it took it. `deferred`: not now, classified by reason. `gone`: the session no
 * longer exists or has no composer.
 */
export interface SessionNotifyPort {
  deliver(sessionId: string, text: string, since: number): Promise<SessionNotifyDeliverResult>
  /** Whether the agent's transcript holds the line as a user turn written since `since`. */
  taken(sessionId: string, text: string, since: number): Promise<boolean>
  /** Holds the session's idle gate for a typed line not yet taken, or releases it. */
  holding(sessionId: string, held: boolean): void
  composerState(sessionId: string): Promise<SessionNotifyComposerState>
  readDraft(sessionId: string): Promise<SessionNotifyReadDraftResult>
  clearDraft(sessionId: string, expectedDraft: string): Promise<SessionNotifyClearDraftResult>
  /** Last recorded human terminal input timestamp for the session, when available. */
  lastUserInputAt?(sessionId: string): number | null
}

/** A line typed without proof that the agent took it: already delivered on record, still held at the gate. */
interface TypedLine {
  sessionId: string
  text: string
  since: number
  typedAt: number
}

interface DeferredEntry {
  key: string
  id: string
  sessionId: string
  reason: SurfacedDeferralReason
  text: string
  since: number
  deferredAt: number
  hasDraft: boolean
  draftCopyable: boolean
  emptyPasses: number
}

export interface PendingNotify {
  id: string
  sessionId: string
  text: string
  at: number
  attempts: number
}

export interface NotifySource {
  pending(): PendingNotify[]
  note(ids: readonly string[], state: 'delivered' | 'attempted' | 'expired', at: number): Promise<void>
}

export interface NotifyObservation {
  life: 'live' | 'gone'
  group: string | null
  state: AutomationState | null
}

export interface SessionNotifierDeps {
  sources: readonly NotifySource[]
  watch: {
    watched(): readonly { sessionId: string }[]
    observe(sessionId: string, seen: NotifyObservation, at: number): Promise<unknown>
  }
  sessions: () => readonly SessionInfo[]
  reconciled?: () => boolean
  /** Runs on each pass after session observations and before collecting `sources.pending()`. */
  beforePass?: (sessions: readonly SessionInfo[], reconciled: boolean, now: number) => void | Promise<void>
  groups: (sessions: readonly SessionInfo[]) => ReadonlyMap<string, string | null>
  port: SessionNotifyPort
  now: () => number
  report: (message: string) => void
  onChanged?: () => void
}

interface SourcedNotify {
  source: NotifySource
  item: PendingNotify
}

interface NotifyGroup {
  key: string
  sessionId: string
  text: string
  items: SourcedNotify[]
  due: boolean
  hasAttempted: boolean
}

/**
 * A pending wake-up line whose caller named a session gets its text typed there once, through the
 * deliver rules: only into an empty composer, never over a draft or a dialog. A refusal is tried
 * again at 1, 5, 15 and 30 minutes after the result, then every 30 minutes. Surfaced deferrals
 * (`foreign-draft`, `dialog`, `not-live`) stay alive up to 14 days and check composer state on the
 * 10 s pass; silent transient failures expire after 24 hours. Results with the same target and text
 * share one delivery across sources. A failed line never touches the action it reports.
 */
export class SessionNotifier {
  static readonly giveUpMillisecondsConst = 86_400_000
  static readonly surfacedGiveUpMsConst = 14 * 86_400_000
  /** Since the result: the first try at once, then the retries. */
  static readonly paceMillisecondsConst: readonly number[] = [0, 60_000, 300_000, 900_000, 1_800_000]
  static readonly repeatMillisecondsConst = 1_800_000
  static readonly userQuietMillisecondsConst = 10_000
  private static readonly tickMillisecondsConst = 10_000
  /**
   * How long a typed line holds the idle gate while its turn does not show: twice the 83 s a Mirabia
   * 133 handoff took from typing to its turn.
   */
  static readonly holdMillisecondsConst = 180_000
  private readonly sources: SessionNotifierDeps['sources']
  private readonly watch: SessionNotifierDeps['watch']
  private readonly sessions: SessionNotifierDeps['sessions']
  private readonly isReconciled: SessionNotifierDeps['reconciled']
  private readonly beforePass: SessionNotifierDeps['beforePass']
  private readonly readGroups: SessionNotifierDeps['groups']
  private readonly port: SessionNotifyPort
  private readonly now: () => number
  private readonly report: (message: string) => void
  private readonly onChanged: (() => void) | undefined
  private timer: ReturnType<typeof setTimeout> | null
  private running: Promise<void> | null
  private gate: Promise<void>
  private started: boolean
  /**
   * Lines typed without proof that the agent took them. Each is delivered on record at once, so it is
   * never typed twice, also across a restart, and holds the session's idle gate until its turn shows
   * or the hold ends. A restart drops the hold: the line then counts as delivered a little early.
   */
  private readonly typed: TypedLine[]
  private readonly deferred: Map<string, DeferredEntry>
  /** Group keys classified at least once in this process, so restart recovery knows what still needs classification. */
  private readonly classified: Set<string>

  constructor(deps: SessionNotifierDeps) {
    this.sources = deps.sources
    this.watch = deps.watch
    this.sessions = deps.sessions
    this.isReconciled = deps.reconciled
    this.beforePass = deps.beforePass
    this.readGroups = deps.groups
    this.port = deps.port
    this.now = deps.now
    this.report = deps.report
    this.onChanged = deps.onChanged
    this.timer = null
    this.running = null
    this.gate = Promise.resolve()
    this.started = false
    this.typed = []
    this.deferred = new Map()
    this.classified = new Set()
  }

  /** Owns its timer; started and stopped by the client. */
  start(): void {
    if (this.started) return
    this.started = true
    this.arm()
  }

  stop(): void {
    this.started = false
    if (this.timer !== null) clearTimeout(this.timer)
    this.timer = null
    for (const line of this.typed.splice(0)) this.port.holding(line.sessionId, false)
  }

  /** One pass; a pass still in flight is joined, so a line is never typed twice at once. */
  tick(): Promise<void> {
    this.running ??= this.serialize(() => this.pass()).finally(() => { this.running = null })
    return this.running
  }

  /** Runs a delivery pass now when started, so a freshly queued handoff does not wait for the next timer tick. */
  nudge(): void {
    if (!this.started) return
    void this.tick().catch((error: unknown) => this.report(`The wake-up lines stopped a pass: ${ErrorText.of(error)}`))
  }

  /** Surfaced deferred wakes for one session, oldest first. */
  blockedOf(sessionId: string): readonly SessionBlockedNotifyInfo[] {
    const entries: SessionBlockedNotifyInfo[] = []
    for (const entry of this.deferred.values()) {
      if (entry.sessionId !== sessionId) continue
      const info: SessionBlockedNotifyInfo = {
        id: entry.id,
        reason: entry.reason,
        text: entry.text,
        since: entry.since,
        deferredAt: entry.deferredAt,
        hasDraft: entry.hasDraft,
      }
      if (entry.hasDraft && !entry.draftCopyable) info.draftCopyable = false
      entries.push(info)
    }
    entries.sort((left, right) =>
      left.since - right.since || left.deferredAt - right.deferredAt || left.id.localeCompare(right.id))
    return entries
  }

  /** Expires every coalesced source item matching `(sessionId, id)` and clears its surfaced deferral. */
  dismiss(sessionId: string, id: string): Promise<'dismissed' | 'not-found'> {
    return this.serialize(async () => {
      const group = this.findPendingGroup(sessionId, id)
      const deferredKey = this.findDeferredKey(sessionId, id)
      if (group === null) {
        if (deferredKey !== null && this.clearDeferred(deferredKey)) this.onChanged?.()
        return 'not-found'
      }
      await SessionNotifier.note(group.items, 'expired', this.now())
      this.classified.delete(group.key)
      if (this.clearDeferred(group.key)) this.onChanged?.()
      return 'dismissed'
    })
  }

  /**
   * Attempts delivery of one surfaced wake immediately inside the single-flight serialization gate,
   * so an overlapping `tick()` pass cannot type the same line twice.
   */
  deliverNow(sessionId: string, id: string): Promise<SessionNotifyDeliverNowOutcome> {
    return this.serialize(async () => {
      const group = this.findPendingGroup(sessionId, id)
      const deferredKey = this.findDeferredKey(sessionId, id)
      if (group === null) {
        if (deferredKey !== null && this.clearDeferred(deferredKey)) this.onChanged?.()
        return 'not-found'
      }
      const since = Math.min(...group.items.map(({ item }) => item.at))
      const answer = await this.deliverGroup(group.sessionId, group.text, since)
      const at = this.now()
      const changed = await this.applyDeliverAnswer(group, since, answer, at, false)
      if (changed) this.onChanged?.()
      if (answer === 'delivered' || answer === 'typed' || answer === 'gone') return answer
      else if (answer.kind === 'deferred') return 'deferred'
      else throw new Error(`Unknown deliver result: ${JSON.stringify(answer.kind satisfies never)}`)
    })
  }

  /** When the try after `attempts` refused tries is due, counted from the result. */
  static offsetOf(attempts: number): number {
    const pace = SessionNotifier.paceMillisecondsConst
    if (attempts < pace.length) return pace[attempts]
    return pace[pace.length - 1] + (attempts - pace.length + 1) * SessionNotifier.repeatMillisecondsConst
  }

  static keyOf(sessionId: string, text: string): string {
    return `${sessionId}\n${text}`
  }

  static idOf(key: string): string {
    return createHash('sha256').update(key).digest('hex').slice(0, 16)
  }

  private serialize<T>(work: () => Promise<T>): Promise<T> {
    const previous = this.gate
    let release!: () => void
    this.gate = new Promise<void>((resolve) => { release = resolve })
    return previous.then(work).finally(() => { release() })
  }

  private async pass(): Promise<void> {
    const now = this.now()
    const sessions = this.sessions()
    const groups = this.readGroups(sessions)
    const byId = new Map(sessions.map((session) => [session.sessionId, session]))
    for (const record of this.watch.watched())
      await this.watch.observe(record.sessionId, {
        life: SessionNotifier.lifeOf(byId.get(record.sessionId)), group: groups.get(record.sessionId) ?? null,
        state: AutomationStates.readOf(byId.get(record.sessionId)?.automationState) ?? null,
      }, now)
    if (this.beforePass !== undefined)
      await this.beforePass(sessions, this.isReconciled?.() ?? true, now)

    const pending = this.sources.flatMap((source) => source.pending().map((item) => ({ source, item })))
    let deferredChanged = false

    // Nothing survives past 14 days. Items older than 24 h that were never attempted, or that were
    // already classified in this process as non-surfaced, expire immediately; previously attempted
    // items not yet classified after restart are classified first so surfaced deferrals survive restarts.
    const expiredNow: SourcedNotify[] = []
    const alive: SourcedNotify[] = []
    for (const record of pending) {
      const age = now - record.item.at
      const key = SessionNotifier.keyOf(record.item.sessionId, record.item.text)
      if (age > SessionNotifier.surfacedGiveUpMsConst) expiredNow.push(record)
      else if (age > SessionNotifier.giveUpMillisecondsConst
        && !this.deferred.has(key)
        && (record.item.attempts === 0 || this.classified.has(key)))
        expiredNow.push(record)
      else alive.push(record)
    }
    if (expiredNow.length > 0) await SessionNotifier.note(expiredNow, 'expired', now)

    const activeGroups = SessionNotifier.groups(alive, now)
    const activeKeys = new Set(activeGroups.map((group) => group.key))
    for (const key of [...this.deferred.keys()])
      if (!activeKeys.has(key) && this.clearDeferred(key)) deferredChanged = true
    for (const key of [...this.classified])
      if (!activeKeys.has(key)) this.classified.delete(key)

    const composerCache = new Map<string, SessionNotifyComposerState>()
    const readComposer = async (sessionId: string): Promise<SessionNotifyComposerState> => {
      const cached = composerCache.get(sessionId)
      if (cached !== undefined) return cached
      let state: SessionNotifyComposerState
      try {
        state = await this.port.composerState(sessionId)
      } catch (error) {
        this.report(`The composer state of session ${sessionId} could not be read: ${ErrorText.of(error)}`)
        state = 'working'
      }
      composerCache.set(sessionId, state)
      return state
    }

    for (const group of activeGroups) {
      const deferred = this.deferred.get(group.key)
      const needsRestartClassify = group.hasAttempted && !this.classified.has(group.key)
      let readyNow = group.due || needsRestartClassify

      if (!readyNow && deferred !== undefined) {
        const state = await readComposer(group.sessionId)
        if (state === 'empty') {
          if (deferred.hasDraft) {
            deferred.hasDraft = false
            deferred.draftCopyable = false
            deferredChanged = true
          }
          deferred.emptyPasses += 1
          const quiet = this.isUserQuiet(group.sessionId, now)
          if (deferred.emptyPasses >= 2 || quiet) readyNow = true
        } else deferred.emptyPasses = 0
      }

      if (!readyNow) continue
      const since = Math.min(...group.items.map(({ item }) => item.at))
      const answer = await this.deliverGroup(group.sessionId, group.text, since)
      const at = this.now()
      if (await this.applyDeliverAnswer(group, since, answer, at, true)) deferredChanged = true
    }

    if (deferredChanged) this.onChanged?.()
    await this.release()
  }

  private isUserQuiet(sessionId: string, now: number): boolean {
    if (this.port.lastUserInputAt === undefined) return false
    const lastInput = this.port.lastUserInputAt(sessionId)
    if (lastInput === null) return true
    return now - lastInput >= SessionNotifier.userQuietMillisecondsConst
  }

  private async deliverGroup(sessionId: string, text: string, since: number): Promise<SessionNotifyDeliverResult> {
    try {
      return await this.port.deliver(sessionId, text, since)
    } catch (error) {
      this.report(`The wake-up line could not be typed into session ${sessionId}: ${ErrorText.of(error)}`)
      return { kind: 'deferred', reason: 'transient' }
    }
  }

  private async applyDeliverAnswer(
    group: NotifyGroup,
    since: number,
    answer: SessionNotifyDeliverResult,
    at: number,
    expireOldTransient: boolean,
  ): Promise<boolean> {
    if (answer === 'delivered') {
      this.classified.delete(group.key)
      const changed = this.clearDeferred(group.key)
      await SessionNotifier.note(group.items, 'delivered', at)
      return changed
    } else if (answer === 'typed') {
      this.classified.delete(group.key)
      const changed = this.clearDeferred(group.key)
      await SessionNotifier.note(group.items, 'delivered', at)
      this.typed.push({ sessionId: group.sessionId, text: group.text, since, typedAt: at })
      this.port.holding(group.sessionId, true)
      return changed
    } else if (answer === 'gone') {
      this.classified.delete(group.key)
      const changed = this.clearDeferred(group.key)
      await SessionNotifier.note(group.items, 'expired', at)
      return changed
    } else if (answer.kind === 'deferred') {
      this.classified.add(group.key)
      if (answer.reason === 'transient') {
        const changed = this.clearDeferred(group.key)
        if (expireOldTransient) {
          const tooOld = group.items.filter(({ item }) => at - item.at > SessionNotifier.giveUpMillisecondsConst)
          const fresh = group.items.filter(({ item }) => at - item.at <= SessionNotifier.giveUpMillisecondsConst)
          if (tooOld.length > 0) await SessionNotifier.note(tooOld, 'expired', at)
          if (fresh.length > 0) await SessionNotifier.note(fresh, 'attempted', at)
        } else await SessionNotifier.note(group.items, 'attempted', at)
        return changed
      } else if (answer.reason === 'foreign-draft' || answer.reason === 'dialog' || answer.reason === 'not-live') {
        const hasDraft = answer.hasDraft ?? (answer.draft !== undefined && answer.draft.length > 0)
        const draftCopyable = answer.draftCopyable ?? hasDraft
        const changed = this.setDeferred(group, since, answer.reason, hasDraft, draftCopyable, at)
        await SessionNotifier.note(group.items, 'attempted', at)
        return changed
      } else throw new Error(`Unknown notify deferral reason: ${JSON.stringify(answer.reason satisfies never)}`)
    } else throw new Error(`Unknown notify answer: ${JSON.stringify(answer.kind satisfies never)}`)
  }

  private setDeferred(
    group: NotifyGroup,
    since: number,
    reason: SurfacedDeferralReason,
    hasDraft: boolean,
    draftCopyable: boolean,
    at: number,
  ): boolean {
    const existing = this.deferred.get(group.key)
    if (existing !== undefined) {
      const changed = existing.reason !== reason
        || existing.since !== since
        || existing.hasDraft !== hasDraft
        || existing.draftCopyable !== draftCopyable
      existing.reason = reason
      existing.since = since
      existing.hasDraft = hasDraft
      existing.draftCopyable = draftCopyable
      existing.emptyPasses = 0
      return changed
    }
    this.deferred.set(group.key, {
      key: group.key,
      id: SessionNotifier.idOf(group.key),
      sessionId: group.sessionId,
      reason,
      text: group.text,
      since,
      deferredAt: at,
      hasDraft,
      draftCopyable,
      emptyPasses: 0,
    })
    return true
  }

  private clearDeferred(key: string): boolean {
    return this.deferred.delete(key)
  }

  private findDeferredKey(sessionId: string, id: string): string | null {
    for (const entry of this.deferred.values())
      if (entry.sessionId === sessionId && entry.id === id) return entry.key
    return null
  }

  private findPendingGroup(sessionId: string, id: string): NotifyGroup | null {
    const pending = this.sources.flatMap((source) => source.pending().map((item) => ({ source, item })))
    for (const group of SessionNotifier.groups(pending, this.now()))
      if (group.sessionId === sessionId && SessionNotifier.idOf(group.key) === id) return group
    return null
  }

  /**
   * A typed line holds the idle gate until the agent's transcript shows its turn, at most the hold:
   * in Mirabia 133 (2026-11-01) a conflict handoff marked delivered on typing sat 83 s before its turn
   * while Jamat counted the worker idle. It is never typed again: a lost submit costs the hold, not a
   * second line in a working agent.
   */
  private async release(): Promise<void> {
    for (const line of [...this.typed]) {
      let taken = false
      try {
        taken = await this.port.taken(line.sessionId, line.text, line.since)
      } catch (error) {
        this.report(`The wake-up line typed into session ${line.sessionId} could not be checked: ${ErrorText.of(error)}`)
      }
      if (!taken && this.now() - line.typedAt < SessionNotifier.holdMillisecondsConst) continue
      this.typed.splice(this.typed.indexOf(line), 1)
      this.port.holding(line.sessionId, false)
    }
  }

  private static lifeOf(session: SessionInfo | undefined): NotifyObservation['life'] {
    if (session === undefined) return 'gone'
    const life = session.life
    if (life === 'ended' || life === 'lost') return 'gone'
    else if (life === 'starting' || life === 'live') return 'live'
    else throw new Error(`Unknown session life: ${JSON.stringify(life satisfies never)}`)
  }

  private static async note(records: readonly SourcedNotify[], state: 'delivered' | 'attempted' | 'expired', at: number): Promise<void> {
    const ids = new Map<NotifySource, string[]>()
    for (const { source, item } of records) {
      const selected = ids.get(source) ?? []
      selected.push(item.id)
      ids.set(source, selected)
    }
    for (const [source, selected] of ids)
      await source.note(selected, state, at)
  }

  private static groups(records: readonly SourcedNotify[], now: number): NotifyGroup[] {
    const groups = new Map<string, NotifyGroup>()
    for (const record of records) {
      const notify = record.item
      const key = SessionNotifier.keyOf(notify.sessionId, notify.text)
      const group = groups.get(key) ?? {
        key,
        sessionId: notify.sessionId,
        text: notify.text,
        items: [],
        due: false,
        hasAttempted: false,
      }
      group.items.push(record)
      group.due ||= now >= notify.at + SessionNotifier.offsetOf(notify.attempts)
      group.hasAttempted ||= notify.attempts > 0
      groups.set(key, group)
    }
    return [...groups.values()]
  }

  private arm(): void {
    if (!this.started) return
    this.timer = setTimeout(() => {
      this.timer = null
      this.tick()
        .catch((error: unknown) => this.report(`The wake-up lines stopped a pass: ${ErrorText.of(error)}`))
        .finally(() => this.arm())
    }, SessionNotifier.tickMillisecondsConst)
    this.timer.unref()
  }
}
