import { existsSync } from 'node:fs'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { CommitActionsRunner } from '../../../app-orchestrator/app/versioning/commitActionsRunner.js'
import { ScriptLogStore } from '../../../lib-orchestrator/sessionManager/worktreeSessionScripts.js'
import { PathCompare } from '../../../lib-orchestrator/shared/pathCompare.js'
import { WorktreeLease } from '../../../lib-orchestrator/worktrees/worktreeLease.js'
import { LandedRows } from '../../../lib-orchestrator/worktrees/worktreeLanding.js'
import { WorktreeResultsStore } from '../../../lib-orchestrator/worktrees/worktreeResults.js'
import { WorktreeStateCards } from '../../../lib-orchestrator/worktrees/worktreeViews.js'
import { FakeClock, WtScenarioHarness } from '../../smoke/svnWorktreeHarness.js'
import type { WtScenarioTest } from '../wtScenarioRegistry.js'
import { WtContinuationHarness } from './continuationHarness.js'
import { WtReviewHarness } from './reviewHarness.js'

export const resTests: readonly WtScenarioTest[] = [
  {
    id: 'T-WS-RES-01',
    level: 'H',
    async run(t) {
      // F1 + F8; ending `continue`: Publish -> conversation resumes in the main copy from its persisted step; commit kept.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'res01', clock: () => clock.now() })
      const wt = await harness.createWorktree('wt-res01', { live: true, nativeSessionId: 'native-res01' })
      const cont = new WtContinuationHarness(harness, { now: () => clock.now() })

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      await harness.approveReview(wt.sessionId, { ending: 'continue' })

      const afterCommit = harness.record(wt.sessionId)
      t.check('commit kept and continuation persisted at awaiting-update',
        afterCommit?.worktreeOutcome?.result === 'committed'
        && afterCommit.continuation?.step === 'awaiting-update'
        && afterCommit.continuation.revisions.length === 1,
        JSON.stringify({ outcome: afterCommit?.worktreeOutcome?.result, continuation: afterCommit?.continuation }))

      // Simulate restart before moving by pausing at move once, reloading records, then advancing from persisted step.
      let pausedAtMove = false
      cont.moveHook = async () => {
        if (!pausedAtMove) {
          pausedAtMove = true
          return { kind: 'refused', reason: 'transient pause before reload', fallback: 'linked-session' }
        }
        return { kind: 'moved' }
      }
      await cont.continuation.advance(wt.sessionId)
      const beforeReload = harness.record(wt.sessionId)
      t.check('persisted step reached moving and converted session to main copy',
        beforeReload?.continuation?.step === 'moving'
        && beforeReload.worktree === undefined
        && beforeReload.directory.mode === 'adHoc'
        && PathCompare.comparable(beforeReload.directory.path) === PathCompare.comparable(harness.owner),
        JSON.stringify({ continuation: beforeReload?.continuation, directory: beforeReload?.directory }))

      // Reload from disk and retry from the persisted `moving` step.
      await harness.reload()
      const cont2 = new WtContinuationHarness(harness, { now: () => clock.now() })
      const retried = await cont2.continuation.retry(wt.sessionId)
      const finalRecord = harness.record(wt.sessionId)
      t.check('after reload, continuation resumed from persisted moving step without reconverting and delivered',
        retried.ok
        && cont2.convertedEvents.length === 0
        && cont2.moveCalls.length === 1
        && cont2.resumeCalls.length === 1
        && cont2.deliverCalls.length === 1
        && finalRecord?.continuation?.delivered === true
        && finalRecord.life === 'live'
        && finalRecord.worktreeOutcome?.result === 'committed'
        && !existsSync(wt.worktreePath),
        JSON.stringify({ retried, converted: cont2.convertedEvents.length, move: cont2.moveCalls.length, resume: cont2.resumeCalls.length, deliver: cont2.deliverCalls.length, continuation: finalRecord?.continuation, life: finalRecord?.life }))
    },
  },
  {
    id: 'T-WS-RES-14',
    level: 'H',
    async run(t) {
      // F2 (owner + front + back); one revision per root; Publish and Keep variants:
      // proposalsSpent per root; no duplicate per root.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const h1 = await WtScenarioHarness.open(t.root, { name: 'res14-publish', clock: () => clock.now() })
      await h1.addFloatingExternal('front', 'front-repo', 'front.txt')
      await h1.addFloatingExternal('back', 'back-repo', 'back.txt')
      const wt1 = await h1.createWorktree('wt-res14-pub', { live: true })
      await writeFile(join(wt1.worktreePath, 'front', 'front.txt'), 'front publish edit\n', 'utf8')
      await writeFile(join(wt1.worktreePath, 'back', 'back.txt'), 'back publish edit\n', 'utf8')

      await h1.actions.flow.start(wt1.sessionId, { choice: 'commit', requestedBy: 'window' })
      await h1.actions.settled()
      await h1.approveReview(wt1.sessionId)

      const pubSpent = h1.actions.spentProposals.filter((entry) => entry.sessionId === wt1.sessionId)
      const pubRoots = pubSpent.flatMap((entry) => entry.roots)
      const pubUniqueKeys = new Set(pubRoots.map((root) => PathCompare.comparable(root.scopeRoot)))
      t.check('Publish variant reports proposalsSpent once per root with revisions and proven=true',
        pubSpent.length === 1
        && pubSpent[0].proven === true
        && pubRoots.length === 3
        && pubUniqueKeys.size === 3
        && pubRoots.every((root) => root.revisions.length === 1),
        JSON.stringify(pubSpent))

      // Keep variant: Publish, keep worktree.
      const h2 = await WtScenarioHarness.open(t.root, { name: 'res14-keep', clock: () => clock.now() })
      await h2.addFloatingExternal('front', 'front-repo', 'front.txt')
      await h2.addFloatingExternal('back', 'back-repo', 'back.txt')
      const wt2 = await h2.createWorktree('wt-res14-keep', { live: true })
      await writeFile(join(wt2.worktreePath, 'front', 'front.txt'), 'front keep edit\n', 'utf8')
      await writeFile(join(wt2.worktreePath, 'back', 'back.txt'), 'back keep edit\n', 'utf8')

      await h2.actions.flow.start(wt2.sessionId, { choice: 'commit', requestedBy: 'window' })
      await h2.actions.settled()
      await h2.approveReview(wt2.sessionId, { ending: 'keep' })

      const keepSpent = h2.actions.spentProposals.filter((entry) => entry.sessionId === wt2.sessionId)
      const keepRoots = keepSpent.flatMap((entry) => entry.roots)
      const keepUniqueKeys = new Set(keepRoots.map((root) => PathCompare.comparable(root.scopeRoot)))
      t.check('Keep variant reports proposalsSpent per root with no duplicate per root',
        keepSpent.length === 1
        && keepSpent[0].proven === true
        && keepRoots.length === 3
        && keepUniqueKeys.size === 3
        && keepRoots.every((root) => root.revisions.length === 1),
        JSON.stringify(keepSpent))
    },
  },
  {
    id: 'T-WS-RES-16',
    level: 'H',
    async run(t) {
      // F1 + F5 + F8; ending `continue`; main-copy UPDATE conflicts:
      // Continuation waits at awaiting-update and switches only after the UPDATE conflict is settled.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'res16', clock: () => clock.now() })
      const wt = await harness.createWorktree('wt-res16', { live: true, nativeSessionId: 'native-res16', editA: 'line 1\nworktree landed line\n' })
      await harness.addMainCopyOverlap('a.txt', 'line 1\nconflicting main copy edit\n')
      const cont = new WtContinuationHarness(harness, { now: () => clock.now() })

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      await harness.approveReview(wt.sessionId, { ending: 'continue' })
      await cont.continuation.advance(wt.sessionId)

      const whileConflicted = harness.record(wt.sessionId)
      t.check('UPDATE stopped on conflict and continuation stays at awaiting-update without switching',
        whileConflicted?.svnAction?.kind === 'update-main'
        && whileConflicted.svnAction.needs?.kind === 'conflict'
        && whileConflicted.continuation?.step === 'awaiting-update'
        && whileConflicted.continuation.delivered !== true
        && cont.convertedEvents.length === 0
        && cont.resumeCalls.length === 0,
        JSON.stringify({ svnAction: whileConflicted?.svnAction?.needs, continuation: whileConflicted?.continuation, converted: cont.convertedEvents.length }))

      // Settle the main-copy UPDATE conflict by hand -> UPDATE finishes -> continuation switches and delivers.
      await writeFile(join(harness.owner, 'a.txt'), 'line 1\nconflicting main copy edit\nworktree landed line\n', 'utf8')
      const resolved = await harness.actions.flow.resolveConflict(wt.sessionId, {
        path: 'a.txt',
        option: 'merged',
        confirm: false,
        requestedBy: 'window',
        by: 'person',
      })
      await harness.actions.settled()
      t.check('UPDATE conflict settled and UPDATE completed', resolved.ok && harness.record(wt.sessionId)?.svnAction === undefined,
        resolved.ok ? JSON.stringify({ svnAction: harness.record(wt.sessionId)?.svnAction }) : resolved.detail)

      await cont.continuation.advance(wt.sessionId)
      const afterSettle = harness.record(wt.sessionId)
      t.check('continuation switched to main copy and delivered after UPDATE conflict settlement',
        afterSettle?.continuation?.delivered === true
        && cont.convertedEvents.length === 1
        && cont.resumeCalls.length === 1
        && cont.deliverCalls.length === 1
        && afterSettle.directory.mode === 'adHoc'
        && PathCompare.comparable(afterSettle.directory.path) === PathCompare.comparable(harness.owner),
        JSON.stringify({ continuation: afterSettle?.continuation, directory: afterSettle?.directory }))
    },
  },
  {
    id: 'T-WS-RES-17',
    level: 'H',
    async run(t) {
      // F1 + F8; ending `continue`; move to main copy fails:
      // Commit kept; switch retries from its persisted step; wait explains Start linked session.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'res17', clock: () => clock.now() })
      const wt = await harness.createWorktree('wt-res17', { live: true, nativeSessionId: 'native-res17' })
      let failMove = true
      const cont = new WtContinuationHarness(harness, {
        now: () => clock.now(),
        move: async () => failMove
          ? { kind: 'refused', reason: 'Claude conversation file is locked by another process', fallback: 'linked-session' }
          : { kind: 'moved' },
      })

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      await harness.approveReview(wt.sessionId, { ending: 'continue' })
      await cont.continuation.advance(wt.sessionId)

      const failedRec = harness.record(wt.sessionId)
      t.check('commit is kept and move failure records step=moving with linked-session fallback',
        failedRec?.worktreeOutcome?.result === 'committed'
        && failedRec.continuation?.step === 'moving'
        && failedRec.continuation.failed?.step === 'moving'
        && failedRec.continuation.failed.fallback === 'linked-session'
        && failedRec.continuation.failed.reason.includes('locked'),
        JSON.stringify({ outcome: failedRec?.worktreeOutcome?.result, continuation: failedRec?.continuation }))

      // Retry from persisted moving step: conversion does not run again, move succeeds, resume & deliver succeed.
      failMove = false
      const retried = await cont.continuation.retry(wt.sessionId)
      const afterRetry = harness.record(wt.sessionId)
      t.check('Retry resumed from persisted moving step and delivered',
        retried.ok
        && cont.convertedEvents.length === 1
        && cont.moveCalls.length === 2
        && cont.resumeCalls.length === 1
        && cont.deliverCalls.length === 1
        && afterRetry?.continuation?.delivered === true
        && afterRetry.continuation.failed === undefined,
        JSON.stringify({ retried, converted: cont.convertedEvents.length, moves: cont.moveCalls.length, continuation: afterRetry?.continuation }))
    },
  },
  {
    id: 'T-WS-RES-18',
    level: 'H',
    async run(t) {
      // F1 + F8; ending `continue`; agent exits before prompt is delivered:
      // Switch rolls back to `resuming` and retries; prompt typed once.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'res18', clock: () => clock.now() })
      const wt = await harness.createWorktree('wt-res18', { live: true, nativeSessionId: 'native-res18' })
      let exitedOnce = false
      let promptsTyped = 0
      const cont = new WtContinuationHarness(harness, {
        now: () => clock.now(),
        deliver: async () => {
          if (!exitedOnce) {
            exitedOnce = true
            return { ok: false, reason: 'The resumed session exited with code 1 before prompt delivery', exited: true }
          }
          promptsTyped += 1
          return { ok: true }
        },
      })

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      await harness.approveReview(wt.sessionId, { ending: 'continue' })
      await cont.continuation.advance(wt.sessionId)

      const rolledBack = harness.record(wt.sessionId)
      t.check('agent exit before delivery rolls continuation back to resuming',
        rolledBack?.continuation?.step === 'resuming'
        && rolledBack.continuation.failed?.step === 'resuming'
        && promptsTyped === 0,
        JSON.stringify({ continuation: rolledBack?.continuation, promptsTyped }))

      const retried = await cont.continuation.retry(wt.sessionId)
      const delivered = harness.record(wt.sessionId)
      t.check('Retry re-runs resuming and types prompt exactly once',
        retried.ok
        && cont.resumeCalls.length === 2
        && cont.deliverCalls.length === 2
        && promptsTyped === 1
        && delivered?.continuation?.delivered === true,
        JSON.stringify({ retried, resumes: cont.resumeCalls.length, delivers: cont.deliverCalls.length, promptsTyped, continuation: delivered?.continuation }))
    },
  },
  {
    id: 'T-WS-RES-19',
    level: 'H',
    async run(t) {
      // F1 + F8; ticket session with ending `continue`:
      // Ticket closes once, after the continuation is confirmed in the main copy.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'res19', clock: () => clock.now() })
      const wt = await harness.createWorktree('wt-res19', {
        live: true,
        nativeSessionId: 'native-res19',
        ticket: {
          sourceId: 'svntea',
          ticketId: 'owner/repo#42',
          number: 42,
          title: 'Ticket 42',
          url: 'https://tracker.example/owner/repo/issues/42',
        } as unknown as NonNullable<ReturnType<WtScenarioHarness['record']>>['ticket'],
      })
      const cont = new WtContinuationHarness(harness, { now: () => clock.now() })
      const closedRevisions: string[][] = []
      cont.commitActions.register({
        kind: 'ticket.close',
        validate: () => null,
        run: async (_payload, context) => {
          closedRevisions.push([...context.revisions])
          return { ok: true, detail: `Closed ticket with ${context.revisions.join(', ')}` }
        },
      })
      const review = new WtReviewHarness(harness, undefined, cont.commitActions)
      review.messages.seed(wt.sessionId, wt.worktreePath, [{
        id: 'close-ticket-42',
        kind: 'ticket.close',
        title: 'Close ticket #42',
        payload: { number: 42 },
      }], clock.now())

      harness.actions.onProposalsSpent = (spent) => {
        const finishRevisions = [...new Set(spent.roots.flatMap((r) => r.revisions))]
        for (const root of spent.roots) {
          if (spent.proven)
            review.manager.forgetProposal(spent.sessionId, root.scopeRoot, {
              revisions: root.revisions,
              finishRevisions,
              ...(spent.ending === undefined ? {} : { ending: spent.ending }),
            })
          else
            review.manager.proposalUnproven(spent.sessionId, root.scopeRoot)
        }
      }

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      await harness.approveReview(wt.sessionId, { ending: 'continue' })
      await cont.commitActions.settled()

      const runsBeforeContinue = cont.commitActions.runs(wt.sessionId)
      const closeActionBefore = runsBeforeContinue.flatMap((r) => r.actions).find((a) => a.kind === 'ticket.close')
      t.check('ticket close is deferred while continuation is pending',
        closedRevisions.length === 0 && closeActionBefore?.state === 'skipped',
        JSON.stringify({ closedRevisions, runsBeforeContinue }))

      // Confirm continuation in the main copy -> reroot commit actions -> close ticket once.
      await cont.continuation.advance(wt.sessionId)
      t.check('continuation confirmed in main copy and rerooted commit actions',
        harness.record(wt.sessionId)?.continuation?.delivered === true
        && cont.commitActions.runs(wt.sessionId, harness.owner).length === 1,
        JSON.stringify({ continuation: harness.record(wt.sessionId)?.continuation, runsAtMain: cont.commitActions.runs(wt.sessionId, harness.owner) }))

      const firstClose = await cont.ticketCloser.close({ kind: 'sessionId', sessionId: wt.sessionId })
      const secondClose = await cont.ticketCloser.close({ kind: 'sessionId', sessionId: wt.sessionId })
      t.check('ticket closed once after continuation confirmed and second close refused as already-closed',
        firstClose.ok
        && firstClose.value.closed === true
        && closedRevisions.length === 1
        && !secondClose.ok
        && secondClose.code === 'already-closed',
        JSON.stringify({ firstClose, secondClose, closedRevisions }))
    },
  },
  {
    id: 'T-WS-RES-20',
    level: 'H',
    async run(t) {
      // F1 + F8; ending `continue`; main-copy UPDATE fails (main copy locked):
      // Continuation names the UPDATE failure; commit is kept; Retry runs UPDATE again.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'res20', clock: () => clock.now() })
      const wt = await harness.createWorktree('wt-res20', { live: true, nativeSessionId: 'native-res20' })
      const cont = new WtContinuationHarness(harness, { now: () => clock.now() })

      // Hold a foreign lease on the main copy so the main-copy UPDATE fails/blocks when Finish finishes publishing.
      const foreignLease = new WorktreeLease('foreign-res20', () => [], undefined, undefined, () => clock.now())
      const leaseHandle = await foreignLease.take(harness.owner, 'update')
      if (!leaseHandle.ok) throw new Error('Could not acquire foreign lease on main copy')
      try {
        await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
        await harness.actions.settled()
        await harness.approveReview(wt.sessionId, { ending: 'continue' })
        await cont.continuation.advance(wt.sessionId)
      } finally {
        await leaseHandle.release()
      }

      const afterFailure = harness.record(wt.sessionId)
      t.check('commit is kept when main-copy UPDATE fails',
        afterFailure?.worktreeOutcome?.result === 'committed',
        JSON.stringify({ outcome: afterFailure?.worktreeOutcome }))
      t.check('continuation stops and names the main-copy UPDATE failure',
        afterFailure?.continuation?.failed !== undefined
        && afterFailure.continuation.failed.step === 'awaiting-update',
        JSON.stringify({ continuation: afterFailure?.continuation, svnAction: afterFailure?.svnAction?.needs }))

      // Release is done above; Retry should run the UPDATE again and finish continuation.
      const retried = await cont.continuation.retry(wt.sessionId)
      await harness.actions.settled()
      await cont.continuation.advance(wt.sessionId)
      const finalRecord = harness.record(wt.sessionId)
      t.check('Retry runs UPDATE again and completes continuation',
        retried.ok && finalRecord?.continuation?.delivered === true,
        JSON.stringify({ retried, continuation: finalRecord?.continuation, svnAction: finalRecord?.svnAction?.needs }))
    },
  },
  {
    id: 'T-WS-RES-21',
    level: 'H',
    async run(t) {
      // F1 + F8; ending `continue`; conversion of the session fails:
      // Session keeps its WT identity; commit kept; Retry converts again; Start linked session offered.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'res21', clock: () => clock.now() })
      const wt = await harness.createWorktree('wt-res21', { live: true, nativeSessionId: 'native-res21' })
      let failConversion = true
      const cont = new WtContinuationHarness(harness, {
        now: () => clock.now(),
        isDirectory: (path) => !failConversion && existsSync(path),
      })

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      await harness.approveReview(wt.sessionId, { ending: 'continue' })
      await cont.continuation.advance(wt.sessionId)

      const failed = harness.record(wt.sessionId)
      t.check('commit kept and session retains its WT directory identity when conversion fails',
        failed?.worktreeOutcome?.result === 'committed'
        && failed.continuation?.step === 'converting'
        && failed.continuation.failed?.step === 'converting'
        && failed.directory.mode === 'adHoc'
        && PathCompare.comparable(failed.directory.path) === PathCompare.comparable(wt.worktreePath),
        JSON.stringify({ outcome: failed?.worktreeOutcome?.result, continuation: failed?.continuation, directory: failed?.directory }))
      t.check('Start linked session fallback is offered on conversion failure',
        failed?.continuation?.failed?.fallback === 'linked-session',
        JSON.stringify(failed?.continuation?.failed))

      failConversion = false
      const retried = await cont.continuation.retry(wt.sessionId)
      const afterRetry = harness.record(wt.sessionId)
      t.check('Retry converts the session to main copy and completes delivery',
        retried.ok
        && afterRetry?.continuation?.delivered === true
        && afterRetry.directory.mode === 'adHoc'
        && PathCompare.comparable(afterRetry.directory.path) === PathCompare.comparable(harness.owner),
        JSON.stringify({ retried, continuation: afterRetry?.continuation, directory: afterRetry?.directory }))
    },
  },
  {
    id: 'T-WS-RES-04',
    level: 'H',
    async run(t) {
      // Variant 1: checks fail -> Retry reruns checks without svn update.
      const clock1 = new FakeClock(Date.UTC(2026, 11, 16))
      const h1 = await WtScenarioHarness.open(t.root, { name: 'checks-retry', clock: () => clock1.now() })
      const failFlag = join(t.root, 'fail-check.flag')
      const checkScript = join(t.root, 'check-lint.mjs')
      await writeFile(failFlag, '1', 'utf8')
      await writeFile(checkScript, `import { existsSync } from 'node:fs'\nif (existsSync(${JSON.stringify(failFlag)})) { console.error('lint failed'); process.exit(2) }\n`, 'utf8')
      h1.actions.checksOf = () => [{
        name: 'lint',
        command: `node "${checkScript}"`,
      }]
      const wt1 = await h1.createWorktree('wt-res04-chk', { live: true })
      await h1.actions.flow.start(wt1.sessionId, { choice: 'commit', requestedBy: 'window' })
      await h1.actions.settled()
      t.check('checks variant waits at checks-failed', h1.lifecycle(wt1.sessionId)?.wait?.kind === 'checks-failed')

      const updatesBefore = h1.svnCalls('update')
      await rm(failFlag, { force: true })
      await h1.actions.flow.start(wt1.sessionId, { choice: 'commit', requestedBy: 'window' })
      await h1.actions.settled()
      t.check('checks retry runs checks without svn update', h1.svnCalls('update') === updatesBefore && h1.actions.checkRuns === 2 && h1.lifecycle(wt1.sessionId)?.step === 'reviewing',
        JSON.stringify({ updatesBefore, updatesAfter: h1.svnCalls('update'), checkRuns: h1.actions.checkRuns, step: h1.lifecycle(wt1.sessionId)?.step, wait: h1.lifecycle(wt1.sessionId)?.wait }))

      // Variant 2: publish fails with svn-failed -> Retry reruns publish without rerunning sync or checks.
      const clock2 = new FakeClock(Date.UTC(2026, 11, 16))
      const h2 = await WtScenarioHarness.open(t.root, { name: 'publish-retry', clock: () => clock2.now() })
      h2.actions.checksOf = () => [{ name: 'pass-check', command: `node -e "process.exit(0)"` }]
      const wt2 = await h2.createWorktree('wt-res04-pub', { live: true })
      const hookPath = join(h2.repository.directory, 'hooks', process.platform === 'win32' ? 'pre-commit.bat' : 'pre-commit')
      await writeFile(hookPath, process.platform === 'win32'
        ? '@echo off\r\necho Hook rejected commit 1>&2\r\nexit /b 1\r\n'
        : '#!/bin/sh\necho "Hook rejected commit" >&2\nexit 1\n', 'utf8')

      await h2.actions.flow.start(wt2.sessionId, { choice: 'commit', requestedBy: 'window' })
      await h2.actions.settled()
      await h2.approveReview(wt2.sessionId)
      t.check('publish variant waits at svn-failed', h2.lifecycle(wt2.sessionId)?.wait?.kind === 'svn-failed', h2.lifecycle(wt2.sessionId)?.wait?.kind)

      await rm(hookPath, { force: true })
      const updatesBeforePubRetry = h2.svnCalls('update')
      const checksBeforePubRetry = h2.actions.checkRuns
      await h2.actions.flow.start(wt2.sessionId, { choice: 'commit', requestedBy: 'window' })
      await h2.actions.settled()
      const afterRetry = h2.lifecycle(wt2.sessionId)
      t.check('publish retry recovers not-landed to review without rerunning sync or checks',
        afterRetry?.step === 'reviewing'
        && afterRetry.wait?.kind === 'review'
        && h2.svnCalls('update') === updatesBeforePubRetry
        && h2.actions.checkRuns === checksBeforePubRetry,
        JSON.stringify({ step: afterRetry?.step, wait: afterRetry?.wait?.kind, updates: h2.svnCalls('update'), checks: h2.actions.checkRuns }))

      await h2.approveReview(wt2.sessionId)
      t.check('re-approved publish commits without rerunning checks', h2.record(wt2.sessionId)?.worktreeOutcome?.result === 'committed'
        && h2.actions.checkRuns === checksBeforePubRetry,
        JSON.stringify({ outcome: h2.record(wt2.sessionId)?.worktreeOutcome?.result, updates: h2.svnCalls('update'), checks: h2.actions.checkRuns }))
    },
  },
  {
    id: 'T-WS-RES-09',
    level: 'H',
    async run(t) {
      // 200 results with one unreadable row -> load + list answers under 2 s.
      const resultsDir = join(t.root, 'results-200')
      const logsDir = join(t.root, 'results-200-logs')
      await mkdir(resultsDir, { recursive: true })
      const now = Date.UTC(2026, 11, 16)
      await Promise.all(Array.from({ length: 200 }, (_, i) => {
        const actionId = `res-row-${String(i).padStart(3, '0')}`
        const row = WorktreeResultsStore.recordOf({
          actionId,
          action: 'finish',
          result: 'committed',
          sessionId: `session-${i}`,
          title: `Session ${i}`,
          worktreePath: join(t.root, `wt-${i}`),
          mainCopy: join(t.root, 'owner'),
          directoryId: null,
          removal: 'removed',
          revisions: [{ repository: 'file:///repo', revision: i + 2, label: 'receipt', paths: ['/a.txt'] }],
          lines: [`Published: repo r${i + 2}`],
          logs: [],
          at: now - i * 1_000,
          caller: undefined,
        })
        return writeFile(join(resultsDir, `${actionId}.json`), JSON.stringify(row), 'utf8')
      }))
      await writeFile(join(resultsDir, 'corrupt-unreadable.json'), '{not valid json!!!', 'utf8')

      const reports: string[] = []
      const store = new WorktreeResultsStore(resultsDir, {
        now: () => now,
        logs: new ScriptLogStore(logsDir),
        report: (message) => { reports.push(message) },
      })
      const started = performance.now()
      await store.load()
      const listed = store.list({})
      const elapsedMs = performance.now() - started

      t.log(`Loaded and listed ${listed.length} results (+1 corrupt) in ${elapsedMs.toFixed(1)} ms`)
      t.check('sessions.worktreeResults answers under 2 s with all 200 valid rows',
        elapsedMs < 2_000 && listed.length === 200,
        JSON.stringify({ elapsedMs: Math.round(elapsedMs), count: listed.length, reports: reports.length }))
    },
  },
  {
    id: 'T-WS-RES-12',
    level: 'H',
    async run(t) {
      // F2; ticket seed actions on external mount `front`:
      // Publish -> seeds use Finish revisions, WC published counts done; Discard of a second WT releases tickets.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'res12', clock: () => clock.now() })
      await harness.addFloatingExternal('front', 'front-repo', 'front.txt')

      const commitActions = new CommitActionsRunner(join(harness.root, 'commit-actions.json'), {
        now: () => clock.now(),
        report: () => {},
      })
      const executedSeeds: { root: string; revisions: string[] }[] = []
      commitActions.register({
        kind: 'ticket.close',
        validate: () => null,
        run: async (_payload, context) => {
          executedSeeds.push({ root: context.root, revisions: [...context.revisions] })
          return { ok: true, detail: 'closed' }
        },
      })
      const review = new WtReviewHarness(harness, undefined, commitActions)

      harness.actions.onProposalsSpent = (spent) => {
        const finishRevisions = [...new Set(spent.roots.flatMap((r) => r.revisions))]
        for (const root of spent.roots) {
          if (spent.proven)
            review.manager.forgetProposal(spent.sessionId, root.scopeRoot, {
              revisions: root.revisions,
              finishRevisions,
              ...(spent.ending === undefined ? {} : { ending: spent.ending }),
            })
          else
            review.manager.proposalUnproven(spent.sessionId, root.scopeRoot)
        }
      }

      // WT1: edit only external mount `front/front.txt`, seed ticket.close at WT root.
      const wt1 = await harness.createWorktree('wt-res12-pub', { live: true, editA: null })
      await writeFile(join(wt1.worktreePath, 'front', 'front.txt'), 'front ticket fix\n', 'utf8')
      review.messages.seed(wt1.sessionId, wt1.worktreePath, [{
        id: 'seed-ticket-1',
        kind: 'ticket.close',
        title: 'Close ticket #101',
        payload: { number: 101 },
      }], clock.now())

      await harness.actions.flow.start(wt1.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      await harness.approveReview(wt1.sessionId)
      await commitActions.settled()

      const runs1 = commitActions.runs(wt1.sessionId)
      const doneAction = runs1.flatMap((r) => r.actions).find((a) => a.id === 'seed-ticket-1')
      t.check('ticket seed ran once using the Finish revisions of front and reached done',
        executedSeeds.length === 1
        && executedSeeds[0].revisions.length > 0
        && doneAction?.state === 'done',
        JSON.stringify({ executedSeeds, runs1 }))

      // WT2: seed ticket.close and Discard -> seed never runs; ticket action released/cleared.
      const wt2 = await harness.createWorktree('wt-res12-discard', { live: true })
      review.messages.seed(wt2.sessionId, wt2.worktreePath, [{
        id: 'seed-ticket-2',
        kind: 'ticket.close',
        title: 'Close ticket #102',
        payload: { number: 102 },
      }], clock.now())

      const discarded = await harness.actions.discard(wt2.sessionId)
      await commitActions.settled()
      const runs2 = commitActions.runs(wt2.sessionId)
      t.check('Discard of second WT releases ticket without executing the seeded close action',
        discarded.ok
        && harness.record(wt2.sessionId)?.worktreeOutcome?.worktree === 'removed'
        && executedSeeds.length === 1
        && runs2.length === 0,
        JSON.stringify({ discarded, executedSeeds: executedSeeds.length, runs2 }))
    },
  },
  {
    id: 'T-WS-RES-02',
    level: 'H',
    async run(t) {
      // F2 partial publish (WS-RES-02, #61): Keep, then Discard / Remove worktree ->
      // one publication result and one notification; publication facts stay on the WT across Keep.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'res02', clock: () => clock.now() })
      await harness.addFloatingExternal('front', 'front-repo', 'front.txt')
      const wt = await harness.createWorktree('wt-res02', {
        live: false,
        callerNotify: { sessionId: 'coordinator', text: 'wt-res02 publication' },
      })
      await writeFile(join(wt.worktreePath, 'front', 'front.txt'), 'front published change\n', 'utf8')

      // Block owner repository commits so `front` commits and owner fails -> partially-landed.
      const hookPath = join(harness.repository.directory, 'hooks', 'pre-commit.bat')
      await writeFile(hookPath, '@echo off\r\necho blocked by test hook 1>&2\r\nexit /b 1\r\n', 'utf8')

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      await harness.approveReview(wt.sessionId, { message: '[Fixture] Partial F2 publish' })

      const afterPartial = harness.lifecycle(wt.sessionId)
      const partialResults = harness.actions.results.list({ sessionId: wt.sessionId })
      const firstActionId = partialResults[0]?.actionId ?? ''
      t.check('F2 partial publish lands front external and stops at partially-landed with 1 result and 1 pending notify',
        afterPartial?.wait?.kind === 'partially-landed'
        && partialResults.length === 1
        && partialResults[0].result === 'partial'
        && partialResults[0].revisions.length === 1
        && harness.actions.results.pendingNotifies().length === 1,
        JSON.stringify({ wait: afterPartial?.wait?.kind, results: partialResults.length, pending: harness.actions.results.pendingNotifies().length }))

      // Deliver the single notification before Keep.
      await harness.actions.results.noteNotify([firstActionId], 'delivered', clock.advance(1_000))
      t.check('notification marked delivered', harness.actions.results.pendingNotifies().length === 0)

      // Press Keep -> phase kept, publication facts remain, still 1 result and 1 delivered notification.
      const kept = await harness.actions.flow.start(wt.sessionId, { choice: 'keep', requestedBy: 'window' })
      await harness.actions.settled()
      const afterKeepResults = harness.actions.results.list({ sessionId: wt.sessionId })
      t.check('Keep retains publication facts on WT with 1 result (kept) and no duplicate notification',
        kept.ok
        && harness.lifecycle(wt.sessionId)?.phase === 'kept'
        && (harness.lifecycle(wt.sessionId)?.publication?.revisions.length ?? 0) === 1
        && afterKeepResults.length === 1
        && afterKeepResults[0].actionId === firstActionId
        && afterKeepResults[0].removal === 'kept'
        && afterKeepResults[0].notify?.state === 'delivered'
        && harness.actions.results.pendingNotifies().length === 0,
        JSON.stringify({ kept, phase: harness.lifecycle(wt.sessionId)?.phase, results: afterKeepResults.map((r) => ({ id: r.actionId, removal: r.removal, notify: r.notify })) }))

      // Reload across restart, then Discard (Remove worktree) -> still 1 publication result (now removed) and 1 notification.
      await harness.reload()
      await harness.actions.results.load()
      const discarded = await harness.actions.flow.start(wt.sessionId, { choice: 'discard', requestedBy: 'window' })
      await harness.actions.settled()
      const finalResults = harness.actions.results.list({ sessionId: wt.sessionId })
      const finalRecord = harness.record(wt.sessionId)
      t.check('Discard after Keep updates the single publication result to removed with 1 notification total',
        discarded.ok
        && !existsSync(wt.worktreePath)
        && finalResults.length === 1
        && finalResults[0].actionId === firstActionId
        && finalResults[0].result === 'partial'
        && finalResults[0].removal === 'removed'
        && finalResults[0].revisions.length === 1
        && finalResults[0].notify?.state === 'delivered'
        && harness.actions.results.pendingNotifies().length === 0
        && (finalRecord?.retiredWorktree?.landed?.length ?? 0) === 1,
        JSON.stringify({
          discarded,
          exists: existsSync(wt.worktreePath),
          results: finalResults.map((r) => ({ id: r.actionId, action: r.action, result: r.result, removal: r.removal, notify: r.notify, revs: r.revisions.length })),
          pendingNotifies: harness.actions.results.pendingNotifies().length,
          landed: finalRecord?.retiredWorktree?.landed,
        }))
    },
  },
  {
    id: 'T-WS-RES-03',
    level: 'H',
    async run(t) {
      // F1 landed -> the proven card offers Close and More Open review (read only); the SessionManager's
      // landed pass closes such a row by itself, which this harness leaves to the explicit remove below;
      // draft stays unslimmed before Close, shows published revisions & approved message, refuses edit, and slims after Close.
      const clock = new FakeClock(Date.UTC(2026, 11, 16, 10, 30))
      const harness = await WtScenarioHarness.open(t.root, { name: 'res03', clock: () => clock.now() })
      const review = new WtReviewHarness(harness)
      const wt = await harness.createWorktree('wt-res03', { live: false })

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()

      const opened = await review.openWorkflowReview(wt.sessionId, 'window')
      t.check('opened workflow review for F1', opened.ok, JSON.stringify(opened))
      if (!opened.ok) return

      const approvedMessage = '[Fixture] Approved message for RES-03'
      const decided = await review.approveDraft('window', opened.value.draftId, { message: approvedMessage })
      await harness.actions.settled()
      review.manager.workflowChanged()
      t.check('approved and landed F1 through review harness',
        decided.ok && harness.record(wt.sessionId)?.worktreeOutcome?.result === 'committed',
        JSON.stringify({ decided, outcome: harness.record(wt.sessionId)?.worktreeOutcome }))

      // Proven row card offers Close and More Open review (read only).
      const record = harness.record(wt.sessionId)
      const landing = record === null ? null : LandedRows.landingOf(record)
      if (landing === null || record === null) { t.check('landing present', false); return }
      const holds = await harness.actions.landedRows.holds(landing.mainCopy, landing.landed)
      const info = harness.actions.landedRows.infoOf(landing.mainCopy, landing.landed, { provenAt: clock.now() })
      const card = WorktreeStateCards.of({ title: record.title, landing: info, outcome: record.worktreeOutcome })
      t.check('proven card offers Close and More Open review (read only)',
        holds === true
        && card?.state === 'landed-proven'
        && card.primary?.id === 'close-landed'
        && card.primary.label === 'Close'
        && card.more.some((press) => press.id === 'open-review-readonly' && press.label === 'Open review (read only)'),
        JSON.stringify({ holds, card }))

      // Open review (read only) before Close: shows published revisions and approved message, unslimmed selection, refuses edit.
      const readOnlyOpen = review.manager.openReview(wt.sessionId, 'latest', 'reader')
      const readOnlyDto = readOnlyOpen.ok ? review.manager.read('reader', readOnlyOpen.value.draftId) : null
      t.log(`RES-03 readOnlyDto=${JSON.stringify({ phase: readOnlyDto?.phase, message: readOnlyDto?.message, selection: readOnlyDto?.selection })}`)
      t.check('read-only review shows published revision and approved message and stays unslimmed before Close',
        readOnlyOpen.ok
        && readOnlyDto !== null
        && readOnlyDto.phase.kind === 'done'
        && /r?2/.test(readOnlyDto.phase.revision)
        && readOnlyDto.message === approvedMessage
        && (readOnlyDto.selection?.paths.length ?? 0) > 0,
        JSON.stringify({ readOnlyOpen, readOnlyDto }))

      if (readOnlyOpen.ok && readOnlyDto !== null) {
        const editAttempt = review.manager.edit('reader', {
          draftId: readOnlyDto.draftId,
          expectedRevision: readOnlyDto.revision,
          epoch: readOnlyDto.epoch ?? '',
          message: 'Attempted post-publish edit',
        }, 'person-local')
        t.check('editing a landed read-only review is refused',
          !editAttempt.ok,
          JSON.stringify(editAttempt))
      }

      // Close the proven row -> slimCompletedDto runs now and removes selection from persisted draft.
      await harness.records.remove(wt.sessionId)
      review.manager.workflowChanged()
      const afterClose = readOnlyOpen.ok ? review.manager.read('reader', readOnlyOpen.value.draftId) : null
      t.check('after Close, completed workflow draft is slimmed',
        afterClose !== null && afterClose.selection === undefined,
        JSON.stringify({ selection: afterClose?.selection }))
    },
  },
]
