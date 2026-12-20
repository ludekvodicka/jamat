import { describe, expect, it } from 'vitest'
import type { WorktreeStateCard } from '../../sessionManager/sessionManagerApi.types'
import type { WorktreeLifecycle } from '../worktreeState'
import { WorktreeCardCauses } from './worktreeCardCauses'
import { WorktreeStateCards } from './worktreeStateCards'
import { WorktreeVocabulary } from './worktreeVocabulary'
import { WorktreeWords } from './worktreeWords'

const baseLifecycle = (overrides: Partial<WorktreeLifecycle> = {}): WorktreeLifecycle => ({
  version: 9,
  actionId: 'a1',
  phase: 'waiting',
  step: 'checking',
  outOfDate: 0,
  journal: [],
  facts: { worker: { liveness: 'alive', resumeFailures: 0 } },
  execution: { root: 'Q:/Work/App/.worktrees/014', checks: [], checkCursor: 0, rootCursor: 0, evidence: [], requestedBy: 'window', startedAt: 100 },
  ...overrides,
})

describe('WorktreeStateCards', () => {
  it('composes checks-failed with Fix with helper primary, Run checks again and Back to work alternatives, and Publish despite failed checks first in More', () => {
    const lifecycle = baseLifecycle({
      step: 'checking',
      wait: { kind: 'checks-failed', reason: 'The check lint did not pass (exit 1). Last output: 2 errors found.', at: 200 },
    })
    const card = WorktreeStateCards.of({ title: '014', lifecycle })!
    expect(card.state).toBe('checks-failed')
    expect(card.who).toBe('you')
    expect(card.title).toBe('Checks failed')
    expect(card.happened).toContain('lint')
    expect(card.primary).toMatchObject({ id: 'solve-with-agent', label: WorktreeVocabulary.fixWithHelperConst, localOnly: true })
    expect(card.alternatives.map((p) => p.label)).toEqual([WorktreeVocabulary.runChecksAgainConst, WorktreeVocabulary.backToWorkConst])
    expect(card.more.map((p) => p.label)).toEqual([
      WorktreeVocabulary.publishDespiteFailedChecksConst,
      WorktreeVocabulary.openInVsCodeConst,
      WorktreeVocabulary.keepWorktreeConst,
      WorktreeVocabulary.discardWorktreeConst,
    ])
    expect(card.chip).toEqual({ who: 'you', state: 'checks failed', primary: WorktreeVocabulary.fixWithHelperConst })
  })

  it('picks Resolve in editor for open text conflicts, Open in VS Code for tree-only conflicts, and Check conflicts when none are open', () => {
    const textEntry = { path: 'a.ts', kind: 'text' as const, shape: 'text-overlap' as const, state: 'person' as const, options: ['merged' as const], facts: {} }
    const treeEntry = { path: 'dir/b.ts', kind: 'tree' as const, shape: 'edit-vs-delete' as const, state: 'person' as const, options: [], facts: {} }
    const settledEntry = { ...textEntry, state: 'settled' as const }

    const withText = WorktreeStateCards.of({
      title: '014',
      lifecycle: baseLifecycle({
        step: 'worker-resolving',
        wait: { kind: 'conflict-person', reason: '1 conflict', at: 200 },
        syncConflictSet: { readAt: 1, baseRevision: 1, revision: 2, entries: [textEntry], more: 0, waited: true },
      }),
    })!
    expect(withText.primary).toMatchObject({ id: 'resolve-in-editor', label: WorktreeVocabulary.resolveInEditorConst })
    expect(withText.alternatives.map((p) => p.label)).toEqual([WorktreeVocabulary.checkConflictsConst, WorktreeVocabulary.fixWithHelperConst])
    expect(withText.more.some((p) => p.label === WorktreeVocabulary.mergeWithAgentConst)).toBe(true)

    const treeOnly = WorktreeStateCards.of({
      title: '014',
      lifecycle: baseLifecycle({
        step: 'worker-resolving',
        wait: { kind: 'conflict-person', reason: '1 tree conflict', at: 200 },
        syncConflictSet: { readAt: 1, baseRevision: 1, revision: 2, entries: [treeEntry], more: 0, waited: true },
      }),
    })!
    expect(treeOnly.primary).toMatchObject({ id: 'open-in-vscode', label: WorktreeVocabulary.openInVsCodeConst })
    expect(treeOnly.more.some((p) => p.id === 'open-in-vscode')).toBe(false)

    const settled = WorktreeStateCards.of({
      title: '014',
      lifecycle: baseLifecycle({
        step: 'worker-resolving',
        wait: { kind: 'conflict-person', reason: '0 conflicts', at: 200 },
        syncConflictSet: { readAt: 1, baseRevision: 1, revision: 2, entries: [settledEntry], more: 0, waited: true },
      }),
    })!
    expect(settled.primary).toMatchObject({ id: 'finish-again', label: WorktreeVocabulary.checkConflictsConst })
  })

  it('omits Discard on worker-lost after publication', () => {
    const lifecycle = baseLifecycle({
      step: 'removing',
      wait: { kind: 'worker-lost', reason: 'worker exited', at: 300 },
      verified: [{ root: 'Q:/Work/App/.worktrees/014', repository: 'https://svn.example.test/repos/app', revision: 42, paths: ['a.ts'], at: 250 }],
    })
    const card = WorktreeStateCards.of({ title: '014', lifecycle })!
    expect(card.state).toBe('worker-lost:after')
    const all = [card.primary, ...card.alternatives, ...card.more]
    expect(all.some((p) => p?.id === 'discard')).toBe(false)
    expect(card.more.map((p) => p.label)).toEqual([WorktreeVocabulary.openInVsCodeConst, WorktreeVocabulary.keepWorktreeConst, WorktreeVocabulary.removeWorktreeConst])
  })

  it('throws in bounded() for more than two alternatives, a primary on jamat/agent, or Discard after publication', () => {
    const base: WorktreeStateCard = {
      state: 'checks-failed',
      who: 'you',
      title: 'Checks failed',
      happened: 'x',
      why: 'y',
      primary: { id: 'finish-again', label: WorktreeVocabulary.runChecksAgainConst, primary: true },
      alternatives: [],
      more: [],
      chip: { who: 'you', state: 'checks failed', primary: WorktreeVocabulary.runChecksAgainConst },
    }
    expect(() => WorktreeStateCards.bounded({
      ...base,
      alternatives: [
        { id: 'keep', label: WorktreeVocabulary.keepWorktreeConst, primary: false },
        { id: 'back-to-work', label: WorktreeVocabulary.backToWorkConst, primary: false },
        { id: 'open-in-vscode', label: WorktreeVocabulary.openInVsCodeConst, primary: false },
      ],
    }, false)).toThrow(/more than two alternatives/)

    expect(() => WorktreeStateCards.bounded({ ...base, who: 'jamat' }, false)).toThrow(/goes on by itself/)
    expect(() => WorktreeStateCards.bounded({ ...base, who: 'agent' }, false)).toThrow(/goes on by itself/)

    expect(() => WorktreeStateCards.bounded({
      ...base,
      more: [{ id: 'discard', label: WorktreeVocabulary.discardWorktreeConst, primary: false }],
    }, true)).toThrow(/Discard after publication/)
  })

  it('keeps legacy IDs in legacyActions and strips desktop-only presses in forRemote with first alternative promotion', () => {
    const checksCard = WorktreeStateCards.of({
      title: '014',
      lifecycle: baseLifecycle({
        step: 'checking',
        wait: { kind: 'checks-failed', reason: 'The check lint did not pass (exit 1).', at: 200 },
      }),
    })!

    const legacy = WorktreeStateCards.legacyActions(checksCard)
    expect(legacy.map((a) => a.id)).toEqual(['solve-with-agent', 'finish-again', 'back-to-work', 'override-checks', 'open-in-vscode', 'keep', 'discard'])
    expect(legacy.every((a) => WorktreeVocabulary.legacyActionId(a.id))).toBe(true)

    const remote = WorktreeStateCards.forRemote(checksCard)
    expect(remote.primary).toMatchObject({ id: 'finish-again', label: WorktreeVocabulary.runChecksAgainConst, primary: true })
    expect(remote.alternatives.map((p) => p.id)).toEqual(['back-to-work'])
    expect(remote.more.map((p) => p.id)).toEqual(['override-checks', 'keep', 'discard'])
    expect(remote.chip.primary).toBe(WorktreeVocabulary.runChecksAgainConst)

    const conflictCard = WorktreeStateCards.of({
      title: '014',
      lifecycle: baseLifecycle({
        step: 'worker-resolving',
        wait: { kind: 'conflict-person', reason: '1 conflict', at: 200 },
        syncConflictSet: {
          readAt: 1, baseRevision: 1, revision: 2, more: 0, waited: true,
          entries: [{ path: 'a.ts', kind: 'text', shape: 'text-overlap', state: 'person', options: ['merged'], facts: {} }],
        },
      }),
    })!
    expect(WorktreeStateCards.legacyActions(conflictCard)[0]).toMatchObject({ id: 'finish-again', primary: true })
    expect(WorktreeStateCards.forRemote(conflictCard, { conflicts: false }).primary?.id).toBe('finish-again')
    expect(WorktreeStateCards.forRemote(conflictCard, { conflicts: true }).primary?.id).toBe('resolve-in-editor')
  })

  it('sanitizes raw svn output on svn-failed, locked, auth and step-error cards (WS-UI-04, WS-UI-20)', () => {
    const authRaw = "svn: E170001: Authorization failed at 'https://svn.example.test/repos/app'\n<?xml version=\"1.0\"?><err/>"
    const authCard = WorktreeStateCards.of({
      title: '014',
      lifecycle: baseLifecycle({ step: 'committing', wait: { kind: 'svn-failed', reason: authRaw, at: 200 } }),
    })!
    expect(authCard.state).toBe('auth')
    expect(authCard.happened).toContain('https://svn.example.test/repos/app')
    expect(authCard.why.toLowerCase()).toContain('sign in with any svn client')
    expect(WorktreeCardCauses.hasRawOutput(authCard.happened)).toBe(false)
    expect(WorktreeCardCauses.hasRawOutput(authCard.why)).toBe(false)
    expect(authCard.details).toEqual({ label: 'Show svn output', text: authRaw })

    const lockRaw = 'svn: E155004: Working copy locked\nsvn: E155037: run svn cleanup'
    const lockWorktree = WorktreeStateCards.of({
      title: '014',
      lifecycle: baseLifecycle({ step: 'syncing', wait: { kind: 'svn-failed', reason: lockRaw, at: 200 } }),
    })!
    expect(lockWorktree.state).toBe('locked:worktree')
    expect(lockWorktree.primary?.label).toBe(WorktreeVocabulary.repairAndRetryConst)
    expect(WorktreeCardCauses.hasRawOutput(lockWorktree.happened)).toBe(false)
    expect(lockWorktree.details).toEqual({ label: 'Show svn output', text: lockRaw })

    const lockMain = WorktreeStateCards.of({
      title: '014',
      mainCopy: true,
      lifecycle: baseLifecycle({ step: 'syncing', wait: { kind: 'locked', reason: lockRaw, at: 200 } }),
    })!
    expect(lockMain.state).toBe('locked:main-copy')
    expect(lockMain.primary?.label).toBe(WorktreeVocabulary.retryConst)

    const svnFailedRaw = 'svn: E200009: Commit failed\n<error code="200009"/>'
    const svnFailed = WorktreeStateCards.of({
      title: '014',
      lifecycle: baseLifecycle({ step: 'committing', wait: { kind: 'svn-failed', reason: svnFailedRaw, at: 200 } }),
    })!
    expect(svnFailed.state).toBe('svn-failed')
    expect(WorktreeCardCauses.hasRawOutput(svnFailed.happened)).toBe(false)
    expect(WorktreeCardCauses.hasRawOutput(svnFailed.why)).toBe(false)
    expect(svnFailed.details).toEqual({ label: 'Show svn output', text: svnFailedRaw })

    const stepRetryable = WorktreeStateCards.of({
      title: '014',
      lifecycle: baseLifecycle({ step: 'checking', wait: { kind: 'svn-failed', reason: 'Process spawn failed', at: 200 } }),
    })!
    expect(stepRetryable.state).toBe('step-error')
    expect(stepRetryable.primary?.label).toBe(WorktreeVocabulary.retryConst)

    const stepNonRetryable = WorktreeStateCards.of({
      title: '014',
      lifecycle: baseLifecycle({ step: 'recording', wait: { kind: 'svn-failed', reason: 'Disk full while saving outcome', at: 200 } }),
    })!
    expect(stepNonRetryable.state).toBe('step-error')
    expect(stepNonRetryable.primary?.label).toBe(WorktreeVocabulary.openInVsCodeConst)
  })

  it('composes all remaining U9 wait states and decorates card press commands via WorktreeWords.commandSection (V5)', () => {
    const cases: { name: string; lifecycle: WorktreeLifecycle; expectedState: WorktreeStateCard['state']; expectedPrimary: string }[] = [
      {
        name: 'review:ready',
        lifecycle: baseLifecycle({
          step: 'reviewing',
          wait: { kind: 'review', reason: 'Validate', at: 200 },
          preparation: { format: 1, manifest: 'm', content: 'c', metadata: 'd', commands: 'x', checks: 'passed', checkedAt: 200, attempt: 1 },
          review: { version: 3, selection: ['a.ts'], hashes: { 'a.ts': 'h1' }, message: '', source: 'unknown', acknowledged: [], headMovedBy: 0 },
        }),
        expectedState: 'review:ready',
        expectedPrimary: WorktreeVocabulary.reviewAndPublishConst,
      },
      {
        name: 'review:empty',
        lifecycle: baseLifecycle({
          step: 'reviewing',
          wait: { kind: 'review', reason: 'Empty', at: 200 },
          preparation: { format: 1, manifest: 'm', content: 'c', metadata: 'd', commands: 'x', checks: 'none', checkedAt: 200, attempt: 1 },
          review: { version: 3, selection: [], hashes: {}, message: '', source: 'unknown', acknowledged: [], headMovedBy: 0 },
        }),
        expectedState: 'review:empty',
        expectedPrimary: WorktreeVocabulary.completeWithoutCommitConst,
      },
      {
        name: 'review:changed',
        lifecycle: baseLifecycle({
          step: 'reviewing',
          wait: { kind: 'review', reason: 'Files changed after checks', at: 200 },
          preparation: { format: 1, manifest: 'm', content: 'c', metadata: 'd', commands: 'x', checks: 'none', attempt: 1 },
        }),
        expectedState: 'review:changed',
        expectedPrimary: WorktreeVocabulary.recheckFilesConst,
      },
      {
        name: 'review:incoming',
        lifecycle: baseLifecycle({
          step: 'reviewing',
          wait: { kind: 'review', reason: 'Incoming', at: 200 },
          knownIncoming: { paths: ['src/a.ts'], at: 200 },
        }),
        expectedState: 'review:incoming',
        expectedPrimary: WorktreeVocabulary.updateAndCheckAgainConst,
      },
      {
        name: 'preparation-refused',
        lifecycle: baseLifecycle({
          step: 'reviewing',
          wait: { kind: 'review', reason: 'Refused: conflict markers in a.ts', at: 200 },
          preparation: { format: 1, manifest: 'm', content: 'c', metadata: 'd', commands: 'x', checks: 'none', attempt: 1 },
        }),
        expectedState: 'preparation-refused',
        expectedPrimary: WorktreeVocabulary.recheckFilesConst,
      },
      {
        name: 'environment:no-install',
        lifecycle: baseLifecycle({
          environment: { inputs: 'h1', at: 1, source: 'setup', pending: true, paths: ['package.json'] },
        }),
        expectedState: 'environment:no-install',
        expectedPrimary: WorktreeVocabulary.environmentIsReadyConst,
      },
      {
        name: 'environment:policy',
        lifecycle: baseLifecycle({
          environment: { inputs: 'h1', at: 1, source: 'setup', pending: true, paths: ['package.json'], checksPolicy: 'h2' },
        }),
        expectedState: 'environment:policy',
        expectedPrimary: WorktreeVocabulary.confirmChecksPolicyConst,
      },
      {
        name: 'changed-outside:before',
        lifecycle: baseLifecycle({ wait: { kind: 'changed-outside', reason: 'a.ts modified', at: 200 } }),
        expectedState: 'changed-outside:before',
        expectedPrimary: WorktreeVocabulary.recheckFilesConst,
      },
      {
        name: 'changed-outside:after',
        lifecycle: baseLifecycle({
          step: 'removing',
          wait: { kind: 'changed-outside', reason: 'a.ts modified', at: 200 },
          verified: [{ root: 'Q:/Work/App/.worktrees/014', repository: 'https://svn.example.test/repos/app', revision: 50, paths: ['a.ts'], at: 200 }],
        }),
        expectedState: 'changed-outside:after',
        expectedPrimary: WorktreeVocabulary.keepWorktreeConst,
      },
      {
        name: 'host-unhealthy',
        lifecycle: baseLifecycle({
          wait: { kind: 'host-unhealthy', reason: 'run lost', at: 200 },
          execution: { root: 'Q:/Work/App/.worktrees/014', checks: [], checkCursor: 0, rootCursor: 0, evidence: [], requestedBy: 'window', startedAt: 100, stopRefusedRunId: 'run-9' },
        }),
        expectedState: 'host-unhealthy',
        expectedPrimary: WorktreeVocabulary.confirmStoppedConst,
      },
      {
        name: 'pinned-external',
        lifecycle: baseLifecycle({
          wait: { kind: 'pinned-external', reason: 'front is pinned at r12 and has your edits', at: 200 },
          execution: {
            root: 'Q:/Work/App/.worktrees/014', checks: [], checkCursor: 0, rootCursor: 0, evidence: [],
            requestedBy: 'window', startedAt: 100,
            pinnedExternal: { mount: 'front', pinRevision: 12, paths: ['front/a.ts', 'front/b.ts'] },
          },
        }),
        expectedState: 'pinned-external',
        expectedPrimary: WorktreeVocabulary.openInVsCodeConst,
      },
      {
        name: 'commit-uncertain',
        lifecycle: baseLifecycle({
          step: 'committing',
          wait: { kind: 'svn-failed', reason: 'Connection reset', at: 200 },
          journal: [{ stepId: 'c1', kind: 'commit', runId: 'r1', attempt: 1, startedAt: 100, outcome: 'network', uncertain: { repository: 'https://svn.example.test/repos/app', revisions: [45] } }],
        }),
        expectedState: 'commit-uncertain',
        expectedPrimary: WorktreeVocabulary.retryUncertainConst,
      },
      {
        name: 'repository-busy:limit',
        lifecycle: baseLifecycle({ wait: { kind: 'repository-busy', reason: 'out of date', at: 200 } }),
        expectedState: 'repository-busy:limit',
        expectedPrimary: WorktreeVocabulary.syncAndCheckAgainConst,
      },
      {
        name: 'published-with-differences',
        lifecycle: baseLifecycle({
          step: 'verifying',
          wait: { kind: 'published-with-differences', reason: 'differs', at: 200 },
          verified: [{ root: 'Q:/Work/App/.worktrees/014', repository: 'https://svn.example.test/repos/app', revision: 50, paths: ['a.ts'], at: 200 }],
        }),
        expectedState: 'published-with-differences',
        expectedPrimary: WorktreeVocabulary.verifyAgainConst,
      },
      {
        name: 'partially-landed',
        lifecycle: baseLifecycle({
          step: 'committing',
          wait: { kind: 'partially-landed', reason: 'second repo failed', at: 200 },
          verified: [{ root: 'Q:/Work/App/.worktrees/014', repository: 'https://svn.example.test/repos/app', revision: 50, paths: ['a.ts'], at: 200 }],
        }),
        expectedState: 'partially-landed',
        expectedPrimary: WorktreeVocabulary.publishTheRestConst,
      },
      {
        name: 'removal-blocked',
        lifecycle: baseLifecycle({
          step: 'removing',
          wait: { kind: 'removal-blocked', reason: 'locked by node.exe', at: 200 },
          execution: {
            root: 'Q:/Work/App/.worktrees/014', checks: [], checkCursor: 0, rootCursor: 0, evidence: [], requestedBy: 'window', startedAt: 100,
            removalHolders: [{ pid: 999, name: 'node.exe', startedAt: 50, reasons: [] }],
          },
        }),
        expectedState: 'removal-blocked',
        expectedPrimary: WorktreeVocabulary.stopHoldersOf(['node.exe']),
      },
      {
        name: 'discard-requested',
        lifecycle: baseLifecycle({ wait: { kind: 'discard-requested', reason: 'obsolete branch', at: 200 } }),
        expectedState: 'discard-requested',
        expectedPrimary: WorktreeVocabulary.discardWorktreeConst,
      },
      {
        name: 'unreadable',
        lifecycle: baseLifecycle({ unreadable: 'future version 99' }),
        expectedState: 'unreadable',
        expectedPrimary: WorktreeVocabulary.openInVsCodeConst,
      },
    ]

    for (const entry of cases) {
      const card = WorktreeStateCards.of({ title: '014', lifecycle: entry.lifecycle })
      expect(card, entry.name).not.toBeNull()
      expect(card!.state, entry.name).toBe(entry.expectedState)
      expect(card!.primary?.label, entry.name).toBe(entry.expectedPrimary)
    }

    const checksCard = WorktreeStateCards.of({
      title: '014',
      lifecycle: baseLifecycle({ step: 'checking', wait: { kind: 'checks-failed', reason: 'failed', at: 200 } }),
    })!
    const section = {
      kind: 'finish' as const, workflowId: 'a1', title: 'Finish', badge: 'checks failed', summary: '', open: true, rounds: [],
      actions: WorktreeStateCards.legacyActions(checksCard),
      card: checksCard,
    }
    WorktreeWords.withCommands({
      sessionId: 's1', worktree: null, retired: null, finish: null, action: null, outcome: null,
      cleanup: null, receipts: [], step: null, workflow: section, actions: { sections: [section] },
    })
    expect(section.card.primary?.command).toEqual({ operation: 'sessions.solveWithAgent', body: {} })
    expect(section.card.alternatives.map((p) => p.command)).toEqual([
      { operation: 'sessions.finishWorktree', body: { choice: 'commit' } },
      { operation: 'sessions.backToWork', body: {} },
    ])
    expect(section.card.more.find((p) => p.id === 'keep')?.command).toEqual({ operation: 'sessions.finishWorktree', body: { choice: 'keep' } })
    expect(section.card.more.find((p) => p.id === 'open-in-vscode')).not.toHaveProperty('command')
  })

  it('composes running JAMAT and AGENT cards with real facts and actual agent names (U10, WS-UI-18)', () => {
    const syncing = WorktreeStateCards.of({
      title: '014',
      lifecycle: baseLifecycle({ phase: 'finishing', step: 'syncing', wait: undefined }),
      syncRange: { count: 3, from: 100, to: 103 },
    })!
    expect(syncing.state).toBe('syncing')
    expect(syncing.who).toBe('jamat')
    expect(syncing.happened).toBe('Bringing in 3 newer revisions (r100 to r103).')
    expect(syncing.primary).toBeNull()

    const checking = WorktreeStateCards.of({
      title: '014',
      lifecycle: baseLifecycle({
        phase: 'finishing',
        step: 'checking',
        wait: undefined,
        execution: {
          root: 'Q:/Work/App/.worktrees/014',
          checks: [{ key: 'lint', scriptId: 'checks', name: 'lint', commands: [] }, { key: 'test', scriptId: 'checks', name: 'test', commands: [] }],
          checkCursor: 0,
          rootCursor: 0,
          evidence: [],
          requestedBy: 'window',
          startedAt: 100,
          runId: 'chk-1',
        },
      }),
    })!
    expect(checking.state).toBe('checking')
    expect(checking.who).toBe('jamat')
    expect(checking.happened).toBe('Running check lint (1 of 2).')
    expect(checking.primary).toBeNull()
    expect(checking.more.slice(0, 2).map((p) => p.label)).toEqual(['Stop check', WorktreeVocabulary.backToWorkConst])

    const merger = WorktreeStateCards.of({
      title: '014',
      agentName: WorktreeStateCards.agentLabelOf('antigravity'),
      lifecycle: baseLifecycle({
        phase: 'finishing',
        step: 'worker-resolving',
        wait: undefined,
        execution: {
          root: 'Q:/Work/App/.worktrees/014', checks: [], checkCursor: 0, rootCursor: 0, evidence: [],
          requestedBy: 'window', startedAt: 100, merger: { runId: 'm-1', setAt: 100, startedAt: 110 },
        },
      }),
    })!
    expect(merger.state).toBe('merger-resolving')
    expect(merger.who).toBe('agent')
    expect(merger.primary).toBeNull()
    expect(merger.happened).toContain('agy')
    expect(merger.happened).not.toContain('Claude')
    expect(merger.alternatives.map((p) => p.label)).toEqual([WorktreeVocabulary.openMergerConst])
    expect(merger.more[0]?.label).toBe(WorktreeVocabulary.stopOf('merger'))

    const workerBusy = WorktreeStateCards.of({
      title: '014',
      agentName: 'Codex',
      lifecycle: baseLifecycle({ phase: 'finishing', step: 'syncing', wait: undefined, awaitingIdleReason: 'working on tests' }),
    })!
    expect(workerBusy.state).toBe('worker-busy')
    expect(workerBusy.primary).toBeNull()
    expect(workerBusy.more[0]?.label).toBe(WorktreeVocabulary.syncNowConst)

    const awaitingIdle = WorktreeStateCards.of({
      title: '014',
      agentName: 'agy',
      lifecycle: baseLifecycle({ phase: 'finishing', step: 'awaiting-idle', wait: undefined, awaitingIdleReason: 'running build' }),
    })!
    expect(awaitingIdle.state).toBe('awaiting-idle')
    expect(awaitingIdle.primary).toBeNull()
    expect(awaitingIdle.more[0]?.label).toBe(WorktreeVocabulary.publishNowConst)

    const setupFailed = WorktreeStateCards.of({
      title: '014',
      setup: { kind: 'failed', stepTitle: 'Setup', reason: 'pnpm install exit 1', canDiscard: true },
    })!
    expect(setupFailed.state).toBe('setup-failed')
    expect(setupFailed.primary?.label).toBe(WorktreeVocabulary.retrySetupConst)
    expect(setupFailed.alternatives.map((p) => p.label)).toEqual([WorktreeVocabulary.discardWorktreeConst])
  })

  it('composes UPDATE, landing and continuation cards with live session lists and fallback notes (U10)', () => {
    const updatePending = WorktreeStateCards.of({
      title: '014',
      action: {
        kind: 'update-main', actionId: 'u1', stage: 'main-update', root: 'Q:/Work/App',
        checks: [], checkCursor: 0, rootCursor: 0, rounds: { incoming: 0, outOfDate: 0, lock: 0 },
        evidence: [], requestedBy: 'window', startedAt: 100,
      },
      liveSessions: [
        { sessionId: 's-a', title: '010 - api', number: '010' },
        { sessionId: 's-b', title: '011 - web', number: '011' },
      ],
      removableLanded: true,
    })!
    expect(updatePending.state).toBe('update-pending')
    expect(updatePending.happened).toContain('010 - api')
    expect(updatePending.happened).toContain('011 - web')
    expect(updatePending.primary).toMatchObject({ id: 'update-main', label: WorktreeVocabulary.updateMainCopyConst, confirmLive: ['s-a', 's-b'] })
    expect(updatePending.alternatives.map((p) => p.label)).toEqual([WorktreeVocabulary.laterConst])
    expect(updatePending.more.map((p) => p.label)).toEqual([WorktreeVocabulary.endSessionConst])

    const updateConflicts = WorktreeStateCards.of({
      title: '014',
      action: {
        kind: 'update-main', actionId: 'u1', stage: 'fixing', root: 'Q:/Work/App',
        checks: [], checkCursor: 0, rootCursor: 0, rounds: { incoming: 0, outOfDate: 0, lock: 0 },
        evidence: [], requestedBy: 'window', startedAt: 100,
        needs: { kind: 'conflict', reason: '1 conflict', at: 200 },
        updateProtection: { before: [], overlaps: ['a.ts'], saved: ['L:/saved/a'] },
        conflictSet: {
          readAt: 1, baseRevision: 1, revision: 2, more: 0, waited: true,
          entries: [{ path: 'a.ts', kind: 'text', shape: 'text-overlap', state: 'person', options: ['merged'], facts: {} }],
        },
      },
    })!
    expect(updateConflicts.state).toBe('update-conflicts')
    expect(updateConflicts.primary?.label).toBe(WorktreeVocabulary.resolveInEditorConst)
    expect(updateConflicts.alternatives.map((p) => p.label)).toEqual([WorktreeVocabulary.mergeWithAgentConst, WorktreeVocabulary.fixWithHelperConst])
    expect(updateConflicts.more[0]?.label).toBe(WorktreeVocabulary.showSavedCopiesConst)

    const continueFailed = WorktreeStateCards.of({
      title: '014',
      continuation: {
        actionId: 'a1', step: 'resuming', revisions: [], mainDir: 'Q:/Work/App',
        failed: { step: 'resuming', reason: 'transcript unreadable', fallback: 'linked-session' },
      },
    })!
    expect(continueFailed.state).toBe('continue-failed')
    expect(continueFailed.primary?.label).toBe(WorktreeVocabulary.continueInMainCopyConst)
    expect(continueFailed.alternatives).toMatchObject([
      { id: 'start-linked-session', label: WorktreeVocabulary.startLinkedSessionConst, note: expect.stringContaining('main copy') },
    ])

    const updateQueued = WorktreeStateCards.of({
      title: '014',
      action: {
        kind: 'update-main', actionId: 'u1', stage: 'updating', retryAt: 500, root: 'Q:/Work/App',
        checks: [], checkCursor: 0, rootCursor: 0, rounds: { incoming: 0, outOfDate: 0, lock: 0 },
        evidence: [], requestedBy: 'window', startedAt: 100,
      },
    })!
    expect(updateQueued.state).toBe('update-queued')
    expect(updateQueued.primary).toBeNull()

    const keptPublished = WorktreeStateCards.of({
      title: '014',
      lifecycle: baseLifecycle({
        phase: 'kept', step: undefined, wait: undefined,
        verified: [{ root: 'Q:/Work/App/.worktrees/014', repository: 'https://svn.example.test/repos/app', revision: 51, paths: ['a.ts'], at: 200 }],
      }),
    })!
    expect(keptPublished.state).toBe('kept-published')
    expect(keptPublished.more.some((p) => p.id === 'discard')).toBe(false)
  })

  it('composes install-failed with Fix with helper primary and Retry / Back to work alternatives (D28)', () => {
    const card = WorktreeStateCards.of({
      title: '014',
      lifecycle: baseLifecycle({
        step: 'checking',
        wait: { kind: 'install-failed', reason: 'Install setup failed: ERR_PNPM_LOCKFILE_MISMATCH. Log: C:/logs/install.log', at: 200 },
      }),
    })!
    expect(card.state).toBe('install-failed')
    expect(card.who).toBe('you')
    expect(card.happened).toBe('Install setup failed: ERR_PNPM_LOCKFILE_MISMATCH')
    expect(card.primary).toMatchObject({ id: 'solve-with-agent', label: WorktreeVocabulary.fixWithHelperConst })
    expect(card.alternatives.map((p) => p.label)).toEqual([WorktreeVocabulary.retryConst, WorktreeVocabulary.backToWorkConst])
  })

  it('composes step-limit card with Keep waiting and Stop <step>, and returns to JAMAT checking after Keep waiting (D20)', () => {
    const withLimit = baseLifecycle({
      phase: 'finishing',
      step: 'checking',
      wait: undefined,
      execution: {
        root: 'Q:/Work/App/.worktrees/014',
        checks: [{ key: 'lint', scriptId: 'checks', name: 'lint', commands: [] }],
        checkCursor: 0,
        rootCursor: 0,
        evidence: [],
        requestedBy: 'window',
        startedAt: 100,
        runId: 'run-1',
        limit: { role: 'check', runId: 'run-1', startedAt: 100, reachedAt: 100 + 20 * 60_000 },
      },
    })
    const card = WorktreeStateCards.of({ title: '014', lifecycle: withLimit })!
    expect(card.state).toBe('step-limit')
    expect(card.who).toBe('you')
    expect(card.happened).toBe('Check lint runs for 20 min.')
    expect(card.primary).toMatchObject({ id: 'keep-waiting', label: WorktreeVocabulary.keepWaitingConst, role: 'check' })
    expect(card.alternatives).toMatchObject([{ id: 'stop-step', label: 'Stop check', role: 'check', runId: 'run-1' }])
    expect(WorktreeWords.command(card.primary!)).toEqual({ operation: 'sessions.finishWorktree', body: { choice: 'commit', keepWaiting: true } })
    expect(WorktreeWords.command(card.alternatives[0]!)).toEqual({ operation: 'sessions.finishWorktree', body: { choice: 'commit', stopStep: 'check' } })

    const afterKeep = WorktreeStateCards.of({
      title: '014',
      lifecycle: {
        ...withLimit,
        execution: {
          ...withLimit.execution!,
          limit: { role: 'check', runId: 'run-1', startedAt: 100, keptUntil: 100 + 40 * 60_000 },
        },
      },
    })!
    expect(afterKeep.state).toBe('checking')
    expect(afterKeep.who).toBe('jamat')
  })

  it('composes update-backup-refused for each refusal kind and landed-backup with Restore saved changes (D22)', () => {
    const baseUpdate = {
      kind: 'update-main' as const, actionId: 'u1', stage: 'updating' as const, root: 'Q:/Work/App',
      checks: [], checkCursor: 0, rootCursor: 0, rounds: { incoming: 0, outOfDate: 0, lock: 0 },
      evidence: [], requestedBy: 'window' as const, startedAt: 100,
      needs: { kind: 'svn-failed' as const, reason: 'raw refusal detail', at: 200 },
    }
    const overLimit = WorktreeStateCards.of({
      title: '014',
      action: { ...baseUpdate, backupRefusal: { kind: 'over-limit', path: 'X/data', bytes: Math.round(9.6 * 1024 * 1024 * 1024), limit: 500 * 1024 * 1024 } },
    })!
    expect(overLimit.state).toBe('update-backup-refused')
    expect(overLimit.who).toBe('you')
    expect(overLimit.happened).toBe('X/data is 9.6 GB, over the 500 MB backup limit.')
    expect(overLimit.primary).toMatchObject({ id: 'leave-out-of-backups', label: WorktreeVocabulary.leaveOutOfBackupsConst, pattern: 'X/data' })
    expect(overLimit.alternatives.map((p) => p.label)).toEqual([WorktreeVocabulary.laterConst])
    expect(overLimit.more.map((p) => p.label)).toContain(WorktreeVocabulary.openFolderConst)
    expect(overLimit.details).toEqual({ label: 'Show svn output', text: 'raw refusal detail' })
    expect(WorktreeWords.command(overLimit.primary!)).toEqual({ operation: 'sessions.updateMain', body: { excludeFromBackups: 'X/data' } })

    const copyFailed = WorktreeStateCards.of({
      title: '014',
      action: { ...baseUpdate, backupRefusal: { kind: 'copy-failed', path: 'a.txt', code: 'ENOSPC' } },
    })!
    expect(copyFailed.state).toBe('update-backup-refused')
    expect(copyFailed.happened).toBe('Saving your changes failed: a.txt (ENOSPC).')
    expect(copyFailed.primary?.id).toBe('update-main')
    expect(copyFailed.primary?.label).toBe(WorktreeVocabulary.retryConst)

    const landedBackup = WorktreeStateCards.of({
      title: '014',
      outcome: {
        result: 'committed',
        revisions: ['https://svn.example.test/repos/app:r42'],
        main: 'none',
        worktree: 'removed',
        lines: [],
        at: 300,
        backup: { actionId: 'u1', directory: 'Q:/saved/overlap-1', files: [{ path: 'a.txt', after: 'h1' }, { path: 'b.txt', after: 'h2' }] },
      },
    })!
    expect(landedBackup.state).toBe('landed-backup')
    expect(landedBackup.who).toBeNull()
    expect(landedBackup.happened).toBe('Published r42; 2 of your changes saved in Q:/saved/overlap-1.')
    expect(landedBackup.why).toContain('until you remove this result')
    expect(landedBackup.primary).toMatchObject({ id: 'remove-row', label: 'Close' })
    expect(landedBackup.more.map((p) => p.label)).toEqual([WorktreeVocabulary.openFolderConst, WorktreeVocabulary.restoreSavedChangesConst])
    expect(WorktreeWords.command(landedBackup.more[1]!)).toEqual({ operation: 'sessions.restoreBackup', body: { actionId: 'u1' } })
  })

  it('composes landed-proven with Close, Open review (read only), and Delete leftover when removable (D23, U47)', () => {
    const proven = WorktreeStateCards.of({
      title: '014',
      landing: {
        mainCopy: 'Q:/Work/App',
        behind: 0,
        newest: ['https://svn.example.test/repos/app:r42'],
        provenAt: Date.UTC(2026, 11, 16, 10, 30),
        leftover: { path: 'App/.aidocs', removable: true },
      },
    })!
    expect(proven.state).toBe('landed-proven')
    expect(proven.who).toBeNull()
    expect(proven.happened).toMatch(/^Published r42, in the main copy since \d{2}:\d{2}\.$/)
    expect(proven.primary).toMatchObject({ id: 'close-landed', label: 'Close' })
    expect(WorktreeWords.command(proven.primary!)).toEqual({ operation: 'sessions.remove', body: {} })
    expect(proven.more.map((p) => p.id)).toEqual(['open-review-readonly', 'delete-leftover'])
    expect(WorktreeWords.command(proven.more[0]!)).toBeUndefined()
    expect(WorktreeWords.command(proven.more[1]!)).toEqual({
      operation: 'sessions.deleteLeftover',
      body: { path: 'App/.aidocs', confirm: ['App/.aidocs'] },
    })
  })

  it('composes pinned-external card naming mount, pin revision, and Drop external edits confirm (WS-EXT-01, D29)', () => {
    const card = WorktreeStateCards.of({
      title: '014',
      lifecycle: baseLifecycle({
        wait: { kind: 'pinned-external', reason: 'front is pinned at r12 and has your edits', at: 200 },
        execution: {
          root: 'Q:/Work/App/.worktrees/014', checks: [], checkCursor: 0, rootCursor: 0, evidence: [],
          requestedBy: 'window', startedAt: 100,
          pinnedExternal: { mount: 'front', pinRevision: 12, paths: ['front/a.ts', 'front/b.ts'] },
        },
      }),
    })!
    expect(card.state).toBe('pinned-external')
    expect(card.who).toBe('you')
    expect(card.happened).toBe('front is pinned at r12 and has your edits')
    expect(card.primary).toMatchObject({ id: 'open-in-vscode', label: WorktreeVocabulary.openInVsCodeConst, localOnly: true })
    expect(card.alternatives.map((p) => p.label)).toEqual([WorktreeVocabulary.recheckFilesConst, WorktreeVocabulary.backToWorkConst])
    expect(card.more.map((p) => p.label)).toEqual([
      WorktreeVocabulary.dropExternalEditsConst,
      WorktreeVocabulary.keepWorktreeConst,
      WorktreeVocabulary.discardWorktreeConst,
    ])
    const drop = card.more[0]!
    expect(drop.id).toBe('drop-external-edits')
    expect(drop.external).toBe('front')
    expect(drop.confirm).toContain('front/a.ts')
    expect(drop.confirm).toContain('front/b.ts')
    expect(WorktreeWords.command(drop)).toEqual({
      operation: 'sessions.finishWorktree',
      body: { choice: 'commit', dropExternalEdits: 'front' },
    })
  })
})
