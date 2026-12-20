import { createHash } from 'node:crypto'
import { basename, resolve, posix } from 'node:path'
import { SvnCommitMessageCheck } from '../../svn/svnCommitMessageCheck'
import { PathPresence } from '../../shared/pathPresence'
import { PathCompare } from '../../shared/pathCompare'
import { VersioningDraftIdentities, type VersioningDraftIdentity } from '../../versioning/versioningDraftIdentity'
import { CommitPrefix } from './commitPrefix'
import { SvnCommitGate } from '../../svn/svnCommitGate'
import type { SvnWorktreeManager } from '../../svn/svnWorktreeManager'
import { WorktreeWords } from '../view/worktreeWords'
import { SetupOutputs } from './setupOutputs'
import type { SessionRecordsStore, SvnActionConflictSet } from '../../sessionManager/worktreeSessionRecords'
import type { WorktreeDroppedDecision, WorktreeRepositoryReview, WorktreeReviewSnapshot } from '../worktreeState'
import type { FinishEnding } from '../worktreeExecution'
import type { WorktreeSvnCommands } from '../worktreeSvnCommands'

export interface ReviewRow { path: string; origin: 'worker' | 'setup'; checked: boolean }
export interface ReviewRepository { root: string; repositoryName: string; expectedPrefix: string; rows: ReviewRow[];
  message: string; source: WorktreeReviewSnapshot['source'] }
export type ReviewApproval = { ok: true; review: WorktreeReviewSnapshot } | { ok: false; code: 'review-stale'; detail: string; changed: string[] }
  | { ok: false; code: 'message-unchecked'; detail: string }

export class ReviewCandidates {
  private readonly deps: { records: SessionRecordsStore; svn: Pick<SvnWorktreeManager, 'changes' | 'commitHashes' | 'reviewRoots' | 'lowerBounds'>;
    proposalOf?: (sessionId: string, scopeRoot: string) => string | null;
    commands: Pick<WorktreeSvnCommands, 'lease' | 'verify' | 'accept'>
    now?: () => number }
  private readonly now: () => number

  constructor(deps: ReviewCandidates['deps']) {
    this.deps = deps
    this.now = deps.now ?? (() => Date.now())
  }

