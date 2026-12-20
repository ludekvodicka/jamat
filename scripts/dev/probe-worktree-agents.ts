/**
 * On-demand real-agent probe for worktree Finish and main-copy UPDATE flows (outside standard smokes).
 * Runs against disposable svnadmin repositories under the OS temp directory with isolated Jamat state,
 * `JAMAT_V3_SKIP_SKILL_LINKS=1`, and NO `JAMAT_V3_GEMINI_DIR` override so Antigravity uses the machine's
 * existing login while Jamat writes hooks, policies and state only inside the temp state directory.
 *
 *   pnpm exec tsx scripts/dev/probe-worktree-agents.ts [solve-agy] [solve-agy-fork] [merger-agy] [resolver-agy] [solve-claude] [--out <file.json>]
 *
 * Never switches, clears or logs in any account, never forks an existing user conversation (only a
 * conversation created by the test itself), and stops immediately if any run hits a usage/quota limit.
 */
import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, parse as parsePath, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import { RemoteControlInstanceStore } from '../../app-orchestrator/app/remoteControl/remoteControlInstanceStore'
import { RemoteControlServer } from '../../app-orchestrator/app/remoteControl/remoteControlServer'
import { AgentTaskResults } from '../../lib-orchestrator/agentTasks/agentTaskResults'
import { AgentTasks, AgentTaskStore } from '../../lib-orchestrator/agentTasks/agentTasks'
import type { AgentTaskAgentId, AgentTaskEvent, AgentTaskInfo, AgentTaskSpec } from '../../lib-orchestrator/agentTasks/agentTasksApi.types'
import { AgentTaskTools } from '../../lib-orchestrator/agentTasks/agentTaskTools'
import { BuiltInDriversView, DriverRegister } from '../../lib-orchestrator/agentTasks/builtInDriversView'
import { JamatTools } from '../../lib-orchestrator/agentTasks/jamatTools'
import { RemoteControl, type RemoteControlDeps, type RemoteControlSessionsPort } from '../../lib-orchestrator/remoteControl/remoteControl'
import type { RemoteControlSystemIdentity } from '../../lib-orchestrator/remoteControl/remoteControlApi.types'
import { RemoteControlInstanceRegistry } from '../../lib-orchestrator/remoteControl/remoteControlInstanceRegistry'
import { AntigravityStatusLine } from '../../lib-orchestrator/sessionManager/launch/antigravityStatusLine'
import { SessionLifecycle, type SessionHostPort } from '../../lib-orchestrator/sessionManager/lifecycle/sessionLifecycle'
import { SessionWorkflows } from '../../lib-orchestrator/sessionManager/worktreeSessionRuntime'
import { SessionSteps } from '../../lib-orchestrator/sessionManager/lifecycle/sessionSteps'
import { WorkerHandoffs } from '../../lib-orchestrator/sessionManager/notifies/workerHandoffs'
import type { SessionRecord, SessionRecordScriptStep } from '../../lib-orchestrator/sessionManager/records/sessionRecord.types'
import { SessionRecordsStore } from '../../lib-orchestrator/sessionManager/records/sessionRecordsStore'
import { RunTools } from '../../lib-orchestrator/sessionManager/runToolsView'
import { ScriptChain } from '../../lib-orchestrator/sessionManager/scripts/scriptChain'
import { ScriptLogStore } from '../../lib-orchestrator/sessionManager/scripts/scriptLogStore'
import { SessionScriptsManager } from '../../lib-orchestrator/sessionManager/scripts/sessionScriptsManager'
import type { SessionsOpResult, SessionsSnapshot } from '../../lib-orchestrator/sessionManager/sessionManagerApi.types'
import { AntigravityConfigHome } from '../../lib-orchestrator/shared/antigravityConfigHome'
import { ClientStatePaths } from '../../lib-orchestrator/shared/clientStatePaths'
import { ConfigIdentityStore } from '../../lib-orchestrator/shared/configIdentityStore'
import { ErrorText } from '../../lib-orchestrator/shared/errorText'
import { SvnConflictResolutions } from '../../lib-orchestrator/svn/svnConflictResolutions'
import { SvnInvoker } from '../../lib-orchestrator/svn/svnInvoker'
import { SvnWorktreeManager } from '../../lib-orchestrator/svn/svnWorktreeManager'
import { SvnStepRunner } from '../../lib-orchestrator/worktrees/svnStepRunner'
import { WorktreeAgentTasks, type WorktreeAgentTaskChoice } from '../../lib-orchestrator/worktrees/worktreeAgentTasks'
import { SvnConflictFlow, SvnResolverLauncher } from '../../lib-orchestrator/worktrees/worktreeConflicts'
import { FinishDriver, FinishProjection, type SvnActionFlowDeps, SvnRevisionLabels, SyncStep } from '../../lib-orchestrator/worktrees/worktreeFinish'
import { MainCopyUpdate } from '../../lib-orchestrator/worktrees/worktreeLanding'
import { WorktreeLease } from '../../lib-orchestrator/worktrees/worktreeLease'
import { SvnWorktreeRemoval } from '../../lib-orchestrator/worktrees/worktreeRemoval'
import { WorktreeResultsStore } from '../../lib-orchestrator/worktrees/worktreeResults'
import { WorktreeSvnCommands } from '../../lib-orchestrator/worktrees/worktreeSvnCommands'
import { WorktreeLifecycle } from '../../lib-orchestrator/worktrees/worktreeLifecycle'

type ProbeScenarioId = 'solve-agy' | 'solve-agy-fork' | 'merger-agy' | 'resolver-agy' | 'solve-claude'

interface PtyHandle {
  pid: number
  onData(listener: (data: string) => void): void
  onExit(listener: (event: { exitCode: number; signal?: number }) => void): void
  kill(): void
}

interface HelperTerminalRun {
  sessionId: string
  agentId: AgentTaskAgentId
  launchMode: 'new' | 'resume' | 'fork'
  forkedFrom: string | null
  nativeSessionId: string | null
  command: string
  args: string[]
  pty: PtyHandle
  output: string
  exited: boolean
  exitCode: number | null
}

interface RecordedRequest {
  at: string
  requestId: string
  kind: 'permission' | 'question'
  summary: string
  answeredWith: string
}

interface ProbeScenarioReport {
  scenario: ProbeScenarioId
  agentId: AgentTaskAgentId
  startedAt: string
  endedAt: string
  durationMs: number
  taskId: string | null
  outcome: AgentTaskInfo['outcome'] | null
  requests: RecordedRequest[]
  toolsSeen: string[]
  decisions: AgentTaskInfo['decisions']
  result: unknown
  workflowAfter: Record<string, unknown>
  driversLeft: number
  quotaStopped: boolean
  ok: boolean
  error?: string
}

interface ParsedArgs {
  scenarios: ProbeScenarioId[]
  outFile: string | null
}

