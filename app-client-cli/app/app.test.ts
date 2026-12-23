import { ReviewRunExit } from '../../lib-orchestrator/shared/reviewRunExit'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { PassInbox } from '../../lib-orchestrator/snapins/passInboxView'
import { ConfigIdentityStore } from '../../lib-orchestrator/shared/configIdentityStore'
import { OrchestratorPaths } from '../../lib-orchestrator/shared/orchestratorPaths'
import { HostDescriptorPaths } from '../../lib-orchestrator/hostClient/hostDescriptorPaths'
import { describe, expect, it } from 'vitest'

import type {
  RemoteControlComputerDto,
  RemoteControlDescriptor,
  RemoteControlError,
  RemoteControlLocalRequestUnion,
  RemoteControlLocalResponse,
  RemoteControlRequestUnion,
  RemoteControlResponse,
  RemoteControlSocketResponse,
} from '../../lib-orchestrator/remoteControl/remoteControlApi.types'
import { RemoteControlConst, RemoteControlLocalConst } from '../../lib-orchestrator/remoteControl/remoteControlProtocol'
import { RemoteControlPairing } from '../../lib-orchestrator/remoteControl/remoteControlPairing'
import { RemoteControlPeerKeys } from '../../lib-orchestrator/remoteControl/remoteControlPeerKeys'
import type {
  SessionInfo,
  SessionScriptRunInfo,
  SessionsSnapshot,
} from '../../lib-orchestrator/sessionManager/sessionManagerApi.types'
import { AppConfig } from './appConfig'
import { AccountBrokerAnswers } from '../../lib-orchestrator/agentAccounts/accountBrokerAnswer'
import { AppClientCliError } from './appClientCliError'
import type { CommitAsideRequest } from './commitAsideLauncher'
import {
  AppClientCli,
  type AppClientCliClientPort,
  type AppClientCliDeps,
} from './app'

