import type { AttentionDebugEntry, AttentionDebugStatus, AttentionSnapshot, AttentionTiming } from '../../../lib-orchestrator/clientApi/attention'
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
  /** Runs a show so that it selects the tab without raising any window (no workspace window has the focus). */
  inBackground<T>(operation: () => Promise<T>): Promise<T>
  /** Whether automatic switching is enabled (`versioning.activateSessionOnCommit`). */
  autoSwitchEnabled(): boolean
  /** How long the person must not type before a pending item comes forward automatically. */
  idleMilliseconds(): number
  returnEnabled(): boolean
  /** How long a return stays valid after the last item of the sequence came forward, or null for no limit. */
  returnWindowMilliseconds(): number | null
  /** Local session IDs ignored right now (for example, sessions attached by an inbound remote connection). */
  ignoredLocalSessions?(): ReadonlySet<string>
  onChanged(): void
  report(message: string): void
  now?(): number
}

interface HoldingEntry {
  key: string
  panelId: string
  endsByPersonOnly: boolean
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
 * - Finishing a held item inside its own panel advances to the next pending item, and after the
 *   last one returns to the panel that was in front before the sequence started, both after the
 *   quiet time: a waiting state that flickers (an agent redrawing its prompt while the person
 *   scrolls) must not move the person, and an answer that starts the agent's turn takes only
 *   `afterTurnStartMillisecondsConst`. An item that ends only by the person's own click
 *   (`endsByPersonOnly`: a commit review, a Finish decision) moves on at once when it ends.
 * - Leaving an unfinished item (by switching tabs or cycling past it with `! N`) records the visit
 *   and starts a fresh quiet window; the item stays in `! N` and stays clickable, while auto-switch
 *   skips it until `revisitCooldownMillisecondsConst` (10 min) passes, also when it disappears and
 *   comes back meanwhile. Other unvisited items still come forward after the normal quiet time.
 *   Coming back to that item restores the sequence's return destination.
 * - An agent turn that starts in the panel in front (the person sent it instructions), or a plain
 *   Enter in an agent's terminal in front (`promptSent`, also a message the busy agent only queues),
 *   shortens the quiet time to `afterTurnStartMillisecondsConst`; a further key restores the full quiet time.
 * - Clicking `! N` cycles round-robin through all pending items regardless of typing or visit cooldown.
 */
export class AttentionQueue {
  /** After typing and Enter the person sees what the Enter did before anything moves. */
  static readonly afterTurnStartMillisecondsConst = 5_000
  static readonly revisitCooldownMillisecondsConst = 600_000
  /**
   * The Enter that submits a prompt also reaches `personActive` from the main process, by another
   * path and in either order; a key this close to the submit is that same Enter.
   */
  static readonly promptKeyMillisecondsConst = 1_000
  static readonly debugLogLimitConst = 300

  private readonly ports: AttentionQueuePorts
  private readonly sources: AttentionSource[]
  private items: AttentionItem[] = []
  private readonly arrival = new Map<string, number>()
  private readonly failed = new Map<string, number>()
  private readonly visited = new Map<string, number>()
  private ignoredKeys = new Set<string>()
  private nextArrival = 0
  private holding: HoldingEntry | null = null
  /** Where the end of an auto-switched sequence returns to, and when its latest item came forward. */
  private origin: { panelId: string; at: number } | null = null
  /** The panel where a held item just finished: the sequence goes on (next item or return) after the quiet time. */
  private finishedIn: string | null = null
  /** An item came forward while no workspace window had the focus: nothing else moves until the person is back. */
  private shownUnfocused = false
  /** The return destination of an item the person left unfinished: coming back to that item restores it. */
  private left: { key: string; origin: { panelId: string; at: number } } | null = null
  /** The active panel the debug log last recorded. */
  private notedPanel: string | null | undefined = undefined
  private promptSentAt = Number.NEGATIVE_INFINITY
  private lastInputAt: number
  private lastShownAt = Number.NEGATIVE_INFINITY
  private timer: ReturnType<typeof setTimeout> | null = null
  private timerAt = Number.POSITIVE_INFINITY
  private turn: Promise<void> = Promise.resolve()
  private settleQueued = false
  private stopped = false
  private published = ''
  private revision = 0
  private readonly log: AttentionDebugEntry[] = []
  private logSeq = 0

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
    const now = this.now()
    this.lastInputAt = now
    this.shownUnfocused = false
    const sameEnter = now - this.promptSentAt <= AttentionQueue.promptKeyMillisecondsConst
    if (sameEnter) this.shorten(now)
    this.note('input', sameEnter ? 'the submitting Enter' : '')
    this.publish()
    if (this.items.length === 0 || !this.ports.autoSwitchEnabled()) return
    if (this.ports.idleMilliseconds() === 0) this.refresh()
    else this.arm(this.quietEnd() - now)
  }

