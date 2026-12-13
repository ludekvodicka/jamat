import { spawn } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { DriverRegister } from './driverRegister'

const grandparent = 'const { spawn } = require("node:child_process"); '
  + 'const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true }); '
  + 'process.stdout.write(String(child.pid) + " "); setInterval(() => {}, 1000)'

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function startTree(): Promise<{ pid: number; grandchild: number; spawnedAt: number }> {
  const spawnedAt = Date.now()
  const child = spawn(process.execPath, ['-e', grandparent], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true })
  child.unref()
  const grandchild = await new Promise<number>((resolve) => child.stdout.once('data', (chunk: Buffer) => resolve(Number(chunk.toString().trim()))))
  child.stdout.destroy()
  return { pid: child.pid!, grandchild, spawnedAt }
}

async function waitGone(pid: number): Promise<boolean> {
  for (let index = 0; index < 50 && alive(pid); index += 1) await new Promise((resolve) => setTimeout(resolve, 100))
  return !alive(pid)
}

describe('DriverRegister (native)', () => {
  it('kills a registered survivor with its grandchild and spares an entry born 10 s off', async () => {
    const killed = await startTree()
    const spared = await startTree()
    const file = join(mkdtempSync(join(tmpdir(), 'driver-register-')), 'drivers.json')
    writeFileSync(file, JSON.stringify([
      { taskId: 'gone', pid: killed.pid, spawnedAt: killed.spawnedAt },
      { taskId: 'reused', pid: spared.pid, spawnedAt: spared.spawnedAt - 10_000 },
    ]))
    try {
      expect(await new DriverRegister(file, () => undefined).sweep()).toBe(1)
      expect(await waitGone(killed.pid)).toBe(true)
      expect(await waitGone(killed.grandchild)).toBe(true)
      expect(alive(spared.pid)).toBe(true)
      expect(alive(spared.grandchild)).toBe(true)
    } finally {
      for (const pid of [killed.grandchild, killed.pid, spared.grandchild, spared.pid])
        try { process.kill(pid) } catch { /* gone */ }
    }
  }, 60_000)
})