class WorktreeAgentsProbe {
  private static readonly allScenariosConst: readonly ProbeScenarioId[] = ['solve-agy', 'solve-agy-fork', 'solve-claude']
  private static readonly supportedScenariosConst: readonly ProbeScenarioId[] = ['solve-agy', 'solve-agy-fork', 'merger-agy', 'resolver-agy', 'solve-claude']
  private static readonly channelConst = 'development'
  private static readonly timeoutMillisecondsConst = 5 * 60_000
  private static readonly pollMillisecondsConst = 250
  private static readonly exitWaitMillisecondsConst = 10_000
  private static readonly repoRootConst = resolve(import.meta.dirname, '..', '..')

  private readonly root: string
  private readonly stateDir: string
  private readonly configIdentity: string
  private readonly env: NodeJS.ProcessEnv
  private readonly antigravityStatusLine: AntigravityStatusLine
  private readonly svn: SvnInvoker
  private readonly records: SessionRecordsStore
  private readonly logs: ScriptLogStore
  private readonly results: WorktreeResultsStore
  private readonly tasks: AgentTasks
  private readonly drivers: ReturnType<typeof BuiltInDriversView.create>
  private readonly register: DriverRegister
  private readonly control: RemoteControlServer
  private readonly lifecycle: SessionLifecycle
  private readonly driver: FinishDriver
  private readonly update: MainCopyUpdate
  private readonly detached: Promise<void>[] = []
  private readonly pendingRuns: SessionRecord[] = []
  private readonly failures: string[] = []
  private readonly taskToParent = new Map<string, { sessionId: string; role: 'merger' | 'resolver' }>()
  private readonly helperRuns = new Map<string, HelperTerminalRun>()
  private readonly helperDoneReported = new Map<string, { at: number; responseSent: boolean }>()
  private readonly eventsByTask = new Map<string, AgentTaskEvent[]>()
  private readonly requestsByTask = new Map<string, RecordedRequest[]>()
  private readonly handledRequests = new Set<string>()
  private activeAgentId: AgentTaskAgentId = 'antigravity'
  private checks: readonly { name: string; command: string }[] = []
  private minted = 0
  private quotaError: string | null = null

