import '../checks/test-tmpdir.mjs'

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'

import { ErrorText } from '../../lib-orchestrator/shared/errorText.js'
import { SmokeSvnActions } from '../smoke/svnWorktreeHarness.js'
import { builtTests } from './wtScenarios/index.js'
import { WtScenarioRegistry, type WtScenarioContext, type WtScenarioEntry, type WtScenarioLevel } from './wtScenarioRegistry.js'
import { WtScenarioState, type WtRunOutcome, type WtStateFile } from './wtScenarioState.js'

const EXIT_OK = 0
const EXIT_FAIL = 1
const EXIT_REFUSE = 2
const EXIT_STOP = 3

type ParsedCommand =
  | { kind: 'list'; phase: string | null; level: WtScenarioLevel | null }
  | { kind: 'status' }
  | { kind: 'next'; level: WtScenarioLevel | null }
  | { kind: 'run'; id: string; keep: boolean; reset: boolean; defer: string | null; realAgents: boolean }

export class WtScenariosCli {
  private static readonly sessionVariablePatternConst = /^JAMAT_V3_(SESSION_|SVN_SHIM_|REAL_SVN$)/
  private static readonly shimProgramConst = 'svn-shim.cjs'
  private static readonly uiBuildEntryConst = join('app-client-ui', 'out', 'main', 'start.js')
  // A running `electron-vite dev` rewrites only out/main and out/preload; the renderer stays from the last full build.
  private static readonly uiBuildOutputsConst = [
    WtScenariosCli.uiBuildEntryConst,
    join('app-client-ui', 'out', 'preload', 'index.js'),
    join('app-client-ui', 'out', 'renderer', 'index.html'),
  ]
  private static readonly uiSourceRootsConst = ['app-client-ui', 'app-orchestrator', 'app-gateway', 'lib-orchestrator']

  static isolateEnvironment(): void {
    for (const key of Object.keys(process.env))
      if (WtScenariosCli.sessionVariablePatternConst.test(key)) delete process.env[key]
    process.env.PATH = (process.env.PATH ?? '').split(delimiter)
      .filter((directory) => directory === '' || !existsSync(join(directory, WtScenariosCli.shimProgramConst)))
      .join(delimiter)
  }

  static parseArgs(argv: readonly string[]): ParsedCommand {
    if (argv.length === 0) throw new Error(WtScenariosCli.usageText())
    const command = argv[0]
    switch (command) {
      case 'list': {
        let phase: string | null = null
        let level: WtScenarioLevel | null = null
        for (let i = 1; i < argv.length; i += 1) {
          const arg = argv[i]
          if (arg === '--phase') { phase = WtScenariosCli.requireValue(argv, ++i, '--phase').toUpperCase() }
          else if (arg === '--level') { level = WtScenariosCli.parseLevel(WtScenariosCli.requireValue(argv, ++i, '--level')) }
          else throw new Error(`Unknown list option: ${arg}`)
        }
        return { kind: 'list', phase, level }
      }
      case 'status': {
        if (argv.length > 1) throw new Error(`Unexpected status arguments: ${argv.slice(1).join(' ')}`)
        return { kind: 'status' }
      }
      case 'next': {
        let level: WtScenarioLevel | null = null
        for (let i = 1; i < argv.length; i += 1) {
          const arg = argv[i]
          if (arg === '--level') level = WtScenariosCli.parseLevel(WtScenariosCli.requireValue(argv, ++i, '--level'))
          else throw new Error(`Unknown next option: ${arg}`)
        }
        return { kind: 'next', level }
      }
      case 'run': {
        const id = argv[1]
        if (id === undefined || id.startsWith('--')) throw new Error('run requires a test ID')
        let keep = false
        let reset = false
        let defer: string | null = null
        let realAgents = false
        for (let i = 2; i < argv.length; i += 1) {
          const arg = argv[i]
          if (arg === '--keep') keep = true
          else if (arg === '--reset') reset = true
          else if (arg === '--real-agents') realAgents = true
          else if (arg === '--defer') defer = WtScenariosCli.requireValue(argv, ++i, '--defer')
          else throw new Error(`Unknown run option: ${arg}`)
        }
        return { kind: 'run', id, keep, reset, defer, realAgents }
      }
      default:
        throw new Error(`Unknown command "${command}".\n${WtScenariosCli.usageText()}`)
    }
  }

  static usageText(): string {
    return [
      'Usage: pnpm dev:wt-scenarios <command>',
      '  list [--phase P] [--level L]',
      '  run <id> [--keep] [--reset] [--defer <reason>] [--real-agents]',
      '  next [--level L]',
      '  status',
    ].join('\n')
  }

