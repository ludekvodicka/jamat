import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import type { SessionRecordSvnAction } from '../../sessionManager/worktreeSessionRecords'
import { SvnResolverLauncher } from './svnResolverLauncher'
import { SvnResolverTiming } from './svnResolverTiming'
import { WorktreeStepLimits } from '../finish/worktreeStepLimits'

describe('lib-orchestrator/sessionManager/lifecycle/svnResolverLauncher', () => {
  const rootConst = 'Q:\\Work\\App\\.worktrees\\014-fix-login'
  const mainCopyConst = 'Q:\\Work\\App'
  const briefConst = 'L:\\logs\\s1\\a1-conflicts.txt'
  const created: string[] = []

  afterEach(() => {
    for (const directory of created.splice(0)) rmSync(directory, { recursive: true, force: true })
  })

  function directory(): string {
    const made = mkdtempSync(join(tmpdir(), 'jamat-v3-svn-resolver-'))
    created.push(made)
    return made
  }

  function action(overrides: Partial<SessionRecordSvnAction> = {}): SessionRecordSvnAction {
    return {
      kind: 'finish', actionId: 'a1', stage: 'resolving', runId: 'r1', root: rootConst, checks: [], checkCursor: 0, rootCursor: 0,
      rounds: { incoming: 0, outOfDate: 0, lock: 0 }, evidence: [], requestedBy: 'window', startedAt: 0,
      conflicts: { paths: ['a.txt'], before: ['a.txt'], at: 1_000 }, resolverSpent: true,
      ...overrides,
    }
  }

  it('drafts a resolver task that may write exactly the conflicted files and run no command (U18)', () => {
    const brief = SvnResolverLauncher.briefOf({ kind: 'update-main', title: '014 - fix login', root: mainCopyConst, paths: ['a.txt', 'src/b.ts'] })
    const draft = SvnResolverLauncher.draftOf({ parentId: 's1', root: mainCopyConst, paths: ['a.txt', 'src/b.ts'], brief, briefFile: briefConst })
    expect(draft).toEqual({
      kind: 'svn-resolver',
      title: 'Resolve conflicts App',
      cwd: mainCopyConst,
      readableDirs: ['L:\\logs\\s1'],
      prompt: expect.stringContaining(brief),
      questions: true,
      tools: [],
      policy: { shell: 'deny', writes: { paths: ['Q:\\Work\\App\\a.txt', 'Q:\\Work\\App\\src\\b.ts'] }, approvals: 'ask' },
      result: { kind: 'svn-resolution' },
      input: 'trusted',
      link: { parentSessionId: 's1', terminal: { permission: 'accept-edits',
        scriptOf: { sessionId: 's1', phase: 'after', scriptId: 'svn-resolve', name: 'resolver' } } },
    })
    expect(draft.prompt).toContain('report the paths you resolved')
  })

  it('writes a main-copy brief that keeps older conflicts out and a worktree brief that names the commit review', () => {
    const brief = SvnResolverLauncher.briefOf({ kind: 'update-main', title: '014 - fix login', root: mainCopyConst, paths: ['a.txt'] })
    expect(brief).toContain(`Main copy: ${mainCopyConst}`)
    expect(brief).toContain('local changes')
    expect(brief).toContain('shows the merge as a diff')
    expect(brief).not.toContain('commit review')

    const worktree = SvnResolverLauncher.briefOf({ kind: 'finish', title: '014 - fix login', root: rootConst, paths: ['a.txt', 'src/b.ts'] })
    expect(worktree).toContain('Session: 014 - fix login')
    expect(worktree).toContain(`Working copy: ${rootConst}`)
    expect(worktree).toContain('- a.txt\n- src/b.ts\n')
    expect(worktree).toMatch(/Run no command/)
    expect(worktree).not.toContain('\r')
  })

  it('marks an overdue UPDATE resolver with limit.reachedAt and respects keptUntil without stopping (D20)', () => {
    const limit = 1_000 + SvnResolverLauncher.limitMillisecondsConst
    expect(SvnResolverLauncher.overdue(action(), limit - 1)).toBe(false)
    expect(SvnResolverLauncher.overdue(action(), limit)).toBe(true)
    const marked = SvnResolverTiming.markReached(action(), limit)
    expect(marked.limit).toEqual({ role: 'resolver', runId: 'r1', startedAt: 1_000, reachedAt: limit })
    expect(marked.needs).toBeUndefined()
    expect(SvnResolverLauncher.overdue(marked, limit + 60_000)).toBe(false)
    const kept = { ...marked, limit: WorktreeStepLimits.kept(marked.limit!, limit) }
    expect(SvnResolverLauncher.overdue(kept, limit + SvnResolverLauncher.limitMillisecondsConst - 1)).toBe(false)
    expect(SvnResolverLauncher.overdue(kept, limit + SvnResolverLauncher.limitMillisecondsConst)).toBe(true)
    expect(SvnResolverLauncher.overdue(action({ verdict: { kind: 'succeeded' } }), limit + 1)).toBe(false)
    expect(SvnResolverLauncher.overdue(action({ needs: { kind: 'conflict', reason: 'x', at: 2 } }), limit + 1)).toBe(false)
    expect(SvnResolverLauncher.overdue(action({ stage: 'verifying' }), limit + 1)).toBe(false)
    expect(SvnResolverLauncher.overdue(action({ conflicts: undefined }), limit + 1)).toBe(false)
  })

  it('counts a file with a marker line, a binary file and a missing file as unresolved', async () => {
    const root = directory()
    mkdirSync(join(root, 'src'))
    writeFileSync(join(root, 'clean.txt'), 'one\n========\nheading\n==\n')
    writeFileSync(join(root, 'mine.txt'), 'one\n<<<<<<< .mine\ntwo\n')
    writeFileSync(join(root, 'base.txt'), 'one\r\n||||||| .r4\r\n')
    writeFileSync(join(root, 'middle.txt'), 'one\r\n=======\r\ntwo\r\n')
    writeFileSync(join(root, 'src', 'theirs.txt'), 'one\n>>>>>>> .r5')
    writeFileSync(join(root, 'binary.bin'), Buffer.from([1, 0, 2]))

    const paths = ['clean.txt', 'mine.txt', 'base.txt', 'middle.txt', 'src/theirs.txt', 'binary.bin', 'gone.txt']
    expect(await SvnResolverLauncher.markersIn(root, paths))
      .toEqual(['mine.txt', 'base.txt', 'middle.txt', 'src/theirs.txt', 'binary.bin', 'gone.txt'])
  })
})
