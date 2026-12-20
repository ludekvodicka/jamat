import { existsSync } from 'node:fs'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { FinishProjection } from '../../../lib-orchestrator/worktrees/worktreeFinish.js'
import { LandedRows } from '../../../lib-orchestrator/worktrees/worktreeLanding.js'
import { WorktreeResultsStore } from '../../../lib-orchestrator/worktrees/worktreeResults.js'
import { WorktreeStateCards } from '../../../lib-orchestrator/worktrees/worktreeViews.js'
import { FakeClock, WtScenarioHarness } from '../../smoke/svnWorktreeHarness.js'
import type { WtScenarioContext, WtScenarioTest } from '../wtScenarioRegistry.js'
import { AgentModes } from './agentModes.js'
import { StepHold } from './stepHold.js'

async function runLeftoverDeleteScenario(t: WtScenarioContext, mode: 'file' | 'dir'): Promise<void> {
  const clock = new FakeClock(Date.UTC(2026, 11, 16))
  const harness = await WtScenarioHarness.open(t.root, {
    backupExcludes: ['**/.aidocs/temp'],
    clock: () => clock.now(),
  })

  // Fixture F6: tracked X/ in SVN; WT deletes X/; main copy keeps unversioned X/notes.txt (not excluded).
  await mkdir(join(harness.owner, 'X'), { recursive: true })
  await writeFile(join(harness.owner, 'X', 'tracked.txt'), 'tracked\n', 'utf8')
  await harness.repository.run(harness.owner, ['add', 'X'])
  await harness.repository.run(harness.owner, ['commit', '-m', '[Fixture] Add X'])
  await harness.repository.run(harness.owner, ['update'])
  await harness.repository.run(harness.other, ['update'])

  const wt = await harness.createWorktree(`wt-lnd03-${mode}`, { live: true, editA: null })
  await harness.repository.run(wt.worktreePath, ['delete', 'X'])
  await writeFile(join(harness.owner, 'X', 'notes.txt'), 'unexcluded note\n', 'utf8')

  await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
  await harness.actions.settled()
  await harness.approveReview(wt.sessionId)

  const record = harness.record(wt.sessionId)
  const landing = record === null ? null : LandedRows.landingOf(record)
  t.check('worktree published and produced a landed row',
    record?.worktreeOutcome?.result === 'committed' && landing !== null,
    JSON.stringify({ outcome: record?.worktreeOutcome?.result, landing }))
  if (landing === null) return

  // Initial holds proof: X/notes.txt blocks proving the deleted directory X as landed.
  const firstClaim = harness.actions.landedRows.claimHolds(harness.owner)
  const firstHolds = await harness.actions.landedRows.holds(harness.owner, landing.landed)
  const infoBefore = harness.actions.landedRows.infoOf(harness.owner, landing.landed)
  t.check('row proven false while X/notes.txt exists',
    firstClaim && firstHolds === false && infoBefore.local?.path === 'X' && infoBefore.local.blocker === 'X/notes.txt',
    JSON.stringify({ firstClaim, firstHolds, local: infoBefore.local }))

  // Idle check (I14): advance 10 s with X/notes.txt still present -> zero svn processes spawned.
  harness.resetSvnCalls()
  clock.advance(LandedRows.holdsRefreshMillisecondsConst)
  const idleClaim = harness.actions.landedRows.claimHolds(harness.owner)
  const idleHolds = await harness.actions.landedRows.holds(harness.owner, landing.landed)
  t.check('idle re-check stays false with zero svn processes (I14)',
    idleClaim && idleHolds === false && harness.totalSvnCalls() === 0,
    JSON.stringify({ idleClaim, idleHolds, totalSvn: harness.totalSvnCalls() }))

  // Person deletes the blocking entry (file or whole directory).
  if (mode === 'file') await rm(join(harness.owner, 'X', 'notes.txt'), { force: true })
  else if (mode === 'dir') await rm(join(harness.owner, 'X'), { recursive: true, force: true })
  else throw new Error(`Unknown delete mode: ${JSON.stringify(mode satisfies never)}`)

  // Before 10 s elapse, claimHolds refuses a second proof.
  clock.advance(LandedRows.holdsRefreshMillisecondsConst - 1_000)
  t.check('no re-proof before 10 s on fake clock', harness.actions.landedRows.claimHolds(harness.owner) === false)

  // At 10 s, holds proves true with no svn write.
  clock.advance(1_000)
  const dueClaim = harness.actions.landedRows.claimHolds(harness.owner)
  const proven = await harness.actions.landedRows.holds(harness.owner, landing.landed)
  t.check('proven true after 10 s with no svn write',
    dueClaim && proven === true
    && harness.svnCalls('update') === 0
    && harness.svnCalls('commit') === 0
    && harness.svnCalls('revert') === 0,
    JSON.stringify({ dueClaim, proven, updates: harness.svnCalls('update'), commits: harness.svnCalls('commit'), reverts: harness.svnCalls('revert') }))
}

