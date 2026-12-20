import { spawn } from 'node:child_process'
import { copyFileSync, mkdtempSync, renameSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import type { CommandInvoker } from '../../shared/commandInvoker'
import type { CommandInvocation, CommandOutcome } from '../../shared/commandInvoker.types'
import { type WindowsProcessRow, WorktreeFileHolders } from './worktreeFileHolders'

describe('lib-orchestrator/worktrees/removal/worktreeFileHolders', () => {
  const worktreeConst = 'Q:\\Applications\\ProductivityTools\\Jamat\\.worktrees\\366-demo'
  const created: string[] = []

  afterEach(() => {
    for (const directory of created.splice(0)) rmSync(directory, { recursive: true, force: true })
  })

  it('reads the error out of the CLIXML Windows PowerShell writes to a redirected stderr, never the header', () => {
    const progress = '<Obj S="progress" RefId="0"><TN RefId="0"><T>System.Management.Automation.PSCustomObject</T></TN><MS><PR N="Record"><AV>Preparing modules for first use.</AV></PR></MS></Obj>'
    const stderr = `#< CLIXML\r\n<Objs Version="1.1.0.1" xmlns="http://schemas.microsoft.com/powershell/2004/04">${progress}`
      + '<S S="Error">Add-Type : Cannot add type &quot;JamatFileHolders&quot;_x000D__x000A_</S><S S="Error">At line:3 char:1_x000D__x000A_</S></Objs>'
    expect(WorktreeFileHolders.errorOf(stderr)).toBe('Add-Type : Cannot add type "JamatFileHolders"')
    expect(WorktreeFileHolders.errorOf(`#< CLIXML\r\n<Objs Version="1.1.0.1">${progress}</Objs>`)).toBe('')
  })

  it('keeps the first line of plain stderr', () => {
    expect(WorktreeFileHolders.errorOf('first line\r\nsecond line')).toBe('first line')
  })

  it('matches executable path and command line against worktree roots without prefix-sibling false positives', () => {
    const rows: WindowsProcessRow[] = [
      {
        pid: 1001, parent: 100, name: 'electron.exe',
        executablePath: `${worktreeConst}\\app-client-ui\\node_modules\\electron\\dist\\electron.exe`,
        commandLine: `"${worktreeConst}\\app-client-ui\\node_modules\\electron\\dist\\electron.exe" "${worktreeConst}\\app-client-ui"`,
        startedAt: 1_765_739_112_000,
      },
      {
        pid: 1002, parent: 100, name: 'node.exe',
        executablePath: 'C:\\Program Files\\nodejs\\node.exe',
        commandLine: 'node "q:/applications/productivitytools/jamat/.worktrees/366-demo/app-host/start.ts"',
        startedAt: 1_765_739_113_000,
      },
      {
        pid: 1003, parent: 100, name: 'node.exe',
        executablePath: `\\\\?\\${worktreeConst}\\bin\\tool.exe`,
        commandLine: 'tool.exe --serve',
        startedAt: 1_765_739_114_000,
      },
      // Prefix sibling must NOT match `366-demo`.
      {
        pid: 1004, parent: 100, name: 'node.exe',
        executablePath: `${worktreeConst}-2\\bin\\tool.exe`,
        commandLine: `node "${worktreeConst}-2\\index.js"`,
        startedAt: 1_765_739_115_000,
      },
      // Unrelated process.
      {
        pid: 1005, parent: 100, name: 'notepad.exe',
        executablePath: 'C:\\Windows\\System32\\notepad.exe',
        commandLine: 'notepad.exe C:\\notes.txt',
        startedAt: 1_765_739_116_000,
      },
    ]

    const { matched } = WorktreeFileHolders.matchProcesses(rows, [worktreeConst])
    expect(matched).toEqual([
      { pid: 1001, name: 'electron.exe', startedAt: 1_765_739_112_000, reasons: ['executable', 'command-line'] },
      { pid: 1003, name: 'node.exe', startedAt: 1_765_739_114_000, reasons: ['executable'] },
      { pid: 1002, name: 'node.exe', startedAt: 1_765_739_113_000, reasons: ['command-line'] },
    ])
  })

  it('excludes Jamat own processes and the person own Jamat instance, while keeping a demo Jamat inside the worktree', () => {
    const mainJamatExe = 'Q:\\Applications\\ProductivityTools\\Jamat\\app-client-ui\\node_modules\\electron\\dist\\electron.exe'
    const prodJamatExe = 'C:\\Users\\user\\AppData\\Local\\Programs\\Jamat\\Jamat.exe'
    const demoJamatExe = `${worktreeConst}\\app-client-ui\\node_modules\\electron\\dist\\electron.exe`
    const rows: WindowsProcessRow[] = [
      // This Jamat instance (main + orchestrator + renderer + host + headless conhost).
      { pid: 200, parent: 1, name: 'electron.exe', executablePath: mainJamatExe, commandLine: `"${mainJamatExe}" "${worktreeConst}"`, startedAt: 1_000 },
      { pid: 201, parent: 200, name: 'electron.exe', executablePath: mainJamatExe, commandLine: `--utility "${worktreeConst}"`, startedAt: 1_100 },
      { pid: 202, parent: 200, name: 'electron.exe', executablePath: mainJamatExe, commandLine: `--renderer "${worktreeConst}"`, startedAt: 1_200 },
      { pid: 203, parent: 201, name: 'node.exe', executablePath: 'C:\\Program Files\\nodejs\\node.exe', commandLine: `node app-host/start.ts "${worktreeConst}"`, startedAt: 1_300 },
      { pid: 204, parent: 203, name: 'conhost.exe', executablePath: 'C:\\Windows\\System32\\conhost.exe', commandLine: `conhost.exe --headless "${worktreeConst}"`, startedAt: 1_400 },
      // A user-started dev server under hostPid that explicitly runs from the worktree IS still listed.
      { pid: 205, parent: 203, name: 'node.exe', executablePath: 'C:\\Program Files\\nodejs\\node.exe', commandLine: `node "${worktreeConst}\\dev-server.js"`, startedAt: 1_500 },
      // The person's other live Jamat instance (outside the worktree).
      { pid: 300, parent: 1, name: 'Jamat.exe', executablePath: prodJamatExe, commandLine: `"${prodJamatExe}" "${worktreeConst}"`, startedAt: 2_000 },
      { pid: 301, parent: 300, name: 'Jamat.exe', executablePath: prodJamatExe, commandLine: `--orchestrator "${worktreeConst}"`, startedAt: 2_100 },
      // A demo Jamat instance running FROM INSIDE the worktree (must NOT be excluded even if registered).
      { pid: 400, parent: 999, name: 'electron.exe', executablePath: demoJamatExe, commandLine: `"${demoJamatExe}"`, startedAt: 3_000 },
      { pid: 401, parent: 400, name: 'electron.exe', executablePath: demoJamatExe, commandLine: `--orchestrator "${worktreeConst}"`, startedAt: 3_100 },
    ]

    const { matched } = WorktreeFileHolders.matchProcesses(rows, [worktreeConst], {
      ownPids: [201],
      ownTreeRootPids: [200],
      hostPids: [203],
      registeredInstancePids: [201, 301, 401],
    })
    expect(matched.map((row) => row.pid)).toEqual([400, 401, 205])
  })

  it('merges Restart Manager and Win32_Process results, and still lists matched processes when Restart Manager times out', () => {
    const rows: WindowsProcessRow[] = [
      {
        pid: 500, parent: 1, name: 'electron.exe',
        executablePath: `${worktreeConst}\\app-client-ui\\node_modules\\electron\\dist\\electron.exe`,
        commandLine: `"${worktreeConst}\\app-client-ui\\node_modules\\electron\\dist\\electron.exe"`,
        startedAt: 1_765_739_112_000,
      },
      {
        pid: 501, parent: 1, name: 'powershell.exe',
        executablePath: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
        commandLine: 'powershell.exe',
        startedAt: 1_765_739_115_000,
      },
    ]

    // Restart Manager timed out; process table succeeded.
    const onTimeout = WorktreeFileHolders.combine(
      { ok: false, reason: 'the Restart Manager query failed: timeout' },
      { ok: true, rows },
      [worktreeConst],
    )
    expect(onTimeout).toEqual({
      kind: 'found',
      files: [],
      processes: [{ pid: 500, name: 'electron.exe', startedAt: 1_765_739_112_000, reasons: ['executable', 'command-line'] }],
      restartManagerError: 'the Restart Manager query failed: timeout',
    })

    // Both succeeded and overlap on PID 500 while PID 501 is Restart Manager only.
    const merged = WorktreeFileHolders.combine(
      {
        ok: true,
        files: [{
          path: `${worktreeConst}\\lock.txt`,
          holders: [
            { pid: 500, name: 'Electron', startedAt: 1_765_739_112_000 },
            { pid: 501, name: 'Windows PowerShell', startedAt: 1_765_739_115_000 },
          ],
        }],
      },
      { ok: true, rows },
      [worktreeConst],
    )
    expect(merged).toEqual({
      kind: 'found',
      files: [{
        path: `${worktreeConst}\\lock.txt`,
        holders: [
          { pid: 500, name: 'Electron', startedAt: 1_765_739_112_000 },
          { pid: 501, name: 'Windows PowerShell', startedAt: 1_765_739_115_000 },
        ],
      }],
      processes: [
        { pid: 500, name: 'electron.exe', startedAt: 1_765_739_112_000, reasons: ['executable', 'command-line', 'restart-manager'] },
        { pid: 501, name: 'powershell.exe', startedAt: 1_765_739_115_000, reasons: ['restart-manager'] },
      ],
    })

    expect(WorktreeFileHolders.processLinesOf(merged.kind === 'found' ? merged.processes : [])).toEqual([
      'PROCESS: electron.exe (PID 500, started 2025-12-14 19:05:12 UTC) - executable inside, command line names the worktree, Restart Manager holder',
      'PROCESS: powershell.exe (PID 501, started 2025-12-14 19:05:15 UTC) - Restart Manager holder',
    ])
  })

  it('runs Restart Manager and Win32_Process in parallel and returns process matches when Restart Manager times out', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'jamat-v3-holders-parallel-'))
    created.push(dir)
    const calls: string[] = []
    let startedBoth = false
    const fakeInvoker = {
      run: async (invocation: CommandInvocation): Promise<CommandOutcome> => {
        const encodedIndex = invocation.args.indexOf('-EncodedCommand')
        const decoded = Buffer.from(invocation.args[encodedIndex + 1], 'base64').toString('utf16le')
        if (decoded.includes('Win32_Process')) {
          calls.push('process')
          return {
            code: 0,
            stdout: JSON.stringify([{
              pid: 9001, parent: 1, name: 'electron.exe',
              executablePath: join(dir, 'electron.exe'),
              commandLine: `"${join(dir, 'electron.exe')}"`,
              startedAt: 1_765_739_112_000,
            }]),
            stderr: '',
            failure: null,
          }
        }
        calls.push('rm')
        startedBoth = calls.includes('process')
        return { code: -1, stdout: '', stderr: '', failure: 'timeout' }
      },
    } as unknown as CommandInvoker

    // Ensure at least one file exists so Restart Manager actually invokes PowerShell.
    const file = join(dir, 'sample.txt')
    copyFileSync(join(__dirname, 'worktreeFileHolders.ts'), file)

    const holders = new WorktreeFileHolders({ platform: 'win32', invoker: fakeInvoker, exclusions: () => ({ ownPids: [process.pid] }) })
    const result = await holders.below(dir)
    expect(calls.sort()).toEqual(['process', 'rm'])
    expect(startedBoth || calls.length === 2).toBe(true)
    expect(result).toEqual({
      kind: 'found',
      files: [],
      processes: [{ pid: 9001, name: 'electron.exe', startedAt: 1_765_739_112_000, reasons: ['executable', 'command-line'] }],
      restartManagerError: 'the Restart Manager query failed: timeout',
    })
  })

  it.runIf(process.platform === 'win32')('finds a detached process running from a disposable worktree, stops only listed PIDs with a birth check, and lets rename succeed', async () => {
    const root = mkdtempSync(join(tmpdir(), 'jamat-v3-holders-win-'))
    created.push(root)
    const worktree = join(root, 'wt')
    const aside = `${worktree}.deleting`
    const copiedExe = join(worktree, 'node-runner.exe')
    const copiedExe2 = join(worktree, 'node-runner-late.exe')
    const { mkdirSync } = await import('node:fs')
    mkdirSync(worktree)
    copyFileSync(process.execPath, copiedExe)
    copyFileSync(process.execPath, copiedExe2)

    const spawnDetached = (exe: string) => {
      const child = spawn(exe, ['-e', 'setInterval(() => {}, 60000)'], {
        cwd: worktree,
        detached: true,
        windowsHide: true,
        stdio: 'ignore',
      })
      child.unref()
      return child
    }

    const first = spawnDetached(copiedExe)
    let second: ReturnType<typeof spawnDetached> | null = null
    const alive = (pid: number): boolean => {
      try { process.kill(pid, 0); return true }
      catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM' }
    }
    try {
      expect(first.pid).toBeDefined()
      const holders = new WorktreeFileHolders({ exclusions: () => ({ ownPids: [process.pid] }) })
      const lookup = await holders.below(worktree, { roots: [worktree] })
      expect(lookup.kind).toBe('found')
      if (lookup.kind !== 'found') throw new Error('expected holders')
      const matchedFirst = lookup.processes.find((entry) => entry.pid === first.pid)
      expect(matchedFirst).toBeDefined()
      expect(matchedFirst?.name.toLowerCase()).toBe('node-runner.exe')
      expect(matchedFirst?.startedAt).toEqual(expect.any(Number))
      expect(matchedFirst?.reasons).toContain('executable')
      expect(lookup.processes.some((entry) => entry.pid === process.pid)).toBe(false)

      // Start a second detached process AFTER the list was captured.
      second = spawnDetached(copiedExe2)
      expect(second.pid).toBeDefined()

      // Stop ONLY the first process; the later process must stay alive.
      const stopFirst = await holders.stop([{ pid: matchedFirst!.pid, startedAt: matchedFirst!.startedAt! }])
      expect(stopFirst.stopped).toEqual([matchedFirst!.pid])
      expect(stopFirst.failed).toEqual([])
      expect(alive(first.pid!)).toBe(false)
      expect(alive(second.pid!)).toBe(true)

      // A mismatched birth timestamp must skip the second process rather than stopping it.
      const wrongBirth = await holders.stop([{ pid: second.pid!, startedAt: matchedFirst!.startedAt! - 60_000 }])
      expect(wrongBirth.skipped).toContain(second.pid!)
      expect(wrongBirth.stopped).toEqual([])
      expect(alive(second.pid!)).toBe(true)

      // Lookup now finds the second process, stopping it frees the worktree for rename.
      const lookup2 = await holders.below(worktree, { roots: [worktree] })
      expect(lookup2.kind).toBe('found')
      const matchedSecond = lookup2.kind === 'found' ? lookup2.processes.find((entry) => entry.pid === second!.pid) : undefined
      expect(matchedSecond?.startedAt).toEqual(expect.any(Number))
      const stopSecond = await holders.stop([{ pid: matchedSecond!.pid, startedAt: matchedSecond!.startedAt! }])
      expect(stopSecond.stopped).toEqual([matchedSecond!.pid])
      expect(alive(second.pid!)).toBe(false)

      renameSync(worktree, aside)
    } finally {
      for (const proc of [first, second])
        if (proc?.pid !== undefined && alive(proc.pid)) try { process.kill(proc.pid) } catch {}
    }
  }, 60_000)
})
