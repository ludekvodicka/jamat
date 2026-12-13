import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { AttentionKind } from '../../../lib-orchestrator/clientApi/attention'
import { AttentionQueue } from './attentionQueue'
import type { AttentionItem, AttentionSource } from './attentionSource.types'

interface LiveSpec {
  key: string
  kind: AttentionKind
  panelId: string | null
  refuse?: boolean
  endsByPersonOnly?: true
  remote?: true
}

class QueueHarness {
  front: string | null = 'original'
  focused = true
  autoSwitch = true
  idle = 30_000
  returnEnabled = true
  returnWindow: number | null = 300_000
  clock = 0
  readonly shown: string[] = []
  /** Shows that ran through `inBackground`: the tab came forward without raising its window. */
  readonly shownInBackground: string[] = []
  private background = false
  readonly focusedPanels: string[] = []
  readonly reports: string[] = []
  changes = 0
  readonly live = new Map<string, LiveSpec>()
  readonly ignoredSessions = new Set<string>()
  readonly queue: AttentionQueue

  constructor(sources?: readonly AttentionSource[]) {
    const defaultSource: AttentionSource = {
      read: () => [...this.live.values()].map((spec): AttentionItem => ({
        key: spec.key,
        kind: spec.kind,
        sessionId: spec.key,
        panelId: spec.panelId,
        title: `Title ${spec.key}`,
        ...(spec.endsByPersonOnly ? { endsByPersonOnly: true as const } : {}),
        ...(spec.remote ? { remote: true as const } : {}),
        show: async () => {
          if (spec.refuse) return null
          this.shown.push(spec.key)
          if (this.background) this.shownInBackground.push(spec.key)
          const targetPanel = spec.panelId ?? `panel:${spec.key}`
          spec.panelId = targetPanel
          this.front = targetPanel
          return targetPanel
        },
      })),
    }
    this.queue = new AttentionQueue({
      sources: sources ?? [defaultSource],
      front: () => this.focused ? { panelId: this.front } : null,
      lastActivePanel: () => this.front,
      focus: async (panelId) => {
        this.focusedPanels.push(panelId)
        this.front = panelId
      },
      inBackground: async (operation) => {
        this.background = true
        try { return await operation() }
        finally { this.background = false }
      },
      autoSwitchEnabled: () => this.autoSwitch,
      idleMilliseconds: () => this.idle,
      returnEnabled: () => this.returnEnabled,
      returnWindowMilliseconds: () => this.returnWindow,
      ignoredLocalSessions: () => this.ignoredSessions,
      onChanged: () => { this.changes += 1 },
      report: (message) => this.reports.push(message),
      now: () => this.clock,
    })
  }

  addLive(key: string, options: { kind?: AttentionKind; panelId?: string | null; refuse?: boolean; endsByPersonOnly?: true; remote?: true } = {}): void {
    this.live.set(key, {
      key,
      kind: options.kind ?? 'commit-review',
      panelId: options.panelId === undefined ? key : options.panelId,
      refuse: options.refuse,
      endsByPersonOnly: options.endsByPersonOnly,
      remote: options.remote,
    })
    this.queue.refresh()
  }

  finish(key: string): void {
    this.live.delete(key)
    this.queue.refresh()
  }

  type(at: number): void {
    this.clock = at
    this.queue.personActive()
  }

  async settled(): Promise<void> {
    await vi.advanceTimersByTimeAsync(0)
  }

  async wait(milliseconds: number): Promise<void> {
    this.clock += milliseconds
    await vi.advanceTimersByTimeAsync(milliseconds)
  }
}

