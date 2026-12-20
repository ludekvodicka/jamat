import { AgentTaskResults } from '../../../lib-orchestrator/agentTasks/agentTaskResults'
import { AgentTaskOwners, type AgentTaskTerminal } from '../../../lib-orchestrator/agentTasks/agentTaskOwners'
import { AgentTasks, AgentTaskStore, type AgentTaskSessionsPort } from '../../../lib-orchestrator/agentTasks/agentTasks'
import { AgentTaskTools, type AgentTaskDecisionPort } from '../../../lib-orchestrator/agentTasks/agentTaskTools'
import { BuiltInDriversView, type DriverRegister } from '../../../lib-orchestrator/agentTasks/builtInDriversView'
import { JamatTools } from '../../../lib-orchestrator/agentTasks/jamatTools'
import { AntigravityConfigHome } from '../../../lib-orchestrator/shared/antigravityConfigHome'
import type { RuntimeChannel } from '../../../lib-orchestrator/shared/configIdentity.types'
import type { RunTools } from '../../../lib-orchestrator/sessionManager/runToolsView'
import type { SessionManager } from '../../../lib-orchestrator/sessionManager/sessionManager'

export interface AgentTasksCompositionDeps {
  /** `OrchestratorPaths.agentTasksDirectory`: the task records and the driver register. */
  directory: string
  instance: { configIdentity: string; channel: RuntimeChannel }
  /** The orchestrator's environment: where drivers find their CLI and `jamat-mcp` its state directory. */
  environment: NodeJS.ProcessEnv
  runTools: Pick<RunTools, 'jamatMcp' | 'node'>
  /** Where a merger's decisions and the person's overrides take effect: the SVN conflicts of the session manager (D16). */
  conflicts: Pick<SessionManager, 'resolveConflictAsRun' | 'overrideConflict'>
  /**
   * The PTY sessions of this client, read at every use: who owns a conversation (D13), and whether a
   * hand-off terminal lives, which is all a handed-off task's token holds by (D9).
   */
  terminals(): readonly AgentTaskTerminal[]
  /** The hand-off PTY and the environment of a continued task, both the session manager's. */
  sessions: Pick<AgentTaskSessionsPort, 'resume' | 'environmentOf'>
  /** Optional configured language appended once to every started task's prompt. */
  agentLanguage?(): string | undefined
  /** One call per change of a task's state, requests, decisions or outcome (D18). */
  changed(taskId: string): void
  report(message: string): void
  log(line: string): void
}

export interface AgentTasksParts {
  register: Pick<DriverRegister, 'sweep'>
  tasks: AgentTasks
  tools: AgentTaskTools
  results: AgentTaskResults
  decisions: AgentTaskDecisionPort
  prepareDrivers?(): Promise<void>
  log(line: string): void
}

/**
 * The orchestrator's ownership of agent tasks (D6): it builds the layer on the built-in drivers,
 * sweeps the driver processes a crash left behind before any task loads, and interrupts every live
 * task in the quit drain so Continue works after the next start.
 */
export class AgentTasksComposition {
  readonly tasks: AgentTasks
  readonly tools: AgentTaskTools
  /** A consumer registers its result kind here before its first start. */
  readonly results: AgentTaskResults
  /** The consumer side of `conflict_decide` and of the window's override. */
  readonly decisions: AgentTaskDecisionPort
  private readonly register: Pick<DriverRegister, 'sweep'>
  private readonly prepareDrivers: (() => Promise<void>) | undefined
  private readonly log: (line: string) => void

  constructor(parts: AgentTasksParts) {
    this.register = parts.register
    this.tasks = parts.tasks
    this.tools = parts.tools
    this.results = parts.results
    this.decisions = parts.decisions
    this.prepareDrivers = parts.prepareDrivers
    this.log = parts.log
  }

  static create(deps: AgentTasksCompositionDeps): AgentTasksComposition {
    const register = BuiltInDriversView.register(deps.directory, deps.report)
    const results = new AgentTaskResults()
    const owners = new AgentTaskOwners(deps.terminals)
    const drivers = BuiltInDriversView.create({
      register,
      environment: deps.environment,
      directory: deps.directory,
      antigravityStore: () => AntigravityConfigHome.resolve(),
      node: () => deps.runTools.node(),
      report: deps.report,
    })
    const tasks = new AgentTasks({
      drivers,
      results,
      store: new AgentTaskStore(deps.directory, deps.report),
      jamatMcp: (task) => {
        const tool = deps.runTools.jamatMcp()
        return tool.ok ? { ok: true, launch: JamatTools.launchOf(task, { tool, instance: deps.instance, environment: deps.environment }) } : tool
      },
      sessions: {
        terminalOf: (task) => owners.terminalOf(task),
        resume: (request) => deps.sessions.resume(request),
        environmentOf: (spec, taskId) => deps.sessions.environmentOf(spec, taskId),
      },
      agentLanguage: deps.agentLanguage,
      onChanged: deps.changed,
      report: deps.report,
    })
    const decisions = AgentTasksComposition.decisionsOf(deps.conflicts)
    const tools = new AgentTaskTools({ tasks, decisions, terminalLive: (taskId) => owners.terminalLive(taskId) })
    return new AgentTasksComposition({
      register, tasks, tools, results, decisions,
      prepareDrivers: () => drivers.prepare(),
      log: deps.log,
    })
  }

  /**
   * A merger's `conflict_decide` settles its parent's path only while it is that Finish's live merger
   * (D16); the answer names what is left and the sides the person may choose instead. An override puts
   * a saved side back, for the merger run the decision came from.
   */
  static decisionsOf(conflicts: AgentTasksCompositionDeps['conflicts']): AgentTaskDecisionPort {
    return {
      conflictDecide: async (task, input) => {
        if (task.spec.link.parentSessionId === null) return { ok: false, detail: 'The agent task has no parent session' }
        const resolved = await conflicts.resolveConflictAsRun(task.taskId, task.spec.link.parentSessionId,
          { path: input.path, ...input.kind === undefined ? {} : { kind: input.kind }, option: input.option })
        if (!resolved.ok) return { ok: false, detail: resolved.detail }
        const left = resolved.value.left
        return { ok: true, text: `${resolved.value.path} is ${resolved.value.state}; ${left} ${left === 1 ? 'path is' : 'paths are'} left`,
          overrideOptions: resolved.value.sides }
      },
      conflictOverride: async (task, decision, option) => {
        const overridden = await conflicts.overrideConflict(task.parentSessionId, { runId: task.taskId, path: decision.subject, side: option })
        return overridden.ok ? { ok: true } : { ok: false, detail: overridden.detail }
      },
    }
  }

  /** Before any task loads, the survivors of a crashed run go; then the records load and drivers prepare (D6, D7). */
  async start(): Promise<void> {
    const swept = await this.register.sweep()
    const loaded = await this.tasks.load()
    await this.prepareDrivers?.()
    this.log(`Agent tasks: swept ${swept} driver processes, loaded ${loaded.records.length} tasks`)
  }

  /** The quit drain: every live task is ended as `interrupted` in parallel, then everything queued is written. */
  async stop(): Promise<void> {
    await this.tasks.cancelAll('quit')
    await this.tasks.flush()
  }
}
