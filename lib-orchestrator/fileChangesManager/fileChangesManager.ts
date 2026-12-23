import { randomUUID } from 'node:crypto'
import { lstat, readFile, stat } from 'node:fs/promises'
import { relative } from 'node:path'

import type {
  ProviderSubagentFileRef,
  ProviderTranscriptRef,
} from '../projectManager/providerTranscriptView'
import { ProviderTranscriptView } from '../projectManager/providerTranscriptView'
import { ErrorText } from '../shared/errorText'
import { PathCompare } from '../shared/pathCompare'
import { BoundedMap } from '../shared/boundedMap'
import { FileDiffBuilder } from './diff/fileDiffBuilder'
import { FileChangesLimits } from './fileChangesLimits'
import type { FileDiffExecutionContext, FileDiffExecutor } from './diff/fileDiffExecutor'
import type {
  FileChangeBaseline,
  FileChangeEntry,
  FileChangeGroup,
  FileChangeNodeKind,
  FileChangeStatus,
  FileChangesAgentId,
  FileChangesContext,
  FileChangesHistoryResult,
  FileChangesListOptions,
  FileChangesSnapshotResult,
  FileChangesReadTarget,
  FileChangesWorkingTreeContext,
  FileChangesWorkingTreeSnapshotResult,
  FileChangesWorkingTreeSnapshot,
  FileChangesWorkingTreeSource,
  FileChangesVcsDetection,
  FileChangesVcsId,
  FileDiffRequest,
  FileDiffResult,
} from './fileChangesManagerApi.types'
import { FileHistoryComposer } from './history/fileHistoryComposer'
import { FileChangesListing, type FileChangesListingItem } from './listing/fileChangesListing'
import { FileChangesLogSourceAntigravity } from './logs/fileChangesLogSourceAntigravity'
import { FileChangesLogSourceClaude } from './logs/fileChangesLogSourceClaude'
import { FileChangesLogSourceCodex } from './logs/fileChangesLogSourceCodex'
import type { FileChangesLogGroup, FileChangesLogMutation, FileChangesShellRun } from './logs/fileChangesLogSource.types'
import { FileChangesShellRuns } from './logs/fileChangesShellRuns'
import {
  FileChangesSnapshotStore,
  type SnapshotBaseline,
  type SnapshotBaselineFile,
  type SnapshotFile,
} from './snapshots/fileChangesSnapshotStore'
import type {
  FileChangesVcs,
  FileChangesVcsBaselineRef,
  FileChangesVcsEntry,
  FileChangesVcsHistoryGroup,
} from './vcs/fileChangesVcs.types'
import { FileChangesVcsDetector } from './vcs/fileChangesVcsDetector'
import { FileChangesVcsGit } from './vcs/fileChangesVcsGit'
import { FileChangesVcsSvn } from './vcs/fileChangesVcsSvn'
import { FileChangesWorkingTreeSources } from './working/fileChangesWorkingTreeSources'
import { FileChangesSvnCopied } from './working/fileChangesSvnCopied'
import { FileChangesSvnUntracked } from './working/fileChangesSvnUntracked'

export interface FileChangesTranscriptResolver {
  resolve(input: {
    agentId: FileChangesAgentId
    cwd: string
    nativeSessionId: string
  }): Promise<ProviderTranscriptRef | null>
  subagentFiles(input: {
    agentId: FileChangesAgentId
    cwd: string
    nativeSessionId: string
    since: number
  }): Promise<readonly ProviderSubagentFileRef[]>
}

export interface FileChangesLogReader {
  readonly agentId: FileChangesAgentId
  /** Where the sub-agent listing of this transcript starts; null lists none. */
  subagentsSince(ref: ProviderTranscriptRef): number | null
  load(
    ref: ProviderTranscriptRef,
    cwd: string,
    subagents: readonly ProviderSubagentFileRef[],
  ): Promise<readonly FileChangesLogGroup[]>
  /** The shell commands the session and its sub-agents ran. */
  shellRuns(ref: ProviderTranscriptRef, subagents: readonly ProviderSubagentFileRef[]): Promise<readonly FileChangesShellRun[]>
}

export interface FileChangesManagerDeps {
  perf?: import('../perfMonitor/perfSpans').PerfSpans
  diffExecutor: FileDiffExecutor
  vcsAdapters?: readonly FileChangesVcs[]
  transcriptResolver?: FileChangesTranscriptResolver
  logReaders?: readonly FileChangesLogReader[]
  snapshotStore?: FileChangesSnapshotStore
  workingSources?: FileChangesWorkingTreeSources
  svnUntracked?: Pick<FileChangesSvnUntracked, 'expand'>
  svnCopied?: Pick<FileChangesSvnCopied, 'expand'>
  /**
   * Called after each successful SVN status read with the working-copy root and its entries, so a
   * reader of the same facts needs no status of its own. It owns no timer and must not throw.
   */
  statusObserved?: (root: string, entries: readonly { absolutePath: string; nodeKind: FileChangeNodeKind }[]) => void
}

