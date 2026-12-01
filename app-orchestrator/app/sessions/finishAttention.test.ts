import { describe, expect, it } from 'vitest'

import type { SessionInfo, SessionSvnActionInfo, SessionWorkflowInfo } from '../../../lib-orchestrator/sessionManager/sessionManagerApi.types'
import { FinishAttention, type FinishAttentionNotice } from './finishAttention'

describe('app-client-ui/app/sessions/finishAttention', () => {
  const session = (sessionId: string, extra: Partial<SessionInfo> = {}): SessionInfo => ({
    sessionId, kind: 'agent', title: `${sessionId} title`, tabTitle: sessionId, life: 'ended', activity: null, admits: [],
    directory: { mode: 'default' }, ...extra,
  } as SessionInfo)
  const action = (extra: Partial<SessionSvnActionInfo>): SessionSvnActionInfo => ({
    kind: 'finish', stage: 'fixing', needs: null, needsKind: null, review: null, ...extra,
  })
  const workflow = (waitingKey: string): SessionWorkflowInfo => ({
    kind: 'finish', workflowId: 'a1', title: 'Finish', badge: 'conflicts need you', summary: 'Waits for you: 2 conflicts need you', open: true,
    rounds: [{ title: 'Finish', steps: [{ key: waitingKey, title: 'Check the conflicts', detail: '', state: 'waits', startedAt: 1, endedAt: 2,
      target: { kind: 'conflicts' } }] }],
    actions: [],
  })
  const waiting = (reason: string, key = '1:fixing'): SessionInfo => session('s1', {
    svnAction: action({ needs: reason, needsKind: 'conflict', summary: '2 conflicts need you' }), workflow: workflow(key),
  })
  const attention = (): { shown: FinishAttentionNotice[]; it: FinishAttention } => {
    const shown: FinishAttentionNotice[] = []
    return { shown, it: new FinishAttention({ show: (notice) => shown.push(notice) }) }
  }
  const snapshot = (sessions: SessionInfo[], reconciled = true) => ({ reconciled, sessions })

  it('shows nothing for a wait the first reconciled snapshot holds, and one notice for a new wait', () => {
    const { shown, it: told } = attention()
    told.seen(snapshot([waiting('2 conflicts need you')], false))
    told.seen(snapshot([waiting('2 conflicts need you')]))
    expect(shown).toEqual([])

    told.seen(snapshot([waiting('2 conflicts need you'), session('s2', { svnAction: action({ needs: 'the check tests failed', needsKind: 'check-failed' }) })]))
    expect(shown).toEqual([{ sessionId: 's2', key: 'needs:check-failed::the check tests failed', title: 'Finish waits: s2 title', body: 'the check tests failed' }])
  })

  it('shows the same wait once, not for a reason a settlement rewrote, and again for a new wait after Check again', () => {
    const { shown, it: told } = attention()
    told.seen(snapshot([]))
    told.seen(snapshot([waiting('2 conflicts need you')]))
    told.seen(snapshot([waiting('2 conflicts need you')]))
    told.seen(snapshot([waiting('2 conflicts: you fixed 1, 1 needs you')]))
    expect(shown).toEqual([{ sessionId: 's1', key: 'needs:conflict:a1:1:fixing', title: 'Finish waits: s1 title', body: '2 conflicts need you' }])
    expect(told.waits('s1', 'needs:conflict:a1:1:fixing')).toBe(true)

    told.seen(snapshot([waiting('1 conflict needs you', '1:fixing#2')]))
    expect(shown).toHaveLength(2)
    expect(told.waits('s1', 'needs:conflict:a1:1:fixing')).toBe(false)
    told.seen(snapshot([]))
    expect(told.waits('s1', 'needs:conflict:a1:1:fixing#2')).toBe(false)
  })

  it('says when the merger waits for an answer, from the activity of its run', () => {
    const { shown, it: told } = attention()
    const merging = (activity: SessionInfo['activity']) => [
      session('s1', { svnAction: action({ stage: 'merging', mergerRunId: 'm1' }) }),
      session('m1', { activity }),
    ]
    told.seen(snapshot(merging('working')))
    told.seen(snapshot(merging('waiting')))
    expect(shown).toEqual([{ sessionId: 's1', key: 'merger:m1', title: 'The merger of s1 title waits for you', body: 'It asks for an answer in its tab.' }])
    told.seen(snapshot(merging('working')))
    told.seen(snapshot(merging('waiting')))
    expect(shown).toHaveLength(2)
  })

  it('notifies once per authoritative review wait even when the review version changes', () => {
    const { shown, it: told } = attention()
    told.seen(snapshot([]))
    const view = { version: 7, phase: 'waiting' as const, step: 'reviewing' as const, outOfDate: 0, conflicts: 0,
      wait: { kind: 'waiting-for-review' as const, at: 1234, reason: 'Open Session actions' }, summary: 'Waiting for review' }
    told.seen(snapshot([session('s1', { worktreeView: view })]))
    told.seen(snapshot([session('s1', { worktreeView: { ...view, version: 8 } })]))
    expect(shown).toEqual([{ sessionId: 's1', key: 'lifecycle:waiting-for-review:1234', title: 'Finish waits: s1 title', body: 'Open Session actions' }])
  })

  it('notifies once when a main-copy UPDATE waits on a conflict, lock or failure, and clears when settled (D5)', () => {
    const { shown, it: told } = attention()
    told.seen(snapshot([]))
    const updateWorkflow = (key = '1:conflicts'): SessionWorkflowInfo => ({
      ...workflow(key), kind: 'update-main', workflowId: 'u1', title: 'UPDATE',
    })
    const conflict = session('s1', {
      svnAction: action({ kind: 'update-main', stage: 'fixing', needs: '2 conflicts need you', needsKind: 'conflict', summary: '2 conflicts in main copy' }),
      workflow: updateWorkflow('1:conflicts'),
    })
    told.seen(snapshot([conflict]))
    told.seen(snapshot([conflict]))
    // A settlement that rewrites needs inside the same waiting step shows no second notice.
    told.seen(snapshot([session('s1', {
      svnAction: action({ kind: 'update-main', stage: 'fixing', needs: '1 conflict needs you', needsKind: 'conflict', summary: '1 conflict in main copy' }),
      workflow: updateWorkflow('1:conflicts'),
    })]))
    expect(shown).toEqual([{ sessionId: 's1', key: 'needs:conflict:u1:1:conflicts', title: 'Update waits: s1 title', body: '2 conflicts in main copy' }])
    expect(told.waits('s1', 'needs:conflict:u1:1:conflicts')).toBe(true)

    // Settling the UPDATE removes its key and waits() answers false.
    told.seen(snapshot([session('s1', { svnAction: action({ kind: 'update-main', stage: 'updating', needs: null, needsKind: null }) })]))
    expect(told.waits('s1', 'needs:conflict:u1:1:conflicts')).toBe(false)

    // locked and svn-failed each show one notice, and Discard keeps its own title.
    told.seen(snapshot([
      session('s2', { svnAction: action({ kind: 'update-main', stage: 'updating', needs: 'working copy locked', needsKind: 'locked' }) }),
      session('s3', { svnAction: action({ kind: 'update-main', stage: 'updating', needs: 'svn update failed', needsKind: 'svn-failed', summary: 'r900 failed' }) }),
      session('s4', { svnAction: action({ kind: 'discard', stage: 'removing', needs: 'file in use', needsKind: 'svn-failed' }) }),
    ]))
    expect(shown.slice(1)).toEqual([
      { sessionId: 's2', key: 'needs:locked::working copy locked', title: 'Update waits: s2 title', body: 'working copy locked' },
      { sessionId: 's3', key: 'needs:svn-failed::svn update failed', title: 'Update waits: s3 title', body: 'r900 failed' },
      { sessionId: 's4', key: 'needs:svn-failed::file in use', title: 'Discard waits: s4 title', body: 'file in use' },
    ])
  })

  it('tells nothing for a running action, worker-busy idle wait, or either passive UPDATE offer shape (D5)', () => {
    const { shown, it: told } = attention()
    told.seen(snapshot([]))
    told.seen(snapshot([
      session('s1', { svnAction: action({ kind: 'update-main', stage: 'updating', needs: null, needsKind: null }) }),
      session('s2', { svnAction: action({ kind: 'finish', stage: 'main-update', needs: null, needsKind: null }) }),
      session('s3', { svnAction: action({ kind: 'update-main', stage: 'main-update', needs: null, needsKind: null }) }),
      session('s4', { svnAction: action({ stage: 'updating', needs: null, needsKind: null }) }),
      session('s5', {
        svnAction: action({ stage: 'updating', needs: 'Waiting for an idle worker: the worker is working.', needsKind: 'worker-busy' }),
        worktreeView: { version: 3, phase: 'waiting', step: 'syncing', outOfDate: 0, conflicts: 0,
          wait: { kind: 'worker-busy', at: 50, reason: 'Waiting for an idle worker: the worker is working.' }, summary: 'The worker is not idle' },
      }),
      session('s6', { svnAction: action({ stage: 'updating', needs: 'Waiting for an idle worker: the worker is working.', needsKind: 'worker-busy' }) }),
    ]))
    expect(shown).toEqual([])
  })

  it('tells the UPDATE wait rather than a removal-blocked lifecycle wait beside it (D5)', () => {
    const { shown, it: told } = attention()
    told.seen(snapshot([]))
    told.seen(snapshot([session('s1', {
      svnAction: action({ kind: 'update-main', stage: 'updating', needs: 'working copy locked', needsKind: 'locked', summary: 'Main copy is locked' }),
      worktreeView: { version: 5, phase: 'waiting', step: 'removing', outOfDate: 0, conflicts: 0,
        wait: { kind: 'removal-blocked', at: 99, reason: 'Worktree folder is in use' }, summary: 'Removal blocked' },
    })]))
    expect(shown).toEqual([{ sessionId: 's1', key: 'needs:locked::working copy locked', title: 'Update waits: s1 title', body: 'Main copy is locked' }])
  })
})
