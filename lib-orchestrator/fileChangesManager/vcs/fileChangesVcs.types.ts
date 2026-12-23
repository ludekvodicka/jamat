import type {
  FileChangeBaselineKind,
  FileChangeEntry,
  FileChangeGitState,
  FileChangeNodeKind,
  FileChangeStatus,
  FileChangesReadTarget,
  FileChangesVcsDetection,
  FileChangesVcsId,
  FileChangesVcsResult,
} from '../fileChangesManagerApi.types'

export interface FileChangesVcsEntry {
  absolutePath: string
  repositoryPath: string
  nodeKind: FileChangeNodeKind
  status: FileChangeStatus
  previousAbsolutePath: string | null
  previousRepositoryPath: string | null
  gitState: FileChangeGitState | null
  carriedItems?: FileChangeEntry['carriedItems']
  properties?: FileChangeEntry['properties']
}

export interface FileChangesVcsHistoryGroup {
  id: string
  revision: string
  label: string
  author: string | null
  message: string | null
  createdAt: number
  entries: readonly FileChangesVcsEntry[]
}

export interface FileChangesVcsStatus {
  entries: readonly FileChangesVcsEntry[]
  externalRoots: readonly string[]
}

/**
 * Which revision of a file a diff is against.
 *
 * The `kind` is the wire's own union minus the one no VCS mints, rather than four members written
 * out again: they were kept in step by two parallel literals in one branch, so a fifth baseline kind
 * would have compiled here and failed at runtime.
 */
export interface FileChangesVcsBaselineRef {
  kind: Exclude<FileChangeBaselineKind, 'chat-message'>
  revision: string
}

export type FileChangesVcsContentResult =
  /** Bytes where the adapter can read them as such; a string is decoded UTF-8. */
  | { kind: 'content'; content: string | Buffer }
  | { kind: 'missing'; detail: string }
  | { kind: 'unavailable'; detail: string }

export interface FileChangesVcs {
  readonly id: FileChangesVcsId
  /**
   * What this tool calls "the working copy's own baseline" - `HEAD` for git, `BASE` for svn - and
   * what it calls one point in its history.
   *
   * Asked of the adapter because it is knowledge the adapter has about itself. Branching on
   * `adapter.id` in the manager meant a third VCS was four files to edit with only a runtime throw
   * to catch a miss.
   */
  readonly defaultBaselineRef: FileChangesVcsBaselineRef
  historyBaselineRef(revision: string): FileChangesVcsBaselineRef
  detect(cwd: string): Promise<FileChangesVcsDetection | null>
  /**
   * SVN may return an unversioned ancestor of the file for ignore-aware expansion. `targets` are the
   * paths a commit review named; entries none of them reaches (`FileChangesReach`) are left out
   * before any further read, and empty keeps the whole scope. `only` asks for these nodes alone,
   * with their subtree when `recursive`, instead of the scope; an adapter that cannot narrow its
   * read reads the scope.
   */
  status(detection: FileChangesVcsDetection, filePath?: string, targets?: readonly string[],
    only?: readonly FileChangesReadTarget[]): Promise<FileChangesVcsResult<FileChangesVcsStatus>>
  history(
    detection: FileChangesVcsDetection,
    limit: number,
  ): Promise<FileChangesVcsResult<readonly FileChangesVcsHistoryGroup[]>>
  readBaseline(
    detection: FileChangesVcsDetection,
    repositoryPath: string,
    baseline: FileChangesVcsBaselineRef,
  ): Promise<FileChangesVcsContentResult>
}
