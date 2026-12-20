import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { FakeClock, WtScenarioHarness } from '../../smoke/svnWorktreeHarness.js'
import type { WtScenarioTest } from '../wtScenarioRegistry.js'
import { CardReader } from './cardReader.js'
import { WtClientHarness } from './clientHarness.js'
import { StateSeed } from './stateSeed.js'

async function seedBlockedLeftover(root: string, name: string): Promise<{ harness: WtScenarioHarness; sessionId: string }> {
  const clock = new FakeClock(Date.UTC(2026, 11, 16))
  const harness = await WtScenarioHarness.open(root, {
    name,
    backupExcludes: ['**/.aidocs/temp'],
    clock: () => clock.now(),
  })

  await mkdir(join(harness.owner, 'X'), { recursive: true })
  await writeFile(join(harness.owner, 'X', 'tracked.txt'), 'tracked\n', 'utf8')
  await harness.repository.run(harness.owner, ['add', 'X'])
  await harness.repository.run(harness.owner, ['commit', '-m', `[Fixture] Add X (${name})`])
  await harness.repository.run(harness.owner, ['update'])
  await harness.repository.run(harness.other, ['update'])

  const wt = await harness.createWorktree(`wt-${name}`, { live: false, editA: null })
  await harness.repository.run(wt.worktreePath, ['delete', 'X'])
  await writeFile(join(harness.owner, 'X', 'notes.txt'), 'unexcluded note\n', 'utf8')

  await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
  await harness.actions.settled()
  await harness.approveReview(wt.sessionId, { message: `[Fixture] Delete X (${name})` })
  return { harness, sessionId: wt.sessionId }
}

