import { describe, expect, it, vi } from 'vitest'
import type { RuntimeInspectResult, RuntimeLaunchSpec, RuntimeListResult, RuntimeRef, RuntimeResult, RuntimeSessionInfo } from '../../app-host/app/wire/hostWire.js'
import { AgentAccounts, type StoredAccount } from '../agentAccounts/agentAccounts'
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { constants, getPriority, setPriority } from 'node:os'
import { join } from 'node:path'
import { HostDescriptorPaths } from '../hostClient/hostDescriptorPaths'
import { OrchestratorPaths } from '../shared/orchestratorPaths'
import { SetupFamilies } from '../projectSetup/setupFamilies'
import type { FinishEnding } from '../worktrees/worktreeExecution'
import { SvnInvoker } from '../svn/svnInvoker'
import { SvnWorktreeManager } from '../svn/svnWorktreeManager'
import { LandedRows } from '../worktrees/worktreeLanding'
import type { WorktreeResultRecord } from '../worktrees/worktreeResults'
import type { SessionRecord } from './records/sessionRecord.types'
import type { WorktreeResultsFilter } from './sessionManagerApi.types'
import { SessionLifecycle } from './lifecycle/sessionLifecycle'
import { TerminalGateway } from './terminalGateway'
import { SessionRecordsStore } from './records/sessionRecordsStore'
import { createSessionManagerFixture, type Client } from './fixtures/sessionManagerFixture'

