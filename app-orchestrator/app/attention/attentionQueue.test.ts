import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { AttentionKind } from '../../../lib-orchestrator/clientApi/attention'
import { AttentionQueue } from './attentionQueue'
import type { AttentionItem, AttentionSource } from './attentionSource.types'

interface LiveSpec {
  key: string
  kind: AttentionKind
  panelId: string | null
  refuse?: boolean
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
  readonly focusedPanels: string[] = []
  readonly reports: string[] = []
  changes = 0
  readonly live = new Map<string, LiveSpec>()
  readonly queue: AttentionQueue

  constructor(sources?: readonly AttentionSource[]) {
    const defaultSource: AttentionSource = {
      read: () => [...this.live.values()].map((spec): AttentionItem => ({
        key: spec.key,
        kind: spec.kind,
        sessionId: spec.key,
        panelId: spec.panelId,
        title: `Title ${spec.key}`,
        show: async () => {
          if (spec.refuse) return null
          this.shown.push(spec.key)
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
      autoSwitchEnabled: () => this.autoSwitch,
      idleMilliseconds: () => this.idle,
      returnEnabled: () => this.returnEnabled,
      returnWindowMilliseconds: () => this.returnWindow,
      onChanged: () => { this.changes += 1 },
      report: (message) => this.reports.push(message),
      now: () => this.clock,
    })
  }

  addLive(key: string, options: { kind?: AttentionKind; panelId?: string | null; refuse?: boolean } = {}): void {
    this.live.set(key, {
      key,
      kind: options.kind ?? 'commit-review',
      panelId: options.panelId === undefined ? key : options.panelId,
      refuse: options.refuse,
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

  it('holds while the person types, switches 30 s after typing stops, and keeps the item in ! N until done', async () => {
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
    expect(h.focusedPanels).toEqual(['original'])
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

  it('waits while no workspace has the focus, and measures 30 s from the focus coming back', async () => {
    const h = new QueueHarness()
    h.focused = false
    h.addLive('review')
    await h.wait(60_000)
    expect(h.shown).toEqual([])
    h.focused = true
    h.type(h.clock)
    await h.wait(29_999)
    expect(h.shown).toEqual([])
    await h.wait(1)
    expect(h.shown).toEqual(['review'])
  })

  it('brings the first item forward 3 s after a turn starts in the panel in front, and a further key restores 30 s', async () => {
    const h = new QueueHarness()
    h.type(1_000)
    h.addLive('review')
    await h.settled()

    h.clock = 5_000
    h.queue.turnStarted(['elsewhere'])
    await h.wait(3_000)
    expect(h.shown).toEqual([])

    h.queue.turnStarted(['original'])
    await h.wait(2_999)
    expect(h.shown).toEqual([])
    await h.wait(1)
    expect(h.shown).toEqual(['review'])
    h.finish('review')
    await h.settled()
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

  it('takes no turn start into account while no workspace has the focus', async () => {
    const h = new QueueHarness()
    h.type(1_000)
    h.addLive('review')
    await h.settled()
    h.focused = false
    h.queue.turnStarted(['original'])
    await h.wait(60_000)
    expect(h.shown).toEqual([])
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
    expect(h.focusedPanels).toEqual(['elsewhere'])

    await h.wait(AttentionQueue.revisitCooldownMillisecondsConst - 30_001)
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

  it('snoozes all items on the left panel, treats a cleared and reappearing item as fresh, and holds with 0 s idle', async () => {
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

    // Clearing 'one' and later raising it again makes it fresh immediately.
    h.finish('one')
    await h.settled()
    h.addLive('one', { panelId: 'shared' })
    await h.settled()
    expect(h.shown).toEqual(['one', 'one'])

    // Leaving again refreshes both items on the panel; after a full 10 min cooldown, the oldest
    // due item ('two') comes forward.
    h.front = 'elsewhere'
    h.queue.refresh()
    await h.settled()
    await h.wait(AttentionQueue.revisitCooldownMillisecondsConst - 1)
    expect(h.shown).toEqual(['one', 'one'])
    await h.wait(1)
    expect(h.shown).toEqual(['one', 'one', 'two'])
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
      h.clock = 300_001
      h.finish('one')
      await h.settled()
      h.finish('two')
      await h.settled()
      expect(h.shown).toEqual(['one', 'two'])
      expect(h.focusedPanels).toEqual([])
    }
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

    await h.wait(29_999)
    expect(h.shown).toEqual(['one'])
    await h.wait(1)
    expect(h.shown).toEqual(['one', 'three'])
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
})
