import { join, relative, resolve } from 'node:path'
import type { SvnFinishWorktreeResult, SvnLabelledRevision, WorktreeHolderInfo, WorktreeHolderTarget, WorktreeResultCommitMessage, WorktreeResultKind } from '../../sessionManager/sessionManagerApi.types'
import { SvnConflictWords } from '../conflicts/svnConflictWords'
import { SvnWorktreeRemoval } from '../removal/svnWorktreeRemoval'
import { SvnWorktreeEvidence } from '../../svn/svnWorktreeEvidence'
import { WorktreeResultsStore } from '../results/worktreeResultsStore'
import { LandedRows } from '../landing/landedRows'
import { SvnRevisionLabels } from './svnRevisionLabels'
import type { FinishDriverDeps } from './finishDriver.types'
import type { FinishState } from './finishState'
import type { SessionRecord } from '../../sessionManager/worktreeSessionRecords'
import { SessionWorkingDirectory } from '../../sessionManager/sessionWorkingDirectory'
import { PathCompare } from '../../shared/pathCompare'
import { WorktreePublication } from '../worktreePublication'
import type { FinishEnding } from '../worktreeExecution'
import type { WorktreeLifecycle } from '../worktreeState'

export class FinishCompletion {
  private readonly deps: Pick<FinishDriverDeps, 'changed' | 'ended' | 'landedDue' | 'now' | 'proposalsSpent' | 'records' | 'removal' | 'results' | 'steps' | 'stop' | 'stopRun' | 'awaitEnded' | 'svn'>
  private readonly state: Pick<FinishState, 'write' | 'wait'>
  private readonly endings = new Map<string, SvnFinishWorktreeResult>()
  private readonly pendingStopHolders = new Map<string, readonly WorktreeHolderTarget[]>()
  private readonly stopHelper: (record: SessionRecord) => Promise<void>
  private readonly whileStoppingHelpers: <T>(sessionId: string, run: () => Promise<T>) => Promise<T>

  constructor(deps: FinishCompletion['deps'], state: FinishCompletion['state'], stopHelper: FinishCompletion['stopHelper'],
    whileStoppingHelpers: FinishCompletion['whileStoppingHelpers'] = (_sessionId, run) => run()) {
    this.deps = deps
    this.state = state
    this.stopHelper = stopHelper
    this.whileStoppingHelpers = whileStoppingHelpers
  }

  async stop(sessionId: string): Promise<boolean> {
    await this.stopHelper(this.deps.records.get(sessionId)!)
    const record = this.deps.records.get(sessionId)!
    const root = record.worktree?.worktreePath
    for (const run of this.deps.records.list()) {
      if (root === undefined || run.scriptOf?.sessionId !== sessionId || run.scriptOf.phase !== 'inner'
        || (run.life !== 'live' && run.life !== 'starting')
        || !PathCompare.isInside(root, SessionWorkingDirectory.ofRecord(run))) continue
      if (!await this.deps.stopRun(run.sessionId)) {
        await this.state.wait(sessionId, 'removal-blocked', `Publication is retained. Stop the worktree run ${run.title} (${run.sessionId}) before cleanup.`)
        return false
      }
      if (!await this.deps.awaitEnded(run.sessionId)) {
        await this.state.wait(sessionId, 'removal-blocked', `Publication is retained. The worktree run ${run.title} (${run.sessionId}) has not exited yet.`)
        return false
      }
    }
    if (!await this.stopHelpers(sessionId)) return false
    if (record.life === 'live' || record.life === 'starting') {
      const stopped = await this.deps.stop(sessionId)
      // The Host refuses a stop whose owned children survive and names them; the worktree stays for them.
      if (!stopped.ok) { await this.state.wait(sessionId, 'removal-blocked', `The worker did not stop, so the worktree stays: ${stopped.detail}`); return false }
    }
    if (!await this.deps.awaitEnded(sessionId)) { await this.state.wait(sessionId, 'removal-blocked', 'The worker process tree is still stopping'); return false }
    await this.state.write(sessionId, (current) => ({ ...current, step: 'removing', facts: { ...current.facts, worker: { ...current.facts.worker, liveness: 'stopped' } } }))
    return true
  }

