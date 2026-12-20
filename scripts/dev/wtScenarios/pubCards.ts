import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

import { SvnInvoker } from '../../../lib-orchestrator/svn/svnInvoker.js'
import { SvnWorktreeManager } from '../../../lib-orchestrator/svn/svnWorktreeManager.js'
import { RemoteUiScenarios } from '../../smoke/remoteUiScenarios.js'
import { FakeClock, SmokeWorkStates, SvnFixtureRepository, WtScenarioHarness } from '../../smoke/svnWorktreeHarness.js'
import type { WtScenarioTest } from '../wtScenarioRegistry.js'
import { CardReader } from './cardReader.js'
import { WtClientHarness } from './clientHarness.js'
import { StateSeed } from './stateSeed.js'
import { StepHold } from './stepHold.js'
import { SvnServeInstance } from './svnServe.js'

async function installPreCommitHook(repositoryDir: string, scriptBody: string): Promise<void> {
  const hooksDir = join(repositoryDir, 'hooks')
  await mkdir(hooksDir, { recursive: true })
  const jsFile = join(hooksDir, 'pre-commit.cjs')
  await writeFile(jsFile, scriptBody, 'utf8')
  if (process.platform === 'win32') {
    await writeFile(join(hooksDir, 'pre-commit.bat'), `@"${process.execPath}" "${jsFile}" %*\r\n`, 'utf8')
  } else {
    const sh = join(hooksDir, 'pre-commit')
    await writeFile(sh, `#!/bin/sh\n"${process.execPath}" "${jsFile}" "$@"\n`, 'utf8')
    await chmod(sh, 0o755)
  }
}

async function createSwitchableWorker(root: string, busyFlag: string, gatePath: string): Promise<string> {
  const repoRoot = resolve(import.meta.dirname, '..', '..', '..')
  const idleFixture = JSON.parse(
    await readFile(join(repoRoot, 'lib-orchestrator', 'sessionManager', 'workState', 'fixtures', 'claude-idle-prompt.json'), 'utf8'),
  ) as { frame: { screenTail: string } }
  const workingFixture = JSON.parse(
    await readFile(join(repoRoot, 'lib-orchestrator', 'sessionManager', 'workState', 'fixtures', 'claude-live-working.json'), 'utf8'),
  ) as { frame: { screenTail: string } }
  const agentsDir = join(root, 'agents')
  await mkdir(agentsDir, { recursive: true })
  const idleFrame = `\x1b[2J\x1b[H${idleFixture.frame.screenTail}\n`
  const busyFrame = `\x1b[2J\x1b[H${workingFixture.frame.screenTail}\n`
  await writeFile(join(agentsDir, 'switch-claude.cjs'), [
    "const fs = require('node:fs');",
    "fs.writeFileSync('a.txt', 'edited for pub01-u\\n');",
    `const idleFrame = ${JSON.stringify(idleFrame)};`,
    `const busyFrame = ${JSON.stringify(busyFrame)};`,
    `const busyFlag = ${JSON.stringify(busyFlag)};`,
    `const gate = ${JSON.stringify(gatePath)};`,
    'const draw = () => process.stdout.write(fs.existsSync(busyFlag) ? busyFrame : idleFrame);',
    'draw();',
    'const tick = () => {',
    '  if (!fs.existsSync(gate)) process.exit(0);',
    '  draw();',
    '  setTimeout(tick, 400);',
    '};',
    'setTimeout(tick, 400);',
  ].join('\n'), 'utf8')
  await writeFile(join(agentsDir, 'claude.cmd'), `@"${process.execPath}" "%~dp0switch-claude.cjs" %*\r\n`, 'utf8')
  return agentsDir
}

async function addExternalAtRevision(
  harness: WtScenarioHarness,
  mount: string,
  repoName: string,
  fileName: string,
  targetPreCommitRev: number,
): Promise<SvnFixtureRepository> {
  const repoDir = join(harness.root, repoName)
  const repo = await SvnFixtureRepository.create(repoDir, harness.svn)
  const wc = join(harness.root, `${repoName}-wc`)
  await repo.run(harness.root, ['checkout', repo.url, wc])
  await writeFile(join(wc, fileName), 'base\n', 'utf8')
  await repo.run(wc, ['add', fileName])
  await repo.run(wc, ['commit', '-m', `[${repoName}] r1`])
  for (let r = 2; r <= targetPreCommitRev; r += 1) {
    await writeFile(join(wc, fileName), `base rev ${r}\n`, 'utf8')
    await repo.run(wc, ['commit', '-m', `[${repoName}] r${r}`])
  }
  await repo.run(wc, ['update'])
  const existing = await harness.repository.run(harness.owner, ['propget', 'svn:externals', '.']).catch(() => '')
  const lines = existing.split(/\r?\n/).filter((line) => line.trim().length > 0 && !line.trim().endsWith(` ${mount}`))
  lines.push(`${repo.url} ${mount}`)
  await harness.repository.run(harness.owner, ['propset', 'svn:externals', `${lines.join('\n')}\n`, '.'])
  await harness.repository.run(harness.owner, ['commit', '-m', `[Fixture] Mount ${mount}`])
  await harness.repository.run(harness.owner, ['update'])
  return repo
}

