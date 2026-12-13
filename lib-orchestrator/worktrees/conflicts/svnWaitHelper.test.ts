import { describe, expect, it } from 'vitest'

import type { SessionRecord, SessionRecordSvnAction } from '../../sessionManager/worktreeSessionRecords'
import { SessionWorkflows } from '../../sessionManager/worktreeSessionRuntime'
import { AgentTaskResults } from '../../agentTasks/agentTaskResults'
import { FakeDriver } from '../../agentTasks/fixtures/fakeDriver'
import { WorktreeAgentTasks } from '../worktreeAgentTasks'
import { SvnWaitHelper } from './svnWaitHelper'

describe('lib-orchestrator/sessionManager/lifecycle/svnWaitHelper', () => {
  const worktreeConst = 'Q:/Work/App/.worktrees/014-fix-login'

  function action(overrides?: Partial<SessionRecordSvnAction>): SessionRecordSvnAction {
    return {
      kind: 'finish', actionId: 'a1', stage: 'updating', root: worktreeConst, checks: [], checkCursor: 0, rootCursor: 0,
      rounds: { incoming: 0, outOfDate: 0, lock: 0 }, evidence: [], requestedBy: 'window', startedAt: 100, stageAt: 300,
      passes: [{ stage: 'updating', startedAt: 200, endedAt: 300, result: 'done', runId: 'u1' }],
      needs: { kind: 'incoming', reason: 'other commits changed this project: src/a.ts', at: 300 },
      ...overrides,
    }
  }

  function record(overrides?: Partial<SessionRecord>): SessionRecord {
    return {
      sessionId: 's1', kind: 'agent', title: '014 - fix login', createdAt: 0, life: 'ended', binding: null,
      directory: { mode: 'adHoc', path: worktreeConst }, ...overrides,
    }
  }

  it('is offered on every wait of a Finish or a Discard, never while it runs, on an UPDATE or where the merger settles the conflicts', () => {
    expect(SvnWaitHelper.offered(action())).toBe(true)
    expect(SvnWaitHelper.offered(action({ kind: 'discard', needs: { kind: 'not-stopped', reason: 'x', at: 1 } }))).toBe(true)
    expect(SvnWaitHelper.offered(action({ needs: undefined }))).toBe(false)
    expect(SvnWaitHelper.offered(action({ kind: 'update-main', needs: { kind: 'locked', reason: 'x', at: 1 } }))).toBe(false)
    const entry = { path: 'a.txt', kind: 'text' as const, shape: 'text-overlap' as const, state: 'person' as const, options: ['merged' as const], facts: {} }
    const set = { readAt: 1, baseRevision: 1, revision: 2, entries: [entry], more: 0, waited: true as const }
    const conflict = action({ stage: 'fixing', needs: { kind: 'conflict', reason: '1 conflict needs you', at: 5 }, conflictSet: set })
    expect(SvnWaitHelper.offered(conflict)).toBe(false)
    expect(SvnWaitHelper.offered({ ...conflict, conflictSet: { ...set, entries: [{ ...entry, shape: 'binary' as const, options: [] }] } }))
      .toBe(true)
  })

  it('briefs the agent on the wait, the steps and the logs of its runs, the rules, and asks how Jamat could avoid it', () => {
    const current = action()
    const parent = record({ svnAction: current })
    const brief = SvnWaitHelper.briefOf({
      title: parent.title, sessionId: 's1', action: current, need: current.needs!,
      workflow: SessionWorkflows.of(parent, () => null), logOf: (runId) => `L:/logs/s1/${runId}.log`, cli: 'jamat-v3',
      instance: { configIdentity: 'cfg-1', channel: 'development' },
    })
    expect(brief).toContain(`Worktree: \`${worktreeConst}\``)
    expect(brief).toContain('It waits on **incoming**: other commits changed this project: src/a.ts')
    expect(brief).toContain('The person then presses Continue to review.')
    expect(brief).toContain('- svn update: `L:/logs/s1/u1.log`')
    expect(brief).toContain('- [waits] svn update: other commits changed this project: src/a.ts')
    expect(brief).toContain('Never run `svn commit`')
    expect(brief).toContain('`jamat-v3 sessions worktree --session-id s1 --config-identity cfg-1 --channel development`')
    expect(brief).toContain('**How Jamat could avoid this wait**')
  })

  // The helper is a session of its own, so --self names the helper; a call without an instance met two (UA1-J14R-4).
  it('selects this instance in every command line of the brief', () => {
    const current = action({ stage: 'fixing', needs: { kind: 'conflict', reason: '1 conflict needs you', at: 5 } })
    const brief = SvnWaitHelper.briefOf({ title: 'T', sessionId: 's1', action: current, need: current.needs!, workflow: null,
      logOf: () => '', cli: 'jamat-v3', instance: { configIdentity: 'cfg-1', channel: 'production' } })
    const lines = brief.split('\n').filter((line) => line.includes('jamat-v3 sessions '))
    expect(lines.length).toBeGreaterThan(1)
    for (const line of lines.filter((line) => !line.includes('Never press')))
      expect(line).toContain('--config-identity cfg-1 --channel production')
    expect(brief).toContain('`jamat-v3 sessions conflicts --session-id s1 --config-identity cfg-1 --channel production`')
  })

  it('drafts a solve-wait task in the worktree with the worker as parent and no gate, asking shell use and taking questions', () => {
    const briefFile = 'L:/logs/s1/a1-help.md'
    const draft = SvnWaitHelper.draftOf(record({ agent: { agentId: 'codex', launchMode: 'new' } }), { root: worktreeConst, briefFile })
    expect(draft).toEqual({
      kind: 'solve-wait', title: 'Solve 014-fix-login', cwd: worktreeConst, readableDirs: ['L:/logs/s1'],
      prompt: SvnWaitHelper.promptOf(briefFile), questions: true, tools: [],
      policy: { shell: 'ask', writes: 'any', approvals: 'ask' }, result: { kind: 'solve-wait' }, input: 'trusted',
      link: { parentSessionId: 's1', terminal: { parent: { sessionId: 's1', kind: 'worker' } } },
    })
    expect(draft.link.terminal.scriptOf).toBeUndefined()
    expect(draft.prompt).toContain(briefFile)
  })

  it('runs in the directory of the worker below the worktree so its conversation forks, never in a nested worktree or outside', async () => {
    const below = `${worktreeConst}/src`
    expect(SvnWaitHelper.cwdOf(record({ directory: { mode: 'adHoc', path: below } }), worktreeConst)).toBe(below)
    expect(SvnWaitHelper.cwdOf(record({ directory: { mode: 'adHoc', path: `${worktreeConst}/.worktrees/015-other` } }), worktreeConst)).toBe(worktreeConst)
    expect(SvnWaitHelper.cwdOf(record({ directory: { mode: 'adHoc', path: 'Q:/Work/Other' } }), worktreeConst)).toBe(worktreeConst)
    const claude = record({ directory: { mode: 'adHoc', path: below }, agent: { agentId: 'claude', launchMode: 'new', nativeSessionId: 'n1', nativeSessionIdSource: 'claude-statusline' } })
    const proposal = await WorktreeAgentTasks.propose(claude, SvnWaitHelper.draftOf(claude, { root: worktreeConst, briefFile: 'L:/b.md' }),
      { capabilitiesOf: () => FakeDriver.allCapabilitiesConst, effortFor: () => undefined, yoloFor: () => false, fallbacks: async () => [{ agentId: 'claude' as const, accountId: 'main' }] }, 'fallback')
    expect(proposal).toEqual({ ok: true, value: { agent: { agentId: 'claude', accountId: 'main' }, conversation: { mode: 'fork', nativeSessionId: 'n1' } } })
  })

  it('asks the four answers in the order of the solve-wait result, which a validated result keeps for the pane', () => {
    const current = action({ needs: { kind: 'check-failed', reason: 'The check lint did not pass', at: 5 } })
    const brief = SvnWaitHelper.briefOf({ title: 'T', sessionId: 's1', action: current, need: current.needs!, workflow: null,
      logOf: () => '', cli: 'jamat-v3', instance: { configIdentity: 'cfg-1', channel: 'production' } })
    const asked = [...brief.matchAll(/^\d\. `(\w+)`: /gm)].map((match) => match[1])
    expect(asked).toEqual(['cause', 'changed', 'nextPress', 'avoidance'])
    const results = new AgentTaskResults()
    WorktreeAgentTasks.registerResults(results)
    const nonce = AgentTaskResults.nonce()
    const checked = results.validate('solve-wait', { avoidance: 'nothing', turnNonce: nonce, nextPress: 'Finish again', changed: 'src/a.ts: typo', cause: 'lint failed' }, nonce)
    expect(checked.ok && Object.keys(checked.value)).toEqual(asked)
    expect(brief).toContain('The person then presses Finish again.')
  })
})