  /**
   * Fix with helper and Open in terminal start helper sessions of the worker inside the worktree.
   * Each is the Finish's own and holds the worktree as the worker does, so it stops on Keep worktree, Discard worktree…
   * and before worktree removal; a removal that waited for it stops it on Try removal again (worker-agent 031).
   */
  async stopHelpers(sessionId: string, onFailure: 'wait' | 'throw' = 'wait'): Promise<boolean> {
    return this.whileStoppingHelpers(sessionId, async () => {
      const root = this.deps.records.get(sessionId)?.worktree?.worktreePath
      if (root === undefined) return true
      for (const helper of this.deps.records.list()) {
        if (helper.parent?.sessionId !== sessionId || helper.parent.kind !== 'worker' || helper.life !== 'live' && helper.life !== 'starting'
          || !PathCompare.isInside(root, SessionWorkingDirectory.ofRecord(helper))) continue
        const stopped = await this.deps.stop(helper.sessionId)
        if (!stopped.ok) {
          const message = `The helper session ${helper.title} (${helper.sessionId}) did not stop: ${stopped.detail}`
          if (onFailure === 'throw') throw new Error(message)
          await this.state.wait(sessionId, 'removal-blocked', `Publication is retained. ${message}`)
          return false
        }
        if (!await this.deps.awaitEnded(helper.sessionId)) {
          const message = `The helper session ${helper.title} (${helper.sessionId}) has not exited yet.`
          if (onFailure === 'throw') throw new Error(message)
          await this.state.wait(sessionId, 'removal-blocked', `Publication is retained. ${message}`)
          return false
        }
      }
      return true
    })
  }

  /** Queues an explicit person-confirmed list of holder processes to stop right before the next removal retry. */
  queueStopHolders(sessionId: string, targets: readonly WorktreeHolderTarget[]): void {
    this.pendingStopHolders.set(sessionId, [...targets])
  }

  /** `retried`: Jamat tries a blocked removal again by itself; a removal still blocked continues the same wait. */
  async remove(sessionId: string, retried = false): Promise<void> {
    if (!await this.stopHelpers(sessionId)) return
    await this.observeRemaining(sessionId)
    const record = this.deps.records.get(sessionId)!
    const state = record.worktreeLifecycle!
    if (state.removalPermit === undefined) throw new Error('Removal requires a saved permit')
    const stopTargets = retried ? undefined : this.pendingStopHolders.get(sessionId)
    if (stopTargets !== undefined) this.pendingStopHolders.delete(sessionId)
    await this.state.write(sessionId, (current) => ({ ...current, execution: { ...current.execution!, removalAt: this.deps.now(), removalHolders: undefined } }))
    let removed: { state: SvnFinishWorktreeResult; lines: string[]; holders?: WorktreeHolderInfo[]; unpublished?: { paths: string[]; sessions: string[] } }
    const stopFailures: string[] = []
    // The removal names each of its phases as the session's step; its caller ends the step.
    try {
      if (stopTargets !== undefined && stopTargets.length > 0 && record.worktree !== undefined && this.deps.removal.stopHolders !== undefined) {
        const stopped = await this.deps.removal.stopHolders(sessionId, record.worktree.worktreePath, stopTargets)
        for (const failure of stopped.failed) stopFailures.push(`COULD NOT STOP: ${failure}`)
      }
      removed = record.worktree === undefined ? { state: 'removed' as const, lines: [] }
        : await this.deps.removal.remove(sessionId, SvnWorktreeRemoval.locationOf(record.worktree), WorktreePublication.retain(state).publication!.revisions.map(SvnRevisionLabels.textOf), state.removalPermit)
    } finally { if (this.deps.steps.clear(sessionId)) this.deps.changed() }
    const lines = removed.state === 'removed' ? removed.lines : [...stopFailures, ...removed.lines]
    const removalHolders = removed.state !== 'removed' && removed.holders !== undefined && removed.holders.length > 0 ? removed.holders : undefined
    const unpublished = removed.state !== 'removed' && removed.unpublished !== undefined && (removed.unpublished.paths.length > 0 || removed.unpublished.sessions.length > 0)
      ? { ...removed.unpublished, at: this.deps.now() } : undefined
    await this.state.write(sessionId, (current) => ({ ...current, execution: { ...current.execution!, removal: removed.state, removalLines: lines, removalHolders, unpublished } }))
    if (removed.state !== 'removed') { await this.state.wait(sessionId, 'removal-blocked', lines.join('\n'), retried); await this.recordResult(sessionId, undefined, true); return }
    // A retry starts from the removal wait; the Finish goes on with recording either way.
    await this.state.write(sessionId, (current) => ({ ...current, phase: 'finishing', wait: undefined, step: 'recording' }))
  }

