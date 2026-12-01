import type { AttentionSnapshot } from '../../../lib-orchestrator/clientApi/attention'
import { ErrorText } from '../../../lib-orchestrator/shared/errorText'
import type { AttentionItem, AttentionSource } from './attentionSource.types'

export interface AttentionQueuePorts {
  /** Initial live sources; additional sources may be registered before use. */
  sources?: readonly AttentionSource[]
  /** The focused workspace and its active panel; null while no workspace window has the focus. */
  front(): { panelId: string | null } | null
  /** The active panel of the last focused workspace, also while another application is in front. */
  lastActivePanel(): string | null
  focus(panelId: string): Promise<void>
  /** Whether automatic switching is enabled (`versioning.activateSessionOnCommit`). */
  autoSwitchEnabled(): boolean
  /** How long the person must not type before a pending item comes forward automatically. */
  idleMilliseconds(): number
  returnEnabled(): boolean
  /** How long a return stays valid after the first item came forward, or null for no limit. */
  returnWindowMilliseconds(): number | null
  onChanged(): void
  report(message: string): void
  now?(): number
}

interface HoldingEntry {
  key: string
  panelId: string
}

/**
 * The one coordinator of what currently waits for the person's action (`! N` in the status bar)
 * and when it automatically takes the screen.
 *
 * Items are pulled on demand from registered `AttentionSource` providers whenever underlying state
 * changes (commits, sessions, tabs, presentation) - never polled on a timer and never drifting from
 * live state. An item stays in `snapshot().items` until its source stops reporting it (i.e. until
 * the person finishes it), never disappearing merely because the UI switched to it.
 *
 * Auto-switch:
 * - While the person types (within `idleMilliseconds`, default 30 s), nothing steals focus.
 * - Once idle with a workspace window focused, the first pending item comes forward and holds the
 *   queue while the person stays in its panel.
 * - If the person is already in a panel that owns a pending item (e.g. manual open or tree click),
 *   that item holds without creating a return destination.
 * - Finishing a held item inside its own panel immediately advances to the next pending item, and
 *   after the last one returns to the panel that was in front before the sequence started.
 * - Leaving an unfinished item (by switching tabs or cycling past it with `! N`) records the visit
 *   and starts a fresh quiet window; the item stays in `! N` and stays clickable, while auto-switch
 *   skips it until `revisitCooldownMillisecondsConst` (10 min) passes. Other unvisited items still
 *   come forward after the normal quiet time.
 * - An agent turn that starts in the panel in front (the person sent it instructions) shortens the
 *   quiet time to `afterTurnStartMillisecondsConst`; a further key restores the full quiet time.
 * - Clicking `! N` cycles round-robin through all pending items regardless of typing or visit cooldown.
 */
export class AttentionQueue {
  static readonly afterTurnStartMillisecondsConst = 3_000
  static readonly revisitCooldownMillisecondsConst = 600_000

  private readonly ports: AttentionQueuePorts
  private readonly sources: AttentionSource[]
  private items: AttentionItem[] = []
  private readonly arrival = new Map<string, number>()
  private readonly failed = new Map<string, number>()
  private readonly visited = new Map<string, number>()
  private nextArrival = 0
  private holding: HoldingEntry | null = null
  /** Where the end of an auto-switched sequence returns to, and when its first item came forward. */
  private origin: { panelId: string; at: number } | null = null
  private lastInputAt: number
  private lastShownAt = Number.NEGATIVE_INFINITY
  private timer: ReturnType<typeof setTimeout> | null = null
  private timerAt = Number.POSITIVE_INFINITY
  private turn: Promise<void> = Promise.resolve()
  private settleQueued = false
  private stopped = false
  private published = '[]'
  private revision = 0

  constructor(ports: AttentionQueuePorts) {
    this.ports = ports
    this.sources = [...(ports.sources ?? [])]
    this.lastInputAt = this.now()
  }

  register(source: AttentionSource): void {
    if (this.stopped) return
    this.sources.push(source)
    this.refresh()
  }

  /** Something a source or presentation holds changed: re-read live sources and reconcile. */
  refresh(): void {
    if (this.settleQueued || this.stopped) return
    this.settleQueued = true
    void this.inTurn(async () => {
      this.settleQueued = false
      await this.settle()
    })
  }

  /** A key in a workspace window, or a workspace window taking the focus. */
  personActive(): void {
    if (this.stopped) return
    this.lastInputAt = this.now()
    if (this.items.length === 0 || !this.ports.autoSwitchEnabled()) return
    const delay = this.ports.idleMilliseconds()
    if (delay === 0) this.refresh()
    else this.arm(delay)
  }

