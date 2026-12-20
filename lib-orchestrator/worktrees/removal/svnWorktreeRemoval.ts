import { lstat, readdir, readlink, realpath } from 'node:fs/promises'
import { dirname, join, relative, resolve } from 'node:path'

import { ErrnoCode } from '../../shared/errnoCode'
import { ErrorText } from '../../shared/errorText'
import { PathCompare } from '../../shared/pathCompare'
import { SessionWorkingDirectory } from '../../sessionManager/sessionWorkingDirectory'
import type { WorktreeRemovalPermit } from './worktreeRemovalPermit'
import { type WorktreeHolderLookup, type WorktreeHolderStopResult, WorktreeFileHolders } from './worktreeFileHolders'
import { type WorktreeProcessesStopResult, WorktreeProcesses } from './worktreeProcesses'
import type { TreeRemovalHeld, TreeRemovalProgress } from '../../shared/treeRemoval'
import type { SvnRemovalRow, SvnWorktreeLocation } from '../../svn/svn.types'
import type { SvnWorktreeManager } from '../../svn/svnWorktreeManager'
import type { SessionRecord, SessionRecordWorktree } from '../../sessionManager/worktreeSessionRecords'
import type { SessionRecordsStore } from '../../sessionManager/worktreeSessionRecords'
import type { SvnFinishWorktreeResult, WorktreeHolderInfo, WorktreeHolderTarget } from '../../sessionManager/sessionManagerApi.types'
import type { SessionSteps } from '../../sessionManager/worktreeSessionRuntime'
import type { SessionStepRemovalPhase } from '../../sessionManager/worktreeSessionRuntime'
import { WorktreeVocabulary } from '../view/worktreeVocabulary'
import { WorktreeWords } from '../view/worktreeWords'

/** The disk writes a removal makes, named so a test can hand them a scripted set. */
export type SvnRemovalPort = Pick<SvnWorktreeManager, 'renameAside' | 'purgeAside' | 'removeEmptyWorktreesDir' | 'removalStatus' | 'removalSource'>
  & Partial<Pick<SvnWorktreeManager, 'isBackupExcluded'>>

export interface SvnWorktreeRemovalDeps {
  records: SessionRecordsStore
  svn: SvnRemovalPort
  /** The queue reopen and restart run on, so a removal never races one. */
  onQueue: <T>(work: () => Promise<T>) => Promise<T>
  /** The record moved outside an operation, so the snapshot is composed again. */
  changed: () => void
  /** Each phase of the removal is the session's step; its caller clears the step where its work ends. */
  steps: Pick<SessionSteps, 'at'>
  now?: () => number
  skillRoots: readonly string[]
  /** Names and stops the programs holding a worktree when Windows refuses a rename or delete. */
  holders?: Pick<WorktreeFileHolders, 'below'> & Partial<Pick<WorktreeFileHolders, 'stop'>>
  /** Current Jamat Host PID so Jamat's own Host process is never listed or stopped as a holder. */
  hostPid?: () => number | null
  /** Stops processes whose executable image lies inside the worktree before renaming it aside. */
  processes?: Pick<WorktreeProcesses, 'stopInside'>
}

export interface SvnWorktreeRemoved {
  state: SvnFinishWorktreeResult
  lines: string[]
  blocked?: true
  /** Processes detected holding the worktree on a refused rename or delete. */
  holders?: WorktreeHolderInfo[]
  /** Unpublished files or other live sessions that blocked removal (D18). */
  unpublished?: { paths: string[]; sessions: string[] }
}

/**
 * The removal of an SVN worktree by identity, shared by an SVN action and the cleanup after the
 * session's end. This client's own handles are released, the worktree is renamed aside (a holder
 * makes that fail, and then the worktree stays whole), the rest is purged, and the record keeps a
 * tombstone. The rename runs on the operation queue after a re-read, so a reopen that won the race
 * keeps its directory.
 */
