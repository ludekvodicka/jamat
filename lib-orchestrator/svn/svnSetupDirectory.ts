import { createHash } from 'node:crypto'
import { copyFile, lstat, mkdir, readFile, readdir, readlink, rmdir, unlink, writeFile } from 'node:fs/promises'
import { dirname, join, posix, sep } from 'node:path'
import { ErrnoCode } from '../shared/errnoCode'
import type { SvnBackupRefusal } from './svn.types'

/** One inventory entry; `excluded` is a subtree a backup exclude pattern leaves out, never read or removed. */
interface SetupEntry { path: string; hash: string | null; size: number; excluded?: true }

/** Whether a path relative to the inventoried directory is left out. */
export type SetupExcluded = (path: string) => boolean

/** Options for saving a setup/unversioned directory, including test seams for limits and copy failures (D22, S12). */
export interface SvnSetupDirectoryOptions {
  maximumBytes?: number
  copy?: (from: string, to: string) => Promise<void>
  /** Working-copy-relative `/` path of the saved root so structured refusals name working-copy paths. */
  basePath?: string
}

/** Thrown by `SvnSetupDirectory` when a backup cannot be taken safely, carrying structured refusal data (D22). */
export class SvnBackupRefusalError extends Error {
  readonly refusal: SvnBackupRefusal

  constructor(refusal: SvnBackupRefusal, message: string) {
    super(message)
    this.refusal = refusal
  }
}

export class SvnSetupDirectory {
  static readonly maximumBytes = 500 * 1024 * 1024

  /**
   * Whether `path`, relative to the working copy root, lies in a subtree one of `patterns` matches.
   * Each ancestor is tested too, so a path inside an excluded directory is excluded. Node's glob rules
   * apply: `*` and `**` do not match a name that starts with a dot; an explicit path matches verbatim.
   */
  static excludes(patterns: readonly string[], path: string): boolean {
    if (patterns.length === 0) return false
    const segments = path.split(/[\\/]/).filter((segment) => segment !== '' && segment !== '.')
    for (let length = 1; length <= segments.length; length++) {
      const prefix = segments.slice(0, length).join('/')
      if (patterns.some((pattern) => {
        const normalized = pattern.replace(/\\/g, '/').replace(/\/+$/, '')
        return prefix === normalized || posix.matchesGlob(prefix, normalized)
      })) return true
    }
    return false
  }

  /** The predicate for a directory at `base` (relative to the working copy root) under `patterns`. */
  static excludedBelow(patterns: readonly string[], base: string): SetupExcluded {
    return (path) => SvnSetupDirectory.excludes(patterns, posix.join(base.replace(/\\/g, '/'), path.replace(/\\/g, '/')))
  }

  static async save(root: string, saved: string, excluded: SetupExcluded = () => false, options?: SvnSetupDirectoryOptions): Promise<SetupEntry[]> {
    const limit = options?.maximumBytes ?? SvnSetupDirectory.maximumBytes
    const copy = options?.copy ?? ((from: string, to: string) => copyFile(from, to))
    const basePath = options?.basePath
    const entries = await SvnSetupDirectory.inventory(root, excluded, { maximumBytes: limit, basePath })
    for (const entry of entries) {
      if (entry.excluded) continue
      const target = join(saved, 'working', entry.path)
      if (entry.hash === null) await mkdir(target, { recursive: true })
      else {
        await mkdir(dirname(target), { recursive: true })
        try {
          await copy(join(root, entry.path), target)
        } catch (error) {
          const rel = SvnSetupDirectory.joinRel(basePath, entry.path)
          const code = ErrnoCode.of(error) ?? 'EIO'
          throw new SvnBackupRefusalError({ kind: 'copy-failed', path: rel, code }, `Backup copy failed for ${rel} (${code})`)
        }
        if (await SvnSetupDirectory.hash(target) !== entry.hash) {
          const rel = SvnSetupDirectory.joinRel(basePath, entry.path)
          throw new SvnBackupRefusalError({ kind: 'changing', path: rel }, `Setup changed during copy: ${rel}`)
        }
      }
    }
    await writeFile(join(saved, 'directory.json'), JSON.stringify(entries), { flag: 'wx' })
    await SvnSetupDirectory.verify(root, entries, excluded, { maximumBytes: limit, basePath })
    return entries
  }

  /** Removes what `save` copied; an excluded subtree and every directory above it stay. */
  static async remove(root: string, entries: readonly SetupEntry[], excluded: SetupExcluded = () => false): Promise<void> {
    await SvnSetupDirectory.verify(root, entries, excluded)
    for (const entry of entries.filter((entry) => !entry.excluded && entry.hash !== null)) {
      const path = join(root, entry.path)
      if ((await lstat(path)).isSymbolicLink() || await SvnSetupDirectory.hash(path) !== entry.hash)
        throw new Error(`Setup changed before removal: ${entry.path}`)
      await unlink(path)
    }
    const kept = entries.filter((entry) => entry.excluded).map((entry) => entry.path)
    const holdsKept = (path: string) => kept.some((inner) => path === '' || inner === path || inner.startsWith(path + sep))
    for (const entry of entries.filter((entry) => entry.hash === null && !holdsKept(entry.path)).sort((a, b) => b.path.length - a.path.length))
      await rmdir(join(root, entry.path))
  }