/**
 * Where `sessionChanges` takes a session's touched paths and shell runs from instead of its own
 * transcript read (D15): the open claims of the uncommitted mark, read from the whole transcript
 * history. Null when the claims are not known (no worker, or one that never scanned the session).
 */
export interface FileChangesSessionClaims {
  claims(): Promise<{ touched: readonly string[]; uncertain?: readonly string[]; shellRuns: readonly FileChangesShellRun[] } | null>
}

/** The session's own current changes: `vcs` null when no VCS governs its directory. */
export type FileChangesSessionResult =
  | { ok: true; value: { vcs: FileChangesVcsId | null; paths: string[]; uncertain: string[] } }
  | { ok: false; detail: string }

export type FileChangesBaselineContentResult =
  | { ok: true; kind: 'content'; content: string; label: string }
  | { ok: true; kind: 'missing'; label: string }
  | { ok: true; kind: 'binary'; detail: string }
  | { ok: true; kind: 'unavailable'; detail: string }
  | Extract<FileDiffResult, { ok: false }>

export type FileChangesFileAccessResult =
  | {
    ok: true
    value: {
      sessionId: string
      cwd: string
      path: string
      nodeKind: FileChangeEntry['nodeKind']
      status: FileChangeEntry['status']
      workingState?: SnapshotFile['workingState']
    }
  }
  | { ok: false; code: 'snapshot-expired' | 'unknown-file'; detail: string }

interface FileRegistry {
  ids: Map<string, string>
  files: Map<string, SnapshotFile>
}

export class FileChangesManager {
  private readonly perf: FileChangesManagerDeps['perf']
  private static readonly defaultHistoryPageSizeConst = 20
  private static readonly maxHistoryPageSizeConst = 50
  private static readonly vcsHistoryLimitConst = 100
  private static readonly chatHistoryLimitConst = 100

  private readonly detector: FileChangesVcsDetector
  private readonly transcriptResolver: FileChangesTranscriptResolver
  private readonly logReaders: ReadonlyMap<FileChangesAgentId, FileChangesLogReader>
  private readonly snapshots: FileChangesSnapshotStore
  private readonly listing = new FileChangesListing()
  private readonly historyComposer = new FileHistoryComposer()
  private readonly diffBuilder: FileDiffBuilder
  private readonly workingSources: FileChangesWorkingTreeSources
  private readonly svnUntracked: Pick<FileChangesSvnUntracked, 'expand'>
  private readonly svnCopied: Pick<FileChangesSvnCopied, 'expand'>
  private readonly statusObserved: FileChangesManagerDeps['statusObserved']

  constructor(deps: FileChangesManagerDeps) {
    this.perf = deps.perf
    this.detector = new FileChangesVcsDetector(
      deps.vcsAdapters ?? [new FileChangesVcsGit(undefined, [], deps.perf), new FileChangesVcsSvn(undefined, deps.perf)],
    )
    this.transcriptResolver = deps.transcriptResolver ?? new ProviderTranscriptView()
    const logReaders = deps.logReaders
      ?? [
        new FileChangesLogSourceClaude(),
        new FileChangesLogSourceCodex(),
        new FileChangesLogSourceAntigravity(),
      ]
    this.logReaders = new Map(logReaders.map((source) => [source.agentId, source]))
    this.snapshots = deps.snapshotStore ?? new FileChangesSnapshotStore()
    this.diffBuilder = new FileDiffBuilder(deps.diffExecutor)
    this.workingSources = deps.workingSources ?? new FileChangesWorkingTreeSources({ perf: deps.perf })
    this.svnUntracked = deps.svnUntracked ?? new FileChangesSvnUntracked()
    this.svnCopied = deps.svnCopied ?? new FileChangesSvnCopied()
    this.statusObserved = deps.statusObserved
  }

  async workingTree(
    context: FileChangesWorkingTreeContext,
    requested: FileChangesWorkingTreeSource | null,
    forCommit = false,
    filePath?: string,
    includedPaths: readonly string[] = [],
    only?: readonly FileChangesReadTarget[],
  ): Promise<FileChangesWorkingTreeSnapshotResult> {
    const work = () => this.readWorkingTree(context, requested, forCommit, filePath, includedPaths, only)
    return this.perf ? this.perf.operation('fileChanges.poll', work) : work()
  }

