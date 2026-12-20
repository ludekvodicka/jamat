import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, vi } from 'vitest'
import { finishTestRecords, testAssembly } from '../finishTestRecords'
import { FinishDriver, type FinishDriverDeps } from '../finishDriver'
import { Reconciler } from '../../../sessionManager/lifecycle/reconciler'
import type { SessionRecord, SessionRecordScriptStep } from '../../../sessionManager/worktreeSessionRecords'
import { SessionWorkflows } from '../../../sessionManager/worktreeSessionRuntime'
import { WorktreeLease } from '../../worktreeLease'
import { ScriptLogStore, SessionScriptsManager } from '../../../sessionManager/worktreeSessionScripts'
import { SvnStepRunner } from '../../svnStepRunner'
import { WorktreeResultsStore } from '../../results/worktreeResultsStore'
import { FakeDriver } from '../../../agentTasks/fixtures/fakeDriver'

export async function harness() {
  const h = await finishTestRecords({ phase: 'active', step: undefined })
  const root = h.records.get('worker')!.worktree!.worktreePath
  await mkdir(root, { recursive: true })
  await writeFile(join(root, 'a.txt'), 'worker\r\n')
  await h.records.update('worker', (record) => ({ ...record, worktree: { ...record.worktree!, agentStartedAt: 1 } }))
  let dirty = ['a.txt']
  let revision = 1
  let nextId = 0
  let hash = 'hash'
  let checkSteps: SessionRecordScriptStep[] = []
  let failCommit: 'auth' | 'accepted' | undefined
  const events: string[] = []
  const failures: string[] = []
  const logs = new ScriptLogStore(join(h.root, 'logs'))
  const results = new WorktreeResultsStore(join(h.root, 'results'), { logs, now: () => Date.now(), report: (line) => failures.push(line) })
  const unreachable = async (): Promise<never> => { throw new Error('No Host') }
  const scripts = new SessionScriptsManager({ records: h.records, logs, now: () => Date.now(), report: (line) => failures.push(line), onCollapsed: () => {},
    host: { runtimeInspect: unreachable, runtimeStop: unreachable, runtimeRemove: unreachable } })
  const lease = new WorktreeLease('finish-test', () => [])
  const commands = { lease, accept: vi.fn(async () => {}), verify: vi.fn(async () => {}), acceptInterrupted: vi.fn(async () => {}) }
  const runner = new SvnStepRunner({ records: h.records, scripts, lease, now: () => Date.now(), newId: () => `run-${++nextId}`, changed: () => {},
    svn: { run: async (_cwd, args, options) => {
      events.push(args[0])
      if (args[0] === 'commit' && failCommit === 'auth') return { code: 1, stdout: '', stderr: 'svn: E170001: Authentication failed', failure: null }
      if (args[0] === 'commit') { revision++; dirty = []; options?.onStdout?.(`Committed revision ${revision}.`) }
      if (args[0] === 'commit' && failCommit === 'accepted') return { code: 1, stdout: '', stderr: 'svn: E170013: response lost', failure: null }
      return { code: 0, stdout: `Committed revision ${revision}.`, stderr: '', failure: null }
    } } })
  const svn = {
    assembly: async () => ({ ok: true, value: testAssembly(hash, String(revision)) }),
    present: async () => true,
    conflictSet: async () => ({ ok: true, value: { revision, facts: [], rows: [] } }),
    ownerCheck: async () => ({ ok: true, value: undefined }),
    changes: async () => ({ ok: true, value: dirty.map((path) => ({ path, conflict: false, kind: 'item' })) }),
    commitHashes: async (_root: string, paths: string[]) => ({ ok: true, value: Object.fromEntries(paths.map((path) => [path, hash])) }),
    publicationHashes: async (_root: string, paths: string[]) => ({ ok: true, value: Object.fromEntries(paths.map((path) => [path, hash])) }),
    reviewRoots: async () => ({ ok: true, value: [{ path: root, own: '', pinned: false, changed: dirty.map((path) => ({ path, conflict: false, kind: 'item' })) }] }),
    lowerBounds: async () => ({ ok: true, value: { '': { repository: 'url', base: '/trunk', rootBase: 1, since: 1 } } }),
    prepareCommit: async (_root: string, paths: string[], before: (paths: string[]) => Promise<void>) => { await before([]); return { ok: true, value: { targets: paths, added: [] } } },
    unprepareCommit: async () => ({ ok: true, value: undefined }),
    logSince: async () => ({ ok: true, value: [] }),
    publicationRows: async (_root: string, paths: string[]) => ({ ok: true, value: { changed: paths.map((path) => ({ path, action: 'M' })),
      items: paths.map((path) => ({ path, item: 'normal', props: 'none', base: revision, changed: revision })) } }),
    revertSetup: async () => ({ ok: true, value: undefined }),
    advancePublished: vi.fn(async () => ({ ok: true, value: undefined })),
    hashes: async (_root: string, paths: string[]) => ({ ok: true, value: Object.fromEntries(paths.map((path) => [path, hash])) }),
    baseAbove: async () => ({ ok: true, value: null }),
  }
  const deps = {
    records: h.records, commands, runner, logs, results, svn,
    steps: { at: vi.fn(), clear: vi.fn() },
    sync: { withControl: async <T>(_id: string, work: () => Promise<T>) => work(), run: async () => {
      events.push('sync')
      await h.records.update('worker', (record) => ({ ...record, worktreeLifecycle: { ...record.worktreeLifecycle!, version: record.worktreeLifecycle!.version + 1, phase: 'finishing', step: 'checking', wait: undefined,
        facts: { ...record.worktreeLifecycle!.facts, syncedAt: { revision, at: Date.now() } } } }))
      return { ok: true, value: { revision, conflicts: [] } }
    } },
    checks: { declaredAfter: async () => ({ ok: true, steps: checkSteps }) },
    runs: { launch: vi.fn(async () => {}) },
    handoffs: { checksFailed: vi.fn(async () => {}), conflicts: vi.fn(async () => {}), notifyCaller: vi.fn(async () => {}), messageWanted: vi.fn(async () => {}) },
    removal: { remove: vi.fn(async () => {
      events.push('remove')
      await h.records.update('worker', (record) => ({ ...record, worktree: undefined,
        retiredWorktree: { kind: 'svn', worktreePath: root, revisions: [], removedAt: Date.now(), ownerDir: h.root } }))
      return { state: 'removed', lines: [] }
    }) },
    stop: async () => { events.push('stop'); await h.records.update('worker', (record) => ({ ...record, life: 'ended' })); return { ok: true, value: undefined } },
    startRun: vi.fn(async () => ({ ok: false as const, code: 'invalid-spec' as const, detail: 'no agent tasks here' })), taskRunOf: () => null,
    taskChoice: async () => ({ capabilitiesOf: (agentId: string) => agentId === 'claude' ? FakeDriver.allCapabilitiesConst : null,
      effortFor: () => undefined, yoloFor: () => false, fallbacks: async () => [{ agentId: 'claude' as const, accountId: 'main' }] }),
    stopRun: async () => true, awaitExit: async () => true, awaitEnded: async () => true, idle: () => true, terminals: { inhibit: async () => ({ release: () => {} }), pendingInput: async () => 0 },
    busyReason: (id: string) => deps.idle(id) ? null : 'the worker is working', reading: async () => {},
    liveness: async () => {}, landedDue: () => {}, ended: () => {}, proposalsSpent: () => {},
    changed: () => {}, detach: (promise: Promise<unknown>) => { promise.catch((error) => failures.push(String(error))) }, report: (line: string) => failures.push(line),
    now: () => Date.now(), newId: () => `id-${++nextId}`,
    resolver: { briefs: logs, withMarkers: vi.fn(async () => []), cli: () => ({ ok: true as const, command: 'node "C:/Jamat/skills/claude/appjamat-v3/scripts/jamat-v3.mjs"' }), instance: { configIdentity: 'cfg-test', channel: 'development' as const } }, resolutions: { recoverLocked: async () => ({ ok: true, value: undefined }) },
    update: { held: () => new Set(), drive: async () => {}, noteVerdict: async () => false,
      startUpdate: vi.fn(async () => ({ ok: true as const, value: { actionId: 'update' } })) },
  } as unknown as FinishDriverDeps
  const driver = new FinishDriver(deps)
  // A press answers before its steps run; these cases judge what the steps left behind.
  const press = driver.start.bind(driver)
  driver.start = async (sessionId, finishPress) => {
    const answer = await press(sessionId, finishPress)
    await driver.settled(sessionId)
    return answer
  }
  return { ...h, root, deps, driver, press, events, failures, logs, results, scripts, setDirty: (paths: string[]) => { dirty = paths },
    failCommit: (value: typeof failCommit) => { failCommit = value },
    setRevision: (value: number) => { revision = value },
    setHash: (value: string) => { hash = value },
    setChecks: (steps: SessionRecordScriptStep[]) => { checkSteps = steps },
    state: () => h.records.get('worker')!.worktreeLifecycle!,
    approve: () => driver.start('worker', { choice: 'commit', requestedBy: 'window', selection: [join(root, 'a.txt')], message: '[App] Fix file',
      messageSource: 'person-local', reviewVersion: h.records.get('worker')!.worktreeLifecycle!.version }) }
}

