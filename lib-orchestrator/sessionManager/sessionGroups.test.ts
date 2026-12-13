import { describe, expect, it } from 'vitest'
import { SessionsGroupsState } from '../clientApi/sessionsGroupsState'
import { SessionGroups } from './sessionGroups'

describe('lib-orchestrator/sessionManager/sessionGroups', () => {
  /*
   * A read problem replaces the whole stored list with the defaults, and the relay refuses a computer
   * whose list fails `isList`. A list that still holds the four former bot sections must read whole,
   * so the startup cleanup sees them and a custom section beside them survives.
   */
  it('reads a stored list that still holds the four former bot sections, custom sections included', () => {
    const olderList = [
      { id: 'pinned', title: 'Pinned' },
      { id: 'review', title: 'Review' },
      { id: 'none', title: 'Sessions' },
      { id: 'automation', title: 'Automation' },
      { id: 'waiting', title: 'Waiting' },
      { id: 'completed', title: 'Completed' },
      { id: 'blocked', title: 'Blocked' },
    ]

    expect(SessionGroups.definitionsProblemOf(olderList)).toBeNull()
    expect(SessionGroups.isList(olderList)).toBe(true)
    expect(SessionsGroupsState.coerceList(olderList, (message) => { throw new Error(message) })).toEqual(olderList)
  })

  /*
   * Tickets is not structural: a stored list without it (an older build's, or one the person hid it
   * from) reads whole instead of falling back to the defaults, and the relay accepts it.
   */
  it('reads a list without Tickets whole and derives Tickets only while the list has it', () => {
    const withoutTickets = [{ id: 'pinned', title: 'Pinned' }, { id: 'mine', title: 'Mine' }, { id: 'none', title: 'Sessions' }]
    const ticket = { tickets: [{ tracker: 'svntea', project: 'applications/Jamat', ticket: '118' }], stage: 'implement' as const, group: 'tickets:1', plan: null }

    expect(SessionGroups.isStructural(SessionGroups.ticketsConst)).toBe(false)
    expect(SessionGroups.definitionsProblemOf(withoutTickets)).toBeNull()
    expect(SessionsGroupsState.coerceList(withoutTickets, (message) => { throw new Error(message) })).toEqual(withoutTickets)
    expect(SessionGroups.derivedOf({ ticket }, true)).toBe('tickets')
    expect(SessionGroups.derivedOf({ ticket }, false)).toBeNull()
    expect(SessionGroups.derivedOf({}, true)).toBeNull()
  })
})
