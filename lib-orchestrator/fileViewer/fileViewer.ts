import { createHash, randomUUID } from 'node:crypto'
import { closeSync, fstatSync, ftruncateSync, openSync, readSync, realpathSync, statSync, writeSync } from 'node:fs'
import { realpath, stat } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, join, parse, relative, resolve } from 'node:path'

import { ErrorText } from '../shared/errorText'
import { PathCompare } from '../shared/pathCompare'
import { FileViewerGrantBoundary } from './access/fileViewerGrantBoundary'
import {
  FileViewerGrantStore,
  type StoredFileViewerResource,
} from './access/fileViewerGrantStore'
import { FileContentNotAFileError, FileContentReader } from './content/fileContentReader'
import { FileFormatRegistry } from './content/fileFormatRegistry'
import { FileViewerTextEncoding } from './content/fileViewerTextEncoding'
import { FileViewerLimits } from './fileViewerLimits'
import { MarkdownTaskLines } from './markdownTaskLines'
import { FileDirectoryReader } from './directory/fileDirectoryReader'
import type {
  FileViewerChunkResult,
  FileViewerDirectory,
  FileViewerDirectoryResult,
  FileViewerDocument,
  FileViewerDocumentSource,
  FileViewerGrantedFile,
  FileViewerOpenResult,
  FileViewerPathResult,
  FileViewerRelativeTextResult,
  FileViewerResource,
  FileViewerResourceResult,
  FileViewerSaveRequest,
  FileViewerSaveResult,
  FileViewerTextResult,
  FileViewerToggleTaskRequest,
  FileViewerToggleTaskResult,
  FileViewerVersionResult,
} from './fileViewerApi.types'

export interface FileViewerChangedFileAccess {
  sessionId: string
  cwd: string
  path: string
  nodeKind: 'file' | 'directory'
  workingTree?: FileViewerDocumentSource['workingTree']
}

export interface FileViewerDeps {
  /** The one slot a caller fills: a test that wants to look at the grants it handed out. */
  grants?: FileViewerGrantStore
}

/**
 * Every door into a document or a directory, and the proof each one needs.
 *
 * **The six doors keep their own cascades on purpose.** They look alike - resolve, prove the path
 * is inside a root, open - and what differs between them is exactly the part that matters: which
 * root the path is proved against, and when. `openWorkspace` proves against the session's own root;
 * `openFilesystem` proves against the volume root and does it TWICE, before and after `realpath`,
 * because a path that resolves out of the volume is a different question from one that was written
 * out of it; `openChanged` proves against an anchor's parent; `openDetected` walks a cascade of
 * roots and takes the narrowest that can prove itself again on restore; `openScriptLog` proves
 * against the folder of the log a session's history named. Folding them into one helper
 * would hide the differences behind a parameter, and the differences are the security.
 *
 * What they DO share is here rather than repeated: the containment check itself is
 * `access/FileViewerGrantBoundary`, beside the store whose grants it makes mean something, and every
 * read that hands bytes back asks it again.
 */
export class FileViewer {
  private readonly grants: FileViewerGrantStore
  private readonly content: FileContentReader
  private readonly directories: FileDirectoryReader

  constructor(deps?: FileViewerDeps) {
    this.grants = deps?.grants ?? new FileViewerGrantStore()
    this.content = new FileContentReader()
    this.directories = new FileDirectoryReader()
  }

  async openWorkspace(
    ownerId: string,
    sessionId: string,
    cwd: string,
    path: string,
    supportsDiff = false,
  ): Promise<FileViewerOpenResult> {
    try {
      const rootPath = await realpath(cwd)
      const requested = isAbsolute(path) ? resolve(path) : resolve(rootPath, path)
      const realPath = await FileViewer.existingPathOrMarkdown(requested)
      if (!PathCompare.isInside(rootPath, realPath))
        return { ok: false, code: 'outside-root', detail: 'The file is outside the session root' }
      return await this.openExisting(
        ownerId,
        rootPath,
        realPath,
        { kind: 'workspace', sessionId, path: realPath },
        supportsDiff,
      )
    }
    catch (error) { return FileViewer.openFailure(error) }
  }

  async openFilesystem(
    ownerId: string,
    sessionId: string,
    cwd: string,
    path: string,
    supportsDiff = false,
  ): Promise<FileViewerOpenResult> {
    if (!isAbsolute(path))
      return { ok: false, code: 'invalid-source', detail: 'The filesystem path is not absolute' }
    try {
      const workspaceRoot = await realpath(cwd)
      const rootPath = FileViewer.filesystemRoot(workspaceRoot)
      const requested = resolve(path)
      if (!PathCompare.isInside(rootPath, requested))
        return { ok: false, code: 'outside-root', detail: 'The file is outside the session filesystem root' }
      const realPath = await FileViewer.existingPathOrMarkdown(requested)
      if (!PathCompare.isInside(rootPath, realPath))
        return { ok: false, code: 'outside-root', detail: 'The file is outside the session filesystem root' }
      return await this.openExisting(
        ownerId,
        rootPath,
        realPath,
        { kind: 'filesystem', sessionId, path: realPath },
        supportsDiff,
      )
    }
    catch (error) { return FileViewer.openFailure(error) }
  }