export const pubCardTests: readonly WtScenarioTest[] = [
  {
    id: 'T-WS-PUB-01-U',
    level: 'U',
    async run(t) {
      const workerGate = await StepHold.create(t.root, 'pub01-worker')
      const busyFlag = join(t.root, 'pub01-busy.flag')
      const svn = new SvnInvoker()
      const repoDir = join(t.root, 'pub01-repo')
      const repo = await SvnFixtureRepository.create(repoDir, svn)
      const owner = join(t.root, 'pub01-owner')
      await repo.run(t.root, ['checkout', repo.url, owner])
      await writeFile(join(owner, 'a.txt'), 'base\n', 'utf8')
      await repo.run(owner, ['add', 'a.txt'])
      await repo.run(owner, ['propset', 'svn:global-ignores', '.worktrees\n.checkpoints', '.'])
      await repo.run(owner, ['commit', '-m', '[Fixture] Seed pub01-u'])
      await repo.run(owner, ['update'])
      const agentsDir = await createSwitchableWorker(t.root, busyFlag, workerGate.path)

      const client = await WtClientHarness.launch({
        root: t.root,
        label: 'pub01-ui',
        prependedPath: agentsDir,
      })
      try {
        const created = await client.cli<{ ok: boolean; value: { session: { sessionId: string } } }>([
          'sessions', 'create', '--agent', 'claude', '--mode', 'new',
          '--directory', owner, '--worktree', 'pub01-u', '--title', 'PUB01 awaiting idle', '--prompt', 'Wait idle then go busy before commit',
        ])
        t.check('created live worktree session', created.ok)
        const sessionId = created.value.session.sessionId

        await RemoteUiScenarios.until(async () => {
          const list = await client.cdp.bridge<{ ok?: boolean; value?: { sessions?: Array<{ sessionId: string; life: string; activity?: string }> } }>(`window.appClient.control.call('sessions.list', {})`)
          const row = list.value?.sessions?.find((s) => s.sessionId === sessionId)
          return row?.life === 'live' && row.activity === 'idle'
        }, 'Worker live and idle', 45_000)

        await client.cdp.bridge(`window.appClient.control.call('sessions.finishWorktree', { session: { kind: 'sessionId', sessionId: ${JSON.stringify(sessionId)} }, choice: 'commit', confirmWorking: true })`)
        await RemoteUiScenarios.until(async () => {
          const list = await client.cdp.bridge<{ ok?: boolean; value?: { sessions?: Array<{ sessionId: string; actions?: { sections?: Array<{ card?: { state?: string } }> } }> } }>(`window.appClient.control.call('sessions.list', {})`)
          const row = list.value?.sessions?.find((s) => s.sessionId === sessionId)
          return row?.actions?.sections?.some((s) => s.card?.state === 'review:ready') === true
        }, 'Reached review:ready', 45_000)

        await CardReader.openReview(client.cdp, sessionId)
        await RemoteUiScenarios.until(async () => client.cdp.evaluate<boolean>(`document.querySelector('textarea[aria-label="Commit message"]') !== null && document.querySelectorAll('.commit-targets input[type="checkbox"]').length > 0`), 'Review loaded', 30_000)
        await client.cdp.evaluate(`(() => {
          const ta = document.querySelector('textarea[aria-label="Commit message"]');
          if (!ta) return;
          const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
          setter?.call(ta, '[pub01-repo] Commit while worker goes busy');
          ta.dispatchEvent(new Event('input', { bubbles: true }));
        })()`)
        await RemoteUiScenarios.until(async () => client.cdp.evaluate<boolean>(`(() => {
          const btn = document.querySelector('.session-actions__split-face, .commit-actions .workflow__action--primary');
          return btn !== null && !btn.disabled;
        })()`), 'Publish button enabled', 20_000)

        // Flip worker back to busy before pressing Publish so commit pauses at awaiting-idle.
        await writeFile(busyFlag, 'busy', 'utf8')
        await RemoteUiScenarios.until(async () => {
          const list = await client.cdp.bridge<{ ok?: boolean; value?: { sessions?: Array<{ sessionId: string; activity?: string }> } }>(`window.appClient.control.call('sessions.list', {})`)
          const row = list.value?.sessions?.find((s) => s.sessionId === sessionId)
          return row?.activity !== 'idle'
        }, 'Worker transitioned to busy before Publish', 30_000)

        await client.cdp.evaluate(`(() => {
          const btn = document.querySelector('.session-actions__split-face, .commit-actions .workflow__action--primary');
          if (btn) btn.click();
        })()`)
        const card = await CardReader.waitForCard(client.cdp, 'awaiting-idle', 30_000)
        t.log(`Card: ${JSON.stringify(card)}`)
        const shot = await client.capture('T-WS-PUB-01-U')
        t.screenshot(shot)

        t.check('who is AGENT', card.who === 'AGENT', card.who)
        t.check('happened says Waiting until the worker stops writing',
          card.happened.includes('Waiting until the worker stops writing'),
          card.happened)
        t.check('why is non-empty', card.why.length > 0, card.why)
        t.check('no primary press on AGENT card', card.primary === null, JSON.stringify(card.primary))
        t.check('More offers Publish now…',
          card.more.some((press) => press.label === 'Publish now…'),
          JSON.stringify(card.more))
      } finally {
        await workerGate.release()
        await client.close()
      }
    },
  },
  {
    id: 'T-D01-U',
    level: 'U',
    async run(t) {
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'd01-u-seed', clock: () => clock.now() })
      const wt = await harness.createWorktree('wt-d01-u', { live: false, editA: null })
      const finished = await harness.actions.finish(wt.sessionId)
      t.check('seed reached nothing outcome and removed WT',
        finished.outcome?.result === 'nothing' && finished.outcome.worktree === 'removed',
        JSON.stringify(finished.outcome))

      const client = await WtClientHarness.launch({
        root: t.root,
        label: 'd01-ui',
        seed: StateSeed.fromHarness(harness),
      })
      try {
        await client.cdp.bridge(`window.appClient.control.call('tabs.open', { session: { kind: 'sessionId', sessionId: ${JSON.stringify(wt.sessionId)} } })`)
        let card = null as Awaited<ReturnType<typeof CardReader.read>> | null
        await RemoteUiScenarios.until(async () => {
          await client.cdp.evaluate(`(() => {
            const collapsed = Array.from(document.querySelectorAll('.session-actions__heading')).find((b) =>
              b.getBoundingClientRect().height > 0 && b.getAttribute('aria-expanded') === 'false');
            if (collapsed) { collapsed.click(); return; }
            const tab = Array.from(document.querySelectorAll('[role="tab"]')).find((el) => el.getBoundingClientRect().height > 0 && /Session actions/i.test(el.textContent || ''));
            if (tab && tab.getAttribute('aria-selected') !== 'true') { tab.click(); return; }
            const actionsBtn = Array.from(document.querySelectorAll('.jamat-session-toolbar__button')).find((b) =>
              b.getBoundingClientRect().height > 0 && !b.disabled && b.getAttribute('aria-pressed') === 'false' && (b.textContent || '').trim() === 'Actions');
            if (actionsBtn) actionsBtn.click();
          })()`)
          card = await CardReader.read(client.cdp).catch(() => null)
          return card !== null
        }, 'Any visible state card for D01', 20_000).catch(() => undefined)
        const liveRow = await client.cdp.bridge<{ ok?: boolean; value?: { sessions?: Array<{ sessionId: string; actions?: unknown; worktreeOutcome?: unknown }> } }>(`window.appClient.control.call('sessions.list', {})`)
        t.log(`D01 live row: ${JSON.stringify(liveRow.value?.sessions?.find((s) => s.sessionId === wt.sessionId))}`)
        t.log(`Card: ${JSON.stringify(card)}`)
        const shot = await client.capture('T-D01-U')
        t.screenshot(shot)

        t.check('card state is nothing-to-publish', card?.state === 'nothing-to-publish', JSON.stringify(card))
        if (card === null) return
        t.check('who is none (empty)', card.who === '', card.who)
        t.check('card says Nothing to publish; the worktree had no changes',
          card.happened.includes('Nothing to publish; the worktree had no changes'),
          JSON.stringify({ title: card.title, happened: card.happened }))
        t.check('primary is Close', card.primary?.label === 'Close', JSON.stringify(card.primary))
      } finally {
        await client.close()
      }
    },
  },
  {
    id: 'T-NF18-U',
    level: 'U',
    async run(t) {
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'nf18-u-seed', clock: () => clock.now() })
      // front commits at r5 (pre-commit r4), back commits at r3 (pre-commit r2), owner fails with pre-commit hook.
      await addExternalAtRevision(harness, 'front', 'front', 'front.txt', 4)
      await addExternalAtRevision(harness, 'back', 'back', 'back.txt', 2)
      const wt = await harness.createWorktree('wt-nf18-u', { live: false })
      await writeFile(join(wt.worktreePath, 'front', 'front.txt'), 'front edit for r5\n', 'utf8')
      await writeFile(join(wt.worktreePath, 'back', 'back.txt'), 'back edit for r3\n', 'utf8')

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      t.check('seed reached reviewing', harness.lifecycle(wt.sessionId)?.step === 'reviewing')

      await installPreCommitHook(harness.repository.directory, "console.error('owner hook rejected'); process.exit(1)\n")
      await harness.approveReview(wt.sessionId)
      const seedState = harness.lifecycle(wt.sessionId)
      t.log(`NF18 seed wait=${JSON.stringify(seedState?.wait)} verified=${JSON.stringify(seedState?.verified)} pub=${JSON.stringify(seedState?.publication)}`)
      t.check('seed reached partially-landed with front r5 and back r3 published',
        seedState?.wait?.kind === 'partially-landed'
        && (seedState.publication?.revisions.length ?? seedState.verified?.length ?? 0) === 2,
        JSON.stringify({ wait: seedState?.wait, pub: seedState?.publication, verified: seedState?.verified }))

      const client = await WtClientHarness.launch({
        root: t.root,
        label: 'nf18-ui',
        seed: StateSeed.fromHarness(harness),
      })
      try {
        await CardReader.openSession(client.cdp, wt.sessionId)
        const card = await CardReader.waitForCard(client.cdp)
        const liveRow = await client.cdp.bridge<{ ok?: boolean; value?: { sessions?: Array<{ sessionId: string; worktreeView?: unknown; actions?: unknown }> } }>(`window.appClient.control.call('sessions.list', {})`)
        t.log(`NF18 live row: ${JSON.stringify(liveRow.value?.sessions?.find((s) => s.sessionId === wt.sessionId)?.worktreeView)}`)
        t.log(`Card: ${JSON.stringify(card)}`)
        const shot = await client.capture('T-NF18-U')
        t.screenshot(shot)

        const allPresses = [...(card.primary === null ? [] : [card.primary]), ...card.alternatives, ...card.more]
        t.check('card state is partially-landed', card.state === 'partially-landed', card.state)
        t.check('who is YOU', card.who === 'YOU', card.who)
        t.check('happened names Published front r5, back r3 and owner failed with reason',
          card.happened.includes('Published')
          && card.happened.includes('front') && card.happened.includes('r5')
          && card.happened.includes('back') && card.happened.includes('r3')
          && /owner failed:/i.test(card.happened),
          card.happened)
        t.check('why is non-empty', card.why.length > 0, card.why)
        t.check('primary is Publish the rest', card.primary?.label === 'Publish the rest', JSON.stringify(card.primary))
        t.check('no Discard press offered after partial publication',
          !allPresses.some((press) => press.id === 'discard' || /discard/i.test(press.label)),
          JSON.stringify(allPresses))
      } finally {
        await client.close()
      }
    },
  },
  {
    id: 'T-NF21-U',
    level: 'U',
    async run(t) {
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'nf21-u-seed', clock: () => clock.now() })
      const wt = await harness.createWorktree('wt-nf21-u', { live: false })
      const hookMarker = 'E165001: pre-commit hook policy rejected missing ticket reference'
      await installPreCommitHook(harness.repository.directory, `console.error(${JSON.stringify(hookMarker)}); process.exit(1)\n`)

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      await harness.approveReview(wt.sessionId, { message: '[repo] First rejected commit' })
      if (harness.lifecycle(wt.sessionId)?.wait?.kind !== 'svn-failed') {
        await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
        await harness.actions.settled()
        if (harness.lifecycle(wt.sessionId)?.step === 'reviewing')
          await harness.approveReview(wt.sessionId, { message: '[repo] Second rejected commit' })
      }
      const seedWait = harness.lifecycle(wt.sessionId)?.wait
      t.log(`NF21 seed wait: ${JSON.stringify(seedWait)}`)
      t.check('seed reached svn-failed wait with hook stderr',
        seedWait?.kind === 'svn-failed' && seedWait.reason.includes(hookMarker),
        JSON.stringify(seedWait))

      const client = await WtClientHarness.launch({
        root: t.root,
        label: 'nf21-ui',
        seed: StateSeed.fromHarness(harness),
      })
      try {
        await CardReader.openSession(client.cdp, wt.sessionId)
        const card = await CardReader.waitForCard(client.cdp)
        t.log(`Card: ${JSON.stringify(card)}`)

        // Expand details toggle to verify raw hook output is behind Show svn output.
        const detailsText = await client.cdp.evaluate<string>(`(async () => {
          const btn = document.querySelector('.state-card__details-toggle');
          if (!btn) return '';
          if (btn.getAttribute('aria-expanded') !== 'true') {
            btn.click();
            await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
          }
          return (document.querySelector('[data-wt-card-details]')?.textContent ?? '').trim();
        })()`)
        t.log(`Expanded details: ${detailsText}`)
        const shot = await client.capture('T-NF21-U')
        t.screenshot(shot)

        t.check('card state is svn-failed', card.state === 'svn-failed', card.state)
        t.check('who is YOU', card.who === 'YOU', card.who)
        t.check('happened says svn commit failed: <plain cause> without raw hook text',
          /^svn commit failed:/i.test(card.happened) && !card.happened.includes(hookMarker),
          card.happened)
        t.check('primary is Retry', card.primary?.label === 'Retry', JSON.stringify(card.primary))
        t.check('alternatives include Fix with helper',
          card.alternatives.some((press) => press.label === 'Fix with helper'),
          JSON.stringify(card.alternatives))
        t.check('details toggle reads Show svn output and contains raw hook text',
          card.detailsLabel === 'Show svn output' && detailsText.includes(hookMarker),
          JSON.stringify({ detailsLabel: card.detailsLabel, detailsText }))
      } finally {
        await client.close()
      }
    },
  },
  {
    id: 'T-NF27-U',
    level: 'U',
    async run(t) {
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'nf27-u-seed', clock: () => clock.now() })
      const wt = await harness.createWorktree('wt-nf27-u', { live: false })
      harness.actions.afterPublication = async (cwd) => {
        await writeFile(join(cwd, 'a.txt'), 'corrective worker change\n', 'utf8')
        harness.actions.afterPublication = null
      }
      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      await harness.approveReview(wt.sessionId, { message: '[repo] NF27 published with differences' })
      const seedWait = harness.lifecycle(wt.sessionId)?.wait
      t.log(`NF27 seed wait: ${JSON.stringify(seedWait)}`)
      t.check('seed reached published-with-differences wait', seedWait?.kind === 'published-with-differences', JSON.stringify(seedWait))

      const client = await WtClientHarness.launch({
        root: t.root,
        label: 'nf27-ui',
        seed: StateSeed.fromHarness(harness),
      })
      try {
        await CardReader.openSession(client.cdp, wt.sessionId)
        const card = await CardReader.waitForCard(client.cdp, 'published-with-differences')
        t.log(`Card: ${JSON.stringify(card)}`)
        const shot = await client.capture('T-NF27-U')
        t.screenshot(shot)

        t.check('who is YOU', card.who === 'YOU', card.who)
        t.check('happened names Published rN and differing path a.txt',
          /Published\s+.*r\d+/i.test(card.happened)
          && card.happened.includes('a.txt')
          && card.happened.includes('differ from the review'),
          card.happened)
        t.check('why is non-empty', card.why.length > 0, card.why)
        t.check('primary is Verify again', card.primary?.label === 'Verify again', JSON.stringify(card.primary))
        t.check('More offers Review corrective changes…',
          card.more.some((press) => press.label === 'Review corrective changes…'),
          JSON.stringify(card.more))
      } finally {
        await client.close()
      }
    },
  },
  {
    id: 'T-U8-U',
    level: 'U',
    async run(t) {
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const svn = new SvnInvoker()
      const repoDir = join(t.root, 'u8-repo')
      const repo = await SvnFixtureRepository.create(repoDir, svn)
      const server = await SvnServeInstance.create(repoDir)
      try {
        const harness = await WtScenarioHarness.open(t.root, {
          name: 'u8-u-seed',
          clock: () => clock.now(),
        })
        // Re-checkout owner over svnserve so URL is svn://127.0.0.1:<port>/u8-repo.
        const svnOwner = join(t.root, 'u8-svn-owner')
        await repo.run(t.root, ['checkout', server.url, svnOwner])
        await writeFile(join(svnOwner, 'a.txt'), 'base\n', 'utf8')
        await repo.run(svnOwner, ['add', 'a.txt'])
        await repo.run(svnOwner, ['propset', 'svn:global-ignores', '.worktrees\n.checkpoints', '.'])
        await repo.run(svnOwner, ['commit', '-m', '[Fixture] Seed U8 repo'])
        await repo.run(svnOwner, ['update'])

        const made = await new SvnWorktreeManager(svn).create({ ownerDir: svnOwner, folder: 'wt-u8-u' })
        if (!made.ok) throw new Error(made.detail)
        const wtPath = made.value.worktreePath
        await writeFile(join(wtPath, 'a.txt'), 'worker edit for auth refusal\n', 'utf8')
        const sessionId = 'wt-u8-u'
        await harness.records.put({
          sessionId,
          kind: 'agent',
          title: 'U8 auth refusal',
          createdAt: clock.now() - 10_000,
          life: 'ended',
          endedAt: clock.now() - 5_000,
          binding: null,
          agent: { agentId: 'claude', launchMode: 'new', nativeSessionId: sessionId },
          directory: { mode: 'adHoc', path: svnOwner },
          worktree: {
            kind: 'svn',
            worktreePath: wtPath,
            repositoryRoot: svnOwner,
            branch: made.value.url,
            baseCommit: `r${made.value.baseRevision}`,
            agentStartedAt: clock.now() - 9_000,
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

        // Reach reviewing while anonymous read/write still works.
        await harness.actions.flow.start(sessionId, { choice: 'commit', requestedBy: 'window' })
        await harness.actions.settled()
        t.check('seed reached reviewing before turning on auth', harness.lifecycle(sessionId)?.step === 'reviewing')

        // Now require password auth for writes on svnserve so commit fails with real SVN E170001 authentication refusal.
        await server.configureAuth({ users: { alice: 'secret' }, anonAccess: 'read', authAccess: 'write' })
        const reviewVersion = harness.lifecycle(sessionId)!.version
        await harness.actions.flow.start(sessionId, {
          choice: 'commit',
          requestedBy: 'window',
          reviewVersion,
          selection: [join(wtPath, 'a.txt')],
          message: '[u8-repo] Commit with missing credentials',
          messageSource: 'person-local',
        })
        await harness.actions.settled()
        const seedWait = harness.lifecycle(sessionId)?.wait
        t.log(`U8 seed wait: ${JSON.stringify(seedWait)}`)
        t.check('seed reached auth or svn-failed wait with svnserve auth error',
          (seedWait?.kind === 'auth' || seedWait?.kind === 'svn-failed')
          && /E170001|Authentication|Authorization|credentials/i.test(seedWait?.reason ?? ''),
          JSON.stringify(seedWait))

        const client = await WtClientHarness.launch({
          root: t.root,
          label: 'u8-ui',
          seed: StateSeed.fromHarness(harness),
        })
        try {
          await CardReader.openSession(client.cdp, sessionId)
          const card = await CardReader.waitForCard(client.cdp)
          t.log(`Card: ${JSON.stringify(card)}`)

          const detailsText = await client.cdp.evaluate<string>(`(async () => {
            const btn = document.querySelector('.state-card__details-toggle');
            if (!btn) return '';
            if (btn.getAttribute('aria-expanded') !== 'true') {
              btn.click();
              await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
            }
            return (document.querySelector('[data-wt-card-details]')?.textContent ?? '').trim();
          })()`)
          t.log(`U8 details: ${detailsText}`)
          const shot = await client.capture('T-U8-U')
          t.screenshot(shot)

          t.check('card state is auth', card.state === 'auth', card.state)
          t.check('who is YOU', card.who === 'YOU', card.who)
          t.check('happened says SVN refused <op> to <url> without raw E170001 output',
            /SVN refused\s+\S+\s+to\s+svn:\/\//i.test(card.happened) && !/E170001/i.test(card.happened),
            card.happened)
          t.check('primary is Retry after sign-in', card.primary?.label === 'Retry after sign-in', JSON.stringify(card.primary))
          t.check('raw output is behind Show svn output',
            card.detailsLabel === 'Show svn output' && detailsText.length > 0,
            JSON.stringify({ detailsLabel: card.detailsLabel, detailsLen: detailsText.length }))
        } finally {
          await client.close()
        }
      } finally {
        await server.stop()
      }
    },
  },
  {
    id: 'T-NF20-U',
    level: 'U',
    async run(t) {
      // Part 1: round 1 held with step-hold during the automatic out-of-date re-sync -> JAMAT card, no primary.
      const rebaseHold = await StepHold.create(t.root, 'nf20-rebase-sync')
      const onceFlag = join(t.root, 'nf20-ood-once.flag')
      await writeFile(onceFlag, '1\n', 'utf8')
      const clock1 = new FakeClock(Date.UTC(2026, 11, 16))
      const h1 = await WtScenarioHarness.open(t.root, { name: 'nf20-u-round1', clock: () => clock1.now() })
      const wt1 = await h1.createWorktree('wt-nf20-u1', { live: false, editA: 'line 1\nround 1 card edit\n' })
      // Real pre-commit hook rejects the first commit with SVN E155011 out-of-date once, triggering automatic round 1.
      await installPreCommitHook(h1.repository.directory, [
        "const fs = require('node:fs');",
        `const flag = ${JSON.stringify(onceFlag)};`,
        "if (fs.existsSync(flag)) { fs.rmSync(flag, { force: true }); console.error(\"svn: E155011: File 'a.txt' is out of date\"); process.exit(1); }",
      ].join('\n'))

      const client1 = await WtClientHarness.launch({
        root: t.root,
        label: 'nf20-u-r1',
        seed: StateSeed.fromHarness(h1),
        env: { JAMAT_V3_HOLD_REBASE_SYNC_FILE: rebaseHold.path },
      })
      try {
        await client1.cdp.bridge(`window.appClient.control.call('sessions.finishWorktree', { session: { kind: 'sessionId', sessionId: ${JSON.stringify(wt1.sessionId)} }, choice: 'commit' })`)
        await RemoteUiScenarios.until(async () => {
          const list = await client1.cdp.bridge<{ ok?: boolean; value?: { sessions?: Array<{ sessionId: string; actions?: { sections?: Array<{ card?: { state?: string } }> } }> } }>(`window.appClient.control.call('sessions.list', {})`)
          const row = list.value?.sessions?.find((s) => s.sessionId === wt1.sessionId)
          return row?.actions?.sections?.some((s) => s.card?.state === 'review:ready') === true
        }, 'Reached review:ready in client for NF20 round 1', 45_000)
        t.check('round-1 client reached review:ready', true)

        await CardReader.openReview(client1.cdp, wt1.sessionId)
        await RemoteUiScenarios.until(async () => client1.cdp.evaluate<boolean>(`document.querySelector('textarea[aria-label="Commit message"]') !== null && document.querySelectorAll('.commit-targets input[type="checkbox"]').length > 0`), 'Review loaded for NF20 round 1', 30_000)
        await client1.cdp.evaluate(`(() => {
          const ta = document.querySelector('textarea[aria-label="Commit message"]');
          if (!ta) return;
          const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
          setter?.call(ta, '[repo] NF20 round 1 publish');
          ta.dispatchEvent(new Event('input', { bubbles: true }));
        })()`)
        await RemoteUiScenarios.until(async () => client1.cdp.evaluate<boolean>(`(() => {
          const btn = document.querySelector('.session-actions__split-face, .commit-actions .workflow__action--primary');
          return btn !== null && !btn.disabled;
        })()`), 'Publish button enabled for NF20 round 1', 20_000)
        await client1.cdp.evaluate(`(() => {
          const btn = document.querySelector('.session-actions__split-face, .commit-actions .workflow__action--primary');
          if (btn) btn.click();
        })()`)
        await RemoteUiScenarios.until(async () => {
          const list = await client1.cdp.bridge<{ ok?: boolean; value?: { sessions?: Array<{ sessionId: string; actions?: { sections?: Array<{ card?: { state?: string } }> } }> } }>(`window.appClient.control.call('sessions.list', {})`)
          const state = list.value?.sessions?.find((s) => s.sessionId === wt1.sessionId)?.actions?.sections?.[0]?.card?.state
          if (state === 'awaiting-idle') {
            await client1.cdp.bridge(`window.appClient.control.call('sessions.finishWorktree', { session: { kind: 'sessionId', sessionId: ${JSON.stringify(wt1.sessionId)} }, choice: 'commit', confirmWorking: true })`)
            return true
          }
          return state === 'repository-busy:retrying'
        }, 'Entered awaiting-idle or repository-busy:retrying', 30_000)

        let r1Card: Awaited<ReturnType<typeof CardReader.waitForCard>>
        try {
          r1Card = await CardReader.waitForCard(client1.cdp, 'repository-busy:retrying', 30_000)
        } catch (error) {
          const list = await client1.cdp.bridge<{ ok?: boolean; value?: { sessions?: Array<{ sessionId: string; worktreeView?: unknown; actions?: unknown }> } }>(`window.appClient.control.call('sessions.list', {})`)
          t.log(`Round 1 session on timeout: ${JSON.stringify(list.value?.sessions?.find((s) => s.sessionId === wt1.sessionId))}`)
          throw error
        }
        t.log(`Round 1 card: ${JSON.stringify(r1Card)}`)
        const shot1 = await client1.capture('T-NF20-U-round1')
        t.screenshot(shot1)

        t.check('round 1 card is repository-busy:retrying', r1Card.state === 'repository-busy:retrying', r1Card.state)
        t.check('round 1 who is JAMAT', r1Card.who === 'JAMAT', r1Card.who)
        t.check('round 1 has no primary press', r1Card.primary === null, JSON.stringify(r1Card.primary))
        t.check('round 1 happened mentions committing during publishing',
          r1Card.happened.includes('during publishing'),
          r1Card.happened)
      } finally {
        await rebaseHold.release()
        await client1.close()
      }

      // Part 2: round 4 seeded from a real 3-round bound run -> YOU card with Sync and check again.
      const clock2 = new FakeClock(Date.UTC(2026, 11, 16))
      const work2 = SmokeWorkStates.switchable({ busy: null, clock: () => clock2.now() })
      clock2.advance(20_000)
      const h2 = await WtScenarioHarness.open(t.root, { name: 'nf20-u-round4', workState: work2, clock: () => clock2.now() })
      await writeFile(join(h2.owner, 'b.txt'), 'b base\n', 'utf8')
      await h2.repository.run(h2.owner, ['add', 'b.txt'])
      await h2.repository.run(h2.owner, ['commit', '-m', '[Fixture] Seed b.txt'])
      await h2.repository.run(h2.owner, ['update'])
      const wt2 = await h2.createWorktree('wt-nf20-u4', { live: false, editA: 'line 1\nround 4 card edit\n' })
      h2.actions.checksOf = () => [{ name: 'smoke-check', command: 'node -e "process.exit(0)"' }]
      await h2.actions.flow.start(wt2.sessionId, { choice: 'commit', requestedBy: 'window' })
      await h2.actions.settled()
      let commits = 0
      const injectDisjoint = async () => {
        commits += 1
        await h2.incomingCommit('b.txt', `b base\nround4 commit ${commits}\n`, `[Fixture] Round4 disjoint ${commits}`)
      }
      work2.setBusy('pausing')
      await h2.approveReview(wt2.sessionId, { message: '[repo] Round 4 seed' })
      await injectDisjoint()
      h2.actions.onCheckEnded = async () => { if (commits < 4) await injectDisjoint() }
      work2.setIdle(clock2.now())
      clock2.advance(16_000)
      await h2.actions.flow.drive(wt2.sessionId)
      await h2.actions.settled()
      t.check('round-4 seed reached repository-busy wait', h2.lifecycle(wt2.sessionId)?.wait?.kind === 'repository-busy', JSON.stringify(h2.lifecycle(wt2.sessionId)?.wait))

      const client2 = await WtClientHarness.launch({
        root: t.root,
        label: 'nf20-u-r4',
        seed: StateSeed.fromHarness(h2),
      })
      try {
        await CardReader.openSession(client2.cdp, wt2.sessionId)
        const r4Card = await CardReader.waitForCard(client2.cdp, 'repository-busy:limit', 30_000)
        t.log(`Round 4 card: ${JSON.stringify(r4Card)}`)
        const shot2 = await client2.capture('T-NF20-U')
        t.screenshot(shot2)

        t.check('round 4 card is repository-busy:limit', r4Card.state === 'repository-busy:limit', r4Card.state)
        t.check('round 4 who is YOU', r4Card.who === 'YOU', r4Card.who)
        t.check('round 4 primary is Sync and check again', r4Card.primary?.label === 'Sync and check again', JSON.stringify(r4Card.primary))
        t.check('round 4 happened mentions 3 times', r4Card.happened.includes('3 times'), r4Card.happened)
      } finally {
        await client2.close()
      }
    },
  },
]