  async create(sessionId: string, message: string, source: WorktreeReviewSnapshot['source']): Promise<{ rows: ReviewRow[]; review: WorktreeReviewSnapshot }> {
    const root = this.deps.records.get(sessionId)?.worktree?.worktreePath
    if (root === undefined) throw new Error('Review requires a worktree')
    return this.deps.commands.lease.within(root, 'finish', async () => {
      await this.deps.commands.verify(root)
      const record = this.deps.records.get(sessionId)
      const state = record?.worktreeLifecycle
      if (state === undefined || record?.worktree?.worktreePath !== root) throw new Error('The review worktree changed')
      const changed = await this.deps.svn.changes(root)
      if (!changed.ok) throw new Error(changed.detail)
      const setupOutputs = await SetupOutputs.of(this.deps.svn, root, record, changed.value)
      const paths = changed.value.filter((row) => !SvnCommitGate.sidecarPattern.test(row.path) && !setupOutputs.has(row.path)).map((row) => row.path)
      const hashes = await this.deps.svn.commitHashes(root, paths, 'node')
      if (!hashes.ok) throw new Error(hashes.detail)
      const legacyPaths = paths.filter((path) => record.worktree?.setupBaseline?.hashes[path] !== undefined
        && !record.worktree.setupBaseline.hashes[path].startsWith('node:'))
      const legacy = legacyPaths.length === 0 ? { ok: true as const, value: {} as Record<string, string> }
        : await this.deps.svn.commitHashes(root, legacyPaths)
      if (!legacy.ok) throw new Error(legacy.detail)
      const rows: ReviewRow[] = paths.map((path) => {
        const baseline = state.checkBaseline?.[path] ?? record.worktree?.setupBaseline?.hashes[path]
        const setup = baseline !== undefined && baseline === (baseline.startsWith('node:') ? hashes.value[path] : legacy.value[path] ?? hashes.value[path])
        return { path, origin: setup ? 'setup' : 'worker', checked: true }
      })
      const deletions = [...new Set([...await PathPresence.missing(root, paths), ...changed.value.filter((row) => row.deleted).map((row) => row.path)])]
      const roots = await this.deps.svn.reviewRoots(root)
      if (!roots.ok) throw new Error(roots.detail)
      const bounds = await this.deps.svn.lowerBounds(roots.value)
      if (!bounds.ok) throw new Error(bounds.detail)
      const repositories = roots.value.map((candidate) => {
        const repository = bounds.value[candidate.own].repository
        const repositoryName = decodeURIComponent(posix.basename(repository.replace(/\/$/, '')))
        const prior = state.review?.repositories?.find((row) => row.repository === repository && PathCompare.comparable(row.root) === PathCompare.comparable(candidate.path))
        const priorMount = state.review?.repositories?.find((row) => PathCompare.comparable(row.root) === PathCompare.comparable(candidate.path))
        const changedRepository = priorMount !== undefined && priorMount.repository !== repository
        const proposal = changedRepository ? undefined : this.deps.proposalOf?.(sessionId, candidate.path)
        const initial = state.review?.repositories === undefined
        return { root: candidate.path, repository, repositoryName,
          expectedPrefix: CommitPrefix.of(candidate.own, bounds.value[candidate.own].base, record.worktree!.repositoryRoot, repositoryName),
          paths: paths.filter((path) => PathCompare.isInside(candidate.path, resolve(root, path))
            && !roots.value.some((other) => other.path !== candidate.path && PathCompare.isInside(candidate.path, other.path) && PathCompare.isInside(other.path, resolve(root, path)))),
          message: prior !== undefined && (prior.message.trim() || prior.source === 'person-local' || prior.source === 'person-remote') ? prior.message : proposal ?? (initial ? message : ''),
          source: prior !== undefined && (prior.message.trim() || prior.source === 'person-local' || prior.source === 'person-remote') ? prior.source : proposal ? 'agent-proposal' as const : initial ? source : 'unknown' as const, acknowledged: [] }
      }).filter((candidate) => candidate.paths.length > 0)
      const selection = rows.filter((row) => row.checked).map((row) => row.path)
      const droppedDecisions = ReviewCandidates.droppedDecisionsOf(state.syncConflictSet, paths)
      const changedBy = ReviewCandidates.changedByOf(state, paths)
      const identity = ReviewCandidates.identityOf(root, state, selection, hashes.value, roots.value, bounds.value)
      const review: WorktreeReviewSnapshot = { version: state.version + 1, selection, deletions,
        hashes: hashes.value, repositories, message, source, acknowledged: [], headMovedBy: state.facts.syncedAt?.headMovedBy ?? 0,
        identity,
        ...Object.keys(changedBy).length === 0 ? {} : { changedBy },
        ...droppedDecisions.length === 0 ? {} : { droppedDecisions },
        ...setupOutputs.size === 0 ? {} : { setupOutputs: [...setupOutputs].sort() } }
      // Every root, the unchanged ones too, so a label of a lone published repository still names its mount (UA1-J13-5).
      const mounts = roots.value.map((candidate) => ({ own: candidate.own, repository: bounds.value[candidate.own].repository }))
      await this.deps.commands.accept(root)
      if (!await this.deps.records.update(sessionId, (latest) => latest.worktreeLifecycle?.version !== state.version ? null : {
        ...latest, worktreeLifecycle: { ...latest.worktreeLifecycle, phase: 'finishing', step: 'reviewing', wait: undefined, version: review.version, review,
          ...latest.worktreeLifecycle.execution === undefined ? {} : { execution: { ...latest.worktreeLifecycle.execution, mounts } } },
      })) throw new Error('This review is outdated')
      return { rows, review }
    })
  }

