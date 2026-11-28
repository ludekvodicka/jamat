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
    expect(SessionTitle.composeNumber('218', 'i8')).toBe('218-i8')
    expect(SessionTitle.composeNumber('218', null)).toBe('218')
    expect(SessionTitle.composeNumber(null, 'i8')).toBe('i8')
    expect(SessionTitle.composeNumber(null, null)).toBeNull()
  })

  it('reads a standalone reference id, alone and as the left half of a legacy fork', () => {
    expect(SessionTitle.partsOf('i34 - issue work'))
      .toEqual({ number: 'i34', sessionNumber: null, reference: 'i34', name: 'issue work' })
    expect(SessionTitle.partsOf('pr1200 - review'))
      .toEqual({ number: 'pr1200', sessionNumber: null, reference: 'pr1200', name: 'review' })
    expect(SessionTitle.partsOf('i34'))
      .toEqual({ number: 'i34', sessionNumber: null, reference: 'i34', name: '' })
    expect(SessionTitle.partsOf('i34-015 - fork'))
      .toEqual({ number: 'i34-015', sessionNumber: '015', reference: 'i34', name: 'fork' })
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
    ])
      expect(SessionTitle.partsOf(title)).toEqual({ number: null, sessionNumber: null, reference: null, name: title })
  })

  it('counts nothing for a standalone reference, and the allocated segment for dual-id and forks', () => {
    expect(SessionTitle.allocatedNumberOf('i34 - issue work')).toBeNull()
    expect(SessionTitle.allocatedNumberOf('i34-015 - fork')).toBe(15)
    expect(SessionTitle.allocatedNumberOf('218-i34 - issue work')).toBe(218)
    expect(SessionTitle.allocatedNumberOf('218-219-i34 - fork')).toBe(219)
  })

  it('composes a fork of a standalone reference by keeping it on the left', () => {
    expect(SessionTitle.composeFork('i34', '015', 'fork')).toBe('i34-015 - fork')
    expect(SessionTitle.composeFork('i34-015', '016', 'fork')).toBe('i34-016 - fork')
  })

  it('matches selectors against full prefix, sessionNumber, or reference', () => {
    const dual = SessionTitle.partsOf('218-i8 - fix bug')
    expect(SessionTitle.matchesSelector(dual, '218-i8')).toBe(true)
    expect(SessionTitle.matchesSelector(dual, '218')).toBe(true)
    expect(SessionTitle.matchesSelector(dual, 'i8')).toBe(true)
    expect(SessionTitle.matchesSelector(dual, '219')).toBe(false)
    expect(SessionTitle.matchesSelector(dual, 'i9')).toBe(false)

    // Older peer snapshot without sessionNumber/reference still matches via reparsing.
    expect(SessionTitle.matchesSelector({ number: '218-i8' }, '218')).toBe(true)
    expect(SessionTitle.matchesSelector({ number: '218-i8' }, 'i8')).toBe(true)

    // A fork pair is not matched by its parent number alone.
    const fork = SessionTitle.partsOf('014-015 - fork')
    expect(SessionTitle.matchesSelector(fork, '014-015')).toBe(true)
    expect(SessionTitle.matchesSelector(fork, '014')).toBe(false)
    expect(SessionTitle.matchesSelector(fork, '015')).toBe(false)
  })

  it('names what a caller may bring and what a caller may select by', () => {
    for (const value of ['i34', 'pr1200', 'x64', 'i1'])
      expect(SessionTitle.isCustomNumber(value)).toBe(true)
    // An allocated number is the answering computer's to hand out, so it is selectable and never
    // bringable; the shapes after it cannot be passed as a reference id either.
    for (const value of ['014', '014-015', '218-i8', 'abcd12', 'i1234567', 'hotfix', 'i34-i35'])
      expect(SessionTitle.isCustomNumber(value)).toBe(false)
    for (const value of ['014', '0012', '014-015', '014-0015', '218-i8', '218-219-i8', 'i34', 'pr1200', 'i34-015'])
      expect(SessionTitle.isSelectorNumber(value)).toBe(true)
    for (const value of ['12', 'abc', 'abcd12', 'i1234567', '014-i1234567', '218-i8-i9', '218-i8-219', 'i34-i35', ''])
      expect(SessionTitle.isSelectorNumber(value)).toBe(false)
  })

  it('collapses newlines to spaces and trims when normalizing a name', () => {
    expect(SessionTitle.normalizeName(' first\r\nsecond\n\nthird ')).toBe('first second third')
  })
})
