/**
 * What a logged run keeps: `output` keeps stdout and stderr of every run (a VCS write), `failures`
 * keeps only a run that failed, with its output (a VCS read, too frequent to keep when it succeeds).
 */
export type CommandLogDetail = 'output' | 'failures'

export interface CommandLogRun {
  at: number
  ms: number
  command: string
  args: readonly string[]
  cwd: string
  detail: CommandLogDetail
  code: number
  failure: string | null
  stdout: string
  stderr: string
}

/** One line of `command-log/commands-YYYY-MM-DD.jsonl`. */
export type CommandLogRecord =
  | {
    v: 1
    kind: 'run'
    at: number
    ms: number
    pid: number
    command: string
    args: string[]
    cwd: string
    code: number
    failure: string | null
    stdout: string
    stderr: string
    /** The length in characters of a stream whose start was cut, present only for a cut stream. */
    cut?: { stdout?: number; stderr?: number }
  }
  | { v: 1; kind: 'truncated'; at: number; pid: number }
