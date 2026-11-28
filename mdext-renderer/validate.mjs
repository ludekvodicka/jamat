import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const bundled = resolve(here, 'validate.cjs')
if (existsSync(bundled) && process.execArgv.length === 0) {
  process.argv[1] = bundled
  createRequire(import.meta.url)(bundled)
}
else {
  const repoRoot = resolve(here, '..')
  const devBundle = resolve(repoRoot, 'out/skills-bundle/mdext-renderer/validate.cjs')
  const runner = resolve(repoRoot, 'node_modules/tsx/dist/cli.mjs')
  const entry = resolve(repoRoot, 'scripts/dev/validate-mdext.ts')
  const args = existsSync(runner) && existsSync(entry)
    ? [runner, entry, ...process.argv.slice(2)]
    : [devBundle, ...process.argv.slice(2)]
  const result = spawnSync(process.execPath, args, { cwd: process.cwd(), env: process.env, stdio: 'inherit' })
  if (result.error) {
    process.stderr.write(`mdext validator could not start: ${result.error.message}\n`)
    process.exitCode = 6
  }
  else process.exitCode = result.status ?? 7
}
