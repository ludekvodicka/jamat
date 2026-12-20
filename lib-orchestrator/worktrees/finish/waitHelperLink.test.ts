import { describe, expect, it } from 'vitest'
import type { SessionRecord } from '../../sessionManager/worktreeSessionRecords'
import type { WorktreeLifecycle, WorktreeWaitHelperState } from '../worktreeState'
import { WaitHelperLink } from './waitHelperLink'

describe('WaitHelperLink', () => {
  function lifecycle(overrides?: Partial<WorktreeLifecycle>): WorktreeLifecycle {
    return {
      version: 1,
      actionId: 'act-1',
      phase: 'waiting',
      step: 'checking',
      wait: { kind: 'checks-failed', reason: 'lint failed', at: 100 },
      outOfDate: 0,
      journal: [],
      waitHelper: {
        sessionId: 'helper-1',
        actionId: 'act-1',
        waitAt: 100,
        originWaitAt: 100,
        briefWaitAt: 100,
        briefWaitKind: 'checks-failed',
        waitKind: 'checks-failed',
      },
      facts: { worker: { liveness: 'alive', resumeFailures: 0 } },
      ...overrides,
    }
  }

  it('relinks a live helper when entering a new wait of the same or different kind and clears processed, repeating and stale handoff', () => {
    const handoff = { id: 'h1', key: 'wait-helper:act-1:100', text: 'old', at: 100, attempts: 0, state: 'pending' as const }
    const before = lifecycle({
      phase: 'finishing',
      wait: undefined,
      waitHelper: { ...lifecycle().waitHelper!, processed: true, repeating: true, handoff, result: { cause: 'c', changed: 'x', nextPress: 'p', avoidance: 'a' } },
    })
    const after: WorktreeLifecycle = { ...before, phase: 'waiting', step: 'syncing', wait: { kind: 'repository-busy', reason: 'out of date', at: 200 } }
    const relinked = WaitHelperLink.relinkLifecycle(before, after, (id) => id === 'helper-1')
    expect(relinked.waitHelper).toEqual({
      sessionId: 'helper-1',
      actionId: 'act-1',
      waitAt: 200,
      originWaitAt: 100,
      briefWaitAt: 100,
      briefWaitKind: 'checks-failed',
      waitKind: 'repository-busy',
      result: { cause: 'c', changed: 'x', nextPress: 'p', avoidance: 'a' },
      processed: undefined,
      repeating: undefined,
      handoff: undefined,
    })
  })

  it('does not relink onto waiting-for-review or a ready review wait and clears repeating', () => {
    const before = lifecycle({ phase: 'finishing', step: 'reviewing', wait: undefined, waitHelper: { ...lifecycle().waitHelper!, processed: true, repeating: true } })
    const noWindow: WorktreeLifecycle = { ...before, phase: 'waiting', step: 'reviewing', wait: { kind: 'waiting-for-review', reason: 'open window', at: 200 } }
    expect(WaitHelperLink.relinkLifecycle(before, noWindow, () => true).waitHelper).toMatchObject({ waitAt: 100, waitKind: 'checks-failed', processed: true, repeating: undefined })

    const readyReview: WorktreeLifecycle = {
      ...before,
      phase: 'waiting',
      step: 'reviewing',
      wait: { kind: 'review', reason: 'ready', at: 200 },
      review: { version: 2, selection: ['a.txt'], hashes: {}, message: '[App] Fix', source: 'person-local', acknowledged: [], headMovedBy: 0 },
      preparation: { format: 1, manifest: 'm', content: '0'.repeat(64), metadata: '0'.repeat(64), commands: '0'.repeat(64), checks: 'passed', checkedAt: 150, attempt: 0 },
    }
    expect(WaitHelperLink.relinkLifecycle(before, readyReview, () => true).waitHelper).toMatchObject({ waitAt: 100, waitKind: 'checks-failed', processed: true, repeating: undefined })
  })

  it('keeps processed and handoff intact on an unchanged wait and never relinks an ended helper or another action', () => {
    const handoff = { id: 'h1', key: 'wait-helper:act-1:100', text: 'new', at: 100, attempts: 0, state: 'pending' as const }
    const before = lifecycle({ waitHelper: { ...lifecycle().waitHelper!, processed: true, handoff } })
    const continued: WorktreeLifecycle = { ...before, wait: { kind: 'checks-failed', reason: 'updated wording', at: 100 } }
    expect(WaitHelperLink.relinkLifecycle(before, continued, () => true).waitHelper).toEqual(before.waitHelper)

    const moved: WorktreeLifecycle = { ...before, wait: { kind: 'svn-failed', reason: 'svn error', at: 200 } }
    expect(WaitHelperLink.relinkLifecycle(before, moved, () => false).waitHelper).toMatchObject({ waitAt: 100, waitKind: 'checks-failed', processed: true })

    const otherAction: WorktreeLifecycle = { ...moved, actionId: 'act-2' }
    expect(WaitHelperLink.relinkLifecycle(before, otherAction, () => true).waitHelper).toMatchObject({ actionId: 'act-1', waitAt: 100 })
  })

  it('relinks a live helper for update-main when svnAction.needs moves on the same actionId', () => {
    const helper: WorktreeWaitHelperState = { sessionId: 'helper-1', actionId: 'upd-1', waitAt: 100, originWaitAt: 100, briefWaitAt: 100, briefWaitKind: 'conflict-person', waitKind: 'conflict-person', processed: true }
    const baseRecord: SessionRecord = {
      sessionId: 'worker',
      kind: 'agent',
      title: 'Worker',
      createdAt: 1,
      life: 'ended',
      binding: null,
      directory: { mode: 'adHoc', path: 'Q:/main' },
      worktreeLifecycle: lifecycle({ actionId: 'fin-1', phase: 'landed', step: undefined, wait: undefined, waitHelper: helper }),
      svnAction: {
        kind: 'update-main', actionId: 'upd-1', stage: 'fixing', root: 'Q:/main', checks: [], checkCursor: 0, rootCursor: 0,
        rounds: { incoming: 0, outOfDate: 0, lock: 0 }, evidence: [], requestedBy: 'window', startedAt: 1, stageAt: 100,
        needs: { kind: 'resolver-failed', reason: 'resolver crashed', at: 100 },
      },
    }
    const nextRecord: SessionRecord = {
      ...baseRecord,
      svnAction: { ...baseRecord.svnAction!, needs: { kind: 'conflict', reason: 'conflict remains', at: 250 } },
    }
    const relinked = WaitHelperLink.relinkUpdateAction(baseRecord, nextRecord, (id) => id === 'helper-1')
    expect(relinked.worktreeLifecycle?.waitHelper).toMatchObject({ waitAt: 250, originWaitAt: 100, briefWaitAt: 100, processed: undefined })

    const endedHelper = WaitHelperLink.relinkUpdateAction(baseRecord, nextRecord, () => false)
    expect(endedHelper.worktreeLifecycle?.waitHelper).toMatchObject({ waitAt: 100, processed: true })
  })
})
