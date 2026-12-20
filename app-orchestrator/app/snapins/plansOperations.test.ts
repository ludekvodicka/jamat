import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { SessionInfo, WorktreeResultDto } from '../../../lib-orchestrator/sessionManager/sessionManagerApi.types'
import { BuiltInSnapins, type PlanWatchesPort } from '../../../lib-orchestrator/snapins/builtInSnapinsView'
import type { AttemptRecord } from '../../../lib-orchestrator/snapins/shared/snapinContract'
import type { PlanFileAttempt } from '../../../lib-orchestrator/snapins/snapinsManager'
import type { CommitActionRunRow } from '../../../lib-orchestrator/versioning/commitActions'
import { RegistryBench } from '../remoteControl/fixtures/registryBench'
import { PlansOperations, type PlansOperationsDeps } from './plansOperations'

const project = resolve('Q:/Apps/One')
const planFile = resolve('Q:/Apps/One/.aidocs/plans/2026-12-09-002e-plan.md')
const tempDirs: string[] = []

function makeWatches(now = () => 1_000): PlanWatchesPort {
  const dir = mkdtempSync(resolve(tmpdir(), 'plans-ops-watches-'))
  tempDirs.push(dir)
  return BuiltInSnapins.planWatches(dir, { now, report: vi.fn() })
}

function makeProjectFile(): { projectPath: string; filePath: string } {
  const projectPath = realpathSync(mkdtempSync(resolve(tmpdir(), 'plans-ops-project-')))
  tempDirs.push(projectPath)
  const plansDir = join(projectPath, '.aidocs', 'plans')
  mkdirSync(plansDir, { recursive: true })
  const filePath = join(plansDir, '2026-12-09-002e-plan.md')
  writeFileSync(filePath, '# Plan\n', 'utf8')
  return { projectPath, filePath }
}

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

function recordOf(overrides: Partial<AttemptRecord> = {}): AttemptRecord {
  return {
    attemptId: 'a1', itemKey: 'k1', title: 'H1', group: 'One', mode: 'wt', projectDirectory: project, agentId: 'claude',
    phase: 'working', createdAt: 100, appliedThrough: 0, leaseHeld: false,
    items: { path: planFile, set: ['U1', 'U2'], delivered: [], applied: [] },
    ...overrides,
  }
}

function makeDeps(overrides: Partial<PlansOperationsDeps> = {}): PlansOperationsDeps {
  return {
    opener: { open: vi.fn() },
    progress: () => [],
    attempts: () => [],
    sources: { sourceOf: async () => null },
    worktreeResults: async () => ({ ok: true, value: { results: [] } }),
    commitRuns: () => [],
    projects: async () => [{ projectPath: project }],
    watches: makeWatches(),
    sessions: () => [],
    ...overrides,
  }
}

