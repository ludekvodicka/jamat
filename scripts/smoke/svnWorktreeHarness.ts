import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

import type { AgentTaskSpec } from '../../lib-orchestrator/agentTasks/agentTasksApi.types.js'
import { CommitTargets } from '../../lib-orchestrator/clientApi/commitTargets.js'
import { FileDiffComputer } from '../../lib-orchestrator/fileChangesManager/diff/fileDiffComputer.js'
import { FileChangesManager } from '../../lib-orchestrator/fileChangesManager/fileChangesManager.js'
import type { FileChangeEntry } from '../../lib-orchestrator/fileChangesManager/fileChangesManagerApi.types.js'
import { SessionSteps } from '../../lib-orchestrator/sessionManager/lifecycle/sessionSteps.js'
import { SessionWorkflows } from '../../lib-orchestrator/sessionManager/lifecycle/sessionWorkflows.js'
import { WorkerHandoffs } from '../../lib-orchestrator/sessionManager/notifies/workerHandoffs.js'
import type { SessionExitReason, SessionRecord, SessionRecordScriptStep } from '../../lib-orchestrator/sessionManager/records/sessionRecord.types.js'
import { SessionRecordsStore } from '../../lib-orchestrator/sessionManager/records/sessionRecordsStore.js'
import { CommandAgreement } from '../../lib-orchestrator/sessionManager/scripts/commandAgreement.js'
import { CommandTrustStore } from '../../lib-orchestrator/sessionManager/scripts/commandTrustStore.js'
import { DeclaredScripts } from '../../lib-orchestrator/sessionManager/scripts/declaredScripts.js'
import { ScriptChain } from '../../lib-orchestrator/sessionManager/scripts/scriptChain.js'
import { ScriptLogStore } from '../../lib-orchestrator/sessionManager/scripts/scriptLogStore.js'
import { SessionScriptsManager, type ScriptsHostPort } from '../../lib-orchestrator/sessionManager/scripts/sessionScriptsManager.js'
import type { SessionFinishPress, SessionsOpResult } from '../../lib-orchestrator/sessionManager/sessionManagerApi.types.js'
import { ProjectSetupManager } from '../../lib-orchestrator/projectSetup/projectSetupManager.js'
import { SetupInputs } from '../../lib-orchestrator/projectSetup/setupInputs.js'
import { CommandInvoker } from '../../lib-orchestrator/shared/commandInvoker.js'
import { ErrorText } from '../../lib-orchestrator/shared/errorText.js'
import { PathCompare } from '../../lib-orchestrator/shared/pathCompare.js'
import { SvnCommitGate } from '../../lib-orchestrator/svn/svnCommitGate.js'
import { SvnConflictResolutions } from '../../lib-orchestrator/svn/svnConflictResolutions.js'
import { SvnInvoker } from '../../lib-orchestrator/svn/svnInvoker.js'
import type { SvnSetupDirectoryOptions } from '../../lib-orchestrator/svn/svnSetupDirectory.js'
import { SvnWorktreeManager } from '../../lib-orchestrator/svn/svnWorktreeManager.js'
import type { AgentTaskRunRead, WorktreeAgentTaskChoice } from '../../lib-orchestrator/worktrees/worktreeAgentTasks.js'
import { SvnConflictFlow, SvnResolverLauncher } from '../../lib-orchestrator/worktrees/worktreeConflicts.js'
import { FinishDriver, FinishProjection, type SvnActionFlowDeps, SvnRevisionLabels, SvnWorktreeFinishFlow, SyncStep, type WorkerEvidence, WorkerLiveness } from '../../lib-orchestrator/worktrees/worktreeFinish.js'
import { LandedRows, MainCopyUpdate } from '../../lib-orchestrator/worktrees/worktreeLanding.js'
import { WorktreeLease } from '../../lib-orchestrator/worktrees/worktreeLease.js'
import { SvnWorktreeRemoval } from '../../lib-orchestrator/worktrees/worktreeRemoval.js'
import { WorktreeResultsStore } from '../../lib-orchestrator/worktrees/worktreeResults.js'
import { SvnStepRunner } from '../../lib-orchestrator/worktrees/svnStepRunner.js'
import type { FinishEnding } from '../../lib-orchestrator/worktrees/worktreeExecution.js'
import { WorktreeRecovery } from '../../lib-orchestrator/worktrees/worktreeRecovery.js'
import { WorktreeSvnCommands } from '../../lib-orchestrator/worktrees/worktreeSvnCommands.js'
import { WorktreeTransitions } from '../../lib-orchestrator/worktrees/worktreeTransitions.js'
/**
 * A disposable svnadmin repository below one temporary directory, and the working copies a case
 * checks out of it. Nothing here reaches a working copy outside that directory, and the root sets
 * `svn:global-ignores` itself, so no case depends on the SVN config of the PC.
 */
export class SvnFixtureRepository {
  readonly directory: string
  readonly url: string
  private readonly svn: SvnInvoker

  private constructor(directory: string, svn: SvnInvoker) {
    this.directory = directory
    this.url = pathToFileURL(directory).href
    this.svn = svn
  }

  /** A repository something else made, such as the conflict testbed's. */
  static at(directory: string, svn: SvnInvoker): SvnFixtureRepository {
    return new SvnFixtureRepository(directory, svn)
  }

  static async create(directory: string, svn: SvnInvoker): Promise<SvnFixtureRepository> {
    const created = await new CommandInvoker().run({ command: 'svnadmin', args: ['create', directory], cwd: join(directory, '..'), env: process.env })
    if (created.failure !== null || created.code !== 0) throw new Error(created.stderr || JSON.stringify(created))
    return new SvnFixtureRepository(directory, svn)
  }

  /** stdout of a command that must succeed. Commits carry a fixed author, so no fixture names the PC's user. */
  async run(cwd: string, args: string[]): Promise<string> {
    const author = args[0] === 'commit' || args[0] === 'mkdir' ? ['--username', 'fixture'] : []
    const result = await this.svn.run(cwd, [args[0], '--non-interactive', ...author, ...args.slice(1)])
    if (result.failure !== null || result.code !== 0)
      throw new Error(`svn ${args.join(' ')}: ${result.stderr || result.failure || result.code}`)
    return result.stdout
  }
}

export interface Capture {
  name: string
  text: string
}

export class FakeClock {
  private current: number

  constructor(initial = Date.UTC(2026, 11, 16)) {
    this.current = initial
  }

  now(): number {
    return this.current
  }

  advance(milliseconds: number): number {
    this.current += milliseconds
    return this.current
  }
}

export interface SmokeWorkState {
  idle(sessionId: string): boolean
  busyReason(sessionId: string, evidence?: WorkerEvidence): string | null
  readyCurrent(sessionId: string): Promise<boolean>
  pendingInput(sessionId: string): Promise<number>
  inhibit?(sessionId: string): Promise<{ release: () => void }>
}

export interface SwitchableWorkState extends SmokeWorkState {
  setBusy(reason: string | null): void
  setIdle(at?: number): void
  setReady(ready: boolean): void
  setPendingInput(count: number): void
  setChildBusy(reason: string | null): void
  readonly inhibitedCount: number
  readonly activeInhibits: number
}

export class SmokeWorkStates {
  static readonly idleTailMillisecondsConst = 15_000

