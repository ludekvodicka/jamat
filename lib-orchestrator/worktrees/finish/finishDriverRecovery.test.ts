import { mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { testAssembly } from './finishTestRecords'
import { WorktreeLifecycleMigration } from '../worktreeLifecycleMigration'
import { FinishProjection } from './finishProjection'
import { SessionSteps, SessionWorkflows } from '../../sessionManager/worktreeSessionRuntime'
import { WorktreeWords } from '../view/worktreeWords'
import { WorktreeLease } from '../worktreeLease'
import { WorktreeRecovery } from '../worktreeRecovery'
import { SessionScriptsManager } from '../../sessionManager/worktreeSessionScripts'
import { SessionScriptDefinitions } from '../../sessionManager/worktreeSessionScripts'
import { WorktreeResultsStore } from '../results/worktreeResultsStore'
import { LandedRows } from '../landing/landedRows'
import { completeCheck, harness, reviewBodyOf } from './fixtures/finishDriverFixture'

describe('FinishDriver', () => {
  it.each(['window', 'cli'] as const)('exposes only the final ready review version to %s observers', async (requestedBy) => {
    const h = await harness()
    const versions: number[] = []
    let preparing = false
    const update = h.records.update.bind(h.records)
    vi.spyOn(h.records, 'update').mockImplementation(async (...args) => {
      const result = await update(...args)
      const record = h.records.get('worker')!
      const state = record.worktreeLifecycle!
      if (state.step === 'reviewing' && state.execution !== undefined) {
        const workflow = SessionWorkflows.of(record, () => null)!
        const body = workflow.rounds.flatMap((round) => round.steps).some((step) => step.body?.kind === 'commit')
        if (!WorktreeWords.reviewReady(state)) {
          preparing = true
          expect(body).toBe(false)
          expect(workflow.actions.some((action) => action.requiresCommit)).toBe(false)
          expect(workflow.summary).toBe('Preparing the synced review')
          expect(WorktreeWords.presentation(state)).toMatchObject({ tone: 'running' })
        } else {
          expect(body).toBe(true)
          expect(workflow.actions.some((action) => action.requiresCommit)).toBe(true)
          expect(WorktreeWords.presentation(state)).toMatchObject({ title: 'Ready for validation', tone: 'wait' })
          versions.push(state.version)
        }
      }
      return result
    })
    expect(await h.driver.start('worker', { choice: 'commit', requestedBy })).toMatchObject({ ok: true })
    expect(preparing).toBe(true)
    expect([...new Set(versions)]).toEqual([h.state().version])
    const displayed = h.state().version
    await h.records.update('worker', (record) => ({ ...record, worktreeLifecycle: { ...record.worktreeLifecycle!, version: displayed + 1,
      review: { ...record.worktreeLifecycle!.review!, version: displayed + 1 } } }))
    expect(await h.driver.start('worker', { choice: 'commit', requestedBy: 'window', selection: [join(h.root, 'a.txt')],
      message: '[App] Fix file', messageSource: 'person-local', reviewVersion: displayed })).toMatchObject({ ok: false, code: 'review-stale' })
    expect(h.events).not.toContain('commit')
  })
  it('retries a rejected auth failure directly without discarding approval, then stops two identical failures across real presses (D17)', async () => {
    const h = await harness()
    h.failCommit('auth')
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    await h.approve()
    expect(h.state().wait?.kind).toBe('auth')
    expect(h.state().publishRows?.[0]?.state).toBe('failed')
    const repeated = await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    expect(repeated, JSON.stringify(h.state())).toMatchObject({ ok: true })
    expect(h.state().stoppedFailure, JSON.stringify(h.state())).toContain('Stopped after two identical failures')
    expect(await h.driver.start('worker', { choice: 'commit', requestedBy: 'cli' })).toMatchObject({ ok: false, code: 'svn-failed' })
    expect(h.events.filter((e) => e === 'commit')).toHaveLength(2)
    h.failCommit(undefined)
    expect(await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })).toMatchObject({ ok: true })
    expect(h.state().stoppedFailure).toBeUndefined()
    expect(h.events.filter((e) => e === 'commit')).toHaveLength(3)
    expect(h.state().phase).toBe('landed')
  })
  it('recovers an accepted commit after a failed response on the next press without duplicate publication', async () => {
    const h = await harness()
    h.failCommit('accepted')
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    await h.approve()
    h.deps.svn.logSince = async () => ({ ok: true, value: [{ revision: 2, author: null, date: Date.now(), message: '[App] Fix file', paths: ['/trunk/a.txt'] }] })
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    expect(h.events.filter((e) => e === 'commit')).toHaveLength(1)
    expect(h.state().execution?.evidence.map((row) => row.revision)).toEqual([2])
    expect(h.state().verified?.[0].revision).toBe(2)
  })
  it('reviews a corrective publication explicitly and retains both revisions while ordinary Retry only verifies', async () => {
    const h = await harness()
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    const publish = h.deps.svn.publicationRows
    h.deps.svn.publicationRows = async (...args) => { h.setHash('edited-after-publication'); return publish(...args) }
    await h.approve()
    expect(h.state().wait?.kind).toBe('published-with-differences')
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    expect(h.events.filter((e) => e === 'commit')).toHaveLength(1)
    h.setDirty(['a.txt'])
    h.deps.svn.publicationRows = publish
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window', reviewCorrection: true })
    expect(h.state().step).toBe('reviewing')
    await h.approve()
    expect(h.events.filter((e) => e === 'commit')).toHaveLength(2)
    expect(h.state().execution?.evidence.map((row) => row.revision)).toEqual([3])
    expect(h.state().publication?.revisions.map((row) => row.revision)).toEqual([2, 3])
    const result = await h.results.list({ sessionId: 'worker' })
    expect(result.find((row) => row.result === 'committed')?.revisions.map((row) => row.revision)).toEqual([2, 3])
  })
  it('keeps in the result the message each repository was committed with, not an earlier draft', async () => {
    const h = await harness()
    h.deps.svn.assembly = async () => ({ ok: true, value: testAssembly() })
    const paths = ['lib/ea/a.txt', 'a.txt']
    for (const path of paths) { await mkdir(join(h.root, path, '..'), { recursive: true }); await writeFile(join(h.root, path), 'worker\r\n') }
    h.setDirty(paths)
    const roots = ['lib/ea', ''].map((own, index) => ({ own, path: join(h.root, own), pinned: false,
      changed: [{ path: 'a.txt', kind: 'item' as const, conflict: false }], repository: ['https://svn/ea', 'https://svn/app'][index] }))
    h.deps.svn.reviewRoots = async () => ({ ok: true, value: roots })
    h.deps.svn.lowerBounds = async () => ({ ok: true, value: Object.fromEntries(roots.map((root) => [root.own,
      { repository: root.repository, base: '/trunk', rootBase: 1, since: 1 }])) })
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    const finals = { '[ea]': '[ea] EA version 2', '[app]': '[app] Limit 20 without the legacy cap' }
    const repositories = h.state().review!.repositories!.map((row) => ({ ...row, message: finals[row.expectedPrefix as keyof typeof finals], source: 'person-local' as const }))
    expect(await h.driver.start('worker', { choice: 'commit', requestedBy: 'window', selection: paths.map((path) => join(h.root, path)),
      message: '[app] Limit 20 (first draft)', messageSource: 'person-local', repositories, reviewVersion: h.state().version })).toMatchObject({ ok: true })
    expect(h.state().phase).toBe('landed')
    const result = (await h.results.list({ sessionId: 'worker' })).find((row) => row.result === 'committed')!
    expect(result.message).toBe('[app] Limit 20 without the legacy cap')
    expect(result.messages?.map((row) => [row.repository, row.message]).sort()).toEqual([['https://svn/app', '[app] Limit 20 without the legacy cap'], ['https://svn/ea', '[ea] EA version 2']])
    expect(WorktreeResultsStore.dtoOf(result).messages).toEqual(result.messages)
  })
  it('names the mount of two repositories of one name and keeps the source of each repository message (UA1-J12-5, UA1-J12-7)', async () => {
    const h = await harness()
    h.deps.svn.assembly = async () => ({ ok: true, value: testAssembly() })
    const paths = ['lib/ea/a.txt', 'a.txt']
    for (const path of paths) { await mkdir(join(h.root, path, '..'), { recursive: true }); await writeFile(join(h.root, path), 'worker\r\n') }
    h.setDirty(paths)
    const roots = ['lib/ea', ''].map((own, index) => ({ own, path: join(h.root, own), pinned: false,
      changed: [{ path: 'a.txt', kind: 'item' as const, conflict: false }], repository: ['https://svn/ea/j12', 'https://svn/app/j12'][index] }))
    h.deps.svn.reviewRoots = async () => ({ ok: true, value: roots })
    h.deps.svn.lowerBounds = async () => ({ ok: true, value: Object.fromEntries(roots.map((root) => [root.own,
      { repository: root.repository, base: '/trunk', rootBase: 1, since: 1 }])) })
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    const repositories = h.state().review!.repositories!.map((row) => ({ ...row, message: `[j12] ${row.root === h.root ? 'App' : 'EA'} change`,
      source: row.root === h.root ? 'person-local' as const : 'agent-proposal' as const }))
    // The top-level message is the hidden one of a review with several repositories.
    expect(await h.driver.start('worker', { choice: 'commit', requestedBy: 'window', selection: paths.map((path) => join(h.root, path)),
      message: '[j12] Hidden proposal', messageSource: 'agent-proposal', repositories, reviewVersion: h.state().version })).toMatchObject({ ok: true })
    const result = (await h.results.list({ sessionId: 'worker' })).find((row) => row.result === 'committed')!
    expect(result.lines[0]).toMatch(/^Published: j12 \(\.\) r\d+, j12 \(lib\/ea\) r\d+$/)
    expect(result).toMatchObject({ message: '[j12] App change', messageSource: 'person-local' })
    expect(result.messages?.map((row) => [row.message, row.source]).sort()).toEqual([['[j12] App change', 'person-local'], ['[j12] EA change', 'agent-proposal']])
  })
  it('names the mount of a lone published repository whose name an unchanged root of the worktree has too (UA1-J13-5)', async () => {
    const h = await harness()
    h.deps.svn.assembly = async () => ({ ok: true, value: testAssembly() })
    const paths = ['lib/ea/a.txt']
    await mkdir(join(h.root, 'lib/ea'), { recursive: true })
    await writeFile(join(h.root, 'lib/ea/a.txt'), 'worker\r\n')
    h.setDirty(paths)
    const roots = ['lib/ea', ''].map((own, index) => ({ own, path: join(h.root, own), pinned: false,
      changed: own === '' ? [] : [{ path: 'a.txt', kind: 'item' as const, conflict: false }], repository: ['https://svn/ea/j12', 'https://svn/app/j12'][index] }))
    h.deps.svn.reviewRoots = async () => ({ ok: true, value: roots })
    h.deps.svn.lowerBounds = async (wanted) => ({ ok: true, value: Object.fromEntries(roots.filter((root) => wanted.some((row) => row.own === root.own))
      .map((root) => [root.own, { repository: root.repository, base: '/trunk', rootBase: 1, since: 1 }])) })
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    const repositories = h.state().review!.repositories!.map((row) => ({ ...row, message: '[j12] EA change', source: 'person-local' as const }))
    expect(repositories.map((row) => row.root)).toEqual([join(h.root, 'lib/ea')])
    expect(await h.driver.start('worker', { choice: 'commit', requestedBy: 'window', selection: paths.map((path) => join(h.root, path)),
      message: '[j12] EA change', messageSource: 'person-local', repositories, reviewVersion: h.state().version })).toMatchObject({ ok: true })
    const result = (await h.results.list({ sessionId: 'worker' })).find((row) => row.result === 'committed')!
    expect(result.lines[0]).toMatch(/^Published: j12 \(lib\/ea\) r\d+$/)
    expect(h.state().execution?.mounts).toEqual([{ own: 'lib/ea', repository: 'https://svn/ea/j12' }, { own: '', repository: 'https://svn/app/j12' }])
  })
  it('publishes two mounts before their owner with separate messages and retains partial receipts on retry', async () => {
    const h = await harness()
    h.deps.svn.assembly = async () => ({ ok: true, value: testAssembly() })
    const paths = ['shared/front/a.txt', 'shared/back/a.txt', 'a.txt']
    for (const path of paths) { await mkdir(join(h.root, path, '..'), { recursive: true }); await writeFile(join(h.root, path), 'worker\r\n') }
    h.setDirty(paths)
    const roots = ['shared/front', 'shared/back', ''].map((own, index) => ({ own, path: join(h.root, own), pinned: false,
      changed: [{ path: 'a.txt', kind: 'item' as const, conflict: false }], repository: ['https://svn/front', 'https://svn/back', 'https://svn/apps'][index] }))
    h.deps.svn.reviewRoots = async () => ({ ok: true, value: roots })
    h.deps.svn.lowerBounds = async () => ({ ok: true, value: Object.fromEntries(roots.map((root) => [root.own,
      { repository: root.repository, base: '/trunk', rootBase: 1, since: 1 }])) })
    const messages: string[] = []
    const write = h.logs.writeCommitFiles.bind(h.logs)
    vi.spyOn(h.logs, 'writeCommitFiles').mockImplementation(async (...args) => { messages.push(args[3]); return write(...args) })
    const run = h.deps.runner.run.bind(h.deps.runner)
    let ownerFailures = 0
    vi.spyOn(h.deps.runner, 'run').mockImplementation(async (...args) => {
      if (args[1] === 'commit' && args[2] === h.root && ownerFailures < 4) { ownerFailures += 1; return { ok: false, failure: 'out-of-date', output: 'out of date', exitCode: 1, runId: `failed-main-${ownerFailures}` } }
      return run(...args)
    })
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    const repositories = h.state().review!.repositories!.map((row) => ({ ...row, message: `${row.expectedPrefix} Fix`, source: 'person-local' as const }))
    expect(repositories.map((row) => row.expectedPrefix)).toEqual(['[front]', '[back]', '[apps]'])
    expect(await h.driver.start('worker', { choice: 'commit', requestedBy: 'window', selection: paths.map((path) => join(h.root, path)),
      message: '[apps] Fix', messageSource: 'person-local', repositories, reviewVersion: h.state().version })).toMatchObject({ ok: true })
    expect(h.state().wait?.kind).toBe('partially-landed')
    expect(h.state().verified?.map((row) => row.root)).toEqual(roots.slice(0, 2).map((row) => row.path))
    expect(h.records.get('worker')?.commitReceipts).toHaveLength(2)
    h.setDirty(['a.txt'])
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    expect(h.state().step).toBe('reviewing')
    expect(h.records.get('worker')?.commitReceipts).toHaveLength(2)
    await h.approve()
    expect(h.state().phase).toBe('landed')
    expect(h.records.get('worker')?.commitReceipts).toHaveLength(3)
    expect(messages.slice(0, 3)).toEqual(['[front] Fix', '[back] Fix', '[apps] Fix'])
    expect(messages.at(-1)).toBe('[App] Fix file')
    expect(h.events.filter((event) => event === 'commit')).toHaveLength(3)
    expect(h.failures).toEqual([])
  })
  it.each(['finish', 'remove'] as const)('keeps the messages of mounts an earlier kept action published in the result of a later %s', async (later) => {
    const h = await harness()
    h.deps.svn.assembly = async () => ({ ok: true, value: testAssembly() })
    const paths = ['shared/front/a.txt', 'a.txt']
    for (const path of paths) { await mkdir(join(h.root, path, '..'), { recursive: true }); await writeFile(join(h.root, path), 'worker\r\n') }
    h.setDirty(paths)
    const roots = ['shared/front', ''].map((own, index) => ({ own, path: join(h.root, own), pinned: false,
      changed: [{ path: 'a.txt', kind: 'item' as const, conflict: false }], repository: ['https://svn/front', 'https://svn/apps'][index] }))
    h.deps.svn.reviewRoots = async () => ({ ok: true, value: roots })
    h.deps.svn.lowerBounds = async () => ({ ok: true, value: Object.fromEntries(roots.map((root) => [root.own,
      { repository: root.repository, base: '/trunk', rootBase: 1, since: 1 }])) })
    const run = h.deps.runner.run.bind(h.deps.runner)
    let refuse = true
    vi.spyOn(h.deps.runner, 'run').mockImplementation(async (...args) => {
      if (args[1] === 'commit' && args[2] === h.root && refuse) return { ok: false, failure: 'other', output: 'Commit blocked by pre-commit hook', exitCode: 1, runId: 'refused-main' }
      return run(...args)
    })
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    const repositories = h.state().review!.repositories!.map((row) => ({ ...row, message: `${row.expectedPrefix} Fix`, source: 'person-local' as const }))
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window', selection: paths.map((path) => join(h.root, path)),
      message: '[apps] Fix', messageSource: 'person-local', repositories, reviewVersion: h.state().version })
    const kept = h.state().actionId!
    expect(h.state().publication?.revisions.map((row) => row.repository)).toEqual(['https://svn/front'])
    await h.driver.start('worker', { choice: 'keep', requestedBy: 'window' })
    refuse = false
    h.setDirty(['a.txt'])
    if (later === 'finish') {
      await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
      expect(reviewBodyOf(h)).toMatchObject({ repositories: [{ repository: 'https://svn/apps' }], separateMessages: true })
      await h.approve()
      expect(h.state().phase).toBe('landed')
    }
    else {
      expect(await h.driver.start('worker', { choice: 'discard', requestedBy: 'window' })).toMatchObject({ ok: false, code: 'published' })
      await h.driver.start('worker', { choice: 'remove', confirmUnpublished: ['a.txt'], requestedBy: 'window' })
    }
    expect(h.state().actionId).not.toBe(kept)
    const listed = await h.results.list({ sessionId: 'worker' })
    const result = listed.find((row) => row.actionId === (later === 'finish' ? h.state().actionId : kept))!
    if (later === 'remove') {
      expect(listed).toHaveLength(1)
      expect(result.removal).toBe('removed')
    }
    expect(result.revisions.map((row) => row.repository).sort()).toEqual(later === 'finish' ? ['https://svn/apps', 'https://svn/front'] : ['https://svn/front'])
    expect(result.messages?.find((row) => row.repository === 'https://svn/front')).toEqual(later === 'finish'
      ? { repository: 'https://svn/front', revision: 2, message: '[front] Fix', adoptedFrom: kept }
      : { repository: 'https://svn/front', revision: 2, message: '[front] Fix', source: 'person-local', acknowledgedFindings: [] })
    if (later === 'finish') expect(result.messages?.find((row) => row.repository === 'https://svn/apps')).toEqual({ repository: 'https://svn/apps', revision: 3, message: '[App] Fix file', source: 'person-local', acknowledgedFindings: [] })
    expect(WorktreeResultsStore.dtoOf(result).messages).toEqual(result.messages)
  })

  it('gives a lone repository its own labelled message when it is a mount, and keeps one plain message for the project alone', async () => {
    const plain = await harness()
    await plain.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    expect(reviewBodyOf(plain)).toMatchObject({ repositories: [{ root: plain.root }] })
    expect(reviewBodyOf(plain)?.separateMessages).toBeUndefined()
    const h = await harness()
    h.deps.svn.assembly = async () => ({ ok: true, value: testAssembly() })
    await mkdir(join(h.root, 'lib/ea'), { recursive: true })
    await writeFile(join(h.root, 'lib/ea/a.txt'), 'worker\r\n')
    h.setDirty(['lib/ea/a.txt'])
    const roots = ['lib/ea', ''].map((own, index) => ({ own, path: join(h.root, own), pinned: false,
      changed: index === 0 ? [{ path: 'a.txt', kind: 'item' as const, conflict: false }] : [], repository: ['https://svn/ea', 'https://svn/app'][index] }))
    h.deps.svn.reviewRoots = async () => ({ ok: true, value: roots })
    h.deps.svn.lowerBounds = async () => ({ ok: true, value: Object.fromEntries(roots.map((root) => [root.own,
      { repository: root.repository, base: '/trunk', rootBase: 1, since: 1 }])) })
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    expect(reviewBodyOf(h)).toMatchObject({ repositories: [{ repository: 'https://svn/ea' }], separateMessages: true })
  })

  it('takes a message the person wrote without acknowledgements, but refuses an empty one', async () => {
    const h = await harness()
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    const press = { choice: 'commit' as const, requestedBy: 'window' as const, selection: [join(h.root, 'a.txt')],
      reviewVersion: h.state().version, messageSource: 'person-local' as const }
    expect(await h.driver.start('worker', { ...press, message: '' })).toMatchObject({ ok: false, code: 'message-unchecked' })
    expect(await h.driver.start('worker', { ...press, message: 'Fix file' })).toMatchObject({ ok: true })
  })

  it('answers an approval that failed before it was saved with its reason, not an uncertain outcome (Finish 072)', async () => {
    const h = await harness()
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    h.deps.svn.commitHashes = async () => ({ ok: false, code: 'svn-failed', detail: 'svn: E155004: Working copy is locked' })
    expect(await h.driver.start('worker', { choice: 'commit', requestedBy: 'window', selection: [join(h.root, 'a.txt')], reviewVersion: h.state().version,
      message: 'Fix file', messageSource: 'person-local' })).toEqual({ ok: false, code: 'svn-failed', detail: 'svn: E155004: Working copy is locked' })
    expect(h.state()).toMatchObject({ step: 'reviewing', approvedAt: undefined })
    expect(h.events).not.toContain('commit')
  })

  it('refuses only an empty proposed message and publishes one with findings without an acknowledgement', async () => {
    const h = await harness()
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    const press = { choice: 'commit' as const, requestedBy: 'window' as const, selection: [join(h.root, 'a.txt')],
      reviewVersion: h.state().version, messageSource: 'agent-proposal' as const }
    expect(await h.driver.start('worker', { ...press, message: '' })).toMatchObject({ ok: false, code: 'message-unchecked' })
    expect(h.events).not.toContain('commit')
    expect(await h.driver.start('worker', { ...press, message: 'Fix file' })).toMatchObject({ ok: true })
    expect(h.results.list({})[0].messageSource).toBe('agent-proposal')
  })

  it('refuses to discard setup source from the tested selection during publication', async () => {
    const h = await harness()
    await h.records.update('worker', (record) => ({ ...record, worktreeLifecycle: { ...record.worktreeLifecycle!, checkBaseline: { 'a.txt': 'hash' } } }))
    h.deps.svn.revertSetup = vi.fn(async () => ({ ok: true as const, value: undefined }))
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    expect(h.state().review?.selection).toEqual(['a.txt'])
    expect(await h.driver.start('worker', { choice: 'commit', requestedBy: 'window', selection: [], message: '', reviewVersion: h.state().version }))
      .toMatchObject({ ok: false, code: 'review-stale' })
    expect(h.deps.svn.revertSetup).not.toHaveBeenCalled()
    expect(h.events).not.toContain('commit')
    expect(h.events).not.toContain('remove')
  })

  it.each(['unavailable', 'ambiguous'] as const)('never replaces a migrated commit while its log is %s, including another Finish press', async (kind) => {
    const h = await harness()
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    await h.records.update('worker', (record) => ({ ...record, worktreeLifecycle: { ...record.worktreeLifecycle!, phase: 'finishing', step: 'committing',
      execution: { ...record.worktreeLifecycle!.execution!, runId: 'old-commit', verdict: { kind: 'succeeded', exitCode: 0 } } } }))
    if (kind === 'ambiguous') await h.logs.write('worker', 'old-commit', 'Connection closed without a revision')
    const syncs = h.events.filter((event) => event === 'sync').length
    await h.driver.drive('worker')
    expect(h.state().wait?.kind).toBe(kind === 'unavailable' ? 'svn-failed' : 'published-with-differences')
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    expect(h.state().phase).toBe('waiting')
    expect(h.events).not.toContain('commit')
    expect(h.events.filter((event) => event === 'sync')).toHaveLength(syncs)
    expect(h.deps.removal.remove).not.toHaveBeenCalled()
  })

  it.each([1, 4])('verifies a foreign receipt at or before HEAD %s without another commit route', async (head) => {
    const h = await harness()
    h.setDirty([])
    h.deps.svn.lowerBounds = async () => ({ ok: true, value: { '': { repository: 'url', base: '/trunk', rootBase: 1, since: head } } })
    const receipt = { scopeRoot: h.root, revision: 1, paths: ['a.txt'], at: Date.now() }
    await h.records.update('worker', (record) => ({ ...record, commitReceipts: [receipt] }))
    await h.driver.foreignCommit('worker', [receipt])
    await h.driver.drive('worker')
    expect(h.state().verified).toMatchObject([{ revision: 1, paths: ['a.txt'] }])
    expect(h.events).not.toContain('commit')
    expect(h.state().phase).toBe('landed')
    expect(h.records.get('worker')?.worktreeOutcome?.result).toBe('committed')
  })

  it.each([true, false])('bases foreign receipt completion on remaining work (remaining=%s), not obsolete approval history', async (remaining) => {
    const h = await harness()
    h.setDirty(remaining ? ['pending.txt'] : [])
    const receipt = { scopeRoot: h.root, revision: 1, paths: ['a.txt'], at: Date.now() }
    await h.records.update('worker', (record) => ({ ...record, commitReceipts: [receipt], worktreeLifecycle: { ...record.worktreeLifecycle!,
      publication: { revisions: [], verified: [], proofs: [], savedActions: [], selected: [{ repository: 'url', since: 0, paths: ['/trunk/pending.txt'] }] } } }))
    await h.driver.foreignCommit('worker', [receipt])
    await h.driver.drive('worker')
    expect(h.failures).toEqual([])
    expect(h.state().verified).toMatchObject([{ revision: 1, paths: ['a.txt'] }])
    expect(h.records.get('worker')?.worktreeOutcome?.result).toBe(remaining ? 'partial' : 'committed')
    expect(h.events).not.toContain('commit')
  })

  it('verifies foreign file and directory deletion receipts against exact publication evidence', async () => {
    const h = await harness()
    h.setDirty([])
    await rm(join(h.root, 'a.txt'))
    h.deps.svn.publicationRows = async (_root, paths) => ({ ok: true, value: { items: [], changed: paths.map((path) => ({ path, revision: 1, action: 'D' as const })) } })
    const receipt = { scopeRoot: h.root, revision: 1, paths: ['a.txt', 'removed-dir'], at: Date.now() }
    await h.records.update('worker', (record) => ({ ...record, commitReceipts: [receipt] }))
    await h.driver.foreignCommit('worker', [receipt])
    await h.driver.drive('worker')
    expect(h.state().review?.deletions).toEqual(['a.txt', 'removed-dir'])
    expect(h.state().verified?.[0].paths).toEqual(['a.txt', 'removed-dir'])
    expect(h.state().phase).toBe('landed')
    expect(h.records.get('worker')?.worktreeOutcome?.result).toBe('committed')
    expect(h.events).not.toContain('commit')
  })

  it('does not migrate or relabel recovery state when another client holds the lease', async () => {
    const h = await harness()
    const before = h.records.get('worker')!
    const other = new WorktreeLease('other-client', () => [])
    await other.within(h.root, 'finish', async () => {
      await expect(h.driver.recoverCommit('worker', { stepId: 'old', kind: 'commit', attempt: 1, cwd: h.root, args: [], runId: 'old', startedAt: 1 }))
        .rejects.toThrow(/lease is held/)
      expect(h.records.get('worker')).toEqual(before)
    })
  })

  it('refuses a changed owner before sync or publication and leaves the operation untouched', async () => {
    const h = await harness()
    h.deps.svn.ownerCheck = async () => ({ ok: false, code: 'refused', detail: 'Owner checks out another URL' })
    const before = h.state()
    expect(await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })).toMatchObject({ ok: false, detail: 'Owner checks out another URL' })
    expect(h.state()).toEqual(before)
    expect(h.events).toEqual([])
  })

  it('requires an explicit person override and keeps its failed-check result through publication', async () => {
    const h = await harness()
    h.setChecks([{ key: 'failed', scriptId: 'checks', name: 'failed', commands: [{ cwd: h.root, command: 'test' }] }])
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    await completeCheck(h, false)
    expect(await h.driver.start('worker', { choice: 'commit', requestedBy: 'cli', overrideChecks: true })).toMatchObject({ ok: false, code: 'person-only' })
    expect(await h.driver.start('worker', { choice: 'commit', requestedBy: 'window', overrideChecks: true })).toMatchObject({ ok: true })
    expect(h.state().checks).toMatchObject({ passed: false, overridden: true })
    await h.approve()
    expect(h.state().phase).toBe('landed')
    expect(h.records.get('worker')!.worktreeOutcome?.lines).toContain('checks-failed: explicitly accepted by the person')
    expect(h.deps.runs.launch).toHaveBeenCalledTimes(1)
  })

  it('keeps every settlement of the sync in the durable result, with its option and who chose it (UA1-J05-5)', async () => {
    const h = await harness()
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    const settled = (path: string, by: 'jamat' | 'agent' | 'merger' | 'person', settledWith: 'keep-both' | 'keep-mine' | 'merged' | 'take-incoming') =>
      ({ path, kind: 'text' as const, shape: 'text-overlap' as const, state: 'settled' as const, options: [], facts: {}, by, settledWith })
    await h.records.update('worker', (record) => ({ ...record, worktreeLifecycle: { ...record.worktreeLifecycle!,
      syncConflictSet: { readAt: 1, baseRevision: 1, revision: 2, more: 0, entries: [settled('newdir', 'jamat', 'keep-both'),
        settled('w.txt', 'agent', 'keep-mine'), settled('m.txt', 'merger', 'merged'), settled('p.bin', 'person', 'take-incoming')] } } }))
    await h.approve()
    expect(h.state().phase).toBe('landed')
    expect(h.records.get('worker')!.worktreeOutcome?.lines).toEqual(expect.arrayContaining(['FIXED: newdir (keep both)',
      'SETTLED: w.txt (keep mine) by the worker', 'SETTLED: m.txt (merged) by the merger', 'SETTLED: p.bin (take incoming) by the person']))
  })

  it('hands 22 conflicts to the worker and preserves them through Keep and a new Finish', async () => {
    const h = await harness()
    const paths = Array.from({ length: 22 }, (_, n) => `file-${n}.ts`)
    let unresolved = true
    const synced = h.deps.sync.run
    h.deps.sync.run = async (...args) => {
      if (!unresolved) return synced(...args)
      await h.records.update('worker', (record) => ({ ...record, worktreeLifecycle: { ...record.worktreeLifecycle!, phase: 'finishing', step: 'worker-resolving',
        syncConflictSet: { revision: 2, baseRevision: 1, readAt: Date.now(), entries: paths.map((path) => ({ path, kind: 'text', shape: 'text-overlap', state: 'agent', options: ['merged'], facts: {} })), more: 0 } } }))
      await h.deps.handoffs.conflicts('worker')
      return { ok: true, value: { sessionId: 'worker', revision: 2, conflicts: paths.map((path) => ({ path, kind: 'text' as const })) } }
    }
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    expect(h.state().step).toBe('worker-resolving')
    expect(h.state().syncConflictSet?.entries).toHaveLength(22)
    await h.driver.start('worker', { choice: 'keep', requestedBy: 'window' })
    expect(h.state().phase).toBe('kept')
    expect(h.state().syncConflictSet?.entries).toHaveLength(22)
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    expect(h.state().syncConflictSet?.entries).toHaveLength(22)
    unresolved = false
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    await h.approve()
    expect(h.state().phase).toBe('landed')
    expect(h.events.filter((event) => event === 'commit')).toHaveLength(1)
  })

  it('starts a visible Solve-with-agent helper terminal on a Finish waiting on a failed check, with the worker as parent and no gate', async () => {
    const h = await harness()
    await h.records.update('worker', (record) => ({ ...record, life: 'ended', agent: { agentId: 'claude', launchMode: 'new', nativeSessionId: 'n1', nativeSessionIdSource: 'claude-statusline' },
      worktreeLifecycle: { ...record.worktreeLifecycle!, phase: 'waiting', step: 'checking',
        execution: { root: h.root, checks: [], checkCursor: 0, rootCursor: 0, evidence: [], requestedBy: 'window', startedAt: 1 },
        wait: { kind: 'checks-failed', reason: 'The check lint did not pass', at: 5 } } }))
    h.deps.startWaitHelper = vi.fn(async (request) => ({ ok: true as const, value: { sessionId: 'helper-1', title: request.title } }))
    const solved = await h.driver.solveWithAgent('worker')
    const briefFile = h.logs.helpBriefPathOf('worker', 'finish')
    expect(solved).toEqual({ ok: true, value: { sessionId: 'helper-1', title: 'Solve tree' } })
    const [launch] = vi.mocked(h.deps.startWaitHelper).mock.calls[0]!
    expect(launch).toMatchObject({ parentSessionId: 'worker', cwd: h.root, title: 'Solve tree' })
    expect(launch.prompt).toContain(briefFile)
    const briefText = await readFile(briefFile, 'utf8')
    expect(briefText).toContain('It waits on **check-failed**: The check lint did not pass')
    expect(briefText).toContain('sessions helper-done --session-id worker --action-id finish --wait-at 5')
    expect(briefText).not.toContain('--config-identity')
    expect(h.state()).toMatchObject({ phase: 'waiting', wait: { kind: 'checks-failed' }, waitHelper: { sessionId: 'helper-1', actionId: 'finish', waitAt: 5, originWaitAt: 5 } })
    expect(h.state().execution?.runId).toBeUndefined()
  })

  it('keeps Finish waiting when the Solve-with-agent helper terminal cannot start, and refuses while not waiting', async () => {
    const h = await harness()
    await h.records.update('worker', (record) => ({ ...record, life: 'ended',
      worktreeLifecycle: { ...record.worktreeLifecycle!, phase: 'waiting', step: 'checking',
        execution: { root: h.root, checks: [], checkCursor: 0, rootCursor: 0, evidence: [], requestedBy: 'window', startedAt: 1 },
        wait: { kind: 'checks-failed', reason: 'The check lint did not pass', at: 5 } } }))
    h.deps.startWaitHelper = vi.fn(async () => ({ ok: false as const, code: 'invalid-spec' as const, detail: 'Launch failed: agy was not found on PATH' }))
    expect(await h.driver.solveWithAgent('worker'))
      .toEqual({ ok: false, code: 'invalid-spec', detail: 'Launch failed: agy was not found on PATH' })
    expect(h.state()).toMatchObject({ phase: 'waiting', wait: { kind: 'checks-failed' } })
    expect(h.state().waitHelper).toBeUndefined()
    await h.records.update('worker', (record) => ({ ...record, worktreeLifecycle: { ...record.worktreeLifecycle!, wait: undefined, phase: 'finishing' } }))
    expect(await h.driver.solveWithAgent('worker')).toEqual({ ok: false, code: 'invalid-spec', detail: 'Fix with helper needs a Finish that waits for the person' })
  })

  it('delivers a readable failed log through the production gate and reruns every check after repair', async () => {
    const h = await harness()
    h.setChecks(['first', 'second'].map((name) => ({ key: name, scriptId: 'checks', name, commands: [{ cwd: h.root, command: name }] })))
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    await completeCheck(h, true)
    expect(h.state().execution?.checkCursor).toBe(1)
    await completeCheck(h, false)
    // The person's Finish waits at the failed check; Back to work is what sends its log to the worker (J17).
    expect(h.state()).toMatchObject({ phase: 'waiting', step: 'checking', wait: { kind: 'checks-failed' } })
    expect(WorktreeWords.actions(h.state()).map((action) => action.id)).toEqual(expect.arrayContaining(['finish-again', 'override-checks', 'solve-with-agent', 'back-to-work']))
    const path = h.state().checks!.logPath
    expect(h.state().wait?.reason).toContain(`The check second did not pass: check failed. Last output: complete check output. Log: ${path}.`)
    expect(await readFile(path, 'utf8')).toBe('complete check output\n')
    expect(h.deps.handoffs.checksFailed).not.toHaveBeenCalled()
    expect(await h.driver.backToWork('worker', 'person')).toMatchObject({ ok: true })
    expect(h.state().phase).toBe('active')
    expect(h.deps.handoffs.checksFailed).toHaveBeenCalledWith('worker', expect.any(Number), path)
    h.setHash('repaired')
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    expect(h.state().execution?.checkCursor).toBe(0)
    expect(h.records.get(h.state().execution!.runId!)?.scriptOf?.name).toBe('first')
  })

  // Worktree 103 (J17): a check the person stopped ended the Finish (`checks-stopped`) with nothing to press.
  it('keeps a stopped check of an agent Finish waiting with Retry checks, and Retry runs it again', async () => {
    const h = await harness()
    h.setChecks([{ key: 'check', scriptId: 'checks', name: 'check', commands: [{ cwd: h.root, command: 'check' }] }])
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'cli' })
    const stopped = h.state().execution!.runId!
    expect(WorktreeWords.actions(h.state())[0]).toMatchObject({ id: 'stop-run', label: 'Stop check', runId: stopped })
    await h.records.update(stopped, (run) => ({ ...run, stopRequested: true }))
    await completeCheck(h, false)
    expect(h.state()).toMatchObject({ phase: 'waiting', step: 'checking', wait: { kind: 'checks-failed' } })
    expect(h.deps.handoffs.checksFailed).not.toHaveBeenCalled()
    expect(WorktreeWords.actions(h.state())[0]).toMatchObject({ id: 'finish-again', label: 'Run checks again' })
    expect(await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })).toMatchObject({ ok: true })
    await h.driver.settled('worker')
    expect(h.state()).toMatchObject({ phase: 'finishing', step: 'checking' })
    expect(h.state().execution!.runId).not.toBe(stopped)
    expect(h.records.get(h.state().execution!.runId!)?.scriptOf?.name).toBe('check')
  })

  it('preserves the failed copy and check verdict until the log can be retained', async () => {
    const h = await harness()
    h.setChecks([{ key: 'check', scriptId: 'checks', name: 'check', commands: [{ cwd: h.root, command: 'check' }] }])
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    const original = h.results.keepAttempt.bind(h.results)
    h.results.keepAttempt = async () => { throw new Error('result disk unavailable') }
    await completeCheck(h, false)
    expect(h.state().wait?.reason).toContain('result disk unavailable')
    const runId = h.state().execution!.runId
    h.results.keepAttempt = original
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    expect(h.state().checks?.passed).toBe(false)
    expect(h.state().execution?.pendingLog).toBeUndefined()
    expect(h.deps.runs.launch).toHaveBeenCalledTimes(1)
    expect(h.state().checks!.logPath).toContain(runId)
  })

  it('does not relabel a migrated person-owned dirty action for an agent Keep or Discard', async () => {
    const h = await harness()
    const old = { kind: 'finish' as const, actionId: 'old', stage: 'changes' as const, root: h.root,
      checks: [], checkCursor: 0, rootCursor: 0, rounds: { incoming: 0, lock: 0, outOfDate: 0 }, evidence: [], requestedBy: 'window' as const, startedAt: 1 }
    await h.records.update('worker', (record) => { const next = { ...record, svnAction: old }; return { ...next, worktreeLifecycle: WorktreeLifecycleMigration.fromOld(next)! } })
    const before = h.records.get('worker')
    for (const choice of ['keep', 'discard'] as const)
      expect(await h.driver.start('worker', { choice, requestedBy: 'cli' })).toMatchObject({ ok: false, code: 'person-only' })
    expect(h.records.get('worker')).toEqual(before)
  })

  it('rechecks HEAD and refreshes changed review bytes on every press', async () => {
    const h = await harness()
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    const version = h.state().version
    h.setHash('new bytes')
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    expect(h.events).toEqual(['sync', 'sync'])
    expect(h.state().review?.hashes['a.txt']).toBe('new bytes')
    expect(await h.driver.start('worker', { choice: 'commit', requestedBy: 'window', reviewVersion: version, selection: [join(h.root, 'a.txt')], message: '[App] Fix' }))
      .toMatchObject({ ok: false, code: 'review-stale' })
  })

  it('retries a published-with-differences receipt after repair without another commit', async () => {
    const h = await harness()
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    const read = h.deps.svn.publicationRows
    h.deps.svn.publicationRows = async (...args) => { const result = await read(...args); h.setHash('outside'); return result }
    await h.approve()
    expect(h.state().wait?.kind).toBe('published-with-differences')
    h.deps.svn.publicationRows = read; h.setHash('hash')
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    expect(h.state().phase).toBe('landed')
    expect(h.events.filter((event) => event === 'commit')).toHaveLength(1)
  })

  it('reads publicationRows once per published root when advance changes nothing (D2)', async () => {
    const h = await harness()
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    const publicationRows = vi.fn(h.deps.svn.publicationRows)
    h.deps.svn.publicationRows = publicationRows
    expect(await h.approve()).toMatchObject({ ok: true })
    expect(h.state().phase).toBe('landed')
    expect(publicationRows).toHaveBeenCalledTimes(1)
  })

  it('awaits actual worker exit before removal and resumes the removal continuation', async () => {
    const h = await harness()
    h.deps.awaitEnded = async () => false
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' }); await h.approve()
    expect(h.state().step).toBe('stopping-worker')
    expect(h.events).not.toContain('remove')
    h.deps.awaitEnded = async () => true
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    expect(h.events.filter((event) => event === 'commit')).toHaveLength(1)
    expect(h.state().phase).toBe('landed')
  })

  // Worktree 276: the process was gone, its record still said live, and the first removal kept the worktree.
  it('removes the worktree only once the record of the stopped worker has ended', async () => {
    const h = await harness()
    h.deps.stop = async () => ({ ok: true, value: undefined })
    h.deps.awaitEnded = async (id) => { await h.records.update(id, (record) => ({ ...record, life: 'ended' })); return true }
    const remove = h.deps.removal.remove
    const lives: (string | undefined)[] = []
    h.deps.removal.remove = async (...args) => { lives.push(h.records.get('worker')?.life); return remove(...args) }
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' }); await h.approve()
    expect(lives).toEqual(['ended'])
    expect(h.state().phase).toBe('landed')
  })
  it('syncs before review, publishes the approved bytes, verifies, stops and removes', async () => {
    const h = await harness()
    expect(await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })).toMatchObject({ ok: true })
    expect(h.state().step).toBe('reviewing')
    expect(h.events).toEqual(['sync'])
    expect(h.records.get('worker')?.svnAction).toBeUndefined()
    expect(FinishProjection.action(h.records.get('worker')!)?.stage).toBe('changes')
    expect(await h.approve()).toMatchObject({ ok: true })
    expect(h.state().wait).toBeUndefined()
    expect(h.state().phase).toBe('landed')
    expect(h.events).toEqual(['sync', 'commit', 'stop', 'remove'])
    expect(h.state().verified).toMatchObject([{ revision: 2, paths: ['a.txt'] }])
    // The main copy updates at once, without a press, and starts no resolver by itself (Finish 072).
    await vi.waitFor(() => expect(h.deps.update.startUpdate).toHaveBeenCalledWith('worker', h.records.get('worker')!.retiredWorktree!.ownerDir, 'window', false))
  })

  it('starts no UPDATE when nothing was published, and lands even when the UPDATE cannot start', async () => {
    const h = await harness()
    vi.mocked(h.deps.update.startUpdate).mockResolvedValue({ ok: false, code: 'merge-pending', detail: 'An UPDATE is already using this main copy' })
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    expect(await h.approve()).toMatchObject({ ok: true })
    expect(h.state().phase).toBe('landed')
    await vi.waitFor(() => expect(h.failures).toEqual(expect.arrayContaining([expect.stringContaining('did not start after the Finish (An UPDATE is already using this main copy)')])))
    const kept = await harness()
    await kept.driver.start('worker', { choice: 'keep', requestedBy: 'window' })
    expect(kept.deps.update.startUpdate).not.toHaveBeenCalled()
  })

  it('leaves no removal step running once the worktree is removed and the result is recorded', async () => {
    const h = await harness()
    const steps = new SessionSteps({ changed: () => {}, now: () => Date.now() })
    const remove = h.deps.removal.remove
    h.deps.steps = steps
    h.deps.removal.remove = async (sessionId, ...rest) => {
      steps.at(sessionId, { kind: 'removal', phase: 'tombstone', path: h.root })
      return remove(sessionId, ...rest)
    }
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    await h.approve()
    expect(h.state().phase).toBe('landed')
    expect(steps.infoOf(h.records.get('worker')!)?.text).not.toBe('Recording the removal')
    expect(steps.infoOf(h.records.get('worker')!)?.startedAt ?? null).toBeNull()
  })

  // Worker-agent 031: a ready sync met conflicts, Finish took a new id, and its sync refused the unfinished update of the old one.
  it('keeps the action of a sync that met conflicts before Finish, so Finish continues its update', async () => {
    const h = await harness()
    const update = { actionId: 'sync-action', generation: 'g1', root: h.root, revision: 2, cursor: 0, completed: false,
      units: [{ target: { path: h.root, url: 'https://svn.test/repos/app', repository: 'https://svn.test/repos', revision: 2, kind: 'dir' as const, pinned: false }, phase: 'updated' as const }] }
    await h.records.update('worker', (record) => ({ ...record, worktreeLifecycle: { ...record.worktreeLifecycle!, actionId: 'sync-action',
      phase: 'finishing', step: 'worker-resolving', execution: undefined, update } }))
    let seen: string | null = null
    const sync = h.deps.sync as { run: (...args: unknown[]) => Promise<unknown> }
    sync.run = async () => { seen = h.state().actionId; return { ok: false, code: 'session-working', detail: 'busy' } }
    expect(await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })).toMatchObject({ ok: true })
    expect(seen).toBe('sync-action')
    expect(h.state()).toMatchObject({ actionId: 'sync-action', update: { actionId: 'sync-action' } })
  })

  // Worker-agent 031: the worker settled a conflict of a ready sync and the main-copy update answered not-found.
  it('settles a conflict of a sync that no Finish holds yet through the sync', async () => {
    const h = await harness()
    await h.records.update('worker', (record) => ({ ...record, worktreeLifecycle: { ...record.worktreeLifecycle!, actionId: 'sync-action',
      phase: 'finishing', step: 'worker-resolving', execution: undefined,
      syncConflictSet: { readAt: 1, baseRevision: 1, revision: 2, more: 0,
        entries: [{ path: 'a.txt', kind: 'text', shape: 'text-overlap', state: 'agent', options: ['merged'], facts: {} }] } } }))
    const resolve = vi.fn(async () => ({ ok: true as const, value: { sessionId: 'worker', path: 'a.txt', state: 'settled' as const, left: 0 } }))
    h.deps.sync.resolve = resolve
    const mainCopy = vi.fn(async () => ({ ok: false as const, code: 'not-found' as const, detail: 'no SVN action' }))
    Object.assign(h.deps.update, { resolveConflict: mainCopy })
    expect(await h.driver.resolveConflict('worker', { path: 'a.txt', option: 'merged', confirm: false, requestedBy: 'cli', by: 'agent' })).toMatchObject({ ok: true })
    expect(resolve).toHaveBeenCalledWith('worker', expect.objectContaining({ path: 'a.txt', option: 'merged', requestedBy: 'cli' }))
    expect(mainCopy).not.toHaveBeenCalled()
  })

  it('waits for a busy worker as such and goes back to work without touching the worktree or the worker', async () => {
    const h = await harness()
    const sync = h.deps.sync as { run: (...args: unknown[]) => Promise<unknown> }
    const synced = sync.run
    sync.run = async () => ({ ok: false, code: 'session-working', detail: 'Sync waits for an idle worker or your confirmation' })
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    expect(h.state()).toMatchObject({ phase: 'waiting', step: 'syncing', wait: { kind: 'worker-busy' } })
    expect(FinishProjection.action(h.records.get('worker')!)?.needs?.kind).toBe('worker-busy')

    expect(await h.driver.backToWork('worker', 'agent')).toMatchObject({ ok: false, code: 'person-only' })
    expect(await h.driver.backToWork('worker', 'person')).toMatchObject({ ok: true })
    expect(h.state()).toMatchObject({ phase: 'active' })
    expect(h.state().step).toBeUndefined()
    expect(FinishProjection.action(h.records.get('worker')!)).toBeUndefined()
    expect(h.records.get('worker')?.worktree).toBeDefined()
    expect(h.events).not.toContain('stop')

    sync.run = synced
    expect(await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })).toMatchObject({ ok: true })
    expect(h.state().step).toBe('reviewing')
  })

  // The Host refuses a stop whose descendants survive and names them; the worker is not lost (UA1-J14-7).
  it('keeps the worktree with the survivors named when the Host cannot stop the worker tree', async () => {
    const h = await harness()
    const survivors = 'Owned child processes did not stop; retry Stop: PID 82792: Access is denied'
    h.deps.stop = async () => ({ ok: false, code: 'op-rejected', detail: survivors })
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    await h.approve()
    expect(h.state()).toMatchObject({ phase: 'waiting', step: 'stopping-worker', wait: { kind: 'removal-blocked' } })
    expect(h.state().wait?.reason).toContain(survivors)
    expect(h.events).toEqual(['sync', 'commit'])
  })

  // The wait went on only at Sync now, 1 min 25 s after the worker was idle (UA1-J14-4).
  it('goes on from the busy-worker wait by itself once the worker is idle, and not before', async () => {
    const h = await harness()
    const sync = h.deps.sync as { run: (...args: unknown[]) => Promise<unknown> }
    const synced = sync.run
    sync.run = async () => ({ ok: false, code: 'session-working', detail: WorktreeWords.syncBusyOf('the worker is working') })
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    expect(h.state()).toMatchObject({ phase: 'waiting', step: 'syncing', wait: { kind: 'worker-busy' } })
    const version = h.state().version
    h.deps.idle = () => false
    await h.driver.workerIdle('worker')
    expect(h.state()).toMatchObject({ version, phase: 'waiting', wait: { kind: 'worker-busy' } })

    h.deps.idle = () => true
    sync.run = synced
    await h.driver.workerIdle('worker')
    expect(h.state()).toMatchObject({ phase: 'finishing', step: 'reviewing' })
    expect(h.events).toEqual(['sync'])
  })

  // worker-agent 031, 032: the worker still ended the turn Jamat's conflict prompt began, the sync raised
  // a wait for the person, and the person pressed Finish again in 2 of 4 Finishes.
  it('waits for the worker that settled Jamat\'s conflict prompt without asking anybody, and syncs once it is idle', async () => {
    const h = await harness()
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    await h.records.update('worker', (record) => ({ ...record, worktreeLifecycle: { ...record.worktreeLifecycle!, phase: 'finishing', step: 'syncing',
      wait: undefined, review: undefined, approvedAt: undefined, preparation: undefined, awaitingIdleAt: 5 } }))
    h.events.splice(0)
    h.deps.idle = () => false
    await h.driver.drive('worker')
    expect(h.state()).toMatchObject({ phase: 'finishing', step: 'syncing', awaitingIdleReason: 'the worker is working' })
    expect(h.state().wait).toBeUndefined()
    expect(FinishProjection.action(h.records.get('worker')!)?.needs).toBeUndefined()
    expect(WorktreeWords.idleWaitOf(h.state())).toContain('ending its turn on the conflicts Jamat handed it: the worker is working')
    expect(WorktreeWords.actions(h.state()).find((action) => action.label === 'Sync now…')).toMatchObject({ id: 'finish-again', confirmWorking: true })
    const version = h.state().version
    await h.driver.drive('worker')
    expect(h.state().version).toBe(version)
    expect(h.events).toEqual([])

    h.deps.idle = () => true
    await h.driver.drive('worker')
    expect(h.events).toEqual(['sync'])
    expect(h.state()).toMatchObject({ phase: 'finishing', step: 'reviewing' })
  })

  // 133: "the worker is working ... press Sync now" stayed four minutes while the round's updates ran.
  async function roundSeenFromIdleGate(press: (h: Awaited<ReturnType<typeof harness>>) => Promise<unknown>) {
    const h = await harness()
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    await h.records.update('worker', (record) => ({ ...record, worktreeLifecycle: { ...record.worktreeLifecycle!, phase: 'finishing', step: 'syncing',
      wait: undefined, review: undefined, approvedAt: undefined, preparation: undefined, awaitingIdleAt: 5 } }))
    h.deps.idle = () => false
    await h.driver.drive('worker')
    expect(h.state().awaitingIdleReason).toBe('the worker is working')
    const sync = h.deps.sync as { run: (...args: unknown[]) => Promise<unknown> }
    const synced = sync.run
    const seen: { awaitingIdleAt?: number; awaitingIdleReason?: string; idleWait: string | null; detail: string | undefined }[] = []
    sync.run = async (...args: unknown[]) => {
      const record = h.records.get('worker')!
      const step = SessionWorkflows.of(record, () => null)!.rounds.flatMap((round) => round.steps).find((row) => row.state === 'running' || row.state === 'waits')
      seen.push({ awaitingIdleAt: record.worktreeLifecycle!.awaitingIdleAt, awaitingIdleReason: record.worktreeLifecycle!.awaitingIdleReason,
        idleWait: WorktreeWords.idleWaitOf(record.worktreeLifecycle!), detail: step?.detail })
      return synced(...args)
    }
    await press(h)
    return { h, seen }
  }

  it('clears both idle fields before the first update once the worker is idle, so the round shows no wait', async () => {
    const { h, seen } = await roundSeenFromIdleGate(async (h) => { h.deps.idle = () => true; await h.driver.drive('worker') })
    expect(seen).toEqual([{ awaitingIdleAt: undefined, awaitingIdleReason: undefined, idleWait: null, detail: expect.not.stringContaining('Sync now') }])
    expect(h.state()).toMatchObject({ phase: 'finishing', step: 'reviewing' })
  })

  it('clears both idle fields when the person confirms Sync now for a busy worker, and runs the round without the wait', async () => {
    const { h, seen } = await roundSeenFromIdleGate((h) => h.driver.start('worker', { choice: 'commit', requestedBy: 'window', confirmWorking: true }))
    expect(seen).toEqual([{ awaitingIdleAt: undefined, awaitingIdleReason: undefined, idleWait: null, detail: expect.not.stringContaining('Sync now') }])
    expect(h.state()).toMatchObject({ phase: 'finishing', step: 'reviewing' })
  })

  it('arms the idle gate again when the round itself finds the worker busy after the gate passed', async () => {
    const { h } = await roundSeenFromIdleGate(async (h) => {
      h.deps.idle = () => true
      ;(h.deps.sync as { run: unknown }).run = async () => ({ ok: false, code: 'session-working', detail: 'a message to the worker is not delivered yet' })
      await h.driver.drive('worker')
    })
    expect(h.state()).toMatchObject({ phase: 'finishing', step: 'syncing', awaitingIdleReason: 'a message to the worker is not delivered yet' })
    expect(h.state().awaitingIdleAt).toBeGreaterThan(5)
    expect(h.state().wait).toBeUndefined()
  })

  /** 023 looped: every Try again verified the same changed fingerprint, and nothing accepted it. */
  it('lets only the person accept svn changes made outside Jamat, then reviews them afresh', async () => {
    const h = await harness()
    await h.records.update('worker', (record) => ({ ...record, worktreeLifecycle: { ...record.worktreeLifecycle!, phase: 'waiting', step: 'syncing',
      owner: 'person', wait: { kind: 'changed-outside', reason: 'The svn state changed outside Jamat', at: 1 } } }))
    expect(await h.driver.start('worker', { choice: 'commit', requestedBy: 'cli' })).toMatchObject({ ok: false, code: 'person-only' })
    expect(h.deps.commands.accept).not.toHaveBeenCalled()
    expect(await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })).toMatchObject({ ok: true })
    expect(h.deps.commands.accept).toHaveBeenCalled()
    expect(h.state()).toMatchObject({ phase: 'finishing', step: 'reviewing' })
  })

  it('waits without a window, preserves the wait timestamp and requires the displayed current review', async () => {
    const h = await harness()
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'cli' })
    expect(h.state().wait?.kind).toBe('waiting-for-review')
    const wait = h.state().wait
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'peer' })
    expect(h.state().wait).toEqual(wait)
    expect(h.deps.handoffs.notifyCaller).toHaveBeenCalledTimes(1)
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    expect(h.state().wait).toBeUndefined()
    expect(await h.driver.start('worker', { choice: 'commit', requestedBy: 'window', selection: [join(h.root, 'a.txt')], message: '', reviewVersion: h.state().version }))
      .toMatchObject({ ok: false, code: 'message-unchecked' })
    expect(await h.approve()).toMatchObject({ ok: true })
    expect(h.state().phase).toBe('landed')
  })

  it('finishes a clean started worker without a review or an invented receipt, and records never-started Discard', async () => {
    const h = await harness(); h.setDirty([])
    h.setChecks([{ key: 'tests', scriptId: 'checks', name: 'tests', commands: [{ cwd: h.root, command: 'test' }] }])
    const assembly = vi.spyOn(h.deps.svn, 'assembly')
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'cli' })
    expect(h.state().phase).toBe('landed')
    // Nothing to publish: no assembly read and no check run (Mirabia, 76 s of reading, 2026-10-30).
    expect(assembly).not.toHaveBeenCalled()
    expect(h.deps.runs.launch).not.toHaveBeenCalled()
    expect(h.state().review?.selection).toEqual([])
    expect(h.events).not.toContain('commit')
    expect(h.records.get('worker')?.commitReceipts).toBeUndefined()
    const never = await harness()
    await never.records.update('worker', (record) => ({ ...record, life: 'ended', worktree: { ...record.worktree!, agentStartedAt: undefined } }))
    expect(await never.driver.start('worker', { choice: 'commit', requestedBy: 'window' })).toMatchObject({ ok: false, code: 'never-started' })
    await never.driver.start('worker', { choice: 'discard', requestedBy: 'window' })
    expect(never.state().phase).toBe('removed')
    expect(never.events).not.toContain('commit')
  })

  it('prepares in full when a change appears after a preparation that found nothing to publish', async () => {
    const h = await harness(); h.setDirty([])
    const reviewRoots = h.deps.svn.reviewRoots
    let reads = 0
    h.deps.svn.reviewRoots = async (...args) => {
      const read = await reviewRoots(...args)
      if (++reads === 1) h.setDirty(['a.txt'])
      return read
    }
    const assembly = vi.spyOn(h.deps.svn, 'assembly')
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    expect(h.state()).toMatchObject({ phase: 'finishing', step: 'reviewing', review: { selection: ['a.txt'] } })
    expect(h.state().preparation?.checkedAt).toEqual(expect.any(Number))
    expect(assembly).toHaveBeenCalled()
    await h.approve()
    expect(h.state().phase).toBe('landed')
    expect(h.events).toContain('commit')
  })

  it('persists the check pointer used by the production gate and ignores its verdict after Keep', async () => {
    const h = await harness()
    h.setChecks([{ key: 'tests', scriptId: 'checks', name: 'tests', commands: [{ cwd: h.root, command: 'test' }] }])
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    const parent = h.records.get('worker')!
    expect(SessionScriptDefinitions.judging('action', parent)).toBe(true)
    expect(SessionScriptDefinitions.gatesOf(parent)).toEqual(expect.arrayContaining([expect.objectContaining({ gate: 'action', runId: h.state().execution!.runId })]))
    await h.driver.start('worker', { choice: 'keep', requestedBy: 'window' })
    expect(await h.driver.noteVerdict('worker', { kind: 'succeeded' })).toBe(false)
    expect(h.state().phase).toBe('kept')
  })

  it.each(['absent', 'ambiguous'] as const)('recovers %s publication evidence without cleanup before repository proof or another commit', async (kind) => {
    const h = await harness()
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    h.deps.svn.publicationRows = async () => { throw new Error('verification interrupted') }
    await h.approve()
    const saved = h.state().journal.find((row) => row.kind === 'commit')!
    const entry = { ...saved, endedAt: undefined, revision: undefined }
    await h.records.update('worker', (record) => ({ ...record, commitReceipts: undefined,
      worktreeLifecycle: { ...record.worktreeLifecycle!, phase: 'finishing', step: 'committing', wait: undefined,
        execution: { ...record.worktreeLifecycle!.execution!, evidence: [] }, journal: record.worktreeLifecycle!.journal.map((row) => row.runId === saved.runId ? entry : row) } }))
    const order: string[] = []
    h.deps.svn.logSince = async () => { order.push('history'); return { ok: true, value: kind === 'absent' ? [] : [2, 3].map((revision) => ({ revision, author: 'person', date: entry.startedAt, paths: ['/trunk/a.txt'], message: '[App] Fix file' })) } }
    const run = h.deps.runner.run.bind(h.deps.runner)
    h.deps.runner.run = async (...args) => { order.push(args[1]); return run(...args) }
    h.setDirty(['a.txt'])
    expect(await h.driver.recoverCommit('worker', entry)).toBe(false)
    expect(order[0]).toBe('history')
    expect(h.events.filter((event) => event === 'commit')).toHaveLength(1)
    if (kind === 'absent') {
      expect(h.state().wait?.kind).toBe('review')
      expect(WorktreeRecovery.pending(h.records.get('worker')!)).toEqual([])
      expect(WorktreeRecovery.pending((await h.reload()).get('worker')!)).toEqual([])
    } else {
      expect(order).toEqual(['history'])
      expect(h.state().wait?.reason).toContain('Several repository revisions')
      expect(WorktreeRecovery.pending(h.records.get('worker')!)).toHaveLength(1)
    }
  })

  it.each([false, true])('detects a closed commit journal before evidence processing (receipt saved=%s) without repeating publication', async (saved) => {
    const h = await harness()
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    h.deps.svn.publicationRows = async () => { throw new Error('verification interrupted') }
    await h.approve()
    expect(h.state().step).toBe('verifying')
    const original = h.records.get('worker')!
    await h.records.update('worker', (record) => ({ ...record, commitReceipts: saved ? record.commitReceipts : undefined,
      worktreeLifecycle: { ...record.worktreeLifecycle!, execution: { ...record.worktreeLifecycle!.execution!, evidence: [] } } }))
    expect(WorktreeRecovery.pending(h.records.get('worker')!)).toHaveLength(1)
    const intent = WorktreeRecovery.pending(h.records.get('worker')!)[0]
    h.deps.svn.logSince = async () => ({ ok: true, value: [{ revision: 2, author: 'person', date: intent.startedAt, paths: ['/trunk/a.txt'], message: '[App] Fix file' }] })
    expect(await h.driver.recoverCommit('worker', intent)).toBe(true)
    expect(WorktreeRecovery.pending(h.records.get('worker')!)).toEqual([])
    expect(h.records.get('worker')?.commitReceipts).toMatchObject(original.commitReceipts!.map(({ at, ...receipt }) => receipt))
    expect(h.events.filter((event) => event === 'commit')).toHaveLength(1)
  })
})

