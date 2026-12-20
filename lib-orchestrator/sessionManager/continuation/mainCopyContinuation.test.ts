import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { SessionRecordsStore } from '../records/sessionRecordsStore'
import { SessionRecordsArchive } from '../records/sessionRecordsArchive'
import type { ContinuationStep, SessionRecord } from '../records/sessionRecord.types'
import { ContinuationConversion } from './continuationConversion'
import { MainCopyContinuation, type ContinuationUpdateOutcome } from './mainCopyContinuation'

describe('MainCopyContinuation', () => {
  const dirs: string[] = []

  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  async function setup(step: ContinuationStep = 'awaiting-update') {
    const root = mkdtempSync(join(tmpdir(), 'jamat-v3-cont-driver-'))
    dirs.push(root)
    const ownerDir = join(root, 'owner')
    mkdirSync(ownerDir, { recursive: true })
    const worktreePath = join(root, 'wt')
    const storeFile = join(root, 'records.json')
    const store = await SessionRecordsStore.load(storeFile, { snapshotsDirectory: join(root, 'snaps') })
    const record: SessionRecord = {
      sessionId: 'sess-1',
      kind: 'agent',
      title: 'Work',
      directory: { mode: 'adHoc', path: ownerDir },
      agent: { agentId: 'claude', launchMode: 'new', nativeSessionId: 'conv-1', nativeSessionIdSource: 'claude-statusline' },
      transcriptCwd: worktreePath,
      retiredWorktree: step === 'awaiting-update' || step === 'converting' ? {
        worktreePath,
        kind: 'svn',
        revisions: ['r42'],
        removedAt: 1_000,
        ownerDir,
        landed: [{ repository: 'https://svn/repo', revision: 42, label: 'receipt' }],
      } : undefined,
      binding: null,
      life: 'ended',
      createdAt: 100,
      endedAt: 900,
      continuation: {
        actionId: 'act-1',
        revisions: [42],
        worktreePath,
        ownerDir,
        mainDir: ownerDir,
        step,
      },
    }
    expect(await store.put(record)).toBe(true)
    return { root, ownerDir, worktreePath, storeFile, store }
  }

  it('stays in awaiting-update while the UPDATE is running or waiting for the person, then converts when clean', async () => {
    const { store } = await setup('awaiting-update')
    let outcome: ContinuationUpdateOutcome = { kind: 'running' }
    const driver = new MainCopyContinuation({
      records: store,
      updates: { outcomeOf: async () => outcome },
      conversion: new ContinuationConversion({ records: store, now: () => 2_000 }),
    })

    await driver.advance('sess-1')
    expect(store.get('sess-1')?.continuation?.step).toBe('awaiting-update')

    outcome = { kind: 'waiting-person', reason: 'Resolve conflicts first' }
    await driver.advance('sess-1')
    expect(store.get('sess-1')?.continuation?.step).toBe('awaiting-update')
    expect(store.get('sess-1')?.continuation?.failed).toBeUndefined()

    outcome = { kind: 'clean' }
    await driver.advance('sess-1')
    const after = store.get('sess-1')!
    expect(after.retiredWorktree).toBeUndefined()
    expect(after.worktree).toBeUndefined()
    expect(after.continuation).toMatchObject({ step: 'moving', convertedAt: 2_000 })
  })

  it('records continuation.failed when the UPDATE fails and keeps the session out of the archive', async () => {
    const { store } = await setup('awaiting-update')
    const driver = new MainCopyContinuation({
      records: store,
      updates: { outcomeOf: async () => ({ kind: 'failed', reason: 'svn update failed: E155004' }) },
      conversion: new ContinuationConversion({ records: store }),
    })

    await driver.advance('sess-1')
    const record = store.get('sess-1')!
    expect(record.continuation?.failed).toEqual({ step: 'awaiting-update', reason: 'svn update failed: E155004' })
    expect(SessionRecordsArchive.eligible(record, new Set())).toBe(false)
    expect(MainCopyContinuation.isOpen(record)).toBe(true)
    expect(MainCopyContinuation.isAdvancing(record)).toBe(false)
  })

  it('continues from every stored step across a simulated client restart and delivers once', async () => {
    const { root, storeFile, store } = await setup('awaiting-update')
    const calls: string[] = []

    const makeDriver = (records: SessionRecordsStore, stopAt?: ContinuationStep) => new MainCopyContinuation({
      records,
      updates: { outcomeOf: async () => { calls.push('update'); return { kind: 'clean' } } },
      conversion: new ContinuationConversion({ records, now: () => 3_000 }),
      move: stopAt === 'moving' ? undefined : async () => { calls.push('move'); return { kind: 'unchanged' } },
      resume: stopAt === 'resuming' ? undefined : async () => { calls.push('resume'); return { ok: true } },
      deliver: stopAt === 'delivering' ? undefined : async () => { calls.push('deliver'); return { ok: true } },
    })

    // Stop after converting -> moving
    await makeDriver(store, 'moving').advance('sess-1')
    expect(store.get('sess-1')?.continuation?.step).toBe('moving')

    // Reload from disk -> advance through moving, stop before resuming
    const reloaded1 = await SessionRecordsStore.load(storeFile, { snapshotsDirectory: join(root, 'snaps') })
    expect(reloaded1.get('sess-1')?.continuation?.step).toBe('moving')
    await makeDriver(reloaded1, 'resuming').advance('sess-1')
    expect(reloaded1.get('sess-1')?.continuation?.step).toBe('resuming')

    // Reload again -> advance through resuming and delivering
    const reloaded2 = await SessionRecordsStore.load(storeFile, { snapshotsDirectory: join(root, 'snaps') })
    await makeDriver(reloaded2).advance('sess-1')
    expect(reloaded2.get('sess-1')?.continuation?.delivered).toBe(true)
    expect(calls).toEqual(['update', 'move', 'resume', 'deliver'])

    // Another advance after delivered sends nothing
    const deliverAgain = vi.fn(async () => ({ ok: true as const }))
    await new MainCopyContinuation({
      records: reloaded2,
      updates: { outcomeOf: async () => ({ kind: 'clean' }) },
      conversion: new ContinuationConversion({ records: reloaded2 }),
      deliver: deliverAgain,
    }).advance('sess-1')
    expect(deliverAgain).not.toHaveBeenCalled()
  })

  it('retries from the failed step without redoing earlier steps', async () => {
    const { store } = await setup('resuming')
    let shouldFail = true
    const resume = vi.fn(async () => shouldFail ? { ok: false as const, reason: 'binary missing' } : { ok: true as const })
    const deliver = vi.fn(async () => ({ ok: true as const }))
    const driver = new MainCopyContinuation({
      records: store,
      updates: { outcomeOf: async () => ({ kind: 'clean' }) },
      conversion: new ContinuationConversion({ records: store }),
      move: async () => ({ kind: 'unchanged' }),
      resume,
      deliver,
    })

    await driver.advance('sess-1')
    expect(store.get('sess-1')?.continuation?.failed).toEqual({ step: 'resuming', reason: 'binary missing' })
    expect(deliver).not.toHaveBeenCalled()

    shouldFail = false
    expect(await driver.retry('sess-1')).toEqual({ ok: true })
    expect(store.get('sess-1')?.continuation?.delivered).toBe(true)
    expect(store.get('sess-1')?.continuation?.failed).toBeUndefined()
    expect(resume).toHaveBeenCalledTimes(2)
    expect(deliver).toHaveBeenCalledTimes(1)
  })

  it('marks resuming failed when delivery reports that the resumed process exited before readiness', async () => {
    const { store } = await setup('resuming')
    let exitedOnce = true
    const resume = vi.fn(async () => ({ ok: true as const }))
    const deliver = vi.fn(async () => exitedOnce
      ? { ok: false as const, reason: 'binary crashed on startup', exited: true as const }
      : { ok: true as const })
    const driver = new MainCopyContinuation({
      records: store,
      updates: { outcomeOf: async () => ({ kind: 'clean' }) },
      conversion: new ContinuationConversion({ records: store }),
      move: async () => ({ kind: 'unchanged' }),
      resume,
      deliver,
    })

    await driver.advance('sess-1')
    expect(store.get('sess-1')?.continuation).toMatchObject({
      step: 'resuming',
      failed: { step: 'resuming', reason: 'binary crashed on startup' },
    })

    exitedOnce = false
    expect(await driver.retry('sess-1')).toEqual({ ok: true })
    expect(resume).toHaveBeenCalledTimes(2)
    expect(deliver).toHaveBeenCalledTimes(2)
    expect(store.get('sess-1')?.continuation?.delivered).toBe(true)
  })

  it('stamps failed with fallback linked-session when the conversation mover refuses', async () => {
    const { store } = await setup('moving')
    const resume = vi.fn()
    const driver = new MainCopyContinuation({
      records: store,
      updates: { outcomeOf: async () => ({ kind: 'clean' }) },
      conversion: new ContinuationConversion({ records: store }),
      move: async () => ({ kind: 'refused', reason: 'presence lock held', fallback: 'linked-session' }),
      resume,
    })

    await driver.advance('sess-1')
    expect(resume).not.toHaveBeenCalled()
    expect(store.get('sess-1')?.continuation?.failed).toEqual({
      step: 'moving',
      reason: 'presence lock held',
      fallback: 'linked-session',
    })
  })

  it('offers linked-session fallback when converting fails (WS-RES-21)', async () => {
    const { store } = await setup('converting')
    const driver = new MainCopyContinuation({
      records: store,
      updates: { outcomeOf: async () => ({ kind: 'clean' }) },
      conversion: { convert: async () => ({ ok: false, reason: 'record locked' }) } as unknown as ContinuationConversion,
      move: async () => ({ kind: 'moved', conversationId: 'conv-1' }),
      resume: async () => ({ ok: true }),
      deliver: async () => ({ ok: true }),
    })

    await driver.advance('sess-1')
    expect(store.get('sess-1')?.continuation?.failed).toEqual({
      step: 'converting',
      reason: 'record locked',
      fallback: 'linked-session',
    })
  })

  it('restarts the main-copy update when retrying from awaiting-update (WS-RES-20)', async () => {
    const { store } = await setup('awaiting-update')
    let updateStatus: 'failed' | 'clean' = 'failed'
    const retryUpdate = vi.fn(async () => { updateStatus = 'clean' })
    const driver = new MainCopyContinuation({
      records: store,
      updates: {
        outcomeOf: async () => updateStatus === 'failed'
          ? { kind: 'failed', reason: 'foreign lease holds main copy' }
          : { kind: 'clean' },
        retryUpdate,
      },
      conversion: new ContinuationConversion({ records: store }),
      move: async () => ({ kind: 'moved', conversationId: 'conv-1' }),
      resume: async () => ({ ok: true }),
      deliver: async () => ({ ok: true }),
    })

    await driver.advance('sess-1')
    expect(store.get('sess-1')?.continuation?.failed).toEqual({
      step: 'awaiting-update',
      reason: 'foreign lease holds main copy',
    })

    expect(await driver.retry('sess-1')).toEqual({ ok: true })
    expect(retryUpdate).toHaveBeenCalledWith('sess-1', expect.objectContaining({ step: 'awaiting-update' }))
    expect(store.get('sess-1')?.continuation?.delivered).toBe(true)
  })
})
