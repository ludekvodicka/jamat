import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'

import { AtomicJsonFile } from '../../shared/atomicJsonFile'
import { ErrnoCode } from '../../shared/errnoCode'
import { ErrorText } from '../../shared/errorText'
import { JsonDocumentStore, type JsonDocumentReading } from '../../shared/jsonDocumentStore'
import { ticketGroupSchema, TicketGroups, type TicketGroup } from './ticketGroups'
import type { TrackerError, TrackerProject, TrackerTicket } from './trackers/ticketTracker.types'
import { triageProposalSchema, triageRunSchema, type TriageProposal, type TriageRun } from './triage/triageSchema'

export interface TicketsUiState { source: string; showEmpty: boolean; tracker: string | null }
export interface TicketsStateDocument {
  schemaVersion: 1
  ui: TicketsUiState
  groups: TicketGroup[]
  proposals: TriageProposal[]
  runs: TriageRun[]
}
export interface TrackerSnapshot {
  schemaVersion: 1
  tracker: string
  fetchedAt: number
  error: TrackerError | null
  me: { id: string; label: string } | null
  projects: { project: TrackerProject; fetchedAt: number; totalOpen: number; tickets: TrackerTicket[]; error: TrackerError | null }[]
}

const time = z.number().finite().nonnegative()
const documentSchema: z.ZodType<TicketsStateDocument> = z.object({
  schemaVersion: z.literal(1),
  ui: z.object({ source: z.string().min(1), showEmpty: z.boolean(), tracker: z.string().nullable() }),
  groups: z.array(ticketGroupSchema), proposals: z.array(triageProposalSchema), runs: z.array(triageRunSchema),
})
const ref = z.object({ tracker: z.string(), project: z.string(), ticket: z.string() })
const trackerError = z.object({
  kind: z.enum(['unreachable', 'auth', 'not-installed', 'rate-limited', 'not-found', 'conflict', 'other']),
  detail: z.string(), retryAt: time.optional(),
})
const person = z.object({ id: z.string(), label: z.string() })
const ticket = z.object({
  ref, displayRef: z.string(), url: z.string(), number: z.number().int().nullable(), title: z.string(), state: z.enum(['open', 'closed']),
  priority: z.string().nullable(), type: z.string().nullable(), labels: z.array(z.string()), waiting: z.string().nullable(),
  stage: z.enum(['plan', 'plan-coop', 'implement']).nullable().optional(), level: z.string().nullable().optional(),
  blockedBy: z.array(ref), assignee: person.nullable(), authorId: z.string().nullable(),
  createdAt: time, updatedAt: time, planPath: z.string().optional(), body: z.string().optional(),
  comments: z.array(z.object({ author: z.string(), at: time, body: z.string() })).optional(),
}).transform(({ level, stage, ...rest }): TrackerTicket => ({ ...rest,
  // A snapshot saved before stages carries the level; it reads as the stage it stands for.
  stage: stage !== undefined ? stage : TicketGroups.isLevel(level) ? TicketGroups.stageOf(level).workStage : null }))
const project = z.object({ key: z.string(), name: z.string(), url: z.string(),
  locators: z.array(z.object({ kind: z.enum(['svn', 'git']), url: z.string() })) })
const snapshotSchema: z.ZodType<TrackerSnapshot> = z.object({
  schemaVersion: z.literal(1), tracker: z.string(), fetchedAt: time, error: trackerError.nullable(), me: person.nullable(),
  projects: z.array(z.object({ project, fetchedAt: time, totalOpen: z.number().int().nonnegative(), tickets: z.array(ticket),
    error: trackerError.nullable() })),
})

/**
 * `tickets.json` holds accepted work, so an unreadable file latches every write; a tracker snapshot
 * under `trackers/` is only a cache and is dropped when it cannot be read.
 */
export class TicketsStore extends JsonDocumentStore<TicketsStateDocument> {
  private static readonly trackerIdConst = /^[a-z][a-z0-9]*-[1-9]\d*$/
  private readonly directory: string
  private cached: TicketsStateDocument
  private loading: Promise<void> | null
  private writes: Promise<unknown>
  private failure: string | null

