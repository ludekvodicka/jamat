import { statSync } from 'node:fs'
import { dirname } from 'node:path'

import { PathCompare } from '../../shared/pathCompare'
import type { SessionRecord, SessionRecordContinuation } from '../records/sessionRecord.types'
import type { SessionRecordsStore } from '../records/sessionRecordsStore'

export type ContinuationConvertResult =
  | { ok: true; mainDir: string; convertedAt: number }
  | { ok: false; reason: string }

export interface ContinuationConversionDeps {
  records: SessionRecordsStore
  now?: () => number
  isDirectory?: (path: string) => boolean
  onConverted?: (sessionId: string, info: { worktreePath?: string; mainDir: string; ownerDir: string; revisions: readonly number[] }) => void
}

/**
 * Converts a landed worktree session record into an ordinary main-copy session (D4):
 * removes `worktree`, `retiredWorktree`, `worktreeLifecycle` and other worktree-only fields,
 * keeps `directory`, `ticket`, `transcriptCwd` and `worktreeOutcome`, resolves `mainDir` to the
 * deepest existing ancestor up to the owner directory, and stamps `convertedAt` so the
 * uncommitted-mark tracker starts its claim window at the switch.
 */
export class ContinuationConversion {
  private readonly records: SessionRecordsStore
  private readonly now: () => number
  private readonly isDirectory: (path: string) => boolean
  private readonly onConverted: ContinuationConversionDeps['onConverted']

  constructor(deps: ContinuationConversionDeps) {
    this.records = deps.records
    this.now = deps.now ?? Date.now
    this.isDirectory = deps.isDirectory ?? ContinuationConversion.defaultIsDirectory
    this.onConverted = deps.onConverted
  }

  async convert(sessionId: string, continuation: SessionRecordContinuation): Promise<ContinuationConvertResult> {
    const record = this.records.get(sessionId)
    if (record === null) return { ok: false, reason: `Session ${sessionId} no longer exists` }
    const ownerDir = continuation.ownerDir ?? record.retiredWorktree?.ownerDir ?? continuation.mainDir
    const resolved = this.resolveMainDir(continuation.mainDir, ownerDir)
    if (resolved === null) return { ok: false, reason: `Main copy directory does not exist: ${ownerDir}` }
    const convertedAt = this.now()
    const worktreePath = continuation.worktreePath ?? record.retiredWorktree?.worktreePath ?? record.worktree?.worktreePath
    const written = await this.records.update(sessionId, (latest) => {
      if (latest.continuation?.actionId !== continuation.actionId) return null
      const directory = ContinuationConversion.directoryOf(latest.directory, resolved)
      const transcriptCwd = latest.transcriptCwd ?? worktreePath
      const next: SessionRecord = {
        ...latest,
        directory,
        ...transcriptCwd === undefined ? {} : { transcriptCwd },
        continuation: {
          ...latest.continuation,
          ...worktreePath === undefined ? {} : { worktreePath },
          ownerDir,
          mainDir: resolved,
          convertedAt,
          step: 'moving',
        },
      }
      delete next.worktree
      delete next.retiredWorktree
      delete next.worktreeLifecycle
      delete next.worktreeMerge
      delete next.worktreeFinish
      delete next.worktreeCleanup
      delete next.pendingSetup
      delete next.finishChecks
      delete next.svnAction
      delete next.completed
      return next
    })
    if (!written) return { ok: false, reason: 'Could not save the converted main-copy session record' }
    this.onConverted?.(sessionId, { worktreePath, mainDir: resolved, ownerDir, revisions: continuation.revisions })
    return { ok: true, mainDir: resolved, convertedAt }
  }

  /** Walks from `desired` up to `ownerDir` inclusive and returns the deepest existing directory, or null. */
  resolveMainDir(desired: string, ownerDir: string): string | null {
    const start = PathCompare.isInside(ownerDir, desired) ? desired : ownerDir
    let current = start
    while (PathCompare.isInside(ownerDir, current)) {
      if (this.isDirectory(current)) return current
      if (PathCompare.comparable(current) === PathCompare.comparable(ownerDir)) break
      const parent = dirname(current)
      if (parent === current) break
      current = parent
    }
    return this.isDirectory(ownerDir) ? ownerDir : null
  }

  private static directoryOf(directory: SessionRecord['directory'], mainDir: string): SessionRecord['directory'] {
    switch (directory.mode) {
      case 'project': {
        if (PathCompare.comparable(directory.projectPath) === PathCompare.comparable(mainDir)) {
          if (directory.cwd === undefined) return directory
          const { cwd: _same, ...root } = directory
          return root
        }
        if (PathCompare.isInside(directory.projectPath, mainDir)) return { ...directory, cwd: mainDir }
        const { cwd: _dropped, ...rest } = directory
        return { ...rest, projectPath: mainDir }
      }
      case 'adHoc':
        return PathCompare.comparable(directory.path) === PathCompare.comparable(mainDir)
          ? directory
          : { ...directory, path: mainDir }
      case 'default':
        return { mode: 'adHoc', path: mainDir }
      default:
        throw new Error(`Unknown session directory mode: ${JSON.stringify(directory satisfies never)}`)
    }
  }

  private static defaultIsDirectory(path: string): boolean {
    try { return statSync(path).isDirectory() }
    catch { return false }
  }
}
