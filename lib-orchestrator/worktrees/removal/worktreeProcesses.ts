import { realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename } from 'node:path'

import { CommandInvoker } from '../../shared/commandInvoker'
import { ErrorText } from '../../shared/errorText'
import { PathCompare } from '../../shared/pathCompare'
import { WorktreeFileHolders } from './worktreeFileHolders'

export interface WorktreeProcessRow {
  pid: number
  parent: number
  name: string
  executablePath: string | null
  startedAt: number | null
}

export interface WorktreeStoppedProcess {
  pid: number
  name: string
  executablePath: string | null
}

export interface WorktreeRefusedProcess {
  pid: number
  name: string
  reason: string
}

export type WorktreeProcessesStopResult =
  | { kind: 'stopped'; stopped: WorktreeStoppedProcess[] }
  | { kind: 'refused'; stopped: WorktreeStoppedProcess[]; refused: WorktreeRefusedProcess[] }
  | { kind: 'unavailable'; reason: string }

export interface WorktreeProcessSelection {
  targets: (WorktreeStoppedProcess & { startedAt: number })[]
  refused: WorktreeRefusedProcess[]
}

export interface WorktreeProcessesOptions {
  platform?: NodeJS.Platform
  invoker?: CommandInvoker
  resolveRealPath?: (path: string) => Promise<string | null>
  selfPid?: number
}

interface KillScriptResult {
  stopped: WorktreeStoppedProcess[]
  refused: WorktreeRefusedProcess[]
}

/**
 * Stops Windows processes whose executable image lies inside a worktree (and their birth-checked
 * descendants) before the worktree is renamed aside (Jamat#149). A process whose executable lives
 * outside the worktree is never matched from its working directory or command line.
 */
export class WorktreeProcesses {
  static readonly queryTimeoutMillisecondsConst = 15_000
  static readonly waitExitMillisecondsConst = 5_000
  static readonly maxStopRoundsConst = 2
  private static readonly filterPidLimitConst = 40

  private readonly platform: NodeJS.Platform
  private readonly invoker: CommandInvoker
  private readonly resolveRealPath: (path: string) => Promise<string | null>
  private readonly selfPid: number

  constructor(options?: WorktreeProcessesOptions) {
    this.platform = options?.platform ?? process.platform
    this.invoker = options?.invoker ?? new CommandInvoker({ timeoutMilliseconds: WorktreeProcesses.queryTimeoutMillisecondsConst })
    this.resolveRealPath = options?.resolveRealPath ?? WorktreeProcesses.realPathOf
    this.selfPid = options?.selfPid ?? process.pid
  }

  /**
   * Enumerates processes running from `worktreePath`, stops each by PID with a birth-time check,
   * and verifies they are gone. On non-Windows platforms returns empty success because POSIX
   * allows renaming directories with running executables inside.
   */
  async stopInside(worktreePath: string): Promise<WorktreeProcessesStopResult> {
    if (this.platform !== 'win32') return { kind: 'stopped', stopped: [] }
    const stoppedByKey = new Map<string, WorktreeStoppedProcess>()
    for (let round = 0; round < WorktreeProcesses.maxStopRoundsConst; round++) {
      const listed = await this.listProcesses()
      if (!listed.ok)
        return stoppedByKey.size > 0 ? { kind: 'stopped', stopped: [...stoppedByKey.values()] }
          : { kind: 'unavailable', reason: listed.reason }
      const selection = await WorktreeProcesses.select(worktreePath, listed.rows, {
        resolveRealPath: this.resolveRealPath,
        selfPid: this.selfPid,
      })
      if (selection.targets.length === 0 && selection.refused.length === 0)
        return { kind: 'stopped', stopped: [...stoppedByKey.values()] }
      if (selection.targets.length === 0)
        return { kind: 'refused', stopped: [...stoppedByKey.values()], refused: selection.refused }
      const killed = await this.killTargets(selection.targets)
      for (const item of killed.stopped) stoppedByKey.set(`${item.pid}:${item.name}`, item)
      const refused = [...selection.refused, ...killed.refused]
      if (refused.length > 0) return { kind: 'refused', stopped: [...stoppedByKey.values()], refused }
      if (killed.stopped.length === 0) return { kind: 'stopped', stopped: [...stoppedByKey.values()] }
    }
    const finalList = await this.listProcesses()
    if (!finalList.ok) return { kind: 'stopped', stopped: [...stoppedByKey.values()] }
    const remaining = await WorktreeProcesses.select(worktreePath, finalList.rows, {
      resolveRealPath: this.resolveRealPath,
      selfPid: this.selfPid,
    })
    const lingering: WorktreeRefusedProcess[] = [
      ...remaining.refused,
      ...remaining.targets.map((target) => ({ pid: target.pid, name: target.name, reason: 'process kept running or restarted after stop' })),
    ]
    return lingering.length > 0
      ? { kind: 'refused', stopped: [...stoppedByKey.values()], refused: lingering }
      : { kind: 'stopped', stopped: [...stoppedByKey.values()] }
  }

