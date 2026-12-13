import { describe, expect, it } from 'vitest'

import { SessionTreeHierarchy } from '../../sessionManager/sessionTreeHierarchy'
import { TicketGroups, ticketGroupSchema, type NewGroup } from './ticketGroups'
import { WorkSpecBlock } from './workSpec'
import type { TrackerTicket } from './trackers/ticketTracker.types'

const ticket = (number: number): TrackerTicket => ({ ref: { tracker: 'fake-1', project: 'o/jamat', ticket: String(number) },
  displayRef: `o/jamat#${number}`, url: `https://tracker.test/${number}`, number, title: `Ticket ${number}`, state: 'open', priority: null,
  type: null, labels: [], waiting: null, stage: null, blockedBy: [], assignee: null, authorId: null, createdAt: 0, updatedAt: 0 })
const input = (tickets: TrackerTicket[]): NewGroup => ({ tracker: 'fake-1', binding: 'project:aaaaaaaaaaaa',
  target: { categoryId: 'apps', projectPath: '/catalog/Jamat' }, tickets, level: 'implement', mode: 'wt', origin: 'manual', confirmed: [] })

describe('TicketGroups', () => {
  it('keys a set of tickets independent of their order, and another set differently', () => {
    const key = TicketGroups.keyOf('fake-1', [ticket(42).ref, ticket(48).ref])
    expect(key).toMatch(/^tickets:[0-9a-f]{16}$/)
    expect(TicketGroups.keyOf('fake-1', [ticket(48).ref, ticket(42).ref])).toBe(key)
    expect(TicketGroups.keyOf('fake-1', [ticket(42).ref])).not.toBe(key)
    expect(TicketGroups.keyOf('other-1', [ticket(42).ref, ticket(48).ref])).not.toBe(key)
  })

  it('keys a new group to the plan its first ticket names, and to none without a body or a plan', () => {
    const body = ['Do it', WorkSpecBlock.openConst, 'plan: .aidocs/plans/p.md#T2', WorkSpecBlock.closeConst].join('\n')
    const created = TicketGroups.create([], input([ticket(48), { ...ticket(42), body }]))
    expect('planKey' in created ? created.planKey : null).toBe(SessionTreeHierarchy.planKeyOf(ticket(42).ref, '.aidocs/plans/p.md'))
    expect(ticketGroupSchema.parse(JSON.parse(JSON.stringify(created)))).toMatchObject({ planKey: expect.any(String) })
    expect(TicketGroups.create([], input([ticket(42)]))).not.toHaveProperty('planKey')
    expect(TicketGroups.create([], input([{ ...ticket(42), body: 'No block' }]))).not.toHaveProperty('planKey')
  })

  it('creates one group in Work named after its first ticket and refuses a ticket of another active group', () => {
    const created = TicketGroups.create([], input([ticket(48), ticket(42)]))
    if ('refused' in created) throw new Error(created.refused)
    expect(ticketGroupSchema.parse(created)).toEqual(created)
    expect(created).toMatchObject({ key: TicketGroups.keyOf('fake-1', [ticket(42).ref, ticket(48).ref]), title: 'Ticket 42', stage: 'work',
      position: 1, closed: 0, members: [{ number: 42 }, { number: 48 }] })
    expect(TicketGroups.create([created], input([ticket(48), ticket(50)]))).toEqual({ refused: 'o/jamat#48 already belongs to a ticket group' })
    const next = TicketGroups.create([created], input([ticket(50)]))
    expect(next).toMatchObject({ position: 2 })
    const done = { ...created, completedAt: 1 }
    expect(TicketGroups.create([done], input([ticket(48), ticket(50)]))).toMatchObject({ stage: 'work' })
    expect(TicketGroups.create([done], input([ticket(42), ticket(48)]))).toEqual({ refused: 'This set of tickets was already completed as one group' })
  })

  it('loads a stored group without a stage from its level: plan-coop-deep is plan-coop at depth deep', () => {
    const created = TicketGroups.create([], input([ticket(42)]))
    if ('refused' in created) throw new Error(created.refused)
    const { workStage: _stage, depth: _depth, ...stored } = created
    expect(ticketGroupSchema.parse({ ...stored, level: 'plan-coop-deep' })).toMatchObject({ level: 'plan-coop-deep', workStage: 'plan-coop', depth: 'deep' })
    expect(ticketGroupSchema.parse({ ...stored, level: 'plan' })).toMatchObject({ workStage: 'plan', depth: 'standard' })
    expect(ticketGroupSchema.parse({ ...stored, level: 'plan', workStage: 'implement', depth: 'deep' })).toMatchObject({ workStage: 'implement', depth: 'deep' })
    expect(created).toMatchObject({ workStage: 'implement', depth: 'standard' })
    expect(TicketGroups.create([], { ...input([ticket(42)]), level: 'plan-coop', workStage: 'plan', depth: 'deep' })).toMatchObject({ workStage: 'plan', depth: 'deep' })
    expect(TicketGroups.levelOf('plan-coop', 'deep')).toBe('plan-coop-deep')
    expect(TicketGroups.levelOf('plan', 'deep')).toBe('plan')
  })

  it('refuses a group of more tickets than a session facet holds', () => {
    const many = Array.from({ length: 41 }, (_, index) => ticket(index + 1))
    expect(TicketGroups.create([], input(many))).toEqual({ refused: 'A ticket group holds at most 40 tickets' })
    expect(TicketGroups.create([], input(many.slice(0, 40)))).toMatchObject({ members: expect.any(Array) })
  })

  it('prunes a group 14 days after it completed', () => {
    const created = TicketGroups.create([], input([ticket(42)]))
    if ('refused' in created) throw new Error(created.refused)
    const day = 86_400_000
    expect(TicketGroups.pruned([{ ...created, completedAt: 0 }], 14 * day)).toHaveLength(1)
    expect(TicketGroups.pruned([{ ...created, completedAt: 0 }], 14 * day + 1)).toHaveLength(0)
    expect(TicketGroups.pruned([created], 100 * day)).toHaveLength(1)
  })
})
