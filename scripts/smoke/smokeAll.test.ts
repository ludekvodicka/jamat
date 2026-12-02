import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'

import type { TestMap } from '../checks/test-affected'
import { SmokeAll, type SmokeCommand } from './smokeAll'

describe('scripts/smoke/smokeAll', () => {
  let scratch = ''
  before(async () => { scratch = await mkdtemp(join(tmpdir(), 'jamat-smoke-all-')) })
  after(async () => { await rm(scratch, { recursive: true, force: true }) })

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
    assert.deepEqual(rows.map((row) => [row.name, row.outcome]), [['smoke:pass', 'pass'], ['smoke:fail', 'fail'], ['smoke:hang', 'timeout']])
    const table = SmokeAll.table(rows)
    assert.match(table, /smoke:pass +\d+\.\d s {2}pass$/m)
    assert.match(table, /smoke:fail +\d+\.\d s {2}fail \(exit 3\)$/m)
    assert.match(table, /smoke:hang +\d+\.\d s {2}timeout$/m)
    assert.match(table, /1 of 3 smokes passed$/)
    const [rootPid, childPid] = JSON.parse(await readFile(pids, 'utf8')) as number[]
    for (let attempt = 0; attempt < 50 && (alive(rootPid) || alive(childPid)); attempt++) await delay(100)
    assert.deepEqual([alive(rootPid), alive(childPid)], [false, false])
  })

  it('--only selects exactly the named smokes and refuses an unknown one', () => {
    const map: TestMap = { ignore: [], runners: {}, smokes: {
      'smoke:terminal': { paths: [], timeoutSeconds: 1 },
      'smoke:session-manager': { paths: [], timeoutSeconds: 1 },
      'smoke:ui': { paths: [], timeoutSeconds: 1 },
    } }
    assert.deepEqual(SmokeAll.selected(map, ['smoke:ui', 'smoke:terminal']), ['smoke:terminal', 'smoke:ui'])
    assert.deepEqual(SmokeAll.selected(map, undefined), ['smoke:terminal', 'smoke:session-manager', 'smoke:ui'])
    assert.throws(() => SmokeAll.selected(map, ['smoke:nope']), /Unknown smoke: smoke:nope/)
  })
})
