import { describe, expect, it } from 'vitest'

import { AttemptItemsRules } from './attemptItems'
import type { AttemptRecord } from './snapinContract'

const record = (overrides: Partial<AttemptRecord>): AttemptRecord => ({ attemptId: 'a1', itemKey: 'k', title: 'Holder', group: 'g', mode: 'wt',
  projectDirectory: 'Q:/p', agentId: 'claude', phase: 'working', createdAt: 0, appliedThrough: 0, leaseHeld: false,
  items: { path: 'Q:/p/.aidocs/plans/x-plan.md', set: ['U1', 'U2'], delivered: [], applied: [] }, ...overrides })

describe('AttemptItemsRules', () => {
  it('refuses a shell character, an overlong or duplicate id and more than 200 ids', () => {
    expect(AttemptItemsRules.problemOf(['U1', 'T2', 'done', 'a.b_c-1'])).toBeNull()
    expect(AttemptItemsRules.problemOf(['U1&calc'])).toMatch(/is not 1 to 32/)
    expect(AttemptItemsRules.problemOf(['x'.repeat(33)])).toMatch(/is not 1 to 32/)
    expect(AttemptItemsRules.problemOf(['U1', 'U1'])).toBe('an item is named twice')
    expect(AttemptItemsRules.problemOf(Array.from({ length: 201 }, (_, index) => `U${index}`))).toBe('at most 200 items')
    expect(AttemptItemsRules.problemOf([])).toBeNull()
  })

  it('holds while running or in review, and after the end only while a worktree stays open', () => {
    const open = { worktreeView: { phase: 'kept' } } as never
    const gone = { worktreeView: { phase: 'removed' } } as never
    expect(AttemptItemsRules.holds(record({ phase: 'working' }), undefined)).toBe(true)
    expect(AttemptItemsRules.holds(record({ phase: 'review' }), undefined)).toBe(true)
    expect(AttemptItemsRules.holds(record({ phase: 'ended' }), open)).toBe(true)
    expect(AttemptItemsRules.holds(record({ phase: 'ended' }), gone)).toBe(false)
    expect(AttemptItemsRules.holds(record({ phase: 'ended', mode: 'wc' }), { worktreeView: undefined } as never)).toBe(false)
    expect(AttemptItemsRules.holds(record({ phase: 'review', mode: 'wc' }), { life: 'live', worktreeView: undefined } as never)).toBe(true)
    expect(AttemptItemsRules.holds(record({ phase: 'review', mode: 'wc', attention: 'not-published' }), undefined)).toBe(false)
    expect(AttemptItemsRules.holds(record({ phase: 'review', mode: 'wc' }), { life: 'ended', worktreeView: undefined } as never)).toBe(false)
    expect(AttemptItemsRules.holds(record({ phase: 'completed' }), undefined)).toBe(false)
  })

  it('names the holder of a shared id of the same file and lets disjoint ids and other files pass', () => {
    const attempts = [{ record: record({}), session: undefined }]
    expect(AttemptItemsRules.holderOf(attempts, 'q:/P/.aidocs/plans/x-plan.md', ['U2', 'U3'], 'other'))
      .toMatchObject({ record: { attemptId: 'a1' }, ids: ['U2'] })
    expect(AttemptItemsRules.holderOf(attempts, 'Q:/p/.aidocs/plans/x-plan.md', ['U3', 'U4'], 'other')).toBeNull()
    expect(AttemptItemsRules.holderOf(attempts, 'Q:/p/.aidocs/plans/y-plan.md', ['U1'], 'other')).toBeNull()
    expect(AttemptItemsRules.holderOf(attempts, 'Q:/p/.aidocs/plans/x-plan.md', ['U1'], 'a1')).toBeNull()
  })

  it('drops delivered ids outside a replaced set and keeps the applied history', () => {
    expect(AttemptItemsRules.withSet({ path: 'old', set: ['U1', 'U2'], delivered: ['U1', 'U2'], applied: ['U1'] }, 'new', ['U2', 'U3']))
      .toEqual({ path: 'new', set: ['U2', 'U3'], delivered: ['U2'], applied: ['U1'] })
    expect(AttemptItemsRules.withSet(undefined, 'p', ['U1'])).toEqual({ path: 'p', set: ['U1'], delivered: [], applied: [] })
  })
})
