import { SvnFailures, type SvnFailureClass } from '../../svn/svnFailures'
import type { FinishStep, SvnStepKind } from '../worktreeState'

export interface WorktreeCardCause {
  happened: string
  why: string
  primary: 'retry' | 'repair-and-retry' | 'open-in-vscode'
}

export interface WorktreeCardCausePlace {
  url?: string
  path?: string
  user?: string
  mainCopy?: boolean
}

/**
 * Composes plain-language causes for SVN and step errors (D13, WS-UI-04, WS-UI-20).
 * Raw svn output, error codes and XML never enter `happened` or `why`; they go only to `details`.
 */
export class WorktreeCardCauses {
  static readonly svnOutputLabelConst = 'Show svn output'
  private static readonly urlPatternConst = /(?:https?|svn(?:\+ssh)?|file):\/\/[^\s'"<>]+/i
  private static readonly rawErrorPatternConst = /\b[EW]\d{6}\b|<\?xml|<\/?[a-z][\w:-]*\b[^>]*>|\bsvn:\s/i

  static of(failure: SvnFailureClass, operation: SvnStepKind, place: WorktreeCardCausePlace = {}): WorktreeCardCause {
    const url = place.url ?? 'the SVN repository'
    switch (failure) {
      case 'locked':
        return place.mainCopy === true
          ? {
            happened: 'An interrupted svn command left a lock in the main copy.',
            why: 'Jamat never runs svn cleanup in a main copy: close the other svn client, run cleanup yourself, then retry.',
            primary: 'retry',
          }
          : {
            happened: 'An interrupted svn command left a lock in the worktree.',
            why: 'Jamat can clean up its own worktree.',
            primary: 'repair-and-retry',
          }
      case 'locked-by-user':
        return {
          happened: `${place.path ?? 'A file'} is locked by ${place.user ?? 'another user'}.`,
          why: 'Only that user can release the lock. Ask them to unlock it, then retry.',
          primary: 'retry',
        }
      case 'auth':
      case 'forbidden':
        return {
          happened: `SVN refused ${operation} to ${url}.`,
          why: failure === 'forbidden'
            ? 'This account cannot write to that repository path. Check access or sign in with any SVN client, then retry.'
            : 'The saved SVN login is missing or expired. Sign in with any SVN client, then retry.',
          primary: 'retry',
        }
      case 'network':
        return {
          happened: `Cannot reach ${url} during svn ${operation}.`,
          why: 'The server did not answer. Check the network or VPN, then retry.',
          primary: 'retry',
        }
      case 'out-of-date':
        return {
          happened: `Newer commits arrived during svn ${operation}.`,
          why: 'Your changes must be synced with HEAD before continuing.',
          primary: 'retry',
        }
      case 'conflict':
        return {
          happened: `svn ${operation} stopped on a conflict.`,
          why: 'Settle the conflicts before continuing.',
          primary: 'retry',
        }
      case 'other':
        return {
          happened: `svn ${operation} failed: the repository or working copy refused the command.`,
          why: 'Open svn output for the error details, fix the cause, then retry.',
          primary: 'retry',
        }
      default:
        throw new Error(`Unknown SVN failure class: ${JSON.stringify(failure satisfies never)}`)
    }
  }

  /**
   * Maps a persisted wait reason (including waits written before H3 that carry no structured failure
   * class) into a plain cause plus optional `Show svn output` details (D13, V5).
   */
  static fromReason(reason: string, operation: SvnStepKind, place: WorktreeCardCausePlace = {}): {
    failure: SvnFailureClass
    cause: WorktreeCardCause
    details?: { label: string; text: string }
  } {
    const failure = SvnFailures.classify(reason, null)
    const extractedUrl = place.url ?? WorktreeCardCauses.urlOf(reason)
    const lockedByUser = failure === 'locked-by-user' ? SvnFailures.lockedByUserOf(reason) : {}
    const baseCause = WorktreeCardCauses.of(failure, operation, {
      ...place,
      url: extractedUrl,
      path: place.path ?? lockedByUser.path,
      user: place.user ?? lockedByUser.user,
    })
    const cause = failure === 'other' && /\bE165001\b|blocked by pre-commit hook/i.test(reason)
      ? {
        ...baseCause,
        happened: `svn ${operation} failed: rejected by a repository pre-commit hook.`,
      }
      : baseCause
    const trimmed = reason.trim()
    return {
      failure,
      cause,
      ...trimmed.length === 0 ? {} : { details: { label: WorktreeCardCauses.svnOutputLabelConst, text: trimmed } },
    }
  }

  /** A step error with no svn failure class (WS-UI-20): names the step and a plain cause; Retry only where the step can run again. */
  static stepError(step: FinishStep, cause: string): WorktreeCardCause {
    const stepName = WorktreeCardCauses.stepLabelOf(step)
    const plain = WorktreeCardCauses.plainCauseOf(cause)
    const primary = WorktreeCardCauses.canRetryStep(step) ? 'retry' : 'open-in-vscode'
    return {
      happened: `${stepName} stopped with an error.`,
      why: plain === null
        ? primary === 'retry'
          ? 'Open the details for the error output, fix the cause, then retry.'
          : 'Open the worktree in VS Code to inspect the state before continuing.'
        : plain,
      primary,
    }
  }

  static hasRawOutput(text: string): boolean {
    return WorktreeCardCauses.rawErrorPatternConst.test(text) || text.includes('\n')
  }

  static urlOf(text: string): string | undefined {
    const match = WorktreeCardCauses.urlPatternConst.exec(text)
    if (match === null) return undefined
    return match[0].replace(/[.,;:)\]]+$/, '')
  }

  private static plainCauseOf(cause: string): string | null {
    const trimmed = cause.trim()
    if (trimmed.length === 0 || WorktreeCardCauses.hasRawOutput(trimmed)) return null
    return trimmed
  }

  private static canRetryStep(step: FinishStep): boolean {
    switch (step) {
      case 'syncing':
      case 'worker-resolving':
      case 'checking':
      case 'reviewing':
      case 'awaiting-idle':
      case 'committing':
      case 'verifying':
      case 'removing':
        return true
      case 'disposing':
      case 'stopping-worker':
      case 'recording':
        return false
      default:
        throw new Error(`Unknown Finish step: ${JSON.stringify(step satisfies never)}`)
    }
  }

  private static stepLabelOf(step: FinishStep): string {
    switch (step) {
      case 'syncing': return 'Syncing with HEAD'
      case 'worker-resolving': return 'Conflict resolution'
      case 'checking': return 'Running checks'
      case 'reviewing': return 'Preparing the review'
      case 'awaiting-idle': return 'Waiting for an idle worker'
      case 'committing': return 'Publishing'
      case 'verifying': return 'Verifying the publication'
      case 'disposing': return 'Reverting setup changes'
      case 'stopping-worker': return 'Stopping the worker'
      case 'removing': return 'Removing the worktree'
      case 'recording': return 'Recording the result'
      default: throw new Error(`Unknown Finish step: ${JSON.stringify(step satisfies never)}`)
    }
  }
}
