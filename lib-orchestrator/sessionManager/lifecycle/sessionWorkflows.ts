import { FinishProjection } from '../../worktrees/worktreeFinish'
import type { SessionRecord, SessionRecordActionHistory } from '../records/sessionRecord.types'
import { SessionActionHistory } from '../records/sessionActionHistory'
import type { SessionLiveState, SessionScriptRunInfo, SessionWorkflowAction, SessionWorkflowInfo, SessionWorkflowStepState } from '../sessionManagerApi.types'
import { GitFinishWorkflow } from '../../worktrees/worktreeViews'
import { MainCopyContinuation } from '../continuation/mainCopyContinuation'
import { MainFinishWorkflow } from './mainFinishWorkflow'
import { SetupWorkflow } from './setupWorkflow'
import { SvnActionWorkflow, WorktreeStateCards, WorktreeVocabulary, WorktreeWords, type WorktreeActionEndingOptions } from '../../worktrees/worktreeViews'
import { WorktreeAgentTasks, type AgentTaskRunReader } from '../../worktrees/worktreeAgentTasks'

export class SessionWorkflows {
  static openRunIdsOf(record: SessionRecord, runs: (runId: string) => SessionRecord | null): ReadonlySet<string> {
    const section = SessionWorkflows.sectionOf(record, runs)
    const ids = new Set<string>()
    if (section?.open !== true) return ids
    const startedAt = SessionActionHistory.currentOf(record)?.startedAt ?? 0
    for (const run of record.scriptRuns ?? [])
      if (run.phase === 'after' && run.startedAt >= startedAt) ids.add(run.runId)
    const action = FinishProjection.action(record)
    if (action?.runId !== undefined) ids.add(action.runId)
    if (action?.merger !== undefined) ids.add(action.merger.runId)
    for (const pass of action?.passes ?? [])
      if (pass.startedAt >= startedAt && pass.runId !== undefined) ids.add(pass.runId)
    for (const run of record.worktreeMerge?.runs ?? []) ids.add(run.runId)
    if (record.worktreeMerge?.resolveSessionId !== undefined) ids.add(record.worktreeMerge.resolveSessionId)
    if (record.finishChecks !== undefined) ids.add(record.finishChecks.runId)
    return ids
  }

  static holdsWorktreeHistory(record: SessionRecord): boolean {
    return (record.worktreeLifecycle?.journal.length ?? 0) > 0 || record.worktree !== undefined || record.svnAction !== undefined
      || record.worktreeOutcome !== undefined && record.worktreeOutcome.worktree !== 'removed'
  }

  static endedHistoryOf(records: readonly SessionRecord[]): ReadonlySet<string> {
    const byId = new Map(records.map((record) => [record.sessionId, record]))
    const runningParents = new Set(records.filter((record) => record.scriptOf !== undefined
      && (record.life === 'live' || record.life === 'starting')).map((record) => record.scriptOf!.sessionId))
    const runs = (runId: string): SessionRecord | null => byId.get(runId) ?? null
    return new Set(records.filter((record) => (record.life === 'ended' || record.life === 'lost')
      && !SessionWorkflows.holdsWorktreeHistory(record) && !runningParents.has(record.sessionId)
      && !MainCopyContinuation.isOpen(record)
      && SessionWorkflows.sectionOf(record, runs)?.open !== true
      && !(record.pendingSetup !== undefined && SetupWorkflow.of(record, record.pendingSetup, runs)?.open === true))
      .map((record) => record.sessionId))
  }

