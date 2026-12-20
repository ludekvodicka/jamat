import { resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { finishTestRecords, testAssembly } from '../worktreeTesting'
import type { WorktreeRepositoryReview, WorktreeReviewSnapshot } from '../worktreeState'
import { ReviewCandidates } from './reviewCandidates'
import { ReviewStep } from './reviewStep'

const rowOf = (root: string, message: string): WorktreeRepositoryReview => ({ root, repository: 'https://svn.test/app', repositoryName: 'app',
  expectedPrefix: '[app]', paths: ['a.txt'], message, source: message ? 'agent-proposal' : 'unknown', acknowledged: [] })

async function reviewWith(repositories: WorktreeRepositoryReview[], prepared = true) {
  const h = await finishTestRecords({ step: 'reviewing', ...prepared ? { preparation: { format: 1 as const, manifest: 'fixture', content: testAssembly().content,
    metadata: testAssembly().metadata, commands: testAssembly().content, checkedAt: 1, checks: 'none' as const, attempt: 0 } } : {} })
  const review: WorktreeReviewSnapshot = { version: 2, selection: ['a.txt'], hashes: { 'a.txt': 'node:1' }, repositories,
    message: '', source: 'unknown', acknowledged: [], headMovedBy: 0 }
  const messageWanted = vi.fn(async () => {})
  const write = vi.fn(async () => {})
  const step = new ReviewStep({ now: () => 1, records: h.records, svn: {} as never, handoffs: { messageWanted } as never },
    { write, wait: vi.fn(async () => {}) },
    { create: vi.fn(async () => ({ rows: [{ path: 'a.txt', origin: 'worker' as const, checked: true }], review })), approve: vi.fn() },
    { verifyRestored: vi.fn(async () => ({ verified: true, differences: [] })) })
  await step.review('worker')
  return { messageWanted, write }
}

describe('ReviewStep', () => {
  // Mirabia 113 opened its review with an empty message and nobody asked the worker (2026-10-30).
  it('asks the worker for the message of each repository the review opened without one', async () => {
    const { messageWanted } = await reviewWith([rowOf('/tree', ''), rowOf('/tree/lib', '[app] '), rowOf('/tree/other', '[app] Fix')])
    expect(messageWanted).toHaveBeenCalledWith('worker', [expect.objectContaining({ root: '/tree' }), expect.objectContaining({ root: '/tree/lib' })])
  })

  // A preparation that found nothing to publish read no assembly; a change seen by the review prepares it fully.
  it('returns to the checks when the review finds a change its preparation did not see', async () => {
    const { messageWanted, write } = await reviewWith([rowOf('/tree', '')], false)
    expect(messageWanted).not.toHaveBeenCalled()
    const next = (write.mock.calls[0] as unknown as [string, (state: object) => object])[1]({ step: 'reviewing', review: {} })
    expect(next).toMatchObject({ phase: 'finishing', step: 'checking', review: undefined })
  })

  it('asks nothing when every repository has its message', async () => {
    const { messageWanted } = await reviewWith([rowOf('/tree', '[app] Fix the parser')])
    expect(messageWanted).not.toHaveBeenCalled()
  })

  it('does not auto-approve an empty review when an agent conflict decision dropped local changes (WS-CNF-02)', async () => {
    const h = await finishTestRecords({
      step: 'reviewing',
      hasWindow: true,
      preparation: { format: 1 as const, manifest: 'fixture', content: testAssembly().content,
        metadata: testAssembly().metadata, commands: testAssembly().content, checkedAt: 1, checks: 'none' as const, attempt: 0 },
    })
    const review: WorktreeReviewSnapshot = {
      version: 2, selection: [], hashes: {}, repositories: [],
      message: '', source: 'unknown', acknowledged: [], headMovedBy: 0,
      droppedDecisions: [{ path: 'a.txt', kind: 'text', by: 'merger', settledWith: 'take-incoming', saved: '/saved/a.txt' }],
    }
    const approve = vi.fn()
    const step = new ReviewStep(
      { now: () => 1, records: h.records, svn: {} as never, handoffs: { messageWanted: vi.fn(async () => {}) } as never },
      { write: vi.fn(async () => {}), wait: vi.fn(async () => {}) },
      { create: vi.fn(async () => ({ rows: [], review })), approve },
      { verifyRestored: vi.fn(async () => ({ verified: true, differences: [] })) },
    )
    await step.review('worker')
    expect(approve).not.toHaveBeenCalled()
  })

  it('does not auto-approve an empty corrective review (WS-LND-15, #54)', async () => {
    const h = await finishTestRecords({
      step: 'reviewing',
      corrective: true,
      hasWindow: true,
      preparation: { format: 1 as const, manifest: 'fixture', content: testAssembly().content,
        metadata: testAssembly().metadata, commands: testAssembly().content, checkedAt: 1, checks: 'none' as const, attempt: 0 },
    })
    const review: WorktreeReviewSnapshot = {
      version: 2, selection: [], hashes: {}, repositories: [],
      message: '', source: 'unknown', acknowledged: [], headMovedBy: 0,
    }
    const approve = vi.fn()
    const step = new ReviewStep(
      { now: () => 1, records: h.records, svn: {} as never, handoffs: { messageWanted: vi.fn(async () => {}) } as never },
      { write: vi.fn(async () => {}), wait: vi.fn(async () => {}) },
      { create: vi.fn(async () => ({ rows: [], review })), approve },
      { verifyRestored: vi.fn(async () => ({ verified: true, differences: [] })) },
    )
    await step.review('worker')
    expect(approve).not.toHaveBeenCalled()
  })

  it('attributes review paths changed by Fix with helper and conflict merger (WS-CHK-06, V12)', () => {
    const map = ReviewCandidates.changedByOf({
      execution: { helperChanged: ['a.test.ts', 'both.ts', 'outside.ts'] },
      syncConflictSet: {
        readAt: 1, baseRevision: 1, revision: 2, more: 0,
        entries: [
          { path: 'merged.ts', kind: 'text', shape: 'text-overlap', state: 'settled', options: ['merged'], by: 'merger', settledWith: 'merged', facts: {} },
          { path: 'both.ts', kind: 'text', shape: 'text-overlap', state: 'settled', options: ['merged'], by: 'merger', settledWith: 'merged', facts: {} },
          { path: 'worker.ts', kind: 'text', shape: 'text-overlap', state: 'settled', options: ['merged'], by: 'agent', settledWith: 'merged', facts: {} },
        ],
      },
    }, ['a.test.ts', 'both.ts', 'merged.ts', 'worker.ts', 'plain.ts'])
    expect(map).toEqual({ 'a.test.ts': 'helper', 'both.ts': 'helper', 'merged.ts': 'merger' })
  })

  it('writes pinned-external wait naming mount and pin revision when a selected external is pinned (WS-EXT-01, D29)', async () => {
    const root = resolve('/tree')
    const frontPath = resolve(root, 'front')
    const h = await finishTestRecords({
      step: 'reviewing',
      execution: { root, checks: [], checkCursor: 0, rootCursor: 0, evidence: [], requestedBy: 'window', startedAt: 1 },
      review: {
        version: 2,
        selection: ['front/app.ts'],
        hashes: { 'front/app.ts': 'node:1' },
        message: '[front] Edit',
        source: 'person-local',
        acknowledged: [],
        headMovedBy: 0,
      },
    })
    const writes: unknown[] = []
    const write = vi.fn(async (_id: string, fn: (state: any) => any) => {
      writes.push(fn(h.records.get('worker')!.worktreeLifecycle!))
    })
    const wait = vi.fn(async () => {})
    const step = new ReviewStep(
      {
        now: () => 1,
        records: h.records,
        svn: {
          reviewRoots: vi.fn(async () => ({
            ok: true as const,
            value: [
              { path: frontPath, own: 'front', pinned: true, pinRevision: 12, changed: [{ path: 'front/app.ts', kind: 'item' as const, conflict: false }] },
              { path: root, own: '', pinned: false, changed: [] },
            ],
          })),
        } as never,
        handoffs: { messageWanted: vi.fn(async () => {}) } as never,
      },
      { write, wait },
      { create: vi.fn(), approve: vi.fn() },
      { verifyRestored: vi.fn() },
    )
    await step.prepareRoots('worker')
    expect(wait).toHaveBeenCalledWith('worker', 'pinned-external', 'front is pinned at r12 and has your edits')
    expect(writes).toContainEqual(expect.objectContaining({
      execution: expect.objectContaining({
        pinnedExternal: { mount: 'front', pinRevision: 12, paths: ['front/app.ts'] },
      }),
    }))
  })
})