  static switchable(
    initial: { busy?: string | null; ready?: boolean; pendingInput?: number; childBusy?: string | null; clock?: () => number } = {},
  ): SwitchableWorkState {
    let busy: string | null = initial.busy ?? null
    let idleSince: number | null = busy === null ? 0 : null
    let ready = initial.ready ?? true
    let pending = initial.pendingInput ?? 0
    let childBusy: string | null = initial.childBusy ?? null
    let inhibitedCount = 0
    let activeInhibits = 0
    const clock = initial.clock ?? (() => Date.now())

    const tailBusy = (): string | null => {
      if (childBusy !== null) return childBusy
      if (busy !== null) return busy
      if (idleSince !== null && clock() - idleSince < SmokeWorkStates.idleTailMillisecondsConst)
        return 'the worker finished writing less than 15 seconds ago'
      return null
    }

    return {
      idle: () => pending === 0 && tailBusy() === null,
      busyReason: (_sessionId, evidence) => {
        if (childBusy !== null) return childBusy
        if (evidence === 'ready') return null
        return tailBusy()
      },
      readyCurrent: async () => ready,
      pendingInput: async () => pending,
      inhibit: async () => {
        inhibitedCount += 1
        activeInhibits += 1
        let released = false
        return {
          release: () => {
            if (released) return
            released = true
            activeInhibits -= 1
          },
        }
      },
      setBusy: (reason) => {
        busy = reason
        idleSince = reason === null ? clock() : null
      },
      setIdle: (at) => {
        busy = null
        idleSince = at ?? clock()
      },
      setReady: (value) => { ready = value },
      setPendingInput: (count) => { pending = count },
      setChildBusy: (reason) => { childBusy = reason },
      get inhibitedCount() { return inhibitedCount },
      get activeInhibits() { return activeInhibits },
    }
  }
}

/** A stand-in the test replaces with the product part (catalog Part 2, "Stand-ins of the harness"). */
export type SmokeProductionPart = 'outside-change' | 'checks' | 'liveness' | 'host'

export interface SmokeTaskOutcome {
  verdict?: { kind: 'succeeded' } | { kind: 'failed'; reason: string }
  confirmed?: boolean
  settleMerged?: boolean
  stayLive?: boolean
  refused?: { code: 'invalid-spec' | 'op-rejected'; detail: string }
}

export interface SmokeSpentProposal {
  readonly sessionId: string
  readonly roots: readonly { scopeRoot: string; revisions: readonly string[] }[]
  readonly proven: boolean
  readonly ending?: FinishEnding
}

export interface SmokeSvnActionsOptions {
  backupExcludes?: readonly string[] | (() => readonly string[])
  backupLimitBytes?: number
  backupCopy?: SvnSetupDirectoryOptions['copy']
  backupOptions?: () => SvnSetupDirectoryOptions
  workState?: SmokeWorkState
  clock?: () => number
  callerKind?: 'window' | 'cli'
  production?: readonly SmokeProductionPart[]
  captureCheckOutput?: boolean
  host?: ScriptsHostPort
  checkRunLife?: 'ended' | 'lost' | 'live'
  resumeWorker?: (sessionId: string) => Promise<SessionsOpResult>
  /** Seam `delayed-worker-end`: keeps a stopped worker record `live` for this duration before flipping to `ended`. */
  delayedWorkerEndMs?: number
  awaitEndedBudgetMs?: number
  onProposalsSpent?: (spent: SmokeSpentProposal) => void
  onStepChanged?: () => void
  beforeUpdateMain?: (cwd: string) => Promise<void>
}

/** Real SVN writes use the same leased lifecycle as production; only checks and agent delivery are scripted. */
export class SmokeSvnActions {
  /** Every harness of this process, so the test root outlives the detached work that writes into it. */
  private static readonly instances = new Set<SmokeSvnActions>()
  readonly flow: FinishDriver
  readonly startAsync: FinishDriver['start']
  readonly sync: SyncStep
  readonly update: MainCopyUpdate
  readonly commands: WorktreeSvnCommands
  readonly finisher: SvnWorktreeFinishFlow
  readonly landedRows: LandedRows
  readonly handoffs: WorkerHandoffs
  readonly scripts: SessionScriptsManager
  readonly steps: SessionSteps
  readonly removal: SvnWorktreeRemoval
  readonly trust: CommandTrustStore
  readonly agreement: CommandAgreement
  readonly workerLiveness: WorkerLiveness | null
  readonly livenessNotifications: { sessionId: string; text: string }[] = []
  readonly spentProposals: SmokeSpentProposal[] = []
  onProposalsSpent: ((spent: SmokeSpentProposal) => void) | null = null
  onTask: ((spec: AgentTaskSpec, runId: string) => Promise<SmokeTaskOutcome | null>) | null = null
  taskRunOfOverride: ((runId: string) => AgentTaskRunRead | null) | null = null
  stopRunOverride: ((id: string, manuallyStopped?: boolean) => Promise<boolean>) | null = null
  beforeUpdateMain: ((cwd: string) => Promise<void>) | null = null
  afterProtect: SvnActionFlowDeps['afterProtect'] | null = null
  beforeOverrideRecordWrite: ((info: { sessionId: string; path: string; side: 'mine' | 'incoming' }) => Promise<void>) | null = null
  beforeMergerStart: ((info: { sessionId: string; runId: string }) => Promise<void>) | null = null
  lastWaitHelperLaunch: { parentSessionId: string; cwd: string; writeRoot?: string; title: string; prompt: string } | null = null
  resumeWorker: (sessionId: string) => Promise<SessionsOpResult>
  checkRunLife: 'ended' | 'lost' | 'live'
  private readonly hostActive: boolean
  private readonly delayedWorkerEndMs: number
  private readonly awaitEndedBudgetMs: number
  private readonly pendingStopTimers = new Map<string, ReturnType<typeof setTimeout>>()
  /** Where every ending of this harness writes its durable result. */
  readonly results: WorktreeResultsStore
  /** The roots actually published, in order. */
  readonly opened: string[] = []
  /** The workflow of the parent as each run starts: its badge, then each step as `title: state`. */
  readonly workflows: string[][] = []
  readonly ended = new Set<string>()
  /** The main copies a committed ending or an UPDATE asked the manager to read again. */
  readonly landedDue: string[] = []
  decision: { of: (scopeRoot: string) => 'commit' | 'cancel' } = { of: () => 'commit' }
  /** What the resolver or merger task does in the directory it runs in; null: no agent task can run here. */
  resolve: ((cwd: string) => Promise<void>) | null = null
  /** The prompt of every resolver and merger task started, in order. */
  readonly prompts: string[] = []
  /** The agent task runs this harness started, as the task-run reader answers them. */
  private readonly tasks = new Map<string, AgentTaskRunRead>()
  /** The agreed install a Finish runs by itself when dependency inputs changed (`after/setup`); null: none. */
  install: SessionRecordScriptStep | null = null
  /** The `scripts.after` checks a press freezes, as name and one shell command in the worktree. */
  checksOf: () => { name: string; command: string }[] = () => []
  /** Runs inside each check before its command, with the count of checks run so far. */
  onCheck: ((count: number) => Promise<void>) | null = null
  onCheckEnded: ((parentId: string) => Promise<void>) | null = null
  /** How many check runs ended. */
  checkRuns = 0
  idleFallback = false
  readonly now: () => number
  private readonly advanceFallback: (milliseconds: number) => void
  private readonly callerKind: 'window' | 'cli'
  private readonly captureCheckOutput: boolean
  private readonly pendingMergers: (() => Promise<void>)[] = []
  beforePublication: ((cwd: string) => Promise<void>) | null = null
  beforeSync: ((sessionId: string) => Promise<void>) | null = null
  lostPublicationResponse = false
  afterPublication: ((cwd: string) => Promise<void>) | null = null
  private readonly records: SessionRecordsStore
  private readonly manager: SvnWorktreeManager
  readonly leasedManager: SvnWorktreeManager
  private readonly logs: ScriptLogStore
  private readonly svn: SvnInvoker
  /** Each detached continuation, handled when it is detached: a failure lands in `failures`, never unhandled. */
  private readonly detached: Promise<void>[] = []
  private readonly failures: string[] = []
  private readonly pendingRuns: SessionRecord[] = []
  private minted = 0
  private readonly runPrefix = randomUUID()

