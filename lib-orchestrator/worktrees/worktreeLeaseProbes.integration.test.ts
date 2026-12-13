import { spawn } from 'node:child_process'
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { WorktreeLease } from './worktreeLease'

const skipped = process.platform === 'win32' ? null : 'Windows only: these probes are PowerShell and CIM queries'
/** .NET ticks at the Unix epoch, and per millisecond. */
const epochTicksConst = 621_355_968_000_000_000n
const ticksPerMillisecondConst = 10_000n

describe.skipIf(skipped !== null)(`WorktreeLease process probes on real Windows${skipped === null ? '' : ` (skipped: ${skipped})`}`, () => {
  const cleanups: (() => void)[] = []

  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) cleanup()
  })

  it('reads the start time of this very process as its birth identity', async () => {
    const birth = await WorktreeLease['birth'](process.pid)
    expect(birth).toMatch(/^\d+$/)
    const startedAt = Number((BigInt(birth) - epochTicksConst) / ticksPerMillisecondConst)
    // The same moment Node measures from its own uptime; the two clocks agree to well inside a second.
    expect(Math.abs(startedAt - (Date.now() - process.uptime() * 1_000))).toBeLessThan(1_000)
    expect(await WorktreeLease['birth'](process.pid)).toBe(birth)
  })

  it('finds a running svn.exe by its PID through the real CIM query', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'jamat-lease-probe-'))
    // A loopback ping under the image name svn.exe: the query filters on that name and nothing else.
    const svn = join(directory, 'svn.exe')
    copyFileSync(join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'PING.EXE'), svn)
    const child = spawn(svn, ['-n', '60', '127.0.0.1'], { stdio: 'ignore', windowsHide: true })
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()))
    cleanups.push(() => rmSync(directory, { recursive: true, force: true }))
    try {
      await new Promise<void>((resolve, reject) => {
        child.once('spawn', () => resolve())
        child.once('error', reject)
      })
      expect(await WorktreeLease['machineSvnProcesses']()).toContain(child.pid)
    } finally {
      child.kill()
      await exited
    }
  })
})
