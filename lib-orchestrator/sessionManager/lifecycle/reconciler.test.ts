import { describe, expect, it } from 'vitest'

import type { RuntimeListResult, RuntimeSessionInfo } from '../../../app-host/app/wire/hostWire.js'
import type { SessionRecord, SessionRecordScriptStep } from '../records/sessionRecord.types'
import type { AgentTaskRunState } from '../scripts/scriptRunOutcome'
import { Reconciler, type ReconcileChange } from './reconciler'

describe('lib-orchestrator/sessionManager/lifecycle/reconciler', () => {
  function record(sessionId: string, overrides?: Partial<SessionRecord>): SessionRecord {
    return {
      sessionId,
      kind: 'shell',
      title: sessionId,
      directory: { mode: 'default' },
      binding: { hostInstanceId: 'host-1', generation: 1 },
      life: 'live',
      createdAt: 1,
      ...overrides,
    }
  }

  function runtime(id: string, overrides?: Partial<RuntimeSessionInfo>): RuntimeSessionInfo {
    return {
      runtimeSessionId: id,
      generation: 1,
      alive: true,
      cols: 120,
      rows: 30,
      outputSeq: 0,
      outputEpoch: 1,
      lastOutputAt: null,
      startedAt: 1_000,
      ...overrides,
    }
  }

  function listing(sessions: RuntimeSessionInfo[], hostInstanceId = 'host-1'): RuntimeListResult {
    return { sessions, throughRevision: 7, hostInstanceId }
  }

  /**
   * A session whose merge stopped on conflicts. It is `ended` on purpose: it was stopped before the
   * merge could start, which is exactly the shape the general loop below skips.
   */
  function merging(overrides?: Partial<SessionRecord>): SessionRecord {
    return record('m', {
      life: 'ended',
      binding: null,
      worktree: {
        worktreePath: 'C:\\worktrees\\015',
        branch: 'jamat/015',
        baseCommit: 'abc',
        repositoryRoot: 'C:\\repo',
      },
      worktreeMerge: { phase: 'resolving', resolveSessionId: 'r', startedAt: 1 },
      ...overrides,
    })
  }

  /** The resolver: an ordinary agent record, judged by how it exited and by nothing else. */
  function resolver(overrides?: Partial<SessionRecord>): SessionRecord {
    return record('r', {
      kind: 'agent',
      life: 'starting',
      binding: null,
      pendingOperationId: 'op-r',
      pendingOperationKind: 'create',
      agent: { agentId: 'claude', launchMode: 'fork', oneShot: true },
      scriptOf: { sessionId: 'm', phase: 'after', scriptId: 'merge-resolve', name: 'resolver' },
      ...overrides,
    })
  }

  /** The session waiting for a setup: its launch is written, and nothing has run it. */
  function waiting(overrides?: Partial<SessionRecord>): SessionRecord {
    return record('p', {
      life: 'starting',
      binding: null,
      pendingOperationId: 'op-p',
      pendingOperationKind: 'create',
      pendingSetup: { setupSessionId: 's' },
      ...overrides,
    })
  }

  /** The setup itself is an ordinary shell record, judged by the general rules like any other. */
  function setup(overrides?: Partial<SessionRecord>): SessionRecord {
    return record('s', {
      life: 'starting',
      binding: null,
      pendingOperationId: 'op-s',
      pendingOperationKind: 'create',
      commands: [{ command: 'pnpm install', cwd: 'C:\\worktrees\\fix' }],
      scriptOf: { sessionId: 'p', phase: 'before', scriptId: 'setup', name: 'setup' },
      ...overrides,
    })
  }

  /** Everything the plan says about one session, so a case can assert the OTHER record is untouched. */
  function forSession(changes: readonly ReconcileChange[], sessionId: string): ReconcileChange[] {
    return changes.filter((change) => 'sessionId' in change && change.sessionId === sessionId)
  }

  // The whole point of the distinction: a client that cannot see the Host has learnt nothing.
  it('changes nothing at all when the Host could not be reached', () => {
    const records = [
      record('a'),
      record('b', {
        life: 'starting',
        pendingOperationId: 'op-1',
        pendingOperationKind: 'create',
        binding: null,
      }),
    ]
    expect(Reconciler.plan(records, null)).toEqual([])
  })

  it('marks a live record lost when the Host answers without its runtime', () => {
    expect(Reconciler.plan([record('a')], listing([])))
      .toEqual([{ kind: 'mark-lost', sessionId: 'a' }])
  })

  it('binds a live runtime to the generation and instance the Host reports', () => {
    const changes = Reconciler.plan(
      [record('a', { binding: { hostInstanceId: 'host-0', generation: 1 } })],
      listing([runtime('a', { generation: 4 })], 'host-2'),
    )
    expect(changes).toEqual([{
      kind: 'bind-live',
      sessionId: 'a',
      binding: { hostInstanceId: 'host-2', generation: 4 },
    }])
  })

  it('ends a record whose runtime the Host reports dead, with its exit', () => {
    const changes = Reconciler.plan(
      [record('a')],
      listing([runtime('a', { alive: false, exitCode: 3, exitedAt: 9_000 })]),
    )
    expect(changes).toEqual([{ kind: 'mark-ended', sessionId: 'a', binding: { hostInstanceId: 'host-1', generation: 1 }, exitCode: 3, endedAt: 9_000 }])
  })

  it("carries the Host's own word for the ending through to the record", () => {
    const changes = Reconciler.plan(
      [record('a')],
      listing([runtime('a', { alive: false, exitCode: -1073741510, exitReason: 'stopped' })]),
    )
    expect(changes).toEqual([{
      kind: 'mark-ended',
      sessionId: 'a',
      binding: { hostInstanceId: 'host-1', generation: 1 },
      exitCode: -1073741510,
      exitReason: 'stopped',
      endedAt: expect.any(Number),
    }])
  })

  it('dates an exit the Host did not date', () => {
    const changes = Reconciler.plan([record('a')], listing([runtime('a', { alive: false })]))
    expect(changes[0].kind).toBe('mark-ended')
    if (changes[0].kind !== 'mark-ended') throw new Error('expected mark-ended')
    expect(changes[0].exitCode).toBeUndefined()
    expect(changes[0].endedAt).toBeGreaterThan(0)
  })

  // A launch that crashed between the record write and the answer. Both branches are one replay.
  it('replays a pending launch under the same operationId when the Host has no runtime', () => {
    const records = [record('a', {
      life: 'starting',
      binding: null,
      pendingOperationId: 'op-9',
      pendingOperationKind: 'create',
    })]
    expect(Reconciler.plan(records, listing([])))
      .toEqual([{
        kind: 'retry-launch',
        sessionId: 'a',
        operationId: 'op-9',
        operation: 'create',
      }])
  })

  /**
   * The pass is skipped, not the record: a refusal that stands is paced, and the launch goes out
   * again the moment its wait is up. Replaying on the pass's own two-second cadence is what turned
   * four sessions the Host was refusing into 885 rejected creates in nine minutes, none of which
   * anybody waiting for those sessions could see.
   */
  it('holds a replay back while the last refusal is still being waited out', () => {
    const refused = record('a', {
      life: 'starting',
      binding: null,
      pendingOperationId: 'op-9',
      pendingOperationKind: 'create',
      launchWait: { attempts: 4, lastAttemptAt: 10_000, reason: '64 live runtimes is the limit' },
    })
    expect(Reconciler.plan([refused], listing([]), 20_000)).toEqual([])
    expect(Reconciler.plan([refused], listing([]), 25_000)).toEqual([{
      kind: 'retry-launch',
      sessionId: 'a',
      operationId: 'op-9',
      operation: 'create',
    }])
  })

  // The kind is carried through, because it is what decides the command line the replay is built
  // with: a reopen replayed as a create would start a second process under an id already in use.
  it('carries the kind of the pending operation into the replay', () => {
    const records = [record('a', {
      life: 'starting',
      binding: null,
      pendingOperationId: 'op-9',
      pendingOperationKind: 'reopen',
    })]
    expect(Reconciler.plan(records, listing([])))
      .toEqual([{
        kind: 'retry-launch',
        sessionId: 'a',
        operationId: 'op-9',
        operation: 'reopen',
      }])
  })

  describe('a merge being resolved', () => {
    /*
     * The gate in front of the whole judgement. A conflict a PERSON is resolving has the phase and
     * no pointer, and `worktreeMergeFlow` has four ways to land there. Dropping half this condition
     * judges every manual conflict failed on every pass, in red, on a record nobody asked anything of.
     */
    it('says nothing about a conflict that has no resolver', () => {
      const records = [merging({
        worktreeMerge: { phase: 'resolving', startedAt: 1 },
      })]

      expect(forSession(Reconciler.plan(records, listing([])), 'm')).toEqual([])
    })

    /** A failure already written is a judgement already made; judging again rewrites it for ever. */
    it('says nothing more about a conflict whose failure is already recorded', () => {
      const records = [merging({
        worktreeMerge: {
          phase: 'resolving',
          resolveSessionId: 'r',
          startedAt: 1,
          failure: 'the resolver ended with 1',
        },
      }), resolver({ life: 'ended', exitCode: 1 })]

      expect(forSession(Reconciler.plan(records, listing([])), 'm')).toEqual([])
    })

    it('fails the merge when its resolver is gone in any of the ways it can be', () => {
      for (const [life, reason] of [
        ['live', 'not on the Host any more'],
        ['lost', 'was lost'],
      ] as const) {
        const records = [merging(), resolver({ life })]
        const [judged] = forSession(Reconciler.plan(records, listing([])), 'm')

        expect(judged?.kind, life).toBe('script-failed')
        expect(judged !== undefined && 'reason' in judged && judged.reason, life)
          .toContain(reason)
      }
    })

    // A resolver still `starting` with a launch to replay is being started as this pass runs, so
    // judging it now would end a merge over a launch that is being repeated.
    it('waits while its resolver still names a launch to replay', () => {
      const records = [merging(), resolver({ life: 'starting', binding: null })]

      expect(forSession(Reconciler.plan(records, listing([])), 'm')).toEqual([])
    })

    it('fails the merge when its resolver is starting and names no launch at all', () => {
      const records = [merging(), resolver({
        life: 'starting',
        binding: null,
        pendingOperationId: undefined,
        pendingOperationKind: undefined,
      })]
      const [judged] = forSession(Reconciler.plan(records, listing([])), 'm')

      expect(judged?.kind).toBe('script-failed')
      expect(judged !== undefined && 'reason' in judged && judged.reason)
        .toContain('names no launch to replay')
    })

    it('fails the merge when the resolver was stopped, whatever it exited with', () => {
      const records = [merging(), resolver({ life: 'ended', exitCode: 0, stopRequested: true })]
      const [judged] = forSession(Reconciler.plan(records, listing([])), 'm')

      expect(judged?.kind).toBe('script-failed')
      expect(judged !== undefined && 'reason' in judged && judged.reason).toContain('was stopped')
    })
  })

  describe('an install nobody waits for', () => {
    // `SetupFlow.restart` writes the install first and arms the waiting record second, so a
    // crash between the two leaves an install `starting` under its own pending pair with no owner
    // holding it. Replaying that runs `pnpm install` in a worktree nothing is waiting on, and
    // nothing will ever judge its exit code: `setupJudgement` is asked by the owner, and there is
    // no owner.
    it('is marked lost rather than replayed when its owner is gone', () => {
      expect(Reconciler.plan([setup()], listing([])))
        .toEqual([{ kind: 'mark-lost', sessionId: 's' }])
    })

    it('is marked lost when its owner stopped waiting for any setup', () => {
      const records = [waiting({ pendingSetup: undefined, life: 'live' }), setup()]
      expect(forSession(Reconciler.plan(records, listing([runtime('p')])), 's'))
        .toEqual([{ kind: 'mark-lost', sessionId: 's' }])
    })

    // The exact shape the half-written retry leaves: the owner is still armed, and still names the
    // install that was replaced rather than this one.
    it('is marked lost when its owner is waiting for a different install', () => {
      const records = [waiting({ pendingSetup: { setupSessionId: 'older' } }), setup()]
      expect(forSession(Reconciler.plan(records, listing([])), 's'))
        .toEqual([{ kind: 'mark-lost', sessionId: 's' }])
    })

    it('is replayed as before while its owner is still waiting for it', () => {
      expect(forSession(Reconciler.plan([waiting(), setup()], listing([])), 's'))
        .toEqual([{
          kind: 'retry-launch',
          sessionId: 's',
          operationId: 'op-s',
          operation: 'create',
        }])
    })

    // The guard asks about the setup link and nothing else: an ordinary session has none, and a replay
    // of one must not depend on any other record existing.
    it('leaves a session that is no install alone', () => {
      const records = [record('a', {
        life: 'starting',
        binding: null,
        pendingOperationId: 'op-9',
        pendingOperationKind: 'create',
      })]
      expect(Reconciler.plan(records, listing([])))
        .toEqual([{
          kind: 'retry-launch',
          sessionId: 'a',
          operationId: 'op-9',
          operation: 'create',
        }])
    })
  })

  it('binds a pending create whose answer was lost after the Host had already run it', () => {
    const records = [record('a', {
      life: 'starting',
      binding: null,
      pendingOperationId: 'op-9',
      pendingOperationKind: 'create',
    })]
    expect(Reconciler.plan(records, listing([runtime('a', { generation: 1 })])))
      .toEqual([{
        kind: 'bind-live',
        sessionId: 'a',
        binding: { hostInstanceId: 'host-1', generation: 1 },
      }])
  })

  it('loses a starting record that names no operation to replay', () => {
    const records = [record('a', { life: 'starting', binding: null })]
    expect(Reconciler.plan(records, listing([])))
      .toEqual([{ kind: 'mark-lost', sessionId: 'a' }])
  })

  // An id with no kind cannot say which launch it was asking for, and guessing is exactly the bug
  // the kind exists to stop. Such a record is lost, which the user can reopen deliberately.
  it('loses a starting record whose pending operation has no kind', () => {
    const records = [record('a', { life: 'starting', binding: null, pendingOperationId: 'op-9' })]
    expect(Reconciler.plan(records, listing([])))
      .toEqual([{ kind: 'mark-lost', sessionId: 'a' }])
  })

  it('leaves an ended or lost record alone', () => {
    const records = [
      record('a', { life: 'ended', endedAt: 5 }),
      record('b', { life: 'lost', binding: null }),
    ]
    expect(Reconciler.plan(records, listing([]))).toEqual([])
  })

  it('reports a live runtime nobody records, and only a live one', () => {
    const changes = Reconciler.plan(
      [record('a')],
      listing([runtime('a'), runtime('orphan-1'), runtime('orphan-2', { alive: false })]),
    )
    expect(changes.filter((change) => change.kind === 'orphan'))
      .toEqual([{ kind: 'orphan', runtimeSessionId: 'orphan-1' }])
  })

  it('does not call a runtime an orphan while any record still names it', () => {
    const records = [record('a', { life: 'ended' })]
    expect(Reconciler.plan(records, listing([runtime('a')]))).toEqual([])
  })

  /*
   * The gate. Without it this record is a `starting` one the Host has no runtime for, which is the
   * shape of an interrupted launch - and replaying it would start the session in a worktree whose
   * dependencies are still being installed.
   */
  it('says nothing about a session whose setup is still running', () => {
    const changes = Reconciler.plan([waiting(), setup()], listing([runtime('s')]))
    expect(forSession(changes, 'p')).toEqual([])
    // And the setup session itself is bound like any other live runtime: it is a session too.
    expect(changes).toEqual([{
      kind: 'bind-live',
      sessionId: 's',
      binding: { hostInstanceId: 'host-1', generation: 1 },
    }])
  })

  it('launches the waiting session when the setup runtime exited cleanly', () => {
    const changes = Reconciler.plan(
      [waiting(), setup()],
      listing([runtime('s', { alive: false, exitCode: 0, exitedAt: 9_000 })]),
    )
    expect(forSession(changes, 'p')).toEqual([{ kind: 'script-succeeded', sessionId: 'p', gate: 'before' }])
  })

  /*
   * The exit code of a killed process is the platform's answer, not the install's: node-pty reports
   * whatever the process ended with, and on POSIX a signalled process reports 0. Judging a stopped
   * install by that number reads it as a clean one and starts the session in a worktree whose
   * dependencies are half installed - which is the single outcome this whole path exists to prevent.
   */
  it('ends the waiting session when its setup was stopped, whatever it exited with', () => {
    const changes = Reconciler.plan(
      [waiting(), setup({ stopRequested: true })],
      listing([runtime('s', { alive: false, exitCode: 0, exitedAt: 9_000 })]),
    )
    expect(forSession(changes, 'p'))
      .toEqual([{ kind: 'script-failed', sessionId: 'p', gate: 'before', reason: 'its setup was stopped', stopped: true }])
  })

  // Which record the store happens to list first must not change the verdict: the setup's own
  // mark-ended and the primary's judgement are read off the same listing either way.
  it('judges the setup the same whichever record comes first', () => {
    const answer = listing([runtime('s', { alive: false, exitCode: 0, exitedAt: 9_000 })])
    expect(forSession(Reconciler.plan([setup(), waiting()], answer), 'p'))
      .toEqual([{ kind: 'script-succeeded', sessionId: 'p', gate: 'before' }])
  })

  it('ends the waiting session when the setup runtime exited non-zero', () => {
    const changes = Reconciler.plan(
      [waiting(), setup()],
      listing([runtime('s', { alive: false, exitCode: 7, exitedAt: 9_000 })]),
    )
    expect(forSession(changes, 'p')).toEqual([{
      kind: 'script-failed',
      sessionId: 'p',
      gate: 'before',
      reason: expect.stringContaining('7'),
    }])
  })

  // Only exit 0 is an install that finished. A runtime that died saying nothing at all is not one.
  it('ends the waiting session when the setup runtime died without an exit code', () => {
    const changes = Reconciler.plan([waiting(), setup()], listing([runtime('s', { alive: false })]))
    expect(forSession(changes, 'p')).toEqual([{
      kind: 'script-failed',
      sessionId: 'p',
      gate: 'before',
      reason: expect.stringContaining('no exit code'),
    }])
  })

  /*
   * The Host has neither runtime, which is a client that died before either launch was answered.
   * The setup's own replay is what this pass is for, and ending the session over a launch that is
   * being repeated in the very same pass would lose a session to a restart.
   */
  it('waits while the setup session is replaying its own launch', () => {
    const changes = Reconciler.plan([waiting(), setup()], listing([]))
    expect(forSession(changes, 'p')).toEqual([])
    expect(forSession(changes, 's')).toEqual([{
      kind: 'retry-launch',
      sessionId: 's',
      operationId: 'op-s',
      operation: 'create',
    }])
  })

  it('ends the waiting session when the setup names no launch to replay', () => {
    const changes = Reconciler.plan(
      [waiting(), setup({ pendingOperationId: undefined, pendingOperationKind: undefined })],
      listing([]),
    )
    expect(forSession(changes, 'p')).toEqual([{
      kind: 'script-failed',
      sessionId: 'p',
      gate: 'before',
      reason: expect.stringContaining('no launch'),
    }])
  })

  // The Host restarted after the install had finished: its record is the only witness left of it.
  it('launches the waiting session from an ended setup record the Host no longer has', () => {
    const changes = Reconciler.plan(
      [waiting(), setup({ life: 'ended', exitCode: 0, endedAt: 9_000 })],
      listing([]),
    )
    expect(forSession(changes, 'p')).toEqual([{ kind: 'script-succeeded', sessionId: 'p', gate: 'before' }])
  })

  it('ends the waiting session for a setup record that ended badly or said nothing', () => {
    const cases: { ended: Partial<SessionRecord>; reason: string }[] = [
      { ended: { life: 'ended', exitCode: 3, endedAt: 9_000 }, reason: '3' },
      { ended: { life: 'ended', endedAt: 9_000 }, reason: 'no exit code' },
    ]
    for (const { ended, reason } of cases) {
      const changes = Reconciler.plan([waiting(), setup(ended)], listing([]))
      expect(forSession(changes, 'p')).toEqual([{
        kind: 'script-failed',
        sessionId: 'p',
        gate: 'before',
        reason: expect.stringContaining(reason),
      }])
    }
  })

  // Both are a setup record naming a runtime the Host does not have, and neither will ever be able
  // to say the install finished. The general rules lose the setup in this same pass.
  it('ends the waiting session when the setup record is live or lost with nothing behind it', () => {
    for (const life of ['live', 'lost'] as const) {
      const changes = Reconciler.plan([waiting(), setup({ life })], listing([]))
      expect(forSession(changes, 'p')).toEqual([{
        kind: 'script-failed',
        sessionId: 'p',
        gate: 'before',
        reason: expect.stringContaining('setup session'),
      }])
    }
  })

  /*
   * The gate wants the pending pair as much as the general rule below it does. A record that waits
   * for a setup and names no launch cannot be started by any verdict, so judging its setup for ever
   * would be a session frozen in silence - invisible in the snapshot and in the log alike. It falls
   * through instead, to a rule that reads it for exactly what it is: starting, no runtime, no launch
   * it can name. Nothing writes that shape here; the file it is read from can hold it anyway.
   */
  it('loses a waiting record that names no launch of its own, however the setup went', () => {
    const changes = Reconciler.plan(
      [
        waiting({ pendingOperationId: undefined, pendingOperationKind: undefined }),
        setup({ life: 'ended', exitCode: 0, endedAt: 9_000 }),
      ],
      listing([]),
    )
    expect(forSession(changes, 'p')).toEqual([{ kind: 'mark-lost', sessionId: 'p' }])
  })

  it('ends the waiting session when its setup record is gone entirely', () => {
    expect(Reconciler.plan([waiting()], listing([]))).toEqual([{
      kind: 'script-failed',
      sessionId: 'p',
      gate: 'before',
      reason: expect.stringContaining('gone'),
    }])
  })

  /*
   * Reality against the record: the Host has a runtime under the waiting session's OWN id, so the
   * general rules run and no setup is judged at all - even one that ended badly. It is the only way
   * out of a `pendingSetup` the world disagrees with, and the applier clears it as it goes.
   */
  it('runs the general rules when the waiting session has a runtime of its own', () => {
    const failed = setup({ life: 'ended', exitCode: 9, endedAt: 9_000 })
    expect(forSession(Reconciler.plan([waiting(), failed], listing([runtime('p')])), 'p')).toEqual([{
      kind: 'bind-live',
      sessionId: 'p',
      binding: { hostInstanceId: 'host-1', generation: 1 },
    }])
    expect(forSession(Reconciler.plan(
      [waiting(), failed],
      listing([runtime('p', { alive: false, exitCode: 0, exitedAt: 9_000 })]),
    ), 'p')).toEqual([{ kind: 'mark-ended', sessionId: 'p', binding: { hostInstanceId: 'host-1', generation: 1 }, exitCode: 0, endedAt: 9_000 }])
  })

  it('changes nothing about a waiting session when the Host could not be reached', () => {
    expect(Reconciler.plan([waiting(), setup()], null)).toEqual([])
  })

  // Where a failed setup leaves its record: `pendingSetup` stays on it as the link a retry needs,
  // and it is inert there because every pass skips a record that has ended.
  it('never judges the setup of a record that has already ended or been lost', () => {
    const finished = setup({ life: 'ended', exitCode: 1, endedAt: 5 })
    for (const life of ['ended', 'lost'] as const)
      expect(forSession(Reconciler.plan([waiting({ life, endedAt: 5 }), finished], listing([])), 'p')).toEqual([])
  })

  describe('the before chain', () => {
    const cwd = 'C:\\worktrees\\fix'
    const steps: SessionRecordScriptStep[] = [
      { key: 'k-setup', scriptId: 'setup', name: 'setup', commands: [{ command: 'pnpm install', cwd }] },
      { key: 'k-codegen', scriptId: 'declared', name: 'codegen', commands: [{ command: 'pnpm codegen', cwd }] },
    ]

    function step(sessionId: string, overrides?: Partial<SessionRecord>): SessionRecord {
      return setup({
        sessionId,
        commands: steps[1].commands,
        scriptOf: { sessionId: 'p', phase: 'before', scriptId: 'declared', name: 'codegen', stepKey: 'k-codegen' },
        ...overrides,
      })
    }

    // One gate for the chain, judged once, in the words of the step its cursor names.
    it('judges the declared step the cursor names, once, and names it in the reason', () => {
      const changes = Reconciler.plan(
        [waiting({ pendingSetup: { setupSessionId: 'c', steps, cursor: 1 } }), step('c')],
        listing([runtime('c', { alive: false, exitCode: 2, exitedAt: 9_000 })]),
      )
      expect(forSession(changes, 'p')).toEqual([{
        kind: 'script-failed',
        sessionId: 'p',
        gate: 'before',
        reason: 'the codegen script exited with 2',
      }])
    })

    it('advances on a declared step that exited cleanly', () => {
      const changes = Reconciler.plan(
        [waiting({ pendingSetup: { setupSessionId: 'c', steps, cursor: 1 } }), step('c')],
        listing([runtime('c', { alive: false, exitCode: 0, exitedAt: 9_000 })]),
      )
      expect(forSession(changes, 'p')).toEqual([{ kind: 'script-succeeded', sessionId: 'p', gate: 'before' }])
    })

    /*
     * A client that died between the next step's write and the gate's advance: the new run is named by
     * nobody, so it is lost rather than launched, and the step before it is judged succeeded again,
     * which mints exactly one new run.
     */
    it('loses a step written before its gate moved, and judges the earlier step again', () => {
      const changes = Reconciler.plan(
        [
          waiting({ pendingSetup: { setupSessionId: 's', steps, cursor: 0 } }),
          setup({
            life: 'ended',
            exitCode: 0,
            endedAt: 9_000,
            pendingOperationId: undefined,
            pendingOperationKind: undefined,
          }),
          step('c'),
        ],
        listing([]),
      )
      expect(forSession(changes, 'p')).toEqual([{ kind: 'script-succeeded', sessionId: 'p', gate: 'before' }])
      expect(forSession(changes, 'c')).toEqual([{ kind: 'mark-lost', sessionId: 'c' }])
    })
  })

  describe('the after chain of a Finish', () => {
    const cwd = 'C:\\worktrees\\fix'
    const steps: SessionRecordScriptStep[] = [
      { key: 'k-lint', scriptId: 'declared', name: 'lint', commands: [{ command: 'pnpm lint', cwd }] },
      { key: 'k-tests', scriptId: 'declared', name: 'tests', commands: [{ command: 'pnpm test', cwd }] },
    ]

    /** A worktree session that ended and whose Finish press started its checks. */
    function finishing(overrides?: Partial<SessionRecord>): SessionRecord {
      return record('f', {
        life: 'ended',
        binding: null,
        exitCode: 0,
        endedAt: 5_000,
        finishChecks: { runId: 't', steps, cursor: 1, startedAt: 6_000 },
        ...overrides,
      })
    }

    function check(overrides?: Partial<SessionRecord>): SessionRecord {
      return record('t', {
        commands: steps[1].commands,
        scriptOf: { sessionId: 'f', phase: 'after', scriptId: 'declared', name: 'tests', stepKey: 'k-tests' },
        ...overrides,
      })
    }

    it('judges the check the cursor names, in its own words, while the session itself is ended', () => {
      const failed = Reconciler.plan([finishing(), check()], listing([runtime('t', { alive: false, exitCode: 1, exitedAt: 9_000 })]))
      expect(forSession(failed, 'f')).toEqual([{
        kind: 'script-failed',
        sessionId: 'f',
        gate: 'finish',
        reason: 'the tests check exited with 1',
      }])
      const passed = Reconciler.plan([finishing(), check()], listing([runtime('t', { alive: false, exitCode: 0, exitedAt: 9_000 })]))
      expect(forSession(passed, 'f')).toEqual([{ kind: 'script-succeeded', sessionId: 'f', gate: 'finish' }])
    })

    it('says nothing while the check runs, and nothing once the chain has its result', () => {
      expect(forSession(Reconciler.plan([finishing(), check()], listing([runtime('t')])), 'f')).toEqual([])
      const judged = finishing({ finishChecks: { runId: 't', steps, cursor: 1, startedAt: 6_000, result: { kind: 'failed', reason: 'x', at: 9_000 } } })
      expect(forSession(Reconciler.plan([judged, check({ life: 'ended', binding: null, exitCode: 1 })], listing([])), 'f')).toEqual([])
    })

    it('loses a check its chain no longer names, rather than launching it', () => {
      const unnamed = check({ life: 'starting', binding: null, pendingOperationId: 'op-u', pendingOperationKind: 'create', sessionId: 'u' })
      expect(forSession(Reconciler.plan([finishing(), check(), unnamed], listing([runtime('t')])), 'u'))
        .toEqual([{ kind: 'mark-lost', sessionId: 'u' }])
    })
  })

  describe('the merge resolver', () => {
    /** The rest of a pass is about other records; these tests are about the merge judgement alone. */
    function mergeChanges(changes: readonly ReconcileChange[]): readonly ReconcileChange[] {
      return changes.filter((change) =>
        (change.kind === 'script-succeeded' || change.kind === 'script-failed') && change.gate === 'merge')
    }

    /** The record being merged is `ended`, which the general loop skips - hence a pass of its own. */
    it('judges a resolver even though the session it belongs to is ended', () => {
      const changes = Reconciler.plan(
        [merging(), resolver({ life: 'ended', exitCode: 0, pendingOperationId: undefined,
          pendingOperationKind: undefined })],
        listing([]),
      )

      expect(changes).toContainEqual({ kind: 'script-succeeded', sessionId: 'm', gate: 'merge' })
    })

    it('says nothing about the merge while the resolver is still running', () => {
      expect(mergeChanges(Reconciler.plan([merging(), resolver()], listing([runtime('r')]))))
        .toEqual([])
    })

    it('reads a clean exit as resolved and any other as not', () => {
      expect(Reconciler.plan([merging(), resolver()], listing([runtime('r', { alive: false, exitCode: 0 })])))
        .toContainEqual({ kind: 'script-succeeded', sessionId: 'm', gate: 'merge' })

      const failed = Reconciler.plan(
        [merging(), resolver()],
        listing([runtime('r', { alive: false, exitCode: 1 })]),
      )
      expect(failed).toContainEqual({
        kind: 'script-failed',
        sessionId: 'm',
        gate: 'merge',
        reason: 'the resolver exited with 1',
      })
    })

    /** A stopped process is not a verdict on what it was doing; on POSIX it even reports 0. */
    it('reads a stopped resolver as a failure whatever it exited with', () => {
      const changes = Reconciler.plan(
        [merging(), resolver({ stopRequested: true })],
        listing([runtime('r', { alive: false, exitCode: 0 })]),
      )

      expect(changes).toContainEqual({
        kind: 'script-failed',
        sessionId: 'm',
        gate: 'merge',
        reason: 'its resolver was stopped',
        stopped: true,
      })
    })

    /** The crash window between the pointer write and the launch. */
    it('reads a resolver whose record is gone as a failure, leaving the manual path', () => {
      expect(Reconciler.plan([merging()], listing([]))).toContainEqual({
        kind: 'script-failed',
        sessionId: 'm',
        gate: 'merge',
        reason: 'its resolve session record is gone',
      })
    })

    /**
     * The resolver is `starting` with a pending pair and no runtime, so this pass is about replaying
     * ITS launch. Judging the merge now would end it over a launch being repeated as we speak.
     */
    it('waits while the resolver own launch is still being replayed', () => {
      const changes = Reconciler.plan([merging(), resolver()], listing([]))

      expect(mergeChanges(changes)).toEqual([])
      expect(changes).toContainEqual({
        kind: 'retry-launch',
        sessionId: 'r',
        operationId: 'op-r',
        operation: 'create',
      })
    })

    /**
     * The orphan guard of the install, asked of the resolver too: a parent whose merge was taken
     * back, or that names another resolver, waits for nothing this one would commit.
     */
    it('loses a starting resolver its session no longer names, rather than replaying it', () => {
      for (const parent of [
        merging({ worktreeMerge: { phase: 'resolving', startedAt: 1 } }),
        merging({ worktreeMerge: { phase: 'resolving', resolveSessionId: 'r2', startedAt: 1 } }),
        merging({ worktreeMerge: undefined }),
        null,
      ]) {
        const records = parent === null ? [resolver()] : [parent, resolver()]
        expect(forSession(Reconciler.plan(records, listing([])), 'r'))
          .toEqual([{ kind: 'mark-lost', sessionId: 'r' }])
      }
    })

    /** Judging again every two seconds would rewrite the same record for ever. */
    it('judges nothing once a failure is already written', () => {
      const decided = merging({
        worktreeMerge: {
          phase: 'resolving',
          resolveSessionId: 'r',
          startedAt: 1,
          failure: 'the resolver exited with 1',
        },
      })

      expect(mergeChanges(Reconciler.plan([decided], listing([])))).toEqual([])
    })

    it('judges nothing for a merge in any other phase', () => {
      for (const phase of ['base-merging', 'main-merging', 'tearing-down'] as const) {
        const other = merging({
          worktreeMerge: { phase, resolveSessionId: 'r', startedAt: 1 },
        })
        expect(mergeChanges(Reconciler.plan([other], listing([])))).toEqual([])
      }
    })

    describe('a resolver that is an agent task (D8)', () => {
      function task(overrides: Partial<AgentTaskRunState>): AgentTaskRunState {
        return { taskId: 'r', state: 'running', outcome: null, createdAt: 1, endedAt: null, nativeSessionId: 'native-r', ...overrides }
      }

      function planned(tasks: AgentTaskRunState[], records: SessionRecord[] = [merging()], now = 2): ReconcileChange[] {
        return Reconciler.plan(records, listing([]), now, 0, new Set(), new Set(), tasks)
      }

      it('waits while the task runs or waits for the person', () => {
        for (const state of ['starting', 'running', 'waiting-person'] as const)
          expect(mergeChanges(planned([task({ state })]))).toEqual([])
      })

      it('resumes the merge on completed and fails it with the task words otherwise', () => {
        expect(planned([task({ state: 'completed', outcome: { kind: 'completed', result: { summary: 'ok', resolvedPaths: ['a.ts'] } } })]))
          .toContainEqual({ kind: 'script-succeeded', sessionId: 'm', gate: 'merge' })
        expect(planned([task({ state: 'cancelled', outcome: { kind: 'cancelled', by: 'person' } })]))
          .toContainEqual({ kind: 'script-failed', sessionId: 'm', gate: 'merge', reason: 'its resolver was stopped', stopped: true })
        expect(planned([task({ state: 'interrupted', outcome: { kind: 'interrupted' } })]))
          .toContainEqual({ kind: 'script-failed', sessionId: 'm', gate: 'merge', reason: 'its resolver was interrupted when Jamat stopped' })
        expect(planned([task({ state: 'result-invalid', outcome: { kind: 'result-invalid', detail: 'no structured result came back', raw: 'done' } })]))
          .toContainEqual({ kind: 'script-failed', sessionId: 'm', gate: 'merge', reason: 'the resolver failed: no structured result came back' })
      })

      /** A hand-off terminal takes the task id: its record is the run from then on. */
      it('judges a handed-off task by the record of its terminal', () => {
        const handed = task({ state: 'handed-off', outcome: { kind: 'handed-off', sessionId: 'r' } })
        expect(mergeChanges(planned([handed], [merging(), resolver({ life: 'live', pendingOperationId: undefined, pendingOperationKind: undefined,
          binding: { hostInstanceId: 'host-1', generation: 1 } })]))).toEqual([{ kind: 'script-failed', sessionId: 'm', gate: 'merge',
          reason: 'its resolve session is not on the Host any more' }])
        expect(mergeChanges(planned([handed], [merging(), resolver({ life: 'ended', exitCode: 0, pendingOperationId: undefined, pendingOperationKind: undefined })])))
          .toEqual([{ kind: 'script-succeeded', sessionId: 'm', gate: 'merge' }])
      })

      /** U17: the interruption was judged and written, so a continued task that completes later changes no gate. */
      it('changes no gate when a continued task completes after its interruption was written', () => {
        const judged = merging({ worktreeMerge: { phase: 'resolving', resolveSessionId: 'r', startedAt: 1,
          failure: 'its resolver was interrupted when Jamat stopped' } })
        expect(mergeChanges(planned([task({ state: 'completed', outcome: { kind: 'completed', result: { summary: 'ok', resolvedPaths: [] } } })], [judged])))
          .toEqual([])
      })

      /** V27: the 20-minute limit of a Git merge resolver stops a task through the same change. */
      it('stops a resolver task still running after 20 minutes, and only then', () => {
        const limit = 20 * 60_000
        const stops = (changes: ReconcileChange[]) => changes.filter((change) => change.kind === 'stop-script-run')
        expect(stops(planned([task({ createdAt: 1 })], [merging()], limit))).toEqual([])
        expect(stops(planned([task({ createdAt: 1 })], [merging()], limit + 1))).toEqual([{ kind: 'stop-script-run', runId: 'r' }])
        expect(stops(planned([task({ createdAt: 1, state: 'completed', outcome: { kind: 'completed', result: null } })], [merging()], limit + 1))).toEqual([])
        expect(stops(planned([], [merging()], limit + 1))).toEqual([])
      })

      /** D13: the hand-off terminal of a resolver task is steered by the person, so the resolver's limit does not stop it. */
      it('never stops the hand-off terminal of a resolver task by the 20-minute limit', () => {
        const limit = 20 * 60_000
        const handed = task({ createdAt: 1, state: 'handed-off', outcome: { kind: 'handed-off', sessionId: 'r' } })
        const terminal = resolver({ life: 'live', createdAt: 1, pendingOperationId: undefined, pendingOperationKind: undefined,
          binding: { hostInstanceId: 'host-1', generation: 1 } })
        expect(planned([handed], [merging(), terminal], limit + 1).filter((change) => change.kind === 'stop-script-run')).toEqual([])
      })
    })
  })

  /**
   * Codex takes no id before it starts, so a `new` session only learns which conversation it is
   * having from the rollout it wrote. This decides when it is worth looking, and the whole of the
   * bound is data: the record's own fields and how old it is.
   */
  describe('a requested run', () => {
    function requested(overrides?: Partial<SessionRecord>): SessionRecord {
      return record('q', {
        life: 'starting',
        binding: null,
        pendingOperationId: 'op-q',
        pendingOperationKind: 'create',
        commands: [{ command: 'pnpm test', cwd: 'C:\w' }],
        scriptOf: { sessionId: 'p', phase: 'inner', scriptId: 'requested', name: 'tests' },
        ...overrides,
      })
    }

    // The session asked once; a launch found unanswered after a client restart runs for nobody.
    it('is marked lost rather than replayed, even while its parent runs', () => {
      expect(forSession(Reconciler.plan([record('p'), requested()], listing([runtime('p')])), 'q'))
        .toEqual([{ kind: 'mark-lost', sessionId: 'q' }])
      expect(forSession(Reconciler.plan([record('p', { life: 'ended' }), requested()], listing([])), 'q'))
        .toEqual([{ kind: 'mark-lost', sessionId: 'q' }])
    })

    it('is stopped once its parent no longer runs', () => {
      const run = requested({ life: 'live', binding: { hostInstanceId: 'host-1', generation: 1 }, pendingOperationId: undefined, pendingOperationKind: undefined })
      const changes = Reconciler.plan([record('p', { life: 'ended', binding: null }), run], listing([runtime('q')]))
      expect(changes.filter((change) => !('sessionId' in change)))
        .toEqual([{ kind: 'stop-script-run', runId: 'q' }])
      expect(Reconciler.plan([record('p'), run], listing([runtime('p'), runtime('q')]))
        .filter((change) => change.kind === 'stop-script-run')).toEqual([])
    })
  })

  describe('reading identity confirmations of the running agent', () => {
    function codex(overrides?: Partial<SessionRecord>): SessionRecord {
      return record('c', {
        kind: 'agent', createdAt: 1,
        agent: {agentId: 'codex', launchMode: 'new', identityLaunchId: 'launch'}, ...overrides,
      })
    }
    function asks(records: readonly SessionRecord[]): ReconcileChange[] {
      return Reconciler.plan(records, listing([runtime('c')]))
        .filter(change => change.kind === 'name-conversation')
    }
    it('continues reading the active launch even after an identity has been confirmed', () => {
      for (const launchMode of ['new', 'fork', 'resume', 'continue'] as const)
        expect(asks([codex({agent: {
          agentId: 'codex', launchMode, identityLaunchId: 'launch', nativeSessionId: 'native',
        }})])).toEqual([{kind: 'name-conversation', sessionId: 'c'}])
    })
    it('does not depend on the age of the session', () => {
      expect(asks([codex()])).toEqual([{kind: 'name-conversation', sessionId: 'c'}])
    })
    it('never guesses an identity for a legacy launch', () => {
      expect(asks([codex({agent: {agentId: 'codex', launchMode: 'new'}})])).toEqual([])
    })
    it('never reads an identity for a Claude launch without a generation, or for a shell', () => {
      expect(asks([codex({agent: {agentId: 'claude', launchMode: 'new'}})])).toEqual([])
      expect(asks([record('c')])).toEqual([])
    })
    // The status line relay names the conversation an interactive Claude really runs (UA1-J14-1).
    it('reads the running Claude conversation of a launch with a generation', () => {
      expect(asks([codex({agent: {agentId: 'claude', launchMode: 'new', nativeSessionId: 'c', identityLaunchId: 'launch'}})]))
        .toEqual([{kind: 'name-conversation', sessionId: 'c'}])
    })
    it('reads a live retained generation after a stop error even when selected and launch accounts match', () => {
      expect(asks([codex({ life: 'live', endedReason: 'stop refused', agent: {
        agentId: 'claude', launchMode: 'new', accountId: 'a', launchAccountId: 'a', identityLaunchId: 'launch',
      } })])).toEqual([{ kind: 'name-conversation', sessionId: 'c' }])
    })
    it('does not request late confirmations for an ordinary ended generation', () => {
      expect(asks([codex({ life: 'ended', endedReason: 'launch refused', agent: {
        agentId: 'claude', launchMode: 'new', accountId: 'a', launchAccountId: 'a', identityLaunchId: 'launch',
      } })])).toEqual([])
    })
    it('does not read an active launch when the Host has no runtime', () => {
      expect(Reconciler.plan([codex()], listing([]))
        .filter(change => change.kind === 'name-conversation')).toEqual([])
    })
  })

  /**
   * The removal of an SVN worktree once its process is gone. Judged over every record, because the
   * records it is about are ended or lost, which the general loop skips.
   */
  describe('the cleanup of an SVN worktree', () => {
    const start = 1_000_000

    function cleaning(overrides?: Partial<SessionRecord>): SessionRecord {
      return record('w', {
        life: 'ended',
        binding: null,
        exitReason: 'process-exit',
        endedAt: start - 60_000,
        worktree: {
          worktreePath: 'C:\\repo\\.worktrees\\014-fix',
          branch: 'https://svn.test/repo/trunk',
          baseCommit: 'r10',
          repositoryRoot: 'C:\\repo',
          kind: 'svn',
          directoryId: '1:2:3',
        },
        worktreeCleanup: { phase: 'pending', trigger: 'committed', requestedAt: 1, attempts: 0 },
        ...overrides,
      })
    }

    function action(overrides?: Partial<NonNullable<SessionRecord['svnAction']>>): NonNullable<SessionRecord['svnAction']> {
      return {
        kind: 'finish', actionId: 'a', stage: 'checks', runId: 'run', root: 'C:\\repo\\.worktrees\\014-fix', checks: [check],
        checkCursor: 0, rootCursor: 0, rounds: { incoming: 0, outOfDate: 0, lock: 0 }, evidence: [], requestedBy: 'window',
        startedAt: 1, ...overrides,
      }
    }

    const check: SessionRecordScriptStep = {
      key: 'k', scriptId: 'checks', name: 'tests', commands: [{ command: 'pnpm test', cwd: 'C:\\repo\\.worktrees\\014-fix' }],
    }

    function cleans(records: readonly SessionRecord[], now = start + 1_000, clientStartedAt = start): boolean {
      return Reconciler.plan(records, listing([]), now, clientStartedAt)
        .some((change) => change.kind === 'clean-worktree' && change.sessionId === 'w')
    }

    it('judges a pending cleanup once the process exited, was stopped or never spawned, or the record was lost', () => {
      expect(cleans([cleaning()])).toBe(true)
      expect(cleans([cleaning({ exitReason: 'stopped' })])).toBe(true)
      expect(cleans([cleaning({ exitReason: 'spawn-failed' })])).toBe(true)
      expect(cleans([cleaning({ life: 'lost', exitReason: undefined, endedAt: undefined })], start + 30_000)).toBe(true)
    })

    it('judges nothing while the process may still run', () => {
      expect(cleans([cleaning({ exitReason: 'host-lost' })])).toBe(false)
      expect(cleans([cleaning({ exitReason: undefined })])).toBe(false)
      expect(cleans([cleaning({ life: 'live', binding: { hostInstanceId: 'host-1', generation: 1 } })])).toBe(false)
    })

    it('waits thirty seconds after the end, and a lost record without an end thirty seconds after the start', () => {
      expect(cleans([cleaning({ endedAt: start - 29_000 })], start)).toBe(false)
      expect(cleans([cleaning({ endedAt: start - 29_000 })], start + 1_000)).toBe(true)
      expect(cleans([cleaning({ life: 'lost', endedAt: undefined })], start + 29_999)).toBe(false)
    })

    it('leaves a record that an SVN action or a pending launch holds, a kept one and a Git one alone', () => {
      // A waiting action holds the worktree too: the person decides with Finish again, Keep or Discard.
      expect(cleans([cleaning({ svnAction: action({ stage: 'removing' }) })])).toBe(false)
      expect(cleans([cleaning({ svnAction: action({ needs: { kind: 'review-cancelled', reason: 'no commit', at: 2 } }) })])).toBe(false)
      expect(cleans([cleaning({ pendingOperationId: 'op', pendingOperationKind: 'reopen' })])).toBe(false)
      expect(cleans([cleaning({ worktreeCleanup: { phase: 'kept', trigger: 'committed', reason: '1 change', requestedAt: 1, attempts: 1 } })])).toBe(false)
      const git = cleaning()
      expect(cleans([{ ...git, worktree: { ...git.worktree!, kind: 'git' } }])).toBe(false)
      expect(cleans([cleaning({ worktreeCleanup: undefined })])).toBe(false)
    })

    // Between two checks no run is live, and the next one is about to start in the worktree.
    it('waits while the checks of a Finish run, and judges once they have a result', () => {
      const steps: SessionRecordScriptStep[] = [
        { key: 'k', scriptId: 'declared', name: 'tests', commands: [{ command: 'pnpm test', cwd: 'C:\\repo\\.worktrees\\014-fix' }] },
      ]
      expect(cleans([cleaning({ finishChecks: { runId: 'gone', steps, cursor: 0, startedAt: 1 } })])).toBe(false)
      expect(cleans([cleaning({ finishChecks: { runId: 'gone', steps, cursor: 0, startedAt: 1, result: { kind: 'failed', reason: 'x', at: 2 } } })]))
        .toBe(true)
    })

    // Removed with the main-copy landing: a 3.10 `unlanded` reason waits no ten minutes any more.
    it('paces a legacy unlanded reason like any other attempt', () => {
      const waiting = cleaning({ worktreeCleanup: {
        phase: 'pending', trigger: 'committed', reason: 'unlanded r12: a.txt', requestedAt: 1, attempts: 1, lastAttemptAt: start + 1_000,
      } })
      expect(cleans([waiting], start + 2_000)).toBe(true)
    })

    it('judges nothing without an answer from the Host', () => {
      expect(Reconciler.plan([cleaning()], null, start + 1_000, start)).toEqual([])
    })

    describe('an SVN action', () => {
      const parent = (overrides?: Partial<NonNullable<SessionRecord['svnAction']>>): SessionRecord =>
        cleaning({ worktreeCleanup: undefined, svnAction: action(overrides) })
      const run = (overrides?: Partial<SessionRecord>): SessionRecord => record('run', {
        life: 'ended', binding: null, exitCode: 0, exitReason: 'process-exit', endedAt: start,
        commands: check.commands, scriptOf: { sessionId: 'w', phase: 'after', scriptId: 'checks', name: 'tests', stepKey: 'k' },
        ...overrides,
      })
      const plan = (records: readonly SessionRecord[], now = start + 1_000, held: ReadonlySet<string> = new Set()) =>
        Reconciler.plan(records, listing([]), now, start, held)
          .filter((change) => change.kind === 'script-succeeded' || change.kind === 'script-failed' || change.kind === 'svn-action-due')

      it('judges the run of a run stage through the action gate, whatever life its parent has', () => {
        expect(plan([parent(), run()])).toEqual([{ kind: 'script-succeeded', sessionId: 'w', gate: 'action' }])
        expect(plan([parent(), run({ exitCode: 1 })]))
          .toEqual([{ kind: 'script-failed', sessionId: 'w', gate: 'action', reason: 'the tests check ended with 1' }])
        expect(plan([cleaning({ life: 'live', binding: { hostInstanceId: 'host-1', generation: 1 }, worktreeCleanup: undefined, svnAction: action() }), run()]))
          .toEqual([{ kind: 'script-succeeded', sessionId: 'w', gate: 'action' }])
      })

      it('judges nothing once a verdict is written, the person is asked or a relaunch waits; a written verdict is due', () => {
        expect(plan([parent({ verdict: { kind: 'succeeded', exitCode: 0 } }), run()])).toEqual([{ kind: 'svn-action-due', sessionId: 'w' }])
        expect(plan([parent({ needs: { kind: 'check-failed', reason: 'x', at: 2 } }), run()])).toEqual([])
        expect(plan([parent({ stage: 'updating', retryAt: start + 2_000 }), run()])).toEqual([])
        expect(plan([parent({ stage: 'updating', retryAt: start + 2_000 }), run()], start + 2_000)).toEqual([{ kind: 'svn-action-due', sessionId: 'w' }])
      })

      it('asks for a client stage on every pass, unless a drive of this process holds it', () => {
        for (const stage of ['stopping', 'evidence', 'removing', 'recording'] as const)
          expect(plan([parent({ stage })])).toEqual([{ kind: 'svn-action-due', sessionId: 'w' }])
        expect(plan([parent({ stage: 'removing' })], start + 1_000, new Set(['w']))).toEqual([])
      })

      it('judges a resolver through the action gate, and asks for its stop once it ran past 20 minutes', () => {
        const resolver = (overrides?: Partial<SessionRecord>): SessionRecord => record('run', {
          kind: 'agent', agent: { agentId: 'claude', launchMode: 'new', oneShot: true, permission: 'accept-edits' },
          scriptOf: { sessionId: 'w', phase: 'after', scriptId: 'svn-resolve', name: 'resolver' }, ...overrides,
        })
        const resolving = (overrides?: Partial<NonNullable<SessionRecord['svnAction']>>): SessionRecord =>
          parent({ stage: 'resolving', conflicts: { paths: ['a.txt'], before: ['a.txt'], at: start }, resolverSpent: true, ...overrides })
        const live = resolver({ life: 'live', binding: { hostInstanceId: 'host-1', generation: 1 } })
        const running = listing([runtime('run')])
        const due = (records: readonly SessionRecord[], now: number, held: ReadonlySet<string> = new Set()) =>
          Reconciler.plan(records, running, now, start, held).filter((change) => change.kind === 'svn-action-due')

        expect(plan([resolving(), resolver({ life: 'ended', binding: null, exitCode: 1, exitReason: 'process-exit', endedAt: start })]))
          .toEqual([{ kind: 'script-failed', sessionId: 'w', gate: 'action', reason: 'the resolver ended with 1' }])
        expect(due([resolving(), live], start + 20 * 60_000 - 1)).toEqual([])
        expect(due([resolving(), live], start + 20 * 60_000)).toEqual([{ kind: 'svn-action-due', sessionId: 'w' }])
        expect(due([resolving(), live], start + 20 * 60_000 + 1, new Set(['w']))).toEqual([])
        expect(due([resolving({ needs: { kind: 'resolver-failed', reason: 'x', at: 2 } }), live], start + 20 * 60_000 + 1)).toEqual([])
      })
    })

    describe('after a failed setup of a session removed when it ends', () => {
      function failedSetup(): SessionRecord {
        return cleaning({
          exitReason: undefined,
          endedAt: start,
          endedReason: 'setup failed: exit 1',
          pendingSetup: { setupSessionId: 'i' },
          worktreeCleanup: { phase: 'pending', trigger: 'remove-when-ended', requestedAt: 1, attempts: 0 },
        })
      }

      function install(overrides?: Partial<SessionRecord>): SessionRecord {
        return record('i', {
          life: 'ended', binding: null, exitCode: 1, exitReason: 'process-exit', endedAt: start - 1_000,
          commands: [{ command: 'pnpm install', cwd: 'C:\\repo\\.worktrees\\014-fix' }],
          scriptOf: { sessionId: 'w', phase: 'before', scriptId: 'setup', name: 'setup' },
          ...overrides,
        })
      }

      it('judges the worktree thirty seconds after the failure, not before', () => {
        expect(cleans([failedSetup(), install()], start + 29_999)).toBe(false)
        expect(cleans([failedSetup(), install()], start + 30_000)).toBe(true)
      })

      it('waits while its install may still run', () => {
        expect(cleans([failedSetup(), install({ exitReason: 'host-lost' })], start + 30_000)).toBe(false)
        expect(cleans([failedSetup(), install({ life: 'live', binding: { hostInstanceId: 'host-1', generation: 1 } })], start + 30_000))
          .toBe(false)
      })
    })
  })

  it('coerces an unknown future exitReason at the wire seam and continues reconciling every session (WS-RCV-05)', () => {
    const changes = Reconciler.plan(
      [
        record('unknown-exit'),
        record('known-exit'),
        record('still-live', { binding: { hostInstanceId: 'host-1', generation: 1 } }),
      ],
      listing([
        runtime('unknown-exit', {
          alive: false,
          exitCode: 42,
          exitedAt: 9_000,
          exitReason: 'future-host-reason' as unknown as RuntimeSessionInfo['exitReason'],
        }),
        runtime('known-exit', {
          alive: false,
          exitCode: 0,
          exitedAt: 9_100,
          exitReason: 'stopped',
        }),
        runtime('still-live', { alive: true, generation: 2 }),
      ]),
    )
    expect(forSession(changes, 'unknown-exit')).toEqual([{
      kind: 'mark-ended',
      sessionId: 'unknown-exit',
      binding: { hostInstanceId: 'host-1', generation: 1 },
      exitCode: 42,
      exitReason: undefined,
      endedAt: 9_000,
    }])
    expect(forSession(changes, 'known-exit')).toEqual([{
      kind: 'mark-ended',
      sessionId: 'known-exit',
      binding: { hostInstanceId: 'host-1', generation: 1 },
      exitCode: 0,
      exitReason: 'stopped',
      endedAt: 9_100,
    }])
    expect(forSession(changes, 'still-live')).toEqual([{
      kind: 'bind-live',
      sessionId: 'still-live',
      binding: { hostInstanceId: 'host-1', generation: 2 },
    }])
  })
})