export class SvnWorktreeRemoval {
  private readonly skillRoots: readonly string[]
  private readonly holders: Pick<WorktreeFileHolders, 'below'> & Partial<Pick<WorktreeFileHolders, 'stop'>>
  private readonly processes: Pick<WorktreeProcesses, 'stopInside'>
  private readonly records: SessionRecordsStore
  private readonly svn: SvnRemovalPort
  private readonly onQueue: <T>(work: () => Promise<T>) => Promise<T>
  private readonly changed: () => void
  private readonly steps: Pick<SessionSteps, 'at'>
  private readonly now: () => number

  constructor(deps: SvnWorktreeRemovalDeps) {
    this.skillRoots = deps.skillRoots
    this.holders = deps.holders ?? new WorktreeFileHolders({ exclusions: () => WorktreeFileHolders.defaultExclusions(deps.hostPid?.()) })
    this.processes = deps.processes ?? new WorktreeProcesses()
    this.records = deps.records
    this.svn = deps.svn
    this.onQueue = deps.onQueue
    this.changed = deps.changed
    this.steps = deps.steps
    this.now = deps.now ?? (() => Date.now())
  }

  /** Stops the person-confirmed holder PIDs with a birth check before retrying removal. */
  async stopHolders(sessionId: string, path: string, targets: readonly WorktreeHolderTarget[]): Promise<WorktreeHolderStopResult> {
    this.steps.at(sessionId, { kind: 'removal', phase: 'stop-holders', path })
    if (this.holders.stop === undefined)
      return { stopped: [], skipped: [], failed: ['stopping worktree holder processes is unavailable'] }
    return this.holders.stop(targets)
  }

