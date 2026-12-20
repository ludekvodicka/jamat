import { FinishProjection } from '../../worktrees/worktreeFinish'
import { SessionAccounts, type SessionAccountsPort } from '../sessionAccounts'
import { ErrorText } from '../../shared/errorText'
import type { HostGate } from '../hostGate'
import { WorktreeLifecycle } from '../../worktrees/worktreeLifecycle'
import { WorkerLiveness } from '../../worktrees/worktreeFinish'
import type { SessionInternalMarks, SessionWorktreePort, WorktreePlacement, WorktreePlacing, WorktreeProvision } from '../../worktrees/worktreeLifecycle.types'
import { WorktreeAgentTasks, type AgentTaskRunRead, type WorktreeAgentTaskChoice, type WorktreeAgentTaskFallback, type WorktreeAgentTasksPort } from '../../worktrees/worktreeAgentTasks'
import type { AccountBroker } from '../../agentAccounts/accountBroker'
import type { AgentTaskTerminalResume } from '../../agentTasks/agentTasks'
import type { AgentTaskAgentId, AgentTaskBackgroundSpec, AgentTaskSpec } from '../../agentTasks/agentTasksApi.types'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { ProviderTranscriptView } from '../../projectManager/providerTranscriptView'
import { AntigravityConfigHome } from '../../shared/antigravityConfigHome'

import type {
  RuntimeLaunchSpec,
  RuntimeListResult,
  RuntimeMutationAck,
  RuntimeRef,
  RuntimeResult,
  RuntimeSessionInfo,
} from '../../../app-host/app/wire/hostWire.js'
import type { HostCallResult } from '../../hostClient/hostClient.types'
import type { SetupResolution, SetupScope } from '../../projectSetup/projectSetup.types'
import type { WorktreeConfigRead } from '../../projectSetup/worktreeConfig'
import { AgentPresets, type SessionAgentSpec } from '../launch/agentPresets'
import { ClaudeTrustSeed, type ClaudeTrustSeedResult } from '../launch/claudeTrustSeed'
import type { AntigravityStatusLine } from '../launch/antigravityStatusLine'
import type { ClaudeStatusLine } from '../launch/claudeStatusLine'
import type { CodexSessionFiles } from '../launch/codexSessionFiles'
import { OrchestratorPaths } from '../../shared/orchestratorPaths'
import { PathCompare } from '../../shared/pathCompare'
import { Slug } from '../../shared/slug'
import type { CommandAgreement } from '../scripts/commandAgreement'
import { ScriptChain } from '../scripts/scriptChain'
import { ScriptLogStore } from '../scripts/scriptLogStore'
import { ScriptRunPlanning } from '../scripts/scriptRunPlanning'
import { FinishScriptsFlow, type FinishChecksGate } from './finishScriptsFlow'
import { InnerRunFlow } from './innerRunFlow'
import { ScriptRunLauncher } from './scriptRunLauncher'
import { SetupFlow, type SetupSkip } from './setupFlow'
import type { FinishDriver, FinishDriverPorts } from '../../worktrees/worktreeFinish'
import type { SvnActionPorts } from '../../worktrees/worktreeFinish'
import { WorktreeOperations } from '../../worktrees/worktreeOperations'
import { SvnActionStages } from '../../worktrees/worktreeFinish'
import { OperationOutcomes } from './operationOutcomes'
import { LaunchPlanner, type LaunchPlanOptions } from '../launch/launchPlanner'
import type { RunTools } from '../launch/runTools'
import type {
  SessionRecord,
  SessionRecordAgent,
  SessionRecordCommitReceipt,
  SessionRecordScriptLink,
  SessionRecordWorktree,
  SessionRecordWorktreeCaller,
} from '../records/sessionRecord.types'
import { SessionColors } from '../sessionColors'
import { AutomationStates } from '../automationStates'
import { SessionSourceFacets } from '../sessionSourceFacets'
import { SessionTicketFacets } from '../sessionTicketFacets'
import { SessionTimedFacets } from '../sessionTimedFacets'
import { WorkerHandoffs } from '../notifies/workerHandoffs'
import { SessionLimits } from '../sessionLimits'
import { SessionOutcomes } from '../records/sessionOutcomes'
import { SessionRecordsArchive } from '../records/sessionRecordsArchive'
import type { SessionRecordsStore } from '../records/sessionRecordsStore'
import { SessionTitle } from '../records/sessionTitle'
import { SessionScriptDefinitions, type SessionScriptGate } from '../scripts/sessionScriptDefinitions'
import type { SessionScriptsManager } from '../scripts/sessionScriptsManager'
import type {
  SessionAgentId,
  AutomationState,
  SessionColorName,
  SessionCommitReceipt,
  SessionCreateOrigin,
  SessionCreateSpec,
  SessionDetailsSaved,
  SessionDetailsUpdate,
  SessionHistoryOpenSpec,
  SessionHistoryReference,
  SessionParentKind,
  SessionScriptRequest,
  SessionScriptStart,
  SessionTitleParts,
  SessionWorktreeDirectory,
  SessionWorktreePreview,
  SessionsOpErrorCode,
  SessionsOpResult,
} from '../sessionManagerApi.types'
import { LaunchBackoff } from './launchBackoff'
import { Reconciler, type ReconcileChange } from './reconciler'
import { WorktreeCleanupPacing } from '../../worktrees/worktreeRemoval'

/** What this class asks of the Host: five operations, all of them answering with a value. */
export interface SessionHostPort {
  runtimeCreate(request: {
    operationId: string
    runtimeSessionId: string
    launch: RuntimeLaunchSpec
  }): Promise<HostCallResult<RuntimeResult>>
  runtimeReplace(request: {
    target: RuntimeRef
    operationId: string
    launch: RuntimeLaunchSpec
  }): Promise<HostCallResult<RuntimeResult>>
  runtimeList(): Promise<HostCallResult<RuntimeListResult>>
  runtimeStop(target: RuntimeRef): Promise<HostCallResult<RuntimeMutationAck>>
  runtimeRemove(target: RuntimeRef): Promise<HostCallResult<RuntimeMutationAck>>
}

/**
 * The one thing a session wants from the project setup member: what installs this project, read in
 * the main copy and answered as repository-relative steps. It runs nothing and it decides nothing
 * about sessions - the install is a session of its own, on the Host, like everything else here that
 * takes time.
 */
export interface SessionSetupPort {
  /** `config` is the `setup` of the same `.worktree.json` read the agreement was checked over. */
  resolve(projectRoot: string, repositoryRoot: string, config: WorktreeConfigRead, scope?: SetupScope): Promise<SetupResolution>
  /** What a worktree whose record froze no setup variables runs with: this machine's settings now. */
  machineVariables(): Record<string, string>
}

/**
 * Taking a session's number and reading how far the count has got, and nothing else the number store
 * can do. The store stays lazy until a create, promotion, provider-history open or fork needs it.
 */
export interface SessionNumbersPort {
  /** Null when the number could not be taken: a session without a number, not a refused promotion. */
  allocate(projectPath: string, records: readonly SessionRecord[]): Promise<string | null>
  /** The highest number this project has already spent, which is what a title may claim. */
  highestIssued(projectPath: string, records: readonly SessionRecord[]): Promise<number>
  /** Whether an ad-hoc directory counts its own sessions: true only when no catalog project holds it. */
  countsAdHoc(path: string): boolean
}

/** Whose count numbers a session. The scopes differ in what digits typed into a title mean. */
interface SessionCounter {
  scope: 'project' | 'adHoc'
  directory: string
}

/**
 * Where a session's name goes into its Claude transcript. Narrow, and pointed at the subsystem's
 * declared write surface: `providers/` is imported by
 * `projectManager` and by nothing else. False means the name was not written, never a failed rename.
 */
export interface SessionClaudeTitlesPort {
  appendTitle(input: { cwd: string; nativeSessionId: string; title: string }): Promise<boolean>
}

export interface SessionLifecycleDeps {
  accounts?: SessionAccountsPort
  activityOf?: (sessionId: string) => import('../sessionManagerApi.types').SessionActivity | null
  localStateDir?: string
  controller: NonNullable<LaunchPlanOptions['controller']>
  records: SessionRecordsStore
  host: SessionHostPort
  hostGate?: HostGate
  localBefore: import('../../worktrees/worktreeLifecycle.types').LocalBeforeStep
  worktrees: SessionWorktreePort
  setup: SessionSetupPort
  /**
   * Whether this machine agreed to the commands a project declares, answerable before a worktree
   * exists - which is what lets a create be refused without leaving one behind.
   */
  agreement: Pick<CommandAgreement, 'gate' | 'agreed' | 'declared'>
  numbers: SessionNumbersPort
  codexSessions: Pick<CodexSessionFiles, 'launch' | 'identity'>
  /** The status line relay an interactive Claude launch is started with; null leaves it out. */
  claudeStatusLine: Pick<ClaudeStatusLine, 'settingsFileFor' | 'identity'>
  /** The status line relay an interactive Antigravity launch is started with; absent leaves it out. */
  antigravityStatusLine?: Pick<AntigravityStatusLine, 'settingsFileFor' | 'identity'>
  /** Where the tool of a direct-process run is on this machine, asked at every launch of one. */
  tools: Pick<RunTools, 'resolve'> & Partial<Pick<RunTools, 'node' | 'agentCli'>>
  claudeTitles: SessionClaudeTitlesPort
  /** Settles and collapses runs that are over, and takes a parent's runs with it when it goes. */
  scripts: SessionScriptsManager
  /** What an SVN action of a worktree session reads and writes beside the records and the runs. */
  finish: FinishDriverPorts
  svnActions: SvnActionPorts
  /** Where a fact the user has to know but cannot act on through the result goes. */
  report: (message: string) => void
  /**
   * Continues a merge whose resolver has just exited cleanly. Optional because the merge flow is
   * wired after the lifecycle: without it a resolved conflict simply waits for a person to press
   * Merge, which is the manual path everything else already falls back to.
   */
  resumeMerge?: (sessionId: string) => void
  /**
   * Whether this agent runs without being asked anything, read AT EVERY launch rather than captured:
   * the switch is a live setting, so turning it off reaches every session the next time one starts.
   * Absent means gated, which is what a consumer that knows nothing about the switch must get.
   */
  yoloFor?: (agentId: SessionRecordAgent['agentId']) => boolean
  /**
   * The model an agent should START on, read at every launch that FOUNDS a conversation, so the
   * setting stays live the same way yolo does. Absent means no opinion: nothing is emitted and the
   * agent keeps its own default, which is what a consumer that knows nothing about the setting must
   * get.
   */
  modelFor?: (agentId: SessionRecordAgent['agentId']) => string | undefined
  effortFor?: (agentId: SessionRecordAgent['agentId']) => string | undefined
  /**
   * Whether a Finish or Discard of this client has begun on a session whose record does not say so
   * yet: its first phase write is still on the way. Absent means none ever begins.
   */
  finishing?: (sessionId: string) => boolean
  /** Whether a Purge/erase is removing this session permanently, bypassing archival on close. */
  erasing?: (sessionId: string) => boolean
  /**
   * The agent tasks, read at every use because the composer wires them after this class exists.
   * Absent or null: no consumer run is a task, and every pointer is judged by its record alone.
   */
  agentTasks?: () => WorktreeAgentTasksPort | null
  /** Picks the account for a parentless background task (`AccountBroker.pick`); absent refuses background runs. */
  pickAccount?: () => Pick<AccountBroker, 'pick'>['pick'] | null
  /** Injected by tests; the default answers Claude's trust dialog in the file it reads it from. */
  seedClaudeTrust?: (cwd: string, claudeJsonPath?: string) => ClaudeTrustSeedResult
  /** Called after session records are removed, for best-effort cleanup of ephemeral per-session files. */
  onRemoved?: (records: readonly SessionRecord[]) => Promise<void>
  /** Both are injected by tests only. Ids are v4 UUIDs because Claude's `--session-id` demands one. */
  newId?: () => string
  now?: () => number
}

/** The internal marks, where the hand-off terminal of an agent task may lack a run link: its consumer named none. */
type SessionLaunchMarks = Omit<SessionInternalMarks, 'scriptOf' | 'sessionId'> & Partial<Pick<SessionInternalMarks, 'scriptOf' | 'sessionId'>>

/** A worktree a session can no longer be started in, and where its work went. */
interface GoneWorktree {
  worktreePath: string
  revisions: readonly string[]
}

export type ReopenRoute =
  | { kind: 'replace'; target: RuntimeRef }
  | { kind: 'create' }
  | { kind: 'live' }

/** Why a parent session is being stopped: `close` stops its services too, `restart` keeps them running. */
export type SessionStopIntent = 'close' | 'restart'

export interface ServiceRestore {
  runId: string
  parentId: string
  command: string
  cwd: string
  title: string
}

export interface HostRestartPlan {
  sessions: readonly string[]
  services: readonly ServiceRestore[]
}

/**
 * What happens when a gate's run is judged, one entry per gate, so a new gate does not compile until
 * it has both. `succeeded` answers the change that landed, or null.
 */
type ScriptGateHandlers = Record<SessionScriptGate, {
  succeeded(parentId: string): Promise<ReconcileChange | null>
  failed(parentId: string, reason: string, stopped: boolean): Promise<boolean>
}>

/**
 * Create, reopen, stop, remove, adopt and retry a failed setup, plus the reconcile pass that applies
 * what the Reconciler decided. Every domain failure comes back as a code; a throw here means an
 * invariant of this library was violated, never that something went wrong out in the world.
 *
 * **The create ordering is the point of this class.** The worktree first, then the record written as
 * `starting` carrying the `pendingOperationId` and its kind BEFORE the wire call, then the Host, then
 * the binding. A client that dies anywhere in that sequence leaves evidence the next reconcile can
 * finish: the record exists, it names the operation and what that operation was, and the Host
 * deduplicates the replay by that same id.
 *
 * **A pending record is evidence of a question, never of an answer.** A call that reached no decision
 * leaves one behind: it never got to the Host, it never had the authority to act, or the Host refused
 * it for something about itself that will be different next time. Only a Host that judged the REQUEST
 * has decided, and that refusal is written into the record instead of being asked again for ever.
 * Which answers are which is the whole of `decided`.
 */
export class SessionLifecycle {
  /** The broker caller of a worktree consumer's fallback task (Tools > Usage > Callers). */
  static readonly taskCallerConst = 'jamat-agent-task'

  private readonly hostGate: HostGate | undefined
  /** V1's bound, kept: a note is a paragraph about a session, not a document inside one. */

  private readonly agentActivityOf: NonNullable<SessionLifecycleDeps['activityOf']>
  private readonly records: SessionRecordsStore
  private readonly controller: SessionLifecycleDeps['controller']
  private readonly host: SessionHostPort
  private readonly worktrees: SessionWorktreePort
  private readonly setup: SessionSetupPort
  private readonly numbers: SessionNumbersPort
  private readonly codexSessions: SessionLifecycleDeps['codexSessions']
  private readonly claudeStatusLine: SessionLifecycleDeps['claudeStatusLine']
  private readonly antigravityStatusLine: SessionLifecycleDeps['antigravityStatusLine']
  private readonly tools: SessionLifecycleDeps['tools']
  private readonly localStateDir: string | undefined
  private readonly claudeTitles: SessionClaudeTitlesPort
  private readonly scripts: SessionScriptsManager
  private readonly report: (message: string) => void
  private resumeMerge: ((sessionId: string) => void) | null
  /** Judges and removes a worktree whose cleanup is due, detached; unwired, a pending cleanup waits. */
  private cleanWorktree: ((sessionId: string) => void) | null = null
  private readonly yoloFor: (agentId: SessionRecordAgent['agentId']) => boolean
  private readonly modelFor: (agentId: SessionRecordAgent['agentId']) => string | undefined
  private readonly effortFor: (agentId: SessionRecordAgent['agentId']) => string | undefined
  private readonly finishing: (sessionId: string) => boolean
  private readonly erasing: (sessionId: string) => boolean
  private readonly agentTasks: () => WorktreeAgentTasksPort | null
  private readonly pickAccount: () => Pick<AccountBroker, 'pick'>['pick'] | null
  private readonly seedClaudeTrust: (cwd: string, claudeJsonPath?: string) => ClaudeTrustSeedResult
  private readonly onRemoved: ((records: readonly SessionRecord[]) => Promise<void>) | undefined
  private readonly accounts: SessionAccountsPort | undefined
  private readonly newId: () => string
  private readonly now: () => number
  /** This client process's start: the first cleanup judgement after it is always due. */
  private readonly startedAt: number
  private startupNamingDone = false
  /**
   * The before chain, carved out of this class. It launches its runs through `runs`, which is handed
   * exactly the record writes a launch needs and nothing else - never `this`.
   */
  private readonly setupFlow: SetupFlow
  /** The after chain of a Finish, launched through the same `runs`. */
  private readonly finishScripts: FinishScriptsFlow
  /** The runs a live session asks for, launched through the same `runs`. */
  private readonly innerRuns: InnerRunFlow
  private readonly runs: ScriptRunLauncher
  /** Finish (Commit) and Discard of SVN worktrees, launched through the same `runs`. */
  readonly svnActions: FinishDriver
  private readonly gateHandlers: ScriptGateHandlers

  recoverLocalBefore(sessionId: string): Promise<boolean> { return this.setupFlow.recoverLocalBefore(sessionId) }

