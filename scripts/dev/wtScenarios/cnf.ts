import { existsSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

import type { AgentTaskSpec } from '../../../lib-orchestrator/agentTasks/agentTasksApi.types.js'
import { AgentTaskStore } from '../../../lib-orchestrator/agentTasks/agentTasks.js'
import { SvnConflictWords } from '../../../lib-orchestrator/worktrees/worktreeConflicts.js'
import { WorktreeWords } from '../../../lib-orchestrator/worktrees/worktreeViews.js'
import { SvnScriptedWorker } from '../../smoke/svnScriptedWorker.js'
import { FakeClock, WtScenarioHarness } from '../../smoke/svnWorktreeHarness.js'
import type { WtScenarioTest } from '../wtScenarioRegistry.js'
import { AgentModes } from './agentModes.js'
import { WtContinuationHarness } from './continuationHarness.js'

export const cnfTests: readonly WtScenarioTest[] = [
  {
    id: 'T-WS-CNF-01',
    level: 'H',
    async run(t) {
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'cnf01', clock: () => clock.now() })
      const wt = await harness.createWorktree('wt-cnf01', { live: true, editA: null })

      // F7 text conflict on a.txt + moved-away vs edited tree conflict on dir/x.txt (WT moves away, other edits).
      await harness.setupConflict(wt.worktreePath, 'a.txt', {
        incoming: 'line 1\nincoming a\n',
        worker: 'line 1\nworker a\n',
      })
      await harness.incomingCommit('dir/x.txt', 'x edited on server\n', '[Fixture] Edit dir/x.txt on server')
      await harness.repository.run(wt.worktreePath, ['move', 'dir/x.txt', 'dir/x-moved.txt'])

      // Start Finish: live F8 worker receives the conflict handoff first.
      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      const atWorker = harness.lifecycle(wt.sessionId)
      t.check('Finish stopped at worker-resolving with both text and tree conflicts',
        atWorker?.step === 'worker-resolving'
        && (atWorker.syncConflictSet?.entries.some((e) => e.path === 'a.txt' && e.kind === 'text') ?? false)
        && (atWorker.syncConflictSet?.entries.some((e) => e.path === 'dir/x.txt' && e.kind === 'tree') ?? false),
        JSON.stringify({ step: atWorker?.step, wait: atWorker?.wait?.kind, entries: atWorker?.syncConflictSet?.entries.map((e) => ({ path: e.path, kind: e.kind, state: e.state })) }))

      // F8 worker settles only the text conflict path (a.txt).
      await SvnScriptedWorker.settle(t.root, wt.worktreePath, wt.sessionId, ['a.txt'], harness.actions.flow)
      await harness.actions.flow.drive(wt.sessionId)
      await harness.actions.settled()

      // Check again / re-inspect conflicts: only person-only tree conflict remains -> wait conflict-person.
      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      const waiting = harness.lifecycle(wt.sessionId)
      const openEntries = (waiting?.syncConflictSet?.entries ?? []).filter((entry) => entry.state !== 'settled')
      const settledEntries = (waiting?.syncConflictSet?.entries ?? []).filter((entry) => entry.state === 'settled')
      t.check('wait is conflict-person, never worker-resolving without wait',
        waiting?.phase === 'waiting' && waiting.wait?.kind === 'conflict-person',
        JSON.stringify({ phase: waiting?.phase, step: waiting?.step, wait: waiting?.wait }))
      t.check('only the person-only tree conflict path (dir/x.txt) remains open',
        openEntries.length === 1 && openEntries[0].path === 'dir/x.txt' && openEntries[0].kind === 'tree'
        && settledEntries.some((entry) => entry.path === 'a.txt'),
        JSON.stringify({ open: openEntries.map((e) => ({ path: e.path, kind: e.kind })), settled: settledEntries.map((e) => e.path) }))

      // Editing the moved destination alone never resolves an svn conflict; Check conflicts stays offered.
      await writeFile(join(wt.worktreePath, 'dir', 'x-moved.txt'), 'edited again by hand\n', 'utf8')
      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      const afterEdit = harness.lifecycle(wt.sessionId)
      const actions = afterEdit === undefined ? [] : WorktreeWords.actions(afterEdit)
      t.check('plain file edit keeps conflict-person wait and Check conflicts action',
        afterEdit?.wait?.kind === 'conflict-person'
        && actions.some((action) => action.id === 'finish-again' && action.label.toLowerCase().includes('check')),
        JSON.stringify({ wait: afterEdit?.wait?.kind, actions: actions.map((a) => ({ id: a.id, label: a.label })) }))
    },
  },
  {
    id: 'T-WS-CNF-12',
    level: 'H',
    async run(t) {
      // Variant 1: F7 text conflict settled by merger -> Finish in review -> override to keep-mine cancels review,
      // writes review wait naming the chosen side, and reruns checks before a new review.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'cnf12-text', clock: () => clock.now() })
      const wt = await harness.createWorktree('wt-cnf12-text', { live: false, editA: null })
      await harness.setupConflict(wt.worktreePath, 'a.txt', {
        incoming: 'line 1\nincoming side\n',
        worker: 'line 1\nworker mine side\n',
      })
      harness.actions.resolve = async (cwd) => {
        await writeFile(join(cwd, 'a.txt'), 'line 1\nmerged by merger\n', 'utf8')
      }
      harness.actions.checksOf = () => [{ name: 'smoke-check', command: 'node -e "process.exit(0)"' }]

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      const inReview = harness.lifecycle(wt.sessionId)
      const mergerRunId = inReview?.execution?.merger?.runId
      const checksBefore = harness.actions.checkRuns
      t.check('Finish reached reviewing after merger settled a.txt and checks passed',
        inReview?.step === 'reviewing' && inReview.review !== undefined && mergerRunId !== undefined && checksBefore === 1,
        JSON.stringify({ step: inReview?.step, wait: inReview?.wait?.kind, mergerRunId, checksBefore }))
      if (mergerRunId === undefined) return

      const overridden = await harness.actions.flow.overrideConflict(wt.sessionId, {
        runId: mergerRunId,
        path: 'a.txt',
        side: 'mine',
      })
      const afterOverride = harness.lifecycle(wt.sessionId)
      const contentAfter = await readFile(join(wt.worktreePath, 'a.txt'), 'utf8')
      t.check('override to mine succeeded and restored mine bytes',
        overridden.ok && contentAfter.includes('worker mine side'),
        overridden.ok ? JSON.stringify({ contentAfter }) : overridden.detail)
      t.check('review cancelled and review wait names chosen side and path',
        afterOverride?.review === undefined
        && afterOverride?.wait?.kind === 'review'
        && (afterOverride.wait.reason.includes('a.txt'))
        && (afterOverride.wait.reason.toLowerCase().includes('your') || afterOverride.wait.reason.toLowerCase().includes('mine')),
        JSON.stringify({ review: afterOverride?.review, wait: afterOverride?.wait }))

      // Re-driving Finish reruns checks before opening the new review.
      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      const afterRecheck = harness.lifecycle(wt.sessionId)
      t.check('checks ran again before new review opened',
        harness.actions.checkRuns === checksBefore + 1 && afterRecheck?.step === 'reviewing' && afterRecheck.review !== undefined,
        JSON.stringify({ checksBefore, checksAfter: harness.actions.checkRuns, step: afterRecheck?.step }))

      // Variant 2: property conflict override is refused (no file side).
      const h2 = await WtScenarioHarness.open(t.root, { name: 'cnf12-prop', clock: () => clock.now() })
      const wt2 = await h2.createWorktree('wt-cnf12-prop', { live: false, editA: null })
      await h2.repository.run(h2.other, ['update'])
      await h2.repository.run(h2.other, ['propset', 'custom:tag', 'incoming-val', 'a.txt'])
      await h2.repository.run(h2.other, ['commit', '-m', '[Fixture] Incoming property'])
      await h2.repository.run(wt2.worktreePath, ['propset', 'custom:tag', 'mine-val', 'a.txt'])
      h2.actions.onTask = async (_spec, _runId) => {
        const res = await h2.actions.flow.resolveConflict(wt2.sessionId, {
          path: 'a.txt',
          kind: 'property',
          option: 'keep-mine',
          confirm: false,
          requestedBy: 'cli',
          by: 'merger',
        })
        if (!res.ok) throw new Error(`property settle failed: ${res.detail}`)
        return { verdict: { kind: 'succeeded' }, settleMerged: false }
      }
      await h2.actions.flow.start(wt2.sessionId, { choice: 'commit', requestedBy: 'window' })
      await h2.actions.settled()
      const propReview = h2.lifecycle(wt2.sessionId)
      const propMergerId = propReview?.execution?.merger?.runId
      t.check('property conflict variant reached reviewing via merger',
        propReview?.step === 'reviewing' && propMergerId !== undefined,
        JSON.stringify({ step: propReview?.step, wait: propReview?.wait?.kind, propMergerId }))
      if (propMergerId !== undefined) {
        const propRefused = await h2.actions.flow.overrideConflict(wt2.sessionId, {
          runId: propMergerId,
          path: 'a.txt',
          side: 'incoming',
        })
        t.check('override of a property conflict is refused', !propRefused.ok,
          propRefused.ok ? 'unexpectedly accepted' : `${propRefused.code}: ${propRefused.detail}`)
      }

      // Variant 3: override while checks run is refused.
      const h3 = await WtScenarioHarness.open(t.root, { name: 'cnf12-checking', clock: () => clock.now() })
      const wt3 = await h3.createWorktree('wt-cnf12-chk', { live: false, editA: null })
      await h3.setupConflict(wt3.worktreePath, 'a.txt', {
        incoming: 'line 1\nincoming chk\n',
        worker: 'line 1\nworker chk\n',
      })
      h3.actions.resolve = async (cwd) => {
        await writeFile(join(cwd, 'a.txt'), 'line 1\nmerged chk\n', 'utf8')
      }
      h3.actions.checksOf = () => [{ name: 'during-check', command: 'node -e "process.exit(0)"' }]
      let overrideDuringCheck: { ok: boolean; code?: string; detail?: string } | undefined
      h3.actions.onCheck = async () => {
        const runId = h3.lifecycle(wt3.sessionId)?.execution?.merger?.runId ?? ''
        const res = await h3.actions.flow.overrideConflict(wt3.sessionId, {
          runId,
          path: 'a.txt',
          side: 'mine',
        })
        overrideDuringCheck = res.ok ? { ok: true } : { ok: false, code: res.code, detail: res.detail }
      }
      await h3.actions.flow.start(wt3.sessionId, { choice: 'commit', requestedBy: 'window' })
      await h3.actions.settled()
      const checkOutcome = overrideDuringCheck as { ok: boolean; code?: string; detail?: string } | undefined
      t.check('override while checks run is refused',
        checkOutcome !== undefined && !checkOutcome.ok,
        JSON.stringify(checkOutcome))
    },
  },
  {
    id: 'T-WS-CNF-02',
    level: 'H',
    async run(t) {
      AgentModes.record(t, 'take-incoming')
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'cnf02-merger', clock: () => clock.now() })
      const wt = await harness.createWorktree('wt-cnf02', { live: false, editA: null })
      await harness.setupConflict(wt.worktreePath, 'a.txt', {
        incoming: 'line 1\nincoming only\n',
        worker: 'line 1\nworker precious line\n',
      })
      const headBefore = (await harness.repository.run(harness.owner, ['info', '--show-item', 'revision', harness.repository.url])).trim()
      harness.actions.onTask = AgentModes.taskHandler('take-incoming', { actions: harness.actions, records: harness.records })

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      const state = harness.lifecycle(wt.sessionId)
      const headAfter = (await harness.repository.run(harness.owner, ['info', '--show-item', 'revision', harness.repository.url])).trim()
      const outcome = harness.record(wt.sessionId)?.worktreeOutcome
      const mergerRunId = state?.execution?.merger?.runId

      t.check('Finish stopped at review instead of auto-completing as nothing',
        state?.step === 'reviewing' && state.review !== undefined && outcome === undefined,
        JSON.stringify({ phase: state?.phase, step: state?.step, outcome, review: state?.review?.droppedDecisions }))
      t.check('review lists dropped merger decision on a.txt with saved copy',
        (state?.review?.droppedDecisions?.some((d) => d.path === 'a.txt' && d.by === 'merger' && d.settledWith === 'take-incoming' && d.saved !== undefined) ?? false),
        JSON.stringify(state?.review?.droppedDecisions))
      t.check('worktree stays present on disk and nothing published',
        existsSync(wt.worktreePath) && headBefore === headAfter)
      t.check('Override to mine restores worker line from saved copy',
        mergerRunId !== undefined && (await harness.actions.flow.overrideConflict(wt.sessionId, { runId: mergerRunId, path: 'a.txt', side: 'mine' })).ok
        && (await readFile(join(wt.worktreePath, 'a.txt'), 'utf8')).includes('worker precious line'))
    },
  },
  {
    id: 'T-WS-CNF-02-worker',
    level: 'H',
    async run(t) {
      AgentModes.record(t, 'take-incoming')
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'cnf02-worker', clock: () => clock.now() })
      const wt = await harness.createWorktree('wt-cnf02-worker', { live: true, editA: null })
      await harness.setupConflict(wt.worktreePath, 'a.txt', {
        incoming: 'line 1\nincoming worker test\n',
        worker: 'line 1\nworker own change\n',
      })
      const headBefore = (await harness.repository.run(harness.owner, ['info', '--show-item', 'revision', harness.repository.url])).trim()

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      t.check('Finish handed conflict to live worker', harness.lifecycle(wt.sessionId)?.step === 'worker-resolving')

      // Live worker settles its only conflict with take-incoming (by: 'agent').
      const settled = await harness.actions.flow.resolveConflict(wt.sessionId, {
        path: 'a.txt', option: 'take-incoming', confirm: false, requestedBy: 'cli', by: 'agent',
      })
      t.check('worker settled a.txt with take-incoming', settled.ok, settled.ok ? '' : settled.detail)
      await harness.actions.flow.drive(wt.sessionId)
      await harness.actions.settled()

      const state = harness.lifecycle(wt.sessionId)
      const headAfter = (await harness.repository.run(harness.owner, ['info', '--show-item', 'revision', harness.repository.url])).trim()
      const outcome = harness.record(wt.sessionId)?.worktreeOutcome
      t.check('Finish stopped at review with worker dropped decision, never nothing',
        state?.step === 'reviewing' && state.review !== undefined && outcome === undefined
        && (state.review.droppedDecisions?.some((d) => d.path === 'a.txt' && d.by === 'agent' && d.settledWith === 'take-incoming') ?? false),
        JSON.stringify({ phase: state?.phase, step: state?.step, outcome, dropped: state?.review?.droppedDecisions }))
      t.check('worktree stays present and nothing published',
        existsSync(wt.worktreePath) && headBefore === headAfter)

      // Person overrides worker decision without a merger run.
      const overridden = await harness.actions.flow.overrideConflict(wt.sessionId, { path: 'a.txt', side: 'mine' })
      const restored = await readFile(join(wt.worktreePath, 'a.txt'), 'utf8')
      t.check('Override of worker decision restores worker own change',
        overridden.ok && restored.includes('worker own change'),
        overridden.ok ? restored : overridden.detail)
    },
  },
  {
    id: 'T-WS-CNF-02-partial',
    level: 'H',
    async run(t) {
      AgentModes.record(t, 'take-incoming')
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'cnf02-partial', clock: () => clock.now() })
      // Seed second tracked file b.txt in repo.
      await writeFile(join(harness.owner, 'b.txt'), 'b base\n', 'utf8')
      await harness.repository.run(harness.owner, ['add', 'b.txt'])
      await harness.repository.run(harness.owner, ['commit', '-m', '[Fixture] Add b.txt'])
      await harness.repository.run(harness.owner, ['update'])

      const wt = await harness.createWorktree('wt-cnf02-partial', { live: false, editA: null })
      await harness.setupConflict(wt.worktreePath, 'a.txt', {
        incoming: 'line 1\nincoming a\n',
        worker: 'line 1\nworker dropped a\n',
      })
      await harness.setupConflict(wt.worktreePath, 'b.txt', {
        incoming: 'b base\nincoming b\n',
        worker: 'b base\nworker kept b\n',
      })
      // Merger takes incoming on a.txt (dropping WT edit) and merges b.txt.
      harness.actions.onTask = async (spec) => {
        const parentId = spec.link.parentSessionId!
        const dropA = await harness.actions.flow.resolveConflict(parentId, {
          path: 'a.txt', option: 'take-incoming', confirm: false, requestedBy: 'cli', by: 'merger',
        })
        if (!dropA.ok) throw new Error(dropA.detail)
        await writeFile(join(spec.cwd, 'b.txt'), 'b base\nincoming b\nworker kept b\n', 'utf8')
        const mergeB = await harness.actions.flow.resolveConflict(parentId, {
          path: 'b.txt', option: 'merged', confirm: false, requestedBy: 'cli', by: 'merger',
        })
        if (!mergeB.ok) throw new Error(mergeB.detail)
        return { verdict: { kind: 'succeeded' }, settleMerged: false }
      }

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      const state = harness.lifecycle(wt.sessionId)
      const mergerRunId = state?.execution?.merger?.runId
      t.check('Finish reached reviewing with b.txt in selection AND a.txt retained in droppedDecisions',
        state?.step === 'reviewing'
        && (state.review?.selection.includes('b.txt') ?? false)
        && (state.review?.droppedDecisions?.some((d) => d.path === 'a.txt' && d.by === 'merger' && d.settledWith === 'take-incoming') ?? false),
        JSON.stringify({ selection: state?.review?.selection, dropped: state?.review?.droppedDecisions }))
      t.check('worktree stays present and Override restores dropped a.txt',
        existsSync(wt.worktreePath) && mergerRunId !== undefined
        && (await harness.actions.flow.overrideConflict(wt.sessionId, { runId: mergerRunId, path: 'a.txt', side: 'mine' })).ok
        && (await readFile(join(wt.worktreePath, 'a.txt'), 'utf8')).includes('worker dropped a'))
    },
  },
  {
    id: 'T-WS-CNF-03',
    level: 'H',
    async run(t) {
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'cnf03', clock: () => clock.now() })
      await writeFile(join(harness.owner, 'both.txt'), 'line 1\nbase\n', 'utf8')
      await harness.repository.run(harness.owner, ['add', 'both.txt'])
      await harness.repository.run(harness.owner, ['propset', 'custom:tag', 'base-val', 'both.txt'])
      await harness.repository.run(harness.owner, ['commit', '-m', '[Fixture] Seed both.txt with property'])
      await harness.repository.run(harness.owner, ['update'])

      const wt = await harness.createWorktree('wt-cnf03', { live: false, editA: null })
      // Incoming commits both text and property changes on both.txt.
      await harness.repository.run(harness.other, ['update'])
      await writeFile(join(harness.other, 'both.txt'), 'line 1\nincoming text\n', 'utf8')
      await harness.repository.run(harness.other, ['propset', 'custom:tag', 'incoming-val', 'both.txt'])
      await harness.repository.run(harness.other, ['commit', '-m', '[Fixture] Incoming text and property on both.txt'])

      // WT edits both text and property on both.txt.
      await writeFile(join(wt.worktreePath, 'both.txt'), 'line 1\nworker text\n', 'utf8')
      await harness.repository.run(wt.worktreePath, ['propset', 'custom:tag', 'worker-val', 'both.txt'])

      const cont = new WtContinuationHarness(harness, { now: () => clock.now() })
      let textSides: readonly { option: string; label: string }[] = []
      let propSides: readonly { option: string; label: string }[] = []
      let taskDecisionsCount = 0
      let sawBothOpen = false
      let textKind: string | undefined
      let propKind: string | undefined

      harness.actions.onTask = async (spec, runId) => {
        const entries = harness.lifecycle(wt.sessionId)?.syncConflictSet?.entries ?? []
        sawBothOpen = entries.some((e) => e.path === 'both.txt' && e.kind === 'text' && e.state !== 'settled')
          && entries.some((e) => e.path === 'both.txt' && e.kind === 'property' && e.state !== 'settled')
        const started = await cont.agentTasks.start(spec, { taskId: runId, env: {} })
        if (!started.ok) throw new Error(started.detail)
        const holder = cont.agentTasks.toolHolder(runId)
        if (holder === null) throw new Error('missing toolHolder for merger task')

        // First decide: settle text with kind: 'text'.
        await writeFile(join(spec.cwd, 'both.txt'), 'line 1\nmerged text\n', 'utf8')
        const first = await cont.taskTools.call({
          taskId: runId,
          token: holder.token,
          tool: 'conflict_decide',
          input: { path: 'both.txt', kind: 'text', option: 'merged', reason: 'Kept both lines' },
        })
        if (!first.ok) throw new Error(`first decide failed: ${JSON.stringify(first)}`)
        const afterFirst = cont.agentTasks.info(runId)
        textSides = afterFirst?.decisions[0]?.overrideOptions ?? []
        textKind = 'text'

        // Second decide: omit `kind` — must settle property and return property sides (empty, NOT text sides).
        const second = await cont.taskTools.call({
          taskId: runId,
          token: holder.token,
          tool: 'conflict_decide',
          input: { path: 'both.txt', option: 'keep-mine', reason: 'Keep worker property value' },
        })
        if (!second.ok) throw new Error(`second decide failed: ${JSON.stringify(second)}`)
        const afterSecond = cont.agentTasks.info(runId)
        taskDecisionsCount = afterSecond?.decisions.length ?? 0
        propSides = afterSecond?.decisions[1]?.overrideOptions ?? []
        const propEntry = harness.lifecycle(wt.sessionId)?.syncConflictSet?.entries.find((e) => e.path === 'both.txt' && e.kind === 'property')
        propKind = propEntry?.state === 'settled' ? propEntry.kind : undefined
        return { verdict: { kind: 'succeeded' }, settleMerged: false }
      }

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()

      const finalEntries = harness.lifecycle(wt.sessionId)?.syncConflictSet?.entries.filter((e) => e.path === 'both.txt') ?? []
      const propValue = (await harness.repository.run(wt.worktreePath, ['propget', 'custom:tag', 'both.txt'])).trim()
      t.check('both text and property conflicts existed as two distinct entries', sawBothOpen && finalEntries.length === 2,
        JSON.stringify(finalEntries.map((e) => ({ kind: e.kind, state: e.state, settledWith: e.settledWith }))))
      t.check('first decide (text) recorded file override sides (mine, incoming)',
        textKind === 'text' && textSides.length === 2 && textSides.some((s) => s.option === 'mine') && textSides.some((s) => s.option === 'incoming'),
        JSON.stringify(textSides))
      t.check('second decide without kind settled property with empty file override sides (no silent drop)',
        taskDecisionsCount === 2 && propKind === 'property' && propSides.length === 0 && propValue === 'worker-val',
        JSON.stringify({ taskDecisionsCount, propKind, propSides, propValue }))
    },
  },
  {
    id: 'T-WS-CNF-07',
    level: 'H',
    async run(t) {
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'cnf07-prop-only', clock: () => clock.now() })
      const wt = await harness.createWorktree('wt-cnf07', { live: false, editA: null })

      // Property conflict on root `.`
      await harness.repository.run(harness.other, ['update'])
      await harness.repository.run(harness.other, ['propset', 'custom:root', 'incoming-root', '.'])
      await harness.repository.run(harness.other, ['commit', '-m', '[Fixture] Incoming root property'])
      await harness.repository.run(wt.worktreePath, ['propset', 'custom:root', 'worker-root', '.'])

      let capturedSpec: AgentTaskSpec | undefined
      harness.actions.onTask = async (spec) => {
        capturedSpec = spec
        const res = await harness.actions.flow.resolveConflict(wt.sessionId, {
          path: '.', kind: 'property', option: 'keep-mine', confirm: false, requestedBy: 'cli', by: 'merger',
        })
        if (!res.ok) throw new Error(res.detail)
        return { verdict: { kind: 'succeeded' }, settleMerged: false }
      }

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      t.check('only property conflict on root yields policy.writes === none',
        capturedSpec !== undefined && capturedSpec.policy.writes === 'none',
        JSON.stringify(capturedSpec?.policy))

      // Variant: property conflict on `.` PLUS text conflict on `a.txt` -> writes.paths holds only a.txt, never root or .svn.
      const h2 = await WtScenarioHarness.open(t.root, { name: 'cnf07-mixed', clock: () => clock.now() })
      const wt2 = await h2.createWorktree('wt-cnf07-mixed', { live: false, editA: null })
      await h2.repository.run(h2.other, ['update'])
      await h2.repository.run(h2.other, ['propset', 'custom:root', 'incoming-root', '.'])
      await writeFile(join(h2.other, 'a.txt'), 'line 1\nincoming a\n', 'utf8')
      await h2.repository.run(h2.other, ['commit', '-m', '[Fixture] Root prop + a.txt'])
      await h2.repository.run(wt2.worktreePath, ['propset', 'custom:root', 'worker-root', '.'])
      await writeFile(join(wt2.worktreePath, 'a.txt'), 'line 1\nworker a\n', 'utf8')

      let mixedSpec: AgentTaskSpec | undefined
      h2.actions.onTask = async (spec) => {
        mixedSpec = spec
        await h2.actions.flow.resolveConflict(wt2.sessionId, { path: '.', kind: 'property', option: 'keep-mine', confirm: false, requestedBy: 'cli', by: 'merger' })
        await writeFile(join(spec.cwd, 'a.txt'), 'line 1\nmerged a\n', 'utf8')
        await h2.actions.flow.resolveConflict(wt2.sessionId, { path: 'a.txt', kind: 'text', option: 'merged', confirm: false, requestedBy: 'cli', by: 'merger' })
        return { verdict: { kind: 'succeeded' }, settleMerged: false }
      }
      await h2.actions.flow.start(wt2.sessionId, { choice: 'commit', requestedBy: 'window' })
      await h2.actions.settled()
      const mixedPaths = mixedSpec !== undefined && typeof mixedSpec.policy.writes === 'object' ? mixedSpec.policy.writes.paths : []
      t.check('mixed conflict policy.writes.paths includes a.txt and excludes root and .svn',
        mixedPaths.length === 1
        && mixedPaths[0] === resolve(wt2.worktreePath, 'a.txt')
        && !mixedPaths.includes(resolve(wt2.worktreePath))
        && !mixedPaths.some((p) => p.includes('.svn')),
        JSON.stringify(mixedSpec?.policy))
    },
  },
  {
    id: 'T-WS-CNF-08',
    level: 'H',
    async run(t) {
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'cnf08', clock: () => clock.now() })
      const wt = await harness.createWorktree('wt-cnf08', { live: true, editA: null })

      // Conflict occurrence 1 at a.txt.
      await harness.setupConflict(wt.worktreePath, 'a.txt', {
        incoming: 'line 1\nincoming occ 1\n',
        worker: 'line 1\nworker occ 1\n',
      })
      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      const entry1 = harness.lifecycle(wt.sessionId)?.syncConflictSet?.entries.find((e) => e.path === 'a.txt')
      const occ1 = entry1?.occurrenceId
      const wire1 = entry1 === undefined ? undefined : SvnConflictWords.infoOf(entry1)
      t.check('occurrence 1 has a UUID carried on wire infoOf',
        occ1 !== undefined && wire1?.occurrenceId === occ1,
        JSON.stringify({ occ1, wireOcc: wire1?.occurrenceId }))
      if (occ1 === undefined) return

      // Settle occurrence 1, keep worktree, introduce a new conflicting incoming commit -> occurrence 2 on a.txt.
      await writeFile(join(wt.worktreePath, 'a.txt'), 'line 1\nresolved occ 1\n', 'utf8')
      const settled1 = await harness.actions.flow.resolveConflict(wt.sessionId, {
        path: 'a.txt', option: 'merged', confirm: false, occurrenceId: occ1, requestedBy: 'window', by: 'person',
      })
      t.check('occurrence 1 settled with its own occurrenceId', settled1.ok, settled1.ok ? '' : settled1.detail)
      await harness.actions.flow.backToWork(wt.sessionId, 'person')
      await harness.actions.settled()

      await harness.incomingCommit('a.txt', 'line 1\nincoming occ 2\n', '[Fixture] Incoming occurrence 2')
      await writeFile(join(wt.worktreePath, 'a.txt'), 'line 1\nworker occ 2\n', 'utf8')
      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()

      const entry2 = harness.lifecycle(wt.sessionId)?.syncConflictSet?.entries.find((e) => e.path === 'a.txt' && e.state !== 'settled')
      const occ2 = entry2?.occurrenceId
      t.check('occurrence 2 has a distinct UUID', occ2 !== undefined && occ2 !== occ1, JSON.stringify({ occ1, occ2 }))

      // Delayed destructive confirmation for occurrence 1 arrives now -> must be refused, leaving occurrence 2 untouched.
      const delayed = await harness.actions.flow.resolveConflict(wt.sessionId, {
        path: 'a.txt', option: 'keep-mine', confirm: true, occurrenceId: occ1, requestedBy: 'window', by: 'person',
      })
      const after = harness.lifecycle(wt.sessionId)?.syncConflictSet?.entries.find((e) => e.path === 'a.txt' && e.occurrenceId === occ2)
      t.check('delayed confirmation for occurrence 1 is refused', !delayed.ok && delayed.code === 'invalid-spec', JSON.stringify(delayed))
      t.check('occurrence 2 remains open and unchanged', after !== undefined && after.state !== 'settled', JSON.stringify(after))
    },
  },
  {
    id: 'T-WS-CNF-09',
    level: 'H',
    async run(t) {
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'cnf09', clock: () => clock.now() })
      const wt = await harness.createWorktree('wt-cnf09', { live: false, editA: null })
      await harness.setupConflict(wt.worktreePath, 'a.txt', {
        incoming: 'line 1\nincoming side cnf09\n',
        worker: 'line 1\nworker side cnf09\n',
      })
      const cont = new WtContinuationHarness(harness, { now: () => clock.now() })
      let mergerRunId = ''
      let decisionId = ''

      harness.actions.onTask = async (spec, runId) => {
        mergerRunId = runId
        const started = await cont.agentTasks.start(spec, { taskId: runId, env: {} })
        if (!started.ok) throw new Error(started.detail)
        const holder = cont.agentTasks.toolHolder(runId)
        if (holder === null) throw new Error('missing toolHolder for merger task')
        await writeFile(join(spec.cwd, 'a.txt'), 'line 1\nmerged by merger cnf09\n', 'utf8')
        const decided = await cont.taskTools.call({
          taskId: runId,
          token: holder.token,
          tool: 'conflict_decide',
          input: { path: 'a.txt', option: 'merged', reason: 'Combined both sides' },
        })
        if (!decided.ok) throw new Error(JSON.stringify(decided))
        decisionId = cont.agentTasks.info(runId)?.decisions[0]?.decisionId ?? ''
        return { verdict: { kind: 'succeeded' }, settleMerged: false }
      }

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      t.check('Finish reached reviewing after merger settled a.txt',
        harness.lifecycle(wt.sessionId)?.step === 'reviewing' && mergerRunId !== '' && decisionId !== '')

      // First override: keep-mine.
      const over1 = await harness.actions.flow.overrideConflict(wt.sessionId, { runId: mergerRunId, path: 'a.txt', side: 'mine' })
      t.check('first override (mine) succeeded', over1.ok, over1.ok ? '' : over1.detail)
      const rec1 = await cont.agentTasks.recordOverride(mergerRunId, decisionId, 'mine', 'window')
      t.check('task store recorded first override', rec1.ok)

      // Second override: take-incoming.
      const over2 = await harness.actions.flow.overrideConflict(wt.sessionId, { runId: mergerRunId, path: 'a.txt', side: 'incoming' })
      const fileAfter2 = await readFile(join(wt.worktreePath, 'a.txt'), 'utf8')
      t.check('second override (incoming) succeeded and wrote incoming bytes',
        over2.ok && fileAfter2.includes('incoming side cnf09'),
        over2.ok ? fileAfter2 : over2.detail)
      const rec2 = await cont.agentTasks.recordOverride(mergerRunId, decisionId, 'incoming', 'window')
      t.check('task store recorded second override', rec2.ok)

      // Verify task store on disk was awaited and already holds both overrides without calling flush().
      const freshStore = new AgentTaskStore(join(harness.root, 'agent-tasks'), () => {})
      const loaded = await freshStore.load()
      const diskTask = loaded.records.find((r) => r.taskId === mergerRunId)
      const diskOverrides = diskTask?.decisions.find((d) => d.decisionId === decisionId)?.overrides ?? []
      t.check('task store on disk immediately matches both overrides',
        diskOverrides.length === 2 && diskOverrides[0].option === 'mine' && diskOverrides[1].option === 'incoming',
        JSON.stringify(diskOverrides))

      // Fault variant: inject fault between file write and record write -> rollback keeps file, record, wait, and task store in agreement.
      const beforeWait = harness.lifecycle(wt.sessionId)?.wait
      const beforeEntry = harness.lifecycle(wt.sessionId)?.syncConflictSet?.entries.find((e) => e.path === 'a.txt')
      harness.actions.beforeOverrideRecordWrite = async () => { throw new Error('override-fault-hook simulated crash') }
      let threw = false
      try {
        await harness.actions.flow.overrideConflict(wt.sessionId, { runId: mergerRunId, path: 'a.txt', side: 'mine' })
      } catch {
        threw = true
      }
      harness.actions.beforeOverrideRecordWrite = null
      const fileAfterFault = await readFile(join(wt.worktreePath, 'a.txt'), 'utf8')
      const entryAfterFault = harness.lifecycle(wt.sessionId)?.syncConflictSet?.entries.find((e) => e.path === 'a.txt')
      const waitAfterFault = harness.lifecycle(wt.sessionId)?.wait
      t.check('fault between file write and record write rolled back cleanly so file, record and wait agree',
        threw
        && fileAfterFault.includes('incoming side cnf09')
        && entryAfterFault?.settledWith === beforeEntry?.settledWith
        && waitAfterFault?.reason === beforeWait?.reason,
        JSON.stringify({ threw, fileAfterFault, settledWith: entryAfterFault?.settledWith, waitAfterFault }))
    },
  },
  {
    id: 'T-WS-CNF-10',
    level: 'H',
    async run(t) {
      // F7; a new incoming conflicting revision arrives before each of 4 sync rounds -> bounded at 3 rounds, waits repository-busy naming round count; no 4th update.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'cnf10', clock: () => clock.now() })
      const wt = await harness.createWorktree('wt-cnf10', { live: false, editA: 'line 1\nworker initial edit\n' })

      let syncInjections = 0
      harness.actions.beforeSync = async () => {
        if (syncInjections >= 4) return
        syncInjections += 1
        await harness.incomingCommit('a.txt', `line 1\nincoming round ${syncInjections}\n`, `[Fixture] Incoming conflict round ${syncInjections}`)
      }
      harness.actions.resolve = async (cwd) => {
        await writeFile(join(cwd, 'a.txt'), `line 1\nmerged round ${syncInjections}\n`, 'utf8')
      }

      harness.resetSvnCalls()
      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()

      const state = harness.lifecycle(wt.sessionId)
      const wtUpdates = (state?.journal ?? []).filter((entry) => entry.kind === 'update').length
      t.log(`CNF-10 syncInjections=${syncInjections} wtUpdates=${wtUpdates} rounds=${JSON.stringify(state?.execution?.rounds)} wait=${JSON.stringify(state?.wait)}`)
      t.check('stopped after 3 sync rounds with wait repository-busy naming the round count',
        state?.phase === 'waiting'
        && state.wait?.kind === 'repository-busy'
        && state.wait.reason.includes('3')
        && state.execution?.rounds?.incoming === 3,
        JSON.stringify({ phase: state?.phase, wait: state?.wait, rounds: state?.execution?.rounds }))
      t.check('no fourth automatic svn update round ran',
        syncInjections === 4 && wtUpdates === 3,
        JSON.stringify({ syncInjections, wtUpdates }))
    },
  },
]