  /**
   * Selects processes whose resolved `executablePath` lies strictly inside `worktreePath`, plus
   * their birth-checked descendants, ordered parents-first so a parent cannot respawn children while
   * the tree is being terminated. Never selects `selfPid` or its ancestors.
   */
  static async select(
    worktreePath: string,
    rows: readonly WorktreeProcessRow[],
    options?: { resolveRealPath?: (path: string) => Promise<string | null>; selfPid?: number },
  ): Promise<WorktreeProcessSelection> {
    const resolveReal = options?.resolveRealPath ?? WorktreeProcesses.realPathOf
    const selfPid = options?.selfPid ?? process.pid
    const physicalRoot = await resolveReal(worktreePath) ?? worktreePath
    const protectedPids = WorktreeProcesses.protectedPidsOf(rows, selfPid)
    const cache = new Map<string, Promise<string | null>>()
    const cachedReal = (path: string): Promise<string | null> => {
      const key = PathCompare.comparable(WorktreeProcesses.stripDevicePrefix(path))
      let pending = cache.get(key)
      if (pending === undefined) {
        pending = resolveReal(path).catch(() => null)
        cache.set(key, pending)
      }
      return pending
    }

    const direct: WorktreeProcessRow[] = []
    for (const row of rows) {
      if (!Number.isSafeInteger(row.pid) || row.pid <= 0) continue
      const exe = row.executablePath?.trim()
      if (!exe) continue
      const resolvedExe = await cachedReal(exe)
      const matched = resolvedExe !== null
        ? WorktreeProcesses.isExecutableInside(physicalRoot, resolvedExe)
        : WorktreeProcesses.isExecutableInside(worktreePath, exe) || WorktreeProcesses.isExecutableInside(physicalRoot, exe)
      if (matched) direct.push(row)
    }
    if (direct.length === 0) return { targets: [], refused: [] }

    const refused: WorktreeRefusedProcess[] = []
    const owned = new Map<number, WorktreeProcessRow>()
    for (const root of direct) {
      if (protectedPids.has(root.pid)) {
        refused.push({ pid: root.pid, name: WorktreeProcesses.nameOf(root), reason: 'cannot stop Jamat or an ancestor of its process' })
        continue
      }
      owned.set(root.pid, root)
    }
    for (let changed = true; changed;) {
      changed = false
      for (const row of rows) {
        if (!Number.isSafeInteger(row.pid) || row.pid <= 0 || owned.has(row.pid)) continue
        const parent = owned.get(row.parent)
        if (parent === undefined) continue
        if (row.startedAt === null || parent.startedAt === null || row.startedAt < parent.startedAt) continue
        if (protectedPids.has(row.pid)) {
          refused.push({ pid: row.pid, name: WorktreeProcesses.nameOf(row), reason: 'cannot stop Jamat or an ancestor of its process' })
          continue
        }
        owned.set(row.pid, row)
        changed = true
      }
    }

    const targets: (WorktreeStoppedProcess & { startedAt: number })[] = []
    for (const row of WorktreeProcesses.parentsFirst([...owned.values()])) {
      const name = WorktreeProcesses.nameOf(row)
      if (row.startedAt === null || !Number.isSafeInteger(row.startedAt)) {
        refused.push({ pid: row.pid, name, reason: 'process creation time could not be read for birth-time verification' })
        continue
      }
      targets.push({ pid: row.pid, name, executablePath: row.executablePath, startedAt: row.startedAt })
    }
    return { targets, refused }
  }

  static stoppedLinesOf(stopped: readonly WorktreeStoppedProcess[]): string[] {
    return stopped.map((item) => `STOPPED: ${item.name} (PID ${item.pid})`)
  }

  static refusedLinesOf(refused: readonly WorktreeRefusedProcess[]): string[] {
    return refused.map((item) => `REFUSED STOP: ${item.name} (PID ${item.pid}): ${item.reason}`)
  }

  static refusedSummaryOf(refused: readonly WorktreeRefusedProcess[]): string {
    if (refused.length === 0) return 'Worktree processes could not be stopped.'
    const first = refused[0]
    const extra = refused.length > 1 ? ` and ${refused.length - 1} more` : ''
    return `Could not stop ${first.name} (PID ${first.pid})${extra}: ${first.reason}`
  }

