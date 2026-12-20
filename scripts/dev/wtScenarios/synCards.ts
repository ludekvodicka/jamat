import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { SessionRecordsStore } from '../../../lib-orchestrator/sessionManager/worktreeSessionRecords.js'
import { SvnInvoker } from '../../../lib-orchestrator/svn/svnInvoker.js'
import { SvnWorktreeManager } from '../../../lib-orchestrator/svn/svnWorktreeManager.js'
import { RemoteUiScenarios } from '../../smoke/remoteUiScenarios.js'
import { FakeClock, SvnFixtureRepository, WtScenarioHarness } from '../../smoke/svnWorktreeHarness.js'
import type { WtScenarioTest } from '../wtScenarioRegistry.js'
import { CardReader } from './cardReader.js'
import { WtClientHarness } from './clientHarness.js'
import { StateSeed } from './stateSeed.js'
import { StepHold } from './stepHold.js'
import { SvnServeInstance } from './svnServe.js'

async function installHoldingPreCommitHook(repoDir: string, gatePath: string): Promise<void> {
  const hooksDir = join(repoDir, 'hooks')
  await mkdir(hooksDir, { recursive: true })
  const hookScript = join(hooksDir, 'hold-commit-card.cjs')
  await writeFile(hookScript, [
    "const fs = require('node:fs');",
    `const gate = ${JSON.stringify(gatePath)};`,
    'const end = Date.now() + 60000;',
    'const tick = () => { if (!fs.existsSync(gate) || Date.now() >= end) process.exit(0); setTimeout(tick, 50); };',
    'tick();',
  ].join('\n'), 'utf8')
  if (process.platform === 'win32') {
    await writeFile(join(hooksDir, 'pre-commit.bat'), `@"${process.execPath}" "${hookScript}"\r\n`, 'utf8')
  } else {
    const sh = join(hooksDir, 'pre-commit')
    await writeFile(sh, `#!/bin/sh\n"${process.execPath}" "${hookScript}"\n`, 'utf8')
    await chmod(sh, 0o755)
  }
}

async function createFakeIdleWorker(root: string, gatePath: string, editContent: string): Promise<string> {
  const repoRoot = resolve(import.meta.dirname, '..', '..', '..')
  const idleFixture = JSON.parse(
    await readFile(join(repoRoot, 'lib-orchestrator', 'sessionManager', 'workState', 'fixtures', 'claude-idle-prompt.json'), 'utf8'),
  ) as { frame: { screenTail: string } }
  const agentsDir = join(root, 'agents')
  await mkdir(agentsDir, { recursive: true })
  const workerScript = join(agentsDir, 'idle-claude.cjs')
  const idleFrame = `\x1b[2J\x1b[H${idleFixture.frame.screenTail}\n`
  await writeFile(workerScript, [
    "const fs = require('node:fs');",
    `fs.writeFileSync('a.txt', ${JSON.stringify(editContent)});`,
    `const frame = ${JSON.stringify(idleFrame)};`,
    'process.stdout.write(frame);',
    `const gate = ${JSON.stringify(gatePath)};`,
    'const tick = () => {',
    '  if (!fs.existsSync(gate)) process.exit(0);',
    '  process.stdout.write(frame);',
    '  setTimeout(tick, 500);',
    '};',
    'setTimeout(tick, 500);',
  ].join('\n'), 'utf8')
  await writeFile(join(agentsDir, 'claude.cmd'), `@"${process.execPath}" "%~dp0idle-claude.cjs" %*\r\n`, 'utf8')
  return agentsDir
}

