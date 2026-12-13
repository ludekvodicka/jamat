import type { TicketTracker, TrackerInstance, TrackerKind } from './ticketTracker.types'

export class TrackerRegistry {
  private readonly kinds: Map<string, TrackerKind>

  constructor(kinds: readonly TrackerKind[]) {
    this.kinds = new Map()
    for (const kind of kinds) {
      if (this.kinds.has(kind.kind)) throw new Error(`Tracker kind ${kind.kind} is registered twice`)
      this.kinds.set(kind.kind, kind)
    }
  }

  all(): TrackerKind[] { return [...this.kinds.values()] }

  kind(name: string): TrackerKind | null { return this.kinds.get(name) ?? null }

  /** Null when the instance names a kind this build does not have. */
  open(instance: TrackerInstance): TicketTracker | null { return this.kinds.get(instance.kind)?.open(instance) ?? null }
}
