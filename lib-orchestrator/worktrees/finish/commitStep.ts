import type { TerminalInputControl } from '../../sessionManager/worktreeSessionRuntime'
import { FinishProjection } from './finishProjection'
import { PreparationStep } from './preparationStep'
import { WaitHelperLink } from './waitHelperLink'
import { createHash } from 'node:crypto'
import { basename, relative, resolve } from 'node:path'
import { PathCompare } from '../../shared/pathCompare'
import { WorktreePublication } from '../worktreePublication'
import { WorktreeTransitions } from '../worktreeTransitions'
import type { SvnWorktreeManager } from '../../svn/svnWorktreeManager'
import type { SessionRecordSvnAction } from '../../sessionManager/worktreeSessionRecords'
import type { SessionRecordsStore } from '../../sessionManager/worktreeSessionRecords'
import type { ScriptLogStore } from '../../sessionManager/worktreeSessionScripts'
import type { WorktreeResultsStore } from '../results/worktreeResultsStore'
import type { SvnStepRunner, SvnStepResult } from '../svnStepRunner'
import type { SvnStepJournalEntry } from '../worktreeState'

/** `candidates`: the revisions that may hold the commit, for a person to inspect; none of them is proven ours. */
export type CommitRecovery = { kind: 'landed'; revision: number } | { kind: 'not-landed' } | { kind: 'ambiguous'; reason: string; candidates: number[] }
export type CommitPublication = { kind: 'waiting' | 'review' | 'syncing' | 'repository-busy' }
  | { kind: 'stopped'; runId: string }
  | { kind: 'completed'; result: SvnStepResult }

export interface CommitStepDeps {
  perf?: import('../../perfMonitor/perfSpans').PerfSpans
  records: SessionRecordsStore
  results?: Pick<WorktreeResultsStore, 'put'> & Partial<Pick<WorktreeResultsStore, 'list'>>
  runner: Pick<SvnStepRunner, 'run'>
  svn: Pick<SvnWorktreeManager, 'prepareCommit' | 'logSince'>
  logs: Pick<ScriptLogStore, 'writeCommitFiles'>
  now: () => number
  changed?: () => void
}

export class CommitStep {
  /** Let the person decide via `Keep waiting` / `Stop publish` (D20) instead of CommandInvoker's 10-min auto-kill. */
  private static readonly commitTimeoutMillisecondsConst = 24 * 60 * 60_000
  private readonly deps: CommitStepDeps
  private readonly activeCommits = new Map<string, { controller: AbortController; stopped: boolean }>()
  private readonly stoppedRuns = new Set<string>()

  constructor(deps: CommitStepDeps) {
    this.deps = deps
  }

  /** Kills the in-flight `svn commit` child tree so PublicationStep reconciles against the server (D20, NF10). */
  stopCommit(sessionId: string): boolean {
    const active = this.activeCommits.get(sessionId)
    if (active === undefined) return false
    active.stopped = true
    active.controller.abort()
    return true
  }

  static messageHash(message: string): string {
    return createHash('sha256').update(message.replace(/\r\n/g, '\n')).digest('hex')
  }

