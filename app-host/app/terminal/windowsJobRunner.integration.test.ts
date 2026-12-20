import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { afterAll, describe, expect, it } from 'vitest'

import { EventHub } from '../events/eventHub.js'
import { SessionManager } from '../sessions/sessionManager.js'
import { SessionStore } from '../sessions/sessionStore.js'
import { TerminalInstance } from './terminalInstance.js'
import { TerminalLaunchError } from './terminalLaunchError.js'
import { TerminalStopRefusal } from './terminalStopRefusal.js'
import { WindowsJobRunner } from './windowsJobRunner.js'

const suiteRoot = process.platform === 'win32' ? mkdtempSync(join(tmpdir(), 'jamat-job-obj-')) : ''

function currentEnv(extra: Record<string, string> = {}): Record<string, string> {
  return {
    ...Object.fromEntries(Object.entries(process.env).flatMap(([k, v]) => v === undefined ? [] : [[k, v]])),
    ...extra,
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

async function waitForOutput(read: () => string, pattern: RegExp, timeoutMs = 15_000): Promise<RegExpMatchArray> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const match = read().match(pattern)
    if (match) return match
    await delay(25)
  }
  throw new Error(`Timed out waiting for ${pattern}; output was:\n${read()}`)
}

async function waitUntilDead(pids: readonly number[], timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (pids.every((pid) => !isAlive(pid))) return
    await delay(25)
  }
  const alive = pids.filter((pid) => isAlive(pid))
  throw new Error(`Processes did not exit within ${timeoutMs} ms: ${alive.join(', ')}`)
}

function killQuietly(pids: readonly number[]): void {
  for (const pid of pids)
    try { process.kill(pid, 'SIGKILL') } catch {}
}

