import { randomUUID } from 'node:crypto'
import { lstat, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, relative } from 'node:path'

import { CommandInvoker } from '../../shared/commandInvoker'
import { ErrnoCode } from '../../shared/errnoCode'
import { ErrorText } from '../../shared/errorText'
import { PathCompare } from '../../shared/pathCompare'
import { RemoteControlInstanceRegistry } from '../../remoteControl/remoteControlInstanceRegistry'
import type { WorktreeHolderInfo, WorktreeHolderReason, WorktreeHolderTarget } from '../../sessionManager/sessionManagerApi.types'

export interface WorktreeFileHolder {
  pid: number
  /** What Windows calls the program: "Syncovery Background Process", "Windows PowerShell". */
  name: string
  /** Unix ms from Restart Manager FILETIME when available. */
  startedAt?: number | null
}

export interface WorktreeHeldFile {
  path: string
  holders: WorktreeFileHolder[]
}

export interface WindowsProcessRow {
  pid: number
  parent: number
  name: string
  executablePath: string
  commandLine: string
  startedAt: number | null
}

/** PIDs belonging to Jamat itself and the person's own Jamat instance, never listed or stopped. */
export interface WorktreeHolderExclusions {
  /** Exact PIDs always excluded (e.g. this orchestrator process). */
  ownPids?: readonly number[]
  /** Root PIDs of this Jamat instance's Electron tree (main process and its non-host descendants). */
  ownTreeRootPids?: readonly number[]
  /** Host PIDs of this Jamat instance (excluded with their headless conhost children; user shells stay visible). */
  hostPids?: readonly number[]
  /** Orchestrator PIDs of registered live Jamat instances; excluded with their Electron tree when outside the worktree. */
  registeredInstancePids?: readonly number[]
}

export interface WorktreeHolderLookupOptions {
  /** Worktree root path(s) to match against ExecutablePath and CommandLine; defaults to `[path]`. */
  roots?: readonly string[]
  exclusions?: WorktreeHolderExclusions
}

export type WorktreeHolderLookup =
  | {
      kind: 'found'
      files: WorktreeHeldFile[]
      processes: WorktreeHolderInfo[]
      restartManagerError?: string
      processQueryError?: string
    }
  /** Neither Restart Manager nor the process table named a holder. */
  | {
      kind: 'none'
      restartManagerError?: string
      processQueryError?: string
    }
  | { kind: 'unavailable'; reason: string }

export interface WorktreeHolderStopResult {
  stopped: number[]
  skipped: number[]
  failed: string[]
}

export type RestartManagerQueryResult =
  | { ok: true; files: WorktreeHeldFile[] }
  | { ok: false; reason: string }

export type ProcessTableQueryResult =
  | { ok: true; rows: readonly WindowsProcessRow[] }
  | { ok: false; reason: string }

/**
 * Names the programs holding a worktree on Windows by running two independent queries in parallel:
 * 1. Windows Restart Manager (`rstrtmgr.dll`) for open file handles below `path`.
 * 2. `Win32_Process` (`ExecutablePath`, `CommandLine`, `CreationDate`) for processes running from or
 *    referencing the worktree, which does not depend on file count and still answers if Restart
 *    Manager times out or finds none (e.g. working-directory locks).
 *
 * Also stops an explicit user-confirmed list of `{ pid, startedAt }` targets with a birth check so
 * a reused PID or a process started after the list was shown is never touched.
 */
export class WorktreeFileHolders {
  /** About 9 s for 20,000 files on the development PC, PowerShell start included. */
  static readonly filesConst = 20_000
  static readonly timeoutMillisecondsConst = 30_000
  /** The process table query does not scale with file count; same budget as TerminalDescendants. */
  static readonly processTimeoutMillisecondsConst = 10_000
  static readonly stopTimeoutMillisecondsConst = 15_000
  /** Allowed drift between FILETIME / CIM creation timestamps in milliseconds for birth checks. */
  static readonly birthToleranceMillisecondsConst = 10
  /** The held files a Restart Manager lookup names at most. */
  static readonly namedConst = 5

