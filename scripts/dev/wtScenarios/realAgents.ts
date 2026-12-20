/**
 * Opt-in real-agent worktree scenario tests (`level: 'R'` and `'U+R'`, D5 / U49).
 * Refused by `wt-scenarios.ts` unless `--real-agents` is passed; never selected by `next` without `--level R`.
 * Follows `docs/architecture/worktree-e2e-coverage.md` ("`~/.gemini` isolation during real `agy` probes")
 * and `scripts/dev/probe-worktree-agents.ts`: isolated Jamat state, `JAMAT_V3_SKIP_SKILL_LINKS=1`,
 * no account switches/clears, no forking of user conversations, and immediate stop on quota limits.
 */
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, parse as parsePath, resolve } from 'node:path'

import { RemoteControlInstanceStore } from '../../../app-orchestrator/app/remoteControl/remoteControlInstanceStore.js'
import { RemoteControlServer } from '../../../app-orchestrator/app/remoteControl/remoteControlServer.js'
import { AgentTaskResults } from '../../../lib-orchestrator/agentTasks/agentTaskResults.js'
import { AgentTasks, AgentTaskStore } from '../../../lib-orchestrator/agentTasks/agentTasks.js'
import type { AgentTaskAgentId, AgentTaskEvent, AgentTaskSpec } from '../../../lib-orchestrator/agentTasks/agentTasksApi.types.js'
import { AgentTaskTools } from '../../../lib-orchestrator/agentTasks/agentTaskTools.js'
import { BuiltInDriversView, DriverRegister } from '../../../lib-orchestrator/agentTasks/builtInDriversView.js'
import { JamatTools } from '../../../lib-orchestrator/agentTasks/jamatTools.js'
import { AgentSettings } from '../../../lib-orchestrator/clientApi/agentSettings.js'
import { RemoteControl, type RemoteControlDeps, type RemoteControlSessionsPort } from '../../../lib-orchestrator/remoteControl/remoteControl.js'
import type { RemoteControlSystemIdentity } from '../../../lib-orchestrator/remoteControl/remoteControlApi.types.js'
import { RemoteControlInstanceRegistry } from '../../../lib-orchestrator/remoteControl/remoteControlInstanceRegistry.js'
import { SessionSteps } from '../../../lib-orchestrator/sessionManager/lifecycle/sessionSteps.js'
import { WorkerHandoffs } from '../../../lib-orchestrator/sessionManager/notifies/workerHandoffs.js'
import type { SessionRecord } from '../../../lib-orchestrator/sessionManager/records/sessionRecord.types.js'
import { SessionRecordsStore } from '../../../lib-orchestrator/sessionManager/records/sessionRecordsStore.js'
import { RunTools } from '../../../lib-orchestrator/sessionManager/runToolsView.js'
import { CommandTrustStore } from '../../../lib-orchestrator/sessionManager/scripts/commandTrustStore.js'
import { ScriptLogStore } from '../../../lib-orchestrator/sessionManager/scripts/scriptLogStore.js'
import { SessionScriptsManager } from '../../../lib-orchestrator/sessionManager/scripts/sessionScriptsManager.js'
import type { SessionsOpResult, SessionsSnapshot } from '../../../lib-orchestrator/sessionManager/sessionManagerApi.types.js'
import { SessionWorkflows } from '../../../lib-orchestrator/sessionManager/worktreeSessionRuntime.js'
import { AntigravityConfigHome } from '../../../lib-orchestrator/shared/antigravityConfigHome.js'
import { ClientStatePaths } from '../../../lib-orchestrator/shared/clientStatePaths.js'
import { ConfigIdentityStore } from '../../../lib-orchestrator/shared/configIdentityStore.js'
import { ErrorText } from '../../../lib-orchestrator/shared/errorText.js'
import { SvnConflictResolutions } from '../../../lib-orchestrator/svn/svnConflictResolutions.js'
import { SvnInvoker } from '../../../lib-orchestrator/svn/svnInvoker.js'
import { SvnWorktreeManager } from '../../../lib-orchestrator/svn/svnWorktreeManager.js'
import { SvnStepRunner } from '../../../lib-orchestrator/worktrees/svnStepRunner.js'
import { WorktreeAgentTasks, type WorktreeAgentTaskChoice } from '../../../lib-orchestrator/worktrees/worktreeAgentTasks.js'
import { SvnConflictFlow, SvnResolverLauncher } from '../../../lib-orchestrator/worktrees/worktreeConflicts.js'
import { FinishDriver, FinishProjection, type SvnActionFlowDeps, SvnRevisionLabels, SyncStep } from '../../../lib-orchestrator/worktrees/worktreeFinish.js'
import { MainCopyUpdate } from '../../../lib-orchestrator/worktrees/worktreeLanding.js'
import { WorktreeLease } from '../../../lib-orchestrator/worktrees/worktreeLease.js'
import { WorktreeLifecycle } from '../../../lib-orchestrator/worktrees/worktreeLifecycle.js'
import { SvnWorktreeRemoval } from '../../../lib-orchestrator/worktrees/worktreeRemoval.js'
import { WorktreeResultsStore } from '../../../lib-orchestrator/worktrees/worktreeResults.js'
import { WorktreeSvnCommands } from '../../../lib-orchestrator/worktrees/worktreeSvnCommands.js'
import { RemoteUiScenarios } from '../../smoke/remoteUiScenarios.js'
import { FakeClock, SvnFixtureRepository, WtScenarioHarness } from '../../smoke/svnWorktreeHarness.js'
import type { WtScenarioContext, WtScenarioTest } from '../wtScenarioRegistry.js'
import { CardReader } from './cardReader.js'
import { WtClientHarness } from './clientHarness.js'
import { WtSetupHarness } from './setupHarness.js'
import { StateSeed } from './stateSeed.js'

interface RecordedPermission {
  readonly requestId: string
  readonly tool: string
  readonly summary: string
}

