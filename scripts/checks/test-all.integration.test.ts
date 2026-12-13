import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { TestAll, type TestRunner } from './test-all'

describe('scripts/checks/test-all', () => {
  let scratch = ''
  beforeAll(async () => { scratch = await mkdtemp(join(tmpdir(), 'jamat-test-all-')) })
  afterAll(async () => { await rm(scratch, { recursive: true, force: true }) })

  const fake = (name: string, script: string, weight: TestRunner['weight'] = 'light'): TestRunner =>
    ({ name, cwd: '.', kind: 'node', command: process.execPath, args: ['-e', script], weight })

  it('reports every runner, prints a failing runner in full and exits 1', async () => {
    const results = await TestAll.run([
      fake('first', 'process.exit(0)'),
      fake('broken', 'console.log("boom line one"); console.error("boom line two"); process.exit(3)'),
      fake('third', 'process.exit(0)'),
    ], 3, scratch)
    const { text, exitCode } = TestAll.report(results)
    expect(exitCode).toBe(1)
    expect(results.map((result) => [result.name, result.exitCode])).toStrictEqual([['first', 0], ['broken', 3], ['third', 0]])
    expect(text).toMatch(/===== broken output \(exit 3\) =====\nboom line one\n(.*\n)?boom line two/)
    const runnerLines = text.split('\n').filter((line) => /^\[test-all\] \S+ +\d+\.\d s {2}/.test(line))
    expect(runnerLines.map((line) => line.split(/\s+/)[1])).toStrictEqual(['first', 'broken', 'third'])
    expect(text).toMatch(/broken .* FAILED \(exit 3\)/)
    expect(text).toMatch(/2 of 3 runners passed$/)
    expect(text).not.toMatch(/===== (first|third) output/)
  })

  it('starts a heavy runner first when concurrency is 1', async () => {
    const order = join(scratch, 'order.txt')
    const record = (name: string) => `require("node:fs").appendFileSync(${JSON.stringify(order)}, "${name}\\n")`
    const results = await TestAll.run([fake('a', record('a')), fake('b', record('b'), 'heavy'), fake('c', record('c'))], 1, scratch)
    expect(results.map((result) => result.exitCode)).toStrictEqual([0, 0, 0])
    expect((await readFile(order, 'utf8')).trim().split('\n')).toStrictEqual(['b', 'a', 'c'])
  })

  it('never has more than three runners alive with concurrency 3 and five runners', async () => {
    const alive = join(scratch, 'alive')
    const script = (name: string) => [
      'const fs = require("node:fs"), path = require("node:path")',
      `const dir = ${JSON.stringify(alive)}, own = path.join(dir, "${name}")`,
      'fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(own, "")',
      'const count = fs.readdirSync(dir).length',
      'setTimeout(() => { fs.unlinkSync(own); console.log("alive " + count) }, 1000)',
    ].join('; ')
    const results = await TestAll.run(['r1', 'r2', 'r3', 'r4', 'r5'].map((name) => fake(name, script(name))), 3, scratch)
    expect(results.map((result) => result.exitCode)).toStrictEqual([0, 0, 0, 0, 0])
    const counts = results.map((result) => Number(/alive (\d+)/.exec(result.output)?.[1]))
    expect(Math.max(...counts)).toBe(3)
  })

  it('reports a runner whose command is missing as failed', async () => {
    const missing: TestRunner = { name: 'missing', cwd: '.', kind: 'node', command: 'jamat-test-all-no-such-command', args: [], weight: 'light' }
    const results = await TestAll.run([missing, fake('fine', 'process.exit(0)')], 2, scratch)
    const { text, exitCode } = TestAll.report(results)
    expect(exitCode).toBe(1)
    expect(results[0].exitCode).toBe(127)
    expect(results[0].output).toMatch(/jamat-test-all-no-such-command: .*ENOENT/)
    expect(results[1].exitCode).toBe(0)
    expect(text).toMatch(/missing .* FAILED \(exit 127\)/)
  })

  it('lists every Vitest runner of the repository, lib-orchestrator heavy', () => {
    expect(TestAll.runnersConst.map((runner) => runner.name)).toStrictEqual([
      'app-host', 'lib-orchestrator', 'app-client-ui node', 'app-client-ui web', 'app-client-cli', 'MiniWolService',
      'app-codex', 'app-launcher', 'app-mcp', 'scripts', 'app-gateway', 'app-orchestrator',
    ])
    expect(TestAll.runnersConst.filter((runner) => runner.weight === 'heavy').map((runner) => runner.name)).toStrictEqual(['lib-orchestrator'])
    expect(TestAll.runnersConst.every((candidate) => candidate.kind === 'vitest')).toBe(true)
  })

  it('gives the heavy Vitest runner half the workers, each light one a quarter, and leaves node runners alone', () => {
    const shares = Object.fromEntries(TestAll.runnersConst.map((runner) => [runner.name, TestAll.shared(runner).args.slice(runner.args.length)]))
    expect(shares['lib-orchestrator']).toStrictEqual(['--maxWorkers=50%'])
    expect(shares['app-client-ui web']).toStrictEqual(['--maxWorkers=25%'])
    expect(shares['app-gateway']).toStrictEqual(['--maxWorkers=25%'])
    expect(TestAll.shared(fake('node-only', 'process.exit(0)')).args).toStrictEqual(['-e', 'process.exit(0)'])
    for (const runner of TestAll.runnersConst.filter((candidate) => candidate.kind === 'vitest'))
      expect(runner.args.filter((arg) => arg.startsWith('--maxWorkers')), runner.name).toStrictEqual([])
  })
  it('reads the test counts of Vitest and node:test summaries', () => {
    expect(TestAll.counts('\n      Tests  6106 passed | 3 skipped (6109)\n')).toStrictEqual({ passed: 6106, failed: 0 })
    expect(TestAll.counts('      Tests  2 failed | 650 passed (652)\r\n')).toStrictEqual({ passed: 650, failed: 2 })
    expect(TestAll.counts('ℹ tests 28\r\nℹ pass 27\r\nℹ fail 1\r\n')).toStrictEqual({ passed: 27, failed: 1 })
    expect(TestAll.counts('no summary')).toStrictEqual({ passed: 0, failed: 0 })
    const { text } = TestAll.report([
      { name: 'lib', exitCode: 0, milliseconds: 1000, output: '      Tests  10 passed (10)' },
      { name: 'node', exitCode: 1, milliseconds: 1000, output: 'ℹ pass 4\nℹ fail 1' },
    ])
    expect(text).toMatch(/lib .* pass {2}10 passed$/m)
    expect(text).toMatch(/node .* FAILED \(exit 1\) {2}4 passed, 1 failed$/m)
    expect(text).toMatch(/^\[test-all\] 14 tests passed, 1 failed$/m)
  })
})