describe('UA1-J09 recovery after a lost commit reply', () => {
  async function lostReply() {
    const h = await harness()
    h.failCommit('accepted')
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    await h.approve()
    expect(h.state().step).toBe('committing')
    return h
  }
  const landed = (...revisions: number[]) => async () => ({ ok: true as const,
    value: revisions.map((revision) => ({ revision, author: 'person', date: Date.now(), paths: ['/trunk/a.txt'], message: '[App] Fix file' })) })

  /** UA1-J09-1: accepting the outside change wrote a committing step without its approval, and the record store refused it. */
  it('accepts an outside change during an interrupted commit without dropping its approval, then recovers the commit', async () => {
    const h = await lostReply()
    const saved = h.state().journal.find((row) => row.kind === 'commit')!
    await h.records.update('worker', (record) => ({ ...record, worktreeLifecycle: { ...record.worktreeLifecycle!, phase: 'waiting',
      wait: { kind: 'changed-outside', reason: 'The svn state changed outside Jamat', at: 1 },
      journal: record.worktreeLifecycle!.journal.map((row) => row.runId === saved.runId ? { ...row, endedAt: undefined, outcome: undefined } : row) } }))
    h.deps.svn.logSince = landed(2)
    expect(await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })).toMatchObject({ ok: true })
    expect(h.deps.commands.accept).toHaveBeenCalled()
    expect(h.failures).toEqual([])
    expect(h.state().verified?.map((row) => row.revision)).toEqual([2])
    expect(h.events.filter((event) => event === 'commit')).toHaveLength(1)
  })

  it('returns an outside change accepted before publication to a fresh preparation, never to a step without approval', async () => {
    const h = await harness()
    h.deps.idle = () => false
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    await h.approve()
    expect(h.state().step).toBe('awaiting-idle')
    await h.records.update('worker', (record) => ({ ...record, worktreeLifecycle: { ...record.worktreeLifecycle!, phase: 'waiting',
      wait: { kind: 'changed-outside', reason: 'The svn state changed outside Jamat', at: 1 } } }))
    h.deps.idle = () => true
    expect(await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })).toMatchObject({ ok: true })
    expect(h.failures).toEqual([])
    expect(h.state()).toMatchObject({ step: 'reviewing', approvedAt: undefined })
    expect(h.events).not.toContain('commit')
  })

  /** UA1-J09-2 and -4: the killed client left the published nodes at BASE r1 as local edits; verification found differences and the result stayed partial. */
  it('moves the nodes of a recovered commit to its revision, verifies it and records the Finish as committed', async () => {
    const h = await lostReply()
    let base = 1
    h.deps.svn.publicationRows = async (_root: string, paths: readonly string[]) => ({ ok: true, value: { changed: paths.map((path) => ({ path, revision: 2, action: 'M' as const })),
      items: paths.map((path) => ({ path, item: base === 2 ? 'normal' as const : 'modified' as const, props: 'none' as const, base, changed: base })) } })
    h.deps.svn.advancePublished = vi.fn(async () => { base = 2; return { ok: true as const, value: undefined } })
    h.deps.svn.logSince = landed(2)
    expect(await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })).toMatchObject({ ok: true })
    expect(h.deps.commands.acceptInterrupted).toHaveBeenCalledWith(h.root, [join(h.root, 'a.txt')])
    expect(h.deps.svn.advancePublished).toHaveBeenCalledWith(h.root, ['a.txt'], 2)
    expect(h.state().phase, JSON.stringify(h.state().wait)).toBe('landed')
    expect((await h.results.list({ sessionId: 'worker' })).map((row) => row.result)).toContain('committed')
    expect(h.records.get('worker')?.worktreeOutcome?.result).toBe('committed')
    expect(h.events.filter((event) => event === 'commit')).toHaveLength(1)
  })

  it('leaves a node whose bytes differ from the published revision for verification to name', async () => {
    const h = await lostReply()
    h.deps.svn.publicationRows = async (_root: string, paths: readonly string[]) => ({ ok: true, value: { changed: paths.map((path) => ({ path, revision: 2, action: 'M' as const })),
      items: paths.map((path) => ({ path, item: 'modified' as const, props: 'none' as const, base: 1, changed: 1 })) } })
    h.deps.svn.publicationHashes = async (_root: string, paths: readonly string[]) => ({ ok: true, value: Object.fromEntries(paths.map((path) => [path, 'other bytes'])) })
    h.deps.svn.advancePublished = vi.fn(async () => ({ ok: true as const, value: undefined }))
    h.deps.svn.logSince = landed(2)
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    expect(h.deps.svn.advancePublished).not.toHaveBeenCalled()
    expect(h.state().wait?.kind).toBe('published-with-differences')
  })

  /** UA1-J09-5: the wait named no candidate, Discard did not warn, and its result said "Nothing published" although r9 held the worktree's bytes. */
  it('names the candidates of an ambiguous recovery in the wait, the Discard confirm and the durable result', async () => {
    const h = await lostReply()
    h.deps.svn.logSince = landed(9, 10)
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    expect(h.state().wait?.reason).toContain('url r9, r10')
    const discard = WorktreeWords.actions(h.state()).find((action) => action.id === 'discard')
    expect(discard?.confirm).toContain('may have landed')
    expect(discard?.confirm).toContain('url r9, r10')
    expect(await h.driver.start('worker', { choice: 'discard', requestedBy: 'window' })).toMatchObject({ ok: true })
    await h.driver.settled('worker')
    const result = (await h.results.list({ sessionId: 'worker' })).find((row) => row.action === 'discard')
    expect(result?.lines.join('\n')).not.toContain('Nothing published')
    expect(result?.lines.join('\n')).toContain('url r9, r10')
    expect(h.state().publication?.revisions ?? []).toEqual([])
    expect(h.events.filter((event) => event === 'commit')).toHaveLength(1)
  })
})