  constructor(deps: SessionLifecycleDeps) {
    this.controller = deps.controller
    this.accounts = deps.accounts
    this.agentActivityOf = deps.activityOf ?? (() => null)
    this.records = deps.records
    this.hostGate = deps.hostGate
    this.host = deps.hostGate?.guard(deps.host) ?? deps.host
    this.worktrees = deps.worktrees
    this.setup = deps.setup
    this.numbers = deps.numbers
    this.codexSessions = deps.codexSessions
    this.claudeStatusLine = deps.claudeStatusLine
    this.antigravityStatusLine = deps.antigravityStatusLine
    this.tools = deps.tools
    this.localStateDir = deps.localStateDir
    this.claudeTitles = deps.claudeTitles
    this.scripts = deps.scripts
    this.report = deps.report
    this.resumeMerge = deps.resumeMerge ?? null
    this.yoloFor = deps.yoloFor ?? (() => false)
    this.modelFor = deps.modelFor ?? (() => undefined)
    this.effortFor = deps.effortFor ?? (() => undefined)
    this.finishing = deps.finishing ?? (() => false)
    this.erasing = deps.erasing ?? (() => false)
    this.agentTasks = deps.agentTasks ?? (() => null)
    this.pickAccount = deps.pickAccount ?? (() => null)
    this.seedClaudeTrust = deps.seedClaudeTrust
      ?? ((cwd, file) => ClaudeTrustSeed.seed(cwd, file ?? ClaudeTrustSeed.defaultPath()))
    this.onRemoved = deps.onRemoved
    this.newId = deps.newId ?? (() => randomUUID())
    this.now = deps.now ?? (() => Date.now())
    this.startedAt = this.now()
    this.runs = new ScriptRunLauncher({
      host: this.host,
      launch: {
        plannedLaunch: (record, launch) => this.plannedLaunch(record, launch),
        launchProblem: (record) => this.launchProblemOf(record),
        bindLive: (record, result) => this.bindLive(record, result),
        endRefused: (record, detail) => this.endRefused(record, detail),
        markLaunchWait: (sessionId, reason) => this.markLaunchWait(sessionId, reason),
      },
    })
    this.setupFlow = new SetupFlow({
      hostGate: deps.hostGate,
      localBefore: deps.localBefore,
      detach: deps.svnActions.detach,
      svn: deps.svnActions.svn,
      records: this.records,
      setup: this.setup,
      worktrees: this.worktrees,
      agreement: deps.agreement,
      scripts: this.scripts,
      runs: this.runs,
      report: this.report,
      newId: this.newId,
      now: this.now,
      launch: {
        replayLaunch: (change) => this.replayLaunch(change),
        unrecordedWorktree: (facts) => this.unrecordedWorktree(facts),
        startRefusal: async (record) => this.finishingRefusal(record)
          ?? SessionLifecycle.goneOrNull(record.sessionId, await SessionLifecycle.worktreeGone(record)),
      },
    })
    this.finishScripts = new FinishScriptsFlow({
      hostGate: deps.hostGate,
      records: this.records,
      setup: this.setupFlow,
      agreement: deps.agreement,
      runs: this.runs,
      report: this.report,
      newId: this.newId,
      now: this.now,
      startedAt: this.startedAt,
      launch: {
        startRefusal: async (record) => this.finishingRefusal(record)
          ?? SessionLifecycle.goneOrNull(record.sessionId, await SessionLifecycle.worktreeGone(record)),
      },
    })
    this.innerRuns = new InnerRunFlow({ records: this.records, runs: this.runs, newId: this.newId, now: this.now })
    const actionDeps = {
      ...deps.svnActions,
      records: this.records,
      runs: this.runs,
      startRun: (spec, runId) => this.startRun(spec, runId),
      startWaitHelper: (request) => this.startWaitHelper(request),
      taskChoice: () => this.taskChoice(),
      taskRunOf: (runId) => this.taskRunOf(runId),
      stopRun: async (runId, manuallyStopped) => await this.cancelTaskRun(runId) ?? this.scripts.confirmStopped(runId, manuallyStopped),
      stopRefusal: (runId) => this.scripts.stopRefusalOf(runId),
      checks: this.finishScripts,
      stop: (sessionId) => this.stop(sessionId),
      report: this.report,
      newId: this.newId,
      now: this.now,
    } satisfies import('../../worktrees/worktreeFinish').SvnActionFlowDeps
    this.svnActions = WorktreeOperations.finish(actionDeps, deps.finish)
    this.gateHandlers = {
      before: {
        succeeded: (parentId) => this.setupFlow.applyBeforeSucceeded(parentId),
        failed: (parentId, reason) => this.setupFlow.applyBeforeFailed(parentId, reason),
      },
      finish: {
        succeeded: (parentId) => this.finishScripts.applyPassed(parentId),
        failed: (parentId, reason) => this.finishScripts.applyFailed(parentId, reason),
      },
      merge: {
        succeeded: async (parentId) => this.resumeMergeOf(parentId),
        failed: (parentId, reason) => this.applyResolveFailed(parentId, reason),
      },
      action: {
        succeeded: async (parentId) => await WorktreeLifecycle.onRunVerdict(this.svnActions, parentId, { kind: 'succeeded' })
          ? { kind: 'script-succeeded', sessionId: parentId, gate: 'action' }
          : null,
        failed: (parentId, reason, stopped) => WorktreeLifecycle.onRunVerdict(this.svnActions, parentId,
          { kind: 'failed', reason, ...stopped ? { stopped: true as const } : {} }),
      },
    }
  }

  /**
   * A consumer's run as an agent task (D8): the run id the consumer wrote to its pointer becomes the
   * task id, and the task runs with the environment a session launched in its directory gets
   * (`LaunchPlanner.taskEnvironmentOf`). A refused start stores nothing; the consumer's manual path
   * takes over.
   */
  async startRun(spec: AgentTaskSpec, runId: string): Promise<SessionsOpResult<{ sessionId: string }>> {
    const tasks = this.agentTasks()
    if (tasks === null) return { ok: false, code: 'invalid-spec', detail: 'Agent tasks are not available in this client' }
    const model = this.taskRunModelOf(spec)
    const runSpec = model === spec.agent.model ? spec : { ...spec, agent: { ...spec.agent, model } }
    let env: Record<string, string>
    try { env = await this.taskEnvironmentOf(runSpec, runId) }
    catch (error) { return { ok: false, code: 'invalid-spec', detail: `The agent task environment could not be prepared: ${ErrorText.of(error)}` } }
    const started = await tasks.start(runSpec, { taskId: runId, env })
    return started.ok ? { ok: true, value: { sessionId: started.value.taskId } }
      : { ok: false, code: 'invalid-spec', detail: started.detail }
  }

  /**
   * A new task without an explicit model inherits this client's configured or pinned launch default,
   * the same way a new terminal session does; a resume or fork keeps the conversation's own model.
   */
  private taskRunModelOf(spec: AgentTaskSpec): string | undefined {
    if (spec.agent.model !== undefined) return spec.agent.model
    const mode = spec.conversation.mode
    if (mode === 'new') return this.modelFor(spec.agent.agentId)
    else if (mode === 'resume' || mode === 'fork') return undefined
    else throw new Error(`Unknown agent task conversation mode: ${JSON.stringify(mode satisfies never)}`)
  }

  /**
   * Starts a parentless background task: picks the account through the broker under purpose
   * `background` for the task's one provider, then starts the task as `startRun` does (D16).
   */
  async startBackgroundRun(spec: AgentTaskBackgroundSpec, caller: string, runId: string): Promise<SessionsOpResult<{ sessionId: string }>> {
    if (this.agentTasks() === null) return { ok: false, code: 'invalid-spec', detail: 'Agent tasks are not available in this client' }
    const pick = this.pickAccount()
    if (pick === null) return { ok: false, code: 'invalid-spec', detail: 'Account broker is not available in this client' }
    const answer = await pick({ caller, purpose: 'background', providers: [spec.agent.agentId] })
    return this.startRun({ ...spec, agent: { ...spec.agent, accountId: answer.account.id }, link: { parentSessionId: null, terminal: {} } }, runId)
  }

  /** What a consumer's proposal reads (D15): the drivers, the agent settings and the fallback tasks. */
  async taskChoice(): Promise<WorktreeAgentTaskChoice> {
    const tasks = this.agentTasks()
    return {
      capabilitiesOf: (agentId) => tasks?.capabilitiesOf(agentId) ?? null,
      effortFor: (agentId) => this.effortFor(agentId),
      yoloFor: (agentId) => this.yoloFor(agentId),
      hasConversation: (input) => this.hasConversation(input),
      fallbacks: () => this.taskFallbacks(),
    }
  }

  /** Whether a conversation id has a stored transcript or database on disk that a fork can read (#109). */
  private async hasConversation(input: { agentId: AgentTaskAgentId; accountId: string; cwd: string; nativeSessionId: string }): Promise<boolean> {
    if (input.agentId === 'claude') {
      const claudeHome = this.accounts?.homeOf?.('claude', input.accountId)
      return await new ProviderTranscriptView({ claudeHome }).resolve({
        agentId: 'claude', cwd: input.cwd, nativeSessionId: input.nativeSessionId,
      }) !== null
    } else if (input.agentId === 'codex') {
      const codexHome = this.accounts?.homeOf?.('codex', input.accountId)
      return await new ProviderTranscriptView({ codexHome }).resolve({
        agentId: 'codex', cwd: input.cwd, nativeSessionId: input.nativeSessionId,
      }) !== null
    } else if (input.agentId === 'antigravity') {
      if (existsSync(AntigravityConfigHome.conversationDbFile(undefined, input.nativeSessionId))) return true
      return await new ProviderTranscriptView().resolve({
        agentId: 'antigravity', cwd: input.cwd, nativeSessionId: input.nativeSessionId,
      }) !== null
    } else throw new Error(`Unknown agent id: ${JSON.stringify(input.agentId satisfies never)}`)
  }

  /**
   * The fallback tasks of a proposal (D15): the account broker picks across Claude and Codex, so a
   * provider whose accounts are all spent goes after the other; the other runs on its default account.
   * Without a broker both run on their default accounts; a choice that fails runs on main.
   */
  private async taskFallbacks(): Promise<WorktreeAgentTaskFallback[]> {
    const agents = WorktreeAgentTasks.fallbackAgentsConst
    const pick = this.pickAccount()
    let first: WorktreeAgentTaskFallback | null = null
    if (pick !== null)
      try {
        const answer = await pick({ caller: SessionLifecycle.taskCallerConst, purpose: 'interactive', providers: agents })
        first = { agentId: answer.provider, accountId: answer.account.id }
      } catch (error) { this.report(`The account broker could not choose an account for an agent task: ${ErrorText.of(error)}`) }
    const rest: WorktreeAgentTaskFallback[] = []
    for (const agentId of agents)
      if (agentId !== first?.agentId) rest.push({ agentId, accountId: await this.defaultAccountOf(agentId) })
    return first === null ? rest : [first, ...rest]
  }

  private async defaultAccountOf(agentId: AgentTaskAgentId): Promise<string> {
    try { return (await this.accounts?.defaultAccount(agentId))?.accountId ?? 'main' }
    catch (error) {
      this.report(`The default ${agentId} account could not be chosen, so an agent task runs on main: ${ErrorText.of(error)}`)
      return 'main'
    }
  }

  /** The task-run state reader (V9): null for an id no agent task has. */
  taskRunOf(runId: string): AgentTaskRunRead | null {
    return WorktreeAgentTasks.runOf(this.agentTasks()?.info(runId) ?? null)
  }

  /** A run id no record holds and a task does: the task is cancelled by its consumer, true once it ended; null otherwise. */
  cancelTaskRun(runId: string): Promise<boolean | null> {
    return WorktreeAgentTasks.cancelRun(this.agentTasks(), runId, this.records.get(runId) !== null)
  }

  /**
   * The hand-off terminal of an agent task (D13): a session under the task id that resumes the
   * task's conversation on its profile, model and effort, in its directory, with the marks its
   * consumer gave it, so pointer, gate and row stay (D8). The permission mark is Claude's alone; the
   * Jamat tools are added at every launch of the session by its id (`taskToolsOf`).
   */
  async resumeAgentTask(request: AgentTaskTerminalResume): Promise<SessionsOpResult<{ sessionId: string }>> {
    const { spec } = request
    if (this.records.get(request.sessionId) !== null)
      return { ok: false, code: 'invalid-spec', detail: `Session ${request.sessionId} exists already` }
    const agentId = spec.agent.agentId
    const marks = spec.link.terminal
    const permission = agentId === 'claude' ? marks.permission : undefined
    const scriptOf = this.activeScriptLink(request)
    const parent = scriptOf === undefined
      ? marks.parent ?? (spec.link.parentSessionId === null ? undefined : { sessionId: spec.link.parentSessionId, kind: 'worker' as const })
      : undefined
    return this.createWith({
      kind: 'agent',
      directory: { mode: 'adHoc', path: spec.cwd },
      agent: { agentId, accountId: spec.agent.accountId, mode: 'resume', nativeSessionId: request.nativeSessionId,
        ...spec.agent.model === undefined ? {} : { model: spec.agent.model }, ...spec.agent.effort === undefined ? {} : { effort: spec.agent.effort } },
      title: spec.title,
      ...parent === undefined ? {} : { parent: { sessionId: parent.sessionId, kind: parent.kind } },
    }, { marks: { sessionId: request.sessionId, ...scriptOf === undefined ? {} : { scriptOf },
      ...permission === undefined ? {} : { permission } } })
  }

  /**
   * Keeps the consumer's script link only while the task still ran on an active gate. Once the task
   * ended, or its action gate moved on, a script link would make the reconciler stop the hand-off
   * terminal with "its merger was stopped" and collapse its record (D16).
   */
  private activeScriptLink(request: AgentTaskTerminalResume): SessionRecordScriptLink | undefined {
    const link = request.spec.link.terminal.scriptOf
    if (link === undefined || request.afterEnd === true) return undefined
    const definition = SessionScriptDefinitions.of(link)
    if (definition.gate !== 'action') return link
    const parent = this.records.get(link.sessionId)
    if (parent === null || (parent.worktreeLifecycle === undefined && parent.svnAction === undefined)) return link
    return definition.pointerOf(parent) === request.sessionId ? link : undefined
  }

  /** The environment of a continued agent task, by the rule of its start; refused when its profile is gone. */
  async agentTaskEnvironment(spec: AgentTaskSpec, taskId: string): Promise<{ ok: true; env: Record<string, string> } | { ok: false; detail: string }> {
    const agentId = spec.agent.agentId
    if ((agentId === 'claude' || agentId === 'codex') && this.accounts !== undefined && !this.accounts.exists(agentId, spec.agent.accountId))
      return { ok: false, detail: `The ${agentId} profile ${spec.agent.accountId} of the task is gone` }
    try {
      return { ok: true, env: await this.taskEnvironmentOf(spec, taskId) }
    } catch (error) {
      return { ok: false, detail: `The agent task environment could not be prepared: ${ErrorText.of(error)}` }
    }
  }

  /**
   * The environment of a task, by the rule of a session launched in its directory: the account's
   * profile, the variables of the worktree holding the directory, and the SVN shim inside an SVN
   * worktree. A Claude task gets no status line and no trust seed: it has no terminal.
   */
  private async taskEnvironmentOf(spec: AgentTaskSpec, taskId: string): Promise<Record<string, string>> {
    const agentId = spec.agent.agentId
    const accountEnv = this.accounts !== undefined && (agentId === 'claude' || agentId === 'codex')
      ? await this.accounts.launchEnv(agentId, spec.agent.accountId, spec.cwd,
        { yolo: spec.policy.approvals === 'allow-all', model: spec.agent.model, effort: spec.agent.effort })
      : {}
    const svnOwner = this.records.list().find((candidate) => candidate.worktree?.kind === 'svn'
      && PathCompare.isInside(candidate.worktree.worktreePath, spec.cwd))
    return LaunchPlanner.taskEnvironmentOf(taskId, { accountEnv, controller: this.controller, tools: this.tools, localStateDir: this.localStateDir,
      worktreeVariables: this.worktreeVariablesAt(spec.cwd),
      ...(svnOwner?.worktree === undefined ? {} : { svnShimWorktree: svnOwner.worktree.worktreePath }) })
  }

  /**
   * The one place a launch is planned in this file, and the reason it exists: yolo is decided by the
   * RECORD'S KIND rather than by the call site, so a setup shell can never pick it up and a sixth
   * launch site added later has nowhere to forget it. Nothing else here may call
   * `LaunchPlanner.plan` directly.
   *
   * It is also the only effect on the path: Claude's directory trust is a write into its own config
   * file, and this is where the launch stops being a plan and starts being a process.
   *
   * `launch` is spelled out at every call site on purpose, because the two settings do NOT share a
   * rule. Yolo is decided by the record's kind and applies to every launch. A model applies only to
   * the launch that FOUNDS a conversation: passing `--model` on a reopen would drag a session the
   * user had remodelled from inside, with `/model`, back to the default on every client restart.
   * Making it a parameter rather than something inferred here means a sixth launch site added later
   * has nowhere to leave the decision implicit either.
   */
  private async plannedLaunch(
    record: SessionRecord,
    launch: 'create' | 'reopen',
    options?: LaunchPlanOptions,
    prepareAccount?: () => Promise<Record<string, string>>,
  ): Promise<RuntimeLaunchSpec> {
    const agentId = record.agent?.agentId
    const yolo = record.kind === 'agent' && agentId !== undefined && this.yoloFor(agentId)
    let model: string | undefined
    let effort: string | undefined
    if (launch === 'create') {
      model = record.kind === 'agent' ? record.agent?.model : undefined
      effort = record.kind === 'agent' && agentId !== undefined ? record.agent?.effort ?? this.effortFor(agentId) : undefined
    } else if (launch === 'reopen') {
      model = undefined
      effort = undefined
    } else throw new Error(`Unknown launch: ${JSON.stringify(launch)}`)
    const settings = { yolo, model, effort }
    const account = SessionAccounts.ref(record)
    let accountEnv: Record<string, string> = {}
    try {
      if (prepareAccount) accountEnv = await prepareAccount()
      else if (account !== null && this.accounts && (account.agentId === 'claude' || account.agentId === 'codex'))
        accountEnv = await this.accounts.launchEnv(account.agentId, account.accountId, LaunchPlanner.cwdOf(record), settings)
    } catch (error) {
      await this.endRefused(record, `Account preflight failed: ${ErrorText.of(error)}`)
      throw error
    }
    const parentId = record.scriptOf?.sessionId ?? record.parent?.sessionId
    const parent = parentId === undefined ? undefined : this.records.get(parentId)
    const svnShimWorktree = parent?.worktree?.kind === 'svn'
      && PathCompare.isInside(parent.worktree.worktreePath, LaunchPlanner.cwdOf(record)) ? parent.worktree.worktreePath : undefined
    options = { ...options, accountEnv, controller: this.controller, tools: this.tools, localStateDir: this.localStateDir,
      worktreeVariables: this.worktreeVariablesOf(record),
      ...(svnShimWorktree === undefined ? {} : { svnShimWorktree }) }
    if (record.kind === 'shell')
      return LaunchPlanner.plan(record, { ...options, tools: this.tools })
    else if (record.kind === 'agent') {
      if (yolo && agentId === 'claude') this.seedTrust(record, accountEnv)
      // Every interactive Claude launch, a reopen as much as a create: the window is read off the
      // running process, so a resumed conversation needs the relay as much as a new one. A one-shot
      // run draws no status line at all.
      // The launch generation binds the relay's report of the conversation to this runtime (UA1-J14-1).
      const launchId = record.agent?.identityLaunchId
      const cwd = LaunchPlanner.cwdOf(record)
      const claudeSettingsFile = agentId === 'claude' && !record.agent?.oneShot
        ? this.claudeStatusLine.settingsFileFor(cwd,
          launchId === undefined ? undefined : { sessionId: record.sessionId, launchId },
          record.agent?.writeRoot === undefined ? undefined : { writeRoot: record.agent.writeRoot }) ?? undefined
        : agentId === 'antigravity'
          ? this.antigravityStatusLine?.settingsFileFor(
            record.agent?.oneShot || launchId === undefined ? undefined : { sessionId: record.sessionId, launchId },
            {
              includeStatusLine: !record.agent?.oneShot,
              trustedDirectory: yolo && record.agent?.permission === undefined ? cwd : undefined,
            },
          ) ?? undefined
          : undefined
      const claudeAddDirs = this.claudeAddDirsOf(record, parent)
      const taskTools = this.taskToolsOf(record)
      const effective = { ...options, yolo, model, effort, claudeAddDirs, claudeSettingsFile,
        jamatCli: this.agentCli(), workerCli: this.workerCli(record),
        ...taskTools === undefined ? {} : { taskTools } }
      return LaunchPlanner.plan(record, { ...effective,
        codexBridge: (native, args) => this.codexSessions.launch(record, native, args, effective),
      })
    }
    else
      throw new Error(`Unknown session kind: ${JSON.stringify(record.kind)}`)
  }