  private readonly platform: NodeJS.Platform
  private readonly invoker: CommandInvoker
  private readonly ownExclusions: () => WorktreeHolderExclusions

  constructor(options?: {
    platform?: NodeJS.Platform
    invoker?: CommandInvoker
    exclusions?: () => WorktreeHolderExclusions
  }) {
    this.platform = options?.platform ?? process.platform
    this.invoker = options?.invoker ?? new CommandInvoker({ timeoutMilliseconds: WorktreeFileHolders.timeoutMillisecondsConst })
    this.ownExclusions = options?.exclusions ?? (() => WorktreeFileHolders.defaultExclusions())
  }

  /**
   * Default exclusions for the running process: always excludes `process.pid`, excludes the Electron
   * main tree when running inside an Electron utility process (`parentPort`), and excludes live
   * registered Jamat instances whose executable lies outside the worktree.
   */
  static defaultExclusions(hostPid?: number | null): WorktreeHolderExclusions {
    const isElectronUtility = typeof (process as NodeJS.Process & { parentPort?: unknown }).parentPort === 'object'
      && (process as NodeJS.Process & { parentPort?: unknown }).parentPort !== null
    const registeredInstancePids = RemoteControlInstanceRegistry.read().map((entry) => entry.pid)
    return {
      ownPids: [process.pid],
      ownTreeRootPids: isElectronUtility && Number.isSafeInteger(process.ppid) && process.ppid > 0 ? [process.ppid] : [],
      hostPids: hostPid !== null && hostPid !== undefined && Number.isSafeInteger(hostPid) && hostPid > 0 ? [hostPid] : [],
      registeredInstancePids,
    }
  }

  /** The holders of `path` itself, or of the files and processes below `options.roots ?? [path]`. */
  async below(path: string, options?: WorktreeHolderLookupOptions): Promise<WorktreeHolderLookup> {
    if (this.platform !== 'win32') return { kind: 'unavailable', reason: 'only Windows names the programs holding a file' }
    const roots = await WorktreeFileHolders.resolvedRoots(options?.roots ?? [path])
    const exclusions = options?.exclusions ?? this.ownExclusions()
    const [restartManager, processQuery] = await Promise.all([
      this.queryRestartManager(path),
      this.queryProcesses(),
    ])
    return WorktreeFileHolders.combine(restartManager, processQuery, roots, exclusions)
  }

  /** Stops exactly the given `{ pid, startedAt }` processes with a CIM birth check, skipping excluded or mismatched PIDs. */
  async stop(targets: readonly WorktreeHolderTarget[]): Promise<WorktreeHolderStopResult> {
    if (this.platform !== 'win32' || targets.length === 0) return { stopped: [], skipped: [], failed: [] }
    const exclusions = this.ownExclusions()
    const blockedPids = new Set<number>([
      process.pid,
      ...exclusions.ownPids ?? [],
      ...exclusions.ownTreeRootPids ?? [],
      ...exclusions.hostPids ?? [],
    ])
    const valid: WorktreeHolderTarget[] = []
    const skipped: number[] = []
    const seen = new Set<number>()
    for (const target of targets) {
      if (!Number.isSafeInteger(target.pid) || target.pid <= 0 || !Number.isSafeInteger(target.startedAt) || target.startedAt < 0)
        throw new Error('Invalid holder process identity')
      if (seen.has(target.pid)) continue
      seen.add(target.pid)
      if (blockedPids.has(target.pid)) skipped.push(target.pid)
      else valid.push(target)
    }
    if (valid.length === 0) return { stopped: [], skipped, failed: [] }
    const script = WorktreeFileHolders.stopScriptOf(valid)
    const outcome = await this.invoker.run({
      command: 'powershell.exe',
      args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
      cwd: tmpdir(),
      env: process.env,
      timeoutMs: WorktreeFileHolders.stopTimeoutMillisecondsConst,
    })
    if (outcome.failure !== null)
      return { stopped: [], skipped, failed: [`stopping processes failed: ${outcome.failure}`] }
    const stopped: number[] = []
    const failed: string[] = []
    for (const line of outcome.stdout.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (trimmed === '') continue
      const parts = trimmed.split('\t')
      const kind = parts[0]
      const pid = Number(parts[1])
      if (kind === 'STOPPED' && Number.isSafeInteger(pid)) stopped.push(pid)
      else if (kind === 'SKIPPED' && Number.isSafeInteger(pid)) skipped.push(pid)
      else if (kind === 'FAILED' && Number.isSafeInteger(pid)) failed.push(`PID ${pid}: ${parts.slice(2).join(' ').trim() || 'could not stop'}`)
    }
    if (outcome.code !== 0 && failed.length === 0) {
      const detail = WorktreeFileHolders.errorOf(outcome.stderr) || `exit ${outcome.code}`
      failed.push(`stopping processes failed: ${detail}`)
    }
    return { stopped, skipped, failed }
  }

