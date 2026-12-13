import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { AtomicJsonFile } from '../../shared/atomicJsonFile'
import { ErrorText } from '../../shared/errorText'

export interface DriverRegisterEntry {
  taskId: string
  pid: number
  /** Epoch milliseconds of the spawn, the birth the sweep checks the PID against. */
  spawnedAt: number
}

interface ProcessRow { pid: number; parent: number; startedAt: number }

/**
 * Every driver process this orchestrator started, on disk (`drivers.json`), so the next start kills
 * what a crash left behind before any task loads (D6). A PID is killed only when the OS reports it
 * born within 2 s of its entry; a reused PID is spared. Its descendants born after it go with it.
 */
export class DriverRegister {
  /** The register's file name in the agent tasks directory. */
  static readonly fileNameConst = 'drivers.json'
  static readonly birthToleranceMillisecondsConst = 2_000
  // A PowerShell start plus one CIM query takes about 2 s on an idle PC and passed 5 s under a test load.
  private static readonly queryTimeoutMillisecondsConst = 10_000
  private readonly file: string
  private readonly report: (message: string) => void
  private readonly entries: Map<number, DriverRegisterEntry>
  private writing: Promise<void>

  constructor(file: string, report: (message: string) => void) {
    this.file = file
    this.report = report
    this.entries = new Map()
    this.writing = Promise.resolve()
  }

  /** The agent tasks directory the register lives in: Jamat's own, so a driver can start a process there. */
  get directory(): string {
    return dirname(this.file)
  }

  add(entry: DriverRegisterEntry): Promise<void> {
    this.entries.set(entry.pid, entry)
    return this.save()
  }

  remove(pid: number): Promise<void> {
    if (!this.entries.delete(pid)) return this.writing
    return this.save()
  }

  /** Kills the birth-checked survivors of the register on disk and empties it; answers how many entries were killed. */
  async sweep(): Promise<number> {
    const entries = await this.stored()
    if (entries.length === 0) return 0
    let rows: ProcessRow[]
    try {
      rows = await DriverRegister.processes()
    } catch (error) {
      this.report(`Agent task drivers: the process list could not be read, ${entries.length} register entries stay unchecked: ${ErrorText.of(error)}`)
      return 0
    }
    const owned: ProcessRow[] = []
    let killed = 0
    for (const entry of entries) {
      const root = rows.find((row) => row.pid === entry.pid)
      if (root === undefined || Math.abs(root.startedAt - entry.spawnedAt) > DriverRegister.birthToleranceMillisecondsConst) continue
      killed += 1
      owned.push(...DriverRegister.treeOf(root, rows))
    }
    if (owned.length > 0) {
      try {
        await DriverRegister.kill(owned)
      } catch (error) {
        this.report(`Agent task drivers: a survivor could not be stopped: ${ErrorText.of(error)}`)
      }
    }
    await this.save()
    return killed
  }

  /** The root first, then its descendants born after their parent. */
  static treeOf(root: ProcessRow, rows: readonly ProcessRow[]): ProcessRow[] {
    const owned = new Map([[root.pid, root]])
    for (let changed = true; changed;) {
      changed = false
      for (const row of rows)
        if (!owned.has(row.pid) && owned.has(row.parent) && row.startedAt >= owned.get(row.parent)!.startedAt) {
          owned.set(row.pid, row)
          changed = true
        }
    }
    return [...owned.values()]
  }

  private async stored(): Promise<DriverRegisterEntry[]> {
    try {
      const value: unknown = JSON.parse(await readFile(this.file, 'utf8'))
      return Array.isArray(value)
        ? value.filter((entry): entry is DriverRegisterEntry => typeof entry?.taskId === 'string'
          && Number.isSafeInteger(entry?.pid) && entry.pid > 0 && Number.isFinite(entry?.spawnedAt))
        : []
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.report(`Agent task drivers: ${this.file} could not be read: ${ErrorText.of(error)}`)
      return []
    }
  }

