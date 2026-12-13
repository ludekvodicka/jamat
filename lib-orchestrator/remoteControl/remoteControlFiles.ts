import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { open, readdir, realpath, stat } from 'node:fs/promises'
import { basename, dirname, join, parse, resolve } from 'node:path'
import { PathCompare } from '../shared/pathCompare'
import type {
  RemoteControlError,
  RemoteControlFileChunkDto,
  RemoteControlFileEntryDto,
  RemoteControlFileSkippedDto,
  RemoteControlFilesListDto,
  RemoteControlStepResult,
} from './remoteControlApi.types'
import { RemoteControlFilesConst } from './remoteControlProtocol'

/** The one fact the scope is derived from: where the named session works on this computer. */
export interface RemoteControlFilesSessionPort {
  workingContext(sessionId: string): Promise<{ ok: true; value: { cwd: string } } | { ok: false; detail: string }>
}

export interface RemoteControlFilesReadRequest {
  path: string
  version: string
  offset: number
  length: number
}

/**
 * The source half of `files pull`. A caller may read only regular files inside the filesystem root
 * (drive or UNC share) of the named session's working directory, after links are followed. That is
 * the reach `session-workspace.files` already gives a peer through the Project Folder, so the pull
 * adds no right. Each read is proved again, because the source keeps no state between calls.
 */
export class RemoteControlFiles {
  private readonly sessions: RemoteControlFilesSessionPort

  constructor(sessions: RemoteControlFilesSessionPort) {
    this.sessions = sessions
  }

  async list(sessionId: string, path: string): Promise<RemoteControlStepResult<RemoteControlFilesListDto>> {
    const scope = await this.scopeOf(sessionId)
    if (!scope.ok) return scope
    const requested = resolve(scope.value.cwd, path)
    if (RemoteControlFiles.isPattern(dirname(requested)))
      return RemoteControlFiles.error('invalid-request', 'Only the last path segment may hold * or ?')
    const named = basename(requested)
    let directory: string
    let pattern: string
    let candidates: string[]
    if (RemoteControlFiles.isPattern(named)) {
      const real = await this.provenDirectory(scope.value.root, dirname(requested))
      if (!real.ok) return real
      directory = real.value
      pattern = named
      candidates = await RemoteControlFiles.matching(directory, pattern)
    } else {
      const real = await RemoteControlFiles.realOf(requested)
      if (real === null) return RemoteControlFiles.error('not-found', `${requested} does not exist`)
      if (!PathCompare.isInside(scope.value.root, real)) return RemoteControlFiles.outside(real, scope.value.root)
      const info = await stat(real)
      if (info.isDirectory()) {
        directory = real
        pattern = '*'
        candidates = await RemoteControlFiles.matching(directory, pattern)
      } else if (info.isFile()) {
        directory = dirname(real)
        pattern = basename(real)
        candidates = [real]
      } else return RemoteControlFiles.error('invalid-request', `${real} is not a regular file`)
    }
    const found: Omit<RemoteControlFileEntryDto, 'sha256'>[] = []
    const skipped: RemoteControlFileSkippedDto[] = []
    for (const candidate of candidates) {
      const real = await RemoteControlFiles.realOf(candidate)
      if (real === null || !PathCompare.isInside(scope.value.root, real)) continue
      const info = await stat(real)
      if (!info.isFile()) continue
      const name = basename(candidate)
      if (info.size > RemoteControlFilesConst.fileBytesMaxConst)
        skipped.push({ name, path: real, size: info.size, reason: 'too-large' })
      else found.push({ name, path: real, size: info.size, version: RemoteControlFiles.versionOf(info) })
    }
    if (found.length + skipped.length === 0)
      return RemoteControlFiles.error('not-found', `No file matches ${pattern} in ${directory}`)
    if (found.length + skipped.length > RemoteControlFilesConst.filesMaxConst)
      return RemoteControlFiles.error('invalid-request',
        `${found.length + skipped.length} files match; one pull takes at most ${RemoteControlFilesConst.filesMaxConst}, narrow the pattern`)
    const totalBytes = found.reduce((sum, file) => sum + file.size, 0)
    if (totalBytes > RemoteControlFilesConst.callBytesMaxConst)
      return RemoteControlFiles.error('invalid-request',
        `${found.length} files hold ${RemoteControlFiles.megabytes(totalBytes)}; one pull takes at most ${RemoteControlFiles.megabytes(RemoteControlFilesConst.callBytesMaxConst)}, narrow the pattern`)
    const files: RemoteControlFileEntryDto[] = []
    for (const file of found) files.push({ ...file, sha256: await RemoteControlFiles.sha256Of(file.path) })
    return { ok: true, value: { sessionId, directory, pattern, files, skipped, totalBytes } }
  }

