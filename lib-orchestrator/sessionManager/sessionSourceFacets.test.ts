import { describe, expect, it } from 'vitest'

import { SessionSourceFacets } from './sessionSourceFacets'

const facet = { kind: 'plan', path: 'Q:/Apps/Mirabia/.aidocs/plans/2026-12-08-003e-feat-x-plan.md', label: 'T2', caller: 'session-1' }

describe('SessionSourceFacets', () => {
  it('passes a plan or task facet with a label and caller or nulls', () => {
    expect(SessionSourceFacets.problemOf(facet)).toBeNull()
    expect(SessionSourceFacets.isFacet({ ...facet, kind: 'task', label: null, caller: null })).toBe(true)
  })

  it('refuses an unknown or missing key, an empty path, kind ticket and an overlong label', () => {
    expect(SessionSourceFacets.problemOf({ ...facet, extra: 1 })).toBe('the source facet holds exactly kind, path, label and caller')
    const { caller: _, ...missing } = facet
    expect(SessionSourceFacets.problemOf(missing)).toBe('the source facet holds exactly kind, path, label and caller')
    expect(SessionSourceFacets.problemOf({ ...facet, path: '' })).toBe('the source facet names its file path')
    expect(SessionSourceFacets.problemOf({ ...facet, kind: 'ticket' })).toBe('the source kind is one of plan, task')
    expect(SessionSourceFacets.problemOf({ ...facet, label: 'x'.repeat(33) })).toBe('the source label is null or 1 to 32 characters')
    expect(SessionSourceFacets.problemOf({ ...facet, caller: '' })).toBe('the source caller is null or a session id')
    expect(SessionSourceFacets.problemOf(null)).toBe('the source facet must be an object')
  })

  it('reads a valid facet as a copy and an invalid one as absent', () => {
    const read = SessionSourceFacets.readOf(facet)
    expect(read).toEqual(facet)
    expect(read).not.toBe(facet)
    expect(SessionSourceFacets.readOf({ ...facet, kind: 'other' })).toBeUndefined()
  })
})
