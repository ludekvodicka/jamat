import { posix } from 'node:path'
import type { SessionRecord, SessionRecordSvnAction } from '../../sessionManager/worktreeSessionRecords'
import { SvnFailures, type SvnFailureClass } from '../../svn/svnFailures'
import { WorktreeCardCauses } from '../view/worktreeCardCauses'
import type { SvnStepKind, WorktreeLifecycle, WorktreeWaitFailure } from '../worktreeState'
import { FinishProjection } from './finishProjection'
import type { FinishDriverDeps } from './finishDriver.types'
import { WaitHelperLink } from './waitHelperLink'

export class FinishState {
  private readonly deps: Pick<FinishDriverDeps, 'changed' | 'handoffs' | 'now' | 'records' | 'results' | 'svn'>

  constructor(deps: Pick<FinishDriverDeps, 'changed' | 'handoffs' | 'now' | 'records' | 'results' | 'svn'>) {
    this.deps = deps
  }

  async write(sessionId: string, update: (state: WorktreeLifecycle) => WorktreeLifecycle, increment = true): Promise<void> {
    if (!await this.deps.records.update(sessionId, (record) => {
      const before = record.worktreeLifecycle
      if (before === undefined) return null
      const next = WaitHelperLink.relinkLifecycle(before, update(before), (id) => WaitHelperLink.isLive(this.deps.records, id))
      return { ...record, worktreeLifecycle: { ...next, version: before.version + (increment ? 1 : 0) } }
    })) throw new Error('The Finish lifecycle could not be saved')
    this.deps.changed()
  }

  /** `write` together with the record of the run it names, so no reader sees one without the other. */
  async writeWithRun(sessionId: string, run: SessionRecord, update: (state: WorktreeLifecycle) => WorktreeLifecycle): Promise<void> {
    if (!await this.deps.records.putWith(run, sessionId, (record) => record.worktreeLifecycle === undefined ? null : {
      ...record, worktreeLifecycle: { ...update(record.worktreeLifecycle), version: record.worktreeLifecycle.version + 1 },
    })) throw new Error(`The run ${run.sessionId} could not be saved`)
    this.deps.changed()
  }

  /**
   * `continued`: the same wait goes on with new words, such as a removal Jamat retried by itself; it
   * keeps its first time, and the caller, who heard of it then, is not told again.
   */
  async wait(
    sessionId: string,
    kind: NonNullable<WorktreeLifecycle['wait']>['kind'],
    reason: string,
    continued = false,
    failure?: WorktreeWaitFailure,
  ): Promise<void> {
    const before = this.deps.records.get(sessionId)?.worktreeLifecycle
    const prior = before?.wait
    if (prior?.kind === 'worker-lost') return
    const at = kind === 'waiting-for-review' && before?.execution?.reviewWaitAt !== undefined ? before.execution.reviewWaitAt
      : prior?.kind === kind && (continued || prior.reason === reason) ? prior.at : this.deps.now()
    // A liveness poll can replace the wait while this Finish write is queued.
    await this.write(sessionId, (state) => {
      if (state.wait?.kind === 'worker-lost') return state
      return {
        ...state,
        phase: 'waiting',
        wait: { kind, reason, at, ...failure === undefined ? {} : { failure } },
        ...(kind === 'waiting-for-review' ? { execution: { ...state.execution!, reviewWaitAt: at } } : {}),
        ...(state.review === undefined ? {} : { review: { ...state.review, version: state.version + 1 } }),
      }
    })
    if (this.deps.records.get(sessionId)?.worktreeLifecycle?.wait?.kind === 'worker-lost') return
    if (prior?.at !== at && !(kind === 'waiting-for-review' && before?.execution?.reviewWaitAt === at)) await this.deps.handoffs.notifyCaller(sessionId, `${kind}: ${reason}`)
  }

  /** The one writer of svn waits for sync, commit and UPDATE (D19, S7). */
  static svnWaitOf(failure: WorktreeWaitFailure, output: string, at: number): NonNullable<WorktreeLifecycle['wait']> {
    switch (failure.class) {
      case 'auth': case 'forbidden': return { kind: 'auth', reason: output, at, failure }
      case 'locked': return { kind: 'locked', reason: output, at, failure }
      case 'locked-by-user': case 'network': case 'conflict': case 'other': return { kind: 'svn-failed', reason: output, at, failure }
      case 'out-of-date': throw new Error('An out-of-date commit starts a round (D16), not a wait')
      default: throw new Error(`Unknown SVN failure class: ${JSON.stringify(failure.class satisfies never)}`)
    }
  }

  /** Composes structured `WorktreeWaitFailure` facts from raw svn output and step context (D19). */
  static failureOf(
    output: string,
    operation: SvnStepKind,
    place: { url?: string; repository?: string; failureClass?: SvnFailureClass } = {},
  ): WorktreeWaitFailure {
    const rawClass = place.failureClass ?? SvnFailures.classify(output, null)
    const failureClass: SvnFailureClass = rawClass === 'out-of-date' ? 'other' : rawClass
    const url = WorktreeCardCauses.urlOf(output) ?? place.url
    const repository = place.repository ?? url
    const lockedByUser = failureClass === 'locked-by-user' ? SvnFailures.lockedByUserOf(output) : {}
    return {
      class: failureClass,
      operation,
      ...url === undefined ? {} : { url },
      ...repository === undefined ? {} : { repository },
      ...lockedByUser,
    }
  }

  async retainAttempt(sessionId: string, attempt: { runId: string; title: string }): Promise<string> {
    const path = await this.keepAttempt(sessionId, attempt)
    if (path === null) throw new Error(`The full log ${attempt.runId} could not be retained`)
    return path
  }

  /** Null when the log no longer exists; retrying cannot bring it back, so the pending retention ends too. */
  async keepAttempt(sessionId: string, attempt: { runId: string; title: string }): Promise<string | null> {
    await this.write(sessionId, (state) => ({ ...state, execution: { ...state.execution!, pendingLog: attempt } }))
    const path = await this.deps.results.keepAttempt(this.deps.records.get(sessionId)!.worktreeLifecycle!.actionId!, sessionId, attempt)
    await this.write(sessionId, (state) => ({ ...state, execution: { ...state.execution!, pendingLog: undefined } }))
    return path
  }

  async changedHashes(root: string): Promise<Record<string, string>> {
    const paths = await this.deps.svn.changes(root)
    if (!paths.ok) throw new Error(paths.detail)
    const hashes = await this.deps.svn.commitHashes(root, paths.value.map((row) => row.path), 'node')
    if (!hashes.ok) throw new Error(hashes.detail)
    return hashes.value
  }

  action(sessionId: string): SessionRecordSvnAction {
    const record = this.deps.records.get(sessionId)
    const action = record === null ? undefined : FinishProjection.action(record)
    if (action === undefined) throw new Error('No active Finish')
    return action
  }

  static repositoryPath(base: string, path: string): string {
    return posix.join(base || '/', path).replace(/\/$/, '') || '/'
  }
}