  private async queryRestartManager(path: string): Promise<RestartManagerQueryResult> {
    try {
      const files = await WorktreeFileHolders.filesBelow(path)
      if (files.length === 0) return { ok: true, files: [] }
      const list = join(tmpdir(), `jamat-v3-holders-${randomUUID()}.txt`)
      await writeFile(list, files.join('\n'), 'utf8')
      try {
        const script = WorktreeFileHolders.scriptOf(list)
        const outcome = await this.invoker.run({
          command: 'powershell.exe',
          args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
          cwd: tmpdir(),
          env: process.env,
          timeoutMs: WorktreeFileHolders.timeoutMillisecondsConst,
        })
        if (outcome.failure !== null || outcome.code !== 0)
          return { ok: false, reason: `the Restart Manager query failed: ${outcome.failure ?? (WorktreeFileHolders.errorOf(outcome.stderr) || `exit ${outcome.code}`)}` }
        const held = new Map<number, WorktreeFileHolder[]>()
        for (const line of outcome.stdout.split(/\r?\n/)) {
          const match = /^(\d+)\t(\d+)\t(\d*)\t(.*)$/.exec(line)
          if (match === null || files[Number(match[1])] === undefined) continue
          const holders = held.get(Number(match[1])) ?? []
          const born = match[3] === '' ? null : Number(match[3])
          holders.push({ pid: Number(match[2]), name: match[4].trim() || 'a program', startedAt: Number.isSafeInteger(born) ? born : null })
          held.set(Number(match[1]), holders)
        }
        return { ok: true, files: [...held].map(([index, holders]) => ({ path: files[index], holders })) }
      } finally { await rm(list, { force: true }) }
    } catch (error) { return { ok: false, reason: ErrorText.of(error) } }
  }

  private async queryProcesses(): Promise<ProcessTableQueryResult> {
    try {
      const script = WorktreeFileHolders.processesScriptOf()
      const outcome = await this.invoker.run({
        command: 'powershell.exe',
        args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
        cwd: tmpdir(),
        env: process.env,
        timeoutMs: WorktreeFileHolders.processTimeoutMillisecondsConst,
      })
      if (outcome.failure !== null || outcome.code !== 0)
        return { ok: false, reason: `the process query failed: ${outcome.failure ?? (WorktreeFileHolders.errorOf(outcome.stderr) || `exit ${outcome.code}`)}` }
      const text = outcome.stdout.trim()
      if (text === '') return { ok: true, rows: [] }
      const parsed: unknown = JSON.parse(text)
      const list = Array.isArray(parsed) ? parsed : [parsed]
      const rows: WindowsProcessRow[] = []
      for (const entry of list) {
        if (typeof entry !== 'object' || entry === null) continue
        const item = entry as Record<string, unknown>
        if (!Number.isSafeInteger(item['pid']) || !Number.isSafeInteger(item['parent'])) continue
        const startedAt = typeof item['startedAt'] === 'number' && Number.isSafeInteger(item['startedAt']) ? item['startedAt'] : null
        rows.push({
          pid: item['pid'] as number,
          parent: item['parent'] as number,
          name: typeof item['name'] === 'string' ? item['name'] : '',
          executablePath: typeof item['executablePath'] === 'string' ? item['executablePath'] : '',
          commandLine: typeof item['commandLine'] === 'string' ? item['commandLine'] : '',
          startedAt,
        })
      }
      return { ok: true, rows }
    } catch (error) { return { ok: false, reason: `the process query failed: ${ErrorText.of(error)}` } }
  }