  private constructor(root: string, records: SessionRecordsStore) {
    this.root = root
    this.stateDir = join(root, 'state')
    const configDir = join(root, 'config')
    const osLocalState = join(root, 'os-local-state')
    mkdirSync(this.stateDir, { recursive: true })
    mkdirSync(configDir, { recursive: true })
    mkdirSync(osLocalState, { recursive: true })
    // Isolate Jamat state and skip skill links; keep JAMAT_V3_GEMINI_DIR unset so Antigravity uses existing login.
    this.env = {
      ...process.env,
      LOCALAPPDATA: osLocalState,
      XDG_STATE_HOME: osLocalState,
      JAMAT_V3_LOCAL_STATE_DIR: this.stateDir,
      JAMAT_V3_HOST_STATE_DIR: join(this.stateDir, 'host'),
      JAMAT_V3_CONFIG_DIR: configDir,
      JAMAT_V3_RUNTIME_CHANNEL: WorktreeAgentsProbe.channelConst,
      JAMAT_V3_SKIP_SKILL_LINKS: '1',
    }
    delete this.env.JAMAT_V3_GEMINI_DIR
    process.env.LOCALAPPDATA = osLocalState
    process.env.XDG_STATE_HOME = osLocalState
    process.env.JAMAT_V3_LOCAL_STATE_DIR = this.stateDir
    process.env.JAMAT_V3_CONFIG_DIR = configDir
    process.env.JAMAT_V3_SKIP_SKILL_LINKS = '1'
    delete process.env.JAMAT_V3_GEMINI_DIR

    this.configIdentity = ConfigIdentityStore.loadOrCreate(configDir, WorktreeAgentsProbe.channelConst).configIdentity
    const report = (message: string): void => { console.log(`[probe] ${message}`) }
    const taskState = join(this.stateDir, 'agent-tasks')
    this.register = BuiltInDriversView.register(taskState, report)
    const taskResults = new AgentTaskResults()
    WorktreeAgentTasks.registerResults(taskResults)
    const runTools = new RunTools({ resourcesRoot: null, applicationRoot: WorktreeAgentsProbe.repoRootConst, environment: this.env })
    this.antigravityStatusLine = new AntigravityStatusLine({
      directory: join(this.stateDir, 'agy-statusline'),
      snapshots: join(this.stateDir, 'agy-snapshots'),
      identities: join(this.stateDir, 'agy-identities'),
      antigravityHome: AntigravityConfigHome.resolve(),
      tools: runTools,
      report,
    })
    const instance = { configIdentity: this.configIdentity, channel: WorktreeAgentsProbe.channelConst } as const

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
    this.records = records
    this.logs = new ScriptLogStore(join(this.stateDir, 'logs'))
    this.results = new WorktreeResultsStore(join(this.stateDir, 'results'), { now: () => Date.now(), logs: this.logs, report })
    const steps = new SessionSteps({ changed: () => undefined, now: () => Date.now() })
    const lease = new WorktreeLease('probe', () => [])
    const commands = new WorktreeSvnCommands(this.svn, lease, async () => 'stop')
    const manager = new SvnWorktreeManager(commands)
    const removal = new SvnWorktreeRemoval({ records: this.records, skillRoots: [], svn: manager, onQueue: (work) => work(), changed: () => undefined, steps })
    const unavailable = async (): Promise<never> => { throw new Error('Probe does not use AppHost') }
    const scripts = new SessionScriptsManager({
      records: this.records, logs: this.logs,
      host: { runtimeInspect: unavailable, runtimeRemove: unavailable, runtimeStop: unavailable },
      onCollapsed: () => {}, report, now: () => Date.now(),
    })

    const deps: SvnActionFlowDeps = {
      runner: new SvnStepRunner({ records: this.records, scripts, lease, svn: commands, now: () => Date.now(), newId: () => `probe-run-${++this.minted}`, changed: () => {} }),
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
      startWaitHelper: (request) => this.lifecycle.startWaitHelper(request),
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
      runs: { launch: async (run) => { this.pendingRuns.push(run); return { ok: true, value: undefined } } },
      checks: { declaredAfter: async (record) => ({ ok: true, steps: this.checkStepsOf(record) }) },
      stop: async (id) => {
        await this.records.update(id, (record) => ({ ...record, life: 'ended', exitReason: 'stopped', endedAt: Date.now() }))
        return { ok: true, value: undefined }
      },
      report,
      newId: () => `probe-${++this.minted}`,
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
    const finishPorts = {
      commands, sync, update: this.update, handoffs,
      idle: () => true, busyReason: () => null, reading: async () => {},
      terminals: { inhibit: async () => ({ release: () => {} }), pendingInput: async () => 0 },
      awaitExit: async () => true, awaitEnded: async () => true, liveness: async () => {},
    }
    this.driver = new FinishDriver({ ...deps, ...finishPorts })
    const hostPort: SessionHostPort = {
      runtimeCreate: async (request) => this.spawnRuntimePty(request.runtimeSessionId, request.launch),
      runtimeReplace: async () => ({ ok: false, code: 'op-rejected', status: 501, detail: 'Probe does not replace runtimes' }),
      runtimeList: async () => ({ ok: true, value: { servedByHostInstanceId: 'probe-host', hostInstanceId: 'probe-host', throughRevision: 1, sessions: [] } }),
      runtimeStop: async (target) => {
        const run = this.helperRuns.get(target.runtimeSessionId)
        if (run !== undefined) this.killHelperRun(run)
        return { ok: true, value: { servedByHostInstanceId: 'probe-host', target, diagnostic: 'stopped' } }
      },
      runtimeRemove: async (target) => ({ ok: true, value: { servedByHostInstanceId: 'probe-host', target, diagnostic: 'removed' } }),
    }
    this.lifecycle = new SessionLifecycle({
      controller: instance,
      localStateDir: this.stateDir,
      records: this.records,
      host: hostPort,
      localBefore: { accepts: () => false, run: async () => '' },
      worktrees: {
        place: async () => ({ ok: false, code: 'invalid-spec', detail: 'Probe does not create worktrees' }),
        create: async () => ({ ok: false, code: 'invalid-spec', detail: 'Probe does not create worktrees' }),
        purgeReserved: async () => ({ ok: true, value: undefined }),
      },
      setup: {
        resolve: async () => ({ kind: 'none', reason: 'probe' }),
        machineVariables: () => ({}),
      },
      agreement: {
        gate: () => null,
        agreed: () => true,
        declared: async () => ({ kind: 'read', value: null, config: { ok: true, value: null } }),
      },
      numbers: { allocate: async () => null, highestIssued: async () => 0, countsAdHoc: () => false },
      codexSessions: { launch: (_record, _native, _args, _options) => { throw new Error('Probe does not launch Codex') }, identity: async () => null },
      claudeStatusLine: { settingsFileFor: () => null, identity: async () => null },
      antigravityStatusLine: this.antigravityStatusLine,
      tools: runTools,
      claudeTitles: { appendTitle: async () => false },
      scripts,
      finish: finishPorts,
      svnActions: deps,
      agentTasks: () => this.tasks,
      yoloFor: () => true,
      report,
    })

    const tools = new AgentTaskTools({
      tasks: this.tasks,
      decisions: {
        conflictDecide: async (task, input) => {
          const parentId = task.spec.link.parentSessionId
          if (parentId === null) return { ok: false, detail: 'The agent task has no parent session' }
          const resolved = await this.driver.resolveConflict(parentId, {
            path: input.path, ...input.kind === undefined ? {} : { kind: input.kind },
            option: input.option, confirm: false, requestedBy: 'cli', by: 'merger', mergerRunId: task.taskId,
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
      configIdentity: this.configIdentity, runtimeChannel: WorktreeAgentsProbe.channelConst,
      instanceId: `probe-worktree-${randomUUID().slice(0, 8)}`, startedAt: Date.now(), applicationVersion: 'probe',
    }
    this.control = new RemoteControlServer({
      identity,
      control: new RemoteControl({
        ...WorktreeAgentsProbe.unusedPorts(),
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
      terminal: WorktreeAgentsProbe.unused('terminal'),
      descriptorFile: ClientStatePaths.controlInstanceDescriptorFile(this.configIdentity, WorktreeAgentsProbe.channelConst, identity.instanceId, identity.startedAt),
      compatibilityDescriptorFile: ClientStatePaths.controlDescriptorFile(this.configIdentity, WorktreeAgentsProbe.channelConst),
      instanceStore: new RemoteControlInstanceStore(RemoteControlInstanceRegistry.fileOf(this.configIdentity, WorktreeAgentsProbe.channelConst, identity.instanceId, identity.startedAt)),
      auditFile: ClientStatePaths.controlAuditFile(this.configIdentity, WorktreeAgentsProbe.channelConst),
      onError: report,
    })
  }

  static parse(argv: readonly string[]): ParsedArgs {
    const scenarios: ProbeScenarioId[] = []
    let outFile: string | null = null
    for (let index = 0; index < argv.length; index += 1) {
      const arg = argv[index]!
      if (arg === '--out') {
        const next = argv[index + 1]
        if (next === undefined) throw new Error('--out requires a file path')
        outFile = resolve(next)
        index += 1
      } else if (WorktreeAgentsProbe.supportedScenariosConst.includes(arg as ProbeScenarioId)) scenarios.push(arg as ProbeScenarioId)
      else throw new Error(`Unknown argument ${JSON.stringify(arg)}; expected one of ${WorktreeAgentsProbe.supportedScenariosConst.join(', ')} or --out <file>`)
    }
    return { scenarios: scenarios.length === 0 ? [...WorktreeAgentsProbe.allScenariosConst] : scenarios, outFile }
  }

  private static probeParentDir(): string {
    const storeRoot = parsePath(AntigravityConfigHome.resolve()).root.toLowerCase()
    const tempDir = tmpdir()
    if (parsePath(tempDir).root.toLowerCase() === storeRoot) return tempDir
    // AntigravityPolicyHook addresses the agy store via a relative --app-data-dir, which requires the same drive on Windows.
    const sameDriveBase = join(process.env.LOCALAPPDATA ?? homedir(), 'Temp')
    mkdirSync(sameDriveBase, { recursive: true })
    return sameDriveBase
  }

  static async main(argv: readonly string[]): Promise<number> {
    const parsed = WorktreeAgentsProbe.parse(argv)
    const root = mkdtempSync(join(WorktreeAgentsProbe.probeParentDir(), 'jamat-v3-worktree-agent-probe-'))
    const stateDir = join(root, 'state')
    mkdirSync(stateDir, { recursive: true })
    const records = await SessionRecordsStore.load(join(stateDir, 'sessions.json'), {
      snapshotsDirectory: join(stateDir, 'snapshots'),
      report: (message) => console.log(`[probe] ${message}`),
    })
    const probe = new WorktreeAgentsProbe(root, records)
    const reports: ProbeScenarioReport[] = []
    try {
      await probe.start()
      for (const scenario of parsed.scenarios) {
        if (probe.quotaError !== null) {
          console.error(`[probe] Stopping remaining scenarios because quota limit was reached: ${probe.quotaError}`)
          break
        }
        const report = await probe.runScenario(scenario)
        reports.push(report)
        console.log(`[probe] ${scenario}: ok=${report.ok} durationMs=${report.durationMs} outcome=${report.outcome?.kind ?? 'none'} requests=${report.requests.length} workflow=${JSON.stringify(report.workflowAfter)}`)
        if (report.quotaStopped) break
      }
    } finally {
      await probe.stop()
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 })
    }
    if (parsed.outFile !== null) {
      mkdirSync(dirname(parsed.outFile), { recursive: true })
      writeFileSync(parsed.outFile, `${JSON.stringify({ generatedAt: new Date().toISOString(), reports }, null, 2)}\n`, 'utf8')
    }
    return reports.length > 0 && reports.every((report) => report.ok) ? 0 : 1
  }

  private async start(): Promise<void> {
    await this.register.sweep()
    await this.drivers.prepare()
    await this.control.start()
  }

  private async stop(): Promise<void> {
    for (const run of this.helperRuns.values()) this.killHelperRun(run)
    this.helperRuns.clear()
    await this.tasks.cancelAll('quit')
    await this.tasks.flush()
    await this.waitForDriversExit()
    await this.control.stop()
  }

  private async runScenario(scenario: ProbeScenarioId): Promise<ProbeScenarioReport> {
    const startedAt = new Date().toISOString()
    const startedMs = Date.now()
    const agentId: AgentTaskAgentId = scenario === 'solve-claude' ? 'claude' : 'antigravity'
    this.activeAgentId = agentId
    this.checks = []
    let taskId: string | null = null
    let workflowAfter: Record<string, unknown> = {}
    let errorText: string | undefined
    try {
      if (scenario === 'solve-agy' || scenario === 'solve-agy-fork' || scenario === 'solve-claude') {
        const outcome = await this.runSolveScenario(scenario, agentId, scenario === 'solve-agy-fork')
        taskId = outcome.taskId
        workflowAfter = outcome.workflowAfter
      } else if (scenario === 'merger-agy') {
        const outcome = await this.runMergerScenario()
        taskId = outcome.taskId
        workflowAfter = outcome.workflowAfter
      } else if (scenario === 'resolver-agy') {
        const outcome = await this.runResolverScenario()
        taskId = outcome.taskId
        workflowAfter = outcome.workflowAfter
      } else throw new Error(`Unknown scenario: ${JSON.stringify(scenario satisfies never)}`)
    } catch (error: unknown) {
      errorText = ErrorText.of(error)
    }
    if (taskId !== null) {
      const helperRun = this.helperRuns.get(taskId)
      if (helperRun !== undefined) this.killHelperRun(helperRun)
    }
    await this.waitForDriversExit()
    const helperRun = taskId === null ? undefined : this.helperRuns.get(taskId)
    const info = taskId === null ? null : this.tasks.info(taskId)
    const events = taskId === null ? [] : (this.eventsByTask.get(taskId) ?? [])
    const requests = taskId === null ? [] : (this.requestsByTask.get(taskId) ?? [])
    const toolsSeen = WorktreeAgentsProbe.toolsFrom(events)
    const driversLeft = this.registeredDrivers()
    const quotaStopped = this.quotaError !== null
      || (info?.outcome?.kind === 'failed' && (info.outcome.error === 'usage-limit' || WorktreeAgentsProbe.isQuota(info.outcome.detail)))
      || (helperRun !== undefined && WorktreeAgentsProbe.isQuota(helperRun.output))
    const reachedGoal = Boolean(workflowAfter.reachedGoal)
    const isVisibleSolve = scenario === 'solve-agy' || scenario === 'solve-agy-fork' || scenario === 'solve-claude'
    const outcomeOk = isVisibleSolve ? reachedGoal
      : info?.outcome?.kind === 'completed' || (scenario === 'merger-agy' && info?.outcome?.kind === 'cancelled' && reachedGoal)
    const ok = errorText === undefined && !quotaStopped && outcomeOk && reachedGoal && driversLeft === 0
    return {
      scenario, agentId, startedAt, endedAt: new Date().toISOString(), durationMs: Date.now() - startedMs,
      taskId, outcome: info?.outcome ?? null, requests, toolsSeen, decisions: info?.decisions ?? [],
      result: isVisibleSolve ? (workflowAfter.helperResult ?? null) : (info?.outcome?.kind === 'completed' ? info.outcome.result : null),
      workflowAfter, driversLeft, quotaStopped, ok,
      ...errorText === undefined ? {} : { error: errorText },
    }
  }

  private async runSolveScenario(scenario: ProbeScenarioId, agentId: AgentTaskAgentId, forkExisting: boolean): Promise<{ taskId: string; workflowAfter: Record<string, unknown> }> {
    const repo = await this.createFixture(scenario, {
      'app.js': 'export const answer = 41\n',
      'check.js': "import { answer } from './app.js'\nif (answer !== 42) { console.error(`Expected answer 42 in app.js, got ${answer}`); process.exit(1) }\nconsole.log('answer check passed')\n",
      '.worktree.json': `${JSON.stringify({ finish: { checks: [{ name: 'Verify answer', command: 'node check.js' }] } }, null, 2)}\n`,
    })
    const tree = join(repo.main, '.worktrees', `001-${scenario}`)
    await mkdir(dirname(tree), { recursive: true })
    await this.runSvn(repo.dir, ['checkout', repo.url, tree])
    await writeFile(join(tree, 'app.js'), 'export const answer = 40\n')
    this.checks = [{ name: 'Verify answer', command: 'node check.js' }]
    const sessionId = `sess-${scenario}`
    let seedConversationId: string | null = null
    let seedPbBefore: { size: number; mtimeMs: number } | null = null
    if (forkExisting) {
      seedConversationId = await this.seedAntigravityConversation(tree)
      const pbFile = AntigravityConfigHome.conversationDbFile(undefined, seedConversationId)
      if (!existsSync(pbFile)) throw new Error(`Seeded agy conversation ${seedConversationId} was not written to ${pbFile}`)
      const stats = statSync(pbFile)
      seedPbBefore = { size: stats.size, mtimeMs: stats.mtimeMs }
    }
    await this.putWorktreeSession(sessionId, repo.main, tree, repo.url, agentId)
    if (seedConversationId !== null)
      await this.records.update(sessionId, (current) => ({
        ...current,
        agent: {
          agentId: 'antigravity', accountId: 'main', launchMode: 'new',
          nativeSessionId: seedConversationId!, nativeSessionIdSource: 'antigravity-statusline',
        },
      }))

    const started = await this.driver.start(sessionId, { choice: 'commit', requestedBy: 'window' })
    if (!started.ok) throw new Error(`Finish start failed: ${started.detail}`)
    await this.drain()
    const waiting = this.records.get(sessionId)?.worktreeLifecycle
    if (waiting?.wait?.kind !== 'checks-failed')
      throw new Error(`Expected checks-failed wait before Fix with helper, got phase=${waiting?.phase} step=${waiting?.step} wait=${waiting?.wait?.kind}`)

    const solved = await this.driver.solveWithAgent(sessionId)
    if (!solved.ok) throw new Error(`solveWithAgent refused: ${solved.detail}`)
    const helperId = solved.value.sessionId
    const helperRun = this.helperRuns.get(helperId)
    if (helperRun === undefined) throw new Error(`Helper terminal ${helperId} was not launched`)
    await this.waitForHelperCompletion(sessionId, helperRun)
    await this.drain()
    this.killHelperRun(helperRun)

    const after = this.records.get(sessionId)?.worktreeLifecycle
    const reachedReview = after?.step === 'reviewing'
    const appText = await readFile(join(tree, 'app.js'), 'utf8')
    const helperDoneObserved = await this.readHelperDoneFromTranscript(helperRun)
    let originalConversationUntouched: boolean | null = null
    if (seedConversationId !== null && seedPbBefore !== null) {
      const pbAfter = statSync(AntigravityConfigHome.conversationDbFile(undefined, seedConversationId))
      originalConversationUntouched = pbAfter.size === seedPbBefore.size && pbAfter.mtimeMs === seedPbBefore.mtimeMs
    }
    return {
      taskId: helperId,
      workflowAfter: {
        phase: after?.phase ?? null,
        step: after?.step ?? null,
        waitKind: after?.wait?.kind ?? null,
        usedProductionStartWaitHelper: true,
        launchMode: helperRun.launchMode,
        forkedFrom: helperRun.forkedFrom,
        nativeSessionId: helperRun.nativeSessionId,
        originalConversationUntouched,
        helperCommand: helperRun.command,
        helperResultAttached: after?.waitHelper?.result !== undefined,
        helperResult: after?.waitHelper?.result ?? null,
        helperDoneObserved,
        reachedReview,
        appJsFixed: appText.includes('42'),
        terminalOutputTail: helperRun.output.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').slice(-2_000),
        reachedGoal: reachedReview && after?.waitHelper?.result !== undefined
          && (!forkExisting || (helperRun.launchMode === 'resume' && helperRun.forkedFrom === seedConversationId
            && helperRun.nativeSessionId !== seedConversationId && originalConversationUntouched === true)),
      },
    }
  }

  private async runMergerScenario(): Promise<{ taskId: string; workflowAfter: Record<string, unknown> }> {
    const repo = await this.createFixture('merger-agy', {
      'notes.txt': 'header\nbody\nfooter\n',
    })
    const tree = join(repo.main, '.worktrees', '001-merger-agy')
    await mkdir(dirname(tree), { recursive: true })
    await this.runSvn(repo.dir, ['checkout', repo.url, tree])
    await writeFile(join(tree, 'notes.txt'), 'header\nworktree feature note\nfooter\n')
    await writeFile(join(repo.main, 'notes.txt'), 'header\nmain hotfix note\nfooter\n')
    await this.runSvn(repo.main, ['commit', '-m', 'Main hotfix on notes.txt'])
    await this.runSvn(repo.main, ['update'])

    const sessionId = 'sess-merger-agy'
    // Ended worker triggers immediate merger fallback without a 20-minute idle wait.
    await this.putWorktreeSession(sessionId, repo.main, tree, repo.url, 'antigravity', 'ended')
    const started = await this.driver.start(sessionId, { choice: 'commit', requestedBy: 'window' })
    if (!started.ok) throw new Error(`Finish start failed: ${started.detail}`)
    await this.drain()

    const state = this.records.get(sessionId)?.worktreeLifecycle
    const taskId = state?.execution?.merger?.runId
    if (taskId === undefined)
      throw new Error(`Expected merger task to start, got phase=${state?.phase} step=${state?.step} wait=${state?.wait?.kind} (${state?.wait?.reason ?? ''})`)
    await this.waitForTask(taskId)
    await this.drain()

    const after = this.records.get(sessionId)?.worktreeLifecycle
    const projection = this.records.get(sessionId) === null ? null : FinishProjection.action(this.records.get(sessionId)!)
    const reachedReview = after?.step === 'reviewing'
    const markers = await SvnResolverLauncher.markersIn(tree, ['notes.txt'])
    return {
      taskId,
      workflowAfter: {
        phase: after?.phase ?? null,
        step: after?.step ?? null,
        waitKind: after?.wait?.kind ?? null,
        conflictEntries: projection?.conflictSet?.entries.map((entry) => ({ path: entry.path, state: entry.state, by: entry.by, settledWith: entry.settledWith })) ?? [],
        markersRemaining: markers,
        reachedReview,
        reachedGoal: reachedReview && markers.length === 0,
      },
    }
  }

  private async runResolverScenario(): Promise<{ taskId: string; workflowAfter: Record<string, unknown> }> {
    const repo = await this.createFixture('resolver-agy', {
      'config.txt': 'alpha=1\nbeta=2\ngamma=3\n',
    })
    const tree = join(repo.dir, 'wt-commit')
    await mkdir(dirname(tree), { recursive: true })
    await this.runSvn(repo.dir, ['checkout', repo.url, tree])
    await writeFile(join(tree, 'config.txt'), 'alpha=1\nbeta=landed-from-worktree\ngamma=3\n')
    await this.runSvn(tree, ['commit', '-m', 'Land beta update from worktree'])
    await writeFile(join(repo.main, 'config.txt'), 'alpha=1\nbeta=local-main-edit\ngamma=3\n')

    const sessionId = 'sess-resolver-agy'
    await this.putLandedSession(sessionId, repo.main, 'antigravity')
    const started = await this.update.startUpdate(sessionId, repo.main, 'window')
    if (!started.ok) throw new Error(`MainCopyUpdate.startUpdate refused: ${started.detail}`)
    await this.drain()

    const action = this.records.get(sessionId)?.svnAction
    const taskId = action?.runId
    if (taskId === undefined || this.tasks.info(taskId) === null)
      throw new Error(`Expected UPDATE resolver task to start, got stage=${action?.stage} runId=${taskId ?? 'none'} needs=${action?.needs?.kind} (${action?.needs?.reason ?? ''})`)
    await this.waitForTask(taskId)
    await this.drain()

    const after = this.records.get(sessionId)?.svnAction
    const markers = await SvnResolverLauncher.markersIn(repo.main, ['config.txt'])
    const updated = after === undefined && markers.length === 0
    return {
      taskId,
      workflowAfter: {
        stage: after?.stage ?? null,
        needsKind: after?.needs?.kind ?? null,
        needsReason: after?.needs?.reason ?? null,
        markersRemaining: markers,
        updated,
        reachedGoal: updated && markers.length === 0,
      },
    }
  }

  private async createFixture(name: string, files: Record<string, string>): Promise<{ dir: string; repoDir: string; url: string; main: string }> {
    const dir = join(this.root, 'repos', name)
    const repoDir = join(dir, 'repository')
    const main = join(dir, 'main')
    await mkdir(dir, { recursive: true })
    await this.runCommand('svnadmin', dir, ['create', repoDir])
    const url = pathToFileURL(repoDir).href
    await this.runSvn(dir, ['checkout', url, main])
    for (const [path, content] of Object.entries(files)) {
      await mkdir(dirname(join(main, path)), { recursive: true })
      await writeFile(join(main, path), content)
    }
    await this.runSvn(main, ['add', ...Object.keys(files)])
    await this.runSvn(main, ['propset', 'svn:global-ignores', '.worktrees', '.'])
    await this.runSvn(main, ['commit', '-m', `Seed ${name}`])
    await this.runSvn(main, ['update'])
    return { dir, repoDir, url, main }
  }

  private async putWorktreeSession(
    sessionId: string,
    mainCopy: string,
    worktreePath: string,
    repoUrl: string,
    agentId: AgentTaskAgentId,
    life: 'live' | 'ended' = 'live',
  ): Promise<void> {
    const info = await this.svn.run(worktreePath, ['info', '--show-item', 'revision'])
    const baseRevision = Number(info.stdout.trim()) || 1
    const now = Date.now()
    await this.records.put({
      sessionId,
      kind: 'agent',
      title: `Probe ${sessionId}`,
      createdAt: now,
      life,
      binding: null,
      directory: { mode: 'adHoc', path: worktreePath },
      agent: { agentId, launchMode: 'new', accountId: 'main' },
      worktree: {
        kind: 'svn',
        mainCopy,
        worktreePath,
        slug: sessionId,
        branch: repoUrl,
        baseCommit: String(baseRevision),
        repositoryUrl: repoUrl,
        repositoryRoot: mainCopy,
        baseRevision,
        agentStartedAt: now,
      },
    } as SessionRecord)
  }

  private async putLandedSession(sessionId: string, mainCopy: string, agentId: AgentTaskAgentId): Promise<void> {
    await this.records.put({
      sessionId,
      kind: 'agent',
      title: `Probe ${sessionId}`,
      createdAt: Date.now(),
      life: 'ended',
      binding: null,
      directory: { mode: 'adHoc', path: mainCopy },
      agent: { agentId, launchMode: 'new', accountId: 'main' },
    } as SessionRecord)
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
    // Force conversation mode 'new' so a probe never forks any existing user conversation.
    const safeSpec: AgentTaskSpec = {
      ...spec,
      agent: { agentId: this.activeAgentId, accountId: 'main' },
      conversation: { mode: 'new' },
    }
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

  /** Creates one brand-new Antigravity conversation owned by this disposable test so `solve-agy-fork` can fork it safely. */
  private async seedAntigravityConversation(cwd: string): Promise<string> {
    const seedId = `seed-agy-${++this.minted}`
    const env = Object.fromEntries(Object.entries(this.env).filter((entry): entry is [string, string] => entry[1] !== undefined))
    const started = await this.tasks.start({
      kind: 'ticket-triage',
      title: 'Seed probe conversation',
      agent: { agentId: 'antigravity', accountId: 'main' },
      conversation: { mode: 'new' },
      cwd,
      readableDirs: [],
      prompt: 'This is a disposable Jamat fork-probe conversation. Remember token PROBE_FORK_7391. Do not call any tool. Reply with OK.',
      questions: false,
      tools: [],
      policy: { shell: 'deny', writes: 'none', approvals: 'ask' },
      result: null,
      input: 'trusted',
      link: { parentSessionId: null, terminal: {} },
    }, { taskId: seedId, env })
    if (!started.ok) throw new Error(`Seeding agy conversation failed: ${started.detail}`)
    await this.waitForTask(seedId)
    const info = this.tasks.info(seedId)
    if (info?.nativeSessionId === null || info?.nativeSessionId === undefined)
      throw new Error(`Seeded agy task ${seedId} did not confirm a conversation id (outcome=${JSON.stringify(info?.outcome)})`)
    return info.nativeSessionId
  }

  private async spawnRuntimePty(
    helperSessionId: string,
    launch: Parameters<SessionHostPort['runtimeCreate']>[0]['launch'],
  ): ReturnType<SessionHostPort['runtimeCreate']> {
    const record = this.records.get(helperSessionId)
    const hostRequire = createRequire(join(WorktreeAgentsProbe.repoRootConst, 'app-host/package.json'))
    const nodePty = hostRequire('node-pty') as {
      spawn(file: string, args: string[], options: { cwd: string; env: Record<string, string>; cols: number; rows: number }): PtyHandle
    }
    const env = Object.fromEntries(
      Object.entries({ ...this.env, ...launch.env }).filter((entry): entry is [string, string] => entry[1] !== undefined),
    )
    const pty = nodePty.spawn(launch.command, [...launch.args], {
      cwd: launch.cwd,
      env,
      cols: launch.cols ?? 140,
      rows: launch.rows ?? 40,
    })
    const mode = record?.agent?.launchMode
    const run: HelperTerminalRun = {
      sessionId: helperSessionId,
      agentId: (record?.agent?.agentId as AgentTaskAgentId | undefined) ?? this.activeAgentId,
      launchMode: mode === 'resume' || mode === 'fork' ? mode : 'new',
      forkedFrom: record?.agent?.forkParentId ?? null,
      nativeSessionId: record?.agent?.nativeSessionId ?? null,
      command: launch.command,
      args: [...launch.args],
      pty,
      output: '',
      exited: false,
      exitCode: null,
    }
    pty.onData((data) => {
      run.output = (run.output + data).slice(-64_000)
      if (WorktreeAgentsProbe.isQuota(data)) this.quotaError = 'Quota/rate limit seen in helper terminal output'
    })
    pty.onExit(({ exitCode }) => {
      run.exited = true
      run.exitCode = exitCode
    })
    this.helperRuns.set(helperSessionId, run)
    const now = Date.now()
    return {
      ok: true,
      value: {
        hostInstanceId: 'probe-host',
        session: {
          runtimeSessionId: helperSessionId,
          generation: 1,
          alive: true,
          pid: pty.pid,
          cols: launch.cols ?? 140,
          rows: launch.rows ?? 40,
          outputSeq: 0,
          outputEpoch: 1,
          lastOutputAt: null,
          startedAt: now,
        },
      },
    }
  }

  private async nativeConversationIdOf(run: HelperTerminalRun): Promise<string | null> {
    if (run.nativeSessionId !== null) return run.nativeSessionId
    const record = this.records.get(run.sessionId)
    const launchId = record?.agent?.identityLaunchId
    if (launchId !== undefined) {
      const confirmed = await this.antigravityStatusLine.identity(run.sessionId, launchId)
      if (confirmed?.nativeSessionId) {
        run.nativeSessionId = confirmed.nativeSessionId
        return confirmed.nativeSessionId
      }
    }
    const clean = run.output.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    const match = clean.match(/--conversation=([0-9a-f-]{36})/i)
    if (match?.[1]) {
      run.nativeSessionId = match[1]
      return match[1]
    }
    return null
  }

  private async readHelperDoneFromTranscript(run: HelperTerminalRun): Promise<{ conversationId: string | null; exitCode: number | null; output: string | null }> {
    if (run.agentId !== 'antigravity') return { conversationId: run.nativeSessionId, exitCode: null, output: null }
    const conversationId = await this.nativeConversationIdOf(run)
    if (conversationId === null) return { conversationId: null, exitCode: null, output: null }
    const transcriptFile = AntigravityConfigHome.transcriptFile(undefined, conversationId)
    if (!existsSync(transcriptFile)) return { conversationId, exitCode: null, output: null }
    const lines = readFileSync(transcriptFile, 'utf8').split(/\r?\n/).filter((line) => line.trim() !== '')
    let sawHelperDoneCall = false
    for (const line of lines) {
      try {
        const entry = JSON.parse(line) as { type?: string; exit_code?: number; content?: string; tool_calls?: Array<{ name?: string; args?: Record<string, string> }> }
        if (Array.isArray(entry.tool_calls) && entry.tool_calls.some((call) => call.name === 'run_command' && String(call.args?.CommandLine ?? '').includes('helper-done'))) {
          sawHelperDoneCall = true
          continue
        }
        if (sawHelperDoneCall && entry.type === 'GENERIC' && typeof entry.exit_code === 'number') {
          return { conversationId, exitCode: entry.exit_code, output: (entry.content ?? '').slice(0, 1_000) }
        }
      } catch {}
    }
    return { conversationId, exitCode: null, output: null }
  }

  private async waitForHelperCompletion(parentSessionId: string, run: HelperTerminalRun): Promise<void> {
    const deadline = Date.now() + WorktreeAgentsProbe.timeoutMillisecondsConst
    let settledAt: number | null = null
    while (Date.now() < deadline) {
      await this.drain()
      const state = this.records.get(parentSessionId)?.worktreeLifecycle
      const reported = this.helperDoneReported.get(parentSessionId)
      if (state?.step === 'reviewing' && state.waitHelper?.result !== undefined && reported?.responseSent === true) {
        if (settledAt === null) settledAt = Date.now()
        // Wait for the CLI process to finish receiving the HTTP reply and for the agent to observe its exit code,
        // instead of killing the PTY mid-request (which caused exit -1073741510 / STATUS_CONTROL_C_EXIT in r2633).
        const observed = await this.readHelperDoneFromTranscript(run)
        if (observed.exitCode !== null || run.exited || Date.now() - settledAt >= 15_000) return
      }
      if (this.quotaError !== null) return
      if (run.exited && this.detached.length === 0 && this.pendingRuns.length === 0) return
      await new Promise((resolveWait) => setTimeout(resolveWait, WorktreeAgentsProbe.pollMillisecondsConst))
    }
  }

  private killHelperRun(run: HelperTerminalRun): void {
    if (run.exited) return
    try { run.pty.kill() } catch {}
    if (process.platform === 'win32' && run.pty.pid > 0)
      spawnSync('taskkill', ['/F', '/T', '/PID', String(run.pty.pid)], { stdio: 'ignore', windowsHide: true })
    run.exited = true
  }

  private sessionsPort(): RemoteControlSessionsPort {
    const base = WorktreeAgentsProbe.unused<RemoteControlSessionsPort>('sessions')
    const snapshot = (): SessionsSnapshot => ({
      revision: 1,
      reconciled: true,
      host: { presence: 'running', hostInstanceId: 'probe-host', hostVersion: 'probe', liveCount: 1, lastStartError: null },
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
        if (key === 'reportWaitHelper')
          return async (sessionId: string, request: Parameters<FinishDriver['reportWaitHelper']>[1]) => {
            const answer = await this.driver.reportWaitHelper(sessionId, request)
            await this.drain()
            this.helperDoneReported.set(sessionId, { at: Date.now(), responseSent: true })
            return answer
          }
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

  private onTaskChanged(taskId: string): void {
    const info = this.tasks.info(taskId)
    if (info === null) return
    if (info.outcome?.kind === 'failed' && (info.outcome.error === 'usage-limit' || WorktreeAgentsProbe.isQuota(info.outcome.detail))) {
      this.quotaError = info.outcome.detail
      void this.tasks.cancelAll('consumer')
      return
    }
    if (info.outcome === null) return
    const owner = this.taskToParent.get(taskId)
    if (owner === undefined) return
    if (owner.role === 'merger') {
      const verdict = info.outcome.kind === 'completed'
        ? { kind: 'succeeded' as const }
        : { kind: 'failed' as const, reason: info.outcome.kind === 'failed' ? info.outcome.detail : info.outcome.kind }
      this.detached.push(this.driver.noteVerdict(owner.sessionId, verdict).then(() => undefined, (error: unknown) => {
        this.failures.push(`merger noteVerdict: ${ErrorText.of(error)}`)
      }))
    } else if (owner.role === 'resolver') {
      const verdict = info.outcome.kind === 'completed'
        ? { kind: 'succeeded' as const }
        : { kind: 'failed' as const, reason: info.outcome.kind === 'failed' ? info.outcome.detail : info.outcome.kind }
      this.detached.push(this.update.noteVerdict(owner.sessionId, verdict).then(() => undefined, (error: unknown) => {
        this.failures.push(`resolver noteVerdict: ${ErrorText.of(error)}`)
      }))
    }
  }

  private async waitForTask(taskId: string): Promise<void> {
    const timer = setTimeout(() => { void this.tasks.command(taskId, { kind: 'cancel' }, 'cli') }, WorktreeAgentsProbe.timeoutMillisecondsConst)
    let seq = 0
    const ended = this.tasks.whenEnded(taskId)
    try {
      for (let done = false; !done;) {
        done = await Promise.race([
          ended.then(() => true),
          new Promise<false>((resolvePoll) => setTimeout(() => resolvePoll(false), WorktreeAgentsProbe.pollMillisecondsConst)),
        ])
        seq = await this.captureEvents(taskId, seq)
        await this.answerPending(taskId)
      }
      await this.tasks.flush()
      await this.captureEvents(taskId, seq)
    } finally {
      clearTimeout(timer)
    }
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
        if (event.kind === 'state' && event.detail !== undefined && WorktreeAgentsProbe.isQuota(event.detail)) {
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
    const bucket = this.requestsByTask.get(taskId) ?? []
    this.requestsByTask.set(taskId, bucket)
    for (const request of info.pending) {
      if (this.handledRequests.has(request.requestId)) continue
      this.handledRequests.add(request.requestId)
      if (request.kind === 'permission') {
        const answeredWith = 'deny (probe denies non-allow-listed requests)'
        bucket.push({ at: new Date().toISOString(), requestId: request.requestId, kind: 'permission', summary: `${request.tool}: ${request.summary}`, answeredWith })
        await this.tasks.command(taskId, { kind: 'permission', requestId: request.requestId, allow: false, reason: 'Finish using only allowed commands and file edits.' }, 'cli')
      } else if (request.kind === 'question') {
        const answeredWith = 'Proceed autonomously and finish with your structured result.'
        bucket.push({ at: new Date().toISOString(), requestId: request.requestId, kind: 'question', summary: request.text, answeredWith })
        await this.tasks.command(taskId, { kind: 'answer', requestId: request.requestId, text: answeredWith }, 'cli')
      } else throw new Error(`Unknown pending request: ${JSON.stringify(request satisfies never)}`)
    }
  }

  private async drain(): Promise<void> {
    for (let round = 0; round < 50; round += 1) {
      if (this.detached.length === 0 && this.pendingRuns.length === 0) return
      await Promise.all(this.detached.splice(0))
      if (this.failures.length > 0) throw new Error(this.failures.splice(0).join('; '))
      for (const run of this.pendingRuns.splice(0)) await this.executeCheckRun(run)
    }
    throw new Error('Probe workflow did not settle within 50 continuations')
  }

  private async executeCheckRun(run: SessionRecord): Promise<void> {
    const commands = run.commands ?? []
    let exitCode = 0
    let output = ''
    for (const { command, cwd } of commands) {
      const result = await this.runShell(cwd, command)
      output += result.output
      if (result.code !== 0) { exitCode = result.code; break }
    }
    const parentId = run.scriptOf?.sessionId ?? ''
    if (parentId !== '' && run.scriptOf !== undefined) {
      const saved = await this.logs.write(parentId, run.sessionId, output)
      if (!saved.ok) throw new Error(saved.detail)
      await this.records.update(parentId, (parent) => ({
        ...parent,
        scriptRuns: [
          ...(parent.scriptRuns ?? []).filter((entry) => entry.runId !== run.sessionId),
          {
            runId: run.sessionId,
            phase: run.scriptOf!.phase,
            scriptId: run.scriptOf!.scriptId,
            name: run.scriptOf!.name,
            title: run.title,
            commands: [],
            startedAt: run.createdAt,
            endedAt: Date.now(),
            outcome: exitCode === 0 ? 'succeeded' : 'failed',
            exitCode,
            log: { state: 'saved', bytes: saved.bytes, truncated: false },
          },
        ],
      }))
    }
    await this.records.put({
      ...this.records.get(run.sessionId) ?? run,
      life: 'ended', binding: null, exitCode, exitReason: 'process-exit', endedAt: Date.now(),
    })
    await this.driver.noteVerdict(parentId, exitCode === 0 ? { kind: 'succeeded' } : { kind: 'failed', reason: `the run exited with ${exitCode}` })
  }

  private checkStepsOf(record: SessionRecord): SessionRecordScriptStep[] {
    const cwd = record.worktree?.worktreePath ?? ''
    return this.checks.map(({ name, command }) => {
      const step = { scriptId: 'declared' as const, name, commands: [{ command, cwd }] }
      return { ...step, key: ScriptChain.keyOf(step) }
    })
  }

  private async runSvn(cwd: string, args: readonly string[]): Promise<void> {
    const result = await this.svn.run(cwd, [...args])
    if (result.failure !== null || result.code !== 0)
      throw new Error(`svn ${args.join(' ')} failed (${result.code ?? result.failure}): ${result.stderr || result.stdout}`)
  }

  private runCommand(command: string, cwd: string, args: readonly string[]): Promise<void> {
    return new Promise((resolvePromise, reject) => {
      const child = spawn(command, [...args], { cwd, env: this.env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
      let out = ''
      child.stdout?.on('data', (chunk) => { out += String(chunk) })
      child.stderr?.on('data', (chunk) => { out += String(chunk) })
      child.once('error', reject)
      child.once('close', (code) => {
        if (code === 0) resolvePromise()
        else reject(new Error(`${command} ${args.join(' ')} exited ${code}: ${out}`))
      })
    })
  }

  private runShell(cwd: string, command: string): Promise<{ code: number; output: string }> {
    return new Promise((resolvePromise, reject) => {
      const child = spawn(process.platform === 'win32' ? 'cmd.exe' : '/bin/sh',
        process.platform === 'win32' ? ['/d', '/s', '/c', command] : ['-c', command],
        { cwd, env: this.env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
      let output = ''
      child.stdout?.on('data', (chunk) => { output += String(chunk) })
      child.stderr?.on('data', (chunk) => { output += String(chunk) })
      child.once('error', reject)
      child.once('close', (code) => resolvePromise({ code: code ?? 1, output }))
    })
  }

  private async waitForDriversExit(): Promise<void> {
    for (let waited = 0; this.registeredDrivers() > 0 && waited < WorktreeAgentsProbe.exitWaitMillisecondsConst; waited += WorktreeAgentsProbe.pollMillisecondsConst)
      await new Promise((resolveWait) => setTimeout(resolveWait, WorktreeAgentsProbe.pollMillisecondsConst))
  }

  private registeredDrivers(): number {
    const file = join(this.stateDir, 'agent-tasks', DriverRegister.fileNameConst)
    if (!existsSync(file)) return 0
    const entries: unknown = JSON.parse(readFileSync(file, 'utf8'))
    return Array.isArray(entries) ? entries.length : 0
  }

  private static toolsFrom(events: readonly AgentTaskEvent[]): string[] {
    const names: string[] = []
    for (const event of events)
      if (event.kind === 'tool' && event.status === 'started') names.push(`${event.tool}${event.summary ? `(${event.summary.slice(0, 80)})` : ''}`)
    return names
  }

  private static isQuota(detail: string): boolean {
    return /usage[ _-]?limit|quota[ _-]?exceeded|rate[ _-]?limit|out of (?:usage|quota|capacity)|resource_exhausted|hit your limit/i.test(detail)
  }

  private static unusedPorts(): Omit<RemoteControlDeps, 'system' | 'agentTasks' | 'onError'> {
    return {
      projects: WorktreeAgentsProbe.unused('projects'), sessions: WorktreeAgentsProbe.unused('sessions'), host: WorktreeAgentsProbe.unused('host'),
      groups: WorktreeAgentsProbe.unused('groups'), tabs: WorktreeAgentsProbe.unused('tabs'), terminal: WorktreeAgentsProbe.unused('terminal'),
      transcript: WorktreeAgentsProbe.unused('transcript'), agents: WorktreeAgentsProbe.unused('agents'),
    }
  }

  private static unused<T>(name: string): T {
    return new Proxy({}, { get: (_target, key) => () => { throw new Error(`${name}.${String(key)} is not part of this probe`) } }) as T
  }
}

void WorktreeAgentsProbe.main(process.argv.slice(2)).then((code) => { process.exitCode = code }, (error: unknown) => {
  console.error(error instanceof Error ? error.stack : String(error))
  process.exitCode = 1
})
