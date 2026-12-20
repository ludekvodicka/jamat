import { existsSync } from 'node:fs'
import { readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

async function findSavedFile(root: string, fileName: string): Promise<string | null> {
  if (!existsSync(root)) return null
  const entries = await readdir(root, { withFileTypes: true })
  for (const entry of entries) {
    const full = join(root, entry.name)
    if (entry.isFile() && entry.name === fileName) return full
    if (entry.isDirectory()) {
      const nested = await findSavedFile(full, fileName)
      if (nested !== null) return nested
    }
  }
  return null
}

import { PathCompare } from '../../../lib-orchestrator/shared/pathCompare.js'
import { WorktreeAgentTasks } from '../../../lib-orchestrator/worktrees/worktreeAgentTasks.js'
import { WorkerLiveness, WorktreeStepLimits } from '../../../lib-orchestrator/worktrees/worktreeFinish.js'
import { WorktreeStateCards, WorktreeWords } from '../../../lib-orchestrator/worktrees/worktreeViews.js'
import { FakeClock, WtScenarioHarness } from '../../smoke/svnWorktreeHarness.js'
import type { WtScenarioTest } from '../wtScenarioRegistry.js'
import { AgentModes } from './agentModes.js'
import { WtContinuationHarness } from './continuationHarness.js'

export const agtTests: readonly WtScenarioTest[] = [
  {
    id: 'T-NF14',
    level: 'H',
    async run(t) {
      // Variant 1: worker dies during checking; two resume attempts fail -> wait worker-lost; person Resume worker leaves the wait.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      let resumeAttempts = 0
      const harness = await WtScenarioHarness.open(t.root, {
        name: 'nf14-fail-twice',
        clock: () => clock.now(),
        production: ['liveness'],
        resumeWorker: async () => {
          resumeAttempts += 1
          return { ok: false, code: 'spawn-failed', detail: `resume refused #${resumeAttempts}` }
        },
      })
      const wt = await harness.createWorktree('wt-nf14', { live: true })
      harness.actions.checksOf = () => [{ name: 'lint', command: 'node -e "process.exit(0)"' }]
      let killed = false
      harness.actions.onCheck = async () => {
        if (killed) return
        killed = true
        // Worker dies during checking -> first observe fails resume #1, second observe fails resume #2 -> worker-lost.
        await harness.killWorker(wt.sessionId, 'process-exit')
        await harness.actions.workerLiveness!.observe(harness.records.list(), () => {})
      }

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()

      const lost = harness.lifecycle(wt.sessionId)
      t.check('resume failed twice', resumeAttempts === 2 && lost?.facts.worker.resumeFailures === 2,
        JSON.stringify({ resumeAttempts, failures: lost?.facts.worker.resumeFailures }))
      t.check('wait is worker-lost during checking', lost?.wait?.kind === 'worker-lost' && lost.step === 'checking',
        JSON.stringify({ step: lost?.step, wait: lost?.wait?.kind }))
      const actions = lost === undefined ? [] : WorktreeWords.actions(lost)
      t.check('Resume worker is primary action alongside Keep and Discard',
        actions[0]?.id === 'resume-worker' && actions[0].primary === true
        && actions.some((action) => action.id === 'keep') && actions.some((action) => action.id === 'discard'),
        JSON.stringify(actions.map((action) => ({ id: action.id, primary: action.primary }))))

      // Person presses Resume worker: leaves the wait and resets resume failures.
      await harness.reopenWorker(wt.sessionId)
      const afterResume = harness.lifecycle(wt.sessionId)
      t.check('Resume worker leaves worker-lost wait', afterResume?.wait === undefined
        && afterResume?.facts.worker.liveness === 'alive'
        && afterResume.facts.worker.resumeFailures === 0,
        JSON.stringify({ phase: afterResume?.phase, step: afterResume?.step, wait: afterResume?.wait, worker: afterResume?.facts.worker }))

      // Variant 2: a resumed worker that dies within proving time (30 s) counts as one failed resume;
      // the next attempt waits retryDelayMilliseconds (5 s), and a second failure enters worker-lost.
      const clock2 = new FakeClock(Date.UTC(2026, 11, 16))
      let attempts2 = 0
      const h2 = await WtScenarioHarness.open(t.root, {
        name: 'nf14-proving',
        clock: () => clock2.now(),
        production: ['liveness'],
        resumeWorker: async (sessionId) => {
          attempts2 += 1
          if (attempts2 === 1) {
            await h2.records.update(sessionId, (record) => ({ ...record, life: 'live', endedAt: undefined, exitReason: undefined }))
            return { ok: true, value: undefined }
          }
          return { ok: false, code: 'spawn-failed', detail: 'second resume refused' }
        },
      })
      const wt2 = await h2.createWorktree('wt-nf14-prove', { live: true })
      await h2.killWorker(wt2.sessionId, 'process-exit')
      t.check('first resume brought worker back alive', h2.lifecycle(wt2.sessionId)?.facts.worker.liveness === 'alive' && attempts2 === 1)

      // Worker dies 1 s after resume (within 30 s proving time): counts as failure 1 and waits 5 s before retry.
      clock2.advance(1_000)
      await h2.killWorker(wt2.sessionId, 'process-exit')
      t.check('early death counts as resume failure 1 and respects retry delay',
        h2.lifecycle(wt2.sessionId)?.facts.worker.resumeFailures === 1 && attempts2 === 1 && h2.lifecycle(wt2.sessionId)?.wait === undefined,
        JSON.stringify({ failures: h2.lifecycle(wt2.sessionId)?.facts.worker.resumeFailures, attempts2 }))

      // Advance past retryDelayMilliseconds: second resume fails -> worker-lost.
      clock2.advance(WorkerLiveness.retryDelayMilliseconds)
      await h2.actions.workerLiveness!.observe(h2.records.list(), () => {})
      t.check('second failure after retry delay enters worker-lost', h2.lifecycle(wt2.sessionId)?.wait?.kind === 'worker-lost' && attempts2 === 2)
    },
  },
  {
    id: 'T-WS-AGT-10',
    level: 'H',
    async run(t) {
      // F7; merger mode `quota` after one partial edit:
      // Partial edit kept only if guards pass, else restored from saved copies; wait names agent and reason.
      AgentModes.record(t, 'quota')
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'agt10', clock: () => clock.now() })
      const wt = await harness.createWorktree('wt-agt10', { live: false, editA: null })
      await harness.setupConflict(wt.worktreePath, 'a.txt', {
        incoming: 'line 1\nincoming a\n',
        worker: 'line 1\nworker a\n',
      })
      await harness.setupConflict(wt.worktreePath, 'delete.txt', {
        incoming: 'delete me\nincoming delete\n',
        worker: 'delete me\nworker delete\n',
      })

      // Merger settles a.txt cleanly (passes guards), writes a broken partial edit with conflict markers on delete.txt,
      // and then hits quota failure mid-task.
      harness.actions.onTask = AgentModes.taskHandler('quota', {
        actions: harness.actions,
        records: harness.records,
        quotaReason: 'claude quota exceeded (429 usage limit reached)',
        confirmed: true,
        partialEdit: {
          relativePath: 'delete.txt',
          content: '<<<<<<< .mine\nworker delete\n=======\nincoming delete\n>>>>>>> .r3\n',
        },
        onModeRun: async (spec) => {
          await writeFile(join(spec.cwd, 'a.txt'), 'line 1\nincoming a\nworker a\n', 'utf8')
          const settled = await harness.actions.flow.resolveConflict(wt.sessionId, {
            path: 'a.txt',
            option: 'merged',
            confirm: false,
            requestedBy: 'cli',
            by: 'merger',
          })
          if (!settled.ok) throw new Error(`clean partial settle failed: ${settled.detail}`)
        },
      })

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()

      const waiting = harness.lifecycle(wt.sessionId)
      const entries = waiting?.syncConflictSet?.entries ?? []
      const entryA = entries.find((entry) => entry.path === 'a.txt')
      const entryDelete = entries.find((entry) => entry.path === 'delete.txt')
      const aBytes = await readFile(join(wt.worktreePath, 'a.txt'), 'utf8')
      const deleteBytes = await readFile(join(wt.worktreePath, 'delete.txt'), 'utf8')
      const reason = waiting?.wait?.reason ?? ''

      t.check('wait is conflict-person after quota failure',
        waiting?.phase === 'waiting' && waiting.wait?.kind === 'conflict-person',
        JSON.stringify({ phase: waiting?.phase, step: waiting?.step, wait: waiting?.wait }))
      t.check('clean guarded partial edit (a.txt) is kept settled',
        entryA?.state === 'settled' && aBytes.includes('worker a') && aBytes.includes('incoming a'),
        JSON.stringify({ entryA, aBytes }))
      t.check('unguarded partial edit (delete.txt) stays open and is not accepted with conflict markers',
        entryDelete?.state !== 'settled' && deleteBytes.includes('worker delete'),
        JSON.stringify({ entryDelete, deleteBytes }))
      t.check('wait reason names the agent and quota reason',
        reason.toLowerCase().includes('claude') && reason.toLowerCase().includes('quota'),
        JSON.stringify({ reason }))
    },
  },
  {
    id: 'T-WS-AGT-18',
    level: 'H',
    async run(t) {
      // F7 with continuation-and-tasks-harness:
      // 1. Parent hand-off through resumeAgentTask (openInTerminal)
      // 2. Merger settlement goes through WorktreeLifecycle.resolveConflictAsRun via AgentTaskTools
      // 3. AgentTasks.command({ kind: 'override' }) refusal points to the override operation
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'agt18', clock: () => clock.now() })
      const wt = await harness.createWorktree('wt-agt18', { live: false, editA: null })
      await harness.setupConflict(wt.worktreePath, 'a.txt', {
        incoming: 'line 1\nincoming agt18\n',
        worker: 'line 1\nworker agt18\n',
      })

      const cont = new WtContinuationHarness(harness, {
        now: () => clock.now(),
        onDriverStart: (run, sink) => {
          sink.nativeId('native-merger-agt18', '1.0.0')
          void run
        },
      })
      cont.wireAgentTasksToFinish()

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()

      const duringMerger = harness.lifecycle(wt.sessionId)
      const mergerRunId = duringMerger?.execution?.merger?.runId
      t.check('merger started as a real AgentTasks run',
        mergerRunId !== undefined && cont.driver.runs.length === 1 && cont.agentTasks.list().some((task) => task.taskId === mergerRunId),
        JSON.stringify({ step: duringMerger?.step, mergerRunId, tasks: cont.agentTasks.list().map((task) => ({ id: task.taskId, state: task.state })) }))
      if (mergerRunId === undefined) return

      // 1. Hand off merger task to a PTY via openInTerminal -> resumeAgentTask.
      const handedOff = await cont.agentTasks.openInTerminal(mergerRunId)
      const handoffRecord = harness.record(mergerRunId)
      t.check('openInTerminal resumed agent task via resumeAgentTask and linked parent',
        handedOff.ok
        && handedOff.value.sessionId === mergerRunId
        && cont.resumedAgentTasks.length === 1
        && cont.resumedAgentTasks[0].sessionId === mergerRunId
        && cont.resumedAgentTasks[0].nativeSessionId === 'native-merger-agt18'
        && cont.resumedAgentTasks[0].spec.link.parentSessionId === wt.sessionId
        && handoffRecord?.life === 'live'
        && handoffRecord.scriptOf?.sessionId === wt.sessionId,
        JSON.stringify({ handedOff, resumed: cont.resumedAgentTasks.length, life: handoffRecord?.life, scriptOf: handoffRecord?.scriptOf }))

      // 2. Handed-off merger settles a.txt through AgentTaskTools -> WorktreeLifecycle.resolveConflictAsRun.
      const holder = cont.agentTasks.toolHolder(mergerRunId)
      t.check('handed-off merger retains active task token', holder !== null)
      if (holder === null) return
      await writeFile(join(wt.worktreePath, 'a.txt'), 'line 1\nincoming agt18\nworker agt18\n', 'utf8')
      const decided = await cont.taskTools.call({
        taskId: mergerRunId,
        token: holder.token,
        tool: 'conflict_decide',
        input: { path: 'a.txt', option: 'merged', reason: 'combined incoming and worker lines' },
      })
      const entryA = harness.lifecycle(wt.sessionId)?.syncConflictSet?.entries.find((e) => e.path === 'a.txt')
      const recordedDecisions = cont.agentTasks.list().find((task) => task.taskId === mergerRunId)?.decisions ?? []
      t.check('settlement went through resolveConflictAsRun and recorded decision',
        decided.ok
        && cont.resolveConflictAsRunCalls.length === 1
        && cont.resolveConflictAsRunCalls[0].runId === mergerRunId
        && cont.resolveConflictAsRunCalls[0].path === 'a.txt'
        && entryA?.state === 'settled'
        && entryA.by === 'merger'
        && recordedDecisions.length === 1,
        JSON.stringify({ decided, calls: cont.resolveConflictAsRunCalls, entryA, decisions: recordedDecisions.length }))

      // 3. AgentTasks.command({ kind: 'override' }) refusal names the override operation.
      const decisionId = recordedDecisions[0]?.decisionId ?? 'dec-1'
      const overrideCmd = await cont.agentTasks.command(
        mergerRunId,
        { kind: 'override', decisionId, option: 'mine' },
        'window',
      )
      t.check('AgentTasks.command({ kind: "override" }) refuses and names the sessions.overrideConflict operation',
        !overrideCmd.ok
        && overrideCmd.code === 'unsupported'
        && (overrideCmd.detail.includes('overrideConflict') || overrideCmd.detail.includes('sessions.overrideConflict')),
        JSON.stringify(overrideCmd))
    },
  },
  {
    id: 'T-WS-AGT-20',
    level: 'H',
    async run(t) {
      // F1 + F8; Finish waits at checks-failed; worker dies and fails to resume twice:
      // The checks-failed wait stays, Resume worker is exposed, and Resume worker does not restart the checks.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      let resumeAttempts = 0
      let checkRuns = 0
      const harness = await WtScenarioHarness.open(t.root, {
        name: 'agt20',
        clock: () => clock.now(),
        production: ['liveness'],
        resumeWorker: async () => {
          resumeAttempts += 1
          return { ok: false, code: 'spawn-failed', detail: `resume refused #${resumeAttempts}` }
        },
      })
      const wt = await harness.createWorktree('wt-agt20', { live: true })
      harness.actions.checksOf = () => [{ name: 'lint', command: 'node -e "console.error(\'lint failed\'); process.exit(3)"' }]
      harness.actions.onCheck = async () => { checkRuns += 1 }

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()

      t.check('initial wait is checks-failed after 1 check run',
        harness.lifecycle(wt.sessionId)?.wait?.kind === 'checks-failed' && checkRuns === 1,
        JSON.stringify({ wait: harness.lifecycle(wt.sessionId)?.wait, checkRuns }))

      // Worker dies at checks-failed and fails to resume twice.
      await harness.killWorker(wt.sessionId, 'process-exit')
      await harness.actions.workerLiveness!.observe(harness.records.list(), () => {})

      const afterLoss = harness.lifecycle(wt.sessionId)
      t.check('checks-failed wait stays after two failed resumes',
        afterLoss?.phase === 'waiting' && afterLoss.wait?.kind === 'checks-failed' && resumeAttempts === 2
        && afterLoss.facts.worker.resumeFailures === 2 && afterLoss.facts.worker.lostAt !== undefined
        && (afterLoss.facts.worker.lostReason ?? '').includes('resume refused'),
        JSON.stringify({ phase: afterLoss?.phase, wait: afterLoss?.wait, resumeAttempts, worker: afterLoss?.facts.worker }))

      const actions = afterLoss === undefined ? [] : WorktreeWords.actions(afterLoss)
      const card = afterLoss === undefined ? null : WorktreeStateCards.of({ title: 'wt-agt20', lifecycle: afterLoss })
      t.check('Resume worker exposed beside checks-failed without demoting its primary',
        actions.some((action) => action.id === 'resume-worker' && !action.primary)
        && card?.state === 'checks-failed'
        && card.more.some((press) => press.id === 'resume-worker'),
        JSON.stringify({ actions: actions.map((a) => ({ id: a.id, primary: a.primary })), cardState: card?.state, more: card?.more.map((p) => p.id) }))

      // Person presses Resume worker: leaves lost worker facts, keeps checks-failed wait, and does NOT restart checks.
      await harness.reopenWorker(wt.sessionId)
      const afterResume = harness.lifecycle(wt.sessionId)
      t.check('Resume worker clears lost facts, keeps checks-failed wait, and does not restart checks',
        afterResume?.phase === 'waiting'
        && afterResume.wait?.kind === 'checks-failed'
        && afterResume.facts.worker.liveness === 'alive'
        && afterResume.facts.worker.resumeFailures === 0
        && afterResume.facts.worker.lostAt === undefined
        && checkRuns === 1,
        JSON.stringify({ phase: afterResume?.phase, wait: afterResume?.wait, worker: afterResume?.facts.worker, checkRuns }))
    },
  },
  {
    id: 'T-WS-AGT-21-lost',
    level: 'H',
    async run(t) {
      // F1 + F8; Finish with ending keep publishes; live worker dies and resume fails twice:
      // Kept WT gets active supervision: wait worker-lost; Resume worker leaves the wait and restores kept.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      let resumeAttempts = 0
      const harness = await WtScenarioHarness.open(t.root, {
        name: 'agt21-lost',
        clock: () => clock.now(),
        production: ['liveness'],
        resumeWorker: async () => {
          resumeAttempts += 1
          return { ok: false, code: 'spawn-failed', detail: `kept resume refused #${resumeAttempts}` }
        },
      })
      const wt = await harness.createWorktree('wt-agt21-lost', { live: true })
      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      const approved = await harness.approveReview(wt.sessionId, { ending: 'keep' })
      t.check('Finish with ending keep published and kept the worktree with live worker',
        approved.ok
        && harness.lifecycle(wt.sessionId)?.phase === 'kept'
        && harness.lifecycle(wt.sessionId)?.facts.worker.liveness === 'alive',
        JSON.stringify({ approved, phase: harness.lifecycle(wt.sessionId)?.phase, worker: harness.lifecycle(wt.sessionId)?.facts.worker }))

      // Live worker dies and fails to resume twice.
      await harness.killWorker(wt.sessionId, 'process-exit')
      await harness.actions.workerLiveness!.observe(harness.records.list(), () => {})

      const lost = harness.lifecycle(wt.sessionId)
      t.check('kept worktree reaches worker-lost after two failed resumes',
        lost?.phase === 'waiting' && lost.wait?.kind === 'worker-lost'
        && resumeAttempts === 2 && lost.facts.worker.resumeFailures === 2,
        JSON.stringify({ phase: lost?.phase, wait: lost?.wait, resumeAttempts, worker: lost?.facts.worker }))

      const card = lost === undefined ? null : WorktreeStateCards.of({ title: 'wt-agt21-lost', lifecycle: lost })
      t.check('worker-lost card offers Resume worker and omits Discard after publication',
        card?.state === 'worker-lost:after' && card.primary?.id === 'resume-worker'
        && ![card.primary, ...card.alternatives, ...card.more].some((press) => press?.id === 'discard'),
        JSON.stringify({ state: card?.state, primary: card?.primary?.id, more: card?.more.map((p) => p.id) }))

      // Person presses Resume worker: leaves worker-lost and returns to kept phase.
      await harness.reopenWorker(wt.sessionId)
      const afterResume = harness.lifecycle(wt.sessionId)
      t.check('Resume worker leaves worker-lost and restores kept phase',
        afterResume?.phase === 'kept' && afterResume.wait === undefined
        && afterResume.facts.worker.liveness === 'alive' && afterResume.facts.worker.resumeFailures === 0,
        JSON.stringify({ phase: afterResume?.phase, wait: afterResume?.wait, worker: afterResume?.facts.worker }))
    },
  },
  {
    id: 'T-WS-AGT-21-discard',
    level: 'H',
    async run(t) {
      // F1 + F8; Finish with ending keep publishes; live worker changes a file and asks to discard:
      // Wait discard-requested with the reason; nothing removed before the person.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, {
        name: 'agt21-discard',
        clock: () => clock.now(),
        production: ['liveness'],
      })
      const wt = await harness.createWorktree('wt-agt21-discard', { live: true })
      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      const approved = await harness.approveReview(wt.sessionId, { ending: 'keep' })
      t.check('Finish with ending keep published and kept the worktree',
        approved.ok && harness.lifecycle(wt.sessionId)?.phase === 'kept',
        JSON.stringify({ approved, phase: harness.lifecycle(wt.sessionId)?.phase }))

      // Live worker changes a file in the kept worktree and requests discard.
      await writeFile(join(wt.worktreePath, 'a.txt'), 'line 1\nnew unshared edit after keep\n', 'utf8')
      const req = await harness.actions.flow.start(wt.sessionId, {
        choice: 'discard',
        requestedBy: 'cli',
        reason: 'Follow-up experiment abandoned',
      })
      await harness.actions.settled()

      const afterReq = harness.lifecycle(wt.sessionId)
      const stillOnDisk = existsSync(wt.worktreePath)
      t.check('worker discard request on kept dirty WT succeeds and sets wait discard-requested',
        req.ok && afterReq?.phase === 'waiting' && afterReq.wait?.kind === 'discard-requested'
        && afterReq.wait.reason === 'Follow-up experiment abandoned',
        JSON.stringify({ req, phase: afterReq?.phase, wait: afterReq?.wait }))
      t.check('worktree is not removed before the person confirms',
        stillOnDisk,
        JSON.stringify({ stillOnDisk }))
    },
  },
  {
    id: 'T-WS-AGT-06',
    level: 'H',
    async run(t) {
      // F7 + continuation-and-tasks-harness; merger task in its cancel window:
      // conflict_decide sent while task state is `cancelling` is refused and leaves the conflict open.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'agt06', clock: () => clock.now() })
      const wt = await harness.createWorktree('wt-agt06', { live: false, editA: null })
      await harness.setupConflict(wt.worktreePath, 'a.txt', {
        incoming: 'line 1\nincoming agt06\n',
        worker: 'line 1\nworker agt06\n',
      })

      const stopGate: { release: (() => void) | null } = { release: null }
      const cont = new WtContinuationHarness(harness, {
        now: () => clock.now(),
        onDriverStart: (_run, sink) => { sink.nativeId('native-merger-agt06', '1.0.0') },
        onDriverStop: async () => {
          await new Promise<void>((resolve) => { stopGate.release = resolve })
          return true
        },
      })
      cont.wireAgentTasksToFinish()

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()

      const mergerRunId = harness.lifecycle(wt.sessionId)?.execution?.merger?.runId
      t.check('merger started as an AgentTasks run', mergerRunId !== undefined, JSON.stringify({ mergerRunId }))
      if (mergerRunId === undefined) return
      const holder = cont.agentTasks.toolHolder(mergerRunId)
      t.check('merger has active task token before cancel', holder !== null)
      if (holder === null) return

      // Enter cancel window: task moves to `cancelling` while driver.stop() awaits releaseStop.
      const cancelling = cont.agentTasks.command(mergerRunId, { kind: 'cancel' }, 'window')
      t.check('task is in cancelling window', cont.agentTasks.info(mergerRunId)?.state === 'cancelling',
        JSON.stringify({ state: cont.agentTasks.info(mergerRunId)?.state }))

      await writeFile(join(wt.worktreePath, 'a.txt'), 'line 1\nincoming agt06\nworker agt06\n', 'utf8')
      const refused = await cont.taskTools.call({
        taskId: mergerRunId,
        token: holder.token,
        tool: 'conflict_decide',
        input: { path: 'a.txt', option: 'merged', reason: 'attempted during cancel window' },
      })
      const entryA = harness.lifecycle(wt.sessionId)?.syncConflictSet?.entries.find((e) => e.path === 'a.txt')
      t.check('conflict_decide refused during cancel window and conflict stays open',
        !refused.ok && refused.text === 'Refused' && cont.resolveConflictAsRunCalls.length === 0 && entryA?.state !== 'settled',
        JSON.stringify({ refused, calls: cont.resolveConflictAsRunCalls.length, entryA }))

      stopGate.release?.()
      await cancelling
      t.check('task finishes cancelling cleanly', cont.agentTasks.info(mergerRunId)?.state === 'cancelled')
    },
  },
  {
    id: 'T-WS-AGT-07',
    level: 'H',
    async run(t) {
      // F7 + reconcile-between-writes (`beforeMergerStart`):
      // A reconcile pass (`noteVerdict`) during `startMerger` between writing the merger pointer and `startRun`
      // does not mark the live merger failed.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'agt07', clock: () => clock.now() })
      const wt = await harness.createWorktree('wt-agt07', { live: false, editA: null })
      await harness.setupConflict(wt.worktreePath, 'a.txt', {
        incoming: 'line 1\nincoming agt07\n',
        worker: 'line 1\nworker agt07\n',
      })

      let reconcileResult: boolean | null = null
      let observedRunId: string | null = null
      harness.actions.beforeMergerStart = async ({ sessionId, runId }) => {
        observedRunId = runId
        reconcileResult = await harness.actions.flow.noteVerdict(sessionId, {
          kind: 'failed',
          reason: 'its merger session was lost during startup',
        })
      }
      harness.actions.onTask = async () => ({ stayLive: true, confirmed: true })

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()

      const after = harness.lifecycle(wt.sessionId)
      t.check('reconcile ran between pointer write and startRun and refused to mark merger failed',
        observedRunId !== null && reconcileResult === false,
        JSON.stringify({ observedRunId, reconcileResult }))
      t.check('live merger remains active without endedAt or failed verdict',
        after?.phase === 'finishing'
        && after.step === 'worker-resolving'
        && after.execution?.merger?.runId === observedRunId
        && after.execution.merger.endedAt === undefined
        && after.execution.verdict === undefined
        && after.execution.mergerFailed === undefined,
        JSON.stringify({ phase: after?.phase, step: after?.step, merger: after?.execution?.merger, verdict: after?.execution?.verdict, mergerFailed: after?.execution?.mergerFailed }))
    },
  },
  {
    id: 'T-WS-AGT-15',
    level: 'H',
    async run(t) {
      // F1; helper mode `edits-main-copy`:
      // 1. Visible helper terminal receives `writeRoot` confined to the WT; write policy denies writes outside the WT
      //    and reports `{ kind: 'write-refused', path }` before disk changes (main-copy file unchanged).
      // 2. A write that bypasses the policy into the main copy is saved by the NF25 overlap backup before UPDATE.
      AgentModes.record(t, 'edits-main-copy')
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'agt15', clock: () => clock.now() })
      const wt = await harness.createWorktree('wt-agt15', { live: true, editA: 'line 1\nwt published change\n' })
      const mainA = join(harness.owner, 'a.txt')
      const mainBefore = await readFile(mainA, 'utf8')

      // Part 1: Trigger checks-failed wait and start visible Fix with helper.
      const gateFile = join(wt.worktreePath, 'helper-fixed.flag')
      harness.actions.checksOf = () => [{
        name: 'lint',
        command: "node -e \"process.exit(require('node:fs').existsSync('helper-fixed.flag') ? 0 : 3)\"",
      }]
      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      t.check('Finish waits on checks-failed before Fix with helper', harness.lifecycle(wt.sessionId)?.wait?.kind === 'checks-failed')

      const helper = await harness.actions.flow.solveWithAgent(wt.sessionId)
      const launch = harness.actions.lastWaitHelperLaunch
      const helperRecord = helper.ok ? harness.record(helper.value.sessionId) : null
      const helperPolicy = WorktreeAgentTasks.writePolicyOf('helper', wt.worktreePath, [])
      t.check('visible helper launch receives writeRoot confined to the worktree',
        helper.ok
        && launch?.writeRoot !== undefined
        && PathCompare.comparable(launch.writeRoot) === PathCompare.comparable(wt.worktreePath)
        && helperRecord?.agent?.writeRoot !== undefined
        && PathCompare.comparable(helperRecord.agent.writeRoot) === PathCompare.comparable(wt.worktreePath)
        && helperPolicy.allow.includes(`${wt.worktreePath}/**`)
        && helperPolicy.deny.includes('**'),
        JSON.stringify({ helper, writeRoot: launch?.writeRoot, recordWriteRoot: helperRecord?.agent?.writeRoot, helperPolicy }))

      // Verify driver write policy refuses a write to the main copy and logs `{ kind: 'write-refused', path }` before disk changes.
      const cont = new WtContinuationHarness(harness, {
        now: () => clock.now(),
        onDriverStart: (run, sink) => {
          sink.nativeId('native-helper-agt15', '1.0.0')
          const allowed = run.spec.policy.writes !== 'any' && run.spec.policy.writes !== 'none'
            ? run.spec.policy.writes.paths.some((root) => PathCompare.isInside(root, mainA))
            : run.spec.policy.writes === 'any'
          if (!allowed) sink.event({ kind: 'write-refused', path: mainA })
          sink.turnEnded({ structured: undefined, text: 'refused write outside worktree' })
        },
      })
      const startedTask = await cont.agentTasks.start({
        kind: 'svn-merger',
        title: 'Write policy probe',
        agent: { agentId: 'claude', accountId: 'main' },
        conversation: { mode: 'new' },
        cwd: wt.worktreePath,
        readableDirs: [],
        prompt: 'Attempt write to main copy',
        questions: false,
        tools: [],
        policy: { shell: 'deny', writes: { paths: [wt.worktreePath] }, approvals: 'ask' },
        result: null,
        input: 'trusted',
        link: { parentSessionId: wt.sessionId, terminal: {} },
      }, { taskId: 'agt15-policy-probe', env: {} })
      await new Promise((r) => setTimeout(r, 30))
      const taskPage = await cont.agentTasks.read('agt15-policy-probe', 0)
      const refusedEvent = taskPage?.events.find((e) => e.kind === 'write-refused')
      const mainAfterPolicyRefusal = await readFile(mainA, 'utf8')
      t.check('write policy refuses main-copy write, records write-refused event, and leaves main-copy file unchanged',
        startedTask.ok
        && refusedEvent !== undefined
        && refusedEvent.kind === 'write-refused'
        && PathCompare.comparable(refusedEvent.path) === PathCompare.comparable(mainA)
        && mainAfterPolicyRefusal === mainBefore,
        JSON.stringify({ startedTask, refusedEvent, mainChanged: mainAfterPolicyRefusal !== mainBefore }))

      // Part 2: A write bypassing the policy (e.g. via shell) lands in the main copy; Finish publishes and UPDATE's NF25
      // overlap backup saves the main-copy edit before running `svn update`.
      const bypassText = 'line 1\nbypassed stray edit in main copy\n'
      await writeFile(mainA, bypassText, 'utf8')
      await writeFile(gateFile, 'fixed\n', 'utf8')
      const wait = harness.lifecycle(wt.sessionId)
      if (helper.ok && wait?.actionId !== null && wait?.actionId !== undefined && wait.wait !== undefined) {
        await harness.actions.flow.reportWaitHelper(wt.sessionId, {
          actionId: wait.actionId,
          waitAt: wait.wait.at,
          helperSessionId: helper.value.sessionId,
          cause: 'missing gate file',
          changed: 'helper-fixed.flag',
          nextPress: 'Review and publish',
          avoidance: 'nothing',
        })
        await harness.actions.settled()
      }
      const approved = await harness.approveReview(wt.sessionId)
      const savedWorking = await findSavedFile(`${harness.logsDir}-results`, 'working')
      const savedStatePath = savedWorking === null ? null : join(savedWorking, '..', 'state.json')
      const savedState = savedStatePath !== null && existsSync(savedStatePath)
        ? JSON.parse(await readFile(savedStatePath, 'utf8')) as { path?: string } : null
      const backupText = savedWorking === null ? '' : await readFile(savedWorking, 'utf8')
      t.check('bypass write in main copy is saved by NF25 overlap backup before UPDATE',
        approved.ok && savedWorking !== null && savedState?.path === 'a.txt' && backupText === bypassText,
        JSON.stringify({ approved, savedWorking, savedPath: savedState?.path, backupMatched: backupText === bypassText }))
    },
  },
  {
    id: 'T-WS-AGT-14',
    level: 'H',
    async run(t) {
      AgentModes.record(t, 'hang')
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'agt14', clock: () => clock.now() })
      const wt = await harness.createWorktree('wt-agt14', { live: true })
      harness.actions.checksOf = () => [{ name: 'test', command: 'node -e "process.exit(1)"' }]

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      t.check('Finish waits on checks-failed before starting helper', harness.lifecycle(wt.sessionId)?.wait?.kind === 'checks-failed')

      // Start Fix with helper in `hang` mode: stays live without reporting done.
      const helper = await harness.actions.flow.solveWithAgent(wt.sessionId)
      t.check('helper terminal started live in hang mode',
        helper.ok && harness.record(helper.value.sessionId)?.life === 'live',
        JSON.stringify(helper))
      if (!helper.ok) return
      const helperId = helper.value.sessionId
      const startedState = harness.lifecycle(wt.sessionId)
      t.check('helper limit recorded on execution while helper hangs',
        startedState?.execution?.limit?.role === 'helper'
        && startedState.execution.limit.runId === helperId
        && startedState.execution.limit.reachedAt === undefined,
        JSON.stringify(startedState?.execution?.limit))

      // Advance past 20 minutes: limit reached without auto-stopping the helper.
      clock.advance(WorktreeStepLimits.limitOf('helper'))
      await harness.actions.flow.drive(wt.sessionId)
      await harness.actions.settled()
      const atLimit = harness.lifecycle(wt.sessionId)
      const limitCard = atLimit === undefined ? null : WorktreeStateCards.of({ title: 'wt-agt14', lifecycle: atLimit })
      t.check('helper past 20 min shows step-limit card without auto-stop',
        harness.record(helperId)?.life === 'live'
        && atLimit?.execution?.limit?.role === 'helper'
        && atLimit.execution.limit.reachedAt === clock.now()
        && limitCard?.state === 'step-limit'
        && limitCard.who === 'you'
        && limitCard.happened === 'The helper runs for 20 min.'
        && limitCard.primary?.id === 'keep-waiting'
        && limitCard.primary.label === 'Keep waiting'
        && limitCard.alternatives[0]?.id === 'stop-step'
        && limitCard.alternatives[0].label === 'Stop helper',
        JSON.stringify({ helperLife: harness.record(helperId)?.life, limit: atLimit?.execution?.limit, card: limitCard }))

      // Keep waiting extends keptUntil by 20 min and returns card to checks-failed while helper stays live.
      const kept = await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window', keepWaiting: true })
      const afterKeep = harness.lifecycle(wt.sessionId)
      const keepCard = afterKeep === undefined ? null : WorktreeStateCards.of({ title: 'wt-agt14', lifecycle: afterKeep })
      t.check('Keep waiting extends helper limit and leaves helper live',
        kept.ok
        && harness.record(helperId)?.life === 'live'
        && afterKeep?.execution?.limit?.reachedAt === undefined
        && afterKeep?.execution?.limit?.keptUntil === clock.now() + WorktreeStepLimits.limitOf('helper')
        && keepCard?.state === 'checks-failed',
        JSON.stringify({ kept, limit: afterKeep?.execution?.limit, cardState: keepCard?.state }))

      // Advance past keptUntil again, then Stop helper ends the helper terminal.
      clock.advance(WorktreeStepLimits.limitOf('helper'))
      await harness.actions.flow.drive(wt.sessionId)
      await harness.actions.settled()
      const stopAction = WorktreeStateCards.of({ title: 'wt-agt14', lifecycle: harness.lifecycle(wt.sessionId) })?.alternatives[0]
      const stopCommand = stopAction === undefined ? undefined : WorktreeWords.command(stopAction)
      t.check('Stop helper maps to sessions.finishWorktree stopStep: helper',
        stopCommand?.operation === 'sessions.finishWorktree' && stopCommand.body.stopStep === 'helper',
        JSON.stringify(stopCommand))

      const stopped = await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window', stopStep: 'helper' })
      await harness.actions.settled()
      const afterStop = harness.lifecycle(wt.sessionId)
      t.check('Stop helper ends the helper terminal and clears the limit',
        stopped.ok
        && harness.record(helperId)?.life === 'ended'
        && afterStop?.execution?.limit === undefined
        && afterStop?.wait?.kind === 'checks-failed',
        JSON.stringify({ stopped, helperLife: harness.record(helperId)?.life, limit: afterStop?.execution?.limit, wait: afterStop?.wait }))
    },
  },
]
