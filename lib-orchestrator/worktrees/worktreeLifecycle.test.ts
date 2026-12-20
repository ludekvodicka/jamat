import { describe, expect, it, vi } from 'vitest'
import type { SessionRecord, SessionRecordSvnAction, SvnActionConflictSet } from '../sessionManager/worktreeSessionRecords'
import { SvnTextResolution } from '../svn/svnTextResolution'
import { SvnConflictFlow } from './conflicts/svnConflictFlow'
import type { WorktreeFinisher } from './finish/worktreeFinish.types'
import type { WorktreeLifecycleDeps } from './worktreeLifecycle.types'
import { WorktreeLifecycle } from './worktreeLifecycle'
import { WorktreeLifecycleMigration } from './worktreeLifecycleMigration'

const record = (overrides: Partial<SessionRecord> = {}): SessionRecord => ({
  sessionId: 'worker', kind: 'shell', title: 'worker', directory: { mode: 'default' }, binding: null,
  life: 'ended', createdAt: 1, endedAt: 2, exitReason: 'stopped',
  worktree: { kind: 'svn', worktreePath: 'C:/tree', repositoryRoot: 'C:/main', branch: 'url', baseCommit: 'r1' },
  ...overrides,
})

function harness(current: SessionRecord) {
  const finish = vi.fn<WorktreeFinisher['finish']>(async () => ({ ok: true as const, value: { actionId: 'action' } }))
  const finisher: WorktreeFinisher = { ownsChecks: current.worktree?.kind === 'svn', finish,
    discard: vi.fn(async () => ({ ok: true as const, value: undefined })),
    keep: vi.fn(async () => ({ ok: true as const, value: undefined })),
    choicesOf: () => ['keep', 'discard'],
  }
  const unavailable = () => Promise.resolve({ ok: false as const, code: 'not-found' as const, detail: 'unused' })
  const deps: WorktreeLifecycleDeps = {
    records: () => ({ get: () => current, list: () => [current] }),
    finishers: new Map([['git', { session: { setupPaths: async () => ({ ok: true as const, value: [] }), removeWithSession: async () => ({ ok: true as const, value: undefined }) }, load: async () => finisher, choices: finisher.choicesOf }], ['svn', { session: { setupPaths: async () => ({ ok: true as const, value: [] }), removeWithSession: async () => ({ ok: true as const, value: undefined }) }, load: async () => finisher, choices: finisher.choicesOf }]]),
    actions: async () => ({ resolveConflict: unavailable, solveWithAgent: unavailable, backToWork: unavailable, startUpdate: unavailable, noteVerdict: async () => true }),
    provision: { place: unavailable, create: unavailable, purgeReserved: unavailable },
    changed: vi.fn(), stop: vi.fn(async () => ({ ok: true as const, value: undefined })),
    awaitExit: async () => true, refresh: async () => {}, activityOf: () => null,
    checks: vi.fn(async () => ({ ok: true as const, value: { kind: 'none' as const } })),
    whileFinishing: (_id, work) => work(), requestCleanup: unavailable, remove: unavailable,
    mainCopyOf: unavailable, onQueue: (work) => work(), stepOf: () => null,
    workflowOf: () => null, actionsOf: () => ({ sections: [] }),
  }
  return { facade: new WorktreeLifecycle(deps), finisher, finish, deps }
}

