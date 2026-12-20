import { join } from 'node:path'

import { SessionTicketCloser } from '../../../app-orchestrator/app/snapins/sessionTicketCloser.js'
import { CommitActionsRunner } from '../../../app-orchestrator/app/versioning/commitActionsRunner.js'
import type { AgentTaskDriver, AgentTaskDriverCapabilities, AgentTaskDriverHandle, AgentTaskDriverRun, AgentTaskSink } from '../../../lib-orchestrator/agentTasks/agentTaskDriver.types.js'
import { AgentTaskResults } from '../../../lib-orchestrator/agentTasks/agentTaskResults.js'
import { AgentTasks, AgentTaskStore, type AgentTaskTerminalResume } from '../../../lib-orchestrator/agentTasks/agentTasks.js'
import { AgentTaskTools } from '../../../lib-orchestrator/agentTasks/agentTaskTools.js'
import type { AgentTaskAgentId, AgentTaskSpec } from '../../../lib-orchestrator/agentTasks/agentTasksApi.types.js'
import { JamatTools, type JamatConflictDecideInput } from '../../../lib-orchestrator/agentTasks/jamatTools.js'
import { ContinuationConversion } from '../../../lib-orchestrator/sessionManager/continuation/continuationConversion.js'
import { MainCopyContinuation, type ContinuationMoveOutcome, type ContinuationStepOutcome, type ContinuationUpdateOutcome } from '../../../lib-orchestrator/sessionManager/continuation/mainCopyContinuation.js'
import type { SessionRecord, SessionRecordContinuation } from '../../../lib-orchestrator/sessionManager/records/sessionRecord.types.js'
import type { SessionInfo, SessionsSnapshot } from '../../../lib-orchestrator/sessionManager/sessionManagerApi.types.js'
import { WorktreeAgentTasks } from '../../../lib-orchestrator/worktrees/worktreeAgentTasks.js'
import { LandedRows } from '../../../lib-orchestrator/worktrees/worktreeLanding.js'
import { WorktreeLifecycle } from '../../../lib-orchestrator/worktrees/worktreeLifecycle.js'
import type { WtScenarioHarness } from '../../smoke/svnWorktreeHarness.js'

export interface ScriptedDriverRun {
  readonly run: AgentTaskDriverRun
  readonly sink: AgentTaskSink
  readonly interrupted: boolean
  readonly stopped: boolean
}

export class ScriptedTaskDriver implements AgentTaskDriver {
  readonly agentId: AgentTaskAgentId
  readonly capabilities: AgentTaskDriverCapabilities
  readonly runs: ScriptedDriverRun[] = []
  private readonly onStart: (run: AgentTaskDriverRun, sink: AgentTaskSink) => Promise<void> | void
  private readonly onStop: (() => Promise<boolean>) | undefined

  constructor(
    agentId: AgentTaskAgentId,
    onStart: (run: AgentTaskDriverRun, sink: AgentTaskSink) => Promise<void> | void,
    capabilities?: Partial<AgentTaskDriverCapabilities>,
    onStop?: () => Promise<boolean>,
  ) {
    this.agentId = agentId
    this.onStart = onStart
    this.onStop = onStop
    this.capabilities = {
      efforts: ['low', 'medium', 'high'],
      result: 'native',
      fork: true,
      forkStored: false,
      terminalTools: true,
      enforces: { shellDeny: true, shellAsk: true, writesNone: true, writePaths: true },
      ...capabilities,
    }
  }

  async availability(_spec: AgentTaskSpec) {
    return null
  }

  async start(run: AgentTaskDriverRun, sink: AgentTaskSink): Promise<AgentTaskDriverHandle> {
    let interrupted = false
    let stopped = false
    const entry: ScriptedDriverRun = {
      run,
      sink,
      get interrupted() { return interrupted },
      get stopped() { return stopped },
    }
    this.runs.push(entry)
    await this.onStart(run, sink)
    return {
      nextTurn: async () => {},
      interrupt: async () => { interrupted = true },
      stop: async () => {
        if (this.onStop !== undefined) {
          const done = await this.onStop()
          stopped = done
          return done
        }
        stopped = true
        return true
      },
    }
  }
}

