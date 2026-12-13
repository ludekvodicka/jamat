import { describe, expect, it } from 'vitest'

import { TestAll } from '../checks/test-all'
import { TestTimes } from './test-times'

describe('scripts/dev/test-times', () => {
  const root = 'Q:/repo'

  it('orders the files of a Vitest JSON report by duration', () => {
    const files = TestTimes.vitestFiles({
      testResults: [
        { name: 'Q:/repo/lib/a.test.ts', startTime: 1000, endTime: 1500, status: 'passed' },
        { name: 'Q:/repo/lib/b.test.ts', startTime: 1000, endTime: 9000, status: 'passed' },
        { name: 'Q:/repo/lib/c.test.ts', startTime: 1000, endTime: 3000, status: 'failed' },
      ],
    }, 'lib', root)
    const report = TestTimes.report('2026-12-01', [{ name: 'lib', milliseconds: 10_000, exitCode: 1, tests: files }], undefined)
    const rows = report.split('\n').filter((line) => line.startsWith('| lib/'))
    expect(rows).toStrictEqual([
      '| lib/b.test.ts | lib | pass | 8.0 |',
      '| lib/c.test.ts | lib | failed | 2.0 |',
      '| lib/a.test.ts | lib | pass | 0.5 |',
    ])
  })

  it('lists a failing runner with its time', () => {
    const report = TestTimes.report('2026-12-01', [
      { name: 'app-host', milliseconds: 21_000, exitCode: 0, tests: [] },
      { name: 'app-gateway', milliseconds: 4_250, exitCode: 1, tests: [] },
    ], undefined)
    expect(report).toMatch(/\| app-gateway \| failed \(1\) \| 4\.3 \| 0 \|/)
    expect(report).toMatch(/\| app-host \| pass \| 21\.0 \| 0 \|/)
    expect(report).toMatch(/Sequential total: 25\.3 s over 2 runners\./)
  })

  it('writes a report without rows for empty input', () => {
    expect(TestTimes.vitestFiles({}, 'lib', root)).toStrictEqual([])
    expect(TestTimes.nodeSuites('', 'scripts')).toStrictEqual([])
    const report = TestTimes.report('2026-12-01', [], [])
    expect(report).toMatch(/Sequential total: 0\.0 s over 0 runners\./)
    expect(report.split('\n').filter((line) => line.startsWith('| ') && !/^\| (Runner|File|Smoke) \|/.test(line))).toStrictEqual([])
    expect(report).toMatch(/## Smokes/)
  })

  it('reads top-level node:test durations from TAP and ignores nested ones', () => {
    const tap = [
      '# Subtest: outer', '    # Subtest: inner', '    ok 1 - inner', '      ---', '      duration_ms: 5.5', '      ...',
      'ok 1 - outer', '  ---', '  duration_ms: 120.4', '  ...',
      'not ok 2 - broken', '  ---', '  duration_ms: 30', '  ...',
    ].join('\r\n')
    expect(TestTimes.nodeSuites(tap, 'scripts')).toStrictEqual([
      { name: 'outer', passed: true, runner: 'scripts', milliseconds: 120 },
      { name: 'broken', passed: false, runner: 'scripts', milliseconds: 30 },
    ])
  })

  it('times the runners of the root test runner with a machine-readable reporter each', () => {
    const args = TestAll.runnersConst.map((runner) => [runner.name, TestTimes.reporterArgs(runner, 'out.json')] as const)
    expect(args.length).toBe(TestAll.runnersConst.length)
    expect(args.find(([name]) => name === 'app-host')?.[1]).toStrictEqual(['node_modules/vitest/vitest.mjs', 'run', '--reporter=json', '--outputFile=out.json'])
    expect(args.find(([name]) => name === 'scripts')?.[1]).toStrictEqual(['node_modules/vitest/vitest.mjs', 'run', '--reporter=json', '--outputFile=out.json'])
    for (const [name, runnerArgs] of args)
      expect(runnerArgs.includes('--reporter=json') || runnerArgs.includes('--test-reporter=tap'), name).toBeTruthy()
  })
})
