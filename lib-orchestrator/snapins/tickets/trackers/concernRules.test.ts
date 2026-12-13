import { describe, expect, it } from 'vitest'

import { ConcernRules } from './concernRules'
import type { ConcernRule, TrackerTicket } from './ticketTracker.types'

const ticket = (extra: Partial<TrackerTicket>): TrackerTicket => ({
  ref: { tracker: 'fake-1', project: 'p', ticket: '1' }, displayRef: 'p#1', url: 'https://tracker.test/p/1', number: 1, title: 'One',
  state: 'open', priority: null, type: null, labels: [], waiting: null, stage: null, blockedBy: [], assignee: null, authorId: null,
  createdAt: 0, updatedAt: 0, ...extra })
const me = { id: '7' }

describe('ConcernRules', () => {
  it('matches every ticket under all', () => {
    expect(ConcernRules.matches(ticket({}), { kind: 'all' }, null)).toBe(true)
  })

  it('keeps only tickets assigned to me under assignedToMe', () => {
    const rule: ConcernRule = { kind: 'any', assignedToMe: true }
    expect(ConcernRules.matches(ticket({ assignee: { id: '7', label: 'Me' } }), rule, me)).toBe(true)
    expect(ConcernRules.matches(ticket({ assignee: { id: '8', label: 'Other' } }), rule, me)).toBe(false)
    expect(ConcernRules.matches(ticket({ assignee: null }), rule, me)).toBe(false)
    expect(ConcernRules.matches(ticket({ assignee: { id: '7', label: 'Me' } }), rule, null)).toBe(false)
  })

  it('matches createdByMe on the author and a label on the raw label, any term being enough', () => {
    const rule: ConcernRule = { kind: 'any', createdByMe: true, labels: ['team/x'] }
    expect(ConcernRules.matches(ticket({ authorId: '7' }), rule, me)).toBe(true)
    expect(ConcernRules.matches(ticket({ labels: ['team/x'] }), rule, me)).toBe(true)
    expect(ConcernRules.matches(ticket({ labels: ['team/y'], authorId: '8' }), rule, me)).toBe(false)
  })

  it('never matches mentionsMe or an any rule without terms', () => {
    expect(ConcernRules.matches(ticket({}), { kind: 'any', mentionsMe: true }, me)).toBe(false)
    expect(ConcernRules.matches(ticket({}), { kind: 'any' }, me)).toBe(false)
  })

  it('names the options a rule uses', () => {
    expect(ConcernRules.options({ kind: 'all' })).toEqual(['all'])
    expect(ConcernRules.options({ kind: 'any', assignedToMe: true, mentionsMe: true, labels: ['a'] }))
      .toEqual(['assignedToMe', 'mentionsMe', 'hasLabel'])
    expect(ConcernRules.options({ kind: 'any', labels: [] })).toEqual([])
  })
})
