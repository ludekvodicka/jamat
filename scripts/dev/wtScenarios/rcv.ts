import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { LandedRows } from '../../../lib-orchestrator/worktrees/worktreeLanding.js'
import { WorktreeLease } from '../../../lib-orchestrator/worktrees/worktreeLease.js'
import { SvnWorktreeRemoval } from '../../../lib-orchestrator/worktrees/worktreeRemoval.js'
import { WorktreeWords } from '../../../lib-orchestrator/worktrees/worktreeViews.js'
import { FakeClock, SmokeWorkStates, WtScenarioHarness } from '../../smoke/svnWorktreeHarness.js'
import type { WtScenarioTest } from '../wtScenarioRegistry.js'
import { HostRuntimeStub } from './hostStub.js'
import { RestartAtStep } from './restartAtStep.js'
import { WtReviewHarness } from './reviewHarness.js'

async function headRevision(harness: WtScenarioHarness): Promise<number> {
  const out = await harness.repository.run(harness.other, ['info', '--show-item', 'revision', harness.repository.url])
  return Number(out.trim())
}

async function installHoldPreCommitHook(repoDir: string, readyFile: string, gateFile: string): Promise<string> {
  const scriptPath = join(repoDir, 'hooks', 'hold-commit.cjs')
  const js = [
    `const fs = require('node:fs');`,
    `fs.writeFileSync(${JSON.stringify(readyFile)}, String(process.pid));`,
    `const end = Date.now() + 30000;`,
    `const t = setInterval(() => { if (!fs.existsSync(${JSON.stringify(gateFile)}) || Date.now() > end) { clearInterval(t); process.exit(1); } }, 50);`,
  ].join('\n')
  await writeFile(scriptPath, js, 'utf8')
  const hookPath = join(repoDir, 'hooks', process.platform === 'win32' ? 'pre-commit.bat' : 'pre-commit')
  if (process.platform === 'win32')
    await writeFile(hookPath, `@"${process.execPath}" "${scriptPath}"\r\n`, 'utf8')
  else {
    await writeFile(hookPath, `#!/bin/sh\n"${process.execPath}" "${scriptPath}"\n`, 'utf8')
    await chmod(hookPath, 0o755)
  }
  return hookPath
}

