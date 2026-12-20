import { readFileSync } from 'node:fs'
import { SetupInputs } from '../../projectSetup/setupInputs'
import { mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { emptyUpdateTargets, testAssembly } from './finishTestRecords'
import { FinishDriver } from './finishDriver'
import type { SessionRecord, SvnActionConflictEntry } from '../../sessionManager/worktreeSessionRecords'
import { SvnTextResolution } from '../../svn/svnTextResolution'
import { SyncStep } from './syncStep'
import { SessionWorkflows } from '../../sessionManager/worktreeSessionRuntime'
import { WorktreeWords } from '../view/worktreeWords'
import { SessionScriptsManager } from '../../sessionManager/worktreeSessionScripts'
import type { SessionRecordScriptStep } from '../../sessionManager/worktreeSessionRecords'
import type { AgentTaskSpec } from '../../agentTasks/agentTasksApi.types'
import { completeCheck, completeRun, confirmedMerger, harness } from './fixtures/finishDriverFixture'

describe('FinishDriver', () => {
  it.each(['keep', 'remove'] as const)('retains an unverified published revision as partial after %s (and refuses discard)', async (choice) => {
    const h = await harness()
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    h.deps.svn.publicationHashes = async () => ({ ok: true, value: { 'a.txt': 'unexpected repository bytes' } })
    await h.approve()
    expect(h.state().wait?.kind).toBe('published-with-differences')
    expect(await h.driver.start('worker', { choice: 'discard', requestedBy: 'window' })).toMatchObject({ ok: false, code: 'published' })
    if (choice === 'remove') {
      await h.driver.start('worker', { choice: 'remove', requestedBy: 'window' })
      const listed = h.state().execution?.unpublished?.paths ?? []
      if (listed.length > 0)
        await h.driver.start('worker', { choice: 'remove', confirmUnpublished: listed, requestedBy: 'window' })
    } else {
      await h.driver.start('worker', { choice, requestedBy: 'window' })
    }
    expect(h.records.get('worker')?.worktreeOutcome).toMatchObject({ result: 'partial', labelled: [{ revision: 2 }] })
    expect((await h.results.list({ sessionId: 'worker' }))[0]).toMatchObject({ result: 'partial', revisions: [{ revision: 2 }] })
  })

  it('invalidates environment evidence when resolved setup commands change', async () => {
    const h = await harness()
    let environment = 'first-install'
    h.deps.checks.declaredAfter = async () => ({ ok: true, steps: [], environment })
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    expect(h.state().environment).toMatchObject({ pending: true, commands: 'first-install' })
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window', confirmEnvironment: true })
    expect(h.state().preparation?.checkedAt).toBeDefined()
    environment = 'new-install'
    expect(await h.approve()).toMatchObject({ ok: false, code: 'review-stale' })
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window', refreshPreparation: true })
    expect(h.state().environment).toMatchObject({ pending: true, commands: 'new-install' })
    expect(h.events).not.toContain('commit')
  })

  it('goes to review naming changed dependency inputs when the project has no install and no checks (Proposal 1 A)', async () => {
    const h = await harness()
    h.deps.svn.assembly = async () => ({ ok: true, value: testAssembly('dependencies', '1', 'package.json') })
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    expect(h.state().step).toBe('reviewing')
    expect(h.state().wait).toBeUndefined()
    expect(h.state().environment?.pending).toBeUndefined()
    expect(h.state().preparation?.unverifiedInputs).toEqual(['package.json'])
    expect(h.deps.runs.launch).not.toHaveBeenCalled()
    const workflow = SessionWorkflows.of(h.records.get('worker')!, (runId) => h.records.get(runId))
    expect(workflow?.validation?.unverifiedEnvironmentInputs).toEqual(['package.json'])
    expect(h.events).toEqual(['sync'])
  })

  it('runs declared checks without an environment wait when the project has checks but no install (Proposal 1 A)', async () => {
    const h = await harness()
    const check: SessionRecordScriptStep = { key: 'test', scriptId: 'checks', name: 'test', commands: [{ cwd: h.root, command: 'pnpm test' }] }
    h.deps.checks.declaredAfter = async () => ({ ok: true, steps: [check] })
    h.deps.svn.assembly = async () => ({ ok: true, value: testAssembly('dependencies', '1', 'package.json') })
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    expect(h.state()).toMatchObject({ phase: 'finishing', step: 'checking' })
    expect(h.state().environment?.pending).toBeUndefined()
    expect(h.deps.runs.launch).toHaveBeenCalledTimes(1)
    await completeCheck(h, false)
    expect(h.state()).toMatchObject({ phase: 'waiting', wait: { kind: 'checks-failed' } })
  })

  it('requires human environment confirmation when dependency inputs change a second time after install ran', async () => {
    const h = await harness()
    const install: SessionRecordScriptStep = { key: 'install', scriptId: 'setup', name: 'setup', commands: [{ cwd: h.root, command: 'pnpm install' }] }
    h.deps.checks.declaredAfter = async () => ({ ok: true, steps: [], environment: 'install-commands', install })
    let calls = 0
    h.deps.svn.assembly = async () => ({ ok: true, value: testAssembly(++calls <= 2 ? 'dependencies' : 'dependencies-2', '1', 'package.json') })
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    await completeRun(h, true, 'setup')
    expect(h.state().environment).toMatchObject({ pending: true, paths: ['package.json'] })
    expect(await h.driver.start('worker', { choice: 'commit', requestedBy: 'cli', confirmEnvironment: true })).toMatchObject({ ok: false, code: 'person-only' })
    expect(await h.driver.start('worker', { choice: 'commit', requestedBy: 'window', confirmEnvironment: true })).toMatchObject({ ok: true })
    expect(h.state().step).toBe('reviewing')
    expect(h.state().environment).toMatchObject({ source: 'person' })
    expect(h.state().environment?.pending).toBeUndefined()
  })

  it('runs the agreed install by itself for changed dependency inputs, then goes on to the checks', async () => {
    const h = await harness()
    const install: SessionRecordScriptStep = { key: 'install', scriptId: 'setup', name: 'setup', commands: [{ cwd: h.root, command: 'pnpm install' }] }
    h.deps.checks.declaredAfter = async () => ({ ok: true, steps: [], environment: 'install-commands', install })
    h.deps.svn.assembly = async () => ({ ok: true, value: testAssembly('dependencies', '1', 'package.json') })
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    expect(h.state()).toMatchObject({ phase: 'finishing', step: 'checking', execution: { refresh: { cursor: 0, paths: ['package.json'] } } })
    expect(h.state().environment).toBeUndefined()
    const runId = h.state().execution!.runId!
    expect(h.records.get(runId)?.scriptOf).toMatchObject({ phase: 'after', scriptId: 'setup', name: 'setup' })
    await completeRun(h, true, 'setup')
    expect(h.state().step).toBe('reviewing')
    expect(h.state().environment).toMatchObject({ source: 'setup', commands: 'install-commands', paths: ['package.json'] })
    expect(h.state().environment?.pending).toBeUndefined()
    expect(h.state().execution?.refresh?.endedAt).toBeDefined()
    expect(h.events).toEqual(['sync'])
  })

  it('names only the dependency input that changed since setup, not every input of the project (Finish 072)', async () => {
    const h = await harness()
    h.deps.checks.declaredAfter = async () => ({ ok: true, steps: [], environment: 'install-commands' })
    const nodes = (version: string) => [{ path: 'package.json', content: version, metadata: 'm' }, { path: 'pnpm-lock.yaml', content: 'lock', metadata: 'm' },
      { path: 'app-client-ui/package.json', content: 'ui', metadata: 'm' }]
    await h.records.update('worker', (record) => ({ ...record, worktree: { ...record.worktree!, setupBaseline: { at: 1, hashes: {},
      inputs: SetupInputs.of(nodes('1')).digest, inputHashes: SetupInputs.of(nodes('1')).hashes, commands: 'install-commands' } } }))
    h.deps.svn.assembly = async () => ({ ok: true, value: { ...testAssembly(), nodes: nodes('2') } })
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    expect(h.state()).toMatchObject({ step: 'reviewing', wait: undefined, preparation: { unverifiedInputs: ['package.json'] } })
  })

  it('waits on install-failed when the install fails, and reruns only the install on Retry (D28)', async () => {
    const h = await harness()
    const install: SessionRecordScriptStep = { key: 'install', scriptId: 'setup', name: 'pnpm-install', commands: [{ cwd: h.root, command: 'pnpm install' }] }
    h.deps.checks.declaredAfter = async () => ({ ok: true, steps: [], environment: 'install-commands', install })
    h.deps.svn.assembly = async () => ({ ok: true, value: testAssembly('dependencies', '1', 'package.json') })
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    await completeRun(h, false, 'setup', 'ERR_PNPM_LOCKFILE_MISMATCH: lockfile out of date\n')
    expect(h.state()).toMatchObject({ phase: 'waiting', wait: { kind: 'install-failed' } })
    expect(h.state().environment?.pending).toBeUndefined()
    expect(h.state().wait?.reason).toContain('Install pnpm-install failed: ERR_PNPM_LOCKFILE_MISMATCH: lockfile out of date')
    expect(h.deps.runs.launch).toHaveBeenCalledTimes(1)
    const syncsBeforeRetry = h.events.filter((event) => event === 'sync').length
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    expect(h.state()).toMatchObject({ phase: 'finishing', step: 'checking', execution: { refresh: { cursor: 0 } } })
    expect(h.events.filter((event) => event === 'sync')).toHaveLength(syncsBeforeRetry)
    expect(h.deps.runs.launch).toHaveBeenCalledTimes(2)
    await completeRun(h, true, 'setup')
    expect(h.state().step).toBe('reviewing')
    expect(h.state().environment).toMatchObject({ source: 'setup' })
  })

  it('goes from sync through one assembly read to the review when the owner declares no checks, with no Check step (D15)', async () => {
    const h = await harness()
    const assembly = h.deps.svn.assembly
    const reads: boolean[] = []
    h.deps.svn.assembly = async (...args: Parameters<typeof assembly>) => { reads.push(args[1] === true); return assembly(...args) }
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    expect(h.state()).toMatchObject({ step: 'reviewing', checks: { passed: true, configured: false }, preparation: { checks: 'none' } })
    expect(h.state().preparation?.checkedAt).toBeDefined()
    expect(reads).toEqual([false])
    expect(h.deps.runs.launch).not.toHaveBeenCalled()
    expect(h.events).toEqual(['sync'])
    // The step that prepares the review, as Session actions draws it while it runs.
    await h.records.update('worker', (record) => ({ ...record, worktreeLifecycle: { ...record.worktreeLifecycle!, step: 'checking', review: undefined } }))
    const workflow = SessionWorkflows.of(h.records.get('worker')!, () => null)!
    const titles = workflow.rounds.flatMap((round) => round.steps.map((step) => step.title))
    expect(titles).toContain('Prepare the review')
    expect(titles.some((title) => title.startsWith('Check'))).toBe(false)
    expect(workflow.badge).toBe('Preparing the synced review')
    expect(workflow.summary).toBe('Preparing the synced review')
  })

  it('reads the assembly twice and runs the declared check as before when the owner declares checks (D15)', async () => {
    const h = await harness()
    h.setChecks([{ key: 'test', scriptId: 'checks', name: 'Test', commands: [{ cwd: h.root, command: 'test' }] }])
    const assembly = h.deps.svn.assembly
    let reads = 0
    h.deps.svn.assembly = async (...args: Parameters<typeof assembly>) => { reads++; return assembly(...args) }
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    expect(h.state()).toMatchObject({ step: 'checking', preparation: { checks: 'pending' } })
    expect(reads).toBe(2)
    expect(h.deps.runs.launch).toHaveBeenCalledOnce()
    const titles = SessionWorkflows.of(h.records.get('worker')!, () => null)!.rounds.flatMap((round) => round.steps.map((step) => step.title))
    expect(titles).toContain('Check Test')
    await completeCheck(h, true)
    expect(h.state()).toMatchObject({ step: 'reviewing', checks: { passed: true, configured: true }, preparation: { checks: 'passed' } })
    expect(reads).toBe(3)
  })

  it('repeats checks for generated source, but bounds an unstable generator', async () => {
    const h = await harness()
    h.setChecks([{ key: 'generator', scriptId: 'checks', name: 'Generate and test', commands: [{ cwd: h.root, command: 'test' }] }])
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    for (let attempt = 0; attempt < 3; attempt++) {
      expect(h.state().step).toBe('checking')
      h.setHash(`generated-${attempt}`)
      await completeCheck(h, true)
    }
    expect(h.state().phase).toBe('waiting')
    expect(h.state().preparation?.checkedAt).toBeUndefined()
    expect(h.deps.runs.launch).toHaveBeenCalledTimes(3)
    expect(h.events).not.toContain('commit')
  })

  it.each(['clean-file', 'external', 'properties', 'new-file', 'mapping', 'base'] as const)('invalidates the whole prepared assembly after %s changes', async (kind) => {
    const h = await harness()
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    h.deps.svn.assembly = async () => ({ ok: true, value: testAssembly(kind === 'base' ? 'hash' : kind, kind === 'base' ? '2' : '1') })
    expect(await h.approve()).toMatchObject({ ok: false, code: 'review-stale' })
    expect(h.state().approvedAt).toBeUndefined()
    expect(h.state().preparation?.checkedAt).toBeUndefined()
    expect(h.events).toEqual(['sync'])
    expect(h.records.get('worker')?.worktree).toBeDefined()
  })

  it('returns incoming repository changes to preparation without any update or commit', async () => {
    const h = await harness()
    h.setChecks([{ key: 'test', scriptId: 'checks', name: 'Test', commands: [{ cwd: h.root, command: 'test' }] }])
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    await completeCheck(h, true)
    h.deps.svn.assembly = async () => ({ ok: true, value: { ...testAssembly('hash', '1'), incoming: ['shared/lib/file.ts'] } })
    expect(await h.approve()).toMatchObject({ ok: false, code: 'review-stale', detail: expect.stringContaining('shared/lib/file.ts') })
    expect(h.events).toEqual(['sync'])
  })

  it('keeps a refused incoming change through Recheck and withholds Publish until Update and prepare again', async () => {
    const h = await harness()
    h.setChecks([{ key: 'test', scriptId: 'checks', name: 'Test', commands: [{ cwd: h.root, command: 'test' }] }])
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    await completeCheck(h, true)
    const assembly = h.deps.svn.assembly
    h.deps.svn.assembly = async () => ({ ok: true, value: { ...testAssembly('hash', '1'), incoming: ['lib/ea/version.txt'] } })
    expect(await h.approve()).toMatchObject({ ok: false, code: 'review-stale' })
    expect(h.state().knownIncoming?.paths).toEqual(['lib/ea/version.txt'])
    // Recheck reads no repository freshness: the assembly answers without the incoming path.
    h.deps.svn.assembly = assembly
    expect(await h.driver.start('worker', { choice: 'commit', requestedBy: 'window', refreshPreparation: true })).toMatchObject({ ok: true })
    await completeCheck(h, true)
    expect(h.state()).toMatchObject({ step: 'reviewing', knownIncoming: { paths: ['lib/ea/version.txt'] } })
    expect(h.state().preparation?.checkedAt).toBeDefined()
    const actions = WorktreeWords.actions(h.state())
    expect(actions.some((action) => action.requiresCommit)).toBe(false)
    expect(actions.find((action) => action.id === 'prepare-worktree')).toMatchObject({ primary: true })
    expect(WorktreeWords.presentation(h.state()).title).toBe('Update and check again for incoming changes')
    expect(SessionWorkflows.of(h.records.get('worker')!, () => null)!.summary)
      .toBe('Repository changes are not in this worktree yet: lib/ea/version.txt. Press Update and check again before publication.')
    expect(await h.approve()).toMatchObject({ ok: false, code: 'review-stale', detail: expect.stringContaining('lib/ea/version.txt') })
    expect(h.events).toEqual(['sync'])
  })

  it.each([
    ['no declared checks, a research note of the owner', false, '.aidocs/research/x.md'],
    ['no declared checks, a source file nothing publishes', false, 'lib/other.ts'],
    ['declared checks, documentation only', true, 'docs/a.md'],
  ] as const)('keeps a prepared review over incoming changes that do not matter: %s (D6)', async (_name, checks, incoming) => {
    const h = await harness()
    if (checks) h.setChecks([{ key: 'test', scriptId: 'checks', name: 'Test', commands: [{ cwd: h.root, command: 'test' }] }])
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    if (checks) await completeCheck(h, true)
    h.deps.svn.assembly = async () => ({ ok: true, value: { ...testAssembly('hash', '1'), incoming: [incoming] } })
    expect(await h.approve()).toMatchObject({ ok: true })
    expect(h.state().knownIncoming).toBeUndefined()
    expect(h.events).toContain('commit')
  })

  it.each([false, true])('returns a prepared review when an incoming change touches a published path, checks=%s (D6, I1)', async (checks) => {
    const h = await harness()
    if (checks) h.setChecks([{ key: 'test', scriptId: 'checks', name: 'Test', commands: [{ cwd: h.root, command: 'test' }] }])
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    if (checks) await completeCheck(h, true)
    h.deps.svn.assembly = async () => ({ ok: true, value: { ...testAssembly('hash', '1'), incoming: ['a.txt'] } })
    expect(await h.approve()).toMatchObject({ ok: false, code: 'review-stale', detail: expect.stringContaining('a.txt') })
    expect(h.state().knownIncoming?.paths).toEqual(['a.txt'])
    expect(h.events).toEqual(['sync'])
  })

  it('shows a publication guard refusal at preparation as a wait that names the paths and the press, not as an SVN failure (UA1-J05-4)', async () => {
    const h = await harness()
    const prepare = h.deps.svn.prepareCommit
    h.deps.svn.prepareCommit = async () => ({ ok: false, code: 'refused',
      detail: 'Refused: src/take.txt.r3 is an svn conflict file\nRefused: src/marker.txt contains svn conflict markers' })
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    expect(h.state()).toMatchObject({ phase: 'waiting', step: 'reviewing', wait: { kind: 'review',
      reason: 'Refused: src/take.txt.r3 is an svn conflict file; Refused: src/marker.txt contains svn conflict markers. '
        + 'Delete leftover svn conflict files, remove conflict markers and settle conflicted paths in the worktree, then press Recheck files.' } })
    expect(WorktreeWords.presentation(h.state())).toMatchObject({ title: 'Preparation needs to run again', tone: 'wait' })
    expect(WorktreeWords.actions(h.state()).some((action) => action.requiresCommit)).toBe(false)
    const workflow = SessionWorkflows.of(h.records.get('worker')!, () => null)!
    expect(workflow.summary).toBe(`Waits for you: ${h.state().wait!.reason}`)
    expect(workflow.rounds.flatMap((round) => round.steps)).toEqual(expect.arrayContaining([
      expect.objectContaining({ state: 'waits', detail: h.state().wait!.reason }),
    ]))
    expect(workflow.rounds.flatMap((round) => round.steps).some((step) => step.body?.kind === 'commit')).toBe(false)
    expect(await h.approve()).toMatchObject({ ok: false, code: 'review-stale', detail: expect.stringContaining('src/take.txt.r3 is an svn conflict file') })
    expect(h.state().wait?.reason).toContain('src/take.txt.r3 is an svn conflict file')
    h.deps.svn.prepareCommit = prepare
    expect(await h.driver.start('worker', { choice: 'commit', requestedBy: 'window', refreshPreparation: true })).toMatchObject({ ok: true })
    expect(h.state()).toMatchObject({ step: 'reviewing', wait: undefined })
    expect(h.state().preparation?.checkedAt).toBeDefined()
  })

  it('keeps a refusal that is not the conflict gate, such as an unsupported path, an SVN failure without conflict advice', async () => {
    const h = await harness()
    h.deps.svn.prepareCommit = async () => ({ ok: false, code: 'refused', detail: 'Cannot prove landed path žluťoučký' })
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    expect(h.state().wait).toMatchObject({ kind: 'svn-failed', reason: expect.stringContaining('Cannot prove landed path žluťoučký') })
    expect(h.state().wait?.reason).not.toContain('conflict')
  })

  it('rechecks local edits without an update and requires new approval', async () => {
    const h = await harness()
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    h.setHash('edit')
    expect(await h.driver.start('worker', { choice: 'commit', requestedBy: 'window', refreshPreparation: true })).toMatchObject({ ok: true })
    expect(h.state().step).toBe('reviewing')
    expect(h.state().review?.hashes['a.txt']).toBe('edit')
    expect(h.state().preparation?.checks).toBe('none')
    expect(h.events).toEqual(['sync'])
    await h.approve()
    expect(h.events.filter((event) => event === 'commit')).toHaveLength(1)
  })

  it.each(['missing', 'malformed', 'tampered'] as const)('does not publish with a %s preparation manifest', async (kind) => {
    const h = await harness()
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    const path = h.state().preparation!.manifest
    if (kind === 'missing') await rm(path)
    else if (kind === 'malformed') await writeFile(path, '{')
    else if (kind === 'tampered') {
      const manifest = JSON.parse(await readFile(path, 'utf8'))
      manifest.nodes[0].content = 'forged'
      await writeFile(path, JSON.stringify(manifest))
    } else throw new Error(`Unknown case ${kind satisfies never}`)
    expect(await h.approve()).toMatchObject({ ok: false, code: 'review-stale' })
    expect(h.events).not.toContain('commit')
    expect(h.state().journal).toEqual([])
  })

  it('rejects new check declarations after validation and retains the worktree', async () => {
    const h = await harness()
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    h.setChecks([{ key: 'changed', scriptId: 'checks', name: 'new check', commands: [{ cwd: h.root, command: 'test' }] }])
    expect(await h.approve()).toMatchObject({ ok: false, code: 'review-stale', detail: expect.stringContaining('Declared checks or setup commands changed') })
    expect(h.events).not.toContain('commit')
  })

  it('reads the assembly with repository freshness once during an immediate idle Publish (WS-PUB-06)', async () => {
    const h = await harness()
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    let freshnessReads = 0
    const assembly = h.deps.svn.assembly
    h.deps.svn.assembly = async (root, freshness, progress) => {
      if (freshness === true) freshnessReads++
      return assembly(root, freshness, progress)
    }
    expect(await h.approve()).toMatchObject({ ok: true })
    expect(h.events).toContain('commit')
    expect(freshnessReads).toBe(1)
  })

  it('stops publish on knownIncoming written while awaiting-idle without reading the assembly', async () => {
    const h = await harness()
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    let idle = false
    h.deps.idle = () => idle
    expect(await h.approve()).toMatchObject({ ok: true })
    expect(h.state()).toMatchObject({ step: 'awaiting-idle', awaitingIdleReason: 'the worker is working' })
    expect(h.events).not.toContain('commit')
    const assembly = vi.fn(h.deps.svn.assembly)
    h.deps.svn.assembly = assembly
    await h.records.update('worker', (record) => ({
      ...record,
      worktreeLifecycle: { ...record.worktreeLifecycle!, knownIncoming: { paths: ['src/other.ts'], at: 100 } },
    }))
    idle = true
    await h.driver.drive('worker')
    expect(h.state()).toMatchObject({ phase: 'waiting', step: 'reviewing', wait: { kind: 'review', reason: expect.stringContaining('src/other.ts') } })
    expect(assembly).not.toHaveBeenCalled()
    expect(h.events).not.toContain('commit')
  })

  it('refuses at the commit read when the assembly changes while waiting for a busy worker', async () => {
    const h = await harness()
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    let idle = false
    h.deps.idle = () => idle
    expect(await h.approve()).toMatchObject({ ok: true })
    expect(h.state()).toMatchObject({ step: 'awaiting-idle', awaitingIdleReason: 'the worker is working' })
    h.deps.svn.assembly = async () => ({ ok: true, value: testAssembly('changed-during-wait', '1') })
    idle = true
    await h.driver.drive('worker')
    expect(h.state()).toMatchObject({ phase: 'waiting', step: 'reviewing',
      wait: { kind: 'review', reason: expect.stringContaining('The tested assembly changed; prepare and verify again') } })
    expect(h.events).not.toContain('commit')
  })

  it('stops and awaits only this worktree own requested runs after publication', async () => {
    const h = await harness()
    for (const [sessionId, owner, cwd] of [['dev', 'worker', h.root], ['foreign', 'someone-else', h.root], ['outside', 'worker', h.root + '-outside']])
      await h.records.put({ sessionId, title: sessionId, kind: 'shell', life: 'live', binding: { hostInstanceId: 'fixture', generation: 1 }, createdAt: 1,
        directory: { mode: 'adHoc', path: cwd }, scriptOf: { sessionId: owner, phase: 'inner', scriptId: 'requested', name: 'dev' } })
    let refuse = true
    const stop = vi.fn(async (target) => refuse ? { ok: false as const, code: 'host-unreachable' as const, detail: 'Host refused' }
      : { ok: true as const, value: { servedByHostInstanceId: 'fixture', target, diagnostic: 'stopped' as const } })
    const unreachable = async (): Promise<never> => { throw new Error('Unexpected Host call') }
    const scripts = new SessionScriptsManager({ records: h.records, logs: h.logs, now: Date.now, report: () => {}, onCollapsed: () => {},
      host: { runtimeStop: stop, runtimeInspect: unreachable, runtimeRemove: unreachable } })
    h.deps.stopRun = (id) => scripts.confirmStopped(id)
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    await h.approve()
    expect(h.state().wait).toMatchObject({ kind: 'removal-blocked', reason: expect.stringContaining('dev') })
    expect(stop).toHaveBeenCalledExactlyOnceWith({ hostInstanceId: 'fixture', runtimeSessionId: 'dev', generation: 1 })
    expect(h.state().verified).toHaveLength(1)
    expect(h.events).not.toContain('remove')
    refuse = false
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    expect(h.events.filter((event) => event === 'commit')).toHaveLength(1)
  })

  it('stops a running service inside the worktree and awaits its exit before removal, leaving outside services alone', async () => {
    const h = await harness()
    for (const [sessionId, owner, cwd] of [['web', 'worker', h.root], ['outside', 'worker', h.root + '-outside'], ['foreign', 'other', h.root]])
      await h.records.put({ sessionId, title: sessionId, kind: 'shell', life: 'live', binding: { hostInstanceId: 'fixture', generation: 1 }, createdAt: 1,
        directory: { mode: 'adHoc', path: cwd }, scriptOf: { sessionId: owner, phase: 'inner', scriptId: 'service', name: sessionId } })
    const order: string[] = []
    h.deps.stopRun = vi.fn(async (id: string) => { order.push(`stop:${id}`); return true })
    h.deps.awaitEnded = vi.fn(async (id: string) => { order.push(`exit:${id}`); return true })
    const originalRemove = h.deps.removal.remove
    h.deps.removal.remove = vi.fn(async (...args: Parameters<typeof originalRemove>) => { order.push('remove'); return originalRemove(...args) })
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    await h.approve()
    expect(h.deps.stopRun).toHaveBeenCalledWith('web')
    expect(order.indexOf('stop:web')).toBeGreaterThanOrEqual(0)
    expect(order.indexOf('exit:web')).toBeGreaterThan(order.indexOf('stop:web'))
    expect(order.indexOf('remove')).toBeGreaterThan(order.indexOf('exit:web'))
    expect(h.deps.stopRun).not.toHaveBeenCalledWith('outside')
    expect(h.deps.stopRun).not.toHaveBeenCalledWith('foreign')
  })

  // Worker-agent 031: the Solve with agent helper still ran in the worktree, so the published worktree was kept.
  it('stops the helper agent of this worker in the worktree before removal, and only that one', async () => {
    const h = await harness()
    for (const [sessionId, parent, cwd] of [['solve', 'worker', h.root], ['foreign', 'someone-else', h.root + '-outside']])
      await h.records.put({ sessionId, title: sessionId, kind: 'agent', life: 'live', binding: { hostInstanceId: 'fixture', generation: 1 }, createdAt: 1,
        directory: { mode: 'adHoc', path: cwd }, parent: { sessionId: parent, kind: 'worker' }, agent: { agentId: 'claude', launchMode: 'new' } })
    let refuse = true
    const stopped: string[] = []
    h.deps.stop = async (id) => {
      if (id === 'solve' && refuse) return { ok: false, code: 'host-unreachable', detail: 'Host refused' }
      stopped.push(id)
      await h.records.update(id, (record) => ({ ...record, life: 'ended' }))
      return { ok: true, value: undefined }
    }
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    await h.approve()
    expect(h.state().wait).toMatchObject({ kind: 'removal-blocked', reason: expect.stringContaining('helper session solve (solve) did not stop: Host refused') })
    expect(h.events).not.toContain('remove')
    refuse = false
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    expect(stopped).toEqual(['solve', 'worker'])
    expect(h.records.get('foreign')?.life).toBe('live')
    expect(h.events).toContain('remove')
  })

  it.each(['keep', 'discard'] as const)('stops the live Solve with agent helper terminal on %s', async (choice) => {
    const h = await harness()
    const stopped: string[] = []
    h.deps.stop = async (id) => {
      stopped.push(id)
      await h.records.update(id, (record) => ({ ...record, life: 'ended', exitReason: 'stopped' }))
      return { ok: true, value: undefined }
    }
    await h.records.put({
      sessionId: 'solve-term', kind: 'agent', title: 'Solve tree', createdAt: 1, life: 'live', binding: null,
      directory: { mode: 'adHoc', path: h.root }, parent: { sessionId: 'worker', kind: 'worker' },
      agent: { agentId: 'claude', launchMode: 'new' },
    })
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    const result = await h.driver.start('worker', { choice, requestedBy: 'window' })
    expect(result.ok).toBe(true)
    expect(stopped).toContain('solve-term')
    expect(h.records.get('solve-term')?.life).toBe('ended')
  })

  it.each(['start', 'drive'] as const)('%s waits for automatic sync to release its lease and reaches review', async (operation) => {
    const h = await harness()
    let release!: () => void, entered!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const started = new Promise<void>((resolve) => { entered = resolve })
    const set = { entries: [], readAt: 1, revision: 1, baseRevision: 1, more: 0 }
    const sync = new SyncStep({ records: h.records, commands: h.deps.commands,
      svn: { updateTargets: emptyUpdateTargets, revisionOf: async () => ({ ok: true, value: 1 }), headRevisionOf: async () => ({ ok: true, value: 1 }),
        scheduleMissing: async () => ({ ok: true, value: undefined }), conflictSet: async () => ({ ok: true, value: { revision: 1, facts: [], rows: [] } }),
        unmoved: async () => ({ ok: true, value: false }), mountStates: async () => ({ ok: true, value: new Map() }) },
      runner: { run: async () => { entered(); await gate; return { ok: true, output: '', exitCode: 0, runId: 'sync' } }, note: async () => 'note' },
      conflicts: { remember: async () => ({ ok: true, value: { set, memory: { actionId: 'sync', readAt: 1, paths: [] } } }),
        remembered: async (_action, memory) => ({ ok: true, value: { set, memory, reasons: [] } }), fix: async (action) => ({ kind: 'settled', action }) },
      ready: { current: async () => true }, busyReason: () => null, reading: async () => {}, terminals: { inhibit: async () => ({ release: () => {} }), pendingInput: async () => 0 }, changed: () => {} })
    h.deps.sync = sync
    if (operation === 'drive')
      await h.records.update('worker', (record) => ({ ...record, worktreeLifecycle: { ...record.worktreeLifecycle!, phase: 'finishing', step: 'syncing',
        execution: { root: h.root, checks: [], checkCursor: 0, rootCursor: 0, evidence: [], requestedBy: 'window', startedAt: 1 } } }))
    const background = sync.run('worker', 'ready')
    await started
    const finishing = operation === 'start' ? h.driver.start('worker', { choice: 'commit', requestedBy: 'window' }) : h.driver.drive('worker')
    expect(await sync.run('worker', 'ready')).toMatchObject({ ok: false, code: 'merge-pending' })
    release()
    expect(await background).toMatchObject({ ok: true })
    await finishing
    expect(h.state()).toMatchObject({ step: 'reviewing' })
    expect(h.state().review).toBeDefined()
    expect(h.failures).toEqual([])
    expect(h.events).not.toContain('commit')
    const lease = await h.deps.commands.lease.take(h.root, 'finish')
    expect(lease.ok).toBe(true)
    if (lease.ok) await lease.release()
  })

  // I38 (Mirabia 122, 2026-10-30): "The worker is not idle" 2.7 s after the press, then the Finish went on
  // by itself. The idle rule trusts a reading for 10 s and the hidden window looks every 15 s.
  it.each([
    ['takes a new reading of an idle worker before the sync and never flashes the busy wait', 'idle', 'reviewing'],
    ['still waits for a worker the new reading shows working', 'working', 'syncing'],
  ] as const)('%s', async (_name, after, step) => {
    const h = await harness()
    const set = { entries: [], readAt: 1, revision: 1, baseRevision: 1, more: 0 }
    let read: 'stale' | 'idle' | 'working' = 'stale'
    const reasons = { stale: 'the activity of the worker was not read in the last 10 seconds', idle: null, working: 'the worker is working' }
    const waits: string[] = []
    const record = h.records.update.bind(h.records)
    h.records.update = async (id, update) => record(id, (current) => {
      const next = update(current)
      if (next?.worktreeLifecycle?.wait?.kind === 'worker-busy') waits.push(next.worktreeLifecycle.wait.reason)
      return next
    })
    h.deps.sync = new SyncStep({ records: h.records, commands: h.deps.commands,
      svn: { updateTargets: emptyUpdateTargets, revisionOf: async () => ({ ok: true, value: 1 }), headRevisionOf: async () => ({ ok: true, value: 1 }),
        scheduleMissing: async () => ({ ok: true, value: undefined }), conflictSet: async () => ({ ok: true, value: { revision: 1, facts: [], rows: [] } }),
        unmoved: async () => ({ ok: true, value: true }), mountStates: async () => ({ ok: true, value: new Map() }) },
      runner: { run: async () => ({ ok: true, output: '', exitCode: 0, runId: 'sync' }), note: async () => 'note' },
      conflicts: { remember: async () => ({ ok: true, value: { set, memory: { actionId: 'sync', readAt: 1, paths: [] } } }),
        remembered: async (_action, memory) => ({ ok: true, value: { set, memory, reasons: [] } }), fix: async (action) => ({ kind: 'settled', action }) },
      ready: { current: async () => false }, busyReason: () => reasons[read], reading: async () => { read = after },
      terminals: { inhibit: async () => ({ release: () => {} }), pendingInput: async () => 0 }, changed: () => {} })
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'cli' })
    expect(waits.some((reason) => reason.includes(reasons.stale))).toBe(false)
    expect(h.state().step).toBe(step)
    if (after === 'working') expect(h.state().wait).toMatchObject({ kind: 'worker-busy', reason: WorktreeWords.syncBusyOf('the worker is working') })
  })

  it('retries a refused merger launch once and starts its wall-clock limit at the actual launch', async () => {
    const h = await harness()
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    let now = Date.now()
    h.deps.now = () => now
    h.deps.svn.logOf = async () => ({ ok: true, value: [] })
    h.deps.svn.hashes = async () => ({ ok: true, value: { 'a.txt': 'conflict' } })
    h.deps.svn.conflictSet = async () => ({ ok: true, value: { revision: 2,
      facts: [{ path: 'a.txt', kind: 'text', takesArgument: true, tree: null, sidecars: [], properties: [], content: null }],
      rows: [{ path: 'a.txt', item: 'conflicted', conflict: true, base: 2 }] } })
    vi.mocked(h.deps.resolver.withMarkers).mockResolvedValue(['a.txt'])
    h.deps.startRun = vi.fn().mockResolvedValueOnce({ ok: false, code: 'invalid-spec', detail: 'no terminal available' })
      .mockImplementation(async (_spec: AgentTaskSpec, runId: string) => ({ ok: true, value: { sessionId: runId } }))
    await h.records.update('worker', (record) => ({ ...record, worktreeLifecycle: { ...record.worktreeLifecycle!, phase: 'waiting', step: 'worker-resolving', review: undefined,
      wait: { kind: 'conflict-person', reason: 'Choose resolution', at: now },
      syncConflictSet: { readAt: 1, baseRevision: 1, revision: 2, more: 0,
        entries: [{ path: 'a.txt', kind: 'text', shape: 'text-overlap', state: 'person', options: ['merged'], facts: {} }] } } }))
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window', agent: true })
    expect(h.state().wait?.reason).toBe('no terminal available')
    expect(h.state().execution?.runId).toBeUndefined()
    expect(h.state().execution?.merger).toBeUndefined()
    now += 30 * 60_000
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window', agent: true })
    expect(h.deps.startRun).toHaveBeenCalledTimes(2)
    expect(h.state().conflictProgress).toMatchObject({ owner: 'merger', milliseconds: 0, observedAt: now })
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window', agent: true })
    expect(h.deps.startRun).toHaveBeenCalledTimes(2)
    await h.records.put(confirmedMerger(h.state().execution!.merger!.runId, h.root))
    now += 20 * 60_000
    await h.driver.drive('worker')
    expect(h.state().wait).toBeUndefined()
    expect(h.state().execution?.limit).toMatchObject({ role: 'merger', reachedAt: now })
    expect(await h.driver.start('worker', { choice: 'commit', requestedBy: 'window', stopStep: 'merger' })).toMatchObject({ ok: true })
    expect(h.state().wait?.reason).toMatch(/^The merger made no settlement for twenty minutes; the merger ended with 1 left/)
    expect(h.events).not.toContain('commit')
  })

  // 008: a merger with nothing left to settle never ends by itself; the press stops it and goes on.
  it.each(['live', 'uncaptured'] as const)('stops a %s merger whose paths are settled on a repeated press, and goes on after its check', async (kind) => {
    const h = await harness()
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    const syncs = h.events.filter((event) => event === 'sync').length
    await h.records.put({ sessionId: 'merger', kind: 'shell', title: 'merge', createdAt: 1, life: kind === 'live' ? 'live' : 'ended', binding: null, directory: { mode: 'adHoc', path: h.root } })
    await h.records.update('worker', (record) => ({ ...record, worktreeLifecycle: { ...record.worktreeLifecycle!, phase: 'waiting', step: 'worker-resolving', review: undefined,
      wait: { kind: 'conflict-person', reason: 'The merger made no settlement for twenty minutes', at: Date.now() },
      execution: { ...record.worktreeLifecycle!.execution!, runId: 'merger', merger: { runId: 'merger', setAt: 1, startedAt: 1 } },
      syncConflictSet: { readAt: 1, baseRevision: 1, revision: 2, more: 0, entries: [
        { path: 'a.txt', kind: 'text', shape: 'text-overlap', state: 'settled', by: 'agent', settledWith: 'merged', options: ['merged'], facts: {} },
      ] } } }))
    h.deps.stopRun = vi.fn(async () => true)
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    expect(h.deps.stopRun).toHaveBeenCalledWith('merger', false)
    expect(h.state().execution?.merger).toMatchObject({ endedAt: expect.any(Number), checkedAt: expect.any(Number) })
    expect(h.state().execution?.runId).toBeUndefined()
    expect(h.state().step).not.toBe('worker-resolving')
    expect(h.events.filter((event) => event === 'sync').length).toBeGreaterThan(syncs)
    expect(h.events).not.toContain('commit')
    expect(h.failures).toEqual([])
  })

  it('keeps every open conflict with the worker, which settles a moved-away tree conflict with keep-mine without a delegation (2026-12-04)', async () => {
    const h = await harness()
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    const treePath = 'AppWorkerAgentUi/renderer/flows'
    const textPath = 'src/a.ts'
    const moved = { path: treePath, occurrenceId: '11111111-1111-4111-8111-111111111111', kind: 'tree' as const, shape: 'delete-vs-edit' as const, state: 'person' as const,
      options: ['keep-both' as const, 'keep-mine' as const],
      facts: { reason: 'moved-away' as const, action: 'edited' as const, localKind: 'dir' as const, incomingKind: 'dir' as const, incomingRevision: 425, movedTo: 'AppWorkerAgentUi/renderer/job' } }
    const textEntry = { path: textPath, occurrenceId: '22222222-2222-4222-8222-222222222222', kind: 'text' as const, shape: 'text-overlap' as const, state: 'person' as const,
      options: ['merged' as const, 'take-incoming' as const, 'keep-mine' as const], facts: { incomingRevision: 425 } }
    let treeStillMarked = true
    h.deps.svn.conflictSet = async () => ({ ok: true, value: { revision: 425,
      facts: treeStillMarked ? [{ path: treePath, kind: 'tree', takesArgument: true, sidecars: [], properties: [], content: null,
        tree: { reason: 'moved-away', action: 'edited', localKind: 'dir', incomingKind: 'dir', incomingRevision: 425, localHistory: false, movedTo: 'AppWorkerAgentUi/renderer/job' } }] : [],
      rows: treeStillMarked ? [{ path: treePath, item: 'deleted', conflict: true, base: 425 }] : [{ path: treePath, item: 'deleted', conflict: false, base: 425 }] } })
    h.deps.resolutions = { recoverLocked: async () => ({ ok: true, value: undefined }),
      apply: async (input) => { if (input.path === treePath) treeStillMarked = false; return { ok: true, value: undefined } } }
    const { SvnConflictFlow } = await import('../conflicts/svnConflictFlow')
    const { SyncStep } = await import('./syncStep')
    const conflicts = new SvnConflictFlow({ svn: h.deps.svn, briefs: h.deps.resolver.briefs, handover: h.deps.results,
      resolutions: h.deps.resolutions, savedDirectoryOf: (id) => h.deps.results.savedDirectoryOf(id),
      withMarkers: h.deps.resolver.withMarkers, now: h.deps.now })
    const realSync = new SyncStep({ records: h.records, svn: { ...h.deps.svn, unmoved: async () => ({ ok: true, value: false }), mountStates: async () => ({ ok: true, value: new Map() }) }, commands: h.deps.commands,
      runner: { run: async () => ({ ok: true, output: '', exitCode: 0, runId: 'sync' }), note: async () => 'note' },
      conflicts, handoffs: h.deps.handoffs, ready: { current: async () => true }, busyReason: () => null, reading: async () => {},
      terminals: { inhibit: async () => ({ release: () => {} }), pendingInput: async () => 0 }, changed: () => {} })
    h.deps.sync.resolve = (id, req) => realSync.resolve(id, req)
    await h.records.update('worker', (record) => ({ ...record, life: 'live', worktreeLifecycle: { ...record.worktreeLifecycle!,
      phase: 'finishing', step: 'worker-resolving', wait: undefined, review: undefined,
      syncConflictSet: { readAt: 1, baseRevision: 414, revision: 425, more: 0, entries: [textEntry, moved] } } }))

    // The worker settles the text conflict; only the person-only moved-away tree conflict remains -> conflict-person wait.
    const first = await h.driver.resolveConflict('worker', { path: textPath, option: 'merged', confirm: false, requestedBy: 'cli', by: 'agent' })
    expect(first).toMatchObject({ ok: true, value: { path: textPath, left: 1 } })
    expect(h.state()).toMatchObject({ phase: 'waiting', step: 'worker-resolving', wait: { kind: 'conflict-person' } })
    // A caller outside the window still cannot delegate; nothing needs it.
    expect(await h.driver.delegateConflict('worker', { path: treePath, kind: 'tree', requestedBy: 'cli' }))
      .toMatchObject({ ok: false, code: 'person-only' })

    // An agent can still settle the tree conflict with keep-mine if called; Jamat saved both sides.
    const second = await h.driver.resolveConflict('worker', { path: treePath, option: 'keep-mine', confirm: false, requestedBy: 'cli', by: 'agent' })
    expect(second).toMatchObject({ ok: true, value: { path: treePath, state: 'settled', left: 0 } })
    await h.driver.settled('worker')
    expect(h.state().step).not.toBe('worker-resolving')
  })

  it.each([false, true])('restarts only the reopened conflict journal while merger live is %s', async (merging) => {
    const h = await harness()
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    const saved = join(h.root, 'saved-local.txt')
    await writeFile(saved, 'preserved session content')
    const completed = { option: 'keep-both' as const, done: 5 }
    h.deps.svn.conflictSet = async () => ({ ok: true, value: { revision: 2, facts: [],
      rows: [{ path: 'folder/incoming', item: 'deleted', base: 2, conflict: false }] } })
    await h.records.update('worker', (record) => ({ ...record, worktreeLifecycle: { ...record.worktreeLifecycle!, phase: 'finishing', step: 'worker-resolving', review: undefined,
      execution: { ...record.worktreeLifecycle!.execution!, ...(merging ? { merger: { runId: 'merger', setAt: 1, startedAt: 1 } } : {}) },
      syncJournals: { folder: completed, unaffected: completed, retained: completed },
      syncConflictSet: { readAt: 1, baseRevision: 1, revision: 2, more: 0, entries: [
        { path: 'folder', kind: 'tree', shape: 'obstructed-dir', state: 'settled', by: 'jamat', settledWith: 'keep-both', journal: completed,
          options: ['keep-both'], saved, facts: { action: 'added', incomingRevision: 2 } },
        { path: 'unaffected', kind: 'tree', shape: 'obstructed-dir', state: 'settled', by: 'jamat', settledWith: 'keep-both', journal: completed,
          options: ['keep-both'], facts: { action: 'added', incomingRevision: 2 } },
      ] } } }))
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    expect(h.state().syncConflictSet?.entries[0]).toMatchObject({ state: 'person', shape: 'drops-incoming', saved })
    expect(h.state().syncConflictSet?.entries[0].journal).toBeUndefined()
    expect(h.state().syncJournals).toEqual({ retained: completed })
    expect(h.state().syncConflictSet?.entries.find((entry) => entry.path === 'unaffected')?.journal).toEqual(completed)
    expect(await readFile(saved, 'utf8')).toBe('preserved session content')
    expect(h.events).not.toContain('commit')
  })

  it('waits without launching a merger when fresh idle fallback finds no agent task to take it (U19, V12)', async () => {
    const h = await harness()
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    let now = Date.now()
    h.deps.now = () => now
    h.deps.taskChoice = async () => ({ capabilitiesOf: () => null, effortFor: () => undefined, yoloFor: () => false, fallbacks: async () => [{ agentId: 'claude' as const, accountId: 'main' }] })
    h.deps.svn.logOf = async () => ({ ok: true, value: [] })
    await h.records.update('worker', (record) => ({ ...record, worktreeLifecycle: { ...record.worktreeLifecycle!, phase: 'finishing', step: 'worker-resolving',
      syncConflictSet: { readAt: now, baseRevision: 1, revision: 2, more: 0,
        entries: [{ path: 'a.txt', kind: 'text', shape: 'text-overlap', state: 'agent', options: ['merged'], facts: {} }] } } }))
    for (let poll = 0; poll < 140 && h.state().wait === undefined; poll++) { now += 9000; await h.driver.drive('worker') }
    expect(h.state().wait).toMatchObject({ kind: 'conflict-person', reason: 'Conflicts need your choice (no merger runs here: no claude driver runs agent tasks)' })
    expect(h.state().syncConflictSet?.entries[0].state).toBe('person')
    expect(h.deps.startRun).not.toHaveBeenCalled()
    expect(h.events).not.toContain('commit')
  })

  it('treats an ended worker as lost at once during worker-resolving, starting the merger without rewriting every poll (D6)', async () => {
    const h = await harness()
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    let now = 10_000
    h.deps.now = () => now
    h.deps.idle = () => false
    h.deps.svn.logOf = async () => ({ ok: true, value: [] })
    await h.records.update('worker', (record) => ({ ...record, life: 'live', worktreeLifecycle: { ...record.worktreeLifecycle!, phase: 'finishing', step: 'worker-resolving',
      syncConflictSet: { readAt: now, baseRevision: 1, revision: 2, more: 0,
        entries: [{ path: 'a.txt', kind: 'text', shape: 'text-overlap', state: 'agent', options: ['merged'], facts: {} }] } } }))
    await h.driver.drive('worker')
    const afterFirstPoll = h.state().version
    for (let i = 0; i < 5; i += 1) { now += 2_000; await h.driver.drive('worker') }
    expect(h.state().version).toBe(afterFirstPoll)
    expect(h.deps.startRun).not.toHaveBeenCalled()

    // Once the worker is ended, the very next drive counts it as lost and starts the merger immediately.
    h.deps.startRun = vi.fn(async (_spec, runId: string) => ({ ok: true as const, value: { sessionId: runId } }))
    await h.records.update('worker', (record) => ({ ...record, life: 'ended', exitReason: 'stopped', endedAt: now }))
    now += 2_000
    await h.driver.drive('worker')
    expect(h.deps.startRun).toHaveBeenCalledTimes(1)
    expect(h.state().execution?.merger).toMatchObject({ startedBy: 'worker-lost' })
  })

  it('gives an ended worker\'s open person conflicts to the auto-started merger, keeps it running across polls and reaches review without waiting on the ended worker (D6)', async () => {
    const h = await harness()
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    let now = 10_000
    h.deps.now = () => now
    h.deps.idle = () => false
    h.deps.busyReason = () => 'the worker is not running'
    h.deps.svn.logOf = async () => ({ ok: true, value: [] })
    const open = new Set(['src/catalog.ts', 'src/wallets.ts'])
    h.deps.svn.conflictSet = async () => ({ ok: true, value: { revision: 2,
      facts: [...open].map((path) => ({ path, kind: 'text' as const, takesArgument: true, tree: null, sidecars: [], properties: [],
        content: { binary: false, unreadable: false, equal: 'differs' as const } })),
      rows: [...open].map((path) => ({ path, item: 'conflicted' as const, conflict: true, base: 2 })) } })
    h.deps.svn.hashes = async (_root, paths) => ({ ok: true, value: Object.fromEntries(paths.map((path) => [path, 'same'])) })
    h.deps.svn.baseAbove = async () => ({ ok: true, value: null })
    h.deps.resolutions = { recoverLocked: async () => ({ ok: true, value: undefined }),
      apply: async (input) => { open.delete(input.path); return { ok: true, value: undefined } } }
    const { SvnConflictFlow } = await import('../conflicts/svnConflictFlow')
    const { SyncStep } = await import('./syncStep')
    const conflicts = new SvnConflictFlow({ svn: h.deps.svn, briefs: h.deps.resolver.briefs, handover: h.results,
      resolutions: h.deps.resolutions, savedDirectoryOf: (id) => h.results.savedDirectoryOf(id),
      withMarkers: async (_root, paths) => paths.filter((path) => open.has(path)), now: h.deps.now })
    const realSync = new SyncStep({ records: h.records, svn: { ...h.deps.svn, unmoved: async () => ({ ok: true, value: false }), mountStates: async () => ({ ok: true, value: new Map() }) },
      commands: h.deps.commands, runner: { run: async () => ({ ok: true, output: '', exitCode: 0, runId: 'sync' }), note: async () => 'note' },
      conflicts, handoffs: h.deps.handoffs, ready: { current: async () => true }, busyReason: h.deps.busyReason, reading: async () => {},
      terminals: { inhibit: async () => ({ release: () => {} }), pendingInput: async () => 0 }, changed: () => {} })
    h.deps.sync.resolve = (id, req) => realSync.resolve(id, req)

    let mergerId: string | undefined
    let mergerTask = { life: 'live' as 'live' | 'ended', confirmed: true, createdAt: now, endedAt: null as number | null }
    h.deps.startRun = vi.fn(async (_spec, runId: string) => { mergerId = runId; return { ok: true as const, value: { sessionId: runId } } })
    h.deps.taskRunOf = (id) => id === mergerId ? mergerTask : null
    h.deps.stopRun = vi.fn(async () => { mergerTask = { ...mergerTask, life: 'ended', endedAt: now }; return true })

    // SyncStep.execute leaves open conflicts in state: 'person' with conflictMemory saved.
    const memory = { actionId: h.state().actionId!, readAt: now, paths: [
      { path: 'src/catalog.ts', saved: join(h.root, 'saved-1'), sidecars: [], kind: 'text' as const },
      { path: 'src/wallets.ts', saved: join(h.root, 'saved-2'), sidecars: [], kind: 'text' as const },
    ] }
    await h.records.update('worker', (record) => ({ ...record, life: 'ended', exitReason: 'stopped', endedAt: now,
      worktreeLifecycle: { ...record.worktreeLifecycle!, phase: 'finishing', step: 'worker-resolving', review: undefined, wait: undefined,
        execution: { ...record.worktreeLifecycle!.execution!, reviewWaitAt: undefined },
        conflictMemory: memory,
        syncConflictSet: { readAt: now, baseRevision: 1, revision: 2, more: 0, waited: true, entries: [
          { path: 'src/catalog.ts', kind: 'text', shape: 'text-overlap', state: 'person', options: ['merged'], facts: {} },
          { path: 'src/wallets.ts', kind: 'text', shape: 'text-overlap', state: 'person', options: ['merged'], facts: {} },
        ] } } }))

    await h.driver.drive('worker')
    expect(mergerId).toBeDefined()
    expect(h.state().execution?.merger).toMatchObject({ runId: mergerId, startedBy: 'worker-lost' })
    expect(h.state().syncConflictSet?.entries.map((entry) => entry.state)).toEqual(['agent', 'agent'])

    // Subsequent supervise polls must not cancel the freshly started merger as spent.
    now += 1_200
    await h.driver.drive('worker')
    expect(h.deps.stopRun).not.toHaveBeenCalled()
    expect(h.state().execution?.merger?.endedAt).toBeUndefined()

    // Settling the first of two conflicts must keep the second path 'agent' and leave the merger running.
    expect(await h.driver.resolveConflict('worker', { path: 'src/catalog.ts', option: 'merged', confirm: false, requestedBy: 'cli', by: 'merger', mergerRunId: mergerId }))
      .toMatchObject({ ok: true, value: { path: 'src/catalog.ts', left: 1 } })
    await h.driver.settled('worker')
    expect(h.deps.stopRun).not.toHaveBeenCalled()
    expect(h.state().execution?.merger?.endedAt).toBeUndefined()
    expect(h.state().syncConflictSet?.entries.find((entry) => entry.path === 'src/wallets.ts')?.state).toBe('agent')

    // Settling the last conflict ends the merger, runs Update 2 without waiting on the ended worker, and reaches review.
    expect(await h.driver.resolveConflict('worker', { path: 'src/wallets.ts', option: 'merged', confirm: false, requestedBy: 'cli', by: 'merger', mergerRunId: mergerId }))
      .toMatchObject({ ok: true, value: { path: 'src/wallets.ts', left: 0 } })
    await h.driver.settled('worker')
    expect(h.deps.stopRun).toHaveBeenCalledWith(mergerId, false)
    expect(h.state().awaitingIdleAt).toBeUndefined()
    expect(h.state().awaitingIdleReason).toBeUndefined()
    expect(h.state().step).toBe('reviewing')
    expect(WorktreeWords.reviewReady(h.state())).toBe(true)
  })

  it('runs Update 2 immediately when awaitingIdleAt was set earlier and the worker has since ended (D6)', async () => {
    const h = await harness()
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    h.deps.busyReason = () => 'the worker is not running'
    await h.records.update('worker', (record) => ({ ...record, life: 'ended', exitReason: 'stopped', endedAt: 100,
      worktreeLifecycle: { ...record.worktreeLifecycle!, phase: 'finishing', step: 'syncing', review: undefined, wait: undefined,
        execution: { ...record.worktreeLifecycle!.execution!, reviewWaitAt: undefined },
        awaitingIdleAt: 50, awaitingIdleReason: 'the worker is working' } }))
    await h.driver.drive('worker')
    expect(h.state().awaitingIdleAt).toBeUndefined()
    expect(h.state().awaitingIdleReason).toBeUndefined()
    expect(h.state().step).toBe('reviewing')
    expect(WorktreeWords.reviewReady(h.state())).toBe(true)
  })

  it('never stops a merger handed off to a terminal for the 5-minute start limit or the 20-minute idle limit (D16)', async () => {
    const h = await harness()
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    let now = 10_000
    h.deps.now = () => now
    h.deps.taskRunOf = (id) => id === 'merger' ? { life: 'ended', confirmed: false, createdAt: now, endedAt: now + 1 } : null
    await h.records.put({ ...confirmedMerger('merger', h.root),
      agent: { agentId: 'claude', launchMode: 'resume', nativeSessionId: 'merger' } } as SessionRecord)
    await h.records.update('worker', (record) => ({ ...record, worktreeLifecycle: { ...record.worktreeLifecycle!, phase: 'finishing', step: 'worker-resolving', review: undefined,
      execution: { ...record.worktreeLifecycle!.execution!, runId: 'merger', merger: { runId: 'merger', setAt: 1, startedAt: now } },
      syncConflictSet: { readAt: 1, baseRevision: 1, revision: 2, more: 0,
        entries: [{ path: 'a.txt', kind: 'text', shape: 'text-overlap', state: 'agent', options: ['merged'], facts: {} }] } } }))
    h.deps.stopRun = vi.fn(async () => true)

    now += 6 * 60_000
    await h.driver.drive('worker')
    expect(h.deps.stopRun).not.toHaveBeenCalled()
    expect(h.state().execution?.merger?.endedAt).toBeUndefined()

    now += 25 * 60_000
    await h.driver.drive('worker')
    expect(h.deps.stopRun).not.toHaveBeenCalled()
    expect(h.state().execution?.merger?.endedAt).toBeUndefined()
  })

  it.each(['outside edit', 'foreign commit', 'clean', 'restart', 'timeout'] as const)('checks %s once after the captured merger verdict before review', async (change) => {
    const h = await harness()
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    h.setDirty(['a.txt', 'notes.txt'])
    h.deps.svn.hashes = async () => ({ ok: true, value: { 'a.txt': 'merged', 'notes.txt': change === 'outside edit' ? 'new' : 'old' } })
    h.deps.svn.baseAbove = vi.fn(async () => ({ ok: true as const, value: change === 'foreign commit' ? 3 : null }))
    await h.results.writeHandover(h.state().actionId!, { 'a.txt': 'conflicted', 'notes.txt': 'old' })
    await h.records.put({ sessionId: 'merger', kind: 'shell', title: 'merge', createdAt: 1, life: 'live', binding: null, directory: { mode: 'adHoc', path: h.root } })
    await h.records.update('worker', (record) => ({ ...record, worktreeLifecycle: { ...record.worktreeLifecycle!, phase: 'finishing', step: 'worker-resolving', review: undefined,
      execution: { ...record.worktreeLifecycle!.execution!, runId: 'merger', merger: { runId: 'merger', setAt: 1, startedAt: 1 } },
      syncConflictSet: { readAt: 1, baseRevision: 1, revision: 2, more: 0,
        entries: [{ path: 'a.txt', kind: 'text', shape: 'text-overlap', state: 'agent', options: ['merged'], facts: {} }] } } }))
    // A Host that refuses to stop the live merger keeps it to its own verdict, as before the drive stopped spent mergers.
    h.deps.stopRun = vi.fn(async (id: string) => h.records.get(id)?.life !== 'live')
    h.deps.sync.resolve = async () => {
      await h.records.update('worker', (record) => ({ ...record, worktreeLifecycle: { ...record.worktreeLifecycle!, step: 'checking',
        syncConflictSet: { ...record.worktreeLifecycle!.syncConflictSet!, entries: record.worktreeLifecycle!.syncConflictSet!.entries.map((entry) => ({ ...entry, state: 'settled', by: 'agent', settledWith: 'merged' })) } } }))
      return { ok: true, value: { sessionId: 'worker', path: 'a.txt', state: 'settled', left: 0 } }
    }
    expect(await h.driver.resolveConflict('worker', { path: 'a.txt', option: 'merged', confirm: false, requestedBy: 'cli', by: 'agent' })).toMatchObject({ ok: true })
    await h.driver.settled('worker')
    expect(h.state().step).toBe('worker-resolving')
    expect(h.state().review).toBeUndefined()
    expect(await h.driver.noteVerdict('worker', { kind: 'succeeded' })).toBe(false)
    await h.logs.write('worker', 'merger', 'full merger output')
    await h.records.update('merger', (record) => ({ ...record, life: 'ended', exitCode: 0 }))
    await h.records.update('worker', (record) => ({ ...record, scriptRuns: [{ runId: 'merger', phase: 'after', scriptId: 'svn-merge', name: 'merge', title: 'merge', commands: [], startedAt: 1, endedAt: 2, exitCode: 0,
      log: { state: 'saved', bytes: 18, truncated: false }, outcome: 'succeeded' }] }))
    const update = h.records.update.bind(h.records)
    vi.spyOn(h.records, 'update').mockImplementation(async (...args) => {
      const before = h.state().execution?.merger?.checkedAt
      const result = await update(...args)
      if (before === undefined && h.state().execution?.merger?.checkedAt !== undefined) {
        if (change === 'outside edit' || change === 'foreign commit') expect(h.state().wait?.kind).toBe('conflict-person')
        else expect(h.state()).toMatchObject({ step: 'syncing', execution: { checkCursor: 0 } })
      }
      return result
    })
    if (change === 'timeout') {
      await h.records.update('worker', (record) => ({ ...record, worktreeLifecycle: { ...record.worktreeLifecycle!, phase: 'waiting',
        wait: { kind: 'conflict-person', reason: 'The merger made no settlement for twenty minutes', at: Date.now() } } }))
      await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    } else if (change === 'restart') {
      await h.records.update('worker', (record) => ({ ...record, worktreeLifecycle: { ...record.worktreeLifecycle!, execution: { ...record.worktreeLifecycle!.execution!,
        verdict: { kind: 'succeeded' }, merger: { ...record.worktreeLifecycle!.execution!.merger!, endedAt: 2 } } } }))
      await new FinishDriver(h.deps).drive('worker')
    } else {
      expect(await h.driver.noteVerdict('worker', { kind: 'succeeded' })).toBe(true)
      await h.driver.drive('worker')
    }
    expect(h.state().execution?.merger?.checkedAt).toBeDefined()
    expect(h.state().execution?.runId).toBeUndefined()
    expect(h.state().execution?.verdict).toBeUndefined()
    if (change === 'outside edit' || change === 'foreign commit') {
      expect(h.state().wait).toMatchObject({ kind: 'conflict-person', reason: expect.stringContaining(change === 'outside edit' ? 'notes.txt' : 'r3') })
      expect(h.state().review).toBeUndefined()
      await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    }
    expect(h.state().step).toBe('reviewing')
    expect(h.deps.svn.baseAbove).toHaveBeenCalledTimes(1)
    expect(h.events).not.toContain('commit')
    expect(h.failures).toEqual([])
  })

  it.each(['worker settles the last path', 'Check again finds nothing open', 'drive alone'] as const)('stops a live merger with nothing left when the %s, and goes on (008)', async (settler) => {
    const h = await harness()
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    await h.records.put(confirmedMerger('merger', h.root))
    await h.records.update('worker', (record) => ({ ...record, worktreeLifecycle: { ...record.worktreeLifecycle!, phase: 'finishing', step: 'worker-resolving', review: undefined,
      execution: { ...record.worktreeLifecycle!.execution!, runId: 'merger', merger: { runId: 'merger', setAt: 1, startedAt: 1 } },
      syncConflictSet: { readAt: 1, baseRevision: 1, revision: 2, more: 0,
        entries: [{ path: 'a.txt', kind: 'text', shape: 'text-overlap', state: settler === 'drive alone' ? 'settled' : 'agent', options: ['merged'], facts: {} }] } } }))
    h.deps.stopRun = vi.fn(async () => true)
    if (settler === 'worker settles the last path') {
      h.deps.sync.resolve = async () => {
        await h.records.update('worker', (record) => ({ ...record, worktreeLifecycle: { ...record.worktreeLifecycle!, step: 'syncing',
          syncConflictSet: { ...record.worktreeLifecycle!.syncConflictSet!, entries: record.worktreeLifecycle!.syncConflictSet!.entries.map((entry) => ({ ...entry, state: 'settled', by: 'agent', settledWith: 'merged' })) } } }))
        return { ok: true, value: { sessionId: 'worker', path: 'a.txt', state: 'settled', left: 0 } }
      }
      expect(await h.driver.resolveConflict('worker', { path: 'a.txt', option: 'merged', confirm: false, requestedBy: 'cli', by: 'agent' })).toMatchObject({ ok: true })
      await h.driver.settled('worker')
    }
    else if (settler === 'Check again finds nothing open') expect(await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })).toMatchObject({ ok: true })
    else await h.driver.drive('worker')
    expect(h.deps.stopRun).toHaveBeenCalledWith('merger', false)
    expect(h.state().execution?.merger).toMatchObject({ endedAt: expect.any(Number), checkedAt: expect.any(Number) })
    expect(h.state().step).not.toBe('worker-resolving')
    expect(h.state().wait).toBeUndefined()
    expect(h.failures).toEqual([])
  })

  it('leaves a confirmed merger with paths still open running at Check again', async () => {
    const h = await harness()
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    await h.records.put(confirmedMerger('merger', h.root))
    await h.records.update('worker', (record) => ({ ...record, worktreeLifecycle: { ...record.worktreeLifecycle!, phase: 'finishing', step: 'worker-resolving', review: undefined,
      execution: { ...record.worktreeLifecycle!.execution!, runId: 'merger', merger: { runId: 'merger', setAt: 1, startedAt: 1 } },
      syncConflictSet: { readAt: 1, baseRevision: 1, revision: 2, more: 0,
        entries: [{ path: 'a.txt', kind: 'text', shape: 'text-overlap', state: 'agent', options: ['merged'], facts: {} }] } } }))
    h.deps.svn.conflictSet = async () => ({ ok: true, value: { revision: 2, facts: [{ path: 'a.txt', kind: 'text' }], rows: [] } }) as never
    h.deps.stopRun = vi.fn(async () => true)
    expect(await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })).toMatchObject({ ok: true })
    expect(h.deps.stopRun).not.toHaveBeenCalled()
    expect(h.state().syncConflictSet?.entries[0].state).toBe('agent')
    expect(h.state().wait).toBeUndefined()
  })

  it('writes merger-start limit past five minutes without stopping, and stops on Stop merger (D20)', async () => {
    const h = await harness()
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    let now = Date.now()
    h.deps.now = () => now
    await h.records.put({ ...confirmedMerger('merger', h.root), agent: { agentId: 'claude', launchMode: 'new', nativeSessionId: 'merger' } } as SessionRecord)
    await h.records.update('worker', (record) => ({ ...record, worktreeLifecycle: { ...record.worktreeLifecycle!, phase: 'finishing', step: 'worker-resolving', review: undefined,
      execution: { ...record.worktreeLifecycle!.execution!, runId: 'merger', merger: { runId: 'merger', setAt: 1, startedAt: now } },
      syncConflictSet: { readAt: 1, baseRevision: 1, revision: 2, more: 0,
        entries: [{ path: 'a.txt', kind: 'text', shape: 'text-overlap', state: 'agent', options: ['merged'], facts: {} }] } } }))
    h.deps.svn.conflictSet = async () => ({ ok: true, value: { revision: 2, facts: [{ path: 'a.txt', kind: 'text' }], rows: [] } }) as never
    vi.mocked(h.deps.resolver.withMarkers).mockResolvedValue(['a.txt'])
    h.deps.stopRun = vi.fn(async () => true)
    now += 4 * 60_000
    await h.driver.drive('worker')
    expect(h.deps.stopRun).not.toHaveBeenCalled()
    expect(h.state().execution?.limit).toBeUndefined()
    now += 60_000
    await h.driver.drive('worker')
    expect(h.deps.stopRun).not.toHaveBeenCalled()
    expect(h.state().execution?.limit).toMatchObject({ role: 'merger-start', runId: 'merger', reachedAt: now })
    expect(await h.driver.start('worker', { choice: 'commit', requestedBy: 'window', keepWaiting: true })).toMatchObject({ ok: true })
    expect(h.state().execution?.limit).toMatchObject({ role: 'merger-start', keptUntil: now + 5 * 60_000 })
    expect(h.state().execution?.limit?.reachedAt).toBeUndefined()
    now += 5 * 60_000
    await h.driver.drive('worker')
    expect(h.state().execution?.limit?.reachedAt).toBe(now)
    expect(await h.driver.start('worker', { choice: 'commit', requestedBy: 'window', stopStep: 'merger-start' })).toMatchObject({ ok: true })
    expect(h.deps.stopRun).toHaveBeenCalledWith('merger', false)
    expect(h.state().wait).toMatchObject({ kind: 'conflict-person', reason: expect.stringContaining('did not confirm its start within 5 minutes') })
    expect(WorktreeWords.actions(h.state()).map((action) => action.id)).toEqual(expect.arrayContaining(['finish-again', 'resolve-with-agent']))
  })

  it.each([
    ['claude', undefined],
    ['codex', 'provided' as const],
  ] as const)('keeps a handed-off %s merger terminal running past five minutes when its task already confirmed', async (agentId, nativeSessionIdSource) => {
    const h = await harness()
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    let now = Date.now()
    h.deps.now = () => now
    h.deps.taskRunOf = (id) => id === 'merger' ? { life: 'ended', confirmed: true, createdAt: now, endedAt: now + 1 } : null
    await h.records.put({ ...confirmedMerger('merger', h.root),
      agent: { agentId, launchMode: 'resume', nativeSessionId: 'merger', ...(nativeSessionIdSource === undefined ? {} : { nativeSessionIdSource }) } } as SessionRecord)
    await h.records.update('worker', (record) => ({ ...record, worktreeLifecycle: { ...record.worktreeLifecycle!, phase: 'finishing', step: 'worker-resolving', review: undefined,
      execution: { ...record.worktreeLifecycle!.execution!, runId: 'merger', merger: { runId: 'merger', setAt: 1, startedAt: now } },
      syncConflictSet: { readAt: 1, baseRevision: 1, revision: 2, more: 0,
        entries: [{ path: 'a.txt', kind: 'text', shape: 'text-overlap', state: 'agent', options: ['merged'], facts: {} }] } } }))
    h.deps.stopRun = vi.fn(async () => true)
    now += 6 * 60_000
    await h.driver.drive('worker')
    expect(h.deps.stopRun).not.toHaveBeenCalled()
    expect(h.state().execution?.merger?.endedAt).toBeUndefined()
  })

  it('refuses a queued merger conflict_decide inside the lease when the merger ended while waiting', async () => {
    const h = await harness()
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    await h.records.update('worker', (record) => ({ ...record, worktreeLifecycle: { ...record.worktreeLifecycle!, phase: 'finishing', step: 'worker-resolving', review: undefined,
      execution: { ...record.worktreeLifecycle!.execution!, runId: 'merger-1', merger: { runId: 'merger-1', setAt: 1, startedAt: 1 } },
      syncConflictSet: { readAt: 1, baseRevision: 1, revision: 2, more: 0,
        entries: [{ path: 'a.txt', kind: 'text', shape: 'text-overlap', state: 'agent', options: ['merged'], facts: {} }] } } }))
    const syncResolve = vi.fn(async () => ({ ok: true as const, value: { sessionId: 'worker', path: 'a.txt', state: 'settled' as const, left: 0 } }))
    h.deps.sync.resolve = syncResolve

    let queued!: Promise<Awaited<ReturnType<FinishDriver['resolveConflict']>>>
    await h.deps.commands.lease.within(h.root, 'finish', async () => {
      queued = h.deps.commands.lease.outside(() => h.driver.resolveConflict('worker',
        { path: 'a.txt', option: 'merged', confirm: false, requestedBy: 'cli', by: 'merger', mergerRunId: 'merger-1' }))
      await h.records.update('worker', (record) => ({ ...record, worktreeLifecycle: { ...record.worktreeLifecycle!,
        execution: { ...record.worktreeLifecycle!.execution!, runId: undefined, merger: { ...record.worktreeLifecycle!.execution!.merger!, endedAt: 100 } } } }))
    })
    expect(await queued).toEqual({ ok: false, code: 'invalid-spec', detail: 'Task merger-1 is not the live merger of session worker' })
    expect(syncResolve).not.toHaveBeenCalled()

    // Direct SyncStep.resolve also re-checks mergerRunId inside its lease.
    const { SvnConflictFlow } = await import('../conflicts/svnConflictFlow')
    const { SyncStep } = await import('./syncStep')
    const conflicts = new SvnConflictFlow({ svn: h.deps.svn, handover: h.results, briefs: h.deps.resolver.briefs, resolutions: h.deps.resolutions,
      savedDirectoryOf: (id) => h.results.savedDirectoryOf(id), withMarkers: h.deps.resolver.withMarkers, now: h.deps.now })
    const realSync = new SyncStep({ records: h.records, svn: { ...h.deps.svn, unmoved: async () => ({ ok: true, value: false }), mountStates: async () => ({ ok: true, value: new Map() }) },
      commands: h.deps.commands, runner: { run: async () => ({ ok: true, output: '', exitCode: 0, runId: 'sync' }), note: async () => 'note' },
      conflicts, handoffs: h.deps.handoffs, ready: { current: async () => true }, busyReason: () => null, reading: async () => {},
      terminals: { inhibit: async () => ({ release: () => {} }), pendingInput: async () => 0 }, changed: () => {} })
    expect(await realSync.resolve('worker', { path: 'a.txt', option: 'merged', confirm: false, requestedBy: 'cli', by: 'merger', mergerRunId: 'merger-1' }))
      .toEqual({ ok: false, code: 'invalid-spec', detail: 'Task merger-1 is not the live merger of session worker' })
  })

  /** U19: the merger is an agent task; its pointer is written before the start, and its spec carries the merger's limits. */
  it('starts the merger as an agent task with shell deny, writes on its open paths, conflict_decide and its brief readable (U19)', async () => {
    const h = await harness()
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    const now = Date.now()
    h.deps.svn.logOf = async () => ({ ok: true, value: [] })
    h.deps.svn.hashes = async () => ({ ok: true, value: { 'a.txt': 'conflict' } })
    h.deps.svn.conflictSet = async () => ({ ok: true, value: { revision: 2,
      facts: [{ path: 'a.txt', kind: 'text', takesArgument: true, tree: null, sidecars: [], properties: [], content: null }],
      rows: [{ path: 'a.txt', item: 'conflicted', conflict: true, base: 2 }] } })
    vi.mocked(h.deps.resolver.withMarkers).mockResolvedValue(['a.txt'])
    let pointed: string | undefined
    h.deps.startRun = vi.fn(async (_spec: AgentTaskSpec, runId: string) => {
      pointed = h.state().execution?.merger?.runId
      return { ok: true as const, value: { sessionId: runId } }
    })
    await h.records.update('worker', (record) => ({ ...record, worktreeLifecycle: { ...record.worktreeLifecycle!, phase: 'waiting', step: 'worker-resolving', review: undefined,
      wait: { kind: 'conflict-person', reason: 'Choose resolution', at: now },
      syncConflictSet: { readAt: 1, baseRevision: 1, revision: 2, more: 0,
        entries: [{ path: 'a.txt', kind: 'text', shape: 'text-overlap', state: 'person', options: ['merged'], facts: {} }] } } }))
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window', agent: true })
    const [spec, runId] = vi.mocked(h.deps.startRun).mock.calls[0]
    const actionId = h.state().actionId!
    expect(pointed).toBe(runId)
    expect(h.state().execution).toMatchObject({ runId, merger: { runId, startedBy: 'person' } })
    expect(spec).toMatchObject({ kind: 'svn-merger', cwd: h.root, tools: ['conflict_decide'], questions: true, input: 'trusted',
      readableDirs: [dirname(h.logs.mergeBriefPathOf('worker', actionId)), h.results.savedDirectoryOf(actionId)],
      policy: { shell: 'deny', writes: { paths: [resolve(h.root, 'a.txt')] }, approvals: 'ask' }, result: { kind: 'svn-merge-summary' },
      link: { parentSessionId: 'worker', terminal: { permission: 'merger', scriptOf: { sessionId: 'worker', phase: 'after', scriptId: 'svn-merge', name: 'merger' } } } })
    expect(readFileSync(h.logs.mergeBriefPathOf('worker', actionId), 'utf8')).toContain('conflict_decide {"path":"a.txt","option":"merged"')
  })

  /** V27: the four ConflictStep readers take a merger task's state where no record holds its id. */
  it('writes merger-start limit on an unconfirmed merger task past five minutes, refuses Keep while stop fails, and stops on Stop merger (V27, D20)', async () => {
    const h = await harness()
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    let now = Date.now()
    h.deps.now = () => now
    let task = { life: 'live' as 'live' | 'ended', confirmed: false, createdAt: now, endedAt: null as number | null }
    h.deps.taskRunOf = (runId: string) => runId === 'm1' ? task : null
    await h.records.update('worker', (record) => ({ ...record, worktreeLifecycle: { ...record.worktreeLifecycle!, phase: 'finishing', step: 'worker-resolving', review: undefined,
      execution: { ...record.worktreeLifecycle!.execution!, runId: 'm1', merger: { runId: 'm1', setAt: 1, startedAt: now } },
      syncConflictSet: { readAt: 1, baseRevision: 1, revision: 2, more: 0,
        entries: [{ path: 'a.txt', kind: 'text', shape: 'text-overlap', state: 'agent', options: ['merged'], facts: {} }] } } }))
    h.deps.svn.conflictSet = async () => ({ ok: true, value: { revision: 2, facts: [{ path: 'a.txt', kind: 'text' }], rows: [] } }) as never
    vi.mocked(h.deps.resolver.withMarkers).mockResolvedValue(['a.txt'])
    h.deps.stopRun = vi.fn(async () => false)
    expect(await h.driver.start('worker', { choice: 'keep', requestedBy: 'window' }))
      .toMatchObject({ ok: false, code: 'merge-pending', detail: expect.stringContaining('The Host did not stop the Finish run m1') })
    h.deps.stopRun = vi.fn(async () => { task = { ...task, life: 'ended', endedAt: now }; return true })
    now += 4 * 60_000
    await h.driver.drive('worker')
    expect(h.deps.stopRun).not.toHaveBeenCalled()
    now += 60_000
    await h.driver.drive('worker')
    expect(h.deps.stopRun).not.toHaveBeenCalled()
    expect(h.state().execution?.limit).toMatchObject({ role: 'merger-start', runId: 'm1', reachedAt: now })
    expect(await h.driver.start('worker', { choice: 'commit', requestedBy: 'window', stopStep: 'merger-start' })).toMatchObject({ ok: true })
    expect(h.deps.stopRun).toHaveBeenCalledWith('m1', false)
    expect(h.state().wait).toMatchObject({ kind: 'conflict-person', reason: expect.stringContaining('did not confirm its start within 5 minutes') })
    // A task run keeps no script log: its kept attempt names none.
    expect(h.results.list({})[0]?.logs ?? []).toEqual([])
  })

  it('takes the end of a merger task as its end at Check again, with no captured run (V27)', async () => {
    const h = await harness()
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    h.deps.taskRunOf = (runId: string) => runId === 'm1' ? { life: 'ended', confirmed: true, createdAt: 1, endedAt: 7 } : null
    await h.records.update('worker', (record) => ({ ...record, worktreeLifecycle: { ...record.worktreeLifecycle!, phase: 'waiting', step: 'worker-resolving', review: undefined,
      wait: { kind: 'conflict-person', reason: 'Choose resolution', at: 1 },
      execution: { ...record.worktreeLifecycle!.execution!, runId: undefined, merger: { runId: 'm1', setAt: 1, startedAt: 1 } },
      syncConflictSet: { readAt: 1, baseRevision: 1, revision: 2, more: 0, waited: true,
        entries: [{ path: 'a.txt', kind: 'text', shape: 'text-overlap', state: 'agent', options: ['merged'], facts: {} }] } } }))
    h.deps.svn.conflictSet = async () => ({ ok: true, value: { revision: 2, facts: [{ path: 'a.txt', kind: 'text' }], rows: [] } }) as never
    Object.assign(h.deps.svn, { hashes: async (_root: string, paths: string[]) => ({ ok: true, value: Object.fromEntries(paths.map((path) => [path, 'same'])) }),
      baseAbove: async () => ({ ok: true, value: null }) })
    vi.mocked(h.deps.resolver.withMarkers).mockResolvedValue(['a.txt'])
    expect(await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })).toMatchObject({ ok: true })
    expect(h.state().execution?.merger).toMatchObject({ runId: 'm1', endedAt: 7 })
    expect(h.state().wait?.reason).toContain('the merger ended with 1 left')
  })

  /** U20 (D16, V13, V20): an override puts a saved side back before the commit, and cancels a review it changes. */
  describe('merger decision overrides (U20)', () => {
    const occurrenceConst = '6f1c2a40-7d3e-4b8a-9c11-2e5f0a7b9d01'
    async function settledByMerger(step: 'worker-resolving' | 'reviewing' | 'checking', entry: Partial<SvnActionConflictEntry> = {}) {
      const h = await harness()
      await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
      const actionId = h.state().actionId!
      const savedDir = join(h.results.savedDirectoryOf(actionId), 'resolutions', occurrenceConst)
      await mkdir(savedDir, { recursive: true })
      await writeFile(join(savedDir, 'a.txt.mine'), 'session side\n')
      await writeFile(join(savedDir, 'a.txt.r2'), 'incoming side\n')
      await SvnTextResolution.keepSides(savedDir, 'a.txt', { mine: 'a.txt.mine', theirs: 'a.txt.r2' })
      await writeFile(join(h.root, 'a.txt'), 'merged by the merger\n')
      await h.records.update('worker', (record) => ({ ...record, worktreeLifecycle: { ...record.worktreeLifecycle!, phase: step === 'reviewing' ? 'waiting' : 'finishing', step,
        ...step === 'reviewing' ? { wait: { kind: 'waiting-for-review' as const, reason: 'Review the synced changes', at: 1 }, approvedAt: 2,
          review: { version: 1, selection: ['a.txt'], hashes: {}, message: '', source: 'person-local' as const, acknowledged: [], headMovedBy: 0 } } : { wait: undefined },
        execution: { ...record.worktreeLifecycle!.execution!, runId: undefined, merger: { runId: 'm1', setAt: 1, startedAt: 1, endedAt: 3 } },
        syncConflictSet: { readAt: 1, baseRevision: 1, revision: 2, more: 0,
          entries: [{ path: 'a.txt', occurrenceId: occurrenceConst, kind: 'text', shape: 'text-overlap', state: 'settled', by: 'merger', settledWith: 'merged', options: ['merged', 'take-incoming', 'keep-mine'], facts: {}, ...entry }] } } }))
      return h
    }

    it('puts the saved session side of a merger-settled text file back and settles it by the person', async () => {
      const h = await settledByMerger('worker-resolving')
      expect(await h.driver.overrideConflict('worker', { runId: 'm1', path: 'a.txt', side: 'mine' })).toEqual({ ok: true, value: { path: 'a.txt' } })
      expect(readFileSync(join(h.root, 'a.txt'), 'utf8')).toBe('session side\n')
      expect(h.state().syncConflictSet?.entries[0]).toMatchObject({ state: 'settled', by: 'person', settledWith: 'keep-mine' })
      expect(h.deps.commands.accept).toHaveBeenCalledWith(h.root)
    })

    it('cancels the review it changes, so the checks run again before publishing', async () => {
      const h = await settledByMerger('reviewing')
      expect(await h.driver.overrideConflict('worker', { runId: 'm1', path: 'a.txt', side: 'incoming' })).toMatchObject({ ok: true })
      expect(readFileSync(join(h.root, 'a.txt'), 'utf8')).toBe('incoming side\n')
      expect(h.state()).toMatchObject({ phase: 'waiting', step: 'reviewing', wait: { kind: 'review', reason: expect.stringContaining('the review was cancelled') } })
      expect(h.state().review).toBeUndefined()
      expect(h.state().approvedAt).toBeUndefined()
      expect(h.state().preparation).toBeUndefined()
      expect(WorktreeWords.actions(h.state()).find((action) => action.id === 'refresh-preparation')).toMatchObject({ primary: true })
    })

    it('refuses while the checks run, a property decision and a path the person settled', async () => {
      const checking = await settledByMerger('checking')
      expect(await checking.driver.overrideConflict('worker', { runId: 'm1', path: 'a.txt', side: 'mine' }))
        .toMatchObject({ ok: false, code: 'merge-pending', detail: expect.stringContaining('The Finish is checking') })
      const property = await settledByMerger('worker-resolving', { kind: 'property', shape: 'property-value' })
      expect(await property.driver.overrideConflict('worker', { runId: 'm1', path: 'a.txt', side: 'mine' }))
        .toEqual({ ok: false, code: 'invalid-spec', detail: 'property conflicts keep no file side; change a.txt in the terminal' })
      const person = await settledByMerger('worker-resolving', { by: 'person' })
      expect(await person.driver.overrideConflict('worker', { runId: 'm1', path: 'a.txt', side: 'mine' }))
        .toEqual({ ok: false, code: 'invalid-spec', detail: 'a.txt was not settled by the merger' })
      expect(readFileSync(join(person.root, 'a.txt'), 'utf8')).toBe('merged by the merger\n')
      expect(await person.driver.overrideConflict('worker', { runId: 'other', path: 'a.txt', side: 'mine' }))
        .toMatchObject({ ok: false, code: 'invalid-spec', detail: 'This decision belongs to a merger this Finish no longer runs' })
    })

    it('supports a second override (keep-mine then take-incoming) and rolls back the file on a record write fault (WS-CNF-09)', async () => {
      const h = await settledByMerger('reviewing')
      expect(await h.driver.overrideConflict('worker', { runId: 'm1', path: 'a.txt', side: 'mine' })).toEqual({ ok: true, value: { path: 'a.txt' } })
      expect(readFileSync(join(h.root, 'a.txt'), 'utf8')).toBe('session side\n')
      expect(h.state().syncConflictSet?.entries[0]).toMatchObject({ state: 'settled', by: 'person', overriddenFrom: 'merger', settledWith: 'keep-mine' })

      // Second override applies cleanly to the already-overridden decision.
      expect(await h.driver.overrideConflict('worker', { runId: 'm1', path: 'a.txt', side: 'incoming' })).toEqual({ ok: true, value: { path: 'a.txt' } })
      expect(readFileSync(join(h.root, 'a.txt'), 'utf8')).toBe('incoming side\n')
      expect(h.state().syncConflictSet?.entries[0]).toMatchObject({ state: 'settled', by: 'person', overriddenFrom: 'merger', settledWith: 'take-incoming' })

      // Fault between file write and record write rolls back the file so file, record and wait agree.
      const beforeWait = h.state().wait
      h.deps.beforeOverrideRecordWrite = async () => { throw new Error('simulated crash before record write') }
      await expect(h.driver.overrideConflict('worker', { runId: 'm1', path: 'a.txt', side: 'mine' })).rejects.toThrow('simulated crash before record write')
      expect(readFileSync(join(h.root, 'a.txt'), 'utf8')).toBe('incoming side\n')
      expect(h.state().syncConflictSet?.entries[0]).toMatchObject({ state: 'settled', by: 'person', settledWith: 'take-incoming' })
      expect(h.state().wait).toEqual(beforeWait)
    })

    it('allows overriding a worker-settled decision without a merger run (WS-CNF-02-worker)', async () => {
      const h = await settledByMerger('reviewing', { by: 'agent', settledWith: 'take-incoming' })
      await h.records.update('worker', (record) => ({
        ...record,
        worktreeLifecycle: { ...record.worktreeLifecycle!, execution: { ...record.worktreeLifecycle!.execution!, merger: undefined } },
      }))
      expect(await h.driver.overrideConflict('worker', { path: 'a.txt', side: 'mine' })).toEqual({ ok: true, value: { path: 'a.txt' } })
      expect(readFileSync(join(h.root, 'a.txt'), 'utf8')).toBe('session side\n')
      expect(h.state().syncConflictSet?.entries[0]).toMatchObject({ state: 'settled', by: 'person', overriddenFrom: 'agent', settledWith: 'keep-mine' })
    })
  })

  it('answers a failed recheck under a live merger on the press and keeps the drive going', async () => {
    const h = await harness()
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    await h.records.put(confirmedMerger('merger', h.root))
    await h.records.update('worker', (record) => ({ ...record, worktreeLifecycle: { ...record.worktreeLifecycle!, phase: 'finishing', step: 'worker-resolving', review: undefined,
      execution: { ...record.worktreeLifecycle!.execution!, runId: 'merger', merger: { runId: 'merger', setAt: 1, startedAt: Date.now() } },
      syncConflictSet: { readAt: 1, baseRevision: 1, revision: 2, more: 0,
        entries: [{ path: 'a.txt', kind: 'text', shape: 'text-overlap', state: 'agent', options: ['merged'], facts: {} }] } } }))
    h.deps.svn.conflictSet = async () => ({ ok: false, code: 'svn-failed', detail: 'E155004 locked' }) as never
    expect(await h.press('worker', { choice: 'commit', requestedBy: 'window' })).toMatchObject({ ok: false, code: 'svn-failed' })
    expect(h.state()).toMatchObject({ phase: 'finishing', step: 'worker-resolving' })
    expect(h.state().wait).toBeUndefined()
  })

  it('keeps the conflicts with the worker that holds their handoff when the person presses Check again', async () => {
    const h = await harness()
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })
    await h.records.update('worker', (record) => ({ ...record, worktreeLifecycle: { ...record.worktreeLifecycle!, phase: 'finishing', step: 'worker-resolving', review: undefined,
      handoff: { id: 'h1', key: `conflicts:${record.worktreeLifecycle!.actionId}:1`, text: 'settle', at: 1, attempts: 1, state: 'delivered' },
      syncConflictSet: { readAt: 1, baseRevision: 1, revision: 2, more: 0,
        entries: [{ path: 'a.txt', kind: 'text', shape: 'text-overlap', state: 'agent', options: ['merged'], facts: {} }] } } }))
    h.deps.svn.conflictSet = async () => ({ ok: true, value: { revision: 2, facts: [{ path: 'a.txt', kind: 'text' }], rows: [] } }) as never
    vi.mocked(h.deps.resolver.withMarkers).mockResolvedValue(['a.txt'])
    expect(await h.driver.start('worker', { choice: 'commit', requestedBy: 'window' })).toMatchObject({ ok: true })
    expect(h.state().wait).toBeUndefined()
    expect(h.state().syncConflictSet?.entries[0].state).toBe('agent')
    expect(h.deps.startRun).not.toHaveBeenCalled()
  })

  it('finishes a persisted no-window review wait after restart without repeating its notice', async () => {
    const h = await harness()
    await h.driver.start('worker', { choice: 'commit', requestedBy: 'cli' })
    await h.records.update('worker', (record) => ({ ...record, worktreeLifecycle: { ...record.worktreeLifecycle!, phase: 'finishing', wait: undefined,
      execution: { ...record.worktreeLifecycle!.execution!, reviewWaitAt: undefined } } }))
    vi.mocked(h.deps.handoffs.notifyCaller).mockClear()
    expect(WorktreeWords.reviewReady(h.state())).toBe(false)
    const prior = h.state().version
    await new FinishDriver(h.deps).drive('worker')
    expect(h.state()).toMatchObject({ phase: 'waiting', step: 'reviewing', version: prior + 1, wait: { kind: 'waiting-for-review' }, review: { version: prior + 1 } })
    expect(WorktreeWords.reviewReady(h.state())).toBe(true)
    expect(h.state().execution?.reviewWaitAt).toBe(h.state().wait?.at)
    await new FinishDriver(h.deps).drive('worker')
    expect(h.deps.handoffs.notifyCaller).toHaveBeenCalledTimes(1)
    expect(h.events).not.toContain('commit')
  })
})