  /** `revisions` (`<repository URL>:r<N>`) join those of the last outcome in the tombstone. */
  async remove(sessionId: string, location: SvnWorktreeLocation, revisions: readonly string[], permit: WorktreeRemovalPermit): Promise<SvnWorktreeRemoved> {
    const path = location.worktreePath
    this.steps.at(sessionId, { kind: 'removal', phase: 'queue', path })
    let blocked: string[] = []
    let unpublishedBlocked: { paths: string[]; sessions: string[] } | undefined
    const sessionHold: { reason: string | null } = { reason: null }
    let resumed: { resumed?: true } = {}
    const processState: { outcome: WorktreeProcessesStopResult | null } = { outcome: null }
    const renamed = await this.onQueue(async () => {
      const now = this.records.get(sessionId)
      sessionHold.reason = SvnWorktreeRemoval.sessionHoldOf(now)
      if (!now || sessionHold.reason !== null) return null
      const holders = this.records.list().filter((record) => (record.life === 'live' || record.life === 'starting')
        && PathCompare.isInside(path, SessionWorkingDirectory.ofRecord(record)))
      if (holders.length > 0) {
        const excluded = (entry: string): boolean => this.svn.isBackupExcluded?.(entry) ?? false
        const status = await this.svn.removalStatus(path).catch(() => null)
        const rows = status?.ok ? status.value : []
        const other = holders.map((record) => ({ sessionId: record.sessionId, paths: [] as string[] }))
        unpublishedBlocked = SvnWorktreeRemoval.unpublishedOf(rows, [], excluded, other)
        blocked = [WorktreeWords.unpublishedFilesText(unpublishedBlocked.paths, unpublishedBlocked.sessions)]
        return null
      }
      try {
        const links = await this.linksInto(path)
        if (links.length > 0) { blocked = [`global skill links still target the worktree: ${links.join(', ')}`]; return null }
        const source = await this.svn.removalSource(location)
        if (!source.ok) { blocked = [source.detail]; return null }
        location = { ...location, directoryId: location.directoryId ?? source.value.directoryId }
        if (now.worktree?.directoryId !== location.directoryId) {
          if (!await this.records.update(sessionId, (current) => current.worktree === undefined ? null
            : { ...current, worktree: { ...current.worktree, directoryId: location.directoryId } }))
            throw new Error('The worktree changed before its removal identity could be saved')
        }
        // An aside of this identity passed its permit when it was moved there.
        const excluded = (entry: string): boolean => this.svn.isBackupExcluded?.(entry) ?? false
        if (source.value.aside) resumed = { resumed: true }
        else if (permit.kind === 'clean') {
          const status = await this.svn.removalStatus(source.value.path)
          if (!status.ok) { blocked = [status.detail]; return null }
          const current = SvnWorktreeRemoval.unpublishedOf(status.value, [], excluded, []).paths
          blocked = current.map((entry) => `changed after the check: ${entry}`)
          if (blocked.length > 0) { unpublishedBlocked = { paths: current, sessions: [] }; return null }
        }
        else if (permit.kind === 'confirmed-unpublished') {
          const status = await this.svn.removalStatus(source.value.path)
          if (!status.ok) { blocked = [status.detail]; return null }
          const current = SvnWorktreeRemoval.unpublishedOf(status.value, [], excluded, []).paths
          if (!SvnWorktreeRemoval.samePathList(current, permit.paths)) {
            unpublishedBlocked = { paths: current, sessions: [] }
            blocked = [`unpublished files changed after confirmation: ${current.join(', ') || '(none)'}`]
            return null
          }
        }
        else if (permit.kind !== 'discard') throw new Error(`Unknown removal permit: ${JSON.stringify(permit satisfies never)}`)
        if (source.value.present && !source.value.aside) {
          this.steps.at(sessionId, { kind: 'removal', phase: 'processes', path })
          const stopped = await this.processes.stopInside(path)
          processState.outcome = stopped
          if (stopped.kind === 'refused') return null
        }
        this.steps.at(sessionId, { kind: 'removal', phase: 'rename', path, ...resumed })
        return await this.svn.renameAside(location)
      } catch (error) { blocked = [ErrorText.of(error)]; return null }
    })
    let stoppedLines: string[] = []
    let unavailableLines: string[] = []
    const processOutcome = processState.outcome
    if (processOutcome !== null) {
      if (processOutcome.kind === 'refused')
        return {
          state: 'in-use',
          lines: [
            `REMOVAL BLOCKED (process-stop): ${path}. ${WorktreeProcesses.refusedSummaryOf(processOutcome.refused)}`,
            ...WorktreeProcesses.stoppedLinesOf(processOutcome.stopped),
            ...WorktreeProcesses.refusedLinesOf(processOutcome.refused),
            `The worktree stays whole at ${path}; publication receipts are retained. Close the programs named above, then press ${WorktreeVocabulary.tryRemovalAgainConst}.`,
          ],
        }
      else if (processOutcome.kind === 'stopped')
        stoppedLines = WorktreeProcesses.stoppedLinesOf(processOutcome.stopped)
      else if (processOutcome.kind === 'unavailable')
        unavailableLines = [`NOTE: Jamat could not check processes running from the worktree (${processOutcome.reason}).`]
      else throw new Error(`Unknown worktree process stop outcome: ${JSON.stringify(processOutcome satisfies never)}`)
    }
    if (blocked.length > 0) return { state: 'kept', blocked: true, lines: blocked.map((reason) => `KEPT: ${reason}`), ...unpublishedBlocked === undefined ? {} : { unpublished: unpublishedBlocked } }
    if (sessionHold.reason !== null) return { state: 'kept', lines: [`KEPT: session ${sessionId} ${sessionHold.reason}, so ${path} stays`] }
    if (renamed === null) throw new Error(`The removal of ${path} stopped without a reason`)
    if (!renamed.ok) return { state: 'kept', lines: [`ERROR: ${renamed.detail}; the worktree is kept`, ...stoppedLines] }
    if (typeof renamed.value === 'object') {
      this.steps.at(sessionId, { kind: 'removal', phase: 'holders', path: renamed.value.path })
      const lookup = await this.holders.below(renamed.value.path, { roots: [renamed.value.path] })
      const holders = lookup.kind === 'found' ? lookup.processes : []
      return {
        state: 'in-use',
        lines: [`REMOVAL BLOCKED (${renamed.value.blocked}): ${renamed.value.path}. ${renamed.value.detail}`,
          ...stoppedLines, ...unavailableLines,
          ...SvnWorktreeRemoval.renameHeldLines(lookup, renamed.value.path)],
        ...(holders.length > 0 ? { holders } : {}),
      }
    }
    else if (renamed.value === 'in-use')
      return { state: 'in-use', lines: [`IN USE: ${path} (a process has its working directory or an open file there; the worktree is kept)`, ...stoppedLines, ...unavailableLines] }
    else if (renamed.value !== 'renamed' && renamed.value !== 'absent')
      throw new Error(`Unknown rename result: ${JSON.stringify(renamed.value satisfies never)}`)
    const deleting = `${path}.deleting`
    // The last file a program held, and one holder lookup per held path while the purge runs.
    let held: TreeRemovalHeld | null = null
    let purging = true
    const lookups = new Map<string, Promise<WorktreeHolderLookup>>()
    const named = new Map<string, string>()
    const report = (progress: TreeRemovalProgress): void => {
      const facts = { kind: 'removal' as const, phase: SvnWorktreeRemoval.phaseOf(progress.phase), path, ...resumed }
      const count = { done: progress.done, total: progress.total }
      const refused = progress.held
      if (refused === undefined) { this.steps.at(sessionId, facts, count); return }
      held = refused
      if (!lookups.has(refused.path)) {
        const lookup = this.holders.below(refused.path, { roots: [path, deleting] })
        lookups.set(refused.path, lookup)
        // The names arrive seconds later; a purge that ended meanwhile owns no step any more.
        void lookup.then((found) => {
          if (found.kind === 'found') {
            const fileHolders = found.files.flatMap((file) => file.holders)
            const text = fileHolders.length > 0 ? WorktreeFileHolders.holdersOf(fileHolders)
              : found.processes.length > 0 ? WorktreeFileHolders.holdersOf(found.processes) : null
            if (text !== null) named.set(refused.path, text)
          }
          if (purging && held === refused) report(progress)
        })
      }
      this.steps.at(sessionId, { ...facts, held: { file: WorktreeFileHolders.nameOf(refused.path, deleting), code: refused.code,
        holders: named.get(refused.path) ?? null, attempt: refused.attempt, attempts: refused.attempts,
        everySeconds: Math.round(refused.delayMilliseconds / 1_000) } }, count)
    }
    const purged = await this.svn.purgeAside(location, report).finally(() => { purging = false })
    if (!purged.ok || purged.value === 'undeleted') {
      const last = held as TreeRemovalHeld | null
      let lookup: WorktreeHolderLookup | null = null
      if (last !== null) {
        const pending = lookups.get(last.path)
        if (pending !== undefined) {
          this.steps.at(sessionId, { kind: 'removal', phase: 'holders', path: deleting })
          lookup = await pending
        }
      }
      const holders = lookup?.kind === 'found' ? lookup.processes : []
      return {
        state: 'undeleted',
        lines: [`ERROR: ${deleting} is left half deleted${purged.ok ? '' : ` (${purged.detail})`}.`,
          ...stoppedLines,
          ...SvnWorktreeRemoval.purgeHeldLines(last, lookup, deleting)],
        ...(holders.length > 0 ? { holders } : {}),
      }
    }
    const recreated = await SvnWorktreeRemoval.recreatedLines(path)
    // A path recreated after the rename aside is never declared removed and gets no tombstone (WS-RMV-12, #55).
    if (recreated.length > 0) {
      this.steps.at(sessionId, { kind: 'removal', phase: 'holders', path })
      const lookup = await this.holders.below(path, { roots: [path] })
      const holders = lookup.kind === 'found' ? lookup.processes : []
      const holderLines = lookup.kind === 'found'
        ? [...WorktreeFileHolders.linesOf(lookup, path), ...WorktreeFileHolders.processLinesOf(lookup.processes), ...SvnWorktreeRemoval.lookupNotesOf(lookup)]
        : []
      return {
        state: 'in-use',
        blocked: true,
        lines: [...recreated, ...stoppedLines, ...holderLines],
        ...(holders.length > 0 ? { holders } : {}),
      }
    }
    this.steps.at(sessionId, { kind: 'removal', phase: 'tombstone', path })
    await this.svn.removeEmptyWorktreesDir(location.ownerDir)
    await this.onQueue(() => this.records.update(sessionId, (current) => {
      const caller = current.worktree?.caller ?? current.retiredWorktree?.caller
      const directoryId = location.directoryId ?? current.retiredWorktree?.directoryId
      const next: SessionRecord = {
        ...current,
        retiredWorktree: {
          worktreePath: path,
          kind: 'svn',
          revisions: SvnWorktreeRemoval.joined(current.worktreeOutcome?.revisions ?? [], revisions),
          removedAt: this.now(),
          ownerDir: location.ownerDir,
          ...directoryId === undefined ? {} : { directoryId },
          ...caller === undefined ? {} : { caller },
        },
        completed: true,
      }
      if (next.pendingSetup?.agreement !== undefined) {
        next.endedReason = 'Setup cancelled; worktree removed'
        next.stopRequested = true
      }
      delete next.pendingSetup
      delete next.worktree
      delete next.worktreeCleanup
      return next
    }))
    this.changed()
    return { state: 'removed', lines: ['   worktree removed', ...stoppedLines] }
  }

