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

it('keeps a proposal action checked through a person edit and a restart, and reads it with or without paths', async () => {
  const root = await mkdtemp(join(tmpdir(), 'jamat-message-store-'))
  roots.push(root)
  const file = join(root, 'commit-messages.json'), report = vi.fn()
  const scope = { sessionId: 'session', vcs: 'svn' as const, scopeRoot: 'C:/repo' }
  const action = { id: 'close-1', kind: 'some.kind', title: 'Close #42', payload: { tickets: ['42'] } }
  const store = new VersioningCommitMessageStore(file, report)
  expect(store.setActions('session', 'C:/repo', [{ action, checked: true }])).toBe(false)
  expect(store.save({ ...scope, message: '[repo] Fix', editedByPerson: false, proposedByAgent: true, messageSource: 'agent-proposal' })).toBe(true)
  expect(store.setActions('session', 'C:/repo', [{ action, checked: true }])).toBe(true)
  expect(store.save({ ...scope, message: '[repo] Fix it', editedByPerson: true, proposedByAgent: false, messageSource: 'person-local' })).toBe(true)
  expect(store.actionsOf('session', 'C:/repo')).toEqual([{ action, checked: true }])
  expect(store.setChecked('session', 'C:/repo', 'close-1', false)).toBe(true)
  expect(store.setChecked('session', 'C:/repo', 'other', false)).toBe(false)
  const reopened = new VersioningCommitMessageStore(file, report)
  expect(reopened.actionsOf('session', 'C:/repo')).toEqual([{ action, checked: false }])
  expect(reopened.read(scope)).toMatchObject({ message: '[repo] Fix it', editedByPerson: true })
  expect(reopened.actionsOf('other-session', 'C:/repo')).toEqual([])
  expect(reopened.setActions('session', 'C:/repo', [])).toBe(true)
  expect(new VersioningCommitMessageStore(file, report).actionsOf('session', 'C:/repo')).toEqual([])
  expect(report).not.toHaveBeenCalled()
})

it('drops saved actions that no longer parse and keeps their message', async () => {
  const root = await mkdtemp(join(tmpdir(), 'jamat-message-store-'))
  roots.push(root)
  const file = join(root, 'commit-messages.json'), report = vi.fn()
  const scope = { sessionId: 'session', vcs: 'svn' as const, scopeRoot: 'C:/repo' }
  const store = new VersioningCommitMessageStore(file, report)
  store.save({ ...scope, message: 'kept', editedByPerson: false, proposedByAgent: true, messageSource: 'agent-proposal' })
  store.setActions('session', 'C:/repo', [{ action: { id: 'a', kind: 'k', title: 't', payload: {} }, checked: true }])
  const saved = JSON.parse(await readFile(file, 'utf8')) as { messages: Record<string, { actions: { action: Record<string, unknown> }[] }> }
  for (const entry of Object.values(saved.messages)) delete entry.actions[0].action.payload
  await writeFile(file, JSON.stringify(saved))
  const reopened = new VersioningCommitMessageStore(file, report)
  expect(reopened.read(scope)).toMatchObject({ message: 'kept' })
  expect(reopened.actionsOf('session', 'C:/repo')).toEqual([])
})

