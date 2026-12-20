import { unlink } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { ErrnoCode } from '../../shared/errnoCode'
import { PathCompare } from '../../shared/pathCompare'
import type { SvnWorktreeManager } from '../../svn/svnWorktreeManager'
import type { SessionRecordsStore } from '../../sessionManager/worktreeSessionRecords'
import type { WorktreeRemovalPermit } from '../removal/worktreeRemovalPermit'
import { SvnWorktreeRemoval } from '../removal/svnWorktreeRemoval'
import { WorktreeWords } from '../view/worktreeWords'
import type { FinishEnding } from '../worktreeExecution'
import { WaitHelperLink } from './waitHelperLink'

export class DispositionStep {
  private readonly records: SessionRecordsStore
  private readonly svn: Pick<SvnWorktreeManager, 'changes' | 'revertSetup'> & Partial<Pick<SvnWorktreeManager, 'removalStatus' | 'isBackupExcluded'>>
  private readonly now: () => number

  constructor(records: SessionRecordsStore, svn: DispositionStep['svn'], now: () => number = () => Date.now()) {
    this.records = records
    this.svn = svn
    this.now = now
  }

  async run(sessionId: string, savedDirectory: string, ending: FinishEnding = 'remove'): Promise<WorktreeRemovalPermit | null> {
    const record = this.records.get(sessionId)
    const state = record?.worktreeLifecycle
    if (record?.worktree === undefined || state?.step !== 'disposing' || !state.verified?.length
      && !(state.approvedAt !== undefined && state.review?.selection.length === 0))
      throw new Error('Dispositions require verified publication or an approved empty selection')
    switch (ending) {
      case 'keep': {
        // As a Keep leaves it (`WorktreeTransitions`): the next Finish of the kept worktree prepares and approves again.
        await this.records.update(sessionId, (latest) => latest.worktreeLifecycle === undefined ? null : {
          ...latest, worktreeLifecycle: { ...latest.worktreeLifecycle, version: latest.worktreeLifecycle.version + 1, phase: 'kept', step: undefined, wait: undefined,
            preparation: undefined, approvedAt: undefined, update: undefined, updateFailure: undefined } })
        return null
      }
      case 'remove': case 'continue': break
      default: throw new Error(`Unknown Finish ending: ${JSON.stringify(ending satisfies never)}`)
    }
    const root = record.worktree.worktreePath
    const baseline = { ...record.worktree.setupBaseline?.hashes, ...state.checkBaseline }
    const changes = await this.svn.changes(root)
    if (!changes.ok) throw new Error(changes.detail)
    const paths = changes.value.filter((row) => !row.conflict && Object.hasOwn(baseline, row.path)).map((row) => row.path)
    if (paths.length > 0) {
      const reverted = await this.svn.revertSetup(root, paths, baseline, join(savedDirectory, 'setup'))
      if (!reverted.ok) throw new Error(reverted.detail)
    }
    const left = paths.length === 0 ? changes : await this.svn.changes(root)
    if (!left.ok) throw new Error(left.detail)
    // A verified `--keep-local` deletion leaves an unversioned copy whose bytes were already proved
    // identical to BASE before commit and unchanged after verification (WS-PUB-08). When removing the
    // worktree (never `keep`), clear that copy so removal does not block on the deleted file.
    const verifiedDeletions = new Set(state.review?.deletions ?? [])
    const verifiedPaths = new Set((state.verified ?? []).flatMap((proof) => proof.paths))
    const keepLocalLeftovers = left.value.filter((row) => row.unversioned === true && !row.conflict
      && verifiedDeletions.has(row.path) && verifiedPaths.has(row.path))
    if (keepLocalLeftovers.length > 0) {
      for (const row of keepLocalLeftovers) {
        const target = resolve(root, row.path)
        if (!PathCompare.isInside(root, target)) throw new Error(`Keep-local path leaves worktree: ${row.path}`)
        await unlink(target).catch((error: unknown) => { if (ErrnoCode.of(error) !== 'ENOENT') throw error })
      }
    }
    const finalChanges = keepLocalLeftovers.length === 0 ? left : await this.svn.changes(root)
    if (!finalChanges.ok) throw new Error(finalChanges.detail)
    const excluded = (entry: string): boolean => this.svn.isBackupExcluded?.(entry) ?? false
    const otherSessions = SvnWorktreeRemoval.otherLiveSessionsOf(this.records, sessionId, root)
    const unpublished = SvnWorktreeRemoval.unpublishedOf(
      finalChanges.value.map((row) => ({ ...row, ignored: false })),
      [],
      excluded,
      otherSessions.map((other) => ({ sessionId: other.sessionId, paths: [] })),
    )
    if (unpublished.paths.length > 0 || unpublished.sessions.length > 0) {
      const at = this.now()
      await this.records.update(sessionId, (latest) => {
        const before = latest.worktreeLifecycle
        if (before === undefined) return null
        const next = {
          ...before,
          version: before.version + 1,
          phase: 'waiting' as const,
          wait: { kind: 'removal-blocked' as const, at, reason: WorktreeWords.unpublishedFilesText(unpublished.paths, unpublished.sessions) },
          ...before.execution === undefined ? {} : { execution: { ...before.execution, unpublished: { paths: unpublished.paths, sessions: unpublished.sessions, at } } },
        }
        return { ...latest, worktreeLifecycle: WaitHelperLink.relinkLifecycle(before, next, (id) => WaitHelperLink.isLive(this.records, id)) }
      })
      return null
    }
    const permit: WorktreeRemovalPermit = { kind: 'clean', provedAt: this.now(), allowed: paths }
    if (!await this.records.update(sessionId, (latest) => latest.worktreeLifecycle === undefined ? null : {
      ...latest, worktreeLifecycle: { ...latest.worktreeLifecycle, version: latest.worktreeLifecycle.version + 1,
        phase: 'finishing', step: 'stopping-worker', wait: undefined, removalPermit: permit,
        ...latest.worktreeLifecycle.execution === undefined ? {} : { execution: { ...latest.worktreeLifecycle.execution, unpublished: undefined } } },
    })) throw new Error('The clean removal permit could not be saved')
    return permit
  }
}