  private async readWorkingTree(context: FileChangesWorkingTreeContext, requested: FileChangesWorkingTreeSource | null,
    forCommit: boolean, filePath: string | undefined, includedPaths: readonly string[],
    only: readonly FileChangesReadTarget[] | undefined): Promise<FileChangesWorkingTreeSnapshotResult> {
    const invalid = await FileChangesManager.invalidContext(context)
    if (invalid !== null) return { ok: false, code: 'invalid-context', detail: invalid }
    if (filePath !== undefined && (!forCommit || !PathCompare.isInside(context.cwd, filePath)
      || requested !== 'svn' && requested !== 'git'))
      return { ok: false, code: 'invalid-context', detail: 'A file read requires an SVN or Git commit path inside its scope' }
    if (includedPaths.length > 0 && (!forCommit || requested !== 'svn' && requested !== 'git'
      || includedPaths.some((path) => !PathCompare.isInside(context.cwd, path))))
      return { ok: false, code: 'invalid-context', detail: 'Explicit commit paths must be inside their SVN or Git scope' }
    if (only !== undefined && (filePath !== undefined || only.length === 0
      || only.some((target) => !includedPaths.some((path) => PathCompare.comparable(path) === PathCompare.comparable(target.path)))))
      return { ok: false, code: 'invalid-context', detail: 'A narrowed commit read names only explicit commit paths' }
    const named = filePath === undefined ? includedPaths : [...includedPaths, filePath]
    const read = await this.workingSources.read(context, requested, filePath, forCommit, named, only)
    if (read.selected !== null) this.observed(read.selected.adapter.id, read.selected.detection.root, read.entries)
    let vcsEntries = read.entries
    if (forCommit && read.selection.selected === 'svn') {
      // Untracked first: it can turn a new directory into the files under it, and a copied one
      // that is ALSO new to SVN must be walked as a copy rather than off disk.
      try { vcsEntries = await this.svnCopied.expand(await this.svnUntracked.expand(vcsEntries, named), named) }
      catch (error) { return { ok: false, code: 'invalid-context', detail: ErrorText.of(error) } }
    }
    if (filePath !== undefined) vcsEntries = vcsEntries.filter((entry) =>
      entry.nodeKind === 'file' && PathCompare.comparable(entry.absolutePath) === PathCompare.comparable(filePath))
    const warnings = [...read.warnings]
    const items = await this.listing.build({
      cwd: context.cwd,
      hasVcs: read.selected !== null,
      vcsEntries,
      logGroups: [],
      warnings,
      includeDirectories: !forCommit,
    })
    const registry: FileRegistry = { ids: new Map(), files: new Map() }
    const composeEntries = () => items.map((item) => this.publicEntry(item, item.absolutePath, registry))
    const entries = this.perf ? this.perf.span('fileChanges.poll', composeEntries) : composeEntries()
    // Bounded rather than one at a time: hashing 2,851 files in sequence took 1.3 s of a 3.1 s commit
    // listing (2026-11-25).
    try {
      await BoundedMap.run(items, FileChangesLimits.listingConcurrency, async (item) => {
        const file = registry.files.get(registry.ids.get(PathCompare.normalized(item.absolutePath))!)!
        // Folder labels show the newest descendant; committing needs the node's own timestamp.
        const stamp = await lstat(item.absolutePath).then((value) => Math.round(value.mtimeMs)).catch(() => null)
        file.workingState = { modifiedAt: stamp, vcsEntry: item.repositoryPath !== null }
        if (forCommit) file.workingState.fingerprint = await FileChangesFingerprint.of(item.absolutePath)
      })
    }
    catch (error) { return { ok: false, code: 'invalid-context', detail: ErrorText.of(error) } }
    const compose = (): FileChangesWorkingTreeSnapshotResult => {
      const baselines = new Map<string, SnapshotBaseline>()
      const defaultBaseline = read.selected === null
        ? null
        : this.vcsBaseline(
          read.selected,
          read.selected.baseline,
          read.selected.baselineLabel,
          items,
          registry,
          baselines,
        )
      return {
        ok: true,
        value: this.snapshots.putWorking({
          context,
          selectedVcs: read.selected === null
            ? null
            : { adapter: read.selected.adapter, detection: read.selected.detection },
          logGroups: [],
          files: registry.files,
          baselines,
          source: read.selection,
          externalRoots: read.externalRoots.map((path) => ({
            path,
            displayPath: relative(context.cwd, path).replace(/\\/g, '/'),
            fileIds: entries.filter((entry) => PathCompare.isInside(path, entry.path)).map((entry) => entry.fileId),
          })),
          defaultBaseline,
          entries,
          warnings,
        }),
      }
    }
    return this.perf ? this.perf.span('fileChanges.poll', compose) : compose()
  }

  async list(
    context: FileChangesContext,
    options?: FileChangesListOptions,
  ): Promise<FileChangesSnapshotResult> {
    const work = () => this.readList(context, options)
    return this.perf ? this.perf.operation('fileChanges.poll', work) : work()
  }

