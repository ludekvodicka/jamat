import type { NotifySource, PendingNotify } from '../../sessionManager/notifies/sessionNotifier'
import type { CommitActionRunRow } from '../../versioning/commitActions'
import type { AttemptPhase } from '../snapinsApi.types'
import type { PlanWatches } from './planWatches'

export interface PlanWatchAttemptState {
  attemptId: string
  sessionId: string | null
  holds: boolean
  phase: AttemptPhase
}

export interface PlanWatchNoticesDeps {
  watches: Pick<PlanWatches, 'all' | 'addEvent' | 'observePhases' | 'note'>
  attempts(path: string): readonly PlanWatchAttemptState[]
  runs(sessionId: string): readonly Pick<CommitActionRunRow, 'runId' | 'actions'>[]
  now?: () => number
}

/**
 * `NotifySource` of per-file plan watches: observes every watched file's attempts and commit-action runs
 * synchronously, records new wake events in `PlanWatches`, and lets `SessionNotifier` deliver, coalesce,
 * retry and expire them.
 */
export class PlanWatchNotices implements NotifySource {
  private readonly deps: PlanWatchNoticesDeps
  private readonly now: () => number

  constructor(deps: PlanWatchNoticesDeps) {
    this.deps = deps
    this.now = deps.now ?? Date.now
  }

  /** Keys that represent already-reached wake states of `path`; also passed as `seen` when a watch begins. */
  keysOf(path: string): string[] {
    return this.deps.attempts(path).flatMap((attempt) => {
      const runs = attempt.sessionId === null ? [] : this.deps.runs(attempt.sessionId)
      if (runs.some((run) => run.actions.some((action) => action.state === 'pending' || action.state === 'running'))) return []
      const keys = runs.map((run) => `${attempt.attemptId}:${run.runId}:${run.actions.map((action) => action.state).join(',')}`)
      if (!attempt.holds) keys.push(`${attempt.attemptId}:released`)
      return keys
    })
  }

  /** Current phase per attempt of `path`; passed as initial `seenPhases` when a watch begins. */
  phasesOf(path: string): Record<string, AttemptPhase> {
    const phases: Record<string, AttemptPhase> = {}
    for (const attempt of this.deps.attempts(path)) phases[attempt.attemptId] = attempt.phase
    return phases
  }

  pending(): PendingNotify[] {
    this.observe()
    return this.deps.watches.all().flatMap((watch) => watch.events
      .filter((event) => event.state === 'pending')
      .map((event) => ({ id: event.id, sessionId: watch.sessionId, text: watch.text, at: event.at, attempts: event.attempts })))
  }

  note(ids: readonly string[], state: 'delivered' | 'attempted' | 'expired', at: number): Promise<void> {
    return this.deps.watches.note(ids, state, at)
  }

  private observe(): void {
    const at = this.now()
    for (const watch of this.deps.watches.all()) {
      for (const key of this.keysOf(watch.path)) this.deps.watches.addEvent(watch.path, key, at)
      if (watch.onPhases.length > 0) this.deps.watches.observePhases(watch.path, this.phasesOf(watch.path), at)
    }
  }
}