export const lndCardTests: readonly WtScenarioTest[] = [
  {
    id: 'T-WS-LND-02-U',
    level: 'U',
    async run(t) {
      const { harness, sessionId } = await seedBlockedLeftover(t.root, 'lnd02-u')
      const client = await WtClientHarness.launch({
        root: t.root,
        label: 'lnd02-ui',
        seed: StateSeed.fromHarness(harness),
      })
      try {
        await CardReader.openSession(client.cdp, sessionId)
        const card = await CardReader.waitForCard(client.cdp, 'landing-blocked')
        t.log(`Card: ${JSON.stringify(card)}`)
        const shot = await client.capture('T-WS-LND-02-U')
        t.screenshot(shot)

        t.check('who is YOU', card.who === 'YOU', card.who)
        t.check('happened says rN deleted X; it is still there (X/notes.txt)',
          /r\d+ deleted X; it is still there \(X\/notes\.txt\)/i.test(card.happened),
          card.happened)
        t.check('primary is Open folder', card.primary?.label === 'Open folder', JSON.stringify(card.primary))
        t.check('alternatives include Accept as landed',
          card.alternatives.some((press) => press.id === 'accept-landed' && press.label === 'Accept as landed'),
          JSON.stringify(card.alternatives))
        const allPresses = [...(card.primary === null ? [] : [card.primary]), ...card.alternatives, ...card.more]
        t.check('no delete press is offered for non-excluded leftover',
          allPresses.every((press) => !/delete/i.test(press.label) && press.id !== 'delete-leftover'),
          JSON.stringify(allPresses))
      } finally {
        await client.close()
      }
    },
  },
  {
    id: 'T-WS-LND-12-U',
    level: 'U',
    async run(t) {
      const { harness, sessionId } = await seedBlockedLeftover(t.root, 'lnd12-u')
      const client = await WtClientHarness.launch({
        root: t.root,
        label: 'lnd12-ui',
        seed: StateSeed.fromHarness(harness),
      })
      try {
        await CardReader.openSession(client.cdp, sessionId)
        const card = await CardReader.waitForCard(client.cdp, 'landing-blocked')
        t.log(`Card: ${JSON.stringify(card)}`)

        const allPresses = [...(card.primary === null ? [] : [card.primary]), ...card.alternatives, ...card.more]
        const cardText = `${card.happened} ${card.why}`
        t.check('card text names Accept as landed and never mentions Remove this row',
          cardText.includes('Accept as landed') && !cardText.includes('Remove this row'),
          cardText)
        t.check('Accept as landed press exists on the card',
          allPresses.some((press) => press.id === 'accept-landed' && press.label === 'Accept as landed'),
          JSON.stringify(allPresses))

        // Click Accept as landed to show the confirm prompt and read its text.
        await client.cdp.evaluate(`(() => {
          const btn = document.querySelector('[data-wt-press="alternative"][data-wt-press-id="accept-landed"]');
          if (btn) btn.click();
        })()`)
        await new Promise((resolve) => setTimeout(resolve, 250))
        const confirmText = await client.cdp.evaluate<string>(`(() => {
          const el = document.querySelector('.session-actions__confirm');
          return (el?.textContent ?? '').trim();
        })()`)
        t.log(`Confirm text: ${confirmText}`)
        const shot = await client.capture('T-WS-LND-12-U')
        t.screenshot(shot)

        t.check('confirm box renders and names published, not proven in the main copy',
          confirmText.includes('published, not proven in the main copy') && confirmText.includes('Confirm Accept as landed'),
          confirmText)
      } finally {
        await client.close()
      }
    },
  },
  {
    id: 'T-WS-LND-14-U',
    level: 'U',
    async run(t) {
      // Seed a landed run where a landed path is locally svn-added in the main copy -> text names an existing press.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'lnd14-u', clock: () => clock.now() })
      const wt = await harness.createWorktree('wt-lnd14-u', { live: false, editA: null })
      await writeFile(join(wt.worktreePath, 'added.txt'), 'worktree added file\n', 'utf8')
      await harness.repository.run(wt.worktreePath, ['add', 'added.txt'])

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      await harness.approveReview(wt.sessionId, { message: '[Fixture] Add added.txt (LND-14-U)' })

      // Roll main copy back to r1 and locally svn-add added.txt so landing proof hits item='added'.
      await harness.repository.run(harness.owner, ['update', '-r', '1'])
      await writeFile(join(harness.owner, 'added.txt'), 'main copy locally added file\n', 'utf8')
      await harness.repository.run(harness.owner, ['add', 'added.txt'])

      const client = await WtClientHarness.launch({
        root: t.root,
        label: 'lnd14-ui',
        seed: StateSeed.fromHarness(harness),
      })
      try {
        await CardReader.openSession(client.cdp, wt.sessionId)
        const card = await CardReader.waitForCard(client.cdp, 'landing-blocked')
        t.log(`Card: ${JSON.stringify(card)}`)
        const shot = await client.capture('T-WS-LND-14-U')
        t.screenshot(shot)

        const allPresses = [...(card.primary === null ? [] : [card.primary]), ...card.alternatives, ...card.more]
        const cardText = `${card.happened} ${card.why}`
        t.check('who is YOU and card explains added.txt is locally added',
          card.who === 'YOU' && cardText.includes('added.txt is locally added'),
          JSON.stringify({ who: card.who, cardText }))
        t.check('card text names Accept as landed (not Remove this row) and that press exists on the card',
          cardText.includes('Accept as landed')
          && !cardText.includes('Remove this row')
          && allPresses.some((press) => press.id === 'accept-landed' && press.label === 'Accept as landed'),
          JSON.stringify({ cardText, allPresses }))
        t.check('primary is Open in VS Code and no delete press is offered',
          card.primary?.label === 'Open in VS Code'
          && allPresses.every((press) => !/delete/i.test(press.label)),
          JSON.stringify(allPresses))
      } finally {
        await client.close()
      }
    },
  },
  {
    id: 'T-L1-U',
    level: 'U',
    async run(t) {
      // FU; seed F1 landed & updated in main copy -> proven row stays with Published rN, in the main copy since <time> · Close and More Open review (read only).
      const clock = new FakeClock(Date.UTC(2026, 11, 16, 9, 45))
      const harness = await WtScenarioHarness.open(t.root, { name: 'l1-u', clock: () => clock.now() })
      const wt = await harness.createWorktree('wt-l1-u', { live: false })

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      await harness.approveReview(wt.sessionId, { message: '[Fixture] L1 proven row' })

      const client = await WtClientHarness.launch({
        root: t.root,
        label: 'l1-ui',
        seed: StateSeed.fromHarness(harness),
      })
      try {
        await CardReader.openSession(client.cdp, wt.sessionId)
        const card = await CardReader.waitForCard(client.cdp, 'landed-proven')
        t.log(`Card: ${JSON.stringify(card)}`)
        const shot = await client.capture('T-L1-U')
        t.screenshot(shot)

        t.check('who is empty (no actor pill)', card.who === '', card.who)
        t.check('happened says Published rN, in the main copy since <time>',
          /^Published r\d+, in the main copy since \d{2}:\d{2}\.$/.test(card.happened),
          card.happened)
        t.check('primary is Close',
          card.primary?.id === 'close-landed' && card.primary.label === 'Close',
          JSON.stringify(card.primary))
        t.check('More offers Open review (read only)',
          card.more.some((press) => press.id === 'open-review-readonly' && press.label === 'Open review (read only)'),
          JSON.stringify(card.more))
      } finally {
        await client.close()
      }
    },
  },
]