  private async readList(context: FileChangesContext, options?: FileChangesListOptions): Promise<FileChangesSnapshotResult> {
    const invalid = await FileChangesManager.invalidContext(context)
    if (invalid !== null) return { ok: false, code: 'invalid-context', detail: invalid }
    const preferred = options?.preferredVcs ?? 'git'
    const warnings: string[] = []
    const [selection, logGroups] = await Promise.all([
      this.detector.select(context.cwd, preferred),
      this.readLogGroups(context, warnings),
    ])
    let vcsEntries: readonly FileChangesVcsEntry[] = []
    let vcsGroups: readonly FileChangesVcsHistoryGroup[] = []
    if (selection.selected !== null) {
      const [status, history] = await Promise.all([
        selection.selected.adapter.status(selection.selected.detection).catch((error: unknown) => ({
          ok: false as const,
          detail: ErrorText.of(error),
        })),
        selection.selected.adapter.history(
          selection.selected.detection,
          FileChangesManager.vcsHistoryLimitConst,
        ).catch((error: unknown) => ({
          ok: false as const,
          detail: ErrorText.of(error),
        })),
      ])
      if (status.ok) {
        vcsEntries = status.value.entries
        this.observed(selection.selected.adapter.id, selection.selected.detection.root, vcsEntries)
      }
      else warnings.push(`${selection.selected.adapter.id} status: ${status.detail}`)
      if (history.ok) vcsGroups = history.value
      else warnings.push(`${selection.selected.adapter.id} history: ${history.detail}`)
    }
    const currentItems = await this.listing.build({
      cwd: context.cwd,
      hasVcs: selection.selected !== null,
      vcsEntries,
      logGroups,
      warnings,
    })
    const compose = (): FileChangesSnapshotResult => {
      const registry: FileRegistry = { ids: new Map(), files: new Map() }
      const currentEntries = currentItems.map((item) => this.publicEntry(item, item.absolutePath, registry))
      const baselines = new Map<string, SnapshotBaseline>()
      const defaultBaseline = this.defaultBaseline(selection, currentItems, registry, baselines)
      const groups = [
        ...this.vcsHistoryGroups(context.cwd, selection, vcsGroups, registry, baselines),
        ...this.chatHistoryGroups(context.cwd, logGroups, registry, baselines),
      ].sort((left, right) => right.createdAt - left.createdAt || left.groupId.localeCompare(right.groupId))
      const selected = selection.selected
      const pageSize = Math.min(
        FileChangesManager.maxHistoryPageSizeConst,
        Math.max(1, options?.historyPageSize ?? FileChangesManager.defaultHistoryPageSizeConst),
      )
      return {
        ok: true,
        value: this.snapshots.put({
          context,
          selectedVcs: selected,
          logGroups,
          files: registry.files,
          baselines,
          vcs: {
            requested: selection.requested,
            selected: selected?.adapter.id ?? null,
            available: selection.available.map((item) => item.adapter.id),
            root: selected?.detection.root ?? null,
            fallbackReason: selection.fallbackReason,
          },
          defaultBaseline,
          entries: currentEntries,
          groups,
          warnings,
          pageSize,
        }),
      }
    }
    return this.perf ? this.perf.span('fileChanges.poll', compose) : compose()
  }

  /**
   * The current changes the session's own transcript made: every path its agent wrote, moved or
   * deleted that the working copy still shows changed, as paths relative to the session directory.
   * A changed directory the status did not expand (a new SVN directory) counts when the agent wrote
   * inside it. A path a shell command of the session names and that was last written while that
   * command ran counts too (`FileChangesShellRuns`); a deletion by a shell command has no file time
   * and does not. The status is the authority, so a write the agent reverted is no change.
   * With `claims` answering, its open claims replace the transcript read: an edit older than the
   * read's 32 MiB tail counts, and a claim already committed or seen clean after its last write
   * stays out even when another session dirtied the file since.
   * Main-only, like `readBaseline`: it issues no snapshot and no id.
   */
  async sessionChanges(context: FileChangesContext, preferredVcs: FileChangesVcsId, claims?: FileChangesSessionClaims): Promise<FileChangesSessionResult> {
    const invalid = await FileChangesManager.invalidContext(context)
    if (invalid !== null) return { ok: false, detail: invalid }
    const warnings: string[] = []
    const [selection, own] = await Promise.all([
      this.detector.select(context.cwd, preferredVcs),
      this.sessionTouched(context, warnings, claims),
    ])
    if (warnings.length > 0) return { ok: false, detail: warnings.join('; ') }
    const selected = selection.selected
    if (selected === null) return { ok: true, value: { vcs: null, paths: [], uncertain: [] } }
    const touched = own.touched
    const uncertainTouched = own.uncertain
    const shells = new FileChangesShellRuns(own.shellRuns)
    if (touched.size === 0 && uncertainTouched.size === 0 && shells.empty)
      return { ok: true, value: { vcs: selected.adapter.id, paths: [], uncertain: [] } }
    let status: Awaited<ReturnType<FileChangesVcs['status']>>
    try { status = await selected.adapter.status(selected.detection) }
    catch (error) { return { ok: false, detail: `${selected.adapter.id} status: ${ErrorText.of(error)}` } }
    if (!status.ok) return { ok: false, detail: `${selected.adapter.id} status: ${status.detail}` }
    this.observed(selected.adapter.id, selected.detection.root, status.value.entries)
    const bases = [context.cwd, selected.detection.root]
    const matches = (set: ReadonlySet<string>, entry: FileChangesVcsEntry): boolean =>
      set.has(PathCompare.comparable(entry.absolutePath))
      || entry.previousAbsolutePath !== null && set.has(PathCompare.comparable(entry.previousAbsolutePath))
      || entry.nodeKind === 'directory' && [...set].some((path) => PathCompare.isInside(entry.absolutePath, path))
    const classified = await Promise.all(status.value.entries.map(async (entry): Promise<'none' | 'confirmed' | 'uncertain'> => {
      if (entry.nodeKind === 'directory' && !FileChangesManager.isNewDirectoryStatus(entry.status)) return 'none'
      if (matches(touched, entry)) return 'confirmed'
      if (matches(uncertainTouched, entry)) return 'uncertain'
      const runs = shells.named(entry.absolutePath, bases, entry.nodeKind === 'directory' ? 'subtree' : 'file')
      if (runs.length === 0) return 'none'
      const modifiedAt = await lstat(entry.absolutePath).then((stats) => stats.mtimeMs, () => null)
      return modifiedAt !== null && FileChangesShellRuns.ranAt(runs, modifiedAt) ? 'uncertain' : 'none'
    }))
    const paths: string[] = []
    const uncertain: string[] = []
    status.value.entries.forEach((entry, index) => {
      const kind = classified[index]!
      switch (kind) {
        case 'confirmed': paths.push(FileChangesListing.displayPath(context.cwd, entry.absolutePath)); break
        case 'uncertain': uncertain.push(FileChangesListing.displayPath(context.cwd, entry.absolutePath)); break
        case 'none': break
        default: throw new Error(`Unknown session change classification: ${JSON.stringify(kind satisfies never)}`)
      }
    })
    return { ok: true, value: { vcs: selected.adapter.id, paths, uncertain } }
  }

