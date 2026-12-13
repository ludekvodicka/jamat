import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { CommitActionHandler } from '../../../lib-orchestrator/versioning/commitActions'
import { CommitActionsRunner } from './commitActionsRunner'

const roots: string[] = []
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }) })

const action = (id: string, kind = 'test.kind') => ({ action: { id, kind, title: `Act ${id}`, payload: { id } }, checked: true })

async function runnerOf(run: CommitActionHandler['run'] = async () => ({ ok: true })) {
  const root = await mkdtemp(join(tmpdir(), 'jamat-commit-actions-'))
  roots.push(root)
  const file = join(root, 'commit-actions.json')
  const changed = vi.fn()
  const handler = { kind: 'test.kind', validate: vi.fn(() => null), run: vi.fn(run) }
  const runner = new CommitActionsRunner(file, { report: vi.fn(), changed, now: () => 1_000 })
  runner.register(handler)
  return { runner, handler, file, changed }
}

describe('CommitActionsRunner', () => {
  it('saves running before the handler is called, and reads a run Jamat lost as failed', async () => {
    let seen: unknown = null
    const fixture = await runnerOf(async () => {
      seen = new CommitActionsRunner(fixture.file, { report: vi.fn() }).runs('s1')[0].actions[0]
      return { ok: true }
    })
    fixture.runner.committed({ sessionId: 's1', root: 'C:/repo', revisions: ['1234'], proven: true }, [action('a')])
    await fixture.runner.settled()
    expect(seen).toMatchObject({ state: 'failed', detail: expect.stringContaining('retry') })
    expect(fixture.handler.run).toHaveBeenCalledWith({ id: 'a' }, { root: 'C:/repo', revisions: ['1234'] }, expect.any(AbortSignal))
  })

  it('records an action of a kind no handler runs as unknown kind, and refuses it at validation', async () => {
    const { runner } = await runnerOf()
    expect(runner.validate([action('x', 'nobody.kind').action])).toEqual({ ok: false, detail: 'unknown commit action kind nobody.kind' })
    runner.committed({ sessionId: 's1', root: 'C:/repo', revisions: ['5'], proven: true }, [action('x', 'nobody.kind')])
    await runner.settled()
    expect(runner.runs('s1')[0].actions[0].state).toBe('unknown-kind')
  })

  it('never runs an unchecked action and runs a proven commit only once', async () => {
    const { runner, handler, changed } = await runnerOf()
    runner.committed({ sessionId: 's1', root: 'C:/repo', revisions: ['7'], proven: true }, [action('a'), { ...action('b'), checked: false }])
    runner.committed({ sessionId: 's1', root: 'C:/repo', revisions: ['7'], proven: true }, [action('a')])
    await runner.settled()
    expect(handler.run).toHaveBeenCalledOnce()
    expect(runner.runs('s1')).toHaveLength(1)
    expect(runner.runs('s1')[0].actions.map((entry) => entry.id)).toEqual(['a'])
    expect(changed).toHaveBeenCalled()
  })

  it('skips a commit without a revision and answers a handler that throws as failed', async () => {
    const { runner } = await runnerOf(async () => { throw new Error('boom') })
    runner.committed({ sessionId: 's1', root: 'C:/repo', revisions: [], proven: true }, [action('a')])
    expect(runner.runs('s1')[0].actions[0]).toMatchObject({ state: 'skipped', detail: 'commit not proven' })
    expect(runner.retry(runner.runs('s1')[0].runId, 'a')).toEqual({ ok: true })
    await runner.settled()
    expect(runner.runs('s1')[0].actions[0]).toMatchObject({ state: 'failed', detail: 'boom' })
    expect(runner.retry('missing', 'a')).toEqual({ ok: false, detail: 'The commit action is no longer recorded' })
  })

  it('defers an action when scope.defer is set, reroots it onto the main copy, and runs it later with Finish revisions', async () => {
    const { runner, handler } = await runnerOf()
    runner.committed({ sessionId: 's1', root: 'C:/repo/.worktrees/wt-1', revisions: ['42', '43'], proven: true, defer: 'waiting for test confirmation' }, [action('close')])
    await runner.settled()
    expect(handler.run).not.toHaveBeenCalled()
    expect(runner.runs('s1')).toEqual([expect.objectContaining({
      root: 'C:/repo/.worktrees/wt-1',
      revisions: ['42', '43'],
      actions: [expect.objectContaining({ id: 'close', state: 'skipped', detail: 'waiting for test confirmation' })],
    })])
    expect(runner.reroot('s1', 'C:/repo/.worktrees/wt-1', 'C:/repo')).toBe(1)
    expect(runner.reroot('s1', 'C:/repo/.worktrees/wt-1', 'C:/repo')).toBe(0)
    const [run] = runner.runs('s1', 'C:/repo')
    expect(run.root).toBe('C:/repo')
    expect(runner.retry(run.runId, 'close')).toEqual({ ok: true })
    await runner.settled()
    expect(handler.run).toHaveBeenCalledExactlyOnceWith({ id: 'close' }, { root: 'C:/repo', revisions: ['42', '43'] }, expect.any(AbortSignal))
    expect(runner.runs('s1', 'C:/repo')[0].actions[0].state).toBe('done')
  })
})

