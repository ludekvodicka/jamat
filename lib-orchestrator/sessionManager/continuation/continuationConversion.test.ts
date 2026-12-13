import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { SessionRecordsStore } from '../records/sessionRecordsStore'
import type { SessionRecord, SessionRecordContinuation } from '../records/sessionRecord.types'
import { ContinuationConversion } from './continuationConversion'

describe('ContinuationConversion', () => {
  const dirs: string[] = []

  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  async function setup(record: SessionRecord) {
    const root = mkdtempSync(join(tmpdir(), 'jamat-v3-cont-conv-'))
    dirs.push(root)
    const store = await SessionRecordsStore.load(join(root, 'records.json'), { snapshotsDirectory: join(root, 'snaps') })
    expect(await store.put(record)).toBe(true)
    return { root, store }
  }

  function landedRecord(ownerDir: string, mainDir: string, worktreePath: string): SessionRecord {
    return {
      sessionId: 'sess-1',
      kind: 'agent',
      title: 'Work',
      directory: { mode: 'project', projectPath: mainDir, categoryId: 'c1' },
      agent: { agentId: 'claude', launchMode: 'new', nativeSessionId: 'conv-1', nativeSessionIdSource: 'claude-statusline' },
      transcriptCwd: worktreePath,
      ticket: { tickets: [{ tracker: 'svntea-1', project: 'applications/Jamat', ticket: '134' }], stage: 'implement', group: 'g1', plan: null },
      retiredWorktree: {
        worktreePath,
        kind: 'svn',
        revisions: ['r42'],
        removedAt: 1_000,
        ownerDir,
        landed: [{ repository: 'https://svn/repo', revision: 42, label: 'receipt' }],
      },
      worktreeOutcome: { result: 'committed', revisions: ['r42'], main: 'updated', worktree: 'removed', lines: ['Published: r42'], at: 1_000 },
      binding: null,
      life: 'ended',
      createdAt: 100,
      endedAt: 900,
      continuation: {
        actionId: 'act-1',
        revisions: [42],
        worktreePath,
        ownerDir,
        mainDir,
        step: 'converting',
      },
    }
  }

  it('removes worktree and retiredWorktree, keeps directory, ticket, transcriptCwd and worktreeOutcome, and moves step to moving', async () => {
    const root = mkdtempSync(join(tmpdir(), 'jamat-v3-cont-main-'))
    dirs.push(root)
    const ownerDir = join(root, 'owner')
    const subDir = join(ownerDir, 'sub')
    mkdirSync(subDir, { recursive: true })
    const worktreePath = join(root, 'wt')
    const { store } = await setup(landedRecord(ownerDir, subDir, worktreePath))
    const onConverted = vi.fn()
    const conversion = new ContinuationConversion({ records: store, now: () => 5_000, onConverted })

    const res = await conversion.convert('sess-1', store.get('sess-1')!.continuation!)
    expect(res).toEqual({ ok: true, mainDir: subDir, convertedAt: 5_000 })

    const updated = store.get('sess-1')!
    expect(updated.worktree).toBeUndefined()
    expect(updated.retiredWorktree).toBeUndefined()
    expect(updated.worktreeLifecycle).toBeUndefined()
    expect(updated.directory).toEqual({ mode: 'project', projectPath: subDir, categoryId: 'c1' })
    expect(updated.ticket?.tickets[0].ticket).toBe('134')
    expect(updated.transcriptCwd).toBe(worktreePath)
    expect(updated.worktreeOutcome?.result).toBe('committed')
    expect(updated.continuation).toMatchObject({ step: 'moving', mainDir: subDir, convertedAt: 5_000 })
    expect(onConverted).toHaveBeenCalledWith('sess-1', { worktreePath, mainDir: subDir, ownerDir, revisions: [42] })
  })

  it('falls back to the nearest existing ancestor up to ownerDir when cwdSubpath was deleted by the commit', async () => {
    const root = mkdtempSync(join(tmpdir(), 'jamat-v3-cont-fallback-'))
    dirs.push(root)
    const ownerDir = join(root, 'owner')
    mkdirSync(ownerDir, { recursive: true })
    const deletedSub = join(ownerDir, 'removed-dir', 'nested')
    const worktreePath = join(root, 'wt')
    const { store } = await setup(landedRecord(ownerDir, deletedSub, worktreePath))
    const conversion = new ContinuationConversion({ records: store, now: () => 6_000 })

    const res = await conversion.convert('sess-1', store.get('sess-1')!.continuation!)
    expect(res).toEqual({ ok: true, mainDir: ownerDir, convertedAt: 6_000 })
    expect(store.get('sess-1')!.directory).toMatchObject({ mode: 'project', projectPath: ownerDir })
    expect(store.get('sess-1')!.continuation?.mainDir).toBe(ownerDir)
  })

  it('fails with a reason when the owner directory itself does not exist', async () => {
    const missingOwner = join(tmpdir(), 'jamat-v3-definitely-missing-owner-dir-12345')
    const missingSub = join(missingOwner, 'sub')
    const { store } = await setup(landedRecord(missingOwner, missingSub, join(tmpdir(), 'wt')))
    const conversion = new ContinuationConversion({ records: store, now: () => 7_000 })
    const cont: SessionRecordContinuation = store.get('sess-1')!.continuation!

    const res = await conversion.convert('sess-1', cont)
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.reason).toContain(missingOwner)
    expect(store.get('sess-1')!.retiredWorktree).toBeDefined()
  })

  it('preserves catalog projectPath and updates or drops cwd when converting a member worktree session', async () => {
    const root = mkdtempSync(join(tmpdir(), 'jamat-v3-cont-member-'))
    dirs.push(root)
    const ownerDir = join(root, 'Mirabia')
    const memberDir = join(ownerDir, 'SrvMirabiaBackend')
    mkdirSync(memberDir, { recursive: true })
    const worktreePath = join(root, 'wt')
    const memberRecord: SessionRecord = {
      ...landedRecord(ownerDir, memberDir, worktreePath),
      directory: { mode: 'project', categoryId: 'c1', projectPath: ownerDir, cwd: memberDir },
    }
    const { store } = await setup(memberRecord)
    const conversion = new ContinuationConversion({ records: store, now: () => 8_000 })

    expect(await conversion.convert('sess-1', store.get('sess-1')!.continuation!)).toEqual({ ok: true, mainDir: memberDir, convertedAt: 8_000 })
    expect(store.get('sess-1')!.directory).toEqual({ mode: 'project', categoryId: 'c1', projectPath: ownerDir, cwd: memberDir })

    // If the member folder no longer exists, fallback to ownerDir drops cwd while keeping projectPath.
    rmSync(memberDir, { recursive: true, force: true })
    const deletedRecord: SessionRecord = {
      ...landedRecord(ownerDir, memberDir, worktreePath),
      sessionId: 'sess-2',
      directory: { mode: 'project', categoryId: 'c1', projectPath: ownerDir, cwd: memberDir },
    }
    expect(await store.put(deletedRecord)).toBe(true)
    expect(await conversion.convert('sess-2', store.get('sess-2')!.continuation!)).toEqual({ ok: true, mainDir: ownerDir, convertedAt: 8_000 })
    expect(store.get('sess-2')!.directory).toEqual({ mode: 'project', categoryId: 'c1', projectPath: ownerDir })
  })
})
