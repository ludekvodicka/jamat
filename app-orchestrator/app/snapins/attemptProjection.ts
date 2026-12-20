import type { SessionInfo, SvnActionNeed, WorktreeResultDto } from '../../../lib-orchestrator/sessionManager/sessionManagerApi.types'
import type { PlanWatch } from '../../../lib-orchestrator/snapins/builtInSnapinsView'
import type { AttemptRecord } from '../../../lib-orchestrator/snapins/shared/snapinContract'
import type { PlanAttemptPhase, PlanAttemptResult, PlanWatchDto } from '../../../lib-orchestrator/snapins/snapinsApi.types'
import type { CommitActionRunRow } from '../../../lib-orchestrator/versioning/commitActions'

/**
 * Pure projection helpers shared by `PlansOperations` (`plans.attempts`, `plans.watch`) and
 * `TicketsOperations` (`tickets.attempts`).
 */
export class AttemptProjection {
  static phaseOf(record: AttemptRecord, session: SessionInfo | undefined, holds: boolean, wtResults: readonly WorktreeResultDto[]): PlanAttemptPhase {
    if (!holds) return 'settled'
    if (record.mode === 'wt' && session?.worktreeView?.phase === 'kept') return 'kept'
    if (record.mode === 'wt' && (wtResults.at(-1)?.result === 'failed' || AttemptProjection.finishFailedNeed(session?.svnAction?.needsKind ?? null)))
      return 'finish-failed'
    if (record.phase === 'pending') return 'starting'
    if (record.phase === 'review'
      || (record.mode === 'wt' && (session?.worktreeView?.phase === 'finishing' || session?.worktreeView?.phase === 'waiting'))) return 'review'
    return 'working'
  }

  static resultOf(record: AttemptRecord, session: SessionInfo | undefined, wtResults: readonly WorktreeResultDto[],
    runs: readonly CommitActionRunRow[]): PlanAttemptResult | null {
    if (record.mode === 'wt') {
      if (wtResults.some((row) => row.result === 'committed')) return 'published'
      for (let index = wtResults.length - 1; index >= 0; index -= 1) {
        const kind = wtResults[index]!.result
        switch (kind) {
          case 'partial': case 'not-committed': case 'discarded': case 'nothing': case 'never-started': return kind
          case 'kept': case 'failed': case 'committed': break
          default: throw new Error(`Unknown worktree result ${kind satisfies never}`)
        }
      }
      if (record.phase === 'completed') return 'published'
      if (record.phase === 'ended') {
        if (record.endedReason === 'never-created' || record.endedReason?.startsWith('create-refused:')) return 'never-started'
        if (record.endedReason === 'discarded') return 'discarded'
        if (record.endedReason === 'partial' || record.endedReason === 'not-committed') return record.endedReason
      }
      return null
    } else if (record.mode === 'wc') {
      if (record.phase === 'completed' || runs.some((run) => run.revisions.length > 0)
        || record.outcome?.kind === 'closed' || record.outcome?.kind === 'published') return 'published'
      if (record.phase === 'ended' || (record.phase === 'review'
        && (record.attention === 'not-published' || session?.life === 'ended' || session?.life === 'lost')))
        return record.startedAt === undefined ? 'never-started' : 'not-committed'
      return null
    } else throw new Error(`Unknown attempt mode ${record.mode satisfies never}`)
  }

  static revisionsOf(wtResults: readonly WorktreeResultDto[], runs: readonly CommitActionRunRow[]): string[] {
    return [...new Set([
      ...wtResults.flatMap((row) => row.revisions.map((rev) => String(rev.revision))),
      ...runs.flatMap((run) => run.revisions),
    ])]
  }

  static detailOf(phase: PlanAttemptPhase, record: AttemptRecord, session: SessionInfo | undefined,
    wtResults: readonly WorktreeResultDto[]): string | null {
    if (phase === 'finish-failed') return session?.svnAction?.needs ?? wtResults.at(-1)?.lines.at(-1) ?? record.outcome?.detail ?? null
    if (record.phase === 'blocked') return record.outcome?.detail ?? null
    if (record.phase === 'ended') return record.endedReason ?? record.outcome?.detail ?? null
    return record.attention ?? record.outcome?.detail ?? session?.svnAction?.needs ?? null
  }

  static settledAtOf(phase: PlanAttemptPhase, record: AttemptRecord, wtResults: readonly WorktreeResultDto[]): number | null {
    return phase === 'settled' ? (record.completedAt ?? record.endedAt ?? wtResults.at(-1)?.at ?? record.goneObservedAt ?? null) : null
  }

  static watchDtoOf(watch: PlanWatch, sessions: readonly Pick<SessionInfo, 'sessionId' | 'title'>[]): PlanWatchDto {
    return {
      sessionId: watch.sessionId,
      title: sessions.find((session) => session.sessionId === watch.sessionId)?.title ?? null,
      text: watch.text,
      onPhases: [...watch.onPhases],
      since: watch.since,
      pending: watch.events.filter((event) => event.state === 'pending').length,
      expired: watch.events.filter((event) => event.state === 'expired').length,
    }
  }

  private static finishFailedNeed(need: SvnActionNeed | null): boolean {
    if (need === null) return false
    switch (need) {
      case 'check-failed': case 'resolver-failed': case 'svn-failed': case 'partial':
      case 'removal-blocked': case 'pinned-external': case 'locked': return true
      case 'conflict': case 'incoming': case 'out-of-date': case 'review-cancelled':
      case 'review-interrupted': case 'not-stopped': case 'worker-busy': return false
      default: throw new Error(`Unknown SVN action need ${need satisfies never}`)
    }
  }
}
