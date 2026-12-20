import { existsSync } from 'node:fs'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { WtScenarioRegistry, type WtCatalogTest, type WtScenarioEntry, type WtScenarioTest } from './wtScenarioRegistry.js'
import { WtScenarioState, type WtRunFacts, type WtStateFile } from './wtScenarioState.js'

const projectRoot = resolve(import.meta.dirname, '..', '..')
// docs/architecture/ is internal: the public repository ships without the catalog.
const catalogMissing = !existsSync(join(projectRoot, 'docs', 'architecture', 'worktree-scenarios.md'))
const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

function facts(overrides: Partial<WtRunFacts> = {}): WtRunFacts {
  return {
    lastRunAt: 1000,
    durationMs: 250,
    log: '/tmp/test.log',
    manifest: { before: 'r100:aaa', after: 'r100:aaa' },
    ...overrides,
  }
}

function builtEntry(id: string, level: WtCatalogTest['level'] = 'H', phase = 'SYN'): WtScenarioEntry {
  return {
    id,
    level,
    phase,
    rows: [id],
    seams: [],
    test: { id, level, run: async () => {} },
  }
}

describe('WtScenarioState', () => {
  it('tracks first failure at 0 attempts, stops after 3 failed fix attempts, and resets on pass', () => {
    const first = WtScenarioState.afterRun(undefined, { kind: 'fail', firstFailure: 'bad 1' }, facts({ lastRunAt: 1 }))
    expect(first).toMatchObject({ state: 'fail', runs: 1, fixAttempts: 0, firstFailure: 'bad 1' })

    const second = WtScenarioState.afterRun(first, { kind: 'fail', firstFailure: 'bad 2' }, facts({ lastRunAt: 2 }))
    expect(second).toMatchObject({ state: 'fail', runs: 2, fixAttempts: 1, firstFailure: 'bad 2' })

    const third = WtScenarioState.afterRun(second, { kind: 'fail', firstFailure: 'bad 3' }, facts({ lastRunAt: 3 }))
    expect(third).toMatchObject({ state: 'fail', runs: 3, fixAttempts: 2, firstFailure: 'bad 3' })

    const fourth = WtScenarioState.afterRun(third, { kind: 'fail', firstFailure: 'bad 4' }, facts({ lastRunAt: 4 }))
    expect(fourth).toMatchObject({ state: 'stopped', runs: 4, fixAttempts: 3, firstFailure: 'bad 4' })

    const green = WtScenarioState.afterRun(fourth, { kind: 'pass' }, facts({ lastRunAt: 5 }))
    expect(green).toMatchObject({ state: 'pass', runs: 5, fixAttempts: 0 })
    expect(green.firstFailure).toBeUndefined()
  })

  it('keeps the earlier state and attempts when a run is aborted', () => {
    const first = WtScenarioState.afterRun(undefined, { kind: 'fail', firstFailure: 'bad' }, facts())
    const second = WtScenarioState.afterRun(first, { kind: 'fail', firstFailure: 'still bad' }, facts())
    expect(second).toMatchObject({ state: 'fail', runs: 2, fixAttempts: 1 })

    const aborted = WtScenarioState.afterRun(second, { kind: 'aborted', reason: 'manifest changed' }, facts({ log: '/tmp/aborted.log' }))
    expect(aborted).toMatchObject({ state: 'fail', runs: 2, fixAttempts: 1, firstFailure: 'still bad', log: '/tmp/aborted.log' })

    const freshAborted = WtScenarioState.afterRun(undefined, { kind: 'aborted', reason: 'manifest changed' }, facts({ log: '/tmp/aborted2.log' }))
    expect(freshAborted).toMatchObject({ state: 'aborted', runs: 0, fixAttempts: 0, log: '/tmp/aborted2.log' })
  })

  it('selects stopped before fail before unrun, and returns done when all built tests pass', () => {
    const entries: WtScenarioEntry[] = [
      builtEntry('T-A'),
      builtEntry('T-B'),
      builtEntry('T-C'),
      { id: 'T-UNBUILT', level: 'H', phase: 'SYN', rows: ['R'], seams: [], test: null },
    ]
    const withStopped: WtStateFile = {
      version: 1,
      tests: {
        'T-B': { ...facts(), state: 'fail', runs: 2, fixAttempts: 1 },
        'T-C': { ...facts(), state: 'stopped', runs: 4, fixAttempts: 3 },
      },
    }
    expect(WtScenarioState.next(entries, withStopped)).toEqual({ kind: 'stop', id: 'T-C', fixAttempts: 3 })

    const withFail: WtStateFile = {
      version: 1,
      tests: {
        'T-B': { ...facts(), state: 'fail', runs: 1, fixAttempts: 0 },
        'T-C': { ...facts(), state: 'pass', runs: 1, fixAttempts: 0 },
      },
    }
    expect(WtScenarioState.next(entries, withFail)).toEqual({ kind: 'run', id: 'T-B' })

    const withUnrun: WtStateFile = {
      version: 1,
      tests: {
        'T-A': { ...facts(), state: 'pass', runs: 1, fixAttempts: 0 },
        'T-C': { ...facts(), state: 'pass', runs: 1, fixAttempts: 0 },
      },
    }
    expect(WtScenarioState.next(entries, withUnrun)).toEqual({ kind: 'run', id: 'T-B' })

    const allDone: WtStateFile = {
      version: 1,
      tests: {
        'T-A': { ...facts(), state: 'pass', runs: 1, fixAttempts: 0 },
        'T-B': { ...facts(), state: 'pass', runs: 1, fixAttempts: 0 },
        'T-C': { ...facts(), state: 'pass', runs: 1, fixAttempts: 0 },
      },
    }
    expect(WtScenarioState.next(entries, allDone)).toEqual({ kind: 'done' })
  })

  it('skips deferred tests and levels not requested; R tests need explicit --level R', () => {
    const entries: WtScenarioEntry[] = [
      builtEntry('T-H', 'H'),
      builtEntry('T-U', 'U'),
      builtEntry('T-R', 'R'),
    ]
    const state: WtStateFile = {
      version: 1,
      tests: {
        'T-H': { ...facts(), state: 'deferred', runs: 1, fixAttempts: 0, deferral: '#77' },
        'T-U': { ...facts(), state: 'pass', runs: 1, fixAttempts: 0 },
      },
    }
    // Default levels ['H', 'U'] do not pick R tests
    expect(WtScenarioState.next(entries, state)).toEqual({ kind: 'done' })
    expect(WtScenarioState.next(entries, state, ['R'])).toEqual({ kind: 'run', id: 'T-R' })
    expect(WtScenarioState.next(entries, state, ['U'])).toEqual({ kind: 'done' })
  })

  it('refuses a state file with another version and advises to delete the state file', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'jamat-wt-state-'))
    tempDirs.push(dir)
    const file = join(dir, 'state.json')
    await writeFile(file, JSON.stringify({ version: 99, tests: {} }), 'utf8')
    await expect(WtScenarioState.load(file)).rejects.toThrow(/delete the state file/i)
  })
})

