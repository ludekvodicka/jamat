import { describe, expect, it, vi } from 'vitest'

import type { SessionInfo, SessionsSnapshot } from '../../../lib-orchestrator/sessionManager/sessionManagerApi.types'
import type { AgentTaskState } from '../../../lib-orchestrator/agentTasks/agentTasksApi.types'
import { AgentTaskAttentionSource } from './agentTaskAttentionSource'
import { CommitAttentionSource } from './commitAttentionSource'
import { MergeAttentionSource } from './mergeAttentionSource'
import { RemoteInboundSessions } from './remoteInboundSessions'
import { SessionWaitAttentionSource } from './sessionWaitAttentionSource'
import { SessionAttention } from './sessionAttention'
import type { TabPanelOwner } from '../../../lib-orchestrator/shared/tabRequestPort.types'

function sessionOf(overrides: Partial<SessionInfo> & { sessionId: string }): SessionInfo {
  return {
    kind: 'agent',
    title: overrides.sessionId,
    titleParts: { number: null, name: overrides.sessionId },
    tabTitle: `App · ${overrides.sessionId}`,
    directory: { mode: 'adHoc', path: 'Q:/app' },
    project: { kind: 'none' },
    life: 'live',
    activity: 'idle',
    admits: [],
    ...overrides,
  }
}

