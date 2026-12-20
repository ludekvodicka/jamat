import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

import { ErrnoCode } from '../../lib-orchestrator/shared/errnoCode.js'
import type { WtScenarioEntry, WtScenarioLevel } from './wtScenarioRegistry.js'

export type WtRunState = 'pass' | 'fail' | 'stopped' | 'aborted' | 'deferred'

export interface WtRunManifest {
  before: string
  after: string
}

export interface WtRunFacts {
  lastRunAt: number
  durationMs: number
  log: string
  screenshot?: string
  agent?: string
  manifest: WtRunManifest
}

export interface WtTestState extends WtRunFacts {
  state: WtRunState
  runs: number
  fixAttempts: number
  firstFailure?: string
  deferral?: string
}

export interface WtStateFile {
  version: 1
  tests: Record<string, WtTestState>
}

export type WtRunOutcome =
  | { kind: 'pass' }
  | { kind: 'fail'; firstFailure: string }
  | { kind: 'aborted'; reason: string }

export type WtNext =
  | { kind: 'run'; id: string }
  | { kind: 'stop'; id: string; fixAttempts: number }
  | { kind: 'done' }

export class WtScenarioState {
  static readonly versionConst = 1
  static readonly fixAttemptsLimitConst = 3
  static readonly defaultPathConst = '.aidocs/temp/wt-scenarios/state.json'
  static readonly defaultNextLevelsConst: readonly WtScenarioLevel[] = ['H', 'U']

  static empty(): WtStateFile {
    return { version: WtScenarioState.versionConst, tests: {} }
  }

  static parse(raw: string, filePath: string): WtStateFile {
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      throw new Error(`Invalid scenario state JSON in ${filePath}; delete the state file and rerun`)
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
      throw new Error(`Invalid scenario state shape in ${filePath}; delete the state file and rerun`)
    const record = parsed as Record<string, unknown>
    if (record.version !== WtScenarioState.versionConst)
      throw new Error(`Unsupported scenario state version ${String(record.version)} in ${filePath} (expected ${WtScenarioState.versionConst}); delete the state file and rerun`)
    if (typeof record.tests !== 'object' || record.tests === null || Array.isArray(record.tests))
      throw new Error(`Invalid scenario state tests map in ${filePath}; delete the state file and rerun`)
    return { version: WtScenarioState.versionConst, tests: record.tests as Record<string, WtTestState> }
  }

  static async load(filePath: string): Promise<WtStateFile> {
    let raw: string
    try {
      raw = await readFile(filePath, 'utf8')
    } catch (error) {
      if (ErrnoCode.of(error) === 'ENOENT') return WtScenarioState.empty()
      throw error
    }
    return WtScenarioState.parse(raw, filePath)
  }

  static async save(filePath: string, state: WtStateFile): Promise<void> {
    await mkdir(dirname(filePath), { recursive: true })
    const temporary = `${filePath}.${randomUUID()}.tmp`
    await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
    await rename(temporary, filePath)
  }

  static afterRun(previous: WtTestState | undefined, outcome: WtRunOutcome, run: WtRunFacts): WtTestState {
    const runs = (previous?.runs ?? 0) + 1
    switch (outcome.kind) {
      case 'pass':
        return { ...run, state: 'pass', runs, fixAttempts: 0 }
      case 'fail': {
        // The first red run finds the failure; each later red run is one failed fix attempt.
        const fixAttempts = previous?.state === 'fail' || previous?.state === 'stopped' ? previous.fixAttempts + 1 : 0
        return {
          ...run,
          state: fixAttempts >= WtScenarioState.fixAttemptsLimitConst ? 'stopped' : 'fail',
          runs,
          fixAttempts,
          firstFailure: outcome.firstFailure,
        }
      }
      // The source changed while the test ran: neither a pass nor an attempt, so keep prior state and attempts.
      case 'aborted':
        return previous === undefined
          ? { ...run, state: 'aborted', runs: 0, fixAttempts: 0, firstFailure: outcome.reason }
          : { ...previous, log: run.log }
      default:
        throw new Error(`Unknown run outcome: ${JSON.stringify(outcome satisfies never)}`)
    }
  }

  static reset(file: WtStateFile, id: string): WtStateFile {
    const tests = { ...file.tests }
    delete tests[id]
    return { version: file.version, tests }
  }

  static defer(file: WtStateFile, id: string, reason: string, now = Date.now()): WtStateFile {
    const prior = file.tests[id]
    const next: WtTestState = prior === undefined
      ? { state: 'deferred', runs: 0, fixAttempts: 0, lastRunAt: now, durationMs: 0, log: '', deferral: reason, manifest: { before: '', after: '' } }
      : { ...prior, state: 'deferred', deferral: reason, lastRunAt: now }
    return { version: file.version, tests: { ...file.tests, [id]: next } }
  }

  static next(
    entries: readonly WtScenarioEntry[],
    file: WtStateFile,
    levels: readonly WtScenarioLevel[] = WtScenarioState.defaultNextLevelsConst,
  ): WtNext {
    const allowed = new Set<WtScenarioLevel>(levels)
    const eligible = entries.filter((entry) => entry.test !== null && allowed.has(entry.level))
    for (const entry of eligible) {
      const record = file.tests[entry.id]
      if (record?.state === 'stopped') return { kind: 'stop', id: entry.id, fixAttempts: record.fixAttempts }
    }
    for (const entry of eligible) {
      const record = file.tests[entry.id]
      if (record?.state === 'fail' || record?.state === 'aborted') return { kind: 'run', id: entry.id }
    }
    for (const entry of eligible) {
      const record = file.tests[entry.id]
      if (record === undefined) return { kind: 'run', id: entry.id }
    }
    return { kind: 'done' }
  }
}
