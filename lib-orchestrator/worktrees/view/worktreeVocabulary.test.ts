import { describe, expect, it } from 'vitest'

import type { SessionRecord, SessionRecordSvnAction } from '../../sessionManager/records/sessionRecord.types'
import type { SessionWorkflowAction } from '../../sessionManager/sessionManagerApi.types'
import { SessionWorkflows } from '../../sessionManager/lifecycle/sessionWorkflows'
import { SetupWorkflow } from '../../sessionManager/lifecycle/setupWorkflow'
import type { WorktreeLifecycle, WorktreeWaitKind } from '../worktreeState'
import { SvnConflictWords } from '../conflicts/svnConflictWords'
import { ChecksStep } from '../finish/checksStep'
import { ConflictStep } from '../finish/conflictStep'
import { SvnActionWorkflow } from './svnActionWorkflow'
import { WorktreeVocabulary } from './worktreeVocabulary'
import { WorktreeWords } from './worktreeWords'

const baseLifecycle: WorktreeLifecycle = {
  version: 1,
  actionId: 'finish-1',
  phase: 'waiting',
  step: 'syncing',
  outOfDate: 0,
  journal: [],
  facts: { worker: { liveness: 'alive', resumeFailures: 0 } },
}

const execution = {
  root: 'Q:/Work/.worktrees/w1',
  checks: [{ key: 'lint', scriptId: 'checks' as const, name: 'lint', commands: [] }],
  checkCursor: 0,
  rootCursor: 0,
  evidence: [],
  requestedBy: 'window' as const,
  startedAt: 1,
}

const review = {
  version: 2,
  selection: ['a.ts'],
  hashes: { 'a.ts': 'h1' },
  message: '[App] Change',
  source: 'person-local' as const,
  acknowledged: [],
  headMovedBy: 0,
}

const prepared = {
  format: 1 as const,
  manifest: 'm',
  content: 'c',
  metadata: 'md',
  commands: 'cmd',
  checks: 'passed' as const,
  checkedAt: 10,
  attempt: 1,
}

const textConflictSet = {
  readAt: 1,
  baseRevision: 1,
  revision: 2,
  more: 0,
  entries: [{
    path: 'a.ts',
    kind: 'text' as const,
    shape: 'text-overlap' as const,
    state: 'person' as const,
    options: ['merged' as const],
    facts: {},
  }],
}

/**
 * Canonical operation key for the WS-UI-03 label sweep.
 * Distinct semantic actions must never share a label, and one semantic action must never have two labels.
 */
function operationKeyOf(action: SessionWorkflowAction): string {
  switch (action.id) {
    case 'cancel-setup':
    case 'discard':
      return 'discard-worktree'
    case 'prepare-worktree':
      return action.label === WorktreeVocabulary.finishConst ? 'finish:start' : 'finish:restart'
    case 'finish-again': {
      if (action.requiresCommit) {
        if (action.ending === 'remove') return 'publish:remove'
        if (action.ending === 'continue') return 'publish:continue'
        if (action.ending === 'keep') return 'publish:keep'
        return action.label === WorktreeVocabulary.completeWithoutCommitConst ? 'publish:empty' : 'finish:start'
      }
      if (action.confirmWorking) return 'finish:sync-now'
      if (action.label === WorktreeVocabulary.finishConst) return 'finish:start'
      if (action.label === WorktreeVocabulary.runChecksAgainConst) return 'finish:checks'
      if (action.label === WorktreeVocabulary.checkConflictsConst) return 'finish:conflicts'
      if (action.label === WorktreeVocabulary.recheckFilesConst) return 'finish:recheck'
      if (action.label === WorktreeVocabulary.verifyAgainConst) return 'finish:verify'
      if (action.label === WorktreeVocabulary.syncAndCheckAgainConst) return 'finish:sync-and-check'
      if (action.label === WorktreeVocabulary.publishTheRestConst) return 'finish:publish-rest'
      if (action.label === WorktreeVocabulary.tryRemovalAgainConst) return 'finish:retry-removal'
      if (action.label === WorktreeVocabulary.retryAfterSignInConst) return 'finish:retry-auth'
      return 'finish:retry'
    }
    case 'refresh-preparation':
      if (action.label === WorktreeVocabulary.readInputsAgainConst) return 'refresh:inputs'
      if (action.label === WorktreeVocabulary.installAndContinueConst) return 'refresh:install'
      return 'finish:recheck'
    case 'confirm-environment':
      return action.label === WorktreeVocabulary.confirmChecksPolicyConst ? 'confirm-environment:policy' : 'confirm-environment:ready'
    case 'resolve-with-agent':
      return 'merge-with-agent'
    case 'update-main':
      return action.label === WorktreeVocabulary.mergeWithAgentConst ? 'merge-with-agent' : 'update-main'
    case 'stop-agent':
      return `stop:${action.label}`
    case 'stop-run':
      return `stop:${action.label}`
    case 'stop-step':
      return `stop:${action.label}`
    case 'stop-holders':
      return 'stop-holders'
    default:
      return action.id
  }
}

