import type { ConfigStore } from '../../../lib-orchestrator/configStore/configStore'
import type {
  FileChangesHistoryResult,
  FileChangesContext,
  FileChangesReadTarget,
  FileChangesSnapshotResult,
  FileChangesWorkingTreeSnapshotResult,
  FileChangesWorkingTreeSource,
  FileChangesVcsId,
  FileDiffRequest,
  FileDiffResult,
} from '../../../lib-orchestrator/fileChangesManager/fileChangesManagerApi.types'
import type { FileChangesManager } from '../../../lib-orchestrator/fileChangesManager/fileChangesManager'
import type { FileViewer } from '../../../lib-orchestrator/fileViewer/fileViewer'
import type {
  FileViewerDocumentSource,
  FileViewerOpenResult,
} from '../../../lib-orchestrator/fileViewer/fileViewerApi.types'
import type { SessionManager } from '../../../lib-orchestrator/sessionManager/sessionManager'
import { PathCompare } from '../../../lib-orchestrator/shared/pathCompare'
import type { FileChangesOpenFileResult } from '../../../lib-orchestrator/clientApi/appClientUiIpc'
import { FileChangesSettingsSection } from './fileChangesSettingsSection'

interface FileChangesSnapshotOwner {
  ownerIds: Set<string>
  sessionId: string
  workingTree?: FileViewerDocumentSource['workingTree']
}

interface FileChangesDiffJob {
  token: object
  snapshotId: string
  ownerIds: Set<string>
  controller: AbortController
  promise: Promise<FileDiffResult>
}

export class FileChangesAccess {
  private static readonly maxOwnedSnapshotsConst = 64
  private static readonly diffJobsGlobalMaxConst = 8
  private static readonly diffJobsPerOwnerMaxConst = 2

  private readonly snapshotOwners = new Map<string, FileChangesSnapshotOwner>()
  /** The listing each session has in flight, so a second asker joins it instead of starting another. */
  private readonly listing = new Map<string, Promise<FileChangesSnapshotResult>>()
  private readonly workingTrees = new Map<string, Promise<FileChangesWorkingTreeSnapshotResult>>()
  private readonly diffJobs = new Map<string, FileChangesDiffJob>()

  private readonly manager: FileChangesManager
  private readonly viewer: FileViewer
  private readonly sessions: SessionManager
  private readonly configStore: ConfigStore
  private readonly owners = new Map<string, object>()

  constructor(manager: FileChangesManager, viewer: FileViewer, sessions: SessionManager, configStore: ConfigStore) {
    this.manager = manager
    this.viewer = viewer
    this.sessions = sessions
    this.configStore = configStore
  }

  private ownerToken(ownerId: string): object {
    const token = this.owners.get(ownerId) ?? {}
    this.owners.set(ownerId, token)
    return token
  }

  revokeOwner(ownerId: string): void {
    this.owners.delete(ownerId)
    for (const [snapshotId, owner] of this.snapshotOwners)
      if (owner.ownerIds.delete(ownerId) && owner.ownerIds.size === 0)
        this.snapshotOwners.delete(snapshotId)
    for (const [key, job] of this.diffJobs)
      if (job.ownerIds.delete(ownerId) && job.ownerIds.size === 0) {
        this.diffJobs.delete(key)
        job.controller.abort()
      }
  }

  ownedFileAccess(ownerId: string, snapshotId: string, fileId: string): ReturnType<FileChangesManager['fileAccess']> {
    if (!this.owns(ownerId, snapshotId))
      return { ok: false, code: 'snapshot-expired', detail: 'The file changes snapshot expired' }
    return this.manager.fileAccess(snapshotId, fileId)
  }

  ownedWorkingTreeSnapshot(ownerId: string, snapshotId: string): ReturnType<FileChangesManager['workingSnapshot']> {
    return this.owns(ownerId, snapshotId) ? this.manager.workingSnapshot(snapshotId) : null
  }

  /**
   * Restoring one external document from a saved layout. It goes through the same listing as the
   * panel does, and through the same single flight: a window restored with four external documents
   * used to run four complete listings at once, each of them detecting both VCS and reading a
   * hundred commits to find one anchor path - and each of those snapshots pushed a live one out of
   * the store of thirty-two, so a panel that was already open started answering `snapshot-expired`.
   */
  async restoreExternal(
    ownerId: string,
    source: Extract<FileViewerDocumentSource, { kind: 'external' }>,
    supportsDiff: boolean,
  ): Promise<FileViewerOpenResult> {
    const token = this.ownerToken(ownerId)
    const snapshot = await this.list(ownerId, source.sessionId, null)
    if (!snapshot.ok)
      return { ok: false, code: 'invalid-source', detail: snapshot.detail }
    const anchor = snapshot.value.entries.find((entry) =>
      entry.nodeKind === 'file'
      && PathCompare.comparable(entry.path) === PathCompare.comparable(source.anchorPath))
    if (!anchor)
      return {
        ok: false,
        code: 'access-denied',
        detail: 'The external file is no longer present in the session change log',
      }
    const access = this.manager.fileAccess(snapshot.value.snapshotId, anchor.fileId)
    if (!access.ok)
      return { ok: false, code: 'access-denied', detail: access.detail }
    const result = await this.viewer.restoreExternal(ownerId, access.value, source.path, supportsDiff)
    if (this.owners.get(ownerId) !== token) {
      if (result.ok) this.viewer.release(ownerId, result.value.documentId)
      return { ok: false, code: 'invalid-source', detail: 'The file changes owner was released' }
    }
    return result
  }