  private async listProcesses(): Promise<{ ok: true; rows: WorktreeProcessRow[] } | { ok: false; reason: string }> {
    const script = `$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
@(Get-CimInstance Win32_Process | ForEach-Object {
  [pscustomobject]@{
    pid = [int]$_.ProcessId
    parent = [int]$_.ParentProcessId
    name = if ($null -eq $_.Name) { '' } else { [string]$_.Name }
    executablePath = if ($null -eq $_.ExecutablePath) { $null } else { [string]$_.ExecutablePath }
    startedAt = if ($null -eq $_.CreationDate) { $null } else { ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() }
  }
}) | ConvertTo-Json -Compress`
    const outcome = await this.invoker.run({
      command: 'powershell.exe',
      args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
      cwd: tmpdir(),
      env: process.env,
      timeoutMs: WorktreeProcesses.queryTimeoutMillisecondsConst,
    })
    if (outcome.failure !== null || outcome.code !== 0)
      return { ok: false, reason: `the process query failed: ${outcome.failure ?? (WorktreeFileHolders.errorOf(outcome.stderr) || `exit ${outcome.code}`)}` }
    const text = outcome.stdout.trim()
    if (text === '') return { ok: true, rows: [] }
    try {
      const parsed: unknown = JSON.parse(text)
      const list = Array.isArray(parsed) ? parsed : [parsed]
      const rows: WorktreeProcessRow[] = []
      for (const entry of list) {
        if (typeof entry !== 'object' || entry === null) continue
        const row = entry as Record<string, unknown>
        if (typeof row.pid !== 'number' || !Number.isInteger(row.pid) || typeof row.parent !== 'number' || !Number.isInteger(row.parent))
          return { ok: false, reason: 'the process query returned malformed entries' }
        rows.push({
          pid: row.pid,
          parent: row.parent,
          name: typeof row.name === 'string' ? row.name : '',
          executablePath: typeof row.executablePath === 'string' ? row.executablePath : null,
          startedAt: typeof row.startedAt === 'number' && Number.isFinite(row.startedAt) ? Math.trunc(row.startedAt) : null,
        })
      }
      return { ok: true, rows }
    } catch (error) {
      return { ok: false, reason: `the process query output could not be parsed: ${ErrorText.of(error)}` }
    }
  }

  private async killTargets(targets: readonly (WorktreeStoppedProcess & { startedAt: number })[]): Promise<KillScriptResult> {
    if (targets.length === 0) return { stopped: [], refused: [] }
    for (const target of targets)
      if (!Number.isSafeInteger(target.pid) || target.pid <= 0 || !Number.isSafeInteger(target.startedAt))
        throw new Error('Invalid worktree process identity')
    const byPid = new Map(targets.map((target) => [target.pid, target]))
    const identities = targets.map((target) => `@{ pid=${target.pid}; born=${target.startedAt} }`).join(',')
    const queryLine = targets.length <= WorktreeProcesses.filterPidLimitConst
      ? `$filter = ($owned | ForEach-Object { "ProcessId=$($_.pid)" }) -join ' OR '; $rows = @(Get-CimInstance Win32_Process -Filter $filter)`
      : `$rows = @(Get-CimInstance Win32_Process)`
    const script = `$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
$owned = @(${identities})
$born = @{}
${queryLine}
foreach ($row in $rows) {
  if ($null -ne $row.CreationDate) { $born[[int]$row.ProcessId] = ([DateTimeOffset]$row.CreationDate).ToUnixTimeMilliseconds() }
}
$stopped = @()
$failures = @()
foreach ($item in $owned) {
  try {
    if (!$born.ContainsKey($item.pid) -or [Math]::Abs($born[$item.pid] - $item.born) -gt 1) { continue }
    $p = Get-Process -Id $item.pid -ErrorAction SilentlyContinue
    if ($null -eq $p) { $stopped += $item.pid; continue }
    try {
      $p.Kill()
      if (!$p.WaitForExit(${WorktreeProcesses.waitExitMillisecondsConst})) {
        $failures += [pscustomobject]@{ pid = $item.pid; reason = 'process did not exit within ${Math.round(WorktreeProcesses.waitExitMillisecondsConst / 1000)} s' }
      } else {
        $stopped += $item.pid
      }
    } catch {
      $killError = $_.Exception.Message
      $exited = $false
      try { $exited = $p.HasExited } catch {}
      if ($exited) { $stopped += $item.pid }
      else { $failures += [pscustomobject]@{ pid = $item.pid; reason = $killError } }
    }
  } catch {
    $failures += [pscustomobject]@{ pid = $item.pid; reason = $_.Exception.Message }
  }
}
[pscustomobject]@{ stopped = @($stopped); failures = @($failures) } | ConvertTo-Json -Compress -Depth 4`
    const timeoutMs = Math.min(60_000, Math.max(WorktreeProcesses.queryTimeoutMillisecondsConst, targets.length * WorktreeProcesses.waitExitMillisecondsConst + 10_000))
    const outcome = await this.invoker.run({
      command: 'powershell.exe',
      args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
      cwd: tmpdir(),
      env: process.env,
      timeoutMs,
    })
    if (outcome.failure !== null || outcome.code !== 0) {
      const reason = `the process stop failed: ${outcome.failure ?? (WorktreeFileHolders.errorOf(outcome.stderr) || `exit ${outcome.code}`)}`
      return { stopped: [], refused: targets.map((target) => ({ pid: target.pid, name: target.name, reason })) }
    }
    try {
      const parsed = JSON.parse(outcome.stdout.trim()) as { stopped?: unknown; failures?: unknown }
      const stoppedIds = Array.isArray(parsed.stopped) ? parsed.stopped : parsed.stopped === undefined ? [] : [parsed.stopped]
      const failureEntries = Array.isArray(parsed.failures) ? parsed.failures : parsed.failures === undefined ? [] : [parsed.failures]
      const stopped: WorktreeStoppedProcess[] = []
      for (const id of stoppedIds) {
        if (typeof id !== 'number') continue
        const target = byPid.get(id)
        if (target !== undefined) stopped.push({ pid: target.pid, name: target.name, executablePath: target.executablePath })
      }
      const refused: WorktreeRefusedProcess[] = []
      for (const entry of failureEntries) {
        if (typeof entry !== 'object' || entry === null) continue
        const row = entry as Record<string, unknown>
        const pid = typeof row.pid === 'number' ? row.pid : 0
        const target = byPid.get(pid)
        refused.push({
          pid,
          name: target?.name ?? 'a process',
          reason: typeof row.reason === 'string' && row.reason.trim() !== '' ? row.reason.trim() : 'stop refused',
        })
      }
      return { stopped, refused }
    } catch (error) {
      const reason = `the process stop output could not be parsed: ${ErrorText.of(error)}`
      return { stopped: [], refused: targets.map((target) => ({ pid: target.pid, name: target.name, reason })) }
    }
  }

