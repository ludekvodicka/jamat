import { resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'

import type { SessionRecord } from '../../sessionManager/worktreeSessionRecords'
import { FinishCompletion } from './finishCompletion'

const revision = (repository: string, value: number, label: 'receipt' | 'base-proof' | 'inferred' = 'receipt') => ({ repository, revision: value, label })

describe('FinishCompletion.spentOf', () => {
  it('names each reviewed root once with the revisions its own repository received', () => {
    const action = { root: 'C:/wt', roots: [
      { path: 'C:/wt', bounds: { repository: 'http://svn/apps' } },
      { path: 'C:/wt/shared', bounds: { repository: 'http://svn/shared' } },
      { path: 'C:/wt/docs' },
    ] }
    expect(FinishCompletion.spentOf(action, [revision('http://svn/apps', 1235), revision('http://svn/shared', 77),
      revision('http://svn/apps', 1235, 'base-proof')])).toEqual([
      { scopeRoot: 'C:/wt', revisions: ['1235'] },
      { scopeRoot: 'C:/wt/shared', revisions: ['77'] },
      { scopeRoot: 'C:/wt/docs', revisions: [] },
    ])
  })

  it('gives the worktree root every revision when the action has no roots', () => {
    expect(FinishCompletion.spentOf({ root: 'C:/wt' }, [revision('http://svn/apps', 9), revision('http://svn/other', 10)]))
      .toEqual([{ scopeRoot: 'C:/wt', revisions: ['9', '10'] }])
  })
})

describe('FinishCompletion.mainDirOf (WS-RES-01)', () => {
  const base: SessionRecord = {
    sessionId: 'worker-1',
    kind: 'agent',
    title: 'worker-1',
    directory: { mode: 'adHoc', path: 'C:/repo/.worktrees/wt-1' },
    binding: null,
    life: 'live',
    createdAt: 1,
  }

  it('maps the worktree root back to ownerDir and preserves a worktree subdirectory inside ownerDir', () => {
    expect(FinishCompletion.mainDirOf(base, 'C:/repo', 'C:/repo/.worktrees/wt-1')).toBe('C:/repo')
    expect(FinishCompletion.mainDirOf(
      { ...base, directory: { mode: 'adHoc', path: 'C:/repo/.worktrees/wt-1/packages/app' } },
      'C:/repo',
      'C:/repo/.worktrees/wt-1',
    )).toBe(resolve('C:/repo', 'packages/app'))
  })

  it('never returns a path under ownerDir/.worktrees even when worktreePath is omitted', () => {
    expect(FinishCompletion.mainDirOf(base, 'C:/repo')).toBe('C:/repo')
  })
})

describe('FinishCompletion.stopHelpers (WS-RMV-10)', () => {
  function record(sessionId: string, overrides: Partial<SessionRecord>): SessionRecord {
    return {
      sessionId,
      kind: 'agent',
      title: sessionId,
      directory: { mode: 'adHoc', path: 'C:/repo/.worktrees/wt-1' },
      binding: null,
      life: 'live',
      createdAt: 1,
      ...overrides,
    }
  }

  function makeCompletion(records: SessionRecord[], stopResult: { ok: true; value: void } | { ok: false; code: 'op-rejected'; detail: string } = { ok: true, value: undefined }) {
    const stopped: string[] = []
    const awaited: string[] = []
    const waited: Array<{ sessionId: string; kind: string; reason: string }> = []
    const byId = new Map(records.map((item) => [item.sessionId, item]))
    const completion = new FinishCompletion(
      {
        changed: vi.fn(),
        ended: vi.fn(),
        landedDue: vi.fn(),
        now: () => 1_000,
        proposalsSpent: vi.fn(),
        records: { get: (id: string) => byId.get(id), list: () => [...byId.values()] } as unknown as ConstructorParameters<typeof FinishCompletion>[0]['records'],
        removal: {} as unknown as ConstructorParameters<typeof FinishCompletion>[0]['removal'],
        results: {} as unknown as ConstructorParameters<typeof FinishCompletion>[0]['results'],
        steps: { clear: () => false } as unknown as ConstructorParameters<typeof FinishCompletion>[0]['steps'],
        stop: async (id) => { stopped.push(id); return stopResult },
        stopRun: async () => true,
        awaitEnded: async (id) => { awaited.push(id); return true },
        svn: {} as unknown as ConstructorParameters<typeof FinishCompletion>[0]['svn'],
      },
      {
        write: vi.fn(),
        wait: async (sessionId, kind, reason) => { waited.push({ sessionId, kind, reason }) },
      },
      async () => undefined,
    )
    return { completion, stopped, awaited, waited }
  }

  it('selects and stops only live or starting worker helpers of this worktree inside its root', async () => {
    const wtRoot = 'C:/repo/.worktrees/wt-1'
    const worker = record('worker-1', {
      worktree: { kind: 'svn', worktreePath: wtRoot, repositoryRoot: 'C:/repo', branch: 'svn://r/app', baseCommit: 'r1' },
    })
    const { completion, stopped, awaited, waited } = makeCompletion([
      worker,
      record('helper-live', { parent: { sessionId: 'worker-1', kind: 'worker' }, life: 'live', directory: { mode: 'adHoc', path: wtRoot } }),
      record('helper-starting', { parent: { sessionId: 'worker-1', kind: 'worker' }, life: 'starting', directory: { mode: 'adHoc', path: `${wtRoot}/sub` } }),
      record('helper-ended', { parent: { sessionId: 'worker-1', kind: 'worker' }, life: 'ended', directory: { mode: 'adHoc', path: wtRoot } }),
      record('helper-foreign', { parent: { sessionId: 'worker-2', kind: 'worker' }, life: 'live', directory: { mode: 'adHoc', path: wtRoot } }),
      record('helper-subsession', { parent: { sessionId: 'worker-1', kind: 'subsession' }, life: 'live', directory: { mode: 'adHoc', path: wtRoot } }),
      record('helper-outside', { parent: { sessionId: 'worker-1', kind: 'worker' }, life: 'live', directory: { mode: 'adHoc', path: 'C:/repo' } }),
    ])

    expect(await completion.stopHelpers('worker-1')).toBe(true)
    expect(stopped).toEqual(['helper-live', 'helper-starting'])
    expect(awaited).toEqual(['helper-live', 'helper-starting'])
    expect(waited).toEqual([])
  })

  it('waits with removal-blocked when a live helper refuses to stop', async () => {
    const wtRoot = 'C:/repo/.worktrees/wt-1'
    const { completion, waited } = makeCompletion([
      record('worker-1', { worktree: { kind: 'svn', worktreePath: wtRoot, repositoryRoot: 'C:/repo', branch: 'svn://r/app', baseCommit: 'r1' } }),
      record('helper-live', { title: 'Fix helper', parent: { sessionId: 'worker-1', kind: 'worker' }, life: 'live', directory: { mode: 'adHoc', path: wtRoot } }),
    ], { ok: false, code: 'op-rejected', detail: 'child pid 99 still running' })

    expect(await completion.stopHelpers('worker-1')).toBe(false)
    expect(waited).toEqual([{
      sessionId: 'worker-1',
      kind: 'removal-blocked',
      reason: 'Publication is retained. The helper session Fix helper (helper-live) did not stop: child pid 99 still running',
    }])
  })
})