describe('R3 partial repro', () => {
  it.each(['keep', 'discard'] as const)('partial publication then %s', async (choice) => {
    const h = await harness()
    h.deps.svn.assembly = async () => ({ ok: true, value: testAssembly() })
    const paths = ['shared/front/a.txt', 'shared/back/a.txt', 'a.txt']
    for (const path of paths) { await mkdir(join(h.root, path, '..'), { recursive: true }); await writeFile(join(h.root, path), 'worker\r\n') }
    h.setDirty(paths)
    const roots = ['shared/front', 'shared/back', ''].map((own, index) => ({ own, path: join(h.root, own), pinned: false,
      changed: [{ path: 'a.txt', kind: 'item' as const, conflict: false }], repository: ['https://svn/front', 'https://svn/back', 'https://svn/apps'][index] }))
    h.deps.svn.reviewRoots = async () => ({ ok: true, value: roots })
    h.deps.svn.lowerBounds = async () => ({ ok: true, value: Object.fromEntries(roots.map((root) => [root.own,
      { repository: root.repository, base: '/trunk', rootBase: 1, since: 1 }])) })
    const run = h.deps.runner.run.bind(h.deps.runner)
    vi.spyOn(h.deps.runner, 'run').mockImplementation(async (...args) => {
      if (args[1] === 'commit' && args[2] === h.root) return { ok: false, failure: 'out-of-date', output: 'out of date', exitCode: 1, runId: 'failed-main' }
      return run(...args)
    })
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    const repositories = h.state().review!.repositories!.map((row) => ({ ...row, message: `${row.expectedPrefix} Fix`, source: 'person-local' as const }))
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window', selection: paths.map((path) => join(h.root, path)),
      message: '[apps] Fix', messageSource: 'person-local', repositories, reviewVersion: h.state().version })
    expect(h.state().wait?.kind).toBe('partially-landed')
    h.setDirty(['a.txt'])
    if (choice === 'discard') {
      const refused = await h.driver.start('worker', { choice: 'discard', requestedBy: 'window' })
      expect(refused).toMatchObject({ ok: false, code: 'published' })
      const removed = await h.driver.start('worker', { choice: 'remove', confirmUnpublished: ['a.txt'], requestedBy: 'window' })
      expect(removed.ok).toBe(true)
    } else {
      const r = await h.driver.start('worker', { choice, requestedBy: 'window' })
      expect(r.ok).toBe(true)
    }
    expect(h.records.get('worker')!.worktreeOutcome?.result).toBe('partial')
    const rows = await h.results.list({ sessionId: 'worker' })
    expect(rows.every((row) => row.result === 'partial')).toBe(true)
  })
})

