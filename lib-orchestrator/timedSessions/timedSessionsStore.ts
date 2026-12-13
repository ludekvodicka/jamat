import { randomUUID } from 'node:crypto'
import { appendFile, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'

import { ErrnoCode } from '../shared/errnoCode'
import { ErrorText } from '../shared/errorText'
import { JsonlRecords } from '../shared/jsonlRecords'
import { WindowsHeldFile } from '../shared/windowsHeldFile'
import type {
  TimedSessionRunRecord,
  TimedSessionScheduleState,
  TimedSessionsRuntimeState,
} from './timedSessionsApi.types'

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
  private static readonly compactThresholdConst = 550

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
    const parsed = runRecordSchema.parse(record)
    const work = this.writes.then(async () => {
      await mkdir(this.directory, { recursive: true })
      await appendFile(this.historyFile, `${JSON.stringify(parsed)}\n`, { mode: 0o600 })
      this.historyAppendsSinceCompact += 1
      if (this.historyAppendsSinceCompact >= 50) {
        const all = await this.readRawHistory()
        if (all.length >= TimedSessionsStore.compactThresholdConst || this.hasExpired(all))
          await this.compactHistory(all)
        this.historyAppendsSinceCompact = 0
      }
    })
    this.writes = work.catch((error: unknown) => this.reportHistoryFailure(error))
    await work
  }

  async compact(): Promise<void> {
    const work = this.writes.then(async () => {
      const all = await this.readRawHistory()
      if (all.length === 0) return
      await this.compactHistory(all)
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
    const all = await this.readRawHistory()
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

  private async writeStateAtomic(state: TimedSessionsRuntimeState): Promise<void> {
    await mkdir(this.directory, { recursive: true })
    const payload = JSON.stringify({ version: 1, lastEvaluatedAt: state.lastEvaluatedAt, schedules: state.schedules }, null, 2) + '\n'
    const temp = `${this.stateFile}.${process.pid}.${randomUUID()}.tmp`
    try {
      await writeFile(temp, payload, { mode: 0o600 })
      await WindowsHeldFile.retried(() => rename(temp, this.stateFile))
    } finally {
      await unlink(temp).catch(() => undefined)
    }
  }

  private async readRawHistory(): Promise<TimedSessionRunRecord[]> {
    try {
      const text = await readFile(this.historyFile, 'utf8')
      return JsonlRecords.of(text).flatMap((item) => {
        const parsed = runRecordSchema.safeParse(item)
        return parsed.success ? [parsed.data] : []
      })
    } catch (error) {
      if (ErrnoCode.of(error) !== 'ENOENT') this.reportHistoryFailure(error)
      return []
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
    const body = retained.length === 0 ? '' : `${retained.map((entry) => JSON.stringify(entry)).join('\n')}\n`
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
