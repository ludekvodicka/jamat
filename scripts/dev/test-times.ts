import '../checks/test-tmpdir.mjs'
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { TestAll, type TestRunner } from '../checks/test-all'

export type TestTime = { name: string; runner: string; milliseconds: number; passed: boolean }
export type RunnerTime = { name: string; milliseconds: number; exitCode: number; tests: TestTime[] }
export type SmokeTime = { name: string; milliseconds: number; exitCode: number }

type VitestJson = { testResults?: { name: string; startTime: number; endTime: number; status: string }[] }

export class TestTimes {
  static readonly slowestConst = 20

  static vitestFiles(json: VitestJson, runner: string, root: string): TestTime[] {
    return (json.testResults ?? []).map((file) => ({
      name: relative(root, file.name).replaceAll('\\', '/'),
      runner,
      milliseconds: Math.round(file.endTime - file.startTime),
      passed: file.status === 'passed',
    }))
  }

  static nodeSuites(tap: string, runner: string): TestTime[] {
    const tests: TestTime[] = []
    let current: { name: string; passed: boolean } | undefined
    for (const line of tap.split(/\r?\n/)) {
      const result = /^(not )?ok \d+ - (.*)$/.exec(line)
      if (result) current = { name: result[2], passed: !result[1] }
      const duration = /^ {2}duration_ms: ([\d.]+)$/.exec(line)
      if (duration && current) {
        tests.push({ ...current, runner, milliseconds: Math.round(Number(duration[1])) })
        current = undefined
      }
    }
    return tests
  }

  static report(date: string, runners: readonly RunnerTime[], smokes: readonly SmokeTime[] | undefined): string {
    const seconds = (milliseconds: number) => (milliseconds / 1000).toFixed(1)
    const total = runners.reduce((sum, runner) => sum + runner.milliseconds, 0)
    const slowest = runners.flatMap((runner) => runner.tests)
      .sort((a, b) => b.milliseconds - a.milliseconds || a.name.localeCompare(b.name))
      .slice(0, TestTimes.slowestConst)
    const lines = [
      `# Test times ${date}`, '',
      `Sequential total: ${seconds(total)} s over ${runners.length} runners.`, '',
      '## Runners', '',
      '| Runner | Result | Seconds | Tests |', '|---|---|---:|---:|',
      ...runners.map((runner) => `| ${runner.name} | ${runner.exitCode === 0 ? 'pass' : `failed (${runner.exitCode})`} | ${seconds(runner.milliseconds)} | ${runner.tests.length} |`),
      '', `## Slowest ${TestTimes.slowestConst} test files`, '',
      'Vitest rows are files; node:test rows are top-level tests.', '',
      '| File | Runner | Result | Seconds |', '|---|---|---|---:|',
      ...slowest.map((test) => `| ${test.name.replaceAll('|', '\\|')} | ${test.runner} | ${test.passed ? 'pass' : 'failed'} | ${seconds(test.milliseconds)} |`),
    ]
    if (smokes)
      lines.push('', '## Smokes', '', '| Smoke | Result | Seconds |', '|---|---|---:|',
        ...smokes.map((smoke) => `| ${smoke.name} | ${smoke.exitCode === 0 ? 'pass' : `failed (${smoke.exitCode})`} | ${seconds(smoke.milliseconds)} |`))
    return lines.join('\n') + '\n'
  }

  static reporterArgs(runner: TestRunner, jsonFile: string): string[] {
    if (runner.kind === 'vitest') return [...runner.args, '--reporter=json', `--outputFile=${jsonFile}`]
    if (runner.kind === 'node') {
      const test = runner.args.indexOf('--test') + 1
      return [...runner.args.slice(0, test), '--test-reporter=tap', ...runner.args.slice(test)]
    }
    throw new Error(`Unknown runner kind: ${String(runner.kind)}`)
  }

  static async timeRunner(runner: TestRunner, root: string, scratch: string): Promise<RunnerTime> {
    const jsonFile = join(scratch, `${runner.name.replaceAll(' ', '-')}.json`)
    const { exitCode, output, milliseconds } = await TestTimes.execute(runner.command, TestTimes.reporterArgs(runner, jsonFile), resolve(root, runner.cwd), false)
    if (exitCode !== 0) console.error(output.split(/\r?\n/).slice(-40).join('\n'))
    if (runner.kind === 'node') return { name: runner.name, milliseconds, exitCode, tests: TestTimes.nodeSuites(output, runner.name) }
    const json = await readFile(jsonFile, 'utf8').then((text) => JSON.parse(text) as VitestJson, () => ({}))
    return { name: runner.name, milliseconds, exitCode, tests: TestTimes.vitestFiles(json, runner.name, root) }
  }

  static async execute(command: string, args: string[], cwd: string, shell: boolean): Promise<{ exitCode: number; output: string; milliseconds: number }> {
    const started = performance.now()
    return new Promise((accept) => {
      const chunks: Buffer[] = []
      const child = spawn(command, args, { cwd, shell, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
      child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk))
      child.stderr.on('data', (chunk: Buffer) => chunks.push(chunk))
      const finish = (exitCode: number, extra = '') =>
        accept({ exitCode, output: Buffer.concat(chunks).toString('utf8') + extra, milliseconds: performance.now() - started })
      child.once('error', (error) => finish(127, `\n${error.message}`))
      child.once('close', (code) => finish(code ?? 1))
    })
  }
}

async function run(): Promise<void> {
  const args = process.argv.slice(2)
  if (args.some((arg) => arg !== '--smokes')) throw new Error('Usage: test-times.ts [--smokes]')
  const root = resolve(import.meta.dirname, '..', '..')
  const scratch = await mkdtemp(join(tmpdir(), 'jamat-test-times-'))
  try {
    const runners: RunnerTime[] = []
    for (const runner of TestAll.runnersConst) {
      const time = await TestTimes.timeRunner(runner, root, scratch)
      console.log(`[test-times] ${runner.name}: ${(time.milliseconds / 1000).toFixed(1)} s, exit ${time.exitCode}`)
      runners.push(time)
    }
    let smokes: SmokeTime[] | undefined
    if (args.includes('--smokes')) {
      smokes = []
      const scripts = (JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8')) as { scripts: Record<string, string> }).scripts
      for (const name of Object.keys(scripts).filter((script) => script.startsWith('smoke:'))) {
        const { exitCode, milliseconds } = await TestTimes.execute('pnpm', ['run', name], root, process.platform === 'win32')
        console.log(`[test-times] ${name}: ${(milliseconds / 1000).toFixed(1)} s, exit ${exitCode}`)
        smokes.push({ name, milliseconds, exitCode })
      }
    }
    const date = new Date().toISOString().slice(0, 10)
    const file = resolve(root, '.aidocs/temp/test-times', `${date}.md`)
    await mkdir(resolve(file, '..'), { recursive: true })
    await writeFile(file, TestTimes.report(date, runners, smokes))
    console.log(file)
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  void run().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  })