describe('R3 publication repro', () => {
  it('does not reuse a proof after a mount changes repository at the same revision number', async () => {
    const h = await harness()
    h.deps.removal.remove = async () => ({ state: 'in-use', lines: ['held'] })
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    await h.approve()
    await h.driver.start('worker', { choice: 'keep', requestedBy: 'window' })
    h.setRevision(1)
    h.setDirty(['a.txt'])
    h.deps.svn.lowerBounds = async () => ({ ok: true, value: { '': { repository: 'new-url', base: '/trunk', rootBase: 1, since: 1 } } })
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    h.deps.svn.publicationHashes = async () => ({ ok: true, value: { 'a.txt': 'different' } })
    await h.approve()
    expect(h.state().wait?.kind).toBe('published-with-differences')
    await h.driver.start('worker', { choice: 'keep', requestedBy: 'window' })
    expect(h.records.get('worker')?.worktreeOutcome?.result).toBe('partial')
  })
  async function twoFiles() {
    const h = await harness()
    await writeFile(join(h.root, 'b.txt'), 'worker\r\n')
    h.setDirty(['a.txt', 'b.txt'])
    return h
  }
  const approveBoth = (h: Awaited<ReturnType<typeof harness>>, files: string[]) => h.driver.start('worker', { choice: 'commit', requestedBy: 'window',
    selection: files.map((f) => join(h.root, f)), message: '[App] Fix file', messageSource: 'person-local', reviewVersion: h.state().version })

  it('R4 T1: supersedes an unpublished approval after a reverted file', async () => {
    const h = await twoFiles()
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    h.failCommit('auth')
    await approveBoth(h, ['a.txt', 'b.txt'])
    expect(h.state().wait?.kind).toBe('auth')
    h.failCommit(undefined)
    h.setDirty(['a.txt'])
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    await approveBoth(h, ['a.txt'])
    expect(h.records.get('worker')!.worktreeOutcome?.result).toBe('committed')
  })

  it('R4 T2: an empty corrective approval preserves valid writable history', async () => {
    const h = await twoFiles()
    h.deps.removal.remove = async () => ({ state: 'in-use', lines: ['held'] })
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    const publish = h.deps.svn.publicationHashes
    h.deps.svn.publicationHashes = async (_root, paths) => ({ ok: true, value: Object.fromEntries(paths.map((p) => [p, p === 'b.txt' ? 'bad' : 'hash'])) })
    await approveBoth(h, ['a.txt', 'b.txt'])
    expect(h.state().wait?.kind).toBe('published-with-differences')
    h.deps.svn.publicationHashes = publish
    h.setDirty([])
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window', reviewCorrection: true })
    await approveBoth(h, [])
    expect(await h.driver.start('worker', { choice: 'keep', requestedBy: 'window' })).toMatchObject({ ok: true })
    expect(await h.records.update('worker', (record) => ({ ...record, title: 'renamed' }))).toBe(true)
    expect(await h.driver.start('worker', { choice: 'discard', requestedBy: 'window' })).toMatchObject({ ok: false, code: 'published' })
    expect(await h.driver.start('worker', { choice: 'remove', requestedBy: 'window' })).toMatchObject({ ok: true })
    expect((await h.reload()).get('worker')?.title).toBe('renamed')
  })

  it('R4 T7: dialog receipts replace hashes from an older Finish review', async () => {
    const h = await harness()
    h.deps.removal.remove = async () => ({ state: 'in-use', lines: ['held'] })
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    h.setHash('newer')
    h.setRevision(2)
    h.setDirty([])
    const receipt = { scopeRoot: h.root, revision: 2, paths: ['a.txt'], at: Date.now() }
    await h.records.update('worker', (record) => ({ ...record, commitReceipts: [receipt] }))
    await h.driver.foreignCommit('worker', [receipt])
    await h.driver.drive('worker')
    expect(h.state().review?.hashes['a.txt']).toBe('newer')
    expect(h.records.get('worker')?.worktreeOutcome?.result).toBe('committed')
  })

  it.each(['', '/trunk'])('corrective publication of only the differing file still reports committed at %s', async (base) => {
    const h = await twoFiles()
    h.deps.svn.lowerBounds = async () => ({ ok: true, value: { '': { repository: 'url', base, rootBase: 1, since: 1 } } })
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    const publish = h.deps.svn.publicationHashes
    h.deps.svn.publicationHashes = async (_root: string, paths: string[]) => ({ ok: true, value: Object.fromEntries(paths.map((p) => [p, p === 'b.txt' ? 'bad' : 'hash'])) }) as never
    await approveBoth(h, ['a.txt', 'b.txt'])
    expect(h.state().wait?.kind).toBe('published-with-differences')
    h.deps.svn.publicationHashes = publish
    h.setDirty(['b.txt'])
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window', reviewCorrection: true })
    expect(h.state().step).toBe('reviewing')
    await approveBoth(h, ['b.txt'])
    expect(h.state().phase).toBe('landed')
    const rows = await h.results.list({ sessionId: 'worker' })
    expect(rows.at(-1)?.result).toBe('committed')
    expect(h.records.get('worker')!.worktreeOutcome?.result).toBe('committed')
  })

  it('second action commit failure after earlier publication: wait kind', async () => {
    const h = await harness()
    h.deps.removal.remove = async () => ({ state: 'in-use', lines: ['held'] })
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    await h.approve()
    await h.driver.start('worker', { choice: 'keep', requestedBy: 'window' })
    h.setDirty(['a.txt'])
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    expect(h.state().step).toBe('reviewing')
    h.failCommit('auth')
    await h.approve()
    expect(h.state().wait?.kind).toBe('auth')
  })

  it('Keep after published-with-differences keeps a landing obligation', async () => {
    const h = await harness()
    h.deps.removal.remove = async () => ({ state: 'in-use', lines: ['held'] })
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    h.deps.svn.publicationHashes = async (_root: string, paths: string[]) => ({ ok: true, value: Object.fromEntries(paths.map((p) => [p, 'bad'])) }) as never
    await h.approve()
    expect(h.state().wait?.kind).toBe('published-with-differences')
    await h.driver.start('worker', { choice: 'keep', requestedBy: 'window' })
    const record = (await h.reload()).get('worker')!
    expect(LandedRows.landingOf(record)?.landed).toHaveLength(1)
  })

  async function lostRun(h: Awaited<ReturnType<typeof harness>>, runId: string, step: 'worker-resolving' | 'checking') {
    await h.records.put({ sessionId: runId, kind: 'shell', title: 'helper', directory: { mode: 'default' }, binding: null, life: 'lost', createdAt: 1,
      scriptOf: { sessionId: 'worker', phase: 'after', scriptId: 'checks', name: 'check' } } as never)
    await h.records.update('worker', (record) => ({ ...record, worktreeLifecycle: { ...record.worktreeLifecycle!, phase: 'finishing', step, wait: undefined,
      execution: { ...record.worktreeLifecycle!.execution!, runId, verdict: undefined } } }))
    const unexpected = async (): Promise<never> => { throw new Error('A lost run has no bound Host') }
    const scripts = new SessionScriptsManager({ records: h.records, logs: h.logs, now: Date.now, report: () => {}, onCollapsed: () => {},
      host: { runtimeStop: unexpected, runtimeInspect: unexpected, runtimeRemove: unexpected } })
    h.deps.stopRun = (id, manual) => scripts.confirmStopped(id, manual)
  }

  it('R5-H2: a lost merger refuses Keep and Discard, then the person confirms its stop and returns to work', async () => {
    const h = await harness()
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    await lostRun(h, 'merger-1', 'worker-resolving')
    expect(await h.driver.start('worker', { choice: 'keep', requestedBy: 'window' })).toMatchObject({ ok: false, code: 'merge-pending' })
    expect(await h.driver.start('worker', { choice: 'discard', requestedBy: 'window' })).toMatchObject({ ok: false, code: 'merge-pending' })
    expect(await h.driver.backToWork('worker', 'person')).toMatchObject({ ok: false, code: 'merge-pending' })
    expect(h.state().execution?.stopRefusedRunId).toBe('merger-1')
    expect(WorktreeWords.actions(h.state())).toContainEqual(expect.objectContaining({ id: 'confirm-stopped', runId: 'merger-1' }))
    expect(await h.driver.backToWork('worker', 'agent', 'merger-1')).toMatchObject({ ok: false, code: 'person-only' })
    expect(await h.driver.backToWork('worker', 'person', 'merger-1')).toMatchObject({ ok: true })
    expect(h.state().phase).toBe('active')
  })

  it.each(['keep', 'discard'] as const)('UA1-J10-4: the manual stop confirmation after a refused %s goes on with that press', async (choice) => {
    const h = await harness()
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    await lostRun(h, 'merger-1', 'worker-resolving')
    const refused = await h.driver.start('worker', { choice, requestedBy: 'window' })
    expect(refused).toMatchObject({ ok: false, code: 'merge-pending', detail: expect.stringContaining('I stopped it, continue') })
    const confirm = WorktreeWords.actions(h.state()).find((action) => action.id === 'confirm-stopped')!
    expect(confirm.confirm).toContain(choice === 'keep' ? 'keep the worktree' : 'discard the worktree')
    expect(await h.driver.backToWork('worker', 'person', 'merger-1')).toMatchObject({ ok: true })
    if (choice === 'keep') expect(h.state().phase).toBe('kept')
    else expect(h.state()).toMatchObject({ purpose: 'discard' })
  })

  it('UA1-J10-1: a refused Stop of a live check says to retry Stop and offers no manual confirmation', async () => {
    const h = await harness()
    h.setChecks([{ key: 'check', scriptId: 'checks', name: 'Check', commands: [{ cwd: h.root, command: 'check' }] }])
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    const runId = h.state().execution!.runId!
    await h.records.update(runId, (record) => ({ ...record, life: 'live', binding: { hostInstanceId: 'fixture', generation: 1 } }))
    const unexpected = async (): Promise<never> => { throw new Error('Unexpected Host call') }
    const scripts = new SessionScriptsManager({ records: h.records, logs: h.logs, now: Date.now, report: () => {}, onCollapsed: () => {},
      host: { runtimeInspect: unexpected, runtimeRemove: unexpected, runtimeStop: async () => ({ ok: false, code: 'op-rejected', status: 409,
        detail: 'runtime.stop answered 409: Terminal descendant inspection failed for root PID 7; retry Stop: CIM timed out' }) } })
    h.deps.stopRun = (id, manual) => scripts.confirmStopped(id, manual)
    h.deps.stopRefusal = (id) => scripts.stopRefusalOf(id)
    const refused = await h.driver.backToWork('worker', 'person')
    expect(refused).toMatchObject({ ok: false, code: 'merge-pending', detail: expect.stringContaining('descendant inspection failed') })
    expect(refused.ok ? '' : refused.detail).toContain('Stop again')
    expect(refused.ok ? '' : refused.detail).not.toContain('manually')
    expect(refused.ok ? '' : refused.detail).not.toContain('runtime.stop answered')
    expect(h.state().execution?.stopRefusedRunId).toBeUndefined()
    expect(WorktreeWords.actions(h.state()).map((action) => action.id)).not.toContain('confirm-stopped')
  })

  it('UA1-J10-2: a lost check is judged into a person wait that names the loss, and Try again needs its stop confirmed', async () => {
    const h = await harness()
    h.setChecks([{ key: 'check', scriptId: 'checks', name: 'tests', commands: [{ cwd: h.root, command: 'check' }] }])
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    await lostRun(h, 'check-1', 'checking')
    await settledWithoutLog(h, 'check-1')
    expect(await h.driver.noteVerdict('worker', { kind: 'failed', reason: 'its check session was lost' })).toBe(true)
    await h.driver.drive('worker')
    const state = h.state()
    expect(state).toMatchObject({ phase: 'waiting', step: 'checking', wait: { kind: 'host-unhealthy', reason: expect.stringContaining('The check tests was lost') } })
    expect(state.wait?.reason).toContain('may still run')
    expect(state.execution).toMatchObject({ verdict: { kind: 'failed' }, stopRefusedRunId: 'check-1' })
    expect(WorktreeWords.presentation(state)).toMatchObject({ title: 'Processes may still run' })
    expect(FinishProjection.action(h.records.get('worker')!)?.needs).toMatchObject({ kind: 'not-stopped' })
    expect(WorktreeWords.actions(state).map((action) => action.id)).toContain('confirm-stopped')
    expect(await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })).toMatchObject({ ok: false, code: 'merge-pending' })
    expect(h.state().execution?.runId).toBe('check-1')
    expect(await h.driver.backToWork('worker', 'person', 'check-1')).toMatchObject({ ok: true })
    expect(h.state()).toMatchObject({ phase: 'finishing', step: 'checking' })
    expect(h.state().execution?.runId).not.toBe('check-1')
  })

  it('UA1-J10-2: a lost merger is judged into a person wait, its step ends and Stop agent is no longer offered', async () => {
    const h = await harness()
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    await lostMerger(h)
    expect(await h.driver.noteVerdict('worker', { kind: 'failed', reason: 'its merger session was lost' })).toBe(true)
    const state = h.state()
    expect(state).toMatchObject({ phase: 'waiting', step: 'worker-resolving', wait: { kind: 'host-unhealthy', reason: expect.stringContaining('The merger was lost') } })
    expect(state.execution?.merger?.endedAt).toBeDefined()
    const ids = WorktreeWords.actions(state).map((action) => action.id)
    expect(ids).not.toContain('stop-agent')
    expect(ids).toContain('confirm-stopped')
  })

  it('UA1-J10-3: Check again with a lost merger that saved no log records it ended and goes on', async () => {
    const h = await harness()
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    await lostMerger(h)
    Object.assign(h.deps.svn, { hashes: async (_root: string, paths: string[]) => ({ ok: true, value: Object.fromEntries(paths.map((path) => [path, 'same'])) }),
      baseAbove: async () => ({ ok: true, value: null }) })
    expect(await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })).toMatchObject({ ok: true })
    expect(h.state().execution?.merger?.endedAt).toBeDefined()
    expect(h.failures.join(' ')).not.toContain('could not be retained')
  })

  async function settledWithoutLog(h: Awaited<ReturnType<typeof harness>>, runId: string) {
    await h.records.update('worker', (record) => ({ ...record, scriptRuns: [...record.scriptRuns ?? [], { runId, title: runId, phase: 'after', scriptId: 'checks', name: runId,
      commands: [], startedAt: 1, endedAt: Date.now(), outcome: 'lost', log: { state: 'unavailable', reason: 'the Host restarted before the output was saved' } }] }))
  }

  async function lostMerger(h: Awaited<ReturnType<typeof harness>>) {
    await lostRun(h, 'merger-1', 'worker-resolving')
    await h.records.update('worker', (record) => ({ ...record, worktreeLifecycle: { ...record.worktreeLifecycle!,
      execution: { ...record.worktreeLifecycle!.execution!, merger: { runId: 'merger-1', setAt: 1, startedAt: Date.now() - 60_000 } } } }))
    await settledWithoutLog(h, 'merger-1')
  }

  it('R5-H4: a refused stop does not offer or accept a manual confirmation for the next run', async () => {
    const h = await harness()
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    await lostRun(h, 'check-1', 'checking')
    expect(await h.driver.backToWork('worker', 'person')).toMatchObject({ ok: false, code: 'merge-pending' })
    await lostRun(h, 'check-2', 'checking')
    expect(WorktreeWords.actions(h.state()).map((action) => action.id)).not.toContain('confirm-stopped')
    expect(await h.driver.backToWork('worker', 'person', 'check-2')).toMatchObject({ ok: false, code: 'person-only' })
  })

  it('R5-P1: a failed interim status read after the first of two roots does not skip the second root', async () => {
    const h = await harness()
    h.deps.svn.assembly = async () => ({ ok: true, value: testAssembly() })
    const paths = ['shared/back/a.txt', 'a.txt']
    for (const path of paths) { await mkdir(join(h.root, path, '..'), { recursive: true }); await writeFile(join(h.root, path), 'worker\r\n') }
    h.setDirty(paths)
    const roots = ['shared/back', ''].map((own, index) => ({ own, path: join(h.root, own), pinned: false,
      changed: [{ path: 'a.txt', kind: 'item' as const, conflict: false }], repository: ['https://svn/back', 'https://svn/apps'][index] }))
    h.deps.svn.reviewRoots = async () => ({ ok: true, value: roots })
    h.deps.svn.lowerBounds = async () => ({ ok: true, value: Object.fromEntries(roots.map((root) => [root.own,
      { repository: root.repository, base: '/trunk', rootBase: 1, since: 1 }])) })
    const changes = h.deps.svn.changes
    let failed = false
    h.deps.svn.changes = async (...args) => {
      if (failed || (h.state().verified?.length ?? 0) === 0) return changes(...args)
      failed = true
      return { ok: false, code: 'svn-failed', detail: 'svn: E155004: Working copy locked' }
    }
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    const repositories = h.state().review!.repositories!.map((row) => ({ ...row, message: `${row.expectedPrefix} Fix`, source: 'person-local' as const }))
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window', selection: paths.map((path) => join(h.root, path)),
      message: '[apps] Fix', messageSource: 'person-local', repositories, reviewVersion: h.state().version })
    expect(failed).toBe(true)
    expect(h.events.filter((event) => event === 'commit')).toHaveLength(2)
    expect(h.state().phase).toBe('landed')
    expect(h.records.get('worker')?.worktreeOutcome?.result).toBe('committed')
    expect(h.failures).toEqual([expect.stringContaining('E155004')])
  })

  async function corrective(h: Awaited<ReturnType<typeof harness>>) {
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    const publish = h.deps.svn.publicationHashes
    h.deps.svn.publicationHashes = async (_root: string, paths: string[]) => ({ ok: true, value: Object.fromEntries(paths.map((p) => [p, p === 'b.txt' ? 'bad' : 'hash'])) }) as never
    await approveBoth(h, ['a.txt', 'b.txt'])
    expect(h.state().wait?.kind).toBe('published-with-differences')
    h.deps.svn.publicationHashes = publish
  }

  it('R5-P2: refuses Back to work for the whole corrective publication', async () => {
    const h = await twoFiles()
    await corrective(h)
    h.setDirty(['b.txt'])
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window', reviewCorrection: true })
    expect(h.state().step).toBe('reviewing')
    expect(WorktreeWords.actions(h.state()).map((action) => action.id)).not.toContain('back-to-work')
    expect(await h.driver.backToWork('worker', 'person')).toMatchObject({ ok: false, detail: 'Back to work is possible only before the commit starts' })
    h.failCommit('auth')
    await approveBoth(h, ['b.txt'])
    expect(h.state().wait?.kind).toBe('auth')
    expect(WorktreeWords.actions(h.state()).map((action) => action.id)).not.toContain('back-to-work')
    expect(await h.driver.backToWork('worker', 'person')).toMatchObject({ ok: false })
    expect(h.state().phase).toBe('waiting')
  })

  it('R5-P7: an empty corrective action keeps the published revision in the removal tombstone and the title', async () => {
    const h = await twoFiles()
    const remove = h.deps.removal.remove
    h.deps.removal.remove = vi.fn(async () => ({ state: 'in-use' as const, lines: ['held'] }))
    await corrective(h)
    h.setDirty([])
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window', reviewCorrection: true })
    await approveBoth(h, [])
    expect(h.deps.removal.remove).toHaveBeenLastCalledWith('worker', expect.anything(), ['url:r2'], expect.anything())
    expect(WorktreeWords.presentation(h.state()).title).toBe('Changes published; worktree removal is blocked')
    h.deps.removal.remove = remove
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    expect(h.state().phase).toBe('landed')
    expect(WorktreeWords.presentation(h.state()).title).toBe('Changes published')
  })

  it('R5-P3: Keep records its own status when the result status read fails', async () => {
    const h = await harness()
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    const changes = h.deps.svn.changes
    let calls = 0
    h.deps.svn.changes = async (...args) => ++calls === 2 ? { ok: false, code: 'svn-failed', detail: 'svn: E155037: Previous operation has not finished' } : changes(...args)
    expect(await h.driver.start('worker', { choice: 'keep', requestedBy: 'window' })).toMatchObject({ ok: true })
    expect(h.state().phase).toBe('kept')
    expect(h.state().publication?.remaining).toEqual(['a.txt'])
    expect((await h.results.list({ sessionId: 'worker' })).map((row) => row.result)).toEqual(['kept'])
  })

  it('R5-P4: a new action does not reuse the remaining paths observed by an older one', async () => {
    const h = await harness()
    h.deps.removal.remove = async () => ({ state: 'in-use', lines: ['held'] })
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    await h.approve()
    expect(await h.driver.start('worker', { choice: 'keep', requestedBy: 'window' })).toMatchObject({ ok: true })
    expect(h.state().publication?.remaining).toEqual([])
    h.setDirty(['c.txt'])
    h.deps.svn.present = async () => false
    h.deps.removal.remove = async () => ({ state: 'removed', lines: [] })
    expect(await h.driver.start('worker', { choice: 'discard', requestedBy: 'window' })).toMatchObject({ ok: false, code: 'published' })
    expect(await h.driver.start('worker', { choice: 'remove', requestedBy: 'window' })).toMatchObject({ ok: true })
    expect(h.records.get('worker')?.worktreeOutcome?.result).toBe('partial')
  })
})

