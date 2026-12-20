import { describe, expect, it } from 'vitest'
import { VersioningDraftIdentities, type VersioningDraftIdentity } from './versioningDraftIdentity'

describe('VersioningDraftIdentities', () => {
  const base: VersioningDraftIdentity = {
    worktree: '312-fix',
    attempt: 'finish-1',
    base: 2704,
    fingerprint: 'abc123',
    repositories: [
      { mount: '', repository: 'https://svn.example.test/repos/app' },
      { mount: 'shared/lib', repository: 'https://svn.example.test/repos/shared' },
    ],
  }

  it('matches equal identities regardless of repository order, slashes, or trailing URL slashes', () => {
    const reordered: VersioningDraftIdentity = {
      ...base,
      repositories: [
        { mount: 'shared\\lib/', repository: 'https://svn.example.test/repos/shared/' },
        { mount: '', repository: 'https://svn.example.test/repos/app/' },
      ],
    }
    expect(VersioningDraftIdentities.same(base, reordered)).toBe(true)
    expect(VersioningDraftIdentities.same(undefined, base)).toBe(false)
  })

  it('distinguishes changes in worktree, attempt, base, fingerprint, or repository mapping', () => {
    expect(VersioningDraftIdentities.same({ ...base, worktree: '313-other' }, base)).toBe(false)
    expect(VersioningDraftIdentities.same({ ...base, attempt: 'finish-2' }, base)).toBe(false)
    expect(VersioningDraftIdentities.same({ ...base, base: 2705 }, base)).toBe(false)
    expect(VersioningDraftIdentities.same({ ...base, fingerprint: 'def456' }, base)).toBe(false)
    expect(VersioningDraftIdentities.same({
      ...base,
      repositories: [
        { mount: '', repository: 'https://svn.example.test/repos/app' },
        { mount: 'shared/lib', repository: 'https://svn.example.test/repos/other-lib' },
      ],
    }, base)).toBe(false)
  })

  it('resolves repository URL per mount with normalized path matching', () => {
    expect(VersioningDraftIdentities.repositoryFor(base, '')).toBe('https://svn.example.test/repos/app')
    expect(VersioningDraftIdentities.repositoryFor(base, 'SHARED\\lib/')).toBe('https://svn.example.test/repos/shared')
    expect(VersioningDraftIdentities.repositoryFor(base, 'unknown')).toBeUndefined()
    expect(VersioningDraftIdentities.repositoryFor(undefined, '')).toBeUndefined()
  })
})