  async scopedWorkingTree(ownerId: string, source: FileViewerDocumentSource): Promise<FileChangesWorkingTreeSnapshotResult> {
    const scope = source?.workingTree
    if (scope === undefined || scope === null || (scope.source !== 'svn' && scope.source !== 'git')
      || typeof scope.scopeRoot !== 'string' || !scope.scopeRoot.trim() || /[\0\r\n]/.test(scope.scopeRoot)
      || typeof source.sessionId !== 'string' || typeof source.path !== 'string' || /[\0\r\n]/.test(source.path)
      || !PathCompare.isInside(scope.scopeRoot, source.path))
      return { ok: false, code: 'invalid-context', detail: 'Invalid scoped working-tree file' }
    const result = await this.workingTree(ownerId, source.sessionId, scope.source, scope.scopeRoot, true, source.path)
    if (!result.ok) return result
    if (result.value.source.selected !== scope.source)
      return { ok: false, code: 'invalid-context', detail: 'The file scope no longer has the requested version control source' }
    const entries = result.value.entries.filter((entry) => PathCompare.comparable(entry.path) === PathCompare.comparable(source.path))
    const ids = new Set(entries.map((entry) => entry.fileId))
    return { ok: true, value: { ...result.value, entries, externalRoots: result.value.externalRoots.map((root) =>
      ({ ...root, fileIds: root.fileIds.filter((id) => ids.has(id)) })).filter((root) => root.fileIds.length > 0) } }
  }

  async restoreWorkingTree(ownerId: string, source: FileViewerDocumentSource): Promise<FileViewerOpenResult> {
    const snapshot = await this.scopedWorkingTree(ownerId, source)
    if (!snapshot.ok) return { ok: false, code: 'invalid-source', detail: snapshot.detail }
    const entry = snapshot.value.entries.find((entry) => entry.nodeKind === 'file')
    if (entry === undefined) return { ok: false, code: 'invalid-source', detail: 'The file is no longer changed in this commit scope' }
    const opened = await this.openFile(ownerId, snapshot.value.snapshotId, entry.fileId)
    return opened.ok ? opened : { ok: false, code: 'invalid-source', detail: opened.detail }
  }

  /**
   * One listing per session at a time, whoever asks.
   *
   * A listing is not a cheap read: it detects both VCS, runs a status, reads a hundred commits and
   * parses the session's whole transcript, all in this process. Nothing upstream stopped a second
   * one starting - the renderer's own guard discards the ANSWER, not the work, and four panels
   * mount at once on a restored layout. A caller that arrives while one runs gets that one's answer,
   * which is the answer it would have computed anyway.
   *
   * Keyed by session AND by which VCS was asked for, because those are two different questions.
   */
  async list(
    ownerId: string,
    sessionId: string,
    preferredVcs: FileChangesVcsId | null,
  ): Promise<FileChangesSnapshotResult> {
    const token = this.ownerToken(ownerId)
    const context = await this.sessions.workingContext(sessionId)
    if (this.owners.get(ownerId) !== token) return { ok: false, code: 'invalid-context', detail: 'The file changes owner was released' }
    if (!context.ok)
      return { ok: false, code: 'invalid-context', detail: context.detail }
    const selectedVcs = preferredVcs
      ?? this.configStore.readSection(FileChangesSettingsSection.spec).primaryVcs
    const key = `${sessionId}\u0000${selectedVcs}`
    const running = this.listing.get(key)
    const result = await (running ?? this.startList(key, FileChangesAccess.fileChangesContextOf(context.value), selectedVcs))
    if (this.owners.get(ownerId) !== token) return { ok: false, code: 'invalid-context', detail: 'The file changes owner was released' }
    if (result.ok) this.track(result.value.snapshotId, ownerId, sessionId)
    return result
  }

