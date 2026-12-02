import { spawn } from 'node:child_process'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// cwd is relative to the repository root; args resolve against cwd, so the runner list holds no
// absolute path. Vitest runs under node, never bun, and loads test-tmpdir.mjs from its own config.
export type TestRunner = { name: string; cwd: string; kind: 'vitest' | 'node'; command: string; args: string[]; weight: 'heavy' | 'light' }
export type RunnerResult = { name: string; exitCode: number; milliseconds: number; output: string }

export class TestAll {
  static readonly concurrencyConst = 3

  static readonly runnersConst: readonly TestRunner[] = [
    TestAll.vitest('app-host', 'app-host'),
    TestAll.vitest('lib-orchestrator', 'lib-orchestrator', [], 'heavy'),
    TestAll.vitest('app-client-ui node', 'app-client-ui', ['--config', 'vitest.workspace.ts', '--project', 'node']),
    TestAll.vitest('app-client-ui web', 'app-client-ui', ['--config', 'vitest.workspace.ts', '--project', 'web']),
    TestAll.vitest('app-client-cli', 'app-client-cli'),
    TestAll.nodeTest('MiniWolService', 'MiniWolService', ['--import', '../scripts/checks/test-tmpdir.mjs', '--test', '*.test.mjs']),
    TestAll.nodeTest('scripts node', '.', ['--import', './scripts/checks/test-tmpdir.mjs', '--import', 'tsx', '--test',
      'app-codex/app/*.test.ts', 'app-launcher/app/*.test.ts', 'scripts/checks/test-all.test.ts', 'scripts/checks/test-affected.test.ts', 'scripts/dev/*.test.ts',
      'scripts/release/*.test.ts', 'scripts/setup/*.test.ts', 'scripts/smoke/*.test.ts']),
    TestAll.nodeTest('automation groups', '.', ['--import', './scripts/checks/test-tmpdir.mjs', '--test', 'scripts/checks/session-automation-groups.test.mjs']),
    TestAll.nodeTest('app-gateway', 'app-gateway', ['--import', '../scripts/checks/test-tmpdir.mjs', '--import', 'tsx', '--test', 'app/**/*.test.ts']),
    TestAll.vitest('app-orchestrator', 'app-orchestrator'),
  ]

