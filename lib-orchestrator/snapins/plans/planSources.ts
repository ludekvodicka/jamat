import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'

import { ErrnoCode } from '../../shared/errnoCode'
import { ErrorText } from '../../shared/errorText'
import { JsonDocumentStore, type JsonDocumentReading } from '../../shared/jsonDocumentStore'
import type { SessionAgentId, SessionSourceKind } from '../../sessionManager/sessionManagerApi.types'

/** One ticket bound to a plan open, closing after the commit once all its item ids are applied. */
export interface PlanSourceTicket {
  ref: string
  tracker: string
  project: string
  ticket: string
  items: string[]
}

/** One open of a plan or task file: the snap-in item it lists, and what its launch gives the session. */
export interface PlanSource {
  key: string
  kind: SessionSourceKind
  /** The real path of the plan or task file. */
  path: string
  /** The catalog project the session belongs to in the tree. */
  target: { categoryId: string; projectPath: string }
  /** The directory the session starts in (at or below `target.projectPath`); absent in older records means `target.projectPath`. */
  ownerDirectory?: string
  items: string[]
  label: string | null
  number: string | null
  title: string
  isolation: 'wt' | 'wc'
  /** The session excluded from the WC busy check, which asked for this WC start; null for none. */
  caller: string | null
  /** The calling session that started this open (wt or wc), recorded as the child's parent link when live. */
  parentSessionId?: string
  agent: SessionAgentId | null
  model: string | null
  effort: string | null
  tickets: PlanSourceTicket[]
  createdAt: number
}
export interface PlanSourcesDocument { schemaVersion: 1; sources: PlanSource[] }

const time = z.number().finite().nonnegative()
const ticketSchema: z.ZodType<PlanSourceTicket> = z.object({
  ref: z.string().min(1), tracker: z.string().min(1), project: z.string().min(1), ticket: z.string().min(1),
  items: z.array(z.string().min(1)),
})
const sourceSchema: z.ZodType<PlanSource> = z.object({
  key: z.string().min(1), kind: z.enum(['plan', 'task']), path: z.string().min(1),
  target: z.object({ categoryId: z.string().min(1), projectPath: z.string().min(1) }),
  ownerDirectory: z.string().min(1).optional(), items: z.array(z.string()),
  label: z.string().nullable(), number: z.string().nullable(), title: z.string().min(1), isolation: z.enum(['wt', 'wc']),
  caller: z.string().nullable(), parentSessionId: z.string().min(1).optional(), agent: z.enum(['claude', 'codex', 'antigravity']).nullable(), model: z.string().nullable(),
  effort: z.string().nullable(), tickets: z.array(ticketSchema).optional().default([]), createdAt: time,
})
const documentSchema: z.ZodType<PlanSourcesDocument> = z.object({ schemaVersion: z.literal(1), sources: z.array(sourceSchema) })
  .refine((value) => new Set(value.sources.map((source) => source.key)).size === value.sources.length, 'A source key is used twice')

/** `<snapins>/plans/plans.json`; an unreadable file latches every write, so a stored open is never lost to a fallback. */
export class PlanSources extends JsonDocumentStore<PlanSourcesDocument> {
  /** A source record goes this long after its attempt completed or ended, as ticket groups do. */
  static readonly keepMsConst = 14 * 86_400_000

  static directoryOf(source: Pick<PlanSource, 'target' | 'ownerDirectory'>): string {
    return source.ownerDirectory ?? source.target.projectPath
  }
  private cached: PlanSourcesDocument
  private loading: Promise<void> | null
  private writes: Promise<unknown>
  private failure: string | null

  constructor(directory: string, deps: { report: (message: string) => void }) {
    super(join(directory, 'plans.json'), deps.report)
    this.cached = this.emptyDocument()
    this.loading = null
    this.writes = Promise.resolve()
    this.failure = null
  }

  protected get subject(): string { return 'Plan and task sources' }
  protected get refusalConsequence(): string { return 'plan and task opens will not be saved' }
  protected get readFailureConsequence(): string { return this.refusalConsequence }
  protected emptyDocument(): PlanSourcesDocument { return { schemaVersion: 1, sources: [] } }
  protected coerce(parsed: unknown): JsonDocumentReading<PlanSourcesDocument> {
    return { document: documentSchema.parse(parsed), damaged: false }
  }
  protected writeFailureMessage(detail: string): string { return `${this.subject} could not be saved: ${detail}` }

  async read(): Promise<{ ok: true; document: PlanSourcesDocument } | { ok: false; latched: string }> {
    this.loading ??= this.load()
    await this.loading
    return this.latched ? { ok: false, latched: this.failure ?? 'unreadable' } : { ok: true, document: structuredClone(this.cached) }
  }

  /** Changes apply one after another, each to a fresh copy of the state the previous one left. */
  update(change: (doc: PlanSourcesDocument) => PlanSourcesDocument): Promise<boolean> {
    const next = this.writes.then(async () => {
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
    this.writes = next.catch(() => undefined)
    return next
  }

  private async load(): Promise<void> {
    try {
      try { await stat(this.file) }
      catch (error) {
        if (ErrnoCode.of(error) === 'ENOENT') return
        throw error
      }
      this.cached = this.coerce(JSON.parse(await readFile(this.file, 'utf8'))).document
    } catch (error) {
      this.failure = ErrorText.of(error)
      this.latchRead()
      this.report(`${this.subject} is latched: ${this.failure}`)
    }
  }
}
