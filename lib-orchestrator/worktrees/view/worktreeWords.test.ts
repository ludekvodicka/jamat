import { describe, expect, it } from 'vitest'
import { WorktreeWords } from './worktreeWords'
import { WorktreeViews } from './worktreeView'
import type { WorktreeLifecycle } from '../worktreeState'
import type { SessionInfo } from '../../sessionManager/sessionManagerApi.types'

const state: WorktreeLifecycle = { version: 1, actionId: 'finish', phase: 'waiting', step: 'syncing', outOfDate: 0, journal: [], facts: { worker: { liveness: 'alive', resumeFailures: 0 } } }
describe('WorktreeWords', () => {
  it('does not offer a wait helper while the worker owns conflicts or a conflict resolver is available', () => {
    const resolving = { ...state, phase: 'finishing' as const, step: 'worker-resolving' as const,
      syncConflictSet: { readAt: 1, baseRevision: 1, revision: 2, more: 0,
        entries: [{ path: 'README.md', kind: 'text' as const, shape: 'text-overlap' as const,
          state: 'person' as const, options: ['merged' as const], facts: {} }] } }
    expect(WorktreeWords.actions(resolving).map((action) => action.id)).not.toContain('solve-with-agent')
    const waiting = { ...resolving, phase: 'waiting' as const, wait: { kind: 'conflict-person' as const, reason: 'Choose a resolution', at: 1 } }
    expect(WorktreeWords.actions(waiting).map((action) => action.id)).toContain('resolve-with-agent')
    expect(WorktreeWords.actions(waiting).map((action) => action.id)).not.toContain('solve-with-agent')
    expect(WorktreeWords.actions({ ...waiting, syncConflictSet: { ...waiting.syncConflictSet,
      entries: [{ ...waiting.syncConflictSet.entries[0], shape: 'binary', options: [] }] } })
      .map((action) => action.id)).toContain('solve-with-agent')
  })
  // 027-i111 (2026-12-02): the ready sync after `commit propose` left this state; the row said
  // "Running the project's checks" with nothing running, and the worker read it as an interrupted Finish.
  it('names a ready or worker sync that started no Finish, and offers Commit & merge', () => {
    const synced = { ...state, phase: 'finishing' as const, step: 'checking' as const }
    expect(WorktreeWords.presentation(synced)).toMatchObject({ title: 'Worktree synced; Finish not started', tone: 'running' })
    expect(WorktreeWords.actions(synced)[0]).toEqual({ id: 'finish-again', label: 'Finish', primary: true, place: 'step' })
    const running = { ...synced, execution: { root: 'Q:/wt', checks: [], checkCursor: 0, rootCursor: 0, evidence: [], requestedBy: 'cli' as const, startedAt: 1 } }
    expect(WorktreeWords.presentation(running).title).not.toBe('Worktree synced; Finish not started')
  })
  it('leads a Discard request with Discard', () => {
    const requested = { ...state, step: undefined, wait: { kind: 'discard-requested' as const, reason: 'Landed elsewhere', at: 1 } }
    expect(WorktreeWords.presentation(requested)).toMatchObject({ title: 'Discard requested', tone: 'wait' })
    expect(WorktreeWords.actions(requested).map((action) => [action.id, action.primary])).toEqual([['discard', true], ['prepare-worktree', false], ['keep', false]])
  })
  it('gives every action of the worktree answer the press it sends', () => {
    const synced = { ...state, phase: 'finishing' as const, step: 'checking' as const }
    const value = WorktreeWords.withCommands({ sessionId: 's', worktreeView: WorktreeViews.of(synced)!, worktree: null, retired: null, finish: null, action: null,
      outcome: null, cleanup: null, receipts: [], step: null, workflow: null,
      actions: { sections: [{ kind: 'finish', workflowId: 'choose:s', title: 'Finish', badge: 'not started', summary: '', open: false, rounds: [],
        actions: [{ id: 'prepare-worktree', label: 'Commit & merge', primary: true }] }] } } as never)
    expect(value.worktreeView?.actions?.[0]).toMatchObject({ id: 'finish-again', command: { operation: 'sessions.finishWorktree', body: { choice: 'commit' } } })
    expect(value.actions?.sections[0].actions[0].command).toEqual({ operation: 'sessions.finishWorktree', body: { choice: 'commit' } })
  })
  it('keeps both review preparation writes running until their final person-review state', () => {
    const review = { version: 2, selection: ['a'], hashes: { a: 'hash' }, message: '[App] Change', source: 'person-local' as const, acknowledged: [], headMovedBy: 0 }
    const building = { ...state, preparation: { format: 1 as const, manifest: 'fixture', content: 'hash', metadata: 'hash', commands: 'hash', checks: 'none' as const, checkedAt: 1, attempt: 0 }, phase: 'finishing' as const, step: 'reviewing' as const, hasWindow: true }
    expect(WorktreeWords.reviewReady(building)).toBe(false)
    expect(WorktreeWords.presentation(building)).toMatchObject({ title: 'Preparing the synced review', tone: 'running' })
    expect(WorktreeWords.presentation({ ...building, preparation: undefined })).toMatchObject({ title: 'Preparing the synced review', tone: 'running' })
    expect(WorktreeWords.actions(building).some((action) => action.requiresCommit)).toBe(false)
    expect(WorktreeWords.presentation({ ...building, review })).toMatchObject({ title: 'Ready for validation', tone: 'wait' })
    const noWindow = { ...building, hasWindow: false, review }
    expect(WorktreeWords.reviewReady(noWindow)).toBe(false)
    expect(WorktreeWords.actions(noWindow).some((action) => action.requiresCommit)).toBe(false)
    const waiting = { ...noWindow, phase: 'waiting' as const, wait: { kind: 'waiting-for-review' as const, at: 1, reason: 'Ready for validation in Session actions' } }
    expect(WorktreeWords.reviewReady(waiting)).toBe(true)
    expect(WorktreeWords.presentation(waiting)).toMatchObject({ title: 'Ready for validation', tone: 'wait' })
    expect(WorktreeWords.actions(waiting).some((action) => action.requiresCommit)).toBe(true)
  })
  it.each([
    ['review', 'Ready for validation', 'wait'],
    ['waiting-for-review', 'Ready for validation', 'wait'],
    ['conflict-person', 'Conflicts need your decision', 'wait'],
    ['checks-failed', 'Checks failed', 'error'],
    ['repository-busy', 'Repository keeps changing', 'wait'],
    ['published-with-differences', 'Published with differences', 'error'],
    ['worker-lost', 'Worker needs to be resumed', 'error'],
    ['changed-outside', 'Worktree changed outside Finish', 'wait'],
    ['removal-blocked', 'Worktree removal is blocked', 'wait'],
    ['host-unhealthy', 'Processes may still run', 'error'],
    ['svn-failed', 'SVN step failed', 'error'],
    ['locked', 'Working copy is locked', 'wait'],
    ['auth', 'SVN sign-in needed', 'error'],
    ['pinned-external', 'A selected external is pinned', 'wait'],
    ['partially-landed', 'Some repositories were published', 'wait'],
    ['never-started', 'The worker never started', 'error'],
  ] as const)('composes the title, tone and actions of %s once', (kind, title, tone) => {
    const view = WorktreeViews.of({ ...state, wait: { kind, reason: 'Reason', at: 1 } })!
    expect(view.title).toBe(title)
    expect(view.tone).toBe(tone)
    expect(view.actions?.map((action) => action.id)).toContain('keep')
    expect(view.actions?.map((action) => action.id)).toContain('discard')
  })
  // The wait named Resume and offered no such press, and Back to work left the worker dead (UA1-J14R-3).
  it('offers Resume worker first on a worker-lost wait, in a Finish and outside one, with Keep and Discard', () => {
    const lost = { kind: 'worker-lost' as const, reason: 'lost', at: 1 }
    const outside = WorktreeWords.actions({ ...state, actionId: null, step: undefined, wait: lost })
    expect(outside.map((row) => row.id)).toEqual(['resume-worker', 'open-in-vscode', 'keep', 'discard'])
    expect(outside[0]).toMatchObject({ label: 'Resume worker', primary: true })
    expect(WorktreeWords.command(outside[0])).toEqual({ operation: 'sessions.reopen', body: {} })
    const reviewing = WorktreeWords.actions({ ...state, step: 'reviewing', wait: lost })
    expect(reviewing[0]).toMatchObject({ id: 'resume-worker', primary: true })
    expect(reviewing.filter((row) => row.primary)).toHaveLength(1)
    const checking = WorktreeWords.actions({ ...state, step: 'checking', wait: lost,
      execution: { root: 'Q:/wt', checks: [], checkCursor: 0, rootCursor: 0, evidence: [], requestedBy: 'window', startedAt: 1, runId: 'r1' } })
    expect(checking.map((row) => row.id)).toEqual(expect.arrayContaining(['resume-worker', 'keep', 'discard']))
    expect(WorktreeWords.actions({ ...state, step: 'reviewing', wait: { ...lost, kind: 'checks-failed' } }).map((row) => row.id)).not.toContain('resume-worker')
  })
  it('keeps worker resolution controls and explicit failed-check acceptance in the same action map', () => {
    const actions = WorktreeWords.actions({ ...state, step: 'worker-resolving' })
    expect(actions.map((row) => row.id)).toEqual(['finish-again', 'back-to-work', 'open-in-vscode', 'keep', 'discard'])
    const override = WorktreeWords.actions({ ...state, wait: { kind: 'checks-failed', reason: 'failed', at: 1 } }).find((row) => row.id === 'override-checks')!
    expect(override.confirm).toBeTruthy()
    expect(WorktreeWords.command(override)).toEqual({ operation: 'sessions.finishWorktree', body: { choice: 'commit', overrideChecks: true } })
  })
  // Worktree 103 (J17): Stop checks and return to work ended the Finish; a stopped check now waits with the failed-check answers.
  it('stops a running check or install without leaving the Finish, and answers a failed check with Retry and Solve with agent', () => {
    const execution = { root: 'Q:/wt', checks: [{ key: 'tests', scriptId: 'checks' as const, name: 'tests', commands: [] }], checkCursor: 0, rootCursor: 0,
      evidence: [], requestedBy: 'window' as const, startedAt: 1, runId: 'r1' }
    const checking = { ...state, phase: 'finishing' as const, step: 'checking' as const, execution }
    const stop = WorktreeWords.actions(checking)
    expect(stop).toEqual([{ id: 'stop-run', label: 'Stop check', primary: false, place: 'step', runId: 'r1' }])
    expect(WorktreeWords.command(stop[0])).toEqual({ operation: 'sessions.finalize', sessionId: 'r1', body: { expect: 'stop' } })
    const install = { ...checking, execution: { ...execution, refresh: { steps: [{ key: 'install', scriptId: 'setup' as const, name: 'setup', commands: [] }], cursor: 0, paths: [] } } }
    expect(WorktreeWords.actions(install)[0]).toMatchObject({ id: 'stop-run', label: 'Stop install', runId: 'r1' })
    const failed = { ...checking, phase: 'waiting' as const, execution: { ...execution, runId: undefined },
      wait: { kind: 'checks-failed' as const, reason: 'The check tests did not pass', at: 2 } }
    const answers = WorktreeWords.actions(failed)
    expect(answers.map((row) => row.id)).toEqual(['finish-again', 'override-checks', 'back-to-work', 'solve-with-agent', 'open-in-vscode', 'keep', 'discard'])
    expect(answers[0]).toMatchObject({ label: 'Run checks again', primary: true, place: 'step' })
    expect(answers.find((row) => row.id === 'back-to-work')?.note).toBe('Sends the check log to the worker')
    expect(WorktreeWords.presentation(failed)).toMatchObject({ title: 'Checks failed', tone: 'error' })
  })

  it('UA1-J10-5: offers Resolve with agent on a person conflict wait while a path an agent may settle is open and no merger runs', () => {
    const entry = { path: 'a.txt', kind: 'text' as const, shape: 'text-overlap' as const, state: 'person' as const, options: ['merged' as const], facts: {} }
    const set = { readAt: 1, baseRevision: 1, revision: 2, entries: [entry], more: 0, waited: true as const }
    const waiting = { ...state, step: 'worker-resolving' as const, wait: { kind: 'conflict-person' as const, reason: '1 conflict needs you', at: 1 }, syncConflictSet: set,
      execution: { root: 'Q:/wt', checks: [], checkCursor: 0, rootCursor: 0, evidence: [], requestedBy: 'window' as const, startedAt: 1 } }
    const actions = WorktreeWords.actions(waiting)
    expect(actions.map((row) => row.id).slice(0, 2)).toEqual(['finish-again', 'resolve-with-agent'])
    expect(WorktreeWords.command(actions[1])).toEqual({ operation: 'sessions.finishWorktree', body: { choice: 'commit', agent: true } })
    const personOnly = { ...waiting, syncConflictSet: { ...set, entries: [{ ...entry, shape: 'binary' as const, options: [] }] } }
    expect(WorktreeWords.actions(personOnly).map((row) => row.id)).not.toContain('resolve-with-agent')
    const merging = { ...waiting, phase: 'finishing' as const, wait: undefined, execution: { ...waiting.execution, merger: { runId: 'm1', setAt: 1, startedAt: 2 } } }
    expect(WorktreeWords.actions(merging).map((row) => row.id)).toEqual(['finish-again', 'open-merger', 'stop-agent', 'back-to-work', 'open-in-vscode', 'keep', 'discard'])
  })
  it('gives the open conflicts to the worker only while its handoff for them stands, with no wait and no merger', () => {
    const handed = { ...state, phase: 'finishing' as const, step: 'worker-resolving' as const,
      handoff: { id: 'h1', key: 'conflicts:finish:5', text: 'conflicts', at: 6, attempts: 0, state: 'pending' as const } }
    expect(WorktreeWords.conflictOwnerOf(handed, 'finish')).toBe('worker')
    expect(WorktreeWords.conflictOwnerOf({ ...handed, wait: { kind: 'conflict-person', reason: '1 conflict needs you', at: 7 } }, 'finish')).toBe('person')
    expect(WorktreeWords.conflictOwnerOf({ ...handed, execution: { root: 'Q:/wt', checks: [], checkCursor: 0, rootCursor: 0, evidence: [], requestedBy: 'window', startedAt: 1,
      merger: { runId: 'm1', setAt: 1, startedAt: 2 } } }, 'finish')).toBe('person')
    expect(WorktreeWords.conflictOwnerOf({ ...handed, handoff: { ...handed.handoff, key: 'conflicts:earlier:5' } }, 'finish')).toBe('person')
    expect(WorktreeWords.conflictOwnerOf({ ...handed, step: 'syncing' }, 'finish')).toBe('person')
    expect(WorktreeWords.conflictOwnerOf(handed, 'update-main')).toBe('person')
    expect(WorktreeWords.conflictOwnerOf(undefined, 'finish')).toBe('person')
  })
  it('waits for a busy worker with Sync now and Back to work, not as an SVN failure', () => {
    const busy = { ...state, step: 'syncing' as const, phase: 'waiting' as const, wait: { kind: 'worker-busy' as const, reason: 'busy', at: 1 } }
    expect(WorktreeWords.presentation(busy)).toMatchObject({ title: 'The worker is not idle', tone: 'wait' })
    const actions = WorktreeWords.actions(busy)
    expect(actions.map((row) => row.id)).toEqual(['finish-again', 'back-to-work', 'solve-with-agent', 'open-in-vscode', 'keep', 'discard'])
    // The confirm says what holds the worker now, not a fixed "still working" (UA1-J14-4).
    expect(actions[0].confirm).toBe('Sync although the worker is not idle?')
    const held = { ...busy, wait: { ...busy.wait, reason: WorktreeWords.syncBusyOf('a message to the worker is not delivered yet: Checks failed') } }
    expect(WorktreeWords.actions(held)[0].confirm).toBe('Sync although a message to the worker is not delivered yet: Checks failed?')
    expect(held.wait.reason).toBe('Waiting for an idle worker: a message to the worker is not delivered yet: Checks failed.'
      + ' Jamat continues by itself about 15 to 30 seconds after the worker stops; press Sync now… if it has already finished.')
    expect(WorktreeWords.command(actions[0])).toEqual({ operation: 'sessions.finishWorktree', body: { choice: 'commit', confirmWorking: true } })
    expect(WorktreeWords.command(actions[1])).toEqual({ operation: 'sessions.backToWork', body: {} })
    expect(WorktreeWords.actions({ ...busy, step: 'committing' as const }).map((row) => row.id)).not.toContain('back-to-work')
  })
  it('names what holds the worker before publication and lets the person publish anyway (UA1-J13-1)', () => {
    const reason = 'a message to the worker is not delivered yet: Continue the interrupted worktree task'
    const waiting = { ...state, phase: 'finishing' as const, step: 'awaiting-idle' as const, approvedAt: 5, awaitingIdleReason: reason }
    expect(WorktreeWords.presentation(waiting)).toMatchObject({ title: 'Waiting for the worker to become idle' })
    expect(WorktreeWords.idleWaitOf(waiting)).toBe(`The worker is not idle: ${reason}. Jamat continues by itself about 15 to 30 seconds after the worker stops; press Publish now… if it has already finished.`)
    expect(WorktreeWords.idleWaitOf({ ...waiting, awaitingIdleReason: undefined })).toBeNull()
    const actions = WorktreeWords.actions(waiting)
    expect(actions.map((row) => row.id)).toEqual(['finish-again', 'confirm-busy', 'back-to-work', 'keep', 'discard'])
    expect(actions[1]).toMatchObject({ label: 'Publish now…', place: 'step', confirm: expect.stringContaining(reason) })
    expect(WorktreeWords.command(actions[1])).toEqual({ operation: 'sessions.finishWorktree', body: { choice: 'commit', confirmWorking: true } })
  })
  it('offers UPDATE beside removal retry after verified publication and replaces Discard with Remove worktree', () => {
    const blocked = { ...state, step: 'removing' as const, wait: { kind: 'removal-blocked' as const, reason: 'in use', at: 1 } }
    expect(WorktreeWords.actions(blocked).map((row) => row.id)).not.toContain('update-main')
    const actions = WorktreeWords.actions({ ...blocked, verified: [{ root: 'Q:/tree', revision: 2, paths: ['a.txt'], at: 1 }] })
    expect(actions.map((row) => row.id)).toEqual(['finish-again', 'update-main', 'solve-with-agent', 'open-in-vscode', 'keep', 'remove-worktree'])
    expect(WorktreeWords.command(actions[1])).toEqual({ operation: 'sessions.updateMain', body: { confirmLive: [] } })
  })

  it('offers Stop these programs and try again before Try again when removalHolders carry birth times', () => {
    const blocked: WorktreeLifecycle = {
      ...state,
      step: 'removing',
      wait: { kind: 'removal-blocked', reason: 'in use', at: 1 },
      execution: {
        root: 'Q:/wt', checks: [], checkCursor: 0, rootCursor: 0, evidence: [], requestedBy: 'window', startedAt: 1,
        removalHolders: [
          { pid: 4001, name: 'electron.exe', startedAt: 1_765_739_112_000, reasons: ['executable', 'command-line'] },
          { pid: 4002, name: 'unknown.exe', startedAt: null, reasons: ['restart-manager'] },
        ],
      },
    }
    const actions = WorktreeWords.actions(blocked)
    expect(actions[0]).toEqual({
      id: 'stop-holders',
      label: 'Stop electron.exe and remove',
      primary: true,
      place: 'step',
      stopHolders: [{ pid: 4001, startedAt: 1_765_739_112_000 }],
    })
    expect(actions[1]).toEqual({ id: 'finish-again', label: 'Try removal again', primary: false, place: 'step' })
    expect(WorktreeWords.command(actions[0])).toEqual({
      operation: 'sessions.finishWorktree',
      body: { choice: 'commit', stopHolders: [{ pid: 4001, startedAt: 1_765_739_112_000 }] },
    })
  })
  it('sends identical local and remote lists and command payloads', () => {
    const actions = WorktreeWords.actions({ ...state, wait: { kind: 'partially-landed', reason: 'wait', at: 1 } })
    const info = { sessionId: 'worker', workflow: { actions: structuredClone(actions) }, actions: { sections: [{ actions: structuredClone(actions) }] } } as SessionInfo
    WorktreeWords.decorate(info)
    expect(info.workflow?.actions).toEqual(info.actions?.sections[0].actions)
    expect(info.workflow?.actions[0].command).toEqual({ operation: 'sessions.finishWorktree', body: { choice: 'commit' } })
  })
  it('reports retained conflicts, completed empty outcomes, stopped failures, and a current UPDATE directly', () => {
    expect(WorktreeWords.presentation({ ...state, phase: 'kept', syncConflictSet: { entries: [{ state: 'person' }, { state: 'agent' }] } as never }))
      .toMatchObject({ title: 'Worktree kept with 2 conflicts', tone: 'done' })
    expect(WorktreeWords.wait('never-started')).toEqual({ title: 'The worker never started', tone: 'error' })
    expect(WorktreeWords.outcome(undefined, undefined, 1, { result: 'never-started', revisions: [], lines: ['Nothing to land'] }))
      .toEqual({ kind: 'done', revision: '', output: 'Nothing to land' })
    expect(WorktreeWords.outcome(undefined, { open: true, summary: 'Stopped', rounds: [{ steps: [{ state: 'failed' }] }], actions: [{ id: 'keep' }] } as never, 1))
      .toEqual({ kind: 'waiting', detail: 'Stopped' })
    const info = { worktreeView: { title: 'Changes published', tone: 'done' }, svnAction: { kind: 'update-main', stage: 'updating', needs: null } } as SessionInfo
    WorktreeWords.decorate(info)
    expect(info.svnAction?.title).toBe('Updating the main copy')
    expect(info.worktreeView).toMatchObject({ title: 'Updating the main copy', tone: 'running' })
  })

  it('offers Remove worktree instead of Discard in a partial publication (D17)', () => {
    const published = { revisions: [{ repository: 'http://svn.local/svn/shared', revision: 45, label: 'receipt' as const },
      { repository: 'http://svn.local/svn/App%20Core', revision: 120, label: 'receipt' as const }], verified: [], proofs: [], savedActions: [] }
    const partial: WorktreeLifecycle = { ...state, phase: 'waiting', wait: { kind: 'partially-landed', reason: 'App failed', at: 1 },
      publication: { ...published, remaining: ['a.ts', 'b.ts'] } }
    const partialActions = WorktreeWords.actions(partial)
    expect(partialActions.some((action) => action.id === 'discard')).toBe(false)
    expect(partialActions.some((action) => action.id === 'remove-worktree')).toBe(true)
    const unpublishedActions = WorktreeWords.actions({ ...state, wait: { kind: 'svn-failed', reason: 'x', at: 1 } })
    expect(unpublishedActions.find((action) => action.id === 'discard')?.confirm).toBe('Discard this worktree and its uncommitted changes?')
  })

  it('offers Remove worktree of a kept published worktree beside a new preparation, without preparing it first (UA1-J07-7, D17)', () => {
    const publication = { revisions: [{ repository: 'file:///repos/j07ea', revision: 4, label: 'receipt' as const },
      { repository: 'file:///repos/j07eb', revision: 3, label: 'receipt' as const }], verified: [], proofs: [], savedActions: [], remaining: ['src/config.json'] }
    const kept: WorktreeLifecycle = { ...state, phase: 'kept', step: undefined, publication,
      execution: { root: 'Q:/wt', checks: [], checkCursor: 0, rootCursor: 0, evidence: [], requestedBy: 'window', startedAt: 1 } }
    const actions = WorktreeWords.actions(kept)
    expect(actions.map((action) => [action.id, action.label])).toEqual([['prepare-worktree', WorktreeWords.prepareAgainConst], ['remove-worktree', 'Remove worktree…']])
    expect(WorktreeWords.command(actions[1])).toEqual({ operation: 'sessions.finishWorktree', body: { choice: 'remove' } })
    expect(WorktreeWords.presentation(kept)).toEqual({ title: 'Worktree kept', tone: 'done', actions })
    expect(WorktreeWords.actions({ ...kept, execution: { ...kept.execution!, neverStartedReason: 'No agent start was recorded' } }).map((action) => action.id)).toEqual(['remove-worktree'])
  })

  it('sends a stale review to the press that prepares it again, naming every changed path', () => {
    expect(WorktreeWords.reviewChanged(['.aidocs/engines/run-w2', '.aidocs/engines/brief.md']))
      .toBe('Changed since this review was read: .aidocs/engines/run-w2, .aidocs/engines/brief.md. Press Recheck files, then review the changes again.')
    expect(WorktreeWords.actions({ version: 1, actionId: 'a', phase: 'waiting', step: 'reviewing',
      wait: { kind: 'review', reason: 'x', at: 1 }, outOfDate: 0, journal: [], facts: { worker: { liveness: 'alive', resumeFailures: 0 } } })
      .some((action) => action.label === WorktreeWords.recheckConst)).toBe(true)
  })

  it('offers a publication that keeps the worktree beside the primary one, never for an empty selection, and names the kept result', () => {
    const review = { version: 2, selection: ['a.txt'], hashes: { 'a.txt': 'h' }, message: '[App] Change', source: 'person-local' as const, acknowledged: [], headMovedBy: 0 }
    const prepared = { format: 1 as const, manifest: 'fixture', content: 'h', metadata: 'm', commands: 'c', checks: 'none' as const, checkedAt: 1, attempt: 0 }
    const ready: WorktreeLifecycle = { version: 1, actionId: 'a', phase: 'waiting', step: 'reviewing', review, preparation: prepared,
      wait: { kind: 'review', reason: 'x', at: 1 }, outOfDate: 0, journal: [], facts: { worker: { liveness: 'alive', resumeFailures: 0 } } }
    const commits = (state: WorktreeLifecycle) => WorktreeWords.actions(state).filter((action) => action.requiresCommit === true)
      .map((action) => [action.label, action.primary, action.keepWorktree])
    expect(commits(ready)).toEqual([['Publish and remove worktree', true, undefined], [WorktreeWords.publishKeepConst, false, true]])
    expect(commits({ ...ready, review: { ...review, selection: [] } })).toEqual([['Complete without commit', true, undefined]])
    const execution = { root: 'C:/wt', checks: [], checkCursor: 0, rootCursor: 0, evidence: [], requestedBy: 'window' as const, startedAt: 1 }
    const kept: WorktreeLifecycle = { version: 3, actionId: 'a', phase: 'kept', outOfDate: 0, journal: [], facts: { worker: { liveness: 'alive', resumeFailures: 0 } }, execution }
    expect(WorktreeWords.presentation(kept).title).toBe('Worktree kept')
    expect(WorktreeWords.presentation({ ...kept, execution: { ...execution, ending: 'keep' } }).title).toBe('Published, worktree kept')
  })

  it('offers Publish, continue in main copy when eligible, preselected by defaultEnding, and retains it disabled with its reason when ineligible', () => {
    const review = { version: 2, selection: ['a.txt'], hashes: { 'a.txt': 'h' }, message: '[App] Change', source: 'person-local' as const, acknowledged: [], headMovedBy: 0 }
    const prepared = { format: 1 as const, manifest: 'fixture', content: 'h', metadata: 'm', commands: 'c', checks: 'none' as const, checkedAt: 1, attempt: 0 }
    const ready: WorktreeLifecycle = { version: 1, actionId: 'a', phase: 'waiting', step: 'reviewing', review, preparation: prepared,
      wait: { kind: 'review', reason: 'x', at: 1 }, outOfDate: 0, journal: [], facts: { worker: { liveness: 'alive', resumeFailures: 0 } } }
    const offered = WorktreeWords.actions(ready, { continueOffer: { ok: true }, defaultEnding: 'continue' })
      .filter((action) => action.requiresCommit === true)
      .map((action) => [action.label, action.primary, action.ending, action.disabledReason])
    expect(offered).toEqual([
      [WorktreeWords.publishContinueConst, true, 'continue', undefined],
      ['Publish and remove worktree', false, 'remove', undefined],
      [WorktreeWords.publishKeepConst, false, 'keep', undefined],
    ])
    const ineligible = WorktreeWords.actions(ready, {
      continueOffer: { ok: false, refusal: 'plan-stage', reason: 'Plan-stage ticket sessions do not continue in the main copy' },
      defaultEnding: 'continue',
    }).filter((action) => action.requiresCommit === true)
    expect(ineligible.map((action) => [action.label, action.primary, action.ending, action.disabledReason])).toEqual([
      ['Publish and remove worktree', true, 'remove', undefined],
      [WorktreeWords.publishContinueConst, false, 'continue', 'Plan-stage ticket sessions do not continue in the main copy'],
      [WorktreeWords.publishKeepConst, false, 'keep', undefined],
    ])
  })

  it('says beside each secondary press of the review when it is needed, so the one primary is the next step (Finish 072)', () => {
    const review = { version: 2, selection: ['a.txt'], hashes: { 'a.txt': 'h' }, message: '[App] Change', source: 'person-local' as const, acknowledged: [], headMovedBy: 0 }
    const prepared = { format: 1 as const, manifest: 'fixture', content: 'h', metadata: 'm', commands: 'c', checks: 'none' as const, checkedAt: 1, attempt: 0 }
    const ready: WorktreeLifecycle = { version: 1, actionId: 'a', phase: 'waiting', step: 'reviewing', review, preparation: prepared,
      wait: { kind: 'review', reason: 'x', at: 1 }, outOfDate: 0, journal: [], facts: { worker: { liveness: 'alive', resumeFailures: 0 } } }
    const step = (state: WorktreeLifecycle) => WorktreeWords.actions(state).filter((action) => action.place === 'step')
      .map((action) => [action.label, action.primary, action.note])
    expect(step(ready)).toEqual([
      ['Publish and remove worktree', true, undefined],
      [WorktreeWords.publishKeepConst, false, 'Updates the main copy; the worktree and its agent stay for more work'],
      [WorktreeWords.recheckConst, false, 'Only after you edit files in the worktree'],
      [WorktreeWords.prepareAgainConst, false, 'Only to take newer repository changes first'],
      ['Back to work', false, undefined],
      ['Open in VS Code', false, undefined],
    ])
    const needsPrep: WorktreeLifecycle = { ...ready, preparation: { ...prepared, checks: 'pending', checkedAt: undefined } }
    expect(WorktreeWords.reviewReady(needsPrep)).toBe(false)
    expect(step(needsPrep)).toEqual([
      [WorktreeWords.recheckConst, true, undefined],
      [WorktreeWords.prepareAgainConst, false, 'Only to take newer repository changes first'],
      ['Back to work', false, undefined],
      ['Open in VS Code', false, undefined],
    ])
    expect(step({ ...needsPrep, knownIncoming: { paths: ['a.txt'], at: 1 } })).toEqual([
      [WorktreeWords.recheckConst, false, 'Only after you edit files in the worktree'],
      [WorktreeWords.prepareAgainConst, true, undefined],
      ['Back to work', false, undefined],
      ['Open in VS Code', false, undefined],
    ])
    // Back to work keeps its command and confirm-stopped keeps its footer place.
    const withRefusedStop: WorktreeLifecycle = { ...ready, execution: { root: 'Q:/wt', checks: [], checkCursor: 0, rootCursor: 0,
      evidence: [], requestedBy: 'window', startedAt: 1, runId: 'r1', stopRefusedRunId: 'r1', stopRefusedPress: 'back-to-work' } }
    const reviewActions = WorktreeWords.actions(withRefusedStop)
    expect(WorktreeWords.command(reviewActions.find((action) => action.id === 'back-to-work')!)).toEqual({ operation: 'sessions.backToWork', body: {} })
    expect(reviewActions.find((action) => action.id === 'confirm-stopped')?.place).toBeUndefined()
  })

  it('removes an ended requested run as the CLI does, by the run id, and removes a landed row by its own session', () => {
    expect(WorktreeWords.command({ id: 'remove-run', label: 'Remove', primary: false, runId: 'r1' }))
      .toEqual({ operation: 'sessions.remove', sessionId: 'r1', body: {} })
    expect(WorktreeWords.command({ id: 'remove-run', label: 'Remove', primary: false })).toBeUndefined()
    expect(WorktreeWords.command({ id: 'remove-row', label: 'Remove row', primary: false, confirm: 'Remove?' }))
      .toEqual({ operation: 'sessions.remove', body: {} })
  })

  it('stops a requested run as a stop of that run, from its own section and from the validation', () => {
    const stop = { id: 'stop-run' as const, label: 'Stop', primary: false, runId: 'v1' }
    const command = { operation: 'sessions.finalize', sessionId: 'v1', body: { expect: 'stop' } }
    expect(WorktreeWords.command(stop)).toEqual(command)
    const info = { actions: { sections: [
      { kind: 'script', workflowId: 'script:v1', title: 'Worktree validation', badge: 'running', summary: '', open: true, rounds: [], actions: [stop] },
      { kind: 'finish', workflowId: 'f1', title: 'Finish', badge: 'Ready for validation', summary: '', open: true, rounds: [], actions: [],
        validation: { cwd: 'Q:/wt', checks: 'none', canRun: true, runs: [{ runId: 'v1', title: 'Worktree validation', startedAt: 5, stop }] } },
    ] } } as unknown as SessionInfo
    WorktreeWords.decorate(info)
    expect(info.actions?.sections[0].actions[0].command).toEqual(command)
    expect(info.actions?.sections[1].validation?.runs?.[0].stop.command).toEqual(command)
  })

  it('maps drop-external-edits to sessions.finishWorktree with dropExternalEdits (D29, S14)', () => {
    expect(WorktreeWords.command({ id: 'drop-external-edits', label: 'Drop external edits…', primary: false, external: 'front' }))
      .toEqual({ operation: 'sessions.finishWorktree', body: { choice: 'commit', dropExternalEdits: 'front' } })
  })

})
