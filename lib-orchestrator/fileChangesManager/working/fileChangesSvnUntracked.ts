import { glob, lstat, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'

import { XMLParser } from 'fast-xml-parser'

import type { GitCommandRunner } from '../../git/git.types'
import { GitCheckpointStore } from '../../git/gitCheckpointStore'
import { GitInvoker } from '../../git/gitInvoker'
import type { CommandRunner } from '../../shared/commandInvoker.types'
import { BoundedMap } from '../../shared/boundedMap'
import { JsonShape } from '../../shared/jsonShape'
import { PathCompare } from '../../shared/pathCompare'
import { SvnInvoker } from '../../svn/svnInvoker'
import { FileChangesLimits } from '../fileChangesLimits'
import { FileChangesReach } from '../fileChangesReach'
import type { FileChangesVcsEntry } from '../vcs/fileChangesVcs.types'

export interface FileChangesSvnUntrackedDeps {
  git: GitCommandRunner
  checkpointStore: Pick<GitCheckpointStore, 'existingContextOf'>
  svn: CommandRunner
  configFile: string
}

export class FileChangesSvnUntracked {
  private static readonly directoryConcurrencyConst = 8
  private static readonly defaultIgnoresConst = '*.o *.lo *.la *.al .libs *.so *.so.[0-9]* *.a *.pyc *.pyo *.rej *~ #*# .#* .*.swp .DS_Store'
  private readonly deps: FileChangesSvnUntrackedDeps

  constructor(deps?: FileChangesSvnUntrackedDeps) {
    const git = new GitInvoker({ timeoutMilliseconds: FileChangesLimits.commitReadTimeoutMilliseconds })
    this.deps = deps ?? {
      git,
      checkpointStore: new GitCheckpointStore(git),
      svn: new SvnInvoker({ timeoutMilliseconds: FileChangesLimits.commitReadTimeoutMilliseconds }),
      configFile: process.platform === 'win32'
        ? join(process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'), 'Subversion', 'config')
        : join(homedir(), '.subversion', 'config'),
    }
  }

  /**
   * `includedPaths` names the targets of a review that selected them; empty means the whole scope.
   * Such a review shows only the rows its targets reach (`VersioningCommitManager.allows`), so only
   * those are walked: an unignored `node_modules` beside 33 selected files refused the review at
   * `listingEntriesMax` although none of its files could appear in it.
   */
  async expand(entries: readonly FileChangesVcsEntry[], includedPaths: readonly string[] = []): Promise<readonly FileChangesVcsEntry[]> {
    const reaches = FileChangesReach.of(includedPaths)
    const expanded = new Map(entries.map((entry) => [PathCompare.normalized(entry.absolutePath), entry]))
    FileChangesSvnUntracked.checkLimit(expanded.size)
    const directories = entries.filter((entry) => entry.status === 'untracked' && entry.nodeKind === 'directory' && reaches(entry.absolutePath))
    // Read in parallel, merged in order: one at a time, the 51 new directories of a group root took 5 s.
    const walked = await BoundedMap.run(directories, FileChangesSvnUntracked.directoryConcurrencyConst, async (directory) => {
      if (!(await lstat(directory.absolutePath)).isDirectory())
        throw new Error(`${directory.absolutePath} is no longer a regular directory; reload the list`)
      const paths = await this.gitPaths(directory.absolutePath, reaches)
      const included = includedPaths.filter((path) => PathCompare.isInside(directory.absolutePath, path))
      // A literal SVN selection must survive Git-only ignores (Jamat#76), without widening the
      // ordinary Git listing to ignored siblings or bypassing SVN's own ignore rules.
      const children = paths === null ? await this.diskPaths(directory.absolutePath, reaches)
        : [...paths, ...(included.length === 0 ? [] : await this.diskPaths(directory.absolutePath,
          (path) => included.some((selected) => PathCompare.isInside(path, selected))))]
      return BoundedMap.run(children, FileChangesSvnUntracked.directoryConcurrencyConst, async (path) => {
        if (!PathCompare.isInside(directory.absolutePath, path)) throw new Error('An untracked path is outside its directory')
        return { path, directory: (await lstat(path)).isDirectory() }
      })
    })
    directories.forEach((directory, index) => {
      for (const { path, directory: isDirectory } of walked[index]!) {
        const key = PathCompare.normalized(path)
        if (expanded.has(key)) continue
        expanded.set(key, {
          ...directory,
          absolutePath: path,
          repositoryPath: `${directory.repositoryPath}/${relative(directory.absolutePath, path).replace(/\\/g, '/')}`,
          nodeKind: isDirectory ? 'directory' : 'file',
        })
        FileChangesSvnUntracked.checkLimit(expanded.size)
      }
    })
    return [...expanded.values()]
  }

  private async gitPaths(directory: string, reaches: (path: string) => boolean): Promise<readonly string[] | null> {
    const own = await this.deps.git.run(directory, ['rev-parse', '--show-toplevel'])
    let args: readonly string[]
    if (own.code === 0 && own.failure === null) args = []
    else {
      if (own.failure !== null && own.failure !== 'git-missing') throw new Error(own.stderr || 'Git discovery failed')
      const stored = await this.deps.checkpointStore.existingContextOf(directory)
      if (!stored.ok) throw new Error(stored.detail)
      if (stored.value === null) return null
      args = stored.value.gitDirArgs
    }
    // Git's rules decide what it lists, not what SVN versions: a mirror that excludes `/.aidocs/`
    // lists nothing under a new `.aidocs` directory, and the review then showed and committed the
    // directory alone (Jamat#35). Where Git ignores the directory itself, SVN's own rules apply.
    const ignored = await this.deps.git.run(directory, [...args, 'check-ignore', '-q', '--', '.'])
    if (ignored.failure === null && ignored.code === 0) return null
    if (ignored.failure !== null || ignored.code !== 1) throw new Error(ignored.stderr || 'Git could not check the new directory against its ignore rules')
    const listed = await this.deps.git.run(directory, [...args, 'ls-files', '--cached', '--others', '--exclude-standard', '-z', '--', '.'])
    if (listed.failure !== null || listed.code !== 0) throw new Error(listed.stderr || 'Git could not enumerate the new directory')
    const paths = new Set<string>()
    for (const name of listed.stdout.split('\0').filter(Boolean)) {
      let path = resolve(directory, name)
      if (!PathCompare.isInside(directory, path)) throw new Error('Git returned a path outside the new directory')
      if (!reaches(path)) continue
      const node = await lstat(path).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return null
        throw error
      })
      if (node === null) continue
      while (PathCompare.comparable(path) !== PathCompare.comparable(directory)) {
        paths.add(path)
        FileChangesSvnUntracked.checkLimit(paths.size)
        path = dirname(path)
      }
    }
    return [...paths].sort((left, right) => left.length - right.length)
  }

  /** `keeps` also prunes: nothing below a path it refuses is walked. */
  private async diskPaths(directory: string, keeps: (path: string) => boolean): Promise<readonly string[]> {
    const config = await readFile(this.deps.configFile, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return ''
      throw error
    })
    const section = /^\[miscellany\][\s\S]*?(?=^\[|$(?![\s\S]))/mi.exec(config)?.[0] ?? ''
    const configured = /^global-ignores\s*=([^\r\n]*)/mi.exec(section)?.[1]
    const ignores = (configured ?? FileChangesSvnUntracked.defaultIgnoresConst).split(/\s+/).filter(Boolean)
    const inherited = await this.inheritedIgnores(dirname(directory))
    const properties = JsonShape.record(new XMLParser({ ignoreAttributes: false, parseTagValue: false }).parse(inherited))?.properties
    for (const value of Object.values(JsonShape.record(properties) ?? {}))
      for (const target of Array.isArray(value) ? value : [value]) {
        for (const property of Object.values(JsonShape.record(target) ?? {}))
          for (const item of Array.isArray(property) ? property : [property]) {
            const text = JsonShape.record(item)?.['#text']
            if (typeof text === 'string') ignores.push(...text.split(/\r?\n/).filter(Boolean))
          }
      }
    const paths: string[] = []
    const pending = [directory]
    for (let index = 0; index < pending.length; index++)
      for await (const name of glob(['*', '.*'], { cwd: pending[index], exclude: ['.svn', ...ignores] })) {
        const path = join(pending[index], name)
        if (!keeps(path)) continue
        const node = await lstat(path)
        paths.push(path)
        FileChangesSvnUntracked.checkLimit(paths.length)
        if (node.isDirectory()) pending.push(path)
      }
    return paths
  }

  /**
   * The ignore rules of the nearest ancestor SVN will answer for, as its `propget` XML.
   *
   * `propget --show-inherited-props` refuses a directory scheduled for deletion with E200005, and
   * `svn delete --keep-local` is precisely what leaves untracked files inside one, so asking the
   * direct parent would end the whole listing there. What such a directory sets itself leaves the
   * repository with it; the rules that still decide anything are the inherited ones above it.
   */
  private async inheritedIgnores(start: string): Promise<string> {
    let path = start
    while (true) {
      const outcome = await this.deps.svn.run(path, ['propget', 'svn:global-ignores', '--show-inherited-props', '--xml', '--non-interactive', '--', `${path}@`])
      if (outcome.failure === null && outcome.code === 0) return outcome.stdout
      const parent = dirname(path)
      if (parent === path || !outcome.stderr.includes('E200005'))
        throw new Error(outcome.stderr || 'SVN could not read inherited ignore rules')
      path = parent
    }
  }

  private static checkLimit(count: number): void {
    if (count > FileChangesLimits.listingEntriesMax)
      throw new Error(`The commit list exceeds ${FileChangesLimits.listingEntriesMax} entries; open a smaller directory`)
  }
}