  /** Why the session itself keeps its worktree now, as the end of a sentence about it; null when it has ended. */
  private static sessionHoldOf(record: SessionRecord | null): string | null {
    if (record === null) return 'has no record any more'
    else if (record.pendingOperationKind === 'reopen') return 'is being reopened'
    else if (record.life === 'live') return 'is still recorded as running'
    else if (record.life === 'starting' || record.pendingOperationId !== undefined) return 'is starting'
    else return null
  }

  /**
   * The paths a fresh status still holds, which a clean permit cannot delete. A reverted setup path must
   * still be clean; an allowlist is no proof of its latest bytes.
   */
  static leftOf(rows: readonly SvnRemovalRow[]): string[] {
    return rows.filter((row) => !row.ignored
      && !(row.unversioned && SvnWorktreeRemoval.waste(row.path))
      && (row.conflict || row.kind !== 'clean' && row.kind !== 'external'))
      .map((row) => row.path)
  }

  /**
   * Files and live sessions that removal must present to the person before deleting the worktree (D18).
   * Ignored files, build/dependency waste, and backup-excluded paths never count.
   */
  static unpublishedOf(
    rows: readonly SvnRemovalRow[],
    unchecked: readonly string[],
    excluded: (path: string) => boolean,
    otherSessions: readonly { sessionId: string; paths: string[] }[],
  ): { paths: string[]; sessions: string[] } {
    const normalize = (entry: string): string => entry.replace(/\\/g, '/')
    const keptRows = SvnWorktreeRemoval.leftOf(rows)
      .map(normalize)
      .filter((entry) => !excluded(entry))
    const keptUnchecked = unchecked
      .map(normalize)
      .filter((entry) => entry !== '' && !SvnWorktreeRemoval.waste(entry) && !excluded(entry))
    const sessionPaths = otherSessions
      .flatMap((other) => other.paths)
      .map(normalize)
      .filter((entry) => entry !== '' && !SvnWorktreeRemoval.waste(entry) && !excluded(entry))
    const paths = [...new Set([...keptRows, ...keptUnchecked, ...sessionPaths])].sort()
    const sessions = [...new Set(otherSessions.map((other) => other.sessionId))].sort()
    return { paths, sessions }
  }

