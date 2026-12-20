import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

import { SvnInvoker } from '../../../lib-orchestrator/svn/svnInvoker.js'
import { RemoteUiScenarios } from '../../smoke/remoteUiScenarios.js'
import { FakeClock, SvnFixtureRepository, WtScenarioHarness } from '../../smoke/svnWorktreeHarness.js'
import type { WtScenarioTest } from '../wtScenarioRegistry.js'
import { CardReader } from './cardReader.js'
import { WtClientHarness } from './clientHarness.js'
import { AgentModes } from './agentModes.js'
import { StateSeed } from './stateSeed.js'
import { StepHold } from './stepHold.js'

const twelveNames = Array.from({ length: 12 }, (_, index) => `c${String(index + 1).padStart(2, '0')}.txt`)

export const cnfCardTests: readonly WtScenarioTest[] = [
  {
    id: 'T-F10-U',
    level: 'U',
    async run(t) {
      const gate = await StepHold.create(t.root, 'f10-worker-resolving')
      const repoRoot = resolve(import.meta.dirname, '..', '..', '..')
      const idleFixture = JSON.parse(
        await readFile(join(repoRoot, 'lib-orchestrator', 'sessionManager', 'workState', 'fixtures', 'claude-idle-prompt.json'), 'utf8'),
      ) as { frame: { screenTail: string } }
      const svn = new SvnInvoker()
      const repoDir = join(t.root, 'f10-repo')
      const repo = await SvnFixtureRepository.create(repoDir, svn)
      const owner = join(t.root, 'f10-owner')
      const other = join(t.root, 'f10-other')
      await repo.run(t.root, ['checkout', repo.url, owner])
      for (const name of twelveNames)
        await writeFile(join(owner, name), `line 1\nbase ${name}\n`, 'utf8')
      await repo.run(owner, ['add', ...twelveNames])
      await repo.run(owner, ['propset', 'svn:global-ignores', '.worktrees\n.checkpoints', '.'])
      await repo.run(owner, ['commit', '-m', '[Fixture] Seed 12 files for F10'])
      await repo.run(owner, ['update'])
      await repo.run(t.root, ['checkout', repo.url, other])

      const workerEditedFlag = join(t.root, 'f10-worker-edited')
      const agentsDir = join(t.root, 'agents')
      await mkdir(agentsDir, { recursive: true })
      const workerScript = join(agentsDir, 'f10-claude.cjs')
      const idleFrame = `\x1b[2J\x1b[H${idleFixture.frame.screenTail}\n`
      await writeFile(workerScript, [
        "const fs = require('node:fs');",
        `for (const name of ${JSON.stringify(twelveNames)}) fs.writeFileSync(name, 'line 1\\nworker change ' + name + '\\n');`,
        `fs.writeFileSync(${JSON.stringify(workerEditedFlag)}, 'done');`,
        `const frame = ${JSON.stringify(idleFrame)};`,
        'process.stdout.write(frame);',
        `const gate = ${JSON.stringify(gate.path)};`,
        'const tick = () => {',
        '  if (!fs.existsSync(gate)) process.exit(0);',
        '  process.stdout.write(frame);',
        '  setTimeout(tick, 500);',
        '};',
        'setTimeout(tick, 500);',
      ].join('\n'), 'utf8')
      await writeFile(join(agentsDir, 'claude.cmd'), `@"${process.execPath}" "%~dp0f10-claude.cjs" %*\r\n`, 'utf8')

      const client = await WtClientHarness.launch({
        root: t.root,
        label: 'f10-ui',
        prependedPath: agentsDir,
      })
      try {
        const created = await client.cli<{ ok: boolean; value: { session: { sessionId: string } } }>([
          'sessions', 'create', '--agent', 'claude', '--mode', 'new',
          '--directory', owner, '--worktree', 'f10-u', '--title', 'F10 worker resolving', '--prompt', 'Hold conflicts for card check',
        ])
        t.check('created worktree session for F10', created.ok)
        const sessionId = created.value.session.sessionId

        await RemoteUiScenarios.until(async () => {
          const edited = await readFile(workerEditedFlag, 'utf8').then(() => true, () => false)
          if (!edited) return false
          const list = await client.cdp.bridge<{ ok?: boolean; value?: { sessions?: Array<{ sessionId: string; life: string; activity?: string }> } }>(`window.appClient.control.call('sessions.list', {})`)
          const row = list.value?.sessions?.find((s) => s.sessionId === sessionId)
          return row?.life === 'live' && row.activity === 'idle'
        }, 'F10 worker live, edited 12 files, and idle', 45_000)

        for (const name of twelveNames)
          await writeFile(join(other, name), `line 1\nincoming change ${name}\n`, 'utf8')
        await repo.run(other, ['commit', '-m', '[Fixture] Conflicting 12 files'])

        await client.cdp.bridge(`window.appClient.control.call('sessions.finishWorktree', { session: { kind: 'sessionId', sessionId: ${JSON.stringify(sessionId)} }, choice: 'commit', confirmWorking: true })`)
        await CardReader.openSession(client.cdp, sessionId)
        const card = await CardReader.waitForCard(client.cdp, 'worker-resolving', 45_000)
        t.log(`Card: ${JSON.stringify(card)}`)
        const shot = await client.capture('T-F10-U')
        t.screenshot(shot)

        t.check('who is AGENT', card.who === 'AGENT', card.who)
        t.check('happened names 12 conflicts', /12 conflicts/i.test(card.happened), card.happened)
        t.check('why is non-empty', card.why.length > 0, card.why)
        t.check('no primary press', card.primary === null, JSON.stringify(card.primary))
        t.check('alternatives has Open worker',
          card.alternatives.length >= 1 && card.alternatives.length <= 2
          && card.alternatives.some((press) => press.label === 'Open worker'),
          JSON.stringify(card.alternatives))
        t.check('More offers Back to work', card.more.some((press) => press.label === 'Back to work'), JSON.stringify(card.more))
      } finally {
        await gate.release()
        await client.close()
      }
    },
  },
  {
    id: 'T-WS-CNF-01-U',
    level: 'U',
    async run(t) {
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'cnf01-seed', clock: () => clock.now() })
      const wt = await harness.createWorktree('wt-cnf01-u', { live: false, editA: null })

      // Person-only tree conflict on dir/x.txt (WT moves away while server edits dir/x.txt).
      await harness.incomingCommit('dir/x.txt', 'x edited on server\n', '[Fixture] Edit dir/x.txt on server')
      await harness.repository.run(wt.worktreePath, ['move', 'dir/x.txt', 'dir/x-moved.txt'])

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      t.check('seed reached conflict-person with 1 open path',
        harness.lifecycle(wt.sessionId)?.wait?.kind === 'conflict-person',
        JSON.stringify(harness.lifecycle(wt.sessionId)?.wait))

      const client = await WtClientHarness.launch({
        root: t.root,
        label: 'cnf01-ui',
        seed: StateSeed.fromHarness(harness),
      })
      try {
        await CardReader.openSession(client.cdp, wt.sessionId)
        const card = await CardReader.waitForCard(client.cdp, 'conflict-person')
        t.log(`Card: ${JSON.stringify(card)}`)
        const shot = await client.capture('T-WS-CNF-01-U')
        t.screenshot(shot)

        t.check('who is YOU', card.who === 'YOU', card.who)
        t.check('happened names dir/x.txt and 1 conflict',
          card.happened.includes('dir/x.txt') && card.happened.includes('1 conflict'),
          card.happened)
        t.check('why is non-empty', card.why.length > 0, card.why)
        t.check('primary is Open in VS Code', card.primary?.label === 'Open in VS Code', card.primary?.label)
        t.check('alternatives are Check conflicts, Fix with helper',
          card.alternatives.length === 2
          && card.alternatives[0]?.label === 'Check conflicts'
          && card.alternatives[1]?.label === 'Fix with helper',
          JSON.stringify(card.alternatives))
        t.check('More has Back to work, Keep worktree, Discard worktree…',
          card.more.some((p) => p.label === 'Back to work')
          && card.more.some((p) => p.label === 'Keep worktree')
          && card.more.some((p) => p.label === 'Discard worktree…'),
          JSON.stringify(card.more))

        const openPathOutside = await client.cdp.evaluate<{ visible: boolean; inFolded: boolean; text: string }>(`(() => {
          const conflictsBox = document.querySelector('.session-actions__conflicts');
          if (!conflictsBox) return { visible: false, inFolded: false, text: '' };
          const rect = conflictsBox.getBoundingClientRect();
          const inFolded = conflictsBox.closest('.session-actions__folded-steps') !== null;
          const text = (conflictsBox.textContent ?? '').trim();
          return { visible: rect.height > 0 && text.includes('dir/x.txt'), inFolded, text };
        })()`)
        t.log(`Open conflict DOM: ${JSON.stringify(openPathOutside)}`)
        t.check('open conflict path renders visibly outside folded steps / scroll box',
          openPathOutside.visible && !openPathOutside.inFolded,
          JSON.stringify(openPathOutside))
      } finally {
        await client.close()
      }
    },
  },
  {
    id: 'T-RG03-U',
    level: 'U',
    async run(t) {
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'rg03-seed', clock: () => clock.now() })
      const wt = await harness.createWorktree('wt-rg03-u', { live: false, editA: 'mine after incoming\n' })
      await harness.incomingCommit('a.txt', 'new incoming\n', '[Fixture] Incoming for RG03')
      await harness.repository.run(wt.worktreePath, ['update', '--accept', 'postpone'])
      await harness.repository.run(wt.worktreePath, ['resolve', '--accept', 'working', 'a.txt'])
      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      const seedState = harness.lifecycle(wt.sessionId)
      t.log(`RG03 seed lifecycle: ${JSON.stringify({ step: seedState?.step, wait: seedState?.wait })}`)
      t.check('seed reached preparation refusal on conflict markers',
        seedState?.wait?.reason.includes('Refused:') === true && seedState.wait.reason.includes('conflict markers'))

      const client = await WtClientHarness.launch({
        root: t.root,
        label: 'rg03-ui',
        seed: StateSeed.fromHarness(harness),
      })
      try {
        await CardReader.openSession(client.cdp, wt.sessionId)
        const card = await CardReader.waitForCard(client.cdp, 'preparation-refused')
        t.log(`Card: ${JSON.stringify(card)}`)

        t.check('who is YOU', card.who === 'YOU', card.who)
        t.check('title or happened says Preparation refused and names conflict markers / file',
          card.title.includes('Preparation refused') && card.happened.length > 0,
          JSON.stringify({ title: card.title, happened: card.happened }))
        t.check('why is non-empty', card.why.length > 0, card.why)
        t.check('details toggle exposes the refusal reason', card.detailsLabel !== null, JSON.stringify(card.detailsLabel))
        t.check('primary is Recheck files', card.primary?.label === 'Recheck files', card.primary?.label)
        t.check('alternatives has Back to work',
          card.alternatives.length === 1 && card.alternatives[0]?.label === 'Back to work',
          JSON.stringify(card.alternatives))
        t.check('More has Update and check again, Open in VS Code, Keep worktree, Discard worktree…',
          card.more.some((p) => p.label === 'Update and check again')
          && card.more.some((p) => p.label === 'Open in VS Code')
          && card.more.some((p) => p.label === 'Keep worktree')
          && card.more.some((p) => p.label === 'Discard worktree…'),
          JSON.stringify(card.more))

        const shot = await client.capture('T-RG03-U')
        t.screenshot(shot)
      } finally {
        await client.close()
      }
    },
  },
  {
    id: 'T-WS-CNF-02-U',
    level: 'U',
    async run(t) {
      AgentModes.record(t, 'take-incoming')
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'cnf02-u-seed', clock: () => clock.now() })
      const wt = await harness.createWorktree('wt-cnf02-u', { live: false, editA: null })
      await harness.setupConflict(wt.worktreePath, 'a.txt', {
        incoming: 'line 1\nincoming only\n',
        worker: 'line 1\nworker precious change\n',
      })
      harness.actions.onTask = AgentModes.taskHandler('take-incoming', { actions: harness.actions, records: harness.records })

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      const seedState = harness.lifecycle(wt.sessionId)
      t.check('seed stopped at review with dropped merger decision',
        seedState?.step === 'reviewing' && (seedState.review?.droppedDecisions?.length ?? 0) === 1,
        JSON.stringify({ step: seedState?.step, dropped: seedState?.review?.droppedDecisions }))

      const client = await WtClientHarness.launch({
        root: t.root,
        label: 'cnf02-ui',
        seed: StateSeed.fromHarness(harness),
      })
      try {
        await CardReader.openSession(client.cdp, wt.sessionId)
        const card = await CardReader.waitForCard(client.cdp, 'review:empty')
        t.log(`Card: ${JSON.stringify(card)}`)
        const shot = await client.capture('T-WS-CNF-02-U')
        t.screenshot(shot)

        t.check('who is YOU', card.who === 'YOU', card.who)
        t.check('happened names took the incoming side and a.txt',
          /took the incoming side/i.test(card.happened) && card.happened.includes('a.txt'),
          card.happened)
        t.check('why or details shows saved copy',
          card.why.includes('Saved:') && card.detailsLabel !== null,
          JSON.stringify({ why: card.why, detailsLabel: card.detailsLabel }))
        t.check('primary is Review the decision', card.primary?.label === 'Review the decision', card.primary?.label)
        t.check('More offers Discard worktree…',
          card.more.some((p) => p.label === 'Discard worktree…'),
          JSON.stringify(card.more))
      } finally {
        await client.close()
      }
    },
  },
]