// worker-agent r288: Prepare added the empty lockfile the setup wrote, and the review required its publication.
describe('setup outputs', () => {
  it('neither adds nor reviews an untouched unversioned setup output and publishes without it', async () => {
    const h = await harness()
    const lock = 'components/package-lock.json'
    await h.records.update('worker', (record) => ({ ...record, worktree: { ...record.worktree!, setupBaseline: { at: 1, hashes: { [lock]: 'hash' } } } }))
    const rows = () => [{ path: 'a.txt', conflict: false, kind: 'item' as const }, { path: lock, conflict: false, kind: 'item' as const, unversioned: true as const }]
    h.deps.svn.changes = async () => ({ ok: true, value: rows() })
    h.deps.svn.reviewRoots = async () => ({ ok: true, value: [{ path: h.root, own: '', pinned: false, changed: rows() }] })
    const prepared: string[] = []
    const prepare = h.deps.svn.prepareCommit
    h.deps.svn.prepareCommit = async (scope, paths, before, normalize) => { prepared.push(...paths); return prepare(scope, paths, before, normalize) }
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    expect(prepared).toEqual([join(h.root, 'a.txt')])
    expect(h.state().review).toMatchObject({ selection: ['a.txt'], setupOutputs: [lock] })
    expect(Object.keys(h.state().review!.hashes)).toEqual(['a.txt'])
    expect(await h.approve()).toMatchObject({ ok: true })
    expect(prepared.some((path) => path.endsWith('package-lock.json'))).toBe(false)
  })
})


