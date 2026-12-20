import { describe, expect, it } from 'vitest'

import { WorktreeStepLimits, type WorktreeLimitedRole } from './worktreeStepLimits'

describe('WorktreeStepLimits', () => {
  it('assigns 5 minutes to merger-start and 20 minutes to every other limited role (V21)', () => {
    expect(WorktreeStepLimits.limitOf('merger-start')).toBe(5 * 60_000)
    const twentyMinuteRoles: readonly WorktreeLimitedRole[] = ['check', 'install', 'merger', 'resolver', 'sync-hold', 'commit', 'helper']
    for (const role of twentyMinuteRoles)
      expect(WorktreeStepLimits.limitOf(role)).toBe(20 * 60_000)
  })

  it('reports reached false before the limit, true at/after it, false once reachedAt is recorded, and false again after keptUntil moves (D20)', () => {
    const start = 10_000
    const limit = { role: 'check' as const, runId: 'run-1', startedAt: start }

    expect(WorktreeStepLimits.reached(limit, start + 20 * 60_000 - 1)).toBe(false)
    expect(WorktreeStepLimits.reached(limit, start + 20 * 60_000)).toBe(true)

    const reached = { ...limit, reachedAt: start + 20 * 60_000 }
    expect(WorktreeStepLimits.reached(reached, start + 25 * 60_000)).toBe(false)
    expect(WorktreeStepLimits.minutesOf(reached)).toBe(20)

    const kept = WorktreeStepLimits.kept(reached, start + 21 * 60_000)
    expect(kept.reachedAt).toBeUndefined()
    expect(kept.keptUntil).toBe(start + 41 * 60_000)
    expect(WorktreeStepLimits.reached(kept, start + 41 * 60_000 - 1)).toBe(false)
    expect(WorktreeStepLimits.reached(kept, start + 41 * 60_000)).toBe(true)
    expect(WorktreeStepLimits.minutesOf({ ...kept, reachedAt: start + 41 * 60_000 })).toBe(41)
  })
})