describe('offline perf CLI entry', () => {
  it('reads the selected Host-state override while both processes are stopped', async () => {
    const root = await mkdtemp(join(tmpdir(), 'offline-host-perf-'))
    const previous = process.env.JAMAT_V3_HOST_STATE_DIR
    process.env.JAMAT_V3_HOST_STATE_DIR = root
    try {
      const identity = randomUUID()
      const directory = HostDescriptorPaths.perfDirectory(identity, 'development')
      await mkdir(directory, { recursive: true })
      const at = Date.now()
      const host = { v: 1, at, process: 'host', pid: 123,
        build: { version: '0.1.2', inputHash: 'b'.repeat(64), builtAt: new Date(at).toISOString() },
        kind: 'sample', elu: 0.1, loopP50: null, loopP99: null, loopMax: null, heapMb: 10 }
      await writeFile(join(directory, `host-${new Date(at).toISOString().slice(0, 10)}.jsonl`), JSON.stringify(host) + '\n')
      const output: string[] = []
      const cli = new AppClientCli(['perf', 'report', '--config-identity', identity, '--channel', 'development'], {
        env: {}, discover: () => { throw new Error('must not discover') }, write: text => output.push(text), now: () => at,
      })
      expect(await cli.run()).toBe(0)
      expect(JSON.parse(output[0]!).value.samples).toEqual([host])
    } finally {
      if (previous === undefined) delete process.env.JAMAT_V3_HOST_STATE_DIR
      else process.env.JAMAT_V3_HOST_STATE_DIR = previous
      await rm(root, { recursive: true, force: true })
    }
  })
  it('rejects invalid arguments before reading config or discovering a client', async () => {
    for (const argv of [['--unknown'], ['--since', 'yesterday'], ['--computer', 'peer']]) {
      let reads = 0
      const cli = new AppClientCli(['perf', 'report', ...argv], {
        loadConfig: () => { reads++; throw new Error('must not read') },
        discover: () => { reads++; throw new Error('must not discover') }, write: () => {},
      })
      expect(await cli.run()).toBe(2)
      expect(reads).toBe(0)
    }
  })

  it('reads the command log offline, filtered, and rejects a bad limit before reading', async () => {
    const root = await mkdtemp(join(tmpdir(), 'offline-command-log-'))
    const previous = process.env.JAMAT_V3_LOCAL_STATE_DIR
    process.env.JAMAT_V3_LOCAL_STATE_DIR = root
    try {
      const identity = randomUUID()
      const directory = OrchestratorPaths.commandLogDirectory(identity, 'development')
      await mkdir(directory, { recursive: true })
      const at = Date.now()
      const entry = (args: string[], code: number) => JSON.stringify({ v: 1, kind: 'run', at, ms: 5, pid: 1, command: 'svn.exe', args, cwd: 'Q:/wc',
        code, failure: null, stdout: '', stderr: code === 0 ? '' : 'svn: E155011: out of date' })
      await writeFile(join(directory, `commands-${new Date(at).toISOString().slice(0, 10)}.jsonl`), `${entry(['update'], 0)}\n${entry(['commit'], 1)}\n`)
      const output: string[] = []
      const cli = new AppClientCli(['commands', 'log', '--failed', '--since', '1h', '--config-identity', identity, '--channel', 'development'], {
        env: {}, discover: () => { throw new Error('must not discover') }, write: text => output.push(text), now: () => at,
      })
      expect(await cli.run()).toBe(0)
      expect(JSON.parse(output[0]!).value).toMatchObject({ matched: 1, runs: [{ args: ['commit'], code: 1 }] })
      const refused: string[] = []
      expect(await new AppClientCli(['commands', 'log', '--limit', '0', '--config-identity', identity, '--channel', 'development'],
        { env: {}, write: text => refused.push(text) }).run()).toBe(2)
    } finally {
      if (previous === undefined) delete process.env.JAMAT_V3_LOCAL_STATE_DIR
      else process.env.JAMAT_V3_LOCAL_STATE_DIR = previous
      await rm(root, { recursive: true, force: true })
    }
  })

  it('reads a strictly selected stopped instance without network discovery', async () => {
    const root = await mkdtemp(join(tmpdir(), 'offline-perf-'))
    const previous = process.env.JAMAT_V3_LOCAL_STATE_DIR
    process.env.JAMAT_V3_LOCAL_STATE_DIR = root
    try {
      const configDir = join(root, 'config')
      const identity = ConfigIdentityStore.loadOrCreate(configDir, 'development')
      const directory = OrchestratorPaths.clientPerfDirectory(identity.configIdentity, 'development')
      await mkdir(directory, { recursive: true })
      const at = Date.now()
      await writeFile(join(directory, `main-${new Date(at).toISOString().slice(0, 10)}.jsonl`), JSON.stringify({
        v: 1, at, process: 'main', pid: 1, build: { version: '3.10.0', inputHash: 'a'.repeat(64), builtAt: new Date(at).toISOString() },
        kind: 'sample', elu: 0.1, loopP50: null, loopP99: null, loopMax: null, heapMb: 10,
      }) + '\n')
      const output: string[] = []
      const cli = new AppClientCli(['perf', 'report', '--since', '1h', '--config-dir', configDir, '--channel', 'development'], {
        env: {}, discover: () => { throw new Error('must not discover') },
        client: () => { throw new Error('must not connect') }, write: value => output.push(value), now: () => at,
      })
      expect(await cli.run()).toBe(0)
      expect(JSON.parse(output[0]!)).toMatchObject({ ok: true, value: { activeHours: { main: 1 / 60 }, top: [] } })
      const absent: string[] = []
      expect(await new AppClientCli(['perf', 'report'], { env: {}, write: value => absent.push(value) }).run()).toBe(2)
      expect(JSON.parse(absent[0]!).error.detail).toContain('needs --config-dir')
    } finally {
      if (previous === undefined) delete process.env.JAMAT_V3_LOCAL_STATE_DIR
      else process.env.JAMAT_V3_LOCAL_STATE_DIR = previous
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe('offline pass CLI entry', () => {
  it('never wakes a descriptor belonging to a different identity', async () => {
    const root = await mkdtemp(join(tmpdir(), 'offline-identity-'))
    const prior = process.env.JAMAT_V3_LOCAL_STATE_DIR
    process.env.JAMAT_V3_LOCAL_STATE_DIR = root
    try {
      const attemptId = randomUUID()
      const directory = join(root, 'orchestrator', 'owner', 'development', 'snapins', 'test', 'passes', attemptId)
      await PassInbox.create(directory, { schema: 1, attemptId, kind: 'test', mode: 'wc', projectDirectory: root,
        priorAttemptId: null, work: { kind: 'fixture' } })
      let wakes = 0
        let identity = 'other'
        const client = new FakeCliClient()
      const output: string[] = []
      const cli = new AppClientCli(['snapins', 'pass', 'event', '--pass', directory, '--kind', 'working'], {
        loadConfig: () => { throw new Error('must not load') },
        discover: (config) => {
          expect(config.configIdentity).toBe('owner')
            return { ok: true, value: { configIdentity: identity, runtimeChannel: 'development' } as RemoteControlDescriptor }
          }, client: () => { wakes++; return client }, write: (value) => output.push(value),
      })
      expect(await cli.run()).toBe(0)
      expect(wakes).toBe(0)
      expect(JSON.parse(output[0]!)).toEqual({ ok: true, value: { stored: 1, delivered: false } })
        identity = 'owner'
        expect(await cli.run()).toBe(0)
        expect(client.requests).toEqual([expect.objectContaining({ operation: 'snapins.passWake', body: { passDirectory: directory } })])
        expect(JSON.parse(output[1]!)).toEqual({ ok: true, value: { stored: 2, delivered: true } })
    } finally {
      if (prior === undefined) delete process.env.JAMAT_V3_LOCAL_STATE_DIR
      else process.env.JAMAT_V3_LOCAL_STATE_DIR = prior
      await rm(root, { recursive: true, force: true })
    }
  })
})

class FakeCliClient implements AppClientCliClientPort {
  readonly requests: RemoteControlRequestUnion[] = []
  readonly localRequests: RemoteControlLocalRequestUnion[] = []
  readonly remoteRequests: { remoteEndpointId: string; request: RemoteControlRequestUnion }[] = []
  readonly watchCalls: { afterRevision?: number; signal?: AbortSignal }[] = []
  responseError: RemoteControlError | null = null
  /** The refusal one operation answers; every other operation answers as usual. */
  readonly operationErrors = new Map<string, RemoteControlError>()
  /** Operations the catalog leaves out, as an older client's does. */
  missingOperations: string[] = []
  /** Simulates a 3.28 controller whose `plans.watch` schema predates `onPhases`. */
  omitPlanWatchOnPhases = false
  /** Simulates an older controller whose `tickets.open` schema predates `wake`. */
  omitTicketOpenWake = false
  computers: RemoteControlComputerDto[] = []
  sessions: SessionInfo[] = [
    FakeCliClient.session('session-001', '001', 'Q:/Apps/One'),
    FakeCliClient.session('session-007', '007', 'Q:/Apps/Seven'),
    FakeCliClient.session('session-014-015', '014-015', 'Q:/Apps/Fork'),
  ]
  worktreeView: unknown = undefined
  invalidSessionsSnapshot = false
  /** The run `sessions.scripts` reports, already settled unless it is running. */
  scriptRun: Pick<SessionScriptRunInfo, 'state' | 'log'> = { state: 'succeeded', log: 'saved' }
  /** What `tabs.commitStatus` reports beside a committed default. */
  commitStatus: Record<string, unknown> = {}
  /** A refusal `sessions.worktreeReview` alone answers. */
  reviewError: RemoteControlError | null = null
  /** A refusal `tabs.openCommit` alone answers, the way an older AppClientUI refuses a body it does not know. */
  openCommitError: RemoteControlError | null = null
  /** The status read throws, the way a client that went away makes it. */
  statusThrows = false
  serviceReused = false
  finishJoined = false
  /** The bytes `files.read` serves by source path; `files.list` lists them all. */
  fileSources: Record<string, Buffer> = {}
  /** What `agents.describe` answers: the target's catalog, with Claude configured on an id it does not list. */
  describedAgents: unknown = { agents: [
    { agentId: 'antigravity', configuredModel: null, models: [
      { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)', kind: 'version', context: 1_048_576, efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
      { id: 'gemini-4-argon-low', label: 'Gemini 4 Argon (Low)', kind: 'version', context: 1_048_576, efforts: ['low', 'medium', 'high'] },
      { id: 'gemini-pro-orchestrator-neon', label: 'Orchestrator (Neon)', kind: 'version', context: 1_048_576, efforts: [] },
    ] },
    { agentId: 'claude', configuredModel: 'claude-next', models: [
      { id: 'opus', label: 'Opus (newest)', kind: 'alias', context: 200_000, efforts: ['low', 'high', 'max'] },
      { id: 'haiku', label: 'Haiku (newest)', kind: 'alias', context: 200_000, efforts: [] },
    ] },
  ] }
  cancelResponse: unknown = { kind: 'commit-status', commitSessionId: '11111111-1111-4111-8111-111111111111',
    sessionId: 'session-001', vcs: 'svn', scopeRoot: 'Q:/Apps/One', state: 'cancelled', closed: true, revision: null, detail: null }

  execute(request: RemoteControlRequestUnion): Promise<RemoteControlResponse> {
    this.requests.push(request)
    if (this.statusThrows && request.operation === 'tabs.commitStatus') return Promise.reject(new Error('fetch failed'))
    if (this.reviewError !== null && request.operation === 'sessions.worktreeReview')
      return Promise.resolve({
        protocol: RemoteControlConst.protocol, requestId: request.requestId, operation: request.operation,
        operationId: request.operationId ?? null, ok: false, error: this.reviewError,
      })
    if (this.openCommitError !== null && request.operation === 'tabs.openCommit')
      return Promise.resolve({
        protocol: RemoteControlConst.protocol, requestId: request.requestId, operation: request.operation,
        operationId: request.operationId ?? null, ok: false, error: this.openCommitError,
      })
    const operationError = this.operationErrors.get(request.operation)
    if (operationError !== undefined)
      return Promise.resolve({
        protocol: RemoteControlConst.protocol, requestId: request.requestId, operation: request.operation,
        operationId: request.operationId ?? null, ok: false, error: operationError,
      })
    if (this.responseError)
      return Promise.resolve({
        protocol: RemoteControlConst.protocol,
        requestId: request.requestId,
        operation: request.operation,
        operationId: request.operationId ?? null,
        ok: false,
        error: this.responseError,
      })
    return Promise.resolve({
      protocol: RemoteControlConst.protocol,
      requestId: request.requestId,
      operation: request.operation,
      operationId: request.operationId ?? null,
      ok: true,
      value: this.value(request),
    } as RemoteControlResponse)
  }

  executeLocal(request: RemoteControlLocalRequestUnion): Promise<RemoteControlLocalResponse> {
    this.localRequests.push(request)
    return Promise.resolve({
      protocol: RemoteControlConst.protocol,
      requestId: request.requestId,
      operation: request.operation,
      operationId: request.operationId ?? null,
      ok: true,
      value: request.operation === 'remote.computers.list'
        ? { revision: 1, computers: this.computers }
        : { accepted: true },
    } as unknown as RemoteControlLocalResponse)
  }

  executeRemote(
    remoteEndpointId: string,
    request: RemoteControlRequestUnion,
  ): Promise<RemoteControlResponse> {
    this.remoteRequests.push({ remoteEndpointId, request })
    const error = this.operationErrors.get(request.operation)
    if (error) return Promise.resolve({ protocol: RemoteControlConst.protocol, requestId: request.requestId,
      operation: request.operation, operationId: request.operationId ?? null, ok: false, error })
    return Promise.resolve({
      protocol: RemoteControlConst.protocol,
      requestId: request.requestId,
      operation: request.operation,
      operationId: request.operationId ?? null,
      ok: true,
      value: this.value(request),
    } as RemoteControlResponse)
  }

  private value(request: RemoteControlRequestUnion): unknown {
    const operation = request.operation
    if (operation === 'accounts.list') return [{ agentId: 'claude', accountId: 'work-1', label: 'Work' }]
    if (operation === 'files.list') return { sessionId: 'session-001', directory: 'S:/src', pattern: '*', skipped: [], totalBytes: 0,
      files: Object.entries(this.fileSources).map(([path, bytes]) => ({ name: path.split('/').at(-1), path, size: bytes.length,
        version: 'v1', sha256: createHash('sha256').update(bytes).digest('hex') })) }
    if (request.operation === 'files.read') {
      const { path, offset, length, version } = request.body
      const bytes = this.fileSources[path].subarray(offset, offset + length)
      return { sessionId: 'session-001', path, version, offset, length: bytes.length, totalSize: this.fileSources[path].length,
        eof: offset + bytes.length >= this.fileSources[path].length, base64: bytes.toString('base64') }
    }
    if (operation === 'agents.describe') return this.describedAgents
    if (operation === 'tabs.openCommit') return { kind: 'commit-opened', commitSessionId: '11111111-1111-4111-8111-111111111111',
      panelId: 'panel', windowId: 'main', scopeRoot: 'Q:/Apps/One', messageApplied: true }
    if (operation === 'tabs.commitStatus') return { kind: 'commit-status', commitSessionId: '11111111-1111-4111-8111-111111111111',
      sessionId: 'session-001', vcs: 'svn', scopeRoot: 'Q:/Apps/One', state: 'committed', closed: false, revision: '42', detail: null,
      ...this.commitStatus }
    if (operation === 'sessions.worktree') return { sessionId: 'session-001', worktreeView: this.worktreeView }
    if (operation === 'sessions.worktreeReview') return { commitSessionId: '11111111-1111-4111-8111-111111111111', scopeRoot: 'Q:/Apps/One' }
    if (operation === 'sessions.finishWorktree') return { sessionId: 'session-001', actionId: 'action-1', ...this.finishJoined ? { joined: true as const } : {}, ...this.worktreeView === undefined ? {} : { worktreeView: this.worktreeView } }
    if (operation === 'sessions.updateMain') return { sessionId: 'session-001', actionId: 'update-1' }
    if (operation === 'sessions.worktreeResults') return { results: [] }
    if (operation === 'sessions.notifies') return { notifies: [] }
    if (operation === 'sessions.conflicts')
      return { sessionId: 'session-001', actionId: 'action-1', stage: 'updating', summary: '3 conflicts need you', entries: [], more: 3 }
    if (operation === 'sessions.sync') return { revision: 42, conflicts: [{ path: 'a', kind: 'text' }] }
    if (operation === 'sessions.resolveConflict') return { sessionId: 'session-001', path: '.aidocs/engines', state: 'settled', left: 2 }
    if (operation === 'sessions.resolveConflicts')
      return { sessionId: 'session-001', settled: [{ path: 'src/a.ts', kind: 'text', state: 'settled' }, { path: 'src/b.ts', kind: 'text', state: 'settled' }], left: 0 }
    if (operation === 'sessions.children') return { children: [] }
    if (operation === 'sessions.acknowledgeWorktreeResult') return { actionId: 'action-1' }
    if (operation === 'sessions.proposeCommit') return { scopeRoot: 'Q:/Apps/One/.worktrees/i42-orders' }
    if (operation === 'tabs.cancelCommit') return this.cancelResponse
    if (operation === 'system.operations')
      return {
        operations: [
          { name: 'sessions.fork', kind: 'write', description: 'Fork.', inputSchema: { type: 'object' } },
          { name: 'uiSettings.get', kind: 'read', description: 'Read.', inputSchema: { type: 'object' } },
          { name: 'projectTodos.list', kind: 'read', description: 'List.', inputSchema: { type: 'object' } },
          { name: 'projectTodos.apply', kind: 'write', description: 'Apply.', inputSchema: { type: 'object' } },
          { name: 'projectTodos.open', kind: 'write', description: 'Open.', inputSchema: { type: 'object' } },
          { name: 'projectTodos.restore', kind: 'write', description: 'Restore.', inputSchema: { type: 'object' } },
          { name: 'app.restart', kind: 'write', description: 'Restart.', inputSchema: { type: 'object' } },
          { name: 'tickets.open', kind: 'write', description: 'Open.', inputSchema: {
            type: 'object',
            properties: {
              url: { type: 'string' },
              parentSessionId: { type: 'string' },
              ...(this.omitTicketOpenWake ? {} : { wake: { anyOf: [{ const: false }, { type: 'object' }] } }),
            },
          } },
          { name: 'tickets.attempts', kind: 'read', description: 'List ticket attempts.', inputSchema: { type: 'object', properties: { url: { type: 'string' } } } },
          { name: 'tickets.close', kind: 'write', description: 'Close.', inputSchema: { type: 'object' } },
          { name: 'plans.open', kind: 'write', description: 'Open plan.', inputSchema: { type: 'object' } },
          { name: 'plans.attempts', kind: 'read', description: 'List plan attempts.', inputSchema: { type: 'object' } },
          { name: 'sessions.wait', kind: 'write', description: 'Register session wait.', inputSchema: { type: 'object' } },
          { name: 'sessions.waits', kind: 'read', description: 'List session waits.', inputSchema: { type: 'object' } },
          { name: 'sessions.unwait', kind: 'write', description: 'Cancel session wait.', inputSchema: { type: 'object' } },
          { name: 'plans.watch', kind: 'write', description: 'Watch a plan file.', inputSchema: {
            type: 'object',
            properties: {
              path: { type: 'string' },
              sessionId: { type: 'string' },
              text: { type: 'string' },
              ...(this.omitPlanWatchOnPhases ? {} : { onPhases: { type: 'array' } }),
              clear: { const: true },
            },
          } },
        ].filter((entry) => !this.missingOperations.includes(entry.name)),
      }
    if (operation === 'sessions.list')
      return this.invalidSessionsSnapshot ? { sessions: [null] } : FakeCliClient.snapshot(this.sessions)
    if (request.operation === 'sessions.runScript')
      return {
        sessionId: 'session-007',
        runId: 'run-1',
        ...(request.body.kind === 'service' ? { reused: this.serviceReused } : {}),
      }
    if (request.operation === 'sessions.stopScript')
      return { sessionId: 'session-007', runId: request.body.runId }
    if (operation === 'sessions.scripts')
      return {
        sessionId: 'session-007',
        logContentUntrusted: true,
        runs: [{
          runId: 'run-1', phase: 'inner', scriptId: 'requested', name: 'tests', title: 'tests',
          summary: `tests: ${this.scriptRun.state}`, startedAt: 1, commands: ['pnpm test'], row: true,
          ...this.scriptRun, ...(this.scriptRun.state === 'running' ? {} : { exitCode: this.scriptRun.state === 'succeeded' ? 0 : 1 }),
        }],
        log: this.scriptRun.log === 'saved' ? { runId: 'run-1', text: 'untrusted output', truncated: false } : null,
      }
    if (operation === 'sessions.transcript')
      return {
        sessionId: 'session-001',
        transcriptContentUntrusted: true,
        reading: {
          kind: 'messages',
          messages: [{ role: 'assistant', text: 'untrusted result', at: 2_000, textTruncated: false }],
          bounds: { maxMessages: 10, maxCharactersPerMessage: 2_000, scannedBytes: 128 },
          earlierContentOmitted: false,
        },
      }
    return { accepted: true }
  }

  private static snapshot(sessions: SessionInfo[]): SessionsSnapshot {
    return {
      revision: 1,
      reconciled: true,
      host: {
        presence: 'running',
        hostVersion: '1.0.0',
        hostInstanceId: 'host-1',
        liveCount: sessions.filter((session) => session.life === 'live').length,
        lastStartError: null,
      },
      categories: [],
      sessions,
      orphans: [],
    }
  }

  private static session(
    sessionId: string,
    number: string,
    directory: string,
  ): SessionInfo {
    return {
      sessionId,
      kind: 'shell',
      title: `${number} Session`,
      titleParts: { number, name: 'Session' },
      tabTitle: `Project - ${number} Session`,
      directory: { mode: 'adHoc', path: directory },
      project: { kind: 'none' },
      life: 'ended',
      activity: null,
      admits: [],
    }
  }

  async watchEvents(options: {
    afterRevision?: number
    signal?: AbortSignal
    onMessage(message: Exclude<RemoteControlSocketResponse, { type: 'terminal.frame' }>): void
  }): Promise<{ ok: true; value: undefined }> {
    this.watchCalls.push({
      ...(options.afterRevision === undefined ? {} : { afterRevision: options.afterRevision }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    })
    options.onMessage({
      protocol: RemoteControlConst.protocol,
      type: 'response',
      requestId: 'watch-1',
      operation: 'events.subscribe',
      operationId: null,
      ok: true,
      value: { throughRevision: 4, truncated: false },
    })
    options.onMessage({
      protocol: RemoteControlConst.protocol,
      type: 'event',
      event: { revision: 5, kind: 'tabs.changed', at: 5_000 },
    })
    return { ok: true, value: undefined }
  }
}

class CliHarness {
  readonly env: NodeJS.ProcessEnv = {}
  readonly asideCalls: CommitAsideRequest[] = []
  readonly writtenMessages: string[] = []
  messageInput = 'Message from file\n\nDetails'
  readonly client = new FakeCliClient()
  readonly output: string[] = []
  configLoads = 0
  discoveries = 0
  nextOperationId = 0
  nextRequestId = 0
  discoveryError: RemoteControlError | null = null
  jsonInput: unknown = {}
  stdinInput = ''
  readonly descriptor: RemoteControlDescriptor = {
    schemaVersion: 1,
    protocol: RemoteControlConst.protocol,
    address: '127.0.0.1',
    port: 12345,
    pid: 1,
    token: 'x'.repeat(32),
    operations: RemoteControlConst.operations,
    optionalOperations: RemoteControlConst.optionalOperations,
    localOperations: RemoteControlLocalConst.operations,
    websocket: true,
    configIdentity: 'config-1',
    runtimeChannel: 'development',
    instanceId: 'instance-1',
    startedAt: 1,
    applicationVersion: '1.0.0',
  }
  readonly config = {
    configDir: 'Q:\\Config',
    runtimeChannel: 'development',
    identity: {
      schemaVersion: 1,
      configIdentity: 'config-1',
      runtimeChannel: 'development',
      createdAt: '2026-08-21T00:00:00.000Z',
    },
  } as AppConfig

  deps(signal?: AbortSignal): AppClientCliDeps {
    return {
      env: this.env,
      cwd: () => 'Q:/Apps/One',
      readMessage: () => this.messageInput,
      writeMessageFile: async (text) => { this.writtenMessages.push(text); return 'Q:/temp/message.txt' },
      aside: { open: async (request) => { this.asideCalls.push(request); return { ok: true,
        value: { kind: 'opened-aside', tool: request.vcs === 'svn' ? 'tortoisesvn' : 'tortoisegit', scope: request.scope, reason: request.reason } } } },
      loadConfig: () => {
        this.configLoads += 1
        return this.config
      },
      discover: () => {
        this.discoveries += 1
        return this.discoveryError
          ? { ok: false, error: this.discoveryError }
          : { ok: true, value: this.descriptor }
      },
      client: () => this.client,
      operationId: () => `operation-${++this.nextOperationId}`,
      requestId: () => `request-${++this.nextRequestId}`,
      write: (value) => this.output.push(value),
      readJson: () => this.jsonInput,
      readStdin: () => this.stdinInput,
      now: Date.now,
      pause: async () => {},
      ...(signal === undefined ? {} : { signal }),
    }
  }

  parsedOutput(index = 0): Record<string, unknown> {
    return JSON.parse(this.output[index] ?? '') as Record<string, unknown>
  }

  static computer(overrides?: Partial<RemoteControlComputerDto>): RemoteControlComputerDto {
    return {
      profileId: 'profile-remote',
      remoteComputerId: 'computer-remote',
      remoteEndpointId: 'endpoint-remote',
      configIdentity: 'config-remote',
      runtimeChannel: 'development',
      displayName: 'Remote computer',
      endpoint: { host: 'remote.lan', port: 47_150 },
      status: 'connected',
      error: null,
      lastConnectedAt: 1_700_000_000_000,
      nextRetryAt: null,
      applicationVersion: '2026.08.31.10.00',
      optionalOperations: RemoteControlConst.optionalOperations,
      sessionCount: 2,
      ...overrides,
    }
  }

  static pairingBundle() {
    const keys = RemoteControlPeerKeys.generateSigningKeyPair()
    return RemoteControlPairing.bundle({
      remoteComputerId: 'computer-paired',
      remoteEndpointId: 'endpoint-paired',
      configIdentity: 'config-paired',
      runtimeChannel: 'development',
      displayName: 'Paired computer',
      signing: {
        algorithm: 'ed25519',
        publicKey: keys.publicKey,
        fingerprint: RemoteControlPeerKeys.fingerprint(keys.publicKey),
      },
    }, { host: 'paired.lan', port: 47_151 })
  }
}

describe('app-client-cli/app/app', () => {
  it.each([
    ['worktree', 'sessions.worktree'], ['conflicts', 'sessions.conflicts'],
    ['transcript', 'sessions.transcript'], ['scripts', 'sessions.scripts'],
    ['close', 'sessions.remove'], ['purge', 'sessions.remove'],
    ['remove', 'sessions.remove'], ['retry-setup', 'sessions.retrySetup'],
    ['cleanup-worktree', 'sessions.cleanupWorktree'], ['discard-worktree', 'sessions.discardWorktree'],
  ])('routes %s to the selected source and checks its own capability before sending', async (command, operation) => {
    const h = new CliHarness()
    h.client.computers = [CliHarness.computer()]
    const args = ['sessions', command, '--number', '001', '--computer', 'endpoint-remote']
    expect(await new AppClientCli(args, h.deps()).run()).toBe(0)
    expect(h.client.requests).toEqual([])
    expect(h.client.remoteRequests.at(-1)).toMatchObject({ remoteEndpointId: 'endpoint-remote',
      request: { operation, body: { session: { kind: 'sessionId', sessionId: 'session-001' } } } })
    const old = new CliHarness()
    old.client.computers = [CliHarness.computer({ optionalOperations: [] })]
    expect(await new AppClientCli(args, old.deps()).run()).toBe(6)
    expect(old.client.remoteRequests).toEqual([])
    expect(old.parsedOutput()).toMatchObject({ error: { detail: expect.stringContaining(operation) } })
  })

  it('pulls the listed files of a source session into the target directory and reports each one', async () => {
    const to = join(mkdtempSync(join(tmpdir(), 'jamat-v3-cli-pull-')), 'shots')
    try {
      const h = new CliHarness()
      h.client.computers = [CliHarness.computer()]
      h.client.fileSources = { 'S:/src/navod-1.png': Buffer.from('one'), 'S:/src/navod-2.png': Buffer.from('two') }
      const args = ['files', 'pull', '--computer', 'endpoint-remote', '--number', '001', '--path', 'S:/src/navod-*.png', '--to', to]
      expect(await new AppClientCli(args, h.deps()).run()).toBe(0)
      expect(h.client.requests).toEqual([])
      expect(h.client.remoteRequests.map((entry) => [entry.request.operation, (entry.request.body as { session?: unknown }).session]))
        .toEqual(expect.arrayContaining([
          ['files.list', { kind: 'sessionId', sessionId: 'session-001' }],
          ['files.read', { kind: 'sessionId', sessionId: 'session-001' }],
        ]))
      expect(h.parsedOutput()).toMatchObject({ ok: true, operation: 'files.list', value: { to, written: 2, files: [
        { name: 'navod-1.png', state: 'written', path: join(to, 'navod-1.png'), size: 3 },
        { name: 'navod-2.png', state: 'written', size: 3 },
      ] } })
      expect(readFileSync(join(to, 'navod-2.png'), 'utf8')).toBe('two')
      const again = new CliHarness()
      again.client.computers = [CliHarness.computer()]
      again.client.fileSources = h.client.fileSources
      expect(await new AppClientCli(args, again.deps()).run()).toBe(4)
      expect(again.parsedOutput()).toMatchObject({ ok: false, error: { code: 'conflict', data: { written: 0 } } })
      expect(await new AppClientCli([...args, '--overwrite'], again.deps()).run()).toBe(0)
    } finally {
      rmSync(join(to, '..'), { recursive: true, force: true })
    }
  })

  it('refuses files pull without --computer and against a source without file transfer, before anything is sent', async () => {
    const h = new CliHarness()
    expect(await new AppClientCli(['files', 'pull', '--session-id', 'source', '--path', 'x', '--to', 'out'], h.deps()).run()).toBe(2)
    expect(h.discoveries).toBe(0)
    const old = new CliHarness()
    old.client.computers = [CliHarness.computer({ optionalOperations: ['files.list'] })]
    expect(await new AppClientCli(['files', 'pull', '--computer', 'endpoint-remote', '--session-id', 'source', '--path', 'x', '--to', 'out'],
      old.deps()).run()).toBe(6)
    expect(old.client.remoteRequests).toEqual([])
    expect(old.parsedOutput()).toMatchObject({ error: { detail: expect.stringContaining('files.read') } })
  })

  it('creates source children and initiates Finish with a reusable operation ID', async () => {
    const h = new CliHarness()
    h.client.computers = [CliHarness.computer()]
    expect(await new AppClientCli(['sessions', 'create', '--directory', 'Q:/source', '--parent-session', 'parent',
      '--parent-kind', 'worktree', '--computer', 'endpoint-remote', '--operation-id', 'create-source'], h.deps()).run()).toBe(0)
    expect(h.client.remoteRequests.at(-1)).toMatchObject({ request: { operation: 'sessions.create', operationId: 'create-source',
      body: { spec: { parent: { sessionId: 'parent', kind: 'worktree' } } } } })
    expect(await new AppClientCli(['sessions', 'finish-worktree', '--session-id', 'source-child', '--choice', 'commit',
      '--computer', 'endpoint-remote', '--operation-id', 'finish-source'], h.deps()).run()).toBe(0)
    expect(h.client.remoteRequests.at(-1)).toMatchObject({ request: { operation: 'sessions.finishWorktree', operationId: 'finish-source',
      body: { session: { kind: 'sessionId', sessionId: 'source-child' }, choice: 'commit' } } })
    expect(h.client.requests).toEqual([])
  })

  it.each([
    ['sessions', 'finalize', '--session-id', 'source', '--acknowledge-setup', 'hash'],
    ['sessions', 'finish-worktree', '--session-id', 'source', '--choice', 'commit', '--confirm-working'],
    ['sessions', 'update-main', '--session-id', 'source', '--confirm-live', 'running'],
    ['sessions', 'scripts', '--self'],
  ])('refuses caller-manufactured source agreements or local self identity: %j', async (...args) => {
    const h = new CliHarness()
    h.env.JAMAT_V3_SESSION_ID = 'local'
    expect(await new AppClientCli([...args, '--computer', 'endpoint-remote'], h.deps()).run()).toBe(2)
    expect(h.discoveries).toBe(0)
    expect(h.client.remoteRequests).toEqual([])
  })

  it('cancels a review by UUID without closing its session or launching Tortoise', async () => {
    const h = new CliHarness()
    h.client.sessions = []
    expect(await new AppClientCli(['commit', 'cancel', '--commit-session-id', '11111111-1111-4111-8111-111111111111', '--operation-id', 'cancel-review'], h.deps()).run()).toBe(0)
    expect(h.client.requests).toMatchObject([{ operation: 'tabs.cancelCommit', operationId: 'cancel-review',
      body: { commitSessionId: '11111111-1111-4111-8111-111111111111' } }])
    expect(h.parsedOutput()).toMatchObject({ ok: true, value: { state: 'cancelled', closed: true } })
    expect(h.client.requests).toHaveLength(1)
    expect(h.asideCalls).toEqual([])
  })

  it('refuses cancellation on older controllers without issuing another operation', async () => {
    const h = new CliHarness()
    h.descriptor.optionalOperations = ['tabs.openCommit', 'tabs.commitStatus']
    expect(await new AppClientCli(['commit', 'cancel', '--commit-session-id', '11111111-1111-4111-8111-111111111111'], h.deps()).run()).toBe(6)
    expect(h.client.requests).toEqual([])
    expect(h.asideCalls).toEqual([])
  })

  it('does not accept an acknowledgement without confirmed cancellation and closure', async () => {
    for (const value of [{ accepted: true }, { kind: 'commit-status', commitSessionId: '11111111-1111-4111-8111-111111111111',
      sessionId: 'session-001', vcs: 'svn', scopeRoot: 'Q:/Apps/One', state: 'editing', closed: false, revision: null, detail: null }]) {
      const h = new CliHarness()
      h.client.cancelResponse = value
      expect(await new AppClientCli(['commit', 'cancel', '--commit-session-id', '11111111-1111-4111-8111-111111111111'], h.deps()).run()).toBe(7)
      expect(h.parsedOutput()).toMatchObject({ ok: false, error: { code: 'operation-failed' } })
      expect(h.asideCalls).toEqual([])
    }
  })

  it('confirms a cancel whose answer came before the review closed by reading the same review', async () => {
    const h = new CliHarness()
    h.client.cancelResponse = { kind: 'commit-status', commitSessionId: '11111111-1111-4111-8111-111111111111',
      sessionId: 'session-001', vcs: 'svn', scopeRoot: 'Q:/Apps/One', state: 'editing', closed: false, revision: null, detail: null }
    h.client.commitStatus = { state: 'cancelled', closed: true, revision: null }
    expect(await new AppClientCli(['commit', 'cancel', '--commit-session-id', '11111111-1111-4111-8111-111111111111'], h.deps()).run()).toBe(0)
    expect(h.client.requests.map((request) => request.operation)).toEqual(['tabs.cancelCommit', 'tabs.commitStatus'])
    expect(h.parsedOutput()).toMatchObject({ ok: true, operation: 'tabs.cancelCommit', value: { state: 'cancelled', closed: true } })
  })

  it('rejects malformed cancellation arguments before discovery', async () => {
    for (const args of [['commit', 'cancel'], ['commit', 'cancel', '--commit-session-id', 'wrong'],
      ['commit', 'cancel', '--commit-session-id', '11111111-1111-4111-8111-111111111111', '--force']]) {
      const h = new CliHarness()
      expect(await new AppClientCli(args, h.deps()).run()).toBe(2)
      expect(h.discoveries).toBe(0)
    }
  })

  it.each(['svn', 'git'])('waits through the %s open into the returned commit UUID on the same controller', async (vcs) => {
    const h = new CliHarness()
    h.env.JAMAT_V3_SESSION_ID = 'session-001'
    h.client.sessions[0] = { ...h.client.sessions[0]!, life: 'live' }
    expect(await new AppClientCli([`commit-${vcs}-jamat`, '--self', '--wait', '--fallback', 'report'], h.deps()).run()).toBe(0)
    expect(h.discoveries).toBe(1)
    expect(h.client.requests.map((request) => request.operation)).toEqual(['sessions.list', 'tabs.openCommit', 'tabs.commitStatus'])
    expect(h.client.requests[2]?.body).toEqual({ commitSessionId: '11111111-1111-4111-8111-111111111111' })
    expect(h.parsedOutput()).toMatchObject({ value: { state: 'committed', revision: '42' } })
    expect(h.output).toHaveLength(1)
    expect(h.asideCalls).toEqual([])
  })
  it('reads a completed commit without requiring a live agent session', async () => {
    const h = new CliHarness()
    h.client.sessions = []
    expect(await new AppClientCli(['commit', 'status', '--commit-session-id', '11111111-1111-4111-8111-111111111111'], h.deps()).run()).toBe(0)
    expect(h.client.requests.map((request) => request.operation)).toEqual(['tabs.commitStatus'])
  })
  it('discovers a restarted client again while waiting, and reads the same review there', async () => {
    const h = new CliHarness()
    h.client.operationErrors.set('tabs.commitStatus', { code: 'unavailable', detail: 'control endpoint is unavailable' })
    const restarted = new FakeCliClient()
    let clients = 0
    const deps = { ...h.deps(), client: () => ++clients === 1 ? h.client : restarted }
    expect(await new AppClientCli(['commit', 'status', '--commit-session-id', '11111111-1111-4111-8111-111111111111', '--wait'], deps).run()).toBe(0)
    expect(h.discoveries).toBe(2)
    expect(restarted.requests.map((request) => request.operation)).toEqual(['tabs.commitStatus'])
    expect(h.parsedOutput()).toMatchObject({ value: { state: 'committed' } })
  })
  it.each(['svn', 'git'])('recovers a timed-out %s status read without opening another review', async (vcs) => {
    const h = new CliHarness()
    h.env.JAMAT_V3_SESSION_ID = 'session-001'
    h.client.sessions[0] = { ...h.client.sessions[0]!, life: 'live' }
    h.client.operationErrors.set('tabs.commitStatus', { code: 'timeout', detail: 'The AppClientUI control request timed out' })
    let time = 0
    expect(await new AppClientCli([`commit-${vcs}-jamat`, '--self', '--wait', '--timeout-ms', '5000'], {
      ...h.deps(), now: () => time, pause: async (ms) => {
        time += ms
        h.client.operationErrors.delete('tabs.commitStatus')
      },
    }).run()).toBe(0)
    expect(h.discoveries).toBe(1)
    expect(h.client.requests.map(request => request.operation))
      .toEqual(['sessions.list', 'tabs.openCommit', 'tabs.commitStatus', 'tabs.commitStatus'])
    expect(h.client.requests.slice(2).map(request => request.body))
      .toEqual(Array(2).fill({ commitSessionId: '11111111-1111-4111-8111-111111111111' }))
    expect(h.parsedOutput()).toMatchObject({ ok: true, value: { state: 'committed', revision: '42' } })
    expect(h.output).toHaveLength(1)
    expect(h.asideCalls).toEqual([])
  })
  it('refuses invalid UUIDs and wait options before discovery', async () => {
    for (const args of [['commit', 'status', '--commit-session-id', 'other'], ['commit-svn-jamat', '--self', '--timeout-ms', '1'],
      ['commit-git-jamat', '--self', '--wait', '--timeout-ms', '0']]) {
      const h = new CliHarness()
      expect(await new AppClientCli(args, h.deps()).run()).toBe(2)
      expect(h.discoveries).toBe(0)
    }
  })
  it('refuses missing status capability before opening a dialog to wait on', async () => {
    const h = new CliHarness()
    h.env.JAMAT_V3_SESSION_ID = 'session-001'
    h.client.sessions[0] = { ...h.client.sessions[0]!, life: 'live' }
    h.descriptor.optionalOperations = ['tabs.openCommit']
    expect(await new AppClientCli(['commit-svn-jamat', '--self', '--wait'], h.deps()).run()).toBe(6)
    expect(h.client.requests.map((request) => request.operation)).toEqual(['sessions.list'])
    expect(h.asideCalls).toEqual([])
  })
  it.each(['svn', 'git'])('opens a different %s project in the originating session without falling back', async (vcs) => {
    const h = new CliHarness()
    h.env.JAMAT_V3_SESSION_ID = 'session-001'
    h.client.sessions[0] = { ...h.client.sessions[0]!, life: 'live' }
    const scope = 'Q:/Other/Project'
    expect(await new AppClientCli([`commit-${vcs}-jamat`, '--self', '--path', scope, '--fallback', 'report'], h.deps()).run()).toBe(0)
    expect(h.parsedOutput()).toMatchObject({ ok: true, value: { kind: 'commit-opened' } })
    expect(h.client.requests).toMatchObject([{ operation: 'sessions.list' }, { operation: 'tabs.openCommit', body: { scope } }])
    expect(h.asideCalls).toEqual([])
    expect(h.writtenMessages).toEqual([])
  })
  it('passes the exact sibling scope and message to native review', async () => {
    const h = new CliHarness()
    h.client.sessions[0] = { ...h.client.sessions[0]!, life: 'live' }
    expect(await new AppClientCli(['commit-git-jamat', '--session-id', 'session-001', '--path', '../OneMore', '--message-file', 'proposal.txt'], h.deps()).run()).toBe(0)
    expect(h.asideCalls).toEqual([])
    expect(h.client.requests).toMatchObject([{ operation: 'sessions.list' }, { operation: 'tabs.openCommit', body: { scope: '../OneMore', message: h.messageInput } }])
  })
  it('keeps a nested scope inside the session in Jamat', async () => {
    const h = new CliHarness()
    h.client.sessions[0] = { ...h.client.sessions[0]!, life: 'live' }
    expect(await new AppClientCli(['commit-svn-jamat', '--session-id', 'session-001', '--path', 'nested'], h.deps()).run()).toBe(0)
    expect(h.client.requests).toMatchObject([{ operation: 'sessions.list' }, { operation: 'tabs.openCommit', body: { scope: 'nested' } }])
    expect(h.asideCalls).toEqual([])
  })

  it('forwards a literal file list and rejects malformed lists before discovery', async () => {
    const h = new CliHarness()
    h.client.sessions[0] = { ...h.client.sessions[0]!, life: 'live' }
    const paths = ['Q:/Outside/first @.txt', 'Q:/Outside/second.txt']
    expect(await new AppClientCli(['commit-svn-jamat', '--session-id', 'session-001', '--paths-file', 'paths.json'],
      { ...h.deps(), readJson: () => paths }).run()).toBe(0)
    expect(h.client.requests).toMatchObject([{ operation: 'sessions.list' }, { operation: 'tabs.openCommit', body: { paths: paths.map((path) => resolve(path)) } }])
    expect(h.asideCalls).toEqual([])
    for (const input of [[], [''], ['a\nb'], [42], {}, ['a', null]]) {
      const invalid = new CliHarness()
      expect(await new AppClientCli(['commit-svn-jamat', '--self', '--paths-file', 'paths.json'],
        { ...invalid.deps(), readJson: () => input }).run()).toBe(2)
      expect(invalid.client.requests).toEqual([])
    }
  })
  it('forwards a node-only directory beside subtree and file targets and refuses an unknown key before discovery', async () => {
    const h = new CliHarness()
    h.client.sessions[0] = { ...h.client.sessions[0]!, life: 'live' }
    const input = [{ path: 'Q:/Group', depth: 'empty' }, { path: 'Q:/Group/Project', depth: 'infinity' }, 'Q:/Group/notes.md']
    expect(await new AppClientCli(['commit-svn-jamat', '--session-id', 'session-001', '--paths-file', 'paths.json'],
      { ...h.deps(), readJson: () => input }).run()).toBe(0)
    expect(h.client.requests).toMatchObject([{ operation: 'sessions.list' }, { operation: 'tabs.openCommit', body: { paths: [
      { path: resolve('Q:/Group'), depth: 'empty' }, { path: resolve('Q:/Group/Project'), depth: 'infinity' }, resolve('Q:/Group/notes.md')] } }])
    for (const target of [{ path: 'Q:/Group' }, { path: 'Q:/Group', depth: 'files' }, { path: 'Q:/Group', depth: 'empty', recursive: false },
      { depth: 'empty' }, { path: '', depth: 'empty' }, ['Q:/Group']]) {
      const invalid = new CliHarness()
      expect(await new AppClientCli(['commit-svn-jamat', '--self', '--paths-file', 'paths.json'],
        { ...invalid.deps(), readJson: () => [target] }).run()).toBe(2)
      expect(invalid.parsedOutput()).toMatchObject({ ok: false, error: { code: 'invalid-request' } })
      expect(invalid.discoveries).toBe(0)
    }
  })
  it('forwards a shown-only project beside its checked files, drops checked: true and refuses checked: false off infinity', async () => {
    const h = new CliHarness()
    h.client.sessions[0] = { ...h.client.sessions[0]!, life: 'live' }
    const input = [{ path: 'Q:/Group/Project', depth: 'infinity', checked: false }, 'Q:/Group/Project/a.ts',
      { path: 'Q:/Group/Project/lib', depth: 'infinity', checked: true }, { path: 'Q:/Group', depth: 'empty', checked: true }]
    expect(await new AppClientCli(['commit-svn-jamat', '--session-id', 'session-001', '--paths-file', 'paths.json', '--fallback', 'report'],
      { ...h.deps(), readJson: () => input }).run()).toBe(0)
    const sent = h.client.requests[1]
    if (sent?.operation !== 'tabs.openCommit') throw new Error('No review was opened')
    expect(sent.body.paths).toEqual([
      { path: resolve('Q:/Group/Project'), depth: 'infinity', checked: false }, resolve('Q:/Group/Project/a.ts'),
      { path: resolve('Q:/Group/Project/lib'), depth: 'infinity' }, { path: resolve('Q:/Group'), depth: 'empty' }])
    for (const target of [{ path: 'Q:/Group', depth: 'empty', checked: false }, { path: 'Q:/Group', depth: 'infinity', checked: 'false' },
      { path: 'Q:/Group', depth: 'infinity', checked: null }, { path: 'Q:/Group', checked: false },
      { path: 'Q:/Group', depth: 'infinity', checked: false, recursive: true }]) {
      const invalid = new CliHarness()
      expect(await new AppClientCli(['commit-svn-jamat', '--self', '--paths-file', 'paths.json'],
        { ...invalid.deps(), readJson: () => [target] }).run()).toBe(2)
      expect(invalid.parsedOutput()).toMatchObject({ ok: false, error: { code: 'invalid-request' } })
      expect(invalid.discoveries).toBe(0)
    }
  })
  it('refuses to hand a shown-only directory to Tortoise, which would check every row it shows', async () => {
    const h = new CliHarness()
    h.client.sessions = []
    expect(await new AppClientCli(['commit-svn-jamat', '--session-id', 'session-001', '--paths-file', 'paths.json'],
      { ...h.deps(), readJson: () => [{ path: 'Q:/Group/Project', depth: 'infinity', checked: false }, 'Q:/Group/Project/a.ts'] }).run()).toBe(2)
    expect(h.parsedOutput()).toMatchObject({ ok: false, error: { code: 'invalid-request', detail: expect.stringContaining('unchecked') } })
    expect(h.asideCalls).toEqual([])
  })
  it('exits with invalid-request and opens no Tortoise when an older Jamat refuses a node-only target', async () => {
    const h = new CliHarness()
    h.client.sessions[0] = { ...h.client.sessions[0]!, life: 'live' }
    h.client.openCommitError = { code: 'invalid-request', detail: 'paths.0: must be a string' }
    expect(await new AppClientCli(['commit-svn-jamat', '--session-id', 'session-001', '--paths-file', 'paths.json', '--fallback', 'tortoise'],
      { ...h.deps(), readJson: () => [{ path: 'Q:/Group', depth: 'empty' }] }).run()).toBe(2)
    expect(h.parsedOutput()).toMatchObject({ ok: false, error: { code: 'invalid-request', detail: 'paths.0: must be a string' } })
    expect(h.asideCalls).toEqual([])
  })
  it('refuses to hand a node-only directory to Tortoise, which would show its whole subtree', async () => {
    const h = new CliHarness()
    h.client.sessions = []
    expect(await new AppClientCli(['commit-svn-jamat', '--session-id', 'session-001', '--paths-file', 'paths.json'],
      { ...h.deps(), readJson: () => [{ path: 'Q:/Group', depth: 'empty' }] }).run()).toBe(2)
    expect(h.parsedOutput()).toMatchObject({ ok: false, error: { code: 'invalid-request', detail: expect.stringContaining('own node') } })
    expect(h.asideCalls).toEqual([])
  })
  it('lets a worktree session request a review of its main project', async () => {
    const h = new CliHarness()
    h.client.sessions[0] = { ...h.client.sessions[0]!, life: 'live', worktree: {
      worktreePath: 'Q:/Apps/One/.worktrees/task', branch: 'jamat/task', baseCommit: 'abc', kind: 'git', choices: ['merge', 'keep', 'discard'], diff: null, baseMoved: false,
    } }
    expect(await new AppClientCli(['commit-svn-jamat', '--session-id', 'session-001', '--path', 'Q:/Apps/One', '--fallback', 'report'], h.deps()).run()).toBe(0)
    expect(h.parsedOutput()).toMatchObject({ value: { kind: 'commit-opened' } })
    expect(h.client.requests).toMatchObject([{ operation: 'sessions.list' }, { operation: 'tabs.openCommit', body: { scope: 'Q:/Apps/One' } }])
  })
  it('opens a native SVN dialog for --self with the proposed message, without invoking the fallback', async () => {
    const harness = new CliHarness()
    harness.env.JAMAT_V3_SESSION_ID = 'session-001'
    harness.client.sessions[0] = { ...harness.client.sessions[0]!, life: 'live' }
    expect(await new AppClientCli(['commit-svn-jamat', '--self', '--message-file', 'proposal.txt', '--fallback', 'report'], harness.deps()).run()).toBe(0)
    expect(harness.client.requests).toMatchObject([{ operation: 'sessions.list' }, { operation: 'tabs.openCommit',
      body: { session: { kind: 'sessionId', sessionId: 'session-001' }, vcs: 'svn', message: harness.messageInput } }])
    expect(harness.asideCalls).toEqual([])
  })

  it.each(['unavailable', 'conflict', 'timeout', 'forbidden', 'operation-failed'] as const)('uses the aside only for discovery unavailable, not %s', async (code) => {
    const harness = new CliHarness()
    harness.discoveryError = { code, detail: 'Discovery refused' }
    await new AppClientCli(['commit-svn-jamat', '--self', '--message', 'Český návrh\n\nBody'], harness.deps()).run()
    if (code === 'unavailable') {
      expect(harness.asideCalls).toMatchObject([{ vcs: 'svn', messageFile: 'Q:/temp/message.txt', reason: 'jamat-unavailable' }])
      expect(harness.writtenMessages).toEqual(['Český návrh\n\nBody'])
      expect(harness.parsedOutput()).toMatchObject({ ok: true, value: { kind: 'opened-aside', tool: 'tortoisesvn' } })
    } else expect(harness.asideCalls).toEqual([])
  })

  it.each(['absent', 'ended'] as const)('opens TortoiseGit for an %s session and sends no commit operation', async (state) => {
    const harness = new CliHarness()
    if (state === 'absent') harness.client.sessions = []
    expect(await new AppClientCli(['commit-git-jamat', '--session-id', 'session-001'], harness.deps()).run()).toBe(0)
    expect(harness.asideCalls).toMatchObject([{ vcs: 'git', reason: 'session-not-open' }])
    expect(harness.client.requests.map((request) => request.operation)).toEqual(['sessions.list'])
  })

  it.each(['unavailable', 'absent', 'ended', 'no-self'] as const)('reports %s to the fallback owner without launching or writing a message file', async (state) => {
    const harness = new CliHarness()
    if (state === 'unavailable') harness.discoveryError = { code: 'unavailable', detail: 'No controller' }
    else if (state === 'absent') harness.client.sessions = []
    else if (state !== 'ended' && state !== 'no-self') throw new Error(`Unknown fixture: ${state}`)
    const selector = state === 'no-self' ? ['--self'] : ['--session-id', 'session-001']
    expect(await new AppClientCli(['commit-svn-jamat', ...selector, '--path', 'nested', '--message', 'Proposal', '--fallback', 'report'], harness.deps()).run()).toBe(0)
    expect(harness.parsedOutput()).toEqual({ ok: true, value: { kind: 'fallback-required',
      reason: state === 'unavailable' ? 'jamat-unavailable' : 'session-not-open', scope: resolve('Q:/Apps/One', 'nested') } })
    expect(harness.asideCalls).toEqual([])
    expect(harness.writtenMessages).toEqual([])
    expect(harness.client.requests.every((request) => request.operation === 'sessions.list')).toBe(true)
  })

  it('reports capability, listing and ambiguous selector failures without a fallback', async () => {
    const old = new CliHarness()
    old.descriptor.optionalOperations = []
    expect(await new AppClientCli(['commit-svn-jamat', '--self', '--fallback', 'report'], old.deps()).run()).toBe(6)
    expect(old.parsedOutput()).toMatchObject({ ok: false })
    expect(old.asideCalls).toEqual([])
    const listing = new CliHarness()
    listing.client.responseError = { code: 'unavailable', detail: 'List unavailable' }
    expect(await new AppClientCli(['commit-svn-jamat', '--session-id', 'session-001'], listing.deps()).run()).toBe(6)
    expect(listing.asideCalls).toEqual([])
    const ambiguous = new CliHarness()
    ambiguous.client.sessions.push({ ...ambiguous.client.sessions[0]!, sessionId: 'other' })
    expect(await new AppClientCli(['commit-svn-jamat', '--number', '001'], ambiguous.deps()).run()).toBe(4)
    expect(ambiguous.asideCalls).toEqual([])
  })

  it.each([
    ['--self', '--session-id', 'one'], ['--self', '--config-dir', 'Q:/config'], ['--self', '--number', '001'],
    ['--self', '--message', 'one', '--message-file', 'two'], ['--self', '--computer', 'remote'], ['--self', '--unknown'],
    ['--self', '--message', 'x'.repeat(16_385)], ['--self', '--fallback', 'anything'],
  ])('rejects invalid commit arguments before discovery: %j', async (...args) => {
    const harness = new CliHarness()
    expect(await new AppClientCli(['commit-svn-jamat', ...args], harness.deps()).run()).toBe(2)
    expect(harness.discoveries).toBe(0)
    expect(harness.asideCalls).toEqual([])
  })

  it('rejects unknown and command-specific arguments before config discovery', async () => {
    const unknown = new CliHarness()
    const wrongCommand = new CliHarness()

    expect(await new AppClientCli(
      ['status', '--config-dirr', 'Q:\\Wrong'],
      unknown.deps(),
    ).run()).toBe(2)
    expect(await new AppClientCli(
      ['sessions', 'list', '--panel-id', 'x'],
      wrongCommand.deps(),
    ).run()).toBe(2)
    expect(unknown.configLoads).toBe(0)
    expect(wrongCommand.configLoads).toBe(0)
    expect(unknown.parsedOutput()).toMatchObject({
      protocol: RemoteControlConst.protocol,
      ok: false,
      error: { code: 'invalid-request' },
    })
  })

  it('rejects config directory and config identity selectors together before discovery', async () => {
    const harness = new CliHarness()

    expect(await new AppClientCli([
      'status',
      '--config-dir', 'Q:\\Config',
      '--config-identity', 'identity-a',
    ], harness.deps()).run()).toBe(2)
    expect(harness.configLoads).toBe(0)
    expect(harness.discoveries).toBe(0)
    expect(harness.parsedOutput()).toMatchObject({
      ok: false,
      error: { code: 'invalid-request', detail: expect.stringContaining('mutually exclusive') },
    })
  })

  it('lists the registry, reads one entry, and refuses a name it does not have', async () => {
    const harness = new CliHarness()
    expect(await new AppClientCli(['operations', 'list'], harness.deps()).run()).toBe(0)
    expect(harness.client.requests.at(-1)).toMatchObject({ operation: 'system.operations', body: {} })

    expect(await new AppClientCli(['operations', 'get', '--operation', 'uiSettings.get'], harness.deps()).run()).toBe(0)
    expect(harness.parsedOutput(1)).toMatchObject({ ok: true, operation: 'system.operations', value: { name: 'uiSettings.get', kind: 'read' } })

    expect(await new AppClientCli(['operations', 'get', '--operation', 'notes.erase'], harness.deps()).run()).toBe(3)
    expect(harness.parsedOutput(2)).toMatchObject({ ok: false, error: { code: 'not-found' } })
  })

  it('calls any operation by name, adding an operation id only where the catalog says it writes', async () => {
    const harness = new CliHarness()
    expect(await new AppClientCli([
      'call', '--operation', 'sessions.fork', '--body', '{"session":{"kind":"sessionId","sessionId":"session-001"},"name":"x"}',
    ], harness.deps()).run()).toBe(0)
    expect(harness.client.requests.at(-1)).toMatchObject({
      operation: 'sessions.fork',
      operationId: 'operation-1',
      body: { session: { kind: 'sessionId', sessionId: 'session-001' }, name: 'x' },
    })

    harness.jsonInput = {}
    expect(await new AppClientCli(['call', '--operation', 'uiSettings.get', '--body-file', 'body.json'], harness.deps()).run()).toBe(0)
    const read = harness.client.requests.at(-1)
    expect(read).toMatchObject({ operation: 'uiSettings.get', body: {} })
    expect(read).not.toHaveProperty('operationId')

    expect(await new AppClientCli(['call', '--operation', 'uiSettings.get', '--operation-id', 'mine'], harness.deps()).run()).toBe(2)
    expect(await new AppClientCli(['call', '--operation', 'notes.erase'], harness.deps()).run()).toBe(3)
    expect(await new AppClientCli(['call', '--operation', 'uiSettings.get', '--body', '{nope'], harness.deps()).run()).toBe(2)
    expect(await new AppClientCli(['call', '--operation', 'x.y', '--body', '{}', '--body-file', 'b.json'], harness.deps()).run()).toBe(2)
  })

  it('asks the running client for a restart as one write with an empty body', async () => {
    const harness = new CliHarness()
    expect(await new AppClientCli(['app', 'restart'], harness.deps()).run()).toBe(0)
    expect(harness.client.requests.at(-1)).toMatchObject({ operation: 'app.restart', operationId: expect.any(String), body: {} })
    expect(await new AppClientCli(['app', 'restart', '--now'], harness.deps()).run()).toBe(2)
  })

  it('opens a ticket session as one tickets.open write, mapping --mode to the isolation', async () => {
    const harness = new CliHarness()
    const url = 'https://svntea.test/applications/Jamat/issues/114'
    expect(await new AppClientCli(['tickets', 'open', '--url', url, '--stage', 'plan', '--mode', 'wc', '--agent', 'claude'], harness.deps()).run()).toBe(0)
    expect(harness.client.requests.filter((request) => String(request.operation) === 'tickets.open')).toEqual([expect.objectContaining({
      operation: 'tickets.open', operationId: expect.any(String), body: { url, stage: 'plan', isolation: 'wc', agent: 'claude' } })])
    expect(await new AppClientCli(['tickets', 'open', '--url', url, '--model', 'gemini-4-neon-high', '--effort', 'high'], harness.deps()).run()).toBe(0)
    expect(harness.client.requests.at(-1)).toMatchObject({ body: { url, model: 'gemini-4-neon-high', effort: 'high' } })
  })

  it('refuses tickets open without --url or with an unknown flag before any request, and an older client answers not-found', async () => {
    const harness = new CliHarness()
    expect(await new AppClientCli(['tickets', 'open'], harness.deps()).run()).toBe(2)
    expect(await new AppClientCli(['tickets', 'open', '--url', 'u', '--worktree', 'x'], harness.deps()).run()).toBe(2)
    expect(harness.client.requests).toEqual([])
    harness.client.missingOperations = ['tickets.open']
    expect(await new AppClientCli(['tickets', 'open', '--url', 'u'], harness.deps()).run()).toBe(3)
    expect(harness.client.requests.some((request) => String(request.operation) === 'tickets.open')).toBe(false)
  })

  it('closes a continued ticket session via tickets close --self or selector', async () => {
    const harness = new CliHarness()
    harness.env.JAMAT_V3_SESSION_ID = 'sess-self-1'
    expect(await new AppClientCli(['tickets', 'close', '--self'], harness.deps()).run()).toBe(0)
    expect(harness.client.requests.at(-1)).toMatchObject({
      operation: 'tickets.close',
      operationId: expect.any(String),
      body: { session: { kind: 'sessionId', sessionId: 'sess-self-1' } },
    })
    expect(await new AppClientCli(['tickets', 'close', '--number', '014'], harness.deps()).run()).toBe(0)
    expect(harness.client.requests.at(-1)).toMatchObject({
      operation: 'tickets.close',
      operationId: expect.any(String),
      body: { session: { kind: 'number', number: '014' } },
    })
    expect(await new AppClientCli(['tickets', 'close'], harness.deps()).run()).toBe(2)
  })

  it('drives the project todo list through its operations, by session or by project directory', async () => {
    const harness = new CliHarness()
    const run = async (argv: string[]) => {
      expect(await new AppClientCli(argv, harness.deps()).run()).toBe(0)
      return harness.client.requests.at(-1)
    }
    const session = { kind: 'sessionId', sessionId: 'session-001' }

    expect(await run(['todos', 'list', '--session-id', 'session-001', '--query', 'sidebar', '--author', 'eva', '--open']))
      .toMatchObject({ operation: 'projectTodos.list', body: { session, filter: { text: 'sidebar', author: 'eva', done: false } } })
    const listed = await run(['todos', 'list', '--project', 'docs'])
    expect(listed).toMatchObject({ body: { project: resolve('Q:/Apps/One', 'docs') } })
    expect(listed).not.toHaveProperty('operationId')
    expect(await run(['todos', 'add', '--number', '014', '--title', 'New task', '--category', 'ui']))
      .toMatchObject({ operation: 'projectTodos.apply', operationId: expect.any(String),
        body: { session: { kind: 'number', number: '014' }, operation: { kind: 'add', title: 'New task', category: 'ui' } } })
    expect(await run(['todos', 'edit', '--session-id', 'session-001', '--id', 'a1', '--comment', 'two\nlines']))
      .toMatchObject({ body: { operation: { kind: 'edit', id: 'a1', comment: 'two\nlines' } } })
    expect((await run(['todos', 'edit', '--session-id', 'session-001', '--id', 'a1', '--title', 'T']))?.body)
      .toEqual({ session, operation: { kind: 'edit', id: 'a1', title: 'T' } })
    expect((await run(['todos', 'edit', '--session-id', 'session-001', '--id', 'a1', '--color', 'red']))?.body)
      .toEqual({ session, operation: { kind: 'edit', id: 'a1', color: 'red' } })
    expect(await run(['todos', 'add', '--session-id', 'session-001', '--title', 'Hue', '--color', 'teal']))
      .toMatchObject({ body: { operation: { kind: 'add', title: 'Hue', color: 'teal' } } })
    expect(await run(['todos', 'list', '--session-id', 'session-001', '--color', '']))
      .toMatchObject({ body: { filter: { color: '' } } })
    expect(await run(['todos', 'done', '--session-id', 'session-001', '--id', 'a1'])).toMatchObject({ body: { operation: { kind: 'toggle', id: 'a1', done: true } } })
    expect(await run(['todos', 'reopen', '--session-id', 'session-001', '--id', 'a1'])).toMatchObject({ body: { operation: { kind: 'toggle', id: 'a1', done: false } } })
    expect(await run(['todos', 'remove', '--session-id', 'session-001', '--id', 'a1'])).toMatchObject({ body: { operation: { kind: 'remove', id: 'a1' } } })
    expect((await run(['todos', 'open', '--session-id', 'session-001']))?.body).toEqual({ session })
    expect(await run(['todos', 'open', '--session-id', 'session-001', '--sidebar'])).toMatchObject({ operation: 'projectTodos.open', body: { view: 'sidebar' } })
    expect(await run(['todos', 'restore', '--session-id', 'session-001', '--id', 'a1']))
      .toMatchObject({ operation: 'projectTodos.restore', operationId: expect.any(String), body: { session, id: 'a1' } })
  })

  it('refuses a todos command that names two lists or nothing to change', async () => {
    const harness = new CliHarness()
    for (const argv of [
      ['todos', 'list', '--session-id', 'session-001', '--project', '.'],
      ['todos', 'list', '--session-id', 'session-001', '--open', '--done'],
      ['todos', 'edit', '--session-id', 'session-001', '--id', 'a1'],
      ['todos', 'add', '--session-id', 'session-001'],
      ['todos', 'open', '--project', '.'],
    ]) expect(await new AppClientCli(argv, harness.deps()).run()).toBe(2)
    expect(harness.client.requests.filter((request) => String(request.operation).startsWith('projectTodos.'))).toEqual([])
  })

  it('refuses the registry commands before HTTP on a Jamat that predates them', async () => {
    const old = new CliHarness()
    old.descriptor.optionalOperations = []
    for (const argv of [['operations', 'list'], ['call', '--operation', 'uiSettings.get'], ['calls', 'list'], ['events', 'poll']]) {
      expect(await new AppClientCli(argv, old.deps()).run()).toBe(6)
    }
    expect(old.client.requests).toEqual([])
  })

  it('reads the call log and polls the activity log', async () => {
    const harness = new CliHarness()
    expect(await new AppClientCli(['calls', 'list'], harness.deps()).run()).toBe(0)
    expect(harness.client.requests.at(-1)).toMatchObject({ operation: 'system.calls', body: {} })
    expect(await new AppClientCli(['events', 'poll', '--after', '7', '--wait-ms', '1000'], harness.deps()).run()).toBe(0)
    expect(harness.client.requests.at(-1)).toMatchObject({ operation: 'system.events', body: { after: 7, waitMs: 1000 } })
    expect(await new AppClientCli(['events', 'poll', '--wait-ms', '30001'], harness.deps()).run()).toBe(2)
  })

  it('resolves an account label and rejects an unknown account before sending create', async () => {
    const known = new CliHarness()
    expect(await new AppClientCli(['sessions', 'create', '--directory', 'Q:/One', '--agent', 'claude', '--account', 'Work'], known.deps()).run()).toBe(0)
    expect(known.client.requests.at(-1)).toMatchObject({ operation: 'sessions.create', body: { spec: { agent: { accountId: 'work-1' } } } })
    const unknown = new CliHarness()
    expect(await new AppClientCli(['sessions', 'create', '--directory', 'Q:/One', '--agent', 'claude', '--account', 'Missing'], unknown.deps()).run()).toBe(2)
    expect(unknown.client.requests.map(request => request.operation)).toEqual(['accounts.list'])
  })

  it('passes --model and --effort after the target catalog offers them', async () => {
    const h = new CliHarness()
    const argv = ['sessions', 'create', '--directory', 'Q:/One', '--agent', 'antigravity', '--model', 'gemini-4-neon-high', '--effort', 'high']
    expect(await new AppClientCli(argv, h.deps()).run(), JSON.stringify(h.parsedOutput())).toBe(0)
    expect(h.client.requests.map((request) => request.operation)).toEqual(['agents.describe', 'sessions.create'])
    const created = h.client.requests.at(-1)
    if (created?.operation !== 'sessions.create') throw new Error('Expected create')
    expect(created.body.spec.agent).toEqual({ agentId: 'antigravity', mode: 'new', model: 'gemini-4-neon-high', effort: 'high' })
    const plain = new CliHarness()
    expect(await new AppClientCli(['sessions', 'create', '--directory', 'Q:/One', '--agent', 'antigravity'], plain.deps()).run()).toBe(0)
    expect(plain.client.requests.map((request) => request.operation)).toEqual(['sessions.create'])
  })

  it('refuses a model or an effort the target catalog does not offer, before the create', async () => {
    const refused = async (extra: string[], detail: string): Promise<void> => {
      const h = new CliHarness()
      expect(await new AppClientCli(['sessions', 'create', '--directory', 'Q:/One', ...extra], h.deps()).run()).toBe(2)
      expect(h.client.requests.map((request) => request.operation)).toEqual(['agents.describe'])
      expect(h.parsedOutput()).toMatchObject({ ok: false, error: { code: 'invalid-request', detail: expect.stringContaining(detail) } })
    }
    await refused(['--agent', 'antigravity', '--model', 'gemini-9'], '--model gemini-9 is not offered for antigravity by the target; offered: gemini-4-neon-high, gemini-4-argon-low')
    await refused(['--agent', 'antigravity', '--model', 'gemini-4-argon-low', '--effort', 'max'], 'offered: low, medium, high')
    await refused(['--agent', 'antigravity', '--model', 'gemini-pro-orchestrator-neon', '--effort', 'high'], 'is not taken by antigravity model gemini-pro-orchestrator-neon')
    await refused(['--agent', 'antigravity', '--effort', 'ultra'], '--effort ultra is not offered for antigravity; offered: low, medium, high, xhigh, max')
    await refused(['--agent', 'codex', '--model', 'gpt-5.6-sol'], 'does not describe the codex agent')
  })

  it('accepts the model the target is configured on, and checks an effort without a model against it', async () => {
    const configured = new CliHarness()
    const argv = ['sessions', 'create', '--directory', 'Q:/One', '--agent', 'claude', '--model', 'claude-next', '--effort', 'max']
    expect(await new AppClientCli(argv, configured.deps()).run()).toBe(0)
    const haiku = new CliHarness()
    haiku.client.describedAgents = { agents: [{ agentId: 'claude', configuredModel: 'haiku',
      models: [{ id: 'haiku', label: 'Haiku', kind: 'alias', context: 200_000, efforts: [] }] }] }
    expect(await new AppClientCli(['sessions', 'create', '--directory', 'Q:/One', '--agent', 'claude', '--effort', 'high'], haiku.deps()).run()).toBe(2)
    expect(haiku.parsedOutput()).toMatchObject({ error: { detail: expect.stringContaining('not taken by claude model haiku') } })
  })

  it('asks the peer that runs the session for its catalog, and needs --agent for a model', async () => {
    const h = new CliHarness()
    h.client.computers = [CliHarness.computer()]
    const argv = ['sessions', 'create', '--directory', 'Q:/One', '--agent', 'antigravity', '--model', 'gemini-4-neon-high', '--computer', 'endpoint-remote']
    expect(await new AppClientCli(argv, h.deps()).run()).toBe(0)
    expect(h.client.remoteRequests.map((entry) => entry.request.operation)).toEqual(['agents.describe', 'sessions.create'])
    expect(h.client.requests).toEqual([])
    const bare = new CliHarness()
    expect(await new AppClientCli(['sessions', 'create', '--directory', 'Q:/One', '--model', 'opus'], bare.deps()).run()).toBe(2)
    expect(bare.client.requests).toEqual([])
  })

  it('lists target accounts and selects one, while an older peer keeps its default', async () => {
    const known = new CliHarness()
    known.client.computers = [CliHarness.computer()]
    const listed = await new AppClientCli(['accounts', 'list', '--computer', 'endpoint-remote'], known.deps()).run()
    expect(listed, JSON.stringify(known.parsedOutput())).toBe(0)
    expect(known.client.remoteRequests.at(-1)?.request).toMatchObject({ operation: 'accounts.list', body: {} })
    const argv = ['sessions', 'create', '--directory', 'Q:/One', '--agent', 'claude', '--account', 'Work', '--computer', 'endpoint-remote']
    expect(await new AppClientCli(argv, known.deps()).run()).toBe(0)
    expect(known.client.remoteRequests.at(-1)?.request).toMatchObject({ operation: 'sessions.create', body: { spec: { agent: { accountId: 'work-1' } } } })
    const old = new CliHarness()
    old.client.computers = [CliHarness.computer({ optionalOperations: [] })]
    old.client.operationErrors.set('accounts.list', { code: 'forbidden', detail: 'Remote peer did not grant agents.accounts' })
    expect(await new AppClientCli(argv, old.deps()).run()).toBe(0)
    const created = old.client.remoteRequests.at(-1)?.request
    expect(created).toMatchObject({ operation: 'sessions.create' })
    if (created?.operation !== 'sessions.create') throw new Error('Expected create')
    expect(created.body.spec.agent).toEqual({ agentId: 'claude', mode: 'new' })
  })

  it('maps every HTTP command to its operation and keeps explicit selectors', async () => {
    const cases: { args: string[]; operation: RemoteControlRequestUnion['operation'] }[] = [
      { args: [], operation: 'system.status' },
      { args: ['projects', 'list', '--category-id', 'apps', '--sort', 'recent'], operation: 'projects.list' },
      { args: ['sessions', 'list'], operation: 'sessions.list' },
      { args: ['sessions', 'create', '--directory', 'Q:\\One'], operation: 'sessions.create' },
      { args: ['sessions', 'reopen', '--session-id', 'session-1'], operation: 'sessions.reopen' },
      { args: ['sessions', 'finalize', '--number', '001'], operation: 'sessions.finalize' },
      { args: ['sessions', 'close', '--number', '001'], operation: 'sessions.remove' },
      { args: ['sessions', 'purge', '--number', '001'], operation: 'sessions.remove' },
      { args: ['sessions', 'remove', '--number', '001'], operation: 'sessions.remove' },
      { args: ['sessions', 'worktree', '--number', '001'], operation: 'sessions.worktree' },
      { args: ['sessions', 'discard-worktree', '--number', '001'], operation: 'sessions.discardWorktree' },
      { args: ['sessions', 'retry-setup', '--number', '001'], operation: 'sessions.retrySetup' },
      { args: ['sessions', 'cleanup-worktree', '--number', '001'], operation: 'sessions.cleanupWorktree' },
      { args: ['sessions', 'transcript', '--session-id', 'session-001'], operation: 'sessions.transcript' },
      { args: ['sessions', 'scripts', '--number', '001'], operation: 'sessions.scripts' },
      {
        args: ['sessions', 'color', '--session-id', 'session-001', '--color', 'cyan'],
        operation: 'sessions.color',
      },
      { args: ['sessions', 'group', '--number', '001', '--group', 'waiting'], operation: 'sessions.group' },
      { args: ['sessions', 'note', '--number', '001'], operation: 'sessions.note' },
      {
        args: ['sessions', 'note', '--number', '001', '--note', 'waiting for the review'],
        operation: 'sessions.setNote',
      },
      { args: ['sessions', 'note', '--number', '001', '--clear'], operation: 'sessions.setNote' },
      { args: ['tabs', 'list'], operation: 'tabs.list' },
      { args: ['tabs', 'open', '--number', '001'], operation: 'tabs.open' },
      {
        args: ['tabs', 'open-file', '--number', '001', '--path', 'reports/report.md'],
        operation: 'tabs.openFile',
      },
      { args: ['tabs', 'focus', '--panel-id', 'terminal:{}'], operation: 'tabs.focus' },
      { args: ['tabs', 'close', '--panel-id', 'terminal:{}'], operation: 'tabs.close' },
      { args: ['terminal', 'peek', '--session-id', 'session-1'], operation: 'terminal.peek' },
      {
        args: ['terminal', 'send', '--number', '001', '--text', 'status', '--enter'],
        operation: 'terminal.send',
      },
    ]
    for (const item of cases) {
      const harness = new CliHarness()
      expect(await new AppClientCli(item.args, harness.deps()).run()).toBe(0)
      expect(harness.client.requests.at(-1)?.operation).toBe(item.operation)
      expect(harness.output).toHaveLength(1)
      expect(harness.parsedOutput()).toMatchObject({ ok: true, operation: item.operation })
    }
  })

  it('takes --self for the note and a file tab, and a lone session UUID as --session-id', async () => {
    const id = '22222222-2222-4222-8222-222222222222'
    const cases: { args: string[]; operation: RemoteControlRequestUnion['operation']; sessionId: string }[] = [
      { args: ['sessions', 'note', '--self'], operation: 'sessions.note', sessionId: 'session-001' },
      { args: ['sessions', 'note', '--self', '--note', 'waiting'], operation: 'sessions.setNote', sessionId: 'session-001' },
      { args: ['tabs', 'open-file', '--self', '--path', 'report.md'], operation: 'tabs.openFile', sessionId: 'session-001' },
      { args: ['tabs', 'open-file', id, '--path', 'report.md'], operation: 'tabs.openFile', sessionId: id },
      { args: ['terminal', 'peek', id], operation: 'terminal.peek', sessionId: id },
    ]
    for (const item of cases) {
      const h = new CliHarness()
      h.env.JAMAT_V3_SESSION_ID = 'session-001'
      expect(await new AppClientCli(item.args, h.deps()).run(), item.args.join(' ')).toBe(0)
      expect(h.client.requests.at(-1)).toMatchObject({ operation: item.operation,
        body: { session: { kind: 'sessionId', sessionId: item.sessionId } } })
    }
    for (const args of [['tabs', 'open-file', id, '--session-id', id, '--path', 'x'], ['terminal', 'peek', id, '--number', '001'],
      ['sessions', 'note', id, '--self'], ['commit', 'status', id], ['tabs', 'list', id], ['sessions', 'note', 'session-001']]) {
      const h = new CliHarness()
      h.env.JAMAT_V3_SESSION_ID = 'session-001'
      expect(await new AppClientCli(args, h.deps()).run(), args.join(' ')).toBe(2)
      expect(h.discoveries).toBe(0)
    }
  })

  it('answers --help with the usage of the named commands before discovery', async () => {
    const h = new CliHarness()
    expect(await new AppClientCli(['sessions', '--help'], h.deps()).run()).toBe(0)
    expect(h.discoveries).toBe(0)
    const usage = h.parsedOutput() as { ok: boolean; value: { commands: { command: string; flags: string[] }[] } }
    expect(usage.ok).toBe(true)
    expect(usage.value.commands.every(({ command }) => command.startsWith('sessions '))).toBe(true)
    expect(usage.value.commands.find(({ command }) => command === 'sessions note')?.flags).toContain('--self')
    const all = new CliHarness()
    expect(await new AppClientCli(['-h'], all.deps()).run()).toBe(0)
    expect((all.parsedOutput() as typeof usage).value.commands.some(({ command }) => command === 'tabs open-file')).toBe(true)
    const text = new CliHarness()
    expect(await new AppClientCli(['terminal', 'send', '--number', '001', '--text', '-h'], text.deps()).run()).toBe(0)
    expect(text.client.requests.at(-1)).toMatchObject({ operation: 'terminal.send', body: { text: '-h' } })
  })

  it('lists remote computers and routes an eligible command through the selected endpoint', async () => {
    const listed = new CliHarness()
    listed.client.computers = [CliHarness.computer()]
    expect(await new AppClientCli(['remote', 'computers', 'list'], listed.deps()).run()).toBe(0)
    expect(listed.client.localRequests).toMatchObject([{ operation: 'remote.computers.list' }])

    const routed = new CliHarness()
    routed.client.computers = [CliHarness.computer()]
    expect(await new AppClientCli(
      ['sessions', 'list', '--computer', 'Remote computer'],
      routed.deps(),
    ).run()).toBe(0)
    expect(routed.client.requests).toEqual([])
    expect(routed.client.localRequests).toMatchObject([{ operation: 'remote.computers.list' }])
    expect(routed.client.remoteRequests).toMatchObject([{
      remoteEndpointId: 'endpoint-remote',
      request: { operation: 'sessions.list' },
    }])
  })

  it('requires an unambiguous computer and rejects local tab presentation for remote create', async () => {
    const ambiguous = new CliHarness()
    ambiguous.client.computers = [
      CliHarness.computer({ profileId: 'profile-a', remoteEndpointId: 'endpoint-a' }),
      CliHarness.computer({ profileId: 'profile-b', remoteEndpointId: 'endpoint-b' }),
    ]
    expect(await new AppClientCli(
      ['status', '--computer', 'computer-remote'],
      ambiguous.deps(),
    ).run()).toBe(4)
    expect(ambiguous.client.remoteRequests).toEqual([])
    expect(ambiguous.parsedOutput()).toMatchObject({
      ok: false,
      error: { code: 'conflict', data: { candidates: expect.any(Array) } },
    })

    const localOnly = new CliHarness()
    expect(await new AppClientCli(
      ['sessions', 'create', '--computer', 'computer-remote', '--open-tab'],
      localOnly.deps(),
    ).run()).toBe(2)
    expect(localOnly.configLoads).toBe(0)

    const tabs = new CliHarness()
    expect(await new AppClientCli(
      ['tabs', 'list', '--computer', 'computer-remote'],
      tabs.deps(),
    ).run()).toBe(2)
    expect(tabs.configLoads).toBe(0)
  })

  it('exports pairing and imports a raw or exported bundle through the local API', async () => {
    const exported = new CliHarness()
    expect(await new AppClientCli(['remote', 'pairing', 'export'], exported.deps()).run()).toBe(0)
    expect(exported.client.localRequests).toMatchObject([{ operation: 'remote.pairing.export' }])

    const imported = new CliHarness()
    const bundle = CliHarness.pairingBundle()
    imported.jsonInput = {
      protocol: RemoteControlConst.protocol,
      requestId: 'exported',
      operation: 'remote.pairing.export',
      operationId: null,
      ok: true,
      value: bundle,
    }
    expect(await new AppClientCli([
      'remote', 'pairing', 'import',
      '--file', 'pairing.json',
      '--operation-id', 'pairing-import',
    ], imported.deps()).run()).toBe(0)
    expect(imported.client.localRequests[0]).toMatchObject({
      operation: 'remote.pairing.import',
      operationId: 'pairing-import',
      body: { bundle },
    })
    expect(imported.client.localRequests[0]?.body).not.toHaveProperty('enabled')
    expect(imported.client.localRequests[0]?.body).not.toHaveProperty('role')
  })

  /**
   * An import grants ONE direction and carries no right to name, so the two words that used to name
   * one are not narrower arguments now - they are arguments this CLI has never heard of, refused by
   * the parser before a config directory is even looked for.
   */
  it('refuses the retired --role and --disabled as unknown, before discovery', async () => {
    for (const extra of [['--role', 'allow'], ['--disabled']]) {
      const harness = new CliHarness()
      harness.jsonInput = CliHarness.pairingBundle()

      expect(await new AppClientCli(
        ['remote', 'pairing', 'import', '--file', 'pairing.json', ...extra],
        harness.deps(),
      ).run()).toBe(2)

      expect(harness.configLoads).toBe(0)
      expect(harness.client.localRequests).toEqual([])
      expect(harness.parsedOutput()).toMatchObject({
        ok: false,
        error: { code: 'invalid-request' },
      })
    }
  })

  /*
   * A scheduler passes the same colour on every worker it launches, so a typo in it would be a typo
   * on the whole wave. Refusing it here costs no round trip and names the twelve; the target refuses
   * the same set, so a caller cannot get a colour past one of them and not the other.
   */
  it('refuses a colour that is not one of the twelve before it reaches the server', async () => {
    const harness = new CliHarness()

    expect(await new AppClientCli(
      ['sessions', 'create', '--directory', 'Q:\One', '--color', 'chartreuse'],
      harness.deps(),
    ).run()).toBe(2)

    expect(harness.client.requests).toEqual([])
    expect(harness.parsedOutput()).toMatchObject({
      ok: false,
      error: { code: 'invalid-request', detail: expect.stringContaining('magenta') },
    })
  })

  /*
   * The section a skill files its work under. Only the SHAPE is refused here, and that is the whole
   * difference from the colour above: the palette is fixed, while the sections are made on the
   * computer that will answer, so a parser listing them would be listing somebody else's. A
   * well-formed id nothing here knows travels, and the target refuses it naming what it does have.
   *
   * The name is NOT part of the spec - the session manager stores no group - so this pins that too.
   */
  it('refuses a group id no computer could have and lets an unknown one travel', async () => {
    const harness = new CliHarness()

    expect(await new AppClientCli(
      ['sessions', 'create', '--directory', 'Q:\One', '--group', 'Robots Here'],
      harness.deps(),
    ).run()).toBe(2)

    expect(harness.client.requests).toEqual([])
    expect(harness.parsedOutput()).toMatchObject({
      ok: false,
      error: { code: 'invalid-request', detail: expect.stringContaining('lowercase letters') },
    })

    const unknown = new CliHarness()
    expect(await new AppClientCli(
      ['sessions', 'create', '--directory', 'Q:\One', '--group', 'robots'],
      unknown.deps(),
    ).run()).toBe(0)
    expect(unknown.client.requests[0]).toMatchObject({ body: { group: 'robots' } })

    const accepted = new CliHarness()
    expect(await new AppClientCli(
      ['sessions', 'create', '--directory', 'Q:\One', '--group', 'waiting'],
      accepted.deps(),
    ).run()).toBe(0)
    expect(accepted.client.requests[0]).toMatchObject({
      operation: 'sessions.create',
      body: { group: 'waiting', spec: { kind: 'shell' } },
    })
    expect(accepted.client.requests[0]?.body).not.toHaveProperty('spec.group')
  })

  /*
   * What a create could already say, said again later. A worker that finishes its automatic work and
   * starts waiting for a person has become a different kind of session, and a row still painted the
   * colour it was born with says the wrong thing about it. Both commands carry a selector, so the
   * canonical `sessions.list` runs first exactly as it does for reopen and finalize.
   */
  it('repaints and refiles a session that already exists, locally and over a computer', async () => {
    const painted = new CliHarness()
    expect(await new AppClientCli(
      ['sessions', 'color', '--session-id', 'session-001', '--color', 'cyan', '--operation-id', 'caller-1'],
      painted.deps(),
    ).run()).toBe(0)
    expect(painted.client.requests.at(-1)).toMatchObject({
      operation: 'sessions.color',
      operationId: 'caller-1',
      body: { session: { kind: 'sessionId', sessionId: 'session-001' }, color: 'cyan' },
    })

    // By number, which is what a person reads off the tree, resolved to the one canonical id.
    const filed = new CliHarness()
    expect(await new AppClientCli(
      ['sessions', 'group', '--number', '007', '--group', 'waiting'],
      filed.deps(),
    ).run()).toBe(0)
    expect(filed.client.requests.at(-1)).toMatchObject({
      operation: 'sessions.group',
      body: { session: { kind: 'sessionId', sessionId: 'session-007' }, group: 'waiting' },
    })

    const routed = new CliHarness()
    routed.client.computers = [CliHarness.computer()]
    expect(await new AppClientCli(
      ['sessions', 'group', '--session-id', 'session-001', '--group', 'automation', '--computer', 'Remote computer'],
      routed.deps(),
    ).run()).toBe(0)
    expect(routed.client.requests).toEqual([])
    expect(routed.client.remoteRequests.at(-1)).toMatchObject({
      remoteEndpointId: 'endpoint-remote',
      request: { operation: 'sessions.group', body: { group: 'automation' } },
    })

    // A Jamat that predates them answers before HTTP, naming the operation it does not expose.
    const old = new CliHarness()
    old.descriptor.optionalOperations = []
    expect(await new AppClientCli(
      ['sessions', 'color', '--session-id', 'session-001', '--color', 'cyan'],
      old.deps(),
    ).run()).toBe(6)
    expect(old.client.requests).toEqual([])
    expect(old.parsedOutput()).toMatchObject({
      ok: false,
      operation: 'sessions.color',
      error: { code: 'unavailable' },
    })
  })

  it('removes a session by number, carries the operation id and refuses before HTTP on an old Jamat', async () => {
    const harness = new CliHarness()
    expect(await new AppClientCli(
      ['sessions', 'remove', '--number', '001', '--operation-id', 'remove-1'],
      harness.deps(),
    ).run()).toBe(0)
    expect(harness.client.requests.at(-1)).toMatchObject({
      operation: 'sessions.remove',
      operationId: 'remove-1',
      body: { session: { kind: 'sessionId' } },
    })


    const old = new CliHarness()
    old.descriptor.optionalOperations = []
    expect(await new AppClientCli(['sessions', 'remove', '--number', '001'], old.deps()).run()).toBe(6)
    expect(old.client.requests).toEqual([])
    expect(old.parsedOutput()).toMatchObject({
      ok: false,
      operation: 'sessions.remove',
      error: { code: 'unavailable' },
    })
  })

  it('supports sessions close (rejecting --erase), sessions purge (sending erase: true), and backward-compatible sessions remove --erase', async () => {
    const closeHarness = new CliHarness()
    expect(await new AppClientCli(['sessions', 'close', '--session-id', 'session-1'], closeHarness.deps()).run()).toBe(0)
    expect(closeHarness.client.requests.at(-1)).toMatchObject({
      operation: 'sessions.remove',
      body: { session: { kind: 'sessionId', sessionId: 'session-1' } },
    })
    expect((closeHarness.client.requests.at(-1)?.body as Record<string, unknown>)['erase']).toBeUndefined()

    const badClose = new CliHarness()
    expect(await new AppClientCli(['sessions', 'close', '--session-id', 'session-1', '--erase'], badClose.deps()).run()).toBe(2)
    expect(badClose.client.requests).toEqual([])

    const purgeHarness = new CliHarness()
    expect(await new AppClientCli(['sessions', 'purge', '--session-id', 'session-1'], purgeHarness.deps()).run()).toBe(0)
    expect(purgeHarness.client.requests.at(-1)).toMatchObject({
      operation: 'sessions.remove',
      body: { session: { kind: 'sessionId', sessionId: 'session-1' }, erase: true },
    })

    const legacyErase = new CliHarness()
    expect(await new AppClientCli(['sessions', 'remove', '--session-id', 'session-1', '--erase'], legacyErase.deps()).run()).toBe(0)
    expect(legacyErase.client.requests.at(-1)).toMatchObject({
      operation: 'sessions.remove',
      body: { session: { kind: 'sessionId', sessionId: 'session-1' }, erase: true },
    })

    const helpHarness = new CliHarness()
    expect(await new AppClientCli(['sessions', '--help'], helpHarness.deps()).run()).toBe(0)
    const helpCommands = (helpHarness.parsedOutput() as { value: { commands: { command: string }[] } }).value.commands.map((c) => c.command)
    expect(helpCommands).toContain('sessions close')
    expect(helpCommands).toContain('sessions purge')
    expect(helpCommands).toContain('sessions remove')
  })

  it('ends a worktree by number, passes a setup acknowledgement and refuses before HTTP on an old Jamat', async () => {
    const harness = new CliHarness()
    expect(await new AppClientCli(
      ['sessions', 'retry-setup', '--number', '001', '--acknowledge-setup', 'hash-1', '--operation-id', 'retry-1'],
      harness.deps(),
    ).run()).toBe(0)
    expect(harness.client.requests.at(-1)).toMatchObject({
      operation: 'sessions.retrySetup',
      operationId: 'retry-1',
      body: { session: { kind: 'sessionId' }, acknowledgeSetup: 'hash-1' },
    })
    expect(await new AppClientCli(['sessions', 'discard-worktree', '--number', '001'], harness.deps()).run()).toBe(0)
    expect(harness.client.requests.at(-1)).toMatchObject({
      operation: 'sessions.discardWorktree',
      body: { session: { kind: 'sessionId' } },
    })

    for (const command of ['discard-worktree', 'retry-setup', 'cleanup-worktree']) {
      const old = new CliHarness()
      old.descriptor.optionalOperations = []
      expect(await new AppClientCli(['sessions', command, '--number', '001'], old.deps()).run()).toBe(6)
      expect(old.client.requests).toEqual([])
    }
    expect(await new AppClientCli(
      ['sessions', 'discard-worktree', '--number', '001', '--acknowledge-setup', 'hash-1'],
      new CliHarness().deps(),
    ).run()).toBe(2)
  })

  it('sends the commit actions of --actions-file with the proposal and refuses a file that is not a JSON array', async () => {
    const h = new CliHarness()
    h.env.JAMAT_V3_SESSION_ID = 'session-001'
    const actions = [{ id: 'close-1', kind: 'ticket.close', title: 'Close applications/Jamat#42 in the tracker',
      payload: { tickets: [{ tracker: 'tracker-1', project: 'applications/Jamat', ticket: '42' }], comment: 'Fixed.' } }]
    expect(await new AppClientCli(['commit', 'propose', '--self', '--message', '[Jamat] Fix', '--actions-file', 'actions.json'],
      { ...h.deps(), readJson: () => actions }).run()).toBe(0)
    expect(h.client.requests.at(-1)).toMatchObject({ operation: 'sessions.proposeCommit', body: { message: '[Jamat] Fix', actions } })
    expect(await new AppClientCli(['commit', 'propose', '--self', '--message', '[Jamat] Fix'], h.deps()).run()).toBe(0)
    expect(h.client.requests.at(-1)?.body).not.toHaveProperty('actions')
    const refused = new CliHarness()
    refused.env.JAMAT_V3_SESSION_ID = 'session-001'
    expect(await new AppClientCli(['commit', 'propose', '--self', '--message', 'x', '--actions-file', 'a.json'],
      { ...refused.deps(), readJson: () => ({ id: 'close-1' }) }).run()).toBe(2)
    expect(refused.discoveries).toBe(0)
  })

  // The worker proposes and never commits: the request stores the message and opens nothing.
  it('proposes a commit message from a file or the command line for the session it runs in', async () => {
    const h = new CliHarness()
    h.env.JAMAT_V3_SESSION_ID = 'session-001'
    expect(await new AppClientCli(['commit', 'propose', '--self', '--message-file', 'commit-message.txt', '--operation-id', 'propose-1'],
      h.deps()).run()).toBe(0)
    expect(h.client.requests.at(-1)).toMatchObject({
      operation: 'sessions.proposeCommit',
      operationId: 'propose-1',
      body: { session: { kind: 'sessionId', sessionId: 'session-001' }, message: h.messageInput },
    })
    expect(h.client.requests.map((request) => request.operation)).not.toContain('tabs.openCommit')
    expect(h.parsedOutput()).toMatchObject({ ok: true, value: { scopeRoot: 'Q:/Apps/One/.worktrees/i42-orders' } })
    expect(h.asideCalls).toEqual([])
    expect(await new AppClientCli(['commit', 'propose', '--self', '--message', 'Fix orders'], h.deps()).run()).toBe(0)
    expect(h.client.requests.at(-1)).toMatchObject({ body: { message: 'Fix orders' } })
    expect(await new AppClientCli(['commit', 'propose', '--self', '--directory', 'shared/library', '--message', '[library] Fix'], h.deps()).run()).toBe(0)
    expect(h.client.requests.at(-1)).toMatchObject({ body: { message: '[library] Fix', directory: 'shared/library' } })

    const oversized = new CliHarness()
    oversized.env.JAMAT_V3_SESSION_ID = 'session-001'
    oversized.messageInput = 'x'.repeat(16_385)
    expect(await new AppClientCli(['commit', 'propose', '--self', '--message-file', 'big.txt'], oversized.deps()).run()).toBe(2)
    expect(oversized.discoveries).toBe(0)

    for (const args of [['commit', 'propose', '--message', 'x'], ['commit', 'propose', '--self'], ['commit', 'propose', '--self', '--message', ' '],
      ['commit', 'propose', '--self', '--message', 'x', '--message-file', 'y'], ['commit', 'propose', '--session-id', 'session-001', '--message', 'x']]) {
      const refused = new CliHarness()
      refused.env.JAMAT_V3_SESSION_ID = 'session-001'
      expect(await new AppClientCli(args, refused.deps()).run()).toBe(2)
      expect(refused.discoveries).toBe(0)
    }
    const outside = new CliHarness()
    expect(await new AppClientCli(['commit', 'propose', '--self', '--message', 'x'], outside.deps()).run()).toBe(2)
    expect(outside.discoveries).toBe(0)

    const old = new CliHarness()
    old.env.JAMAT_V3_SESSION_ID = 'session-001'
    old.descriptor.optionalOperations = RemoteControlConst.optionalOperations.filter((operation) => operation !== 'sessions.proposeCommit')
    expect(await new AppClientCli(['commit', 'propose', '--self', '--message', 'x'], old.deps()).run()).toBe(6)
    expect(old.client.requests).toEqual([])
    const edited = new CliHarness()
    edited.env.JAMAT_V3_SESSION_ID = 'session-001'
    edited.client.responseError = { code: 'conflict', detail: 'A person already wrote it', data: { sourceCode: 'message-edited' } }
    expect(await new AppClientCli(['commit', 'propose', '--self', '--message', 'x'], edited.deps()).run()).toBe(4)
  })

  it('presses Finish on a worktree by selector or --self, with the agreement and a confirmed working session', async () => {
    const h = new CliHarness()
    expect(await new AppClientCli(['sessions', 'finish-worktree', '--number', '001', '--choice', 'commit', '--acknowledge-setup', 'hash-1',
      '--confirm-working', '--operation-id', 'press-1'], h.deps()).run()).toBe(0)
    expect(h.client.requests.at(-1)).toMatchObject({
      operation: 'sessions.finishWorktree',
      operationId: 'press-1',
      body: { session: { kind: 'sessionId', sessionId: 'session-001' }, choice: 'commit', acknowledgeSetup: 'hash-1', confirmWorking: true },
    })
    expect(h.parsedOutput()).toMatchObject({ ok: true, value: { sessionId: 'session-001', actionId: 'action-1' } })

    h.env.JAMAT_V3_SESSION_ID = 'session-007'
    expect(await new AppClientCli(['sessions', 'finish-worktree', '--self', '--choice', 'keep'], h.deps()).run()).toBe(0)
    expect(h.client.requests.at(-1)).toMatchObject({ body: { session: { kind: 'sessionId', sessionId: 'session-007' }, choice: 'keep' } })
    expect(await new AppClientCli(['sessions', 'finish-worktree', '--self', '--choice', 'discard', '--reason', 'Landed in r9 from session 041'], h.deps()).run()).toBe(0)
    expect(h.client.requests.at(-1)).toMatchObject({ body: { choice: 'discard', reason: 'Landed in r9 from session 041' } })

    for (const args of [['sessions', 'finish-worktree', '--number', '001'], ['sessions', 'finish-worktree', '--number', '001', '--choice', 'merge'],
      ['sessions', 'finish-worktree', '--number', '001', '--choice', 'commit', '--computer', 'Remote computer', '--confirm-working'],
      ['sessions', 'finish-worktree', '--number', '001', '--choice', 'commit', '--reason', 'Not a Discard'],
      ['sessions', 'finish-worktree', '--number', '001', '--choice', 'discard', '--reason', '   ']]) {
      const refused = new CliHarness()
      expect(await new AppClientCli(args, refused.deps()).run()).toBe(2)
      expect(refused.client.requests).toEqual([])
    }
    const old = new CliHarness()
    old.descriptor.optionalOperations = []
    expect(await new AppClientCli(['sessions', 'finish-worktree', '--number', '001', '--choice', 'commit'], old.deps()).run()).toBe(6)
    const working = new CliHarness()
    working.client.responseError = { code: 'conflict', detail: 'Session session-001 is still working', data: { sourceCode: 'session-working' } }
    expect(await new AppClientCli(['sessions', 'finish-worktree', '--number', '001', '--choice', 'commit'], working.deps()).run()).toBe(4)
  })

  it('refreshes preparation without granting human approval and rejects incompatible choices', async () => {
    const h = new CliHarness()
    expect(await new AppClientCli(['sessions', 'finish-worktree', '--number', '001', '--choice', 'commit', '--refresh-preparation'], h.deps()).run()).toBe(0)
    expect(h.client.requests.at(-1)).toMatchObject({ operation: 'sessions.finishWorktree', body: { refreshPreparation: true, choice: 'commit' } })
    expect(h.client.requests.at(-1)?.body).not.toHaveProperty('selection')
    for (const extra of [['--choice', 'keep'], ['--choice', 'commit', '--agent']]) {
      const invalid = new CliHarness()
      expect(await new AppClientCli(['sessions', 'finish-worktree', '--number', '001', '--refresh-preparation', ...extra], invalid.deps()).run()).toBe(2)
      expect(invalid.client.requests).toEqual([])
    }
  })

  it('returns the current no-window review wait in one JSON response', async () => {
    const h = new CliHarness()
    h.client.worktreeView = { version: 7, phase: 'waiting', step: 'reviewing', outOfDate: 0, conflicts: 0,
      wait: { kind: 'waiting-for-review', at: 1234, reason: 'Open Session actions' }, summary: 'waiting-for-review since 1234' }
    expect(await new AppClientCli(['sessions', 'finish-worktree', '--number', '001', '--choice', 'commit'], h.deps()).run()).toBe(0)
    expect(h.parsedOutput()).toMatchObject({ ok: true, value: { lifecycle: 'waiting-for-review since 1234', worktreeView: h.client.worktreeView } })
  })

  it('sends --agent with Commit to start the merger, refuses it with another choice, and only to a Jamat that offers sessions.conflicts', async () => {
    const h = new CliHarness()
    expect(await new AppClientCli(['sessions', 'finish-worktree', '--number', '001', '--choice', 'commit', '--agent'], h.deps()).run()).toBe(0)
    expect(h.client.requests.at(-1)).toMatchObject({
      operation: 'sessions.finishWorktree',
      body: { session: { kind: 'sessionId', sessionId: 'session-001' }, choice: 'commit', agent: true },
    })
    // The agent of a create still takes its value.
    expect(await new AppClientCli(['sessions', 'finish-worktree', '--agent', '--number', '001', '--choice', 'commit'], h.deps()).run()).toBe(0)
    expect(h.client.requests.at(-1)?.body).toMatchObject({ agent: true })

    const keep = new CliHarness()
    expect(await new AppClientCli(['sessions', 'finish-worktree', '--number', '001', '--choice', 'keep', '--agent'], keep.deps()).run()).toBe(2)
    expect(keep.client.requests).toEqual([])

    const old = new CliHarness()
    old.descriptor.optionalOperations = RemoteControlConst.optionalOperations.filter((operation) => operation !== 'sessions.conflicts')
    expect(await new AppClientCli(['sessions', 'finish-worktree', '--number', '001', '--choice', 'commit', '--agent'], old.deps()).run()).toBe(6)
    expect(old.client.requests.filter((request) => request.operation === 'sessions.finishWorktree')).toEqual([])
    expect(old.parsedOutput()).toMatchObject({ ok: false, error: { code: 'unavailable', detail: expect.stringContaining('--agent needs sessions.conflicts') } })
  })

  it('starts an UPDATE of a main copy by selector or --self, naming the live sessions it confirms', async () => {
    const h = new CliHarness()
    expect(await new AppClientCli(['sessions', 'update-main', '--number', '001', '--operation-id', 'update-op'], h.deps()).run()).toBe(0)
    expect(h.client.requests.at(-1)).toMatchObject({
      operation: 'sessions.updateMain',
      operationId: 'update-op',
      body: { session: { kind: 'sessionId', sessionId: 'session-001' } },
    })
    expect(h.client.requests.at(-1)?.body).not.toHaveProperty('confirmLive')
    expect(h.parsedOutput()).toMatchObject({ ok: true, value: { sessionId: 'session-001', actionId: 'update-1' } })

    // A coordinator updates its own main copy: the runs are its children.
    h.env.JAMAT_V3_SESSION_ID = 'session-007'
    expect(await new AppClientCli(['sessions', 'update-main', '--self', '--confirm-live', '1a2b, 3c4d,'], h.deps()).run()).toBe(0)
    expect(h.client.requests.at(-1)).toMatchObject({
      body: { session: { kind: 'sessionId', sessionId: 'session-007' }, confirmLive: ['1a2b', '3c4d'] },
    })

    const crowded = new CliHarness()
    crowded.client.responseError = { code: 'conflict', detail: '1 live session works in Q:/Work/App',
      data: { sourceCode: 'live-sessions', liveSessions: [{ sessionId: '1a2b', title: 'coordinator', number: null }] } }
    expect(await new AppClientCli(['sessions', 'update-main', '--number', '001'], crowded.deps()).run()).toBe(4)
    expect(crowded.parsedOutput()).toMatchObject({ ok: false, error: { data: { sourceCode: 'live-sessions' } } })

    const remote = new CliHarness()
    remote.client.computers = [CliHarness.computer()]
    expect(await new AppClientCli(['sessions', 'update-main', '--number', '001', '--computer', 'Remote computer'], remote.deps()).run()).toBe(0)
    expect(remote.client.requests).toEqual([])
    const old = new CliHarness()
    old.descriptor.optionalOperations = []
    expect(await new AppClientCli(['sessions', 'update-main', '--number', '001'], old.deps()).run()).toBe(6)
  })

  // The command of a review run: its exit code is how the review ended, which the SVN action reads back.
  it('rejects the retired review command and retains old run exit decoding', async () => {
    const cases: { status: Record<string, unknown>; code: number }[] = [
      { status: { state: 'committed', closed: true }, code: 0 },
      { status: { state: 'cancelled', closed: true, revision: null }, code: 10 },
      { status: { state: 'failed', closed: true, revision: null, detail: 'File is locked' }, code: 11 },
      { status: { state: 'failed', closed: true, revision: null, detail: 'svn: E155011: File is out of date' }, code: 12 },
      { status: { state: 'external-closed', closed: true, revision: null }, code: 13 },
    ]
    for (const item of cases) {
      const h = new CliHarness()
      h.env.JAMAT_V3_SESSION_ID = 'review-run'
      h.client.commitStatus = item.status
      expect(ReviewRunExit.codeOf(item.status.state as never, true, (item.status.detail as string | undefined) ?? null)).toBe(item.code)
      expect(await new AppClientCli(['sessions', 'worktree-review', '--self', '--wait'], h.deps()).run()).toBe(2)
      expect(h.client.requests).toEqual([])
    }

    const lost = new CliHarness()
    lost.env.JAMAT_V3_SESSION_ID = 'review-run'
    lost.client.reviewError = { code: 'unavailable', detail: 'The review of this run was lost with the client that opened it' }
    expect(await new AppClientCli(['sessions', 'worktree-review', '--self', '--wait'], lost.deps()).run()).toBe(2)
    expect(lost.client.requests).toEqual([])

    const gone = new CliHarness()
    gone.env.JAMAT_V3_SESSION_ID = 'review-run'
    gone.client.statusThrows = true
    expect(await new AppClientCli(['sessions', 'worktree-review', '--self', '--wait'], gone.deps()).run()).toBe(2)

    const noSelf = new CliHarness()
    expect(await new AppClientCli(['sessions', 'worktree-review', '--wait'], noSelf.deps()).run()).toBe(2)
    expect(noSelf.discoveries).toBe(0)
  })

  it('reads script runs and a log by selector or --self, and starts a run with an operation id', async () => {
    const h = new CliHarness()
    expect(await new AppClientCli(['sessions', 'scripts', '--number', '001'], h.deps()).run()).toBe(0)
    expect(h.client.requests.at(-1)).toMatchObject({
      operation: 'sessions.scripts',
      body: { session: { kind: 'sessionId', sessionId: 'session-001' } },
    })
    expect(h.client.requests.at(-1)).not.toHaveProperty('operationId')
    expect(await new AppClientCli(['sessions', 'scripts', '--session-id', 'session-001', '--run-id', 'run-1'], h.deps()).run()).toBe(0)
    expect(h.client.requests.at(-1)).toMatchObject({ operation: 'sessions.scripts', body: { runId: 'run-1' } })
    expect(h.parsedOutput(1)).toMatchObject({ ok: true, value: { logContentUntrusted: true, log: { text: 'untrusted output' } } })

    h.env.JAMAT_V3_SESSION_ID = 'session-007'
    expect(await new AppClientCli([
      'sessions', 'scripts', 'run', '--self', '--command', 'pnpm test', '--cwd', 'packages/app', '--title', 'tests',
    ], h.deps()).run()).toBe(0)
    expect(h.client.requests.at(-1)).toEqual({
      protocol: RemoteControlConst.protocol,
      requestId: expect.any(String),
      operation: 'sessions.runScript',
      operationId: expect.stringMatching(/^operation-/),
      body: { session: { kind: 'sessionId', sessionId: 'session-007' }, command: 'pnpm test', cwd: 'packages/app', title: 'tests' },
    })
    expect(h.parsedOutput(2)).toMatchObject({ ok: true, value: { sessionId: 'session-007', runId: 'run-1' } })
    expect(await new AppClientCli(['sessions', 'scripts', '--self'], h.deps()).run()).toBe(0)
    expect(h.client.requests.at(-1)).toMatchObject({ body: { session: { kind: 'sessionId', sessionId: 'session-007' } } })

    const unknown = new CliHarness()
    unknown.client.responseError = { code: 'not-found', detail: 'Session session-001 has no script run nope' }
    expect(await new AppClientCli(['sessions', 'scripts', '--session-id', 'session-001', '--run-id', 'nope'], unknown.deps()).run()).toBe(3)
    expect(unknown.parsedOutput()).toMatchObject({ ok: false, error: { code: 'not-found' } })
  })

  it('refuses --self without a session variable, beside a selector, and --timeout-ms without --wait, before discovery', async () => {
    for (const args of [
      ['sessions', 'scripts', 'run', '--self', '--command', 'pnpm test'],
      ['sessions', 'scripts', '--self'],
      ['sessions', 'scripts', 'run', '--self', '--number', '001', '--command', 'pnpm test'],
      ['sessions', 'scripts', 'run', '--number', '001', '--command', 'pnpm test', '--timeout-ms', '1000'],
      ['sessions', 'scripts', 'run', '--number', '001'],
      ['sessions', 'scripts', 'run', '--number', '001', '--command', 'pnpm dev', '--kind', 'service', '--wait'],
      ['sessions', 'scripts', 'run', '--number', '001', '--command', 'pnpm dev', '--kind', 'service', '--timeout-ms', '5000'],
      ['sessions', 'scripts', 'run', '--number', '001', '--command', 'pnpm dev', '--kind', 'other'],
      ['sessions', 'scripts', 'stop', '--number', '001'],
    ]) {
      const refused = new CliHarness()
      expect(await new AppClientCli(args, refused.deps()).run()).toBe(2)
      expect(refused.parsedOutput()).toMatchObject({ ok: false, error: { code: 'invalid-request' } })
      expect(refused.discoveries).toBe(0)
    }
  })

  it('waits for a run: exit 0 with its log when it succeeded, operation-failed when it did not, timeout while it runs', async () => {
    const run = ['sessions', 'scripts', 'run', '--session-id', 'session-007', '--command', 'pnpm test', '--operation-id', 'run-op', '--wait']
    const succeeded = new CliHarness()
    expect(await new AppClientCli(run, succeeded.deps()).run()).toBe(0)
    expect(succeeded.client.requests.map((request) => request.operation)).toEqual(['sessions.runScript', 'sessions.scripts'])
    expect(succeeded.client.requests.at(-1)).toMatchObject({
      body: { session: { kind: 'sessionId', sessionId: 'session-007' }, runId: 'run-1' },
    })
    expect(succeeded.output).toHaveLength(1)
    expect(succeeded.parsedOutput()).toEqual({
      protocol: RemoteControlConst.protocol,
      requestId: 'request-1',
      operation: 'sessions.runScript',
      operationId: 'run-op',
      ok: true,
      value: {
        sessionId: 'session-007',
        runId: 'run-1',
        state: 'succeeded',
        exitCode: 0,
        logContentUntrusted: true,
        log: { text: 'untrusted output', truncated: false },
      },
    })

    const failed = new CliHarness()
    failed.client.scriptRun = { state: 'failed', log: 'saved' }
    expect(await new AppClientCli(run, failed.deps()).run()).toBe(7)
    expect(failed.parsedOutput()).toMatchObject({
      operation: 'sessions.runScript',
      operationId: 'run-op',
      ok: false,
      error: {
        code: 'operation-failed',
        data: { run: { runId: 'run-1', state: 'failed', exitCode: 1 }, log: { text: 'untrusted output' } },
      },
    })

    const running = new CliHarness()
    running.client.scriptRun = { state: 'running', log: 'none' }
    expect(await new AppClientCli([...run, '--timeout-ms', '1'], running.deps()).run()).toBe(5)
    expect(running.parsedOutput()).toMatchObject({ operation: 'sessions.runScript', ok: false, error: { code: 'timeout' } })
  })

  it('passes the agreed hash on a finalize, and refuses the scripts commands before HTTP on a Jamat without sessions.scripts', async () => {
    const harness = new CliHarness()
    expect(await new AppClientCli(
      ['sessions', 'finalize', '--session-id', 'session-1', '--acknowledge-setup', 'hash-1'],
      harness.deps(),
    ).run()).toBe(0)
    expect(harness.client.requests.at(-1)).toMatchObject({
      operation: 'sessions.finalize',
      body: { session: { kind: 'sessionId', sessionId: 'session-1' }, acknowledgeSetup: 'hash-1' },
    })

    for (const args of [
      ['sessions', 'scripts', '--session-id', 'session-1'],
      ['sessions', 'scripts', 'run', '--session-id', 'session-1', '--command', 'pnpm test', '--wait'],
      ['sessions', 'finalize', '--session-id', 'session-1', '--acknowledge-setup', 'hash-1'],
      ['sessions', 'finalize', '--session-id', 'session-1', '--acknowledge-setup', 'hash-1', '--expect', 'stop'],
    ]) {
      const old = new CliHarness()
      old.descriptor.optionalOperations = RemoteControlConst.optionalOperations
        .filter((operation) => operation !== 'sessions.scripts' && operation !== 'sessions.runScript')
      expect(await new AppClientCli(args, old.deps()).run()).toBe(6)
      expect(old.client.requests).toEqual([])
      expect(old.parsedOutput()).toMatchObject({ ok: false, error: { code: 'unavailable' } })
      expect(String((old.parsedOutput().error as { detail: string }).detail)).toContain('sessions.scripts')
    }
  })

  it('starts services with --kind service, settles or reuses them, stops with sessions scripts stop, and gates both on sessions.stopScript', async () => {
    const started = new CliHarness()
    started.client.scriptRun = { state: 'running', log: 'none' }
    started.env.JAMAT_V3_SESSION_ID = 'session-007'
    expect(await new AppClientCli(
      ['sessions', 'scripts', 'run', '--self', '--kind', 'service', '--command', 'pnpm dev', '--title', 'web', '--operation-id', 'sv-op'],
      started.deps(),
    ).run()).toBe(0)
    expect(started.client.requests[0]).toMatchObject({
      operation: 'sessions.runScript',
      operationId: 'sv-op',
      body: { session: { kind: 'sessionId', sessionId: 'session-007' }, command: 'pnpm dev', title: 'web', kind: 'service' },
    })
    expect(started.parsedOutput()).toMatchObject({
      ok: true,
      operation: 'sessions.runScript',
      operationId: 'sv-op',
      value: { sessionId: 'session-007', runId: 'run-1', kind: 'service', reused: false, state: 'running', startedAt: 1 },
    })
    expect(started.client.requests.length).toBeGreaterThan(2)

    const reused = new CliHarness()
    reused.client.serviceReused = true
    reused.client.scriptRun = { state: 'running', log: 'none' }
    expect(await new AppClientCli(
      ['sessions', 'scripts', 'run', '--session-id', 'session-007', '--kind', 'service', '--command', 'pnpm dev'],
      reused.deps(),
    ).run()).toBe(0)
    expect(reused.client.requests.map((request) => request.operation)).toEqual(['sessions.runScript', 'sessions.scripts'])
    expect(reused.parsedOutput()).toMatchObject({
      ok: true,
      value: { sessionId: 'session-007', runId: 'run-1', kind: 'service', reused: true, state: 'running', startedAt: 1 },
    })

    const crashed = new CliHarness()
    crashed.client.scriptRun = { state: 'failed', log: 'saved' }
    expect(await new AppClientCli(
      ['sessions', 'scripts', 'run', '--session-id', 'session-007', '--kind', 'service', '--command', 'exit 3'],
      crashed.deps(),
    ).run()).toBe(7)
    expect(crashed.parsedOutput()).toMatchObject({
      ok: false,
      error: { code: 'operation-failed', data: { run: { state: 'failed' }, log: { text: 'untrusted output' } } },
    })

    const stopped = new CliHarness()
    stopped.env.JAMAT_V3_SESSION_ID = 'session-007'
    expect(await new AppClientCli(
      ['sessions', 'scripts', 'stop', '--self', '--run-id', 'run-1', '--operation-id', 'stop-op'],
      stopped.deps(),
    ).run()).toBe(0)
    expect(stopped.client.requests).toEqual([expect.objectContaining({
      operation: 'sessions.stopScript',
      operationId: 'stop-op',
      body: { session: { kind: 'sessionId', sessionId: 'session-007' }, runId: 'run-1' },
    })])

    for (const args of [
      ['sessions', 'scripts', 'run', '--session-id', 'session-007', '--kind', 'service', '--command', 'pnpm dev'],
      ['sessions', 'scripts', 'stop', '--session-id', 'session-007', '--run-id', 'run-1'],
    ]) {
      const old = new CliHarness()
      old.descriptor.optionalOperations = RemoteControlConst.optionalOperations
        .filter((operation) => operation !== 'sessions.stopScript')
      expect(await new AppClientCli(args, old.deps()).run()).toBe(6)
      expect(old.client.requests).toEqual([])
      expect(old.parsedOutput()).toMatchObject({ ok: false, error: { code: 'unavailable' } })
      expect(String((old.parsedOutput().error as { detail: string }).detail)).toContain('sessions.stopScript')
    }
  })

  /*
   * An older AppClientUI validates a create and a finalize with exact keys and refuses the whole
   * request over one it does not know, so the option is refused by name here and nothing is sent.
   */
  it('prints the library lifecycle summary inside one JSON worktree response and accepts older responses', async () => {
    for (const view of [undefined, { version: 12, phase: 'finishing', step: 'committing', outOfDate: 0, conflicts: 0, summary: 'finishing/committing v12' }]) {
      const h = new CliHarness()
      h.client.worktreeView = view
      expect(await new AppClientCli(['sessions', 'worktree', '--number', '001'], h.deps()).run()).toBe(0)
      expect(h.parsedOutput().value).toEqual({ sessionId: 'session-001', ...view === undefined ? {} : { worktreeView: view, lifecycle: 'finishing/committing v12' } })
    }
  })

  it('prints "joined the running Finish <actionId>" when finish-worktree joins an active Finish (WS-CON-03)', async () => {
    const h = new CliHarness()
    h.client.finishJoined = true
    expect(await new AppClientCli(['sessions', 'finish-worktree', '--number', '001', '--choice', 'commit'], h.deps()).run()).toBe(0)
    expect(h.parsedOutput().value).toMatchObject({
      sessionId: 'session-001',
      actionId: 'action-1',
      joined: true,
      message: 'joined the running Finish action-1',
    })
  })

  it('writes the CLI line of each worktree button, with --self for the caller\'s own session', async () => {
    const h = new CliHarness()
    h.env.JAMAT_V3_SESSION_ID = 'session-001'
    h.client.worktreeView = { version: 8, phase: 'finishing', step: 'checking', outOfDate: 0, conflicts: 0, summary: 'finishing/checking v8',
      actions: [
        { id: 'finish-again', label: 'Finish', primary: true, command: { operation: 'sessions.finishWorktree', body: { choice: 'commit' } } },
        { id: 'solve-with-agent', label: 'Fix with helper', primary: false, command: { operation: 'sessions.solveWithAgent', body: {} } },
      ] }
    expect(await new AppClientCli(['sessions', 'worktree', '--self'], h.deps()).run()).toBe(0)
    expect(h.parsedOutput().value).toMatchObject({ lifecycle: 'finishing/checking v8',
      worktreeView: { actions: [
        { id: 'finish-again', label: 'Finish', cli: 'sessions finish-worktree --self --choice commit' },
        { id: 'solve-with-agent', label: 'Fix with helper', cli: 'sessions solve-with-agent --session-id session-001' },
      ] } })
  })

  it('sends a worktree owner, removeWhenEnded and expect stop only to a Jamat that offers sessions.worktree', async () => {
    const harness = new CliHarness()
    expect(await new AppClientCli([
      'sessions', 'create', '--category-id', 'apps', '--project-path', 'Q:/Apps/Group',
      '--worktree', 'fix-login', '--worktree-owner', '../Group/Member',
    ], harness.deps()).run()).toBe(0)
    expect(harness.client.requests.at(-1)).toMatchObject({
      operation: 'sessions.create',
      body: { spec: { worktree: { slug: 'fix-login', owner: resolve('Q:/Apps/One', '../Group/Member') } } },
    })
    expect(harness.client.requests.at(-1)?.body).not.toHaveProperty('spec.worktree.removeWhenEnded')
    expect(await new AppClientCli([
      'sessions', 'create', '--category-id', 'apps', '--project-path', 'Q:/Apps/Group',
      '--worktree', 'fix-login', '--worktree-remove-when-ended',
    ], harness.deps()).run()).toBe(0)
    expect(harness.client.requests.at(-1)).toMatchObject({
      operation: 'sessions.create',
      body: { spec: { worktree: { slug: 'fix-login', removeWhenEnded: true } } },
    })
    expect(await new AppClientCli(
      ['sessions', 'finalize', '--session-id', 'session-1', '--expect', 'stop'],
      harness.deps(),
    ).run()).toBe(0)
    expect(harness.client.requests.at(-1)).toMatchObject({
      operation: 'sessions.finalize',
      body: { session: { kind: 'sessionId', sessionId: 'session-1' }, expect: 'stop' },
    })

    for (const args of [
      ['sessions', 'finalize', '--session-id', 'session-1', '--expect', 'finish'],
      ['sessions', 'create', '--directory', 'Q:/Apps/One', '--worktree-owner', 'Q:/Apps/One'],
      ['sessions', 'create', '--directory', 'Q:/Apps/One', '--worktree-remove-when-ended'],
    ]) {
      const refused = new CliHarness()
      expect(await new AppClientCli(args, refused.deps()).run()).toBe(2)
      expect(refused.discoveries).toBe(0)
    }

    for (const args of [
      ['sessions', 'create', '--directory', 'Q:/Apps/One', '--worktree', 'x', '--worktree-owner', 'Q:/Apps/One'],
      ['sessions', 'create', '--directory', 'Q:/Apps/One', '--worktree', 'x', '--worktree-remove-when-ended'],
      ['sessions', 'finalize', '--number', '001', '--expect', 'stop'],
      ['sessions', 'worktree', '--number', '001'],
    ]) {
      const old = new CliHarness()
      old.descriptor.optionalOperations = RemoteControlConst.optionalOperations
        .filter((operation) => operation !== 'sessions.worktree')
      expect(await new AppClientCli(args, old.deps()).run()).toBe(6)
      expect(old.client.requests).toEqual([])
      expect(old.parsedOutput()).toMatchObject({ ok: false, error: { code: 'unavailable' } })
      expect(String((old.parsedOutput().error as { detail: string }).detail)).toContain('sessions.worktree')
    }

    // A plain finalize and a create without an owner still reach an older Jamat.
    const older = new CliHarness()
    older.descriptor.optionalOperations = []
    expect(await new AppClientCli(['sessions', 'finalize', '--session-id', 'session-1'], older.deps()).run()).toBe(0)
    expect(await new AppClientCli(['sessions', 'create', '--directory', 'Q:/Apps/One', '--worktree', 'x'], older.deps()).run()).toBe(0)
  })

  it('reads worktree results by tag, session and acknowledgement, and acknowledges one', async () => {
    const h = new CliHarness()
    expect(await new AppClientCli(['sessions', 'worktree-results', '--tag', '7f3a9c2e-run', '--session-id', 'gone-1', '--unacknowledged'],
      h.deps()).run()).toBe(0)
    expect(h.client.requests.at(-1)).toMatchObject({
      operation: 'sessions.worktreeResults',
      body: { tag: '7f3a9c2e-run', sessionId: 'gone-1', unacknowledged: true },
    })
    expect(h.client.requests.at(-1)).not.toHaveProperty('operationId')
    expect(h.parsedOutput()).toMatchObject({ ok: true, value: { results: [] } })
    expect(await new AppClientCli(['sessions', 'acknowledge-worktree-result', '--action-id', 'action-1', '--operation-id', 'ack-1'],
      h.deps()).run()).toBe(0)
    expect(h.client.requests.at(-1)).toMatchObject({
      operation: 'sessions.acknowledgeWorktreeResult', operationId: 'ack-1', body: { actionId: 'action-1' },
    })
    // Neither goes through the session list: a result outlives its session.
    expect(h.client.requests.map((request) => request.operation)).toEqual(['sessions.worktreeResults', 'sessions.acknowledgeWorktreeResult'])

    const refused = new CliHarness()
    expect(await new AppClientCli(['sessions', 'acknowledge-worktree-result'], refused.deps()).run()).toBe(2)
    expect(refused.client.requests).toEqual([])
    const old = new CliHarness()
    old.descriptor.optionalOperations = []
    expect(await new AppClientCli(['sessions', 'worktree-results', '--tag', 'run'], old.deps()).run()).toBe(6)
    expect(old.client.requests).toEqual([])
  })

  it('creates a local session with notify groups and preserves a separate worktree notify', async () => {
    for (const extra of [[], ['--agent', 'codex'], ['--agent', 'claude'], [
      '--worktree', 'child', '--worktree-notify-session', 'parent', '--worktree-notify-text', 'result ready',
    ]]) {
      const h = new CliHarness()
      expect(await new AppClientCli([
        'sessions', 'create', '--directory', 'Q:/Apps/One', ...extra,
        '--notify-session', 'parent', '--notify-text', 'child moved or ended', '--notify-on-group', 'waiting, blocked,unknown-group',
      ], h.deps()).run()).toBe(0)
      expect(h.client.requests.at(-1)).toMatchObject({ operation: 'sessions.create', body: { spec: {
        notify: { sessionId: 'parent', text: 'child moved or ended', onGroups: ['waiting', 'blocked', 'unknown-group'] },
      } } })
      if (extra.includes('--worktree'))
        expect(h.client.requests.at(-1)).toMatchObject({ body: { spec: { worktree: {
          slug: 'child', notify: { sessionId: 'parent', text: 'result ready' },
        } } } })
    }
    const h = new CliHarness()
    expect(await new AppClientCli(['sessions', 'create', '--notify-session', 'parent', '--notify-text', 'ended'], h.deps()).run()).toBe(0)
    expect(h.client.requests.at(-1)).toMatchObject({ body: { spec: { notify: { onGroups: [] } } } })
  })

  it('subscribes to bot state entry with --notify-on-state, gated on sessions.automation', async () => {
    const h = new CliHarness()
    expect(await new AppClientCli(['sessions', 'create', '--directory', 'Q:/Apps/One', '--notify-session', 'parent',
      '--notify-text', 'wake', '--notify-on-state', 'waiting, blocked,completed,waiting'], h.deps()).run()).toBe(0)
    expect(h.client.requests.at(-1)).toMatchObject({ body: { spec: {
      notify: { sessionId: 'parent', text: 'wake', onGroups: [], onStates: ['waiting', 'blocked', 'completed'] } } } })

    for (const args of [
      ['--notify-session', 'parent', '--notify-text', 'wake', '--notify-on-state', 'paused'],
      ['--notify-on-state', 'waiting'],
    ]) {
      const refused = new CliHarness()
      expect(await new AppClientCli(['sessions', 'create', ...args], refused.deps()).run()).toBe(2)
      expect(refused.discoveries).toBe(0)
      expect(refused.client.requests).toEqual([])
    }

    // A 3.23 controller has sessions.notifies, and its strict notify schema refuses onStates.
    const old = new CliHarness()
    old.descriptor.optionalOperations = RemoteControlConst.optionalOperations.filter((operation) => operation !== 'sessions.automation')
    expect(await new AppClientCli(['sessions', 'create', '--notify-session', 'parent', '--notify-text', 'wake',
      '--notify-on-state', 'waiting'], old.deps()).run()).toBe(6)
    expect(old.client.requests).toEqual([])
    expect(old.parsedOutput()).toMatchObject({ error: { code: 'unavailable', detail: expect.stringContaining('--notify-on-state needs sessions.automation') } })
  })

  it('refuses incomplete or remote notify options before discovery', async () => {
    for (const args of [
      ['--notify-session', 'parent'], ['--notify-text', 'wake'], ['--notify-on-group', 'waiting'],
      ['--notify-session', 'parent', '--notify-on-group', 'waiting'],
      ['--notify-session', 'parent', '--notify-text', 'wake', '--computer', 'remote'],
    ]) {
      const h = new CliHarness()
      expect(await new AppClientCli(['sessions', 'create', ...args], h.deps()).run()).toBe(2)
      expect(h.discoveries).toBe(0)
      expect(h.client.requests).toEqual([])
      expect(h.client.remoteRequests).toEqual([])
      if (args.includes('--computer')) expect(h.parsedOutput()).toMatchObject({ error: { detail: expect.stringContaining('local only') } })
    }
  })

  it('requires sessions.notifies before sending notify options or its read command', async () => {
    for (const args of [
      ['sessions', 'notifies'],
      ['sessions', 'create', '--notify-session', 'parent', '--notify-text', 'wake'],
      ['sessions', 'create', '--notify-session', 'parent', '--notify-text', 'wake', '--notify-on-group', 'waiting',
        '--worktree', 'child', '--worktree-owner', 'Q:/Apps/One', '--worktree-tag', 'run'],
    ]) {
      const h = new CliHarness()
      h.descriptor.optionalOperations = RemoteControlConst.optionalOperations.filter((operation) => operation !== 'sessions.notifies')
      expect(await new AppClientCli(args, h.deps()).run()).toBe(6)
      expect(h.client.requests).toEqual([])
      expect(h.parsedOutput()).toMatchObject({ error: { detail: expect.stringContaining('sessions.notifies') } })
    }
  })

  // UA1-J14R2-1: the resume handoff tells the worker to run this line, and the parser refused --self.
  it('reads the worktree of its own session with --self, as the resume handoff asks the worker to', async () => {
    const self = new CliHarness()
    self.env.JAMAT_V3_SESSION_ID = 'session-001'
    expect(await new AppClientCli(['sessions', 'worktree', '--self'], self.deps()).run()).toBe(0)
    expect(self.client.requests.at(-1)).toMatchObject({ operation: 'sessions.worktree', body: { session: { kind: 'sessionId', sessionId: 'session-001' } } })
  })

  it('reads the conflicts of a session by selector or for its own run with --self, locally, and exits 6 against a Jamat without them', async () => {
    const byNumber = new CliHarness()
    expect(await new AppClientCli(['sessions', 'conflicts', '--number', '001'], byNumber.deps()).run()).toBe(0)
    expect(byNumber.client.requests.at(-1)).toMatchObject({ operation: 'sessions.conflicts', body: { session: { kind: 'sessionId', sessionId: 'session-001' } } })
    expect(byNumber.client.requests.at(-1)).not.toHaveProperty('operationId')
    expect(byNumber.parsedOutput()).toMatchObject({ ok: true, value: { summary: '3 conflicts need you', more: 3 } })

    const self = new CliHarness()
    self.env.JAMAT_V3_SESSION_ID = 'session-001'
    expect(await new AppClientCli(['sessions', 'conflicts', '--self'], self.deps()).run()).toBe(0)
    expect(self.client.requests.at(-1)).toMatchObject({ operation: 'sessions.conflicts', body: { session: { kind: 'sessionId', sessionId: 'session-001' } } })

    const old = new CliHarness()
    old.descriptor.optionalOperations = RemoteControlConst.optionalOperations.filter((operation) => operation !== 'sessions.conflicts')
    expect(await new AppClientCli(['sessions', 'conflicts', '--number', '001'], old.deps()).run()).toBe(6)
    expect(old.client.requests).toEqual([])
    expect(old.parsedOutput()).toMatchObject({ ok: false, error: { code: 'unavailable', detail: expect.stringContaining('sessions.conflicts') } })

    const remote = new CliHarness()
    remote.client.computers = [CliHarness.computer({ optionalOperations: [] })]
    expect(await new AppClientCli(['sessions', 'conflicts', '--number', '001', '--computer', 'endpoint-remote'], remote.deps()).run()).toBe(6)
    expect(remote.client.remoteRequests).toEqual([])
  })

  it('syncs the worker itself and returns conflicts without a separate notification', async () => {
    const h = new CliHarness()
    h.env.JAMAT_V3_SESSION_ID = 'session-001'
    expect(await new AppClientCli(['sessions', 'sync', '--self'], h.deps()).run()).toBe(0)
    expect(h.client.requests.at(-1)).toMatchObject({ operation: 'sessions.sync', body: { session: { kind: 'sessionId', sessionId: 'session-001' } } })
    expect(h.parsedOutput()).toMatchObject({ ok: true, value: { revision: 42, conflicts: [{ path: 'a', kind: 'text' }] } })
    const old = new CliHarness()
    old.env.JAMAT_V3_SESSION_ID = 'session-001'
    old.descriptor.optionalOperations = RemoteControlConst.optionalOperations.filter((operation) => operation !== 'sessions.sync')
    expect(await new AppClientCli(['sessions', 'sync', '--self'], old.deps()).run()).toBe(6)
  })

  it('settles one conflicted path by selector or for its own run with --self, with no confirm flag, and maps a person-only refusal to exit 4', async () => {
    const byNumber = new CliHarness()
    expect(await new AppClientCli(['sessions', 'resolve-conflict', '--number', '001', '--path', '.aidocs/engines', '--option', 'keep-both'],
      byNumber.deps()).run()).toBe(0)
    expect(byNumber.client.requests.at(-1)).toMatchObject({
      operation: 'sessions.resolveConflict',
      body: { session: { kind: 'sessionId', sessionId: 'session-001' }, path: '.aidocs/engines', option: 'keep-both' },
    })
    expect(byNumber.client.requests.at(-1)?.body).not.toHaveProperty('confirm')
    expect(byNumber.parsedOutput()).toMatchObject({ ok: true, value: { state: 'settled', left: 2 } })

    const self = new CliHarness()
    self.env.JAMAT_V3_SESSION_ID = 'session-001'
    expect(await new AppClientCli(['sessions', 'resolve-conflict', '--self', '--path', 'src/a.ts', '--option', 'merged'], self.deps()).run()).toBe(0)
    expect(self.client.requests.at(-1)).toMatchObject({ body: { session: { kind: 'sessionId', sessionId: 'session-001' }, path: 'src/a.ts', option: 'merged' } })
    expect(self.client.requests.at(-1)?.body).not.toHaveProperty('kind')

    // A path with a text and a property conflict: --kind names the one to settle.
    const kind = new CliHarness()
    kind.env.JAMAT_V3_SESSION_ID = 'session-001'
    expect(await new AppClientCli(['sessions', 'resolve-conflict', '--self', '--path', 'src/both.txt', '--kind', 'property', '--option', 'take-incoming'], kind.deps()).run()).toBe(0)
    expect(kind.client.requests.at(-1)).toMatchObject({ body: { path: 'src/both.txt', kind: 'property', option: 'take-incoming' } })

    const refused = new CliHarness()
    refused.client.operationErrors.set('sessions.resolveConflict', { code: 'conflict', detail: 'only you can choose it', data: { sourceCode: 'person-only' } })
    expect(await new AppClientCli(['sessions', 'resolve-conflict', '--number', '001', '--path', 'src/a.ts', '--option', 'keep-mine'], refused.deps()).run()).toBe(4)
    expect(refused.parsedOutput()).toMatchObject({ ok: false, error: { code: 'conflict', data: { sourceCode: 'person-only' } } })
    expect(refused.client.requests.map((request) => request.operation)).toContain('sessions.resolveConflict')

    for (const args of [['--option', 'squash', '--path', 'a'], ['--option', 'merged'], ['--path', 'a', '--option', 'merged', '--confirm'],
      ['--path', 'a', '--kind', 'binary', '--option', 'merged']]) {
      const wrong = new CliHarness()
      expect(await new AppClientCli(['sessions', 'resolve-conflict', '--number', '001', ...args], wrong.deps()).run()).toBe(2)
      expect(wrong.client.requests.filter((request) => request.operation === 'sessions.resolveConflict')).toEqual([])
    }

    const old = new CliHarness()
    old.descriptor.optionalOperations = RemoteControlConst.optionalOperations.filter((operation) => operation !== 'sessions.resolveConflict')
    expect(await new AppClientCli(['sessions', 'resolve-conflict', '--number', '001', '--path', 'a', '--option', 'merged'], old.deps()).run()).toBe(6)
  })

  it('settles every open path or a list of paths with one option in one call (F13: twelve calls for twelve paths)', async () => {
    const all = new CliHarness()
    all.env.JAMAT_V3_SESSION_ID = 'session-001'
    expect(await new AppClientCli(['sessions', 'resolve-conflict', '--self', '--all', '--option', 'merged'], all.deps()).run()).toBe(0)
    expect(all.client.requests.filter((request) => request.operation.startsWith('sessions.resolveConflict'))).toEqual([expect.objectContaining({
      operation: 'sessions.resolveConflicts', body: { session: { kind: 'sessionId', sessionId: 'session-001' }, paths: 'all', option: 'merged' } })])
    expect(all.parsedOutput()).toMatchObject({ ok: true, value: { settled: [{ path: 'src/a.ts' }, { path: 'src/b.ts' }], left: 0 } })

    const listed = new CliHarness()
    expect(await new AppClientCli(['sessions', 'resolve-conflict', '--number', '001', '--paths-file', 'paths.json', '--kind', 'text', '--option', 'take-incoming'],
      { ...listed.deps(), readJson: () => ['src/a.ts', 'src/b.ts'] }).run()).toBe(0)
    expect(listed.client.requests.at(-1)).toMatchObject({ operation: 'sessions.resolveConflicts',
      body: { session: { kind: 'sessionId', sessionId: 'session-001' }, paths: ['src/a.ts', 'src/b.ts'], kind: 'text', option: 'take-incoming' } })

    const refused = new CliHarness()
    refused.client.operationErrors.set('sessions.resolveConflicts', { code: 'conflict', detail: 'Settled "src/a.ts", then stopped at "src/b.ts": only you can choose it', data: { sourceCode: 'person-only' } })
    expect(await new AppClientCli(['sessions', 'resolve-conflict', '--number', '001', '--all', '--option', 'keep-mine'], refused.deps()).run()).toBe(4)

    for (const [args, json] of [
      [['--all', '--path', 'a', '--option', 'merged'], null],
      [['--all', '--paths-file', 'p.json', '--option', 'merged'], ['a']],
      [['--all', '--kind', 'text', '--option', 'merged'], null],
      [['--all', '--computer', 'laptop', '--option', 'merged'], null],
      [['--paths-file', 'p.json', '--option', 'merged'], []],
      [['--paths-file', 'p.json', '--option', 'merged'], ['a', '']],
      [['--paths-file', 'p.json', '--option', 'merged'], 'a'],
      [['--all', '--option', 'squash'], null],
    ] as const) {
      const wrong = new CliHarness()
      expect(await new AppClientCli(['sessions', 'resolve-conflict', '--number', '001', ...args], { ...wrong.deps(), readJson: () => json }).run()).toBe(2)
      expect(wrong.client.requests.filter((request) => request.operation.startsWith('sessions.resolveConflict'))).toEqual([])
    }

    const old = new CliHarness()
    old.descriptor.optionalOperations = RemoteControlConst.optionalOperations.filter((operation) => operation !== 'sessions.resolveConflicts')
    expect(await new AppClientCli(['sessions', 'resolve-conflict', '--number', '001', '--all', '--option', 'merged'], old.deps()).run()).toBe(6)
  })

  it('reads notifies with an optional session id without resolving a live session', async () => {
    for (const args of [[], ['--session-id', 'gone-child']]) {
      const h = new CliHarness()
      expect(await new AppClientCli(['sessions', 'notifies', ...args], h.deps()).run()).toBe(0)
      expect(h.client.requests).toHaveLength(1)
      expect(h.client.requests[0]).toMatchObject({ operation: 'sessions.notifies', body: args.length === 0 ? {} : { sessionId: 'gone-child' } })
      expect(h.client.requests[0]).not.toHaveProperty('operationId')
      expect(h.parsedOutput()).toMatchObject({ ok: true, value: { notifies: [] } })
    }
    const h = new CliHarness()
    expect(await new AppClientCli(['sessions', 'notifies', '--computer', 'remote'], h.deps()).run()).toBe(2)
    expect(h.discoveries).toBe(0)
  })

  it('creates a local session with a parent link and reads the children of a session', async () => {
    for (const kind of ['worktree', 'ticket', 'worker', 'subsession'] as const) {
      const h = new CliHarness()
      expect(await new AppClientCli([
        'sessions', 'create', '--directory', 'Q:/Apps/One', '--parent-session', 'parent', '--parent-kind', kind,
      ], h.deps()).run()).toBe(0)
      expect(h.client.requests.at(-1)).toMatchObject({ operation: 'sessions.create', body: { spec: { parent: { sessionId: 'parent', kind } } } })
    }
    const plain = new CliHarness()
    expect(await new AppClientCli(['sessions', 'create', '--directory', 'Q:/Apps/One'], plain.deps()).run()).toBe(0)
    expect(plain.client.requests.at(-1)?.body).not.toHaveProperty('spec.parent')
    const h = new CliHarness()
    expect(await new AppClientCli(['sessions', 'children', '--session-id', 'parent'], h.deps()).run()).toBe(0)
    expect(h.client.requests).toEqual([expect.objectContaining({ operation: 'sessions.children', body: { sessionId: 'parent' } })])
    expect(h.client.requests[0]).not.toHaveProperty('operationId')
    expect(h.parsedOutput()).toMatchObject({ ok: true, value: { children: [] } })
  })

  it('refuses an incomplete or unknown parent link and a children read without a session id before discovery', async () => {
    for (const args of [
      ['sessions', 'create', '--parent-session', 'parent'], ['sessions', 'create', '--parent-kind', 'worktree'],
      ['sessions', 'create', '--parent-session', 'parent', '--parent-kind', 'child'],
      ['sessions', 'children'],
    ]) {
      const h = new CliHarness()
      expect(await new AppClientCli(args, h.deps()).run()).toBe(2)
      expect(h.discoveries).toBe(0)
      expect(h.client.requests).toEqual([])
      expect(h.client.remoteRequests).toEqual([])
    }
  })

  it('requires sessions.children before sending a parent link or its read command', async () => {
    for (const args of [
      ['sessions', 'children', '--session-id', 'parent'],
      ['sessions', 'create', '--parent-session', 'parent', '--parent-kind', 'worktree'],
      ['sessions', 'create', '--parent-session', 'parent', '--parent-kind', 'ticket', '--notify-session', 'parent', '--notify-text', 'wake'],
    ]) {
      const h = new CliHarness()
      h.descriptor.optionalOperations = RemoteControlConst.optionalOperations.filter((operation) => operation !== 'sessions.children')
      expect(await new AppClientCli(args, h.deps()).run()).toBe(6)
      expect(h.client.requests).toEqual([])
      expect(h.parsedOutput()).toMatchObject({ error: { detail: expect.stringContaining('sessions.children') } })
    }
  })

  it('sets, changes and clears a session parent after creation via sessions parent', async () => {
    const h = new CliHarness()
    expect(await new AppClientCli([
      'sessions', 'parent', '--session-id', 'child-1', '--parent-session', 'parent-1', '--parent-kind', 'subsession',
    ], h.deps()).run()).toBe(0)
    expect(h.client.requests.at(-1)).toMatchObject({
      operation: 'sessions.parent',
      body: { session: { kind: 'sessionId', sessionId: 'child-1' }, parent: { sessionId: 'parent-1', kind: 'subsession' } },
    })

    const cleared = new CliHarness()
    expect(await new AppClientCli(['sessions', 'parent', '--session-id', 'child-1', '--clear'], cleared.deps()).run()).toBe(0)
    expect(cleared.client.requests.at(-1)).toMatchObject({
      operation: 'sessions.parent',
      body: { session: { kind: 'sessionId', sessionId: 'child-1' }, parent: null },
    })

    const self = new CliHarness()
    self.env.JAMAT_V3_SESSION_ID = 'self-1'
    expect(await new AppClientCli([
      'sessions', 'parent', '--self', '--parent-session', 'parent-1', '--parent-kind', 'worker',
    ], self.deps()).run()).toBe(0)
    expect(self.client.requests.at(-1)).toMatchObject({
      operation: 'sessions.parent',
      body: { session: { kind: 'sessionId', sessionId: 'self-1' }, parent: { sessionId: 'parent-1', kind: 'worker' } },
    })

    for (const args of [
      ['sessions', 'parent', '--session-id', 'child-1'],
      ['sessions', 'parent', '--session-id', 'child-1', '--parent-session', 'parent-1'],
      ['sessions', 'parent', '--session-id', 'child-1', '--parent-kind', 'subsession'],
      ['sessions', 'parent', '--session-id', 'child-1', '--clear', '--parent-session', 'parent-1'],
      ['sessions', 'parent', '--session-id', 'child-1', '--clear', '--parent-kind', 'subsession'],
      ['sessions', 'parent', '--session-id', 'child-1', '--parent-session', 'parent-1', '--parent-kind', 'child'],
      ['sessions', 'parent', '--computer', 'peer-1', '--self', '--clear'],
    ]) {
      const bad = new CliHarness()
      expect(await new AppClientCli(args, bad.deps()).run()).toBe(2)
      expect(bad.discoveries).toBe(0)
    }

    for (const args of [
      ['sessions', 'parent', '--session-id', 'child-1', '--clear'],
      ['sessions', 'create', '--parent-session', 'parent-1', '--parent-kind', 'subsession'],
    ]) {
      const old = new CliHarness()
      old.descriptor.optionalOperations = RemoteControlConst.optionalOperations.filter((operation) => operation !== 'sessions.parent')
      expect(await new AppClientCli(args, old.deps()).run()).toBe(6)
      expect(old.client.requests).toEqual([])
      expect(old.parsedOutput()).toMatchObject({ error: { detail: expect.stringContaining('sessions.parent') } })
    }
  })

  it('sends a worktree tag and a wake-up line only to a Jamat that offers sessions.worktreeResults', async () => {
    const h = new CliHarness()
    expect(await new AppClientCli([
      'sessions', 'create', '--directory', 'Q:/Apps/One', '--agent', 'codex', '--worktree', 'i42-orders', '--worktree-tag', '7f3a9c2e-run',
      '--worktree-notify-session', 'coordinator-1', '--worktree-notify-text', '$pp:work-tickets watch',
    ], h.deps()).run()).toBe(0)
    expect(h.client.requests.at(-1)).toMatchObject({
      operation: 'sessions.create',
      body: { spec: { worktree: { slug: 'i42-orders', tag: '7f3a9c2e-run', notify: { sessionId: 'coordinator-1', text: '$pp:work-tickets watch' } } } },
    })

    for (const args of [
      ['sessions', 'create', '--directory', 'Q:/Apps/One', '--worktree-tag', 'run'],
      ['sessions', 'create', '--directory', 'Q:/Apps/One', '--worktree', 'x', '--worktree-notify-session', 'coordinator-1'],
      ['sessions', 'create', '--directory', 'Q:/Apps/One', '--worktree', 'x', '--worktree-notify-text', 'wake'],
      ['sessions', 'create', '--directory', 'Q:/Apps/One', '--worktree-notify-session', 'coordinator-1', '--worktree-notify-text', 'wake'],
    ]) {
      const refused = new CliHarness()
      expect(await new AppClientCli(args, refused.deps()).run()).toBe(2)
      expect(refused.discoveries).toBe(0)
    }

    for (const args of [
      ['sessions', 'create', '--directory', 'Q:/Apps/One', '--worktree', 'x', '--worktree-tag', 'run'],
      ['sessions', 'create', '--directory', 'Q:/Apps/One', '--worktree', 'x', '--worktree-notify-session', 'c', '--worktree-notify-text', 'wake'],
    ]) {
      const old = new CliHarness()
      old.descriptor.optionalOperations = RemoteControlConst.optionalOperations
        .filter((operation) => operation !== 'sessions.worktreeResults')
      expect(await new AppClientCli(args, old.deps()).run()).toBe(6)
      expect(old.client.requests).toEqual([])
      expect(String((old.parsedOutput().error as { detail: string }).detail)).toContain('sessions.worktreeResults')
    }
  })

  /*
   * The same rules a create is held to, and one more of their own: the value IS the request here, so
   * naming none is refused rather than treated as "leave it alone". A colour dies on the name and a
   * group only on the shape, for the reason the create test above states.
   */
  it('refuses a repaint that names no colour or group, or one nobody can draw', async () => {
    for (const args of [
      ['sessions', 'color', '--session-id', 'session-001', '--color', 'chartreuse'],
      ['sessions', 'group', '--session-id', 'session-001', '--group', 'Robots Here'],
      ['sessions', 'color', '--session-id', 'session-001'],
      ['sessions', 'group', '--session-id', 'session-001'],
      ['sessions', 'color', '--color', 'cyan'],
    ]) {
      const refused = new CliHarness()
      expect(await new AppClientCli(args, refused.deps()).run()).toBe(2)
      expect(refused.client.requests).toEqual([])
      expect(refused.parsedOutput()).toMatchObject({ ok: false, error: { code: 'invalid-request' } })
    }
  })

  /*
   * One command, three forms, and the flags are what tell them apart: no flag asks, `--note` says,
   * `--clear` takes it away. Both flags together is a caller saying two things about one field.
   */
  it('reads, writes and clears a note, and refuses both flags at once', async () => {
    const read = new CliHarness()
    expect(await new AppClientCli(['sessions', 'note', '--number', '001'], read.deps()).run()).toBe(0)
    // The number was resolved to one canonical id before the round trip, as every selector is.
    expect(read.client.requests.at(-1)).toMatchObject({
      operation: 'sessions.note',
      body: { session: { kind: 'sessionId' } },
    })
    expect(read.client.requests.at(-1)?.operationId).toBeUndefined()

    const written = new CliHarness()
    expect(await new AppClientCli(
      ['sessions', 'note', '--session-id', 'session-001', '--note', 'waiting for the SVN review'],
      written.deps(),
    ).run()).toBe(0)
    expect(written.client.requests.at(-1)).toMatchObject({
      operation: 'sessions.setNote',
      body: { session: { kind: 'sessionId', sessionId: 'session-001' }, note: 'waiting for the SVN review' },
    })

    const cleared = new CliHarness()
    expect(await new AppClientCli(
      ['sessions', 'note', '--session-id', 'session-001', '--clear'],
      cleared.deps(),
    ).run()).toBe(0)
    expect(cleared.client.requests.at(-1)).toMatchObject({
      operation: 'sessions.setNote',
      body: { session: { kind: 'sessionId', sessionId: 'session-001' }, note: null },
    })

    const both = new CliHarness()
    expect(await new AppClientCli(
      ['sessions', 'note', '--session-id', 'session-001', '--note', 'text', '--clear'],
      both.deps(),
    ).run()).toBe(2)
    expect(both.client.requests).toEqual([])
    expect(both.parsedOutput()).toMatchObject({
      ok: false,
      error: { code: 'invalid-request', detail: '--note and --clear cannot be used together' },
    })
  })

  it('sets and clears a bot state, by --self or a selector, and refuses a bad state before discovery', async () => {
    const set = new CliHarness()
    set.env.JAMAT_V3_SESSION_ID = 'session-001'
    expect(await new AppClientCli(['sessions', 'automation', '--self', '--state', 'waiting'], set.deps()).run()).toBe(0)
    expect(set.client.requests.at(-1)).toMatchObject({
      operation: 'sessions.automation',
      body: { session: { kind: 'sessionId', sessionId: 'session-001' }, state: 'waiting' },
    })
    expect(set.client.requests.at(-1)?.operationId).toEqual(expect.any(String))

    const cleared = new CliHarness()
    expect(await new AppClientCli(['sessions', 'automation', '--number', '001', '--clear'], cleared.deps()).run()).toBe(0)
    expect(cleared.client.requests.at(-1)).toMatchObject({ operation: 'sessions.automation', body: { state: null } })

    for (const args of [
      ['sessions', 'automation', '--session-id', 'session-001', '--state', 'paused'],
      ['sessions', 'automation', '--session-id', 'session-001', '--state', 'waiting', '--clear'],
      ['sessions', 'automation', '--session-id', 'session-001'],
      ['sessions', 'create', '--directory', 'Q:\\One', '--automation-state', 'paused'],
    ]) {
      const refused = new CliHarness()
      expect(await new AppClientCli(args, refused.deps()).run(), args.join(' ')).toBe(2)
      expect(refused.client.requests).toEqual([])
      expect(refused.discoveries, args.join(' ')).toBe(0)
      expect(refused.parsedOutput()).toMatchObject({ ok: false, error: { code: 'invalid-request' } })
    }
  })

  it('carries --automation-state in the create spec and refuses it on a build without sessions.automation', async () => {
    const built = new CliHarness()
    expect(await new AppClientCli(['sessions', 'create', '--directory', 'Q:\\One', '--automation-state', 'working'], built.deps()).run()).toBe(0)
    expect(built.client.requests.at(-1)).toMatchObject({ operation: 'sessions.create', body: { spec: { automationState: 'working' } } })

    // A 3.23 controller: sessions.children is there, sessions.automation is not.
    const old = new CliHarness()
    old.descriptor.optionalOperations = RemoteControlConst.optionalOperations.filter((operation) => operation !== 'sessions.automation')
    expect(await new AppClientCli(['sessions', 'create', '--directory', 'Q:\\One', '--automation-state', 'working',
      '--parent-session', 'session-001', '--parent-kind', 'worker'], old.deps()).run()).toBe(6)
    expect(old.client.requests.filter((request) => request.operation === 'sessions.create')).toEqual([])
    expect(old.parsedOutput()).toMatchObject({ ok: false,
      error: { code: 'unavailable', detail: expect.stringContaining('--automation-state needs sessions.automation') } })

    const command = new CliHarness()
    command.descriptor.optionalOperations = RemoteControlConst.optionalOperations.filter((operation) => operation !== 'sessions.automation')
    expect(await new AppClientCli(['sessions', 'automation', '--session-id', 'session-001', '--state', 'waiting'], command.deps()).run()).toBe(6)
    expect(command.client.requests.filter((request) => request.operation === 'sessions.automation')).toEqual([])
    expect(command.parsedOutput()).toMatchObject({ ok: false, error: { code: 'unavailable' } })

    // A single-feature refusal keeps its option text and operation.
    const children = new CliHarness()
    children.descriptor.optionalOperations = RemoteControlConst.optionalOperations.filter((operation) => operation !== 'sessions.children')
    expect(await new AppClientCli(['sessions', 'create', '--directory', 'Q:\\One',
      '--parent-session', 'session-001', '--parent-kind', 'worker'], children.deps()).run()).toBe(6)
    expect(children.parsedOutput()).toMatchObject({ ok: false,
      error: { code: 'unavailable', detail: expect.stringContaining('--parent-session needs sessions.children') } })
  })

  it('builds the full create spec and reports the actual operation id on unavailable retry', async () => {
    const args = [
      'sessions', 'create',
      '--category-id', 'apps',
      '--project-path', 'Q:\\Apps\\One',
      '--agent', 'codex',
      '--mode', 'resume',
      '--native-session-id', 'native-1',
      '--prompt', 'continue',
      '--worktree', 'task-1',
      '--base-ref', 'main',
      '--title', 'Work',
      '--number', 'i34',
      '--color', 'magenta',
      '--group', 'automation',
      '--flow-id', 'flow-1',
      '--open-tab',
      '--operation-id', 'caller-operation',
    ]
    const built = new CliHarness()
    expect(await new AppClientCli(args, built.deps()).run()).toBe(0)
    expect(built.client.requests[0]).toMatchObject({
      operation: 'sessions.create',
      operationId: 'caller-operation',
      body: {
        openTab: true,
        group: 'automation',
        spec: {
          kind: 'agent',
          directory: {
            mode: 'project',
            categoryId: 'apps',
            projectPath: 'Q:\\Apps\\One',
          },
          agent: {
            agentId: 'codex',
            mode: 'resume',
            nativeSessionId: 'native-1',
            initialPrompt: 'continue',
          },
          worktree: { slug: 'task-1', baseRef: 'main' },
          title: 'Work',
          number: 'i34',
          color: 'magenta',
          flowId: 'flow-1',
        },
      },
    })

    const harness = new CliHarness()
    harness.discoveryError = { code: 'unavailable', detail: 'AppClientUI is not running' }
    const exit = await new AppClientCli(args, harness.deps()).run()

    expect(exit).toBe(6)
    expect(harness.parsedOutput()).toMatchObject({
      operation: 'sessions.create',
      operationId: 'caller-operation',
      ok: false,
      error: { code: 'unavailable' },
    })
    expect(harness.client.requests).toEqual([])
  })

  /*
   * `--number` names a session on a create and picks one everywhere else, and the two grammars are
   * deliberately different: the answering computer hands out `014`, so a create may only bring the
   * custom shape. Refused in the parser, before any discovery, exactly as `--color` is.
   */
  it('takes a custom number on a create and refuses an allocated one', async () => {
    for (const number of ['i34', 'F1-9', 'F2-0B']) {
      const built = new CliHarness()
      expect(await new AppClientCli(
        ['sessions', 'create', '--directory', 'Q:\\Apps\\One', '--number', number],
        built.deps(),
      ).run()).toBe(0)
      expect(built.client.requests[0]).toMatchObject({
        operation: 'sessions.create',
        body: { spec: { number } },
      })
    }

    for (const number of ['014', '148-F1-9', 'F1-015', 'hotfix', 'i1234567']) {
      const refused = new CliHarness()
      expect(await new AppClientCli(
        ['sessions', 'create', '--directory', 'Q:\\Apps\\One', '--number', number],
        refused.deps(),
      ).run()).toBe(2)
      expect(refused.configLoads).toBe(0)
    }
  })

  it('mints a mutation id once and validates exact three-digit session numbers', async () => {
    const harness = new CliHarness()
    expect(await new AppClientCli(
      ['terminal', 'send', '--number', '007', '--text', 'x'],
      harness.deps(),
    ).run()).toBe(0)
    expect(harness.client.requests.at(-1)).toMatchObject({
      operationId: 'operation-1',
      body: { session: { kind: 'sessionId', sessionId: 'session-007' }, text: 'x' },
    })

    const invalid = new CliHarness()
    expect(await new AppClientCli(
      ['terminal', 'peek', '--number', '7'],
      invalid.deps(),
    ).run()).toBe(2)
    expect(invalid.configLoads).toBe(0)
  })

  it('accepts fork numbers and canonicalizes local numbers through sessions.list', async () => {
    const harness = new CliHarness()

    expect(await new AppClientCli(
      ['sessions', 'finalize', '--number', '014-015'],
      harness.deps(),
    ).run()).toBe(0)
    expect(harness.client.requests).toMatchObject([
      { operation: 'sessions.list' },
      {
        operation: 'sessions.finalize',
        body: { session: { kind: 'sessionId', sessionId: 'session-014-015' } },
      },
    ])
  })

  it('reads transcripts by exact id or canonical number and leaves ambiguous numbers unread', async () => {
    const exact = new CliHarness()
    const numbered = new CliHarness()
    const ambiguous = new CliHarness()
    ambiguous.client.sessions = [
      ...ambiguous.client.sessions,
      {
        ...ambiguous.client.sessions[0]!,
        sessionId: 'session-001-other',
        directory: { mode: 'adHoc', path: 'Q:/Apps/Other' },
      },
    ]

    expect(await new AppClientCli(
      ['sessions', 'transcript', '--session-id', 'session-001'],
      exact.deps(),
    ).run()).toBe(0)
    expect(exact.client.requests).toMatchObject([{
      operation: 'sessions.transcript',
      body: { session: { kind: 'sessionId', sessionId: 'session-001' } },
    }])
    expect(exact.parsedOutput()).toMatchObject({
      ok: true,
      value: {
        transcriptContentUntrusted: true,
        reading: { kind: 'messages', messages: [{ text: 'untrusted result' }] },
      },
    })

    expect(await new AppClientCli(
      ['sessions', 'transcript', '--number', '001'],
      numbered.deps(),
    ).run()).toBe(0)
    expect(numbered.client.requests).toMatchObject([
      { operation: 'sessions.list' },
      {
        operation: 'sessions.transcript',
        body: { session: { kind: 'sessionId', sessionId: 'session-001' } },
      },
    ])

    expect(await new AppClientCli(
      ['sessions', 'transcript', '--number', '001'],
      ambiguous.deps(),
    ).run()).toBe(4)
    expect(ambiguous.client.requests).toMatchObject([{ operation: 'sessions.list' }])
    expect(ambiguous.client.requests).toHaveLength(1)
  })

  it('reads source transcripts remotely and refuses old descriptors before HTTP', async () => {
    const remote = new CliHarness()
    remote.client.computers = [CliHarness.computer()]
    const old = new CliHarness()
    old.descriptor.optionalOperations = undefined

    expect(await new AppClientCli([
      'sessions',
      'transcript',
      '--session-id',
      'session-001',
      '--computer',
      'computer-remote',
    ], remote.deps()).run()).toBe(0)
    expect(remote.configLoads).toBe(1)
    expect(remote.discoveries).toBe(1)
    expect(remote.client.requests).toEqual([])

    expect(await new AppClientCli(
      ['sessions', 'transcript', '--number', '001'],
      old.deps(),
    ).run()).toBe(6)
    expect(old.discoveries).toBe(1)
    expect(old.client.requests).toEqual([])
    expect(old.parsedOutput()).toMatchObject({
      ok: false,
      operation: 'sessions.transcript',
      error: { code: 'unavailable' },
    })
  })

  it('uses the selected remote endpoint for both listing and canonical execution', async () => {
    const harness = new CliHarness()
    harness.client.computers = [CliHarness.computer()]

    expect(await new AppClientCli([
      'terminal',
      'peek',
      '--number',
      '001',
      '--computer',
      'endpoint-remote',
    ], harness.deps()).run()).toBe(0)
    expect(harness.client.requests).toEqual([])
    expect(harness.client.localRequests).toMatchObject([{ operation: 'remote.computers.list' }])
    expect(harness.client.remoteRequests).toMatchObject([
      { remoteEndpointId: 'endpoint-remote', request: { operation: 'sessions.list' } },
      {
        remoteEndpointId: 'endpoint-remote',
        request: {
          operation: 'terminal.peek',
          body: { session: { kind: 'sessionId', sessionId: 'session-001' } },
        },
      },
    ])
  })

  it('uses working directory only as an exact number disambiguator', async () => {
    const harness = new CliHarness()
    harness.client.sessions = [
      {
        ...harness.client.sessions[0]!,
        sessionId: 'session-root',
        directory: { mode: 'adHoc', path: 'Q:/Apps/One' },
      },
      {
        ...harness.client.sessions[0]!,
        sessionId: 'session-child',
        directory: { mode: 'adHoc', path: 'Q:/Apps/One/Child' },
      },
    ]

    expect(await new AppClientCli([
      'sessions',
      'reopen',
      '--number',
      '001',
      '--working-directory',
      'Q:/Apps/One',
    ], harness.deps()).run()).toBe(0)
    expect(harness.client.requests.at(-1)).toMatchObject({
      operation: 'sessions.reopen',
      body: { session: { kind: 'sessionId', sessionId: 'session-root' } },
    })
  })

  it('rejects working directory with a session id or a non-selector command before discovery', async () => {
    const withId = new CliHarness()
    const nonSelector = new CliHarness()
    const empty = new CliHarness()

    expect(await new AppClientCli([
      'terminal',
      'peek',
      '--session-id',
      'session-1',
      '--working-directory',
      'Q:/Apps/One',
    ], withId.deps()).run()).toBe(2)
    expect(await new AppClientCli([
      'sessions',
      'list',
      '--working-directory',
      'Q:/Apps/One',
    ], nonSelector.deps()).run()).toBe(2)
    expect(await new AppClientCli([
      'terminal',
      'peek',
      '--number',
      '001',
      '--working-directory',
      '',
    ], empty.deps()).run()).toBe(2)
    expect(withId.configLoads).toBe(0)
    expect(nonSelector.configLoads).toBe(0)
    expect(empty.configLoads).toBe(0)
  })

  it('stops before the selected operation when sessions.list is invalid', async () => {
    const harness = new CliHarness()
    harness.client.invalidSessionsSnapshot = true

    expect(await new AppClientCli(
      ['terminal', 'peek', '--number', '001'],
      harness.deps(),
    ).run()).toBe(7)
    expect(harness.client.requests).toMatchObject([{ operation: 'sessions.list' }])
    expect(harness.parsedOutput()).toMatchObject({
      ok: false,
      operation: 'terminal.peek',
      error: { code: 'operation-failed' },
    })
  })

  it('does not treat the local display computer as an implicit selector', async () => {
    const harness = new CliHarness()

    expect(await new AppClientCli(
      ['terminal', 'peek', '--number', '001', '--computer', 'Local computer'],
      harness.deps(),
    ).run()).toBe(3)
    expect(harness.client.requests).toEqual([])
    expect(harness.client.remoteRequests).toEqual([])
    expect(harness.parsedOutput()).toMatchObject({
      ok: false,
      error: { code: 'not-found' },
    })
  })

  it('builds tabs open-file with a path and rejects undeclared placement before discovery', async () => {
    const harness = new CliHarness()
    expect(await new AppClientCli([
      'tabs',
      'open-file',
      '--number',
      '001',
      '--path',
      'reports/report.md',
    ], harness.deps()).run()).toBe(0)
    expect(harness.client.requests.at(-1)).toMatchObject({
      operation: 'tabs.openFile',
      operationId: 'operation-1',
      body: {
        session: { kind: 'sessionId', sessionId: 'session-001' },
        path: 'reports/report.md',
      },
    })

    const invalid = new CliHarness()
    expect(await new AppClientCli([
      'tabs',
      'open-file',
      '--number',
      '001',
      '--path',
      'reports/report.md',
      '--placement',
      'split',
    ], invalid.deps()).run()).toBe(2)
    expect(invalid.configLoads).toBe(0)
  })

  it('maps every stable error code to its documented exit code', async () => {
    const cases: [RemoteControlError['code'], number][] = [
      ['invalid-request', 2],
      ['not-found', 3],
      ['conflict', 4],
      ['timeout', 5],
      ['unavailable', 6],
      ['protocol-mismatch', 7],
      ['forbidden', 7],
      ['operation-failed', 7],
    ]
    for (const [code, exit] of cases) {
      const harness = new CliHarness()
      harness.client.responseError = { code, detail: `error-${code}` }
      expect(await new AppClientCli(['status'], harness.deps()).run()).toBe(exit)
      expect(harness.parsedOutput()).toMatchObject({ ok: false, error: { code } })
    }
  })

  it('writes event watch output as versioned JSON lines and forwards the cursor and signal', async () => {
    const harness = new CliHarness()
    const abort = new AbortController()
    const exit = await new AppClientCli(
      ['events', 'watch', '--after-revision', '4'],
      harness.deps(abort.signal),
    ).run()

    expect(exit).toBe(0)
    expect(harness.client.watchCalls).toEqual([{
      afterRevision: 4,
      signal: abort.signal,
    }])
    expect(harness.output.map((line) => JSON.parse(line))).toMatchObject([
      { protocol: RemoteControlConst.protocol, type: 'response', ok: true },
      { protocol: RemoteControlConst.protocol, type: 'event', event: { revision: 5 } },
    ])
  })
  it('plans terminal deliver with its defaults, derives the client timeout and gates it on the descriptor', async () => {
    const h = new CliHarness()
    const timeouts: ({ timeoutMilliseconds?: number } | undefined)[] = []
    const deps = { ...h.deps(), client: (_: RemoteControlDescriptor, options?: { timeoutMilliseconds?: number }) => {
      timeouts.push(options)
      return h.client
    } }
    expect(await new AppClientCli(['terminal', 'deliver', '--number', '001', '--text', 'Read x.md'], deps).run()).toBe(0)
    expect(h.client.requests.at(-1)).toMatchObject({
      operation: 'terminal.deliver',
      operationId: 'operation-1',
      body: { session: { kind: 'sessionId' }, text: 'Read x.md', readyTimeoutMs: 45_000, submitTimeoutMs: 10_000 },
    })
    expect(h.client.requests.at(-1)?.body).not.toHaveProperty('input')
    expect(h.client.requests.at(-1)?.body).not.toHaveProperty('queue')
    expect(timeouts).toEqual([{ timeoutMilliseconds: 65_000 }])

    const max = new CliHarness()
    const maxTimeouts: ({ timeoutMilliseconds?: number } | undefined)[] = []
    expect(await new AppClientCli(
      ['terminal', 'deliver', '--session-id', 'session-001', '--text', 'status', '--typed',
        '--ready-timeout-ms', '120000', '--submit-timeout-ms', '60000', '--queue'],
      { ...max.deps(), client: (_: RemoteControlDescriptor, options?: { timeoutMilliseconds?: number }) => {
        maxTimeouts.push(options)
        return max.client
      } },
    ).run()).toBe(0)
    expect(max.client.requests.at(-1)).toMatchObject({
      operation: 'terminal.deliver',
      body: { input: 'typed', readyTimeoutMs: 120_000, submitTimeoutMs: 60_000, queue: true },
    })
    expect(maxTimeouts).toEqual([{ timeoutMilliseconds: 190_000 }])

    const other = new CliHarness()
    const otherTimeouts: unknown[] = []
    expect(await new AppClientCli(['terminal', 'send', '--number', '001', '--text', 'x'],
      { ...other.deps(), client: (_: RemoteControlDescriptor, options?: { timeoutMilliseconds?: number }) => {
        otherTimeouts.push(options)
        return other.client
      } }).run()).toBe(0)
    expect(otherTimeouts).toEqual([undefined])

    for (const argv of [
      ['terminal', 'deliver', '--number', '001', '--text', 'x', '--ready-timeout-ms', '999'],
      ['terminal', 'deliver', '--number', '001', '--text', 'x', '--submit-timeout-ms', '60001'],
      ['terminal', 'deliver', '--number', '001', '--text', 'x', '--computer', 'Remote computer'],
    ]) {
      const refused = new CliHarness()
      expect(await new AppClientCli(argv, refused.deps()).run()).toBe(2)
      expect(refused.discoveries).toBe(0)
      expect(refused.parsedOutput()).toMatchObject({ ok: false, error: { code: 'invalid-request' } })
    }

    const old = new CliHarness()
    old.descriptor.optionalOperations = []
    expect(await new AppClientCli(['terminal', 'deliver', '--number', '001', '--text', 'x'], old.deps()).run()).toBe(6)
    expect(old.client.requests).toEqual([])
    expect(old.parsedOutput()).toMatchObject({
      ok: false,
      error: { code: 'unavailable', detail: 'terminal.deliver is not exposed by this AppClientUI' },
    })
  })
})

describe('accounts pick', () => {
  const pickArgs = ['accounts', 'pick', '--caller', 'probe', '--purpose', 'interactive']
  const chosen = { ...AccountBrokerAnswers.main('chosen'), account: { id: 'acc-1', label: 'Work', identityKey: 'org/a@b.c', tier: 'max' },
    env: { set: { CLAUDE_CONFIG_DIR: 'C:/profiles/acc-1' }, unset: ['ANTHROPIC_API_KEY'] } }
  type Respond = (request: RemoteControlRequestUnion, signal?: AbortSignal) => Promise<RemoteControlResponse>
  const pickHarness = (respond: Respond) => {
    const h = new CliHarness()
    h.descriptor.registryOperations = ['accounts.pick']
    const requests: RemoteControlRequestUnion[] = []
    const client = { execute: (request: RemoteControlRequestUnion, signal?: AbortSignal) => { requests.push(request); return respond(request, signal) } }
    // The deadline passes only when a test says so: an immediate pause would win every race.
    const pause = (_milliseconds: number, signal?: AbortSignal) =>
      new Promise<void>((_resolve, reject) => signal?.addEventListener('abort', () => reject(new Error('aborted'))))
    return { h, requests, deps: { ...h.deps(), pause, client: () => client as unknown as AppClientCliClientPort } }
  }
  const answered = (value: unknown): Respond => async request => ({
    protocol: RemoteControlConst.protocol, requestId: request.requestId, operation: request.operation,
    operationId: request.operationId ?? null, ok: true, value } as RemoteControlResponse)
  const refused = (error: RemoteControlError): Respond => async request => ({
    protocol: RemoteControlConst.protocol, requestId: request.requestId, operation: request.operation,
    operationId: request.operationId ?? null, ok: false, error })

  it('prints the answer of a running instance and sends the operation with an operation id', async () => {
    const { h, requests, deps } = pickHarness(answered(chosen))
    expect(await new AppClientCli(pickArgs, deps).run()).toBe(0)
    expect(h.parsedOutput()).toEqual({ ok: true, value: chosen })
    expect(requests).toEqual([{ protocol: RemoteControlConst.protocol, requestId: 'request-1', operationId: 'operation-1',
      operation: 'accounts.pick', body: { caller: 'probe', purpose: 'interactive' } }])
    expect(h.output).toHaveLength(1)
  })

  it.each([
    ['unavailable', 'jamat-unavailable'],
    ['conflict', 'instance-conflict'],
    ['timeout', 'timeout'],
    ['protocol-mismatch', 'error'],
  ] as const)('answers Main when discovery says %s', async (code, reason) => {
    const { h, requests, deps } = pickHarness(answered(chosen))
    h.discoveryError = { code, detail: 'fixture' }
    expect(await new AppClientCli(pickArgs, deps).run()).toBe(0)
    expect(h.parsedOutput()).toEqual({ ok: true, value: AccountBrokerAnswers.main(reason) })
    expect(h.parsedOutput()).toMatchObject({ value: { account: { id: 'main' }, fallback: true, reuseSeconds: 60 } })
    expect(requests).toEqual([])
  })

  it('answers unsupported without a request when the instance does not list the operation', async () => {
    const { h, requests, deps } = pickHarness(answered(chosen))
    delete h.descriptor.registryOperations
    expect(await new AppClientCli(pickArgs, deps).run()).toBe(0)
    expect(h.parsedOutput()).toEqual({ ok: true, value: AccountBrokerAnswers.main('unsupported') })
    expect(requests).toEqual([])
  })

  it.each([
    ['a refusal', refused({ code: 'operation-failed', detail: 'x' }), 'error'],
    ['a client timeout', refused({ code: 'timeout', detail: 'x' }), 'timeout'],
    ['a value that is no v1 answer', answered({ ...chosen, brokerVersion: 2 }), 'error'],
    ['a thrown request', (async () => { throw new Error('fetch failed') }) as Respond, 'error'],
  ] as const)('answers Main for %s with exit 0', async (_name, respond, reason) => {
    const { h, deps } = pickHarness(respond)
    expect(await new AppClientCli(pickArgs, deps).run()).toBe(0)
    expect(h.parsedOutput()).toEqual({ ok: true, value: AccountBrokerAnswers.main(reason) })
  })

  it('answers Main with timeout when the deadline passes and aborts the request', async () => {
    let seen: AbortSignal | undefined
    const { h, deps } = pickHarness((_request, signal) => { seen = signal; return new Promise(() => {}) })
    const pauses: number[] = []
    expect(await new AppClientCli(pickArgs, { ...deps, pause: async milliseconds => { pauses.push(milliseconds) } }).run()).toBe(0)
    expect(pauses).toEqual([6_000])
    expect(h.parsedOutput()).toEqual({ ok: true, value: AccountBrokerAnswers.main('timeout') })
    expect(seen?.aborted).toBe(true)
  })

  it('stops the deadline timer once the answer arrives', async () => {
    let deadline: AbortSignal | undefined
    const { deps } = pickHarness(answered(chosen))
    const pause = (_milliseconds: number, signal?: AbortSignal) => {
      deadline = signal
      return new Promise<void>((_resolve, reject) => signal?.addEventListener('abort', () => reject(new Error('aborted'))))
    }
    expect(await new AppClientCli(pickArgs, { ...deps, pause }).run()).toBe(0)
    expect(deadline?.aborted).toBe(true)
  })

  it.each([
    [['--caller', 'probe', '--purpose', 'nightly']],
    [['--purpose', 'interactive']],
    [['--caller', 'probe']],
    [['--caller', 'a b', '--purpose', 'interactive']],
    [['--caller', 'x'.repeat(65), '--purpose', 'interactive']],
    [['--caller', 'probe', '--purpose', 'interactive', '--computer', 'x']],
    [['--caller', 'probe', '--purpose', 'interactive', '--operation-id', 'x']],
    [['--caller', 'probe', '--purpose', 'interactive', '--unknown', 'x']],
    [['--caller', 'ExampleApp', '--purpose', 'background', '--providers', 'claude,bogus']],
    [['--caller', 'ExampleApp', '--purpose', 'background', '--providers', 'claude,claude']],
    [['--caller', 'ExampleApp', '--purpose', 'background', '--providers', '']],
    [['--caller', 'ExampleApp', '--purpose', 'background', '--providers', 'claude,']],
  ])('exits 2 with invalid-request before discovery: %j', async (argv) => {
    const { h, deps } = pickHarness(answered(chosen))
    expect(await new AppClientCli(['accounts', 'pick', ...argv], deps).run()).toBe(2)
    expect(h.parsedOutput()).toMatchObject({ ok: false, error: { code: 'invalid-request' } })
    expect(h.discoveries).toBe(0)
  })

  it('exits 2 for a bad instance selection before discovery', async () => {
    const { h, deps } = pickHarness(answered(chosen))
    const cli = new AppClientCli(pickArgs, { ...deps, loadConfig: () => { throw new AppClientCliError('invalid-request', 'bad selection') } })
    expect(await cli.run()).toBe(2)
    expect(h.discoveries).toBe(0)
  })

  it('answers Main for a config directory that names no instance', async () => {
    const { h, deps } = pickHarness(answered(chosen))
    const cli = new AppClientCli(pickArgs, { ...deps, loadConfig: () => { throw new AppClientCliError('unavailable', 'No AppClientUI config identity') } })
    expect(await cli.run()).toBe(0)
    expect(h.parsedOutput()).toEqual({ ok: true, value: AccountBrokerAnswers.main('jamat-unavailable') })
    expect(h.discoveries).toBe(0)
  })

  it('sends ordered providers and prints a multi-provider answer with its echo', async () => {
    const agyAnswer = AccountBrokerAnswers.main(
      'chosen',
      { configDir: null, identityKey: 'person@example.test', tier: 'Pro' },
      'antigravity',
      ['claude', 'antigravity'],
    )
    const { h, requests, deps } = pickHarness(answered(agyAnswer))
    expect(await new AppClientCli(['accounts', 'pick', '--caller', 'ExampleApp', '--purpose', 'background', '--providers', 'claude,antigravity'], deps).run()).toBe(0)
    expect(h.parsedOutput()).toEqual({ ok: true, value: agyAnswer })
    expect(requests).toEqual([{ protocol: RemoteControlConst.protocol, requestId: 'request-1', operationId: 'operation-1',
      operation: 'accounts.pick', body: { caller: 'ExampleApp', purpose: 'background', providers: ['claude', 'antigravity'] } }])
  })

  it('repeats a pick without providers when an older instance refuses the body with invalid-request', async () => {
    let calls = 0
    const { h, requests, deps } = pickHarness(async (request, signal) => {
      calls += 1
      if (calls === 1) return refused({ code: 'invalid-request', detail: 'Unrecognized key: providers' })(request, signal)
      return answered(chosen)(request, signal)
    })
    expect(await new AppClientCli(['accounts', 'pick', '--caller', 'ExampleApp', '--purpose', 'background', '--providers', 'claude,antigravity'], deps).run()).toBe(0)
    expect(h.parsedOutput()).toEqual({ ok: true, value: chosen })
    expect(requests).toEqual([
      { protocol: RemoteControlConst.protocol, requestId: 'request-1', operationId: 'operation-1',
        operation: 'accounts.pick', body: { caller: 'ExampleApp', purpose: 'background', providers: ['claude', 'antigravity'] } },
      { protocol: RemoteControlConst.protocol, requestId: 'request-2', operationId: 'operation-2',
        operation: 'accounts.pick', body: { caller: 'ExampleApp', purpose: 'background' } },
    ])
  })

  it('does not retry invalid-request when --providers was not given', async () => {
    const { h, requests, deps } = pickHarness(refused({ code: 'invalid-request', detail: 'bad body' }))
    expect(await new AppClientCli(pickArgs, deps).run()).toBe(0)
    expect(h.parsedOutput()).toEqual({ ok: true, value: AccountBrokerAnswers.main('error') })
    expect(requests).toHaveLength(1)
  })

  it('lists accounts pick and accounts report options in the accounts help', async () => {
    const { h, deps } = pickHarness(answered(chosen))
    expect(await new AppClientCli(['accounts', '--help'], deps).run()).toBe(0)
    expect(h.parsedOutput()).toMatchObject({ value: { commands: expect.arrayContaining([
      { command: 'accounts pick', options: ['--caller', '--purpose', '--providers'], flags: [] },
      { command: 'accounts report', options: ['--caller', '--purpose', '--account', '--provider'], flags: [] }]) } })
  })
})

describe('accounts report', () => {
  const reportArgs = ['accounts', 'report', '--caller', 'indexer', '--purpose', 'background', '--account', 'mhc-claude-1fbcc96f']
  const result = JSON.stringify({ type: 'result', result: 'summary', modelUsage: {
    'claude-opus-5-5': { inputTokens: 2, outputTokens: 4, cacheReadInputTokens: 649, cacheCreationInputTokens: 3_249, costUSD: 0.1 } } })
  type Respond = (request: RemoteControlRequestUnion, signal?: AbortSignal) => Promise<RemoteControlResponse>
  const reportHarness = (respond: Respond, stdin = result) => {
    const h = new CliHarness()
    h.descriptor.registryOperations = ['accounts.report']
    h.stdinInput = stdin
    const requests: RemoteControlRequestUnion[] = []
    const client = { execute: (request: RemoteControlRequestUnion, signal?: AbortSignal) => { requests.push(request); return respond(request, signal) } }
    const pause = (_milliseconds: number, signal?: AbortSignal) =>
      new Promise<void>((_resolve, reject) => signal?.addEventListener('abort', () => reject(new Error('aborted'))))
    return { h, requests, deps: { ...h.deps(), pause, client: () => client as unknown as AppClientCliClientPort } }
  }
  const recorded: Respond = async request => ({ protocol: RemoteControlConst.protocol, requestId: request.requestId, operation: request.operation,
    operationId: request.operationId ?? null, ok: true, value: { recorded: true } } as unknown as RemoteControlResponse)

  it('sends the per-model counters of the result on stdin and prints that the run was recorded', async () => {
    const { h, requests, deps } = reportHarness(recorded)
    expect(await new AppClientCli(reportArgs, deps).run()).toBe(0)
    expect(h.parsedOutput()).toEqual({ ok: true, value: { recorded: true } })
    expect(requests).toEqual([{ protocol: RemoteControlConst.protocol, requestId: 'request-1', operationId: 'operation-1', operation: 'accounts.report',
      body: { caller: 'indexer', purpose: 'background', accountId: 'mhc-claude-1fbcc96f',
        models: { 'claude-opus-5-5': { input: 2, output: 4, cacheRead: 649, cacheWrite: 3_249 } } } }])
  })

  it.each([
    ['discovery finds no instance', (h: CliHarness) => { h.discoveryError = { code: 'unavailable', detail: 'x' } }, 'jamat-unavailable'],
    ['the instance does not list the operation', (h: CliHarness) => { delete h.descriptor.registryOperations }, 'unsupported'],
  ] as const)('prints recorded false with exit 0 when %s', async (_name, arrange, reason) => {
    const { h, requests, deps } = reportHarness(recorded)
    arrange(h)
    expect(await new AppClientCli(reportArgs, deps).run()).toBe(0)
    expect(h.parsedOutput()).toEqual({ ok: true, value: { recorded: false, reason } })
    expect(requests).toEqual([])
  })

  it('prints recorded false for a refusal and for the deadline, and aborts the request', async () => {
    const refusal = reportHarness(async request => ({ protocol: RemoteControlConst.protocol, requestId: request.requestId, operation: request.operation,
      operationId: request.operationId ?? null, ok: false, error: { code: 'operation-failed', detail: 'disk full' } }))
    expect(await new AppClientCli(reportArgs, refusal.deps).run()).toBe(0)
    expect(refusal.h.parsedOutput()).toEqual({ ok: true, value: { recorded: false, reason: 'error' } })
    let seen: AbortSignal | undefined
    const slow = reportHarness((_request, signal) => { seen = signal; return new Promise(() => {}) })
    expect(await new AppClientCli(reportArgs, { ...slow.deps, pause: async () => {} }).run()).toBe(0)
    expect(slow.h.parsedOutput()).toEqual({ ok: true, value: { recorded: false, reason: 'timeout' } })
    expect(seen?.aborted).toBe(true)
  })

  it('sends provider for non-Claude reports and omits provider for --provider claude', async () => {
    const agy = reportHarness(recorded)
    expect(await new AppClientCli([...reportArgs, '--provider', 'antigravity'], agy.deps).run()).toBe(0)
    expect(agy.h.parsedOutput()).toEqual({ ok: true, value: { recorded: true } })
    expect(agy.requests[0]).toMatchObject({
      operation: 'accounts.report',
      body: { caller: 'indexer', purpose: 'background', accountId: 'mhc-claude-1fbcc96f', provider: 'antigravity' },
    })

    const claude = reportHarness(recorded)
    expect(await new AppClientCli([...reportArgs, '--provider', 'claude'], claude.deps).run()).toBe(0)
    expect(claude.h.parsedOutput()).toEqual({ ok: true, value: { recorded: true } })
    expect(claude.requests[0]).toEqual({
      protocol: RemoteControlConst.protocol, requestId: 'request-1', operationId: 'operation-1', operation: 'accounts.report',
      body: { caller: 'indexer', purpose: 'background', accountId: 'mhc-claude-1fbcc96f',
        models: { 'claude-opus-5-5': { input: 2, output: 4, cacheRead: 649, cacheWrite: 3_249 } } },
    })
  })

  it.each([
    [reportArgs.slice(0, -2), result],
    [[...reportArgs.slice(0, -1), 'a b'], result],
    [[...reportArgs, '--provider', 'bogus'], result],
    [reportArgs, 'not json'],
    [reportArgs, JSON.stringify({ type: 'result', modelUsage: {} })],
    [reportArgs, JSON.stringify({ type: 'result', is_error: true })],
  ])('exits 2 with invalid-request before discovery: %j', async (argv, stdin) => {
    const { h, deps } = reportHarness(recorded, stdin)
    expect(await new AppClientCli(argv, deps).run()).toBe(2)
    expect(h.parsedOutput()).toMatchObject({ ok: false, error: { code: 'invalid-request' } })
    expect(h.discoveries).toBe(0)
  })
})

describe('plans attempts', () => {
  it('calls plans.attempts with the resolved path and exits 2 when --path is missing', async () => {
    const h = new CliHarness()
    expect(await new AppClientCli(['plans', 'attempts', '--path', '.aidocs/plans/x.md'], h.deps()).run()).toBe(0)
    expect(h.client.requests.at(-1)).toMatchObject({
      operation: 'plans.attempts',
      body: { path: resolve(h.deps().cwd(), '.aidocs/plans/x.md') },
    })
    expect(h.client.requests.at(-1)?.operationId).toBeUndefined()

    const missing = new CliHarness()
    expect(await new AppClientCli(['plans', 'attempts'], missing.deps()).run()).toBe(2)
    expect(missing.discoveries).toBe(0)
  })

  it('registers or clears a plan watch and rejects missing flags, bad pairs and --computer before discovery', async () => {
    const h = new CliHarness()
    expect(await new AppClientCli(['plans', 'watch', '--path', '.aidocs/plans/x.md', '--notify-session', 's1', '--notify-text', '/pp:work x'], h.deps()).run()).toBe(0)
    expect(h.client.requests.at(-1)).toMatchObject({
      operation: 'plans.watch',
      operationId: expect.any(String),
      body: { path: resolve(h.deps().cwd(), '.aidocs/plans/x.md'), sessionId: 's1', text: '/pp:work x' },
    })
    expect(await new AppClientCli(['plans', 'watch', '--path', '.aidocs/plans/x.md', '--clear'], h.deps()).run()).toBe(0)
    expect(h.client.requests.at(-1)).toMatchObject({
      operation: 'plans.watch',
      body: { path: resolve(h.deps().cwd(), '.aidocs/plans/x.md'), clear: true },
    })
    for (const argv of [
      ['plans', 'watch', '--path', 'x.md', '--notify-session', 's1'],
      ['plans', 'watch', '--path', 'x.md', '--notify-text', 'wake'],
      ['plans', 'watch', '--path', 'x.md'],
      ['plans', 'watch', '--path', 'x.md', '--clear', '--notify-session', 's1', '--notify-text', 'wake'],
      ['plans', 'watch', '--path', 'x.md', '--clear', '--computer', 'peer'],
      ['plans', 'watch', '--path', 'x.md', '--clear', '--notify-on-phase', 'review'],
      ['plans', 'watch', '--path', 'x.md', '--notify-on-phase', 'review'],
      ['plans', 'watch', '--path', 'x.md', '--notify-session', 's1', '--notify-text', 'wake', '--notify-on-phase', 'working'],
      ['plans', 'watch', '--path', 'x.md', '--notify-session', 's1', '--notify-text', 'wake', '--notify-on-phase', ''],
    ]) {
      const bad = new CliHarness()
      expect(await new AppClientCli(argv, bad.deps()).run()).toBe(2)
      expect(bad.discoveries).toBe(0)
    }

    const withPhases = new CliHarness()
    expect(await new AppClientCli([
      'plans', 'watch', '--path', '.aidocs/plans/x.md', '--notify-session', 's1', '--notify-text', 'check',
      '--notify-on-phase', 'review, waiting, blocked, review',
    ], withPhases.deps()).run()).toBe(0)
    expect(withPhases.client.requests.at(-1)).toMatchObject({
      operation: 'plans.watch',
      operationId: expect.any(String),
      body: {
        path: resolve(withPhases.deps().cwd(), '.aidocs/plans/x.md'),
        sessionId: 's1',
        text: 'check',
        onPhases: ['review', 'waiting', 'blocked'],
      },
    })

    // A 3.28 controller has plans.watch without onPhases in its inputSchema: refuse with unavailable (exit 6).
    const oldSchema = new CliHarness()
    oldSchema.client.omitPlanWatchOnPhases = true
    expect(await new AppClientCli([
      'plans', 'watch', '--path', '.aidocs/plans/x.md', '--notify-session', 's1', '--notify-text', 'check',
      '--notify-on-phase', 'review',
    ], oldSchema.deps()).run()).toBe(6)
    expect(oldSchema.client.requests.some((request) => String(request.operation) === 'plans.watch')).toBe(false)
    expect(oldSchema.parsedOutput()).toMatchObject({
      error: { code: 'unavailable', detail: expect.stringContaining('--notify-on-phase needs plans.watch.onPhases') },
    })

    // The same older controller still accepts plans watch without --notify-on-phase.
    const oldWithoutFlag = new CliHarness()
    oldWithoutFlag.client.omitPlanWatchOnPhases = true
    expect(await new AppClientCli([
      'plans', 'watch', '--path', '.aidocs/plans/x.md', '--notify-session', 's1', '--notify-text', 'check',
    ], oldWithoutFlag.deps()).run()).toBe(0)
    expect(oldWithoutFlag.client.requests.at(-1)).toMatchObject({
      operation: 'plans.watch',
      body: { path: resolve(oldWithoutFlag.deps().cwd(), '.aidocs/plans/x.md'), sessionId: 's1', text: 'check' },
    })

    // A pre-3.28 controller lacking plans.watch altogether also refuses --notify-on-phase with unavailable (exit 6).
    const preWatch = new CliHarness()
    preWatch.client.missingOperations = ['plans.watch']
    expect(await new AppClientCli([
      'plans', 'watch', '--path', '.aidocs/plans/x.md', '--notify-session', 's1', '--notify-text', 'check',
      '--notify-on-phase', 'review',
    ], preWatch.deps()).run()).toBe(6)
    expect(preWatch.client.requests.some((request) => String(request.operation) === 'plans.watch')).toBe(false)
    expect(preWatch.parsedOutput()).toMatchObject({
      error: { code: 'unavailable', detail: expect.stringContaining('--notify-on-phase needs plans.watch.onPhases') },
    })
  })

  it('parses repeated --ticket values on plans open and rejects malformed tickets or duplicated non-repeatable options', async () => {
    const h = new CliHarness()
    expect(await new AppClientCli([
      'plans', 'open', '--path', '.aidocs/plans/x.md', '--title', 'H1', '--items', 'U1,U2',
      '--ticket', 'ai/Plugins#21=U1', '--ticket', 'ai/Plugins#22=U1,U2',
    ], h.deps()).run()).toBe(0)
    expect(h.client.requests.at(-1)).toMatchObject({
      operation: 'plans.open',
      body: {
        items: ['U1', 'U2'],
        tickets: [
          { ref: 'ai/Plugins#21', items: ['U1'] },
          { ref: 'ai/Plugins#22', items: ['U1', 'U2'] },
        ],
      },
    })
    for (const argv of [
      ['plans', 'open', '--path', 'x.md', '--title', 'H1', '--ticket', 'ai/Plugins#21'],
      ['plans', 'open', '--path', 'x.md', '--title', 'H1', '--ticket', '=U1'],
      ['plans', 'open', '--path', 'x.md', '--title', 'H1', '--ticket', 'ai/Plugins#21='],
      ['plans', 'open', '--path', 'x.md', '--title', 'H1', '--title', 'H2'],
    ]) {
      const bad = new CliHarness()
      expect(await new AppClientCli(argv, bad.deps()).run()).toBe(2)
      expect(bad.discoveries).toBe(0)
    }
  })

  it('records the calling session as parentSessionId on plans open (wt and wc) and tickets open when JAMAT_V3_SESSION_ID is set', async () => {
    const inside = new CliHarness()
    inside.env.JAMAT_V3_SESSION_ID = 'session-177'
    expect(await new AppClientCli([
      'plans', 'open', '--path', '.aidocs/plans/x.md', '--title', 'WT pass', '--mode', 'wt',
    ], inside.deps()).run()).toBe(0)
    const wtReq = inside.client.requests.find((request) => String(request.operation) === 'plans.open')
    expect(wtReq?.body).toMatchObject({ isolation: 'wt', parentSessionId: 'session-177' })
    expect(wtReq?.body).not.toHaveProperty('caller')

    expect(await new AppClientCli([
      'plans', 'open', '--path', '.aidocs/plans/x.md', '--title', 'WC pass', '--mode', 'wc', '--exclude-self',
    ], inside.deps()).run()).toBe(0)
    expect(inside.client.requests.at(-1)?.body).toMatchObject({ isolation: 'wc', caller: 'session-177', parentSessionId: 'session-177' })

    expect(await new AppClientCli([
      'tickets', 'open', '--url', 'https://svntea.test/applications/Jamat/issues/141',
    ], inside.deps()).run()).toBe(0)
    expect(inside.client.requests.at(-1)?.body).toMatchObject({
      url: 'https://svntea.test/applications/Jamat/issues/141',
      parentSessionId: 'session-177',
      wake: { sessionId: 'session-177' },
    })

    // --no-wake sends wake: false while keeping parentSessionId.
    expect(await new AppClientCli([
      'tickets', 'open', '--url', 'https://svntea.test/applications/Jamat/issues/141', '--no-wake',
    ], inside.deps()).run()).toBe(0)
    expect(inside.client.requests.at(-1)?.body).toMatchObject({
      url: 'https://svntea.test/applications/Jamat/issues/141',
      parentSessionId: 'session-177',
      wake: false,
    })

    // Older controller without tickets.open.wake: omit wake from request and report no wake registered in the answer.
    const oldController = new CliHarness()
    oldController.env.JAMAT_V3_SESSION_ID = 'session-177'
    oldController.client.omitTicketOpenWake = true
    expect(await new AppClientCli([
      'tickets', 'open', '--url', 'https://svntea.test/applications/Jamat/issues/141',
    ], oldController.deps()).run()).toBe(0)
    expect(oldController.client.requests.at(-1)?.body).not.toHaveProperty('wake')
    expect(oldController.parsedOutput()).toMatchObject({
      ok: true,
      value: { wake: { registered: false, reason: expect.stringContaining('does not support ticket open wake') } },
    })

    const oldNoWake = new CliHarness()
    oldNoWake.env.JAMAT_V3_SESSION_ID = 'session-177'
    oldNoWake.client.omitTicketOpenWake = true
    expect(await new AppClientCli([
      'tickets', 'open', '--url', 'https://svntea.test/applications/Jamat/issues/141', '--no-wake',
    ], oldNoWake.deps()).run()).toBe(0)
    expect(oldNoWake.client.requests.at(-1)?.body).not.toHaveProperty('wake')
    expect(oldNoWake.parsedOutput()).toMatchObject({
      ok: true,
      value: { wake: { registered: false, reason: 'disabled by caller' } },
    })

    // tickets attempts reads without operationId and refuses missing --url before discovery.
    const attemptsHarness = new CliHarness()
    expect(await new AppClientCli([
      'tickets', 'attempts', '--url', 'https://svntea.test/applications/Jamat/issues/141',
    ], attemptsHarness.deps()).run()).toBe(0)
    expect(attemptsHarness.client.requests.at(-1)).toMatchObject({
      operation: 'tickets.attempts',
      body: { url: 'https://svntea.test/applications/Jamat/issues/141' },
    })
    expect(attemptsHarness.client.requests.at(-1)?.operationId).toBeUndefined()
    const missingUrl = new CliHarness()
    expect(await new AppClientCli(['tickets', 'attempts'], missingUrl.deps()).run()).toBe(2)
    expect(missingUrl.discoveries).toBe(0)

    const outside = new CliHarness()
    expect(await new AppClientCli([
      'plans', 'open', '--path', '.aidocs/plans/x.md', '--title', 'Outside', '--mode', 'wt',
    ], outside.deps()).run()).toBe(0)
    expect(outside.client.requests.at(-1)?.body).not.toHaveProperty('parentSessionId')
    expect(await new AppClientCli([
      'tickets', 'open', '--url', 'https://svntea.test/applications/Jamat/issues/141',
    ], outside.deps()).run()).toBe(0)
    expect(outside.client.requests.at(-1)?.body).not.toHaveProperty('parentSessionId')
    expect(outside.client.requests.at(-1)?.body).not.toHaveProperty('wake')

    const explicit = new CliHarness()
    expect(await new AppClientCli([
      'plans', 'open', '--path', '.aidocs/plans/x.md', '--title', 'Explicit', '--parent-session', 'session-999',
    ], explicit.deps()).run()).toBe(0)
    expect(explicit.client.requests.at(-1)?.body).toMatchObject({ parentSessionId: 'session-999' })
  })

  it('sends sessions helper-done in normal and isolated (JAMAT_V3_CONFIG_DIR) instances and enforces helper session identity', async () => {
    const normal = new CliHarness()
    normal.env.JAMAT_V3_SESSION_ID = 'helper-1'
    normal.env.JAMAT_V3_SESSION_CONTROLLER = 'identity-normal'
    normal.env.JAMAT_V3_SESSION_CHANNEL = 'development'
    expect(await new AppClientCli([
      'sessions', 'helper-done', '--session-id', 'session-001', '--action-id', 'act-1', '--wait-at', '500',
      '--cause', 'lint failed', '--changed', 'src/a.ts', '--next-press', 'Run checks again', '--avoidance', 'nothing',
    ], normal.deps()).run()).toBe(0)
    expect(normal.client.requests.at(-1)).toMatchObject({
      operation: 'sessions.reportWaitHelper',
      body: {
        session: { kind: 'sessionId', sessionId: 'session-001' },
        helperSessionId: 'helper-1',
        actionId: 'act-1',
        waitAt: 500,
        cause: 'lint failed',
        changed: 'src/a.ts',
        nextPress: 'Run checks again',
        avoidance: 'nothing',
      },
    })

    // Isolated instance with JAMAT_V3_CONFIG_DIR set: works cleanly without --config-identity conflict.
    const configRoot = mkdtempSync(join(tmpdir(), 'jamat-cli-isolated-helper-'))
    try {
      ConfigIdentityStore.loadOrCreate(configRoot, 'development')
      const isolated = new CliHarness()
      const isolatedEnv = { JAMAT_V3_CONFIG_DIR: configRoot, JAMAT_V3_SESSION_ID: 'helper-iso' }
      expect(await new AppClientCli([
        'sessions', 'helper-done', '--session-id', 'session-001', '--action-id', 'act-2', '--wait-at', '600',
        '--cause', 'missing dep', '--changed', 'installed dep', '--next-press', 'Retry', '--avoidance', 'nothing',
      ], { ...isolated.deps(), env: isolatedEnv, loadConfig: (args) => AppConfig.load(args, isolatedEnv) }).run()).toBe(0)
      expect(isolated.client.requests.at(-1)).toMatchObject({
        operation: 'sessions.reportWaitHelper',
        body: { helperSessionId: 'helper-iso', actionId: 'act-2', waitAt: 600 },
      })
    } finally {
      rmSync(configRoot, { recursive: true, force: true })
    }

    // Conflicting --helper-session-id inside another session is refused before discovery.
    const spoofed = new CliHarness()
    spoofed.env.JAMAT_V3_SESSION_ID = 'other-session'
    expect(await new AppClientCli([
      'sessions', 'helper-done', '--session-id', 'session-001', '--helper-session-id', 'helper-1',
      '--action-id', 'act-1', '--wait-at', '500', '--cause', 'c', '--changed', 'x', '--next-press', 'p', '--avoidance', 'a',
    ], spoofed.deps()).run()).toBe(2)
    expect(spoofed.discoveries).toBe(0)
  })
})

describe('sessions wait / waits / unwait', () => {
  it('registers ticket, session, svn-rev, plan, and timer waits with --self, resolves relative paths, and emits JSON', async () => {
    const ticket = new CliHarness()
    ticket.env.JAMAT_V3_SESSION_ID = 'self-1'
    expect(await new AppClientCli([
      'sessions', 'wait', '--self', '--on-ticket', 'https://tracker.example/org/repo/issues/2', '--note', 're-run build',
    ], ticket.deps()).run()).toBe(0)
    expect(ticket.client.requests.at(-1)).toMatchObject({
      operation: 'sessions.wait',
      operationId: expect.any(String),
      body: {
        sessionId: 'self-1',
        trigger: { kind: 'ticket', url: 'https://tracker.example/org/repo/issues/2' },
        note: 're-run build',
      },
    })

    const session = new CliHarness()
    expect(await new AppClientCli([
      'sessions', 'wait', '--session-id', 'blocked-1', '--on-session', 'fix-2', '--on-end', '--on-state', 'blocked,completed',
    ], session.deps()).run()).toBe(0)
    expect(session.client.requests.at(-1)).toMatchObject({
      operation: 'sessions.wait',
      body: {
        sessionId: 'blocked-1',
        trigger: { kind: 'session', watchedSessionId: 'fix-2', onEnd: true, onStates: ['blocked', 'completed'] },
      },
    })

    // Relative --on-svn-rev resolves against CLI cwd; --after parses numeric revision
    const svn = new CliHarness()
    svn.env.JAMAT_V3_SESSION_ID = 'self-1'
    expect(await new AppClientCli([
      'sessions', 'wait', '--self', '--on-svn-rev', 'sub/dir', '--after', '2730',
    ], svn.deps()).run()).toBe(0)
    expect(svn.client.requests.at(-1)).toMatchObject({
      operation: 'sessions.wait',
      body: {
        sessionId: 'self-1',
        trigger: { kind: 'svn-rev', target: resolve(svn.deps().cwd(), 'sub/dir'), afterRevision: 2730 },
      },
    })

    // Remote URL on --on-svn-rev stays untouched
    const svnRemote = new CliHarness()
    svnRemote.env.JAMAT_V3_SESSION_ID = 'self-1'
    expect(await new AppClientCli([
      'sessions', 'wait', '--self', '--on-svn-rev', 'http://svn.local/svn/repo/Project',
    ], svnRemote.deps()).run()).toBe(0)
    expect(svnRemote.client.requests.at(-1)).toMatchObject({
      operation: 'sessions.wait',
      body: {
        sessionId: 'self-1',
        trigger: { kind: 'svn-rev', target: 'http://svn.local/svn/repo/Project' },
      },
    })

    // Relative --on-plan resolves against CLI cwd
    const plan = new CliHarness()
    plan.env.JAMAT_V3_SESSION_ID = 'self-1'
    expect(await new AppClientCli([
      'sessions', 'wait', '--self', '--on-plan', '.aidocs/plans/p.md', '--items', 'U1,U2',
    ], plan.deps()).run()).toBe(0)
    expect(plan.client.requests.at(-1)).toMatchObject({
      operation: 'sessions.wait',
      body: {
        sessionId: 'self-1',
        trigger: { kind: 'plan', path: resolve(plan.deps().cwd(), '.aidocs/plans/p.md'), items: ['U1', 'U2'] },
      },
    })

    // Timer --after duration vs --every + --max-attempts vs --at ISO
    const timerAfter = new CliHarness()
    timerAfter.env.JAMAT_V3_SESSION_ID = 'self-1'
    expect(await new AppClientCli(['sessions', 'wait', '--self', '--after', '15m'], timerAfter.deps()).run()).toBe(0)
    expect(timerAfter.client.requests.at(-1)).toMatchObject({
      operation: 'sessions.wait',
      body: { sessionId: 'self-1', trigger: { kind: 'timer', mode: 'after', afterMs: 15 * 60_000 } },
    })

    const timerEvery = new CliHarness()
    timerEvery.env.JAMAT_V3_SESSION_ID = 'self-1'
    expect(await new AppClientCli([
      'sessions', 'wait', '--self', '--every', '30m', '--max-attempts', '12',
    ], timerEvery.deps()).run()).toBe(0)
    expect(timerEvery.client.requests.at(-1)).toMatchObject({
      operation: 'sessions.wait',
      body: { sessionId: 'self-1', trigger: { kind: 'timer', mode: 'every', everyMs: 30 * 60_000, maxAttempts: 12 } },
    })

    const timerAt = new CliHarness()
    timerAt.env.JAMAT_V3_SESSION_ID = 'self-1'
    expect(await new AppClientCli([
      'sessions', 'wait', '--self', '--at', '2099-01-01T10:00:00Z',
    ], timerAt.deps()).run()).toBe(0)
    expect(timerAt.client.requests.at(-1)).toMatchObject({
      operation: 'sessions.wait',
      body: { sessionId: 'self-1', trigger: { kind: 'timer', mode: 'at', at: Date.parse('2099-01-01T10:00:00Z') } },
    })
  })

  it('lists waits and cancels one or all waits with --self', async () => {
    const listSelf = new CliHarness()
    listSelf.env.JAMAT_V3_SESSION_ID = 'self-1'
    expect(await new AppClientCli(['sessions', 'waits', '--self'], listSelf.deps()).run()).toBe(0)
    expect(listSelf.client.requests.at(-1)).toMatchObject({
      operation: 'sessions.waits',
      body: { sessionId: 'self-1' },
    })
    expect(listSelf.client.requests.at(-1)?.operationId).toBeUndefined()

    const listAll = new CliHarness()
    expect(await new AppClientCli(['sessions', 'waits'], listAll.deps()).run()).toBe(0)
    expect(listAll.client.requests.at(-1)).toMatchObject({
      operation: 'sessions.waits',
      body: {},
    })

    const unwaitAll = new CliHarness()
    unwaitAll.env.JAMAT_V3_SESSION_ID = 'self-1'
    expect(await new AppClientCli(['sessions', 'unwait', '--self', '--all'], unwaitAll.deps()).run()).toBe(0)
    expect(unwaitAll.client.requests.at(-1)).toMatchObject({
      operation: 'sessions.unwait',
      operationId: expect.any(String),
      body: { sessionId: 'self-1', all: true },
    })

    const unwaitOne = new CliHarness()
    unwaitOne.env.JAMAT_V3_SESSION_ID = 'self-1'
    expect(await new AppClientCli(['sessions', 'unwait', '--self', '--id', 'w-1'], unwaitOne.deps()).run()).toBe(0)
    expect(unwaitOne.client.requests.at(-1)).toMatchObject({
      operation: 'sessions.unwait',
      body: { sessionId: 'self-1', id: 'w-1' },
    })
  })

  it('rejects invalid triggers, --every below 5m, past --at, bad unwait pairs, and --computer before discovery', async () => {
    const cases: string[][] = [
      ['sessions', 'wait', '--self'],
      ['sessions', 'wait', '--self', '--on-ticket', 'https://t/1', '--after', '10m'],
      ['sessions', 'wait', '--self', '--on-session', 's2'],
      ['sessions', 'wait', '--self', '--every', '4m'],
      ['sessions', 'wait', '--self', '--at', '09:30'],
      ['sessions', 'wait', '--self', '--at', '2020-01-01T00:00:00Z'],
      ['sessions', 'wait', '--self', '--after', '10m', '--every', '10m'],
      ['sessions', 'wait', '--self', '--on-svn-rev', '.', '--after', '15m'],
      ['sessions', 'wait', '--self', '--on-ticket', 'https://t/1', '--computer', 'peer'],
      ['sessions', 'waits', '--self', '--computer', 'peer'],
      ['sessions', 'unwait', '--self', '--all', '--computer', 'peer'],
      ['sessions', 'unwait', '--self'],
      ['sessions', 'unwait', '--self', '--all', '--id', 'w-1'],
    ]
    for (const argv of cases) {
      const refused = new CliHarness()
      refused.env.JAMAT_V3_SESSION_ID = 'self-1'
      expect(await new AppClientCli(argv, refused.deps()).run(), argv.join(' ')).toBe(2)
      expect(refused.discoveries, argv.join(' ')).toBe(0)
      expect(refused.parsedOutput()).toMatchObject({ ok: false, error: { code: 'invalid-request' } })
    }
  })

  it('shows clean help flag tables for sessions wait, waits, and unwait without --computer', async () => {
    for (const sub of ['wait', 'waits', 'unwait']) {
      const h = new CliHarness()
      expect(await new AppClientCli(['sessions', sub, '--help'], h.deps()).run()).toBe(0)
      const parsed = h.parsedOutput() as { ok: boolean; value: { commands: { command: string; options: string[]; flags: string[] }[] } }
      expect(parsed.ok).toBe(true)
      const entry = parsed.value.commands.find((c) => c.command === `sessions ${sub}`)
      expect(entry).toBeDefined()
      expect(entry!.options).not.toContain('--computer')
    }
  })
})