  async publish(sessionId: string, action: SessionRecordSvnAction, control: {
    commands: Pick<import('../worktreeSvnCommands').WorktreeSvnCommands, 'lease' | 'verify'>
    svn: Pick<SvnWorktreeManager, 'commitHashes' | 'unprepareCommit' | 'assembly'>
    busyReason: (sessionId: string) => string | null
    reading: (sessionId: string) => Promise<void>
    terminals: TerminalInputControl
    consumeFreshAssembly?: (sessionId: string, approvedAt: number) => boolean
  }): Promise<CommitPublication> {
    return control.commands.lease.within(action.root, 'commit', async () => {
      const record = this.deps.records.get(sessionId)
      const state = record?.worktreeLifecycle
      const stored = record === null ? undefined : FinishProjection.action(record)
      if (state?.review === undefined || state.approvedAt === undefined || state.preparation?.checkedAt === undefined || stored?.actionId !== action.actionId)
        return { kind: 'review' }
      if (state.phase !== 'finishing' || state.step !== 'awaiting-idle' && state.step !== 'committing') return { kind: 'review' }
      const approved = state.review
      const root = action.roots?.[action.rootCursor]
      const storedRoot = stored!.roots?.[stored!.rootCursor]
      if (root === undefined || storedRoot === undefined || record?.worktree === undefined
        || PathCompare.comparable(action.root) !== PathCompare.comparable(record.worktree.worktreePath)
        || !PathCompare.isInside(action.root, root.path) || JSON.stringify(root) !== JSON.stringify(storedRoot)) return { kind: 'review' }
      const selected = approved.selection.map((path) => resolve(action.root, path))
      const selectedComparable = new Set(selected.map(PathCompare.comparable))
      const same = (left: readonly string[], right: readonly string[]): boolean => {
        if (left.length !== right.length) return false
        const rightSet = right === selected ? selectedComparable : new Set(right.map(PathCompare.comparable))
        return left.every((path) => rightSet.has(PathCompare.comparable(path)))
      }
      const rootSelection = selected.filter((path) => PathCompare.isInside(root.path, path)
        && !action.roots!.some((other) => other.path !== root.path && PathCompare.isInside(root.path, other.path) && PathCompare.isInside(other.path, path)))
      if (!same(root.selection ?? [], rootSelection)) return { kind: 'review' }
      if (action.commit === undefined || !same(action.commit.selection, selected) || action.commit.message !== approved.message
        || (action.commit.messageSource ?? 'unknown') !== approved.source
        || JSON.stringify([...(action.commit.acknowledgedFindings ?? [])].sort()) !== JSON.stringify([...approved.acknowledged].sort())
        || selected.some((_path, index) => action.commit!.hashes[approved.selection[index]] !== approved.hashes[approved.selection[index]])
        || action.roots?.[action.rootCursor]?.selection?.some((path) => !selectedComparable.has(PathCompare.comparable(path)))
        || JSON.stringify(stored!.commit) !== JSON.stringify(action.commit) || stored!.rootCursor !== action.rootCursor)
        return { kind: 'review' }
      const stepId = `${action.actionId}-commit-${root.own || '.'}`
      if (state.journal.some((entry) => entry.stepId === stepId && entry.attempt === state.outOfDate + 1
        && entry.recovered !== 'not-landed' && entry.outcome !== 'out-of-date'
        && !state.verified?.some((receipt) => receipt.revision === entry.revision && PathCompare.comparable(receipt.root) === PathCompare.comparable(root.path)))) return { kind: 'review' }
      // Only the person's confirmation of this very approval publishes under a busy worker; a flag
      // carried from an earlier press does not.
      const inhibit = await control.terminals.inhibit(sessionId)
      try {
        await control.reading(sessionId)
        const pending = await control.terminals.pendingInput(sessionId)
        const busy = pending > 0 ? 'input typed for the worker has not reached it yet' : control.busyReason(sessionId)
        if (busy !== null && state.busyConfirmedFor !== state.approvedAt) {
          // A wait for a busy worker invalidates any immediate press-time assembly proof so resume re-scans.
          control.consumeFreshAssembly?.(sessionId, state.approvedAt)
          await this.publicationState(sessionId, (state) => ({ ...state, phase: 'finishing', step: 'awaiting-idle',
            awaitingIdleAt: state.awaitingIdleAt ?? this.deps.now(), awaitingIdleReason: busy }), state.version)
          return { kind: 'waiting' }
        }

        await control.commands.verify(action.root)
        const hashes = await control.svn.commitHashes(action.root, state.review.selection, 'node')
        if (!hashes.ok) throw new Error(hashes.detail)
        const changed = state.review.selection.filter((path) => hashes.value[path] !== state.review!.hashes[path])
        if (changed.length > 0) {
          await this.publicationState(sessionId, (latest) => ({ ...latest, phase: 'waiting', step: 'reviewing', approvedAt: undefined,
            preparation: undefined, checks: undefined, wait: { kind: 'review', reason: 'The reviewed files changed; prepare and verify again', at: this.deps.now() },
            review: { ...state.review!, version: latest.version + 1, hashes: { ...state.review!.hashes, ...hashes.value } } }), state.version)
          return { kind: 'review' }
        }
        if (!await this.deps.records.update(sessionId, (latest) => latest.worktreeLifecycle?.version !== state.version
          || latest.worktreeLifecycle.approvedAt !== state.approvedAt || FinishProjection.action(latest)?.actionId !== action.actionId ? null : {
            ...latest, worktreeLifecycle: { ...latest.worktreeLifecycle, version: state.version + 1, phase: 'finishing', step: 'committing', wait: undefined,
              awaitingIdleAt: undefined, awaitingIdleReason: undefined },
          })) return { kind: 'review' }
        let preparedHashes: Record<string, string> | undefined
        let incoming: string[] = []
        let incomingOnly = false
        const skipAssembly = state.awaitingIdleAt === undefined && state.outOfDate === 0 && action.rootCursor === 0
          && control.consumeFreshAssembly?.(sessionId, state.approvedAt) === true
        const result = await this.run(sessionId, { ...action, rounds: { ...action.rounds, outOfDate: state.outOfDate } }, async () => {
          if (!skipAssembly) {
            const assembly = await control.svn.assembly(action.root, true)
            if (!assembly.ok) throw new Error(assembly.detail)
            const assemblyChanged = assembly.value.content !== state.preparation!.content || assembly.value.metadata !== state.preparation!.metadata
            // Incoming changes that do not matter under D6 reach the main copy through its UPDATE.
            const incomingMatters = assembly.value.incoming.length > 0 && PreparationStep.incomingMatters(assembly.value.incoming, Object.keys(approved.hashes),
              (state.execution?.checks.length ?? 0) > 0, PreparationStep.membersOf(action.root))
            if (assemblyChanged || incomingMatters) {
              preparedHashes = approved.hashes
              incoming = incomingMatters ? assembly.value.incoming : []
              incomingOnly = !assemblyChanged && incomingMatters
              return 'The tested assembly or repository changed; prepare and verify again before publication'
            }
          }
          const hashes = await control.svn.commitHashes(action.root, approved.selection, 'node')
          if (!hashes.ok) throw new Error(hashes.detail)
          const changed = approved.selection.filter((path) => hashes.value[path] !== approved.hashes[path])
          if (changed.length === 0) return
          preparedHashes = hashes.value
          return `Commit preparation changed the reviewed content or properties: ${changed.join(', ')}. Review the prepared changes before publication.`
        })
        await this.clearCommitLimit(sessionId)
        if (this.stoppedRuns.delete(result.runId))
          return { kind: 'stopped', runId: result.runId }
        if (preparedHashes !== undefined && !incomingOnly) {
          await this.publicationState(sessionId, (latest) => ({ ...latest, phase: 'waiting', step: 'reviewing', approvedAt: undefined, rebase: undefined, checks: undefined,
            preparation: undefined, wait: { kind: 'review', reason: 'The tested assembly changed; prepare and verify again', at: this.deps.now() },
            publishRows: WorktreePublication.updatePublishRow(latest.publishRows, root.path, (row) => ({ ...row, state: 'pending', failure: undefined })),
            ...incoming.length === 0 ? {} : { knownIncoming: { paths: incoming, at: this.deps.now() } },
            review: { ...approved, version: latest.version + 1, hashes: { ...approved.hashes, ...preparedHashes } },
            journal: latest.journal.map((entry) => entry.runId === result.runId ? { ...entry, recovered: 'not-landed' as const } : entry) }))
          return { kind: 'review' }
        }
        if (incomingOnly || (!result.ok && result.failure === 'out-of-date')) {
          const history = await this.deps.svn.logSince(root.path, root.bounds?.since ?? 0)
          if (!history.ok) throw new Error(history.detail)
          const incomingRevisions = history.value.map(({ revision, author }) => ({ revision, author }))
          const repoName = root.own !== '' ? root.own : (root.bounds?.repository ? basename(root.bounds.repository) : undefined)
          let outcomeKind: 'syncing' | 'repository-busy' = 'repository-busy'
          await this.publicationState(sessionId, (latest) => {
            const journal = incomingOnly
              ? latest.journal.map((entry) => entry.runId === result.runId ? { ...entry, outcome: 'out-of-date' as const, recovered: 'not-landed' as const } : entry)
              : latest.journal
            const candidate = { ...latest, phase: 'finishing' as const, step: 'committing' as const, wait: undefined }
            const transition = WorktreeTransitions.next(candidate, { kind: 'out-of-date', at: this.deps.now() }, 'jamat')
            if (!transition.ok) throw new Error(transition.refusal)
            const next = transition.state
            const resetExecution = latest.execution === undefined ? undefined : {
              ...latest.execution,
              runId: undefined,
              verdict: undefined,
              checkCursor: 0,
              checkBefore: undefined,
              preparationRound: 0,
              syncTargetRevision: undefined,
            }
            if (next.phase === 'finishing') {
              outcomeKind = 'syncing'
              return {
                ...next,
                stoppedFailure: undefined,
                incoming: incomingRevisions,
                rebase: next.rebase === undefined ? undefined : { ...next.rebase, ...repoName === undefined ? {} : { repository: repoName } },
                publishRows: WorktreePublication.updatePublishRow(latest.publishRows, root.path, (row) => ({ ...row, state: 'pending', failure: undefined })),
                execution: resetExecution,
                journal,
              }
            }
            outcomeKind = 'repository-busy'
            const hasPartial = (latest.execution?.evidence.length ?? 0) > 0
            return {
              ...next,
              stoppedFailure: undefined,
              incoming: incomingRevisions,
              publishRows: WorktreePublication.updatePublishRow(latest.publishRows, root.path, (row) => ({
                ...row,
                state: 'failed',
                failure: { class: 'out-of-date', operation: 'commit', detail: next.wait!.reason, ...root.bounds?.repository ? { repository: root.bounds.repository } : {} },
              })),
              wait: hasPartial
                ? { kind: 'partially-landed', at: next.wait!.at, reason: next.wait!.reason }
                : next.wait,
              execution: resetExecution,
              journal,
            }
          })
          return { kind: outcomeKind }
        }
        if (result.ok) await this.publicationState(sessionId, (state) => ({ ...state, phase: 'finishing', step: 'verifying', wait: undefined }))
        return { kind: 'completed', result }
      } finally { inhibit.release() }
    })
  }

