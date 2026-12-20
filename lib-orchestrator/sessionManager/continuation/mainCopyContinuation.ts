import { ErrorText } from '../../shared/errorText'
import type { ContinuationStep, SessionRecord, SessionRecordContinuation } from '../records/sessionRecord.types'
import type { SessionRecordsStore } from '../records/sessionRecordsStore'
import type { ContinuationConversion } from './continuationConversion'

export type ContinuationUpdateOutcome =
  | { kind: 'running' }
  | { kind: 'waiting-person'; reason: string }
  | { kind: 'clean' }
  | { kind: 'failed'; reason: string }

export type ContinuationMoveOutcome =
  | { kind: 'moved' }
  | { kind: 'unchanged' }
  | { kind: 'refused'; reason: string; fallback: 'linked-session' }

export type ContinuationStepOutcome =
  | { ok: true }
  | { ok: false; reason: string; exited?: true }

export interface MainCopyContinuationDeps {
  records: SessionRecordsStore
  updates: {
    outcomeOf(sessionId: string, actionId: string): Promise<ContinuationUpdateOutcome>
    retryUpdate?: (sessionId: string, continuation: SessionRecordContinuation) => Promise<void>
  }
  conversion: Pick<ContinuationConversion, 'convert'>
  move?: (sessionId: string, continuation: SessionRecordContinuation) => Promise<ContinuationMoveOutcome>
  resume?: (sessionId: string, continuation: SessionRecordContinuation) => Promise<ContinuationStepOutcome>
  deliver?: (sessionId: string, continuation: SessionRecordContinuation) => Promise<ContinuationStepOutcome>
  changed?: () => void
  report?: (message: string) => void
  detach?: (work: Promise<unknown>, what: string) => void
}

/**
 * Drives the persisted switch from a landed worktree Finish into the owner's main copy (D2, D3, D8):
 * `awaiting-update` -> `converting` -> `moving` -> `resuming` -> `delivering` -> `delivered: true`.
 *
 * Each step persists its transition before the next starts, so a client restart resumes where it
 * stopped. Any failure stamps `continuation.failed` with the step and reason without undoing the commit.
 */
export class MainCopyContinuation {
  private readonly deps: MainCopyContinuationDeps
  private readonly advancing = new Map<string, Promise<void>>()

  constructor(deps: MainCopyContinuationDeps) {
    this.deps = deps
  }

  /** True while a record carries a continuation that has not delivered its prompt yet (including failed). */
  static isOpen(record: Pick<SessionRecord, 'continuation'> | null | undefined): boolean {
    return record?.continuation !== undefined && record.continuation.delivered !== true
  }

  /** True when a record has an open continuation that is not halted on a failure. */
  static isAdvancing(record: Pick<SessionRecord, 'continuation'> | null | undefined): boolean {
    return record?.continuation !== undefined
      && record.continuation.delivered !== true
      && record.continuation.failed === undefined
  }

  due(sessionId: string): void {
    const work = this.advance(sessionId)
    if (this.deps.detach !== undefined) this.deps.detach(work, `Continuing session ${sessionId} in main copy`)
    else void work.catch((error) => this.deps.report?.(`Session ${sessionId}: continuation failed: ${ErrorText.of(error)}`))
  }

  /** Clears a previous failure and runs the switch again from the failed step. */
  async retry(sessionId: string): Promise<{ ok: true } | { ok: false; detail: string }> {
    const current = this.deps.records.get(sessionId)?.continuation
    if (current === undefined || current.delivered === true)
      return { ok: false, detail: 'This session has no failed continuation to retry' }
    if (current.failed === undefined) {
      this.due(sessionId)
      return { ok: true }
    }
    const cleared = await this.deps.records.update(sessionId, (latest) => {
      if (latest.continuation === undefined || latest.continuation.delivered === true) return null
      const next: SessionRecordContinuation = { ...latest.continuation }
      delete next.failed
      return { ...latest, continuation: next }
    })
    if (!cleared) return { ok: false, detail: 'Could not clear the continuation failure' }
    this.deps.changed?.()
    if (current.step === 'awaiting-update') await this.deps.updates.retryUpdate?.(sessionId, current)
    await this.advance(sessionId)
    return { ok: true }
  }

  advance(sessionId: string): Promise<void> {
    const existing = this.advancing.get(sessionId)
    if (existing !== undefined) return existing
    const run = this.advanceLoop(sessionId).finally(() => {
      if (this.advancing.get(sessionId) === run) this.advancing.delete(sessionId)
    })
    this.advancing.set(sessionId, run)
    return run
  }