describe('WorktreeLifecycle', () => {
  /** U19 (D16): conflict_decide settles by the merger only for the parent's live merger run, its hand-off terminal included. */
  it('settles a conflict_decide of the live merger task by the merger and names its override sides, and refuses another task', async () => {
    const entry = { path: 'src/a.ts', kind: 'text' as const, shape: 'text-overlap' as const, state: 'agent' as const, options: ['merged' as const], facts: {} }
    const current = record({ worktreeLifecycle: { version: 1, actionId: 'finish', phase: 'finishing', step: 'worker-resolving', outOfDate: 0, journal: [],
      syncConflictSet: { readAt: 1, revision: 2, baseRevision: 1, more: 0, entries: [entry] },
      execution: { root: 'C:/tree', requestedBy: 'window', startedAt: 1, checks: [], checkCursor: 0, rootCursor: 0, evidence: [], runId: 'm1',
        merger: { runId: 'm1', setAt: 1, startedAt: 1 } },
      facts: { worker: { liveness: 'alive', resumeFailures: 0 } } } })
    const h = harness(current)
    const actions = await h.deps.actions()
    const resolveConflict = vi.fn<typeof actions.resolveConflict>(async (_id, request) => {
      current.worktreeLifecycle!.syncConflictSet!.entries = [{ ...entry, state: 'settled', by: request.by, settledWith: request.option }]
      return { ok: true, value: { sessionId: 'worker', path: request.path, state: 'settled', left: 0 } }
    })
    h.deps.actions = async () => ({ ...actions, resolveConflict })
    const facade = new WorktreeLifecycle(h.deps)

    expect(await facade.resolveConflictAsRun('other', 'worker', { path: 'src/a.ts', option: 'merged' }))
      .toEqual({ ok: false, code: 'invalid-spec', detail: 'Task other is not the live merger of session worker' })
    expect(resolveConflict).not.toHaveBeenCalled()
    expect(await facade.resolveConflictAsRun('m1', 'worker', { path: 'src/a.ts', option: 'merged' })).toEqual({ ok: true, value: {
      sessionId: 'worker', path: 'src/a.ts', state: 'settled', left: 0,
      sides: [{ option: 'mine', label: 'Keep mine' }, { option: 'incoming', label: 'Take incoming' }] } })
    expect(resolveConflict).toHaveBeenCalledWith('worker', { path: 'src/a.ts', option: 'merged', confirm: false, requestedBy: 'cli', by: 'merger', mergerRunId: 'm1' })

    // An ended merger decides nothing more.
    current.worktreeLifecycle!.execution!.merger!.endedAt = 5
    expect(await facade.resolveConflictAsRun('m1', 'worker', { path: 'src/a.ts', option: 'merged' })).toMatchObject({ ok: false, code: 'invalid-spec' })
  })

  it('answers the Solve with agent helper terminal by id and title, passes a refusal on, and refuses an unreadable Finish', async () => {
    const h = harness(record())
    const actions = await h.deps.actions()
    const solveWithAgent = vi.fn<typeof actions.solveWithAgent>(async () => ({ ok: true, value: { sessionId: 'helper-1', title: 'Solve tree' } }))
    h.deps.actions = async () => ({ ...actions, solveWithAgent })
    const facade = new WorktreeLifecycle(h.deps)
    expect(await facade.solveWithAgent('worker')).toEqual({ ok: true, value: { sessionId: 'helper-1', tabTitle: 'Solve tree' } })
    expect(solveWithAgent).toHaveBeenCalledWith('worker')
    const refusal = { ok: false as const, code: 'invalid-spec' as const, detail: 'Launch failed' }
    solveWithAgent.mockResolvedValueOnce(refusal)
    expect(await facade.solveWithAgent('worker')).toEqual(refusal)
    const unreadable = harness(record({ worktreeLifecycle: { version: 1, actionId: null, phase: 'active', outOfDate: 0, journal: [],
      facts: { worker: { liveness: 'alive', resumeFailures: 0 } }, unreadable: 'The Finish state cannot be read' } }))
    unreadable.deps.actions = async () => ({ ...actions, solveWithAgent })
    expect(await new WorktreeLifecycle(unreadable.deps).solveWithAgent('worker')).toEqual({ ok: false, code: 'invalid-spec', detail: 'The Finish state cannot be read' })
    expect(solveWithAgent).toHaveBeenCalledTimes(2)
  })

  it('names no side of a property or tree decision, and passes an override only with a side a file has (U20)', async () => {
    expect(SvnConflictFlow.overrideSidesOf({ kind: 'property' })).toEqual([])
    expect(SvnConflictFlow.overrideSidesOf({ kind: 'tree' })).toEqual([])
    expect(SvnConflictFlow.overrideSidesOf({ kind: 'diverged' }).map((side) => side.option)).toEqual(['mine', 'incoming'])
    const h = harness(record())
    const actions = await h.deps.actions()
    const overrideConflict = vi.fn(async (_id: string, request: { path: string }) => ({ ok: true as const, value: { path: request.path } }))
    h.deps.actions = async () => ({ ...actions, overrideConflict })
    const facade = new WorktreeLifecycle(h.deps)
    expect(await facade.overrideConflict('worker', { runId: 'm1', path: 'src/a.ts', side: 'theirs' }))
      .toEqual({ ok: false, code: 'invalid-spec', detail: 'theirs is no side of a conflicted file' })
    expect(await facade.overrideConflict('worker', { runId: 'm1', path: 'src/a.ts', side: 'mine' })).toEqual({ ok: true, value: { path: 'src/a.ts' } })
    expect(overrideConflict).toHaveBeenCalledWith('worker', { runId: 'm1', path: 'src/a.ts', side: 'mine' })
  })

  it('prefers lifecycle Finish conflicts, then a later UPDATE over retained Finish evidence', async () => {
    const set = (path: string): SvnActionConflictSet => ({ readAt: 1, revision: 2, baseRevision: 1, more: 0,
      entries: [{ path, kind: 'text', shape: 'text-overlap', state: 'person', options: ['merged'], facts: {} }] })
    const current = record({ worktreeLifecycle: { version: 1, actionId: 'finish', phase: 'landed', outOfDate: 0, journal: [],
      syncConflictSet: set('current'), facts: { worker: { liveness: 'stopped', resumeFailures: 0 } } },
      svnAction: { actionId: 'stale', kind: 'finish', stage: 'fixing', root: 'C:/tree', requestedBy: 'window', startedAt: 1,
        checks: [], checkCursor: 0, rootCursor: 0, rounds: { incoming: 0, lock: 0, outOfDate: 0 }, evidence: [], conflictSet: set('stale') } })
    const h = harness(current)
    expect(await h.facade.conflictsOf('worker')).toMatchObject({ ok: true, value: { actionId: 'finish', entries: [{ path: 'current' }] } })
    current.svnAction = { ...current.svnAction!, kind: 'update-main', actionId: 'update', conflictSet: set('new-update') }
    expect(await h.facade.conflictsOf('worker')).toMatchObject({ ok: true, value: { actionId: 'update', entries: [{ path: 'new-update' }] } })
  })

  it('places the conflict paths of a main-copy UPDATE in its main copy, of anything else in the worktree, and refuses a session with neither (UA1-J08-2)', () => {
    const current = record()
    const h = harness(current)
    expect(h.facade.conflictRootOf('worker')).toEqual({ ok: true, value: { root: 'C:/tree', place: 'worktree' } })
    current.svnAction = { actionId: 'update', kind: 'update-main', stage: 'updating', root: 'C:/main', requestedBy: 'window', startedAt: 1,
      checks: [], checkCursor: 0, rootCursor: 0, rounds: { incoming: 0, lock: 0, outOfDate: 0 }, evidence: [] }
    delete current.worktree
    expect(h.facade.conflictRootOf('worker')).toEqual({ ok: true, value: { root: 'C:/main', place: 'main copy' } })
    delete current.svnAction
    expect(h.facade.conflictRootOf('worker')).toEqual({ ok: false, code: 'invalid-spec', detail: 'Session worker has no worktree' })
  })

  it.each(['window', 'cli', 'peer'] as const)('attributes %s conflict settlement to its trusted caller, and a run of the session to the merger', async (requestedBy) => {
    const current = record()
    const h = harness(current)
    const actions = await h.deps.actions()
    const resolveConflict = vi.fn<typeof actions.resolveConflict>(async () => ({ ok: false, code: 'not-found', detail: 'test' }))
    h.deps.actions = async () => ({ ...actions, resolveConflict })
    const facade = new WorktreeLifecycle(h.deps)
    await facade.resolveConflict('worker', { path: 'a', option: 'merged', confirm: false, requestedBy })
    expect(resolveConflict).toHaveBeenLastCalledWith('worker', expect.objectContaining({ by: requestedBy === 'window' ? 'person' : 'agent' }))
    current.scriptOf = { sessionId: 'parent', phase: 'after', scriptId: 'svn-merge', name: 'merger' }
    await facade.resolveConflict('helper', { path: 'a', option: 'merged', confirm: false, requestedBy })
    expect(resolveConflict).toHaveBeenLastCalledWith('parent', expect.objectContaining({ by: 'merger' }))
  })

  it('forwards mergerRunId from resolveConflictAsRun so the driver re-checks ownership inside the lease', async () => {
    const current = record({ worktreeLifecycle: { version: 1, actionId: 'finish', phase: 'finishing', step: 'worker-resolving', outOfDate: 0, journal: [],
      execution: { root: 'C:/tree', checks: [], checkCursor: 0, rootCursor: 0, evidence: [], requestedBy: 'window', startedAt: 1,
        runId: 'merger-1', merger: { runId: 'merger-1', setAt: 1, startedAt: 1 } },
      syncConflictSet: { readAt: 1, revision: 2, baseRevision: 1, more: 0,
        entries: [{ path: 'a.txt', kind: 'text', shape: 'text-overlap', state: 'agent', options: ['merged'], facts: {} }] },
      facts: { worker: { liveness: 'alive', resumeFailures: 0 } } } })
    const h = harness(current)
    const actions = await h.deps.actions()
    const resolveConflict = vi.fn<typeof actions.resolveConflict>(async () => ({ ok: false, code: 'invalid-spec', detail: 'Task merger-1 is not the live merger of session worker' }))
    h.deps.actions = async () => ({ ...actions, resolveConflict })
    const facade = new WorktreeLifecycle(h.deps)
    expect(await facade.resolveConflictAsRun('merger-1', 'worker', { path: 'a.txt', option: 'merged' }))
      .toEqual({ ok: false, code: 'invalid-spec', detail: 'Task merger-1 is not the live merger of session worker' })
    expect(resolveConflict).toHaveBeenCalledWith('worker', { path: 'a.txt', option: 'merged', confirm: false, requestedBy: 'cli', by: 'merger', mergerRunId: 'merger-1' })
  })

  it('settles several paths with one option after checking them all, and stops at the first refusal naming what it settled (F13)', async () => {
    const entry = (path: string, state: 'agent' | 'rule' | 'settled', options: ('merged' | 'take-incoming')[] = ['merged'], kind: 'text' | 'property' = 'text') =>
      ({ path, kind, shape: 'text-overlap' as const, state, options, facts: {} })
    const current = record({ worktreeLifecycle: { version: 1, actionId: 'finish', phase: 'finishing', step: 'worker-resolving', outOfDate: 0, journal: [],
      syncConflictSet: { readAt: 1, revision: 2, baseRevision: 1, more: 0, entries: [entry('a', 'agent'), entry('b', 'agent', ['merged', 'take-incoming']),
        entry('b', 'agent', ['take-incoming'], 'property'), entry('ruled', 'rule'), entry('done', 'settled')] },
      facts: { worker: { liveness: 'alive', resumeFailures: 0 } } } })
    const h = harness(current)
    const actions = await h.deps.actions()
    let left = 4
    const resolveConflict = vi.fn<typeof actions.resolveConflict>(async (_id, request) =>
      ({ ok: true, value: { sessionId: 'worker', path: request.path, state: 'settled', left: --left } }))
    h.deps.actions = async () => ({ ...actions, resolveConflict })
    const facade = new WorktreeLifecycle(h.deps)

    expect(await facade.resolveConflicts('worker', { paths: 'all', option: 'merged', requestedBy: 'cli' }))
      .toMatchObject({ ok: false, code: 'invalid-spec', detail: expect.stringContaining('"b"') })
    expect(await facade.resolveConflicts('worker', { paths: ['a', 'done'], option: 'merged', requestedBy: 'cli' }))
      .toMatchObject({ ok: false, code: 'invalid-spec', detail: expect.stringContaining('"done"') })
    expect(await facade.resolveConflicts('worker', { paths: ['a', 'b'], option: 'merged', requestedBy: 'cli' }))
      .toMatchObject({ ok: false, code: 'invalid-spec', detail: expect.stringContaining('two open conflicts') })
    expect(await facade.resolveConflicts('worker', { paths: ['a', 'a'], option: 'merged', requestedBy: 'cli' })).toMatchObject({ ok: false, code: 'invalid-spec' })
    expect(resolveConflict).not.toHaveBeenCalled()

    expect(await facade.resolveConflicts('worker', { paths: ['a', 'b'], kind: 'text', option: 'merged', requestedBy: 'cli' })).toEqual({ ok: true,
      value: { sessionId: 'worker', settled: [{ path: 'a', kind: 'text', state: 'settled' }, { path: 'b', kind: 'text', state: 'settled' }], left: 2 } })
    expect(resolveConflict.mock.calls.map(([id, request]) => [id, request.path, request.kind, request.option, request.by]))
      .toEqual([['worker', 'a', 'text', 'merged', 'agent'], ['worker', 'b', 'text', 'merged', 'agent']])

    resolveConflict.mockClear()
    current.worktreeLifecycle!.syncConflictSet!.entries = [entry('a', 'agent'), entry('c', 'agent'), entry('ruled', 'rule')]
    resolveConflict.mockImplementationOnce(async (_id, request) => ({ ok: true, value: { sessionId: 'worker', path: request.path, state: 'settled', left: 1 } }))
      .mockImplementationOnce(async () => ({ ok: false, code: 'person-only', detail: 'only the person can choose it' }))
    expect(await facade.resolveConflicts('worker', { paths: 'all', option: 'merged', requestedBy: 'cli' })).toEqual({ ok: false, code: 'person-only',
      detail: 'Settled "a", then stopped at "c": only the person can choose it' })
    expect(resolveConflict.mock.calls.map(([, request]) => request.path)).toEqual(['a', 'c'])
  })

  it('forwards confirm to each resolveConflict, and Keep mine settles through SvnConflictFlow from the window and from the CLI of an agent (D15, 2026-12-04)', async () => {
    const conflictEntry = (path: string) => ({ path, kind: 'text' as const, shape: 'text-overlap' as const, state: 'person' as const,
      options: ['merged', 'take-incoming', 'keep-mine'] as ('merged' | 'take-incoming' | 'keep-mine')[], facts: {} })
    const makeCurrent = () => record({
      svnAction: { actionId: 'finish', kind: 'finish', stage: 'updating', root: 'C:/tree', baseRevision: 1, requestedBy: 'window', startedAt: 1,
        needs: { kind: 'conflict', reason: '2 conflicts need you', at: 2 }, checks: [], checkCursor: 0, rootCursor: 0,
        rounds: { incoming: 0, lock: 0, outOfDate: 0 }, evidence: [],
        conflictSet: { readAt: 1, revision: 2, baseRevision: 1, more: 0, entries: [conflictEntry('a.ts'), conflictEntry('b.ts')] } },
    })

    const spyCurrent = makeCurrent()
    const spyH = harness(spyCurrent)
    const spyActions = await spyH.deps.actions()
    let left = 2
    const resolveConflict = vi.fn<typeof spyActions.resolveConflict>(async (_id, request) =>
      ({ ok: true, value: { sessionId: 'worker', path: request.path, state: 'settled', left: --left } }))
    spyH.deps.actions = async () => ({ ...spyActions, resolveConflict })
    const spyFacade = new WorktreeLifecycle(spyH.deps)

    await spyFacade.resolveConflicts('worker', { paths: ['a.ts', 'b.ts'], kind: 'text', option: 'keep-mine', confirm: true, requestedBy: 'window' })
    expect(resolveConflict.mock.calls.map(([, request]) => [request.path, request.confirm])).toEqual([['a.ts', true], ['b.ts', true]])
    resolveConflict.mockClear()
    await spyFacade.resolveConflicts('worker', { paths: ['a.ts', 'b.ts'], kind: 'text', option: 'take-incoming', requestedBy: 'window' })
    expect(resolveConflict.mock.calls.map(([, request]) => [request.path, request.confirm])).toEqual([['a.ts', false], ['b.ts', false]])

    const flow = new SvnConflictFlow({
      svn: {
        conflictSet: async () => ({ ok: true, value: { revision: 2, facts: [], rows: [] } }),
        logOf: async () => ({ ok: true, value: [] }),
        changes: async () => ({ ok: true, value: [] }),
        hashes: async () => ({ ok: true, value: {} }),
        baseAbove: async () => ({ ok: true, value: null }),
      },
      handover: { writeHandover: async () => true, readHandover: async () => null },
      briefs: { mergeBriefPathOf: () => 'L:/brief.md', writeMergeBrief: async () => ({ ok: true, bytes: 0 }) },
      resolutions: {
        recoveredChoice: SvnTextResolution.recoveredChoice,
        recoverLocked: async () => ({ ok: true, value: undefined }),
        apply: async (input) => { await input.onStep({ option: input.option, done: 1 }, []); return { ok: true, value: undefined } },
      },
      savedDirectoryOf: (actionId) => `R:/results/${actionId}/saved`,
      withMarkers: async () => [],
      now: () => 10,
    })
    const wireFlow = (current: SessionRecord): WorktreeLifecycle => {
      const h = harness(current)
      const actionsPromise = h.deps.actions()
      h.deps.actions = async () => ({
        ...await actionsPromise,
        resolveConflict: async (_id, request) => {
          const action = current.svnAction as SessionRecordSvnAction
          const result = await flow.resolve(action, request, async () => undefined)
          if (!result.ok) return result
          current.svnAction = result.value.action
          return { ok: true, value: { sessionId: current.sessionId, path: request.path, state: result.value.state, left: result.value.left } }
        },
      })
      return new WorktreeLifecycle(h.deps)
    }

    const cliFacade = wireFlow(makeCurrent())
    expect(await cliFacade.resolveConflicts('worker', { paths: ['a.ts', 'b.ts'], kind: 'text', option: 'keep-mine', requestedBy: 'cli' }))
      .toMatchObject({ ok: true, value: { left: 0 } })

    const windowFacade = wireFlow(makeCurrent())
    expect(await windowFacade.resolveConflicts('worker', { paths: ['a.ts', 'b.ts'], kind: 'text', option: 'keep-mine', confirm: true, requestedBy: 'window' }))
      .toEqual({ ok: true, value: { sessionId: 'worker', settled: [
        { path: 'a.ts', kind: 'text', state: 'settled' },
        { path: 'b.ts', kind: 'text', state: 'settled' },
      ], left: 0 } })
  })

  it.each(['keep', 'discard'] as const)('routes migrated Git %s once without SVN control reads', async (choice) => {
    const current = record()
    current.worktree!.kind = 'git'
    current.worktreeLifecycle = WorktreeLifecycleMigration.fromOld(current)!
    const h = harness(current)
    h.deps.dirty = vi.fn(async () => { throw new Error('SVN read on Git') })
    h.deps.withControl = vi.fn(async () => { throw new Error('SVN lease on Git') })
    const facade = new WorktreeLifecycle(h.deps)
    expect((await facade.press('worker', { choice, requestedBy: 'window' })).ok).toBe(true)
    expect(h.finisher[choice]).toHaveBeenCalledOnce()
    expect(h.deps.dirty).not.toHaveBeenCalled()
    expect(h.deps.withControl).not.toHaveBeenCalled()
  })
  // A dirty agent Discard reaches the driver, which records it as a request for the person.
  it.each([false, true])('hands an agent Discard to the finisher, clean or as a request (dirty=%s)', async (dirty) => {
    const current = record({ worktreeLifecycle: { version: 1, actionId: null, phase: 'active', outOfDate: 0,
      journal: [], facts: { worker: { liveness: 'alive', resumeFailures: 0 } } } })
    const h = harness(current)
    h.deps.dirty = async () => dirty
    h.deps.withControl = async (_record, work) => work()
    const result = await new WorktreeLifecycle(h.deps).press('worker', { choice: 'discard', requestedBy: 'cli' })
    expect(result.ok).toBe(true)
    expect(h.finish).toHaveBeenCalledOnce()
  })

  it.each(['cli', 'peer'] as const)('refuses %s agent Keep and Discard while the person owns a dirty Finish', async (requestedBy) => {
    const current = record({ worktreeLifecycle: { version: 1, actionId: 'action', phase: 'finishing', step: 'worker-resolving', owner: 'person', ownerSince: 1,
      outOfDate: 0, journal: [], facts: { worker: { liveness: 'alive', resumeFailures: 0 } } } })
    const h = harness(current)
    h.deps.dirty = async () => true
    expect(await new WorktreeLifecycle(h.deps).press('worker', { choice: 'keep', requestedBy }))
      .toMatchObject({ ok: false, code: 'person-only', detail: expect.stringContaining('The person holds this Finish since') })
    expect(await new WorktreeLifecycle(h.deps).press('worker', { choice: 'discard', requestedBy }))
      .toMatchObject({ ok: false, code: 'person-only', detail: expect.stringContaining('The person holds this Finish since') })
    expect(h.finish).not.toHaveBeenCalled()
  })
  it.each(['svn', 'git'] as const)('routes a %s press through its registered finisher', async (kind) => {
    const current = record(); current.worktree!.kind = kind
    const h = harness(current)
    expect((await h.facade.press('worker', { choice: 'commit', requestedBy: 'window' })).ok).toBe(true)
    expect(h.finish).toHaveBeenCalledWith('worker', { choice: 'commit', requestedBy: 'window' })
    expect(h.deps.checks).toHaveBeenCalledTimes(kind === 'git' ? 1 : 0)
  })

  it('keeps a Git worktree through its registered contract', async () => {
    const current = record(); current.worktree!.kind = 'git'; const h = harness(current)
    await h.facade.press('worker', { choice: 'keep', requestedBy: 'window' })
    expect(h.finisher.keep).toHaveBeenCalledWith('worker')
    expect(h.finish).not.toHaveBeenCalled()
  })

  it('retains the old cleanup pacing and held-action decisions', () => {
    const clean = record({ worktreeCleanup: { phase: 'pending', trigger: 'requested', requestedAt: 1, attempts: 0 } })
    const action = record({ sessionId: 'action', svnAction: { actionId: 'a', kind: 'finish', stage: 'evidence', root: 'C:/tree', startedAt: 1, stageAt: 1, checks: [], checkCursor: 0, rootCursor: 0, rounds: { incoming: 0, lock: 0, outOfDate: 0 }, evidence: [], requestedBy: 'window' } })
    expect(WorktreeLifecycle.due([clean, action], 60_000, 0, new Set())).toEqual([
      { kind: 'clean-worktree', sessionId: 'worker' }, { kind: 'svn-action-due', sessionId: 'action' },
    ])
    expect(WorktreeLifecycle.due([clean, action], 10, 0, new Set(['action']))).toEqual([])
  })

  it('stops a Git merge resolver that still runs after twenty minutes, and nothing earlier', () => {
    const current = record({ worktreeMerge: { phase: 'resolving', startedAt: 1, resolveSessionId: 'resolver' } })
    current.worktree!.kind = 'git'
    const resolver = record({ sessionId: 'resolver', life: 'live', createdAt: 1000 })
    delete resolver.worktree
    expect(WorktreeLifecycle.due([current, resolver], 1000 + 20 * 60_000 - 1, 0, new Set())).toEqual([])
    expect(WorktreeLifecycle.due([current, resolver], 1000 + 20 * 60_000, 0, new Set())).toEqual([{ kind: 'stop-script-run', runId: 'resolver' }])
    expect(WorktreeLifecycle.due([{ ...current, worktreeMerge: { ...current.worktreeMerge!, failure: 'stopped' } }, resolver], 1000 + 20 * 60_000, 0, new Set())).toEqual([])
  })

  it('composes the existing CLI worktree state', async () => {
    const current = record({ worktreeLifecycle: { version: 12, actionId: 'a', phase: 'finishing', step: 'committing', outOfDate: 0,
      journal: [], facts: { worker: { liveness: 'alive', resumeFailures: 0 } } } })
    const h = harness(current)
    const result = await h.facade.infoOf('worker')
    expect(result).toMatchObject({ ok: true as const, value: { worktreeView: { summary: 'finishing/committing v12', version: 12 }, sessionId: 'worker', worktree: { kind: 'svn', url: 'url', baseRevision: 1 }, action: null, cleanup: null, workflow: null } })
  })

  it('defers Git prepare acceptance across live-session stop and checks refusals so Changes stays open until finish can proceed (D15)', async () => {
    const current = record({ life: 'live', worktreeMerge: { phase: 'base-merging', startedAt: 1, changes: true } })
    current.worktree!.kind = 'git'
    const h = harness(current)
    let activity: 'working' | 'idle' = 'working'
    let exited = false
    let refreshEnds = false
    let checkGate: { kind: 'none' } | { kind: 'refused'; result: { ok: false; code: 'setup-not-acknowledged'; detail: string } } = { kind: 'none' }
    const accept = vi.fn(async () => ({ ok: true as const, value: undefined }))
    h.finisher.prepare = vi.fn(async () => ({ ok: true as const, value: { ready: true, accept } }))
    h.deps.activityOf = () => activity
    h.deps.awaitExit = async () => exited
    h.deps.refresh = async () => { if (refreshEnds) current.life = 'ended' }
    h.deps.checks = vi.fn(async () => ({ ok: true as const, value: checkGate }))
    const facade = new WorktreeLifecycle(h.deps)
    const press = { choice: 'commit' as const, requestedBy: 'window' as const, selection: [] as string[], message: '' }

    // 1. Working session refuses without clearing Changes.
    expect(await facade.finish(current, undefined, press)).toMatchObject({ ok: false, code: 'session-working' })
    expect(h.finisher.prepare).toHaveBeenLastCalledWith('worker', press, { deferAccept: true })
    expect(accept).not.toHaveBeenCalled()
    expect(h.finish).not.toHaveBeenCalled()

    // 2. Stop timeout refuses without clearing Changes.
    activity = 'idle'
    expect(await facade.finish(current, undefined, press)).toMatchObject({ ok: false, code: 'live-refused', detail: expect.stringContaining('still stopping') })
    expect(accept).not.toHaveBeenCalled()

    // 3. Session still live after refresh refuses without clearing Changes.
    exited = true
    expect(await facade.finish(current, undefined, press)).toEqual({ ok: false, code: 'live-refused', detail: 'This session is still running; stop it first' })
    expect(accept).not.toHaveBeenCalled()

    // 4. Checks refusal (e.g. setup-not-acknowledged) refuses without clearing Changes.
    refreshEnds = true
    checkGate = { kind: 'refused', result: { ok: false, code: 'setup-not-acknowledged', detail: 'Agree first' } }
    expect(await facade.finish(current, undefined, press)).toEqual({ ok: false, code: 'setup-not-acknowledged', detail: 'Agree first' })
    expect(accept).not.toHaveBeenCalled()

    // 5. Once ended and checks pass, accept() runs before finisher.finish().
    checkGate = { kind: 'none' }
    expect(await facade.finish(current, undefined, press)).toEqual({ ok: true, value: undefined })
    expect(accept).toHaveBeenCalledOnce()
    expect(h.finish).toHaveBeenCalledWith('worker', press)
  })

  it('delegates previewStart to provisionPort when present and returns undefined otherwise', async () => {
    const h = harness(record())
    expect(await h.facade.previewStart('C:/main')).toBeUndefined()

    const start = { revision: 42, uncommitted: ['.aidocs/plans/p.md'], uncommittedMore: 0, checkoutBytes: 2_500_000 }
    const previewStart = vi.fn(async () => start)
    h.deps.provision = { ...h.deps.provision, previewStart }
    const facade = new WorktreeLifecycle(h.deps)
    expect(await facade.previewStart('C:/main')).toEqual(start)
    expect(previewStart).toHaveBeenCalledWith('C:/main')
  })
})