  private static async verify(root: string, entries: readonly SetupEntry[], excluded: SetupExcluded, options?: { maximumBytes?: number; basePath?: string }): Promise<void> {
    const after = await SvnSetupDirectory.inventory(root, excluded, options)
    if (JSON.stringify(after) === JSON.stringify(entries)) return
    const afterByPath = new Map(after.map((entry) => [entry.path, entry]))
    const changed = entries.find((entry) => {
      const current = afterByPath.get(entry.path)
      return current === undefined || current.hash !== entry.hash || current.size !== entry.size || current.excluded !== entry.excluded
    }) ?? after.find((entry) => !entries.some((prior) => prior.path === entry.path))
    const rel = SvnSetupDirectory.joinRel(options?.basePath, changed?.path ?? '')
    throw new SvnBackupRefusalError({ kind: 'changing', path: rel }, `Setup directory changed after its saved copy: ${rel}`)
  }

  private static async inventory(root: string, excluded: SetupExcluded, options?: { maximumBytes?: number; basePath?: string }): Promise<SetupEntry[]> {
    const entries: SetupEntry[] = []
    const limit = options?.maximumBytes ?? SvnSetupDirectory.maximumBytes
    const basePath = options?.basePath
    let bytes = 0
    const visit = async (path: string): Promise<void> => {
      if (excluded(path)) {
        entries.push({ path, hash: null, size: 0, excluded: true })
        return
      }
      const absolute = join(root, path)
      const info = await lstat(absolute)
      if (info.isSymbolicLink()) {
        const rel = SvnSetupDirectory.joinRel(basePath, path)
        const target = await readlink(absolute).catch(() => '')
        throw new SvnBackupRefusalError({ kind: 'link', path: rel, target }, `Setup directory contains a link: ${rel}`)
      }
      if (info.isDirectory()) {
        entries.push({ path, hash: null, size: 0 })
        for (const name of (await readdir(absolute)).sort()) {
          const child = join(path, name)
          if (excluded(child)) {
            entries.push({ path: child, hash: null, size: 0, excluded: true })
            continue
          }
          if (name === '.svn' || name === '.git' || name === '.checkpoints') {
            const rel = SvnSetupDirectory.joinRel(basePath, child)
            throw new SvnBackupRefusalError({ kind: 'metadata', path: rel }, `Setup directory contains repository metadata: ${rel}`)
          }
          await visit(child)
        }
      }
      else if (info.isFile()) {
        bytes += info.size
        if (bytes > limit) {
          const parentInner = dirname(path).replace(/\\/g, '/')
          const dirRel = parentInner === '.' || parentInner === ''
            ? (basePath ?? root)
            : SvnSetupDirectory.joinRel(basePath, parentInner)
          throw new SvnBackupRefusalError({ kind: 'over-limit', path: dirRel, bytes, limit }, SvnSetupDirectory.tooLarge(root, limit))
        }
        entries.push({ path, hash: await SvnSetupDirectory.hash(absolute), size: info.size })
      }
      else throw new Error(`Unsupported setup entry: ${path}`)
    }
    await visit('')
    return entries
  }

  private static joinRel(base: string | undefined, inner: string): string {
    const normalizedInner = inner.replace(/\\/g, '/').replace(/^\/+/, '')
    if (base === undefined || base === '' || base === '.') return normalizedInner || '.'
    const normalizedBase = base.replace(/\\/g, '/').replace(/\/+$/, '')
    return normalizedInner === '' ? normalizedBase : posix.join(normalizedBase, normalizedInner)
  }

  /** Names the directory, so the person knows what to clean or which backup exclude to add. */
  static tooLarge(directory: string, limit: number = SvnSetupDirectory.maximumBytes): string {
    const limitLabel = limit === SvnSetupDirectory.maximumBytes ? '500 MB' : SvnSetupDirectory.formatBytes(limit)
    return `Setup preservation exceeds ${limitLabel}: ${directory} (add a backup exclude in Configuration > Worktrees)`
  }

  /** Human-readable byte size used in refusal messages and cards (D22). */
  static formatBytes(bytes: number): string {
    const gib = 1024 * 1024 * 1024
    const mib = 1024 * 1024
    const kib = 1024
    if (bytes >= gib) {
      const value = bytes / gib
      return `${Number.isInteger(value) ? value : value.toFixed(1)} GB`
    }
    if (bytes >= mib) {
      const value = bytes / mib
      return `${Number.isInteger(value) ? value : value.toFixed(1)} MB`
    }
    if (bytes >= kib) {
      const value = bytes / kib
      return `${Number.isInteger(value) ? value : value.toFixed(1)} KB`
    }
    return `${bytes} B`
  }

  private static async hash(path: string): Promise<string> { return createHash('sha256').update(await readFile(path)).digest('hex') }
}
