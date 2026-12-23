import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'

import { ErrnoCode } from '../shared/errnoCode'
import type { CommandLogRecord } from './commandLog.types'

export interface CommandLogQuery {
  since: number
  until: number
  failed: boolean
  grep: string | null
  limit: number
}

export interface CommandLogReport {
  /** Oldest first; the newest `limit` that match. */
  runs: Extract<CommandLogRecord, { kind: 'run' }>[]
  matched: number
  truncatedDays: string[]
  corruptLines: number
}

/** The offline reader of a process's command log, for `commands log` in the CLI. */
export class CommandLogView {
  static async read(directory: string, query: CommandLogQuery): Promise<CommandLogReport> {
    const firstDay = new Date(query.since).toISOString().slice(0, 10)
    let names: string[]
    try { names = await readdir(directory) }
    catch (error) {
      if (ErrnoCode.of(error) === 'ENOENT') return { runs: [], matched: 0, truncatedDays: [], corruptLines: 0 }
      throw error
    }
    const days = names.flatMap((name) => {
      const day = /^commands-(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(name)?.[1]
      return day !== undefined && day >= firstDay ? [day] : []
    }).sort()
    const needle = query.grep?.toLowerCase() ?? null
    const runs: Extract<CommandLogRecord, { kind: 'run' }>[] = []
    const truncatedDays: string[] = []
    let corruptLines = 0
    for (const day of days) {
      for (const line of (await readFile(join(directory, `commands-${day}.jsonl`), 'utf8')).split(/\r?\n/)) {
        if (!line.trim()) continue
        let record: CommandLogRecord
        try { record = JSON.parse(line) as CommandLogRecord }
        catch { corruptLines++; continue }
        if (record?.kind === 'truncated') {
          truncatedDays.push(day)
          continue
        }
        else if (record?.kind !== 'run') { corruptLines++; continue }
        if (record.at < query.since || record.at > query.until) continue
        if (query.failed && record.code === 0 && record.failure === null) continue
        if (needle !== null && ![...record.args, record.cwd, record.stdout, record.stderr].some((text) => text.toLowerCase().includes(needle))) continue
        runs.push(record)
      }
    }
    runs.sort((a, b) => a.at - b.at)
    return { runs: runs.slice(-query.limit), matched: runs.length, truncatedDays, corruptLines }
  }
}
