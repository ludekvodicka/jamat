import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { FakeClock, WtScenarioHarness } from '../../smoke/svnWorktreeHarness.js'
import type { WtScenarioTest } from '../wtScenarioRegistry.js'
import { CardReader } from './cardReader.js'
import { WtClientHarness } from './clientHarness.js'
import { StateSeed } from './stateSeed.js'

export const extCardTests: readonly WtScenarioTest[] = [
  {
    id: 'T-WS-EXT-01-U',
    level: 'U',
    async run(t) {
      // FU; seed T-WS-EXT-01 kept at its pinned-external wait -> card per row WS-EXT-01.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'ext01-u', clock: () => clock.now() })
      const front = await harness.addFloatingExternal('front', 'front-repo', 'front.txt')
      await harness.repository.run(harness.owner, ['propset', 'svn:externals', '--', `-r 1 ${front.repo.url} front\n`, '.'])
      await harness.repository.run(harness.owner, ['commit', '-m', '[Fixture] Pin front at r1 (UI)'])
      await harness.repository.run(harness.owner, ['update'])

      const wt = await harness.createWorktree('wt-ext01-u', { live: false, editA: 'line 1\nowner change\n' })
      await writeFile(join(wt.worktreePath, 'front', 'front.txt'), 'edited pinned external\n', 'utf8')

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()

      const client = await WtClientHarness.launch({
        root: t.root,
        label: 'ext01-ui',
        seed: StateSeed.fromHarness(harness),
      })
      try {
        await CardReader.openSession(client.cdp, wt.sessionId)
        const card = await CardReader.waitForCard(client.cdp, 'pinned-external')
        t.log(`Card: ${JSON.stringify(card)}`)
        const shot = await client.capture('T-WS-EXT-01-U')
        t.screenshot(shot)

        t.check('who is YOU', card.who === 'YOU', card.who)
        t.check('happened names front, pin r1, and edits',
          card.happened.includes('front is pinned at r1 and has your edits'),
          card.happened)
        t.check('primary is Open in VS Code',
          card.primary?.id === 'open-in-vscode' && card.primary.label === 'Open in VS Code',
          JSON.stringify(card.primary))
        t.check('alternatives offer Recheck files and Back to work',
          card.alternatives.some((press) => press.id === 'refresh-preparation' && press.label === 'Recheck files')
          && card.alternatives.some((press) => press.id === 'back-to-work' && press.label === 'Back to work'),
          JSON.stringify(card.alternatives))
        t.check('More offers Drop external edits…, Keep worktree, and Discard worktree…',
          card.more.some((press) => press.id === 'drop-external-edits' && press.label === 'Drop external edits…')
          && card.more.some((press) => press.id === 'keep' && press.label === 'Keep worktree')
          && card.more.some((press) => press.id === 'discard' && press.label === 'Discard worktree…'),
          JSON.stringify(card.more))

        // Open More and click Drop external edits… to verify its confirm lists the edited files.
        await client.cdp.evaluate(`(() => {
          const card = Array.from(document.querySelectorAll('[data-wt-card]')).find((el) => el.getBoundingClientRect().height > 0);
          const moreToggle = card?.querySelector('[data-wt-press="more-toggle"]');
          if (moreToggle && moreToggle.getAttribute('aria-expanded') !== 'true') moreToggle.click();
        })()`)
        await new Promise((resolve) => setTimeout(resolve, 150))
        await client.cdp.evaluate(`(() => {
          const card = Array.from(document.querySelectorAll('[data-wt-card]')).find((el) => el.getBoundingClientRect().height > 0);
          const btn = card?.querySelector('[data-wt-press="more"][data-wt-press-id="drop-external-edits"]');
          if (btn) btn.click();
        })()`)
        await new Promise((resolve) => setTimeout(resolve, 250))
        const confirmText = await client.cdp.evaluate<string>(`(() => {
          const el = document.querySelector('.session-actions__confirm');
          return (el?.textContent ?? '').trim();
        })()`)
        t.log(`Confirm text: ${confirmText}`)
        t.check('Drop external edits… confirm lists the edited file',
          confirmText.includes('front/front.txt') && confirmText.includes('Confirm Drop external edits…'),
          confirmText)
      } finally {
        await client.close()
      }
    },
  },
]
