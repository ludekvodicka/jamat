import type { SessionRecordAgent, SessionRecordParentLink, SessionRecordScriptLink } from '../sessionManager/records/sessionRecord.types'

/**
 * The protocol between Jamat and an LLM task: a spec goes in, events and one closed outcome come out,
 * and commands steer it. Every driver and every consumer speaks only this; see `agent-tasks.md`.
 */
export type AgentTaskAgentId = 'claude' | 'codex' | 'antigravity'

/** The consumers. A new consumer adds its kind here; `'solve-wait'` is retained only for reading legacy records. */
export type AgentTaskKind = 'git-merge-resolver' | 'svn-resolver' | 'svn-merger' | 'solve-wait' | 'snapin-worker' | 'ticket-triage'

/** The Jamat tools a consumer may name; the layer adds `operator_ask` and `result_submit` itself. */
export type AgentTaskConsumerTool = 'conflict_decide'

/** The marks the hand-off PTY of the task carries, so its gates and row keep their meaning. */
export interface AgentTaskTerminalMarks {
  scriptOf?: SessionRecordScriptLink
  permission?: SessionRecordAgent['permission']
  parent?: SessionRecordParentLink
}

export interface AgentTaskPolicy {
  shell: 'allow' | 'ask' | 'deny'
  writes: 'any' | 'none' | { paths: readonly string[] }
  approvals: 'ask' | 'allow-all'
}

export type AgentTaskConversation = { mode: 'new' } | { mode: 'fork' | 'resume'; nativeSessionId: string }

export interface AgentTaskSpec {
  kind: AgentTaskKind
  title: string
  agent: { agentId: AgentTaskAgentId; accountId: string; model?: string; effort?: string }
  conversation: AgentTaskConversation
  cwd: string
  readableDirs: readonly string[]
  /** Never passed in argv: a driver hands it over stdin or its protocol. */
  prompt: string
  systemAppend?: string
  questions: boolean
  tools: readonly AgentTaskConsumerTool[]
  policy: AgentTaskPolicy
  result: { kind: string } | null
  /** Untrusted input requires shell deny, writes none and no `conflict_decide` (D11). */
  input: 'trusted' | 'untrusted'
  link: { parentSessionId: string | null; terminal: AgentTaskTerminalMarks }
}

/** A parentless background task: the session manager picks its account through the broker. */
export type AgentTaskBackgroundSpec = Omit<AgentTaskSpec, 'agent' | 'link'> & {
  agent: Omit<AgentTaskSpec['agent'], 'accountId'>
}

export type AgentTaskErrorKind = 'cli-missing' | 'login-missing' | 'subscription-violation' | 'usage-limit'
  | 'model-unavailable' | 'mcp-unavailable' | 'driver-incompatible' | 'driver-crashed' | 'policy-unenforceable'

export type AgentTaskCancelledBy = 'person' | 'consumer' | 'quit' | 'account-switch'

export type AgentTaskOutcome =
  | { kind: 'completed'; result: unknown }
  | { kind: 'result-invalid'; detail: string; raw: string }
  | { kind: 'failed'; error: AgentTaskErrorKind; detail: string }
  | { kind: 'cancelled'; by: AgentTaskCancelledBy }
  | { kind: 'handed-off'; sessionId: string }
  | { kind: 'interrupted' }

export type AgentTaskLiveState = 'starting' | 'running' | 'waiting-person' | 'cancelling' | 'handing-off'
export type AgentTaskState = AgentTaskLiveState | AgentTaskOutcome['kind']

/** Who answered a request: the three control callers, or Jamat itself (an allow-all policy, a hand-off). */
export type AgentTaskAnswerBy = 'window' | 'cli' | 'peer' | 'jamat'

export type AgentTaskPending =
  | { kind: 'question'; requestId: string; at: number; text: string }
  | { kind: 'permission'; requestId: string; at: number; tool: string; summary: string }

export interface AgentTaskDecision {
  decisionId: string
  /** What was decided, for the merger a conflicted path. */
  subject: string
  choice: string
  reason: string
  /** What the person may choose instead, the consumer's data; empty when the pane names Open in terminal (D16). */
  overrideOptions: readonly AgentTaskOverrideOption[]
  /** The overrides the person chose later, newest last, with who chose each. */
  overrides: readonly AgentTaskOverride[]
}

export interface AgentTaskOverrideOption {
  option: string
  label: string
}

export interface AgentTaskOverride {
  option: string
  by: AgentTaskAnswerBy
  at: number
}

export type AgentTaskEventBody =
  | { kind: 'text'; text: string }
  | { kind: 'thinking'; text: string }
  | { kind: 'tool'; tool: string; summary: string; status: 'started' | 'done' | 'failed' }
  /** Without `answer` the request is new; a later event of the same id carries how it was answered. */
  | { kind: 'permission'; requestId: string; tool: string; summary: string; answer?: { allow: boolean; by: AgentTaskAnswerBy; reason?: string } }
  | { kind: 'question'; requestId: string; text: string; answer?: { text: string; by: AgentTaskAnswerBy } }
  | { kind: 'usage'; inputTokens: number; outputTokens: number }
  | { kind: 'decision'; decision: AgentTaskDecision }
  | { kind: 'write-refused'; path: string }
  | { kind: 'state'; state: AgentTaskState; detail?: string }
  | { kind: 'truncated'; dropped: number }

export type AgentTaskEvent = { seq: number; at: number } & AgentTaskEventBody

export type AgentTaskCommand =
  | { kind: 'answer'; requestId: string; text: string }
  | { kind: 'permission'; requestId: string; allow: boolean; reason?: string }
  | { kind: 'cancel' | 'open-in-terminal' | 'continue' }
  | { kind: 'override'; decisionId: string; option: string }

export type AgentTaskAction = AgentTaskCommand['kind']

export interface AgentTaskInfo {
  taskId: string
  kind: AgentTaskKind
  title: string
  parentSessionId: string | null
  agentId: AgentTaskAgentId
  accountId: string
  model: string | null
  effort: string | null
  cwd: string
  state: AgentTaskState
  nativeSessionId: string | null
  cliVersion: string | null
  createdAt: number
  updatedAt: number
  endedAt: number | null
  pending: readonly AgentTaskPending[]
  decisions: readonly AgentTaskDecision[]
  outcome: AgentTaskOutcome | null
  /** Decided in the library from state and data; row and pane offer exactly these. */
  actions: readonly AgentTaskAction[]
}

/** One Jamat tool call of `jamat-mcp`, carried by the local operation `agentTasks.tool` (D9). */
export interface AgentTaskToolRequest {
  taskId: string
  token: string
  tool: string
  input: unknown
}

/** What the model reads back; `ok: false` becomes an MCP result with `isError: true`. */
export type AgentTaskToolAnswer = { ok: boolean; text: string }

/** `terminal-failed`: Open in terminal could not start the hand-off PTY. */
export type AgentTaskRefusalCode =AgentTaskErrorKind | 'invalid-spec' | 'not-found' | 'not-live'
  | 'already-answered' | 'unsupported' | 'terminal-failed'

export type AgentTaskOpResult<T> = { ok: true; value: T } | { ok: false; code: AgentTaskRefusalCode; detail: string }