  constructor(records: SessionRecordsStore, manager: SvnWorktreeManager, svn: SvnInvoker, logs: string, options?: SmokeSvnActionsOptions) {
    this.records = records
    this.manager = manager
    this.logs = new ScriptLogStore(logs)
    this.svn = svn
    this.callerKind = options?.callerKind ?? 'window'
    this.captureCheckOutput = options?.captureCheckOutput ?? true
    this.hostActive = options?.host !== undefined || (options?.production?.includes('host') ?? false)
    this.checkRunLife = options?.checkRunLife ?? 'ended'
    this.resumeWorker = options?.resumeWorker ?? (async () => ({ ok: true, value: undefined }))
    this.delayedWorkerEndMs = options?.delayedWorkerEndMs ?? 0
    this.awaitEndedBudgetMs = options?.awaitEndedBudgetMs ?? Math.max(10_000, this.delayedWorkerEndMs + 5_000)
    this.onProposalsSpent = options?.onProposalsSpent ?? null
    this.beforeUpdateMain = options?.beforeUpdateMain ?? null
    const baseClock = options?.clock ?? (() => Date.now())
    let fallbackMs = 0
    this.now = () => baseClock() + fallbackMs
    this.advanceFallback = (milliseconds) => { fallbackMs += milliseconds }
    SmokeSvnActions.instances.add(this)
    this.results = new WorktreeResultsStore(`${logs}-results`, { now: this.now, logs: new ScriptLogStore(logs), report: () => undefined })
    const steps = new SessionSteps({ changed: () => options?.onStepChanged?.(), now: this.now })
    this.steps = steps
    const removal = new SvnWorktreeRemoval({ records, skillRoots: [], svn: manager, onQueue: (work) => work(), changed: () => options?.onStepChanged?.(), steps, now: this.now })
    this.removal = removal
    const ended = (sessionId: string): void => { this.ended.add(sessionId) }
    const unavailable = async (): Promise<never> => { throw new Error('SVN smoke does not use the Host') }
    const scripts = new SessionScriptsManager({ records, logs: this.logs,
      host: options?.host ?? { runtimeInspect: unavailable, runtimeRemove: unavailable, runtimeStop: unavailable },
      onCollapsed: () => {}, report: () => {}, now: this.now })
    this.scripts = scripts
    this.trust = CommandTrustStore.load(join(logs, '..', 'setup-trust.json'), () => {})
    this.agreement = new CommandAgreement({ trust: this.trust })
    const setupManager = new ProjectSetupManager({ platformSettingsOf: () => ({ node: { pnpm: { globalVirtualStore: false } } }) })
    const productionOutside = options?.production?.includes('outside-change') ?? false
    const productionChecks = options?.production?.includes('checks') ?? false
    const lease = new WorktreeLease('svn-smoke', () => [], undefined, undefined, this.now)
    const commands = new WorktreeSvnCommands(svn, lease, async (root, reason) => {
      if (productionOutside) {
        const record = records.list().find((item) => item.worktree !== undefined
          && PathCompare.comparable(item.worktree.worktreePath) === PathCompare.comparable(root))
        if (record?.worktreeLifecycle === undefined || !WorktreeTransitions.guardsSvnState(record.worktreeLifecycle))
          return 'accept'
        await records.update(record.sessionId, (latest) => {
          const before = latest.worktreeLifecycle
          if (before === undefined) return null
          return {
            ...latest,
            worktreeLifecycle: {
              ...before,
              version: before.version + 1,
              phase: 'waiting',
              wait: { kind: 'changed-outside', reason, at: this.now() },
            },
          }
        })
        return 'stop'
      }
      for (const record of records.list())
        if (record.worktreeLifecycle !== undefined && record.worktree?.worktreePath === root)
          await records.update(record.sessionId, (latest) => ({ ...latest, worktreeLifecycle: { ...latest.worktreeLifecycle!, phase: 'waiting',
            version: latest.worktreeLifecycle!.version + 1, wait: { kind: 'changed-outside', reason, at: this.now() } } }))
      return 'stop'
    })
    this.commands = commands
    const rawExcludes = options?.backupExcludes
    const backupExcludes: () => readonly string[] = typeof rawExcludes === 'function'
      ? rawExcludes
      : () => rawExcludes ?? []
    const backupOptions: () => SvnSetupDirectoryOptions = options?.backupOptions ?? (() => ({
      ...options?.backupLimitBytes === undefined ? {} : { maximumBytes: options.backupLimitBytes },
      ...options?.backupCopy === undefined ? {} : { copy: options.backupCopy },
    }))
    manager = new SvnWorktreeManager(commands, undefined, undefined, backupExcludes, backupOptions)
    this.leasedManager = manager
    this.landedRows = new LandedRows({ svn: manager, now: this.now })
    this.workerLiveness = options?.production?.includes('liveness')
      ? new WorkerLiveness({
        records,
        resume: (sessionId) => this.resumeWorker(sessionId),
        redeliver: async () => {},
        notify: async (sessionId, text) => { this.livenessNotifications.push({ sessionId, text }) },
        now: this.now,
      })
      : null
    const deps: SvnActionFlowDeps = {
      runner: new SvnStepRunner({ records, scripts, lease, svn: { run: async (cwd, args, options) => { if (args[0] === 'commit') await this.beforePublication?.(cwd); if (args[0] === 'update') await this.beforeUpdateMain?.(cwd); const result = await commands.run(cwd, args, options); if (args[0] === 'commit' && result.code === 0) { this.opened.push(cwd); await this.afterPublication?.(cwd); if (this.lostPublicationResponse) { this.lostPublicationResponse = false; return { ...result, code: 1, stdout: '', stderr: 'SVN E170013: fixture lost response after server publication' } } } return result } }, now: this.now, newId: () => `smoke-${this.runPrefix}-${++this.minted}`, changed: () => {} }),
      logs: new ScriptLogStore(logs),
      records,
      svn: manager,
      labels: new SvnRevisionLabels(manager),
      removal,
      resolver: {
        briefs: new ScriptLogStore(logs),
        withMarkers: (root, paths) => SvnResolverLauncher.markersIn(root, paths),
        cli: () => ({ ok: true as const, command: 'jamat-v3' }),
        instance: { configIdentity: 'smoke', channel: 'development' },
      },
      resolutions: new SvnConflictResolutions({ svn: commands, afterFilesChanged: (root) => commands.accept(root), markersIn: (root, paths) => SvnResolverLauncher.markersIn(root, paths), now: this.now }),
      results: this.results,
      startRun: (spec, runId) => this.startTask(spec, runId),
      startWaitHelper: async (request) => {
        this.lastWaitHelperLaunch = request
        const helperId = `smoke-${this.runPrefix}-${++this.minted}`
        await records.put({
          sessionId: helperId, kind: 'agent', title: request.title, createdAt: this.now(), life: 'live', binding: null,
          directory: { mode: 'adHoc', path: request.cwd },
          parent: { sessionId: request.parentSessionId, kind: 'worker' },
          agent: { agentId: 'claude', launchMode: 'new', initialPrompt: request.prompt,
            ...request.writeRoot === undefined ? {} : { writeRoot: request.writeRoot } },
        })
        return { ok: true, value: { sessionId: helperId, title: request.title } }
      },
      taskChoice: async () => this.taskChoice(),
      taskRunOf: (runId) => this.taskRunOfOverride?.(runId) ?? this.tasks.get(runId) ?? null,
      stopRun: (id, manuallyStopped) => this.stopRunOverride ? this.stopRunOverride(id, manuallyStopped) : scripts.confirmStopped(id, manuallyStopped),
      stopRefusal: (id) => scripts.stopRefusalOf(id),

      ended,
      landedDue: (mainCopy) => { this.landedDue.push(mainCopy) },
      afterProtect: async (context) => { await this.afterProtect?.(context) },
      proposalsSpent: (sessionId, spent) => {
        const entry: SmokeSpentProposal = { sessionId, roots: spent.roots, proven: spent.proven, ...(spent.ending === undefined ? {} : { ending: spent.ending }) }
        this.spentProposals.push(entry)
        this.onProposalsSpent?.(entry)
      },
      detach: (work, what) => { this.detached.push(work.then(() => undefined, (error: unknown) => { this.failures.push(`${what}: ${ErrorText.of(error)}`) })) },
      changed: () => undefined,
      steps,
      runs: { launch: async (run) => { this.pendingRuns.push(run); return { ok: true, value: undefined } } },
      checks: {
        declaredAfter: async (record, acknowledge) => {
          if (!productionChecks)
            return { ok: true, steps: this.checkStepsOf(record), ...this.install === null ? {} : { install: this.install } }
          const worktree = record.worktree
          if (worktree === undefined) return { ok: true, steps: [] }
          const projectRoot = worktree.repositoryRoot
          const read = await this.agreement.declared(projectRoot)
          if (read.kind === 'unreadable' || read.kind === 'damaged')
            return { ok: false, result: { ok: false, code: 'invalid-spec', detail: read.problem } }
          const gated = this.agreement.gate(projectRoot, read, acknowledge)
          if (gated !== null) return { ok: false, result: gated }
          const after = read.value?.scripts.after ?? []
          const resolved = await setupManager.resolve(worktree.worktreePath, worktree.worktreePath, read.config)
          let install: SessionRecordScriptStep | undefined
          let environment: string | undefined
          if (resolved.kind === 'setup') {
            const installStep: SessionRecordScriptStep = {
              scriptId: 'setup',
              name: 'setup',
              commands: resolved.steps.map((step) => ({ command: step.command, cwd: resolve(worktree.worktreePath, step.cwd) })),
              key: '',
            }
            installStep.key = ScriptChain.keyOf(installStep)
            install = installStep
            environment = SetupInputs.commands([installStep])
          }
          if (after.length === 0)
            return { ok: true, steps: [], ...(environment === undefined ? {} : { environment }), ...(install === undefined ? {} : { install }) }
          const steps = DeclaredScripts.stepsOf(after, {
            projectRoot,
            repositoryRoot: worktree.repositoryRoot,
            worktreePath: worktree.worktreePath,
          })
          if (!steps.ok) return { ok: false, result: { ok: false, code: 'invalid-spec', detail: steps.problem } }
          return { ok: true, steps: steps.steps, ...(environment === undefined ? {} : { environment }), ...(install === undefined ? {} : { install }) }
        },
      },
      stop: async (id) => {
        if (this.delayedWorkerEndMs > 0) {
          if (!this.pendingStopTimers.has(id)) {
            const timer = setTimeout(() => {
              this.pendingStopTimers.delete(id)
              void records.update(id, (record) => ({ ...record, life: 'ended', exitReason: 'stopped', endedAt: this.now() }))
            }, this.delayedWorkerEndMs)
            this.pendingStopTimers.set(id, timer)
          }
          return { ok: true, value: undefined }
        }
        await records.update(id, (record) => ({ ...record, life: 'ended', exitReason: 'stopped', endedAt: this.now() }))
        return { ok: true, value: undefined }
      },
      report: () => undefined,
      newId: () => `smoke-${this.runPrefix}-${++this.minted}`,
      now: this.now,
    }
    const conflicts = new SvnConflictFlow({ svn: manager, briefs: this.logs, handover: this.results, resolutions: deps.resolutions,
      savedDirectoryOf: (id) => this.results.savedDirectoryOf(id), withMarkers: deps.resolver.withMarkers, now: deps.now })
    const handoffs = new WorkerHandoffs(() => records, (_record, args) => WorkerHandoffs.lineOf('jamat-v3', [], args, 'posix'))
    this.handoffs = handoffs
    const workState = options?.workState
    const terminals = {
      inhibit: (sessionId: string) => workState?.inhibit ? workState.inhibit(sessionId) : Promise.resolve({ release: () => {} }),
      pendingInput: (sessionId: string) => workState ? workState.pendingInput(sessionId) : Promise.resolve(0),
    }
    const busyReason = (sessionId: string, evidence?: WorkerEvidence): string | null => workState ? workState.busyReason(sessionId, evidence) : null
    const idle = (sessionId: string): boolean => workState ? workState.idle(sessionId) : true
    const ready = { current: (sessionId: string) => workState ? workState.readyCurrent(sessionId) : Promise.resolve(true) }
    const sync = new SyncStep({ records, svn: manager, runner: deps.runner, commands, conflicts, handoffs, ready,
      busyReason, reading: async () => {}, terminals, changed: () => {}, now: this.now })
    const rawSyncRun = sync.run.bind(sync)
    sync.run = async (sessionId, trigger, confirmed) => {
      if (trigger === 'finish') await this.beforeSync?.(sessionId)
      return rawSyncRun(sessionId, trigger, confirmed)
    }
    this.sync = sync
    const update = new MainCopyUpdate({ ...deps, lease, commands })
    this.update = update
    const awaitEnded = async (sessionId: string): Promise<boolean> => {
      if (this.delayedWorkerEndMs <= 0) return true
      const deadline = Date.now() + this.awaitEndedBudgetMs
      while (Date.now() < deadline) {
        const life = records.get(sessionId)?.life
        if (life !== 'live' && life !== 'starting') return true
        await new Promise((r) => setTimeout(r, 40))
      }
      const life = records.get(sessionId)?.life
      return life !== 'live' && life !== 'starting'
    }
    this.flow = new FinishDriver({ ...deps, commands, sync, update,
      handoffs,
      idle, busyReason, reading: async () => {}, terminals, awaitExit: async () => true, awaitEnded,
      liveness: (sessionId, completedStep) => this.workerLiveness ? this.workerLiveness.run(sessionId, completedStep) : Promise.resolve(),
      beforeOverrideRecordWrite: (info) => this.beforeOverrideRecordWrite ? this.beforeOverrideRecordWrite(info) : Promise.resolve(),
      beforeMergerStart: (info) => this.beforeMergerStart ? this.beforeMergerStart(info) : Promise.resolve() })
    // A press answers before its steps run (2026-10-30); the scenarios judge what the steps left behind.
    const press = this.flow.start.bind(this.flow)
    this.startAsync = press
    this.flow.start = async (sessionId, finishPress) => {
      const answer = await press(sessionId, finishPress)
      if (finishPress.keepWaiting !== true) await this.flow.settled(sessionId)
      return answer
    }
    this.finisher = new SvnWorktreeFinishFlow({
      records,
      svn: manager,
      removal,
      actions: { start: (sessionId, press) => this.flow.start(sessionId, press), settled: (sessionId) => this.flow.settled(sessionId) },
      labels: new SvnRevisionLabels(manager),
      results: this.results,
      changed: () => undefined,
      steps,
      ended,
      landedDue: (mainCopy) => { this.landedDue.push(mainCopy) },
      report: () => undefined,
      now: this.now,
    })
  }

