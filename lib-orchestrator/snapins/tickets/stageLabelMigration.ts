import { ErrorText } from '../../shared/errorText'
import type { LabelUsage, RelabelStep, TicketRef, TicketStage, TicketTracker, TrackerProject, TrackerResult, TrackerTicket } from './trackers/ticketTracker.types'

export interface MigrationBinding {
  project: TrackerProject
  tracker: TicketTracker
  /** Optional friendly name for display (defaults to `project.name`). */
  displayName?: string
}

export interface MigrationConflict {
  ref: TicketRef
  displayRef: string
  kept: TicketStage
  dropped: string[]
}

export interface MigrationProjectRow {
  project: string
  projectKey: string
  effort: number
  conflicts: MigrationConflict[]
  plan: RelabelStep[]
  error?: string
}

export interface MigrationPreview {
  rows: MigrationProjectRow[]
  totalEffort: number
  totalConflicts: number
}

export interface MigrationRunResult {
  done: number
  failed: { ref: TicketRef; displayRef: string; detail: string }[]
}

/**
 * Migrates open tickets carrying legacy `effort/*` labels to `stage/*` labels ticket by ticket
 * through `TicketTracker.labelUsage` and `relabel` (D14, S7).
 */
export class StageLabelMigration {
  private static readonly effortStagesConst: Readonly<Record<string, TicketStage>> = {
    'effort/plan': 'plan',
    'effort/plan-coop': 'plan-coop',
    'effort/plan-coop-deep': 'plan-coop',
    'effort/implement': 'implement',
  }

  private static readonly stageNamesConst: Readonly<Record<string, TicketStage>> = {
    'stage/plan': 'plan',
    'stage/plan-coop': 'plan-coop',
    'stage/implement': 'implement',
  }

  private readonly trackersByPreview: WeakMap<MigrationPreview, Map<string, TicketTracker>>

  constructor() {
    this.trackersByPreview = new WeakMap()
  }

  /** Counts tickets carrying at least one known legacy `effort/*` label. */
  static countInTickets(tickets: readonly Pick<TrackerTicket, 'labels'>[]): number {
    let count = 0
    for (const ticket of tickets)
      if (ticket.labels.some((label) => Object.hasOwn(StageLabelMigration.effortStagesConst, label))) count += 1
    return count
  }

  /** Computes relabel steps and conflicts for one project's label usages. */
  static planOf(usages: readonly LabelUsage[]): { plan: RelabelStep[]; conflicts: MigrationConflict[] } {
    const plan: RelabelStep[] = []
    const conflicts: MigrationConflict[] = []
    for (const usage of usages) {
      const knownEfforts = [...new Set(usage.labels.filter((label) => Object.hasOwn(StageLabelMigration.effortStagesConst, label)))]
      if (knownEfforts.length === 0) continue
      const existingStages = [...new Set(usage.labels
        .filter((label) => Object.hasOwn(StageLabelMigration.stageNamesConst, label))
        .map((label) => StageLabelMigration.stageNamesConst[label]!))]
      const mappedEfforts = [...new Set(knownEfforts.map((label) => StageLabelMigration.effortStagesConst[label]!))]
      if (existingStages.length > 0) {
        const kept = existingStages[0]!
        if (mappedEfforts.some((stage) => stage !== kept) || existingStages.length > 1)
          conflicts.push({ ref: usage.ref, displayRef: usage.displayRef, kept, dropped: knownEfforts })
        plan.push({ ref: usage.ref, displayRef: usage.displayRef, add: null, remove: knownEfforts })
      } else {
        const target = mappedEfforts[0]!
        if (mappedEfforts.length > 1)
          conflicts.push({ ref: usage.ref, displayRef: usage.displayRef, kept: target, dropped: knownEfforts })
        plan.push({ ref: usage.ref, displayRef: usage.displayRef, add: target, remove: knownEfforts })
      }
    }
    return { plan, conflicts }
  }

  async preview(bindings: readonly MigrationBinding[], signal: AbortSignal): Promise<MigrationPreview> {
    const rows: MigrationProjectRow[] = []
    const trackers = new Map<string, TicketTracker>()
    let totalEffort = 0
    let totalConflicts = 0
    for (const binding of bindings) {
      if (signal.aborted) break
      const result: TrackerResult<LabelUsage[]> = await binding.tracker.labelUsage(binding.project, signal)
        .catch((error: unknown): TrackerResult<LabelUsage[]> => ({ ok: false, error: { kind: 'other', detail: ErrorText.of(error) } }))
      const displayName = binding.displayName ?? binding.project.name
      if (!result.ok) {
        rows.push({ project: displayName, projectKey: binding.project.key, effort: 0, conflicts: [], plan: [], error: result.error.detail })
        continue
      }
      const { plan, conflicts } = StageLabelMigration.planOf(result.value)
      trackers.set(binding.project.key, binding.tracker)
      totalEffort += plan.length
      totalConflicts += conflicts.length
      rows.push({ project: displayName, projectKey: binding.project.key, effort: plan.length, conflicts, plan })
    }
    const preview: MigrationPreview = { rows, totalEffort, totalConflicts }
    this.trackersByPreview.set(preview, trackers)
    return preview
  }

  async run(
    preview: MigrationPreview,
    signal: AbortSignal,
    resolveTracker?: (projectKey: string) => TicketTracker | undefined,
  ): Promise<MigrationRunResult> {
    const captured = this.trackersByPreview.get(preview)
    let done = 0
    const failed: MigrationRunResult['failed'] = []
    for (const row of preview.rows) {
      if (signal.aborted) break
      const tracker = resolveTracker?.(row.projectKey) ?? captured?.get(row.projectKey)
      if (!tracker) {
        for (const step of row.plan)
          failed.push({ ref: step.ref, displayRef: step.displayRef, detail: `Tracker for ${row.project} is no longer available` })
        continue
      }
      for (const step of row.plan) {
        if (signal.aborted) break
        const result: TrackerResult<void> = await tracker.relabel(step.ref, step, signal)
          .catch((error: unknown): TrackerResult<void> => ({ ok: false, error: { kind: 'other', detail: ErrorText.of(error) } }))
        if (result.ok) done += 1
        else failed.push({ ref: step.ref, displayRef: step.displayRef, detail: result.error.detail })
      }
    }
    return { done, failed }
  }
}