  private async publicationState(sessionId: string, update: (state: import('../worktreeState').WorktreeLifecycle) => import('../worktreeState').WorktreeLifecycle, expectedVersion?: number): Promise<void> {
    const saved = await this.deps.records.update(sessionId, (record) => {
      const before = record.worktreeLifecycle
      if (before === undefined || expectedVersion !== undefined && before.version !== expectedVersion) return null
      const next = WaitHelperLink.relinkLifecycle(before, update(before), (id) => WaitHelperLink.isLive(this.deps.records, id))
      return { ...record, worktreeLifecycle: { ...next, version: before.version + 1 } }
    })
    if (!saved && expectedVersion === undefined) throw new Error('The commit publication state could not be saved')
  }

  async run(sessionId: string, action: SessionRecordSvnAction, checkPrepared?: () => Promise<void | string>): Promise<SvnStepResult> {
    const work = () => this.execute(sessionId, action, checkPrepared)
    return this.deps.perf ? this.deps.perf.operation('finish.commit', work) : work()
  }

  private async execute(sessionId: string, action: SessionRecordSvnAction, checkPrepared?: () => Promise<void | string>): Promise<SvnStepResult> {
    const root = action.roots?.[action.rootCursor]
    const commit = action.commit
    if (root?.bounds === undefined || commit === undefined) throw new Error('Commit needs the approved selection and repository bound')
    const relativePaths = (paths: readonly string[]) => paths.map((path) => relative(root.path, path).replace(/\\/g, '/') || '.')
    const repositoryPaths = (paths: readonly string[]) => relativePaths(paths).map((path) => CommitStep.repositoryPath(path === '.' ? root.bounds!.base : `${root.bounds!.base}/${path}`))
    const approved = this.deps.records.get(sessionId)?.worktreeLifecycle?.review
    const message = approved?.repositories?.find((row) => PathCompare.comparable(row.root) === PathCompare.comparable(root.path))?.message ?? commit.message
    const files = await this.deps.logs.writeCommitFiles(sessionId, action.actionId, relativePaths(root.selection ?? []), message)
    if (!files.ok) throw new Error(files.detail)
    const stepId = `${action.actionId}-commit-${root.own || '.'}`
    const attempt = Math.max(action.rounds.outOfDate, ...this.deps.records.get(sessionId)?.worktreeLifecycle?.journal
      .filter((entry) => entry.stepId === stepId).map((entry) => entry.attempt) ?? []) + 1
    const active = { controller: new AbortController(), stopped: false }
    this.activeCommits.set(sessionId, active)
    try {
      const result = await this.deps.runner.run(sessionId, 'commit', root.path,
        ['commit', '--encoding', 'UTF-8', '--targets', files.targetsFile, '-F', files.messageFile, '--depth', 'empty'],
        { stepId, attempt,
          baseRevision: root.bounds.since, paths: repositoryPaths(root.selection ?? []), messageHash: CommitStep.messageHash(message), message, preparedAdds: [] },
        { signal: active.controller.signal,
          timeoutMs: CommitStep.commitTimeoutMillisecondsConst,
          beforeRun: async (runId) => {
            if (!await this.deps.records.update(sessionId, (record) => {
              const state = record.worktreeLifecycle
              if (state === undefined || FinishProjection.action(record)?.actionId !== action.actionId) return null
              const publication = { ...commit, preparedAdds: [], files: { targetsFile: files.targetsFile, messageFile: files.messageFile } }
              return { ...record, ...(state.execution === undefined ? { svnAction: { ...record.svnAction!, commit: publication } } : {}),
                worktreeLifecycle: { ...state, version: state.version + 1,
                  publishRows: WorktreePublication.updatePublishRow(state.publishRows, root.path, (row) => ({ ...row, state: 'unknown', failure: undefined })),
                  ...(state.execution === undefined ? {} : {
                    execution: { ...state.execution, commit: undefined, limit: { role: 'commit', runId, startedAt: this.deps.now() } },
                  }) } }
            })) throw new Error('Commit intent could not be recorded')
            this.deps.changed?.()
            return checkPrepared?.()
          } })
      if (active.stopped) this.stoppedRuns.add(result.runId)
      return result
    } finally {
      if (this.activeCommits.get(sessionId) === active) this.activeCommits.delete(sessionId)
    }
  }

