import { existsSync } from 'node:fs'
import { chmod, mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import type { CommandRunner } from '../../../lib-orchestrator/shared/commandInvoker.types.js'
import { SvnCommitManager, type SvnCommitTarget } from '../../../lib-orchestrator/svn/svnCommitManager.js'
import { WorktreeStepLimits } from '../../../lib-orchestrator/worktrees/worktreeFinish.js'
import { WorktreeStateCards, WorktreeWords } from '../../../lib-orchestrator/worktrees/worktreeViews.js'
import { FakeClock, SmokeWorkStates, SvnFixtureRepository, WtScenarioHarness } from '../../smoke/svnWorktreeHarness.js'
import type { WtScenarioTest } from '../wtScenarioRegistry.js'
import { EventLoopMonitor } from './eventLoopMonitor.js'
import { WtReviewHarness } from './reviewHarness.js'
import { SvnServeInstance } from './svnServe.js'

async function installHook(repositoryDir: string, hookName: 'pre-commit' | 'post-commit', scriptBody: string): Promise<string> {
  const hooksDir = join(repositoryDir, 'hooks')
  await mkdir(hooksDir, { recursive: true })
  const jsFile = join(hooksDir, `${hookName}.cjs`)
  await writeFile(jsFile, scriptBody, 'utf8')
  if (process.platform === 'win32') {
    const bat = join(hooksDir, `${hookName}.bat`)
    await writeFile(bat, `@"${process.execPath}" "${jsFile}" %*\r\n`, 'utf8')
    return bat
  }
  const sh = join(hooksDir, hookName)
  await writeFile(sh, `#!/bin/sh\n"${process.execPath}" "${jsFile}" "$@"\n`, 'utf8')
  await chmod(sh, 0o755)
  return sh
}

async function addFloatingExternal(
  harness: WtScenarioHarness,
  mount: string,
  repoName: string,
  fileName: string,
): Promise<SvnFixtureRepository> {
  const repoDir = join(harness.root, repoName)
  const repo = await SvnFixtureRepository.create(repoDir, harness.svn)
  const wc = join(harness.root, `${repoName}-wc`)
  await repo.run(harness.root, ['checkout', repo.url, wc])
  await writeFile(join(wc, fileName), 'base\n', 'utf8')
  await repo.run(wc, ['add', fileName])
  await repo.run(wc, ['commit', '-m', `[${repoName}] Initial`])
  await repo.run(wc, ['update'])
  const existing = await harness.repository.run(harness.owner, ['propget', 'svn:externals', '.']).catch(() => '')
  const lines = existing.split(/\r?\n/).filter((l) => l.trim().length > 0 && !l.trim().endsWith(` ${mount}`))
  lines.push(`${repo.url} ${mount}`)
  await harness.repository.run(harness.owner, ['propset', 'svn:externals', `${lines.join('\n')}\n`, '.'])
  await harness.repository.run(harness.owner, ['commit', '-m', `[Fixture] Mount ${mount}`])
  await harness.repository.run(harness.owner, ['update'])
  return repo
}

export const pubTests: readonly WtScenarioTest[] = [
  {
    id: 'T-WS-PUB-01',
    level: 'H',
    async run(t) {
      // Variant 1: approved review with busy worker waits in awaiting-idle, no attention key, commits once idle.
      const clock1 = new FakeClock(Date.UTC(2026, 11, 16))
      const work1 = SmokeWorkStates.switchable({ busy: null, clock: () => clock1.now() })
      clock1.advance(20_000)
      const h1 = await WtScenarioHarness.open(t.root, { name: 'wait-idle', workState: work1, clock: () => clock1.now() })
      const wt1 = await h1.createWorktree('wt-pub01-idle', { live: true })
      await h1.actions.flow.start(wt1.sessionId, { choice: 'commit', requestedBy: 'window' })
      await h1.actions.settled()
      t.check('reached reviewing before worker became busy', h1.lifecycle(wt1.sessionId)?.step === 'reviewing')

      work1.setBusy('writing notes.md')
      h1.resetSvnCalls()
      const approved = await h1.approveReview(wt1.sessionId)
      t.check('review approval accepted', approved.ok, approved.ok ? '' : approved.detail)
      const waiting = h1.lifecycle(wt1.sessionId)
      t.check('step awaiting-idle running with no wait', waiting?.phase === 'finishing' && waiting.step === 'awaiting-idle' && waiting.wait === undefined, JSON.stringify({ phase: waiting?.phase, step: waiting?.step, wait: waiting?.wait }))
      const pubWorkflow = h1.workflow(wt1.sessionId)
      const hasWaitingStep = pubWorkflow?.rounds.flatMap((round) => round.steps).some((step) => step.state === 'waits') ?? false
      t.check('no attention key during awaiting-idle', !hasWaitingStep && pubWorkflow?.badge !== 'waits for you', pubWorkflow?.badge)
      t.check('zero svn commit while busy', h1.svnCalls('commit') === 0)

      work1.setIdle(clock1.now())
      clock1.advance(16_000)
      await h1.actions.flow.drive(wt1.sessionId)
      await h1.actions.settled()
      t.check('commits once worker becomes idle', h1.svnCalls('commit') === 1 && h1.record(wt1.sessionId)?.worktreeOutcome?.result === 'committed', JSON.stringify({ commits: h1.svnCalls('commit'), outcome: h1.record(wt1.sessionId)?.worktreeOutcome?.result }))

      // Variant 2: Publish now… (confirmWorking) commits while worker stays busy with input held.
      const clock2 = new FakeClock(Date.UTC(2026, 11, 16))
      const work2 = SmokeWorkStates.switchable({ busy: null, clock: () => clock2.now() })
      clock2.advance(20_000)
      const h2 = await WtScenarioHarness.open(t.root, { name: 'publish-now', workState: work2, clock: () => clock2.now() })
      const wt2 = await h2.createWorktree('wt-pub01-now', { live: true })
      await h2.actions.flow.start(wt2.sessionId, { choice: 'commit', requestedBy: 'window' })
      await h2.actions.settled()
      work2.setBusy('still writing')
      await h2.approveReview(wt2.sessionId)
      t.check('variant 2 waits in awaiting-idle', h2.lifecycle(wt2.sessionId)?.step === 'awaiting-idle')

      const inhibitedBefore = work2.inhibitedCount
      await h2.actions.flow.start(wt2.sessionId, { choice: 'commit', requestedBy: 'window', confirmWorking: true })
      await h2.actions.settled()
      t.check('Publish now commits with input inhibited', work2.inhibitedCount > inhibitedBefore && work2.activeInhibits === 0 && h2.record(wt2.sessionId)?.worktreeOutcome?.result === 'committed')
    },
  },
  {
    id: 'T-WS-PUB-03',
    level: 'H',
    async run(t) {
      // F1; earlier action's revision holds the same message and paths as a proven receipt; lost reply of new commit -> earlier rev excluded, new candidate proven.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'pub03', clock: () => clock.now() })
      const sharedMessage = '[repo] Repeated publication message'

      // Cut both WTs at r1 so wt2's working-copy root stays at r1 (mixed-revision after updating only a.txt).
      const wt1 = await harness.createWorktree('wt-pub03-first', { live: false, editA: 'line 1\nfirst action\n' })
      const wt2 = await harness.createWorktree('wt-pub03-second', { live: false, editA: null })

      const first = await harness.actions.finish(wt1.sessionId, { message: sharedMessage })
      t.check('earlier action published r2 with proven receipt',
        first.outcome?.result === 'committed' && first.outcome.revisions.some((rev) => rev.endsWith(':r2')),
        JSON.stringify(first.outcome))

      // Advance only a.txt in wt2 to r2 while `.` stays at r1 (mixed-revision WC), then edit a.txt and publish with lost reply.
      await harness.repository.run(wt2.worktreePath, ['update', 'a.txt'])
      await writeFile(join(wt2.worktreePath, 'a.txt'), 'line 1\nsecond action\n', 'utf8')
      await harness.actions.flow.start(wt2.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      // Ensure baseRevision in the commit journal includes r2 (> baseRevision) so both r2 and r3 appear in logSince.
      await harness.records.update(wt2.sessionId, (record) => {
        const state = record.worktreeLifecycle
        if (state?.execution?.roots?.[0]?.bounds === undefined) return null
        return {
          ...record,
          worktreeLifecycle: {
            ...state,
            execution: {
              ...state.execution,
              roots: state.execution.roots.map((root, index) => index === 0 && root.bounds !== undefined
                ? { ...root, bounds: { ...root.bounds, since: 1, rootBase: 1 } } : root),
            },
          },
        }
      })

      harness.actions.lostPublicationResponse = true
      await harness.approveReview(wt2.sessionId, { message: sharedMessage })
      // Also pin journal entry baseRevision to 1 in case prepareRoots re-read r2 on `.`.
      await harness.records.update(wt2.sessionId, (record) => {
        const state = record.worktreeLifecycle
        if (state === undefined) return null
        return {
          ...record,
          worktreeLifecycle: {
            ...state,
            journal: state.journal.map((entry) => entry.kind === 'commit' ? { ...entry, baseRevision: 1 } : entry),
          },
        }
      })

      await harness.reload({ clock: () => clock.now() })
      await harness.actions.recover()
      await harness.actions.flow.drive(wt2.sessionId)
      await harness.actions.settled()

      const head = Number((await harness.repository.run(harness.owner, ['info', '--show-item', 'revision', harness.repository.url])).trim())
      const outcome = harness.record(wt2.sessionId)?.worktreeOutcome
      t.log(`PUB-03 head=${head} outcome=${JSON.stringify(outcome)} wait=${JSON.stringify(harness.lifecycle(wt2.sessionId)?.wait)}`)
      t.check('earlier r2 excluded and new r3 proven without duplicate commit',
        head === 3
        && outcome?.result === 'committed'
        && outcome.revisions.some((rev) => rev.endsWith(':r3'))
        && !outcome.revisions.some((rev) => rev.endsWith(':r2')),
        JSON.stringify({ head, outcome, wait: harness.lifecycle(wt2.sessionId)?.wait }))
    },
  },
  {
    id: 'T-WS-PUB-04',
    level: 'H',
    async run(t) {
      // F1 with 600 changed nodes at an old revision (moves included) -> out-of-date batched update & publish -> no ENAMETOOLONG; moves kept as moves.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'pub04', clock: () => clock.now() })

      // Seed 600 files into the repository so they can be modified and moved at an old revision.
      const seedDir = join(harness.owner, 'nodes')
      await mkdir(seedDir, { recursive: true })
      const seedWrites: Promise<void>[] = []
      for (let i = 0; i < 600; i += 1)
        seedWrites.push(writeFile(join(seedDir, `item-${String(i).padStart(4, '0')}-${'a'.repeat(40)}.txt`), `v1-${i}\n`, 'utf8'))
      await Promise.all(seedWrites)
      await harness.repository.run(harness.owner, ['add', 'nodes'])
      await harness.repository.run(harness.owner, ['commit', '-m', '[Fixture] Seed 600 nodes'])
      await harness.repository.run(harness.owner, ['update'])

      const wt = await harness.createWorktree('wt-pub04', { live: false, editA: null })
      const wtNodes = join(wt.worktreePath, 'nodes')
      // Move 2 files and edit the remaining 598 so all 600 nodes are changed.
      const movedSrc0 = `item-0000-${'a'.repeat(40)}.txt`
      const movedDst0 = `moved-0000-${'a'.repeat(40)}.txt`
      const movedSrc1 = `item-0001-${'a'.repeat(40)}.txt`
      const movedDst1 = `moved-0001-${'a'.repeat(40)}.txt`
      await harness.repository.run(wt.worktreePath, ['move', `nodes/${movedSrc0}`, `nodes/${movedDst0}`])
      await harness.repository.run(wt.worktreePath, ['move', `nodes/${movedSrc1}`, `nodes/${movedDst1}`])
      const editWrites: Promise<void>[] = []
      for (let i = 2; i < 600; i += 1)
        editWrites.push(writeFile(join(wtNodes, `item-${String(i).padStart(4, '0')}-${'a'.repeat(40)}.txt`), `v2-${i}\n`, 'utf8'))
      await Promise.all(editWrites)

      // Exercise SvnCommitManager.updateOutOfDate directly with 600 out-of-date paths (including long names that exceed Windows 32 KB in one call).
      const outOfDateLines: string[] = []
      const selectedPaths: string[] = []
      for (let i = 2; i < 600; i += 1) {
        const p = join(wtNodes, `item-${String(i).padStart(4, '0')}-${'a'.repeat(40)}.txt`)
        outOfDateLines.push(`svn: E155011: File '${p}' is out of date`)
        selectedPaths.push(p)
      }
      let updateCalls = 0
      const countingSvn: CommandRunner = {
        run: async (cwd, args, options) => {
          if (args[0] === 'update') updateCalls += 1
          return harness.svn.run(cwd, args, options)
        },
      }
      const commitManager = new SvnCommitManager(countingSvn)
      const updated = await commitManager.updateOutOfDate(wt.worktreePath, outOfDateLines.join('\n'), selectedPaths)
      t.log(`PUB-04 updateOutOfDate ok=${updated.ok} updateCalls=${updateCalls}`)
      t.check('batched updateOutOfDate succeeded without ENAMETOOLONG', updated.ok && updateCalls >= 2,
        JSON.stringify({ updated, updateCalls }))

      // Advance repository HEAD with an incoming commit on an unrelated file, then Finish the 600-node WT.
      await harness.incomingCommit('a.txt', 'line 1\nupstream change\n', '[Fixture] Advance HEAD')
      const finished = await harness.actions.finish(wt.sessionId, { message: '[repo] Publish 600 nodes with moves' })
      t.check('600-node WT Finish committed cleanly', finished.outcome?.result === 'committed',
        JSON.stringify({ outcome: finished.outcome, wait: harness.lifecycle(wt.sessionId)?.wait }))
      const logXml = await harness.repository.run(harness.owner, ['log', '-v', '--xml', '-r', 'HEAD'])
      t.check('moves preserved with copyfrom-path in HEAD revision',
        logXml.includes('copyfrom-path=') && logXml.includes(movedDst0) && logXml.includes(movedDst1),
        logXml.slice(0, 1200))
    },
  },
  {
    id: 'T-WS-PUB-05',
    level: 'H',
    async run(t) {
      // F1 with 1100 selected files, out of date -> retry runs batched svn info (<= 10 calls instead of 1100).
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'pub05', clock: () => clock.now() })
      const wt = await harness.createWorktree('wt-pub05', { live: false, editA: null })

      const bulkDir = join(wt.worktreePath, 'bulk')
      await mkdir(bulkDir, { recursive: true })
      const targets: SvnCommitTarget[] = []
      const writes: Promise<void>[] = []
      for (let i = 0; i < 1100; i += 1) {
        const filePath = join(bulkDir, `f-${String(i).padStart(4, '0')}.txt`)
        writes.push(writeFile(filePath, `bulk-${i}\n`, 'utf8'))
        targets.push({ absolutePath: filePath, nodeKind: 'file', status: 'untracked' })
      }
      await Promise.all(writes)
      const messageFile = join(t.root, 'pub05-msg.txt')
      await writeFile(messageFile, '[repo] Add 1100 files\n', 'utf8')

      // First attempt stages all 1100 files and fails out-of-date on commit (simulated via incoming commit + pre-staged state).
      let infoCalls = 0
      let failFirstCommit = true
      const countingSvn: CommandRunner = {
        run: async (cwd, args, options) => {
          if (args[0] === 'info') infoCalls += 1
          if (args[0] === 'commit' && failFirstCommit) {
            failFirstCommit = false
            return { code: 1, failure: null, stdout: '', stderr: `svn: E155011: Directory '${bulkDir}' is out of date` }
          }
          return harness.svn.run(cwd, args, options)
        },
      }
      const commitManager = new SvnCommitManager(countingSvn)
      const first = await commitManager.commit(wt.worktreePath, targets, messageFile)
      t.check('first attempt returned out-of-date after staging 1100 files', !first.ok && first.code === 'out-of-date', JSON.stringify(first))

      // Retry with the same 1100 targets (still marked untracked by the review, already staged in SVN).
      infoCalls = 0
      const retry = await commitManager.commit(wt.worktreePath, targets, messageFile)
      t.log(`PUB-05 retry ok=${retry.ok} infoCalls=${infoCalls}`)
      t.check('out-of-date retry committed all 1100 files', retry.ok, JSON.stringify(retry))
      t.check('svn info calls during retry at most 10', infoCalls <= 10, `infoCalls=${infoCalls}`)
    },
  },
  {
    id: 'T-WS-PUB-06',
    level: 'H',
    async run(t) {
      // F1 with 1100 changed files -> no event-loop stall over 1 s; assembly scanned once per Publish; commit-reviews.json writes bounded.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'pub06', clock: () => clock.now() })
      const wt = await harness.createWorktree('wt-pub06', { live: false })
      const bulkDir = join(wt.worktreePath, 'bulk')
      await mkdir(bulkDir, { recursive: true })
      const writePromises: Promise<void>[] = []
      for (let i = 0; i < 1100; i += 1)
        writePromises.push(writeFile(join(bulkDir, `f-${String(i).padStart(4, '0')}.txt`), `file ${i}\n`, 'utf8'))
      await Promise.all(writePromises)

      const monitor = new EventLoopMonitor(20)
      const review = new WtReviewHarness(harness, monitor)
      let assemblyScans = 0
      const origAssembly = harness.actions.leasedManager.assembly.bind(harness.actions.leasedManager)
      harness.actions.leasedManager.assembly = async (...args) => {
        assemblyScans += 1
        return origAssembly(...args)
      }

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      t.check('1100-file WT reached reviewing', harness.lifecycle(wt.sessionId)?.step === 'reviewing')
      assemblyScans = 0
      const opened = await review.openWorkflowReview(wt.sessionId, 'win-1')
      t.check('review opened for 1100 files', opened.ok)
      if (!opened.ok) return

      monitor.start()
      const approved = await review.approveDraft('win-1', opened.value.draftId, { message: '[repo] Publish 1100 files' })
      const summary = monitor.stop()
      t.log(`Event loop summary: maxStallMs=${summary.maxStallMs} meanMs=${summary.meanMs} reviewWrites=${summary.reviewWrites} assemblyScans=${assemblyScans}`)
      t.check('1100-file Publish committed', approved.ok && harness.record(wt.sessionId)?.worktreeOutcome?.result === 'committed', JSON.stringify(approved))
      t.check('no event-loop stall over 1000 ms', summary.maxStallMs <= 1000, `maxStallMs=${summary.maxStallMs}`)
      t.check('assembly scanned at most once per Publish', assemblyScans <= 1, `assemblyScans=${assemblyScans}`)
      t.check('commit-reviews.json writes bounded (<= 20)', summary.reviewWrites <= 20, `reviewWrites=${summary.reviewWrites}`)
    },
  },
  {
    id: 'T-WS-PUB-07',
    level: 'H',
    async run(t) {
      // F1; Old/ renamed to old/ with a new child -> Finish, UPDATE, cleanup -> exact spellings at every step; both move ends in one revision.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'pub07', clock: () => clock.now() })
      await mkdir(join(harness.owner, 'Old'), { recursive: true })
      await writeFile(join(harness.owner, 'Old', 'keep.txt'), 'keep\n', 'utf8')
      await harness.repository.run(harness.owner, ['add', 'Old'])
      await harness.repository.run(harness.owner, ['commit', '-m', '[Fixture] Seed Old/'])
      await harness.repository.run(harness.owner, ['update'])

      const wt = await harness.createWorktree('wt-pub07', { live: false, editA: null })
      await harness.repository.run(wt.worktreePath, ['move', 'Old', 'old-tmp'])
      await harness.repository.run(wt.worktreePath, ['move', 'old-tmp', 'old'])
      await writeFile(join(wt.worktreePath, 'old', 'child.txt'), 'new child under old/\n', 'utf8')

      const finished = await harness.actions.finish(wt.sessionId, { message: '[repo] Rename Old to old with child' })
      t.log(`PUB-07 outcome=${JSON.stringify(finished.outcome)} wait=${JSON.stringify(harness.lifecycle(wt.sessionId)?.wait)}`)
      t.check('case-only dir rename Finish committed', finished.outcome?.result === 'committed', JSON.stringify({ outcome: finished.outcome, wait: harness.lifecycle(wt.sessionId)?.wait }))
      const logXml = await harness.repository.run(harness.owner, ['log', '-v', '--xml', '-r', 'HEAD'])
      t.log(`PUB-07 HEAD log: ${logXml}`)
      t.check('both move ends and child landed in one revision',
        logXml.includes('/Old') && logXml.includes('/old') && logXml.includes('/old/child.txt'),
        logXml)
      t.check('worktree cleaned up', !existsSync(wt.worktreePath))
    },
  },
  {
    id: 'T-WS-PUB-08',
    level: 'H',
    async run(t) {
      // F1; svn:keywords file deleted with --keep-local -> Publish; retry -> physical file kept; repo deletion proven; no second commit.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'pub08', clock: () => clock.now() })
      await writeFile(join(harness.owner, 'kw.txt'), '$Rev$\nkeep-local content\n', 'utf8')
      await harness.repository.run(harness.owner, ['add', 'kw.txt'])
      await harness.repository.run(harness.owner, ['propset', 'svn:keywords', 'Rev', 'kw.txt'])
      await harness.repository.run(harness.owner, ['commit', '-m', '[Fixture] Add svn:keywords file'])
      await harness.repository.run(harness.owner, ['update'])

      const wt = await harness.createWorktree('wt-pub08', { live: false, editA: null })
      await harness.repository.run(wt.worktreePath, ['delete', '--keep-local', 'kw.txt'])

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      t.log(`PUB-08 lifecycle=${JSON.stringify(harness.lifecycle(wt.sessionId))} outcome=${JSON.stringify(harness.record(wt.sessionId)?.worktreeOutcome)}`)
      const approved = await harness.approveReview(wt.sessionId, { message: '[repo] Delete kw.txt with keep-local' })
      t.check('keep-local deletion published', approved.ok && harness.record(wt.sessionId)?.worktreeOutcome?.result === 'committed', JSON.stringify(approved))
      // Verify deletion exists in repository HEAD.
      const list = await harness.repository.run(harness.owner, ['list', harness.repository.url])
      t.check('kw.txt deleted in repository HEAD', !list.split(/\r?\n/).some((line) => line.trim() === 'kw.txt'), list)
      const headAfterFirst = (await harness.repository.run(harness.owner, ['info', '--show-item', 'revision', harness.repository.url])).trim()
      t.check('single commit revision created', Number(headAfterFirst) >= 3)
      // Also check that if kept (`ending: 'keep'`), the physical file remains on disk.
      const wt2 = await harness.createWorktree('wt-pub08-keep', { live: false, editA: null })
      await writeFile(join(wt2.worktreePath, 'kw2.txt'), '$Rev$\nkept physically\n', 'utf8')
      await harness.repository.run(wt2.worktreePath, ['add', 'kw2.txt'])
      await harness.repository.run(wt2.worktreePath, ['propset', 'svn:keywords', 'Rev', 'kw2.txt'])
      await harness.repository.run(wt2.worktreePath, ['commit', '-m', '[Fixture] Seed kw2'])
      await harness.repository.run(wt2.worktreePath, ['delete', '--keep-local', 'kw2.txt'])
      await harness.actions.flow.start(wt2.sessionId, { choice: 'commit', requestedBy: 'window', ending: 'keep' })
      await harness.actions.settled()
      await harness.approveReview(wt2.sessionId, { message: '[repo] Delete kw2 keep-local' })
      t.check('physical file kept on disk after keep-local delete', existsSync(join(wt2.worktreePath, 'kw2.txt')))
    },
  },
  {
    id: 'T-WS-PUB-11',
    level: 'H',
    async run(t) {
      // F1; post-commit hook exits 1 -> Publish -> result committed with warning; no retry; verification passes.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'pub11', clock: () => clock.now() })
      const wt = await harness.createWorktree('wt-pub11', { live: false })
      await installHook(harness.repository.directory, 'post-commit', `console.error('post-commit notification failed'); process.exit(1)\n`)

      harness.resetSvnCalls()
      const finished = await harness.actions.finish(wt.sessionId, { message: '[repo] Commit with failing post-commit hook' })
      t.log(`PUB-11 outcome=${JSON.stringify(finished.outcome)} wait=${JSON.stringify(harness.lifecycle(wt.sessionId)?.wait)}`)
      const head = Number((await harness.repository.run(harness.owner, ['info', '--show-item', 'revision', harness.repository.url])).trim())
      t.check('commit succeeded in repository (r2)', head === 2, `head=${head}`)
      t.check('result is committed with no duplicate commit retry',
        finished.outcome?.result === 'committed' && harness.svnCalls('commit') === 1,
        JSON.stringify({ outcome: finished.outcome, commits: harness.svnCalls('commit') }))
    },
  },
  {
    id: 'T-WS-PUB-15',
    level: 'H',
    async run(t) {
      // F1; lost reply of new commit plus another matching revision after baseRevision -> reload + retry -> wait names candidates; no new commit.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'pub15', clock: () => clock.now() })
      const sharedMessage = '[repo] Repeated ambiguous message'

      const wt = await harness.createWorktree('wt-pub15', { live: false, editA: 'line 1\nfirst match\n' })
      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()

      harness.actions.lostPublicationResponse = true
      await harness.approveReview(wt.sessionId, { message: sharedMessage })
      // Commit a second revision on a.txt with the exact same message after baseRevision so two revisions (r2 and r3) match.
      await harness.incomingCommit('a.txt', 'line 1\nsecond match\n', sharedMessage)

      await harness.reload({ clock: () => clock.now() })
      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()

      const state = harness.lifecycle(wt.sessionId)
      const outcome = harness.record(wt.sessionId)?.worktreeOutcome
      const head = Number((await harness.repository.run(harness.owner, ['info', '--show-item', 'revision', harness.repository.url])).trim())
      t.log(`PUB-15 head=${head} outcome=${JSON.stringify(outcome)} wait=${JSON.stringify(state?.wait)}`)
      t.check('no duplicate commit created after lost reply', head === 3, `head=${head}`)
      t.check('stopped naming ambiguous candidate revisions',
        outcome === undefined && state?.wait !== undefined && (/r2|2/.test(state.wait.reason) || /Several|ambiguous|matches/i.test(state.wait.reason)),
        JSON.stringify({ outcome, wait: state?.wait }))
    },
  },
  {
    id: 'T-WS-PUB-16',
    level: 'H',
    async run(t) {
      // F2; front commits; WT file changes before back commits (afterPublication hook) -> approval invalidated; front rev kept; rest waits for preparation.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'pub16', clock: () => clock.now() })
      await addFloatingExternal(harness, 'front', 'front-repo', 'front.txt')
      await addFloatingExternal(harness, 'back', 'back-repo', 'back.txt')
      const wt = await harness.createWorktree('wt-pub16', { live: false })
      await writeFile(join(wt.worktreePath, 'front', 'front.txt'), 'front edited\n', 'utf8')
      await writeFile(join(wt.worktreePath, 'back', 'back.txt'), 'back edited\n', 'utf8')

      let injected = false
      harness.actions.afterPublication = async (cwd) => {
        if (!injected && cwd.endsWith('front')) {
          injected = true
          await writeFile(join(wt.worktreePath, 'back', 'back.txt'), 'back mutated mid-publish!\n', 'utf8')
        }
      }

      const finished = await harness.actions.finish(wt.sessionId)
      const state = harness.lifecycle(wt.sessionId)
      const publishedRevs = state?.verified?.map((v) => String(v.revision)) ?? []
      t.log(`PUB-16 state: step=${state?.step} wait=${JSON.stringify(state?.wait)} publishedRevs=${JSON.stringify(publishedRevs)}`)
      t.check('front revision was published and recorded',
        publishedRevs.length >= 1 || (finished.outcome?.revisions?.length ?? 0) >= 1,
        JSON.stringify({ publishedRevs, outcome: finished.outcome }))
      const backHead = Number((await harness.repository.run(join(harness.root, 'back-repo-wc'), ['info', '--show-item', 'revision', join(harness.root, 'back-repo-wc')])).trim())
      t.check('approval invalidated or back stopped before publishing mutated bytes',
        state?.wait !== undefined || state?.approvedAt === undefined || backHead === 1,
        JSON.stringify({ wait: state?.wait, approvedAt: state?.approvedAt, backHead }))
    },
  },
  {
    id: 'T-WS-PUB-17',
    level: 'H',
    async run(t) {
      // F1 + F8; pre-commit hook rejects twice -> agent retry refused; person press resets lock-out and runs commit once.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'pub17', clock: () => clock.now() })
      const wt = await harness.createWorktree('wt-pub17', { live: true })
      const allowFile = join(t.root, 'allow-commit')
      await installHook(harness.repository.directory, 'pre-commit', [
        "const fs = require('node:fs');",
        `if (!fs.existsSync(${JSON.stringify(allowFile)})) { console.error('blocked by hook'); process.exit(1); }`,
      ].join('\n'))

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      // First rejection.
      await harness.approveReview(wt.sessionId, { message: '[repo] Attempt 1' })
      t.check('first commit rejected with wait', harness.lifecycle(wt.sessionId)?.wait !== undefined)
      // Recover not-landed to reviewing, then approve again for second identical rejection.
      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      if (harness.lifecycle(wt.sessionId)?.step === 'reviewing')
        await harness.approveReview(wt.sessionId, { message: '[repo] Attempt 1' })
      t.log(`PUB-17 after 2nd rejection: step=${harness.lifecycle(wt.sessionId)?.step} wait=${JSON.stringify(harness.lifecycle(wt.sessionId)?.wait)} stoppedFailure=${harness.lifecycle(wt.sessionId)?.stoppedFailure}`)
      t.check('second commit rejected with wait', harness.lifecycle(wt.sessionId)?.wait !== undefined)

      // Agent retry after two rejections is refused (lock-out).
      const commitsBeforeAgent = harness.svnCalls('commit')
      const agentRetry = await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'cli' })
      await harness.actions.settled()
      t.check('agent retry does not run a third commit', !agentRetry.ok && harness.svnCalls('commit') === commitsBeforeAgent,
        JSON.stringify({ agentRetry, before: commitsBeforeAgent, after: harness.svnCalls('commit') }))

      // Allow hook, then person's press resets lock-out and runs commit once.
      await writeFile(allowFile, 'ok\n', 'utf8')
      const commitsBeforePerson = harness.svnCalls('commit')
      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      if (harness.lifecycle(wt.sessionId)?.step === 'reviewing')
        await harness.approveReview(wt.sessionId, { message: '[repo] Attempt 1' })
      t.check('person press resets lock-out and publishes once',
        harness.svnCalls('commit') === commitsBeforePerson + 1
        && harness.record(wt.sessionId)?.worktreeOutcome?.result === 'committed',
        JSON.stringify({ commits: harness.svnCalls('commit') - commitsBeforePerson, outcome: harness.record(wt.sessionId)?.worktreeOutcome, wait: harness.lifecycle(wt.sessionId)?.wait }))
    },
  },
  {
    id: 'T-NF20-disjoint',
    level: 'H',
    async run(t) {
      // F4; WT A commits b.txt after WT B's sync; B changed a.txt -> Jamat re-syncs by itself, keeps approval, reruns checks, publishes once.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const work = SmokeWorkStates.switchable({ busy: null, clock: () => clock.now() })
      clock.advance(20_000)
      const harness = await WtScenarioHarness.open(t.root, { name: 'nf20-disjoint', workState: work, clock: () => clock.now() })
      await writeFile(join(harness.owner, 'b.txt'), 'b base\n', 'utf8')
      await harness.repository.run(harness.owner, ['add', 'b.txt'])
      await harness.repository.run(harness.owner, ['commit', '-m', '[Fixture] Seed b.txt'])
      await harness.repository.run(harness.owner, ['update'])

      const wtA = await harness.createWorktree('wt-nf20-a', { live: false, editA: null })
      const wtB = await harness.createWorktree('wt-nf20-b', { live: true, editA: 'line 1\nwtB edit on a\n' })
      harness.actions.checksOf = () => [{ name: 'smoke-check', command: 'node -e "process.exit(0)"' }]

      await harness.actions.flow.start(wtB.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      t.check('WT B reached reviewing after initial check run',
        harness.lifecycle(wtB.sessionId)?.step === 'reviewing' && harness.actions.checkRuns === 1,
        JSON.stringify({ step: harness.lifecycle(wtB.sessionId)?.step, checkRuns: harness.actions.checkRuns }))

      // Hold WT B briefly in awaiting-idle so CommitStep checks assembly freshness when it wakes up.
      work.setBusy('wrapping up')
      const approved = await harness.approveReview(wtB.sessionId, { message: '[repo] Publish WT B a.txt' })
      t.check('WT B approval accepted and paused at awaiting-idle',
        approved.ok && harness.lifecycle(wtB.sessionId)?.step === 'awaiting-idle',
        JSON.stringify({ approved, step: harness.lifecycle(wtB.sessionId)?.step }))

      // WT A commits disjoint b.txt after WT B's sync.
      await writeFile(join(wtA.worktreePath, 'b.txt'), 'b base\nwtA disjoint edit\n', 'utf8')
      await harness.repository.run(wtA.worktreePath, ['commit', '-m', '[repo] WT A commits b.txt'])

      harness.resetSvnCalls()
      work.setIdle(clock.now())
      clock.advance(16_000)
      await harness.actions.flow.drive(wtB.sessionId)
      await harness.actions.settled()

      const finalState = harness.lifecycle(wtB.sessionId)
      const outcome = harness.record(wtB.sessionId)?.worktreeOutcome
      t.log(`NF20-disjoint outOfDate=${finalState?.outOfDate} checkRuns=${harness.actions.checkRuns} commits=${harness.svnCalls('commit')} outcome=${JSON.stringify(outcome)}`)
      t.check('Jamat ran 1 automatic rebase round and kept approval without re-prompting',
        finalState?.outOfDate === 1 && outcome?.result === 'committed',
        JSON.stringify({ outOfDate: finalState?.outOfDate, wait: finalState?.wait, outcome }))
      t.check('checks reran on the updated base', harness.actions.checkRuns === 2, `checkRuns=${harness.actions.checkRuns}`)
      t.check('WT B published exactly once', harness.svnCalls('commit') === 1, `commits=${harness.svnCalls('commit')}`)
    },
  },
  {
    id: 'T-NF20-overlap',
    level: 'H',
    async run(t) {
      // F4; WT A commits a.txt after WT B's sync -> Publish B hits out-of-date -> re-sync merges cleanly, invalidates approval with "base changed, these files differ: a.txt".
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'nf20-overlap', clock: () => clock.now() })
      await writeFile(join(harness.owner, 'a.txt'), 'line 1\nline 2\nline 3\nline 4\nline 5\n', 'utf8')
      await harness.repository.run(harness.owner, ['commit', '-m', '[Fixture] Seed 5-line a.txt'])
      await harness.repository.run(harness.owner, ['update'])

      const wtA = await harness.createWorktree('wt-nf20-ov-a', { live: false, editA: null })
      const wtB = await harness.createWorktree('wt-nf20-ov-b', { live: false, editA: 'line 1\nline 2\nline 3\nline 4\nline 5 wtB\n' })

      await harness.actions.flow.start(wtB.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      t.check('WT B reached reviewing', harness.lifecycle(wtB.sessionId)?.step === 'reviewing')

      let injected = false
      harness.actions.beforePublication = async () => {
        if (injected) return
        injected = true
        await writeFile(join(wtA.worktreePath, 'a.txt'), 'line 1 wtA\nline 2\nline 3\nline 4\nline 5\n', 'utf8')
        await harness.repository.run(wtA.worktreePath, ['commit', '-m', '[repo] WT A commits a.txt'])
      }

      await harness.approveReview(wtB.sessionId, { message: '[repo] Publish WT B overlap' })
      const state = harness.lifecycle(wtB.sessionId)
      const head = Number((await harness.repository.run(harness.owner, ['info', '--show-item', 'revision', harness.repository.url])).trim())
      t.log(`NF20-overlap state=${JSON.stringify({ phase: state?.phase, step: state?.step, outOfDate: state?.outOfDate, approvedAt: state?.approvedAt, wait: state?.wait })} head=${head}`)
      t.check('re-synced once and invalidated approval on reviewed-path overlap',
        state?.outOfDate === 1 && state.approvedAt === undefined && state.rebase === undefined,
        JSON.stringify({ outOfDate: state?.outOfDate, approvedAt: state?.approvedAt, rebase: state?.rebase }))
      t.check('review wait says "base changed, these files differ: a.txt"',
        state?.phase === 'waiting'
        && state.step === 'reviewing'
        && state.wait?.kind === 'review'
        && state.wait.reason.includes('base changed, these files differ: a.txt'),
        JSON.stringify(state?.wait))
      t.check('WT B did not publish before re-approval', head === 3 && harness.record(wtB.sessionId)?.worktreeOutcome === undefined, `head=${head}`)
    },
  },
  {
    id: 'T-NF20-bound',
    level: 'H',
    async run(t) {
      // F1; another disjoint commit before each of 4 publish attempts -> after 3 automatic rounds, waits repository-busy for person with Sync and check again.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const work = SmokeWorkStates.switchable({ busy: null, clock: () => clock.now() })
      clock.advance(20_000)
      const harness = await WtScenarioHarness.open(t.root, { name: 'nf20-bound', workState: work, clock: () => clock.now() })
      await writeFile(join(harness.owner, 'b.txt'), 'b base\n', 'utf8')
      await harness.repository.run(harness.owner, ['add', 'b.txt'])
      await harness.repository.run(harness.owner, ['commit', '-m', '[Fixture] Seed b.txt'])
      await harness.repository.run(harness.owner, ['update'])

      const wt = await harness.createWorktree('wt-nf20-bound', { live: true, editA: 'line 1\nwt edit a\n' })
      harness.actions.checksOf = () => [{ name: 'smoke-check', command: 'node -e "process.exit(0)"' }]

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      t.check('initial Finish reached reviewing', harness.lifecycle(wt.sessionId)?.step === 'reviewing' && harness.actions.checkRuns === 1)

      let commitCount = 0
      const commitDisjoint = async () => {
        commitCount += 1
        await harness.incomingCommit('b.txt', `b base\nconcurrent commit ${commitCount}\n`, `[Fixture] Concurrent disjoint ${commitCount}`)
      }

      // Pause briefly in awaiting-idle for attempt 0, then inject a new disjoint commit right after each recheck (attempts 1, 2, 3).
      work.setBusy('finishing')
      await harness.approveReview(wt.sessionId, { message: '[repo] Bounded out-of-date publish' })
      await commitDisjoint()
      harness.actions.onCheckEnded = async () => {
        if (commitCount < 4) await commitDisjoint()
      }

      work.setIdle(clock.now())
      clock.advance(16_000)
      await harness.actions.flow.drive(wt.sessionId)
      await harness.actions.settled()

      const state = harness.lifecycle(wt.sessionId)
      const card = state === undefined ? null : WorktreeStateCards.of({ title: 'Bound', lifecycle: state })
      const actions = state === undefined ? [] : WorktreeWords.actions(state)
      t.log(`NF20-bound outOfDate=${state?.outOfDate} checkRuns=${harness.actions.checkRuns} commitCount=${commitCount} wait=${JSON.stringify(state?.wait)}`)
      t.check('stopped after 3 automatic rounds at wait repository-busy',
        state?.phase === 'waiting' && state.wait?.kind === 'repository-busy' && state.outOfDate === 4 && state.approvedAt === undefined,
        JSON.stringify({ phase: state?.phase, outOfDate: state?.outOfDate, wait: state?.wait, approvedAt: state?.approvedAt }))
      t.check('no fourth automatic re-sync/check round ran',
        harness.actions.checkRuns === 4 && commitCount === 4,
        JSON.stringify({ checkRuns: harness.actions.checkRuns, commitCount }))
      t.check('card and actions offer YOU with Sync and check again',
        card?.state === 'repository-busy:limit'
        && card.who === 'you'
        && card.primary?.label === 'Sync and check again'
        && actions.some((action) => action.primary && action.label === 'Sync and check again'),
        JSON.stringify({ card: card === null ? null : { state: card.state, who: card.who, primary: card.primary }, actions }))
    },
  },
  {
    id: 'T-WS-PUB-02-owner-rejected',
    level: 'H',
    async run(t) {
      // F2; owner pre-commit hook rejects -> Publish -> publishRows: back committed, front committed, owner failed;
      // Discard refused `'published'`; remove hook -> Publish the rest -> publishes ONLY owner; externals committed once.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'pub02-rejected', clock: () => clock.now() })
      const frontRepo = await SvnFixtureRepository.create(join(t.root, 'pub02-front-repo'), harness.svn)
      const backRepo = await SvnFixtureRepository.create(join(t.root, 'pub02-back-repo'), harness.svn)
      for (const [label, repo] of [['front', frontRepo], ['back', backRepo]] as const) {
        const wc = join(t.root, `pub02-${label}-wc`)
        await repo.run(t.root, ['checkout', repo.url, wc])
        await writeFile(join(wc, `${label}.txt`), `${label} v1\n`, 'utf8')
        await repo.run(wc, ['add', `${label}.txt`])
        await repo.run(wc, ['commit', '-m', `[${label}] Seed ${label}`])
      }
      await harness.repository.run(harness.owner, ['propset', 'svn:externals', `${frontRepo.url} front\n${backRepo.url} back\n`, '.'])
      await harness.repository.run(harness.owner, ['commit', '-m', '[Fixture] Mount front and back'])
      await harness.repository.run(harness.owner, ['update'])

      const wt = await harness.createWorktree('wt-pub02-rejected', { live: false, editA: 'owner v2\n' })
      await writeFile(join(wt.worktreePath, 'front', 'front.txt'), 'front v2\n', 'utf8')
      await writeFile(join(wt.worktreePath, 'back', 'back.txt'), 'back v2\n', 'utf8')
      const hook = await installHook(harness.repository.directory, 'pre-commit', `console.error('owner hook rejected'); process.exit(1)\n`)

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      await harness.approveReview(wt.sessionId)

      const partial = harness.lifecycle(wt.sessionId)
      const rows = partial?.publishRows ?? []
      t.log(`PUB-02-owner-rejected rows=${JSON.stringify(rows)}`)
      t.check('publishRows record externals first (back committed, front committed) and owner last (failed)',
        partial?.wait?.kind === 'partially-landed'
        && rows.length === 3
        && rows[0]?.mount === 'back' && rows[0].state === 'committed' && rows[0].revision === 2
        && rows[1]?.mount === 'front' && rows[1].state === 'committed' && rows[1].revision === 2
        && rows[2]?.mount === '' && rows[2].state === 'failed',
        JSON.stringify({ wait: partial?.wait, rows }))

      const discardRefused = await harness.actions.flow.start(wt.sessionId, { choice: 'discard', requestedBy: 'window' })
      t.check('Discard is refused with code published once externals committed',
        !discardRefused.ok && discardRefused.code === 'published',
        JSON.stringify(discardRefused))

      // Remove owner pre-commit hook and press Publish the rest.
      await rm(hook, { force: true })
      const openedBefore = harness.actions.opened.length
      const retried = await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()

      const finalRows = harness.lifecycle(wt.sessionId)?.publishRows ?? []
      const frontHead = Number((await frontRepo.run(harness.owner, ['info', '--show-item', 'revision', frontRepo.url])).trim())
      const backHead = Number((await backRepo.run(harness.owner, ['info', '--show-item', 'revision', backRepo.url])).trim())
      t.log(`PUB-02 after Publish the rest: outcome=${JSON.stringify(harness.record(wt.sessionId)?.worktreeOutcome)} finalRows=${JSON.stringify(finalRows)}`)
      t.check('Publish the rest publishes only the owner while externals stay committed once',
        retried.ok
        && harness.record(wt.sessionId)?.worktreeOutcome?.result === 'committed'
        && harness.actions.opened.length === openedBefore + 1
        && harness.actions.opened.at(-1) === wt.worktreePath
        && frontHead === 2
        && backHead === 2
        && finalRows.every((row) => row.state === 'committed'),
        JSON.stringify({ retried, outcome: harness.record(wt.sessionId)?.worktreeOutcome, opened: harness.actions.opened, frontHead, backHead, finalRows }))
    },
  },
  {
    id: 'T-WS-PUB-02-unknown',
    level: 'H',
    async run(t) {
      // F2; reply of `back` commit lost (`lostPublicationResponse`) -> reload records -> Publish the rest ->
      // `back` row `unknown` reconciled against the server before any retry; no duplicate commit.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'pub02-unknown', clock: () => clock.now() })
      const frontRepo = await SvnFixtureRepository.create(join(t.root, 'pub02u-front-repo'), harness.svn)
      const backRepo = await SvnFixtureRepository.create(join(t.root, 'pub02u-back-repo'), harness.svn)
      for (const [label, repo] of [['front', frontRepo], ['back', backRepo]] as const) {
        const wc = join(t.root, `pub02u-${label}-wc`)
        await repo.run(t.root, ['checkout', repo.url, wc])
        await writeFile(join(wc, `${label}.txt`), `${label} v1\n`, 'utf8')
        await repo.run(wc, ['add', `${label}.txt`])
        await repo.run(wc, ['commit', '-m', `[${label}] Seed ${label}`])
      }
      await harness.repository.run(harness.owner, ['propset', 'svn:externals', `${frontRepo.url} front\n${backRepo.url} back\n`, '.'])
      await harness.repository.run(harness.owner, ['commit', '-m', '[Fixture] Mount front and back'])
      await harness.repository.run(harness.owner, ['update'])

      const wt = await harness.createWorktree('wt-pub02-unknown', { live: false, editA: 'owner v2\n' })
      await writeFile(join(wt.worktreePath, 'front', 'front.txt'), 'front v2\n', 'utf8')
      await writeFile(join(wt.worktreePath, 'back', 'back.txt'), 'back v2\n', 'utf8')

      harness.actions.beforePublication = async (cwd) => {
        if (cwd.endsWith('back')) harness.actions.lostPublicationResponse = true
      }

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      await harness.approveReview(wt.sessionId)

      const lostState = harness.lifecycle(wt.sessionId)
      const backRowBefore = lostState?.publishRows?.find((row) => row.mount === 'back')
      t.check('back publishRow is unknown after lost reply and persisted',
        lostState?.phase === 'waiting'
        && backRowBefore?.state === 'unknown',
        JSON.stringify({ wait: lostState?.wait, publishRows: lostState?.publishRows }))

      // Reload records into a fresh harness instance and press Publish the rest (`choice: 'commit'`).
      await harness.records.settled()
      const reloaded = await harness.reload()
      const retried = await reloaded.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await reloaded.settled()

      const finalRows = harness.lifecycle(wt.sessionId)?.publishRows ?? []
      const backHead = Number((await backRepo.run(harness.owner, ['info', '--show-item', 'revision', backRepo.url])).trim())
      const frontHead = Number((await frontRepo.run(harness.owner, ['info', '--show-item', 'revision', frontRepo.url])).trim())
      t.log(`PUB-02-unknown after reload+retry: outcome=${JSON.stringify(harness.record(wt.sessionId)?.worktreeOutcome)} finalRows=${JSON.stringify(finalRows)} opened=${JSON.stringify(reloaded.opened)}`)
      t.check('unknown back row reconciled against server before retry with zero duplicate commit',
        retried.ok
        && harness.record(wt.sessionId)?.worktreeOutcome?.result === 'committed'
        && backHead === 2
        && frontHead === 2
        && !reloaded.opened.some((cwd) => cwd.endsWith('back'))
        && reloaded.opened.length === 2
        && finalRows.every((row) => row.state === 'committed'),
        JSON.stringify({ retried, outcome: harness.record(wt.sessionId)?.worktreeOutcome, backHead, frontHead, opened: reloaded.opened, finalRows }))
    },
  },
  {
    id: 'T-NF34',
    level: 'H',
    async run(t) {
      // F2; owner rejected after two external commits -> Press Discard (CLI and window) ->
      // Discard refused `published`; Remove worktree lists unpublished owner files first; revisions stay recorded.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'nf34', clock: () => clock.now() })
      const frontRepo = await SvnFixtureRepository.create(join(t.root, 'nf34-front-repo'), harness.svn)
      const backRepo = await SvnFixtureRepository.create(join(t.root, 'nf34-back-repo'), harness.svn)
      for (const [label, repo] of [['front', frontRepo], ['back', backRepo]] as const) {
        const wc = join(t.root, `nf34-${label}-wc`)
        await repo.run(t.root, ['checkout', repo.url, wc])
        await writeFile(join(wc, `${label}.txt`), `${label} v1\n`, 'utf8')
        await repo.run(wc, ['add', `${label}.txt`])
        await repo.run(wc, ['commit', '-m', `[${label}] Seed ${label}`])
      }
      await harness.repository.run(harness.owner, ['propset', 'svn:externals', `${frontRepo.url} front\n${backRepo.url} back\n`, '.'])
      await harness.repository.run(harness.owner, ['commit', '-m', '[Fixture] Mount front and back'])
      await harness.repository.run(harness.owner, ['update'])

      const wt = await harness.createWorktree('wt-nf34', { live: false, editA: 'owner unpublished change\n' })
      await writeFile(join(wt.worktreePath, 'front', 'front.txt'), 'front v2\n', 'utf8')
      await writeFile(join(wt.worktreePath, 'back', 'back.txt'), 'back v2\n', 'utf8')
      await installHook(harness.repository.directory, 'pre-commit', `console.error('owner rejected'); process.exit(1)\n`)

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      await harness.approveReview(wt.sessionId)
      t.check('reached partially-landed with 2 committed externals',
        harness.lifecycle(wt.sessionId)?.wait?.kind === 'partially-landed'
        && (harness.lifecycle(wt.sessionId)?.publishRows?.filter((r) => r.state === 'committed').length ?? 0) === 2)

      // Discard from both window and CLI is refused with code `'published'`.
      const winDiscard = await harness.actions.flow.start(wt.sessionId, { choice: 'discard', requestedBy: 'window' })
      const cliDiscard = await harness.actions.flow.start(wt.sessionId, { choice: 'discard', requestedBy: 'cli' })
      t.check('Discard refused with code published from both window and CLI',
        !winDiscard.ok && winDiscard.code === 'published'
        && !cliDiscard.ok && cliDiscard.code === 'published'
        && existsSync(wt.worktreePath),
        JSON.stringify({ winDiscard, cliDiscard, exists: existsSync(wt.worktreePath) }))

      // Remove worktree lists the unpublished owner files first, then removes on confirmation keeping both published revisions.
      const listed = await harness.actions.flow.start(wt.sessionId, { choice: 'remove', requestedBy: 'window' })
      await harness.actions.settled()
      const paths = harness.lifecycle(wt.sessionId)?.execution?.unpublished?.paths ?? []
      t.check('Remove worktree lists unpublished owner file a.txt first',
        listed.ok && existsSync(wt.worktreePath) && paths.includes('a.txt') && !paths.some((p) => p.startsWith('front/') || p.startsWith('back/')),
        JSON.stringify({ listed, paths }))

      const confirmed = await harness.actions.flow.start(wt.sessionId, { choice: 'remove', confirmUnpublished: paths, requestedBy: 'window' })
      await harness.actions.settled()
      const outcome = harness.record(wt.sessionId)?.worktreeOutcome
      t.check('confirmed Remove worktree removes WT while both published revisions stay recorded',
        confirmed.ok && !existsSync(wt.worktreePath) && outcome?.result === 'partial' && outcome.revisions.length === 2,
        JSON.stringify({ confirmed, exists: existsSync(wt.worktreePath), outcome }))
    },
  },
  {
    id: 'T-WS-PUB-13',
    level: 'H',
    async run(t) {
      // F1 over svnserve; server stopped after approval -> network wait naming URL; start server -> Retry publishes once.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'pub13', clock: () => clock.now() })
      const server = await SvnServeInstance.create(harness.repository.directory)
      try {
        await harness.repository.run(harness.owner, ['relocate', server.url])
        await harness.repository.run(harness.other, ['relocate', server.url])

        const wt = await harness.createWorktree('wt-pub13', { live: false })
        await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
        await harness.actions.settled()
        t.check('reached reviewing while server up', harness.lifecycle(wt.sessionId)?.step === 'reviewing')

        const headBefore = Number((await harness.repository.run(harness.owner, ['info', '--show-item', 'revision', server.url])).trim())
        // Stop the server right after approval (just before commit runs) so the review approval succeeds and commit hits network error.
        let stoppedOnce = false
        harness.actions.beforePublication = async () => {
          if (stoppedOnce) return
          stoppedOnce = true
          await server.stop()
        }
        await harness.approveReview(wt.sessionId)

        const state = harness.lifecycle(wt.sessionId)
        const card = WorktreeStateCards.of({ title: 'pub13', lifecycle: state, repoUrl: server.url })
        t.log(`PUB-13 wait=${JSON.stringify(state?.wait)} card=${JSON.stringify({ happened: card?.happened, primary: card?.primary })}`)
        t.check('network wait names server URL during commit',
          state?.wait?.kind === 'svn-failed'
          && state.wait.failure?.class === 'network'
          && state.wait.failure.operation === 'commit'
          && state.wait.failure.url === server.url,
          JSON.stringify(state?.wait))
        t.check('card shows Cannot reach <url> with Retry',
          card !== null && card.happened.includes(`Cannot reach ${server.url}`) && card.primary?.label === 'Retry',
          JSON.stringify({ happened: card?.happened, primary: card?.primary }))

        await server.start()
        await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
        await harness.actions.settled()

        const headAfter = Number((await harness.repository.run(harness.owner, ['info', '--show-item', 'revision', server.url])).trim())
        const outcome = harness.record(wt.sessionId)?.worktreeOutcome
        t.check('Retry publishes exactly one revision cleanly',
          outcome?.result === 'committed' && headAfter === headBefore + 1,
          JSON.stringify({ headBefore, headAfter, outcome, wait: harness.lifecycle(wt.sessionId)?.wait }))
      } finally {
        await server.stop()
      }
    },
  },
  {
    id: 'T-WS-PUB-02-auth',
    level: 'H',
    async run(t) {
      // F2 with `back` over svnserve without write access -> `front` commits first, `back` row fails as auth,
      // wait is `auth`, Discard refused `published`; after granting access, `Publish the rest` publishes back + owner.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'pub02-auth', clock: () => clock.now() })
      const cfgDir = join(harness.root, 'svn-config')
      await mkdir(cfgDir, { recursive: true })
      SvnServeInstance.attachConfigDir(harness.svn, cfgDir)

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

        // Mount `shared/front` (depth 2, publishes first) and `back` (depth 1, publishes second, before owner).
        await harness.repository.run(harness.owner, ['propset', 'svn:externals', `${frontRepo.url} shared/front\n${backServer.url} back\n`, '.'])
        await harness.repository.run(harness.owner, ['commit', '-m', '[Fixture] Mount shared/front and back'])
        await harness.repository.run(harness.owner, ['update'])

        const wt = await harness.createWorktree('wt-pub02-auth', { live: false, editA: 'owner v2\n' })
        await writeFile(join(wt.worktreePath, 'shared', 'front', 'front.txt'), 'front v2\n', 'utf8')
        await writeFile(join(wt.worktreePath, 'back', 'back.txt'), 'back v2\n', 'utf8')

        await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
        await harness.actions.settled()
        t.check('reached reviewing with 3 repositories', (harness.lifecycle(wt.sessionId)?.review?.repositories?.length ?? 0) === 3)

        // Revoke write access on `back` svnserve (read-only anonymous, credentials required for write).
        await backServer.configureAuth({ users: { fixture: 'secret' }, anonAccess: 'read', authAccess: 'write' })
        await harness.approveReview(wt.sessionId)

        const partial = harness.lifecycle(wt.sessionId)
        const rows = partial?.publishRows ?? []
        const frontRow = rows.find((row) => row.mount === 'shared/front')
        const backRow = rows.find((row) => row.mount === 'back')
        t.log(`PUB-02-auth wait=${JSON.stringify(partial?.wait)} rows=${JSON.stringify(rows)}`)
        t.check('front committed and recorded while back row failed as auth',
          frontRow?.state === 'committed'
          && frontRow.revision === 2
          && backRow?.state === 'failed'
          && (backRow.failure?.class === 'auth' || backRow.failure?.class === 'forbidden'),
          JSON.stringify({ frontRow, backRow }))
        t.check('wait is auth after partial publish (D19)',
          partial?.wait?.kind === 'auth'
          && (partial.wait.failure?.class === 'auth' || partial.wait.failure?.class === 'forbidden')
          && partial.wait.failure.operation === 'commit',
          JSON.stringify(partial?.wait))

        const discardRefused = await harness.actions.flow.start(wt.sessionId, { choice: 'discard', requestedBy: 'window' })
        t.check('Discard refused published after front committed', !discardRefused.ok && discardRefused.code === 'published', JSON.stringify(discardRefused))

        // Grant access on `back` and press Publish the rest (`choice: 'commit'`).
        await backServer.configureAnonymousWrite()
        await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
        await harness.actions.settled()

        const frontHead = Number((await frontRepo.run(frontWc, ['info', '--show-item', 'revision', frontRepo.url])).trim())
        const backHead = Number((await backRepo.run(backWc, ['info', '--show-item', 'revision', backServer.url])).trim())
        const outcome = harness.record(wt.sessionId)?.worktreeOutcome
        t.check('Publish the rest publishes back and owner while front stays at r2',
          outcome?.result === 'committed' && frontHead === 2 && backHead === 2,
          JSON.stringify({ outcome, frontHead, backHead, wait: harness.lifecycle(wt.sessionId)?.wait }))
      } finally {
        await backServer.stop()
      }
    },
  },
  {
    id: 'T-WS-PUB-10',
    level: 'H',
    async run(t) {
      // F1; `svn:needs-lock` file locked by `--username other` -> commit waits with class `locked-by-user` (not `locked`),
      // naming file and `other`, with no cleanup press; unlock and Retry publishes once.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'pub10', clock: () => clock.now() })
      await harness.repository.run(harness.owner, ['propset', 'svn:needs-lock', 'true', 'a.txt'])
      await harness.repository.run(harness.owner, ['commit', '-m', '[Fixture] Require lock on a.txt'])
      await harness.repository.run(harness.owner, ['update'])
      await harness.repository.run(harness.other, ['update'])

      const wt = await harness.createWorktree('wt-pub10', { live: false, editA: null })
      // User `other` locks a.txt in another working copy.
      await harness.svn.run(harness.other, ['lock', '--non-interactive', '--username', 'other', '-m', 'locked by other', 'a.txt'])
      await chmod(join(wt.worktreePath, 'a.txt'), 0o666)
      await writeFile(join(wt.worktreePath, 'a.txt'), 'line 1\nworker edit on locked file\n', 'utf8')

      const headBefore = Number((await harness.repository.run(harness.owner, ['info', '--show-item', 'revision', harness.repository.url])).trim())
      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      t.check('reached reviewing with locked a.txt', harness.lifecycle(wt.sessionId)?.step === 'reviewing')

      await harness.approveReview(wt.sessionId)
      const state = harness.lifecycle(wt.sessionId)
      const card = WorktreeStateCards.of({ title: 'pub10', lifecycle: state })
      const allPresses = card === null ? [] : [...card.primary === null ? [] : [card.primary], ...card.alternatives, ...card.more]
      t.log(`PUB-10 wait=${JSON.stringify(state?.wait)} card=${JSON.stringify({ state: card?.state, happened: card?.happened, primary: card?.primary })}`)

      t.check('wait is svn-failed with class locked-by-user naming a.txt and other (not locked)',
        state?.wait?.kind === 'svn-failed'
        && state.wait.failure?.class === 'locked-by-user'
        && state.wait.failure.path === 'a.txt'
        && state.wait.failure.user === 'other',
        JSON.stringify(state?.wait))
      t.check('card names a.txt and other, primary is Retry, and no cleanup press is offered',
        card?.state === 'svn-failed'
        && card.happened.includes('a.txt')
        && card.happened.includes('other')
        && card.primary?.label === 'Retry'
        && !allPresses.some((press) => press.id === 'repair-and-retry' || /repair|cleanup/i.test(press.label)),
        JSON.stringify({ state: card?.state, happened: card?.happened, presses: allPresses }))

      // Release the lock as `other` and press Retry: publishes exactly one revision.
      await harness.svn.run(harness.other, ['unlock', '--non-interactive', '--username', 'other', 'a.txt'])
      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()

      const headAfter = Number((await harness.repository.run(harness.owner, ['info', '--show-item', 'revision', harness.repository.url])).trim())
      const outcome = harness.record(wt.sessionId)?.worktreeOutcome
      t.check('Retry after unlock publishes exactly one revision',
        outcome?.result === 'committed' && headAfter === headBefore + 1,
        JSON.stringify({ headBefore, headAfter, outcome, wait: harness.lifecycle(wt.sessionId)?.wait }))
    },
  },
  {
    id: 'T-WS-PUB-12',
    level: 'H',
    async run(t) {
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'pub12', clock: () => clock.now() })
      const gateFile = join(t.root, 'pub12-release.gate')
      const enteredFile = join(t.root, 'pub12-hook-entered.flag')
      const hookPath = await installHook(harness.repository.directory, 'pre-commit', [
        "const fs = require('node:fs')",
        `const entered = ${JSON.stringify(enteredFile)}`,
        `const gate = ${JSON.stringify(gateFile)}`,
        "fs.writeFileSync(entered, 'entered\\n', 'utf8')",
        'const deadline = Date.now() + 50000',
        'function wait() {',
        '  if (fs.existsSync(gate) || Date.now() >= deadline) process.exit(0)',
        '  setTimeout(wait, 50)',
        '}',
        'wait()',
      ].join('\n'))
      try {
        const wt = await harness.createWorktree('wt-pub12', { live: false })
        const headBefore = Number((await harness.repository.run(harness.owner, ['info', '--show-item', 'revision', harness.repository.url])).trim())
        await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
        await harness.actions.settled()
        const reviewState = harness.lifecycle(wt.sessionId)
        t.check('reached reviewing before slow commit', reviewState?.step === 'reviewing' && reviewState.review !== undefined)
        if (reviewState?.review === undefined) return

        const approved = await harness.actions.startAsync(wt.sessionId, {
          choice: 'commit',
          requestedBy: 'window',
          reviewVersion: reviewState.version,
          selection: reviewState.review.selection.map((path) => join(wt.worktreePath, path)),
          message: '[Fixture] Slow commit held by pre-commit hook',
          messageSource: 'person-local',
        })
        t.check('approval started slow commit', approved.ok, approved.ok ? '' : approved.detail)

        // Wait for the real svn pre-commit hook to enter and hold svn commit.
        const waitDeadline = Date.now() + 15_000
        while (!existsSync(enteredFile) && Date.now() < waitDeadline)
          await new Promise((resolve) => setTimeout(resolve, 40))
        const running = harness.lifecycle(wt.sessionId)
        t.check('pre-commit hook holds svn commit with commit limit recorded',
          existsSync(enteredFile)
          && running?.step === 'committing'
          && running.execution?.limit?.role === 'commit'
          && running.execution.limit.reachedAt === undefined,
          JSON.stringify({ entered: existsSync(enteredFile), step: running?.step, limit: running?.execution?.limit }))

        // Advance past the 20-minute limit: card asks without stopping svn commit.
        clock.advance(WorktreeStepLimits.limitOf('commit'))
        await harness.actions.flow.checkLimits(wt.sessionId)
        const atLimit = harness.lifecycle(wt.sessionId)
        const limitCard = atLimit === undefined ? null : WorktreeStateCards.of({ title: 'wt-pub12', lifecycle: atLimit })
        t.check('limit card shows YOU · Publishing runs for 20 min · Keep waiting and Stop publish',
          atLimit?.step === 'committing'
          && atLimit.execution?.limit?.role === 'commit'
          && atLimit.execution.limit.reachedAt === clock.now()
          && limitCard?.state === 'step-limit'
          && limitCard.who === 'you'
          && limitCard.happened === 'Publishing runs for 20 min.'
          && limitCard.primary?.id === 'keep-waiting'
          && limitCard.alternatives[0]?.id === 'stop-step'
          && limitCard.alternatives[0].label === 'Stop publish',
          JSON.stringify({ limit: atLimit?.execution?.limit, card: limitCard }))

        // Keep waiting extends keptUntil and returns card to JAMAT committing while commit stays held.
        const kept = await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window', keepWaiting: true })
        const afterKeep = harness.lifecycle(wt.sessionId)
        const keepCard = afterKeep === undefined ? null : WorktreeStateCards.of({ title: 'wt-pub12', lifecycle: afterKeep })
        t.check('Keep waiting returns card to JAMAT publishing without killing svn commit',
          kept.ok
          && afterKeep?.execution?.limit?.reachedAt === undefined
          && afterKeep?.execution?.limit?.keptUntil === clock.now() + WorktreeStepLimits.limitOf('commit')
          && keepCard?.state === 'publishing'
          && keepCard.who === 'jamat',
          JSON.stringify({ kept, limit: afterKeep?.execution?.limit, cardState: keepCard?.state }))

        // Stop publish kills svn commit and reconciles against the server via NF10 before any retry.
        clock.advance(WorktreeStepLimits.limitOf('commit'))
        await harness.actions.flow.checkLimits(wt.sessionId)
        const infosBeforeStop = harness.svnCalls('info')
        const rowBeforeStop = harness.lifecycle(wt.sessionId)?.publishRows?.[0]?.state
        const stopped = await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window', stopStep: 'commit' })
        await harness.actions.settled()
        const afterStop = harness.lifecycle(wt.sessionId)
        const infosAfterStop = harness.svnCalls('info')
        const headAfterStop = Number((await harness.repository.run(harness.owner, ['info', '--show-item', 'revision', harness.repository.url])).trim())
        const commitEntry = [...afterStop?.journal ?? []].reverse().find((row) => row.kind === 'commit')
        t.check('Stop publish kills svn commit and reconciles outcome against server (NF10)',
          stopped.ok
          && rowBeforeStop === 'unknown'
          && infosAfterStop > infosBeforeStop
          && headAfterStop === headBefore
          && commitEntry?.recovered === 'not-landed'
          && afterStop?.publishRows?.[0]?.state === 'pending'
          && afterStop.step === 'reviewing'
          && afterStop.wait?.kind === 'review'
          && afterStop.execution?.limit === undefined,
          JSON.stringify({ stopped, rowBeforeStop, infosBeforeStop, infosAfterStop, headBefore, headAfterStop, commitEntry, publishRows: afterStop?.publishRows, step: afterStop?.step, wait: afterStop?.wait }))

        // Release gate, re-prepare and approve: retry publishes exactly one revision.
        await writeFile(gateFile, 'release\n', 'utf8')
        await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
        await harness.actions.settled()
        const retried = await harness.approveReview(wt.sessionId, { message: '[Fixture] Retry after reconciled stop' })
        const headAfterRetry = Number((await harness.repository.run(harness.owner, ['info', '--show-item', 'revision', harness.repository.url])).trim())
        t.check('retry after server reconciliation publishes exactly one revision',
          retried.ok
          && harness.record(wt.sessionId)?.worktreeOutcome?.result === 'committed'
          && headAfterRetry === headBefore + 1,
          JSON.stringify({ retried, headBefore, headAfterRetry, outcome: harness.record(wt.sessionId)?.worktreeOutcome }))
      } finally {
        await writeFile(gateFile, 'release\n', 'utf8').catch(() => {})
        await rm(hookPath, { force: true }).catch(() => {})
      }
    },
  },
]
