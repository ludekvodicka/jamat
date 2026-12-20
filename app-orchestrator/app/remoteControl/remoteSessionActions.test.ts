import { WorktreeWords } from '../../../lib-orchestrator/worktrees/worktreeViews'
import { describe, expect, it, vi } from 'vitest'
import type { SessionsSnapshot } from '../../../lib-orchestrator/sessionManager/sessionManagerApi.types'
import type { RemoteControlAnswer } from '../../../lib-orchestrator/remoteControl/remoteControlApi.types'
import { RemoteSessionActions } from './remoteSessionActions'

const view = { peerId: 'peer', viewId: 'view', viewerId: 'viewer', epoch: 'epoch', sessionId: 'session' }
const request = { revision: 7, workflowId: 'workflow', actionId: 'keep', agreement: {} }
function fixture() {
  const snapshot = { revision: 7, sessions: [{ sessionId: 'session', actions: { sections: [{ workflowId: 'workflow', actions: [
    { id: 'keep' }, { id: 'finish-again', requiresCommit: true }, { id: 'update-main', confirmLive: ['source-session'] },
    { id: 'remove-row', label: 'Remove row', primary: false, confirm: 'Remove?' },
  ] }] } }] } as unknown as SessionsSnapshot
  WorktreeWords.decorate(snapshot.sessions[0])
  const execute = vi.fn(async () => ({ ok: true, value: {} }) as RemoteControlAnswer)
  return { owner: new RemoteSessionActions(() => snapshot, { execute }, () => false), snapshot, execute }
}

