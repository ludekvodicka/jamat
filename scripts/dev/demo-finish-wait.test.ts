import { describe, expect, it } from 'vitest'

import { DemoFinishWait, type DemoProcess } from './demo-finish-wait'

function row(partial: Partial<DemoProcess> & Pick<DemoProcess, 'pid' | 'parent' | 'name' | 'startedAt'>): DemoProcess {
  return { commandLine: '', ...partial }
}

describe('scripts/dev/demo-finish-wait', () => {
  const root = 'D:\\Temp\\System\\jamat-demo-finish-wait'

  it('matches command lines that name the demo root across slash styles and ignores sibling prefixes', () => {
    expect(DemoFinishWait.commandLineNamesRoot(`"Q:\\repo\\electron.exe" "${root}" --remote-debugging-port=9222`, root)).toBe(true)
    expect(DemoFinishWait.commandLineNamesRoot(`node.exe app-host/start.ts --config-dir ${root}\\demo\\config`, root)).toBe(true)
    expect(DemoFinishWait.commandLineNamesRoot(`node.exe --config-dir=d:/temp/system/jamat-demo-finish-wait/demo/config`, root)).toBe(true)
    expect(DemoFinishWait.commandLineNamesRoot(`cmd.exe /c "${root}\\agents\\claude.cmd" --prompt demo`, root)).toBe(true)
    expect(DemoFinishWait.commandLineNamesRoot(`electron.exe ${root}-2 --remote-debugging-port=9222`, root)).toBe(false)
    expect(DemoFinishWait.commandLineNamesRoot(`electron.exe ${root}.bak`, root)).toBe(false)
    expect(DemoFinishWait.commandLineNamesRoot(`node.exe ${root}-2 && node.exe ${root}\\agents\\stand-in-claude.cjs`, root)).toBe(true)
  })

  it('selects Electron, orphan Hosts, stand-in agents, cmd wrappers and their descendants while excluding the caller chain', () => {
    const rows: DemoProcess[] = [
      row({ pid: 10, parent: 1, name: 'pwsh.exe', startedAt: 100, commandLine: `pwsh.exe -Command "pnpm dev:demo-finish-wait stop --root ${root}"` }),
      row({ pid: 20, parent: 10, name: 'pnpm.exe', startedAt: 110, commandLine: `pnpm dev:demo-finish-wait stop --root ${root}` }),
      row({ pid: 30, parent: 20, name: 'node.exe', startedAt: 120, commandLine: `node demo-finish-wait.ts stop --root ${root}` }),
      row({ pid: 40, parent: 30, name: 'powershell.exe', startedAt: 130, commandLine: `powershell.exe -Command "Get-CimInstance ... ${root}"` }),
      // Unrelated sibling process under the same shell
      row({ pid: 50, parent: 10, name: 'node.exe', startedAt: 105, commandLine: 'node other-script.js' }),
      // Electron main + renderer/GPU children without root in commandLine
      row({ pid: 100, parent: 99, name: 'electron.exe', startedAt: 200, commandLine: `electron.exe "${root}" --remote-debugging-port=9222` }),
      row({ pid: 101, parent: 100, name: 'electron.exe', startedAt: 210, commandLine: 'electron.exe --type=gpu-process' }),
      row({ pid: 102, parent: 100, name: 'electron.exe', startedAt: 220, commandLine: 'electron.exe --type=utility' }),
      // Orphan Host from an earlier run whose descriptor is gone, plus its conhost, cmd wrapper and stand-in agent
      row({ pid: 200, parent: 1, name: 'node.exe', startedAt: 150, commandLine: `node.exe app-host/start.ts --config-dir ${root}\\demo\\config` }),
      row({ pid: 201, parent: 200, name: 'conhost.exe', startedAt: 160, commandLine: 'conhost.exe --headless' }),
      row({ pid: 202, parent: 200, name: 'cmd.exe', startedAt: 165, commandLine: `cmd.exe /c "${root}\\agents\\claude.cmd"` }),
      row({ pid: 203, parent: 202, name: 'node.exe', startedAt: 170, commandLine: `node.exe "${root}\\agents\\stand-in-claude.cjs"` }),
      // PID-reuse guard: older process whose parent PID happened to match 200 must not be claimed
      row({ pid: 299, parent: 200, name: 'unrelated.exe', startedAt: 140, commandLine: 'unrelated.exe' }),
      // Known owner verified by birth time vs reused PID with wrong birth time
      row({ pid: 300, parent: 1, name: 'node.exe', startedAt: 500, commandLine: 'node.exe detached-host' }),
      row({ pid: 301, parent: 1, name: 'notepad.exe', startedAt: 900, commandLine: 'notepad.exe' }),
    ]

    const selected = DemoFinishWait.selectRootProcesses(rows, [root], 30, [
      { pid: 300, startedAt: 500 },
      { pid: 301, startedAt: 400 },
    ])

    expect(selected.map((item) => item.pid)).toStrictEqual([100, 200, 202, 203, 300, 101, 102, 201])
  })

  it('stops matched processes with birth checks, retries until verified empty, and reports every stopped process', async () => {
    const electron = row({ pid: 100, parent: 1, name: 'electron.exe', startedAt: 200, commandLine: `electron.exe ${root}` })
    const host = row({ pid: 200, parent: 1, name: 'node.exe', startedAt: 150, commandLine: `node.exe --config-dir ${root}\\demo\\config` })
    const agent = row({ pid: 203, parent: 200, name: 'node.exe', startedAt: 170, commandLine: `node.exe ${root}\\agents\\stand-in-claude.cjs` })
    const snapshots: DemoProcess[][] = [
      [electron, host],
      [agent],
      [],
    ]
    const stopCalls: Array<Array<{ pid: number; startedAt: number }>> = []

    const stopped = await DemoFinishWait.stopRootProcesses([root], 30, [], [electron, host], {
      snapshot: async () => snapshots.shift() ?? [],
      stopPids: async (targets) => { stopCalls.push([...targets]) },
      delay: async () => {},
    })

    // Reversed for TerminalDescendants.stop so parents are stopped first.
    expect(stopCalls).toStrictEqual([
      [{ pid: 200, startedAt: 150 }, { pid: 100, startedAt: 200 }],
      [{ pid: 203, startedAt: 170 }],
    ])
    expect(stopped.map((item) => item.pid)).toStrictEqual([100, 200, 203])
    expect(DemoFinishWait.formatStopped(stopped)).toStrictEqual([
      'Stopped 3 demo processes:',
      `  PID 100 (electron.exe) electron.exe ${root}`,
      `  PID 200 (node.exe) node.exe --config-dir ${root}\\demo\\config`,
      `  PID 203 (node.exe) node.exe ${root}\\agents\\stand-in-claude.cjs`,
    ])
  })

  it('refuses to proceed when a process still remains after stop retries', async () => {
    const survivor = row({ pid: 200, parent: 1, name: 'node.exe', startedAt: 150, commandLine: `node.exe --config-dir ${root}\\demo\\config` })

    await expect(DemoFinishWait.stopRootProcesses([root], 30, [], [survivor], {
      snapshot: async () => [survivor],
      stopPids: async () => { throw new Error('Access denied') },
      delay: async () => {},
    })).rejects.toThrow(/Demo processes still remain after stop: PID 200 \(node\.exe\).*Access denied/)
  })

  it('formats the stop command, start refusal and ready message for default and custom roots', () => {
    const custom = 'D:\\Temp\\custom-demo'
    expect(DemoFinishWait.stopCommand(root, root)).toBe('pnpm dev:demo-finish-wait stop')
    expect(DemoFinishWait.stopCommand(custom, root)).toBe(`pnpm dev:demo-finish-wait stop --root "${custom}"`)

    const orphan = row({ pid: 412, parent: 1, name: 'node.exe', startedAt: 100, commandLine: `node.exe --config-dir ${root}\\demo\\config` })
    expect(DemoFinishWait.startRefusalMessage(root, [orphan], root))
      .toBe(`Processes still reference ${root}: PID 412 (node.exe). Run: pnpm dev:demo-finish-wait stop`)
    expect(DemoFinishWait.startRefusalMessage(custom, [], root))
      .toBe(`A demo already runs in ${custom}. Run: pnpm dev:demo-finish-wait stop --root "${custom}"`)

    const ready = DemoFinishWait.readyMessage(root, root)
    expect(ready).toContain('pnpm dev:demo-finish-wait stop')
    expect(ready).toContain('worktree Finish cannot remove the worktree')
  })
})
