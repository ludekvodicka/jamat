import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { AtomicJsonFile } from '../../shared/atomicJsonFile'
import type { SessionRecord } from './sessionRecord.types'
import { SessionRecordsArchive } from './sessionRecordsArchive'
import { SessionRecordsStore } from './sessionRecordsStore'

describe('lib-orchestrator/sessionManager/records/sessionRecordsArchive', () => {
  const day = 24 * 60 * 60 * 1000
  const now = 100 * day
  const roots: string[] = []

  afterEach(() => {
    vi.restoreAllMocks()
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
  })

  function harness(): { file: string; archiveFile: string; snapshots: string; removedLogs: string[]; load: () => Promise<SessionRecordsStore> } {
    const root = mkdtempSync(join(tmpdir(), 'jamat-v3-records-archive-'))
    roots.push(root)
    const file = join(root, 'session-records.json')
    const snapshots = join(root, 'snapshots')
    const removedLogs: string[] = []
    return {
      file,
      archiveFile: SessionRecordsArchive.fileOf(file),
      snapshots,
      removedLogs,
      load: () => SessionRecordsStore.load(file, { snapshotsDirectory: snapshots, report: () => {},
        removeSessionLogs: async (sessionId) => { removedLogs.push(sessionId) } }),
    }
  }

  function record(sessionId: string, overrides?: Partial<SessionRecord>): SessionRecord {
    return { sessionId, kind: 'shell', title: sessionId, directory: { mode: 'default' }, binding: null,
      life: 'ended', createdAt: 1, endedAt: now - 8 * day, exitCode: 0, ...overrides }
  }

  const ids = (records: readonly SessionRecord[]): string[] => records.map((entry) => entry.sessionId)
  const idsIn = (file: string): string[] => existsSync(file) ? ids(JSON.parse(readFileSync(file, 'utf8')).records) : []
  const worktree = { worktreePath: 'Q:/work', branch: 'https://svn.test/work', baseCommit: 'r1', repositoryRoot: 'Q:/main', kind: 'svn' as const }

  it('names its file beside the records file', () => {
    expect(SessionRecordsArchive.fileOf('C:/state/session-records.json')).toBe('C:/state/session-records-archive.json')
  })

  it('moves only cleanly ended records nothing can still reach, without spending a recovery point', async () => {
    const h = harness()
    const store = await h.load()
    for (const entry of [
      record('clean-old'),
      record('clean-recent', { endedAt: now - 1_000 }),
      record('stopped-asked', { exitCode: 1, stopRequested: true, endedAt: now - 1_000 }),
      record('crashed', { exitCode: 1, endedAt: now - 1_000 }),
      record('host-lost-zero', { exitCode: 0, exitReason: 'host-lost', endedAt: now - 1_000 }),
      record('with-reason', { endedReason: 'Refused', endedAt: now - 1_000 }),
      record('no-end', { endedAt: undefined }),
      record('lost', { life: 'lost' }),
      record('in-worktree', { worktree }),
      record('run-parent'),
      record('run', { life: 'live', endedAt: undefined, scriptOf: { sessionId: 'run-parent', phase: 'inner', scriptId: 'requested', name: 'call' } }),
      record('child-parent'),
      record('child', { life: 'live', endedAt: undefined, parent: { sessionId: 'child-parent', kind: 'worker' } }),
      record('landing'),
    ]) await store.put(entry)
    h.removedLogs.length = 0

    const moved = await store.archiveEnded((entry) => entry.sessionId !== 'landing')

    expect(moved).toBe(3)
    expect(ids(store.archived())).toEqual(['clean-old', 'clean-recent', 'stopped-asked'])
    expect(store.get('clean-old')).toBeNull()
    expect(store.getAny('clean-old')?.sessionId).toBe('clean-old')
    expect(ids(store.list())).not.toContain('clean-old')
    expect(ids(store.list())).toContain('crashed')
    expect(ids(store.list())).toContain('host-lost-zero')
    expect(ids(store.list())).toContain('with-reason')
    expect(ids(store.listAll())).toEqual([...ids(store.list()), 'clean-old', 'clean-recent', 'stopped-asked'])
    expect(idsIn(h.archiveFile)).toEqual(['clean-old', 'clean-recent', 'stopped-asked'])
    expect(idsIn(h.file)).not.toContain('clean-old')
    expect(existsSync(h.snapshots) ? readdirSync(h.snapshots) : []).toHaveLength(0)
    expect(h.removedLogs).toEqual([])
    expect(await store.archiveEnded((entry) => entry.sessionId !== 'landing')).toBe(0)
  })

  it('archives cleanly ended parent and child together in one pass while keeping a parent of a crashed child', async () => {
    const h = harness()
    const store = await h.load()
    for (const entry of [
      record('ended-parent'),
      record('ended-child', { parent: { sessionId: 'ended-parent', kind: 'worker' } }),
      record('pinned-parent'),
      record('crashed-child', { exitCode: 1, parent: { sessionId: 'pinned-parent', kind: 'worker' } }),
    ]) await store.put(entry)

    expect(await store.archiveEnded(() => true)).toBe(2)
    expect(ids(store.archived())).toEqual(['ended-parent', 'ended-child'])
    expect(ids(store.list())).toEqual(['pinned-parent', 'crashed-child'])
    expect(await store.archiveEnded(() => true)).toBe(0)
  })

  it('keeps the active copy of a record a cut-short move left in both files', async () => {
    const h = harness()
    writeFileSync(h.file, JSON.stringify({ schemaVersion: 1, savedAt: 1, records: [record('both', { title: 'active' })] }))
    writeFileSync(h.archiveFile, JSON.stringify({ schemaVersion: 1, savedAt: 1, records: [record('both', { title: 'archived' }), record('only')] }))

    const store = await h.load()

    expect(store.get('both')?.title).toBe('active')
    expect(ids(store.archived())).toEqual(['only'])
    expect(ids(store.listAll())).toEqual(['both', 'only'])
    expect(idsIn(h.archiveFile)).toEqual(['only'])
  })

  it('takes a record back out of the archive when the records write is refused', async () => {
    const h = harness()
    const store = await h.load()
    await store.put(record('old'))
    const original = AtomicJsonFile.writeAsync.bind(AtomicJsonFile)
    vi.spyOn(AtomicJsonFile, 'writeAsync').mockImplementation(async (file, value, options) => {
      if (file === h.file) throw new Error('disk full')
      return original(file, value, options)
    })

    expect(await store.archiveEnded(() => true)).toBe(0)
    expect(store.get('old')?.sessionId).toBe('old')
    expect(store.archived()).toEqual([])
    expect(idsIn(h.archiveFile)).toEqual([])
  })

  it('restores an archived record to the records file and lets the archive go of it, then re-archives once it finishes again', async () => {
    const h = harness()
    const store = await h.load()
    await store.put(record('old', { title: '014 - old work', endedAt: now - 5_000 }))
    await store.archiveEnded(() => true)

    expect(await store.restore('old')).toBe(true)

    expect(store.get('old')?.title).toBe('014 - old work')
    expect(store.archived()).toEqual([])
    expect(idsIn(h.file)).toContain('old')
    expect(idsIn(h.archiveFile)).toEqual([])
    expect(await store.restore('never-archived')).toBe(true)
    // Before a new finish, the restored record stays in the active file.
    expect(await store.archiveEnded(() => true)).toBe(0)
    // Once it finishes cleanly again (newer endedAt), it archives again (V17).
    await store.update('old', (current) => ({ ...current, endedAt: now, completed: true }))
    expect(await store.archiveEnded(() => true)).toBe(1)
    expect(store.get('old')).toBeNull()
    expect(ids(store.archived())).toEqual(['old'])
    const reloaded = await h.load()
    expect(reloaded.get('old')).toBeNull()
    expect(reloaded.getAny('old')?.sessionId).toBe('old')
  })

  it('keeps a record that is restored while an archive pass is queued, in the records file only', async () => {
    const h = harness()
    const store = await h.load()
    await store.put(record('old'))
    await store.archiveEnded(() => true)
    await store.put(record('other'))

    const restoring = store.restore('old')
    const archiving = store.archiveEnded(() => true)
    expect(await restoring).toBe(true)
    expect(await archiving).toBe(1)

    expect(store.get('old')?.sessionId).toBe('old')
    expect(ids(store.archived())).toEqual(['other'])
    expect(idsIn(h.file)).toContain('old')
    expect(idsIn(h.archiveFile)).toEqual(['other'])
  })

  it('answers whether its archive was read', async () => {
    const h = harness()
    expect((await h.load()).archiveRead).toBe(true)
    writeFileSync(h.archiveFile, '{ not json', 'utf8')
    expect((await h.load()).archiveRead).toBe(false)
  })

  it('reads an archive written by this store after a restart', async () => {
    const h = harness()
    const store = await h.load()
    await store.put(record('old'))
    await store.archiveEnded(() => true)

    const reloaded = await h.load()

    expect(reloaded.get('old')).toBeNull()
    expect(reloaded.getAny('old')).toEqual(store.getAny('old'))
    expect(readFileSync(h.archiveFile, 'utf8')).not.toContain('\n')
  })

  describe('retainOnRemove and remove with archiveIds', () => {
    function agentRecord(sessionId: string, overrides?: Partial<SessionRecord>): SessionRecord {
      return record(sessionId, {
        kind: 'agent',
        endedAt: now - 1_000,
        agent: { agentId: 'claude', launchMode: 'new', nativeSessionId: `conv-${sessionId}` },
        ...overrides,
      })
    }

    it('retains ended/lost agent sessions with conversation evidence and rejects shells, runs, unstarted creates, and spawn failures without evidence', () => {
      expect(SessionRecordsArchive.retainOnRemove(agentRecord('clean-ended'))).toBe(true)
      expect(SessionRecordsArchive.retainOnRemove(agentRecord('lost-session', { life: 'lost' }))).toBe(true)
      // Failed switchAccount: endedReason is set, but prior binding / source / input proves the conversation ran.
      expect(SessionRecordsArchive.retainOnRemove(agentRecord('switch-failed-binding', {
        endedReason: 'Switch failed',
        binding: { hostInstanceId: 'h1', generation: 1 },
      }))).toBe(true)
      expect(SessionRecordsArchive.retainOnRemove(agentRecord('switch-failed-source', {
        endedReason: 'Switch failed',
        agent: { agentId: 'claude', launchMode: 'new', nativeSessionId: 'conv-src', nativeSessionIdSource: 'claude-statusline' },
      }))).toBe(true)
      expect(SessionRecordsArchive.retainOnRemove(agentRecord('switch-failed-input', {
        endedReason: 'Switch failed',
        lastUserInputAt: now - 5_000,
      }))).toBe(true)

      // Truly unstarted refused create: endedReason set, no binding, no source, no input.
      expect(SessionRecordsArchive.retainOnRemove(agentRecord('unstarted-refused', {
        endedReason: 'Refused create',
        binding: null,
      }))).toBe(false)
      // V20: spawn-failed with minted id and no source or user input has no evidence.
      expect(SessionRecordsArchive.retainOnRemove(agentRecord('spawn-failed-fresh', {
        exitReason: 'spawn-failed',
        binding: { hostInstanceId: 'h1', generation: 1 },
      }))).toBe(false)
      // V20: spawn-failed on a reopened conversation that already had source or input keeps evidence.
      expect(SessionRecordsArchive.retainOnRemove(agentRecord('spawn-failed-reopen', {
        exitReason: 'spawn-failed',
        lastUserInputAt: now - 5_000,
      }))).toBe(true)

      // Shells, script runs, missing nativeSessionId, and non-terminal worktrees are rejected.
      expect(SessionRecordsArchive.retainOnRemove(record('shell-row'))).toBe(false)
      expect(SessionRecordsArchive.retainOnRemove(agentRecord('script-row', {
        scriptOf: { sessionId: 'parent', phase: 'inner', scriptId: 'requested', name: 'run' },
      }))).toBe(false)
      expect(SessionRecordsArchive.retainOnRemove(agentRecord('no-native', {
        agent: { agentId: 'codex', launchMode: 'new' },
      }))).toBe(false)
      expect(SessionRecordsArchive.retainOnRemove(agentRecord('active-wt', { worktree }))).toBe(false)
    })

    it('archives with pending user input on remove, skips recovery point when all removed ids archive, and clears restored', async () => {
      const h = harness()
      const store = await h.load()
      await store.put(agentRecord('s1', { lastUserInputAt: undefined }))
      store.noteUserInput('s1', now - 500)

      expect(await store.remove(['s1'], { archiveIds: new Set(['s1']) })).toBe(true)

      expect(store.get('s1')).toBeNull()
      expect(store.getAny('s1')?.lastUserInputAt).toBe(now - 500)
      expect(idsIn(h.archiveFile)).toEqual(['s1'])
      expect(idsIn(h.file)).toEqual([])
      expect(existsSync(h.snapshots) ? readdirSync(h.snapshots) : []).toHaveLength(0)

      // Deleting without archiving still takes a recovery point.
      await store.put(agentRecord('s2'))
      expect(await store.remove(['s2'])).toBe(true)
      expect(readdirSync(h.snapshots)).toHaveLength(1)
    })

    it('rolls back archive.drop when the records write fails during remove', async () => {
      const h = harness()
      const store = await h.load()
      await store.put(agentRecord('s1'))
      const original = AtomicJsonFile.writeAsync.bind(AtomicJsonFile)
      vi.spyOn(AtomicJsonFile, 'writeAsync').mockImplementation(async (file, value, options) => {
        if (file === h.file) throw new Error('disk full')
        return original(file, value, options)
      })

      expect(await store.remove(['s1'], { archiveIds: new Set(['s1']) })).toBe(false)

      expect(store.get('s1')?.sessionId).toBe('s1')
      expect(store.archived()).toEqual([])
      expect(idsIn(h.archiveFile)).toEqual([])
    })

    it('still allows active removal when the archive is latched', async () => {
      const h = harness()
      writeFileSync(h.archiveFile, '{ not json', 'utf8')
      const store = await h.load()
      await store.put(agentRecord('s1'))

      expect(await store.remove(['s1'], { archiveIds: new Set(['s1']) })).toBe(true)

      expect(store.get('s1')).toBeNull()
      expect(idsIn(h.file)).toEqual([])
      // Because nothing archived, the deletion spent a recovery point.
      expect(readdirSync(h.snapshots)).toHaveLength(1)
    })
  })
})
