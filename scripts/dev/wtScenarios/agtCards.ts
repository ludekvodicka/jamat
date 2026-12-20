import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { FakeClock, WtScenarioHarness } from '../../smoke/svnWorktreeHarness.js'
import type { WtScenarioTest } from '../wtScenarioRegistry.js'
import { CardReader } from './cardReader.js'
import { WtClientHarness } from './clientHarness.js'
import { StateSeed } from './stateSeed.js'
import { StepHold } from './stepHold.js'
import { createSleepingAgyStandIn } from './updCards.js'

export const agtCardTests: readonly WtScenarioTest[] = [
  {
    id: 'T-NF14-U',
    level: 'U',
    async run(t) {
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, {
        name: 'nf14-u-seed',
        clock: () => clock.now(),
        production: ['liveness'],
        resumeWorker: async () => ({ ok: false, code: 'spawn-failed', detail: 'resume refused' }),
      })

      // Variant 1: worker-lost during checking (before commit).
      const wtBefore = await harness.createWorktree('wt-nf14-before', { live: true })
      harness.actions.checksOf = () => [{ name: 'lint', command: 'node -e "process.exit(0)"' }]
      let killed = false
      harness.actions.onCheck = async () => {
        if (killed) return
        killed = true
        await harness.killWorker(wtBefore.sessionId, 'process-exit')
        await harness.actions.workerLiveness!.observe(harness.records.list(), () => {})
      }
      await harness.actions.flow.start(wtBefore.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      t.check('before-commit seed reached worker-lost during checking',
        harness.lifecycle(wtBefore.sessionId)?.wait?.kind === 'worker-lost'
        && harness.lifecycle(wtBefore.sessionId)?.step === 'checking',
        JSON.stringify({ step: harness.lifecycle(wtBefore.sessionId)?.step, wait: harness.lifecycle(wtBefore.sessionId)?.wait }))

      // Variant 2: worker-lost while verifying, after the commit.
      const wtAfter = await harness.createWorktree('wt-nf14-after', { live: false, editA: 'after commit worker lost\n' })
      const beforeLifecycle = harness.lifecycle(wtBefore.sessionId)!
      await harness.records.update(wtAfter.sessionId, (rec) => ({
        ...rec,
        worktreeLifecycle: {
          ...beforeLifecycle,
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
        label: 'nf14-ui',
        seed: StateSeed.fromHarness(harness),
      })
      try {
        await CardReader.openSession(client.cdp, wtBefore.sessionId)
        const cardBefore = await CardReader.waitForCard(client.cdp, 'worker-lost:before')
        t.log(`Card before commit: ${JSON.stringify(cardBefore)}`)
        t.screenshot(await client.capture('T-NF14-U'))

        await CardReader.openSession(client.cdp, wtAfter.sessionId)
        const cardAfter = await CardReader.waitForCard(client.cdp, 'worker-lost:after')
        t.log(`Card after commit: ${JSON.stringify(cardAfter)}`)
        t.screenshot(await client.capture('T-NF14-U', 'after'))

        const afterPresses = [...(cardAfter.primary === null ? [] : [cardAfter.primary]), ...cardAfter.alternatives, ...cardAfter.more]
        t.check('before commit who is YOU', cardBefore.who === 'YOU', cardBefore.who)
        t.check('before commit happened says The worker stopped during checking',
          cardBefore.happened.includes('The worker stopped during checking'),
          cardBefore.happened)
        t.check('before commit primary is Resume worker',
          cardBefore.primary?.label === 'Resume worker',
          JSON.stringify(cardBefore.primary))
        t.check('before commit More has Keep worktree and Discard worktree…',
          cardBefore.more.some((p) => p.label === 'Keep worktree')
          && cardBefore.more.some((p) => p.label === 'Discard worktree…'),
          JSON.stringify(cardBefore.more))
        t.check('after commit More has Remove worktree… and no Discard',
          cardAfter.more.some((p) => p.label === 'Remove worktree…')
          && !afterPresses.some((p) => p.id === 'discard' || /discard/i.test(p.label)),
          JSON.stringify(afterPresses))
      } finally {
        await client.close()
      }
    },
  },
  {
    id: 'T-F24-U',
    level: 'U',
    async run(t) {
      const gate = await StepHold.create(t.root, 'f24-merger-hold')
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'f24-u-seed', clock: () => clock.now() })
      const wt = await harness.createWorktree('wt-f24-u', { live: false, editA: null })
      // Use antigravity so WorktreeAgentTasks runs the real sleeping agy ACP merger.
      await harness.records.update(wt.sessionId, (rec) => ({
        ...rec,
        agent: { agentId: 'antigravity', launchMode: 'new', nativeSessionId: wt.sessionId },
      }))

      // F7: one text conflict on a.txt (goes to merger) + one rule-settled incident file conflict (settled by rules).
      await harness.setupConflict(wt.worktreePath, 'a.txt', {
        incoming: 'line 1\nincoming f24\n',
        worker: 'line 1\nworker f24\n',
      })
      await writeFile(join(harness.other, '.aidocs-note.txt'), 'server note\n', 'utf8')
      await harness.repository.run(harness.other, ['add', '.aidocs-note.txt'])
      await harness.repository.run(harness.other, ['commit', '-m', '[Fixture] Incoming note'])

      const agyDir = await createSleepingAgyStandIn(t.root, gate.path)
      const client = await WtClientHarness.launch({
        root: t.root,
        label: 'f24-ui',
        seed: StateSeed.fromHarness(harness),
        prependedPath: agyDir,
      })
      try {
        await client.cdp.bridge(`window.appClient.control.call('sessions.finishWorktree', { session: { kind: 'sessionId', sessionId: ${JSON.stringify(wt.sessionId)} }, choice: 'commit' })`)
        await CardReader.openSession(client.cdp, wt.sessionId)
        const card = await CardReader.waitForCard(client.cdp, 'merger-resolving', 45_000)
        t.log(`Card: ${JSON.stringify(card)}`)
        const shot = await client.capture('T-F24-U')
        t.screenshot(shot)

        t.check('who is AGENT', card.who === 'AGENT', card.who)
        t.check('happened says Merger resolves N conflicts; rules settled M',
          /Merger resolves \d+ conflicts?; rules settled \d+/i.test(card.happened),
          card.happened)
        t.check('no primary press on AGENT card', card.primary === null, JSON.stringify(card.primary))
        t.check('alternatives has Open merger',
          card.alternatives.some((press) => press.label === 'Open merger'),
          JSON.stringify(card.alternatives))
        t.check('More has Stop merger',
          card.more.some((press) => press.label === 'Stop merger'),
          JSON.stringify(card.more))
      } finally {
        await gate.release()
        await client.close()
      }
    },
  },
]
