import { describe, expect, it } from 'vitest'

import type { SessionScriptRunInfo } from '../sessionManager/sessionManagerApi.types'
import type { SessionShellRow, SessionSubagentRow, SessionTaskRow } from './sessionTasksApi.types'
import { SessionProcesses } from './sessionProcesses'

describe('lib-orchestrator/sessionTasks/sessionProcesses', () => {
  function run(over: Partial<SessionScriptRunInfo> & Pick<SessionScriptRunInfo, 'runId' | 'startedAt'>): SessionScriptRunInfo {
    return {
      phase: 'inner',
      scriptId: 'requested',
      name: over.runId,
      title: over.runId,
      commands: [],
      state: 'running',
      row: true,
      summary: over.runId,
      log: 'none',
      ...over,
    }
  }

  function shell(over: Partial<SessionShellRow> & Pick<SessionShellRow, 'shellId' | 'startedAt'>): SessionShellRow {
    return {
      kind: 'shell',
      command: 'echo hi',
      description: null,
      state: 'running',
      endedAt: null,
      ...over,
    }
  }

  function subagent(over: Partial<SessionSubagentRow> & Pick<SessionSubagentRow, 'subagentId' | 'startedAt'>): SessionSubagentRow {
    return {
      kind: 'subagent',
      agentType: 'Explore',
      description: 'Inspect',
      depth: 1,
      parentSubagentId: null,
      state: 'running',
      endedAt: null,
      model: null,
      step: null,
      ...over,
    }
  }

  it('orders running items first, then newest first, across all four kinds', () => {
    const list = SessionProcesses.listOf(
      [
        run({ runId: 'svc-old', scriptId: 'service', startedAt: 100, state: 'running', row: true }),
        run({ runId: 'req-done', scriptId: 'requested', startedAt: 500, endedAt: 600, state: 'failed', row: true }),
        run({ runId: 'req-new', scriptId: 'requested', startedAt: 300, state: 'running', row: true }),
        run({ runId: 'svc-done', scriptId: 'service', startedAt: 200, endedAt: 250, state: 'stopped', row: false }),
      ],
      [
        shell({ shellId: 'sh-run', startedAt: 400, state: 'running' }),
        shell({ shellId: 'sh-done', startedAt: 700, endedAt: 800, state: 'done' }),
        subagent({ subagentId: 'ag-run', startedAt: 200, state: 'running' }),
        subagent({ subagentId: 'ag-done', startedAt: 600, endedAt: 650, state: 'done' }),
      ],
    )

    expect(list.map((item) => [item.kind, item.running, item.startedAt, item.task])).toEqual([
      ['shell', true, 400, { kind: 'shell', shellId: 'sh-run' }],
      ['requested', true, 300, { kind: 'script', runId: 'req-new' }],
      ['subagent', true, 200, { kind: 'subagent', subagentId: 'ag-run' }],
      ['service', true, 100, { kind: 'script', runId: 'svc-old' }],
      ['shell', false, 700, { kind: 'shell', shellId: 'sh-done' }],
      ['subagent', false, 600, { kind: 'subagent', subagentId: 'ag-done' }],
      ['requested', false, 500, { kind: 'script', runId: 'req-done' }],
      ['service', false, 200, { kind: 'script', runId: 'svc-done' }],
    ])
  })

  it('excludes before and after script runs', () => {
    const list = SessionProcesses.listOf([
      run({ runId: 'before-1', phase: 'before', scriptId: 'setup', startedAt: 100 }),
      run({ runId: 'after-1', phase: 'after', scriptId: 'checks', startedAt: 200 }),
      run({ runId: 'inner-1', phase: 'inner', scriptId: 'service', startedAt: 300 }),
    ], [])

    expect(list.map((item) => item.task)).toEqual([{ kind: 'script', runId: 'inner-1' }])
  })

  it('applies the three-row limit and counts overflow processes', () => {
    const make = (count: number) => SessionProcesses.listOf(
      Array.from({ length: count }, (_, index) => run({ runId: `r-${index}`, startedAt: index + 1 })),
      [],
    )

    const three = SessionProcesses.shownOf(make(3))
    expect(three.shown).toHaveLength(3)
    expect(three.more).toBe(0)

    const four = SessionProcesses.shownOf(make(4))
    expect(four.shown).toHaveLength(2)
    expect(four.more).toBe(2)

    const ten = SessionProcesses.shownOf(make(10))
    expect(ten.shown).toHaveLength(2)
    expect(ten.more).toBe(8)
  })

  it('carries row from run info for inner runs and sets row false for shell and sub-agent rows', () => {
    const list = SessionProcesses.listOf(
      [
        run({ runId: 'r-with-row', scriptId: 'requested', startedAt: 300, row: true }),
        run({ runId: 'r-history', scriptId: 'service', startedAt: 200, endedAt: 250, state: 'stopped', row: false }),
      ],
      [
        shell({ shellId: 'sh-1', startedAt: 100 }),
        subagent({ subagentId: 'ag-1', startedAt: 50 }),
      ],
    )

    expect(list.map((item) => [item.kind, item.row, item.endedAt])).toEqual([
      ['requested', true, null],
      ['shell', false, null],
      ['subagent', false, null],
      ['service', false, 250],
    ])
  })

  it('throws on an unknown inner script id, phase or task row kind', () => {
    expect(() => SessionProcesses.listOf([
      run({ runId: 'bad', phase: 'inner', scriptId: 'setup', startedAt: 1 }),
    ], [])).toThrow('Unknown inner run: "setup"')

    expect(() => SessionProcesses.listOf([
      run({ runId: 'bad-phase', phase: 'during' as never, scriptId: 'requested', startedAt: 1 }),
    ], [])).toThrow('Unknown script phase: "during"')

    expect(() => SessionProcesses.listOf([], [
      { kind: 'worker' } as unknown as SessionTaskRow,
    ])).toThrow('Unknown session task row')
  })

  it('classifies sub-agents, services, agent-running and dev-instance shells as primary tree processes, and plain shells and requested runs as helpers', () => {
    const list = SessionProcesses.listOf(
      [
        run({ runId: 'svc-1', scriptId: 'service', startedAt: 100 }),
        run({ runId: 'req-1', scriptId: 'requested', startedAt: 200 }),
      ],
      [
        shell({ shellId: 'sh-agent', startedAt: 300, runs: 'agent' }),
        shell({ shellId: 'sh-cmd', startedAt: 400, runs: 'command' }),
        shell({ shellId: 'sh-legacy', startedAt: 500 }),
        subagent({ subagentId: 'ag-1', startedAt: 600 }),
        shell({ shellId: 'sh-server', startedAt: 700, runs: 'server' }),
      ],
    )

    expect(list.filter((item) => SessionProcesses.isPrimaryInTree(item)).map((item) => item.task)).toEqual([
      { kind: 'shell', shellId: 'sh-server' },
      { kind: 'subagent', subagentId: 'ag-1' },
      { kind: 'shell', shellId: 'sh-agent' },
      { kind: 'script', runId: 'svc-1' },
    ])
    expect(list.filter((item) => !SessionProcesses.isPrimaryInTree(item)).map((item) => item.task)).toEqual([
      { kind: 'shell', shellId: 'sh-legacy' },
      { kind: 'shell', shellId: 'sh-cmd' },
      { kind: 'script', runId: 'req-1' },
    ])
    expect(() => SessionProcesses.isPrimaryInTree({
      task: { kind: 'shell', shellId: 'x' },
      kind: 'other' as never,
      running: true,
      row: false,
      startedAt: 1,
      endedAt: null,
    })).toThrow('Unknown process kind')
  })

  it('lists the agent tasks of a session as primary processes, running until they end, within the three-row limit', () => {
    const list = SessionProcesses.listOf([run({ runId: 'req-1', startedAt: 5 })], [subagent({ subagentId: 'ag-1', startedAt: 3 })], [
      { taskId: 'task-done', createdAt: 9, endedAt: 10 },
      { taskId: 'task-live', createdAt: 1, endedAt: null },
    ])
    expect(list.map((item) => [item.task, item.kind, item.running])).toEqual([
      [{ kind: 'script', runId: 'req-1' }, 'requested', true],
      [{ kind: 'subagent', subagentId: 'ag-1' }, 'subagent', true],
      [{ kind: 'agent-task', taskId: 'task-live' }, 'agent-task', true],
      [{ kind: 'agent-task', taskId: 'task-done' }, 'agent-task', false],
    ])
    expect(list.filter((item) => item.kind === 'agent-task').every((item) => SessionProcesses.isPrimaryInTree(item) && !item.row)).toBe(true)
    expect(SessionProcesses.shownOf(list)).toMatchObject({ more: 2 })
    expect(SessionProcesses.shownOf(list).shown).toHaveLength(2)
  })
})