  static sectionsOf(record: SessionRecord, runs: (runId: string) => SessionRecord | null,
    live: SessionLiveState = { kind: 'known', sessions: [] }, scripts?: readonly SessionScriptRunInfo[],
    tasks: AgentTaskRunReader = WorktreeAgentTasks.noTasks, endingOptions?: WorktreeActionEndingOptions): SessionWorkflowInfo[] {
    const sections: SessionWorkflowInfo[] = []
    const setup = record.pendingSetup === undefined ? SetupWorkflow.completedOf(record) : SetupWorkflow.of(record, record.pendingSetup, runs)
    if (setup !== null) sections.push({ ...setup, startedAt: record.createdAt })
    for (const entry of SessionActionHistory.entriesOf(record)) {
      const source: SessionRecord = { ...record, svnAction: entry.source.svnAction, worktreeMerge: entry.source.worktreeMerge,
        finishChecks: entry.source.finishChecks, worktree: entry.source.worktree, worktreeOutcome: entry.source.worktreeOutcome,
        pendingSetup: undefined, actionHistory: undefined, worktreeLifecycle: undefined,
        scriptRuns: record.scriptRuns?.filter((run) => run.startedAt <= entry.endedAt) }
      const workflow = SessionWorkflows.sectionOf(source, runs, undefined, entry.startedAt, tasks)
      if (workflow !== null) {
        const closed = SessionWorkflows.closedOf(workflow, entry, tasks)
        if (closed.kind !== 'update-main' && entry.outcome !== undefined && entry.outcome.at === record.worktreeOutcome?.at) {
          const ended = SvnActionWorkflow.endedOf(record, entry.outcome)
          closed.actions = ended.actions
          if (ended.card !== undefined) closed.card = ended.card
          if (ended.open && record.svnAction === undefined && !record.clearedWorkflowIds?.includes(closed.workflowId)) closed.open = true
        }
        sections.push(closed)
      }
    }
    const requested = scripts ?? (record.scriptRuns ?? []).map((run): SessionScriptRunInfo => ({ ...run,
      state: run.outcome, summary: run.reason ?? run.title, row: false, log: run.log.state }))
    const current = SessionWorkflows.withValidationRuns(SessionWorkflows.sectionOf(record, runs, live, undefined, tasks, endingOptions), requested)
    if (current !== null && current.workflowId !== setup?.workflowId
      && !sections.some((section) => section.workflowId === current.workflowId)) sections.push(current)
    const main = MainFinishWorkflow.of(record)
    if (main !== null) sections.push(main)
    const continuation = SessionWorkflows.continuationOf(record)
    if (continuation !== null) sections.push(continuation)
    const choice = SessionWorkflows.choiceOf(record)
    return [...sections.filter((section) => section.open || !record.clearedWorkflowIds?.includes(section.workflowId))
      .sort((left, right) => (left.startedAt ?? 0) - (right.startedAt ?? 0) || left.workflowId.localeCompare(right.workflowId)), ...choice === null ? [] : [choice]]
  }

  /**
   * A running SVN worktree session with no Finish yet offers its first two presses here, last, so
   * Finish… only opens Session actions and nothing starts before the person chooses. An ended
   * session keeps the Finish dialog, which also offers Keep.
   */
  static choiceOf(record: SessionRecord): SessionWorkflowInfo | null {
    record = FinishProjection.record(record)
    if (record.worktree?.kind !== 'svn' || record.svnAction !== undefined || record.pendingSetup !== undefined) return null
    if (record.life !== 'live' && record.life !== 'starting') return null
    // A ready or worker sync moves the lifecycle to finishing or waiting with no execution; no Finish was pressed yet.
    const state = record.worktreeLifecycle
    if (state !== undefined && state.phase !== 'active'
      && !((state.phase === 'finishing' || state.phase === 'waiting') && state.execution === undefined)) return null
    // The worker asked for Discard: the section opens on the person's confirmation, its reason in the summary.
    if (state?.wait?.kind === 'discard-requested') {
      const card = WorktreeStateCards.of({ title: record.title, lifecycle: state })
      return { ...card === null ? {} : { card }, kind: 'finish', workflowId: `choose:${record.sessionId}`, title: `Discard of ${record.title}`, badge: 'waits for you',
        summary: `The worker asks to discard this worktree: ${state.wait.reason}`, open: true, rounds: [], actions: [
          { id: 'discard', label: WorktreeVocabulary.discardWorktreeConst, primary: true, confirm: WorktreeWords.discardConfirm([]) },
          { id: 'prepare-worktree', label: WorktreeVocabulary.finishConst, primary: false },
          { id: 'keep', label: WorktreeVocabulary.keepWorktreeConst, primary: false },
        ] }
    }
    const syncedOnly = state !== undefined
      && (WorktreeWords.syncedOnly(state) || (state.phase === 'active' && state.actionId === null && state.facts.syncedAt !== undefined))
    const card = WorktreeStateCards.of({
      title: record.title,
      lifecycle: state ?? { version: 9, actionId: null, phase: 'active', outOfDate: 0, journal: [], facts: { worker: { liveness: 'alive', resumeFailures: 0 } } },
    })
    return { ...card === null ? {} : { card }, kind: 'finish', workflowId: `choose:${record.sessionId}`, title: `Finish of ${record.title}`, badge: syncedOnly ? 'synced' : 'not started',
      summary: syncedOnly ? 'Worktree synced; Finish not started.' : `${WorktreeVocabulary.finishConst} updates the worktree, runs its checks and opens the commit review. ${WorktreeVocabulary.discardWorktreeConst} removes the worktree with its changes.`,
      open: syncedOnly, rounds: [], actions: [
        { id: 'prepare-worktree', label: WorktreeVocabulary.finishConst, primary: true },
        { id: 'discard', label: WorktreeVocabulary.discardWorktreeConst, primary: false, confirm: WorktreeWords.discardConfirm([]) },
      ] }
  }