  /**
   * An agent turn started in one of these panels. In the panel in front it means the person has just
   * sent that session its instructions, so the next pending item may come forward soon.
   */
  turnStarted(panelIds: readonly string[]): void {
    if (this.stopped) return
    const front = this.ports.front()
    if (front === null || front.panelId === null || !panelIds.includes(front.panelId)) return
    const sooner = this.now() - this.ports.idleMilliseconds() + AttentionQueue.afterTurnStartMillisecondsConst
    if (this.lastInputAt <= sooner && this.lastShownAt <= sooner) return
    this.lastInputAt = Math.min(this.lastInputAt, sooner)
    this.lastShownAt = Math.min(this.lastShownAt, sooner)
    if (this.items.length > 0 && this.ports.autoSwitchEnabled()) this.refresh()
  }

  /** Status bar click: cycle round-robin to the next pending item immediately, typing or not. */
  next(): Promise<void> {
    return this.inTurn(async () => {
      if (this.stopped) return
      this.sync()
      if (this.items.length === 0) return
      const activePanel = this.ports.front()?.panelId ?? this.ports.lastActivePanel()
      let currentIndex = -1
      if (this.holding !== null && activePanel === this.holding.panelId)
        currentIndex = this.items.findIndex((item) => item.key === this.holding!.key)
      if (currentIndex < 0 && activePanel !== null)
        currentIndex = this.items.findIndex((item) => item.panelId === activePanel)
      if (currentIndex >= 0) this.visited.set(this.items[currentIndex]!.key, this.now())
      // The person chose where to go, so clear any previous return destination.
      this.holding = null
      this.origin = null
      const count = this.items.length
      for (let step = 1; step <= count; step++) {
        if (this.stopped) return
        const target = this.items[(currentIndex + step) % count]!
        this.failed.delete(target.key)
        if (await this.show(target)) return
      }
    })
  }

  snapshot(): AttentionSnapshot {
    return { revision: this.revision, items: this.views() }
  }

  stop(): void {
    this.stopped = true
    if (this.timer !== null) clearTimeout(this.timer)
    this.timer = null
    this.timerAt = Number.POSITIVE_INFINITY
    this.items = []
    this.arrival.clear()
    this.failed.clear()
    this.visited.clear()
    this.holding = null
    this.origin = null
    this.publish()
  }

  private async settle(): Promise<void> {
    if (this.stopped) return
    this.sync()
    const holding = this.holding
    if (holding !== null) {
      const heldItem = this.items.find((item) => item.key === holding.key)
      if (heldItem !== undefined) {
        if (heldItem.panelId !== null) holding.panelId = heldItem.panelId
        if (this.ports.lastActivePanel() === holding.panelId) return
        // Leaving an unfinished item records the visit so auto-switch waits the revisit cooldown
        // before pulling the person back, while other unvisited items wait only the quiet window.
        const leftAt = this.now()
        this.markPanelVisited(holding.panelId, holding.key, leftAt)
        this.holding = null
        this.origin = null
        this.lastInputAt = leftAt
      } else {
        this.holding = null
        // Finishing in the item's own panel is working through the queue; anywhere else is not.
        if (this.ports.front()?.panelId === holding.panelId) { await this.advance(); return }
        this.origin = null
      }
    }
    // If the person is already inside a panel that holds a pending item, adopt it as held so
    // another pending item does not steal focus while they review it.
    const activePanel = this.ports.lastActivePanel()
    if (activePanel !== null) {
      const resident = this.items.find((item) => item.panelId === activePanel)
      if (resident !== undefined) {
        this.holding = { key: resident.key, panelId: activePanel }
        this.origin = null
        return
      }
    }
    await this.whenIdle()
  }

  private async advance(): Promise<void> {
    if (!this.ports.autoSwitchEnabled()) {
      this.origin = null
      return
    }
    const now = this.now()
    const next = this.nextAutoCandidate(now)
    if (next !== undefined) { await this.show(next); return }
    const origin = this.origin
    this.origin = null
    if (origin !== null && this.ports.returnEnabled()) {
      const window = this.ports.returnWindowMilliseconds()
      if (window === null || now - origin.at <= window) await this.ports.focus(origin.panelId)
    }
    const wait = this.nextCandidateDelay(this.now())
    if (wait !== null && this.ports.front() !== null) this.arm(wait)
  }

  private async whenIdle(): Promise<void> {
    if (!this.ports.autoSwitchEnabled()) return
    const front = this.ports.front()
    if (front === null) return
    const now = this.now()
    const next = this.nextAutoCandidate(now)
    if (next === undefined) {
      const wait = this.nextCandidateDelay(now)
      if (wait !== null) this.arm(wait)
      return
    }
    const remaining = Math.max(this.lastInputAt, this.lastShownAt) + this.ports.idleMilliseconds() - now
    if (remaining > 0) { this.arm(remaining); return }
    this.origin = front.panelId !== null ? { panelId: front.panelId, at: now } : null
    await this.show(next)
  }

