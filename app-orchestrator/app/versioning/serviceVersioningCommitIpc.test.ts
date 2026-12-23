import { bindService, callerSource, handlers } from '../serviceTransportTestHarness'
import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'

import type { VersioningCommitManager } from './versioningCommitManager'
import { ServiceVersioningCommitIpc } from './serviceVersioningCommitIpc'


describe('app-client-ui/app/versioning/serviceVersioningCommitIpc', () => {
  it.each([[null, {}], [['Q:/scope'], { checkedPaths: ['Q:/scope'] }]] as const)(
    'hands the pane the owned commit list and the rows checked by default (%j)', async (checked, extra) => {
      handlers.clear()
      const sender = Object.assign(new EventEmitter(), { isDestroyed: () => false })
      const snapshot = { snapshotId: 'snapshot' }
      const retained = { ...snapshot, entries: [] }
      const manager = { read: vi.fn(() => ({ sessionId: 'session', source: 'svn', scopeRoot: 'scope' })),
        filesWithCheckedPaths: vi.fn(() => ({ snapshot: retained, checkedPaths: checked })),
        checkedPaths: vi.fn(() => checked) } as unknown as VersioningCommitManager
      const files = { workingTree: vi.fn(async () => ({ ok: true as const, value: snapshot as never })) }
      bindService(new ServiceVersioningCommitIpc(manager, () => 'window', files, vi.fn())).initialize()
      expect(await handlers.get('versioning:commit-files')!({ sender }, 'draft')).toEqual({ ok: true, value: { ok: true, value: retained, ...extra } })
      expect(manager.read).toHaveBeenCalledWith('window', 'draft')
      expect(files.workingTree).toHaveBeenCalledWith('window', 'session', 'svn', 'scope', true, undefined, undefined, undefined)
      expect(manager.filesWithCheckedPaths).toHaveBeenCalledWith('window', 'draft', snapshot)
      expect(manager.checkedPaths).not.toHaveBeenCalled()
    })

  it.each([
    [{ only: [{ path: 'Q:/scope', recursive: false }], rest: true }, ['Q:/scope'], [{ path: 'Q:/scope', recursive: false }], { rest: true }],
    [null, ['Q:/scope', 'Q:/scope/other'], undefined, {}],
  ] as const)('reads the checked part narrowed when the manager names it (%j)', async (narrowed, paths, only, extra) => {
    handlers.clear()
    const sender = Object.assign(new EventEmitter(), { isDestroyed: () => false })
    const snapshot = { snapshotId: 'snapshot' }
    const manager = { read: vi.fn(() => ({ sessionId: 'session', source: 'svn', scopeRoot: 'scope', paths: ['Q:/scope', 'Q:/scope/other'] })),
      narrowedRead: vi.fn(async () => narrowed),
      filesWithCheckedPaths: vi.fn(() => ({ snapshot, checkedPaths: null })) } as unknown as VersioningCommitManager
    const files = { workingTree: vi.fn(async () => ({ ok: true as const, value: snapshot as never })) }
    bindService(new ServiceVersioningCommitIpc(manager, () => 'window', files, vi.fn())).initialize()
    expect(await handlers.get('versioning:commit-files')!({ sender }, 'draft', 'checked')).toEqual({ ok: true, value: { ok: true, value: snapshot, ...extra } })
    expect(manager.narrowedRead).toHaveBeenCalledWith('window', 'draft')
    expect(files.workingTree).toHaveBeenCalledWith('window', 'session', 'svn', 'scope', true, undefined, paths, only)
  })

  it.each([
    ['versioning:commit-edit', { draftId: 'draft', epoch: 'epoch', expectedRevision: -1, message: 'x' }],
    ['versioning:commit-edit', { draftId: 'draft', epoch: 'epoch', expectedRevision: 1, message: 'x', actorId: 'forged' }],
    ['versioning:commit-decide', { draftId: 'draft', epoch: 'epoch', expectedRevision: 1, kind: 'cancel', operationId: 'x'.repeat(257) }],
    ['versioning:commit-decide', { draftId: 'draft', epoch: 'epoch', expectedRevision: 1, kind: 'cancel', operationId: 'id', asWindow: true }],
  ])('rejects malformed %s at the local boundary', async (channel, request) => {
    handlers.clear()
    const sender = Object.assign(new EventEmitter(), { isDestroyed: () => false })
    const manager = { edit: vi.fn(), decide: vi.fn() } as unknown as VersioningCommitManager
    bindService(new ServiceVersioningCommitIpc(manager, () => 'window', { workingTree: vi.fn() }, vi.fn())).initialize()
    expect(await handlers.get(channel as string)!({ sender }, request)).toMatchObject({ ok: false })
    expect(manager.edit).not.toHaveBeenCalled()
    expect(manager.decide).not.toHaveBeenCalled()
  })

  it('registers every channel and preserves owners over reload while releasing a dead window', async () => {
    handlers.clear()
    const sender = Object.assign(new EventEmitter(), { isDestroyed: () => false })
    const revoked: string[] = []
    const attached: string[] = []
    const manager = {
      prepare: async () => ({ ok: true, value: { draftId: 'draft', scopeRoot: 'scope', title: 'Commit' }, messageApplied: false }),
      attach: (id: string, owner: string) => attached.push(`${id}:${owner}`),
      revokeOwner: (owner: string) => revoked.push(owner),
    } as unknown as VersioningCommitManager
    bindService(new ServiceVersioningCommitIpc(manager, (value) => callerSource(value) === sender ? 'window' : null, { workingTree: vi.fn() }, vi.fn())).initialize()
    expect([...handlers.keys()].sort()).toEqual(Object.keys(ServiceVersioningCommitIpc.channelsConst).sort())
    await handlers.get('versioning:commit-open-draft')!({ sender }, 'session', 'svn', null)
    expect(attached).toEqual(['draft:window'])
    sender.emit('did-start-navigation', {}, '', false, true)
    expect(revoked).toEqual([])
    sender.emit('destroyed')
    expect(revoked).toEqual(['window'])
  })
})
