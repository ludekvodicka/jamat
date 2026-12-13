import { describe, expect, it, vi } from 'vitest'
import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { OrchestratorPaths } from '../shared/orchestratorPaths'
import { createSessionManagerFixture } from './fixtures/sessionManagerFixture'

describe('lib-orchestrator/sessionManager/sessionManager', () => {
  const { runtime, unretriedHeldFiles, writable, world, clientOf, valueOf, sessionOf, screenOf, seedRecords, recordOf, storedRecord } = createSessionManagerFixture()

  it('publishes background for native shells and shellsRunning only for an idle agent with a live service', async () => {
    const context = await world()
    context.publishDescriptor()
    const client = clientOf(context)
    await client.start()
    await writable(client)
    const created = valueOf(await client.manager.createSession({
      kind: 'agent',
      directory: { mode: 'adHoc', path: context.root },
      agent: { agentId: 'claude', mode: 'new' },
    }))
    const running = context.runtimes.get(created.sessionId)
    if (!running) throw new Error('the fake Host lost the runtime it created')

    // Idle with no service: plain idle.
    context.screens.set(created.sessionId, screenOf('claude-live-idle.json'))
    context.runtimes.set(created.sessionId, { ...running, outputSeq: 7, lastOutputAt: Date.now() - 20_000 })
    await vi.waitFor(() => {
      const info = sessionOf(client, created.sessionId)
      expect(info?.activity).toBe('idle')
      expect(info?.shellsRunning).toBeUndefined()
    }, { timeout: 10_000 })

    // A live requested run does not set shellsRunning.
    const requested = valueOf(await client.manager.runScript(created.sessionId, { command: 'npm test', title: 'tests' }))
    await vi.waitFor(() => {
      const info = sessionOf(client, created.sessionId)
      expect(info?.activity).toBe('idle')
      expect(info?.shellsRunning).toBeUndefined()
    }, { timeout: 10_000 })
    const requestedRuntime = context.runtimes.get(requested.runId)
    if (!requestedRuntime) throw new Error('the fake Host lost the requested runtime')
    context.runtimes.set(requested.runId, { ...requestedRuntime, alive: false, exitCode: 0, exitedAt: Date.now() })

    // A live service on an idle agent sets shellsRunning.
    const service = valueOf(await client.manager.runScript(created.sessionId, { command: 'npm run dev', title: 'dev', kind: 'service' }))
    await vi.waitFor(() => {
      const info = sessionOf(client, created.sessionId)
      expect(info).toMatchObject({ activity: 'idle', shellsRunning: true })
    }, { timeout: 10_000 })

    // While working with a live service, shellsRunning is omitted; returning to idle restores it and moves the revision.
    context.screens.set(created.sessionId, screenOf('claude-working-spinner.json'))
    context.runtimes.set(created.sessionId, { ...running, outputSeq: 8, lastOutputAt: Date.now() })
    await vi.waitFor(() => {
      const info = sessionOf(client, created.sessionId)
      expect(info?.activity).toBe('working')
      expect(info?.shellsRunning).toBeUndefined()
    }, { timeout: 10_000 })
    const workingRevision = client.manager.snapshot().revision
    context.runtimes.set(created.sessionId, { ...running, outputSeq: 9, lastOutputAt: Date.now() - 20_000 })
    await vi.waitFor(() => {
      const info = sessionOf(client, created.sessionId)
      expect(info).toMatchObject({ activity: 'idle', shellsRunning: true })
      expect(client.manager.snapshot().revision).toBeGreaterThan(workingRevision)
    }, { timeout: 10_000 })

    // Ending the service clears shellsRunning.
    const serviceRuntime = context.runtimes.get(service.runId)
    if (!serviceRuntime) throw new Error('the fake Host lost the service runtime')
    context.runtimes.set(service.runId, { ...serviceRuntime, alive: false, exitCode: 0, exitedAt: Date.now() })
    await vi.waitFor(() => {
      const info = sessionOf(client, created.sessionId)
      expect(info?.activity).toBe('idle')
      expect(info?.shellsRunning).toBeUndefined()
    }, { timeout: 10_000 })

    // Native Claude background shells read background, never idle with shellsRunning.
    context.screens.set(created.sessionId, screenOf('claude-live-background-tasks.json'))
    context.runtimes.set(created.sessionId, { ...running, outputSeq: 10, lastOutputAt: Date.now() })
    await vi.waitFor(() => {
      const info = sessionOf(client, created.sessionId)
      expect(info).toMatchObject({ activity: 'working', activityDetail: 'background' })
      expect(info?.shellsRunning).toBeUndefined()
    }, { timeout: 10_000 })
  })

  // 2026-12-09: a background footer over only a left dev instance is idle with shellsRunning, and a sub-agent is background.
  it('publishes idle with shellsRunning for a left dev-instance shell, background for a running sub-agent, and the debug line', async () => {
    const context = await world()
    context.publishDescriptor()
    let children = { agents: 0, agentShells: 0, servers: 1, awaitedCommands: 0, commands: 0 }
    const client = clientOf(context, { childWork: async () => children })
    await client.start()
    await writable(client)
    const created = valueOf(await client.manager.createSession({
      kind: 'agent',
      directory: { mode: 'adHoc', path: context.root },
      agent: { agentId: 'claude', mode: 'new' },
    }))
    const running = context.runtimes.get(created.sessionId)
    if (!running) throw new Error('the fake Host lost the runtime it created')

    context.screens.set(created.sessionId, screenOf('claude-live-background-tasks.json'))
    context.runtimes.set(created.sessionId, { ...running, outputSeq: 7, lastOutputAt: Date.now() - 60_000 })
    await vi.waitFor(() => {
      const info = sessionOf(client, created.sessionId)
      expect(info).toMatchObject({ activity: 'idle', shellsRunning: true })
      expect(info?.activityDetail).toBeUndefined()
      expect(info?.workDebug).toBe('screen background [backgroundTasks] · children agents=0 agentShells=0 servers=1 awaitedCommands=0 commands=0 · idle · shellsRunning(server)')
    }, { timeout: 10_000 })

    children = { agents: 1, agentShells: 0, servers: 1, awaitedCommands: 0, commands: 0 }
    context.runtimes.set(created.sessionId, { ...running, outputSeq: 8, lastOutputAt: Date.now() })
    await vi.waitFor(() => {
      const info = sessionOf(client, created.sessionId)
      expect(info).toMatchObject({ activity: 'working', activityDetail: 'background' })
      expect(info?.shellsRunning).toBeUndefined()
    }, { timeout: 10_000 })
  })

  it('classifies an agent session from the listing it already fetched', async () => {
    const context = await world()
    context.publishDescriptor()
    const client = clientOf(context)
    await client.start()
    await writable(client)
    const created = valueOf(await client.manager.createSession({
      kind: 'agent',
      directory: { mode: 'adHoc', path: context.root },
      agent: { agentId: 'claude', mode: 'new' },
    }))
    // Nothing has looked like work yet, and an agent nothing has classified is `unknown`.
    expect(sessionOf(client, created.sessionId)?.activity).toBe('unknown')

    const running = context.runtimes.get(created.sessionId)
    if (!running) throw new Error('the fake Host lost the runtime it created')
    context.screens.set(created.sessionId, screenOf('claude-working-spinner.json'))
    context.runtimes.set(created.sessionId, {
      ...running,
      outputSeq: 7,
      lastOutputAt: Date.now(),
    })

    await vi.waitFor(
      () => expect(sessionOf(client, created.sessionId)?.activity).toBe('working'),
      { timeout: 10_000 },
    )

    context.screens.set(created.sessionId, screenOf('claude-live-background-agent.json'))
    context.runtimes.set(created.sessionId, {
      ...running,
      outputSeq: 8,
      lastOutputAt: Date.now(),
    })
    await vi.waitFor(() => {
      expect(sessionOf(client, created.sessionId)).toMatchObject({
        activity: 'working',
        activityDetail: 'background',
      })
      expect(client.manager.workerIdle(created.sessionId)).toBe(false)
    }, { timeout: 10_000 })
    context.screens.set(created.sessionId, screenOf('claude-compacting-conversation.json'))
    context.runtimes.set(created.sessionId, {
      ...running,
      outputSeq: 9,
      lastOutputAt: Date.now(),
    })
    await vi.waitFor(() => {
      expect(sessionOf(client, created.sessionId)).toMatchObject({ activity: 'working', compacting: true })
      expect(sessionOf(client, created.sessionId)?.activityDetail).toBeUndefined()
    }, { timeout: 10_000 })
    expect(client.errors).toEqual([])
  }, 20_000)

  /*
   * A create the Host refused is a session that never started, and the snapshot says so with the
   * Host's own words. Nothing is left pending, so the poll behind this does not replay the refusal
   * for the life of the process, and the record is removable rather than stuck.
   */
  it('shows a refused create as an ended session, and never replays it', async () => {
    const context = await world()
    context.publishDescriptor()
    const client = clientOf(context)
    await client.start()
    await writable(client)
    context.host.handle('runtime.create', () => ({
      status: 400,
      body: { error: 'launch.cwd must be an existing directory' },
    }))

    const refused = await client.manager.createSession({
      kind: 'shell',
      directory: { mode: 'adHoc', path: join(context.root, 'nowhere') },
    })
    expect(refused).toMatchObject({ ok: false, code: 'op-rejected' })
    const [session] = client.manager.snapshot().sessions
    expect(session).toMatchObject({ life: 'ended' })
    expect(session.endedReason).toContain('launch.cwd must be an existing directory')

    // Two polls' worth of silence: a replayed refusal would show up here as a second create.
    const creates = (): number =>
      context.host.calls.filter((call) => call.name === 'runtime.create').length
    const attempted = creates()
    await new Promise((resolve) => setTimeout(resolve, 5_000))
    expect(creates()).toBe(attempted)

    valueOf(await client.manager.removeSession(session.sessionId))
    expect(client.manager.snapshot().sessions).toEqual([])
    expect(client.errors).toEqual([])
  }, 30_000)

  /*
   * The poll runs on a timer nobody awaits, and the work it does ends in `AtomicJsonFile.write`,
   * which is synchronous `fs` and fails on EPERM, ENOSPC or a locked file. That must reach the
   * client's error channel; as an unhandled rejection it would take down the main process instead.
   *
   * The store is what names it: a write that cannot land is reported and answered `false`, so it
   * travels as the ordinary "this did not land" its callers are written around rather than as a
   * throw the poll's catch has to turn into a sentence about the poll.
   */
  it('reports a poll that could not write, instead of rejecting into the process', async () => {
    const context = await world()
    context.publishDescriptor()
    const client = clientOf(context)
    await client.start()
    await writable(client)
    const created = valueOf(await client.manager.createSession({
      kind: 'shell',
      directory: { mode: 'adHoc', path: context.root },
    }))

    // Every write from here on throws inside node:fs: the records file is a directory now.
    const recordsFile = OrchestratorPaths.sessionRecordsFile(context.configIdentity, 'development')
    rmSync(recordsFile, { force: true })
    mkdirSync(recordsFile, { recursive: true })
    unretriedHeldFiles()
    // The next poll finds the runtime dead and tries to write the record that says so.
    const running = context.runtimes.get(created.sessionId)
    if (!running) throw new Error('the fake Host lost the runtime it created')
    context.runtimes.set(created.sessionId, { ...running, alive: false, exitCode: 1 })

    await vi.waitFor(
      () => expect(client.errors.join(' | ')).toMatch(/could not be written/),
      { timeout: 10_000 },
    )
    // Still polling: a reported failure is not a manager that gave up.
    expect(client.manager.snapshot().host.presence).toBe('running')
  }, 20_000)

  it('launches no Host at all unless it was asked to', async () => {
    const context = await world()
    context.publishDescriptor()
    const client = clientOf(context, { autoStartHost: false })
    await client.start()
    await writable(client)
    expect(client.spawns()).toBe(0)
    expect(client.errors).toEqual([])
  }, 20_000)

  it('makes exactly one automatic attempt when it was', async () => {
    const context = await world()
    const client = clientOf(context, { autoStartHost: true, spawnPublishes: true })
    await client.start()
    expect(client.spawns()).toBe(1)
    expect(client.manager.snapshot().host.presence).toBe('running')
    expect(client.errors).toEqual([])
  }, 30_000)

  /*
   * The setup marker is composed, never stored: the record says what a session is WAITING for and
   * never that the wait is over, so the life beside it is what turns that wait into a state. The
   * session doing the installing carries the other half of the pair, `setupFor`, and nothing else.
   */
  it('says what each session is waiting for, out of the wait and the life beside it', async () => {
    const context = await world()
    seedRecords(context, [
      recordOf(context, 'waiting-1', {
        life: 'starting',
        pendingSetup: { setupSessionId: 'setup-1' },
        pendingOperationId: 'operation-waiting-1',
        pendingOperationKind: 'create',
      }),
      recordOf(context, 'setup-1', {
        life: 'starting',
        commands: [{ command: 'echo installed', cwd: context.root }],
        scriptOf: { sessionId: 'waiting-1', phase: 'before', scriptId: 'setup', name: 'setup' },
        pendingOperationId: 'operation-setup-1',
        pendingOperationKind: 'create',
      }),
      recordOf(context, 'failed-1', {
        pendingSetup: { setupSessionId: 'setup-2' },
        endedReason: 'setup failed: the setup exited with 7',
      }),
      recordOf(context, 'lost-1', { life: 'lost', pendingSetup: { setupSessionId: 'setup-3' } }),
      recordOf(context, 'skipped-1', {
        setupSkipped: { reason: 'the project declares an empty setup in .worktree.json' },
      }),
      recordOf(context, 'live-1', {
        life: 'live',
        binding: { hostInstanceId: 'fake-host-1', generation: 1 },
        pendingSetup: { setupSessionId: 'setup-4' },
      }),
      recordOf(context, 'plain-1', {}),
    ])
    // The Host has exactly the runtime `live-1` is bound to, so the reconcile writes nothing over
    // that record and its wait survives as the hand-edited file it stands for.
    context.runtimes.set('live-1', runtime('live-1'))
    context.publishDescriptor()
    const client = clientOf(context)
    await client.start()
    await writable(client)
    // A refused operation is still a full reconcile pass, which is what the `live-1` claim needs.
    expect(await client.manager.removeSession('never-existed')).toMatchObject({ code: 'not-found' })

    expect(sessionOf(client, 'waiting-1')?.setup)
      .toEqual({ state: 'running', setupSessionId: 'setup-1', commands: ['echo installed'] })
    expect(sessionOf(client, 'setup-1')?.setupFor).toBe('waiting-1')
    expect(sessionOf(client, 'setup-1')?.setup).toBeUndefined()
    expect(sessionOf(client, 'failed-1')?.setup)
      .toEqual({ state: 'failed', setupSessionId: 'setup-2', commands: [] })
    expect(sessionOf(client, 'lost-1')?.setup)
      .toEqual({ state: 'failed', setupSessionId: 'setup-3', commands: [] })
    expect(sessionOf(client, 'skipped-1')?.setup).toEqual({
      state: 'skipped',
      reason: 'the project declares an empty setup in .worktree.json',
    })
    // A session the Host is demonstrably running is past its install, whatever the record still says
    // - and what it says is checked on disk, so a reconcile that had cleared it could not pass here.
    expect(sessionOf(client, 'live-1')?.setup).toBeUndefined()
    expect(storedRecord(context, 'live-1')?.pendingSetup).toEqual({ setupSessionId: 'setup-4' })
    const plain = sessionOf(client, 'plain-1')
    if (plain === undefined) throw new Error('the seeded record is missing from the snapshot')
    expect(Object.keys(plain)).not.toContain('setup')
    expect(Object.keys(plain)).not.toContain('setupFor')

    // The same waits in the words this build's tree draws, composed beside the legacy fields.
    expect(sessionOf(client, 'setup-1')?.script).toEqual({ parentId: 'waiting-1', phase: 'before', scriptId: 'setup' })
    expect(sessionOf(client, 'waiting-1')?.scripts).toMatchObject({
      runs: [{ runId: 'setup-1', state: 'running', row: true, summary: 'setup-1 · running' }],
      badge: { phase: 'before', state: 'running', text: 'installing dependencies', runId: 'setup-1' },
      waitingOn: 'setup-1',
    })
    expect(sessionOf(client, 'failed-1')?.scripts).toEqual({
      runs: [],
      badge: {
        phase: 'before',
        state: 'failed',
        text: 'setup failed',
        title: 'Setup failed: the setup exited with 7',
        runId: 'setup-2',
      },
    })
    expect(sessionOf(client, 'skipped-1')?.scripts?.badge).toMatchObject({ state: 'skipped', text: 'setup skipped' })
    expect(sessionOf(client, 'live-1')?.scripts).toBeUndefined()
    expect(Object.keys(plain)).not.toContain('scripts')
    expect(Object.keys(plain)).not.toContain('script')

    // Another full pass over a setup still running changes nothing the snapshot says.
    const revision = client.manager.snapshot().revision
    expect(await client.manager.removeSession('never-existed')).toMatchObject({ code: 'not-found' })
    expect(client.manager.snapshot().revision).toBe(revision)
    expect(client.errors).toEqual([])
  }, 20_000)

  /*
   * The marker is content, so it is part of what the revision identifies: a client told
   * `sessions:changed` because an install decided against a session has to be able to see that in the
   * snapshot that revision names.
   */
  it('moves the revision when the install a session was waiting for decides against it', async () => {
    const context = await world()
    seedRecords(context, [
      recordOf(context, 'waiting-2', {
        life: 'starting',
        pendingSetup: { setupSessionId: 'setup-5' },
        pendingOperationId: 'operation-waiting-2',
        pendingOperationKind: 'create',
      }),
      recordOf(context, 'setup-5', {
        life: 'live',
        binding: { hostInstanceId: 'fake-host-1', generation: 1 },
        commands: [{ command: 'exit 7', cwd: context.root }],
        scriptOf: { sessionId: 'waiting-2', phase: 'before', scriptId: 'setup', name: 'setup' },
      }),
    ])
    context.runtimes.set('setup-5', runtime('setup-5'))
    context.publishDescriptor()
    const client = clientOf(context)
    await client.start()
    await vi.waitFor(
      () => expect(sessionOf(client, 'waiting-2')?.setup)
        .toEqual({ state: 'running', setupSessionId: 'setup-5', commands: ['exit 7'] }),
      { timeout: 5_000 },
    )
    const installing = client.manager.snapshot().revision

    const running = context.runtimes.get('setup-5')
    if (!running) throw new Error('the fake Host lost the setup runtime')
    context.runtimes.set('setup-5', { ...running, alive: false, exitCode: 7 })

    await vi.waitFor(
      () => expect(sessionOf(client, 'waiting-2')?.setup)
        .toEqual({ state: 'failed', setupSessionId: 'setup-5', commands: ['exit 7'] }),
      { timeout: 10_000 },
    )
    expect(sessionOf(client, 'waiting-2')).toMatchObject({
      life: 'ended',
      endedReason: 'setup failed: the setup exited with 7',
    })
    expect(client.manager.snapshot().revision).toBeGreaterThan(installing)
    expect(client.errors).toEqual([])
  }, 20_000)

})
