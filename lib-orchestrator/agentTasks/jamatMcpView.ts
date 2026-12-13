import { JamatTools, type JamatToolName } from './jamatTools'
import { JamatMcpServer, type JamatMcpServerOptions } from './mcp/jamatMcpServer'

export type { JamatMcpServerOptions, JamatToolName }

/** What `app-mcp` reads of the subsystem: the tool names, the token variable and the stdio server (D9). */
export class JamatMcpView {
  static readonly tokenVariableConst = JamatTools.tokenVariableConst

  static isToolName(value: string): value is JamatToolName {
    return JamatTools.isName(value)
  }

  static serve(options: JamatMcpServerOptions): Promise<void> {
    return JamatMcpServer.serve(options)
  }
}
