/**
 * Runs one real agent task on this machine's CLI and login, to prove a driver against the installed
 * runtime (plan 002e: E6 and E15 for Claude, E16 for Codex). It starts no Jamat
 * instance: the task's `jamat-mcp` starts and connects, and a tool call would find no instance to answer it.
 *
 *   pnpm tsx scripts/dev/probe-agent-task.ts claude <empty temporary directory>
 *   pnpm tsx scripts/dev/probe-agent-task.ts codex <empty temporary directory>
 *   pnpm tsx scripts/dev/probe-agent-task.ts antigravity <empty temporary directory>
 *
 * The Codex report line names the `authMethod` of the login (E16). The task's records and driver
 * register stay in `<directory>/.agent-task-probe`.
 */
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { AgentTaskResults } from '../../lib-orchestrator/agentTasks/agentTaskResults'
import { AgentTasks, AgentTaskStore } from '../../lib-orchestrator/agentTasks/agentTasks'
import type { AgentTaskAgentId, AgentTaskEvent, AgentTaskSpec } from '../../lib-orchestrator/agentTasks/agentTasksApi.types'
import { BuiltInDriversView, DriverRegister } from '../../lib-orchestrator/agentTasks/builtInDriversView'
import { ProbeResultKind } from '../../lib-orchestrator/agentTasks/fixtures/probeResultKind'
import { JamatTools } from '../../lib-orchestrator/agentTasks/jamatTools'
import { RunTools } from '../../lib-orchestrator/sessionManager/runToolsView'
import { AntigravityConfigHome } from '../../lib-orchestrator/shared/antigravityConfigHome'

class ProbeAgentTask {
  static readonly agentsConst: readonly AgentTaskAgentId[] = ['claude', 'codex', 'antigravity']
  static readonly stateDirectoryNameConst = '.agent-task-probe'
  static readonly timeoutMillisecondsConst = 5 * 60_000
  static readonly pollMillisecondsConst = 250
  static readonly exitWaitMillisecondsConst = 10_000
  static readonly usageConst = 'Usage: pnpm tsx scripts/dev/probe-agent-task.ts <claude|codex|antigravity> <existing directory>'
  private static readonly repoRootConst = resolve(import.meta.dirname, '..', '..')

  static parse(argv: readonly string[]): { ok: true; agentId: AgentTaskAgentId; directory: string } | { ok: false; detail: string } {
    if (argv.length !== 2) return { ok: false, detail: `Expected 2 arguments, got ${argv.length}` }
    const [agent, path] = argv as [string, string]
    const agentId = ProbeAgentTask.agentsConst.find((one) => one === agent)
    if (agentId === undefined) return { ok: false, detail: `Unknown agent ${JSON.stringify(agent)}; the probe runs ${ProbeAgentTask.agentsConst.join(', ')}` }
    const directory = resolve(path)
    if (!existsSync(directory) || !statSync(directory).isDirectory()) return { ok: false, detail: `Not an existing directory: ${directory}` }
    return { ok: true, agentId, directory }
  }

