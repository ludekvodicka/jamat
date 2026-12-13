import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { FinishState } from './finishState'
import { WorktreeWords } from '../view/worktreeWords'
import { WorktreeLeaseHeld } from '../worktreeLease'
import { SessionScriptsManager } from '../../sessionManager/worktreeSessionScripts'
import { SessionScriptDefinitions } from '../../sessionManager/worktreeSessionScripts'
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
  it.each(['window', 'cli'] as const)('preserves publication across Keep then Discard by %s and reload', async (requestedBy) => {
    const h = await harness(), remove = h.deps.removal.remove
    h.deps.removal.remove = async () => ({ state: 'in-use', lines: ['held'] })
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    await h.approve()
    await h.driver.start('worker', { choice: 'keep', requestedBy })
    expect(h.state().phase).toBe('kept')
    const firstAction = h.state().actionId
    h.deps.removal.remove = remove
    expect(await h.driver.start('worker', { choice: 'discard', requestedBy })).toMatchObject({ ok: true })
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

})
