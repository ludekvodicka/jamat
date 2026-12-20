import { randomUUID } from 'node:crypto'
import { appendFile, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'

import { ErrnoCode } from '../shared/errnoCode'
import { ErrorText } from '../shared/errorText'
import { JsonlRecords } from '../shared/jsonlRecords'
import { WindowsHeldFile } from '../shared/windowsHeldFile'
import type {
  TimedSessionRunAutoClose,
  TimedSessionRunRecord,
  TimedSessionScheduleState,
  TimedSessionsRuntimeState,
} from './timedSessionsApi.types'

const maxAutoCloseNoteCharactersConst = 1_000

const runRecordSchema = z.strictObject({
  runId: z.string().min(1),
  scheduleId: z.string().min(1),
  scheduleName: z.string(),
  trigger: z.enum(['schedule', 'catch-up', 'manual']),
  scheduledFor: z.string().nullable(),
  at: z.string().min(1),
  status: z.enum(['started', 'skipped', 'failed']),
  sessionId: z.string().min(1).optional(),
  sessionTitle: z.string().optional(),
  reason: z.string().optional(),
})

const runAutoCloseLineSchema = z.strictObject({
  kind: z.literal('auto-closed'),
  runId: z.string().min(1),
  scheduleId: z.string().min(1),
  at: z.string().min(1),
  note: z.string().min(1).max(maxAutoCloseNoteCharactersConst).optional(),
})

const scheduleStateSchema = z.strictObject({
  lastFiredSlot: z.string().nullable(),
  lastRun: runRecordSchema.nullable(),
})

const runtimeStateSchema = z.strictObject({
  version: z.literal(1),
  lastEvaluatedAt: z.string().nullable(),
  schedules: z.record(z.string(), scheduleStateSchema),
})

/**
 * Local runtime state (`state.json`) and bounded execution history (`history.jsonl`) for Timed sessions.
 * Stored under `OrchestratorPaths.timedSessionsDirectory(identity, channel)` so periodic ticks never
 * touch `config.json` snapshots.
 */
export class TimedSessionsStore {
  static readonly maxHistoryEntriesConst = 500
  static readonly maxHistoryAgeMsConst = 30 * 24 * 60 * 60 * 1_000
  static readonly maxAutoCloseNoteCharactersConst = maxAutoCloseNoteCharactersConst
  private static readonly compactThresholdConst = 550

  static boundAutoCloseNote(note: string | undefined): string | undefined {
    if (note === undefined) return undefined
    const trimmed = note.trim()
    if (trimmed.length === 0) return undefined
    if (trimmed.length <= TimedSessionsStore.maxAutoCloseNoteCharactersConst) return trimmed
    return `${trimmed.slice(0, TimedSessionsStore.maxAutoCloseNoteCharactersConst - 1)}…`
  }

  private readonly directory: string
  private readonly stateFile: string
  private readonly historyFile: string
  private readonly report: (message: string) => void
  private readonly now: () => number
  private state: TimedSessionsRuntimeState
  private loaded: boolean
  private writes: Promise<void>
  private historyAppendsSinceCompact: number
  private reportedStateError: boolean
  private reportedHistoryError: boolean

  constructor(options: {
    directory: string
    report: (message: string) => void
    now?: () => number
  }) {
    this.directory = options.directory
    this.stateFile = join(options.directory, 'state.json')
    this.historyFile = join(options.directory, 'history.jsonl')
    this.report = options.report
    this.now = options.now ?? Date.now
    this.state = { lastEvaluatedAt: null, schedules: {} }
    this.loaded = false
    this.writes = Promise.resolve()
    this.historyAppendsSinceCompact = 0
    this.reportedStateError = false
    this.reportedHistoryError = false
  }

  async load(): Promise<TimedSessionsRuntimeState> {
    if (this.loaded) return structuredClone(this.state)
    try {
      const text = await readFile(this.stateFile, 'utf8')
      const parsed = runtimeStateSchema.safeParse(JSON.parse(text))
      if (parsed.success)
        this.state = {
          lastEvaluatedAt: parsed.data.lastEvaluatedAt,
          schedules: parsed.data.schedules,
        }
      else
        this.reportStateFailure(new Error(`Malformed timed-sessions state: ${parsed.error.issues[0]?.message ?? 'invalid schema'}`))
    } catch (error) {
      if (ErrnoCode.of(error) !== 'ENOENT') this.reportStateFailure(error)
    }
    this.loaded = true
    return structuredClone(this.state)
  }

  currentState(): TimedSessionsRuntimeState {
    return structuredClone(this.state)
  }

  scheduleStateOf(scheduleId: string): TimedSessionScheduleState {
    const existing = this.state.schedules[scheduleId]
    if (existing !== undefined) return structuredClone(existing)
    return { lastFiredSlot: null, lastRun: null }
  }

  async updateState(mutate: (state: TimedSessionsRuntimeState) => void): Promise<void> {
    const work = this.writes.then(async () => {
      if (!this.loaded) await this.load()
      const next = structuredClone(this.state)
      mutate(next)
      await this.writeStateAtomic(next)
      this.state = next
    })
    this.writes = work.catch((error: unknown) => this.reportStateFailure(error))
    await work
  }

  async pruneSchedules(validScheduleIds: ReadonlySet<string>): Promise<void> {
    const hasStale = Object.keys(this.state.schedules).some((id) => !validScheduleIds.has(id))
    if (!hasStale) return
    await this.updateState((state) => {
      for (const id of Object.keys(state.schedules))
        if (!validScheduleIds.has(id)) delete state.schedules[id]
    })
  }

  async appendRun(record: TimedSessionRunRecord): Promise<void> {
    const { autoClosed: _ignored, ...base } = record
    const parsed = runRecordSchema.parse(base)
    const work = this.writes.then(async () => {
      await mkdir(this.directory, { recursive: true })
      await appendFile(this.historyFile, `${JSON.stringify(parsed)}\n`, { mode: 0o600 })
      await this.maybeCompactAfterAppend()
    })
    this.writes = work.catch((error: unknown) => this.reportHistoryFailure(error))
    await work
  }

  /**
   * Append a second history line recording that a run closed itself, leaving the launch line
   * untouched so older builds still read it and current builds fold both lines by `runId`.
   */
  async appendRunAutoClose(entry: {
    runId: string
    scheduleId: string
    at: string
    note?: string
  }): Promise<void> {
    const note = TimedSessionsStore.boundAutoCloseNote(entry.note)
    const parsed = runAutoCloseLineSchema.parse({
      kind: 'auto-closed',
      runId: entry.runId,
      scheduleId: entry.scheduleId,
      at: entry.at,
      ...(note === undefined ? {} : { note }),
    })
    const work = this.writes.then(async () => {
      await mkdir(this.directory, { recursive: true })
      await appendFile(this.historyFile, `${JSON.stringify(parsed)}\n`, { mode: 0o600 })
      await this.maybeCompactAfterAppend()
    })
    this.writes = work.catch((error: unknown) => this.reportHistoryFailure(error))
    await work
  }

  async compact(): Promise<void> {
    const work = this.writes.then(async () => {
      const { runs, rawLines } = await this.readFoldedHistory()
      if (rawLines === 0) return
      await this.compactHistory(runs)
      this.historyAppendsSinceCompact = 0
    })
    this.writes = work.catch((error: unknown) => this.reportHistoryFailure(error))
    await work
  }

  /**
   * Returns run history sorted newest-first (stable tie-break by `runId`), filtered by optional `scheduleId`.
   */
  async readHistory(options?: { scheduleId?: string; limit?: number }): Promise<TimedSessionRunRecord[]> {
    await this.writes.catch(() => undefined)
    const { runs: all } = await this.readFoldedHistory()
    const cutoff = this.now() - TimedSessionsStore.maxHistoryAgeMsConst
    const filtered = all.filter((entry) => {
      const atMs = Date.parse(entry.at)
      if (Number.isFinite(atMs) && atMs < cutoff) return false
      if (options?.scheduleId !== undefined && entry.scheduleId !== options.scheduleId) return false
      return true
    })
    filtered.sort((a, b) => {
      const timeDiff = Date.parse(b.at) - Date.parse(a.at)
      if (Number.isFinite(timeDiff) && timeDiff !== 0) return timeDiff
      return b.runId.localeCompare(a.runId)
    })
    const limit = options?.limit === undefined ? 100 : Math.max(1, Math.min(TimedSessionsStore.maxHistoryEntriesConst, options.limit))
    return filtered.slice(0, limit)
  }

  async flush(): Promise<void> {
    await this.writes.catch(() => undefined)
  }

  private async maybeCompactAfterAppend(): Promise<void> {
    this.historyAppendsSinceCompact += 1
    if (this.historyAppendsSinceCompact < 50) return
    const { runs, rawLines } = await this.readFoldedHistory()
    if (runs.length >= TimedSessionsStore.compactThresholdConst
      || this.hasExpired(runs)
      || rawLines > runs.length * 2 + 50)
      await this.compactHistory(runs)
    this.historyAppendsSinceCompact = 0
  }

  private async writeStateAtomic(state: TimedSessionsRuntimeState): Promise<void> {
    await mkdir(this.directory, { recursive: true })
    // Never write `autoClosed` into `state.json`: older builds validate it strictly and reject the whole file.
    const schedules: Record<string, TimedSessionScheduleState> = {}
    for (const [id, entry] of Object.entries(state.schedules)) {
      if (entry.lastRun === null) {
        schedules[id] = { lastFiredSlot: entry.lastFiredSlot, lastRun: null }
      } else {
        const { autoClosed: _ignored, ...baseRun } = entry.lastRun
        schedules[id] = { lastFiredSlot: entry.lastFiredSlot, lastRun: baseRun }
      }
    }
    const payload = JSON.stringify({ version: 1, lastEvaluatedAt: state.lastEvaluatedAt, schedules }, null, 2) + '\n'
    const temp = `${this.stateFile}.${process.pid}.${randomUUID()}.tmp`
    try {
      await writeFile(temp, payload, { mode: 0o600 })
      await WindowsHeldFile.retried(() => rename(temp, this.stateFile))
    } finally {
      await unlink(temp).catch(() => undefined)
    }
  }

  private async readFoldedHistory(): Promise<{ runs: TimedSessionRunRecord[]; rawLines: number }> {
    try {
      const text = await readFile(this.historyFile, 'utf8')
      const raw = JsonlRecords.of(text)
      const runs: TimedSessionRunRecord[] = []
      const byRunId = new Map<string, TimedSessionRunRecord>()
      const deferredCloses = new Map<string, TimedSessionRunAutoClose>()
      for (const item of raw) {
        const parsedRun = runRecordSchema.safeParse(item)
        if (parsedRun.success) {
          const record: TimedSessionRunRecord = { ...parsedRun.data }
          const pending = deferredCloses.get(record.runId)
          if (pending !== undefined) {
            record.autoClosed = pending
            deferredCloses.delete(record.runId)
          }
          const existingIndex = runs.findIndex((entry) => entry.runId === record.runId)
          if (existingIndex === -1) runs.push(record)
          else runs[existingIndex] = record
          byRunId.set(record.runId, record)
          continue
        }
        const parsedClose = runAutoCloseLineSchema.safeParse(item)
        if (parsedClose.success) {
          const autoClosed: TimedSessionRunAutoClose = {
            at: parsedClose.data.at,
            ...(parsedClose.data.note === undefined ? {} : { note: parsedClose.data.note }),
          }
          const target = byRunId.get(parsedClose.data.runId)
          if (target !== undefined) target.autoClosed = autoClosed
          else deferredCloses.set(parsedClose.data.runId, autoClosed)
        }
      }
      return { runs, rawLines: raw.length }
    } catch (error) {
      if (ErrnoCode.of(error) !== 'ENOENT') this.reportHistoryFailure(error)
      return { runs: [], rawLines: 0 }
    }
  }

  private hasExpired(entries: readonly TimedSessionRunRecord[]): boolean {
    const cutoff = this.now() - TimedSessionsStore.maxHistoryAgeMsConst
    return entries.some((entry) => {
      const atMs = Date.parse(entry.at)
      return Number.isFinite(atMs) && atMs < cutoff
    })
  }

  private async compactHistory(entries: readonly TimedSessionRunRecord[]): Promise<void> {
    const cutoff = this.now() - TimedSessionsStore.maxHistoryAgeMsConst
    const retained = entries
      .filter((entry) => {
        const atMs = Date.parse(entry.at)
        return !Number.isFinite(atMs) || atMs >= cutoff
      })
      .slice(-TimedSessionsStore.maxHistoryEntriesConst)
    await mkdir(this.directory, { recursive: true })
    const temp = `${this.historyFile}.${process.pid}.${randomUUID()}.tmp`
    const lines: string[] = []
    for (const entry of retained) {
      const { autoClosed, ...base } = entry
      lines.push(JSON.stringify(base))
      if (autoClosed !== undefined)
        lines.push(JSON.stringify({
          kind: 'auto-closed',
          runId: entry.runId,
          scheduleId: entry.scheduleId,
          at: autoClosed.at,
          ...(autoClosed.note === undefined ? {} : { note: autoClosed.note }),
        }))
    }
    const body = lines.length === 0 ? '' : `${lines.join('\n')}\n`
    try {
      await writeFile(temp, body, { mode: 0o600 })
      await WindowsHeldFile.retried(() => rename(temp, this.historyFile))
    } finally {
      await unlink(temp).catch(() => undefined)
    }
  }

  private reportStateFailure(error: unknown): void {
    if (this.reportedStateError) return
    this.reportedStateError = true
    this.report(`Timed sessions state ${this.stateFile} failed: ${ErrorText.of(error)}`)
  }

  private reportHistoryFailure(error: unknown): void {
    if (this.reportedHistoryError) return
    this.reportedHistoryError = true
    this.report(`Timed sessions history ${this.historyFile} failed: ${ErrorText.of(error)}`)
  }
}