export const rcvTests: readonly WtScenarioTest[] = [
  {
    id: 'T-WS-RCV-02',
    level: 'H',
    async run(t) {
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const hostStub = new HostRuntimeStub({
        stop: { kind: 'op-rejected', status: 409, detail: 'Host lost track of child processes' },
      })
      const harness = await WtScenarioHarness.open(t.root, {
        clock: () => clock.now(),
        production: ['host'],
        host: hostStub,
        checkRunLife: 'lost',
      })
      const wt = await harness.createWorktree('wt-rcv02', { live: true })
      harness.actions.checksOf = () => [{ name: 'lint', command: 'node -e "process.exit(0)"' }]

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()

      const waiting = harness.lifecycle(wt.sessionId)
      const refusedRunId = waiting?.execution?.stopRefusedRunId
      t.check('wait is host-unhealthy after refused Host stop', waiting?.wait?.kind === 'host-unhealthy', waiting?.wait?.kind)
      t.check('wait reason names the check and manual stop confirmation',
        (waiting?.wait?.reason.includes('The check lint') ?? false)
        && (waiting?.wait?.reason.includes('I stopped') ?? false),
        waiting?.wait?.reason)
      t.check('Host runtimeStop was called for the lost check run',
        hostStub.calls.some((call) => call.method === 'runtimeStop' && call.target.runtimeSessionId === refusedRunId),
        JSON.stringify({ refusedRunId, calls: hostStub.calls.length }))

      const actions = waiting === undefined ? [] : WorktreeWords.actions(waiting)
      const confirmAction = actions.find((action) => action.id === 'confirm-stopped')
      t.check('actions offer Retry, I stopped it, continue for refused run, and Back to work before commit',
        actions.some((action) => action.id === 'finish-again' && action.primary)
        && confirmAction?.runId === refusedRunId
        && actions.some((action) => action.id === 'back-to-work')
        && actions.some((action) => action.id === 'discard'),
        JSON.stringify(actions.map((action) => ({ id: action.id, label: action.label, runId: action.runId }))))

      // Confirming another run ID is refused: confirmation applies only to the refused run.
      const wrongRun = await harness.actions.flow.backToWork(wt.sessionId, 'person', 'other-run-id')
      t.check('I stopped it, continue refused for a different run ID', !wrongRun.ok && wrongRun.code === 'person-only',
        wrongRun.ok ? 'unexpectedly accepted' : `${wrongRun.code}: ${wrongRun.detail}`)

      // Pressing Back to work without confirmation is refused while the refused run is unconfirmed.
      const unconfirmedBack = await harness.actions.flow.backToWork(wt.sessionId, 'person')
      t.check('Back to work requires confirmation while stop is unproven', !unconfirmedBack.ok,
        unconfirmedBack.ok ? 'unexpectedly accepted' : unconfirmedBack.detail)

      // Pressing I stopped it, continue for the refused run proceeds back to work before commit.
      const confirmed = await harness.actions.flow.backToWork(wt.sessionId, 'person', refusedRunId)
      t.check('I stopped it, continue proceeds for the refused run', confirmed.ok
        && harness.lifecycle(wt.sessionId)?.phase === 'active'
        && harness.lifecycle(wt.sessionId)?.wait === undefined,
        confirmed.ok ? JSON.stringify({ phase: harness.lifecycle(wt.sessionId)?.phase, wait: harness.lifecycle(wt.sessionId)?.wait }) : confirmed.detail)

      // Once Host stops normally, Finish reaches reviewing and offers no confirm-stopped action; Back to work works directly.
      hostStub.setStop({ kind: 'ok' })
      harness.actions.checkRunLife = 'ended'
      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      const reviewing = harness.lifecycle(wt.sessionId)
      const reviewActions = reviewing === undefined ? [] : WorktreeWords.actions(reviewing)
      t.check('no confirm-stopped offered when no stop was refused',
        reviewing?.step === 'reviewing' && !reviewActions.some((action) => action.id === 'confirm-stopped'))
      const backOk = await harness.actions.flow.backToWork(wt.sessionId, 'person')
      t.check('Back to work succeeds before commit when no stop is refused',
        backOk.ok && harness.lifecycle(wt.sessionId)?.phase === 'active')
    },
  },
  {
    id: 'T-WS-RCV-01-syncing',
    level: 'H',
    async run(t) {
      // F7; crash in child process during WT svn update; another commit lands r3; restart ->
      // resumes fixed target r2, one sync, conflicts kept.
      const harness = await WtScenarioHarness.open(t.root, { name: 'rcv01-syncing', production: ['liveness'] })
      const wt = await harness.createWorktree('wt-rcv01-sync', { live: false, editA: null })
      await harness.setupConflict(wt.worktreePath, 'a.txt', {
        incoming: 'line 1\nincoming r2\n',
        worker: 'line 1\nworker r2\n',
      })

      const readyFile = join(harness.root, 'sync-ready.flag')
      await RestartAtStep.killFinishChild({
        root: harness.root,
        recordsFile: harness.recordsFile,
        logsDir: harness.logsDir,
        sessionId: wt.sessionId,
        killAt: 'syncing',
        readyFile,
      })

      // Advance repo to r3 on another file before recovery runs.
      await harness.incomingCommit('dir/x.txt', 'later r3 change\n', '[Fixture] Newer r3')

      await RestartAtStep.reload(harness, { production: ['liveness'] })
      const beforeRecovery = harness.lifecycle(wt.sessionId)
      t.check('unended update journal intent persisted across kill',
        beforeRecovery?.step === 'syncing'
        && (beforeRecovery.journal.some((entry) => entry.kind === 'update' && entry.endedAt === undefined)),
        JSON.stringify({ step: beforeRecovery?.step, journal: beforeRecovery?.journal }))

      await harness.actions.recover()
      await harness.actions.flow.drive(wt.sessionId)
      await harness.actions.settled()

      const after = harness.lifecycle(wt.sessionId)
      const wtRev = Number((await harness.repository.run(wt.worktreePath, ['info', '--show-item', 'revision'])).trim())
      t.check('recovery resumed fixed target r2 (not r3) and kept the conflict on a.txt',
        wtRev === 2
        && (after?.syncConflictSet?.entries.some((entry) => entry.path === 'a.txt') ?? false),
        JSON.stringify({ wtRev, step: after?.step, wait: after?.wait, conflicts: after?.syncConflictSet?.entries.map((e) => e.path) }))
    },
  },
  {
    id: 'T-WS-RCV-01-worker-resolving',
    level: 'H',
    async run(t) {
      // F7 + scripted merger; crash while merger runs after settling one of two conflicts ->
      // restart stops/handles lost merger per policy and keeps partial settlement.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'rcv01-resolving', clock: () => clock.now(), production: ['liveness'] })
      const wt = await harness.createWorktree('wt-rcv01-res', { live: false, editA: null })
      await harness.setupConflict(wt.worktreePath, 'a.txt', { incoming: 'line 1\nincoming a\n', worker: 'line 1\nworker a\n' })
      await harness.setupConflict(wt.worktreePath, 'delete.txt', { incoming: 'delete me\nincoming del\n', worker: 'delete me\nworker del\n' })

      harness.actions.onTask = async (spec) => {
        await writeFile(join(spec.cwd, 'a.txt'), 'line 1\nincoming a\nworker a\n', 'utf8')
        const settled = await harness.actions.flow.resolveConflict(wt.sessionId, {
          path: 'a.txt',
          option: 'merged',
          confirm: false,
          requestedBy: 'cli',
          by: 'merger',
        })
        if (!settled.ok) throw new Error(settled.detail)
        return { stayLive: true, confirmed: true }
      }

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      t.check('merger settled a.txt and stayed live before reload',
        harness.lifecycle(wt.sessionId)?.step === 'worker-resolving'
        && harness.lifecycle(wt.sessionId)?.execution?.merger?.endedAt === undefined)

      // Crash/reload: new process no longer has the live merger task.
      await RestartAtStep.reload(harness, { clock: () => clock.now(), production: ['liveness'] })
      await harness.actions.recover()
      await harness.actions.flow.drive(wt.sessionId)
      await harness.actions.settled()

      const after = harness.lifecycle(wt.sessionId)
      const entries = after?.syncConflictSet?.entries ?? []
      const entryA = entries.find((e) => e.path === 'a.txt')
      const entryDel = entries.find((e) => e.path === 'delete.txt')
      t.check('after reload, partial settlement on a.txt is kept and delete.txt remains open',
        entryA?.state === 'settled' && entryDel?.state !== 'settled',
        JSON.stringify({ step: after?.step, wait: after?.wait, merger: after?.execution?.merger, entries: entries.map((e) => ({ path: e.path, state: e.state })) }))
    },
  },
  {
    id: 'T-WS-RCV-01-checking',
    level: 'H',
    async run(t) {
      // F1; one check; crash in child process during check; restart -> check reruns; verdict and logs kept.
      const harness = await WtScenarioHarness.open(t.root, { name: 'rcv01-checking', production: ['liveness'] })
      const wt = await harness.createWorktree('wt-rcv01-chk', { live: false })
      const checkCmd = 'node -e "console.log(\'rcv-check-passed\'); process.exit(0)"'

      const readyFile = join(harness.root, 'check-ready.flag')
      await RestartAtStep.killFinishChild({
        root: harness.root,
        recordsFile: harness.recordsFile,
        logsDir: harness.logsDir,
        sessionId: wt.sessionId,
        killAt: 'checking',
        readyFile,
        checkCommand: checkCmd,
      })

      await RestartAtStep.reload(harness, { production: ['liveness'] })
      harness.actions.checksOf = () => [{ name: 'crash-check', command: checkCmd }]
      const before = harness.lifecycle(wt.sessionId)
      const killedRunId = before?.execution?.runId
      t.check('persisted step was checking at crash with an active check run',
        before?.step === 'checking' && killedRunId !== undefined,
        JSON.stringify({ step: before?.step, runId: killedRunId }))

      // After orchestrator restart, the killed check process is ended with no captured log -> FinishDriver reruns the check.
      if (killedRunId !== undefined) {
        const lostRun = harness.record(killedRunId)
        await harness.records.update(killedRunId, (rec) => ({ ...rec, life: 'ended', binding: null, exitReason: 'process-exit' }))
        await harness.records.update(wt.sessionId, (parent) => ({
          ...parent,
          scriptRuns: [...(parent.scriptRuns ?? []), {
            runId: killedRunId,
            phase: lostRun?.scriptOf?.phase ?? 'after',
            scriptId: lostRun?.scriptOf?.scriptId ?? 'checks',
            name: lostRun?.scriptOf?.name ?? 'crash-check',
            title: lostRun?.title ?? 'crash-check',
            commands: [],
            startedAt: lostRun?.createdAt ?? Date.now(),
            endedAt: Date.now(),
            outcome: 'lost',
            log: { state: 'unavailable', reason: 'Orchestrator stopped before log capture' },
          }],
        }))
        await harness.actions.flow.noteVerdict(wt.sessionId, { kind: 'failed', reason: 'Orchestrator stopped while check ran' })
      }
      await harness.actions.recover()
      await harness.actions.flow.drive(wt.sessionId)
      await harness.actions.settled()

      const after = harness.lifecycle(wt.sessionId)
      const runs = harness.record(wt.sessionId)?.scriptRuns ?? []
      t.check('check reran after restart with verdict succeeded, log kept, and reached reviewing',
        harness.actions.checkRuns >= 1
        && after?.step === 'reviewing'
        && runs.some((run) => run.outcome === 'succeeded' && run.log.state === 'saved'),
        JSON.stringify({ checkRuns: harness.actions.checkRuns, step: after?.step, wait: after?.wait, runs }))
    },
  },
  {
    id: 'T-WS-RCV-01-reviewing',
    level: 'H',
    async run(t) {
      // F1; edited message in review; crash/reload with review open -> same draft, edited text, review wait restored.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'rcv01-reviewing', clock: () => clock.now(), production: ['liveness'] })
      const wt = await harness.createWorktree('wt-rcv01-rev', { live: false })
      const review = new WtReviewHarness(harness)

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      const opened = await review.openWorkflowReview(wt.sessionId, 'window')
      t.check('review opened before restart', opened.ok)
      if (!opened.ok) return
      const draftId = opened.value.draftId
      const draftBefore = review.readDraft('window', draftId)
      t.check('draft readable before restart', draftBefore !== null)
      if (draftBefore === null) return
      const editedText = '[Fixture] Edited message preserved across crash'
      const edited = review.manager.edit('window', {
        draftId,
        expectedRevision: draftBefore.revision,
        epoch: draftBefore.epoch ?? '',
        message: editedText,
      }, 'person-local')
      t.check('edited review message before restart', edited.ok)

      // Reload both harness (with liveness) and review stores from disk.
      await RestartAtStep.reload(harness, { clock: () => clock.now(), production: ['liveness'] })
      const review2 = new WtReviewHarness(harness)
      await harness.actions.recover()
      const reopened = await review2.openWorkflowReview(wt.sessionId, 'window')
      const draftAfter = reopened.ok ? review2.readDraft('window', reopened.value.draftId) : null
      const stateAfter = harness.lifecycle(wt.sessionId)
      t.check('same draft, edited message, and review state restored after restart',
        reopened.ok
        && reopened.value.draftId === draftId
        && draftAfter?.message === editedText
        && stateAfter?.step === 'reviewing'
        && stateAfter.review !== undefined,
        JSON.stringify({ reopened: reopened.ok ? { id: reopened.value.draftId, msg: draftAfter?.message } : reopened, step: stateAfter?.step, review: stateAfter?.review !== undefined, wait: stateAfter?.wait }))
    },
  },
  {
    id: 'T-WS-RCV-01-awaiting-idle',
    level: 'H',
    async run(t) {
      // F1 + F8 busy; crash at awaiting-idle; restart -> resumes quietly; commits after idle.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const busy1 = SmokeWorkStates.switchable({ busy: 'writing a.txt', clock: () => clock.now() })
      const harness = await WtScenarioHarness.open(t.root, {
        name: 'rcv01-idle',
        clock: () => clock.now(),
        workState: busy1,
        production: ['liveness'],
      })
      const wt = await harness.createWorktree('wt-rcv01-idle', { live: true })

      // Reach review while idle, then make worker busy before approval so Finish pauses at awaiting-idle.
      busy1.setIdle(0)
      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      busy1.setBusy('worker writing before commit')
      await harness.approveReview(wt.sessionId)
      t.check('Finish paused at awaiting-idle before restart',
        harness.lifecycle(wt.sessionId)?.step === 'awaiting-idle'
        && harness.lifecycle(wt.sessionId)?.wait === undefined,
        JSON.stringify({ step: harness.lifecycle(wt.sessionId)?.step, wait: harness.lifecycle(wt.sessionId)?.wait }))

      // Restart with worker still busy -> resumes quietly with no wait; then flip idle + advance past 15 s -> commits once.
      const busy2 = SmokeWorkStates.switchable({ busy: 'still writing after restart', clock: () => clock.now() })
      await RestartAtStep.reload(harness, { clock: () => clock.now(), workState: busy2, production: ['liveness'] })
      await harness.actions.recover()
      await harness.actions.flow.drive(wt.sessionId)
      await harness.actions.settled()
      t.check('after restart while still busy, stays quietly in awaiting-idle',
        harness.lifecycle(wt.sessionId)?.step === 'awaiting-idle'
        && harness.lifecycle(wt.sessionId)?.wait === undefined,
        JSON.stringify({ step: harness.lifecycle(wt.sessionId)?.step, wait: harness.lifecycle(wt.sessionId)?.wait }))

      busy2.setIdle(clock.now())
      clock.advance(SmokeWorkStates.idleTailMillisecondsConst + 1_000)
      await harness.actions.flow.drive(wt.sessionId)
      await harness.actions.settled()
      const head = await headRevision(harness)
      t.check('commits once after worker becomes idle',
        harness.record(wt.sessionId)?.worktreeOutcome?.result === 'committed' && head === 2,
        JSON.stringify({ outcome: harness.record(wt.sessionId)?.worktreeOutcome, head }))
    },
  },
  {
    id: 'T-WS-RCV-01-committing',
    level: 'H',
    async run(t) {
      // Variant 1: crash BEFORE server accepted (kill child while pre-commit hook holds) -> one revision after restart.
      const h1 = await WtScenarioHarness.open(t.root, { name: 'rcv01-commit-before', production: ['liveness'] })
      const wt1 = await h1.createWorktree('wt-rcv01-cb', { live: false })
      await h1.actions.flow.start(wt1.sessionId, { choice: 'commit', requestedBy: 'window' })
      await h1.actions.settled()
      const readyFile = join(h1.root, 'precommit-ready.flag')
      const gateFile = join(h1.root, 'precommit-gate.flag')
      await writeFile(gateFile, 'hold', 'utf8')
      const hookPath = await installHoldPreCommitHook(h1.repository.directory, readyFile, gateFile)
      try {
        await RestartAtStep.killFinishChild({
          root: h1.root,
          recordsFile: h1.recordsFile,
          logsDir: h1.logsDir,
          sessionId: wt1.sessionId,
          killAt: 'committing',
          readyFile,
        })
      } finally {
        await rm(gateFile, { force: true })
        await rm(hookPath, { force: true })
      }
      const headMid = await headRevision(h1)
      t.check('before-accept crash left server at r1', headMid === 1, `head=${headMid}`)
      await RestartAtStep.reload(h1, { production: ['liveness'] })
      await h1.actions.recover()
      await h1.actions.flow.drive(wt1.sessionId)
      await h1.actions.settled()
      if (h1.lifecycle(wt1.sessionId)?.step === 'reviewing')
        await h1.approveReview(wt1.sessionId)
      const headAfter1 = await headRevision(h1)
      t.check('before-accept variant produces exactly one new revision (r2)',
        headAfter1 === 2 && h1.record(wt1.sessionId)?.worktreeOutcome?.result === 'committed',
        JSON.stringify({ headAfter1, outcome: h1.record(wt1.sessionId)?.worktreeOutcome, state: h1.lifecycle(wt1.sessionId)?.wait }))

      // Variant 2: crash AFTER server accepted (lostPublicationResponse + reload) -> reconciles r2, no second commit.
      const h2 = await WtScenarioHarness.open(t.root, { name: 'rcv01-commit-after', production: ['liveness'] })
      const wt2 = await h2.createWorktree('wt-rcv01-ca', { live: false })
      await h2.actions.flow.start(wt2.sessionId, { choice: 'commit', requestedBy: 'window' })
      await h2.actions.settled()
      h2.actions.lostPublicationResponse = true
      await h2.approveReview(wt2.sessionId)
      t.check('after-accept variant committed r2 on server despite lost reply', (await headRevision(h2)) === 2)

      await RestartAtStep.reload(h2, { production: ['liveness'] })
      await h2.actions.recover()
      await h2.actions.flow.drive(wt2.sessionId)
      await h2.actions.settled()
      const headAfter2 = await headRevision(h2)
      t.check('after-accept recovery proves r2 with no second commit',
        headAfter2 === 2 && h2.record(wt2.sessionId)?.worktreeOutcome?.result === 'committed',
        JSON.stringify({ headAfter2, outcome: h2.record(wt2.sessionId)?.worktreeOutcome, wait: h2.lifecycle(wt2.sessionId)?.wait }))
    },
  },
  {
    id: 'T-WS-RCV-01-verifying',
    level: 'H',
    async run(t) {
      // F1; crash in child process during verify; restart -> verify reruns; no second commit.
      const harness = await WtScenarioHarness.open(t.root, { name: 'rcv01-verifying', production: ['liveness'] })
      const wt = await harness.createWorktree('wt-rcv01-ver', { live: false })
      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()

      const readyFile = join(harness.root, 'verify-ready.flag')
      await RestartAtStep.killFinishChild({
        root: harness.root,
        recordsFile: harness.recordsFile,
        logsDir: harness.logsDir,
        sessionId: wt.sessionId,
        killAt: 'verifying',
        readyFile,
      })

      await RestartAtStep.reload(harness, { production: ['liveness'] })
      t.check('persisted step was verifying at crash with r2 already on server',
        harness.lifecycle(wt.sessionId)?.step === 'verifying' && (await headRevision(harness)) === 2,
        JSON.stringify({ step: harness.lifecycle(wt.sessionId)?.step }))

      await harness.actions.recover()
      await harness.actions.flow.drive(wt.sessionId)
      await harness.actions.settled()

      const head = await headRevision(harness)
      t.check('verify reran and finished with no second commit (HEAD=2)',
        head === 2 && harness.record(wt.sessionId)?.worktreeOutcome?.result === 'committed' && !existsSync(wt.worktreePath),
        JSON.stringify({ head, outcome: harness.record(wt.sessionId)?.worktreeOutcome, exists: existsSync(wt.worktreePath) }))
    },
  },
  {
    id: 'T-WS-RCV-01-disposing',
    level: 'H',
    async run(t) {
      // F1 with setup output; crash in child process during disposition; restart -> disposition completes once, no lost setup changes.
      const harness = await WtScenarioHarness.open(t.root, { name: 'rcv01-disposing', production: ['liveness'] })
      const wt = await harness.createWorktree('wt-rcv01-disp', { live: false })

      const setupClean = join(wt.worktreePath, 'setup-clean.txt')
      const setupUserChanged = join(wt.worktreePath, 'setup-edited.txt')
      await writeFile(setupClean, 'baseline-only\n', 'utf8')
      await writeFile(setupUserChanged, 'baseline-before-user\n', 'utf8')
      const baseline = await harness.actions.leasedManager.commitHashes(wt.worktreePath, ['setup-clean.txt', 'setup-edited.txt'])
      if (!baseline.ok) throw new Error(baseline.detail)
      await harness.records.update(wt.sessionId, (record) => ({
        ...record,
        worktree: {
          ...record.worktree!,
          setupBaseline: { at: Date.now(), hashes: { ...baseline.value } },
        },
      }))
      // User edits setup-edited.txt after setup baseline: disposition must preserve it (not revert it).
      await writeFile(setupUserChanged, 'user-modified-setup-file\n', 'utf8')

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()

      const readyFile = join(harness.root, 'dispose-ready.flag')
      await RestartAtStep.killFinishChild({
        root: harness.root,
        recordsFile: harness.recordsFile,
        logsDir: harness.logsDir,
        sessionId: wt.sessionId,
        killAt: 'disposing',
        readyFile,
      })

      await RestartAtStep.reload(harness, { production: ['liveness'] })
      t.check('persisted step was disposing at crash',
        harness.lifecycle(wt.sessionId)?.step === 'disposing',
        JSON.stringify({ step: harness.lifecycle(wt.sessionId)?.step }))

      await harness.actions.recover()
      await harness.actions.flow.drive(wt.sessionId)
      await harness.actions.settled()

      const head = await headRevision(harness)
      const mainEdited = join(harness.owner, 'setup-edited.txt')
      t.check('disposition completed once with no second commit, reverted setup baseline file, and kept user-modified setup file',
        head === 2
        && !existsSync(setupClean)
        && existsSync(mainEdited),
        JSON.stringify({ head, cleanExists: existsSync(setupClean), mainEditedExists: existsSync(mainEdited), outcome: harness.record(wt.sessionId)?.worktreeOutcome, wait: harness.lifecycle(wt.sessionId)?.wait }))
    },
  },
  {
    id: 'T-WS-RCV-01-stopping-worker',
    level: 'H',
    async run(t) {
      // F1 + F8; crash while stopping the worker; restart -> worker is not resumed; removal follows.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, {
        name: 'rcv01-stopping',
        clock: () => clock.now(),
        production: ['liveness'],
        delayedWorkerEndMs: 5_000,
        awaitEndedBudgetMs: 150,
      })
      const wt = await harness.createWorktree('wt-rcv01-stop', { live: true })
      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      await harness.approveReview(wt.sessionId)
      t.check('Finish paused at stopping-worker before reload',
        harness.lifecycle(wt.sessionId)?.step === 'stopping-worker',
        JSON.stringify({ step: harness.lifecycle(wt.sessionId)?.step, wait: harness.lifecycle(wt.sessionId)?.wait }))

      // Simulate restart where the worker process died during the crash (life: ended) and clear the timeout wait.
      await harness.records.update(wt.sessionId, (rec) => ({
        ...rec,
        life: 'ended',
        exitReason: 'process-exit',
        worktreeLifecycle: rec.worktreeLifecycle === undefined ? undefined : {
          ...rec.worktreeLifecycle,
          phase: 'finishing',
          wait: undefined,
          step: 'stopping-worker',
        },
      }))

      let resumeCalls = 0
      await RestartAtStep.reload(harness, {
        clock: () => clock.now(),
        production: ['liveness'],
        delayedWorkerEndMs: 0,
        resumeWorker: async () => {
          resumeCalls += 1
          return { ok: true, value: undefined }
        },
      })
      await harness.actions.workerLiveness!.observe(harness.records.list(), () => {})
      await harness.actions.recover()
      await harness.actions.flow.drive(wt.sessionId)
      await harness.actions.settled()

      t.check('worker is not resumed during stopping-worker recovery and removal completes',
        resumeCalls === 0
        && !existsSync(wt.worktreePath)
        && harness.record(wt.sessionId)?.worktreeOutcome?.result === 'committed',
        JSON.stringify({ resumeCalls, exists: existsSync(wt.worktreePath), outcome: harness.record(wt.sessionId)?.worktreeOutcome }))
    },
  },
  {
    id: 'T-WS-RCV-01-removing',
    level: 'H',
    async run(t) {
      // F1; crash after rename aside; restart -> identity-proved remainder removed; landing obligation kept.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, {
        name: 'rcv01-removing',
        clock: () => clock.now(),
        production: ['liveness'],
        delayedWorkerEndMs: 5_000,
        awaitEndedBudgetMs: 150,
      })
      const wt = await harness.createWorktree('wt-rcv01-rem', { live: true })
      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      await harness.approveReview(wt.sessionId)

      // Rename the worktree aside as removal does, then persist step='removing' as if crashed before purgeAside.
      const rec = harness.record(wt.sessionId)!
      const location = SvnWorktreeRemoval.locationOf(rec.worktree!)
      const renamed = await harness.actions.leasedManager.renameAside(location)
      t.check('worktree renamed aside to .deleting before crash',
        renamed.ok && existsSync(`${wt.worktreePath}.deleting`) && !existsSync(wt.worktreePath),
        JSON.stringify({ renamed, deletingExists: existsSync(`${wt.worktreePath}.deleting`) }))

      await harness.records.update(wt.sessionId, (latest) => ({
        ...latest,
        life: 'ended',
        worktreeLifecycle: latest.worktreeLifecycle === undefined ? undefined : {
          ...latest.worktreeLifecycle,
          phase: 'finishing',
          step: 'removing',
          wait: undefined,
        },
      }))

      await RestartAtStep.reload(harness, { clock: () => clock.now(), production: ['liveness'], delayedWorkerEndMs: 0 })
      await harness.actions.recover()
      await harness.actions.flow.drive(wt.sessionId)
      await harness.actions.settled()

      const after = harness.record(wt.sessionId)
      const landing = after === null ? null : LandedRows.landingOf(after)
      t.check('identity-proved .deleting remainder removed and landing obligation kept',
        !existsSync(wt.worktreePath)
        && !existsSync(`${wt.worktreePath}.deleting`)
        && landing !== null
        && landing.landed.some((rev) => rev.revision === 2),
        JSON.stringify({ wtExists: existsSync(wt.worktreePath), delExists: existsSync(`${wt.worktreePath}.deleting`), landing }))
    },
  },
  {
    id: 'T-WS-RCV-01-recording',
    level: 'H',
    async run(t) {
      // F1; crash before result write; restart -> one result; one notification.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, {
        name: 'rcv01-recording',
        clock: () => clock.now(),
        production: ['liveness'],
        delayedWorkerEndMs: 5_000,
        awaitEndedBudgetMs: 150,
      })
      const wt = await harness.createWorktree('wt-rcv01-rec', {
        live: true,
        callerNotify: { sessionId: 'coordinator-1', text: 'wt-rcv01-rec done' },
      })
      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      await harness.approveReview(wt.sessionId)

      // Finish committed r2; simulate crash right before recording writes the result file.
      const rec = harness.record(wt.sessionId)!
      const location = SvnWorktreeRemoval.locationOf(rec.worktree!)
      await harness.actions.leasedManager.renameAside(location)
      await harness.actions.leasedManager.purgeAside(location)
      await harness.records.update(wt.sessionId, (latest) => ({
        ...latest,
        life: 'ended',
        worktree: undefined,
        retiredWorktree: {
          kind: 'svn',
          worktreePath: wt.worktreePath,
          ownerDir: harness.owner,
          revisions: [],
          ...(latest.worktree?.directoryId === undefined ? {} : { directoryId: latest.worktree.directoryId }),
          ...(latest.worktree?.caller === undefined ? {} : { caller: latest.worktree.caller }),
          removedAt: clock.now(),
        },
        worktreeLifecycle: latest.worktreeLifecycle === undefined ? undefined : {
          ...latest.worktreeLifecycle,
          phase: 'finishing',
          step: 'recording',
          wait: undefined,
          execution: latest.worktreeLifecycle.execution === undefined ? undefined : {
            ...latest.worktreeLifecycle.execution,
            removal: 'removed',
          },
        },
      }))

      await RestartAtStep.reload(harness, { clock: () => clock.now(), production: ['liveness'], delayedWorkerEndMs: 0 })
      // Remove any preliminary waiting result written when stopping-worker timed out so recovery sees the pre-result crash state.
      const existingActionId = harness.lifecycle(wt.sessionId)?.actionId
      if (existingActionId !== null && existingActionId !== undefined)
        await rm(join(`${harness.logsDir}-results`, `${existingActionId}.json`), { force: true })
      await harness.actions.results.load()
      t.check('no result file existed before recording recovery',
        harness.actions.results.list({ sessionId: wt.sessionId }).length === 0,
        JSON.stringify(harness.actions.results.list({ sessionId: wt.sessionId }).map((r) => r.actionId)))

      await harness.actions.recover()
      await harness.actions.flow.drive(wt.sessionId)
      await harness.actions.settled()
      // Drive a second time to verify idempotence (no duplicate result or notification).
      await harness.actions.flow.drive(wt.sessionId)
      await harness.actions.settled()

      const results = harness.actions.results.list({ sessionId: wt.sessionId })
      t.check('recording recovery writes exactly one result and one caller notification',
        results.length === 1
        && results[0].result === 'committed'
        && results[0].notify !== null
        && results[0].notify.sessionId === 'coordinator-1',
        JSON.stringify({ count: results.length, first: results[0] ? { actionId: results[0].actionId, result: results[0].result, notify: results[0].notify } : null }))
    },
  },
  {
    id: 'T-WS-RCV-08',
    level: 'H',
    async run(t) {
      // Lease held by live same-process owner, live foreign owner, dead owner, unreadable marker; failed own-birth not cached.
      const leaseRoot = join(t.root, 'owner', '.worktrees', 'wt-rcv08')
      const leaseFile = WorktreeLease.fileOf(leaseRoot)
      await mkdir(join(leaseRoot, '..', '.leases'), { recursive: true })

      const leaseClass = WorktreeLease as unknown as {
        currentBirth: Promise<string | undefined> | undefined
        birth(pid: number): Promise<string>
      }
      const originalCurrentBirth = leaseClass.currentBirth
      const originalBirth = leaseClass.birth
      let birthProbes = 0
      try {
        // 1. Failed own-birth query is not cached; next take succeeds with real birth.
        leaseClass.currentBirth = undefined
        let failOnce = true
        leaseClass.birth = async (pid: number) => {
          birthProbes += 1
          if (failOnce) { failOnce = false; throw new Error('Temporary own-birth failure') }
          return `birth-${pid}`
        }
        const firstOwner = new WorktreeLease('owner-a', () => [], () => true, async () => [], () => 100_000)
        const firstTake = await firstOwner.take(leaseRoot, 'update')
        t.check('first take succeeded despite failed own-birth', firstTake.ok)
        if (firstTake.ok) await firstTake.release()

        const secondTake = await firstOwner.take(leaseRoot, 'update')
        t.check('second take retried own-birth and persisted it (not cached as undefined)',
          secondTake.ok && JSON.parse(await readFile(leaseFile, 'utf8')).processBirth === `birth-${process.pid}`,
          JSON.stringify(secondTake))

        // 2. Live same-process owner: 0 additional OS birth probes.
        birthProbes = 0
        const sameProcessContender = new WorktreeLease('owner-b', () => [], () => true, async () => [], () => 101_000)
        const sameResult = await sameProcessContender.take(leaseRoot, 'commit')
        t.check('live same-process owner refused with zero OS probes',
          !sameResult.ok && sameResult.heldBy.instanceId === 'owner-a' && birthProbes === 0,
          JSON.stringify({ sameResult, birthProbes }))
        if (secondTake.ok) await secondTake.release()

        // 3. Live foreign ordinary holder (fresh takenAt): 0 OS birth probes.
        const foreignLease = {
          instanceId: 'foreign-live',
          pid: process.pid + 5000,
          processBirth: 'foreign-birth',
          purpose: 'update',
          takenAt: 100_000,
          token: randomUUID(),
        }
        await writeFile(leaseFile, JSON.stringify(foreignLease), 'utf8')
        birthProbes = 0
        const foreignCheck = await sameProcessContender.take(leaseRoot, 'commit')
        t.check('live ordinary foreign holder refused with zero OS probes',
          !foreignCheck.ok && foreignCheck.heldBy.instanceId === 'foreign-live' && birthProbes === 0,
          JSON.stringify({ foreignCheck, birthProbes }))

        // 4. Dead owner (stale takenAt with reused PID whose birth mismatches): recovered with a birth check.
        const staleContender = new WorktreeLease('owner-c', () => [], () => true, async () => [], () => 100_000 + WorktreeLease.ordinaryHoldMsConst + 5_000)
        birthProbes = 0
        const recovered = await staleContender.take(leaseRoot, 'commit')
        t.check('dead/reused-PID owner recovered with birth check',
          recovered.ok && birthProbes === 1,
          JSON.stringify({ recovered, birthProbes }))
        if (recovered.ok) await recovered.release()

        // 5. Unreadable writer marker: refused.
        await writeFile(`${leaseFile}.writer`, '{corrupt-marker', 'utf8')
        let markerRefused = false
        try { await staleContender.take(leaseRoot, 'commit') }
        catch { markerRefused = true }
        t.check('unreadable writer marker refused', markerRefused)
      } finally {
        leaseClass.birth = originalBirth
        leaseClass.currentBirth = originalCurrentBirth
      }
    },
  },
]