describe('lib-orchestrator/sessionManager/sessionManager', () => {
  const { runtime, writable, reconciled, virtualClock, world, clientOf, valueOf, svnAvailable, replacementHost, sessionOf, seedRecords, recordOf, storedRecord, writeCodexRollout } = createSessionManagerFixture()

  describe('quit settlement', () => {
    it('joins pending records startup without opening the Host or starting a late poll', async () => {
      const context = await world(), client = clientOf(context, { autoStartHost: true })
      const load = SessionRecordsStore.load
      let release!: () => void
      const gate = new Promise<void>(resolve => { release = resolve })
      const loading = vi.spyOn(SessionRecordsStore, 'load').mockImplementation(async (...args) => { await gate; return load(...args) })
      try {
        const starting = client.manager.start()
        let done = false
        const stopped = client.manager.stop().then(() => { done = true })
        await Promise.resolve()
        expect(done).toBe(false)
        expect(client.manager.recordsSettled()).toBe(false)
        release()
        await Promise.all([starting, stopped])
        expect(client.manager.recordsSettled()).toBe(true)
        expect(client.spawns()).toBe(0)
        await client.manager.start()
        expect(client.spawns()).toBe(0)
        expect((client.manager as unknown as { timer: unknown }).timer).toBeNull()
      } finally { release(); loading.mockRestore() }
    })

    it('does not confirm settlement before a final detached pass writes its records', async () => {
      const context = await world(), client = clientOf(context)
      await client.manager.start()
      const internals = client.manager as unknown as { records: SessionRecordsStore; detached: Set<Promise<void>> }
      let release!: () => void
      const gate = new Promise<void>(resolve => { release = resolve })
      let pass!: Promise<void>
      pass = gate.then(async () => {
        await internals.records.put({ sessionId: 'quit-record', kind: 'shell', title: 'Saved during quit',
          directory: { mode: 'default' }, binding: null, life: 'ended', endedAt: 2, createdAt: 1 })
      }).finally(() => internals.detached.delete(pass))
      internals.detached.add(pass)
      let done = false
      const stopped = client.manager.stop().then(() => { done = true })
      await Promise.resolve()
      expect(done).toBe(false)
      expect(client.manager.recordsSettled()).toBe(false)
      release()
      await stopped
      expect(client.manager.recordsSettled()).toBe(true)
      const records = await SessionRecordsStore.load(OrchestratorPaths.sessionRecordsFile(context.configIdentity, 'development'), {
        snapshotsDirectory: join(context.root, 'quit-snapshots'), report: message => { throw new Error(message) },
      })
      expect(records.get('quit-record')?.title).toBe('Saved during quit')
    })

    it('does not confirm records while the operation queue keeps replacing itself beyond the settlement rounds', async () => {
      const context = await world(), client = clientOf(context)
      await client.manager.start()
      const internals = client.manager as unknown as { queue: Promise<void> }
      const queue = internals.queue
      Object.defineProperty(internals, 'queue', { configurable: true, get: () => Promise.resolve() })
      try {
        await client.manager.stop()
        expect(client.manager.recordsSettled()).toBe(false)
        expect(client.errors.join(' ')).toContain('stopped with work still running')
      } finally { Object.defineProperty(internals, 'queue', { configurable: true, writable: true, value: queue }) }
    })
  })

  it('counts a stopped session as ended only once its record has ended', async () => {
    const context = await world()
    seedRecords(context, [recordOf(context, 'worker', { life: 'live', binding: { hostInstanceId: 'fake-host-1', generation: 1 } })])
    context.runtimes.set('worker', runtime('worker'))
    context.publishDescriptor()
    const client = clientOf(context, { exitClock: virtualClock().clock })
    await client.start()
    await writable(client)
    await reconciled(client)
    const internals = client.manager as unknown as { awaitRecordEnded(sessionId: string): Promise<boolean>; records: SessionRecordsStore }
    expect(await internals.awaitRecordEnded('worker')).toBe(false)
    context.runtimes.set('worker', runtime('worker', { alive: false, exitCode: 0, exitedAt: Date.now() }))
    expect(internals.records.get('worker')?.life).toBe('live')
    expect(await internals.awaitRecordEnded('worker')).toBe(true)
    expect(internals.records.get('worker')?.life).toBe('ended')
  })

  it('publishes the listing Host identity even when the current descriptor names another Host', async () => {
    const context = await world()
    seedRecords(context, [recordOf(context, 'listed', { life: 'live', binding: { hostInstanceId: 'listed-host', generation: 1 } })])
    context.runtimes.set('listed', runtime('listed'))
    context.host.handle('runtime.list', () => ({ body: { hostInstanceId: 'listed-host', throughRevision: 0, sessions: [...context.runtimes.values()] } satisfies RuntimeListResult }))
    context.publishDescriptor()
    const publish = vi.spyOn(TerminalGateway.prototype, 'publishRefs')
    const client = clientOf(context)
    try {
      await client.start()
      await writable(client)
      await reconciled(client)
      expect(publish.mock.calls.flatMap(([changes]) => changes)).toContainEqual({ sessionId: 'listed',
        resolution: { ok: true, alive: true, ref: { hostInstanceId: 'listed-host', runtimeSessionId: 'listed', generation: 1 } } })
      expect(client.manager.snapshot().host.hostInstanceId).toBe('fake-host-1')
    } finally { publish.mockRestore() }
  })

  it('withholds created and replaced runtime identities until their published refs are acknowledged', async () => {
    const context = await world()
    context.publishDescriptor()
    const client = clientOf(context)
    await client.start()
    await writable(client)
    await reconciled(client)
    const publish = TerminalGateway.prototype.publishRefs
    let acknowledge!: () => void
    let heldGeneration = 1
    let published: Parameters<TerminalGateway['publishRefs']>[0] = []
    const spy = vi.spyOn(TerminalGateway.prototype, 'publishRefs').mockImplementation(async function (this: TerminalGateway, changes) {
      if (!changes.some(change => change.resolution.ok && change.resolution.ref.generation === heldGeneration)) return publish.call(this, changes)
      published = changes
      await new Promise<void>(resolve => { acknowledge = resolve })
      await publish.call(this, changes)
    })
    let completed = false
    const creating = client.manager.createSession({ kind: 'shell', directory: { mode: 'default' } }).then(result => { completed = true; return result })
    try {
      await vi.waitFor(() => expect(published.some(change => change.resolution.ok)).toBe(true), { timeout: 10_000 })
      const createdId = published.find(change => change.resolution.ok)!.sessionId
      expect(completed).toBe(false)
      expect(sessionOf(client, createdId)).not.toHaveProperty('runtime')
      acknowledge()
      const created = valueOf(await creating)
      expect(sessionOf(client, created.sessionId)?.runtime).toBe('fake-host-1:1')
      context.host.handle('runtime.stop', body => {
        context.runtimes.set(created.sessionId, runtime(created.sessionId, { alive: false }))
        return { body: { servedByHostInstanceId: 'fake-host-1', target: body.target, diagnostic: 'stopped' } }
      })
      context.host.handle('runtime.replace', () => {
        const session = runtime(created.sessionId, { generation: 2 })
        context.runtimes.set(created.sessionId, session)
        return { body: { session, hostInstanceId: 'fake-host-1' } satisfies RuntimeResult }
      })
      published = []
      heldGeneration = 2
      completed = false
      const replacing = client.manager.restartSession(created.sessionId).then(result => { completed = true; return result })
      await vi.waitFor(() => expect(published.some(change => change.resolution.ok && change.resolution.ref.generation === 2)).toBe(true), { timeout: 10_000 })
      expect(completed).toBe(false)
      expect(sessionOf(client, created.sessionId)).not.toHaveProperty('runtime')
      acknowledge()
      expect(await replacing).toEqual({ ok: true, value: undefined })
      expect(sessionOf(client, created.sessionId)?.runtime).toBe('fake-host-1:2')
    } finally { spy.mockRestore(); acknowledge?.() }
  })

  it('refuses account removal while the real session chain waits for Host create', async () => {
    const context = await world()
    const main = join(context.root, 'main-profile')
    mkdirSync(main)
    let stored: readonly StoredAccount[] = []
    let client: Client
    const accounts = new AgentAccounts({ mainHomes: { claude: main, codex: main },
      specs: [{ agentId: 'claude', mainHome: () => main, homeVariable: 'CLAUDE_CONFIG_DIR', extraEnv: () => ({}),
        shareTable: { directories: [], files: [], neverShared: [] }, loginCommand: 'fixture', probe: async () => ({ kind: 'logged-in', identity: { key: 'org/busy', label: 'busy' } }) }],
      accountsRoot: join(context.root, 'accounts'), stored: () => stored, store: value => { stored = value },
      hasRunningSession: (agentId, accountId) => client.manager.hasAccountSession(agentId, accountId), onChanged: () => {},
    })
    const { accountId } = await accounts.add('claude', 'Busy')
    stored = stored.map(account => ({ ...account, identity: { key: 'org/busy', label: 'busy' } }))
    const home = accounts.homeOf('claude', accountId)
    const marker = join(home, 'private-fixture')
    writeFileSync(marker, 'unchanged')
    client = clientOf(context, { accounts })
    context.publishDescriptor()
    await client.start()
    await writable(client)
    await reconciled(client)
    const cached = client.manager.snapshot()
    const hold = context.host.hold('runtime.create')
    const pending = client.manager.createSession({ kind: 'agent', directory: { mode: 'adHoc', path: main },
      agent: { agentId: 'claude', mode: 'new', accountId } })
    try {
      await vi.waitFor(() => expect(context.host.calls.some(call => call.name === 'runtime.create')).toBe(true), { timeout: 10_000 })
      expect(cached.sessions).toHaveLength(0)
      expect(client.manager.hasAccountSession('claude', accountId)).toBe(true)
      await expect(accounts.remove(accountId)).rejects.toThrow('a session runs on Busy')
      expect(readFileSync(marker, 'utf8')).toBe('unchanged')
    } finally { hold.release() }
    const created = valueOf(await pending)
    expect(client.manager.hasAccountSession('claude', accountId)).toBe(true)
    await expect(accounts.remove(accountId)).rejects.toThrow('a session runs on Busy')
    expect(created.sessionId).toBeTruthy()
  })

  it.each([
    { exitCode: 0, exitReason: 'process-exit' as const, result: 0 },
    { exitCode: 1, exitReason: 'process-exit' as const, result: 1 },
    { exitCode: 0, exitReason: 'stopped' as const, result: null },
    { exitCode: 0, exitReason: undefined, result: null },
  ])('reports the authoritative login terminal exit $exitCode with reason $exitReason', async ({ exitCode, exitReason, result }) => {
    const context = await world()
    const client = clientOf(context)
    context.publishDescriptor()
    await client.start()
    await writable(client)
    await reconciled(client)
    const created = valueOf(await client.manager.createCommandSession({
      directory: { mode: 'adHoc', path: context.categoryRoot },
      account: { agentId: 'claude', accountId: 'main' }, title: 'Login',
    }, 'fixture-login'))
    expect(client.manager.terminalResult(created.sessionId)).toEqual({ ended: false })
    expect(client.manager.hasAccountSession('claude', 'main')).toBe(true)
    const running = context.runtimes.get(created.sessionId)!
    context.runtimes.set(created.sessionId, { ...running, alive: false, exitCode, exitReason, exitedAt: Date.now() })
    await client.manager.removeSession('never-existed')
    expect(client.manager.terminalResult(created.sessionId)).toEqual({ ended: true, exitCode: result })
    expect(client.manager.hasAccountSession('claude', 'main')).toBe(false)
    expect(client.errors).toEqual([])
  })

  it('composes current account labels for added sessions and leaves main labels absent', async () => {
    const context = await world()
    seedRecords(context, [recordOf(context, 'added', { kind: 'agent', agent: { agentId: 'claude', launchMode: 'new', accountId: 'work' } }),
      recordOf(context, 'main', { kind: 'agent', agent: { agentId: 'claude', launchMode: 'new' } })])
    const client = clientOf(context, { accounts: { exists: () => true, launchEnv: async () => ({}),
      defaultAccount: () => ({ accountId: 'main', noFreeAccount: false }), labelOf: () => 'Work subscription' } })
    await client.start()
    expect(client.manager.snapshot().sessions.find(session => session.sessionId === 'added')?.agent)
      .toMatchObject({ accountId: 'work', accountLabel: 'Work subscription' })
    expect(client.manager.snapshot().sessions.find(session => session.sessionId === 'main')?.agent).not.toHaveProperty('accountLabel')
  })

  it('R4: an old Host refuses worktree setup before any session or runtime is created', async () => {
    const context = await world(false)
    context.publishDescriptor()
    const client = clientOf(context)
    await client.start()
    await writable(client)
    const result = await client.manager.createSession({ kind: 'shell', directory: { mode: 'adHoc', path: context.categoryRoot }, worktree: { slug: 'old-host' } })
    expect(result).toMatchObject({ ok: false, detail: expect.stringContaining('Restart the Host') })
    expect(client.manager.snapshot().sessions).toEqual([])
    expect(context.host.calls.some((call) => call.name === 'runtime.create')).toBe(false)
  })

  it('stops the Host on request, refuses a Host that changed and launches no replacement', async () => {
    const context = await world()
    seedRecords(context, [recordOf(context, 'shell', { life: 'live' })])
    context.runtimes.set('shell', runtime('shell'))
    context.publishDescriptor()
    const client = clientOf(context, { spawnPublishes: true })
    await client.start()
    await writable(client)
    const file = HostDescriptorPaths.descriptorFile(context.configIdentity, 'development')
    context.host.handle('host.stop', () => {
      context.host.publish({ kind: 'host-stopping' })
      rmSync(file)
      return { body: { stopping: true, live: context.runtimes.size } }
    })
    expect(await client.manager.stopHost('other-host')).toMatchObject({ ok: false, code: 'host-unreachable' })
    expect(context.host.calls.some((call) => call.name === 'host.stop')).toBe(false)
    expect(await client.manager.stopHost('fake-host-1')).toEqual({ ok: true, value: { warnings: [] } })
    expect(context.host.calls.filter((call) => call.name === 'host.stop')).toHaveLength(1)
    await vi.waitFor(() => expect(client.manager.snapshot().host.presence).toBe('unreachable'), { timeout: 10_000 })
    expect(client.spawns()).toBe(0)
  }, 20_000)

  it('runs an agent session below normal priority and leaves a shell the person types in alone', async () => {
    const idle = (): ChildProcess => spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { stdio: 'ignore' })
    const agentProcess = idle(), shellProcess = idle()
    try {
      // A runner that is itself below normal (an agent's shell tool) hands that to both children.
      for (const child of [agentProcess, shellProcess]) setPriority(child.pid!, constants.priority.PRIORITY_NORMAL)
      expect([agentProcess, shellProcess].map((child) => getPriority(child.pid!))).toEqual([constants.priority.PRIORITY_NORMAL, constants.priority.PRIORITY_NORMAL])
      const context = await world()
      seedRecords(context, [
        recordOf(context, 'claude', { kind: 'agent', life: 'live', agent: { agentId: 'claude', launchMode: 'new', nativeSessionId: 'claude-conversation' } }),
        recordOf(context, 'shell', { life: 'live' }),
      ])
      context.runtimes.set('claude', runtime('claude', { pid: agentProcess.pid }))
      context.runtimes.set('shell', runtime('shell', { pid: shellProcess.pid }))
      context.publishDescriptor()
      let level: 'below-normal' | 'normal' = 'below-normal'
      const client = clientOf(context, { processPriorityOf: () => level })
      await client.start()
      await writable(client)

      await vi.waitFor(() => expect(getPriority(agentProcess.pid!)).toBe(constants.priority.PRIORITY_BELOW_NORMAL), { timeout: 10_000 })
      expect(getPriority(shellProcess.pid!)).toBe(constants.priority.PRIORITY_NORMAL)
      // The setting taken back reaches the live session by the next listing.
      level = 'normal'
      await vi.waitFor(() => expect(getPriority(agentProcess.pid!)).toBe(constants.priority.PRIORITY_NORMAL), { timeout: 10_000 })
      expect(client.errors).toEqual([])
    } finally {
      agentProcess.kill()
      shellProcess.kill()
    }
  }, 20_000)

  it('restores only runtimes alive before an explicit Host restart, using the same agent conversations', async () => {
    const context = await world()
    seedRecords(context, [
      recordOf(context, 'claude', { kind: 'agent', life: 'live', agent: { agentId: 'claude', launchMode: 'new', nativeSessionId: 'claude-conversation', initialPrompt: 'do not replay this' } }),
      recordOf(context, 'codex', { kind: 'agent', life: 'live', agent: { agentId: 'codex', launchMode: 'fork', nativeSessionId: 'codex-conversation', nativeSessionIdSource: 'codex-app-server' } }),
      recordOf(context, 'shell', { life: 'live', color: 'green', note: 'keep me' }),
      recordOf(context, 'ended', {}),
      recordOf(context, 'lost', { life: 'lost' }),
    ])
    for (const id of ['claude', 'codex', 'shell']) context.runtimes.set(id, runtime(id))
    context.runtimes.set('ended', runtime('ended', { alive: false }))
    context.publishDescriptor()
    const client = clientOf(context, { spawnPublishes: true })
    await client.start()
    await writable(client)
    const replacement = await replacementHost(context)
    const held = replacement.hold('controller.acquire')
    const restarting = client.manager.restartHost('fake-host-1')
    try {
      await vi.waitFor(() => expect(client.manager.snapshot().host.hostInstanceId).toBe('replacement-host'), { timeout: 5_000 })
      expect(replacement.calls.filter((call) => call.name === 'runtime.create')).toEqual([])
    } finally {
      held.release()
    }
    expect(await restarting).toEqual({ ok: true, value: { warnings: [] } })
    const launches = replacement.calls.filter((call) => call.name === 'runtime.create')
    expect(launches.map((call) => call.body.runtimeSessionId)).toEqual(['claude', 'codex', 'shell'])
    expect(JSON.stringify(launches[0]?.body.launch)).toContain('claude-conversation')
    const codexLaunch = launches[1]?.body.launch as RuntimeLaunchSpec
    const launchFile = JSON.parse(readFileSync(codexLaunch.args.at(-1)!, 'utf8')) as {client: {args: string[]}}
    expect(launchFile.client.args).toContain('codex-conversation')
    expect(JSON.stringify(launches)).not.toContain('do not replay this')
    for (const id of ['claude', 'codex', 'shell']) expect(sessionOf(client, id)?.life).toBe('live')
    expect(sessionOf(client, 'ended')?.life).toBe('ended')
    expect(sessionOf(client, 'lost')?.life).toBe('lost')
    expect(sessionOf(client, 'shell')).toMatchObject({ color: 'green', note: 'keep me' })
    expect(await client.manager.restartHost('fake-host-1')).toMatchObject({ ok: false, code: 'host-unreachable' })
    expect(client.spawns()).toBe(1)
  }, 20_000)

  it('continues restoring other sessions when one replacement launch is refused', async () => {
    const context = await world()
    seedRecords(context, ['bad', 'good'].map((id) => recordOf(context, id, { life: 'live' })))
    for (const id of ['bad', 'good']) context.runtimes.set(id, runtime(id))
    context.publishDescriptor()
    const client = clientOf(context, { spawnPublishes: true })
    await client.start()
    await writable(client)
    const replacement = await replacementHost(context)
    const runtimes: RuntimeSessionInfo[] = []
    replacement.handle('runtime.create', (body) => {
      if (body.runtimeSessionId === 'bad') return { status: 400, body: { error: 'launch rejected' } }
      const session = runtime(String(body.runtimeSessionId))
      runtimes.push(session)
      return { body: { session, hostInstanceId: 'replacement-host' } satisfies RuntimeResult }
    })
    replacement.handle('runtime.list', () => ({ body: { sessions: runtimes, throughRevision: 0, hostInstanceId: 'replacement-host' } }))
    expect(await client.manager.restartHost('fake-host-1')).toMatchObject({ ok: false, code: 'op-rejected', detail: expect.stringContaining('bad') })
    expect(sessionOf(client, 'good')?.life).toBe('live')
    expect(sessionOf(client, 'bad')?.life).toBe('lost')
  }, 20_000)

  // The worker lived until the restart, so the restore continues its lifetime (UA1-J13-3).
  it('keeps the history and script runs of a restored worktree session in any phase, kept included', async () => {
    const context = await world()
    svnAvailable(context.root)
    const worktreePath = join(context.root, '.worktrees', 'kept')
    mkdirSync(worktreePath, { recursive: true })
    const entry = (runId: string) => ({ runId, phase: 'after' as const, scriptId: 'checks' as const, name: 'tests', title: `tests ${runId}`,
      commands: ['node check.js'], startedAt: 1_000, endedAt: 2_000, exitCode: 1, outcome: 'failed' as const,
      log: { state: 'saved' as const, bytes: 4, truncated: false } })
    // The current Keep section and its buttons are drawn from this outcome (UA1-J14-6).
    const kept = { result: 'not-committed' as const, revisions: [], main: 'none' as const, worktree: 'kept' as const,
      lines: ['Worktree kept. Nothing published'], at: 3_000 }
    seedRecords(context, [
      recordOf(context, 'kept', { kind: 'agent', life: 'live', agent: { agentId: 'claude', launchMode: 'new', nativeSessionId: 'kept-conversation' },
        worktree: { kind: 'svn', repositoryRoot: context.root, worktreePath, branch: 'url', baseCommit: 'r1' },
        worktreeLifecycle: { version: 3, actionId: 'kept-action', phase: 'kept', outOfDate: 0, journal: [], facts: { worker: { liveness: 'alive', resumeFailures: 0 } } },
        worktreeOutcome: kept, scriptRuns: [entry('kept-run')] }),
    ])
    context.runtimes.set('kept', runtime('kept'))
    context.publishDescriptor()
    const client = clientOf(context, { spawnPublishes: true })
    await client.start()
    await writable(client)
    await replacementHost(context)
    expect(await client.manager.restartHost('fake-host-1')).toEqual({ ok: true, value: { warnings: [] } })
    expect(sessionOf(client, 'kept')?.life).toBe('live')
    expect(storedRecord(context, 'kept')?.scriptRuns?.map((run) => run.runId)).toEqual(['kept-run'])
    expect(storedRecord(context, 'kept')?.pendingKeepsHistory).toBeUndefined()
    expect(storedRecord(context, 'kept')?.worktreeOutcome).toEqual(kept)
  }, 20_000)

  /*
   * A worktree worker comes back through its liveness inside the restart's own reconcile. The restore
   * after it read that session again, was refused by the running Finish and called the restart failed
   * although the worker was live (UA1-J10-6). What the old Host could not stop is in the answer.
   */
  it('reads a worker its liveness already resumed as restored and carries what the old Host could not stop', async () => {
    const context = await world()
    svnAvailable(context.root)
    const worktreePath = join(context.root, '.worktrees', 'w1')
    mkdirSync(worktreePath, { recursive: true })
    seedRecords(context, [recordOf(context, 'w1', {
      kind: 'agent', life: 'live', agent: { agentId: 'claude', launchMode: 'new', nativeSessionId: 'w1-conversation' },
      worktree: { kind: 'svn', repositoryRoot: context.root, worktreePath, branch: 'url', baseCommit: 'r1' },
      worktreeLifecycle: { version: 0, actionId: null, phase: 'active', outOfDate: 0, journal: [], facts: {
        worker: { liveness: 'alive', resumeFailures: 0 },
      } },
    })])
    context.runtimes.set('w1', runtime('w1'))
    context.publishDescriptor()
    const client = clientOf(context, { spawnPublishes: true })
    await client.start()
    await writable(client)
    await replacementHost(context)
    const file = HostDescriptorPaths.descriptorFile(context.configIdentity, 'development')
    context.host.handle('host.stop', () => {
      context.host.publish({ kind: 'host-stopping' })
      rmSync(file)
      return { body: { stopping: true, live: 1, warnings: ['run-1: descendant 88824 survived'] } }
    })
    // The Finish holds the worktree, which refuses a plain reopen and lets the worker's own resume through.
    const finishing = vi.spyOn(SessionLifecycle.prototype as unknown as { finishingRefusal(record: SessionRecord): unknown },
      'finishingRefusal').mockImplementation((record) => record.sessionId === 'w1'
      ? { ok: false, code: 'merge-pending', detail: 'Session w1: the finish of its worktree is checks; wait for it to end' }
      : null)
    try {
      expect(await client.manager.restartHost('fake-host-1'))
        .toEqual({ ok: true, value: { warnings: ['run-1: descendant 88824 survived'] } })
    } finally { finishing.mockRestore() }
    expect(sessionOf(client, 'w1')?.life).toBe('live')
  }, 20_000)

  it.each([
    { kind: 'agent' as const, agent: { agentId: 'codex' as const, launchMode: 'new' as const } },
    {
      commands: [{ command: 'install', cwd: 'unused' }],
      scriptOf: { sessionId: 'parent', phase: 'before' as const, scriptId: 'setup' as const, name: 'setup' },
    },
  ])('keeps the old Host alive if a running session cannot be restored: %j', async (overrides) => {
    const context = await world()
    seedRecords(context, [recordOf(context, 's1', { life: 'live', ...overrides })])
    context.runtimes.set('s1', runtime('s1'))
    context.publishDescriptor()
    const client = clientOf(context, { codexHome: join(context.root, 'empty-codex') })
    await client.start()
    await writable(client)
    expect(await client.manager.restartHost('fake-host-1')).toMatchObject({ ok: false, code: 'live-refused' })
    expect(context.host.calls.some((call) => call.name === 'host.stop')).toBe(false)
    expect(sessionOf(client, 's1')?.life).toBe('live')
    expect(client.spawns()).toBe(0)
  })

  it('reports every non-resumable session and leaves every runtime running', async () => {
    const context = await world()
    seedRecords(context, [
      recordOf(context, 'legacy', { kind: 'agent', life: 'live', title: 'Legacy Codex', agent: {
        agentId: 'codex', launchMode: 'new', unverifiedNativeSessionId: 'old-guessed-id',
      } }),
      recordOf(context, 'unnamed', { kind: 'agent', life: 'live', title: 'Unnamed Codex', agent: {
        agentId: 'codex', launchMode: 'new',
      } }),
      recordOf(context, 'shell', { life: 'live' }),
    ])
    for (const id of ['legacy', 'unnamed', 'shell']) context.runtimes.set(id, runtime(id))
    context.publishDescriptor()
    const client = clientOf(context, { codexHome: join(context.root, 'empty-codex') })
    await client.start()
    await writable(client)
    const result = await client.manager.restartHost('fake-host-1')
    expect(result).toMatchObject({ ok: false, code: 'live-refused' })
    if (result.ok) throw new Error('Restart should have been refused')
    expect(result.detail).toContain('Legacy Codex (legacy)')
    expect(result.detail).toContain('old inferred Codex identity is unverified')
    expect(result.detail).toContain('Unnamed Codex (unnamed)')
    expect(result.detail).toContain('Codex never reported the id')
    expect(context.host.calls.some((call) => call.name === 'host.stop')).toBe(false)
    for (const id of ['legacy', 'unnamed', 'shell']) expect(sessionOf(client, id)?.life).toBe('live')
    expect(client.spawns()).toBe(0)
  })

  it('answers the path of a saved log only for a run its parent history names', async () => {
    const context = await world()
    const entry = {
      runId: 'r-saved', phase: 'before' as const, scriptId: 'setup' as const, name: 'setup', title: 'Setup p',
      commands: ['pnpm install'], startedAt: 1_000, endedAt: 2_000, exitCode: 0, outcome: 'succeeded' as const,
      log: { state: 'saved' as const, bytes: 4, truncated: false },
    }
    seedRecords(context, [recordOf(context, 'p', { life: 'live', scriptRuns: [entry] })])
    const folder = join(OrchestratorPaths.scriptLogsDirectory(context.configIdentity, 'development'), 'p')
    mkdirSync(folder, { recursive: true })
    writeFileSync(join(folder, 'r-saved.log'), 'done', 'utf8')
    writeFileSync(join(folder, 'r-stray.log'), 'never settled', 'utf8')
    const client = clientOf(context)

    expect(await client.manager.scriptLogOf('p', 'r-saved')).toEqual({ ok: true, value: { path: join(folder, 'r-saved.log') } })
    expect(await client.manager.scriptLogOf('p', 'r-stray')).toMatchObject({ ok: false, code: 'not-found' })
    expect(await client.manager.scriptLogOf('gone', 'r-saved')).toMatchObject({ ok: false, code: 'not-found' })
  })

  it('answers the worktree results of sessions that are gone, sweeps the stale ones and acknowledges one', async () => {
    const context = await world()
    const directory = OrchestratorPaths.worktreeResultsDirectory(context.configIdentity, 'development')
    mkdirSync(directory, { recursive: true })
    const resultOf = (actionId: string, at: number): Record<string, unknown> => ({
      actionId, action: 'discard', result: 'discarded', sessionId: 'removed-long-ago', title: 'gone', tag: 'run-7',
      worktreePath: 'Q:/Work/App/.worktrees/014-gone', mainCopy: 'Q:/Work/App', directoryId: null, removal: 'removed',
      revisions: [], lines: [], logs: [], notify: null, at, acknowledgedAt: null,
    })
    writeFileSync(join(directory, 'fresh.json'), JSON.stringify(resultOf('fresh', Date.now())), 'utf8')
    writeFileSync(join(directory, 'stale.json'), JSON.stringify(resultOf('stale', Date.now() - 31 * 86_400_000)), 'utf8')
    const client = clientOf(context)

    expect(valueOf(await client.manager.worktreeResults({ tag: 'run-7' })).results).toEqual([
      expect.objectContaining({ actionId: 'fresh', sessionId: 'removed-long-ago', holdsLanded: null }),
    ])
    expect(existsSync(join(directory, 'stale.json'))).toBe(false)
    expect(await client.manager.acknowledgeWorktreeResult('fresh')).toEqual({ ok: true, value: { actionId: 'fresh' } })
    expect(valueOf(await client.manager.worktreeResults({ unacknowledged: true })).results).toEqual([])
    expect(client.manager.worktreeResultsStore().list({}).map((result) => result.actionId)).toEqual(['fresh'])
  })

  it('shares proofs within one response, keeps a proven landing on the result and proves a changed one again', async () => {
    const context = await world()
    const client = clientOf(context)
    const result: WorktreeResultRecord = {
      actionId: 'landed', action: 'finish', result: 'committed', sessionId: 'gone', title: 'gone', tag: 'first',
      worktreePath: join(context.root, '.worktrees', 'gone'), mainCopy: context.root, directoryId: null, removal: 'removed',
      revisions: [{ repository: 'https://svn.test/app', revision: 50, label: 'receipt', paths: ['/a'] }],
      lines: [], logs: [], notify: null, at: Date.now(), acknowledgedAt: null,
    }
    const proof = vi.spyOn(SvnWorktreeManager.prototype, 'landingProof').mockResolvedValue({ ok: true, value: { holds: false, reason: 'a still at r40 (normal)' } })
    const holds = async (filter: WorktreeResultsFilter = {}) => valueOf(await client.manager.worktreeResults(filter)).results.map((row) => row.holdsLanded)
    try {
      await client.manager.worktreeResultsStore().put(result)
      await client.manager.worktreeResultsStore().put({ ...result, actionId: 'duplicate', tag: 'second' })
      expect(await holds({ includeLandingProof: false })).toEqual([null, null])
      expect(proof).not.toHaveBeenCalled()
      expect(await holds()).toEqual([false, false])
      expect(proof).toHaveBeenCalledTimes(1)
      proof.mockResolvedValue({ ok: true, value: { holds: true } })
      expect(await holds()).toEqual([true, true])
      expect(proof).toHaveBeenCalledTimes(2)
      expect(client.manager.worktreeResultsStore().list({}).map((row) => row.landedAt)).toEqual([expect.any(Number), expect.any(Number)])

      proof.mockResolvedValue({ ok: true, value: { holds: false, reason: 'a still at r40 (normal)' } })
      expect(await holds()).toEqual([true, true])
      expect(valueOf(await clientOf(context).manager.worktreeResults({ tag: 'second' })).results[0].holdsLanded).toBe(true)
      await client.manager.worktreeResultsStore().put({ ...result, actionId: 'duplicate', tag: 'second', lines: ['removed'] })
      expect(await holds({ tag: 'second' })).toEqual([true])
      expect(proof).toHaveBeenCalledTimes(2)

      const poll = new LandedRows({ svn: new SvnWorktreeManager(new SvnInvoker()), now: () => 1_000 })
      expect(poll.claimHolds(result.mainCopy)).toBe(true)
      expect(await poll.holds(result.mainCopy, result.revisions)).toBe(false)
      expect(poll.infoOf(result.mainCopy, result.revisions).reason).toBe('a still at r40 (normal)')
      expect(poll.claimHolds(result.mainCopy)).toBe(false)

      for (const changed of [
        { mainCopy: join(context.root, 'another') },
        { revisions: [{ ...result.revisions[0], revision: 51 }] },
        { revisions: [{ ...result.revisions[0], paths: ['/b'] }] },
        { revisions: [{ ...result.revisions[0], repository: 'https://svn.test/other' }] },
        { revisions: [{ ...result.revisions[0], paths: undefined }] },
      ]) {
        await client.manager.worktreeResultsStore().put({ ...result, ...changed })
        expect(await holds({ tag: 'first' })).toEqual([false])
      }
      expect(proof).toHaveBeenCalledTimes(8)
    } finally { proof.mockRestore() }
  })

  it('reads mainUpdating from the live UPDATE of the result\'s session, across a client restart, until the receipt is saved', async () => {
    const context = await world()
    // An UPDATE no drive takes up again by itself: it waits for the person after an svn failure.
    seedRecords(context, [recordOf(context, 'worker', { svnAction: { kind: 'update-main', actionId: 'update-1', stage: 'updating', root: context.root,
      checks: [], checkCursor: 0, rootCursor: 0, rounds: { incoming: 0, outOfDate: 0, lock: 0 }, evidence: [], requestedBy: 'window', startedAt: 1_000,
      needs: { kind: 'svn-failed', reason: 'offline', at: 2_000 } } })])
    const result: WorktreeResultRecord = {
      actionId: 'finish-1', action: 'finish', result: 'committed', sessionId: 'worker', title: 'worker', tag: 'run-8',
      worktreePath: join(context.root, '.worktrees', 'worker'), mainCopy: context.root, directoryId: null, removal: 'removed',
      revisions: [{ repository: 'https://svn.test/app', revision: 50, label: 'receipt' }],
      lines: [], logs: [], notify: null, at: Date.now(), acknowledgedAt: null,
    }
    const proof = vi.spyOn(SvnWorktreeManager.prototype, 'landingProof').mockResolvedValue({ ok: true, value: { holds: false, reason: 'not updated' } })
    const read = async (client: ReturnType<typeof clientOf>) => valueOf(await client.manager.worktreeResults({})).results
      .map((row) => ({ actionId: row.actionId, mainUpdating: row.mainUpdating, holdsLanded: row.holdsLanded }))
    try {
      const client = clientOf(context)
      await client.manager.worktreeResultsStore().put(result)
      await client.manager.worktreeResultsStore().put({ ...result, actionId: 'finish-gone', sessionId: 'removed-before-update' })
      expect(await read(client)).toEqual([
        { actionId: 'finish-1', mainUpdating: true, holdsLanded: false },
        { actionId: 'finish-gone', mainUpdating: false, holdsLanded: false },
      ])
      await client.stop()

      const restarted = clientOf(context)
      expect((await read(restarted))[0]).toEqual({ actionId: 'finish-1', mainUpdating: true, holdsLanded: false })
      proof.mockResolvedValue({ ok: true, value: { holds: true } })
      await restarted.manager.worktreeResultsStore().put({ ...result, main: { revision: 50, by: 'person', at: 3_000 } })
      expect((await read(restarted))[0]).toEqual({ actionId: 'finish-1', mainUpdating: false, holdsLanded: true })
    } finally { proof.mockRestore() }
  })

  it.each([false, null])('retries a result proof of %s on the next read until it holds, then keeps it', async (holds) => {
    const context = await world()
    const client = clientOf(context)
    const proof = vi.spyOn(SvnWorktreeManager.prototype, 'landingProof').mockResolvedValue(holds === null
      ? { ok: false, code: 'svn-failed', detail: 'offline' }
      : { ok: true, value: { holds, reason: 'not updated' } })
    try {
      await client.manager.worktreeResultsStore().put({
        actionId: 'pending', action: 'finish', result: 'committed', sessionId: 'gone', title: 'gone', tag: null,
        worktreePath: join(context.root, '.worktrees', 'gone'), mainCopy: context.root, directoryId: null, removal: 'removed',
        revisions: [{ repository: 'https://svn.test/app', revision: 50, label: 'receipt' }],
        lines: [], logs: [], notify: null, at: Date.now(), acknowledgedAt: null,
      })
      for (let read = 0; read < 2; read++)
        expect(valueOf(await client.manager.worktreeResults({})).results[0].holdsLanded).toBe(holds)
      expect(proof).toHaveBeenCalledTimes(2)
      proof.mockResolvedValue({ ok: true, value: { holds: true } })
      for (let read = 0; read < 2; read++)
        expect(valueOf(await client.manager.worktreeResults({})).results[0].holdsLanded).toBe(true)
      expect(proof).toHaveBeenCalledTimes(3)
    } finally { proof.mockRestore() }
  })

  it('starts a requested run under a live session on the operation queue, and draws it as its child', async () => {
    const context = await world()
    seedRecords(context, [recordOf(context, 'p', { life: 'live' })])
    context.runtimes.set('p', runtime('p'))
    context.publishDescriptor()
    const client = clientOf(context)
    await client.start()
    await writable(client)
    await reconciled(client)

    const { runId } = valueOf(await client.manager.runScript('p', { command: 'pnpm test', title: 'tests' }))

    expect(context.host.calls.filter((call) => call.name === 'runtime.create')).toHaveLength(1)
    // The snapshot is true by the time the call returns: the operation queue reconciled after it.
    expect(sessionOf(client, runId)).toMatchObject({
      life: 'live',
      title: 'tests',
      script: { parentId: 'p', phase: 'inner', scriptId: 'requested' },
      setupFor: 'p',
    })
    expect(sessionOf(client, 'p')?.scripts?.runs).toEqual([expect.objectContaining({ runId, state: 'running', row: true })])
    expect(sessionOf(client, 'p')?.scripts?.badge).toBeUndefined()
    expect(await client.manager.runScript('nobody', { command: 'pnpm test' })).toMatchObject({ ok: false, code: 'not-found' })
  })

  it('stops an own running service through stopScriptRun and refuses another parent or a gated run', async () => {
    const context = await world()
    seedRecords(context, [
      recordOf(context, 'p', { life: 'live' }),
      recordOf(context, 'other', { life: 'live' }),
      recordOf(context, 'w', { life: 'starting', binding: null, pendingOperationId: 'op-w', pendingOperationKind: 'create', pendingSetup: { setupSessionId: 'setup-run' } }),
      recordOf(context, 'setup-run', {
        life: 'live',
        commands: [{ command: 'pnpm install', cwd: context.root }],
        scriptOf: { sessionId: 'w', phase: 'before', scriptId: 'setup', name: 'setup' },
      }),
    ])
    context.runtimes.set('p', runtime('p'))
    context.runtimes.set('other', runtime('other'))
    context.runtimes.set('setup-run', runtime('setup-run'))
    context.publishDescriptor()
    const client = clientOf(context)
    await client.start()
    await writable(client)
    await reconciled(client)

    context.host.handle('runtime.stop', (body) => ({ body: { servedByHostInstanceId: 'fake-host-1', target: body.target, diagnostic: 'stopped' } }))
    const { runId } = valueOf(await client.manager.runScript('p', { kind: 'service', command: 'pnpm dev', title: 'web' }))
    expect(await client.manager.stopScriptRun('other', runId)).toMatchObject({ ok: false, code: 'not-found' })
    expect(await client.manager.stopScriptRun('w', 'setup-run')).toMatchObject({ ok: false, code: 'invalid-spec' })
    expect(await client.manager.stopScriptRun('p', runId)).toEqual({ ok: true, value: undefined })
    expect(context.host.calls.filter((call) => call.name === 'runtime.stop')
      .map((call) => (call.body as { target: { runtimeSessionId: string } }).target.runtimeSessionId)).toContain(runId)
  })

  it('composes the last output line of a running run as its step, and never one for its parent', async () => {
    const context = await world()
    seedRecords(context, [recordOf(context, 'p', { life: 'live' })])
    context.runtimes.set('p', runtime('p'))
    const rows = new Map<string, string[]>()
    context.host.handle('runtime.inspect', (body) => {
      const target = body.target as RuntimeRef
      const session = context.runtimes.get(target.runtimeSessionId)
      if (session === undefined) return { status: 404, body: { error: 'no such runtime' } }
      return {
        body: {
          session,
          projection: { ...session, raw: '', screen: '', screenLines: rows.get(target.runtimeSessionId) ?? [] },
        } satisfies RuntimeInspectResult,
      }
    })
    context.publishDescriptor()
    const client = clientOf(context)
    await client.start()
    await writable(client)
    await reconciled(client)

    const { runId } = valueOf(await client.manager.runScript('p', { command: 'ping -n 30 127.0.0.1', title: 'Ping' }))
    const running = context.runtimes.get(runId)
    if (running === undefined) throw new Error('the fake Host lost the run it created')
    rows.set(runId, ['Pinging 127.0.0.1', '\x1b[1mReply from 127.0.0.1: bytes=32\x1b[0m', ''])
    rows.set('p', ['parent output'])
    context.runtimes.set(runId, { ...running, outputSeq: 3, lastOutputAt: Date.now() })
    context.runtimes.set('p', { ...runtime('p'), outputSeq: 3, lastOutputAt: Date.now() })

    await vi.waitFor(() => expect(sessionOf(client, runId)?.step)
      .toEqual({ text: 'Reply from 127.0.0.1: bytes=32', detail: null, progress: null, startedAt: null }), { timeout: 10_000 })
    expect(sessionOf(client, 'p')).not.toHaveProperty('step')

    context.runtimes.set(runId, { ...running, outputSeq: 3, alive: false, exitCode: 0 })
    await vi.waitFor(() => expect(sessionOf(client, runId)).not.toHaveProperty('step'), { timeout: 10_000 })
    expect(client.errors).toEqual([])
  }, 20_000)

  it('drops the live line of a run that ended while the inspect of another run is still out', async () => {
    const context = await world()
    seedRecords(context, [recordOf(context, 'p', { life: 'live' })])
    context.runtimes.set('p', runtime('p'))
    const rows = new Map<string, string[]>()
    context.host.handle('runtime.inspect', (body) => {
      const target = body.target as RuntimeRef
      const session = context.runtimes.get(target.runtimeSessionId)
      if (session === undefined) return { status: 404, body: { error: 'no such runtime' } }
      return {
        body: {
          session,
          projection: { ...session, raw: '', screen: '', screenLines: rows.get(target.runtimeSessionId) ?? [] },
        } satisfies RuntimeInspectResult,
      }
    })
    context.publishDescriptor()
    const client = clientOf(context)
    await client.start()
    await writable(client)
    await reconciled(client)

    const ended = valueOf(await client.manager.runScript('p', { command: 'ping -n 30 127.0.0.1', title: 'Ping' })).runId
    const slow = valueOf(await client.manager.runScript('p', { command: 'pnpm test', title: 'Tests' })).runId
    const endedRuntime = context.runtimes.get(ended)
    const slowRuntime = context.runtimes.get(slow)
    if (endedRuntime === undefined || slowRuntime === undefined) throw new Error('the fake Host lost a run it created')
    rows.set(ended, ['Reply from 127.0.0.1'])
    rows.set(slow, ['test 1'])
    context.runtimes.set(ended, { ...endedRuntime, outputSeq: 3, lastOutputAt: Date.now() })
    context.runtimes.set(slow, { ...slowRuntime, outputSeq: 3, lastOutputAt: Date.now() })
    await vi.waitFor(() => {
      expect(sessionOf(client, ended)?.step?.text).toBe('Reply from 127.0.0.1')
      expect(sessionOf(client, slow)?.step?.text).toBe('test 1')
    }, { timeout: 10_000 })

    const inspectsOf = (runtimeSessionId: string): number => context.host.calls
      .filter((call) => call.name === 'runtime.inspect' && (call.body.target as RuntimeRef).runtimeSessionId === runtimeSessionId).length
    const before = inspectsOf(slow)
    const held = context.host.hold('runtime.inspect')
    rows.set(slow, ['test 2'])
    context.runtimes.set(slow, { ...slowRuntime, outputSeq: 4, lastOutputAt: Date.now() })
    await vi.waitFor(() => expect(inspectsOf(slow)).toBe(before + 1), { timeout: 10_000 })
    context.runtimes.set(ended, { ...endedRuntime, outputSeq: 3, alive: false, exitCode: 0 })

    await vi.waitFor(() => expect(sessionOf(client, ended)?.life).toBe('ended'), { timeout: 10_000 })
    expect(sessionOf(client, ended)).not.toHaveProperty('step')
    expect(sessionOf(client, slow)?.step?.text).toBe('test 1')
    held.release()
    await vi.waitFor(() => expect(sessionOf(client, slow)?.step?.text).toBe('test 2'), { timeout: 10_000 })
    expect(sessionOf(client, ended)).not.toHaveProperty('step')
    expect(client.errors).toEqual([])
  }, 30_000)

  it.each([
    { source: 'cli', captured: false },
    { source: undefined, captured: false },
    { source: 'exec', captured: false },
    { source: { subagent: 'review' }, captured: false },
  ])('never associates a legacy tab with a rollout found on startup: %j', async ({ source, captured }) => {
    const context = await world()
    const codexHome = join(context.root, 'codex-home')
    const conversationId = '019f4bf7-b5d8-74b0-9175-a5a5938a4082'
    const createdAt = Date.now() - 3_600_000
    writeCodexRollout(context, codexHome, conversationId, createdAt + 1_000, { source })
    seedRecords(context, [recordOf(context, 'codex-old', {
      kind: 'agent',
      agent: { agentId: 'codex', launchMode: 'new' },
      life: 'lost',
      createdAt,
    })])
    const client = clientOf(context, { codexHome })

    await client.start()

    expect(client.manager.debugStatus().reconcile.lastReason).toBe('poll')
    expect(storedRecord(context, 'codex-old')?.agent?.nativeSessionId).toBe(captured ? conversationId : undefined)
    expect(client.errors).toEqual([])
  }, 20_000)

  it('answers the catalog project of a session, the main copy for a worktree and null outside the catalog', async () => {
    const context = await world()
    const projectPath = join(context.categoryRoot, 'Alpha')
    seedRecords(context, [
      recordOf(context, 'inside', { directory: { mode: 'adHoc', path: join(projectPath, 'docs') } }),
      recordOf(context, 'worktree', {
        directory: { mode: 'project', categoryId: 'code', projectPath },
        worktree: { kind: 'svn', worktreePath: join(context.root, 'trees', 'alpha-1'), repositoryRoot: projectPath, branch: 'url', baseCommit: 'r1' },
      }),
      recordOf(context, 'outside', {}),
    ])
    const client = clientOf(context)

    expect(await client.manager.catalogProject('inside')).toEqual({ ok: true, value: projectPath })
    expect(await client.manager.catalogProject('worktree')).toEqual({ ok: true, value: projectPath })
    expect(await client.manager.catalogProject('outside')).toEqual({ ok: true, value: null })
    expect(await client.manager.catalogProject('unknown')).toMatchObject({ ok: false, code: 'unknown-session' })
    expect(await client.manager.catalogProjectOf(join(projectPath, 'docs', 'architecture'))).toBe(projectPath)
    expect(await client.manager.catalogProjectOf(context.root)).toBeNull()
    expect(client.spawns()).toBe(0)
  })

  it('lists recorded agent history without finding transcripts or starting the Host', async () => {
    const context = await world()
    const directory = { mode: 'project' as const, categoryId: 'code', projectPath: join(context.categoryRoot, 'Alpha') }
    const agent = { agentId: 'claude' as const, launchMode: 'new' as const, nativeSessionId: 'native', model: 'saved-model' }
    seedRecords(context, [
      recordOf(context, 'recorded', { kind: 'agent', directory, agent, title: 'Recorded title', createdAt: 1_000, endedAt: 3_000 }),
      recordOf(context, 'nested', {
        kind: 'agent', agent: { ...agent, nativeSessionId: 'nested-native' },
        directory: { ...directory, projectPath: join(context.categoryRoot, 'Container', 'Nested') },
      }),
      recordOf(context, 'lost', { kind: 'agent', directory, agent: { ...agent, nativeSessionId: 'lost-native', model: undefined }, life: 'lost', createdAt: 500 }),
      recordOf(context, 'shell', { directory }),
      recordOf(context, 'unnamed', { kind: 'agent', directory, agent: { agentId: 'codex', launchMode: 'new' } }),
      recordOf(context, 'outside', { kind: 'agent', agent }),
    ])
    const resolveTranscript = vi.fn()
    const client = clientOf(context, { transcripts: { resolve: resolveTranscript } })
    const history = await client.manager.localHistory()
    expect(history).toHaveLength(3)
    expect(history.find((row) => row.nativeSessionId === 'native')).toEqual({
      sessionId: 'recorded',
      category: { id: 'code', label: 'Code', path: context.categoryRoot },
      project: { kind: 'project', categoryId: 'code', projectName: 'Alpha', projectPath: directory.projectPath },
      agentId: 'claude', nativeSessionId: 'native', title: 'Recorded title', model: 'saved-model',
      createdAt: 1_000, lastActivity: null, endedAt: 3_000, active: false,
    })
    expect(history.find((row) => row.nativeSessionId === 'lost-native')).toMatchObject({ lastActivity: null, model: null, active: false })
    expect(history.find((row) => row.nativeSessionId === 'nested-native')?.project).toMatchObject({
      projectName: 'Container/Nested', projectPath: join(context.categoryRoot, 'Container', 'Nested'),
    })
    expect(resolveTranscript).not.toHaveBeenCalled()
    expect(client.spawns()).toBe(0)
    expect(context.runtimes.size).toBe(0)
  })

  it('orders default Finish ending as proposal > .worktree.json > Settings > remove (WS-RES-13)', async () => {
    const context = await world()
    const repoRoot = join(context.categoryRoot, 'EndingApp')
    const wtRoot = join(repoRoot, '.worktrees', '014-ending')
    mkdirSync(wtRoot, { recursive: true })
    const sha = 'a'.repeat(64)
    const review = { version: 1, selection: ['a.txt'], hashes: { 'a.txt': sha }, message: '[EndingApp] Fix', source: 'person-local' as const, acknowledged: [], headMovedBy: 0 }
    const preparation = { format: 1 as const, manifest: 'f', content: sha, metadata: sha, commands: sha, checks: 'none' as const, checkedAt: 1, attempt: 0 }
    seedRecords(context, [
      recordOf(context, 'wt-ending', {
        kind: 'agent',
        title: '014 - ending',
        life: 'ended',
        binding: null,
        directory: { mode: 'adHoc', path: wtRoot },
        agent: { agentId: 'claude', launchMode: 'new', nativeSessionId: 'native-ending', nativeSessionIdSource: 'claude-statusline' },
        worktree: { kind: 'svn', worktreePath: wtRoot, repositoryRoot: repoRoot, branch: 'svn://r/app', baseCommit: 'r1' },
        worktreeLifecycle: {
          version: 1,
          actionId: 'act-1',
          phase: 'waiting',
          step: 'reviewing',
          review,
          preparation,
          wait: { kind: 'review', reason: 'ready', at: 1 },
          outOfDate: 0,
          journal: [],
          facts: { worker: { liveness: 'alive', resumeFailures: 0 } },
          execution: { root: wtRoot, requestedBy: 'window', startedAt: 1, checkCursor: 0, rootCursor: 0, checks: [], evidence: [] },
        },
      }),
    ])
    let proposedEnding: FinishEnding | null = 'continue'
    let settingsEnding: FinishEnding | undefined = 'keep'
    const client = clientOf(context, {
      platformSettingsOf: () => ({ ...SetupFamilies.defaultPlatformSettings(), ...(settingsEnding === undefined ? {} : { finishEnding: settingsEnding }) }) as ReturnType<typeof SetupFamilies.defaultPlatformSettings>,
    })
    client.manager.setReviewPort({
      propose: async () => ({ ok: true, value: { scopeRoot: wtRoot } }),
      proposalEndingOf: () => proposedEnding,
      forgetProposal: () => undefined,
    })
    await client.manager.start()
    expect(client.errors).toEqual([])
    const defaultEndingOf = (): FinishEnding | undefined => {
      const actions = sessionOf(client, 'wt-ending')?.actions?.sections.flatMap((section) => section.actions) ?? []
      return actions.find((action) => action.requiresCommit === true && action.primary === true)?.ending
    }
    const recompose = (): void => { (client.manager as unknown as { recompose(): void }).recompose() }
    const configPath = join(repoRoot, '.worktree.json')

    // 1. Proposal wins over .worktree.json and Settings.
    writeFileSync(configPath, JSON.stringify({ finishEnding: 'keep' }), 'utf8')
    recompose()
    expect(defaultEndingOf()).toBe('continue')

    // 2. Without proposal, .worktree.json wins over Settings.
    proposedEnding = null
    settingsEnding = 'continue'
    recompose()
    expect(defaultEndingOf()).toBe('keep')

    // 3. Without proposal or .worktree.json, Settings wins over fallback.
    rmSync(configPath)
    recompose()
    expect(defaultEndingOf()).toBe('continue')

    // 4. Without proposal, .worktree.json, or Settings, falls back to 'remove'.
    settingsEnding = undefined
    recompose()
    expect(defaultEndingOf()).toBe('remove')
  })

  it('titles worktree session tabs after the project and never .worktrees (WS-UI-16)', async () => {
    const context = await world()
    const catalogProject = join(context.categoryRoot, 'Alpha')
    const catalogWt = join(catalogProject, '.worktrees', '014-fix')
    const adHocProject = join(context.root, 'Standalone')
    const adHocWt = join(adHocProject, '.worktrees', '015-task')
    const groupProject = join(context.categoryRoot, 'GroupRoot')
    const groupWt = join(groupProject, '.worktrees', '016-grp')
    const agent = { agentId: 'claude' as const, launchMode: 'new' as const }
    seedRecords(context, [
      recordOf(context, 'wt-catalog', {
        kind: 'agent',
        agent,
        title: '014 - fix login',
        directory: { mode: 'adHoc', path: catalogWt },
        worktree: { kind: 'svn', worktreePath: catalogWt, repositoryRoot: catalogProject, branch: 'svn://r/alpha', baseCommit: 'r1' },
      }),
      recordOf(context, 'wt-adhoc', {
        kind: 'agent',
        agent,
        title: '015 - standalone task',
        directory: { mode: 'adHoc', path: adHocWt },
        worktree: { kind: 'svn', worktreePath: adHocWt, repositoryRoot: adHocProject, branch: 'svn://r/standalone', baseCommit: 'r1' },
      }),
      recordOf(context, 'wt-group', {
        kind: 'agent',
        agent,
        title: '016 - group member',
        directory: { mode: 'adHoc', path: join(groupWt, 'WebApp') },
        worktree: { kind: 'svn', worktreePath: groupWt, repositoryRoot: groupProject, cwdSubpath: 'WebApp', branch: 'svn://r/group', baseCommit: 'r1' },
      }),
    ])
    const client = clientOf(context)
    await client.manager.start()
    expect(client.errors).toEqual([])

    for (const [id, expected] of [
      ['wt-catalog', 'Alpha - 014 - fix login'],
      ['wt-adhoc', 'Standalone - 015 - standalone task'],
      ['wt-group', 'GroupRoot - 016 - group member'],
    ] as const) {
      const tabTitle = sessionOf(client, id)?.tabTitle
      expect(tabTitle).toBe(expected)
      expect(tabTitle).not.toContain('.worktrees')
    }
  })

})
