import { cpSync, mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { bunBundle } from './bunBundle.js'
import type { PerfBuild } from '../../lib-orchestrator/perfMonitor/perfRecord.types'

// Only the electron-vite plugin calls this, with the build identity main gets (gatewayBuildPlugin.ts).
export async function prepareGateway(root: string, identity: PerfBuild,
  output = resolve(root, 'out/gateway')): Promise<string[]> {
  mkdirSync(output, { recursive: true })
  const { inputs } = await bunBundle({
    outputs: { [resolve(output, 'start.cjs')]: resolve(root, 'app-gateway/start.ts') },
    define: { __JAMAT_V3_BUILD__: JSON.stringify(identity) },
  })
  cpSync(resolve(root, 'app-gateway/package.json'), resolve(output, 'package.json'))
  cpSync(resolve(root, 'LICENSE'), resolve(output, 'LICENSE'))
  return [...inputs]
}
