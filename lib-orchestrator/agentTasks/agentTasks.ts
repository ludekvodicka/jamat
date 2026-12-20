import { randomBytes, randomUUID } from 'node:crypto'
import { AgentSettings } from '../clientApi/agentSettings'
import { ErrorText } from '../shared/errorText'
import type { AgentTaskDriverCapabilities, AgentTaskDriverHandle, AgentTaskDriverRegistry, AgentTaskPermissionAnswer, AgentTaskSink,
  AgentTaskTurn, JamatMcpLaunch } from './agentTaskDriver.types'
import { AgentTaskResults } from './agentTaskResults'
import { AgentTaskSpecCheck } from './agentTaskSpecCheck'
import { AgentTaskStates } from './agentTaskStates'
import { JamatTools, type JamatToolName } from './jamatTools'
import { AgentTaskEventLog } from './records/agentTaskEvents'
import { AgentTaskStore, type AgentTaskRecord, type AgentTaskStoreLoad } from './records/agentTaskStore'
import type { AgentTaskAgentId, AgentTaskAnswerBy, AgentTaskCancelledBy, AgentTaskCommand, AgentTaskDecision, AgentTaskEvent, AgentTaskEventBody,
  AgentTaskInfo, AgentTaskOpResult, AgentTaskOutcome, AgentTaskPending, AgentTaskRefusalCode, AgentTaskSpec, AgentTaskState } from './agentTasksApi.types'

/** The record store a composition hands the facade; consumers reach it only through this root file. */
export { AgentTaskStore }

export interface AgentTaskLaunchContext {
  /** The consumer's run id (D8): written to its pointer before the start, judged by the reconciler. */
  taskId: string
  /** The complete child environment the consumer composed; the driver layer removes provider keys. */
  env: Readonly<Record<string, string>>
}

/** What a Jamat tool call needs of its task: the token, the spec and the driver's capabilities (D9). */
export interface AgentTaskToolHolder {
  taskId: string
  token: string
  spec: AgentTaskSpec
  state: AgentTaskState
  capabilities: AgentTaskDriverCapabilities | null
}

/** The hand-off PTY of a task (D13): a session under the task id that resumes its native id. */
export interface AgentTaskTerminalResume {
  /** The task id: the PTY session takes it, so the consumer's pointer, gate and row stay (D8). */
  sessionId: string
  spec: AgentTaskSpec
  nativeSessionId: string
  /** True when the task had already ended before Open in terminal: its consumer gate moved on (D16). */
  afterEnd?: boolean
}

/** Where a task meets the sessions: the terminal that owns its conversation, the hand-off PTY and the environment of a continued run. */
export interface AgentTaskSessionsPort {
  /** The live PTY session that holds the task id or names its native id; null when none does. */
  terminalOf(task: { taskId: string; nativeSessionId: string }): string | null
  resume(request: AgentTaskTerminalResume): Promise<{ ok: true } | { ok: false; detail: string }>
  /** The environment of a continued task by the rule of its first start; refused when its profile is gone. */
  environmentOf(spec: AgentTaskSpec, taskId: string): Promise<{ ok: true; env: Record<string, string> } | { ok: false; detail: string }>
}

export interface AgentTasksOptions {
  drivers: AgentTaskDriverRegistry
  results: AgentTaskResults
  store: AgentTaskStore
  /** The `jamat-mcp` launch of a task that offers Jamat tools; the composition knows the runtime and the instance. */
  jamatMcp(task: { taskId: string; token: string; tools: readonly JamatToolName[] }): { ok: true; launch: JamatMcpLaunch } | { ok: false; detail: string }
  /** Absent: no task opens in a terminal or continues (a probe or a smoke without sessions). */
  sessions?: AgentTaskSessionsPort
  /** Optional configured language appended once to every started task's first-turn prompt. */
  agentLanguage?(): string | undefined
  /** One call per change of state, pending requests, decisions or outcome; never per text event. */
  onChanged(taskId: string): void
  report(message: string): void
  now?(): number
}

interface LiveTask extends AgentTaskRecord {
  /** Opened at the first read for a task loaded from disk. */
  log: AgentTaskEventLog | null
  handle: AgentTaskDriverHandle | null
  turn: AgentTaskTurn
  /** A turn runs in the driver; answers wait for its end. */
  turnOpen: boolean
  repaired: boolean
  /** What `result_submit` handed in during the open turn (drivers whose result is a tool). */
  submitted: unknown
  answers: { question: string; text: string }[]
  waiters: Map<string, (answer: AgentTaskPermissionAnswer) => void>
  stopping: Promise<boolean> | null
  startAbort: AbortController | null
  cancelBy: AgentTaskCancelledBy | null
  ended: Promise<void>
  markEnded: () => void
  /** Open in terminal or Continue holds the task across its awaits; a second call is refused meanwhile. */
  moving: boolean
  /** Incremented on every driver launch so a stopped process from a failed fork cannot affect the fallback launch. */
  runGeneration: number
  /** True after a failed fork already fell back once to a new conversation. */
  forkRetried: boolean
}

