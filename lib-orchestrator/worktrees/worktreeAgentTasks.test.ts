import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AgentTaskResults } from '../agentTasks/agentTaskResults'
import { AgentTasks, AgentTaskStore } from '../agentTasks/agentTasks'
import type { AgentTaskDriverCapabilities } from '../agentTasks/agentTaskDriver.types'
import type { AgentTaskAgentId } from '../agentTasks/agentTasksApi.types'
import { FakeDriver } from '../agentTasks/fixtures/fakeDriver'
import type { SessionRecord } from '../sessionManager/worktreeSessionRecords'
import { SvnMergerLauncher } from './conflicts/svnMergerLauncher'
import { SvnWaitHelper } from './conflicts/svnWaitHelper'
import { WorktreeAgentTasks, type WorktreeAgentTaskChoice, type WorktreeAgentTaskDraft, type WorktreeAgentTaskFallback } from './worktreeAgentTasks'

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

describe('lib-orchestrator/worktrees/worktreeAgentTasks', () => {
  const worktreeConst = process.platform === 'win32' ? 'C:\\repo\\.worktrees\\015-wizard' : '/repo/.worktrees/015-wizard'
  const created: string[] = []

  afterEach(() => {
    for (const directory of created.splice(0)) rmSync(directory, { recursive: true, force: true })
  })

  function worker(agent: NonNullable<SessionRecord['agent']>, overrides: Partial<SessionRecord> = {}): SessionRecord {
    return {
      sessionId: 's1', kind: 'agent', title: '015 - wizard', createdAt: 0, life: 'ended', binding: null,
      directory: { mode: 'adHoc', path: worktreeConst }, agent,
      worktree: { worktreePath: worktreeConst, branch: 'jamat/015-wizard', baseCommit: 'abc', repositoryRoot: join(worktreeConst, '..', '..') },
      ...overrides,
    }
  }

  function draft(overrides: Partial<WorktreeAgentTaskDraft> = {}): WorktreeAgentTaskDraft {
    const { agent: _agent, conversation: _conversation, ...rest } = FakeDriver.spec({ cwd: worktreeConst })
    return { ...rest, ...overrides }
  }

  function choice(drivers: Partial<Record<AgentTaskAgentId, Partial<AgentTaskDriverCapabilities>>>, effort?: string,
    fallbacks: readonly WorktreeAgentTaskFallback[] = [{ agentId: 'claude', accountId: 'second' }, { agentId: 'codex', accountId: 'third' }]): WorktreeAgentTaskChoice & { reads: number } {
    const result = {
      reads: 0,
      capabilitiesOf: (agentId: AgentTaskAgentId) => drivers[agentId] === undefined ? null : { ...FakeDriver.allCapabilitiesConst, ...drivers[agentId] },
      effortFor: () => effort,
      yoloFor: () => false,
      fallbacks: async () => {
        result.reads++
        return fallbacks
      },
    }
    return result
  }

  const pathsDraft = (): WorktreeAgentTaskDraft => draft({ policy: { shell: 'deny', writes: { paths: [join(worktreeConst, 'a.ts')] }, approvals: 'ask' } })
  const withoutPaths = { enforces: { ...FakeDriver.allCapabilitiesConst.enforces, writePaths: false } }

  describe('propose (D15)', () => {
    it('forks a Claude worker that ran in the task directory, on its profile, model and effort, without reading the fallbacks', async () => {
      const record = worker({ agentId: 'claude', launchMode: 'new', nativeSessionId: 'native-1', nativeSessionIdSource: 'claude-statusline', accountId: 'work', model: 'opus' })
      const machine = choice({ claude: {} }, 'high')
      expect(await WorktreeAgentTasks.propose(record, draft(), machine)).toEqual({ ok: true, value: {
        agent: { agentId: 'claude', accountId: 'work', model: 'opus', effort: 'high' }, conversation: { mode: 'fork', nativeSessionId: 'native-1' } } })
      expect(machine.reads).toBe(0)
    })

    it('starts a new task on the parent agent when its conversation cannot be forked, leaving out an effort its driver does not know', async () => {
      const unnamed = worker({ agentId: 'claude', launchMode: 'new' })
      expect(await WorktreeAgentTasks.propose(unnamed, draft(), choice({ claude: {} }, 'xhigh')))
        .toEqual({ ok: true, value: { agent: { agentId: 'claude', accountId: 'main' }, conversation: { mode: 'new' } } })
      const unconfirmedMinted = worker({ agentId: 'claude', launchMode: 'new', nativeSessionId: 'minted-never-started' })
      expect(await WorktreeAgentTasks.propose(unconfirmedMinted, draft(), choice({ claude: {} })))
        .toEqual({ ok: true, value: { agent: { agentId: 'claude', accountId: 'main' }, conversation: { mode: 'new' } } })
      const unconfirmedFork = worker({ agentId: 'claude', launchMode: 'fork', nativeSessionId: 'minted-fork-never-started' })
      expect(await WorktreeAgentTasks.propose(unconfirmedFork, draft(), choice({ claude: {} })))
        .toEqual({ ok: true, value: { agent: { agentId: 'claude', accountId: 'main' }, conversation: { mode: 'new' } } })
      const resumed = worker({ agentId: 'claude', launchMode: 'resume', nativeSessionId: 'resumed-1' })
      expect(await WorktreeAgentTasks.propose(resumed, draft(), choice({ claude: {} })))
        .toEqual({ ok: true, value: { agent: { agentId: 'claude', accountId: 'main' }, conversation: { mode: 'fork', nativeSessionId: 'resumed-1' } } })
      const elsewhere = worker({ agentId: 'claude', launchMode: 'new', nativeSessionId: 'native-1', nativeSessionIdSource: 'claude-statusline' },
        { worktree: undefined, directory: { mode: 'adHoc', path: join(worktreeConst, '..') } })
      expect(await WorktreeAgentTasks.propose(elsewhere, draft(), choice({ claude: {} })))
        .toEqual({ ok: true, value: { agent: { agentId: 'claude', accountId: 'main' }, conversation: { mode: 'new' } } })
      const noFork = worker({ agentId: 'claude', launchMode: 'new', nativeSessionId: 'native-1', nativeSessionIdSource: 'claude-statusline' })
      expect(await WorktreeAgentTasks.propose(noFork, draft(), choice({ claude: { fork: false } })))
        .toEqual({ ok: true, value: { agent: { agentId: 'claude', accountId: 'main' }, conversation: { mode: 'new' } } })
    })

    it('starts a new task when Claude statusline confirmed an id that has no transcript on disk (#109)', async () => {
      const record = worker({ agentId: 'claude', launchMode: 'new', nativeSessionId: 'statusline-only-1', nativeSessionIdSource: 'claude-statusline' })
      const machine: WorktreeAgentTaskChoice = { ...choice({ claude: {} }), hasConversation: async () => false }
      expect(await WorktreeAgentTasks.propose(record, draft(), machine))
        .toEqual({ ok: true, value: { agent: { agentId: 'claude', accountId: 'main' }, conversation: { mode: 'new' } } })
    })

    it('gives a Codex worker whose driver cannot hold a write path set a new Claude task on the account of its fallback', async () => {
      const record = worker({ agentId: 'codex', launchMode: 'new', nativeSessionId: 'thread-1' })
      expect(await WorktreeAgentTasks.propose(record, pathsDraft(), choice({ codex: withoutPaths, claude: {} }, 'low')))
        .toEqual({ ok: true, value: { agent: { agentId: 'claude', accountId: 'second', effort: 'low' }, conversation: { mode: 'new' } } })
      // No Codex driver at all: the same fallback.
      expect(await WorktreeAgentTasks.propose(record, draft(), choice({ claude: {} })))
        .toEqual({ ok: true, value: { agent: { agentId: 'claude', accountId: 'second' }, conversation: { mode: 'new' } } })
    })

    it('gives an agy worker whose hook is not ready the fallbacks in their order', async () => {
      const record = worker({ agentId: 'antigravity', launchMode: 'new', nativeSessionId: 'agy-1', nativeSessionIdSource: 'antigravity-statusline' })
      const agy = { fork: true, enforces: { shellDeny: false, shellAsk: true, writesNone: false, writePaths: false } }
      expect(await WorktreeAgentTasks.propose(record, pathsDraft(), choice({ antigravity: agy, claude: {}, codex: {} })))
        .toEqual({ ok: true, value: { agent: { agentId: 'claude', accountId: 'second' }, conversation: { mode: 'new' } } })
      // Every Claude account spent: the broker puts Codex first.
      const codexFirst: WorktreeAgentTaskFallback[] = [{ agentId: 'codex', accountId: 'third' }, { agentId: 'claude', accountId: 'main' }]
      expect(await WorktreeAgentTasks.propose(record, pathsDraft(), choice({ antigravity: agy, claude: {}, codex: {} }, undefined, codexFirst)))
        .toEqual({ ok: true, value: { agent: { agentId: 'codex', accountId: 'third' }, conversation: { mode: 'new' } } })
    })

    it('forks a confirmed agy worker when its hook is ready, starts a new agy task without an id or in another cwd, and falls back when not ready', async () => {
      const agyReady = { fork: true, enforces: { shellDeny: true, shellAsk: true, writesNone: true, writePaths: true } }
      const confirmed = worker({ agentId: 'antigravity', launchMode: 'new', nativeSessionId: 'agy-1', nativeSessionIdSource: 'antigravity-statusline' })
      const machine = choice({ antigravity: agyReady, claude: {}, codex: {} }, 'high')
      expect(await WorktreeAgentTasks.propose(confirmed, pathsDraft(), machine))
        .toEqual({ ok: true, value: { agent: { agentId: 'antigravity', accountId: 'main', effort: 'high' }, conversation: { mode: 'fork', nativeSessionId: 'agy-1' } } })
      expect(machine.reads).toBe(0)

      // Unconfirmed agy worker (no nativeSessionId yet) gets a new agy task.
      const unconfirmed = worker({ agentId: 'antigravity', launchMode: 'new' })
      expect(await WorktreeAgentTasks.propose(unconfirmed, pathsDraft(), choice({ antigravity: agyReady, claude: {}, codex: {} })))
        .toEqual({ ok: true, value: { agent: { agentId: 'antigravity', accountId: 'main' }, conversation: { mode: 'new' } } })

      // UPDATE resolver runs in the main copy (cwd differs from the worktree): gets a new agy task rather than forking.
      const mainCopy = join(worktreeConst, '..', '..')
      const updateDraft = draft({ cwd: mainCopy, policy: { shell: 'deny', writes: { paths: [join(mainCopy, 'a.ts')] }, approvals: 'ask' } })
      expect(await WorktreeAgentTasks.propose(confirmed, updateDraft, choice({ antigravity: agyReady, claude: {}, codex: {} })))
        .toEqual({ ok: true, value: { agent: { agentId: 'antigravity', accountId: 'main' }, conversation: { mode: 'new' } } })
    })

    it('tries Codex when the Claude worker and the Claude fallback cannot take the spec', async () => {
      const record = worker({ agentId: 'claude', launchMode: 'new', nativeSessionId: 'native-1', nativeSessionIdSource: 'claude-statusline' })
      expect(await WorktreeAgentTasks.propose(record, pathsDraft(), choice({ claude: withoutPaths, codex: {} })))
        .toEqual({ ok: true, value: { agent: { agentId: 'codex', accountId: 'third' }, conversation: { mode: 'new' } } })
    })

    it('names every refusal when no option takes the spec', async () => {
      const record = worker({ agentId: 'codex', launchMode: 'new', nativeSessionId: 'thread-1' })
      const refused = await WorktreeAgentTasks.propose(record, pathsDraft(), choice({ codex: withoutPaths, claude: withoutPaths }))
      expect(refused).toEqual({ ok: false, reasons: [
        'a fork on codex: The codex driver cannot limit file writes to a path set',
        'a new codex task: The codex driver cannot limit file writes to a path set',
        'a new claude task: The claude driver cannot limit file writes to a path set',
      ] })
      if (refused.ok) throw new Error('expected a refusal')
      expect(WorktreeAgentTasks.reasonsOf(refused)).toMatch(/^ No agent task could take it: a fork on codex: .*; a new claude task: .*\.$/)
      expect(await WorktreeAgentTasks.propose(worker({ agentId: 'antigravity', launchMode: 'new' }), draft(), choice({})))
        .toEqual({ ok: false, reasons: ['no antigravity driver runs agent tasks', 'no claude driver runs agent tasks', 'no codex driver runs agent tasks'] })
    })

    it('proposes nothing for a shell session, so its manual path names no refusal', async () => {
      const shell = { ...worker({ agentId: 'claude', launchMode: 'new' }), kind: 'shell' as const, agent: undefined }
      const machine = choice({ claude: {} })
      const refused = await WorktreeAgentTasks.propose(shell, draft(), machine)
      expect(refused).toEqual({ ok: false, reasons: [] })
      if (refused.ok) throw new Error('expected a refusal')
      expect(WorktreeAgentTasks.reasonsOf(refused)).toBe('')
      expect(machine.reads).toBe(0)
    })

    it('proposes the fallbacks for a shell session when the consumer asks for them (the SVN resolver, merger and wait helper)', async () => {
      const shell = { ...worker({ agentId: 'claude', launchMode: 'new' }), kind: 'shell' as const, agent: undefined }
      expect(await WorktreeAgentTasks.propose(shell, draft(), choice({ claude: {} }), 'fallback'))
        .toEqual({ ok: true, value: { agent: { agentId: 'claude', accountId: 'second' }, conversation: { mode: 'new' } } })
      expect(await WorktreeAgentTasks.propose(shell, draft(), choice({ codex: {} }), 'fallback'))
        .toEqual({ ok: true, value: { agent: { agentId: 'codex', accountId: 'third' }, conversation: { mode: 'new' } } })
      expect(await WorktreeAgentTasks.propose(shell, draft(), choice({}), 'fallback'))
        .toEqual({ ok: false, reasons: ['no claude driver runs agent tasks', 'no codex driver runs agent tasks'] })
    })
  })

  describe('a task read as a run', () => {
    it('maps the task state onto a record life, confirmed once the conversation is named', () => {
      const base = { taskId: 't', outcome: null, createdAt: 5, endedAt: null, nativeSessionId: null }
      expect(WorktreeAgentTasks.runOf({ ...base, state: 'starting' })).toEqual({ life: 'starting', confirmed: false, createdAt: 5, endedAt: null })
      expect(WorktreeAgentTasks.runOf({ ...base, state: 'waiting-person', nativeSessionId: 'n' })).toEqual({ life: 'live', confirmed: true, createdAt: 5, endedAt: null })
      expect(WorktreeAgentTasks.runOf({ ...base, state: 'completed', endedAt: 9 })).toMatchObject({ life: 'ended', endedAt: 9 })
      expect(WorktreeAgentTasks.runOf(null)).toBeNull()
      expect(WorktreeAgentTasks.lifeOf({ life: 'lost' }, { life: 'live', confirmed: true, createdAt: 1, endedAt: null })).toBe('lost')
      expect(WorktreeAgentTasks.lifeOf(null, { life: 'live', confirmed: true, createdAt: 1, endedAt: null })).toBe('live')
      expect(WorktreeAgentTasks.lifeOf(null, null)).toBeUndefined()
    })

    it('cancels a task run by its consumer and answers true once it ended; a recorded or unknown id is not a task stop', async () => {
      const directory = mkdtempSync(join(tmpdir(), 'worktree-agent-tasks-'))
      created.push(directory)
      const driver = new FakeDriver()
      const tasks = new AgentTasks({ drivers: FakeDriver.registry(driver), results: new AgentTaskResults(), store: new AgentTaskStore(directory, () => undefined),
        jamatMcp: FakeDriver.jamatMcp, onChanged: () => undefined, report: () => undefined })
      expect(await tasks.start(FakeDriver.spec(), { taskId: 'r1', env: {} })).toEqual({ ok: true, value: { taskId: 'r1' } })
      await flush()
      expect(await WorktreeAgentTasks.cancelRun(tasks, 'r1', true)).toBeNull()
      expect(tasks.info('r1')?.state).toBe('running')
      expect(await WorktreeAgentTasks.cancelRun(tasks, 'other', false)).toBeNull()
      expect(await WorktreeAgentTasks.cancelRun(null, 'r1', false)).toBeNull()
      expect(await WorktreeAgentTasks.cancelRun(tasks, 'r1', false)).toBe(true)
      expect(tasks.info('r1')).toMatchObject({ state: 'cancelled', outcome: { kind: 'cancelled', by: 'consumer' } })
      expect(driver.last().stopped).toBe(1)
      // A second stop of an ended task answers true at once.
      expect(await WorktreeAgentTasks.cancelRun(tasks, 'r1', false)).toBe(true)
    })

    it('registers all three worktree result kinds and refuses duplicate registration (WS-RMV-10, V14)', () => {
      const results = new AgentTaskResults()
      WorktreeAgentTasks.registerResults(results)
      expect(results.has(WorktreeAgentTasks.gitMergeResolutionKindConst)).toBe(true)
      expect(results.has(WorktreeAgentTasks.svnResolutionKindConst)).toBe(true)
      expect(results.has(WorktreeAgentTasks.svnMergeSummaryKindConst)).toBe(true)
      expect(() => WorktreeAgentTasks.registerResults(results)).toThrow(/registered twice/)
    })

    it('forks the worker conversation of a group worktree with cwdSubpath when its transcript exists (WS-AGT-08, V36e)', async () => {
      const subCwd = join(worktreeConst, 'WebAdmin')
      const groupRecord = worker(
        { agentId: 'claude', launchMode: 'new', nativeSessionId: 'native-group', nativeSessionIdSource: 'claude-statusline' },
        {
          transcriptCwd: subCwd,
          worktree: { worktreePath: worktreeConst, branch: 'jamat/015-wizard', baseCommit: 'abc', repositoryRoot: join(worktreeConst, '..', '..'), cwdSubpath: 'WebAdmin' },
        },
      )
      const mergerDraft = SvnMergerLauncher.draftOf({
        parentId: groupRecord.sessionId,
        root: worktreeConst,
        cwd: SvnWaitHelper.cwdOf(groupRecord, worktreeConst),
        set: { readAt: 1, baseRevision: 1, revision: 2, more: 0, entries: [
          { path: 'WebAdmin/src/a.ts', kind: 'text', shape: 'text-overlap', state: 'agent', options: ['merged'], facts: {} },
        ] },
        briefFile: join(worktreeConst, 'brief.md'),
        savedDir: join(worktreeConst, 'saved'),
      })
      expect(mergerDraft.cwd).toBe(subCwd)
      const seen: string[] = []
      const proposed = await WorktreeAgentTasks.propose(groupRecord, mergerDraft, {
        ...choice({ claude: {} }),
        hasConversation: async (input) => { seen.push(input.cwd); return true },
      })
      expect(proposed).toEqual({
        ok: true,
        value: { agent: { agentId: 'claude', accountId: 'main' }, conversation: { mode: 'fork', nativeSessionId: 'native-group' } },
      })
      expect(seen).toEqual([subCwd])
    })

    it('derives write policies per role: conflicted files only for merger/resolver and worktree subtree for helper (WS-AGT-15)', () => {
      expect(WorktreeAgentTasks.writePolicyOf('merger', worktreeConst, ['src/a.ts', 'src/b.ts'])).toEqual({
        allow: [resolve(worktreeConst, 'src/a.ts'), resolve(worktreeConst, 'src/b.ts')],
        deny: ['**'],
      })
      expect(WorktreeAgentTasks.writePolicyOf('resolver', worktreeConst, ['a.txt'])).toEqual({
        allow: [resolve(worktreeConst, 'a.txt')],
        deny: ['**'],
      })
      expect(WorktreeAgentTasks.writePolicyOf('helper', worktreeConst, [])).toEqual({
        allow: [`${worktreeConst}/**`],
        deny: ['**'],
      })
    })
  })
})
