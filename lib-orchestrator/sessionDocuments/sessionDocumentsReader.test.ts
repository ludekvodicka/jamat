import { appendFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import type { ProviderSubagentFileRef } from '../projectManager/providerTranscriptView'
import { SessionDocumentsReader, type SessionDocumentsContext } from './sessionDocumentsReader'
import type { SessionDocuments } from './sessionDocumentsApi.types'

describe('lib-orchestrator/sessionDocuments/sessionDocumentsReader', () => {
  let root: string
  let project: string
  let transcript: string
  let subagents: string[]

  const claudeLine = (type: 'user' | 'assistant', at: string, content: unknown, extra: Record<string, unknown> = {}): string =>
    `${JSON.stringify({ type, timestamp: at, message: { content }, ...extra })}\n`
  const tool = (name: string, input: Record<string, unknown>): unknown => [{ type: 'tool_use', id: `t-${name}`, name, input }]
  const file = (relative: string): string => {
    const path = join(project, relative)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, '# x\n')
    return path
  }
  const transcripts = {
    resolve: async () => {
      const stats = statSync(transcript)
      return { agentId: 'claude' as const, nativeSessionId: 'n1', file: transcript, mtimeMs: stats.mtimeMs, size: stats.size }
    },
    subagentFiles: async (): Promise<ProviderSubagentFileRef[]> => subagents.map((path, index) => ({
      agentId: 'claude', subagentId: `a${index}`, file: path, mtimeMs: 0, size: 0, metaFile: null, spawnKey: null, workflowId: null, thread: null,
    })),
  }
  const context = (overrides: Partial<SessionDocumentsContext> = {}): SessionDocumentsContext => ({
    agentId: 'claude', nativeSessionId: 'n1', transcriptCwd: project, cwd: project, projectRoot: project, sessionPlan: null, ...overrides,
  })
  const documents = async (reader: SessionDocumentsReader, overrides?: Partial<SessionDocumentsContext>): Promise<SessionDocuments> => {
    const reading = await reader.read(context(overrides))
    if (reading.kind !== 'ok') throw new Error(reading.reason)
    return reading.documents
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'jamat-session-documents-'))
    project = join(root, 'project')
    transcript = join(root, 'transcript.jsonl')
    subagents = []
    writeFileSync(transcript, '')
  })

  afterEach(() => rmSync(root, { recursive: true, force: true }))

  it('lists written documents by folder time and takes the plan written last as the current plan', async () => {
    const older = file('.aidocs/plans/2026-12-01-a.md')
    const newer = file('.aidocs/plans/2026-12-09-b.md')
    const research = file('.aidocs/research/2026-12-09-001-r.md')
    const architecture = file('docs/architecture/topic.md')
    file('src/code.ts')
    appendFileSync(transcript, claudeLine('user', '2026-12-09T10:00:00Z', 'plan it'))
    appendFileSync(transcript, claudeLine('assistant', '2026-12-09T10:01:00Z', tool('Write', { file_path: older, content: 'x' })))
    appendFileSync(transcript, claudeLine('assistant', '2026-12-09T10:02:00Z', tool('Write', { file_path: research, content: 'x' })))
    appendFileSync(transcript, claudeLine('assistant', '2026-12-09T10:03:00Z', tool('Edit', { file_path: newer, old_string: 'a', new_string: 'b' })))
    appendFileSync(transcript, claudeLine('assistant', '2026-12-09T10:04:00Z', tool('Write', { file_path: architecture, content: 'x' })))
    appendFileSync(transcript, claudeLine('assistant', '2026-12-09T10:05:00Z', tool('Write', { file_path: join(project, 'src/code.ts'), content: 'x' })))

    const found = await documents(new SessionDocumentsReader(transcripts))

    expect(found.plan).toMatchObject({ source: 'written', document: { path: newer, label: '.aidocs/plans/2026-12-09-b.md', folder: 'plans' } })
    expect(found.written.map((document) => [document.label, document.area, document.folder])).toEqual([
      ['docs/architecture/topic.md', 'docs', 'docs/architecture'],
      ['.aidocs/plans/2026-12-09-b.md', 'aidocs', 'plans'],
      ['.aidocs/research/2026-12-09-001-r.md', 'aidocs', 'research'],
      ['.aidocs/plans/2026-12-01-a.md', 'aidocs', 'plans'],
    ])
    expect(found.referenced).toEqual([])
  })

  it('takes a plan the session only read or was told about, but no plan a tool result listed', async () => {
    const named = file('.aidocs/plans/2026-12-08-named.md')
    const read = file('.aidocs/plans/2026-12-09-read.md')
    file('.aidocs/plans/2026-12-10-listed.md')
    appendFileSync(transcript, claudeLine('user', '2026-12-09T10:00:00Z', '/pp:work .aidocs/plans/2026-12-08-named.md <system-reminder>.aidocs/plans/2026-12-10-listed.md</system-reminder>'))
    appendFileSync(transcript, claudeLine('assistant', '2026-12-09T10:01:00Z', tool('Read', { file_path: read })))
    appendFileSync(transcript, claudeLine('user', '2026-12-09T10:02:00Z',
      [{ type: 'tool_result', tool_use_id: 't-Glob', content: '.aidocs/plans/2026-12-10-listed.md' }]))
    appendFileSync(transcript, claudeLine('user', '2026-12-09T10:03:00Z', 'skill text .aidocs/plans/2026-12-10-listed.md', { isMeta: true }))

    const found = await documents(new SessionDocumentsReader(transcripts))

    expect(found.plan).toMatchObject({ source: 'referenced', document: { path: read } })
    expect(found.written).toEqual([])
    expect(found.referenced.map((document) => document.path)).toEqual([read, named])
  })

  it('prefers the plan the session facet names, relative to the project', async () => {
    const written = file('.aidocs/plans/2026-12-09-written.md')
    const facet = file('.aidocs/plans/2026-12-01-facet.md')
    appendFileSync(transcript, claudeLine('assistant', '2026-12-09T10:01:00Z', tool('Write', { file_path: written, content: 'x' })))

    const found = await documents(new SessionDocumentsReader(transcripts), { sessionPlan: '.aidocs/plans/2026-12-01-facet.md' })

    expect(found.plan).toMatchObject({ source: 'session', document: { path: facet, writtenAt: null } })
  })

  it('follows a document archived to .aidocs/completed and drops one that is gone', async () => {
    const plan = file('.aidocs/plans/2026-12-09-a.md')
    const gone = file('.aidocs/ideas/2026-12-09-gone.md')
    appendFileSync(transcript, claudeLine('assistant', '2026-12-09T10:01:00Z', tool('Write', { file_path: plan, content: 'x' })))
    appendFileSync(transcript, claudeLine('assistant', '2026-12-09T10:02:00Z', tool('Write', { file_path: gone, content: 'x' })))
    mkdirSync(join(project, '.aidocs/completed/plans'), { recursive: true })
    renameSync(plan, join(project, '.aidocs/completed/plans/2026-12-09-a.md'))
    rmSync(gone)

    const found = await documents(new SessionDocumentsReader(transcripts))

    expect(found.written.map((document) => [document.label, document.completed])).toEqual([['.aidocs/completed/plans/2026-12-09-a.md', true]])
    expect(found.plan?.document.completed).toBe(true)
  })

  it('reads only what the transcript grew by, and adds sub-agent writes', async () => {
    const first = file('.aidocs/research/first.md')
    const second = file('.aidocs/ideas/second.md')
    const third = file('.aidocs/mockups/third.mdext')
    appendFileSync(transcript, claudeLine('assistant', '2026-12-09T10:01:00Z', tool('Write', { file_path: first, content: 'x' })))
    const reader = new SessionDocumentsReader(transcripts)
    expect((await documents(reader)).written.map((document) => document.path)).toEqual([first])

    appendFileSync(transcript, claudeLine('assistant', '2026-12-09T10:02:00Z', tool('Write', { file_path: second, content: 'x' })).slice(0, 40))
    expect((await documents(reader)).written.map((document) => document.path)).toEqual([first])
    appendFileSync(transcript, claudeLine('assistant', '2026-12-09T10:02:00Z', tool('Write', { file_path: second, content: 'x' })).slice(40))
    const subagent = join(root, 'agent-a0.jsonl')
    writeFileSync(subagent, claudeLine('assistant', '2026-12-09T10:03:00Z', tool('Write', { file_path: third, content: 'x' }), { isSidechain: true }))
    subagents = [subagent]

    expect((await documents(reader)).written.map((document) => document.path)).toEqual([third, second, first])
  })

  it('takes Codex patches, commands and prompts', async () => {
    const plan = file('.aidocs/plans/codex.md')
    const guide = file('.aidocs/test-guides/guide.md')
    writeFileSync(transcript, [
      { timestamp: '2026-12-09T10:00:00Z', type: 'event_msg', payload: { type: 'user_message', message: 'work .aidocs/plans/codex.md' } },
      { timestamp: '2026-12-09T10:01:00Z', type: 'event_msg', payload: { type: 'item_completed', item: { type: 'CommandExecution', command: ['cat', '.aidocs/plans/codex.md'] } } },
      { timestamp: '2026-12-09T10:02:00Z', type: 'event_msg', payload: { type: 'patch_apply_end', success: true, changes: { [guide]: { type: 'add', content: 'x' } } } },
    ].map((line) => JSON.stringify(line)).join('\n') + '\n')

    const found = await documents(new SessionDocumentsReader({ ...transcripts, resolve: async () => ({ ...await transcripts.resolve(), agentId: 'codex' }) }),
      { agentId: 'codex' })

    expect(found.written.map((document) => document.path)).toEqual([guide])
    expect(found.plan).toMatchObject({ source: 'referenced', document: { path: plan } })
  })

  it('answers none without a transcript', async () => {
    const reader = new SessionDocumentsReader({ ...transcripts, resolve: async () => null })
    expect(await reader.read(context())).toEqual({ kind: 'none', reason: 'no transcript for this session' })
  })
})