  constructor(directory: string, deps: { report: (message: string) => void }) {
    super(join(directory, 'tickets.json'), deps.report)
    this.directory = directory
    this.cached = this.emptyDocument()
    this.loading = null
    this.writes = Promise.resolve()
    this.failure = null
  }

  protected get subject(): string { return 'Tickets state' }
  protected get refusalConsequence(): string { return 'ticket groups and proposals will not be saved' }
  protected get readFailureConsequence(): string { return this.refusalConsequence }
  protected emptyDocument(): TicketsStateDocument {
    return { schemaVersion: 1, ui: { source: 'all', showEmpty: false, tracker: null }, groups: [], proposals: [], runs: [] }
  }
  protected coerce(parsed: unknown): JsonDocumentReading<TicketsStateDocument> {
    return { document: documentSchema.parse(parsed), damaged: false }
  }
  protected writeFailureMessage(detail: string): string { return `${this.subject} could not be saved: ${detail}` }

  async read(): Promise<{ ok: true; document: TicketsStateDocument } | { ok: false; latched: string }> {
    this.loading ??= this.load()
    await this.loading
    return this.latched ? { ok: false, latched: this.failure! } : { ok: true, document: structuredClone(this.cached) }
  }

  /** Changes apply one after another, each to a fresh copy of the state the previous one left. */
  update(change: (doc: TicketsStateDocument) => TicketsStateDocument): Promise<boolean> {
    return this.chain(async () => {
      await this.read()
      if (!this.mayWrite()) return false
      try {
        const changed = this.coerce(change(structuredClone(this.cached))).document
        if (!await this.writeDocument(changed)) return false
        this.cached = changed
        return true
      } catch (error) {
        this.report(this.writeFailureMessage(ErrorText.of(error)))
        return false
      }
    })
  }

  async snapshot(tracker: string): Promise<TrackerSnapshot | null> {
    if (!TicketsStore.trackerIdConst.test(tracker)) return null
    try {
      const parsed = snapshotSchema.parse(JSON.parse(await readFile(this.snapshotFile(tracker), 'utf8')))
      return parsed.tracker === tracker ? parsed : null
    } catch { return null }
  }

  saveSnapshot(value: TrackerSnapshot): Promise<boolean> {
    return this.chain(async () => {
      try {
        if (!TicketsStore.trackerIdConst.test(value.tracker)) throw new Error(`invalid tracker id ${value.tracker}`)
        const checked = snapshotSchema.parse(value)
        await AtomicJsonFile.ensureDirectoryAsync(join(this.directory, 'trackers'))
        await AtomicJsonFile.writeAsync(this.snapshotFile(value.tracker), checked, { compact: true })
        return true
      } catch (error) {
        this.report(`Tickets snapshot of ${value.tracker} could not be saved: ${ErrorText.of(error)}`)
        return false
      }
    })
  }

  private snapshotFile(tracker: string): string { return join(this.directory, 'trackers', `${tracker}.json`) }

  private chain(work: () => Promise<boolean>): Promise<boolean> {
    const next = this.writes.then(work)
    this.writes = next.catch(() => undefined)
    return next
  }

  private async load(): Promise<void> {
    // The shared store reads an unreadable file as absence; accepted groups must survive one.
    try {
      try { await stat(this.file) }
      catch (error) {
        if (ErrnoCode.of(error) === 'ENOENT') return
        throw error
      }
      const loaded = this.coerce(JSON.parse(await readFile(this.file, 'utf8'))).document
      // A triage process does not survive a client restart; any stored `running` run reads interrupted (U16).
      const hasRunning = loaded.runs.some((run) => run.state === 'running')
      this.cached = !hasRunning ? loaded : {
        ...loaded,
        runs: loaded.runs.map((run) => run.state === 'running'
          ? { ...run, state: 'interrupted' as const, error: 'Interrupted, run again' } : run),
      }
      if (hasRunning) await this.writeDocument(this.cached)
    } catch (error) {
      this.failure = ErrorText.of(error)
      this.latchRead()
      this.report(`${this.subject} is latched: ${this.failure}`)
    }
  }
}
