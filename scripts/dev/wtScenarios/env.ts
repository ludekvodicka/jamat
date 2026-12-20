import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { LaunchPlanner } from '../../../lib-orchestrator/sessionManager/worktreeSessionRuntime.js'
import { SetupInputs } from '../../../lib-orchestrator/projectSetup/setupInputs.js'
import { WorktreeStepLimits } from '../../../lib-orchestrator/worktrees/worktreeFinish.js'
import { WorktreeStateCards, WorktreeWords } from '../../../lib-orchestrator/worktrees/worktreeViews.js'
import { FakeClock, WtScenarioHarness } from '../../smoke/svnWorktreeHarness.js'
import type { WtScenarioTest } from '../wtScenarioRegistry.js'
import { HostRuntimeStub } from './hostStub.js'

export const envTests: readonly WtScenarioTest[] = [
  {
    id: 'T-WS-ENV-01',
    level: 'H',
    async run(t) {
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, {
        name: 'env01',
        clock: () => clock.now(),
        production: ['checks'],
      })
      const wt = await harness.createWorktree('wt-env01', { live: false })

      // Main copy adds and commits a declared check in .worktree.json (not yet acknowledged).
      const checkConfig = JSON.stringify({
        scripts: { after: [{ name: 'added-check', command: 'node -e "process.exit(0)"' }] },
      }, null, 2)
      await writeFile(join(harness.owner, '.worktree.json'), checkConfig, 'utf8')
      await harness.repository.run(harness.owner, ['add', '.worktree.json'])
      await harness.repository.run(harness.owner, ['commit', '-m', '[Fixture] Add declared check'])
      await harness.repository.run(harness.owner, ['update'])

      // Window Finish must NOT fail with setup-not-acknowledged; it waits with the change and an acknowledge press.
      const started = await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      const waiting = harness.lifecycle(wt.sessionId)
      const card = waiting === undefined ? null : WorktreeStateCards.of({ title: 'wt-env01', lifecycle: waiting })
      t.check('window Finish did not fail with setup-not-acknowledged', started.ok, started.ok ? '' : `${started.code}: ${started.detail}`)
      t.check('waits with pendingSetupAgreement naming the added check',
        waiting?.phase === 'waiting'
        && waiting.pendingSetupAgreement !== undefined
        && waiting.pendingSetupAgreement.commands.some((cmd) => cmd.includes('added-check')),
        JSON.stringify({ phase: waiting?.phase, pendingSetupAgreement: waiting?.pendingSetupAgreement }))
      t.check('state card offers Acknowledge and continue with acknowledge-checks press',
        card?.state === 'checks-acknowledge'
        && card.primary?.id === 'acknowledge-checks'
        && card.primary.label === 'Acknowledge and continue'
        && card.primary.acknowledgeSetup === waiting?.pendingSetupAgreement?.hash,
        JSON.stringify(card))

      // Pressing acknowledge-checks command continues Finish and runs the newly added check.
      const command = card?.primary === null || card?.primary === undefined ? undefined : WorktreeWords.command(card.primary)
      t.check('acknowledge-checks maps to sessions.finishWorktree with acknowledgeSetup',
        command?.operation === 'sessions.finishWorktree' && command.body.acknowledgeSetup === waiting?.pendingSetupAgreement?.hash,
        JSON.stringify(command))
      const continued = await harness.actions.flow.start(wt.sessionId, {
        choice: 'commit',
        requestedBy: 'window',
        acknowledgeSetup: waiting?.pendingSetupAgreement?.hash,
      })
      await harness.actions.settled()
      const afterAck = harness.lifecycle(wt.sessionId)
      t.check('acknowledge press cleared wait, ran added check, and reached reviewing',
        continued.ok && afterAck?.pendingSetupAgreement === undefined && afterAck?.step === 'reviewing'
        && afterAck.execution?.checks.some((c) => c.name === 'added-check') === true,
        JSON.stringify({ continued, step: afterAck?.step, checks: afterAck?.execution?.checks.map((c) => c.name) }))
    },
  },
  {
    id: 'T-WS-ENV-04',
    level: 'H',
    async run(t) {
      // Variant 1: another WC commits a new check to .worktree.json; WT syncs it; main copy stays at older revision.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, {
        name: 'env04-update',
        clock: () => clock.now(),
        production: ['checks'],
      })
      const initialConfig = JSON.stringify({
        scripts: { after: [{ name: 'old-check', command: 'node -e "process.exit(0)"' }] },
      }, null, 2)
      await writeFile(join(harness.owner, '.worktree.json'), initialConfig, 'utf8')
      await harness.repository.run(harness.owner, ['add', '.worktree.json'])
      await harness.repository.run(harness.owner, ['commit', '-m', '[Fixture] Initial .worktree.json'])
      await harness.repository.run(harness.owner, ['update'])

      // Acknowledge the initial .worktree.json in the main copy.
      const initialRead = await harness.actions.agreement.declared(harness.owner)
      t.check('initial .worktree.json read', initialRead.kind === 'read' && initialRead.value !== null)
      if (initialRead.kind !== 'read' || initialRead.value === null) return
      harness.actions.trust.acknowledge(harness.owner, initialRead.value.hash)

      const wt = await harness.createWorktree('wt-env04', { live: false })

      // Another working copy commits a new check to .worktree.json; main copy stays at the older revision.
      const updatedConfig = JSON.stringify({
        scripts: {
          after: [
            { name: 'old-check', command: 'node -e "process.exit(0)"' },
            { name: 'new-check', command: 'node -e "console.log(\'NEW_CHECK_RAN\'); process.exit(0)"' },
          ],
        },
      }, null, 2)
      await harness.incomingCommit('.worktree.json', updatedConfig, '[Fixture] Add new-check to .worktree.json')

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      const waitState = harness.lifecycle(wt.sessionId)
      t.log(`Wait state: ${JSON.stringify({ phase: waitState?.phase, wait: waitState?.wait, env: waitState?.environment })}`)
      t.check('waits because checks policy differs between WT and main copy',
        waitState?.environment?.pending === true && waitState.wait?.kind === 'review',
        JSON.stringify(waitState?.wait))

      // Confirming the older checks runs the older check list and reaches review.
      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window', confirmEnvironment: true })
      await harness.actions.settled()
      const afterConfirm = harness.lifecycle(wt.sessionId)
      t.check('confirming validation policy runs older checks and reaches reviewing',
        afterConfirm?.step === 'reviewing' && afterConfirm.execution?.checks.length === 1,
        JSON.stringify({ step: afterConfirm?.step, checks: afterConfirm?.execution?.checks.map((c) => c.name) }))

      // Variant 2: after updating the main copy to HEAD and acknowledging, Finish runs the new check.
      const wt2 = await harness.createWorktree('wt-env04-v2', { live: false })
      await harness.repository.run(harness.owner, ['update'])
      const newRead = await harness.actions.agreement.declared(harness.owner)
      if (newRead.kind === 'read' && newRead.value !== null)
        harness.actions.trust.acknowledge(harness.owner, newRead.value.hash)
      await harness.actions.flow.start(wt2.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      const afterUpdate = harness.lifecycle(wt2.sessionId)
      t.check('after main copy update, Finish runs both old and new checks',
        afterUpdate?.step === 'reviewing' && afterUpdate.execution?.checks.length === 2,
        JSON.stringify({ step: afterUpdate?.step, checks: afterUpdate?.execution?.checks.map((c) => c.name) }))
    },
  },
  {
    id: 'T-WS-ENV-02',
    level: 'H',
    async run(t) {
      // Variant 1: install command that prompts on stdin fails at once without stalling (stdin closed).
      const clock1 = new FakeClock(Date.UTC(2026, 11, 16))
      const hostStub1 = new HostRuntimeStub({ now: () => clock1.now() })
      const h1 = await WtScenarioHarness.open(t.root, {
        name: 'env02-prompt',
        clock: () => clock1.now(),
        production: ['host'],
        host: hostStub1,
      })
      const promptInstallCmd = `node -e "process.stdin.on('end', () => { console.error('PROMPT_EOF: non-interactive install'); process.exit(1) }); process.stdin.resume()"`
      h1.actions.install = {
        key: 'install-prompt',
        scriptId: 'setup',
        name: 'setup',
        commands: [{ cwd: '', command: promptInstallCmd }],
      }
      await writeFile(join(h1.owner, 'package.json'), '{"name":"app","version":"1.0.0"}\n', 'utf8')
      await h1.repository.run(h1.owner, ['add', 'package.json'])
      await h1.repository.run(h1.owner, ['commit', '-m', '[Fixture] Add package.json'])
      await h1.repository.run(h1.owner, ['update'])
      const wt1 = await h1.createWorktree('wt-env02-prompt', { live: true })
      h1.actions.install = { ...h1.actions.install, commands: [{ cwd: wt1.worktreePath, command: promptInstallCmd }] }
      const baseNodes = [{ path: 'package.json', content: 'old', metadata: 'm' }]
      const baseInputs = SetupInputs.of(baseNodes)
      await h1.records.update(wt1.sessionId, (record) => ({
        ...record,
        worktree: { ...record.worktree!, setupBaseline: { at: clock1.now(), hashes: {}, inputs: baseInputs.digest, inputHashes: baseInputs.hashes } },
      }))
      await writeFile(join(wt1.worktreePath, 'package.json'), '{"name":"app","version":"1.0.1"}\n', 'utf8')

      // Verify LaunchPlanner plans Finish install non-interactively (stdin closed, purge confirm off).
      const planned = LaunchPlanner.plan({
        sessionId: 'install-run',
        kind: 'shell',
        title: 'setup',
        createdAt: clock1.now(),
        life: 'starting',
        binding: null,
        directory: { mode: 'adHoc', path: wt1.worktreePath },
        commands: [{ cwd: wt1.worktreePath, command: 'pnpm install' }],
        scriptOf: { sessionId: wt1.sessionId, phase: 'after', scriptId: 'setup', name: 'setup' },
      }, { platform: 'win32', environment: { ComSpec: 'C:\\Windows\\system32\\cmd.exe', PATH: 'x' } })
      t.check('LaunchPlanner closes stdin and disables purge confirm for Finish install',
        planned.args[3]?.includes('< NUL pnpm install') === true
        && planned.env.CI === 'true'
        && planned.env.pnpm_config_confirm_modules_purging === 'false',
        JSON.stringify({ args: planned.args, ci: planned.env.CI, purge: planned.env.pnpm_config_confirm_modules_purging }))

      const startedMs = Date.now()
      await h1.actions.flow.start(wt1.sessionId, { choice: 'commit', requestedBy: 'window' })
      await h1.actions.settled()
      const elapsedMs = Date.now() - startedMs
      const failedState = h1.lifecycle(wt1.sessionId)
      t.check('prompting install failed immediately without stalling',
        elapsedMs < 10_000 && failedState?.wait?.kind === 'install-failed'
        && (failedState.wait.reason.includes('PROMPT_EOF: non-interactive install')),
        JSON.stringify({ elapsedMs, wait: failedState?.wait }))

      // Variant 2: install that sleeps reaches the step-limit card with Keep waiting and Stop install.
      const clock2 = new FakeClock(Date.UTC(2026, 11, 16))
      const hostStub2 = new HostRuntimeStub({ now: () => clock2.now() })
      const h2 = await WtScenarioHarness.open(t.root, {
        name: 'env02-sleep',
        clock: () => clock2.now(),
        production: ['host'],
        host: hostStub2,
        checkRunLife: 'live',
      })
      await writeFile(join(h2.owner, 'package.json'), '{"name":"app","version":"1.0.0"}\n', 'utf8')
      await h2.repository.run(h2.owner, ['add', 'package.json'])
      await h2.repository.run(h2.owner, ['commit', '-m', '[Fixture] Add package.json'])
      await h2.repository.run(h2.owner, ['update'])
      const wt2 = await h2.createWorktree('wt-env02-sleep', { live: true })
      h2.actions.install = {
        key: 'install-sleep',
        scriptId: 'setup',
        name: 'setup',
        commands: [{ cwd: wt2.worktreePath, command: 'node -e "setInterval(() => {}, 60000)"' }],
      }
      await h2.records.update(wt2.sessionId, (record) => ({
        ...record,
        worktree: { ...record.worktree!, setupBaseline: { at: clock2.now(), hashes: {}, inputs: baseInputs.digest, inputHashes: baseInputs.hashes } },
      }))
      await writeFile(join(wt2.worktreePath, 'package.json'), '{"name":"app","version":"1.0.2"}\n', 'utf8')

      await h2.actions.flow.start(wt2.sessionId, { choice: 'commit', requestedBy: 'window' })
      await h2.actions.settled()
      t.check('sleeping install is running live',
        h2.lifecycle(wt2.sessionId)?.step === 'checking' && h2.lifecycle(wt2.sessionId)?.execution?.runId !== undefined)

      clock2.advance(WorktreeStepLimits.limitOf('install'))
      await h2.actions.flow.drive(wt2.sessionId)
      await h2.actions.settled()
      const atLimit = h2.lifecycle(wt2.sessionId)
      const limitCard = atLimit === undefined ? null : WorktreeStateCards.of({ title: 'wt-env02-sleep', lifecycle: atLimit })
      t.check('sleeping install reaches step-limit card without auto-stop',
        atLimit?.execution?.limit?.role === 'install'
        && atLimit.execution.limit.reachedAt !== undefined
        && hostStub2.calls.length === 0
        && limitCard?.state === 'step-limit'
        && limitCard.who === 'you'
        && limitCard.happened === 'Install runs for 20 min.'
        && limitCard.primary?.id === 'keep-waiting'
        && limitCard.alternatives[0]?.id === 'stop-step'
        && limitCard.alternatives[0].label === 'Stop install',
        JSON.stringify({ limit: atLimit?.execution?.limit, card: limitCard }))
    },
  },
  {
    id: 'T-WS-ENV-03',
    level: 'H',
    async run(t) {
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, {
        name: 'env03',
        clock: () => clock.now(),
        production: ['checks'],
      })
      const failFlag = join(t.root, 'env03-fail-once.flag')
      const installScript = join(t.root, 'env03-install.cjs')
      await writeFile(failFlag, 'fail\n', 'utf8')
      await writeFile(installScript, [
        "const fs = require('node:fs')",
        `const flag = ${JSON.stringify(failFlag)}`,
        'if (fs.existsSync(flag)) {',
        '  fs.unlinkSync(flag)',
        "  console.error('ERR_LOCKFILE: lockfile mismatch')",
        '  process.exit(1)',
        '}',
      ].join('\n'), 'utf8')
      const installCmd = `node "${installScript}"`
      const config = JSON.stringify({ setup: [installCmd] }, null, 2)
      await writeFile(join(harness.owner, '.worktree.json'), config, 'utf8')
      await writeFile(join(harness.owner, 'package.json'), '{"name":"app","version":"1.0.0"}\n', 'utf8')
      await harness.repository.run(harness.owner, ['add', '.worktree.json', 'package.json'])
      await harness.repository.run(harness.owner, ['commit', '-m', '[Fixture] Add agreed install and package.json'])
      await harness.repository.run(harness.owner, ['update'])

      const declared = await harness.actions.agreement.declared(harness.owner)
      t.check('setup .worktree.json read and agreed', declared.kind === 'read' && declared.value !== null)
      if (declared.kind !== 'read' || declared.value === null) return
      harness.actions.trust.acknowledge(harness.owner, declared.value.hash)

      const wt = await harness.createWorktree('wt-env03', { live: true })
      const oldInputs = SetupInputs.of([{ path: 'package.json', content: 'old' }])
      await harness.records.update(wt.sessionId, (record) => ({
        ...record,
        worktree: { ...record.worktree!, setupBaseline: { at: clock.now(), hashes: {}, inputs: oldInputs.digest, inputHashes: oldInputs.hashes } },
      }))
      await writeFile(join(wt.worktreePath, 'package.json'), '{"name":"app","version":"1.0.1"}\n', 'utf8')

      // First Finish runs the agreed install -> exits 1 -> wait install-failed.
      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      const waiting = harness.lifecycle(wt.sessionId)
      const card = waiting === undefined ? null : WorktreeStateCards.of({ title: 'wt-env03', lifecycle: waiting })
      const logPath = waiting?.execution?.checkLogPath ?? ''
      const logText = logPath.length > 0 ? await readFile(logPath, 'utf8') : ''
      t.check('failed install writes wait install-failed, not environment.pending on review',
        waiting?.wait?.kind === 'install-failed' && waiting.environment?.pending === undefined,
        JSON.stringify({ wait: waiting?.wait, environment: waiting?.environment }))
      t.check('install-failed wait and card name the install and first error line',
        (waiting?.wait?.reason.includes('Install setup failed: ERR_LOCKFILE: lockfile mismatch') ?? false)
        && card?.state === 'install-failed'
        && card.happened === 'Install setup failed: ERR_LOCKFILE: lockfile mismatch'
        && card.primary?.id === 'solve-with-agent'
        && card.primary.label === 'Fix with helper'
        && card.alternatives[0]?.id === 'finish-again'
        && card.alternatives[0].label === 'Retry'
        && card.alternatives[1]?.id === 'back-to-work',
        JSON.stringify({ reason: waiting?.wait?.reason, card }))
      t.check('install failure log is kept on disk', logPath.length > 0 && logText.includes('ERR_LOCKFILE: lockfile mismatch'), logPath)

      // Retry reruns only the install (no svn update), succeeds, and moves to reviewing.
      const updatesBefore = harness.svnCalls('update')
      const runsBefore = harness.actions.checkRuns
      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      const afterRetry = harness.lifecycle(wt.sessionId)
      t.check('Retry reruns only the install without svn update and reaches reviewing',
        harness.svnCalls('update') === updatesBefore
        && harness.actions.checkRuns === runsBefore + 1
        && afterRetry?.step === 'reviewing'
        && afterRetry.wait === undefined,
        JSON.stringify({ updatesBefore, updatesAfter: harness.svnCalls('update'), runsBefore, runsAfter: harness.actions.checkRuns, step: afterRetry?.step }))
    },
  },
]
