import { describe, expect, it } from 'vitest'

import type { SnapinItemView } from '../snapinsApi.types'
import type { TicketGroup } from './ticketGroups'
import { TicketStates } from './ticketStates'
import type { TrackerTicket } from './trackers/ticketTracker.types'

const ticket = (number: number, extra: Partial<TrackerTicket> = {}): TrackerTicket => ({
  ref: { tracker: 'fake-1', project: 'o/jamat', ticket: String(number) }, displayRef: `o/jamat#${number}`, url: `https://tracker.test/${number}`,
  number, title: `Ticket ${number}`, state: 'open', priority: null, type: null, labels: [], waiting: null, stage: null, blockedBy: [],
  assignee: null, authorId: null, createdAt: 0, updatedAt: 0, ...extra })
const group = (extra: Partial<TicketGroup> = {}): TicketGroup => ({ key: 'tickets:0123456789abcdef', binding: 'project:aaaaaaaaaaaa',
  target: { categoryId: 'apps', projectPath: '/catalog/Jamat' }, title: 'Ticket 42', level: 'implement', workStage: 'implement', depth: 'standard', mode: 'wc', position: 1, after: [],
  origin: 'manual', stage: 'work', confirmed: [], writeBack: {}, assigned: [], closed: 0,
  members: [{ ref: ticket(42).ref, displayRef: 'o/jamat#42', url: '', number: 42, title: 'Ticket 42' }], ...extra })
const item = (phase: SnapinItemView['phase'], extra: Partial<SnapinItemView> = {}): SnapinItemView => ({ key: 'tickets:0123456789abcdef',
  title: 'Ticket 42', state: String(phase), tone: 'neutral', selectable: true, actions: [], phase, ...extra })
const none = { proposed: false, notReady: false }

describe('TicketStates.ticket', () => {
  it('reads waiting, an open blocker and ready from the tracker fields', () => {
    expect(TicketStates.ticket(ticket(30, { waiting: 'user' }), none)).toBe('waiting')
    expect(TicketStates.ticket(ticket(41, { blockedBy: [ticket(51).ref] }), none)).toBe('blocked')
    expect(TicketStates.ticket(ticket(42, { stage: 'plan' }), none)).toBe('ready')
  })

  it('lets a group in Work decide: queued until its attempt runs, in session while it runs or waits for review', () => {
    expect(TicketStates.ticket(ticket(42, { waiting: 'user' }), { ...none, group: group(), item: item('queued') })).toBe('queued')
    expect(TicketStates.ticket(ticket(42), { ...none, group: group(), item: item('working') })).toBe('in-session')
    expect(TicketStates.ticket(ticket(42), { ...none, group: group(), item: item('review') })).toBe('in-session')
    expect(TicketStates.ticket(ticket(42), { ...none, group: group({ stage: 'accepted' }) })).toBe('accepted')
  })

  it('maps each state to one filter chip', () => {
    expect(['ready', 'blocked', 'waiting', 'queued', 'in-session', 'proposed', 'accepted', 'not-ready'].map((state) =>
      TicketStates.filterOf(state as never))).toEqual(['ready', 'blocked', 'waiting', 'session', 'session', 'triaged', 'triaged', 'triaged'])
  })
})

describe('TicketStates.group', () => {
  it('follows the item phase', () => {
    const state = (view: SnapinItemView | undefined, extra: Partial<TicketGroup> = {}) => TicketStates.group(group(extra), view, [group(extra)], view ? [view] : [])
    expect(state(undefined)).toBe('ready-to-start')
    expect(state(item('ready'))).toBe('ready-to-start')
    expect(state(item('queued'))).toBe('queued')
    expect(state(item('held'))).toBe('held')
    expect(state(item('pending'))).toBe('running')
    expect(state(item('working'))).toBe('running')
    expect(state(item('waiting'))).toBe('waiting-for-you')
    expect(state(item('blocked'))).toBe('blocked')
    expect(state(item('review'))).toBe('review')
    expect(state(item('completed'))).toBe('done')
    expect(state(item('ended', { attemptId: 'a1', endedReason: 'ended-without-result' }))).toBe('ended')
    expect(state(item('ended', { attemptId: 'a1', endedReason: 'create-refused:invalid' }))).toBe('launch-failed')
    expect(state(item('ended', { attemptId: 'a1', endedReason: 'never-created' }))).toBe('launch-failed')
    expect(state(item('ended', { attemptId: 'a1', endedReason: 'ended-without-result' }), { releasedAttempt: 'a1' })).toBe('ready-to-start')
    expect(state(item('ended', { attemptId: 'a2', endedReason: 'ended-without-result' }), { releasedAttempt: 'a1' })).toBe('ended')
    expect(state(item('review'), { completedAt: 5 })).toBe('done')
  })

  it('waits for an earlier group of the same binding until that group completed', () => {
    const first = group({ key: 'tickets:aaaaaaaaaaaaaaaa' })
    const second = group({ key: 'tickets:bbbbbbbbbbbbbbbb', after: [first.key], position: 2 })
    const firstItem = item('working', { key: first.key })
    expect(TicketStates.group(second, undefined, [first, second], [firstItem])).toBe('waits-for-group')
    expect(TicketStates.group(second, undefined, [first, second], [{ ...firstItem, phase: 'completed' }])).toBe('ready-to-start')
  })
})
