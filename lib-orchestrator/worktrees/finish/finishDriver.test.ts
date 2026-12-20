import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { FinishState } from './finishState'
import { WorktreeWords } from '../view/worktreeWords'
import { WorktreeLeaseHeld } from '../worktreeLease'
import { SessionScriptsManager } from '../../sessionManager/worktreeSessionScripts'
import { SessionScriptDefinitions } from '../../sessionManager/worktreeSessionScripts'
import { SessionWorkflows } from '../../sessionManager/worktreeSessionRuntime'
import { WorktreeStateValidation } from '../worktreeStateValidation'
import { SessionActionHistory } from '../../sessionManager/records/sessionActionHistory'
import { LandedRows } from '../landing/landedRows'
import { completeCheck, harness } from './fixtures/finishDriverFixture'

describe('FinishDriver', () => {
  it('answers a press once its action is saved and runs the sync after the answer', async () => {
    const h = await harness()
    const run = h.deps.sync.run
    let release!: () => void
    const held = new Promise<void>((resolve) => { release = resolve })
    h.deps.sync.run = async (...args) => { await held; return run(...args) }
    const answer = await h.press('worker', { choice: 'commit', requestedBy: 'cli' })
    expect(answer).toEqual({ ok: true, value: { actionId: h.state().actionId } })
    expect(h.state()).toMatchObject({ phase: 'finishing', step: 'syncing' })
    expect(h.events).not.toContain('sync')
    expect(h.driver.held().has('worker')).toBe(true)
    release()
    await h.driver.settled('worker')
    expect(h.events).toContain('sync')
    expect(h.state().step).toBe('reviewing')
  })
  it('answers a second press merge-pending while an svn write of the Finish still holds the worktree', async () => {
    const h = await harness()
    vi.spyOn(h.deps.commands.lease, 'checkAndRelease').mockRejectedValueOnce(new WorktreeLeaseHeld('An SVN writer is still active; wait for its command to exit'))
    expect(await h.press('worker', { choice: 'commit', requestedBy: 'cli' }))
      .toEqual({ ok: false, code: 'merge-pending', detail: 'An SVN writer is still active; wait for its command to exit' })
  })
  it('does not replace worker-lost with a delayed wait from the previous Finish operation', async () => {
    const h = await harness()
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    const lost = { kind: 'worker-lost' as const, reason: 'The conversation could not resume twice', at: 30 }
    await h.records.update('worker', (record) => ({ ...record, worktreeLifecycle: { ...record.worktreeLifecycle!,
      phase: 'waiting', wait: lost, facts: { ...record.worktreeLifecycle!.facts, worker: { liveness: 'dead', resumeFailures: 2 } } } }))
    await new FinishState(h.deps).wait('worker', 'checks-failed', 'An earlier check failed')
    expect(h.state().wait).toEqual(lost)
    expect(WorktreeWords.actions(h.state()).some((action) => action.id === 'resume-worker')).toBe(true)
  })
  it.each(['keep', 'discard'] as const)('retains a concurrent journal append while %s reads status', async (choice) => {
    const h = await harness()
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    const changes = h.deps.svn.changes
    h.deps.svn.changes = async (...args) => {
      await h.records.update('worker', (record) => ({ ...record, worktreeLifecycle: { ...record.worktreeLifecycle!,
        journal: [...record.worktreeLifecycle!.journal, { stepId: 'concurrent-main-update', attempt: 1, kind: 'update', cwd: h.root,
          startedAt: Date.now(), endedAt: Date.now(), outcome: 'ok', runId: 'concurrent-run', paths: ['.'] }] } }))
      return changes(...args)
    }
    expect(await h.driver.start('worker', { choice, requestedBy: 'window' })).toMatchObject({ ok: true })
    expect(h.state().journal.some((entry) => entry.stepId === 'concurrent-main-update')).toBe(true)
  })
  it.each(['ended', 'confirmed'] as const)('returns to work after a %s check through the real scripts manager', async (condition) => {
    const h = await harness()
    h.setChecks([{ key: 'check', scriptId: 'checks', name: 'Check', commands: [{ cwd: h.root, command: 'check' }] }])
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    const runId = h.state().execution!.runId!
    await h.records.update(runId, (record) => ({ ...record, life: 'live', binding: { hostInstanceId: 'fixture', generation: 1 } }))
    const stop = vi.fn(async (target) => ({ ok: true as const, value: { servedByHostInstanceId: 'fixture', target, diagnostic: 'stopped' as const } }))
    const unreachable = async (): Promise<never> => { throw new Error('Unexpected Host call') }
    const scripts = new SessionScriptsManager({ records: h.records, logs: h.logs, now: Date.now, report: () => {}, onCollapsed: () => {},
      host: { runtimeStop: stop, runtimeInspect: unreachable, runtimeRemove: unreachable } })
    if (condition === 'confirmed') expect(await scripts.stopRun(runId)).toBe(true)
    else await h.records.update(runId, (record) => ({ ...record, life: 'ended', endedAt: Date.now(), exitCode: 0 }))
    h.deps.stopRun = (id) => scripts.confirmStopped(id)
    h.deps.awaitExit = vi.fn(async () => true)
    expect(await h.driver.backToWork('worker', 'person')).toMatchObject({ ok: true })
    expect(h.deps.awaitExit).toHaveBeenCalledWith(runId)
    expect(h.state().phase).toBe('active')
  })
  it('requires explicit acknowledgement of changed worktree checks and invalidates that acknowledgement when edited again', async () => {
    const h = await harness()
    await writeFile(join(h.records.get('worker')!.worktree!.repositoryRoot, '.worktree.json'), JSON.stringify({ scripts: { after: ['trusted'] } }))
    await writeFile(join(h.root, '.worktree.json'), JSON.stringify({ scripts: { after: ['changed'] } }))
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    expect(h.state().environment).toMatchObject({ pending: true, checksPolicy: expect.any(String) })
    expect(h.state().wait?.reason).toContain('New checks were not executed')
    await writeFile(join(h.root, '.worktree.json'), JSON.stringify({ scripts: { after: ['changed again'] } }))
    expect(await h.driver.start('worker', { choice: 'commit', requestedBy: 'window', confirmEnvironment: true })).toMatchObject({ ok: false })
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window', refreshPreparation: true })
    expect(await h.driver.start('worker', { choice: 'commit', requestedBy: 'window', confirmEnvironment: true })).toMatchObject({ ok: true })
    expect(h.state().environment?.pending).toBeUndefined()
    expect(h.deps.runs.launch).not.toHaveBeenCalled()
    expect(h.state().step).toBe('reviewing')
  })
  it.each(['window', 'cli'] as const)('refuses Discard after publication by %s and preserves publication across Keep then Remove worktree', async (requestedBy) => {
    const h = await harness(), remove = h.deps.removal.remove
    h.deps.removal.remove = async () => ({ state: 'in-use', lines: ['held'] })
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    await h.approve()
    await h.driver.start('worker', { choice: 'keep', requestedBy })
    expect(h.state().phase).toBe('kept')
    const firstAction = h.state().actionId
    h.deps.removal.remove = remove
    expect(await h.driver.start('worker', { choice: 'discard', requestedBy })).toMatchObject({ ok: false, code: 'published' })
    expect(await h.driver.start('worker', { choice: 'remove', requestedBy: 'window' })).toMatchObject({ ok: true })
    const record = (await h.reload()).get('worker')!
    expect(record.worktreeOutcome).toMatchObject({ result: 'committed', labelled: [{ revision: 2 }] })
    expect(record.worktreeLifecycle?.publication?.savedActions).toContain(firstAction)
    expect(LandedRows.landingOf(record)).toMatchObject({ landed: [{ revision: 2 }] })
    expect(h.events.filter((event) => event === 'commit')).toHaveLength(1)
  })

  it.each(['window', 'cli'] as const)('preserves publication across Keep, Prepare and Back to work by %s', async (requestedBy) => {
    const h = await harness()
    h.deps.removal.remove = async () => ({ state: 'in-use', lines: ['held'] })
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    await h.approve()
    await h.driver.start('worker', { choice: 'keep', requestedBy })
    h.setDirty(['a.txt'])
    expect(await h.driver.start('worker', { choice: 'commit', requestedBy })).toMatchObject({ ok: true })
    expect(await h.driver.backToWork('worker', requestedBy === 'window' ? 'person' : 'agent')).toMatchObject({ ok: true })
    expect(h.state().phase).toBe('active')
    expect(LandedRows.landingOf((await h.reload()).get('worker')!)).toMatchObject({ landed: [{ revision: 2 }] })
    expect(h.events.filter((event) => event === 'commit')).toHaveLength(1)
  })

  it('never shows a launched check run without the pointer that names it', async () => {
    const h = await harness()
    h.setChecks([{ key: 'tests', scriptId: 'checks', name: 'tests', commands: [{ cwd: h.root, command: 'node check.js' }] }])
    const orphans: string[] = []
    const observe = () => {
      for (const run of h.records.list())
        if (run.scriptOf?.scriptId === 'checks' && SessionScriptDefinitions.of(run.scriptOf).pointerOf(h.records.get('worker')!) !== run.sessionId)
          orphans.push(run.sessionId)
    }
    for (const method of ['put', 'update', 'putWith'] as const) {
      const original = (h.records as any)[method]?.bind(h.records)
      if (original !== undefined) (h.records as any)[method] = async (...args: unknown[]) => { const landed = await original(...args); observe(); return landed }
    }
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    expect(h.state().execution!.runId).toBeDefined()
    expect(orphans).toEqual([])
  })

  it('reopens the action failed checks closed, so its live steps are not hidden behind the closed copy', async () => {
    const h = await harness()
    h.setChecks([{ key: 'tests', scriptId: 'checks', name: 'tests', commands: [{ cwd: h.root, command: 'node check.js' }] }])
    // An agent's Finish hands its failed checks to the worker; the person's waits for the person (J17).
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'cli' })
    await completeCheck(h, false)
    expect(h.state().phase).toBe('active')
    expect(h.records.get('worker')!.actionHistory?.map((entry) => entry.key)).toContain(h.state().actionId)
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    const record = h.records.get('worker')!
    expect(SessionActionHistory.currentOf(record)?.key).toBe(h.state().actionId)
    expect(SessionActionHistory.entriesOf(record).map((entry) => entry.key)).not.toContain(h.state().actionId)
  })

  async function wireHelperLauncher(h: Awaited<ReturnType<typeof harness>>): Promise<{ launches: Array<{ parentSessionId: string; cwd: string; title: string; prompt: string }> }> {
    const launches: Array<{ parentSessionId: string; cwd: string; title: string; prompt: string }> = []
    let count = 0
    h.deps.startWaitHelper = async (request) => {
      launches.push(request)
      const sessionId = `helper-${++count}`
      await h.records.put({
        sessionId, kind: 'agent', title: request.title, createdAt: h.deps.now(), life: 'live', binding: null,
        directory: { mode: 'adHoc', path: request.cwd },
        parent: { sessionId: request.parentSessionId, kind: 'worker' },
        agent: { agentId: 'claude', launchMode: 'new', initialPrompt: request.prompt },
      })
      return { ok: true, value: { sessionId, title: request.title } }
    }
    return { launches }
  }

  it('repeats checks after a Solve-with-agent helper terminal reports done and opens review only when checks pass, never publishing', async () => {
    const h = await harness()
    await wireHelperLauncher(h)
    h.setChecks([{ key: 'tests', scriptId: 'checks', name: 'tests', commands: [{ cwd: h.root, command: 'node check.js' }] }])
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    await completeCheck(h, false)
    expect(h.state()).toMatchObject({ phase: 'waiting', wait: { kind: 'checks-failed' } })
    const waitAt = h.state().wait!.at
    const actionId = h.state().actionId!
    const solved = await h.driver.solveWithAgent('worker')
    expect(solved.ok).toBe(true)
    if (!solved.ok) throw new Error(solved.detail)
    const answers = { cause: 'Broken test', changed: 'Fixed src/a.ts', nextPress: 'Review', avoidance: 'nothing' }
    const reported = await h.driver.reportWaitHelper('worker', { helperSessionId: solved.value.sessionId, actionId, waitAt, ...answers })
    expect(reported.ok).toBe(true)
    expect(reported.ok && reported.value.repeated).toBe(true)
    expect(h.state()).toMatchObject({ phase: 'finishing', step: 'checking' })
    await completeCheck(h, true)
    expect(h.state()).toMatchObject({ step: 'reviewing', wait: undefined })
    expect(h.state().approvedAt).toBeUndefined()
    expect(h.events).not.toContain('commit')
  })

  it('keeps the wait and helper terminal open when repeated checks fail, shows answers in Session actions, and lets the agent report again', async () => {
    const h = await harness()
    await wireHelperLauncher(h)
    h.setChecks([{ key: 'tests', scriptId: 'checks', name: 'tests', commands: [{ cwd: h.root, command: 'node check.js' }] }])
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    await completeCheck(h, false)
    const originWaitAt = h.state().wait!.at
    const actionId = h.state().actionId!
    const solved = await h.driver.solveWithAgent('worker')
    if (!solved.ok) throw new Error(solved.detail)
    const firstAnswers = { cause: 'Missing env var', changed: 'Added default', nextPress: 'Retry checks', avoidance: 'Name missing key in log' }
    expect((await h.driver.reportWaitHelper('worker', { helperSessionId: solved.value.sessionId, actionId, waitAt: originWaitAt, ...firstAnswers })).ok).toBe(true)
    await completeCheck(h, false)
    expect(h.state()).toMatchObject({ phase: 'waiting', wait: { kind: 'checks-failed' }, waitHelper: { sessionId: solved.value.sessionId, result: firstAnswers } })
    expect(h.state().waitHelper?.processed).toBeUndefined()
    expect(h.records.get(solved.value.sessionId)?.life).toBe('live')
    const workflow = SessionWorkflows.of(h.records.get('worker')!, (runId) => h.records.get(runId))
    expect(workflow?.helperResult).toEqual({ sessionId: solved.value.sessionId, ...firstAnswers })
    const secondAnswers = { cause: 'Second assertion', changed: 'Fixed src/b.ts', nextPress: 'Review', avoidance: 'nothing' }
    expect((await h.driver.reportWaitHelper('worker', { helperSessionId: solved.value.sessionId, actionId, waitAt: originWaitAt, ...secondAnswers })).ok).toBe(true)
    await completeCheck(h, true)
    expect(h.state()).toMatchObject({ step: 'reviewing', wait: undefined })
    expect(h.state().approvedAt).toBeUndefined()
  })

  it('reuses a live helper terminal on a second press of Solve with agent and preserves the link across reload', async () => {
    const h = await harness()
    const { launches } = await wireHelperLauncher(h)
    h.setChecks([{ key: 'tests', scriptId: 'checks', name: 'tests', commands: [{ cwd: h.root, command: 'node check.js' }] }])
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    await completeCheck(h, false)
    const first = await h.driver.solveWithAgent('worker')
    expect(first.ok).toBe(true)
    if (!first.ok) throw new Error(first.detail)
    const second = await h.driver.solveWithAgent('worker')
    expect(second).toEqual(first)
    expect(launches).toHaveLength(1)
    // Simulate a Jamat restart by round-tripping the persisted worktreeLifecycle through validation.
    const persisted = WorktreeStateValidation.parse(JSON.parse(JSON.stringify(h.state())))
    expect(persisted?.waitHelper?.sessionId).toBe(first.value.sessionId)
    await h.records.update('worker', (record) => ({ ...record, worktreeLifecycle: persisted }))
    const afterRestart = await h.driver.solveWithAgent('worker')
    expect(afterRestart).toEqual(first)
    expect(launches).toHaveLength(1)
  })

  it('refuses reports from another session, for another action, or for an older wait without modifying state', async () => {
    const h = await harness()
    await wireHelperLauncher(h)
    h.setChecks([{ key: 'tests', scriptId: 'checks', name: 'tests', commands: [{ cwd: h.root, command: 'node check.js' }] }])
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    await completeCheck(h, false)
    const waitAt = h.state().wait!.at
    const actionId = h.state().actionId!
    const solved = await h.driver.solveWithAgent('worker')
    if (!solved.ok) throw new Error(solved.detail)
    const answers = { cause: 'c', changed: 'x', nextPress: 'Retry', avoidance: 'nothing' }
    const beforeVersion = h.state().version
    const wrongSession = await h.driver.reportWaitHelper('worker', { helperSessionId: 'other-session', actionId, waitAt, ...answers })
    expect(wrongSession).toMatchObject({ ok: false, detail: expect.stringContaining('other-session') })
    const wrongAction = await h.driver.reportWaitHelper('worker', { helperSessionId: solved.value.sessionId, actionId: 'other-action', waitAt, ...answers })
    expect(wrongAction).toMatchObject({ ok: false, detail: expect.stringContaining('other-action') })
    const olderWait = await h.driver.reportWaitHelper('worker', { helperSessionId: solved.value.sessionId, actionId, waitAt: waitAt - 1, ...answers })
    expect(olderWait).toMatchObject({ ok: false, detail: expect.stringContaining('older wait') })
    expect(h.state().version).toBe(beforeVersion)
    expect(h.state().waitHelper?.result).toBeUndefined()
  })

  it('never continues a changed-outside wait or accepts environment.pending on helper report', async () => {
    const h = await harness()
    await wireHelperLauncher(h)
    await h.records.update('worker', (record) => ({
      ...record,
      worktreeLifecycle: {
        ...record.worktreeLifecycle!,
        actionId: 'a-outside',
        phase: 'waiting',
        step: 'checking',
        execution: { root: h.root, checks: [], checkCursor: 0, rootCursor: 0, evidence: [], requestedBy: 'window', startedAt: 1 },
        wait: { kind: 'changed-outside', reason: 'svn changed outside Jamat', at: 50 },
      },
    }))
    const solved = await h.driver.solveWithAgent('worker')
    expect(solved.ok).toBe(true)
    if (!solved.ok) throw new Error(solved.detail)
    const answers = { cause: 'manual svn edit', changed: 'nothing', nextPress: 'Try again', avoidance: 'nothing' }
    const reported = await h.driver.reportWaitHelper('worker', { helperSessionId: solved.value.sessionId, actionId: 'a-outside', waitAt: 50, ...answers })
    expect(reported).toMatchObject({ ok: true, value: { repeated: false, phase: 'waiting', wait: { kind: 'changed-outside' } } })
    expect(h.state()).toMatchObject({ phase: 'waiting', wait: { kind: 'changed-outside' }, waitHelper: { result: answers, processed: true } })
    expect(h.events).not.toContain('commit')
  })

  it('keeps a live helper linked when person presses Retry checks and checks fail again, accepting the original brief command', async () => {
    const h = await harness()
    await wireHelperLauncher(h)
    h.setChecks([{ key: 'tests', scriptId: 'checks', name: 'tests', commands: [{ cwd: h.root, command: 'node check.js' }] }])
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    await completeCheck(h, false)
    const originWaitAt = h.state().wait!.at
    const actionId = h.state().actionId!
    const solved = await h.driver.solveWithAgent('worker')
    if (!solved.ok) throw new Error(solved.detail)
    // Ensure the second wait gets a distinct timestamp.
    await new Promise((resolve) => setTimeout(resolve, 15))
    expect((await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })).ok).toBe(true)
    await completeCheck(h, false)
    expect(h.state().wait?.at).not.toBe(originWaitAt)
    const answers = { cause: 'Still failing', changed: 'Fixed src/a.ts', nextPress: 'Review', avoidance: 'nothing' }
    const reported = await h.driver.reportWaitHelper('worker', { helperSessionId: solved.value.sessionId, actionId, waitAt: originWaitAt, ...answers })
    expect(reported.ok).toBe(true)
    expect(reported.ok && reported.value.repeated).toBe(true)
    expect(h.state()).toMatchObject({ phase: 'finishing', step: 'checking' })
    await completeCheck(h, true)
    expect(h.state()).toMatchObject({ step: 'reviewing', wait: undefined })
  })

  it('relinks a live helper across different wait transitions and wait-kind changes (FinishState.wait, PreparationStep.invalidate, CommitStep)', async () => {
    const h = await harness()
    await wireHelperLauncher(h)
    h.setChecks([{ key: 'tests', scriptId: 'checks', name: 'tests', commands: [{ cwd: h.root, command: 'node check.js' }] }])
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    await completeCheck(h, false)
    const originWaitAt = h.state().wait!.at
    const actionId = h.state().actionId!
    const solved = await h.driver.solveWithAgent('worker')
    if (!solved.ok) throw new Error(solved.detail)
    const answers = { cause: 'c', changed: 'x', nextPress: 'Review', avoidance: 'nothing' }

    // 1. FinishState.wait changing wait kind (checks-failed -> svn-failed while helper lives)
    await new Promise((resolve) => setTimeout(resolve, 15))
    await new FinishState(h.deps).wait('worker', 'svn-failed', 'temporary svn lock')
    expect(h.state().waitHelper).toMatchObject({ sessionId: solved.value.sessionId, waitKind: 'svn-failed', originWaitAt, processed: undefined })
    const svnReport = await h.driver.reportWaitHelper('worker', { helperSessionId: solved.value.sessionId, actionId, waitAt: originWaitAt, ...answers })
    expect(svnReport).toMatchObject({ ok: true, value: { repeated: true } })
    await completeCheck(h, true)
    expect(h.state()).toMatchObject({ step: 'reviewing', wait: undefined })

    // 2. CommitStep invalidation wait (files changed between review and commit -> review wait)
    await new Promise((resolve) => setTimeout(resolve, 15))
    const reviewVersion = h.state().version
    h.setHash('changed-after-review')
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window', selection: [join(h.root, 'a.txt')], message: '[App] Fix file', messageSource: 'person-local', reviewVersion })
    expect(h.state()).toMatchObject({ phase: 'waiting', step: 'reviewing', wait: { kind: 'review' }, waitHelper: { sessionId: solved.value.sessionId, waitKind: 'review', originWaitAt, processed: undefined } })
    const reviewReport = await h.driver.reportWaitHelper('worker', { helperSessionId: solved.value.sessionId, actionId, waitAt: originWaitAt, ...answers })
    expect(reviewReport).toMatchObject({ ok: true, value: { repeated: true } })
    await completeCheck(h, true)
    expect(h.state()).toMatchObject({ step: 'reviewing', wait: undefined })
  })

  it('re-briefs a live helper on a second Solve with agent press after a wait changes, skips resending on an unchanged wait, and survives restart', async () => {
    const h = await harness()
    const { launches } = await wireHelperLauncher(h)
    h.setChecks([{ key: 'tests', scriptId: 'checks', name: 'tests', commands: [{ cwd: h.root, command: 'node check.js' }] }])
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    await completeCheck(h, false)
    const firstWaitAt = h.state().wait!.at
    const actionId = h.state().actionId!
    const first = await h.driver.solveWithAgent('worker')
    if (!first.ok) throw new Error(first.detail)
    expect(h.state().waitHelper).toMatchObject({ sessionId: first.value.sessionId, waitAt: firstWaitAt, originWaitAt: firstWaitAt, briefWaitAt: firstWaitAt })
    expect(h.state().waitHelper?.handoff).toBeUndefined()

    // Second press on an unchanged wait: opens terminal, starts no second terminal, sends no brief.
    const unchanged = await h.driver.solveWithAgent('worker')
    expect(unchanged).toEqual(first)
    expect(launches).toHaveLength(1)
    expect(h.state().waitHelper?.handoff).toBeUndefined()

    // Person presses Retry checks and checks fail again -> new wait.
    await new Promise((resolve) => setTimeout(resolve, 15))
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    await completeCheck(h, false)
    const secondWaitAt = h.state().wait!.at
    expect(secondWaitAt).not.toBe(firstWaitAt)
    expect(h.state().waitHelper).toMatchObject({ waitAt: secondWaitAt, originWaitAt: firstWaitAt, briefWaitAt: firstWaitAt })

    // Second press on the changed wait: reuses terminal, writes new brief, queues terminal handoff.
    const rebriefed = await h.driver.solveWithAgent('worker')
    expect(rebriefed).toEqual(first)
    expect(launches).toHaveLength(1)
    const handoff = h.state().waitHelper?.handoff
    expect(handoff).toMatchObject({ key: `wait-helper:${actionId}:${secondWaitAt}`, state: 'pending', attempts: 0 })
    expect(handoff?.text).toContain(h.logs.helpBriefPathOf('worker', actionId))
    const briefContent = await readFile(h.logs.helpBriefPathOf('worker', actionId), 'utf8')
    expect(briefContent).toContain(`--wait-at ${secondWaitAt}`)

    // Third press on the same (now unchanged) second wait: does not re-queue a second handoff.
    const handoffId = handoff!.id
    expect(await h.driver.solveWithAgent('worker')).toEqual(first)
    expect(h.state().waitHelper?.handoff?.id).toBe(handoffId)

    // Link, briefWaitAt and pending handoff survive a Jamat restart (JSON + schema round-trip).
    const persisted = WorktreeStateValidation.parse(JSON.parse(JSON.stringify(h.state())))
    expect(persisted?.waitHelper).toMatchObject({ sessionId: first.value.sessionId, waitAt: secondWaitAt, originWaitAt: firstWaitAt, briefWaitAt: secondWaitAt, handoff: { id: handoffId, state: 'pending' } })
    await h.records.update('worker', (record) => ({ ...record, worktreeLifecycle: persisted }))

    // Helper reports with the updated brief timestamp (briefWaitAt) after restart -> accepted and clears pending handoff.
    const reported = await h.driver.reportWaitHelper('worker', { helperSessionId: first.value.sessionId, actionId, waitAt: secondWaitAt, cause: 'c', changed: 'x', nextPress: 'Review', avoidance: 'nothing' })
    expect(reported).toMatchObject({ ok: true, value: { repeated: true } })
    expect(h.state().waitHelper?.handoff).toBeUndefined()
  })

  it('refuses a report for a wait whose repeat already passed (both open review and no-window waiting-for-review) and never relinks an ended helper', async () => {
    const h = await harness()
    await wireHelperLauncher(h)
    h.setChecks([{ key: 'tests', scriptId: 'checks', name: 'tests', commands: [{ cwd: h.root, command: 'node check.js' }] }])
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    await completeCheck(h, false)
    const originWaitAt = h.state().wait!.at
    const actionId = h.state().actionId!
    const solved = await h.driver.solveWithAgent('worker')
    if (!solved.ok) throw new Error(solved.detail)
    const answers = { cause: 'c', changed: 'x', nextPress: 'Review', avoidance: 'nothing' }

    // 1. Repeat passes to open review (phase finishing, wait undefined) -> late report refused.
    expect((await h.driver.reportWaitHelper('worker', { helperSessionId: solved.value.sessionId, actionId, waitAt: originWaitAt, ...answers })).ok).toBe(true)
    await completeCheck(h, true)
    expect(h.state()).toMatchObject({ phase: 'finishing', step: 'reviewing', wait: undefined })
    const afterOpenReview = await h.driver.reportWaitHelper('worker', { helperSessionId: solved.value.sessionId, actionId, waitAt: originWaitAt, ...answers })
    expect(afterOpenReview).toMatchObject({ ok: false, code: 'review-stale' })

    // 2. Repeat passes to no-window waiting-for-review -> late report refused without changing state.
    await h.records.update('worker', (record) => ({ ...record, worktreeLifecycle: { ...record.worktreeLifecycle!, hasWindow: false } }))
    await new FinishState(h.deps).wait('worker', 'waiting-for-review', 'Review the synced changes in Session actions')
    expect(h.state().wait?.kind).toBe('waiting-for-review')
    const versionBefore = h.state().version
    const afterWaitingReview = await h.driver.reportWaitHelper('worker', { helperSessionId: solved.value.sessionId, actionId, waitAt: originWaitAt, ...answers })
    expect(afterWaitingReview).toMatchObject({ ok: false, code: 'review-stale' })
    expect(h.state().version).toBe(versionBefore)

    // 3. Helper ends, then a new wait arrives -> ended helper is NOT relinked and its report is refused.
    await h.records.update(solved.value.sessionId, (record) => ({ ...record, life: 'ended' }))
    await new Promise((resolve) => setTimeout(resolve, 15))
    await new FinishState(h.deps).wait('worker', 'svn-failed', 'network error')
    const endedReport = await h.driver.reportWaitHelper('worker', { helperSessionId: solved.value.sessionId, actionId, waitAt: originWaitAt, ...answers })
    expect(endedReport).toMatchObject({ ok: false, code: 'review-stale' })
  })

  it('loads r2633 waitHelper records without briefWaitAt/handoff and heals an unlinked wait on Solve with agent', async () => {
    const h = await harness()
    const { launches } = await wireHelperLauncher(h)
    h.setChecks([{ key: 'tests', scriptId: 'checks', name: 'tests', commands: [{ cwd: h.root, command: 'node check.js' }] }])
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    await completeCheck(h, false)
    const actionId = h.state().actionId!
    const currentWaitAt = h.state().wait!.at
    const olderWaitAt = currentWaitAt - 100
    await h.records.put({
      sessionId: 'r2633-helper', kind: 'agent', title: 'Solve tree', createdAt: olderWaitAt, life: 'live', binding: null,
      directory: { mode: 'adHoc', path: h.root }, parent: { sessionId: 'worker', kind: 'worker' },
      agent: { agentId: 'antigravity', launchMode: 'new' },
    })
    const r2633State = WorktreeStateValidation.parse(JSON.parse(JSON.stringify({
      ...h.state(),
      waitHelper: { sessionId: 'r2633-helper', actionId, waitAt: olderWaitAt, originWaitAt: olderWaitAt, waitKind: 'checks-failed' },
    })))
    expect(r2633State?.waitHelper?.sessionId).toBe('r2633-helper')
    await h.records.update('worker', (record) => ({ ...record, worktreeLifecycle: r2633State }))
    const pressed = await h.driver.solveWithAgent('worker')
    expect(pressed).toEqual({ ok: true, value: { sessionId: 'r2633-helper', title: 'Solve tree' } })
    expect(launches).toHaveLength(0)
    expect(h.state().waitHelper).toMatchObject({
      sessionId: 'r2633-helper',
      waitAt: currentWaitAt,
      originWaitAt: olderWaitAt,
      briefWaitAt: currentWaitAt,
      handoff: { key: `wait-helper:${actionId}:${currentWaitAt}`, state: 'pending' },
    })
  })

  it('starts one helper terminal on two concurrent Solve with agent presses for one session and returns the same helper to both', async () => {
    const h = await harness()
    const launches: Array<{ parentSessionId: string; cwd: string; title: string; prompt: string }> = []
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    h.deps.startWaitHelper = async (request) => {
      launches.push(request)
      const sessionId = `helper-${launches.length}`
      await gate
      await h.records.put({
        sessionId, kind: 'agent', title: request.title, createdAt: h.deps.now(), life: 'live', binding: null,
        directory: { mode: 'adHoc', path: request.cwd },
        parent: { sessionId: request.parentSessionId, kind: 'worker' },
        agent: { agentId: 'claude', launchMode: 'new', initialPrompt: request.prompt },
      })
      return { ok: true, value: { sessionId, title: request.title } }
    }
    h.setChecks([{ key: 'tests', scriptId: 'checks', name: 'tests', commands: [{ cwd: h.root, command: 'node check.js' }] }])
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    await completeCheck(h, false)
    const calls = Promise.all([h.driver.solveWithAgent('worker'), h.driver.solveWithAgent('worker')])
    await vi.waitFor(() => expect(launches.length).toBeGreaterThanOrEqual(1))
    release()
    const [first, second] = await calls
    expect(first).toEqual({ ok: true, value: { sessionId: 'helper-1', title: 'Solve tree' } })
    expect(second).toEqual(first)
    expect(launches).toHaveLength(1)
    expect(h.state().waitHelper?.sessionId).toBe('helper-1')
  })

  it('starts helpers for two different sessions independently without blocking each other', async () => {
    const h = await harness()
    const otherRoot = join(h.root, '..', 'tree-other')
    const base = h.records.get('worker')!
    await h.records.update('worker', (record) => ({
      ...record,
      worktreeLifecycle: {
        ...record.worktreeLifecycle!,
        actionId: 'a-1', phase: 'waiting', step: 'checking',
        execution: { root: h.root, checks: [], checkCursor: 0, rootCursor: 0, evidence: [], requestedBy: 'window', startedAt: 1 },
        wait: { kind: 'checks-failed', reason: 'first failed', at: 10 },
      },
    }))
    await h.records.put({
      ...base,
      sessionId: 'worker-2',
      title: 'worker-2',
      worktree: { ...base.worktree!, worktreePath: otherRoot },
      worktreeLifecycle: {
        ...base.worktreeLifecycle!,
        actionId: 'a-2', phase: 'waiting', step: 'checking',
        execution: { root: otherRoot, checks: [], checkCursor: 0, rootCursor: 0, evidence: [], requestedBy: 'window', startedAt: 2 },
        wait: { kind: 'checks-failed', reason: 'second failed', at: 20 },
      },
    })
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve })
    const startedIds: string[] = []
    h.deps.startWaitHelper = async (request) => {
      startedIds.push(request.parentSessionId)
      if (request.parentSessionId === 'worker') await firstGate
      const sessionId = `helper-${request.parentSessionId}`
      await h.records.put({
        sessionId, kind: 'agent', title: request.title, createdAt: h.deps.now(), life: 'live', binding: null,
        directory: { mode: 'adHoc', path: request.cwd },
        parent: { sessionId: request.parentSessionId, kind: 'worker' },
        agent: { agentId: 'claude', launchMode: 'new', initialPrompt: request.prompt },
      })
      return { ok: true, value: { sessionId, title: request.title } }
    }
    const firstPromise = h.driver.solveWithAgent('worker')
    await vi.waitFor(() => expect(startedIds).toEqual(['worker']))
    const second = await h.driver.solveWithAgent('worker-2')
    expect(second).toEqual({ ok: true, value: { sessionId: 'helper-worker-2', title: 'Solve tree-other' } })
    releaseFirst()
    expect(await firstPromise).toEqual({ ok: true, value: { sessionId: 'helper-worker', title: 'Solve tree' } })
    expect(h.records.get('worker')!.worktreeLifecycle!.waitHelper?.sessionId).toBe('helper-worker')
    expect(h.records.get('worker-2')!.worktreeLifecycle!.waitHelper?.sessionId).toBe('helper-worker-2')
  })

  it('releases the Solve with agent guard after a failed or thrown start so both callers get the reason and the next press succeeds', async () => {
    const h = await harness()
    let attempt = 0
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve })
    h.deps.startWaitHelper = async (request) => {
      attempt += 1
      if (attempt === 1) {
        await firstGate
        return { ok: false, code: 'invalid-spec', detail: 'Launch failed: agy missing' }
      }
      if (attempt === 2) throw new Error('Transient host error')
      const sessionId = `helper-${attempt}`
      await h.records.put({
        sessionId, kind: 'agent', title: request.title, createdAt: h.deps.now(), life: 'live', binding: null,
        directory: { mode: 'adHoc', path: request.cwd },
        parent: { sessionId: request.parentSessionId, kind: 'worker' },
        agent: { agentId: 'claude', launchMode: 'new', initialPrompt: request.prompt },
      })
      return { ok: true, value: { sessionId, title: request.title } }
    }
    h.setChecks([{ key: 'tests', scriptId: 'checks', name: 'tests', commands: [{ cwd: h.root, command: 'node check.js' }] }])
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    await completeCheck(h, false)
    const failedCalls = Promise.all([h.driver.solveWithAgent('worker'), h.driver.solveWithAgent('worker')])
    await vi.waitFor(() => expect(attempt).toBeGreaterThanOrEqual(1))
    releaseFirst()
    const [firstFail, secondFail] = await failedCalls
    expect(firstFail).toEqual({ ok: false, code: 'invalid-spec', detail: 'Launch failed: agy missing' })
    expect(secondFail).toEqual(firstFail)
    expect(attempt).toBe(1)
    await expect(h.driver.solveWithAgent('worker')).rejects.toThrow('Transient host error')
    expect(attempt).toBe(2)
    const recovered = await h.driver.solveWithAgent('worker')
    expect(recovered).toEqual({ ok: true, value: { sessionId: 'helper-3', title: 'Solve tree' } })
    expect(attempt).toBe(3)
    expect(h.state().waitHelper?.sessionId).toBe('helper-3')
  })

  it('stops a newly started helper terminal and leaves no unlinked helper when the wait or action changes during start', async () => {
    const h = await harness()
    const stoppedIds: string[] = []
    h.deps.stop = async (id: string) => {
      stoppedIds.push(id)
      await h.records.update(id, (record) => ({ ...record, life: 'ended' }))
      return { ok: true, value: undefined }
    }
    let releaseStart!: () => void
    const startGate = new Promise<void>((resolve) => { releaseStart = resolve })
    let launched = false
    h.deps.startWaitHelper = async (request) => {
      launched = true
      await startGate
      await h.records.put({
        sessionId: 'helper-stale', kind: 'agent', title: request.title, createdAt: h.deps.now(), life: 'live', binding: null,
        directory: { mode: 'adHoc', path: request.cwd },
        parent: { sessionId: request.parentSessionId, kind: 'worker' },
        agent: { agentId: 'claude', launchMode: 'new', initialPrompt: request.prompt },
      })
      return { ok: true, value: { sessionId: 'helper-stale', title: request.title } }
    }
    h.setChecks([{ key: 'tests', scriptId: 'checks', name: 'tests', commands: [{ cwd: h.root, command: 'node check.js' }] }])
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    await completeCheck(h, false)
    const originalAt = h.state().wait!.at
    const solvePromise = h.driver.solveWithAgent('worker')
    await vi.waitFor(() => expect(launched).toBe(true))
    await h.records.update('worker', (record) => ({
      ...record,
      worktreeLifecycle: {
        ...record.worktreeLifecycle!,
        version: record.worktreeLifecycle!.version + 1,
        wait: { kind: 'checks-failed', reason: 'newer check failure', at: originalAt + 100 },
      },
    }))
    releaseStart()
    const result = await solvePromise
    expect(result).toMatchObject({ ok: false, code: 'review-stale', detail: expect.stringContaining('stopped') })
    expect(stoppedIds).toEqual(['helper-stale'])
    expect(h.records.get('helper-stale')?.life).toBe('ended')
    expect(h.state().waitHelper).toBeUndefined()
  })

  it('stops a helper terminal whose start races with Keep, Discard, or worktree removal', async () => {
    for (const scenario of ['keep', 'discard', 'remove'] as const) {
      const h = await harness()
      const stoppedIds: string[] = []
      h.deps.stop = async (id: string) => {
        stoppedIds.push(id)
        await h.records.update(id, (record) => ({ ...record, life: 'ended' }))
        return { ok: true, value: undefined }
      }
      let releaseStart!: () => void
      const startGate = new Promise<void>((resolve) => { releaseStart = resolve })
      let launched = false
      h.deps.startWaitHelper = async (request) => {
        launched = true
        await startGate
        await h.records.put({
          sessionId: `helper-${scenario}`, kind: 'agent', title: request.title, createdAt: h.deps.now(), life: 'live', binding: null,
          directory: { mode: 'adHoc', path: request.cwd },
          parent: { sessionId: request.parentSessionId, kind: 'worker' },
          agent: { agentId: 'claude', launchMode: 'new', initialPrompt: request.prompt },
        })
        return { ok: true, value: { sessionId: `helper-${scenario}`, title: request.title } }
      }
      if (scenario === 'remove') {
        await h.records.update('worker', (record) => ({
          ...record,
          worktreeLifecycle: {
            ...record.worktreeLifecycle!,
            actionId: 'a-remove', phase: 'waiting', step: 'removing', purpose: 'discard',
            removalPermit: { kind: 'discard', by: 'person', at: 1 },
            execution: { root: h.root, checks: [], checkCursor: 0, rootCursor: 0, evidence: [], requestedBy: 'window', startedAt: 1 },
            wait: { kind: 'removal-blocked', reason: 'directory in use', at: 50 },
          },
        }))
      } else {
        h.setChecks([{ key: 'tests', scriptId: 'checks', name: 'tests', commands: [{ cwd: h.root, command: 'node check.js' }] }])
        await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
        await completeCheck(h, false)
      }
      const solvePromise = h.driver.solveWithAgent('worker')
      await vi.waitFor(() => expect(launched).toBe(true))
      const actionPromise = scenario === 'remove'
        ? h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
        : h.driver.start('worker', { choice: scenario, requestedBy: 'window' })
      // Release the helper launch while Keep / Discard / removal is stopping helpers.
      await new Promise((resolve) => setTimeout(resolve, 10))
      releaseStart()
      const [solveResult, actionResult] = await Promise.all([solvePromise, actionPromise])
      expect(solveResult).toMatchObject({ ok: false, code: 'review-stale', detail: expect.stringContaining('stopped') })
      expect(actionResult.ok).toBe(true)
      expect(stoppedIds).toContain(`helper-${scenario}`)
      expect(h.records.get(`helper-${scenario}`)?.life).toBe('ended')
      expect(h.state().waitHelper).toBeUndefined()
      expect(h.state().phase).toBe(scenario === 'keep' ? 'kept' : 'removed')
    }
  })

  it('stops a newly started helper terminal when Back to work or a cleared UPDATE wait arrives during start', async () => {
    for (const kind of ['back-to-work', 'update-main'] as const) {
      const h = await harness()
      const stoppedIds: string[] = []
      h.deps.stop = async (id: string) => {
        stoppedIds.push(id)
        await h.records.update(id, (record) => ({ ...record, life: 'ended' }))
        return { ok: true, value: undefined }
      }
      let releaseStart!: () => void
      const startGate = new Promise<void>((resolve) => { releaseStart = resolve })
      let launched = false
      h.deps.startWaitHelper = async (request) => {
        launched = true
        await startGate
        await h.records.put({
          sessionId: `helper-${kind}`, kind: 'agent', title: request.title, createdAt: h.deps.now(), life: 'live', binding: null,
          directory: { mode: 'adHoc', path: request.cwd },
          parent: { sessionId: request.parentSessionId, kind: 'worker' },
          agent: { agentId: 'claude', launchMode: 'new', initialPrompt: request.prompt },
        })
        return { ok: true, value: { sessionId: `helper-${kind}`, title: request.title } }
      }
      if (kind === 'back-to-work') {
        h.setChecks([{ key: 'tests', scriptId: 'checks', name: 'tests', commands: [{ cwd: h.root, command: 'node check.js' }] }])
        await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
        await completeCheck(h, false)
      } else {
        await h.records.update('worker', (record) => ({
          ...record,
          svnAction: {
            actionId: 'u-1', kind: 'update-main', root: h.root, stage: 'updating', checks: [], checkCursor: 0, rootCursor: 0, evidence: [],
            requestedBy: 'window', startedAt: 1, rounds: { incoming: 0, lock: 0, outOfDate: 0 },
            needs: { kind: 'resolver-failed', reason: 'resolver failed', at: 77 },
          },
        }))
      }
      const solvePromise = h.driver.solveWithAgent('worker')
      await vi.waitFor(() => expect(launched).toBe(true))
      if (kind === 'back-to-work')
        expect((await h.driver.backToWork('worker', 'person')).ok).toBe(true)
      else
        await h.records.update('worker', (record) => ({ ...record, svnAction: undefined }))
      releaseStart()
      const result = await solvePromise
      expect(result).toMatchObject({ ok: false, code: 'review-stale', detail: expect.stringContaining('stopped') })
      expect(stoppedIds).toEqual([`helper-${kind}`])
      expect(h.records.get(`helper-${kind}`)?.life).toBe('ended')
      expect(h.state().waitHelper).toBeUndefined()
    }
  })

  it('publishes a review draft identity on ReviewCandidates.create and refuses approval with a mismatched identity (D15, V25)', async () => {
    const h = await harness()
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    const identity = h.state().review?.identity
    expect(identity).toMatchObject({
      worktree: expect.any(String),
      attempt: h.state().actionId,
      base: expect.any(Number),
      fingerprint: expect.stringMatching(/^[0-9a-f]{64}$/),
      repositories: expect.arrayContaining([expect.objectContaining({ mount: '', repository: expect.any(String) })]),
    })
    expect(WorktreeStateValidation.parse(h.state())?.review?.identity).toEqual(identity)
    const mismatched = await h.driver.start('worker', {
      choice: 'commit', requestedBy: 'window', reviewVersion: h.state().version,
      selection: [join(h.root, 'a.txt')], message: '[App] Change', messageSource: 'person-local',
      identity: { ...identity!, fingerprint: 'wrong-fingerprint' },
    })
    expect(mismatched).toMatchObject({ ok: false, code: 'review-stale' })
    expect(h.events.filter((event) => event === 'commit')).toHaveLength(0)
  })

  it('waits with pendingSetupAgreement and acknowledge-checks on window Finish when main-copy checks change, while CLI keeps setup-not-acknowledged (WS-ENV-01)', async () => {
    const h = await harness()
    const setup = { commands: ['after lint: pnpm lint'], hash: 'hash-new-check' }
    let acknowledged = false
    h.deps.checks.declaredAfter = async (_record, ack) => {
      if (ack === setup.hash) acknowledged = true
      if (!acknowledged) return { ok: false, result: { ok: false, code: 'setup-not-acknowledged', detail: 'new check requires agreement', setup } }
      return { ok: true, steps: [] }
    }

    // CLI caller still receives setup-not-acknowledged refusal.
    expect(await h.driver.start('worker', { choice: 'commit', requestedBy: 'cli' }))
      .toMatchObject({ ok: false, code: 'setup-not-acknowledged', setup })

    // Window Finish persists pendingSetupAgreement and waits with acknowledge-checks card.
    expect(await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })).toMatchObject({ ok: true })
    expect(h.state().phase).toBe('waiting')
    expect(h.state().pendingSetupAgreement).toEqual(setup)
    expect(WorktreeStateValidation.parse(h.state())?.pendingSetupAgreement).toEqual(setup)
    const actions = WorktreeWords.actions(h.state())
    const ackPress = actions.find((a) => a.id === 'acknowledge-checks')
    expect(ackPress).toMatchObject({ id: 'acknowledge-checks', primary: true, acknowledgeSetup: setup.hash })
    expect(WorktreeWords.command(ackPress!)).toEqual({
      operation: 'sessions.finishWorktree',
      body: { choice: 'commit', acknowledgeSetup: setup.hash },
    })

    // Pressing acknowledge-checks clears the wait and continues Finish to reviewing.
    expect(await h.driver.start('worker', { choice: 'commit', requestedBy: 'window', acknowledgeSetup: setup.hash })).toMatchObject({ ok: true })
    expect(h.state().pendingSetupAgreement).toBeUndefined()
    expect(h.state().step).toBe('reviewing')
  })

  it('writes approvedBy with approvedAt in one record write, joins a second start, and answers already approved by caller (WS-CON-03)', async () => {
    const h = await harness()
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    expect(h.state().step).toBe('reviewing')

    // Spy on records.update to verify approvedAt and approvedBy land in the exact same record write.
    const approvalWrites: Array<{ approvedAt: number | undefined; approvedBy: string | undefined }> = []
    const origUpdate = h.records.update.bind(h.records)
    h.records.update = async (id, mutator) => origUpdate(id, (rec) => {
      const next = mutator(rec)
      if (next !== null && next.worktreeLifecycle?.approvedAt !== undefined && rec.worktreeLifecycle?.approvedAt === undefined)
        approvalWrites.push({ approvedAt: next.worktreeLifecycle.approvedAt, approvedBy: next.worktreeLifecycle.approvedBy })
      return next
    })

    const reviewVersion = h.state().version
    const [first, second] = await Promise.all([
      h.driver.start('worker', {
        choice: 'commit', requestedBy: 'window', reviewVersion,
        selection: [join(h.root, 'a.txt')], message: '[App] Change', messageSource: 'person-local',
      }),
      h.driver.start('worker', {
        choice: 'commit', requestedBy: 'peer', reviewVersion,
        selection: [join(h.root, 'a.txt')], message: '[App] Change', messageSource: 'person-local',
      }),
    ])
    expect(first).toMatchObject({ ok: true })
    expect(second).toMatchObject({ ok: false, code: 'review-stale', detail: 'already approved by window' })
    expect(approvalWrites).toHaveLength(1)
    expect(approvalWrites[0]).toMatchObject({ approvedAt: expect.any(Number), approvedBy: 'window' })
    expect(h.events.filter((event) => event === 'commit')).toHaveLength(1)
  })

  it('joins an already running Finish from another caller instead of returning merge-pending (WS-CON-03)', async () => {
    const h = await harness()
    let releaseSync!: () => void
    const syncGate = new Promise<void>((resolve) => { releaseSync = resolve })
    const origSync = h.deps.sync.run
    h.deps.sync.run = async (...args) => { await syncGate; return origSync(...args) }

    const first = await h.press('worker', { choice: 'commit', requestedBy: 'window' })
    expect(first).toMatchObject({ ok: true })
    expect(first.ok && first.value.joined).toBeUndefined()

    const second = await h.press('worker', { choice: 'commit', requestedBy: 'cli' })
    expect(second).toEqual({ ok: true, value: { actionId: first.ok ? first.value.actionId : null, joined: true } })

    const third = await h.press('worker', { choice: 'commit', requestedBy: 'peer' })
    expect(third).toEqual({ ok: true, value: { actionId: first.ok ? first.value.actionId : null, joined: true } })

    releaseSync()
    await h.driver.settled('worker')
  })

  it('waits as pinned-external instead of throwing when a pinned external has edits, and drops edits to continue (WS-EXT-01, D29)', async () => {
    const h = await harness()
    let dropped = false
    const dropCalls: Array<{ root: string; mount: string; savedDir: string }> = []
    const frontPath = join(h.root, 'front')
    h.deps.svn.lowerBounds = async () => ({
      ok: true,
      value: {
        '': { repository: 'https://svn.test/app', base: '', rootBase: 1, since: 1 },
        front: { repository: 'https://svn.test/front', base: '', rootBase: 12, since: 12 },
      },
    })
    h.deps.svn.reviewRoots = async () => ({
      ok: true,
      value: [
        {
          path: frontPath,
          own: 'front',
          pinned: true,
          pinRevision: 12,
          changed: dropped ? [] : [{ path: 'front/widget.ts', kind: 'item', conflict: false }],
        },
        {
          path: h.root,
          own: '',
          pinned: false,
          changed: [{ path: 'a.txt', kind: 'item', conflict: false }],
        },
      ],
    })
    h.deps.svn.dropExternalEdits = async (worktreePath, mount, savedDir) => {
      dropCalls.push({ root: worktreePath, mount, savedDir })
      dropped = true
      return { ok: true, value: { savedDir: join(savedDir, 'dropped-external-1'), reverted: ['front/widget.ts'] } }
    }

    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    expect(h.state().phase).toBe('waiting')
    expect(h.state().wait?.kind).toBe('pinned-external')
    expect(h.state().wait?.reason).toBe('front is pinned at r12 and has your edits')
    expect(h.state().execution?.pinnedExternal).toEqual({
      mount: 'front',
      pinRevision: 12,
      paths: ['front/widget.ts'],
    })

    const cliRefused = await h.driver.start('worker', { choice: 'commit', dropExternalEdits: 'front', requestedBy: 'cli' })
    expect(cliRefused).toMatchObject({ ok: false, code: 'person-only' })

    const res = await h.driver.start('worker', { choice: 'commit', dropExternalEdits: 'front', requestedBy: 'window' })
    expect(res).toMatchObject({ ok: true })
    expect(dropCalls).toHaveLength(1)
    expect(dropCalls[0]).toMatchObject({ root: h.root, mount: 'front' })
    expect(h.state().step).toBe('reviewing')
    expect(h.state().wait).toBeUndefined()
    expect(h.state().execution?.pinnedExternal).toBeUndefined()
  })

})
