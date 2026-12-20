import type { SessionWorkflowCommand } from '../../lib-orchestrator/sessionManager/sessionManagerApi.types'
import { JsonShape } from '../../lib-orchestrator/shared/jsonShape'

type Operation = SessionWorkflowCommand['operation']

/**
 * The CLI line of every action in a `sessions worktree` answer, written beside the press the library
 * gave it (`command`) as `cli`: the arguments after the wrapper the caller already runs. An action no
 * CLI flag can send gets none; the person decides it in Session actions. A worker that read only the
 * label "Retry" or an unknown label reported that no command existed (027-i111).
 */
export class WorktreeActionLines {
  private static readonly operationsConst: readonly string[] = ['sessions.retrySetup', 'sessions.discardWorktree', 'sessions.finishWorktree',
    'sessions.updateMain', 'sessions.restoreBackup', 'sessions.acceptLanded', 'sessions.deleteLeftover', 'sessions.solveWithAgent', 'sessions.backToWork', 'sessions.finalize', 'sessions.remove', 'sessions.reopen',
    'sessions.finishMain', 'sessions.retryContinuation', 'sessions.startLinkedContinuation'] satisfies readonly Operation[]

  /** Message printed by the CLI when a second Finish press joined an already running Finish (WS-CON-03, D24). */
  static joinedMessageOf(value: Record<string, unknown>): string | null {
    return value.joined === true && typeof value.actionId === 'string' && value.actionId.length > 0
      ? `joined the running Finish ${value.actionId}`
      : null
  }

  /** `self` is the caller's own session id, so its own buttons read `--self`. */
  static annotate(value: Record<string, unknown>, self: string | null): Record<string, unknown> {
    const sessionId = value.sessionId
    if (typeof sessionId !== 'string') return value
    const lined = (actions: unknown): unknown => Array.isArray(actions) ? actions.map((item) => {
      const action = JsonShape.record(item)
      const command = WorktreeActionLines.commandOf(action?.command)
      const cli = command === null ? null : WorktreeActionLines.lineOf(command, sessionId, self)
      return cli === null ? item : { ...action, cli }
    }) : actions
    const section = (item: unknown): unknown => {
      const record = JsonShape.record(item)
      return record === null || !Array.isArray(record.actions) ? item : { ...record, actions: lined(record.actions) }
    }
    const view = JsonShape.record(value.worktreeView)
    const actions = JsonShape.record(value.actions)
    return {
      ...value,
      ...view === null ? {} : { worktreeView: section(view) },
      ...value.workflow === undefined || value.workflow === null ? {} : { workflow: section(value.workflow) },
      ...actions === null || !Array.isArray(actions.sections) ? {} : { actions: { ...actions, sections: actions.sections.map(section) } },
    }
  }

  static lineOf(command: SessionWorkflowCommand, sessionId: string, self: string | null): string | null {
    const target = command.sessionId ?? sessionId
    const selector = (selfAccepted: boolean) => selfAccepted && target === self ? '--self' : `--session-id ${WorktreeActionLines.word(target)}`
    const body = command.body
    const acknowledge = body.acknowledgeSetup === undefined ? [] : [`--acknowledge-setup ${WorktreeActionLines.word(body.acknowledgeSetup)}`]
    const operation = command.operation
    switch (operation) {
      case 'sessions.finishWorktree':
        // Publish despite failed checks, a corrective review, environment confirmation and stopping holder processes are the person's, in the window.
        if (body.choice === undefined || body.choice === 'remove' || body.overrideChecks || body.reviewCorrection || body.confirmEnvironment || body.repairLock || body.keepWaiting || body.stopStep !== undefined || body.stopHolders !== undefined || body.confirmUnpublished !== undefined || body.dropExternalEdits !== undefined) return null
        return ['sessions finish-worktree', selector(true), `--choice ${body.choice}`, ...acknowledge, ...body.refreshPreparation ? ['--refresh-preparation'] : [],
          ...body.confirmWorking ? ['--confirm-working'] : [], ...body.agent ? ['--agent'] : []].join(' ')
      case 'sessions.backToWork': return body.confirmStoppedRunId === undefined ? `sessions back-to-work ${selector(true)}` : null
      case 'sessions.retrySetup': return ['sessions retry-setup', selector(false), ...acknowledge].join(' ')
      case 'sessions.discardWorktree': return `sessions discard-worktree ${selector(false)}`
      case 'sessions.updateMain': return body.keepWaiting || body.deferQueued || body.excludeFromBackups !== undefined ? null : ['sessions update-main', selector(true),
        ...(body.confirmLive?.length ?? 0) === 0 ? [] : [`--confirm-live ${body.confirmLive!.map(WorktreeActionLines.word).join(',')}`]].join(' ')
      case 'sessions.restoreBackup':
      case 'sessions.acceptLanded':
      case 'sessions.deleteLeftover': return null
      case 'sessions.solveWithAgent': return `sessions solve-with-agent ${selector(false)}`
      case 'sessions.finalize': return ['sessions finalize', selector(false), ...body.expect === 'stop' ? ['--expect stop'] : []].join(' ')
      case 'sessions.remove': return `sessions remove ${selector(false)}`
      case 'sessions.reopen': return `sessions reopen ${selector(false)}`
      case 'sessions.finishMain':
      case 'sessions.retryContinuation':
      case 'sessions.startLinkedContinuation':
        return null
      default: throw new Error(`Unknown workflow operation: ${JSON.stringify(operation satisfies never)}`)
    }
  }

  /** A press from another build may name an operation this CLI does not know; it gets no line. */
  private static commandOf(value: unknown): SessionWorkflowCommand | null {
    const command = JsonShape.record(value)
    if (command === null || typeof command.operation !== 'string' || !WorktreeActionLines.operationsConst.includes(command.operation)
      || JsonShape.record(command.body) === null || command.sessionId !== undefined && typeof command.sessionId !== 'string') return null
    return command as unknown as SessionWorkflowCommand
  }

  private static word(value: string): string {
    return /^[\w.:,-]+$/.test(value) ? value : JSON.stringify(value)
  }
}