  /**
   * Plain Enter in an agent's terminal in front: the person sent it something, also when the agent
   * is busy and only queues the message, so no turn starts. Shortens the quiet time like `turnStarted`.
   */
  promptSent(): void {
    const front = this.ports.front()
    if (this.stopped || front === null) return
    const now = this.now()
    this.promptSentAt = now
    const shortened = this.shorten(now)
    this.note('submit', `in ${front.panelId}, shortened ${shortened}`)
    if (shortened && (this.items.length > 0 || this.finishedIn !== null) && this.ports.autoSwitchEnabled()) this.refresh()
    this.publish()
  }

  /**
   * An agent turn started in one of these panels. In the panel in front it means the person has just
   * sent that session its instructions, so the next pending item may come forward soon.
   */
  turnStarted(panelIds: readonly string[]): void {
    if (this.stopped) return
    const front = this.ports.front()
    if (front === null || front.panelId === null || !panelIds.includes(front.panelId)) return
    const shortened = this.shorten(this.now())
    this.note('turn-start', `in ${front.panelId}, shortened ${shortened}`)
    if (shortened && (this.items.length > 0 || this.finishedIn !== null) && this.ports.autoSwitchEnabled()) this.refresh()
  }

  /** Moves the quiet time's end to `after` from now; false when it already ends sooner. */
  private shorten(now: number, after = AttentionQueue.afterTurnStartMillisecondsConst): boolean {
    const sooner = now - this.ports.idleMilliseconds() + after
    if (this.lastInputAt <= sooner && this.lastShownAt <= sooner) return false
    this.lastInputAt = Math.min(this.lastInputAt, sooner)
    this.lastShownAt = Math.min(this.lastShownAt, sooner)
    return true
  }

