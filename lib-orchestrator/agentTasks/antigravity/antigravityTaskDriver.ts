import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { AgentCommandView, type AgentCommand } from '../../sessionManager/agentCommandView'
import { ErrorText } from '../../shared/errorText'
import type { AgentTaskDriver, AgentTaskDriverCapabilities, AgentTaskDriverHandle, AgentTaskDriverRun, AgentTaskSink } from '../agentTaskDriver.types'
import type { AgentTaskErrorKind, AgentTaskSpec } from '../agentTasksApi.types'
import { JamatTools } from '../jamatTools'
import { DriverProcess } from '../shared/driverProcess'
import type { DriverRegister } from '../shared/driverRegister'
import { JsonRpcLines } from '../shared/jsonRpcLines'
import { AntigravityAcp } from './antigravityAcp'
import { AntigravityPolicyHook, type AntigravityNodeRuntime } from './antigravityPolicyHook'

export interface AntigravityTaskDriverOptions {
  register: DriverRegister
  /** Where `agy` is looked up: the orchestrator's environment. */
  environment: NodeJS.ProcessEnv
  /** The agent tasks directory; holds `<dir>/antigravity-gemini` and per-task policy and decision logs. */
  directory: string
  /** The person's agy store, `AntigravityConfigHome.resolve()`. */
  antigravityStore: () => string
  /** The Node runtime used to execute the Jamat `PreToolUse` hook script. */
  node: () => AntigravityNodeRuntime
  report(message: string): void
  /** Injected by tests. */
  spawn?: typeof spawn
  loadTimeoutMilliseconds?: number
  forkTimeoutMilliseconds?: number
  command?(environment: NodeJS.ProcessEnv): Promise<AgentCommand | null>
  /** Injected by tests to control hook readiness without spawning Node. */
  hook?: AntigravityPolicyHook
}

/**
 * agy over `agy acp`, for every task (D5; `agy -p` reads no prompt from stdin, E12 false on agy 1.5.25).
 * An agy task runs on the one active login; removed provider keys are the subscription guard (D3), and
 * an account switch cancels live agy tasks before the credential write. Write and shell-deny policies
 * are enforced by a Jamat `PreToolUse` hook (`AntigravityPolicyHook`, D1-D4) passed via `--gemini-dir`
 * while conversations stay in the person's store via a relative `--app-data-dir`. When the hook is
 * not ready, restricted capabilities stay false so specs with shell deny, writes none or a write path
 * set are refused before spawn (`policy-unenforceable`).
 */
export class AntigravityTaskDriver implements AgentTaskDriver {
  /** ACP's `thought_level` options of agy 1.5.25. */
  static readonly effortsConst: readonly string[] = ['low', 'medium', 'high', 'xhigh']
  static readonly geminiDirectoryNameConst = 'antigravity-gemini'

  readonly agentId = 'antigravity'
  private readonly options: AntigravityTaskDriverOptions
  private readonly directory: string
  private readonly hook: AntigravityPolicyHook
  private readonly spawnImpl: typeof spawn
  private readonly command: (environment: NodeJS.ProcessEnv) => Promise<AgentCommand | null>

  constructor(options: AntigravityTaskDriverOptions) {
    this.options = options
    this.directory = options.directory
    this.hook = options.hook ?? new AntigravityPolicyHook({
      directory: join(options.directory, AntigravityTaskDriver.geminiDirectoryNameConst),
      storeHome: options.antigravityStore,
      node: options.node,
      report: options.report,
    })
    this.spawnImpl = options.spawn ?? spawn
    this.command = options.command ?? ((environment) => AgentCommandView.resolve('agy', environment))
  }

  get capabilities(): AgentTaskDriverCapabilities {
    const enforced = this.hook.ready
    return {
      efforts: AntigravityTaskDriver.effortsConst,
      result: 'tool',
      fork: true,
      forkStored: true,
      terminalTools: false,
      enforces: { shellDeny: enforced, shellAsk: true, writesNone: enforced, writePaths: enforced },
    }
  }

  /** Writes and verifies the Jamat `PreToolUse` hook once at driver startup. */
  prepare(): Promise<boolean> {
    return this.hook.prepare()
  }

