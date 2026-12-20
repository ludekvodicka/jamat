import { describe, expect, it, vi } from 'vitest'
import type { VersioningCommitManager } from '../versioning/versioningCommitManager'
import type { ReviewInteractionAccess } from '../versioning/reviewInteractionAccess'
import type { FileChangesAccess } from '../fileChanges/fileChangesAccess'
import type { RemoteSessionInteraction } from './remoteSessionViews'
import type { VersioningCommitOpenResult } from '../../../lib-orchestrator/versioning/versioningCommit'
import { RemoteReviewAccess } from './remoteReviewAccess'

describe('source review opening', () => {
  const view: RemoteSessionInteraction = { peerId: 'peer', sessionId: 'source', epoch: 'epoch', viewId: 'view', viewerId: 'window' }
  const result = { ok: true, value: { draftId: 'draft', scopeRoot: 'C:/source', title: 'Commit SVN' }, messageApplied: false } satisfies VersioningCommitOpenResult

  it('coalesces concurrent source review creation and publishes the same review to both viewers', async () => {
    let finish!: (value: VersioningCommitOpenResult) => void
    const pending = new Promise<VersioningCommitOpenResult>((resolve) => { finish = resolve })
    const prepare = vi.fn(() => pending), attach = vi.fn(), publish = vi.fn(async () => {})
    const manager = { prepare, attach } as unknown as VersioningCommitManager
    const access = new RemoteReviewAccess(manager, {} as ReviewInteractionAccess, {} as FileChangesAccess, () => true, () => {}, publish)
    const first = access.request(view, { kind: 'create', vcs: 'svn', openId: 'one' })
    const second = access.request({ ...view, viewId: 'other', viewerId: 'other' }, { kind: 'create', vcs: 'svn', openId: 'two' })
    expect(prepare).toHaveBeenCalledExactlyOnceWith('source', 'svn', null, null, undefined, { fresh: true })
    finish(result)
    await Promise.all([first, second])
    expect(attach).toHaveBeenCalledTimes(2)
    expect(publish).toHaveBeenNthCalledWith(1, 'source', 'svn', result, 'one')
    expect(publish).toHaveBeenNthCalledWith(2, 'source', 'svn', result, 'two')
    expect(attach.mock.calls[0][1]).not.toBe(attach.mock.calls[1][1])
  })

  it('releases a view revoked during preparation while retaining the published source review', async () => {
    let active = true
    const revokeOwner = vi.fn(), attach = vi.fn(), publish = vi.fn(async () => { active = false })
    const manager = { prepare: vi.fn(async () => result), attach, revokeOwner } as unknown as VersioningCommitManager
    const access = new RemoteReviewAccess(manager, {} as ReviewInteractionAccess, {} as FileChangesAccess, () => active, () => {}, publish)
    await expect(access.request(view, { kind: 'create', vcs: 'git', openId: 'one' })).rejects.toThrow('released')
    expect(publish).toHaveBeenCalledOnce()
    expect(revokeOwner).toHaveBeenCalledWith(attach.mock.calls[0][1])
  })
})


it('refuses a source review scope not admitted by the session file owner', async () => {
  const prepare = vi.fn()
  const workingTree = vi.fn(async () => ({ ok: false, code: 'invalid-context', detail: 'Outside source session' }))
  const access = new RemoteReviewAccess({ prepare } as unknown as VersioningCommitManager, {} as ReviewInteractionAccess,
    { workingTree } as unknown as FileChangesAccess, () => true, () => {}, async () => {})
  const page = await access.request({ peerId: 'peer', epoch: 'epoch', viewerId: 'window', viewId: 'view', sessionId: 'source' },
    { kind: 'create', vcs: 'svn', openId: 'one', scopeRoot: 'C:/other' })
  expect(page.ok && JSON.parse(Buffer.from(page.value.base64, 'base64').toString())).toMatchObject({ ok: false, detail: 'Outside source session' })
  expect(prepare).not.toHaveBeenCalled()
})

it('opens a workflow review through openWorkflow with the peer owner attached', async () => {
  const openWorkflow = vi.fn(async () => ({
    ok: true as const,
    value: { draftId: 'wf-draft', scopeRoot: 'C:/source/.worktrees/312', title: 'Commit SVN' },
    messageApplied: false,
  }))
  const access = new RemoteReviewAccess({ openWorkflow } as unknown as VersioningCommitManager, {} as ReviewInteractionAccess,
    {} as FileChangesAccess, () => true, () => {}, async () => {})
  const page = await access.request({ peerId: 'peer', epoch: 'epoch', viewerId: 'window', viewId: 'view', sessionId: 'source' },
    { kind: 'workflow', vcs: 'svn', scopeRoot: 'C:/source/.worktrees/312' })
  expect(openWorkflow).toHaveBeenCalledExactlyOnceWith('source', 'svn', 'C:/source/.worktrees/312', expect.any(String))
  expect(page.ok && JSON.parse(Buffer.from(page.value.base64, 'base64').toString())).toMatchObject({ ok: true, value: { draftId: 'wf-draft' } })
})

it('strips draft identity and stale for peers with commitReceipts but without stateCards, and keeps them when stateCards is granted (V11)', async () => {
  const draft = {
    draftId: 'd1', sessionId: 'source', vcs: 'svn' as const, source: 'svn' as const, scopeRoot: 'C:/wt', scopeTooltip: 'C:/wt',
    message: '[App] Fix', editedByPerson: false, proposedByAgent: true, phase: { kind: 'editing' as const }, revision: 1,
    identity: { worktree: '312', attempt: 'a1', base: 2704, fingerprint: 'fp', repositories: [] },
    stale: true as const,
  }
  const manager = {
    catalog: () => [draft],
    read: () => draft,
    edit: vi.fn(async () => ({ ok: true as const, value: draft })),
  } as unknown as VersioningCommitManager
  const access = new RemoteReviewAccess(manager, {} as ReviewInteractionAccess, {} as FileChangesAccess, () => true, () => {}, async () => {})
  const decode = (page: Awaited<ReturnType<typeof access.request>>) => {
    if (!page.ok) throw new Error(page.error.detail)
    return JSON.parse(Buffer.from(page.value.base64, 'base64').toString('utf8'))
  }

  const legacyView: RemoteSessionInteraction = { peerId: 'peer', epoch: 'epoch', viewerId: 'window', viewId: 'v1', sessionId: 'source', commitReceipts: true }
  const legacyList = decode(await access.request(legacyView, { kind: 'list' }))
  expect('identity' in legacyList[0]).toBe(false)
  expect('stale' in legacyList[0]).toBe(false)
  const legacyRead = decode(await access.request(legacyView, { kind: 'read', reviewId: 'd1' }))
  expect('identity' in legacyRead).toBe(false)
  expect('stale' in legacyRead).toBe(false)
  const legacyEdit = decode(await access.request(legacyView, { kind: 'edit', edit: { draftId: 'd1', epoch: 'epoch', expectedRevision: 1, message: '[App] X' } }))
  expect('identity' in legacyEdit.value).toBe(false)

  const cardsView: RemoteSessionInteraction = { ...legacyView, stateCards: true }
  const cardsRead = decode(await access.request(cardsView, { kind: 'read', reviewId: 'd1' }))
  expect(cardsRead.identity).toEqual(draft.identity)
  expect(cardsRead.stale).toBe(true)
})
