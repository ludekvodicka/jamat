export type WorktreeLimitedRole = 'sync-hold' | 'check' | 'install' | 'commit' | 'merger-start' | 'merger' | 'resolver' | 'helper'

export interface WorktreeStepLimit {
  role: WorktreeLimitedRole
  runId?: string
  startedAt: number
  reachedAt?: number
  keptUntil?: number
}

/**
 * Per-role step limits for long Finish and UPDATE steps (D20, V21). Past its limit a step records
 * `reachedAt` so its state card asks the person (`Keep waiting` or `Stop <step>`); Jamat never
 * stops the step by itself.
 */
export class WorktreeStepLimits {
  static readonly rolesConst: readonly [WorktreeLimitedRole, ...WorktreeLimitedRole[]] = [
    'sync-hold', 'check', 'install', 'commit', 'merger-start', 'merger', 'resolver', 'helper',
  ]

  static limitOf(role: WorktreeLimitedRole): number {
    switch (role) {
      case 'merger-start': return 5 * 60_000
      case 'check': case 'install': case 'merger': case 'resolver': case 'sync-hold': case 'commit': case 'helper':
        return 20 * 60_000
      default: throw new Error(`Unknown limited role: ${JSON.stringify(role satisfies never)}`)
    }
  }

  static deadlineOf(limit: WorktreeStepLimit): number {
    return limit.keptUntil ?? limit.startedAt + WorktreeStepLimits.limitOf(limit.role)
  }

  static reached(limit: WorktreeStepLimit, now: number): boolean {
    return limit.reachedAt === undefined && now >= WorktreeStepLimits.deadlineOf(limit)
  }

  /** `Keep waiting`: one more period from now; clears `reachedAt` so the card returns to JAMAT or AGENT. */
  static kept(limit: WorktreeStepLimit, now: number): WorktreeStepLimit {
    return {
      role: limit.role,
      ...limit.runId === undefined ? {} : { runId: limit.runId },
      startedAt: limit.startedAt,
      keptUntil: now + WorktreeStepLimits.limitOf(limit.role),
    }
  }

  static minutesOf(limit: WorktreeStepLimit, now?: number): number {
    const end = now ?? limit.reachedAt ?? WorktreeStepLimits.deadlineOf(limit)
    const elapsed = Math.max(WorktreeStepLimits.limitOf(limit.role), end - limit.startedAt)
    return Math.max(1, Math.floor(elapsed / 60_000))
  }

  static isRole(value: unknown): value is WorktreeLimitedRole {
    return typeof value === 'string' && (WorktreeStepLimits.rolesConst as readonly string[]).includes(value)
  }
}