describe('WtScenarioRegistry and hand-only placement guard', () => {
  it('throws when a built test has no catalog row', () => {
    const catalog: WtCatalogTest[] = [{ id: 'T-KNOWN', level: 'H', phase: 'SYN', rows: ['WS-SYN-01'], seams: [] }]
    const built: WtScenarioTest[] = [{ id: 'T-GHOST', level: 'H', run: async () => {} }]
    expect(() => WtScenarioRegistry.joined(catalog, built)).toThrow(/T-GHOST/)
  })

  it.skipIf(catalogMissing)('parses all 241 catalog tests from docs/architecture/worktree-scenarios.md', async () => {
    const catalog = await WtScenarioRegistry.catalog(projectRoot)
    expect(catalog).toHaveLength(241)
    expect(catalog.filter((row) => row.level === 'H')).toHaveLength(161)
    expect(catalog.filter((row) => row.level === 'U')).toHaveLength(76)
    expect(catalog.filter((row) => row.level === 'R')).toHaveLength(3)
    expect(catalog.filter((row) => row.level === 'U+R')).toHaveLength(1)
  })

  it('keeps hand-only scenario tests out of *.test.ts, test-map.json and CI', async () => {
    const scenarioFiles = await readdir(join(projectRoot, 'scripts', 'dev', 'wtScenarios'))
    expect(scenarioFiles.filter((name) => name.endsWith('.test.ts'))).toEqual([])

    const testMap = JSON.parse(await readFile(join(projectRoot, 'configs', 'test-map.json'), 'utf8')) as { smokes: Record<string, unknown> }
    expect(Object.keys(testMap.smokes)).not.toContain('dev:wt-scenarios')

    const ci = await readFile(join(projectRoot, '.github', 'workflows', 'ci.yml'), 'utf8')
    expect(ci).not.toContain('wt-scenarios')
  })
})
