import { appendFile, mkdir, readdir, stat, unlink } from 'node:fs/promises'
import { basename, join } from 'node:path'

import { ErrnoCode } from '../shared/errnoCode'
import { ErrorText } from '../shared/errorText'
import type { CommandLogRecord, CommandLogRun } from './commandLog.types'

export interface CommandLogOptions {
  directory: string
  report: (message: string) => void
}

/**
 * The process's record of the VCS commands it ran, so a failure can be read after the fact: SVN's
 * own error text, the update output and the arguments. Before it, the only way to see why a commit
 * retried was to attach a debugger to the running orchestrator (2026-12-21).
 *
 * One file per UTC day, `commands-YYYY-MM-DD.jsonl`, kept seven days and cut at 20 MiB with one
 * `truncated` line. Appends are serialized; a slow disk drops runs beyond 4 MiB of pending lines
 * instead of holding them. A write failure is reported once and never reaches the command's caller.
 */
export class CommandLog {
  private static readonly maxFileBytesConst = 20 * 1_048_576
  private static readonly maxPendingBytesConst = 4 * 1_048_576
  private static readonly maxStreamCharsConst = 16_384
  private static readonly retainedDaysConst = 7
  private static installed: CommandLog | null = null

  private readonly directory: string
  private readonly report: (message: string) => void
  private writes: Promise<void>
  private pendingBytes: number
  private day: string | null
  private dayBytes: number
  private reported: boolean

  constructor(options: CommandLogOptions) {
    this.directory = options.directory
    this.report = options.report
    this.writes = Promise.resolve()
    this.pendingBytes = 0
    this.day = null
    this.dayBytes = 0
    this.reported = false
  }

  /** The composition root of a process installs its log; without one, `record` keeps nothing. */
  static install(log: CommandLog | null): void { CommandLog.installed = log }

  static record(run: CommandLogRun): void { CommandLog.installed?.append(run) }

  static fileName(day: string): string { return `commands-${day}.jsonl` }

  append(run: CommandLogRun): void {
    if (run.detail === 'failures' && run.code === 0 && run.failure === null) return
    else if (run.detail !== 'failures' && run.detail !== 'output') throw new Error(`Unknown command log detail: ${JSON.stringify(run.detail)}`)
    const stdout = CommandLog.tail(run.stdout)
    const stderr = CommandLog.tail(run.stderr)
    const cut = { ...stdout.cut === undefined ? {} : { stdout: stdout.cut }, ...stderr.cut === undefined ? {} : { stderr: stderr.cut } }
    const record: CommandLogRecord = { v: 1, kind: 'run', at: run.at, ms: Math.round(run.ms), pid: process.pid,
      command: basename(run.command), args: CommandLogRedaction.args(run.args), cwd: run.cwd, code: run.code, failure: run.failure,
      stdout: stdout.text, stderr: stderr.text, ...Object.keys(cut).length === 0 ? {} : { cut } }
    const line = `${JSON.stringify(record)}\n`
    const bytes = Buffer.byteLength(line)
    if (this.pendingBytes + bytes > CommandLog.maxPendingBytesConst) return
    this.pendingBytes += bytes
    this.writes = this.writes.then(() => this.write(run.at, line, bytes))
      .catch((error: unknown) => this.failed(error))
      .finally(() => { this.pendingBytes -= bytes })
  }

  flush(): Promise<void> { return this.writes }

  private async write(at: number, line: string, bytes: number): Promise<void> {
    const day = new Date(at).toISOString().slice(0, 10)
    const file = join(this.directory, CommandLog.fileName(day))
    if (day !== this.day) {
      await mkdir(this.directory, { recursive: true })
      this.day = day
      this.dayBytes = await stat(file).then((info) => info.size, (error: unknown) => {
        if (ErrnoCode.of(error) === 'ENOENT') return 0
        throw error
      })
      await this.prune(day)
    }
    if (this.dayBytes >= CommandLog.maxFileBytesConst) return
    if (this.dayBytes + bytes > CommandLog.maxFileBytesConst) {
      const truncated: CommandLogRecord = { v: 1, kind: 'truncated', at, pid: process.pid }
      await appendFile(file, `${JSON.stringify(truncated)}\n`, { mode: 0o600 })
      this.dayBytes = CommandLog.maxFileBytesConst
      return
    }
    await appendFile(file, line, { mode: 0o600 })
    this.dayBytes += bytes
  }

  private async prune(day: string): Promise<void> {
    const cutoff = new Date(Date.parse(day) - (CommandLog.retainedDaysConst - 1) * 86_400_000).toISOString().slice(0, 10)
    for (const name of await readdir(this.directory)) {
      const date = /^commands-(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(name)?.[1]
      if (date !== undefined && date < cutoff) await unlink(join(this.directory, name)).catch(() => undefined)
    }
  }

  private failed(error: unknown): void {
    if (this.reported) return
    this.reported = true
    this.report(`Command log ${this.directory} is unavailable: ${ErrorText.of(error)}`)
  }

  /** SVN and git end with the error, so the end of a long output is what is kept. */
  private static tail(text: string): { text: string; cut?: number } {
    return text.length <= CommandLog.maxStreamCharsConst ? { text } : { text: text.slice(-CommandLog.maxStreamCharsConst), cut: text.length }
  }
}

/** Arguments as logged: a password, a token in a URL or a credential setting never reaches the file. */
export class CommandLogRedaction {
  private static readonly secretKeyConst = /(pass(word)?|token|secret|auth|credential|header)/i

  static args(args: readonly string[]): string[] {
    const logged: string[] = []
    for (let index = 0; index < args.length; index++) {
      const arg = CommandLogRedaction.url(args[index]!)
      const previous = args[index - 1]
      if (previous === '--password') logged.push('<redacted>')
      else if (/^--password=/.test(arg)) logged.push('--password=<redacted>')
      else if ((previous === '-c' || previous === '--config-option') && CommandLogRedaction.secretKeyConst.test(arg.split('=')[0]!))
        logged.push(`${arg.split('=')[0]}=<redacted>`)
      else logged.push(arg)
    }
    return logged
  }

  private static url(arg: string): string {
    return arg.replace(/(:\/\/[^/\s:@]+):[^@/\s]+@/g, '$1:<redacted>@')
  }
}
