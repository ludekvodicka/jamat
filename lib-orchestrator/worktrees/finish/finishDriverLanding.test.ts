import { existsSync } from 'node:fs'
import { rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { FinishDriver } from './finishDriver'
import { PreparationStep } from './preparationStep'
import { FinishState } from './finishState'
import { SvnAssemblyReader } from '../../svn/svnAssembly'
import { SessionWorkflows } from '../../sessionManager/worktreeSessionRuntime'
import { WorktreeWords } from '../view/worktreeWords'
import { WorktreeLeaseHeld } from '../worktreeLease'
import { BlockedRemovalRetry } from '../removal/blockedRemovalRetry'
import { SessionScriptsManager } from '../../sessionManager/worktreeSessionScripts'
import { harness } from './fixtures/finishDriverFixture'

describe('FinishDriver', () => {
  it('runs a check again when its record and log are gone instead of retrying the lost log forever', async () => {
    const h = await harness()
    h.setChecks([{ key: 'tests', scriptId: 'checks', name: 'tests', commands: [{ cwd: h.root, command: 'node check.js' }] }])
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    const lost = h.state().execution!.runId!
    await h.records.remove(lost, { recoveryPoint: false })
    expect(await h.driver.noteVerdict('worker', { kind: 'failed', reason: 'its tests check session record is gone' })).toBe(true)
    await h.driver.drive('worker')
    await h.driver.drive('worker')
    expect(h.state().wait).toBeUndefined()
    expect(h.state().execution!.pendingLog).toBeUndefined()
    expect(h.state().execution!.runId).toBeDefined()
    expect(h.state().execution!.runId).not.toBe(lost)
    expect(h.records.get(h.state().execution!.runId!)).not.toBeNull()
  })

  it('stops an active check and waits for exit before returning to work', async () => {
    const h = await harness()
    h.setChecks([{ key: 'hang', scriptId: 'checks', name: 'Check', commands: [{ cwd: h.root, command: 'hang' }] }])
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    const runId = h.state().execution!.runId!
    h.deps.stopRun = vi.fn(async () => false)
    expect(await h.driver.backToWork('worker', 'person')).toMatchObject({ ok: false })
    expect(h.state().step).toBe('checking')
    h.deps.stopRun = vi.fn(async () => true)
    h.deps.awaitExit = vi.fn(async () => {
      expect(h.state().step).toBe('checking')
      return true
    })
    expect(await h.driver.backToWork('worker', 'person')).toMatchObject({ ok: true })
    expect(h.deps.stopRun).toHaveBeenCalledWith(runId, false)
    expect(h.deps.awaitExit).toHaveBeenCalledWith(runId)
    expect(h.state().phase).toBe('active')
    expect(h.events).not.toContain('commit')
  })

  it('R4: a failed check verdict cannot bypass a refused Stop after its root exits', async () => {
    const h = await harness()
    h.setChecks([{ key: 'check', scriptId: 'checks', name: 'Check', commands: [{ cwd: h.root, command: 'check' }] }])
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    const runId = h.state().execution!.runId!
    await h.records.update(runId, (record) => ({ ...record, life: 'ended', endedAt: Date.now(), exitCode: 1,
      binding: { hostInstanceId: 'fixture', generation: 1 } }))
    await h.records.update('worker', (record) => ({ ...record, scriptRuns: [{ runId, title: 'check', phase: 'after', scriptId: 'checks', name: 'check', commands: [],
      startedAt: 1, endedAt: Date.now(), outcome: 'failed', exitCode: 1, log: { state: 'unavailable', reason: 'fixture' } }] }))
    let refuse = true, clock = Date.now()
    const unexpected = async (): Promise<never> => { throw new Error('Unexpected Host call') }
    const scripts = new SessionScriptsManager({ records: h.records, logs: h.logs, now: () => clock, report: () => {}, onCollapsed: () => {},
      host: { runtimeInspect: unexpected, runtimeRemove: unexpected, runtimeStop: async (target) => refuse
        ? { ok: false, code: 'op-rejected', status: 409, detail: 'Child is still alive' }
        : { ok: true, value: { servedByHostInstanceId: 'fixture', target, diagnostic: 'already-dead' } } } })
    h.deps.stopRun = (id) => scripts.confirmStopped(id)
    h.deps.stopRefusal = (id) => scripts.stopRefusalOf(id)
    // UA1-J10-2: the ended run is judged, but into a person wait: the refused Stop is not bypassed.
    expect(await h.driver.noteVerdict('worker', { kind: 'failed', reason: 'root exited' })).toBe(true)
    await h.driver.drive('worker')
    expect(h.state()).toMatchObject({ phase: 'waiting', step: 'checking', wait: { kind: 'host-unhealthy', reason: expect.stringContaining('Child is still alive') } })
    expect(h.state().checks).toBeUndefined()
    expect(h.state().execution).toMatchObject({ verdict: { kind: 'failed' }, stopRefusedRunId: runId })
    expect(await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })).toMatchObject({ ok: false, code: 'merge-pending' })
    expect(h.state().step).toBe('checking')
    refuse = false
    clock += 120_000
    expect(await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })).toMatchObject({ ok: true })
    // Its log is gone, so it left no evidence to judge, and the check runs again.
    expect(h.state()).toMatchObject({ phase: 'finishing', step: 'checking' })
    expect(h.state().execution?.runId).not.toBe(runId)
  })

  it('R4: manual Stop confirmation is available only after refusal and is bound to the current check and person', async () => {
    const h = await harness()
    h.setChecks([{ key: 'check', scriptId: 'checks', name: 'Check', commands: [{ cwd: h.root, command: 'check' }] }])
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    const runId = h.state().execution!.runId!
    await h.records.update(runId, (record) => ({ ...record, life: 'lost', binding: null }))
    const unexpected = async (): Promise<never> => { throw new Error('A lost check has no bound Host') }
    const scripts = new SessionScriptsManager({ records: h.records, logs: h.logs, now: Date.now, report: () => {}, onCollapsed: () => {},
      host: { runtimeStop: unexpected, runtimeInspect: unexpected, runtimeRemove: unexpected } })
    h.deps.stopRun = vi.fn((id, manual) => scripts.confirmStopped(id, manual))
    expect(await h.driver.backToWork('worker', 'person', runId)).toMatchObject({ ok: false })
    expect(await h.driver.backToWork('worker', 'person')).toMatchObject({ ok: false })
    expect(h.state().execution?.stopRefusedRunId).toBe(runId)
    expect(await h.driver.backToWork('worker', 'agent', runId)).toMatchObject({ ok: false, code: 'person-only' })
    expect(await h.driver.backToWork('worker', 'person', 'another-run')).toMatchObject({ ok: false })
    expect(await h.driver.backToWork('worker', 'person', runId)).toMatchObject({ ok: true })
    expect(h.state().phase).toBe('active')
    expect(h.deps.stopRun).toHaveBeenCalledWith(runId, true)
  })
  it.each(['child/file.txt', '@mount/shared'])('does not advance a root-property receipt across metadata changes in %s', async (changed) => {
    const h = await harness()
    let metadata = 'before'
    h.deps.svn.assembly = async () => {
      const nodes = [{ path: '.', content: 'property', metadata: 'owner' }, { path: changed, content: 'unchanged', metadata }]
      return { ok: true, value: { format: 1, incoming: [], nodes,
        content: SvnAssemblyReader.hash(nodes.map(({ path, content }) => [path, content])),
        metadata: SvnAssemblyReader.hash(nodes.map(({ path, metadata }) => [path, metadata])) } }
    }
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    expect(h.state().preparation?.checkedAt).toBeDefined()
    metadata = 'after another repository changed'
    expect(await new PreparationStep(h.deps, new FinishState(h.deps)).advanceReceipt('worker', h.root, ['.'])).toBe(false)
    expect(h.state().preparation?.checks).toBe('pending')
    expect(h.events).not.toContain('commit')
  })
  it('advances a receipt across deleted descendants removed by committing a deleted directory, and hides the stale commit editor when advancement fails', async () => {
    const h = await harness()
    const mount = join(h.root, 'components')
    let committed = false
    const makeAssembly = (nodes: { path: string; content: string; metadata: string }[]) => ({
      format: 1 as const, incoming: [], nodes,
      content: SvnAssemblyReader.hash(nodes.filter((node) => node.content !== '').map(({ path, content }) => [path, content])),
      metadata: SvnAssemblyReader.hash(nodes.map(({ path, metadata }) => [path, metadata])),
    })
    h.deps.svn.assembly = async () => ({
      ok: true,
      value: makeAssembly([
        { path: '@mount/.', content: 'root-mount', metadata: '1' },
        { path: '@mount/components', content: 'ext-mount', metadata: committed ? '128' : '127' },
        { path: 'a.txt', content: 'unchanged', metadata: 'modified' },
        ...(committed ? [] : [
          { path: 'components/oldDir', content: '', metadata: 'deleted-dir' },
          { path: 'components/oldDir/nested', content: '', metadata: 'deleted-sub' },
          { path: 'components/oldDir/nested/file.ts', content: '', metadata: 'deleted-file' },
        ]),
      ]),
    })
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    // Simulate a finished commit leaving its runId on execution before advanceReceipt invalidates.
    await h.records.update('worker', (record) => ({ ...record, worktreeLifecycle: { ...record.worktreeLifecycle!,
      execution: { ...record.worktreeLifecycle!.execution!, runId: 'finished-commit-run' } } }))
    committed = true
    // Without the directory in `deletions`, vanished descendants are rejected and the stale commit editor stays closed.
    expect(await new PreparationStep(h.deps, new FinishState(h.deps)).advanceReceipt('worker', mount, ['oldDir'], [])).toBe(false)
    expect(h.state().execution?.runId).toBeUndefined()
    expect(WorktreeWords.reviewReady(h.state())).toBe(false)
    const invalidated = SessionWorkflows.of(h.records.get('worker')!, () => null)!
    expect(invalidated.rounds.flatMap((round) => round.steps).some((step) => step.body?.kind === 'commit')).toBe(false)
    expect(invalidated.validation?.requiredSelection).toEqual([])
    const recheck = invalidated.actions.find((action) => action.id === 'refresh-preparation')
    expect(recheck?.primary).toBe(true)
    expect(recheck?.note).toBeUndefined()
    // Even if an older persisted record still carries a stale commit runId on `reviewing`, Recheck must not refuse it.
    await h.records.update('worker', (record) => ({ ...record, worktreeLifecycle: { ...record.worktreeLifecycle!,
      execution: { ...record.worktreeLifecycle!.execution!, runId: 'stale-commit-run' } } }))
    // Re-prepare before commit, then advance with `oldDir` declared in `deletions`: vanished descendants pass.
    committed = false
    expect(await h.driver.start('worker', { choice: 'commit', requestedBy: 'window', refreshPreparation: true })).toMatchObject({ ok: true })
    committed = true
    expect(await new PreparationStep(h.deps, new FinishState(h.deps)).advanceReceipt('worker', mount, ['oldDir'], ['oldDir'])).toBe(true)
    expect(h.state().preparation?.checkedAt).toBeDefined()
    expect(h.state().wait).toBeUndefined()
  })
  it('refuses advanceReceipt when a vanished deleted node sits in a nested external mount under a deleted directory', async () => {
    const h = await harness()
    const mount = join(h.root, 'components')
    let committed = false
    const makeAssembly = (nodes: { path: string; content: string; metadata: string }[]) => ({
      format: 1 as const, incoming: [], nodes,
      content: SvnAssemblyReader.hash(nodes.filter((node) => node.content !== '').map(({ path, content }) => [path, content])),
      metadata: SvnAssemblyReader.hash(nodes.map(({ path, metadata }) => [path, metadata])),
    })
    h.deps.svn.assembly = async () => ({
      ok: true,
      value: makeAssembly([
        { path: '@mount/.', content: 'root-mount', metadata: '1' },
        { path: '@mount/components', content: 'ext-mount', metadata: committed ? '128' : '127' },
        { path: '@mount/components/oldDir/nestedExt', content: 'nested-mount', metadata: '5' },
        ...(committed ? [] : [
          { path: 'components/oldDir', content: '', metadata: 'deleted-dir' },
          { path: 'components/oldDir/nestedExt/file.ts', content: '', metadata: 'deleted-in-nested' },
        ]),
      ]),
    })
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    committed = true
    expect(await new PreparationStep(h.deps, new FinishState(h.deps)).advanceReceipt('worker', mount, ['oldDir'], ['oldDir'])).toBe(false)
  })
  it('advances a receipt across untouched copied descendants committed recursively with a moved directory, and refuses non-copied or nested-mount changes', async () => {
    const h = await harness()
    const mount = join(h.root, 'components')
    type Node = { path: string; content: string; metadata: string; copied?: true }
    const makeAssembly = (nodes: Node[]) => ({
      format: 1 as const, incoming: [], nodes,
      content: SvnAssemblyReader.hash(nodes.filter((node) => node.content !== '').map(({ path, content }) => [path, content])),
      metadata: SvnAssemblyReader.hash(nodes.map(({ path, metadata }) => [path, metadata])),
    })
    let phase: 'before' | 'committed' | 'still-copied' = 'before'
    h.deps.svn.assembly = async () => ({
      ok: true,
      value: makeAssembly([
        { path: '@mount/.', content: 'root-mount', metadata: '1' },
        { path: '@mount/components', content: 'ext-mount', metadata: phase === 'before' ? '145' : '146' },
        { path: 'app.ts', content: 'app-bytes', metadata: 'modified' },
        { path: 'components/flowRuns', content: 'dir', metadata: phase === 'before' ? 'added-copied' : 'normal-146', ...phase === 'before' ? { copied: true as const } : {} },
        { path: 'components/flowRuns/common', content: 'dir', metadata: phase === 'before' ? 'normal-copied' : 'normal-146', ...phase === 'before' || phase === 'still-copied' ? { copied: true as const } : {} },
        { path: 'components/flowRuns/common/untouched.ts', content: 'same-bytes', metadata: phase === 'before' ? 'normal-copied' : 'normal-146', ...phase === 'before' ? { copied: true as const } : {} },
      ]),
    })
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    phase = 'committed'
    expect(await new PreparationStep(h.deps, new FinishState(h.deps)).advanceReceipt('worker', mount, ['flowRuns'], [])).toBe(true)
    expect(h.state().preparation?.checkedAt).toBeDefined()
    expect(h.state().wait).toBeUndefined()

    // A copied descendant that remained `copied: true` after commit is not accepted.
    phase = 'before'
    expect(await h.driver.start('worker', { choice: 'commit', requestedBy: 'window', refreshPreparation: true })).toMatchObject({ ok: true })
    phase = 'still-copied'
    expect(await new PreparationStep(h.deps, new FinishState(h.deps)).advanceReceipt('worker', mount, ['flowRuns'], [])).toBe(false)

    // A non-copied node under a copied directory whose metadata changed is refused.
    let beforeExtra = true
    h.deps.svn.assembly = async () => ({
      ok: true,
      value: makeAssembly([
        { path: '@mount/.', content: 'root-mount', metadata: '1' },
        { path: '@mount/components', content: 'ext-mount', metadata: beforeExtra ? '145' : '146' },
        { path: 'components/flowRuns', content: 'dir', metadata: beforeExtra ? 'added-copied' : 'normal-146', ...beforeExtra ? { copied: true as const } : {} },
        { path: 'components/flowRuns/extra.ts', content: 'extra-bytes', metadata: beforeExtra ? 'normal-145' : 'normal-146' },
      ]),
    })
    expect(await h.driver.start('worker', { choice: 'commit', requestedBy: 'window', refreshPreparation: true })).toMatchObject({ ok: true })
    beforeExtra = false
    expect(await new PreparationStep(h.deps, new FinishState(h.deps)).advanceReceipt('worker', mount, ['flowRuns'], [])).toBe(false)

    // A copied node inside a nested external mount under a copied directory is refused.
    let beforeNested = true
    h.deps.svn.assembly = async () => ({
      ok: true,
      value: makeAssembly([
        { path: '@mount/.', content: 'root-mount', metadata: '1' },
        { path: '@mount/components', content: 'ext-mount', metadata: beforeNested ? '145' : '146' },
        { path: '@mount/components/flowRuns/nestedExt', content: 'nested-mount', metadata: '5' },
        { path: 'components/flowRuns', content: 'dir', metadata: beforeNested ? 'added-copied' : 'normal-146', ...beforeNested ? { copied: true as const } : {} },
        { path: 'components/flowRuns/nestedExt/file.ts', content: 'nested-bytes', metadata: beforeNested ? 'copied-nested' : 'normal-nested', ...beforeNested ? { copied: true as const } : {} },
      ]),
    })
    expect(await h.driver.start('worker', { choice: 'commit', requestedBy: 'window', refreshPreparation: true })).toMatchObject({ ok: true })
    beforeNested = false
    expect(await new PreparationStep(h.deps, new FinishState(h.deps)).advanceReceipt('worker', mount, ['flowRuns'], [])).toBe(false)
  })
  it('records the step limit on an overdue declared check without auto-stopping, extends on Keep waiting, and stops on Stop check (D20)', async () => {
    const h = await harness()
    let now = 1_000
    h.deps.now = () => now
    h.setChecks([{ key: 'hang', scriptId: 'checks', name: 'lint', commands: [{ cwd: h.root, command: 'hang' }] }])
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    const runId = h.state().execution!.runId!
    h.deps.stopRun = vi.fn(async () => true)
    h.deps.awaitExit = vi.fn(async () => true)
    await h.logs.write('worker', runId, 'check was running')

    now += 20 * 60_000
    await h.driver.drive('worker')
    expect(h.deps.stopRun).not.toHaveBeenCalled()
    expect(h.state().execution?.limit).toMatchObject({ role: 'check', runId, reachedAt: now })
    expect(h.events).not.toContain('commit')

    // Keep waiting moves keptUntil by one period and clears reachedAt.
    expect(await h.driver.start('worker', { choice: 'commit', keepWaiting: true, requestedBy: 'window' })).toMatchObject({ ok: true })
    expect(h.state().execution?.limit?.reachedAt).toBeUndefined()
    expect(h.state().execution?.limit?.keptUntil).toBe(now + 20 * 60_000)

    // Stop check stops the run and moves to checks-failed without publishing.
    now += 20 * 60_000
    await h.driver.drive('worker')
    expect(h.state().execution?.limit?.reachedAt).toBe(now)
    expect(await h.driver.start('worker', { choice: 'commit', stopStep: 'check', requestedBy: 'window' })).toMatchObject({ ok: true })
    expect(h.deps.stopRun).toHaveBeenCalledWith(runId)
    expect(h.deps.awaitExit).toHaveBeenCalledWith(runId)
    expect(h.state().wait?.kind).toBe('checks-failed')
    expect(h.state().checks?.passed).toBe(false)
    expect(h.events).not.toContain('commit')
  })

  it('keeps the approved preparation while the person checks worker idle again', async () => {
    const h = await harness()
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    h.deps.idle = () => false
    await h.approve()
    const prepared = h.state().preparation
    const approved = h.state().approvedAt
    expect(h.state().step).toBe('awaiting-idle')
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    expect(h.state().preparation).toEqual(prepared)
    expect(h.state().approvedAt).toBe(approved)
    expect(h.events.filter((event) => event === 'sync')).toHaveLength(1)
    h.deps.idle = () => true
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    expect(h.state().phase).toBe('landed')
    expect(h.events.filter((event) => event === 'commit')).toHaveLength(1)
  })

  it('names what holds a busy worker and publishes only on the person confirmation (UA1-J13-1)', async () => {
    const h = await harness()
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    h.deps.idle = () => false
    await h.approve()
    expect(h.state()).toMatchObject({ step: 'awaiting-idle', awaitingIdleReason: 'the worker is working' })
    expect(await h.driver.start('worker', { choice: 'commit', requestedBy: 'cli', confirmWorking: true })).toMatchObject({ ok: false, code: 'person-only' })
    expect(h.state().busyConfirmedFor).toBeUndefined()
    expect(h.events).not.toContain('commit')
    expect(await h.driver.start('worker', { choice: 'commit', requestedBy: 'window', confirmWorking: true })).toMatchObject({ ok: true })
    expect(h.state().phase).toBe('landed')
    expect(h.events.filter((event) => event === 'commit')).toHaveLength(1)
  })

  it.each(['keep', 'discard'] as const)('retains publication and main-update obligation after %s with blocked cleanup', async (choice) => {
    const h = await harness()
    h.deps.landedDue = vi.fn()
    const remove = h.deps.removal.remove
    h.deps.removal.remove = async () => ({ state: 'in-use', lines: ['dev server still running'] })
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    await h.approve()
    expect(h.state().wait?.kind).toBe('removal-blocked')
    h.deps.removal.remove = remove
    await h.driver.start('worker', { choice, requestedBy: 'window' })
    expect(h.records.get('worker')?.worktreeOutcome).toMatchObject({ result: 'committed', labelled: [{ revision: 2 }] })
    expect((await h.results.list({ sessionId: 'worker' }))[0]).toMatchObject({ result: 'committed', revisions: [{ revision: 2 }] })
    expect(h.deps.landedDue).toHaveBeenCalled()
    expect(h.events.filter((event) => event === 'commit')).toHaveLength(1)
  })

  it('resumes the removal of its aside on Try again after a failure past the rename, without the owner check or a second commit', async () => {
    const h = await harness()
    const aside = `${h.root}.deleting`
    h.deps.svn.present = async (path: string) => existsSync(path)
    h.deps.svn.ownerCheck = async (location) => existsSync(location.worktreePath)
      ? { ok: true, value: undefined } : { ok: false, code: 'refused', detail: `${location.worktreePath} is no SVN checkout` }
    let clock = 5_000
    h.deps.now = () => clock
    const remove = h.deps.removal.remove
    const attempts: string[] = []
    const startedAt: (number | undefined)[] = []
    h.deps.removal.remove = vi.fn(async (...args: Parameters<typeof remove>) => {
      attempts.push(args[1].worktreePath)
      startedAt.push(h.state().execution?.removalAt)
      if (attempts.length > 1) { await rm(aside, { recursive: true, force: true }); return remove(...args) }
      await rename(h.root, aside)
      return { state: 'undeleted' as const, lines: [`ERROR: ${h.root}.deleting is left half deleted`] }
    })
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    await h.approve()
    expect(h.state().wait?.kind).toBe('removal-blocked')
    expect(h.state().step).toBe('removing')
    clock = 9_000

    expect(await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })).toMatchObject({ ok: true })

    expect(attempts).toEqual([h.root, h.root])
    expect(startedAt).toEqual([5_000, 9_000])
    expect(existsSync(aside)).toBe(false)
    expect(h.state().phase).toBe('landed')
    expect(h.events.filter((event) => event === 'commit')).toHaveLength(1)
  })

  it('publishes an approval that keeps the worktree, updates the main copy and leaves the worktree and its worker for more work', async () => {
    const h = await harness()
    const spent = vi.fn()
    h.deps.proposalsSpent = spent
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    expect(await h.driver.start('worker', { choice: 'commit', requestedBy: 'window', selection: [join(h.root, 'a.txt')], message: '[App] Fix file',
      messageSource: 'person-local', reviewVersion: h.state().version, keepWorktree: true })).toMatchObject({ ok: true })

    expect(h.state()).toMatchObject({ phase: 'kept', step: undefined, wait: undefined, execution: { ending: 'keep' } })
    expect(h.state().removalPermit).toBeUndefined()
    expect(h.events.filter((event) => event === 'commit')).toHaveLength(1)
    expect(h.events).not.toContain('stop')
    expect(h.events).not.toContain('remove')
    const record = h.records.get('worker')!
    expect(record.worktree).toBeDefined()
    expect(record.life).not.toBe('ended')
    expect(record.worktreeOutcome).toMatchObject({ result: 'committed', worktree: 'kept' })
    expect((await h.results.list({ sessionId: 'worker' }))[0]).toMatchObject({ result: 'committed', removal: 'kept', message: '[App] Fix file' })
    expect(spent).toHaveBeenCalledWith('worker', { proven: true,
      roots: expect.arrayContaining([{ scopeRoot: h.root, revisions: [expect.stringMatching(/^\d+$/)] }]) })
    await vi.waitFor(() => expect(h.deps.update.startUpdate).toHaveBeenCalledWith('worker', record.worktree!.repositoryRoot, 'window', false))

    // More work in the kept worktree is a new Finish, which removes it as usual.
    const kept = h.state().actionId
    h.setDirty(['a.txt'])
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    expect(h.state().actionId).not.toBe(kept)
    expect(h.state().execution?.ending).toBeUndefined()
    await h.approve()
    expect(h.state().phase).toBe('landed')
    expect(h.events.filter((event) => event === 'commit')).toHaveLength(2)
    expect(h.events).toContain('remove')
  })

  it('publishes an approval with ending continue through the remove path and starts the main-copy UPDATE', async () => {
    const h = await harness()
    await h.records.update('worker', (record) => ({ ...record, kind: 'agent', agent: { agentId: 'claude', launchMode: 'new', nativeSessionId: 'conv-1', nativeSessionIdSource: 'claude-statusline' } }))
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    expect(await h.driver.start('worker', { choice: 'commit', requestedBy: 'window', selection: [join(h.root, 'a.txt')], message: '[App] Fix file',
      messageSource: 'person-local', reviewVersion: h.state().version, ending: 'continue' })).toMatchObject({ ok: true })

    expect(h.state()).toMatchObject({ phase: 'landed', step: undefined, wait: undefined, execution: { ending: 'continue' } })
    expect(h.events.filter((event) => event === 'commit')).toHaveLength(1)
    expect(h.events).toContain('stop')
    expect(h.events).toContain('remove')
    const record = h.records.get('worker')!
    expect(record.worktree).toBeUndefined()
    expect(record.retiredWorktree).toBeDefined()
    await vi.waitFor(() => expect(h.deps.update.startUpdate).toHaveBeenCalledWith('worker', record.retiredWorktree!.ownerDir, 'window', false))
  })

  it('keeps ending continue across a restart between approval and disposing', async () => {
    const h = await harness()
    await h.records.update('worker', (record) => ({ ...record, kind: 'agent', agent: { agentId: 'claude', launchMode: 'new', nativeSessionId: 'conv-1', nativeSessionIdSource: 'claude-statusline' } }))
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    let workerIdle = false
    h.deps.idle = () => workerIdle
    h.deps.busyReason = () => workerIdle ? null : 'working'
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window', selection: [join(h.root, 'a.txt')], message: '[App] Fix file',
      messageSource: 'person-local', reviewVersion: h.state().version, ending: 'continue' })
    expect(h.state()).toMatchObject({ step: 'awaiting-idle', execution: { ending: 'continue' } })

    const reloaded = await h.reload()
    expect(reloaded.get('worker')?.worktreeLifecycle?.execution?.ending).toBe('continue')
    workerIdle = true
    const afterRestart = new FinishDriver({ ...h.deps, records: reloaded })
    await afterRestart.drive('worker')
    expect(reloaded.get('worker')?.worktreeLifecycle).toMatchObject({ phase: 'landed', execution: { ending: 'continue' } })
    expect(h.events).toContain('remove')
  })

  it('updates the main copy when Windows refuses the removal, and not a second time once the removal goes (J8)', async () => {
    const h = await harness()
    const remove = h.deps.removal.remove
    h.deps.removal.remove = vi.fn(async () => ({ state: 'in-use' as const, lines: ['REMOVAL BLOCKED (EPERM)'] }))
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    await h.approve()
    expect(h.state()).toMatchObject({ phase: 'waiting', step: 'removing', wait: { kind: 'removal-blocked' } })
    const mainCopy = h.records.get('worker')!.worktree!.repositoryRoot
    await vi.waitFor(() => expect(h.deps.update.startUpdate).toHaveBeenCalledWith('worker', mainCopy, 'window', false))
    // That UPDATE proved the landing into the result the blocked removal wrote.
    await h.results.mainUpdated(mainCopy, { revision: 2, by: 'person', at: Date.now() }, async () => ({ holds: true }))

    h.deps.removal.remove = remove
    expect(await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })).toMatchObject({ ok: true })
    expect(h.state().phase).toBe('landed')
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(h.deps.update.startUpdate).toHaveBeenCalledTimes(1)
    expect(h.events.filter((event) => event === 'commit')).toHaveLength(1)
  })

  it('goes on removing and records the result while the UPDATE a blocked removal started waits for a press (J8)', async () => {
    const h = await harness()
    const remove = h.deps.removal.remove
    h.deps.removal.remove = vi.fn(async () => ({ state: 'in-use' as const, lines: ['REMOVAL BLOCKED (EPERM)'] }))
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    await h.approve()
    await vi.waitFor(() => expect(h.deps.update.startUpdate).toHaveBeenCalledTimes(1))
    const mainCopy = h.records.get('worker')!.worktree!.repositoryRoot
    await h.records.update('worker', (record) => ({ ...record, svnAction: { kind: 'update-main', actionId: 'update', stage: 'fixing', root: mainCopy,
      checks: [], checkCursor: 0, rootCursor: 0, rounds: { incoming: 0, outOfDate: 0, lock: 0 }, evidence: [], requestedBy: 'window', startedAt: 1,
      needs: { kind: 'conflict', reason: 'a.txt is in conflict', at: 1 } } }))

    h.deps.removal.remove = remove
    expect(await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })).toMatchObject({ ok: true })

    expect(h.state().phase).toBe('landed')
    expect(h.records.get('worker')?.retiredWorktree).toBeDefined()
    expect(h.records.get('worker')?.svnAction).toMatchObject({ kind: 'update-main', needs: { kind: 'conflict' } })
    expect(h.deps.update.startUpdate).toHaveBeenCalledTimes(1)
  })

  it('tries a refused removal again by itself, keeps the wait and its first time, and tells the caller once (I67)', async () => {
    const h = await harness()
    let clock = 100_000
    h.deps.now = () => clock
    const remove = h.deps.removal.remove
    h.deps.removal.remove = vi.fn(async () => ({ state: 'in-use' as const, lines: [`REMOVAL BLOCKED (EPERM) at ${clock}`] }))
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    await h.approve()
    const first = h.state().wait!
    expect(first).toMatchObject({ kind: 'removal-blocked', at: 100_000 })
    const told = vi.mocked(h.deps.handoffs.notifyCaller).mock.calls.length

    clock = 200_000
    await h.driver.retryRemoval('worker')
    expect(h.state()).toMatchObject({ phase: 'waiting', step: 'removing', wait: { kind: 'removal-blocked', at: 100_000, reason: 'REMOVAL BLOCKED (EPERM) at 200000' } })
    expect(h.state().execution?.removalAt).toBe(200_000)
    expect(h.deps.handoffs.notifyCaller).toHaveBeenCalledTimes(told)
    expect((await h.results.list({ sessionId: 'worker' }))[0]).toMatchObject({ result: 'committed', removal: 'pending' })

    clock = 300_000
    h.deps.removal.remove = remove
    await h.driver.retryRemoval('worker')
    await h.driver.settled('worker')
    expect(h.state()).toMatchObject({ phase: 'landed', wait: undefined })
    expect(h.records.get('worker')?.retiredWorktree).toBeDefined()
    expect((await h.results.list({ sessionId: 'worker' }))[0]).toMatchObject({ result: 'committed', removal: 'removed' })
    expect(h.events.filter((event) => event === 'commit')).toHaveLength(1)
  })

  // A worker whose work landed elsewhere asks for Discard; only the person's Discard removes its changes.
  it('records an agent Discard of a dirty worktree as a request and discards on the press of the person', async () => {
    const h = await harness()
    h.setDirty(['a.txt'])
    expect(await h.driver.start('worker', { choice: 'discard', requestedBy: 'cli', reason: 'Landed in r9 from session 041' })).toMatchObject({ ok: true })
    expect(h.state()).toMatchObject({ phase: 'waiting', step: undefined, wait: { kind: 'discard-requested', reason: 'Landed in r9 from session 041' } })
    expect(h.state().execution).toBeUndefined()
    expect(h.deps.removal.remove).not.toHaveBeenCalled()
    expect(await h.driver.start('worker', { choice: 'discard', requestedBy: 'window' })).toMatchObject({ ok: true })
    await h.driver.settled('worker')
    expect(h.state().phase).toBe('removed')
    expect((await h.results.list({ sessionId: 'worker' }))[0]).toMatchObject({ action: 'discard', result: 'discarded' })
  })

  it('refuses Discard after a commit and finishes blocked removal by itself, as run 098 needed (I67, D17)', async () => {
    const h = await harness()
    const remove = h.deps.removal.remove
    h.deps.removal.remove = vi.fn(async () => ({ state: 'in-use' as const, lines: ['REMOVAL BLOCKED (EPERM)'] }))
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    await h.approve()
    expect(await h.driver.start('worker', { choice: 'discard', requestedBy: 'window' })).toMatchObject({ ok: false, code: 'published' })
    expect(h.state()).toMatchObject({ phase: 'waiting', step: 'removing', purpose: 'finish', wait: { kind: 'removal-blocked' } })
    h.deps.removal.remove = remove
    await h.driver.retryRemoval('worker')
    await h.driver.settled('worker')
    expect(h.state().phase).toBe('landed')
    expect((await h.results.list({ sessionId: 'worker' }))[0]).toMatchObject({ action: 'finish', result: 'committed', removal: 'removed' })
  })

  it('does not try the removal again while a helper still works inside the worktree (I67)', async () => {
    const h = await harness()
    h.deps.removal.remove = vi.fn(async () => ({ state: 'in-use' as const, lines: ['REMOVAL BLOCKED (EPERM)'] }))
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    await h.approve()
    await h.records.put({ sessionId: 'solve', kind: 'agent', title: 'Solve', binding: null, life: 'live', createdAt: 2, agent: { agentId: 'claude', launchMode: 'new' },
      directory: { mode: 'adHoc', path: h.root }, parent: { sessionId: 'worker', kind: 'worker' } })
    const attempts = vi.mocked(h.deps.removal.remove).mock.calls.length
    await h.driver.retryRemoval('worker')
    expect(h.deps.removal.remove).toHaveBeenCalledTimes(attempts)
    expect(h.records.get('solve')?.life).toBe('live')
  })

  it('counts a retry another client refused through the lease, so the next one waits for the pace (I67)', async () => {
    const h = await harness()
    let clock = 100_000
    h.deps.now = () => clock
    h.deps.removal.remove = vi.fn(async () => ({ state: 'in-use' as const, lines: ['REMOVAL BLOCKED (EPERM)'] }))
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    await h.approve()
    const attempts = vi.mocked(h.deps.removal.remove).mock.calls.length
    const within = h.deps.commands.lease.within
    h.deps.commands.lease.within = async () => { throw new WorktreeLeaseHeld('Another owner is using this working copy') }
    clock = 500_000
    await h.driver.retryRemoval('worker')
    h.deps.commands.lease.within = within
    expect(h.deps.removal.remove).toHaveBeenCalledTimes(attempts)
    expect(h.state().execution?.removalAt).toBe(500_000)
    expect(h.failures).toEqual(expect.arrayContaining([expect.stringContaining('the worktree removal was not tried again: Another owner')]))
    const record = h.records.get('worker')!
    expect(BlockedRemovalRetry.due(record, h.records.list(), 500_001, 400_000)).toBe(false)
  })

  it('starts one automatic UPDATE however often the landing asks during one drive, and re-checks it when the drive ends (J8)', async () => {
    const h = await harness()
    h.deps.removal.remove = vi.fn(async () => ({ state: 'in-use' as const, lines: ['REMOVAL BLOCKED (EPERM)'] }))
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    await h.approve()
    await vi.waitFor(() => expect(h.deps.update.startUpdate).toHaveBeenCalledTimes(1))
    vi.mocked(h.deps.update.startUpdate).mockClear()
    const landing = h.driver as unknown as { updateAfterLanding(sessionId: string): void }

    const held = async (during: () => Promise<void>): Promise<void> => {
      let open!: () => void
      const gate = new Promise<void>((resolve) => { open = resolve })
      h.deps.removal.remove = vi.fn(async () => { await gate; return { state: 'in-use' as const, lines: ['REMOVAL BLOCKED (EPERM)'] } })
      const retry = h.driver.retryRemoval('worker')
      await vi.waitFor(() => expect(h.deps.removal.remove).toHaveBeenCalled())
      await during()
      open()
      await retry
      await h.driver.settled('worker')
      await new Promise((resolve) => setTimeout(resolve, 20))
    }

    await held(async () => { landing.updateAfterLanding('worker'); landing.updateAfterLanding('worker') })
    expect(h.deps.update.startUpdate).toHaveBeenCalledTimes(1)
    expect(h.failures.filter((line) => line.includes('did not start'))).toEqual([])

    vi.mocked(h.deps.update.startUpdate).mockClear()
    await held(async () => {
      landing.updateAfterLanding('worker')
      // The UPDATE recorded what it proved while the drive still ran.
      await h.results.mainUpdated(h.records.get('worker')!.worktree!.repositoryRoot, { revision: 2, by: 'person', at: 1 }, async () => ({ holds: true }))
    })
    expect(h.deps.update.startUpdate).not.toHaveBeenCalled()
  })

  it('shows listed holders on a blocked removal, refuses non-person stop requests, and stops only the clicked PIDs before retrying', async () => {
    const h = await harness()
    const remove = h.deps.removal.remove
    const listed = [
      { pid: 4100, name: 'electron.exe', startedAt: 1_765_739_112_000, reasons: ['executable' as const, 'command-line' as const] },
      { pid: 4101, name: 'node.exe', startedAt: 1_765_739_113_000, reasons: ['command-line' as const] },
    ]
    h.deps.removal.remove = vi.fn(async () => ({
      state: 'in-use' as const,
      lines: ['REMOVAL BLOCKED (EBUSY)', 'PROCESS: electron.exe (PID 4100, started 2025-12-14 19:05:12 UTC) - executable inside, command line names the worktree'],
      holders: listed,
    }))
    const stopHolders = vi.fn(async () => ({ stopped: [4100], skipped: [], failed: [] }))
    h.deps.removal.stopHolders = stopHolders

    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    await h.approve()

    expect(h.state()).toMatchObject({ phase: 'waiting', step: 'removing', wait: { kind: 'removal-blocked' } })
    expect(h.state().execution?.removalHolders).toEqual(listed)
    const workflow = SessionWorkflows.of(h.records.get('worker')!, () => null)!
    const step = workflow.rounds.flatMap((round) => round.steps).find((entry) => entry.state === 'waits')
    expect(step?.body).toEqual({ kind: 'holders', processes: listed })
    expect(workflow.actions[0]).toMatchObject({
      id: 'stop-holders',
      label: 'Stop electron.exe and 1 more and remove',
      primary: true,
      stopHolders: [{ pid: 4100, startedAt: 1_765_739_112_000 }, { pid: 4101, startedAt: 1_765_739_113_000 }],
    })

    // CLI / agent caller cannot trigger holder stopping.
    expect(await h.driver.start('worker', {
      choice: 'commit', requestedBy: 'cli', stopHolders: [{ pid: 4100, startedAt: 1_765_739_112_000 }],
    })).toMatchObject({ ok: false, code: 'person-only' })
    expect(stopHolders).not.toHaveBeenCalled()

    // Unlisted PID (e.g. a process started after the list was shown) is refused/not stopped.
    expect(await h.driver.start('worker', {
      choice: 'commit', requestedBy: 'window', stopHolders: [{ pid: 9999, startedAt: 1_765_739_999_000 }],
    })).toMatchObject({ ok: false, code: 'review-stale' })
    expect(stopHolders).not.toHaveBeenCalled()

    // Person click stops ONLY the exact clicked PIDs that match the listed holders, then retries removal.
    h.deps.removal.remove = remove
    expect(await h.driver.start('worker', {
      choice: 'commit', requestedBy: 'window', stopHolders: [{ pid: 4100, startedAt: 1_765_739_112_000 }],
    })).toMatchObject({ ok: true })
    expect(stopHolders).toHaveBeenCalledWith('worker', h.root, [{ pid: 4100, startedAt: 1_765_739_112_000 }])
    expect(h.state().phase).toBe('landed')
    expect(h.state().execution?.removalHolders).toBeUndefined()
  })

})
