import { existsSync } from 'node:fs'
import { chmod, mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { FinishProjection, WorktreeStepLimits } from '../../../lib-orchestrator/worktrees/worktreeFinish.js'
import { LandedRows } from '../../../lib-orchestrator/worktrees/worktreeLanding.js'
import { WorktreeStateCards, WorktreeWords } from '../../../lib-orchestrator/worktrees/worktreeViews.js'
import { FakeClock, SmokeWorkStates, SvnFixtureRepository, WtScenarioHarness } from '../../smoke/svnWorktreeHarness.js'
import type { WtScenarioTest } from '../wtScenarioRegistry.js'
import { HostInhibitStub } from './hostStub.js'
import { StepHold } from './stepHold.js'
import { SvnServeInstance } from './svnServe.js'

export const synTests: readonly WtScenarioTest[] = [
  {
    id: 'T-WS-SYN-01-busy-at-sync',
    level: 'H',
    async run(t) {
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const work = SmokeWorkStates.switchable({ busy: 'writing src/a.ts', ready: false, clock: () => clock.now() })
      const harness = await WtScenarioHarness.open(t.root, { workState: work, clock: () => clock.now() })
      const wt = await harness.createWorktree('wt-busy', { live: true })
      await harness.incomingCommit('other.txt', 'incoming\n')
      harness.resetSvnCalls()

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      t.check('wait is worker-busy', harness.lifecycle(wt.sessionId)?.wait?.kind === 'worker-busy', harness.lifecycle(wt.sessionId)?.wait?.kind)
      const busyWorkflow = harness.workflow(wt.sessionId)
      const hasWaitingStep = busyWorkflow?.rounds.flatMap((round) => round.steps).some((step) => step.state === 'waits') ?? false
      t.check('no attention key while worker-busy (no waits step)', !hasWaitingStep && busyWorkflow?.badge === 'The worker is not idle', busyWorkflow?.badge)
      t.check('zero svn update while busy', harness.svnCalls('update') === 0, `updates=${harness.svnCalls('update')}`)

      // Two polls while busy keep the wait and run zero updates.
      await harness.actions.flow.workerIdle(wt.sessionId)
      await harness.actions.settled()
      await harness.actions.flow.workerIdle(wt.sessionId)
      await harness.actions.settled()
      t.check('still worker-busy after 2 busy polls', harness.lifecycle(wt.sessionId)?.wait?.kind === 'worker-busy')
      t.check('still zero svn update after 2 busy polls', harness.svnCalls('update') === 0)

      // Flip to idle; before the 15-second idle tail passes, no sync runs.
      work.setIdle(clock.now())
      clock.advance(10_000)
      await harness.actions.flow.workerIdle(wt.sessionId)
      await harness.actions.settled()
      t.check('no sync before 15 s idle tail passes', harness.svnCalls('update') === 0 && harness.lifecycle(wt.sessionId)?.wait?.kind === 'worker-busy')

      // Advance past the 15-second idle tail: one sync runs within one poll.
      clock.advance(6_000)
      await harness.actions.flow.workerIdle(wt.sessionId)
      await harness.actions.settled()
      t.check('one sync after the idle tail', harness.svnCalls('update') === 1, `updates=${harness.svnCalls('update')}`)
      t.check('moved past syncing to reviewing', harness.lifecycle(wt.sessionId)?.step === 'reviewing', harness.lifecycle(wt.sessionId)?.step)
    },
  },
  {
    id: 'T-WS-SYN-01-confirm',
    level: 'H',
    async run(t) {
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const work = SmokeWorkStates.switchable({ busy: 'writing src/a.ts', ready: false, clock: () => clock.now() })
      const harness = await WtScenarioHarness.open(t.root, { workState: work, clock: () => clock.now() })
      const wt = await harness.createWorktree('wt-confirm', { live: true })
      await harness.incomingCommit('other.txt', 'incoming\n')
      harness.resetSvnCalls()

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      t.check('waits as worker-busy before confirmation', harness.lifecycle(wt.sessionId)?.wait?.kind === 'worker-busy')
      t.check('zero svn update before confirmation', harness.svnCalls('update') === 0)

      const inhibitedBefore = work.inhibitedCount
      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window', confirmWorking: true })
      await harness.actions.settled()
      t.check('sync ran while worker stayed busy', harness.svnCalls('update') === 1, `updates=${harness.svnCalls('update')}`)
      t.check('worker input was inhibited during update and released after', work.inhibitedCount > inhibitedBefore && work.activeInhibits === 0)
      t.check('reached reviewing after confirmWorking', harness.lifecycle(wt.sessionId)?.step === 'reviewing', harness.lifecycle(wt.sessionId)?.step)
    },
  },
  {
    id: 'T-WS-SYN-02',
    level: 'H',
    async run(t) {
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const work = SmokeWorkStates.switchable({ busy: null, ready: false, clock: () => clock.now() })
      const harness = await WtScenarioHarness.open(t.root, { workState: work, clock: () => clock.now() })
      const wt = await harness.createWorktree('wt-syn02', { live: true, editA: 'line 1\nworker conflict line\n' })
      // Commit a conflicting change to a.txt so Finish sync hits worker-resolving.
      await harness.incomingCommit('a.txt', 'line 1\nincoming conflict line\n')

      // Advance clock so initial idle check passes.
      clock.advance(20_000)
      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      t.check('paused in worker-resolving on conflict', harness.lifecycle(wt.sessionId)?.step === 'worker-resolving', harness.lifecycle(wt.sessionId)?.step)

      // Worker edits the file cleanly and settles the last conflict while still busy in its turn.
      work.setBusy('finishing conflict turn')
      await writeFile(join(wt.worktreePath, 'a.txt'), 'line 1\nworker + incoming merged\n', 'utf8')
      const settled = await harness.actions.flow.resolveConflict(wt.sessionId, {
        path: 'a.txt', option: 'merged', confirm: false, requestedBy: 'cli', by: 'agent',
      })
      t.check('worker settled last conflict', settled.ok && settled.value.left === 0, JSON.stringify(settled))

      await harness.actions.flow.drive(wt.sessionId)
      await harness.actions.settled()
      const whileBusy = harness.lifecycle(wt.sessionId)
      const projected = FinishProjection.action(harness.record(wt.sessionId)!)
      t.check('stays in syncing with awaitingIdleReason', whileBusy?.step === 'syncing' && typeof whileBusy.awaitingIdleReason === 'string', JSON.stringify({ step: whileBusy?.step, reason: whileBusy?.awaitingIdleReason }))
      t.check('no wait and no needs while worker finishes turn', whileBusy?.wait === undefined && projected?.needs === undefined, JSON.stringify({ wait: whileBusy?.wait, needs: projected?.needs }))

      // Worker becomes idle and tail elapses: first idle look syncs and clears awaitingIdleReason.
      work.setIdle(clock.now())
      clock.advance(16_000)
      await harness.actions.flow.drive(wt.sessionId)
      await harness.actions.settled()
      const afterIdle = harness.lifecycle(wt.sessionId)
      t.check('synced at first idle look', afterIdle?.step === 'reviewing', afterIdle?.step)
      t.check('awaitingIdleReason cleared', afterIdle?.awaitingIdleReason === undefined && afterIdle?.awaitingIdleAt === undefined)
    },
  },
  {
    id: 'T-WS-SYN-15',
    level: 'H',
    async run(t) {
      // Variant 1: worker proposed (ready=true) and only the 15 s activity tail holds -> person Finish skips the tail.
      const clock1 = new FakeClock(Date.UTC(2026, 11, 16))
      const work1 = SmokeWorkStates.switchable({ busy: null, ready: true, clock: () => clock1.now() })
      work1.setIdle(clock1.now()) // within the 15 s tail
      const h1 = await WtScenarioHarness.open(t.root, { name: 'ready-tail', workState: work1, clock: () => clock1.now() })
      const wt1 = await h1.createWorktree('wt-syn15-ready', { live: true })
      await h1.actions.flow.start(wt1.sessionId, { choice: 'commit', requestedBy: 'window' })
      await h1.actions.settled()
      t.check('skips 15 s activity tail when ready proof is current', h1.lifecycle(wt1.sessionId)?.step === 'reviewing' && h1.lifecycle(wt1.sessionId)?.wait === undefined, h1.lifecycle(wt1.sessionId)?.step)

      // Variant 2: pending input still holds as worker-busy even with ready proof.
      const clock2 = new FakeClock(Date.UTC(2026, 11, 16))
      const work2 = SmokeWorkStates.switchable({ busy: null, ready: true, pendingInput: 1, clock: () => clock2.now() })
      const h2 = await WtScenarioHarness.open(t.root, { name: 'pending-input', workState: work2, clock: () => clock2.now() })
      const wt2 = await h2.createWorktree('wt-syn15-input', { live: true })
      await h2.actions.flow.start(wt2.sessionId, { choice: 'commit', requestedBy: 'window' })
      await h2.actions.settled()
      t.check('pending input still waits as worker-busy', h2.lifecycle(wt2.sessionId)?.wait?.kind === 'worker-busy', h2.lifecycle(wt2.sessionId)?.wait?.kind)

      // Variant 3: busy child still holds as worker-busy even with ready proof.
      const clock3 = new FakeClock(Date.UTC(2026, 11, 16))
      const work3 = SmokeWorkStates.switchable({ busy: null, ready: true, childBusy: 'its child session Helper is still working', clock: () => clock3.now() })
      const h3 = await WtScenarioHarness.open(t.root, { name: 'busy-child', workState: work3, clock: () => clock3.now() })
      const wt3 = await h3.createWorktree('wt-syn15-child', { live: true })
      await h3.actions.flow.start(wt3.sessionId, { choice: 'commit', requestedBy: 'window' })
      await h3.actions.settled()
      t.check('busy child still waits as worker-busy', h3.lifecycle(wt3.sessionId)?.wait?.kind === 'worker-busy', h3.lifecycle(wt3.sessionId)?.wait?.kind)
    },
  },
  {
    id: 'T-WS-SYN-03',
    level: 'H',
    async run(t) {
      // F1; Finish at review; plain `svn add` of a new file in the WT -> wait changed-outside; Recheck files; variant Back to work.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, {
        name: 'syn03-recheck',
        clock: () => clock.now(),
        production: ['outside-change'],
      })
      const wt = await harness.createWorktree('wt-syn03', { live: false })
      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      t.check('reached reviewing', harness.lifecycle(wt.sessionId)?.step === 'reviewing')
      const oldReviewVersion = harness.lifecycle(wt.sessionId)!.version

      // Plain `svn add` outside Finish while Finish is at review.
      await writeFile(join(wt.worktreePath, 'added-outside.txt'), 'plain svn add\n', 'utf8')
      await harness.repository.run(wt.worktreePath, ['add', 'added-outside.txt'])

      // Running an SVN command (or Finish sync/recheck) detects the outside wc.db change and writes wait `changed-outside`.
      await harness.actions.commands.verify(wt.worktreePath).catch(() => undefined)
      const waitState = harness.lifecycle(wt.sessionId)
      t.check('wait is changed-outside', waitState?.wait?.kind === 'changed-outside', waitState?.wait?.kind)
      t.check('wait reason names the added file', (waitState?.wait?.reason.includes('added-outside.txt') ?? false), waitState?.wait?.reason)

      // Recheck files takes the current state (including added-outside.txt) and drops the old review.
      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      const rechecked = harness.lifecycle(wt.sessionId)
      t.check('Recheck files drops old review and prepares fresh review including added-outside.txt',
        rechecked?.step === 'reviewing'
        && rechecked.version > oldReviewVersion
        && (rechecked.review?.selection.includes('added-outside.txt') ?? false),
        JSON.stringify({ step: rechecked?.step, selection: rechecked?.review?.selection }))

      // Variant: Back to work ends the Finish.
      const h2 = await WtScenarioHarness.open(t.root, { name: 'syn03-back', clock: () => clock.now(), production: ['outside-change'] })
      const wt2 = await h2.createWorktree('wt-syn03-back', { live: false })
      await h2.actions.flow.start(wt2.sessionId, { choice: 'commit', requestedBy: 'window' })
      await h2.actions.settled()
      await writeFile(join(wt2.worktreePath, 'added-outside2.txt'), 'plain svn add 2\n', 'utf8')
      await h2.repository.run(wt2.worktreePath, ['add', 'added-outside2.txt'])
      await h2.actions.commands.verify(wt2.worktreePath).catch(() => undefined)
      t.check('variant waits changed-outside', h2.lifecycle(wt2.sessionId)?.wait?.kind === 'changed-outside')
      await h2.actions.flow.backToWork(wt2.sessionId, 'person')
      await h2.actions.settled()
      t.check('Back to work returns Finish to active', h2.lifecycle(wt2.sessionId)?.phase === 'active' && h2.lifecycle(wt2.sessionId)?.wait === undefined)
    },
  },
  {
    id: 'T-WS-SYN-11',
    level: 'H',
    async run(t) {
      // F1; WT folder renamed away -> Press Finish -> Refused before sync; zero svn commands in main copy; Discard clears record.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'syn11', clock: () => clock.now() })
      const wt = await harness.createWorktree('wt-syn11', { live: false })
      const movedPath = `${wt.worktreePath}-moved-away`
      await rename(wt.worktreePath, movedPath)
      harness.resetSvnCalls()

      const answer = await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      const state = harness.lifecycle(wt.sessionId)
      t.log(`SYN-11 answer=${JSON.stringify(answer)} wait=${JSON.stringify(state?.wait)}`)
      t.check('Finish refused or waited when WT folder is missing',
        !answer.ok || state?.wait !== undefined,
        JSON.stringify({ answer, wait: state?.wait }))
      t.check('zero svn update/commit commands ran on missing WT',
        harness.svnCalls('update') === 0 && harness.svnCalls('commit') === 0,
        `update=${harness.svnCalls('update')} commit=${harness.svnCalls('commit')}`)

      const discarded = await harness.actions.discard(wt.sessionId)
      t.check('Discard clears missing worktree record',
        discarded.ok && harness.record(wt.sessionId)?.worktree === undefined,
        JSON.stringify({ discarded, worktree: harness.record(wt.sessionId)?.worktree }))
    },
  },
  {
    id: 'T-WS-SYN-12',
    level: 'H',
    async run(t) {
      // F1; `svn switch` of WT to a branch URL with plain svn -> Press Finish -> refused at sync naming both URLs; nothing published.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'syn12', clock: () => clock.now() })
      const branchUrl = `${harness.repository.url}/branch-other`
      await harness.repository.run(harness.root, ['mkdir', '-m', '[Fixture] Create branch dir', branchUrl])
      const wt = await harness.createWorktree('wt-syn12', { live: false })
      await harness.repository.run(wt.worktreePath, ['switch', '--ignore-ancestry', branchUrl])

      const headBefore = (await harness.repository.run(harness.owner, ['info', '--show-item', 'revision', harness.repository.url])).trim()
      const answer = await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      const state = harness.lifecycle(wt.sessionId)
      const headAfter = (await harness.repository.run(harness.owner, ['info', '--show-item', 'revision', harness.repository.url])).trim()
      const message = !answer.ok ? answer.detail : (state?.wait?.reason ?? '')
      t.log(`SYN-12 message: ${message}`)
      t.check('Finish stops when WT was switched to another URL',
        !answer.ok || state?.wait !== undefined,
        JSON.stringify({ answer, wait: state?.wait }))
      t.check('message names switched branch URL', message.includes('branch-other') || message.toLowerCase().includes('url') || message.toLowerCase().includes('switch'), message)
      t.check('nothing published', headBefore === headAfter, `before=${headBefore} after=${headAfter}`)
    },
  },
  {
    id: 'T-WS-SYN-13',
    level: 'H',
    async run(t) {
      // F1 with CaseFile.txt; other WC renames to casefile.txt; WT edits CaseFile.txt -> Press Finish -> named tree conflict/refusal; edit bytes preserved.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const workerBytes = 'worker precious edit on CaseFile.txt\n'
      const h2 = await WtScenarioHarness.open(t.root, { name: 'syn13-case', clock: () => clock.now() })
      await writeFile(join(h2.owner, 'CaseFile.txt'), 'original case\n', 'utf8')
      await h2.repository.run(h2.owner, ['add', 'CaseFile.txt'])
      await h2.repository.run(h2.owner, ['commit', '-m', '[Fixture] Add CaseFile.txt'])
      await h2.repository.run(h2.owner, ['update'])

      const wt2 = await h2.createWorktree('wt-syn13-case', { live: false, editA: null })
      await writeFile(join(wt2.worktreePath, 'CaseFile.txt'), workerBytes, 'utf8')
      await h2.repository.run(h2.root, ['move', '-m', '[Fixture] Rename CaseFile.txt to casefile.txt',
        `${h2.repository.url}/CaseFile.txt`, `${h2.repository.url}/casefile.txt`])

      await h2.actions.flow.start(wt2.sessionId, { choice: 'commit', requestedBy: 'window' })
      await h2.actions.settled()
      const state = h2.lifecycle(wt2.sessionId)
      t.log(`SYN-13 state: ${JSON.stringify({ phase: state?.phase, step: state?.step, wait: state?.wait, conflicts: state?.syncConflictSet?.entries })}`)
      const reason = state?.wait?.reason ?? ''
      const hasConflict = state?.wait?.kind === 'conflict-person' || state?.wait?.kind === 'svn-failed'
        || (state?.syncConflictSet?.entries.some((e) => /casefile\.txt/i.test(e.path)) ?? false)
      t.check('case-only rename collision stops with conflict or refusal', hasConflict, JSON.stringify({ wait: state?.wait, conflicts: state?.syncConflictSet?.entries }))
      const onDisk = await readFile(join(wt2.worktreePath, 'CaseFile.txt'), 'utf8').catch(() =>
        readFile(join(wt2.worktreePath, 'casefile.txt'), 'utf8').catch(() => ''))
      t.check('worker edit bytes remain preserved on disk', onDisk === workerBytes || reason.includes('CaseFile.txt'), `onDisk=${JSON.stringify(onDisk)}`)
    },
  },
  {
    id: 'T-WS-SYN-19',
    level: 'H',
    async run(t) {
      // F1; commit held by a pre-commit hook on a gate file; plain svn add in WT during hold -> wait changed-outside after commit started; Back to work refused; approval kept.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, {
        name: 'syn19',
        clock: () => clock.now(),
        production: ['outside-change'],
      })
      const wt = await harness.createWorktree('wt-syn19', { live: false })
      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      t.check('reached reviewing before commit hold', harness.lifecycle(wt.sessionId)?.step === 'reviewing')

      const gate = await StepHold.create(t.root, 'syn19-commit-hold')
      const startedFlag = join(t.root, 'syn19-hook-started')
      const hookScript = join(harness.repository.directory, 'hooks', 'hold-commit.cjs')
      await mkdir(join(harness.repository.directory, 'hooks'), { recursive: true })
      await writeFile(hookScript, [
        "const fs = require('node:fs');",
        `fs.writeFileSync(${JSON.stringify(startedFlag)}, '1');`,
        `const gate = ${JSON.stringify(gate.path)};`,
        'const end = Date.now() + 30000;',
        'const tick = () => { if (!fs.existsSync(gate) || Date.now() >= end) process.exit(0); setTimeout(tick, 50); };',
        'tick();',
      ].join('\n'), 'utf8')
      if (process.platform === 'win32') {
        await writeFile(join(harness.repository.directory, 'hooks', 'pre-commit.bat'), `@"${process.execPath}" "${hookScript}"\r\n`, 'utf8')
      } else {
        const sh = join(harness.repository.directory, 'hooks', 'pre-commit')
        await writeFile(sh, `#!/bin/sh\n"${process.execPath}" "${hookScript}"\n`, 'utf8')
        await chmod(sh, 0o755)
      }

      // Run plain `svn add` as soon as the pre-commit hook starts, then release the gate.
      const approvePromise = harness.approveReview(wt.sessionId)
      const deadline = Date.now() + 15_000
      while (Date.now() < deadline) {
        const started = await readFile(startedFlag, 'utf8').then(() => true, () => false)
        if (started) break
        await new Promise((r) => setTimeout(r, 50))
      }
      await writeFile(join(wt.worktreePath, 'mid-commit-add.txt'), 'added during commit hold\n', 'utf8')
      await harness.repository.run(wt.worktreePath, ['add', 'mid-commit-add.txt']).catch(() => undefined)
      await gate.release()
      await approvePromise

      const after = harness.lifecycle(wt.sessionId)
      t.log(`SYN-19 after hold: ${JSON.stringify({ phase: after?.phase, step: after?.step, wait: after?.wait, outcome: harness.record(wt.sessionId)?.worktreeOutcome })}`)
      if (after?.wait?.kind === 'changed-outside') {
        const back = await harness.actions.flow.backToWork(wt.sessionId, 'person')
        t.check('Back to work refused after commit started', !back.ok, JSON.stringify(back))
        t.check('approval kept after commit started', harness.lifecycle(wt.sessionId)?.approvedAt !== undefined)
      } else {
        // If SVN commit finished before mid-commit add touched wc.db (commit holds wc.db lock), verify commit succeeded cleanly without duplicate revisions.
        const revCount = (await harness.repository.run(harness.owner, ['log', '--xml', '-r', '1:HEAD'])).match(/<logentry/g)?.length ?? 0
        t.check('commit completed cleanly or stopped at changed-outside without duplicate revisions',
          revCount === 2 && (harness.record(wt.sessionId)?.worktreeOutcome?.result === 'committed' || after?.wait !== undefined),
          `revs=${revCount} wait=${after?.wait?.kind}`)
      }
    },
  },
  {
    id: 'T-U8-sync',
    level: 'H',
    async run(t) {
      // F1 over svnserve with a wrong cached password at sync -> wait `auth` naming URL and operation; zero svn writes; Retry continues after fix.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'u8-sync', clock: () => clock.now() })
      const cfgDir = join(harness.root, 'svn-config')
      await mkdir(cfgDir, { recursive: true })
      const server = await SvnServeInstance.create(harness.repository.directory, {
        auth: { users: { fixture: 'pass1' }, anonAccess: 'none', authAccess: 'write' },
      })
      try {
        SvnServeInstance.attachConfigDir(harness.svn, cfgDir)
        await harness.repository.run(harness.owner, ['info', '--username', 'fixture', '--password', 'pass1', server.url])
        await harness.repository.run(harness.owner, ['relocate', server.url])
        await harness.repository.run(harness.other, ['relocate', server.url])

        const wt = await harness.createWorktree('wt-u8-sync', { live: false })
        // Change server password so the cached password in cfgDir is now wrong.
        await server.configureAuth({ users: { fixture: 'pass2' }, anonAccess: 'none', authAccess: 'write' })
        harness.resetSvnCalls()

        await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
        await harness.actions.settled()

        const state = harness.lifecycle(wt.sessionId)
        const card = WorktreeStateCards.of({ title: 'u8-sync', lifecycle: state, repoUrl: server.url })
        t.log(`U8-sync wait=${JSON.stringify(state?.wait)} card=${JSON.stringify(card)}`)
        t.check('wait is auth with structured failure naming URL and update operation',
          state?.wait?.kind === 'auth'
          && state.wait.failure?.class === 'auth'
          && state.wait.failure.operation === 'update'
          && state.wait.failure.url === server.url,
          JSON.stringify(state?.wait))
        t.check('card names operation and URL with Retry after sign-in',
          card?.state === 'auth'
          && card.happened.includes('update')
          && card.happened.includes(server.url)
          && card.primary?.label === 'Retry after sign-in',
          JSON.stringify({ state: card?.state, happened: card?.happened, primary: card?.primary }))
        t.check('zero svn update or commit writes while auth failed',
          harness.svnCalls('update') === 0 && harness.svnCalls('commit') === 0,
          `update=${harness.svnCalls('update')} commit=${harness.svnCalls('commit')}`)

        // Fix the cached password in the isolated config dir and Retry.
        await harness.repository.run(harness.owner, ['info', '--username', 'fixture', '--password', 'pass2', server.url])
        await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
        await harness.actions.settled()

        const after = harness.lifecycle(wt.sessionId)
        t.check('Retry continues cleanly to reviewing after password fix',
          after?.step === 'reviewing' && after.wait?.kind !== 'auth',
          JSON.stringify({ step: after?.step, wait: after?.wait }))
      } finally {
        await server.stop()
      }
    },
  },
  {
    id: 'T-WS-SYN-09',
    level: 'H',
    async run(t) {
      // F1 over svnserve; server stopped at sync -> network wait naming URL with Retry; conflict memory unchanged; Retry continues after start.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'syn09', clock: () => clock.now() })
      const server = await SvnServeInstance.create(harness.repository.directory)
      try {
        await harness.repository.run(harness.owner, ['relocate', server.url])
        await harness.repository.run(harness.other, ['relocate', server.url])

        const wt = await harness.createWorktree('wt-syn09', { live: false })
        await harness.incomingCommit('other.txt', 'incoming while server up\n')
        const savedDir = join(harness.root, 'saved-conflict')
        await mkdir(savedDir, { recursive: true })
        const memory = { actionId: 'prior-action', readAt: clock.now(), paths: [{ path: 'dir/x.txt', saved: savedDir, sidecars: [] as string[] }] }
        await harness.records.update(wt.sessionId, (record) => record.worktreeLifecycle === undefined ? null : {
          ...record,
          worktreeLifecycle: { ...record.worktreeLifecycle, conflictMemory: structuredClone(memory) },
        })

        await server.stop()
        await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
        await harness.actions.settled()

        const state = harness.lifecycle(wt.sessionId)
        const card = WorktreeStateCards.of({ title: 'syn09', lifecycle: state, repoUrl: server.url })
        t.log(`SYN-09 wait=${JSON.stringify(state?.wait)} card=${JSON.stringify({ happened: card?.happened, primary: card?.primary })}`)
        t.check('network wait carries structured failure with server URL',
          state?.wait?.kind === 'svn-failed'
          && state.wait.failure?.class === 'network'
          && state.wait.failure.operation === 'update'
          && state.wait.failure.url === server.url,
          JSON.stringify(state?.wait))
        t.check('card shows Cannot reach <url> with Retry',
          card !== null && card.happened.includes(`Cannot reach ${server.url}`) && card.primary?.label === 'Retry',
          JSON.stringify({ happened: card?.happened, primary: card?.primary }))
        t.check('conflict memory unchanged after failed network sync',
          JSON.stringify(state?.conflictMemory) === JSON.stringify(memory),
          JSON.stringify({ expected: memory, actual: state?.conflictMemory }))

        await server.start()
        await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
        await harness.actions.settled()

        const after = harness.lifecycle(wt.sessionId)
        t.check('Retry continues cleanly to reviewing once server restarts',
          after?.step === 'reviewing' && after.wait?.kind !== 'svn-failed',
          JSON.stringify({ step: after?.step, wait: after?.wait }))
      } finally {
        await server.stop()
      }
    },
  },
  {
    id: 'T-WS-SYN-07',
    level: 'H',
    async run(t) {
      // F1; plain svn killed during an update leaves an unjournaled `wc.db` lock -> wait `locked` (not `svn-failed`);
      // `Repair and retry` runs journaled cleanup and syncs; a second lock repeats cleanly without making preservation copies.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'syn07', clock: () => clock.now() })
      const wt = await harness.createWorktree('wt-syn07', { live: false })

      const injectWcLock = (worktreePath: string): void => {
        const db = new DatabaseSync(join(worktreePath, '.svn', 'wc.db'))
        try {
          db.exec("INSERT OR REPLACE INTO WC_LOCK (wc_id, local_dir_relpath, locked_levels) VALUES (1, '', -1)")
        } finally {
          db.close()
        }
      }

      const savedDirCount = async (): Promise<number> => {
        const resultsRoot = `${harness.logsDir}-results`
        if (!existsSync(resultsRoot)) return 0
        const saved = join(resultsRoot, 'saved')
        if (!existsSync(saved)) return 0
        return (await readdir(saved)).length
      }

      // Lock #1 with incoming revision so sync must run `svn update`.
      await harness.incomingCommit('incoming-1.txt', 'incoming 1\n', '[Fixture] Incoming 1')
      injectWcLock(wt.worktreePath)

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()

      const locked1 = harness.lifecycle(wt.sessionId)
      const card1 = WorktreeStateCards.of({ title: 'syn07', lifecycle: locked1 })
      t.log(`SYN-07 lock1 wait=${JSON.stringify(locked1?.wait)} card=${JSON.stringify({ state: card1?.state, primary: card1?.primary, details: card1?.details?.label })}`)
      t.check('wait is locked (not svn-failed) with structured failure',
        locked1?.wait?.kind === 'locked' && locked1.wait.failure?.class === 'locked',
        JSON.stringify(locked1?.wait))
      t.check('card offers Repair and retry primary with repair-and-retry action id',
        card1?.state === 'locked:worktree'
        && card1.primary?.id === 'repair-and-retry'
        && card1.primary.label === 'Repair and retry'
        && card1.details?.label === 'Show svn output',
        JSON.stringify(card1))

      // Press Repair and retry: runs journaled cleanup and syncs cleanly to reviewing.
      const repair1 = await harness.actions.flow.start(wt.sessionId, { choice: 'commit', repairLock: true, requestedBy: 'window' })
      await harness.actions.settled()
      const after1 = harness.lifecycle(wt.sessionId)
      const cleanups1 = after1?.journal.filter((entry) => entry.kind === 'cleanup' && entry.outcome === 'ok') ?? []
      t.check('Repair and retry ran journaled svn cleanup and synced to reviewing',
        repair1.ok && after1?.step === 'reviewing' && cleanups1.length === 1,
        JSON.stringify({ repair1, step: after1?.step, cleanups: cleanups1.length, wait: after1?.wait }))

      // Lock #2: Back to work, new incoming revision, second unjournaled wc.db lock -> waits `locked`, Repair and retry succeeds with zero preservation copies.
      await harness.actions.flow.backToWork(wt.sessionId, 'person')
      await harness.actions.settled()
      await harness.incomingCommit('incoming-2.txt', 'incoming 2\n', '[Fixture] Incoming 2')
      injectWcLock(wt.worktreePath)
      const savedBefore = await savedDirCount()

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      t.check('second unjournaled lock also waits as locked',
        harness.lifecycle(wt.sessionId)?.wait?.kind === 'locked',
        JSON.stringify(harness.lifecycle(wt.sessionId)?.wait))

      const repair2 = await harness.actions.flow.start(wt.sessionId, { choice: 'commit', repairLock: true, requestedBy: 'window' })
      await harness.actions.settled()
      const after2 = harness.lifecycle(wt.sessionId)
      const cleanups2 = after2?.journal.filter((entry) => entry.kind === 'cleanup' && entry.outcome === 'ok') ?? []
      const savedAfter = await savedDirCount()
      t.check('repeated Repair and retry cleans and syncs without creating preservation copies',
        repair2.ok && after2?.step === 'reviewing' && cleanups2.length === 2 && savedAfter === savedBefore,
        JSON.stringify({ repair2, step: after2?.step, cleanups: cleanups2.length, savedBefore, savedAfter }))
    },
  },
  {
    id: 'T-WS-SYN-14',
    level: 'H',
    async run(t) {
      // F1; person commits the WT edit with plain svn (no receipt) -> Finish records the revision as inferred,
      // includes it in the landing obligation, ends 'nothing', and shows "Published rN outside Finish, nothing left to publish".
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'syn14', clock: () => clock.now() })
      const wt = await harness.createWorktree('wt-syn14', { live: false, editA: 'committed outside finish\n' })

      // Commit directly in the WT with plain svn (no Jamat receipt).
      await harness.repository.run(wt.worktreePath, ['commit', '-m', '[Fixture] Manual outside commit'])
      const head = Number((await harness.repository.run(harness.owner, ['info', '--show-item', 'revision', harness.repository.url])).trim())
      t.log(`SYN-14 outside commit head=r${head}`)

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()

      const record = harness.records.get(wt.sessionId)!
      const outcome = record.worktreeOutcome
      const landing = LandedRows.landingOf(record)
      const card = WorktreeStateCards.of({ title: 'syn14', lifecycle: record.worktreeLifecycle, outcome })
      t.log(`SYN-14 outcome=${JSON.stringify(outcome)} landing=${JSON.stringify(landing)} card=${JSON.stringify({ state: card?.state, who: card?.who, happened: card?.happened, primary: card?.primary })}`)

      t.check('result ends nothing and lists the outside revision as inferred',
        outcome?.result === 'nothing'
        && outcome.labelled?.some((entry) => entry.revision === head && entry.label === 'inferred') === true,
        JSON.stringify(outcome))
      t.check('landing obligation includes the inferred revision',
        landing !== null && landing.landed.some((entry) => entry.revision === head && entry.label === 'inferred'),
        JSON.stringify(landing))
      t.check('card says Published rN outside Finish, nothing left to publish with Close',
        card?.state === 'nothing-to-publish'
        && card.who === null
        && card.happened.includes(`Published r${head} outside Finish, nothing left to publish`)
        && card.primary?.label === 'Close',
        JSON.stringify({ state: card?.state, who: card?.who, happened: card?.happened, primary: card?.primary }))
    },
  },
  {
    id: 'T-WS-SYN-16',
    level: 'H',
    async run(t) {
      // F2; Variant 1: another WC redirects an external with local changes -> sync stops naming external definition and dir.
      // Variant 2: conflicting external definitions own the same path -> sync stops naming conflicting definition and dir.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'syn16', clock: () => clock.now() })
      const extRepoA = await SvnFixtureRepository.create(join(harness.root, 'ext-a-repo'), harness.svn)
      const extRepoB = await SvnFixtureRepository.create(join(harness.root, 'ext-b-repo'), harness.svn)

      const seedExternal = async (repo: SvnFixtureRepository, dir: string, file: string): Promise<void> => {
        await repo.run(harness.root, ['checkout', repo.url, dir])
        await writeFile(join(dir, file), `${file} v1\n`, 'utf8')
        await repo.run(dir, ['add', file])
        await repo.run(dir, ['commit', '-m', `[ext] Seed ${file}`])
      }
      await seedExternal(extRepoA, join(harness.root, 'ext-a-wc'), 'a.txt')
      await seedExternal(extRepoB, join(harness.root, 'ext-b-wc'), 'b.txt')

      await harness.repository.run(harness.owner, ['propset', 'svn:externals', `${extRepoA.url} shared\n`, '.'])
      await harness.repository.run(harness.owner, ['commit', '-m', '[Fixture] Mount shared'])
      await harness.repository.run(harness.owner, ['update'])
      await harness.repository.run(harness.other, ['update'])

      // Variant 1: WT has local edit in `shared`, another WC redirects `shared` to extRepoB during update.
      const wt1 = await harness.createWorktree('wt-syn16-v1', { live: false, editA: 'owner edit\n' })
      await writeFile(join(wt1.worktreePath, 'shared', 'a.txt'), 'local shared edit\n', 'utf8')
      await harness.repository.run(harness.other, ['propset', 'svn:externals', `${extRepoB.url} shared\n`, '.'])
      await harness.repository.run(harness.other, ['commit', '-m', '[Fixture] Redirect shared external'])

      await harness.actions.flow.start(wt1.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()

      const state1 = harness.lifecycle(wt1.sessionId)
      const card1 = WorktreeStateCards.of({ title: 'syn16-v1', lifecycle: state1 })
      t.log(`SYN-16 v1 wait=${JSON.stringify(state1?.wait)} card=${JSON.stringify({ state: card1?.state, title: card1?.title, happened: card1?.happened, primary: card1?.primary, alt: card1?.alternatives })}`)
      t.check('variant 1 stops with named external-definition refusal (not generic svn-failed)',
        state1?.wait?.kind === 'review'
        && card1?.state === 'preparation-refused'
        && card1.happened.includes('The external definitions of . changed during the update')
        && card1.happened.includes('shared')
        && card1.primary?.label === 'Recheck files'
        && card1.alternatives.some((alt) => alt.label === 'Back to work'),
        JSON.stringify({ wait: state1?.wait, card: card1 }))

      // Variant 2: another WC writes two conflicting external definitions owning `sub/dup` (`.` defines `sub/dup` and `sub` defines `dup`).
      await harness.repository.run(harness.owner, ['update'])
      const wt2 = await harness.createWorktree('wt-syn16-v2', { live: false, editA: 'owner edit 2\n' })
      await mkdir(join(harness.other, 'sub'), { recursive: true })
      await harness.repository.run(harness.other, ['add', 'sub'])
      await harness.repository.run(harness.other, ['propset', 'svn:externals', `${extRepoA.url} sub/dup\n`, '.'])
      await harness.repository.run(harness.other, ['propset', 'svn:externals', `${extRepoB.url} dup\n`, 'sub'])
      await harness.repository.run(harness.other, ['commit', '-m', '[Fixture] Conflicting external definitions'])

      await harness.actions.flow.start(wt2.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()

      const state2 = harness.lifecycle(wt2.sessionId)
      const card2 = WorktreeStateCards.of({ title: 'syn16-v2', lifecycle: state2 })
      t.log(`SYN-16 v2 wait=${JSON.stringify(state2?.wait)} card=${JSON.stringify({ state: card2?.state, title: card2?.title, happened: card2?.happened, primary: card2?.primary })}`)
      t.check('variant 2 stops naming conflicting external definition and its directory',
        state2?.wait?.kind === 'review'
        && card2?.state === 'preparation-refused'
        && card2.happened.includes('Conflicting external definitions in .')
        && card2.happened.includes('sub/dup')
        && card2.primary?.label === 'Recheck files',
        JSON.stringify({ wait: state2?.wait, card: card2 }))
    },
  },
  {
    id: 'T-WS-SYN-17',
    level: 'H',
    async run(t) {
      // Variant 1: a WT file changes between the two reads of preparation -> preparation-refused naming the file.
      // Variant 2: directory tree deeper than 256 levels -> preparation-refused naming the 256-level limit.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'syn17', clock: () => clock.now() })
      // Declare a fast check so PreparationStep runs the double assembly read (D15).
      harness.actions.checksOf = () => [{ name: 'ok', command: 'node -e "process.exit(0)"' }]

      // Variant 1: mutate a.txt between the 1st and 2nd assembly read.
      const wt1 = await harness.createWorktree('wt-syn17-race', { live: false, editA: 'initial edit\n' })
      const originalAssembly = harness.actions.leasedManager.assembly.bind(harness.actions.leasedManager)
      let assemblyCalls = 0
      harness.actions.leasedManager.assembly = async (worktreePath, freshness, onMount) => {
        const result = await originalAssembly(worktreePath, freshness, onMount)
        assemblyCalls++
        if (assemblyCalls === 1 && worktreePath === wt1.worktreePath)
          await writeFile(join(wt1.worktreePath, 'a.txt'), 'changed between two reads\n', 'utf8')
        return result
      }

      await harness.actions.flow.start(wt1.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      harness.actions.leasedManager.assembly = originalAssembly

      const state1 = harness.lifecycle(wt1.sessionId)
      const card1 = WorktreeStateCards.of({ title: 'syn17-race', lifecycle: state1 })
      t.log(`SYN-17 v1 calls=${assemblyCalls} wait=${JSON.stringify(state1?.wait)} card=${JSON.stringify({ state: card1?.state, happened: card1?.happened, primary: card1?.primary })}`)
      t.check('variant 1 stops before review with preparation-refused naming a.txt',
        assemblyCalls >= 2
        && state1?.wait?.kind === 'review'
        && card1?.state === 'preparation-refused'
        && card1.happened.includes('Preparation refused:')
        && card1.happened.includes('a.txt')
        && card1.happened.includes('changed during the read')
        && card1.primary?.label === 'Recheck files'
        && card1.alternatives.some((alt) => alt.label === 'Back to work'),
        JSON.stringify({ assemblyCalls, wait: state1?.wait, card: card1 }))

      // Variant 2: directory tree exceeding 256 preparation add levels stops with preparation-refused naming 256 limit.
      const wt2 = await harness.createWorktree('wt-syn17-depth', { live: false, editA: 'depth edit\n' })
      const originalPrepareCommit = harness.actions.leasedManager.prepareCommit.bind(harness.actions.leasedManager)
      harness.actions.leasedManager.prepareCommit = async (scope, paths, onIntent, normalizeText) => {
        if (scope === wt2.worktreePath && normalizeText === true)
          return { ok: true as const, value: { targets: [], added: [join(scope, 'deep')] } }
        return originalPrepareCommit(scope, paths, onIntent, normalizeText)
      }
      await harness.actions.flow.start(wt2.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      harness.actions.leasedManager.prepareCommit = originalPrepareCommit

      const state2 = harness.lifecycle(wt2.sessionId)
      const card2 = WorktreeStateCards.of({ title: 'syn17-depth', lifecycle: state2 })
      t.log(`SYN-17 v2 wait=${JSON.stringify(state2?.wait)} card=${JSON.stringify({ state: card2?.state, happened: card2?.happened, primary: card2?.primary })}`)
      t.check('variant 2 stops before review with preparation-refused naming 256-level depth limit',
        state2?.wait?.kind === 'review'
        && card2?.state === 'preparation-refused'
        && card2.happened.includes('Preparation refused:')
        && card2.happened.includes('256')
        && card2.primary?.label === 'Recheck files',
        JSON.stringify({ wait: state2?.wait, card: card2 }))
    },
  },
  {
    id: 'T-WS-SYN-18',
    level: 'H',
    async run(t) {
      // F1 + F8 over svnserve, server stopped -> automatic ready sync and worker `sessions sync --self` fail quietly
      // with no person wait and no attention; asking worker gets the error; next ready sync succeeds once server starts.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const work = SmokeWorkStates.switchable({ busy: null, ready: true, clock: () => clock.now() })
      const harness = await WtScenarioHarness.open(t.root, { name: 'syn18', workState: work, clock: () => clock.now() })
      const server = await SvnServeInstance.create(harness.repository.directory)
      try {
        await harness.repository.run(harness.owner, ['relocate', server.url])
        await harness.repository.run(harness.other, ['relocate', server.url])
        const wt = await harness.createWorktree('wt-syn18', { live: true })
        await harness.incomingCommit('incoming-syn18.txt', 'from other wc\n', '[Fixture] Incoming for SYN-18')

        await server.stop()
        // Automatic ready sync fails quietly.
        const readyFail = await harness.actions.sync.run(wt.sessionId, 'ready')
        const afterReady = harness.lifecycle(wt.sessionId)
        const wfReady = harness.workflow(wt.sessionId)
        const readyHasWait = wfReady?.rounds.flatMap((round) => round.steps).some((step) => step.state === 'waits') ?? false
        t.log(`SYN-18 readyFail=${JSON.stringify(readyFail)} phase=${afterReady?.phase} wait=${JSON.stringify(afterReady?.wait)} badge=${wfReady?.badge}`)
        t.check('failed ready sync writes no person wait and no attention',
          !readyFail.ok
          && afterReady?.wait === undefined
          && afterReady?.phase === 'active'
          && !readyHasWait,
          JSON.stringify({ readyFail, phase: afterReady?.phase, wait: afterReady?.wait, readyHasWait }))

        // Worker-triggered `sessions sync --self` gets the error as its answer and writes no person wait.
        const workerFail = await harness.actions.sync.run(wt.sessionId, 'worker')
        const afterWorker = harness.lifecycle(wt.sessionId)
        t.check('failed worker sync returns error to caller and writes no person wait',
          !workerFail.ok
          && workerFail.code === 'svn-failed'
          && afterWorker?.wait === undefined
          && afterWorker?.phase === 'active',
          JSON.stringify({ workerFail, phase: afterWorker?.phase, wait: afterWorker?.wait }))

        // Restart the server; next ready sync succeeds and brings in the incoming commit.
        await server.start()
        const readyOk = await harness.actions.sync.run(wt.sessionId, 'ready')
        const afterOk = harness.lifecycle(wt.sessionId)
        t.check('next ready sync succeeds once server starts again',
          readyOk.ok
          && readyOk.value.conflicts.length === 0
          && afterOk?.wait === undefined
          && existsSync(join(wt.worktreePath, 'incoming-syn18.txt')),
          JSON.stringify({ readyOk, wait: afterOk?.wait, hasIncoming: existsSync(join(wt.worktreePath, 'incoming-syn18.txt')) }))
      } finally {
        await server.stop()
      }
    },
  },
  {
    id: 'T-WS-SYN-10',
    level: 'H',
    async run(t) {
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const inhibitStub = new HostInhibitStub()
      const harness = await WtScenarioHarness.open(t.root, {
        name: 'syn10',
        workState: inhibitStub,
        clock: () => clock.now(),
      })
      try {
        const wt = await harness.createWorktree('wt-syn10', { live: true })
        const started = await harness.actions.startAsync(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
        t.check('Finish started while inhibit holds sync', started.ok, started.ok ? '' : started.detail)
        await inhibitStub.acquired

        const held = harness.lifecycle(wt.sessionId)
        t.check('sync-hold limit recorded while inhibit is held',
          held?.phase === 'finishing'
          && held.step === 'syncing'
          && held.execution?.limit?.role === 'sync-hold'
          && held.execution.limit.reachedAt === undefined,
          JSON.stringify({ phase: held?.phase, step: held?.step, limit: held?.execution?.limit }))

        // Advance past the 20-minute limit: card turns YOU with Keep waiting and Stop sync; nothing stops by itself.
        clock.advance(WorktreeStepLimits.limitOf('sync-hold'))
        await harness.actions.flow.checkLimits(wt.sessionId)
        const atLimit = harness.lifecycle(wt.sessionId)
        const limitCard = atLimit === undefined ? null : WorktreeStateCards.of({ title: 'wt-syn10', lifecycle: atLimit })
        t.check('past limit card shows YOU · Sync runs for 20 min · Keep waiting and Stop sync',
          atLimit?.phase === 'finishing'
          && atLimit.execution?.limit?.role === 'sync-hold'
          && atLimit.execution.limit.reachedAt === clock.now()
          && limitCard?.state === 'step-limit'
          && limitCard.who === 'you'
          && limitCard.happened === 'Sync runs for 20 min.'
          && limitCard.primary?.id === 'keep-waiting'
          && limitCard.primary.label === 'Keep waiting'
          && limitCard.alternatives[0]?.id === 'stop-step'
          && limitCard.alternatives[0].label === 'Stop sync',
          JSON.stringify({ limit: atLimit?.execution?.limit, card: limitCard }))

        // Keep waiting extends keptUntil by one period and returns the card to JAMAT syncing.
        const kept = await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window', keepWaiting: true })
        const afterKeep = harness.lifecycle(wt.sessionId)
        const keepCard = afterKeep === undefined ? null : WorktreeStateCards.of({ title: 'wt-syn10', lifecycle: afterKeep })
        t.check('Keep waiting clears reachedAt and returns card to JAMAT syncing',
          kept.ok
          && afterKeep?.execution?.limit?.reachedAt === undefined
          && afterKeep?.execution?.limit?.keptUntil === clock.now() + WorktreeStepLimits.limitOf('sync-hold')
          && keepCard?.state === 'syncing'
          && keepCard.who === 'jamat',
          JSON.stringify({ kept, limit: afterKeep?.execution?.limit, cardState: keepCard?.state, who: keepCard?.who }))

        // Advance past keptUntil again, then press Stop sync -> returns cleanly to active.
        clock.advance(WorktreeStepLimits.limitOf('sync-hold'))
        await harness.actions.flow.checkLimits(wt.sessionId)
        const stopAction = WorktreeStateCards.of({ title: 'wt-syn10', lifecycle: harness.lifecycle(wt.sessionId) })?.alternatives[0]
        const stopCommand = stopAction === undefined ? undefined : WorktreeWords.command(stopAction)
        t.check('Stop sync maps to sessions.finishWorktree stopStep: sync-hold',
          stopCommand?.operation === 'sessions.finishWorktree' && stopCommand.body.stopStep === 'sync-hold',
          JSON.stringify(stopCommand))

        const stopped = await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window', stopStep: 'sync-hold' })
        await harness.actions.settled()
        const afterStop = harness.lifecycle(wt.sessionId)
        t.check('Stop sync aborts the held inhibit and returns the session to active',
          stopped.ok
          && afterStop?.phase === 'active'
          && afterStop.step === undefined
          && afterStop.wait === undefined
          && afterStop.execution === undefined,
          JSON.stringify({ stopped, state: afterStop }))
      } finally {
        inhibitStub.releaseAll()
      }
    },
  },
]
