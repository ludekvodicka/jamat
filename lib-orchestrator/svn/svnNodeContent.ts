import { createHash } from 'node:crypto'
import { mkdtemp, open, readFile, rm, rmdir, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { CommandRunner } from '../shared/commandInvoker.types'

export class SvnNodeContent {
  private static readonly bufferBytesConst = 65_536
  /** One per concurrent file read of an assembly read (`SvnAssemblyReader.fileReadsConst`). */
  private static readonly buffersKeptConst = 32
  private static readonly buffers: Buffer[] = []

  static async exportedFiles(svn: CommandRunner, cwd: string, files: readonly { path: string; url: string }[], revision: number): Promise<Map<string, string>> {
    const hashes = new Map<string, string>()
    const groups = new Map<string, typeof files[number][]>()
    for (const file of files) {
      const parent = file.url.slice(0, file.url.lastIndexOf('/'))
      groups.set(parent, [...groups.get(parent) ?? [], file])
    }
    for (const [parent, members] of groups) {
      if (members.length === 1) {
        hashes.set(members[0].path, await this.exported(svn, cwd, `${members[0].url}@${revision}`, revision))
        continue
      }
      const directory = await mkdtemp(join(tmpdir(), 'jamat-svn-content-'))
      const snapshot = join(directory, 'content')
      try {
        const result = await svn.run(cwd, ['export', '--non-interactive', '--ignore-externals', '--ignore-keywords', '--native-eol', 'LF',
          '--depth', 'files', '-r', String(revision), '--', `${parent}@${revision}`, snapshot])
        if (result.code !== 0 || result.failure !== null) throw new Error(result.stderr || `SVN content export failed: ${result.failure}`)
        for (const file of members) {
          const leaf = decodeURIComponent(file.url.slice(parent.length + 1))
          if (!leaf || leaf === '.' || leaf === '..' || /[\\/]/.test(leaf)) throw new Error(`Invalid publication filename: ${file.path}`)
          hashes.set(file.path, await this.hash(join(snapshot, leaf)))
        }
      } finally { await rm(snapshot, { recursive: true, force: true }); await rmdir(directory) }
    }
    return hashes
  }

  /**
   * Reads through a reused buffer. A read stream allocates a new 64 KiB ArrayBuffer per file, and in
   * Electron's main process that allocation was half the CPU of hashing a 7,800-file worktree.
   */
  static async hash(file: string): Promise<string> {
    const buffer = SvnNodeContent.buffers.pop() ?? Buffer.allocUnsafe(SvnNodeContent.bufferBytesConst)
    try {
      const handle = await open(file, 'r')
      try {
        const hash = createHash('sha256')
        for (let read = await handle.read(buffer, 0, buffer.length, null); read.bytesRead > 0;
          read = await handle.read(buffer, 0, buffer.length, null))
          hash.update(buffer.subarray(0, read.bytesRead))
        return hash.digest('hex')
      } finally { await handle.close() }
    } finally { if (SvnNodeContent.buffers.length < SvnNodeContent.buffersKeptConst) SvnNodeContent.buffers.push(buffer) }
  }

  static async exported(svn: CommandRunner, cwd: string, target: string, revision?: number | 'BASE', workingTranslation = false): Promise<string> {
    const directory = await mkdtemp(join(tmpdir(), 'jamat-svn-content-'))
    const file = join(directory, 'content')
    try {
      const result = await svn.run(cwd, ['export', '--non-interactive', ...workingTranslation ? [] : ['--ignore-keywords', '--native-eol', 'LF'],
        ...(revision === undefined ? [] : ['-r', String(revision)]), '--', target, file])
      if (result.code !== 0 || result.failure !== null) throw new Error(`Cannot read SVN content for ${target}: ${result.stderr || result.failure}`)
      return await SvnNodeContent.hash(file)
    } finally {
      await unlink(file).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error })
      await rmdir(directory)
    }
  }

  /**
   * Standard SVN keyword aliases expanded by `svn:keywords`. `svn export -r BASE` on a file
   * scheduled for deletion (`svn delete --keep-local`) expands keywords at revision `-1` instead
   * of the working file's committed revision (WS-PUB-08), so when raw hashes differ we compare
   * the working file with its declared keywords unexpanded against `--ignore-keywords -r BASE`.
   */
  private static readonly keywordAliasesConst: Readonly<Record<string, readonly string[]>> = {
    date: ['Date', 'LastChangedDate'],
    lastchangeddate: ['Date', 'LastChangedDate'],
    revision: ['Revision', 'LastChangedRevision', 'Rev'],
    lastchangedrevision: ['Revision', 'LastChangedRevision', 'Rev'],
    rev: ['Revision', 'LastChangedRevision', 'Rev'],
    author: ['Author', 'LastChangedBy'],
    lastchangedby: ['Author', 'LastChangedBy'],
    headurl: ['HeadURL', 'URL'],
    url: ['HeadURL', 'URL'],
    id: ['Id'],
    header: ['Header'],
  }

  static unexpandKeywords(text: string, keywordsProp: string): string {
    const names = new Set<string>()
    for (const token of keywordsProp.split(/\s+/)) {
      if (token.length === 0) continue
      const eq = token.indexOf('=')
      if (eq > 0) { names.add(token.slice(0, eq)); continue }
      const aliases = SvnNodeContent.keywordAliasesConst[token.toLowerCase()]
      if (aliases !== undefined) for (const alias of aliases) names.add(alias)
      else names.add(token)
    }
    if (names.size === 0) return text
    const escaped = [...names].map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')
    const pattern = new RegExp(`\\$(${escaped})(::?[^$\\r\\n]*?)\\$`, 'g')
    return text.replace(pattern, (_match, name: string, body: string) => body.startsWith('::') ? `$${name}::$`: `$${name}$`)
  }

  static async matchesBaseKeywords(svn: CommandRunner, cwd: string, target: string, workingFile: string): Promise<boolean> {
    const prop = await svn.run(cwd, ['propget', '--non-interactive', '-r', 'BASE', 'svn:keywords', '--', target])
    if (prop.code !== 0 || prop.failure !== null || prop.stdout.trim().length === 0) return false
    const directory = await mkdtemp(join(tmpdir(), 'jamat-svn-kw-'))
    const file = join(directory, 'content')
    try {
      const result = await svn.run(cwd, ['export', '--non-interactive', '--ignore-keywords', '-r', 'BASE', '--', target, file])
      if (result.code !== 0 || result.failure !== null) return false
      const [baseBytes, workingBytes] = await Promise.all([readFile(file), readFile(workingFile)])
      if (baseBytes.includes(0) || workingBytes.includes(0)) return false
      const unexpanded = Buffer.from(SvnNodeContent.unexpandKeywords(workingBytes.toString('latin1'), prop.stdout), 'latin1')
      return unexpanded.equals(baseBytes)
    } finally {
      await unlink(file).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error })
      await rmdir(directory)
    }
  }
}