  private observed(vcs: FileChangesVcsId, root: string, entries: readonly FileChangesVcsEntry[]): void {
    if (vcs !== 'svn' || this.statusObserved === undefined) return
    const observable = entries
      .filter((entry) => entry.nodeKind !== 'directory' || FileChangesManager.isNewDirectoryStatus(entry.status))
      .map(({ absolutePath, nodeKind }) => ({ absolutePath, nodeKind }))
    try { this.statusObserved(root, observable) }
    catch { /* an observer never breaks the read it watches */ }
  }

  /**
   * Only newly created/unexpanded directories can be attributed from a child edit or directory mtime;
   * a `modified` directory carries SVN property edits, which never move its filesystem mtime while
   * any build or temp write inside it does.
   */
  private static isNewDirectoryStatus(status: FileChangeStatus): boolean {
    switch (status) {
      case 'added':
      case 'copied':
      case 'renamed':
      case 'replaced':
      case 'untracked':
        return true
      case 'modified':
      case 'deleted':
      case 'conflicted':
      case 'missing':
      case 'obstructed':
        return false
      default:
        throw new Error(`Unknown file change status: ${status satisfies never}`)
    }
  }

  history(snapshotId: string, cursor: string): FileChangesHistoryResult {
    return this.snapshots.nextPage(snapshotId, cursor)
  }

  workingSnapshot(snapshotId: string): FileChangesWorkingTreeSnapshot | null {
    return this.snapshots.workingSnapshot(snapshotId)
  }

  fileAccess(snapshotId: string, fileId: string): FileChangesFileAccessResult {
    const found = this.snapshots.lookupFile(snapshotId, fileId)
    if (!found.ok) return found
    return {
      ok: true,
      value: {
        sessionId: found.snapshot.context.sessionId,
        cwd: found.snapshot.context.cwd,
        path: found.file.currentPath,
        nodeKind: found.file.nodeKind,
        status: found.file.status,
        ...(found.file.workingState === undefined ? {} : { workingState: found.file.workingState }),
      },
    }
  }

  async readBaseline(request: FileDiffRequest): Promise<FileChangesBaselineContentResult> {
    const found = this.snapshots.lookupDiff(request.snapshotId, request.fileId, request.baselineId)
    if (!found.ok) return found
    if (found.file.nodeKind === 'directory')
      return { ok: false, code: 'invalid-pair', detail: 'A directory has no text diff' }
    const current = await FileChangesManager.currentContent(found.baselineFile.currentPath)
    if (current.kind === 'unavailable') return { ok: true, kind: 'unavailable', detail: current.detail }
    const text = FileChangesManager.currentText(current.content)
    if (!text.ok) return { ok: true, kind: 'binary', detail: 'Working tree file is not UTF-8 text' }
    if (found.baseline.kind === 'chat')
      return { ok: false, code: 'invalid-pair', detail: 'External diffs require a VCS baseline' }
    else if (found.baseline.kind !== 'vcs') throw new Error(`Unknown snapshot baseline: ${JSON.stringify(found.baseline)}`)
    const selected = found.snapshot.selectedVcs
    if (selected === null || found.baselineFile.repositoryPath === null)
      return { ok: false, code: 'invalid-pair', detail: 'The VCS baseline has no repository path' }
    const baseline = await selected.adapter.readBaseline(selected.detection, found.baselineFile.repositoryPath, found.baseline.ref)
    if (baseline.kind === 'unavailable') return { ok: true, kind: 'unavailable', detail: baseline.detail }
    else if (baseline.kind === 'missing') return { ok: true, kind: 'missing', label: found.baseline.public.label }
    else if (baseline.kind === 'content') {
      if (baseline.content.includes('\0')) return { ok: true, kind: 'binary', detail: 'Baseline file is binary' }
      return { ok: true, kind: 'content', content: baseline.content.toString('utf8'), label: found.baseline.public.label }
    } else throw new Error(`Unknown baseline content: ${JSON.stringify(baseline)}`)
  }

