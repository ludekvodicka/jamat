import { expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FileViewer } from '../../../lib-orchestrator/fileViewer/fileViewer'
import { FileViewerLimits } from '../../../lib-orchestrator/fileViewer/fileViewerLimits'
import { RemoteFileResults } from '../../../lib-orchestrator/clientApi/remoteFileResults'
import type { RemoteControlAuditEntry } from '../../../lib-orchestrator/remoteControl/remoteControlAuditRows'
import { FileViewerAccess } from '../fileViewer/fileViewerAccess'
import { RemoteContentPages } from './remoteContentPages'
import { RemoteSessionSchemas } from '../../../lib-orchestrator/remoteControl/remoteSessionSchemas'
import { RemoteSessionViews } from './remoteSessionViews'
import { RemoteContentAccess } from './remoteContentAccess'

const view = { peerId: 'peer', viewId: 'view', viewerId: 'viewer', epoch: 'epoch', sessionId: 'session' }

it('binds source access and release to the complete authenticated view identity', async () => {
  const restore = vi.fn<FileViewerAccess['restore']>(async () => ({ ok: false, code: 'not-found', detail: 'fixture' }))
  const revokeOwner = vi.fn()
  const access = new RemoteContentAccess({ restore, containsWorkingTree: async () => false } as unknown as FileViewerAccess,
    { revokeOwner } as unknown as FileViewer)
  expect(await access.restore(view, { kind: 'workspace', sessionId: 'foreign', path: 'x' }, false)).toMatchObject({ code: 'invalid-source' })
  expect(restore).not.toHaveBeenCalled()
  await access.restore(view, { kind: 'workspace', sessionId: 'session', path: 'x' }, false)
  expect(restore.mock.calls[0]?.[0]).toBe(RemoteContentAccess.owner(view))
  for (const field of ['peerId', 'viewId', 'viewerId', 'epoch', 'sessionId'])
    expect(RemoteContentAccess.owner({ ...view, [field]: 'foreign' })).not.toBe(RemoteContentAccess.owner(view))
  access.release(view)
  expect(revokeOwner).toHaveBeenCalledWith(RemoteContentAccess.owner(view))
})

it('requires a source-admitted proof before restoring a foreign commit scope', async () => {
  const restore = vi.fn<FileViewerAccess['restore']>(async () => ({ ok: false, code: 'not-found', detail: 'fixture' }))
  const access = new RemoteContentAccess({ restore, containsWorkingTree: async () => false } as unknown as FileViewerAccess,
    { revokeOwner: vi.fn() } as unknown as FileViewer)
  const source = { kind: 'workspace' as const, sessionId: 'session', path: 'other/a', workingTree: { scopeRoot: 'other', source: 'svn' as const } }
  expect(await access.restore(view, source, true)).toMatchObject({ code: 'invalid-source' })
  access.admitSource(view, source)
  await access.restore(view, source, true)
  expect(restore).toHaveBeenCalledTimes(1)
  expect(await access.restore({ ...view, viewId: 'other' }, source, true)).toMatchObject({ code: 'invalid-source' })
})

it('reads source bytes at the granted version and refuses foreign, stale and invalid ranges', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'remote-content-')))
  try {
    await writeFile(join(root, 'source.txt'), 'source only 🐱')
    const viewer = new FileViewer()
    const owner = new FileViewerAccess({ viewer, sessions: { workingContext: async () => ({ ok: true, value: { cwd: root } }) } as never,
      restoreExternal: vi.fn(), restoreDetected: vi.fn(), allowsDetected: () => false, restoreWorkingTree: vi.fn() })
    const access = new RemoteContentAccess(owner, viewer)
    const opened = await access.restore(view, { kind: 'workspace', sessionId: 'session', path: 'source.txt' }, false)
    if (!opened.ok) throw new Error('No document')
    const request = { kind: 'bytes' as const, documentId: opened.value.documentId, version: opened.value.contentVersion!, offset: 0, length: 64 }
    const read = await access.request(view, request)
    if (!read.ok) throw new Error('No bytes')
    const value = JSON.parse(Buffer.from(read.value.base64, 'base64').toString())
    expect(Buffer.from(value.value.base64, 'base64').toString()).toBe('source only 🐱')
    const foreign = await access.request({ ...view, viewId: 'foreign' }, request)
    expect(foreign.ok && JSON.parse(Buffer.from(foreign.value.base64, 'base64').toString())).toMatchObject({ code: 'wrong-owner' })
    await writeFile(join(root, 'source.txt'), 'changed')
    const changed = await access.request(view, request)
    expect(changed.ok && JSON.parse(Buffer.from(changed.value.base64, 'base64').toString())).toMatchObject({ code: 'document-changed' })
    const wireView = { viewId: view.viewId, viewerId: view.viewerId, epoch: view.epoch, sessionId: view.sessionId }
    expect(RemoteSessionSchemas.viewRequest({ ...wireView, requestId: 'id', operation: 'files.request', body: request })).not.toBeNull()
    for (const invalid of [{ offset: -1 }, { length: 65537 }, { length: 0 }])
      expect(RemoteSessionSchemas.viewRequest({ ...wireView, requestId: 'id', operation: 'files.request', body: { ...request, ...invalid } })).toBeNull()
  } finally { await rm(root, { recursive: true, force: true }) }
})

