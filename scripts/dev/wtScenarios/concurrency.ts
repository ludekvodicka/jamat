import { existsSync } from 'node:fs'
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { SvnCommitManager } from '../../../lib-orchestrator/svn/svnCommitManager.js'
import { SvnFailures } from '../../../lib-orchestrator/svn/svnFailures.js'
import { WorktreeLease } from '../../../lib-orchestrator/worktrees/worktreeLease.js'
import { WorktreeSvnCommands } from '../../../lib-orchestrator/worktrees/worktreeSvnCommands.js'
import { SvnInvoker } from '../../../lib-orchestrator/svn/svnInvoker.js'
import { FakeClock, SvnFixtureRepository, WtScenarioHarness } from '../../smoke/svnWorktreeHarness.js'
import type { WtScenarioTest } from '../wtScenarioRegistry.js'
import { SecondClient } from './secondClient.js'

async function installHoldPreCommitHook(repoDir: string, readyFile: string, gateFile: string): Promise<void> {
  const hooksDir = join(repoDir, 'hooks')
  await mkdir(hooksDir, { recursive: true })
  const scriptPath = join(hooksDir, 'con05-hold.cjs')
  const js = [
    "const fs = require('node:fs');",
    `fs.writeFileSync(${JSON.stringify(readyFile)}, String(process.pid));`,
    'const end = Date.now() + 20000;',
    `const t = setInterval(() => { if (!fs.existsSync(${JSON.stringify(gateFile)}) || Date.now() > end) { clearInterval(t); process.exit(0); } }, 40);`,
  ].join('\n')
  await writeFile(scriptPath, js, 'utf8')
  const hookPath = join(hooksDir, process.platform === 'win32' ? 'pre-commit.bat' : 'pre-commit')
  if (process.platform === 'win32')
    await writeFile(hookPath, `@"${process.execPath}" "${scriptPath}" %*\r\n`, 'utf8')
  else {
    await writeFile(hookPath, `#!/bin/sh\n"${process.execPath}" "${scriptPath}" "$@"\n`, 'utf8')
    await chmod(hookPath, 0o755)
  }
}

async function waitForFile(path: string, timeoutMs = 10_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (existsSync(path)) return true
    await new Promise((resolve) => setTimeout(resolve, 40))
  }
  return existsSync(path)
}

