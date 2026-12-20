import { describe, expect, it } from 'vitest'

import type { SessionRecord } from '../records/sessionRecord.types'
import type { SessionScriptRunInfo } from '../sessionManagerApi.types'
import { SessionWorkflows } from './sessionWorkflows'

describe('Session actions sections', () => {
  it('keeps completed setup before a waiting Finish and preserves the current workflow', () => {
    const record: SessionRecord = {
      sessionId: 's1', title: 'Work', kind: 'agent', directory: { mode: 'adHoc', path: 'Q:/Work' },
      life: 'ended', binding: null, createdAt: 0,
      scriptRuns: [{ runId: 'checkout', phase: 'before', scriptId: 'svn', name: 'checkout', title: 'Checkout',
        commands: [], startedAt: 1, endedAt: 2, outcome: 'succeeded', log: { state: 'saved', bytes: 1, truncated: false } }],
      svnAction: { kind: 'finish', actionId: 'a1', stage: 'updating', root: 'Q:/Work', checks: [], checkCursor: 0,
        rootCursor: 0, rounds: { incoming: 0, outOfDate: 0, lock: 0 }, evidence: [], requestedBy: 'window', startedAt: 3,
        needs: { kind: 'conflict', reason: 'Resolve the conflict', at: 4 } },
    }
    const sections = SessionWorkflows.sectionsOf(record, () => null)
    expect(sections.map((section) => section.kind)).toEqual(['before', 'finish'])
    expect(sections[0]).toMatchObject({ open: false, rounds: [{ steps: [{ state: 'done', target: { kind: 'run', runId: 'checkout' } }] }] })
    expect(sections[1]).toEqual(SessionWorkflows.of(record, () => null))
    expect(sections[1].open).toBe(true)
  })
  // A worker lost outside a Finish had no section: the person saw only "exit 1" and no choice (UA1-J14R-1).
  it('shows a worker lost outside a Finish as an open section with the person\'s choices', () => {
    const record: SessionRecord = {
      sessionId: 's1', title: 'Work', kind: 'agent', directory: { mode: 'adHoc', path: 'Q:/Work' }, life: 'ended', binding: null, createdAt: 0,
      worktree: { kind: 'svn', worktreePath: 'Q:/Work/.worktrees/w', repositoryRoot: 'Q:/Work', branch: 'url', baseCommit: 'r1' },
      worktreeLifecycle: { version: 3, actionId: null, phase: 'waiting', wait: { kind: 'worker-lost', reason: 'The worker could not resume twice.', at: 9 },
        outOfDate: 0, journal: [], facts: { worker: { liveness: 'dead', resumeFailures: 2 } } },
    }
    const sections = SessionWorkflows.sectionsOf(record, () => null)
    expect(sections).toHaveLength(1)
    expect(sections[0]).toMatchObject({ kind: 'finish', open: true, badge: 'Worker needs to be resumed', summary: 'Waits for you: The worker could not resume twice.',
      rounds: [{ steps: [{ state: 'waits', detail: 'The worker could not resume twice.' }] }] })
    expect(sections[0].actions.map((action) => action.id)).toEqual(['resume-worker', 'open-in-vscode', 'keep', 'discard'])
    expect(SessionWorkflows.sectionsOf({ ...record, worktreeLifecycle: { ...record.worktreeLifecycle!, phase: 'active', wait: undefined } }, () => null)).toEqual([])
  })
  it('retains failed setup history for a kept worktree while an ordinary ended session expires', () => {
    const ended: SessionRecord = { sessionId: 'ordinary', kind: 'shell', title: 'Ended', directory: { mode: 'default' },
      life: 'ended', binding: null, createdAt: 1 }
    const setup: SessionRecord = { ...ended, sessionId: 'setup', pendingSetup: { setupSessionId: 'failed' },
      worktree: { worktreePath: 'C:/work/.worktrees/fix', repositoryRoot: 'C:/work', branch: 'jamat/fix', baseCommit: 'base' } }
    const run: SessionRecord = { ...ended, sessionId: 'failed', exitCode: 7,
      scriptOf: { sessionId: 'setup', phase: 'before', scriptId: 'setup', name: 'setup' } }
    expect(SessionWorkflows.endedHistoryOf([ended, setup, run])).toEqual(new Set(['ordinary', 'failed']))
    expect(SessionWorkflows.holdsWorktreeHistory(setup)).toBe(true)
    expect(SessionWorkflows.holdsWorktreeHistory(ended)).toBe(false)
  })

  it('retains journal-backed and kept-outcome history after the worktree pointer is gone', () => {
    const ended: SessionRecord = { sessionId: 'journal', kind: 'shell', title: 'Ended', directory: { mode: 'default' },
      life: 'ended', binding: null, createdAt: 1,
      worktreeLifecycle: { version: 1, actionId: 'finish', phase: 'landed', outOfDate: 0,
        journal: [{ stepId: 'commit', kind: 'commit', attempt: 1, startedAt: 1, endedAt: 2, outcome: 'ok', runId: 'commit' }],
        facts: { worker: { liveness: 'stopped', resumeFailures: 0 } } } }
    const kept: SessionRecord = { ...ended, sessionId: 'kept', worktreeLifecycle: undefined,
      worktreeOutcome: { result: 'failed', revisions: [], main: 'none', worktree: 'kept', lines: [], at: 2 } }
    expect(SessionWorkflows.endedHistoryOf([ended, kept])).toEqual(new Set())
  })

  it('adds no script section for requested runs regardless of outcome or row presence', () => {
    const record: SessionRecord = { sessionId: 's1', title: 'Work', kind: 'agent', directory: { mode: 'adHoc', path: 'Q:/Work' },
      life: 'live', binding: null, createdAt: 0,
      scriptRuns: (['stopped', 'failed'] as const).map((outcome) => ({ runId: outcome, phase: 'inner' as const, scriptId: 'requested' as const,
        name: 'validation', title: 'Worktree validation', commands: [], startedAt: 1, endedAt: 2, outcome,
        log: { state: 'saved' as const, bytes: 1, truncated: false } })) }
    expect(SessionWorkflows.sectionsOf(record, () => null)).toEqual([])
    const run = (runId: string, state: 'running' | 'failed' | 'lost' | 'succeeded', row: boolean): SessionScriptRunInfo => ({ runId, phase: 'inner',
      scriptId: 'requested', name: 'j10-requested', title: 'j10-requested', state, summary: state, startedAt: 5, endedAt: state === 'running' ? undefined : 6,
      commands: [], row, log: state === 'running' ? 'none' : 'saved' })
    expect(SessionWorkflows.sectionsOf(record, () => null, undefined, [
      run('r0', 'running', true), run('r1', 'failed', true), run('r2', 'lost', true), run('r3', 'succeeded', false),
    ])).toEqual([])
  })

  it('adds no section for a running requested run while listing running inner runs with Stop on Finish validation', () => {
    const execution = { root: 'Q:/app/.worktrees/001', checks: [], checkCursor: 0, rootCursor: 0, evidence: [], requestedBy: 'window' as const, startedAt: 3 }
    const record: SessionRecord = { sessionId: 's1', title: 'Work', kind: 'agent', directory: { mode: 'adHoc', path: 'Q:/app' },
      life: 'live', binding: null, createdAt: 0,
      worktreeLifecycle: { version: 1, actionId: 'f1', phase: 'waiting', step: 'reviewing', outOfDate: 0, journal: [], execution,
        facts: { worker: { liveness: 'alive', resumeFailures: 0 } },
        wait: { kind: 'waiting-for-review', reason: 'Ready for validation in Session actions', at: 4 } } }
    const run = (runId: string, scriptId: 'requested' | 'service', state: 'running' | 'stopped'): SessionScriptRunInfo => ({ runId, phase: 'inner', scriptId, name: runId,
      title: runId, state, summary: runId, startedAt: 5, commands: [], row: state === 'running', log: 'none' })
    const sections = SessionWorkflows.sectionsOf(record, () => null, undefined, [
      run('v1', 'requested', 'running'), run('v0', 'requested', 'stopped'), run('sv1', 'service', 'running'),
    ])
    expect(sections.filter((section) => section.kind === 'script')).toEqual([])
    expect(sections.find((section) => section.validation !== undefined)?.validation?.runs).toEqual([
      { runId: 'v1', title: 'v1', startedAt: 5, stop: { id: 'stop-run', label: 'Stop', primary: false, runId: 'v1' } },
      { runId: 'sv1', title: 'sv1', startedAt: 5, stop: { id: 'stop-run', label: 'Stop', primary: false, runId: 'sv1' } },
    ])
  })

  it('adds no script section for a running service, keeping the parent free of actions', () => {
    const record: SessionRecord = { sessionId: 's1', title: 'Work', kind: 'agent', directory: { mode: 'adHoc', path: 'Q:/app' },
      life: 'live', binding: null, createdAt: 0 }
    const service: SessionScriptRunInfo = { runId: 'sv1', phase: 'inner', scriptId: 'service', name: 'web',
      title: 'web', state: 'running', summary: 'web · running', startedAt: 5, commands: [], row: true, log: 'none' }
    expect(SessionWorkflows.sectionsOf(record, () => null, undefined, [service])).toEqual([])
  })

  it('offers Discard and a new preparation on the outcome of a kept worktree, and nothing once it is gone (UA1-J07-7)', () => {
    const execution = { root: 'Q:/app/.worktrees/002', checks: [], checkCursor: 0, rootCursor: 0, evidence: [], requestedBy: 'window' as const, startedAt: 3 }
    const record: SessionRecord = { sessionId: 's2', title: 'Work', kind: 'agent', directory: { mode: 'adHoc', path: 'Q:/app' },
      life: 'live', binding: null, createdAt: 0,
      worktree: { kind: 'svn', worktreePath: 'Q:/app/.worktrees/002', repositoryRoot: 'Q:/app', branch: '', baseCommit: '4' },
      worktreeLifecycle: { version: 3, actionId: 'f2', phase: 'kept', outOfDate: 0, journal: [], execution,
        facts: { worker: { liveness: 'alive', resumeFailures: 0 } },
        publication: { revisions: [{ repository: 'file:///repos/j07ea', revision: 4, label: 'receipt' }], verified: [], proofs: [], savedActions: [], remaining: ['src/config.json'] } },
      worktreeOutcome: { result: 'partial', revisions: ['file:///repos/j07ea:r4'], main: 'none', worktree: 'kept', lines: ['partial: Q:/app/.worktrees/002'], at: 10 } }
    const kept = SessionWorkflows.sectionsOf(record, () => null).find((section) => section.workflowId === 'ended:10')
    expect(kept?.actions.map((action) => action.id)).toEqual(['prepare-worktree', 'remove-worktree'])
    expect(kept?.actions[1].label).toBe('Remove worktree…')
    const removed: SessionRecord = { ...record, worktree: undefined, worktreeLifecycle: { ...record.worktreeLifecycle!, phase: 'removed' },
      worktreeOutcome: { ...record.worktreeOutcome!, worktree: 'removed', at: 20 } }
    expect(SessionWorkflows.sectionsOf(removed, () => null).find((section) => section.workflowId === 'ended:20')?.actions).toEqual([])
  })

  it('times a closed main-copy UPDATE offer from the offer, not from the Finish before it (UA1-J09-11)', () => {
    const offered = 1_240_000
    const pressed = offered + 31_000
    const record: SessionRecord = { sessionId: 's3', title: 'Work', kind: 'agent', directory: { mode: 'adHoc', path: 'Q:/app' },
      life: 'ended', binding: null, createdAt: 0,
      actionHistory: [{ key: 'f3:update-main', startedAt: offered, endedAt: pressed,
        source: { svnAction: { kind: 'finish', actionId: 'f3', stage: 'main-update', root: 'Q:/app/.worktrees/003', checks: [], checkCursor: 0,
          rootCursor: 0, rounds: { incoming: 0, outOfDate: 0, lock: 0 }, evidence: [], requestedBy: 'window', startedAt: 0 } } }] }
    const step = SessionWorkflows.sectionsOf(record, () => null).find((section) => section.workflowId === 'f3:update-main')
      ?.rounds.flatMap((round) => round.steps).find((row) => row.title === 'Update main copy')
    expect(step).toMatchObject({ startedAt: offered, endedAt: pressed })
  })

  it('orders sections of one start by their workflow id, and the others oldest first', () => {
    const entry = (key: string, startedAt: number): NonNullable<SessionRecord['actionHistory']>[number] => ({ key, startedAt, endedAt: startedAt + 10,
      source: { svnAction: { kind: 'finish', actionId: key, stage: 'main-update', root: 'Q:/app/.worktrees/003', checks: [], checkCursor: 0,
        rootCursor: 0, rounds: { incoming: 0, outOfDate: 0, lock: 0 }, evidence: [], requestedBy: 'window', startedAt } } })
    const history = [entry('f-b', 100), entry('f-a', 100), entry('f-c', 50)]
    for (const actionHistory of [history, [...history].reverse()]) {
      const record: SessionRecord = { sessionId: 's5', title: 'Work', kind: 'agent', directory: { mode: 'adHoc', path: 'Q:/app' },
        life: 'ended', binding: null, createdAt: 0, actionHistory }
      expect(SessionWorkflows.sectionsOf(record, () => null).map((section) => section.workflowId)).toEqual(['f-c', 'f-a', 'f-b'])
    }
  })

  it('offers Commit & merge and Discard last on a running SVN worktree before any Finish, and nowhere else', () => {
    const record: SessionRecord = { sessionId: 's4', title: 'Work', kind: 'agent', directory: { mode: 'adHoc', path: 'Q:/app' },
      life: 'live', binding: null, createdAt: 0,
      worktree: { kind: 'svn', worktreePath: 'Q:/app/.worktrees/004', repositoryRoot: 'Q:/app', branch: '', baseCommit: '4' },
      worktreeLifecycle: { version: 1, actionId: 'none', phase: 'active', outOfDate: 0, journal: [],
        facts: { worker: { liveness: 'alive', resumeFailures: 0 } } } }
    const choice = SessionWorkflows.sectionsOf(record, () => null).at(-1)
    expect(choice).toMatchObject({ kind: 'finish', workflowId: 'choose:s4', title: 'Finish of Work', open: false, rounds: [] })
    expect(choice?.actions.map((action) => [action.id, action.label, action.primary])).toEqual([
      ['prepare-worktree', 'Finish', true], ['discard', 'Discard worktree…', false]])
    expect(choice?.actions[1].confirm).toContain('Discard')
    expect(SessionWorkflows.choiceOf({ ...record, life: 'ended' })).toBeNull()
    expect(SessionWorkflows.choiceOf({ ...record, worktreeLifecycle: { ...record.worktreeLifecycle!, phase: 'kept' } })).toBeNull()
    // A ready sync leaves finishing/checking without an execution: no Finish was pressed, so the choice stays.
    const readySynced = { ...record, worktreeLifecycle: { ...record.worktreeLifecycle!, phase: 'finishing' as const, step: 'checking' as const,
      facts: { ...record.worktreeLifecycle!.facts, syncedAt: { revision: 4, at: 1, headMovedBy: 0 } } } }
    expect(SessionWorkflows.choiceOf(readySynced)?.workflowId).toBe('choose:s4')
    expect(SessionWorkflows.choiceOf({ ...readySynced, worktreeLifecycle: { ...readySynced.worktreeLifecycle, phase: 'waiting' as const,
      step: undefined, wait: { kind: 'svn-failed' as const, reason: 'svn failed', at: 2 } } })?.workflowId).toBe('choose:s4')
    expect(SessionWorkflows.choiceOf({ ...readySynced, worktreeLifecycle: { ...readySynced.worktreeLifecycle,
      execution: { root: 'Q:/app/.worktrees/004', checks: [], checkCursor: 0, rootCursor: 0, evidence: [], requestedBy: 'window', startedAt: 1 } } })).toBeNull()
    expect(SessionWorkflows.choiceOf({ ...record, worktree: { ...record.worktree!, kind: 'git' } })).toBeNull()
    expect(SessionWorkflows.choiceOf({ ...record, worktree: undefined })).toBeNull()
    const requested = SessionWorkflows.choiceOf({ ...record, worktreeLifecycle: { ...record.worktreeLifecycle!, phase: 'waiting',
      wait: { kind: 'discard-requested', reason: 'Landed in r9 from session 041', at: 3 } } })
    expect(requested).toMatchObject({ title: 'Discard of Work', badge: 'waits for you', open: true,
      summary: 'The worker asks to discard this worktree: Landed in r9 from session 041' })
    expect(requested?.actions.map((action) => [action.id, action.primary])).toEqual([['discard', true], ['prepare-worktree', false], ['keep', false]])
    expect(requested?.actions[0].confirm).toContain('Discard')
    expect(requested?.card?.state).toBe('discard-requested')
    expect(choice?.card?.state).toBe('live')
  })

  it('attaches continue-running and continue-failed cards to continuation sections', () => {
    const runningRecord: SessionRecord = {
      sessionId: 's6', title: 'Work', kind: 'agent', directory: { mode: 'adHoc', path: 'Q:/app' },
      life: 'ended', binding: null, createdAt: 0,
      continuation: { actionId: 'a1', step: 'moving', revisions: [], mainDir: 'Q:/app' },
    }
    const running = SessionWorkflows.sectionsOf(runningRecord, () => null).find((s) => s.workflowId === 'continuation:s6:a1')
    expect(running?.card).toMatchObject({ state: 'continue-running', who: 'jamat', primary: null })

    const failedRecord: SessionRecord = {
      ...runningRecord,
      continuation: { actionId: 'a1', step: 'resuming', revisions: [], mainDir: 'Q:/app', failed: { step: 'resuming', reason: 'bad json', fallback: 'linked-session' } },
    }
    const failed = SessionWorkflows.sectionsOf(failedRecord, () => null).find((s) => s.workflowId === 'continuation:s6:a1')
    expect(failed?.card).toMatchObject({
      state: 'continue-failed',
      who: 'you',
      primary: { id: 'continue-main', label: 'Continue in main copy' },
    })
    expect(failed?.card?.alternatives[0]?.label).toBe('Start linked session')
  })

})
