import { open, stat } from 'node:fs/promises'

import { SessionMutationRules } from '../fileChangesManager/sessionMutationsView'
import type { ProviderTranscriptView } from '../projectManager/providerTranscriptView'
import type { SessionAgentId } from '../sessionManager/sessionManagerApi.types'
import { BoundedMap } from '../shared/boundedMap'
import { PathCompare } from '../shared/pathCompare'
import { SessionDocumentPaths, type SessionDocumentPlace } from './sessionDocumentPaths'
import { SessionDocumentRecords } from './sessionDocumentRecords'
import type { SessionDocument, SessionDocuments, SessionDocumentsReading } from './sessionDocumentsApi.types'

/** Where one session's transcripts are, where it works, and the plan its facet names. */
export interface SessionDocumentsContext {
  agentId: SessionAgentId
  nativeSessionId: string
  /** The directory the agent's transcripts are filed under. */
  transcriptCwd: string
  /** Where the session works: relative names in its transcript are read against it. */
  cwd: string
  /** The catalog project of the session, or null; labels are relative to it first. */
  projectRoot: string | null
  /** The plan file the session's plan or ticket facet names, absolute or relative to the project. */
  sessionPlan: string | null
}

interface DocumentMarks {
  path: string
  writtenAt: number | null
  referencedAt: number | null
}

/** Where the reading of one transcript stopped, and what it found so far. */
interface TranscriptDocumentCursor {
  identity: string
  size: number
  mtimeMs: number
  offset: number
  carry: Buffer
  lastAt: number
  marks: Map<string, DocumentMarks>
}

/**
 * The documents of one session, read from its transcript and its sub-agents' transcripts: what a
 * tool wrote, what it read, and what a prompt or a shell command named, under `.aidocs/` and
 * `docs/`, checked against the disk. Each transcript is read past where the last call stopped, in
 * 64 KiB chunks, and only lines that mention a document folder are parsed, so a later call costs a
 * `stat` per transcript.
 */
export class SessionDocumentsReader {
  static readonly chunkBytesConst = 65_536
  /** Transcripts kept between calls; past this the oldest is read again from its start. */
  private static readonly cursorsMaxConst = 64
  /** Distinct paths one transcript keeps; a session past this keeps its first ones. */
  private static readonly marksMaxConst = 2_000
  private static readonly documentsMaxConst = 300
  private static readonly referencedMaxConst = 30
  private static readonly statConcurrencyConst = 16

  private readonly transcripts: Pick<ProviderTranscriptView, 'resolve' | 'subagentFiles'>
  private readonly cursors = new Map<string, TranscriptDocumentCursor>()
  /** One read at a time: two reads of one transcript would move the same cursor twice. */
  private queue: Promise<unknown> = Promise.resolve()

  constructor(transcripts: Pick<ProviderTranscriptView, 'resolve' | 'subagentFiles'>) {
    this.transcripts = transcripts
  }

  read(context: SessionDocumentsContext): Promise<SessionDocumentsReading> {
    const reading = this.queue.then(() => this.readNow(context))
    this.queue = reading.catch(() => undefined)
    return reading
  }

  private async readNow(context: SessionDocumentsContext): Promise<SessionDocumentsReading> {
    const agent = { agentId: context.agentId, cwd: context.transcriptCwd, nativeSessionId: context.nativeSessionId }
    const ref = await this.transcripts.resolve(agent).catch(() => null)
    if (ref === null) return { kind: 'none', reason: 'no transcript for this session' }
    const since = SessionMutationRules.subagentsSince(ref)
    const subagents = since === null ? [] : await this.transcripts.subagentFiles({ ...agent, since }).catch(() => [])
    const marks = new Map<string, DocumentMarks>()
    for (const file of [ref.file, ...subagents.map((subagent) => subagent.file)]) {
      const found = await this.marksOf(file, context)
      if (found === null) continue
      for (const [key, mark] of found) {
        const known = marks.get(key)
        marks.set(key, known === undefined ? { ...mark } : {
          path: known.path,
          writtenAt: SessionDocumentsReader.later(known.writtenAt, mark.writtenAt),
          referencedAt: SessionDocumentsReader.later(known.referencedAt, mark.referencedAt),
        })
      }
    }
    return { kind: 'ok', documents: await this.documentsOf([...marks.values()], context) }
  }