/**
 * The facade of the layer: it starts a task on the driver the registry gives, keeps its state by the
 * one state table, turns answers and permissions into driver calls and ends it with a validated
 * outcome. It never names a driver.
 */
export class AgentTasks {
  static readonly stopGraceMillisecondsConst = 2_000
  /** Open in terminal during a turn interrupts, waits this long, then kills the tree (D14). */
  static readonly handOffGraceMillisecondsConst = 3_000
  static readonly movedToTerminalConst = 'moved to terminal'
  static readonly continuePromptConst = 'The run was interrupted when Jamat stopped; check the state of the files, then finish the task.'
  static readonly readLimitConst = 256
  private readonly options: AgentTasksOptions
  private readonly now: () => number
  private readonly tasks: Map<string, LiveTask>

  constructor(options: AgentTasksOptions) {
    this.options = options
    this.now = options.now ?? Date.now
    this.tasks = new Map()
  }

  /** Reads the stored tasks once at start; a live record comes back `interrupted` (D7). */
  async load(): Promise<AgentTaskStoreLoad> {
    const loaded = await this.options.store.load()
    for (const record of loaded.records) {
      if (this.tasks.has(record.taskId)) continue
      const task = this.restored(record)
      this.tasks.set(task.taskId, task)
      if (loaded.interrupted.includes(task.taskId)) {
        const log = await this.logOf(task)
        this.append(task, { kind: 'state', state: 'interrupted', detail: 'Jamat stopped while the task ran' })
        await log.flush()
      }
    }
    return loaded
  }

  /** Writes every record and event still queued, for the quit drain. */
  async flush(): Promise<void> {
    await Promise.all([...this.tasks.values()].map((task) => task.log?.flush()))
    await this.options.store.flush()
  }

  async start(spec: AgentTaskSpec, context: AgentTaskLaunchContext): Promise<AgentTaskOpResult<{ taskId: string }>> {
    if (this.tasks.has(context.taskId)) return AgentTasks.refused('invalid-spec', `Agent task ${context.taskId} exists already`)
    const driver = this.options.drivers.of(spec.agent.agentId)
    if (driver === null) return AgentTasks.refused('unsupported', `No ${spec.agent.agentId} driver runs agent tasks`)
    if (spec.result !== null && !this.options.results.has(spec.result.kind))
      return AgentTasks.refused('invalid-spec', `Unknown result kind ${spec.result.kind}`)
    const problem = AgentTaskSpecCheck.problemOf(spec, driver.capabilities)
    if (problem !== null) return AgentTasks.refused(problem.error, problem.detail)
    const unavailable = await driver.availability(spec)
    if (unavailable !== null) return AgentTasks.refused(unavailable.error, unavailable.detail)
    if (this.tasks.has(context.taskId)) return AgentTasks.refused('invalid-spec', `Agent task ${context.taskId} exists already`)
    const prompt = AgentSettings.appendLanguage(spec.prompt, this.options.agentLanguage?.(), '\n\n')
    const task = this.create(prompt === spec.prompt ? spec : { ...spec, prompt }, context.taskId)
    this.tasks.set(task.taskId, task)
    this.append(task, { kind: 'state', state: 'starting' })
    this.changed(task)
    void this.run(task, context)
    return { ok: true, value: { taskId: task.taskId } }
  }

  /** What the driver of an agent can do, for a consumer choosing whom a task runs on; null without a driver. */
  capabilitiesOf(agentId: AgentTaskAgentId): AgentTaskDriverCapabilities | null {
    return this.options.drivers.of(agentId)?.capabilities ?? null
  }

  /** Forks a stored conversation without a turn, for an agent whose CLI cannot fork (D7). */
  async forkStored(
    agentId: AgentTaskAgentId,
    input: { nativeSessionId: string; cwd: string },
  ): Promise<{ ok: true; nativeSessionId: string } | { ok: false; detail: string }> {
    const driver = this.options.drivers.of(agentId)
    if (driver === null) return { ok: false, detail: `No ${agentId} driver runs agent tasks` }
    if (!driver.capabilities.forkStored || driver.forkStored === undefined)
      return { ok: false, detail: `${agentId} forks in its CLI and does not fork stored conversations through agent tasks` }
    return driver.forkStored(input)
  }

  list(): AgentTaskInfo[] {
    return [...this.tasks.values()].map((task) => AgentTasks.infoOf(task))
  }

  info(taskId: string): AgentTaskInfo | null {
    const task = this.tasks.get(taskId)
    return task === undefined ? null : AgentTasks.infoOf(task)
  }