  static sourceManifest(projectRoot: string): string {
    const info = spawnSync('svn', ['info', '--show-item', 'revision'], { cwd: projectRoot, encoding: 'utf8' })
    const rev = info.status === 0 ? info.stdout.trim() : 'unknown'
    const status = spawnSync('svn', ['status'], { cwd: projectRoot, encoding: 'utf8' })
    const statusText = status.status === 0 ? status.stdout : ''
    const hash = createHash('sha256').update(`${rev}\n${statusText}`).digest('hex').slice(0, 12)
    return `r${rev}:${hash}`
  }

  static uiBuildProblem(projectRoot: string): string | null {
    const missing = WtScenariosCli.uiBuildOutputsConst.find((output) => !existsSync(join(projectRoot, output)))
    if (missing !== undefined)
      return `UI build missing (${missing}); run: pnpm -C app-client-ui run build`
    const oldest = WtScenariosCli.uiBuildOutputsConst
      .map((output) => ({ output, mtimeMs: statSync(join(projectRoot, output)).mtimeMs }))
      .reduce((a, b) => (b.mtimeMs < a.mtimeMs ? b : a))
    const newest = WtScenariosCli.newestSourceMtime(projectRoot)
    if (newest !== null && newest.mtimeMs > oldest.mtimeMs)
      return `UI build ${oldest.output} is older than ${newest.path}; run: pnpm -C app-client-ui run build`
    return null
  }

  static formatStatus(entries: readonly WtScenarioEntry[], state: WtStateFile): string {
    const total = entries.length
    const built = entries.filter((entry) => entry.test !== null)
    const counts = WtScenariosCli.countStates(built, state)
    const lines = [
      `${total} tests: ${built.length} built (${counts.pass} pass, ${counts.fail} fail, ${counts.stopped} stopped, ${counts.deferred} deferred, ${counts.unrun} unrun), ${total - built.length} unbuilt`,
    ]
    for (const level of WtScenarioRegistry.allLevelsConst) {
      const ofLevel = entries.filter((entry) => entry.level === level)
      const builtLevel = ofLevel.filter((entry) => entry.test !== null)
      const c = WtScenariosCli.countStates(builtLevel, state)
      lines.push(`  ${level.padEnd(3)} ${String(ofLevel.length).padStart(3)} total, ${String(builtLevel.length).padStart(3)} built (${c.pass} pass, ${c.fail} fail, ${c.stopped} stopped, ${c.deferred} deferred, ${c.unrun} unrun)`)
    }
    return lines.join('\n')
  }