  private save(): Promise<void> {
    const snapshot = [...this.entries.values()]
    this.writing = this.writing.then(async () => {
      await AtomicJsonFile.ensureDirectoryAsync(dirname(this.file))
      await AtomicJsonFile.writeAsync(this.file, snapshot)
    }).catch((error: unknown) => this.report(`Agent task drivers: ${this.file} could not be written: ${ErrorText.of(error)}`))
    return this.writing
  }

  // The same CIM query as Host's `TerminalDescendants.capture`: no import may leave app-host, so it is repeated here.
  private static async processes(): Promise<ProcessRow[]> {
    if (process.platform === 'win32') {
      const output = await DriverRegister.run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        'Get-CimInstance Win32_Process | ForEach-Object { [pscustomobject]@{ pid=[int]$_.ProcessId; parent=[int]$_.ParentProcessId; startedAt=([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() } } | ConvertTo-Json -Compress'])
      const parsed: unknown = JSON.parse(output)
      const rows = (Array.isArray(parsed) ? parsed : [parsed]) as ProcessRow[]
      if (rows.some((row) => !Number.isInteger(row?.pid) || !Number.isInteger(row?.parent) || !Number.isFinite(row?.startedAt)))
        throw new Error('Cannot read the process list')
      return rows
    }
    const now = Date.now()
    const output = await DriverRegister.run('ps', ['-A', '-o', 'pid=,ppid=,etimes='])
    return output.split('\n').map((line) => line.trim().split(/\s+/).map(Number)).filter((parts) => parts.length === 3 && parts.every(Number.isFinite))
      .map(([pid, parent, elapsed]) => ({ pid: pid!, parent: parent!, startedAt: now - elapsed! * 1000 }))
  }

  private static async kill(owned: readonly ProcessRow[]): Promise<void> {
    if (process.platform !== 'win32') {
      for (const row of [...owned].reverse())
        try { process.kill(row.pid, 'SIGKILL') } catch { /* already gone */ }
      return
    }
    // The births are checked again right before the kill, as Host's `TerminalDescendants.stop` does.
    const identities = [...owned].reverse().map((row) => `@{ pid=${row.pid}; born=${row.startedAt} }`).join(',')
    await DriverRegister.run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      `$ErrorActionPreference='Stop'; $failures=@(); try { $owned=@(${identities}); $born=@{}; `
      + `Get-CimInstance Win32_Process -Filter (($owned | ForEach-Object { "ProcessId=$($_.pid)" }) -join ' OR ') | `
      + `ForEach-Object { $born[[int]$_.ProcessId]=([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() }; `
      + `foreach ($item in $owned) { try { `
      + `if (!$born.ContainsKey($item.pid) -or [Math]::Abs($born[$item.pid]-$item.born) -gt 1) { continue }; `
      + `$p=Get-Process -Id $item.pid -ErrorAction SilentlyContinue; if ($null -eq $p) { continue }; `
      + `try { $p.Kill(); if (!$p.WaitForExit(1000)) { throw "Driver process $($item.pid) has not exited" } } `
      + `catch { if (!$p.HasExited) { throw } } } catch { $failures += "PID $($item.pid): $($_.Exception.Message)" } } } `
      + `catch { $failures += "Driver process query failed: $($_.Exception.Message)" }; `
      + `if ($failures.Count) { [Console]::Error.Write($failures -join '; '); exit 1 }; exit 0`])
  }

  private static run(file: string, args: string[]): Promise<string> {
    return new Promise((resolve, reject) => {
      const child = execFile(file, args, { windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
        clearTimeout(deadline)
        if (error === null) resolve(stdout)
        else reject(stderr.trim() === '' ? error : new Error(stderr.trim()))
      })
      // execFile's timeout still waits for close; a console inheriting its pipes can prevent close.
      const deadline = setTimeout(() => {
        child.kill()
        child.stdin?.destroy()
        child.stdout?.destroy()
        child.stderr?.destroy()
        child.unref()
        reject(new Error(`The process query timed out after ${DriverRegister.queryTimeoutMillisecondsConst} ms`))
      }, DriverRegister.queryTimeoutMillisecondsConst)
    })
  }
}
