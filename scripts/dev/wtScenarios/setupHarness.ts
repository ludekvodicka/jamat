import { spawnSync } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { ProjectSetupManager } from '../../../lib-orchestrator/projectSetup/projectSetupManager.js'
import { SetupInputs } from '../../../lib-orchestrator/projectSetup/setupInputs.js'
import { SessionRecordsStore, type SessionRecord } from '../../../lib-orchestrator/sessionManager/worktreeSessionRecords.js'
import { CommandAgreement } from '../../../lib-orchestrator/sessionManager/scripts/commandAgreement.js'
import { CommandTrustStore } from '../../../lib-orchestrator/sessionManager/scripts/commandTrustStore.js'
import { ScriptChain } from '../../../lib-orchestrator/sessionManager/scripts/scriptChain.js'
import { ScriptLogStore, SessionScriptsManager } from '../../../lib-orchestrator/sessionManager/worktreeSessionScripts.js'
import type { SessionsOpResult } from '../../../lib-orchestrator/sessionManager/sessionManagerApi.types.js'
import { SvnInvoker } from '../../../lib-orchestrator/svn/svnInvoker.js'
import { SvnWorktreeManager } from '../../../lib-orchestrator/svn/svnWorktreeManager.js'
import { SvnWorktreeSeed } from '../../../lib-orchestrator/svn/svnWorktreeSeed.js'
import { SvnStepRunner } from '../../../lib-orchestrator/worktrees/svnStepRunner.js'
import { WorktreeLifecycleMigration } from '../../../lib-orchestrator/worktrees/worktreeLifecycleMigration.js'
import { SvnCheckoutStep } from '../../../lib-orchestrator/worktrees/worktreeProvision.js'
import { SvnFixtureRepository } from '../../smoke/svnWorktreeHarness.js'

export interface CheckoutOutputStub {
  /** Extra stdout text appended to real `svn checkout` output. */
  extraStdout?: string
  /** Extra stderr text appended to real `svn checkout` output. */
  extraStderr?: string
}

export interface SetupHarnessOptions {
  readonly name?: string
  readonly checkoutStub?: CheckoutOutputStub
  readonly slowCheckout?: boolean
}

export interface SetupCreateResult {
  readonly sessionId: string
  readonly worktreePath: string
  readonly revision: number
  readonly checkoutRunId: string
  readonly checkoutLog: string
  readonly setupExecuted: readonly { command: string; cwd: string; exitCode: number }[]
}

/**
 * Seam `setup-harness` + `checkout-output-stub`: composes CommandTrustStore, CommandAgreement,
 * ProjectSetupManager, SvnWorktreeSeed and SvnCheckoutStep over a disposable svnadmin repository.
 */
export class WtSetupHarness {
  readonly root: string
  readonly repository: SvnFixtureRepository
  readonly owner: string
  readonly recordsFile: string
  readonly logsDir: string
  readonly svn: SvnInvoker
  readonly records: SessionRecordsStore
  readonly logs: ScriptLogStore
  readonly scripts: SessionScriptsManager
  readonly trust: CommandTrustStore
  readonly agreement: CommandAgreement
  readonly setup: ProjectSetupManager
  readonly manager: SvnWorktreeManager
  readonly seeds: SvnWorktreeSeed
  readonly checkoutStep: SvnCheckoutStep
  private runCounter = 0

  private constructor(args: {
    root: string
    repository: SvnFixtureRepository
    owner: string
    recordsFile: string
    logsDir: string
    svn: SvnInvoker
    records: SessionRecordsStore
    logs: ScriptLogStore
    scripts: SessionScriptsManager
    trust: CommandTrustStore
    agreement: CommandAgreement
    setup: ProjectSetupManager
    manager: SvnWorktreeManager
    seeds: SvnWorktreeSeed
    checkoutStep: SvnCheckoutStep
  }) {
    this.root = args.root
    this.repository = args.repository
    this.owner = args.owner
    this.recordsFile = args.recordsFile
    this.logsDir = args.logsDir
    this.svn = args.svn
    this.records = args.records
    this.logs = args.logs
    this.scripts = args.scripts
    this.trust = args.trust
    this.agreement = args.agreement
    this.setup = args.setup
    this.manager = args.manager
    this.seeds = args.seeds
    this.checkoutStep = args.checkoutStep
  }