  private static fileChangesContextOf<
    T extends {
      sessionId: string
      cwd: string
      agent?: { agentId: string; nativeSessionId: string } | null
    },
  >(context: T): Omit<T, 'agent'> & { agent: FileChangesContext['agent'] } {
    const agent: FileChangesContext['agent'] = context.agent != null
      && (context.agent.agentId === 'claude' || context.agent.agentId === 'codex' || context.agent.agentId === 'antigravity')
      ? { agentId: context.agent.agentId, nativeSessionId: context.agent.nativeSessionId }
      : null
    return { ...context, agent }
  }

  private startList(
    key: string,
    context: FileChangesContext,
    preferredVcs: FileChangesVcsId,
  ): Promise<FileChangesSnapshotResult> {
    const started = this.manager.list(context, { preferredVcs })
      .finally(() => this.listing.delete(key))
    this.listing.set(key, started)
    return started
  }

  async workingTree(
    ownerId: string,
    sessionId: string,
    source: FileChangesWorkingTreeSource | null,
    scopeRoot?: string,
    forCommit = false,
    filePath?: string,
    includedPaths?: readonly string[],
    only?: readonly FileChangesReadTarget[],
  ): Promise<FileChangesWorkingTreeSnapshotResult> {
    const token = this.ownerToken(ownerId)
    const context = await this.sessions.workingContext(sessionId)
    if (this.owners.get(ownerId) !== token) return { ok: false, code: 'invalid-context', detail: 'The file changes owner was released' }
    if (!context.ok)
      return { ok: false, code: 'invalid-context', detail: context.detail }
    if (!forCommit && scopeRoot !== undefined && !PathCompare.isInside(context.value.cwd, scopeRoot))
      return { ok: false, code: 'invalid-context', detail: 'The scope is outside the session working directory' }
    const key = JSON.stringify([sessionId, source, scopeRoot, forCommit, filePath, includedPaths, only])
    const running = this.workingTrees.get(key)
    const result = await (running ?? this.startWorkingTree(key, { ...FileChangesAccess.fileChangesContextOf(context.value), worktree: forCommit ? null : context.value.worktree, cwd: scopeRoot ?? context.value.cwd }, source, forCommit, filePath, includedPaths, only))
    if (this.owners.get(ownerId) !== token) return { ok: false, code: 'invalid-context', detail: 'The file changes owner was released' }
    if (result.ok && context.value.worktree?.kind === 'svn' && result.value.source.selected === 'svn') {
      // Only an unversioned file can be a setup output a Finish leaves out; a versioned one setup changed is published.
      const setup = await this.sessions.setupPaths(sessionId, result.value.entries.filter((entry) => entry.nodeKind === 'file' && entry.status === 'untracked')
        .map((entry) => entry.path))
      if (!setup.ok) return { ok: false, code: 'invalid-context', detail: setup.detail }
      if (this.owners.get(ownerId) !== token) return { ok: false, code: 'invalid-context', detail: 'The file changes owner was released' }
      const paths = new Set(setup.value.map(PathCompare.comparable))
      result.value = { ...result.value, entries: result.value.entries.map((entry) => paths.has(PathCompare.comparable(entry.path))
        ? { ...entry, origin: 'setup' } : entry) }
    }
    if (result.ok) this.track(result.value.snapshotId, ownerId, sessionId,
      forCommit && (source === 'svn' || source === 'git')
        ? { scopeRoot: scopeRoot ?? context.value.cwd, source } : undefined)
    return result
  }

  private startWorkingTree(
    key: string,
    context: Parameters<FileChangesManager['workingTree']>[0],
    source: FileChangesWorkingTreeSource | null,
    forCommit: boolean,
    filePath?: string,
    includedPaths?: readonly string[],
    only?: readonly FileChangesReadTarget[],
  ): Promise<FileChangesWorkingTreeSnapshotResult> {
    const started = this.manager.workingTree(context, source, forCommit, filePath, includedPaths, only)
      .finally(() => this.workingTrees.delete(key))
    this.workingTrees.set(key, started)
    return started
  }

  history(
    ownerId: string,
    snapshotId: string,
    cursor: string,
  ): FileChangesHistoryResult {
    if (!this.owns(ownerId, snapshotId))
      return { ok: false, code: 'snapshot-expired', detail: 'The file changes snapshot expired' }
    this.touch(snapshotId)
    const result = this.manager.history(snapshotId, cursor)
    if (!result.ok && result.code === 'snapshot-expired') this.expireSnapshot(snapshotId)
    return result
  }