  static of(record: SessionRecord, runs: (runId: string) => SessionRecord | null, live: SessionLiveState = { kind: 'known', sessions: [] },
    tasks: AgentTaskRunReader = WorktreeAgentTasks.noTasks, endingOptions?: WorktreeActionEndingOptions): SessionWorkflowInfo | null {
    record = FinishProjection.record(record)
    if (record.svnAction !== undefined)
      return { ...SvnActionWorkflow.of(record, record.svnAction, runs, live, endingOptions), startedAt: record.svnAction.startedAt }
    const git = record.finishChecks === undefined && record.worktreeMerge === undefined ? null : GitFinishWorkflow.of(record, runs, tasks)
    if (git !== null) return { ...git, startedAt: record.worktreeMerge?.startedAt ?? record.finishChecks?.startedAt, endedAt: record.worktreeMerge?.endedAt }
    const before = record.pendingSetup === undefined ? null : SetupWorkflow.of(record, record.pendingSetup, runs)
    if (before !== null) return before
    const unreadable = SvnActionWorkflow.unreadableOf(record)
    if (unreadable !== null) return unreadable
    const discardReq = SvnActionWorkflow.discardRequestedOf(record)
    if (discardReq !== null) return discardReq
    const lost = SvnActionWorkflow.workerLostOf(record)
    if (lost !== null) return lost
    return record.worktreeOutcome === undefined ? null
      : { ...SvnActionWorkflow.endedOf(record, record.worktreeOutcome), startedAt: record.worktreeOutcome.at }
  }

  private static continuationOf(record: SessionRecord): SessionWorkflowInfo | null {
    const c = record.continuation
    if (c === undefined || c.delivered === true) return null
    const workflowId = `continuation:${record.sessionId}:${c.actionId}`
    if (c.failed !== undefined) {
      const card = WorktreeStateCards.of({ title: record.title, continuation: c })
      const actions: SessionWorkflowAction[] = [
        { id: 'continue-main', label: WorktreeVocabulary.continueInMainCopyConst, primary: true, command: { operation: 'sessions.retryContinuation', body: {} } },
        ...c.failed.fallback === 'linked-session'
          ? [{ id: 'start-linked-session' as const, label: WorktreeVocabulary.startLinkedSessionConst, primary: false, command: { operation: 'sessions.startLinkedContinuation' as const, body: {} } }]
          : [],
      ]
      return {
        ...card === null ? {} : { card },
        kind: 'finish',
        workflowId,
        title: 'Continue in main copy',
        badge: 'waits for you',
        summary: `Continue in main copy (${c.failed.step} failed): ${c.failed.reason}`,
        open: true,
        rounds: [],
        actions,
      }
    }
    let summary: string
    switch (c.step) {
      case 'awaiting-update': summary = 'Waiting for the main copy update to finish cleanly before continuing in the main copy.'; break
      case 'converting': summary = 'Converting the session to run in the main copy.'; break
      case 'moving': summary = 'Moving the conversation to the main copy.'; break
      case 'resuming': summary = 'Resuming the conversation in the main copy.'; break
      case 'delivering': summary = 'Delivering the testing prompt to the resumed session.'; break
      default: throw new Error(`Unknown continuation step: ${JSON.stringify(c.step satisfies never)}`)
    }
    const waitingUpdate = c.step === 'awaiting-update' && record.svnAction?.needs !== undefined
    const card = WorktreeStateCards.of({ title: record.title, continuation: c })
    return {
      ...card === null ? {} : { card },
      kind: 'finish',
      workflowId,
      title: 'Continue in main copy',
      badge: waitingUpdate ? 'waits for you' : 'running',
      summary,
      open: true,
      rounds: [],
      actions: [],
    }
  }

