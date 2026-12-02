import { execFile, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readdir, readFile, stat } from 'node:fs/promises'
import { extname, isAbsolute, posix, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { TestAll, type TestRunner } from './test-all'

// Runner keys are the names of `TestAll.runnersConst`; smoke keys are root package.json scripts.
export type TestMap = {
  ignore: string[]
  runners: Record<string, string[]>
  smokes: Record<string, { paths: string[]; timeoutSeconds: number }>
}
export type Selection = { runners: Map<string, string[] | 'all'>; smokes: string[]; unmapped: string[]; ignored: string[] }
export type AffectedOptions = { files?: string[]; since?: string; dryRun: boolean }

export class TestAffected {
  static readonly mapPathConst = 'configs/test-map.json'
  // Extensions Vite resolves into its module graph, which `vitest related` follows. Any other file
  // (a fixture read from disk, package.json) runs the owning runner whole.
  private static readonly moduleExtensionsConst = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.css'])

  static async loadMap(root: string, runners: readonly TestRunner[] = TestAll.runnersConst): Promise<TestMap> {
    const map: unknown = JSON.parse(await readFile(resolve(root, TestAffected.mapPathConst), 'utf8'))
    const strings = (value: unknown) => Array.isArray(value) && value.every((item) => typeof item === 'string')
    const record = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
    if (!record(map) || !strings(map.ignore) || !record(map.runners) || !record(map.smokes))
      throw new Error(`${TestAffected.mapPathConst}: expected { ignore, runners, smokes }`)
    for (const [name, globs] of Object.entries(map.runners)) {
      if (!runners.some((runner) => runner.name === name)) throw new Error(`${TestAffected.mapPathConst}: unknown runner ${name}`)
      if (!strings(globs)) throw new Error(`${TestAffected.mapPathConst}: runner ${name} needs a list of path globs`)
    }
    for (const runner of runners)
      if (!(runner.name in map.runners)) throw new Error(`${TestAffected.mapPathConst}: runner ${runner.name} has no path globs`)
    for (const [name, entry] of Object.entries(map.smokes))
      if (!/^smoke:[a-z-]+$/.test(name) || !record(entry) || !strings(entry.paths)
        || typeof entry.timeoutSeconds !== 'number' || !(entry.timeoutSeconds > 0))
        throw new Error(`${TestAffected.mapPathConst}: smoke ${name} needs { paths, timeoutSeconds }`)
    return map as TestMap
  }

  static async changedPaths(root: string, options: { files?: string[]; since?: string }): Promise<string[]> {
    if (options.files !== undefined && options.since !== undefined) throw new Error('--files and --since exclude each other')
    if (options.files !== undefined) return options.files.map((path) => TestAffected.rootRelative(root, path))
    if (options.since !== undefined) {
      if (!/^\d+$/.test(options.since)) throw new Error(`--since needs a revision number, got ${options.since}`)
      return TestAffected.parseDiffSummary(await TestAffected.svn(root, ['diff', '--summarize', '--xml', '-r', options.since]))
    }
    const paths: string[] = []
    for (const entry of TestAffected.parseStatus(await TestAffected.svn(root, ['status', '--xml'])))
      paths.push(...entry.unversioned ? await TestAffected.filesUnder(root, entry.path) : [entry.path])
    return paths
  }

  // `svn status --xml` entries that differ from BASE; an unversioned entry may be a directory.
  static parseStatus(xml: string): Array<{ path: string; unversioned: boolean }> {
    const entries: Array<{ path: string; unversioned: boolean }> = []
    for (const match of xml.matchAll(/<entry\s+path="([^"]*)">\s*<wc-status([^>]*)>/g)) {
      const item = /\bitem="([a-z-]+)"/.exec(match[2])?.[1] ?? ''
      const props = /\bprops="([a-z-]+)"/.exec(match[2])?.[1] ?? 'none'
      const path = TestAffected.normalize(TestAffected.unescapeXml(match[1]))
      if (TestAffected.changedItem(item, props)) entries.push({ path, unversioned: item === 'unversioned' })
    }
    return entries
  }

  static parseDiffSummary(xml: string): string[] {
    return [...xml.matchAll(/<path\b([^>]*)>([^<]*)<\/path>/g)]
      .filter((match) => !/\bkind="dir"/.test(match[1]))
      .map((match) => TestAffected.normalize(TestAffected.unescapeXml(match[2])))
  }

  static select(paths: readonly string[], map: TestMap, runners: readonly TestRunner[] = TestAll.runnersConst): Selection {
    const selected = new Map<string, string[] | 'all'>()
    const smokes = new Set<string>(), unmapped: string[] = [], ignored: string[] = []
    const matches = (path: string, globs: readonly string[]) => globs.some((glob) => posix.matchesGlob(path, glob))
    for (const path of paths) {
      if (matches(path, map.ignore)) {
        ignored.push(path)
        continue
      }
      let mapped = false
      for (const [name, globs] of Object.entries(map.runners))
        if (matches(path, globs)) {
          mapped = true
          TestAffected.add(selected, runners.find((runner) => runner.name === name)!, path)
        }
      for (const [name, entry] of Object.entries(map.smokes))
        if (matches(path, entry.paths)) {
          mapped = true
          smokes.add(name)
        }
      if (!mapped) unmapped.push(path)
    }
    const ordered = new Map(runners.filter((runner) => selected.has(runner.name)).map((runner) => [runner.name, selected.get(runner.name)!]))
    return { runners: ordered, smokes: Object.keys(map.smokes).filter((name) => smokes.has(name)), unmapped, ignored }
  }

  static describe(selection: Selection, changed: number): string {
    const lines = [`[test-affected] ${changed} changed paths: ${selection.ignored.length} in .aidocs/ or docs/, ${selection.unmapped.length} unmapped`]
    if (selection.runners.size === 0 && selection.smokes.length === 0)
      lines.push(`[test-affected] nothing to run${changed === selection.ignored.length && changed > 0 ? ': only .aidocs/ or docs/ changed' : ''}`)
    for (const [name, files] of selection.runners)
      if (files === 'all') lines.push(`[test-affected] ${name}: whole suite`)
      else lines.push(`[test-affected] ${name}: vitest related to ${files.length} files`, ...files.map((file) => `    ${file}`))
    if (selection.smokes.length > 0) lines.push(`[test-affected] smokes: ${selection.smokes.join(', ')}`)
    if (selection.unmapped.length > 0)
      lines.push('[test-affected] unmapped (no runner, no smoke):', ...selection.unmapped.map((path) => `    ${path}`))
    return lines.join('\n')
  }

  // The runner a selection entry runs; null when every related file was deleted, so nothing is left to relate.
  static runnerFor(runner: TestRunner, files: string[] | 'all', root: string): TestRunner | null {
    if (files === 'all') return runner
    if (runner.kind !== 'vitest') throw new Error(`Runner ${runner.name} has no related mode`)
    const present = files.filter((file) => existsSync(resolve(root, runner.cwd, file)))
    if (present.length === 0) return null
    const [entry, mode, ...rest] = runner.args
    if (mode !== 'run') throw new Error(`Runner ${runner.name} does not start with "vitest run"`)
    return { ...runner, args: [entry, 'related', '--run', ...rest, ...present] }
  }

  private static add(selected: Map<string, string[] | 'all'>, runner: TestRunner, path: string): void {
    const current = selected.get(runner.name)
    if (current === 'all') return
    if (runner.kind === 'node') {
      selected.set(runner.name, 'all')
      return
    }
    if (runner.kind !== 'vitest') throw new Error(`Unknown runner kind: ${String(runner.kind)}`)
    const file = posix.relative(runner.cwd, path)
    if (TestAffected.moduleExtensionsConst.has(extname(path))) selected.set(runner.name, [...current ?? [], file])
    else if (!file.startsWith('..')) selected.set(runner.name, 'all')
  }

  private static changedItem(item: string, props: string): boolean {
    switch (item) {
      case 'added': case 'conflicted': case 'deleted': case 'incomplete': case 'merged': case 'missing':
      case 'modified': case 'obstructed': case 'replaced': case 'unversioned':
        return true
      case 'normal': case 'none':
        return props !== 'none' && props !== 'normal'
      case 'external': case 'ignored':
        return false
      default:
        throw new Error(`Unknown svn status item: ${item}`)
    }
  }

  private static async filesUnder(root: string, path: string): Promise<string[]> {
    if (!(await stat(resolve(root, path))).isDirectory()) return [path]
    const entries = await readdir(resolve(root, path), { recursive: true, withFileTypes: true })
    return entries.filter((entry) => entry.isFile())
      .map((entry) => TestAffected.rootRelative(root, resolve(entry.parentPath, entry.name))).sort()
  }

  private static rootRelative(root: string, path: string): string {
    return TestAffected.normalize(isAbsolute(path) ? relative(root, path) : path)
  }

  private static normalize(path: string): string {
    return path.replaceAll('\\', '/').replace(/^\.\//, '')
  }

  private static unescapeXml(text: string): string {
    return text.replaceAll('&quot;', '"').replaceAll('&apos;', '\'').replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&')
  }

  private static svn(root: string, args: string[]): Promise<string> {
    return new Promise((accept, reject) => {
      execFile('svn', args, { cwd: root, windowsHide: true, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
        if (error === null) accept(stdout)
        else reject(new Error(`svn ${args.join(' ')} failed: ${stderr.trim() || error.message}`))
      })
    })
  }
}

function parseArgs(args: readonly string[]): AffectedOptions {
  const options: AffectedOptions = { dryRun: false }
  for (let index = 0; index < args.length; index++) {
    const arg = args[index], value = args[index + 1]
    if (arg === '--dry-run') options.dryRun = true
    else if ((arg === '--files' || arg === '--since') && value !== undefined && !value.startsWith('--')) {
      if (arg === '--files') options.files = value.split(',').filter(Boolean)
      else options.since = value
      index++
    } else throw new Error('Usage: test-affected.ts [--dry-run] [--files <path,path,...> | --since <revision>]')
  }
  return options
}

async function run(): Promise<void> {
  const root = resolve(import.meta.dirname, '..', '..')
  const options = parseArgs(process.argv.slice(2))
  const map = await TestAffected.loadMap(root)
  const paths = await TestAffected.changedPaths(root, options)
  const selection = TestAffected.select(paths, map)
  console.log(TestAffected.describe(selection, paths.length))
  if (options.dryRun) return
  const runners: TestRunner[] = []
  for (const [name, files] of selection.runners) {
    const runner = TestAffected.runnerFor(TestAll.runnersConst.find((candidate) => candidate.name === name)!, files, root)
    if (runner === null) console.log(`[test-affected] ${name}: skipped, every related file was deleted`)
    else runners.push(TestAll.shared(runner))
  }
  let exitCode = 0
  if (runners.length > 0) {
    const results = await TestAll.run(runners, TestAll.concurrencyConst, root, (result) =>
      console.log(`[test-affected] done ${result.name}: ${result.exitCode === 0 ? 'pass' : 'FAILED'}, ${(result.milliseconds / 1000).toFixed(1)} s`))
    const report = TestAll.report(results)
    console.log(`\n${report.text}`)
    exitCode = report.exitCode
  }
  if (selection.smokes.length > 0) {
    // Vitest and tsx stay on Node even when this script runs under bun.
    const smokeExit = await new Promise<number>((accept, reject) => {
      const child = spawn('node', ['--import', 'tsx', 'scripts/smoke/smokeAll.ts', '--only', selection.smokes.join(',')],
        { cwd: root, stdio: 'inherit', windowsHide: true })
      child.once('error', reject)
      child.once('close', (code) => accept(code ?? 1))
    })
    exitCode ||= smokeExit
  }
  process.exitCode = exitCode
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  void run().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  })
