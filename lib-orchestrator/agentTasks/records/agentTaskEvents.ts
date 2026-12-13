import { appendFile, readFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { AtomicJsonFile } from '../../shared/atomicJsonFile'
import { ErrorText } from '../../shared/errorText'
import type { AgentTaskEvent, AgentTaskEventBody } from '../agentTasksApi.types'

/**
 * The bounded event log of one task, `events.jsonl`. Events are numbered from 1 and written in
 * batches every 500 ms. Past 2,000 events or 4 MiB the oldest go, and one `truncated` event, numbered
 * as the last dropped one, stands in front of the rest.
 */
export class AgentTaskEventLog {
  static readonly maxEventsConst = 2_000
  static readonly maxBytesConst = 4 * 1024 * 1024
  static readonly flushMillisecondsConst = 500
  private readonly file: string
  private readonly report: (message: string) => void
  private readonly kept: { event: AgentTaskEvent; bytes: number }[]
  private truncated: AgentTaskEvent | null
  private keptBytes: number
  private lastSeq: number
  private unwritten: string[]
  private rewrite: boolean
  private timer: ReturnType<typeof setTimeout> | null
  private writing: Promise<void>

  constructor(file: string, report: (message: string) => void, events: readonly AgentTaskEvent[] = [], rewrite = false) {
    this.file = file
    this.report = report
    this.kept = []
    this.truncated = null
    this.keptBytes = 0
    this.lastSeq = 0
    this.unwritten = []
    this.rewrite = rewrite
    this.timer = null
    this.writing = Promise.resolve()
    for (const event of events) {
      if (event.kind === 'truncated') this.truncated = event
      else this.keep(event)
      this.lastSeq = Math.max(this.lastSeq, event.seq)
    }
  }

  /** The log of an ended task as the file holds it; a line that does not parse is skipped. */
  static async open(file: string, report: (message: string) => void): Promise<AgentTaskEventLog> {
    let raw = ''
    try {
      raw = await readFile(file, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') report(`The agent task events ${file} could not be read: ${ErrorText.of(error)}`)
    }
    const events: AgentTaskEvent[] = []
    let torn = raw.length > 0 && !raw.endsWith('\n')
    for (const line of raw.split('\n')) {
      if (line.trim() === '') continue
      try {
        const event = JSON.parse(line) as AgentTaskEvent | null
        if (event !== null && typeof event === 'object' && typeof event.seq === 'number' && typeof event.kind === 'string') events.push(event)
        else torn = true
      } catch {
        // a torn last line after a crash; the lines before it stay
        torn = true
      }
    }
    return new AgentTaskEventLog(file, report, events, torn)
  }

  append(body: AgentTaskEventBody, at: number): AgentTaskEvent {
    this.lastSeq += 1
    const event = { seq: this.lastSeq, at, ...body } as AgentTaskEvent
    this.keep(event)
    if (this.rewrite) this.unwritten = []
    else this.unwritten.push(JSON.stringify(event))
    this.timer ??= setTimeout(() => { void this.flush() }, AgentTaskEventLog.flushMillisecondsConst)
    this.timer.unref?.()
    return event
  }

  /** The events after `afterSeq`, oldest first, at most `limit`; the `truncated` event when the reader is behind it. */
  read(afterSeq: number, limit: number): AgentTaskEvent[] {
    const all = this.truncated !== null && this.truncated.seq > afterSeq ? [this.truncated, ...this.kept.map((one) => one.event)] : this.kept.map((one) => one.event)
    return all.filter((event) => event.seq > afterSeq).slice(0, limit)
  }

  get lastSequence(): number {
    return this.lastSeq
  }

  flush(): Promise<void> {
    if (this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
    }
    const rewrite = this.rewrite
    const lines = rewrite ? this.read(0, Number.MAX_SAFE_INTEGER).map((event) => JSON.stringify(event)) : this.unwritten
    this.rewrite = false
    this.unwritten = []
    if (lines.length === 0 && !rewrite) return this.writing
    this.writing = this.writing.then(async () => {
      await AtomicJsonFile.ensureDirectoryAsync(dirname(this.file))
      const text = lines.length === 0 ? '' : `${lines.join('\n')}\n`
      if (rewrite) await AtomicJsonFile.writeTextAsync(this.file, text)
      else await appendFile(this.file, text, { encoding: 'utf8', mode: 0o600 })
    }).catch((error: unknown) => this.report(`The agent task events ${this.file} could not be written: ${ErrorText.of(error)}`))
    return this.writing
  }

  private keep(event: AgentTaskEvent): void {
    const bytes = Buffer.byteLength(JSON.stringify(event))
    this.kept.push({ event, bytes })
    this.keptBytes += bytes
    let dropped: AgentTaskEvent | null = null
    let count = 0
    while (this.kept.length > AgentTaskEventLog.maxEventsConst || (this.keptBytes > AgentTaskEventLog.maxBytesConst && this.kept.length > 1)) {
      const oldest = this.kept.shift()!
      this.keptBytes -= oldest.bytes
      dropped = oldest.event
      count += 1
    }
    if (dropped === null) return
    const before = this.truncated?.kind === 'truncated' ? this.truncated.dropped : 0
    this.truncated = { seq: dropped.seq, at: dropped.at, kind: 'truncated', dropped: before + count }
    this.rewrite = true
  }
}