export interface WtContinuationHarnessOptions {
  readonly now?: () => number
  readonly isDirectory?: (path: string) => boolean
  readonly move?: (sessionId: string, continuation: SessionRecordContinuation) => Promise<ContinuationMoveOutcome>
  readonly resume?: (sessionId: string, continuation: SessionRecordContinuation) => Promise<ContinuationStepOutcome>
  readonly deliver?: (sessionId: string, continuation: SessionRecordContinuation) => Promise<ContinuationStepOutcome>
  readonly onDriverStart?: (run: AgentTaskDriverRun, sink: AgentTaskSink) => Promise<void> | void
  readonly onDriverStop?: () => Promise<boolean>
  readonly onResumeAgentTask?: (request: AgentTaskTerminalResume) => Promise<{ ok: true } | { ok: false; detail: string }>
}

/**
 * Seam `continuation-and-tasks-harness`: composes `ContinuationConversion`, `MainCopyContinuation`,
 * `CommitActionsRunner`, `SessionTicketCloser`, real `AgentTasks` + `AgentTaskStore` + `AgentTaskTools`,
 * and `WorktreeLifecycle.resolveConflictAsRun` over a `WtScenarioHarness`.
 */
export class WtContinuationHarness {
  readonly harness: WtScenarioHarness
  readonly conversion: ContinuationConversion
  readonly continuation: MainCopyContinuation
  readonly commitActions: CommitActionsRunner
  readonly ticketCloser: SessionTicketCloser
  readonly agentTasks: AgentTasks
  readonly taskTools: AgentTaskTools
  readonly driver: ScriptedTaskDriver
  readonly worktreeLifecycle: WorktreeLifecycle
  readonly moveCalls: { sessionId: string; step: string }[] = []
  readonly resumeCalls: { sessionId: string; step: string }[] = []
  readonly deliverCalls: { sessionId: string; step: string }[] = []
  readonly resumedAgentTasks: AgentTaskTerminalResume[] = []
  readonly resolveConflictAsRunCalls: { runId: string; parentId: string; path: string; option: string }[] = []
  readonly convertedEvents: { sessionId: string; worktreePath?: string; mainDir: string; ownerDir: string; revisions: readonly number[] }[] = []
  readonly reports: string[] = []
  moveHook: WtContinuationHarnessOptions['move']
  resumeHook: WtContinuationHarnessOptions['resume']
  deliverHook: WtContinuationHarnessOptions['deliver']
  isDirectoryHook: ((path: string) => boolean) | undefined

