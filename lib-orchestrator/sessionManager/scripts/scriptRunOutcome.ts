import type { RuntimeSessionInfo } from '../../../app-host/app/wire/hostWire.js'
import type { AgentTaskInfo } from '../../agentTasks/agentTasksApi.types'
import type { SessionRecord } from '../records/sessionRecord.types'
import { SessionOutcomes } from '../records/sessionOutcomes'
import type { SessionScriptEnd, SessionScriptWords } from './sessionScriptDefinitions'

/** What a run read off an agent task needs of it (D8): its state, its outcome and its times. */
export type AgentTaskRunState = Pick<AgentTaskInfo, 'taskId' | 'state' | 'outcome' | 'createdAt' | 'endedAt' | 'nativeSessionId'>

/** What a run that is no longer running did, in the words its history entry keeps. */
export type ScriptRunEndedOutcome = 'succeeded' | 'failed' | 'stopped' | 'lost'

export type ScriptRunJudgement =
  | { kind: 'running' }
  | { kind: 'succeeded'; outcome: 'succeeded'; exitCode: 0 }
  | { kind: 'failed'; outcome: Exclude<ScriptRunEndedOutcome, 'succeeded'>; reason: string; exitCode?: number }

/**
 * One session that ran FOR another, judged by how it ended. Every script run reads this ladder in the
 * same order for the same reasons: the Host's runtime first, and only where the Host has none, the
 * run's own record.
 *
 * A dead runtime and an ended record are the same fact at two moments, the second being what
 * survives a Host that restarted once the run was over, and both are read the same way: exit 0 is
 * success and nothing else is. A session started in a half-installed worktree, or a merge carried on
 * over a resolution nobody confirmed, is the failure this exists to prevent, so anything less
 * certain than a clean exit is a failure.
 */
export class ScriptRunOutcome {
  private static readonly succeededConst: ScriptRunJudgement = { kind: 'succeeded', outcome: 'succeeded', exitCode: 0 }

  static judge(
    runId: string,
    records: readonly SessionRecord[],
    live: ReadonlyMap<string, RuntimeSessionInfo>,
    words: SessionScriptWords,
    endsBy: SessionScriptEnd = 'exit-code',
    /** The agent tasks by id: a run id no record holds is judged by its task (D8). */
    tasks: ReadonlyMap<string, AgentTaskRunState> = new Map(),
  ): ScriptRunJudgement {
    const { session, actor } = words
    const run = records.find((record) => record.sessionId === runId)
    if (!run) {
      const task = tasks.get(runId)
      return task === undefined ? ScriptRunOutcome.failed('lost', `its ${session} session record is gone`) : ScriptRunOutcome.ofTask(task, words)
    }
    // Asked before the exit code, because a stopped run did not finish whatever code the platform
    // reports for a killed process - and on POSIX a signalled process reports 0, which would read
    // here as a clean run. The Host's witness counts too: a pass can settle the exit before the
    // client that asked for the stop has written its own.
    if (SessionOutcomes.endingWasAsked(run)) return ScriptRunOutcome.failed('stopped', `its ${actor} was stopped`)
    const runtime = live.get(runId)
    if (runtime) {
      if (runtime.alive) return { kind: 'running' }
      if (runtime.exitReason === 'stopped') return ScriptRunOutcome.failed('stopped', `its ${actor} was stopped`)
      switch (endsBy) {
        case 'exit-code': return runtime.exitCode === 0
          ? ScriptRunOutcome.succeededConst
          : ScriptRunOutcome.failed('failed', `the ${actor} exited with ${runtime.exitCode ?? 'no exit code'}`, runtime.exitCode)
        case 'stop': return ScriptRunOutcome.failed('failed', `the ${actor} exited with ${runtime.exitCode ?? 'no exit code'}`, runtime.exitCode)
        default: throw new Error(`Unknown run end: ${JSON.stringify(endsBy satisfies never)}`)
      }
    }
    if (run.life === 'starting') {
      // The Host has no runtime for it either, so the run's own replay is what this pass is about:
      // judging it now would end a session over a launch that is being repeated as we speak.
      if (run.pendingOperationId && run.pendingOperationKind) return { kind: 'running' }
      return ScriptRunOutcome.failed('lost', `its ${session} session names no launch to replay`)
    }
    else if (run.life === 'ended') {
      // A run the Host refused to launch never ran; the Host's own words say why.
      if (run.exitCode === undefined && run.endedReason !== undefined)
        return ScriptRunOutcome.failed('failed', `the ${actor} could not start: ${run.endedReason}`)
      switch (endsBy) {
        case 'exit-code': return run.exitCode === 0
          ? ScriptRunOutcome.succeededConst
          : ScriptRunOutcome.failed('failed', `the ${actor} ended with ${run.exitCode ?? 'no exit code'}`, run.exitCode)
        case 'stop': return ScriptRunOutcome.failed('failed', `the ${actor} ended with ${run.exitCode ?? 'no exit code'}`, run.exitCode)
        default: throw new Error(`Unknown run end: ${JSON.stringify(endsBy satisfies never)}`)
      }
    }
    else if (run.life === 'live')
      return ScriptRunOutcome.failed('lost', `its ${session} session is not on the Host any more`)
    else if (run.life === 'lost')
      return ScriptRunOutcome.failed('lost', `its ${session} session was lost`)
    else
      throw new Error(`Unknown session life: ${JSON.stringify(run.life satisfies never)}`)
  }

  /**
   * A run that is an agent task, by its state. A hand-off keeps running: the terminal it went to takes
   * the same id, and its record is read first from then on. A cancel is a stop, an interrupted task is
   * lost with the process that ran it, and a result that never validated is a failure like any other.
   */
  static ofTask(task: AgentTaskRunState, words: SessionScriptWords): ScriptRunJudgement {
    const { actor } = words
    const state = task.state
    switch (state) {
      case 'starting': case 'running': case 'waiting-person': case 'cancelling': case 'handing-off': case 'handed-off':
        return { kind: 'running' }
      case 'completed': return ScriptRunOutcome.succeededConst
      case 'cancelled': return ScriptRunOutcome.failed('stopped', `its ${actor} was stopped`)
      case 'interrupted': return ScriptRunOutcome.failed('lost', `its ${actor} was interrupted when Jamat stopped`)
      case 'failed': case 'result-invalid':
        return ScriptRunOutcome.failed('failed', `the ${actor} failed: ${ScriptRunOutcome.taskDetailOf(task)}`)
      default: throw new Error(`Unknown agent task state: ${JSON.stringify(state satisfies never)}`)
    }
  }

  private static taskDetailOf(task: AgentTaskRunState): string {
    const outcome = task.outcome
    return outcome !== null && (outcome.kind === 'failed' || outcome.kind === 'result-invalid') ? outcome.detail : task.state
  }

  private static failed(
    outcome: Exclude<ScriptRunEndedOutcome, 'succeeded'>,
    reason: string,
    exitCode?: number,
  ): ScriptRunJudgement {
    return { kind: 'failed', outcome, reason, exitCode }
  }
}