it('serves the text of a diagram SVG beside the document and refuses one outside its grant', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'remote-content-')))
  try {
    const drawing = '<svg xmlns="http://www.w3.org/2000/svg"><g data-node="a"/></svg>'
    await mkdir(join(root, 'notes.diagrams'))
    await writeFile(join(root, 'notes.diagrams', '01-project.svg'), drawing)
    await writeFile(join(root, 'notes.md'), '# notes')
    const viewer = new FileViewer()
    const owner = new FileViewerAccess({ viewer, sessions: { workingContext: async () => ({ ok: true, value: { cwd: root } }) } as never,
      restoreExternal: vi.fn(), restoreDetected: vi.fn(), allowsDetected: () => false, restoreWorkingTree: vi.fn() })
    const access = new RemoteContentAccess(owner, viewer)
    const opened = await access.restore(view, { kind: 'workspace', sessionId: 'session', path: 'notes.md' }, false)
    if (!opened.ok) throw new Error('No document')
    const answer = async (reference: string) => {
      const read = await access.request(view, { kind: 'relative-text', documentId: opened.value.documentId, reference })
      if (!read.ok) throw new Error('No page')
      return JSON.parse(Buffer.from(read.value.base64, 'base64').toString())
    }
    expect(await answer('notes.diagrams/01-project.svg')).toEqual({ ok: true, value: { text: drawing } })
    expect(await answer(join(root, 'notes.diagrams', '01-project.svg'))).toMatchObject({ ok: false, code: 'invalid-reference' })
    expect(await answer('notes.md')).toMatchObject({ ok: false, code: 'not-file' })
    const wireView = { viewId: view.viewId, viewerId: view.viewerId, epoch: view.epoch, sessionId: view.sessionId }
    expect(RemoteSessionSchemas.viewRequest({ ...wireView, requestId: 'id', operation: 'files.request',
      body: { kind: 'relative-text', documentId: opened.value.documentId, reference: 'notes.diagrams/01-project.svg' } })).not.toBeNull()
  } finally { await rm(root, { recursive: true, force: true }) }
})

it('pages Unicode metadata within byte limits and refuses foreign, stale or released cursors', () => {
  const pages = new RemoteContentPages()
  const original = { entries: Array.from({ length: 4000 }, () => '🐱'.repeat(30)) }
  const first = pages.put('owner', original)
  if (!first.ok) throw new Error('No page')
  expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThan(256 * 1024)
  const cursor = { transferId: first.value.transferId, version: first.value.version, offset: 65536 }
  expect(pages.read('foreign', cursor)).toMatchObject({ ok: false })
  expect(pages.read('owner', { ...cursor, version: 'stale' })).toMatchObject({ ok: false })
  const parts = [Buffer.from(first.value.base64, 'base64')]
  let offset = parts[0]!.length
  while (offset < first.value.totalBytes) {
    const next = pages.read('owner', { ...cursor, offset })
    if (!next.ok) throw new Error('Missing page')
    expect(Buffer.byteLength(JSON.stringify(next))).toBeLessThan(256 * 1024)
    const part = Buffer.from(next.value.base64, 'base64')
    parts.push(part); offset += part.length
  }
  expect(JSON.parse(Buffer.concat(parts).toString())).toEqual(original)
  const pending = pages.put('owner', original)
  if (!pending.ok) throw new Error('No pending page')
  pages.release('owner')
  expect(pages.read('owner', { ...pending.value, offset: 65536 })).toMatchObject({ ok: false })
})

