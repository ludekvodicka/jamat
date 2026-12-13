import type { AgentTaskDriver, AgentTaskDriverCapabilities, AgentTaskDriverHandle, AgentTaskDriverRegistry, AgentTaskDriverRun,
  AgentTaskSink, AgentTaskTurn, JamatMcpLaunch } from '../agentTaskDriver.types'
import type { AgentTaskAgentId, AgentTaskErrorKind, AgentTaskSpec } from '../agentTasksApi.types'

/** A driver the tests steer by hand: it records every run and turn and reports what the test tells it. */
export class FakeDriver implements AgentTaskDriver {
  static readonly allCapabilitiesConst: AgentTaskDriverCapabilities = {
    efforts: ['low', 'medium', 'high'], result: 'native', fork: true, forkStored: false, terminalTools: true,
    enforces: { shellDeny: true, shellAsk: true, writesNone: true, writePaths: true },
  }

  readonly agentId: AgentTaskAgentId
  readonly capabilities: AgentTaskDriverCapabilities
  /** `graces` holds the grace of every stop, in order. */
  readonly runs: { run: AgentTaskDriverRun; sink: AgentTaskSink; turns: AgentTaskTurn[]; stopped: number; interrupted: number; graces: number[] }[]
  unavailable: { error: AgentTaskErrorKind; detail: string } | null
  startError: Error | null
  stopAnswer: boolean
  forkStoredHandler: ((input: { nativeSessionId: string; cwd: string }) => Promise<{ ok: true; nativeSessionId: string } | { ok: false; detail: string }>) | null

  constructor(agentId: AgentTaskAgentId = 'claude', capabilities: Partial<AgentTaskDriverCapabilities> = {}) {
    this.agentId = agentId
    this.capabilities = { ...FakeDriver.allCapabilitiesConst, ...capabilities }
    this.runs = []
    this.unavailable = null
    this.startError = null
    this.stopAnswer = true
    this.forkStoredHandler = null
  }

  static registry(...drivers: FakeDriver[]): AgentTaskDriverRegistry {
    return { of: (agentId) => drivers.find((driver) => driver.agentId === agentId) ?? null }
  }

  /** A `jamat-mcp` launch that names the task and its tools, so a test can read what the driver got. */
  static jamatMcp(task: { taskId: string; tools: readonly string[] }): { ok: true; launch: JamatMcpLaunch } {
    return { ok: true, launch: { command: 'jamat-mcp', args: ['--task', task.taskId, '--tools', task.tools.join(',')], env: {} } }
  }

  static spec(overrides: Partial<AgentTaskSpec> = {}): AgentTaskSpec {
    return {
      kind: 'git-merge-resolver', title: 'Resolve merge feature', agent: { agentId: 'claude', accountId: 'main' },
      conversation: { mode: 'new' }, cwd: process.platform === 'win32' ? 'C:\\work' : '/work', readableDirs: [], prompt: 'Resolve it',
      questions: true, tools: [], policy: { shell: 'allow', writes: 'any', approvals: 'ask' }, result: null, input: 'trusted',
      link: { parentSessionId: 'parent-1', terminal: {} }, ...overrides,
    }
  }

  async availability(_spec: AgentTaskSpec): Promise<{ error: AgentTaskErrorKind; detail: string } | null> {
    return this.unavailable
  }

  async start(run: AgentTaskDriverRun, sink: AgentTaskSink): Promise<AgentTaskDriverHandle> {
    if (this.startError !== null) throw this.startError
    const entry = { run, sink, turns: [run.turn], stopped: 0, interrupted: 0, graces: [] as number[] }
    this.runs.push(entry)
    return {
      nextTurn: async (turn) => { entry.turns.push(turn) },
      interrupt: async () => { entry.interrupted += 1 },
      stop: async (graceMilliseconds) => {
        entry.stopped += 1
        entry.graces.push(graceMilliseconds)
        return this.stopAnswer
      },
    }
  }

  async forkStored(input: { nativeSessionId: string; cwd: string }): Promise<{ ok: true; nativeSessionId: string } | { ok: false; detail: string }> {
    if (this.forkStoredHandler !== null) return this.forkStoredHandler(input)
    return { ok: true, nativeSessionId: `fork-${input.nativeSessionId}` }
  }

  /** The newest run, which a test steers through its sink. */
  last(): FakeDriver['runs'][number] {
    const run = this.runs.at(-1)
    if (run === undefined) throw new Error('The fake driver has not started')
    return run
  }
}
