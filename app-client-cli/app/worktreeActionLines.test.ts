import { describe, expect, it } from 'vitest'
import { WorktreeActionLines } from './worktreeActionLines'

describe('WorktreeActionLines', () => {
  const finish = { operation: 'sessions.finishWorktree', body: { choice: 'commit' } }

  it('writes the CLI line beside each press of the view, the workflow and the sections', () => {
    const value = WorktreeActionLines.annotate({
      sessionId: 's1',
      worktreeView: { summary: 'finishing/checking v8', actions: [{ id: 'finish-again', command: finish }, { id: 'open-in-vscode' }] },
      workflow: { actions: [{ id: 'back-to-work', command: { operation: 'sessions.backToWork', body: {} } }] },
      actions: { sections: [{ actions: [{ id: 'discard', command: { operation: 'sessions.finishWorktree', body: { choice: 'discard' } } }] }] },
    }, 's1')
    expect(value).toEqual({
      sessionId: 's1',
      worktreeView: { summary: 'finishing/checking v8', actions: [{ id: 'finish-again', command: finish, cli: 'sessions finish-worktree --self --choice commit' },
        { id: 'open-in-vscode' }] },
      workflow: { actions: [{ id: 'back-to-work', command: { operation: 'sessions.backToWork', body: {} }, cli: 'sessions back-to-work --self' }] },
      actions: { sections: [{ actions: [{ id: 'discard', command: { operation: 'sessions.finishWorktree', body: { choice: 'discard' } },
        cli: 'sessions finish-worktree --self --choice discard' }] }] },
    })
  })

  it('names another session by id, and a run by the id its press carries', () => {
    expect(WorktreeActionLines.lineOf(finish as never, 's1', 'coordinator')).toBe('sessions finish-worktree --session-id s1 --choice commit')
    expect(WorktreeActionLines.lineOf({ operation: 'sessions.finalize', sessionId: 'run-1', body: { expect: 'stop' } }, 's1', 's1'))
      .toBe('sessions finalize --session-id run-1 --expect stop')
    expect(WorktreeActionLines.lineOf({ operation: 'sessions.retrySetup', body: { acknowledgeSetup: 'abc123' } }, 's1', 's1'))
      .toBe('sessions retry-setup --session-id s1 --acknowledge-setup abc123')
    expect(WorktreeActionLines.lineOf({ operation: 'sessions.finishWorktree', body: { choice: 'commit', refreshPreparation: true, confirmWorking: true } }, 's1', 's1'))
      .toBe('sessions finish-worktree --self --choice commit --refresh-preparation --confirm-working')
  })

  it('gives no line to a press only the window sends, or to an operation this CLI does not know', () => {
    for (const body of [{ choice: 'commit', overrideChecks: true }, { choice: 'commit', reviewCorrection: true }, { choice: 'commit', confirmEnvironment: true }, { choice: 'commit', dropExternalEdits: 'front' }] as const)
      expect(WorktreeActionLines.lineOf({ operation: 'sessions.finishWorktree', body }, 's1', 's1')).toBeNull()
    expect(WorktreeActionLines.lineOf({ operation: 'sessions.finishMain', body: { mainChoice: 'close' } }, 's1', 's1')).toBeNull()
    const newer = { id: 'finish-again', command: { operation: 'sessions.somethingNewer', body: {} } }
    expect(WorktreeActionLines.annotate({ sessionId: 's1', worktreeView: { actions: [newer] } }, 's1')).toEqual({ sessionId: 's1', worktreeView: { actions: [newer] } })
  })
})