  /** Status bar click: cycle round-robin to the next pending item immediately, typing or not. */
  next(): Promise<void> {
    return this.inTurn(async () => {
      if (this.stopped) return
      this.sync()
      this.note('click ! N')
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
      this.finishedIn = null
      this.left = null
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
    return { revision: this.revision, items: this.views(), timing: this.timing() }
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
    this.ignoredKeys.clear()
    this.holding = null
    this.origin = null
    this.finishedIn = null
    this.left = null
    this.publish()
  }

  private async settle(): Promise<void> {
    if (this.stopped) return
    this.sync()
    const panelNow = this.ports.lastActivePanel()
    if (panelNow !== this.notedPanel) {
      this.notedPanel = panelNow
      this.note('panel', `${panelNow}${this.ports.front() === null ? ' (no workspace window focused)' : ''}`)
    }
    const holding = this.holding
    if (holding !== null) {
      const heldItem = this.items.find((item) => item.key === holding.key)
      if (heldItem !== undefined) {
        if (heldItem.panelId !== null) holding.panelId = heldItem.panelId
        if (this.ports.lastActivePanel() === holding.panelId) return
        // Leaving an unfinished item records the visit so auto-switch waits the revisit cooldown
        // before pulling the person back, while other unvisited items wait only the quiet window.
        const leftAt = this.now()
        this.note('left unfinished', `${holding.key}: skipped for 10 min`)
        this.markPanelVisited(holding.panelId, holding.key, leftAt)
        if (this.origin !== null) this.left = { key: holding.key, origin: this.origin }
        this.holding = null
        this.origin = null
        this.lastInputAt = leftAt
      } else if (this.ignoredKeys.has(holding.key)) {
        this.holding = null
        this.origin = null
        this.finishedIn = null
        this.note('ignored', `${holding.key}: holding released`)
      } else {
        this.holding = null
        this.visited.delete(holding.key)
        // Finishing in the item's own panel is working through the queue; anywhere else is not.
        if (this.ports.front()?.panelId === holding.panelId) this.finishedIn = holding.panelId
        else this.origin = null
        // A commit, cancel or Finish decision is a click that already shows what it did: move on at once.
        if (this.finishedIn === holding.panelId && holding.endsByPersonOnly) this.shorten(this.now(), 0)
        this.note('finished', `${holding.key} ${this.finishedIn === holding.panelId ? `in its panel${holding.endsByPersonOnly ? ' by the person' : ''}: the sequence goes on` : 'elsewhere: no return'}`)
      }
    }
    // Going elsewhere after finishing is the person's own choice: no next item, no return.
    if (this.finishedIn !== null && this.ports.lastActivePanel() !== this.finishedIn) {
      this.note('went elsewhere', `${this.ports.lastActivePanel()}: the sequence ends without a return`)
      this.finishedIn = null
      this.origin = null
    }
    // If the person is already inside a panel that holds a pending item, adopt it as held so
    // another pending item does not steal focus while they review it.
    const activePanel = this.ports.lastActivePanel()
    if (activePanel !== null) {
      const resident = this.items.find((item) => item.panelId === activePanel)
      if (resident !== undefined) {
        // The next item in the panel just finished (a second review of that session, or a wait that
        // came back) continues the sequence at once: the person is already there, nothing moves.
        const continuing = this.finishedIn === activePanel
        if (!continuing) {
          // Back at an item left a moment ago: the sequence it belonged to still returns.
          this.origin = this.left?.key === resident.key ? this.left.origin : null
          this.left = null
        }
        this.finishedIn = null
        if (continuing && this.ports.autoSwitchEnabled()) { await this.show(resident); return }
        if (this.holding?.key !== resident.key)
          this.note('holding', `${resident.key}: the person is in its panel${this.origin === null ? '' : `, returns to ${this.origin.panelId}`}`)
        this.holding = { key: resident.key, panelId: activePanel, endsByPersonOnly: resident.endsByPersonOnly === true }
        return
      }
    }
    await this.whenIdle()
  }

  private async whenIdle(): Promise<void> {
    if (!this.ports.autoSwitchEnabled()) {
      if (this.origin !== null || this.finishedIn !== null) this.note('auto-switch off', 'sequence dropped')
      this.origin = null
      this.finishedIn = null
      return
    }
    const front = this.ports.front()
    const now = this.now()
    const remaining = this.quietEnd() - now
    const next = this.nextAutoCandidate(now)
    if (front === null) {
      await this.whenUnfocused(next, now, remaining)
      return
    }
    if (next === undefined) {
      const wait = this.nextCandidateDelay(now)
      if (wait !== null) this.arm(wait)
      if (this.finishedIn === null) return
      if (remaining > 0) { this.arm(remaining); return }
      await this.returnToOrigin(now)
      return
    }
    if (remaining > 0) { this.arm(remaining); return }
    if (this.finishedIn === null) this.origin = front.panelId !== null ? { panelId: front.panelId, at: now } : null
    this.finishedIn = null
    await this.show(next)
  }

  /**
   * With no workspace window focused, the first eligible item comes forward once after the quiet
   * time, in its tab only, so the person sees it when they look at Jamat. No next item and no return
   * follow until a key or the focus brings the person back.
   */
  private async whenUnfocused(next: AttentionItem | undefined, now: number, remaining: number): Promise<void> {
    if (this.shownUnfocused) return
    if (next === undefined) {
      const wait = this.nextCandidateDelay(now)
      if (wait !== null) this.arm(wait)
      return
    }
    if (remaining > 0) { this.arm(remaining); return }
    if (this.finishedIn === null) {
      const left = this.ports.lastActivePanel()
      this.origin = left !== null ? { panelId: left, at: now } : null
    }
    this.finishedIn = null
    this.shownUnfocused = true
    await this.show(next, true)
  }

  private async returnToOrigin(now: number): Promise<void> {
    const origin = this.origin
    this.origin = null
    this.finishedIn = null
    this.left = null
    if (origin === null) { this.note('no return', 'no origin recorded'); return }
    if (!this.ports.returnEnabled()) { this.note('no return', 'return after commit is off'); return }
    const window = this.ports.returnWindowMilliseconds()
    if (window !== null && now - origin.at > window) { this.note('no return', `${origin.panelId}: ${Math.round((now - origin.at) / 1000)} s since the last item, window ${window / 1000} s`); return }
    this.note('return', origin.panelId)
    await this.ports.focus(origin.panelId)
  }

  /** When a finished sequence returns to its origin, or null when it will not. */
  private returnAt(): number | null {
    if (this.finishedIn === null || this.origin === null || !this.ports.returnEnabled()) return null
    const at = this.quietEnd()
    const window = this.ports.returnWindowMilliseconds()
    return window === null || at - this.origin.at <= window ? at : null
  }

  private quietEnd(): number {
    return Math.max(this.lastInputAt, this.lastShownAt) + this.ports.idleMilliseconds()
  }

  private async show(item: AttentionItem, background = false): Promise<boolean> {
    const requestedAt = this.now()
    let panelId: string | null
    try { panelId = await (background ? this.ports.inBackground(() => item.show()) : item.show()) }
    catch (error) {
      this.ports.report(`${item.title} could not be brought forward: ${ErrorText.of(error)}`)
      panelId = null
    }
    this.lastShownAt = this.now()
    this.note('show', `${item.key}${background ? ' in the background' : ''}: ${panelId ?? 'refused'}`)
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
    this.holding = { key: item.key, panelId, endsByPersonOnly: item.endsByPersonOnly === true }
    this.left = null
    // The return window measures the stay in the last item, so working through several items in a
    // row does not use it up.
    if (this.origin?.panelId === panelId) this.origin = null
    else if (this.origin !== null) this.origin = { panelId: this.origin.panelId, at: requestedAt }
    return true
  }

  private sync(): void {
    const seen = new Set<string>()
    const ignored = new Set<string>()
    const ignoredSessions = this.ports.ignoredLocalSessions?.()
    const collected: AttentionItem[] = []
    for (const source of this.sources) {
      let entries: readonly AttentionItem[]
      try { entries = source.read() }
      catch (error) {
        this.ports.report(`An attention source could not be read: ${ErrorText.of(error)}`)
        continue
      }
      for (const entry of entries) {
        if (seen.has(entry.key) || ignored.has(entry.key)) continue
        if (entry.remote !== true && ignoredSessions !== undefined && ignoredSessions.has(entry.sessionId)) {
          ignored.add(entry.key)
          continue
        }
        seen.add(entry.key)
        if (!this.arrival.has(entry.key)) this.arrival.set(entry.key, ++this.nextArrival)
        collected.push(entry)
      }
    }
    for (const key of [...this.arrival.keys()])
      if (!seen.has(key)) this.arrival.delete(key)
    for (const key of [...this.failed.keys()])
      if (!seen.has(key)) this.failed.delete(key)
    // A visit outlives a short disappearance (a flickering wait), so it is dropped only once cooled down
    // or when an external peer takes over the session.
    const now = this.now()
    for (const key of [...this.visited.keys()])
      if (ignored.has(key) || !seen.has(key) && this.revisitRemaining(key, now) === 0) this.visited.delete(key)
    if (this.left !== null && ignored.has(this.left.key)) this.left = null
    collected.sort((left, right) => (this.arrival.get(left.key) ?? 0) - (this.arrival.get(right.key) ?? 0))
    const before = new Set(this.items.map((item) => item.key))
    for (const item of collected) if (!before.has(item.key)) this.note('item added', `${item.key} (${item.kind}) in ${item.panelId}`)
    for (const key of ignored) if (!this.ignoredKeys.has(key)) this.note('item ignored', key)
    for (const key of before) if (!seen.has(key) && !ignored.has(key)) this.note('item gone', key)
    this.ignoredKeys = ignored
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
    this.note('timer', `in ${Math.round(Math.max(0, delay))} ms`)
    this.timer = setTimeout(() => {
      this.timer = null
      this.timerAt = Number.POSITIVE_INFINITY
      this.refresh()
    }, Math.max(0, delay))
  }

  /** Mirrors `settle` and `whenIdle` without changing state, so the status bar shows what they will do. */
  private timing(): AttentionTiming {
    const lastInputAt = this.lastInputAt
    if (!this.ports.autoSwitchEnabled()) return { lastInputAt, switchAt: null, reason: 'off' }
    const returnAt = this.returnAt()
    if (this.items.length === 0 && returnAt === null) return { lastInputAt, switchAt: null, reason: 'nothing-waiting' }
    const activePanel = this.ports.lastActivePanel()
    if (activePanel !== null && (this.holding?.panelId === activePanel || this.items.some((item) => item.panelId === activePanel)))
      return { lastInputAt, switchAt: null, reason: 'holding' }
    const now = this.now()
    const quietEnd = this.quietEnd()
    if (this.ports.front() === null)
      return this.shownUnfocused || this.nextAutoCandidate(now) === undefined
        ? { lastInputAt, switchAt: null, reason: 'unfocused' }
        : { lastInputAt, switchAt: quietEnd, reason: 'quiet' }
    if (this.nextAutoCandidate(now) !== undefined) return { lastInputAt, switchAt: quietEnd, reason: 'quiet' }
    if (returnAt !== null) return { lastInputAt, switchAt: returnAt, reason: 'quiet' }
    const wait = this.nextCandidateDelay(now)
    return { lastInputAt, switchAt: wait === null ? null : Math.max(now + wait, quietEnd), reason: 'cooldown' }
  }

  debugStatus(): AttentionDebugStatus {
    const now = this.now()
    const known = (at: number): number | null => Number.isFinite(at) ? at : null
    const next = this.nextAutoCandidate(now)
    const front = this.ports.front()
    return {
      now,
      settings: { autoSwitch: this.ports.autoSwitchEnabled(), idleMilliseconds: this.ports.idleMilliseconds(),
        returnEnabled: this.ports.returnEnabled(), returnWindowMilliseconds: this.ports.returnWindowMilliseconds() },
      front: { focused: front !== null, panelId: front?.panelId ?? null },
      lastActivePanel: this.ports.lastActivePanel(),
      items: this.items.map((item) => ({ key: item.key, kind: item.kind, sessionId: item.sessionId, panelId: item.panelId,
        title: item.title, visitedAt: this.visited.get(item.key) ?? null, failedAt: this.failed.get(item.key) ?? null, next: item === next })),
      holding: this.holding === null ? null : { ...this.holding },
      origin: this.origin === null ? null : { ...this.origin },
      finishedIn: this.finishedIn,
      left: this.left === null ? null : { key: this.left.key, origin: { ...this.left.origin } },
      shownUnfocused: this.shownUnfocused,
      lastInputAt: this.lastInputAt,
      lastShownAt: known(this.lastShownAt),
      promptSentAt: known(this.promptSentAt),
      quietEnd: this.quietEnd(),
      timerAt: known(this.timerAt),
      timing: this.timing(),
      log: this.log.map((entry) => ({ ...entry })),
    }
  }

  private note(event: string, detail = ''): void {
    const at = this.now()
    const last = this.log.at(-1)
    if (last !== undefined && last.event === event && last.detail === detail) {
      last.at = at
      last.time = AttentionQueue.timeOf(at)
      last.count += 1
      return
    }
    this.log.push({ seq: ++this.logSeq, at, time: AttentionQueue.timeOf(at), event, detail, count: 1 })
    if (this.log.length > AttentionQueue.debugLogLimitConst) this.log.shift()
  }

  private static timeOf(at: number): string {
    const date = new Date(at)
    const two = (value: number): string => String(value).padStart(2, '0')
    return `${two(date.getHours())}:${two(date.getMinutes())}:${two(date.getSeconds())}.${String(date.getMilliseconds()).padStart(3, '0')}`
  }

  private views(): AttentionSnapshot['items'] {
    return this.items.map((item) => ({
      key: item.key,
      kind: item.kind,
      sessionId: item.sessionId,
      title: item.title,
      ...item.chip === undefined ? {} : { chip: item.chip },
    }))
  }

  /** Timing counts in whole seconds, so a run of keys sends at most one change per second. */
  private publish(): void {
    const timing = this.timing()
    const second = (at: number | null): number | null => at === null ? null : Math.floor(at / 1000)
    const text = JSON.stringify([this.views(), timing.reason, second(timing.lastInputAt), second(timing.switchAt)])
    if (text === this.published) return
    this.published = text
    this.revision += 1
    this.ports.onChanged()
  }

  private inTurn(operation: () => Promise<void>): Promise<void> {
    const next = this.turn.then(operation).catch((error: unknown) => {
      this.ports.report(`The attention queue failed: ${ErrorText.of(error)}`)
    }).then(() => { if (!this.stopped) this.publish() })
    this.turn = next
    return next
  }

  private now(): number {
    return this.ports.now?.() ?? Date.now()
  }
}