  async diff(ownerId: string, request: FileDiffRequest): Promise<FileDiffResult> {
    if (!this.owns(ownerId, request.snapshotId))
      return { ok: false, code: 'snapshot-expired', detail: 'The file changes snapshot expired' }
    const ownerLease = this.ownerToken(ownerId)
    this.touch(request.snapshotId)
    const key = `${request.snapshotId}\u0000${request.fileId}\u0000${request.baselineId}`
    const running = this.diffJobs.get(key)
    if (running !== undefined) {
      if (!running.ownerIds.has(ownerId)) {
        if (this.ownerDiffJobs(ownerId) >= FileChangesAccess.diffJobsPerOwnerMaxConst)
          return FileChangesAccess.diffBusy('This window has too many file diffs in flight')
        running.ownerIds.add(ownerId)
      }
      const result = await running.promise
      return this.owners.get(ownerId) === ownerLease && this.owns(ownerId, request.snapshotId) ? result : { ok: false, code: 'snapshot-expired', detail: 'The file changes owner was released' }
    }
    if (this.diffJobs.size >= FileChangesAccess.diffJobsGlobalMaxConst)
      return FileChangesAccess.diffBusy('The file diff queue is full')
    if (this.ownerDiffJobs(ownerId) >= FileChangesAccess.diffJobsPerOwnerMaxConst)
      return FileChangesAccess.diffBusy('This window has too many file diffs in flight')
    const controller = new AbortController()
    const token = {}
    const promise = this.manager.diff(request, {
      ownerId,
      snapshotId: request.snapshotId,
      jobKey: key,
      signal: controller.signal,
    }).finally(() => {
      if (this.diffJobs.get(key)?.token === token) this.diffJobs.delete(key)
    })
    const job: FileChangesDiffJob = {
      token,
      snapshotId: request.snapshotId,
      ownerIds: new Set([ownerId]),
      controller,
      promise,
    }
    this.diffJobs.set(key, job)
    const result = await job.promise
    if (this.owners.get(ownerId) !== ownerLease || !this.owns(ownerId, request.snapshotId)) return { ok: false, code: 'snapshot-expired', detail: 'The file changes owner was released' }
    if (!result.ok && result.code === 'snapshot-expired')
      this.expireSnapshot(request.snapshotId)
    return result
  }

  async openFile(
    ownerId: string,
    snapshotId: string,
    fileId: string,
  ): Promise<FileChangesOpenFileResult> {
    if (!this.owns(ownerId, snapshotId))
      return { ok: false, code: 'snapshot-expired', detail: 'The file changes snapshot expired' }
    this.touch(snapshotId)
    const access = this.manager.fileAccess(snapshotId, fileId)
    if (!access.ok) {
      if (access.code === 'snapshot-expired') this.expireSnapshot(snapshotId)
      return access
    }
    const token = this.ownerToken(ownerId)
    const result = await this.viewer.openChanged(ownerId, { ...access.value, workingTree: this.snapshotOwners.get(snapshotId)?.workingTree })
    if (this.owners.get(ownerId) !== token) {
      if (result.ok) this.viewer.release(ownerId, result.value.documentId)
      return { ok: false, code: 'snapshot-expired', detail: 'The file changes owner was released' }
    }
    return result
  }

  /**
   * A question, and only a question. It used to move the entry to the end of the eviction order on
   * the way past, which reads as a question at every one of its three call sites - so a fourth
   * operation that asked twice would have changed which snapshot gets evicted.
   */
  private owns(ownerId: string, snapshotId: string): boolean {
    const found = this.snapshotOwners.get(snapshotId)
    return found !== undefined && found.ownerIds.has(ownerId)
  }

  /** Used, so it is the last to be evicted. Say so, rather than letting `owns` do it quietly. */
  private touch(snapshotId: string): void {
    const found = this.snapshotOwners.get(snapshotId)
    if (found === undefined) return
    this.snapshotOwners.delete(snapshotId)
    this.snapshotOwners.set(snapshotId, found)
  }

  private track(snapshotId: string, ownerId: string, sessionId: string, workingTree?: FileViewerDocumentSource['workingTree']): void {
    const existing = this.snapshotOwners.get(snapshotId)
    if (existing !== undefined) {
      existing.ownerIds.add(ownerId)
      this.touch(snapshotId)
      return
    }
    while (this.snapshotOwners.size >= FileChangesAccess.maxOwnedSnapshotsConst) {
      const expired = this.snapshotOwners.keys().next().value!
      this.snapshotOwners.delete(expired)
      this.cancelSnapshot(expired)
    }
    this.snapshotOwners.set(snapshotId, { ownerIds: new Set([ownerId]), sessionId, workingTree })
  }

  private ownerDiffJobs(ownerId: string): number {
    return [...this.diffJobs.values()].filter((job) => job.ownerIds.has(ownerId)).length
  }

  private expireSnapshot(snapshotId: string): void {
    this.snapshotOwners.delete(snapshotId)
    this.cancelSnapshot(snapshotId)
  }

  private cancelSnapshot(snapshotId: string): void {
    for (const [key, job] of this.diffJobs)
      if (job.snapshotId === snapshotId) {
        this.diffJobs.delete(key)
        job.controller.abort()
      }
  }

  private static diffBusy(detail: string): FileDiffResult {
    return { ok: true, kind: 'busy', detail }
  }
}