  async diff(
    request: FileDiffRequest,
    execution?: FileDiffExecutionContext,
  ): Promise<FileDiffResult> {
    const found = this.snapshots.lookupDiff(
      request.snapshotId,
      request.fileId,
      request.baselineId,
    )
    if (!found.ok) return found
    if (found.file.nodeKind === 'directory')
      return { ok: false, code: 'invalid-pair', detail: 'A directory has no text diff' }
    const current = await FileChangesManager.currentContent(found.baselineFile.currentPath)
    if (current.kind === 'unavailable')
      return { ok: true, kind: 'source-unavailable', detail: current.detail }
    if (found.baseline.kind === 'vcs') {
      const selected = found.snapshot.selectedVcs
      if (selected === null || found.baselineFile.repositoryPath === null)
        return { ok: false, code: 'invalid-pair', detail: 'The VCS baseline has no repository path' }
      const baseline = await selected.adapter.readBaseline(
        selected.detection,
        found.baselineFile.repositoryPath,
        found.baseline.ref,
      )
      if (baseline.kind === 'unavailable')
        return { ok: true, kind: 'source-unavailable', detail: baseline.detail }
      const properties = found.baseline.ref.kind === selected.adapter.defaultBaselineRef.kind
        && found.baseline.ref.revision === selected.adapter.defaultBaselineRef.revision
        ? found.snapshot.working?.entries.find((entry) => entry.fileId === request.fileId)?.properties : undefined
      const built = await this.diffBuilder.build({
        status: found.baselineFile.status,
        completeness: 'full',
        detail: null,
        current: {
          label: 'Working tree',
          path: found.baselineFile.currentPath,
          content: current.content,
        },
        baseline: {
          label: found.baseline.public.label,
          path: found.baselineFile.baselinePath,
          content: baseline.kind === 'content' ? baseline.content : null,
        },
      }, execution)
      return FileChangesManager.withProperties(built, properties)
    }
    else if (found.baseline.kind === 'chat') {
      const text = FileChangesManager.currentText(current.content)
      if (!text.ok) return text.result
      const composed = this.historyComposer.compose({
        currentPath: found.baselineFile.currentPath,
        currentContent: text.content,
        selectedGroupId: found.baseline.groupId,
        groups: found.snapshot.logGroups,
      })
      if (composed.kind === 'unavailable')
        return { ok: true, kind: 'incomplete-history', detail: composed.detail }
      return this.diffBuilder.build({
        status: found.baselineFile.status,
        completeness: composed.completeness,
        detail: composed.detail,
        current: {
          label: 'Working tree',
          path: found.baselineFile.currentPath,
          content: current.content,
        },
        baseline: {
          label: found.baseline.public.label,
          path: composed.path,
          content: composed.content,
        },
      }, execution)
    }
    else
      throw new Error(`Unknown snapshot baseline: ${JSON.stringify(found.baseline)}`)
  }

  /** A property change is part of the node's change whatever its content is, binary or too large included. */
  private static withProperties(result: FileDiffResult, properties: FileChangeEntry['properties']): FileDiffResult {
    if (properties === undefined || !result.ok) return result
    return result.kind === 'text' ? { ...result, data: { ...result.data, properties } } : { ...result, properties }
  }

  /** The comparable paths the session wrote and its shell runs: from `claims` when it knows them, else from the transcript. */
  private async sessionTouched(
    context: FileChangesContext,
    warnings: string[],
    claims: FileChangesSessionClaims | undefined,
  ): Promise<{ touched: ReadonlySet<string>; uncertain: ReadonlySet<string>; shellRuns: readonly FileChangesShellRun[] }> {
    const claimed = claims === undefined ? null : await claims.claims()
    if (claimed !== null)
      return {
        touched: new Set(claimed.touched.map((path) => PathCompare.comparable(path))),
        uncertain: new Set((claimed.uncertain ?? []).map((path) => PathCompare.comparable(path))),
        shellRuns: claimed.shellRuns,
      }
    const log = await this.readLog(context, warnings, true)
    const touched = new Set<string>()
    for (const group of log.groups)
      for (const mutation of group.mutations) {
        touched.add(PathCompare.comparable(mutation.path))
        if (mutation.previousPath !== null) touched.add(PathCompare.comparable(mutation.previousPath))
      }
    return { touched, uncertain: new Set(), shellRuns: log.shellRuns }
  }

  private async readLogGroups(
    context: FileChangesContext,
    warnings: string[],
  ): Promise<readonly FileChangesLogGroup[]> {
    return (await this.readLog(context, warnings, false)).groups
  }

  private async readLog(
    context: FileChangesContext,
    warnings: string[],
    withShellRuns: boolean,
  ): Promise<{ groups: readonly FileChangesLogGroup[]; shellRuns: readonly FileChangesShellRun[] }> {
    const none = { groups: [], shellRuns: [] }
    if (context.agent === null) return none
    const source = this.logReaders.get(context.agent.agentId)
    if (!source) throw new Error(`No log source for ${context.agent.agentId}`)
    try {
      const agent = { ...context.agent, cwd: context.cwd }
      const ref = await this.transcriptResolver.resolve(agent)
      if (ref === null) return none
      const since = source.subagentsSince(ref)
      const subagents = since === null
        ? []
        : await this.transcriptResolver.subagentFiles({ ...agent, since })
      const groups = await source.load(ref, context.cwd, subagents)
      return { groups, shellRuns: withShellRuns ? await source.shellRuns(ref, subagents) : [] }
    }
    catch (error) {
      warnings.push(`Transcript history: ${ErrorText.of(error)}`)
      return none
    }
  }