  private async clearCommitLimit(sessionId: string): Promise<void> {
    await this.deps.records.update(sessionId, (record) => {
      const state = record.worktreeLifecycle
      if (state?.execution?.limit?.role !== 'commit') return null
      return {
        ...record,
        worktreeLifecycle: {
          ...state,
          version: state.version + 1,
          execution: { ...state.execution, limit: undefined },
        },
      }
    })
  }

  async recover(entry: SvnStepJournalEntry, root: string, repository?: string): Promise<CommitRecovery> {
    if (entry.baseRevision === undefined || entry.paths === undefined || entry.paths.length === 0 || entry.messageHash === undefined)
      return { kind: 'ambiguous', reason: 'The interrupted commit has incomplete repository evidence', candidates: [] }
    const history = await this.deps.svn.logSince(root, entry.baseRevision)
    if (!history.ok) throw new Error(history.detail)
    const claimed = this.claimedRevisions(entry, root, repository)
    const candidates = history.value.filter((row) => !claimed.has(row.revision)
      && row.revision > entry.baseRevision! && CommitStep.messageHash(row.message) === entry.messageHash
      && (entry.revision === undefined || entry.revision === row.revision)
      && (entry.author === undefined || entry.author === row.author)
      && entry.paths!.some((path) => row.paths.some((other) => CommitStep.repositoryPath(path) === CommitStep.repositoryPath(other))))
    const matches = candidates.filter((row) => CommitStep.samePaths(entry.paths!, row.paths))
    if (matches.length === 0) return candidates.length > 0 || entry.revision !== undefined
      ? { kind: 'ambiguous', reason: 'Repository evidence does not exactly match the interrupted commit; inspect it before retrying', candidates: candidates.map((row) => row.revision) }
      : { kind: 'not-landed' }
    if (matches.length > 1) return { kind: 'ambiguous', reason: 'Several repository revisions match the interrupted commit', candidates: matches.map((row) => row.revision) }
    const hit = matches[0]
    const competing = this.deps.records.list().some((record) => {
      const journal = record.worktreeLifecycle?.journal ?? []
      const sameAction = journal.some((other) => other.runId === entry.runId)
      return journal.some((other) =>
      other.kind === 'commit' && other.runId !== entry.runId && other.recovered !== 'not-landed'
      && (other.revision === undefined || other.revision === hit.revision)
      && !(sameAction && other.stepId === entry.stepId && other.attempt < entry.attempt) && other.messageHash === entry.messageHash
      && other.paths !== undefined && other.baseRevision !== undefined && other.baseRevision < hit.revision
      && CommitStep.samePaths(other.paths, hit.paths)
      && (other.author === undefined || other.author === hit.author))
    })
    if (competing) return { kind: 'ambiguous', reason: 'Another worktree commit matches this revision; inspect the repository before continuing', candidates: [hit.revision] }
    return { kind: 'landed', revision: hit.revision }
  }

