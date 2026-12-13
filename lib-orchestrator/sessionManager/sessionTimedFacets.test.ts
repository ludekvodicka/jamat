import { describe, expect, it } from 'vitest'

import { SessionTimedFacets } from './sessionTimedFacets'

describe('SessionTimedFacets', () => {
  const valid = { scheduleId: 'mhc-morning-scan', runId: 'run-1', scheduleName: 'Morning MHC security scan' }

  it('accepts a valid facet and clones on read', () => {
    expect(SessionTimedFacets.problemOf(valid)).toBeNull()
    expect(SessionTimedFacets.isFacet(valid)).toBe(true)
    const read = SessionTimedFacets.readOf(valid)
    expect(read).toEqual(valid)
    expect(read).not.toBe(valid)
  })

  it('rejects missing, extra or empty fields', () => {
    expect(SessionTimedFacets.problemOf(null)).toBe('the timedSession facet must be an object')
    expect(SessionTimedFacets.problemOf({ ...valid, extra: 1 })).toContain('holds exactly')
    expect(SessionTimedFacets.problemOf({ ...valid, scheduleId: '' })).toContain('scheduleId')
    expect(SessionTimedFacets.problemOf({ ...valid, runId: '' })).toContain('runId')
    expect(SessionTimedFacets.problemOf({ ...valid, scheduleName: '' })).toContain('scheduleName')
    expect(SessionTimedFacets.readOf({ ...valid, scheduleId: '' })).toBeUndefined()
  })
})