  /** Resolves real paths alongside the logical worktree paths so junctions match either spelling. */
  static async resolvedRoots(roots: readonly string[]): Promise<string[]> {
    const unique: string[] = []
    const seen = new Set<string>()
    const add = (value: string): void => {
      if (value.trim() === '') return
      const key = WorktreeFileHolders.comparableWinPath(value)
      if (seen.has(key)) return
      seen.add(key)
      unique.push(value)
    }
    for (const root of roots) {
      add(root)
      const physical = await realpath(root).catch(() => null)
      if (physical !== null) add(physical)
    }
    return unique
  }

  /**
   * Merges Restart Manager results and Win32_Process matches into one lookup answer, excluding
   * Jamat's own processes and the person's own Jamat instance.
   */
  static combine(
    restartManager: RestartManagerQueryResult,
    processQuery: ProcessTableQueryResult,
    roots: readonly string[],
    exclusions: WorktreeHolderExclusions = {},
  ): WorktreeHolderLookup {
    if (!restartManager.ok && !processQuery.ok)
      return { kind: 'unavailable', reason: `${restartManager.reason}; ${processQuery.reason}` }

    const { matched, excludedPids, byPid } = processQuery.ok
      ? WorktreeFileHolders.matchProcesses(processQuery.rows, roots, exclusions)
      : { matched: [] as WorktreeHolderInfo[], excludedPids: new Set<number>(exclusions.ownPids ?? []), byPid: new Map<number, WindowsProcessRow>() }

    const byHolderPid = new Map<number, { pid: number; name: string; startedAt: number | null; reasons: WorktreeHolderReason[] }>()
    for (const entry of matched)
      byHolderPid.set(entry.pid, { pid: entry.pid, name: entry.name, startedAt: entry.startedAt, reasons: [...entry.reasons] })

    const files: WorktreeHeldFile[] = []
    if (restartManager.ok) {
      for (const file of restartManager.files) {
        const visibleHolders = file.holders.filter((holder) => !excludedPids.has(holder.pid))
        if (visibleHolders.length > 0) files.push({ path: file.path, holders: visibleHolders })
        for (const holder of visibleHolders) {
          const existing = byHolderPid.get(holder.pid)
          if (existing !== undefined) {
            if (!existing.reasons.includes('restart-manager')) existing.reasons.push('restart-manager')
            if (existing.startedAt === null && holder.startedAt !== undefined && holder.startedAt !== null) existing.startedAt = holder.startedAt
          } else {
            const row = byPid.get(holder.pid)
            byHolderPid.set(holder.pid, {
              pid: holder.pid,
              name: row?.name || holder.name || 'a program',
              startedAt: row?.startedAt ?? holder.startedAt ?? null,
              reasons: ['restart-manager'],
            })
          }
        }
      }
    }

    const processes = [...byHolderPid.values()].sort(WorktreeFileHolders.compareProcesses)
    const errors = {
      ...(!restartManager.ok ? { restartManagerError: restartManager.reason } : {}),
      ...(!processQuery.ok ? { processQueryError: processQuery.reason } : {}),
    }
    if (processes.length === 0 && files.length === 0) return { kind: 'none', ...errors }
    return { kind: 'found', files, processes, ...errors }
  }