  private async show(item: AttentionItem): Promise<boolean> {
    let panelId: string | null
    try { panelId = await item.show() }
    catch (error) {
      this.ports.report(`${item.title} could not be brought forward: ${ErrorText.of(error)}`)
      panelId = null
    }
    this.lastShownAt = this.now()
    // An unconfirmed show stops the sequence rather than spinning or leaping blindly ahead.
    if (panelId === null) {
      this.failed.set(item.key, this.lastShownAt)
      this.holding = null
      this.origin = null
      if (this.ports.autoSwitchEnabled()) {
        const delay = this.ports.idleMilliseconds()
        const wait = this.nextAutoCandidate(this.lastShownAt) !== undefined
          ? (delay > 0 ? delay : null)
          : this.nextCandidateDelay(this.lastShownAt)
        if (wait !== null) this.arm(Math.max(delay, wait))
      }
      return false
    }
    this.failed.delete(item.key)
    this.holding = { key: item.key, panelId }
    if (this.origin?.panelId === panelId) this.origin = null
    return true
  }

  private sync(): void {
    const seen = new Set<string>()
    const collected: AttentionItem[] = []
    for (const source of this.sources) {
      let entries: readonly AttentionItem[]
      try { entries = source.read() }
      catch (error) {
        this.ports.report(`An attention source could not be read: ${ErrorText.of(error)}`)
        continue
      }
      for (const entry of entries) {
        if (seen.has(entry.key)) continue
        seen.add(entry.key)
        if (!this.arrival.has(entry.key)) this.arrival.set(entry.key, ++this.nextArrival)
        collected.push(entry)
      }
    }
    for (const key of [...this.arrival.keys()])
      if (!seen.has(key)) this.arrival.delete(key)
    for (const key of [...this.failed.keys()])
      if (!seen.has(key)) this.failed.delete(key)
    for (const key of [...this.visited.keys()])
      if (!seen.has(key)) this.visited.delete(key)
    collected.sort((left, right) => (this.arrival.get(left.key) ?? 0) - (this.arrival.get(right.key) ?? 0))
    this.items = collected
    this.publish()
  }

  private markPanelVisited(panelId: string, key: string, at: number): void {
    this.visited.set(key, at)
    for (const item of this.items)
      if (item.panelId === panelId) this.visited.set(item.key, at)
  }

  private revisitRemaining(key: string, now: number): number {
    const visitedAt = this.visited.get(key)
    if (visitedAt === undefined) return 0
    return Math.max(0, visitedAt + AttentionQueue.revisitCooldownMillisecondsConst - now)
  }

  /**
   * Prefer unvisited never-failed items first, then visited items past their revisit cooldown,
   * then cooled-down failed items when idle delay > 0.
   */
  private nextAutoCandidate(now: number): AttentionItem | undefined {
    const fresh = this.items.find((item) => !this.failed.has(item.key) && !this.visited.has(item.key))
    if (fresh !== undefined) return fresh
    const due = this.items.find((item) => !this.failed.has(item.key) && this.revisitRemaining(item.key, now) === 0)
    if (due !== undefined) return due
    const delay = this.ports.idleMilliseconds()
    if (delay <= 0) return undefined
    return this.items.find((item) => {
      const failedAt = this.failed.get(item.key)
      return failedAt !== undefined && now - failedAt >= delay && this.revisitRemaining(item.key, now) === 0
    })
  }

  /** Shortest wait until any pending item becomes eligible for auto-switch, or null if none can. */
  private nextCandidateDelay(now: number): number | null {
    const delay = this.ports.idleMilliseconds()
    let soonest: number | null = null
    for (const item of this.items) {
      const revisitWait = this.revisitRemaining(item.key, now)
      const failedAt = this.failed.get(item.key)
      let itemWait = revisitWait
      if (failedAt !== undefined) {
        if (delay <= 0) continue
        itemWait = Math.max(revisitWait, Math.max(0, failedAt + delay - now))
      }
      if (soonest === null || itemWait < soonest) soonest = itemWait
    }
    return soonest
  }

  /** Never late: an earlier timer stays and measures again when it fires; a later one is replaced. */
  private arm(delay: number): void {
    if (this.stopped) return
    const at = this.now() + Math.max(0, delay)
    if (this.timer !== null) {
      if (this.timerAt <= at) return
      clearTimeout(this.timer)
    }
    this.timerAt = at
    this.timer = setTimeout(() => {
      this.timer = null
      this.timerAt = Number.POSITIVE_INFINITY
      this.refresh()
    }, Math.max(0, delay))
  }

  private views(): AttentionSnapshot['items'] {
    return this.items.map((item) => ({ key: item.key, kind: item.kind, sessionId: item.sessionId, title: item.title }))
  }

  private publish(): void {
    const text = JSON.stringify(this.views())
    if (text === this.published) return
    this.published = text
    this.revision += 1
    this.ports.onChanged()
  }

  private inTurn(operation: () => Promise<void>): Promise<void> {
    const next = this.turn.then(operation).catch((error: unknown) => {
      this.ports.report(`The attention queue failed: ${ErrorText.of(error)}`)
    })
    this.turn = next
    return next
  }

  private now(): number {
    return this.ports.now?.() ?? Date.now()
  }
}
