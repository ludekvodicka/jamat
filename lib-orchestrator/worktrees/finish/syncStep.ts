import type { TerminalInputControl } from '../../sessionManager/worktreeSessionRuntime'
import { ConflictJournals } from '../conflicts/conflictJournals'
import { WorktreeLeaseHeld } from '../worktreeLease'
import { randomUUID } from 'node:crypto'
import type { SvnWorktreeManager } from '../../svn/svnWorktreeManager'
import type { SessionRecord, SessionRecordSvnAction, SessionRecordsStore } from '../../sessionManager/worktreeSessionRecords'
import type { SessionsOpResult, SessionWorktreeSyncResult } from '../../sessionManager/sessionManagerApi.types'
import type { SvnConflictActor } from '../worktreeContracts'
import type { SvnConflictFlow } from '../conflicts/svnConflictFlow'
import type { SvnStepRunner } from '../svnStepRunner'
import type { WorktreeSvnCommands } from '../worktreeSvnCommands'
import type { WorkerEvidence, WorkerReady } from './workerIdle'
import { ErrorText } from '../../shared/errorText'
import { WorktreeExternalDefinitionsError, WorktreeUpdate, WorktreeUpdateFailure } from '../worktreeUpdate'
import { FinishState } from './finishState'
import { SvnConflictWords } from '../conflicts/svnConflictWords'
import { SvnConflictIdentity } from '../conflicts/svnConflictIdentity'
import { SvnMergerLauncher } from '../conflicts/svnMergerLauncher'
import { WorktreeWords } from '../view/worktreeWords'
import { WorktreeTransitions } from '../worktreeTransitions'
import { WaitHelperLink } from './waitHelperLink'

export type WorktreeSyncResult = SessionWorktreeSyncResult
export type WorktreeSyncTrigger = 'ready' | 'finish' | 'worker'

export class SyncStep {
  private readonly deps: {
    perf?: import('../../perfMonitor/perfSpans').PerfSpans
    records: SessionRecordsStore
    svn: Pick<SvnWorktreeManager, 'headRevisionOf' | 'revisionOf' | 'conflictSet' | 'scheduleMissing' | 'updateTargets' | 'unmoved' | 'mountStates'>
    runner: Pick<SvnStepRunner, 'run' | 'note'>
    commands: Pick<WorktreeSvnCommands, 'lease' | 'accept' | 'verify'>
    conflicts: Pick<SvnConflictFlow, 'remember' | 'remembered' | 'fix'> & Partial<Pick<SvnConflictFlow, 'resolve'>>
    handoffs?: Pick<import('../../sessionManager/worktreeSessionRuntime').WorkerHandoffs, 'conflicts'>
    ready: Pick<WorkerReady, 'current'>
    /** Why the worker does not count as idle, as a person reads it; null when it does. */
    busyReason: (sessionId: string, evidence?: WorkerEvidence) => string | null
    reading: (sessionId: string) => Promise<void>
    terminals: TerminalInputControl
    changed: () => void
    now?: () => number
  }
  private readonly running = new Map<string, Promise<SessionsOpResult<WorktreeSyncResult>>>()
  private readonly controls = new Map<string, number>()
  private readonly activeHolds = new Map<string, () => void>()
  private readonly updates: WorktreeUpdate
  private readonly now: () => number

  constructor(deps: SyncStep['deps']) {
    this.deps = deps
    this.now = deps.now ?? (() => Date.now())
    this.updates = new WorktreeUpdate({ ...deps, targets: deps.svn.updateTargets, now: this.now })
  }

  /** Stops an in-flight Finish sync inhibit hold so the session returns to active (D20). */
  stopHold(sessionId: string): boolean {
    const cancel = this.activeHolds.get(sessionId)
    if (cancel === undefined) return false
    cancel()
    return true
  }

  recover(sessionId: string, entry: import('../worktreeState').SvnStepJournalEntry): Promise<boolean> {
    return this.updates.recover(sessionId, entry, false)
  }

  async withControl<T>(sessionId: string, work: () => Promise<T>): Promise<T> {
    this.controls.set(sessionId, (this.controls.get(sessionId) ?? 0) + 1)
    try {
      // Finish must wait for a ready sync to release its lease, then prevent another one entering.
      await this.running.get(sessionId)
      return await work()
    } finally {
      const remaining = this.controls.get(sessionId)! - 1
      if (remaining === 0) this.controls.delete(sessionId)
      else this.controls.set(sessionId, remaining)
    }
  }

