import { describe, expect, it } from 'vitest'
import type { FinishStep, WorktreeActor, WorktreeEvent, WorktreeLifecycle, WorktreePhase, WorktreeReviewSnapshot } from './worktreeState'
import { WorktreeTransitions } from './worktreeTransitions'

const review: WorktreeReviewSnapshot = { version: 4, selection: ['a'], hashes: { a: 'hash' }, message: '[app] Change', source: 'person-local', acknowledged: [], headMovedBy: 0 }
const initial = (): WorktreeLifecycle => ({ version: 4, actionId: 'action', phase: 'active', outOfDate: 0, journal: [],
  owner: 'person', purpose: 'finish', hasWindow: true, review,
  preparation: { format: 1, manifest: 'manifest', content: 'hash', metadata: 'hash', commands: 'hash', checks: 'none', checkedAt: 1, attempt: 0 },
  removalPermit: { kind: 'clean', provedAt: 1, allowed: [] }, facts: { worker: { liveness: 'alive', resumeFailures: 0 } } })
const events: Record<WorktreeEvent['kind'], WorktreeEvent> = {
  finish: { kind: 'finish', actionId: 'action', at: 2, ready: true, hasWindow: true },
  ready: { kind: 'ready', at: 2, hashes: { a: 'hash' } }, synced: { kind: 'synced', at: 2, revision: 2, conflicts: 0 },
  resolved: { kind: 'resolved' }, 'checks-passed': { kind: 'checks-passed', review }, 'review-opened': { kind: 'review-opened' },
  approve: { kind: 'approve', reviewVersion: 4 }, correct: { kind: 'correct', brief: 'Fix the test' }, idle: { kind: 'idle' },
  'confirm-busy': { kind: 'confirm-busy' }, committed: { kind: 'committed' }, 'out-of-date': { kind: 'out-of-date', at: 2 },
  verified: { kind: 'verified' }, disposed: { kind: 'disposed', permit: { kind: 'clean', provedAt: 2, allowed: [] } },
  'worker-stopped': { kind: 'worker-stopped' }, removed: { kind: 'removed' }, recorded: { kind: 'recorded' },
  keep: { kind: 'keep', dirty: true }, discard: { kind: 'discard', dirty: true, permit: { kind: 'discard', by: 'person', at: 2 } },
  wait: { kind: 'wait', wait: { kind: 'svn-failed', reason: 'retry', at: 2 } }, retry: { kind: 'retry' },
  'worker-died': { kind: 'worker-died', at: 2 }, 'worker-resumed': { kind: 'worker-resumed', at: 2 }, 'resume-failed': { kind: 'resume-failed', at: 2 },
  'back-to-work': { kind: 'back-to-work' }, 'request-discard': { kind: 'request-discard', reason: 'Landed in r10 from another session', at: 2 },
}
const phases: readonly string[] = ['active', 'kept', 'waiting', 'landed', 'removed']
function at(key: string, event: WorktreeEvent): WorktreeLifecycle {
  const state = initial()
  if (phases.includes(key)) state.phase = key as WorktreePhase
  else { state.phase = 'finishing'; state.step = key as FinishStep }
  if (key === 'waiting') {
    state.step = 'syncing'
    state.wait = { kind: event.kind === 'review-opened' ? 'waiting-for-review' : event.kind === 'worker-resumed' || event.kind === 'resume-failed' ? 'worker-lost' : 'svn-failed', reason: 'wait', at: 1 }
  }
  return state
}
const destinations: Partial<Record<WorktreeEvent['kind'], string>> = {
  finish: 'syncing', synced: 'checking', resolved: 'checking', 'checks-passed': 'reviewing', 'review-opened': 'reviewing',
  approve: 'awaiting-idle', correct: 'worker-resolving', idle: 'committing', 'confirm-busy': 'committing',
  committed: 'verifying', 'out-of-date': 'syncing', verified: 'disposing', disposed: 'stopping-worker',
  'worker-stopped': 'removing', removed: 'recording', recorded: 'landed', keep: 'kept', discard: 'stopping-worker',
  wait: 'waiting', retry: 'syncing', 'worker-resumed': 'syncing', 'resume-failed': 'waiting', 'back-to-work': 'active',
  'request-discard': 'waiting',
}
const actors: WorktreeActor[] = ['person', 'remote-person', 'worker', 'agent', 'jamat']