  /** A landed row: the worktree went after a commit, the session stays, not completed, and nothing removed it. */
  landed(sessionId: string, mainCopy: string): boolean {
    const record = this.records.get(sessionId)
    const landing = record === null ? null : LandedRows.landingOf(record)
    return record !== null && record.worktree === undefined && record.completed === undefined && landing !== null
      && landing.mainCopy === mainCopy && !this.ended.has(sessionId) && this.landedDue.includes(mainCopy)
  }

  /** A press of Commit, answered once the action is written, then every stage until it waits or ended. */
  async finish(sessionId: string, options: { select?: (rows: FileChangeEntry[]) => readonly FileChangeEntry[]; message?: string;
    messageSource?: SessionFinishPress['messageSource']; acknowledgedFindings?: SessionFinishPress['acknowledgedFindings'] } = {}): Promise<{ answer: SessionsOpResult<{ actionId: string | null }>; outcome: SessionRecord['worktreeOutcome']; action: SessionRecord['svnAction'] }> {
    const beforeStart = this.records.get(sessionId)?.worktreeLifecycle
    const resolving = beforeStart?.step === 'worker-resolving'
    const hadMerger = beforeStart?.execution?.merger !== undefined
    const started = await this.flow.start(sessionId, { choice: 'commit', requestedBy: this.callerKind })
    await this.settled()
    const afterStart = this.records.get(sessionId)?.worktreeLifecycle
    const mergerRan = !hadMerger && afterStart?.execution?.merger !== undefined
    if (this.idleFallback && (afterStart?.wait?.kind === 'conflict-person' || mergerRan || await this.fallback(sessionId) || resolving && afterStart?.step === 'reviewing')) {
      const record = this.records.get(sessionId)
      return { answer: started, outcome: record?.worktreeOutcome, action: record === null ? undefined : FinishProjection.action(record) }
    }
    const before = this.records.get(sessionId)
    const root = before?.worktree?.worktreePath
    if (!started.ok || root === undefined)
      return { answer: started, outcome: before?.worktreeOutcome, action: before === null ? undefined : FinishProjection.action(before) }
    const changes = root === undefined ? null : await this.manager.reviewRoots(root)
    if (changes !== null && !changes.ok) throw new Error(changes.detail)
    const selection: string[] = []
    const baseline = before?.worktree?.setupBaseline
    const hashes = root !== undefined && baseline !== undefined ? await this.manager.commitHashes(root, Object.keys(baseline.hashes)) : null
    const setup = new Set(hashes?.ok && baseline !== undefined ? Object.keys(baseline.hashes)
      .filter((path) => hashes.value[path] === baseline.hashes[path]).map((path) => join(root!, path)) : [])
    for (const scope of changes?.value ?? []) {
      if (this.decision.of(scope.path) === 'cancel') continue
      const view = await new FileChangesManager({ diffExecutor: new FileDiffComputer() }).workingTree({ sessionId, cwd: scope.path, agent: null, worktree: null }, 'svn', true)
      if (!view.ok) throw new Error(view.detail)
      const rows = CommitTargets.eligible(view.value).filter((entry) =>
        !(changes?.value ?? []).some((other) => other.path.startsWith(scope.path + sep)
          && (entry.path === other.path || entry.path.startsWith(other.path + sep))))
        .map((entry) => setup.has(entry.path) ? { ...entry, origin: 'setup' as const } : entry)
      selection.push(...(options.select?.(rows) ?? rows.filter((row) => !SvnCommitGate.sidecarPattern.test(row.displayPath)))
        .map((entry) => entry.path))
    }
    const state = this.records.get(sessionId)?.worktreeLifecycle
    const approve = state?.step === 'reviewing'
    const answer = await this.finisher.finish(sessionId, { choice: 'commit', requestedBy: 'window', reviewVersion: state?.version,
      ...approve && selection.length > 0 ? { selection, message: options.message ?? '[Smoke] Apply selected changes',
        messageSource: options.messageSource ?? 'person-local', acknowledgedFindings: options.acknowledgedFindings,
        ...state?.review?.repositories && state.review.repositories.length > 1 ? { repositories: state.review.repositories.map((row) => ({ ...row, message: `${row.expectedPrefix} Apply selected changes`, source: options.messageSource ?? 'person-local', acknowledged: options.acknowledgedFindings ?? [] })) } : {} }
        : approve && (changes?.value.every((scope) => scope.changed.length === 0) ?? false) ? { selection: [], message: '' } : {} })
    await this.settled()
    const record = this.records.get(sessionId)
    return { answer, outcome: record?.worktreeOutcome, action: record === null ? undefined : FinishProjection.action(record) }
  }

