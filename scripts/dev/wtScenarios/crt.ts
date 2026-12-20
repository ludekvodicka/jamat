import { spawnSync } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

import { SetupFamilies } from '../../../lib-orchestrator/projectSetup/setupFamilies.js'
import { Reconciler } from '../../../lib-orchestrator/sessionManager/lifecycle/reconciler.js'
import { ScriptRunLauncher } from '../../../lib-orchestrator/sessionManager/lifecycle/scriptRunLauncher.js'
import { SetupFlow } from '../../../lib-orchestrator/sessionManager/lifecycle/setupFlow.js'
import { SetupWorkflow } from '../../../lib-orchestrator/sessionManager/lifecycle/setupWorkflow.js'
import { ScriptChain } from '../../../lib-orchestrator/sessionManager/scripts/scriptChain.js'
import { SessionScriptsManager } from '../../../lib-orchestrator/sessionManager/worktreeSessionScripts.js'
import { type SessionRecord } from '../../../lib-orchestrator/sessionManager/worktreeSessionRecords.js'
import { WorkStateMonitor } from '../../../lib-orchestrator/sessionManager/workState/workStateMonitor.js'
import { SvnWorktreeManager } from '../../../lib-orchestrator/svn/svnWorktreeManager.js'
import { SvnWorktreeSeed } from '../../../lib-orchestrator/svn/svnWorktreeSeed.js'
import { WorkerIdle } from '../../../lib-orchestrator/worktrees/worktreeFinish.js'
import { WorktreeLifecycleMigration } from '../../../lib-orchestrator/worktrees/worktreeLifecycleMigration.js'
import { FakeClock, WtScenarioHarness } from '../../smoke/svnWorktreeHarness.js'
import type { WtScenarioTest } from '../wtScenarioRegistry.js'
import { AgentModes } from './agentModes.js'
import { HostRuntimeStub } from './hostStub.js'
import { WtSetupHarness } from './setupHarness.js'

/** Drives a `SetupFlow` + `ScriptRunLauncher` + `SessionScriptsManager` + `Reconciler` pair against `HostRuntimeStub`. */
async function driveReconcile(
  harness: WtSetupHarness,
  host: HostRuntimeStub,
  scripts: SessionScriptsManager,
  flow: SetupFlow,
  replayed: string[],
  now: () => number,
): Promise<void> {
  for (let pass = 0; pass < 6; pass += 1) {
    const listed = await host.runtimeList()
    if (!listed.ok) throw new Error(listed.detail)
    const changes = Reconciler.plan(harness.records.list(), listed.value, now())
    if (changes.length === 0) break
    let progress = false
    for (const change of changes) {
      if (change.kind === 'mark-ended') {
        await harness.records.update(change.sessionId, (record) => ({
          ...record,
          life: 'ended',
          binding: change.binding,
          exitCode: change.exitCode,
          exitReason: change.exitReason,
          endedAt: change.endedAt,
          pendingOperationId: undefined,
          pendingOperationKind: undefined,
          pendingSetup: undefined,
        }))
        progress = true
      } else if (change.kind === 'script-failed' && change.gate === 'before') {
        if (await flow.applyBeforeFailed(change.sessionId, change.reason)) progress = true
      } else if (change.kind === 'script-succeeded' && change.gate === 'before') {
        await flow.applyBeforeSucceeded(change.sessionId)
        progress = true
      } else if (change.kind === 'settle-script-run') {
        if (await scripts.settle(change.runId)) progress = true
      } else if (change.kind === 'collapse-script-run') {
        if (await scripts.collapse(change.runId)) progress = true
      } else if (change.kind === 'retry-launch') {
        replayed.push(change.sessionId)
        await harness.records.update(change.sessionId, (record) => ({
          ...record,
          life: 'live',
          binding: { hostInstanceId: 'stub-host', generation: 1 },
          pendingOperationId: undefined,
          pendingOperationKind: undefined,
        }))
        progress = true
      }
    }
    if (!progress) break
  }
}