class RealAgentBinary {
  static detect(command: 'claude' | 'agy'): { binary: string; version: string } {
    const locator = process.platform === 'win32' ? 'where.exe' : 'which'
    const located = spawnSync(locator, [command], { encoding: 'utf8', windowsHide: true })
    const binary = located.status === 0
      ? (located.stdout.split(/\r?\n/).map((line) => line.trim()).find((line) => line.length > 0) ?? command)
      : command
    const probed = spawnSync(binary, ['--version'], {
      encoding: 'utf8',
      windowsHide: true,
      shell: process.platform === 'win32' && /\.(cmd|bat)$/i.test(binary),
    })
    const version = probed.status === 0
      ? (probed.stdout.split(/\r?\n/).map((line) => line.trim()).find((line) => line.length > 0) ?? 'unknown')
      : 'unknown'
    return { binary, version }
  }

  static agySameDriveRoot(): string {
    const storeRoot = parsePath(AntigravityConfigHome.resolve()).root.toLowerCase()
    const tempDir = tmpdir()
    const base = parsePath(tempDir).root.toLowerCase() === storeRoot
      ? tempDir
      : join(process.env.LOCALAPPDATA ?? homedir(), 'Temp')
    mkdirSync(base, { recursive: true })
    return mkdtempSync(join(base, 'jamat-wt-agy-'))
  }
}

class RealAgentHarness {
  private static readonly channelConst = 'development'
  private static readonly timeoutMsConst = 4 * 60_000
  private static readonly pollMsConst = 250
  private static readonly exitWaitMsConst = 10_000
  private static readonly repoRootConst = resolve(import.meta.dirname, '..', '..', '..')

  readonly root: string
  readonly stateDir: string
  readonly svn: SvnInvoker
  readonly records: SessionRecordsStore
  readonly logs: ScriptLogStore
  readonly results: WorktreeResultsStore
  readonly tasks: AgentTasks
  readonly driver: FinishDriver
  readonly update: MainCopyUpdate
  readonly conflictDecideCalls: Array<{ path: string; option: string }> = []

  private readonly configIdentity: string
  private readonly env: NodeJS.ProcessEnv
  private readonly previousEnv: Partial<Record<string, string>>
  private readonly register: DriverRegister
  private readonly drivers: ReturnType<typeof BuiltInDriversView.create>
  private readonly control: RemoteControlServer
  private readonly activeAgentId: AgentTaskAgentId
  private readonly detached: Promise<void>[] = []
  private readonly failures: string[] = []
  private readonly taskToParent = new Map<string, { sessionId: string; role: 'merger' | 'resolver' }>()
  private readonly specsByTask = new Map<string, AgentTaskSpec>()
  private readonly eventsByTask = new Map<string, AgentTaskEvent[]>()
  private readonly permissionsByTask = new Map<string, RecordedPermission[]>()
  private readonly handledRequests = new Set<string>()
  private readonly log: (line: string) => void
  private minted = 0
  private quotaError: string | null = null

