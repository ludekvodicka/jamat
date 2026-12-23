import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { afterAll, describe, expect, it } from 'vitest'

import { FileDiffComputer } from '../../../lib-orchestrator/fileChangesManager/diff/fileDiffComputer'
import { FileChangesManager } from '../../../lib-orchestrator/fileChangesManager/fileChangesManager'
import type { FileChangesWorkingTreeSnapshot } from '../../../lib-orchestrator/fileChangesManager/fileChangesManagerApi.types'
import { VcsStatusView } from '../../../lib-orchestrator/fileChangesManager/vcsStatusView'
import { GitCommitManager } from '../../../lib-orchestrator/git/gitCommitManager'
import { GitInvoker } from '../../../lib-orchestrator/git/gitInvoker'
import { CommandInvoker } from '../../../lib-orchestrator/shared/commandInvoker'
import type { CommandRunner } from '../../../lib-orchestrator/shared/commandInvoker.types'
import type { CommitProgress } from '../../../lib-orchestrator/shared/commitProgress.types'
import { SvnCommitManager } from '../../../lib-orchestrator/svn/svnCommitManager'
import { SvnInvoker } from '../../../lib-orchestrator/svn/svnInvoker'
import { VersioningCommitManager } from './versioningCommitManager'
import { VersioningCommitMessageStore } from './versioningCommitMessageStore'