  /**
   * Matches Win32_Process rows whose `ExecutablePath` lies inside any worktree root or whose
   * `CommandLine` names one, while excluding Jamat's own processes and the person's own Jamat instance.
   */
  static matchProcesses(
    rows: readonly WindowsProcessRow[],
    roots: readonly string[],
    exclusions: WorktreeHolderExclusions = {},
  ): { matched: WorktreeHolderInfo[]; excludedPids: Set<number>; byPid: Map<number, WindowsProcessRow> } {
    const byPid = new Map<number, WindowsProcessRow>()
    for (const row of rows) byPid.set(row.pid, row)
    const excludedPids = WorktreeFileHolders.excludedPidsOf(rows, byPid, roots, exclusions)
    const matched: WorktreeHolderInfo[] = []
    for (const row of rows) {
      if (excludedPids.has(row.pid)) continue
      const reasons: WorktreeHolderReason[] = []
      if (WorktreeFileHolders.executableInside(row.executablePath, roots)) reasons.push('executable')
      if (WorktreeFileHolders.commandLineMentions(row.commandLine, roots)) reasons.push('command-line')
      if (reasons.length === 0) continue
      const name = row.name.trim() || (row.executablePath.trim() ? basename(row.executablePath.trim()) : 'a program')
      matched.push({ pid: row.pid, name, startedAt: row.startedAt, reasons })
    }
    matched.sort(WorktreeFileHolders.compareProcesses)
    return { matched, excludedPids, byPid }
  }

  private static excludedPidsOf(
    rows: readonly WindowsProcessRow[],
    byPid: ReadonlyMap<number, WindowsProcessRow>,
    roots: readonly string[],
    exclusions: WorktreeHolderExclusions,
  ): Set<number> {
    const children = new Map<number, WindowsProcessRow[]>()
    for (const row of rows) {
      const parent = byPid.get(row.parent)
      if (parent === undefined || row.pid === row.parent) continue
      if (parent.startedAt !== null && row.startedAt !== null && row.startedAt < parent.startedAt) continue
      const list = children.get(row.parent) ?? []
      list.push(row)
      children.set(row.parent, list)
    }
    const excluded = new Set<number>(exclusions.ownPids ?? [])
    const hostPids = new Set<number>(exclusions.hostPids ?? [])
    const addHost = (pid: number): void => {
      excluded.add(pid)
      for (const child of children.get(pid) ?? [])
        if (child.name.toLowerCase() === 'conhost.exe' && child.commandLine.toLowerCase().includes('--headless'))
          excluded.add(child.pid)
    }
    for (const pid of hostPids) addHost(pid)

    const walkTree = (rootPid: number): void => {
      const stack = [rootPid]
      while (stack.length > 0) {
        const pid = stack.pop()!
        if (excluded.has(pid)) continue
        if (hostPids.has(pid)) { addHost(pid); continue }
        excluded.add(pid)
        for (const child of children.get(pid) ?? []) stack.push(child.pid)
      }
    }
    for (const rootPid of exclusions.ownTreeRootPids ?? []) walkTree(rootPid)

    // Registered Jamat instances whose executable lies OUTSIDE the worktree belong to the person's
    // own Jamat; a demo Jamat running from inside the worktree stays eligible so it is listed.
    for (const instancePid of exclusions.registeredInstancePids ?? []) {
      const row = byPid.get(instancePid)
      if (row === undefined || WorktreeFileHolders.executableInside(row.executablePath, roots)) continue
      const parent = byPid.get(row.parent)
      if (parent !== undefined && !WorktreeFileHolders.executableInside(parent.executablePath, roots)
        && WorktreeFileHolders.sameExecutableOrJamat(parent, row))
        walkTree(parent.pid)
      else walkTree(row.pid)
    }
    return excluded
  }

  private static sameExecutableOrJamat(parent: WindowsProcessRow, child: WindowsProcessRow): boolean {
    if (parent.executablePath !== '' && child.executablePath !== ''
      && WorktreeFileHolders.comparableWinPath(parent.executablePath) === WorktreeFileHolders.comparableWinPath(child.executablePath))
      return true
    return /^(electron|jamat)\.exe$/i.test(parent.name.trim())
  }

