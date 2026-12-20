import { ErrorText } from '../../shared/errorText'
import type { SessionWaitTicketRef, TicketWaitReader } from './sessionWaits.types'
import type { SessionWaitsStore } from './sessionWaitsStore'
import { SessionWaitText } from './sessionWaitText'

export interface TicketWaitPollerDeps {
  store: Pick<SessionWaitsStore, 'activeWaits' | 'list' | 'fireExternal' | 'recordPollSuccess' | 'recordPollError'>
  reader: TicketWaitReader
  now?: () => number
  report: (message: string) => void
  onFired?: () => void
  pollIntervalMs?: number
}

interface BackoffState {
  failures: number
  nextAllowedAt: number
}

/**
 * Polls active `ticket` waits through the neutral `TicketWaitReader` on a ~60 s cadence only while
 * active waits exist, with per-ref fault isolation, exponential transient backoff, and immediate
 * wake support when a local `ticket.close` finishes.
 */
export class TicketWaitPoller {
  static readonly pollIntervalMsConst = 60_000
  static readonly maxBackoffMsConst = 30 * 60_000

  private readonly store: TicketWaitPollerDeps['store']
  private readonly reader: TicketWaitReader
  private readonly now: () => number
  private readonly report: (message: string) => void
  private readonly onFired: (() => void) | undefined
  private readonly pollIntervalMs: number
  private readonly backoff: Map<string, BackoffState>
  private timer: ReturnType<typeof setTimeout> | null
  private running: Promise<void> | null
  private abort: AbortController | null
  private started: boolean

  constructor(deps: TicketWaitPollerDeps) {
    this.store = deps.store
    this.reader = deps.reader
    this.now = deps.now ?? Date.now
    this.report = deps.report
    this.onFired = deps.onFired
    this.pollIntervalMs = deps.pollIntervalMs ?? TicketWaitPoller.pollIntervalMsConst
    this.backoff = new Map()
    this.timer = null
    this.running = null
    this.abort = null
    this.started = false
  }

  static refKey(ref: SessionWaitTicketRef): string {
    return `${ref.tracker}\0${ref.project}\0${ref.ticket}`
  }

  start(): void {
    if (this.started) return
    this.started = true
    this.arm()
  }

  async stop(): Promise<void> {
    this.started = false
    if (this.timer !== null) clearTimeout(this.timer)
    this.timer = null
    this.abort?.abort()
    this.abort = null
    const inflight = this.running
    if (inflight !== null) await inflight.catch(() => undefined)
  }

  /** Immediately wakes any wait matching locally closed ticket refs without waiting for the 60 s poll. */
  nudgeClosed(refs: readonly SessionWaitTicketRef[], revisions: readonly string[]): number {
    if (refs.length === 0) return 0
    const closedKeys = new Set(refs.map(TicketWaitPoller.refKey))
    const formattedRevs = revisions.map((rev) => rev.startsWith('r') ? rev : `r${rev}`)
    const now = this.now()
    let fired = 0
    for (const wait of this.store.list()) {
      if (wait.trigger.kind !== 'ticket') continue
      if (!closedKeys.has(TicketWaitPoller.refKey(wait.trigger.ref))) continue
      const text = SessionWaitText.forTicket(wait.trigger.displayRef, wait.trigger.url, formattedRevs, wait.note)
      if (this.store.fireExternal(wait.id, text, now)) {
        this.backoff.delete(wait.id)
        fired += 1
      }
    }
    if (fired > 0) this.onFired?.()
    return fired
  }

  /** One single-flight poll pass; runs zero tracker reads when no active ticket waits are due. */
  tick(): Promise<void> {
    this.running ??= this.pass().finally(() => { this.running = null })
    return this.running
  }

  private async pass(): Promise<void> {
    const active = this.store.activeWaits('ticket')
    const activeIds = new Set(active.map((wait) => wait.id))
    for (const id of [...this.backoff.keys()])
      if (!activeIds.has(id)) this.backoff.delete(id)
    if (active.length === 0) return

    const now = this.now()
    const due = active.filter((wait) => {
      const state = this.backoff.get(wait.id)
      return state === undefined || now >= state.nextAllowedAt
    })
    if (due.length === 0) return

    const byTracker = new Map<string, typeof due>()
    for (const wait of due) {
      const group = byTracker.get(wait.trigger.ref.tracker) ?? []
      group.push(wait)
      byTracker.set(wait.trigger.ref.tracker, group)
    }

    const controller = new AbortController()
    this.abort = controller
    let anyFired = false

    try {
      for (const group of byTracker.values()) {
        if (controller.signal.aborted) break
        const uniqueRefs = new Map<string, SessionWaitTicketRef>()
        for (const wait of group) uniqueRefs.set(TicketWaitPoller.refKey(wait.trigger.ref), wait.trigger.ref)

        let results: ReadonlyMap<string, import('./sessionWaits.types').TicketWaitReadOutcome>
        try {
          results = await this.reader.readStates([...uniqueRefs.values()], controller.signal)
        } catch (error) {
          if (controller.signal.aborted) break
          const detail = ErrorText.of(error)
          this.report(`Ticket wait poll failed: ${detail}`)
          const at = this.now()
          for (const wait of group) this.recordTransient(wait.id, detail, at)
          continue
        }
        if (controller.signal.aborted) break

        const at = this.now()
        for (const wait of group) {
          const outcome = results.get(TicketWaitPoller.refKey(wait.trigger.ref))
          if (outcome === undefined) continue
          if ('error' in outcome) {
            if (outcome.permanent) {
              this.backoff.delete(wait.id)
              this.store.recordPollError(wait.id, outcome.error, true, at)
            } else this.recordTransient(wait.id, outcome.error, at)
          } else if (outcome.state === 'closed') {
            this.backoff.delete(wait.id)
            const text = SessionWaitText.forTicket(outcome.displayRef, outcome.url, undefined, wait.note)
            if (this.store.fireExternal(wait.id, text, at)) anyFired = true
          } else if (outcome.state === 'open') {
            this.backoff.delete(wait.id)
            this.store.recordPollSuccess(wait.id, at)
          } else throw new Error(`Unknown ticket state: ${JSON.stringify(outcome.state satisfies never)}`)
        }
      }
    } finally {
      if (this.abort === controller) this.abort = null
    }

    if (anyFired) this.onFired?.()
  }

  private recordTransient(waitId: string, error: string, at: number): void {
    const previous = this.backoff.get(waitId)
    const failures = (previous?.failures ?? 0) + 1
    const delay = Math.min(
      this.pollIntervalMs * Math.pow(2, failures),
      TicketWaitPoller.maxBackoffMsConst,
    )
    this.backoff.set(waitId, { failures, nextAllowedAt: at + delay })
    this.store.recordPollError(waitId, error, false, at)
  }

  private arm(): void {
    if (!this.started) return
    this.timer = setTimeout(() => {
      this.timer = null
      this.tick()
        .catch((error: unknown) => this.report(`Ticket wait poll stopped: ${ErrorText.of(error)}`))
        .finally(() => this.arm())
    }, this.pollIntervalMs)
    this.timer.unref()
  }
}