export const synCardTests: readonly WtScenarioTest[] = [
  {
    id: 'T-WS-SYN-01-U',
    level: 'U',
    async run(t) {
      const gate = await StepHold.create(t.root, 'syn01-busy-worker')
      const repoRoot = resolve(import.meta.dirname, '..', '..', '..')
      const workingFixture = JSON.parse(
        await readFile(join(repoRoot, 'lib-orchestrator', 'sessionManager', 'workState', 'fixtures', 'claude-live-working.json'), 'utf8'),
      ) as { frame: { screenTail: string } }
      const svn = new SvnInvoker()
      const repoDir = join(t.root, 'syn01-repo')
      const repo = await SvnFixtureRepository.create(repoDir, svn)
      const owner = join(t.root, 'syn01-owner')
      await repo.run(t.root, ['checkout', repo.url, owner])
      await writeFile(join(owner, 'a.txt'), 'base\n', 'utf8')
      await repo.run(owner, ['add', 'a.txt'])
      await repo.run(owner, ['propset', 'svn:global-ignores', '.worktrees\n.checkpoints', '.'])
      await repo.run(owner, ['commit', '-m', '[Fixture] Seed syn01-u'])
      await repo.run(owner, ['update'])

      const agentsDir = join(t.root, 'agents')
      await mkdir(agentsDir, { recursive: true })
      const workerScript = join(agentsDir, 'busy-claude.cjs')
      const workingFrame = `\x1b[2J\x1b[H${workingFixture.frame.screenTail}\n`
      await writeFile(workerScript, [
        "const fs = require('node:fs');",
        "fs.writeFileSync('a.txt', 'edited while busy\\n');",
        `const frame = ${JSON.stringify(workingFrame)};`,
        'process.stdout.write(frame);',
        `const gate = ${JSON.stringify(gate.path)};`,
        'const tick = () => {',
        '  if (!fs.existsSync(gate)) process.exit(0);',
        '  process.stdout.write(frame);',
        '  setTimeout(tick, 500);',
        '};',
        'setTimeout(tick, 500);',
      ].join('\n'), 'utf8')
      await writeFile(join(agentsDir, 'claude.cmd'), `@"${process.execPath}" "%~dp0busy-claude.cjs" %*\r\n`, 'utf8')

      const client = await WtClientHarness.launch({
        root: t.root,
        label: 'syn01-ui',
        prependedPath: agentsDir,
      })
      try {
        const created = await client.cli<{ ok: boolean; value: { session: { sessionId: string } } }>([
          'sessions', 'create', '--agent', 'claude', '--mode', 'new',
          '--directory', owner, '--worktree', 'syn01-u', '--title', 'SYN01 busy card', '--prompt', 'Hold busy for card check',
        ])
        t.check('created worktree session with busy worker', created.ok)
        const sessionId = created.value.session.sessionId

        let lastRow: unknown = null
        try {
          await RemoteUiScenarios.until(async () => {
            const list = await client.cdp.bridge<{ ok?: boolean; value?: { sessions?: Array<{ sessionId: string; life: string; activity?: string; worktreeView?: unknown }> } }>(`window.appClient.control.call('sessions.list', {})`)
            const row = list.value?.sessions?.find((s) => s.sessionId === sessionId)
            lastRow = row ?? null
            return row?.life === 'live' && row.activity !== 'idle'
          }, 'Worker live and busy', 45_000)
        } catch (error) {
          t.log(`Last session row: ${JSON.stringify(lastRow)}`)
          throw error
        }

        await client.cdp.bridge(`window.appClient.control.call('sessions.finishWorktree', { session: { kind: 'sessionId', sessionId: ${JSON.stringify(sessionId)} }, choice: 'commit' })`)
        await CardReader.openSession(client.cdp, sessionId)
        const card = await CardReader.waitForCard(client.cdp, 'worker-busy')
        t.log(`Card: ${JSON.stringify(card)}`)

        t.check('who is AGENT', card.who === 'AGENT', card.who)
        t.check('happened starts with The worker is still working:', card.happened.startsWith('The worker is still working:'), card.happened)
        t.check('no primary press on AGENT card', card.primary === null, JSON.stringify(card.primary))
        t.check('More offers Sync now…', card.more.some((press) => press.label === 'Sync now…'), JSON.stringify(card.more))

        const chip = await CardReader.readChip(client.cdp, sessionId)
        t.log(`Chip: ${JSON.stringify(chip)}`)
        t.check('no red ! attention mark on busy worker row', chip.found && !chip.hasRedAttention, JSON.stringify(chip))

        const shot = await client.capture('T-WS-SYN-01-U')
        t.screenshot(shot)
      } finally {
        await gate.release()
        await client.close()
      }
    },
  },
  {
    id: 'T-NF01-U-syncing',
    level: 'U',
    async run(t) {
      const svn = new SvnInvoker()
      const repoDir = join(t.root, 'nf01-syncing-repo')
      const repo = await SvnFixtureRepository.create(repoDir, svn)
      const server = await SvnServeInstance.create(repoDir, { slowDelayMs: 1 })
      server.setSlowDelay(0)
      try {
        const owner = join(t.root, 'owner')
        await repo.run(t.root, ['checkout', server.url, owner])
        await writeFile(join(owner, 'a.txt'), 'base\n', 'utf8')
        await repo.run(owner, ['add', 'a.txt'])
        await repo.run(owner, ['propset', 'svn:global-ignores', '.worktrees\n.checkpoints', '.'])
        await repo.run(owner, ['commit', '-m', '[Fixture] Seed syncing repo'])
        await repo.run(owner, ['update'])

        const manager = new SvnWorktreeManager(svn)
        const made = await manager.create({ ownerDir: owner, folder: 'wt-nf01-syncing' })
        if (!made.ok) throw new Error(made.detail)
        const wtPath = made.value.worktreePath
        const baseRev = made.value.baseRevision
        await writeFile(join(wtPath, 'a.txt'), 'worker edit\n', 'utf8')

        const other = join(t.root, 'other')
        await repo.run(t.root, ['checkout', server.url, other])
        for (const index of [1, 2, 3]) {
          await writeFile(join(other, `incoming-${index}.txt`), `rev ${index}\n`, 'utf8')
          await repo.run(other, ['add', `incoming-${index}.txt`])
          await repo.run(other, ['commit', '-m', `[Fixture] Incoming revision ${index}`])
        }
        const headRev = Number((await repo.run(other, ['info', '--show-item', 'revision', server.url])).trim())

        const recordsFile = join(t.root, 'records.json')
        const records = await SessionRecordsStore.load(recordsFile, { snapshotsDirectory: join(t.root, 'snapshots'), report: () => {} })
        const sessionId = 'wt-nf01-syncing'
        await records.put({
          sessionId,
          kind: 'agent',
          title: 'NF01 syncing card',
          createdAt: Date.now() - 10_000,
          life: 'ended',
          endedAt: Date.now() - 5_000,
          binding: null,
          agent: { agentId: 'claude', launchMode: 'new', nativeSessionId: sessionId },
          directory: { mode: 'adHoc', path: owner },
          worktree: {
            kind: 'svn',
            worktreePath: wtPath,
            repositoryRoot: owner,
            branch: made.value.url,
            baseCommit: `r${baseRev}`,
            agentStartedAt: Date.now() - 9_000,
            ...(made.value.directoryId === null ? {} : { directoryId: made.value.directoryId }),
          },
          worktreeLifecycle: {
            version: 0,
            actionId: null,
            phase: 'active',
            outOfDate: 0,
            journal: [],
            facts: { worker: { liveness: 'stopped', resumeFailures: 0 } },
          },
        })

        const client = await WtClientHarness.launch({
          root: t.root,
          label: 'nf01-syncing-ui',
          seed: { recordsFile },
        })
        try {
          server.setSlowDelay(800)
          await client.cdp.bridge(`window.appClient.control.call('sessions.finishWorktree', { session: { kind: 'sessionId', sessionId: ${JSON.stringify(sessionId)} }, choice: 'commit' })`)
          await CardReader.openSession(client.cdp, sessionId)
          await RemoteUiScenarios.until(async () => {
            const current = await CardReader.read(client.cdp).catch(() => null)
            return current !== null && current.state === 'syncing' && current.happened.includes('Bringing in')
          }, 'Syncing card with revision range', 35_000).catch(() => undefined)
          const card = await CardReader.waitForCard(client.cdp, 'syncing')
          t.log(`Card: ${JSON.stringify(card)}`)
          const shot = await client.capture('T-NF01-U-syncing')
          t.screenshot(shot)

          t.check('who is JAMAT', card.who === 'JAMAT', card.who)
          t.check(`happened names 3 newer revisions (r${baseRev} to r${headRev})`,
            card.happened.includes('Bringing in 3 newer revisions')
            && (card.happened.includes(`(r${baseRev} to r${headRev})`) || card.happened.includes(`(r${baseRev + 1} to r${headRev})`)),
            card.happened)
          t.check('why is non-empty', card.why.length > 0, card.why)
          t.check('no primary press', card.primary === null, JSON.stringify(card.primary))
          t.check('no alternatives', card.alternatives.length === 0, JSON.stringify(card.alternatives))
          t.check('no More items', card.more.length === 0, JSON.stringify(card.more))
        } finally {
          server.setSlowDelay(0)
          await client.close()
        }
      } finally {
        await server.stop()
      }
    },
  },
  {
    id: 'T-NF01-U-checking',
    level: 'U',
    async run(t) {
      const gate = await StepHold.create(t.root, 'nf01-checking')
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, {
        name: 'nf01-checking-seed',
        clock: () => clock.now(),
        production: ['checks'],
      })
      const config = JSON.stringify({
        scripts: {
          after: [
            { name: 'typecheck', command: StepHold.waitCommand(gate.path, 0, 'checking typecheck...') },
            { name: 'unit-tests', command: 'node -e "process.exit(0)"' },
          ],
        },
      }, null, 2)
      await writeFile(join(harness.owner, '.worktree.json'), config, 'utf8')
      await harness.repository.run(harness.owner, ['add', '.worktree.json'])
      await harness.repository.run(harness.owner, ['commit', '-m', '[Fixture] Declare two checks'])
      await harness.repository.run(harness.owner, ['update'])
      const declared = await harness.actions.agreement.declared(harness.owner)
      if (declared.kind !== 'read' || declared.value === null) throw new Error('Could not read .worktree.json')
      harness.actions.trust.acknowledge(harness.owner, declared.value.hash)
      const wt = await harness.createWorktree('wt-nf01-checking', { live: false })

      const client = await WtClientHarness.launch({
        root: t.root,
        label: 'nf01-checking-ui',
        seed: StateSeed.fromHarness(harness),
      })
      try {
        await client.cdp.bridge(`window.appClient.control.call('sessions.finishWorktree', { session: { kind: 'sessionId', sessionId: ${JSON.stringify(wt.sessionId)} }, choice: 'commit' })`)
        await CardReader.openSession(client.cdp, wt.sessionId)
        const card = await CardReader.waitForCard(client.cdp, 'checking')
        t.log(`Card: ${JSON.stringify(card)}`)

        t.check('who is JAMAT', card.who === 'JAMAT', card.who)
        t.check('happened names check typecheck (1 of 2)', card.happened.includes('Running check typecheck (1 of 2)'), card.happened)
        t.check('why is non-empty', card.why.length > 0, card.why)
        t.check('no primary press', card.primary === null, JSON.stringify(card.primary))
        t.check('no alternatives', card.alternatives.length === 0, JSON.stringify(card.alternatives))
        t.check('More offers Stop check and Back to work',
          card.more.some((press) => press.label === 'Stop check')
          && card.more.some((press) => press.label === 'Back to work'),
          JSON.stringify(card.more))

        const shot = await client.capture('T-NF01-U-checking')
        t.screenshot(shot)
      } finally {
        await gate.release()
        await client.close()
      }
    },
  },
  {
    id: 'T-NF01-U-preparing',
    level: 'U',
    async run(t) {
      const gate = await StepHold.create(t.root, 'nf01-preparing')
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'nf01-preparing-seed', clock: () => clock.now() })
      await writeFile(join(harness.owner, 'b.txt'), 'b base\n', 'utf8')
      await harness.repository.run(harness.owner, ['add', 'b.txt'])
      await harness.repository.run(harness.owner, ['commit', '-m', '[Fixture] Add b.txt'])
      await harness.repository.run(harness.owner, ['update'])
      const wt = await harness.createWorktree('wt-nf01-preparing', { live: false })
      await writeFile(join(wt.worktreePath, 'b.txt'), 'b edited\n', 'utf8')

      const client = await WtClientHarness.launch({
        root: t.root,
        label: 'nf01-preparing-ui',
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
        const shot = await client.capture('T-NF01-U-preparing')
        t.screenshot(shot)

        t.check('who is JAMAT', card.who === 'JAMAT', card.who)
        t.check('happened says Preparing the review of 2 files', card.happened.includes('Preparing the review of 2 files'), card.happened)
        t.check('why is non-empty', card.why.length > 0, card.why)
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
    id: 'T-NF01-U-publishing',
    level: 'U',
    async run(t) {
      const workerGate = await StepHold.create(t.root, 'nf01-publishing-worker')
      const commitGate = await StepHold.create(t.root, 'nf01-publishing-commit')
      const svn = new SvnInvoker()
      const repoDir = join(t.root, 'nf01-pub-repo')
      const repo = await SvnFixtureRepository.create(repoDir, svn)
      const owner = join(t.root, 'nf01-pub-owner')
      await repo.run(t.root, ['checkout', repo.url, owner])
      await writeFile(join(owner, 'a.txt'), 'base\n', 'utf8')
      await repo.run(owner, ['add', 'a.txt'])
      await repo.run(owner, ['propset', 'svn:global-ignores', '.worktrees\n.checkpoints', '.'])
      await repo.run(owner, ['commit', '-m', '[Fixture] Seed nf01-publishing'])
      await repo.run(owner, ['update'])
      const agentsDir = await createFakeIdleWorker(t.root, workerGate.path, 'worker edit for publishing card\n')

      const client = await WtClientHarness.launch({
        root: t.root,
        label: 'nf01-publishing-ui',
        prependedPath: agentsDir,
      })
      try {
        const created = await client.cli<{ ok: boolean; value: { session: { sessionId: string } } }>([
          'sessions', 'create', '--agent', 'claude', '--mode', 'new',
          '--directory', owner, '--worktree', 'nf01-pub', '--title', 'NF01 publishing card', '--prompt', 'Wait idle for publish card',
        ])
        t.check('created live worktree session', created.ok)
        const sessionId = created.value.session.sessionId

        await RemoteUiScenarios.until(async () => {
          const list = await client.cdp.bridge<{ ok?: boolean; value?: { sessions?: Array<{ sessionId: string; life: string; activity?: string }> } }>(`window.appClient.control.call('sessions.list', {})`)
          const row = list.value?.sessions?.find((s) => s.sessionId === sessionId)
          return row?.life === 'live' && row.activity === 'idle'
        }, 'Publishing worker live and idle', 45_000)

        await client.cdp.bridge(`window.appClient.control.call('sessions.finishWorktree', { session: { kind: 'sessionId', sessionId: ${JSON.stringify(sessionId)} }, choice: 'commit', confirmWorking: true })`)
        await RemoteUiScenarios.until(async () => {
          const list = await client.cdp.bridge<{ ok?: boolean; value?: { sessions?: Array<{ sessionId: string; actions?: { sections?: Array<{ card?: { state?: string } }> } }> } }>(`window.appClient.control.call('sessions.list', {})`)
          const row = list.value?.sessions?.find((s) => s.sessionId === sessionId)
          return row?.actions?.sections?.some((s) => s.card?.state === 'review:ready') === true
        }, 'Live client reached review:ready', 45_000)

        await installHoldingPreCommitHook(repoDir, commitGate.path)
        await CardReader.openReview(client.cdp, sessionId)
        await RemoteUiScenarios.until(async () => client.cdp.evaluate<boolean>(`document.querySelector('textarea[aria-label="Commit message"]') !== null && document.querySelectorAll('.commit-targets input[type="checkbox"]').length > 0`), 'Review form loaded', 30_000)
        await client.cdp.evaluate(`(() => {
          const ta = document.querySelector('textarea[aria-label="Commit message"]');
          if (!ta) return;
          const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
          setter?.call(ta, '[nf01-pub-repo] Publish held fixture');
          ta.dispatchEvent(new Event('input', { bubbles: true }));
        })()`)
        await RemoteUiScenarios.until(async () => client.cdp.evaluate<boolean>(`(() => {
          const btn = document.querySelector('.session-actions__split-face, .commit-actions .workflow__action--primary');
          return btn !== null && !btn.disabled;
        })()`), 'Review Publish button enabled', 20_000)
        await client.cdp.evaluate(`(() => {
          const btn = document.querySelector('.session-actions__split-face, .commit-actions .workflow__action--primary');
          if (btn) btn.click();
        })()`)
        const card = await CardReader.waitForCard(client.cdp, 'publishing', 30_000)
        t.log(`Card: ${JSON.stringify(card)}`)
        const shot = await client.capture('T-NF01-U-publishing')
        t.screenshot(shot)

        t.check('who is JAMAT', card.who === 'JAMAT', card.who)
        t.check('happened names Publishing to <repo>', /Publishing to .+/i.test(card.happened), card.happened)
        t.check('why is non-empty', card.why.length > 0, card.why)
        t.check('no primary press', card.primary === null, JSON.stringify(card.primary))
        t.check('no alternatives', card.alternatives.length === 0, JSON.stringify(card.alternatives))
        t.check('no More presses', card.more.length === 0, JSON.stringify(card.more))
      } finally {
        await commitGate.release()
        await workerGate.release()
        await client.close()
      }
    },
  },
  {
    id: 'T-WS-SYN-03-U',
    level: 'U',
    async run(t) {
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, {
        name: 'syn03-seed',
        clock: () => clock.now(),
        production: ['outside-change'],
      })
      const wt = await harness.createWorktree('wt-syn03-u', { live: false })
      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      await writeFile(join(wt.worktreePath, 'outside-one.txt'), 'first outside add\n', 'utf8')
      await writeFile(join(wt.worktreePath, 'outside-two.txt'), 'second outside add\n', 'utf8')
      await harness.repository.run(wt.worktreePath, ['add', 'outside-one.txt', 'outside-two.txt'])
      await harness.actions.commands.verify(wt.worktreePath).catch(() => undefined)
      t.check('seed reached changed-outside wait with 2 paths', harness.lifecycle(wt.sessionId)?.wait?.kind === 'changed-outside')

      const client = await WtClientHarness.launch({
        root: t.root,
        label: 'syn03-ui',
        seed: StateSeed.fromHarness(harness),
      })
      try {
        await CardReader.openSession(client.cdp, wt.sessionId)
        const card = await CardReader.waitForCard(client.cdp, 'changed-outside:before')
        t.log(`Card: ${JSON.stringify(card)}`)
        const shot = await client.capture('T-WS-SYN-03-U')
        t.screenshot(shot)

        t.check('who is YOU', card.who === 'YOU', card.who)
        t.check('happened names both outside paths',
          card.happened.includes('outside-one.txt') && card.happened.includes('outside-two.txt'),
          card.happened)
        t.check('why is non-empty', card.why.length > 0, card.why)
        t.check('primary is Recheck files', card.primary?.label === 'Recheck files', card.primary?.label)
        t.check('alternatives has Back to work',
          card.alternatives.length === 1 && card.alternatives[0]?.label === 'Back to work',
          JSON.stringify(card.alternatives))
        t.check('More has Open in VS Code, Keep worktree, Discard worktree…',
          card.more.some((p) => p.label === 'Open in VS Code')
          && card.more.some((p) => p.label === 'Keep worktree')
          && card.more.some((p) => p.label === 'Discard worktree…'),
          JSON.stringify(card.more))
      } finally {
        await client.close()
      }
    },
  },
  {
    id: 'T-WS-SYN-04-U',
    level: 'U',
    async run(t) {
      const gate = await StepHold.create(t.root, 'syn04-idle-worker')
      const svn = new SvnInvoker()
      const repoDir = join(t.root, 'syn04-repo')
      const repo = await SvnFixtureRepository.create(repoDir, svn)
      const owner = join(t.root, 'syn04-owner')
      await repo.run(t.root, ['checkout', repo.url, owner])
      await writeFile(join(owner, 'a.txt'), 'base\n', 'utf8')
      await repo.run(owner, ['add', 'a.txt'])
      await repo.run(owner, ['propset', 'svn:global-ignores', '.worktrees\n.checkpoints', '.'])
      await repo.run(owner, ['commit', '-m', '[Fixture] Seed syn04-u'])
      await repo.run(owner, ['update'])
      const agentsDir = await createFakeIdleWorker(t.root, gate.path, 'edited before worker sync\n')

      const client = await WtClientHarness.launch({
        root: t.root,
        label: 'syn04-ui',
        prependedPath: agentsDir,
      })
      try {
        const created = await client.cli<{ ok: boolean; value: { session: { sessionId: string } } }>([
          'sessions', 'create', '--agent', 'claude', '--mode', 'new',
          '--directory', owner, '--worktree', 'syn04-u', '--title', 'SYN04 synced card', '--prompt', 'Wait idle for worker sync',
        ])
        t.check('created worktree session with idle worker', created.ok)
        const sessionId = created.value.session.sessionId

        await RemoteUiScenarios.until(async () => {
          const list = await client.cdp.bridge<{ ok?: boolean; value?: { sessions?: Array<{ sessionId: string; life: string; activity?: string }> } }>(`window.appClient.control.call('sessions.list', {})`)
          const row = list.value?.sessions?.find((s) => s.sessionId === sessionId)
          return row?.life === 'live' && row.activity === 'idle'
        }, 'Worker live and idle', 45_000)

        const synced = await client.cdp.bridge<{ ok?: boolean; detail?: string }>(
          `window.appClient.control.call('sessions.sync', { session: { kind: 'sessionId', sessionId: ${JSON.stringify(sessionId)} } })`,
        )
        t.check('sessions.sync completed cleanly with no Finish started', synced.ok === true, JSON.stringify(synced))

        await CardReader.openSession(client.cdp, sessionId)
        await RemoteUiScenarios.until(async () => {
          const current = await CardReader.read(client.cdp).catch(() => null)
          return current !== null && (current.happened.includes('Worktree synced') || current.title.includes('Worktree synced'))
        }, 'Worktree synced card after sessions.sync', 15_000).catch(() => undefined)
        const card = await CardReader.waitForCard(client.cdp)
        t.log(`Card: ${JSON.stringify(card)}`)
        const shot = await client.capture('T-WS-SYN-04-U')
        t.screenshot(shot)

        t.check('who is none (D10 allows primary Finish only when actor is not JAMAT)', card.who === '', card.who)
        t.check('card says Worktree synced; Finish not started',
          card.happened.includes('Worktree synced; Finish not started') || card.title.includes('Worktree synced; Finish not started'),
          JSON.stringify({ title: card.title, happened: card.happened }))
        t.check('why is non-empty', card.why.length > 0, card.why)
        t.check('primary is Finish', card.primary?.label === 'Finish', JSON.stringify(card.primary))
      } finally {
        await gate.release()
        await client.close()
      }
    },
  },
  {
    id: 'T-WS-SYN-19-U',
    level: 'U',
    async run(t) {
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, {
        name: 'syn19-seed',
        clock: () => clock.now(),
        production: ['outside-change'],
      })
      const frontRepoDir = join(harness.root, 'front-repo')
      const frontRepo = await SvnFixtureRepository.create(frontRepoDir, harness.svn)
      const frontWc = join(harness.root, 'front-wc')
      await frontRepo.run(harness.root, ['checkout', frontRepo.url, frontWc])
      await writeFile(join(frontWc, 'front.txt'), 'front base\n', 'utf8')
      await frontRepo.run(frontWc, ['add', 'front.txt'])
      await frontRepo.run(frontWc, ['commit', '-m', '[front] Initial'])
      await harness.repository.run(harness.owner, ['propset', 'svn:externals', `${frontRepo.url} front\n`, '.'])
      await harness.repository.run(harness.owner, ['commit', '-m', '[Fixture] Mount front'])
      await harness.repository.run(harness.owner, ['update'])

      const wt = await harness.createWorktree('wt-syn19-u', { live: false })
      const frontPath = join(wt.worktreePath, 'front')
      await writeFile(join(frontPath, 'front.txt'), 'front edited\n', 'utf8')
      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      const reviewState = harness.lifecycle(wt.sessionId)
      t.check('seed reached reviewing for 2-repo publish', reviewState?.step === 'reviewing')
      if (reviewState === undefined) return

      let injected = false
      harness.actions.afterPublication = async (cwd) => {
        if (injected || cwd !== frontPath) return
        injected = true
        await writeFile(join(wt.worktreePath, 'outside-after.txt'), 'added after front committed\n', 'utf8')
        await harness.repository.run(wt.worktreePath, ['add', 'outside-after.txt'])
      }
      await harness.actions.flow.start(wt.sessionId, {
        choice: 'commit',
        requestedBy: 'window',
        reviewVersion: reviewState.version,
        selection: [join(wt.worktreePath, 'a.txt'), join(frontPath, 'front.txt')],
        message: '[repo] Publish multi-repo',
        messageSource: 'person-local',
        repositories: reviewState.review?.repositories?.map((row) => ({
          ...row,
          message: `${row.expectedPrefix} Publish multi-repo`,
          source: 'person-local' as const,
          acknowledged: [],
        })),
      })
      await harness.actions.settled()
      const after = harness.lifecycle(wt.sessionId)
      t.log(`SYN-19 seed lifecycle: ${JSON.stringify({ wait: after?.wait, verified: after?.verified, publication: after?.publication })}`)
      t.check('seed waits changed-outside after front committed',
        after?.wait?.kind === 'changed-outside' && ((after.publication?.revisions.length ?? 0) > 0 || (after.verified?.length ?? 0) > 0),
        JSON.stringify({ wait: after?.wait, pub: after?.publication, verified: after?.verified }))

      const client = await WtClientHarness.launch({
        root: t.root,
        label: 'syn19-ui',
        seed: StateSeed.fromHarness(harness),
      })
      try {
        await CardReader.openSession(client.cdp, wt.sessionId)
        const card = await CardReader.waitForCard(client.cdp)
        const liveRow = await client.cdp.bridge<{ ok?: boolean; value?: { sessions?: Array<{ sessionId: string; workflow?: unknown }> } }>(`window.appClient.control.call('sessions.list', {})`)
        t.log(`Live workflow: ${JSON.stringify(liveRow.value?.sessions?.find((s) => s.sessionId === wt.sessionId)?.workflow)}`)
        t.log(`Card: ${JSON.stringify(card)}`)
        const shot = await client.capture('T-WS-SYN-19-U')
        t.screenshot(shot)

        const allPresses = [...(card.primary === null ? [] : [card.primary]), ...card.alternatives, ...card.more]
        t.check('card state is changed-outside:after', card.state === 'changed-outside:after', card.state)
        t.check('who is YOU', card.who === 'YOU', card.who)
        t.check('happened names outside-after.txt after publishing started',
          card.happened.includes('outside-after.txt') && card.happened.toLowerCase().includes('publish'),
          card.happened)
        t.check('why is non-empty', card.why.length > 0, card.why)
        t.check('primary is Keep worktree', card.primary?.label === 'Keep worktree', card.primary?.label)
        t.check('no Back to work press', !allPresses.some((p) => p.label === 'Back to work'), JSON.stringify(allPresses))
        t.check('no Discard worktree… press', !allPresses.some((p) => p.label === 'Discard worktree…'), JSON.stringify(allPresses))
        t.check('More offers Open in VS Code', card.more.some((p) => p.label === 'Open in VS Code'), JSON.stringify(card.more))
      } finally {
        await client.close()
      }
    },
  },
  {
    id: 'T-WS-SYN-07-U',
    level: 'U',
    async run(t) {
      // FU; seed: T-WS-SYN-07 kept at its `locked` wait -> card shows YOU · An interrupted svn command left a lock · Repair and retry; Show svn output.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'syn07-seed', clock: () => clock.now() })
      const wt = await harness.createWorktree('wt-syn07-u', { live: false })
      await harness.incomingCommit('incoming-lock.txt', 'incoming for lock card\n', '[Fixture] Incoming for SYN-07-U')
      const db = new DatabaseSync(join(wt.worktreePath, '.svn', 'wc.db'))
      try {
        db.exec("INSERT OR REPLACE INTO WC_LOCK (wc_id, local_dir_relpath, locked_levels) VALUES (1, '', -1)")
      } finally {
        db.close()
      }

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      t.check('seed reached locked wait', harness.lifecycle(wt.sessionId)?.wait?.kind === 'locked', JSON.stringify(harness.lifecycle(wt.sessionId)?.wait))

      const client = await WtClientHarness.launch({
        root: t.root,
        label: 'syn07-ui',
        seed: StateSeed.fromHarness(harness),
      })
      try {
        await CardReader.openSession(client.cdp, wt.sessionId)
        const card = await CardReader.waitForCard(client.cdp, 'locked:worktree')
        t.log(`Card: ${JSON.stringify(card)}`)
        const shot = await client.capture('T-WS-SYN-07-U')
        t.screenshot(shot)

        t.check('who is YOU', card.who === 'YOU', card.who)
        t.check('happened says An interrupted svn command left a lock',
          card.happened.includes('An interrupted svn command left a lock'),
          card.happened)
        t.check('primary is Repair and retry with repair-and-retry action id',
          card.primary?.id === 'repair-and-retry' && card.primary.label === 'Repair and retry',
          JSON.stringify(card.primary))
        t.check('Show svn output details toggle is present',
          card.detailsLabel === 'Show svn output',
          JSON.stringify(card.detailsLabel))
      } finally {
        await client.close()
      }
    },
  },
]