describe('app-orchestrator/app/attention/attentionQueue', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('holds while the person types, switches 30 s after typing stops, keeps the item in ! N until done, and returns after the quiet time', async () => {
    const h = new QueueHarness()
    h.type(1_000)
    h.addLive('review')
    await h.settled()
    expect(h.shown).toEqual([])
    expect(h.queue.snapshot().items).toEqual([{ key: 'review', kind: 'commit-review', sessionId: 'review', title: 'Title review' }])

    await h.wait(15_000)
    h.type(16_000)
    await h.wait(29_999)
    expect(h.shown).toEqual([])
    await h.wait(1)
    expect(h.shown).toEqual(['review'])
    // Stays in ! N while still unfinished.
    expect(h.queue.snapshot().items).toHaveLength(1)

    h.finish('review')
    await h.settled()
    expect(h.queue.snapshot().items).toEqual([])
    expect(h.focusedPanels).toEqual([])
    expect(h.queue.snapshot().timing).toEqual({ lastInputAt: 16_000, switchAt: 76_000, reason: 'quiet' })
    await h.wait(29_999)
    expect(h.focusedPanels).toEqual([])
    await h.wait(1)
    expect(h.focusedPanels).toEqual(['original'])
  })

  it('reports the last input and the switch deadline, sending timing changes at most once per second', async () => {
    const h = new QueueHarness()
    h.type(1_000)
    expect(h.queue.snapshot().timing).toEqual({ lastInputAt: 1_000, switchAt: null, reason: 'nothing-waiting' })
    h.addLive('review')
    await h.settled()
    expect(h.queue.snapshot().timing).toEqual({ lastInputAt: 1_000, switchAt: 31_000, reason: 'quiet' })

    const revision = h.queue.snapshot().revision
    h.type(1_400)
    expect(h.queue.snapshot().revision).toBe(revision)
    h.type(2_000)
    expect(h.queue.snapshot().revision).toBe(revision + 1)
    expect(h.queue.snapshot().timing).toEqual({ lastInputAt: 2_000, switchAt: 32_000, reason: 'quiet' })

    h.focused = false
    h.queue.refresh()
    await h.settled()
    expect(h.queue.snapshot().timing).toEqual({ lastInputAt: 2_000, switchAt: 32_000, reason: 'quiet' })
    h.focused = true
    h.autoSwitch = false
    h.queue.refresh()
    await h.settled()
    expect(h.queue.snapshot().timing).toEqual({ lastInputAt: 2_000, switchAt: null, reason: 'off' })

    h.autoSwitch = true
    await h.wait(30_000)
    expect(h.shown).toEqual(['review'])
    expect(h.queue.snapshot().timing.reason).toBe('holding')

    h.front = 'original'
    h.queue.refresh()
    await h.settled()
    expect(h.queue.snapshot().timing).toEqual({ lastInputAt: 32_000, switchAt: 32_000 + AttentionQueue.revisitCooldownMillisecondsConst, reason: 'cooldown' })
  })

  it('brings an item forward at once when already idle for 30 s', async () => {
    const h = new QueueHarness()
    h.clock = 30_000
    h.addLive('review')
    await h.settled()
    expect(h.shown).toEqual(['review'])
    expect(h.queue.snapshot().items).toHaveLength(1)
  })

  it('cycles round-robin through all pending items on click without removing them, including items in one panel', async () => {
    const h = new QueueHarness()
    h.type(1_000)
    h.addLive('one', { panelId: 'shared-panel' })
    h.addLive('two', { panelId: 'shared-panel', kind: 'merge-wait' })
    h.addLive('three', { panelId: 'panel-3', kind: 'agent-waiting' })
    await h.settled()
    expect(h.queue.snapshot().items.map((item) => item.key)).toEqual(['one', 'two', 'three'])

    await h.queue.next()
    await h.queue.next()
    await h.queue.next()
    await h.queue.next()
    expect(h.shown).toEqual(['one', 'two', 'three', 'one'])
    expect(h.queue.snapshot().items.map((item) => item.key)).toEqual(['one', 'two', 'three'])
  })

  it('brings the first item into its tab once while no workspace has the focus, and moves nothing else until the person is back', async () => {
    const h = new QueueHarness()
    h.focused = false
    h.addLive('one')
    h.addLive('two')
    await h.wait(29_999)
    expect(h.shown).toEqual([])
    expect(h.queue.snapshot().timing).toEqual({ lastInputAt: 0, switchAt: 30_000, reason: 'quiet' })
    await h.wait(1)
    expect(h.shownInBackground).toEqual(['one'])

    // The item resolves while the person is away: no next item, no return.
    h.finish('one')
    await h.wait(120_000)
    expect(h.shown).toEqual(['one'])
    expect(h.focusedPanels).toEqual([])
    expect(h.queue.snapshot().timing).toEqual({ lastInputAt: 0, switchAt: null, reason: 'unfocused' })

    h.focused = true
    h.type(h.clock)
    await h.wait(29_999)
    expect(h.shown).toEqual(['one'])
    await h.wait(1)
    expect(h.shown).toEqual(['one', 'two'])
    expect(h.shownInBackground).toEqual(['one'])
  })

  it('returns to the panel left before an item came forward without the focus, once the person answers it', async () => {
    const h = new QueueHarness()
    h.focused = false
    h.addLive('one')
    await h.wait(30_000)
    expect(h.shownInBackground).toEqual(['one'])

    h.focused = true
    h.type(h.clock + 60_000)
    h.finish('one')
    h.queue.turnStarted(['one'])
    await h.wait(4_999)
    expect(h.focusedPanels).toEqual([])
    await h.wait(1)
    expect(h.focusedPanels).toEqual(['original'])
  })

  it('returns 5 s after the person answers the last item with Enter, whether the Enter or the finish arrives first', async () => {
    for (const order of ['answer-first', 'finish-first'] as const) {
      const h = new QueueHarness()
      h.addLive('question', { kind: 'agent-waiting' })
      await h.wait(30_000)
      expect(h.shown).toEqual(['question'])

      h.type(h.clock + 20_000)
      if (order === 'answer-first') { h.queue.promptSent(); h.finish('question') }
      else if (order === 'finish-first') { h.finish('question'); await h.settled(); h.queue.promptSent() }
      else throw new Error(`Unknown order: ${order}`)
      await h.settled()
      await h.wait(4_999)
      expect(h.focusedPanels).toEqual([])
      await h.wait(1)
      expect(h.focusedPanels).toEqual(['original'])
    }
  })

  it('shows its state and records the inputs and decisions of a sequence in the debug status', async () => {
    const h = new QueueHarness()
    h.addLive('review', { endsByPersonOnly: true })
    await h.wait(30_000)
    h.type(h.clock)
    h.type(h.clock + 100)
    const held = h.queue.debugStatus()
    expect(held).toMatchObject({
      front: { focused: true, panelId: 'review' },
      holding: { key: 'review', panelId: 'review', endsByPersonOnly: true },
      origin: { panelId: 'original', at: 30_000 },
      finishedIn: null,
      left: null,
      items: [{ key: 'review', kind: 'commit-review', panelId: 'review', visitedAt: null, failedAt: null, next: true }],
    })

    h.finish('review')
    await h.settled()
    const status = h.queue.debugStatus()
    expect(status.log.map((entry) => [entry.event, entry.detail, entry.count])).toEqual([
      ['item added', 'review (commit-review) in review', 1],
      ['panel', 'original', 1],
      ['show', 'review: review', 1],
      ['input', '', 1],
      ['timer', 'in 30000 ms', 1],
      ['input', '', 1],
      ['item gone', 'review', 1],
      ['panel', 'review', 1],
      ['finished', 'review in its panel by the person: the sequence goes on', 1],
      ['return', 'original', 1],
    ])
    expect(status.log.map((entry) => entry.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
  })

  it('takes a commit, cancel or Finish decision as done at once: the next item and the return come at once', async () => {
    const h = new QueueHarness()
    h.addLive('one', { endsByPersonOnly: true })
    h.addLive('two', { endsByPersonOnly: true })
    await h.wait(30_000)
    expect(h.shown).toEqual(['one'])

    // The click on Commit is an ordinary input; the review closing is what moves on.
    h.type(h.clock + 20_000)
    h.finish('one')
    await h.settled()
    expect(h.shown).toEqual(['one', 'two'])

    h.type(h.clock + 10_000)
    h.finish('two')
    await h.settled()
    expect(h.focusedPanels).toEqual(['original'])
  })

  it('returns after a commit when the person stepped away from the review for a moment and came back', async () => {
    const h = new QueueHarness()
    h.addLive('review', { endsByPersonOnly: true })
    await h.wait(30_000)
    expect(h.shown).toEqual(['review'])

    h.front = 'elsewhere'
    h.type(h.clock + 5_000)
    h.queue.refresh()
    await h.settled()
    expect(h.queue.debugStatus().left).toEqual({ key: 'review', origin: { panelId: 'original', at: 30_000 } })

    h.front = 'review'
    h.type(h.clock + 2_000)
    h.queue.refresh()
    await h.settled()
    expect(h.queue.debugStatus().origin).toEqual({ panelId: 'original', at: 30_000 })

    h.finish('review')
    await h.settled()
    expect(h.focusedPanels).toEqual(['original'])
  })

  it('still waits the quiet time for the return after an item that can end by itself', async () => {
    const h = new QueueHarness()
    h.addLive('question', { kind: 'agent-waiting' })
    await h.wait(30_000)
    h.type(h.clock + 20_000)
    h.finish('question')
    await h.wait(29_999)
    expect(h.focusedPanels).toEqual([])
    await h.wait(1)
    expect(h.focusedPanels).toEqual(['original'])
  })

  it('waits the full quiet time for the return when the person keeps typing after the answer', async () => {
    const h = new QueueHarness()
    h.addLive('question', { kind: 'agent-waiting' })
    await h.wait(30_000)
    h.clock = 40_000
    h.queue.personActive()
    h.queue.promptSent()
    h.type(42_000)
    h.finish('question')
    await h.wait(29_999)
    expect(h.focusedPanels).toEqual([])
    await h.wait(1)
    expect(h.focusedPanels).toEqual(['original'])
  })

  it('brings the next item 5 s after an answer with Enter while another item waits', async () => {
    const h = new QueueHarness()
    h.addLive('one', { kind: 'agent-waiting' })
    h.addLive('two', { kind: 'agent-waiting' })
    await h.wait(30_000)
    expect(h.shown).toEqual(['one'])
    h.queue.promptSent()
    h.finish('one')
    await h.settled()
    await h.wait(4_999)
    expect(h.shown).toEqual(['one'])
    await h.wait(1)
    expect(h.shown).toEqual(['one', 'two'])
  })

  it('brings the first item forward 5 s after a turn starts in the panel in front, and a further key restores 30 s', async () => {
    const h = new QueueHarness()
    h.type(1_000)
    h.addLive('review')
    await h.settled()

    h.clock = 5_000
    h.queue.turnStarted(['elsewhere'])
    await h.wait(3_000)
    expect(h.shown).toEqual([])

    h.queue.turnStarted(['original'])
    await h.wait(4_999)
    expect(h.shown).toEqual([])
    await h.wait(1)
    expect(h.shown).toEqual(['review'])
    // The person answers: the item clears and the agent's turn starts in the panel in front.
    h.finish('review')
    h.queue.turnStarted(['review'])
    await h.wait(4_999)
    expect(h.focusedPanels).toEqual([])
    await h.wait(1)
    expect(h.focusedPanels).toEqual(['original'])

    h.addLive('next')
    h.type(h.clock)
    h.queue.turnStarted(['original'])
    h.type(h.clock + 1_000)
    await h.wait(29_999)
    expect(h.shown).toEqual(['review'])
    await h.wait(1)
    expect(h.shown).toEqual(['review', 'next'])
  })

  it('brings the next item 5 s after a plain Enter to an agent, also when the Enter key reaches the queue after the submit', async () => {
    for (const order of ['key-first', 'submit-first'] as const) {
      const h = new QueueHarness()
      h.addLive('review')
      await h.settled()
      h.clock = 10_000
      if (order === 'key-first') { h.queue.personActive(); h.queue.promptSent() }
      else if (order === 'submit-first') { h.queue.promptSent(); h.queue.personActive() }
      else throw new Error(`Unknown order: ${order}`)
      await h.wait(4_999)
      expect(h.shown).toEqual([])
      await h.wait(1)
      expect(h.shown).toEqual(['review'])
    }
  })

  it('restores the full quiet time for a key typed after the submitted prompt', async () => {
    const h = new QueueHarness()
    h.addLive('review')
    await h.settled()
    h.clock = 10_000
    h.queue.personActive()
    h.queue.promptSent()
    h.type(12_000)
    await h.wait(29_999)
    expect(h.shown).toEqual([])
    await h.wait(1)
    expect(h.shown).toEqual(['review'])
  })

  it('takes no turn start into account while no workspace has the focus', async () => {
    const h = new QueueHarness()
    h.type(1_000)
    h.addLive('review')
    await h.settled()
    h.focused = false
    h.queue.turnStarted(['original'])
    await h.wait(29_999)
    expect(h.shown).toEqual([])
    await h.wait(1)
    expect(h.shownInBackground).toEqual(['review'])
  })

  it('holds until the item in front finishes, then jumps straight to the next and returns after the last', async () => {
    const h = new QueueHarness()
    h.idle = 0
    h.addLive('one')
    await h.settled()
    h.type(5_000)
    h.addLive('two')
    await h.wait(60_000)
    expect(h.shown).toEqual(['one'])
    expect(h.queue.snapshot().items.map((item) => item.key)).toEqual(['one', 'two'])

    h.finish('one')
    await h.settled()
    expect(h.shown).toEqual(['one', 'two'])
    expect(h.queue.snapshot().items.map((item) => item.key)).toEqual(['two'])

    h.finish('two')
    await h.settled()
    expect(h.queue.snapshot().items).toEqual([])
    expect(h.focusedPanels).toEqual(['original'])
  })

  it('keeps an unfinished item in ! N when the person leaves its tab, skips it for 10 min even after turn starts, and switches back after 10 min', async () => {
    const h = new QueueHarness()
    h.clock = 30_000
    h.addLive('one')
    await h.settled()
    expect(h.shown).toEqual(['one'])

    // Person clicks another tab with the mouse (no keyDown).
    h.front = 'elsewhere'
    h.queue.refresh()
    await h.settled()
    // Must not snap straight back, and item stays in ! N.
    expect(h.shown).toEqual(['one'])
    expect(h.queue.snapshot().items.map((item) => item.key)).toEqual(['one'])

    await h.wait(60_000)
    h.queue.turnStarted(['elsewhere'])
    await h.wait(10_000)
    expect(h.shown).toEqual(['one'])

    await h.wait(AttentionQueue.revisitCooldownMillisecondsConst - 70_001)
    expect(h.shown).toEqual(['one'])
    await h.wait(1)
    expect(h.shown).toEqual(['one', 'one'])
  })

  it('waits for the idle window if the person is typing when the 10 min revisit cooldown expires', async () => {
    const h = new QueueHarness()
    h.clock = 30_000
    h.addLive('one')
    await h.settled()

    h.front = 'elsewhere'
    h.queue.refresh()
    await h.settled()

    await h.wait(AttentionQueue.revisitCooldownMillisecondsConst - 10_000)
    h.type(h.clock)
    await h.wait(10_000)
    expect(h.shown).toEqual(['one'])
    await h.wait(19_999)
    expect(h.shown).toEqual(['one'])
    await h.wait(1)
    expect(h.shown).toEqual(['one', 'one'])
  })

  it('records a manual visit to a pending tab and refreshes the 10 min cooldown on revisit', async () => {
    const h = new QueueHarness()
    h.type(1_000)
    h.addLive('one')
    await h.settled()

    h.front = 'one'
    h.queue.refresh()
    await h.settled()

    h.front = 'elsewhere'
    h.queue.refresh()
    await h.settled()

    await h.wait(300_000)
    expect(h.shown).toEqual([])

    // Second manual visit resets the 10 min window from the second departure.
    h.front = 'one'
    h.queue.refresh()
    await h.settled()
    h.front = 'elsewhere'
    h.queue.refresh()
    await h.settled()

    await h.wait(300_000)
    expect(h.shown).toEqual([])
    await h.wait(AttentionQueue.revisitCooldownMillisecondsConst - 300_001)
    expect(h.shown).toEqual([])
    await h.wait(1)
    expect(h.shown).toEqual(['one'])
  })

  it('still brings other unvisited items forward while a visited item cools down, returns to origin, and revisits after 10 min', async () => {
    const h = new QueueHarness()
    h.clock = 30_000
    h.addLive('one')
    await h.settled()

    h.front = 'elsewhere'
    h.queue.refresh()
    await h.settled()

    h.addLive('two')
    await h.wait(29_999)
    expect(h.shown).toEqual(['one'])
    await h.wait(1)
    expect(h.shown).toEqual(['one', 'two'])

    h.finish('two')
    await h.settled()
    expect(h.shown).toEqual(['one', 'two'])
    expect(h.focusedPanels).toEqual([])
    await h.wait(30_000)
    expect(h.focusedPanels).toEqual(['elsewhere'])

    await h.wait(AttentionQueue.revisitCooldownMillisecondsConst - 60_001)
    expect(h.shown).toEqual(['one', 'two'])
    await h.wait(1)
    expect(h.shown).toEqual(['one', 'two', 'one'])
  })

  it('marks an item skipped via ! N as visited while still letting ! N cycle back to it immediately', async () => {
    const h = new QueueHarness()
    h.clock = 30_000
    h.addLive('one')
    h.addLive('two')
    await h.settled()
    expect(h.shown).toEqual(['one'])

    await h.queue.next()
    expect(h.shown).toEqual(['one', 'two'])

    h.finish('two')
    await h.settled()
    expect(h.shown).toEqual(['one', 'two'])
    await h.wait(60_000)
    expect(h.shown).toEqual(['one', 'two'])

    // Manual click on ! N still visits 'one' immediately despite its cooldown.
    await h.queue.next()
    expect(h.shown).toEqual(['one', 'two', 'one'])
  })

  it('snoozes all items on the left panel, keeps the visit of an item that disappears and comes back, and holds with 0 s idle', async () => {
    const h = new QueueHarness()
    h.idle = 0
    h.addLive('one', { panelId: 'shared' })
    h.addLive('two', { panelId: 'shared', kind: 'agent-waiting' })
    await h.settled()
    expect(h.shown).toEqual(['one'])

    h.front = 'elsewhere'
    h.queue.refresh()
    await h.settled()
    await h.wait(60_000)
    expect(h.shown).toEqual(['one'])

    // A wait that flickers away and back (an agent redrawing its prompt) stays snoozed.
    h.finish('one')
    await h.settled()
    h.addLive('one', { panelId: 'shared' })
    await h.settled()
    expect(h.shown).toEqual(['one'])

    // After the 10 min cooldown, the oldest due item ('two') comes forward and holds.
    await h.wait(AttentionQueue.revisitCooldownMillisecondsConst - 60_001)
    expect(h.shown).toEqual(['one'])
    await h.wait(1)
    expect(h.shown).toEqual(['one', 'two'])
    await h.wait(60_000)
    expect(h.shown).toEqual(['one', 'two'])
  })

  it('keeps the person in place while a held wait flickers away during scrolling, and holds it again when it comes back', async () => {
    const h = new QueueHarness()
    h.clock = 30_000
    h.addLive('ticket', { kind: 'agent-waiting' })
    await h.settled()
    expect(h.shown).toEqual(['ticket'])

    // Scrolling the agent's own view hides its prompt: the wait disappears while the person scrolls.
    h.type(31_000)
    h.finish('ticket')
    await h.settled()
    await h.wait(5_000)
    h.type(h.clock)
    await h.wait(5_000)
    expect(h.focusedPanels).toEqual([])

    // The prompt is drawn again: it is shown in the panel the person is in and held there.
    h.addLive('ticket', { kind: 'agent-waiting', panelId: 'ticket' })
    await h.settled()
    await h.wait(60_000)
    expect(h.focusedPanels).toEqual([])
    expect(h.shown).toEqual(['ticket', 'ticket'])
    expect(h.front).toBe('ticket')
    expect(h.queue.snapshot().timing.reason).toBe('holding')

    // Answering it now finishes the sequence: back to the origin 30 s after the last key.
    h.type(h.clock)
    h.finish('ticket')
    await h.wait(29_999)
    expect(h.focusedPanels).toEqual([])
    await h.wait(1)
    expect(h.focusedPanels).toEqual(['original'])
  })

  it('protects a manually visited pending item from focus steals and advances on completion without returning', async () => {
    const h = new QueueHarness()
    h.front = 'one'
    h.clock = 30_000
    h.addLive('one')
    h.addLive('two')
    await h.settled()
    // Already inside 'one', so 'two' must not steal focus.
    expect(h.shown).toEqual([])

    h.finish('one')
    await h.settled()
    expect(h.shown).toEqual(['two'])
    h.finish('two')
    await h.settled()
    expect(h.focusedPanels).toEqual([])
  })

  it('shows items in ! N and allows manual cycling even when auto-switch is disabled', async () => {
    const h = new QueueHarness()
    h.autoSwitch = false
    h.idle = 0
    h.addLive('one')
    await h.wait(60_000)
    expect(h.shown).toEqual([])
    expect(h.queue.snapshot().items.map((item) => item.key)).toEqual(['one'])

    await h.queue.next()
    expect(h.shown).toEqual(['one'])
    h.finish('one')
    await h.settled()
    expect(h.focusedPanels).toEqual([])
  })

  it('does not return after the return window or with return disabled, and still advances', async () => {
    for (const mode of ['expired', 'disabled'] as const) {
      const h = new QueueHarness()
      h.idle = 0
      h.returnEnabled = mode !== 'disabled'
      h.addLive('one')
      h.addLive('two')
      await h.settled()
      h.clock = 1_000
      h.finish('one')
      await h.settled()
      h.clock = 301_001
      h.finish('two')
      await h.settled()
      expect(h.shown).toEqual(['one', 'two'])
      expect(h.focusedPanels).toEqual([])
    }
  })

  it('measures the return window from the last item of the sequence, so several items in a row still return', async () => {
    const h = new QueueHarness()
    h.idle = 0
    h.addLive('one')
    h.addLive('two')
    await h.settled()
    h.clock = 240_000
    h.finish('one')
    await h.settled()
    h.clock = 480_000
    h.finish('two')
    await h.settled()
    expect(h.shown).toEqual(['one', 'two'])
    expect(h.focusedPanels).toEqual(['original'])
  })

  it('skips an item whose activation fails during next() and opens the next healthy item in the same click', async () => {
    const h = new QueueHarness()
    h.type(1_000)
    h.addLive('broken', { refuse: true })
    h.addLive('healthy-1')
    h.addLive('healthy-2')
    await h.settled()

    await h.queue.next()
    expect(h.shown).toEqual(['healthy-1'])

    await h.queue.next()
    expect(h.shown).toEqual(['healthy-1', 'healthy-2'])

    await h.queue.next()
    expect(h.shown).toEqual(['healthy-1', 'healthy-2', 'healthy-1'])
  })

  it('cools down an item whose activation failed so the next healthy item can come forward after the quiet time', async () => {
    const h = new QueueHarness()
    h.idle = 0
    h.addLive('one')
    await h.settled()
    h.addLive('refused', { refuse: true })
    h.addLive('three')
    h.idle = 30_000
    h.finish('one')
    await h.settled()
    expect(h.shown).toEqual(['one'])
    expect(h.focusedPanels).toEqual([])

    // The refused item is tried first after the quiet time, then the healthy one after another.
    await h.wait(30_000)
    expect(h.shown).toEqual(['one'])
    await h.wait(29_999)
    expect(h.shown).toEqual(['one'])
    await h.wait(1)
    expect(h.shown).toEqual(['one', 'three'])
    expect(h.focusedPanels).toEqual([])
  })

  it('reports a source that throws and keeps reading healthy sources', async () => {
    const broken: AttentionSource = { read: () => { throw new Error('gone') } }
    const healthy: AttentionSource = {
      read: () => [{ key: 'fine', kind: 'setup-approval', sessionId: 's1', panelId: 'fine', title: 'Fine', show: async () => 'fine' }],
    }
    const h = new QueueHarness([broken, healthy])
    h.idle = 0
    h.queue.refresh()
    await h.settled()
    expect(h.queue.snapshot().items.map((item) => item.key)).toEqual(['fine'])
    expect(h.reports).toEqual(['An attention source could not be read: gone'])
  })

  it('forgets everything and takes nothing more once stopped', async () => {
    const h = new QueueHarness()
    h.addLive('one')
    await h.settled()
    h.queue.stop()
    h.addLive('two')
    await h.wait(60_000)
    expect(h.shown).toEqual([])
    expect(h.queue.snapshot().items).toEqual([])
  })

  it('ignores a remotely attached session in ! N and auto-switch, then picks it up once disconnected with ! still pending', async () => {
    const h = new QueueHarness()
    h.type(1_000)
    h.ignoredSessions.add('remote-s1')
    h.addLive('remote-s1', { kind: 'agent-waiting' })
    await h.settled()

    expect(h.queue.snapshot().items).toEqual([])
    expect(h.queue.snapshot().timing.reason).toBe('nothing-waiting')
    await h.queue.next()
    expect(h.shown).toEqual([])

    // Even well past the idle window, nothing jumps while the remote peer stays attached.
    await h.wait(60_000)
    expect(h.shown).toEqual([])

    // Remote peer disconnects while ! is still pending: enters ! N and jumps right away because idle > 30 s.
    h.ignoredSessions.delete('remote-s1')
    h.queue.refresh()
    await h.settled()
    expect(h.queue.snapshot().items.map((item) => item.key)).toEqual(['remote-s1'])
    expect(h.shown).toEqual(['remote-s1'])
  })

  it('waits for the quiet window after a remote peer disconnects if the local person is actively typing', async () => {
    const h = new QueueHarness()
    h.type(1_000)
    h.ignoredSessions.add('remote-s1')
    h.addLive('remote-s1', { kind: 'agent-waiting' })
    await h.settled()

    h.clock = 5_000
    h.ignoredSessions.delete('remote-s1')
    h.queue.refresh()
    await h.settled()
    expect(h.queue.snapshot().items.map((item) => item.key)).toEqual(['remote-s1'])
    expect(h.shown).toEqual([])

    await h.wait(25_999)
    expect(h.shown).toEqual([])
    await h.wait(1)
    expect(h.shown).toEqual(['remote-s1'])
  })

  it('stays quiet when a pending item is resolved before the remote peer disconnects', async () => {
    const h = new QueueHarness()
    h.idle = 0
    h.ignoredSessions.add('remote-s1')
    h.addLive('remote-s1', { kind: 'agent-waiting' })
    await h.settled()

    h.finish('remote-s1')
    await h.settled()
    h.ignoredSessions.delete('remote-s1')
    h.queue.refresh()
    await h.settled()

    expect(h.queue.snapshot().items).toEqual([])
    expect(h.shown).toEqual([])
  })

  it('drops a held endsByPersonOnly item without jumping back to origin when a remote peer attaches to its session', async () => {
    const h = new QueueHarness()
    h.idle = 0
    h.addLive('one', { kind: 'commit-review', endsByPersonOnly: true })
    await h.settled()
    expect(h.shown).toEqual(['one'])
    expect(h.front).toBe('one')

    h.ignoredSessions.add('one')
    h.queue.refresh()
    await h.settled()

    expect(h.queue.snapshot().items).toEqual([])
    expect(h.focusedPanels).toEqual([])
    expect(h.front).toBe('one')
    expect(h.queue.debugStatus().log.some((entry) => entry.event === 'ignored')).toBe(true)
  })

  it('clears the revisit cooldown when a remote peer takes over a session so disconnecting with ! remaining makes it eligible after normal quiet time', async () => {
    const h = new QueueHarness()
    h.type(1_000)
    h.addLive('one', { kind: 'agent-waiting' })
    await h.wait(30_000)
    expect(h.shown).toEqual(['one'])

    // Person leaves unfinished -> 10 min revisit cooldown starts.
    h.front = 'original'
    h.queue.refresh()
    await h.settled()
    expect(h.queue.snapshot().timing.reason).toBe('cooldown')

    // Remote peer attaches, works for 10 s, then disconnects while ! is still pending.
    h.clock += 5_000
    h.ignoredSessions.add('one')
    h.queue.refresh()
    await h.settled()
    expect(h.queue.snapshot().items).toEqual([])

    h.clock += 10_000
    h.type(h.clock)
    h.ignoredSessions.delete('one')
    h.queue.refresh()
    await h.settled()
    expect(h.queue.snapshot().timing.reason).toBe('quiet')

    await h.wait(30_000)
    expect(h.shown).toEqual(['one', 'one'])
  })

  it('never ignores an outbound projected remote item even if its sessionId matches a local ignored session', async () => {
    const h = new QueueHarness()
    h.idle = 0
    h.ignoredSessions.add('shared-id')
    h.addLive('shared-id', { kind: 'commit-review', endsByPersonOnly: true, remote: true })
    await h.settled()
    expect(h.queue.snapshot().items.map((item) => item.key)).toEqual(['shared-id'])
    expect(h.shown).toEqual(['shared-id'])
  })
})