  /** True when `executablePath` sits inside one of `roots` (case-insensitive, `\\?\` stripped). */
  static executableInside(executablePath: string, roots: readonly string[]): boolean {
    const cleaned = WorktreeFileHolders.stripExtendedPrefix(executablePath.trim())
    if (cleaned === '') return false
    const candidate = WorktreeFileHolders.comparableWinPath(cleaned)
    return roots.some((root) => {
      const rootPath = WorktreeFileHolders.comparableWinPath(WorktreeFileHolders.stripExtendedPrefix(root))
      return candidate === rootPath || candidate.startsWith(`${rootPath}/`)
    })
  }

  /**
   * True when `commandLine` contains one of `roots` at a path boundary (ignoring slash direction and
   * Windows letter case, while rejecting prefix siblings like `.worktrees/014-fix-2`).
   */
  static commandLineMentions(commandLine: string, roots: readonly string[]): boolean {
    if (commandLine.trim() === '') return false
    const text = commandLine.replace(/\\/g, '/').toLowerCase()
    for (const root of roots) {
      const needle = WorktreeFileHolders.comparableWinPath(WorktreeFileHolders.stripExtendedPrefix(root))
      if (needle === '') continue
      let from = 0
      while (from <= text.length - needle.length) {
        const at = text.indexOf(needle, from)
        if (at < 0) break
        const before = at === 0 ? '' : text[at - 1]
        const end = at + needle.length
        const after = end === text.length ? '' : text[end]
        const beforeOk = before === '' || !/[a-z0-9_]/i.test(before)
        const afterOk = after === '' || '/ \t"\';,)]}\r\n'.includes(after)
        if (beforeOk && afterOk) return true
        from = at + 1
      }
    }
    return false
  }

  private static stripExtendedPrefix(value: string): string {
    return value.replace(/^(\\\\\?\\|\/\/\?\/)/, '')
  }

  private static comparableWinPath(value: string): string {
    return value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
  }

  private static compareProcesses(left: WorktreeHolderInfo, right: WorktreeHolderInfo): number {
    const rank = (reasons: readonly WorktreeHolderReason[]): number =>
      reasons.includes('executable') ? 0 : reasons.includes('restart-manager') ? 1 : 2
    return rank(left.reasons) - rank(right.reasons) || left.pid - right.pid
  }

