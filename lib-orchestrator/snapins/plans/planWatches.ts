import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { z } from 'zod'

import { JsonDocumentStore, type JsonDocumentReading } from '../../shared/jsonDocumentStore'
import { PathCompare } from '../../shared/pathCompare'
import type { AttemptPhase, PlanWatchPhase } from '../snapinsApi.types'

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
  onPhases: PlanWatchPhase[]
  since: number
  seen: string[]
  seenPhases: Record<string, AttemptPhase>
  events: PlanWakeEvent[]
}

export interface PlanWatchesDocument {
  schemaVersion: 1
  watches: PlanWatch[]
}

const time = z.number().finite().nonnegative()
const watchPhaseSchema = z.enum(['review', 'waiting', 'blocked'] satisfies PlanWatchPhase[])
const attemptPhaseSchema = z.enum(['pending', 'working', 'waiting', 'blocked', 'review', 'completed', 'ended'] satisfies AttemptPhase[])
const eventSchema: z.ZodType<PlanWakeEvent> = z.object({
  id: z.string().min(1),
  key: z.string().min(1),
  at: time,
  attempts: z.number().int().nonnegative(),
  state: z.enum(['pending', 'delivered', 'expired']),
})
const watchSchema = z.object({
  path: z.string().min(1),
  sessionId: z.string().min(1),
  text: z.string().min(1),
  onPhases: z.array(watchPhaseSchema).default([]),
  since: time,
  seen: z.array(z.string()),
  seenPhases: z.record(z.string(), attemptPhaseSchema).default({}),
  events: z.array(eventSchema),
})
const documentSchema: z.ZodType<PlanWatchesDocument, unknown> = z.object({
  schemaVersion: z.literal(1),
  watches: z.array(watchSchema),
})

export interface PlanWatchesDeps {
  now?: () => number
  report: (message: string) => void
  /** Key normalizer for watch lookup; defaults to `PathCompare.comparable` for file watches. */
  normalizeKey?: (key: string) => string
  subject?: string
}

/**
 * One wake watch per watched key (a plan/task file path in `<snapins>/plans/watches.json`, or a ticket
 * group item key in `<snapins>/tickets/watches.json`). Synchronous atomic reads and writes keep
 * `NotifySource.pending()` synchronous so newly observed events expose on the same pass.
 */
export class PlanWatches extends JsonDocumentStore<PlanWatchesDocument> {
  private static readonly settledKeepMaxConst = 50
  private document: PlanWatchesDocument
  private readonly now: () => number
  private readonly normalizeKey: (key: string) => string
  private readonly subjectLabel: string

  constructor(directory: string, deps: PlanWatchesDeps) {
    super(join(directory, 'watches.json'), deps.report)
    this.now = deps.now ?? Date.now
    this.normalizeKey = deps.normalizeKey ?? PathCompare.comparable
    this.subjectLabel = deps.subject ?? 'Plan watches'
    this.document = this.readDocumentSync()
  }

  protected get subject(): string { return this.subjectLabel }
  protected get movesUnreadableAside(): boolean { return true }
  protected get refusalConsequence(): string { return `${this.subjectLabel.toLowerCase()} will not be saved until the file is repaired` }
  protected get readFailureConsequence(): string { return `earlier ${this.subjectLabel.toLowerCase()} could not be restored` }
  protected emptyDocument(): PlanWatchesDocument { return { schemaVersion: 1, watches: [] } }
  protected writeFailureMessage(detail: string): string { return `${this.subject} could not be saved: ${detail}` }
  protected coerce(parsed: unknown): JsonDocumentReading<PlanWatchesDocument> {
    return { document: documentSchema.parse(parsed), damaged: false }
  }

  /** Registers or replaces the watch of `path`, carrying any pending events of the replaced watch forward. */
  set(
    path: string,
    target: { sessionId: string; text: string; onPhases?: readonly PlanWatchPhase[] },
    seen: readonly string[],
    seenPhases?: Readonly<Record<string, AttemptPhase>>,
  ): { watch: PlanWatch; replaced: PlanWatch | null } {
    const key = this.normalizeKey(path)
    const existing = this.document.watches.find((entry) => this.normalizeKey(entry.path) === key) ?? null
    const pending = existing ? existing.events.filter((event) => event.state === 'pending').map((event) => ({ ...event })) : []
    const onPhases = [...new Set(target.onPhases ?? [])]
    const watch: PlanWatch = {
      path,
      sessionId: target.sessionId,
      text: target.text,
      onPhases,
      since: this.now(),
      seen: [...new Set([...seen, ...(existing?.seen ?? [])])],
      seenPhases: onPhases.length === 0 ? {} : { ...(seenPhases ?? {}) },
      events: pending,
    }
    const next: PlanWatchesDocument = {
      schemaVersion: 1,
      watches: [...this.document.watches.filter((entry) => this.normalizeKey(entry.path) !== key), watch],
    }
    if (!this.save(next)) throw new Error(`${this.subjectLabel} could not be saved`)
    return { watch: structuredClone(watch), replaced: existing === null ? null : structuredClone(existing) }
  }

  /** Removes the watch of `path` and returns it, or null when the key was not watched. */
  clear(path: string): PlanWatch | null {
    const key = this.normalizeKey(path)
    const existing = this.document.watches.find((entry) => this.normalizeKey(entry.path) === key) ?? null
    if (existing === null) return null
    const next: PlanWatchesDocument = {
      schemaVersion: 1,
      watches: this.document.watches.filter((entry) => this.normalizeKey(entry.path) !== key),
    }
    if (!this.save(next)) throw new Error(`${this.subjectLabel} could not be saved`)
    return structuredClone(existing)
  }

  get(path: string): PlanWatch | null {
    const key = this.normalizeKey(path)
    const found = this.document.watches.find((entry) => this.normalizeKey(entry.path) === key) ?? null
    return found === null ? null : structuredClone(found)
  }

  all(): readonly PlanWatch[] {
    return structuredClone(this.document.watches)
  }

  /** Adds one pending wake event for `key` if neither `seen` nor existing events already carry `key`. */
  addEvent(path: string, eventKey: string, at: number): boolean {
    const key = this.normalizeKey(path)
    const index = this.document.watches.findIndex((entry) => this.normalizeKey(entry.path) === key)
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

  /** Records each attempt's current phase and adds one pending wake per entry into a phase listed in `onPhases`. */
  observePhases(path: string, phases: Readonly<Record<string, AttemptPhase>>, at: number): boolean {
    const key = this.normalizeKey(path)
    const index = this.document.watches.findIndex((entry) => this.normalizeKey(entry.path) === key)
    if (index < 0) return false
    const current = this.document.watches[index]!
    if (current.onPhases.length === 0) return false
    const added: PlanWakeEvent[] = []
    for (const [attemptId, phase] of Object.entries(phases))
      if (current.seenPhases[attemptId] !== phase && (current.onPhases as readonly AttemptPhase[]).includes(phase))
        added.push({ id: randomUUID(), key: `${attemptId}:phase:${phase}`, at, attempts: 0, state: 'pending' })
    const currentKeys = Object.keys(current.seenPhases)
    const nextKeys = Object.keys(phases)
    const phasesChanged = currentKeys.length !== nextKeys.length
      || nextKeys.some((attemptId) => current.seenPhases[attemptId] !== phases[attemptId])
    if (added.length === 0 && !phasesChanged) return false
    const nextWatch: PlanWatch = {
      ...current,
      seenPhases: { ...phases },
      events: added.length === 0 ? current.events : [...current.events, ...added],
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
