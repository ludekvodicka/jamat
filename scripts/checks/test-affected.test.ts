import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { after, before, describe, it } from 'node:test'

import { TestAffected, type TestMap } from './test-affected'
import { TestAll } from './test-all'

describe('scripts/checks/test-affected', () => {
  const root = resolve(import.meta.dirname, '..', '..')
  let map: TestMap
  let scratch = ''
  before(async () => {
    map = await TestAffected.loadMap(root)
    scratch = await mkdtemp(join(tmpdir(), 'jamat-test-affected-'))
  })
  after(async () => { await rm(scratch, { recursive: true, force: true }) })

  it('selects vitest related for a lib-orchestrator/worktrees file, its importing packages and smoke:svn-worktree', () => {
    const selection = TestAffected.select(['lib-orchestrator/worktrees/worktreeFinish.ts'], map)
    assert.deepEqual(selection.runners.get('lib-orchestrator'), ['worktrees/worktreeFinish.ts'])
    assert.deepEqual(selection.runners.get('app-orchestrator'), ['../lib-orchestrator/worktrees/worktreeFinish.ts'])
    assert.deepEqual(selection.smokes, ['smoke:svn-worktree'])
    assert.deepEqual(selection.unmapped, [])
  })

  it('selects both app-client-ui projects for a renderer file and smoke:ui', () => {
    const selection = TestAffected.select(['app-client-ui/renderer/sessions/sessionsTree.tsx'], map)
    assert.deepEqual([...selection.runners.keys()], ['app-client-ui node', 'app-client-ui web'])
    assert.deepEqual(selection.runners.get('app-client-ui web'), ['renderer/sessions/sessionsTree.tsx'])
    assert.deepEqual(selection.smokes, ['smoke:ui'])
  })

  it('selects nothing for docs/ and .aidocs/ only and says so', () => {
    const paths = ['docs/architecture/test-tmpdir.md', '.aidocs/todo/x.mdext']
    const selection = TestAffected.select(paths, map)
    assert.equal(selection.runners.size, 0)
    assert.deepEqual(selection.smokes, [])
    assert.deepEqual(selection.ignored, paths)
    assert.match(TestAffected.describe(selection, paths.length), /nothing to run: only \.aidocs\/ or docs\/ changed/)
  })

  it('prints a file under no runner and no smoke as unmapped', () => {
    const selection = TestAffected.select(['THIRD-PARTY.md', 'lib-orchestrator/shared/pathSet.ts'], map)
    assert.deepEqual(selection.unmapped, ['THIRD-PARTY.md'])
    assert.match(TestAffected.describe(selection, 2), /unmapped \(no runner, no smoke\):\n {4}THIRD-PARTY\.md/)
  })

  it('runs a node:test runner whole and a vitest runner whole for a non-module file inside it', () => {
    const selection = TestAffected.select(['app-gateway/app/appHub.ts', 'lib-orchestrator/svn/fixtures/worktree/shape.json'], map)
    assert.equal(selection.runners.get('app-gateway'), 'all')
    assert.equal(selection.runners.get('lib-orchestrator'), 'all')
    assert.equal(selection.runners.has('app-orchestrator'), false, 'a fixture of another root is not in the importer module graph')
  })

  it('builds "vitest related" from the runner and drops deleted files', async () => {
    await mkdir(join(scratch, 'pkg'), { recursive: true })
    await writeFile(join(scratch, 'pkg', 'kept.ts'), '')
    const runner = { name: 'pkg', cwd: 'pkg', kind: 'vitest' as const, command: 'node', args: ['node_modules/vitest/vitest.mjs', 'run', '--project', 'web'], weight: 'light' as const }
    assert.deepEqual(TestAffected.runnerFor(runner, ['kept.ts', 'gone.ts'], scratch)?.args,
      ['node_modules/vitest/vitest.mjs', 'related', '--run', '--project', 'web', 'kept.ts'])
    assert.equal(TestAffected.runnerFor(runner, ['gone.ts'], scratch), null)
    assert.equal(TestAffected.runnerFor(runner, 'all', scratch), runner)
  })

  it('reads changed entries from svn status --xml', () => {
    const entry = (path: string, attributes: string) => `<entry\n   path="${path}">\n<wc-status\n   ${attributes}>\n</wc-status>\n</entry>`
    const xml = ['<?xml version="1.0" encoding="UTF-8"?>\n<status>\n<target\n   path=".">',
      entry('scripts\\checks\\new.ts', 'props="none"\n   item="unversioned"'),
      entry('CLAUDE.md', 'item="modified"\n   revision="1911"\n   props="none"'),
      entry('lib-orchestrator\\a&amp;b.ts', 'item="normal"\n   props="modified"'),
      entry('lib-orchestrator\\same.ts', 'item="normal"\n   props="none"'),
      entry('shared', 'item="external"\n   props="none"'),
      '</target>\n</status>'].join('\n')
    assert.deepEqual(TestAffected.parseStatus(xml), [
      { path: 'scripts/checks/new.ts', unversioned: true },
      { path: 'CLAUDE.md', unversioned: false },
      { path: 'lib-orchestrator/a&b.ts', unversioned: false },
    ])
    assert.throws(() => TestAffected.parseStatus(entry('x', 'item="sideways"')), /Unknown svn status item: sideways/)
  })

  it('refuses a map that names an unknown runner or leaves one out', async () => {
    const write = (value: unknown) => writeFile(join(scratch, 'configs', 'test-map.json'), JSON.stringify(value))
    await mkdir(join(scratch, 'configs'), { recursive: true })
    const runners = Object.fromEntries(TestAll.runnersConst.map((runner) => [runner.name, []]))
    await write({ ignore: [], runners: { ...runners, nope: [] }, smokes: {} })
    await assert.rejects(TestAffected.loadMap(scratch), /unknown runner nope/)
    await write({ ignore: [], runners: { ...runners, 'app-host': undefined }, smokes: {} })
    await assert.rejects(TestAffected.loadMap(scratch), /runner app-host has no path globs/)
    await write({ ignore: [], runners, smokes: { 'smoke:x': { paths: [] } } })
    await assert.rejects(TestAffected.loadMap(scratch), /smoke smoke:x needs/)
  })

  it('prints the selection with --dry-run and runs nothing', () => {
    const result = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/checks/test-affected.ts', '--dry-run', '--files', 'lib-orchestrator/worktrees/worktreeFinish.ts'],
      { cwd: root, encoding: 'utf8', windowsHide: true })
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /lib-orchestrator: vitest related to 1 files\n {4}worktrees\/worktreeFinish\.ts/)
    assert.match(result.stdout, /smokes: smoke:svn-worktree$/m)
    assert.doesNotMatch(result.stdout, /\[test-affected\] done|\[test-all\]|\[smoke:all\]/)
  })
})