  async approve(sessionId: string, press: Pick<WorktreeReviewSnapshot, 'selection' | 'message' | 'source' | 'acknowledged' | 'repositories'> & { reviewVersion: number; ending?: FinishEnding; identity?: VersioningDraftIdentity; approvedBy?: 'window' | 'cli' | 'peer' }): Promise<ReviewApproval> {
    const root = this.deps.records.get(sessionId)?.worktree?.worktreePath
    if (root === undefined) return ReviewCandidates.stale([])
    return this.deps.commands.lease.within(root, 'finish', async () => {
      const state = this.deps.records.get(sessionId)?.worktreeLifecycle
      if (state?.approvedAt !== undefined)
        return { ok: false, code: 'review-stale', detail: `already approved by ${state.approvedBy ?? 'another client'}`, changed: [] }
      if (state?.step !== 'reviewing' || state.version !== press.reviewVersion || state.review?.version !== press.reviewVersion)
        return ReviewCandidates.stale([])
      if (press.identity !== undefined && state.review.identity !== undefined
        && !VersioningDraftIdentities.same(press.identity, state.review.identity))
        return ReviewCandidates.stale([])
      const outputs = press.selection.filter((path) => state.review!.setupOutputs?.some((output) => path === output || path.startsWith(`${output}/`)))
      if (outputs.length > 0)
        return { ok: false, code: 'review-stale', changed: outputs, detail: `Finish leaves setup outputs the session never changed in the worktree: ${outputs.join(', ')}. `
          + `Uncheck them, or change them in the worktree and press ${WorktreeWords.recheckConst} to publish them.` }
      const reviewed = new Map(press.selection.map((path) => [path, ReviewCandidates.reviewedKeyOf(state.review!.hashes, path)]))
      const unknown = press.selection.filter((path) => reviewed.get(path) === undefined || !PathCompare.isInside(root, resolve(root, path)))
      if (unknown.length > 0) return ReviewCandidates.stale(unknown)
      const selectionSet = new Set(press.selection)
      const excluded = Object.keys(state.review.hashes).filter((path) => !selectionSet.has(path))
      if (excluded.length > 0)
        return { ok: false, code: 'review-stale', detail: `Finish publishes the whole tested change set. Include or settle these paths and prepare again: ${excluded.join(', ')}`, changed: excluded }
      const proposed = state.review.repositories?.map((repository) => {
        const supplied = press.repositories?.find((row) => PathCompare.comparable(row.root) === PathCompare.comparable(repository.root))
        return { ...repository, message: supplied?.message ?? press.message, source: supplied?.source ?? press.source,
          acknowledged: supplied?.acknowledged ?? press.acknowledged }
      })
      if (press.repositories !== undefined && (press.repositories.length !== proposed?.length
        || press.repositories.some((row) => !proposed?.some((other) => PathCompare.comparable(other.root) === PathCompare.comparable(row.root)))))
        return ReviewCandidates.stale([])
      // The check reads the text as its author wrote it: a prefix added first hid the chat line above it (UA1-J12-2).
      const selected = (repository: WorktreeRepositoryReview): boolean => {
        const repoPaths = new Set(repository.paths)
        return press.selection.some((path) => repoPaths.has(reviewed.get(path)!))
      }
      for (const repository of (proposed ?? []).filter(selected)) {
        const findings = SvnCommitMessageCheck.blocking(repository.message)
        if (findings.length > 0)
          return { ok: false, code: 'message-unchecked', detail: `${repository.repositoryName}: ${findings.map(SvnCommitMessageCheck.wordOf).join('; ')}` }
      }
      const repositories = proposed?.map((repository) => repository.source === 'person-local' || repository.source === 'person-remote' ? repository
        : { ...repository, message: SvnCommitMessageCheck.withPrefix(repository.message, repository.expectedPrefix) })
      for (const repository of (repositories ?? []).filter(selected))
        if (repository.source !== 'person-local' && repository.source !== 'person-remote' && !repository.message.startsWith(repository.expectedPrefix))
          return { ok: false, code: 'message-unchecked', detail: `${repository.repositoryName}: message must start with ${repository.expectedPrefix}` }
      await this.deps.commands.verify(root)
      const keys = [...new Set(reviewed.values())] as string[]
      const hashes = await this.deps.svn.commitHashes(root, [...new Set([...press.selection, ...keys])], 'node')
      if (!hashes.ok) throw new Error(hashes.detail)
      const changed = keys.filter((key) => hashes.value[key] !== state.review!.hashes[key])
      const version = state.version + 1
      const { reviewVersion: _reviewVersion, ending, identity: _identity, approvedBy, ...approval } = press
      const review = { ...state.review, ...approval, repositories, version, hashes: { ...state.review.hashes, ...hashes.value } }
      const effectiveEnding = ending ?? state.execution?.ending
      const savedEnding = press.selection.length > 0 && effectiveEnding !== undefined && effectiveEnding !== 'remove' ? effectiveEnding : undefined
      // One compare-and-set record write persists approvedAt and approvedBy together (WS-CON-03, D24).
      if (!await this.deps.records.update(sessionId, (record) => record.worktreeLifecycle?.version !== state.version ? null : {
        ...record, worktreeLifecycle: { ...record.worktreeLifecycle, version, review,
          // Saved with the approval it belongs to: a restart between the two must never lose the chosen ending.
          ...record.worktreeLifecycle.execution === undefined ? {} : { execution: { ...record.worktreeLifecycle.execution,
            ending: savedEnding } },
          // An empty selection publishes nothing, so it needs no prepared assembly and goes to its disposition.
          step: changed.length > 0 ? 'reviewing' : press.selection.length === 0 ? 'disposing' : 'awaiting-idle',
          approvedAt: changed.length > 0 ? undefined : this.now(),
          ...changed.length > 0 || approvedBy === undefined ? {} : { approvedBy } },
      })) {
        const latest = this.deps.records.get(sessionId)?.worktreeLifecycle
        if (latest?.approvedAt !== undefined)
          return { ok: false, code: 'review-stale', detail: `already approved by ${latest.approvedBy ?? 'another client'}`, changed: [] }
        return ReviewCandidates.stale([])
      }
      return changed.length > 0 ? ReviewCandidates.stale(changed) : { ok: true, review }
    })
  }