describe('PlansOperations', () => {
  it('registers plans.open as a write and passes the request to the opener', async () => {
    const open = vi.fn(async () => ({ ok: true as const, value: { sessionId: 's1', title: '281-p261208-003e - X', worktree: null,
      kind: 'plan' as const, path: 'Q:/p.md', items: ['U1'] } }))
    const bench = new RegistryBench()
    new PlansOperations(makeDeps({ opener: { open } })).register(bench.registry)
    expect(bench.registry.isWrite('plans.open')).toBe(true)
    expect(await bench.call('plans.open', { kind: 'plan', path: 'Q:/p.md', title: 'X', items: ['U1'], isolation: 'wc', caller: 's0', parentSessionId: 's0' }))
      .toMatchObject({ ok: true, value: { sessionId: 's1' } })
    expect(open).toHaveBeenCalledWith({ kind: 'plan', path: 'Q:/p.md', title: 'X', items: ['U1'], isolation: 'wc', caller: 's0', parentSessionId: 's0' })
    open.mockResolvedValueOnce({ ok: false, code: 'overlap', detail: 'held', sessionId: 's9' } as never)
    expect(await bench.call('plans.open', { kind: 'plan', path: 'Q:/p.md', title: 'X' }))
      .toMatchObject({ ok: false, error: { data: { sourceCode: 'overlap', sessionId: 's9' } } })
    expect(await bench.call('plans.open', { kind: 'ticket', path: 'Q:/p.md', title: 'X' })).toMatchObject({ ok: false })
  })

  it('answers plans.progress as applied over the union of stored items per file, keyed like the source row, and no count without items', async () => {
    const bench = new RegistryBench()
    new PlansOperations(makeDeps({
      progress: () => [{ path: 'Q:/Apps/.aidocs/plans/X.md', applied: 1, total: 3 }, { path: 'Q:/t.md', applied: 0, total: 0 }],
    })).register(bench.registry)
    expect(bench.registry.isWrite('plans.progress')).toBe(false)
    expect(await bench.call('plans.progress')).toEqual({ ok: true, value: { plans: [{ key: 'source:q:/apps/.aidocs/plans/x.md', closed: 1, total: 3 }] } })
  })

  it('answers plans.attempts for a settled WT attempt with revisions, applied items and after-commit state', async () => {
    const row: PlanFileAttempt = {
      source: 'plans',
      record: recordOf({
        attemptId: 'a1', sessionId: 's1', phase: 'completed', completedAt: 500, trail: 'Q:/trail',
        items: { path: planFile, set: ['U1', 'U2'], delivered: ['U1'], applied: ['U1'] },
      }),
      session: undefined,
      holds: false,
    }
    const wtResult = { tag: 'a1', result: 'committed', at: 450, mainUpdating: false, lines: [],
      revisions: [{ repository: 'http://svn/One', revision: 1234, label: 'main' }] } as unknown as WorktreeResultDto
    const run: CommitActionRunRow = {
      runId: 'r1', root: project, revisions: ['1234'], at: 460,
      actions: [{ id: 'apply-items', kind: 'afterCommit.command', title: 'Apply items', state: 'done' }],
    }
    const bench = new RegistryBench()
    new PlansOperations(makeDeps({
      attempts: () => [row],
      sources: { sourceOf: async () => ({ number: 'p261209-002e.H1', label: 'H1' }) },
      worktreeResults: async () => ({ ok: true, value: { results: [wtResult] } }),
      commitRuns: () => [run],
    })).register(bench.registry)
    expect(bench.registry.isWrite('plans.attempts')).toBe(false)
    expect(await bench.call('plans.attempts', { path: planFile })).toEqual({
      ok: true,
      value: {
        path: planFile,
        watch: null,
        attempts: [{
          attemptId: 'a1', source: 'plans', sessionId: 's1', title: 'H1', number: 'p261209-002e.H1', label: 'H1',
          mode: 'wt', phase: 'settled', result: 'published', blocked: null, revisions: ['1234'], mainUpdating: false,
          items: { set: ['U1', 'U2'], delivered: ['U1'], applied: ['U1'] },
          afterCommit: 'done', afterCommitDetail: null, tickets: [], trail: 'Q:/trail', detail: null,
          createdAt: 100, settledAt: 500,
        }],
      },
    })
  })

  it('reports live WT working, review, kept, finish-failed, blocked, discarded and ticket attempts accurately', async () => {
    const makeSession = (sessionId: string, title: string, phase: NonNullable<SessionInfo['worktreeView']>['phase']): SessionInfo =>
      ({ sessionId, title, life: 'live', worktreeView: { phase } }) as SessionInfo
    const rows: PlanFileAttempt[] = [
      { source: 'plans', holds: true, session: makeSession('s1', '010-p261209-002e.H1 - W', 'active'),
        record: recordOf({ attemptId: 'a1', sessionId: 's1', phase: 'working', createdAt: 10 }) },
      { source: 'plans', holds: true, session: makeSession('s2', '011-p261209-002e.H2 - R', 'active'),
        record: recordOf({ attemptId: 'a2', sessionId: 's2', phase: 'review', createdAt: 20, outcome: { kind: 'ready', detail: 'ready for finish', at: 25 } }) },
      { source: 'plans', holds: true, session: makeSession('s3', '012-p261209-002e.H3 - K', 'kept'),
        record: recordOf({ attemptId: 'a3', sessionId: 's3', phase: 'review', createdAt: 30 }) },
      { source: 'plans', holds: true, session: makeSession('s4', '013-p261209-002e.H4 - B', 'active'),
        record: recordOf({ attemptId: 'a4', sessionId: 's4', phase: 'blocked', createdAt: 40, outcome: { kind: 'blocked', detail: 'needs decision', at: 45 } }) },
      { source: 'plans', holds: false, session: undefined,
        record: recordOf({ attemptId: 'a5', sessionId: 's5', phase: 'ended', endedReason: 'discarded', endedAt: 55, createdAt: 50 }) },
      { source: 'tickets', holds: true, session: makeSession('s6', '014-i42 - Ticket', 'active'),
        record: recordOf({ attemptId: 'a6', sessionId: 's6', title: '014-i42 - Ticket', phase: 'working', createdAt: 60 }) },
    ]
    const bench = new RegistryBench()
    new PlansOperations(makeDeps({
      attempts: () => rows,
      worktreeResults: async (filter) => ({
        ok: true,
        value: {
          results: filter.tag === 'a5'
            ? [{ tag: 'a5', result: 'discarded', at: 54, mainUpdating: false, lines: [], revisions: [] } as unknown as WorktreeResultDto]
            : [],
        },
      }),
    })).register(bench.registry)
    const answer = await bench.call('plans.attempts', { path: planFile })
    expect(answer).toMatchObject({
      ok: true,
      value: {
        attempts: [
          { attemptId: 'a1', phase: 'working', result: null, blocked: null },
          { attemptId: 'a2', phase: 'review', result: null, detail: 'ready for finish' },
          { attemptId: 'a3', phase: 'kept', result: null },
          { attemptId: 'a4', phase: 'working', blocked: 'needs decision', detail: 'needs decision' },
          { attemptId: 'a5', phase: 'settled', result: 'discarded', settledAt: 55 },
          { attemptId: 'a6', source: 'tickets', number: 'i42', phase: 'working' },
        ],
      },
    })
  })

  it('answers an empty list for an untouched catalog file and refuses outside-catalog', async () => {
    const bench = new RegistryBench()
    new PlansOperations(makeDeps()).register(bench.registry)
    expect(await bench.call('plans.attempts', { path: planFile })).toEqual({ ok: true, value: { path: planFile, watch: null, attempts: [] } })
    expect(await bench.call('plans.attempts', { path: resolve('Q:/Outside/other.md') }))
      .toMatchObject({ ok: false, error: { data: { sourceCode: 'outside-catalog' } } })
  })

  it('registers, replaces, exposes in attempts and clears a plan file watch', async () => {
    const { projectPath, filePath } = makeProjectFile()
    const watches = makeWatches(() => 5_000)
    const sessions = [
      { sessionId: 's1', kind: 'agent' as const, title: 'Coord 1' },
      { sessionId: 's2', kind: 'agent' as const, title: 'Coord 2' },
      { sessionId: 'sh', kind: 'shell' as const, title: 'Shell' },
    ]
    const bench = new RegistryBench()
    new PlansOperations(makeDeps({ watches, projects: async () => [{ projectPath }], sessions: () => sessions })).register(bench.registry)
    expect(bench.registry.isWrite('plans.watch')).toBe(true)

    expect(await bench.call('plans.watch', { path: filePath, sessionId: 's1', text: '/pp:work plan' })).toEqual({
      ok: true,
      value: {
        path: filePath,
        watch: { sessionId: 's1', title: 'Coord 1', text: '/pp:work plan', onPhases: [], since: 5_000, pending: 0, expired: 0 },
        replaced: null,
      },
    })
    watches.addEvent(filePath, 'a1:released', 5_100)
    expect(await bench.call('plans.watch', { path: filePath, sessionId: 's2', text: '/pp:work plan 2' })).toEqual({
      ok: true,
      value: {
        path: filePath,
        watch: { sessionId: 's2', title: 'Coord 2', text: '/pp:work plan 2', onPhases: [], since: 5_000, pending: 1, expired: 0 },
        replaced: { sessionId: 's1', title: 'Coord 1' },
      },
    })
    expect(await bench.call('plans.attempts', { path: filePath })).toMatchObject({
      ok: true,
      value: { watch: { sessionId: 's2', title: 'Coord 2', text: '/pp:work plan 2', onPhases: [], pending: 1, expired: 0 } },
    })
    expect(await bench.call('plans.watch', { path: filePath, clear: true })).toEqual({
      ok: true,
      value: { path: filePath, watch: null, replaced: { sessionId: 's2', title: 'Coord 2' } },
    })
    expect(await bench.call('plans.watch', { path: filePath, clear: true })).toEqual({
      ok: true,
      value: { path: filePath, watch: null, replaced: null },
    })

    for (const bad of [
      { path: filePath, sessionId: 's1', text: 'line1\nline2' },
      { path: filePath, sessionId: 's1', text: 'x'.repeat(801) },
      { path: filePath, sessionId: 'sh', text: 'wake' },
      { path: filePath, sessionId: 'missing', text: 'wake' },
      { path: filePath, sessionId: 's1' },
      { path: filePath, clear: true, sessionId: 's1', text: 'wake' },
      { path: filePath, clear: true, onPhases: ['review'] },
      { path: filePath, sessionId: 's1', text: 'wake', onPhases: ['working'] },
      { path: filePath, sessionId: 's1', text: 'wake', onPhases: ['review', 'waiting', 'blocked', 'review'] },
    ])
      expect(await bench.call('plans.watch', bad)).toMatchObject({ ok: false })
  })

  it('refuses plans.watch on a missing file or directory with not-a-file, while keeping --clear working for deleted files', async () => {
    const { projectPath, filePath } = makeProjectFile()
    const missingFile = join(projectPath, '.aidocs', 'plans', 'missing.md')
    const watches = makeWatches(() => 5_500)
    const bench = new RegistryBench()
    new PlansOperations(makeDeps({
      watches,
      projects: async () => [{ projectPath }],
      sessions: () => [{ sessionId: 's1', kind: 'agent', title: 'Coord 1' }],
    })).register(bench.registry)

    expect(await bench.call('plans.watch', { path: missingFile, sessionId: 's1', text: 'wake' })).toMatchObject({
      ok: false,
      error: { code: 'operation-failed', data: { sourceCode: 'not-a-file' } },
    })
    expect(await bench.call('plans.watch', { path: join(projectPath, '.aidocs', 'plans'), sessionId: 's1', text: 'wake' })).toMatchObject({
      ok: false,
      error: { code: 'operation-failed', data: { sourceCode: 'not-a-file' } },
    })
    expect(watches.all()).toEqual([])

    // Set a watch on an existing file, delete the file, then clear the watch cleanly.
    expect(await bench.call('plans.watch', { path: filePath, sessionId: 's1', text: 'wake' })).toMatchObject({ ok: true })
    rmSync(filePath)
    expect(await bench.call('plans.watch', { path: filePath, clear: true })).toEqual({
      ok: true,
      value: { path: filePath, watch: null, replaced: { sessionId: 's1', title: 'Coord 1' } },
    })
    expect(watches.all()).toEqual([])
  })

  it('stores and exposes onPhases, seeds seenPhases from active attempts, and advertises onPhases in the catalog schema', async () => {
    const { projectPath, filePath } = makeProjectFile()
    const watches = makeWatches(() => 6_000)
    const row: PlanFileAttempt = {
      source: 'plans',
      record: recordOf({ attemptId: 'a1', sessionId: 's1', phase: 'review', items: { path: filePath, set: ['U1'], delivered: [], applied: [] } }),
      session: undefined,
      holds: true,
    }
    const bench = new RegistryBench()
    new PlansOperations(makeDeps({
      watches,
      projects: async () => [{ projectPath }],
      attempts: () => [row],
      sessions: () => [{ sessionId: 's1', kind: 'agent', title: 'Origin' }],
    })).register(bench.registry)

    const schema = bench.registry.catalog().find((entry) => entry.name === 'plans.watch')?.inputSchema as
      { properties?: Record<string, unknown> } | undefined
    expect(schema?.properties).toHaveProperty('onPhases')

    expect(await bench.call('plans.watch', {
      path: filePath,
      sessionId: 's1',
      text: 'check review',
      onPhases: ['review', 'waiting', 'review'],
    })).toEqual({
      ok: true,
      value: {
        path: filePath,
        watch: { sessionId: 's1', title: 'Origin', text: 'check review', onPhases: ['review', 'waiting'], since: 6_000, pending: 0, expired: 0 },
        replaced: null,
      },
    })
    expect(watches.get(filePath)?.seenPhases).toEqual({ a1: 'review' })
    expect(await bench.call('plans.attempts', { path: filePath })).toMatchObject({
      ok: true,
      value: { watch: { sessionId: 's1', onPhases: ['review', 'waiting'] } },
    })
  })

  it('passes tickets on plans.open and reports per-ticket close state in plans.attempts', async () => {
    const open = vi.fn(async () => ({ ok: true as const, value: { sessionId: 's1', title: 'H1', worktree: null,
      kind: 'plan' as const, path: planFile, items: ['U1', 'U2'] } }))
    const row: PlanFileAttempt = {
      source: 'plans',
      record: recordOf({ attemptId: 'a1', sessionId: 's1', phase: 'completed', completedAt: 500,
        items: { path: planFile, set: ['U1', 'U2'], delivered: ['U1'], applied: ['U1'] } }),
      session: undefined,
      holds: false,
    }
    const run: CommitActionRunRow = {
      runId: 'r1', root: project, revisions: ['1234'], at: 460,
      actions: [
        { id: 'apply-items', kind: 'afterCommit.command', title: 'Apply items', state: 'done' },
        { id: 'ticket-close:ai/Plugins#21', kind: 'ticket.close', title: 'Close ai/Plugins#21', state: 'done' },
        { id: 'ticket-close:ai/Plugins#22', kind: 'ticket.close', title: 'Close ai/Plugins#22', state: 'skipped', detail: 'left open: U2 not applied' },
      ],
    }
    const bench = new RegistryBench()
    new PlansOperations(makeDeps({
      opener: { open },
      attempts: () => [row],
      sources: { sourceOf: async () => ({ number: 'p261209-002e.H1', label: 'H1',
        tickets: [{ ref: 'ai/Plugins#21', items: ['U1'] }, { ref: 'ai/Plugins#22', items: ['U1', 'U2'] }] }) },
      commitRuns: () => [run],
    })).register(bench.registry)

    expect(await bench.call('plans.open', { kind: 'plan', path: planFile, title: 'H1', items: ['U1', 'U2'],
      tickets: [{ ref: 'ai/Plugins#21', items: ['U1'] }] })).toMatchObject({ ok: true })
    expect(open).toHaveBeenCalledWith(expect.objectContaining({ tickets: [{ ref: 'ai/Plugins#21', items: ['U1'] }] }))
    expect(await bench.call('plans.attempts', { path: planFile })).toMatchObject({
      ok: true,
      value: {
        attempts: [{
          tickets: [
            { ref: 'ai/Plugins#21', items: ['U1'], close: 'done' },
            { ref: 'ai/Plugins#22', items: ['U1', 'U2'], close: 'skipped' },
          ],
        }],
      },
    })
  })
})