describe('UA1-J07 the ending of a partial publication', () => {
  async function partlyPublished() {
    const h = await harness()
    h.deps.svn.assembly = async () => ({ ok: true, value: testAssembly() })
    const paths = ['shared/front/a.txt', 'shared/back/a.txt', 'a.txt']
    for (const path of paths) { await mkdir(join(h.root, path, '..'), { recursive: true }); await writeFile(join(h.root, path), 'worker\r\n') }
    h.setDirty(paths)
    const roots = ['shared/front', 'shared/back', ''].map((own, index) => ({ own, path: join(h.root, own), pinned: false,
      changed: [{ path: 'a.txt', kind: 'item' as const, conflict: false }], repository: ['https://svn/front', 'https://svn/back', 'https://svn/apps'][index] }))
    h.deps.svn.reviewRoots = async () => ({ ok: true, value: roots })
    h.deps.svn.lowerBounds = async () => ({ ok: true, value: Object.fromEntries(roots.map((root) => [root.own,
      { repository: root.repository, base: '/trunk', rootBase: 1, since: 1 }])) })
    const run = h.deps.runner.run.bind(h.deps.runner)
    vi.spyOn(h.deps.runner, 'run').mockImplementation(async (...args) => {
      if (args[1] === 'commit' && args[2] === h.root) return { ok: false, failure: 'other', output: 'Commit blocked by pre-commit hook', exitCode: 1, runId: 'refused-main' }
      return run(...args)
    })
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    const repositories = h.state().review!.repositories!.map((row) => ({ ...row, message: `${row.expectedPrefix} Fix`, source: 'person-local' as const }))
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window', selection: paths.map((path) => join(h.root, path)),
      message: '[apps] Fix', messageSource: 'person-local', repositories, reviewVersion: h.state().version })
    expect(h.state().wait?.kind).toBe('partially-landed')
    h.setDirty(['a.txt', 'src/b.txt'])
    return h
  }

  it.each([
    ['keep', ['Worktree kept. Partly published: back r3, front r2', 'Not published, left in the worktree: a.txt, src/b.txt']],
    ['remove', ['Partly published: back r3, front r2', 'Not published: a.txt, src/b.txt']],
  ] as const)('after %s names what was published and what was not, in the one section of its action', async (choice, lines) => {
    const h = await partlyPublished()
    const actionId = h.state().actionId
    if (choice === 'remove') {
      expect(await h.driver.start('worker', { choice: 'discard', requestedBy: 'window' })).toMatchObject({ ok: false, code: 'published' })
      expect(await h.driver.start('worker', { choice: 'remove', confirmUnpublished: ['a.txt', 'src/b.txt'], requestedBy: 'window' })).toMatchObject({ ok: true })
    } else {
      expect(await h.driver.start('worker', { choice, requestedBy: 'window' })).toMatchObject({ ok: true })
    }
    const record = h.records.get('worker')!
    expect(record.worktreeOutcome?.lines.slice(0, 2)).toEqual(lines)
    expect((await h.results.list({ sessionId: 'worker' })).find((row) => row.actionId === actionId)?.lines.slice(0, 2)).toEqual(lines)
    const sections = SessionWorkflows.sectionsOf(record, (id) => h.records.get(id)).filter((section) => section.kind === 'finish' || section.kind === 'discard')
    expect(sections.map((section) => [section.workflowId, section.summary])).toEqual([[actionId, lines[0]]])
  })
})