  constructor(harness: WtScenarioHarness, options: WtContinuationHarnessOptions = {}) {
    this.harness = harness
    const now = options.now ?? (() => Date.now())
    this.moveHook = options.move
    this.resumeHook = options.resume
    this.deliverHook = options.deliver
    this.isDirectoryHook = options.isDirectory

    this.commitActions = new CommitActionsRunner(join(harness.root, 'commit-actions.json'), {
      now,
      report: (message) => { this.reports.push(message) },
    })

    this.conversion = new ContinuationConversion({
      records: harness.records,
      now,
      ...(options.isDirectory === undefined ? {} : { isDirectory: (path) => this.isDirectoryHook!(path) }),
      onConverted: (sessionId, info) => {
        this.convertedEvents.push({ sessionId, ...info })
        if (info.worktreePath !== undefined) this.commitActions.reroot(sessionId, info.worktreePath, info.mainDir)
      },
    })

    this.continuation = new MainCopyContinuation({
      records: harness.records,
      conversion: this.conversion,
      updates: {
        outcomeOf: (sessionId) => this.updateOutcomeOf(sessionId),
        retryUpdate: async (sessionId, continuation) => {
          const ownerDir = continuation.ownerDir ?? continuation.mainDir
          if (!ownerDir) return
          const started = await this.harness.actions.flow.startUpdate(sessionId, ownerDir, 'window', false)
          if (!started.ok)
            await this.harness.records.update(sessionId, (latest) => latest.worktreeOutcome === undefined ? null : {
              ...latest,
              worktreeOutcome: { ...latest.worktreeOutcome, main: 'failed', lines: [...latest.worktreeOutcome.lines, `Main copy update failed: ${started.detail}`] },
            })
        },
      },
      move: async (sessionId, continuation) => {
        this.moveCalls.push({ sessionId, step: continuation.step })
        if (this.moveHook !== undefined) return this.moveHook(sessionId, continuation)
        return { kind: 'moved' }
      },
      resume: async (sessionId, continuation) => {
        this.resumeCalls.push({ sessionId, step: continuation.step })
        if (this.resumeHook !== undefined) return this.resumeHook(sessionId, continuation)
        await harness.records.update(sessionId, (latest) => ({
          ...latest,
          life: 'live',
          endedAt: undefined,
          exitReason: undefined,
        }))
        return { ok: true }
      },
      deliver: async (sessionId, continuation) => {
        this.deliverCalls.push({ sessionId, step: continuation.step })
        if (this.deliverHook !== undefined) return this.deliverHook(sessionId, continuation)
        return { ok: true }
      },
      report: (message) => { this.reports.push(message) },
    })

    this.ticketCloser = new SessionTicketCloser(
      { snapshot: () => this.snapshot() },
      this.commitActions,
    )

    const unreachable = (): never => { throw new Error('Unused WorktreeLifecycle port in continuation harness') }
    this.worktreeLifecycle = new WorktreeLifecycle({
      withControl: (_record, work) => work(),
      dirty: async () => false,
      sync: async () => null,
      records: () => this.harness.records,
      finishers: new Map(),
      actions: async () => this.harness.actions.flow,
      provision: { place: unreachable, create: unreachable, purgeReserved: unreachable },
      changed: () => {},
      stop: async () => ({ ok: true, value: undefined }),
      awaitExit: async () => true,
      refresh: async () => {},
      activityOf: () => 'idle',
      checks: unreachable,
      whileFinishing: async (_id, work) => work(),
      requestCleanup: async () => ({ ok: true, value: undefined }),
      remove: async () => ({ ok: true, value: undefined }),
      mainCopyOf: async () => ({ ok: true, value: this.harness.owner }),
      onQueue: (work) => work(),
      stepOf: () => null,
      workflowOf: () => null,
      actionsOf: () => ({ sections: [] }),
      now,
    })

    const tasksDir = join(harness.root, 'agent-tasks')
    const results = new AgentTaskResults()
    WorktreeAgentTasks.registerResults(results)
    this.driver = new ScriptedTaskDriver('claude', options.onDriverStart ?? (() => {}), undefined, options.onDriverStop)
    this.agentTasks = new AgentTasks({
      drivers: { of: (agentId) => agentId === 'claude' ? this.driver : null },
      results,
      store: new AgentTaskStore(tasksDir, (message) => { this.reports.push(message) }),
      jamatMcp: (task) => ({
        ok: true,
        launch: JamatTools.launchOf(task, {
          tool: { command: process.execPath, prefixArgs: [], env: {} },
          instance: { configIdentity: 'wt-scenario', channel: 'development' },
          environment: process.env,
        }),
      }),
      sessions: {
        terminalOf: ({ taskId }) => {
          const rec = this.harness.records.get(taskId)
          return rec !== null && (rec.life === 'live' || rec.life === 'starting') ? rec.sessionId : null
        },
        resume: async (request) => {
          this.resumedAgentTasks.push(request)
          if (options.onResumeAgentTask !== undefined) return options.onResumeAgentTask(request)
          const existing = this.harness.records.get(request.sessionId)
          if (existing !== null) return { ok: false, detail: `Session ${request.sessionId} exists already` }
          await this.harness.records.put({
            sessionId: request.sessionId,
            kind: 'agent',
            title: request.spec.title,
            createdAt: now(),
            life: 'live',
            binding: null,
            directory: { mode: 'adHoc', path: request.spec.cwd },
            ...(request.spec.link.parentSessionId === null ? {} : {
              scriptOf: {
                sessionId: request.spec.link.parentSessionId,
                phase: 'after',
                scriptId: 'merge-resolve',
                name: 'Conflict merger',
              },
            }),
            agent: {
              agentId: request.spec.agent.agentId,
              launchMode: 'resume',
              nativeSessionId: request.nativeSessionId,
            },
          })
          return { ok: true }
        },
        environmentOf: async () => ({ ok: true, env: {} }),
      },
      onChanged: () => {},
      report: (message) => { this.reports.push(message) },
      now,
    })

    this.taskTools = new AgentTaskTools({
      tasks: this.agentTasks,
      decisions: {
        conflictDecide: async (task, input: JamatConflictDecideInput) => {
          const parentId = task.spec.link.parentSessionId
          if (parentId === null) return { ok: false, detail: 'Task has no parent session' }
          this.resolveConflictAsRunCalls.push({
            runId: task.taskId,
            parentId,
            path: input.path,
            option: input.option,
          })
          const resolved = await this.worktreeLifecycle.resolveConflictAsRun(task.taskId, parentId, {
            path: input.path,
            ...(input.kind === undefined ? {} : { kind: input.kind }),
            option: input.option,
          })
          if (!resolved.ok) return { ok: false, detail: resolved.detail }
          return {
            ok: true,
            text: `Settled ${input.path} with ${input.option}`,
            overrideOptions: resolved.value.sides,
          }
        },
      },
      terminalLive: (taskId) => {
        const rec = this.harness.records.get(taskId)
        return rec !== null && (rec.life === 'live' || rec.life === 'starting')
      },
    })
  }

