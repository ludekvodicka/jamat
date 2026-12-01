import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { VersioningCommitMessageStore } from './versioningCommitMessageStore'

const roots: string[] = []
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }) })

it('keeps a damaged document under another name and saves again', async () => {
  const root = await mkdtemp(join(tmpdir(), 'jamat-message-store-'))
  roots.push(root)
  const file = join(root, 'commit-messages.json'), report = vi.fn()
  const scope = { sessionId: 'session', vcs: 'svn' as const, scopeRoot: 'C:/repo' }
  await writeFile(file, '{damaged')
  const store = new VersioningCommitMessageStore(file, report)
  expect(await readFile(store.movedAside!, 'utf8')).toBe('{damaged')
  expect(store.save({ ...scope, message: 'kept', editedByPerson: true, proposedByAgent: false })).toBe(true)
  expect(new VersioningCommitMessageStore(file, report).read(scope)).toMatchObject({ message: 'kept' })
  expect(report).toHaveBeenCalledOnce()
})
