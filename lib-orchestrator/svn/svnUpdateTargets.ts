import { lstat } from 'node:fs/promises'
import { dirname, relative, resolve } from 'node:path'
import type { CommandRunner } from '../shared/commandInvoker.types'
import { PathCompare } from '../shared/pathCompare'
import { SvnCommitManager } from './svnCommitManager'
import { SvnExternalDefinitions } from './svnExternalDefinitions'
import { SvnWorktreeEvidence } from './svnWorktreeEvidence'
import type { SvnInfoEntry } from './svn.types'

export interface SvnUpdateTarget {
  path: string
  url: string
  repository: string
  revision: number
  kind: 'file' | 'dir'
  pinned: boolean
}

export interface SvnUpdateSnapshot {
  properties: Record<string, string>
  localMappingChanges: boolean
  children: SvnUpdateTarget[]
  missing: string[]
  mismatched: string[]
  protectedMounts?: Array<{ path: string; url: string; repository: string }>
}

export class SvnUpdateTargets {
  private static readonly infoBatchConst = 40
  private readonly svn: CommandRunner

  constructor(svn: CommandRunner) { this.svn = svn }

  async owner(path: string, revision: number): Promise<SvnUpdateTarget> {
    const info = await this.info(path, '.')
    return { path, url: info.url, repository: info.repository, revision, kind: info.kind, pinned: false }
  }