it('reopens source conflict files and merger briefs after view replacement without terminal detection grants', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'remote-conflicts-')))
  try {
    const path = join(root, 'conflicted.txt'), brief = join(root, 'brief.md')
    await writeFile(path, 'source conflict'); await writeFile(brief, '# Source merger brief')
    const viewer = new FileViewer()
    const action = { mergeBrief: brief, conflicts: { entries: [{ path: 'conflicted.txt' }] } }
    let contextAvailable = true
    const sessions = { snapshot: () => ({ sessions: [{ sessionId: 'session', svnAction: action }] }),
      workingContext: async () => contextAvailable
        ? { ok: true, value: { cwd: root, worktree: { worktreePath: root } } }
        : { ok: false, detail: 'Source worktree removed' } }
    const restoreDetected = vi.fn(async () => ({ ok: false as const, code: 'not-found' as const, detail: 'No terminal detection' }))
    const access = new RemoteContentAccess(new FileViewerAccess({ viewer, sessions: sessions as never,
      restoreExternal: vi.fn(), restoreDetected, allowsDetected: () => false, restoreWorkingTree: vi.fn() }), viewer, undefined, sessions as never)
    for (const request of [{ kind: 'conflict' as const, path: 'conflicted.txt' }, { kind: 'merge-brief' as const }]) {
      const page = await access.request(view, request)
      if (!page.ok) throw new Error(page.error.detail)
      const opened = JSON.parse(Buffer.from(page.value.base64, 'base64').toString())
      expect(opened.ok).toBe(true)
      access.release(view)
      const reopened = await access.restore({ ...view, viewId: 'replacement' }, opened.value.source, false)
      expect(reopened.ok).toBe(true)
      expect(await access.restore({ ...view, sessionId: 'other' }, opened.value.source, false)).toMatchObject({ code: 'invalid-source' })
    }
    expect(restoreDetected).not.toHaveBeenCalled()
    action.conflicts.entries = []
    contextAvailable = false
    expect(await access.restore(view, { kind: 'detected', sessionId: 'session', path }, false)).toMatchObject({ ok: false })
    const outside = await access.request(view, { kind: 'conflict', path: '../outside.txt' })
    expect(outside.ok && JSON.parse(Buffer.from(outside.value.base64, 'base64').toString())).toMatchObject({ ok: false })
  } finally { await rm(root, { recursive: true, force: true }) }
})

