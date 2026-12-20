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

  it('parses a lifecycle with publishRows and approvedBy, and keeps older records without them unchanged (D17, D31)', () => {
    const legacy = WorktreeStateValidation.parse({
      ...baseState(),
      execution: baseExecution(),
    })
    expect(legacy).toBeDefined()
    expect(legacy?.publishRows).toBeUndefined()

    const withRows = WorktreeStateValidation.parse({
      ...baseState(),
      approvedBy: 'window',
      publishRows: [
        { root: 'C:/tree/back', repository: 'file:///repos/back', mount: 'back', state: 'committed', revision: 2 },
        { root: 'C:/tree/front', repository: 'file:///repos/front', mount: 'front', state: 'unknown' },
        { root: 'C:/tree', repository: 'file:///repos/owner', mount: '', state: 'failed', failure: { class: 'other', operation: 'commit', detail: 'hook rejected' } },
      ],
      execution: baseExecution(),
    })
    expect(withRows?.approvedBy).toBe('window')
    expect(withRows?.publishRows).toHaveLength(3)
    expect(withRows?.publishRows?.map((row) => [row.mount, row.state, row.revision])).toEqual([
      ['back', 'committed', 2],
      ['front', 'unknown', undefined],
      ['', 'failed', undefined],
    ])
  })

  it('parses a lifecycle with install-failed wait and execution.limit, and rejects unknown limit roles (D20, D28, D31)', () => {
    const installFailed = WorktreeStateValidation.parse({
      ...baseState(),
      phase: 'waiting',
      step: 'checking',
      wait: { kind: 'install-failed', reason: 'Install setup failed: lockfile mismatch', at: 10 },
      execution: baseExecution(),
    })
    expect(installFailed?.wait).toEqual({ kind: 'install-failed', reason: 'Install setup failed: lockfile mismatch', at: 10 })

    const withLimit = WorktreeStateValidation.parse({
      ...baseState(),
      phase: 'finishing',
      step: 'checking',
      execution: {
        ...baseExecution(),
        limit: { role: 'check', runId: 'run-1', startedAt: 100, reachedAt: 1_200_100, keptUntil: 2_400_100 },
      },
    })
    expect(withLimit?.execution?.limit).toEqual({
      role: 'check',
      runId: 'run-1',
      startedAt: 100,
      reachedAt: 1_200_100,
      keptUntil: 2_400_100,
    })

    const badRole = WorktreeStateValidation.parse({
      ...baseState(),
      phase: 'finishing',
      step: 'checking',
      execution: {
        ...baseExecution(),
        limit: { role: 'unknown-role', startedAt: 100 },
      },
    })
    expect(badRole).toBeUndefined()
  })
})