  /** The documents found, checked against the disk, and the plan chosen among them. */
  private async documentsOf(marks: readonly DocumentMarks[], context: SessionDocumentsContext): Promise<SessionDocuments> {
    const roots = [context.projectRoot, context.cwd].filter((root) => root !== null)
    const recent = [...marks]
      .sort((left, right) => SessionDocumentsReader.lastOf(right) - SessionDocumentsReader.lastOf(left))
      .slice(0, SessionDocumentsReader.documentsMaxConst)
    const found = await BoundedMap.run(recent, SessionDocumentsReader.statConcurrencyConst, async (mark) => {
      const path = await SessionDocumentsReader.existing(mark.path)
      const place = path === null ? null : SessionDocumentPaths.placeOf(path)
      return path === null || place === null ? null : SessionDocumentsReader.documentOf(path, place, mark, roots)
    })
    const byPath = new Map<string, SessionDocument>()
    for (const document of found) {
      if (document === null) continue
      const key = PathCompare.comparable(document.path)
      const known = byPath.get(key)
      byPath.set(key, known === undefined ? document : {
        ...known,
        writtenAt: SessionDocumentsReader.later(known.writtenAt, document.writtenAt),
        referencedAt: SessionDocumentsReader.later(known.referencedAt, document.referencedAt),
      })
    }
    const documents = [...byPath.values()]
    const written = documents.filter((document) => document.writtenAt !== null)
      .sort((left, right) => right.writtenAt! - left.writtenAt!)
    const referenced = documents
      .filter((document) => document.writtenAt === null && document.area === 'aidocs')
      .sort((left, right) => right.referencedAt! - left.referencedAt!)
      .slice(0, SessionDocumentsReader.referencedMaxConst)
    return { plan: await this.planOf(context, documents, roots), written, referenced }
  }

  /** The facet's plan first, then the plan written last, then the plan read or named last. */
  private async planOf(context: SessionDocumentsContext, documents: readonly SessionDocument[],
    roots: readonly string[]): Promise<SessionDocuments['plan']> {
    if (context.sessionPlan !== null) {
      for (const root of roots) {
        const absolute = SessionDocumentPaths.absoluteOf(context.sessionPlan, root)
        const path = absolute === null ? null : await SessionDocumentsReader.existing(absolute)
        if (path === null) continue
        const known = documents.find((document) => PathCompare.comparable(document.path) === PathCompare.comparable(path))
        const place = SessionDocumentPaths.placeOf(path) ?? { area: 'aidocs' as const, folder: SessionDocumentPaths.planFolderConst, completed: false }
        return { document: known ?? SessionDocumentsReader.documentOf(path, place, { path, writtenAt: null, referencedAt: null }, roots), source: 'session' }
      }
    }
    const plans = documents.filter((document) => document.folder === SessionDocumentPaths.planFolderConst)
    const written = SessionDocumentsReader.latest(plans, (document) => document.writtenAt)
    if (written !== null) return { document: written, source: 'written' }
    const referenced = SessionDocumentsReader.latest(plans, (document) => document.referencedAt)
    return referenced === null ? null : { document: referenced, source: 'referenced' }
  }

  /** The marks of one transcript; null for a transcript that cannot be read now. */
  private async marksOf(file: string, context: SessionDocumentsContext): Promise<ReadonlyMap<string, DocumentMarks> | null> {
    let stats
    try { stats = await stat(file) }
    catch { return null }
    const identity = stats.ino ? `${stats.dev}:${stats.ino}:${stats.birthtimeMs}` : file
    const key = `${file}\n${PathCompare.comparable(context.cwd)}`
    const previous = this.cursors.get(key)
    const restart = previous === undefined || previous.identity !== identity
      || stats.size < previous.size || stats.mtimeMs < previous.mtimeMs
    const cursor: TranscriptDocumentCursor = restart
      ? { identity, size: 0, mtimeMs: 0, offset: 0, carry: Buffer.alloc(0), lastAt: 0, marks: new Map() }
      : previous
    this.cursors.delete(key)
    if (cursor.offset < stats.size) {
      try { await this.append(file, cursor, stats.size, context) }
      catch { return null }
    }
    cursor.size = stats.size
    cursor.mtimeMs = stats.mtimeMs
    this.cursors.set(key, cursor)
    if (this.cursors.size > SessionDocumentsReader.cursorsMaxConst) this.cursors.delete(this.cursors.keys().next().value!)
    return cursor.marks
  }

