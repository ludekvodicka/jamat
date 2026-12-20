import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

import { SvnInvoker } from '../../../lib-orchestrator/svn/svnInvoker.js'
import { RemoteUiScenarios } from '../../smoke/remoteUiScenarios.js'
import { FakeClock, SvnFixtureRepository, WtScenarioHarness } from '../../smoke/svnWorktreeHarness.js'
import type { WtScenarioTest } from '../wtScenarioRegistry.js'
import { CardReader } from './cardReader.js'
import { WtClientHarness } from './clientHarness.js'
import { HostRuntimeStub } from './hostStub.js'
import { StateSeed } from './stateSeed.js'
import { StepHold } from './stepHold.js'

async function createIdleWorkerDir(root: string, gatePath: string): Promise<string> {
  const repoRoot = resolve(import.meta.dirname, '..', '..', '..')
  const idleFixture = JSON.parse(
    await readFile(join(repoRoot, 'lib-orchestrator', 'sessionManager', 'workState', 'fixtures', 'claude-idle-prompt.json'), 'utf8'),
  ) as { frame: { screenTail: string } }
  const agentsDir = join(root, 'rcv-agents')
  await mkdir(agentsDir, { recursive: true })
  const frame = `\x1b[2J\x1b[H${idleFixture.frame.screenTail}\n`
  await writeFile(join(agentsDir, 'idle-claude.cjs'), [
    "const fs = require('node:fs');",
    `const frame = ${JSON.stringify(frame)};`,
    `const gate = ${JSON.stringify(gatePath)};`,
    'process.stdout.write(frame);',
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

export const rcvCardTests: readonly WtScenarioTest[] = [
  {
    id: 'T-WS-RCV-02-U',
    level: 'U',
    async run(t) {
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const hostStub = new HostRuntimeStub({
        stop: { kind: 'op-rejected', status: 409, detail: 'Host lost track of child processes' },
      })
      const harness = await WtScenarioHarness.open(t.root, {
        name: 'rcv02-u-seed',
        clock: () => clock.now(),
        production: ['host'],
        host: hostStub,
        checkRunLife: 'lost',
      })

      // Variant 1: before commit.
      const wtBefore = await harness.createWorktree('wt-rcv02-before', { live: true })
      harness.actions.checksOf = () => [{ name: 'lint', command: 'node -e "process.exit(0)"' }]
      await harness.actions.flow.start(wtBefore.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      t.check('before-commit seed reached host-unhealthy', harness.lifecycle(wtBefore.sessionId)?.wait?.kind === 'host-unhealthy')
      await harness.records.update(wtBefore.sessionId, (rec) => ({ ...rec, life: 'ended', endedAt: clock.now(), binding: null }))

      // Variant 2: same host-unhealthy wait after the commit.
      const wtAfter = await harness.createWorktree('wt-rcv02-after', { live: false, editA: 'after commit host unhealthy\n' })
      const beforeLifecycle = harness.lifecycle(wtBefore.sessionId)!
      await harness.records.update(wtAfter.sessionId, (rec) => ({
        ...rec,
        worktreeLifecycle: {
          ...beforeLifecycle,
          actionId: beforeLifecycle.actionId ?? 'rcv02-after',
          step: 'verifying',
          publication: {
            revisions: [{ repository: harness.repository.url, revision: 2, label: 'receipt' }],
            verified: [],
            proofs: [],
            savedActions: [],
          },
        },
      }))

      const client = await WtClientHarness.launch({
        root: t.root,
        label: 'rcv02-ui',
        seed: StateSeed.fromHarness(harness),
      })
      try {
        await CardReader.openSession(client.cdp, wtBefore.sessionId)
        const cardBefore = await CardReader.waitForCard(client.cdp, 'host-unhealthy')
        t.log(`Card before commit: ${JSON.stringify(cardBefore)}`)
        t.screenshot(await client.capture('T-WS-RCV-02-U'))

        await CardReader.openSession(client.cdp, wtAfter.sessionId)
        await new Promise((r) => setTimeout(r, 300))
        const cardAfter = await CardReader.waitForCard(client.cdp, 'host-unhealthy')
        t.log(`Card after commit: ${JSON.stringify(cardAfter)}`)
        t.screenshot(await client.capture('T-WS-RCV-02-U', 'after'))

        const afterPresses = [...(cardAfter.primary === null ? [] : [cardAfter.primary]), ...cardAfter.alternatives, ...cardAfter.more]
        t.check('before commit who is YOU', cardBefore.who === 'YOU', cardBefore.who)
        t.check('before commit happened names run and command',
          cardBefore.happened.includes('Jamat lost track of') && /lint/i.test(cardBefore.happened),
          cardBefore.happened)
        t.check('before commit primary is I stopped it, continue (stop refused)',
          cardBefore.primary?.label === 'I stopped it, continue',
          JSON.stringify(cardBefore.primary))
        t.check('before commit alternatives are Retry and Back to work',
          cardBefore.alternatives.some((p) => p.label === 'Retry')
          && cardBefore.alternatives.some((p) => p.label === 'Back to work'),
          JSON.stringify(cardBefore.alternatives))
        t.check('before commit More has Keep worktree and Discard worktree…',
          cardBefore.more.some((p) => p.label === 'Keep worktree')
          && cardBefore.more.some((p) => p.label === 'Discard worktree…'),
          JSON.stringify(cardBefore.more))
        t.check('after commit has no Back to work and no Discard, and offers Remove worktree…',
          !afterPresses.some((p) => p.label === 'Back to work')
          && !afterPresses.some((p) => p.id === 'discard' || /discard/i.test(p.label))
          && cardAfter.more.some((p) => p.label === 'Remove worktree…'),
          JSON.stringify(afterPresses))
      } finally {
        await client.close()
      }
    },
  },
  {
    id: 'T-WS-RCV-04-U',
    level: 'U',
    async run(t) {
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, {
        name: 'rcv04-u-seed',
        clock: () => clock.now(),
        production: ['outside-change'],
      })
      const wt = await harness.createWorktree('wt-rcv04-u', { live: false })
      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()

      // Mutate records.json directly to raise the lifecycle format/step past what this client supports.
      const raw = JSON.parse(await readFile(harness.recordsFile, 'utf8')) as {
        records?: Array<{ sessionId: string; worktreeLifecycle?: Record<string, unknown> }>
      }
      const target = raw.records?.find((s) => s.sessionId === wt.sessionId)
      if (target?.worktreeLifecycle === undefined) throw new Error('Expected worktreeLifecycle in records.json')
      target.worktreeLifecycle.schemaVersion = 999
      target.worktreeLifecycle.phase = 'future-phase-v999'
      await writeFile(harness.recordsFile, JSON.stringify(raw, null, 2), 'utf8')

      const client = await WtClientHarness.launch({
        root: t.root,
        label: 'rcv04-ui',
        seed: StateSeed.fromHarness(harness),
      })
      try {
        await client.cdp.bridge(`window.appClient.control.call('tabs.open', { session: { kind: 'sessionId', sessionId: ${JSON.stringify(wt.sessionId)} } })`)
        let card = null as Awaited<ReturnType<typeof CardReader.read>> | null
        await RemoteUiScenarios.until(async () => {
          await client.cdp.evaluate(`(() => {
            const tab = Array.from(document.querySelectorAll('[role="tab"]')).find((el) => el.getBoundingClientRect().height > 0 && /Session actions/i.test(el.textContent || ''));
            if (tab && tab.getAttribute('aria-selected') !== 'true') { tab.click(); return; }
            const actionsBtn = Array.from(document.querySelectorAll('.jamat-session-toolbar__button')).find((b) =>
              b.getBoundingClientRect().height > 0 && !b.disabled && b.getAttribute('aria-pressed') === 'false' && (b.textContent || '').trim() === 'Actions');
            if (actionsBtn) actionsBtn.click();
          })()`)
          card = await CardReader.read(client.cdp).catch(() => null)
          return card !== null
        }, 'Unreadable state card visible', 12_000).catch(() => undefined)
        const actionsText = await client.cdp.evaluate<string>(`(document.querySelector('.session-actions')?.textContent ?? '').trim()`)
        t.log(`RCV04 card=${JSON.stringify(card)} actionsText=${JSON.stringify(actionsText)}`)
        const shot = await client.capture('T-WS-RCV-04-U')
        t.screenshot(shot)

        t.check('card state is unreadable (never an empty section)', card?.state === 'unreadable', JSON.stringify({ card, actionsText }))
        if (card === null) return
        t.check('who is YOU', card.who === 'YOU', card.who)
        t.check('card says saved state needs a newer Jamat',
          /newer Jamat/i.test(`${card.title} ${card.happened}`),
          JSON.stringify({ title: card.title, happened: card.happened }))
        t.check('primary is Open in VS Code', card.primary?.label === 'Open in VS Code', JSON.stringify(card.primary))
      } finally {
        await client.close()
      }
    },
  },
  {
    id: 'T-WS-RCV-06-U',
    level: 'U',
    async run(t) {
      const gate = await StepHold.create(t.root, 'rcv06-worker')
      const svn = new SvnInvoker()
      const repoDir = join(t.root, 'rcv06-repo')
      const repo = await SvnFixtureRepository.create(repoDir, svn)
      const owner = join(t.root, 'rcv06-owner')
      await repo.run(t.root, ['checkout', repo.url, owner])
      await writeFile(join(owner, 'a.txt'), 'base\n', 'utf8')
      await repo.run(owner, ['add', 'a.txt'])
      await repo.run(owner, ['propset', 'svn:global-ignores', '.worktrees\n.checkpoints', '.'])
      await repo.run(owner, ['commit', '-m', '[Fixture] Seed RCV06'])
      await repo.run(owner, ['update'])
      const agentsDir = await createIdleWorkerDir(t.root, gate.path)

      const client = await WtClientHarness.launch({
        root: t.root,
        label: 'rcv06-ui',
        prependedPath: agentsDir,
      })
      try {
        const created = await client.cli<{ ok: boolean; value: { session: { sessionId: string } } }>([
          'sessions', 'create', '--agent', 'claude', '--mode', 'new',
          '--directory', owner, '--worktree', 'rcv06-u', '--title', 'RCV06 host restart', '--prompt', 'Stay live for host restart',
        ])
        t.check('created live WT session', created.ok)
        const sessionId = created.value.session.sessionId

        await RemoteUiScenarios.until(async () => {
          const list = await client.cdp.bridge<{ ok?: boolean; value?: { sessions?: Array<{ sessionId: string; life: string }> } }>(`window.appClient.control.call('sessions.list', {})`)
          return list.value?.sessions?.find((s) => s.sessionId === sessionId)?.life === 'live'
        }, 'Session live on initial Host', 45_000)

        await client.cdp.bridge(`window.appClient.control.call('tabs.open', { session: { kind: 'sessionId', sessionId: ${JSON.stringify(sessionId)} } })`)
        await RemoteUiScenarios.until(async () => client.cdp.evaluate<boolean>(`document.querySelector('.xterm, .jamat-terminal') !== null`), 'Terminal mounted in tab', 20_000)

        const beforeHost = await client.cdp.bridge<{ ok?: boolean; value?: { descriptor?: { hostInstanceId?: string; pid?: number } } }>(`window.appClient.control.call('host.status', {})`)
        const oldHostId = beforeHost.value?.descriptor?.hostInstanceId
        t.check('initial Host instance id known', typeof oldHostId === 'string')

        // Restart the private Host via host.stop, wait for a new Host instance, then reopen/resume the session tab.
        if (oldHostId !== undefined)
          await client.cdp.bridge(`window.appClient.control.call('host.stop', { expectedHostInstanceId: ${JSON.stringify(oldHostId)} })`)

        let newHostId: string | undefined
        await RemoteUiScenarios.until(async () => {
          const status = await client.cdp.bridge<{ ok?: boolean; value?: { presence?: string; descriptor?: { hostInstanceId?: string; pid?: number } } }>(`window.appClient.control.call('host.status', {})`).catch(() => null)
          if (status?.value?.presence !== 'running') {
            await client.cdp.bridge(`window.appClient.control.call('host.start', {})`).catch(() => undefined)
            return false
          }
          if (status.value.descriptor?.hostInstanceId !== oldHostId) {
            newHostId = status.value.descriptor?.hostInstanceId
            if (typeof status.value.descriptor?.pid === 'number') await client.trackPid(status.value.descriptor.pid)
            return true
          }
          return false
        }, 'New private Host started after restart', 45_000)

        // Resume/reopen the session on the new Host and check that the existing tab re-attaches cleanly.
        await client.cdp.bridge(`window.appClient.control.call('sessions.reopen', { session: { kind: 'sessionId', sessionId: ${JSON.stringify(sessionId)} } })`).catch(() => undefined)
        let reattached = false
        await RemoteUiScenarios.until(async () => {
          const list = await client.cdp.bridge<{ ok?: boolean; value?: { sessions?: Array<{ sessionId: string; life: string }> } }>(`window.appClient.control.call('sessions.list', {})`)
          const row = list.value?.sessions?.find((s) => s.sessionId === sessionId)
          const hasTerminal = await client.cdp.evaluate<boolean>(`(() => {
            const term = document.querySelector('.xterm-screen, .xterm');
            return term !== null && term.getBoundingClientRect().height > 0;
          })()`)
          reattached = row?.life === 'live' && hasTerminal
          return reattached
        }, 'Tab re-attached to new runtime after Host restart', 30_000).catch(() => undefined)

        const shot = await client.capture('T-WS-RCV-06-U')
        t.screenshot(shot)
        t.check('Host restarted with a new instance id', newHostId !== undefined && newHostId !== oldHostId, JSON.stringify({ oldHostId, newHostId }))
        t.check('tab re-attached to new live runtime after Host restart', reattached)
      } finally {
        await gate.release()
        await client.close()
      }
    },
  },
  {
    id: 'T-WS-RCV-07-U',
    level: 'U',
    async run(t) {
      const gate = await StepHold.create(t.root, 'rcv07-held-step')
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, {
        name: 'rcv07-u-seed',
        clock: () => clock.now(),
        production: ['checks'],
      })
      await writeFile(join(harness.owner, '.worktree.json'), JSON.stringify({
        scripts: {
          after: [
            { name: 'slow-check', command: StepHold.waitCommand(gate.path, 0, 'RCV07_HOLDING') },
          ],
        },
      }, null, 2), 'utf8')
      await harness.repository.run(harness.owner, ['add', '.worktree.json'])
      await harness.repository.run(harness.owner, ['commit', '-m', '[Fixture] Seed RCV07 held check'])
      await harness.repository.run(harness.owner, ['update'])
      const declared = await harness.actions.agreement.declared(harness.owner)
      if (declared.kind !== 'read' || declared.value === null) throw new Error('Could not read .worktree.json')
      harness.actions.trust.acknowledge(harness.owner, declared.value.hash)
      const wt = await harness.createWorktree('wt-rcv07-u', { live: false })

      const first = await WtClientHarness.launch({
        root: t.root,
        label: 'rcv07-ui',
        seed: StateSeed.fromHarness(harness),
      })
      const savedSeeded = first.seeded
      let startedBefore: number | null = null
      try {
        await first.cdp.bridge(`window.appClient.control.call('sessions.finishWorktree', { session: { kind: 'sessionId', sessionId: ${JSON.stringify(wt.sessionId)} }, choice: 'commit' })`)
        await CardReader.openSession(first.cdp, wt.sessionId)
        await CardReader.waitForCard(first.cdp, 'checking')

        await RemoteUiScenarios.until(async () => {
          const list = await first.cdp.bridge<{
            ok?: boolean
            value?: {
              sessions?: Array<{
                sessionId: string
                step?: { startedAt?: number | null } | null
                actions?: { sections?: Array<{ startedAt?: number; rounds?: Array<{ steps?: Array<{ state?: string; startedAt?: number | null }> }> }> }
              }>
            }
          }>(`window.appClient.control.call('sessions.list', {})`)
          const row = list.value?.sessions?.find((s) => s.sessionId === wt.sessionId)
          const stepStart = row?.step?.startedAt
            ?? row?.actions?.sections?.flatMap((s) => s.rounds ?? []).flatMap((r) => r.steps ?? []).find((st) => st.state === 'running')?.startedAt
            ?? null
          if (typeof stepStart === 'number') {
            startedBefore = stepStart
            return true
          }
          return false
        }, 'Running check step has startedAt before restart', 20_000)
        // Wait 2.5 s so client restart timestamp clearly differs from original step start time.
        await new Promise((r) => setTimeout(r, 2_500))
      } finally {
        await first.close({ keepHost: true })
      }

      const restartAt = Date.now()
      const second = await WtClientHarness.launch({
        root: t.root,
        label: 'rcv07-ui',
        reuseSeeded: savedSeeded,
      })
      try {
        await CardReader.openSession(second.cdp, wt.sessionId)
        await CardReader.waitForCard(second.cdp, 'checking', 30_000).catch(() => undefined)

        let startedAfter: number | null = null
        let elapsedText = ''
        await RemoteUiScenarios.until(async () => {
          const list = await second.cdp.bridge<{
            ok?: boolean
            value?: {
              sessions?: Array<{
                sessionId: string
                step?: { startedAt?: number | null } | null
                actions?: { sections?: Array<{ startedAt?: number; rounds?: Array<{ steps?: Array<{ state?: string; startedAt?: number | null }> }> }> }
              }>
            }
          }>(`window.appClient.control.call('sessions.list', {})`)
          const row = list.value?.sessions?.find((s) => s.sessionId === wt.sessionId)
          startedAfter = row?.step?.startedAt
            ?? row?.actions?.sections?.flatMap((s) => s.rounds ?? []).flatMap((r) => r.steps ?? []).find((st) => st.state === 'running')?.startedAt
            ?? null
          elapsedText = await second.cdp.evaluate<string>(`(() => {
            const rowEl = document.querySelector('[data-session=${JSON.stringify(wt.sessionId)}]');
            return (rowEl?.parentElement?.querySelector('.jamat-sessions__step')?.textContent ?? '').trim();
          })()`)
          return startedAfter !== null
        }, 'Step start time visible after client restart', 20_000).catch(() => undefined)
        t.log(`RCV07 startedBefore=${startedBefore} restartAt=${restartAt} startedAfter=${startedAfter} elapsedText=${elapsedText}`)
        const shot = await second.capture('T-WS-RCV-07-U')
        t.screenshot(shot)

        t.check('step kept its own original start time across client restart',
          startedBefore !== null
          && startedAfter !== null
          && startedAfter === startedBefore
          && startedAfter < restartAt,
          JSON.stringify({ startedBefore, startedAfter, restartAt, elapsedText }))
      } finally {
        await gate.release()
        await second.close()
      }
    },
  },
]
