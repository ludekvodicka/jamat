import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { afterEach, describe, expect, it } from 'vitest'

import { ProviderTranscriptView } from '../../projectManager/providerTranscriptView'
import { SessionTasks } from '../sessionTasks'

describe('lib-orchestrator/sessionTasks/antigravity', () => {
  const roots: string[] = []

  function tempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'jamat-agy-tasks-'))
    roots.push(dir)
    return dir
  }

  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
  })

  it('lists Antigravity background shells and subagents, and reads shell logs and subagent transcripts', async () => {
    const root = tempDir()
    const home = join(root, 'agy-home')
    const parentId = 'parent-conv-1'
    const childId = 'child-conv-1'
    const parentLogs = join(home, 'brain', parentId, '.system_generated', 'logs')
    const parentTasks = join(home, 'brain', parentId, '.system_generated', 'tasks')
    const childLogs = join(home, 'brain', childId, '.system_generated', 'logs')
    mkdirSync(parentLogs, { recursive: true })
    mkdirSync(parentTasks, { recursive: true })
    mkdirSync(childLogs, { recursive: true })

    writeFileSync(join(parentLogs, 'transcript.jsonl'), [
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-11-21T16:00:00Z',
        tool_calls: [{ name: 'run_command', args: { CommandLine: '"pnpm test"', toolSummary: '"Run test suite"' } }],
      }),
      JSON.stringify({
        step_index: 2,
        type: 'GENERIC',
        status: 'RUNNING',
        created_at: '2026-11-21T16:00:01Z',
        content: `Created At: 2026-11-21T17:00:01+01:00\nTool is running as a background task with task id: ${parentId}/task-2\nTask Description: pnpm test\nLog output:\nrunning...`,
      }),
      JSON.stringify({
        step_index: 3,
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        created_at: '2026-11-21T16:00:10Z',
        content: `Task id "${parentId}/task-2" finished with result:\nCommand exited with code 0.\n\nCommand output:\nOK`,
      }),
      '',
    ].join('\n'))
    writeFileSync(join(parentTasks, 'task-2.log'), '\u001b[32mAll tests passed\u001b[0m\n')

    writeFileSync(join(childLogs, 'transcript.jsonl'), [
      JSON.stringify({
        step_index: 0,
        type: 'USER_INPUT',
        source: 'USER_EXPLICIT',
        created_at: '2026-11-21T16:00:02Z',
        content: '<USER_REQUEST>\nInspect codebase modules\n</USER_REQUEST>',
      }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-21T16:00:05Z',
        model: 'gemini-4-neon-high',
        input_tokens: 1500,
        cache_read_tokens: 500,
        thinking: 'Checking files',
        tool_calls: [{ name: 'read_file', args: { Path: '"Q:/App/index.ts"' } }],
      }),
      JSON.stringify({
        step_index: 2,
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-11-21T16:00:06Z',
        content: 'export const ok = true',
      }),
      JSON.stringify({
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-21T16:00:08Z',
        model: 'gemini-4-neon-high',
        content: 'Found index.ts exporting ok.',
      }),
      '',
    ].join('\n'))

    const db = new DatabaseSync(join(home, 'conversation_summaries.db'))
    db.exec(`CREATE TABLE conversation_summaries (
      conversation_id text PRIMARY KEY,
      title text NOT NULL DEFAULT '',
      preview text NOT NULL DEFAULT '',
      last_modified_time datetime NOT NULL,
      last_user_input_time datetime NOT NULL,
      workspace_uris text NOT NULL,
      status text NOT NULL DEFAULT '',
      not_fully_idle numeric NOT NULL DEFAULT 0,
      parent_conversation_id text NOT NULL DEFAULT '',
      nesting_depth integer NOT NULL DEFAULT 0,
      agent_name text NOT NULL DEFAULT ''
    )`)
    db.prepare(`INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      childId, 'Researcher', 'Inspect codebase', '2026-11-21 16:00:08+00:00', '2026-11-21 16:00:02+00:00',
      '[]', 'CASCADE_RUN_STATUS_IDLE', 0, parentId, 1, 'Codebase Researcher',
    )
    db.close()

    const view = new ProviderTranscriptView({ antigravityHome: home })
    const tasks = new SessionTasks(view)
    const context = { agentId: 'antigravity' as const, cwd: root, nativeSessionId: parentId }
    const parent = { live: true, busy: false, now: Date.parse('2026-11-21T16:01:00Z') }

    const listing = await tasks.list(context, parent)
    expect(listing.kind).toBe('tasks')
    if (listing.kind !== 'tasks') throw new Error('expected tasks')
    expect(listing.rows).toHaveLength(2)
    expect(listing.rows.find((row) => row.kind === 'shell')).toMatchObject({
      kind: 'shell',
      shellId: 'task-2',
      command: 'pnpm test',
      description: 'Run test suite',
      state: 'done',
      runs: 'command',
    })
    expect(listing.rows.find((row) => row.kind === 'subagent')).toMatchObject({
      kind: 'subagent',
      subagentId: childId,
      agentType: 'Codebase Researcher',
      description: 'Inspect codebase modules',
      model: 'gemini-4-neon-high',
      state: 'done',
    })

    const output = await tasks.shellOutput(context, 'task-2', parent, null)
    expect(output).toMatchObject({
      kind: 'output',
      command: 'pnpm test',
      state: 'done',
      text: 'All tests passed\n',
    })

    const transcript = await tasks.transcript(context, childId, parent, null)
    expect(transcript.kind).toBe('transcript')
    if (transcript.kind !== 'transcript') throw new Error('expected transcript')
    expect(transcript.header).toMatchObject({
      agentType: 'Codebase Researcher',
      model: 'gemini-4-neon-high',
      state: 'done',
      contextTokens: 2000,
    })
    expect(transcript.entries.map((entry) => entry.kind)).toEqual(['prompt', 'thinking', 'tool', 'message'])
  })

  it('classifies truncated background shell output with exit code 0 as done', async () => {
    const root = tempDir()
    const home = join(root, 'agy-home')
    const parentId = 'parent-conv-trunc'
    const parentLogs = join(home, 'brain', parentId, '.system_generated', 'logs')
    mkdirSync(parentLogs, { recursive: true })
    writeFileSync(join(parentLogs, 'transcript.jsonl'), [
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-11-21T16:00:00Z',
        tool_calls: [{ name: 'run_command', args: { CommandLine: '"pnpm test\\necho done"', toolSummary: '"Run full suite"' } }],
      }),
      JSON.stringify({
        step_index: 2,
        type: 'GENERIC',
        status: 'RUNNING',
        created_at: '2026-11-21T16:00:01Z',
        content: `Tool is running as a background task with task id: ${parentId}/task-1064\nTask Description: pnpm test`,
      }),
      JSON.stringify({
        step_index: 3,
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        created_at: '2026-11-21T16:00:15Z',
        content: `Task id "${parentId}/task-1064" finished with result:\nThe tool's output was truncated due to being too long.\n\nHere is a preview with the middle of the output truncated:\nCommand exited with code 0.\n\nCommand output:\nAll passed`,
      }),
      '',
    ].join('\n'))

    const view = new ProviderTranscriptView({ antigravityHome: home })
    const tasks = new SessionTasks(view)
    const listing = await tasks.list(
      { agentId: 'antigravity', cwd: root, nativeSessionId: parentId },
      { live: true, busy: false, now: Date.parse('2026-11-21T16:01:00Z') },
    )
    expect(listing.kind).toBe('tasks')
    if (listing.kind !== 'tasks') throw new Error('expected tasks')
    expect(listing.rows).toHaveLength(1)
    expect(listing.rows[0]).toMatchObject({ kind: 'shell', shellId: 'task-1064', description: 'Run full suite', state: 'done' })
  })

  it('marks cancelled Antigravity background tasks as killed from GENERIC cancel and SYSTEM_MESSAGE notices without false-matching kill errors', async () => {
    const root = tempDir()
    const home = join(root, 'agy-home')
    const parentId = 'parent-conv-cancel'
    const parentLogs = join(home, 'brain', parentId, '.system_generated', 'logs')
    mkdirSync(parentLogs, { recursive: true })
    writeFileSync(join(parentLogs, 'transcript.jsonl'), [
      JSON.stringify({
        step_index: 1,
        type: 'GENERIC',
        status: 'RUNNING',
        created_at: '2026-11-27T08:15:48Z',
        content: `Tool is running as a background task with task id: ${parentId}/task-159\nTask Description: Get-ChildItem -Recurse`,
      }),
      JSON.stringify({
        step_index: 2,
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-11-27T08:16:05Z',
        content: `Created At: 2026-11-27T09:16:05+01:00\nCompleted At: 2026-11-27T09:16:07+01:00\nTask "${parentId}/task-159" cancelled.`,
      }),
      JSON.stringify({
        step_index: 3,
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        created_at: '2026-11-27T08:16:09Z',
        content: `<SYSTEM_MESSAGE>\n[Message] sender=${parentId}/task-159 content=Task id "${parentId}/task-159" was canceled with result:\nTool execution was canceled\n</SYSTEM_MESSAGE>`,
      }),
      JSON.stringify({
        step_index: 4,
        type: 'GENERIC',
        status: 'RUNNING',
        created_at: '2026-11-27T08:16:20Z',
        content: `Tool is running as a background task with task id: ${parentId}/task-160\nTask Description: Select-String`,
      }),
      JSON.stringify({
        step_index: 5,
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        created_at: '2026-11-27T08:16:30Z',
        content: `Task id "${parentId}/task-160" was canceled with result:\nTool execution was canceled`,
      }),
      JSON.stringify({
        step_index: 6,
        type: 'GENERIC',
        status: 'RUNNING',
        created_at: '2026-11-27T08:16:53Z',
        content: `Tool is running as a background task with task id: ${parentId}/task-169\nTask Description: Get-ChildItem -Filter *.e2e.ts`,
      }),
      JSON.stringify({
        step_index: 7,
        type: 'GENERIC',
        status: 'ERROR',
        created_at: '2026-11-27T08:17:12Z',
        content: `Encountered error in step execution: cannot kill task "${parentId}/task-169": task is not running (status: DONE)`,
      }),
      JSON.stringify({
        step_index: 8,
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        created_at: '2026-11-27T08:17:15Z',
        content: `Task id "${parentId}/task-169" finished with result:\nCommand exited with code 0.\n\nNo output from the command.`,
      }),
      '',
    ].join('\n'))

    const view = new ProviderTranscriptView({ antigravityHome: home })
    const tasks = new SessionTasks(view)
    const listing = await tasks.list(
      { agentId: 'antigravity', cwd: root, nativeSessionId: parentId },
      { live: true, busy: false, now: Date.parse('2026-11-27T08:20:00Z') },
    )
    expect(listing.kind).toBe('tasks')
    if (listing.kind !== 'tasks') throw new Error('expected tasks')
    expect(listing.rows.find((row) => row.kind === 'shell' && row.shellId === 'task-159')).toMatchObject({
      state: 'killed',
      endedAt: Date.parse('2026-11-27T08:16:05Z'),
    })
    expect(listing.rows.find((row) => row.kind === 'shell' && row.shellId === 'task-160')).toMatchObject({
      state: 'killed',
      endedAt: Date.parse('2026-11-27T08:16:30Z'),
    })
    expect(listing.rows.find((row) => row.kind === 'shell' && row.shellId === 'task-169')).toMatchObject({
      state: 'done',
      endedAt: Date.parse('2026-11-27T08:17:15Z'),
    })
  })

  // Agy 032 (2026-12-22): every running non-daemon, non-server command stays work across side prompts,
  // while IsDaemon: true and streaming watchers (tail -f, Get-Content -Wait) count as servers.
  it('keeps running finite commands as work across side prompts, and classifies IsDaemon and streaming watchers as servers', async () => {
    const root = tempDir()
    const home = join(root, 'agy-home')
    const parentId = 'parent-conv-daemon'
    const parentLogs = join(home, 'brain', parentId, '.system_generated', 'logs')
    mkdirSync(parentLogs, { recursive: true })
    const transcriptFile = join(parentLogs, 'transcript.jsonl')
    const launch = (step: number, at: string, task: string, command: string, isDaemon?: boolean) => [
      JSON.stringify({
        step_index: step,
        type: 'PLANNER_RESPONSE',
        created_at: at,
        tool_calls: [{
          name: 'run_command',
          args: {
            CommandLine: JSON.stringify(command),
            ...isDaemon === undefined ? {} : { IsDaemon: JSON.stringify(isDaemon) },
          },
        }],
      }),
      JSON.stringify({
        step_index: step + 1,
        type: 'GENERIC',
        status: 'RUNNING',
        created_at: at,
        content: `Tool is running as a background task with task id: ${parentId}/${task}\nTask Description: ${command}`,
      }),
    ]
    const prompt = (step: number, at: string, text: string) => JSON.stringify({
      step_index: step,
      type: 'USER_INPUT',
      source: 'USER_EXPLICIT',
      status: 'DONE',
      created_at: at,
      content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>`,
    })
    writeFileSync(transcriptFile, [
      prompt(0, '2026-12-22T06:00:00Z', 'run U11'),
      ...launch(1, '2026-12-22T06:00:10Z', 'task-1', 'tail -f app.log'),
      ...launch(3, '2026-12-22T06:00:20Z', 'task-2', 'node scripts/custom-tunnel.mjs', true),
      ...launch(5, '2026-12-22T06:00:30Z', 'task-3', 'codex exec "watch"', true),
      ...launch(7, '2026-12-22T06:01:20Z', 'task-794', 'axtoolsv2 testChanged --final'),
      prompt(9, '2026-12-22T06:04:41Z', 'ukaz mi plan'),
      '',
    ].join('\n'))

    const tasks = new SessionTasks(new ProviderTranscriptView({ antigravityHome: home }))
    const context = { agentId: 'antigravity' as const, cwd: root, nativeSessionId: parentId }
    const parent = { live: true, busy: true, now: Date.parse('2026-12-22T06:07:00Z') }

    const listing = await tasks.list(context, parent)
    expect(listing.kind).toBe('tasks')
    if (listing.kind !== 'tasks') throw new Error('expected tasks')
    expect(listing.rows.find((row) => row.kind === 'shell' && row.shellId === 'task-1')).toMatchObject({ runs: 'server' })
    expect(listing.rows.find((row) => row.kind === 'shell' && row.shellId === 'task-2')).toMatchObject({ runs: 'server' })
    expect(listing.rows.find((row) => row.kind === 'shell' && row.shellId === 'task-3')).toMatchObject({ runs: 'agent' })
    expect(listing.rows.find((row) => row.kind === 'shell' && row.shellId === 'task-794')).toMatchObject({ runs: 'command' })
    expect(await tasks.runningWork(context, parent))
      .toEqual({ agents: 0, agentShells: 1, servers: 2, commands: 1 })
  })

  it('keeps a sub-agent running while its turn ended with text over a background task of its own', async () => {
    const root = tempDir()
    const home = join(root, 'agy-home')
    const parentId = 'parent-conv-waiting'
    const childId = 'child-conv-waiting'
    const childLogs = join(home, 'brain', childId, '.system_generated', 'logs')
    mkdirSync(join(home, 'brain', parentId, '.system_generated', 'logs'), { recursive: true })
    mkdirSync(childLogs, { recursive: true })
    writeFileSync(join(home, 'brain', parentId, '.system_generated', 'logs', 'transcript.jsonl'), '')
    const childTranscript = join(childLogs, 'transcript.jsonl')
    // Recorded shape of a live worker (2026-12-16): the turn ends with a text-only `DONE` answer
    // while its own task runs, and the task's completion message wakes it again.
    const waiting = [
      { step_index: 0, type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-16T22:00:00Z', content: '<USER_REQUEST>\nRun the tests\n</USER_REQUEST>' },
      { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-16T22:14:14Z', tool_calls: [{ name: 'run_command', args: { CommandLine: '"pnpm test"' } }] },
      { step_index: 2, type: 'GENERIC', status: 'RUNNING', created_at: '2026-12-16T22:14:18Z', content: `Created At: 2026-12-16T23:14:18+01:00\nTool is running as a background task with task id: ${childId}/task-7\nTask Description: pnpm test` },
      { step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-16T22:14:29Z', content: 'Running the final 5 level-U tests.' },
    ]
    writeFileSync(childTranscript, `${waiting.map((row) => JSON.stringify(row)).join('\n')}\n`)
    const db = new DatabaseSync(join(home, 'conversation_summaries.db'))
    db.exec(`CREATE TABLE conversation_summaries (
      conversation_id text PRIMARY KEY, title text NOT NULL DEFAULT '', preview text NOT NULL DEFAULT '',
      last_modified_time datetime NOT NULL, last_user_input_time datetime NOT NULL, workspace_uris text NOT NULL,
      status text NOT NULL DEFAULT '', not_fully_idle numeric NOT NULL DEFAULT 0,
      parent_conversation_id text NOT NULL DEFAULT '', nesting_depth integer NOT NULL DEFAULT 0, agent_name text NOT NULL DEFAULT ''
    )`)
    db.prepare(`INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      childId, 'Worker', 'Run the tests', '2026-12-16 22:14:29+00:00', '2026-12-16 22:00:00+00:00',
      '[]', 'CASCADE_RUN_STATUS_IDLE', 0, parentId, 1, 'self',
    )
    db.close()

    const tasks = new SessionTasks(new ProviderTranscriptView({ antigravityHome: home }))
    const context = { agentId: 'antigravity' as const, cwd: root, nativeSessionId: parentId }
    const parent = { live: true, busy: true, now: Date.parse('2026-12-16T22:20:00Z') }
    expect((await tasks.runningWork(context, parent))?.agents).toBe(1)
    const header = await tasks.transcript(context, childId, parent, null)
    expect(header.kind === 'transcript' ? header.header.state : header.kind).toBe('running')

    const woken = [
      { step_index: 4, type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: '2026-12-16T22:15:00Z', content: `[Message] content=Task id "${childId}/task-7" finished with result:\nCommand exited with code 0.` },
      { step_index: 5, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-16T22:15:10Z', content: 'All tests are green.' },
    ]
    writeFileSync(childTranscript, `${[...waiting, ...woken].map((row) => JSON.stringify(row)).join('\n')}\n`)
    expect((await tasks.runningWork(context, parent))?.agents).toBe(0)
    const finished = await tasks.transcript(context, childId, parent, null)
    expect(finished.kind === 'transcript' ? finished.header.state : finished.kind).toBe('done')
  })
})
