import { cpSync, mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { bunBundle } from './bunBundle.js'

/** `jamat-mcp`, the stdio server of an agent task's Jamat tools, as one CommonJS file for `resources/mcp`. */
export async function prepareMcp(root: string): Promise<void> {
  const output = resolve(root, 'out/mcp')
  mkdirSync(output, { recursive: true })
  await bunBundle({ outputs: { [resolve(output, 'start.cjs')]: resolve(root, 'app-mcp/start.ts') } })
  cpSync(resolve(root, 'app-mcp/package.json'), resolve(output, 'package.json'))
  cpSync(resolve(root, 'LICENSE'), resolve(output, 'LICENSE'))
  cpSync(resolve(root, 'lib-orchestrator/node_modules/@modelcontextprotocol/sdk/LICENSE'), resolve(output, 'MCP-SDK-LICENSE.txt'))
  cpSync(resolve(root, 'lib-orchestrator/node_modules/ws/LICENSE'), resolve(output, 'WS-LICENSE.txt'))
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  void prepareMcp(resolve(import.meta.dirname, '../..')).catch((error: unknown) => {
    console.error(`MCP bundle: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  })