  /** The events after `afterSeq`, at most `readLimitConst`. */
  async read(taskId: string, afterSeq: number): Promise<{ info: AgentTaskInfo; events: AgentTaskEvent[] } | null> {
    const task = this.tasks.get(taskId)
    if (task === undefined) return null
    return { info: AgentTasks.infoOf(task), events: (await this.logOf(task)).read(afterSeq, AgentTasks.readLimitConst) }
  }

  /** Resolves once the task ended; at once for an ended or unknown task. */
  async whenEnded(taskId: string): Promise<AgentTaskInfo | null> {
    const task = this.tasks.get(taskId)
    if (task === undefined) return null
    await task.ended
    return AgentTasks.infoOf(task)
  }

  async command(taskId: string, command: AgentTaskCommand, by: AgentTaskAnswerBy): Promise<AgentTaskOpResult<{ state: AgentTaskState }>> {
    const task = this.tasks.get(taskId)
    if (task === undefined) return AgentTasks.refused('not-found', `No agent task ${taskId}`)
    const kind = command.kind
    if (kind === 'answer') return this.answer(task, command.requestId, command.text, by)
    else if (kind === 'permission') return this.permit(task, command.requestId, command.allow, by, command.reason)
    else if (kind === 'cancel') return this.cancel(task, by === 'jamat' ? 'consumer' : 'person')
    else if (kind === 'open-in-terminal') {
      const opened = await this.openInTerminal(taskId)
      return opened.ok ? { ok: true, value: { state: task.state } } : opened
    }
    else if (kind === 'continue') return this.continue(task)
    else if (kind === 'override') return AgentTasks.refused('unsupported', 'Use sessions.overrideConflict to override a conflict decision')
    else throw new Error(`Unknown agent task command: ${JSON.stringify(kind satisfies never)}`)
  }

  /**
   * Moves the task into a PTY session that resumes its conversation under the task id (D13). A
   * conversation a live terminal owns is only answered with that terminal's session; a running task
   * is interrupted at once: its pending permissions are denied, its driver gets the hand-off grace to
   * stop, and one that does not stop ends `interrupted` with no terminal (D14).
   */
  async openInTerminal(taskId: string): Promise<AgentTaskOpResult<{ sessionId: string }>> {
    const task = this.tasks.get(taskId)
    if (task === undefined) return AgentTasks.refused('not-found', `No agent task ${taskId}`)
    if (task.spec.link.parentSessionId === null) return AgentTasks.refused('unsupported', 'The agent task has no parent session')
    const sessions = this.options.sessions
    if (sessions === undefined) return AgentTasks.refused('unsupported', 'This client opens no agent task in a terminal')
    const nativeSessionId = task.nativeSessionId
    if (nativeSessionId === null) return AgentTasks.refused('not-live', 'The task has no conversation yet; cancel it or wait')
    const owner = sessions.terminalOf({ taskId, nativeSessionId })
    if (owner !== null) return { ok: true, value: { sessionId: owner } }
    if (task.moving || task.state === 'cancelling' || task.state === 'handing-off' || task.state === 'handed-off')
      return AgentTasks.refused('not-live', `The task is ${task.moving ? 'moving already' : task.state}`)
    if (AgentTaskStates.live(task.state) && task.handle === null) return AgentTasks.refused('not-live', 'The task is still starting; wait a moment')
    task.moving = true
    try {
      return await this.handOff(task, sessions, nativeSessionId)
    } finally {
      task.moving = false
    }
  }

  /**
   * The Jamat tools the hand-off terminal of a task keeps (D13): its consumer tools, when it names
   * any and its agent's PTY loads `jamat-mcp`, with the task's folder for the launch's files. Null
   * for any other id, so every session launch may ask.
   */
  terminalToolsOf(taskId: string): { launch: JamatMcpLaunch; directory: string } | null {
    const task = this.tasks.get(taskId)
    if (task === undefined || task.spec.tools.length === 0) return null
    if (this.options.drivers.of(task.spec.agent.agentId)?.capabilities.terminalTools !== true) return null
    const mcp = this.options.jamatMcp({ taskId, token: task.token, tools: [...task.spec.tools] })
    if (!mcp.ok) {
      this.options.report(`Agent task ${taskId}: its terminal starts without Jamat tools: ${mcp.detail}`)
      return null
    }
    return { launch: mcp.launch, directory: this.options.store.directoryOf(taskId) }
  }

  /** Records a question of the model (`operator_ask`); the model ends its turn and the answer starts the next (D10). */
  ask(taskId: string, text: string): AgentTaskOpResult<{ requestId: string }> {
    const task = this.tasks.get(taskId)
    if (task === undefined) return AgentTasks.refused('not-found', `No agent task ${taskId}`)
    if (!task.spec.questions) return AgentTasks.refused('unsupported', 'This task takes no questions')
    this.runningIfStarting(task)
    if (!(task.state === 'running' || task.state === 'waiting-person')) return AgentTasks.refused('not-live', `The task is ${task.state}`)
    const requestId = randomUUID()
    task.pending.push({ kind: 'question', requestId, at: this.now(), text })
    this.append(task, { kind: 'question', requestId, text })
    this.changed(task)
    return { ok: true, value: { requestId } }
  }