  run(sessionId: string, trigger: WorktreeSyncTrigger, confirmed = false): Promise<SessionsOpResult<WorktreeSyncResult>> {
    if (trigger !== 'finish' && this.controls.has(sessionId))
      return Promise.resolve({ ok: false, code: 'merge-pending', detail: 'Sync waits for the current Finish step' })
    const pending = this.running.get(sessionId)
    if (pending !== undefined) return pending
    const execute = () => this.execute(sessionId, trigger, confirmed)
    const work = (this.deps.perf ? this.deps.perf.operation('finish.sync', execute) : execute()).catch(async (error: unknown) => {
      const detail = ErrorText.of(error)
      if (error instanceof WorktreeLeaseHeld) return { ok: false as const, code: 'svn-failed' as const, detail }
      switch (trigger) {
        case 'finish': break
        case 'ready':
        case 'worker':
          // Automatic syncs write no person wait or attention (WS-SYN-18); restore active phase if sync touched it.
          await this.deps.records.update(sessionId, (record) => {
            const before = record.worktreeLifecycle
            if (before === undefined || before.phase !== 'finishing' || before.step !== 'syncing' || before.execution !== undefined) return null
            return { ...record, worktreeLifecycle: { ...before, version: before.version + 1, phase: 'active' as const, step: undefined, wait: undefined } }
          })
          return { ok: false as const, code: 'svn-failed' as const, detail }
        default:
          throw new Error(`Unknown sync trigger: ${JSON.stringify(trigger satisfies never)}`)
      }
      if (error instanceof WorktreeExternalDefinitionsError) {
        const reason = error.refusalReason()
        await this.deps.records.update(sessionId, (record) => {
          const before = record.worktreeLifecycle
          if (before === undefined || before.wait?.kind === 'changed-outside') return null
          const next = { ...before, version: before.version + 1, phase: 'waiting' as const, wait: { kind: 'review' as const, reason, at: this.now() } }
          return { ...record, worktreeLifecycle: WaitHelperLink.relinkLifecycle(before, next, (id) => WaitHelperLink.isLive(this.deps.records, id)) }
        })
        return { ok: false as const, code: 'svn-failed' as const, detail: reason }
      }
      await this.deps.records.update(sessionId, (record) => {
        const before = record.worktreeLifecycle
        if (before === undefined || before.wait?.kind === 'changed-outside') return null
        const failureClass = error instanceof WorktreeUpdateFailure && !error.result.ok ? error.result.failure : undefined
        const failure = FinishState.failureOf(detail, 'update', { url: record.worktree?.branch, failureClass })
        const wait = FinishState.svnWaitOf(failure, detail, this.now())
        const execution = before.execution?.limit?.role === 'sync-hold'
          ? { ...before.execution, limit: undefined }
          : before.execution
        const next = { ...before, version: before.version + 1, phase: 'waiting' as const, wait, execution }
        return { ...record, worktreeLifecycle: WaitHelperLink.relinkLifecycle(before, next, (id) => WaitHelperLink.isLive(this.deps.records, id)) }
      })
      return { ok: false as const, code: 'svn-failed' as const, detail }
    }).finally(() => { this.running.delete(sessionId); this.deps.changed() })
    this.running.set(sessionId, work)
    return work
  }