  async discard(sessionId: string) {
    const result = await this.flow.start(sessionId, { choice: 'discard', requestedBy: 'window' })
    await this.settled()
    return result
  }

  async settled(): Promise<void> {
    for (let round = 0; round < 100; round += 1) {
      if (this.detached.length === 0 && this.pendingRuns.length === 0 && this.pendingMergers.length === 0) return
      await this.joined()
      for (const run of this.pendingRuns.splice(0)) await this.launch(run)
      for (const merger of this.pendingMergers.splice(0)) await merger()
    }
    throw new Error('The smoke action did not settle within 100 continuations')
  }

  /**
   * Awaits the detached work of every harness, including what a scenario left running when it threw,
   * and names each failure. The runner calls this before it removes the test root.
   */
  static async drained(): Promise<string[]> {
    const failures: string[] = []
    for (const actions of SmokeSvnActions.instances) {
      for (let round = 0; round < 100 && actions.detached.length > 0; round += 1) await Promise.all(actions.detached.splice(0))
      if (actions.detached.length > 0) failures.push('Detached work did not settle within 100 continuations')
      failures.push(...actions.failures.splice(0))
    }
    return failures
  }

  private async joined(): Promise<void> {
    await Promise.all(this.detached.splice(0))
    if (this.failures.length > 0) throw new Error(`FAILED: detached work: ${this.failures.splice(0).join('; ')}`)
  }

  private async fallback(sessionId: string): Promise<boolean> {
    const state = this.records.get(sessionId)?.worktreeLifecycle
    if (state?.step !== 'worker-resolving' || state.wait !== undefined || state.execution?.merger !== undefined) return false
    // Each observation is fresh; a single twenty-minute clock jump is intentionally not idle proof.
    for (let round = 0; round < 140; round += 1) {
      this.advanceFallback(9_000)
      await this.flow.drive(sessionId)
      await this.settled()
      const current = this.records.get(sessionId)?.worktreeLifecycle
      if (current?.step !== 'worker-resolving' || current.wait !== undefined || current.execution?.merger !== undefined) return true
    }
    throw new Error('The worker idle fallback did not settle within twenty-one simulated minutes')
  }

  /**
   * What the reconcile pass does for a relaunch on the lock pace: once its wait is over, the action
   * is driven again, until it no longer waits for one.
   */
  async relaunches(sessionId: string): Promise<number> {
    let relaunched = 0
    for (let round = 0; round < 10; round += 1) {
      const retryAt = this.records.get(sessionId)?.svnAction?.retryAt
      if (retryAt === undefined) return relaunched
      await new Promise((resolve) => setTimeout(resolve, Math.max(0, retryAt - Date.now()) + 50))
      await this.flow.drive(sessionId)
      await this.settled()
      relaunched += 1
    }
    throw new Error(`The action of ${sessionId} kept waiting for a relaunch`)
  }

  private checkStepsOf(record: SessionRecord): SessionRecordScriptStep[] {
    const cwd = record.worktree?.worktreePath ?? ''
    return this.checksOf().map(({ name, command }) => {
      const step = { scriptId: 'declared' as const, name, commands: [{ command, cwd }] }
      return { ...step, key: ScriptChain.keyOf(step) }
    })
  }

