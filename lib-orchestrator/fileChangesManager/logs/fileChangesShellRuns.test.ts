import { describe, expect, it } from 'vitest'

import { FileChangesShellRuns, type FileChangesShellMatch } from './fileChangesShellRuns'

describe('lib-orchestrator/fileChangesManager/logs/fileChangesShellRuns', () => {
  const run = (command: string) => ({ command, startedAt: 1_000, endedAt: 2_000 })
  const named = (command: string, path: string, match: FileChangesShellMatch = 'file') =>
    new FileChangesShellRuns([run(command)]).named(path, ['Q:/Project', 'Q:/'], match).length === 1

  it('finds a path written absolutely, in Git Bash form, or relative to a base', () => {
    expect(named('sed -i s/a/b/ Q:\\Project\\src\\a.ts', 'Q:/Project/src/a.ts')).toBe(true)
    expect(named('cd /q/Project && sed -i s/a/b/ /q/Project/src/a.ts', 'Q:/Project/src/a.ts')).toBe(true)
    expect(named("edit('src/a.ts', [])", 'Q:/Project/src/a.ts')).toBe(true)
    expect(named("edit('Project/src/a.ts', [])", 'Q:/Project/src/a.ts')).toBe(true)
  })

  it('does not take a longer name, a sibling with the same tail, or a relative name inside another path', () => {
    expect(named('cat src/a.ts.bak', 'Q:/Project/src/a.ts')).toBe(false)
    expect(named('cat src/data.ts', 'Q:/Project/src/a.ts')).toBe(false)
    expect(named('cat other/src/a.ts', 'Q:/Project/src/a.ts')).toBe(false)
    expect(named('cat src/a.ts.', 'Q:/Project/src/a.ts')).toBe(true)
  })

  it('matches subtree paths for unexpanded directories and exact directory names without matching sibling children', () => {
    expect(named('mkdir -p fresh/inner && cat > fresh/inner/x.ts', 'Q:/Project/fresh', 'subtree')).toBe(true)
    expect(named('cat > fresh/inner/x.ts', 'Q:/Project/fresh', 'file')).toBe(false)
    expect(named('node build.mjs gen/', 'Q:/Project/gen', 'directory')).toBe(true)
    expect(named('node build.mjs "gen/" --out', 'Q:/Project/gen', 'directory')).toBe(true)
    expect(named('cd Q:/Project/AppUi && pnpm build', 'Q:/Project/AppUi', 'directory')).toBe(true)
    expect(named('T=Q:/Project/.aidocs/temp/run/out && ls .aidocs/temp/build.log', 'Q:/Project/.aidocs', 'directory')).toBe(false)
  })

  it('takes a time inside the run, with the slack on both ends', () => {
    const slack = FileChangesShellRuns.slackMillisecondsConst
    expect(FileChangesShellRuns.ranAt([run('x')], 1_000 - slack)).toBe(true)
    expect(FileChangesShellRuns.ranAt([run('x')], 2_000 + slack)).toBe(true)
    expect(FileChangesShellRuns.ranAt([run('x')], 2_001 + slack)).toBe(false)
  })
})