  /** Any known task, for the token check of a Jamat tool call; the caller decides whether it may still act. */
  toolHolder(taskId: string): AgentTaskToolHolder | null {
    const task = this.tasks.get(taskId)
    if (task === undefined) return null
    return { taskId, token: task.token, spec: task.spec, state: task.state, capabilities: this.options.drivers.of(task.spec.agent.agentId)?.capabilities ?? null }
  }

  /** Keeps a result handed in by `result_submit` for the end of the open turn, once it carries this turn's nonce. */
  submit(taskId: string, value: unknown): AgentTaskOpResult<null> {
    const task = this.tasks.get(taskId)
    if (task === undefined) return AgentTasks.refused('not-found', `No agent task ${taskId}`)
    if (task.spec.result === null) return AgentTasks.refused('unsupported', 'This task takes no result')
    this.runningIfStarting(task)
    if (!(task.state === 'running' || task.state === 'waiting-person') || !task.turnOpen) return AgentTasks.refused('not-live', `The task is ${task.state}`)
    const checked = this.options.results.validate(task.spec.result.kind, value, task.turn.nonce)
    if (!checked.ok) return AgentTasks.refused('invalid-spec', checked.detail)
    task.submitted = value
    return { ok: true, value: null }
  }

  /** Records a decision Jamat already applied for the task, so the person sees it with its reason. */
  async recordDecision(taskId: string, decision: Pick<AgentTaskDecision, 'subject' | 'choice' | 'reason' | 'overrideOptions'>): Promise<AgentTaskOpResult<AgentTaskDecision>> {
    const task = this.tasks.get(taskId)
    if (task === undefined) return AgentTasks.refused('not-found', `No agent task ${taskId}`)
    const log = await this.logOf(task)
    const recorded: AgentTaskDecision = { decisionId: randomUUID(), ...decision, overrides: [] }
    task.decisions.push(recorded)
    log.append({ kind: 'decision', decision: recorded }, this.now())
    await this.persist(task)
    return { ok: true, value: recorded }
  }

  /** Records an override the consumer already applied to one decision, with who chose it (D16); the decision event carries it. */
  async recordOverride(taskId: string, decisionId: string, option: string, by: AgentTaskAnswerBy): Promise<AgentTaskOpResult<AgentTaskDecision>> {
    const task = this.tasks.get(taskId)
    if (task === undefined) return AgentTasks.refused('not-found', `No agent task ${taskId}`)
    const index = task.decisions.findIndex((decision) => decision.decisionId === decisionId)
    if (index < 0) return AgentTasks.refused('not-found', `Agent task ${taskId} has no decision ${decisionId}`)
    const log = await this.logOf(task)
    const before = task.decisions[index]
    const recorded: AgentTaskDecision = { ...before, overrides: [...before.overrides, { option, by, at: this.now() }] }
    task.decisions[index] = recorded
    log.append({ kind: 'decision', decision: recorded }, this.now())
    await this.persist(task)
    return { ok: true, value: recorded }
  }

  /** Stops every live task in parallel: `quit` ends each `interrupted` so Continue works after the next start; other callers end `cancelled`. With an agent, only that agent's tasks (an account switch). */
  async cancelAll(by: AgentTaskCancelledBy, agentId?: AgentTaskAgentId): Promise<void> {
    await Promise.all([...this.tasks.values()]
      .filter((task) => AgentTaskStates.live(task.state) && (agentId === undefined || task.spec.agent.agentId === agentId))
      .map((task) => this.cancel(task, by)))
  }

  private create(spec: AgentTaskSpec, taskId: string): LiveTask {
    const at = this.now()
    let markEnded = (): void => undefined
    const ended = new Promise<void>((resolve) => { markEnded = resolve })
    return {
      schemaVersion: AgentTaskStore.schemaVersionConst, taskId, spec, token: randomBytes(32).toString('hex'), state: 'starting',
      nativeSessionId: null, cliVersion: null, createdAt: at, updatedAt: at, endedAt: null, pending: [], decisions: [], outcome: null,
      answered: {}, log: new AgentTaskEventLog(this.options.store.eventsFileOf(taskId), this.options.report), handle: null, turn: this.turnOf(spec, spec.prompt), turnOpen: true, repaired: false, submitted: undefined,
      answers: [], waiters: new Map(), stopping: null, startAbort: null, cancelBy: null, ended, markEnded, moving: false,
      runGeneration: 0, forkRetried: false,
    }
  }