  private static protectedPidsOf(rows: readonly WorktreeProcessRow[], selfPid: number): Set<number> {
    const protectedPids = new Set<number>([selfPid])
    const byPid = new Map(rows.map((row) => [row.pid, row]))
    let cursor = byPid.get(selfPid)
    while (cursor !== undefined && cursor.parent > 0 && !protectedPids.has(cursor.parent)) {
      const parent = byPid.get(cursor.parent)
      if (parent === undefined) break
      if (cursor.startedAt !== null && parent.startedAt !== null && parent.startedAt > cursor.startedAt) break
      protectedPids.add(parent.pid)
      cursor = parent
    }
    return protectedPids
  }

  private static parentsFirst(rows: readonly WorktreeProcessRow[]): WorktreeProcessRow[] {
    const byPid = new Map(rows.map((row) => [row.pid, row]))
    const depthOf = (row: WorktreeProcessRow): number => {
      let depth = 0
      const seen = new Set<number>([row.pid])
      let current = row
      while (byPid.has(current.parent) && !seen.has(current.parent)) {
        const parent = byPid.get(current.parent)!
        if (current.startedAt !== null && parent.startedAt !== null && current.startedAt < parent.startedAt) break
        seen.add(parent.pid)
        current = parent
        depth += 1
      }
      return depth
    }
    return [...rows].sort((left, right) => depthOf(left) - depthOf(right)
      || (left.startedAt ?? 0) - (right.startedAt ?? 0)
      || left.pid - right.pid)
  }

  private static nameOf(row: WorktreeProcessRow): string {
    if (row.name.trim() !== '') return row.name.trim()
    if (row.executablePath !== null && row.executablePath.trim() !== '') return basename(row.executablePath)
    return 'a process'
  }

  private static isExecutableInside(root: string, candidate: string): boolean {
    const cleanRoot = WorktreeProcesses.stripDevicePrefix(root)
    const cleanCandidate = WorktreeProcesses.stripDevicePrefix(candidate)
    return PathCompare.isInside(cleanRoot, cleanCandidate)
      && PathCompare.comparable(cleanRoot) !== PathCompare.comparable(cleanCandidate)
  }

  private static stripDevicePrefix(path: string): string {
    if (path.startsWith('\\\\?\\UNC\\')) return `\\\\${path.slice(8)}`
    if (path.startsWith('\\\\?\\')) return path.slice(4)
    return path
  }

  private static async realPathOf(path: string): Promise<string | null> {
    try { return await realpath(path) }
    catch { return null }
  }
}