export const crtTests: readonly WtScenarioTest[] = [
  {
    id: 'T-WS-CRT-01',
    level: 'H',
    async run(t) {
      // Variant 1: Host-backed setup run ends without exit code (and no retained Host output), then Retry setup recovers from populated WT at r<reserved>.
      // Variant 2: Blocking before-script run ends without exit code (with retained output), then Retry setup recovers without re-running checkout or setup.
      for (const variant of ['setup', 'before-script'] as const) {
        const harness = await WtSetupHarness.open(t.root, { name: `crt01-${variant}` })
        await writeFile(join(harness.owner, '.worktree.json'), JSON.stringify({
          setup: ['node -e "process.exit(0)"'],
          ...(variant === 'before-script' ? { scripts: { before: [{ name: 'codegen', command: 'node -e "process.exit(0)"' }] } } : {}),
        }, null, 2), 'utf8')
        await harness.repository.run(harness.owner, ['add', '.worktree.json'])
        await harness.repository.run(harness.owner, ['commit', '-m', `[Fixture] Add ${variant} config`])
        await harness.repository.run(harness.owner, ['update'])
        const declared = await harness.agreement.declared(harness.owner)
        if (declared.kind !== 'read' || declared.value === null) throw new Error('Could not read .worktree.json')
        harness.trust.acknowledge(harness.owner, declared.value.hash)

        let clock = Date.UTC(2026, 11, 16)
        const now = () => (clock += 1_000)
        const host = new HostRuntimeStub({ now })
        if (variant === 'setup') {
          host.enqueueOutcome({ kind: 'end-without-code', missingOnInspect: true })
          host.enqueueOutcome({ kind: 'exit', exitCode: 0, screenLines: ['setup ok on retry'] })
        } else {
          host.enqueueOutcome({ kind: 'exit', exitCode: 0, screenLines: ['setup ok'] })
          host.enqueueOutcome({ kind: 'end-without-code', screenLines: ['codegen started', 'terminated unexpectedly'] })
          host.enqueueOutcome({ kind: 'exit', exitCode: 0, screenLines: ['codegen ok on retry'] })
        }
        const scripts = new SessionScriptsManager({
          records: harness.records,
          host,
          logs: harness.logs,
          onCollapsed: () => {},
          report: () => {},
          now,
        })
        const launcher = new ScriptRunLauncher({
          host,
          launch: {
            plannedLaunch: (record) => ({
              cwd: record.commands?.[0]?.cwd ?? harness.owner,
              command: record.commands?.[0]?.command ?? 'node -e 0',
              args: [],
              env: {},
              cols: 120,
              rows: 30,
            }),
            launchProblem: () => null,
            bindLive: async (record, result) => harness.records.update(record.sessionId, (current) => ({
              ...current,
              life: 'live',
              binding: { hostInstanceId: result.hostInstanceId, generation: result.session.generation },
              pendingOperationId: undefined,
              pendingOperationKind: undefined,
            })),
            endRefused: async (record, detail) => {
              await harness.records.update(record.sessionId, (current) => ({ ...current, life: 'ended', endedAt: now(), endedReason: detail }))
            },
            markLaunchWait: async () => {},
          },
        })
        const replayed: string[] = []
        const detached: Promise<unknown>[] = []
        let id = 0
        const flow = new SetupFlow({
          records: harness.records,
          setup: harness.setup,
          svn: harness.manager,
          localBefore: harness.checkoutStep,
          detach: (work) => { detached.push(work) },
          agreement: harness.agreement,
          scripts,
          runs: launcher,
          launch: {
            replayLaunch: async (change) => {
              replayed.push(change.sessionId)
              await harness.records.update(change.sessionId, (current) => ({
                ...current,
                life: 'live',
                binding: { hostInstanceId: 'stub-host', generation: 1 },
                pendingOperationId: undefined,
                pendingOperationKind: undefined,
              }))
              return null
            },
            unrecordedWorktree: () => ({ ok: false, code: 'records-latched', detail: 'unrecorded' }),
            startRefusal: async () => null,
          },
          worktrees: { purgeReserved: async () => ({ ok: true, value: undefined }) },
          report: () => {},
          newId: () => `crt01-${variant}-${++id}`,
          now,
        })

        const reserved = await harness.manager.reserve({ ownerDir: harness.owner, folder: `wt-crt01-${variant}` })
        if (!reserved.ok) throw new Error(reserved.detail)
        const { worktreePath, url, baseRevision, directoryId } = reserved.value
        const checkoutStep = ScriptChain.processStepOf('svn', 'checkout', {
          tool: 'svn',
          cwd: worktreePath,
          args: ['--non-interactive', ...SvnWorktreeManager.checkoutArgsOf(url, baseRevision, 'listed')],
        })
        const plan = await flow.beforePlanFor(harness.owner, harness.owner, worktreePath, 'project', false)
        if (plan.kind !== 'run') throw new Error(`Expected setup plan, got ${JSON.stringify(plan)}`)
        const worktree = {
          kind: 'svn' as const,
          worktreePath,
          repositoryRoot: harness.owner,
          branch: url,
          baseCommit: `r${baseRevision}`,
          ...(directoryId === null ? {} : { directoryId }),
        }
        const parent: SessionRecord = {
          sessionId: `parent-${variant}`,
          kind: 'shell',
          title: `CRT01 ${variant}`,
          directory: { mode: 'adHoc', path: worktreePath },
          binding: null,
          life: 'starting',
          createdAt: now(),
          pendingOperationId: `op-${variant}`,
          pendingOperationKind: 'create',
          worktree,
        }
        parent.worktreeLifecycle = WorktreeLifecycleMigration.fromOld(parent) ?? undefined
        const created = await flow.createWithSetup(parent, worktree, [checkoutStep, ...plan.steps])
        t.check(`[${variant}] background WT create accepted`, created.ok)
        await Promise.all(detached)
        await driveReconcile(harness, host, scripts, flow, replayed, now)

        const failedParent = harness.records.get(parent.sessionId)
        const failedRunId = failedParent?.pendingSetup?.setupSessionId
        const failedEntry = failedParent?.scriptRuns?.find((entry) => entry.runId === failedRunId)
        const scriptsReading = await scripts.scriptsOf(parent.sessionId)
        const workflow = failedParent?.pendingSetup === undefined
          ? null
          : SetupWorkflow.of(failedParent, failedParent.pendingSetup, (runId) => harness.records.get(runId))

        t.check(`[${variant}] parent ended with no-exit-code failure (not normal exit)`,
          failedParent?.life === 'ended' && /no exit code/.test(failedParent.endedReason ?? ''),
          JSON.stringify({ life: failedParent?.life, endedReason: failedParent?.endedReason }))
        t.check(`[${variant}] failed run kept in history with lifecycle times and no-exit-code reason`,
          failedEntry !== undefined
          && failedEntry.outcome === 'failed'
          && failedEntry.exitCode === undefined
          && failedEntry.startedAt > 0
          && failedEntry.endedAt >= failedEntry.startedAt
          && /no exit code/.test(failedEntry.reason ?? ''),
          JSON.stringify(failedEntry))
        t.check(`[${variant}] sessions scripts returns the failed run`,
          scriptsReading.ok && scriptsReading.value.runs.some((run) => run.runId === failedRunId && run.state === 'failed'),
          JSON.stringify(scriptsReading))
        if (variant === 'before-script') {
          const logReading = await scripts.scriptsOf(parent.sessionId, failedRunId)
          t.check('[before-script] retained log kept with Exit code: none and output lines',
            logReading.ok
            && (logReading.value.log?.text.includes('Exit code: none') ?? false)
            && (logReading.value.log?.text.includes('terminated unexpectedly') ?? false),
            JSON.stringify(logReading))
        }
        t.check(`[${variant}] SetupWorkflow shows failed step with non-null lifecycle times`,
          workflow !== null
          && workflow.rounds.flatMap((round) => round.steps).some((step) =>
            step.state === 'failed' && step.startedAt !== null && step.endedAt !== null && /no exit code/.test(step.detail)),
          JSON.stringify(workflow))

        // Retry setup must recover from the already-populated WT at r<reserved> without re-running checkout.
        const revBeforeRetry = await harness.manager.revisionOf(worktreePath)
        t.check(`[${variant}] WT populated at reserved revision before retry`, revBeforeRetry.ok && revBeforeRetry.value === baseRevision, JSON.stringify(revBeforeRetry))
        const checkoutCountBefore = failedParent?.scriptRuns?.filter((entry) => entry.scriptId === 'svn').length ?? 0
        const retried = await flow.retrySetup(parent.sessionId)
        t.check(`[${variant}] Retry setup accepted`, retried.ok, JSON.stringify(retried))
        await Promise.all(detached)
        await driveReconcile(harness, host, scripts, flow, replayed, now)

        const recovered = harness.records.get(parent.sessionId)
        const checkoutCountAfter = recovered?.scriptRuns?.filter((entry) => entry.scriptId === 'svn').length ?? 0
        t.check(`[${variant}] Retry setup completed from populated WT without re-running checkout`,
          recovered?.life === 'live'
          && recovered.pendingSetup === undefined
          && checkoutCountAfter === checkoutCountBefore
          && replayed.includes(parent.sessionId),
          JSON.stringify({ life: recovered?.life, pendingSetup: recovered?.pendingSetup, checkoutCountBefore, checkoutCountAfter, replayed }))
      }
    },
  },
  {
    id: 'T-WS-CRT-02',
    level: 'H',
    async run(t) {
      // F1 owner with a pnpm workspace of 3 package roots and a bun dependency; local pre-populated store, install offline.
      const storeProbe = spawnSync('pnpm store path', { shell: true, encoding: 'utf8' })
      const storeDir = storeProbe.stdout.trim()
      t.check('resolved local pnpm store path (E7)', storeProbe.status === 0 && storeDir.length > 0 && existsSync(storeDir), storeDir || storeProbe.stderr)
      if (storeProbe.status !== 0 || !existsSync(storeDir)) return

      const harness = await WtSetupHarness.open(t.root, { name: 'crt02' })
      const patchSource = resolve(process.cwd(), 'configs', 'pnpm-patches', 'bun@1.4.5.patch')
      const patchContent = await readFile(patchSource, 'utf8')
      await mkdir(join(harness.owner, 'configs', 'pnpm-patches'), { recursive: true })
      await writeFile(join(harness.owner, 'configs', 'pnpm-patches', 'bun@1.4.5.patch'), patchContent, 'utf8')
      await writeFile(join(harness.owner, 'pnpm-workspace.yaml'), [
        'packages:',
        '  - packages/*',
        'allowBuilds:',
        '  bun: true',
        'patchedDependencies:',
        '  bun@1.4.5: configs/pnpm-patches/bun@1.4.5.patch',
        '',
      ].join('\n'), 'utf8')
      await writeFile(join(harness.owner, 'package.json'), JSON.stringify({
        name: 'crt02-workspace',
        private: true,
        devDependencies: { bun: '1.4.5' },
      }, null, 2), 'utf8')
      for (const name of ['pkg-a', 'pkg-b', 'pkg-c']) {
        await mkdir(join(harness.owner, 'packages', name), { recursive: true })
        await writeFile(join(harness.owner, 'packages', name, 'package.json'), JSON.stringify({
          name: `@crt02/${name}`,
          version: '1.0.0',
          private: true,
          dependencies: name === 'pkg-a' ? {} : { '@crt02/pkg-a': 'workspace:*' },
          devDependencies: name === 'pkg-a' ? { bun: '1.4.5' } : {},
        }, null, 2), 'utf8')
      }
      const offlineEnv = {
        ...process.env,
        pnpm_config_offline: 'true',
        pnpm_config_store_dir: storeDir,
      }
      const lockgen = spawnSync('pnpm install --lockfile-only --config.confirm-modules-purge=false', {
        cwd: harness.owner,
        shell: true,
        encoding: 'utf8',
        env: offlineEnv,
      })
      t.check('generated workspace pnpm-lock.yaml offline from local store',
        lockgen.status === 0 && existsSync(join(harness.owner, 'pnpm-lock.yaml')),
        `${lockgen.status}: ${lockgen.stderr.slice(0, 300)}`)
      if (lockgen.status !== 0) return

      await harness.repository.run(harness.owner, ['add', 'configs', 'pnpm-workspace.yaml', 'package.json', 'pnpm-lock.yaml', 'packages'])
      await harness.repository.run(harness.owner, ['commit', '-m', '[Fixture] Seed 3-root pnpm workspace with bun'])
      await harness.repository.run(harness.owner, ['update'])

      const created = await harness.createWorktree('wt-crt02', { runSetup: false })
      t.check('worktree checked out', created.ok, created.ok ? created.value.worktreePath : created.detail)
      if (!created.ok) return
      const wt = created.value.worktreePath

      const read = await harness.agreement.declared(harness.owner)
      if (read.kind !== 'read') throw new Error(read.problem)
      const resolved = await harness.setup.resolve(wt, wt, read.config)
      t.check('ProjectSetupManager resolves pnpm install with --frozen-lockfile',
        resolved.kind === 'setup'
        && resolved.steps.length === 1
        && resolved.steps[0].command === SetupFamilies.pnpmInstallCommandConst
        && resolved.steps[0].command.includes('--frozen-lockfile'),
        JSON.stringify(resolved))
      if (resolved.kind !== 'setup') return

      for (const step of resolved.steps) {
        const stepCwd = step.cwd === '' ? wt : join(wt, step.cwd)
        const installed = spawnSync(step.command, { cwd: stepCwd, shell: true, encoding: 'utf8', env: offlineEnv })
        t.check(`offline setup step succeeded (${step.command})`, installed.status === 0, `${installed.status}: ${installed.stderr.slice(0, 300)}`)
      }

      for (const rel of ['', 'packages/pkg-a', 'packages/pkg-b', 'packages/pkg-c']) {
        t.check(`node_modules materialized in ${rel || 'root'}`, existsSync(join(wt, rel, 'node_modules')))
      }
      const bunExe = join(wt, 'node_modules', 'bun', 'bin', 'bun.exe')
      const bunSize = existsSync(bunExe) ? statSync(bunExe).size : 0
      t.check('bun.exe materialized over 1 MB (not a 450-byte stub)', bunSize > 1_000_000, `size=${bunSize}`)

      const execCheck = spawnSync('pnpm -r exec node -e 1', { cwd: wt, shell: true, encoding: 'utf8', env: offlineEnv })
      t.check('pnpm -r exec node -e 1 passes across all workspace roots', execCheck.status === 0, `${execCheck.status}: ${execCheck.stderr.slice(0, 300)}`)
    },
  },
  {
    id: 'T-WS-CRT-06',
    level: 'H',
    async run(t) {
      // Seam `reconcile-between-writes`: inject reconcile pass after every store write on BOTH initial Host setup start and setup restart.
      const harness = await WtSetupHarness.open(t.root, { name: 'crt06' })
      await writeFile(join(harness.owner, 'package.json'), JSON.stringify({ name: 'crt06', private: true }), 'utf8')
      await writeFile(join(harness.owner, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n", 'utf8')
      await harness.repository.run(harness.owner, ['add', 'package.json', 'pnpm-lock.yaml'])
      await harness.repository.run(harness.owner, ['commit', '-m', '[Fixture] Seed crt06 package'])
      await harness.repository.run(harness.owner, ['update'])

      const created = await harness.createWorktree('wt-crt06', { runSetup: false })
      if (!created.ok) throw new Error(created.detail)
      const wt = created.value.worktreePath

      const collapsed: string[] = []
      const unreachable = async (): Promise<never> => { throw new Error('Host not called for unbound run') }
      const scripts = new SessionScriptsManager({
        records: harness.records,
        logs: harness.logs,
        now: () => 5_000,
        report: () => {},
        onCollapsed: (event) => { collapsed.push(event.runId) },
        host: { runtimeInspect: unreachable, runtimeStop: unreachable, runtimeRemove: unreachable },
      })

      let writes = 0
      let flow!: SetupFlow
      for (const method of ['put', 'putMany', 'update', 'putWith'] as const) {
        const original = (harness.records as any)[method].bind(harness.records)
        ;(harness.records as any)[method] = async (...args: unknown[]) => {
          writes += 1
          const landed = await original(...args)
          for (const change of Reconciler.plan(harness.records.list(), { sessions: [], throughRevision: 1, hostInstanceId: 'h' }, 5_000)) {
            if (change.kind === 'collapse-script-run') await scripts.collapse(change.runId)
            if (change.kind === 'script-failed' && change.gate === 'before') await flow.applyBeforeFailed(change.sessionId, change.reason)
          }
          return landed
        }
      }

      const rawDeclared = harness.agreement.declared.bind(harness.agreement)
      let injectConcurrentTitle = false
      harness.agreement.declared = async (dir) => {
        const result = await rawDeclared(dir)
        if (injectConcurrentTitle) {
          injectConcurrentTitle = false
          await harness.records.update('crt06-parent', (current) => ({ ...current, title: 'Concurrent Title Kept' }))
        }
        return result
      }

      const launched: string[] = []
      let id = 0
      flow = new SetupFlow({
        records: harness.records,
        setup: harness.setup,
        svn: harness.manager,
        localBefore: { accepts: () => false, run: async () => { throw new Error('unused') } },
        detach: () => {},
        agreement: harness.agreement,
        scripts,
        runs: { launch: async (run) => { launched.push(run.sessionId); return { ok: true, value: undefined } } },
        launch: {
          replayLaunch: async () => null,
          unrecordedWorktree: () => ({ ok: false, code: 'records-latched', detail: 'unrecorded' }),
          startRefusal: async () => null,
        },
        worktrees: { purgeReserved: async () => ({ ok: true, value: undefined }) },
        report: () => {},
        newId: () => `crt06-run-${++id}`,
        now: () => 5_000,
      })

      const step = { key: 'setup', scriptId: 'setup' as const, name: 'setup', commands: [{ command: SetupFamilies.pnpmInstallCommandConst, cwd: wt }] }
      const worktree = { kind: 'svn' as const, worktreePath: wt, repositoryRoot: harness.owner, branch: harness.repository.url, baseCommit: `r${created.value.revision}` }
      const parent: SessionRecord = {
        sessionId: 'crt06-parent',
        kind: 'shell',
        title: 'Original Title',
        directory: { mode: 'adHoc', path: wt },
        binding: null,
        life: 'starting',
        createdAt: 1_000,
        pendingOperationId: 'op-init',
        pendingOperationKind: 'create',
        worktree,
      }

      // Path 1: initial Host setup start (`createWithSetup`).
      writes = 0
      const started = await flow.createWithSetup(parent, worktree, [step])
      const firstRunId = harness.records.get('crt06-parent')?.pendingSetup?.setupSessionId
      t.check('initial createWithSetup succeeded in one atomic write', started.ok && writes === 1, JSON.stringify({ started, writes }))
      t.check('initial run did not collapse to neverLaunched and parent stayed starting',
        firstRunId !== undefined
        && harness.records.get(firstRunId)?.life === 'starting'
        && harness.records.get('crt06-parent')?.life === 'starting'
        && collapsed.length === 0,
        JSON.stringify({ firstRunId, run: firstRunId ? harness.records.get(firstRunId) : null, parentLife: harness.records.get('crt06-parent')?.life, collapsed }))

      // End initial setup as failed so we can exercise Path 2: setup restart (`retrySetup`).
      await harness.records.update(firstRunId!, (run) => ({ ...run, life: 'ended', endedAt: 3_000, exitCode: 1 }))
      await flow.applyBeforeFailed('crt06-parent', 'the setup exited with 1')

      writes = 0
      injectConcurrentTitle = true
      const retried = await flow.retrySetup('crt06-parent')
      const secondRunId = harness.records.get('crt06-parent')?.pendingSetup?.setupSessionId
      t.check('retrySetup succeeded in one atomic write (besides injected concurrent title update)',
        retried.ok && writes === 2,
        JSON.stringify({ retried, writes }))
      t.check('retry run did not collapse to neverLaunched',
        secondRunId !== undefined
        && secondRunId !== firstRunId
        && harness.records.get(secondRunId)?.life === 'starting'
        && !collapsed.includes(secondRunId),
        JSON.stringify({ firstRunId, secondRunId, run: secondRunId ? harness.records.get(secondRunId) : null, collapsed }))
      t.check('concurrent title change survived retrySetup',
        harness.records.get('crt06-parent')?.title === 'Concurrent Title Kept',
        harness.records.get('crt06-parent')?.title)
      t.check('both setup runs reached launcher', launched.length === 2, JSON.stringify(launched))
    },
  },
  {
    id: 'T-WS-CRT-07',
    level: 'H',
    async run(t) {
      // Product group with a committed member and a second member added (`svn add`) only in the main copy.
      const harness = await WtSetupHarness.open(t.root, { name: 'crt07' })
      await writeFile(join(harness.owner, '.appgroup'), JSON.stringify({ kind: 'product' }), 'utf8')
      await mkdir(join(harness.owner, 'CommittedApp'), { recursive: true })
      await writeFile(join(harness.owner, 'CommittedApp', 'package.json'), JSON.stringify({ name: 'committed-app', private: true }), 'utf8')
      await writeFile(join(harness.owner, 'CommittedApp', 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n", 'utf8')
      await harness.repository.run(harness.owner, ['add', '.appgroup', 'CommittedApp'])
      await harness.repository.run(harness.owner, ['commit', '-m', '[Fixture] Seed product group with CommittedApp'])
      await harness.repository.run(harness.owner, ['update'])

      // Add a second member ONLY in the main copy (`svn add`, never committed).
      await mkdir(join(harness.owner, 'UnpublishedApp'), { recursive: true })
      await writeFile(join(harness.owner, 'UnpublishedApp', 'package.json'), JSON.stringify({ name: 'unpublished-app', private: true }), 'utf8')
      await writeFile(join(harness.owner, 'UnpublishedApp', 'package-lock.json'), '{}', 'utf8')
      await harness.repository.run(harness.owner, ['add', 'UnpublishedApp'])

      const reports: string[] = []
      const launchedCwds: string[] = []
      const detached: Promise<unknown>[] = []
      let id = 0
      const flow = new SetupFlow({
        records: harness.records,
        setup: harness.setup,
        svn: harness.manager,
        localBefore: harness.checkoutStep,
        detach: (work) => { detached.push(work) },
        agreement: harness.agreement,
        scripts: harness.scripts,
        runs: {
          launch: async (run) => {
            for (const cmd of run.commands ?? []) launchedCwds.push(cmd.cwd)
            return { ok: true, value: undefined }
          },
        },
        launch: {
          replayLaunch: async () => null,
          unrecordedWorktree: () => ({ ok: false, code: 'records-latched', detail: 'unrecorded' }),
          startRefusal: async () => null,
        },
        worktrees: { purgeReserved: async () => ({ ok: true, value: undefined }) },
        report: (message) => { reports.push(message) },
        newId: () => `crt07-${++id}`,
        now: () => Date.now(),
      })

      const reserved = await harness.manager.reserve({ ownerDir: harness.owner, folder: 'wt-crt07' })
      if (!reserved.ok) throw new Error(reserved.detail)
      const { worktreePath, url, baseRevision, directoryId } = reserved.value

      // Pre-checkout plan (checkedOut = false) must already omit UnpublishedApp with diagnostic.
      const prePlan = await flow.beforePlanFor(harness.owner, harness.owner, worktreePath, 'members', false)
      t.check('pre-checkout plan omits UnpublishedApp and records diagnostic',
        prePlan.kind === 'run'
        && prePlan.steps.every((step) => step.commands.every((cmd) => !cmd.cwd.includes('UnpublishedApp')))
        && (prePlan.diagnostics ?? []).some((line) => line.includes('Setup skips UnpublishedApp: not in the repository')),
        JSON.stringify(prePlan))

      const checkoutStep = ScriptChain.processStepOf('svn', 'checkout', {
        tool: 'svn',
        cwd: worktreePath,
        args: ['--non-interactive', ...SvnWorktreeManager.checkoutArgsOf(url, baseRevision, 'listed')],
      })
      const worktree = {
        kind: 'svn' as const,
        worktreePath,
        repositoryRoot: harness.owner,
        branch: url,
        baseCommit: `r${baseRevision}`,
        setupScope: 'members' as const,
        ...(directoryId === null ? {} : { directoryId }),
      }
      const parent: SessionRecord = {
        sessionId: 'crt07-parent',
        kind: 'shell',
        title: 'CRT07 group',
        directory: { mode: 'adHoc', path: worktreePath },
        binding: null,
        life: 'starting',
        createdAt: Date.now(),
        pendingOperationId: 'crt07-op',
        pendingOperationKind: 'create',
        worktree,
      }
      parent.worktreeLifecycle = WorktreeLifecycleMigration.fromOld(parent) ?? undefined
      const created = await flow.createWithSetup(parent, worktree, [checkoutStep, ...(prePlan.kind === 'run' ? prePlan.steps : [])])
      t.check('group worktree created', created.ok)
      await Promise.all(detached)

      t.check('UnpublishedApp is not present in checked-out worktree', !existsSync(join(worktreePath, 'UnpublishedApp')))
      t.check('diagnostic reported skipping UnpublishedApp',
        reports.some((line) => line.includes('Setup skips UnpublishedApp: not in the repository')),
        JSON.stringify(reports))
      t.check('Host launch targeted only existing checked-out member directory (no missing cwd)',
        launchedCwds.length === 1
        && launchedCwds[0] === join(worktreePath, 'CommittedApp')
        && launchedCwds.every((cwd) => existsSync(cwd)),
        JSON.stringify(launchedCwds))
    },
  },
  {
    id: 'T-WS-CRT-11',
    level: 'H',
    async run(t) {
      // F8 worker in mode `prompt-wait` (prints an interactive prompt, no active turn):
      // Session reads waiting for input (not working), and Finish treats it as not idle.
      AgentModes.record(t, 'prompt-wait')
      const setup = await WtSetupHarness.open(t.root, { name: 'crt11-setup' })
      const created = await setup.createWorktree('wt-crt11', { runSetup: false })
      t.check('worktree created via setup-harness', created.ok, created.ok ? created.value.worktreePath : created.detail)
      if (!created.ok) return

      const sessionId = created.value.sessionId
      const screenLines = AgentModes.promptWaitScreen('antigravity')
      const now = Date.now()
      const runtimeSession = {
        runtimeSessionId: sessionId,
        generation: 1,
        alive: true,
        pid: 99999,
        startedAt: now - 5_000,
        outputSeq: 1,
        outputEpoch: 1,
        lastOutputAt: now,
        cols: 120,
        rows: 30,
      }
      const monitor = new WorkStateMonitor({
        client: {
          runtimeInspect: async () => ({
            ok: true,
            value: {
              session: runtimeSession,
              projection: {
                ...runtimeSession,
                raw: screenLines.join('\n'),
                screen: screenLines.join('\n'),
                screenLines,
                screenLinesStyled: true,
              },
            },
          }),
        },
        agentOf: (id) => id === sessionId ? 'antigravity' : null,
        onChanged: () => {},
      })
      await monitor.observeOwn({
        hostInstanceId: 'prompt-wait-host',
        throughRevision: 1,
        sessions: [runtimeSession],
      })
      const activity = monitor.activity(sessionId)
      const polledAt = monitor.polledAt(sessionId)
      t.check('work state reads waiting for input, not working',
        activity === 'waiting',
        JSON.stringify({ activity, debug: monitor.debugOf(sessionId) }))

      // Wire real WorkerIdle classification into Finish: a worker waiting on a prompt must not count as idle.
      const finishHarness = await WtScenarioHarness.open(t.root, {
        name: 'crt11-finish',
        workState: {
          idle: () => WorkerIdle.of(activity, polledAt, 0, Date.now()),
          busyReason: () => WorkerIdle.busyOf(activity, polledAt, 0, Date.now()),
          readyCurrent: async () => false,
          pendingInput: async () => 0,
        },
      })
      const wt = await finishHarness.createWorktree('wt-crt11-finish', { live: true })
      await finishHarness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await finishHarness.actions.settled()
      const state = finishHarness.lifecycle(wt.sessionId)
      t.check('Finish treats prompt-waiting worker as not idle (waits worker-busy, does not sync)',
        !WorkerIdle.of(activity, polledAt, 0, Date.now())
        && state?.wait?.kind === 'worker-busy',
        JSON.stringify({ workerIdle: WorkerIdle.of(activity, polledAt, 0, Date.now()), step: state?.step, wait: state?.wait }))
    },
  },
  {
    id: 'T-WS-CRT-12',
    level: 'H',
    async run(t) {
      // Seed with a stray file; checkout stub prints over 300 KB -> retained log starts with fallback reason.
      const extraOutput = `${'A    src/generated-file-line-for-checkout-output-padding.ts\n'.repeat(6000)}`
      const harness = await WtSetupHarness.open(t.root, { name: 'crt12', slowCheckout: true })
      const first = await harness.createWorktree('seed-build', { runSetup: false })
      t.check('initial slow create succeeded and built seed', first.ok)
      await harness.seeds.settled()
      const seedDir = SvnWorktreeSeed.pathOf(harness.owner)
      t.check('seed exists', existsSync(join(seedDir, '.svn')))

      // Contaminate the seed with a stray file so the next create must fall back to plain checkout.
      await writeFile(join(seedDir, 'stray.txt'), 'unversioned stray\n', 'utf8')

      // Stub large checkout output (> 300 KB) on the svn invoker.
      const rawRun = harness.svn.run.bind(harness.svn)
      harness.svn.run = async (cwd, args, opts) => {
        const result = await rawRun(cwd, args, opts)
        if (!args.includes('checkout')) return result
        opts?.onStdout?.(extraOutput)
        return { ...result, stdout: `${result.stdout}${extraOutput}` }
      }

      const second = await harness.createWorktree('fallback-large-output', { runSetup: false, maxLogBytes: 4096 })
      t.check('fallback create succeeded', second.ok)
      if (!second.ok) return
      const fullLog = await harness.readFullLog(second.value.sessionId, second.value.checkoutRunId)
      t.log(`Checkout log bytes: ${Buffer.byteLength(fullLog, 'utf8')}; head: ${JSON.stringify(fullLog.slice(0, 120))}`)
      t.check('retained log starts with seed fallback reason even when checkout output > 300 KB',
        /^Plain checkout; the seed was not used:/.test(fullLog),
        fullLog.slice(0, 160))
    },
  },
  {
    id: 'T-WS-CRT-13',
    level: 'H',
    async run(t) {
      // F1 with .worktree.json; setup trust gate refuses -> no .worktrees/<name>, refusal reason recorded.
      const harness = await WtSetupHarness.open(t.root, { name: 'crt13' })
      await writeFile(join(harness.owner, '.worktree.json'), JSON.stringify({
        setup: ['node -e "process.exit(0)"'],
        scripts: { after: [{ name: 'check', command: 'node -e "process.exit(0)"' }] },
      }, null, 2), 'utf8')
      await harness.repository.run(harness.owner, ['add', '.worktree.json'])
      await harness.repository.run(harness.owner, ['commit', '-m', '[Fixture] Add .worktree.json'])
      await harness.repository.run(harness.owner, ['update'])

      const refused = await harness.createWorktree('refused-wt')
      t.check('trust gate refused unacknowledged .worktree.json', !refused.ok && refused.code === 'setup-not-acknowledged', JSON.stringify(refused))
      t.check('no .worktrees/<name> created on refusal', !existsSync(join(harness.owner, '.worktrees', 'refused-wt')))
      t.check('refusal reason names .worktree.json and commands',
        !refused.ok && refused.detail.includes('.worktree.json') && (refused.setup?.commands.length ?? 0) >= 2,
        refused.ok ? 'ok' : refused.detail)
    },
  },
  {
    id: 'T-WS-CRT-14',
    level: 'H',
    async run(t) {
      // pnpm group with a dependency-less package.json -> no package-lock.json or new pnpm-lock.yaml outside declared roots.
      const harness = await WtSetupHarness.open(t.root, { name: 'crt14' })
      await writeFile(join(harness.owner, '.appgroup'), JSON.stringify({ kind: 'product' }), 'utf8')
      await mkdir(join(harness.owner, 'pkg-empty'), { recursive: true })
      await writeFile(join(harness.owner, 'pkg-empty', 'package.json'), JSON.stringify({ name: 'pkg-empty', private: true }, null, 2), 'utf8')
      await mkdir(join(harness.owner, 'pkg-pnpm'), { recursive: true })
      await writeFile(join(harness.owner, 'pkg-pnpm', 'package.json'), JSON.stringify({ name: 'pkg-pnpm', private: true }, null, 2), 'utf8')
      await writeFile(join(harness.owner, 'pkg-pnpm', 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\nsettings:\n  autoInstallPeers: true\n", 'utf8')
      await harness.repository.run(harness.owner, ['add', '.appgroup', 'pkg-empty', 'pkg-pnpm'])
      await harness.repository.run(harness.owner, ['commit', '-m', '[Fixture] Add pnpm group with dependency-less package'])
      await harness.repository.run(harness.owner, ['update'])

      const created = await harness.createWorktree('pnpm-group-wt')
      t.check('worktree created', created.ok, created.ok ? created.value.worktreePath : created.detail)
      if (!created.ok) return
      const wt = created.value.worktreePath
      t.check('no package-lock.json in dependency-less package', !existsSync(join(wt, 'pkg-empty', 'package-lock.json')))
      t.check('no new pnpm-lock.yaml created in dependency-less package', !existsSync(join(wt, 'pkg-empty', 'pnpm-lock.yaml')))
      const entries = await readdir(wt)
      t.check('no root package-lock.json created', !entries.includes('package-lock.json'))
    },
  },
  {
    id: 'T-WS-CRT-15',
    level: 'H',
    async run(t) {
      // F1 owner below a padded directory so WT paths exceed 260 characters -> Create, check (node -e), Finish.
      const needed = Math.max(0, 195 - t.root.length)
      const segments: string[] = []
      let remaining = needed
      while (remaining > 0) {
        const chunk = Math.min(40, remaining)
        segments.push('p'.repeat(chunk))
        remaining -= chunk + 1
      }
      const paddedRoot = segments.length > 0 ? join(t.root, ...segments) : t.root
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(paddedRoot, { clock: () => clock.now() })
      const wt = await harness.createWorktree('wt-long-path-exceeds-260-chars-segment-padding')
      const longFile = join(wt.worktreePath, 'a.txt')
      t.log(`Long path length: ${longFile.length} (${longFile})`)
      t.check('worktree file path exceeds 260 characters', longFile.length > 260, `length=${longFile.length}`)
      harness.actions.checksOf = () => [{ name: 'long-path-check', command: 'node -e "process.exit(0)"' }]
      const result = await harness.actions.finish(wt.sessionId)
      if (result.outcome?.result === 'committed') {
        t.check('long-path Finish published and removed worktree', !existsSync(wt.worktreePath))
      } else {
        const detail = result.answer.ok ? (harness.lifecycle(wt.sessionId)?.wait?.reason ?? '') : result.answer.detail
        t.check('any long-path tool refusal names the path', detail.includes(wt.worktreePath) || detail.includes('p'.repeat(10)) || detail.toLowerCase().includes('path'), detail)
      }
    },
  },
  {
    id: 'T-WS-CRT-18',
    level: 'H',
    async run(t) {
      // F1; checkout stub printing 600,000 characters -> record journal output is bounded tail; full output in script log.
      const bigOutput = 'X'.repeat(600_000) + '\nTAIL_MARKER_END\n'
      const harness = await WtSetupHarness.open(t.root, { name: 'crt18', checkoutStub: { extraStdout: bigOutput } })
      const created = await harness.createWorktree('huge-output-wt', { runSetup: false })
      t.check('checkout with 600 KB output succeeded', created.ok)
      if (!created.ok) return
      const fullLog = await harness.readFullLog(created.value.sessionId, created.value.checkoutRunId)
      t.check('script log holds retained output with tail marker (>= 256 KiB)', fullLog.length >= 262_144 && fullLog.includes('TAIL_MARKER_END'), `len=${fullLog.length}`)
      const record = harness.records.get(created.value.sessionId)
      const journal = record?.worktreeLifecycle?.journal ?? []
      t.check('record journal entries keep bounded tail (<= 4096 bytes)', journal.every((entry) => (entry.output?.length ?? 0) <= 4096),
        JSON.stringify(journal.map((e) => ({ kind: e.kind, len: e.output?.length ?? 0 }))))
    },
  },
]
