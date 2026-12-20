import { describe, expect, it, vi } from 'vitest'
import type { RuntimeInspectResult, RuntimeRef } from '../../app-host/app/wire/hostWire.js'
import { existsSync, mkdirSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CheckpointLayout } from '../git/checkpointLayout'
import { GitInvoker } from '../git/gitInvoker'
import { OrchestratorPaths } from '../shared/orchestratorPaths'
import type { SessionRecord } from './records/sessionRecord.types'
import { createSessionManagerFixture, type World } from './fixtures/sessionManagerFixture'

describe('lib-orchestrator/sessionManager/sessionManager', () => {
  const { runtime, writable, reconciled, virtualClock, world, clientOf, valueOf, sessionOf, screenOf, seedRecords, recordOf, storedRecord, handleStop } = createSessionManagerFixture()

  describe('which repository worktrees are cut from', () => {
    /**
     * The wiring is asserted on DISK rather than by reading a private field, because the disk is the
     * only place where a provisioner that was built but never handed down looks different from one
     * that reached the lifecycle.
     */
    async function worktreeProject(context: World): Promise<string> {
      const project = join(context.categoryRoot, 'Wiring')
      mkdirSync(project, { recursive: true })
      writeFileSync(join(project, 'a.txt'), 'v1\n', 'utf8')
      return project
    }

    /** The project's own repository, one commit deep, with an identity of its own for Finish. */
    async function gitProject(context: World): Promise<string> {
      const project = await worktreeProject(context)
      const git = new GitInvoker()
      for (const args of [
        ['init', '-b', 'main'],
        ['config', 'user.name', 'Session Manager Test'],
        ['config', 'user.email', 'session-manager@example.invalid'],
        ['config', 'commit.gpgsign', 'false'],
        ['add', '-A'],
        ['commit', '-m', 'base'],
      ]) {
        const outcome = await git.run(project, args)
        expect(outcome.code, outcome.stderr).toBe(0)
      }
      return project
    }

    async function skipWithoutGit(runner: { skip: () => void }): Promise<void> {
      const version = await new GitInvoker().run(tmpdir(), ['--version'])
      if (version.failure !== null || version.code !== 0)
        runner.skip()
    }

    /** No `versioningModeOf` passed: the default is checkpoints, and the store-cut worktree is retired. */
    it('refuses a project with no SVN and no Git of its own in the default mode, creating nothing', {
      timeout: 120_000,
    }, async (runner) => {
      await skipWithoutGit(runner)
      const context = await world()
      context.publishDescriptor()
      const client = clientOf(context)
      await client.start()
      await writable(client)
      const project = await worktreeProject(context)

      const refused = await client.manager.createSession({
        kind: 'shell',
        directory: { mode: 'project', categoryId: 'code', projectPath: project },
        worktree: { slug: 'wiring' },
      })

      expect(refused).toMatchObject({ ok: false, code: 'invalid-spec', detail: expect.stringMatching(/no SVN working copy and no Git repository/) })
      expect(existsSync(join(project, CheckpointLayout.folderNameConst))).toBe(false)
      expect(existsSync(join(project, '.worktrees'))).toBe(false)
      expect(existsSync(join(project, '.git'))).toBe(false)
    })

    /**
     * A project with its own Git repository gets the worktree of `git` mode in `checkpoints` mode,
     * numbered, and Finish lands it in that repository whichever mode is set when it runs: the merge
     * flow reads no mode.
     */
    it('gives a project with its own Git the git-mode worktree, and finishes it the same under both modes', {
      timeout: 120_000,
    }, async (runner) => {
      await skipWithoutGit(runner)
      const context = await world()
      handleStop(context, { exits: true })
      context.publishDescriptor()
      let mode: 'checkpoints' | 'git' = 'checkpoints'
      const client = clientOf(context, { versioningModeOf: () => mode })
      await client.start()
      await writable(client)
      const project = await gitProject(context)

      const finishUnder = async (finishMode: 'checkpoints' | 'git', file: string) => {
        mode = 'checkpoints'
        const created = valueOf(await client.manager.createSession({
          kind: 'agent',
          directory: { mode: 'project', categoryId: 'code', projectPath: project },
          agent: { agentId: 'claude', mode: 'new', nativeSessionId: `native-${file}` },
          worktree: { slug: file },
        }))
        const worktree = sessionOf(client, created.sessionId)?.worktree
        expect(worktree).toMatchObject({ kind: 'git', branch: expect.stringMatching(new RegExp(`^jamat/\\d{3}-${file}$`)) })
        // The answer names the number and the place, so a script never lists `.worktrees` to find it.
        expect(created).toMatchObject({
          number: expect.stringMatching(/^\d{3}$/),
          worktree: { kind: 'git', worktreePath: worktree?.worktreePath, url: null, baseRevision: null },
        })
        expect(statSync(join(worktree?.worktreePath ?? '', '.git')).isFile()).toBe(true)
        writeFileSync(join(worktree?.worktreePath ?? '', `${file}.txt`), 'from the session\n', 'utf8')
        valueOf(await client.manager.finalizeSession(created.sessionId))
        mode = finishMode
        expect(await client.manager.finalizeSession(created.sessionId)).toMatchObject({ ok: false, code: 'review-unavailable' })
        valueOf(await client.manager.finishWorktreeSession(created.sessionId, { choice: 'commit', requestedBy: 'window',
          selection: [join(worktree!.worktreePath, `${file}.txt`)], message: `Land ${file}` }))
        expect(existsSync(worktree?.worktreePath ?? '')).toBe(false)
        expect(sessionOf(client, created.sessionId)).toBeUndefined()
        expect(storedRecord(context, created.sessionId)).toBeUndefined()
      }

      await finishUnder('checkpoints', 'one')
      await finishUnder('git', 'two')

      expect(readFileSync(join(project, 'one.txt'), 'utf8')).toContain('from the session')
      expect(readFileSync(join(project, 'two.txt'), 'utf8')).toContain('from the session')
      const merges = await new GitInvoker().run(project, ['log', '--merges', '--format=%s'])
      expect(merges.stdout.trim().split('\n')).toHaveLength(2)
      expect(existsSync(join(project, CheckpointLayout.folderNameConst))).toBe(false)
    })

    /*
     * The after chain end to end through the manager: the press that starts the checks answers at
     * once and merges nothing, the worktree is held while they run, and their pass presses Finish
     * again, which merges and removes the session with its check run.
     */
    it('waits for the live Git runtime to exit before committing the window selection', { timeout: 120_000 }, async () => {
      const context = await world()
      const stopping = handleStop(context, { exits: false })
      context.publishDescriptor()
      const client = clientOf(context, { exitClock: virtualClock().clock })
      await client.start()
      await writable(client)
      const project = await gitProject(context)
      const created = valueOf(await client.manager.createSession({ kind: 'shell',
        directory: { mode: 'project', categoryId: 'code', projectPath: project }, worktree: { slug: 'pp-u11-live' } }))
      const path = sessionOf(client, created.sessionId)!.worktree!.worktreePath
      writeFileSync(join(path, 'selected.txt'), 'approved work')
      const press = { choice: 'commit' as const, requestedBy: 'window' as const,
        selection: [join(path, 'selected.txt')], message: 'Approved after stopping' }
      valueOf(await client.manager.finishWorktreeSession(created.sessionId, { choice: 'commit', requestedBy: 'window' }))
      expect(stopping.calls()).toBe(0)
      expect(await client.manager.finishWorktreeSession(created.sessionId, press)).toMatchObject({ ok: false, code: 'live-refused' })
      expect(stopping.calls()).toBe(1)
      expect(existsSync(join(project, 'selected.txt'))).toBe(false)
      expect((await new GitInvoker().run(path, ['log', '-1', '--format=%s'])).stdout.trim()).toBe('base')
      context.runtimes.set(created.sessionId, runtime(created.sessionId, { alive: false, exitCode: 0, exitedAt: Date.now() }))
      valueOf(await client.manager.finishWorktreeSession(created.sessionId, press))
      expect(existsSync(path)).toBe(false)
      expect(readFileSync(join(project, 'selected.txt'), 'utf8')).toBe('approved work')
    })

    it('runs the declared after checks before a Finish, and merges once they pass', {
      timeout: 120_000,
    }, async (runner) => {
      await skipWithoutGit(runner)
      const context = await world()
      const stopping = handleStop(context, { exits: true })
      context.publishDescriptor()
      const client = clientOf(context)
      await client.start()
      await writable(client)
      const project = await gitProject(context)
      writeFileSync(join(project, '.worktree.json'), JSON.stringify({
        scripts: { after: [{ name: 'tests', command: 'pnpm test' }] },
      }), 'utf8')
      const spec = {
        kind: 'shell' as const,
        directory: { mode: 'project' as const, categoryId: 'code', projectPath: project },
        worktree: { slug: 'checked' },
      }
      const asked = await client.manager.createSession(spec)
      if (asked.ok) throw new Error('a project with after checks was created without an agreement')
      expect(asked).toMatchObject({ code: 'setup-not-acknowledged', setup: { commands: ['after tests: pnpm test'] } })
      const created = valueOf(await client.manager.createSession({ ...spec, acknowledgeSetup: asked.setup?.hash }))
      const worktreePath = sessionOf(client, created.sessionId)?.worktree?.worktreePath ?? ''
      writeFileSync(join(worktreePath, 'checked.txt'), 'from the session\n', 'utf8')

      valueOf(await client.manager.finishWorktreeSession(created.sessionId, { choice: 'commit', requestedBy: 'window' }))
      expect(sessionOf(client, created.sessionId)?.life).toBe('live')
      expect(stopping.calls()).toBe(0)
      valueOf(await client.manager.finishWorktreeSession(created.sessionId, { choice: 'commit', requestedBy: 'window',
        selection: [join(worktreePath, 'checked.txt')], message: 'Checked changes' }))
      const runOf = () => client.manager.snapshot().sessions.find((session) => session.script?.parentId === created.sessionId)
      const runId = runOf()?.sessionId ?? ''
      expect(runOf()).toMatchObject({ script: { phase: 'after', scriptId: 'declared' }, life: 'live' })
      expect(existsSync(join(project, 'checked.txt'))).toBe(false)
      const parent = sessionOf(client, created.sessionId)
      expect(parent?.scripts?.badge).toMatchObject({ phase: 'after', state: 'running', text: 'checks: tests' })
      expect(parent?.admits).not.toContain('discardWorktree')
      expect(parent?.admits).not.toContain('restart')
      expect(await client.manager.discardWorktree(created.sessionId)).toMatchObject({ ok: false, code: 'merge-pending' })
      // A press while the checks run starts nothing more.
      valueOf(await client.manager.finalizeSession(created.sessionId))
      expect(client.manager.snapshot().sessions.filter((session) => session.script?.parentId === created.sessionId))
        .toHaveLength(1)

      context.runtimes.set(runId, runtime(runId, { alive: false, exitCode: 0, exitedAt: Date.now() }))
      await vi.waitFor(() => expect(sessionOf(client, created.sessionId)?.worktree).toBeUndefined(), { timeout: 20_000 })
      expect(readFileSync(join(project, 'checked.txt'), 'utf8')).toContain('from the session')
      expect(existsSync(worktreePath)).toBe(false)
      await vi.waitFor(() => expect(sessionOf(client, runId)).toBeUndefined())
      // This fake Host answers an inspect without rows, so the run is settled without a log.
      expect(client.errors.filter((message) => !message.includes('nothing was installed')
        && !message.includes('settled without a saved log'))).toEqual([])
    })

    /** The escape hatch, for somebody running AppJamatV3 without the shared instructions. */
    it('refuses in git mode when the project is not a repository', {
      timeout: 120_000,
    }, async (runner) => {
      await skipWithoutGit(runner)
      const context = await world()
      context.publishDescriptor()
      const client = clientOf(context, { versioningModeOf: () => 'git' })
      await client.start()
      await writable(client)
      const project = await worktreeProject(context)

      const refused = await client.manager.createSession({
        kind: 'shell',
        directory: { mode: 'project', categoryId: 'code', projectPath: project },
        worktree: { slug: 'wiring' },
      })

      expect(refused).toMatchObject({ ok: false, code: 'not-a-repo' })
      expect(existsSync(join(project, CheckpointLayout.storeRelativeConst))).toBe(false)
      expect(existsSync(join(project, '.worktrees'))).toBe(false)
    })

    it('cleans ephemeral statusline/identity/context files on removal and sweeps stale orphans on startup', async () => {
      const context = await world()
      const seed = (directory: string, name: string, ageDays?: number): string => {
        mkdirSync(directory, { recursive: true })
        const file = join(directory, name)
        writeFileSync(file, '{}', 'utf8')
        if (ageDays !== undefined) {
          const timestamp = (Date.now() - ageDays * 24 * 60 * 60 * 1000) / 1000
          utimesSync(file, timestamp, timestamp)
        }
        return file
      }
      const recordsFile = OrchestratorPaths.sessionRecordsFile(context.configIdentity, 'development')
      mkdirSync(join(recordsFile, '..'), { recursive: true })
      const endedRecord: SessionRecord = {
        sessionId: 's-ended-cleanup',
        kind: 'agent',
        title: 'Ended agent',
        directory: { mode: 'adHoc', path: context.categoryRoot },
        life: 'ended',
        binding: null,
        createdAt: Date.now() - 10_000,
        endedAt: Date.now() - 5_000,
        agent: { agentId: 'claude', launchMode: 'new', nativeSessionId: '11111111-1111-4111-8111-111111111111' },
      }
      writeFileSync(recordsFile, JSON.stringify({
        schemaVersion: 1,
        savedAt: Date.now(),
        records: [endedRecord],
      }), 'utf8')

      const claudeStatusDir = OrchestratorPaths.claudeStatusLineDirectory(context.configIdentity, 'development')
      const claudeIdDir = OrchestratorPaths.claudeIdentitiesDirectory(context.configIdentity, 'development')
      const claudeCtxDir = OrchestratorPaths.claudeContextSnapshotsDirectory(context.configIdentity, 'development')
      const agyStatusDir = OrchestratorPaths.antigravityStatusLineDirectory(context.configIdentity, 'development')
      const codexDir = join(OrchestratorPaths.codexSessionsDirectory(context.configIdentity, 'development'), 's-ended-cleanup')

      const relay = seed(claudeStatusDir, 'relay.cjs', 35)
      const staleOrphan = seed(claudeStatusDir, 'settings-orphan-old.json', 35)
      const staleOrphanId = seed(claudeIdDir, 'orphan-old.json', 35)
      const staleAgyOrphan = seed(agyStatusDir, 'settings-orphan-old.json', 35)
      const knownSettings = seed(claudeStatusDir, 'settings-s-ended-cleanup.json', 35)
      const knownId = seed(claudeIdDir, 's-ended-cleanup.json', 35)
      const knownCtx = seed(claudeCtxDir, '11111111-1111-4111-8111-111111111111.json', 35)
      const codexLaunch = seed(codexDir, 'launch.json', 35)

      context.publishDescriptor()
      const client = clientOf(context)
      await client.start()
      await writable(client)

      // Startup sweep removed stale orphans while keeping shared relay and known session files.
      expect(existsSync(staleOrphan)).toBe(false)
      expect(existsSync(staleOrphanId)).toBe(false)
      expect(existsSync(staleAgyOrphan)).toBe(false)
      expect(existsSync(relay)).toBe(true)
      expect(existsSync(knownSettings)).toBe(true)
      expect(existsSync(knownId)).toBe(true)
      expect(existsSync(knownCtx)).toBe(true)

      // Removing the ended agent session archives it, cleaning per-session files while preserving conversation context and codex-sessions.
      const removed = await client.manager.removeSession('s-ended-cleanup')
      expect(removed).toEqual({ ok: true, value: undefined })
      expect(existsSync(knownSettings)).toBe(false)
      expect(existsSync(knownId)).toBe(false)
      expect(existsSync(knownCtx)).toBe(true)
      expect(existsSync(relay)).toBe(true)
      expect(existsSync(codexLaunch)).toBe(true)
    })
  })

  describe('service last output lines', () => {
    it('answers last lines for running services only, isolates inspect failures, answers not-found for unknown parent, and leaves snapshot revision unchanged', async () => {
      const context = await world()
      const inspectViews: { runId: string; view: unknown }[] = []
      const failInspect = new Set<string>()
      const screenLines = new Map<string, string[]>([
        ['svc-1', ['Pinging 127.0.0.1', 'Reply from 127.0.0.1: time<1ms', '']],
        ['svc-2', ['listening on :3000']],
        ['req-1', ['running tests...']],
      ])
      context.host.handle('runtime.inspect', (body) => {
        const target = body.target as RuntimeRef
        inspectViews.push({ runId: target.runtimeSessionId, view: body.view })
        if (failInspect.has(target.runtimeSessionId)) return { status: 500, body: { error: 'inspect failed' } }
        const session = context.runtimes.get(target.runtimeSessionId)
        if (session === undefined) return { status: 404, body: { error: 'no such runtime' } }
        return {
          body: {
            session,
            projection: {
              ...session,
              raw: '',
              screen: '',
              screenLines: screenLines.get(target.runtimeSessionId) ?? [],
            },
          } satisfies RuntimeInspectResult,
        }
      })
      seedRecords(context, [
        recordOf(context, 'p1', { life: 'live', binding: { hostInstanceId: 'fake-host-1', generation: 1 } }),
        recordOf(context, 'svc-1', {
          life: 'live',
          title: 'ping',
          binding: { hostInstanceId: 'fake-host-1', generation: 1 },
          commands: [{ command: 'ping -t 127.0.0.1', cwd: context.root }],
          scriptOf: { sessionId: 'p1', phase: 'inner', scriptId: 'service', name: 'ping' },
        }),
        recordOf(context, 'svc-2', {
          life: 'live',
          title: 'web',
          binding: { hostInstanceId: 'fake-host-1', generation: 1 },
          commands: [{ command: 'pnpm dev', cwd: context.root }],
          scriptOf: { sessionId: 'p1', phase: 'inner', scriptId: 'service', name: 'web' },
        }),
        recordOf(context, 'svc-ended', {
          life: 'ended',
          title: 'old-web',
          binding: null,
          endedAt: Date.now() - 1_000,
          commands: [{ command: 'pnpm dev', cwd: context.root }],
          scriptOf: { sessionId: 'p1', phase: 'inner', scriptId: 'service', name: 'old-web' },
        }),
        recordOf(context, 'req-1', {
          life: 'live',
          title: 'tests',
          binding: { hostInstanceId: 'fake-host-1', generation: 1 },
          commands: [{ command: 'pnpm test', cwd: context.root }],
          scriptOf: { sessionId: 'p1', phase: 'inner', scriptId: 'requested', name: 'tests' },
        }),
      ])
      for (const id of ['p1', 'svc-1', 'svc-2', 'req-1']) context.runtimes.set(id, runtime(id))
      context.publishDescriptor()
      const client = clientOf(context)
      await client.start()
      await writable(client)
      await reconciled(client)
      // Let RunOutputLines settle its initial live line on the requested run before snapshotting revision.
      await vi.waitFor(() => expect(sessionOf(client, 'req-1')?.step?.text).toBe('running tests...'))
      inspectViews.length = 0

      const revisionBefore = client.manager.snapshot().revision
      const first = await client.manager.scriptLastLinesOf('p1')
      expect(first).toEqual({
        ok: true,
        value: [
          { runId: 'svc-1', line: 'Reply from 127.0.0.1: time<1ms' },
          { runId: 'svc-2', line: 'listening on :3000' },
        ],
      })
      // lastLinesOf inspects running services concurrently, so HTTP arrival order is non-deterministic.
      expect([...inspectViews].sort((a, b) => a.runId.localeCompare(b.runId))).toEqual([
        { runId: 'svc-1', view: { rawTailChars: 1_000, screenScrollbackRows: 0 } },
        { runId: 'svc-2', view: { rawTailChars: 1_000, screenScrollbackRows: 0 } },
      ])

      // Repeated polls over unchanged output leave SessionsSnapshot.revision unchanged.
      const second = await client.manager.scriptLastLinesOf('p1')
      expect(second).toEqual(first)
      expect(client.manager.snapshot().revision).toBe(revisionBefore)

      // One service failing inspect answers line: null without failing the others.
      failInspect.add('svc-2')
      expect(await client.manager.scriptLastLinesOf('p1')).toEqual({
        ok: true,
        value: [
          { runId: 'svc-1', line: 'Reply from 127.0.0.1: time<1ms' },
          { runId: 'svc-2', line: null },
        ],
      })
      expect(client.manager.snapshot().revision).toBe(revisionBefore)

      // Unknown parent id answers not-found.
      expect(await client.manager.scriptLastLinesOf('nobody')).toMatchObject({ ok: false, code: 'not-found' })
    }, 20_000)
  })

  it('workerBusy with ready evidence ignores working activity while still naming an undelivered handoff or working child (D6, D7)', async () => {
    const context = await world()
    const worktreePath = join(context.root, '.worktrees', 'ready-busy')
    seedRecords(context, [
      recordOf(context, 'w-working', {
        kind: 'agent', life: 'live', title: 'Working worker',
        agent: { agentId: 'claude', launchMode: 'new', nativeSessionId: 'w-working-conv' },
        worktree: { kind: 'svn', repositoryRoot: context.root, worktreePath, branch: 'url', baseCommit: 'r1' },
        worktreeLifecycle: { version: 1, actionId: null, phase: 'active', outOfDate: 0, journal: [],
          facts: { worker: { liveness: 'alive', resumeFailures: 0 } } },
      }),
      recordOf(context, 'w-handoff', {
        kind: 'agent', life: 'live', title: 'Handoff worker',
        agent: { agentId: 'claude', launchMode: 'new', nativeSessionId: 'w-handoff-conv' },
        worktree: { kind: 'svn', repositoryRoot: context.root, worktreePath: join(context.root, '.worktrees', 'handoff-busy'), branch: 'url', baseCommit: 'r1' },
        worktreeLifecycle: { version: 1, actionId: 'a1', phase: 'active', outOfDate: 0, journal: [],
          checks: { at: 50, passed: false, logPath: 'checks.log', overridden: false },
          handoff: { id: 'h1', key: 'checks:50', text: 'Checks failed. Repair the worktree.', at: 51, attempts: 0, state: 'pending' },
          facts: { worker: { liveness: 'alive', resumeFailures: 0 } } },
      }),
      recordOf(context, 'w-parent', {
        kind: 'agent', life: 'live', title: 'Parent worker',
        agent: { agentId: 'claude', launchMode: 'new', nativeSessionId: 'w-parent-conv' },
      }),
      recordOf(context, 'w-child', {
        kind: 'agent', life: 'live', title: 'Busy child',
        parent: { sessionId: 'w-parent', kind: 'ticket' },
        agent: { agentId: 'claude', launchMode: 'new', nativeSessionId: 'w-child-conv' },
      }),
    ])
    for (const id of ['w-working', 'w-handoff', 'w-parent', 'w-child']) {
      context.runtimes.set(id, { ...runtime(id), outputSeq: 5, lastOutputAt: Date.now() })
      context.screens.set(id, screenOf('claude-working-spinner.json'))
    }
    context.publishDescriptor()
    const client = clientOf(context)
    await client.start()
    await writable(client)
    await vi.waitFor(() => {
      expect(sessionOf(client, 'w-working')?.activity).toBe('working')
      expect(sessionOf(client, 'w-child')?.activity).toBe('working')
    }, { timeout: 10_000 })

    expect(client.manager.workerBusy('w-working', 'activity')).toBe('the worker is working')
    expect(client.manager.workerBusy('w-working', 'ready')).toBeNull()
    expect(client.manager.workerBusy('w-handoff', 'ready')).toBe('a message to the worker is not delivered yet: Checks failed. Repair the worktree.')
    expect(client.manager.workerBusy('w-parent', 'ready')).toBe('its child session Busy child is still working')
  }, 20_000)
})