  static async open(root: string, options: SetupHarnessOptions = {}): Promise<WtSetupHarness> {
    const base = options.name === undefined ? root : join(root, options.name)
    await mkdir(base, { recursive: true })
    const svn = new SvnInvoker()
    if (options.checkoutStub !== undefined) {
      const stub = options.checkoutStub
      const rawRun = svn.run.bind(svn)
      svn.run = async (cwd, args, runOpts) => {
        const result = await rawRun(cwd, args, runOpts)
        const isCheckout = args.includes('checkout')
        if (!isCheckout) return result
        if (stub.extraStdout) runOpts?.onStdout?.(stub.extraStdout)
        if (stub.extraStderr) runOpts?.onStderr?.(stub.extraStderr)
        return {
          ...result,
          stdout: `${result.stdout}${stub.extraStdout ?? ''}`,
          stderr: `${result.stderr}${stub.extraStderr ?? ''}`,
        }
      }
    }
    const repoDir = join(base, 'repo')
    const repository = await SvnFixtureRepository.create(repoDir, svn)
    const owner = join(base, 'owner')
    await repository.run(base, ['checkout', repository.url, owner])
    await writeFile(join(owner, 'a.txt'), 'base\n', 'utf8')
    await repository.run(owner, ['add', 'a.txt'])
    await repository.run(owner, ['propset', 'svn:global-ignores', '.worktrees\n.checkpoints', '.'])
    await repository.run(owner, ['commit', '-m', '[Fixture] Seed setup owner'])
    await repository.run(owner, ['update'])

    const recordsFile = join(base, 'records.json')
    const logsDir = join(base, 'logs')
    const records = await SessionRecordsStore.load(recordsFile, { snapshotsDirectory: join(base, 'snapshots'), report: () => {} })
    const logs = new ScriptLogStore(logsDir)
    const unreachable = async (): Promise<never> => { throw new Error('Setup harness uses no Host') }
    const scripts = new SessionScriptsManager({
      records,
      logs,
      now: () => Date.now(),
      onCollapsed: () => {},
      report: () => {},
      host: { runtimeInspect: unreachable, runtimeRemove: unreachable, runtimeStop: unreachable },
    })
    const trust = CommandTrustStore.load(join(base, 'setup-trust.json'), () => {})
    const agreement = new CommandAgreement({ trust })
    const setup = new ProjectSetupManager({ platformSettingsOf: () => ({ node: { pnpm: { globalVirtualStore: false } } }) })
    const manager = new SvnWorktreeManager(svn)
    const seeds = new SvnWorktreeSeed(svn)
    let clock = Date.UTC(2026, 11, 16)
    const now = options.slowCheckout ? () => (clock += SvnWorktreeSeed.adoptMillisecondsConst) : () => Date.now()
    let counter = 0
    const runner = new SvnStepRunner({ records, scripts, svn, now, newId: () => `setup-run-${++counter}`, changed: () => {} })
    const checkoutStep = new SvnCheckoutStep({ records, runner, svn: manager, seed: seeds, now })

    return new WtSetupHarness({
      root: base,
      repository,
      owner,
      recordsFile,
      logsDir,
      svn,
      records,
      logs,
      scripts,
      trust,
      agreement,
      setup,
      manager,
      seeds,
      checkoutStep,
    })
  }

  /**
   * Reserves and checks out an SVN worktree through CommandAgreement + SvnCheckoutStep, then runs resolved setup commands.
   * Refuses before creating `.worktrees/<folder>` if the trust gate rejects `.worktree.json`.
   */
  async createWorktree(
    folder: string,
    opts: { acknowledge?: string; runSetup?: boolean; maxLogBytes?: number } = {},
  ): Promise<SessionsOpResult<SetupCreateResult>> {
    const read = await this.agreement.declared(this.owner)
    if (read.kind === 'unreadable' || read.kind === 'damaged')
      return { ok: false, code: 'invalid-spec', detail: read.problem }
    const gated = this.agreement.gate(this.owner, read, opts.acknowledge)
    if (gated !== null) return gated

    const reserved = await this.manager.reserve({ ownerDir: this.owner, folder })
    if (!reserved.ok) return { ok: false, code: 'op-rejected', detail: reserved.detail }
    const { worktreePath, url, baseRevision, directoryId } = reserved.value
    const checkout = ScriptChain.processStepOf('svn', 'checkout', {
      tool: 'svn',
      cwd: worktreePath,
      args: ['--non-interactive', ...SvnWorktreeManager.checkoutArgsOf(url, baseRevision, 'listed')],
    })
    const sessionId = `${folder}-${++this.runCounter}`
    const record: SessionRecord = {
      sessionId,
      kind: 'shell',
      title: folder,
      directory: { mode: 'adHoc', path: worktreePath },
      binding: null,
      life: 'starting',
      createdAt: Date.now(),
      worktree: {
        kind: 'svn',
        worktreePath,
        repositoryRoot: this.owner,
        branch: url,
        baseCommit: `r${baseRevision}`,
        ...(directoryId === null ? {} : { directoryId }),
      },
      pendingSetup: { local: true, setupSessionId: `${sessionId}-wait`, steps: [checkout], cursor: 0 },
    }
    await this.records.put({ ...record, worktreeLifecycle: WorktreeLifecycleMigration.fromOld(record)! })
    const checkoutRunId = await this.checkoutStep.run(sessionId, false)
    const logRead = await this.logs.read(sessionId, checkoutRunId, opts.maxLogBytes ?? 1_000_000)
    const checkoutLog = logRead?.text ?? ''

    const setupExecuted: { command: string; cwd: string; exitCode: number }[] = []
    if (opts.runSetup !== false) {
      const resolved = await this.setup.resolve(this.owner, this.owner, read.config)
      if (resolved.kind === 'setup') {
        for (const step of resolved.steps) {
          const stepCwd = step.cwd === '' ? worktreePath : join(worktreePath, step.cwd)
          const outcome = spawnSync(step.command, { cwd: stepCwd, shell: true, stdio: 'pipe', encoding: 'utf8' })
          setupExecuted.push({ command: step.command, cwd: stepCwd, exitCode: outcome.status ?? 1 })
        }
        const setupStep = {
          scriptId: 'setup' as const,
          name: 'Setup',
          commands: resolved.steps.map((s) => ({ command: s.command, cwd: join(worktreePath, s.cwd) })),
          key: 'setup',
        }
        const commandsDigest = SetupInputs.commands([setupStep])
        await this.records.update(sessionId, (latest) => ({
          ...latest,
          worktree: latest.worktree === undefined ? undefined : {
            ...latest.worktree,
            setupBaseline: {
              ...(commandsDigest === undefined ? {} : { commands: commandsDigest }),
              hashes: {},
              at: Date.now(),
            },
          },
        }))
      }
    }

    return {
      ok: true,
      value: {
        sessionId,
        worktreePath,
        revision: baseRevision,
        checkoutRunId,
        checkoutLog,
        setupExecuted,
      },
    }
  }

  async readFullLog(sessionId: string, runId: string): Promise<string> {
    const file = join(this.logsDir, sessionId, `${runId}.log`)
    return readFile(file, 'utf8')
  }
}