  async snapshot(target: SvnUpdateTarget, discover = true, protect = false): Promise<SvnUpdateSnapshot> {
    if (target.kind === 'file') return { properties: {}, localMappingChanges: false, children: [], missing: [], mismatched: [] }
    const properties = SvnExternalDefinitions.properties(await this.run(target.path, ['propget', 'svn:externals', '-R', '--xml', '--', '.']), target.path)
    // BASE tells a local mapping change apart; only the reading before an update asks for it.
    const base = protect
      ? SvnExternalDefinitions.properties(await this.run(target.path, ['propget', 'svn:externals', '-R', '--xml', '-r', 'BASE', '--', '.']), target.path)
      : properties
    const children: SvnUpdateTarget[] = [], missing: string[] = [], mismatched: string[] = []
    const protectedMounts = protect ? await this.protectedOf(target.path, [base, properties]) : []
    if (!discover) return { properties, localMappingChanges: JSON.stringify(properties) !== JSON.stringify(base), children, missing, mismatched, protectedMounts }
    // One svn info per group, not per definition: each call costs a process and a server round trip.
    const carriers = Object.keys(properties)
    const carrierInfos = await this.infos(target.path, carriers.map((carrier) => `${relative(target.path, carrier) || '.'}@`))
    const wanted = carriers.flatMap((carrier, index) => SvnExternalDefinitions.parse(carrier, properties[carrier]).map((definition) => {
      const url = SvnExternalDefinitions.url(definition.url, carrierInfos[index].url, carrierInfos[index].repository)
      return { definition, url, revision: definition.revision ?? SvnExternalDefinitions.peg(url) ?? 'HEAD' }
    }))
    const incoming = new Map<number, SvnInfoEntry>()
    for (const revision of new Set(wanted.map((row) => row.revision))) {
      const indexes = wanted.flatMap((row, index) => row.revision === revision ? [index] : [])
      const entries = await this.infos(target.path, indexes.map((index) => wanted[index].url), revision)
      indexes.forEach((index, position) => incoming.set(index, entries[position]))
    }
    const present: SvnUpdateTarget[] = []
    for (const [index, { definition, url }] of wanted.entries()) {
      const remote = incoming.get(index)!
      const child = { path: definition.path, url: remote.url, repository: remote.repository, revision: remote.revision,
        kind: remote.kind, pinned: definition.revision !== undefined || SvnExternalDefinitions.peg(url) !== undefined }
      if (children.some((row) => PathCompare.comparable(row.path) === PathCompare.comparable(child.path)))
        throw new Error(`More than one external owns ${child.path}`)
      children.push(child)
      const disk = await lstat(child.path).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return null; throw error })
      if (disk === null) { missing.push(child.path); continue }
      if (disk.isSymbolicLink()) throw new Error(`External mount is a link: ${child.path}`)
      present.push(child)
    }
    const locals = await this.infos(target.path, present.map((child) => `${relative(target.path, child.path)}@`))
    for (const [index, child] of present.entries()) {
      const local = locals[index]
      if (local.url !== child.url || local.repository !== child.repository || local.kind !== child.kind) mismatched.push(child.path)
      if (child.kind === 'file' && !child.pinned) child.revision = local.revision
    }
    return { properties, localMappingChanges: JSON.stringify(properties) !== JSON.stringify(base),
      children: children.sort((left, right) => left.path.localeCompare(right.path)), missing, mismatched, protectedMounts }
  }

  /** `older`: absolute paths conflicted before the update; svn skips them and everything below them. */
  async verify(target: SvnUpdateTarget, revision = true, older: readonly string[] = [], scopePaths?: readonly string[]): Promise<void> {
    for (let path = target.path; dirname(path) !== path; path = dirname(path))
      if ((await lstat(path)).isSymbolicLink()) throw new Error(`Update target crosses a link: ${path}`)
    const info = await this.localInfo(target)
    const scoped = scopePaths !== undefined && scopePaths.length > 0 && !scopePaths.includes('.')
    const reached = target.pinned ? info.revision === target.revision : info.revision >= target.revision
    if (info.url !== target.url || info.repository !== target.repository || info.kind !== target.kind || (revision && !scoped && !reached))
      throw new Error(`Update did not reach the expected URL and r${target.revision}: ${target.path}`)
    if (revision && target.kind === 'dir') {
      if (scoped) {
        const present: string[] = []
        for (const rel of new Set(scopePaths)) {
          const disk = await lstat(resolve(target.path, rel)).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return null; throw error })
          if (disk !== null) present.push(`${rel}@`)
        }
        const skipped: string[] = []
        for (const batch of SvnCommitManager.batches(present)) {
          const status = await this.run(target.path, ['status', '-v', '--xml', '--ignore-externals', '--', ...batch])
          skipped.push(...SvnWorktreeEvidence.updateProblems(status, target.path, target.revision, target.pinned)
            .filter((path) => !older.some((conflicted) => PathCompare.isInside(conflicted, resolve(target.path, path)))))
        }
        if (skipped.length > 0) throw new Error(`Update left skipped or switched paths in ${target.path}: ${skipped.join(', ')}`)
      } else {
        const status = await this.run(target.path, ['status', '-v', '--xml', '--ignore-externals', '--', '.'])
        const skipped = SvnWorktreeEvidence.updateProblems(status, target.path, target.revision, target.pinned)
          .filter((path) => !older.some((conflicted) => PathCompare.isInside(conflicted, resolve(target.path, path))))
        if (skipped.length > 0) throw new Error(`Update left skipped or switched paths in ${target.path}: ${skipped.join(', ')}`)
      }
    }
    else if (target.kind === 'file') {
      const status = await this.run(dirname(target.path), ['status', '-v', '--xml', '--depth', 'empty', '--', `${relative(dirname(target.path), target.path)}@`])
      if (!SvnWorktreeEvidence.registeredFileExternal(status)) throw new Error(`SVN lost file-external registration: ${target.path}`)
    }
    else if (target.kind !== 'dir') throw new Error(`Unknown update target kind: ${JSON.stringify(target.kind satisfies never)}`)
  }

  /**
   * The mounts that hold a local change, once each, in the order the definitions name them: every
   * mount defined at BASE or in the working copy that is on disk, read by `status` and `info` in
   * argument batches from `root`, never two reads per mount.
   */
  private async protectedOf(root: string, definitions: readonly Record<string, string>[]): Promise<NonNullable<SvnUpdateSnapshot['protectedMounts']>> {
    const mounts: string[] = []
    for (const [carrier, value] of definitions.flatMap((properties) => Object.entries(properties)))
      for (const definition of SvnExternalDefinitions.parse(carrier, value)) {
        if (mounts.some((mount) => PathCompare.comparable(mount) === PathCompare.comparable(definition.path))) continue
        const disk = await lstat(definition.path).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return null; throw error })
        if (disk === null) continue
        if (disk.isSymbolicLink()) throw new Error(`External mount is a link: ${definition.path}`)
        mounts.push(definition.path)
      }
    const own = (mount: string): string => relative(root, mount).replace(/\\/g, '/')
    const changed: string[] = []
    const infos: SvnInfoEntry[] = []
    for (const batch of SvnCommitManager.batches(mounts.map((mount) => `${own(mount)}@`))) {
      changed.push(...SvnWorktreeEvidence.statusRows(await this.run(root, ['status', '--xml', '--', ...batch]), root)
        .filter((row) => row.conflict || row.kind !== 'clean' && row.kind !== 'external').map((row) => row.path))
      const found = SvnWorktreeEvidence.infoEntries(await this.run(root, ['info', '--xml', '--', ...batch]))
      if (found.length !== batch.length) throw new Error(`svn info did not identify exactly one entry per mount: ${batch.join(', ')}`)
      infos.push(...found)
    }
    return mounts.flatMap((mount, index) => changed.some((path) => path === own(mount) || path.startsWith(`${own(mount)}/`))
      ? [{ path: mount, url: infos[index].url, repository: infos[index].repository }] : [])
  }

  private localInfo(target: SvnUpdateTarget): Promise<SvnInfoEntry> {
    return target.kind === 'dir' ? this.info(target.path, '.') : this.info(dirname(target.path), `${relative(dirname(target.path), target.path)}@`)
  }

  /** The entries of `targets` in their order; svn info answers several targets in one call, in the order given. */
  private async infos(cwd: string, targets: readonly string[], revision?: string): Promise<SvnInfoEntry[]> {
    const entries: SvnInfoEntry[] = []
    // Bounded, so a carrier with many definitions stays below the Windows command-line limit.
    for (let start = 0; start < targets.length; start += SvnUpdateTargets.infoBatchConst) {
      const batch = targets.slice(start, start + SvnUpdateTargets.infoBatchConst)
      const xml = await this.run(cwd, ['info', '--xml', ...revision === undefined ? [] : ['-r', revision], '--', ...batch])
      const found = SvnWorktreeEvidence.infoEntries(xml)
      if (found.length !== batch.length) throw new Error(`svn info did not identify exactly one entry per target: ${batch.join(', ')}`)
      entries.push(...found)
    }
    return entries
  }

  private async info(cwd: string, target: string, revision?: string): Promise<SvnInfoEntry> {
    const xml = await this.run(cwd, ['info', '--xml', ...revision === undefined ? [] : ['-r', revision], '--', target])
    const entries = SvnWorktreeEvidence.infoEntries(xml)
    if (entries.length !== 1) throw new Error(`svn info did not identify exactly one target: ${target}`)
    return entries[0]
  }

  private async run(cwd: string, args: string[]): Promise<string> {
    if (!args.every(SvnWorktreeEvidence.takesArgument)) throw new Error('svn cannot preserve a non-ASCII update target')
    const result = await this.svn.run(cwd, args)
    if (result.code !== 0 || result.failure !== null) throw new Error(result.stderr || result.stdout || String(result.failure))
    return result.stdout
  }
}