const tools = ['svn', 'svnadmin', 'git'].every((command) => spawnSync(command, ['--version'], { stdio: 'ignore' }).status === 0)
const messageText = 'Commit selected files\n\nPříliš žluťoučký kůň\n'
const roots: string[] = []
afterAll(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

async function fixture(name: string) {
  const root = await realpath(await mkdtemp(join(tmpdir(), `jamat-commit-${name}-`)))
  roots.push(root)
  const gitInvoker = new GitInvoker()
  const svnInvoker = new SvnInvoker()
  const commits = new GitCommitManager(gitInvoker)
  const svnCommits = new SvnCommitManager(svnInvoker)
  const files = new FileChangesManager({ diffExecutor: new FileDiffComputer() })
  const message = join(root, 'message.txt')
  await writeFile(message, messageText, 'utf8')
  const run = async (runner: CommandRunner | GitInvoker, cwd: string, args: string[]): Promise<string> => {
    const result = await runner.run(cwd, args)
    if (result.failure !== null || result.code !== 0) throw new Error(result.stderr || JSON.stringify(result))
    return result.stdout
  }
  const svn = (cwd: string, args: string[]) => run(svnInvoker, cwd, args)
  const git = (cwd: string, args: string[]) => run(gitInvoker, cwd, args)
  const repository = async (directory: string): Promise<{ path: string; url: string }> => {
    const path = join(root, directory)
    const created = await new CommandInvoker().run({ command: 'svnadmin', args: ['create', path], cwd: root, env: process.env })
    if (created.failure !== null || created.code !== 0) throw new Error(created.stderr)
    return { path, url: pathToFileURL(path).href }
  }
  const context = (sessionId: string, cwd: string) => ({ sessionId, cwd, agent: null, worktree: null })
  let stores = 0
  const manager = (sessionId: string, cwd: string) => new VersioningCommitManager({
    messages: new VersioningCommitMessageStore(join(root, `messages-${stores++}.json`), (detail) => { throw new Error(detail) }),
    sessions: { worktreeAt: async () => null, workingContext: async () => ({ ok: true, value: context(sessionId, cwd) }) },
    vcsStatus: new VcsStatusView(),
    fileAccess: (_owner, snapshot, file) => files.fileAccess(snapshot, file),
    snapshotOf: (_owner, snapshot) => files.workingSnapshot(snapshot),
    git: commits, svn: svnCommits,
    tortoise: { open: async () => { throw new Error('Unexpected Tortoise fallback') } }, onChanged: () => {},
  })
  const tree = async (sessionId: string, cwd: string, vcs: 'svn' | 'git' = 'svn', path?: string): Promise<FileChangesWorkingTreeSnapshot> => {
    const read = await files.workingTree(context(sessionId, cwd), vcs, true, path)
    if (!read.ok) throw new Error(read.detail)
    return read.value
  }
  const review = async (reviewer: VersioningCommitManager, draftId: string, sessionId: string, cwd: string) => {
    reviewer.attach(draftId, 'owner')
    return reviewer.files('owner', draftId, await tree(sessionId, cwd))
  }
  const committed = (reviewer: VersioningCommitManager, draftId: string, snapshot: FileChangesWorkingTreeSnapshot,
    entries: readonly { fileId: string }[], extra: { includeExternals?: true } = {}) =>
    reviewer.run('owner', { draftId, snapshotId: snapshot.snapshotId, fileIds: entries.map((entry) => entry.fileId), message: messageText, ...extra })
  return { root, message, files, commits, svnCommits, svn, git, repository, manager, tree, review, committed }
}

const conflictedStatus = /tree-conflicted="true"|item="conflicted"/

describe.skipIf(!tools)('versioning commit flow over real Git and SVN', { timeout: 90_000 }, () => {
  it.concurrent('reads a literal-bracket Git file alone and reverts it with its index, a staged sibling kept', async () => {
    const f = await fixture('git')
    const root = join(f.root, 'git')
    await mkdir(root)
    await f.git(root, ['init'])
    await f.git(root, ['config', 'user.name', 'Commit Fixture'])
    await f.git(root, ['config', 'user.email', 'fixture@example.invalid'])
    await f.git(root, ['config', 'commit.gpgsign', 'false'])
    await f.git(root, ['config', 'core.autocrlf', 'false'])
    const selected = join(root, 'chosen [file].txt')
    const other = join(root, 'other.txt')
    await writeFile(selected, 'before\n')
    await writeFile(other, 'other before\n')
    await f.git(root, ['add', '-A'])
    await f.git(root, ['commit', '-F', f.message])
    await writeFile(selected, 'after\n')
    await writeFile(other, 'staged unrelated\n')
    await f.git(root, ['add', '--', 'other.txt'])
    const single = await f.tree('git-selection', root, 'git', selected)
    expect(single.entries.map((entry) => entry.path)).toEqual([selected])
    expect(single.defaultBaseline).not.toBeNull()
    expect(await f.files.diff({ snapshotId: single.snapshotId, fileId: single.entries[0].fileId,
      baselineId: single.defaultBaseline!.baselineId })).toMatchObject({ ok: true })
    await f.git(root, ['commit', '-F', f.message, '--', 'chosen [file].txt'])
    await writeFile(selected, 'staged change\n')
    await f.git(root, ['add', '--', ':(literal)chosen [file].txt'])
    await writeFile(selected, 'unstaged change\n')
    expect(await f.commits.revertFile(root, selected)).toMatchObject({ ok: true })
    expect((await readFile(selected, 'utf8')).replace(/\r\n/g, '\n')).toBe('after\n')
    expect(await f.git(root, ['show', ':chosen [file].txt'])).toBe('after\n')
    expect(await readFile(other, 'utf8')).toBe('staged unrelated\n')
    expect(await f.git(root, ['show', ':other.txt'])).toBe('staged unrelated\n')
    await f.git(root, ['rm', '--', ':(literal)chosen [file].txt'])
    expect(await f.commits.revertFile(root, selected)).toMatchObject({ ok: true })
    expect((await readFile(selected, 'utf8')).replace(/\r\n/g, '\n')).toBe('after\n')
  })

  it.concurrent('commits an exact SVN selection from a Git-filtered preview, reports progress and reverts literal @ paths', async () => {
    const f = await fixture('svn')
    const { url } = await f.repository('repository')
    const root = join(f.root, 'working')
    await f.svn(f.root, ['checkout', url, root])
    await f.git(root, ['init'])
    await writeFile(join(root, '.gitignore'), 'node_modules/\n.git/\n')
    await mkdir(join(root, 'deleted'))
    await writeFile(join(root, 'deleted', 'old.txt'), 'old\n')
    await writeFile(join(root, 'modified.txt'), 'before\n')
    await writeFile(join(root, 'untouched.txt'), 'before\n')
    for (const path of ['deleted', 'modified.txt', 'untouched.txt']) await f.svn(root, ['add', '--', path])
    await f.svn(root, ['commit', '--file', f.message, '--', 'deleted', 'modified.txt', 'untouched.txt'])
    await mkdir(join(root, 'new', 'nested'), { recursive: true })
    await mkdir(join(root, 'new', 'node_modules'), { recursive: true })
    await writeFile(join(root, 'new', 'nested', 'file@name.txt'), 'new\n')
    await writeFile(join(root, 'new', 'nested', 'unchecked.txt'), 'unchecked\n')
    await writeFile(join(root, 'new', 'node_modules', 'x.js'), 'ignored\n')
    await writeFile(join(root, 'modified.txt'), 'after\n')
    await writeFile(join(root, 'untouched.txt'), 'unselected\n')
    await f.svn(root, ['delete', '--', 'deleted'])
    const preview = await f.tree('smoke', root)
    const shown = preview.entries.map((entry) => entry.displayPath)
    expect(shown).toEqual(expect.arrayContaining(['new/nested/file@name.txt', 'new/nested/unchecked.txt']))
    expect(shown.filter((path) => path.includes('node_modules'))).toEqual([])
    const newFile = preview.entries.find((entry) => entry.displayPath === 'new/nested/file@name.txt')!
    expect(await f.files.diff({ snapshotId: preview.snapshotId, fileId: newFile.fileId, baselineId: preview.defaultBaseline!.baselineId }))
      .toMatchObject({ ok: true, kind: 'text' })
    const selected = new Set(['modified.txt', 'new', 'new/nested', 'new/nested/file@name.txt', 'deleted'])
    const progress: CommitProgress[] = []
    const result = await f.svnCommits.commit(root, preview.entries.filter((entry) => selected.has(entry.displayPath))
      .map((entry) => ({ absolutePath: entry.path, nodeKind: entry.nodeKind, status: entry.status })), f.message, (value) => progress.push(value))
    if (!result.ok) throw new Error(result.detail)
    expect(progress).toContainEqual(expect.objectContaining({ stage: 'sending', completed: selected.size }))
    expect(progress).toContainEqual(expect.objectContaining({ stage: 'transmitting', completed: 2, total: null }))
    expect(progress.at(-1)?.stage).toBe('verifying')
    const listing = await f.svn(root, ['list', '--recursive', url])
    expect(listing).toContain('new/nested/file@name.txt')
    expect(listing).not.toContain('node_modules')
    expect(listing).not.toContain('unchecked.txt')
    expect((await f.svn(root, ['status', '--', 'new/nested/unchecked.txt'])).trim()).toMatch(/^\?/)
    expect(listing).not.toContain('deleted')
    expect(await f.svn(root, ['cat', '-r', 'BASE', 'untouched.txt'])).toBe('before\n')
    expect(await f.svn(root, ['log', '--xml', '-r', 'HEAD'])).toContain('Příliš žluťoučký kůň')

    await rm(join(root, '.git'), { recursive: true, force: true })
    await mkdir(join(root, 'recursive', 'child'), { recursive: true })
    await writeFile(join(root, 'recursive', 'child', 'plain.txt'), 'recursive\n')
    await writeFile(join(root, 'recursive', 'child', 'unchecked.txt'), 'unchecked\n')
    await writeFile(join(root, 'recursive', 'child', 'ignored.skip'), 'ignored\n')
    await f.svn(root, ['propset', 'svn:global-ignores', '*.skip', '--', '.'])
    const noGit = await f.tree('smoke', root)
    const noGitShown = noGit.entries.map((entry) => entry.displayPath)
    expect(noGitShown).toEqual(expect.arrayContaining(['recursive/child/plain.txt', 'recursive/child/unchecked.txt']))
    expect(noGitShown.filter((path) => path.endsWith('ignored.skip'))).toEqual([])
    expect((await f.tree('smoke', root, 'svn', join(root, 'recursive', 'child', 'ignored.skip'))).entries).toEqual([])
    const recursive = await f.svnCommits.commit(root, noGit.entries
      .filter((entry) => ['recursive', 'recursive/child', 'recursive/child/plain.txt'].includes(entry.displayPath))
      .map((entry) => ({ absolutePath: entry.path, nodeKind: entry.nodeKind, status: entry.status })), f.message)
    if (!recursive.ok) throw new Error(recursive.detail)
    const noGitListing = await f.svn(root, ['list', '--recursive', url])
    expect(noGitListing).toContain('recursive/child/plain.txt')
    expect(noGitListing).not.toContain('recursive/child/unchecked.txt')
    expect(await readFile(f.message, 'utf8')).toBe(messageText)

    const path = join(root, 'new', 'nested', 'file@name.txt')
    await writeFile(path, 'edited\n')
    await f.svn(root, ['propset', 'review-test', 'changed', '--', `${path}@`])
    expect(await f.svnCommits.revertFile(root, path)).toMatchObject({ ok: true })
    expect(await readFile(path, 'utf8')).toBe('new\n')
    expect((await f.svn(root, ['status', '--', `${path}@`])).trim()).toBe('')
    expect(await readFile(join(root, 'untouched.txt'), 'utf8')).toBe('unselected\n')
    await f.svn(root, ['delete', '--', `${path}@`])
    expect(await f.svnCommits.revertFile(root, path)).toMatchObject({ ok: true })
    expect(await readFile(path, 'utf8')).toBe('new\n')
  })

  it.concurrent.each([{ staged: false }, { staged: true }])('lands one revision with the new files of a first project commit (staged: $staged)', async ({ staged }) => {
    const f = await fixture(staged ? 'staged-project' : 'new-project')
    const { url } = await f.repository('repository')
    const working = join(f.root, 'working')
    await f.svn(f.root, ['checkout', url, working])
    const name = staged ? 'StagedProject' : 'NewProject'
    const project = join(working, name)
    await mkdir(join(project, 'src'), { recursive: true })
    const source = join(project, 'src', 'main.ts')
    await writeFile(source, 'export const ready = true\n')
    await f.svn(working, ['add', '--depth', staged ? 'infinity' : 'empty', '--', `${project}@`])
    const manager = f.manager('new-project', project)
    const prepared = await manager.prepare('new-project', 'svn', project, null)
    if (!prepared.ok) throw new Error(prepared.detail)
    expect(prepared.value.scopeRoot).toBe(project)
    const snapshot = await f.review(manager, prepared.value.draftId, 'new-project', project)
    const result = await f.committed(manager, prepared.value.draftId, snapshot, snapshot.entries)
    expect(result).toMatchObject({ ok: true, revision: '1' })
    expect(await f.svn(project, ['cat', `${url}/${name}/src/main.ts`])).toBe('export const ready = true\n')
    const log = await f.svn(working, ['log', '--xml', '--verbose', '-r', '1', url])
    expect([...log.matchAll(/action="A"[^>]*>([^<]+)</g)].map((match) => match[1]).sort())
      .toEqual([`/${name}`, `/${name}/src`, `/${name}/src/main.ts`])
    expect(manager.status(prepared.value.draftId)?.committedPaths).toContain(source)
    expect((await f.svn(project, ['status'])).trim()).toBe('')
    manager.release(prepared.value.draftId, 'owner')
  })

  it.concurrent('commits main and external working copies in one review, then property-only and mixed selections', async () => {
    const f = await fixture('externals')
    const main = await f.repository('main-repository')
    const external = await f.repository('external-repository')
    const seed = join(f.root, 'external-seed')
    await f.svn(f.root, ['checkout', external.url, seed])
    for (const name of ['a', 'b']) {
      await mkdir(join(seed, name))
      await writeFile(join(seed, name, 'file@name.txt'), `${name} base\n`)
    }
    await f.svn(seed, ['add', 'a', 'b'])
    await f.svn(seed, ['commit', '--file', f.message])
    const working = join(f.root, 'main-working')
    await f.svn(f.root, ['checkout', main.url, working])
    const scope = join(working, 'project')
    await mkdir(scope)
    await writeFile(join(scope, 'main.txt'), 'main base\n')
    await writeFile(join(working, 'sibling.txt'), 'sibling base\n')
    await f.svn(working, ['add', 'project', 'sibling.txt'])
    await f.svn(scope, ['propset', 'svn:externals', `${external.url}/a a\n${external.url}/b b`, '.'])
    await f.svn(working, ['commit', '--file', f.message])
    await f.svn(working, ['update'])
    await writeFile(join(scope, 'main.txt'), 'main changed\n')
    await writeFile(join(working, 'sibling.txt'), 'sibling uncommitted\n')
    for (const name of ['a', 'b']) await writeFile(join(scope, name, 'file@name.txt'), `${name} changed\n`)
    await mkdir(join(scope, 'b', 'new'))
    await writeFile(join(scope, 'b', 'new', 'selected.txt'), 'selected new\n')
    await writeFile(join(scope, 'b', 'new', 'unchecked.txt'), 'unselected new\n')
    const snapshot = await f.tree('batch', scope)
    expect(snapshot.externalRoots).toHaveLength(2)
    for (const name of ['a', 'b']) {
      const entry = snapshot.entries.find((item) => item.displayPath === `${name}/file@name.txt`)!
      const request = { snapshotId: snapshot.snapshotId, fileId: entry.fileId, baselineId: snapshot.defaultBaseline!.baselineId }
      expect(await f.files.readBaseline(request)).toMatchObject({ ok: true, kind: 'content', content: `${name} base\n` })
      expect(await f.files.diff(request)).toMatchObject({ ok: true })
      const single = await f.tree('batch', scope, 'svn', entry.path)
      expect(single.entries).toHaveLength(1)
      expect(await f.files.readBaseline({ snapshotId: single.snapshotId, fileId: single.entries[0].fileId,
        baselineId: single.defaultBaseline!.baselineId })).toMatchObject({ ok: true, kind: 'content', content: `${name} base\n` })
    }
    const manager = f.manager('batch', scope)
    const draft = await manager.prepare('batch', 'svn', scope, null)
    if (!draft.ok) throw new Error(draft.detail)
    manager.attach(draft.value.draftId, 'owner')
    const selected = ['main.txt', 'a/file@name.txt', 'b/file@name.txt', 'b/new/selected.txt']
    const result = await f.committed(manager, draft.value.draftId, snapshot,
      snapshot.entries.filter((entry) => selected.includes(entry.displayPath)), { includeExternals: true })
    if (!result.ok) throw new Error(result.detail)
    expect(result.revision.split(', ')).toHaveLength(3)
    expect(await f.svn(scope, ['cat', '-r', 'BASE', 'main.txt'])).toBe('main changed\n')
    expect(await f.svn(scope, ['cat', '-r', 'BASE', 'a/file@name.txt@'])).toBe('a changed\n')
    expect(await f.svn(scope, ['cat', '-r', 'BASE', 'b/file@name.txt@'])).toBe('b changed\n')
    expect(await f.svn(scope, ['cat', '-r', 'BASE', 'b/new/selected.txt'])).toBe('selected new\n')
    expect((await f.svn(scope, ['status', 'b/new/unchecked.txt'])).trim()).toMatch(/^\?/)
    expect(await f.svn(working, ['cat', '-r', 'BASE', 'sibling.txt'])).toBe('sibling base\n')
    expect(await f.svn(scope, ['log', '--xml', '-r', 'HEAD', main.url])).toContain('Příliš')
    expect(await f.svn(scope, ['log', '--xml', '-r', 'HEAD', external.url])).toContain('Příliš')
    manager.release(draft.value.draftId, 'owner')
    expect(manager.status(draft.value.draftId)?.state).toBe('committed')

    await f.svn(working, ['update'])
    await f.svn(scope, ['propset', 'svn:externals', `${external.url}/a a`, '.'])
    await f.svn(scope, ['propset', 'review-note', 'external properties', 'a'])
    await writeFile(join(scope, 'main.txt'), 'unchecked main edit\n')
    await writeFile(join(scope, 'a', 'file@name.txt'), 'unchecked external edit\n')
    const propertyPreview = await f.tree('batch', scope)
    const properties = propertyPreview.entries.filter((entry) => entry.nodeKind === 'directory' && entry.status === 'modified')
    expect(properties.map((entry) => entry.path).sort()).toEqual([scope, join(scope, 'a')].sort())
    const propertyDraft = await manager.prepare('batch', 'svn', scope, null)
    if (!propertyDraft.ok) throw new Error(propertyDraft.detail)
    manager.attach(propertyDraft.value.draftId, 'owner')
    const propertyCommit = await f.committed(manager, propertyDraft.value.draftId, propertyPreview, properties, { includeExternals: true })
    if (!propertyCommit.ok) throw new Error(propertyCommit.detail)
    expect(propertyCommit.revision.split(', ')).toHaveLength(2)
    expect((await f.svn(scope, ['propget', 'svn:externals', '-r', 'BASE', '.'])).trim()).toBe(`${external.url}/a a`)
    expect((await f.svn(scope, ['propget', 'review-note', '-r', 'BASE', 'a'])).trim()).toBe('external properties')
    expect(await f.svn(scope, ['cat', '-r', 'BASE', 'main.txt'])).toBe('main changed\n')
    expect(await f.svn(scope, ['cat', '-r', 'BASE', 'a/file@name.txt@'])).toBe('a changed\n')
    expect(await readFile(join(scope, 'main.txt'), 'utf8')).toBe('unchecked main edit\n')
    expect(await readFile(join(scope, 'a', 'file@name.txt'), 'utf8')).toBe('unchecked external edit\n')
    manager.release(propertyDraft.value.draftId, 'owner')

    await f.svn(scope, ['propset', 'svn:externals', `${external.url}/a a\n${external.url}/b b`, '.'])
    await f.svn(scope, ['propset', 'review-note', 'mixed external properties', 'a'])
    const mixedPreview = await f.tree('batch', scope)
    const mixedPaths = [scope, join(scope, 'main.txt'), join(scope, 'a'), join(scope, 'a', 'file@name.txt')]
    const mixedEntries = mixedPreview.entries.filter((entry) => mixedPaths.includes(entry.path))
    expect(mixedEntries).toHaveLength(4)
    const mixedDraft = await manager.prepare('batch', 'svn', scope, null)
    if (!mixedDraft.ok) throw new Error(mixedDraft.detail)
    manager.attach(mixedDraft.value.draftId, 'owner')
    const mixedCommit = await f.committed(manager, mixedDraft.value.draftId, mixedPreview, mixedEntries, { includeExternals: true })
    if (!mixedCommit.ok) throw new Error(mixedCommit.detail)
    expect((await f.svn(scope, ['propget', 'svn:externals', '-r', 'HEAD', `${main.url}/project`])).replace(/\r\n/g, '\n').trim())
      .toBe(`${external.url}/a a\n${external.url}/b b`)
    expect((await f.svn(scope, ['propget', 'review-note', '-r', 'HEAD', `${external.url}/a`])).trim()).toBe('mixed external properties')
    expect(mixedCommit.revision.split(', ')).toHaveLength(2)
    expect(await f.svn(scope, ['cat', '-r', 'HEAD', `${main.url}/project/main.txt`])).toBe('unchecked main edit\n')
    expect(await f.svn(scope, ['cat', '-r', 'HEAD', `${external.url}/a/file@name.txt@`])).toBe('unchecked external edit\n')
    const lastChanged = (path: string) => f.svn(scope, ['info', '--show-item', 'last-changed-revision', path])
    expect(await lastChanged(scope)).toBe(await lastChanged(join(scope, 'main.txt')))
    expect(await lastChanged(join(scope, 'a'))).toBe(await lastChanged(`${join(scope, 'a', 'file@name.txt')}@`))
    expect((await f.svn(scope, ['status', 'b/new/unchecked.txt'])).trim()).toMatch(/^\?/)
    expect(await f.svn(working, ['cat', '-r', 'HEAD', `${main.url}/sibling.txt`])).toBe('sibling base\n')
    expect(await readFile(join(working, 'sibling.txt'), 'utf8')).toBe('sibling uncommitted\n')
    manager.release(mixedDraft.value.draftId, 'owner')
  })

  it.concurrent('updates the out-of-date directory SVN named alone, then postpones a conflicting update for review', async () => {
    const f = await fixture('update')
    const { url } = await f.repository('repository')
    const root = join(f.root, 'working')
    const other = join(f.root, 'other')
    const scope = join(root, 'scope@name')
    await f.svn(f.root, ['checkout', url, root])
    await mkdir(scope)
    await mkdir(join(root, 'sibling'))
    await writeFile(join(scope, 'local.txt'), 'before\n')
    await writeFile(join(scope, 'remote.txt'), 'before\n')
    await writeFile(join(root, 'sibling', 'file.txt'), 'before\n')
    await f.svn(root, ['add', '--', 'scope@name@', 'sibling'])
    await f.svn(root, ['propset', 'svn:externals', '^/sibling external', '--', 'scope@name@'])
    await f.svn(root, ['commit', '--file', f.message])
    await f.svn(root, ['update'])
    await f.svn(f.root, ['checkout', '--ignore-externals', url, other])
    await f.svn(scope, ['propset', 'local-note', 'mine', '--', '.'])
    await writeFile(join(scope, 'local.txt'), 'mine\n')
    await f.svn(other, ['propset', 'remote-note', 'theirs', '--', 'scope@name@'])
    await writeFile(join(other, 'scope@name', 'remote.txt'), 'remote change\n')
    await writeFile(join(other, 'sibling', 'file.txt'), 'sibling change\n')
    await f.svn(other, ['commit', '--file', f.message])
    const targets = [
      { absolutePath: scope, nodeKind: 'directory' as const, status: 'modified' as const },
      { absolutePath: join(scope, 'local.txt'), nodeKind: 'file' as const, status: 'modified' as const },
    ]
    const rejected = await f.svnCommits.commit(scope, targets, f.message)
    expect(rejected).toMatchObject({ ok: false, code: 'out-of-date' })
    if (rejected.ok) throw new Error('The stale directory commit was accepted')
    const updated = await f.svnCommits.updateOutOfDate(scope, rejected.detail, [scope, join(scope, 'local.txt')])
    if (!updated.ok) throw new Error(updated.detail)
    expect((await f.svn(scope, ['propget', 'remote-note', '--', '.'])).trim()).toBe('theirs')
    expect(await readFile(join(scope, 'remote.txt'), 'utf8')).toBe('before\n')
    expect(await readFile(join(scope, 'local.txt'), 'utf8')).toBe('mine\n')
    expect(await readFile(join(root, 'sibling', 'file.txt'), 'utf8')).toBe('before\n')
    expect(await readFile(join(scope, 'external', 'file.txt'), 'utf8')).toBe('before\n')
    expect(await f.svnCommits.commit(scope, targets, f.message)).toMatchObject({ ok: true })

    await f.svn(scope, ['changelist', 'review', '--', 'local.txt'])
    await writeFile(join(scope, 'local.txt'), 'mine again\n')
    await f.svn(scope, ['propset', 'local-note', 'mine again', '--', '.'])
    await f.svn(other, ['update'])
    await writeFile(join(other, 'scope@name', 'local.txt'), 'theirs\n')
    await f.svn(other, ['propset', 'local-note', 'theirs', '--', 'scope@name@'])
    await f.svn(other, ['commit', '--file', f.message])
    const conflicted = await f.svnCommits.updateOutOfDate(scope,
      `svn: E155011: File '${join(scope, 'local.txt')}' is out of date\nsvn: E155011: Directory '${scope}' is out of date`, [scope, join(scope, 'local.txt')])
    expect(conflicted.ok).toBe(false)
    if (conflicted.ok) throw new Error('The conflicting update was accepted')
    expect(conflicted.detail).toContain('local.txt')
    expect(conflicted.detail).toContain('scope@name')
    expect(await f.svn(scope, ['status', '--xml', '--ignore-externals'])).toContain('conflicted')
  })

  it.concurrent('commits explicit file scopes across projects, nested checkouts and excluded nodes in one revision each', async () => {
    const f = await fixture('selection')
    const { url } = await f.repository('repository')
    const working = join(f.root, 'working')
    const origin = join(f.root, 'session-origin')
    await mkdir(origin)
    await f.svn(f.root, ['checkout', url, working])
    for (const name of ['selected@file.txt', 'deleted.txt', 'unchecked.txt']) await writeFile(join(working, name), 'base\n')
    for (const project of ['ProjectOne', 'ProjectTwo', 'ProjectThree', 'ProjectFour']) {
      await mkdir(join(working, project))
      await writeFile(join(working, project, 'Dockerfile'), 'FROM base\n')
      await writeFile(join(working, project, 'unselected.txt'), 'base\n')
    }
    await f.svn(working, ['add', '--', 'selected@file.txt@', 'deleted.txt', 'unchecked.txt', 'ProjectOne', 'ProjectTwo', 'ProjectThree', 'ProjectFour'])
    await f.svn(working, ['commit', '--file', f.message])
    const selected = join(working, 'selected@file.txt')
    await writeFile(selected, 'selected edit\n')
    await writeFile(join(working, 'unchecked.txt'), 'unchecked edit\n')
    const manager = f.manager('selection', origin)
    const review = async (paths: readonly string[], absent: readonly string[] = []): Promise<string> => {
      const prepared = await manager.prepare('selection', 'svn', null, null, paths)
      if (!prepared.ok) throw new Error(prepared.detail)
      const snapshot = await f.review(manager, prepared.value.draftId, 'selection', prepared.value.scopeRoot)
      const checked = manager.checkedPaths('owner', prepared.value.draftId, snapshot) ?? []
      expect(snapshot.entries.map((entry) => entry.path)).not.toContain(join(working, 'unchecked.txt'))
      expect(checked).not.toContain(join(working, 'unchecked.txt'))
      for (const path of paths.filter((path) => !absent.includes(path))) {
        const single = await f.tree('selection', prepared.value.scopeRoot, 'svn', path)
        expect(single.entries.map((entry) => entry.path)).toEqual([path])
        expect(single.entries[0].status).toBe(snapshot.entries.find((entry) => entry.path === path)?.status)
        expect(single.defaultBaseline).not.toBeNull()
        expect(await f.files.diff({ snapshotId: single.snapshotId, fileId: single.entries[0].fileId,
          baselineId: single.defaultBaseline!.baselineId })).toMatchObject({ ok: true })
      }
      const result = await f.committed(manager, prepared.value.draftId, snapshot, snapshot.entries.filter((entry) => checked.includes(entry.path)))
      if (!result.ok) throw new Error(result.detail)
      const revision = manager.status(prepared.value.draftId)?.revision
      if (revision === null || revision === undefined) throw new Error('The completed review has no revision')
      manager.release(prepared.value.draftId, 'owner')
      const status = manager.status(prepared.value.draftId)
      expect(status?.paths).toEqual(expect.arrayContaining([...paths]))
      for (const path of paths) expect(status?.committedPaths?.includes(path)).toBe(!absent.includes(path))
      return revision
    }
    await review([selected])
    expect(await f.svn(working, ['cat', '-r', 'BASE', 'selected@file.txt@'])).toBe('selected edit\n')
    expect((await f.tree('selection', working, 'svn', selected)).entries).toEqual([])
    expect((await f.svn(working, ['status', 'unchecked.txt'])).trim()).toMatch(/^M/)

    const fresh = join(working, 'new', 'nested', 'selected.txt')
    await mkdir(join(working, 'new', 'nested'), { recursive: true })
    await writeFile(fresh, 'new selected\n')
    await writeFile(join(working, 'new', 'nested', 'unchecked.txt'), 'new unchecked\n')
    const deleted = join(working, 'deleted.txt')
    await rm(deleted)
    await review([fresh, deleted])
    expect(await f.svn(working, ['cat', '-r', 'BASE', 'new/nested/selected.txt'])).toBe('new selected\n')
    expect(await f.svn(working, ['list'])).not.toContain('deleted.txt')
    expect((await f.svn(working, ['status', 'new/nested/unchecked.txt'])).trim()).toMatch(/^\?/)
    expect(await f.svn(working, ['cat', '-r', 'BASE', 'unchecked.txt'])).toBe('base\n')

    const batch = ['ProjectOne', 'ProjectTwo'].map((project) => join(working, project, 'Dockerfile'))
    for (const file of batch) await writeFile(file, 'FROM updated\n')
    await writeFile(join(working, 'ProjectTwo', 'unselected.txt'), 'unrelated work\n')
    const head = async () => Number(await f.svn(working, ['info', '--show-item', 'revision', url]))
    const before = await head()
    expect(Number(await review(batch))).toBe(before + 1)
    expect(await f.svn(working, ['cat', '-r', 'BASE', 'ProjectOne/Dockerfile'])).toBe('FROM updated\n')
    expect(await f.svn(working, ['cat', '-r', 'BASE', 'ProjectTwo/Dockerfile'])).toBe('FROM updated\n')
    expect(await f.svn(working, ['cat', '-r', 'BASE', 'ProjectTwo/unselected.txt'])).toBe('base\n')
    expect(await readFile(join(working, 'ProjectTwo', 'unselected.txt'), 'utf8')).toBe('unrelated work\n')

    await writeFile(selected, 'second selected edit\n')
    const partialRevision = await review([selected, batch[0]], [batch[0]])
    const changedPaths = await f.svn(working, ['log', '--xml', '--verbose', '-r', partialRevision, url])
    expect(changedPaths).toContain('/selected@file.txt')
    expect(changedPaths).not.toContain('/ProjectOne/Dockerfile')

    await rename(join(working, 'ProjectThree'), join(f.root, 'original-project'))
    const standalone = join(f.root, 'standalone-project')
    await f.svn(f.root, ['checkout', `${url}/ProjectThree`, standalone])
    await rename(standalone, join(working, 'ProjectThree'))
    expect((await f.svn(working, ['info', '--show-item', 'wc-root', 'ProjectThree'])).trim().replaceAll('\\', '/'))
      .toBe(join(working, 'ProjectThree').replaceAll('\\', '/'))
    const nestedBatch = ['ProjectOne', 'ProjectThree'].map((project) => join(working, project, 'Dockerfile'))
    for (const file of nestedBatch) await writeFile(file, 'FROM nested\n')
    const nestedBefore = await head()
    expect(Number(await review(nestedBatch))).toBe(nestedBefore + 1)
    expect(await f.svn(working, ['cat', '-r', 'BASE', 'ProjectOne/Dockerfile'])).toBe('FROM nested\n')
    expect(await f.svn(working, ['cat', '-r', 'BASE', 'ProjectThree/Dockerfile'])).toBe('FROM nested\n')

    // A group working copy leaves a project to its own checkout by excluding the node: group status
    // never walks into it, and the review once reported that project's files as committed (#28).
    await f.svn(working, ['update', '--set-depth', 'exclude', '--', 'ProjectFour'])
    await f.svn(f.root, ['checkout', `${url}/ProjectFour`, join(working, 'ProjectFour')])
    const excludedBatch = [join(working, 'ProjectOne', 'Dockerfile'), join(working, 'ProjectFour', 'Dockerfile'),
      join(working, 'ProjectFour', 'added.txt')]
    for (const file of excludedBatch) await writeFile(file, 'FROM excluded\n')
    const excludedLog = await f.svn(working, ['log', '--verbose', '-r', await review(excludedBatch), url])
    for (const path of ['/ProjectOne/Dockerfile', '/ProjectFour/Dockerfile', '/ProjectFour/added.txt']) expect(excludedLog).toContain(path)
    expect((await f.svn(join(working, 'ProjectFour'), ['status'])).trim()).toBe('')

    const other = join(f.root, 'other')
    await f.svn(f.root, ['checkout', url, other])
    await writeFile(join(other, 'selected@file.txt'), 'remote selected\n')
    await writeFile(join(other, 'unchecked.txt'), 'remote unchecked\n')
    await f.svn(other, ['commit', '--file', f.message])
    expect(await f.svnCommits.updateOutOfDate(working, `svn: E155011: File '${selected}' is out of date`, [selected])).toMatchObject({ ok: true })
    expect(await readFile(selected, 'utf8')).toBe('remote selected\n')
    expect(await f.svn(working, ['cat', '-r', 'BASE', 'unchecked.txt'])).toBe('base\n')
  })

  /**
   * `svn delete --keep-local` leaves the files on disk as untracked rows INSIDE the deleted directory.
   * Staging one runs `svn add --parents`, which REPLACES that directory and publishes the tree again
   * (applications_web r2994).
   */
  it.concurrent('publishes a kept-local deletion alone and refuses a selection that would replace it', async () => {
    const f = await fixture('kept')
    const { url } = await f.repository('repository')
    const working = join(f.root, 'working')
    await f.svn(f.root, ['checkout', url, working])
    const data = join(working, 'data')
    await mkdir(join(data, 'records'), { recursive: true })
    await writeFile(join(data, 'records', 'published.json'), 'published\n')
    await writeFile(join(working, 'keep.txt'), 'base\n')
    await f.svn(working, ['add', '--', 'data', 'keep.txt'])
    await f.svn(working, ['commit', '--file', f.message])
    await mkdir(join(data, 'records', 'fresh'), { recursive: true })
    await writeFile(join(data, 'records', 'fresh', 'run.json'), 'local\n')
    await f.svn(working, ['delete', '--keep-local', '--', `${data}@`])
    const manager = f.manager('kept', working)
    const prepared = await manager.prepare('kept', 'svn', null, null, [data])
    if (!prepared.ok) throw new Error(prepared.detail)
    const snapshot = await f.review(manager, prepared.value.draftId, 'kept', working)
    const deletion = snapshot.entries.filter((entry) => entry.status === 'deleted')
    expect(deletion.map((entry) => entry.path)).toEqual([data])
    expect(snapshot.entries.some((entry) => entry.status === 'untracked')).toBe(true)
    expect(await f.committed(manager, prepared.value.draftId, snapshot, snapshot.entries)).toMatchObject({ ok: false, code: 'invalid-target' })
    expect(await f.committed(manager, prepared.value.draftId, snapshot, deletion)).toMatchObject({ ok: true })
    expect(await f.svn(f.root, ['list', url])).not.toContain('data')
    expect(await readFile(join(data, 'records', 'published.json'), 'utf8')).toBe('published\n')
    expect(await readFile(join(data, 'records', 'fresh', 'run.json'), 'utf8')).toBe('local\n')
    expect((await f.svn(working, ['status', '--', `${data}@`])).trim()).toMatch(/^\?/)
    manager.release(prepared.value.draftId, 'owner')
  })

  /**
   * A project's own Git can ignore what SVN versions (a public mirror excludes `/.aidocs/`), so Git
   * lists nothing inside a new `.aidocs` directory and the review once published an empty directory
   * (applications/Jamat#35).
   */
  it.concurrent('commits every file of new directories that the project Git ignores, keeping unchecked files local', async () => {
    const f = await fixture('ignored')
    const { url } = await f.repository('repository')
    const working = join(f.root, 'working')
    await f.svn(f.root, ['checkout', url, working])
    const aidocs = join(working, '.aidocs')
    await mkdir(join(aidocs, 'plans'), { recursive: true })
    await writeFile(join(aidocs, 'plans', 'plan.md'), 'plan\n')
    await f.svn(working, ['add', '--', '.aidocs'])
    await f.svn(working, ['commit', '--file', f.message])
    await f.git(working, ['init'])
    await writeFile(join(working, '.git', 'info', 'exclude'), '/.aidocs/\n')
    const manager = f.manager('ignored', working)
    const names = ['00-run.md', 'brief.md', 'report.md']
    let evictFirstReview = true
    const review = async (paths: readonly string[], unchecked: readonly string[]): Promise<{ revision: string; committed: readonly string[] }> => {
      const prepared = await manager.prepare('ignored', 'svn', null, null, paths)
      if (!prepared.ok) throw new Error(prepared.detail)
      const snapshot = await f.review(manager, prepared.value.draftId, 'ignored', prepared.value.scopeRoot)
      if (evictFirstReview) {
        evictFirstReview = false
        await Promise.all(Array.from({ length: 40 }, () => f.tree('other-review', working)))
        expect(f.files.workingSnapshot(snapshot.snapshotId)).toBeNull()
      }
      const checked = manager.checkedPaths('owner', prepared.value.draftId, snapshot)
      const result = await f.committed(manager, prepared.value.draftId, snapshot,
        snapshot.entries.filter((entry) => (checked === null || checked.includes(entry.path)) && !unchecked.includes(entry.path)))
      if (!result.ok) throw new Error(result.detail)
      const committed = manager.status(prepared.value.draftId)?.committedPaths ?? []
      manager.release(prepared.value.draftId, 'owner')
      return { revision: result.revision, committed }
    }
    const added = async (revision: string): Promise<readonly string[]> =>
      [...(await f.svn(working, ['log', '--xml', '--verbose', '-r', revision, url])).matchAll(/action="A"[^>]*>([^<]+)</g)]
        .map((match) => match[1]).sort()
    const runA = join(aidocs, 'engines', 'run-a')
    await mkdir(runA, { recursive: true })
    for (const name of names) await writeFile(join(runA, name), `${name}\n`)
    const first = await review([aidocs], [])
    expect(await added(first.revision)).toEqual(['/.aidocs/engines', '/.aidocs/engines/run-a', ...names.map((name) => `/.aidocs/engines/run-a/${name}`)])
    expect(first.committed).toEqual(expect.arrayContaining(names.map((name) => join(runA, name))))
    expect((await f.svn(working, ['status', '--', '.aidocs'])).trim()).toBe('')

    const runB = join(aidocs, 'engines', 'run-b')
    await mkdir(runB)
    for (const name of names) await writeFile(join(runB, name), `${name}\n`)
    await writeFile(join(aidocs, 'plans', 'plan.md'), 'plan edited\n')
    const second = await review([aidocs], [join(runB, 'report.md')])
    expect(await added(second.revision)).toEqual(['/.aidocs/engines/run-b', '/.aidocs/engines/run-b/00-run.md', '/.aidocs/engines/run-b/brief.md'])
    expect(await f.svn(working, ['cat', '-r', 'BASE', '.aidocs/plans/plan.md'])).toBe('plan edited\n')
    expect((await f.svn(working, ['status', '--', '.aidocs'])).trim()).toBe(`?       ${join('.aidocs', 'engines', 'run-b', 'report.md')}`)

    const completed = join(aidocs, 'completed', 'plans')
    await mkdir(completed, { recursive: true })
    await writeFile(join(completed, 'done.md'), 'done\n')
    await writeFile(join(completed, 'other.md'), 'other\n')
    const third = await review([join(completed, 'done.md')], [])
    expect(await added(third.revision)).toEqual(['/.aidocs/completed', '/.aidocs/completed/plans', '/.aidocs/completed/plans/done.md'])
    expect((await f.svn(working, ['status', '--', `${join(completed, 'other.md')}@`])).trim()).toMatch(/^\?/)
  })

  /**
   * A group directory reviewed for its own `svn:ignore` once checked every change below it and
   * published 123 paths of other sessions' work (r345).
   */
  it.concurrent('commits a node-only directory property alone and updates only that node when it is out of date', async () => {
    const f = await fixture('node')
    const { url } = await f.repository('repository')
    const working = join(f.root, 'working')
    const other = join(f.root, 'other')
    await f.svn(f.root, ['checkout', url, working])
    const group = join(working, 'Group')
    await mkdir(join(group, 'Project'), { recursive: true })
    await writeFile(join(group, 'Project', 'work.txt'), 'base\n')
    await f.svn(working, ['add', '--', 'Group'])
    await f.svn(working, ['commit', '--file', f.message])
    await f.svn(working, ['update'])
    await f.svn(f.root, ['checkout', url, other])
    await writeFile(join(other, 'Group', 'incoming.txt'), 'incoming\n')
    await f.svn(other, ['add', '--', join(other, 'Group', 'incoming.txt')])
    await f.svn(other, ['commit', '--file', f.message])
    await f.svn(group, ['propset', 'svn:ignore', 'data', '--', '.'])
    await writeFile(join(group, 'Project', 'work.txt'), 'unfinished\n')
    await writeFile(join(group, 'Project', 'draft.txt'), 'unfinished\n')
    const manager = f.manager('node', working)
    const prepared = await manager.prepare('node', 'svn', null, null, [{ path: group, depth: 'empty' }])
    if (!prepared.ok) throw new Error(prepared.detail)
    expect(prepared.value.scopeRoot).toBe(group)
    const snapshot = await f.review(manager, prepared.value.draftId, 'node', prepared.value.scopeRoot)
    const checked = manager.checkedPaths('owner', prepared.value.draftId, snapshot)
    expect(checked).toEqual([group])
    expect(snapshot.entries.map((entry) => entry.path)).toEqual(expect.arrayContaining([join(group, 'Project', 'work.txt'), join(group, 'Project', 'draft.txt')]))
    const result = await f.committed(manager, prepared.value.draftId, snapshot, snapshot.entries.filter((entry) => checked?.includes(entry.path)))
    if (!result.ok) throw new Error(result.detail)
    const log = await f.svn(working, ['log', '--verbose', '-r', result.revision, url])
    const phase = manager.read('owner', prepared.value.draftId)?.phase
    expect(phase).toMatchObject({ kind: 'done', output: expect.stringContaining('Updating') })
    expect((await f.svn(working, ['propget', 'svn:ignore', `${url}/Group`])).trim()).toBe('data')
    expect(log).toContain('/Group')
    expect(log).not.toContain('/Group/Project')
    expect((await f.svn(working, ['status', '--', join(group, 'Project', 'work.txt')])).trim()).toMatch(/^M/)
    expect((await f.svn(working, ['status', '--', join(group, 'Project', 'draft.txt')])).trim()).toMatch(/^\?/)
    await expect(readFile(join(group, 'incoming.txt'), 'utf8')).rejects.toThrow()
    manager.release(prepared.value.draftId, 'owner')
  })

  /**
   * A review of one group-root property read the whole group working copy before it could commit:
   * 60 to 100 s for a large working copy, and a refusal at `listingEntriesMax` for a larger one.
   */
  it.concurrent('lists only the checked nodes of a narrowed read and commits from that list', async () => {
    const f = await fixture('narrowed')
    const { url } = await f.repository('repository')
    const working = join(f.root, 'working')
    await f.svn(f.root, ['checkout', url, working])
    await mkdir(join(working, 'Project'))
    await writeFile(join(working, 'Project', 'work.txt'), 'base\n')
    await f.svn(working, ['add', '--', 'Project'])
    await f.svn(working, ['commit', '--file', f.message])
    await f.svn(working, ['update'])
    await f.svn(working, ['propset', 'svn:ignore', 'data', '--', '.'])
    await writeFile(join(working, 'Project', 'work.txt'), 'unfinished\n')
    await mkdir(join(working, 'Fresh'))
    await writeFile(join(working, 'Fresh', 'new.txt'), 'new\n')
    await writeFile(join(working, 'Fresh', 'other.txt'), 'other\n')
    const manager = f.manager('narrowed', working)
    const prepared = await manager.prepare('narrowed', 'svn', null, null, [{ path: working, depth: 'empty' }, join(working, 'Fresh', 'new.txt')])
    if (!prepared.ok) throw new Error(prepared.detail)
    const draftId = prepared.value.draftId
    manager.attach(draftId, 'owner')
    const narrowed = await manager.narrowedRead('owner', draftId)
    expect(narrowed).toEqual({ rest: true, only: [{ path: working, recursive: false }, { path: join(working, 'Fresh', 'new.txt'), recursive: true }] })
    const read = await f.files.workingTree({ sessionId: 'narrowed', cwd: working, agent: null, worktree: null }, 'svn', true, undefined,
      narrowed!.only.map((target) => target.path), narrowed!.only)
    if (!read.ok) throw new Error(read.detail)
    const snapshot = manager.files('owner', draftId, read.value)
    expect(snapshot.entries.map((entry) => entry.path).sort()).toEqual([working, join(working, 'Fresh'), join(working, 'Fresh', 'new.txt'), join(working, 'Fresh', 'other.txt')].sort())
    const checked = manager.checkedPaths('owner', draftId, snapshot)
    expect([...checked!].sort()).toEqual([working, join(working, 'Fresh', 'new.txt')].sort())
    const result = await f.committed(manager, draftId, snapshot, snapshot.entries.filter((entry) => checked?.includes(entry.path)))
    if (!result.ok) throw new Error(result.detail)
    const log = await f.svn(working, ['log', '--verbose', '-r', result.revision, url])
    expect(log).toContain('/Fresh/new.txt')
    expect(log).not.toContain('/Fresh/other.txt')
    expect(log).not.toContain('/Project')
    expect((await f.svn(working, ['propget', 'svn:ignore', url])).trim()).toBe('data')
    expect((await f.svn(working, ['status', '--', join(working, 'Project', 'work.txt')])).trim()).toMatch(/^M/)
    manager.release(draftId, 'owner')

    await f.svn(f.root, ['checkout', url, join(working, 'Nested')])
    await writeFile(join(working, 'Nested', 'Project', 'work.txt'), 'nested\n')
    const nested = await manager.prepare('narrowed', 'svn', null, null, [join(working, 'Nested', 'Project', 'work.txt'), { path: working, depth: 'empty' }])
    if (!nested.ok) throw new Error(nested.detail)
    manager.attach(nested.value.draftId, 'owner')
    expect(await manager.narrowedRead('owner', nested.value.draftId)).toBeNull()
    manager.release(nested.value.draftId, 'owner')
  })

  /**
   * Audit B1: files moved out of `blocks/` and `blocks` deleted, with a BASE older than the commits of
   * its own files. SVN refused the commit as out of date and the recovery that updated every selected
   * node turned the moves into tree conflicts.
   */
  describe('moves out of an out-of-date directory', () => {
    async function scenario(name: string, incoming: boolean) {
      const f = await fixture(name)
      const { url } = await f.repository('repository')
      const working = join(f.root, 'working')
      const other = join(f.root, 'other')
      await f.svn(f.root, ['checkout', url, working])
      const blocks = join(working, 'app', 'blocks')
      const nodeTypes = join(working, 'app', 'nodeTypes')
      await mkdir(blocks, { recursive: true })
      await mkdir(join(working, 'app', 'core'))
      for (const file of ['a.ts', 'b.ts', 'c.ts']) await writeFile(join(blocks, file), `${file} base\n`)
      await writeFile(join(working, 'app', 'core', 'flowJson.ts'), 'json\n')
      await f.svn(working, ['add', '--', 'app'])
      await f.svn(working, ['commit', '--file', f.message])
      for (const file of ['a.ts', 'b.ts']) {
        await writeFile(join(blocks, file), `${file} edited\n`)
        await f.svn(working, ['commit', '--file', f.message, '--', join(blocks, file)])
      }
      await f.svn(f.root, ['checkout', url, other])
      if (incoming) await writeFile(join(other, 'app', 'blocks', 'c.ts'), 'c.ts incoming\n')
      else {
        await writeFile(join(other, 'app', 'other.ts'), 'unrelated\n')
        await f.svn(other, ['add', '--', join(other, 'app', 'other.ts')])
      }
      await f.svn(other, ['commit', '--file', f.message])
      await f.svn(working, ['mkdir', '--', nodeTypes])
      for (const file of ['a.ts', 'b.ts', 'c.ts']) await f.svn(working, ['move', '--', join(blocks, file), join(nodeTypes, file)])
      await f.svn(working, ['delete', '--', blocks])
      await writeFile(join(nodeTypes, 'a.ts'), 'a.ts moved and edited\n')
      await f.svn(working, ['move', '--parents', '--', join(working, 'app', 'core', 'flowJson.ts'), join(working, 'app', 'common', 'flowJson.ts')])
      const manager = f.manager(name, working)
      const prepared = await manager.prepare(name, 'svn', working, null)
      if (!prepared.ok) throw new Error(prepared.detail)
      const draftId = prepared.value.draftId
      const snapshot = await f.review(manager, draftId, name, working)
      const run = (entries: readonly { fileId: string }[]) => f.committed(manager, draftId, snapshot, entries)
      const conflicts = async () => conflictedStatus.test(await f.svn(working, ['status', '--xml']))
      return { f, url, manager, draftId, snapshot, run, conflicts, working, nodeTypes }
    }

    it.concurrent('names a half-checked move before staging, then updates only the deleted directory and keeps every move', async () => {
      const moved = await scenario('moved', false)
      const half = await moved.run(moved.snapshot.entries.filter((entry) => entry.path.startsWith(moved.nodeTypes)))
      expect(half.ok).toBe(false)
      if (half.ok) throw new Error('The half-checked move was committed')
      expect(half.detail).toContain('app/nodeTypes/a.ts was moved from app/blocks/a.ts')
      expect(half.detail).not.toContain('E200009')
      expect(await moved.conflicts()).toBe(false)
      const full = await moved.run(moved.snapshot.entries)
      if (!full.ok) throw new Error(full.detail)
      const log = await moved.f.svn(moved.working, ['log', '--verbose', '-r', full.revision, moved.url])
      const phase = moved.manager.read('owner', moved.draftId)?.phase
      expect(phase).toMatchObject({ kind: 'done', output: expect.stringContaining('Updating') })
      expect(log).toContain('/app/nodeTypes/a.ts (from /app/blocks/a.ts:')
      expect(log).toContain('/app/common/flowJson.ts (from /app/core/flowJson.ts:')
      expect((await moved.f.svn(moved.working, ['status'])).trim()).toBe('')
      moved.manager.release(moved.draftId, 'owner')
    })

    it.concurrent('stops before any write when the repository changed a moved file', async () => {
      const stale = await scenario('moved-incoming', true)
      const revision = () => stale.f.svn(stale.working, ['info', '--show-item', 'revision', '--', join(stale.working, 'app', 'blocks')])
      const before = await revision()
      const refused = await stale.run(stale.snapshot.entries)
      expect(refused.ok).toBe(false)
      if (refused.ok) throw new Error('The stale move was committed')
      expect(refused.detail).toContain('Update app/blocks yourself')
      expect(refused.detail).toContain('app/blocks/c.ts')
      expect('reloadRequired' in refused).toBe(false)
      expect(await stale.conflicts()).toBe(false)
      expect(await revision()).toBe(before)
      stale.manager.release(stale.draftId, 'owner')
    })
  })

  /**
   * Jamat#77: an out-of-date commit of more than a thousand selected nodes, moves among them, failed
   * with `spawn ENAMETOOLONG` and its recovery turned the moves into tree conflicts. A selection
   * longer than one Windows command line proves the batching; the retry stages every added path again
   * and runs one `svn info` for each, so the fixture stays near that bound.
   */
  it.concurrent('commits an out-of-date selection with moves that is longer than one Windows command line (Jamat#77)', async () => {
    const f = await fixture('large')
    const { url } = await f.repository('repository')
    const working = join(f.root, 'working')
    const other = join(f.root, 'other')
    await f.svn(f.root, ['checkout', url, working])
    const blocks = join(working, 'app', 'blocks')
    const nodeTypes = join(working, 'app', 'nodeTypes')
    const movedNames = Array.from({ length: 60 }, (_, index) => `block-${index}.ts`)
    await mkdir(blocks, { recursive: true })
    for (const name of movedNames) await writeFile(join(blocks, name), `${name} base\n`)
    await f.svn(working, ['add', '--', 'app'])
    await f.svn(working, ['commit', '--file', f.message])
    await writeFile(join(blocks, movedNames[0]), `${movedNames[0]} edited\n`)
    await f.svn(working, ['commit', '--file', f.message, '--', join(blocks, movedNames[0])])
    await f.svn(f.root, ['checkout', url, other])
    await writeFile(join(other, 'app', 'other.ts'), 'unrelated\n')
    await f.svn(other, ['add', '--', join(other, 'app', 'other.ts')])
    await f.svn(other, ['commit', '--file', f.message])
    await f.svn(working, ['mkdir', '--', nodeTypes])
    await f.svn(working, ['move', '--', ...movedNames.map((name) => join(blocks, name)), nodeTypes])
    await f.svn(working, ['delete', '--', blocks])
    const groups = Array.from({ length: 5 }, (_, index) => join(working, 'app', 'generated', `group-${index}-with-a-long-directory-name`))
    const generated = Array.from({ length: 250 }, (_, index) =>
      join(groups[index % groups.length], `generated-module-with-a-descriptive-name-like-a-real-project-${index}.ts`))
    for (const group of groups) await mkdir(group, { recursive: true })
    await Promise.all(generated.map((path, index) => writeFile(path, `export const value = ${index}\n`)))
    expect(generated.join(' ').length).toBeGreaterThan(32_767)
    const manager = f.manager('large', working)
    const prepared = await manager.prepare('large', 'svn', working, null)
    if (!prepared.ok) throw new Error(prepared.detail)
    const snapshot = await f.review(manager, prepared.value.draftId, 'large', working)
    expect(snapshot.entries.length).toBeGreaterThan(generated.length + movedNames.length)
    const paths = new Set(snapshot.entries.map((entry) => entry.path))
    expect(movedNames.filter((name) => !paths.has(join(nodeTypes, name)))).toEqual([])
    const result = await f.committed(manager, prepared.value.draftId, snapshot, snapshot.entries)
    if (!result.ok) throw new Error(result.detail)
    const log = await f.svn(working, ['log', '--verbose', '-r', result.revision, url])
    const phase = manager.read('owner', prepared.value.draftId)?.phase
    expect(phase).toMatchObject({ kind: 'done', output: expect.stringContaining('Updating') })
    expect(movedNames.filter((name) => !log.includes(`/app/nodeTypes/${name} (from /app/blocks/${name}:`))).toEqual([])
    expect(generated.filter((path) => !log.includes(`/app/generated/${path.split(/[\\/]/).slice(-2).join('/')}`))).toEqual([])
    expect(log).toContain('D /app/blocks')
    expect(await f.svn(working, ['status', '--xml'])).not.toMatch(/tree-conflicted="true"|item="conflicted"|item="(?:added|deleted|modified|unversioned)"/)
    manager.release(prepared.value.draftId, 'owner')
  })

  it.concurrent('commits staged Git deletions inside an excluded folder (.aidocs) by file and folder targets whether kept or removed (#160)', async () => {
    const f = await fixture('git-ignored-del')
    const root = join(f.root, 'git')
    await mkdir(join(root, '.aidocs'), { recursive: true })
    await f.git(root, ['init'])
    await f.git(root, ['config', 'user.name', 'Commit Fixture'])
    await f.git(root, ['config', 'user.email', 'fixture@example.invalid'])
    await f.git(root, ['config', 'commit.gpgsign', 'false'])
    await f.git(root, ['config', 'core.autocrlf', 'false'])
    for (const name of ['a.md', 'b.md', 'c.md', 'd.md'])
      await writeFile(join(root, '.aidocs', name), `${name}\n`)
    await writeFile(join(root, 'keep.txt'), 'base\n')
    await f.git(root, ['add', '-f', '-A'])
    await f.git(root, ['commit', '-F', f.message])
    await writeFile(join(root, '.git', 'info', 'exclude'), '.aidocs/\n')
    await f.git(root, ['rm', '-r', '--cached', '.aidocs'])
    await writeFile(join(root, 'keep.txt'), 'unselected local edit\n')

    const manager = f.manager('git-ignored-del', root)
    const runReview = async (targets: readonly string[]) => {
      const prepared = await manager.prepare('git-ignored-del', 'git', null, null, targets)
      if (!prepared.ok) throw new Error(prepared.detail)
      manager.attach(prepared.value.draftId, 'owner')
      const raw = await f.tree('git-ignored-del', prepared.value.scopeRoot, 'git')
      const { snapshot, checkedPaths } = manager.filesWithCheckedPaths('owner', prepared.value.draftId, raw)
      const selected = snapshot.entries.filter((entry) => checkedPaths === null || checkedPaths.includes(entry.path))
      expect(selected.length).toBeGreaterThan(0)
      const result = await f.committed(manager, prepared.value.draftId, snapshot, selected)
      manager.release(prepared.value.draftId, 'owner')
      if (!result.ok) throw new Error(result.detail)
      return result.revision
    }

    // 1. Exact file target, file kept on disk (ignored).
    await runReview([join(root, '.aidocs', 'a.md')])
    expect(await f.git(root, ['diff-tree', '--no-commit-id', '--name-status', '--no-renames', '-r', 'HEAD'])).toBe('D\t.aidocs/a.md\n')
    expect(await readFile(join(root, '.aidocs', 'a.md'), 'utf8')).toBe('a.md\n')

    // 2. Exact file target, file removed from disk while .aidocs/ stays.
    await rm(join(root, '.aidocs', 'd.md'))
    await runReview([join(root, '.aidocs', 'd.md')])
    expect(await f.git(root, ['diff-tree', '--no-commit-id', '--name-status', '--no-renames', '-r', 'HEAD'])).toBe('D\t.aidocs/d.md\n')

    // 3. Folder target with mixed present-on-disk (b.md) and removed-from-disk (c.md) staged deletions.
    await rm(join(root, '.aidocs', 'c.md'))
    await runReview([join(root, '.aidocs')])
    expect(await f.git(root, ['diff-tree', '--no-commit-id', '--name-status', '--no-renames', '-r', 'HEAD']))
      .toBe('D\t.aidocs/b.md\nD\t.aidocs/c.md\n')
    expect(await readFile(join(root, '.aidocs', 'b.md'), 'utf8')).toBe('b.md\n')

    // 4. Folder target after both file and .aidocs/ folder are completely removed from disk.
    await writeFile(join(root, '.aidocs', 'e.md'), 'e.md\n')
    await f.git(root, ['add', '-f', '--', '.aidocs/e.md'])
    await f.git(root, ['commit', '-F', f.message, '--', '.aidocs/e.md'])
    await f.git(root, ['rm', '-r', '--cached', '.aidocs'])
    await rm(join(root, '.aidocs'), { recursive: true, force: true })
    await runReview([join(root, '.aidocs')])
    expect(await f.git(root, ['diff-tree', '--no-commit-id', '--name-status', '--no-renames', '-r', 'HEAD'])).toBe('D\t.aidocs/e.md\n')
    expect(await f.git(root, ['status', '--porcelain=v1', '-uall', '--ignored=no'])).toBe(' M keep.txt\n')
    expect(await readFile(join(root, 'keep.txt'), 'utf8')).toBe('unselected local edit\n')
  })

  /**
   * Jamat#161: narrowed SVN commit reads (`narrowedRead` -> `statusOf`) pass absolute file and
   * directory targets to `svn status --xml`, which reports `moved-from` relative to each `<target>`
   * (`..\..\...`). Resolving that against `detection.cwd` pushed `previousPath` outside `scopeRoot`,
   * so `resolveTargets` refused the valid selection on the first press with `invalid-target`.
   */
  it.concurrent.each([{ preAdded: false }, { preAdded: true }])('commits a narrowed SVN selection with added directories, cross-directory moves into a plainly added directory, and an unselected untracked sibling directory on the first press (preAdded: $preAdded, #161)', async ({ preAdded }) => {
    const f = await fixture(preAdded ? 'i161-added' : 'i161-untracked')
    const { url } = await f.repository('repository')
    const working = join(f.root, 'working')
    await f.svn(f.root, ['checkout', url, working])
    await mkdir(join(working, '.aidocs', 'blog-navody', 'zadani'), { recursive: true })
    await writeFile(join(working, '.aidocs', 'blog-navody', 'zadani', 'spolecna-pravidla.md'), 'rules\n')
    await writeFile(join(working, '.aidocs', 'blog-navody', 'zadani', 'vzor-stylu.md'), 'style\n')
    await writeFile(join(working, '.aidocs', 'blog-navody', 'index.md'), 'index v1\n')
    await f.svn(working, ['add', '--', '.aidocs'])
    await f.svn(working, ['commit', '--file', f.message])

    const skillRoot = join(working, '.claude', 'skills', 'write-ai-blogpost')
    const payload = join(skillRoot, 'payload')
    const references = join(skillRoot, 'references')
    const articles = join(working, '.aidocs', 'blog-navody', 'clanky')
    const images = join(working, '.aidocs', 'blog-navody', 'obrazky')
    for (const dir of [payload, references, articles, images]) await mkdir(dir, { recursive: true })
    await writeFile(join(references, 'guide.md'), 'ref\n')
    await writeFile(join(articles, 'part-1.md'), 'article\n')
    await writeFile(join(working, '.aidocs', 'blog-navody', 'index.md'), 'index v2\n')
    await writeFile(join(images, 'photo.local.png'), 'unselected local media\n')

    await f.svn(working, ['add', '--parents', '--depth', 'empty', '--', `${payload}@`])
    await f.svn(working, ['move', '--',
      join(working, '.aidocs', 'blog-navody', 'zadani', 'spolecna-pravidla.md'),
      join(payload, 'pravidla.md')])
    await f.svn(working, ['move', '--',
      join(working, '.aidocs', 'blog-navody', 'zadani', 'vzor-stylu.md'),
      join(payload, 'vzor-stylu.md')])
    if (preAdded)
      await f.svn(working, ['add', '--force', '--parents', '--', `${references}@`, `${articles}@`])

    const selectedPaths = [
      join(working, '.aidocs', 'blog-navody', 'index.md'),
      join(working, '.aidocs', 'blog-navody', 'zadani', 'spolecna-pravidla.md'),
      join(working, '.aidocs', 'blog-navody', 'zadani', 'vzor-stylu.md'),
      join(articles, 'part-1.md'),
      join(payload, 'pravidla.md'),
      join(payload, 'vzor-stylu.md'),
      join(references, 'guide.md'),
      ...(preAdded ? [skillRoot, payload, references, articles] : []),
    ]
    const manager = f.manager('i161', working)
    const prepared = await manager.prepare('i161', 'svn', null, null, [
      { path: working, depth: 'infinity', checked: false },
      ...selectedPaths,
    ])
    if (!prepared.ok) throw new Error(prepared.detail)
    const draftId = prepared.value.draftId
    manager.attach(draftId, 'owner')

    const narrowed = await manager.narrowedRead('owner', draftId)
    expect(narrowed).not.toBeNull()
    expect(narrowed!.rest).toBe(true)
    const read = await f.files.workingTree(
      { sessionId: 'i161', cwd: prepared.value.scopeRoot, agent: null, worktree: null },
      'svn',
      true,
      undefined,
      narrowed!.only.map((target) => target.path),
      narrowed!.only,
    )
    if (!read.ok) throw new Error(read.detail)
    const { snapshot, checkedPaths } = manager.filesWithCheckedPaths('owner', draftId, read.value)
    expect(checkedPaths).not.toBeNull()
    const movedEntry = snapshot.entries.find((entry) => entry.path === join(payload, 'pravidla.md'))
    expect(movedEntry?.previousPath).toBe(join(working, '.aidocs', 'blog-navody', 'zadani', 'spolecna-pravidla.md'))

    const checkedEntries = snapshot.entries.filter((entry) => checkedPaths!.includes(entry.path))
    const result = await f.committed(manager, draftId, snapshot, checkedEntries)
    if (!result.ok) throw new Error(result.detail)

    const log = await f.svn(working, ['log', '--verbose', '-r', result.revision, url])
    expect(log).toContain('/.claude/skills/write-ai-blogpost/payload/pravidla.md (from /.aidocs/blog-navody/zadani/spolecna-pravidla.md:')
    expect(log).toContain('/.claude/skills/write-ai-blogpost/payload/vzor-stylu.md (from /.aidocs/blog-navody/zadani/vzor-stylu.md:')
    expect(log).toContain('D /.aidocs/blog-navody/zadani/spolecna-pravidla.md')
    expect(log).toContain('D /.aidocs/blog-navody/zadani/vzor-stylu.md')
    expect(log).toContain('A /.aidocs/blog-navody/clanky/part-1.md')
    expect(log).toContain('A /.claude/skills/write-ai-blogpost/references/guide.md')
    expect(log).toContain('M /.aidocs/blog-navody/index.md')
    expect(log).not.toContain('obrazky')
    expect((await f.svn(working, ['status'])).trim()).toBe(`?       ${join('.aidocs', 'blog-navody', 'obrazky')}`)
    manager.release(draftId, 'owner')
  })
})