describe.runIf(process.platform === 'win32')('app-host/app/terminal/windowsJobRunner (real Windows)', () => {
  afterAll(() => {
    if (suiteRoot)
      try { rmSync(suiteRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) } catch {}
  })

  it('kills cmd root, detached children, and grandchildren orphaned before Stop while preserving exact launch.env', async () => {
    const dir = mkdtempSync(join(suiteRoot, 'cmd-orphan-'))
    const script = join(dir, 'spawn-orphan.cjs')
    const grandchildPidFile = join(dir, 'grandchild.pid')
    // Spawns a detached intermediate parent that spawns a detached grandchild and immediately exits,
    // so the grandchild is orphaned BEFORE Stop is ever called (unsolvable by CIM snapshots).
    writeFileSync(script, [
      "const { spawn } = require('node:child_process');",
      "const fs = require('node:fs');",
      `const outFile = ${JSON.stringify(grandchildPidFile)};`,
      `const midCode = "const { spawn } = require('node:child_process'); const fs = require('node:fs'); const gc = spawn(process.execPath, ['-e', \\"process.on('SIGINT', () => {}); setInterval(() => {}, 1000)\\"], { detached: true, stdio: 'ignore', windowsHide: true }); fs.writeFileSync(" + JSON.stringify(outFile) + ", String(gc.pid)); gc.unref(); process.exit(0);";`,
      "spawn(process.execPath, ['-e', midCode], { detached: true, stdio: 'ignore', windowsHide: true });",
      "const detached = spawn(process.execPath, ['-e', \"process.on('SIGINT', () => {}); setInterval(() => {}, 1000)\"], { detached: true, stdio: 'ignore', windowsHide: true });",
      'const poll = setInterval(() => {',
      '  if (fs.existsSync(outFile)) {',
      "    const gcPid = fs.readFileSync(outFile, 'utf8').trim();",
      '    if (gcPid) {',
      '      clearInterval(poll);',
      "      console.log('PIDS:' + detached.pid + ',' + gcPid + '|ENV:' + (process.env.JAMAT_TEST_MARKER || '') + '|LEAK:' + (process.env.JAMAT_UNPASSED_HOST_ONLY || 'none'));",
      '    }',
      '  }',
      '}, 20);',
      'setInterval(() => {}, 1000);',
    ].join('\n'))
    let output = ''
    const tracked: number[] = []
    const env = currentEnv({ JAMAT_TEST_MARKER: 'exact-env-value' })
    delete env.JAMAT_UNPASSED_HOST_ONLY
    process.env.JAMAT_UNPASSED_HOST_ONLY = 'must-not-leak'
    const terminal = new TerminalInstance('cmd-orphan', 1, 1, {
      command: process.env.ComSpec ?? 'cmd.exe',
      args: ['/d', '/q', '/c', `node ${script}`],
      cwd: dir,
      env,
      cols: 120,
      rows: 30,
      stopDescendants: true,
    }, (event) => { if (event.type === 'data') output += event.delta })
    try {
      await terminal.ready()
      expect(terminal.pid).toBeGreaterThan(0)
      expect(terminal.processStartedAt).toBeGreaterThan(0)
      const match = await waitForOutput(() => output, /PIDS:(\d+),(\d+)\|ENV:exact-env-value\|LEAK:none/)
      const [detachedPid, grandchildPid] = [Number(match[1]), Number(match[2])]
      tracked.push(detachedPid, grandchildPid)
      expect(isAlive(detachedPid)).toBe(true)
      expect(isAlive(grandchildPid)).toBe(true)

      const started = Date.now()
      await terminal.stop()
      const elapsed = Date.now() - started
      expect(elapsed).toBeLessThan(10_000)
      expect(terminal.alive).toBe(false)
      expect(isAlive(detachedPid)).toBe(false)
      expect(isAlive(grandchildPid)).toBe(false)
    } finally {
      delete process.env.JAMAT_UNPASSED_HOST_ONLY
      killQuietly(tracked)
      terminal.dispose()
    }
  }, 30_000)

  it('owns a direct Node root, blocks breakaway (direct and nested), and kills detached descendants on Stop', async () => {
    const dir = mkdtempSync(join(suiteRoot, 'node-breakaway-'))
    // 1. Direct root in Jamat's Job Object: CREATE_BREAKAWAY_FROM_JOB fails with ERROR_ACCESS_DENIED (5).
    const directPs = [
      'Add-Type -TypeDefinition @"',
      'using System; using System.Runtime.InteropServices; using System.Text;',
      'public static class DirectBreakaway {',
      '  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]',
      '  public struct SI { public int cb; public string a,b,c; public int d,e,f,g,h,i,j,k; public short l,m; public IntPtr n,o,p,q; }',
      '  [StructLayout(LayoutKind.Sequential)] public struct PI { public IntPtr hp, ht; public uint pid, tid; }',
      '  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]',
      '  public static extern bool CreateProcessW(string app, StringBuilder cmd, IntPtr pa, IntPtr ta, bool inh, uint flags, IntPtr env, string cwd, ref SI si, out PI pi);',
      '  [DllImport("kernel32.dll")] public static extern bool TerminateProcess(IntPtr h, uint c);',
      '  [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr h);',
      '  public static int TryBreakaway() {',
      '    var si = new SI(); si.cb = Marshal.SizeOf(typeof(SI)); PI pi;',
      '    bool ok = CreateProcessW(null, new StringBuilder("cmd.exe /c exit 0"), IntPtr.Zero, IntPtr.Zero, false, 0x01000000, IntPtr.Zero, null, ref si, out pi);',
      '    if (!ok) return Marshal.GetLastWin32Error();',
      '    TerminateProcess(pi.hp, 1); CloseHandle(pi.ht); CloseHandle(pi.hp); return 0;',
      '  }',
      '}',
      '"@',
      '"DIRECT_ERR:" + [DirectBreakaway]::TryBreakaway()',
    ].join('\n')
    let directOut = ''
    const directTerminal = new TerminalInstance('direct-breakaway', 1, 1, {
      command: 'powershell.exe',
      args: ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(directPs, 'utf16le').toString('base64')],
      cwd: dir,
      env: currentEnv(),
      cols: 120,
      rows: 30,
      stopDescendants: true,
    }, (event) => { if (event.type === 'data') directOut += event.delta })
    try {
      await directTerminal.ready()
      const directMatch = await waitForOutput(() => directOut, /DIRECT_ERR:(\d+)/, 20_000)
      expect(Number(directMatch[1])).toBe(5)
    } finally {
      if (directTerminal.alive) await directTerminal.stop()
      directTerminal.dispose()
    }

    // 2. Node root: even a grandchild spawned with CREATE_BREAKAWAY_FROM_JOB from inside libuv's nested job
    // remains trapped inside Jamat's outer Job Object and dies on Stop alongside detached workers.
    const nestedPs = [
      'Add-Type -TypeDefinition @"',
      'using System; using System.Runtime.InteropServices; using System.Text;',
      'public static class NestedBreakaway {',
      '  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]',
      '  public struct SI { public int cb; public string a,b,c; public int d,e,f,g,h,i,j,k; public short l,m; public IntPtr n,o,p,q; }',
      '  [StructLayout(LayoutKind.Sequential)] public struct PI { public IntPtr hp, ht; public uint pid, tid; }',
      '  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]',
      '  public static extern bool CreateProcessW(string app, StringBuilder cmd, IntPtr pa, IntPtr ta, bool inh, uint flags, IntPtr env, string cwd, ref SI si, out PI pi);',
      '  [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr h);',
      '  public static string Spawn(string nodeExe) {',
      '    var si = new SI(); si.cb = Marshal.SizeOf(typeof(SI)); PI pi;',
      '    bool ok = CreateProcessW(null, new StringBuilder("\\"" + nodeExe + "\\" -e \\"setInterval(()=>{},1000)\\""), IntPtr.Zero, IntPtr.Zero, false, 0x01000000 | 0x08000000, IntPtr.Zero, null, ref si, out pi);',
      '    if (!ok) return "ERR=" + Marshal.GetLastWin32Error();',
      '    CloseHandle(pi.ht); CloseHandle(pi.hp); return "PID=" + pi.pid;',
      '  }',
      '}',
      '"@',
      `[NestedBreakaway]::Spawn(${JSON.stringify(process.execPath).replace(/"/g, "'")})`,
    ].join('\n')
    const script = join(dir, 'breakaway-probe.cjs')
    writeFileSync(script, [
      "const { spawn, execFileSync } = require('node:child_process');",
      "const worker = spawn(process.execPath, ['-e', \"process.on('SIGINT', () => {}); setInterval(() => {}, 1000)\"], { detached: true, stdio: 'ignore', windowsHide: true });",
      `const res = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', ${JSON.stringify(Buffer.from(nestedPs, 'utf16le').toString('base64'))}], { encoding: 'utf8', windowsHide: true }).trim();`,
      "console.log('NESTED:' + res + '|WORKER:' + worker.pid);",
      'setInterval(() => {}, 1000);',
    ].join('\n'))
    let output = ''
    const tracked: number[] = []
    const terminal = new TerminalInstance('node-root', 1, 1, {
      command: process.execPath,
      args: [script],
      cwd: dir,
      env: currentEnv(),
      cols: 120,
      rows: 30,
      stopDescendants: true,
    }, (event) => { if (event.type === 'data') output += event.delta })
    try {
      await terminal.ready()
      const match = await waitForOutput(() => output, /NESTED:(PID=\d+|ERR=\d+)\|WORKER:(\d+)/, 20_000)
      const nestedResult = match[1]
      const workerPid = Number(match[2])
      tracked.push(workerPid)
      let breakawayPid: number | null = null
      if (nestedResult.startsWith('PID=')) {
        breakawayPid = Number(nestedResult.slice(4))
        tracked.push(breakawayPid)
        expect(isAlive(breakawayPid)).toBe(true)
      } else
        expect(nestedResult).toBe('ERR=5')
      expect(isAlive(workerPid)).toBe(true)

      await terminal.stop()
      expect(terminal.alive).toBe(false)
      expect(isAlive(workerPid)).toBe(false)
      if (breakawayPid !== null) expect(isAlive(breakawayPid)).toBe(false)
    } finally {
      killQuietly(tracked)
      terminal.dispose()
    }
  }, 40_000)

  it('kills surviving detached descendants automatically on natural root exit and preserves exact root exit code', async () => {
    const dir = mkdtempSync(join(suiteRoot, 'natural-exit-'))
    const script = join(dir, 'exit-with-children.cjs')
    writeFileSync(script, [
      "const { spawn } = require('node:child_process');",
      "const w1 = spawn(process.execPath, ['-e', \"process.on('SIGINT', () => {}); setInterval(() => {}, 1000)\"], { detached: true, stdio: 'ignore', windowsHide: true });",
      "const w2 = spawn(process.execPath, ['-e', \"process.on('SIGINT', () => {}); setInterval(() => {}, 1000)\"], { detached: true, stdio: 'ignore', windowsHide: true });",
      'w1.unref(); w2.unref();',
      "console.log('DETACHED:' + w1.pid + ',' + w2.pid);",
      'setTimeout(() => process.exit(42), 150);',
    ].join('\n'))
    let output = ''
    let exitedCode: number | null = null
    const tracked: number[] = []
    const terminal = new TerminalInstance('natural-exit', 1, 1, {
      command: process.execPath,
      args: [script],
      cwd: dir,
      env: currentEnv(),
      cols: 120,
      rows: 30,
      stopDescendants: true,
    }, (event) => {
      if (event.type === 'data') output += event.delta
      if (event.type === 'exit') exitedCode = event.exitCode
    })
    try {
      await terminal.ready()
      const match = await waitForOutput(() => output, /DETACHED:(\d+),(\d+)/)
      const [w1, w2] = [Number(match[1]), Number(match[2])]
      tracked.push(w1, w2)

      const deadline = Date.now() + 10_000
      while (terminal.alive && Date.now() < deadline) await delay(25)
      expect(terminal.alive).toBe(false)
      expect(exitedCode).toBe(42)
      expect(terminal.exit?.exitCode).toBe(42)
      expect(isAlive(w1)).toBe(false)
      expect(isAlive(w2)).toBe(false)
      await expect(terminal.stop()).resolves.toBeUndefined()
    } finally {
      killQuietly(tracked)
      terminal.dispose()
    }
  }, 25_000)

  it('handles fast-exiting managed processes and fails closed on missing executable', async () => {
    const dir = mkdtempSync(join(suiteRoot, 'fast-exit-'))
    const fast = new TerminalInstance('fast-exit', 1, 1, {
      command: process.env.ComSpec ?? 'cmd.exe',
      args: ['/d', '/q', '/c', 'exit 3'],
      cwd: dir,
      env: currentEnv(),
      cols: 120,
      rows: 30,
      stopDescendants: true,
    }, () => {})
    try {
      await fast.ready()
      const deadline = Date.now() + 5_000
      while (fast.alive && Date.now() < deadline) await delay(20)
      expect(fast.alive).toBe(false)
      expect(fast.exit?.exitCode).toBe(3)
      await expect(fast.stop()).resolves.toBeUndefined()
    } finally {
      fast.dispose()
    }

    const missing = new TerminalInstance('missing-cmd', 1, 1, {
      command: join(dir, 'does-not-exist-jamat-xyz.exe'),
      args: [],
      cwd: dir,
      env: currentEnv(),
      cols: 120,
      rows: 30,
      stopDescendants: true,
    }, () => {})
    try {
      await expect(missing.ready()).rejects.toBeInstanceOf(TerminalLaunchError)
    } finally {
      missing.dispose()
    }
  }, 25_000)

  it('handles concurrent Stop calls cleanly without leaking descendants', async () => {
    const dir = mkdtempSync(join(suiteRoot, 'concurrent-stop-'))
    const script = join(dir, 'concurrent.cjs')
    writeFileSync(script, [
      "const { spawn } = require('node:child_process');",
      "const w = spawn(process.execPath, ['-e', \"process.on('SIGINT', () => {}); setInterval(() => {}, 1000)\"], { detached: true, stdio: 'ignore', windowsHide: true });",
      "console.log('CHILD:' + w.pid);",
      'setInterval(() => {}, 1000);',
    ].join('\n'))
    let output = ''
    const tracked: number[] = []
    const terminal = new TerminalInstance('concurrent-stop', 1, 1, {
      command: process.execPath,
      args: [script],
      cwd: dir,
      env: currentEnv(),
      cols: 120,
      rows: 30,
      stopDescendants: true,
    }, (event) => { if (event.type === 'data') output += event.delta })
    try {
      await terminal.ready()
      const match = await waitForOutput(() => output, /CHILD:(\d+)/)
      const childPid = Number(match[1])
      tracked.push(childPid)
      expect(isAlive(childPid)).toBe(true)

      await Promise.all([terminal.stop(), terminal.stop(), terminal.stop()])
      expect(terminal.alive).toBe(false)
      expect(isAlive(childPid)).toBe(false)
    } finally {
      killQuietly(tracked)
      terminal.dispose()
    }
  }, 25_000)

  it('leaves interactive terminals unchanged (no Job Object; detached child survives Stop)', async () => {
    const dir = mkdtempSync(join(suiteRoot, 'interactive-'))
    const script = join(dir, 'interactive.cjs')
    writeFileSync(script, [
      "const { spawn } = require('node:child_process');",
      "const w = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore', windowsHide: true });",
      'w.unref();',
      "console.log('INTERACTIVE_CHILD:' + w.pid);",
      'setInterval(() => {}, 1000);',
    ].join('\n'))
    let output = ''
    const tracked: number[] = []
    const terminal = new TerminalInstance('interactive-only', 1, 1, {
      command: process.execPath,
      args: [script],
      cwd: dir,
      env: currentEnv(),
      cols: 120,
      rows: 30,
      stopDescendants: false,
    }, (event) => { if (event.type === 'data') output += event.delta })
    try {
      await terminal.ready()
      const match = await waitForOutput(() => output, /INTERACTIVE_CHILD:(\d+)/)
      const childPid = Number(match[1])
      tracked.push(childPid)
      expect(isAlive(childPid)).toBe(true)

      await terminal.stop()
      expect(terminal.alive).toBe(false)
      await delay(300)
      expect(isAlive(childPid)).toBe(true)
    } finally {
      killQuietly(tracked)
      terminal.dispose()
    }
  }, 25_000)

  it('refuses Stop when the Job Object wrapper dies without confirming drain, until manually confirmed', async () => {
    const dir = mkdtempSync(join(suiteRoot, 'unproven-'))
    const script = join(dir, 'hold.cjs')
    writeFileSync(script, [
      "const { spawn } = require('node:child_process');",
      "const w = spawn(process.execPath, ['-e', \"process.on('SIGINT', () => {}); setInterval(() => {}, 1000)\"], { detached: true, stdio: 'ignore', windowsHide: true });",
      "console.log('ROOT:' + process.pid + '|CHILD:' + w.pid);",
      'setInterval(() => {}, 1000);',
    ].join('\n'))
    let output = ''
    const tracked: number[] = []
    const terminal = new TerminalInstance('unproven', 1, 1, {
      command: process.execPath,
      args: [script],
      cwd: dir,
      env: currentEnv(),
      cols: 120,
      rows: 30,
      stopDescendants: true,
    }, (event) => { if (event.type === 'data') output += event.delta })
    try {
      await terminal.ready()
      const match = await waitForOutput(() => output, /ROOT:(\d+)\|CHILD:(\d+)/)
      const [rootPid, childPid] = [Number(match[1]), Number(match[2])]
      tracked.push(rootPid, childPid)

      const wrapperPid = Number(execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        `(Get-CimInstance Win32_Process -Filter "ProcessId=${rootPid}").ParentProcessId`], { encoding: 'utf8', windowsHide: true }).trim())
      expect(wrapperPid).toBeGreaterThan(0)
      execFileSync('taskkill', ['/PID', String(wrapperPid), '/F'], { windowsHide: true })

      await waitUntilDead([rootPid, childPid])
      const deadline = Date.now() + 5_000
      while (terminal.alive && Date.now() < deadline) await delay(25)
      expect(terminal.alive).toBe(false)

      await expect(terminal.stop()).rejects.toBeInstanceOf(TerminalStopRefusal)
      await expect(terminal.stop(true)).resolves.toBeUndefined()
      await expect(terminal.stop()).resolves.toBeUndefined()
    } finally {
      killQuietly(tracked)
      terminal.dispose()
    }
  }, 30_000)

  it('kills the entire managed tree when the Host process crashes abruptly (SIGKILL)', async () => {
    const dir = mkdtempSync(join(suiteRoot, 'host-crash-'))
    const pidFile = join(dir, 'tree.json')
    const childScript = join(dir, 'crash-worker.cjs')
    const harness = join(dir, 'mini-host.mjs')
    const exePath = await WindowsJobRunner.ensureExecutable()

    writeFileSync(childScript, [
      "const { spawn } = require('node:child_process');",
      "const fs = require('node:fs');",
      "const w = spawn(process.execPath, ['-e', \"process.on('SIGINT', () => {}); setInterval(() => {}, 1000)\"], { detached: true, stdio: 'ignore', windowsHide: true });",
      `fs.writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ root: process.pid, child: w.pid }));`,
      'setInterval(() => {}, 1000);',
    ].join('\n'))

    writeFileSync(harness, [
      "import { spawn } from 'node:child_process';",
      "import { createServer } from 'node:net';",
      "import { randomBytes } from 'node:crypto';",
      "const pipeName = '\\\\\\\\.\\\\pipe\\\\jamat-v3-crash-' + process.pid + '-' + randomBytes(8).toString('hex');",
      `const cmdLine = ${JSON.stringify(WindowsJobRunner.argsToCommandLine(process.execPath, [childScript]))};`,
      'const server = createServer((socket) => {',
      '  server.close();',
      '  socket.write(JSON.stringify({',
      "    type: 'launch',",
      '    commandLine: cmdLine,',
      `    cwd: ${JSON.stringify(dir)},`,
      "    env: Object.fromEntries(Object.entries(process.env).filter(([, v]) => typeof v === 'string')),",
      "  }) + '\\n');",
      '});',
      'server.listen(pipeName, () => {',
      `  spawn(${JSON.stringify(exePath)}, ['--pipe', pipeName, '--host-pid', String(process.pid)], { stdio: 'ignore', windowsHide: true });`,
      '});',
      'setInterval(() => {}, 1000);',
    ].join('\n'))

    const miniHost = spawn(process.execPath, [harness], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    let hostErr = ''
    miniHost.stderr?.on('data', (chunk: Buffer) => { hostErr += chunk.toString('utf8') })
    const tracked: number[] = []
    try {
      const deadline = Date.now() + 15_000
      let pids: { root: number; child: number } | null = null
      while (Date.now() < deadline) {
        if (existsSync(pidFile)) {
          try { pids = JSON.parse(readFileSync(pidFile, 'utf8')) as { root: number; child: number }; break }
          catch {}
        }
        await delay(25)
      }
      expect(pids, `miniHost stderr: ${hostErr}`).not.toBeNull()
      tracked.push(pids!.root, pids!.child)
      expect(isAlive(pids!.root)).toBe(true)
      expect(isAlive(pids!.child)).toBe(true)

      // Abrupt Host crash!
      process.kill(miniHost.pid!, 'SIGKILL')
      await waitUntilDead([miniHost.pid!, pids!.root, pids!.child], 10_000)
    } finally {
      try { miniHost.kill('SIGKILL') } catch {}
      killQuietly(tracked)
    }
  }, 30_000)

  it('releases worktree file locks immediately upon SessionManager cancellation and Host stopAll', async () => {
    const dir = mkdtempSync(join(suiteRoot, 'ui-cancel-'))
    const worktreeDir = join(dir, 'wt-copy')
    mkdirSync(worktreeDir, { recursive: true })
    const heldFile = join(worktreeDir, 'held.lock')
    const script = join(dir, 'hold-file.cjs')
    writeFileSync(script, [
      "const { spawn } = require('node:child_process');",
      `const holderCode = "const fs = require('node:fs'); const fd = fs.openSync(" + JSON.stringify(${JSON.stringify(heldFile)}) + ", 'w'); process.on('SIGINT', () => {}); setInterval(() => { void fd; }, 1000);";`,
      `const holder = spawn(process.execPath, ['-e', holderCode], { detached: true, cwd: ${JSON.stringify(worktreeDir)}, stdio: 'ignore', windowsHide: true });`,
      "console.log('HOLDER:' + holder.pid);",
      'setInterval(() => {}, 1000);',
    ].join('\n'))
    const events = new EventHub()
    const manager = new SessionManager(new SessionStore(join(dir, 'host-state.json'), () => {}), events, 'ui-cancel-host')
    let output = ''
    const unsubscribe = manager.subscribeTerminal((event) => { if (event.type === 'data') output += event.delta })
    const tracked: number[] = []
    try {
      const created = await manager.create({
        controllerLeaseId: 'lease-1',
        operationId: 'op-cancel-1',
        runtimeSessionId: 'script-check-1',
        launch: {
          command: process.env.ComSpec ?? 'cmd.exe',
          args: ['/d', '/q', '/c', `node ${script}`],
          cwd: worktreeDir,
          env: currentEnv(),
          cols: 120,
          rows: 30,
          stopDescendants: true,
        },
      })
      const match = await waitForOutput(() => output, /HOLDER:(\d+)/)
      const holderPid = Number(match[1])
      tracked.push(holderPid)
      expect(isAlive(holderPid)).toBe(true)

      // Cancel via SessionManager.stop (exact Host op UI Back to work / Cancel setup / Discard calls).
      const ack = await manager.stop({
        hostInstanceId: 'ui-cancel-host',
        runtimeSessionId: 'script-check-1',
        generation: created.generation,
      })
      expect(ack.diagnostic).toBe('stopped')
      expect(isAlive(holderPid)).toBe(false)

      // Worktree directory rename must succeed immediately with no EBUSY/EPERM holder left behind.
      const renamed = `${worktreeDir}.deleting`
      renameSync(worktreeDir, renamed)
      rmSync(renamed, { recursive: true, force: true })

      // Also verify Host restart (stopAll) drains live managed and interactive runtimes together.
      let output2 = ''
      const unsub2 = manager.subscribeTerminal((event) => {
        if (event.type === 'data' && event.runtimeSessionId === 'managed-restart') output2 += event.delta
      })
      try {
        await manager.create({
          controllerLeaseId: 'lease-1',
          operationId: 'op-restart-1',
          runtimeSessionId: 'managed-restart',
          launch: {
            command: process.execPath,
            args: ['-e', "const { spawn } = require('node:child_process'); const w = spawn(process.execPath, ['-e', \"process.on('SIGINT', () => {}); setInterval(() => {}, 1000)\"], { detached: true, stdio: 'ignore', windowsHide: true }); console.log('RESTART_CHILD:' + w.pid); setInterval(() => {}, 1000);"],
            cwd: dir,
            env: currentEnv(),
            cols: 120,
            rows: 30,
            stopDescendants: true,
          },
        })
        await manager.create({
          controllerLeaseId: 'lease-1',
          operationId: 'op-restart-2',
          runtimeSessionId: 'interactive-restart',
          launch: {
            command: process.env.ComSpec ?? 'cmd.exe',
            args: ['/d', '/q', '/k'],
            cwd: dir,
            env: currentEnv(),
            cols: 120,
            rows: 30,
            stopDescendants: false,
          },
        })
        const match2 = await waitForOutput(() => output2, /RESTART_CHILD:(\d+)/)
        const restartChildPid = Number(match2[1])
        tracked.push(restartChildPid)
        expect(isAlive(restartChildPid)).toBe(true)

        const warnings = await manager.stopAll()
        expect(warnings).toEqual([])
        expect(manager.liveCount()).toBe(0)
        expect(isAlive(restartChildPid)).toBe(false)
      } finally {
        unsub2()
      }
    } finally {
      unsubscribe()
      killQuietly(tracked)
      await manager.stopAll()
      manager.destroy()
    }
  }, 35_000)
})