  /**
   * `startedAt`: when a closed history entry began. Its source holds no lifecycle and no outcome, so
   * the offer of an UPDATE after a Finish would otherwise date from the Finish (UA1-J09-11).
   */
  private static sectionOf(record: SessionRecord, runs: (runId: string) => SessionRecord | null, live: SessionLiveState = { kind: 'known', sessions: [] },
    startedAt?: number, tasks: AgentTaskRunReader = WorktreeAgentTasks.noTasks, endingOptions?: WorktreeActionEndingOptions): SessionWorkflowInfo | null {
    record = FinishProjection.record(record)
    if (record.svnAction !== undefined) {
      const action = record.svnAction
      const current = SessionActionHistory.currentOf(record)!
      const start = startedAt ?? current.startedAt
      const update = action.kind === 'update-main' || action.stage === 'main-update'
      const shownStart = startedAt ?? (update ? (action.stageAt ?? action.needs?.at ?? start) : start)
      const first = action.passes?.findIndex((pass) => pass.stage === 'main-update') ?? -1
      const source = update ? { ...action, kind: 'update-main' as const,
        passes: first < 0 ? action.kind === 'finish' ? [] : action.passes : action.passes!.slice(first), startedAt: shownStart,
        ...action.kind === 'finish' && first < 0 ? { stageAt: shownStart } : {} } : action
      return { ...SvnActionWorkflow.of(record, source, runs, live, endingOptions), workflowId: current.key, startedAt: shownStart }
    }
    const git = GitFinishWorkflow.sectionOf(record, runs, tasks)
    const workflow = git === null ? SessionWorkflows.of(record, runs, live, tasks, endingOptions) : { ...git,
      startedAt: record.worktreeMerge?.startedAt ?? record.finishChecks?.startedAt, endedAt: record.worktreeMerge?.endedAt }
    return workflow?.workflowId === `ended:${record.worktreeOutcome?.at}`
      && record.actionHistory?.some((entry) => entry.outcome?.at === record.worktreeOutcome?.at) ? null : workflow
  }

  /**
   * A closed agent step gets the log of its run, except a run that is an agent task: it keeps no
   * script log, and its step keeps opening the task's pane instead.
   */
  private static closedOf(workflow: SessionWorkflowInfo, entry: SessionRecordActionHistory, tasks: AgentTaskRunReader): SessionWorkflowInfo {
    const completed = entry.source.svnAction?.stage === 'recording' || entry.source.worktreeMerge?.endedAt !== undefined
      || entry.source.worktreeMerge === undefined && entry.source.finishChecks?.result?.kind === 'passed'
    const stopped = entry.source.svnAction === undefined ? null : SvnActionWorkflow.failureOf(entry.source.svnAction)
    const failed = entry.outcome?.result === 'failed' || entry.source.worktreeMerge?.failure !== undefined || stopped !== null
    return { ...workflow, card: undefined, workflowId: entry.key, startedAt: entry.startedAt, endedAt: entry.endedAt, open: false,
      badge: failed ? 'failed' : completed ? 'completed' : 'ended',
      summary: entry.outcome?.lines[0] ?? stopped ?? (completed ? 'Action completed' : SessionWorkflows.endedSummaryOf(entry)), actions: [],
      rounds: workflow.rounds.map((round) => ({ ...round, steps: round.steps.map((step) => {
        const state = step.state
        let closed: SessionWorkflowStepState
        switch (state) {
          case 'running': closed = failed ? 'failed' : completed ? 'done' : 'skipped'; break
          case 'pending': closed = 'skipped'; break
          case 'waits': closed = 'skipped'; break
          case 'done': case 'failed': case 'skipped': closed = state; break
          default: throw new Error(`Unknown workflow state: ${JSON.stringify(state satisfies never)}`)
        }
        const task = step.target.kind === 'agent' && tasks(step.target.runId) !== null
        return { ...step, state: closed, endedAt: step.endedAt ?? (step.startedAt === null ? null : entry.endedAt),
          body: step.body?.kind === 'commit' || step.body?.kind === 'sessions' ? undefined
            : step.body?.kind === 'conflicts' ? { ...step.body, readOnly: true as const }
              : step.target.kind === 'agent' && !task ? { kind: 'log' as const, runId: step.target.runId } : step.body,
          target: step.target.kind === 'conflicts' || step.target.kind === 'agent' && !task ? { kind: 'none' as const } : step.target }
      }) })) }
  }

  private static endedSummaryOf(entry: SessionRecordActionHistory): string {
    const ending = entry.ending
    switch (ending) {
      case undefined: return 'Action ended'
      case 'checks-stopped': return 'Checks stopped. The session went back to work.'
      case 'back-to-work': return 'Finish stopped. The session went back to work.'
      default: throw new Error(`Unknown action ending: ${JSON.stringify(ending satisfies never)}`)
    }
  }

  /**
   * A requested run can start only inside the session's place, its worktree, so every one still
   * running holds the worktree being validated; the validation names each with its Stop.
   */
  private static withValidationRuns(section: SessionWorkflowInfo | null, requested: readonly SessionScriptRunInfo[]): SessionWorkflowInfo | null {
    const running = requested.filter((run) => run.phase === 'inner' && run.state === 'running')
    if (section?.validation === undefined || running.length === 0) return section
    return { ...section, validation: { ...section.validation, runs: running.map((run) => ({ runId: run.runId, title: run.title,
      startedAt: run.startedAt, stop: SessionWorkflows.stopOf(run.runId) })) } }
  }

  private static stopOf(runId: string): SessionWorkflowAction {
    return { id: 'stop-run', label: 'Stop', primary: false, runId }
  }
}
