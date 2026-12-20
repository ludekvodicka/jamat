import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { CommandInvoker } from '../shared/commandInvoker'
import { OrchestratorPaths } from '../shared/orchestratorPaths'
import { SvnInvoker } from '../svn/svnInvoker'
import { LandedRows } from '../worktrees/worktreeLanding'
import type { WorktreeResultRecord } from '../worktrees/worktreeResults'
import type { SessionRecord } from './records/sessionRecord.types'
import { SessionRecordsArchive } from './records/sessionRecordsArchive'
import { createSessionManagerFixture } from './fixtures/sessionManagerFixture'

describe('lib-orchestrator/sessionManager/sessionManager', () => {
  const { runtime, writable, reconciled, world, clientOf, valueOf, sessionOf, recordsFileOf, seedRecords, recordOf, storedRecord, handleStop } = createSessionManagerFixture()

  it('keeps a proven landed row until Close and spawns no svn while idle', { timeout: 60_000 }, async (runner) => {
    const context = await world()
    const repository = join(context.root, 'repository')
    const created = await new CommandInvoker().run({ command: 'svnadmin', args: ['create', repository], cwd: context.root, env: process.env })
    if (created.failure !== null || created.code !== 0) return runner.skip()
    const svn = new SvnInvoker()
    const run = async (cwd: string, args: string[]): Promise<string> => {
      const outcome = await svn.run(cwd, [args[0], '--non-interactive', ...args.slice(1)])
      expect(outcome.code, outcome.stderr).toBe(0)
      return outcome.stdout
    }
    const owner = join(context.root, 'owner')
    const other = join(context.root, 'other')
    const url = pathToFileURL(repository).href
    await run(context.root, ['checkout', url, owner])
    await run(context.root, ['checkout', url, other])
    writeFileSync(join(other, 'a.txt'), 'landed\n')
    await run(other, ['add', '--', 'a.txt'])
    await run(other, ['commit', '--username', 'fixture', '-m', 'landed', '--', '.'])
    const root = (await run(owner, ['info', '--show-item', 'repos-root-url', '--', '.'])).trim()
    const landedRecord = recordOf(context, 'landed', {
      directory: { mode: 'adHoc', path: owner },
      retiredWorktree: {
        worktreePath: join(owner, '.worktrees', '014-fix'), kind: 'svn', revisions: [`${root}:r1`], removedAt: 2_000,
        ownerDir: owner, landed: [{ repository: root, revision: 1, label: 'receipt' }],
      },
    })
    const waiting = (sessionId: string, evidence: typeof landedRecord.retiredWorktree): SessionRecord => ({ ...landedRecord, sessionId,
      retiredWorktree: evidence,
      svnAction: { kind: 'finish', flowVersion: 1, actionId: sessionId, stage: 'main-update', root: join(owner, '.worktrees', sessionId),
        checks: [], checkCursor: 0, rootCursor: 0, rounds: { incoming: 0, outOfDate: 0, lock: 0 }, evidence: [], requestedBy: 'window', startedAt: 1 },
    })
    seedRecords(context, [landedRecord, waiting('waiting-landed', landedRecord.retiredWorktree),
      waiting('waiting-clean', { ...landedRecord.retiredWorktree!, landed: [] })])
    context.publishDescriptor()
    const removedItself: string[] = []
    const client = clientOf(context, { onRemovedItself: (sessionId) => removedItself.push(sessionId) })
    await client.start()
    await writable(client)

    await vi.waitFor(() => expect(sessionOf(client, 'landed')?.retiredWorktree?.landing?.behind).toBe(1), { timeout: 15_000 })
    expect(removedItself).toEqual([])
    await run(owner, ['update'])
    // The clock moves past the 10 s hold-off of the last `holds` read instead of the test waiting it out.
    const realNow = Date.now.bind(Date)
    let offset = LandedRows.holdsRefreshMillisecondsConst
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + offset)
    onTestFinished(() => clock.mockRestore())
    await vi.waitFor(() => expect(sessionOf(client, 'landed')?.retiredWorktree?.landing?.provenAt).toBeDefined(), { timeout: 30_000, interval: 250 })
    expect(removedItself).toEqual([])
    const provenRow = sessionOf(client, 'landed')
    expect(provenRow?.actions?.sections.at(-1)?.card).toMatchObject({
      state: 'landed-proven',
      primary: { id: 'close-landed', label: 'Close' },
      more: [expect.objectContaining({ id: 'open-review-readonly', label: 'Open review (read only)' })],
    })
    for (const sessionId of ['waiting-landed', 'waiting-clean']) {
      expect(storedRecord(context, sessionId)?.svnAction?.stage).toBe('main-update')
      expect(sessionOf(client, sessionId)?.actions?.sections.at(-1)?.actions[0]).toMatchObject({ id: 'update-main', confirmLive: [] })
    }
    expect(await client.manager.removeSession('waiting-landed')).toMatchObject({ ok: true })
    expect(await client.manager.removeSession('waiting-clean')).toMatchObject({ ok: true })
    expect(sessionOf(client, 'waiting-clean')).toBeUndefined()

    // A retained proven row runs no svn process while idle (I14).
    const spawns = vi.spyOn(SvnInvoker.prototype, 'run')
    onTestFinished(() => spawns.mockRestore())
    const idleBaseline = spawns.mock.calls.length
    offset += LandedRows.holdsRefreshMillisecondsConst * 2
    await new Promise((done) => setTimeout(done, 2_500))
    expect(spawns.mock.calls.length - idleBaseline).toBe(0)

    // The proven row stays until the person presses Close (`removeSession`).
    expect(sessionOf(client, 'landed')).toBeDefined()
    expect(await client.manager.removeSession('landed')).toMatchObject({ ok: true })
    expect(sessionOf(client, 'landed')).toBeUndefined()
    expect(storedRecord(context, 'landed')).toBeUndefined()
  })

  it('lands a deleted directory with an excluded-only ignored leftover while keeping an svn:ignore-only file blocked', { timeout: 60_000 }, async (runner) => {
    const context = await world()
    const repository = join(context.root, 'repository')
    const created = await new CommandInvoker().run({ command: 'svnadmin', args: ['create', repository], cwd: context.root, env: process.env })
    if (created.failure !== null || created.code !== 0) return runner.skip()
    const svn = new SvnInvoker()
    const run = async (cwd: string, args: string[]): Promise<string> => {
      const outcome = await svn.run(cwd, [args[0], '--non-interactive', ...args.slice(1)])
      expect(outcome.code, outcome.stderr).toBe(0)
      return outcome.stdout
    }
    const owner = join(context.root, 'owner')
    const worktree = join(context.root, 'worktree')
    const url = pathToFileURL(repository).href
    await run(context.root, ['checkout', url, owner])
    mkdirSync(join(owner, 'App', '.aidocs'), { recursive: true })
    mkdirSync(join(owner, 'Other', '.aidocs'), { recursive: true })
    writeFileSync(join(owner, 'App', '.aidocs', 'plan.md'), 'plan\n')
    writeFileSync(join(owner, 'Other', '.aidocs', 'plan.md'), 'plan\n')
    await run(owner, ['add', '--', 'App', 'Other'])
    await run(owner, ['propset', 'svn:ignore', 'temp', '--', 'App/.aidocs'])
    await run(owner, ['propset', 'svn:ignore', 'temp\nsecret.env', '--', 'Other/.aidocs'])
    await run(owner, ['commit', '--username', 'fixture', '-m', 'seed', '--', '.'])

    await run(context.root, ['checkout', url, worktree])
    await run(worktree, ['delete', '--', 'App/.aidocs'])
    await run(worktree, ['commit', '--username', 'fixture', '-m', 'delete App/.aidocs', '--', '.'])
    await run(worktree, ['delete', '--', 'Other/.aidocs'])
    await run(worktree, ['commit', '--username', 'fixture', '-m', 'delete Other/.aidocs', '--', '.'])

    // Main copy holds ignored leftovers in both deleted directories: only App/.aidocs is fully backup-excluded.
    mkdirSync(join(owner, 'App', '.aidocs', 'temp'), { recursive: true })
    writeFileSync(join(owner, 'App', '.aidocs', 'temp', 'x.log'), 'disposable\n')
    mkdirSync(join(owner, 'Other', '.aidocs', 'temp'), { recursive: true })
    writeFileSync(join(owner, 'Other', '.aidocs', 'temp', 'x.log'), 'disposable\n')
    writeFileSync(join(owner, 'Other', '.aidocs', 'secret.env'), 'SECRET=1\n')
    await run(owner, ['update'])

    const root = (await run(owner, ['info', '--show-item', 'repos-root-url', '--', '.'])).trim()
    seedRecords(context, [
      recordOf(context, 'excluded-only', {
        directory: { mode: 'adHoc', path: owner },
        retiredWorktree: {
          worktreePath: join(owner, '.worktrees', '014-excluded'), kind: 'svn', revisions: [`${root}:r2`], removedAt: 2_000,
          ownerDir: owner, landed: [{ repository: root, revision: 2, label: 'receipt' }],
        },
      }),
      recordOf(context, 'svn-ignore-only', {
        directory: { mode: 'adHoc', path: owner },
        retiredWorktree: {
          worktreePath: join(owner, '.worktrees', '015-blocked'), kind: 'svn', revisions: [`${root}:r3`], removedAt: 2_000,
          ownerDir: owner, landed: [{ repository: root, revision: 3, label: 'receipt' }],
        },
      }),
    ])
    context.publishDescriptor()
    const removedItself: string[] = []
    const client = clientOf(context, {
      backupExcludesOf: () => ['**/.aidocs/temp'],
      onRemovedItself: (sessionId) => removedItself.push(sessionId),
    })
    await client.start()
    await writable(client)

    await vi.waitFor(() => expect(sessionOf(client, 'excluded-only')?.retiredWorktree?.landing?.provenAt).toBeDefined(), { timeout: 20_000, interval: 250 })
    expect(removedItself).toEqual([])
    expect(sessionOf(client, 'excluded-only')?.retiredWorktree?.landing?.leftover).toEqual({ path: 'App/.aidocs', removable: true })
    expect(existsSync(join(owner, 'App', '.aidocs', 'temp', 'x.log'))).toBe(true)

    await vi.waitFor(() => expect(sessionOf(client, 'svn-ignore-only')?.retiredWorktree?.landing?.local).toMatchObject({
      path: 'Other/.aidocs',
      item: 'unversioned',
      blocker: 'Other/.aidocs/secret.env',
    }), { timeout: 15_000, interval: 250 })
    expect(existsSync(join(owner, 'Other', '.aidocs', 'secret.env'))).toBe(true)
  })

  it('re-proves a blocked leftover once its blocking files are deleted by hand, while idle polls spawn no svn', { timeout: 90_000 }, async (runner) => {
    const context = await world()
    const repository = join(context.root, 'repository')
    const created = await new CommandInvoker().run({ command: 'svnadmin', args: ['create', repository], cwd: context.root, env: process.env })
    if (created.failure !== null || created.code !== 0) return runner.skip()
    const svn = new SvnInvoker()
    const run = async (cwd: string, args: string[]): Promise<string> => {
      const outcome = await svn.run(cwd, [args[0], '--non-interactive', ...args.slice(1)])
      expect(outcome.code, outcome.stderr).toBe(0)
      return outcome.stdout
    }
    const owner = join(context.root, 'owner')
    const worktree = join(context.root, 'worktree')
    const url = pathToFileURL(repository).href
    await run(context.root, ['checkout', url, owner])
    mkdirSync(join(owner, 'App', '.aidocs'), { recursive: true })
    writeFileSync(join(owner, 'App', '.aidocs', 'plan.md'), 'plan\n')
    await run(owner, ['add', '--', 'App'])
    await run(owner, ['propset', 'svn:ignore', 'temp', '--', 'App/.aidocs'])
    await run(owner, ['commit', '--username', 'fixture', '-m', 'seed', '--', '.'])

    await run(context.root, ['checkout', url, worktree])
    await run(worktree, ['delete', '--', 'App/.aidocs'])
    await run(worktree, ['commit', '--username', 'fixture', '-m', 'delete App/.aidocs', '--', '.'])

    mkdirSync(join(owner, 'App', '.aidocs', 'temp'), { recursive: true })
    writeFileSync(join(owner, 'App', '.aidocs', 'temp', 'x.log'), 'disposable\n')
    writeFileSync(join(owner, 'App', '.aidocs', 'notes.md'), 'first blocker\n')
    writeFileSync(join(owner, 'App', '.aidocs', 'other.md'), 'second blocker\n')
    await run(owner, ['update'])

    const root = (await run(owner, ['info', '--show-item', 'repos-root-url', '--', '.'])).trim()
    const landed = [{ repository: root, revision: 2, label: 'receipt' as const }]
    seedRecords(context, [
      recordOf(context, 'landed', {
        directory: { mode: 'adHoc', path: owner },
        retiredWorktree: {
          worktreePath: join(owner, '.worktrees', '014-leftover'), kind: 'svn', revisions: [`${root}:r2`], removedAt: 2_000,
          ownerDir: owner, landed,
        },
      }),
    ])
    context.publishDescriptor()
    const removedItself: string[] = []
    const client = clientOf(context, {
      backupExcludesOf: () => ['**/.aidocs/temp'],
      onRemovedItself: (sessionId) => removedItself.push(sessionId),
    })
    const result: WorktreeResultRecord = {
      actionId: 'leftover-result', action: 'finish', result: 'committed', sessionId: 'landed', title: 'leftover', tag: 'leftover',
      worktreePath: join(owner, '.worktrees', '014-leftover'), mainCopy: owner, directoryId: null, removal: 'removed',
      revisions: landed, lines: [], logs: [], notify: null, at: Date.now(), acknowledgedAt: null,
    }
    await client.manager.worktreeResultsStore().put(result)
    const spawns = vi.spyOn(SvnInvoker.prototype, 'run')
    onTestFinished(() => spawns.mockRestore())

    await client.start()
    await writable(client)
    await vi.waitFor(() => expect(sessionOf(client, 'landed')?.retiredWorktree?.landing?.local?.blocker).toBe('App/.aidocs/notes.md'), { timeout: 15_000, interval: 200 })

    // Warm up until the negative proof is cached under a non-null stamp (two passes).
    let warm = false
    for (let read = 0; read < 10 && !warm; read++) {
      const before = spawns.mock.calls.length
      const rows = valueOf(await client.manager.worktreeResults({ tag: 'leftover' })).results
      expect(rows.map((row) => row.holdsLanded)).toEqual([false])
      warm = spawns.mock.calls.length === before
    }
    expect(warm).toBe(true)

    // Idle worktreeResults polls on a blocked leftover spawn zero svn processes while leftoverBlocker stays disk-only.
    const idleBaseline = spawns.mock.calls.length
    for (let read = 0; read < 5; read++) {
      const rows = valueOf(await client.manager.worktreeResults({ tag: 'leftover' })).results
      expect(rows.map((row) => row.holdsLanded)).toEqual([false])
    }
    expect(spawns.mock.calls.length - idleBaseline).toBe(0)

    // Deleting the first blocker updates the row to the second blocker without an svn write.
    let offset = LandedRows.holdsRefreshMillisecondsConst
    const realNow = Date.now.bind(Date)
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + offset)
    onTestFinished(() => clock.mockRestore())
    const emitsBefore = client.emits()
    unlinkSync(join(owner, 'App', '.aidocs', 'notes.md'))
    await vi.waitFor(() => expect(sessionOf(client, 'landed')?.retiredWorktree?.landing?.local?.blocker).toBe('App/.aidocs/other.md'), { timeout: 15_000, interval: 200 })
    expect(client.emits()).toBeGreaterThan(emitsBefore)

    // Deleting the remaining blocker lets the row become proven and stay with Close while the excluded temp file stays.
    unlinkSync(join(owner, 'App', '.aidocs', 'other.md'))
    offset += LandedRows.holdsRefreshMillisecondsConst
    await vi.waitFor(() => expect(sessionOf(client, 'landed')?.retiredWorktree?.landing?.provenAt).toBeDefined(), { timeout: 20_000, interval: 250 })
    expect(removedItself).toEqual([])
    expect(sessionOf(client, 'landed')?.retiredWorktree?.landing?.local).toBeUndefined()
    expect(sessionOf(client, 'landed')?.retiredWorktree?.landing?.leftover).toEqual({ path: 'App/.aidocs', removable: true })
    expect(existsSync(join(owner, 'App', '.aidocs', 'temp', 'x.log'))).toBe(true)
  })

  /*
   * I14 (research 032/033, fixed in r843): an idle client with landed rows, a live SVN worktree and a
   * pp `worktree-results` watcher spawned 3.5 to 7.7 svn.exe a second (a landing proof per results
   * call, a 30 s facts pass, a periodic `behind`). Once the first proof and the server distance are
   * read, nothing writes the working copies, so the stamp holds and no source may start svn: neither
   * the 2 s poll, its 10 s landed pass nor a watcher asking every second (40 times the real ~40 s).
   * The bound is zero because any periodic source of 10 s or less starts at least one svn in the
   * 12 s window. Real svn on a disposable repository; skipped where svnadmin is missing.
   */
  it('spawns no svn while idle with landed rows, a live SVN worktree and a results watcher polling', { timeout: 90_000 }, async (runner) => {
    const idleSpawnBound = 0
    const windowMilliseconds = 12_000
    const watcherMilliseconds = 1_000
    expect(windowMilliseconds).toBeGreaterThan(LandedRows.holdsRefreshMillisecondsConst)
    const context = await world()
    const repository = join(context.root, 'repository')
    const created = await new CommandInvoker().run({ command: 'svnadmin', args: ['create', repository], cwd: context.root, env: process.env })
    if (created.failure !== null || created.code !== 0) return runner.skip()
    const svn = new SvnInvoker()
    const run = async (cwd: string, args: string[]): Promise<string> => {
      const outcome = await svn.run(cwd, [args[0], '--non-interactive', ...args.slice(1)])
      expect(outcome.code, outcome.stderr).toBe(0)
      return outcome.stdout
    }
    const owner = join(context.root, 'owner')
    const other = join(context.root, 'other')
    const url = pathToFileURL(repository).href
    await run(context.root, ['checkout', url, owner])
    await run(owner, ['propset', 'svn:global-ignores', '.worktrees', '--', '.'])
    await run(owner, ['commit', '--username', 'fixture', '-m', 'ignore worktrees', '--', '.'])
    await run(context.root, ['checkout', url, other])
    writeFileSync(join(other, 'a.txt'), 'landed\n')
    await run(other, ['add', '--', 'a.txt'])
    await run(other, ['commit', '--username', 'fixture', '-m', 'landed', '--', '.'])
    const live = join(owner, '.worktrees', '015-live')
    await run(context.root, ['checkout', url, live])
    const root = (await run(owner, ['info', '--show-item', 'repos-root-url', '--', '.'])).trim()
    // The main copy stays at r1, so the landing of r2 is never held: the row stays and every pass asks again.
    const landed = [{ repository: root, revision: 2, label: 'receipt' as const }]
    seedRecords(context, [
      recordOf(context, 'landed', { directory: { mode: 'adHoc', path: owner }, retiredWorktree: {
        worktreePath: join(owner, '.worktrees', '014-fix'), kind: 'svn', revisions: [`${root}:r2`], removedAt: 2_000, ownerDir: owner, landed } }),
      recordOf(context, 'live', { life: 'live', directory: { mode: 'adHoc', path: owner },
        worktree: { worktreePath: live, branch: url, baseCommit: 'r2', repositoryRoot: owner, kind: 'svn' } }),
    ])
    context.runtimes.set('live', runtime('live'))
    context.publishDescriptor()
    const client = clientOf(context)
    const result: WorktreeResultRecord = {
      actionId: 'unheld', action: 'finish', result: 'committed', sessionId: 'gone', title: 'gone', tag: 'idle',
      worktreePath: join(owner, '.worktrees', '013-gone'), mainCopy: owner, directoryId: null, removal: 'removed',
      revisions: landed, lines: [], logs: [], notify: null, at: Date.now(), acknowledgedAt: null,
    }
    await client.manager.worktreeResultsStore().put(result)
    await client.manager.worktreeResultsStore().put({ ...result, actionId: 'partial', result: 'partial' })
    // A landing proven once is kept and never proven again; its own revision, so it answers for no other result.
    await client.manager.worktreeResultsStore().put({ ...result, actionId: 'frozen', landedAt: 3_000, revisions: [{ ...landed[0], revision: 1 }] })
    const spawns = vi.spyOn(SvnInvoker.prototype, 'run')
    onTestFinished(() => spawns.mockRestore())
    const spawnedSince = (from: number) => spawns.mock.calls.slice(from).map(([cwd, args]) => `${args[0]} in ${cwd}`)
    const watch = async () => valueOf(await client.manager.worktreeResults({ tag: 'idle' })).results
      .map((row) => `${row.actionId}:${String(row.holdsLanded)}`).sort()
    await client.start()
    await writable(client)
    await reconciled(client)

    // Warm-up: the first `behind`, the first proofs and the stamp they are kept under.
    await vi.waitFor(() => expect(sessionOf(client, 'landed')?.retiredWorktree?.landing?.behind).toBe(1), { timeout: 15_000 })
    let warm = false
    for (let read = 0; read < 10 && !warm; read++) {
      const before = spawns.mock.calls.length
      expect(await watch()).toEqual(['frozen:true', 'partial:false', 'unheld:false'])
      warm = spawns.mock.calls.length === before
    }
    expect(warm, `results reads still spawn svn after warm-up: ${spawnedSince(0).join('; ')}`).toBe(true)
    const warmUp = spawns.mock.calls.length
    // The counting seam sees the owner's svn at all: the warm-up proofs and `behind` went through it.
    expect(warmUp).toBeGreaterThan(0)

    const windowStart = Date.now()
    const reads = windowMilliseconds / watcherMilliseconds
    for (let read = 0; read < reads; read++) {
      expect(await watch()).toEqual(['frozen:true', 'partial:false', 'unheld:false'])
      await new Promise((done) => setTimeout(done, watcherMilliseconds))
    }
    const elapsed = Date.now() - windowStart
    const idle = spawnedSince(warmUp)
    expect(idle.length, `${idle.length} svn in ${elapsed} ms idle (${(idle.length * 1_000 / elapsed).toFixed(2)}/s; ${reads} results reads, `
      + `${warmUp} svn in warm-up), bound ${idleSpawnBound}: ${idle.join('; ')}`).toBeLessThanOrEqual(idleSpawnBound)
    expect(sessionOf(client, 'landed')?.retiredWorktree?.landing?.behind).toBe(1)
    expect(sessionOf(client, 'live')?.life).toBe('live')
  })

  it('erases an ended agent session: its record, recovery points, Jamat files and conversation', async () => {
    const context = await world()
    const native = '00a3124e-a257-411c-8d8e-3f4cb8ab223b'
    seedRecords(context, [
      recordOf(context, 'private', { kind: 'agent', agent: { agentId: 'claude', launchMode: 'new', nativeSessionId: native } }),
      recordOf(context, 'forked', { kind: 'agent', title: 'Forked', agent: {
        agentId: 'claude', launchMode: 'fork', nativeSessionId: '116b42ca-ecae-46e3-a3cd-50d8f914f756', forkParentId: native,
      } }),
      recordOf(context, 'shell', {}),
    ])
    const state = OrchestratorPaths.directory(context.configIdentity, 'development')
    const identity = join(state, 'claude-identity', 'private.json')
    const contextWindow = join(state, 'claude-context', `${native}.json`)
    const launch = join(OrchestratorPaths.codexSessionsDirectory(context.configIdentity, 'development'), 'private')
    for (const file of [identity, contextWindow, join(launch, 'x.launch.json')]) {
      mkdirSync(join(file, '..'), { recursive: true })
      writeFileSync(file, '{}', 'utf8')
    }
    const asked: unknown[] = []
    context.publishDescriptor()
    const client = clientOf(context, { erase: {
      agents: { claude: { erase: (conversation) => {
        asked.push(conversation)
        return Promise.resolve({ erased: ['transcript'], leftovers: [], notes: [] })
      } } },
      sessionFiles: (sessionId) => Promise.resolve([`pasted:${sessionId}`]),
    } })
    await client.start()
    await writable(client)

    expect(sessionOf(client, 'private')?.admits).toContain('erase')
    expect(sessionOf(client, 'shell')?.admits).toContain('remove')
    expect(sessionOf(client, 'shell')?.admits).not.toContain('erase')
    const erased = await client.manager.eraseSession('private')

    expect(erased).toMatchObject({ ok: true, value: { sessionId: 'private', leftovers: [] } })
    if (!erased.ok) throw new Error(erased.detail)
    expect(erased.value.erased).toEqual(expect.arrayContaining([identity, contextWindow, launch, 'pasted:private', 'transcript']))
    expect(erased.value.notes).toEqual([expect.stringContaining('Session Forked (forked) was forked from this conversation')])
    expect(asked).toEqual([{ nativeSessionIds: [native], cwd: context.root, since: 1_000 }])
    expect(storedRecord(context, 'private')).toBeUndefined()
    for (const file of [identity, contextWindow, launch]) expect(existsSync(file), file).toBe(false)
    const points = OrchestratorPaths.sessionSnapshotsDirectory(context.configIdentity, 'development')
    for (const name of readdirSync(points))
      expect(readFileSync(join(points, name), 'utf8')).not.toContain('"private"')
    expect(await client.manager.eraseSession('shell')).toMatchObject({ ok: false, code: 'invalid-spec' })
  })

  it('finishes a running agent session without a worktree and then prunes it', async () => {
    const context = await world()
    const native = '00a3124e-a257-411c-8d8e-3f4cb8ab223b'
    const binding = { hostInstanceId: 'fake-host-1', generation: 1 }
    seedRecords(context, [
      recordOf(context, 'running', { kind: 'agent', life: 'live', binding, agent: { agentId: 'claude', launchMode: 'new', nativeSessionId: native } }),
      recordOf(context, 'worktree', { kind: 'agent', life: 'live', binding, agent: { agentId: 'claude', launchMode: 'new', nativeSessionId: 'w' },
        worktree: { worktreePath: join(context.root, 'w'), branch: 'b', baseCommit: 'c', repositoryRoot: context.root } }),
    ])
    context.runtimes.set('running', runtime('running'))
    context.runtimes.set('worktree', runtime('worktree'))
    const stops = handleStop(context, { exits: true })
    context.publishDescriptor()
    const asked: unknown[] = []
    const client = clientOf(context, { erase: { agents: { claude: { erase: (conversation) => {
      asked.push(conversation)
      return Promise.resolve({ erased: ['transcript'], leftovers: [], notes: [] })
    } } } } })
    await client.start()
    await writable(client)
    await reconciled(client)

    expect(sessionOf(client, 'running')?.admits).toContain('erase')
    expect(sessionOf(client, 'worktree')?.admits).not.toContain('erase')
    expect(await client.manager.eraseSession('running')).toMatchObject({ ok: true, value: { sessionId: 'running' } })
    expect(stops.calls()).toBe(1)
    expect(asked).toEqual([{ nativeSessionIds: [native], cwd: context.root, since: 1_000 }])
    expect(storedRecord(context, 'running')).toBeUndefined()
    expect(await client.manager.eraseSession('worktree')).toMatchObject({ ok: false, code: 'invalid-spec' })
  })

  it('prunes a conversation of the history: archived records, a conversation no record names, never a running one', async () => {
    const context = await world()
    const archived = '00a3124e-a257-411c-8d8e-3f4cb8ab223b'
    const foreign = '116b42ca-ecae-46e3-a3cd-50d8f914f756'
    const running = '1dedca64-07a7-457f-83c3-93c9d0b55a12'
    seedRecords(context, [recordOf(context, 'live', { kind: 'agent', life: 'live', binding: { hostInstanceId: 'fake-host-1', generation: 1 },
      agent: { agentId: 'codex', launchMode: 'new', nativeSessionId: running } })])
    context.runtimes.set('live', runtime('live'))
    writeFileSync(SessionRecordsArchive.fileOf(recordsFileOf(context)), JSON.stringify({ schemaVersion: 1, savedAt: 1, records: [
      recordOf(context, 'old', { kind: 'agent', endedAt: 2_000, agent: { agentId: 'claude', launchMode: 'new', nativeSessionId: archived } }),
    ] }), 'utf8')
    context.publishDescriptor()
    const asked: unknown[] = []
    const eraser = { erase: (conversation: unknown) => {
      asked.push(conversation)
      return Promise.resolve({ erased: ['transcript'], leftovers: [], notes: [] })
    } }
    const client = clientOf(context, { erase: { agents: { claude: eraser, codex: eraser } } })
    await client.start()
    await writable(client)
    await reconciled(client)

    expect(await client.manager.eraseConversation({ agentId: 'claude', nativeSessionId: archived, projectPath: 'Q:/p', createdAt: 5 }))
      .toMatchObject({ ok: true, value: { sessionId: 'old', erased: expect.arrayContaining(['transcript']) } })
    expect((await client.manager.localHistory()).some((entry) => entry.nativeSessionId === archived)).toBe(false)
    expect(readFileSync(SessionRecordsArchive.fileOf(recordsFileOf(context)), 'utf8')).not.toContain('"old"')
    expect(await client.manager.eraseConversation({ agentId: 'claude', nativeSessionId: foreign, projectPath: 'Q:/p', createdAt: 5 }))
      .toMatchObject({ ok: true, value: { sessionId: foreign, erased: ['transcript'] } })
    expect(asked).toEqual([
      { nativeSessionIds: [archived], cwd: context.root, since: 1_000 },
      { nativeSessionIds: [foreign], cwd: 'Q:/p', since: 5 },
    ])
    expect(await client.manager.eraseConversation({ agentId: 'codex', nativeSessionId: running, projectPath: 'Q:/p', createdAt: 5 }))
      .toMatchObject({ ok: false, code: 'live-refused' })
  })

  /*
   * The record is the only thing that names a worktree, so a Remove takes a clean one with the
   * session, keeps a changed one with its session, and takes a session whose worktree is already
   * gone. Real svn on a disposable repository; skipped where svnadmin is missing.
   */
  it('removes an ended session with its clean SVN worktree, and refuses one whose worktree holds changes', { timeout: 60_000 }, async (runner) => {
    const context = await world()
    const repository = join(context.root, 'repository')
    const created = await new CommandInvoker().run({ command: 'svnadmin', args: ['create', repository], cwd: context.root, env: process.env })
    if (created.failure !== null || created.code !== 0) return runner.skip()
    const svn = new SvnInvoker()
    const run = async (cwd: string, args: string[]): Promise<string> => {
      const outcome = await svn.run(cwd, [args[0], '--non-interactive', ...args.slice(1)])
      expect(outcome.code, outcome.stderr).toBe(0)
      return outcome.stdout
    }
    const owner = join(context.root, 'owner')
    const url = pathToFileURL(repository).href
    await run(context.root, ['checkout', url, owner])
    await run(owner, ['propset', 'svn:global-ignores', '.worktrees', '--', '.'])
    writeFileSync(join(owner, 'a.txt'), 'base\n')
    await run(owner, ['add', '--', 'a.txt'])
    await run(owner, ['commit', '--username', 'fixture', '-m', 'base', '--', '.'])
    const clean = join(owner, '.worktrees', '014-clean')
    const dirty = join(owner, '.worktrees', '015-dirty')
    await run(context.root, ['checkout', url, clean])
    await run(context.root, ['checkout', url, dirty])
    writeFileSync(join(dirty, 'a.txt'), 'changed\n')
    const worktreeOf = (worktreePath: string): SessionRecord['worktree'] => ({
      worktreePath, branch: url, baseCommit: 'r1', repositoryRoot: owner, kind: 'svn',
    })
    seedRecords(context, [
      recordOf(context, 'clean', { directory: { mode: 'adHoc', path: owner }, worktree: worktreeOf(clean) }),
      recordOf(context, 'dirty', { directory: { mode: 'adHoc', path: owner }, worktree: worktreeOf(dirty) }),
      recordOf(context, 'absent', { directory: { mode: 'adHoc', path: owner }, worktree: worktreeOf(join(owner, '.worktrees', '016-absent')) }),
    ])
    context.publishDescriptor()
    const client = clientOf(context)
    await client.start()
    await writable(client)

    expect(await client.manager.removeSession('clean')).toEqual({ ok: true, value: undefined })
    expect(storedRecord(context, 'clean')).toBeUndefined()
    expect(existsSync(clean)).toBe(false)

    expect(await client.manager.removeSession('dirty')).toMatchObject({
      ok: false,
      code: 'dirty',
      detail: expect.stringMatching(/keeps its worktree .*015-dirty \(1 change\); Finish it/),
    })
    expect(storedRecord(context, 'dirty')?.worktreeCleanup).toMatchObject({ phase: 'kept', reason: '1 change' })
    expect(readFileSync(join(dirty, 'a.txt'), 'utf8')).toBe('changed\n')

    expect(await client.manager.removeSession('absent')).toEqual({ ok: true, value: undefined })
    expect(storedRecord(context, 'absent')).toBeUndefined()
    // Nothing was left behind, so no Remove reports a leftover worktree.
    expect(client.errors.join('\n')).not.toContain('for you to keep or remove')
  })

  /*
   * A stopped session's cleanup is due at once, so the reconcile pass after the Remove's own request
   * starts it before the Remove applies it. The Remove waits for that cleanup instead of answering
   * that a finish is starting (UA1-J11-8). Real svn on a disposable repository.
   */
  it('removes a stopped session with its clean SVN worktree through the cleanup its own request started', { timeout: 60_000 }, async (runner) => {
    const context = await world()
    const repository = join(context.root, 'repository')
    const created = await new CommandInvoker().run({ command: 'svnadmin', args: ['create', repository], cwd: context.root, env: process.env })
    if (created.failure !== null || created.code !== 0) return runner.skip()
    const svn = new SvnInvoker()
    const run = async (cwd: string, args: string[]): Promise<string> => {
      const outcome = await svn.run(cwd, [args[0], '--non-interactive', ...args.slice(1)])
      expect(outcome.code, outcome.stderr).toBe(0)
      return outcome.stdout
    }
    const owner = join(context.root, 'owner')
    const url = pathToFileURL(repository).href
    await run(context.root, ['checkout', url, owner])
    await run(owner, ['propset', 'svn:global-ignores', '.worktrees', '--', '.'])
    const clean = join(owner, '.worktrees', '014-clean')
    await run(context.root, ['checkout', url, clean])
    seedRecords(context, [recordOf(context, 'clean', { directory: { mode: 'adHoc', path: owner }, endedAt: 1_000, exitReason: 'stopped',
      worktree: { worktreePath: clean, branch: url, baseCommit: 'r0', repositoryRoot: owner, kind: 'svn' } })])
    context.publishDescriptor()
    const client = clientOf(context)
    await client.start()
    await writable(client)

    expect(await client.manager.removeSession('clean')).toEqual({ ok: true, value: undefined })
    expect(storedRecord(context, 'clean')).toBeUndefined()
    expect(existsSync(clean)).toBe(false)
    expect(client.errors.join('\n')).not.toContain('merge-pending')
  })

  /*
   * Any directory of a product group: the worktree is the whole group, its checkout is a local run of
   * the session, and the session starts at its place below. A session working in the main copy of the
   * same member updates the whole group. Real svn for the reservation; the Host is the fake.
   */
})