  private defaultBaseline(
    selection: Awaited<ReturnType<FileChangesVcsDetector['select']>>,
    items: readonly FileChangesListingItem[],
    registry: FileRegistry,
    baselines: Map<string, SnapshotBaseline>,
  ): FileChangeBaseline | null {
    const selected = selection.selected
    if (selected === null) return null
    return this.vcsBaseline(
      selected,
      selected.adapter.defaultBaselineRef,
      selected.adapter.defaultBaselineRef.revision,
      items,
      registry,
      baselines,
    )
  }

  private vcsBaseline(
    selected: { adapter: FileChangesVcs; detection: FileChangesVcsDetection },
    ref: FileChangesVcsBaselineRef,
    label: string,
    items: readonly FileChangesListingItem[],
    registry: FileRegistry,
    baselines: Map<string, SnapshotBaseline>,
  ): FileChangeBaseline {
    const baselineId = randomUUID()
    const baseline: FileChangeBaseline = {
      baselineId,
      kind: ref.kind,
      label,
      revision: ref.revision,
      createdAt: null,
    }
    const files = new Map<string, SnapshotBaselineFile>()
    for (const item of items) {
      if (item.entry.location !== 'workspace'
        || item.entry.nodeKind !== 'file'
        || item.repositoryPath === null)
        continue
      const fileId = this.fileId(item.absolutePath, item.entry.nodeKind, item.entry.status, registry)
      const repositoryPath = selected.adapter.id === 'git'
        && item.entry.status === 'renamed'
        && item.previousRepositoryPath !== null
        ? item.previousRepositoryPath
        : item.repositoryPath
      files.set(fileId, {
        currentPath: item.absolutePath,
        baselinePath: item.entry.status === 'renamed' && item.entry.previousPath !== null
          ? item.entry.previousPath
          : item.absolutePath,
        repositoryPath,
        status: item.entry.status,
      })
    }
    baselines.set(baselineId, { public: baseline, kind: 'vcs', ref, files })
    return baseline
  }

  private vcsHistoryGroups(
    cwd: string,
    selection: Awaited<ReturnType<FileChangesVcsDetector['select']>>,
    groups: readonly FileChangesVcsHistoryGroup[],
    registry: FileRegistry,
    baselines: Map<string, SnapshotBaseline>,
  ): FileChangeGroup[] {
    const selected = selection.selected
    if (selected === null) return []
    return groups.map((group) => {
      const baselineId = randomUUID()
      const ref = selected.adapter.historyBaselineRef(group.revision)
      // The groupId's prefix, which is the one thing the dropped `kind` field was still used for.
      const kind = ref.kind
      const baseline: FileChangeBaseline = {
        baselineId,
        kind,
        label: group.label,
        revision: group.revision,
        createdAt: group.createdAt,
      }
      const files = new Map<string, SnapshotBaselineFile>()
      const entries = group.entries.map((entry) => {
        const item = this.listing.fromHistoryEntry(cwd, entry)
        const publicEntry = this.publicEntry(item, item.absolutePath, registry)
        if (entry.nodeKind === 'file')
          files.set(publicEntry.fileId, {
            currentPath: item.absolutePath,
            baselinePath: item.absolutePath,
            repositoryPath: item.repositoryPath,
            status: item.entry.status,
          })
        return publicEntry
      })
      baselines.set(baselineId, { public: baseline, kind: 'vcs', ref, files })
      return {
        groupId: `${kind}:${group.id}`,
        baseline,
        label: group.label,
        message: group.message,
        author: group.author,
        createdAt: group.createdAt,
        entries: FileChangesListing.byName(entries),
      }
    })
  }

  private chatHistoryGroups(
    cwd: string,
    groups: readonly FileChangesLogGroup[],
    registry: FileRegistry,
    baselines: Map<string, SnapshotBaseline>,
  ): FileChangeGroup[] {
    const recent = groups.slice(-FileChangesManager.chatHistoryLimitConst)
    const offset = groups.length - recent.length
    const latestAfterGroup = FileChangesManager.latestPathsAfterGroups(groups, offset)
    return recent.map((group, recentIndex) => {
      const latestMap = latestAfterGroup[recentIndex]!
      const baseline: FileChangeBaseline = {
        baselineId: randomUUID(),
        kind: 'chat-message',
        label: group.message,
        revision: group.groupId,
        createdAt: group.createdAt,
      }
      const files = new Map<string, SnapshotBaselineFile>()
      const entries = FileChangesManager.lastGroupMutations(group).map((mutation) => {
        const currentPath = latestMap.get(PathCompare.comparable(mutation.path)) ?? mutation.path
        const item = this.listing.fromLogMutation(cwd, mutation)
        const publicEntry = this.publicEntry(item, currentPath, registry)
        files.set(publicEntry.fileId, {
          currentPath,
          baselinePath: mutation.path,
          repositoryPath: null,
          status: mutation.status,
        })
        return publicEntry
      })
      baselines.set(baseline.baselineId, {
        public: baseline,
        kind: 'chat',
        groupId: group.groupId,
        files,
      })
      return {
        groupId: `chat-message:${group.groupId}`,
        baseline,
        label: group.message,
        message: group.message,
        author: null,
        createdAt: group.createdAt,
        entries: FileChangesListing.byName(entries),
      }
    })
  }

