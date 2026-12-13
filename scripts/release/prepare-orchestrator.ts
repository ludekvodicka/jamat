import { cpSync, mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { bunBundle } from './bunBundle.js'
import type { PerfBuild } from '../../lib-orchestrator/perfMonitor/perfRecord.types'

/**
 * The Agent SDK reads `import.meta.url` to find its own files. In CommonJS output Bun would inline the
 * build machine's path of the SDK there, so each bundle defines it as its own run-time file URL, as
 * the Host bundle does (`prepare-host-bundle.ts`); the bundle helper refuses a leaked checkout path.
 */
const moduleUrlIdentifier = '__jamatOrchestratorModuleUrl'

// Only the electron-vite plugin calls this, with the build identity main gets (gatewayBuildPlugin.ts).
export async function prepareOrchestrator(root: string, identity: PerfBuild,
  output = resolve(root, 'out/orchestrator')): Promise<string[]> {
  mkdirSync(output, { recursive: true })
  const { inputs } = await bunBundle({
    outputs: {
      [resolve(output, 'start.cjs')]: resolve(root, 'app-orchestrator/start.ts'),
      [resolve(output, 'fileDiffWorker.cjs')]: resolve(root, 'app-orchestrator/app/fileChanges/diff/fileDiffWorkerEntry.ts'),
      [resolve(output, 'tokenUsageWorker.cjs')]: resolve(root, 'app-orchestrator/app/tokenUsage/tokenUsageWorkerEntry.ts'),
      [resolve(output, 'svnAssemblyWorker.cjs')]: resolve(root, 'app-orchestrator/app/worktrees/svnAssemblyWorkerEntry.ts'),
      [resolve(output, 'sessionUncommittedWorker.cjs')]:
        resolve(root, 'app-orchestrator/app/sessionUncommitted/sessionUncommittedWorkerEntry.ts'),
    },
    banner: `const ${moduleUrlIdentifier} = require('node:url').pathToFileURL(__filename).href;`,
    define: { 'import.meta.url': moduleUrlIdentifier, __JAMAT_V3_BUILD__: JSON.stringify(identity) }, external: ['original-fs'],
  })
  cpSync(resolve(root, 'app-orchestrator/package.json'), resolve(output, 'package.json'))
  cpSync(resolve(root, 'LICENSE'), resolve(output, 'LICENSE'))
  return [...inputs]
}
