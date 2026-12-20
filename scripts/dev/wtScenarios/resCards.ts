import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { RemoteUiScenarios } from '../../smoke/remoteUiScenarios.js'
import { FakeClock, WtScenarioHarness } from '../../smoke/svnWorktreeHarness.js'
import type { WtScenarioTest } from '../wtScenarioRegistry.js'
import { CardReader } from './cardReader.js'
import { WtClientHarness } from './clientHarness.js'
import { WtContinuationHarness } from './continuationHarness.js'
import { StateSeed } from './stateSeed.js'
import { StepHold } from './stepHold.js'

export const resCardTests: readonly WtScenarioTest[] = [
  {
    id: 'T-WS-RES-01-U',
    level: 'U',
    async run(t) {
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'res01-u-seed', clock: () => clock.now() })
      const wt = await harness.createWorktree('wt-res01-u', { live: true, nativeSessionId: 'native-res01-u' })
      const cont = new WtContinuationHarness(harness, {
        now: () => clock.now(),
        move: async () => ({
          kind: 'refused',
          reason: 'Claude conversation file is locked by another process',
          fallback: 'linked-session',
        }),
      })

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      await harness.approveReview(wt.sessionId, { ending: 'continue' })
      await cont.continuation.advance(wt.sessionId)
      // Mark record ended so StateSeed accepts it (worktree already cleared during continuation move).
      await harness.records.update(wt.sessionId, (rec) => ({ ...rec, life: 'ended', endedAt: clock.now(), binding: null }))
      const seedRec = harness.record(wt.sessionId)
      t.check('seed reached continue-failed at moving with linked-session fallback',
        seedRec?.continuation?.failed?.step === 'moving' && seedRec.continuation.failed.fallback === 'linked-session',
        JSON.stringify(seedRec?.continuation))

      const client = await WtClientHarness.launch({
        root: t.root,
        label: 'res01-ui',
        seed: StateSeed.fromHarness(harness),
      })
      try {
        await CardReader.openSession(client.cdp, wt.sessionId)
        const card = await CardReader.waitForCard(client.cdp, 'continue-failed')
        t.log(`Card: ${JSON.stringify(card)}`)
        const shot = await client.capture('T-WS-RES-01-U')
        t.screenshot(shot)

        const linkedNote = await client.cdp.evaluate<string>(`(() => {
          const btn = document.querySelector('[data-wt-press-id="start-linked-session"]');
          return (btn?.getAttribute('title') ?? '') + ' ' + (document.querySelector('[data-wt-card-why]')?.textContent ?? '');
        })()`)
        t.log(`Start linked session note/why: ${linkedNote}`)

        t.check('who is YOU', card.who === 'YOU', card.who)
        t.check('happened says Continue in main copy stopped at moving: <reason>',
          /Continue in main copy stopped at moving:/i.test(card.happened) && card.happened.includes('locked'),
          card.happened)
        t.check('primary is Continue in main copy', card.primary?.label === 'Continue in main copy', JSON.stringify(card.primary))
        t.check('alternatives has Start linked session and it is explained',
          card.alternatives.some((press) => press.label === 'Start linked session') && /linked session/i.test(linkedNote),
          JSON.stringify({ alternatives: card.alternatives, linkedNote }))
      } finally {
        await client.close()
      }
    },
  },
  {
    id: 'T-WS-RES-15-U',
    level: 'U',
    async run(t) {
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'res15-u-seed', clock: () => clock.now() })
      const wt = await harness.createWorktree('wt-res15-u', { live: false, editA: null })
      await harness.setupConflict(wt.worktreePath, 'a.txt', {
        incoming: 'line 1\nincoming a\n',
        worker: 'line 1\nworker a\n',
      })
      await harness.setupConflict(wt.worktreePath, 'delete.txt', {
        incoming: 'delete me\nincoming del\n',
        worker: 'delete me\nworker del\n',
      })
      // Leave both conflicts open, then press Keep worktree before publication.
      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      await harness.actions.flow.start(wt.sessionId, { choice: 'keep', requestedBy: 'window' })
      await harness.actions.settled()

      const seedState = harness.lifecycle(wt.sessionId)
      t.log(`RES15 seed lifecycle: ${JSON.stringify({ phase: seedState?.phase, conflicts: seedState?.syncConflictSet?.entries.length })}`)
      t.check('seed is kept before publication with open conflicts',
        seedState?.phase === 'kept' && (seedState.syncConflictSet?.entries.filter((e) => e.state !== 'settled').length ?? 0) >= 1,
        JSON.stringify({ phase: seedState?.phase, entries: seedState?.syncConflictSet?.entries }))

      const client = await WtClientHarness.launch({
        root: t.root,
        label: 'res15-ui',
        seed: StateSeed.fromHarness(harness),
      })
      try {
        await CardReader.openSession(client.cdp, wt.sessionId)
        const card = await CardReader.waitForCard(client.cdp, 'kept')
        t.log(`Card: ${JSON.stringify(card)}`)
        const shot = await client.capture('T-WS-RES-15-U')
        t.screenshot(shot)

        t.check('who is YOU', card.who === 'YOU', card.who)
        t.check('happened says Worktree kept with N conflicts',
          /Worktree kept with \d+ conflicts?/i.test(card.happened),
          card.happened)
        t.check('primary is Finish', card.primary?.label === 'Finish', JSON.stringify(card.primary))
        t.check('More offers Discard worktree…',
          card.more.some((press) => press.label === 'Discard worktree…'),
          JSON.stringify(card.more))
      } finally {
        await client.close()
      }
    },
  },
  {
    id: 'T-WS-RES-06-U',
    level: 'U',
    async run(t) {
      const initialTime = Date.UTC(2026, 11, 16, 10, 0, 0)
      const retryTime = Date.UTC(2026, 11, 16, 14, 30, 0)
      const clock = new FakeClock(initialTime)
      const harness = await WtScenarioHarness.open(t.root, { name: 'res06-u-seed', clock: () => clock.now() })
      const wt = await harness.createWorktree('wt-res06-u', { live: false })

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      await harness.approveReview(wt.sessionId, { message: '[repo] RES06 committed r2' })

      // Simulate L7 UPDATE wait created at initialTime and retried at retryTime (4.5 hours later).
      await harness.repository.run(harness.owner, ['update', '-r', '1'])
      clock.advance(retryTime - initialTime)
      const existingAction = harness.record(wt.sessionId)?.svnAction
      await harness.records.update(wt.sessionId, (rec) => ({
        ...rec,
        createdAt: initialTime,
        svnAction: {
          actionId: existingAction?.actionId ?? 'upd-res06',
          kind: 'update-main',
          stage: 'updating',
          root: harness.owner,
          checks: [],
          checkCursor: 0,
          rootCursor: 0,
          evidence: [],
          rounds: { incoming: 0, outOfDate: 0, lock: 0 },
          requestedBy: 'window',
          startedAt: initialTime,
          stageAt: retryTime,
          needs: {
            kind: 'svn-failed',
            reason: 'svn: E155004: Working copy locked during retry',
            at: retryTime,
          },
        },
      }))

      const client = await WtClientHarness.launch({
        root: t.root,
        label: 'res06-ui',
        seed: StateSeed.fromHarness(harness),
      })
      try {
        await CardReader.openSession(client.cdp, wt.sessionId)
        const card = await CardReader.waitForCard(client.cdp)
        t.log(`Card: ${JSON.stringify(card)}`)

        const headerInfo = await client.cdp.evaluate<{ sections: Array<{ heading: string; dateTime: string; emptyCard: boolean }> }>(`(() => {
          const sections = Array.from(document.querySelectorAll('.session-actions__section')).map((sec) => {
            const heading = (sec.querySelector('.session-actions__heading')?.textContent ?? '').trim();
            const timeEl = sec.querySelector('.session-actions__time');
            const dateTime = timeEl?.getAttribute('datetime') ?? timeEl?.getAttribute('dateTime') ?? '';
            const cardEl = sec.querySelector('[data-wt-card]');
            const emptyCard = cardEl !== null && (cardEl.textContent ?? '').trim() === '';
            return { heading, dateTime, emptyCard };
          });
          return { sections };
        })()`)
        t.log(`Section headers: ${JSON.stringify(headerInfo)}`)
        const shot = await client.capture('T-WS-RES-06-U')
        t.screenshot(shot)

        const updateSection = [...headerInfo.sections].reverse().find((s) => /update/i.test(s.heading)) ?? headerInfo.sections[0]
        const shownMs = updateSection?.dateTime ? Date.parse(updateSection.dateTime) : NaN
        t.check('card header time shows the retry time rather than creation time',
          Number.isFinite(shownMs) && Math.abs(shownMs - retryTime) < 60_000,
          JSON.stringify({ expectedRetryIso: new Date(retryTime).toISOString(), actualDateTime: updateSection?.dateTime, sections: headerInfo.sections }))
        t.check('header or card names the action and revision (r2)',
          /r2\b/i.test(`${updateSection?.heading ?? ''} ${card.title} ${card.happened}`),
          JSON.stringify({ heading: updateSection?.heading, title: card.title, happened: card.happened }))
        t.check('no empty UPDATE card drawn', headerInfo.sections.every((s) => !s.emptyCard), JSON.stringify(headerInfo.sections))
      } finally {
        await client.close()
      }
    },
  },
  {
    id: 'T-WS-RES-07-U',
    level: 'U',
    async run(t) {
      const gate = await StepHold.create(t.root, 'res07-badge-hold')
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, {
        name: 'res07-u-seed',
        clock: () => clock.now(),
        production: ['checks'],
      })
      await writeFile(join(harness.owner, '.worktree.json'), JSON.stringify({
        scripts: {
          after: [
            { name: 'held-check', command: StepHold.waitCommand(gate.path, 0, 'holding badge check') },
          ],
        },
      }, null, 2), 'utf8')
      await harness.repository.run(harness.owner, ['add', '.worktree.json'])
      await harness.repository.run(harness.owner, ['commit', '-m', '[Fixture] Seed RES07 held check'])
      await harness.repository.run(harness.owner, ['update'])
      const declared = await harness.actions.agreement.declared(harness.owner)
      if (declared.kind !== 'read' || declared.value === null) throw new Error('Could not read .worktree.json')
      harness.actions.trust.acknowledge(harness.owner, declared.value.hash)
      const wt = await harness.createWorktree('wt-res07-u', { live: false })

      const client = await WtClientHarness.launch({
        root: t.root,
        label: 'res07-ui',
        seed: StateSeed.fromHarness(harness),
      })
      try {
        await client.cdp.bridge(`window.appClient.control.call('sessions.finishWorktree', { session: { kind: 'sessionId', sessionId: ${JSON.stringify(wt.sessionId)} }, choice: 'commit' })`)
        await CardReader.openSession(client.cdp, wt.sessionId)
        await CardReader.waitForCard(client.cdp, 'checking')
        const shot = await client.capture('T-WS-RES-07-U')
        t.screenshot(shot)

        // Sample the section badge and tree chip 20 times over 5 seconds (every 250 ms).
        const samples: Array<{ badge: string; chip: string }> = []
        for (let i = 0; i < 20; i += 1) {
          const sample = await client.cdp.evaluate<{ badge: string; chip: string }>(`(() => {
            const badge = (document.querySelector('.session-actions__state')?.textContent ?? '').trim();
            const row = document.querySelector('[data-session=${JSON.stringify(wt.sessionId)}]');
            const chip = (row?.querySelector('.jamat-sessions__actions-chip, .jamat-sessions__finish')?.textContent ?? '').trim();
            return { badge, chip };
          })()`)
          samples.push(sample)
          await new Promise((r) => setTimeout(r, 250))
        }
        t.log(`20 badge samples: ${JSON.stringify(samples)}`)

        let flicker = false
        const sawSucceededOrSkipped = samples.some((s) => /\b(succeeded|skipped)\b/i.test(`${s.badge} ${s.chip}`))
        for (let i = 1; i < samples.length; i += 1) {
          const prev = `${samples[i - 1].badge}|${samples[i - 1].chip}`.toLowerCase()
          const cur = `${samples[i].badge}|${samples[i].chip}`.toLowerCase()
          if ((prev.includes('succeeded') && cur.includes('skipped')) || (prev.includes('skipped') && cur.includes('succeeded')))
            flicker = true
        }
        t.check('20 samples taken over 5 s with no succeeded/skipped flicker',
          samples.length === 20 && !flicker && !sawSucceededOrSkipped,
          JSON.stringify({ flicker, sawSucceededOrSkipped, unique: [...new Set(samples.map((s) => `${s.badge}|${s.chip}`))] }))
      } finally {
        await gate.release()
        await client.close()
      }
    },
  },
  {
    id: 'T-WS-RES-08-U',
    level: 'U',
    async run(t) {
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'res08-u-seed', clock: () => clock.now() })
      const finishedIds: string[] = []
      const wtPaths: string[] = []
      for (let i = 1; i <= 14; i += 1) {
        const wt = await harness.createWorktree(`wt-res08-${String(i).padStart(2, '0')}`, { live: false, editA: `commit ${i}\n` })
        const res = await harness.actions.finish(wt.sessionId, { message: `[repo] Finished commit #${i}` })
        if (res.outcome?.result !== 'committed') throw new Error(`Seed finish #${i} did not commit: ${JSON.stringify(res.outcome)}`)
        finishedIds.push(wt.sessionId)
        wtPaths.push(wt.worktreePath)
      }
      t.check('seeded 14 finished NF01 runs', finishedIds.length === 14)

      // Launch client #1, open the first session tab so Dockview persists a valid layout, inject 14 finished Commit SVN split items, save layout, and close.
      const first = await WtClientHarness.launch({
        root: t.root,
        label: 'res08-ui',
        seed: StateSeed.fromHarness(harness),
      })
      const savedSeeded = first.seeded
      let injectedPanels = 0
      try {
        await first.cdp.bridge(`window.appClient.control.call('tabs.open', { session: { kind: 'sessionId', sessionId: ${JSON.stringify(finishedIds[0])} } })`)
        await RemoteUiScenarios.until(async () => first.cdp.evaluate<boolean>(`document.querySelectorAll('.jamat-tab').length > 0`), 'Initial session tab mounted', 20_000)

        const loaded = await first.cdp.evaluate<{ ok: boolean; value?: { layout: string | null } }>(`window.appClient.state.loadLayout()`)
        let rawLayout = loaded.value?.layout ?? null
        if (rawLayout === null) {
          await new Promise((r) => setTimeout(r, 800))
          const retryLoad = await first.cdp.evaluate<{ ok: boolean; value?: { layout: string | null } }>(`window.appClient.state.loadLayout()`)
          rawLayout = retryLoad.value?.layout ?? null
        }
        t.check('captured valid baseline layout from first client', rawLayout !== null)
        if (rawLayout !== null) {
          const parsed = JSON.parse(rawLayout) as { panels?: Record<string, { params?: Record<string, unknown> }> }
          const firstPanel = Object.values(parsed.panels ?? {})[0]
          if (firstPanel !== undefined) {
            const commitItems = wtPaths.map((scopeRoot, idx) => ({
              kind: 'commit',
              key: `svn:${scopeRoot}`,
              reviewId: `finished-draft-${idx + 1}`,
              openId: `finished-open-${idx + 1}`,
              title: 'Commit SVN',
              vcs: 'svn',
              scopeRoot,
            }))
            firstPanel.params = {
              ...(firstPanel.params ?? {}),
              split: {
                items: commitItems,
                active: commitItems[0].key,
                history: commitItems.map((item) => item.key),
              },
            }
            injectedPanels = commitItems.length
            const saved = await first.cdp.evaluate<{ ok: boolean }>(`window.appClient.state.saveLayout(${JSON.stringify(JSON.stringify(parsed))})`)
            t.check('saved layout with 14 finished Commit SVN panels', saved.ok === true)
          }
        }
      } finally {
        await first.close()
      }

      // Restart client #2 over the exact same stateRoot/configDir and verify finished Commit SVN panels are pruned on restore.
      const second = await WtClientHarness.launch({
        root: t.root,
        label: 'res08-ui',
        reuseSeeded: savedSeeded,
      })
      try {
        await RemoteUiScenarios.until(async () => second.cdp.evaluate<boolean>(`document.querySelectorAll('.jamat-tab').length > 0`), 'Restored layout mounted', 20_000)
        await new Promise((r) => setTimeout(r, 1_000))
        const remaining = await second.cdp.evaluate<{ commitTabs: string[]; allTabs: string[] }>(`(() => {
          const tabs = Array.from(document.querySelectorAll('[role="tab"], .dv-default-tab-content')).map((el) => (el.textContent ?? '').trim()).filter(Boolean);
          return {
            commitTabs: tabs.filter((text) => /Commit SVN/i.test(text)),
            allTabs: tabs,
          };
        })()`)
        t.log(`After restart (injected ${injectedPanels}): ${JSON.stringify(remaining)}`)
        const shot = await second.capture('T-WS-RES-08-U')
        t.screenshot(shot)

        t.check('all 14 finished Commit SVN panels are pruned on layout restore',
          injectedPanels === 14 && remaining.commitTabs.length === 0,
          JSON.stringify(remaining))
      } finally {
        await second.close()
      }
    },
  },
]