  async recordResult(sessionId: string, explicit?: 'kept', waiting = false): Promise<void> {
    if (explicit !== 'kept') await this.observeRemaining(sessionId)
    const record = this.deps.records.get(sessionId)!
    const state = record.worktreeLifecycle!
    const action = state.execution!
    const place = record.worktree ?? record.retiredWorktree
    const evidence = WorktreePublication.retain(state).publication!.revisions
    const published = evidence.length > 0
    const onlyOutside = published && evidence.every((entry) => entry.label === 'inferred')
      && (state.verified?.length ?? 0) === 0
      && !(state.publishRows?.some((row) => row.state === 'committed') ?? false)
      && (state.review?.selection.length ?? 0) === 0
      && state.purpose !== 'discard'
    const complete = WorktreePublication.complete(state)
    const result = onlyOutside ? 'nothing' : published ? complete ? 'committed' : 'partial' : explicit
      ?? (state.purpose === 'discard' ? action.neverStartedReason === undefined ? 'discarded' : 'never-started' : 'nothing')
    const removal = explicit === 'kept' ? 'kept' : action.removal ?? 'in-use'
    const main = record.worktree?.repositoryRoot ?? record.retiredWorktree?.ownerDir ?? ''
    const existing = published ? this.deps.results.publicationOf(sessionId, evidence) : null
    const resultActionId = existing?.actionId ?? state.actionId!
    const resultAction = existing?.action ?? (state.purpose ?? 'finish')
    const logs = await this.deps.results.keepLogs(resultActionId, sessionId, record.scriptRuns ?? [])
    const fixed = SvnConflictWords.resultLinesOf(state.syncConflictSet?.entries ?? [])
    const messages = FinishCompletion.messagesOf(state, evidence)
    const own = action.roots?.find((root) => root.own === '')?.bounds?.repository
    // With several repositories the top-level message is a hidden one; the worktree's own repository says what was published.
    const ownReview = state.review?.repositories?.find((row) => row.repository === own)
    const lines = [...action.neverStartedReason !== undefined ? [action.neverStartedReason] : FinishCompletion.endingLinesOf(result, removal === 'kept',
      state.purpose === 'discard', evidence, WorktreePublication.mountsOf(state), SvnConflictWords.remainingOf(WorktreePublication.retain(state).publication!.remaining ?? [], state.syncConflictSet?.entries ?? []),
      WorktreePublication.uncertain(state)), ...fixed, ...action.removalLines ?? [],
      ...(state.checks?.overridden ? ['checks-failed: explicitly accepted by the person'] : [])]
    const preservedMessages = existing !== null && (state.purpose === 'discard' || action.evidence.length === 0) && (existing.messages?.length ?? 0) > 0
      ? existing.messages
      : messages.length > 0 ? messages : existing?.messages
    if (!await this.deps.results.put(WorktreeResultsStore.recordOf({ actionId: resultActionId, action: resultAction, result,
      sessionId, title: record.title, worktreePath: action.root, mainCopy: main, directoryId: place?.directoryId ?? null,
      removal: WorktreeResultsStore.removalOf(removal), revisions: evidence, lines, logs, at: this.deps.now(), caller: place?.caller,
      message: [...messages].reverse().find((row) => row.repository === own)?.message ?? state.review?.message ?? action.commit?.message ?? existing?.message,
      ...preservedMessages === undefined || preservedMessages.length === 0 ? {} : { messages: preservedMessages },
      messageSource: result === 'kept' ? 'kept-attempt' : ownReview?.source ?? state.review?.source ?? action.commit?.messageSource ?? existing?.messageSource ?? 'unknown',
      acknowledgedFindings: ownReview?.acknowledged ?? state.review?.acknowledged ?? action.commit?.acknowledgedFindings ?? existing?.acknowledgedFindings }))) throw new Error('The durable worktree result could not be saved')
    await this.deps.records.update(sessionId, (latest) => ({ ...latest, worktreeOutcome: { result: result === 'kept' ? 'not-committed' : result === 'never-started' || result === 'discarded' ? 'nothing' : result, revisions: evidence.map(SvnRevisionLabels.textOf),
      main: latest.worktreeOutcome?.main ?? 'none', worktree: removal, lines, at: this.deps.now(), labelled: evidence } }))
    if (published) this.deps.landedDue(main)
    if (waiting || explicit === 'kept') return
    const ending: FinishEnding = action.ending ?? 'remove'
    const continuing = ending === 'continue' && (result === 'committed' || result === 'partial') && main !== ''
    await this.deps.records.update(sessionId, (latest) => {
      const next: SessionRecord = { ...latest, svnAction: latest.svnAction?.kind === 'update-main' ? latest.svnAction : undefined,
        worktreeLifecycle: { ...latest.worktreeLifecycle!, version: latest.worktreeLifecycle!.version + 1,
          phase: state.purpose === 'discard' ? 'removed' as const : 'landed' as const, step: undefined, wait: undefined },
        ...continuing ? {
          continuation: {
            actionId: state.actionId!,
            revisions: [...new Set(evidence.map((entry) => entry.revision))],
            worktreePath: action.root,
            ownerDir: main,
            mainDir: FinishCompletion.mainDirOf(latest, main, action.root),
            step: 'awaiting-update' as const,
          },
        } : {} }
      return latest.retiredWorktree === undefined || evidence.length === 0 ? next : LandedRows.retiredOf(next, main, evidence)
    })
    this.endings.set(sessionId, removal)
    this.endings.set(state.actionId!, removal)
    if (resultActionId !== state.actionId) this.endings.set(resultActionId, removal)
    if (result === 'committed' || result === 'partial')
      this.deps.proposalsSpent(sessionId, { roots: FinishCompletion.spentOf(action, evidence), proven: result === 'committed', ...continuing ? { ending } : {} })
    if (!published && !continuing) this.deps.ended(sessionId)
  }

