import '../checks/test-tmpdir.mjs'
import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { ParallelRuns } from './parallelRuns.js'
import { SvnSmokeIsolation } from './svnSmokeIsolation.js'

async function run(): Promise<void> {
  const root = resolve(import.meta.dirname, '..', '..')
  let testRoot = tmpdir(), keep = false, skipKnownLimits = false
  const args = process.argv.slice(2)
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]
    if (arg === '--keep') keep = true
    else if (arg === '--skip-known-limits') skipKnownLimits = true
    else if (arg === '--test-root' && args[index + 1] && !args[index + 1].startsWith('--')) testRoot = args[++index]
    else throw new Error('Usage: worktreesAcceptance.ts [--test-root <directory>] [--keep] [--skip-known-limits]')
  }
  testRoot = await SvnSmokeIsolation.parent(testRoot)
  await execute(root, 'scripts/smoke/managedRunStop.ts', ['--test-root', testRoot])
  const fixtureArgs = ['--test-root', testRoot, ...(keep ? ['--keep'] : []), ...(skipKnownLimits ? ['--skip-known-limits'] : [])]
  // Default includes audit, preparation, update, scope, the conflict shapes with their moves and the
  // Finish 072 incident; these add the larger matrices, the E07/E08 recovery cases and the branch
  // experiment, which the default skips. Each selector creates its own disposable root below the test
  // root, so they run concurrently.
  const selectors = [undefined, '--matrix-changes', '--matrix-externals', '--matrix-conflicts', '--matrix-recovery', '--matrix-branches']
  console.log(`[worktrees-acceptance] scripts/smoke/svn-worktree.ts concurrently: ${selectors.map(labelOf).join(', ')}`)
  await ParallelRuns.all(selectors.map((selector) => ({
    label: labelOf(selector),
    command: process.execPath,
    args: ['--import', 'tsx', 'scripts/smoke/svn-worktree.ts', ...(selector ? [selector] : []), ...fixtureArgs],
  })), root)
  await execute(root, 'scripts/smoke/ui.ts', ['finish', '--externals', '--test-root', testRoot])
  await execute(root, 'scripts/smoke/ui.ts', ['worktree-extensions', '--test-root', testRoot])
  if (skipKnownLimits) console.log('[worktrees-acceptance] Supported scenarios passed; D10-unicode skipped by request')
  else console.log('[worktrees-acceptance] All SVN matrices and Finish UI with externals passed')
}

function labelOf(selector: string | undefined): string {
  return selector === undefined ? 'default' : selector.replace(/^--/, '')
}

async function execute(root: string, script: string, args: string[]): Promise<void> {
  console.log(`[worktrees-acceptance] ${script} ${args.join(' ')}`)
  await new Promise<void>((accept, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', script, ...args], { cwd: root, stdio: 'inherit', windowsHide: true })
    child.once('error', reject)
    child.once('exit', (code, signal) => {
      if (code === 0) accept()
      else reject(new Error(`${script} failed (${signal ?? code})`))
    })
  })
}

void run().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
})