  private restored(record: AgentTaskRecord): LiveTask {
    return {
      ...record, log: null, handle: null, turn: { nonce: '', prompt: '', schema: null }, turnOpen: false, repaired: false,
      submitted: undefined, answers: [], waiters: new Map(), stopping: null, startAbort: null, cancelBy: null, ended: Promise.resolve(), markEnded: () => undefined,
      moving: false, runGeneration: 0, forkRetried: false,
    }
  }

  private async handOff(task: LiveTask, sessions: AgentTaskSessionsPort, nativeSessionId: string): Promise<AgentTaskOpResult<{ sessionId: string }>> {
    await this.logOf(task)
    const live = AgentTaskStates.live(task.state)
    if (live) {
      this.move(task, 'handing-off')
      this.denyAll(task, AgentTasks.movedToTerminalConst)
      try {
        await task.handle!.interrupt()
      } catch (error) {
        this.options.report(`Agent task ${task.taskId}: interrupting its driver failed: ${ErrorText.of(error)}`)
      }
      if (!await this.stopProcess(task, AgentTasks.handOffGraceMillisecondsConst)) {
        const detail = 'The driver did not stop; no terminal was started'
        this.end(task, { kind: 'interrupted' }, detail)
        return AgentTasks.refused('driver-crashed', detail)
      }
    }
    const created = await sessions.resume({ sessionId: task.taskId, spec: task.spec, nativeSessionId, ...live ? {} : { afterEnd: true } })
    if (!created.ok) {
      // An ended task stays as it ended; only the one this call stopped is left interrupted, so Continue can take it on.
      if (live) this.end(task, { kind: 'interrupted' }, created.detail)
      return AgentTasks.refused('terminal-failed', `The terminal could not start: ${created.detail}`)
    }
    this.end(task, { kind: 'handed-off', sessionId: task.taskId })
    return { ok: true, value: { sessionId: task.taskId } }
  }

  /**
   * An interrupted task continues headless by its native id, on its own profile, with a fresh nonce
   * and a turn that says it was interrupted (D6, R10). Refused while a terminal owns the conversation
   * or when the profile is gone. Its consumer judged the interruption already, so a late completion
   * changes no gate.
   */
  private async continue(task: LiveTask): Promise<AgentTaskOpResult<{ state: AgentTaskState }>> {
    const sessions = this.options.sessions
    if (sessions === undefined) return AgentTasks.refused('unsupported', 'This client continues no agent task')
    if (task.moving || task.state !== 'interrupted') return AgentTasks.refused('not-live', `The task is ${task.moving ? 'moving already' : task.state}`)
    const nativeSessionId = task.nativeSessionId
    if (nativeSessionId === null) return AgentTasks.refused('unsupported', 'The task has no conversation to continue')
    const owner = sessions.terminalOf({ taskId: task.taskId, nativeSessionId })
    if (owner !== null) return AgentTasks.refused('not-live', `The conversation runs in the terminal of session ${owner}`)
    const driver = this.options.drivers.of(task.spec.agent.agentId)
    if (driver === null) return AgentTasks.refused('unsupported', `No ${task.spec.agent.agentId} driver runs agent tasks`)
    task.moving = true
    try {
      const environment = await sessions.environmentOf(task.spec, task.taskId)
      if (!environment.ok) return AgentTasks.refused('login-missing', environment.detail)
      const unavailable = await driver.availability(task.spec)
      if (unavailable !== null) return AgentTasks.refused(unavailable.error, unavailable.detail)
      await this.logOf(task)
      this.restart(task)
      void this.run(task, { taskId: task.taskId, env: environment.env }, { ...task.spec, conversation: { mode: 'resume', nativeSessionId } })
      return { ok: true, value: { state: task.state } }
    } finally {
      task.moving = false
    }
  }

  /** Back to `starting` with nothing of the run that was interrupted: its requests died with its process. */
  private restart(task: LiveTask): void {
    let markEnded = (): void => undefined
    task.ended = new Promise<void>((resolve) => { markEnded = resolve })
    task.markEnded = markEnded
    Object.assign(task, { outcome: null, endedAt: null, pending: [], answers: [], handle: null, stopping: null, startAbort: null, cancelBy: null, repaired: false,
      submitted: undefined, turn: this.turnOf(task.spec, AgentTasks.continuePromptConst), turnOpen: true } satisfies Partial<LiveTask>)
    this.move(task, 'starting', 'continued after an interruption')
  }

  private async logOf(task: LiveTask): Promise<AgentTaskEventLog> {
    task.log ??= await AgentTaskEventLog.open(this.options.store.eventsFileOf(task.taskId), this.options.report)
    return task.log
  }