  private async launch(run: SessionRecord): Promise<SessionsOpResult> {
    const cwd = run.directory.mode === 'adHoc' ? run.directory.path : ''
    const parent = this.records.get(run.scriptOf?.sessionId ?? '')
    const workflow = parent === null ? null : SessionWorkflows.of(parent, (runId) => this.records.get(runId))
    if (workflow !== null)
      this.workflows.push([workflow.badge, ...workflow.rounds.flatMap((round) => round.steps.map((step) => `${step.title}: ${step.state}`))])
    const process = run.process
    const parentId = run.scriptOf?.sessionId ?? ''
    const retainHostBinding = process === undefined && this.hostActive
    if (retainHostBinding && this.checkRunLife === 'live') {
      this.checkRuns += 1
      await this.onCheck?.(this.checkRuns)
      await this.logs.write(parentId, run.sessionId, 'running\n')
      await this.records.put({
        ...this.records.get(run.sessionId) ?? run,
        life: 'live',
        binding: { hostInstanceId: 'stub-host', generation: 1 },
        pendingOperationId: undefined,
        pendingOperationKind: undefined,
      })
      return { ok: true, value: undefined }
    }
    let exitCode: number
    if (process === undefined) {
      const result = await this.check(run)
      exitCode = result.exitCode
      await this.saveRun(run, exitCode, result.output)
    }
    else if (process.tool === 'svn') {
      const outcome = await this.svn.run(cwd, process.args)
      exitCode = outcome.failure === null ? outcome.code ?? 1 : 1
      await this.saveRun(run, exitCode, outcome.stdout + outcome.stderr)
      if (process.args[0] === 'commit' && exitCode === 0) this.opened.push(cwd)
    }
    else if (process.tool === 'jamat-cli') throw new Error('Retired review runs must not be launched')
    else throw new Error(`Unknown run tool: ${JSON.stringify(process.tool satisfies never)}`)
    await this.records.put({ ...this.records.get(run.sessionId) ?? run,
      life: retainHostBinding ? this.checkRunLife : 'ended',
      binding: retainHostBinding ? { hostInstanceId: 'stub-host', generation: 1 } : null,
      pendingOperationId: undefined, pendingOperationKind: undefined,
      exitCode, exitReason: retainHostBinding && this.checkRunLife === 'lost' ? 'host-lost' : 'process-exit', endedAt: this.now() })
    if (process === undefined) await this.onCheckEnded?.(parentId)
    await this.flow.noteVerdict(parentId, exitCode === 0 ? { kind: 'succeeded' } : { kind: 'failed', reason: `the run exited with ${exitCode}` })
    return { ok: true, value: undefined }
  }