describe('WorktreeVocabulary', () => {
  it('WS-UI-03: every lifecycle, UPDATE, landed and setup fixture uses one label per operation with no collisions', () => {
    const waitKinds: readonly WorktreeWaitKind[] = [
      'review', 'waiting-for-review', 'conflict-person', 'checks-failed', 'repository-busy',
      'published-with-differences', 'worker-lost', 'changed-outside', 'removal-blocked',
      'host-unhealthy', 'svn-failed', 'locked', 'auth', 'pinned-external',
      'partially-landed', 'never-started', 'worker-busy', 'discard-requested', 'install-failed',
    ]

    const allActions: { source: string; action: SessionWorkflowAction }[] = []
    const collect = (source: string, actions: readonly SessionWorkflowAction[]) => {
      for (const action of actions) allActions.push({ source, action })
    }

    for (const kind of waitKinds) {
      collect(`wait:${kind}`, WorktreeWords.actions({ ...baseLifecycle, wait: { kind, reason: 'reason', at: 1 } }))
    }
    collect('unreadable', WorktreeWords.presentation({ ...baseLifecycle, unreadable: 'corrupt' }).actions ?? [])
    collect('kept', WorktreeWords.actions({ ...baseLifecycle, phase: 'kept', step: undefined, execution }))
    collect('waiting-no-step', WorktreeWords.actions({ ...baseLifecycle, phase: 'waiting', step: undefined }))
    collect('stopped-failure', WorktreeWords.actions({ ...baseLifecycle, stoppedFailure: 'stopped' }))
    collect('env-ready', WorktreeWords.actions({ ...baseLifecycle, environment: { inputs: 'h1', at: 1, source: 'setup', pending: true, paths: ['package.json'] } }))
    collect('env-policy', WorktreeWords.actions({ ...baseLifecycle, environment: { inputs: 'h1', at: 1, source: 'setup', pending: true, paths: ['.worktree.json'], checksPolicy: 'h2' } }))
    collect('worker-resolving', WorktreeWords.actions({
      ...baseLifecycle,
      step: 'worker-resolving',
      wait: { kind: 'conflict-person', reason: '1 conflict', at: 1 },
      syncConflictSet: textConflictSet,
      execution: { ...execution, merger: { runId: 'm1', setAt: 1, startedAt: 2 } },
    }))
    collect('worker-resolving-ended', WorktreeWords.actions({
      ...baseLifecycle,
      step: 'worker-resolving',
      wait: { kind: 'conflict-person', reason: '1 conflict', at: 1 },
      syncConflictSet: textConflictSet,
      execution: { ...execution, merger: { runId: 'm1', setAt: 1, startedAt: 2, endedAt: 3 } },
    }))
    collect('review-ready', WorktreeWords.actions(
      { ...baseLifecycle, step: 'reviewing', review, preparation: prepared, wait: { kind: 'review', reason: 'ready', at: 1 } },
      { continueOffer: { ok: true }, defaultEnding: 'remove' },
    ))
    collect('review-empty', WorktreeWords.actions({ ...baseLifecycle, step: 'reviewing', review: { ...review, selection: [] }, preparation: prepared, wait: { kind: 'review', reason: 'ready', at: 1 } }))
    collect('checking-running', WorktreeWords.actions({ ...baseLifecycle, phase: 'finishing', step: 'checking', wait: undefined, execution: { ...execution, runId: 'r1' } }))
    collect('install-running', WorktreeWords.actions({
      ...baseLifecycle, phase: 'finishing', step: 'checking', wait: undefined,
      execution: { ...execution, runId: 'r1', refresh: { steps: [{ key: 'i', scriptId: 'setup', name: 'setup', commands: [] }], cursor: 0, paths: [] } },
    }))
    collect('removal-holders', WorktreeWords.actions({
      ...baseLifecycle, step: 'removing', wait: { kind: 'removal-blocked', reason: 'in use', at: 1 },
      execution: { ...execution, removalHolders: [{ pid: 100, name: 'node.exe', startedAt: 5, reasons: ['executable'] }] },
    }))
    collect('syncing-idle', WorktreeWords.actions({ ...baseLifecycle, phase: 'finishing', step: 'syncing', wait: undefined, awaitingIdleReason: 'working' }))
    collect('awaiting-idle', WorktreeWords.actions({ ...baseLifecycle, phase: 'finishing', step: 'awaiting-idle', wait: undefined, awaitingIdleReason: 'working' }))
    collect('synced-only', WorktreeWords.actions({ ...baseLifecycle, phase: 'finishing', step: 'checking', wait: undefined, execution: undefined }))
    collect('finishing-no-exec', WorktreeWords.actions({ ...baseLifecycle, phase: 'finishing', step: 'syncing', wait: undefined, execution: undefined }))
    collect('confirm-stopped', WorktreeWords.actions({
      ...baseLifecycle, step: 'checking', execution: { ...execution, runId: 'r1', stopRefusedRunId: 'r1', stopRefusedPress: 'back-to-work' },
    }))

    const baseRecord: SessionRecord = {
      sessionId: 's1', title: 'Work', kind: 'agent', createdAt: 0, life: 'live', binding: null,
      directory: { mode: 'adHoc', path: 'Q:/Work/.worktrees/w1' },
      worktree: { kind: 'svn', worktreePath: 'Q:/Work/.worktrees/w1', repositoryRoot: 'Q:/Work', branch: 'svn://r', baseCommit: '1' },
    }
    collect('choice-live', SessionWorkflows.choiceOf({ ...baseRecord, worktreeLifecycle: { ...baseLifecycle, phase: 'active', step: undefined, wait: undefined } })?.actions ?? [])
    collect('choice-discard-req', SessionWorkflows.choiceOf({ ...baseRecord, worktreeLifecycle: { ...baseLifecycle, step: undefined, wait: { kind: 'discard-requested', reason: 'done', at: 1 } } })?.actions ?? [])
    collect('setup-approval', SetupWorkflow.of(baseRecord, { setupSessionId: 'st1', agreement: { hash: 'h', commands: ['pnpm i'] } }, () => null)?.actions ?? [])
    collect('setup-failed', SetupWorkflow.of({ ...baseRecord, life: 'ended' }, { setupSessionId: 'st1' }, () => null)?.actions ?? [])

    const baseAction: SessionRecordSvnAction = {
      kind: 'finish', actionId: 'a1', stage: 'main-update', root: 'Q:/Work/.worktrees/w1',
      checks: [], checkCursor: 0, rootCursor: 0, rounds: { incoming: 0, outOfDate: 0, lock: 0 },
      evidence: [], requestedBy: 'window', startedAt: 1,
    }
    const retired = { worktreePath: 'Q:/Work/.worktrees/w1', kind: 'svn' as const, revisions: [], removedAt: 2, ownerDir: 'Q:/Work', landed: [{ repository: 'svn://r', revision: 5, label: 'receipt' as const }] }
    collect('update-main-pending', SvnActionWorkflow.of({ ...baseRecord, life: 'ended', worktree: undefined, retiredWorktree: retired }, baseAction, () => null).actions)
    collect('update-main-agent', SvnActionWorkflow.of(baseRecord, {
      ...baseAction, kind: 'update-main', stage: 'updating', resolverSpent: true,
      needs: { kind: 'conflict', reason: 'conflict', at: 2 }, conflictSet: textConflictSet,
    }, () => null).actions)
    collect('update-main-resolving', SvnActionWorkflow.of(baseRecord, { ...baseAction, kind: 'update-main', stage: 'resolving', runId: 'm1' }, () => null).actions)
    collect('legacy-changes', SvnActionWorkflow.of(baseRecord, { ...baseAction, stage: 'changes' }, () => null).actions)
    collect('legacy-discard', SvnActionWorkflow.of(baseRecord, { ...baseAction, kind: 'discard', stage: 'removing', needs: { kind: 'removal-blocked', reason: 'busy', at: 2 } }, () => null).actions)

    const labelToOp = new Map<string, string>()
    const opToLabel = new Map<string, string>()
    for (const { source, action } of allActions) {
      const op = operationKeyOf(action)
      const prevOp = labelToOp.get(action.label)
      expect(prevOp === undefined || prevOp === op, `Label "${action.label}" mapped to both "${prevOp}" and "${op}" (${source})`).toBe(true)
      labelToOp.set(action.label, op)
      if (op !== 'stop-holders') {
        const prevLabel = opToLabel.get(op)
        expect(prevLabel === undefined || prevLabel === action.label, `Operation "${op}" had two labels: "${prevLabel}" and "${action.label}" (${source})`).toBe(true)
        opToLabel.set(op, action.label)
      }
    }

    const forbidden = ['Try again', 'Check again', 'Retry checks', 'Commit & merge', 'Solve with agent', 'Resolve with agent',
      'Recheck local changes', 'Update and prepare again', 'Inspect worktree', 'Inspect preserved worktree',
      'Accept failed checks', 'Discard again', 'Continue remaining repositories', 'Publish verified changes',
      'Check worker idle', 'Try again after repair', 'Inspect and resume saved operation', 'Confirm validation configuration',
      'Stop these programs and try again', 'Cancel']
    for (const { source, action } of allActions) {
      expect(forbidden, `Old label "${action.label}" found in ${source}`).not.toContain(action.label)
    }
  })

  it('names each finish-again press by the step it reruns', () => {
    expect(WorktreeWords.actions({ ...baseLifecycle, wait: { kind: 'checks-failed', reason: 'lint', at: 1 } })[0].label)
      .toBe(WorktreeVocabulary.runChecksAgainConst)
    expect(WorktreeWords.actions({ ...baseLifecycle, step: 'worker-resolving', wait: { kind: 'conflict-person', reason: '1 conflict', at: 1 } })[0].label)
      .toBe(WorktreeVocabulary.checkConflictsConst)
    expect(WorktreeWords.actions({ ...baseLifecycle, step: 'reviewing', wait: { kind: 'review', reason: 'edited', at: 1 } }).find((a) => a.id === 'refresh-preparation')?.label)
      .toBe(WorktreeVocabulary.recheckFilesConst)
    expect(WorktreeWords.actions({ ...baseLifecycle, wait: { kind: 'changed-outside', reason: 'edited', at: 1 } })[0].label)
      .toBe(WorktreeVocabulary.recheckFilesConst)
  })

  it('gives setup Cancel the Discard worktree… label with confirmation', () => {
    const record: SessionRecord = {
      sessionId: 's1', title: 'Work', kind: 'agent', createdAt: 0, life: 'starting', binding: null,
      directory: { mode: 'adHoc', path: 'Q:/Work/.worktrees/w1' },
      worktree: { kind: 'svn', worktreePath: 'Q:/Work/.worktrees/w1', repositoryRoot: 'Q:/Work', branch: 'svn://r', baseCommit: '1' },
    }
    const workflow = SetupWorkflow.of(record, { setupSessionId: 'st1', agreement: { hash: 'h', commands: ['pnpm i'] } }, () => null)!
    const cancel = workflow.actions.find((action) => action.id === 'cancel-setup')!
    expect(cancel.label).toBe(WorktreeVocabulary.discardWorktreeConst)
    expect(cancel.confirm).toContain('Discard this worktree')
  })

  it('uses Merge with agent for merger/resolver and Fix with helper for the visible helper', () => {
    const conflict = {
      ...baseLifecycle,
      step: 'worker-resolving' as const,
      wait: { kind: 'conflict-person' as const, reason: '1 conflict', at: 1 },
      syncConflictSet: textConflictSet,
      execution,
    }
    expect(WorktreeWords.actions(conflict).find((a) => a.id === 'resolve-with-agent')?.label)
      .toBe(WorktreeVocabulary.mergeWithAgentConst)
    expect(WorktreeWords.actions({ ...baseLifecycle, wait: { kind: 'checks-failed', reason: 'lint', at: 1 } }).find((a) => a.id === 'solve-with-agent')?.label)
      .toBe(WorktreeVocabulary.fixWithHelperConst)
  })

  it('uses only WorktreeVocabulary labels in wait reasons', () => {
    const reasons = [
      ChecksStep.failedReasonOf('lint', 'exited with 1', '/logs/lint.log', 'err'),
      WorktreeWords.incomingWaits(['a.ts']),
      WorktreeWords.reviewChanged(['a.ts']),
      WorktreeWords.refusedOf('Refused: conflict'),
      WorktreeWords.syncBusyOf('working'),
      WorktreeWords.idleWaitOf({ ...baseLifecycle, phase: 'finishing', step: 'awaiting-idle', wait: undefined, awaitingIdleReason: 'working' })!,
      WorktreeWords.idleWaitOf({ ...baseLifecycle, phase: 'finishing', step: 'syncing', wait: undefined, awaitingIdleReason: 'working' })!,
      SvnConflictWords.reasonOf(textConflictSet, `press ${WorktreeVocabulary.checkConflictsConst}`),
      SvnConflictWords.agentReasonOf(textConflictSet),
      ConflictStep.confirmStoppedConst,
    ]
    const oldLabels = ['Retry checks', 'Check again', 'Solve with agent', 'Resolve with agent', 'Recheck local changes',
      'Update and prepare again', 'Publish anyway', 'I stopped the processes manually', 'Stop these programs and try again']
    for (const reason of reasons) {
      for (const old of oldLabels) expect(reason).not.toContain(old)
    }
    expect(reasons[0]).toContain(WorktreeVocabulary.runChecksAgainConst)
    expect(reasons[0]).toContain(WorktreeVocabulary.fixWithHelperConst)
    expect(reasons[0]).toContain(WorktreeVocabulary.backToWorkConst)
    expect(reasons[7]).toContain(WorktreeVocabulary.checkConflictsConst)
  })
})