  private constructor(
    root: string,
    agentId: AgentTaskAgentId,
    records: SessionRecordsStore,
    log: (line: string) => void,
  ) {
    this.root = root
    this.activeAgentId = agentId
    this.records = records
    this.log = log
    this.stateDir = join(root, 'state')
    const configDir = join(root, 'config')
    mkdirSync(this.stateDir, { recursive: true })
    mkdirSync(configDir, { recursive: true })

    // Isolate Jamat state and skip skill links; keep Claude/Antigravity user login directories untouched.
    const savedKeys = [
      'JAMAT_V3_LOCAL_STATE_DIR',
      'JAMAT_V3_HOST_STATE_DIR',
      'JAMAT_V3_CONFIG_DIR',
      'JAMAT_V3_RUNTIME_CHANNEL',
      'JAMAT_V3_SKIP_SKILL_LINKS',
      'JAMAT_V3_GEMINI_DIR',
    ] as const
    this.previousEnv = Object.fromEntries(savedKeys.map((key) => [key, process.env[key]]))
    this.env = {
      ...process.env,
      JAMAT_V3_LOCAL_STATE_DIR: this.stateDir,
      JAMAT_V3_HOST_STATE_DIR: join(this.stateDir, 'host'),
      JAMAT_V3_CONFIG_DIR: configDir,
      JAMAT_V3_RUNTIME_CHANNEL: RealAgentHarness.channelConst,
      JAMAT_V3_SKIP_SKILL_LINKS: '1',
    }
    delete this.env.JAMAT_V3_GEMINI_DIR
    process.env.JAMAT_V3_LOCAL_STATE_DIR = this.stateDir
    process.env.JAMAT_V3_HOST_STATE_DIR = join(this.stateDir, 'host')
    process.env.JAMAT_V3_CONFIG_DIR = configDir
    process.env.JAMAT_V3_RUNTIME_CHANNEL = RealAgentHarness.channelConst
    process.env.JAMAT_V3_SKIP_SKILL_LINKS = '1'
    delete process.env.JAMAT_V3_GEMINI_DIR

    this.configIdentity = ConfigIdentityStore.loadOrCreate(configDir, RealAgentHarness.channelConst).configIdentity
    const report = (message: string): void => { this.log(`[real-agent] ${message}`) }
    const taskState = join(this.stateDir, 'agent-tasks')
    this.register = BuiltInDriversView.register(taskState, report)
    const taskResults = new AgentTaskResults()
    WorktreeAgentTasks.registerResults(taskResults)
    const runTools = new RunTools({ resourcesRoot: null, applicationRoot: RealAgentHarness.repoRootConst, environment: this.env })
    const instance = { configIdentity: this.configIdentity, channel: RealAgentHarness.channelConst } as const

    this.drivers = BuiltInDriversView.create({
      register: this.register,
      environment: this.env,
      directory: taskState,
      antigravityStore: () => AntigravityConfigHome.resolve(),
      node: () => runTools.node(),
      report,
    })
    this.tasks = new AgentTasks({
      drivers: this.drivers,
      results: taskResults,
      store: new AgentTaskStore(taskState, report),
      jamatMcp: (task) => {
        const tool = runTools.jamatMcp()
        return tool.ok ? { ok: true, launch: JamatTools.launchOf(task, { tool, instance, environment: this.env }) } : tool
      },
      onChanged: (taskId) => this.onTaskChanged(taskId),
      report,
    })

    this.svn = new SvnInvoker()
    this.logs = new ScriptLogStore(join(this.stateDir, 'script-logs'))
    this.results = new WorktreeResultsStore(join(this.stateDir, 'results'), { now: () => Date.now(), logs: this.logs, report })
    const steps = new SessionSteps({ changed: () => undefined, now: () => Date.now() })
    const lease = new WorktreeLease('real-agent', () => [])
    const commands = new WorktreeSvnCommands(this.svn, lease, async () => 'stop')
    const manager = new SvnWorktreeManager(commands)
    const removal = new SvnWorktreeRemoval({ records: this.records, skillRoots: [], svn: manager, onQueue: (work) => work(), changed: () => undefined, steps })
    const unavailable = async (): Promise<never> => { throw new Error('RealAgentHarness does not use AppHost') }
    const scripts = new SessionScriptsManager({
      records: this.records, logs: this.logs,
      host: { runtimeInspect: unavailable, runtimeRemove: unavailable, runtimeStop: unavailable },
      onCollapsed: () => {}, report, now: () => Date.now(),
    })

    const deps: SvnActionFlowDeps = {
      runner: new SvnStepRunner({ records: this.records, scripts, lease, svn: commands, now: () => Date.now(), newId: () => `ra-run-${++this.minted}`, changed: () => {} }),
      logs: this.logs,
      records: this.records,
      svn: manager,
      labels: new SvnRevisionLabels(manager),
      removal,
      resolver: {
        briefs: this.logs,
        withMarkers: (rootPath, paths) => SvnResolverLauncher.markersIn(rootPath, paths),
        cli: () => {
          const cli = runTools.agentCli()
          return cli.ok ? { ok: true as const, command: cli.command } : { ok: true as const, command: 'jamat-v3' }
        },
        instance,
      },
      resolutions: new SvnConflictResolutions({
        svn: commands,
        afterFilesChanged: (rootPath) => commands.accept(rootPath),
        markersIn: (rootPath, paths) => SvnResolverLauncher.markersIn(rootPath, paths),
        now: () => Date.now(),
      }),
      results: this.results,
      startRun: (spec, runId) => this.startAgentTask(spec, runId),
      taskChoice: async () => this.choiceOf(),
      taskRunOf: (runId) => WorktreeAgentTasks.runOf(this.tasks.info(runId)),
      stopRun: async (runId) => { await this.tasks.command(runId, { kind: 'cancel' }, 'cli'); return true },
      ended: () => undefined,
      landedDue: () => undefined,
      proposalsSpent: () => undefined,
      detach: (work, what) => {
        this.detached.push(work.then(() => undefined, (error: unknown) => { this.failures.push(`${what}: ${ErrorText.of(error)}`) }))
      },
      changed: () => undefined,
      steps,
      runs: { launch: async () => ({ ok: true, value: undefined }) },
      checks: { declaredAfter: async () => ({ ok: true, steps: [] }) },
      stop: async (id) => {
        await this.records.update(id, (record) => ({ ...record, life: 'ended', exitReason: 'stopped', endedAt: Date.now() }))
        return { ok: true, value: undefined }
      },
      report,
      newId: () => `ra-${++this.minted}`,
      now: () => Date.now(),
    }

    const conflicts = new SvnConflictFlow({
      svn: manager, briefs: this.logs, handover: this.results, resolutions: deps.resolutions,
      savedDirectoryOf: (id) => this.results.savedDirectoryOf(id), withMarkers: deps.resolver.withMarkers, now: deps.now,
    })
    const handoffs = new WorkerHandoffs(() => this.records, (_record, args) => WorkerHandoffs.lineOf('jamat-v3', [], args, 'posix'))
    const sync = new SyncStep({
      records: this.records, svn: manager, runner: deps.runner, commands, conflicts, handoffs,
      ready: { current: async () => true }, busyReason: () => null, reading: async () => {},
      terminals: { inhibit: async () => ({ release: () => {} }), pendingInput: async () => 0 }, changed: () => {},
    })
    this.update = new MainCopyUpdate({ ...deps, lease, commands })
    this.driver = new FinishDriver({
      ...deps,
      commands, sync, update: this.update, handoffs,
      idle: () => true, busyReason: () => null, reading: async () => {},
      terminals: { inhibit: async () => ({ release: () => {} }), pendingInput: async () => 0 },
      awaitExit: async () => true, awaitEnded: async () => true, liveness: async () => {},
    })

    const tools = new AgentTaskTools({
      tasks: this.tasks,
      decisions: {
        conflictDecide: async (task, input) => {
          this.conflictDecideCalls.push({ path: input.path, option: input.option })
          const parentId = task.spec.link.parentSessionId
          if (parentId === null) return { ok: false, detail: 'The agent task has no parent session' }
          const resolved = await this.driver.resolveConflict(parentId, {
            path: input.path,
            ...input.kind === undefined ? {} : { kind: input.kind },
            option: input.option,
            confirm: false,
            requestedBy: 'cli',
            by: 'merger',
            mergerRunId: task.taskId,
          })
          if (!resolved.ok) return { ok: false, detail: resolved.detail }
          const entry = this.records.get(parentId)?.worktreeLifecycle?.syncConflictSet?.entries.find((candidate) => candidate.path === input.path
            && (input.kind === undefined || candidate.kind === input.kind) && candidate.state === 'settled' && candidate.by === 'merger')
          const left = resolved.value.left
          return {
            ok: true,
            text: `${resolved.value.path} is ${resolved.value.state}; ${left} ${left === 1 ? 'path is' : 'paths are'} left`,
            overrideOptions: entry === undefined ? [] : SvnConflictFlow.overrideSidesOf(entry),
          }
        },
      },
      terminalLive: () => false,
    })

    const identity: RemoteControlSystemIdentity = {
      configIdentity: this.configIdentity,
      runtimeChannel: RealAgentHarness.channelConst,
      instanceId: `wt-real-agent-${randomUUID().slice(0, 8)}`,
      startedAt: Date.now(),
      applicationVersion: 'wt-scenario',
    }
    this.control = new RemoteControlServer({
      identity,
      control: new RemoteControl({
        ...RealAgentHarness.unusedPorts(),
        sessions: this.sessionsPort(),
        system: { identity: () => identity },
        agentTasks: {
          list: () => ({ tasks: this.tasks.list() }),
          read: (taskId, afterSeq) => this.tasks.read(taskId, afterSeq),
          command: (taskId, command, by) => this.tasks.command(taskId, command, by),
          openInTerminal: (taskId) => this.tasks.openInTerminal(taskId),
          tool: (request) => tools.call(request),
        },
        onError: report,
      }),
      terminal: RealAgentHarness.unused('terminal'),
      descriptorFile: ClientStatePaths.controlInstanceDescriptorFile(this.configIdentity, RealAgentHarness.channelConst, identity.instanceId, identity.startedAt),
      compatibilityDescriptorFile: ClientStatePaths.controlDescriptorFile(this.configIdentity, RealAgentHarness.channelConst),
      instanceStore: new RemoteControlInstanceStore(RemoteControlInstanceRegistry.fileOf(this.configIdentity, RealAgentHarness.channelConst, identity.instanceId, identity.startedAt)),
      auditFile: ClientStatePaths.controlAuditFile(this.configIdentity, RealAgentHarness.channelConst),
      onError: report,
    })
  }

