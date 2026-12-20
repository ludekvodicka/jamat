import { isAbsolute, relative, resolve } from 'node:path'
import type { AgentTaskSink } from '../agentTaskDriver.types'
import type { AgentTaskPolicy } from '../agentTasksApi.types'
import type { JamatToolName } from '../jamatTools'

export type CodexApprovalDecision = { decision: 'accept' | 'decline' }
export type CodexElicitationAnswer = { action: 'accept' | 'decline'; content: Record<string, never> | null; _meta: null }

export interface CodexTaskPolicyContext {
  policy: AgentTaskPolicy
  /** Relative patch paths resolve against it. */
  cwd: string
  /** The Jamat tools this task offers; `jamat-mcp` lists no other. */
  jamatTools: readonly JamatToolName[]
}

/**
 * The Jamat permission policy (D11) as Codex app-server settings and approval answers. The thread
 * runs under the approval policy `untrusted`, so Codex asks before every command it does not know as
 * read-only and before every patch, and the answer comes from here: shell commands follow
 * `policy.shell`, patches follow `policy.writes` by the paths of the patch, the task's Jamat tools
 * are accepted, and any other MCP tool goes to the approvals channel. A shell deny also turns the
 * shell tool off, so the model is never offered a command it could only see declined.
 */
export class CodexTaskPolicy {
  static readonly approvalPolicyConst = 'untrusted'
  static readonly jamatServerConst = 'jamat'
  static readonly shellToolConst = 'shell'
  static readonly patchToolConst = 'apply_patch'
  /** The `_meta.codex_approval_kind` of the elicitation Codex raises before an MCP tool call. */
  static readonly toolCallApprovalConst = 'mcp_tool_call'

  static sandboxOf(policy: AgentTaskPolicy): 'read-only' | 'workspace-write' {
    return policy.writes === 'none' ? 'read-only' : 'workspace-write'
  }

  /** Config overrides of the thread, in Codex's dotted `-c` key form. */
  static configOf(policy: AgentTaskPolicy): Record<string, unknown> {
    return policy.shell === 'deny' ? { 'features.shell_tool': false } : {}
  }

  static async command(policy: AgentTaskPolicy, command: string, sink: AgentTaskSink): Promise<CodexApprovalDecision> {
    const rule = policy.shell
    if (rule === 'allow') return CodexTaskPolicy.decision(true)
    else if (rule === 'deny') return CodexTaskPolicy.decision(false)
    else if (rule === 'ask') return CodexTaskPolicy.decision((await sink.permission({ tool: CodexTaskPolicy.shellToolConst, summary: command })).allow)
    else throw new Error(`Unknown shell policy: ${JSON.stringify(rule satisfies never)}`)
  }

  /** `paths` are the files the patch changes, from its item; null when Codex named none. */
  static fileChange(context: CodexTaskPolicyContext, paths: readonly string[] | null, sink?: Pick<AgentTaskSink, 'event'>): CodexApprovalDecision {
    const writes = context.policy.writes
    if (writes === 'any') return CodexTaskPolicy.decision(true)
    if (writes === 'none') {
      for (const path of paths ?? []) sink?.event({ kind: 'write-refused', path: resolve(context.cwd, path) })
      return CodexTaskPolicy.decision(false)
    }
    if (paths === null || paths.length === 0) return CodexTaskPolicy.decision(false)
    const refused = paths.map((path) => resolve(context.cwd, path))
      .filter((resolved) => !writes.paths.some((root) => CodexTaskPolicy.inside(root, resolved)))
    if (refused.length === 0) return CodexTaskPolicy.decision(true)
    for (const path of refused) sink?.event({ kind: 'write-refused', path })
    return CodexTaskPolicy.decision(false)
  }

  /** An elicitation: a tool call of the task's own Jamat tool is accepted, another MCP tool call is asked, any other form is declined. */
  static async elicitation(context: CodexTaskPolicyContext, request: { serverName: string; kind: string | null; tool: string | null; summary: string },
    sink: AgentTaskSink): Promise<CodexElicitationAnswer> {
    if (request.kind !== CodexTaskPolicy.toolCallApprovalConst || request.tool === null) return CodexTaskPolicy.answer(false)
    if (request.serverName === CodexTaskPolicy.jamatServerConst)
      return CodexTaskPolicy.answer((context.jamatTools as readonly string[]).includes(request.tool))
    const answer = await sink.permission({ tool: CodexTaskPolicy.mcpToolOf(request.serverName, request.tool), summary: request.summary })
    return CodexTaskPolicy.answer(answer.allow)
  }

  static mcpToolOf(server: string, tool: string): string {
    return `mcp__${server}__${tool}`
  }

  /** Case-folded on Windows by `path.relative` itself. */
  private static inside(root: string, path: string): boolean {
    const between = relative(root, path)
    return between === '' || (!between.startsWith('..') && !isAbsolute(between))
  }

  private static decision(allow: boolean): CodexApprovalDecision {
    return { decision: allow ? 'accept' : 'decline' }
  }

  private static answer(allow: boolean): CodexElicitationAnswer {
    return allow ? { action: 'accept', content: {}, _meta: null } : { action: 'decline', content: null, _meta: null }
  }
}
