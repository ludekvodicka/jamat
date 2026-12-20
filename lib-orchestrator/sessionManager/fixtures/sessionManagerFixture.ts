import type { ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, expect, onTestFinished, vi } from 'vitest'

import type {
  RuntimeInspectResult,
  RuntimeListResult,
  RuntimeMutationAck,
  RuntimeRef,
  RuntimeResult,
  RuntimeSessionInfo,
} from '../../../app-host/app/wire/hostWire.js'
import { FakeHost } from '../../hostClient/fixtures/fakeHost'
import { HostDescriptorPaths } from '../../hostClient/hostDescriptorPaths'
import { LocalHostConnection } from '../../hostClient/hostConnection'
import { TerminalAttachSocket } from '../../hostClient/terminalAttachSocket'
import { OrchestratorPaths } from '../../shared/orchestratorPaths'
import { WindowsHeldFile } from '../../shared/windowsHeldFile'
import type { SessionRecord, SessionRecordsDocument } from '../records/sessionRecord.types'
import type { SessionInfo, SessionsOpResult } from '../sessionManagerApi.types'
import { RunTools } from '../launch/runTools'
import { TerminalGateway, type TerminalGatewayDeps } from '../terminalGateway'
import { SessionManager, type SessionManagerDeps } from '../sessionManager'
import { WorkFixtures } from '../workState/fixtures/workFixtures'

/**
 * A machine with one catalog category and one fake Host on loopback. The Host's descriptor is
 * written where `HostDescriptorPaths` looks for it, so the manager finds it exactly as it finds a
 * real one - nothing here reaches into the client to hand it a connection.
 */
export interface World {
  root: string
  configDir: string
  configIdentity: string
  categoryRoot: string
  host: FakeHost
  runtimes: Map<string, RuntimeSessionInfo>
  /** What `runtime.inspect` renders for a runtime, which is all the monitor ever reads. */
  screens: Map<string, string>
  publishDescriptor: () => void
}

export interface Client {
  manager: SessionManager
  start(): Promise<void>
  stop(): Promise<void>
  errors: string[]
  emits: () => number
  spawns: () => number
}

