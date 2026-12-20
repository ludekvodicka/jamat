import { existsSync } from 'node:fs'
import { readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { LandedRows } from '../../../lib-orchestrator/worktrees/worktreeLanding.js'
import { WorktreeStateCards } from '../../../lib-orchestrator/worktrees/worktreeViews.js'
import { FakeClock, SvnFixtureRepository, WtScenarioHarness } from '../../smoke/svnWorktreeHarness.js'
import type { WtScenarioTest } from '../wtScenarioRegistry.js'
import { SvnServeInstance } from './svnServe.js'

export const extTests: readonly WtScenarioTest[] = [
  {
    id: 'T-WS-EXT-01',
    level: 'H',
    async run(t) {
      // F3; WT edits a pinned external -> wait pinned-external naming mount & pin; confirmed drop saves, reverts, continues Finish without moving pin.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'ext01', clock: () => clock.now() })
      const front = await harness.addFloatingExternal('front', 'front-repo', 'front.txt')
      const originalFront = await readFile(join(harness.owner, 'front', 'front.txt'), 'utf8')

      // Pin `front` at r1 in the owner repository (F3).
      const pinDef = `-r 1 ${front.repo.url} front\n`
      await harness.repository.run(harness.owner, ['propset', 'svn:externals', '--', pinDef, '.'])
      await harness.repository.run(harness.owner, ['commit', '-m', '[Fixture] Pin front at r1'])
      await harness.repository.run(harness.owner, ['update'])

      const wt = await harness.createWorktree('wt-ext01', { live: false, editA: 'line 1\nowner change for ext01\n' })
      await writeFile(join(wt.worktreePath, 'front', 'front.txt'), 'pinned external edited bytes\n', 'utf8')
      await writeFile(join(wt.worktreePath, 'front', 'extra.txt'), 'unversioned external bytes\n', 'utf8')

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()

      const waited = harness.lifecycle(wt.sessionId)
      const card = WorktreeStateCards.of({ title: 'ext01', lifecycle: waited })
      t.log(`EXT-01 waited=${JSON.stringify({ phase: waited?.phase, step: waited?.step, wait: waited?.wait, pinnedExternal: waited?.execution?.pinnedExternal })}`)

      t.check('wait is pinned-external (not svn-failed) naming mount front and pin r1',
        waited?.phase === 'waiting'
        && waited.wait?.kind === 'pinned-external'
        && waited.wait.reason === 'front is pinned at r1 and has your edits'
        && waited.execution?.pinnedExternal?.mount === 'front'
        && waited.execution.pinnedExternal.pinRevision === 1
        && waited.execution.pinnedExternal.paths.includes('front/front.txt')
        && waited.execution.pinnedExternal.paths.includes('front/extra.txt'),
        JSON.stringify({ wait: waited?.wait, pinnedExternal: waited?.execution?.pinnedExternal }))

      const dropPress = card?.more.find((press) => press.id === 'drop-external-edits')
      t.check('card has primary Open in VS Code, alt Recheck files & Back to work, More Drop external edits… listing files',
        card?.state === 'pinned-external'
        && card.who === 'you'
        && card.happened === 'front is pinned at r1 and has your edits'
        && card.primary?.id === 'open-in-vscode'
        && card.primary.label === 'Open in VS Code'
        && card.alternatives.some((press) => press.id === 'refresh-preparation' && press.label === 'Recheck files')
        && card.alternatives.some((press) => press.id === 'back-to-work' && press.label === 'Back to work')
        && dropPress?.label === 'Drop external edits…'
        && dropPress.external === 'front'
        && (dropPress.confirm?.includes('front/front.txt') ?? false)
        && (dropPress.confirm?.includes('front/extra.txt') ?? false),
        JSON.stringify(card))

      const actionId = waited?.actionId
      t.check('actionId recorded before drop', actionId !== null && actionId !== undefined, String(actionId))
      if (actionId === null || actionId === undefined) return

      const dropped = await harness.actions.flow.start(wt.sessionId, {
        choice: 'commit',
        dropExternalEdits: 'front',
        requestedBy: 'window',
      })
      await harness.actions.settled()
      const afterDrop = harness.lifecycle(wt.sessionId)
      t.log(`EXT-01 afterDrop=${JSON.stringify({ ok: dropped.ok, phase: afterDrop?.phase, step: afterDrop?.step, wait: afterDrop?.wait, selection: afterDrop?.review?.selection })}`)

      // Verify dropped edits were saved before reverting.
      const savedRoot = harness.actions.results.savedDirectoryOf(actionId)
      const savedDirs = existsSync(savedRoot) ? (await readdir(savedRoot)).filter((name) => name.startsWith('dropped-external-')) : []
      const savedDir = savedDirs.length > 0 ? join(savedRoot, savedDirs[0]!) : null
      const savedFront = savedDir !== null && existsSync(join(savedDir, 'files', 'front.txt'))
        ? await readFile(join(savedDir, 'files', 'front.txt'), 'utf8')
        : null
      const savedExtra = savedDir !== null && existsSync(join(savedDir, 'files', 'extra.txt'))
        ? await readFile(join(savedDir, 'files', 'extra.txt'), 'utf8')
        : null
      t.check('dropped external edits were saved on disk before reverting',
        savedFront === 'pinned external edited bytes\n' && savedExtra === 'unversioned external bytes\n',
        JSON.stringify({ savedDirs, savedFront, savedExtra }))

      // Verify worktree external was reverted cleanly and Finish reached reviewing with owner's change only.
      const wtFrontAfter = await readFile(join(wt.worktreePath, 'front', 'front.txt'), 'utf8')
      const wtExtraExists = existsSync(join(wt.worktreePath, 'front', 'extra.txt'))
      t.check('external edits reverted in worktree and Finish continued to reviewing',
        dropped.ok
        && wtFrontAfter === originalFront
        && !wtExtraExists
        && afterDrop?.step === 'reviewing'
        && afterDrop.wait === undefined
        && afterDrop.review !== undefined
        && afterDrop.review.selection.includes('a.txt')
        && !afterDrop.review.selection.some((path) => path.startsWith('front/')),
        JSON.stringify({ dropped, wtFrontAfter, wtExtraExists, step: afterDrop?.step, selection: afterDrop?.review?.selection }))

      // Complete Finish and verify the owner change published while the pin never moved.
      await harness.approveReview(wt.sessionId, { message: '[Fixture] Publish owner after dropping pinned external edits' })
      const externalsAfter = (await harness.repository.run(harness.owner, ['propget', 'svn:externals', '.'])).trim()
      const frontHead = Number((await front.repo.run(harness.owner, ['info', '--show-item', 'revision', front.repo.url])).trim())
      t.check('pin stays unchanged at r1 and pinned external repository received no commit',
        externalsAfter.includes('-r 1') && externalsAfter.includes('front') && frontHead === 1,
        JSON.stringify({ externalsAfter, frontHead }))
    },
  },
  {
    id: 'T-WS-EXT-09',
    level: 'H',
    async run(t) {
      // Two owners sharing external `front`; two WTs change the same file of `front` -> second `front` commit follows NF20 for the external only.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const h1 = await WtScenarioHarness.open(t.root, { name: 'ext09-owner1', clock: () => clock.now() })
      const h2 = await WtScenarioHarness.open(t.root, { name: 'ext09-owner2', clock: () => clock.now() })

      // Shared floating external repository `front` with 5-line file so line 1 and line 5 merge cleanly.
      const frontRepoDir = join(t.root, 'shared-front-repo')
      const frontRepo = await SvnFixtureRepository.create(frontRepoDir, h1.svn)
      const frontWc = join(t.root, 'shared-front-wc')
      await frontRepo.run(t.root, ['checkout', frontRepo.url, frontWc])
      await writeFile(join(frontWc, 'external.txt'), 'line 1\nline 2\nline 3\nline 4\nline 5\n', 'utf8')
      await frontRepo.run(frontWc, ['add', 'external.txt'])
      await frontRepo.run(frontWc, ['commit', '-m', '[front] Seed shared external'])
      await frontRepo.run(frontWc, ['update'])

      // Mount `front` on both owners.
      for (const h of [h1, h2]) {
        await h.repository.run(h.owner, ['propset', 'svn:externals', `${frontRepo.url} front\n`, '.'])
        await h.repository.run(h.owner, ['commit', '-m', '[Fixture] Mount shared front'])
        await h.repository.run(h.owner, ['update'])
      }

      const wt1 = await h1.createWorktree('wt-ext09-1', { live: false, editA: null })
      const wt2 = await h2.createWorktree('wt-ext09-2', { live: false, editA: 'line 1\nowner2 edit\n' })
      await writeFile(join(wt1.worktreePath, 'front', 'external.txt'), 'line 1 wt1\nline 2\nline 3\nline 4\nline 5\n', 'utf8')
      await writeFile(join(wt2.worktreePath, 'front', 'external.txt'), 'line 1\nline 2\nline 3\nline 4\nline 5 wt2\n', 'utf8')

      const owner2HeadBefore = Number((await h2.repository.run(h2.owner, ['info', '--show-item', 'revision', h2.repository.url])).trim())
      await h2.actions.flow.start(wt2.sessionId, { choice: 'commit', requestedBy: 'window' })
      await h2.actions.settled()
      t.check('WT2 reached reviewing with shared front and owner2 changes', h2.lifecycle(wt2.sessionId)?.step === 'reviewing')

      // Just before WT2 commits `front`, WT1 publishes its change to `front`.
      let wt1Published = false
      h2.actions.beforePublication = async (cwd) => {
        if (wt1Published || !cwd.endsWith('front')) return
        wt1Published = true
        const res = await h1.actions.finish(wt1.sessionId, { message: '[front] WT1 publishes external change' })
        if (res.outcome?.result !== 'committed') throw new Error(`WT1 publish failed: ${JSON.stringify(res)}`)
      }

      await h2.approveReview(wt2.sessionId)
      const state = h2.lifecycle(wt2.sessionId)
      const owner2HeadAfter = Number((await h2.repository.run(h2.owner, ['info', '--show-item', 'revision', h2.repository.url])).trim())
      const frontHead = Number((await frontRepo.run(frontWc, ['info', '--show-item', 'revision', frontRepo.url])).trim())
      t.log(`EXT-09 state=${JSON.stringify({ phase: state?.phase, step: state?.step, outOfDate: state?.outOfDate, wait: state?.wait })} owner2Head=${owner2HeadAfter} frontHead=${frontHead}`)

      t.check('WT1 published front (r2) while owner2 stayed untouched',
        wt1Published && frontHead === 2 && owner2HeadAfter === owner2HeadBefore,
        JSON.stringify({ wt1Published, frontHead, owner2HeadBefore, owner2HeadAfter }))
      t.check('WT2 ran NF20 rebase on front only and invalidated approval naming front/external.txt',
        state?.outOfDate === 1
        && state.approvedAt === undefined
        && state.phase === 'waiting'
        && state.step === 'reviewing'
        && state.wait?.kind === 'review'
        && state.wait.reason.includes('base changed, these files differ: front/external.txt'),
        JSON.stringify({ outOfDate: state?.outOfDate, approvedAt: state?.approvedAt, wait: state?.wait }))
    },
  },
  {
    id: 'T-WS-EXT-08',
    level: 'H',
    async run(t) {
      // F2 with `back` on a stopped svnserve while owner and `front` are up -> Finish stops with network wait naming back URL; nothing published.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'ext08', clock: () => clock.now() })
      const frontRepo = await SvnFixtureRepository.create(join(harness.root, 'front-repo'), harness.svn)
      const backRepoDir = join(harness.root, 'back-repo')
      const backRepo = await SvnFixtureRepository.create(backRepoDir, harness.svn)
      const backServer = await SvnServeInstance.create(backRepoDir)
      try {
        const frontWc = join(harness.root, 'front-wc')
        await frontRepo.run(harness.root, ['checkout', frontRepo.url, frontWc])
        await writeFile(join(frontWc, 'front.txt'), 'front v1\n', 'utf8')
        await frontRepo.run(frontWc, ['add', 'front.txt'])
        await frontRepo.run(frontWc, ['commit', '-m', '[front] Seed front'])

        const backWc = join(harness.root, 'back-wc')
        await backRepo.run(harness.root, ['checkout', backServer.url, backWc])
        await writeFile(join(backWc, 'back.txt'), 'back v1\n', 'utf8')
        await backRepo.run(backWc, ['add', 'back.txt'])
        await backRepo.run(backWc, ['commit', '-m', '[back] Seed back'])

        await harness.repository.run(harness.owner, ['propset', 'svn:externals', `${frontRepo.url} front\n${backServer.url} back\n`, '.'])
        await harness.repository.run(harness.owner, ['commit', '-m', '[Fixture] Mount front and back'])
        await harness.repository.run(harness.owner, ['update'])

        const wt = await harness.createWorktree('wt-ext08', { live: false, editA: 'owner edit\n' })
        await writeFile(join(wt.worktreePath, 'front', 'front.txt'), 'front edit\n', 'utf8')
        await writeFile(join(wt.worktreePath, 'back', 'back.txt'), 'back edit\n', 'utf8')

        const ownerHeadBefore = Number((await harness.repository.run(harness.owner, ['info', '--show-item', 'revision', harness.repository.url])).trim())
        const frontHeadBefore = Number((await frontRepo.run(frontWc, ['info', '--show-item', 'revision', frontRepo.url])).trim())

        await backServer.stop()
        await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
        await harness.actions.settled()

        const state = harness.lifecycle(wt.sessionId)
        const card = WorktreeStateCards.of({ title: 'ext08', lifecycle: state })
        const ownerHeadAfter = Number((await harness.repository.run(harness.owner, ['info', '--show-item', 'revision', harness.repository.url])).trim())
        const frontHeadAfter = Number((await frontRepo.run(frontWc, ['info', '--show-item', 'revision', frontRepo.url])).trim())
        t.log(`EXT-08 wait=${JSON.stringify(state?.wait)} card=${JSON.stringify({ happened: card?.happened, primary: card?.primary })}`)

        t.check('network wait names the stopped back external URL',
          state?.wait?.kind === 'svn-failed'
          && state.wait.failure?.class === 'network'
          && state.wait.failure.url === backServer.url,
          JSON.stringify(state?.wait))
        t.check('card names Cannot reach <back url> with Retry',
          card !== null && card.happened.includes(`Cannot reach ${backServer.url}`) && card.primary?.label === 'Retry',
          JSON.stringify({ happened: card?.happened, primary: card?.primary }))
        t.check('nothing published to owner or front while back is down',
          ownerHeadAfter === ownerHeadBefore && frontHeadAfter === frontHeadBefore,
          JSON.stringify({ ownerHeadBefore, ownerHeadAfter, frontHeadBefore, frontHeadAfter }))
      } finally {
        await backServer.stop()
      }
    },
  },
  {
    id: 'T-WS-EXT-02',
    level: 'H',
    async run(t) {
      // F3; main copy pins `front` older than the published revision -> proof names the pin; Accept as landed offered; never a silent false forever.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'ext02', clock: () => clock.now() })
      const front = await harness.addFloatingExternal('front', 'front-repo', 'front.txt')
      const wt = await harness.createWorktree('wt-ext02', { live: false, editA: null })
      await writeFile(join(wt.worktreePath, 'front', 'front.txt'), 'front r2 edit\n', 'utf8')

      // Pin `front` at r1 in the main copy before Finish publishes r2 of `front`.
      await harness.repository.run(harness.owner, ['propset', 'svn:externals', '--', `-r 1 ${front.repo.url} front\n`, '.'])
      await harness.repository.run(harness.owner, ['update'])

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      await harness.approveReview(wt.sessionId, { message: '[front] Publish r2 while main copy pins r1' })

      const record = harness.record(wt.sessionId)
      const landing = record === null ? null : LandedRows.landingOf(record)
      t.check('worktree published front r2 and produced a landed row', landing !== null)
      if (landing === null || record === null) return

      harness.actions.landedRows.markStale(landing.mainCopy)
      const holds = await harness.actions.landedRows.holds(landing.mainCopy, landing.landed)
      const info = harness.actions.landedRows.infoOf(landing.mainCopy, landing.landed)
      const card = WorktreeStateCards.of({
        title: record.title,
        landing: info,
        landedRevisions: landing.landed.map((entry) => `r${entry.revision}`),
      })
      t.log(`EXT-02 holds=${String(holds)} info=${JSON.stringify(info)} card=${JSON.stringify(card)}`)

      t.check('proof names the pin on front (r1 vs published r2) instead of silent false',
        holds === false
        && info.pin !== undefined
        && info.pin.mount === 'front'
        && info.pin.pinned === 1
        && info.pin.published === 2,
        JSON.stringify({ holds, info }))
      t.check('card names the pin and offers Accept as landed',
        card?.state === 'landing-blocked'
        && card.happened.includes('front is pinned at r1')
        && card.alternatives.some((press) => press.id === 'accept-landed' && press.label === 'Accept as landed'),
        JSON.stringify(card))
    },
  },
]
