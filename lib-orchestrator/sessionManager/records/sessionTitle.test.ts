import { describe, expect, it } from 'vitest'

import { SessionTitle } from './sessionTitle'

describe('lib-orchestrator/sessionManager/records/sessionTitle', () => {
  it('splits a prefixed title into its number, sessionNumber, reference and name', () => {
    expect(SessionTitle.partsOf('014 - jméno'))
      .toEqual({ number: '014', sessionNumber: '014', reference: null, name: 'jméno' })
  })

  it('answers a bare number with an empty name', () => {
    expect(SessionTitle.partsOf('014'))
      .toEqual({ number: '014', sessionNumber: '014', reference: null, name: '' })
  })

  it('keeps a fork pair as one prefix', () => {
    expect(SessionTitle.partsOf('014-015 - jméno'))
      .toEqual({ number: '014-015', sessionNumber: '014-015', reference: null, name: 'jméno' })
  })

  it('answers a title without a prefix with a null number', () => {
    expect(SessionTitle.partsOf('bez prefixu'))
      .toEqual({ number: null, sessionNumber: null, reference: null, name: 'bez prefixu' })
  })

  it('composes back what it split', () => {
    const parts = SessionTitle.partsOf('014 - jméno')
    expect(SessionTitle.compose(parts.number, parts.name)).toBe('014 - jméno')
  })

  it('canonizes a title that never had the separator', () => {
    const parts = SessionTitle.partsOf('014 jméno')
    expect(parts).toEqual({ number: '014', sessionNumber: '014', reference: null, name: 'jméno' })
    expect(SessionTitle.compose(parts.number, parts.name)).toBe('014 - jméno')
  })

  it('composes a bare number from an empty name, and a bare name from a null number', () => {
    expect(SessionTitle.compose('014', '')).toBe('014')
    expect(SessionTitle.compose(null, 'jen jméno')).toBe('jen jméno')
    expect(SessionTitle.compose(null, '')).toBe('')
  })

  it('composes a fork from the original and newly allocated numbers', () => {
    expect(SessionTitle.composeFork('014', '015', 'jméno')).toBe('014-015 - jméno')
    expect(SessionTitle.composeFork(null, '015', 'jméno')).toBe('015 - jméno')
    expect(SessionTitle.composeFork('014-015', '016', 'jméno')).toBe('014-016 - jméno')
    expect(SessionTitle.composeFork('014', null, 'jméno')).toBe('jméno')
    expect(SessionTitle.composeFork('218-i8', '219', 'jméno')).toBe('218-219-i8 - jméno')
    expect(SessionTitle.composeFork('218-219-i8', '220', 'jméno')).toBe('218-220-i8 - jméno')
  })

  it('reads the counter number from the rightmost allocated segment', () => {
    expect(SessionTitle.allocatedNumberOf('014 - parent')).toBe(14)
    expect(SessionTitle.allocatedNumberOf('014-015 - fork')).toBe(15)
    expect(SessionTitle.allocatedNumberOf('218-i8 - issue')).toBe(218)
    expect(SessionTitle.allocatedNumberOf('218-219-i8 - fork')).toBe(219)
    expect(SessionTitle.allocatedNumberOf('without a number')).toBeNull()
  })

  it('splits dual-id titles into sessionNumber and reference separately', () => {
    expect(SessionTitle.partsOf('218-i8 - fix bug'))
      .toEqual({ number: '218-i8', sessionNumber: '218', reference: 'i8', name: 'fix bug' })
    expect(SessionTitle.partsOf('218-219-i8 - fork'))
      .toEqual({ number: '218-219-i8', sessionNumber: '218-219', reference: 'i8', name: 'fork' })
    expect(SessionTitle.partsOf('218-U12'))
      .toEqual({ number: '218-U12', sessionNumber: '218', reference: 'U12', name: '' })
    expect(SessionTitle.partsOf('148-F1-9 - Bun B1 rollout'))
      .toEqual({ number: '148-F1-9', sessionNumber: '148', reference: 'F1-9', name: 'Bun B1 rollout' })
    expect(SessionTitle.partsOf('148-149-F1-9 - fork'))
      .toEqual({ number: '148-149-F1-9', sessionNumber: '148-149', reference: 'F1-9', name: 'fork' })
    expect(SessionTitle.partsOf('148-F2-0B - tooling'))
      .toEqual({ number: '148-F2-0B', sessionNumber: '148', reference: 'F2-0B', name: 'tooling' })
    expect(SessionTitle.partsOf('148-F1-9m - rollout'))
      .toEqual({ number: '148-F1-9m', sessionNumber: '148', reference: 'F1-9m', name: 'rollout' })
    expect(SessionTitle.composeNumber('218', 'i8')).toBe('218-i8')
    expect(SessionTitle.composeNumber('148', 'F1-9')).toBe('148-F1-9')
    expect(SessionTitle.composeNumber('218', null)).toBe('218')
    expect(SessionTitle.composeNumber(null, 'i8')).toBe('i8')
    expect(SessionTitle.composeNumber(null, null)).toBeNull()
  })

  it('reads a standalone reference id, alone and as the left half of a legacy fork', () => {
    expect(SessionTitle.partsOf('i34 - issue work'))
      .toEqual({ number: 'i34', sessionNumber: null, reference: 'i34', name: 'issue work' })
    expect(SessionTitle.partsOf('pr1200 - review'))
      .toEqual({ number: 'pr1200', sessionNumber: null, reference: 'pr1200', name: 'review' })
    expect(SessionTitle.partsOf('F1-9 - wave work'))
      .toEqual({ number: 'F1-9', sessionNumber: null, reference: 'F1-9', name: 'wave work' })
    expect(SessionTitle.partsOf('i34'))
      .toEqual({ number: 'i34', sessionNumber: null, reference: 'i34', name: '' })
    expect(SessionTitle.partsOf('i34-015 - fork'))
      .toEqual({ number: 'i34-015', sessionNumber: '015', reference: 'i34', name: 'fork' })
    expect(SessionTitle.partsOf('F1-9-015 - fork'))
      .toEqual({ number: 'F1-9-015', sessionNumber: '015', reference: 'F1-9', name: 'fork' })
  })

  it('leaves a name alone unless it is shaped exactly like one', () => {
    for (const title of [
      'hotfix for the parser',
      'i18n cleanup',
      'abcd12 - four letters',
      'i1234567 - seven digits',
      'i34-i35 - the right half is never custom',
      '218-i8-i9 - two references',
      '218-i8-219 - digits after reference on allocated',
      '218-219-220 - three allocated segments',
      '148-F1-015 - three-digit tail after reference on allocated',
      '148-F1-9-10 - two sub-unit segments',
      'F1-9-10 - two sub-unit segments standalone',
    ])
      expect(SessionTitle.partsOf(title)).toEqual({ number: null, sessionNumber: null, reference: null, name: title })
  })

  it('counts nothing for a standalone reference, and the allocated segment for dual-id and forks', () => {
    expect(SessionTitle.allocatedNumberOf('i34 - issue work')).toBeNull()
    expect(SessionTitle.allocatedNumberOf('F1-9 - wave work')).toBeNull()
    expect(SessionTitle.allocatedNumberOf('i34-015 - fork')).toBe(15)
    expect(SessionTitle.allocatedNumberOf('F1-9-015 - fork')).toBe(15)
    expect(SessionTitle.allocatedNumberOf('218-i34 - issue work')).toBe(218)
    expect(SessionTitle.allocatedNumberOf('148-F1-9 - wave work')).toBe(148)
    expect(SessionTitle.allocatedNumberOf('218-219-i34 - fork')).toBe(219)
    expect(SessionTitle.allocatedNumberOf('148-149-F1-9 - fork')).toBe(149)
  })

  it('composes a fork of a standalone or dual-id compound reference by keeping it intact', () => {
    expect(SessionTitle.composeFork('i34', '015', 'fork')).toBe('i34-015 - fork')
    expect(SessionTitle.composeFork('i34-015', '016', 'fork')).toBe('i34-016 - fork')
    expect(SessionTitle.composeFork('F1-9', '015', 'fork')).toBe('F1-9-015 - fork')
    expect(SessionTitle.composeFork('F1-9-015', '016', 'fork')).toBe('F1-9-016 - fork')
    expect(SessionTitle.composeFork('148-F1-9', '149', 'fork')).toBe('148-149-F1-9 - fork')
    expect(SessionTitle.composeFork('148-149-F1-9', '150', 'fork')).toBe('148-150-F1-9 - fork')
  })

  it('matches selectors against full prefix, sessionNumber, or reference', () => {
    const dual = SessionTitle.partsOf('218-i8 - fix bug')
    expect(SessionTitle.matchesSelector(dual, '218-i8')).toBe(true)
    expect(SessionTitle.matchesSelector(dual, '218')).toBe(true)
    expect(SessionTitle.matchesSelector(dual, 'i8')).toBe(true)
    expect(SessionTitle.matchesSelector(dual, '219')).toBe(false)
    expect(SessionTitle.matchesSelector(dual, 'i9')).toBe(false)

    const compound = SessionTitle.partsOf('148-F1-9 - Bun B1 rollout')
    expect(SessionTitle.matchesSelector(compound, '148-F1-9')).toBe(true)
    expect(SessionTitle.matchesSelector(compound, '148')).toBe(true)
    expect(SessionTitle.matchesSelector(compound, 'F1-9')).toBe(true)
    expect(SessionTitle.matchesSelector(compound, 'F1')).toBe(false)

    // Older peer snapshot without sessionNumber/reference still matches via reparsing.
    expect(SessionTitle.matchesSelector({ number: '218-i8' }, '218')).toBe(true)
    expect(SessionTitle.matchesSelector({ number: '218-i8' }, 'i8')).toBe(true)
    expect(SessionTitle.matchesSelector({ number: '148-F1-9' }, '148')).toBe(true)
    expect(SessionTitle.matchesSelector({ number: '148-F1-9' }, 'F1-9')).toBe(true)

    // A fork pair is not matched by its parent number alone.
    const fork = SessionTitle.partsOf('014-015 - fork')
    expect(SessionTitle.matchesSelector(fork, '014-015')).toBe(true)
    expect(SessionTitle.matchesSelector(fork, '014')).toBe(false)
    expect(SessionTitle.matchesSelector(fork, '015')).toBe(false)
  })

  it('names what a caller may bring and what a caller may select by', () => {
    for (const value of ['i34', 'pr1200', 'x64', 'i1', 'F1-9', 'F1-12', 'F2-0B', 'W3-14a'])
      expect(SessionTitle.isCustomNumber(value)).toBe(true)
    // An allocated number is the answering computer's to hand out, so it is selectable and never
    // bringable; the shapes after it cannot be passed as a reference id either.
    for (const value of ['014', '014-015', '218-i8', '148-F1-9', 'abcd12', 'i1234567', 'hotfix', 'i34-i35', 'F1-015', 'F1-9-10'])
      expect(SessionTitle.isCustomNumber(value)).toBe(false)
    for (const value of ['014', '0012', '014-015', '014-0015', '218-i8', '218-219-i8', '148-F1-9', '148-149-F1-9', 'i34', 'pr1200', 'F1-9', 'i34-015', 'F1-9-015'])
      expect(SessionTitle.isSelectorNumber(value)).toBe(true)
    for (const value of ['12', 'abc', 'abcd12', 'i1234567', '014-i1234567', '218-i8-i9', '218-i8-219', '148-F1-015', '148-F1-9-10', 'i34-i35', ''])
      expect(SessionTitle.isSelectorNumber(value)).toBe(false)
  })

  it('takes the daily number of a plan or task file as the reference, with its handoff or unit', () => {
    expect(SessionTitle.partsOf('273-011e.H1 - Backend fixes'))
      .toEqual({ number: '273-011e.H1', sessionNumber: '273', reference: '011e.H1', name: 'Backend fixes' })
    expect(SessionTitle.partsOf('273-280-011e.H1 - Backend fixes'))
      .toEqual({ number: '273-280-011e.H1', sessionNumber: '273-280', reference: '011e.H1', name: 'Backend fixes' })
    expect(SessionTitle.partsOf('011e-015 - outside the catalog'))
      .toEqual({ number: '011e-015', sessionNumber: '015', reference: '011e', name: 'outside the catalog' })
    expect(SessionTitle.allocatedNumberOf('273-011e.H1 - Backend fixes')).toBe(273)
    expect(SessionTitle.composeFork('273-011e.H1', '280', 'Backend fixes')).toBe('273-280-011e.H1 - Backend fixes')
    expect(SessionTitle.matchesSelector(SessionTitle.partsOf('273-011e.H1 - Backend fixes'), '011e.H1')).toBe(true)
    for (const id of ['003e', '003e.H1', '003e.T2', '003e.U3', '1002e.H9999'])
      expect([id, SessionTitle.isCustomNumber(id), SessionTitle.isSelectorNumber(`281-${id}`)]).toEqual([id, true, true])
    for (const id of ['03e', '003', '003.H1', '003e.', '003e.X1', '003e.H12345', '003e-H1'])
      expect([id, SessionTitle.isCustomNumber(id)]).toEqual([id, false])
  })

  it('still reads a dated plan, part or task id written before 2026-12-15', () => {
    expect(SessionTitle.partsOf('281-p261208-003e.T2 - Jamat sources'))
      .toEqual({ number: '281-p261208-003e.T2', sessionNumber: '281', reference: 'p261208-003e.T2', name: 'Jamat sources' })
    expect(SessionTitle.partsOf('282-t261208-002e - Task'))
      .toEqual({ number: '282-t261208-002e', sessionNumber: '282', reference: 't261208-002e', name: 'Task' })
    expect(SessionTitle.matchesSelector(SessionTitle.partsOf('281-p261208-003e.T2 - Jamat sources'), 'p261208-003e.T2')).toBe(true)
    expect(SessionTitle.matchesSelector(SessionTitle.partsOf('281-p261208-003e.T2 - Jamat sources'), '281')).toBe(true)
    expect(SessionTitle.partsOf('283-p261209-001e.H1 - CVE handoff'))
      .toEqual({ number: '283-p261209-001e.H1', sessionNumber: '283', reference: 'p261209-001e.H1', name: 'CVE handoff' })
    expect(SessionTitle.matchesSelector(SessionTitle.partsOf('283-p261209-001e.H1 - CVE handoff'), 'p261209-001e.H1')).toBe(true)
    for (const id of ['p261208-003e', 'p261208-003e.T2', 'p261209-001e.H2', 't261208-002e', 'p261208-1002e.T9999', 'p261208-1002e.H9999'])
      expect([id, SessionTitle.isCustomNumber(id), SessionTitle.isSelectorNumber(`999999-999999-${id}`)]).toEqual([id, true, true])
    expect(`999999-999999-p261208-9999e.T9999`.length).toBe(SessionTitle.numberCharactersConst)
    expect(SessionTitle.partsOf('p261208-003 - legacy fork'))
      .toEqual({ number: 'p261208-003', sessionNumber: '003', reference: 'p261208', name: 'legacy fork' })
    for (const id of ['p261208-003e.T12345', 'p261208-003e.H12345', 'x261208-003e', 'p26128-003e'])
      expect([id, SessionTitle.isCustomNumber(id)]).toEqual([id, false])
  })

  it('collapses newlines to spaces and trims when normalizing a name', () => {
    expect(SessionTitle.normalizeName(' first\r\nsecond\n\nthird ')).toBe('first second third')
  })

  it('shows the session number and the reference id apart and leaves every other title as it is', () => {
    expect(SessionTitle.displayOf('280-001e.H29 - Mirabia P2 seed')).toBe('280 - 001e.H29 - Mirabia P2 seed')
    expect(SessionTitle.displayOf('218-220-i8 - fork')).toBe('218-220 - i8 - fork')
    expect(SessionTitle.displayOf('001e.H31-002 - fork')).toBe('002 - 001e.H31 - fork')
    expect(SessionTitle.displayOf('218-i34')).toBe('218 - i34')
    for (const title of ['014 - name', '014-015 - fork', '001e.H31 - Sedlackova P2', 'i34', 'plain name', ''])
      expect(SessionTitle.displayOf(title)).toBe(title)
  })

  it('splits the number of an older peer that names no ids of its own', () => {
    expect(SessionTitle.displayNumberOf({ number: '218-i8' })).toBe('218 - i8')
    expect(SessionTitle.displayNumberOf({ number: '014' })).toBe('014')
    expect(SessionTitle.displayNumberOf({ number: null })).toBeNull()
  })
})
