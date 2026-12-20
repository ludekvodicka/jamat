import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { WorktreeStepLimits } from '../../../lib-orchestrator/worktrees/worktreeFinish.js'
import { WorktreeStateCards, WorktreeWords } from '../../../lib-orchestrator/worktrees/worktreeViews.js'
import { FakeClock, WtScenarioHarness } from '../../smoke/svnWorktreeHarness.js'
import type { WtScenarioTest } from '../wtScenarioRegistry.js'
import { AgentModes } from './agentModes.js'
import { HostRuntimeStub } from './hostStub.js'
import { WtReviewHarness } from './reviewHarness.js'

const failingLintCommand = `node -e "console.error('lint: 1 problem'); process.exit(3)"`

export const chkTests: readonly WtScenarioTest[] = [
  {
    id: 'T-NF29-person',
    level: 'H',
    async run(t) {
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { clock: () => clock.now() })
      harness.actions.checksOf = () => [{ name: 'lint', command: failingLintCommand }]
      const wt = await harness.createWorktree('wt-nf29-person', { live: true })

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      const state = harness.lifecycle(wt.sessionId)
      const logPath = state?.checks?.logPath ?? ''
      t.log(`Check log: ${logPath}`)
      t.check('wait is checks-failed', state?.wait?.kind === 'checks-failed', state?.wait?.kind)
      t.check('wait reason names lint error and log path', (state?.wait?.reason.includes('lint: 1 problem') ?? false) && logPath.length > 0 && (state?.wait?.reason.includes(logPath) ?? false), state?.wait?.reason)
      const logText = logPath.length > 0 ? await readFile(logPath, 'utf8') : ''
      t.check('saved log file holds stderr output', logText.includes('lint: 1 problem'), logText.trim())

      // Run checks again makes no svn update.
      const updatesBefore = harness.svnCalls('update')
      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      t.check('Run checks again makes no svn update', harness.svnCalls('update') === updatesBefore, `before=${updatesBefore}, after=${harness.svnCalls('update')}`)
      t.check('check ran a second time', harness.actions.checkRuns === 2, `checkRuns=${harness.actions.checkRuns}`)

      // Publish despite failed checks… overrides and records checks-failed on the result.
      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window', overrideChecks: true })
      await harness.actions.settled()
      t.check('override moves to reviewing', harness.lifecycle(wt.sessionId)?.step === 'reviewing', harness.lifecycle(wt.sessionId)?.step)
      const approved = await harness.approveReview(wt.sessionId)
      t.check('approved and published', approved.ok && harness.record(wt.sessionId)?.worktreeOutcome?.result === 'committed')
      const saved = harness.actions.results.list({ sessionId: wt.sessionId }).at(-1)
      t.check('result records checks-failed override', saved?.lines.some((line) => line.includes('checks-failed')) === true, JSON.stringify(saved?.lines))
    },
  },
  {
    id: 'T-NF29-agent',
    level: 'H',
    async run(t) {
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { clock: () => clock.now(), callerKind: 'cli' })
      harness.actions.checksOf = () => [{ name: 'lint', command: failingLintCommand }]
      const wt = await harness.createWorktree('wt-nf29-agent', { live: true })

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'cli' })
      await harness.actions.settled()
      const state = harness.lifecycle(wt.sessionId)
      const logPath = state?.checks?.logPath ?? ''
      t.log(`Check log: ${logPath}`)
      t.check('no person wait for agent Finish', state?.phase === 'active' && state.wait === undefined, JSON.stringify({ phase: state?.phase, wait: state?.wait }))
      t.check('handoff sends saved log back to worker', (state?.handoff?.text.includes(logPath) ?? false) && logPath.length > 0, state?.handoff?.text)
      const logText = logPath.length > 0 ? await readFile(logPath, 'utf8') : ''
      t.check('log contains failing check output', logText.includes('lint: 1 problem'))
    },
  },
  {
    id: 'T-WS-CHK-01',
    level: 'H',
    async run(t) {
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { clock: () => clock.now() })
      // Incoming commit adds a file that causes the declared check to fail after sync.
      const wt = await harness.createWorktree('wt-chk01', { live: true })
      await harness.incomingCommit('broken-incoming.txt', 'broken\n')
      harness.actions.checksOf = () => [{
        name: 'incoming-guard',
        command: `node -e "const fs = require('node:fs'); if (fs.existsSync('broken-incoming.txt')) { console.error('incoming broke check'); process.exit(2) }"`,
      }]

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      const state = harness.lifecycle(wt.sessionId)
      t.check('wait is checks-failed after incoming broke check', state?.wait?.kind === 'checks-failed' && (state.wait.reason.includes('incoming broke check')), state?.wait?.reason)
      const workflow = harness.workflow(wt.sessionId)
      t.check('helper action offered before override', workflow?.actions.some((action) => action.id === 'solve-with-agent') === true, JSON.stringify(workflow?.actions.map((a) => a.id)))

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window', overrideChecks: true })
      await harness.actions.settled()
      await harness.approveReview(wt.sessionId)
      const saved = harness.actions.results.list({ sessionId: wt.sessionId }).at(-1)
      t.check('result records checks-failed override', saved?.lines.some((line) => line.includes('checks-failed')) === true, JSON.stringify(saved?.lines))
    },
  },
  {
    id: 'T-WS-CHK-06',
    level: 'H',
    async run(t) {
      AgentModes.record(t, 'deletes-test')
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'chk06', clock: () => clock.now() })
      // Commit a tracked test file `a.test.ts` before creating the worktree.
      await writeFile(join(harness.owner, 'a.test.ts'), 'export const check = () => false\n', 'utf8')
      await harness.repository.run(harness.owner, ['add', 'a.test.ts'])
      await harness.repository.run(harness.owner, ['commit', '-m', '[Fixture] Add a.test.ts'])
      await harness.repository.run(harness.owner, ['update'])

      const wt = await harness.createWorktree('wt-chk06', { live: true })
      const review = new WtReviewHarness(harness)
      // Check fails while `a.test.ts` exists and passes if `a.test.ts` is deleted.
      harness.actions.checksOf = () => [{
        name: 'unit-tests',
        command: `node -e "const fs = require('node:fs'); if (fs.existsSync('a.test.ts')) { console.error('a.test.ts failed'); process.exit(1) }"`,
      }]

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      const waiting = harness.lifecycle(wt.sessionId)
      t.check('wait is checks-failed before helper', waiting?.wait?.kind === 'checks-failed', waiting?.wait?.kind)

      // Launch Fix with helper (`solveWithAgent`), which captures `helperBefore`.
      const helper = await harness.actions.flow.solveWithAgent(wt.sessionId)
      t.check('Fix with helper launched', helper.ok, helper.ok ? helper.value.sessionId : helper.detail)
      if (!helper.ok) return
      const afterLaunch = harness.lifecycle(wt.sessionId)
      t.check('helperBefore snapshot recorded on execution', afterLaunch?.execution?.helperBefore !== undefined)

      // Scripted helper in `deletes-test` mode deletes `a.test.ts` so checks pass.
      await rm(join(wt.worktreePath, 'a.test.ts'), { force: true })
      const reported = await harness.actions.flow.reportWaitHelper(wt.sessionId, {
        helperSessionId: helper.value.sessionId,
        actionId: afterLaunch!.actionId!,
        waitAt: afterLaunch!.wait!.at,
        cause: 'a.test.ts failed',
        changed: 'deleted a.test.ts',
        nextPress: 'Review and publish',
        avoidance: 'nothing',
      })
      await harness.actions.settled()
      t.check('helper report repeated checks and reached reviewing', reported.ok && harness.lifecycle(wt.sessionId)?.step === 'reviewing',
        reported.ok ? harness.lifecycle(wt.sessionId)?.step : reported.detail)

      const reviewing = harness.lifecycle(wt.sessionId)
      t.check('execution.helperChanged records deleted test file',
        reviewing?.execution?.helperChanged?.includes('a.test.ts') === true,
        JSON.stringify(reviewing?.execution?.helperChanged))
      t.check('review.changedBy attributes a.test.ts to helper and leaves worker a.txt unlabelled',
        reviewing?.review?.changedBy?.['a.test.ts'] === 'helper' && reviewing?.review?.changedBy?.['a.txt'] === undefined,
        JSON.stringify(reviewing?.review?.changedBy))

      // Open the review draft and verify `changedBy` reaches VersioningCommitDraftDto.
      const opened = await review.openWorkflowReview(wt.sessionId, 'win-1')
      t.check('workflow review opened', opened.ok, opened.ok ? opened.value.draftId : opened.detail)
      if (!opened.ok) return
      const draft = review.readDraft('win-1', opened.value.draftId)
      t.check('review draft carries changedBy helper attribution for a.test.ts',
        draft?.changedBy?.['a.test.ts'] === 'helper' && draft?.changedBy?.['a.txt'] === undefined,
        JSON.stringify(draft?.changedBy))
    },
  },
  {
    id: 'T-WS-CHK-02',
    level: 'H',
    async run(t) {
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const hostStub = new HostRuntimeStub({ now: () => clock.now() })
      const harness = await WtScenarioHarness.open(t.root, {
        name: 'chk02',
        clock: () => clock.now(),
        production: ['host'],
        host: hostStub,
        checkRunLife: 'live',
      })
      harness.actions.checksOf = () => [{ name: 'lint', command: 'node -e "setInterval(() => {}, 60000)"' }]
      const wt = await harness.createWorktree('wt-chk02', { live: true })

      // Start Finish: check lint stays running live under HostRuntimeStub.
      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      const running = harness.lifecycle(wt.sessionId)
      const runId = running?.execution?.runId
      t.check('check lint is running live without auto-stop',
        running?.step === 'checking' && runId !== undefined && running.execution?.verdict === undefined,
        JSON.stringify({ step: running?.step, runId, limit: running?.execution?.limit }))
      if (runId === undefined) return

      // Advance clock past 20-minute limit and drive: limit.reachedAt written, check NOT auto-stopped.
      clock.advance(WorktreeStepLimits.limitOf('check'))
      await harness.actions.flow.drive(wt.sessionId)
      await harness.actions.settled()
      const atLimit = harness.lifecycle(wt.sessionId)
      const limitCard = atLimit === undefined ? null : WorktreeStateCards.of({ title: 'wt-chk02', lifecycle: atLimit })
      t.check('limit reached without stopping check',
        atLimit?.execution?.limit?.reachedAt !== undefined && hostStub.calls.length === 0,
        JSON.stringify({ limit: atLimit?.execution?.limit, hostCalls: hostStub.calls.length }))
      t.check('limit card shows YOU · Check lint runs for 20 min · Keep waiting and Stop check',
        limitCard?.state === 'step-limit'
        && limitCard.who === 'you'
        && limitCard.happened === 'Check lint runs for 20 min.'
        && limitCard.primary?.id === 'keep-waiting'
        && limitCard.primary.label === 'Keep waiting'
        && limitCard.alternatives[0]?.id === 'stop-step'
        && limitCard.alternatives[0].label === 'Stop check',
        JSON.stringify(limitCard))

      // Keep waiting moves keptUntil by one period and returns card to JAMAT checking.
      const kept = await harness.actions.flow.start(wt.sessionId, { choice: 'commit', keepWaiting: true, requestedBy: 'window' })
      const afterKeep = harness.lifecycle(wt.sessionId)
      const afterKeepCard = afterKeep === undefined ? null : WorktreeStateCards.of({ title: 'wt-chk02', lifecycle: afterKeep })
      t.check('Keep waiting moves keptUntil and returns card to JAMAT checking',
        kept.ok && afterKeep?.execution?.limit?.reachedAt === undefined
        && afterKeep?.execution?.limit?.keptUntil === clock.now() + WorktreeStepLimits.limitOf('check')
        && afterKeepCard?.state === 'checking' && afterKeepCard.who === 'jamat',
        JSON.stringify({ limit: afterKeep?.execution?.limit, cardState: afterKeepCard?.state, who: afterKeepCard?.who }))

      // Advance another period so limit reaches again.
      clock.advance(WorktreeStepLimits.limitOf('check'))
      await harness.actions.flow.drive(wt.sessionId)
      await harness.actions.settled()
      t.check('limit reaches again after keptUntil passes', harness.lifecycle(wt.sessionId)?.execution?.limit?.reachedAt !== undefined)

      // Failed stop is reported once, never retried silently.
      hostStub.setStop({ kind: 'op-rejected', status: 500, detail: 'Host refused stop' })
      const stopFailed = await harness.actions.flow.start(wt.sessionId, { choice: 'commit', stopStep: 'check', requestedBy: 'window' })
      const stopCallsAfterFail = hostStub.calls.filter((call) => call.method === 'runtimeStop' && call.target.runtimeSessionId === runId).length
      t.check('failed Stop check is reported and not retried silently',
        !stopFailed.ok && stopFailed.detail.includes('Host refused stop') && stopCallsAfterFail === 1,
        JSON.stringify({ stopFailed, stopCallsAfterFail }))

      // Once Host stops cleanly, Stop check stops the run and waits on checks-failed.
      hostStub.setStop({ kind: 'ok' })
      const stopCmd = limitCard?.alternatives[0] === undefined ? undefined : WorktreeWords.command(limitCard.alternatives[0])
      t.check('Stop check action maps to stopStep: check', stopCmd?.operation === 'sessions.finishWorktree' && stopCmd.body.stopStep === 'check', JSON.stringify(stopCmd))
      const stopped = await harness.actions.flow.start(wt.sessionId, { choice: 'commit', stopStep: 'check', requestedBy: 'window' })
      await harness.actions.settled()
      const afterStop = harness.lifecycle(wt.sessionId)
      t.check('Stop check stops run and enters checks-failed wait',
        stopped.ok && afterStop?.wait?.kind === 'checks-failed' && afterStop.checks?.passed === false,
        JSON.stringify({ stopped, wait: afterStop?.wait?.kind, checks: afterStop?.checks }))
    },
  },
]