it('shows a seeded action in the proposal of the root that holds its directory until a proposal names its kind, and keeps its checkbox', async () => {
  const root = await mkdtemp(join(tmpdir(), 'jamat-message-store-'))
  roots.push(root)
  const file = join(root, 'commit-messages.json'), report = vi.fn()
  const seeded = { id: 'ticket-close', kind: 'ticket.close', title: 'Close #42', payload: { comment: 'Done.' } }
  const store = new VersioningCommitMessageStore(file, report)
  expect(store.seed('session', 'C:/wt/one', [seeded], 1_000)).toBe(true)
  // Without any message the seed is the whole proposal of the worktree root; an external mount below it shows nothing.
  expect(store.actionsOf('session', 'C:/wt/one')).toEqual([{ action: seeded, checked: true }])
  expect(store.actionsOf('session', 'C:/wt/one/shared')).toEqual([])
  expect(store.actionsOf('other', 'C:/wt/one')).toEqual([])
  expect(store.read({ sessionId: 'session', vcs: 'svn', scopeRoot: 'C:/wt/one' })).toBeUndefined()
  expect(store.setChecked('session', 'C:/wt/one', 'ticket-close', false)).toBe(true)
  expect(new VersioningCommitMessageStore(file, report).actionsOf('session', 'C:/wt/one')).toEqual([{ action: seeded, checked: false }])

  // A worker proposal of another kind goes after the seed; one of the seed's kind replaces it in place.
  const scope = { sessionId: 'session', vcs: 'svn' as const, scopeRoot: 'C:/wt/one' }
  const other = { id: 'note-1', kind: 'some.kind', title: 'Note', payload: {} }
  const close = { id: 'close-1', kind: 'ticket.close', title: 'Close #42 with notes', payload: { comment: 'Fixed.' } }
  expect(store.save({ ...scope, message: '[repo] Fix', editedByPerson: false, proposedByAgent: true, messageSource: 'agent-proposal' })).toBe(true)
  expect(store.setActions('session', 'C:/wt/one', [{ action: other, checked: true }])).toBe(true)
  expect(store.actionsOf('session', 'C:/wt/one')).toEqual([{ action: seeded, checked: false }, { action: other, checked: true }])
  expect(store.setActions('session', 'C:/wt/one', [{ action: close, checked: true }])).toBe(true)
  expect(store.actionsOf('session', 'C:/wt/one')).toEqual([{ action: close, checked: true }])

  // Settling the root's actions removes the seed with them.
  expect(store.setActions('session', 'C:/wt/one', [{ action: other, checked: true }])).toBe(true)
  expect(store.clearActions('session', 'C:/wt/one')).toBe(true)
  expect(store.actionsOf('session', 'C:/wt/one')).toEqual([])
  expect(new VersioningCommitMessageStore(file, report).actionsOf('session', 'C:/wt/one')).toEqual([])
})

it('reads a document without seeds, and drops a seed older than 30 days or one that no longer parses', async () => {
  const root = await mkdtemp(join(tmpdir(), 'jamat-message-store-'))
  roots.push(root)
  const file = join(root, 'commit-messages.json'), report = vi.fn()
  const action = { id: 'a', kind: 'some.kind', title: 'A', payload: {} }
  await writeFile(file, JSON.stringify({ version: 1, messages: {}, seeds: {
    old: { directory: 'C:/wt/old', at: 0, actions: [{ action, checked: true }] },
    broken: { directory: 'C:/wt/broken', at: 0, actions: [{ action: { id: 'b' }, checked: true }] } } }))
  const store = new VersioningCommitMessageStore(file, report)
  expect(store.actionsOf('broken', 'C:/wt/broken')).toEqual([])
  expect(store.actionsOf('old', 'C:/wt/old')).toEqual([{ action, checked: true }])
  expect(store.seed('fresh', 'C:/wt/fresh', [action], 31 * 86_400_000)).toBe(true)
  expect(store.actionsOf('old', 'C:/wt/old')).toEqual([])
  expect(store.actionsOf('fresh', 'C:/wt/fresh')).toEqual([{ action, checked: true }])
  expect(report).not.toHaveBeenCalled()
})

it('keeps seeded actions first with a proposed ticket.close in its seed place, and stores a changed choice until the commit', async () => {
  const root = await mkdtemp(join(tmpdir(), 'jamat-message-store-'))
  roots.push(root)
  const file = join(root, 'commit-messages.json'), report = vi.fn()
  const apply = { id: 'apply-items', kind: 'afterCommit.command', title: 'Apply items', payload: { attempt: 'a1', source: 'ticket' } }
  const seededClose = { id: 'ticket-close', kind: 'ticket.close', title: 'Close #42', payload: { comment: 'Done.' } }
  const proposedClose = { id: 'close-1', kind: 'ticket.close', title: 'Close #42 with notes', payload: { comment: 'Fixed.' } }
  const store = new VersioningCommitMessageStore(file, report)
  expect(store.seed('session', 'C:/wt/one', [apply, seededClose], 1_000)).toBe(true)
  expect(store.save({ sessionId: 'session', vcs: 'svn', scopeRoot: 'C:/wt/one', message: '[repo] Fix', editedByPerson: false, proposedByAgent: true,
    messageSource: 'agent-proposal' })).toBe(true)
  expect(store.setActions('session', 'C:/wt/one', [{ action: proposedClose, checked: true }])).toBe(true)
  expect(store.actionsOf('session', 'C:/wt/one').map((entry) => entry.action.id)).toEqual(['apply-items', 'close-1'])
  expect(store.setChoice('session', 'C:/wt/one', 'apply-items', 'U1', false)).toBe(true)
  expect(store.setChoice('session', 'C:/wt/one', 'missing', 'U1', false)).toBe(false)
  expect(new VersioningCommitMessageStore(file, report).actionsOf('session', 'C:/wt/one')[0]).toEqual({ action: apply, checked: true, choices: { U1: false } })
})