  private async execute(sessionId: string, trigger: WorktreeSyncTrigger, confirmed: boolean): Promise<SessionsOpResult<WorktreeSyncResult>> {
    const record = this.deps.records.get(sessionId)
    if (record?.worktreeLifecycle?.unreadable !== undefined)
      return { ok: false, code: 'invalid-spec', detail: record.worktreeLifecycle.unreadable }
    if (record?.worktree?.kind !== 'svn') return { ok: false, code: 'invalid-spec', detail: 'Sync requires an SVN worktree' }
    if (record.pendingSetup !== undefined) return { ok: false, code: 'merge-pending', detail: 'Sync waits for setup to finish' }
    // The person's answer to a Discard request comes first; a ready sync would replace the wait.
    if (trigger !== 'finish' && record.worktreeLifecycle?.wait?.kind === 'discard-requested')
      return { ok: false, code: 'merge-pending', detail: 'A Discard request waits for the person' }
    if (record.svnAction !== undefined && record.svnAction.stage !== 'changes' && record.svnAction.needs === undefined)
      return { ok: false, code: 'merge-pending', detail: 'The current SVN action must finish before sync' }
    const root = record.worktree.worktreePath
    return this.deps.commands.lease.within(root, 'update', async () => {
      if (trigger === 'finish') {
        await this.deps.records.update(sessionId, (current) => {
          const state = current.worktreeLifecycle
          if (state?.execution === undefined) return null
          return {
            ...current,
            worktreeLifecycle: {
              ...state,
              version: state.version + 1,
              execution: { ...state.execution, limit: { role: 'sync-hold', startedAt: this.now() } },
            },
          }
        })
        this.deps.changed()
      }
      const inhibit = await this.acquireInhibit(sessionId)
      if (inhibit === null) {
        if (trigger === 'finish') {
          await this.deps.records.update(sessionId, (current) => {
            const state = current.worktreeLifecycle
            if (state === undefined) return null
            const transition = WorktreeTransitions.next(state, { kind: 'back-to-work' }, 'person')
            const next = transition.ok
              ? transition.state
              : {
                ...state,
                phase: 'active' as const,
                step: undefined,
                wait: undefined,
                review: undefined,
                approvedAt: undefined,
                rebase: undefined,
                awaitingIdleAt: undefined,
                awaitingIdleReason: undefined,
                busyConfirmedFor: undefined,
                preparation: undefined,
                stoppedFailure: undefined,
                retryFrom: state.journal.length,
                owner: undefined,
                ownerSince: undefined,
                purpose: undefined,
                hasWindow: undefined,
                execution: undefined,
                update: undefined,
                updateFailure: undefined,
                facts: { ...state.facts, syncedAt: undefined },
              }
            return { ...current, worktreeLifecycle: { ...next, version: state.version + 1 } }
          })
          this.deps.changed()
        }
        return { ok: false, code: 'merge-pending', detail: 'Sync was stopped' }
      }
      if (trigger === 'finish')
        await this.deps.records.update(sessionId, (current) => {
          const state = current.worktreeLifecycle
          if (state?.execution?.limit?.role !== 'sync-hold') return null
          return {
            ...current,
            worktreeLifecycle: {
              ...state,
              version: state.version + 1,
              execution: { ...state.execution, limit: undefined },
            },
          }
        })
      try {
        const locked = this.deps.records.get(sessionId)
        if (locked?.worktree?.worktreePath !== root || locked.pendingSetup !== undefined
          || locked.svnAction !== undefined && locked.svnAction.stage !== 'changes' && locked.svnAction.needs === undefined)
          return { ok: false, code: 'merge-pending', detail: 'The worktree changed before sync acquired its lease' }
        const ready = trigger === 'ready' ? await this.deps.ready.current(sessionId) : false
        // A press comes between two looks; with the window hidden they are 15 s apart and the idle rule
        // trusts 10 s, so the press read "The worker is not idle" until the next look (I38).
        if (trigger === 'finish') await this.deps.reading(sessionId)
        const pending = await this.deps.terminals.pendingInput(sessionId)
        const busyReason = pending > 0 ? 'input typed for the worker has not reached it yet' : this.deps.busyReason(sessionId)
        if (trigger === 'ready') {
          if (!ready || busyReason !== null)
            return { ok: false, code: 'session-working', detail: 'Automatic sync waits for current ready and fresh idle evidence' }
        }
        else if (trigger === 'finish') {
          const busy = locked.life === 'live' && !confirmed ? await this.finishBusy(sessionId, locked, pending, busyReason) : null
          if (busy !== null) return { ok: false, code: 'session-working', detail: WorktreeWords.syncBusyOf(busy) }
        }
        else if (trigger !== 'worker') throw new Error(`Unknown sync trigger: ${JSON.stringify(trigger satisfies never)}`)
        const latest = this.deps.records.get(sessionId)
        if (latest?.worktreeLifecycle === undefined) throw new Error('The worktree lifecycle is unavailable')
        if (trigger !== 'ready' && latest.svnAction === undefined && latest.worktreeLifecycle.review === undefined
          && latest.worktreeLifecycle.facts.syncedAt === undefined && latest.worktreeLifecycle.wait?.kind !== 'changed-outside')
          await this.deps.commands.accept(root)
        else await this.deps.commands.verify(root)
        const [base, head] = await Promise.all([this.deps.svn.revisionOf(root), this.deps.svn.headRevisionOf(root)])
        if (!base.ok) throw new Error(base.detail)
        const actionId = latest.worktreeLifecycle.actionId ?? randomUUID()
        if (latest.worktreeLifecycle.actionId === null)
          await this.write(sessionId, (state) => ({ ...state, actionId }))
        let action: SessionRecordSvnAction = { actionId, kind: 'finish', stage: 'fixing', root, baseRevision: base.value,
          checks: [], checkCursor: 0, rootCursor: 0, rounds: { incoming: 0, outOfDate: 0, lock: 0 }, evidence: [], requestedBy: 'cli', startedAt: this.now(),
          conflictSet: latest.worktreeLifecycle.syncConflictSet ?? latest.svnAction?.conflictSet }
        let memory = latest.worktreeLifecycle?.conflictMemory ?? latest.worktree?.conflictMemory
        if (memory !== undefined && memory.paths.length > 0) {
          const checked = await this.deps.conflicts.remembered(action, memory)
          if (!checked.ok) throw new Error(checked.detail)
          if (checked.value.reasons.length > 0) {
            memory = checked.value.memory
            await this.saveConflicts(sessionId, memory, checked.value.set)
            const value = { revision: base.value, conflicts: checked.value.set.entries.map(({ path, kind }) => ({ path, kind })) }
            await this.settled(sessionId, value)
            return { ok: true, value }
          }
          // Preserve conflict memory untouched when the server cannot be reached for sync (WS-SYN-09).
          if (!head.ok) throw new Error(head.detail)
          memory = checked.value.memory
          await this.saveConflicts(sessionId, memory, checked.value.set)
        }
        if (!head.ok) throw new Error(head.detail)
        if (head.value > base.value) {
          await this.write(sessionId, (state) => ({
            ...state, phase: 'finishing', step: 'syncing', wait: undefined, actionId,
            execution: state.execution === undefined ? undefined
              : { ...state.execution, baseRevision: base.value, syncTargetRevision: head.value },
          }))
          this.deps.changed()
        }
        const native = await this.deps.svn.conflictSet(root, base.value)
        if (!native.ok) throw new Error(native.detail)
        const victims = [...new Set([...native.value.facts.map((entry) => entry.path),
          ...action.conflictSet?.entries.map((entry) => entry.path) ?? [], ...memory?.paths.map((entry) => entry.path) ?? []])]
        const scheduled = await this.deps.svn.scheduleMissing(root, victims)
        if (!scheduled.ok) throw new Error(scheduled.detail)
        // The owner's revision does not prove that a floating external is current.
        if (trigger === 'ready' && !this.updates.pending(sessionId) && latest.worktreeLifecycle.facts.syncedAt?.revision === head.value) {
          const result = await this.result(root, head.value)
          if (result.ok) await this.settled(sessionId, result.value, latest.worktreeLifecycle.facts.syncedAt.headMovedBy ?? 0)
          return result
        }
        // A HEAD moved only by commits elsewhere in the repository brings nothing, and its round cost
        // minutes (Mirabia 114: 3 and 2 min). Every publication proof reads the worktree's own BASE and
        // svn's out-of-date check, so HEAD is recorded as reached while the worktree stays where it is.
        if (!this.updates.pending(sessionId) && latest.worktreeLifecycle.updateFailure === undefined && latest.worktreeLifecycle.knownIncoming === undefined
          && latest.worktreeLifecycle.rebase === undefined
          && native.value.facts.length === 0
          && !action.conflictSet?.entries.some((entry) => entry.state !== 'settled')) {
          const unmoved = await this.deps.svn.unmoved(root)
          if (!unmoved.ok) throw new Error(unmoved.detail)
          if (unmoved.value) {
            const value = { revision: head.value, conflicts: [] }
            await this.settled(sessionId, value, 0)
            return { ok: true, value }
          }
        }
        await this.write(sessionId, (state) => ({
          ...state, phase: 'finishing', step: 'syncing', wait: undefined, actionId,
          execution: state.execution === undefined ? undefined
            : { ...state.execution, baseRevision: base.value, syncTargetRevision: head.value },
        }))
        this.deps.changed()
        const incomingPaths = new Set<string>()
        for (;;) {
          const currentLifecycle = this.deps.records.get(sessionId)?.worktreeLifecycle
          if (trigger === 'finish' && currentLifecycle?.execution !== undefined && currentLifecycle.rebase === undefined && !this.updates.pending(sessionId)) {
            const incomingRounds = currentLifecycle.execution.rounds?.incoming ?? 0
            if (incomingRounds >= WorktreeTransitions.outOfDateRoundsConst) {
              const reason = WorktreeWords.syncRoundsExceeded(incomingRounds)
              await this.write(sessionId, (state) => ({
                ...state,
                phase: 'waiting',
                step: 'syncing',
                wait: { kind: 'repository-busy', reason, at: this.now() },
                execution: state.execution === undefined ? undefined : { ...state.execution, syncTargetRevision: undefined },
              }))
              this.deps.changed()
              return { ok: true, value: { revision: base.value, conflicts: [] } }
            }
            await this.write(sessionId, (state) => ({
              ...state,
              execution: state.execution === undefined ? undefined : {
                ...state.execution,
                rounds: { outOfDate: state.outOfDate, incoming: incomingRounds + 1, lock: state.execution.rounds?.lock ?? 0 },
              },
            }))
          }
          const update = await this.updates.run(sessionId, actionId, root, head.value)
          for (const path of update.updatedPaths) incomingPaths.add(path)
          const remembered = await this.deps.conflicts.remember(action, memory)
          if (!remembered.ok) throw new Error(remembered.detail)
          const fresh = remembered.value.set
          const kept = action.conflictSet?.entries.filter(SyncStep.outlivesRead) ?? []
          // A settled kind whose path svn still marks for the other kind open beside it stays settled.
          const held = (entry: typeof fresh.entries[number]): boolean => SvnConflictIdentity.openBeside(fresh, entry)
            && kept.some((old) => old.state === 'settled' && old.occurrenceId === entry.occurrenceId && SvnConflictIdentity.same(old, entry))
          action = { ...action, conflictSet: { ...fresh, entries: [...new Map([...kept, ...fresh.entries.filter((entry) => !held(entry))]
            .map((entry) => [SvnConflictIdentity.keyOf(entry), entry])).values()] } }
          memory = remembered.value.memory
          await this.saveConflicts(sessionId, memory, action.conflictSet!)
          while (action.conflictSet?.entries.some((entry) => entry.state === 'rule')) {
            const next = await this.deps.conflicts.fix(action, () => {}, async (path, journal, kind) => {
              await this.write(sessionId, (state) => ConflictJournals.record(state, path, journal, kind))
            })
            action = next.action
            await this.saveConflicts(sessionId, memory, action.conflictSet!)
            if (next.kind === 'needs' && next.need !== 'conflict') throw new Error(next.reason)
            if (next.kind !== 'applied') break
          }
          const checked = await this.deps.conflicts.remembered(action, memory)
          if (!checked.ok) throw new Error(checked.detail)
          memory = checked.value.memory
          const live = await this.result(root, update.revision)
          if (!live.ok) return live
          const diverged = action.conflictSet!.entries.filter((entry) => entry.kind === 'diverged' && entry.state !== 'settled')
          const conflicts = [...new Map([...live.value.conflicts, ...[...diverged, ...checked.value.set.entries].map(({ path, kind }) => ({ path, kind }))]
            .map((entry) => [SvnConflictIdentity.keyOf(entry), entry])).values()]
          await this.saveConflicts(sessionId, checked.value.memory, { ...action.conflictSet!,
            entries: [...new Map([...action.conflictSet!.entries, ...checked.value.set.entries].map((entry) => [SvnConflictIdentity.keyOf(entry), entry])).values()] })
          // An update its conflicts held runs on to its own target; HEAD of this press may be newer (UA1-J14-5).
          if (conflicts.length === 0 && (!update.complete || update.revision < head.value)) continue
          const result = { ok: true as const, value: { revision: update.revision, conflicts } }
          await this.settled(sessionId, result.value, Math.max(0, update.revision - base.value), [...incomingPaths])
          return result
        }
      } finally { inhibit.release() }
    })
  }

