import { describe, expect, it } from 'vitest'

import { TicketStats } from './ticketStats'
import type { TrackerCapabilities, TrackerTicket } from './trackers/ticketTracker.types'

const day = 86_400_000
const now = 100 * day
const full: TrackerCapabilities = {
  priority: { values: ['critical', 'high', 'normal', 'low'], high: ['critical', 'high'] },
  types: [{ value: 'bug', label: 'Bug', summary: true }, { value: 'improvement', label: 'Improve', summary: true }],
  waiting: true, dependencies: 'read', write: { stage: false, comment: false, assign: false, close: false },
}
const bare: TrackerCapabilities = { priority: null, types: null, waiting: false, dependencies: 'none',
  write: { stage: false, comment: false, assign: false, close: false } }
const ticket = (number: number, extra: Partial<TrackerTicket> = {}): TrackerTicket => ({
  ref: { tracker: 'fake-1', project: 'p', ticket: String(number) }, displayRef: `p#${number}`, url: `https://tracker.test/p/${number}`,
  number, title: `T${number}`, state: 'open', priority: null, type: null, labels: [], waiting: null, stage: null, blockedBy: [],
  assignee: null, authorId: null, createdAt: now - day, updatedAt: now, ...extra })
const local = { triaged: 1, running: 2 }

describe('TicketStats', () => {
  it('counts high priorities, types, waiting, blocked and the oldest age', () => {
    const tickets = [
      ticket(1, { priority: 'high', type: 'bug', createdAt: now - 10 * day - 5 }),
      ticket(2, { priority: 'normal', type: 'improvement', waiting: 'user' }),
      ticket(3, { priority: 'critical', type: 'bug', blockedBy: [{ tracker: 'fake-1', project: 'p', ticket: '1' }] }),
    ]
    expect(TicketStats.project({ tickets }, full, local, now)).toEqual({ open: 3, high: 2, types: { bug: 2, improvement: 1 },
      waiting: 1, blocked: 1, oldestDays: 10, triaged: 1, running: 2 })
  })

  it('answers null for each capability the tracker lacks, and no oldest age for an empty project', () => {
    expect(TicketStats.project({ tickets: [ticket(1, { priority: 'high' })] }, bare, local, now))
      .toMatchObject({ open: 1, high: null, types: null, waiting: null, blocked: null, oldestDays: 1 })
    expect(TicketStats.project({ tickets: [] }, full, local, now)).toMatchObject({ open: 0, high: 0, oldestDays: null })
  })

  it('sums only the sources that answer a field and answers null when none does', () => {
    const rich = TicketStats.project({ tickets: [ticket(1, { priority: 'high', type: 'bug', createdAt: now - 5 * day })] }, full, local, now)
    const plain = TicketStats.project({ tickets: [ticket(2), ticket(3, { createdAt: now - 9 * day })] }, bare, local, now)
    expect(TicketStats.summary([rich, plain])).toEqual({ open: 3, high: 1, types: { bug: 1, improvement: 0 }, waiting: 0, blocked: 0,
      oldestDays: 9, triaged: 2, running: 4 })
    expect(TicketStats.summary([plain])).toMatchObject({ high: null, types: null, waiting: null, blocked: null })
  })
})
