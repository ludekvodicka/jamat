import { describe, expect, it } from 'vitest'

import type { CommandInvoker } from '../../shared/commandInvoker'
import type { CommandInvocation, CommandOutcome } from '../../shared/commandInvoker.types'
import { type WorktreeProcessRow, WorktreeProcesses } from './worktreeProcesses'

describe('lib-orchestrator/worktrees/removal/worktreeProcesses', () => {
  const worktreeConst = 'Q:\\Work\\App\\.worktrees\\014-fix'

  const row = (overrides: Partial<WorktreeProcessRow> & { pid: number }): WorktreeProcessRow => ({
    parent: 1,
    name: 'app.exe',
    executablePath: null,
    startedAt: 1_000,
    ...overrides,
  })

  it('selects only executables strictly inside the worktree and ignores sibling prefixes and outside binaries', async () => {
    const rows: WorktreeProcessRow[] = [
      row({ pid: 10, name: 'electron.exe', executablePath: `${worktreeConst}\\app-client-ui\\node_modules\\electron\\dist\\electron.exe`, startedAt: 2_000 }),
      row({ pid: 11, name: 'esbuild.exe', executablePath: 'q:/work/app/.worktrees/014-fix/node_modules/.bin/esbuild.exe', startedAt: 2_100 }),
      row({ pid: 12, name: 'electron.exe', executablePath: `\\\\?\\${worktreeConst}\\tools\\runner.exe`, startedAt: 2_200 }),
      // Sibling prefix, another worktree, outside editor/shell, and missing executablePath must never match.
      row({ pid: 20, name: 'electron.exe', executablePath: `${worktreeConst}-2\\electron.exe`, startedAt: 2_000 }),
      row({ pid: 21, name: 'electron.exe', executablePath: 'Q:\\Work\\App\\.worktrees\\015-other\\electron.exe', startedAt: 2_000 }),
      row({ pid: 22, name: 'Code.exe', executablePath: 'C:\\Program Files\\Microsoft VS Code\\Code.exe', startedAt: 2_000 }),
      row({ pid: 23, name: 'powershell.exe', executablePath: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', startedAt: 2_000 }),
      row({ pid: 24, name: 'System', executablePath: null, startedAt: 100 }),
    ]

    const selected = await WorktreeProcesses.select(worktreeConst, rows, {
      resolveRealPath: async (path) => path,
      selfPid: 999,
    })

    expect(selected.refused).toEqual([])
    expect(selected.targets.map((item) => ({ pid: item.pid, name: item.name }))).toEqual([
      { pid: 10, name: 'electron.exe' },
      { pid: 11, name: 'esbuild.exe' },
      { pid: 12, name: 'electron.exe' },
    ])
  })

  it('resolves junctions for both the worktree path and process executable paths', async () => {
    const realMap = new Map<string, string>([
      ['C:\\links\\wt', 'Q:\\Real\\App\\.worktrees\\014-fix'],
      ['C:\\alias\\electron.exe', 'Q:\\Real\\App\\.worktrees\\014-fix\\bin\\electron.exe'],
      ['Q:\\Real\\App\\.worktrees\\014-fix\\node_modules\\esbuild\\esbuild.exe', 'Q:\\Real\\App\\.worktrees\\014-fix\\node_modules\\.pnpm\\esbuild\\esbuild.exe'],
      ['Q:\\Real\\App\\.worktrees\\014-fix\\link-to-global\\node.exe', 'C:\\Program Files\\nodejs\\node.exe'],
    ])
    const rows: WorktreeProcessRow[] = [
      // Real path matches resolved worktree when worktreePath is a junction.
      row({ pid: 101, name: 'app.exe', executablePath: 'Q:\\Real\\App\\.worktrees\\014-fix\\app.exe', startedAt: 1_000 }),
      // External junction targeting inside the worktree matches.
      row({ pid: 102, name: 'electron.exe', executablePath: 'C:\\alias\\electron.exe', startedAt: 1_100 }),
      // Internal pnpm junction staying inside the worktree matches.
      row({ pid: 103, name: 'esbuild.exe', executablePath: 'Q:\\Real\\App\\.worktrees\\014-fix\\node_modules\\esbuild\\esbuild.exe', startedAt: 1_200 }),
      // Junction inside the worktree pointing outside must NOT match.
      row({ pid: 104, name: 'node.exe', executablePath: 'Q:\\Real\\App\\.worktrees\\014-fix\\link-to-global\\node.exe', startedAt: 1_300 }),
      // Unresolvable executable (e.g. deleted/inaccessible) falls back to lexical path inside worktree.
      row({ pid: 105, name: 'gone.exe', executablePath: 'C:\\links\\wt\\tmp\\gone.exe', startedAt: 1_400 }),
    ]

    const selected = await WorktreeProcesses.select('C:\\links\\wt', rows, {
      resolveRealPath: async (path) => path === 'C:\\links\\wt\\tmp\\gone.exe' ? null : (realMap.get(path) ?? path),
      selfPid: 999,
    })

    expect(selected.refused).toEqual([])
    expect(selected.targets.map((item) => item.pid)).toEqual([101, 102, 103, 105])
  })

  it('includes birth-checked descendants of worktree executables parents-first and skips PID-reused children', async () => {
    const rows: WorktreeProcessRow[] = [
      // Child listed before parent to verify parents-first ordering.
      row({ pid: 202, parent: 201, name: 'node.exe', executablePath: 'C:\\Program Files\\nodejs\\node.exe', startedAt: 5_200 }),
      row({ pid: 203, parent: 202, name: 'conhost.exe', executablePath: 'C:\\Windows\\System32\\conhost.exe', startedAt: 5_300 }),
      row({ pid: 201, parent: 50, name: 'electron.exe', executablePath: `${worktreeConst}\\node_modules\\electron\\dist\\electron.exe`, startedAt: 5_000 }),
      // Started BEFORE parent 201 -> PID reuse, must NOT be included.
      row({ pid: 204, parent: 201, name: 'unrelated.exe', executablePath: 'C:\\Tools\\unrelated.exe', startedAt: 4_000 }),
      // Unrelated node process not descended from the worktree executable.
      row({ pid: 205, parent: 50, name: 'node.exe', executablePath: 'C:\\Program Files\\nodejs\\node.exe', startedAt: 5_100 }),
    ]

    const selected = await WorktreeProcesses.select(worktreeConst, rows, {
      resolveRealPath: async (path) => path,
      selfPid: 999,
    })

    expect(selected.refused).toEqual([])
    expect(selected.targets.map((item) => ({ pid: item.pid, name: item.name }))).toEqual([
      { pid: 201, name: 'electron.exe' },
      { pid: 202, name: 'node.exe' },
      { pid: 203, name: 'conhost.exe' },
    ])
  })

  it('refuses self, ancestors of self, and matched processes with missing creation time without expanding protected subtrees', async () => {
    const rows: WorktreeProcessRow[] = [
      row({ pid: 10, parent: 1, name: 'electron.exe', executablePath: `${worktreeConst}\\electron.exe`, startedAt: 1_000 }),
      row({ pid: 20, parent: 10, name: 'node.exe', executablePath: 'C:\\Program Files\\nodejs\\node.exe', startedAt: 1_100 }),
      row({ pid: 30, parent: 10, name: 'sibling-host.exe', executablePath: 'C:\\Program Files\\nodejs\\node.exe', startedAt: 1_200 }),
      row({ pid: 40, parent: 1, name: 'mystery.exe', executablePath: `${worktreeConst}\\mystery.exe`, startedAt: null }),
    ]

    const selected = await WorktreeProcesses.select(worktreeConst, rows, {
      resolveRealPath: async (path) => path,
      selfPid: 20,
    })

    // PID 10 is ancestor of selfPid 20, so neither 10 nor its sibling child 30 may be targeted.
    expect(selected.targets).toEqual([])
    expect(selected.refused).toEqual([
      { pid: 10, name: 'electron.exe', reason: 'cannot stop Jamat or an ancestor of its process' },
      { pid: 40, name: 'mystery.exe', reason: 'process creation time could not be read for birth-time verification' },
    ])
  })

  it('skips scanning on non-Windows platforms', async () => {
    let calls = 0
    const invoker = { run: async () => { calls += 1; return { code: 0, stdout: '', stderr: '', failure: null } } } as unknown as CommandInvoker
    const processes = new WorktreeProcesses({ platform: 'linux', invoker })

    expect(await processes.stopInside(worktreeConst)).toEqual({ kind: 'stopped', stopped: [] })
    expect(calls).toBe(0)
  })

  it('stops matched processes, confirms they are gone on re-scan, and formats log lines', async () => {
    const answers: CommandOutcome[] = [
      { code: 0, stdout: JSON.stringify([
        row({ pid: 401, name: 'electron.exe', executablePath: `${worktreeConst}\\electron.exe`, startedAt: 9_000 }),
        row({ pid: 402, parent: 401, name: 'node.exe', executablePath: 'C:\\Program Files\\nodejs\\node.exe', startedAt: 9_100 }),
      ]), stderr: '', failure: null },
      { code: 0, stdout: JSON.stringify({ stopped: [401, 402], failures: [] }), stderr: '', failure: null },
      { code: 0, stdout: JSON.stringify([]), stderr: '', failure: null },
    ]
    const invocations: CommandInvocation[] = []
    const invoker = {
      run: async (invocation: CommandInvocation) => {
        invocations.push(invocation)
        return answers.shift() ?? { code: 0, stdout: '[]', stderr: '', failure: null }
      },
    } as unknown as CommandInvoker

    const processes = new WorktreeProcesses({ platform: 'win32', invoker, resolveRealPath: async (path) => path, selfPid: 999 })
    const result = await processes.stopInside(worktreeConst)

    expect(result).toEqual({
      kind: 'stopped',
      stopped: [
        { pid: 401, name: 'electron.exe', executablePath: `${worktreeConst}\\electron.exe` },
        { pid: 402, name: 'node.exe', executablePath: 'C:\\Program Files\\nodejs\\node.exe' },
      ],
    })
    expect(invocations).toHaveLength(3)
    expect(result.kind === 'stopped' ? WorktreeProcesses.stoppedLinesOf(result.stopped) : []).toEqual([
      'STOPPED: electron.exe (PID 401)',
      'STOPPED: node.exe (PID 402)',
    ])
  })

  it('returns refused with both stopped and refused processes when a kill fails, and unavailable when enumeration fails', async () => {
    const refusedInvoker = {
      run: (() => {
        const answers: CommandOutcome[] = [
          { code: 0, stdout: JSON.stringify([
            row({ pid: 501, name: 'electron.exe', executablePath: `${worktreeConst}\\electron.exe`, startedAt: 9_000 }),
            row({ pid: 502, name: 'helper.exe', executablePath: `${worktreeConst}\\helper.exe`, startedAt: 9_100 }),
          ]), stderr: '', failure: null },
          { code: 0, stdout: JSON.stringify({ stopped: [501], failures: [{ pid: 502, reason: 'Access is denied' }] }), stderr: '', failure: null },
        ]
        return async () => answers.shift()!
      })(),
    } as unknown as CommandInvoker

    const refused = await new WorktreeProcesses({ platform: 'win32', invoker: refusedInvoker, resolveRealPath: async (path) => path, selfPid: 999 })
      .stopInside(worktreeConst)
    expect(refused).toEqual({
      kind: 'refused',
      stopped: [{ pid: 501, name: 'electron.exe', executablePath: `${worktreeConst}\\electron.exe` }],
      refused: [{ pid: 502, name: 'helper.exe', reason: 'Access is denied' }],
    })

    const failedScanInvoker = {
      run: async () => ({ code: 1, stdout: '', stderr: 'WMI unavailable', failure: null }),
    } as unknown as CommandInvoker
    const unavailable = await new WorktreeProcesses({ platform: 'win32', invoker: failedScanInvoker, resolveRealPath: async (path) => path, selfPid: 999 })
      .stopInside(worktreeConst)
    expect(unavailable).toEqual({ kind: 'unavailable', reason: 'the process query failed: WMI unavailable' })
  })

  it('stops retrying and returns refused when a worktree process keeps respawning across bounded rounds', async () => {
    let calls = 0
    const invoker = {
      run: async (): Promise<CommandOutcome> => {
        calls += 1
        // Odd calls list a respawned process; even calls kill it.
        if (calls % 2 === 1) {
          const pid = 600 + calls
          return { code: 0, stdout: JSON.stringify([row({ pid, name: 'watchdog.exe', executablePath: `${worktreeConst}\\watchdog.exe`, startedAt: 10_000 + calls })]), stderr: '', failure: null }
        }
        return { code: 0, stdout: JSON.stringify({ stopped: [600 + calls - 1], failures: [] }), stderr: '', failure: null }
      },
    } as unknown as CommandInvoker

    const result = await new WorktreeProcesses({ platform: 'win32', invoker, resolveRealPath: async (path) => path, selfPid: 999 })
      .stopInside(worktreeConst)

    expect(result.kind).toBe('refused')
    if (result.kind === 'refused') {
      expect(result.stopped.map((item) => item.pid)).toEqual([601, 603])
      expect(result.refused).toEqual([{ pid: 605, name: 'watchdog.exe', reason: 'process kept running or restarted after stop' }])
    }
    expect(calls).toBe(5)
  })
})
