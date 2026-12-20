import { resolve } from 'node:path'
import { z } from 'zod'
import type { AgentTasks } from '../agentTasks/agentTasks'
import type { AgentTaskDriverCapabilities } from '../agentTasks/agentTaskDriver.types'
import type { AgentTaskResults } from '../agentTasks/agentTaskResults'
import { AgentTaskSpecCheck } from '../agentTasks/agentTaskSpecCheck'
import { AgentTaskStates } from '../agentTasks/agentTaskStates'
import type { AgentTaskAgentId, AgentTaskSpec } from '../agentTasks/agentTasksApi.types'
import { PathCompare } from '../shared/pathCompare'
import type { SessionsOpResult } from '../sessionManager/sessionManagerApi.types'
import type { SessionLife, SessionRecord } from '../sessionManager/worktreeSessionRecords'
import { AgentPresets, LaunchPlanner } from '../sessionManager/worktreeSessionRuntime'
import type { AgentTaskRunState } from '../sessionManager/worktreeSessionScripts'

/**
 * A run that is an agent task, read the way its readers read a run record: `life` as a record's
 * life, `confirmed` once the task named its conversation, and its times.
 */
export interface AgentTaskRunRead {
  life: Extract<SessionLife, 'starting' | 'live' | 'ended'>
  confirmed: boolean
  createdAt: number
  endedAt: number | null
}

/** The task-run state reader: null when no agent task has the id. A record holding the id is read first. */
export type AgentTaskRunReader = (runId: string) => AgentTaskRunRead | null

/** What the session lifecycle needs of the agent task facade (D8), and the tools a hand-off terminal keeps (D13). */
export type WorktreeAgentTasksPort = Pick<AgentTasks, 'start' | 'list' | 'info' | 'command' | 'capabilitiesOf' | 'terminalToolsOf' | 'forkStored'>

/** A fresh task a proposal tries after the parent's own agent (D15): the agent and the account chosen for it. */
export interface WorktreeAgentTaskFallback {
  agentId: AgentTaskAgentId
  accountId: string
}

/** What a proposal reads of this machine: the drivers, the agent settings and the fallback tasks (D15). */
export interface WorktreeAgentTaskChoice {
  /** Null when no driver of that agent runs tasks. */
  capabilitiesOf(agentId: AgentTaskAgentId): AgentTaskDriverCapabilities | null
  effortFor(agentId: AgentTaskAgentId): string | undefined
  yoloFor(agentId: AgentTaskAgentId): boolean
  /** Whether the conversation to fork exists on disk; omitted in tests where every confirmed id exists. */
  hasConversation?(input: { agentId: AgentTaskAgentId; accountId: string; cwd: string; nativeSessionId: string }): Promise<boolean>
  /**
   * The fresh tasks to try, in order, when the parent's own agent cannot take the task. Read only
   * then: the read asks the account broker, which logs every pick.
   */
  fallbacks(): Promise<readonly WorktreeAgentTaskFallback[]>
}

/** Everything of a spec but whom it runs on; the proposal adds that. */
export type WorktreeAgentTaskDraft = Omit<AgentTaskSpec, 'agent' | 'conversation'>

export type WorktreeAgentTaskProposal =
  | { ok: true; value: Pick<AgentTaskSpec, 'agent' | 'conversation'> }
  /** The consumer's manual path; each refused option says why, and a session without an agent names none. */
  | { ok: false; reasons: readonly string[] }

/** What a consumer starts and reads its task runs through; the session lifecycle composes the environment. */
export interface WorktreeTaskRuns {
  choice(): Promise<WorktreeAgentTaskChoice>
  /** Starts the task under the consumer's run id, which the consumer wrote to its pointer first (D8). */
  startRun(spec: AgentTaskSpec, runId: string): Promise<SessionsOpResult<{ sessionId: string }>>
  runOf: AgentTaskRunReader
}

/**
 * The worktree consumers' side of agent tasks: whom a task runs on (D15), how a task run reads as a
 * run, and the result kinds they register.
 */
export class WorktreeAgentTasks {
  static readonly gitMergeResolutionKindConst = 'git-merge-resolution'
  static readonly gitMergeResolutionConst = z.object({
    summary: z.string().min(1).max(4_000),
    resolvedPaths: z.array(z.string().min(1).max(1_000)).max(1_000),
  })
  /** The SVN resolver of an UPDATE: the files it settled and what the person should know. Jamat still checks the markers itself. */
  static readonly svnResolutionKindConst = 'svn-resolution'
  static readonly svnResolutionConst = z.object({
    resolvedPaths: z.array(z.string().min(1).max(1_000)).max(1_000),
    notes: z.string().max(4_000),
  })