describe('app-orchestrator/app/attention sources', () => {
  it('CommitAttentionSource reads non-workflow local drafts for active reconciled sessions and projected remote reviews, skipping Finish and orphaned reviews', async () => {
    const showLocal = vi.fn(async () => 'panel-s1')
    const showProjected = vi.fn(async () => 'panel-remote')
    let reconciled = false
    const source = new CommitAttentionSource({
      commits: {
        openSessions: () => ({
          revision: 1,
          sessionIds: ['s1', 's2', 's-gone'],
          reviews: [
            { draftId: 'd1', sessionId: 's1', vcs: 'svn', scopeRoot: 'Q:/app', workflow: false },
            { draftId: 'd2', sessionId: 's2', vcs: 'svn', scopeRoot: 'Q:/wt', workflow: true },
            { draftId: 'd-gone', sessionId: 's-gone', vcs: 'svn', scopeRoot: 'Q:/deleted', workflow: false },
          ],
        }),
      },
      snapshot: () => ({
        reconciled,
        sessions: [
          { sessionId: 's1', tabTitle: 'App · 001' },
          { sessionId: 's2', tabTitle: 'App · 002' },
        ],
      }),
      projected: () => [
        { id: 'remote:r1', sessionId: 'rs1', panelId: 'panel-remote', title: 'Peer · 001' },
        { id: 'remote:closed', sessionId: 'rs2', panelId: null, title: 'Peer · closed' },
      ],
      tabs: {
        panelsOfSession: (sessionId) => sessionId === 's1'
          ? [{ windowId: 'main', panel: { panelId: 'panel-s1', key: 'terminal', title: 's1', sessionId: 's1', active: false, params: {} } }]
          : [],
      },
      showLocal,
      showProjected,
    })

    // Before local sessions reconcile, only projected remote reviews are read.
    expect(source.read().map((item) => item.key)).toEqual(['commit:remote:r1'])

    reconciled = true
    const items = source.read()
    expect(items.map(({ key, kind, sessionId, panelId, title, remote }) => ({ key, kind, sessionId, panelId, title, remote }))).toEqual([
      { key: 'commit:d1', kind: 'commit-review', sessionId: 's1', panelId: 'panel-s1', title: 'App · 001', remote: undefined },
      { key: 'commit:remote:r1', kind: 'commit-review', sessionId: 'rs1', panelId: 'panel-remote', title: 'Peer · 001', remote: true },
    ])
    expect(await items[0]!.show()).toBe('panel-s1')
    expect(showLocal).toHaveBeenCalledWith(expect.objectContaining({ draftId: 'd1' }), 'App · 001')
    expect(await items[1]!.show()).toBe('panel-remote')
    expect(showProjected).toHaveBeenCalledWith('remote:r1')
  })

  it('MergeAttentionSource reads SVN Finish/Update/Merger waits, Git merge conflicts/failures, and open waiting workflow actions', async () => {
    const openWorkflow = vi.fn(async (id: string) => `wf:${id}`)
    const showSession = vi.fn(async (id: string) => `sess:${id}`)
    const sessions: SessionInfo[] = [
      sessionOf({
        sessionId: 's-svn',
        svnAction: { kind: 'finish', stage: 'reviewing', needs: 'Review changes', needsKind: null, review: null },
      }),
      sessionOf({
        sessionId: 's-merger-parent',
        svnAction: { kind: 'finish', stage: 'merging', needs: null, needsKind: null, review: null, mergerRunId: 's-merger-run' },
      }),
      sessionOf({
        sessionId: 's-merger-run',
        activity: 'waiting',
        script: { parentId: 's-merger-parent', scriptId: 'svn-merge', phase: 'after' },
      }),
      sessionOf({
        sessionId: 's-git-conflict',
        merge: { phase: 'resolving', resolveSessionId: 's-git-resolver', startedAt: 1 },
      }),
      sessionOf({
        sessionId: 's-git-resolver',
        script: { parentId: 's-git-conflict', scriptId: 'merge-resolve', phase: 'after' },
      }),
      sessionOf({
        sessionId: 's-git-failed',
        merge: { phase: 'main-merging', failure: 'Merge refused', startedAt: 1 },
      }),
      sessionOf({
        sessionId: 's-idle',
      }),
      sessionOf({
        sessionId: 's-awaiting-idle',
        svnAction: { kind: 'finish', stage: 'committing', needs: null, needsKind: null, review: null },
        actions: {
          sections: [{
            kind: 'finish', workflowId: 'a1', title: 'Finish', badge: 'Waiting for the worker to become idle',
            summary: 'The worker is not idle: the worker is working.', open: true,
            rounds: [{ title: 'Finish', steps: [{ key: '1:committing', title: 'Commit', detail: 'The worker is not idle: the worker is working.', state: 'running', startedAt: 1, endedAt: null, target: { kind: 'none' } }] }],
            actions: [],
          }],
        },
      }),
      sessionOf({
        sessionId: 's-worker-busy',
        svnAction: { kind: 'finish', stage: 'updating', needs: 'Waiting for an idle worker: the worker is working.', needsKind: 'worker-busy', review: null },
        worktreeView: { version: 2, phase: 'waiting', step: 'syncing', outOfDate: 0, conflicts: 0,
          wait: { kind: 'worker-busy', at: 10, reason: 'Waiting for an idle worker: the worker is working.' }, summary: 'The worker is not idle' },
        actions: {
          sections: [{
            kind: 'finish', workflowId: 'a2', title: 'Finish', badge: 'The worker is not idle',
            summary: 'Waiting for an idle worker: the worker is working.', open: true,
            rounds: [{ title: 'Finish', steps: [{ key: '1:updating', title: 'svn update', detail: 'Waiting for an idle worker: the worker is working.', state: 'running', startedAt: 1, endedAt: null, target: { kind: 'none' } }] }],
            actions: [],
          }],
        },
      }),
    ]
    let reconciled = false
    const source = new MergeAttentionSource({
      snapshot: (): Pick<SessionsSnapshot, 'reconciled' | 'sessions'> => ({ reconciled, sessions }),
      tabs: { panelsOfSession: () => [] },
      openWorkflow,
      showSession,
    })

    expect(source.read()).toEqual([])
    reconciled = true
    const items = source.read()
    expect(items.map((item) => ({ kind: item.kind, sessionId: item.sessionId }))).toEqual([
      { kind: 'merge-wait', sessionId: 's-svn' },
      { kind: 'merge-wait', sessionId: 's-merger-run' },
      { kind: 'merge-wait', sessionId: 's-git-resolver' },
      { kind: 'merge-wait', sessionId: 's-git-failed' },
    ])
    expect(await items[0]!.show()).toBe('wf:s-svn')
    expect(await items[1]!.show()).toBe('sess:s-merger-run')
    expect(await items[2]!.show()).toBe('sess:s-git-resolver')
    expect(await items[3]!.show()).toBe('sess:s-git-failed')
  })

  it('SessionWaitAttentionSource reads setup approvals and live non-script waiting agents only', async () => {
    const openWorkflow = vi.fn(async (id: string) => `wf:${id}`)
    const showSession = vi.fn(async (id: string) => `sess:${id}`)
    const sessions: SessionInfo[] = [
      sessionOf({ sessionId: 's-setup', life: 'ended', awaitsSetupApproval: true }),
      sessionOf({ sessionId: 's-waiting', life: 'live', activity: 'waiting' }),
      sessionOf({ sessionId: 's-idle', life: 'live', activity: 'idle' }),
      sessionOf({ sessionId: 's-working', life: 'live', activity: 'working' }),
      sessionOf({ sessionId: 's-ended-waiting', life: 'ended', activity: 'waiting' }),
      sessionOf({ sessionId: 's-shell', kind: 'shell', life: 'live', activity: null }),
      sessionOf({
        sessionId: 's-script-waiting',
        life: 'live',
        activity: 'waiting',
        script: { parentId: 's-setup', scriptId: 'svn-merge', phase: 'after' },
      }),
    ]
    const source = new SessionWaitAttentionSource({
      snapshot: () => ({ reconciled: true, sessions }),
      tabs: { panelsOfSession: () => [] },
      openWorkflow,
      showSession,
    })

    const items = source.read()
    expect(items.map((item) => ({ key: item.key, kind: item.kind, sessionId: item.sessionId }))).toEqual([
      { key: 'setup:s-setup', kind: 'setup-approval', sessionId: 's-setup' },
      { key: 'agent-waiting:s-waiting', kind: 'agent-waiting', sessionId: 's-waiting' },
    ])
    expect(await items[0]!.show()).toBe('wf:s-setup')
    expect(await items[1]!.show()).toBe('sess:s-waiting')
  })

  it('SessionWaitAttentionSource emits wake-blocked for foreign-draft and not-live when not working, skips dialog, and suppresses working', async () => {
    const showSession = vi.fn(async (sessionId: string) => `sess:${sessionId}`)
    const sessions: SessionInfo[] = [
      sessionOf({
        sessionId: 's-draft',
        activity: 'idle',
        blockedNotifies: [{ id: 'b1', reason: 'foreign-draft', text: 'wake', since: 1, deferredAt: 2, hasDraft: true }],
      }),
      sessionOf({
        sessionId: 's-not-live',
        activity: null,
        blockedNotifies: [{ id: 'b2', reason: 'not-live', text: 'wake', since: 1, deferredAt: 2, hasDraft: false }],
      }),
      sessionOf({
        sessionId: 's-dialog',
        activity: 'idle',
        blockedNotifies: [{ id: 'b3', reason: 'dialog', text: 'wake', since: 1, deferredAt: 2, hasDraft: false }],
      }),
      sessionOf({
        sessionId: 's-working',
        activity: 'working',
        blockedNotifies: [{ id: 'b4', reason: 'foreign-draft', text: 'wake', since: 1, deferredAt: 2, hasDraft: true }],
      }),
    ]
    const source = new SessionWaitAttentionSource({
      snapshot: () => ({ reconciled: true, sessions }),
      tabs: { panelsOfSession: () => [] },
      openWorkflow: async () => null,
      showSession,
    })

    const items = source.read()
    expect(items.map((item) => ({ key: item.key, kind: item.kind, sessionId: item.sessionId }))).toEqual([
      { key: 'wake-blocked:s-draft', kind: 'wake-blocked', sessionId: 's-draft' },
      { key: 'wake-blocked:s-not-live', kind: 'wake-blocked', sessionId: 's-not-live' },
    ])
    expect(await items[0]!.show()).toBe('sess:s-draft')
    expect(await items[1]!.show()).toBe('sess:s-not-live')
  })

  it('AgentTaskAttentionSource raises one item per agent task waiting on the person, gone once it runs again', async () => {
    const tasks = [
      { taskId: 't-wait', title: 'Resolve merge feature', parentSessionId: 's1' as string | null, state: 'waiting-person' as AgentTaskState },
      { taskId: 't-bg', title: 'Ticket triage', parentSessionId: null as string | null, state: 'waiting-person' as AgentTaskState },
      { taskId: 't-run', title: 'Triage', parentSessionId: 's1' as string | null, state: 'running' as AgentTaskState },
    ]
    const open = vi.fn(async (taskId: string) => `pane:${taskId}`)
    const source = new AgentTaskAttentionSource({
      tasks: () => tasks,
      snapshot: () => ({ sessions: [sessionOf({ sessionId: 's1' })] }),
      tabs: { panelsOfSession: (sessionId) => sessionId === 's1' ? [{ windowId: 'main', panel: { panelId: 'panel-s1', key: 'terminal', title: 's1', sessionId: 's1', params: {} } } as TabPanelOwner] : [] },
      open,
    })
    const items = source.read()
    expect(items.map(({ key, kind, sessionId, panelId, title }) => ({ key, kind, sessionId, panelId, title }))).toEqual([
      { key: 'agent-task:t-wait', kind: 'agent-waiting', sessionId: 's1', panelId: 'panel-s1', title: 'App · s1 · Resolve merge feature' },
    ])
    expect(await items[0]!.show()).toBe('pane:t-wait')
    expect(open).toHaveBeenCalledWith('t-wait')
    tasks[0]!.state = 'running'
    expect(source.read()).toEqual([])
  })

  it('MergeAttentionSource leaves a Git merge to its live resolver task, and raises it again once the task ended', () => {
    const resolver = { kind: 'git-merge-resolver' as const, parentSessionId: 's-git', endedAt: null as number | null }
    const source = new MergeAttentionSource({
      snapshot: () => ({ reconciled: true, sessions: [sessionOf({ sessionId: 's-git', merge: { phase: 'resolving', startedAt: 1 } })] }),
      tabs: { panelsOfSession: () => [] },
      openWorkflow: async () => null,
      showSession: async () => null,
      agentTasks: () => [resolver, { kind: 'svn-merger', parentSessionId: 's-git', endedAt: null }],
    })
    expect(source.read()).toEqual([])
    resolver.endedAt = 5
    expect(source.read().map((item) => item.key)).toEqual(['merge:s-git:git:resolving:'])
  })
})

