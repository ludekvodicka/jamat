import { z } from 'zod'
import type { RuntimeChannel } from '../shared/configIdentity.types'
import type { SvnConflictKind, SvnConflictOption } from '../svn/svn.types'
import type { AgentTaskDriverCapabilities, JamatMcpLaunch } from './agentTaskDriver.types'
import type { AgentTaskSpec } from './agentTasksApi.types'

export type JamatToolName = 'operator_ask' | 'conflict_decide' | 'result_submit'

const conflictKinds = ['text', 'property', 'tree', 'diverged'] as const satisfies readonly SvnConflictKind[]
const conflictOptions = ['merged', 'take-incoming', 'keep-mine', 'keep-both', 'union'] as const satisfies readonly SvnConflictOption[]

const operatorAsk = z.strictObject({ question: z.string().trim().min(1).max(4_000) })
const conflictDecide = z.strictObject({
  path: z.string().min(1).max(4_096),
  kind: z.enum(conflictKinds).optional(),
  option: z.enum(conflictOptions),
  reason: z.string().trim().min(1).max(1_000),
})
/** The fields of the task's result kind travel loose; the layer validates them with the turn nonce. */
const resultSubmit = z.looseObject({ turnNonce: z.string().min(1).max(128) })

export type JamatConflictDecideInput = z.infer<typeof conflictDecide>

export type JamatToolCall =
  | { name: 'operator_ask'; input: z.infer<typeof operatorAsk> }
  | { name: 'conflict_decide'; input: JamatConflictDecideInput }
  | { name: 'result_submit'; input: Record<string, unknown> }

export interface JamatToolDefinition {
  name: JamatToolName
  description: string
  input: z.ZodObject
}

/** The process `jamat-mcp` reaches and the instance it calls; the composition resolves both. */
export interface JamatMcpTarget {
  tool: { command: string; prefixArgs: readonly string[]; env: Readonly<Record<string, string>> }
  instance: { configIdentity: string; channel: RuntimeChannel }
  /** The orchestrator's environment, read for the state directory override only. */
  environment: Readonly<Record<string, string | undefined>>
}

/**
 * The Jamat tools a task's model can call through `jamat-mcp` (D9): their input schemas, which of
 * them a task may use, and the launch of the server that offers exactly those.
 */
export class JamatTools {
  static readonly tokenVariableConst = 'JAMAT_V3_TASK_TOKEN'
  /** `ChildEnvironment.withoutJamat` drops it, and an isolated instance publishes its descriptor below it. */
  static readonly stateDirectoryVariableConst = 'JAMAT_V3_LOCAL_STATE_DIR'
  static readonly definitionsConst: readonly JamatToolDefinition[] = [
    {
      name: 'operator_ask',
      description: 'Ask the person one question. The question is recorded and does not wait: end your turn right after this call, '
        + 'and the answer starts your next turn.',
      input: operatorAsk,
    },
    {
      name: 'conflict_decide',
      description: 'Settle one conflicted path with one option once its file is as it should be. Jamat applies the option, '
        + 'records your reason (at most 1,000 characters) and shows it to the person, who can override it.',
      input: conflictDecide,
    },
    {
      name: 'result_submit',
      description: 'Submit the result of the task in the shape the task describes, with the turnNonce of this turn, then end your turn.',
      input: resultSubmit,
    },
  ]

  static readonly namesConst: readonly JamatToolName[] = JamatTools.definitionsConst.map((definition) => definition.name)

  static isName(value: string): value is JamatToolName {
    return (JamatTools.namesConst as readonly string[]).includes(value)
  }

  /** The tools a task offers: questions, a result its driver takes as a tool call, and the consumer's tools. */
  static allowedFor(spec: AgentTaskSpec, capabilities: AgentTaskDriverCapabilities | null): JamatToolName[] {
    const allowed: JamatToolName[] = []
    if (spec.questions) allowed.push('operator_ask')
    if (spec.tools.includes('conflict_decide')) allowed.push('conflict_decide')
    if (spec.result !== null && capabilities?.result === 'tool') allowed.push('result_submit')
    return allowed
  }

  static parse(name: string, input: unknown): { ok: true; tool: JamatToolCall } | { ok: false; detail: string } {
    if (!JamatTools.isName(name)) return { ok: false, detail: `Unknown Jamat tool: ${name}` }
    const parsed = JamatTools.definitionOf(name).input.safeParse(input)
    if (!parsed.success) return { ok: false, detail: `${name}: ${z.prettifyError(parsed.error).replace(/\s+/g, ' ').trim()}` }
    return { ok: true, tool: { name, input: parsed.data } as JamatToolCall }
  }

  static definitionOf(name: JamatToolName): JamatToolDefinition {
    const definition = JamatTools.definitionsConst.find((one) => one.name === name)
    if (definition === undefined) throw new Error(`Unknown Jamat tool: ${name}`)
    return definition
  }

  /** The `jamat-mcp` process of one task; the token travels in the environment, never in argv. */
  static launchOf(task: { taskId: string; token: string; tools: readonly JamatToolName[] }, target: JamatMcpTarget): JamatMcpLaunch {
    const stateDirectory = target.environment[JamatTools.stateDirectoryVariableConst]
    return {
      command: target.tool.command,
      args: [...target.tool.prefixArgs, '--config-identity', target.instance.configIdentity, '--channel', target.instance.channel,
        '--task', task.taskId, '--tools', task.tools.join(',')],
      env: {
        ...target.tool.env,
        ...(stateDirectory === undefined || stateDirectory === '' ? {} : { [JamatTools.stateDirectoryVariableConst]: stateDirectory }),
        [JamatTools.tokenVariableConst]: task.token,
      },
    }
  }
}
