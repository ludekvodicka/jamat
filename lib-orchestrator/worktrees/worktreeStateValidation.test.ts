import { describe, expect, it } from 'vitest'
import type { SessionRecord } from '../sessionManager/worktreeSessionRecords'
import { WorktreeLifecycleMigration } from './worktreeLifecycleMigration'
import { WorktreeStateValidation } from './worktreeStateValidation'

const baseState = () => {
  const record: SessionRecord = {
    sessionId: 'worker', kind: 'agent', title: 'worker', directory: { mode: 'default' }, binding: null,
    life: 'live', createdAt: 1, agent: { agentId: 'claude', launchMode: 'new' },
    worktree: { kind: 'svn', worktreePath: 'C:/tree', repositoryRoot: 'C:/main', branch: 'url', baseCommit: 'r1' },
  }
  return { ...WorktreeLifecycleMigration.fromOld(record)!, actionId: 'action', phase: 'kept' as const }
}

const baseExecution = () => ({
  root: 'C:/tree', checks: [], checkCursor: 0, rootCursor: 0, evidence: [], requestedBy: 'window' as const, startedAt: 1,
})

describe('WorktreeStateValidation ending migration', () => {
  it('maps a stored keepWorktree: true to ending: keep', () => {
    const parsed = WorktreeStateValidation.parse({
      ...baseState(),
      execution: { ...baseExecution(), keepWorktree: true },
    })
    expect(parsed?.execution?.ending).toBe('keep')
    expect('keepWorktree' in (parsed?.execution ?? {})).toBe(false)
  })

  it('accepts ending: remove, keep and continue', () => {
    for (const ending of ['remove', 'keep', 'continue'] as const) {
      const parsed = WorktreeStateValidation.parse({
        ...baseState(),
        execution: { ...baseExecution(), ending },
      })
      expect(parsed?.execution?.ending).toBe(ending)
    }
  })

  it('refuses a record that holds both keepWorktree and ending', () => {
    const parsed = WorktreeStateValidation.parse({
      ...baseState(),
      execution: { ...baseExecution(), keepWorktree: true, ending: 'keep' },
    })
    expect(parsed).toBeUndefined()
  })
})