  /** The SVN merger of a Finish: its summary; each path's decision and reason came through `conflict_decide`. */
  static readonly svnMergeSummaryKindConst = 'svn-merge-summary'
  static readonly svnMergeSummaryConst = z.object({ summary: z.string().min(1).max(4_000) })

  /** The composition registers these once, before the first start. */
  static registerResults(results: Pick<AgentTaskResults, 'register'>): void {
    results.register(WorktreeAgentTasks.gitMergeResolutionKindConst, WorktreeAgentTasks.gitMergeResolutionConst)
    results.register(WorktreeAgentTasks.svnResolutionKindConst, WorktreeAgentTasks.svnResolutionConst)
    results.register(WorktreeAgentTasks.svnMergeSummaryKindConst, WorktreeAgentTasks.svnMergeSummaryConst)
  }

  static noTasks(): null {
    return null
  }

  static readerOf(tasks: ReadonlyMap<string, AgentTaskRunState>): AgentTaskRunReader {
    return (runId) => WorktreeAgentTasks.runOf(tasks.get(runId) ?? null)
  }

  static runOf(task: AgentTaskRunState | null): AgentTaskRunRead | null {
    if (task === null) return null
    return {
      life: task.state === 'starting' ? 'starting' : AgentTaskStates.live(task.state) ? 'live' : 'ended',
      confirmed: task.nativeSessionId !== null,
      createdAt: task.createdAt,
      endedAt: task.endedAt,
    }
  }

  /** The life of a run: its record first, its task second; undefined when neither knows the id. */
  static lifeOf(record: Pick<SessionRecord, 'life'> | null, task: AgentTaskRunRead | null): SessionLife | undefined {
    return record?.life ?? task?.life
  }

  /** The agents a fresh fallback task runs on, in the order the account broker is asked for them (D15). */
  static readonly fallbackAgentsConst = ['claude', 'codex'] as const satisfies readonly AgentTaskAgentId[]

  /**
   * D15, in order: a fork of the parent's conversation on its agent and profile when it ran in the
   * task's directory and that driver takes the spec; a new task on the parent's agent; a new task on
   * each fallback the choice names (Claude and Codex, the one with a free account first), the
   * parent's own agent left out. Effort comes from the agent settings when the driver knows it, the
   * model from the parent record. A session without an agent proposes what `withoutAgent` says:
   * nothing (the Git merge resolver), or the fallbacks (the SVN resolver, merger and wait helper).
   */
  static async propose(record: SessionRecord, draft: WorktreeAgentTaskDraft, choice: WorktreeAgentTaskChoice,
    withoutAgent: 'nothing' | 'fallback' = 'nothing'): Promise<WorktreeAgentTaskProposal> {
    const parent = record.kind === 'agent' ? record.agent : undefined
    if (parent === undefined)
      switch (withoutAgent) {
        case 'nothing': return { ok: false, reasons: [] }
        case 'fallback': return WorktreeAgentTasks.fallback(draft, choice, null, [])
        default: throw new Error(`Unknown proposal without an agent: ${JSON.stringify(withoutAgent satisfies never)}`)
      }
    const reasons: string[] = []
    const agentId = parent.agentId
    const capabilities = choice.capabilitiesOf(agentId)
    if (capabilities === null) reasons.push(`no ${agentId} driver runs agent tasks`)
    else {
      const agent = WorktreeAgentTasks.agentOf(agentId, parent.accountId ?? 'main', parent.model, capabilities, choice)
      if (parent.nativeSessionId === undefined) reasons.push(`the ${agentId} conversation was never named, so it cannot be forked`)
      else if (AgentPresets.mintsNativeSessionId({ agentId, mode: parent.launchMode }) && parent.nativeSessionIdSource === undefined)
        reasons.push(`the ${agentId} conversation was never confirmed, so it cannot be forked`)
      else if (!WorktreeAgentTasks.ranIn(record, draft.cwd)) reasons.push(`the session did not run in ${draft.cwd}, so its conversation is not forked`)
      else if (choice.hasConversation !== undefined
        && !await choice.hasConversation({ agentId, accountId: agent.accountId, cwd: draft.cwd, nativeSessionId: parent.nativeSessionId }))
        reasons.push(`the ${agentId} conversation ${parent.nativeSessionId} has no transcript on disk, so it cannot be forked`)
      else {
        const fork = WorktreeAgentTasks.checked(draft, { agent, conversation: { mode: 'fork', nativeSessionId: parent.nativeSessionId } }, capabilities)
        if (fork.ok) return fork
        reasons.push(`a fork on ${agentId}: ${fork.reason}`)
      }
      const fresh = WorktreeAgentTasks.checked(draft, { agent, conversation: { mode: 'new' } }, capabilities)
      if (fresh.ok) return fresh
      reasons.push(`a new ${agentId} task: ${fresh.reason}`)
    }
    return WorktreeAgentTasks.fallback(draft, choice, agentId, reasons)
  }