describe('source-owned session actions', () => {
  it('routes an admitted view to the existing owner with derived human context', async () => {
    const f = fixture()
    expect(await f.owner.press(view, request, 'op')).toEqual({ ok: true, value: null })
    expect(f.execute).toHaveBeenCalledWith(expect.objectContaining({ operation: 'sessions.finishWorktree', body: { session: { kind: 'sessionId', sessionId: 'session' }, choice: 'keep' } }),
      expect.objectContaining({ callerKind: 'window', allowedOperations: ['sessions.finishWorktree'] }))
  })
  it('refuses stale, foreign and unclaimed commit actions before any owner call', async () => {
    const f = fixture()
    for (const changed of [{ ...request, revision: 6 }, { ...request, workflowId: 'other' }, { ...request, actionId: 'discard' }, { ...request, actionId: 'finish-again' }])
      expect(await f.owner.press(view, changed, 'op')).toMatchObject({ ok: false })
    expect(f.execute).not.toHaveBeenCalled()
  })
  it('takes live-session confirmations from the current source action', async () => {
    const f = fixture()
    await f.owner.press(view, { ...request, actionId: 'update-main' }, 'op')
    expect(f.execute).toHaveBeenCalledWith(expect.objectContaining({ operation: 'sessions.updateMain', body: { session: { kind: 'sessionId', sessionId: 'session' }, confirmLive: ['source-session'] } }), expect.anything())
    await f.owner.press(view, { ...request, actionId: 'remove-row' }, 'rm')
    expect(f.execute).toHaveBeenLastCalledWith(expect.objectContaining({ operation: 'sessions.remove', body: { session: { kind: 'sessionId', sessionId: 'session' } } }), expect.objectContaining({ allowedOperations: ['sessions.remove'] }))
    f.snapshot.revision++
    expect(await f.owner.press(view, { ...request, actionId: 'update-main' }, 'next')).toMatchObject({ ok: false })
    expect(f.execute).toHaveBeenCalledTimes(2)
  })

  it('binds clearing and conflict choices to the source revision and currently offered path options', async () => {
    const f = fixture()
    const conflict = { path: 'file', state: 'person', options: [{ id: 'keep-mine' }] }
    f.snapshot.sessions[0].svnAction = { conflicts: { entries: [conflict], more: 0 } } as never
    expect(await f.owner.press(view, { kind: 'clear-history', revision: 6 }, 'old')).toMatchObject({ ok: false })
    const resolve = { kind: 'resolve-conflict' as const, revision: 7, path: 'file', option: 'keep-mine' as const, confirm: true as const }
    expect(await f.owner.press(view, { ...resolve, path: 'other' }, 'foreign')).toMatchObject({ ok: false })
    expect(await f.owner.press(view, { ...resolve, option: 'union' }, 'unoffered')).toMatchObject({ ok: false })
    expect(f.execute).not.toHaveBeenCalled()
    await f.owner.press(view, resolve, 'resolve')
    expect(f.execute).toHaveBeenLastCalledWith(expect.objectContaining({ operation: 'sessions.resolveConflict',
      body: { session: { kind: 'sessionId', sessionId: 'session' }, path: 'file', option: 'keep-mine', confirm: true } }), expect.objectContaining({ callerKind: 'window' }))
    conflict.state = 'settled'
    expect(await f.owner.press(view, resolve, 'settled')).toMatchObject({ ok: false })
    await f.owner.press(view, { kind: 'clear-history', revision: 7 }, 'clear')
    expect(f.execute).toHaveBeenLastCalledWith(expect.objectContaining({ operation: 'sessions.clearActions',
      body: { session: { kind: 'sessionId', sessionId: 'session' } } }), expect.anything())
  })

  // V27: Stop agent of a resolver task cancels the task; `sessions.finalize` knows no task (D8).
  it('cancels an agent task on Stop agent, and finalizes a run a session holds', async () => {
    const snapshot = { revision: 7, sessions: [{ sessionId: 'session', actions: { sections: [{ workflowId: 'workflow', actions: [
      { id: 'stop-agent', label: 'Stop agent', primary: false, runId: 'task-1' },
      { id: 'stop-run', label: 'Stop', primary: false, runId: 'run-1' },
    ] }] } }, { sessionId: 'run-1' }] } as unknown as SessionsSnapshot
    WorktreeWords.decorate(snapshot.sessions[0])
    const execute = vi.fn(async () => ({ ok: true, value: {} }) as RemoteControlAnswer)
    const tasks = new Set(['task-1', 'run-1'])
    const owner = new RemoteSessionActions(() => snapshot, { execute }, (runId) => tasks.has(runId))
    expect(await owner.press(view, { ...request, actionId: 'stop-agent' }, 'op-stop')).toEqual({ ok: true, value: null })
    expect(execute).toHaveBeenLastCalledWith(expect.objectContaining({ operation: 'agentTasks.cancel', body: { taskId: 'task-1' } }),
      expect.objectContaining({ callerKind: 'window', allowedOperations: ['agentTasks.cancel'] }))
    tasks.delete('task-1')
    await owner.press(view, { ...request, actionId: 'stop-agent' }, 'op-stop-2')
    expect(execute).toHaveBeenLastCalledWith(expect.objectContaining({ operation: 'sessions.finalize',
      body: { session: { kind: 'sessionId', sessionId: 'task-1' }, expect: 'stop' } }), expect.anything())
    // A session holding the id is read first, even where a task has it too (a hand-off terminal).
    const handedOff = { ...snapshot, sessions: [{ ...snapshot.sessions[0], actions: { sections: [{ workflowId: 'workflow', actions: [
      { id: 'stop-agent', label: 'Stop agent', primary: false, runId: 'run-1' }] }] } }, snapshot.sessions[1]] } as unknown as SessionsSnapshot
    WorktreeWords.decorate(handedOff.sessions[0])
    const handed = new RemoteSessionActions(() => handedOff, { execute }, (runId) => tasks.has(runId))
    await handed.press(view, { ...request, actionId: 'stop-agent' }, 'op-stop-3')
    expect(execute).toHaveBeenLastCalledWith(expect.objectContaining({ operation: 'sessions.finalize',
      body: { session: { kind: 'sessionId', sessionId: 'run-1' }, expect: 'stop' } }), expect.anything())
  })

  it('refuses local-only action IDs and localOnly card presses from peers, while admitting valid card presses (D14, U15)', async () => {
    const snapshot = { revision: 7, sessions: [{ sessionId: 'session', actions: { sections: [{
      workflowId: 'workflow',
      actions: [
        { id: 'open-in-vscode', label: 'Open in VS Code', primary: false },
        { id: 'solve-with-agent', label: 'Fix with helper', primary: true },
        { id: 'keep', label: 'Keep worktree', primary: false },
      ],
      card: {
        state: 'checks-failed',
        who: 'you',
        title: 'Checks failed',
        happened: 'lint failed',
        why: 'checks must pass',
        primary: { id: 'finish-again', label: 'Run checks again', primary: true },
        alternatives: [{ id: 'open-folder', label: 'Open folder', primary: false, localOnly: true }],
        more: [],
        chip: { who: 'you', state: 'checks failed', primary: 'Run checks again' },
      },
    }] } }] } as unknown as SessionsSnapshot
    WorktreeWords.decorate(snapshot.sessions[0])
    const execute = vi.fn(async () => ({ ok: true, value: {} }) as RemoteControlAnswer)
    const owner = new RemoteSessionActions(() => snapshot, { execute }, () => false)
    const stateCardsView = { ...view, stateCards: true as const }

    for (const actionId of ['open-in-vscode', 'open-folder', 'open-worker', 'show-saved-copies', 'solve-with-agent', 'resolve-in-editor']) {
      expect(await owner.press(stateCardsView, { ...request, actionId }, `op-${actionId}`))
        .toMatchObject({ ok: false, error: { code: 'unavailable' } })
    }
    expect(execute).not.toHaveBeenCalled()

    expect(await owner.press(stateCardsView, { ...request, actionId: 'finish-again' }, 'op-card-ok'))
      .toEqual({ ok: true, value: null })
    expect(execute).toHaveBeenCalledWith(expect.objectContaining({
      operation: 'sessions.finishWorktree',
      body: { session: { kind: 'sessionId', sessionId: 'session' }, choice: 'commit' },
    }), expect.anything())
  })
})