  private async append(file: string, cursor: TranscriptDocumentCursor, end: number, context: SessionDocumentsContext): Promise<void> {
    const rules = new SessionDocumentRecords(context.agentId, cursor.lastAt)
    const mark = (name: string, at: number, written: boolean): void => {
      const path = SessionDocumentPaths.absoluteOf(name, context.cwd)
      if (path === null || SessionDocumentPaths.placeOf(path) === null) return
      const key = PathCompare.comparable(path)
      const known = cursor.marks.get(key)
      if (known === undefined && cursor.marks.size >= SessionDocumentsReader.marksMaxConst) return
      const marks = known ?? { path, writtenAt: null, referencedAt: null }
      if (written) marks.writtenAt = SessionDocumentsReader.later(marks.writtenAt, at)
      else marks.referencedAt = SessionDocumentsReader.later(marks.referencedAt, at)
      cursor.marks.set(key, marks)
    }
    const sink = {
      written: (path: string, at: number) => mark(path, at, true),
      read: (path: string, at: number) => mark(path, at, false),
      text: (text: string, at: number) => { for (const name of SessionDocumentPaths.namesIn(text)) mark(name, at, false) },
    }
    const handle = await open(file, 'r')
    try {
      while (cursor.offset < end) {
        const buffer = Buffer.alloc(Math.min(SessionDocumentsReader.chunkBytesConst, end - cursor.offset))
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, cursor.offset)
        if (bytesRead === 0) break
        cursor.offset += bytesRead
        const content = Buffer.concat([cursor.carry, buffer.subarray(0, bytesRead)])
        let from = 0
        for (let newline = content.indexOf(10, from); newline >= 0; newline = content.indexOf(10, from)) {
          const line = content.subarray(from, newline).toString('utf8')
          from = newline + 1
          if (!SessionDocumentPaths.mayName(line)) continue
          let raw: unknown
          try { raw = JSON.parse(line) }
          catch { continue }
          rules.record(raw, sink)
        }
        cursor.carry = content.subarray(from)
      }
    }
    finally {
      cursor.lastAt = rules.state()
      await handle.close()
    }
  }

  /** The path if it is a file, else its archived place under `.aidocs/completed/` if that is one. */
  private static async existing(path: string): Promise<string | null> {
    for (const candidate of [path, SessionDocumentPaths.archivedOf(path)]) {
      if (candidate === null) continue
      const stats = await stat(candidate).catch(() => null)
      if (stats?.isFile() === true) return candidate
    }
    return null
  }

  private static documentOf(path: string, place: SessionDocumentPlace, mark: DocumentMarks, roots: readonly string[]): SessionDocument {
    return {
      path,
      label: SessionDocumentPaths.labelOf(path, roots),
      area: place.area,
      folder: place.folder,
      completed: place.completed,
      writtenAt: mark.writtenAt,
      referencedAt: mark.referencedAt,
    }
  }

  private static latest(documents: readonly SessionDocument[], at: (document: SessionDocument) => number | null): SessionDocument | null {
    let best: SessionDocument | null = null
    for (const document of documents) {
      const time = at(document)
      if (time !== null && (best === null || time > at(best)!)) best = document
    }
    return best
  }

  private static lastOf(mark: DocumentMarks): number {
    return Math.max(mark.writtenAt ?? 0, mark.referencedAt ?? 0)
  }

  private static later(left: number | null, right: number | null): number | null {
    if (left === null) return right
    if (right === null) return left
    return Math.max(left, right)
  }
}