  /** A declared check: each command in a shell in its own directory, as the Host runs it through cmd.exe. */
  private async check(run: SessionRecord): Promise<{ exitCode: number; output: string }> {
    const commands = run.commands ?? []
    if (commands.length === 0) throw new Error(`The smoke runs no run without a command: ${run.title}`)
    this.checkRuns += 1
    await this.onCheck?.(this.checkRuns)
    const nonInteractive = run.scriptOf?.phase === 'after' && run.scriptOf.scriptId === 'setup'
    const env = nonInteractive
      ? { ...process.env, CI: process.env.CI ?? 'true', pnpm_config_confirm_modules_purging: process.env.pnpm_config_confirm_modules_purging ?? 'false' }
      : process.env
    const chunks: string[] = []
    for (const { command, cwd } of commands) {
      if (this.captureCheckOutput) {
        const outcome = spawnSync(command, { cwd, shell: true, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', env })
        if (outcome.stdout) chunks.push(outcome.stdout)
        if (outcome.stderr) chunks.push(outcome.stderr)
        if (outcome.status !== 0) {
          const exitCode = outcome.status ?? 1
          return { exitCode, output: chunks.join('') || `Declared check exited with ${exitCode}` }
        }
      }
      else {
        const outcome = spawnSync(command, { cwd, shell: true, stdio: 'ignore', env })
        if (outcome.status !== 0) {
          const exitCode = outcome.status ?? 1
          return { exitCode, output: `Declared check exited with ${exitCode}` }
        }
      }
    }
    return { exitCode: 0, output: chunks.join('') || 'Declared check exited with 0' }
  }

  private async saveRun(run: SessionRecord, exitCode: number, text: string): Promise<void> {
    const saved = await this.logs.write(run.scriptOf!.sessionId, run.sessionId, text)
    if (!saved.ok) throw new Error(saved.detail)
    await this.records.update(run.scriptOf!.sessionId, (parent) => ({ ...parent, scriptRuns: [...parent.scriptRuns ?? [], {
      runId: run.sessionId, phase: run.scriptOf!.phase, scriptId: run.scriptOf!.scriptId, name: run.scriptOf!.name,
      title: run.title, commands: [], startedAt: run.createdAt, endedAt: this.now(),
      outcome: exitCode === 0 ? 'succeeded' : 'failed', exitCode, log: { state: 'saved', bytes: saved.bytes, truncated: false },
    }] }))
  }

  /** Every driver enforces every rule here; with no scripted resolver no driver runs, and the proposal names why. */
  private taskChoice(): WorktreeAgentTaskChoice {
    const capabilities = { efforts: [], result: 'native' as const, fork: true, forkStored: false, terminalTools: true,
      enforces: { shellDeny: true, shellAsk: true, writesNone: true, writePaths: true } }
    return { capabilitiesOf: () => this.resolve === null && this.onTask === null ? null : capabilities, effortFor: () => undefined, yoloFor: () => false, fallbacks: async () => [{ agentId: 'claude' as const, accountId: 'main' }] }
  }

  setTaskRun(runId: string, read: AgentTaskRunRead): void {
    this.tasks.set(runId, read)
  }

  async recover(): Promise<void> {
    const recovery = new WorktreeRecovery({
      records: this.records,
      commit: (sessionId, entry) => this.flow.recoverCommit(sessionId, entry),
      step: (sessionId, entry) => this.flow.recoverStep(sessionId, entry),
      before: async () => true,
      resume: (sessionId) => this.flow.due(sessionId),
      report: () => {},
      now: this.now,
    })
    await recovery.run()
    await this.settled()
  }

  /**
   * The resolver (an UPDATE) or the merger (a worktree Finish) as a fake agent task: the scripted edit
   * in its directory, then its end as a completed task, judged like a task run. The merger here settles
   * what it merged as `conflict_decide` does, by the merger, and the check after it settles the rest.
   */
  private async startTask(spec: AgentTaskSpec, runId: string): Promise<SessionsOpResult<{ sessionId: string }>> {
    const parentId = spec.link.parentSessionId
    if (parentId === null) throw new Error('A resolver task needs a parent session')
    this.prompts.push(spec.prompt)
    if (this.onTask !== null) {
      this.tasks.set(runId, { life: 'live', confirmed: true, createdAt: this.now(), endedAt: null })
      const execute = async (): Promise<SessionsOpResult<{ sessionId: string }>> => {
        const outcome = await this.onTask!(spec, runId)
        if (outcome === null) return { ok: true, value: { sessionId: runId } }
        if (outcome.refused !== undefined) return { ok: false, code: outcome.refused.code, detail: outcome.refused.detail }
        const confirmed = outcome.confirmed ?? true
        if (outcome.stayLive === true) {
          this.tasks.set(runId, { life: 'live', confirmed, createdAt: this.tasks.get(runId)!.createdAt, endedAt: null })
          return { ok: true, value: { sessionId: runId } }
        }
        if (spec.kind === 'svn-merger' && outcome.settleMerged !== false) {
          const set = this.records.get(parentId)?.worktreeLifecycle?.syncConflictSet
          for (const entry of set?.entries ?? []) {
            if (entry.state === 'settled' || entry.kind !== 'text' || (await SvnResolverLauncher.markersIn(spec.cwd, [entry.path])).length > 0) continue
            const settled = await this.flow.resolveConflict(parentId, { path: entry.path, option: 'merged', confirm: false, requestedBy: 'cli', by: 'merger' })
            if (!settled.ok) throw new Error(`The scripted merger could not settle ${entry.path}: ${settled.detail}`)
          }
        }
        this.tasks.set(runId, { life: 'ended', confirmed, createdAt: this.tasks.get(runId)!.createdAt, endedAt: this.now() })
        await this.flow.noteVerdict(parentId, outcome.verdict ?? { kind: 'succeeded' })
        if (spec.kind === 'svn-merger') await this.flow.drive(parentId)
        return { ok: true, value: { sessionId: runId } }
      }
      if (spec.kind === 'svn-merger') {
        this.pendingMergers.push(async () => { await execute() })
        return { ok: true, value: { sessionId: runId } }
      }
      return execute()
    }
    const resolve = this.resolve
    if (resolve === null) throw new Error('A resolver task was started with no driver')
    this.tasks.set(runId, { life: 'live', confirmed: true, createdAt: this.now(), endedAt: null })
    const ended = async (): Promise<void> => {
      this.tasks.set(runId, { life: 'ended', confirmed: true, createdAt: this.tasks.get(runId)!.createdAt, endedAt: this.now() })
      await this.flow.noteVerdict(parentId, { kind: 'succeeded' })
    }
    if (spec.kind === 'svn-merger') {
      this.pendingMergers.push(async () => {
        await resolve(spec.cwd)
        const set = this.records.get(parentId)?.worktreeLifecycle?.syncConflictSet
        for (const entry of set?.entries ?? []) {
          if (entry.state === 'settled' || entry.kind !== 'text' || (await SvnResolverLauncher.markersIn(spec.cwd, [entry.path])).length > 0) continue
          const settled = await this.flow.resolveConflict(parentId, { path: entry.path, option: 'merged', confirm: false, requestedBy: 'cli', by: 'merger' })
          if (!settled.ok) throw new Error(`The scripted merger could not settle ${entry.path}: ${settled.detail}`)
        }
        await ended()
        await this.flow.drive(parentId)
      })
      return { ok: true, value: { sessionId: runId } }
    }
    await resolve(spec.cwd)
    await ended()
    return { ok: true, value: { sessionId: runId } }
  }

}

export interface WtFixtureWorktree {
  sessionId: string
  worktreePath: string
}

/** Disposable SVN repository, main copy, second working copy and SmokeSvnActions for hand-only scenario tests. */
export class WtScenarioHarness {
  readonly root: string
  readonly repository: SvnFixtureRepository
  readonly owner: string
  readonly other: string
  readonly recordsFile: string
  readonly logsDir: string
  readonly svn: SvnInvoker
  readonly backupExcludes: string[]
  readonly backupOptions: SvnSetupDirectoryOptions
  records: SessionRecordsStore
  manager: SvnWorktreeManager
  actions: SmokeSvnActions
  private readonly counts = new Map<string, number>()
  private readonly options: SmokeSvnActionsOptions | undefined

  private constructor(
    root: string,
    repository: SvnFixtureRepository,
    owner: string,
    other: string,
    recordsFile: string,
    logsDir: string,
    svn: SvnInvoker,
    records: SessionRecordsStore,
    manager: SvnWorktreeManager,
    actions: SmokeSvnActions,
    backupExcludes: string[],
    backupOptions: SvnSetupDirectoryOptions,
    options?: SmokeSvnActionsOptions,
  ) {
    this.root = root
    this.repository = repository
    this.owner = owner
    this.other = other
    this.recordsFile = recordsFile
    this.logsDir = logsDir
    this.svn = svn
    this.backupExcludes = backupExcludes
    this.backupOptions = backupOptions
    this.records = records
    this.manager = manager
    this.actions = actions
    this.options = options
    const run = svn.run.bind(svn)
    svn.run = (cwd, args, opts) => {
      this.counts.set(args[0], (this.counts.get(args[0]) ?? 0) + 1)
      return run(cwd, args, opts)
    }
  }

  addBackupExclude(pattern: string): void {
    const trimmed = pattern.trim()
    if (trimmed !== '' && !this.backupExcludes.includes(trimmed)) this.backupExcludes.push(trimmed)
  }

  static async open(root: string, options?: SmokeSvnActionsOptions & { name?: string }): Promise<WtScenarioHarness> {
    const base = options?.name ? join(root, options.name) : root
    await mkdir(base, { recursive: true })
    const svn = new SvnInvoker()
    const repoDir = join(base, 'repo')
    const repository = await SvnFixtureRepository.create(repoDir, svn)
    const owner = join(base, 'owner')
    const other = join(base, 'other')
    await repository.run(base, ['checkout', repository.url, owner])
    await mkdir(join(owner, 'dir'), { recursive: true })
    await writeFile(join(owner, 'a.txt'), 'line 1\nline 2\n', 'utf8')
    await writeFile(join(owner, 'delete.txt'), 'delete me\n', 'utf8')
    await writeFile(join(owner, 'dir', 'x.txt'), 'x\n', 'utf8')
    await repository.run(owner, ['add', 'a.txt', 'delete.txt', 'dir'])
    await repository.run(owner, ['propset', 'svn:global-ignores', '.worktrees\n.checkpoints', '.'])
    await repository.run(owner, ['commit', '-m', '[Fixture] Initial files'])
    await repository.run(owner, ['update'])
    await repository.run(base, ['checkout', repository.url, other])
    const recordsFile = join(base, 'records.json')
    const snapshotsDirectory = join(base, 'snapshots')
    const logsDir = join(base, 'logs')
    const records = await SessionRecordsStore.load(recordsFile, { snapshotsDirectory, report: () => {} })
    const backupExcludes = Array.isArray(options?.backupExcludes) ? [...options.backupExcludes] : []
    const backupOptions: SvnSetupDirectoryOptions = {
      ...options?.backupLimitBytes === undefined ? {} : { maximumBytes: options.backupLimitBytes },
      ...options?.backupCopy === undefined ? {} : { copy: options.backupCopy },
    }
    const excludesReader = typeof options?.backupExcludes === 'function' ? options.backupExcludes : () => backupExcludes
    const optionsReader = options?.backupOptions ?? (() => backupOptions)
    const manager = new SvnWorktreeManager(svn, undefined, undefined, excludesReader, optionsReader)
    const actions = new SmokeSvnActions(records, manager, svn, logsDir, { ...options, backupExcludes: excludesReader, backupOptions: optionsReader })
    return new WtScenarioHarness(base, repository, owner, other, recordsFile, logsDir, svn, records, manager, actions, backupExcludes, backupOptions, { ...options, backupExcludes: excludesReader, backupOptions: optionsReader })
  }

  svnCalls(subcommand: string): number {
    return this.counts.get(subcommand) ?? 0
  }

  totalSvnCalls(): number {
    let total = 0
    for (const count of this.counts.values()) total += count
    return total
  }

  resetSvnCalls(): void {
    this.counts.clear()
  }

  async killWorker(sessionId: string, reason: SessionExitReason = 'process-exit'): Promise<void> {
    const now = this.options?.clock ? this.options.clock() : Date.now()
    await this.records.update(sessionId, (record) => ({
      ...record, life: 'ended', binding: null, exitReason: reason, stopRequested: undefined, endedAt: now,
    }))
    if (this.actions.workerLiveness !== null)
      await this.actions.workerLiveness.observe(this.records.list(), () => {})
  }

  async reopenWorker(sessionId: string): Promise<void> {
    await this.records.update(sessionId, (record) => ({
      ...record, life: 'live', exitReason: undefined, endedAt: undefined, stopRequested: undefined,
    }))
    if (this.actions.workerLiveness !== null)
      await this.actions.workerLiveness.reopened(sessionId)
    await this.actions.flow.drive(sessionId)
    await this.actions.settled()
  }

  async createWorktree(
    sessionId: string,
    opts: {
      live?: boolean
      editA?: string | null
      callerNotify?: { sessionId: string; text: string }
      ticket?: SessionRecord['ticket']
      agentId?: 'claude' | 'codex' | 'antigravity'
      nativeSessionId?: string
    } = {},
  ): Promise<WtFixtureWorktree> {
    const live = opts.live ?? false
    const created = await this.manager.create({ ownerDir: this.owner, folder: sessionId })
    if (!created.ok) throw new Error(`createWorktree(${sessionId}): ${created.detail}`)
    const worktreePath = created.value.worktreePath
    if (opts.editA !== null)
      await writeFile(join(worktreePath, 'a.txt'), opts.editA ?? 'line 1\nworker edit\n', 'utf8')
    const now = this.options?.clock ? this.options.clock() : Date.now()
    await this.records.put({
      sessionId,
      kind: 'agent',
      title: `Session ${sessionId}`,
      createdAt: now,
      life: live ? 'live' : 'ended',
      binding: null,
      directory: { mode: 'adHoc', path: worktreePath },
      agent: {
        agentId: opts.agentId ?? 'claude',
        launchMode: 'new',
        ...(opts.nativeSessionId === undefined ? {} : { nativeSessionId: opts.nativeSessionId, nativeSessionIdSource: 'claude-statusline' as const }),
      },
      ...(opts.ticket === undefined ? {} : { ticket: opts.ticket }),
      worktree: {
        kind: 'svn',
        worktreePath,
        repositoryRoot: this.owner,
        branch: created.value.url,
        baseCommit: `r${created.value.baseRevision}`,
        agentStartedAt: now,
        ...(created.value.directoryId === null ? {} : { directoryId: created.value.directoryId }),
        ...(opts.callerNotify === undefined ? {} : { caller: { notify: opts.callerNotify } }),
      },
      worktreeLifecycle: {
        version: 0,
        actionId: null,
        phase: 'active',
        outOfDate: 0,
        journal: [],
        facts: { worker: { liveness: live ? 'alive' : 'stopped', resumeFailures: 0 } },
      },
    })
    return { sessionId, worktreePath }
  }

  /** Fixture F7: commits a conflicting change in `other` and writes a conflicting local edit in `worktreePath`. */
  async setupConflict(
    worktreePath: string,
    relativePath = 'a.txt',
    opts: { worker?: string; incoming?: string; message?: string } = {},
  ): Promise<void> {
    await this.incomingCommit(relativePath, opts.incoming ?? 'line 1\nincoming conflict change\n', opts.message ?? '[Fixture] Conflicting incoming change')
    const target = join(worktreePath, relativePath)
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, opts.worker ?? 'line 1\nworker conflict change\n', 'utf8')
  }

  /** Fixture F5: writes a local main-copy edit over a path that a worktree will land. */
  async addMainCopyOverlap(relativePath: string, content: string): Promise<void> {
    const target = join(this.owner, relativePath)
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, content, 'utf8')
  }

