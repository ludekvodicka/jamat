import type { SessionRecordsStore } from '../../sessionManager/worktreeSessionRecords'
import type { WorkerHandoffs } from '../../sessionManager/worktreeSessionRuntime'
import type { WorktreeActor } from '../worktreeState'
import { WorktreeVocabulary } from '../view/worktreeVocabulary'
import { WaitHelperLink } from './waitHelperLink'

export class ChecksStep {
  private readonly records: SessionRecordsStore
  private readonly handoffs: Pick<WorkerHandoffs, 'checksFailed' | 'notifyCaller'>

  constructor(records: SessionRecordsStore, handoffs: ChecksStep['handoffs']) {
    this.records = records
    this.handoffs = handoffs
  }

  async recordChanges(sessionId: string, before: Readonly<Record<string, string>>, after: Readonly<Record<string, string>>): Promise<void> {
    if (!await this.records.update(sessionId, (record) => {
      const state = record.worktreeLifecycle
      if (state === undefined) return null
      const baseline = { ...record.worktree?.setupBaseline?.hashes, ...state.checkBaseline }
      const produced = Object.fromEntries(Object.entries(after).filter(([path, hash]) => hash !== before[path]
        && (before[path] === undefined || baseline[path] === before[path])))
      return { ...record, worktreeLifecycle: { ...state, checkBaseline: { ...state.checkBaseline, ...produced } } }
    })) throw new Error('The changes produced by checks could not be saved')
  }

  /**
   * True when a failed check waits for the person, who answers with Retry checks, Accept failed checks,
   * Solve with agent or Back to work: a Finish the person holds, or a check somebody stopped. Only an
   * agent's Finish hands the log to its worker by itself. In worktree 103 the person stopped a hanging
   * install and the Finish ended with nothing to press (J17). The result, the cleared run and the wait
   * are one write: a restart between two writes ran the checks again without waiting.
   */
  async complete(sessionId: string, result: { passed: boolean; logPath: string; at: number },
    failure?: { check: string; reason: string; stopped: boolean; lastLine?: string | null }): Promise<boolean> {
    const owner = this.records.get(sessionId)?.worktreeLifecycle?.owner
    const waits = !result.passed && (failure?.stopped === true || owner === 'person' || owner === 'remote-person')
    const reason = failure === undefined ? '' : ChecksStep.failedReasonOf(failure.check, failure.reason, result.logPath, failure.lastLine)
    if (!await this.records.update(sessionId, (record) => {
      const state = record.worktreeLifecycle
      if (state?.step !== 'checking') return null
      const checks = { ...result, overridden: false, configured: (state.execution?.checks.length ?? 0) > 0 }
      const facts = { ...state.facts, worker: { ...state.facts.worker, ready: undefined } }
      const execution = result.passed || state.execution === undefined ? state.execution
        // No check runs in the wait, so its step limit goes too; otherwise it would turn the card into step-limit 20 minutes later.
        : { ...state.execution, runId: undefined, verdict: undefined, limit: undefined, checkBefore: undefined, checkCursor: 0 }
      const keepRebaseApproval = result.passed && state.rebase !== undefined && state.approvedAt !== undefined && state.review !== undefined
      const next = waits
        ? { ...state, version: state.version + 1, checks, review: undefined, approvedAt: undefined, rebase: undefined, facts, execution,
          // A lost worker's wait keeps its Resume worker; Retry checks follows once it is answered.
          ...state.wait?.kind === 'worker-lost' ? {} : { phase: 'waiting' as const, wait: { kind: 'checks-failed' as const, reason, at: result.at } } }
        : keepRebaseApproval
          ? { ...state, version: state.version + 1, phase: 'finishing' as const, step: 'awaiting-idle' as const, wait: undefined,
            checks, rebase: undefined, facts, execution }
          : { ...state, version: state.version + 1,
            phase: result.passed ? 'finishing' as const : 'active' as const, step: result.passed ? 'reviewing' as const : undefined, wait: undefined,
            checks, review: undefined, approvedAt: undefined, rebase: undefined, facts, execution }
      return { ...record, worktreeLifecycle: WaitHelperLink.relinkLifecycle(state, next, (id) => WaitHelperLink.isLive(this.records, id)) }
    })) throw new Error('The check result could not be saved')
    if (waits) await this.handoffs.notifyCaller(sessionId, `checks-failed: ${reason}`)
    else if (!result.passed)
      await this.handoffs.checksFailed(sessionId, result.at, result.logPath)
    return waits
  }

  /** The words of a failed-check wait: which check, why, its last error line when present, its log and what answers it. */
  static failedReasonOf(check: string, reason: string, logPath: string, lastLine?: string | null): string {
    const line = lastLine?.trim() ?? ''
    const output = line === '' ? '' : ` Last output: ${line.endsWith('.') ? line : `${line}.`}`
    return `The check ${check} did not pass: ${reason}.${output} Log: ${logPath}. Press ${WorktreeVocabulary.runChecksAgainConst}, `
      + `${WorktreeVocabulary.publishDespiteFailedChecksConst}, ${WorktreeVocabulary.fixWithHelperConst}, or ${WorktreeVocabulary.backToWorkConst} to send the log to the worker.`
  }

  async override(sessionId: string, actor: WorktreeActor): Promise<boolean> {
    if (actor !== 'person' && actor !== 'remote-person') return false
    return this.records.update(sessionId, (record) => {
      const state = record.worktreeLifecycle
      if (state?.checks?.passed !== false) return null
      return { ...record, worktreeLifecycle: { ...state, version: state.version + 1, phase: 'finishing', step: 'reviewing', wait: undefined,
        checks: { ...state.checks, overridden: true } } }
    })
  }
}