  /** Mirrors `SessionManager.continuationUpdateOutcome` faithfully. */
  async updateOutcomeOf(sessionId: string): Promise<ContinuationUpdateOutcome> {
    const record = this.harness.records.get(sessionId)
    if (record === null) return { kind: 'failed', reason: `Session ${sessionId} no longer exists` }
    if (record.svnAction !== undefined) {
      if (record.svnAction.needs === undefined) return { kind: 'running' }
      if (record.svnAction.needs.kind === 'svn-failed') return { kind: 'failed', reason: record.svnAction.needs.reason }
      return { kind: 'waiting-person', reason: record.svnAction.needs.reason }
    }
    const landing = LandedRows.landingOf(record)
    if (landing === null) return { kind: 'clean' }
    const holds = await this.harness.actions.landedRows.holds(landing.mainCopy, landing.landed)
    if (holds === true) return { kind: 'clean' }
    if (record.worktreeOutcome?.main === 'failed') {
      const detail = [...record.worktreeOutcome.lines].reverse().find((line) => line.startsWith('Main copy update failed: '))
      return { kind: 'failed', reason: detail ?? 'The main copy update failed' }
    }
    return { kind: 'running' }
  }

  /** Wires `SmokeSvnActions.onTask` and `taskRunOfOverride` to real `AgentTasks`. */
  wireAgentTasksToFinish(): void {
    this.harness.actions.taskRunOfOverride = (runId) => {
      const info = this.agentTasks.list().find((item) => item.taskId === runId)
      if (info === undefined) return null
      const life = info.state === 'starting' ? 'starting'
        : info.state === 'running' || info.state === 'waiting-person' || info.state === 'handed-off' ? 'live'
          : 'ended'
      return {
        life,
        confirmed: info.nativeSessionId !== null,
        createdAt: info.createdAt,
        endedAt: info.endedAt,
      }
    }
    this.harness.actions.onTask = async (spec, runId) => {
      const started = await this.agentTasks.start(spec, { taskId: runId, env: {} })
      if (!started.ok) return { refused: { code: 'op-rejected', detail: started.detail } }
      return { stayLive: true, confirmed: true }
    }
  }

  async advanceAll(): Promise<void> {
    for (const record of this.harness.records.list())
      if (MainCopyContinuation.isAdvancing(record)) await this.continuation.advance(record.sessionId)
  }

  private snapshot(): SessionsSnapshot {
    const sessions: SessionInfo[] = this.harness.records.list().map((record: SessionRecord) => ({
      sessionId: record.sessionId,
      kind: record.kind,
      title: record.title,
      titleParts: { number: null, sessionNumber: null, reference: null, name: record.title },
      tabTitle: record.title,
      directory: record.directory,
      project: { kind: 'adHoc' as const, path: this.harness.owner },
      life: record.life,
      activity: 'idle' as const,
      admits: [],
      ...(record.ticket === undefined ? {} : { ticket: record.ticket }),
      ...(record.continuation === undefined ? {} : { continuation: record.continuation }),
    }) as unknown as SessionInfo)
    return {
      revision: 1,
      reconciled: true,
      host: { presence: 'running', status: 'connected' },
      sessions,
      orphans: [],
    } as unknown as SessionsSnapshot
  }
}
