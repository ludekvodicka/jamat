import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { z } from 'zod'

import { JsonDocumentStore, type JsonDocumentReading } from '../../shared/jsonDocumentStore'
import { PathCompare } from '../../shared/pathCompare'

export interface PlanWakeEvent {
  id: string
  key: string
  at: number
  attempts: number
  state: 'pending' | 'delivered' | 'expired'
}

export interface PlanWatch {
  path: string
  sessionId: string
  text: string
  since: number
  seen: string[]
  events: PlanWakeEvent[]
}

export interface PlanWatchesDocument {
  schemaVersion: 1
  watches: PlanWatch[]
}

const time = z.number().finite().nonnegative()
const eventSchema: z.ZodType<PlanWakeEvent> = z.object({
  id: z.string().min(1),
  key: z.string().min(1),
  at: time,
  attempts: z.number().int().nonnegative(),
  state: z.enum(['pending', 'delivered', 'expired']),
})
const watchSchema: z.ZodType<PlanWatch> = z.object({
  path: z.string().min(1),
  sessionId: z.string().min(1),
  text: z.string().min(1),
  since: time,
  seen: z.array(z.string()),
  events: z.array(eventSchema),
})
const documentSchema: z.ZodType<PlanWatchesDocument> = z.object({
  schemaVersion: z.literal(1),
  watches: z.array(watchSchema),
})

/**
 * One wake watch per plan or task file in `<snapins>/plans/watches.json`. Synchronous atomic reads
 * and writes keep `NotifySource.pending()` synchronous so newly observed events expose on the same pass.
 */
export class PlanWatches extends JsonDocumentStore<PlanWatchesDocument> {
  private static readonly settledKeepMaxConst = 50
  private document: PlanWatchesDocument
  private readonly now: () => number

  constructor(directory: string, deps: { now?: () => number; report: (message: string) => void }) {
    super(join(directory, 'watches.json'), deps.report)
    this.now = deps.now ?? Date.now
    this.document = this.readDocumentSync()
  }

  protected get subject(): string { return 'Plan watches' }
  protected get movesUnreadableAside(): boolean { return true }
  protected get refusalConsequence(): string { return 'plan watches will not be saved until the file is repaired' }
  protected get readFailureConsequence(): string { return 'earlier plan watches could not be restored' }
  protected emptyDocument(): PlanWatchesDocument { return { schemaVersion: 1, watches: [] } }
  protected writeFailureMessage(detail: string): string { return `${this.subject} could not be saved: ${detail}` }
  protected coerce(parsed: unknown): JsonDocumentReading<PlanWatchesDocument> {
    return { document: documentSchema.parse(parsed), damaged: false }
  }

  /** Registers or replaces the watch of `path`, carrying any pending events of the replaced watch forward. */
  set(path: string, target: { sessionId: string; text: string }, seen: readonly string[]): { watch: PlanWatch; replaced: PlanWatch | null } {
    const key = PathCompare.comparable(path)
    const existing = this.document.watches.find((entry) => PathCompare.comparable(entry.path) === key) ?? null
    const pending = existing ? existing.events.filter((event) => event.state === 'pending').map((event) => ({ ...event })) : []
    const watch: PlanWatch = {
      path,
      sessionId: target.sessionId,
      text: target.text,
      since: this.now(),
      seen: [...new Set([...seen, ...(existing?.seen ?? [])])],
      events: pending,
    }
    const next: PlanWatchesDocument = {
      schemaVersion: 1,
      watches: [...this.document.watches.filter((entry) => PathCompare.comparable(entry.path) !== key), watch],
    }
    if (!this.save(next)) throw new Error('Plan watches could not be saved')
    return { watch: structuredClone(watch), replaced: existing === null ? null : structuredClone(existing) }
  }

  /** Removes the watch of `path` and returns it, or null when the file was not watched. */
  clear(path: string): PlanWatch | null {
    const key = PathCompare.comparable(path)
    const existing = this.document.watches.find((entry) => PathCompare.comparable(entry.path) === key) ?? null
    if (existing === null) return null
    const next: PlanWatchesDocument = {
      schemaVersion: 1,
      watches: this.document.watches.filter((entry) => PathCompare.comparable(entry.path) !== key),
    }
    if (!this.save(next)) throw new Error('Plan watches could not be saved')
    return structuredClone(existing)
  }

  get(path: string): PlanWatch | null {
    const key = PathCompare.comparable(path)
    const found = this.document.watches.find((entry) => PathCompare.comparable(entry.path) === key) ?? null
    return found === null ? null : structuredClone(found)
  }

  all(): readonly PlanWatch[] {
    return structuredClone(this.document.watches)
  }

  /** Adds one pending wake event for `key` if neither `seen` nor existing events already carry `key`. */
  addEvent(path: string, eventKey: string, at: number): boolean {
    const key = PathCompare.comparable(path)
    const index = this.document.watches.findIndex((entry) => PathCompare.comparable(entry.path) === key)
    if (index < 0) return false
    const current = this.document.watches[index]!
    if (current.seen.includes(eventKey) || current.events.some((event) => event.key === eventKey)) return false
    const nextWatch: PlanWatch = {
      ...current,
      seen: [...current.seen, eventKey],
      events: [...current.events, { id: randomUUID(), key: eventKey, at, attempts: 0, state: 'pending' }],
    }
    const watches = this.document.watches.map((entry, entryIndex) => entryIndex === index ? nextWatch : entry)
    return this.save({ schemaVersion: 1, watches })
  }

  /** Updates pending events after a notifier attempt, delivery or expiry. */
  async note(ids: readonly string[], state: 'delivered' | 'attempted' | 'expired', _at: number): Promise<void> {
    if (ids.length === 0) return
    const selected = new Set(ids)
    let changed = false
    const watches = this.document.watches.map((watch) => {
      if (!watch.events.some((event) => selected.has(event.id) && event.state === 'pending')) return watch
      changed = true
      const updated = watch.events.map((event): PlanWakeEvent => {
        if (!selected.has(event.id) || event.state !== 'pending') return event
        if (state === 'attempted') return { ...event, attempts: event.attempts + 1 }
        else if (state === 'delivered' || state === 'expired') return { ...event, state }
        else throw new Error(`Unknown plan watch notify state: ${JSON.stringify(state satisfies never)}`)
      })
      const pending = updated.filter((event) => event.state === 'pending')
      const settled = updated.filter((event) => event.state !== 'pending').slice(-PlanWatches.settledKeepMaxConst)
      return { ...watch, events: [...settled, ...pending] }
    })
    if (changed) this.save({ schemaVersion: 1, watches })
  }

  private save(next: PlanWatchesDocument): boolean {
    if (!this.writeDocumentSync(next)) return false
    this.document = next
    return true
  }
}
