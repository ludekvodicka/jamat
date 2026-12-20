import { chmod, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { RemoteUiScenarios } from '../../smoke/remoteUiScenarios.js'
import { FakeClock, SvnFixtureRepository, WtScenarioHarness } from '../../smoke/svnWorktreeHarness.js'
import type { WtScenarioTest } from '../wtScenarioRegistry.js'
import { CardReader } from './cardReader.js'
import { WtClientHarness } from './clientHarness.js'
import { StateSeed } from './stateSeed.js'

export const rmvCardTests: readonly WtScenarioTest[] = [
  {
    id: 'T-WS-RMV-07-U',
    level: 'U',
    async run(t) {
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'rmv07-u-seed', clock: () => clock.now() })
      const wt = await harness.createWorktree('wt-rmv07-u', { live: true })
      const requested = await harness.actions.flow.start(wt.sessionId, {
        choice: 'discard',
        requestedBy: 'cli',
        reason: 'Superseded by r9',
      })
      await harness.actions.settled()
      t.check('seed reached discard-requested wait',
        requested.ok && harness.lifecycle(wt.sessionId)?.wait?.kind === 'discard-requested',
        JSON.stringify(harness.lifecycle(wt.sessionId)?.wait))
      // End the worker record at rest so StateSeed accepts it without triggering WorkerLiveness crash recovery.
      await harness.records.update(wt.sessionId, (rec) => ({
        ...rec,
        life: 'ended',
        endedAt: clock.now(),
        binding: null,
        worktreeLifecycle: rec.worktreeLifecycle === undefined ? undefined : {
          ...rec.worktreeLifecycle,
          facts: {
            ...rec.worktreeLifecycle.facts,
            worker: { liveness: 'stopped', resumeFailures: 0 },
          },
        },
      }))

      const client = await WtClientHarness.launch({
        root: t.root,
        label: 'rmv07-ui',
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
        }, 'Discard-requested card visible', 15_000).catch(() => undefined)
        const liveRow = await client.cdp.bridge<{ ok?: boolean; value?: { sessions?: Array<{ sessionId: string; actions?: unknown; worktreeView?: unknown }> } }>(`window.appClient.control.call('sessions.list', {})`)
        t.log(`RMV07 live row: ${JSON.stringify(liveRow.value?.sessions?.find((s) => s.sessionId === wt.sessionId)?.worktreeView)} actions=${JSON.stringify(liveRow.value?.sessions?.find((s) => s.sessionId === wt.sessionId)?.actions)}`)
        t.log(`Card: ${JSON.stringify(card)}`)
        const shot = await client.capture('T-WS-RMV-07-U')
        t.screenshot(shot)

        t.check('card state is discard-requested', card?.state === 'discard-requested', JSON.stringify(card))
        if (card === null) return
        t.check('who is YOU', card.who === 'YOU', card.who)
        t.check('happened says The worker asks to discard: Superseded by r9',
          card.happened.includes('The worker asks to discard') && card.happened.includes('Superseded by r9'),
          card.happened)
        t.check('primary is Discard worktree…', card.primary?.label === 'Discard worktree…', JSON.stringify(card.primary))
        t.check('alternatives has Keep worktree',
          card.alternatives.length === 1 && card.alternatives[0]?.label === 'Keep worktree',
          JSON.stringify(card.alternatives))
        t.check('More has Finish', card.more.some((press) => press.label === 'Finish'), JSON.stringify(card.more))
      } finally {
        await client.close()
      }
    },
  },
  {
    id: 'T-WS-RMV-03-U',
    level: 'U',
    async run(t) {
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'rmv03-u-seed', clock: () => clock.now() })

      // 1. Known holder (node.exe with known PID and startedAt) after publication.
      const wtKnown = await harness.createWorktree('wt-rmv03-known', { live: false, editA: 'known holder edit\n' })
      await harness.actions.flow.start(wtKnown.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      const knownReviewSnap = harness.lifecycle(wtKnown.sessionId)!
      await harness.approveReview(wtKnown.sessionId, { ending: 'keep', message: '[repo] RMV03 known holder' })
      await harness.records.update(wtKnown.sessionId, (rec) => ({
        ...rec,
        worktreeLifecycle: {
          ...rec.worktreeLifecycle!,
          actionId: 'rmv03-known',
          phase: 'waiting',
          step: 'disposing',
          approvedAt: clock.now(),
          review: knownReviewSnap.review,
          preparation: knownReviewSnap.preparation,
          wait: { kind: 'removal-blocked', reason: 'node.exe (PID 4242) holds the worktree folder', at: clock.now() },
          publication: {
            revisions: [{ repository: harness.repository.url, revision: 2, label: 'receipt' }],
            verified: [],
            proofs: [],
            savedActions: [],
          },
          execution: {
            root: wtKnown.worktreePath,
            checks: [],
            checkCursor: 0,
            rootCursor: 0,
            evidence: [],
            requestedBy: 'window',
            startedAt: clock.now(),
            removalHolders: [{ pid: 4242, name: 'node.exe', startedAt: clock.now() - 60_000, reasons: ['restart-manager'] }],
          },
        },
      }))

      // 2. Unknown holder (startedAt: null, Windows EBUSY error) after publication.
      const wtUnknown = await harness.createWorktree('wt-rmv03-unknown', { live: false, editA: 'unknown holder edit\n' })
      await harness.actions.flow.start(wtUnknown.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      const unknownReviewSnap = harness.lifecycle(wtUnknown.sessionId)!
      await harness.approveReview(wtUnknown.sessionId, { ending: 'keep', message: '[repo] RMV03 unknown holder' })
      await harness.records.update(wtUnknown.sessionId, (rec) => ({
        ...rec,
        worktreeLifecycle: {
          ...rec.worktreeLifecycle!,
          actionId: 'rmv03-unknown',
          phase: 'waiting',
          step: 'disposing',
          approvedAt: clock.now(),
          review: unknownReviewSnap.review,
          preparation: unknownReviewSnap.preparation,
          wait: { kind: 'removal-blocked', reason: 'EBUSY: resource busy or locked, rmdir worktree', at: clock.now() },
          publication: {
            revisions: [{ repository: harness.repository.url, revision: 3, label: 'receipt' }],
            verified: [],
            proofs: [],
            savedActions: [],
          },
          execution: {
            root: wtUnknown.worktreePath,
            checks: [],
            checkCursor: 0,
            rootCursor: 0,
            evidence: [],
            requestedBy: 'window',
            startedAt: clock.now(),
            removalHolders: [{ pid: 9999, name: 'mystery.exe', startedAt: null, reasons: ['restart-manager'] }],
          },
        },
      }))

      // 3. Worker still stopping (delayed-worker-end shape) after publication.
      const wtStopping = await harness.createWorktree('wt-rmv03-stopping', { live: false, editA: 'stopping worker edit\n' })
      await harness.actions.flow.start(wtStopping.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      const stoppingReviewSnap = harness.lifecycle(wtStopping.sessionId)!
      await harness.approveReview(wtStopping.sessionId, { ending: 'keep', message: '[repo] RMV03 stopping worker' })
      await harness.records.update(wtStopping.sessionId, (rec) => ({
        ...rec,
        worktreeLifecycle: {
          ...rec.worktreeLifecycle!,
          actionId: 'rmv03-stopping',
          phase: 'waiting',
          step: 'stopping-worker',
          approvedAt: clock.now(),
          review: stoppingReviewSnap.review,
          preparation: stoppingReviewSnap.preparation,
          wait: { kind: 'removal-blocked', reason: 'Worker run dev-worker is still stopping; worktree stays until it exits.', at: clock.now() },
          publication: {
            revisions: [{ repository: harness.repository.url, revision: 4, label: 'receipt' }],
            verified: [],
            proofs: [],
            savedActions: [],
          },
          execution: {
            root: wtStopping.worktreePath,
            checks: [],
            checkCursor: 0,
            rootCursor: 0,
            evidence: [],
            requestedBy: 'window',
            startedAt: clock.now(),
          },
        },
      }))

      // 4. Changes left at disposing (T-WS-RMV-01-after-review shape: unpublished file written after review).
      const wtChanges = await harness.createWorktree('wt-rmv03-changes', { live: false, editA: 'changes left edit\n' })
      await harness.actions.flow.start(wtChanges.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      const changesReviewSnap = harness.lifecycle(wtChanges.sessionId)!
      await harness.approveReview(wtChanges.sessionId, { ending: 'keep', message: '[repo] RMV03 changes left' })
      await writeFile(join(wtChanges.worktreePath, 'late-output.txt'), 'written after review\n', 'utf8')
      await harness.records.update(wtChanges.sessionId, (rec) => ({
        ...rec,
        worktreeLifecycle: {
          ...rec.worktreeLifecycle!,
          actionId: 'rmv03-changes',
          phase: 'waiting',
          step: 'disposing',
          approvedAt: clock.now(),
          review: changesReviewSnap.review,
          preparation: changesReviewSnap.preparation,
          wait: { kind: 'removal-blocked', reason: 'Unpublished changes remain in the worktree: late-output.txt', at: clock.now() },
          publication: {
            revisions: [{ repository: harness.repository.url, revision: 5, label: 'receipt' }],
            verified: [],
            proofs: [],
            savedActions: [],
          },
          execution: {
            root: wtChanges.worktreePath,
            checks: [],
            checkCursor: 0,
            rootCursor: 0,
            evidence: [],
            requestedBy: 'window',
            startedAt: clock.now(),
          },
        },
      }))

      const client = await WtClientHarness.launch({
        root: t.root,
        label: 'rmv03-ui',
        seed: StateSeed.fromHarness(harness),
      })
      try {
        const hasDiscard = (card: Awaited<ReturnType<typeof CardReader.read>>): boolean =>
          [...(card.primary === null ? [] : [card.primary]), ...card.alternatives, ...card.more]
            .some((press) => press.id === 'discard' || /discard/i.test(press.label))

        // Card 1: Known holder.
        await CardReader.openSession(client.cdp, wtKnown.sessionId)
        const cardKnown = await CardReader.waitForCard(client.cdp, 'removal-blocked')
        t.log(`Card 1 (known holder): ${JSON.stringify(cardKnown)}`)
        t.screenshot(await client.capture('T-WS-RMV-03-U'))

        // Card 2: Unknown holder.
        await CardReader.openSession(client.cdp, wtUnknown.sessionId)
        await RemoteUiScenarios.until(async () => {
          const c = await CardReader.read(client.cdp).catch(() => null)
          return c !== null && c.state === 'removal-blocked' && c.primary?.id !== 'stop-holders'
        }, 'Card 2 (unknown holder) visible', 20_000)
        const cardUnknown = await CardReader.read(client.cdp)
        t.log(`Card 2 (unknown holder): ${JSON.stringify(cardUnknown)}`)
        t.screenshot(await client.capture('T-WS-RMV-03-U', 'unknown'))

        // Card 3: Worker still stopping.
        await CardReader.openSession(client.cdp, wtStopping.sessionId)
        await new Promise((r) => setTimeout(r, 300))
        const cardStopping = await CardReader.waitForCard(client.cdp, 'removal-blocked')
        t.log(`Card 3 (worker stopping): ${JSON.stringify(cardStopping)}`)
        t.screenshot(await client.capture('T-WS-RMV-03-U', 'stopping'))

        // Card 4: Changes left at disposing.
        await CardReader.openSession(client.cdp, wtChanges.sessionId)
        await new Promise((r) => setTimeout(r, 300))
        const cardChanges = await CardReader.waitForCard(client.cdp, 'removal-blocked')
        t.log(`Card 4 (changes left): ${JSON.stringify(cardChanges)}`)
        t.screenshot(await client.capture('T-WS-RMV-03-U', 'changes'))

        const unknownPresses = [...(cardUnknown.primary === null ? [] : [cardUnknown.primary]), ...cardUnknown.alternatives, ...cardUnknown.more]
        t.check('known holder primary is Stop node.exe and remove',
          cardKnown.primary?.label === 'Stop node.exe and remove',
          JSON.stringify(cardKnown.primary))
        t.check('unknown holder has Try removal again / Retry and Open folder, and no stop-holders press',
          (cardUnknown.primary?.label === 'Try removal again' || cardUnknown.primary?.label === 'Retry')
          && unknownPresses.some((p) => p.label === 'Open folder')
          && !unknownPresses.some((p) => p.id === 'stop-holders'),
          JSON.stringify({ primary: cardUnknown.primary, presses: unknownPresses }))
        t.check('worker still stopping offers Retry / Try removal again and names the run',
          (cardStopping.primary?.label === 'Retry' || cardStopping.primary?.label === 'Try removal again')
          && /dev-worker/i.test(`${cardStopping.happened} ${cardStopping.why}`),
          JSON.stringify({ primary: cardStopping.primary, happened: cardStopping.happened, why: cardStopping.why }))
        t.check('changes left at disposing lists late-output.txt',
          `${cardChanges.happened} ${cardChanges.why}`.includes('late-output.txt'),
          JSON.stringify({ happened: cardChanges.happened, why: cardChanges.why }))
        t.check('no Discard offered on any of the four removal-blocked cards',
          !hasDiscard(cardKnown) && !hasDiscard(cardUnknown) && !hasDiscard(cardStopping) && !hasDiscard(cardChanges),
          JSON.stringify([hasDiscard(cardKnown), hasDiscard(cardUnknown), hasDiscard(cardStopping), hasDiscard(cardChanges)]))
      } finally {
        await client.close()
      }
    },
  },
  {
    id: 'T-WS-RMV-06-U',
    level: 'U',
    async run(t) {
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'rmv06-u-seed', clock: () => clock.now() })
      const wt = await harness.createWorktree('wt-rmv06-u', { live: false, editA: null })

      // T-WS-CNF-01 person-only tree conflict on dir/x.txt + 3 more changed files (4 changed, 1 conflict).
      await harness.incomingCommit('dir/x.txt', 'x edited on server\n', '[Fixture] Edit dir/x.txt')
      await harness.repository.run(wt.worktreePath, ['move', 'dir/x.txt', 'dir/x-moved.txt'])
      await writeFile(join(wt.worktreePath, 'a.txt'), 'changed 1\n', 'utf8')
      await writeFile(join(wt.worktreePath, 'extra-1.txt'), 'unversioned 1\n', 'utf8')
      await writeFile(join(wt.worktreePath, 'extra-2.txt'), 'unversioned 2\n', 'utf8')
      await harness.repository.run(wt.worktreePath, ['add', 'extra-1.txt', 'extra-2.txt'])

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      t.check('seed reached conflict-person wait', harness.lifecycle(wt.sessionId)?.wait?.kind === 'conflict-person')

      const client = await WtClientHarness.launch({
        root: t.root,
        label: 'rmv06-ui',
        seed: StateSeed.fromHarness(harness),
      })
      try {
        await CardReader.openSession(client.cdp, wt.sessionId)
        await CardReader.waitForCard(client.cdp, 'conflict-person')

        // Open More menu and arm Discard worktree….
        const confirmText = await client.cdp.evaluate<string>(`(async () => {
          const toggle = document.querySelector('[data-wt-press="more-toggle"]');
          if (toggle && toggle.getAttribute('aria-expanded') !== 'true') {
            toggle.click();
            await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
          }
          const discard = document.querySelector('[data-wt-press="more"][data-wt-press-id="discard"]');
          if (discard) discard.click();
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
          return (document.querySelector('.session-actions__confirm')?.textContent ?? '').trim();
        })()`)
        t.log(`Armed Discard confirm text: ${confirmText}`)
        const shot = await client.capture('T-WS-RMV-06-U')
        t.screenshot(shot)

        t.check('Discard confirm lists 4 files and 1 conflict',
          /\b4\b.*file/i.test(confirmText) && /\b1\b.*conflict/i.test(confirmText),
          confirmText)
      } finally {
        await client.close()
      }
    },
  },
  {
    id: 'T-WS-RMV-14-U',
    level: 'U',
    async run(t) {
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'rmv14-u-seed', clock: () => clock.now() })
      const wt = await harness.createWorktree('wt-rmv14-u', { live: false })

      const client = await WtClientHarness.launch({
        root: t.root,
        label: 'rmv14-ui',
        seed: StateSeed.fromHarness(harness),
      })
      try {
        await client.cdp.bridge(`window.appClient.control.call('tabs.open', { session: { kind: 'sessionId', sessionId: ${JSON.stringify(wt.sessionId)} } })`)
        await RemoteUiScenarios.until(async () => client.cdp.evaluate<boolean>(`document.querySelectorAll('.jamat-tab').length > 0`), 'WT session tab mounted', 20_000)

        // Right-click the WT session row and trigger End session… from the context menu (arms removal without hiding the tab while record survives).
        const clickInfo = await client.cdp.evaluate<{ clickedMenu: boolean; tabStillVisible: boolean; recordStillExists: boolean }>(`(async () => {
          const row = document.querySelector('[data-session=${JSON.stringify(wt.sessionId)}] .jamat-sessions__row');
          if (!row) return { clickedMenu: false, tabStillVisible: false, recordStillExists: true };
          const r = row.getBoundingClientRect();
          row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.x + 20, clientY: r.y + 10 }));
          await new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res)));
          const item = Array.from(document.querySelectorAll('[role="menuitem"], .jamat-tab-menu button')).find((b) => /End session/i.test(b.textContent ?? ''));
          if (!item) return { clickedMenu: false, tabStillVisible: false, recordStillExists: true };
          item.click();
          await new Promise((res) => setTimeout(res, 300));
          const list = await window.appClient.control.call('sessions.list', {});
          const exists = list.ok && (list.value.sessions ?? []).some((s) => s.sessionId === ${JSON.stringify(wt.sessionId)});
          const panel = document.querySelector('.jamat-tab, .dv-content-container');
          const visible = panel !== null && panel.getBoundingClientRect().height > 0;
          return { clickedMenu: true, tabStillVisible: visible, recordStillExists: exists };
        })()`)
        t.log(`RMV14 after context menu End session: ${JSON.stringify(clickInfo)}`)
        const shot = await client.capture('T-WS-RMV-14-U')
        t.screenshot(shot)

        t.check('panel is not hidden while the record survives',
          clickInfo.clickedMenu && (!clickInfo.recordStillExists || clickInfo.tabStillVisible),
          JSON.stringify(clickInfo))
      } finally {
        await client.close()
      }
    },
  },
  {
    id: 'T-WS-RMV-15-U',
    level: 'U',
    async run(t) {
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'rmv15-u-seed', clock: () => clock.now() })
      // Ended WT session (F1) with uncommitted changes on a.txt.
      const wt = await harness.createWorktree('wt-rmv15-u', { live: false, editA: 'uncommitted worktree edit\n' })

      const client = await WtClientHarness.launch({
        root: t.root,
        label: 'rmv15-ui',
        seed: StateSeed.fromHarness(harness),
      })
      try {
        await RemoteUiScenarios.until(async () => {
          const info = await client.cdp.bridge<{ ok?: boolean; value?: { sessions?: Array<{ sessionId: string; worktree?: { diff?: { changedFiles?: number } | null } }> } }>(
            `window.appClient.control.call('sessions.list', {})`,
          )
          const row = info.value?.sessions?.find((s) => s.sessionId === wt.sessionId)
          return (row?.worktree?.diff?.changedFiles ?? 0) > 0
        }, 'Changed files diff scanned for ended WT row', 30_000).catch(() => undefined)

        const rowCenter = await client.cdp.evaluate<{ x: number; y: number } | null>(`(() => {
          const row = document.querySelector('[data-session=${JSON.stringify(wt.sessionId)}] .jamat-sessions__row');
          if (!row) return null;
          const r = row.getBoundingClientRect();
          return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
        })()`)
        t.check('found ended WT row in sessions tree', rowCenter !== null)
        if (rowCenter !== null)
          await client.cdp.call('Input.dispatchMouseEvent', { type: 'mouseMoved', ...rowCenter })

        // Right-click row -> click End session… in context menu to arm the row button, then inspect the armed button label.
        const armedInfo = await client.cdp.evaluate<{ menuFound: boolean; armedLabel: string; buttons: string[] }>(`(async () => {
          const row = document.querySelector('[data-session=${JSON.stringify(wt.sessionId)}] .jamat-sessions__row');
          if (!row) return { menuFound: false, armedLabel: '', buttons: [] };
          const r = row.getBoundingClientRect();
          row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.x + 20, clientY: r.y + 10 }));
          await new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res)));
          const item = Array.from(document.querySelectorAll('[role="menuitem"], .jamat-tab-menu button')).find((b) => /End session/i.test(b.textContent ?? ''));
          if (!item) return { menuFound: false, armedLabel: '', buttons: [] };
          item.click();
          await new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res)));
          const parent = document.querySelector('[data-session=${JSON.stringify(wt.sessionId)}]');
          const armedBtn = parent?.querySelector('button.jamat-sessions__action--armed');
          const buttons = Array.from(parent?.querySelectorAll('button.jamat-sessions__action') ?? []).map((b) => (b.textContent ?? '').trim());
          return {
            menuFound: true,
            armedLabel: (armedBtn?.textContent ?? '').trim(),
            buttons,
          };
        })()`)
        t.log(`Armed End session info: ${JSON.stringify(armedInfo)}`)
        const shot = await client.capture('T-WS-RMV-15-U')
        t.screenshot(shot)

        t.check('armed End session label says changed worktree is kept',
          armedInfo.armedLabel === 'End session (worktree kept)?' || /worktree kept/i.test(armedInfo.armedLabel),
          JSON.stringify(armedInfo))
      } finally {
        await client.close()
      }
    },
  },
  {
    id: 'T-WS-RMV-01-U',
    level: 'U',
    async run(t) {
      // FU; seed: T-WS-RMV-01-after-review kept at its wait with 3 unpublished files ->
      // Card: YOU · 3 files were not published: <paths> · Keep worktree; alt Remove worktree….
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'rmv01-u-seed', clock: () => clock.now() })
      await writeFile(join(harness.owner, 'b.txt'), 'b baseline\n', 'utf8')
      await writeFile(join(harness.owner, 'c.txt'), 'c baseline\n', 'utf8')
      await harness.repository.run(harness.owner, ['add', 'b.txt', 'c.txt'])
      await harness.repository.run(harness.owner, ['commit', '-m', '[Fixture] Add b.txt and c.txt'])
      await harness.repository.run(harness.owner, ['update'])

      const wt = await harness.createWorktree('wt-rmv01-u', { live: false })
      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()

      let injected = false
      const realChanges = harness.actions.leasedManager.changes.bind(harness.actions.leasedManager)
      harness.actions.leasedManager.changes = async (worktreePath) => {
        if (!injected && harness.lifecycle(wt.sessionId)?.step === 'disposing') {
          injected = true
          await writeFile(join(wt.worktreePath, 'b.txt'), 'b edited after review\n', 'utf8')
          await writeFile(join(wt.worktreePath, 'c.txt'), 'c edited after review\n', 'utf8')
          await writeFile(join(wt.worktreePath, 'late.txt'), 'late file after review\n', 'utf8')
        }
        return realChanges(worktreePath)
      }
      try {
        await harness.approveReview(wt.sessionId)
      } finally {
        harness.actions.leasedManager.changes = realChanges
      }
      t.check('seed reached unpublished-files wait with 3 files',
        harness.lifecycle(wt.sessionId)?.wait?.kind === 'removal-blocked'
        && (harness.lifecycle(wt.sessionId)?.execution?.unpublished?.paths.length ?? 0) === 3,
        JSON.stringify(harness.lifecycle(wt.sessionId)?.execution?.unpublished))

      const client = await WtClientHarness.launch({
        root: t.root,
        label: 'rmv01-ui',
        seed: StateSeed.fromHarness(harness),
      })
      try {
        await CardReader.openSession(client.cdp, wt.sessionId)
        const card = await CardReader.waitForCard(client.cdp, 'unpublished-files')
        t.log(`Card: ${JSON.stringify(card)}`)
        t.screenshot(await client.capture('T-WS-RMV-01-U'))

        const allPresses = [...(card.primary === null ? [] : [card.primary]), ...card.alternatives, ...card.more]
        t.check('card state is unpublished-files and who is YOU', card.state === 'unpublished-files' && card.who === 'YOU', JSON.stringify(card))
        t.check('happened says 3 files were not published naming b.txt, c.txt, late.txt',
          card.happened.includes('3 files were not published:')
          && card.happened.includes('b.txt')
          && card.happened.includes('c.txt')
          && card.happened.includes('late.txt'),
          card.happened)
        t.check('primary is Keep worktree', card.primary?.label === 'Keep worktree', JSON.stringify(card.primary))
        t.check('alternative is Remove worktree…',
          card.alternatives.some((p) => p.id === 'remove-worktree' && p.label === 'Remove worktree…'),
          JSON.stringify(card.alternatives))
        t.check('no Discard press offered', !allPresses.some((p) => p.id === 'discard' || /discard/i.test(p.label)), JSON.stringify(allPresses))
      } finally {
        await client.close()
      }
    },
  },
  {
    id: 'T-WS-RMV-05-U',
    level: 'U',
    async run(t) {
      // FU; three post-publish seeds: (1) partially-landed (F2 owner rejected), (2) update-pending (L7 shape), (3) removal-blocked by holder after publication.
      // Open More of each card -> No Discard worktree… on any card.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'rmv05-u-seed', clock: () => clock.now() })

      // Seed 1: partially-landed (F2 externals committed, owner pre-commit hook rejects).
      const frontRepo = await SvnFixtureRepository.create(join(t.root, 'rmv05u-front-repo'), harness.svn)
      const backRepo = await SvnFixtureRepository.create(join(t.root, 'rmv05u-back-repo'), harness.svn)
      for (const [label, repo] of [['front', frontRepo], ['back', backRepo]] as const) {
        const wc = join(t.root, `rmv05u-${label}-wc`)
        await repo.run(t.root, ['checkout', repo.url, wc])
        await writeFile(join(wc, `${label}.txt`), `${label} v1\n`, 'utf8')
        await repo.run(wc, ['add', `${label}.txt`])
        await repo.run(wc, ['commit', '-m', `[${label}] Seed ${label}`])
      }
      await harness.repository.run(harness.owner, ['propset', 'svn:externals', `${frontRepo.url} front\n${backRepo.url} back\n`, '.'])
      await harness.repository.run(harness.owner, ['commit', '-m', '[Fixture] Mount front and back'])
      await harness.repository.run(harness.owner, ['update'])

      const wtPartial = await harness.createWorktree('wt-rmv05-partial', { live: false, editA: 'owner edit\n' })
      await writeFile(join(wtPartial.worktreePath, 'front', 'front.txt'), 'front v2\n', 'utf8')
      await writeFile(join(wtPartial.worktreePath, 'back', 'back.txt'), 'back v2\n', 'utf8')
      const hooksDir = join(harness.repository.directory, 'hooks')
      await mkdir(hooksDir, { recursive: true })
      const hookPath = join(hooksDir, process.platform === 'win32' ? 'pre-commit.bat' : 'pre-commit')
      if (process.platform === 'win32')
        await writeFile(hookPath, '@echo Owner commit rejected 1>&2\r\n@exit /b 1\r\n', 'utf8')
      else {
        await writeFile(hookPath, '#!/bin/sh\necho "Owner commit rejected" >&2\nexit 1\n', 'utf8')
        await chmod(hookPath, 0o755)
      }
      await harness.actions.flow.start(wtPartial.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      await harness.approveReview(wtPartial.sessionId)
      t.check('seed 1 reached partially-landed', harness.lifecycle(wtPartial.sessionId)?.wait?.kind === 'partially-landed')

      // Seed 2: update-pending (L7 shape: retired worktree waiting on main-copy UPDATE).
      const wtUpdate = await harness.createWorktree('wt-rmv05-update', { live: false, editA: null })
      await harness.records.update(wtUpdate.sessionId, (rec) => ({
        ...rec,
        worktree: undefined,
        retiredWorktree: {
          worktreePath: wtUpdate.worktreePath,
          kind: 'svn',
          revisions: [`${harness.repository.url}:r2`],
          removedAt: clock.now(),
          ownerDir: harness.owner,
        },
        svnAction: {
          kind: 'update-main',
          actionId: 'rmv05-upd',
          stage: 'main-update',
          root: harness.owner,
          checks: [],
          checkCursor: 0,
          rootCursor: 0,
          rounds: { incoming: 0, outOfDate: 0, lock: 0 },
          evidence: [{ repository: harness.repository.url, revision: 2, label: 'receipt' }],
          requestedBy: 'window',
          startedAt: clock.now(),
        },
      }))

      // Seed 3: holder blocking removal after publication (`step: 'disposing'` so background removal retry does not delete the seed before CDP reads it).
      const wtBlocked = await harness.createWorktree('wt-rmv05-blocked', { live: false, editA: null })
      await harness.records.update(wtBlocked.sessionId, (rec) => ({
        ...rec,
        worktreeLifecycle: {
          version: 9,
          actionId: 'rmv05-blocked',
          phase: 'waiting',
          step: 'disposing',
          outOfDate: 0,
          journal: [],
          facts: { worker: { liveness: 'stopped', resumeFailures: 0 } },
          wait: { kind: 'removal-blocked', reason: 'node.exe (PID 4242) holds the worktree folder', at: clock.now() },
          publication: {
            revisions: [{ repository: harness.repository.url, revision: 2, label: 'receipt' }],
            verified: [],
            proofs: [],
            savedActions: ['rmv05-blocked'],
          },
          execution: {
            root: wtBlocked.worktreePath,
            checks: [],
            checkCursor: 0,
            rootCursor: 0,
            evidence: [{ repository: harness.repository.url, revision: 2, label: 'receipt' }],
            requestedBy: 'window',
            startedAt: clock.now(),
            removalHolders: [{ pid: 4242, name: 'node.exe', startedAt: clock.now() - 60_000, reasons: ['restart-manager'] }],
          },
        },
      }))

      const client = await WtClientHarness.launch({
        root: t.root,
        label: 'rmv05-ui',
        seed: StateSeed.fromHarness(harness),
      })
      try {
        const hasDiscard = (card: Awaited<ReturnType<typeof CardReader.read>>): boolean =>
          [...(card.primary === null ? [] : [card.primary]), ...card.alternatives, ...card.more]
            .some((press) => press.id === 'discard' || /discard/i.test(press.label))

        await CardReader.openSession(client.cdp, wtPartial.sessionId)
        const cardPartial = await CardReader.waitForCard(client.cdp, 'partially-landed')
        t.log(`RMV05 Card 1 (partially-landed): ${JSON.stringify(cardPartial)}`)
        t.screenshot(await client.capture('T-WS-RMV-05-U'))

        await CardReader.openSession(client.cdp, wtUpdate.sessionId)
        const cardUpdate = await CardReader.waitForCard(client.cdp, 'update-pending')
        t.log(`RMV05 Card 2 (update-pending): ${JSON.stringify(cardUpdate)}`)
        t.screenshot(await client.capture('T-WS-RMV-05-U', 'update'))

        await CardReader.openSession(client.cdp, wtBlocked.sessionId)
        const cardBlocked = await CardReader.waitForCard(client.cdp, 'removal-blocked')
        t.log(`RMV05 Card 3 (removal-blocked): ${JSON.stringify(cardBlocked)}`)
        t.screenshot(await client.capture('T-WS-RMV-05-U', 'blocked'))

        t.check('partially-landed card has Publish the rest, Remove worktree… in More, and no Discard',
          cardPartial.primary?.label === 'Publish the rest'
          && cardPartial.more.some((p) => p.id === 'remove-worktree')
          && !hasDiscard(cardPartial),
          JSON.stringify(cardPartial))
        t.check('update-pending card has no Discard',
          cardUpdate.state === 'update-pending' && !hasDiscard(cardUpdate),
          JSON.stringify(cardUpdate))
        t.check('removal-blocked card after publication has no Discard',
          cardBlocked.state === 'removal-blocked' && !hasDiscard(cardBlocked),
          JSON.stringify(cardBlocked))
      } finally {
        await client.close()
      }
    },
  },
]