/** Concurrency tests (named `concurrency.ts` because `con.ts` is a reserved Windows device name); populated in U29, U36, U41 and U44. */
export const conTests: readonly WtScenarioTest[] = [
  {
    id: 'T-WS-CON-05',
    level: 'H',
    async run(t) {
      // Three projects in one working copy; P1+P2 coordinated commit with a slow pre-commit hook; P3 UPDATE -> busy with retry, no cleanup advice, one shared deadline.
      const svn = new SvnInvoker()
      const repo = await SvnFixtureRepository.create(join(t.root, 'repo'), svn)
      const scope = join(t.root, 'wc')
      const p1 = join(scope, 'P1')
      const p2 = join(scope, 'P2')
      const p3 = join(scope, 'P3')
      await repo.run(t.root, ['checkout', repo.url, scope])
      await mkdir(p1, { recursive: true })
      await mkdir(p2, { recursive: true })
      await mkdir(p3, { recursive: true })
      await writeFile(join(p1, 'a.txt'), 'p1-v1\n', 'utf8')
      await writeFile(join(p2, 'b.txt'), 'p2-v1\n', 'utf8')
      await writeFile(join(p3, 'c.txt'), 'p3-v1\n', 'utf8')
      await repo.run(scope, ['add', 'P1', 'P2', 'P3'])
      await repo.run(scope, ['commit', '-m', '[Fixture] Seed P1 P2 P3'])
      await repo.run(scope, ['update'])

      // Edit P1 and P2 for a coordinated commit; install a gated pre-commit hook to hold the WC lock.
      await writeFile(join(p1, 'a.txt'), 'p1-v2\n', 'utf8')
      await writeFile(join(p2, 'b.txt'), 'p2-v2\n', 'utf8')
      const readyFile = join(t.root, 'hook-ready')
      const gateFile = join(t.root, 'hook-gate')
      await writeFile(gateFile, 'hold', 'utf8')
      await installHoldPreCommitHook(repo.directory, readyFile, gateFile)

      const lease = new WorktreeLease('con05-instance', () => [])
      const commands = new WorktreeSvnCommands(svn, lease, async () => 'stop')
      const commitManager = new SvnCommitManager(commands, (_root, _paths, work) => lease.withinAll([p1, p2], 'commit', work))
      const msgFile = join(t.root, 'msg.txt')
      await writeFile(msgFile, '[Fixture] Coordinated P1+P2\n', 'utf8')

      const coordinatedCommit = commitManager.commit(scope, [
        { absolutePath: join(p1, 'a.txt'), nodeKind: 'file', status: 'modified' },
        { absolutePath: join(p2, 'b.txt'), nodeKind: 'file', status: 'modified' },
      ], msgFile)

      try {
        t.check('coordinated commit reached pre-commit hook holding shared WC lock', await waitForFile(readyFile))

        // 1. Concurrent P3 UPDATE under its own lease hits shared WC contention -> busy, classified as locked, NO cleanup advice.
        const contended = await lease.within(p3, 'update', () => commands.run(p3, ['update', '--non-interactive', '--', '.']))
        t.log(`CON-05 contended update: code=${contended.code} stderr=${contended.stderr}`)
        t.check('live contention answers busy and classified locked with no svn cleanup advice',
          contended.code !== 0
          && SvnFailures.isLiveContention(contended.stderr)
          && SvnFailures.classify(contended.stderr, contended.code) === 'locked'
          && !/svn cleanup/i.test(contended.stderr),
          JSON.stringify({ code: contended.code, stderr: contended.stderr }))

        // 2. One shared deadline over several roots (P3 + P1): P3 is not held idle while waiting for P1, and total wait is bounded by one deadline.
        const waitStarted = Date.now()
        const multiWait = lease.withinAll([p3, p1], 'commit', async () => 'done', { timeoutMs: 300 })
        let p3StillFree = false
        await lease.within(p3, 'update', async () => { p3StillFree = true }, false)
        t.check('earlier root P3 is not held idle while withinAll waits on busy P1', p3StillFree)
        let timedOut = false
        try { await multiWait }
        catch { timedOut = true }
        const elapsed = Date.now() - waitStarted
        t.check('shared deadline rejected within bounded time', timedOut && elapsed < 2_000, `timedOut=${timedOut} elapsed=${elapsed}`)
      } finally {
        await rm(gateFile, { force: true })
      }

      const commitResult = await coordinatedCommit
      t.check('coordinated P1+P2 commit succeeded once gate released', commitResult.ok, JSON.stringify(commitResult))

      // 3. Retrying P3 UPDATE after the coordinated commit ends succeeds cleanly.
      const retried = await lease.within(p3, 'update', () => commands.run(p3, ['update', '--non-interactive', '--', '.']))
      t.check('P3 UPDATE succeeds on retry after coordinated commit completes', retried.code === 0, JSON.stringify(retried))
    },
  },
  {
    id: 'T-WS-CON-04',
    level: 'H',
    async run(t) {
      // F1; a second live session working inside the same WT:
      // First session Finish to removal, and Discard on an unpublished WT, both wait naming the second session and counting its files as unpublished.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'con04', clock: () => clock.now() })

      // Part 1: Finish to removal with a second live session inside wt1.
      const wt1 = await harness.createWorktree('wt-con04-finish', { live: false })
      const baseRec1 = harness.record(wt1.sessionId)!
      await harness.records.put({
        sessionId: 'peer-live-1',
        kind: baseRec1.kind,
        title: 'Second session in WT1',
        agent: baseRec1.agent,
        directory: { mode: 'adHoc', path: wt1.worktreePath },
        life: 'live',
        createdAt: clock.now(),
        binding: { hostInstanceId: 'host-1', generation: 1 },
      })
      await harness.actions.flow.start(wt1.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      // Second session writes a file right before removal disposition.
      const realChanges = harness.actions.leasedManager.changes.bind(harness.actions.leasedManager)
      let wrotePeerFile = false
      harness.actions.leasedManager.changes = async (worktreePath) => {
        if (!wrotePeerFile && harness.lifecycle(wt1.sessionId)?.step === 'disposing') {
          wrotePeerFile = true
          await writeFile(join(wt1.worktreePath, 'peer-session.txt'), 'written by second live session\n', 'utf8')
        }
        return realChanges(worktreePath)
      }
      try {
        await harness.approveReview(wt1.sessionId)
      } finally {
        harness.actions.leasedManager.changes = realChanges
      }
      const finishState = harness.lifecycle(wt1.sessionId)
      t.check('Finish removal waits naming the second live session and counting its file as unpublished',
        finishState?.phase === 'waiting'
        && finishState.wait?.kind === 'removal-blocked'
        && finishState.wait.reason.includes('peer-live-1')
        && finishState.wait.reason.includes('peer-session.txt')
        && (finishState.execution?.unpublished?.sessions.includes('peer-live-1') ?? false)
        && (finishState.execution?.unpublished?.paths.includes('peer-session.txt') ?? false)
        && existsSync(wt1.worktreePath),
        JSON.stringify({ wait: finishState?.wait, unpublished: finishState?.execution?.unpublished, exists: existsSync(wt1.worktreePath) }))

      // Part 2: Discard on an unpublished WT with a second live session inside wt2.
      const wt2 = await harness.createWorktree('wt-con04-discard', { live: false })
      await writeFile(join(wt2.worktreePath, 'peer2-work.txt'), 'second live session work\n', 'utf8')
      const baseRec2 = harness.record(wt2.sessionId)!
      await harness.records.put({
        sessionId: 'peer-live-2',
        kind: baseRec2.kind,
        title: 'Second session in WT2',
        agent: baseRec2.agent,
        directory: { mode: 'adHoc', path: wt2.worktreePath },
        life: 'live',
        createdAt: clock.now(),
        binding: { hostInstanceId: 'host-1', generation: 1 },
      })
      await harness.actions.discard(wt2.sessionId)
      const discardState = harness.lifecycle(wt2.sessionId)
      t.check('Discard waits naming the second live session and counting its file as unpublished',
        discardState?.phase === 'waiting'
        && discardState.wait?.kind === 'removal-blocked'
        && discardState.wait.reason.includes('peer-live-2')
        && (discardState.execution?.unpublished?.sessions.includes('peer-live-2') ?? false)
        && (discardState.execution?.unpublished?.paths.includes('peer2-work.txt') ?? false)
        && existsSync(wt2.worktreePath),
        JSON.stringify({ wait: discardState?.wait, unpublished: discardState?.execution?.unpublished, exists: existsSync(wt2.worktreePath) }))
    },
  },
  {
    id: 'T-WS-CON-03-start',
    level: 'H',
    async run(t) {
      // F1; two Finish presses within 100 ms from window and CLI, and from CLI and peer -> one Finish; second joins it.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'con03-start', clock: () => clock.now() })
      const second = new SecondClient(harness)

      // Pair 1: window and cli
      const wt1 = await harness.createWorktree('wt-con03-win-cli', { live: false, editA: 'pair 1\n' })
      const [winRes, cliRes] = await second.concurrentStart(wt1.sessionId, 'window', 'cli')
      const state1 = harness.lifecycle(wt1.sessionId)
      t.log(`CON-03-start win+cli win=${JSON.stringify(winRes)} cli=${JSON.stringify(cliRes)} actionId=${state1?.actionId}`)
      t.check('window and CLI start one Finish and the second joins with the same actionId',
        winRes.ok && cliRes.ok
        && winRes.value.actionId !== null
        && winRes.value.actionId === cliRes.value.actionId
        && (winRes.value.joined === true) !== (cliRes.value.joined === true)
        && state1?.actionId === winRes.value.actionId,
        JSON.stringify({ winRes, cliRes, actionId: state1?.actionId }))

      // Pair 2: cli and peer
      const wt2 = await harness.createWorktree('wt-con03-cli-peer', { live: false, editA: 'pair 2\n' })
      const [cli2Res, peerRes] = await second.concurrentStart(wt2.sessionId, 'cli', 'peer')
      const state2 = harness.lifecycle(wt2.sessionId)
      t.log(`CON-03-start cli+peer cli=${JSON.stringify(cli2Res)} peer=${JSON.stringify(peerRes)} actionId=${state2?.actionId}`)
      t.check('CLI and peer start one Finish and the second joins with the same actionId',
        cli2Res.ok && peerRes.ok
        && cli2Res.value.actionId !== null
        && cli2Res.value.actionId === peerRes.value.actionId
        && (cli2Res.value.joined === true) !== (peerRes.value.joined === true)
        && state2?.actionId === cli2Res.value.actionId,
        JSON.stringify({ cli2Res, peerRes, actionId: state2?.actionId }))
    },
  },
  {
    id: 'T-WS-CON-03-approve',
    level: 'H',
    async run(t) {
      // F1; one harness at review -> approvals from window and peer -> one revision; second answer says "already approved by window".
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'con03-approve', clock: () => clock.now() })
      const second = new SecondClient(harness)
      const wt = await harness.createWorktree('wt-con03-approve', { live: false, editA: 'approved once\n' })
      const headBefore = Number((await harness.repository.run(harness.owner, ['info', '--show-item', 'revision', harness.repository.url])).trim())

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      const atReview = harness.lifecycle(wt.sessionId)
      t.check('reached review before concurrent approvals', atReview?.step === 'reviewing' && atReview.review !== undefined, JSON.stringify({ step: atReview?.step }))

      const reviewVersion = atReview!.version
      const selection = atReview!.review!.selection.map((path) => join(wt.worktreePath, path))
      const approvePress = {
        choice: 'commit' as const,
        selection,
        message: '[Fixture] Concurrent approval test',
        messageSource: 'person-local' as const,
        reviewVersion,
      }
      const [winApprove, peerApprove] = await Promise.all([
        second.press('window', wt.sessionId, approvePress),
        second.press('peer', wt.sessionId, approvePress),
      ])
      await harness.actions.settled()

      const headAfter = Number((await harness.repository.run(harness.owner, ['info', '--show-item', 'revision', harness.repository.url])).trim())
      const outcome = harness.record(wt.sessionId)?.worktreeOutcome
      t.log(`CON-03-approve win=${JSON.stringify(winApprove)} peer=${JSON.stringify(peerApprove)} head=${headBefore}->${headAfter}`)
      t.check('window approval succeeds and commits exactly one revision',
        winApprove.ok && outcome?.result === 'committed' && headAfter === headBefore + 1,
        JSON.stringify({ winApprove, outcome, headBefore, headAfter }))
      t.check('peer approval is refused with already approved by window',
        !peerApprove.ok
        && peerApprove.code === 'review-stale'
        && peerApprove.detail.includes('already approved by window'),
        JSON.stringify(peerApprove))
    },
  },
  {
    id: 'T-WS-CON-02',
    level: 'H',
    async run(t) {
      // F4; both WTs published -> start both UPDATEs at once -> serialized; never two svn updates at once; second waits naming the first.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'con02', clock: () => clock.now() })
      const wt1 = await harness.createWorktree('wt-con02-a', { live: false, editA: 'from wt1\n' })
      const wt2 = await harness.createWorktree('wt-con02-b', { live: false, editA: null })
      await writeFile(join(wt2.worktreePath, 'b.txt'), 'from wt2\n', 'utf8')
      await harness.repository.run(wt2.worktreePath, ['add', 'b.txt'])

      // Publish both WTs (let their auto-UPDATEs finish, then roll main copy back to r1 and place both at main-update so both UPDATEs start together).
      await harness.actions.flow.start(wt1.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      await harness.approveReview(wt1.sessionId, { message: '[Fixture] CON-02 wt1 publish' })

      await harness.actions.flow.start(wt2.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      await harness.approveReview(wt2.sessionId, { message: '[Fixture] CON-02 wt2 publish' })

      await harness.repository.run(harness.owner, ['update', '-r', '1'])
      for (const wt of [wt1, wt2]) {
        await harness.records.update(wt.sessionId, (rec) => ({
          ...rec,
          worktreeLifecycle: rec.worktreeLifecycle === undefined ? undefined : { ...rec.worktreeLifecycle, update: undefined, updateFailure: undefined },
          svnAction: {
            actionId: `con02-offer-${wt.sessionId}`,
            kind: 'update-main',
            stage: 'main-update',
            root: harness.owner,
            checks: [],
            checkCursor: 0,
            rootCursor: 0,
            evidence: [],
            rounds: { incoming: 0, outOfDate: 0, lock: 0 },
            requestedBy: 'window',
            startedAt: clock.now(),
          },
        }))
      }

      let activeUpdates = 0
      let maxConcurrent = 0
      let firstEntered!: () => void
      const entered = new Promise<void>((resolve) => { firstEntered = resolve })
      let releaseFirst!: () => void
      const holdFirst = new Promise<void>((resolve) => { releaseFirst = resolve })
      let updateCalls = 0
      const realRun = harness.svn.run.bind(harness.svn)
      harness.svn.run = async (cwd, args, options) => {
        const isMainUpdate = args[0] === 'update' && cwd.toLowerCase() === harness.owner.toLowerCase()
        if (isMainUpdate) {
          updateCalls += 1
          activeUpdates += 1
          maxConcurrent = Math.max(maxConcurrent, activeUpdates)
          if (updateCalls === 1) {
            firstEntered()
            await holdFirst
          }
        }
        try {
          return await realRun(cwd, args, options)
        } finally {
          if (isMainUpdate) activeUpdates -= 1
        }
      }

      const [firstStart, secondStart] = await Promise.all([
        harness.actions.update.startUpdate(wt1.sessionId, harness.owner, 'window'),
        harness.actions.update.startUpdate(wt2.sessionId, harness.owner, 'window'),
      ])
      await entered
      const starts = [
        { wt: wt1, result: firstStart },
        { wt: wt2, result: secondStart },
      ]
      const leader = starts.find((entry) => entry.result.ok && entry.result.value.queuedBehind === undefined)
      const follower = starts.find((entry) => entry.result.ok && entry.result.value.queuedBehind !== undefined)
      const queuedAction = follower === undefined ? undefined : harness.record(follower.wt.sessionId)?.svnAction
      const leaderTitle = leader === undefined ? '' : (harness.record(leader.wt.sessionId)?.title ?? leader.wt.sessionId)
      t.log(`CON-02 first=${JSON.stringify(firstStart)} second=${JSON.stringify(secondStart)} queuedBehind=${JSON.stringify(queuedAction?.queuedBehind)}`)
      t.check('both UPDATE starts succeeded, one ran first and the other queued naming it',
        firstStart.ok && secondStart.ok
        && leader !== undefined && follower !== undefined
        && follower.result.ok && follower.result.value.queuedBehind === leader.wt.sessionId
        && queuedAction?.queuedBehind?.sessionId === leader.wt.sessionId
        && queuedAction.queuedBehind.title === leaderTitle,
        JSON.stringify({ firstStart, secondStart, queuedBehind: queuedAction?.queuedBehind, leaderTitle }))

      releaseFirst()
      await harness.actions.settled()

      const aContent = await readFile(join(harness.owner, 'a.txt'), 'utf8')
      const bContent = await readFile(join(harness.owner, 'b.txt'), 'utf8')
      t.check('never two svn updates of the main copy at once and both landed after serialization',
        maxConcurrent === 1
        && updateCalls >= 2
        && harness.record(wt1.sessionId)?.svnAction === undefined
        && harness.record(wt2.sessionId)?.svnAction === undefined
        && aContent.includes('from wt1')
        && bContent.includes('from wt2'),
        JSON.stringify({ maxConcurrent, updateCalls, aContent, bContent }))
    },
  },
]