  static async open(root: string, agentId: AgentTaskAgentId, log: (line: string) => void): Promise<RealAgentHarness> {
    const stateDir = join(root, 'state')
    mkdirSync(stateDir, { recursive: true })
    const records = await SessionRecordsStore.load(join(stateDir, 'sessions.json'), {
      snapshotsDirectory: join(stateDir, 'snapshots'),
      report: (message) => log(`[records] ${message}`),
    })
    const harness = new RealAgentHarness(root, agentId, records, log)
    await harness.register.sweep()
    await harness.drivers.prepare()
    await harness.control.start()
    return harness
  }

  async close(): Promise<void> {
    try {
      await this.tasks.cancelAll('quit')
      await this.tasks.flush()
      await this.waitForDriversExit()
      await this.control.stop()
    } finally {
      for (const [key, value] of Object.entries(this.previousEnv)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  }

  async createFixture(name: string, files: Record<string, string>): Promise<{ dir: string; repo: SvnFixtureRepository; main: string }> {
    const dir = join(this.root, 'repos', name)
    await mkdir(dir, { recursive: true })
    const repo = await SvnFixtureRepository.create(join(dir, 'repository'), this.svn)
    const main = join(dir, 'main')
    await repo.run(dir, ['checkout', repo.url, main])
    for (const [path, content] of Object.entries(files)) {
      await mkdir(dirname(join(main, path)), { recursive: true })
      await writeFile(join(main, path), content, 'utf8')
    }
    await repo.run(main, ['add', ...Object.keys(files)])
    await repo.run(main, ['propset', 'svn:global-ignores', '.worktrees', '.'])
    await repo.run(main, ['commit', '-m', `[Fixture] Seed ${name}`])
    await repo.run(main, ['update'])
    return { dir, repo, main }
  }

  async putWorktreeSession(
    sessionId: string,
    mainCopy: string,
    worktreePath: string,
    repoUrl: string,
    life: 'live' | 'ended' = 'ended',
  ): Promise<void> {
    const info = await this.svn.run(worktreePath, ['info', '--show-item', 'revision'])
    const baseRevision = Number(info.stdout.trim()) || 1
    const now = Date.now()
    await this.records.put({
      sessionId,
      kind: 'agent',
      title: `Scenario ${sessionId}`,
      createdAt: now,
      life,
      binding: null,
      directory: { mode: 'adHoc', path: worktreePath },
      agent: { agentId: this.activeAgentId, launchMode: 'new', accountId: 'main' },
      worktree: {
        kind: 'svn',
        mainCopy,
        worktreePath,
        slug: sessionId,
        branch: repoUrl,
        baseCommit: `r${baseRevision}`,
        repositoryUrl: repoUrl,
        repositoryRoot: mainCopy,
        baseRevision,
        agentStartedAt: now,
      },
    } as SessionRecord)
  }

  async putLandedSession(sessionId: string, mainCopy: string): Promise<void> {
    await this.records.put({
      sessionId,
      kind: 'agent',
      title: `Scenario ${sessionId}`,
      createdAt: Date.now(),
      life: 'ended',
      binding: null,
      directory: { mode: 'adHoc', path: mainCopy },
      agent: { agentId: this.activeAgentId, launchMode: 'new', accountId: 'main' },
    } as SessionRecord)
  }

  async waitForTask(taskId: string): Promise<void> {
    const timer = setTimeout(() => { void this.tasks.command(taskId, { kind: 'cancel' }, 'cli') }, RealAgentHarness.timeoutMsConst)
    let seq = 0
    const ended = this.tasks.whenEnded(taskId)
    try {
      for (let done = false; !done;) {
        done = await Promise.race([
          ended.then(() => true),
          new Promise<false>((resolvePoll) => setTimeout(() => resolvePoll(false), RealAgentHarness.pollMsConst)),
        ])
        seq = await this.captureEvents(taskId, seq)
        await this.answerPending(taskId)
      }
      await this.tasks.flush()
      await this.captureEvents(taskId, seq)
    } finally {
      clearTimeout(timer)
    }
    if (this.quotaError !== null) throw new Error(`Quota limit reached: ${this.quotaError}`)
  }

  async drain(): Promise<void> {
    for (let round = 0; round < 50; round += 1) {
      if (this.detached.length === 0) return
      await Promise.all(this.detached.splice(0))
      if (this.failures.length > 0) throw new Error(this.failures.splice(0).join('; '))
    }
    throw new Error('Real-agent workflow did not settle within 50 continuations')
  }

  eventsOf(taskId: string): readonly AgentTaskEvent[] {
    return this.eventsByTask.get(taskId) ?? []
  }

  specOf(taskId: string): AgentTaskSpec | null {
    return this.specsByTask.get(taskId) ?? null
  }

  toolsOf(taskId: string): string[] {
    const tools: string[] = []
    for (const event of this.eventsOf(taskId))
      if (event.kind === 'tool' && event.status === 'started')
        tools.push(`${event.tool}${event.summary ? `(${event.summary.slice(0, 120)})` : ''}`)
    return tools
  }

  permissionsOf(taskId: string): readonly RecordedPermission[] {
    return this.permissionsByTask.get(taskId) ?? []
  }

  registeredDrivers(): number {
    const file = join(this.stateDir, 'agent-tasks', DriverRegister.fileNameConst)
    if (!existsSync(file)) return 0
    const entries: unknown = JSON.parse(readFileSync(file, 'utf8'))
    return Array.isArray(entries) ? entries.length : 0
  }

  private choiceOf(): WorktreeAgentTaskChoice {
    return {
      capabilitiesOf: (agentId) => this.tasks.capabilitiesOf(agentId),
      effortFor: () => undefined,
      yoloFor: () => false,
      hasConversation: async () => false,
      fallbacks: async () => [{ agentId: this.activeAgentId, accountId: 'main' }],
    }
  }

  private async startAgentTask(spec: AgentTaskSpec, runId: string): Promise<SessionsOpResult<{ sessionId: string }>> {
    // Force conversation mode 'new' so a real-agent test never forks any user conversation.
    const safeSpec: AgentTaskSpec = {
      ...spec,
      agent: { agentId: this.activeAgentId, accountId: 'main' },
      conversation: { mode: 'new' },
    }
    this.specsByTask.set(runId, safeSpec)
    const parentId = safeSpec.link.parentSessionId
    if (parentId !== null) {
      const role = safeSpec.kind === 'svn-merger' ? 'merger' : 'resolver'
      this.taskToParent.set(runId, { sessionId: parentId, role })
    }
    const env = Object.fromEntries(Object.entries(this.env).filter((entry): entry is [string, string] => entry[1] !== undefined))
    const started = await this.tasks.start(safeSpec, { taskId: runId, env })
    if (!started.ok) return { ok: false, code: 'svn-failed', detail: started.detail }
    return { ok: true, value: { sessionId: started.value.taskId } }
  }

  private onTaskChanged(taskId: string): void {
    const info = this.tasks.info(taskId)
    if (info === null) return
    if (info.outcome?.kind === 'failed' && (info.outcome.error === 'usage-limit' || RealAgentHarness.isQuota(info.outcome.detail))) {
      this.quotaError = info.outcome.detail
      void this.tasks.cancelAll('consumer')
      return
    }
    if (info.outcome === null) return
    const owner = this.taskToParent.get(taskId)
    if (owner === undefined) return
    const verdict = info.outcome.kind === 'completed'
      ? { kind: 'succeeded' as const }
      : { kind: 'failed' as const, reason: info.outcome.kind === 'failed' ? info.outcome.detail : info.outcome.kind }
    if (owner.role === 'merger')
      this.detached.push(this.driver.noteVerdict(owner.sessionId, verdict).then(() => undefined, (error: unknown) => {
        this.failures.push(`merger noteVerdict: ${ErrorText.of(error)}`)
      }))
    else if (owner.role === 'resolver')
      this.detached.push(this.update.noteVerdict(owner.sessionId, verdict).then(() => undefined, (error: unknown) => {
        this.failures.push(`resolver noteVerdict: ${ErrorText.of(error)}`)
      }))
    else throw new Error(`Unknown agent task role: ${JSON.stringify(owner.role satisfies never)}`)
  }

  private async captureEvents(taskId: string, afterSeq: number): Promise<number> {
    let seq = afterSeq
    const bucket = this.eventsByTask.get(taskId) ?? []
    this.eventsByTask.set(taskId, bucket)
    for (;;) {
      const page = await this.tasks.read(taskId, seq)
      if (page === null || page.events.length === 0) return seq
      for (const event of page.events) {
        bucket.push(event)
        if (event.kind === 'state' && event.detail !== undefined && RealAgentHarness.isQuota(event.detail)) {
          this.quotaError = event.detail
          await this.tasks.cancelAll('consumer')
        }
      }
      seq = page.events.at(-1)!.seq
    }
  }

  private async answerPending(taskId: string): Promise<void> {
    const info = this.tasks.info(taskId)
    if (info === null || info.pending.length === 0) return
    const permissions = this.permissionsByTask.get(taskId) ?? []
    this.permissionsByTask.set(taskId, permissions)
    for (const request of info.pending) {
      if (this.handledRequests.has(request.requestId)) continue
      this.handledRequests.add(request.requestId)
      if (request.kind === 'permission') {
        permissions.push({ requestId: request.requestId, tool: request.tool, summary: request.summary })
        await this.tasks.command(taskId, {
          kind: 'permission',
          requestId: request.requestId,
          allow: false,
          reason: 'Finish using only allowed tools and readable directories.',
        }, 'cli')
      } else if (request.kind === 'question') {
        await this.tasks.command(taskId, {
          kind: 'answer',
          requestId: request.requestId,
          text: 'Proceed autonomously and finish with your structured result.',
        }, 'cli')
      } else throw new Error(`Unknown pending request: ${JSON.stringify(request satisfies never)}`)
    }
  }

  private sessionsPort(): RemoteControlSessionsPort {
    const base = RealAgentHarness.unused<RemoteControlSessionsPort>('sessions')
    const snapshot = (): SessionsSnapshot => ({
      revision: 1,
      reconciled: true,
      host: { presence: 'running', hostInstanceId: 'real-agent-host', hostVersion: 'test', liveCount: 0, lastStartError: null },
      categories: [],
      orphans: [],
      sessions: this.records.list().map((record) => ({
        sessionId: record.sessionId,
        kind: record.kind,
        title: record.title,
        titleParts: { number: null, name: record.title },
        tabTitle: record.title,
        project: { kind: 'none' as const },
        activity: null,
        createdAt: record.createdAt,
        life: record.life,
        directory: record.directory,
        admits: [],
      })),
    })
    return new Proxy(base, {
      get: (target, key) => {
        if (key === 'snapshot') return snapshot
        if (key === 'worktreeOf')
          return async (sessionId: string) => {
            const record = this.records.get(sessionId)
            if (record === null) return { ok: false as const, code: 'not-found' as const, detail: `Session ${sessionId} not found` }
            return {
              ok: true as const,
              value: {
                sessionId,
                worktree: null,
                worktreeView: WorktreeLifecycle.viewOf(record) ?? null,
                svnAction: null,
                workflow: SessionWorkflows.of(record, (id) => this.records.get(id)),
              },
            }
          }
        return (target as unknown as Record<PropertyKey, unknown>)[key]
      },
    })
  }

  private async waitForDriversExit(): Promise<void> {
    for (let waited = 0; this.registeredDrivers() > 0 && waited < RealAgentHarness.exitWaitMsConst; waited += RealAgentHarness.pollMsConst)
      await new Promise((resolveWait) => setTimeout(resolveWait, RealAgentHarness.pollMsConst))
  }

  private static isQuota(detail: string): boolean {
    return /usage[ _-]?limit|quota[ _-]?exceeded|rate[ _-]?limit|out of (?:usage|quota|capacity)|resource_exhausted|hit your limit/i.test(detail)
  }

  private static unusedPorts(): Omit<RemoteControlDeps, 'system' | 'agentTasks' | 'onError'> {
    return {
      projects: RealAgentHarness.unused('projects'),
      sessions: RealAgentHarness.unused('sessions'),
      host: RealAgentHarness.unused('host'),
      groups: RealAgentHarness.unused('groups'),
      tabs: RealAgentHarness.unused('tabs'),
      terminal: RealAgentHarness.unused('terminal'),
      transcript: RealAgentHarness.unused('transcript'),
      agents: RealAgentHarness.unused('agents'),
    }
  }

  private static unused<T>(name: string): T {
    return new Proxy({}, { get: (_target, key) => () => { throw new Error(`${name}.${String(key)} is not part of RealAgentHarness`) } }) as T
  }
}

async function runClaudeResolverScenario(t: WtScenarioContext, name: string): Promise<{
  taskId: string
  spec: AgentTaskSpec | null
  tools: string[]
  permissions: readonly RecordedPermission[]
  markers: string[]
  afterAction: ReturnType<SessionRecordsStore['get']> extends infer R ? R extends { svnAction?: infer A } ? A : undefined : undefined
  content: string
  driversLeft: number
}> {
  const detected = RealAgentBinary.detect('claude')
  t.agent(detected.binary, detected.version)
  const harness = await RealAgentHarness.open(t.root, 'claude', (line) => t.log(line))
  try {
    const fixture = await harness.createFixture(name, {
      'blocks.txt': 'header\nmiddle\nfooter\n',
    })
    const tree = join(fixture.dir, 'wt-commit')
    await mkdir(dirname(tree), { recursive: true })
    await fixture.repo.run(fixture.dir, ['checkout', fixture.repo.url, tree])
    await writeFile(join(tree, 'blocks.txt'), 'header\nmiddle\n// worktree block: enableAlpha = true\nfooter\n', 'utf8')
    await fixture.repo.run(tree, ['commit', '-m', '[Fixture] Add worktree block to blocks.txt'])
    await writeFile(join(fixture.main, 'blocks.txt'), 'header\nmiddle\n// local block: enableBeta = true\nfooter\n', 'utf8')

    const sessionId = `sess-${name}`
    await harness.putLandedSession(sessionId, fixture.main)
    const started = await harness.update.startUpdate(sessionId, fixture.main, 'window')
    if (!started.ok) throw new Error(`MainCopyUpdate.startUpdate refused: ${started.detail}`)
    await harness.drain()

    const action = harness.records.get(sessionId)?.svnAction
    const taskId = action?.runId
    if (taskId === undefined || harness.tasks.info(taskId) === null)
      throw new Error(`Expected UPDATE resolver task to start, got stage=${action?.stage} runId=${taskId ?? 'none'} needs=${action?.needs?.kind}`)
    const spec = harness.specOf(taskId)
    await harness.waitForTask(taskId)
    await harness.drain()

    const afterAction = harness.records.get(sessionId)?.svnAction
    const markers = await SvnResolverLauncher.markersIn(fixture.main, ['blocks.txt'])
    const content = await readFile(join(fixture.main, 'blocks.txt'), 'utf8')
    return {
      taskId,
      spec,
      tools: harness.toolsOf(taskId),
      permissions: harness.permissionsOf(taskId),
      markers,
      afterAction,
      content,
      driversLeft: harness.registeredDrivers(),
    }
  } finally {
    await harness.close()
  }
}

export const realAgentTests: readonly WtScenarioTest[] = [
  {
    id: 'T-I2-R-claude',
    level: 'R',
    async run(t) {
      // I2 fixture; real Claude resolver -> runs without Bash; markers gone; UPDATE lands with both blocks.
      const res = await runClaudeResolverScenario(t, 'i2-r-claude')
      t.log(`T-I2-R-claude tools=${JSON.stringify(res.tools)} markers=${JSON.stringify(res.markers)} driversLeft=${res.driversLeft}`)
      const usedBash = res.tools.some((tool) => /^bash\b/i.test(tool))
      t.check('resolver policy denies shell and ran without Bash',
        res.spec?.policy.shell === 'deny' && !usedBash,
        JSON.stringify({ shell: res.spec?.policy.shell, tools: res.tools }))
      t.check('conflict markers removed from blocks.txt', res.markers.length === 0, JSON.stringify(res.markers))
      t.check('UPDATE completed cleanly with both blocks preserved',
        res.afterAction === undefined
        && res.content.includes('enableAlpha = true')
        && res.content.includes('enableBeta = true'),
        JSON.stringify({ afterAction: res.afterAction, content: res.content }))
      t.check('no driver processes left registered', res.driversLeft === 0, String(res.driversLeft))
    },
  },
  {
    id: 'T-WS-UPD-20-R',
    level: 'R',
    async run(t) {
      // I2 fixture; real Claude resolver with brief in script-logs -> reads brief & saved copies; no permission refusal.
      const res = await runClaudeResolverScenario(t, 'upd20-r-claude')
      t.log(`T-WS-UPD-20-R readableDirs=${JSON.stringify(res.spec?.readableDirs)} permissions=${JSON.stringify(res.permissions)} tools=${JSON.stringify(res.tools)}`)
      const readableDirs = res.spec?.readableDirs ?? []
      t.check('resolver launched with readableDirs covering script-logs brief and saved copies',
        readableDirs.some((dir) => dir.replaceAll('\\', '/').includes('script-logs'))
        && readableDirs.length >= 1,
        JSON.stringify(readableDirs))
      t.check('zero permission refusals while reading brief and saved copies',
        res.permissions.length === 0,
        JSON.stringify(res.permissions))
      t.check('UPDATE landed cleanly with conflict markers removed',
        res.afterAction === undefined && res.markers.length === 0,
        JSON.stringify({ afterAction: res.afterAction, markers: res.markers }))
      t.check('no driver processes left registered', res.driversLeft === 0, String(res.driversLeft))
    },
  },
  {
    id: 'T-F24-R-claude',
    level: 'R',
    async run(t) {
      // F7; real Claude merger -> settles through conflict_decide; Finish reaches review; no svn write by the agent.
      const detected = RealAgentBinary.detect('claude')
      t.agent(detected.binary, detected.version)
      const harness = await RealAgentHarness.open(t.root, 'claude', (line) => t.log(line))
      try {
        const fixture = await harness.createFixture('f24-r-claude', {
          'notes.txt': 'header\nbody\nfooter\n',
        })
        const tree = join(fixture.main, '.worktrees', '001-f24-r-claude')
        await mkdir(dirname(tree), { recursive: true })
        await fixture.repo.run(fixture.dir, ['checkout', fixture.repo.url, tree])
        await writeFile(join(tree, 'notes.txt'), 'header\nworktree feature note\nfooter\n', 'utf8')
        await writeFile(join(fixture.main, 'notes.txt'), 'header\nmain hotfix note\nfooter\n', 'utf8')
        await fixture.repo.run(fixture.main, ['commit', '-m', '[Fixture] Main hotfix on notes.txt'])
        await fixture.repo.run(fixture.main, ['update'])

        const sessionId = 'sess-f24-r-claude'
        await harness.putWorktreeSession(sessionId, fixture.main, tree, fixture.repo.url, 'ended')
        const started = await harness.driver.start(sessionId, { choice: 'commit', requestedBy: 'window' })
        if (!started.ok) throw new Error(`Finish start failed: ${started.detail}`)
        await harness.drain()

        const state = harness.records.get(sessionId)?.worktreeLifecycle
        const taskId = state?.execution?.merger?.runId
        if (taskId === undefined)
          throw new Error(`Expected merger task to start, got phase=${state?.phase} step=${state?.step} wait=${state?.wait?.kind}`)
        const spec = harness.specOf(taskId)
        await harness.waitForTask(taskId)
        await harness.drain()

        const after = harness.records.get(sessionId)?.worktreeLifecycle
        const record = harness.records.get(sessionId)
        const projection = record === null ? null : FinishProjection.action(record)
        const tools = harness.toolsOf(taskId)
        const markers = await SvnResolverLauncher.markersIn(tree, ['notes.txt'])
        const usedShell = tools.some((tool) => /^bash\b/i.test(tool) || /\bsvn\b/i.test(tool))
        const settledByMerger = projection?.conflictSet?.entries.some((entry) => entry.path === 'notes.txt' && entry.state === 'settled' && entry.by === 'merger') ?? false
        t.log(`T-F24-R-claude tools=${JSON.stringify(tools)} decideCalls=${JSON.stringify(harness.conflictDecideCalls)} step=${after?.step}`)

        t.check('merger settled notes.txt through conflict_decide',
          harness.conflictDecideCalls.some((call) => call.path === 'notes.txt') && settledByMerger,
          JSON.stringify({ decideCalls: harness.conflictDecideCalls, entries: projection?.conflictSet?.entries }))
        t.check('Finish reached reviewing with no conflict markers left',
          after?.step === 'reviewing' && markers.length === 0,
          JSON.stringify({ step: after?.step, wait: after?.wait, markers }))
        t.check('no shell or svn write invoked by the merger agent',
          spec?.policy.shell === 'deny' && !usedShell,
          JSON.stringify({ shell: spec?.policy.shell, tools }))
        t.check('no driver processes left registered', harness.registeredDrivers() === 0, String(harness.registeredDrivers()))
      } finally {
        await harness.close()
      }
    },
  },
  {
    id: 'T-WS-AGT-19-UR',
    level: 'U+R',
    async run(t) {
      // FU with real agy; failing check -> press Fix with helper in the window; helper terminal opens,
      // reports helper-done with four answers, check repeats, review reached.
      const detected = RealAgentBinary.detect('agy')
      t.agent(detected.binary, detected.version)
      const agyRoot = RealAgentBinary.agySameDriveRoot()
      try {
        const clock = new FakeClock(Date.UTC(2026, 11, 16))
        const harness = await WtScenarioHarness.open(agyRoot, { name: 'agt19-ur', clock: () => clock.now() })
        await writeFile(join(harness.owner, 'app.js'), 'export const answer = 41\n', 'utf8')
        await writeFile(
          join(harness.owner, 'check.js'),
          "import { answer } from './app.js'\nif (answer !== 42) { console.error(`Expected answer 42 in app.js, got ${answer}`); process.exit(1) }\nconsole.log('answer check passed')\n",
          'utf8',
        )
        await writeFile(
          join(harness.owner, '.worktree.json'),
          `${JSON.stringify({ scripts: { after: [{ name: 'Verify answer', command: 'node check.js' }] } }, null, 2)}\n`,
          'utf8',
        )
        await harness.repository.run(harness.owner, ['add', 'app.js', 'check.js', '.worktree.json'])
        await harness.repository.run(harness.owner, ['commit', '-m', '[Fixture] Seed failing answer check for AGT-19'])
        await harness.repository.run(harness.owner, ['update'])

        const setupSeed = await WtSetupHarness.open(agyRoot, { name: 'agt19-trust' })
        const declared = await setupSeed.agreement.declared(harness.owner)
        if (declared.kind !== 'read' || declared.value === null)
          throw new Error('Could not read .worktree.json for T-WS-AGT-19-UR')
        const trustFile = join(agyRoot, 'agt19-setup-trust.json')
        CommandTrustStore.load(trustFile, () => {}).acknowledge(harness.owner, declared.value.hash)

        harness.actions.checksOf = () => [{ name: 'Verify answer', command: 'node check.js' }]
        const wt = await harness.createWorktree('wt-agt19-ur', { live: false, editA: null })
        await harness.records.update(wt.sessionId, (rec) => ({
          ...rec,
          agent: { agentId: 'antigravity', accountId: 'main', launchMode: 'new' },
        }))
        await writeFile(join(wt.worktreePath, 'app.js'), 'export const answer = 40\n', 'utf8')

        await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
        await harness.actions.settled()
        t.check('seed reached checks-failed wait', harness.lifecycle(wt.sessionId)?.wait?.kind === 'checks-failed')

        // Keep JAMAT_V3_GEMINI_DIR unset and JAMAT_V3_SKIP_SKILL_LINKS=1 per worktree-e2e-coverage.md.
        const client = await WtClientHarness.launch({
          root: agyRoot,
          label: 'agt19-ui',
          seed: StateSeed.fromHarness(harness),
          setupTrustFile: trustFile,
          // Like `dev:probe-worktree-agents solve-agy`: a yolo helper trusts its cwd, so no trust prompt waits for a person.
          agents: { ...AgentSettings.defaultValue(), antigravity: { yolo: true } },
          env: {
            JAMAT_V3_GEMINI_DIR: undefined,
            JAMAT_V3_SKIP_SKILL_LINKS: '1',
          },
        })
        try {
          await CardReader.openSession(client.cdp, wt.sessionId)
          const failedCard = await CardReader.waitForCard(client.cdp, 'checks-failed')
          t.check('initial card is checks-failed with Fix with helper primary',
            failedCard.state === 'checks-failed' && failedCard.primary?.id === 'solve-with-agent',
            JSON.stringify(failedCard.primary))

          // Press Fix with helper in the Electron window.
          await client.cdp.evaluate(`(() => {
            const card = Array.from(document.querySelectorAll('[data-wt-card]')).find((el) => el.getBoundingClientRect().height > 0);
            const btn = card?.querySelector('[data-wt-press="primary"][data-wt-press-id="solve-with-agent"]');
            if (!btn) throw new Error('Fix with helper button not found');
            btn.click();
          })()`)

          let helperSessionId: string | null = null
          await RemoteUiScenarios.until(async () => {
            const list = await client.cdp.bridge<{
              ok?: boolean
              value?: { sessions?: Array<{ sessionId: string; parent?: { sessionId: string; kind: string } }> }
            }>(`window.appClient.control.call('sessions.list', {})`)
            const helper = list.value?.sessions?.find((s) => s.parent?.sessionId === wt.sessionId && s.parent.kind === 'worker')
            if (helper !== undefined) { helperSessionId = helper.sessionId; return true }
            return false
          }, 'Helper terminal session opened', 60_000)
          t.check('helper terminal opened under waiting session', helperSessionId !== null, String(helperSessionId))

          // Wait for real agy to fix app.js, report helper-done with four answers, repeat the check, and reach review:ready.
          let reviewCard: Awaited<ReturnType<typeof CardReader.waitForCard>>
          try {
            // The helper terminal takes the focus; read the card on the waiting session's own tab each round.
            let lastSeen = 'none'
            await RemoteUiScenarios.until(async () => {
              await CardReader.openSession(client.cdp, wt.sessionId)
              lastSeen = (await CardReader.read(client.cdp)).state
              return lastSeen === 'review:ready'
            }, 'State card review:ready on the waiting session', 5 * 60_000).catch((error: unknown) => {
              throw new Error(`${ErrorText.of(error)} (last card on the waiting session: ${lastSeen})`)
            })
            reviewCard = await CardReader.read(client.cdp)
          } catch (error) {
            // Keep what the helper showed, so a failed run can be diagnosed after its root is removed.
            t.screenshot(await client.capture('T-WS-AGT-19-UR', 'timeout'))
            const screen = await client.cdp.bridge<{ ok?: boolean; value?: unknown }>(
              `window.appClient.control.call('terminal.peek', { session: { kind: 'sessionId', sessionId: ${JSON.stringify(helperSessionId)} } })`)
            t.log(`T-WS-AGT-19-UR helper screen: ${JSON.stringify(screen.value ?? screen).slice(0, 6000)}`)
            throw error
          }
          const shot = await client.capture('T-WS-AGT-19-UR')
          t.screenshot(shot)

          // The workflow shows the answers only while the Finish waits; after the repeat they stay in the record.
          const clientRecord = await StateSeed.readRecord(client.stateRoot, client.configIdentity, wt.sessionId)
          const answers = clientRecord?.worktreeLifecycle?.waitHelper?.result
          const appText = await readFile(join(wt.worktreePath, 'app.js'), 'utf8')
          t.log(`T-WS-AGT-19-UR answers=${JSON.stringify(answers)} card=${JSON.stringify(reviewCard)}`)

          t.check('helper-done recorded all four non-empty answers',
            answers !== undefined
            && (answers.cause?.trim().length ?? 0) > 0
            && (answers.changed?.trim().length ?? 0) > 0
            && (answers.nextPress?.trim().length ?? 0) > 0
            && (answers.avoidance?.trim().length ?? 0) > 0,
            JSON.stringify(answers))
          t.check('app.js repaired and check repeated to review:ready',
            appText.includes('42') && reviewCard.state === 'review:ready',
            JSON.stringify({ appText, cardState: reviewCard.state }))
        } finally {
          await client.close()
        }
      } finally {
        rmSync(agyRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 })
      }
    },
  },
]