  /** Other live or starting non-helper user/agent sessions working inside `root` (excludes script runs stopped during worker stop). */
  static otherLiveSessionsOf(records: SessionRecordsStore, sessionId: string, root: string): SessionRecord[] {
    return records.list().filter((other) => other.sessionId !== sessionId
      && (other.life === 'live' || other.life === 'starting')
      && other.parent?.sessionId !== sessionId
      && other.scriptOf === undefined
      && PathCompare.isInside(root, SessionWorkingDirectory.ofRecord(other)))
  }

  /** Exact order-independent equality of two normalized path lists. */
  static samePathList(left: readonly string[], right: readonly string[]): boolean {
    const norm = (list: readonly string[]): string[] => [...new Set(list.map((entry) => entry.replace(/\\/g, '/')))].sort()
    const a = norm(left)
    const b = norm(right)
    return a.length === b.length && a.every((item, index) => item === b[index])
  }

  /** Dependency and build output that a clean removal deletes with the worktree. */
  static waste(path: string): boolean {
    return path.split(/[\\/]/).some((part) => ['node_modules', '.next', '.next-build', '.turbo', '.vite', '.cache'].includes(part))
  }

  /** The lines a durable result keeps of a removal: stopped worktree processes and an original path written again. */
  static resultLinesOf(lines: readonly string[]): string[] {
    return lines.filter((line) => line.startsWith('RECREATED:') || line.startsWith('STOPPED:'))
  }