/** A merger whose Claude confirmed its conversation, so only its idle limit or its work ends it. */
export const confirmedMerger = (runId: string, path: string, life: 'live' | 'ended' = 'live') => ({ sessionId: runId, kind: 'agent' as const, title: 'merge', createdAt: 1, life,
  binding: null, directory: { mode: 'adHoc' as const, path }, agent: { agentId: 'claude' as const, launchMode: 'new' as const, nativeSessionId: runId, nativeSessionIdSource: 'claude-statusline' as const } }) as SessionRecord

export function reviewBodyOf(h: Awaited<ReturnType<typeof harness>>) {
  const body = SessionWorkflows.of(h.records.get('worker')!, () => null)?.rounds.flatMap((round) => round.steps).find((step) => step.body?.kind === 'commit')?.body
  return body?.kind === 'commit' ? body : undefined
}

export async function completeCheck(h: Awaited<ReturnType<typeof harness>>, passed: boolean) {
  await completeRun(h, passed, 'checks')
}

export async function completeRun(h: Awaited<ReturnType<typeof harness>>, passed: boolean, scriptId: 'checks' | 'setup', output = 'complete check output\n') {
  const runId = h.state().execution!.runId!
  await h.logs.write('worker', runId, output)
  await h.records.update(runId, (run) => ({ ...run, life: 'ended', exitCode: passed ? 0 : 1,
    pendingOperationId: undefined, pendingOperationKind: undefined }))
  await h.records.update('worker', (record) => ({ ...record, scriptRuns: [...record.scriptRuns ?? [], { runId, title: scriptId, phase: 'after', scriptId, name: scriptId, commands: [], startedAt: 1, log: { state: 'saved', bytes: 22, truncated: false }, endedAt: Date.now(), exitCode: passed ? 0 : 1, outcome: passed ? 'succeeded' : 'failed' }] }))
  const changes = Reconciler.plan(h.records.list(), { hostInstanceId: 'host', throughRevision: 1, sessions: [] })
  expect(changes).toContainEqual(expect.objectContaining({ kind: passed ? 'script-succeeded' : 'script-failed', sessionId: 'worker', gate: 'action' }))
  // The stop is the judgement's word, carried as the action gate carries it (`SessionLifecycle`).
  const stopped = changes.some((change) => change.kind === 'script-failed' && change.sessionId === 'worker' && change.stopped === true)
  expect(await h.driver.noteVerdict('worker', passed ? { kind: 'succeeded' } : { kind: 'failed', reason: 'check failed', ...stopped ? { stopped: true } : {} })).toBe(true)
  await h.driver.drive('worker')
}
