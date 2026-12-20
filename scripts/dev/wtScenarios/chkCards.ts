import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

import { CommandTrustStore } from '../../../lib-orchestrator/sessionManager/scripts/commandTrustStore.js'
import { SvnInvoker } from '../../../lib-orchestrator/svn/svnInvoker.js'
import { RemoteUiScenarios } from '../../smoke/remoteUiScenarios.js'
import { FakeClock, SvnFixtureRepository, WtScenarioHarness } from '../../smoke/svnWorktreeHarness.js'
import type { WtScenarioTest } from '../wtScenarioRegistry.js'
import { CardReader } from './cardReader.js'
import { WtClientHarness } from './clientHarness.js'
import { WtSetupHarness } from './setupHarness.js'
import { StateSeed } from './stateSeed.js'
import { StepHold } from './stepHold.js'

const failingLintCommand = `node -e "console.error('lint: 1 problem'); process.exit(3)"`

export const chkCardTests: readonly WtScenarioTest[] = [
  {
    id: 'T-NF29-U',
    level: 'U',
    async run(t) {
      // Negative check (U16): client harness refuses a seed whose worker record is live.
      const liveSeedHarness = await WtScenarioHarness.open(t.root, { name: 'live-seed-check' })
      await liveSeedHarness.createWorktree('wt-live-refused', { live: true })
      let refusedLive = false
      try {
        await WtClientHarness.launch({ root: t.root, label: 'refused-live', seed: StateSeed.fromHarness(liveSeedHarness) })
      } catch (error) {
        refusedLive = String(error).includes('live')
      }
      t.check('client harness refuses a seed whose worker record is live', refusedLive)

      // Seed of T-NF29-person with an ended worker at its checks-failed wait.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'nf29-seed', clock: () => clock.now() })
      harness.actions.checksOf = () => [{ name: 'lint', command: failingLintCommand }]
      const wt = await harness.createWorktree('wt-nf29-u', { live: false })
      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      t.check('seed reached checks-failed wait', harness.lifecycle(wt.sessionId)?.wait?.kind === 'checks-failed')

      const client = await WtClientHarness.launch({ root: t.root, label: 'nf29-ui', seed: StateSeed.fromHarness(harness) })
      try {
        await CardReader.openSession(client.cdp, wt.sessionId)
        const card = await CardReader.waitForCard(client.cdp, 'checks-failed')
        t.log(`Card: ${JSON.stringify(card)}`)
        const shot = await client.capture('T-NF29-U')
        t.screenshot(shot)
        t.check('who is YOU', card.who === 'YOU', card.who)
        t.check('primary is Fix with helper', card.primary?.label === 'Fix with helper', card.primary?.label)
        t.check('alternatives are Run checks again, Back to work',
          card.alternatives.length === 2
          && card.alternatives[0]?.label === 'Run checks again'
          && card.alternatives[1]?.label === 'Back to work',
          JSON.stringify(card.alternatives))
        t.check('More starts with Publish despite failed checks…',
          card.more[0]?.label === 'Publish despite failed checks…',
          JSON.stringify(card.more))
      } finally {
        await client.close()
      }
    },
  },
  {
    id: 'T-R6-U',
    level: 'U',
    async run(t) {
      const gate = await StepHold.create(t.root, 'r6-preparing')
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'r6-seed', clock: () => clock.now() })
      await writeFile(join(harness.owner, 'b.txt'), 'b base\n', 'utf8')
      await harness.repository.run(harness.owner, ['add', 'b.txt'])
      await harness.repository.run(harness.owner, ['commit', '-m', '[Fixture] Add b.txt for R6'])
      await harness.repository.run(harness.owner, ['update'])
      const wt = await harness.createWorktree('wt-r6-u', { live: false })
      await writeFile(join(wt.worktreePath, 'b.txt'), 'b edited\n', 'utf8')

      const client = await WtClientHarness.launch({
        root: t.root,
        label: 'r6-ui',
        seed: StateSeed.fromHarness(harness),
        env: { JAMAT_V3_HOLD_PREPARATION_FILE: gate.path },
      })
      try {
        await client.cdp.bridge(`window.appClient.control.call('sessions.finishWorktree', { session: { kind: 'sessionId', sessionId: ${JSON.stringify(wt.sessionId)} }, choice: 'commit' })`)
        await CardReader.openSession(client.cdp, wt.sessionId)
        await RemoteUiScenarios.until(async () => {
          const current = await CardReader.read(client.cdp).catch(() => null)
          return current !== null && current.state === 'preparing' && /\d+\s+files?/i.test(current.happened)
        }, 'Preparing card with file count', 20_000).catch(() => undefined)
        const card = await CardReader.waitForCard(client.cdp, 'preparing')
        t.log(`Card: ${JSON.stringify(card)}`)
        const shot = await client.capture('T-R6-U')
        t.screenshot(shot)

        const cardText = `${card.title} ${card.happened} ${card.why}`.toLowerCase()
        t.check('who is JAMAT', card.who === 'JAMAT', card.who)
        t.check('happened says Preparing the review of 2 files', card.happened.includes('Preparing the review of 2 files'), card.happened)
        t.check('card says no checks are declared', cardText.includes('no check'), `${card.happened} | ${card.why}`)
        t.check('no primary press', card.primary === null, JSON.stringify(card.primary))
        t.check('no alternatives', card.alternatives.length === 0, JSON.stringify(card.alternatives))
        t.check('More offers Back to work', card.more.some((press) => press.label === 'Back to work'), JSON.stringify(card.more))
      } finally {
        await gate.release()
        await client.close()
      }
    },
  },
  {
    id: 'T-WS-CHK-07-U',
    level: 'U',
    async run(t) {
      const workerGate = await StepHold.create(t.root, 'chk07-worker')
      const valGate = await StepHold.create(t.root, 'chk07-validation-run')
      const repoRoot = resolve(import.meta.dirname, '..', '..', '..')
      const idleFixture = JSON.parse(
        await readFile(join(repoRoot, 'lib-orchestrator', 'sessionManager', 'workState', 'fixtures', 'claude-idle-prompt.json'), 'utf8'),
      ) as { frame: { screenTail: string } }
      const svn = new SvnInvoker()
      const repoDir = join(t.root, 'chk07-repo')
      const repo = await SvnFixtureRepository.create(repoDir, svn)
      const owner = join(t.root, 'chk07-owner')
      await repo.run(t.root, ['checkout', repo.url, owner])
      await writeFile(join(owner, 'a.txt'), 'base\n', 'utf8')
      await writeFile(join(owner, '.worktree.json'), JSON.stringify({
        scripts: { after: [{ name: 'smoke', command: 'node -e "process.exit(0)"' }] },
      }, null, 2), 'utf8')
      await repo.run(owner, ['add', 'a.txt', '.worktree.json'])
      await repo.run(owner, ['propset', 'svn:global-ignores', '.worktrees\n.checkpoints', '.'])
      await repo.run(owner, ['commit', '-m', '[Fixture] Seed chk07-u with passing check'])
      await repo.run(owner, ['update'])

      const setupSeed = await WtSetupHarness.open(t.root, { name: 'chk07-trust' })
      const declared = await setupSeed.agreement.declared(owner)
      if (declared.kind !== 'read' || declared.value === null) throw new Error('Could not read .worktree.json for CHK07')
      const trustFile = join(t.root, 'chk07-setup-trust.json')
      CommandTrustStore.load(trustFile, () => {}).acknowledge(owner, declared.value.hash)

      const editedFlag = join(t.root, 'chk07-edited')
      const agentsDir = join(t.root, 'agents')
      await mkdir(agentsDir, { recursive: true })
      const idleFrame = `\x1b[2J\x1b[H${idleFixture.frame.screenTail}\n`
      await writeFile(join(agentsDir, 'chk07-claude.cjs'), [
        "const fs = require('node:fs');",
        "fs.writeFileSync('a.txt', 'edited for chk07\\n');",
        `fs.writeFileSync(${JSON.stringify(editedFlag)}, '1');`,
        `const frame = ${JSON.stringify(idleFrame)};`,
        'process.stdout.write(frame);',
        `const gate = ${JSON.stringify(workerGate.path)};`,
        'const tick = () => {',
        '  if (!fs.existsSync(gate)) process.exit(0);',
        '  process.stdout.write(frame);',
        '  setTimeout(tick, 500);',
        '};',
        'setTimeout(tick, 500);',
      ].join('\n'), 'utf8')
      await writeFile(join(agentsDir, 'claude.cmd'), `@"${process.execPath}" "%~dp0chk07-claude.cjs" %*\r\n`, 'utf8')

      const client = await WtClientHarness.launch({
        root: t.root,
        label: 'chk07-ui',
        prependedPath: agentsDir,
        setupTrustFile: trustFile,
      })
      try {

        const created = await client.cli<{ ok: boolean; value: { session: { sessionId: string } } }>([
          'sessions', 'create', '--agent', 'claude', '--mode', 'new',
          '--directory', owner, '--worktree', 'chk07-u', '--title', 'CHK07 validation run', '--prompt', 'Wait idle for validation run check',
        ])
        t.check('created live worktree session', created.ok)
        const sessionId = created.value.session.sessionId

        await RemoteUiScenarios.until(async () => {
          const edited = await readFile(editedFlag, 'utf8').then(() => true, () => false)
          if (!edited) return false
          const list = await client.cdp.bridge<{ ok?: boolean; value?: { sessions?: Array<{ sessionId: string; life: string; activity?: string }> } }>(`window.appClient.control.call('sessions.list', {})`)
          const row = list.value?.sessions?.find((s) => s.sessionId === sessionId)
          return row?.life === 'live' && row.activity === 'idle'
        }, 'CHK07 worker live, edited, and idle', 45_000)

        // Drive Finish to review:ready (checks passed) while the worker session stays live.
        await client.cdp.bridge(`window.appClient.control.call('sessions.finishWorktree', { session: { kind: 'sessionId', sessionId: ${JSON.stringify(sessionId)} }, choice: 'commit', confirmWorking: true })`)
        await RemoteUiScenarios.until(async () => {
          const list = await client.cdp.bridge<{ ok?: boolean; value?: { sessions?: Array<{ sessionId: string; actions?: { sections?: Array<{ card?: { state?: string } }> } }> } }>(`window.appClient.control.call('sessions.list', {})`)
          const row = list.value?.sessions?.find((s) => s.sessionId === sessionId)
          return row?.actions?.sections?.some((s) => s.card?.state === 'review:ready') === true
        }, 'Finish reached review:ready with checks passed', 45_000)

        // Start a managed validation run inside the prepared worktree.
        const started = await client.cdp.bridge<{ ok?: boolean; value?: { runId?: string }; error?: unknown }>(
          `window.appClient.control.call('sessions.runScript', ${JSON.stringify({
            session: { kind: 'sessionId', sessionId },
            command: StepHold.waitCommand(valGate.path, 0, 'VALIDATION_RUNNING'),
            title: 'dev-server',
          })})`,
        )
        t.log(`Validation run start: ${JSON.stringify(started)}`)
        t.check('started managed validation run', started.ok === true, JSON.stringify(started))

        await CardReader.openSession(client.cdp, sessionId)
        const card = await CardReader.waitForCard(client.cdp, 'review:ready')
        t.log(`Card: ${JSON.stringify(card)}`)

        let validationInfo = { hasList: false, hasRunTitle: false, hasStopButton: false, text: '' }
        await RemoteUiScenarios.until(async () => {
          validationInfo = await client.cdp.evaluate<typeof validationInfo>(`(() => {
            const box = document.querySelector('.worktree-validation');
            if (!box) return { hasList: false, hasRunTitle: false, hasStopButton: false, text: '' };
            const list = box.querySelector('ul[aria-label="Running in this worktree"]');
            const stop = list?.querySelector('button[aria-label="Stop dev-server"]') ?? null;
            const text = (box.textContent ?? '').trim();
            return { hasList: list !== null, hasRunTitle: text.includes('dev-server'), hasStopButton: stop !== null && (stop.textContent ?? '').trim() === 'Stop', text };
          })()`)
          return validationInfo.hasList && validationInfo.hasStopButton
        }, 'Validation run visible with Stop button', 15_000).catch(() => undefined)
        t.log(`Validation box: ${JSON.stringify(validationInfo)}`)

        const shot = await client.capture('T-WS-CHK-07-U')
        t.screenshot(shot)

        t.check('who is YOU', card.who === 'YOU', card.who)
        t.check('happened says 1 file ready, checks passed',
          card.happened.includes('1 file ready, checks passed'),
          card.happened)
        t.check('why is non-empty', card.why.length > 0, card.why)
        t.check('primary is Review and publish', card.primary?.label === 'Review and publish', card.primary?.label)
        t.check('alternatives has Back to work',
          card.alternatives.length === 1 && card.alternatives[0]?.label === 'Back to work',
          JSON.stringify(card.alternatives))
        t.check('More has Recheck files and Update and check again',
          card.more.some((p) => p.label === 'Recheck files') && card.more.some((p) => p.label === 'Update and check again'),
          JSON.stringify(card.more))
        t.check('validation run is visible with its Stop button',
          validationInfo.hasList && validationInfo.hasRunTitle && validationInfo.hasStopButton,
          JSON.stringify(validationInfo))
      } finally {
        await valGate.release()
        await workerGate.release()
        await client.close()
      }
    },
  },
]