  private acquireInhibit(sessionId: string): Promise<{ release(): void } | null> {
    let stopped = false
    let settle: ((value: { release(): void } | null) => void) | undefined
    const cancel = (): void => {
      stopped = true
      this.activeHolds.delete(sessionId)
      settle?.(null)
    }
    this.activeHolds.set(sessionId, cancel)
    return new Promise<{ release(): void } | null>((resolvePromise, rejectPromise) => {
      settle = resolvePromise
      this.deps.terminals.inhibit(sessionId).then((handle) => {
        if (this.activeHolds.get(sessionId) === cancel) this.activeHolds.delete(sessionId)
        if (stopped) {
          handle.release()
          resolvePromise(null)
        } else resolvePromise(handle)
      }, (error: unknown) => {
        if (this.activeHolds.get(sessionId) === cancel) this.activeHolds.delete(sessionId)
        if (stopped) resolvePromise(null)
        else rejectPromise(error)
      })
    })
  }

  /** A person's Prepare after the worker proposed, with no file changed since, needs no 15 s activity tail (D6, D7). */
  private async finishBusy(sessionId: string, record: SessionRecord, pending: number, busy: string | null): Promise<string | null> {
    if (busy === null || pending > 0) return busy
    const owner = record.worktreeLifecycle?.owner
    switch (owner) {
      case 'person': case 'remote-person': break
      case 'worker': case 'agent': case 'jamat': case undefined: return busy
      default: throw new Error(`Unknown worktree actor: ${JSON.stringify(owner satisfies never)}`)
    }
    // Only the activity reading holds the sync when the ready evidence names no other reason.
    if (this.deps.busyReason(sessionId, 'ready') !== null) return busy
    return await this.deps.ready.current(sessionId) ? null : busy
  }

