import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'

import { TestAll, type TestRunner } from './test-all'

describe('scripts/checks/test-all', () => {
  let scratch = ''
  before(async () => { scratch = await mkdtemp(join(tmpdir(), 'jamat-test-all-')) })
  after(async () => { await rm(scratch, { recursive: true, force: true }) })

  const fake = (name: string, script: string, weight: TestRunner['weight'] = 'light'): TestRunner =>
    ({ name, cwd: '.', kind: 'node', command: process.execPath, args: ['-e', script], weight })

  it('reports every runner, prints a failing runner in full and exits 1', async () => {
    const results = await TestAll.run([
      fake('first', 'process.exit(0)'),
      fake('broken', 'console.log("boom line one"); console.error("boom line two"); process.exit(3)'),
      fake('third', 'process.exit(0)'),
    ], 3, scratch)
    const { text, exitCode } = TestAll.report(results)
    assert.equal(exitCode, 1)
    assert.deepEqual(results.map((result) => [result.name, result.exitCode]), [['first', 0], ['broken', 3], ['third', 0]])
    assert.match(text, /===== broken output \(exit 3\) =====\nboom line one\n(.*\n)?boom line two/)
    const runnerLines = text.split('\n').filter((line) => /^\[test-all\] \S+ +\d+\.\d s {2}/.test(line))
    assert.deepEqual(runnerLines.map((line) => line.split(/\s+/)[1]), ['first', 'broken', 'third'])
    assert.match(text, /broken .* FAILED \(exit 3\)/)
    assert.match(text, /2 of 3 runners passed$/)
    assert.doesNotMatch(text, /===== (first|third) output/)
  })

  it('starts a heavy runner first when concurrency is 1', async () => {
    const order = join(scratch, 'order.txt')
    const record = (name: string) => `require("node:fs").appendFileSync(${JSON.stringify(order)}, "${name}\\n")`
    const results = await TestAll.run([fake('a', record('a')), fake('b', record('b'), 'heavy'), fake('c', record('c'))], 1, scratch)
    assert.deepEqual(results.map((result) => result.exitCode), [0, 0, 0])
    assert.deepEqual((await readFile(order, 'utf8')).trim().split('\n'), ['b', 'a', 'c'])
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
    assert.deepEqual(results.map((result) => result.exitCode), [0, 0, 0, 0, 0])
    const counts = results.map((result) => Number(/alive (\d+)/.exec(result.output)?.[1]))
    assert.equal(Math.max(...counts), 3)
  })

  it('reports a runner whose command is missing as failed', async () => {
    const missing: TestRunner = { name: 'missing', cwd: '.', kind: 'node', command: 'jamat-test-all-no-such-command', args: [], weight: 'light' }
    const results = await TestAll.run([missing, fake('fine', 'process.exit(0)')], 2, scratch)
    const { text, exitCode } = TestAll.report(results)
    assert.equal(exitCode, 1)
    assert.equal(results[0].exitCode, 127)
    assert.match(results[0].output, /jamat-test-all-no-such-command: .*ENOENT/)
    assert.equal(results[1].exitCode, 0)
    assert.match(text, /missing .* FAILED \(exit 127\)/)
  })

  it('lists exactly the runners of the former root test chain, lib-orchestrator heavy', () => {
    assert.deepEqual(TestAll.runnersConst.map((runner) => runner.name), [
      'app-host', 'lib-orchestrator', 'app-client-ui node', 'app-client-ui web', 'app-client-cli', 'MiniWolService',
      'scripts node', 'automation groups', 'app-gateway', 'app-orchestrator',
    ])
    assert.deepEqual(TestAll.runnersConst.filter((runner) => runner.weight === 'heavy').map((runner) => runner.name), ['lib-orchestrator'])
    for (const runner of TestAll.runnersConst.filter((candidate) => candidate.kind === 'node'))
      assert.match(runner.args.slice(0, 2).join(' '), /^--import \.{1,2}\/scripts\/checks\/test-tmpdir\.mjs$/, runner.name)
  })

  it('gives the heavy Vitest runner half the workers, each light one a quarter, and leaves node:test runners alone', () => {
    const shares = Object.fromEntries(TestAll.runnersConst.map((runner) => [runner.name, TestAll.shared(runner).args.slice(runner.args.length)]))
    assert.deepEqual(shares['lib-orchestrator'], ['--maxWorkers=50%'])
    assert.deepEqual(shares['app-client-ui web'], ['--maxWorkers=25%'])
    assert.deepEqual(shares['app-gateway'], [])
    for (const runner of TestAll.runnersConst.filter((candidate) => candidate.kind === 'vitest'))
      assert.deepEqual(runner.args.filter((arg) => arg.startsWith('--maxWorkers')), [], runner.name)
  })
  it('reads the test counts of Vitest and node:test summaries', () => {
    assert.deepEqual(TestAll.counts('\n      Tests  6106 passed | 3 skipped (6109)\n'), { passed: 6106, failed: 0 })
    assert.deepEqual(TestAll.counts('      Tests  2 failed | 650 passed (652)\r\n'), { passed: 650, failed: 2 })
    assert.deepEqual(TestAll.counts('ℹ tests 28\r\nℹ pass 27\r\nℹ fail 1\r\n'), { passed: 27, failed: 1 })
    assert.deepEqual(TestAll.counts('no summary'), { passed: 0, failed: 0 })
    const { text } = TestAll.report([
      { name: 'lib', exitCode: 0, milliseconds: 1000, output: '      Tests  10 passed (10)' },
      { name: 'node', exitCode: 1, milliseconds: 1000, output: 'ℹ pass 4\nℹ fail 1' },
    ])
    assert.match(text, /lib .* pass {2}10 passed$/m)
    assert.match(text, /node .* FAILED \(exit 1\) {2}4 passed, 1 failed$/m)
    assert.match(text, /^\[test-all\] 14 tests passed, 1 failed$/m)
  })
})
