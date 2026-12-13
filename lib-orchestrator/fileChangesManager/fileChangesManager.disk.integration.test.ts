import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { CheckpointLayout } from '../git/checkpointLayout'
import { GitCheckpointStore } from '../git/gitCheckpointStore'
import type { GitResult } from '../git/git.types'
import { GitInvoker } from '../git/gitInvoker'
import { GitWorktreeManager } from '../git/gitWorktreeManager'
import { PathCompare } from '../shared/pathCompare'
import { SvnInvoker } from '../svn/svnInvoker'
import { SvnWorktreeManager } from '../svn/svnWorktreeManager'
import { FileDiffComputer } from './diff/fileDiffComputer'
import type {
  FileChangesSnapshot,
  FileChangesSnapshotResult,
  FileChangesWorkingTreeSnapshot,
  FileChangesWorkingTreeSnapshotResult,
  FileDiffData,
  FileDiffResult,
} from './fileChangesManagerApi.types'
import { FileChangesManager } from './fileChangesManager'

const svnOnPath = ['svn', 'svnadmin'].every((command) =>
  spawnSync(command, ['--version', '--quiet'], { windowsHide: true }).status === 0)

describe('lib-orchestrator/fileChangesManager/fileChangesManager over real git and svn', () => {
  let temporary = ''
  let root = ''

  beforeAll(() => {
    temporary = mkdtempSync(join(tmpdir(), 'jamat-file-changes-disk-'))
    root = realpathSync.native(temporary)
  })

  afterAll(() => {
    rmSync(temporary, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })

  function run(command: string, cwd: string, args: readonly string[]): string {
    return execFileSync(command, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  }

  function gitInit(directory: string): void {
    run('git', directory, ['init'])
    run('git', directory, ['config', 'user.name', 'File Changes Fixture'])
    run('git', directory, ['config', 'user.email', 'file-changes-fixture@example.invalid'])
    run('git', directory, ['config', 'commit.gpgsign', 'false'])
  }

  function manager(): FileChangesManager {
    return new FileChangesManager({
      diffExecutor: new FileDiffComputer(),
      transcriptResolver: { resolve: async () => null, subagentFiles: async () => [] },
    })
  }

  function snapshotOf(result: FileChangesSnapshotResult): FileChangesSnapshot {
    if (!result.ok) throw new Error(`listing refused with ${result.code}: ${result.detail}`)
    return result.value
  }

  function workingOf(result: FileChangesWorkingTreeSnapshotResult): FileChangesWorkingTreeSnapshot {
    if (!result.ok) throw new Error(`working listing refused with ${result.code}: ${result.detail}`)
    return result.value
  }

  function textOf(result: FileDiffResult): FileDiffData {
    if (!result.ok) throw new Error(`diff refused with ${result.code}: ${result.detail}`)
    if (result.kind !== 'text') throw new Error(`diff returned ${result.kind}: ${result.detail}`)
    return result.data
  }

  function gitValue<T>(result: GitResult<T>): T {
    if (!result.ok) throw new Error(`git ${result.code}: ${result.detail}`)
    return result.value
  }

  function lines(diff: FileDiffData, kind: 'add' | 'remove'): string[] {
    return diff.hunks.flatMap((hunk) => hunk.lines.filter((line) => line.kind === kind).map((line) => line.text))
  }

  it('reports an edited, a staged added, an untracked and a deleted file of a real Git main copy from a nested cwd', async () => {
    const repository = join(root, 'git')
    const cwd = join(repository, 'project')
    mkdirSync(join(cwd, 'src'), { recursive: true })
    writeFileSync(join(cwd, 'src', 'file.txt'), 'before\n', 'utf8')
    writeFileSync(join(cwd, 'src', 'gone.txt'), 'gone\n', 'utf8')
    gitInit(repository)
    run('git', repository, ['add', '.'])
    run('git', repository, ['commit', '-m', 'Initial Git state'])
    writeFileSync(join(cwd, 'src', 'file.txt'), 'after\n', 'utf8')
    unlinkSync(join(cwd, 'src', 'gone.txt'))
    writeFileSync(join(cwd, 'src', 'staged.txt'), 'staged\n', 'utf8')
    run('git', repository, ['add', 'project/src/staged.txt'])
    mkdirSync(join(cwd, 'new-directory'))
    const older = join(cwd, 'new-directory', 'older.txt')
    const newer = join(cwd, 'new-directory', 'newer.txt')
    writeFileSync(older, 'older\n', 'utf8')
    writeFileSync(newer, 'newer\n', 'utf8')
    utimesSync(older, 1_700_000_000, 1_700_000_000)
    utimesSync(newer, 1_700_000_100, 1_700_000_100)
    const instance = manager()

    const snapshot = snapshotOf(await instance.list(
      { sessionId: 'git', cwd, agent: null }, { preferredVcs: 'git', historyPageSize: 50 }))

    expect(snapshot.vcs.selected).toBe('git')
    expect(PathCompare.comparable(snapshot.vcs.root ?? '')).toBe(PathCompare.comparable(repository))
    const byPath = new Map(snapshot.entries.map((entry) => [entry.displayPath, entry]))
    expect(byPath.get('src/file.txt')).toEqual(expect.objectContaining({ status: 'modified', sources: expect.arrayContaining(['vcs']) }))
    expect(byPath.get('src/staged.txt')?.status).toBe('added')
    expect(byPath.get('src/gone.txt')?.status).toBe('deleted')
    expect(byPath.get('new-directory/newer.txt')?.status).toBe('untracked')
    expect(byPath.get('new-directory')?.nodeKind).toBe('directory')
    expect(typeof byPath.get('src/file.txt')?.modifiedAt).toBe('number')
    expect(byPath.get('new-directory/older.txt')?.modifiedAt).toBe(1_700_000_000_000)
    expect(byPath.get('new-directory')?.modifiedAt).toBe(1_700_000_100_000)
    expect(snapshot.history.groups.map((group) => group.baseline.kind)).toEqual(['git-commit'])

    const diff = textOf(await instance.diff({
      snapshotId: snapshot.snapshotId,
      fileId: byPath.get('src/file.txt')!.fileId,
      baselineId: snapshot.defaultBaseline!.baselineId,
    }))
    expect(lines(diff, 'remove')).toEqual(['before'])
    expect(lines(diff, 'add')).toEqual(['after'])
  })

  it('defaults a main copy to its existing checkpoint store and creates none where there is none', async () => {
    const project = join(root, 'checkpoint-main')
    const cwd = join(project, 'project')
    mkdirSync(cwd, { recursive: true })
    writeFileSync(join(cwd, 'file.txt'), 'checkpoint before\n', 'utf8')
    gitValue(await new GitCheckpointStore(new GitInvoker()).checkpoint(project, 'Checkpoint baseline'))
    writeFileSync(join(cwd, 'file.txt'), 'checkpoint after\n', 'utf8')
    const missing = join(root, 'checkpoint-missing')
    mkdirSync(missing)
    const instance = manager()

    const main = workingOf(await instance.workingTree({ sessionId: 'checkpoint', cwd, agent: null, worktree: null }, null))
    const bare = workingOf(await instance.workingTree({ sessionId: 'bare', cwd: missing, agent: null, worktree: null }, null))

    expect(main.source).toEqual(expect.objectContaining({ selected: 'checkpoint', available: ['checkpoint'] }))
    expect(main.entries).toContainEqual(expect.objectContaining({ displayPath: 'file.txt', status: 'modified' }))
    expect(bare.source.available).toEqual([])
    expect(existsSync(join(missing, CheckpointLayout.storeRelativeConst))).toBe(false)
  })

  it('reads a real Git worktree against the base it was cut at', async () => {
    const repository = join(root, 'git-worktree')
    mkdirSync(join(repository, 'project'), { recursive: true })
    writeFileSync(join(repository, 'project', 'file.txt'), 'git before\n', 'utf8')
    gitInit(repository)
    run('git', repository, ['add', '.'])
    run('git', repository, ['commit', '-m', 'Git worktree base'])
    const facts = gitValue(await new GitWorktreeManager(new GitInvoker()).create(repository, '014-source-fixture'))
    const cwd = join(facts.worktreePath, 'project')
    writeFileSync(join(cwd, 'file.txt'), 'worktree after\n', 'utf8')

    const working = workingOf(await manager().workingTree({
      sessionId: 'git-worktree',
      cwd,
      agent: null,
      worktree: { worktreePath: facts.worktreePath, repositoryRoot: facts.repositoryRoot, baseCommit: facts.baseCommit, kind: 'git' },
    }, null))

    expect(working.source).toEqual(expect.objectContaining({ selected: 'worktree-base', available: ['worktree-base'] }))
    expect(working.entries).toContainEqual(expect.objectContaining({ displayPath: 'file.txt' }))
  })

  describe.skipIf(!svnOnPath)('over svnadmin', () => {
    it('reports a real SVN main copy from a nested cwd: status, history, BASE diff and the current-only view', async () => {
      const repository = join(root, 'svn-repository')
      const workingCopy = join(root, 'svn-working-copy')
      const imported = join(root, 'svn-import')
      mkdirSync(join(imported, 'project', 'src'), { recursive: true })
      writeFileSync(join(imported, 'project', 'src', 'file.txt'), 'before\n', 'utf8')
      run('svnadmin', root, ['create', repository])
      const url = pathToFileURL(repository).href
      run('svn', root, ['import', imported, url, '-m', 'Initial SVN state', '--non-interactive'])
      run('svn', root, ['checkout', url, workingCopy, '--non-interactive'])
      const cwd = join(workingCopy, 'project')
      writeFileSync(join(cwd, 'src', 'file.txt'), 'after\n', 'utf8')
      mkdirSync(join(cwd, 'new-directory'))
      writeFileSync(join(cwd, 'new-directory', 'new.txt'), 'new\n', 'utf8')
      const instance = manager()

      const snapshot = snapshotOf(await instance.list(
        { sessionId: 'svn', cwd, agent: null }, { preferredVcs: 'svn', historyPageSize: 50 }))

      expect(snapshot.vcs.selected).toBe('svn')
      expect(PathCompare.comparable(snapshot.vcs.root ?? '')).toBe(PathCompare.comparable(workingCopy))
      const modified = snapshot.entries.find((entry) => entry.displayPath === 'src/file.txt')
      expect(modified?.status).toBe('modified')
      expect(snapshot.entries).toContainEqual(expect.objectContaining({ displayPath: 'new-directory', status: 'untracked' }))
      expect(snapshot.history.groups.map((group) => group.baseline.kind)).toContain('svn-revision')
      const diff = textOf(await instance.diff({
        snapshotId: snapshot.snapshotId, fileId: modified!.fileId, baselineId: snapshot.defaultBaseline!.baselineId,
      }))
      expect(lines(diff, 'remove')).toEqual(['before'])
      expect(lines(diff, 'add')).toEqual(['after'])

      const working = workingOf(await instance.workingTree({ sessionId: 'svn-working', cwd, agent: null, worktree: null }, 'svn'))
      expect(working.source).toEqual(expect.objectContaining({ selected: 'svn', available: ['svn'] }))
      expect(working.defaultBaseline?.kind).toBe('svn-base')
      expect(working.entries).toContainEqual(expect.objectContaining({ displayPath: 'src/file.txt' }))
    })

    it('reads an SVN worktree below a human .git through SVN BASE and its own store, never the owner\'s Git', async () => {
      const repository = join(root, 'svn-worktree-repository')
      const owner = join(root, 'svn-worktree-owner')
      const imported = join(root, 'svn-worktree-import')
      mkdirSync(join(imported, 'src'), { recursive: true })
      writeFileSync(join(imported, 'src', 'file.txt'), 'svn before\n', 'utf8')
      run('svnadmin', root, ['create', repository])
      const url = pathToFileURL(repository).href
      run('svn', root, ['import', imported, url, '-m', 'SVN worktree base', '--non-interactive'])
      run('svn', root, ['checkout', url, owner, '--non-interactive'])
      run('svn', owner, ['propset', 'svn:global-ignores', '.worktrees', '.', '--non-interactive'])
      gitInit(owner)
      run('git', owner, ['add', 'src'])
      run('git', owner, ['commit', '-m', 'The human Git beside the SVN copy'])
      const checkout = await new SvnWorktreeManager(new SvnInvoker()).create({ ownerDir: owner, folder: '015-svn-source-fixture' })
      if (!checkout.ok) throw new Error(`${checkout.code}: ${checkout.detail}`)
      const worktreePath = checkout.value.worktreePath
      writeFileSync(join(worktreePath, 'src', 'file.txt'), 'svn worktree after\n', 'utf8')
      const context = {
        sessionId: 'svn-worktree',
        cwd: worktreePath,
        agent: null,
        worktree: { worktreePath, repositoryRoot: owner, baseCommit: `r${checkout.value.baseRevision}`, kind: 'svn' as const },
      }
      const instance = manager()

      const plain = workingOf(await instance.workingTree(context, null))
      gitValue(await new GitCheckpointStore(new GitInvoker()).checkpoint(worktreePath, 'Checkpoint of the SVN worktree'))
      const stored = workingOf(await instance.workingTree(context, null))

      expect(plain.source).toEqual(expect.objectContaining({ selected: 'svn', available: ['svn'] }))
      expect(plain.entries).toContainEqual(expect.objectContaining({ displayPath: 'src/file.txt', status: 'modified' }))
      expect(stored.source).toEqual(expect.objectContaining({ selected: 'svn', available: ['svn', 'checkpoint'] }))
    })
  })
})