  private static renameHeldLines(lookup: WorktreeHolderLookup, worktree: string): string[] {
    const kept = `The worktree stays whole at ${worktree}; publication receipts are retained.`
    const kind = lookup.kind
    if (kind === 'found') {
      const stoppable = lookup.processes.filter((holder) => holder.startedAt !== null).map((holder) => holder.name)
      const notes = SvnWorktreeRemoval.lookupNotesOf(lookup)
      const action = stoppable.length > 0
        ? `Press ${WorktreeVocabulary.stopHoldersOf(stoppable)}, or close them yourself and press ${WorktreeVocabulary.tryRemovalAgainConst}.`
        : `Close the programs named above, then press ${WorktreeVocabulary.tryRemovalAgainConst}.`
      return [...WorktreeFileHolders.linesOf(lookup, worktree), ...WorktreeFileHolders.processLinesOf(lookup.processes), ...notes, `${kept} ${action}`]
    }
    else if (kind === 'none') {
      if (lookup.restartManagerError !== undefined)
        return [`No running process matched the worktree path; Restart Manager did not finish (${lookup.restartManagerError}). Close dev servers, terminals or other programs using the worktree, then press ${WorktreeVocabulary.tryRemovalAgainConst}. ${kept}`]
      return ['Windows names no program with a file open in the worktree; a terminal, dev server or editor may have its working directory there. '
        + `Close it, then press ${WorktreeVocabulary.tryRemovalAgainConst}. ${kept}`]
    }
    else if (kind === 'unavailable')
      return [`Jamat could not name the program (${lookup.reason}). Close dev servers, terminals or other programs using the worktree, then press ${WorktreeVocabulary.tryRemovalAgainConst}. ${kept}`]
    else throw new Error(`Unknown holder lookup: ${JSON.stringify(kind satisfies never)}`)
  }

  private static purgeHeldLines(held: TreeRemovalHeld | null, lookup: WorktreeHolderLookup | null, deleting: string): string[] {
    if (held === null || lookup === null) return [`Close the programs holding files there, then press ${WorktreeVocabulary.tryRemovalAgainConst}.`]
    const file = WorktreeFileHolders.nameOf(held.path, deleting)
    const kind = lookup.kind
    if (kind === 'found') {
      const stoppable = lookup.processes.filter((holder) => holder.startedAt !== null).map((holder) => holder.name)
      const notes = SvnWorktreeRemoval.lookupNotesOf(lookup)
      const action = stoppable.length > 0
        ? `Press ${WorktreeVocabulary.stopHoldersOf(stoppable)}, or close them yourself and press ${WorktreeVocabulary.tryRemovalAgainConst}.`
        : `Close the programs named above, then press ${WorktreeVocabulary.tryRemovalAgainConst}.`
      return [...WorktreeFileHolders.linesOf(lookup, deleting), ...WorktreeFileHolders.processLinesOf(lookup.processes), ...notes, action]
    }
    else if (kind === 'none') {
      if (lookup.restartManagerError !== undefined)
        return [`HELD: ${file} (${held.code}); no running process matched the worktree path and Restart Manager did not finish (${lookup.restartManagerError}).`, `Close the program using it, then press ${WorktreeVocabulary.tryRemovalAgainConst}.`]
      return [`HELD: ${file} (${held.code}); Windows names no program holding it.`, `Close the program using it, then press ${WorktreeVocabulary.tryRemovalAgainConst}.`]
    }
    else if (kind === 'unavailable')
      return [`HELD: ${file} (${held.code}); Jamat could not name the program (${lookup.reason}).`, `Close the program using it, then press ${WorktreeVocabulary.tryRemovalAgainConst}.`]
    else throw new Error(`Unknown holder lookup: ${JSON.stringify(kind satisfies never)}`)
  }