describe('Repair and retry lock cleanup (D33, WS-SYN-07)', () => {
  it('refuses repairLock on a main-copy root without running svn cleanup', async () => {
    const h = await harness()
    const mainCopy = join(h.root, '..', '..')
    await h.records.update('worker', (record) => ({
      ...record,
      worktree: { ...record.worktree!, worktreePath: mainCopy, repositoryRoot: mainCopy },
    }))
    const runnerSpy = vi.spyOn(h.deps.runner, 'run')
    const refused = await h.driver.start('worker', { choice: 'commit', repairLock: true, requestedBy: 'window' })
    expect(refused).toEqual({
      ok: false,
      code: 'invalid-spec',
      detail: 'Jamat never runs svn cleanup in a main copy; run svn cleanup yourself, then retry',
    })
    expect(runnerSpy).not.toHaveBeenCalled()
  })

  it('runs journaled svn cleanup on a worktree root when repairLock is set and continues Finish', async () => {
    const h = await harness()
    const runnerSpy = vi.spyOn(h.deps.runner, 'run')
    await h.records.update('worker', (record) => ({
      ...record,
      worktreeLifecycle: {
        ...record.worktreeLifecycle!,
        actionId: 'a1',
        phase: 'waiting',
        step: 'syncing',
        wait: { kind: 'locked', reason: "svn: E155004: Working copy locked", at: 100, failure: { class: 'locked', operation: 'update' } },
        execution: { root: h.root, checks: [], checkCursor: 0, rootCursor: 0, evidence: [], requestedBy: 'window', startedAt: 50 },
      },
    }))
    const ok = await h.driver.start('worker', { choice: 'commit', repairLock: true, requestedBy: 'window' })
    expect(ok).toMatchObject({ ok: true })
    expect(runnerSpy).toHaveBeenCalledWith(
      'worker',
      'cleanup',
      h.root,
      ['cleanup', '--', '.'],
      expect.objectContaining({ stepId: 'a1-repair-lock-1', attempt: 1 }),
      expect.anything(),
    )
  })
})


