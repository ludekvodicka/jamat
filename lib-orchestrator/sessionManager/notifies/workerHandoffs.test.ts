import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { finishTestRecords } from '../../worktrees/worktreeTesting'
import { SessionNotifier } from './sessionNotifier'
import { WorkerHandoffs } from './workerHandoffs'

const call = (_record: unknown, args: readonly string[]) => WorkerHandoffs.lineOf('node', ['/custom/cli.mjs'], args, 'posix')

describe('WorkerHandoffs', () => {
  it('ignores a removed session during handoff and redelivery', async () => {
    const h = await finishTestRecords()
    const source = new WorkerHandoffs(() => h.records, call)
    await source.conflicts('removed')
    await source.redeliver('removed')
    expect(source.pending()).toEqual([])
  })

  it('persists one worker delivery for two conflicts, including saved paths and exact settlement calls', async () => {
    const h = await finishTestRecords({ syncConflictSet: { readAt: 5, baseRevision: 1, revision: 2, more: 0,
      entries: ['a', 'b'].map((path) => ({ path, kind: 'text', shape: 'text-overlap', state: 'agent', options: ['merged'], facts: {}, saved: `/saved/${path}` })) } })
    const source = new WorkerHandoffs(() => h.records, call)
    await source.conflicts('worker')
    await source.conflicts('worker')
    expect(source.pending()).toHaveLength(1)
    expect(source.pending()[0]).toMatchObject({ sessionId: 'worker' })
    expect(source.pending()[0].text).toContain('2 conflicts wait for the worker')
    expect(source.pending()[0].text).toContain("'sessions' 'resolve-conflict' '--self' '--path' 'b' '--option' 'merged'")
    expect(source.pending()[0].text).toContain('/saved/a')
    expect(source.pending()[0].text).toContain("settle them all in one call: 'node' '/custom/cli.mjs' 'sessions' 'resolve-conflict' '--self' '--all' '--option' 'merged'")
    const reloaded = new WorkerHandoffs(() => null, call)
    expect(reloaded.pending()).toEqual([])
    const loaded = await h.reload()
    expect(new WorkerHandoffs(() => loaded, call).pending()).toEqual(source.pending())
  })

  it('retains permission-prompt refusals for the shared notifier retry and settles only the current id', async () => {
    const h = await finishTestRecords()
    const source = new WorkerHandoffs(() => h.records, call)
    await source.enqueue('worker', 'one', 'Repair')
    const id = source.pending()[0].id
    await source.note([id], 'attempted', 5)
    expect(source.pending()[0].attempts).toBe(1)
    await source.enqueue('worker', 'two', 'Repair next')
    await source.note([id], 'delivered', 7)
    expect(source.pending()).toHaveLength(1)
    await source.note([source.pending()[0].id], 'delivered', 8)
    expect(source.pending()).toEqual([])
  })

  it('delivers waitHelper.handoff to a live helper terminal, retries over drafts, survives reload, and filters once wait changes or helper ends', async () => {
    const h = await finishTestRecords({
      actionId: 'act-1',
      phase: 'waiting',
      step: 'checking',
      wait: { kind: 'checks-failed', reason: 'lint failed', at: 200 },
      waitHelper: {
        sessionId: 'helper-1',
        actionId: 'act-1',
        waitAt: 200,
        originWaitAt: 100,
        briefWaitAt: 200,
        briefWaitKind: 'checks-failed',
        waitKind: 'checks-failed',
        handoff: { id: 'wh-1', key: 'wait-helper:act-1:200', text: 'Read updated brief', at: 200, attempts: 0, state: 'pending' },
      },
    })
    await h.records.put({
      sessionId: 'helper-1',
      kind: 'agent',
      title: 'Solve wt',
      createdAt: 100,
      life: 'live',
      binding: null,
      directory: { mode: 'adHoc', path: h.records.get('worker')!.worktree!.worktreePath },
      parent: { sessionId: 'worker', kind: 'worker' },
      agent: { agentId: 'antigravity', launchMode: 'new' },
    })
    const source = new WorkerHandoffs(() => h.records, call)
    expect(source.pending()).toEqual([{ id: 'wh-1', key: 'wait-helper:act-1:200', text: 'Read updated brief', at: 200, attempts: 0, state: 'pending', sessionId: 'helper-1' }])
    // Draft refusal increments attempts without losing the pending handoff, and survives reload.
    await source.note(['wh-1'], 'attempted', 210)
    const reloaded = await h.reload()
    expect(new WorkerHandoffs(() => reloaded, call).pending()).toMatchObject([{ id: 'wh-1', sessionId: 'helper-1', attempts: 1 }])
    // Settling marks it delivered.
    await source.note(['wh-1'], 'delivered', 220)
    expect(source.pending()).toEqual([])

    // Pending handoff stops applying when helper ends or wait moves on.
    await h.records.update('worker', (record) => ({ ...record, worktreeLifecycle: { ...record.worktreeLifecycle!,
      waitHelper: { ...record.worktreeLifecycle!.waitHelper!, handoff: { id: 'wh-2', key: 'wait-helper:act-1:200', text: 'Read again', at: 230, attempts: 0, state: 'pending' } } } }))
    expect(source.pending()).toHaveLength(1)
    await h.records.update('helper-1', (record) => ({ ...record, life: 'ended' }))
    expect(source.pending()).toEqual([])
    await h.records.update('helper-1', (record) => ({ ...record, life: 'live' }))
    expect(source.pending()).toHaveLength(1)
    await h.records.update('worker', (record) => ({ ...record, worktreeLifecycle: { ...record.worktreeLifecycle!, phase: 'finishing', wait: undefined } }))
    expect(source.pending()).toEqual([])
  })

  it('delivers waitHelper.handoff through SessionNotifier only when the composer is empty, retrying over a user draft', async () => {
    const h = await finishTestRecords({
      actionId: 'act-1',
      phase: 'waiting',
      step: 'checking',
      wait: { kind: 'checks-failed', reason: 'lint failed', at: 1_000 },
      waitHelper: {
        sessionId: 'helper-1',
        actionId: 'act-1',
        waitAt: 1_000,
        originWaitAt: 500,
        briefWaitAt: 1_000,
        briefWaitKind: 'checks-failed',
        waitKind: 'checks-failed',
        handoff: { id: 'wh-draft', key: 'wait-helper:act-1:1000', text: 'Read updated brief', at: 1_000, attempts: 0, state: 'pending' },
      },
    })
    await h.records.put({
      sessionId: 'helper-1', kind: 'agent', title: 'Solve wt', createdAt: 500, life: 'live', binding: null,
      directory: { mode: 'adHoc', path: h.records.get('worker')!.worktree!.worktreePath },
      parent: { sessionId: 'worker', kind: 'worker' }, agent: { agentId: 'antigravity', launchMode: 'new' },
    })
    let now = 1_000
    let hasUserDraft = true
    const delivered: Array<{ sessionId: string; text: string }> = []
    const source = new WorkerHandoffs(() => h.records, call)
    const notifier = new SessionNotifier({
      sources: [source],
      watch: { watched: () => [], observe: async () => {} },
      sessions: () => [],
      groups: () => new Map(),
      port: {
        deliver: async (sessionId, text) => {
          if (hasUserDraft) return { kind: 'deferred', reason: 'transient' }
          delivered.push({ sessionId, text })
          return 'delivered'
        },
        taken: async () => true,
        holding: vi.fn(),
        composerState: async () => hasUserDraft ? 'text' : 'empty',
        readDraft: async () => ({ ok: true, draft: hasUserDraft ? 'draft' : null }),
        clearDraft: async () => ({ ok: true }),
      },
      now: () => now,
      report: () => {},
    })
    // First pass sees a half-typed user draft: does not submit, records attempt 1.
    await notifier.tick()
    expect(delivered).toEqual([])
    expect(source.pending()).toMatchObject([{ id: 'wh-draft', sessionId: 'helper-1', attempts: 1 }])
    // After the retry interval with an empty composer, delivers once and settles.
    hasUserDraft = false
    now += 60_000
    await notifier.tick()
    expect(delivered).toEqual([{ sessionId: 'helper-1', text: 'Read updated brief' }])
    expect(source.pending()).toEqual([])
  })

  it('quotes literal shell metacharacters and names the worker client executable', async () => {
    const path = "weird ' $(touch nope) `literal`.txt"
    const bash = WorkerHandoffs.lineOf('node', ['/custom/cli.mjs'], WorkerHandoffs.settlementArgsOf(path, 'merged'), 'posix')
    expect(bash).toContain("'weird '\\'' $(touch nope) `literal`.txt'")
    expect(bash).toContain("'node' '/custom/cli.mjs'")
    const codex = WorkerHandoffs.lineOf('node.exe', ['/custom/cli.mjs'], WorkerHandoffs.settlementArgsOf(path, 'merged'), 'powershell')
    expect(codex).toContain("& 'node.exe' '/custom/cli.mjs'")
    expect(codex).toContain("'weird '' $(touch nope) `literal`.txt'")
  })

  it('names the kind of a path that holds a text and a property conflict (UA1-J05-1)', () => {
    expect(WorkerHandoffs.lineOf('node', ['/cli.mjs'], WorkerHandoffs.settlementArgsOf('src/both.txt', 'merged', 'text'), 'posix'))
      .toBe("'node' '/cli.mjs' 'sessions' 'resolve-conflict' '--self' '--path' 'src/both.txt' '--kind' 'text' '--option' 'merged'")
  })

  it('redelivers a current conflict purpose but filters settlement and a later action', async () => {
    const h = await finishTestRecords({ syncConflictSet: { readAt: 5, baseRevision: 1, revision: 2, more: 0,
      entries: [{ path: 'a', kind: 'text', shape: 'unrecognized', state: 'agent', options: ['merged'], facts: {} }] } })
    const source = new WorkerHandoffs(() => h.records, call)
    await source.conflicts('worker')
    const first = source.pending()[0]
    await source.note([first.id], 'delivered', 10)
    await h.records.update('worker', (record) => ({ ...record, worktreeLifecycle: { ...record.worktreeLifecycle!,
      handoff: { ...record.worktreeLifecycle!.handoff!, at: 1 } } }))
    await source.redeliver('worker')
    expect(h.records.get('worker')?.worktreeLifecycle?.handoff?.key).toBe('conflicts:finish:5')
    expect(source.pending()[0].id).not.toBe(first.id)
    // The resumed conversation holds the first turn; delivery looks for one written since `at`.
    expect(source.pending()[0].at).toBeGreaterThan(1)
    await h.records.update('worker', (record) => ({ ...record, worktreeLifecycle: { ...record.worktreeLifecycle!, step: 'reviewing' } }))
    await source.redeliver('worker')
    expect(source.pending()).toEqual([])
    await h.records.update('worker', (record) => ({ ...record, worktreeLifecycle: { ...record.worktreeLifecycle!, step: 'worker-resolving', actionId: 'new' } }))
    expect(source.pending()).toEqual([])
  })

  it('holds a pending conflict handoff while a merger works on the paths, and delivers it after the merger ended', async () => {
    const h = await finishTestRecords({ syncConflictSet: { readAt: 5, baseRevision: 1, revision: 2, more: 0,
      entries: [{ path: 'a', kind: 'text', shape: 'text-overlap', state: 'agent', options: ['merged'], facts: {} }] } })
    const source = new WorkerHandoffs(() => h.records, call)
    await source.conflicts('worker')
    const merger = { runId: 'm', setAt: 5, startedAt: 6 }
    await h.records.update('worker', (record) => ({ ...record, worktreeLifecycle: { ...record.worktreeLifecycle!,
      execution: { root: 'R:/w', checks: [], checkCursor: 0, rootCursor: 0, evidence: [], requestedBy: 'window', startedAt: 1, ...record.worktreeLifecycle!.execution, merger } } }))
    expect(source.pending()).toEqual([])
    await h.records.update('worker', (record) => ({ ...record, worktreeLifecycle: { ...record.worktreeLifecycle!,
      execution: { ...record.worktreeLifecycle!.execution!, merger: { ...merger, endedAt: 7 } } } }))
    expect(source.pending()).toHaveLength(1)
  })

  it('ties a resume to its action, so an older resume never holds a later Finish (UA1-J13-1)', async () => {
    const h = await finishTestRecords()
    const source = new WorkerHandoffs(() => h.records, call)
    await source.redeliver('worker')
    const resume = h.records.get('worker')!.worktreeLifecycle!.handoff!
    expect(resume.key).toBe('resume:finish')
    expect(source.pending()).toMatchObject([{ id: resume.id }])
    await h.records.update('worker', (record) => ({ ...record, worktreeLifecycle: { ...record.worktreeLifecycle!, actionId: 'later' } }))
    expect(source.pending()).toEqual([])
    await source.redeliver('worker')
    expect(h.records.get('worker')?.worktreeLifecycle?.handoff?.key).toBe('resume:later')
    expect(source.pending()).toHaveLength(1)
  })

  // A worker cannot run a command the brief only names (UA1-J14-3): each handoff gives the exact line.
  it('gives the runnable command that reads the current step in a resume', async () => {
    const h = await finishTestRecords()
    const source = new WorkerHandoffs(() => h.records, call)
    await source.redeliver('worker')
    const text = source.pending()[0].text
    expect(text.split('\n')[0]).toBe('Continue the interrupted worktree task in this conversation.')
    expect(text).toContain("'node' '/custom/cli.mjs' 'sessions' 'worktree' '--self'")
  })

  it('gives the retained log and the runnable command that proposes again after failed checks', async () => {
    const h = await finishTestRecords({ phase: 'active', step: undefined, checks: { passed: false, at: 10, logPath: '/logs/full.log', overridden: false, configured: true } })
    const source = new WorkerHandoffs(() => h.records, call)
    await source.checksFailed('worker', 10, '/logs/full.log')
    const handoff = source.pending()[0]
    expect(h.records.get('worker')?.worktreeLifecycle?.handoff?.key).toBe('checks:10')
    expect(handoff.text.split('\n')[0]).toBe('Checks failed. Repair the worktree, then propose it again.')
    expect(handoff.text).toContain('/logs/full.log')
    expect(handoff.text).toContain("'node' '/custom/cli.mjs' 'commit' 'propose' '--self' '--message-file' MESSAGE_FILE")
  })

  // Mirabia 113: the review opened without a message and nothing asked the worker for one (2026-10-30).
  it('asks the live worker once per action for the message of a review that opened without one', async () => {
    const h = await finishTestRecords({ step: 'reviewing' })
    const tree = h.records.get('worker')!.worktree!.worktreePath
    const source = new WorkerHandoffs(() => h.records, call)
    const rows = [{ root: tree, repositoryName: 'applications_cvut', expectedPrefix: '[applications_cvut]' },
      { root: join(tree, 'shared', 'library'), repositoryName: 'shared_library', expectedPrefix: '[shared_library]' }]
    await source.messageWanted('worker', rows)
    const handoff = h.records.get('worker')!.worktreeLifecycle!.handoff!
    expect(handoff.key).toBe('message:finish')
    expect(handoff.text.split('\n')[0]).toBe('Finish waits for your commit message. Write it, then propose it.')
    expect(handoff.text).toContain("'node' '/custom/cli.mjs' 'commit' 'propose' '--self' '--message-file' MESSAGE_FILE")
    expect(handoff.text).toContain('applications_cvut: start the message with [applications_cvut]')
    expect(handoff.text).toContain('shared_library (external "shared/library"): start the message with [shared_library] and add --directory "shared/library"')
    expect(source.pending()).toHaveLength(1)
    await source.note([handoff.id], 'delivered', 5)
    await source.messageWanted('worker', rows)
    expect(source.pending()).toEqual([])
    expect(h.records.get('worker')!.worktreeLifecycle!.handoff!.id).toBe(handoff.id)
  })

  it('stops the message request once the review is left and asks no worker that is not live', async () => {
    const h = await finishTestRecords({ step: 'reviewing' })
    const tree = h.records.get('worker')!.worktree!.worktreePath
    const source = new WorkerHandoffs(() => h.records, call)
    await source.messageWanted('worker', [{ root: tree, repositoryName: 'app', expectedPrefix: '[app]' }])
    await h.records.update('worker', (record) => ({ ...record, worktreeLifecycle: { ...record.worktreeLifecycle!, phase: 'active', step: undefined } }))
    expect(source.pending()).toEqual([])
    const ended = await finishTestRecords({ step: 'reviewing' })
    await ended.records.update('worker', (record) => ({ ...record, life: 'ended' }))
    await new WorkerHandoffs(() => ended.records, call).messageWanted('worker', [{ root: tree, repositoryName: 'app', expectedPrefix: '[app]' }])
    expect(ended.records.get('worker')!.worktreeLifecycle!.handoff).toBeUndefined()
  })

  it('still hands over a resume and a check failure when this client cannot name its CLI', async () => {
    const h = await finishTestRecords()
    const source = new WorkerHandoffs(() => h.records, () => { throw new Error('The packaged Jamat CLI is missing: X') })
    await source.redeliver('worker')
    expect(source.pending()[0].text).toContain('jamat-v3 sessions worktree --self (this client could not name its Jamat CLI: The packaged Jamat CLI is missing: X)')
  })

  it('names the runnable conflicts listing where a conflict brief points the worker to it', async () => {
    const h = await finishTestRecords({ syncConflictSet: { readAt: 5, baseRevision: 1, revision: 2, more: 3,
      entries: [{ path: 'a', kind: 'text', shape: 'text-overlap', state: 'agent', options: ['merged'], facts: {} }] } })
    const source = new WorkerHandoffs(() => h.records, call)
    await source.conflicts('worker')
    expect(source.pending()[0].text).toContain("'node' '/custom/cli.mjs' 'sessions' 'conflicts' '--self'")
    expect(source.pending()[0].text).not.toMatch(/(^|[^'])sessions conflicts --self/)
  })

  // The worker's launch allows these lines and nothing else, so every line a handoff gives must be one of them (UA1-J14R-2).
  it('gives only command lines its allowed forms cover', async () => {
    const allowed = WorkerHandoffs.linesOf((args) => call(null, args))
    expect(allowed).toEqual(["'node' '/custom/cli.mjs' 'sessions' 'worktree' '--self'", "'node' '/custom/cli.mjs' 'sessions' 'conflicts' '--self'",
      "'node' '/custom/cli.mjs' 'sessions' 'resolve-conflict' '--self'", "'node' '/custom/cli.mjs' 'commit' 'propose' '--self' '--message-file'"])
    const h = await finishTestRecords({ checks: { passed: false, at: 10, logPath: '/logs/full.log', overridden: false, configured: true },
      syncConflictSet: { readAt: 5, baseRevision: 1, revision: 2, more: 3,
        entries: [{ path: 'a b', kind: 'text', shape: 'text-overlap', state: 'agent', options: ['merged'], facts: {} }] } })
    const source = new WorkerHandoffs(() => h.records, call)
    const texts: string[] = []
    await source.conflicts('worker')
    texts.push(h.records.get('worker')!.worktreeLifecycle!.handoff!.text)
    await source.checksFailed('worker', 10, '/logs/full.log')
    texts.push(h.records.get('worker')!.worktreeLifecycle!.handoff!.text)
    await h.records.update('worker', (record) => ({ ...record, worktreeLifecycle: { ...record.worktreeLifecycle!, handoff: undefined } }))
    await source.redeliver('worker')
    texts.push(h.records.get('worker')!.worktreeLifecycle!.handoff!.text)
    const lines = texts.flatMap((text) => text.split('\n')).flatMap((line) => {
      const at = line.indexOf("'node' '/custom/cli.mjs'")
      return at < 0 ? [] : [line.slice(at)]
    })
    expect(lines.length).toBeGreaterThanOrEqual(4)
    for (const line of lines) expect(allowed.some((form) => line.startsWith(form))).toBe(true)
  })

  it('delivers the configured caller text while retaining the source reason across reload and retry', async () => {
    const h = await finishTestRecords()
    await h.records.update('worker', (record) => ({ ...record, worktree: { ...record.worktree!, caller: { notify: { sessionId: 'caller', text: 'Done' } } } }))
    const source = new WorkerHandoffs(() => h.records, call)
    await source.notifyCaller('worker', 'Worker resumed')
    expect(source.pending()).toMatchObject([{ sessionId: 'caller', text: 'Done' }])
    expect(h.records.get('worker')?.worktreeLifecycle?.workerNotice?.text).toBe('Worker resumed')
    const persisted = new WorkerHandoffs(() => null, call)
    expect(persisted.pending()).toEqual([])
    const loaded = await h.reload()
    expect(new WorkerHandoffs(() => loaded, call).pending()).toMatchObject([{ sessionId: 'caller', text: 'Done' }])
    expect(loaded.get('worker')?.worktreeLifecycle?.workerNotice?.text).toBe('Worker resumed')
    await source.note([source.pending()[0].id], 'attempted', 10)
    expect(source.pending()).toMatchObject([{ text: 'Done', attempts: 1 }])
    await source.note([source.pending()[0].id], 'delivered', 20)
    expect(source.pending()).toEqual([])
  })

  it('lists every admitted option, keep-mine too, and says the choice is up to the worker (2026-12-04)', async () => {
    const h = await finishTestRecords({ syncConflictSet: { readAt: 5, baseRevision: 414, revision: 425, more: 0,
      entries: [{ path: 'AppWorkerAgentUi/renderer/flows', kind: 'tree', shape: 'delete-vs-edit', state: 'person',
        options: ['keep-both', 'keep-mine'],
        facts: { reason: 'moved-away', action: 'edited', localKind: 'dir', incomingKind: 'dir', movedTo: 'AppWorkerAgentUi/renderer/job' } }] } })
    const source = new WorkerHandoffs(() => h.records, call)
    await source.conflicts('worker', 'delegated-1')
    const pending = source.pending()
    expect(pending).toHaveLength(1)
    expect(pending[0].text).toContain('Every listed option is yours, keep-mine and take-incoming too')
    expect(pending[0].text).toContain("'--option' 'keep-both'")
    expect(pending[0].text).toContain("'--option' 'keep-mine'")
  })
})