  async availability(spec: AgentTaskSpec): Promise<{ error: AgentTaskErrorKind; detail: string } | null> {
    try {
      if (await this.command(this.options.environment) === null)
        return { error: 'cli-missing', detail: 'agy was not found on PATH' }
    } catch (error) {
      return { error: 'cli-missing', detail: ErrorText.of(error) }
    }
    const restricted = spec.policy.shell === 'deny' || spec.policy.writes !== 'any'
    if (!await this.hook.prepare() && restricted)
      return { error: 'policy-unenforceable', detail: 'The Jamat policy hook for agy is not ready' }
    return null
  }

  async start(run: AgentTaskDriverRun, sink: AgentTaskSink): Promise<AgentTaskDriverHandle> {
    const agy = await this.command(this.options.environment)
    if (agy === null) throw new Error('agy was not found on PATH')
    if (run.signal?.aborted) return { nextTurn: async () => undefined, interrupt: async () => undefined, stop: async () => true }
    const report = (message: string): void => this.options.report(`Agent task ${run.taskId}: ${message}`)
    const flags = this.hook.launchArgs()
    const taskDirectory = join(this.directory, run.taskId)
    const decisionLog = join(taskDirectory, AntigravityPolicyHook.decisionsFileNameConst)
    const policyEnv = await this.hook.writePolicy(taskDirectory, {
      shell: run.spec.policy.shell,
      writes: run.spec.policy.writes,
      cwd: run.spec.cwd,
      readableDirs: run.spec.readableDirs,
      decisionLog,
    })
    const env = { ...run.env, ...policyEnv }
    const server = await DriverProcess.spawn({ taskId: run.taskId, command: agy.command, args: [...agy.prefixArgs, 'acp', ...(flags ?? [])], cwd: run.spec.cwd,
      env }, this.options.register, this.spawnImpl)
    const acp = new AntigravityAcp({ run, sink, server, report, jamatTools: JamatTools.allowedFor(run.spec, this.capabilities),
      decisionLog: flags === null ? null : decisionLog,
      loadTimeoutMilliseconds: this.options.loadTimeoutMilliseconds })
    await acp.open()
    return acp.handle()
  }

  /** Forks a stored conversation on the person's default store (no `--gemini-dir`, no prompt, D7). */
  async forkStored(input: { nativeSessionId: string; cwd: string }): Promise<{ ok: true; nativeSessionId: string } | { ok: false; detail: string }> {
    let agy: AgentCommand | null
    try {
      agy = await this.command(this.options.environment)
    } catch (error) {
      return { ok: false, detail: ErrorText.of(error) }
    }
    if (agy === null) return { ok: false, detail: 'agy was not found on PATH' }
    const env = Object.fromEntries(Object.entries(this.options.environment).filter((entry): entry is [string, string] => entry[1] !== undefined))
    let server: DriverProcess
    try {
      server = await DriverProcess.spawn({
        taskId: `fork-${randomUUID()}`,
        command: agy.command,
        args: [...agy.prefixArgs, 'acp'],
        cwd: input.cwd,
        env,
      }, this.options.register, this.spawnImpl)
    } catch (error) {
      return { ok: false, detail: ErrorText.of(error) }
    }
    let stderr = ''
    server.child.stderr.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString('utf8')).slice(-AntigravityAcp.stderrTailConst)
    })
    const rpc = JsonRpcLines.start(server.child, { notification: () => undefined, broken: () => undefined })
    try {
      await AntigravityAcp.initializeRpc(rpc)
      const forked = await AntigravityAcp.forkRpc(
        rpc,
        { sessionId: input.nativeSessionId, cwd: input.cwd, mcpServers: [] },
        this.options.forkTimeoutMilliseconds,
      )
      return { ok: true, nativeSessionId: forked.sessionId }
    } catch (error) {
      const tail = stderr.trim()
      const detail = ErrorText.of(error)
      return { ok: false, detail: tail === '' ? detail : `${detail}: ${tail}` }
    } finally {
      rpc.close()
      await server.stop(0)
    }
  }
}