  /**
   * What a fresh read of svn cannot restate: a settlement, and a same-name file a keep-both left
   * diverged, which is no svn conflict and stays open until an option settles it.
   */
  private static outlivesRead(entry: import('../../sessionManager/worktreeSessionRecords').SvnActionConflictEntry): boolean {
    return entry.state === 'settled' || entry.kind === 'diverged'
  }

  private async settled(sessionId: string, result: WorktreeSyncResult, headMovedBy?: number, incomingPaths: readonly string[] = []): Promise<void> {
    let handoff = false
    await this.write(sessionId, (state) => {
      const set = state.syncConflictSet
      const hasConflicts = result.conflicts.length > 0
      const facts = { ...state.facts, syncedAt: headMovedBy === undefined ? state.facts.syncedAt : { revision: result.revision, at: this.now(), headMovedBy },
        worker: { ...state.facts.worker, ready: undefined } }
      if (state.rebase !== undefined && state.review !== undefined && !hasConflicts) {
        const touched = [...new Set(incomingPaths.filter((path) =>
          state.review!.selection.some((selected) => WorktreeTransitions.pathsOverlap(path, selected))))]
        if (touched.length > 0) {
          return {
            ...state,
            phase: 'waiting',
            step: 'reviewing',
            wait: { kind: 'review', reason: WorktreeWords.baseChanged(touched), at: this.now() },
            rebase: undefined,
            approvedAt: undefined,
            preparation: undefined,
            checks: undefined,
            knownIncoming: undefined,
            awaitingIdleAt: undefined,
            awaitingIdleReason: undefined,
            ...state.execution === undefined ? {} : { execution: { ...state.execution, refresh: undefined, syncTargetRevision: undefined,
              checkCursor: 0, checkBefore: undefined, runId: undefined, verdict: undefined } },
            facts,
          }
        }
        return {
          ...state,
          phase: 'finishing',
          step: 'checking',
          wait: undefined,
          awaitingIdleAt: undefined,
          awaitingIdleReason: undefined,
          ...state.execution === undefined ? {} : { execution: { ...state.execution, refresh: undefined, syncTargetRevision: undefined } },
          facts,
        }
      }
      const anyForAgent = hasConflicts && (set === undefined || set.more > 0 || set.entries.some(SvnMergerLauncher.forAgent))
      handoff = anyForAgent
      const wait = hasConflicts && !anyForAgent && set !== undefined
        ? { kind: 'conflict-person' as const, at: this.now(), reason: SvnConflictWords.reasonOf(set, `press ${SvnConflictWords.checkAgainConst}`) }
        : undefined
      const clearRebase = state.rebase !== undefined
        ? { rebase: undefined, approvedAt: undefined, review: undefined, preparation: undefined, checks: undefined }
        : {}
      return { ...state, ...clearRebase, phase: wait === undefined ? 'finishing' : 'waiting', wait, awaitingIdleAt: undefined, awaitingIdleReason: undefined,
        step: hasConflicts ? 'worker-resolving' : 'checking',
        // A new sync may meet new dependency inputs, so the Finish may run the install once more.
        ...state.execution === undefined ? {} : { execution: { ...state.execution, refresh: undefined, syncTargetRevision: undefined } },
        facts }
    })
    const life = this.deps.records.get(sessionId)?.life
    if (handoff && (life === 'live' || life === 'starting')) await this.deps.handoffs?.conflicts(sessionId)
  }