  private static lookupNotesOf(lookup: Extract<WorktreeHolderLookup, { kind: 'found' }>): string[] {
    const notes: string[] = []
    if (lookup.restartManagerError !== undefined) notes.push(`NOTE: ${lookup.restartManagerError}.`)
    if (lookup.processQueryError !== undefined) notes.push(`NOTE: ${lookup.processQueryError}.`)
    return notes
  }

  /**
   * A process that writes by absolute path can make the original path again after the rename
   * (R4-RM3, Jamat#55). That directory is no worktree of this session: it is named, never deleted.
   */
  private static async recreatedLines(path: string): Promise<string[]> {
    const info = await lstat(path).catch((error: unknown) => { if (ErrnoCode.of(error) === 'ENOENT') return null; throw error })
    if (info === null) return []
    let what = 'a file'
    if (info.isDirectory()) {
      const files = (await readdir(path, { recursive: true, withFileTypes: true }).catch(() => []))
        .filter((entry) => !entry.isDirectory()).map((entry) => relative(path, join(entry.parentPath, entry.name))).sort()
      what = files.length === 0 ? 'an empty folder' : `holds ${files.slice(0, 3).join(', ')}${files.length > 3 ? ` and ${files.length - 3} more` : ''}`
    }
    return [`RECREATED: the original path was created again after removal: ${path} (${what}); Jamat left it in place. `
      + 'Find the program that writes there, then move or delete that folder yourself.']
  }

  private async linksInto(worktree: string): Promise<string[]> {
    const links: string[] = []
    for (const root of this.skillRoots) {
      const names = await readdir(root).catch((error: unknown) => {
        if (ErrnoCode.of(error) === 'ENOENT') return []
        throw error
      })
      for (const name of names) {
        const link = join(root, name)
        if (!(await lstat(link)).isSymbolicLink()) continue
        const target = resolve(dirname(link), await readlink(link))
        const physical = await realpath(link).catch((error: unknown) => {
          if (ErrnoCode.of(error) === 'ENOENT') return target
          throw error
        })
        const physicalRoot = await realpath(worktree).catch((error: unknown) => {
          if (ErrnoCode.of(error) === 'ENOENT') return worktree
          throw error
        })
        if (PathCompare.isInside(worktree, target) || PathCompare.isInside(physicalRoot, physical)) links.push(link)
      }
    }
    return links
  }

  private static phaseOf(phase: TreeRemovalProgress['phase']): SessionStepRemovalPhase {
    if (phase === 'counting') return 'count'
    else if (phase === 'deleting') return 'delete'
    else throw new Error(`Unknown tree removal phase: ${JSON.stringify(phase satisfies never)}`)
  }

  static locationOf(worktree: SessionRecordWorktree): SvnWorktreeLocation {
    return {
      worktreePath: worktree.worktreePath,
      ownerDir: worktree.repositoryRoot,
      url: worktree.branch,
      ...worktree.directoryId === undefined ? {} : { directoryId: worktree.directoryId },
    }
  }

  /** Two lists of `<repository>:r<N>`, once each, by repository and number; a hand-edited entry sorts by its text. */
  static joined(earlier: readonly string[], later: readonly string[]): string[] {
    const keyOf = (entry: string): [string, number] => {
      const match = /^(.*):r(\d+)$/.exec(entry)
      return match === null ? [entry, 0] : [match[1], Number(match[2])]
    }
    return [...new Set([...earlier, ...later])].sort((a, b) => {
      const [left, right] = [keyOf(a), keyOf(b)]
      return left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : left[1] - right[1]
    })
  }
}
