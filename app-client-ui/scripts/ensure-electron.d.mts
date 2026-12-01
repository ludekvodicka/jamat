export interface EnsureElectronOptions {
  argv?: readonly string[]
  env?: NodeJS.ProcessEnv
  installer?: string
}

export function shouldSkipElectronDownload(argv: readonly string[], env: NodeJS.ProcessEnv): boolean
export function ensureElectron(options?: EnsureElectronOptions): number
