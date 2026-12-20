import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

import type { SessionRecord, SessionRecordSvnAction } from '../../sessionManager/worktreeSessionRecords'
import type { SessionWorkflowInfo } from '../../sessionManager/sessionManagerApi.types'
import { LaunchPlanner, SessionWorkflows } from '../../sessionManager/worktreeSessionRuntime'
import { RunTools } from '../../sessionManager/launch/runTools'
import { WorktreeStateValidation } from '../worktreeStateValidation'
import { SvnWaitHelper } from './svnWaitHelper'

describe('lib-orchestrator/sessionManager/lifecycle/svnWaitHelper', () => {
  const worktreeConst = 'Q:/Work/App/.worktrees/014-fix-login'
  const roots: string[] = []

  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
  })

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

  it('is offered on waits of Finish or Discard and after a merger or UPDATE resolver fails, never while running or before merger tries', () => {
    expect(SvnWaitHelper.offered(action())).toBe(true)
    expect(SvnWaitHelper.offered(action({ kind: 'discard', needs: { kind: 'not-stopped', reason: 'x', at: 1 } }))).toBe(true)
    expect(SvnWaitHelper.offered(action({ needs: undefined }))).toBe(false)
    expect(SvnWaitHelper.offered(action({ kind: 'update-main', needs: { kind: 'locked', reason: 'x', at: 1 } }))).toBe(false)
    expect(SvnWaitHelper.offered(action({ kind: 'update-main', needs: { kind: 'resolver-failed', reason: 'resolver crashed', at: 1 } }))).toBe(true)
    expect(SvnWaitHelper.offered(action({ kind: 'update-main', resolverSpent: true, needs: { kind: 'conflict', reason: 'left open', at: 1 } }))).toBe(true)
    const entry = { path: 'a.txt', kind: 'text' as const, shape: 'text-overlap' as const, state: 'person' as const, options: ['merged' as const], facts: {} }
    const set = { readAt: 1, baseRevision: 1, revision: 2, entries: [entry], more: 0, waited: true as const }
    const conflict = action({ stage: 'fixing', needs: { kind: 'conflict', reason: '1 conflict needs you', at: 5 }, conflictSet: set })
    expect(SvnWaitHelper.offered(conflict)).toBe(false)
    expect(SvnWaitHelper.offered({ ...conflict, mergerFailed: true })).toBe(true)
    expect(SvnWaitHelper.offered({ ...conflict, merger: { runId: 'm1', setAt: 1, startedAt: 2, endedAt: 4 } })).toBe(true)
    expect(SvnWaitHelper.offered({ ...conflict, conflictSet: { ...set, entries: [{ ...entry, shape: 'binary' as const, options: [] }] } }))
      .toBe(true)
  })

  it('briefs the agent on the wait, steps, logs, rules, and one exact sessions helper-done command without --config-identity', () => {
    const current = action()
    const parent = record({ svnAction: current })
    const brief = SvnWaitHelper.briefOf({
      title: parent.title, sessionId: 's1', action: current, need: current.needs!,
      workflow: SessionWorkflows.of(parent, () => null), logOf: (runId) => `L:/logs/s1/${runId}.log`, cli: 'jamat-v3',
    })
    expect(brief).toContain(`Worktree: \`${worktreeConst}\``)
    expect(brief).toContain('It waits on **incoming**: other commits changed this project: src/a.ts')
    expect(brief).toContain('The person then presses Retry.')
    expect(brief).toContain('- svn update: `L:/logs/s1/u1.log`')
    expect(brief).toContain('- [waits] svn update: other commits changed this project: src/a.ts')
    expect(brief).toContain('Never run `svn commit`')
    expect(brief).toContain('`jamat-v3 sessions worktree --session-id s1`')
    expect(brief).toContain('jamat-v3 sessions helper-done --session-id s1 --action-id a1 --wait-at 300 --cause "<cause>" --changed "<changed>" --next-press "<nextPress>" --avoidance "<avoidance>"')
    expect(brief).not.toContain('--config-identity')
    expect(brief).toContain('**How Jamat could avoid this wait**')
  })

  it('omits --config-identity in every command line of the brief so normal and isolated instances both work', () => {
    const current = action({ stage: 'fixing', needs: { kind: 'conflict', reason: '1 conflict needs you', at: 5 } })
    const brief = SvnWaitHelper.briefOf({ title: 'T', sessionId: 's1', action: current, need: current.needs!, workflow: null,
      logOf: () => '', cli: 'jamat-v3' })
    const lines = brief.split('\n').filter((line) => line.includes('jamat-v3 sessions '))
    expect(lines.length).toBeGreaterThan(2)
    for (const line of lines.filter((line) => !line.includes('Never press'))) {
      expect(line).toContain('--session-id s1')
      expect(line).not.toContain('--config-identity')
    }
    expect(brief).toContain('`jamat-v3 sessions conflicts --session-id s1`')
  })

  // Every review wait projects as an interrupted review; the environment wait told agy to look for a review that never ran (AiAssistant #11).
  it('briefs an environment wait with its inputs and its confirm button, never as an interrupted review', () => {
    const current = action({ stage: 'changes', needs: { kind: 'review-interrupted', reason: 'Dependency inputs changed', at: 5 } })
    const workflow: SessionWorkflowInfo = { kind: 'finish', workflowId: 'a1', title: 'Finish', badge: 'waits', summary: '', open: true, rounds: [],
      validation: { cwd: worktreeConst, checks: 'pending' as const, canRun: false, environmentInputs: ['browser-extension/package.json'] },
      actions: [{ id: 'confirm-environment' as const, label: 'Environment is ready', primary: true }] }
    const brief = SvnWaitHelper.briefOf({ title: 'T', sessionId: 's1', action: current, need: current.needs!, workflow,
      logOf: () => '', cli: 'jamat-v3' })
    expect(brief).toContain('confirms that the worktree environment matches them: browser-extension/package.json.')
    expect(brief).toContain('The person then presses Environment is ready')
    expect(brief).not.toContain('The review ended without committing everything')
    const interrupted = SvnWaitHelper.briefOf({ title: 'T', sessionId: 's1', action: current, need: current.needs!, workflow: null,
      logOf: () => '', cli: 'jamat-v3' })
    expect(interrupted).toContain('The review ended without committing everything')
  })

  it('names the helper terminal after the worktree root and points its prompt at the brief and helper-done command', () => {
    expect(SvnWaitHelper.titleOf(worktreeConst)).toBe('Solve 014-fix-login')
    const briefFile = 'L:/logs/s1/a1-help.md'
    const prompt = SvnWaitHelper.promptOf(briefFile)
    expect(prompt).toContain(briefFile)
    expect(prompt).toContain('sessions helper-done')
    const followUp = SvnWaitHelper.followUpPromptOf(briefFile, 'check-failed', 'finish')
    expect(followUp).toContain(briefFile)
    expect(followUp).toContain('check-failed')
    expect(followUp).toContain('sessions helper-done')
    expect(followUp).not.toContain('\n')
  })

  it('runs in the directory of the worker below the worktree so its conversation forks, never in a nested worktree or outside', () => {
    const below = `${worktreeConst}/src`
    expect(SvnWaitHelper.cwdOf(record({ directory: { mode: 'adHoc', path: below } }), worktreeConst)).toBe(below)
    expect(SvnWaitHelper.cwdOf(record({ directory: { mode: 'adHoc', path: `${worktreeConst}/.worktrees/015-other` } }), worktreeConst)).toBe(worktreeConst)
    expect(SvnWaitHelper.cwdOf(record({ directory: { mode: 'adHoc', path: 'Q:/Work/Other' } }), worktreeConst)).toBe(worktreeConst)
  })

  it('asks the four answers in the exact order cause, changed, nextPress, avoidance', () => {
    const current = action({ needs: { kind: 'check-failed', reason: 'The check lint did not pass', at: 5 } })
    const brief = SvnWaitHelper.briefOf({ title: 'T', sessionId: 's1', action: current, need: current.needs!, workflow: null,
      logOf: () => '', cli: 'jamat-v3' })
    const asked = [...brief.matchAll(/^\d\. `(\w+)`: /gm)].map((match) => match[1])
    expect(asked).toEqual(['cause', 'changed', 'nextPress', 'avoidance'])
    expect(brief).toContain('The person then presses Run checks again.')
  })

  it('keeps loading legacy waitHelper records written with taskId by older builds', () => {
    const legacy = WorktreeStateValidation.parse({
      version: 2,
      actionId: 'a1',
      phase: 'waiting',
      step: 'checking',
      wait: { kind: 'checks-failed', reason: 'lint failed', at: 5 },
      outOfDate: 0,
      journal: [],
      waitHelper: {
        taskId: 'old-solve-task',
        actionId: 'a1',
        waitAt: 5,
        waitKind: 'checks-failed',
        result: { cause: 'c', changed: 'x', nextPress: 'Retry', avoidance: 'nothing' },
        processed: true,
      },
      facts: { worker: { liveness: 'alive', resumeFailures: 0 } },
    })
    expect(legacy?.waitHelper?.taskId).toBe('old-solve-task')
    expect(legacy?.waitHelper?.result?.cause).toBe('c')
  })

  it('activates the SVN write shim in the helper terminal: refuses svn commit and allows svn status', () => {
    const tools = new RunTools({ resourcesRoot: null, applicationRoot: process.cwd(), environment: process.env })
    const svn = tools.resolve('svn')
    if (!svn.ok) return
    const root = mkdtempSync(join(tmpdir(), 'jamat-helper-shim-'))
    roots.push(root)
    const repo = join(root, 'repo')
    const wt = join(root, 'wt')
    const stateDir = join(root, 'state')
    expect(spawnSync('svnadmin', ['create', repo], { stdio: 'pipe' }).status).toBe(0)
    expect(spawnSync(svn.command, ['checkout', pathToFileURL(repo).href, wt], { stdio: 'pipe' }).status).toBe(0)
    writeFileSync(join(wt, 'a.txt'), 'hello\n', 'utf8')
    expect(spawnSync(svn.command, ['add', 'a.txt'], { cwd: wt, stdio: 'pipe' }).status).toBe(0)
    const helperRecord = record({
      sessionId: 'helper-1',
      directory: { mode: 'adHoc', path: wt },
      parent: { sessionId: 's1', kind: 'worker' },
      agent: { agentId: 'claude', launchMode: 'new', nativeSessionId: '11111111-2222-4333-8444-555555555555', initialPrompt: 'fix' },
    })
    const planned = LaunchPlanner.plan(helperRecord, {
      tools,
      localStateDir: stateDir,
      svnShimWorktree: wt,
      controller: { configIdentity: 'cfg-1', channel: 'development' },
    })
    expect(planned.stopDescendants).toBe(true)
    const status = spawnSync('svn', ['status'], { cwd: wt, env: planned.env, shell: true, encoding: 'utf8' })
    expect(status.status).toBe(0)
    expect(status.stdout).toContain('a.txt')
    const commit = spawnSync('svn', ['commit', '-m', 'forbidden'], { cwd: wt, env: planned.env, shell: true, encoding: 'utf8' })
    expect(commit.status).not.toBe(0)
    expect(`${commit.stdout}${commit.stderr}`).toMatch(/Jamat|worktree|refused|blocked/i)
  })

  it('diffChanged records added, modified, and deleted paths from helper snapshots and omits untouched paths (WS-CHK-06)', () => {
    const before = { 'keep.ts': 'modified:h1', 'edit.ts': 'modified:h2', 'reverted.ts': 'modified:h3' }
    const after = { 'keep.ts': 'modified:h1', 'edit.ts': 'modified:h2-changed', 'a.test.ts': 'missing:D:' }
    expect(SvnWaitHelper.diffChanged(before, after)).toEqual(['a.test.ts', 'edit.ts', 'reverted.ts'])
  })
})