describe('app-orchestrator/app/attention/sessionAttention', () => {
  it('tells the queue the panels of a live agent session whose turn starts from a settled prompt', () => {
    let sessions: SessionInfo[] = [sessionOf({ sessionId: 's1' }), sessionOf({ sessionId: 's2', kind: 'shell' })]
    const turnStarted = vi.fn()
    const attention = new SessionAttention(
      () => ({ reconciled: true, sessions }) as unknown as SessionsSnapshot,
      { seen: () => {} },
      { seen: () => {} },
      { refresh: () => {}, turnStarted },
      { panelsOfSession: (sessionId) => [{ windowId: 'main', panel: { panelId: `panel-${sessionId}` } as TabPanelOwner['panel'] }] },
      () => {},
    )
    attention.seen()
    expect(turnStarted).not.toHaveBeenCalled()

    sessions = [sessionOf({ sessionId: 's1', activity: 'working' }), sessionOf({ sessionId: 's2', kind: 'shell', activity: 'working' })]
    attention.seen()
    expect(turnStarted).toHaveBeenCalledExactlyOnceWith(['panel-s1'])

    attention.seen()
    expect(turnStarted).toHaveBeenCalledTimes(1)
  })
})

describe('app-orchestrator/app/attention/remoteInboundSessions', () => {
  it('collects activeSessionIds across inbound peers and includes their script runs (mergers and merge resolvers)', () => {
    const sessions: SessionInfo[] = [
      sessionOf({ sessionId: 's1' }),
      sessionOf({ sessionId: 's2' }),
      sessionOf({ sessionId: 's3' }),
      sessionOf({ sessionId: 's1-merger', script: { parentId: 's1', scriptId: 'svn-merge', phase: 'after' } }),
      sessionOf({ sessionId: 's2-resolver', script: { parentId: 's2', scriptId: 'merge-resolve', phase: 'after' } }),
      sessionOf({ sessionId: 's3-script', script: { parentId: 's3', scriptId: 'svn-merge', phase: 'after' } }),
    ]

    expect([...RemoteInboundSessions.of([], sessions)]).toEqual([])
    const attached = RemoteInboundSessions.of(
      [{ activeSessionIds: ['s1'] }, { activeSessionIds: ['s2'] }],
      sessions,
    )
    expect([...attached].sort()).toEqual(['s1', 's1-merger', 's2', 's2-resolver'])
  })
})