  async openChanged(
    ownerId: string,
    access: FileViewerChangedFileAccess,
  ): Promise<FileViewerOpenResult> {
    if (access.nodeKind !== 'file')
      return { ok: false, code: 'not-file', detail: 'A directory cannot be opened as a document' }
    try {
      const rootPath = await realpath(access.cwd)
      const requested = resolve(access.path)
      let realPath = requested
      let exists = true
      try { realPath = await realpath(requested) }
      catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error
        exists = false
        // A file that is not there cannot be resolved, but its directory usually can, and the path
        // has to end up in the same form as `rootPath` or the comparison below is between two
        // spellings of the same place. Without this a caller that wrote the path any way other than
        // the canonical one - an 8.3 short name on Windows, a symlinked parent - gets a file inside
        // its own session root classified as external, and a grant rooted at a path that stops
        // proving itself the moment the file appears.
        try { realPath = join(await realpath(dirname(requested)), basename(requested)) }
        catch { /* the parent is gone too, so the path as written is all there is to go on */ }
      }
      const workspace = PathCompare.isInside(rootPath, realPath)
      const source: FileViewerDocumentSource = workspace
        ? { kind: 'workspace', sessionId: access.sessionId, path: realPath }
        : {
          kind: 'external',
          sessionId: access.sessionId,
          path: realPath,
          anchorPath: requested,
        }
      const grantRoot = workspace ? rootPath : exists ? await realpath(dirname(realPath)) : dirname(realPath)
      return await this.openTrusted(
        ownerId,
        grantRoot,
        realPath,
        { ...source, ...(access.workingTree === undefined ? {} : { workingTree: access.workingTree }) },
        true,
        true,
      )
    }
    catch (error) { return FileViewer.openFailure(error) }
  }

  async restoreExternal(
    ownerId: string,
    access: FileViewerChangedFileAccess,
    targetPath: string,
    supportsDiff: boolean,
  ): Promise<FileViewerOpenResult> {
    if (access.nodeKind !== 'file')
      return { ok: false, code: 'not-file', detail: 'The external anchor is not a file' }
    try {
      const anchorParent = await realpath(dirname(access.path))
      const target = await FileViewer.existingPathOrMarkdown(resolve(targetPath))
      if (!PathCompare.isInside(anchorParent, target))
        return { ok: false, code: 'outside-root', detail: 'The file is outside the external directory grant' }
      return await this.openExisting(
        ownerId,
        anchorParent,
        target,
        {
          kind: 'external',
          sessionId: access.sessionId,
          path: target,
          anchorPath: resolve(access.path),
        },
        supportsDiff,
      )
    }
    catch (error) { return FileViewer.openFailure(error) }
  }

  /**
   * Main-only path boundary: `path` comes from a terminal detection lookup or an authorized local
   * control request, never from a renderer or remote peer. The cascade picks the narrowest source
   * that can prove itself again on restore, so only a target no session cwd covers falls through to
   * the `detected` source and its target-root grant.
   */
  async openDetected(
    ownerId: string,
    sessionId: string,
    cwd: string | null,
    path: string,
    supportsDiff = false,
  ): Promise<FileViewerOpenResult> {
    try {
      const rootPath = cwd === null ? null : await realpath(cwd)
      const requested = rootPath !== null && !isAbsolute(path)
        ? resolve(rootPath, path)
        : resolve(path)
      const realPath = await FileViewer.existingPathOrMarkdown(requested)
      if (rootPath !== null) {
        if (PathCompare.isInside(rootPath, realPath))
          return await this.openExisting(
            ownerId,
            rootPath,
            realPath,
            { kind: 'workspace', sessionId, path: realPath },
            supportsDiff,
          )
        const sessionRoot = FileViewer.filesystemRoot(rootPath)
        if (PathCompare.isInside(sessionRoot, realPath))
          return await this.openExisting(
            ownerId,
            sessionRoot,
            realPath,
            { kind: 'filesystem', sessionId, path: realPath },
            supportsDiff,
          )
      }
      return await this.openExisting(
        ownerId,
        FileViewer.filesystemRoot(realPath),
        realPath,
        { kind: 'detected', sessionId, path: realPath },
        supportsDiff,
      )
    }
    catch (error) { return FileViewer.openFailure(error) }
  }

  /**
   * Main-only path boundary: `logPath` comes from `SessionManager.scriptLogOf`, which proved that the
   * parent's history names the run with a saved log. The grant root is that parent's log folder and
   * nothing wider. No diff mode: a log has no baseline.
   */
  async openScriptLog(
    ownerId: string,
    sessionId: string,
    runId: string,
    logPath: string,
  ): Promise<FileViewerOpenResult> {
    try {
      const rootPath = await realpath(dirname(logPath))
      const realPath = await realpath(logPath)
      if (!PathCompare.isInside(rootPath, realPath))
        return { ok: false, code: 'outside-root', detail: 'The log is outside its folder' }
      return await this.openExisting(
        ownerId,
        rootPath,
        realPath,
        { kind: 'scriptLog', sessionId, runId, path: realPath },
        false,
      )
    }
    catch (error) { return FileViewer.openFailure(error) }
  }

  async text(ownerId: string, documentId: string): Promise<FileViewerTextResult> {
    const found = this.grants.document(documentId, ownerId)
    if (!found.ok) return found
    const document = found.value.document
    // Named rather than excluded. The text kinds were whatever was left over, so a kind added later
    // - a pdf, an archive - would have been read as UTF-8 and handed to the renderer as text.
    if (document.kind.kind === 'missing')
      return { ok: false, code: 'missing', detail: 'The document no longer exists' }
    if (document.kind.kind !== 'markdown' && document.kind.kind !== 'code'
      && document.kind.kind !== 'text' && document.kind.kind !== 'svg'
      && document.kind.kind !== 'html')
      return { ok: false, code: 'not-text', detail: 'The document is not a text format' }
    if (!await FileViewerGrantBoundary.insideGrant(found.value.rootPath, document.path))
      return { ok: false, code: 'outside-root', detail: 'The document moved outside its grant' }
    const read = await this.content.text(document.path, document.contentVersion, FileViewerLimits.textBytes(document.kind))
    if (read.kind === 'text') return { ok: true, ...read }
    else if (read.kind === 'too-large')
      return {
        ok: true,
        ...read,
        detail: `The file is ${read.size} bytes; full text is limited to ${read.limit} bytes`,
      }
    else if (read.kind === 'binary') return { ok: true, ...read }
    else if (read.kind === 'missing')
      return { ok: false, code: 'missing', detail: 'The document no longer exists' }
    else if (read.kind === 'changed')
      return { ok: false, code: 'document-changed', detail: 'The document changed; refresh it' }
    else throw new Error(`Unknown file text read: ${JSON.stringify(read)}`)
  }

  async toggleTask(ownerId: string, request: FileViewerToggleTaskRequest): Promise<FileViewerToggleTaskResult> {
    const found = this.grants.document(request.documentId, ownerId)
    if (!found.ok || found.value.document.kind.kind !== 'markdown'
      || found.value.document.source.kind === 'scriptLog')
      return { ok: false, code: 'invalid-document', detail: 'The document is not an editable Markdown grant' }
    if (!Number.isSafeInteger(request.line) || request.line < 1 || typeof request.checked !== 'boolean')
      return { ok: false, code: 'not-a-task', detail: 'A task needs a positive line and a checked state' }
    const { document, rootPath } = found.value
    try {
      const resolved = realpathSync(document.path)
      if (!PathCompare.isInside(rootPath, resolved)
        || PathCompare.comparable(resolved) !== PathCompare.comparable(document.path))
        return { ok: false, code: 'invalid-document', detail: 'The document moved outside its grant' }
      // No await between validation and the one-byte write: two local views cannot both accept
      // the same version. Descriptor and path stats also detect replacement while reading.
      const handle = openSync(document.path, 'r+')
      try {
        const info = fstatSync(handle)
        const version = FileContentReader.versionOf(info.size, info.mtimeMs, info)
        if (!info.isFile() || version !== request.contentVersion || version !== document.contentVersion)
          return { ok: false, code: 'document-changed', detail: 'The document changed; refresh it' }
        if (info.size > FileViewerLimits.textBytes(document.kind))
          return { ok: false, code: 'invalid-document', detail: 'The document exceeds the full-text limit' }
        const bytes = Buffer.alloc(info.size)
        let read = 0
        while (read < bytes.length) {
          const count = readSync(handle, bytes, read, bytes.length - read, read)
          if (count === 0)
            return { ok: false, code: 'document-changed', detail: 'The document changed while reading' }
          read += count
        }
        const source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
        if (!MarkdownTaskLines.interactive(source))
          return { ok: false, code: 'not-interactive', detail: 'This document has not enabled interactive tasks' }
        const item = MarkdownTaskLines.parse(source).find((task) => task.line === request.line)
        if (!item || item.checked === request.checked)
          return { ok: false, code: 'not-a-task', detail: 'The line is not a task in the opposite state' }
        const lines = source.split(/(\r\n|\n|\r)/)
        const offset = Buffer.byteLength(lines.slice(0, (item.line - 1) * 2).join('')
          + lines[(item.line - 1) * 2]!.slice(0, item.markerColumn), 'utf8')
        const afterRead = fstatSync(handle)
        const current = statSync(document.path)
        if (FileContentReader.versionOf(afterRead.size, afterRead.mtimeMs, afterRead) !== version
          || FileContentReader.versionOf(current.size, current.mtimeMs, current) !== version)
          return { ok: false, code: 'document-changed', detail: 'The document changed while reading' }
        if (writeSync(handle, Buffer.from(request.checked ? 'x' : ' '), 0, 1, offset) !== 1)
          return { ok: false, code: 'io-error', detail: 'The task marker could not be written' }
        const after = fstatSync(handle)
        const contentVersion = FileContentReader.versionOf(after.size, after.mtimeMs, after)
        this.grants.refreshVersion(request.documentId, ownerId, contentVersion)
        return { ok: true, value: { contentVersion, line: item.line, checked: request.checked } }
      }
      finally { closeSync(handle) }
    }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      return { ok: false, code: code === 'ENOENT' || code === 'ENOTDIR' ? 'not-found' : 'io-error',
        detail: ErrorText.of(error) }
    }
  }

  async save(ownerId: string, request: FileViewerSaveRequest): Promise<FileViewerSaveResult> {
    const found = this.grants.document(request.documentId, ownerId)
    if (!found.ok) return found
    const { document, rootPath } = found.value
    const limit = FileViewerLimits.textBytes(document.kind)
    if (!FileViewerLimits.editable(document)) {
      if (document.source.kind !== 'scriptLog'
        && (document.kind.kind === 'markdown' || document.kind.kind === 'html'
          || document.kind.kind === 'code' || document.kind.kind === 'text'
          || document.kind.kind === 'svg')
        && document.size !== null && document.size > limit)
        return { ok: false, code: 'too-large', detail: `The file is ${document.size} bytes; editing is limited to ${limit} bytes` }
      return { ok: false, code: 'not-editable', detail: 'The document is not editable' }
    }
    if (typeof request.baseVersion !== 'string' || typeof request.text !== 'string')
      return { ok: false, code: 'invalid-document', detail: 'Save requires a base version and text' }
    try {
      const opened = await FileViewer.openContainedForWrite(rootPath, document.path)
      if (!opened.ok) return opened
      const handle = opened.handle
      try {
        const info = fstatSync(handle)
        if (!info.isFile())
          return { ok: false, code: 'not-editable', detail: 'The document is not a regular file' }
        if (info.size > limit)
          return { ok: false, code: 'too-large', detail: `The file is ${info.size} bytes; editing is limited to ${limit} bytes` }
        const version = FileContentReader.versionOf(info.size, info.mtimeMs, info)
        const bytes = Buffer.alloc(info.size)
        let read = 0
        while (read < bytes.length) {
          const count = readSync(handle, bytes, read, bytes.length - read, read)
          if (count === 0) {
            const current = fstatSync(handle)
            return {
              ok: false,
              code: 'conflict',
              currentVersion: FileContentReader.versionOf(current.size, current.mtimeMs, current),
              detail: 'The file changed while reading',
            }
          }
          read += count
        }
        if (bytes.includes(0))
          return { ok: false, code: 'not-editable', detail: 'The file contains NUL bytes' }
        try { new TextDecoder('utf-8', { fatal: true }).decode(bytes) }
        catch { return { ok: false, code: 'not-editable', detail: 'The file is not valid UTF-8 text' } }
        const next = FileViewerTextEncoding.apply(bytes, request.text)
        if (next.length > limit)
          return { ok: false, code: 'too-large', detail: `The edited text is ${next.length} bytes; editing is limited to ${limit} bytes` }
        const afterRead = fstatSync(handle)
        const current = statSync(document.path)
        const afterReadVersion = FileContentReader.versionOf(afterRead.size, afterRead.mtimeMs, afterRead)
        const pathVersion = FileContentReader.versionOf(current.size, current.mtimeMs, current)
        if (afterReadVersion !== version || pathVersion !== version)
          return { ok: false, code: 'conflict', currentVersion: pathVersion, detail: 'The file changed while reading' }
        if (version !== request.baseVersion) {
          if (next.equals(bytes)) {
            this.grants.refreshVersion(request.documentId, ownerId, version, bytes.length)
            return { ok: true, value: { contentVersion: version, size: bytes.length } }
          }
          return { ok: false, code: 'conflict', currentVersion: version, detail: 'The file changed on disk' }
        }
        let written = 0
        while (written < next.length) {
          const count = writeSync(handle, next, written, next.length - written, written)
          if (count === 0) return { ok: false, code: 'io-error', detail: 'The file could not be written' }
          written += count
        }
        ftruncateSync(handle, next.length)
        const after = fstatSync(handle)
        const contentVersion = FileContentReader.versionOf(after.size, after.mtimeMs, after)
        this.grants.refreshVersion(request.documentId, ownerId, contentVersion, after.size)
        return { ok: true, value: { contentVersion, size: after.size } }
      }
      finally { closeSync(handle) }
    }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT' || code === 'ENOTDIR')
        return { ok: false, code: 'not-found', detail: ErrorText.of(error) }
      if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS')
        return { ok: false, code: 'read-only', detail: ErrorText.of(error) }
      return { ok: false, code: 'io-error', detail: ErrorText.of(error) }
    }
  }

  private static async openContainedForWrite(
    rootPath: string,
    path: string,
  ): Promise<{ ok: true; handle: number } | { ok: false; code: 'invalid-document'; detail: string }> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const resolved = realpathSync(path)
      if (!PathCompare.isInside(rootPath, resolved)
        || PathCompare.comparable(resolved) !== PathCompare.comparable(path))
        return { ok: false, code: 'invalid-document', detail: 'The document moved outside its grant' }
      try { return { ok: true, handle: openSync(path, 'r+') } }
      catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (attempt === 0 && (code === 'EBUSY' || code === 'EPERM')) {
          await new Promise((resolveDelay) => setTimeout(resolveDelay, 50))
          continue
        }
        throw error
      }
    }
    throw new Error('Unreachable write-open retry exit')
  }

  /**
   * Whether the granted document still matches its file, without reading a byte of it.
   *
   * The grant is what makes this cheap AND safe: the path is one this owner already proved, so the
   * answer costs one `stat` and no caller ever names a path. A document opened while its file was
   * absent - which `openChanged` allows - holds no version, so a file that is still absent is
   * `unchanged` rather than a `missing` a viewer would keep reporting.
   */
  async version(ownerId: string, documentId: string): Promise<FileViewerVersionResult> {
    const found = this.grants.document(documentId, ownerId)
    if (!found.ok) return found
    const document = found.value.document
    // The `stat` comes BEFORE the containment check here, the one place in this class where it
    // does, because the containment check answers false for a path that no longer exists - which
    // is the very case this method was added to report. Nothing is handed back either way: a file
    // that is there is still checked, and a file that is gone has nothing to leak.
    const read = await this.content.version(document.path)
    if (read.kind === 'missing')
      return document.contentVersion === null
        ? { ok: true, kind: 'unchanged' }
        : { ok: true, kind: 'missing' }
    else if (read.kind === 'version') {
      if (!await FileViewerGrantBoundary.insideGrant(found.value.rootPath, document.path))
        return { ok: false, code: 'outside-root', detail: 'The document moved outside its grant' }
      const current = this.grants.document(documentId, ownerId)
      // A toggle can refresh this grant while the poll is reading its old version.
      if (current.ok && current.value.document.contentVersion !== document.contentVersion)
        return this.version(ownerId, documentId)
      return read.contentVersion === document.contentVersion
        ? { ok: true, kind: 'unchanged' }
        : { ok: true, kind: 'changed', contentVersion: read.contentVersion }
    }
    else throw new Error(`Unknown file version read: ${JSON.stringify(read)}`)
  }

  async chunk(ownerId: string, documentId: string, offset: number): Promise<FileViewerChunkResult> {
    return this.readBytes(ownerId, documentId, null, offset, 64 * 1024)
  }

  async readBytes(ownerId: string, documentId: string, expectedVersion: string | null, offset: number, length: number, signal?: AbortSignal): Promise<FileViewerChunkResult> {
    const found = this.grants.document(documentId, ownerId)
    if (!found.ok) return found
    const document = found.value.document
    if (document.kind.kind === 'missing')
      return { ok: false, code: 'missing', detail: 'The document no longer exists' }
    if (!await FileViewerGrantBoundary.insideGrant(found.value.rootPath, document.path))
      return { ok: false, code: 'outside-root', detail: 'The document moved outside its grant' }
    if (expectedVersion !== null && expectedVersion !== document.contentVersion)
      return { ok: false, code: 'document-changed', detail: 'The requested file version no longer matches its grant' }
    const read = await this.content.range(document.path, document.contentVersion, offset, length, signal)
    if (!this.grants.document(documentId, ownerId).ok)
      return { ok: false, code: 'document-expired', detail: 'The document was released during the read' }
    if (!await FileViewerGrantBoundary.insideGrant(found.value.rootPath, document.path))
      return { ok: false, code: 'outside-root', detail: 'The document moved outside its grant' }
    if (read.kind === 'chunk') return { ok: true, value: read.value }
    else if (read.kind === 'missing')
      return { ok: false, code: 'missing', detail: 'The document no longer exists' }
    else if (read.kind === 'changed')
      return { ok: false, code: 'document-changed', detail: 'The document changed; refresh it' }
    else if (read.kind === 'invalid-range')
      return { ok: false, code: 'invalid-range', detail: read.detail }
    else throw new Error(`Unknown file chunk read: ${JSON.stringify(read)}`)
  }

  async rootDirectory(
    ownerId: string,
    sessionId: string,
    cwd: string,
  ): Promise<FileViewerDirectoryResult> {
    try {
      const rootPath = await realpath(cwd)
      return await this.openDirectory(ownerId, rootPath, rootPath, {
        kind: 'workspace',
        sessionId,
        path: rootPath,
      })
    }
    catch (error) { return FileViewer.directoryFailure(error) }
  }

  async projectDirectory(
    ownerId: string,
    sessionId: string,
    cwd: string,
  ): Promise<FileViewerDirectoryResult> {
    try {
      const path = await realpath(cwd)
      return await this.openDirectory(ownerId, FileViewer.filesystemRoot(path), path, {
        kind: 'filesystem',
        sessionId,
        path,
      })
    }
    catch (error) { return FileViewer.directoryFailure(error) }
  }

  /**
   * Trusted-path primitive: `path` may only be supplied by main after a terminal detection proved
   * it, never by a renderer, and it is the REAL path that proof was taken on. `provenRoot` is the
   * root it was proved against; the grant reaches the root of the target's own drive or UNC share,
   * so a caller that proved a different one - which is what a junction across volumes produces -
   * is refused rather than handed the root nobody proved.
   */
  async directoryAt(
    ownerId: string,
    sessionId: string,
    path: string,
    provenRoot: string,
  ): Promise<FileViewerDirectoryResult> {
    try {
      const realPath = await realpath(resolve(path))
      if (PathCompare.comparable(realPath) !== PathCompare.comparable(path))
        return { ok: false, code: 'outside-root', detail: 'The directory is not the path that was proved' }
      const rootPath = FileViewer.filesystemRoot(realPath)
      if (PathCompare.comparable(rootPath) !== PathCompare.comparable(provenRoot))
        return { ok: false, code: 'outside-root', detail: 'The directory is outside the proved filesystem root' }
      return await this.openDirectory(ownerId, rootPath, realPath, {
        kind: 'detected',
        sessionId,
        path: realPath,
      })
    }
    catch (error) { return FileViewer.directoryFailure(error) }
  }

  async directoryForDocument(
    ownerId: string,
    documentId: string,
  ): Promise<FileViewerDirectoryResult> {
    const found = this.grants.document(documentId, ownerId)
    if (!found.ok) return found
    if (found.value.document.kind.kind === 'missing')
      return { ok: false, code: 'not-directory', detail: 'A missing file has no directory grant' }
    // A file opened out of that folder would carry this log's run id, and a restore reopens that run's log.
    if (found.value.document.source.kind === 'scriptLog')
      return { ok: false, code: 'not-directory', detail: 'A script log has no folder to browse' }
    try {
      const path = await realpath(dirname(found.value.document.path))
      if (!PathCompare.isInside(found.value.rootPath, path))
        return { ok: false, code: 'outside-root', detail: 'The parent is outside the explorer root' }
      return await this.openDirectory(
        ownerId,
        found.value.rootPath,
        path,
        found.value.document.source,
      )
    }
    catch (error) { return FileViewer.directoryFailure(error) }
  }

  async directoryEntry(
    ownerId: string,
    directoryId: string,
    entryId: string,
  ): Promise<FileViewerDirectoryResult> {
    const found = this.grants.entry(directoryId, entryId, ownerId)
    if (!found.ok) return found
    if (found.entry.targetKind !== 'directory')
      return { ok: false, code: 'not-directory', detail: 'The entry is not a directory' }
    try {
      const path = await realpath(found.entry.path)
      if (!PathCompare.isInside(found.directory.rootPath, path))
        return { ok: false, code: 'outside-root', detail: 'The directory is outside the explorer root' }
      return await this.openDirectory(
        ownerId,
        found.directory.rootPath,
        path,
        found.directory.source,
      )
    }
    catch (error) { return FileViewer.directoryFailure(error) }
  }

  async parentDirectory(ownerId: string, directoryId: string): Promise<FileViewerDirectoryResult> {
    const found = this.grants.directory(directoryId, ownerId)
    if (!found.ok) return found
    if (PathCompare.comparable(found.value.path) === PathCompare.comparable(found.value.rootPath))
      return { ok: false, code: 'outside-root', detail: 'The explorer is already at its root' }
    try {
      // Resolved BEFORE it is checked, which is what `directoryEntry`, `directoryForDocument` and
      // `openFileEntry` all do and this one did not. Checking the lexical parent and then listing
      // the resolved one is the swap this file defends against everywhere else: rename the parent
      // out of the way, put a junction in its place - no administrator rights needed on Windows -
      // and one press of `up` handed back the names, sizes and times of a directory outside the
      // grant root. Reproduced against this class during the 2026-08-24 review.
      const parent = await realpath(dirname(found.value.path))
      if (!PathCompare.isInside(found.value.rootPath, parent))
        return { ok: false, code: 'outside-root', detail: 'The parent is outside the explorer root' }
      return await this.openDirectory(ownerId, found.value.rootPath, parent, found.value.source)
    }
    catch (error) { return FileViewer.directoryFailure(error) }
  }

  async openFileEntry(
    ownerId: string,
    directoryId: string,
    entryId: string,
  ): Promise<FileViewerOpenResult> {
    const found = this.grants.entry(directoryId, entryId, ownerId)
    if (!found.ok)
      return {
        ok: false,
        code: found.code === 'wrong-owner' ? 'access-denied' : 'invalid-source',
        detail: found.detail,
      }
    if (found.entry.targetKind !== 'file')
      return { ok: false, code: 'not-file', detail: 'The entry is not a file' }
    try {
      const path = await realpath(found.entry.path)
      if (!PathCompare.isInside(found.directory.rootPath, path))
        return { ok: false, code: 'outside-root', detail: 'The file is outside the explorer root' }
      const source: FileViewerDocumentSource = { ...found.directory.source, path }
      return await this.openExisting(
        ownerId,
        found.directory.rootPath,
        path,
        source,
        false,
      )
    }
    catch (error) { return FileViewer.openFailure(error) }
  }

  async mediaResource(ownerId: string, documentId: string): Promise<FileViewerResourceResult> {
    const found = this.grants.document(documentId, ownerId)
    if (!found.ok) return found
    const document = found.value.document
    if (document.kind.kind !== 'image' && document.kind.kind !== 'video')
      return { ok: false, code: 'not-file', detail: 'The document is not streamable media' }
    if (document.size === null || document.contentVersion === null)
      return { ok: false, code: 'not-found', detail: 'The media file no longer exists' }
    if (!await FileViewerGrantBoundary.insideGrant(found.value.rootPath, document.path))
      return { ok: false, code: 'outside-root', detail: 'The media file moved outside its grant' }
    return {
      ok: true,
      value: this.publicResource(this.grants.putResource({
        ownerId,
        documentId,
        rootPath: found.value.rootPath,
        path: document.path,
        mimeType: document.kind.mimeType,
        size: document.size,
        contentVersion: document.contentVersion,
      })),
    }
  }

  async exportResource(ownerId: string, documentId: string): Promise<FileViewerResourceResult> {
    const found = this.grants.document(documentId, ownerId)
    if (!found.ok) return found
    const document = found.value.document
    if (document.size === null || document.contentVersion === null)
      return { ok: false, code: 'not-found', detail: 'The file no longer exists' }
    if (!await FileViewerGrantBoundary.insideGrant(found.value.rootPath, document.path))
      return { ok: false, code: 'outside-root', detail: 'The file moved outside its grant' }
    return { ok: true, value: this.publicResource(this.grants.putResource({ ownerId, documentId, rootPath: found.value.rootPath,
      path: document.path, size: document.size, contentVersion: document.contentVersion, mimeType: 'application/octet-stream' })) }
  }

  async relativeResource(
    ownerId: string,
    documentId: string,
    reference: string,
  ): Promise<FileViewerResourceResult> {
    const found = this.grants.document(documentId, ownerId)
    if (!found.ok) return found
    const relativePath = FileViewer.relativeReference(reference)
    if (relativePath === null)
      return { ok: false, code: 'invalid-reference', detail: 'Only relative local resources are allowed' }
    try {
      const path = await realpath(resolve(dirname(found.value.document.path), relativePath))
      if (!PathCompare.isInside(found.value.rootPath, path))
        return { ok: false, code: 'outside-root', detail: 'The resource is outside the document grant' }
      const inspection = await this.content.inspect(path, false)
      if (inspection.kind.kind !== 'image')
        return { ok: false, code: 'not-file', detail: 'The resource is not a supported raster image' }
      return {
        ok: true,
        value: this.publicResource(this.grants.putResource({
          ownerId,
          documentId,
          rootPath: found.value.rootPath,
          path,
          mimeType: inspection.kind.mimeType,
          size: inspection.size!,
          contentVersion: inspection.contentVersion!,
        })),
      }
    }
    catch (error) { return FileViewer.resourceFailure(error) }
  }

  /**
   * The text of an SVG file the document names relatively, for a `:::diagram{src=…}` directive.
   *
   * The same proof as `relativeResource`, and one kind only: `svg`. The ceiling is the one a ```svg
   * fence has, in characters, because the renderer draws this text through that same path. The byte
   * read is bounded first at three bytes per character, the most UTF-8 spends on one UTF-16 unit.
   */
  async relativeText(ownerId: string, documentId: string, reference: string): Promise<FileViewerRelativeTextResult> {
    const found = this.grants.document(documentId, ownerId)
    if (!found.ok) return found
    const relativePath = FileViewer.relativeReference(reference)
    if (relativePath === null)
      return { ok: false, code: 'invalid-reference', detail: 'Only relative local files are allowed' }
    try {
      const path = await realpath(resolve(dirname(found.value.document.path), relativePath))
      if (!PathCompare.isInside(found.value.rootPath, path))
        return { ok: false, code: 'outside-root', detail: 'The file is outside the document grant' }
      const inspection = await this.content.inspect(path, false)
      if (inspection.kind.kind !== 'svg')
        return { ok: false, code: 'not-file', detail: 'The file is not an SVG drawing' }
      const limit = FileViewerLimits.svgSourceCharacters
      const read = await this.content.text(path, inspection.contentVersion, limit * 3)
      if (read.kind === 'text')
        return read.text.length > limit
          ? { ok: false, code: 'too-large', detail: `The drawing has ${read.text.length} characters; the limit is ${limit}` }
          : { ok: true, value: { text: read.text } }
      else if (read.kind === 'too-large')
        return { ok: false, code: 'too-large', detail: `The drawing is ${read.size} bytes; the limit is ${limit} characters` }
      else if (read.kind === 'binary') return { ok: false, code: 'not-text', detail: read.detail }
      else if (read.kind === 'missing') return { ok: false, code: 'not-found', detail: 'The file does not exist' }
      else if (read.kind === 'changed') return { ok: false, code: 'not-file', detail: 'The file changed while it was read' }
      else throw new Error(`Unknown file text read: ${JSON.stringify(read satisfies never)}`)
    }
    catch (error) { return FileViewer.failure(error, 'file', 'not-file') }
  }

  path(ownerId: string, documentId: string): FileViewerPathResult {
    return this.grants.path(documentId, ownerId)
  }

  async document(ownerId: string, documentId: string): Promise<FileViewerOpenResult> {
    const found = this.grants.document(documentId, ownerId)
    if (!found.ok) return { ok: false, code: 'invalid-source', detail: found.detail }
    // The accepted open holds this proof while the producing pane releases its temporary grant.
    const version = await this.version(ownerId, documentId)
    return version.ok ? { ok: true, value: found.value.document } : { ok: false, code: 'invalid-source', detail: version.detail }
  }

  async imageDragPath(ownerId: string, documentId: string): Promise<string | null> {
    const found = this.grants.document(documentId, ownerId)
    if (!found.ok) return null
    const document = found.value.document
    if (document.kind.kind !== 'image' && document.kind.kind !== 'svg') return null
    const version = await this.version(ownerId, documentId)
    if (!version.ok || version.kind !== 'unchanged') return null
    if (!this.grants.document(documentId, ownerId).ok) return null
    return document.path
  }

  async resourceAccess(resourceId: string): Promise<FileViewerGrantedFile | null> {
    const resource = this.grants.resource(resourceId)
    if (resource === null) return null
    if (!await FileViewerGrantBoundary.insideGrant(resource.rootPath, resource.path)) return null
    // The four fields the protocol streams with. `ownerId` and `rootPath` stay inside the subsystem.
    return {
      path: resource.path,
      mimeType: resource.mimeType,
      size: resource.size,
      contentVersion: resource.contentVersion,
    }
  }

  async resourceMetadata(resourceId: string, ownerId?: string): Promise<{ kind: 'ready'; resource: FileViewerResource } | { kind: 'missing' | 'changed' }> {
    const resource = this.grants.resource(resourceId)
    if (!resource || ownerId !== undefined && resource.ownerId !== ownerId
      || !this.grants.document(resource.documentId, resource.ownerId).ok) return { kind: 'missing' }
    if (!await FileViewerGrantBoundary.insideGrant(resource.rootPath, resource.path)) return { kind: 'missing' }
    const version = await this.content.version(resource.path)
    if (version.kind === 'missing') return { kind: 'missing' }
    if (version.contentVersion !== resource.contentVersion) return { kind: 'changed' }
    return { kind: 'ready', resource: this.publicResource(resource) }
  }

  async readResourceBytes(resourceId: string, expectedVersion: string, offset: number, length: number, signal: AbortSignal, ownerId?: string): Promise<FileViewerChunkResult> {
    signal.throwIfAborted()
    const resource = this.grants.resource(resourceId)
    const metadata = await this.resourceMetadata(resourceId, ownerId)
    signal.throwIfAborted()
    if (!resource || metadata.kind === 'missing') return { ok: false, code: 'document-expired', detail: 'Resource grant expired' }
    if (metadata.kind === 'changed' || resource.contentVersion !== expectedVersion) return { ok: false, code: 'document-changed', detail: 'Resource changed' }
    const read = await this.content.range(resource.path, expectedVersion, offset, length, signal)
    signal.throwIfAborted()
    if (this.grants.resource(resourceId) === null || !this.grants.document(resource.documentId, resource.ownerId).ok)
      return { ok: false, code: 'document-expired', detail: 'Resource was released during its read' }
    if (!await FileViewerGrantBoundary.insideGrant(resource.rootPath, resource.path)) return { ok: false, code: 'outside-root', detail: 'Resource moved outside its grant' }
    signal.throwIfAborted()
    if (this.grants.resource(resourceId) === null || !this.grants.document(resource.documentId, resource.ownerId).ok)
      return { ok: false, code: 'document-expired', detail: 'Resource was released during its read' }
    if (read.kind === 'chunk') return { ok: true, value: read.value }
    else if (read.kind === 'changed') return { ok: false, code: 'document-changed', detail: 'Resource changed' }
    else if (read.kind === 'missing') return { ok: false, code: 'missing', detail: 'Resource disappeared' }
    else if (read.kind === 'invalid-range') return { ok: false, code: 'invalid-range', detail: read.detail }
    else throw new Error(`Unknown resource byte result: ${JSON.stringify(read)}`)
  }

  release(ownerId: string, documentId: string): void {
    this.grants.revokeDocument(documentId, ownerId)
  }

  revokeOwner(ownerId: string): void {
    this.grants.revokeOwner(ownerId)
  }

  releaseGrant(ownerId: string, grantId: string): void {
    this.grants.revokeGrant(ownerId, grantId)
  }

  static panelKeyOf(sessionId: string, path: string): string {
    return createHash('sha256')
      .update(sessionId)
      .update('\0')
      .update(PathCompare.comparable(path))
      .digest('base64url')
      .slice(0, 32)
  }

  static filesystemRoot(path: string): string {
    const root = parse(path).root
    if (!root) throw new Error(`The path has no filesystem root: ${path}`)
    return root
  }

  private async openExisting(
    ownerId: string,
    rootPath: string,
    path: string,
    source: FileViewerDocumentSource,
    supportsDiff: boolean,
  ): Promise<FileViewerOpenResult> {
    return this.openTrusted(ownerId, rootPath, path, source, supportsDiff, false)
  }

  private async openTrusted(
    ownerId: string,
    rootPath: string,
    path: string,
    source: FileViewerDocumentSource,
    supportsDiff: boolean,
    allowMissing: boolean,
  ): Promise<FileViewerOpenResult> {
    FileViewer.assertKnownSource(source)
    const inspection = await this.content.inspect(path, allowMissing)
    const document: FileViewerDocument = {
      documentId: randomUUID(),
      documentKey: FileViewer.panelKeyOf(source.sessionId, path),
      source,
      path,
      name: basename(path),
      size: inspection.size,
      contentVersion: inspection.contentVersion,
      kind: inspection.kind,
      modes: FileFormatRegistry.modes(inspection.kind, supportsDiff, inspection.size),
    }
    this.grants.putDocument({ ownerId, rootPath, document })
    return { ok: true, value: document }
  }

  /**
   * Every door into a document passes through here, so this is where a source kind this build does
   * not know is refused.
   *
   * It used to be refused as a side effect of deciding the document's `location`, which nothing read
   * - so removing that field removed the guard with it, and an unknown source reached the key
   * builder as `undefined` and failed with a sentence about the `data` argument.
   */
  private static assertKnownSource(source: FileViewerDocumentSource): void {
    if (source.kind === 'workspace' || source.kind === 'external'
      || source.kind === 'filesystem' || source.kind === 'detected' || source.kind === 'scriptLog')
      return
    throw new Error(`Unknown file viewer source: ${JSON.stringify(source)}`)
  }

  private async openDirectory(
    ownerId: string,
    rootPath: string,
    path: string,
    source: FileViewerDocumentSource,
  ): Promise<FileViewerDirectoryResult> {
    const info = await stat(path)
    if (!info.isDirectory())
      return { ok: false, code: 'not-directory', detail: 'The path is not a directory' }
    const read = await this.directories.read(rootPath, path)
    const directoryId = this.grants.putDirectory({ ownerId, rootPath, path, source })
    this.grants.setDirectoryEntries(directoryId, read.entries)
    const value: FileViewerDirectory = {
      directoryId,
      rootPath,
      path,
      relativePath: relative(rootPath, path).replace(/\\/g, '/'),
      canGoParent: PathCompare.comparable(rootPath) !== PathCompare.comparable(path),
      entries: read.publicEntries,
      truncated: read.truncated,
    }
    return { ok: true, value }
  }

  private publicResource(resource: StoredFileViewerResource): FileViewerResource {
    return {
      resourceId: resource.resourceId,
      mimeType: resource.mimeType,
      size: resource.size,
      contentVersion: resource.contentVersion,
    }
  }

  /**
   * The path, or the markdown file beside it.
   *
   * A V1 compatibility: an extensionless target that is absent is tried again with `.md`, which is
   * how a link to `guide` opens `guide.md`. Four public entry points call this, and the old name
   * said nothing about a different file coming back.
   */
  private static async existingPathOrMarkdown(requested: string): Promise<string> {
    try { return await realpath(requested) }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if ((code === 'ENOENT' || code === 'ENOTDIR') && extname(requested) === '')
        return realpath(`${requested}.md`)
      throw error
    }
  }

  /**
   * The one operation that takes a string any document author wrote and makes a path of it.
   *
   * Decoded FIRST, then judged. Asking `isAbsolute` about the still-encoded form let `%2F…` past a
   * gate whose whole sentence is "only relative local resources are allowed", and the two refusals
   * downstream do not answer alike - `outside-root` for a path that exists, `not-found` for one that
   * does not - so a rendered markdown file was an existence oracle for any absolute path on the
   * drive. Measured that way during the 2026-08-24 review.
   */
  private static relativeReference(reference: string): string | null {
    const trimmed = reference.trim()
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('//')
      || /^[a-z][a-z0-9+.-]*:/i.test(trimmed)) return null
    const encoded = trimmed.split(/[?#]/, 1)[0]
    if (!encoded) return null
    let path: string
    try { path = decodeURIComponent(encoded) }
    catch { return null }
    if (!path || isAbsolute(path) || path.startsWith('/') || path.startsWith('\\')) return null
    return path
  }

  /**
   * One errno table for the three doors, which used to carry it three times over 36 lines: adding
   * `ELOOP` to one left the other two reporting a symlink cycle as `not-directory` / `not-file`.
   *
   * What differs per door is the NOUN in the sentence and where an error nobody recognised lands,
   * so those are what the callers pass.
   */
  private static failure<TCode extends string>(
    error: unknown,
    noun: string,
    fallback: TCode,
  ): { ok: false; code: TCode | 'not-found' | 'access-denied'; detail: string } {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR')
      return { ok: false, code: 'not-found', detail: `The ${noun} does not exist` }
    if (code === 'EACCES' || code === 'EPERM')
      return { ok: false, code: 'access-denied', detail: `The ${noun} cannot be accessed` }
    if (code === 'ELOOP')
      return { ok: false, code: 'not-found', detail: `The ${noun} is behind a symlink cycle` }
    return { ok: false, code: fallback, detail: ErrorText.of(error) }
  }

  private static openFailure(error: unknown): FileViewerOpenResult {
    // Recognised by its type, not by its sentence. The substring match this replaces meant rewording
    // the reader's message would have turned every "you opened a directory" into `invalid-source`.
    if (error instanceof FileContentNotAFileError)
      return { ok: false, code: 'not-file', detail: ErrorText.of(error) }
    return FileViewer.failure(error, 'file', 'invalid-source')
  }

  private static directoryFailure(error: unknown): FileViewerDirectoryResult {
    return FileViewer.failure(error, 'directory', 'not-directory')
  }

  private static resourceFailure(error: unknown): FileViewerResourceResult {
    return FileViewer.failure(error, 'resource', 'not-file')
  }
}
