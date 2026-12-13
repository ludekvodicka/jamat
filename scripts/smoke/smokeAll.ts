import { execFile, spawn } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { TerminalDescendants } from '../../app-host/app/terminal/terminalDescendants.js'

export type SmokeMap = { smokes: Record<string, { timeoutSeconds: number }> }
export type SmokeCommand = { name: string; command: string; args: string[]; shell: boolean }
export type SmokeOutcome = 'pass' | 'fail' | 'timeout'
export type SmokeRow = { name: string; outcome: SmokeOutcome; exitCode: number | null; seconds: number }

export class SmokeAll {
  static readonly mapPathConst = 'configs/test-map.json'

  static async loadMap(root: string): Promise<SmokeMap> {
    const map: unknown = JSON.parse(await readFile(resolve(root, SmokeAll.mapPathConst), 'utf8'))
    const record = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
    if (!record(map) || !record(map.smokes))
      throw new Error(`${SmokeAll.mapPathConst}: expected { smokes }`)
    for (const [name, entry] of Object.entries(map.smokes))
      if (!/^smoke:[a-z-]+$/.test(name) || !record(entry)
        || typeof entry.timeoutSeconds !== 'number' || !Number.isFinite(entry.timeoutSeconds) || !(entry.timeoutSeconds > 0))
        throw new Error(`${SmokeAll.mapPathConst}: smoke ${name} needs { timeoutSeconds }`)
    return map as SmokeMap
  }

  // `bun run` executes the package.json script and leaves tsx on Node; the shell resolves bun.cmd on Windows.
  static commandOf(name: string): SmokeCommand {
    return { name, command: 'bun', args: ['run', name], shell: true }
  }

  static selected(map: SmokeMap, only: readonly string[] | undefined): string[] {
    const names = Object.keys(map.smokes)
    const unknown = (only ?? []).filter((name) => !names.includes(name))
    if (unknown.length > 0) throw new Error(`Unknown smoke: ${unknown.join(', ')} (known: ${names.join(', ')})`)
    return only === undefined ? names : names.filter((name) => only.includes(name))
  }

  static runWithTimeout(smoke: SmokeCommand, timeoutMs: number, root: string): Promise<SmokeRow> {
    const started = performance.now()
    return new Promise((accept, reject) => {
      // detached gives the child its own process group, which the POSIX kill below addresses.
      const child = spawn(smoke.command, smoke.args, { cwd: root, stdio: 'inherit', windowsHide: true, shell: smoke.shell, detached: process.platform !== 'win32' })
      let timedOut = false
      const deadline = setTimeout(() => {
        timedOut = true
        void SmokeAll.killTree(child.pid!).catch((error: unknown) =>
          console.error(`[smoke:all] ${smoke.name}: stopping its processes failed: ${error instanceof Error ? error.message : String(error)}`))
      }, timeoutMs)
      child.once('error', (error) => {
        clearTimeout(deadline)
        reject(error)
      })
      child.once('close', (code) => {
        clearTimeout(deadline)
        const outcome: SmokeOutcome = timedOut ? 'timeout' : code === 0 ? 'pass' : 'fail'
        accept({ name: smoke.name, outcome, exitCode: code, seconds: (performance.now() - started) / 1000 })
      })
    })
  }

  static table(rows: readonly SmokeRow[]): string {
    const width = Math.max(5, ...rows.map((row) => row.name.length))
    const result = (row: SmokeRow) => {
      if (row.outcome === 'pass') return 'pass'
      if (row.outcome === 'fail') return `fail (exit ${row.exitCode ?? 'none'})`
      if (row.outcome === 'timeout') return 'timeout'
      throw new Error(`Unknown smoke outcome: ${String(row.outcome)}`)
    }
    return [
      `[smoke:all] ${'smoke'.padEnd(width)}  ${'time'.padStart(8)}  result`,
      ...rows.map((row) => `[smoke:all] ${row.name.padEnd(width)}  ${`${row.seconds.toFixed(1)} s`.padStart(8)}  ${result(row)}`),
      `[smoke:all] ${rows.filter((row) => row.outcome === 'pass').length} of ${rows.length} smokes passed`,
    ].join('\n')
  }

  // The root is our live child, so its PID cannot be reused; each descendant is killed only if it
  // was born after its parent (TerminalDescendants), so a reused PID of an exited helper is spared.
  private static async killTree(pid: number): Promise<void> {
    if (process.platform !== 'win32') {
      process.kill(-pid, 'SIGKILL')
      return
    }
    try {
      const startedAt = Number(await SmokeAll.execute('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        `([DateTimeOffset](Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CreationDate).ToUnixTimeMilliseconds()`]))
      await TerminalDescendants.stop(await TerminalDescendants.capture(pid, startedAt))
      process.kill(pid)
    } catch (error) {
      // A hung smoke left running blocks the next one; taskkill walks parent links without the birth check.
      console.error(`[smoke:all] birth-checked stop failed, using taskkill /T: ${error instanceof Error ? error.message : String(error)}`)
      await SmokeAll.execute('taskkill', ['/T', '/F', '/PID', String(pid)])
    }
  }

  private static execute(file: string, args: string[]): Promise<string> {
    return new Promise((accept, reject) => {
      execFile(file, args, { windowsHide: true, timeout: 10_000 }, (error, stdout, stderr) => {
        if (error === null) accept(stdout.trim())
        else reject(new Error(stderr.trim() || error.message))
      })
    })
  }
}

function parseArgs(args: readonly string[]): { only?: string[] } {
  if (args.length === 0) return {}
  if (args.length === 2 && args[0] === '--only' && !args[1].startsWith('--')) return { only: args[1].split(',').filter(Boolean) }
  throw new Error('Usage: smokeAll.ts [--only <smoke,smoke,...>]')
}

async function run(): Promise<void> {
  const root = resolve(import.meta.dirname, '..', '..')
  const { only } = parseArgs(process.argv.slice(2))
  const map = await SmokeAll.loadMap(root)
  const names = SmokeAll.selected(map, only)
  const rows: SmokeRow[] = []
  for (const name of names) {
    const timeoutSeconds = map.smokes[name].timeoutSeconds
    console.log(`[smoke:all] ${name} (timeout ${timeoutSeconds} s, ${rows.length + 1} of ${names.length})`)
    rows.push(await SmokeAll.runWithTimeout(SmokeAll.commandOf(name), timeoutSeconds * 1000, root))
  }
  console.log(`\n${SmokeAll.table(rows)}`)
  process.exitCode = rows.every((row) => row.outcome === 'pass') ? 0 : 1
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  void run().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  })