  /** A new task on each fallback in order, after the refusals `reasons` named; `asked` was tried already. */
  private static async fallback(draft: WorktreeAgentTaskDraft, choice: WorktreeAgentTaskChoice, asked: AgentTaskAgentId | null,
    reasons: readonly string[]): Promise<WorktreeAgentTaskProposal> {
    const refused = [...reasons]
    for (const fallback of await choice.fallbacks()) {
      if (fallback.agentId === asked) continue
      const capabilities = choice.capabilitiesOf(fallback.agentId)
      if (capabilities === null) {
        refused.push(`no ${fallback.agentId} driver runs agent tasks`)
        continue
      }
      const fresh = WorktreeAgentTasks.checked(draft,
        { agent: WorktreeAgentTasks.agentOf(fallback.agentId, fallback.accountId, undefined, capabilities, choice), conversation: { mode: 'new' } }, capabilities)
      if (fresh.ok) return fresh
      refused.push(`a new ${fallback.agentId} task: ${fresh.reason}`)
    }
    return { ok: false, reasons: refused }
  }

  /** The words a manual path adds for a refused proposal; empty for a session without an agent. */
  static reasonsOf(proposal: Extract<WorktreeAgentTaskProposal, { ok: false }>): string {
    return proposal.reasons.length === 0 ? '' : ` No agent task could take it: ${proposal.reasons.join('; ')}.`
  }

  /**
   * Stops a run that is an agent task: the task is cancelled by its consumer, true once it ended.
   * Null when a record holds the id (a hand-off terminal, stopped as a session) or no task has it.
   */
  static async cancelRun(tasks: Pick<WorktreeAgentTasksPort, 'info' | 'command'> | null, runId: string, recorded: boolean): Promise<boolean | null> {
    if (recorded || tasks === null || tasks.info(runId) === null) return null
    await tasks.command(runId, { kind: 'cancel' }, 'jamat')
    const state = tasks.info(runId)?.state
    return state !== undefined && !AgentTaskStates.live(state)
  }

  private static agentOf(agentId: AgentTaskAgentId, accountId: string, model: string | undefined, capabilities: AgentTaskDriverCapabilities,
    choice: WorktreeAgentTaskChoice): AgentTaskSpec['agent'] {
    const effort = choice.effortFor(agentId)
    return { agentId, accountId, ...model === undefined ? {} : { model },
      ...effort === undefined || !capabilities.efforts.includes(effort) ? {} : { effort } }
  }

  private static checked(draft: WorktreeAgentTaskDraft, whom: Pick<AgentTaskSpec, 'agent' | 'conversation'>,
    capabilities: AgentTaskDriverCapabilities): { ok: true; value: Pick<AgentTaskSpec, 'agent' | 'conversation'> } | { ok: false; reason: string } {
    const problem = AgentTaskSpecCheck.problemOf({ ...draft, ...whom }, capabilities)
    return problem === null ? { ok: true, value: whom } : { ok: false, reason: problem.detail }
  }

  /**
   * Write policy of each worktree agent role (D30, S22, WS-AGT-15): a merger or resolver may write
   * only its conflicted files inside `root`; a helper may write only beneath `root`; everything else is denied.
   */
  static writePolicyOf(role: 'merger' | 'resolver' | 'helper', root: string, conflicted: readonly string[]): { allow: readonly string[]; deny: readonly string[] } {
    switch (role) {
      case 'merger': case 'resolver': return { allow: conflicted.map((path) => resolve(root, path)), deny: ['**'] }
      case 'helper': return { allow: [`${root}/**`], deny: ['**'] }
      default: throw new Error(`Unknown agent role: ${JSON.stringify(role satisfies never)}`)
    }
  }

  private static ranIn(record: SessionRecord, cwd: string): boolean {
    const recorded = record.transcriptCwd ?? LaunchPlanner.cwdOf(record)
    return PathCompare.comparable(recorded) === PathCompare.comparable(cwd)
  }
}
