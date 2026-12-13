import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import type { ProviderSubagentFileRef, ProviderTranscriptRef } from '../projectManager/providerTranscriptView'
import { ClaudeSubagentFixtures } from './claude/fixtures/claudeSubagentFixtures'
import { SessionTasks } from './sessionTasks'
import type { SessionShellRow, SessionSubagentRow, SessionTaskAgentId, SessionTaskParentState } from './sessionTasksApi.types'

describe('lib-orchestrator/sessionTasks/sessionTasks', () => {
  const dirs: string[] = []
  const parentConst: SessionTaskParentState = { live: true, busy: true, now: Date.parse('2026-12-09T12:00:00Z') }
  const zeroWorkConst = { agents: 0, agentShells: 0, servers: 0, awaitedCommands: 0, commands: 0 }

  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  function tempFile(name: string, content: string): string {
    const dir = mkdtempSync(join(tmpdir(), 'jamat-session-tasks-'))
    dirs.push(dir)
    const file = join(dir, name)
    writeFileSync(file, content, 'utf8')
    return file
  }

  function transcriptRef(agentId: SessionTaskAgentId, nativeSessionId: string, file: string): ProviderTranscriptRef {
    const stats = statSync(file)
    return { agentId, nativeSessionId, file, mtimeMs: stats.mtimeMs, size: stats.size }
  }

  function subagentRef(
    agentId: SessionTaskAgentId,
    subagentId: string,
    file: string,
    extra: Partial<ProviderSubagentFileRef> = {},
  ): ProviderSubagentFileRef {
    const stats = statSync(file)
    return {
      agentId,
      subagentId,
      file,
      mtimeMs: stats.mtimeMs,
      size: stats.size,
      metaFile: null,
      spawnKey: null,
      workflowId: null,
      thread: null,
      ...extra,
    }
  }

  const shell = (shellId: string, fields: Partial<SessionShellRow> = {}): SessionShellRow => ({
    kind: 'shell', shellId, command: 'x', description: null, state: 'running', startedAt: 1, endedAt: null, ...fields,
  })
  const subagent = (subagentId: string, fields: Partial<SessionSubagentRow> = {}): SessionSubagentRow => ({
    kind: 'subagent', subagentId, agentType: 'Explore', description: 'd', depth: 1, parentSubagentId: null,
    state: 'running', startedAt: 1, endedAt: null, model: null, step: null, ...fields,
  })

  it('counts only running rows, by what they start; a shell from an older source is a command', () => {
    const listing = SessionTasks.listing(
      [subagent('a1'), subagent('a2', { state: 'done', endedAt: 2 })],
      0,
      {
        rows: [
          shell('b1', { runs: 'agent' }), shell('b2', { runs: 'server' }), shell('b3', { runs: 'command' }),
          shell('b4'), shell('b5', { runs: 'server', state: 'killed', endedAt: 3 }),
        ],
        olderFinished: 0,
        catchingUp: false,
      },
    )
    expect(SessionTasks.runningWorkOf(listing, null)).toEqual({ agents: 1, agentShells: 1, servers: 1, awaitedCommands: 2, commands: 0 })
  })

  // Brief 1 (2026-12-09): a deploy the agent started and then ended its turn on is work it waits on.
  it('splits plain commands at the person\'s latest prompt; agent and server shells do not move', () => {
    const listing = SessionTasks.listing([], 0, {
      rows: [
        shell('b1', { runs: 'command', startedAt: 100 }),
        shell('b2', { runs: 'command', startedAt: 200 }),
        shell('b3', { startedAt: 300 }),
        shell('b4', { runs: 'agent', startedAt: 100 }),
        shell('b5', { runs: 'server', startedAt: 300 }),
      ],
      olderFinished: 0,
      catchingUp: false,
    })
    expect(SessionTasks.runningWorkOf(listing, 200)).toEqual({ agents: 0, agentShells: 1, servers: 1, awaitedCommands: 2, commands: 1 })
  })

  it('has no running work to read from a listing that failed', () => {
    expect(SessionTasks.runningWorkOf({ kind: 'none', code: 'unreadable', reason: 'x' }, null)).toBeNull()
  })

  it('returns null runningWork for Claude when the parent transcript is missing, while list keeps sub-agents', async () => {
    const subagentFile = tempFile('agent-a1.jsonl', ClaudeSubagentFixtures.realAgent())
    const tasks = new SessionTasks({
      resolve: async () => null,
      subagentFiles: async () => [subagentRef('claude', ClaudeSubagentFixtures.realAgentIdConst, subagentFile)],
      claudeShellOutputFile: async () => null,
    })
    const context = { agentId: 'claude' as const, cwd: 'Q:/work', nativeSessionId: 'session-1' }

    expect(await tasks.runningWork(context, parentConst)).toBeNull()
    const listing = await tasks.list(context, parentConst)
    expect(listing.kind).toBe('tasks')
    if (listing.kind !== 'tasks') throw new Error('expected tasks')
    expect(listing.rows.map((row) => (row.kind === 'subagent' ? row.subagentId : row.shellId)))
      .toEqual([ClaudeSubagentFixtures.realAgentIdConst])
  })

  it('returns null runningWork for Antigravity when the parent transcript is missing, while list keeps sub-agents', async () => {
    const subagentFile = tempFile('transcript.jsonl', `${JSON.stringify({
      step_index: 0,
      type: 'USER_INPUT',
      source: 'USER_EXPLICIT',
      created_at: '2026-12-09T11:55:00Z',
      content: '<USER_REQUEST>\nInspect module\n</USER_REQUEST>',
    })}\n`)
    const tasks = new SessionTasks({
      resolve: async () => null,
      subagentFiles: async () => [subagentRef('antigravity', 'child-1', subagentFile, {
        thread: { nickname: 'Researcher', depth: 1, parentSubagentId: null, startedAt: Date.parse('2026-12-09T11:55:00Z') },
      })],
      claudeShellOutputFile: async () => null,
    })
    const context = { agentId: 'antigravity' as const, cwd: 'Q:/work', nativeSessionId: 'parent-1' }

    expect(await tasks.runningWork(context, parentConst)).toBeNull()
    const listing = await tasks.list(context, parentConst)
    expect(listing.kind).toBe('tasks')
    if (listing.kind !== 'tasks') throw new Error('expected tasks')
    expect(listing.rows.map((row) => (row.kind === 'subagent' ? row.subagentId : row.shellId))).toEqual(['child-1'])
  })

  it.each<SessionTaskAgentId>(['claude', 'antigravity'])(
    'returns zero runningWork for %s when the parent transcript exists with no running shells',
    async (agentId) => {
      const file = tempFile(`${agentId}-parent.jsonl`, '')
      const tasks = new SessionTasks({
        resolve: async () => transcriptRef(agentId, 'session-1', file),
        subagentFiles: async () => [],
        claudeShellOutputFile: async () => null,
      })
      const context = { agentId, cwd: 'Q:/work', nativeSessionId: 'session-1' }

      expect(await tasks.runningWork(context, parentConst)).toEqual(zeroWorkConst)
    },
  )
})