  static async main(argv: readonly string[], projectRoot = resolve(import.meta.dirname, '..', '..')): Promise<number> {
    WtScenariosCli.isolateEnvironment()
    let parsed: ParsedCommand
    try {
      parsed = WtScenariosCli.parseArgs(argv)
    } catch (error) {
      console.error(ErrorText.of(error))
      return EXIT_REFUSE
    }
    const statePath = join(projectRoot, WtScenarioState.defaultPathConst)
    let catalogEntries: WtScenarioEntry[]
    let state: WtStateFile
    try {
      const catalog = await WtScenarioRegistry.catalog(projectRoot)
      catalogEntries = WtScenarioRegistry.joined(catalog, builtTests)
      state = await WtScenarioState.load(statePath)
    } catch (error) {
      console.error(ErrorText.of(error))
      return EXIT_REFUSE
    }
    switch (parsed.kind) {
      case 'list': {
        const filtered = catalogEntries.filter((entry) =>
          (parsed.phase === null || entry.phase === parsed.phase)
          && (parsed.level === null || entry.level === parsed.level))
        for (const entry of filtered) {
          const status = entry.test === null ? 'unbuilt' : (state.tests[entry.id]?.state ?? 'unrun')
          console.log(`${entry.id}\t${entry.level}\t${entry.phase}\t${status}\t${entry.rows.join(',')}`)
        }
        return EXIT_OK
      }
      case 'status': {
        console.log(WtScenariosCli.formatStatus(catalogEntries, state))
        return EXIT_OK
      }
      case 'next': {
        const levels = parsed.level === null ? WtScenarioState.defaultNextLevelsConst : [parsed.level]
        const next = WtScenarioState.next(catalogEntries, state, levels)
        switch (next.kind) {
          case 'stop':
            console.log(`STOP ${next.id} (stopped after ${next.fixAttempts} failed fix attempts; pass --reset or --defer <reason>)`)
            return EXIT_STOP
          case 'run': {
            const existing = state.tests[next.id]
            const detail = existing === undefined ? 'unrun' : `${existing.state}, ${existing.fixAttempts} failed fix attempts`
            console.log(`RUN ${next.id} (${detail})`)
            return EXIT_OK
          }
          case 'done':
            console.log('DONE (all built tests in selected levels pass or are deferred)')
            return EXIT_OK
          default:
            throw new Error(`Unknown next result: ${JSON.stringify(next satisfies never)}`)
        }
      }
      case 'run': {
        const entry = catalogEntries.find((item) => item.id === parsed.id)
        if (entry === undefined) {
          console.error(`Unknown scenario test ID: ${parsed.id}`)
          return EXIT_REFUSE
        }
        if (parsed.reset) {
          state = WtScenarioState.reset(state, entry.id)
          await WtScenarioState.save(statePath, state)
          console.log(`RESET ${entry.id}`)
          return EXIT_OK
        }
        if (parsed.defer !== null) {
          state = WtScenarioState.defer(state, entry.id, parsed.defer)
          await WtScenarioState.save(statePath, state)
          console.log(`DEFERRED ${entry.id}: ${parsed.defer}`)
          return EXIT_OK
        }
        if (entry.test === null) {
          console.error(`Scenario test ${entry.id} is not built yet (level ${entry.level}, phase ${entry.phase})`)
          return EXIT_REFUSE
        }
        if ((entry.level === 'R' || entry.level === 'U+R') && !parsed.realAgents) {
          console.error(`Scenario test ${entry.id} (${entry.level}) requires --real-agents`)
          return EXIT_REFUSE
        }
        if (entry.level === 'U' || entry.level === 'U+R') {
          const buildProblem = WtScenariosCli.uiBuildProblem(projectRoot)
          if (buildProblem !== null) {
            console.error(buildProblem)
            return EXIT_REFUSE
          }
        }
        const prior = state.tests[entry.id]
        if (prior?.state === 'stopped') {
          console.error(`STOP ${entry.id} (${prior.fixAttempts} failed fix attempts; pass --reset or --defer <reason>)`)
          return EXIT_STOP
        }
        return WtScenariosCli.executeTest(projectRoot, statePath, state, entry, parsed.keep)
      }
      default:
        throw new Error(`Unknown command: ${JSON.stringify(parsed satisfies never)}`)
    }
  }

  private static async executeTest(
    projectRoot: string,
    statePath: string,
    state: WtStateFile,
    entry: WtScenarioEntry,
    keep: boolean,
  ): Promise<number> {
    const manifestBefore = WtScenariosCli.sourceManifest(projectRoot)
    const startedAt = Date.now()
    const root = await mkdtemp(join(tmpdir(), `jamat-wt-scenario-${entry.id}-`))
    const logsDir = join(projectRoot, '.aidocs', 'temp', 'wt-scenarios', 'logs')
    await mkdir(logsDir, { recursive: true })
    const logPath = join(logsDir, `${entry.id}-${startedAt}.log`)
    const logLines: string[] = [`Test: ${entry.id} (${entry.level}, ${entry.phase})`, `Root: ${root}`, `Manifest before: ${manifestBefore}`]
    let agentInfo: string | undefined
    let screenshotPath: string | undefined
    let passed = 0
    let firstFailure: string | null = null

    const context: WtScenarioContext = {
      root,
      keep,
      check(name: string, ok: boolean, detail?: string): void {
        if (!ok) {
          const message = detail === undefined ? `FAILED: ${name}` : `FAILED: ${name}: ${detail}`
          logLines.push(`  FAIL ${message}`)
          console.error(`  FAIL ${message}`)
          if (firstFailure === null) firstFailure = message
          throw new Error(message)
        }
        passed += 1
        const line = detail === undefined ? `  ok  ${name}` : `  ok  ${name} (${detail})`
        logLines.push(line)
        console.log(line)
      },
      log(line: string): void {
        logLines.push(`  log ${line}`)
        console.log(`  log ${line}`)
      },
      agent(binary: string, version: string): void {
        agentInfo = `${binary} ${version}`
        logLines.push(`  agent ${agentInfo}`)
      },
      screenshot(path: string): void {
        screenshotPath = path
        logLines.push(`  screenshot ${path}`)
      },
    }

    try {
      await entry.test!.run(context)
    } catch (error) {
      const detail = ErrorText.of(error)
      if (firstFailure === null) firstFailure = detail
      logLines.push(`ERROR: ${detail}`)
    } finally {
      const drained = await SmokeSvnActions.drained()
      for (const failure of drained) {
        logLines.push(`DRAINED ERROR: ${failure}`)
        if (firstFailure === null) firstFailure = failure
      }
      if (!keep) await rm(root, { recursive: true, force: true }).catch(() => undefined)
      else logLines.push(`Kept test root: ${root}`)
    }

    const durationMs = Date.now() - startedAt
    const manifestAfter = WtScenariosCli.sourceManifest(projectRoot)
    logLines.push(`Manifest after: ${manifestAfter}`, `Duration: ${durationMs} ms`, `Passed checks: ${passed}`)
    await writeFile(logPath, `${logLines.join('\n')}\n`, 'utf8')

    let outcome: WtRunOutcome
    if (manifestBefore !== manifestAfter)
      outcome = { kind: 'aborted', reason: `Source manifest changed during run (${manifestBefore} -> ${manifestAfter})` }
    else if (firstFailure !== null)
      outcome = { kind: 'fail', firstFailure }
    else if (passed === 0)
      outcome = { kind: 'fail', firstFailure: 'Test ran zero checks' }
    else
      outcome = { kind: 'pass' }

    const nextEntry = WtScenarioState.afterRun(state.tests[entry.id], outcome, {
      lastRunAt: startedAt,
      durationMs,
      log: logPath,
      screenshot: screenshotPath,
      agent: agentInfo,
      manifest: { before: manifestBefore, after: manifestAfter },
    })
    const updated: WtStateFile = { version: state.version, tests: { ...state.tests, [entry.id]: nextEntry } }
    await WtScenarioState.save(statePath, updated)

    switch (outcome.kind) {
      case 'pass':
        console.log(`PASS ${entry.id} (${passed} checks, ${durationMs} ms)`)
        return EXIT_OK
      case 'aborted':
        console.error(`ABORTED ${entry.id}: ${outcome.reason} (log: ${logPath})`)
        return EXIT_REFUSE
      case 'fail':
        if (nextEntry.state === 'stopped') {
          console.error(`STOP ${entry.id}: ${outcome.firstFailure} (${nextEntry.fixAttempts} failed fix attempts; log: ${logPath})`)
          return EXIT_STOP
        }
        console.error(`FAIL ${entry.id}: ${outcome.firstFailure} (fixAttempts=${nextEntry.fixAttempts}; log: ${logPath})`)
        return EXIT_FAIL
      default:
        throw new Error(`Unknown outcome: ${JSON.stringify(outcome satisfies never)}`)
    }
  }

