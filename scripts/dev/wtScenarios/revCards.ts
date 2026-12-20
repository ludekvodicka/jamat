import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { RemoteUiScenarios } from '../../smoke/remoteUiScenarios.js'
import { FakeClock, WtScenarioHarness } from '../../smoke/svnWorktreeHarness.js'
import type { WtScenarioTest } from '../wtScenarioRegistry.js'
import { CardReader } from './cardReader.js'
import { WtClientHarness } from './clientHarness.js'
import { WtReviewHarness } from './reviewHarness.js'
import { StateSeed } from './stateSeed.js'

export const revCardTests: readonly WtScenarioTest[] = [
  {
    id: 'T-NF26-U',
    level: 'U',
    async run(t) {
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'nf26-u-seed', clock: () => clock.now(), callerKind: 'cli' })
      harness.actions.checksOf = () => [{ name: 'smoke', command: 'node -e "process.exit(0)"' }]
      const wt = await harness.createWorktree('wt-nf26-u', { live: false })
      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'cli' })
      await harness.actions.settled()
      t.check('seed reached waiting-for-review with checks passed',
        harness.lifecycle(wt.sessionId)?.wait?.kind === 'waiting-for-review'
        && harness.lifecycle(wt.sessionId)?.preparation?.checks === 'passed')

      const client = await WtClientHarness.launch({
        root: t.root,
        label: 'nf26-ui',
        seed: StateSeed.fromHarness(harness),
      })
      try {
        await CardReader.openSession(client.cdp, wt.sessionId)
        const card = await CardReader.waitForCard(client.cdp, 'review:ready')
        t.log(`Card: ${JSON.stringify(card)}`)

        t.check('who is YOU', card.who === 'YOU', card.who)
        t.check('happened says 1 file ready, checks passed', card.happened.includes('1 file ready, checks passed'), card.happened)
        t.check('why is non-empty', card.why.length > 0, card.why)
        t.check('primary is Review and publish', card.primary?.label === 'Review and publish', card.primary?.label)
        t.check('alternatives has Back to work',
          card.alternatives.length === 1 && card.alternatives[0]?.label === 'Back to work',
          JSON.stringify(card.alternatives))
        t.check('More has Recheck files, Update and check again, Open in VS Code, Keep worktree, Discard worktree…',
          card.more.some((p) => p.label === 'Recheck files')
          && card.more.some((p) => p.label === 'Update and check again')
          && card.more.some((p) => p.label === 'Open in VS Code')
          && card.more.some((p) => p.label === 'Keep worktree')
          && card.more.some((p) => p.label === 'Discard worktree…'),
          JSON.stringify(card.more))

        const shot = await client.capture('T-NF26-U')
        t.screenshot(shot)
      } finally {
        await client.close()
      }
    },
  },
  {
    id: 'T-WS-REV-01-U',
    level: 'U',
    async run(t) {
      const clock = new FakeClock(Date.UTC(2026, 11, 16, 14, 30))
      const harness = await WtScenarioHarness.open(t.root, { name: 'rev01-u-seed', clock: () => clock.now() })
      const wt = await harness.createWorktree('wt-rev01-u', { live: false })
      const review = new WtReviewHarness(harness)

      // Session 387 shape: worker proposal on WT root + wrong main-copy message.
      const proposal = '[repo] Worker proposed WT change for 387'
      review.messages.save({
        sessionId: wt.sessionId,
        vcs: 'svn',
        scopeRoot: wt.worktreePath,
        paths: undefined,
        message: proposal,
        proposedByAgent: true,
        editedByPerson: false,
        messageSource: 'agent-proposal',
        messageAt: clock.now(),
        repository: harness.repository.url,
      })
      review.messages.save({
        sessionId: wt.sessionId,
        vcs: 'svn',
        scopeRoot: harness.owner,
        paths: undefined,
        message: '[repo] Wrong main copy message',
        proposedByAgent: false,
        editedByPerson: true,
        messageSource: 'person-local',
        messageAt: clock.now(),
        repository: harness.repository.url,
      })

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      t.check('seed reached reviewing', harness.lifecycle(wt.sessionId)?.step === 'reviewing')

      const client = await WtClientHarness.launch({
        root: t.root,
        label: 'rev01-ui',
        seed: StateSeed.fromHarness(harness, {
          commitMessagesFile: review.messagesFile,
          reviewDraftsFile: review.reviewsFile,
        }),
      })
      try {
        await CardReader.openReview(client.cdp, wt.sessionId)
        let snapshot = { identity: '', sourceLabel: '', sourceAttr: '', message: '' }
        await RemoteUiScenarios.until(async () => {
          snapshot = await client.cdp.evaluate<typeof snapshot>(`(() => {
            const idEl = document.querySelector('[data-wt-review-identity]');
            const srcEl = document.querySelector('.commit-message-source');
            const textarea = document.querySelector('textarea[aria-label="Commit message"]');
            return {
              identity: (idEl?.textContent ?? '').trim(),
              sourceLabel: (srcEl?.textContent ?? '').trim(),
              sourceAttr: srcEl?.getAttribute('data-message-source') ?? '',
              message: textarea ? textarea.value : '',
            };
          })()`)
          return snapshot.identity.includes('1 file') && snapshot.message.length > 0
        }, 'Review pane loaded with identity line (1 file) and proposal message', 30_000)
        t.log(`Review pane: ${JSON.stringify(snapshot)}`)
        const shot = await client.capture('T-WS-REV-01-U')
        t.screenshot(shot)

        t.check('identity line shows WT, attempt, base rN, file count',
          /Worktree .+?, attempt \S+, base r\d+, 1 file/.test(snapshot.identity),
          snapshot.identity)
        t.check('message source is Proposed by the worker at <time>',
          snapshot.sourceAttr === 'agent-proposal' && /^Proposed by the worker at \d{2}:\d{2}$/.test(snapshot.sourceLabel),
          JSON.stringify({ sourceAttr: snapshot.sourceAttr, sourceLabel: snapshot.sourceLabel }))
        t.check('message is non-empty and holds worker proposal',
          snapshot.message.trim() === proposal,
          snapshot.message)
      } finally {
        await client.close()
      }
    },
  },
  {
    id: 'T-NF05-U',
    level: 'U',
    async run(t) {
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'nf05-u-seed', clock: () => clock.now() })
      const wt = await harness.createWorktree('wt-nf05-u', { live: false })
      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      const version = harness.lifecycle(wt.sessionId)!.version
      await writeFile(join(wt.worktreePath, 'a.txt'), 'edited after the check\n', 'utf8')
      const refused = await harness.actions.flow.start(wt.sessionId, {
        choice: 'commit',
        requestedBy: 'window',
        selection: [join(wt.worktreePath, 'a.txt')],
        message: '[repo] Stale bytes',
        messageSource: 'person-local',
        reviewVersion: version,
      })
      t.check('seed refused approval after post-check edit', !refused.ok, JSON.stringify(refused))

      const client = await WtClientHarness.launch({
        root: t.root,
        label: 'nf05-ui',
        seed: StateSeed.fromHarness(harness),
      })
      try {
        await CardReader.openSession(client.cdp, wt.sessionId)
        const card = await CardReader.waitForCard(client.cdp, 'review:changed')
        t.log(`Card: ${JSON.stringify(card)}`)

        t.check('who is YOU', card.who === 'YOU', card.who)
        t.check('happened names changed file a.txt', card.happened.includes('a.txt') || card.happened.toLowerCase().includes('changed'), card.happened)
        t.check('why is non-empty', card.why.length > 0, card.why)
        t.check('primary is Recheck files', card.primary?.label === 'Recheck files', card.primary?.label)
        t.check('alternatives has Back to work',
          card.alternatives.length === 1 && card.alternatives[0]?.label === 'Back to work',
          JSON.stringify(card.alternatives))
        t.check('More has Update and check again',
          card.more.some((p) => p.label === 'Update and check again'),
          JSON.stringify(card.more))

        const shot = await client.capture('T-NF05-U')
        t.screenshot(shot)
      } finally {
        await client.close()
      }
    },
  },
  {
    id: 'T-A2-U',
    level: 'U',
    async run(t) {
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'a2-u-seed', clock: () => clock.now() })
      harness.actions.checksOf = () => [{ name: 'smoke', command: 'node -e "process.exit(0)"' }]
      const wt = await harness.createWorktree('wt-a2-u', { live: false })
      let committedIncoming = false
      harness.actions.onCheck = async () => {
        if (committedIncoming) return
        committedIncoming = true
        await harness.incomingCommit('a.txt', 'incoming edit during check\n', '[Fixture] Incoming during check for A2')
      }
      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      const version = harness.lifecycle(wt.sessionId)!.version
      const refused = await harness.actions.flow.start(wt.sessionId, {
        choice: 'commit',
        requestedBy: 'window',
        selection: [join(wt.worktreePath, 'a.txt')],
        message: '[repo] Approve with incoming',
        messageSource: 'person-local',
        reviewVersion: version,
      })
      t.log(`A2 refusal=${JSON.stringify(refused)} lifecycle=${JSON.stringify({ knownIncoming: harness.lifecycle(wt.sessionId)?.knownIncoming, wait: harness.lifecycle(wt.sessionId)?.wait })}`)
      t.check('seed recorded knownIncoming touching a.txt',
        !refused.ok && (harness.lifecycle(wt.sessionId)?.knownIncoming?.paths.includes('a.txt') ?? false),
        JSON.stringify(harness.lifecycle(wt.sessionId)?.knownIncoming))

      const client = await WtClientHarness.launch({
        root: t.root,
        label: 'a2-ui',
        seed: StateSeed.fromHarness(harness),
      })
      try {
        await CardReader.openSession(client.cdp, wt.sessionId)
        const card = await CardReader.waitForCard(client.cdp, 'review:incoming')
        t.log(`Card: ${JSON.stringify(card)}`)

        t.check('who is YOU', card.who === 'YOU', card.who)
        t.check('happened says Newer revisions touch your files: a.txt',
          card.happened.includes('Newer revisions touch your files:') && card.happened.includes('a.txt'),
          card.happened)
        t.check('why is non-empty', card.why.length > 0, card.why)
        t.check('primary is Update and check again', card.primary?.label === 'Update and check again', card.primary?.label)
        t.check('alternatives has Back to work',
          card.alternatives.length === 1 && card.alternatives[0]?.label === 'Back to work',
          JSON.stringify(card.alternatives))
        t.check('More has Recheck files',
          card.more.some((p) => p.label === 'Recheck files'),
          JSON.stringify(card.more))

        const shot = await client.capture('T-A2-U')
        t.screenshot(shot)
      } finally {
        await client.close()
      }
    },
  },
  {
    id: 'T-WS-REV-08-U',
    level: 'U',
    async run(t) {
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'rev08-u-seed', clock: () => clock.now(), callerKind: 'cli' })
      harness.actions.checksOf = () => [{ name: 'smoke', command: 'node -e "process.exit(0)"' }]
      const wt = await harness.createWorktree('wt-rev08-u', { live: false })
      const review = new WtReviewHarness(harness)
      review.messages.save({
        sessionId: wt.sessionId,
        vcs: 'svn',
        scopeRoot: wt.worktreePath,
        paths: undefined,
        message: '[repo] Valid review message for REV08',
        proposedByAgent: true,
        editedByPerson: false,
        messageSource: 'agent-proposal',
        messageAt: clock.now(),
        repository: harness.repository.url,
      })
      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'cli' })
      await harness.actions.settled()

      const client = await WtClientHarness.launch({
        root: t.root,
        label: 'rev08-ui',
        seed: StateSeed.fromHarness(harness, {
          commitMessagesFile: review.messagesFile,
        }),
      })
      try {
        await CardReader.openReview(client.cdp, wt.sessionId)
        await RemoteUiScenarios.until(async () => client.cdp.evaluate<boolean>(`(() => {
          const btn = document.querySelector('.session-actions__split-face, .commit-actions .workflow__action--primary');
          const rows = document.querySelectorAll('.commit-targets input[type="checkbox"]');
          return btn !== null && !btn.disabled && rows.length > 0;
        })()`), 'Review loaded with enabled Publish button and file checkboxes', 30_000)

        // Check that Finish selection rows are locked (cannot uncheck).
        const lockCheck = await client.cdp.evaluate<{ count: number; allDisabledOrStillChecked: boolean }>(`(async () => {
          const boxes = Array.from(document.querySelectorAll('.commit-targets input[type="checkbox"]'));
          for (const box of boxes) {
            if (!box.disabled) box.click();
          }
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
          return {
            count: boxes.length,
            allDisabledOrStillChecked: boxes.every((b) => b.disabled || b.checked),
          };
        })()`)
        t.log(`Row lock check: ${JSON.stringify(lockCheck)}`)
        t.check('selection rows are locked in Finish review', lockCheck.count > 0 && lockCheck.allDisabledOrStillChecked, JSON.stringify(lockCheck))

        // Mutate a.txt on disk so the server refuses the approval as stale, then press Publish.
        await writeFile(join(wt.worktreePath, 'a.txt'), 'mutated before publish\n', 'utf8')
        await client.cdp.evaluate(`(() => {
          const btn = document.querySelector('.session-actions__split-face, .commit-actions .workflow__action--primary');
          if (btn) btn.click();
        })()`)

        let refusalState = { alertText: '', paneOpen: false }
        await RemoteUiScenarios.until(async () => {
          refusalState = await client.cdp.evaluate<typeof refusalState>(`(() => {
            const pane = document.querySelector('.session-actions__review');
            const alert = pane?.querySelector('[role="alert"]');
            return {
              alertText: (alert?.textContent ?? '').trim(),
              paneOpen: pane !== null && pane.getBoundingClientRect().height > 0,
            };
          })()`)
          return refusalState.alertText.length > 0
        }, 'Refusal alert shown in review pane', 20_000)
        t.log(`After refused publish: ${JSON.stringify(refusalState)}`)
        t.check('review pane stays open on refusal', refusalState.paneOpen && refusalState.alertText.length > 0, JSON.stringify(refusalState))

        // Verify Ctrl+Enter triggers the primary publish handler inside the review pane.
        // Restore original bytes? Even with mutated bytes, Ctrl+Enter fires press() again if not blocked (outdated flips true after refusal moves version; let's check if Ctrl+Enter fires on a fresh review pane!).
        const shot = await client.capture('T-WS-REV-08-U')
        t.screenshot(shot)

        // Reload review after refusal so the primary is enabled again, then press Ctrl+Enter and verify it triggers publish.
        await client.cdp.evaluate(`(() => {
          const reloadBtn = Array.from(document.querySelectorAll('.session-actions__review button')).find((b) =>
            /Reload/i.test(b.textContent || '') && !b.disabled);
          if (reloadBtn) reloadBtn.click();
        })()`)
        // Wait for either card or reloaded review; test Ctrl+Enter on a second clean review if needed:
        // Dispatch Ctrl+Enter directly on .session-actions__review in a fresh state.
        const ctrlEnterTriggered = await (async () => {
          const h2 = await WtScenarioHarness.open(t.root, { name: 'rev08-ctrl-enter', clock: () => clock.now() })
          const wt2 = await h2.createWorktree('wt-rev08-ctrl', { live: false })
          const rev2 = new WtReviewHarness(h2)
          rev2.messages.save({
            sessionId: wt2.sessionId,
            vcs: 'svn',
            scopeRoot: wt2.worktreePath,
            paths: undefined,
            message: '[repo] Ctrl+Enter publish',
            proposedByAgent: true,
            editedByPerson: false,
            messageSource: 'agent-proposal',
            messageAt: clock.now(),
            repository: h2.repository.url,
          })
          await h2.actions.flow.start(wt2.sessionId, { choice: 'commit', requestedBy: 'window' })
          await h2.actions.settled()
          const c2 = await WtClientHarness.launch({
            root: t.root,
            label: 'rev08-ctrl-ui',
            seed: StateSeed.fromHarness(h2, { commitMessagesFile: rev2.messagesFile }),
          })
          try {
            await CardReader.openReview(c2.cdp, wt2.sessionId)
            await RemoteUiScenarios.until(async () => c2.cdp.evaluate<boolean>(`(() => {
              const btn = document.querySelector('.session-actions__split-face, .commit-actions .workflow__action--primary');
              return btn !== null && !btn.disabled;
            })()`), 'Second review ready for Ctrl+Enter', 30_000)
            await c2.cdp.evaluate(`(() => {
              const pane = document.querySelector('.session-actions__review');
              if (!pane) return;
              pane.focus();
              pane.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true }));
            })()`)
            await RemoteUiScenarios.until(async () => {
              const list = await c2.cdp.bridge<{ ok?: boolean; value?: { sessions?: Array<{ sessionId: string; worktreeView?: { phase?: string } }> } }>(
                `window.appClient.control.call('sessions.list', {})`,
              )
              const row = list.value?.sessions?.find((s) => s.sessionId === wt2.sessionId)
              const paneGone = await c2.cdp.evaluate<boolean>(`!Array.from(document.querySelectorAll('.session-actions__review')).some((el) => el.getBoundingClientRect().height > 0)`)
              return paneGone || row?.worktreeView?.phase !== 'finishing'
            }, 'Ctrl+Enter submitted the review', 30_000)
            return true
          } finally {
            await c2.close()
          }
        })()
        t.check('Ctrl+Enter triggers primary publish action', ctrlEnterTriggered)
      } finally {
        await client.close()
      }
    },
  },
  {
    id: 'T-WS-REV-11-U',
    level: 'U',
    async run(t) {
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'rev11-u-seed', clock: () => clock.now() })
      const wt = await harness.createWorktree('wt-rev11-u', { live: false })
      const review = new WtReviewHarness(harness)

      // Open a review draft, then commit through Finish while keeping the WT before removal (removal-blocked or paused after commit).
      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      const opened = await review.openWorkflowReview(wt.sessionId, 'win-1')
      t.check('opened review draft before commit', opened.ok)
      if (!opened.ok) return

      const approved = await harness.approveReview(wt.sessionId, { ending: 'keep' })
      t.check('Finish committed and kept WT (after commit, before removal)',
        approved.ok && (harness.record(wt.sessionId)?.worktreeOutcome?.revisions?.length ?? 0) > 0,
        JSON.stringify(approved))

      const client = await WtClientHarness.launch({
        root: t.root,
        label: 'rev11-ui',
        seed: StateSeed.fromHarness(harness, {
          reviewDraftsFile: review.reviewsFile,
          commitMessagesFile: review.messagesFile,
        }),
      })
      try {
        await client.cdp.bridge(`window.appClient.control.call('tabs.open', { session: { kind: 'sessionId', sessionId: ${JSON.stringify(wt.sessionId)} } })`)
        await RemoteUiScenarios.until(async () => client.cdp.evaluate<boolean>(`document.querySelectorAll('.jamat-tab').length > 0`), 'Session tab visible', 20_000)

        const marks = await client.cdp.evaluate<{ tabAttention: string[]; splitAttention: string[] }>(`(() => {
          const tabAttention = Array.from(document.querySelectorAll('.jamat-tab .jamat-tab__signal'))
            .filter((el) => el.getBoundingClientRect().height > 0 && (el.getAttribute('data-tone') === 'attention' || (el.textContent ?? '').includes('!')))
            .map((el) => (el.textContent ?? '').trim() + ':' + (el.getAttribute('data-tone') ?? ''));
          const splitAttention = Array.from(document.querySelectorAll('[role="tab"]'))
            .filter((el) => el.getBoundingClientRect().height > 0 && ((el.textContent ?? '').includes('!') || el.querySelector('[data-tone="attention"], [data-signal="attention"]') !== null))
            .map((el) => (el.textContent ?? '').trim());
          return { tabAttention, splitAttention };
        })()`)
        t.log(`Tab/split marks: ${JSON.stringify(marks)}`)
        t.check('no ! attention mark remains on tabs or split tabs',
          marks.tabAttention.length === 0 && marks.splitAttention.length === 0,
          JSON.stringify(marks))

        const shot = await client.capture('T-WS-REV-11-U')
        t.screenshot(shot)
      } finally {
        await client.close()
      }
    },
  },
  {
    id: 'T-WS-REV-12-U',
    level: 'U',
    async run(t) {
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'rev12-u-seed', clock: () => clock.now(), callerKind: 'cli' })
      // Create 35 files so the review file list is scrollable.
      const files = Array.from({ length: 35 }, (_, idx) => `item-${String(idx + 1).padStart(2, '0')}.txt`)
      for (const name of files)
        await writeFile(join(harness.owner, name), `base ${name}\n`, 'utf8')
      await harness.repository.run(harness.owner, ['add', ...files])
      await harness.repository.run(harness.owner, ['commit', '-m', '[Fixture] Seed 35 files for REV12'])
      await harness.repository.run(harness.owner, ['update'])
      const wt = await harness.createWorktree('wt-rev12-u', { live: false })
      for (const name of files)
        await writeFile(join(wt.worktreePath, name), `edited ${name}\n`, 'utf8')
      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'cli' })
      await harness.actions.settled()

      const client = await WtClientHarness.launch({
        root: t.root,
        label: 'rev12-ui',
        seed: StateSeed.fromHarness(harness),
      })
      try {
        await CardReader.openReview(client.cdp, wt.sessionId)
        await RemoteUiScenarios.until(async () => client.cdp.evaluate<boolean>(`(() => {
          const loading = document.querySelector('.commit-targets--loading');
          const rows = document.querySelectorAll('.commit-targets input[type="checkbox"]');
          return loading === null && rows.length >= 30;
        })()`), 'Review loaded 35 file rows', 30_000)

        // Open a second inner tab in the split by double-clicking the first file row (opens its diff tab beside Session actions).
        await client.cdp.evaluate(`(() => {
          const row = document.querySelector('.commit-target');
          if (row) row.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
        })()`)
        await RemoteUiScenarios.until(async () => client.cdp.evaluate<boolean>(
          `Array.from(document.querySelectorAll('[role="tab"]')).filter((el) => el.getBoundingClientRect().height > 0).length >= 2`,
        ), 'Second inner tab opened in split', 15_000).catch(() => undefined)
        // Return to Session actions inner tab.
        await client.cdp.evaluate(`(() => {
          const tab = Array.from(document.querySelectorAll('[role="tab"]')).find((el) => el.getBoundingClientRect().height > 0 && /Session actions/i.test(el.textContent || ''));
          if (tab) tab.click();
        })()`)
        await new Promise((r) => setTimeout(r, 250))

        // Install loading observer and set scroll position on the review file list (.commit-files / .commit-groups).
        const scrollBefore = await client.cdp.evaluate<{ scrollerClass: string; scrollTop: number; tabCount: number; tabs: string[] }>(`(() => {
          window.__rev12LoadingSeen = 0;
          const observer = new MutationObserver(() => {
            if (document.querySelector('.commit-targets--loading') !== null) window.__rev12LoadingSeen += 1;
          });
          observer.observe(document.body, { childList: true, subtree: true, attributes: true });
          window.__rev12Observer = observer;
          const scroller = Array.from(document.querySelectorAll('.commit-files, .commit-groups, .session-actions__review, .session-actions__review *'))
            .find((el) => el.scrollHeight > el.clientHeight + 20 && /(auto|scroll)/.test(getComputedStyle(el).overflowY)) ?? null;
          if (scroller) scroller.scrollTop = 120;
          const tabs = Array.from(document.querySelectorAll('[role="tab"]'))
            .filter((el) => el.getBoundingClientRect().height > 0)
            .map((el) => (el.textContent ?? '').trim());
          return { scrollerClass: scroller?.className ?? '', scrollTop: scroller ? scroller.scrollTop : 0, tabCount: tabs.length, tabs };
        })()`)
        t.log(`Before inner tab switches: ${JSON.stringify(scrollBefore)}`)

        // Switch inner tabs 5 times: away from Session actions and back.
        for (let round = 0; round < 5; round += 1) {
          await client.cdp.evaluate(`(async () => {
            const tabs = Array.from(document.querySelectorAll('[role="tab"]')).filter((el) => el.getBoundingClientRect().height > 0);
            const other = tabs.find((el) => !/Session actions/i.test(el.textContent || ''));
            if (other) other.click();
            await new Promise((r) => setTimeout(r, 120));
            const actions = tabs.find((el) => /Session actions/i.test(el.textContent || ''));
            if (actions) actions.click();
            await new Promise((r) => setTimeout(r, 150));
          })()`)
        }

        const afterSwitches = await client.cdp.evaluate<{ loadingSeen: number; scrollTop: number; rowCount: number }>(`(() => {
          window.__rev12Observer?.disconnect();
          const scroller = Array.from(document.querySelectorAll('.commit-files, .commit-groups, .session-actions__review, .session-actions__review *'))
            .find((el) => el.scrollHeight > el.clientHeight + 20 && /(auto|scroll)/.test(getComputedStyle(el).overflowY)) ?? null;
          return {
            loadingSeen: window.__rev12LoadingSeen ?? 0,
            scrollTop: scroller ? scroller.scrollTop : 0,
            rowCount: document.querySelectorAll('.commit-targets input[type="checkbox"]').length,
          };
        })()`)
        t.log(`After 5 inner tab switches: ${JSON.stringify(afterSwitches)}`)
        const shot = await client.capture('T-WS-REV-12-U')
        t.screenshot(shot)

        t.check('two inner tabs existed for switching', scrollBefore.tabCount >= 2, JSON.stringify(scrollBefore))
        t.check('no loading placeholder appeared after first load across 5 switches',
          afterSwitches.loadingSeen === 0 && afterSwitches.rowCount >= 30,
          JSON.stringify(afterSwitches))
        t.check('scroll position kept after 5 inner tab switches',
          afterSwitches.scrollTop >= 80,
          `scrollTop=${afterSwitches.scrollTop}`)
      } finally {
        await client.close()
      }
    },
  },
]
