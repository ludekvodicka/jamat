import { describe, expect, it, vi } from 'vitest'
import type { RuntimeLaunchSpec, RuntimeMutationAck, RuntimeRef, RuntimeResult } from '../../app-host/app/wire/hostWire.js'
import { AgentAccounts, type StoredAccount } from '../agentAccounts/agentAccounts'
import { WorkerReady } from '../worktrees/worktreeFinish'
import { SyncStep } from '../worktrees/worktreeFinish'
import { FinishDriver } from '../worktrees/finish/finishDriver'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { HostDescriptorPaths } from '../hostClient/hostDescriptorPaths'
import { CommandInvoker } from '../shared/commandInvoker'
import { OrchestratorPaths } from '../shared/orchestratorPaths'
import { SvnInvoker } from '../svn/svnInvoker'
import type { SessionRecord } from './records/sessionRecord.types'
import type { SessionLimitRecoveryInfo } from '../limitRecovery/limitRecoveryApi.types'
import { SessionManager, type SessionManagerDeps } from './sessionManager'
import { createSessionManagerFixture, type World, type Client } from './fixtures/sessionManagerFixture'

describe('lib-orchestrator/sessionManager/sessionManager', () => {
  const { runtime, writable, reconciled, virtualClock, world, clientOf, valueOf, replacementHost, sessionOf, seedRecords, recordOf, storedRecord, handleStop } = createSessionManagerFixture()

  it('creates the worktree of a group member directory as the group, with a local checkout run, and updates the group from a member', { timeout: 60_000 }, async (runner) => {
    const context = await world()
    const repository = join(context.root, 'repository')
    const created = await new CommandInvoker().run({ command: 'svnadmin', args: ['create', repository], cwd: context.root, env: process.env })
    if (created.failure !== null || created.code !== 0) return runner.skip()
    const svn = new SvnInvoker()
    const run = async (cwd: string, args: string[]): Promise<string> => {
      const outcome = await svn.run(cwd, [args[0], '--non-interactive', ...args.slice(1)])
      expect(outcome.code, outcome.stderr).toBe(0)
      return outcome.stdout
    }
    const url = pathToFileURL(repository).href
    await run(context.root, ['mkdir', '--parents', '--username', 'fixture', '-m', 'layout', '--', `${url}/Group/Member/src`])
    const group = join(context.root, 'Group')
    await run(context.root, ['checkout', '-q', '--', `${url}/Group`, group])
    await run(group, ['propset', 'svn:global-ignores', '.worktrees', '--', '.'])
    writeFileSync(join(group, '.appgroup'), '{"kind":"product"}')
    const directory = join(group, 'Member', 'src')
    context.publishDescriptor()
    const client = clientOf(context)
    await client.start()
    await writable(client)

    const session = valueOf(await client.manager.createSession({ kind: 'shell', directory: { mode: 'adHoc', path: directory }, worktree: { slug: 'fix' } }))
    const stored = storedRecord(context, session.sessionId)
    const worktreePath = join(group, '.worktrees', '001-fix')
    expect(stored?.worktree).toMatchObject({ worktreePath, branch: `${url}/Group`, baseCommit: 'r1', repositoryRoot: group, kind: 'svn', cwdSubpath: 'Member/src' })
    await vi.waitFor(() => expect(storedRecord(context, session.sessionId)?.worktreeLifecycle?.journal).toContainEqual(expect.objectContaining({
      kind: 'checkout', targetRevision: 1, outcome: 'ok', args: ['--non-interactive', 'checkout', '--', `${url}/Group@1`, '.'],
    })), { timeout: 15_000 })
    expect(existsSync(join(worktreePath, '.svn'))).toBe(true)
    expect(client.manager.snapshot().sessions.find((info) => info.script?.parentId === session.sessionId)).toBeUndefined()
    expect(storedRecord(context, session.sessionId)?.scriptRuns).toContainEqual(expect.objectContaining({
      title: 'Checkout', phase: 'before', scriptId: 'svn', outcome: 'succeeded', log: expect.objectContaining({ state: 'saved' }),
    }))
    expect(sessionOf(client, session.sessionId)?.worktree).toMatchObject({ worktreePath, cwdSubpath: 'Member/src' })
    await vi.waitFor(() => expect(storedRecord(context, session.sessionId)?.pendingSetup).toBeUndefined(), { timeout: 15_000 })
    await vi.waitFor(() => expect(context.host.calls.find((call) => call.name === 'runtime.create' && call.body.runtimeSessionId === session.sessionId)?.body.launch)
      .toMatchObject({ cwd: join(worktreePath, 'Member', 'src') }), { timeout: 15_000 })

    const plain = valueOf(await client.manager.createSession({ kind: 'shell', directory: { mode: 'adHoc', path: directory }, title: 'plain' }))
    expect(await client.manager.updateMain(plain.sessionId, [], 'cli')).toMatchObject({ ok: true })
    expect(storedRecord(context, plain.sessionId)?.svnAction).toMatchObject({ kind: 'update-main', root: group })
  })

  it('starts project-bound member sessions in their member directory (WT and WC), scopes worktrees by .appgroup and uses the catalog project counter',
    { timeout: 60_000 }, async (runner) => {
      const context = await world()
      const repository = join(context.root, 'repository')
      const created = await new CommandInvoker().run({ command: 'svnadmin', args: ['create', repository], cwd: context.root, env: process.env })
      if (created.failure !== null || created.code !== 0) return runner.skip()
      const svn = new SvnInvoker()
      const run = async (cwd: string, args: string[]): Promise<string> => {
        const outcome = await svn.run(cwd, [args[0], '--non-interactive', ...args.slice(1)])
        expect(outcome.code, outcome.stderr).toBe(0)
        return outcome.stdout
      }
      const url = pathToFileURL(repository).href
      await run(context.root, ['mkdir', '--parents', '--username', 'fixture', '-m', 'layout', '--',
        `${url}/KitV2/CmsTemplateWagtail`, `${url}/Mirabia/SrvMirabiaBackend`])
      const kit = join(context.categoryRoot, 'KitV2')
      const cms = join(kit, 'CmsTemplateWagtail')
      const mirabia = join(context.categoryRoot, 'Mirabia')
      const backend = join(mirabia, 'SrvMirabiaBackend')
      await run(context.root, ['checkout', '-q', '--', `${url}/KitV2`, kit])
      await run(context.root, ['checkout', '-q', '--', `${url}/Mirabia`, mirabia])
      await run(kit, ['propset', 'svn:global-ignores', '.worktrees', '--', '.'])
      await run(cms, ['propset', 'svn:global-ignores', '.worktrees', '--', '.'])
      await run(mirabia, ['propset', 'svn:global-ignores', '.worktrees', '--', '.'])
      writeFileSync(join(kit, '.appgroup'), '{"kind":"collection"}\n')
      writeFileSync(join(mirabia, '.appgroup'), '{"kind":"product"}\n')
      context.publishDescriptor()
      const client = clientOf(context)
      await client.start()
      await writable(client)

      // Collection member WT: checks out only CmsTemplateWagtail, numbers from KitV2, attributes to KitV2 in tree.
      const colWt = valueOf(await client.manager.createSession({
        kind: 'shell',
        directory: { mode: 'project', categoryId: 'code', projectPath: kit, cwd: cms },
        number: 'p261210-001e.H1',
        title: 'Cms WT',
        worktree: { slug: 'a1' },
      }))
      expect(colWt.number).toBe('001-p261210-001e.H1')
      expect(storedRecord(context, colWt.sessionId)?.worktree).toMatchObject({
        repositoryRoot: cms, branch: `${url}/KitV2/CmsTemplateWagtail`, setupScope: 'project',
      })
      expect(storedRecord(context, colWt.sessionId)?.worktree?.cwdSubpath).toBeUndefined()
      expect(sessionOf(client, colWt.sessionId)?.project).toMatchObject({ kind: 'project', categoryId: 'code', projectName: 'KitV2', projectPath: kit })
      await vi.waitFor(() => expect(storedRecord(context, colWt.sessionId)?.pendingSetup).toBeUndefined(), { timeout: 15_000 })
      expect((await client.manager.workingContext(colWt.sessionId))).toMatchObject({
        ok: true, value: { cwd: storedRecord(context, colWt.sessionId)?.worktree?.worktreePath },
      })

      // Collection member WC: runs in main copy of CmsTemplateWagtail, continues KitV2 counter, attributes to KitV2.
      const colWc = valueOf(await client.manager.createSession({
        kind: 'shell',
        directory: { mode: 'project', categoryId: 'code', projectPath: kit, cwd: cms },
        number: 'p261210-001e.H2',
        title: 'Cms WC',
      }))
      expect(colWc.number).toBe('002-p261210-001e.H2')
      expect(await client.manager.workingContext(colWc.sessionId)).toMatchObject({ ok: true, value: { cwd: cms } })
      expect(sessionOf(client, colWc.sessionId)?.project).toMatchObject({ kind: 'project', categoryId: 'code', projectName: 'KitV2', projectPath: kit })

      // Collection root WT: still refuses with the ProductGroup collection message.
      const colRootRefused = await client.manager.createSession({
        kind: 'shell',
        directory: { mode: 'project', categoryId: 'code', projectPath: kit },
        title: 'Root refused',
        worktree: { slug: 'bad' },
      })
      expect(colRootRefused).toMatchObject({ ok: false, code: 'invalid-spec', detail: expect.stringContaining('is a collection of independent projects') })

      // Product member WT: checks out whole product (setupScope: members) and starts in SrvMirabiaBackend, sharing Mirabia counter.
      const prodWt = valueOf(await client.manager.createSession({
        kind: 'shell',
        directory: { mode: 'project', categoryId: 'code', projectPath: mirabia, cwd: backend },
        number: 'i12',
        title: 'Backend WT',
        worktree: { slug: 'm1' },
      }))
      expect(prodWt.number).toBe('001-i12')
      const prodWorktree = storedRecord(context, prodWt.sessionId)?.worktree
      expect(prodWorktree).toMatchObject({
        repositoryRoot: mirabia, branch: `${url}/Mirabia`, setupScope: 'members', cwdSubpath: 'SrvMirabiaBackend',
      })
      expect(sessionOf(client, prodWt.sessionId)?.project).toMatchObject({ kind: 'project', categoryId: 'code', projectName: 'Mirabia', projectPath: mirabia })
      await vi.waitFor(() => expect(storedRecord(context, prodWt.sessionId)?.pendingSetup).toBeUndefined(), { timeout: 15_000 })
      expect(await client.manager.workingContext(prodWt.sessionId)).toMatchObject({
        ok: true, value: { cwd: join(prodWorktree!.worktreePath, 'SrvMirabiaBackend') },
      })

      // A catalog root session in Mirabia takes the next number on the same counter.
      const prodRoot = valueOf(await client.manager.createSession({
        kind: 'shell',
        directory: { mode: 'project', categoryId: 'code', projectPath: mirabia },
        title: 'Mirabia root',
      }))
      expect(prodRoot.number).toBe('002')

      // Invalid cwd outside projectPath is refused.
      expect(await client.manager.createSession({
        kind: 'shell',
        directory: { mode: 'project', categoryId: 'code', projectPath: mirabia, cwd: cms },
        title: 'Outside',
      })).toMatchObject({ ok: false, code: 'invalid-spec' })
    })

  it('notes a commit as a receipt and answers the receipts of a session without a worktree', async () => {
    const context = await world()
    seedRecords(context, [recordOf(context, 'plain', {
      commitReceipts: [{ scopeRoot: context.root, revision: 7, paths: ['a.txt'], at: 5 }],
    })])
    context.publishDescriptor()
    const client = clientOf(context)
    await client.start()
    await writable(client)

    client.manager.noteCommitted({ sessionId: 'plain', scopes: [{ scopeRoot: context.root, revision: null }], paths: [] })

    await vi.waitFor(async () => expect(await client.manager.worktreeOf('plain')).toEqual({
      ok: true,
      value: {
        sessionId: 'plain', worktree: null, retired: null, finish: null, action: null, outcome: null, cleanup: null,
        receipts: [{ scopeRoot: context.root, revision: 7, at: 5 }, { scopeRoot: context.root, revision: null, at: expect.any(Number) }],
        step: null,
        workflow: null,
        actions: { sections: [] },
      },
    }), { timeout: 5_000 })
  })

  it('composes the step of an action only while it has one, in the snapshot and in the worktree answer', async () => {
    const context = await world()
    const worktreePath = join(context.root, 'owner', '.worktrees', '014-fix')
    const svnWorktree = {
      worktreePath, branch: 'https://svn.example.test/repos/app/trunk', baseCommit: 'r41', repositoryRoot: join(context.root, 'owner'), kind: 'svn' as const,
    }
    // An update a lock stopped, relaunched in an hour; its run record still starts, so nothing judges it meanwhile.
    const locked: NonNullable<SessionRecord['svnAction']> = {
      kind: 'finish', flowVersion: 1, actionId: 'action-1', stage: 'updating', runId: 'update-run', root: worktreePath, checks: [], checkCursor: 0,
      rootCursor: 0, rounds: { incoming: 0, outOfDate: 0, lock: 1 }, evidence: [], requestedBy: 'window', startedAt: 5,
      retryAt: Date.now() + 3_600_000,
    }
    seedRecords(context, [
      recordOf(context, 'acting', { life: 'ended', worktree: svnWorktree, svnAction: locked }),
      recordOf(context, 'update-run', { life: 'starting', binding: null, pendingOperationId: 'op-u', pendingOperationKind: 'create',
        process: { tool: 'svn', args: ['--non-interactive', 'update', '--accept', 'postpone', '--', '.'] },
        scriptOf: { sessionId: 'acting', phase: 'after', scriptId: 'svn', name: 'update' } }),
      recordOf(context, 'plain', { life: 'ended', worktree: { ...svnWorktree, worktreePath: join(context.root, 'owner', '.worktrees', '015-idle') } }),
    ])
    context.publishDescriptor()
    const client = clientOf(context)
    await client.start()
    await writable(client)

    const step = { text: 'Waiting for the svn lock', detail: 'relaunch 1 of 3', progress: null, startedAt: null }
    expect(sessionOf(client, 'acting')?.step).toEqual(step)
    expect(await client.manager.worktreeOf('acting')).toMatchObject({ ok: true, value: { step } })
    expect(sessionOf(client, 'plain')).not.toHaveProperty('step')
    expect(sessionOf(client, 'update-run')).not.toHaveProperty('step')
    expect(await client.manager.worktreeOf('plain')).toMatchObject({ ok: true, value: { step: null } })
    // The workflow travels beside the step, the same in the snapshot and in the worktree answer.
    const workflow = sessionOf(client, 'acting')?.workflow
    expect(workflow).toMatchObject({ workflowId: 'action-1', badge: 'waits for the lock', summary: 'Waiting for the svn lock', open: true })
    expect(workflow?.rounds[0]?.steps[0]).toMatchObject({ title: 'svn update', state: 'running', target: { kind: 'run', runId: 'update-run' } })
    expect(await client.manager.worktreeOf('acting')).toMatchObject({ ok: true, value: { workflow } })
    expect(sessionOf(client, 'plain')).not.toHaveProperty('workflow')
    expect(await client.manager.worktreeOf('plain')).toMatchObject({ ok: true, value: { workflow: null } })
  })

  it('answers the full conflict list of a waiting action, also to a run of it, and not-found without a set', async () => {
    const context = await world()
    const worktreePath = join(context.root, 'owner', '.worktrees', '014-fix')
    const svnWorktree = {
      worktreePath, branch: 'https://svn.example.test/repos/app/trunk', baseCommit: 'r41', repositoryRoot: join(context.root, 'owner'), kind: 'svn' as const,
    }
    const entries = Array.from({ length: 60 }, (_, index): NonNullable<NonNullable<SessionRecord['svnAction']>['conflictSet']>['entries'][number] => ({
      path: `src/f${index}.ts`, kind: 'text', shape: 'text-overlap', state: 'person', options: ['merged', 'take-incoming', 'keep-mine'],
      facts: { incomingRevision: 42 },
    }))
    const waiting: NonNullable<SessionRecord['svnAction']> = {
      kind: 'finish', flowVersion: 1, actionId: 'action-1', stage: 'updating', runId: 'update-run', root: worktreePath, checks: [], checkCursor: 0,
      rootCursor: 0, rounds: { incoming: 0, outOfDate: 0, lock: 0 }, evidence: [], requestedBy: 'window', startedAt: 5,
      needs: { kind: 'conflict', reason: '60 conflicts need you', at: 6 },
      conflictSet: { readAt: 6, baseRevision: 41, revision: 42, entries, more: 0 },
    }
    seedRecords(context, [
      recordOf(context, 'waiting', { life: 'ended', worktree: svnWorktree, svnAction: waiting }),
      recordOf(context, 'update-run', { life: 'ended', binding: null, exitCode: 0, endedAt: 6,
        process: { tool: 'svn', args: ['--non-interactive', 'update', '--accept', 'postpone', '--', '.'] },
        scriptOf: { sessionId: 'waiting', phase: 'after', scriptId: 'svn', name: 'update' } }),
      recordOf(context, 'plain', { life: 'ended', worktree: { ...svnWorktree, worktreePath: join(context.root, 'owner', '.worktrees', '015-idle') } }),
    ])
    context.publishDescriptor()
    const client = clientOf(context)
    await client.start()
    await writable(client)

    const list = await client.manager.conflictsOf('waiting')
    expect(list).toMatchObject({ ok: true, value: { sessionId: 'waiting', actionId: 'action-1', stage: 'updating', summary: '60 conflicts need you', more: 0 } })
    expect(list.ok && list.value.entries).toHaveLength(60)
    expect(list.ok && list.value.entries[59]).toMatchObject({ path: 'src/f59.ts', description: 'Your session and r42 changed the same lines of this file.' })
    expect(await client.manager.conflictsOf('update-run')).toEqual(list)
    expect(await client.manager.conflictsOf('plain')).toMatchObject({ ok: false, code: 'not-found' })
    expect(await client.manager.conflictsOf('nobody')).toMatchObject({ ok: false, code: 'not-found' })
    // The snapshot carries every open entry, past the 50 it bounds settled ones at.
    expect(sessionOf(client, 'waiting')?.svnAction).toMatchObject({ summary: '60 conflicts need you', conflicts: { more: 0 } })
    expect(sessionOf(client, 'waiting')?.svnAction?.conflicts?.entries).toHaveLength(60)
  })

  /*
   * The finisher is chosen by the worktree's kind: an SVN one goes to the SVN twin, which needs the
   * person's Changes review for Commit and a proven absent tree for Discard. Every path here stays inside the
   * test's own directory, and the owner does not exist, so nothing reaches a real working copy.
   */
  it('finishes an SVN worktree through its own finisher and composes its choices', async () => {
    const context = await world()
    const worktreePath = join(context.root, 'owner', '.worktrees', '014-fix')
    seedRecords(context, [
      recordOf(context, 'svn', {
        kind: 'agent',
        agent: { agentId: 'claude', launchMode: 'new', nativeSessionId: 'native-1' },
        directory: { mode: 'project', categoryId: 'c1', projectPath: context.root },
        life: 'ended',
        worktree: {
          worktreePath,
          agentStartedAt: 1,
          branch: 'https://svn.example.test/repos/app/trunk',
          baseCommit: 'r41',
          repositoryRoot: join(context.root, 'owner'),
          kind: 'svn',
        },
      }),
      recordOf(context, 'git', {
        kind: 'agent',
        agent: { agentId: 'claude', launchMode: 'new', nativeSessionId: 'native-2' },
        life: 'ended',
        worktree: {
          worktreePath: join(context.root, 'repo', '.worktrees', 'task'),
          branch: 'jamat/task',
          baseCommit: 'abc1234',
          repositoryRoot: join(context.root, 'repo'),
        },
      }),
      recordOf(context, 'svn-kept', {
        kind: 'shell',
        life: 'ended',
        worktree: {
          worktreePath: join(context.root, 'owner', '.worktrees', '015-kept'),
          branch: 'https://svn.example.test/repos/app/trunk',
          baseCommit: 'r41',
          repositoryRoot: join(context.root, 'owner'),
          kind: 'svn',
        },
        worktreeCleanup: { phase: 'kept', trigger: 'committed', reason: '2 changes', requestedAt: 1, attempts: 1, lastAttemptAt: 2 },
      }),
      // Ended just now, so the cleanup's grace keeps the reconciler from judging it during the test.
      recordOf(context, 'svn-auto', {
        kind: 'shell',
        life: 'ended',
        exitReason: 'stopped',
        endedAt: Date.now(),
        worktree: {
          worktreePath: join(context.root, 'owner', '.worktrees', '017-auto'),
          branch: 'https://svn.example.test/repos/app/trunk',
          baseCommit: 'r41',
          repositoryRoot: join(context.root, 'owner'),
          kind: 'svn',
        },
        worktreeCleanup: { phase: 'pending', trigger: 'remove-when-ended', requestedAt: 1, attempts: 0 },
      }),
      recordOf(context, 'svn-unconfirmed', {
        kind: 'shell',
        life: 'ended',
        exitReason: 'host-lost',
        worktree: {
          worktreePath: join(context.root, 'owner', '.worktrees', '016-unconfirmed'),
          branch: 'https://svn.example.test/repos/app/trunk',
          baseCommit: 'r41',
          repositoryRoot: join(context.root, 'owner'),
          kind: 'svn',
        },
        worktreeCleanup: { phase: 'pending', trigger: 'remove-when-ended', reason: 'in use', requestedAt: 1, attempts: 1, lastAttemptAt: 2 },
      }),
    ])
    context.publishDescriptor()
    const removedItself: string[] = []
    const client = clientOf(context, { onRemovedItself: (sessionId) => removedItself.push(sessionId) })
    await client.start()
    await writable(client)

    expect(sessionOf(client, 'svn')?.worktree?.choices).toEqual(['commit', 'keep', 'discard'])
    expect(sessionOf(client, 'git')?.worktree?.choices).toEqual(['merge', 'keep', 'discard'])
    // The cleanup after the end removes this worktree by itself and nothing is known to land, so no Commit.
    expect(sessionOf(client, 'svn-auto')?.worktree?.choices).toEqual(['keep', 'discard'])
    expect(sessionOf(client, 'svn-auto')?.worktree?.cleanup)
      .toEqual({ phase: 'pending', summary: 'removed once the session has ended and nothing is left in it' })
    expect(sessionOf(client, 'svn')?.worktreeView).toEqual({ version: 0, phase: 'active', outOfDate: 0, conflicts: 0, summary: 'active v0',
      title: 'Worktree active', tone: 'running', actions: [] })
    expect(await client.manager.worktreeOf('svn')).toEqual({
      ok: true,
      value: {
        sessionId: 'svn',
        worktreeView: { version: 0, phase: 'active', outOfDate: 0, conflicts: 0, summary: 'active v0', title: 'Worktree active', tone: 'running', actions: [] },
        worktree: { kind: 'svn', worktreePath, url: 'https://svn.example.test/repos/app/trunk', baseRevision: 41 },
        retired: null,
        finish: null,
        action: null,
        outcome: null,
        cleanup: null,
        receipts: [],
        step: null,
        workflow: null,
        actions: { sections: [] },
      },
    })
    expect(await client.manager.worktreeOf('git')).toMatchObject({
      ok: true,
      value: { worktree: { kind: 'git', url: null, baseRevision: null } },
    })
    expect(await client.manager.worktreeOf('nobody')).toMatchObject({ ok: false, code: 'not-found' })
    // The removal after the end says why the worktree stayed, to a script and to the row.
    expect(await client.manager.worktreeOf('svn-kept')).toMatchObject({
      ok: true, value: { cleanup: { phase: 'kept', reason: '2 changes' } },
    })
    expect(sessionOf(client, 'svn-kept')?.worktree?.cleanup)
      .toEqual({ phase: 'kept', reason: '2 changes', summary: 'kept: 2 changes' })
    expect(sessionOf(client, 'svn')?.worktree?.cleanup).toBeUndefined()
    // No verdict comes for an end the Host could not confirm, and the row says so instead of a stale reason.
    expect(sessionOf(client, 'svn-unconfirmed')?.worktree?.cleanup)
      .toEqual({ phase: 'pending', reason: 'in use', summary: 'waiting: the end of the session is not confirmed' })

    // A script that only means to stop a session never starts the Finish of one that already ended.
    expect(await client.manager.finalizeSession('svn', { expect: 'stop' })).toMatchObject({
      ok: false,
      code: 'live-refused',
      detail: expect.stringContaining('finish-worktree'),
    })
    expect(sessionOf(client, 'svn')?.worktree?.outcome).toBeUndefined()

    expect(await client.manager.finalizeSession('svn')).toMatchObject({ ok: false, code: 'svn-failed' })
    expect(await client.manager.finishWorktreeSession('svn', { choice: 'commit', requestedBy: 'window' })).toMatchObject({ ok: false, code: 'svn-failed' })
    expect(sessionOf(client, 'svn')?.worktreeView?.phase).toBe('active')
    expect(sessionOf(client, 'svn')?.worktree?.finish).toBeUndefined()
    expect(sessionOf(client, 'svn')?.admits).toContain('finalize')
    expect(removedItself).toEqual([])

    // A successful ending removes the session the way Remove does, before the answer comes back.
    expect(await client.manager.discardWorktree('svn')).toEqual({ ok: true, value: undefined })
    expect(sessionOf(client, 'svn')).toBeUndefined()
    expect(await client.manager.worktreeOf('svn')).toMatchObject({ ok: false, code: 'not-found' })
    expect(storedRecord(context, 'svn')).toBeUndefined()
    expect(removedItself).toEqual(['svn'])

    // A Remove that is refused keeps the session with its tombstone, and says why.
    const remove = vi.spyOn(client.manager, 'removeSession')
      .mockResolvedValueOnce({ ok: false, code: 'records-latched', detail: 'the disk is full' })
    expect(await client.manager.discardWorktree('svn-kept')).toEqual({ ok: true, value: undefined })
    remove.mockRestore()
    expect(sessionOf(client, 'svn-kept')?.retiredWorktree?.worktreePath).toBe(join(context.root, 'owner', '.worktrees', '015-kept'))
    expect(storedRecord(context, 'svn-kept')?.completed).toBe(true)
    expect(client.errors.join('\n')).toContain('Session svn-kept: its worktree ended as asked, and the session stays because it could not be removed: the disk is full')
    expect(removedItself).toEqual(['svn'])
  }, 20_000)

  /*
   * The press of the Finish dialog and the review a review run asks for. The review port is a fake
   * that counts what it opens; the owner does not exist, so no svn reaches a real working copy.
   */
  it('migrates an old Finish, refuses review runs and preserves worker message proposals', async () => {
    const context = await world()
    const worktreePath = join(context.root, 'owner', '.worktrees', '014-fix')
    const svnWorktree = {
      agentStartedAt: 1,
      worktreePath, branch: 'https://svn.example.test/repos/app/trunk', baseCommit: 'r41', repositoryRoot: join(context.root, 'owner'), kind: 'svn' as const,
    }
    const reviewing: NonNullable<SessionRecord['svnAction']> = {
      kind: 'finish', actionId: 'action-1', stage: 'reviewing', runId: 'review-run', root: worktreePath, checks: [], checkCursor: 0,
      roots: [{ path: worktreePath, own: '', changed: ['a.txt'] }], rootCursor: 0, rounds: { incoming: 0, outOfDate: 0, lock: 0 },
      evidence: [], requestedBy: 'window', startedAt: 5,
    }
    // A Finish a script pressed: its first review is a mount, and the worker proposed for the whole worktree.
    const scriptedPath = join(context.root, 'Mirabia', '.worktrees', 'i42-orders')
    const mountPath = join(scriptedPath, 'shared')
    const scripted: NonNullable<SessionRecord['svnAction']> = {
      ...reviewing, actionId: 'action-2', runId: 'review-run-cli', root: scriptedPath, requestedBy: 'cli',
      roots: [{ path: mountPath, own: 'shared', changed: ['b.txt'] }, { path: scriptedPath, own: '', changed: ['a.txt'] }],
    }
    seedRecords(context, [
      recordOf(context, 'acting', { kind: 'agent', agent: { agentId: 'claude', launchMode: 'new', nativeSessionId: 'native-a' },
        life: 'ended', title: '014 - fix login', worktree: svnWorktree, svnAction: reviewing }),
      recordOf(context, 'review-run', { life: 'starting', binding: null, pendingOperationId: 'op-r', pendingOperationKind: 'create',
        process: { tool: 'jamat-cli', args: ['sessions', 'worktree-review', '--self', '--wait'] },
        scriptOf: { sessionId: 'acting', phase: 'after', scriptId: 'review', name: '.' } }),
      recordOf(context, 'acting-cli', { kind: 'agent', agent: { agentId: 'codex', launchMode: 'new', nativeSessionId: 'native-c' },
        life: 'ended', title: 'i42 - orders', svnAction: scripted,
        worktree: { ...svnWorktree, worktreePath: scriptedPath, repositoryRoot: join(context.root, 'Mirabia'), cwdSubpath: 'WebMirabiaAdmin' } }),
      recordOf(context, 'review-run-cli', { life: 'starting', binding: null, pendingOperationId: 'op-c', pendingOperationKind: 'create',
        process: { tool: 'jamat-cli', args: ['sessions', 'worktree-review', '--self', '--wait'] },
        scriptOf: { sessionId: 'acting-cli', phase: 'after', scriptId: 'review', name: 'shared' } }),
      recordOf(context, 'plain', {}),
      recordOf(context, 'git', {
        kind: 'agent', agent: { agentId: 'claude', launchMode: 'new', nativeSessionId: 'native-2' }, life: 'ended',
        worktree: { worktreePath: join(context.root, 'repo', '.worktrees', 'task'), branch: 'jamat/task', baseCommit: 'abc1234', repositoryRoot: join(context.root, 'repo') },
      }),
    ])
    context.publishDescriptor()
    const client = clientOf(context)
    await client.start()
    await writable(client)
    const opened: { sessionId: string; parentId: string; scopeRoot: string; proposal: string }[] = []
    const proposed: { sessionId: string; directory: string; message: string }[] = []
    const seeded: { sessionId: string; directory: string; actions: readonly unknown[] }[] = []
    const proposals = new Map([[`acting-cli|${scriptedPath}`, 'Fix the orders page']])
    expect(await client.manager.proposeCommit('acting', 'Fix login')).toMatchObject({ ok: false, code: 'review-unavailable' })
    expect(await client.manager.seedCommitActions('acting', [])).toMatchObject({ ok: false, code: 'review-unavailable' })
    client.manager.setReviewPort({
      open: async (input) => {
        opened.push(input)
        return { ok: true, value: { commitSessionId: `commit-${opened.length}` } }
      },
      known: () => true,
      propose: async (input) => {
        proposed.push(input)
        return { ok: true, value: { scopeRoot: input.directory } }
      },
      seed: async (input) => {
        seeded.push(input)
        return { ok: true, value: { seeded: input.actions.length } }
      },
      proposalOf: (sessionId, scopeRoot) => proposals.get(`${sessionId}|${scopeRoot}`) ?? null,
      forgetProposal: (sessionId, scopeRoot) => { proposals.delete(`${sessionId}|${scopeRoot}`) },
    })

    expect(sessionOf(client, 'acting')?.svnAction).toMatchObject({ kind: 'finish', stage: 'changes' })
    expect(sessionOf(client, 'acting')?.worktree?.finish).toBeUndefined()
    expect('openActionReview' in client.manager).toBe(false)
    expect(opened).toEqual([])
    expect(storedRecord(context, 'acting')?.svnAction?.runId).toBeUndefined()

    // A proposal is kept for the worktree root, never the member the session works in; without a worktree, for its directory.
    expect(await client.manager.proposeCommit('acting-cli', 'Fix the orders page')).toEqual({ ok: true, value: { scopeRoot: scriptedPath } })
    expect(await client.manager.proposeCommit('plain', 'Tidy')).toEqual({ ok: true, value: { scopeRoot: context.root } })
    expect(proposed).toEqual([
      { sessionId: 'acting-cli', directory: scriptedPath, message: 'Fix the orders page' },
      { sessionId: 'plain', directory: context.root, message: 'Tidy' },
    ])
    const external = join(context.root, 'shared', 'external')
    mkdirSync(external, { recursive: true })
    expect(await client.manager.proposeCommit('plain', '[external] Update library', external)).toEqual({ ok: true, value: { scopeRoot: external } })
    expect(proposed.at(-1)).toEqual({ sessionId: 'plain', directory: external, message: '[external] Update library' })
    expect(await client.manager.proposeCommit('plain', 'outside', join(context.root, '..', 'elsewhere'))).toMatchObject({ ok: false })
    expect(await client.manager.proposeCommit('nobody', 'x')).toMatchObject({ ok: false, code: 'not-found' })

    // Seeded Finish actions go to the same place: the worktree root, else the session's directory.
    const close = { id: 'ticket-close', kind: 'ticket.close', title: 'Close #42', payload: {} }
    expect(await client.manager.seedCommitActions('acting-cli', [close])).toEqual({ ok: true, value: { seeded: 1 } })
    expect(await client.manager.seedCommitActions('plain', [close])).toEqual({ ok: true, value: { seeded: 1 } })
    expect(seeded).toEqual([{ sessionId: 'acting-cli', directory: scriptedPath, actions: [close] }, { sessionId: 'plain', directory: context.root, actions: [close] }])
    expect(await client.manager.seedCommitActions('nobody', [close])).toMatchObject({ ok: false, code: 'not-found' })

    expect(await client.manager.finishWorktreeSession('acting', { choice: 'commit', requestedBy: 'window' }))
      .toMatchObject({ ok: false, code: 'svn-failed', detail: expect.stringContaining('not a working copy') })
    expect(await client.manager.finishWorktreeSession('git', { choice: 'commit', requestedBy: 'window' }))
      .toMatchObject({ ok: true })
    expect(await client.manager.finishWorktreeSession('nobody', { choice: 'keep', requestedBy: 'cli' })).toMatchObject({ ok: false, code: 'not-found' })
  }, 20_000)

  /*
   * A failed setup never ran a process of its own, so the cleanup of a session removed when it ends
   * judges the worktree like any ended session. The session stays with the tombstone, because its row
   * and its reason are the only evidence of why it never started. The worktrees here do not exist, so
   * the removal reaches no real working copy.
   */
  it('removes the worktree of a failed setup and keeps the session, and an ordinary ended session goes as before', async () => {
    const context = await world()
    const svnWorktree = (folder: string): SessionRecord['worktree'] => ({
      worktreePath: join(context.root, 'owner', '.worktrees', folder),
      branch: 'https://svn.example.test/repos/app/trunk',
      baseCommit: 'r41',
      repositoryRoot: join(context.root, 'owner'),
      kind: 'svn',
    })
    const failedSetup = (sessionId: string, folder: string, endedAt: number): SessionRecord => recordOf(context, sessionId, {
      kind: 'agent',
      agent: { agentId: 'claude', launchMode: 'new', nativeSessionId: `native-${sessionId}` },
      directory: { mode: 'project', categoryId: 'c1', projectPath: context.root },
      endedAt,
      endedReason: 'setup failed: the setup exited with 1',
      pendingSetup: { setupSessionId: `${sessionId}-install` },
      worktree: svnWorktree(folder),
      worktreeCleanup: { phase: 'pending', trigger: 'remove-when-ended', reason: 'in use', requestedAt: 1, attempts: 1, lastAttemptAt: 2 },
    })
    const install = (parentId: string): SessionRecord => recordOf(context, `${parentId}-install`, {
      exitCode: 1,
      exitReason: 'process-exit',
      endedAt: 1_500,
      commands: [{ command: 'pnpm install', cwd: context.root }],
      scriptOf: { sessionId: parentId, phase: 'before', scriptId: 'setup', name: 'setup' },
    })
    seedRecords(context, [
      failedSetup('failed', '018-failed', 2_000),
      install('failed'),
      // Ended just now, so the cleanup's grace keeps the reconciler from judging it during the test.
      failedSetup('failed-recent', '019-recent', Date.now()),
      install('failed-recent'),
      recordOf(context, 'plain', {
        exitReason: 'process-exit',
        endedAt: 2_000,
        worktree: svnWorktree('020-plain'),
        worktreeCleanup: { phase: 'pending', trigger: 'remove-when-ended', requestedAt: 1, attempts: 0 },
      }),
      // Worker-agent 031: the Solve with agent helper of a worker goes with it.
      recordOf(context, 'plain-solve', { kind: 'agent', agent: { agentId: 'claude', launchMode: 'new' }, exitReason: 'process-exit', endedAt: 2_000,
        directory: { mode: 'adHoc', path: join(context.root, 'owner', '.worktrees', '020-plain') }, parent: { sessionId: 'plain', kind: 'worker' } }),
    ])
    context.publishDescriptor()
    const removedItself: string[] = []
    const client = clientOf(context, { onRemovedItself: (sessionId) => removedItself.push(sessionId) })
    await client.start()
    await writable(client)

    await vi.waitFor(() => {
      expect(storedRecord(context, 'failed')?.retiredWorktree?.worktreePath).toBe(join(context.root, 'owner', '.worktrees', '018-failed'))
      expect(removedItself).toEqual(['plain', 'plain-solve'])
    }, { timeout: 5_000 })
    expect(storedRecord(context, 'failed')?.worktree).toBeUndefined()
    expect(storedRecord(context, 'plain')).toBeUndefined()
    expect(storedRecord(context, 'plain-solve')).toBeUndefined()
    const failed = sessionOf(client, 'failed')
    expect(failed?.endedReason).toBe('setup failed: the setup exited with 1')
    expect(failed?.admits).not.toContain('retrySetup')
    expect(failed?.admits).toContain('remove')
    expect(await client.manager.retrySetup('failed')).toMatchObject({
      ok: false, code: 'worktree-removed', detail: expect.stringContaining(join(context.root, 'owner', '.worktrees', '018-failed')),
    })
    // The session never ran, so its end needs no confirmation, and the row says what the cleanup waits for.
    expect(sessionOf(client, 'failed-recent')?.worktree?.cleanup)
      .toEqual({ phase: 'pending', reason: 'in use', summary: 'waiting to remove (in use)' })
    expect(sessionOf(client, 'failed-recent')?.admits).toContain('retrySetup')
  }, 20_000)

  it('tells the composer where the tab of each collapsed run goes', async () => {
    const context = await world()
    const install = (sessionId: string, parentId: string): SessionRecord => recordOf(context, sessionId, {
      exitCode: 0,
      exitReason: 'process-exit',
      endedAt: 1_500,
      commands: [{ command: 'pnpm install', cwd: context.root }],
      scriptOf: { sessionId: parentId, phase: 'before', scriptId: 'setup', name: 'setup' },
    })
    seedRecords(context, [
      recordOf(context, 'parent', { exitReason: 'process-exit', endedAt: 2_000 }),
      install('parent-install', 'parent'),
      install('orphan-install', 'gone'),
    ])
    context.publishDescriptor()
    const collapsed: Parameters<NonNullable<SessionManagerDeps['onScriptCollapsed']>>[0][] = []
    const client = clientOf(context, { onScriptCollapsed: (event) => collapsed.push(event) })
    await client.start()
    await writable(client)

    await vi.waitFor(() => expect(collapsed).toHaveLength(2), { timeout: 5_000 })
    expect(collapsed).toEqual(expect.arrayContaining([
      { runId: 'parent-install', parentId: 'parent', handoff: 'parent-tab', handoffTo: 'parent' },
      // Nobody is left to take it over.
      { runId: 'orphan-install', parentId: 'gone', handoff: 'close', handoffTo: 'gone' },
    ]))
    expect(storedRecord(context, 'parent-install')).toBeUndefined()
  }, 20_000)

  it.each([false, true])('switches a live account once and keeps the new account when restart fails: %s', async fails => {
    const context = await world()
    seedRecords(context, [recordOf(context, 'switch', { kind: 'agent', life: 'live',
      binding: { hostInstanceId: 'fake-host-1', generation: 1 },
      agent: { agentId: 'claude', launchMode: 'new', nativeSessionId: 'conversation', accountId: 'a', identityLaunchId: 'launch-a' },
      accountSegments: [{ accountId: 'a', from: 1000, to: null }] })])
    context.runtimes.set('switch', runtime('switch'))
    context.publishDescriptor()
    const client = clientOf(context, { accounts: { exists: () => true, defaultAccount: () => ({ accountId: 'main', noFreeAccount: false }),
      launchEnv: async () => ({}), usable: async (_agent, id) => id === 'b' } })
    await client.start()
    await writable(client)
    await reconciled(client)
    expect(client.manager.accountForLaunch('switch', 'launch-a', 2000)).toEqual({ agentId: 'claude', accountId: 'a' })
    const restart = vi.spyOn(client.manager, 'restartSession').mockResolvedValue(fails
      ? { ok: false, code: 'spawn-failed', detail: 'fixture restart refused' } : { ok: true, value: undefined })
    const result = await client.manager.switchAccount('switch', 'b')
    expect(result.ok).toBe(!fails)
    expect(restart.mock.calls).toEqual([['switch']])
    const record = storedRecord(context, 'switch')!
    expect(record.agent?.accountId).toBe('b')
    expect(record.agent?.nativeSessionId).toBe('conversation')
    expect(record.accountSegments).toEqual([
      { accountId: 'a', from: 1000, to: record.accountSegments![1].from },
      { accountId: 'b', from: record.accountSegments![1].from, to: null },
    ])
    expect(client.manager.accountForLaunch('switch', 'launch-a', Date.now())).toBeNull()
    if (fails) expect(client.manager.snapshot().sessions.find(session => session.sessionId === 'switch')?.endedReason).toBe('fixture restart refused')
  })

  it.each(['before-stop', 'during-stop'] as const)('resumes the latest conversation confirmed %s without reassigning old quota', async timing => {
    const context = await world()
    const home = join(context.root, 'profile')
    mkdirSync(home)
    seedRecords(context, [recordOf(context, 'switch', { kind: 'agent', life: 'live',
      binding: { hostInstanceId: 'fake-host-1', generation: 1 },
      agent: { agentId: 'claude', launchMode: 'new', nativeSessionId: 'old-conversation', accountId: 'a', identityLaunchId: 'launch-a' },
      accountSegments: [{ accountId: 'a', from: 1000, to: null }] })])
    context.runtimes.set('switch', runtime('switch'))
    context.publishDescriptor()
    const client = clientOf(context, { accounts: { exists: () => true, defaultAccount: () => ({ accountId: 'main', noFreeAccount: false }),
      launchEnv: async () => ({ CLAUDE_CONFIG_DIR: home }), usable: async () => true } })
    await client.start()
    await writable(client)
    await reconciled(client)
    const identities = OrchestratorPaths.claudeIdentitiesDirectory(context.configIdentity, 'development')
    mkdirSync(identities, { recursive: true })
    const confirm = () => writeFileSync(join(identities, 'switch.json'), JSON.stringify({ schemaVersion: 1,
      jamatSessionId: 'switch', launchId: 'launch-a', nativeSessionId: 'displayed-conversation', sequence: 2 }))
    if (timing === 'before-stop') confirm()
    else if (timing !== 'during-stop') throw new Error(`Unknown confirmation timing: ${timing}`)
    handleStop(context, { exits: true })
    const hold = context.host.hold('runtime.stop')
    const switched = client.manager.switchAccount('switch', 'b')
    try {
      await vi.waitFor(() => expect(context.host.calls.some(call => call.name === 'runtime.stop')).toBe(true))
      expect(storedRecord(context, 'switch')?.agent?.identityLaunchId).toBe('launch-a')
      expect(client.manager.accountForLaunch('switch', 'launch-a', Date.now())).toBeNull()
      if (timing === 'during-stop') confirm()
      else if (timing !== 'before-stop') throw new Error(`Unknown confirmation timing: ${timing}`)
    } finally { hold.release() }
    expect(await switched).toEqual({ ok: true, value: undefined })
    const record = storedRecord(context, 'switch')!
    expect(record.agent?.nativeSessionId).toBe('displayed-conversation')
    expect(record.agent?.launchAccountId).toBe('b')
    const launches = context.host.calls.filter(call => call.name === 'runtime.create')
    expect(launches).toHaveLength(1)
    expect((launches[0].body.launch as RuntimeLaunchSpec).args).toEqual(expect.arrayContaining(['--resume', 'displayed-conversation']))
    expect(client.manager.accountForLaunch('switch', 'launch-a', Date.now())).toBeNull()
    expect(client.manager.accountForLaunch('switch', record.agent!.identityLaunchId!, Date.now()))
      .toEqual({ agentId: 'claude', accountId: 'b' })
    expect(client.manager.accountForLaunch('switch', record.agent!.identityLaunchId!, 999)).toBeNull()
  })

  it.each(['ended', 'missing'] as const)('resumes the final conversation when switching back after stop refusal with an %s runtime', async afterStop => {
    const context = await world()
    const home = join(context.root, 'profile')
    mkdirSync(home)
    seedRecords(context, [recordOf(context, 'switch', { kind: 'agent', life: 'live',
      binding: { hostInstanceId: 'fake-host-1', generation: 1 },
      agent: { agentId: 'claude', launchMode: 'new', nativeSessionId: 'old-conversation', accountId: 'a', identityLaunchId: 'launch-a' },
      accountSegments: [{ accountId: 'a', from: 1000, to: null }] })])
    context.runtimes.set('switch', runtime('switch'))
    context.publishDescriptor()
    const client = clientOf(context, { accounts: { exists: () => true, defaultAccount: () => ({ accountId: 'main', noFreeAccount: false }),
      launchEnv: async () => ({ CLAUDE_CONFIG_DIR: home }), usable: async () => true } })
    await client.start()
    await writable(client)
    await reconciled(client)
    context.host.handle('runtime.stop', () => ({ status: 409, body: { error: 'first stop refused' } }))
    expect((await client.manager.switchAccount('switch', 'b')).ok).toBe(false)
    expect(storedRecord(context, 'switch')?.agent).toMatchObject({ accountId: 'b', launchAccountId: 'a', nativeSessionId: 'old-conversation' })
    expect(client.manager.accountForLaunch('switch', 'launch-a', Date.now())).toBeNull()
    context.host.handle('runtime.stop', body => {
      if (afterStop === 'ended') context.runtimes.set('switch', { ...context.runtimes.get('switch')!, alive: false, exitedAt: Date.now(), exitCode: 0 })
      else if (afterStop === 'missing') context.runtimes.delete('switch')
      else throw new Error(`Unknown runtime state: ${afterStop}`)
      return { body: { servedByHostInstanceId: context.host.descriptor().hostInstanceId,
        target: body.target, diagnostic: 'stopped' } }
    })
    context.host.handle('runtime.replace', () => {
      const session = runtime('switch', { generation: 2 })
      context.runtimes.set('switch', session)
      return { body: { session, hostInstanceId: context.host.descriptor().hostInstanceId } satisfies RuntimeResult }
    })
    const hold = context.host.hold('runtime.stop')
    const switched = client.manager.switchAccount('switch', 'a')
    try {
      await vi.waitFor(() => expect(context.host.calls.filter(call => call.name === 'runtime.stop')).toHaveLength(2))
      const pending = storedRecord(context, 'switch')!
      expect(pending.agent).toMatchObject({ accountId: 'a', launchAccountId: 'a', identityLaunchId: 'launch-a', nativeSessionId: 'old-conversation' })
      expect(pending.endedReason).toContain('first stop refused')
      expect(client.manager.accountForLaunch('switch', 'launch-a', 999)).toBeNull()
      expect(client.manager.accountForLaunch('switch', 'other-launch', Date.now())).toBeNull()
      const identities = OrchestratorPaths.claudeIdentitiesDirectory(context.configIdentity, 'development')
      mkdirSync(identities, { recursive: true })
      writeFileSync(join(identities, 'switch.json'), JSON.stringify({ schemaVersion: 1, jamatSessionId: 'switch',
        launchId: 'launch-a', nativeSessionId: 'second-stop-conversation', sequence: 2 }))
    } finally { hold.release() }
    expect(await switched).toEqual({ ok: true, value: undefined })
    expect(storedRecord(context, 'switch')?.agent?.nativeSessionId).toBe('second-stop-conversation')
    const launches = context.host.calls.filter(call => call.name === 'runtime.create' || call.name === 'runtime.replace')
    expect(launches).toHaveLength(1)
    const args = (launches[0].body.launch as RuntimeLaunchSpec).args
    expect(args.slice(args.indexOf('--resume'), args.indexOf('--resume') + 2)).toEqual(['--resume', 'second-stop-conversation'])
    expect(args).not.toContain('old-conversation')
    expect(client.manager.accountForLaunch('switch', 'launch-a', Date.now())).toBeNull()
  })

  it.each(['refusal', 'timeout'] as const)('protects the actual profile during stop, after %s and after manager recovery', async failure => {
    const context = await world()
    const main = join(context.root, 'main-profile')
    mkdirSync(main)
    let stored: readonly StoredAccount[] = []
    let client: Client
    const accounts = new AgentAccounts({ mainHomes: { claude: main, codex: main },
      specs: [{ agentId: 'claude', mainHome: () => main, homeVariable: 'CLAUDE_CONFIG_DIR', extraEnv: () => ({}),
        shareTable: { directories: [], files: [], neverShared: [] }, loginCommand: 'fixture',
        probe: async home => ({ kind: 'logged-in', identity: { key: home, label: home } }) }],
      accountsRoot: join(context.root, 'accounts'), stored: () => stored, store: value => { stored = value },
      hasRunningSession: (agentId, accountId) => client.manager.hasAccountSession(agentId, accountId), onChanged: () => {},
    })
    const a = await accounts.add('claude', 'A')
    const b = await accounts.add('claude', 'B')
    stored = stored.map(account => ({ ...account, identity: { key: accounts.homeOf('claude', account.id), label: account.label } }))
    const marker = join(accounts.homeOf('claude', a.accountId), 'private-fixture')
    writeFileSync(marker, 'unchanged')
    const at = Date.now()
    seedRecords(context, [recordOf(context, 'switch', { kind: 'agent', life: 'live',
      binding: { hostInstanceId: 'fake-host-1', generation: 1 },
      agent: { agentId: 'claude', launchMode: 'new', nativeSessionId: 'conversation', accountId: a.accountId, identityLaunchId: 'launch-a' },
      accountSegments: [{ accountId: a.accountId, from: at, to: null }] })])
    context.runtimes.set('switch', runtime('switch', { startedAt: at }))
    context.publishDescriptor()
    client = clientOf(context, { accounts, exitClock: virtualClock().clock })
    await client.start()
    await writable(client)
    await reconciled(client)
    if (failure === 'refusal') context.host.handle('runtime.stop', () => ({ status: 409, body: { error: 'fixture stop refused' } }))
    else if (failure === 'timeout') handleStop(context, { exits: false })
    else throw new Error(`Unknown stop failure: ${failure}`)
    const hold = context.host.hold('runtime.stop')
    const switched = client.manager.switchAccount('switch', b.accountId)
    try {
      await vi.waitFor(() => expect(context.host.calls.some(call => call.name === 'runtime.stop')).toBe(true))
      expect(storedRecord(context, 'switch')?.agent?.accountId).toBe(b.accountId)
      await expect(accounts.remove(a.accountId)).rejects.toThrow('a session runs on A')
      expect(readFileSync(marker, 'utf8')).toBe('unchanged')
    } finally { hold.release() }
    expect((await switched).ok).toBe(false)
    expect(context.runtimes.get('switch')?.alive).toBe(true)
    await expect(accounts.remove(a.accountId)).rejects.toThrow('a session runs on A')
    await client.stop()
    client = clientOf(context, { accounts, exitClock: virtualClock().clock })
    await client.start()
    await writable(client)
    await reconciled(client)
    expect(storedRecord(context, 'switch')?.agent?.accountId).toBe(b.accountId)
    await expect(accounts.remove(a.accountId)).rejects.toThrow('a session runs on A')
    context.runtimes.set('switch', { ...context.runtimes.get('switch')!, alive: false, exitedAt: Date.now(), exitCode: 0 })
    await client.manager.removeSession('never-existed')
    expect(client.manager.hasAccountSession('claude', a.accountId)).toBe(false)
    await accounts.remove(a.accountId)
    expect(existsSync(marker)).toBe(false)
    context.runtimes.delete('switch')
    expect(await client.manager.restartSession('switch')).toEqual({ ok: true, value: undefined })
    expect(storedRecord(context, 'switch')?.agent?.launchAccountId).toBe(b.accountId)
    expect(client.manager.hasAccountSession('claude', b.accountId)).toBe(true)
    accounts.stop()
  }, 20_000)

  it('refuses the current or an unusable account before any record change or restart', async () => {
    const context = await world()
    seedRecords(context, [recordOf(context, 'switch', { kind: 'agent',
      agent: { agentId: 'claude', launchMode: 'new', nativeSessionId: 'conversation', accountId: 'a' } })])
    const client = clientOf(context, { accounts: { exists: () => true, defaultAccount: () => ({ accountId: 'main', noFreeAccount: false }),
      launchEnv: async () => ({}), usable: async () => false } })
    await client.start()
    const before = storedRecord(context, 'switch')
    const restart = vi.spyOn(client.manager, 'restartSession')
    expect(await client.manager.switchAccount('switch', 'a')).toEqual({ ok: false, code: 'invalid-spec', detail: 'already on this account' })
    expect(await client.manager.switchAccount('switch', 'disabled')).toEqual({ ok: false, code: 'invalid-spec', detail: 'account not usable' })
    expect(storedRecord(context, 'switch')).toEqual(before)
    expect(restart).not.toHaveBeenCalled()
  })

  it('keeps the selected account and reports a fresh preflight refusal during a real switch restart', async () => {
    const context = await world()
    seedRecords(context, [recordOf(context, 'switch', { kind: 'agent',
      agent: { agentId: 'claude', launchMode: 'new', nativeSessionId: 'conversation', accountId: 'a' } })])
    context.publishDescriptor()
    const launchEnv = vi.fn(async () => { throw new Error('registered identity no longer matches') })
    const client = clientOf(context, { accounts: { exists: () => true,
      defaultAccount: () => ({ accountId: 'main', noFreeAccount: false }), launchEnv, usable: async () => true } })
    await client.start()
    await writable(client)
    const result = await client.manager.switchAccount('switch', 'b')
    expect(result.ok).toBe(false)
    expect(launchEnv).toHaveBeenCalledWith('claude', 'b', context.root, { yolo: false, model: undefined, effort: undefined })
    expect(storedRecord(context, 'switch')?.agent?.accountId).toBe('b')
    expect(storedRecord(context, 'switch')?.agent?.nativeSessionId).toBe('conversation')
    expect(sessionOf(client, 'switch')?.endedReason).toContain('registered identity no longer matches')
    expect(context.host.calls.filter(call => call.name === 'runtime.create')).toHaveLength(0)
  })

  it('marks only the session account exhausted and clears the marker after a fresh rate change', async () => {
    const context = await world()
    seedRecords(context, ['a', 'b'].map(accountId => recordOf(context, accountId, { kind: 'agent',
      agent: { agentId: 'claude', launchMode: 'new', accountId } })))
    let usedPercent = 100
    const client = clientOf(context, { rates: () => [{ key: { agentId: 'claude', accountId: 'b' }, label: 'B',
      state: { kind: 'ok', fetchedAt: 1000, windows: [{ durationMinutes: 300, usedPercent, resetsAt: null }] },
      estimated: null, source: 'statusline' }] })
    await client.start()
    expect(sessionOf(client, 'a')?.agent?.accountExhausted).toBeUndefined()
    expect(sessionOf(client, 'b')?.agent?.accountExhausted).toBe(true)
    usedPercent = 10
    client.manager.ratesChanged()
    expect(sessionOf(client, 'b')?.agent?.accountExhausted).toBeUndefined()
  })

  it('draws the limit recovery of an agent session and recomposes when it moves', async () => {
    const context = await world()
    seedRecords(context, [recordOf(context, 'b', { kind: 'agent', agent: { agentId: 'claude', launchMode: 'new', accountId: 'b' } })])
    let recovery: SessionLimitRecoveryInfo | null = null
    const client = clientOf(context, { limitRecovery: () => recovery })
    await client.start()
    expect(sessionOf(client, 'b')?.limitRecovery).toBeUndefined()
    recovery = { state: 'failed', limit: { account: { accountId: 'b', label: 'B' }, window: 'session', resetsAt: null }, detail: 'gone' }
    client.manager.limitRecoveryChanged()
    expect(sessionOf(client, 'b')?.limitRecovery).toEqual(recovery)
  })

  it('recomposes on a rate change only when an account becomes or stops being exhausted', async () => {
    const context = await world()
    seedRecords(context, [recordOf(context, 'b', { kind: 'agent', agent: { agentId: 'claude', launchMode: 'new', accountId: 'b' } })])
    let usedPercent = 50
    const client = clientOf(context, { rates: () => [{ key: { agentId: 'claude', accountId: 'b' }, label: 'B',
      state: { kind: 'ok', fetchedAt: 1000, windows: [{ durationMinutes: 300, usedPercent, resetsAt: null }] },
      estimated: null, source: 'statusline' }] })
    await client.start()
    client.manager.ratesChanged()
    client.manager.snapshot()
    const recompose = vi.spyOn(client.manager as unknown as { recompose: () => unknown }, 'recompose')
    usedPercent = 60
    client.manager.ratesChanged()
    client.manager.snapshot()
    expect(recompose).not.toHaveBeenCalled()
    usedPercent = 100
    client.manager.ratesChanged()
    expect(sessionOf(client, 'b')?.agent?.accountExhausted).toBe(true)
    expect(recompose).toHaveBeenCalledTimes(1)
  })

  it('recomposes on a rate change when the label of a session account changed', async () => {
    const context = await world()
    seedRecords(context, [recordOf(context, 'b', { kind: 'agent', agent: { agentId: 'claude', launchMode: 'new', accountId: 'b' } })])
    let label = 'Work'
    const client = clientOf(context, {
      accounts: { labelOf: () => label } as unknown as SessionManagerDeps['accounts'],
      rates: () => [{ key: { agentId: 'claude', accountId: 'b' }, label: 'B',
        state: { kind: 'ok', fetchedAt: 1000, windows: [{ durationMinutes: 300, usedPercent: 10, resetsAt: null }] },
        estimated: null, source: 'statusline' }] })
    await client.start()
    client.manager.ratesChanged()
    expect(sessionOf(client, 'b')?.agent?.accountLabel).toBe('Work')

    label = 'Renamed'
    client.manager.ratesChanged()

    expect(sessionOf(client, 'b')?.agent?.accountLabel).toBe('Renamed')
  })

  it('restarts a live session by stopping it, waiting for it to go, and resuming it', async () => {
    const context = await world()
    const stop = handleStop(context, { exits: true })
    seedRecords(context, [recordOf(context, 's1', {
      life: 'live',
      binding: { hostInstanceId: 'fake-host-1', generation: 1 },
    })])
    context.runtimes.set('s1', runtime('s1'))
    context.publishDescriptor()
    const client = clientOf(context)
    await client.start()
    await writable(client)

    expect(await client.manager.restartSession('s1')).toEqual({ ok: true, value: undefined })
    expect(stop.calls()).toBe(1)
    expect(sessionOf(client, 's1')?.life).toBe('live')
    // The stop writes the finished mark and the reopen takes it off: running a session is the
    // opposite of being done with it, and a restart must not leave it filed as finished. The
    // witnesses of the old ending go with it, so the row reads as what it is - live.
    expect(sessionOf(client, 's1')?.completed).toBeUndefined()
    expect(sessionOf(client, 's1')?.outcome).toBeUndefined()
    expect(client.errors).toEqual([])
  }, 20_000)

  /**
   * Slow by design: it spends the whole exit budget, which is the only way to prove the wait is
   * bounded and that the refusal names the right problem rather than the reopen's.
   */
  /**
   * The precondition defect, made deterministic by holding ONE answer. `presence` says the events
   * socket subscribed; controller authority is a separate call, and a mutation started between the
   * two is refused with `no-lease` - which is how the budget test below read `no-lease` where it
   * expects `live-refused`, blaming a five second budget it never entered.
   */
  it('has running presence with no authority while the acquire answer is held', async () => {
    const context = await world()
    const stop = handleStop(context, { exits: false })
    seedRecords(context, [recordOf(context, 's1', {
      life: 'live',
      binding: { hostInstanceId: 'fake-host-1', generation: 1 },
    })])
    context.runtimes.set('s1', runtime('s1'))
    context.publishDescriptor()
    const held = context.host.hold('controller.acquire')
    // This test is about the precondition, not about the budget: the virtual clock keeps the
    // five seconds the second restart spends off the wall clock.
    const client = clientOf(context, { exitClock: virtualClock().clock })
    await client.start()
    const waiting = writable(client).then(() => 'writable' as const)
    await vi.waitFor(
      () => expect(client.manager.snapshot().host.presence).toBe('running'),
      { timeout: 5_000 },
    )

    // Presence is up and the Host has already granted; only the answer is still on the wire.
    expect(client.manager.debugStatus().lease.leaseId).toBeNull()
    const early = await client.manager.restartSession('s1')
    expect(early.ok).toBe(false)
    if (!early.ok) expect(early.code).toBe('no-lease')
    expect(stop.calls()).toBe(0)

    // A bounded wait is the only way to assert that something does NOT happen. It cannot expire
    // wrongly: the gate is shut, so the authority this waits against cannot arrive at all.
    const raced = await Promise.race([
      waiting,
      new Promise<string>((resolve) => setTimeout(() => resolve('still waiting'), 300)),
    ])
    expect(raced).toBe('still waiting')

    held.release()
    await waiting
    const refusal = await client.manager.restartSession('s1')
    expect(refusal.ok).toBe(false)
    if (!refusal.ok) expect(refusal.code).toBe('live-refused')
    expect(stop.calls()).toBe(1)
  }, 30_000)

  it('refuses when the stopped process is still running after the budget', async () => {
    const context = await world()
    const stop = handleStop(context, { exits: false })
    seedRecords(context, [recordOf(context, 's1', {
      life: 'live',
      binding: { hostInstanceId: 'fake-host-1', generation: 1 },
    })])
    context.runtimes.set('s1', runtime('s1'))
    context.publishDescriptor()
    const virtual = virtualClock()
    const client = clientOf(context, { exitClock: virtual.clock })
    await client.start()
    await writable(client)

    const refusal = await client.manager.restartSession('s1')
    expect(refusal.ok).toBe(false)
    if (!refusal.ok) expect(refusal.code).toBe('live-refused')
    expect(stop.calls()).toBe(1)
    // The budget really was spent, on the virtual clock: the refusal is the end of a five second
    // wait and not something that gave up earlier for another reason.
    expect(virtual.elapsed()).toBeGreaterThanOrEqual(5_000)
    // One create for the original session and none for a resume that was never reached.
    expect(client.errors).toEqual([])
  }, 30_000)

  it('resumes a session that was not running without asking the Host to stop anything', async () => {
    const context = await world()
    const stop = handleStop(context, { exits: true })
    seedRecords(context, [recordOf(context, 's1', { life: 'lost', binding: null })])
    context.publishDescriptor()
    const client = clientOf(context)
    await client.start()
    await writable(client)

    expect(await client.manager.restartSession('s1')).toEqual({ ok: true, value: undefined })
    expect(stop.calls()).toBe(0)
    expect(sessionOf(client, 's1')?.life).toBe('live')
  }, 20_000)

  it('answers not-found when there is no such session to restart', async () => {
    const context = await world()
    context.publishDescriptor()
    const client = clientOf(context)
    await client.start()

    const refusal = await client.manager.restartSession('nobody')
    expect(refusal.ok).toBe(false)
    if (!refusal.ok) expect(refusal.code).toBe('not-found')
  }, 20_000)

  describe('service lifetime across restarts', () => {
    function serviceRecord(context: World, runId: string, parentId: string): SessionRecord {
      return recordOf(context, runId, {
        life: 'live',
        title: 'web',
        binding: { hostInstanceId: 'fake-host-1', generation: 1 },
        commands: [{ command: 'pnpm dev', cwd: context.root }],
        scriptOf: { sessionId: parentId, phase: 'inner', scriptId: 'service', name: 'web' },
      })
    }

    function requestedRecord(context: World, runId: string, parentId: string): SessionRecord {
      return recordOf(context, runId, {
        life: 'live',
        title: 'tests',
        binding: { hostInstanceId: 'fake-host-1', generation: 1 },
        commands: [{ command: 'pnpm test', cwd: context.root }],
        scriptOf: { sessionId: parentId, phase: 'inner', scriptId: 'requested', name: 'tests' },
      })
    }

    it('keeps a live service with its binding across restartSession while stopping a requested run', async () => {
      const context = await world()
      handleStop(context, { exits: true })
      seedRecords(context, [
        recordOf(context, 'p1', { life: 'live', binding: { hostInstanceId: 'fake-host-1', generation: 1 } }),
        serviceRecord(context, 'svc-1', 'p1'),
        requestedRecord(context, 'req-1', 'p1'),
      ])
      for (const id of ['p1', 'svc-1', 'req-1']) context.runtimes.set(id, runtime(id))
      context.publishDescriptor()
      const client = clientOf(context)
      await client.start()
      await writable(client)
      await reconciled(client)

      expect(await client.manager.restartSession('p1')).toEqual({ ok: true, value: undefined })
      expect(sessionOf(client, 'p1')?.life).toBe('live')
      expect(sessionOf(client, 'svc-1')?.life).toBe('live')
      expect(storedRecord(context, 'svc-1')?.binding).toEqual({ hostInstanceId: 'fake-host-1', generation: 1 })
      expect(storedRecord(context, 'svc-1')?.stopRequested).toBeUndefined()
      expect(context.runtimes.has('svc-1')).toBe(true)
      expect(context.runtimes.has('req-1')).toBe(false)
      expect(client.manager.heldParents(Date.now()).has('p1')).toBe(false)
    }, 20_000)

    it('stops a live service on stopSession and collapses it with a stopped history entry', async () => {
      const context = await world()
      context.host.handle('runtime.stop', (body) => {
        const target = body.target as RuntimeRef
        const existing = context.runtimes.get(target.runtimeSessionId)
        if (existing) context.runtimes.set(target.runtimeSessionId, { ...existing, alive: false, exitCode: 0, exitedAt: Date.now() })
        return { body: { servedByHostInstanceId: context.host.descriptor().hostInstanceId, target, diagnostic: 'stopped' } satisfies RuntimeMutationAck }
      })
      seedRecords(context, [
        recordOf(context, 'p1', {
          life: 'live',
          binding: { hostInstanceId: 'fake-host-1', generation: 1 },
          worktree: { kind: 'svn', repositoryRoot: context.root, worktreePath: context.root, branch: 'http://svn.local/p', baseCommit: 'r1' },
        }),
        serviceRecord(context, 'svc-1', 'p1'),
      ])
      for (const id of ['p1', 'svc-1']) context.runtimes.set(id, runtime(id))
      context.publishDescriptor()
      const client = clientOf(context)
      await client.start()
      await writable(client)
      await reconciled(client)

      expect(await client.manager.stopSession('p1')).toEqual({ ok: true, value: undefined })
      // Additional reconcile passes settle and collapse the stopped service.
      await client.manager.removeSession('never-existed')
      await client.manager.removeSession('never-existed')
      expect(storedRecord(context, 'svc-1')).toBeUndefined()
      expect(storedRecord(context, 'p1')?.scriptRuns).toContainEqual(expect.objectContaining({
        runId: 'svc-1', scriptId: 'service', outcome: 'stopped',
      }))
    }, 20_000)

    it('clears the hold when restart reopen fails, and stops the service on the next pass', async () => {
      const context = await world()
      handleStop(context, { exits: true })
      context.host.handle('runtime.create', () => ({ status: 400, body: { error: 'reopen rejected' } }))
      seedRecords(context, [
        recordOf(context, 'p1', { life: 'live', binding: { hostInstanceId: 'fake-host-1', generation: 1 } }),
        serviceRecord(context, 'svc-1', 'p1'),
      ])
      for (const id of ['p1', 'svc-1']) context.runtimes.set(id, runtime(id))
      context.publishDescriptor()
      const client = clientOf(context)
      await client.start()
      await writable(client)
      await reconciled(client)

      const restarted = await client.manager.restartSession('p1')
      expect(restarted.ok).toBe(false)
      expect(client.manager.heldParents(Date.now()).has('p1')).toBe(false)

      // Next pass sees parent ended with no hold and stops the service.
      await client.manager.removeSession('never-existed')
      expect(context.runtimes.has('svc-1')).toBe(false)
    }, 20_000)

    it('stops protecting a service once the restart hold expires', async () => {
      const context = await world()
      handleStop(context, { exits: true })
      seedRecords(context, [
        recordOf(context, 'p1', { life: 'live', binding: { hostInstanceId: 'fake-host-1', generation: 1 } }),
        serviceRecord(context, 'svc-1', 'p1'),
      ])
      for (const id of ['p1', 'svc-1']) context.runtimes.set(id, runtime(id))
      context.publishDescriptor()
      const client = clientOf(context)
      await client.start()
      await writable(client)
      await reconciled(client)

      const now = Date.now()
      const past = now - SessionManager.restartHoldMillisecondsConst
      const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(past)
      try {
        expect(await client.manager.stopAndWaitSession('p1', 'restart')).toEqual({ ok: true, value: undefined })
        expect(client.manager.heldParents(past).has('p1')).toBe(true)
        await client.manager.removeSession('never-existed')
        expect(context.runtimes.has('svc-1')).toBe(true)
      } finally {
        nowSpy.mockRestore()
      }
      // Once the real clock is past the hold deadline (while the Host lease stays valid), the next pass stops the service.
      expect(client.manager.heldParents(Date.now()).has('p1')).toBe(false)
      await client.manager.removeSession('never-existed')
      expect(context.runtimes.has('svc-1')).toBe(false)
    }, 20_000)

    it('stops the service when the agent ends by itself without a hold', async () => {
      const context = await world()
      handleStop(context, { exits: true })
      seedRecords(context, [
        recordOf(context, 'p1', { life: 'live', binding: { hostInstanceId: 'fake-host-1', generation: 1 } }),
        serviceRecord(context, 'svc-1', 'p1'),
      ])
      for (const id of ['p1', 'svc-1']) context.runtimes.set(id, runtime(id))
      context.publishDescriptor()
      const client = clientOf(context)
      await client.start()
      await writable(client)
      await reconciled(client)

      context.runtimes.set('p1', runtime('p1', { alive: false, exitCode: 0, exitedAt: Date.now() }))
      await client.manager.removeSession('never-existed')
      await client.manager.removeSession('never-existed')
      expect(sessionOf(client, 'p1')?.life).toBe('ended')
      expect(context.runtimes.has('svc-1')).toBe(false)
    }, 20_000)

    it('keeps a live service running through switchAccount', async () => {
      const context = await world()
      handleStop(context, { exits: true })
      seedRecords(context, [
        recordOf(context, 'switch', {
          kind: 'agent',
          life: 'live',
          binding: { hostInstanceId: 'fake-host-1', generation: 1 },
          agent: { agentId: 'claude', launchMode: 'new', nativeSessionId: 'conversation', accountId: 'a' },
          accountSegments: [{ accountId: 'a', from: 1_000, to: null }],
        }),
        serviceRecord(context, 'svc-1', 'switch'),
      ])
      for (const id of ['switch', 'svc-1']) context.runtimes.set(id, runtime(id))
      context.publishDescriptor()
      const client = clientOf(context, {
        accounts: {
          exists: () => true,
          defaultAccount: () => ({ accountId: 'main', noFreeAccount: false }),
          launchEnv: async () => ({}),
          usable: async () => true,
        },
      })
      await client.start()
      await writable(client)
      await reconciled(client)

      expect(await client.manager.switchAccount('switch', 'b')).toEqual({ ok: true, value: undefined })
      expect(sessionOf(client, 'switch')?.life).toBe('live')
      expect(sessionOf(client, 'svc-1')?.life).toBe('live')
      expect(context.runtimes.has('svc-1')).toBe(true)
    }, 20_000)
  })

  describe('services across Host restart', () => {
    function serviceRecord(context: World, runId: string, parentId: string, cwd = context.root): SessionRecord {
      return recordOf(context, runId, {
        life: 'live',
        title: 'web',
        binding: { hostInstanceId: 'fake-host-1', generation: 1 },
        commands: [{ command: 'pnpm dev', cwd }],
        scriptOf: { sessionId: parentId, phase: 'inner', scriptId: 'service', name: 'web' },
      })
    }

    it('restarts the Host with a live service, restores it with the same command/cwd/title and records the old run stopped', async () => {
      const context = await world()
      const serviceCwd = join(context.root, 'service-app')
      mkdirSync(serviceCwd, { recursive: true })
      seedRecords(context, [
        recordOf(context, 'p1', {
          kind: 'agent',
          life: 'live',
          binding: { hostInstanceId: 'fake-host-1', generation: 1 },
          agent: { agentId: 'claude', launchMode: 'new', nativeSessionId: 'p1-conversation' },
        }),
        serviceRecord(context, 'svc-1', 'p1', serviceCwd),
      ])
      for (const id of ['p1', 'svc-1']) context.runtimes.set(id, runtime(id))
      context.publishDescriptor()
      const client = clientOf(context, { spawnPublishes: true })
      await client.start()
      await writable(client)
      await reconciled(client)
      await replacementHost(context)

      expect(await client.manager.restartHost('fake-host-1')).toEqual({ ok: true, value: { warnings: [] } })
      expect(sessionOf(client, 'p1')?.life).toBe('live')

      // Settle and collapse the old lost service run now that the parent is live on the replacement Host.
      await client.manager.removeSession('never-existed')
      await client.manager.removeSession('never-existed')
      expect(storedRecord(context, 'svc-1')).toBeUndefined()
      expect(storedRecord(context, 'p1')?.scriptRuns).toContainEqual(expect.objectContaining({
        runId: 'svc-1', scriptId: 'service', outcome: 'stopped',
      }))

      const restored = client.manager.snapshot().sessions.filter((session) => session.script?.scriptId === 'service')
      expect(restored).toHaveLength(1)
      expect(restored[0].sessionId).not.toBe('svc-1')
      expect(restored[0]).toMatchObject({ life: 'live', title: 'web', script: { parentId: 'p1', phase: 'inner', scriptId: 'service' } })
      expect(storedRecord(context, restored[0].sessionId)?.commands).toEqual([{ command: 'pnpm dev', cwd: serviceCwd }])
    }, 20_000)

    it('leaves every service live and unmarked when controller.restart is refused, and a later stop still stops it', async () => {
      const context = await world()
      handleStop(context, { exits: true })
      context.host.handle('host.stop', () => ({ status: 500, body: { error: 'host refused stop' } }))
      seedRecords(context, [
        recordOf(context, 'p1', { life: 'live', binding: { hostInstanceId: 'fake-host-1', generation: 1 } }),
        serviceRecord(context, 'svc-1', 'p1'),
      ])
      for (const id of ['p1', 'svc-1']) context.runtimes.set(id, runtime(id))
      context.publishDescriptor()
      const client = clientOf(context)
      await client.start()
      await writable(client)
      await reconciled(client)

      const restarted = await client.manager.restartHost('fake-host-1')
      expect(restarted.ok).toBe(false)
      expect(sessionOf(client, 'svc-1')?.life).toBe('live')
      expect(storedRecord(context, 'svc-1')?.stopRequested).toBeUndefined()
      expect(context.runtimes.has('svc-1')).toBe(true)

      expect(await client.manager.stopSession('p1')).toEqual({ ok: true, value: undefined })
      expect(context.runtimes.has('p1')).toBe(false)
      expect(context.runtimes.has('svc-1')).toBe(false)
    }, 20_000)

    it('does not start a service whose parent failed to reopen during Host restart and adds no service failure', async () => {
      const context = await world()
      seedRecords(context, [
        recordOf(context, 'p1', { life: 'live', binding: { hostInstanceId: 'fake-host-1', generation: 1 } }),
        serviceRecord(context, 'svc-1', 'p1'),
      ])
      for (const id of ['p1', 'svc-1']) context.runtimes.set(id, runtime(id))
      context.publishDescriptor()
      const client = clientOf(context, { spawnPublishes: true })
      await client.start()
      await writable(client)
      await reconciled(client)
      const replacement = await replacementHost(context)
      replacement.handle('runtime.create', (body) => {
        if (body.runtimeSessionId === 'p1') return { status: 400, body: { error: 'parent launch rejected' } }
        return { body: { session: runtime(String(body.runtimeSessionId)), hostInstanceId: 'replacement-host' } satisfies RuntimeResult }
      })

      const result = await client.manager.restartHost('fake-host-1')
      expect(result).toMatchObject({ ok: false, code: 'op-rejected' })
      if (result.ok) throw new Error('expected restartHost to report parent failure')
      expect(result.detail).toContain('p1')
      expect(result.detail).not.toContain('web')
      expect(replacement.calls.filter((call) => call.name === 'runtime.create').map((call) => call.body.runtimeSessionId))
        .toEqual(['p1'])
      expect(client.manager.snapshot().sessions.filter((session) => session.script?.scriptId === 'service' && session.life === 'live'))
        .toEqual([])
    }, 20_000)

    it('restores nothing after stopHost with a live service', async () => {
      const context = await world()
      seedRecords(context, [
        recordOf(context, 'p1', { life: 'live', binding: { hostInstanceId: 'fake-host-1', generation: 1 } }),
        serviceRecord(context, 'svc-1', 'p1'),
      ])
      for (const id of ['p1', 'svc-1']) context.runtimes.set(id, runtime(id))
      context.publishDescriptor()
      const client = clientOf(context, { spawnPublishes: true })
      await client.start()
      await writable(client)
      await reconciled(client)
      const file = HostDescriptorPaths.descriptorFile(context.configIdentity, 'development')
      context.host.handle('host.stop', () => {
        context.host.publish({ kind: 'host-stopping' })
        rmSync(file)
        return { body: { stopping: true, live: context.runtimes.size } }
      })

      expect(await client.manager.stopHost('fake-host-1')).toEqual({ ok: true, value: { warnings: [] } })
      await vi.waitFor(() => expect(client.manager.snapshot().host.presence).toBe('unreachable'))
      expect(client.spawns()).toBe(0)
      expect(storedRecord(context, 'svc-1')?.stopRequested).toBeUndefined()

      // Even if a replacement Host starts later, nothing restores the stopped Host's service.
      const replacement = await replacementHost(context)
      context.publishDescriptor()
      await writable(client)
      await client.manager.removeSession('never-existed')
      await client.manager.removeSession('never-existed')
      expect(replacement.calls.filter((call) => call.name === 'runtime.create')).toEqual([])
      expect(storedRecord(context, 'svc-1')).toBeUndefined()
    }, 20_000)
  })

  it('reports a live runtime nobody recorded as an orphan, and adopts it into a record', async () => {
    const context = await world()
    context.publishDescriptor()
    const client = clientOf(context)
    await client.start()
    await writable(client)

    const stray = runtime('stray-1', { startedAt: 4_242 })
    context.runtimes.set(stray.runtimeSessionId, stray)
    // The event is what a Host really sends; the manager is expected to go and look for itself.
    context.host.publish({ kind: 'runtime-created', session: stray })
    await vi.waitFor(
      () => expect(client.manager.snapshot().orphans).toEqual([
        { runtimeSessionId: 'stray-1', alive: true, startedAt: 4_242 },
      ]),
      { timeout: 5_000 },
    )

    valueOf(await client.manager.adoptOrphan('stray-1'))
    const snapshot = client.manager.snapshot()
    expect(snapshot.orphans).toEqual([])
    expect(snapshot.sessions.map((session) => session.sessionId)).toEqual(['stray-1'])
    expect(snapshot.sessions[0]).toMatchObject({ kind: 'shell', life: 'live' })
    expect(client.errors).toEqual([])
  }, 20_000)

  it('composes what it holds about the Host, carrying neither the token nor the environment', async () => {
    const context = await world()
    context.publishDescriptor()
    const client = clientOf(context)
    await client.start()
    // Presence comes from its own probe; under a loaded full suite it lagged the first good listing.
    await vi.waitFor(
      () => expect(client.manager.debugStatus()).toMatchObject({ reconcile: { lastListingOk: true }, presence: 'running' }),
      { timeout: 5_000 },
    )

    process.env.JAMAT_V3_DEBUG_MARKER = 'no-window-may-see-this'
    const status = client.manager.debugStatus()
    const serialized = JSON.stringify(status)
    delete process.env.JAMAT_V3_DEBUG_MARKER

    // The two things that must never reach a renderer, asserted over the whole document rather than
    // over the fields that happen to carry them today.
    expect(serialized).not.toContain(context.host.descriptor().token)
    expect(serialized).not.toContain('no-window-may-see-this')

    expect(status.presence).toBe('running')
    expect(status.descriptor).toMatchObject({
      port: context.host.descriptor().port,
      hostInstanceId: 'fake-host-1',
      hostVersion: '0.0.0-fake',
    })
    expect(status.clientProtocol).toEqual({ major: 1, minor: 2 })
    // Read here by a different route than the one under test, from the file the Host's own build
    // info falls back to.
    expect(status.expectedHostVersion).toBe((JSON.parse(readFileSync(
      join(import.meta.dirname, '..', '..', 'app-host', 'package.json'),
      'utf8',
    )) as { version: string }).version)
    expect(status.watcher.identity).toBe(`fake-host-1:${context.host.descriptor().port}`)
    expect(status.watcher.descriptorFile).toContain('descriptor')
    expect(status.eventsSocket.connected).toBe(true)
    expect(status.eventsSocket.lastSubscribed).not.toBeNull()
    expect(status.lease.leaseId).toBe(context.host.currentLeaseId())
    expect(status.reconcile.lastReason).not.toBeNull()
    expect(status.poll).toMatchObject({ windowVisible: true, cadenceMilliseconds: 2_000 })
    expect(status.launch.ok).toBe(true)
    expect(status.launch.command).not.toBeNull()
    expect(Object.keys(status.launch)).not.toContain('env')
    expect(client.errors).toEqual([])
  }, 20_000)

  it('joins the Host runtimes to its records, keeping the dead ones and marking the orphans', async () => {
    const context = await world()
    context.publishDescriptor()
    const client = clientOf(context)
    await client.start()
    await writable(client)

    const created = valueOf(await client.manager.createSession({
      kind: 'shell',
      directory: { mode: 'adHoc', path: context.root },
      title: 'A recorded session',
    }))
    const stray = runtime('stray-1', { startedAt: 4_242 })
    context.runtimes.set(stray.runtimeSessionId, stray)
    const dead = runtime('dead-1', {
      alive: false,
      exitedAt: 5_000,
      exitCode: 3,
      exitReason: 'process-exit',
    })
    context.runtimes.set(dead.runtimeSessionId, dead)
    context.host.publish({ kind: 'runtime-created', session: stray })
    await vi.waitFor(
      () => expect(client.manager.snapshot().orphans.map((orphan) => orphan.runtimeSessionId))
        .toContain('stray-1'),
      { timeout: 5_000 },
    )

    const status = client.manager.debugStatus()
    const rows = new Map(status.runtimes.map((row) => [row.runtimeSessionId, row]))
    expect(rows.get(created.sessionId)).toMatchObject({
      sessionTitle: '001 - A recorded session',
      orphan: false,
      alive: true,
    })
    // No record, so no title: the row with nothing on the left is what an orphan looks like.
    expect(rows.get('stray-1')).toMatchObject({ sessionTitle: null, orphan: true, alive: true })
    // A dead runtime stays in the table. It is the difference between a session this client calls
    // ended and a process the Host is still holding.
    expect(rows.get('dead-1')).toMatchObject({
      alive: false,
      exitedAt: 5_000,
      exitCode: 3,
      exitReason: 'process-exit',
    })
    expect(status.counts).toEqual({
      live: 2,
      dead: 1,
      orphans: client.manager.snapshot().orphans.length,
    })
    expect(client.errors).toEqual([])
  }, 20_000)

  it('pings the Host and carries only the fields the surface draws', async () => {
    const context = await world()
    context.publishDescriptor()
    context.host.setHello({ runtimes: { live: 2, dead: 1 }, eventRevision: 9 })
    const client = clientOf(context)
    await client.start()
    await writable(client)

    const pinged = await client.manager.pingHost()
    expect(pinged.ok).toBe(true)
    if (!pinged.ok) throw new Error(pinged.detail)
    expect(pinged.latencyMilliseconds).toBeGreaterThanOrEqual(0)
    expect(pinged.hello).toEqual({
      protocol: { major: 1, minor: 0 },
      buildVersion: '0.0.0-fake',
      sourceRevision: 'fake-revision',
      platform: 'fake-platform',
      arch: 'fake-arch',
      hostGeneration: 'fake-generation',
      pid: process.pid,
      runtimesLive: 2,
      runtimesDead: 1,
      eventRevision: 9,
    })
    expect(client.errors).toEqual([])
  }, 20_000)

  it('answers a ping with the reason while no Host is there, and asks nothing of the network', async () => {
    const context = await world()
    const client = clientOf(context)
    await client.start()

    const pinged = await client.manager.pingHost()
    expect(pinged.ok).toBe(false)
    if (pinged.ok) throw new Error('a ping with no Host answered ok')
    expect(pinged.detail).toContain('host-unreachable')
    expect(context.host.helloCount()).toBe(0)
  }, 20_000)

  it('moves the revision only where the content moved, and emits exactly once for it', async () => {
    const context = await world()
    context.publishDescriptor()
    const client = clientOf(context)
    await client.start()
    await writable(client)
    const created = valueOf(await client.manager.createSession({
      kind: 'shell',
      directory: { mode: 'adHoc', path: context.root },
    }))

    // A refused operation still reconciles, which is a full pass over unchanged content.
    expect(await client.manager.removeSession('never-existed')).toMatchObject({ code: 'not-found' })
    const settled = client.manager.snapshot().revision
    const emitted = client.emits()
    expect(await client.manager.removeSession('never-existed')).toMatchObject({ code: 'not-found' })
    expect(client.manager.snapshot().revision).toBe(settled)
    expect(client.emits()).toBe(emitted)

    /*
     * Output moving is NOT a change to this snapshot, and the number here is the opposite of what it
     * was until 2026-08-24. `SessionInfo` carried `outputSeq` and `lastOutputAt` then, so a working
     * agent minted a revision on every poll, pushed the snapshot to every window and rebuilt the
     * whole tree over a screen nobody was touching. Nothing had drawn either field since the
     * `unread` half of the attention model was deleted, so they left the composition.
     *
     * The counters are still on the diagnostic surface, which is read when somebody asks for it.
     */
    const running = context.runtimes.get(created.sessionId)
    if (!running) throw new Error('the fake Host lost the runtime it created')
    context.runtimes.set(created.sessionId, { ...running, outputSeq: 12, lastOutputAt: 5_000 })
    expect(await client.manager.removeSession('never-existed')).toMatchObject({ code: 'not-found' })
    expect(client.manager.snapshot().revision).toBe(settled)
    expect(client.emits()).toBe(emitted)
    expect(client.manager.debugStatus().runtimes[0])
      .toMatchObject({ outputSeq: 12, lastOutputAt: 5_000 })

    /*
     * And a change that IS drawn still moves it, so the identity has not simply gone quiet.
     *
     * One reconcile writes this death twice: the listing lowers `host.liveCount` at once, and the
     * record turns `ended` only after its file write. A flush that falls between them, which the
     * 50 ms recompose gap allows on a loaded machine, composes the step between as a revision of its
     * own. So the count asserted is one emit per moved revision, not one revision. A non-zero exit
     * keeps the session out of the detached archive of cleanly ended sessions, a third writer.
     */
    context.runtimes.set(created.sessionId, { ...running, alive: false, exitCode: 3 })
    expect(await client.manager.removeSession('never-existed')).toMatchObject({ code: 'not-found' })
    const ended = client.manager.snapshot()
    expect(ended.revision).toBeGreaterThan(settled)
    expect(client.emits() - emitted).toBe(ended.revision - settled)
    expect(ended.sessions.find((session) => session.sessionId === created.sessionId)?.life).toBe('ended')
    expect(client.errors).toEqual([])
  }, 20_000)

  describe('coalesced recompose', () => {
    interface Internals {
      changed(): void
      records: { update(sessionId: string, change: (record: SessionRecord) => SessionRecord | null): Promise<boolean> }
    }

    async function settledClient(): Promise<{ client: Client; internals: Internals; sessionId: string }> {
      const context = await world()
      context.publishDescriptor()
      const client = clientOf(context)
      await client.start()
      await writable(client)
      const created = valueOf(await client.manager.createSession({ kind: 'shell', directory: { mode: 'adHoc', path: context.root } }))
      client.manager.snapshot()
      await new Promise((done) => setTimeout(done, 100))
      return { client, internals: client.manager as unknown as Internals, sessionId: created.sessionId }
    }

    it('turns a burst of changes into one emit and one revision', async () => {
      const { client, internals, sessionId } = await settledClient()
      const revision = client.manager.snapshot().revision
      const emitted = client.emits()
      await internals.records.update(sessionId, (record) => ({ ...record, note: 'burst' }))

      for (let index = 0; index < 100; index += 1) internals.changed()
      await new Promise((done) => setTimeout(done, 100))

      expect(client.emits()).toBe(emitted + 1)
      expect(client.manager.snapshot().revision).toBe(revision + 1)
      expect(client.manager.snapshot().sessions.find((session) => session.sessionId === sessionId)?.note).toBe('burst')
      expect(client.emits()).toBe(emitted + 1)
    }, 20_000)

    it('answers a pull while a change is pending with the new content, and emits for it once', async () => {
      const { client, internals, sessionId } = await settledClient()
      const revision = client.manager.snapshot().revision
      const emitted = client.emits()
      await internals.records.update(sessionId, (record) => ({ ...record, note: 'pulled' }))

      internals.changed()
      const pulled = client.manager.snapshot()

      expect(pulled.revision).toBe(revision + 1)
      expect(pulled.sessions.find((session) => session.sessionId === sessionId)?.note).toBe('pulled')
      expect(client.emits()).toBe(emitted + 1)
      await new Promise((done) => setTimeout(done, 100))
      expect(client.emits()).toBe(emitted + 1)
    }, 20_000)
  })

  /*
   * One poll, one listing. The work-state monitor holds no timer and cannot ask for a listing at
   * all: it is handed the one the manager already fetched, and everything it learns arrives through
   * that. A session classified here is the proof that the hand-over happens.
   */
  it('continues ready sync for another worktree when one hash read refuses', async () => {
    const context = await world()
    seedRecords(context, ['broken', 'ready'].map((id) => recordOf(context, id, {
      life: 'live', worktree: { kind: 'svn', repositoryRoot: context.root, worktreePath: join(context.root, '.worktrees', id), branch: 'url', baseCommit: 'r1' },
      worktreeLifecycle: { version: 0, actionId: null, phase: 'active', outOfDate: 0, journal: [], facts: {
        worker: { liveness: 'alive', resumeFailures: 0, ready: { at: 1, hashes: {} } },
      } },
    })))
    for (const id of ['broken', 'ready']) context.runtimes.set(id, runtime(id))
    const ready = vi.spyOn(WorkerReady.prototype, 'current').mockImplementation(async (id) => {
      if (id === 'broken') throw new Error('Cannot prove the complete directory hash')
      return true
    })
    const idle = vi.spyOn(SessionManager.prototype, 'workerIdle').mockReturnValue(true)
    const sync = vi.spyOn(SyncStep.prototype, 'run').mockResolvedValue({ ok: true, value: { revision: 2, conflicts: [] } })
    try {
      context.publishDescriptor()
      const client = clientOf(context)
      await client.start()
      await vi.waitFor(() => expect(sync).toHaveBeenCalledWith('ready', 'ready'))
      expect(client.errors).toContain('Ready sync for broken: Cannot prove the complete directory hash')
      expect(sync).not.toHaveBeenCalledWith('broken', 'ready')
    } finally { ready.mockRestore(); idle.mockRestore(); sync.mockRestore() }
  })

  // A Finish waited 1 min 25 s on Sync now after its worker was idle (UA1-J14-4).
  it('hands a sync that waits for a busy worker on to the Finish once the look finds the worker idle', async () => {
    const context = await world()
    const worktreePath = join(context.root, '.worktrees', 'busy')
    seedRecords(context, [recordOf(context, 'busy', {
      kind: 'agent', life: 'live', agent: { agentId: 'claude', launchMode: 'new', nativeSessionId: 'busy-conversation' },
      worktree: { kind: 'svn', repositoryRoot: context.root, worktreePath, branch: 'url', baseCommit: 'r1' },
      worktreeLifecycle: { version: 2, actionId: 'busy-action', phase: 'waiting', step: 'syncing', outOfDate: 0, journal: [],
        wait: { kind: 'worker-busy', reason: 'Sync waits for an idle worker or your confirmation: the worker is working', at: 1 },
        execution: { root: worktreePath, checks: [], checkCursor: 0, rootCursor: 0, evidence: [], requestedBy: 'window', startedAt: 1 },
        facts: { worker: { liveness: 'alive', resumeFailures: 0 } } },
    })])
    context.runtimes.set('busy', runtime('busy'))
    let idle = false
    const idleness = vi.spyOn(SessionManager.prototype, 'workerIdle').mockImplementation(() => idle)
    const resumed = vi.spyOn(FinishDriver.prototype, 'workerIdle').mockResolvedValue(undefined)
    try {
      context.publishDescriptor()
      const client = clientOf(context)
      await client.start()
      await writable(client)
      expect(resumed).not.toHaveBeenCalled()
      idle = true
      await vi.waitFor(() => expect(resumed).toHaveBeenCalledWith('busy'), { timeout: 10_000 })
    } finally { idleness.mockRestore(); resumed.mockRestore() }
  }, 20_000)

  it('reports a detached Finish drive whose lifecycle cannot be saved instead of rejecting unhandled', async () => {
    const context = await world()
    const worktreePath = join(context.root, '.worktrees', 'unsaved')
    seedRecords(context, [recordOf(context, 'unsaved', {
      kind: 'agent', life: 'live', agent: { agentId: 'claude', launchMode: 'new', nativeSessionId: 'unsaved-conversation' },
      worktree: { kind: 'svn', repositoryRoot: context.root, worktreePath, branch: 'url', baseCommit: 'r1' },
      worktreeLifecycle: { version: 2, actionId: 'unsaved-action', phase: 'waiting', step: 'syncing', outOfDate: 0, journal: [],
        wait: { kind: 'worker-busy', reason: 'Sync waits for an idle worker or your confirmation: the worker is working', at: 1 },
        execution: { root: worktreePath, checks: [], checkCursor: 0, rootCursor: 0, evidence: [], requestedBy: 'window', startedAt: 1 },
        facts: { worker: { liveness: 'alive', resumeFailures: 0 } } },
    })])
    context.runtimes.set('unsaved', runtime('unsaved'))
    const idleness = vi.spyOn(SessionManager.prototype, 'workerIdle').mockReturnValue(true)
    const resumed = vi.spyOn(FinishDriver.prototype, 'workerIdle').mockRejectedValue(new Error('The Finish lifecycle could not be saved'))
    try {
      context.publishDescriptor()
      const client = clientOf(context)
      await client.start()
      await vi.waitFor(() => expect(client.errors).toContain(
        'Finishing session unsaved after its worker became idle failed: The Finish lifecycle could not be saved'), { timeout: 10_000 })
    } finally { idleness.mockRestore(); resumed.mockRestore() }
  }, 20_000)

  // Native Claude background shells read background; `shellsRunning` comes only from a live service on an idle agent.
})
