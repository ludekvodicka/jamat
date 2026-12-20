import { spawn, type ChildProcess } from 'node:child_process'
import { readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

import { TerminalDescendants } from '../../../app-host/app/terminal/terminalDescendants.js'
import { SessionRecordsStore } from '../../../lib-orchestrator/sessionManager/worktreeSessionRecords.js'
import { CommandInvoker } from '../../../lib-orchestrator/shared/commandInvoker.js'
import { SvnInvoker } from '../../../lib-orchestrator/svn/svnInvoker.js'
import { SvnWorktreeManager } from '../../../lib-orchestrator/svn/svnWorktreeManager.js'
import { WorktreeLease } from '../../../lib-orchestrator/worktrees/worktreeLease.js'
import { SmokeSvnActions, type SmokeSvnActionsOptions, type WtScenarioHarness } from '../../smoke/svnWorktreeHarness.js'

export interface KillDuringSvnOptions {
  readonly root: string
  readonly worktreePath: string
  readonly svnArgs: readonly string[]
  readonly stepKind: 'update' | 'commit'
  readonly flagFile: string
}

export interface KillDuringSvnResult {
  readonly writerPid: number
  readonly killedOwner: boolean
}

export type FinishKillPoint = 'syncing' | 'checking' | 'committing' | 'verifying' | 'disposing'

export interface KillFinishChildOptions {
  readonly root: string
  readonly recordsFile: string
  readonly logsDir: string
  readonly sessionId: string
  readonly killAt: FinishKillPoint
  readonly readyFile: string
  readonly checkCommand?: string
  readonly approveMessage?: string
  readonly approveSelection?: readonly string[]
}

export interface KillFinishChildResult {
  readonly childPid: number
  readonly killed: boolean
}

/**
 * Seam `restart-at-step`:
 * - reload mode: reloads SessionRecordsStore and SmokeSvnActions from disk into fresh instances.
 * - kill mode: runs a real SVN write in a child process under WorktreeLease and kills the child
 *   once the hook/flag proves the command is in flight, leaving the real lease/writer marker behind.
 */
export class RestartAtStep {
  static async reload(harness: WtScenarioHarness, overrides?: SmokeSvnActionsOptions): Promise<void> {
    await harness.reload(overrides)
  }

  static async killDuringSvn(options: KillDuringSvnOptions): Promise<KillDuringSvnResult> {
    const pidFile = join(options.root, `writer-pid-${Date.now()}.txt`)
    const repoRoot = resolve(import.meta.dirname, '..', '..', '..')
    const child: ChildProcess = spawn(
      process.execPath,
      [
        '--import', 'tsx',
        import.meta.filename,
        '--kill-child',
        options.worktreePath,
        options.stepKind,
        pidFile,
        JSON.stringify(options.svnArgs),
      ],
      { cwd: repoRoot, windowsHide: true, stdio: 'ignore' },
    )
    await new Promise<void>((res, rej) => { child.once('spawn', res); child.once('error', rej) })
    const childBirth = child.pid === undefined ? null : await RestartAtStep.birthTimeOf(child.pid)
    let writerPid = 0
    try {
      const deadline = Date.now() + 20_000
      while (Date.now() < deadline) {
        const started = await readFile(options.flagFile, 'utf8').then(() => true, () => false)
        const pidText = await readFile(pidFile, 'utf8').catch(() => '')
        const parsed = Number(pidText.trim())
        if (started && Number.isSafeInteger(parsed) && parsed > 0) {
          writerPid = parsed
          break
        }
        await new Promise((r) => setTimeout(r, 50))
      }
      if (writerPid === 0) throw new Error(`Child SVN writer did not reach ${options.flagFile}`)
      if (child.pid !== undefined && childBirth !== null)
        await TerminalDescendants.stop([{ pid: child.pid, startedAt: childBirth }]).catch(() => undefined)
      if (child.exitCode === null && child.signalCode === null) child.kill()
      const exitDeadline = Date.now() + 10_000
      while (Date.now() < exitDeadline && child.exitCode === null && child.signalCode === null)
        await new Promise((r) => setTimeout(r, 50))
      return { writerPid, killedOwner: true }
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill()
    }
  }

  static async stopPid(pid: number): Promise<void> {
    if (pid <= 0) return
    const born = await RestartAtStep.birthTimeOf(pid)
    if (born !== null) await TerminalDescendants.stop([{ pid, startedAt: born }]).catch(() => undefined)
    try { process.kill(pid) } catch { /* already gone */ }
  }

  /**
   * Runs a real Finish flow in a child process against `recordsFile` and kills the child process tree
   * once `readyFile` proves the target step is in flight, leaving real locks and unended journal entries.
   */
  static async killFinishChild(options: KillFinishChildOptions): Promise<KillFinishChildResult> {
    const configPath = join(options.root, `finish-kill-${options.killAt}-${Date.now()}.json`)
    await writeFile(configPath, JSON.stringify(options), 'utf8')
    const repoRoot = resolve(import.meta.dirname, '..', '..', '..')
    const child: ChildProcess = spawn(
      process.execPath,
      ['--import', 'tsx', import.meta.filename, '--finish-child', configPath],
      { cwd: repoRoot, windowsHide: true, stdio: 'pipe' },
    )
    let stderr = ''
    child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8') })
    await new Promise<void>((res, rej) => { child.once('spawn', res); child.once('error', rej) })
    const childPid = child.pid ?? 0
    const childBirth = childPid === 0 ? null : await RestartAtStep.birthTimeOf(childPid)
    try {
      const deadline = Date.now() + 30_000
      let reached = false
      while (Date.now() < deadline) {
        if (await readFile(options.readyFile, 'utf8').then(() => true, () => false)) {
          reached = true
          break
        }
        if (child.exitCode !== null || child.signalCode !== null)
          throw new Error(`Finish child exited early (code=${child.exitCode}, signal=${child.signalCode}): ${stderr}`)
        await new Promise((r) => setTimeout(r, 50))
      }
      if (!reached) throw new Error(`Finish child did not reach ${options.killAt} (${options.readyFile}): ${stderr}`)
      if (childPid > 0 && childBirth !== null)
        await TerminalDescendants.stop([{ pid: childPid, startedAt: childBirth }]).catch(() => undefined)
      if (child.exitCode === null && child.signalCode === null) child.kill()
      const exitDeadline = Date.now() + 10_000
      while (Date.now() < exitDeadline && child.exitCode === null && child.signalCode === null)
        await new Promise((r) => setTimeout(r, 50))
      return { childPid, killed: true }
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill()
    }
  }

  static async finishChildEntry(configPath: string): Promise<void> {
    const options = JSON.parse(await readFile(configPath, 'utf8')) as KillFinishChildOptions
    const snapshotsDirectory = join(options.root, 'snapshots')
    const records = await SessionRecordsStore.load(options.recordsFile, { snapshotsDirectory, report: () => {} })
    const svn = new SvnInvoker()
    const rawRun = svn.run.bind(svn)
    const hangForever = async (): Promise<never> => {
      await writeFile(options.readyFile, String(process.pid), 'utf8')
      await new Promise<never>(() => {})
      throw new Error('unreachable')
    }
    svn.run = async (cwd, args, opts) => {
      const step = records.get(options.sessionId)?.worktreeLifecycle?.step
      if (options.killAt === 'syncing' && args[0] === 'update' && step === 'syncing')
        return hangForever()
      if (options.killAt === 'verifying' && step === 'verifying')
        return hangForever()
      if (options.killAt === 'disposing' && step === 'disposing')
        return hangForever()
      return rawRun(cwd, args, opts)
    }
    const manager = new SvnWorktreeManager(svn)
    const actions = new SmokeSvnActions(records, manager, svn, options.logsDir, { production: ['liveness'] })
    if (options.checkCommand !== undefined)
      actions.checksOf = () => [{ name: 'crash-check', command: options.checkCommand! }]
    if (options.killAt === 'checking') {
      actions.onCheck = async () => {
        await hangForever()
      }
    }
    const current = records.get(options.sessionId)?.worktreeLifecycle
    if (options.killAt === 'syncing' || options.killAt === 'checking') {
      await actions.flow.start(options.sessionId, { choice: 'commit', requestedBy: 'window' })
      await actions.settled()
      return
    }
    if (current?.review !== undefined) {
      const root = records.get(options.sessionId)?.worktree?.worktreePath ?? ''
      const selection = (options.approveSelection ?? current.review.selection).map((p) => join(root, p))
      const answer = await actions.flow.start(options.sessionId, {
        choice: 'commit',
        requestedBy: 'window',
        reviewVersion: current.version,
        selection,
        message: options.approveMessage ?? '[Fixture] Crash test commit',
        messageSource: 'person-local',
      })
      if (!answer.ok) throw new Error(`finishChildEntry approve refused: ${answer.code}: ${answer.detail}`)
      await actions.settled()
    }
  }

  static async childEntry(worktreePath: string, stepKind: 'update' | 'commit', pidFile: string, argsJson: string): Promise<void> {
    const args = JSON.parse(argsJson) as string[]
    const lease = new WorktreeLease('restart-at-step-child', () => [])
    await lease.within(worktreePath, stepKind, () => lease.writer(worktreePath, async (closed) => {
      const proc = spawn('svn', ['--non-interactive', ...args], { cwd: worktreePath, windowsHide: true, stdio: 'ignore' })
      await writeFile(pidFile, String(proc.pid ?? 0), 'utf8')
      await new Promise<void>((res, rej) => {
        proc.once('error', rej)
        proc.once('close', (code) => {
          closed()
          if (code === 0) res()
          else rej(new Error(`svn exited with ${code}`))
        })
      })
    }))
  }

  private static async birthTimeOf(pid: number): Promise<number | null> {
    if (process.platform !== 'win32' || pid <= 0) return null
    const result = await new CommandInvoker().run({
      command: 'powershell.exe',
      cwd: process.cwd(),
      args: ['-NoProfile', '-NonInteractive', '-Command',
        `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}"; if ($null -ne $p) { ([DateTimeOffset]$p.CreationDate).ToUnixTimeMilliseconds() }`],
      env: process.env,
      timeoutMs: 10_000,
    })
    if (result.failure !== null || result.code !== 0) return null
    const parsed = Number(result.stdout.trim())
    return Number.isSafeInteger(parsed) ? parsed : null
  }
}

if (process.argv[2] === '--kill-child') {
  void RestartAtStep.childEntry(
    process.argv[3] ?? '',
    (process.argv[4] as 'update' | 'commit') ?? 'commit',
    process.argv[5] ?? '',
    process.argv[6] ?? '[]',
  ).catch((error) => { console.error(error); process.exitCode = 1 })
}
else if (process.argv[2] === '--finish-child') {
  void RestartAtStep.finishChildEntry(process.argv[3] ?? '')
    .catch((error) => { console.error(error); process.exitCode = 1 })
}
