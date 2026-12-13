import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { CheckpointLayout } from './checkpointLayout'
import { GitCheckpointStore } from './gitCheckpointStore'
import type { GitResult } from './git.types'
import { GitInvoker } from './gitInvoker'

describe('lib-orchestrator/git/gitCheckpointStore', () => {
  const created: string[] = []

  afterEach(() => {
    for (const directory of created.splice(0))
      rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })

  function temporaryDirectory(prefix: string): string {
    const directory = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)))
    created.push(directory)
    return resolve(directory)
  }

  const unixBeforeConst = 'alpha\nbeta\ngamma\n'
  const dosBeforeConst = 'alpha\r\nbeta\r\ngamma\r\n'
  const dosAfterConst = 'alpha\r\nbeta\r\ngamma\r\ndelta\r\n'

  function eolFixture(root: string): void {
    writeFileSync(join(root, 'unix.txt'), unixBeforeConst, 'utf8')
    writeFileSync(join(root, 'dos.txt'), dosBeforeConst, 'utf8')
  }

  function bytesOf(path: string): string {
    return readFileSync(path).toString('latin1')
  }

  function valueOf<T>(result: GitResult<T>): T {
    if (!result.ok) throw new Error(`${result.code}: ${result.detail}`)
    return result.value
  }

  async function convertLineEndings(invoker: GitInvoker, root: string, storeDir: string): Promise<void> {
    const set = await invoker.run(root, ['--git-dir', storeDir, 'config', 'core.autocrlf', 'true'])
    expect(set.code, set.stderr).toBe(0)
  }

  async function checkoutOf(invoker: GitInvoker, root: string, storeDir: string, name: string): Promise<string> {
    const checkout = join(root, '.worktrees', name)
    const added = await invoker.run(root, ['--git-dir', storeDir, 'worktree', 'add', '--detach', checkout, CheckpointLayout.branchConst])
    expect(added.code, added.stderr).toBe(0)
    return checkout
  }

  /**
   * A dozen real git subprocesses per case against a real working directory, so these are the
   * cases in this file that say their own budget, the way the real-git cases in gitMergeManager and
   * gitWorktreeManager already do. The first one measured 2 596 ms on an idle machine and 22 558,
   * 25 499 and 28 651 ms under twenty-four, thirty-two and forty-eight concurrent disk workers -
   * against a 30 s that read as a raise and was the package default restated, and that was seen to
   * time out at 30 242 ms. 120 s rather than something nearer those numbers because what a budget
   * catches is a wedged case, not a slow one. A timeout here also strands the working directory,
   * which afterEach then cannot remove while the abandoned git still holds it.
   */
  describe('against a real git', () => {
    it('creates a store a project can be checkpointed into, leaving the root without a .git', {
      timeout: 120_000,
    }, async () => {
      const root = temporaryDirectory('jamat-v3-store-real-')
      writeFileSync(join(root, 'a.txt'), 'v1\n', 'utf8')
      const store = new GitCheckpointStore(new GitInvoker())

      const checkpointed = await store.checkpoint(root, 'checkpoint: baseline')

      expect(checkpointed.ok).toBe(true)
      expect(existsSync(join(root, CheckpointLayout.storeRelativeConst, 'HEAD'))).toBe(true)
      expect(existsSync(join(root, '.git'))).toBe(false)

      const context = await store.contextOf(root)
      expect(context.ok).toBe(true)
      if (!context.ok) return
      const log = await new GitInvoker().run(root, [
        ...context.value.gitDirArgs, 'log', '--format=%an <%ae>|%s',
      ])
      expect(log.stdout.trim()).toBe(
        `${CheckpointLayout.authorNameConst} <${CheckpointLayout.authorEmailConst}>|checkpoint: baseline`,
      )

      // A second checkpoint over an unchanged tree is success without a new commit.
      const again = await store.checkpoint(root, 'checkpoint: unchanged')
      expect(again.ok).toBe(true)
      const count = await new GitInvoker().run(root, [...context.value.gitDirArgs, 'rev-list', '--count', 'HEAD'])
      expect(count.stdout.trim()).toBe('1')
    })

    it('keeps a mounted external administrative directory out of the store, and its source in', {
      timeout: 120_000,
    }, async () => {
      const root = temporaryDirectory('jamat-v3-store-svn-')
      // The shape that exposed the anchored rule: a project carrying its own .svn AND a mounted
      // svn:external carrying a second one, with no .gitignore of its own to supply the recursive
      // exclusion. Only the directory NAME reaches git, so real working copies are not needed here.
      mkdirSync(join(root, '.svn'), { recursive: true })
      mkdirSync(join(root, 'shared', 'blog', '.svn', 'pristine'), { recursive: true })
      writeFileSync(join(root, '.svn', 'wc.db'), 'root db\n', 'utf8')
      writeFileSync(join(root, 'shared', 'blog', '.svn', 'wc.db'), 'mount db\n', 'utf8')
      writeFileSync(join(root, 'shared', 'blog', '.svn', 'pristine', 'a.svn-base'), 'base\n', 'utf8')
      writeFileSync(join(root, 'shared', 'blog', 'models.py'), 'shared source\n', 'utf8')
      writeFileSync(join(root, 'main.py'), 'app source\n', 'utf8')
      const store = new GitCheckpointStore(new GitInvoker())

      expect((await store.checkpoint(root, 'checkpoint: with a mounted external')).ok).toBe(true)

      const context = await store.contextOf(root)
      expect(context.ok).toBe(true)
      if (!context.ok) return
      const tracked = await new GitInvoker().run(root, [...context.value.gitDirArgs, 'ls-files'])
      const paths = tracked.stdout.split('\n').map((line) => line.trim()).filter(Boolean)
      expect(paths.filter((path) => path.split('/').includes('.svn'))).toEqual([])
      expect(paths).toContain('shared/blog/models.py')
      expect(paths).toContain('main.py')
      // The administrative files are excluded, never removed: the store only ever declines to stage them.
      expect(existsSync(join(root, 'shared', 'blog', '.svn', 'wc.db'))).toBe(true)
      expect(existsSync(join(root, '.svn', 'wc.db'))).toBe(true)
      const seeded = readFileSync(join(root, CheckpointLayout.storeRelativeConst, 'info', 'exclude'), 'utf8')
      expect(seeded.split('\n')).toContain('.svn/')
      expect(seeded.split('\n')).not.toContain('/.svn/')
    })

    it('hands a checkout from the store the bytes the project holds', {
      timeout: 120_000,
    }, async () => {
      const root = temporaryDirectory('jamat-v3-store-eol-')
      eolFixture(root)
      const invoker = new GitInvoker()
      const store = new GitCheckpointStore(invoker)
      const storeDir = valueOf(await store.ensure(root)).storeDir
      await convertLineEndings(invoker, root, storeDir)

      expect((await store.checkpoint(root, 'checkpoint: line endings')).ok).toBe(true)
      const checkout = await checkoutOf(invoker, root, storeDir, 'eol')

      // The file nobody touched is the one a conversion rewrites end to end, and that is the damage:
      // a 59-line addition arrived for review as a 1733-line SVN diff.
      expect(bytesOf(join(checkout, 'unix.txt'))).toBe(unixBeforeConst)
      expect(bytesOf(join(checkout, 'dos.txt'))).toBe(dosBeforeConst)
    })

    it('repairs a store seeded before the rule', {
      timeout: 120_000,
    }, async () => {
      const root = temporaryDirectory('jamat-v3-store-eol-old-')
      eolFixture(root)
      const invoker = new GitInvoker()
      const storeDir = join(root, CheckpointLayout.storeRelativeConst)
      // Exactly what the seed produced before this rule existed: the excludes, no attributes, and
      // every blob converted on the way in by the conversion the store reads from its config.
      expect((await invoker.run(
        root,
        ['init', '--bare', '-b', CheckpointLayout.branchConst, storeDir],
      )).code).toBe(0)
      writeFileSync(
        join(storeDir, 'info', 'exclude'),
        `${CheckpointLayout.selfExcludesConst.join('\n')}\n`,
        'utf8',
      )
      await convertLineEndings(invoker, root, storeDir)
      const target = ['--git-dir', storeDir, '--work-tree', root]
      expect((await invoker.run(root, [...target, 'add', '-A'])).code).toBe(0)
      expect((await invoker.run(root, [
        ...target,
        '-c', `user.name=${CheckpointLayout.authorNameConst}`,
        '-c', `user.email=${CheckpointLayout.authorEmailConst}`,
        'commit', '--message', 'checkpoint before the rule',
      ])).code).toBe(0)
      const stale = join(root, '.worktrees', 'stale')
      expect((await invoker.run(root, [
        ...target, 'worktree', 'add', '-b', 'jamat/stale', stale, CheckpointLayout.branchConst,
      ])).code).toBe(0)
      // The old store really did convert, which is what makes the rest of this case mean anything.
      expect(bytesOf(join(stale, 'unix.txt'))).not.toBe(unixBeforeConst)

      const messages: string[] = []
      const store = new GitCheckpointStore(invoker, (message) => messages.push(message))
      expect((await store.checkpoint(root, 'the checkpoint that repairs it')).ok).toBe(true)

      expect(messages.join('\n')).toContain('byte-transparent')
      // The repair touches the index and nothing else: no file on disk and no earlier commit.
      expect(bytesOf(join(root, 'unix.txt'))).toBe(unixBeforeConst)
      expect(bytesOf(join(root, 'dos.txt'))).toBe(dosBeforeConst)
      const log = await invoker.run(root, [...target, 'log', '--format=%s'])
      expect(log.stdout.split('\n').map((line) => line.trim()))
        .toContain('checkpoint before the rule')

      writeFileSync(join(root, 'dos.txt'), dosAfterConst, 'utf8')
      expect((await store.checkpoint(root, 'a line appended after the repair')).ok).toBe(true)
      const checkout = await checkoutOf(invoker, root, storeDir, 'after-repair')
      expect(bytesOf(join(checkout, 'unix.txt'))).toBe(unixBeforeConst)
      expect(bytesOf(join(checkout, 'dos.txt'))).toBe(dosAfterConst)
    })
  })
})