  async resolve(sessionId: string, request: import('../../sessionManager/sessionManagerApi.types').SvnConflictResolveRequest & { by?: SvnConflictActor; mergerRunId?: string })
    : Promise<SessionsOpResult<import('../../sessionManager/sessionManagerApi.types').SessionConflictResolved>> {
    const root = this.deps.records.get(sessionId)?.worktree?.worktreePath
    if (root === undefined || this.deps.conflicts.resolve === undefined)
      return { ok: false, code: 'not-found', detail: 'The worker has no conflict resolution step' }
    return this.deps.commands.lease.within(root, 'resolve', async () => {
      const record = this.deps.records.get(sessionId)
      const state = record?.worktreeLifecycle
      if (request.mergerRunId !== undefined) {
        const merger = state?.execution?.merger
        if (merger === undefined || merger.endedAt !== undefined || merger.runId !== request.mergerRunId)
          return { ok: false, code: 'invalid-spec', detail: `Task ${request.mergerRunId} is not the live merger of session ${sessionId}` }
      }
      if (state?.step !== 'worker-resolving' || state.syncConflictSet === undefined || state.actionId === null)
        return { ok: false, code: 'merge-pending', detail: 'The worker is not resolving conflicts' }
      await this.deps.commands.verify(root)
      const action: SessionRecordSvnAction = { actionId: state.actionId, root, kind: 'finish', stage: 'fixing',
        checks: [], checkCursor: 0, rootCursor: 0, rounds: { incoming: 0, outOfDate: 0, lock: 0 }, evidence: [],
        requestedBy: 'cli', startedAt: state.syncConflictSet.readAt, conflictSet: { ...state.syncConflictSet,
          entries: state.syncConflictSet.entries.map((entry) => ({ ...entry, journal: entry.journal ?? (entry.occurrenceId === undefined ? state.syncJournals?.[entry.path] : undefined) })) } }
      const result = await this.deps.conflicts.resolve!(action, { ...request, by: request.by ?? (request.requestedBy === 'window' ? 'person' : 'agent') },
        (path, journal, kind) => this.write(sessionId, (latest) => ConflictJournals.record(latest, path, journal, kind)), 'worker-resolving')
      if (!result.ok) return result
      const rememberedMemory = state.conflictMemory ?? record?.worktree?.conflictMemory
      const checked = rememberedMemory === undefined ? null
        : await this.deps.conflicts.remembered(result.value.action, rememberedMemory)
      if (checked !== null && !checked.ok) return { ok: false as const, code: 'svn-failed' as const, detail: checked.detail }
      const memory = checked?.ok ? checked.value.memory : state.conflictMemory
      const set = result.value.action.conflictSet!
      // Remembered checks return open entries as `person`; keep `agent` on entries the live merger still owns (D6, D16).
      const priorState = new Map(set.entries.map((entry) => [SvnConflictIdentity.keyOf(entry), entry.state]))
      const rememberedEntries = (checked?.ok ? checked.value.set.entries : []).map((entry) =>
        priorState.get(SvnConflictIdentity.keyOf(entry)) === 'agent' && SvnMergerLauncher.forAgent(entry)
          ? { ...entry, state: 'agent' as const } : entry)
      const entries = [...new Map([...set.entries, ...rememberedEntries].map((entry) => [SvnConflictIdentity.keyOf(entry), entry])).values()]
      const left = entries.filter((entry) => entry.state !== 'settled').length + set.more
      const merged = { ...set, entries }
      // The person's wait says what is left and names the press drawn for the step it moves to.
      const reason = left === 0 ? SvnConflictWords.settledOf(merged, WorktreeWords.tryAgainConst)
        : SvnConflictWords.reasonOf(merged, `press ${SvnConflictWords.checkAgainConst}`)
      const step = left === 0 ? this.updates.reached(sessionId, action.actionId) ? 'checking' : 'syncing' : 'worker-resolving'
      const anyForAgent = left > 0 && (merged.more > 0 || merged.entries.some(SvnMergerLauncher.forAgent))
      // A live worker that settled the conflicts still ends that turn, so Update 2 waits for it to be idle;
      // an ended worker has no turn to wait on (D6). When only person-only conflicts remain and no live
      // merger runs, switch straight to conflict-person wait.
      const workerLive = this.deps.records.get(sessionId)?.life === 'live'
      await this.write(sessionId, (latest) => {
        const liveMerger = latest.execution?.merger !== undefined && latest.execution.merger.endedAt === undefined
        const needsPerson = left > 0 && !liveMerger && !anyForAgent
        const wait = needsPerson
          ? { kind: 'conflict-person' as const, at: latest.wait?.kind === 'conflict-person' ? latest.wait.at : this.now(), reason }
          : latest.wait?.kind === 'conflict-person' ? { ...latest.wait, reason } : latest.wait
        return { ...latest, phase: wait === undefined ? latest.phase : 'waiting', step, wait, conflictMemory: memory, syncConflictSet: merged,
          ...step === 'syncing'
            ? { awaitingIdleAt: workerLive ? this.now() : undefined, awaitingIdleReason: undefined } : {} }
      })
      if (memory !== undefined) await this.saveConflicts(sessionId, memory, { ...set, entries })
      this.deps.changed()
      const kind = result.value.kind
      return { ok: true, value: { sessionId, path: request.path, kind,
        state: entries.find((entry) => entry.path === request.path && entry.kind === kind)?.state ?? result.value.state, left } }
    })
  }

