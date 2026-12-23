import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { CommandInvoker } from '../shared/commandInvoker'
import { CommandLog, CommandLogRedaction } from './commandLog'
import type { CommandLogRun } from './commandLog.types'
import { CommandLogView } from './commandLogView'

const at = Date.parse('2026-12-21T12:00:00Z')
const run = (overrides: Partial<CommandLogRun> = {}): CommandLogRun => ({ at, ms: 12.4, command: 'C:/tools/svn-00f8.exe', args: ['commit', '--targets', 'list.txt'],
  cwd: 'Q:/wc', detail: 'output', code: 1, failure: null, stdout: 'Deleting       docs\n', stderr: "svn: E155011: Directory 'docs' is out of date\n", ...overrides })

describe('CommandLog', () => {
  let directory: string
  const reports: string[] = []

  beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), 'command-log-')) })
  afterEach(async () => {
    CommandLog.install(null)
    reports.length = 0
    await rm(directory, { recursive: true, force: true })
  })

  const lines = async (day = '2026-12-21') => (await readFile(join(directory, `commands-${day}.jsonl`), 'utf8')).trim().split('\n').map((line) => JSON.parse(line))

  it('writes a run with its output, the command name and redacted arguments to the file of its UTC day', async () => {
    const log = new CommandLog({ directory, report: (value) => reports.push(value) })
    log.append(run({ args: ['ls', 'https://alice:s3cret@svn.example/repo', '--password', 'hunter2', '--password=x', '-c', 'http.extraHeader=Bearer t', '-c', 'core.autocrlf=false'] }))
    await log.flush()
    expect(await lines()).toEqual([{ v: 1, kind: 'run', at, ms: 12, pid: process.pid, command: 'svn-00f8.exe',
      args: ['ls', 'https://alice:<redacted>@svn.example/repo', '--password', '<redacted>', '--password=<redacted>', '-c', 'http.extraHeader=<redacted>', '-c', 'core.autocrlf=false'],
      cwd: 'Q:/wc', code: 1, failure: null, stdout: 'Deleting       docs\n', stderr: "svn: E155011: Directory 'docs' is out of date\n" }])
    expect(reports).toEqual([])
  })

  it('keeps a read only when it failed, and keeps the end of a long output', async () => {
    const log = new CommandLog({ directory, report: (value) => reports.push(value) })
    log.append(run({ detail: 'failures', code: 0 }))
    log.append(run({ detail: 'failures', code: 0, failure: 'timeout' }))
    log.append(run({ detail: 'output', code: 0, stdout: `${'x'.repeat(20_000)}Skipped 'gone'` }))
    await log.flush()
    const [failed, written] = await lines()
    expect(failed).toMatchObject({ failure: 'timeout' })
    expect(written.stdout).toHaveLength(16_384)
    expect(written.stdout.endsWith("Skipped 'gone'")).toBe(true)
    expect(written.cut).toEqual({ stdout: 20_014 })
  })

  it('ends a day at 20 MiB with one truncated line and deletes files older than seven days', async () => {
    await writeFile(join(directory, 'commands-2026-12-14.jsonl'), '{}\n')
    await writeFile(join(directory, 'commands-2026-12-15.jsonl'), '{}\n')
    const log = new CommandLog({ directory, report: (value) => reports.push(value) })
    const big = run({ stdout: 'o'.repeat(16_000), stderr: 'e'.repeat(16_000) })
    for (let index = 0; index < 700; index++) {
      log.append(big)
      if (index % 50 === 0) await log.flush()
    }
    await log.flush()
    const kinds = (await lines()).map((line) => line.kind)
    expect(kinds.at(-1)).toBe('truncated')
    expect(kinds.filter((kind) => kind === 'truncated')).toHaveLength(1)
    expect((await readdir(directory)).sort()).toEqual(['commands-2026-12-15.jsonl', 'commands-2026-12-21.jsonl'])
  })

  it('reports an unwritable directory once and never throws to the caller', async () => {
    const file = join(directory, 'file')
    await writeFile(file, '')
    const log = new CommandLog({ directory: join(file, 'below'), report: (value) => reports.push(value) })
    log.append(run())
    log.append(run())
    await log.flush()
    expect(reports).toHaveLength(1)
    expect(reports[0]).toContain('Command log')
  })

  it('records a run of the command invoker that asked for it, through the installed log', async () => {
    const log = new CommandLog({ directory, report: (value) => reports.push(value) })
    CommandLog.install(log)
    const invoker = new CommandInvoker()
    await invoker.run({ command: process.execPath, args: ['-e', 'process.stderr.write("E160013: path not found"); process.exit(1)'], cwd: directory, env: process.env, log: 'failures' })
    await invoker.run({ command: process.execPath, args: ['-e', '1'], cwd: directory, env: process.env, log: 'failures' })
    await invoker.run({ command: process.execPath, args: ['-e', 'process.exit(2)'], cwd: directory, env: process.env })
    await log.flush()
    const report = await CommandLogView.read(directory, { since: 0, until: Date.now(), failed: false, grep: null, limit: 10 })
    expect(report.runs).toHaveLength(1)
    expect(report.runs[0]).toMatchObject({ code: 1, stderr: 'E160013: path not found' })
  })
})

describe('CommandLogView', () => {
  let directory: string
  beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), 'command-log-view-')) })
  afterEach(async () => { await rm(directory, { recursive: true, force: true }) })

  it('filters by time, failure and text, keeps the newest within the limit and counts what it could not read', async () => {
    const log = new CommandLog({ directory, report: () => {} })
    log.append(run({ at: at - 3_600_000, code: 0, stderr: '', args: ['update', 'old'] }))
    log.append(run({ at, code: 0, stderr: '', args: ['update', 'docs'] }))
    log.append(run({ at: at + 1, args: ['commit', 'docs'] }))
    await log.flush()
    await writeFile(join(directory, 'commands-2026-12-21.jsonl'), 'not json\n', { flag: 'a' })
    const read = (query: Partial<Parameters<typeof CommandLogView.read>[1]>) =>
      CommandLogView.read(directory, { since: at - 60_000, until: at + 60_000, failed: false, grep: null, limit: 10, ...query })
    expect((await read({})).runs.map((entry) => entry.args[0])).toEqual(['update', 'commit'])
    expect((await read({ failed: true })).runs.map((entry) => entry.args[0])).toEqual(['commit'])
    expect((await read({ grep: 'OUT OF DATE' })).runs.map((entry) => entry.args[0])).toEqual(['commit'])
    expect(await read({ limit: 1 })).toMatchObject({ matched: 2, runs: [{ args: ['commit', 'docs'] }], corruptLines: 1 })
    expect(await CommandLogView.read(join(directory, 'absent'), { since: 0, until: at, failed: false, grep: null, limit: 1 }))
      .toEqual({ runs: [], matched: 0, truncatedDays: [], corruptLines: 0 })
  })

  it('redacts nothing an argument does not carry', () => {
    expect(CommandLogRedaction.args(['status', '--xml', '--', 'Q:/wc/a b@'])).toEqual(['status', '--xml', '--', 'Q:/wc/a b@'])
  })
})