  static mainDirOf(record: SessionRecord, ownerDir: string, worktreePath?: string): string {
    let start: string
    switch (record.directory.mode) {
      case 'project': start = record.directory.cwd ?? record.directory.projectPath; break
      case 'adHoc': start = record.directory.path; break
      case 'default': return ownerDir
      default: throw new Error(`Unknown session directory mode: ${JSON.stringify(record.directory satisfies never)}`)
    }
    const wt = worktreePath ?? record.worktree?.worktreePath ?? record.retiredWorktree?.worktreePath
    if (wt !== undefined && PathCompare.isInside(wt, start)) {
      const sub = relative(wt, start)
      return sub === '' ? ownerDir : resolve(ownerDir, sub)
    }
    if (PathCompare.isInside(join(ownerDir, '.worktrees'), start)) return ownerDir
    return PathCompare.isInside(ownerDir, start) ? start : ownerDir
  }

  /**
   * The result of a publication approved with the worktree kept: what stays in the worktree is read
   * now, as a removal would read it. Its proposal is spent, so the next Finish asks for a new message.
   */
  async recordKept(sessionId: string): Promise<void> {
    await this.observeRemaining(sessionId)
    await this.recordResult(sessionId, 'kept')
    const action = this.deps.records.get(sessionId)?.worktreeLifecycle?.execution
    if (action !== undefined && action.evidence.length > 0)
      this.deps.proposalsSpent(sessionId, { roots: FinishCompletion.spentOf(action, action.evidence), proven: true })
  }

  /**
   * Each reviewed root once, with the revisions its repository received; without roots the worktree
   * root has every revision. Only revisions pass through: what a proposal does with them is the client's.
   */
  static spentOf(action: { root: string; roots?: readonly { path: string; bounds?: { repository: string } }[] },
    evidence: readonly SvnLabelledRevision[]): { scopeRoot: string; revisions: string[] }[] {
    const revisionsOf = (rows: readonly SvnLabelledRevision[]): string[] => [...new Set(rows.map((row) => String(row.revision)))]
    if (action.roots === undefined || action.roots.length === 0) return [{ scopeRoot: action.root, revisions: revisionsOf(evidence) }]
    const spent: { scopeRoot: string; revisions: string[] }[] = []
    for (const root of [...action.roots, { path: action.root }]) {
      if (spent.some((entry) => PathCompare.comparable(entry.scopeRoot) === PathCompare.comparable(root.path))) continue
      const repository = 'bounds' in root ? root.bounds?.repository : undefined
      spent.push({ scopeRoot: root.path, revisions: repository === undefined ? [] : revisionsOf(evidence.filter((row) => row.repository === repository)) })
    }
    return spent
  }

  endingOf(id: string): SvnFinishWorktreeResult | null { return this.endings.get(id) ?? null }

