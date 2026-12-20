import { createHash } from 'node:crypto'
import { readFileSync, renameSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { dirname } from 'node:path'

import { z } from 'zod'

import { AtomicJsonFile } from '../../shared/atomicJsonFile'
import { JsonShape } from '../../shared/jsonShape'
import { SessionClaims } from './sessionClaims'
import { ShellPathNames } from './shellPathNames'
import { transcriptCursorSchema, type TranscriptCursorState } from './transcriptCursor'

const time = z.number().finite()
const pathClaimSchema = z.object({
  path: z.string(),
  source: z.enum(['tool', 'shell', 'status']),
  lastWriteAt: time,
  settledAt: time.nullable(),
})
const shellRunSchema = z.object({ command: z.string(), startedAt: time, endedAt: time })
const sessionBaseFields = {
  /** Every conversation id seen for the Jamat session, oldest first. */
  nativeIds: z.array(z.string()),
  /** Transcript file to where its reading stopped. */
  cursors: z.record(z.string(), transcriptCursorSchema),
  claims: z.array(pathClaimSchema),
  /** The last time the session was a candidate. */
  seenAt: time,
}
const sessionSchema = z.object({
  ...sessionBaseFields,
  shellRuns: z.array(shellRunSchema).max(SessionClaims.maxShellRunsConst),
})
const cacheSchema = z.object({
  schema: z.literal(3),
  sessions: z.record(z.string(), sessionSchema),
})
const legacyV2CacheSchema = z.object({
  schema: z.literal(2),
  sessions: z.record(z.string(), sessionSchema),
})
const legacyV1CacheSchema = z.object({
  schema: z.literal(1),
  sessions: z.record(z.string(), z.object({
    ...sessionBaseFields,
    shellRuns: z.array(shellRunSchema),
  })),
})

export type ClaimCacheSession = z.infer<typeof sessionSchema>
export type ClaimCacheContent = z.infer<typeof cacheSchema>

/**
 * `session-claims.json` (D8): the claims, transcript cursors, shell runs and conversation ids of each
 * Jamat session, so a restart or a `/clear` neither forgets earlier edits nor reads every transcript
 * again. Disposable: a missing or invalid file is an empty cache and the transcripts rebuild it. It
 * is written only after a change, at most once per five minutes, and once more on stop.
 */
export class ClaimCache {
  static readonly schemaVersionConst = 3
  static readonly writeIntervalMillisecondsConst = 5 * 60_000
  /** The session record archive takes ended records after the same week. */
  static readonly absentMillisecondsConst = 7 * 24 * 60 * 60_000

  private readonly file: string
  private readonly now: () => number
  /** SHA-256 of the text last read or written, avoiding pinning a full JSON copy in heap. */
  private writtenHash: string | null = null
  private upgraded = false
  private pending: (() => ClaimCacheContent) | null = null
  private timer: ReturnType<typeof setTimeout> | null = null
  private writing: Promise<void> = Promise.resolve()

  constructor(file: string, now: () => number) {
    this.file = file
    this.now = now
  }

  static empty(): ClaimCacheContent {
    return { schema: ClaimCache.schemaVersionConst, sessions: {} }
  }

  /** Whether a session last seen at `seenAt` is gone long enough to drop. */
  static expired(seenAt: number, now: number): boolean {
    return now - seenAt > ClaimCache.absentMillisecondsConst
  }

  /** True when `load()` upgraded an older schema in memory and the compacted file should be saved. */
  needsWrite(): boolean {
    return this.upgraded
  }

  /** Never throws: an invalid file is kept once beside it (`session-claims.invalid.json`) and the cache starts empty. */
  load(): ClaimCacheContent {
    let text: string
    try { text = readFileSync(this.file, 'utf8') }
    catch { return ClaimCache.empty() }
    let parsed: unknown
    try { parsed = JSON.parse(text) }
    catch { return this.invalid() }
    if (JsonShape.isRecord(parsed) && parsed['schema'] === 1)
      return this.upgradeV1(parsed)
    if (JsonShape.isRecord(parsed) && parsed['schema'] === 2)
      return this.upgradeV2(parsed)
    const value = cacheSchema.safeParse(parsed)
    if (!value.success) return this.invalid()
    this.writtenHash = ClaimCache.hashOf(JSON.stringify(value.data))
    this.upgraded = false
    return value.data
  }

  /** Defers snapshot cloning until the write interval elapses or `flush()` runs. */
  scheduleWrite(provide: () => ClaimCacheContent): void {
    this.pending = provide
    if (this.timer !== null) return
    this.timer = setTimeout(() => {
      this.timer = null
      void this.writePending()
    }, ClaimCache.writeIntervalMillisecondsConst)
  }

  /** Writes a pending change at once; for the stop of the worker. */
  async flush(): Promise<void> {
    if (this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
    }
    await this.writePending()
  }

  private writePending(): Promise<void> {
    this.writing = this.writing.then(async () => {
      const provide = this.pending
      this.pending = null
      if (provide === null) return
      const content = provide()
      const now = this.now()
      const kept: ClaimCacheContent = {
        schema: ClaimCache.schemaVersionConst,
        sessions: Object.fromEntries(Object.entries(content.sessions)
          .filter(([, session]) => !ClaimCache.expired(session.seenAt, now))),
      }
      const text = JSON.stringify(kept)
      const hash = ClaimCache.hashOf(text)
      if (hash === this.writtenHash) {
        this.upgraded = false
        return
      }
      try {
        await mkdir(dirname(this.file), { recursive: true })
        await AtomicJsonFile.writeTextAsync(this.file, text)
        this.writtenHash = hash
        this.upgraded = false
      }
      // A failed write leaves the last good file; the next change tries again.
      catch { /* the cache is disposable */ }
    })
    return this.writing
  }

  /**
   * Migrates a schema-1 cache in place: drops Claude cursors with leaked `pending`/`shells` from
   * `api-request-blob` records, compacts retained shell runs, and drops status-attributed claims
   * (re-derived cleanly under the exact ancestor directory matching rule).
   */
  private upgradeV1(parsed: Record<string, unknown>): ClaimCacheContent {
    const legacy = legacyV1CacheSchema.safeParse(parsed)
    if (!legacy.success) return this.invalid()
    const sessions: Record<string, ClaimCacheSession> = {}
    for (const [sessionId, session] of Object.entries(legacy.data.sessions)) {
      const cursors: Record<string, TranscriptCursorState> = {}
      for (const [file, cursor] of Object.entries(session.cursors))
        if (!ClaimCache.hasLeakedClaudeExtractor(cursor)) cursors[file] = cursor
      sessions[sessionId] = {
        nativeIds: session.nativeIds,
        cursors,
        claims: session.claims.filter((claim) => claim.source !== 'status'),
        shellRuns: session.shellRuns
          .slice(-SessionClaims.maxShellRunsConst)
          .map((run) => ({ command: ShellPathNames.compact(run.command), startedAt: run.startedAt, endedAt: run.endedAt })),
        seenAt: session.seenAt,
      }
    }
    this.writtenHash = null
    this.upgraded = true
    return { schema: ClaimCache.schemaVersionConst, sessions }
  }

  /**
   * Migrates a schema-2 cache in place: drops `status` claims that earlier ancestor matching could
   * attribute across sibling subtrees (such as `.aidocs/temp` matching `.aidocs/plans`).
   */
  private upgradeV2(parsed: Record<string, unknown>): ClaimCacheContent {
    const legacy = legacyV2CacheSchema.safeParse(parsed)
    if (!legacy.success) return this.invalid()
    const sessions: Record<string, ClaimCacheSession> = {}
    for (const [sessionId, session] of Object.entries(legacy.data.sessions))
      sessions[sessionId] = {
        ...session,
        claims: session.claims.filter((claim) => claim.source !== 'status'),
      }
    this.writtenHash = null
    this.upgraded = true
    return { schema: ClaimCache.schemaVersionConst, sessions }
  }

  private invalid(): ClaimCacheContent {
    try { renameSync(this.file, `${this.file.replace(/\.json$/i, '')}.invalid.json`) }
    catch { /* the next write replaces it anyway */ }
    this.writtenHash = null
    this.upgraded = false
    return ClaimCache.empty()
  }

  private static hasLeakedClaudeExtractor(cursor: TranscriptCursorState): boolean {
    if (cursor.agentId !== 'claude' || !JsonShape.isRecord(cursor.extractor)) return false
    const pending = cursor.extractor['pending']
    const shells = cursor.extractor['shells']
    return Array.isArray(pending) && pending.length > 0 || Array.isArray(shells) && shells.length > 0
  }

  private static hashOf(text: string): string {
    return createHash('sha256').update(text).digest('hex')
  }
}
