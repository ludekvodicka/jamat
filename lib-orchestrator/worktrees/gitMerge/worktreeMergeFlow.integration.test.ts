import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { FileChangesFingerprint } from '../../fileChangesManager/fileChangesFingerprint'
import type { GitResult, WorktreeFacts } from '../../git/git.types'
import { GitInvoker } from '../../git/gitInvoker'
import { GitMergeManager } from '../../git/gitMergeManager'
import { GitWorktreeManager } from '../../git/gitWorktreeManager'
import type { StoreCutWorktrees } from '../../git/storeCutWorktrees'
import type { SessionLife, SessionRecord } from '../../sessionManager/worktreeSessionRecords'
import { SessionRecordsStore } from '../../sessionManager/worktreeSessionRecords'
import { SessionWorkflows } from '../../sessionManager/worktreeSessionRuntime'
import { ScriptLogStore, SessionScriptsManager } from '../../sessionManager/worktreeSessionScripts'
import { WorktreeMergeFlow } from './worktreeMergeFlow'

describe('lib-orchestrator/sessionManager/lifecycle/worktreeMergeFlow', () => {
  const rootConst = 'C:\\Projects\\NodeJs\\AppJamatV3'
  const worktreeConst = `${rootConst}\\.worktrees\\015-wizard`
  const created: string[] = []

  afterEach(() => {
    for (const directory of created.splice(0))
      rmSync(directory, { recursive: true, force: true })
  })

  class FakeStoreCut implements Pick<StoreCutWorktrees, 'recognize' | 'discard'> {
    recognize(): Promise<{ storeDir: string } | null> {
      return Promise.resolve(null)
    }

    discard(_worktree: WorktreeFacts): Promise<GitResult<void>> {
      return Promise.resolve({ ok: true, value: undefined })
    }
  }

  function recordOf(overrides: Partial<SessionRecord> = {}): SessionRecord {
    return {
      sessionId: 's1',
      kind: 'agent',
      title: '015 - wizard',
      createdAt: 0,
      life: 'ended' as SessionLife,
      directory: { mode: 'project', categoryId: 'nodejs', projectPath: rootConst },
      binding: null,
      agent: { agentId: 'claude', launchMode: 'new', nativeSessionId: 'native-1', nativeSessionIdSource: 'claude-statusline' },
      worktree: {
        worktreePath: worktreeConst,
        branch: 'jamat/015-wizard',
        baseCommit: 'abc1234',
        repositoryRoot: rootConst,
      },
      ...overrides,
    }
  }

  it('lands selected real Git commits, preserves unrelated staging, and removes phase logs once the ended session finishes', { timeout: 120_000 }, async () => {
    const root = mkdtempSync(join(tmpdir(), 'pp-u11-git-'))
    created.push(root)
    const repositoryRoot = join(root, 'repo')
    mkdirSync(repositoryRoot)
    const git = new GitInvoker()
    const command = async (cwd: string, args: string[]) => {
      const result = await git.run(cwd, args)
      expect(result.code, result.stderr).toBe(0)
      return result.stdout
    }
    await command(repositoryRoot, ['init', '-b', 'main'])
    for (const [key, value] of [['user.name', 'U11 Test'], ['user.email', 'pp-u11@example.invalid'], ['commit.gpgsign', 'false'], ['core.autocrlf', 'false']])
      await command(repositoryRoot, ['config', key!, value!])
    for (const name of ['old.txt', 'deleted.txt', 'unrelated.txt']) writeFileSync(join(repositoryRoot, name), 'base\n')
    await command(repositoryRoot, ['add', '-A'])
    await command(repositoryRoot, ['commit', '-m', 'base'])
    const worktrees = new GitWorktreeManager(git)
    const made = await worktrees.create(repositoryRoot, 'pp-u11-selection')
    if (!made.ok) throw new Error(made.detail)
    const worktree = made.value
    const path = worktree.worktreePath
    renameSync(join(path, 'old.txt'), join(path, 'renamed[1].txt'))
    unlinkSync(join(path, 'deleted.txt'))
    writeFileSync(join(path, 'added[2].txt'), 'selected addition\n')
    writeFileSync(join(path, 'unrelated.txt'), 'unrelated staged edit\n')
    await command(path, ['add', '--', 'unrelated.txt'])
    const storeFile = join(root, 'records.json')
    const logs = new ScriptLogStore(join(root, 'logs'))
    const options = { snapshotsDirectory: join(root, 'snapshots'), report: () => {}, removeSessionLogs: (id: string) => logs.removeParent(id) }
    const records = await SessionRecordsStore.load(storeFile, options)
    const sessionId = 'pp-u11-20261014-git'
    await records.put({ ...recordOf(), sessionId, worktree })
    const scripts = new SessionScriptsManager({ records, logs, host: {
      runtimeInspect: async () => { throw new Error('Local commands use no Host runtime') },
      runtimeStop: async () => { throw new Error('No Host runtime') },
      runtimeRemove: async () => { throw new Error('No Host runtime') },
    }, now: Date.now, onCollapsed: () => {}, report: () => {} })
    let liveOutputSeen = false
    const flow = new WorktreeMergeFlow({ records, merge: new GitMergeManager(git),
      storeCut: new FakeStoreCut(), scripts, ended: () => {}, report: () => {},
      changed: () => {
        if (records.get(sessionId)?.worktreeMerge?.runs?.some((run) => run.endedAt === undefined)) liveOutputSeen = true
      } })
    const first = { choice: 'commit' as const, requestedBy: 'window' as const,
      selection: ['old.txt', 'renamed[1].txt', 'deleted.txt', 'added[2].txt'].map((name) => join(path, name)),
      message: 'Publish only the approved rename, deletion and addition' }
    expect(await flow.prepare(sessionId, { ...first, reviewed: {} })).toMatchObject({ ok: false, code: 'review-unavailable' })
    Object.assign(first, { reviewed: Object.fromEntries(await Promise.all(first.selection.map(async (file) => [file, await FileChangesFingerprint.of(file)]))) })
    expect(await flow.prepare(sessionId, first)).toMatchObject({ ok: true, value: { ready: true } })
    writeFileSync(join(path, 'added[2].txt'), 'changed after approval\n')
    expect(await flow.finish(sessionId, first)).toMatchObject({ ok: false, code: 'review-unavailable' })
    expect((await command(path, ['log', '-1', '--format=%s'])).trim()).toBe('base')
    writeFileSync(join(path, 'added[2].txt'), 'selected addition\n')
    expect(await flow.prepare(sessionId, first)).toMatchObject({ ok: true, value: { ready: true } })
    expect(await flow.finish(sessionId, first)).toMatchObject({ ok: true })
    expect(await command(path, ['log', '-1', '--format=%s'])).toBe(first.message + '\n')
    expect(await command(path, ['diff', '--cached', '--name-only'])).toBe('unrelated.txt\n')
    expect(await command(path, ['show', 'HEAD:unrelated.txt'])).toBe('base\n')
    expect(records.get(sessionId)?.worktreeMerge?.changes).toBe(true)
    expect(existsSync(path)).toBe(true)
    const second = { choice: 'commit' as const, requestedBy: 'window' as const,
      selection: [join(path, 'unrelated.txt')], message: 'Approve the remaining staged edit' }
    expect(await flow.prepare(sessionId, second)).toMatchObject({ ok: true })
    expect(await flow.finish(sessionId, second)).toMatchObject({ ok: true })
    expect(existsSync(path)).toBe(false)
    expect(readFileSync(join(repositoryRoot, 'renamed[1].txt'), 'utf8')).toBe('base\n')
    expect(readFileSync(join(repositoryRoot, 'added[2].txt'), 'utf8')).toBe('selected addition\n')
    expect(existsSync(join(repositoryRoot, 'deleted.txt'))).toBe(false)
    expect(readFileSync(join(repositoryRoot, 'unrelated.txt'), 'utf8')).toBe('unrelated staged edit\n')
    expect((await command(repositoryRoot, ['log', '--merges', '--format=%s'])).trim()).not.toBe('')
    expect(await command(repositoryRoot, ['branch', '--list', worktree.branch])).toBe('')
    const reloaded = await SessionRecordsStore.load(storeFile, options)
    const finished = reloaded.get(sessionId)
    expect(finished?.worktree).toBeUndefined()
    expect(finished?.worktreeMerge?.revisions?.length).toBe(2)
    expect(finished?.worktreeMerge?.mergedRevision).toBe((await command(repositoryRoot, ['rev-parse', 'HEAD'])).trim())
    expect(SessionWorkflows.sectionsOf(finished!, () => null).at(-1)?.revisions)
      .toContain(finished?.worktreeMerge?.mergedRevision)
    expect(finished?.worktreeMerge?.runs?.map((run) => run.phase))
      .toEqual(['commit', 'commit', 'base-merging', 'main-merging', 'tearing-down'])
    expect(finished?.scriptRuns).toBeUndefined()
    for (const run of finished?.worktreeMerge?.runs ?? [])
      expect(await logs.read(sessionId, run.runId, 262_144)).toBeNull()
    expect(liveOutputSeen).toBe(true)
  })
})
