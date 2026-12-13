import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, rename, unlink, type FileHandle } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import type { RemoteControlError, RemoteControlResponse, RemoteControlStepResult } from '../../lib-orchestrator/remoteControl/remoteControlApi.types'
import { RemoteControlFilesConst } from '../../lib-orchestrator/remoteControl/remoteControlProtocol'
import { ErrorText } from '../../lib-orchestrator/shared/errorText'
import { JsonShape } from '../../lib-orchestrator/shared/jsonShape'
import { PathCompare } from '../../lib-orchestrator/shared/pathCompare'

export interface FilePullDeps {
  /** One `files.read` on the source, for the session the listing was asked for. */
  read(request: { path: string; version: string; offset: number; length: number }): Promise<RemoteControlResponse>
}

export interface FilePullFileResult {
  name: string
  sourcePath: string
  /** The local file, or null when nothing was written. */
  path: string | null
  size: number
  sha256: string | null
  state: 'written' | 'exists' | 'too-large' | 'failed'
  detail?: string
}

export interface FilePullResult {
  sessionId: string
  sourceDirectory: string
  pattern: string
  to: string
  files: FilePullFileResult[]
  written: number
  writtenBytes: number
}

interface ListedFile {
  name: string
  path: string
  size: number
  version: string
  sha256: string
}

/**
 * The controller half of `files pull`. The listing and every chunk come from another computer, so
 * each is checked before it touches the disk: a name is one plain file name, sizes stay inside the
 * protocol limits, and the bytes written must hash to what the listing promised. Files are written
 * only directly inside `to`; an existing file is replaced only with `overwrite`.
 */