export const lndTests: readonly WtScenarioTest[] = [
  {
    id: 'T-WS-LND-03-delete-file',
    level: 'H',
    run: (t) => runLeftoverDeleteScenario(t, 'file'),
  },
  {
    id: 'T-WS-LND-03-delete-dir',
    level: 'H',
    run: (t) => runLeftoverDeleteScenario(t, 'dir'),
  },
  {
    id: 'T-WS-LND-08',
    level: 'H',
    async run(t) {
      // F1; UPDATE held with step-hold -> reading results reports mainUpdating=true and no LANDED yet.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'lnd08', clock: () => clock.now() })
      const wt = await harness.createWorktree('wt-lnd08', { live: false })

      const gate = await StepHold.create(t.root, 'lnd08-update')
      let observedDuringUpdate: { mainUpdating: boolean; landedAt: number | undefined; stage: string | undefined } | null = null
      harness.actions.beforeUpdateMain = async (cwd) => {
        if (cwd.toLowerCase() !== harness.owner.toLowerCase()) return
        const rec = harness.record(wt.sessionId)
        const results = harness.actions.results.list({ sessionId: wt.sessionId })
        const rawRecord = results[0]
        if (rec !== null && rawRecord !== undefined) {
          const action = FinishProjection.action(rec)
          observedDuringUpdate = {
            mainUpdating: WorktreeResultsStore.mainUpdatingOf(rawRecord, action),
            landedAt: rawRecord.landedAt,
            stage: action?.stage,
          }
        }
        await gate.release()
      }

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      await harness.approveReview(wt.sessionId)

      const during = observedDuringUpdate as { mainUpdating: boolean; landedAt: number | undefined; stage: string | undefined } | null
      t.check('during held UPDATE, mainUpdating is true and LANDED is not reported yet',
        during !== null && during.mainUpdating === true && during.landedAt === undefined,
        JSON.stringify(during))

      const afterRec = harness.record(wt.sessionId)
      const afterRaw = harness.actions.results.list({ sessionId: wt.sessionId })[0]
      const mainUpdatingAfter = afterRaw !== undefined && afterRec !== null
        ? WorktreeResultsStore.mainUpdatingOf(afterRaw, FinishProjection.action(afterRec))
        : null
      t.check('after UPDATE completes, mainUpdating is false',
        mainUpdatingAfter === false,
        JSON.stringify({ mainUpdatingAfter, svnAction: afterRec?.svnAction }))
    },
  },
  {
    id: 'T-WS-LND-09',
    level: 'H',
    async run(t) {
      // F1 landed; person edits the landed file in the main copy -> prove -> still landed.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'lnd09', clock: () => clock.now() })
      const wt = await harness.createWorktree('wt-lnd09', { live: false })

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      await harness.approveReview(wt.sessionId)

      const record = harness.record(wt.sessionId)
      const landing = record === null ? null : LandedRows.landingOf(record)
      t.check('F1 published and landed', landing !== null)
      if (landing === null) return

      const holdsBefore = await harness.actions.landedRows.holds(landing.mainCopy, landing.landed)
      t.check('proven landed initially', holdsBefore === true)

      // Person edits the landed file locally on top of the revision.
      await writeFile(join(harness.owner, 'a.txt'), 'line 1\nworker edit\nperson follow-up edit\n', 'utf8')
      harness.actions.landedRows.markStale(landing.mainCopy)
      const holdsAfter = await harness.actions.landedRows.holds(landing.mainCopy, landing.landed)
      t.check('still proven landed after local edit in main copy', holdsAfter === true, JSON.stringify({ holdsAfter }))
    },
  },
  {
    id: 'T-WS-LND-10',
    level: 'H',
    async run(t) {
      // F1 landed; svn update -r <older> in main copy -> not proven ("still at rM"); lands again after UPDATE.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'lnd10', clock: () => clock.now() })
      const wt = await harness.createWorktree('wt-lnd10', { live: false })

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      await harness.approveReview(wt.sessionId)

      const record = harness.record(wt.sessionId)
      const landing = record === null ? null : LandedRows.landingOf(record)
      t.check('F1 published and landed', landing !== null)
      if (landing === null) return

      // Roll main copy back to r1.
      await harness.repository.run(harness.owner, ['update', '-r', '1'])
      harness.actions.landedRows.markStale(landing.mainCopy)
      const holdsOlder = await harness.actions.landedRows.holds(landing.mainCopy, landing.landed)
      const infoOlder = harness.actions.landedRows.infoOf(landing.mainCopy, landing.landed)
      t.check('after svn update -r 1, landing is not proven and names still at r1',
        holdsOlder === false && (infoOlder.reason?.includes('still at r1') ?? false),
        JSON.stringify({ holdsOlder, reason: infoOlder.reason }))

      // Run Update main copy -> lands again.
      const updated = await harness.actions.update.startUpdate(wt.sessionId, harness.owner, 'window')
      await harness.actions.settled()
      harness.actions.landedRows.markStale(landing.mainCopy)
      const holdsAfter = await harness.actions.landedRows.holds(landing.mainCopy, landing.landed)
      t.check('Update main copy brings revision back in and proves landed again',
        updated.ok && holdsAfter === true,
        JSON.stringify({ updated, holdsAfter }))
    },
  },
  {
    id: 'T-WS-LND-15',
    level: 'H',
    async run(t) {
      // NF27 (WS-LND-15, #54): published-with-differences -> restore WT to published bytes ->
      // approve empty corrective review -> original receipt verified; result committed; no second commit.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'lnd15', clock: () => clock.now() })
      const publishedBytes = 'line 1\npublished version\n'
      const wt = await harness.createWorktree('wt-lnd15', { live: false, editA: publishedBytes })

      // Tamper with a.txt right after commit returns 0, before VerifyStep runs -> published-with-differences.
      let tampered = false
      harness.actions.afterPublication = async () => {
        if (tampered) return
        tampered = true
        await writeFile(join(wt.worktreePath, 'a.txt'), 'line 1\npost-commit tamper\n', 'utf8')
      }

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      await harness.approveReview(wt.sessionId, { message: '[Fixture] Publish a.txt' })

      const afterFirst = harness.lifecycle(wt.sessionId)
      t.check('post-commit tamper stops at published-with-differences after 1 commit',
        afterFirst?.wait?.kind === 'published-with-differences' && harness.actions.opened.length === 1,
        JSON.stringify({ wait: afterFirst?.wait, opened: harness.actions.opened.length }))

      // Restore the worktree to the exact published bytes and open corrective review.
      await writeFile(join(wt.worktreePath, 'a.txt'), publishedBytes, 'utf8')
      const correction = await harness.actions.flow.start(wt.sessionId, {
        choice: 'commit',
        requestedBy: 'window',
        reviewCorrection: true,
      })
      await harness.actions.settled()
      const atReview = harness.lifecycle(wt.sessionId)
      t.check('empty corrective review opens for explicit person approval without auto-approving',
        correction.ok && atReview?.step === 'reviewing' && atReview.review?.selection.length === 0,
        JSON.stringify({ correction, step: atReview?.step, selection: atReview?.review?.selection }))

      // Approve the empty corrective review -> original receipt verified against restored bytes, no second commit.
      const approved = await harness.approveReview(wt.sessionId, { selection: [], message: '' })
      const finalRecord = harness.record(wt.sessionId)
      const finalLifecycle = finalRecord?.worktreeLifecycle
      const results = harness.actions.results.list({ sessionId: wt.sessionId })
      const headInfo = await harness.repository.run(harness.other, ['info', '--show-item', 'revision', harness.repository.url])
      t.check('original receipt verified, result becomes committed, worktree removed, and no second commit ran',
        approved.ok
        && harness.actions.opened.length === 1
        && Number(headInfo.trim()) === 2
        && finalLifecycle?.phase === 'landed'
        && (finalLifecycle.publication?.verified.some((entry) => entry.revision === 2 && (entry.paths?.includes('/a.txt') ?? false)) ?? false)
        && finalRecord?.worktreeOutcome?.result === 'committed'
        && results.some((row) => row.result === 'committed' && row.revisions.some((rev) => rev.revision === 2))
        && !existsSync(wt.worktreePath),
        JSON.stringify({
          approved,
          opened: harness.actions.opened.length,
          head: headInfo.trim(),
          phase: finalLifecycle?.phase,
          verified: finalLifecycle?.publication?.verified,
          outcome: finalRecord?.worktreeOutcome?.result,
          results: results.map((r) => ({ id: r.actionId, result: r.result, revisions: r.revisions })),
          exists: existsSync(wt.worktreePath),
        }))
    },
  },
  {
    id: 'T-WS-LND-11',
    level: 'H',
    async run(t) {
      // I2 fixture; UPDATE resolver keeps mine on a landed path -> landed per definition; card says the person's version was kept.
      AgentModes.record(t, 'keep-mine')
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'lnd11', clock: () => clock.now() })
      const mainCopyVersion = 'line 1\nmain copy kept version\n'
      const wt = await harness.createWorktree('wt-lnd11', { live: false, editA: 'line 1\nworktree published version\n' })
      await harness.addMainCopyOverlap('a.txt', mainCopyVersion)

      harness.actions.resolve = async (cwd) => {
        await writeFile(join(cwd, 'a.txt'), mainCopyVersion, 'utf8')
      }

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      await harness.approveReview(wt.sessionId, { message: '[Fixture] Publish a.txt (LND-11)' })

      const record = harness.record(wt.sessionId)
      const landing = record === null ? null : LandedRows.landingOf(record)
      t.check('worktree published and main-copy UPDATE recorded keptMine for a.txt',
        record?.worktreeOutcome?.result === 'committed'
        && landing !== null
        && (record.retiredWorktree?.keptMine?.includes('a.txt') ?? false)
        && (record.worktreeOutcome.keptMine?.includes('a.txt') ?? false),
        JSON.stringify({ outcome: record?.worktreeOutcome, retired: record?.retiredWorktree }))
      if (landing === null) return

      const holds = await harness.actions.landedRows.holds(landing.mainCopy, landing.landed, { keptMine: record?.retiredWorktree?.keptMine })
      const info = harness.actions.landedRows.infoOf(landing.mainCopy, landing.landed)
      const card = WorktreeStateCards.of({
        title: record?.title ?? 'wt-lnd11',
        landing: info,
        outcome: record?.worktreeOutcome,
        landedRevisions: landing.landed.map((entry) => `r${entry.revision}`),
      })
      t.log(`LND-11 holds=${String(holds)} info=${JSON.stringify(info)} card=${JSON.stringify(card)}`)

      t.check('proof holds with keptMine=["a.txt"]',
        holds === true && (info.keptMine?.includes('a.txt') ?? false),
        JSON.stringify({ holds, info }))
      t.check('card says the person version of a.txt was kept in the main copy',
        card !== null && card.happened.includes('your version of a.txt kept in the main copy'),
        JSON.stringify(card))
    },
  },
  {
    id: 'T-WS-LND-12',
    level: 'H',
    async run(t) {
      // F6; remainder holds X/notes.txt; row proven false -> Accept as landed -> result "published, not proven in the main copy"; row removed; result kept.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, {
        name: 'lnd12',
        backupExcludes: ['**/.aidocs/temp'],
        clock: () => clock.now(),
      })

      await mkdir(join(harness.owner, 'X'), { recursive: true })
      await writeFile(join(harness.owner, 'X', 'tracked.txt'), 'tracked\n', 'utf8')
      await harness.repository.run(harness.owner, ['add', 'X'])
      await harness.repository.run(harness.owner, ['commit', '-m', '[Fixture] Add X (LND-12)'])
      await harness.repository.run(harness.owner, ['update'])
      await harness.repository.run(harness.other, ['update'])

      const wt = await harness.createWorktree('wt-lnd12', { live: false, editA: null })
      await harness.repository.run(wt.worktreePath, ['delete', 'X'])
      await writeFile(join(harness.owner, 'X', 'notes.txt'), 'unexcluded note\n', 'utf8')

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      await harness.approveReview(wt.sessionId, { message: '[Fixture] Delete X (LND-12)' })

      const record = harness.record(wt.sessionId)
      const landing = record === null ? null : LandedRows.landingOf(record)
      t.check('worktree published and produced a landed row', landing !== null)
      if (landing === null || record === null) return

      const holds = await harness.actions.landedRows.holds(landing.mainCopy, landing.landed)
      const info = harness.actions.landedRows.infoOf(landing.mainCopy, landing.landed)
      const card = WorktreeStateCards.of({
        title: record.title,
        landing: info,
        landedRevisions: landing.landed.map((entry) => `r${entry.revision}`),
      })
      t.check('row proven false with Accept as landed offered',
        holds === false
        && card?.state === 'landing-blocked'
        && card.alternatives.some((press) => press.id === 'accept-landed' && press.label === 'Accept as landed'),
        JSON.stringify({ holds, info, card }))

      // Accept as landed: record "published, not proven in the main copy", remove session row, keep result.
      await harness.actions.results.acceptLanded(wt.sessionId, {
        title: record.title,
        worktreePath: record.retiredWorktree!.worktreePath,
        mainCopy: landing.mainCopy,
        directoryId: null,
        revisions: landing.landed,
      })
      await harness.records.remove(wt.sessionId)
      const acceptedResults = harness.actions.results.list({ sessionId: wt.sessionId })
      const acceptedDto = acceptedResults[0] === undefined ? null : WorktreeResultsStore.dtoOf(acceptedResults[0])
      t.log(`LND-12 acceptedDto=${JSON.stringify(acceptedDto)}`)

      t.check('row removed while durable result is kept with landing=accepted and "published, not proven in the main copy"',
        harness.record(wt.sessionId) === null
        && acceptedResults.length === 1
        && acceptedDto !== null
        && acceptedDto.landing === 'accepted'
        && acceptedDto.lines.some((line) => line.includes('published, not proven in the main copy'))
        && existsSync(join(harness.owner, 'X', 'notes.txt')),
        JSON.stringify({ record: harness.record(wt.sessionId), acceptedDto }))
    },
  },
  {
    id: 'T-WS-LND-13',
    level: 'H',
    async run(t) {
      // F1; main copy sets landed directory to --depth empty -> proof names the sparse path; Accept as landed offered.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'lnd13', clock: () => clock.now() })

      await mkdir(join(harness.owner, 'sparse'), { recursive: true })
      await writeFile(join(harness.owner, 'sparse', 'x.txt'), 'v1\n', 'utf8')
      await harness.repository.run(harness.owner, ['add', 'sparse'])
      await harness.repository.run(harness.owner, ['commit', '-m', '[Fixture] Add sparse/x.txt (LND-13)'])
      await harness.repository.run(harness.owner, ['update'])
      await harness.repository.run(harness.other, ['update'])

      const wt = await harness.createWorktree('wt-lnd13', { live: false, editA: null })
      await writeFile(join(wt.worktreePath, 'sparse', 'x.txt'), 'v2 from worktree\n', 'utf8')

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      await harness.approveReview(wt.sessionId, { message: '[Fixture] Update sparse/x.txt (LND-13)' })

      const record = harness.record(wt.sessionId)
      const landing = record === null ? null : LandedRows.landingOf(record)
      t.check('worktree published sparse/x.txt', landing !== null)
      if (landing === null || record === null) return

      // Put the landed directory at --depth empty in the main copy before proving.
      await harness.repository.run(harness.owner, ['update', '--set-depth', 'empty', 'sparse'])
      harness.actions.landedRows.markStale(landing.mainCopy)
      const holds = await harness.actions.landedRows.holds(landing.mainCopy, landing.landed)
      const info = harness.actions.landedRows.infoOf(landing.mainCopy, landing.landed)
      const card = WorktreeStateCards.of({
        title: record.title,
        landing: info,
        landedRevisions: landing.landed.map((entry) => `r${entry.revision}`),
      })
      t.log(`LND-13 holds=${String(holds)} info=${JSON.stringify(info)} card=${JSON.stringify(card)}`)

      t.check('proof names sparse path sparse/x.txt and offers Accept as landed without delete',
        holds === false
        && info.sparse === 'sparse/x.txt'
        && card?.state === 'landing-blocked'
        && card.happened.includes('sparse/x.txt')
        && card.alternatives.some((press) => press.id === 'accept-landed' && press.label === 'Accept as landed'),
        JSON.stringify({ holds, info, card }))
    },
  },
  {
    id: 'T-WS-LND-01-delete',
    level: 'H',
    async run(t) {
      // F6; remainder holds only excluded content (X/.aidocs/temp/log.txt); row proven ->
      // Variant 1: leftover gains another file before press -> refused, nothing deleted.
      // Variant 2: confirmed Delete leftover… removes only X/ and nothing else.
      const clock = new FakeClock(Date.UTC(2026, 11, 16, 11, 15))
      const harness = await WtScenarioHarness.open(t.root, {
        name: 'lnd01-delete',
        backupExcludes: ['**/.aidocs/temp'],
        clock: () => clock.now(),
      })

      await mkdir(join(harness.owner, 'X'), { recursive: true })
      await writeFile(join(harness.owner, 'X', 'tracked.txt'), 'tracked\n', 'utf8')
      await writeFile(join(harness.owner, 'keep-sibling.txt'), 'sibling untouched\n', 'utf8')
      await harness.repository.run(harness.owner, ['add', 'X', 'keep-sibling.txt'])
      await harness.repository.run(harness.owner, ['commit', '-m', '[Fixture] Add X and sibling (LND-01-delete)'])
      await harness.repository.run(harness.owner, ['update'])
      await harness.repository.run(harness.other, ['update'])

      const wt = await harness.createWorktree('wt-lnd01-delete', { live: false, editA: null })
      await harness.repository.run(wt.worktreePath, ['delete', 'X'])
      await mkdir(join(harness.owner, 'X', '.aidocs', 'temp'), { recursive: true })
      await writeFile(join(harness.owner, 'X', '.aidocs', 'temp', 'log.txt'), 'excluded disposable log\n', 'utf8')

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      await harness.approveReview(wt.sessionId, { message: '[Fixture] Delete X (LND-01-delete)' })

      const record = harness.record(wt.sessionId)
      const landing = record === null ? null : LandedRows.landingOf(record)
      t.check('worktree deleted X and produced a landed row', landing !== null)
      if (landing === null || record === null) return

      const holds = await harness.actions.landedRows.holds(landing.mainCopy, landing.landed)
      const info = harness.actions.landedRows.infoOf(landing.mainCopy, landing.landed, { provenAt: clock.now() })
      const card = WorktreeStateCards.of({ title: record.title, landing: info, outcome: record.worktreeOutcome })
      t.log(`LND-01-delete holds=${String(holds)} info=${JSON.stringify(info)} card=${JSON.stringify(card)}`)

      t.check('row proven landed with removable excluded-only leftover and Delete leftover… in More',
        holds === true
        && info.leftover?.path === 'X'
        && info.leftover.removable === true
        && existsSync(join(harness.owner, 'X', '.aidocs', 'temp', 'log.txt'))
        && card?.state === 'landed-proven'
        && card.more.some((press) => press.id === 'delete-leftover' && press.label === 'Delete leftover…' && press.path === 'X'),
        JSON.stringify({ holds, info, card }))

      // Variant: leftover gains another (non-excluded) file before press -> refused and nothing deleted.
      await writeFile(join(harness.owner, 'X', 'late-note.txt'), 'added right before press\n', 'utf8')
      const refused = await harness.manager.deleteLeftover(landing.mainCopy, landing.landed, 'X', ['X'])
      t.check('leftover that gained another file before press is refused and nothing is deleted',
        !refused.ok
        && refused.code === 'refused'
        && refused.detail.includes('X/late-note.txt')
        && existsSync(join(harness.owner, 'X', 'late-note.txt'))
        && existsSync(join(harness.owner, 'X', '.aidocs', 'temp', 'log.txt'))
        && existsSync(join(harness.owner, 'keep-sibling.txt')),
        JSON.stringify(refused))

      // Remove the extra file so X holds only excluded content again -> confirmed Delete leftover… removes only X/ and nothing else.
      await rm(join(harness.owner, 'X', 'late-note.txt'), { force: true })
      const deleted = await harness.manager.deleteLeftover(landing.mainCopy, landing.landed, 'X', ['X'])
      t.check('confirmed Delete leftover… removes only the excluded-only leftover X and leaves siblings intact',
        deleted.ok
        && deleted.value.deleted === 'X'
        && !existsSync(join(harness.owner, 'X'))
        && existsSync(join(harness.owner, 'keep-sibling.txt'))
        && existsSync(join(harness.owner, 'a.txt')),
        JSON.stringify(deleted))
    },
  },
]