  private async advanceLoop(sessionId: string): Promise<void> {
    for (let guard = 0; guard < 10; guard++) {
      const c = this.deps.records.get(sessionId)?.continuation
      if (c === undefined || c.failed !== undefined || c.delivered === true) return
      const progressed = await this.runStep(sessionId, c)
      if (!progressed) return
    }
  }

  private async runStep(sessionId: string, c: SessionRecordContinuation): Promise<boolean> {
    try {
      switch (c.step) {
        case 'awaiting-update': {
          const update = await this.deps.updates.outcomeOf(sessionId, c.actionId)
          switch (update.kind) {
            case 'running':
            case 'waiting-person':
              return false
            case 'failed':
              await this.fail(sessionId, c, update.reason)
              return false
            case 'clean':
              return await this.setStep(sessionId, c.actionId, 'converting')
            default:
              throw new Error(`Unknown update outcome: ${JSON.stringify(update satisfies never)}`)
          }
        }
        case 'converting': {
          const converted = await this.deps.conversion.convert(sessionId, c)
          if (!converted.ok) {
            await this.fail(sessionId, c, converted.reason, 'linked-session')
            return false
          }
          this.deps.changed?.()
          return true
        }
        case 'moving': {
          if (this.deps.move === undefined) return false
          const moved = await this.deps.move(sessionId, c)
          switch (moved.kind) {
            case 'moved':
            case 'unchanged':
              return await this.setStep(sessionId, c.actionId, 'resuming')
            case 'refused':
              await this.fail(sessionId, c, moved.reason, moved.fallback)
              return false
            default:
              throw new Error(`Unknown conversation move outcome: ${JSON.stringify(moved satisfies never)}`)
          }
        }
        case 'resuming': {
          if (this.deps.resume === undefined) return false
          const resumed = await this.deps.resume(sessionId, c)
          if (!resumed.ok) {
            await this.fail(sessionId, c, resumed.reason)
            return false
          }
          return await this.setStep(sessionId, c.actionId, 'delivering')
        }
        case 'delivering': {
          if (this.deps.deliver === undefined) return false
          const sent = await this.deps.deliver(sessionId, c)
          if (!sent.ok) {
            if (sent.exited === true) await this.failAtStep(sessionId, c.actionId, 'resuming', sent.reason)
            else await this.fail(sessionId, c, sent.reason)
            return false
          }
          await this.stampDelivered(sessionId, c.actionId)
          return false
        }
        default:
          throw new Error(`Unknown continuation step: ${JSON.stringify(c.step satisfies never)}`)
      }
    } catch (error: unknown) {
      await this.fail(sessionId, c, ErrorText.of(error))
      return false
    }
  }

  private async setStep(sessionId: string, actionId: string, step: ContinuationStep): Promise<boolean> {
    const written = await this.deps.records.update(sessionId, (latest) =>
      latest.continuation?.actionId !== actionId || latest.continuation.delivered === true
        ? null
        : { ...latest, continuation: { ...latest.continuation, step } })
    if (written) this.deps.changed?.()
    return written
  }

  private async stampDelivered(sessionId: string, actionId: string): Promise<void> {
    const written = await this.deps.records.update(sessionId, (latest) => {
      if (latest.continuation?.actionId !== actionId) return null
      const next: SessionRecordContinuation = { ...latest.continuation, delivered: true }
      delete next.failed
      return { ...latest, continuation: next }
    })
    if (written) this.deps.changed?.()
  }

  private async failAtStep(
    sessionId: string,
    actionId: string,
    step: ContinuationStep,
    reason: string,
    fallback?: 'linked-session',
  ): Promise<void> {
    const written = await this.deps.records.update(sessionId, (latest) =>
      latest.continuation?.actionId !== actionId || latest.continuation.delivered === true
        ? null
        : {
          ...latest,
          continuation: {
            ...latest.continuation,
            step,
            failed: { step, reason, ...fallback === undefined ? {} : { fallback } },
          },
        })
    this.deps.report?.(`Session ${sessionId}: continuation failed at ${step}: ${reason}`)
    if (written) this.deps.changed?.()
  }

  private async fail(
    sessionId: string,
    c: SessionRecordContinuation,
    reason: string,
    fallback?: 'linked-session',
  ): Promise<void> {
    await this.failAtStep(sessionId, c.actionId, c.step, reason, fallback)
  }
}
