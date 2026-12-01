import { cpSync, mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { bunBundle } from './bunBundle.js'

export async function prepareSkills(root: string, output = resolve(root, 'out/skills-bundle')): Promise<void> {
  mkdirSync(resolve(output, 'cli'), { recursive: true })
  await bunBundle({ outputs: { [resolve(output, 'cli/jamat-v3.cjs')]: resolve(root, 'app-client-cli/start.ts') } })
  for (const agent of ['claude', 'codex', 'antigravity'])
    cpSync(resolve(root, 'skills', agent), resolve(output, 'skills', agent), { recursive: true })
  mkdirSync(resolve(output, 'mdext-renderer'), { recursive: true })
  await bunBundle({
    outputs: { [resolve(output, 'mdext-renderer/validate.cjs')]: resolve(root, 'scripts/dev/validate-mdext.ts') },
  })
  for (const name of ['USAGE.md', 'reference.md', 'svg-style.md', 'validate.mjs', 'examples'])
    cpSync(resolve(root, 'mdext-renderer', name), resolve(output, 'mdext-renderer', name), { recursive: true })
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  void prepareSkills(resolve(import.meta.dirname, '../..')).catch((error: unknown) => {
    console.error(`[release:skills] ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  })