  /** Fixture F2 helper: adds one floating external repository mounted at `mountName` in owner. */
  async addFloatingExternal(
    mountName: string,
    repoName: string,
    fileName: string,
    content = 'base external\n',
  ): Promise<{ repo: SvnFixtureRepository; otherExt: string }> {
    const extRepo = await SvnFixtureRepository.create(join(this.root, repoName), this.svn)
    const extSeed = join(this.root, `${repoName}-seed`)
    await extRepo.run(this.root, ['checkout', extRepo.url, extSeed])
    await writeFile(join(extSeed, fileName), content, 'utf8')
    await extRepo.run(extSeed, ['add', fileName])
    await extRepo.run(extSeed, ['commit', '-m', `[${mountName}] Initial`])
    await extRepo.run(extSeed, ['update'])
    await this.repository.run(this.owner, ['update'])
    const existing = await this.svn.run(this.owner, ['propget', 'svn:externals', '.'])
    const prev = existing.code === 0 ? existing.stdout.trim() : ''
    const next = prev.length > 0 ? `${prev}\n${extRepo.url} ${mountName}` : `${extRepo.url} ${mountName}`
    await this.repository.run(this.owner, ['propset', 'svn:externals', next, '.'])
    await this.repository.run(this.owner, ['commit', '-m', `[Fixture] Add floating external ${mountName}`])
    await this.repository.run(this.owner, ['update'])
    await this.repository.run(this.other, ['update'])
    return { repo: extRepo, otherExt: extSeed }
  }

  async incomingCommit(relativePath: string, content: string, message = '[Fixture] Incoming change'): Promise<void> {
    await this.repository.run(this.other, ['update'])
    const target = join(this.other, relativePath)
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, content, 'utf8')
    const status = await this.repository.run(this.other, ['status', '--', relativePath])
    if (status.trim().startsWith('?')) await this.repository.run(this.other, ['add', '--parents', '--', relativePath])
    await this.repository.run(this.other, ['commit', '-m', message])
  }

  async reload(overrides?: SmokeSvnActionsOptions): Promise<SmokeSvnActions> {
    const snapshotsDirectory = join(this.root, 'snapshots')
    this.records = await SessionRecordsStore.load(this.recordsFile, { snapshotsDirectory, report: () => {} })
    this.actions = new SmokeSvnActions(this.records, this.manager, this.svn, this.logsDir, { ...this.options, ...overrides })
    return this.actions
  }

  record(sessionId: string): SessionRecord | null {
    return this.records.get(sessionId)
  }

  lifecycle(sessionId: string): SessionRecord['worktreeLifecycle'] {
    return this.records.get(sessionId)?.worktreeLifecycle
  }

  workflow(sessionId: string) {
    const record = this.records.get(sessionId)
    return record === null ? null : SessionWorkflows.of(record, (runId) => this.records.get(runId))
  }

  async approveReview(
    sessionId: string,
    opts: {
      message?: string
      requestedBy?: 'window' | 'cli'
      confirmWorking?: true
      selection?: readonly string[]
      ending?: FinishEnding
    } = {},
  ): Promise<SessionsOpResult<{ actionId: string | null }>> {
    const record = this.records.get(sessionId)
    const state = record?.worktreeLifecycle
    const root = record?.worktree?.worktreePath
    if (state?.review === undefined || root === undefined) throw new Error(`No open review for ${sessionId}`)
    const selection = (opts.selection ?? state.review.selection).map((path) => join(root, path))
    const repositories = state.review.repositories && state.review.repositories.length > 1
      ? state.review.repositories.map((row) => ({
        ...row,
        message: `${row.expectedPrefix} ${opts.message?.replace(/^\[[^\]]+\]\s*/, '') ?? 'Publish approved changes'}`,
        source: 'person-local' as const,
        acknowledged: [],
      }))
      : undefined
    const answer = await this.actions.flow.start(sessionId, {
      choice: 'commit',
      requestedBy: opts.requestedBy ?? 'window',
      reviewVersion: state.version,
      selection,
      message: opts.message ?? '[Fixture] Publish approved changes',
      messageSource: 'person-local',
      confirmWorking: opts.confirmWorking,
      ...(opts.ending === undefined ? {} : { ending: opts.ending }),
      ...(repositories === undefined ? {} : { repositories }),
    })
    await this.actions.settled()
    return answer
  }
}
