import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// electron@43+ removed its postinstall lifecycle script, so pnpm install no longer fetches the
// binary while electron-vite dev and electron-builder still require node_modules/electron/path.txt
// and dist/. Keep honoring ELECTRON_SKIP_BINARY_DOWNLOAD during postinstall (CI unit-test runs).
export function shouldSkipElectronDownload(argv, env) {
  if (!argv.includes('--respect-skip')) return false
  const value = env.ELECTRON_SKIP_BINARY_DOWNLOAD?.trim().toLowerCase()
  return Boolean(value && value !== '0' && value !== 'false')
}

export function ensureElectron(options = {}) {
  const argv = options.argv ?? process.argv.slice(2)
  const env = options.env ?? process.env
  if (shouldSkipElectronDownload(argv, env)) return 0
  const installer = options.installer ?? resolve(import.meta.dirname, '..', 'node_modules', 'electron', 'install.js')
  if (!existsSync(installer)) {
    console.error(`Electron installer not found: ${installer}`)
    return 1
  }
  const result = spawnSync(process.execPath, [installer], { env, stdio: 'inherit' })
  if (result.error) throw result.error
  return result.status ?? 1
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  process.exit(ensureElectron())
