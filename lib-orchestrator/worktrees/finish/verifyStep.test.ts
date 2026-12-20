import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { finishTestRecords } from './finishTestRecords'
import { VerifyStep } from './verifyStep'
import type { WorktreeReviewSnapshot } from '../worktreeState'

describe('VerifyStep', () => {
  async function fixture() {
    const h = await finishTestRecords({ step: 'verifying' })
    const root = h.records.get('worker')!.worktree!.worktreePath
    await mkdir(root, { recursive: true })
    const bytes = Buffer.from('line one\r\nline two\r\n')
    await writeFile(join(root, 'a'), bytes)
    let hash = createHash('sha256').update(bytes).update('svn:eol-style=native').digest('hex')
    const review: WorktreeReviewSnapshot = { version: 1, selection: ['a', 'deleted'], hashes: { a: hash, deleted: 'missing' },
      deletions: ['deleted'], message: '[App] Fix', source: 'person-local', acknowledged: [], headMovedBy: 0 }
    const step = new VerifyStep(h.records, { advancePublished: async () => ({ ok: true, value: undefined }), commitHashes: async () => ({ ok: true, value: { a: hash } }),
      publicationHashes: async () => ({ ok: true, value: { a: review.hashes.a } }),
      publicationRows: async () => ({ ok: true, value: { items: [{ path: 'a', item: 'normal', props: 'normal', base: 487, changed: 487 }],
        changed: [{ path: 'a', revision: 487, action: 'R' }, { path: 'deleted', revision: 487, action: 'D' }] } }) })
    return { ...h, root, step, review, hashOf: () => hash, edit: () => { hash = 'post-commit-edit-or-property-change' } }
  }

  it('verifies native CRLF bytes, approved properties, replacement and delete at the publication revision', async () => {
    const h = await fixture()
    expect(await h.step.run('worker', h.root, 487, h.review, 'disposing')).toEqual({ verified: true, differences: [] })
    expect((await h.reload()).get('worker')?.worktreeLifecycle).toMatchObject({ step: 'disposing', verified: [{ revision: 487, paths: ['a', 'deleted'] }] })
  })

  it('keeps post-commit edits and newly recreated deletion content as differences', async () => {
    const h = await fixture()
    h.edit()
    await writeFile(join(h.root, 'deleted'), 'new user data')
    expect(await h.step.run('worker', h.root, 487, h.review, 'disposing')).toEqual({ verified: false, differences: ['a', 'deleted'] })
    expect(h.records.get('worker')?.worktreeLifecycle?.wait).toMatchObject({ kind: 'published-with-differences', reason: expect.stringContaining('r487') })
  })

  it('accepts a deleted child collapsed under a deleted parent directory in svn log', async () => {
    const h = await fixture()
    const review: WorktreeReviewSnapshot = {
      version: 1,
      selection: ['a', 'app/devicesAgent', 'app/devicesAgent/devicesAgentTexts.ts'],
      hashes: { a: h.hashOf(), 'app/devicesAgent': 'missing', 'app/devicesAgent/devicesAgentTexts.ts': 'missing' },
      deletions: ['app/devicesAgent', 'app/devicesAgent/devicesAgentTexts.ts'],
      message: '[App] Move and delete dir', source: 'person-local', acknowledged: [], headMovedBy: 0,
    }
    const step = new VerifyStep(h.records, {
      advancePublished: async () => ({ ok: true, value: undefined }),
      commitHashes: async () => ({ ok: true, value: { a: h.hashOf() } }),
      publicationHashes: async () => ({ ok: true, value: { a: h.hashOf() } }),
      publicationRows: async () => ({ ok: true, value: {
        items: [{ path: 'a', item: 'normal', props: 'normal', base: 487, changed: 487 }],
        changed: [{ path: 'a', revision: 487, action: 'A' }, { path: 'app/devicesAgent', revision: 487, action: 'D' }],
      } }),
    })
    expect(await step.run('worker', h.root, 487, review, 'disposing')).toEqual({ verified: true, differences: [] })
    const modifiedDir = new VerifyStep(h.records, {
      advancePublished: async () => ({ ok: true, value: undefined }),
      commitHashes: async () => ({ ok: true, value: { a: h.hashOf() } }),
      publicationHashes: async () => ({ ok: true, value: { a: h.hashOf() } }),
      publicationRows: async () => ({ ok: true, value: {
        items: [{ path: 'a', item: 'normal', props: 'normal', base: 487, changed: 487 }],
        changed: [{ path: 'a', revision: 487, action: 'A' }, { path: 'app/devicesAgent', revision: 487, action: 'M' }],
      } }),
    })
    expect(await modifiedDir.run('worker', h.root, 487, review, 'disposing'))
      .toEqual({ verified: false, differences: ['app/devicesAgent', 'app/devicesAgent/devicesAgentTexts.ts'] })
  })

  /** UA1-J09-2: the client that published r487 died before it gave its nodes that revision. */
  it('gives the published revision to nodes a killed commit left behind only when their bytes match', async () => {
    const h = await fixture()
    const advancePublished = vi.fn(async () => ({ ok: true as const, value: undefined }))
    const step = new VerifyStep(h.records, { advancePublished, commitHashes: async () => ({ ok: true, value: { a: h.hashOf() } }),
      publicationHashes: async () => ({ ok: true, value: { a: h.review.hashes.a } }),
      publicationRows: async () => ({ ok: true, value: { items: [{ path: 'a', item: 'modified', props: 'normal', base: 486, changed: 486 },
        { path: 'deleted', item: 'deleted', props: 'none', base: 486, changed: 486 }],
        changed: [{ path: 'a', revision: 487, action: 'M' }, { path: 'deleted', revision: 487, action: 'D' }] } }) })
    await step.advance(h.root, 487, h.review)
    expect(advancePublished).toHaveBeenLastCalledWith(h.root, ['a', 'deleted'], 487)
    h.edit()
    await step.advance(h.root, 487, h.review)
    expect(advancePublished).toHaveBeenLastCalledWith(h.root, ['deleted'], 487)
    await h.step.advance(h.root, 487, h.review)
    expect(advancePublished).toHaveBeenCalledTimes(2)
  })

  it('reuses rows returned by advance when nothing is behind and still catches a post-read edit (D2)', async () => {
    const h = await fixture()
    const rows = { items: [{ path: 'a', item: 'normal' as const, props: 'normal' as const, base: 487, changed: 487 }],
      changed: [{ path: 'a', revision: 487, action: 'R' as const }, { path: 'deleted', revision: 487, action: 'D' as const }] }
    const publicationRows = vi.fn(async () => ({ ok: true as const, value: rows }))
    const step = new VerifyStep(h.records, { advancePublished: async () => ({ ok: true, value: undefined }),
      commitHashes: async () => ({ ok: true, value: { a: h.hashOf() } }),
      publicationHashes: async () => ({ ok: true, value: { a: h.review.hashes.a } }), publicationRows })
    const read = await step.advance(h.root, 487, h.review)
    expect(read).toBe(rows)
    expect(await step.run('worker', h.root, 487, h.review, 'disposing', read)).toEqual({ verified: true, differences: [] })
    expect(publicationRows).toHaveBeenCalledTimes(1)
    h.edit()
    expect(await step.run('worker', h.root, 487, h.review, 'disposing', read)).toEqual({ verified: false, differences: ['a'] })
    expect(publicationRows).toHaveBeenCalledTimes(1)
  })

  it('returns null from advance after advancing a node so run reads fresh rows (D2)', async () => {
    const h = await fixture()
    const behind = { items: [{ path: 'a', item: 'modified' as const, props: 'normal' as const, base: 486, changed: 486 },
      { path: 'deleted', item: 'deleted' as const, props: 'none' as const, base: 486, changed: 486 }],
    changed: [{ path: 'a', revision: 487, action: 'M' as const }, { path: 'deleted', revision: 487, action: 'D' as const }] }
    const current = { items: [{ path: 'a', item: 'normal' as const, props: 'normal' as const, base: 487, changed: 487 }],
      changed: [{ path: 'a', revision: 487, action: 'M' as const }, { path: 'deleted', revision: 487, action: 'D' as const }] }
    const publicationRows = vi.fn()
      .mockResolvedValueOnce({ ok: true as const, value: behind })
      .mockResolvedValueOnce({ ok: true as const, value: current })
    const step = new VerifyStep(h.records, { advancePublished: async () => ({ ok: true, value: undefined }),
      commitHashes: async () => ({ ok: true, value: { a: h.hashOf() } }),
      publicationHashes: async () => ({ ok: true, value: { a: h.review.hashes.a } }), publicationRows })
    const read = await step.advance(h.root, 487, h.review)
    expect(read).toBeNull()
    expect(await step.run('worker', h.root, 487, h.review, 'disposing', read)).toEqual({ verified: true, differences: [] })
    expect(publicationRows).toHaveBeenCalledTimes(2)
  })

  it('verifies restored original receipt paths without another commit and rejects mismatched bytes or remapped externals (WS-LND-15, #54)', async () => {
    const h = await fixture()
    await writeFile(join(h.root, 'b.txt'), 'restored\r\n')
    await h.records.update('worker', (record) => ({
      ...record,
      worktreeLifecycle: {
        ...record.worktreeLifecycle!,
        corrective: true,
        verified: [{ root: h.root, revision: 487, repository: 'https://svn.test/app', base: '/trunk', paths: ['a'], at: 1 }],
        publication: {
          revisions: [{ repository: 'https://svn.test/app', revision: 487, label: 'receipt', paths: ['/trunk/a', '/trunk/b.txt'] }],
          verified: [{ repository: 'https://svn.test/app', revision: 487, label: 'receipt', paths: ['/trunk/a'] }],
          proofs: [{ root: h.root, revision: 487, repository: 'https://svn.test/app', base: '/trunk', paths: ['a'], at: 1 }],
          savedActions: ['a1'],
          remaining: [],
        },
      },
    }))
    let localHash = 'pub-b'
    const step = new VerifyStep(h.records, {
      advancePublished: async () => ({ ok: true, value: undefined }),
      commitHashes: async () => ({ ok: true, value: { 'b.txt': localHash } }),
      publicationHashes: async () => ({ ok: true, value: { 'b.txt': 'pub-b' } }),
      publicationRows: async () => ({ ok: true, value: {
        items: [{ path: 'b.txt', item: 'normal', props: 'none', base: 487, changed: 487 }],
        changed: [{ path: 'b.txt', revision: 487, action: 'M' }],
      } }),
    })

    // Mismatched local bytes fail with published-with-differences.
    localHash = 'wrong-bytes'
    expect(await step.verifyRestored('worker', [{ path: h.root, own: '' }], {
      '': { repository: 'https://svn.test/app', base: '/trunk', rootBase: 487, since: 486 },
    })).toEqual({ verified: false, differences: ['b.txt'] })
    expect(h.records.get('worker')?.worktreeLifecycle?.wait?.kind).toBe('published-with-differences')

    // Remapped external repository cannot verify the original receipt.
    localHash = 'pub-b'
    expect(await step.verifyRestored('worker', [{ path: h.root, own: '' }], {
      '': { repository: 'https://svn.test/other', base: '/trunk', rootBase: 487, since: 486 },
    })).toEqual({ verified: false, differences: ['/trunk/b.txt'] })

    // Matching restored bytes verify the original receipt and complete publication proofs.
    expect(await step.verifyRestored('worker', [{ path: h.root, own: '' }], {
      '': { repository: 'https://svn.test/app', base: '/trunk', rootBase: 487, since: 486 },
    })).toEqual({ verified: true, differences: [] })
    const saved = (await h.reload()).get('worker')?.worktreeLifecycle
    expect(saved?.verified?.[0]?.paths).toEqual(['a', 'b.txt'])
    expect(saved?.publication?.verified[0]?.paths).toEqual(['/trunk/a', '/trunk/b.txt'])
  })
})