  private publicEntry(
    item: FileChangesListingItem,
    identityPath: string,
    registry: FileRegistry,
  ): FileChangeEntry {
    return {
      fileId: this.fileId(identityPath, item.entry.nodeKind, item.entry.status, registry),
      ...item.entry,
    }
  }

  private fileId(
    identityPath: string,
    nodeKind: FileChangeEntry['nodeKind'],
    status: FileChangeEntry['status'],
    registry: FileRegistry,
  ): string {
    const key = PathCompare.normalized(identityPath)
    const existing = registry.ids.get(key)
    if (existing) return existing
    const fileId = randomUUID()
    registry.ids.set(key, fileId)
    registry.files.set(fileId, { fileId, currentPath: identityPath, nodeKind, status })
    return fileId
  }

  private static lastGroupMutations(group: FileChangesLogGroup): FileChangesLogMutation[] {
    const found = new Map<string, FileChangesLogMutation>()
    for (const mutation of group.mutations) {
      if (mutation.kind === 'move' && mutation.previousPath !== null)
        found.delete(PathCompare.comparable(mutation.previousPath))
      found.set(PathCompare.comparable(mutation.path), mutation)
    }
    return [...found.values()]
  }

  /**
   * Resolves renamed paths across subsequent groups in one backwards O(M) pass rather than
   * rescanning every later mutation per entry.
   */
  static latestPathsAfterGroups(
    groups: readonly FileChangesLogGroup[],
    fromIndex = 0,
  ): ReadonlyArray<ReadonlyMap<string, string>> {
    const count = Math.max(0, groups.length - fromIndex)
    const result = new Array<ReadonlyMap<string, string>>(count)
    const resolved = new Map<string, string>()
    for (let groupIndex = groups.length - 1; groupIndex >= fromIndex; groupIndex -= 1) {
      result[groupIndex - fromIndex] = new Map(resolved)
      const mutations = groups[groupIndex]!.mutations
      for (let mutationIndex = mutations.length - 1; mutationIndex >= 0; mutationIndex -= 1) {
        const mutation = mutations[mutationIndex]!
        if (mutation.kind === 'move' && mutation.previousPath !== null) {
          const target = resolved.get(PathCompare.comparable(mutation.path)) ?? mutation.path
          resolved.set(PathCompare.comparable(mutation.previousPath), target)
        }
      }
    }
    return result
  }

  private static async invalidContext(context: FileChangesContext): Promise<string | null> {
    if (!context.sessionId.trim()) return 'sessionId is empty'
    if (context.agent !== null && !context.agent.nativeSessionId.trim())
      return 'nativeSessionId is empty'
    if (!context.cwd.trim()) return 'cwd is empty'
    try { return (await stat(context.cwd)).isDirectory() ? null : 'cwd is not a directory' }
    catch { return 'cwd is not a directory' }
  }

  private static async currentContent(path: string): Promise<
    | { kind: 'content'; content: Buffer | null }
    | { kind: 'unavailable'; detail: string }
  > {
    try {
      // Measured first. The diff builder refuses anything over its ceiling, but only once the whole
      // buffer exists - so a changed four-gigabyte file in the list was either allocated whole or
      // reported as "Current file cannot be read", which is a wrong explanation for a file that
      // reads perfectly well.
      const size = (await stat(path)).size
      if (size > FileDiffBuilder.maxContentBytesConst)
        return { kind: 'unavailable', detail: `Current file exceeds ${FileDiffBuilder.maxContentLabelConst}` }
      return { kind: 'content', content: await readFile(path) }
    }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT' || code === 'ENOTDIR') return { kind: 'content', content: null }
      return {
        kind: 'unavailable',
        detail: `Current file cannot be read: ${ErrorText.of(error)}`,
      }
    }
  }

  private static currentText(content: Buffer | null):
    | { ok: true; content: string | null }
    | { ok: false; result: FileDiffResult } {
    if (content === null) return { ok: true, content: null }
    if (content.includes(0))
      return { ok: false, result: { ok: true, kind: 'binary', detail: 'Working tree file is binary' } }
    const text = content.toString('utf8')
    if (!Buffer.from(text, 'utf8').equals(content))
      return {
        ok: false,
        result: { ok: true, kind: 'binary', detail: 'Working tree file is not valid UTF-8 text' },
      }
    return { ok: true, content: text }
  }
}
import { FileChangesFingerprint } from './fileChangesFingerprint'