describe('CommitActionsRunner choices', () => {
  it('resolves the checked choices once before the run, keeps them for Retry, and passes none to a handler without choices', async () => {
    const { runner, file } = await runnerOf()
    const run = vi.fn(async (): Promise<{ ok: true } | { ok: false; detail: string }> => ({ ok: false, detail: 'exit 2' }))
    const choices = vi.fn(async () => [{ id: 'U1', label: 'U1', checked: true }, { id: 'U2', label: 'U2', checked: true }, { id: 'U3', label: 'U3', checked: false }])
    runner.register({ kind: 'apply.kind', validate: () => null, choices, run })
    const apply = { action: { id: 'apply', kind: 'apply.kind', title: 'Apply items', payload: {} }, checked: true, choices: { U1: false, U3: true } }
    expect(await runner.choicesOf(apply)).toEqual([{ id: 'U1', label: 'U1', checked: false }, { id: 'U2', label: 'U2', checked: true },
      { id: 'U3', label: 'U3', checked: true }])
    expect(await runner.choicesOf(action('plain'))).toBeUndefined()
    runner.committed({ sessionId: 's', root: 'C:/repo', revisions: ['7'], proven: true }, [action('plain'), apply])
    await runner.settled()
    expect(run).toHaveBeenCalledWith({}, { root: 'C:/repo', revisions: ['7'], chosen: ['U2', 'U3'] }, expect.any(AbortSignal))
    choices.mockResolvedValue([{ id: 'U9', label: 'U9', checked: true }])
    const reopened = new CommitActionsRunner(file, { report: vi.fn(), now: () => 1_000 })
    reopened.register({ kind: 'test.kind', validate: () => null, run: async () => ({ ok: true }) })
    reopened.register({ kind: 'apply.kind', validate: () => null, choices, run })
    const failed = reopened.runs('s')[0]!
    expect(failed.actions.map((entry) => entry.state)).toEqual(['done', 'failed'])
    expect([reopened.unsettled('s'), reopened.unsettled('other')]).toEqual([true, false])
    run.mockResolvedValue({ ok: true })
    expect(reopened.retry(failed.runId, 'apply')).toEqual({ ok: true })
    await reopened.settled()
    expect(run).toHaveBeenLastCalledWith({}, { root: 'C:/repo', revisions: ['7'], chosen: ['U2', 'U3'] }, expect.any(AbortSignal))
    expect(reopened.runs('s')[0]!.actions.map((entry) => entry.state)).toEqual(['done', 'done'])
    expect(reopened.unsettled('s')).toBe(false)
  })

  it('stores skipped detail from a handler, treats skipped as settled, and allows retry to done', async () => {
    let applied = false
    const { runner } = await runnerOf(async () => applied ? { ok: true, detail: 'closed' } : { ok: true, skipped: true, detail: 'left open: U2 not applied' })
    runner.committed({ sessionId: 's1', root: 'C:/repo', revisions: ['10'], proven: true }, [action('ticket-close:ai/Plugins#21')])
    await runner.settled()
    expect(runner.runs('s1')[0]!.actions[0]).toMatchObject({ state: 'skipped', detail: 'left open: U2 not applied' })
    expect(runner.unsettled('s1')).toBe(false)

    applied = true
    expect(runner.retry(runner.runs('s1')[0]!.runId, 'ticket-close:ai/Plugins#21')).toEqual({ ok: true })
    await runner.settled()
    expect(runner.runs('s1')[0]!.actions[0]).toMatchObject({ state: 'done', detail: 'closed' })
  })
})