  /** `spec` is what the driver starts: the task's own, or for Continue a resume of its conversation. */
  private async run(task: LiveTask, context: AgentTaskLaunchContext, spec: AgentTaskSpec = task.spec): Promise<void> {
    const generation = ++task.runGeneration
    const driver = this.options.drivers.of(task.spec.agent.agentId)!
    const tools = JamatTools.allowedFor(task.spec, driver.capabilities)
    const mcp = tools.length === 0 ? null : this.options.jamatMcp({ taskId: task.taskId, token: task.token, tools })
    if (mcp !== null && !mcp.ok) {
      this.end(task, { kind: 'failed', error: 'mcp-unavailable', detail: mcp.detail })
      return
    }
    const startAbort = new AbortController()
    task.startAbort = startAbort
    if (task.state === 'cancelling') startAbort.abort()
    let handle: AgentTaskDriverHandle
    try {
      handle = await driver.start(
        { taskId: task.taskId, spec, env: context.env, mcp: mcp === null ? null : mcp.launch, turn: task.turn, signal: startAbort.signal },
        this.sinkOf(task, context, spec, generation))
    } catch (error) {
      if (task.runGeneration === generation && AgentTaskStates.live(task.state))
        this.end(task, { kind: 'failed', error: 'driver-crashed', detail: ErrorText.of(error) })
      return
    } finally {
      if (task.startAbort === startAbort) task.startAbort = null
    }
    if (task.runGeneration !== generation) {
      void handle.stop(AgentTasks.stopGraceMillisecondsConst).catch(() => undefined)
      return
    }
    task.handle = handle
    if (!AgentTaskStates.live(task.state)) void this.stopProcess(task)
    else if (task.state === 'cancelling') {
      await this.stopProcess(task)
      if (task.state === 'cancelling') this.finishCancel(task, task.cancelBy ?? 'consumer')
    } else if (task.state === 'starting') this.move(task, 'running')
  }

  private sinkOf(task: LiveTask, context: AgentTaskLaunchContext, spec: AgentTaskSpec, generation: number): AgentTaskSink {
    const open = (): boolean => task.runGeneration === generation && AgentTaskStates.live(task.state) && task.state !== 'cancelling' && task.state !== 'handing-off'
    return {
      nativeId: (id, cliVersion) => {
        if (!open()) return
        task.nativeSessionId = id
        task.cliVersion = cliVersion
        this.changed(task)
      },
      event: (body) => {
        if (open()) this.append(task, body)
      },
      permission: (request) => this.permission(task, request, open()),
      turnEnded: (end) => {
        if (open()) void this.turnEnded(task, end)
      },
      forkMissing: (detail) => {
        if (!open()) return
        if (spec.conversation.mode !== 'fork' || task.forkRetried) {
          this.end(task, { kind: 'failed', error: 'driver-crashed', detail })
          return
        }
        task.forkRetried = true
        const oldHandle = task.handle
        task.handle = null
        task.stopping = null
        if (oldHandle !== null) void oldHandle.stop(0).catch(() => undefined)
        task.spec = { ...task.spec, conversation: { mode: 'new' } }
        task.turn = this.turnOf(task.spec, task.spec.prompt)
        task.turnOpen = true
        task.submitted = undefined
        this.append(task, { kind: 'state', state: task.state, detail: `Fork source was unavailable (${detail}); starting a new conversation` })
        this.changed(task)
        void this.run(task, context, task.spec)
      },
      failed: (error, detail) => {
        if (open()) this.end(task, { kind: 'failed', error, detail })
      },
    }
  }

  private permission(task: LiveTask, request: { tool: string; summary: string }, open: boolean): Promise<AgentTaskPermissionAnswer> {
    if (!open) return Promise.resolve({ allow: false, reason: 'The task is ending' })
    const requestId = randomUUID()
    if (task.spec.policy.approvals === 'allow-all') {
      this.append(task, { kind: 'permission', requestId, ...request, answer: { allow: true, by: 'jamat', reason: 'allow-all policy' } })
      return Promise.resolve({ allow: true })
    }
    task.pending.push({ kind: 'permission', requestId, at: this.now(), ...request })
    this.append(task, { kind: 'permission', requestId, ...request })
    this.runningIfStarting(task)
    if (task.state === 'running') this.move(task, 'waiting-person')
    else this.changed(task)
    return new Promise((resolve) => task.waiters.set(requestId, resolve))
  }

  private async turnEnded(task: LiveTask, end: { structured: unknown; text: string }): Promise<void> {
    task.turnOpen = false
    this.runningIfStarting(task)
    const structured = end.structured ?? task.submitted
    task.submitted = undefined
    if (task.pending.some((request) => request.kind === 'question')) return this.moveIfOther(task, 'waiting-person')
    if (task.answers.length > 0) return this.answersTurn(task)
    if (task.spec.result === null) return this.end(task, { kind: 'completed', result: null })
    const checked = this.options.results.validate(task.spec.result.kind, structured, task.turn.nonce)
    if (checked.ok) return this.end(task, { kind: 'completed', result: checked.value })
    if (task.repaired) return this.end(task, { kind: 'result-invalid', detail: checked.detail, raw: end.text })
    task.repaired = true
    return this.nextTurn(task, AgentTaskResults.repairPrompt(checked.detail))
  }