  /**
   * The reviewed entry a selected path belongs to: its own, or the unversioned directory svn listed
   * whole, whose files the review dialog offers one by one. The directory's hash covers those files.
   */
  private static reviewedKeyOf(hashes: Record<string, string>, path: string): string | undefined {
    if (Object.hasOwn(hashes, path)) return path
    return Object.keys(hashes).filter((key) => key !== '.' && path.startsWith(`${key}/`)).sort((a, b) => b.length - a.length)[0]
  }

  /** Computes the Finish review draft identity (D15, V25): SHA-256 over canonical sorted selection and hashes. */
  private static identityOf(
    root: string,
    state: { actionId: string | null; version: number; facts: { syncedAt?: { revision: number } } },
    selection: readonly string[],
    hashes: Readonly<Record<string, string>>,
    roots: readonly { own: string }[],
    bounds: Readonly<Record<string, { repository: string; rootBase: number }>>,
  ): VersioningDraftIdentity {
    const sortedSelection = [...selection].sort()
    const sortedHashes = Object.entries(hashes).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    const fingerprint = createHash('sha256')
      .update(JSON.stringify({ selection: sortedSelection, hashes: sortedHashes }))
      .digest('hex')
    const base = state.facts.syncedAt?.revision ?? bounds['']?.rootBase ?? 0
    const repositories = roots
      .map((candidate) => ({ mount: candidate.own, repository: bounds[candidate.own].repository }))
      .sort((a, b) => a.mount < b.mount ? -1 : a.mount > b.mount ? 1 : 0)
    return {
      worktree: basename(root) || root,
      attempt: state.actionId ?? String(state.version + 1),
      base,
      fingerprint,
      repositories,
    }
  }

  /**
   * Conflict entries settled by an agent (merger or worker) that dropped local work (take-incoming
   * or left no change in `paths`), retained on the review so the person sees and may Override them (WS-CNF-02, #108).
   */
  static droppedDecisionsOf(set: SvnActionConflictSet | undefined, paths: readonly string[]): WorktreeDroppedDecision[] {
    if (set === undefined) return []
    return set.entries.flatMap((entry) => {
      if (entry.state !== 'settled' || (entry.by !== 'merger' && entry.by !== 'agent')) return []
      if (entry.settledWith !== 'take-incoming' && paths.includes(entry.path)) return []
      return [{
        path: entry.path,
        kind: entry.kind,
        by: entry.by,
        ...entry.settledWith === undefined ? {} : { settledWith: entry.settledWith },
        ...entry.saved === undefined ? {} : { saved: entry.saved },
      }]
    })
  }

  /** Attributes review paths touched by a conflict merger or `Fix with helper` (WS-CHK-06, V12). */
  static changedByOf(state: { execution?: { helperChanged?: readonly string[] }; syncConflictSet?: SvnActionConflictSet }, paths: readonly string[]): Record<string, 'helper' | 'merger'> {
    const allowed = new Set(paths)
    const result: Record<string, 'helper' | 'merger'> = {}
    for (const entry of state.syncConflictSet?.entries ?? [])
      if (entry.state === 'settled' && entry.by === 'merger' && allowed.has(entry.path)) result[entry.path] = 'merger'
    for (const path of state.execution?.helperChanged ?? [])
      if (allowed.has(path)) result[path] = 'helper'
    return result
  }

  private static stale(changed: string[]): ReviewApproval {
    return { ok: false, code: 'review-stale', detail: `This review is outdated${changed.length > 0 ? `; changed: ${changed.join(', ')}` : ''}`, changed }
  }
}