  /**
   * The Jamat tools of a hand-off terminal (D13), read at every launch by the session id, which is
   * the task id, so a reopen keeps them too. Claude reads them from an owner-only `--mcp-config` file
   * in the task's folder; Codex gets them as app-server overrides (`CodexSessionFiles`); any other
   * session gets none.
   */
  private taskToolsOf(record: SessionRecord): LaunchPlanOptions['taskTools'] {
    const tools = this.agentTasks()?.terminalToolsOf(record.sessionId) ?? null
    const agentId = record.agent?.agentId
    if (tools === null || agentId === undefined) return undefined
    if (agentId === 'claude') {
      const configFile = join(tools.directory, LaunchPlanner.claudeMcpConfigFileNameConst)
      mkdirSync(tools.directory, { recursive: true })
      writeFileSync(configFile, LaunchPlanner.claudeMcpConfigOf(tools.launch), { encoding: 'utf8', mode: 0o600 })
      return { launch: tools.launch, configFile }
    }
    else if (agentId === 'codex' || agentId === 'antigravity') return { launch: tools.launch, configFile: null }
    else throw new Error(`Unknown agent: ${JSON.stringify(agentId satisfies never)}`)
  }

  /**
   * Directories outside `cwd` that a permission-restricted Claude run (`accept-edits` resolver or
   * interactive `merger`) reads: its parent's script-logs folder for the conflict/merge brief, and
   * for a merger the active action's saved-copies folder for diverged files.
   */
  private claudeAddDirsOf(record: SessionRecord, parent: SessionRecord | null | undefined): string[] | undefined {
    const permission = record.agent?.permission
    if (record.agent?.agentId !== 'claude' || permission === undefined || this.localStateDir === undefined)
      return undefined
    const parentId = record.scriptOf?.sessionId
    if (parentId === undefined || !ScriptLogStore.isPlainId(parentId)) return undefined
    const dirs = [join(OrchestratorPaths.scriptLogsIn(this.localStateDir), parentId)]
    if (permission === 'accept-edits') return dirs
    else if (permission === 'merger') {
      const actionId = parent?.worktreeLifecycle?.actionId ?? parent?.svnAction?.actionId
      if (actionId !== undefined && ScriptLogStore.isPlainId(actionId))
        dirs.push(join(OrchestratorPaths.worktreeResultsIn(this.localStateDir), actionId, 'saved'))
      return dirs
    }
    else throw new Error(`Unknown agent permission: ${JSON.stringify(permission satisfies never)}`)
  }

  /**
   * What a launch inside a worktree carries so it sees the dependency layout the worktree's setup
   * made: the variables frozen on the record that owns the worktree. A launch in a main copy or any
   * other directory gets none. The owner is the record itself, else the newest record whose worktree
   * holds the launch directory: a script run, a merger, a resolver or a terminal opened there. Newest,
   * because a removed worktree's record keeps its path and a later worktree may take the same name.
   */
  private worktreeVariablesOf(record: SessionRecord): Record<string, string> {
    return this.worktreeVariablesAt(LaunchPlanner.cwdOf(record), record)
  }

  /** The same rule for a directory, as an agent task launched there reads it; `record` is preferred when it holds the directory. */
  private worktreeVariablesAt(cwd: string, record?: SessionRecord): Record<string, string> {
    const holds = (candidate: SessionRecord) =>
      candidate.worktree !== undefined && PathCompare.isInside(candidate.worktree.worktreePath, cwd)
    const owner = record !== undefined && holds(record) ? record : this.records.list().filter(holds)
      .reduce<SessionRecord | null>((newest, candidate) => newest === null || candidate.createdAt > newest.createdAt ? candidate : newest, null)
    if (owner?.worktree === undefined) return {}
    return owner.worktree.setupVariables ?? this.setup.machineVariables()
  }

  /** The CLI lines this worker's handoffs give, which its launch allows; absent where this machine has no CLI. */
  private workerCli(record: SessionRecord): string[] | undefined {
    if (record.worktree?.kind !== 'svn') return undefined
    const tool = this.tools.resolve('jamat-cli')
    return tool.ok ? WorkerHandoffs.linesOf((args) => WorkerHandoffs.lineFor(tool, record, args)) : undefined
  }

  /** This client's own Jamat CLI line, which a merger's rights name; absent where this machine has none. */
  private agentCli(): string | undefined {
    const cli = this.tools.agentCli?.()
    return cli?.ok ? cli.command : undefined
  }

  /**
   * Why a direct-process run cannot start on this machine, in the tool's own words, or null. Asked
   * before a launch is planned, which would throw instead: a missing tool ends the run with this
   * reason and never falls back to a shell that might find something else.
   */
  private launchProblemOf(record: SessionRecord): string | null {
    const hostProblem = record.scriptOf === undefined ? null : this.hostGate?.managedProblemOf()
    if (hostProblem) return hostProblem
    if (record.process === undefined) return null
    const resolved = this.tools.resolve(record.process.tool)
    return resolved.ok ? null : resolved.detail
  }

  /** Best effort: the worst a failure may do is cost one sentence, never the launch. */
  private seedTrust(record: SessionRecord, accountEnv: Record<string, string>): void {
    const seeded = this.seedClaudeTrust(LaunchPlanner.cwdOf(record), ClaudeTrustSeed.defaultPath({ ...process.env, ...accountEnv }))
    if (seeded.problem !== null)
      this.report(`Session ${record.sessionId}: Claude's trust file could not be written `
        + `(${seeded.problem}); Claude will ask about this directory itself`)
  }

  /**
   * Wired after construction because the merge flow needs the lifecycle to exist first, which is the
   * ordinary init-phase setter rather than a start() argument.
   */
  setResumeMerge(resume: (sessionId: string) => void): void {
    this.resumeMerge = resume
  }

  /** Presses Finish again once its checks passed; unwired, a passed chain waits for the next press. */
  setContinueFinish(resume: (sessionId: string) => void): void {
    this.finishScripts.setContinueFinish(resume)
  }

  /** Asked by a Finish press before the finisher runs; see `FinishScriptsFlow.gate`. */
  async finishChecks(
    sessionId: string,
    acknowledgeSetup: string | undefined,
    finisherRefusal: SessionsOpResult<never> | null,
  ): Promise<FinishChecksGate> {
    return this.finishScripts.gate(sessionId, acknowledgeSetup, finisherRefusal)
  }

  /** A shell run the live session `parentId` asks for; see `InnerRunFlow.start`. */
  async runScript(parentId: string, request: SessionScriptRequest): Promise<SessionsOpResult<SessionScriptStart>> {
    return this.innerRuns.start(parentId, request)
  }

  /** Wired after construction for the reason `setResumeMerge` is: the finish flow needs this store loaded. */
  setCleanWorktree(clean: (sessionId: string) => void): void {
    this.cleanWorktree = clean
  }

  static readonly commitReceiptsMaxConst = 50
  static readonly receiptPathsMaxConst = 200

  /**
   * A Jamat review committed, or went to TortoiseSVN and closed. The session of the split takes a
   * receipt for every scope (a run's goes to the session it runs for), and so does the session whose
   * SVN worktree holds a scope. That worktree is removed once the session's process ended and nothing
   * is left in it. A Finish removes its own worktree, and a cleanup already pending keeps its trigger:
   * a Discard that did not finish must not start counting the changes it threw away.
   */
  async noteCommitted(receipt: SessionCommitReceipt): Promise<SessionsOpResult> {
    const at = this.now()
    const entries = SessionLifecycle.receiptsOf(receipt, at)
    const targets = new Map<string, { entries: SessionRecordCommitReceipt[]; holds: boolean }>()
    const split = this.records.get(receipt.sessionId)
    const owner = split?.scriptOf?.sessionId ?? split?.sessionId
    if (owner !== undefined && this.records.get(owner)) targets.set(owner, { entries: [...entries], holds: false })
    const records = this.records.list()
    for (const entry of entries) {
      const holder = records.find((candidate) => candidate.worktree?.kind === 'svn'
        && PathCompare.isInside(candidate.worktree.worktreePath, entry.scopeRoot))
      if (!holder) continue
      const target = targets.get(holder.sessionId) ?? { entries: [], holds: false }
      if (!target.entries.includes(entry)) target.entries.push(entry)
      target.holds = true
      targets.set(holder.sessionId, target)
    }
    let latched = false
    for (const [sessionId, target] of targets) {
      const landed = await this.writeTwice(sessionId, (current) => {
        const next: SessionRecord = { ...current,
          commitReceipts: [...current.commitReceipts ?? [], ...target.entries].slice(-SessionLifecycle.commitReceiptsMaxConst) }
        return next
      })
      latched ||= !landed
      if (landed && target.holds) await this.svnActions.foreignCommit(sessionId, target.entries)
    }
    return latched ? OperationOutcomes.latched() : { ok: true, value: undefined }
  }

  /**
   * Launches a visible Solve-with-agent helper terminal as a `worker` child of the waiting session
   * in `request.cwd`, with the person's ordinary agent settings and the SVN write shim. Forks the
   * worker's conversation when the agent supports it and the conversation exists on disk; otherwise
   * starts a new conversation without changing the worker's conversation.
   */
  async startWaitHelper(request: { parentSessionId: string; cwd: string; writeRoot?: string; title: string; prompt: string }): Promise<SessionsOpResult<{ sessionId: string; title: string }>> {
    const parent = this.records.get(request.parentSessionId)
    if (parent === null) return OperationOutcomes.notFound(request.parentSessionId)
    const agent = await this.waitHelperAgentOf(parent, request.cwd, request.prompt)
    const spec: SessionCreateSpec = {
      kind: 'agent',
      directory: { mode: 'adHoc', path: request.cwd },
      title: request.title,
      parent: { sessionId: parent.sessionId, kind: 'worker' },
      agent,
    }
    const created = await this.createWith(spec, {
      titleFinal: true,
      ...request.writeRoot === undefined ? {} : { marks: { writeRoot: request.writeRoot } },
    })
    if (!created.ok) return created
    const title = this.records.get(created.value.sessionId)?.title ?? request.title
    return { ok: true, value: { sessionId: created.value.sessionId, title } }
  }

  private async waitHelperAgentOf(parent: SessionRecord, cwd: string, prompt: string): Promise<NonNullable<SessionCreateSpec['agent']>> {
    const parentAgent = parent.kind === 'agent' ? parent.agent : undefined
    if (parentAgent !== undefined) {
      const agentId = parentAgent.agentId
      const accountId = parentAgent.accountId ?? 'main'
      const nativeId = parentAgent.nativeSessionId
      const sameCwd = PathCompare.comparable(LaunchPlanner.cwdOf(parent)) === PathCompare.comparable(cwd)
      const confirmed = AgentPresets.identityConfirmed(parentAgent)
      const canFork = nativeId !== undefined && nativeId.trim() !== '' && sameCwd && confirmed
        && await this.hasConversation({ agentId, accountId, cwd, nativeSessionId: nativeId })
      if (canFork) {
        if (AgentPresets.forksInCli(agentId))
          return { agentId, accountId, mode: 'fork', forkParentId: nativeId, initialPrompt: prompt }
        const tasks = this.agentTasks()
        if (tasks !== null) {
          const forked = await tasks.forkStored(agentId, { nativeSessionId: nativeId, cwd })
          if (forked.ok)
            return { agentId, accountId, mode: 'resume', nativeSessionId: forked.nativeSessionId, forkParentId: nativeId, initialPrompt: prompt }
          this.report(`Session ${parent.sessionId}: Fix with helper could not fork ${agentId} conversation ${nativeId} (${forked.detail}); starting a new conversation`)
        }
      }
      return { agentId, accountId, mode: 'new', initialPrompt: prompt }
    }
    const fallbacks = await this.taskFallbacks()
    const chosen = fallbacks[0] ?? { agentId: 'claude' as const, accountId: 'main' }
    return { agentId: chosen.agentId, accountId: chosen.accountId, mode: 'new', initialPrompt: prompt }
  }

  /** One receipt per scope, in commit order; a path belongs to the deepest scope that holds it. */
  private static receiptsOf(receipt: SessionCommitReceipt, at: number): SessionRecordCommitReceipt[] {
    const deepestFirst = [...receipt.scopes].sort((left, right) =>
      PathCompare.normalized(right.scopeRoot).length - PathCompare.normalized(left.scopeRoot).length)
    const paths = new Map<string, string[]>()
    for (const path of receipt.paths) {
      const scope = deepestFirst.find((candidate) => PathCompare.isInside(candidate.scopeRoot, path))
      if (scope === undefined) continue
      const list = paths.get(scope.scopeRoot) ?? []
      if (list.length < SessionLifecycle.receiptPathsMaxConst)
        list.push(PathCompare.normalized(path).slice(PathCompare.normalized(scope.scopeRoot).length + 1) || '.')
      paths.set(scope.scopeRoot, list)
    }
    return receipt.scopes.map((scope) => ({ scopeRoot: scope.scopeRoot, revision: scope.revision,
      paths: paths.get(scope.scopeRoot) ?? [], at }))
  }

