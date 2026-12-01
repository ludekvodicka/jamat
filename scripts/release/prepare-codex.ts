import { cpSync, mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { bunBundle } from './bunBundle.js'

export async function prepareCodex(root: string): Promise<void> {
  const output = resolve(root, 'out/codex')
  mkdirSync(output, {recursive: true})
  await bunBundle({ outputs: { [resolve(output, 'start.cjs')]: resolve(root, 'app-codex/start.ts') } })
  cpSync(resolve(root, 'app-codex/package.json'), resolve(output, 'package.json'))
  cpSync(resolve(root, 'LICENSE'), resolve(output, 'LICENSE'))
  cpSync(resolve(root, 'lib-orchestrator/node_modules/ws/LICENSE'), resolve(output, 'WS-LICENSE.txt'))
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  void prepareCodex(resolve(import.meta.dirname, '../..')).catch((error: unknown) => {
    console.error(`Codex bundle: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  })