describe('WorktreeTransitions', () => {
  for (const [key, rows] of Object.entries(WorktreeTransitions.table))
    for (const [kind, allowed] of Object.entries(rows))
      it(`${key} / ${kind}: transitions once, preserves input and refuses unauthorized actors`, () => {
        const event = events[kind as WorktreeEvent['kind']]
        const state = at(key, event)
        const before = structuredClone(state)
        const result = WorktreeTransitions.next(state, event, allowed[0]!)
        expect(result.ok).toBe(true)
        if (!result.ok) throw new Error(result.refusal)
        expect(result.state.version).toBe(state.version + 1)
        expect(result.state.phase === 'waiting' ? 'waiting' : result.state.step ?? result.state.phase).toBe(destinations[event.kind] ?? key)
        expect(state).toEqual(before)
        for (const actor of actors.filter((value) => !allowed.includes(value)))
          expect(WorktreeTransitions.next(state, event, actor)).toMatchObject({ ok: false })
      })

  // A worker whose work landed elsewhere asks for Discard; the person confirms it in Session actions.
  it('records the Discard request of a worker as a wait for the person, only where no Finish runs', () => {
    const synced: WorktreeLifecycle = { ...initial(), phase: 'finishing', step: 'checking', owner: undefined, purpose: undefined }
    const request = { kind: 'request-discard' as const, reason: 'Landed in r10 from another session', at: 9 }
    expect(WorktreeTransitions.next(synced, request, 'agent')).toMatchObject({ ok: true,
      state: { phase: 'waiting', step: undefined, purpose: undefined, wait: { kind: 'discard-requested', reason: 'Landed in r10 from another session', at: 9 } } })
    expect(WorktreeTransitions.next(synced, request, 'person')).toMatchObject({ ok: false })
    const running = { ...synced, execution: { root: 'Q:/wt', checks: [], checkCursor: 0, rootCursor: 0, evidence: [], requestedBy: 'cli' as const, startedAt: 1 } }
    expect(WorktreeTransitions.next(running, request, 'agent')).toMatchObject({ ok: false, refusal: expect.stringMatching(/A Finish of this worktree runs/) })
    const requested = WorktreeTransitions.next(synced, request, 'agent')
    if (!requested.ok) throw new Error(requested.refusal)
    expect(WorktreeTransitions.next(requested.state, { kind: 'discard', dirty: true, permit: { kind: 'discard', by: 'person', at: 10 } }, 'person'))
      .toMatchObject({ ok: true, state: { step: 'stopping-worker', purpose: 'discard' } })
  })

  // A worker lost outside a Finish waits with no step; its resume goes back to work (UA1-J14R-1).
  it('takes a resumed worker out of worker-lost: to work outside a Finish, to its step inside one, starting its count again', () => {
    const lost = { kind: 'worker-lost' as const, reason: 'lost', at: 1 }
    const dead = { worker: { liveness: 'dead' as const, resumeFailures: 2, diedAt: 1, resumeMode: 'resume-quiet' as const } }
    const outside: WorktreeLifecycle = { ...initial(), actionId: null, phase: 'waiting', wait: lost, facts: dead }
    expect(WorktreeTransitions.next(outside, { kind: 'worker-resumed', at: 9 }, 'jamat')).toMatchObject({ ok: true,
      state: { phase: 'active', wait: undefined, facts: { worker: { liveness: 'alive', resumeFailures: 0, resumedAt: 9, resumeMode: undefined } } } })
    const reviewing: WorktreeLifecycle = { ...outside, actionId: 'action', step: 'reviewing', hasWindow: undefined }
    expect(WorktreeTransitions.next(reviewing, { kind: 'worker-resumed', at: 9 }, 'jamat')).toMatchObject({ ok: true,
      state: { phase: 'waiting', step: 'reviewing', wait: { kind: 'waiting-for-review' } } })
    expect(WorktreeTransitions.next({ ...reviewing, hasWindow: true }, { kind: 'worker-resumed', at: 9 }, 'jamat'))
      .toMatchObject({ ok: true, state: { phase: 'finishing', step: 'reviewing', wait: undefined } })
    expect(WorktreeTransitions.next({ ...outside, wait: { ...lost, kind: 'svn-failed' } }, { kind: 'worker-resumed', at: 9 }, 'jamat')).toMatchObject({ ok: false })
  })

  it('refuses every unlisted state/event pair', () => {
    const keys = [...new Set([...Object.keys(WorktreeTransitions.table), 'landed', 'removed'])]
    for (const key of keys)
      for (const event of Object.values(events))
        if (!Object.hasOwn(WorktreeTransitions.table[key as keyof typeof WorktreeTransitions.table] ?? {}, event.kind))
          expect(WorktreeTransitions.next(at(key, event), event, 'person').ok).toBe(false)
  })

  it('refuses agent Keep and Discard during a dirty person review with conflicts', () => {
    const state = at('reviewing', events.keep)
    state.conflictMemory = { actionId: 'a', readAt: 1, paths: [{ path: 'a', saved: 'saved/a', sidecars: [] }] }
    expect(WorktreeTransitions.next(state, events.keep, 'agent').ok).toBe(false)
    expect(WorktreeTransitions.next(state, events.discard, 'agent').ok).toBe(false)
    const kept = WorktreeTransitions.next(state, events.keep, 'person')
    expect(kept).toMatchObject({ ok: true, state: { phase: 'kept', conflictMemory: state.conflictMemory } })
  })

  it('takes a Finish back to work only before its commit, and only the holder of it', () => {
    const waiting = at('waiting', events['back-to-work'])
    waiting.wait = { kind: 'worker-busy', reason: 'Sync waits for an idle worker or your confirmation', at: 1 }
    const back = WorktreeTransitions.next(waiting, events['back-to-work'], 'person')
    expect(back).toMatchObject({ ok: true, effects: [], state: { phase: 'active' } })
    if (!back.ok) throw new Error(back.refusal)
    expect([back.state.step, back.state.wait, back.state.review, back.state.owner, back.state.purpose, back.state.execution]).toEqual([undefined, undefined, undefined, undefined, undefined, undefined])
    expect(WorktreeTransitions.next(waiting, events['back-to-work'], 'agent')).toMatchObject({ ok: false })
    expect(WorktreeTransitions.next({ ...waiting, owner: 'agent' }, events['back-to-work'], 'agent').ok).toBe(true)
    expect(WorktreeTransitions.next({ ...waiting, step: 'committing' }, events['back-to-work'], 'person').ok).toBe(false)
    expect(WorktreeTransitions.next({ ...waiting, verified: [{ root: 'r', revision: 2, paths: ['a'], at: 2 }] }, events['back-to-work'], 'person').ok).toBe(true)
    expect(WorktreeTransitions.next({ ...waiting, purpose: 'discard' }, events['back-to-work'], 'person').ok).toBe(false)
  })

  it('guards the svn state only once a Finish holds a review or publishes', () => {
    const base = { ...initial(), review: undefined }
    expect(WorktreeTransitions.guardsSvnState(base)).toBe(false)
    expect(WorktreeTransitions.guardsSvnState({ ...base, phase: 'waiting', step: 'syncing', wait: { kind: 'changed-outside', reason: 'x', at: 1 } })).toBe(false)
    expect(WorktreeTransitions.guardsSvnState({ ...base, phase: 'finishing', step: 'reviewing', review })).toBe(true)
    expect(WorktreeTransitions.guardsSvnState({ ...base, phase: 'finishing', step: 'committing' })).toBe(true)
  })

  it('requires a clean proof for an agent Discard', () => {
    expect(WorktreeTransitions.next(initial(), { ...events.discard, kind: 'discard', dirty: false, permit: { kind: 'discard', by: 'person', at: 2 } }, 'agent').ok).toBe(false)
    expect(WorktreeTransitions.next(initial(), { kind: 'discard', dirty: false, permit: { kind: 'clean', provedAt: 2, allowed: [] } }, 'agent').ok).toBe(true)
  })

  it('waits for a window and refuses stale or absent approval', () => {
    const checking = { ...at('checking', events['checks-passed']), hasWindow: false }
    expect(WorktreeTransitions.next(checking, events['checks-passed'], 'jamat')).toMatchObject({ ok: true, state: { phase: 'waiting', wait: { kind: 'waiting-for-review' } } })
    expect(WorktreeTransitions.next(at('reviewing', events.approve), { kind: 'approve', reviewVersion: 3 }, 'person').ok).toBe(false)
    expect(WorktreeTransitions.next({ ...at('reviewing', events.approve), review: undefined }, events.approve, 'person').ok).toBe(false)
  })

  it('retries up to 3 out-of-date rounds automatically and waits repository-busy on the fourth (D16)', () => {
    let state: WorktreeLifecycle = { ...at('committing', events['out-of-date']), approvedAt: 1 }
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const result = WorktreeTransitions.next({ ...state, phase: 'finishing', step: 'committing' }, events['out-of-date'], 'jamat')
      if (!result.ok) throw new Error(result.refusal)
      state = result.state
      expect(state.outOfDate).toBe(attempt)
      expect(state.version).toBe(4 + attempt)
      expect(state).toMatchObject({ phase: 'finishing', step: 'syncing', approvedAt: 1, rebase: { approvedAt: 1, reviewVersion: 4 } })
    }
    const fourth = WorktreeTransitions.next({ ...state, phase: 'finishing', step: 'committing' }, events['out-of-date'], 'jamat')
    expect(fourth).toMatchObject({
      ok: true,
      state: { phase: 'waiting', step: 'syncing', outOfDate: 4, approvedAt: undefined, rebase: undefined, wait: { kind: 'repository-busy' } },
    })
  })

  it('keeps approval on a disjoint clean rebase sync and invalidates on overlap (D16)', () => {
    const rebasing: WorktreeLifecycle = { ...at('syncing', events.synced), approvedAt: 1, outOfDate: 1, rebase: { approvedAt: 1, reviewVersion: 4 } }
    const disjoint = WorktreeTransitions.next(rebasing, { kind: 'synced', at: 5, revision: 3, conflicts: 0, incomingPaths: ['b'] }, 'jamat')
    expect(disjoint).toMatchObject({ ok: true, state: { phase: 'finishing', step: 'checking', approvedAt: 1, rebase: { approvedAt: 1, reviewVersion: 4 } } })
    if (!disjoint.ok) throw new Error(disjoint.refusal)
    const afterChecks = WorktreeTransitions.next(disjoint.state, { kind: 'checks-passed', review }, 'jamat')
    expect(afterChecks).toMatchObject({ ok: true, state: { phase: 'finishing', step: 'awaiting-idle', approvedAt: 1, rebase: undefined } })

    const overlap = WorktreeTransitions.next(rebasing, { kind: 'synced', at: 5, revision: 3, conflicts: 0, incomingPaths: ['a'] }, 'jamat')
    expect(overlap).toMatchObject({
      ok: true,
      state: { phase: 'waiting', step: 'reviewing', approvedAt: undefined, rebase: undefined, wait: { kind: 'review', reason: expect.stringContaining('base changed, these files differ: a') } },
    })
  })

  it('admits request-discard (even with kept execution) and worker-died in kept, and preserves kept on worker-resumed (WS-AGT-21)', () => {
    const keptWithExecution: WorktreeLifecycle = { ...initial(), phase: 'kept', step: undefined,
      execution: { root: 'Q:/wt', checks: [], checkCursor: 0, rootCursor: 0, evidence: [], requestedBy: 'window', startedAt: 1, ending: 'keep' } }
    const req = WorktreeTransitions.next(keptWithExecution, { kind: 'request-discard', reason: 'no longer needed', at: 10 }, 'agent')
    expect(req).toMatchObject({ ok: true, state: { phase: 'waiting', step: undefined, execution: undefined,
      wait: { kind: 'discard-requested', reason: 'no longer needed', at: 10 } } })
    const died = WorktreeTransitions.next(keptWithExecution, { kind: 'worker-died', at: 11 }, 'jamat')
    expect(died).toMatchObject({ ok: true, state: { phase: 'kept', facts: { worker: { liveness: 'dead', diedAt: 11 } } } })
    const keptLost: WorktreeLifecycle = { ...keptWithExecution, phase: 'waiting',
      wait: { kind: 'worker-lost', reason: 'lost', at: 12 },
      facts: { worker: { liveness: 'dead', resumeFailures: 2, lostAt: 12, lostReason: 'lost', lostPhase: 'kept' } } }
    expect(WorktreeTransitions.next(keptLost, { kind: 'worker-resumed', at: 15 }, 'jamat')).toMatchObject({ ok: true,
      state: { phase: 'kept', wait: undefined, facts: { worker: { liveness: 'alive', resumeFailures: 0, lostAt: undefined, lostReason: undefined, lostPhase: undefined } } } })
  })

  it('requires confirmation before ready and a permit before removal', () => {
    expect(WorktreeTransitions.next(initial(), { kind: 'finish', actionId: 'a', at: 2, ready: false, hasWindow: false }, 'agent').ok).toBe(false)
    expect(WorktreeTransitions.next(initial(), { kind: 'finish', actionId: 'a', at: 2, ready: false, confirmed: true, hasWindow: true }, 'person').ok).toBe(true)
    expect(WorktreeTransitions.next({ ...at('stopping-worker', events['worker-stopped']), removalPermit: undefined }, events['worker-stopped'], 'jamat').ok).toBe(false)
  })
})
