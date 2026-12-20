import type { AgentTaskAgentId, AgentTaskErrorKind, AgentTaskEventBody, AgentTaskSpec } from './agentTasksApi.types'

/** What a driver can honor, as data the layer checks a spec against before spawn (D11). */
export interface AgentTaskDriverCapabilities {
  efforts: readonly string[]
  /** `native`: the runtime returns structured output; `tool`: the model calls `result_submit`. */
  result: 'native' | 'tool'
  fork: boolean
  /** The driver forks a stored conversation without a turn, for an agent whose CLI cannot fork. */
  forkStored: boolean
  /** The agent's PTY loads the Jamat MCP server, so a hand-off keeps the consumer tools. */
  terminalTools: boolean
  enforces: { shellDeny: boolean; shellAsk: boolean; writesNone: boolean; writePaths: boolean }
}

/** How a driver starts `jamat-mcp`; the token travels in `env`, never in `args`. */
export interface JamatMcpLaunch {
  command: string
  args: readonly string[]
  env: Readonly<Record<string, string>>
}

export interface AgentTaskTurn {
  /** 128 bits, new for every turn; the result must carry it back (D12). */
  nonce: string
  prompt: string
  /** The result kind's JSON schema with the required `turnNonce`, or null for a task without a result. */
  schema: object | null
}

export interface AgentTaskDriverRun {
  taskId: string
  spec: AgentTaskSpec
  /** The complete child environment, provider keys already removed. */
  env: Readonly<Record<string, string>>
  mcp: JamatMcpLaunch | null
  turn: AgentTaskTurn
  /** Aborted when the task is cancelled while start is in flight. */
  signal?: AbortSignal
}

export type AgentTaskPermissionAnswer = { allow: true } | { allow: false; reason: string }

/** What a driver reports. Every call after the task ended is ignored by the layer. */
export interface AgentTaskSink {
  nativeId(id: string, cliVersion: string | null): void
  event(body: AgentTaskEventBody): void
  /** The layer answers at once for an allow-all policy; a denial carries the reason the runtime tells the model. */
  permission(request: { tool: string; summary: string }): Promise<AgentTaskPermissionAnswer>
  turnEnded(end: { structured: unknown; text: string }): void
  /** The fork source conversation does not exist; the facade stops this process and restarts once with `mode: 'new'`. */
  forkMissing(detail: string): void
  failed(error: AgentTaskErrorKind, detail: string): void
}

/** One process serves every turn of the task. */
export interface AgentTaskDriverHandle {
  nextTurn(turn: AgentTaskTurn): Promise<void>
  interrupt(): Promise<void>
  /** Interrupts, waits up to the grace, then kills the tree; true once the process is gone. */
  stop(graceMilliseconds: number): Promise<boolean>
}

export interface AgentTaskDriver {
  readonly agentId: AgentTaskAgentId
  readonly capabilities: AgentTaskDriverCapabilities
  /** Null when the CLI and its login are there; checked before anything is stored. */
  availability(spec: AgentTaskSpec): Promise<{ error: AgentTaskErrorKind; detail: string } | null>
  start(run: AgentTaskDriverRun, sink: AgentTaskSink): Promise<AgentTaskDriverHandle>
  /** Forks a stored conversation without a turn, returning the new conversation id (D7). */
  forkStored?(input: { nativeSessionId: string; cwd: string }): Promise<{ ok: true; nativeSessionId: string } | { ok: false; detail: string }>
}

/** The drivers the composition root chose; the facade never names one. */
export interface AgentTaskDriverRegistry {
  of(agentId: AgentTaskAgentId): AgentTaskDriver | null
}