  static async run(argv: readonly string[]): Promise<number> {
    const parsed = ProbeAgentTask.parse(argv)
    if (!parsed.ok) {
      console.error(`${parsed.detail}\n${ProbeAgentTask.usageConst}`)
      return 2
    }
    const state = join(parsed.directory, ProbeAgentTask.stateDirectoryNameConst)
    const report = (message: string): void => console.log(`report  ${message}`)
    const register = BuiltInDriversView.register(state, report)
    console.log(`swept   ${await register.sweep()} driver processes`)
    const results = new AgentTaskResults()
    results.register(ProbeResultKind.nameConst, ProbeResultKind.schemaConst)
    const runTools = new RunTools({ resourcesRoot: null, applicationRoot: ProbeAgentTask.repoRootConst, environment: process.env })
    const drivers = BuiltInDriversView.create({
      register,
      environment: process.env,
      directory: state,
      antigravityStore: () => AntigravityConfigHome.resolve(),
      node: () => runTools.node(),
      report,
    })
    await drivers.prepare()
    const tasks = new AgentTasks({
      drivers,
      results, store: new AgentTaskStore(state, report),
      jamatMcp: (task) => {
        const tool = runTools.jamatMcp()
        return tool.ok
          ? { ok: true, launch: JamatTools.launchOf(task, { tool, instance: { configIdentity: 'agent-task-probe', channel: 'development' }, environment: process.env }) }
          : tool
      },
      onChanged: () => undefined, report,
    })
    const taskId = `probe-${Date.now()}`
    const started = await tasks.start(ProbeAgentTask.specOf(parsed.agentId, parsed.directory), { taskId, env: ProbeAgentTask.environment() })
    if (!started.ok) {
      console.log(`refused ${started.code}: ${started.detail}`)
      return 1
    }
    const timer = setTimeout(() => { void tasks.cancelAll('consumer') }, ProbeAgentTask.timeoutMillisecondsConst)
    let seq = 0
    const ended = tasks.whenEnded(taskId)
    for (let done = false; !done;) {
      done = await Promise.race([ended.then(() => true), new Promise<false>((resolvePoll) => setTimeout(() => resolvePoll(false), ProbeAgentTask.pollMillisecondsConst))])
      seq = await ProbeAgentTask.print(tasks, taskId, seq)
      await ProbeAgentTask.answerPending(tasks, taskId)
    }
    clearTimeout(timer)
    await tasks.flush()
    await ProbeAgentTask.print(tasks, taskId, seq)
    const info = tasks.info(taskId)
    console.log(`outcome ${info?.outcome?.kind ?? 'none'} ${JSON.stringify(info?.outcome ?? null)}`)
    // The entry leaves the register when the process exits, which the end of the task does not wait for.
    for (let waited = 0; ProbeAgentTask.registered(state) > 0 && waited < ProbeAgentTask.exitWaitMillisecondsConst; waited += ProbeAgentTask.pollMillisecondsConst)
      await new Promise((resolveWait) => setTimeout(resolveWait, ProbeAgentTask.pollMillisecondsConst))
    console.log(`drivers ${ProbeAgentTask.registered(state)} left in the register`)
    return info?.outcome?.kind === 'completed' ? 0 : 1
  }

  private static specOf(agentId: AgentTaskAgentId, directory: string): AgentTaskSpec {
    return {
      kind: 'ticket-triage', title: 'Agent task probe', agent: { agentId, accountId: 'main' }, conversation: { mode: 'new' },
      cwd: directory, readableDirs: [], questions: true, tools: [], input: 'trusted', result: { kind: ProbeResultKind.nameConst },
      prompt: 'This is a connectivity probe of Jamat. Do not call any tool and do not ask a question. '
        + 'Finish at once with the structured result whose answer is "ok".',
      policy: { shell: 'deny', writes: 'none', approvals: 'ask' }, link: { parentSessionId: 'agent-task-probe', terminal: {} },
    }
  }

  private static environment(): Record<string, string> {
    return Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined))
  }

  private static async print(tasks: AgentTasks, taskId: string, afterSeq: number): Promise<number> {
    let seq = afterSeq
    for (;;) {
      const page = await tasks.read(taskId, seq)
      if (page === null || page.events.length === 0) return seq
      for (const event of page.events) console.log(`event   ${event.seq} ${ProbeAgentTask.lineOf(event)}`)
      seq = page.events.at(-1)!.seq
    }
  }

  private static lineOf(event: AgentTaskEvent): string {
    const { seq: _seq, at: _at, ...body } = event
    return JSON.stringify(body).slice(0, 400)
  }

  /**
   * The probe asks nothing of the model; a request it makes anyway is answered so the run cannot hang:
   * a permission is denied.
   */
  private static async answerPending(tasks: AgentTasks, taskId: string): Promise<void> {
    for (const request of tasks.info(taskId)?.pending ?? []) {
      const kind = request.kind
      if (kind === 'permission') await tasks.command(taskId, { kind: 'permission', requestId: request.requestId, allow: false }, 'cli')
      else if (kind === 'question') await tasks.command(taskId, { kind: 'answer', requestId: request.requestId, text: 'No questions in a probe; finish now.' }, 'cli')
      else throw new Error(`Unknown pending request: ${JSON.stringify(kind satisfies never)}`)
    }
  }

  private static registered(state: string): number {
    const file = join(state, DriverRegister.fileNameConst)
    if (!existsSync(file)) return 0
    const entries: unknown = JSON.parse(readFileSync(file, 'utf8'))
    return Array.isArray(entries) ? entries.length : 0
  }
}

void ProbeAgentTask.run(process.argv.slice(2)).then((code) => { process.exitCode = code }, (error: unknown) => {
  console.error(error instanceof Error ? error.stack : String(error))
  process.exitCode = 1
})