export function createSessionManagerFixture() {
  const roots: string[] = []
  const hosts: FakeHost[] = []
  const managers: Client[] = []
  let previousStateRoot: string | undefined

  beforeEach(() => {
    previousStateRoot = process.env.JAMAT_V3_LOCAL_STATE_DIR
  })

  afterEach(async () => {
    for (const manager of managers.splice(0)) await manager.stop()
    for (const host of hosts.splice(0)) await host.stop()
    if (previousStateRoot === undefined) delete process.env.JAMAT_V3_LOCAL_STATE_DIR
    else process.env.JAMAT_V3_LOCAL_STATE_DIR = previousStateRoot
    // A test here runs real git; on Windows a handle from the child that just exited can outlive
    // it by a moment, and the recursive delete then fails with EPERM. rmSync retries exactly that.
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })

  function runtime(runtimeSessionId: string, overrides?: Partial<RuntimeSessionInfo>): RuntimeSessionInfo {
    return {
      runtimeSessionId,
      generation: 1,
      alive: true,
      cols: 120,
      rows: 30,
      outputSeq: 0,
      outputEpoch: 1,
      lastOutputAt: null,
      startedAt: 1_000,
      ...overrides,
    }
  }

  function unretriedHeldFiles(): void {
    const retried = vi.spyOn(WindowsHeldFile, 'retried').mockImplementation((operation) => operation())
    onTestFinished(() => retried.mockRestore())
  }

  async function writable(client: Client): Promise<void> {
    await vi.waitFor(() => {
      expect(client.manager.snapshot().host.presence).toBe('running')
      expect(client.manager.debugStatus().lease.leaseId).not.toBeNull()
    }, { timeout: 5_000 })
  }

  async function reconciled(client: Client): Promise<void> {
    await vi.waitFor(() => expect(client.manager.snapshot().reconciled).toBe(true), { timeout: 5_000 })
  }

  function virtualClock(): { clock: SessionManagerDeps['exitClock']; elapsed: () => number } {
    let elapsed = 0
    return {
      clock: {
        now: () => elapsed,
        wait: (milliseconds) => {
          elapsed += milliseconds
          return Promise.resolve()
        },
      },
      elapsed: () => elapsed,
    }
  }

  async function world(managed = true): Promise<World> {
    const root = mkdtempSync(join(tmpdir(), 'jamat-v3-session-manager-'))
    roots.push(root)
    process.env.JAMAT_V3_LOCAL_STATE_DIR = join(root, 'state')
    const configDir = join(root, 'config')
    const categoryRoot = join(root, 'projects')
    mkdirSync(configDir, { recursive: true })
    mkdirSync(categoryRoot, { recursive: true })
    writeFileSync(
      join(configDir, 'config.json'),
      JSON.stringify({
        schemaVersion: 1,
        categories: [{ id: 'code', label: 'Code', path: categoryRoot }],
      }),
      'utf8',
    )
    const host = await FakeHost.start({ hostInstanceId: 'fake-host-1', capabilities: ['events.replay.v1', 'runtime.lifecycle.v1', 'pty.release.v2', ...managed ? ['runtime.managed-descendants.v1'] : []] })
    hosts.push(host)
    const runtimes = new Map<string, RuntimeSessionInfo>()
    const screens = new Map<string, string>()
    host.handle('runtime.list', () => ({
      body: {
        sessions: [...runtimes.values()],
        throughRevision: 0,
        hostInstanceId: host.descriptor().hostInstanceId,
      } satisfies RuntimeListResult,
    }))
    const operations = new Map<string, RuntimeSessionInfo>()
    host.handle('runtime.create', (body) => {
      const operationId = String(body.operationId)
      const session = operations.get(operationId) ?? runtime(String(body.runtimeSessionId))
      operations.set(operationId, session)
      runtimes.set(session.runtimeSessionId, session)
      return {
        body: {
          session,
          hostInstanceId: host.descriptor().hostInstanceId,
        } satisfies RuntimeResult,
      }
    })
    host.handle('runtime.remove', (body) => {
      const target = body.target as RuntimeRef
      if (runtimes.get(target.runtimeSessionId)?.alive) return { status: 409, body: { error: 'Runtime is still alive' } }
      runtimes.delete(target.runtimeSessionId)
      return { body: { servedByHostInstanceId: host.descriptor().hostInstanceId, target, diagnostic: 'removed' } satisfies RuntimeMutationAck }
    })
    host.handle('runtime.inspect', (body) => {
      const target = body.target as RuntimeRef
      const session = runtimes.get(target.runtimeSessionId)
      if (session === undefined) return { status: 404, body: { error: 'no such runtime' } }
      return {
        body: {
          session,
          projection: {
            ...session,
            raw: '',
            screen: screens.get(target.runtimeSessionId) ?? '',
          },
        } satisfies RuntimeInspectResult,
      }
    })
    const configIdentity = 'session-manager-test'
    const descriptorFile = HostDescriptorPaths.descriptorFile(configIdentity, 'development')
    return {
      root,
      configDir,
      configIdentity,
      categoryRoot,
      host,
      runtimes,
      screens,
      publishDescriptor: () => {
        mkdirSync(join(descriptorFile, '..'), { recursive: true })
        writeFileSync(descriptorFile, JSON.stringify(host.descriptor()), 'utf8')
      },
    }
  }

  function clientOf(
    context: World,
    options?: {
      accounts?: SessionManagerDeps['accounts']
      rates?: SessionManagerDeps['rates']
      limitRecovery?: SessionManagerDeps['limitRecovery']
      childWork?: SessionManagerDeps['childWork']
      autoStartHost?: boolean
      spawnPublishes?: boolean
      codexHome?: string
      exitClock?: SessionManagerDeps['exitClock']
      transcripts?: SessionManagerDeps['transcripts']
      versioningModeOf?: SessionManagerDeps['versioningModeOf']
      platformSettingsOf?: SessionManagerDeps['platformSettingsOf']
      backupExcludesOf?: SessionManagerDeps['backupExcludesOf']
      processPriorityOf?: SessionManagerDeps['processPriorityOf']
      terminalSocketFactory?: TerminalGatewayDeps['socketFactory']
      closeTerminals?: () => Promise<void>
      onRemovedItself?: SessionManagerDeps['onRemovedItself']
      onScriptCollapsed?: SessionManagerDeps['onScriptCollapsed']
      erase?: SessionManagerDeps['erase']
      perf?: SessionManagerDeps['perf']
    },
  ): Client {
    const errors: string[] = []
    const counters = { emits: 0, spawns: 0 }
    const connection = new LocalHostConnection({
      descriptorFile: HostDescriptorPaths.descriptorFile(context.configIdentity, 'development'),
      onError: message => manager.noteHostError(message),
    })
    const terminals = new TerminalGateway({ descriptorOf: () => connection.descriptor(), leaseIdOf: () => connection.leaseId(),
      socketFactory: options?.terminalSocketFactory ?? (deps => new TerminalAttachSocket(deps)),
      onError: message => errors.push(message), activity: {
        userInput: marks => manager.terminalActivity.userInput(marks),
        pendingInputHint: counts => manager.terminalActivity.pendingInputHint(counts),
      } })
    const unsubscribe = connection.onChanged(() => { if (connection.leaseId() !== null) terminals.leaseChanged() })
    const manager = new SessionManager({
      connection, connectionDebug: () => connection.debugView(), terminals, terminalsFeed: terminals,
      closeTerminals: options?.closeTerminals ?? (async () => terminals.closeAll()),
      accounts: options?.accounts,
      rates: options?.rates,
      limitRecovery: options?.limitRecovery,
      ...(options?.childWork === undefined ? {} : { childWork: options.childWork }),
      applicationRoot: join(import.meta.dirname, '..', '..', '..'),
      resourcesRoot: null,
      configDir: context.configDir,
      configIdentity: context.configIdentity,
      channel: 'development',
      autoStartHost: options?.autoStartHost ?? false,
      exitClock: options?.exitClock,
      onChanged: () => { counters.emits += 1 },
      onError: (message) => errors.push(message),
      spawnImpl: ((): ChildProcess => {
        counters.spawns += 1
        if (options?.spawnPublishes) context.publishDescriptor()
        return Object.assign(new EventEmitter(), { unref: () => undefined }) as unknown as ChildProcess
      }) as unknown as SessionManagerDeps['spawnImpl'],
      codexHome: options?.codexHome,
      transcripts: options?.transcripts,
      versioningModeOf: options?.versioningModeOf,
      ...(options?.platformSettingsOf === undefined ? {} : { platformSettingsOf: options.platformSettingsOf }),
      ...(options?.backupExcludesOf === undefined ? {} : { backupExcludesOf: options.backupExcludesOf }),
      processPriorityOf: options?.processPriorityOf,
      onRemovedItself: options?.onRemovedItself,
      onScriptCollapsed: options?.onScriptCollapsed,
      erase: options?.erase,
      perf: options?.perf,
      computerName: () => 'TEST-PC',
    })
    const client: Client = { manager, errors, emits: () => counters.emits, spawns: () => counters.spawns,
      start: async () => { const started = manager.start(); connection.start(); await started },
      stop: async () => { try { await manager.stop() } finally { terminals.closeAll(); unsubscribe(); await connection.stop() } },
    }
    managers.push(client)
    return client
  }

  function valueOf<T>(result: SessionsOpResult<T>): T {
    if (!result.ok) throw new Error(`the operation was refused with ${result.code}: ${result.detail}`)
    return result.value
  }

  function svnAvailable(root: string): void {
    const original = RunTools.prototype.resolve
    const resolution = vi.spyOn(RunTools.prototype, 'resolve').mockImplementation(function (this: RunTools, tool) {
      if (tool === 'svn') return { ok: true, command: join(root, 'svn-fixture.exe'), prefixArgs: [], env: {} }
      else if (tool === 'jamat-cli') return original.call(this, tool)
      else throw new Error(`Unexpected test tool: ${tool satisfies never}`)
    })
    onTestFinished(() => resolution.mockRestore())
  }

  async function replacementHost(context: World): Promise<FakeHost> {
    const replacement = await FakeHost.start({ hostInstanceId: 'replacement-host', capabilities: ['events.replay.v1', 'runtime.lifecycle.v1', 'pty.release.v2', 'runtime.managed-descendants.v1'] })
    hosts.push(replacement)
    const runtimes = new Map<string, RuntimeSessionInfo>()
    replacement.handle('runtime.list', () => ({ body: {
      sessions: [...runtimes.values()], throughRevision: 0, hostInstanceId: 'replacement-host',
    } satisfies RuntimeListResult }))
    replacement.handle('runtime.create', (body) => {
      const session = runtime(String(body.runtimeSessionId))
      runtimes.set(session.runtimeSessionId, session)
      return { body: { session, hostInstanceId: 'replacement-host' } satisfies RuntimeResult }
    })
    const file = HostDescriptorPaths.descriptorFile(context.configIdentity, 'development')
    context.host.handle('host.stop', () => {
      context.host.publish({ kind: 'host-stopping' })
      rmSync(file)
      return { body: { stopping: true, live: context.runtimes.size } }
    })
    context.publishDescriptor = () => writeFileSync(file, JSON.stringify(replacement.descriptor()), 'utf8')
    return replacement
  }

  function sessionOf(client: Client, sessionId: string): SessionInfo | undefined {
    return client.manager.snapshot().sessions.find((session) => session.sessionId === sessionId)
  }

  function screenOf(file: string): string {
    const fixture = WorkFixtures.all().find((candidate) => candidate.file === file)
    if (fixture === undefined) throw new Error(`missing work fixture ${file}`)
    return fixture.frame.screenTail
  }

  function recordsFileOf(context: World): string {
    return OrchestratorPaths.sessionRecordsFile(context.configIdentity, 'development')
  }

  function seedRecords(context: World, records: SessionRecord[]): void {
    const file = recordsFileOf(context)
    mkdirSync(join(file, '..'), { recursive: true })
    const document: SessionRecordsDocument = { schemaVersion: 1, savedAt: Date.now(), records }
    writeFileSync(file, JSON.stringify(document), 'utf8')
  }

  function recordOf(
    context: World,
    sessionId: string,
    overrides: Partial<SessionRecord>,
  ): SessionRecord {
    return {
      sessionId,
      kind: 'shell',
      title: sessionId,
      directory: { mode: 'adHoc', path: context.root },
      binding: null,
      life: 'ended',
      createdAt: 1_000,
      ...overrides,
    }
  }

  function storedRecord(context: World, sessionId: string): SessionRecord | undefined {
    const document = JSON.parse(readFileSync(recordsFileOf(context), 'utf8')) as SessionRecordsDocument
    return document.records.find((record) => record.sessionId === sessionId)
  }

  function writeCodexRollout(
    context: World,
    codexHome: string,
    sessionId: string,
    createdAt: number,
    provenance: { source?: unknown },
  ): void {
    const at = new Date(createdAt)
    const pad = (value: number): string => String(value).padStart(2, '0')
    const year = String(at.getFullYear())
    const month = pad(at.getMonth() + 1)
    const day = pad(at.getDate())
    const stamp = `${year}-${month}-${day}T${pad(at.getHours())}-${pad(at.getMinutes())}-${pad(at.getSeconds())}`
    const directory = join(codexHome, 'sessions', year, month, day)
    mkdirSync(directory, { recursive: true })
    const timestamp = at.toISOString()
    writeFileSync(
      join(directory, `rollout-${stamp}-${sessionId}.jsonl`),
      `${JSON.stringify({
        timestamp,
        type: 'session_meta',
        payload: {
          id: sessionId,
          timestamp,
          cwd: context.root,
          originator: 'codex_cli_rs',
          cli_version: 'test',
          ...provenance,
        },
      })}\n`,
      'utf8',
    )
  }

  function handleStop(context: World, options: { exits: boolean }): { calls: () => number } {
    let calls = 0
    context.host.handle('runtime.stop', (body) => {
      calls += 1
      const target = body.target as RuntimeRef
      if (options.exits) context.runtimes.delete(target.runtimeSessionId)
      return {
        body: {
          servedByHostInstanceId: context.host.descriptor().hostInstanceId,
          target,
          diagnostic: 'stopped',
        } satisfies RuntimeMutationAck,
      }
    })
    return { calls: () => calls }
  }

  return {
    roots, hosts, managers,
    runtime, unretriedHeldFiles, writable, reconciled, virtualClock,
    world, clientOf, valueOf, svnAvailable, replacementHost,
    sessionOf, screenOf, recordsFileOf, seedRecords, recordOf,
    storedRecord, writeCodexRollout, handleStop,
  }
}
