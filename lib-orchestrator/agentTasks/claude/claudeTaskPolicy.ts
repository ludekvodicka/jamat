import type { PermissionResult } from '@anthropic-ai/claude-agent-sdk'
import { isAbsolute, relative, resolve } from 'node:path'
import type { AgentTaskSink } from '../agentTaskDriver.types'
import type { AgentTaskPolicy } from '../agentTasksApi.types'
import type { JamatToolName } from '../jamatTools'
import { ClaudeTaskEvents } from './claudeTaskEvents'

export interface ClaudeTaskPolicyContext {
  policy: AgentTaskPolicy
  /** Relative tool paths resolve against it. */
  cwd: string
  /** The Jamat tools this task offers; `jamat-mcp` lists no other. */
  jamatTools: readonly JamatToolName[]
}

/**
 * The Jamat permission policy (D11) as the Agent SDK's `canUseTool` answer. Shell tools follow
 * `policy.shell`, file writes follow `policy.writes`, the task's Jamat tools are allowed and every
 * other tool goes to the approvals channel. A rule that only ever denies is also given to the
 * runtime as `disallowedTools`, because an allow rule in the person's settings skips `canUseTool`.
 */
export class ClaudeTaskPolicy {
  /** Claude Code on Windows runs commands through Bash or, without Git Bash, PowerShell. */
  static readonly shellToolsConst: readonly string[] = ['Bash', 'PowerShell']
  static readonly writeToolsConst: readonly string[] = ['Edit', 'Write', 'NotebookEdit']
  static readonly jamatPrefixConst = 'mcp__jamat__'

  static disallowedOf(policy: AgentTaskPolicy): string[] {
    const disallowed: string[] = []
    if (policy.shell === 'deny') disallowed.push(...ClaudeTaskPolicy.shellToolsConst)
    if (policy.writes === 'none') disallowed.push(...ClaudeTaskPolicy.writeToolsConst)
    return disallowed
  }

  static async decide(context: ClaudeTaskPolicyContext, tool: string, input: Record<string, unknown>, sink: AgentTaskSink): Promise<PermissionResult> {
    if (ClaudeTaskPolicy.shellToolsConst.includes(tool)) return ClaudeTaskPolicy.shell(context.policy.shell, tool, input, sink)
    if (ClaudeTaskPolicy.writeToolsConst.includes(tool)) return ClaudeTaskPolicy.write(context, tool, input, sink)
    if (tool.startsWith(ClaudeTaskPolicy.jamatPrefixConst)) {
      const name = tool.slice(ClaudeTaskPolicy.jamatPrefixConst.length)
      return (context.jamatTools as readonly string[]).includes(name)
        ? ClaudeTaskPolicy.allow(input) : ClaudeTaskPolicy.deny(`The Jamat tool ${name} is not available to this task`)
    }
    return ClaudeTaskPolicy.ask(tool, input, sink)
  }

  private static shell(rule: AgentTaskPolicy['shell'], tool: string, input: Record<string, unknown>, sink: AgentTaskSink): Promise<PermissionResult> {
    if (rule === 'allow') return Promise.resolve(ClaudeTaskPolicy.allow(input))
    else if (rule === 'ask') return ClaudeTaskPolicy.ask(tool, input, sink)
    else if (rule === 'deny') return Promise.resolve(ClaudeTaskPolicy.deny('This task may not run shell commands'))
    else throw new Error(`Unknown shell policy: ${JSON.stringify(rule satisfies never)}`)
  }

  private static write(context: ClaudeTaskPolicyContext, tool: string, input: Record<string, unknown>, sink: Pick<AgentTaskSink, 'event'>): PermissionResult {
    const writes = context.policy.writes
    if (writes === 'any') return ClaudeTaskPolicy.allow(input)
    const target = typeof input.file_path === 'string' ? input.file_path : typeof input.notebook_path === 'string' ? input.notebook_path : null
    if (writes === 'none') {
      if (target !== null) sink.event({ kind: 'write-refused', path: resolve(context.cwd, target) })
      return ClaudeTaskPolicy.deny('This task may not change files')
    }
    if (target === null) return ClaudeTaskPolicy.deny(`${tool} names no file`)
    const path = resolve(context.cwd, target)
    if (writes.paths.some((root) => ClaudeTaskPolicy.inside(root, path))) return ClaudeTaskPolicy.allow(input)
    sink.event({ kind: 'write-refused', path })
    return ClaudeTaskPolicy.deny(`This task may change only ${writes.paths.join(', ')}`)
  }

  private static async ask(tool: string, input: Record<string, unknown>, sink: AgentTaskSink): Promise<PermissionResult> {
    const answer = await sink.permission({ tool, summary: ClaudeTaskEvents.summaryOf(tool, input) })
    return answer.allow ? ClaudeTaskPolicy.allow(input) : ClaudeTaskPolicy.deny(answer.reason)
  }

  /** Case-folded on Windows by `path.relative` itself. */
  private static inside(root: string, path: string): boolean {
    const between = relative(root, path)
    return between === '' || (!between.startsWith('..') && !isAbsolute(between))
  }

  private static allow(input: Record<string, unknown>): PermissionResult {
    return { behavior: 'allow', updatedInput: input }
  }

  private static deny(message: string): PermissionResult {
    return { behavior: 'deny', message }
  }
}
