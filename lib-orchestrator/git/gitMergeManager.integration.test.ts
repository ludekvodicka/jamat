import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import type { GitResult } from './git.types'
import { GitInvoker } from './gitInvoker'
import { GitMergeManager } from './gitMergeManager'
import { GitWorktreeManager } from './gitWorktreeManager'

describe('lib-orchestrator/git/gitMergeManager', () => {
  describe('against a real git', () => {
    const created: string[] = []

    afterEach(() => {
      for (const directory of created.splice(0))
        rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    })

    function valueOf<T>(result: GitResult<T>): T {
      if (!result.ok) throw new Error(`${result.code}: ${result.detail}`)
      return result.value
    }

    async function commit(invoker: GitInvoker, cwd: string, message: string): Promise<void> {
      expect((await invoker.run(cwd, ['add', '--all'])).code).toBe(0)
      const committed = await invoker.run(cwd, [
        '-c', 'user.email=tester@example.com',
        '-c', 'user.name=Tester',
        '-c', 'commit.gpgsign=false',
        'commit', '--message', message,
      ])
      expect(committed.code, committed.stderr).toBe(0)
    }

    /** A project with its own repository and a worktree carrying committed work. */
    async function landable(invoker: GitInvoker) {
      const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'jamat-v3-merge-real-')))
      created.push(root)
      expect((await invoker.run(root, ['init', '-b', 'main'])).code).toBe(0)
      expect((await invoker.run(root, ['config', 'user.name', 'Merge Fixture'])).code).toBe(0)
      expect((await invoker.run(root, ['config', 'user.email', 'fixture@example.invalid'])).code).toBe(0)
      expect((await invoker.run(root, ['config', 'commit.gpgsign', 'false'])).code).toBe(0)
      writeFileSync(join(root, 'a.txt'), 'head\nmiddle\ntail\n', 'utf8')
      await commit(invoker, root, 'base')
      const facts = valueOf(await new GitWorktreeManager(invoker).create(root, 'Feature'))
      writeFileSync(join(facts.worktreePath, 'a.txt'), 'head\nCHANGED\ntail\n', 'utf8')
      writeFileSync(join(facts.worktreePath, 'b.txt'), 'new\n', 'utf8')
      await commit(invoker, facts.worktreePath, 'work')
      return { root, facts, merge: new GitMergeManager(invoker) }
    }

    async function skipWithoutGit(context: { skip: () => void }): Promise<GitInvoker> {
      const invoker = new GitInvoker()
      const version = await invoker.run(tmpdir(), ['--version'])
      if (version.failure !== null || version.code !== 0)
        context.skip()
      return invoker
    }

    it('names the files the last commit left with conflict markers, and a commit that settled them cleanly as none', { timeout: 120_000 }, async (context) => {
      const invoker = await skipWithoutGit(context)
      const { root, facts, merge } = await landable(invoker)
      expect(valueOf(await merge.contains(root, valueOf(await merge.revision(root))))).toBe(true)
      writeFileSync(join(facts.worktreePath, 'a.txt'), 'head\n<<<<<<< HEAD\nCHANGED\n=======\nother\n>>>>>>> main\ntail\n', 'utf8')
      writeFileSync(join(facts.worktreePath, 'doc.md'), 'Title\n=======\n', 'utf8')
      await commit(invoker, facts.worktreePath, 'resolved badly')
      expect(valueOf(await merge.markedFiles(facts.worktreePath))).toEqual(['a.txt'])
      writeFileSync(join(facts.worktreePath, 'a.txt'), 'head\nCHANGED\nother\ntail\n', 'utf8')
      await commit(invoker, facts.worktreePath, 'resolved')
      expect(valueOf(await merge.markedFiles(facts.worktreePath))).toEqual([])
    })

    /** The landing writes the session's work into the project's own files, with a merge commit. */
    it('lands the session branch in the project repository', { timeout: 120_000 }, async (context) => {
      const invoker = await skipWithoutGit(context)
      const { root, facts, merge } = await landable(invoker)

      expect(await merge.mergeToMain(facts.repositoryRoot, facts.branch))
        .toEqual({ ok: true, value: { conflict: false } })

      expect(readFileSync(join(root, 'a.txt'), 'utf8')).toContain('CHANGED')
      expect(readFileSync(join(root, 'b.txt'), 'utf8').trim()).toBe('new')
      expect(valueOf(await merge.isMerged(facts.repositoryRoot, facts.branch))).toBe(true)
      expect(valueOf(await merge.currentBranch(facts.repositoryRoot)).branch).toBe('main')
      expect(existsSync(join(root, '.checkpoints'))).toBe(false)
    })

    /**
     * A tracked file the user is editing right now. Git refuses in its own words, the base class
     * reads them as `dirty`, and the edit is still there afterwards.
     */
    it('leaves a locally edited file alone and reports dirty', { timeout: 120_000 }, async (context) => {
      const invoker = await skipWithoutGit(context)
      const { root, facts, merge } = await landable(invoker)
      writeFileSync(join(root, 'a.txt'), 'head\nLOCAL EDIT\ntail\n', 'utf8')

      const refused = await merge.mergeToMain(facts.repositoryRoot, facts.branch)

      expect(refused.ok).toBe(false)
      if (refused.ok) return
      expect(refused.code).toBe('dirty')
      expect(readFileSync(join(root, 'a.txt'), 'utf8')).toContain('LOCAL EDIT')
    })
  })
})