it('saves granted remote documents, audits with proven path, enforces size cap and validates all result codes', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'remote-save-')))
  try {
    const filePath = join(root, 'note.md')
    await writeFile(filePath, 'hello\n')
    const viewer = new FileViewer()
    const owner = new FileViewerAccess({ viewer, sessions: { workingContext: async () => ({ ok: true, value: { cwd: root } }) } as never,
      restoreExternal: vi.fn(), restoreDetected: vi.fn(), allowsDetected: () => false, restoreWorkingTree: vi.fn() })
    const audited: RemoteControlAuditEntry[] = []
    const access = new RemoteContentAccess(owner, viewer, undefined, undefined, { append: (entry) => audited.push(entry) })
    const opened = await access.restore(view, { kind: 'workspace', sessionId: 'session', path: 'note.md' }, false)
    if (!opened.ok) throw new Error('No document')
    const decode = async (targetView: typeof view, req: { kind: 'save'; documentId: string; baseVersion: string; text: string }) => {
      const page = await access.request(targetView, req)
      if (!page.ok) throw new Error(page.error.detail)
      const parsed = JSON.parse(Buffer.from(page.value.base64, 'base64').toString())
      expect(RemoteFileResults.valid(req, parsed)).toBe(true)
      return parsed
    }

    // Foreign view/epoch is refused with wrong-owner and writes nothing.
    const wrongOwner = await decode({ ...view, viewId: 'foreign' }, { kind: 'save', documentId: opened.value.documentId, baseVersion: opened.value.contentVersion!, text: 'hijack' })
    expect(wrongOwner).toMatchObject({ ok: false, code: 'wrong-owner' })
    const wrongEpoch = await decode({ ...view, epoch: 'other-epoch' }, { kind: 'save', documentId: opened.value.documentId, baseVersion: opened.value.contentVersion!, text: 'hijack' })
    expect(wrongEpoch).toMatchObject({ ok: false, code: 'wrong-owner' })
    expect(await readFile(filePath, 'utf8')).toBe('hello\n')

    // Missing/expired documentId returns document-expired and passes RemoteFileResults.valid.
    const expired = await decode(view, { kind: 'save', documentId: 'missing-doc', baseVersion: opened.value.contentVersion!, text: 'x' })
    expect(expired).toMatchObject({ ok: false, code: 'document-expired' })

    // Oversized text (> remoteSaveBytes JSON UTF-8) is refused with too-large and writes nothing.
    const tooLarge = await decode(view, { kind: 'save', documentId: opened.value.documentId, baseVersion: opened.value.contentVersion!, text: 'x'.repeat(FileViewerLimits.remoteSaveBytes) })
    expect(tooLarge).toMatchObject({ ok: false, code: 'too-large' })
    expect(await readFile(filePath, 'utf8')).toBe('hello\n')

    // Valid save writes file and appends one audit entry naming peer, session and proven path.
    audited.length = 0
    const saved = await decode(view, { kind: 'save', documentId: opened.value.documentId, baseVersion: opened.value.contentVersion!, text: 'saved remotely\n' })
    expect(saved).toMatchObject({ ok: true, value: { size: Buffer.byteLength('saved remotely\n') } })
    expect(await readFile(filePath, 'utf8')).toBe('saved remotely\n')
    expect(audited).toHaveLength(1)
    expect(audited[0]).toMatchObject({
      transport: 'peer-control',
      callerId: view.peerId,
      callerKind: 'remote-peer',
      operation: 'files.save',
      ok: true,
      target: { peerId: view.peerId, sessionId: view.sessionId, path: filePath, size: Buffer.byteLength('saved remotely\n') },
    })

    // Stale baseVersion returns conflict with currentVersion and writes nothing.
    const conflict = await decode(view, { kind: 'save', documentId: opened.value.documentId, baseVersion: opened.value.contentVersion!, text: 'stale edit' })
    expect(conflict).toMatchObject({ ok: false, code: 'conflict', currentVersion: saved.value.contentVersion })
    expect(await readFile(filePath, 'utf8')).toBe('saved remotely\n')

    // Capability and view authority gating through RemoteSessionViews.
    const views = new RemoteSessionViews({
      exists: () => true,
      press: async () => ({ ok: true, value: null }),
      read: async (activeView, req) => req.operation === 'files.request' ? access.request(activeView, req.body) : { ok: false, error: { code: 'invalid-request', detail: 'unexpected' } },
      release: (activeView) => access.release(activeView),
    })
    const peerBase = {
      connectionId: 'epoch-2',
      remoteIdentity: {
        remoteComputerId: 'c1', remoteEndpointId: 'e1', configIdentity: 'cfg', runtimeChannel: 'development' as const,
        displayName: 'Peer', signing: { algorithm: 'ed25519' as const, publicKey: 'k', fingerprint: 'f' },
      },
    }
    const peerWithoutEdit = { ...peerBase, capabilities: ['session-workspace.views', 'session-workspace.files'] as const }
    const openedView = await views.request(peerWithoutEdit, { requestId: 'r1', epoch: 'epoch-2', operation: 'views.open', body: { sessionId: 'session', viewerId: 'v1' } })
    if (!openedView.ok || openedView.value === null || !('viewId' in openedView.value)) throw new Error('View failed')
    const refusedCap = await views.request(peerWithoutEdit, {
      requestId: 'r2', epoch: 'epoch-2', sessionId: 'session', viewerId: 'v1', viewId: openedView.value.viewId,
      operation: 'files.request', body: { kind: 'save', documentId: opened.value.documentId, baseVersion: saved.value.contentVersion, text: 'no-cap' },
    })
    expect(refusedCap).toEqual({ ok: false, error: { code: 'forbidden', detail: 'Editing source files is unsupported' } })
    const peerWithEdit = { ...peerBase, capabilities: ['session-workspace.views', 'session-workspace.files', 'session-workspace.edit'] as const }
    const refusedView = await views.request(peerWithEdit, {
      requestId: 'r3', epoch: 'epoch-2', sessionId: 'session', viewerId: 'v1', viewId: 'wrong-view',
      operation: 'files.request', body: { kind: 'save', documentId: opened.value.documentId, baseVersion: saved.value.contentVersion, text: 'wrong-view' },
    })
    expect(refusedView).toEqual({ ok: false, error: { code: 'forbidden', detail: 'Session view is not owned by this viewer' } })
    expect(await readFile(filePath, 'utf8')).toBe('saved remotely\n')
  } finally { await rm(root, { recursive: true, force: true }) }
})
