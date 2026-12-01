import { cpSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { Plugin } from 'vite'
import { clientBuildInfo } from '../../scripts/release/clientBuildInfo'
import { prepareOrchestrator } from '../../scripts/release/prepare-orchestrator'
import { prepareGateway } from '../../scripts/release/prepare-gateway'
import { waitForRestartPredecessor } from './restartPredecessor'

// Main refuses a utility whose build identity differs from its own. electron-vite starts and
// restarts Electron even after a failed main build (Rollup calls closeBundle on failure too), so the
// utilities are built into a staging directory and published only from writeBundle, after main's
// output is written. A failed build leaves main and both utilities on their previous build.
export function gatewayBuildPlugin(root: string): Plugin {
  const staging = resolve(root, 'out/.utility-staging')
  let identity = clientBuildInfo(root)
  let inputs: readonly string[] = []
  let staged = false
  return {
    name: 'jamat-utility-bundles',
    enforce: 'pre',
    async buildStart() {
      await waitForRestartPredecessor()
      staged = false
      identity = clientBuildInfo(root)
      rmSync(staging, { recursive: true, force: true })
      try {
        const built = await Promise.all([prepareGateway(root, identity, join(staging, 'gateway')),
          prepareOrchestrator(root, identity, join(staging, 'orchestrator'))])
        inputs = built.flat()
        staged = true
      } catch (error) {
        throw new Error('Gateway and orchestrator were not rebuilt; main and both utilities keep their previous build. '
          + (error instanceof Error ? error.message : String(error)), { cause: error })
      } finally {
        // Without the previous inputs a failed rebuild would stop watching them, and fixing the
        // broken file would rebuild nothing.
        for (const path of inputs) this.addWatchFile(path)
      }
    },
    writeBundle() {
      if (!staged) return
      staged = false
      for (const name of ['gateway', 'orchestrator'])
        cpSync(join(staging, name), resolve(root, 'out', name), { recursive: true })
      rmSync(staging, { recursive: true, force: true })
    },
    resolveId(id) { if (id === 'virtual:jamat-client-build') return '\0jamat-client-build' },
    load(id) { if (id === '\0jamat-client-build') return 'export default null' },
    shouldTransformCachedModule({ id }) { return id === '\0jamat-client-build' },
    transform(_code, id) { if (id === '\0jamat-client-build') return `export default ${JSON.stringify(identity)}` },
  }
}
