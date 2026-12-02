import { spawn } from 'node:child_process'
import type { Readable } from 'node:stream'

export interface ParallelRun {
  label: string
  command: string
  args: string[]
}

export class ParallelRuns {
  /**
   * Starts every run at once, writes each child's output as whole lines prefixed with its label, waits
   * for all of them and only then rejects, naming every run that failed. A failed run never stops the
   * others, so each log stays complete.
   */
  static async all(runs: readonly ParallelRun[], cwd: string, write: (line: string) => void = (line) => process.stdout.write(line)): Promise<void> {
    const failures = (await Promise.all(runs.map((run) => ParallelRuns.one(run, cwd, write)))).filter((failure) => failure !== null)
    if (failures.length > 0) throw new Error(`${failures.length} of ${runs.length} runs failed: ${failures.join(', ')}`)
  }

  private static one(run: ParallelRun, cwd: string, write: (line: string) => void): Promise<string | null> {
    return new Promise((settle) => {
      const child = spawn(run.command, run.args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
      const flushes = [ParallelRuns.lines(child.stdout, run.label, write), ParallelRuns.lines(child.stderr, run.label, write)]
      let settled = false
      const finish = (failure: string | null): void => {
        if (settled) return
        settled = true
        for (const flush of flushes) flush()
        settle(failure)
      }
      child.once('error', (error) => finish(`${run.label} (${error.message})`))
      child.once('close', (code, signal) => finish(code === 0 ? null : `${run.label} (${signal ?? code})`))
    })
  }

  /** Writes each complete line as one call; returns the flush of a last line that had no newline. */
  private static lines(stream: Readable, label: string, write: (line: string) => void): () => void {
    let pending = ''
    stream.setEncoding('utf8')
    stream.on('data', (chunk: string) => {
      const parts = (pending + chunk).split(/\r?\n/)
      pending = parts.pop() ?? ''
      for (const part of parts) write(`[${label}] ${part}\n`)
    })
    return () => {
      if (pending !== '') write(`[${label}] ${pending}\n`)
      pending = ''
    }
  }
}