  private async saveConflicts(sessionId: string, memory: import('../../sessionManager/worktreeSessionRecords').SessionRecordConflictMemory,
    set: import('../../sessionManager/worktreeSessionRecords').SvnActionConflictSet): Promise<void> {
    if (!await this.deps.records.update(sessionId, (record) => record.worktree === undefined || record.worktreeLifecycle === undefined ? null : {
      ...record, worktree: { ...record.worktree, conflictMemory: undefined },
      worktreeLifecycle: { ...record.worktreeLifecycle, version: record.worktreeLifecycle.version + 1, conflictMemory: memory,
        syncConflictSet: { ...set, entries: [...new Map([
          ...(record.worktreeLifecycle.syncConflictSet?.entries.filter((entry) => entry.state === 'settled') ?? []),
          ...set.entries,
        ].map((entry) => [SvnConflictIdentity.keyOf(entry), entry])).values()] } },
    })) throw new Error('The sync conflicts could not be saved')
  }

  private async result(root: string, revision: number): Promise<SessionsOpResult<WorktreeSyncResult>> {
    const conflicts = await this.deps.svn.conflictSet(root, revision)
    if (!conflicts.ok) return { ok: false, code: 'svn-failed', detail: conflicts.detail }
    return { ok: true, value: { revision, conflicts: conflicts.value.facts.map(({ path, kind }) => ({ path, kind })) } }
  }

  private async write(sessionId: string, update: (state: import('../worktreeState').WorktreeLifecycle) => import('../worktreeState').WorktreeLifecycle): Promise<void> {
    if (!await this.deps.records.update(sessionId, (record) => record.worktreeLifecycle === undefined ? null : {
      ...record, worktreeLifecycle: { ...update(record.worktreeLifecycle), version: record.worktreeLifecycle.version + 1 },
    })) throw new Error('The sync state could not be saved')
  }
}