  /** Breadth first, so the files near the root come before a deep dependency tree; links are not followed. */
  private static async filesBelow(path: string): Promise<string[]> {
    const info = await lstat(path).catch((error: unknown) => { if (ErrnoCode.of(error) === 'ENOENT') return null; throw error })
    if (info === null || info.isSymbolicLink()) return []
    if (!info.isDirectory()) return [path]
    const files: string[] = []
    const directories = [path]
    while (directories.length > 0 && files.length < WorktreeFileHolders.filesConst) {
      const directory = directories.shift()!
      const entries = await readdir(directory, { withFileTypes: true }).catch(() => [])
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue
        if (entry.isDirectory()) directories.push(join(directory, entry.name))
        else if (files.length < WorktreeFileHolders.filesConst) files.push(join(directory, entry.name))
      }
    }
    return files
  }

  /** One line per held file: `HELD: src\a.txt by Windows PowerShell (PID 39524)`, paths relative to `root`. */
  static linesOf(lookup: Extract<WorktreeHolderLookup, { kind: 'found' }>, root: string): string[] {
    return lookup.files.map((file) => `HELD: ${WorktreeFileHolders.nameOf(file.path, root)} by ${WorktreeFileHolders.holdersOf(file.holders)}`)
  }

  /** One line per matched process with image name, PID, start time, and match reason(s). */
  static processLinesOf(processes: readonly WorktreeHolderInfo[]): string[] {
    return processes.map((holder) => WorktreeFileHolders.processLineOf(holder))
  }

  static processLineOf(holder: WorktreeHolderInfo): string {
    const reasons = holder.reasons.map(WorktreeFileHolders.reasonTextOf).join(', ')
    return `PROCESS: ${holder.name} (PID ${holder.pid}, ${WorktreeFileHolders.startTimeOf(holder.startedAt)}) - ${reasons}`
  }

  static reasonTextOf(reason: WorktreeHolderReason): string {
    switch (reason) {
      case 'executable': return 'executable inside'
      case 'command-line': return 'command line names the worktree'
      case 'restart-manager': return 'Restart Manager holder'
      default: throw new Error(`Unknown worktree holder reason: ${JSON.stringify(reason satisfies never)}`)
    }
  }

  static startTimeOf(startedAt: number | null): string {
    if (startedAt === null) return 'start time unknown'
    return `started ${new Date(startedAt).toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, ' UTC')}`
  }

  static holdersOf(holders: readonly Pick<WorktreeFileHolder, 'pid' | 'name'>[]): string {
    return holders.map((holder) => `${holder.name} (PID ${holder.pid})`).join(', ')
  }

  /**
   * Windows PowerShell writes its error stream as CLIXML when stderr is redirected; a progress record
   * ("Preparing modules for first use") comes the same way, so the first line alone said `#< CLIXML`.
   */
  static errorOf(stderr: string): string {
    if (!stderr.startsWith('#< CLIXML')) return stderr.trim().split(/\r?\n/)[0] ?? ''
    const decode = (text: string) => text.replace(/_x([0-9A-F]{4})_/g, (_, code: string) => String.fromCharCode(parseInt(code, 16)))
      .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&')
    return [...stderr.matchAll(/<S S="Error">([^<]*)<\/S>/g)].map((match) => decode(match[1])).join('').trim().split(/\r?\n/)[0] ?? ''
  }

  static nameOf(path: string, root: string): string {
    return PathCompare.isInside(root, path) && !PathCompare.isInside(path, root) ? relative(root, path) : path
  }

  private static processesScriptOf(): string {
    return `$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
$rows = @(Get-CimInstance Win32_Process | ForEach-Object {
  [pscustomobject]@{
    pid = [int]$_.ProcessId
    parent = [int]$_.ParentProcessId
    name = if ($null -ne $_.Name) { [string]$_.Name } else { '' }
    executablePath = if ($null -ne $_.ExecutablePath) { [string]$_.ExecutablePath } else { '' }
    commandLine = if ($null -ne $_.CommandLine) { [string]$_.CommandLine } else { '' }
    startedAt = if ($null -ne $_.CreationDate) { ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() } else { $null }
  }
})
[Console]::Out.Write(($rows | ConvertTo-Json -Compress))
`
  }

  private static stopScriptOf(targets: readonly WorktreeHolderTarget[]): string {
    const items = targets.map((target) => `@{ pid=${target.pid}; born=[long]${target.startedAt} }`).join(',')
    const tolerance = WorktreeFileHolders.birthToleranceMillisecondsConst
    return `$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
$targets = @(${items})
$wanted = @{}
foreach ($t in $targets) { $wanted[$t.pid] = $true }
$born = @{}
Get-CimInstance Win32_Process | Where-Object { $wanted.ContainsKey([int]$_.ProcessId) } | ForEach-Object {
  if ($null -ne $_.CreationDate) { $born[[int]$_.ProcessId] = ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() }
}
$killed = @()
foreach ($t in $targets) {
  if (!$born.ContainsKey($t.pid) -or [Math]::Abs($born[$t.pid] - $t.born) -gt ${tolerance}) {
    [Console]::Out.WriteLine("SKIPPED\`t$($t.pid)")
    continue
  }
  $p = Get-Process -Id $t.pid -ErrorAction SilentlyContinue
  if ($null -eq $p) {
    [Console]::Out.WriteLine("SKIPPED\`t$($t.pid)")
    continue
  }
  try {
    $p.Kill()
    $killed += @{ pid = $t.pid; proc = $p }
  } catch {
    if ($p.HasExited) { [Console]::Out.WriteLine("STOPPED\`t$($t.pid)") }
    else { [Console]::Out.WriteLine("FAILED\`t$($t.pid)\`t$($_.Exception.Message -replace '[\\r\\n\\t]+', ' ')") }
  }
}
$deadline = [DateTime]::UtcNow.AddMilliseconds(3000)
foreach ($entry in $killed) {
  $remaining = [int][Math]::Max(0, ($deadline - [DateTime]::UtcNow).TotalMilliseconds)
  try {
    if ($entry.proc.HasExited -or $entry.proc.WaitForExit($remaining)) { [Console]::Out.WriteLine("STOPPED\`t$($entry.pid)") }
    else { [Console]::Out.WriteLine("FAILED\`t$($entry.pid)\`tdid not exit within 3 s") }
  } catch {
    if ($entry.proc.HasExited) { [Console]::Out.WriteLine("STOPPED\`t$($entry.pid)") }
    else { [Console]::Out.WriteLine("FAILED\`t$($entry.pid)\`t$($_.Exception.Message -replace '[\\r\\n\\t]+', ' ')") }
  }
}
`
  }

  private static scriptOf(list: string): string {
    return `$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class JamatFileHolders {
  [StructLayout(LayoutKind.Sequential)]
  struct Unique { public int Pid; public System.Runtime.InteropServices.ComTypes.FILETIME Started; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct Info {
    public Unique Process;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 256)] public string App;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 64)] public string Service;
    public int Type; public uint Status; public uint Session;
    [MarshalAs(UnmanagedType.Bool)] public bool Restartable;
  }
  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)] static extern int RmStartSession(out uint handle, int flags, StringBuilder key);
  [DllImport("rstrtmgr.dll")] static extern int RmEndSession(uint handle);
  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)] static extern int RmRegisterResources(uint handle, uint files, string[] names, uint apps, Unique[] processes, uint services, string[] serviceNames);
  [DllImport("rstrtmgr.dll")] static extern int RmGetList(uint handle, out uint needed, ref uint count, [In, Out] Info[] infos, ref uint reasons);
  static List<string> Holders(string[] files, int from, int to) {
    var found = new List<string>();
    uint handle;
    if (RmStartSession(out handle, 0, new StringBuilder(64)) != 0) throw new Exception("RmStartSession failed");
    try {
      var names = new string[to - from];
      Array.Copy(files, from, names, 0, names.Length);
      if (RmRegisterResources(handle, (uint)names.Length, names, 0, null, 0, null) != 0) return found;
      uint needed, count = 0, reasons = 0;
      Info[] infos = null;
      int code = RmGetList(handle, out needed, ref count, null, ref reasons);
      while (code == 234) { infos = new Info[needed]; count = needed; code = RmGetList(handle, out needed, ref count, infos, ref reasons); }
      if (code != 0 || infos == null) return found;
      for (int i = 0; i < count; i++) {
        long ft = ((long)infos[i].Process.Started.dwHighDateTime << 32) | (uint)infos[i].Process.Started.dwLowDateTime;
        string born = ft > 0 ? DateTimeOffset.FromFileTime(ft).ToUnixTimeMilliseconds().ToString() : "";
        found.Add(infos[i].Process.Pid + "\\t" + born + "\\t" + (infos[i].App ?? "").Replace('\\t', ' ').Replace('\\r', ' ').Replace('\\n', ' '));
      }
    } finally { RmEndSession(handle); }
    return found;
  }
  static void Split(string[] files, int from, int to, List<string> lines, int limit, HashSet<int> named) {
    if (named.Count >= limit) return;
    var holders = Holders(files, from, to);
    if (holders.Count == 0) return;
    if (to - from == 1) { named.Add(from); foreach (var holder in holders) lines.Add(from + "\\t" + holder); return; }
    int middle = from + (to - from) / 2;
    Split(files, from, middle, lines, limit, named);
    Split(files, middle, to, lines, limit, named);
  }
  public static List<string> Find(string[] files, int limit) {
    var lines = new List<string>();
    var named = new HashSet<int>();
    for (int from = 0; from < files.Length; from += 1000) Split(files, from, Math.Min(files.Length, from + 1000), lines, limit, named);
    return lines;
  }
}
'@
$files = [System.IO.File]::ReadAllLines('${list.replace(/'/g, "''")}', [System.Text.Encoding]::UTF8)
foreach ($line in [JamatFileHolders]::Find($files, ${WorktreeFileHolders.namedConst})) { [Console]::Out.WriteLine($line) }
`
  }
}
