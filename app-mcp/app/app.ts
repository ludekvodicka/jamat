import { randomUUID } from 'node:crypto'

import type { AgentTaskToolAnswer } from '../../lib-orchestrator/agentTasks/agentTasksApi.types'
import { JamatMcpView, type JamatMcpServerOptions, type JamatToolName } from '../../lib-orchestrator/agentTasks/jamatMcpView'
import type {
  RemoteControlDescriptor,
  RemoteControlRequest,
  RemoteControlResponse,
  RemoteControlStepResult,
} from '../../lib-orchestrator/remoteControl/remoteControlApi.types'
import { RemoteControlClient } from '../../lib-orchestrator/remoteControl/remoteControlClient'
import { RemoteControlDescriptorDiscovery } from '../../lib-orchestrator/remoteControl/remoteControlDescriptorDiscovery'
import { RemoteControlConst } from '../../lib-orchestrator/remoteControl/remoteControlProtocol'
import type { RuntimeChannel } from '../../lib-orchestrator/shared/configIdentity.types'

export interface JamatMcpArgs {
  configIdentity: string
  channel: RuntimeChannel
  task: string
  tools: JamatToolName[]
}

export interface JamatMcpAppDeps {
  env: Readonly<Record<string, string | undefined>>
  stderr(text: string): void
  descriptor(configIdentity: string, channel: RuntimeChannel): RemoteControlStepResult<RemoteControlDescriptor>
  execute(descriptor: RemoteControlDescriptor, request: RemoteControlRequest<'agentTasks.tool'>): Promise<RemoteControlResponse<'agentTasks.tool'>>
  serve(options: JamatMcpServerOptions): Promise<void>
}

/** The argv of `jamat-mcp`. Names, duplicates and missing values are refused before anything is read. */
export class JamatMcpArguments {
  static readonly optionsConst = ['--config-identity', '--channel', '--task', '--tools'] as const

  static parse(argv: readonly string[]): { ok: true; options: ReadonlyMap<string, string> } | { ok: false; detail: string } {
    const options = new Map<string, string>()
    for (let index = 0; index < argv.length; index += 2) {
      const name = argv[index]!
      if (!(JamatMcpArguments.optionsConst as readonly string[]).includes(name)) return { ok: false, detail: `Unknown argument ${name}` }
      if (options.has(name)) return { ok: false, detail: `Argument ${name} was provided twice` }
      const value = argv[index + 1]
      if (value === undefined || value.startsWith('--')) return { ok: false, detail: `Argument ${name} requires a value` }
      options.set(name, value)
    }
    return { ok: true, options }
  }

  /** The values, checked once the token is known to be there. */
  static valuesOf(options: ReadonlyMap<string, string>): { ok: true; args: JamatMcpArgs } | { ok: false; detail: string } {
    const missing = JamatMcpArguments.optionsConst.find((name) => !options.has(name))
    if (missing !== undefined) return { ok: false, detail: `Argument ${missing} is missing` }
    const channel = options.get('--channel')!
    if (channel !== 'production' && channel !== 'development') return { ok: false, detail: `Argument --channel must be production or development, not ${channel}` }
    const tools = options.get('--tools')!.split(',')
    const unknown = tools.find((tool) => !JamatMcpView.isToolName(tool))
    if (unknown !== undefined) return { ok: false, detail: `Argument --tools names an unknown Jamat tool ${JSON.stringify(unknown)}` }
    return { ok: true, args: { configIdentity: options.get('--config-identity')!, channel, task: options.get('--task')!, tools: tools as JamatToolName[] } }
  }
}

/**
 * `jamat-mcp`: the stdio MCP server of one agent task's Jamat tools. Each call goes to the running
 * Jamat instance as `agentTasks.tool`, with the task token from `JAMAT_V3_TASK_TOKEN` in the body
 * (D9). The instance is read at each call, so the server lists its tools without a running client.
 */
export class JamatMcpApp {
  static nodeDeps(): JamatMcpAppDeps {
    return {
      env: process.env,
      stderr: (text) => { process.stderr.write(text) },
      descriptor: (configIdentity, channel) => RemoteControlDescriptorDiscovery.read(configIdentity, channel),
      execute: (descriptor, request) => new RemoteControlClient(descriptor).execute(request),
      serve: (options) => JamatMcpView.serve(options),
    }
  }

  static async run(argv: readonly string[], deps: JamatMcpAppDeps): Promise<number> {
    const parsed = JamatMcpArguments.parse(argv)
    if (!parsed.ok) return JamatMcpApp.usage(deps, parsed.detail)
    const token = deps.env[JamatMcpView.tokenVariableConst]
    if (token === undefined || token === '') return JamatMcpApp.usage(deps, `${JamatMcpView.tokenVariableConst} is missing`)
    const values = JamatMcpArguments.valuesOf(parsed.options)
    if (!values.ok) return JamatMcpApp.usage(deps, values.detail)
    const args = values.args
    await deps.serve({ tools: args.tools, call: (tool, input) => JamatMcpApp.call(deps, args, token, tool, input) })
    return 0
  }

  static envelope(): { protocol: typeof RemoteControlConst.protocol; requestId: string; operationId: string } {
    return { protocol: RemoteControlConst.protocol, requestId: randomUUID(), operationId: randomUUID() }
  }

  static toolError(detail: string): AgentTaskToolAnswer {
    return { ok: false, text: `Jamat could not take the call: ${detail}` }
  }

  private static async call(deps: JamatMcpAppDeps, args: JamatMcpArgs, token: string, tool: JamatToolName, input: unknown): Promise<AgentTaskToolAnswer> {
    const descriptor = deps.descriptor(args.configIdentity, args.channel)
    if (!descriptor.ok) return JamatMcpApp.toolError(descriptor.error.detail)
    const response = await deps.execute(descriptor.value,
      { ...JamatMcpApp.envelope(), operation: 'agentTasks.tool', body: { taskId: args.task, token, tool, input } })
    return response.ok ? response.value : JamatMcpApp.toolError(response.error.detail)
  }

  private static usage(deps: JamatMcpAppDeps, detail: string): number {
    deps.stderr(`${detail}\n`)
    return 2
  }
}
