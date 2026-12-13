import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { setTimeout as delay } from 'node:timers/promises'

import { SmokeAll, type SmokeCommand, type SmokeMap } from './smokeAll'

describe('scripts/smoke/smokeAll', () => {
  let scratch = ''
  beforeAll(async () => { scratch = await mkdtemp(join(tmpdir(), 'jamat-smoke-all-')) })
  afterAll(async () => { await rm(scratch, { recursive: true, force: true }) })

  const fake = (name: string, script: string): SmokeCommand => ({ name, command: process.execPath, args: ['-e', script], shell: false })
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0)
      return true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false
      throw error
    }
  }

  it('reports pass, fail and timeout, and the hung smoke leaves no process behind', async () => {
    const pids = join(scratch, 'pids.json')
    const hang = [
      'const { spawn } = require("node:child_process")',
      'const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" })',
      `require("node:fs").writeFileSync(${JSON.stringify(pids)}, JSON.stringify([process.pid, child.pid]))`,
      'setInterval(() => {}, 1000)',
    ].join('; ')
    const rows = [
      await SmokeAll.runWithTimeout(fake('smoke:pass', 'process.exit(0)'), 20_000, scratch),
      await SmokeAll.runWithTimeout(fake('smoke:fail', 'process.exit(3)'), 20_000, scratch),
      await SmokeAll.runWithTimeout(fake('smoke:hang', hang), 5_000, scratch),
    ]
    expect(rows.map((row) => [row.name, row.outcome])).toStrictEqual([['smoke:pass', 'pass'], ['smoke:fail', 'fail'], ['smoke:hang', 'timeout']])
    const table = SmokeAll.table(rows)
    expect(table).toMatch(/smoke:pass +\d+\.\d s {2}pass$/m)
    expect(table).toMatch(/smoke:fail +\d+\.\d s {2}fail \(exit 3\)$/m)
    expect(table).toMatch(/smoke:hang +\d+\.\d s {2}timeout$/m)
    expect(table).toMatch(/1 of 3 smokes passed$/)
    const [rootPid, childPid] = JSON.parse(await readFile(pids, 'utf8')) as number[]
    for (let attempt = 0; attempt < 50 && (alive(rootPid) || alive(childPid)); attempt++) await delay(100)
    expect([alive(rootPid), alive(childPid)]).toStrictEqual([false, false])
  })

  it('--only selects exactly the named smokes and refuses an unknown one', () => {
    const map: SmokeMap = { smokes: {
      'smoke:terminal': { timeoutSeconds: 1 },
      'smoke:session-manager': { timeoutSeconds: 1 },
      'smoke:ui': { timeoutSeconds: 1 },
    } }
    expect(SmokeAll.selected(map, ['smoke:ui', 'smoke:terminal'])).toStrictEqual(['smoke:terminal', 'smoke:ui'])
    expect(SmokeAll.selected(map, undefined)).toStrictEqual(['smoke:terminal', 'smoke:session-manager', 'smoke:ui'])
    expect(() => SmokeAll.selected(map, ['smoke:nope'])).toThrow(/Unknown smoke: smoke:nope/)
  })

  it('loads the smaller smoke map and refuses an entry without timeoutSeconds', async () => {
    const repoMap = await SmokeAll.loadMap(resolve(import.meta.dirname, '..', '..'))
    expect(Object.keys(repoMap.smokes)).toContain('smoke:terminal')
    expect(repoMap.smokes['smoke:terminal']?.timeoutSeconds).toBeGreaterThan(0)

    const validRoot = join(scratch, 'valid-map')
    await mkdir(join(validRoot, 'configs'), { recursive: true })
    await writeFile(join(validRoot, SmokeAll.mapPathConst), JSON.stringify({
      smokes: { 'smoke:terminal': { timeoutSeconds: 120 } },
    }))
    expect(await SmokeAll.loadMap(validRoot)).toStrictEqual({
      smokes: { 'smoke:terminal': { timeoutSeconds: 120 } },
    })

    const missingTimeoutRoot = join(scratch, 'missing-timeout')
    await mkdir(join(missingTimeoutRoot, 'configs'), { recursive: true })
    await writeFile(join(missingTimeoutRoot, SmokeAll.mapPathConst), JSON.stringify({
      smokes: { 'smoke:terminal': {} },
    }))
    await expect(SmokeAll.loadMap(missingTimeoutRoot)).rejects.toThrow(/smoke smoke:terminal needs \{ timeoutSeconds \}/)

    const zeroTimeoutRoot = join(scratch, 'zero-timeout')
    await mkdir(join(zeroTimeoutRoot, 'configs'), { recursive: true })
    await writeFile(join(zeroTimeoutRoot, SmokeAll.mapPathConst), JSON.stringify({
      smokes: { 'smoke:terminal': { timeoutSeconds: 0 } },
    }))
    await expect(SmokeAll.loadMap(zeroTimeoutRoot)).rejects.toThrow(/smoke smoke:terminal needs \{ timeoutSeconds \}/)
  })
})