  static async run(runners: readonly TestRunner[], concurrency: number, root: string, onDone?: (result: RunnerResult) => void): Promise<RunnerResult[]> {
    const queue = runners.map((runner, index) => ({ runner, index }))
      .sort((a, b) => TestAll.rank(a.runner) - TestAll.rank(b.runner) || a.index - b.index)
    const results: RunnerResult[] = []
    await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
      for (let next = queue.shift(); next; next = queue.shift()) {
        const result = await TestAll.spawnBuffered(next.runner, root)
        results[next.index] = result
        onDone?.(result)
      }
    }))
    return results
  }

  // Three Vitest runners with one worker per core each starve each other until cases hit their 30 s
  // timeout; with these shares the heavy runner and two light ones together use the core count.
  static shared(runner: TestRunner): TestRunner {
    if (runner.kind === 'node') return runner
    if (runner.kind === 'vitest') return { ...runner, args: [...runner.args, `--maxWorkers=${TestAll.workerShare(runner)}`] }
    throw new Error(`Unknown runner kind: ${String(runner.kind)}`)
  }

  private static workerShare(runner: TestRunner): string {
    if (runner.weight === 'heavy') return '50%'
    if (runner.weight === 'light') return '25%'
    throw new Error(`Unknown runner weight: ${String(runner.weight)}`)
  }

  static report(results: readonly RunnerResult[]): { text: string; exitCode: number } {
    const failed = results.filter((result) => result.exitCode !== 0)
    const width = Math.max(0, ...results.map((result) => result.name.length))
    const lines = failed.flatMap((result) => [`===== ${result.name} output (exit ${result.exitCode}) =====`, result.output.trimEnd(), ''])
    const counts = results.map((result) => TestAll.counts(result.output))
    lines.push(...results.map((result, index) =>
      `[test-all] ${result.name.padEnd(width)}  ${(result.milliseconds / 1000).toFixed(1).padStart(6)} s  ${result.exitCode === 0 ? 'pass' : `FAILED (exit ${result.exitCode})`}` +
      `  ${counts[index].passed} passed${counts[index].failed > 0 ? `, ${counts[index].failed} failed` : ''}`))
    const passed = counts.reduce((sum, count) => sum + count.passed, 0), failedTests = counts.reduce((sum, count) => sum + count.failed, 0)
    lines.push(`[test-all] ${passed} tests passed, ${failedTests} failed`)
    lines.push(`[test-all] ${results.length - failed.length} of ${results.length} runners passed`)
    return { text: lines.join('\n'), exitCode: failed.length > 0 ? 1 : 0 }
  }

  // The summary lines of Vitest ("Tests  2 failed | 6104 passed (6106)") and of node:test ("ℹ pass 27").
  static counts(output: string): { passed: number; failed: number } {
    const vitest = [...output.matchAll(/^\s*Tests\s+(.*)\(\d+\)\s*$/gm)].map((match) => match[1])
    const number = (pattern: RegExp, text: string) => Number(pattern.exec(text)?.[1] ?? 0)
    const nodePassed = [...output.matchAll(/^ℹ pass (\d+)$/gm)], nodeFailed = [...output.matchAll(/^ℹ fail (\d+)$/gm)]
    return {
      passed: vitest.reduce((sum, line) => sum + number(/(\d+) passed/, line), 0) + nodePassed.reduce((sum, match) => sum + Number(match[1]), 0),
      failed: vitest.reduce((sum, line) => sum + number(/(\d+) failed/, line), 0) + nodeFailed.reduce((sum, match) => sum + Number(match[1]), 0),
    }
  }

  static spawnBuffered(runner: TestRunner, root: string): Promise<RunnerResult> {
    const started = performance.now()
    return new Promise((accept) => {
      const chunks: Buffer[] = []
      const finish = (exitCode: number, extra = '') =>
        accept({ name: runner.name, exitCode, milliseconds: performance.now() - started, output: Buffer.concat(chunks).toString('utf8') + extra })
      const child = spawn(runner.command, runner.args, { cwd: resolve(root, runner.cwd), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
      child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk))
      child.stderr.on('data', (chunk: Buffer) => chunks.push(chunk))
      child.once('error', (error) => finish(127, `\n${runner.command}: ${error.message}`))
      child.once('close', (code, signal) => finish(code ?? 1, signal ? `\nkilled by ${signal}` : ''))
    })
  }

  private static vitest(name: string, cwd: string, extra: string[] = [], weight: TestRunner['weight'] = 'light'): TestRunner {
    return { name, cwd, kind: 'vitest', command: 'node', args: ['node_modules/vitest/vitest.mjs', 'run', ...extra], weight }
  }

  private static nodeTest(name: string, cwd: string, args: string[]): TestRunner {
    return { name, cwd, kind: 'node', command: 'node', args, weight: 'light' }
  }

  private static rank(runner: TestRunner): number {
    if (runner.weight === 'heavy') return 0
    if (runner.weight === 'light') return 1
    throw new Error(`Unknown runner weight: ${String(runner.weight)}`)
  }
}

async function run(): Promise<void> {
  if (process.argv.length > 2) throw new Error('Usage: test-all.ts')
  const root = resolve(import.meta.dirname, '..', '..')
  const started = performance.now()
  console.log(`[test-all] ${TestAll.runnersConst.length} runners, at most ${TestAll.concurrencyConst} at a time`)
  const results = await TestAll.run(TestAll.runnersConst.map(TestAll.shared), TestAll.concurrencyConst, root, (result) =>
    console.log(`[test-all] done ${result.name}: ${result.exitCode === 0 ? 'pass' : 'FAILED'}, ${(result.milliseconds / 1000).toFixed(1)} s`))
  const { text, exitCode } = TestAll.report(results)
  console.log(`\n${text}\n[test-all] wall time ${((performance.now() - started) / 1000).toFixed(1)} s`)
  process.exitCode = exitCode
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  void run().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  })