  private answer(task: LiveTask, requestId: string, text: string, by: AgentTaskAnswerBy): AgentTaskOpResult<{ state: AgentTaskState }> {
    const request = this.pendingOf(task, requestId, 'question')
    if (!request.ok) return request
    if (text.trim() === '') return AgentTasks.refused('invalid-spec', 'The answer is empty')
    const question = request.value as Extract<AgentTaskPending, { kind: 'question' }>
    task.pending = task.pending.filter((one) => one.requestId !== requestId)
    task.answered[requestId] = by
    task.answers.push({ question: question.text, text })
    this.append(task, { kind: 'question', requestId, text: question.text, answer: { text, by } })
    if (task.state === 'waiting-person' && !task.turnOpen && task.pending.length === 0) void this.answersTurn(task)
    else this.changed(task)
    return { ok: true, value: { state: task.state } }
  }

  private permit(task: LiveTask, requestId: string, allow: boolean, by: AgentTaskAnswerBy, reason?: string): AgentTaskOpResult<{ state: AgentTaskState }> {
    const request = this.pendingOf(task, requestId, 'permission')
    if (!request.ok) return request
    const denialReason = reason ?? 'The person denied it'
    this.resolvePermission(task, request.value as Extract<AgentTaskPending, { kind: 'permission' }>,
      allow ? { allow: true } : { allow: false, reason: denialReason }, by)
    if (task.state === 'waiting-person' && task.turnOpen && task.pending.length === 0) this.move(task, 'running')
    else this.changed(task)
    return { ok: true, value: { state: task.state } }
  }

  private async cancel(task: LiveTask, by: AgentTaskCancelledBy): Promise<AgentTaskOpResult<{ state: AgentTaskState }>> {
    if (task.state === 'cancelling') {
      await task.ended
      return { ok: true, value: { state: task.state } }
    }
    if (!AgentTaskStates.live(task.state) || task.state === 'handing-off') return AgentTasks.refused('not-live', `The task is ${task.state}`)
    task.cancelBy = by
    this.move(task, 'cancelling')
    this.denyAll(task, by === 'quit' ? 'Jamat stopped' : 'The task was cancelled')
    task.startAbort?.abort()
    if (task.handle !== null) {
      await this.stopProcess(task)
      if ((task.state as AgentTaskState) === 'cancelling') this.finishCancel(task, by)
    }
    await task.ended
    return { ok: true, value: { state: task.state } }
  }

  /** Quit leaves a running task `interrupted` so Continue works after the next start (R2); other cancels end `cancelled`. */
  private finishCancel(task: LiveTask, by: AgentTaskCancelledBy): void {
    if (by === 'quit') this.end(task, { kind: 'interrupted' }, 'Jamat stopped while the task ran')
    else if (by === 'person' || by === 'consumer' || by === 'account-switch') this.end(task, { kind: 'cancelled', by })
    else throw new Error(`Unknown cancel caller: ${JSON.stringify(by satisfies never)}`)
  }

  private pendingOf(task: LiveTask, requestId: string, kind: AgentTaskPending['kind']): AgentTaskOpResult<AgentTaskPending> {
    const first = task.answered[requestId]
    if (first !== undefined) return AgentTasks.refused('already-answered', `Already answered by ${first}`)
    const request = task.pending.find((one) => one.requestId === requestId)
    if (request === undefined || request.kind !== kind) return AgentTasks.refused('not-found', `No pending ${kind} ${requestId}`)
    if (!AgentTaskStates.live(task.state)) return AgentTasks.refused('not-live', `The task is ${task.state}`)
    return { ok: true, value: request }
  }

  private resolvePermission(task: LiveTask, request: Extract<AgentTaskPending, { kind: 'permission' }>, answer: AgentTaskPermissionAnswer, by: AgentTaskAnswerBy): void {
    task.pending = task.pending.filter((one) => one.requestId !== request.requestId)
    task.answered[request.requestId] = by
    this.append(task, { kind: 'permission', requestId: request.requestId, tool: request.tool, summary: request.summary,
      answer: answer.allow ? { allow: true, by } : { allow: false, by, reason: answer.reason } })
    task.waiters.get(request.requestId)?.(answer)
    task.waiters.delete(request.requestId)
  }

  private denyAll(task: LiveTask, reason: string): void {
    for (const request of task.pending)
      if (request.kind === 'permission') this.resolvePermission(task, request, { allow: false, reason }, 'jamat')
  }

  private answersTurn(task: LiveTask): Promise<void> {
    const prompt = task.answers.map((one) => `You asked: ${one.question}\nThe person answered: ${one.text}`).join('\n\n')
    task.answers = []
    this.moveIfOther(task, 'running')
    return this.nextTurn(task, prompt)
  }