  /** Tried twice: a failed atomic rename is often transient. A record gone meanwhile needs nothing. */
  private async writeTwice(sessionId: string, compose: (current: SessionRecord) => SessionRecord): Promise<boolean> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (!this.records.get(sessionId) || await this.records.update(sessionId, compose)) return true
    }
    return false
  }

  /**
   * A caller asks for the removal of an SVN worktree once the session's process ended, and for a
   * judgement at the next pass. The checks stay: changes keep the worktree, an unlanded commit waits.
   * A pending cleanup keeps its trigger, so an unfinished Discard is not turned into one that keeps
   * the changes it threw away.
   */
  async requestWorktreeCleanup(sessionId: string): Promise<SessionsOpResult> {
    const record = this.records.get(sessionId)
    if (!record) return { ok: false, code: 'not-found', detail: `No session ${sessionId}` }
    if (record.retiredWorktree !== undefined)
      return SessionLifecycle.goneRefusal(sessionId, {
        worktreePath: record.retiredWorktree.worktreePath,
        revisions: record.retiredWorktree.revisions,
      })
    const worktree = record.worktree
    if (worktree === undefined)
      return { ok: false, code: 'invalid-spec', detail: `Session ${sessionId} has no worktree` }
    const kind = worktree.kind ?? 'git'
    if (kind === 'git')
      return {
        ok: false,
        code: 'invalid-spec',
        detail: `${worktree.worktreePath} is a Git worktree; only an SVN worktree is removed after its session`,
      }
    else if (kind !== 'svn') throw new Error(`Unknown worktree kind: ${JSON.stringify(kind satisfies never)}`)
    const finishing = this.finishingRefusal(record)
    if (finishing) return finishing
    if (!await this.records.update(sessionId, (latest) => {
      if (latest.worktree?.worktreePath !== worktree.worktreePath || this.finishingRefusal(latest)) return null
      const current = latest.worktreeCleanup
      return { ...latest, worktreeCleanup: current?.phase === 'pending'
        ? WorktreeCleanupPacing.pending(current.trigger, current.requestedAt)
        : WorktreeCleanupPacing.pending('requested', this.now()) }
    })) return OperationOutcomes.latched()
    return { ok: true, value: undefined }
  }

  /** Recover confirmations written while the UI was closed, including terminals that already ended. */
  async nameConversationsOnStartup(): Promise<void> {
    if (this.startupNamingDone) return
    this.startupNamingDone = true
    for (const record of this.records.list())
      if (SessionLifecycle.tracksIdentity(record)) await this.applyConfirmedName(record.sessionId)
  }

  /**
   * A session this library starts for itself: same create, with the id already chosen and the two
   * marks that say what it is. No consumer calls it since the resolvers and the merger became agent
   * tasks (D23); the tests build marked records through it. The marks are exactly what the wire
   * spec refuses to carry - a person cannot ask for a one-shot run, nor claim a session is a script
   * run of somebody else's.
   */
  async createInternal(
    spec: SessionCreateSpec,
    marks: SessionInternalMarks,
  ): Promise<SessionsOpResult<{ sessionId: string }>> {
    return this.createWith(spec, { marks })
  }

  async createCommandSession(spec: Omit<SessionCreateSpec, 'kind' | 'agent'>, command: string,
    prepareAccount?: () => Promise<Record<string, string>>): Promise<SessionsOpResult<{ sessionId: string }>> {
    return this.createWith({ ...spec, kind: 'shell' }, { command, prepareAccount })
  }

  /**
   * A session somebody ASKED for, and the reason this door takes no marks: the sentence above
   * used to be enforced by nobody. `create(spec, marks)` was public with the widened signature, so
   * any caller could hand over the two marks the wire refuses to carry, and what stopped them was
   * that none happened to. There are two doors now and the compiler holds the difference. The
   * origin is no mark: it is a fact of the control request (its envelope's operation id), which the
   * registry hands over and no body can write.
   */
  async create(spec: SessionCreateSpec, origin?: SessionCreateOrigin): Promise<SessionsOpResult<{ sessionId: string }>> {
    return this.createWith(spec, { origin })
  }

  /**
   * The third door: a create whose title has already been through the counter. The two history
   * paths beside it compose `NNN - name` and `NNN-MMM - name` out of the parent's number and the one
   * they take, and only they can - a fork's pair says which session it came out of, and this class
   * cannot rebuild it from a spec. Asking the counter again in `createWith` would spend a second
   * number and hand the fork a plain one.
   */
  private async createComposed(
    spec: SessionCreateSpec,
  ): Promise<SessionsOpResult<{ sessionId: string }>> {
    return this.createWith(spec, { titleFinal: true })
  }

  async historyReferences(
    directory: SessionHistoryOpenSpec['directory'],
  ): Promise<SessionsOpResult<{ references: SessionHistoryReference[] }>> {
    const problem = SessionLifecycle.directoryProblem(directory)
    if (problem) return { ok: false, code: 'invalid-spec', detail: problem }
    if (directory.mode !== 'project')
      return { ok: false, code: 'invalid-spec', detail: 'history needs a catalog project' }
    await this.captureProjectConfirmedIds(directory.projectPath)
    const references: SessionHistoryReference[] = []
    for (const record of this.records.listAll()) {
      if (!SessionLifecycle.isProjectRecord(record, directory.projectPath)) continue
      const agent = record.agent
      if (!agent?.nativeSessionId) continue
      references.push({
        sessionId: record.sessionId,
        agentId: agent.agentId,
        nativeSessionId: agent.nativeSessionId,
        title: record.title,
        titleParts: SessionTitle.partsOf(record.title),
        life: record.life,
        endedAt: record.endedAt ?? null,
      })
    }
    return { ok: true, value: { references } }
  }

  async openHistory(
    spec: SessionHistoryOpenSpec,
  ): Promise<SessionsOpResult<{ sessionId: string }>> {
    const problem = SessionLifecycle.historyOpenProblem(spec)
    if (problem) return { ok: false, code: 'invalid-spec', detail: problem }
    await this.captureProjectConfirmedIds(spec.directory.projectPath)
    const activeMatching = this.records.list().filter((record) => SessionLifecycle.matchesHistorySpec(record, spec))
    const archivedMatching = this.records.archived().filter((record) => SessionLifecycle.matchesHistorySpec(record, spec))
    const runningRecord = activeMatching.find((record) => record.life === 'starting' || record.life === 'live')
    const latestArchived = archivedMatching.reduce<SessionRecord | undefined>(
      (best, record) => best === undefined || (record.endedAt ?? 0) >= (best.endedAt ?? 0) ? record : best,
      undefined,
    )
    // Active ended records take precedence over archived ones; among archived matches, latest endedAt wins (V4).
    const known = runningRecord ?? activeMatching.at(-1) ?? latestArchived
    if (spec.action === 'fork') return this.createHistoryRecord(spec, 'fork', known ?? null)
    if (spec.action === 'rerun' && (spec.providerActive || runningRecord !== undefined))
      return { ok: false, code: 'invalid-spec', detail: 'This session is running. Select Fork to start a separate session.' }
    if (!spec.providerActive && runningRecord === undefined && known !== undefined && known.retiredWorktree === undefined) {
      if (!await this.records.restore(known.sessionId)) return OperationOutcomes.archivedRestoreFailed(known.sessionId)
      const reopened = await this.reopen(known.sessionId)
      if (!reopened.ok) return reopened
      return { ok: true, value: { sessionId: known.sessionId } }
    }
    return this.createHistoryRecord(
      spec,
      spec.providerActive || runningRecord !== undefined ? 'fork' : 'resume',
      known ?? null,
    )
  }

  private async createHistoryRecord(
    spec: SessionHistoryOpenSpec,
    mode: 'resume' | 'fork',
    parent: SessionRecord | null,
  ): Promise<SessionsOpResult<{ sessionId: string }>> {
    const parts = parent === null
      ? { number: null, name: SessionTitle.normalizeName(spec.providerName) }
      : SessionTitle.partsOf(parent.title)
    if (mode === 'resume') {
      const token = await this.numbers.allocate(spec.directory.projectPath, this.records.list())
      return this.createComposed({
        kind: 'agent',
        directory: spec.directory,
        agent: { agentId: spec.agentId, mode, nativeSessionId: spec.nativeSessionId },
        title: SessionTitle.compose(token, parts.name),
      })
    }
    else if (mode === 'fork')
      return this.forkConversation(
        spec.directory,
        spec.agentId,
        spec.nativeSessionId,
        parts,
        SessionTitle.compose(parts.number, parts.name),
      )
    else
      throw new Error(`Unknown history launch mode: ${JSON.stringify(mode)}`)
  }

  private async createWith(
    spec: SessionCreateSpec,
    options?: {
      marks?: SessionLaunchMarks
      command?: string
      prepareAccount?: () => Promise<Record<string, string>>
      /** Set by `createComposed` alone: the title has already been through the counter. */
      titleFinal?: true
      /** Set by `create` alone, for a session a control request asked for. */
      origin?: SessionCreateOrigin
    },
  ): Promise<SessionsOpResult<{ sessionId: string }>> {
    const hostProblem = this.hostGate?.problemOf(options?.marks?.scriptOf !== undefined || spec.worktree !== undefined)
    if (hostProblem) return { ok: false, code: 'host-unreachable', detail: hostProblem }
    const marks = options?.marks
    const problem = SessionLifecycle.specProblem(spec)
    if (problem) return { ok: false, code: 'invalid-spec', detail: problem }
    const accountManaged = (agentId: SessionAgentId): agentId is 'claude' | 'codex' =>
      agentId === 'claude' || agentId === 'codex'
    const selectedAccount = spec.kind === 'agent' && spec.agent
      ? {
        agentId: spec.agent.agentId,
        accountId: spec.agent.accountId
          ?? (accountManaged(spec.agent.agentId) ? (await this.accounts?.defaultAccount(spec.agent.agentId))?.accountId : undefined)
          ?? 'main',
      }
      : spec.account
    if (selectedAccount && !(accountManaged(selectedAccount.agentId) && this.accounts
      ? this.accounts.exists(selectedAccount.agentId, selectedAccount.accountId)
      : selectedAccount.accountId === 'main'))
      return { ok: false, code: 'invalid-spec', detail: 'account not found' }
    if (spec.kind === 'agent' && spec.agent && selectedAccount)
      spec = { ...spec, agent: { ...spec.agent, accountId: selectedAccount.accountId } }
    const notified = spec.worktree?.notify?.sessionId
    if (notified !== undefined && this.records.get(notified) === null)
      return { ok: false, code: 'invalid-spec', detail: `The worktree notify names session ${notified}, which this computer does not have` }
    const parentId = spec.parent?.sessionId
    if (parentId !== undefined) {
      const parent = this.records.get(parentId)
      if (parent === null)
        return { ok: false, code: 'invalid-spec', detail: `The parent names session ${parentId}, which this computer does not have` }
      if (parent.scriptOf !== undefined)
        return { ok: false, code: 'invalid-spec', detail: `Session ${parentId} is a script run and cannot be a parent` }
    }
    // The READ latch, and only that: a file that could not be read refuses every write for the rest
    // of the session, so asking here is what stops a worktree being cut for a record that could
    // never be written. It says NOTHING about a file that read cleanly and cannot be written - that
    // one is only visible when the write itself comes back false, and it is answered where it
    // happens, by naming what the worktree left behind.
    if (this.records.latched) return OperationOutcomes.latched()
    // First, because the number and the agreement are both read for the place the worktree stands,
    // and a refusal here leaves nothing behind.
    const placed = await this.placeWorktree(spec)
    if (!placed.ok) return { ok: false, code: placed.code, detail: placed.detail }
    const placement = placed.value
    // A terminal Jamat opens for itself (an account login, an agent task's hand-off) keeps its title.
    const counted = this.counterOf(spec, placement, options?.marks === undefined && options?.command === undefined)
    // Before the worktree for the same reason as the agreement below: a refused create leaves
    // nothing behind, neither a checkout nor a number.
    const claim = await this.numberClaimProblem(spec, counted)
    if (claim) return { ok: false, code: 'invalid-spec', detail: claim }
    // Before the worktree, not after: a refusal here has to leave nothing behind, and what it asks
    // about is readable at the owner alone.
    const agreement = await this.setupFlow.setupAgreement(spec, placement)
    const waitingAgreement = agreement?.ok === false && agreement.code === 'setup-not-acknowledged' && spec.deferSetupAgreement === true
      ? agreement.setup : undefined
    if (agreement && waitingAgreement === undefined) return agreement
    // Before the cut, so the worktree folder carries the number; a refused cut spends it.
    const token = options?.titleFinal === true ? null : await this.numberFor(spec, counted)
    const provision = await this.provisionWorktree(spec, placement, token)
    if (!provision.ok) return { ok: false, code: provision.code, detail: provision.detail }

    const facts = provision.value?.worktree ?? null
    const sessionId = marks?.sessionId ?? this.newId()
    const operationId = this.newId()
    const record = this.recordOf(spec, sessionId, facts, operationId, token, marks, options?.origin)
    if (options?.command !== undefined) record.commands = [{ cwd: LaunchPlanner.cwdOf(record), command: options.command }]
    if (waitingAgreement !== undefined && facts !== null)
      return this.setupFlow.createWaiting(record, facts, waitingAgreement, provision.value?.checkout ?? null)
    /*
     * Only a worktree is empty enough to need this, and only a worktree create can name the
       * repository the steps come back relative to. An SVN checkout leads the chain; after it completes,
       * SetupFlow rebuilds the install steps from the actual checkout under the main copy's agreement.
     */
    if (facts !== null) {
      const setupProject = SetupFlow.setupProjectOf(spec.directory, facts)
      if (setupProject === null) throw new Error(`Session ${sessionId}: a worktree was placed with no project to set it up from`)
      const checkout = provision.value?.checkout ?? null
      const plan = await this.setupFlow.beforePlanFor(setupProject, facts.repositoryRoot, facts.worktreePath, SetupFlow.setupScopeOf(facts), checkout === null)
      for (const notice of plan.diagnostics ?? []) this.report(`Session ${sessionId}: ${notice}`)
      record.worktree = SetupFlow.withSetupVariables(record.worktree!, plan)
      const lead = checkout === null ? [] : [ScriptChain.processStepOf('svn', 'checkout', checkout)]
      if (plan.kind === 'run') {
        if (plan.skipped !== null) this.markSetupSkipped(record, plan.skipped)
        return this.setupFlow.createWithSetup(record, facts, [...lead, ...plan.steps])
      }
      else if (plan.kind === 'skip') {
        this.markSetupSkipped(record, plan)
        if (lead.length > 0) return this.setupFlow.createWithSetup(record, facts, lead)
      }
      else
        throw new Error(`Unknown before plan: ${JSON.stringify(plan satisfies never)}`)
    }
    // The write that can fail with a worktree already on disk. A create with no worktree has left
    // nothing anywhere, so it says the plain thing; one with a worktree says where that worktree is.
    if (!await this.records.put(record))
      return facts === null ? OperationOutcomes.latched() : this.unrecordedWorktree(facts)

    // Built from the RECORD rather than from the spec, which is the same shape plus the two marks the
    // wire refuses to carry. Reading the spec here dropped `oneShot` on the floor: the merge
    // resolver's own launch never carried `-p`, so what was meant to answer once and exit came up as
    // an interactive agent nobody was watching, and only a REPLAY of it ran the way it was meant to.
    const agentArgs = record.agent ? AgentPresets.replayArgs(record.agent, this.agentCli()) : undefined
    let launch: RuntimeLaunchSpec
    try { launch = await this.plannedLaunch(record, 'create', { agentArgs }, options?.prepareAccount) }
    catch (error) {
      const detail = ErrorText.of(error)
      await this.endRefused(record, detail)
      return { ok: false, code: 'invalid-spec', detail: `Launch failed: ${detail}`, recordedSessionId: sessionId }
    }
    const created = await this.host.runtimeCreate({
      operationId,
      runtimeSessionId: sessionId,
      launch,
    })
    if (!created.ok) {
      // No decision leaves the record `starting` with its pending id on purpose: that is exactly the
      // state the reconciler replays once the Host can answer differently. A decision is the Host
      // judging the request itself, and one of those replayed every two seconds forever is not a
      // retry, it is a loop - see `decided` for which answers are which. The undecided half is paced
      // and counted instead, so a refusal that stands is a wait somebody can see rather than a loop.
      if (OperationOutcomes.decided(created)) {
        await this.endRefused(record, created.detail)
        return OperationOutcomes.failureOf(created)
      }
      await this.markLaunchWait(record.sessionId, created.detail)
      // The replay may still start this record, so the failure names it for whoever waits on it.
      return { ...OperationOutcomes.failureOf(created), recordedSessionId: record.sessionId }
    }
    await this.bindLive(record, created.value)
    return { ok: true, value: { sessionId } }
  }

  /**
   * A marker rather than silence: a worktree that had nothing installed into it looks exactly like
   * one that did, right up to the moment the session inside it fails to build.
   */
  private markSetupSkipped(record: SessionRecord, skip: SetupSkip): void {
    record.setupSkipped = { reason: skip.reason }
    if (skip.announcement !== null) this.report(`Session ${record.sessionId}: ${skip.announcement}`)
  }

  /**
   * One more refusal nobody could act on, written where the next replay and the row can both read it.
   *
   * Read again rather than spread from what the caller started with, for the reason `stop` gives:
   * the Host call is a round trip, and this record may have moved under it. A failed write is not
   * reported - the wait is a pacing hint, and losing one leaves the record exactly as pending as it
   * already was, which the next pass replays as before.
   */
  private async markLaunchWait(sessionId: string, reason: string): Promise<void> {
    // Only while the launch is still the one being waited for. A record that bound, ended or was
    // removed while the Host was answering has nothing left to pace.
    await this.records.update(sessionId, (record) => record.life !== 'starting' || record.pendingOperationId === undefined ? null
      : { ...record, launchWait: LaunchBackoff.after(record.launchWait, reason, this.now()) })
  }

  /**
   * A create the Host refused ENDS the record; it is not dropped. Dropping would be tidier for a
   * plain shell, but a refused create can already have a worktree and a branch behind it, and with
   * no record naming them nothing would ever say where they are - and the user would never learn
   * what the Host actually said. The ended record carries the Host's own words, shows up in the
   * snapshot beside every other session, and `remove()` takes it away when the user is done with it.
   */
  private async endRefused(record: SessionRecord, detail: string): Promise<void> {
    await this.records.update(record.sessionId, (latest) => latest.pendingOperationId !== record.pendingOperationId ? null : ({
      ...latest,
      life: 'ended',
      accountSegments: SessionAccounts.close(latest, this.now()),
      binding: null,
      pendingOperationId: undefined,
      pendingOperationKind: undefined,
      launchWait: undefined,
      endedAt: this.now(),
      endedReason: detail,
    }))
  }

  /**
   * The session keeps its id forever, so what changes is only which wire operation puts a process
   * behind it again - and that is decided by what the Host currently knows, not by what the record
   * last said.
   */
  /**
   * Running the install again for a session that is waiting on one. Delegated whole: the flow owns
   * every step of it, and this class owns being the surface the manager calls.
   */
  async retrySetup(sessionId: string, acknowledgeSetup?: string): Promise<SessionsOpResult> {
    return this.setupFlow.retrySetup(sessionId, acknowledgeSetup)
  }

  /** Reads only: nothing is marked before the Host restart succeeded. */
  async prepareHostRestart(listing: RuntimeListResult): Promise<SessionsOpResult<HostRestartPlan>> {
    if (this.records.latched) return OperationOutcomes.latched()
    const sessions: string[] = []
    const services: ServiceRestore[] = []
    const problems: string[] = []
    for (const runtime of listing.sessions) {
      if (!runtime.alive) continue
      const stored = this.records.get(runtime.runtimeSessionId)
      if (!stored) {
        problems.push(`Adopt or stop runtime ${runtime.runtimeSessionId} before restarting the Host.`)
        continue
      }
      const record = await this.withConfirmedId(stored)
      if (record.scriptOf !== undefined && SessionScriptDefinitions.of(record.scriptOf).stopsWith === 'parent-session') {
        const restore = SessionLifecycle.restoreOf(record)
        if (restore !== null) services.push(restore)
        continue
      }
      const gone = await SessionLifecycle.worktreeGone(record)
      // A restart would kill the run's process and lose its verdict.
      const problem = record.scriptOf !== undefined
        ? `the script run ${record.title} is still running; let it finish or stop it before restarting the Host`
        : record.pendingSetup || record.commands || record.agent?.oneShot
          ? 'a setup or one-shot task is still running; let it finish before restarting the Host'
          : gone !== null ? SessionLifecycle.goneDetailOf(gone)
            : record.agent ? AgentPresets.reopenProblem(record.agent) : null
      if (problem)
        problems.push(`${record.title} (${record.sessionId}): ${problem}`)
      else
        sessions.push(record.sessionId)
    }
    // Sessions that still run, or cannot come back, hold the restart back; the request itself was valid.
    if (problems.length > 0)
      return { ok: false, code: 'live-refused', detail: `Host restart was cancelled. Resolve these sessions first:\n${problems.join('\n')}` }
    return { ok: true, value: { sessions, services } }
  }

  /** After the parents came back: each service again as a new run; a parent that is not live gets none. */
  async restoreServices(services: readonly ServiceRestore[]): Promise<string[]> {
    const failures: string[] = []
    for (const service of services) {
      const parent = this.records.get(service.parentId)
      if (parent?.life !== 'live') continue
      try {
        const started = await this.runScript(service.parentId, {
          command: service.command,
          cwd: service.cwd,
          title: service.title,
          kind: 'service',
        })
        if (!started.ok) failures.push(`${service.title} (${service.parentId}): ${started.detail}`)
      } catch (error) {
        failures.push(`${service.title} (${service.parentId}): ${ErrorText.of(error)}`)
      }
    }
    return failures
  }

  private static restoreOf(record: SessionRecord): ServiceRestore | null {
    const link = record.scriptOf
    const first = record.commands?.[0]
    if (link === undefined || first === undefined) return null
    return { runId: record.sessionId, parentId: link.sessionId, command: first.command, cwd: first.cwd, title: link.name }
  }

  async resumeWorker(sessionId: string): Promise<SessionsOpResult> {
    const record = this.records.get(sessionId)
    if (record === null || !WorkerLiveness.open(record) || record.worktreeLifecycle?.facts.worker.liveness !== 'dead')
      return { ok: false, code: 'merge-pending', detail: 'No interrupted worktree worker can resume' }
    return this.reopen(sessionId, 'liveness')
  }

  /**
   * `liveness`: a worktree worker resumes past its Finish. `restore`: a session that lived until an
   * explicit Host restart comes back. Both continue the session's lifetime; a `person` Reopen starts a new one.
   */
  async reopen(sessionId: string, by: 'person' | 'liveness' | 'restore' | 'continuation' = 'person'): Promise<SessionsOpResult> {
    let record = this.records.get(sessionId)
    if (!record) return OperationOutcomes.notFound(sessionId)
    // A run is judged by its exit code for its parent; a run nobody's flow asked for judges nothing.
    if (record.scriptOf !== undefined)
      return {
        ok: false,
        code: 'invalid-spec',
        detail: `Session ${sessionId} cannot be reopened: it is a script run for `
          + `${record.scriptOf.sessionId}, and a run is started by its flow`,
      }
    /*
     * A record carrying `pendingSetup` has a worktree that exists and is NOT installed. Reopening it
     * would launch the session into exactly the half-provisioned directory this whole path exists to
     * prevent, so it is refused whatever its life says.
     *
     * Asked BEFORE the `starting` check, because the two answers are not interchangeable: a starting
     * record waiting on an install would otherwise be told its launch is replayed as soon as the Host
     * can answer, and it is not - it is replayed when the install exits 0, and never if the install
     * fails. What is said instead is true of every life this reaches.
     *
     * Refused rather than carried forward, and refused rather than quietly cleared. Carrying the wait
     * into the reopened record is the worst of the three: a Host that decides nothing leaves the
     * record `starting` with the wait and a new pending pair, and the next reconcile judges the OLD
     * failed setup all over again and ends the session, throwing the user's reopen away without a
     * word. Clearing it is only the second worst - it launches the agent into the uninstalled
     * worktree, silently.
     */
    if (record.pendingSetup)
      return {
        ok: false,
        code: 'invalid-spec',
        detail: `Session ${sessionId} cannot be reopened: its setup has not finished, so its worktree `
          + 'is not installed; it starts by itself when the setup exits cleanly, and retrySetup runs '
          + 'the setup again after one that failed',
      }
    // The checks of a Finish run in the worktree on behalf of the ended session; running the session
    // in it meanwhile would change what they check.
    if (by !== 'liveness' && SessionScriptDefinitions.judging('finish', record))
      return {
        ok: false,
        code: 'merge-pending',
        detail: `Session ${sessionId} cannot be reopened: its Finish checks are running; wait for them `
          + 'to end, or stop the check',
      }
    /*
     * A launch already in flight is refused rather than joined. The record would otherwise be
     * restamped with a fresh operation id and the kind `reopen`, throwing away the id the Host
     * deduplicates by and replaying an unanswered create as a resume of a conversation that create
     * never created - a recoverable session turned into a doomed one by one click.
     *
     * Refused rather than carried forward: carrying the pending pair would make this call re-issue
     * the operation the reconcile pass is already re-issuing under that same id, on its own two
     * second clock. A pending launch has exactly one owner, and it is that pass. `starting` with no
     * pending pair is the same answer for one more pass, after which the reconciler has marked the
     * record lost and this succeeds.
     */
    if (record.life === 'starting')
      return {
        ok: false,
        code: 'launch-pending',
        detail: `Session ${sessionId} has a launch waiting for the Host to answer; it is replayed as soon as the Host can`,
      }
    const finishing = by === 'liveness' ? null : this.finishingRefusal(record)
    if (finishing !== null) return finishing
    const gone = await SessionLifecycle.worktreeGone(record)
    if (gone !== null) return SessionLifecycle.goneRefusal(sessionId, gone)
    // Consume a pending confirmation before deciding whether the conversation can be resumed.
    record = await this.withConfirmedId(record)
    // Asked before the Host is touched: a record that cannot name the conversation it would land on
    // is refused outright rather than started on a guess.
    const reopenable = record.agent ? AgentPresets.reopenProblem(record.agent) : null
    if (reopenable)
      return {
        ok: false,
        code: 'invalid-spec',
        detail: `Session ${sessionId} cannot be reopened: ${reopenable}`,
      }
    if (this.records.latched) return OperationOutcomes.latched()
    const routed = await this.hostRouteOf(sessionId)
    if (!routed.ok) return routed
    const route = routed.value

    if (route.kind === 'live')
      return {
        ok: false,
        code: 'live-refused',
        detail: `Session ${sessionId} is still running; stop it before reopening it`,
      }
    const operationId = this.newId()
    // The kind travels with the id: what is left on disk if this dies here is otherwise
    // indistinguishable from an interrupted create, and a create replays the wrong command line.
    //
    // Everything the previous run left behind goes with it. The binding named a generation that is
    // dead or gone, and a `starting` record still carrying one is the shape `remove` refuses and
    // `stop` would fire at - a session that could be neither started nor deleted. The replace target
    // comes from the listing, never from here, so nothing reads the binding this drops. The ended
    // fields go for the same reason: a record the snapshot reports as `starting` must not also be
    // reporting when and why it ended.
    if (!await this.records.update(sessionId, (latest) => latest.life !== record.life || latest.pendingOperationId !== record.pendingOperationId ? null
      : WorktreeCleanupPacing.relaunched({
      ...latest,
      ...(latest.agent !== undefined ? {
        agent: { ...latest.agent,
          ...(latest.agent.launchAccountId !== undefined ? { launchAccountId: latest.agent.accountId ?? 'main' } : {}),
          ...(AgentPresets.confirmsIdentity(latest.agent) ? { identityLaunchId: operationId, identitySequence: undefined } : {}) },
      } : {}),
      binding: null,
      life: 'starting',
      accountSegments: SessionAccounts.open(latest, this.now()),
      pendingOperationId: operationId,
      pendingOperationKind: 'reopen',
      pendingKeepsHistory: by === 'person' ? undefined : true,
      endedAt: undefined,
      exitCode: undefined,
      endedReason: undefined,
      exitReason: undefined,
      stopRequested: undefined,
      // A pass of the checks counts only until the session runs again, and a failure stops nothing now.
      finishChecks: undefined,
      // A restore and a liveness resume continue the lifetime, and Session actions draws the current
      // Keep section with its buttons from this outcome (UA1-J14-6); a person's Reopen starts afresh.
      worktreeOutcome: by === 'person' ? undefined : latest.worktreeOutcome,
      // Running it again is the opposite of being done with it, so the mark goes. Without this a
      // reopened session would be live and still filed as finished, which is to say invisible.
      completed: undefined,
    }, this.now()))) return OperationOutcomes.latched()
    const pending = this.records.get(sessionId)!
    let launch: RuntimeLaunchSpec
    try { launch = await this.plannedLaunch(pending, 'reopen') }
    catch (error) {
      const detail = ErrorText.of(error)
      await this.endRefused(pending, detail)
      return { ok: false, code: 'invalid-spec', detail: `Launch failed: ${detail}` }
    }
    let result: HostCallResult<RuntimeResult>
    if (route.kind === 'replace')
      result = await this.host.runtimeReplace({ target: route.target, operationId, launch })
    else if (route.kind === 'create')
      result = await this.host.runtimeCreate({ operationId, runtimeSessionId: sessionId, launch })
    else
      throw new Error(`Unknown reopen route: ${JSON.stringify(route)}`)
    if (!result.ok) {
      // The Host judged the request, so nothing is pending any more and the record goes back to what
      // it was before this attempt. Only a call that decided nothing leaves the pending record to
      // replay.
      if (OperationOutcomes.decided(result)) await this.records.update(sessionId, (latest) => {
        if (latest.pendingOperationId !== operationId) return null
        return { ...latest, life: record.life, accountSegments: record.accountSegments, binding: record.binding, pendingOperationId: record.pendingOperationId,
          pendingOperationKind: record.pendingOperationKind, pendingKeepsHistory: record.pendingKeepsHistory, endedAt: record.endedAt, exitCode: record.exitCode,
          endedReason: record.endedReason, exitReason: record.exitReason, stopRequested: record.stopRequested,
          finishChecks: latest.finishChecks ?? record.finishChecks, worktreeOutcome: latest.worktreeOutcome ?? record.worktreeOutcome,
          completed: record.completed, worktreeCleanup: latest.worktreeCleanup ?? record.worktreeCleanup,
          ...(latest.agent !== undefined && record.agent !== undefined && AgentPresets.confirmsIdentity(latest.agent)
            ? { agent: { ...latest.agent, launchAccountId: record.agent.launchAccountId,
              identityLaunchId: record.agent.identityLaunchId, identitySequence: record.agent.identitySequence } } : {}) }
      })
      return OperationOutcomes.failureOf(result)
    }
    await this.bindLive(pending, result.value)
    return { ok: true, value: undefined }
  }

  /**
   * What the Host currently has for this id, as the one of three routes a relaunch can take. It is
   * asked of the Host rather than read off the record on purpose: what the record last said about a
   * generation is history, and only the listing says what can be replaced.
   */
  private async hostRouteOf(sessionId: string): Promise<SessionsOpResult<ReopenRoute>> {
    const listing = await this.host.runtimeList()
    if (!listing.ok) return OperationOutcomes.failureOf(listing)
    const known = listing.value.sessions.find((entry) => entry.runtimeSessionId === sessionId)
    return {
      ok: true,
      value: SessionLifecycle.reopenRoute(known, listing.value.hostInstanceId, sessionId),
    }
  }

  /** The exit event and the reconcile that follows it are what mark the record: the Host decides life. */
  async stop(sessionId: string, intent: SessionStopIntent = 'close'): Promise<SessionsOpResult> {
    const record = this.records.get(sessionId)
    if (!record) return OperationOutcomes.notFound(sessionId)
    if (record.life === 'ended' || record.life === 'lost')
      return { ok: true, value: undefined }
    else if (record.life === 'live' || record.life === 'starting') {
      const target = OperationOutcomes.targetOf(record)
      if (!target && record.life === 'starting') return this.stopUnlaunched(sessionId, intent)
      else if (!target)
        return {
          ok: false,
          code: 'not-found',
          detail: `Session ${sessionId} has no runtime on the Host yet`,
        }
      const stopped = await this.host.runtimeStop(target)
      if (!stopped.ok) {
        /*
         * A refused stop is still a stop somebody asked for, and for most sessions that is the fact
         * worth keeping. The Host answers `did not confirm its death` for a process that is dying
         * slowly, and the exit lands a second later; without the mark that ending reads as a crash,
         * which is the one thing this whole action exists to stop happening. Measured on 2026-08-19:
         * stop asked for at 14:53:23.625, process gone at 14:53:24.974, row red.
         *
         * NOT for a script run: somebody else is waiting on it. An install and a merge resolver are
         * judged by how they ended, and a stop the Host refused may have reached neither: a marked
         * install would fail the session it was preparing while it is still installing. For those the
         * mark stays where it has always been, after a stop the Host confirmed.
         */
        if (record.scriptOf === undefined && !record.stopRequested)
          await this.records.update(sessionId, (latest) => ({ ...latest, stopRequested: true }))
        return OperationOutcomes.failureOf(stopped)
      }
      // A session that was stopped did not end on its own, whatever exit code the platform gives a
      // killed process - and on POSIX that is 0. The mark goes on either answer now; what waits for
      // the Host's confirmation is the `completed` below, which is a statement about a session that
      // has actually finished rather than about what somebody asked for.
      // Read again rather than spreading what we started with: the Host call is a round trip, and the
      // merge flow writes this same store from OUTSIDE the operation queue. A teardown that landed in
      // that gap would be undone by a stale copy, putting back a worktree `remove --force` deleted.
      const current = this.records.get(sessionId) ?? record
      const marks: Partial<SessionRecord> = {}
      if (!current.stopRequested) marks.stopRequested = true
      // Asked of the record as it will be WRITTEN: the witness this stop is about is the mark two
      // lines up, and a record read before it would answer that nobody had asked for anything.
      if (SessionLifecycle.completesOn({ ...current, ...marks })) marks.completed = true
      // The answer is kept rather than dropped. It is NOT a refusal - the Host stopped the
      // runtime and the session really is stopped - but what did not land is the fact that makes
      // the ending readable: two judgements ask `stopRequested` BEFORE the exit code, and on
      // POSIX a signalled process reports 0, so a stopped install without the mark reads as a
      // clean run and the session it was preparing starts in a half-installed worktree.
      if (Object.keys(marks).length > 0 && !await this.records.update(sessionId, (latest) => {
        const stopped: SessionRecord = { ...latest, stopRequested: true }
        return SessionLifecycle.completesOn(stopped) ? { ...stopped, completed: true } : stopped
      }))
        this.report(
          `Session ${sessionId} was stopped, but the record could not be written; its ending may `
          + 'read as a crash, and a stopped install or merge resolver may read as a clean run',
        )
      // A run that could not be stopped is said on the error channel; the parent's stop stands.
      await this.scripts.stopWithParent(sessionId, intent)
      return { ok: true, value: undefined }
    }
    else
      throw new Error(`Unknown session life: ${JSON.stringify(record.life)}`)
  }

  /**
   * A `starting` record with no binding names nothing on the Host (see `remove`), so the stop ends the
   * record and drops its pending launch: no later pass may start a process the person stopped. Refusing
   * it blocked every Discard of a worktree shell created without a tab (Mirabia 119, 2026-10-30).
   * A replay already on its way cannot bind, because `bindLive` checks the pending id this clears.
   */
  private async stopUnlaunched(sessionId: string, intent: SessionStopIntent): Promise<SessionsOpResult> {
    const written = await this.records.update(sessionId, (latest) => {
      if (latest.life !== 'starting' || latest.binding !== null) return null
      const ended: SessionRecord = { ...latest, life: 'ended', accountSegments: SessionAccounts.close(latest, this.now()),
        pendingOperationId: undefined, pendingOperationKind: undefined, pendingSetup: undefined, launchWait: undefined,
        endedAt: this.now(), endedReason: 'Stopped before it started', stopRequested: true }
      return SessionLifecycle.completesOn(ended) ? { ...ended, completed: true } : ended
    })
    if (!written) {
      // Unwritten means the launch bound meanwhile, the record ended on its own, or the store is latched.
      const current = this.records.get(sessionId)
      if (!current || current.life === 'ended' || current.life === 'lost') return { ok: true, value: undefined }
      else if (current.binding !== null) return this.stop(sessionId, intent)
      else return OperationOutcomes.latched()
    }
    await this.scripts.stopWithParent(sessionId, intent)
    return { ok: true, value: undefined }
  }

  /**
   * The record goes; the worktree and its branch stay, and this says so out loud.
   *
   * `create` ends a refused create rather than dropping it because a worktree and a branch may be
   * behind it and the record is the only thing that names them. Removing the record is the user
   * deciding they are done with that, and it must not be refused - a session nothing can take away
   * is the trap this whole path exists to avoid - but the reasoning would be contradicted in
   * silence if the directory and the branch simply vanished from view. So they are named on the
   * client's error channel: what is left, exactly where, and what the branch is called.
   *
   * They are not removed here on purpose. `git worktree remove` refuses a worktree holding
   * uncommitted work, and refusing the removal for that would put the session back in the trap;
   * `--force` throws that work away, which is not a decision to take on a click that says nothing
   * about it. Teardown is `--force` plus `branch -d` under a user who has said what happens to the
   * work, and that is `WorktreeMergeFlow`'s - Merge or Discard on the row - not this one's.
   */
  async remove(sessionId: string): Promise<SessionsOpResult> {
    const record = this.records.get(sessionId)
    if (!record) {
      // Auto-archive may already have moved a cleanly stopped session out of the active records.
      if (!this.erasing(sessionId) && this.records.getAny(sessionId) !== null) return { ok: true, value: undefined }
      return OperationOutcomes.notFound(sessionId)
    }
    // A run row's Remove keeps what the run left: its history entry and its log stay on the parent.
    if (record.scriptOf !== undefined) return this.scripts.dismiss(sessionId)
    const target = OperationOutcomes.targetOf(record)
    // A `starting` record with no binding names nothing on the Host: its launch either never ran or
    // was never answered, so there is no runtime to stop first and the record is all there is to
    // remove. Refusing it is what left a session that could be neither started nor deleted.
    if (record.life === 'live' || (record.life === 'starting' && target !== null))
      return {
        ok: false,
        code: 'live-refused',
        detail: `Session ${sessionId} is ${record.life}; stop it before removing it`,
      }
    const finishing = this.finishingRefusal(record)
    if (finishing !== null) return finishing
    else if (record.life === 'starting' || record.life === 'ended' || record.life === 'lost') {
      // Asked before the cascade, which stops runs: a removal that cannot be written stops nothing.
      if (this.records.latched) return OperationOutcomes.latched()
      // Best effort, and deliberately not a reason to refuse: the Host's dead entry is only a
      // diagnostic once the record is gone, and it does not survive the Host's next start anyway.
      if (record.life === 'ended' && target) await this.host.runtimeRemove(target)
      // Its runs were only ever working for THIS session, so they go with it in the same write. A
      // run still holding a process is stopped instead, and its record goes once it has ended.
      const { removeWith } = await this.scripts.cascadeOf(record)
      const archiving = !this.erasing(sessionId)
      const latest = archiving && (record.life === 'ended' || record.life === 'lost')
        ? await this.withConfirmedId(record) : record
      const archiveIds = archiving && SessionRecordsArchive.retainOnRemove(latest) ? new Set([sessionId]) : undefined
      const removedRecords = [latest, ...removeWith.map((id) => this.records.get(id)).filter((item): item is SessionRecord => item !== null)]
      if (!await this.records.remove([sessionId, ...removeWith], { archiveIds })) return OperationOutcomes.latched()
      await this.scripts.parentRemoved(sessionId)
      await this.onRemoved?.(removedRecords)
      if (record.worktree)
        this.report(
          `Session ${sessionId} is gone; ${OperationOutcomes.leftBehindOf(record.worktree)} for you `
          + 'to keep or remove, because nothing here throws away work that was never committed',
        )
      return { ok: true, value: undefined }
    }
    else
      throw new Error(`Unknown session life: ${JSON.stringify(record.life)}`)
  }

  /**
   * Fork the conversation this session is holding into one of its own.
   *
   * The spec is composed HERE rather than by whoever asked, because everything it needs is on the
   * record and none of it is the caller's to guess: which agent this is, which conversation, and
   * which directory. A surface that built this itself would be a second place that knows what
   * forking means.
   *
   * A fork is a session of the tree, never a plain tab: closing a plain tab discards its record, so a
   * plain tab holding a fork would be a tab that dies for good the first time it is closed. The
   * launcher settled the same question the same way.
   *
   * `name` is the ONE thing a caller may say, because it is the one thing the record cannot: the
   * card that asks for a fork lets the name be typed over before anything starts. It replaces the
   * parent's name and nothing else - the number pair is still composed here, from the number the
   * counter actually hands out.
   */
  async forkFrom(
    sessionId: string,
    options?: { name?: string },
  ): Promise<SessionsOpResult<{ sessionId: string }>> {
    const record = this.records.get(sessionId)
    if (!record) return OperationOutcomes.notFound(sessionId)
    // A run works for its parent and ends with that work: a resolver runs in the worktree the merge
    // tears down the moment it is finished, and a fork of it would still be standing there. The same
    // shape `admitsOf` withholds `fork` for.
    if (record.scriptOf !== undefined)
      return {
        ok: false,
        code: 'invalid-spec',
        detail: `Session ${sessionId} is a script run for ${record.scriptOf.sessionId}, and its work ends with that session's, so nothing may fork it`,
      }
    if (record.kind !== 'agent' || record.agent === undefined)
      return {
        ok: false,
        code: 'invalid-spec',
        detail: `Session ${sessionId} is a shell, and a shell holds no conversation to fork`,
      }
    const finishing = this.finishingRefusal(record)
    if (finishing !== null) return finishing
    // Its conversation ran in a directory that no longer exists, and the project directory is not it.
    const gone = await SessionLifecycle.worktreeGone(record)
    if (gone !== null) return SessionLifecycle.goneRefusal(sessionId, gone)
    const agentId = record.agent.agentId
    // A receipt can be newer than the last reconciliation tick.
    const captured = await this.withConfirmedId(record)
    const parentId = captured.agent?.nativeSessionId
    if (parentId === undefined)
      return {
        ok: false,
        code: 'invalid-spec',
        detail: `Session ${sessionId} never named the conversation it is holding, so there is nothing to fork from`,
      }
    const parts = SessionTitle.partsOf(captured.title)
    // An empty name is a name: it says "no name", and the fork is then called by its numbers alone,
    // exactly as a create with an empty field is. Only an absent option keeps the parent's.
    const name = options?.name === undefined
      ? parts.name
      : SessionTitle.normalizeName(options.name)
    // The project directory rather than the worktree, and no worktree of its own: a worktree belongs
    // to the one session it was cut for, and a fork sharing it would put two agents in one checkout.
    return this.forkConversation(
      captured.directory,
      agentId,
      parentId,
      { number: parts.number, name },
      SessionTitle.compose(parts.number, name),
    )
  }

  private async forkConversation(
    directory: SessionCreateSpec['directory'],
    agentId: SessionAgentId,
    parentId: string,
    parentTitle: SessionTitleParts,
    unnumberedTitle: string,
  ): Promise<SessionsOpResult<{ sessionId: string }>> {
    let agent: SessionAgentSpec
    if (!AgentPresets.forksInCli(agentId)) {
      const forked = await this.agentTasks()?.forkStored(agentId, {
        nativeSessionId: parentId,
        cwd: LaunchPlanner.directoryOf(directory),
      })
      if (forked === undefined || !forked.ok)
        return {
          ok: false,
          code: 'invalid-spec',
          detail: `The ${agentId} conversation could not be forked: ${forked?.detail ?? 'agent tasks are not available'}`,
        }
      agent = { agentId, mode: 'resume', nativeSessionId: forked.nativeSessionId, forkParentId: parentId }
    }
    else agent = { agentId, mode: 'fork', forkParentId: parentId }
    const counted = this.counterOf({ directory }, null)
    const title = counted === null
      ? unnumberedTitle
      : SessionTitle.composeFork(
        parentTitle.number,
        await this.numbers.allocate(counted.directory, this.records.list()),
        parentTitle.name,
      )
    return this.createComposed({
      kind: 'agent',
      directory,
      agent,
      title,
    })
  }

  /**
   * Give this session a colour, or take the one it has away. `null` is None, and it deletes the field
   * rather than storing a word for absence.
   *
   * The name is checked here because this is the write: a caller offering something nobody can draw
   * has made a mistake, and answering it is cheaper than a record that reads back as blank forever.
   */
  async setColor(
    sessionId: string,
    color: SessionColorName | null,
  ): Promise<SessionsOpResult> {
    if (color !== null && !SessionColors.isName(color))
      return {
        ok: false,
        code: 'invalid-spec',
        detail: `${JSON.stringify(color)} is not a session colour`,
      }
    const record = this.records.get(sessionId)
    if (!record) return OperationOutcomes.notFound(sessionId)
    if (this.records.latched) return OperationOutcomes.latched()
    if (!await this.records.update(sessionId, (current) => {
      const painted = { ...current }
      if (color === null) delete painted.color
      else painted.color = color
      return painted
    })) return OperationOutcomes.latched()
    return { ok: true, value: undefined }
  }

  /**
   * A bot's state of this session, or none with `null` (D13: clearing keeps the note). Colour, note
   * and section stay as they are. `changed` says whether the record moved, so a repeated write
   * costs no revision and no broadcast.
   */
  async setAutomationState(
    sessionId: string,
    state: AutomationState | null,
  ): Promise<SessionsOpResult<{ changed: boolean }>> {
    if (state !== null && !AutomationStates.isState(state))
      return {
        ok: false,
        code: 'invalid-spec',
        detail: `${JSON.stringify(state)} is not an automation state`,
      }
    const record = this.records.get(sessionId)
    if (!record) return OperationOutcomes.notFound(sessionId)
    if ((AutomationStates.readOf(record.automationState) ?? null) === state) return { ok: true, value: { changed: false } }
    if (this.records.latched) return OperationOutcomes.latched()
    if (!await this.records.update(sessionId, (current) => {
      const next = { ...current }
      if (state === null) delete next.automationState
      else next.automationState = state
      return next
    })) return OperationOutcomes.latched()
    return { ok: true, value: { changed: true } }
  }

  /**
   * Set, change or clear a session's parent link after creation; `null` clears it.
   * Refuses script runs (as child or parent), self-parenting, parents missing from this computer,
   * and links that would form a cycle. A repeated write changes nothing and announces nothing.
   */
  async setParent(
    sessionId: string,
    parent: { sessionId: string; kind: SessionParentKind } | null,
  ): Promise<SessionsOpResult<{ changed: boolean }>> {
    if (parent !== null) {
      const problem = SessionLifecycle.parentProblem(parent)
      if (problem !== null) return { ok: false, code: 'invalid-spec', detail: problem }
    }
    const record = this.records.get(sessionId)
    if (!record) return OperationOutcomes.notFound(sessionId)
    if (record.scriptOf !== undefined)
      return { ok: false, code: 'invalid-spec', detail: `Session ${sessionId} is a script run and cannot change its parent` }
    if (parent !== null) {
      if (parent.sessionId === sessionId)
        return { ok: false, code: 'invalid-spec', detail: `Session ${sessionId} cannot be its own parent` }
      const target = this.records.get(parent.sessionId)
      if (target === null)
        return { ok: false, code: 'invalid-spec', detail: `The parent names session ${parent.sessionId}, which this computer does not have` }
      if (target.scriptOf !== undefined)
        return { ok: false, code: 'invalid-spec', detail: `Session ${parent.sessionId} is a script run and cannot be a parent` }
      const visited = new Set<string>()
      for (let cursor: SessionRecord | null = target; cursor !== null && !visited.has(cursor.sessionId);) {
        if (cursor.sessionId === sessionId)
          return {
            ok: false,
            code: 'invalid-spec',
            detail: `Session ${parent.sessionId} is a descendant of session ${sessionId}; a parent link cannot form a cycle`,
          }
        visited.add(cursor.sessionId)
        cursor = cursor.parent === undefined ? null : this.records.get(cursor.parent.sessionId)
      }
      if (record.parent?.sessionId === parent.sessionId && record.parent.kind === parent.kind)
        return { ok: true, value: { changed: false } }
    } else if (record.parent === undefined)
      return { ok: true, value: { changed: false } }
    if (this.records.latched) return OperationOutcomes.latched()
    if (!await this.records.update(sessionId, (current) => {
      const next = { ...current }
      if (parent === null) delete next.parent
      else next.parent = { sessionId: parent.sessionId, kind: parent.kind }
      return next
    })) return OperationOutcomes.latched()
    return { ok: true, value: { changed: true } }
  }

  /**
   * The details dialog's Save: whichever of name, note and colour actually moved, merged into ONE
   * record update, so the save is one revision and one broadcast. A field that is absent is not
   * touched - a name-only save must never revert a colour another surface wrote moments earlier -
   * and `null` clears the note and the colour. The number prefix is not the caller's to touch: the
   * record's own is kept and the name is composed behind it, so `014 - old` renamed to `new` stays
   * `014 - new`, and a save that carries no changed name leaves the title byte-for-byte as it was.
   *
   * `titleChanged` is answered rather than left for the caller to derive, and so is
   * `notifyAgent`: the whole of "should the agent hear about this rename" is settled here, from
   * the record. Claude's half is written into the transcript below; Codex's is a command typed
   * into its TUI, so what travels back is the text and never the typing.
   */
  /** Codex's own command for it. Measured against Codex CLI 0.149.0. */
  private static readonly renameCommandConst = '/rename'

  async setDetails(
    sessionId: string,
    update: SessionDetailsUpdate,
  ): Promise<SessionsOpResult<SessionDetailsSaved>> {
    if (update.color !== undefined && update.color !== null && !SessionColors.isName(update.color))
      return {
        ok: false,
        code: 'invalid-spec',
        detail: `${JSON.stringify(update.color)} is not a session colour`,
      }
    const note = update.note === undefined ? undefined : update.note?.trim() ?? ''
    if (note !== undefined && note.length > SessionLimits.noteCharacters)
      return {
        ok: false,
        code: 'invalid-spec',
        detail: `The note is longer than ${SessionLimits.noteCharacters} characters`,
      }
    const record = this.records.get(sessionId)
    if (!record) return OperationOutcomes.notFound(sessionId)
    if (this.records.latched) return OperationOutcomes.latched()
    let name = ''
    let nameChanged = false
    let saved = record
    let refusal: SessionsOpResult<SessionDetailsSaved> | undefined
    const landed = await this.records.update(sessionId, (current) => {
      const parts = SessionTitle.partsOf(current.title)
      name = parts.name
      let title = current.title
      if (update.name !== undefined) {
        name = SessionTitle.normalizeName(update.name)
        // Without a prefix a numeric-looking name would be parsed as a session number next time.
        if (parts.number === null && SessionTitle.titlePrefixConst.test(name)) {
          refusal = {
            ok: false,
            code: 'invalid-spec',
            detail: 'A name must not begin like a session number, and '
              + `${JSON.stringify(SessionTitle.partsOf(name).number)} reads as one`,
          }
          return null
        }
        const composed = SessionTitle.compose(parts.number, name)
        if (composed.trim().length === 0) {
          refusal = { ok: false, code: 'invalid-spec', detail: 'The session name is empty' }
          return null
        }
        nameChanged = name !== parts.name
        // Preserve the original separator when the name did not change.
        if (nameChanged) title = composed
      }
      saved = { ...current, title }
      if (note !== undefined) {
        if (note === '') delete saved.note
        else saved.note = note
      }
      if (update.color !== undefined) {
        if (update.color === null) delete saved.color
        else saved.color = update.color
      }
      return saved
    })
    if (!landed) return refusal ?? OperationOutcomes.latched()
    // Only after the record landed, and best-effort: a transcript the name never reached is a fact
    // for the report channel, never a failed save. The bare name goes over - the prefix is V3's.
    if (nameChanged && name !== ''
        && saved.agent?.agentId === 'claude' && saved.agent.nativeSessionId !== undefined) {
      const written = await this.claudeTitles.appendTitle({
        cwd: LaunchPlanner.cwdOf(saved),
        nativeSessionId: saved.agent.nativeSessionId,
        title: name,
      }).catch(() => false)
      if (!written)
        this.report(`The new name of ${sessionId} was not written to the Claude transcript`)
    }
    return {
      ok: true,
      value: {
        titleChanged: nameChanged,
        notifyAgent: SessionLifecycle.renameNoticeOf(saved, name, nameChanged),
      },
    }
  }

  /**
   * What the agent behind this session still has to be TOLD, once the record has the new name.
   *
   * Only Codex, and only while it is live: it writes its own index when the command is typed
   * into its TUI, and a session that is not running has no TUI to type into. Claude needs no
   * notice at all - its half is the transcript write above, which this library does itself.
   *
   * `/rename` is the provider's protocol and belongs beside the other things this library knows
   * about a provider, not in the card that draws the field.
   */
  private static renameNoticeOf(
    record: SessionRecord,
    name: string,
    nameChanged: boolean,
  ): SessionDetailsSaved['notifyAgent'] {
    if (!nameChanged || name === '') return null
    if (record.agent?.agentId !== 'codex' || record.life !== 'live') return null
    return { text: `${SessionLifecycle.renameCommandConst} ${name}` }
  }

  /** Applies a newer confirmation, including a native /new, /resume or /fork in the same terminal. */
  private async applyConfirmedName(sessionId: string): Promise<boolean> {
    const record = this.records.get(sessionId)
    if (!record) return false
    const named = await this.withConfirmedId(record)
    return named.agent?.nativeSessionId !== record.agent?.nativeSessionId
  }

  private async captureProjectConfirmedIds(projectPath: string): Promise<void> {
    const unnamed = this.records.list().filter((record) =>
      SessionLifecycle.isProjectRecord(record, projectPath)
      && SessionLifecycle.tracksIdentity(record))
    for (const record of unnamed) await this.withConfirmedId(record)
  }

  private static matchesHistorySpec(record: SessionRecord, spec: SessionHistoryOpenSpec): boolean {
    return SessionLifecycle.isProjectRecord(record, spec.directory.projectPath)
      && record.agent?.agentId === spec.agentId
      && record.agent.nativeSessionId === spec.nativeSessionId
  }

  /**
   * A receipt is scoped to one persisted launch; timestamps, transcripts and rollout contents are
   * never evidence. A Claude id the relay confirms may differ from the one it was launched with (UA1-J14-1).
   */
  private async withConfirmedId(record: SessionRecord): Promise<SessionRecord> {
    const agent = record.agent
    if (!agent || !SessionLifecycle.tracksIdentity(record) || this.records.latched) return record
    const receipt = await this.confirmedIdOf(record)
    if (receipt === null || receipt.sequence <= (agent.identitySequence ?? 0)) return record
    await this.records.update(record.sessionId, (latest) => {
      if (latest.agent?.identityLaunchId !== agent.identityLaunchId || receipt.sequence <= (latest.agent?.identitySequence ?? 0)) return null
      return this.withAgentStartProof({ ...latest, agent: { ...latest.agent!,
        nativeSessionId: receipt.nativeSessionId, nativeSessionIdSource: receipt.source, identitySequence: receipt.sequence } })
    })
    return this.records.get(record.sessionId) ?? record
  }

  /** What the running agent of this launch generation reported, through the witness of its kind. */
  private async confirmedIdOf(record: SessionRecord): Promise<{ nativeSessionId: string; sequence: number; source: 'codex-app-server' | 'claude-statusline' | 'antigravity-statusline' } | null> {
    const agent = record.agent!
    if (agent.agentId === 'codex') {
      const receipt = await this.codexSessions.identity(record)
      return receipt === null ? null : { nativeSessionId: receipt.nativeSessionId, sequence: receipt.sequence, source: 'codex-app-server' }
    }
    else if (agent.agentId === 'claude') {
      const receipt = await this.claudeStatusLine.identity(record.sessionId, agent.identityLaunchId!)
      return receipt === null ? null : { ...receipt, source: 'claude-statusline' }
    }
    else if (agent.agentId === 'antigravity') {
      const receipt = await this.antigravityStatusLine?.identity(record.sessionId, agent.identityLaunchId!) ?? null
      return receipt === null ? null : { ...receipt, source: 'antigravity-statusline' }
    }
    else throw new Error(`Unknown agent: ${JSON.stringify(agent.agentId satisfies never)}`)
  }

  private withAgentStartProof(record: SessionRecord): SessionRecord {
    const worktree = record.worktree
    if (worktree?.kind !== 'svn' || worktree.agentStartedAt !== undefined || record.kind !== 'agent'
      || record.pendingSetup !== undefined || record.binding === null) return record
    if (record.agent?.nativeSessionId === undefined && this.agentActivityOf(record.sessionId) !== 'working') return record
    return { ...record, worktree: { ...worktree, agentStartedAt: this.now() } }
  }

  private static tracksIdentity(record: SessionRecord): boolean {
    return record.agent !== undefined && record.agent.identityLaunchId !== undefined
      && (record.endedReason === undefined || record.life === 'live' || record.agent.launchAccountId !== undefined
        && record.agent.launchAccountId !== (record.agent.accountId ?? 'main'))
  }

  /**
   * Whether this ending files the session as done with. Stopping a session IS finishing with it, so
   * it is one click and not two.
   *
   * It is asked in three places rather than only after a confirmed stop, and that is the whole of
   * this rule's history: the Host answers `did not confirm its death` for a process that is dying
   * slowly, and a stop it refused used to leave the mark unwritten for ever. The exit landed a
   * second later and the row stayed in the daily view as unfinished business nobody could finish -
   * measured on 2026-08-20, on two sessions the person then deleted to get rid of them, which is
   * the one action here that cannot be undone.
   *
   * A session with a worktree is the exception it has always been: it has after-steps waiting on
   * it, so until somebody says whether the branch is merged home or thrown away, it IS unfinished
   * business. Whichever of the two they choose marks it finished when it completes.
   *
   * Ask it of the record as it will be WRITTEN - a stop that has just marked itself is the witness
   * this question is about.
   */
  private static completesOn(record: SessionRecord): boolean {
    if (record.worktree !== undefined || record.completed !== undefined) return false
    return SessionOutcomes.endingWasAsked(record)
  }

  /**
   * A live runtime nobody was tracking becomes a shell record around it. It is adopted as a shell
   * because nothing on the Host says what it was launched as - the Host persists neither argv nor
   * environment - and a record claiming an agent it cannot prove would resume the wrong thing.
   */
  async adoptOrphan(runtimeSessionId: string): Promise<SessionsOpResult> {
    if (this.records.get(runtimeSessionId))
      return {
        ok: false,
        code: 'invalid-spec',
        detail: `${runtimeSessionId} is already a tracked session, so there is no orphan to adopt`,
      }
    if (this.records.latched) return OperationOutcomes.latched()
    const listing = await this.host.runtimeList()
    if (!listing.ok) return OperationOutcomes.failureOf(listing)
    const found = listing.value.sessions.find(
      (entry) => entry.runtimeSessionId === runtimeSessionId,
    )
    if (!found || !found.alive)
      return {
        ok: false,
        code: 'not-found',
        detail: `The Host has no live runtime ${runtimeSessionId}`,
      }
    const adopted: SessionRecord = {
      sessionId: runtimeSessionId,
      kind: 'shell',
      title: `Adopted ${runtimeSessionId}`,
      // The launch directory is not recoverable, so the record claims none rather than a wrong one.
      directory: { mode: 'default' },
      binding: { hostInstanceId: listing.value.hostInstanceId, generation: found.generation },
      life: 'live',
      createdAt: found.startedAt,
    }
    if (!await this.records.adopt(adopted)) return OperationOutcomes.latched()
    return { ok: true, value: undefined }
  }

  async clearActions(sessionId: string): Promise<SessionsOpResult> {
    if (this.records.get(sessionId) === null) return OperationOutcomes.notFound(sessionId)
    return await this.records.clearActions(sessionId) ? { ok: true, value: undefined } : OperationOutcomes.latched()
  }

  /**
   * Plans against the Host's answer and carries out what it decided. The changes handed back are the
   * ones that landed, plus every orphan - an orphan is reported on every pass, because it is a fact
   * about the Host rather than a change to anything here.
   */
  async reconcile(listing: RuntimeListResult | null, heldParents: ReadonlySet<string> = new Set()): Promise<ReconcileChange[]> {
    if (this.records.latched) return []
    for (const record of this.records.list()) {
      const proved = this.withAgentStartProof(record)
      if (proved !== record) await this.records.update(record.sessionId, (latest) => this.withAgentStartProof(latest))
    }
    const applied: ReconcileChange[] = []
    const planned = Reconciler.plan(this.records.list(), listing, this.now(), this.startedAt, this.svnActions.held(), heldParents,
      this.agentTasks()?.list() ?? [])
    for (const change of planned) {
      if (change.kind === 'orphan')
        applied.push(change)
      else if (change.kind === 'bind-live') {
        if (await this.applyBindLive(change.sessionId, change.binding)) applied.push(change)
      }
      else if (change.kind === 'mark-ended') {
        const previous = this.records.get(change.sessionId)
        if (previous) {
          await this.withConfirmedId(previous)
          const saved = await this.records.update(change.sessionId, (record) => {
          const ended: SessionRecord = {
            ...record,
            life: 'ended',
            accountSegments: SessionAccounts.close(record, change.endedAt),
            // A fast run may end before its create response has bound the record.
            binding: change.binding,
            exitCode: change.exitCode,
            // The Host's own word for the ending, kept beside the mark this client may have written
            // itself: either one on its own is enough to read the ending as wanted.
            exitReason: change.exitReason,
            endedAt: change.endedAt,
            pendingOperationId: undefined,
            pendingOperationKind: undefined,
            // A runtime of its own ran and exited, so nothing about this session is waiting for a
            // setup any more, whatever the record was still saying.
            pendingSetup: undefined,
          }
          // Where a stop the Host refused finally gets to file its session: the exit is here, and
          // the witness of who asked for it is on the record. Judged on the ENDED record, so the
          // Host's own word arriving with this change counts as well as the client's own mark.
          if (SessionLifecycle.completesOn(ended)) ended.completed = true
            return ended
          })
          if (saved) applied.push(change)
        }
      }
      else if (change.kind === 'mark-lost') {
        if (await this.markLost(change.sessionId)) applied.push(change)
      }
      else if (change.kind === 'retry-launch') {
        const landed = await this.replayLaunch(change)
        if (landed) applied.push(landed)
      }
      else if (change.kind === 'script-succeeded') {
        const landed = await this.gateHandlers[change.gate].succeeded(change.sessionId)
        if (landed) applied.push(landed)
      }
      else if (change.kind === 'script-failed') {
        if (await this.gateHandlers[change.gate].failed(change.sessionId, change.reason, change.stopped === true)) applied.push(change)
      }
      else if (change.kind === 'name-conversation') {
        if (await this.applyConfirmedName(change.sessionId)) applied.push(change)
      }
      else if (change.kind === 'clean-worktree') {
        // Fired and not awaited for the reason a resumed merge is: svn work must not hold this loop.
        if (this.cleanWorktree && await this.applyCleanAttempt(change.sessionId)) {
          this.cleanWorktree(change.sessionId)
          applied.push(change)
        }
      }
      else if (change.kind === 'svn-action-due') {
        // Driven off this loop, like a cleanup: its client steps read svn.
        this.svnActions.due(change.sessionId)
        applied.push(change)
      }
      else if (change.kind === 'retry-removal') {
        this.svnActions.retryRemovalDue(change.sessionId)
        applied.push(change)
      }
      else if (change.kind === 'stop-script-run') {
        if (await this.cancelTaskRun(change.runId) ?? await this.scripts.stopRun(change.runId)) applied.push(change)
      }
      else if (change.kind === 'settle-script-run') {
        if (await this.scripts.settle(change.runId)) applied.push(change)
      }
      else if (change.kind === 'collapse-script-run') {
        if (await this.scripts.collapse(change.runId)) applied.push(change)
      }
      else
        throw new Error(`Unknown reconcile change: ${JSON.stringify(change)}`)
    }
    // Once nothing is left to settle, so the runs an upgrade settles over several passes are one line.
    if (!planned.some((change) => change.kind === 'settle-script-run')) this.scripts.reportUnlogged()
    return applied
  }

  /**
   * The resolver committed, so the merge can carry on from what it left in the worktree. It is fired
   * and not awaited on purpose: the merge does git work, and the reconcile loop holds the one queue
   * every operation shares. Its own idempotence is what makes that safe - it re-reads the disk, so
   * starting it twice does the remaining work once. Read at the call, because it is wired late.
   *
   * Not while the resolver's own record still says it runs. The verdict is read off the Host's dead
   * runtime in the same pass that marks that record ended, and before it, and the merge refuses a
   * worktree a running resolver stands in: resumed now, it would write that refusal as the merge's
   * failure. Nothing is written here, so the next pass judges again from the ended record.
   */
  private resumeMergeOf(parentId: string): ReconcileChange | null {
    if (!this.resumeMerge) return null
    const runId = this.records.get(parentId)?.worktreeMerge?.resolveSessionId
    const run = runId === undefined ? null : this.records.get(runId)
    if (run?.life === 'live' || run?.life === 'starting') return null
    this.resumeMerge(parentId)
    return { kind: 'script-succeeded', sessionId: parentId, gate: 'merge' }
  }

  /**
   * The resolver did not finish cleanly. The PHASE stays `resolving` and the reason is written
   * beside it: the manual path is still open, and running Merge again after resolving by hand is
   * what finishes the job.
   */
  private async applyResolveFailed(sessionId: string, reason: string): Promise<boolean> {
    return this.records.update(sessionId, (record) => record.worktreeMerge === undefined ? null
      : { ...record, worktreeMerge: { ...record.worktreeMerge, failure: reason } })
  }

  /** The attempt is written before the apply runs, so the next pass waits its turn instead of judging again. */
  private async applyCleanAttempt(sessionId: string): Promise<boolean> {
    return this.records.update(sessionId, (record) => record.worktreeCleanup === undefined || this.finishing(sessionId) ? null
      : { ...record, worktreeCleanup: WorktreeCleanupPacing.attempted(record.worktreeCleanup, this.now()) })
  }

  /** The binding named a runtime this Host answered it does not have, so it stops being true. */
  private async markLost(sessionId: string): Promise<boolean> {
    const previous = this.records.get(sessionId)
    if (previous?.life === 'live') await this.withConfirmedId(previous)
    return this.records.update(sessionId, (record) => {
      if (record.scriptOf !== undefined && ScriptRunPlanning.launchDue(record, this.records.get(record.scriptOf.sessionId))) return null
      const lost: SessionRecord = { ...record, life: 'lost', accountSegments: SessionAccounts.close(record, this.now()), binding: null, pendingOperationId: undefined,
        pendingOperationKind: undefined, launchWait: undefined }
      // Losing the Host does not weaken an earlier request to complete this session.
      if (SessionLifecycle.completesOn(lost)) lost.completed = true
      return lost
    })
  }

  private async applyBindLive(
    sessionId: string,
    binding: { hostInstanceId: string; generation: number },
  ): Promise<boolean> {
    const record = this.records.get(sessionId)
    if (!record) return false
    // A reconcile runs after every event, and most of them find nothing moved. Rewriting the file
    // each time would cost a write per event for no news at all.
    if (record.life === 'live'
      && record.pendingOperationId === undefined
      && record.binding?.hostInstanceId === binding.hostInstanceId
      && record.binding.generation === binding.generation)
      return false
    return this.records.update(sessionId, (latest) => latest.pendingOperationId !== record.pendingOperationId ? null
      : this.withAgentStartProof(WorktreeCleanupPacing.relaunched({
      ...latest,
      binding,
      life: 'live',
      pendingOperationId: undefined,
      pendingOperationKind: undefined,
      pendingKeepsHistory: undefined,
      launchWait: undefined,
      pendingSetup: undefined,
      // The next Finish checks again: the session ran since any chain this record holds.
      finishChecks: undefined,
      endedAt: undefined,
      exitCode: undefined,
      endedReason: undefined,
      exitReason: undefined,
      // `stopRequested` deliberately survives a bind. Two judgements read it ahead of the exit code -
      // the install gate and the merge resolver - and neither reads `exitReason`, so it is the only
      // witness they have that a killed process reporting 0 on POSIX did not finish its work. A pass
      // that merely OBSERVES a runtime has no business erasing that; the two places that do erase it
      // are `reopen` and the create replay, where a new run is being launched on purpose.
    }, this.now())), { newLifetime: record.pendingOperationKind === 'reopen' && record.pendingKeepsHistory !== true })
  }

  /**
   * The replay carries the operationId the record was written with, so a Host that already ran it
   * answers with what it did instead of starting a second process. A Host still holding that
   * operation is also still holding the runtime, which the reconciler would have found in the
   * listing - so this path only ever reaches a Host that has neither, and the rebuilt launch never
   * has to match a digest the Host remembers. It is always a create for the same reason: the Host
   * that would have taken a replace no longer has the runtime a replace names.
   *
   * What differs is the command line, and only the record can say which one. A create that never
   * ran has no conversation to resume, so it repeats the create it was; an interrupted reopen had
   * already chosen its resume, and repeating the create instead would start a second process under
   * an id its agent is already using.
   *
   * The change it hands back is the one that landed, which is not always the one it was asked for:
   * a record that cannot name the launch it was pending on is marked lost instead.
   */
  private async replayLaunch(
    change: Extract<ReconcileChange, { kind: 'retry-launch' }>,
  ): Promise<ReconcileChange | null> {
    const record = this.records.get(change.sessionId)
    if (!record) return null
    /*
     * Asked before anything is built, because building it would THROW: a reopen of a record whose
     * agent cannot name its conversation is refused by `AgentPresets`, and a record like that can
     * reach here from a hand edit or a half-written file - the store validates the `kind` enum and
     * nothing else. A throw here abandons the whole reconcile pass, every change queued behind this
     * record included. The record is lost instead, the way the reconciler already loses one whose
     * pending kind is missing rather than guessing which launch it meant.
     */
    const problem = record.agent
      ? SessionLifecycle.replayProblemOf(record.agent, change.operation)
      : null
    if (problem !== null)
      return await this.markLost(change.sessionId)
        ? { kind: 'mark-lost', sessionId: change.sessionId }
        : null
    // The tool is resolved again at every replay, so a client updated since the create finds its
    // current bundle, and one that lost the tool ends the run as a decided refusal would.
    const toolProblem = this.launchProblemOf(record)
    if (toolProblem !== null) {
      await this.endRefused(record, toolProblem)
      return null
    }
    const agentArgs = record.agent
      ? SessionLifecycle.replayArgsOf(record.agent, change.operation, this.agentCli())
      : undefined
    let launch: RuntimeLaunchSpec
    try { launch = await this.plannedLaunch(record, change.operation, { agentArgs }) }
    catch (error) {
      await this.endRefused(record, ErrorText.of(error))
      return null
    }
    const created = await this.host.runtimeCreate({
      operationId: change.operationId,
      runtimeSessionId: change.sessionId,
      // A replay is whatever the interrupted operation was, so the pending kind decides: a replayed
      // create founds the conversation and carries the model, a replayed reopen does not.
      launch,
    })
    // A replay the Host decided nothing about keeps the pending pair: a later pass tries it under
    // the same id, once the wait this refusal just extended is up. A decision ends the record,
    // exactly as a decided first attempt does.
    if (!created.ok) {
      if (OperationOutcomes.decided(created)) await this.endRefused(record, created.detail)
      else await this.markLaunchWait(change.sessionId, created.detail)
      return null
    }
    await this.bindLive(record, created.value)
    return change
  }

  /** Whether the launch the pending pair asks for can be built at all, in the words of what refused it. */
  private static replayProblemOf(
    agent: SessionRecordAgent,
    operation: 'create' | 'reopen',
  ): string | null {
    // A create repeats what the record already stored, so there is nothing left to be unable to
    // name. What it can still meet is a machine that answers differently than it did at create
    // time - an agent reinstalled as a shim cannot be handed the prompt this record kept - and
    // that has to be lost here rather than thrown at every pass for the rest of the run.
    if (operation === 'create')
      return agent.initialPrompt === undefined
        ? null
        : LaunchPlanner.argumentProblem(agent.agentId, agent.initialPrompt)
    else if (operation === 'reopen') return AgentPresets.reopenProblem(agent)
    else throw new Error(`Unknown pending operation: ${JSON.stringify(operation)}`)
  }

  private static replayArgsOf(
    agent: SessionRecordAgent,
    operation: 'create' | 'reopen',
    cli: string | undefined,
  ): string[] {
    if (operation === 'create') return AgentPresets.replayArgs(agent, cli)
    else if (operation === 'reopen') return AgentPresets.reopenArgs(agent, cli)
    else throw new Error(`Unknown pending operation: ${JSON.stringify(operation)}`)
  }

  /** A session with a runtime of its own is not waiting for anything, so `pendingSetup` goes too. */
  private async bindLive(record: SessionRecord, result: RuntimeResult): Promise<boolean> {
    return this.records.update(record.sessionId, (latest) => latest.pendingOperationId !== record.pendingOperationId ? null : this.withAgentStartProof(WorktreeCleanupPacing.relaunched({
      ...latest,
      binding: {
        hostInstanceId: result.hostInstanceId,
        generation: result.session.generation,
      },
      life: 'live',
      pendingOperationId: undefined,
      pendingOperationKind: undefined,
      pendingKeepsHistory: undefined,
      launchWait: undefined,
      pendingSetup: undefined,
      finishChecks: undefined,
      endedAt: undefined,
      exitCode: undefined,
      endedReason: undefined,
      exitReason: undefined,
      // `stopRequested` survives a bind, for the reason `applyBindLive` gives.
    }, this.now())), { newLifetime: record.pendingOperationKind === 'reopen' && record.pendingKeepsHistory !== true })
  }

  /**
   * The folder is `<token>-<slug>`, so a worktree made by the CLI or a skill carries its session's
   * number as the launcher's always did. The launcher builds its slug from a title that already
   * starts with the token, which is used as it is.
   */
  private provisionWorktree(
    spec: SessionCreateSpec,
    placement: WorktreePlacement | null,
    token: string | null,
  ): Promise<WorktreeProvision | { ok: true; value: null }> {
    if (!spec.worktree || placement === null) return Promise.resolve({ ok: true, value: null })
    const slug = Slug.of(spec.worktree.slug)
    const folder = token !== null && !slug.startsWith(`${Slug.of(token)}-`) ? Slug.of(`${token} ${slug}`) : slug
    return this.worktrees.create({ placement, folder, baseRef: spec.worktree.baseRef })
  }

  /**
   * Where a worktree of `directory` would stand and whose counter would number its session, by the
   * very rules a create applies. Nothing is reserved, checked out or counted: the create card draws
   * its preview from this rather than guessing the owner.
   */
  async worktreePlacementOf(directory: SessionWorktreeDirectory):
    Promise<SessionsOpResult<Omit<SessionWorktreePreview, 'token'> & { countedDirectory: string | null }>> {
    const spec = { directory, worktree: { slug: '' } }
    const placed = await this.placeWorktree(spec)
    if (!placed.ok) return { ok: false, code: placed.code, detail: placed.detail }
    const placement = placed.value
    if (placement === null) throw new Error('A worktree spec placed no worktree')
    const start = placement.kind === 'svn' ? await this.worktrees.previewStart?.(placement.ownerDir) : undefined
    return {
      ok: true,
      value: {
        kind: placement.kind,
        ownerDir: placement.ownerDir,
        owner: SessionLifecycle.ownerOf(placement),
        ...start === undefined ? {} : { start },
        countedDirectory: this.counterOf(spec, placement)?.directory ?? null,
      },
    }
  }

  /** A product shares its worktree among its members; otherwise its catalog project owns it, else the directory itself. */
  private static ownerOf(placement: WorktreePlacement): SessionWorktreePreview['owner'] {
    if (placement.setupScope === 'members') return 'product'
    if (placement.catalogProject !== null
      && PathCompare.comparable(placement.catalogProject) === PathCompare.comparable(placement.ownerDir)) return 'project'
    return 'directory'
  }

  /** A catalog project names its own directory; an ad-hoc directory may carry a worktree in SVN only, which the port decides. */
  private placeWorktree(spec: Pick<SessionCreateSpec, 'directory' | 'worktree'>): Promise<WorktreePlacing | { ok: true; value: null }> {
    if (!spec.worktree) return Promise.resolve({ ok: true, value: null })
    const directory = spec.directory
    const owner = spec.worktree.owner
    if (directory.mode === 'project')
      return this.worktrees.place({ directory: directory.cwd ?? directory.projectPath, projectRoot: directory.projectPath, owner })
    else if (directory.mode === 'adHoc') return this.worktrees.place({ directory: directory.path, projectRoot: null, owner })
    else if (directory.mode === 'default') throw new Error('A worktree spec passed validation without a directory')
    else throw new Error(`Unknown session directory: ${JSON.stringify(directory satisfies never)}`)
  }

  /**
   * The counter that numbers the session: the catalog project it was opened on, for a worktree of an
   * ad-hoc directory the catalog project that holds it, else the ad-hoc directory itself when it lies
   * outside the catalog. An ad-hoc directory inside a catalog project without a worktree counts
   * nothing: a count of its own would repeat the numbers of the project the tree draws it under.
   */
  private counterOf(
    spec: Pick<SessionCreateSpec, 'directory'>,
    placement: WorktreePlacement | null,
    adHocCounts = true,
  ): SessionCounter | null {
    const directory = spec.directory
    if (directory.mode === 'project') return { scope: 'project', directory: directory.projectPath }
    const holder = placement?.catalogProject ?? null
    if (holder !== null) return { scope: 'project', directory: holder }
    if (directory.mode === 'adHoc')
      return adHocCounts && this.numbers.countsAdHoc(directory.path) ? { scope: 'adHoc', directory: directory.path } : null
    else if (directory.mode === 'default') return null
    else throw new Error(`Unknown session directory: ${JSON.stringify(directory satisfies never)}`)
  }

  /**
   * The number prefix a create takes: a project-allocated session number (`218`), optionally paired
   * with a caller-supplied reference id (`i34`, `F1-9`) in the fork slot (`218-i34`, `148-F1-9`).
   *
   * Asked after every refusal that reads the spec and the project alone, and before the worktree is
   * cut, whose folder carries it. With a counter, a reference id still allocates the next session
   * number so the session keeps both identities (`218-i34`, `148-F1-9`);
   * without one (`counted === null`, or when the counter cannot answer), the reference id stands
   * alone (`i34`, `F1-9`). Without a reference id, a title that already carries an allocated
   * `sessionNumber` is left alone so the launcher's pre-allocated number is not spent twice; a
   * title merely starting with a reference-shaped word (`F1 ...`) still allocates the project
   * number so catalog sessions never lose their sequential index.
   *
   * An ad-hoc title keeps its digits only when its directory has spent that number; digits above the
   * count are part of the name (`001 - 2026 plan`), because nothing allocates one ahead of the create.
   */
  private async numberFor(spec: SessionCreateSpec, counted: SessionCounter | null): Promise<string | null> {
    const reference = spec.number ?? null
    if (counted === null) return reference
    const carried = SessionTitle.allocatedNumberOf(spec.title?.trim() ?? '')
    if (reference === null && carried !== null
      && (counted.scope === 'project' || carried <= await this.numbers.highestIssued(counted.directory, this.records.list())))
      return null
    const allocated = await this.numbers.allocate(counted.directory, this.records.list())
    return SessionTitle.composeNumber(allocated, reference)
  }

  /**
   * The half of a create spec that cannot be judged from the spec alone: a title may carry a session
   * number only when the project's counter has already handed that number out.
   *
   * `SessionNumberStore` recovers a project's count from the highest number its records are titled
   * with, so a title nobody allocated moves that count for good - `sessions create --title
   * "2026 plan"` left a record reading `2026` and the next session in the project was `2027`, and a
   * number is never counted back down. What is compared here is the number that seed reads, the
   * rightmost segment of a fork pair, because that is exactly the value a title can move the count
   * with.
   *
   * The create card is not caught by it: it takes its number from this same counter before it
   * submits, because the worktree slug is built from the same token, so the count is already at
   * least as high as the prefix it composed. Neither is a fork or a history resume, whose titles
   * `createComposed` builds around a number the counter has just answered with. What is left is a
   * caller that typed digits, which is the caller the sentence is for - the one `setDetails` already
   * refuses a rename with, for the same reason on the other side of the record's life.
   *
   * Only a catalog project is asked. In an ad-hoc directory such a title is a name and gets a number
   * in front (`numberFor`), so it cannot move the count. A worktree of an ad-hoc directory is counted
   * by the catalog project holding it.
   */
  private async numberClaimProblem(spec: SessionCreateSpec, counted: SessionCounter | null): Promise<string | null> {
    if (counted?.scope !== 'project') return null
    const claimed = SessionTitle.allocatedNumberOf(spec.title?.trim() ?? '')
    if (claimed === null) return null
    const issued = await this.numbers.highestIssued(counted.directory, this.records.list())
    if (claimed <= issued) return null
    return 'A title must not begin like a session number'
  }

  private recordOf(
    spec: SessionCreateSpec,
    sessionId: string,
    worktree: SessionRecordWorktree | null,
    operationId: string,
    token: string | null,
    marks?: SessionLaunchMarks,
    origin?: SessionCreateOrigin,
  ): SessionRecord {
    const agent = spec.agent ? this.recordAgentOf(spec.agent, sessionId, marks) : undefined
    const cwd = worktree === null ? LaunchPlanner.directoryOf(spec.directory) : LaunchPlanner.worktreeCwdOf(worktree)
    const record: SessionRecord = {
      sessionId,
      kind: spec.kind,
      title: SessionTitle.compose(
        token,
        spec.title?.trim() || SessionLifecycle.defaultTitle(cwd, agent),
      ),
      directory: spec.directory,
      binding: null,
      life: 'starting',
      pendingOperationId: operationId,
      pendingOperationKind: 'create',
      createdAt: this.now(),
    }
    if (agent) {
      if (AgentPresets.confirmsIdentity(agent)) agent.identityLaunchId = operationId
      record.agent = agent
      record.transcriptCwd = cwd
      if (agent.initialPrompt) record.lastUserInputAt = record.createdAt
    }
    if (spec.account) record.account = { ...spec.account }
    const account = SessionAccounts.ref(record)
    if (account) record.accountSegments = [{ accountId: account.accountId, from: record.createdAt, to: null }]
    if (marks?.scriptOf !== undefined) record.scriptOf = marks.scriptOf
    if (spec.parent !== undefined) record.parent = { sessionId: spec.parent.sessionId, kind: spec.parent.kind }
    if (spec.flowId) record.flowId = spec.flowId
    if (origin) record.callerOperationId = origin.callerOperationId
    if (spec.color) record.color = spec.color
    if (spec.automationState) record.automationState = spec.automationState
    if (spec.ticket !== undefined) record.ticket = structuredClone(spec.ticket)
    if (spec.source !== undefined) record.source = structuredClone(spec.source)
    if (spec.timedSession !== undefined) record.timedSession = structuredClone(spec.timedSession)
    if (worktree) record.worktree = SessionLifecycle.withCaller(worktree, spec.worktree)
    // Only an SVN worktree has a removal after the end; a Git one keeps its Finish.
    if (worktree?.kind === 'svn' && spec.worktree?.removeWhenEnded === true)
      record.worktreeCleanup = WorktreeCleanupPacing.pending('remove-when-ended', record.createdAt)
    return record
  }

  private static withCaller(worktree: SessionRecordWorktree, spec: SessionCreateSpec['worktree']): SessionRecordWorktree {
    const caller: SessionRecordWorktreeCaller = {
      ...spec?.tag === undefined ? {} : { tag: spec.tag },
      ...spec?.notify === undefined ? {} : { notify: { sessionId: spec.notify.sessionId, text: spec.notify.text } },
    }
    return caller.tag === undefined && caller.notify === undefined ? worktree : { ...worktree, caller }
  }

  private recordAgentOf(agent: SessionAgentSpec, sessionId: string, marks?: SessionLaunchMarks): SessionRecordAgent {
    const nativeSessionId = agent.nativeSessionId
      ?? (AgentPresets.mintsNativeSessionId(agent) ? sessionId : undefined)
    const stored: SessionRecordAgent = { agentId: agent.agentId, launchMode: agent.mode,
      accountId: agent.accountId ?? 'main' }
    if (nativeSessionId) stored.nativeSessionId = nativeSessionId
    if (agent.agentId === 'codex' && nativeSessionId) stored.nativeSessionIdSource = 'provided'
    if (agent.forkParentId) stored.forkParentId = agent.forkParentId
    if (agent.initialPrompt) stored.initialPrompt = agent.initialPrompt
    // Resolved HERE rather than at the launch, and that is what makes the field readable at all: the
    // reader that draws the context window has the record and no way to reach a setting, so a model
    // left for `plannedLaunch` to read is one nothing can ask about afterwards. A caller that named
    // one still wins - it is answering for the machine that runs the session, not for this one.
    const model = agent.model ?? this.modelFor(agent.agentId)
    if (model) stored.model = model
    if (agent.effort) stored.effort = agent.effort
    if (marks?.oneShot) stored.oneShot = marks.oneShot
    if (marks?.permission !== undefined) stored.permission = marks.permission
    if (marks?.writeRoot !== undefined) stored.writeRoot = marks.writeRoot
    return stored
  }

  /** What plan B displays is its own decision; what is stored is something readable to fall back on. */
  private static defaultTitle(cwd: string, agent: SessionRecordAgent | undefined): string {
    const name = basename(cwd) || cwd
    return agent ? `${name} (${agent.agentId})` : name
  }

  /**
   * The tombstone, or a recorded worktree whose directory is absent. Either way the session must not
   * be started again: `LaunchPlanner.cwdOf` would otherwise have nothing but the project directory.
   */
  private static async worktreeGone(record: SessionRecord): Promise<GoneWorktree | null> {
    if (record.retiredWorktree !== undefined)
      return { worktreePath: record.retiredWorktree.worktreePath, revisions: record.retiredWorktree.revisions }
    if (record.worktree === undefined) return null
    try {
      if ((await stat(record.worktree.worktreePath)).isDirectory()) return null
    } catch (error) {
      // A path that cannot be read is not proven gone; the launch gives the real refusal.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return null
    }
    return { worktreePath: record.worktree.worktreePath, revisions: record.worktreeOutcome?.revisions ?? [] }
  }

  /**
   * A running SVN action, or a Finish or Discard of this client, owns the record and the worktree
   * under it until its ending is written. An action that waits for the person holds nothing.
   */
  private finishingRefusal(record: SessionRecord): SessionsOpResult<never> | null {
    const action = FinishProjection.action(record)
    const phase = action !== undefined && SvnActionStages.running(record) ? action.stage
      : this.finishing(record.sessionId) ? 'starting' : null
    if (phase === null) return null
    const what = action?.kind === 'update-main' ? `the UPDATE of ${action.root}` : 'the finish of its worktree'
    return {
      ok: false,
      code: 'merge-pending',
      detail: `Session ${record.sessionId}: ${what} is ${phase}; wait for it to end`,
    }
  }

  private static goneDetailOf(gone: GoneWorktree): string {
    const revisions = gone.revisions.length > 0 ? gone.revisions.join(', ') : 'no commit'
    return `its worktree ${gone.worktreePath} was removed after ${revisions}; start a new session`
  }

  private static goneRefusal(sessionId: string, gone: GoneWorktree): SessionsOpResult<never> {
    return { ok: false, code: 'worktree-removed', detail: `Session ${sessionId}: ${SessionLifecycle.goneDetailOf(gone)}` }
  }

  private static goneOrNull(sessionId: string, gone: GoneWorktree | null): SessionsOpResult<never> | null {
    return gone === null ? null : SessionLifecycle.goneRefusal(sessionId, gone)
  }

  private static reopenRoute(
    known: RuntimeSessionInfo | undefined,
    hostInstanceId: string,
    sessionId: string,
  ): ReopenRoute {
    if (!known) return { kind: 'create' }
    if (known.alive) return { kind: 'live' }
    return {
      kind: 'replace',
      target: { hostInstanceId, runtimeSessionId: sessionId, generation: known.generation },
    }
  }

  /** The tag is a word a script matches without quoting; the line is one the deliver rules can type. */
  private static callerProblem(worktree: NonNullable<SessionCreateSpec['worktree']>): string | null {
    if (worktree.tag !== undefined && (typeof worktree.tag !== 'string' || !SessionLimits.worktreeTagShape.test(worktree.tag)))
      return 'a worktree tag is 1 to 128 letters, digits, dots, underscores, colons or hyphens'
    const notify = worktree.notify
    if (notify === undefined) return null
    if (!notify || typeof notify !== 'object' || !SessionLifecycle.filled(notify.sessionId))
      return 'a worktree notify needs the id of the session to wake'
    if (typeof notify.text !== 'string' || notify.text.trim().length === 0)
      return 'a worktree notify needs a text'
    if (notify.text.length > SessionLimits.worktreeNotifyCharacters)
      return `a worktree notify text exceeds ${SessionLimits.worktreeNotifyCharacters} characters`
    if (/[\u0000-\u001f\u007f]/.test(notify.text)) return 'a worktree notify text must not hold control characters'
    return null
  }

  private static specProblem(spec: SessionCreateSpec): string | null {
    if (!spec || typeof spec !== 'object') return 'a create spec is required'
    if (spec.account !== undefined && (spec.kind !== 'shell' || !spec.account
      || (spec.account.agentId !== 'claude' && spec.account.agentId !== 'codex')
      || !SessionLifecycle.filled(spec.account.accountId))) return 'invalid shell account'
    const directory = SessionLifecycle.directoryProblem(spec.directory)
    if (directory) return directory
    if (spec.worktree) {
      if (spec.directory.mode === 'default')
        return 'a worktree is created for a catalog project or a directory, never for the default one'
      if (!SessionLifecycle.filled(spec.worktree.slug)) return 'a worktree needs a slug'
      if (Slug.of(spec.worktree.slug) === '') return 'a worktree slug needs at least one letter or digit'
      if (spec.worktree.removeWhenEnded !== undefined && spec.worktree.removeWhenEnded !== true)
        return 'removeWhenEnded is either true or absent'
      const caller = SessionLifecycle.callerProblem(spec.worktree)
      if (caller) return caller
    }
    const number = SessionLifecycle.numberProblem(spec)
    if (number) return number
    const parent = SessionLifecycle.parentProblem(spec.parent)
    if (parent) return parent
    // The same guard `setColor` writes through, and the same sentence: a name nobody can draw is a
    // caller's mistake wherever it arrives, and a create is not the place to start being lenient
    // about it - the record would keep the word and every reader would quietly filter it away.
    if (spec.color !== undefined && !SessionColors.isName(spec.color))
      return `${JSON.stringify(spec.color)} is not a session colour`
    if (spec.automationState !== undefined && !AutomationStates.isState(spec.automationState))
      return `${JSON.stringify(spec.automationState)} is not an automation state`
    if (spec.ticket !== undefined) {
      const ticket = SessionTicketFacets.problemOf(spec.ticket)
      if (ticket) return ticket
    }
    if (spec.source !== undefined) {
      const source = SessionSourceFacets.problemOf(spec.source)
      if (source) return source
    }
    if (spec.timedSession !== undefined) {
      const timed = SessionTimedFacets.problemOf(spec.timedSession)
      if (timed) return timed
    }
    if (spec.kind === 'shell') {
      if (spec.agent) return 'a shell session carries no agent'
      // A flow composes a first instruction, and a shell has nobody to give one to. The prompt
      // itself needs no check of its own: it lives inside `agent`, which a shell may not carry.
      if (spec.flowId) return 'a shell session is not composed by a flow'
      return null
    }
    else if (spec.kind === 'agent')
      return SessionLifecycle.agentProblem(spec.agent)
    else
      return `unknown session kind ${JSON.stringify(spec.kind)}`
  }

  private static parentProblem(parent: SessionCreateSpec['parent']): string | null {
    if (parent === undefined) return null
    if (!parent || typeof parent !== 'object' || !SessionLifecycle.filled(parent.sessionId))
      return 'a parent needs the id of the session that starts this one'
    if (parent.kind !== 'worktree' && parent.kind !== 'ticket' && parent.kind !== 'worker' && parent.kind !== 'subsession')
      return `unknown parent kind ${JSON.stringify(parent.kind)}`
    return null
  }

  /**
   * The number a caller may bring, and the two ways of bringing one that cannot both be meant.
   *
   * Digits are refused by shape rather than by comparison, which is what separates this from
   * `numberClaimProblem`: a claim on `014` is a question about how far the project has counted, and
   * only that method can ask it. `i34` is not a claim at all, so there is nothing to ask - the
   * shape is the whole of what makes it safe, and a caller that typed digits into this field meant
   * the other mechanism and should be told which one.
   */
  private static numberProblem(spec: SessionCreateSpec): string | null {
    if (spec.number === undefined) return null
    if (!SessionTitle.isCustomNumber(spec.number))
      return `${JSON.stringify(spec.number)} is not a custom session number: one to three letters `
        + 'then up to six digits, optionally followed by a hyphenated sub-unit (1-2 digits and up '
        + 'to 2 letters), such as "i34" or "F1-9", or a plan or task id such as "011e", '
        + '"011e.H1" or "011e.U3". A number of digits alone is the project\'s to '
        + 'hand out, and a title may claim one the project has already issued'
    // Both say what the prefix is, and the title wins wherever it is parsed back. Refused rather
    // than ordered, because a caller holding two answers has not decided which one it meant.
    if (SessionTitle.partsOf(spec.title?.trim() ?? '').number !== null)
      return 'a title that already begins with a number cannot also be given one'
    return null
  }

  private static agentProblem(agent: SessionAgentSpec | undefined): string | null {
    if (!agent) return 'an agent session needs an agent'
    if (agent.accountId !== undefined && !SessionLifecycle.filled(agent.accountId)) return 'accountId must be non-empty'
    if (agent.agentId !== 'claude' && agent.agentId !== 'codex' && agent.agentId !== 'antigravity')
      return `unknown agent ${JSON.stringify(agent.agentId)}`
    if (agent.mode !== 'new' && agent.mode !== 'continue'
      && agent.mode !== 'resume' && agent.mode !== 'fork')
      return `unknown launch mode ${JSON.stringify(agent.mode)}`
    if (agent.agentId === 'antigravity' && agent.mode === 'fork')
      return 'Antigravity CLI does not support forking a conversation'
    if (agent.mode === 'resume' && !SessionLifecycle.filled(agent.nativeSessionId))
      return 'resuming needs the id of the session to resume'
    if (agent.mode === 'fork' && !SessionLifecycle.filled(agent.forkParentId))
      return 'forking needs the id of the session to fork'
    // Codex and Antigravity cannot be told an id before they start, so one handed in with `new` or
    // `fork` names a conversation nobody proved exists, and every reopen and every transcript reader
    // would trust it. Only `resume` names one that already does. Claude is not refused: a caller
    // minting the id is the same act this library performs.
    if ((agent.agentId === 'codex' || agent.agentId === 'antigravity')
      && (agent.mode === 'new' || agent.mode === 'fork')
      && agent.nativeSessionId !== undefined)
      return `a ${agent.agentId} session started as new or fork cannot be given a conversation id`
    // Before anything is written, because the alternative is what this refusal replaces: a record
    // whose agent was started on the first line of its instruction and answered that instead.
    // `LaunchPlanner` owns the reason, so the caller reads the same sentence the launch would
    // have thrown.
    if (agent.initialPrompt !== undefined)
      return LaunchPlanner.argumentProblem(agent.agentId, agent.initialPrompt)
    return null
  }

  private static historyOpenProblem(spec: SessionHistoryOpenSpec): string | null {
    const directoryProblem = SessionLifecycle.directoryProblem(spec.directory)
    if (directoryProblem) return directoryProblem
    if (spec.directory.mode !== 'project') return 'history needs a catalog project'
    if (spec.agentId !== 'claude' && spec.agentId !== 'codex' && spec.agentId !== 'antigravity')
      return `unknown agent ${JSON.stringify(spec.agentId)}`
    if (!SessionLifecycle.filled(spec.nativeSessionId))
      return 'opening history needs the id of the session to open'
    if (!SessionLifecycle.filled(spec.providerName))
      return 'opening history needs the provider session name'
    if (typeof spec.providerActive !== 'boolean')
      return 'opening history needs the provider activity state'
    if (spec.action !== undefined && spec.action !== 'rerun' && spec.action !== 'fork')
      return 'unknown history action'
    return null
  }

  private static isProjectRecord(record: SessionRecord, projectPath: string): boolean {
    return record.directory.mode === 'project' && record.directory.projectPath === projectPath
  }

  private static directoryProblem(directory: SessionCreateSpec['directory']): string | null {
    if (!directory || typeof directory !== 'object') return 'a directory is required'
    if (directory.mode === 'project') {
      if (!SessionLifecycle.filled(directory.categoryId) || !SessionLifecycle.filled(directory.projectPath))
        return 'a project directory needs a categoryId and a projectPath'
      if (directory.cwd !== undefined) {
        if (!SessionLifecycle.filled(directory.cwd)) return 'a project directory cwd must be a non-empty string'
        if (!PathCompare.isInside(directory.projectPath, directory.cwd))
          return 'a project directory cwd must lie inside its projectPath'
      }
      return null
    }
    else if (directory.mode === 'adHoc')
      return SessionLifecycle.filled(directory.path) ? null : 'an adHoc directory needs a path'
    else if (directory.mode === 'default')
      return null
    else
      return `unknown directory mode ${JSON.stringify((directory as { mode?: unknown }).mode)}`
  }

  private static filled(value: unknown): value is string {
    return typeof value === 'string' && value.trim().length > 0
  }

  /**
   * A create that cut its worktree and then could not write the record naming it. The directory and
   * the branch are on disk, nothing on disk points at them any more, and the slug they took is
   * refused as `worktree-exists` to the next create over it - so they are named out loud, on the
   * same error channel `remove` and `applySetupFailed` already use for what they leave behind.
   * Undoing them here is the one thing this must not do: `git worktree remove --force` over work
   * nobody has looked at is not a decision a failed write is entitled to take.
   */
  private unrecordedWorktree(
    facts: SessionRecordWorktree,
  ): { ok: false; code: SessionsOpErrorCode; detail: string } {
    const left = OperationOutcomes.leftBehindOf(facts)
    this.report(
      `A session could not be recorded, so ${left} with no record naming it; keep or remove it `
      + `yourself, and ${OperationOutcomes.nameReuseOf(facts)}`,
    )
    return {
      ok: false,
      code: 'records-latched',
      detail: 'The session records could not be written, so this session was never recorded - but '
        + `its worktree had already been created, and ${left}; why the write failed is on the error `
        + 'channel',
    }
  }

}