  private static countStates(entries: readonly WtScenarioEntry[], state: WtStateFile) {
    let pass = 0
    let fail = 0
    let stopped = 0
    let deferred = 0
    let unrun = 0
    for (const entry of entries) {
      const record = state.tests[entry.id]
      if (record === undefined) { unrun += 1; continue }
      switch (record.state) {
        case 'pass': pass += 1; break
        case 'fail': case 'aborted': fail += 1; break
        case 'stopped': stopped += 1; break
        case 'deferred': deferred += 1; break
        default: throw new Error(`Unknown run state: ${JSON.stringify(record.state satisfies never)}`)
      }
    }
    return { pass, fail, stopped, deferred, unrun }
  }

  private static requireValue(argv: readonly string[], index: number, flag: string): string {
    const value = argv[index]
    if (value === undefined || value.startsWith('--')) throw new Error(`${flag} requires a value`)
    return value
  }

  private static parseLevel(raw: string): WtScenarioLevel {
    const normalized = raw.toUpperCase()
    if (!WtScenarioRegistry.isLevel(normalized)) throw new Error(`Unknown level "${raw}" (expected H, U, R or U+R)`)
    return normalized
  }

  private static newestSourceMtime(projectRoot: string): { path: string; mtimeMs: number } | null {
    let newest: { path: string; mtimeMs: number } | null = null
    const skip = new Set(['node_modules', 'out', 'dist', '.git', '.svn'])
    const walk = (directory: string): void => {
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        if (skip.has(entry.name)) continue
        const full = join(directory, entry.name)
        if (entry.isDirectory()) { walk(full); continue }
        if (!/\.(ts|tsx|css|html|json)$/.test(entry.name) || entry.name.endsWith('.test.ts') || entry.name.endsWith('.test.tsx')) continue
        const mtimeMs = statSync(full).mtimeMs
        if (newest === null || mtimeMs > newest.mtimeMs) newest = { path: full, mtimeMs }
      }
    }
    for (const root of WtScenariosCli.uiSourceRootsConst) {
      const full = join(projectRoot, root)
      if (existsSync(full)) walk(full)
    }
    return newest
  }
}

const isEntry = process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(import.meta.filename)
if (isEntry) {
  WtScenariosCli.main(process.argv.slice(2)).then(
    (code) => { process.exit(code) },
    (error: unknown) => { console.error(ErrorText.of(error)); process.exit(EXIT_FAIL) },
  )
}