  /**
   * Revisions already held as proven receipts by earlier actions on the same repository, excluded from
   * uncertain-commit candidates so an earlier commit with equal message and paths never causes ambiguity (WS-PUB-03, #62).
   */
  private claimedRevisions(entry: SvnStepJournalEntry, root: string, repository?: string): Set<number> {
    const records = this.deps.records.list()
    const ownRecord = records.find((record) => record.worktreeLifecycle?.journal.some((row) => row.runId === entry.runId))
    const ownActionId = ownRecord?.worktreeLifecycle?.actionId ?? null
    const repo = repository
      ?? ownRecord?.worktreeLifecycle?.execution?.roots?.find((r) => PathCompare.comparable(r.path) === PathCompare.comparable(root))?.bounds?.repository
      ?? ownRecord?.svnAction?.roots?.find((r) => PathCompare.comparable(r.path) === PathCompare.comparable(root))?.bounds?.repository
    const repoOfScope = (record: (typeof records)[number], scopeRoot: string): string | undefined => {
      const comparable = PathCompare.comparable(scopeRoot)
      const fromRoots = [...record.worktreeLifecycle?.execution?.roots ?? [], ...record.svnAction?.roots ?? []]
        .find((r) => PathCompare.comparable(r.path) === comparable)?.bounds?.repository
      if (fromRoots !== undefined) return fromRoots
      const fromProofs = [...record.worktreeLifecycle?.verified ?? [], ...record.worktreeLifecycle?.publication?.proofs ?? []]
        .find((p) => PathCompare.comparable(p.root) === comparable)?.repository
      if (fromProofs !== undefined) return fromProofs
      if (record.worktree !== undefined && PathCompare.comparable(record.worktree.worktreePath) === comparable)
        return record.worktree.branch
      return undefined
    }
    const matchesRepo = (record: (typeof records)[number], scopeRoot: string): boolean => {
      if (PathCompare.comparable(scopeRoot) === PathCompare.comparable(root)) return true
      if (repo === undefined) return false
      const scopeRepo = repoOfScope(record, scopeRoot)
      return scopeRepo !== undefined && (scopeRepo === repo || scopeRepo.startsWith(`${repo}/`))
    }
    const claimed = new Set<number>()
    for (const record of records) {
      const isOwn = ownRecord !== undefined && record.sessionId === ownRecord.sessionId
      const journal = record.worktreeLifecycle?.journal ?? []
      for (const other of journal) {
        if (other.kind !== 'commit' || other.runId === entry.runId || other.revision === undefined || other.outcome !== 'ok') continue
        if (other.cwd !== undefined ? matchesRepo(record, other.cwd) : isOwn) claimed.add(other.revision)
      }
      if (!isOwn) {
        const labelled = [
          ...record.worktreeLifecycle?.execution?.evidence ?? [],
          ...record.worktreeLifecycle?.publication?.revisions ?? [],
          ...record.worktreeLifecycle?.publication?.verified ?? [],
          ...record.worktreeOutcome?.labelled ?? [],
        ]
        for (const row of labelled) {
          if (row.label !== 'receipt') continue
          if (repo !== undefined && row.repository !== repo) continue
          claimed.add(row.revision)
        }
      }
      for (const proof of [...record.worktreeLifecycle?.verified ?? [], ...record.worktreeLifecycle?.publication?.proofs ?? []]) {
        const sameRepo = repo === undefined
          ? PathCompare.comparable(proof.root) === PathCompare.comparable(root)
          : proof.repository === repo || (proof.repository === undefined && matchesRepo(record, proof.root))
        if (!sameRepo) continue
        if (!isOwn || (entry.revision !== proof.revision && proof.at < entry.startedAt)) claimed.add(proof.revision)
      }
      for (const receipt of record.commitReceipts ?? []) {
        if (receipt.revision === null) continue
        if (!matchesRepo(record, receipt.scopeRoot)) continue
        if (!isOwn) { claimed.add(receipt.revision); continue }
        const ownedByOtherJournal = journal.some((other) => other.runId !== entry.runId && other.revision === receipt.revision)
        if (receipt.at < entry.startedAt || ownedByOtherJournal) claimed.add(receipt.revision)
      }
    }
    for (const result of this.deps.results?.list?.({}) ?? []) {
      if (ownActionId !== null && result.actionId === ownActionId) continue
      for (const row of result.revisions) {
        if (row.label !== 'receipt') continue
        const sameRepo = repo === undefined
          ? PathCompare.comparable(result.worktreePath) === PathCompare.comparable(root)
          : row.repository === repo
        if (sameRepo) claimed.add(row.revision)
      }
    }
    if (entry.revision !== undefined) claimed.delete(entry.revision)
    return claimed
  }

  private static repositoryPath(path: string): string { return `/${path.split('/').filter((part) => part !== '' && part !== '.').join('/')}` }

  private static samePaths(left: readonly string[], right: readonly string[]): boolean {
    const first = new Set(left.map(CommitStep.repositoryPath))
    const second = new Set(right.map(CommitStep.repositoryPath))
    return first.size === second.size && [...first].every((path) => second.has(path))
  }

  async receipt(sessionId: string, scopeRoot: string, revision: number, paths: string[]): Promise<boolean> {
    return this.deps.records.update(sessionId, (record) => ({ ...record, commitReceipts: [
      ...(record.commitReceipts ?? []).filter((receipt) => receipt.revision !== revision || PathCompare.comparable(receipt.scopeRoot) !== PathCompare.comparable(scopeRoot)),
      { scopeRoot, revision, paths, at: this.deps.now() },
    ].slice(-50) }))
  }
}