  /**
   * The first lines people read: how the worktree was left, which repository received which
   * revision, and the paths no repository received. The worktree's path is the result's own field.
   * `uncertain` names revisions an interrupted commit may have landed as: no line says nothing landed.
   */
  private static endingLinesOf(result: WorktreeResultKind, kept: boolean, discarded: boolean,
    evidence: readonly SvnLabelledRevision[], mounts: ReadonlyMap<string, string>, remaining: readonly string[], uncertain: readonly string[]): string[] {
    const revisions = evidence.map((entry) => SvnRevisionLabels.nameOf(entry, mounts)).join(', ')
    let published: string
    switch (result) {
      case 'committed': published = `Published: ${revisions}`; break
      case 'partial': published = `Partly published: ${revisions}`; break
      case 'kept': case 'discarded': case 'nothing': case 'not-committed':
        published = result === 'nothing' && evidence.length > 0 && evidence.every((entry) => entry.label === 'inferred')
          ? `Published ${evidence.map((entry) => `r${entry.revision}`).join(', ')} outside Finish, nothing left to publish`
          : uncertain.length === 0 ? 'Nothing published' : 'No publication proven'
        break
      case 'never-started': published = 'Never started; nothing published'; break
      case 'failed': published = 'Failed; nothing published'; break
      default: throw new Error(`Unknown worktree result: ${JSON.stringify(result satisfies never)}`)
    }
    const place = kept ? 'Worktree kept. ' : discarded ? 'Worktree discarded. ' : ''
    const unproven = uncertain.length === 0 ? []
      : [`May have landed, not proven ours: ${uncertain.join('; ')}. Inspect them before publishing these changes again.`]
    if (remaining.length === 0) return [`${place}${published}`, ...unproven]
    const paths = `${remaining.slice(0, FinishCompletion.pathsShownConst).join(', ')}${remaining.length > FinishCompletion.pathsShownConst ? ', …' : ''}`
    return [`${place}${published}`, ...unproven, `${uncertain.length === 0 ? 'Not published' : 'Not proven published'}${kept ? ', left in the worktree' : ''}: ${paths}`]
  }

  private static readonly pathsShownConst = 20

  /**
   * The message each published revision was committed with, from the journaled commit intent: the
   * approved draft may be older than a later approval, and it holds no message for an external.
   * A revision an earlier action of this worktree published keeps its message and names that action;
   * this action's roots no longer list its mount, so its verified proof binds the mount to the repository.
   */
  private static messagesOf(state: WorktreeLifecycle, evidence: readonly SvnLabelledRevision[]): WorktreeResultCommitMessage[] {
    const publication = WorktreePublication.retain(state).publication
    const roots = FinishCompletion.rootsOf(state)
    return evidence.flatMap((revision) => {
      const entry = [...state.journal].reverse().find((entry) => entry.kind === 'commit' && entry.revision === revision.revision && entry.message !== undefined
        && entry.recovered !== 'not-landed' && roots.some((root) => root.repository === revision.repository && entry.cwd !== undefined
          && PathCompare.comparable(root.path) === PathCompare.comparable(entry.cwd)))
      if (entry === undefined) return []
      const adoptedFrom = state.actionId !== null && entry.stepId.startsWith(`${state.actionId}-`) ? undefined
        : publication?.savedActions.find((actionId) => entry.stepId.startsWith(`${actionId}-`))
      // This action's review says who wrote the message; an adopted revision's review is gone.
      const reviewed = adoptedFrom === undefined ? state.review?.repositories?.find((row) => row.repository === revision.repository
        && PathCompare.comparable(row.root) === PathCompare.comparable(entry.cwd!)) : undefined
      return [{ repository: revision.repository, revision: revision.revision, message: entry.message!, ...adoptedFrom === undefined ? {} : { adoptedFrom },
        ...reviewed === undefined ? {} : { source: reviewed.source, acknowledgedFindings: reviewed.acknowledged } }]
    })
  }

  /** Each working copy the worktree published from, by its mount: the action's roots, and the mounts an earlier action's proofs bind. */
  private static rootsOf(state: WorktreeLifecycle): { path: string; own: string; repository: string }[] {
    const top = state.execution?.root
    return [...(state.execution?.roots ?? []).flatMap((root) => root.bounds === undefined ? [] : [{ path: root.path, own: root.own, repository: root.bounds.repository }]),
      ...(WorktreePublication.retain(state).publication?.proofs ?? []).flatMap((proof) => proof.repository === undefined ? []
        : [{ path: proof.root, own: top === undefined ? proof.root : relative(top, proof.root).replace(/\\/g, '/'), repository: proof.repository }])]
  }

  private async observeRemaining(sessionId: string): Promise<void> {
    const record = this.deps.records.get(sessionId)!
    const root = record.worktree?.worktreePath
    if (root === undefined || !await this.deps.svn.present(root)) return
    const changes = await this.deps.svn.changes(root)
    if (!changes.ok) throw new Error(changes.detail)
    await this.state.write(sessionId, (current) => ({ ...current,
      publication: { ...WorktreePublication.retain(current).publication!, remaining: SvnWorktreeEvidence.unpublished(changes.value) } }))
  }
}