export class FilePull {
  private static readonly namePatternConst = /^[^\\/:*?"<>|\x00-\x1f]+$/
  private static readonly reservedNamePatternConst = /^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i
  private static readonly transportCodesConst: readonly RemoteControlError['code'][] = ['unavailable', 'timeout', 'protocol-mismatch']

  private readonly deps: FilePullDeps

  constructor(deps: FilePullDeps) {
    this.deps = deps
  }

  async pull(listing: unknown, to: string, overwrite: boolean): Promise<RemoteControlStepResult<FilePullResult>> {
    const parsed = FilePull.listingOf(listing)
    if (parsed === null)
      return { ok: false, error: { code: 'operation-failed', detail: 'The source answered an invalid file listing' } }
    const directory = resolve(to)
    await mkdir(directory, { recursive: true })
    const results: FilePullFileResult[] = parsed.skipped.map((file) => ({ name: file.name, sourcePath: file.path, path: null,
      size: file.size, sha256: null, state: 'too-large', detail: `Larger than ${FilePull.megabytes(RemoteControlFilesConst.fileBytesMaxConst)}; the source does not send it` }))
    const seen = new Set<string>()
    let stopped: string | null = null
    for (const file of parsed.files) {
      const key = PathCompare.comparable(join(directory, file.name))
      if (!FilePull.safeName(file.name) || seen.has(key)) {
        results.push(FilePull.failed(file, seen.has(key) ? 'The listing names this file twice' : 'The source named an unsafe file name'))
        continue
      }
      seen.add(key)
      if (stopped !== null) {
        results.push(FilePull.failed(file, `Not attempted: ${stopped}`))
        continue
      }
      const result = await this.one(file, directory, overwrite).catch((error: unknown): RemoteControlStepResult<never> =>
        ({ ok: false, error: { code: 'operation-failed', detail: ErrorText.of(error) } }))
      if (result.ok) results.push(result.value)
      else {
        results.push(FilePull.failed(file, result.error.detail))
        if (FilePull.transportCodesConst.includes(result.error.code)) stopped = result.error.detail
      }
    }
    const written = results.filter((file) => file.state === 'written')
    return { ok: true, value: {
      sessionId: parsed.sessionId,
      sourceDirectory: parsed.directory,
      pattern: parsed.pattern,
      to: directory,
      files: results,
      written: written.length,
      writtenBytes: written.reduce((sum, file) => sum + file.size, 0),
    } }
  }

  /** The envelope `files pull` prints: success only when every listed file was written. */
  static outcomeOf(result: FilePullResult): RemoteControlStepResult<FilePullResult> {
    const missing = result.files.filter((file) => file.state !== 'written')
    if (missing.length === 0) return { ok: true, value: result }
    const detail = `${missing.length} of ${result.files.length} files were not written`
    if (missing.every((file) => file.state === 'exists'))
      return { ok: false, error: { code: 'conflict', detail: `${detail}: they exist in ${result.to}; pass --overwrite to replace them`, data: { ...result } } }
    return { ok: false, error: { code: 'operation-failed', detail, data: { ...result } } }
  }

  private async one(file: ListedFile, directory: string, overwrite: boolean): Promise<RemoteControlStepResult<FilePullFileResult>> {
    const target = join(directory, file.name)
    if (dirname(target) !== directory) throw new Error(`A checked name left the target directory: ${file.name}`)
    const writing = overwrite ? join(directory, `.${file.name}.${randomUUID()}.partial`) : target
    let handle: FileHandle
    try { handle = await open(writing, 'wx') }
    catch (error) {
      if (!overwrite && JsonShape.record(error)?.code === 'EEXIST')
        return { ok: true, value: { name: file.name, sourcePath: file.path, path: target, size: file.size, sha256: null, state: 'exists' } }
      return { ok: false, error: { code: 'operation-failed', detail: `Cannot write ${writing}: ${ErrorText.of(error)}` } }
    }
    let completed = false
    try {
      const hash = createHash('sha256')
      let offset = 0
      while (offset < file.size) {
        const length = Math.min(RemoteControlFilesConst.chunkBytesConst, file.size - offset)
        const response = await this.deps.read({ path: file.path, version: file.version, offset, length })
        if (!response.ok) return { ok: false, error: response.error }
        const bytes = FilePull.chunkOf(response.value, file, offset)
        if (bytes === null) return { ok: false, error: { code: 'operation-failed', detail: `The source answered an invalid chunk at offset ${offset}` } }
        await handle.write(bytes, 0, bytes.length, offset)
        hash.update(bytes)
        offset += bytes.length
      }
      const sha256 = hash.digest('hex')
      if (sha256 !== file.sha256)
        return { ok: false, error: { code: 'operation-failed', detail: 'The file changed while it was copied; pull it again' } }
      await handle.close()
      if (overwrite) await rename(writing, target)
      completed = true
      return { ok: true, value: { name: file.name, sourcePath: file.path, path: target, size: file.size, sha256, state: 'written' } }
    } finally {
      if (!completed) {
        await handle.close().catch(() => undefined)
        await unlink(writing).catch(() => undefined)
      }
    }
  }

  private static chunkOf(value: unknown, file: ListedFile, offset: number): Buffer | null {
    const chunk = JsonShape.record(value)
    if (chunk === null || chunk.offset !== offset || chunk.version !== file.version || chunk.totalSize !== file.size
      || typeof chunk.base64 !== 'string' || chunk.base64.length > RemoteControlFilesConst.chunkBase64LengthMaxConst
      || !/^[A-Za-z0-9+/]*={0,2}$/.test(chunk.base64))
      return null
    const bytes = Buffer.from(chunk.base64, 'base64')
    if (bytes.length === 0 || bytes.length !== chunk.length || offset + bytes.length > file.size) return null
    return bytes
  }

  private static listingOf(value: unknown): { sessionId: string; directory: string; pattern: string; files: ListedFile[]; skipped: { name: string; path: string; size: number }[] } | null {
    const listing = JsonShape.record(value)
    if (listing === null || typeof listing.sessionId !== 'string' || typeof listing.directory !== 'string'
      || typeof listing.pattern !== 'string' || !Array.isArray(listing.files) || !Array.isArray(listing.skipped)
      || listing.files.length + listing.skipped.length > RemoteControlFilesConst.filesMaxConst)
      return null
    const files: ListedFile[] = []
    for (const entry of listing.files) {
      const file = JsonShape.record(entry)
      if (file === null || typeof file.name !== 'string' || typeof file.path !== 'string' || typeof file.version !== 'string'
        || typeof file.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(file.sha256)
        || !Number.isSafeInteger(file.size) || (file.size as number) < 0 || (file.size as number) > RemoteControlFilesConst.fileBytesMaxConst)
        return null
      files.push({ name: file.name, path: file.path, size: file.size as number, version: file.version, sha256: file.sha256 })
    }
    if (files.reduce((sum, file) => sum + file.size, 0) > RemoteControlFilesConst.callBytesMaxConst) return null
    const skipped: { name: string; path: string; size: number }[] = []
    for (const entry of listing.skipped) {
      const file = JsonShape.record(entry)
      if (file === null || typeof file.name !== 'string' || typeof file.path !== 'string' || !Number.isSafeInteger(file.size))
        return null
      skipped.push({ name: file.name, path: file.path, size: file.size as number })
    }
    return { sessionId: listing.sessionId, directory: listing.directory, pattern: listing.pattern, files, skipped }
  }

  /** One plain file name that is valid on Windows too, so no name can address another directory or a device. */
  static safeName(name: string): boolean {
    return name.length > 0 && name.length <= 255 && name !== '.' && name !== '..'
      && FilePull.namePatternConst.test(name) && !/[. ]$/.test(name) && !FilePull.reservedNamePatternConst.test(name)
  }

  private static failed(file: { name: string; path: string; size: number }, detail: string): FilePullFileResult {
    return { name: file.name, sourcePath: file.path, path: null, size: file.size, sha256: null, state: 'failed', detail }
  }

  private static megabytes(bytes: number): string {
    return `${(bytes / 1_048_576).toFixed(1)} MB`
  }
}