  private async nextTurn(task: LiveTask, prompt: string): Promise<void> {
    task.turn = this.turnOf(task.spec, prompt)
    task.turnOpen = true
    try {
      await task.handle!.nextTurn(task.turn)
    } catch (error) {
      if (AgentTaskStates.live(task.state) && task.state !== 'cancelling')
        this.end(task, { kind: 'failed', error: 'driver-crashed', detail: ErrorText.of(error) })
    }
  }

  private turnOf(spec: AgentTaskSpec, prompt: string): AgentTaskTurn {
    const nonce = AgentTaskResults.nonce()
    return { nonce, prompt, schema: spec.result === null ? null : this.options.results.jsonSchemaOf(spec.result.kind, nonce) }
  }

  private end(task: LiveTask, outcome: AgentTaskOutcome, detail?: string): void {
    this.denyAll(task, 'The task ended')
    if (outcome.kind !== 'interrupted') task.pending = []
    task.outcome = outcome
    task.endedAt = this.now()
    this.move(task, outcome.kind, detail ?? AgentTasks.detailOf(outcome))
    task.markEnded()
    void task.log?.flush()
    if (task.handle !== null) void this.stopProcess(task)
  }

  private stopProcess(task: LiveTask, graceMilliseconds = AgentTasks.stopGraceMillisecondsConst): Promise<boolean> {
    if (task.stopping === null)
      task.stopping = task.handle!.stop(graceMilliseconds).then((stopped) => {
        if (!stopped) this.options.report(`Agent task ${task.taskId}: its driver process did not stop`)
        return stopped
      }, (error: unknown) => {
        this.options.report(`Agent task ${task.taskId}: stopping its driver failed: ${ErrorText.of(error)}`)
        return false
      })
    return task.stopping
  }

  /**
   * A driver that opens its session before it returns (Codex, agy) can hear from the model while the
   * task is still starting; what the model does shows that it runs.
   */
  private runningIfStarting(task: LiveTask): void {
    if (task.state === 'starting') this.move(task, 'running')
  }

  private moveIfOther(task: LiveTask, state: AgentTaskState): void {
    if (task.state !== state) this.move(task, state)
  }

  private move(task: LiveTask, state: AgentTaskState, detail?: string): void {
    AgentTaskStates.checkMove(task.state, state)
    task.state = state
    this.append(task, detail === undefined ? { kind: 'state', state } : { kind: 'state', state, detail })
    this.changed(task)
  }

  private changed(task: LiveTask): void {
    task.updatedAt = this.now()
    void this.options.store.write(AgentTasks.recordOf(task))
    this.options.onChanged(task.taskId)
  }

  /** Persists the task record before answering callers that require durable state (WS-CNF-09, T-77). */
  private async persist(task: LiveTask): Promise<void> {
    task.updatedAt = this.now()
    await this.options.store.write(AgentTasks.recordOf(task))
    this.options.onChanged(task.taskId)
  }

  private append(task: LiveTask, body: AgentTaskEventBody): void {
    task.log?.append(body, this.now())
  }

  private static recordOf(task: LiveTask): AgentTaskRecord {
    return {
      schemaVersion: task.schemaVersion, taskId: task.taskId, spec: task.spec, token: task.token, state: task.state,
      nativeSessionId: task.nativeSessionId, cliVersion: task.cliVersion, createdAt: task.createdAt, updatedAt: task.updatedAt,
      endedAt: task.endedAt, pending: [...task.pending], decisions: [...task.decisions], outcome: task.outcome, answered: { ...task.answered },
    }
  }

  private static detailOf(outcome: AgentTaskOutcome): string | undefined {
    const kind = outcome.kind
    if (kind === 'completed' || kind === 'interrupted') return undefined
    else if (kind === 'result-invalid' || kind === 'failed') return outcome.detail
    else if (kind === 'cancelled') return `by ${outcome.by}`
    else if (kind === 'handed-off') return `to session ${outcome.sessionId}`
    else throw new Error(`Unknown agent task outcome: ${JSON.stringify(kind satisfies never)}`)
  }

  private static infoOf(task: AgentTaskRecord): AgentTaskInfo {
    return {
      taskId: task.taskId, kind: task.spec.kind, title: task.spec.title, parentSessionId: task.spec.link.parentSessionId,
      agentId: task.spec.agent.agentId, accountId: task.spec.agent.accountId, model: task.spec.agent.model ?? null,
      effort: task.spec.agent.effort ?? null, cwd: task.spec.cwd, state: task.state, nativeSessionId: task.nativeSessionId,
      cliVersion: task.cliVersion, createdAt: task.createdAt, updatedAt: task.updatedAt, endedAt: task.endedAt,
      pending: [...task.pending], decisions: [...task.decisions], outcome: task.outcome, actions: AgentTaskStates.actionsOf(task),
    }
  }

  private static refused(code: AgentTaskRefusalCode, detail: string): { ok: false; code: AgentTaskRefusalCode; detail: string } {
    return { ok: false, code, detail }
  }
}
