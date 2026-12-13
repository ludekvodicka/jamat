import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { ErrorText } from '../../shared/errorText'
import type { AgentTaskToolAnswer } from '../agentTasksApi.types'
import { JamatTools, type JamatToolName } from '../jamatTools'

export interface JamatMcpServerOptions {
  /** Only these register; a tool the task may not use is never listed. */
  tools: readonly JamatToolName[]
  /** Hands one validated call to Jamat; its answer goes back to the model. */
  call(tool: JamatToolName, input: unknown): Promise<AgentTaskToolAnswer>
}

/** The MCP server `jamat-mcp` runs: the Jamat tools a task may use, each forwarded to Jamat (D9). */
export class JamatMcpServer {
  static readonly serverInfoConst = { name: 'jamat', version: '1.0.0' }

  static create(options: JamatMcpServerOptions): McpServer {
    const server = new McpServer(JamatMcpServer.serverInfoConst)
    for (const name of options.tools) {
      const definition = JamatTools.definitionOf(name)
      server.registerTool(name, { description: definition.description, inputSchema: definition.input }, async (input: unknown) =>
        JamatMcpServer.resultOf(await JamatMcpServer.answerOf(options, name, input)))
    }
    return server
  }

  /** Serves over stdio until stdin closes. Stdout carries only protocol, so console output goes to stderr. */
  static async serve(options: JamatMcpServerOptions): Promise<void> {
    for (const level of ['log', 'info', 'debug', 'warn'] as const) console[level] = console.error
    const ended = new Promise<void>((resolve) => {
      process.stdin.once('end', resolve)
      process.stdin.once('close', resolve)
    })
    await JamatMcpServer.create(options).connect(new StdioServerTransport())
    await ended
  }

  static resultOf(answer: AgentTaskToolAnswer): CallToolResult {
    return { content: [{ type: 'text', text: answer.text }], ...(answer.ok ? {} : { isError: true }) }
  }

  private static async answerOf(options: JamatMcpServerOptions, name: JamatToolName, input: unknown): Promise<AgentTaskToolAnswer> {
    try {
      return await options.call(name, input)
    } catch (error) {
      return { ok: false, text: `Jamat could not run ${name}: ${ErrorText.of(error)}` }
    }
  }
}