  async read(sessionId: string, request: RemoteControlFilesReadRequest): Promise<RemoteControlStepResult<RemoteControlFileChunkDto>> {
    const scope = await this.scopeOf(sessionId)
    if (!scope.ok) return scope
    const real = await RemoteControlFiles.realOf(resolve(scope.value.cwd, request.path))
    if (real === null) return RemoteControlFiles.error('not-found', `${request.path} does not exist`)
    if (!PathCompare.isInside(scope.value.root, real)) return RemoteControlFiles.outside(real, scope.value.root)
    const handle = await open(real, 'r')
    try {
      const info = await handle.stat()
      if (!info.isFile()) return RemoteControlFiles.error('invalid-request', `${real} is not a regular file`)
      if (info.size > RemoteControlFilesConst.fileBytesMaxConst)
        return RemoteControlFiles.error('invalid-request', `${real} exceeds the ${RemoteControlFiles.megabytes(RemoteControlFilesConst.fileBytesMaxConst)} limit of one file`)
      if (RemoteControlFiles.versionOf(info) !== request.version)
        return RemoteControlFiles.error('conflict', `${real} changed since it was listed`, { sourceCode: 'changed' })
      if (request.offset > info.size || (request.offset === info.size && info.size > 0))
        return RemoteControlFiles.error('invalid-request', `Offset ${request.offset} is past the end of ${real}`)
      const length = Math.min(request.length, RemoteControlFilesConst.chunkBytesConst, info.size - request.offset)
      const bytes = Buffer.alloc(length)
      let read = 0
      while (read < length) {
        const step = await handle.read(bytes, read, length - read, request.offset + read)
        if (step.bytesRead === 0) break
        read += step.bytesRead
      }
      if (read !== length) return RemoteControlFiles.error('conflict', `${real} changed while it was read`, { sourceCode: 'changed' })
      return { ok: true, value: {
        sessionId,
        path: real,
        version: request.version,
        offset: request.offset,
        length,
        totalSize: info.size,
        eof: request.offset + length >= info.size,
        base64: bytes.toString('base64'),
      } }
    } finally {
      await handle.close()
    }
  }

  private async scopeOf(sessionId: string): Promise<RemoteControlStepResult<{ cwd: string; root: string }>> {
    const context = await this.sessions.workingContext(sessionId)
    if (!context.ok) return RemoteControlFiles.error('not-found', context.detail)
    const cwd = await RemoteControlFiles.realOf(context.value.cwd)
    if (cwd === null) return RemoteControlFiles.error('not-found', `The session's working directory ${context.value.cwd} does not exist`)
    return { ok: true, value: { cwd, root: parse(cwd).root } }
  }

  private async provenDirectory(root: string, path: string): Promise<RemoteControlStepResult<string>> {
    const real = await RemoteControlFiles.realOf(path)
    if (real === null) return RemoteControlFiles.error('not-found', `${path} does not exist`)
    if (!PathCompare.isInside(root, real)) return RemoteControlFiles.outside(real, root)
    if (!(await stat(real)).isDirectory()) return RemoteControlFiles.error('invalid-request', `${real} is not a directory`)
    return { ok: true, value: real }
  }

  /** `*` is any run of characters and `?` one character, within one name; nothing else is special. */
  static matcher(pattern: string): RegExp {
    const source = [...pattern].map((character) => character === '*' ? '.*' : character === '?' ? '.'
      : character.replace(/[.+^${}()|[\]\\]/g, '\\$&')).join('')
    return new RegExp(`^${source}$`, PathCompare.caseInsensitiveConst ? 'si' : 's')
  }

  private static isPattern(value: string): boolean {
    return /[*?]/.test(value)
  }

  private static async matching(directory: string, pattern: string): Promise<string[]> {
    const matcher = RemoteControlFiles.matcher(pattern)
    const names = (await readdir(directory)).filter((name) => matcher.test(name)).sort()
    return names.map((name) => join(directory, name))
  }

  private static versionOf(info: { size: number; mtimeMs: number }): string {
    return `${info.size}:${info.mtimeMs}`
  }

  private static async realOf(path: string): Promise<string | null> {
    try { return await realpath(path) }
    catch { return null }
  }

  private static async sha256Of(path: string): Promise<string> {
    const hash = createHash('sha256')
    for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer)
    return hash.digest('hex')
  }

  private static megabytes(bytes: number): string {
    return `${(bytes / 1_048_576).toFixed(1)} MB`
  }

  private static outside(path: string, root: string): RemoteControlStepResult<never> {
    return RemoteControlFiles.error('forbidden', `${path} is outside ${root}, the filesystem root of the source session`)
  }

  private static error(code: RemoteControlError['code'], detail: string, data?: Record<string, unknown>): RemoteControlStepResult<never> {
    return { ok: false, error: { code, detail, ...(data === undefined ? {} : { data }) } }
  }
}
