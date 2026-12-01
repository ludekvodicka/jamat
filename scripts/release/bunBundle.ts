import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

export interface BundleSpec {
  /** Absolute output file -> absolute entry file. One build; one CommonJS file per entry. */
  readonly outputs: Readonly<Record<string, string>>
  readonly external?: readonly string[]
  readonly define?: Readonly<Record<string, string>>
  readonly banner?: string
}

export interface BundleResult {
  /** Absolute path of every source file inside the outputs, for a watch. */
  readonly inputs: readonly string[]
}

// electron-vite bundles this file into its CommonJS config and injects a per-file import.meta.url,
// but leaves import.meta.dirname undefined there.
const here = dirname(fileURLToPath(import.meta.url))
const repositoryRoot = resolve(here, '../..')
const workerFile = join(here, 'bunBundleWorker.ts')

/**
 * Builds the described CommonJS bundles for Node with the Bun pinned by the lockfile, in a child
 * process, so callers on Node, on Bun and inside electron-vite get one bundler version.
 * Contract and guards: docs/architecture/build-pipeline.md.
 */
export async function bunBundle(spec: BundleSpec): Promise<BundleResult> {
  const child = spawn(bunExecutable(), [workerFile], {
    cwd: workingDirectory(Object.values(spec.outputs)), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
  })
  const { code, signal, stdout, stderr } = await new Promise<{
    code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string
  }>((resolveRun, reject) => {
    const out: Buffer[] = []
    const err: Buffer[] = []
    child.stdout.on('data', (chunk: Buffer) => out.push(chunk))
    child.stderr.on('data', (chunk: Buffer) => err.push(chunk))
    child.once('error', reject)
    child.once('close', (exitCode, exitSignal) => resolveRun({
      code: exitCode, signal: exitSignal,
      stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8'),
    }))
    // A worker that fails before reading its spec closes stdin; its exit code carries the failure.
    child.stdin.on('error', (error: NodeJS.ErrnoException) => { if (error.code !== 'EPIPE') reject(error) })
    child.stdin.end(JSON.stringify(spec))
  })
  if (code !== 0 || signal !== null)
    throw new Error(`bundle failed${signal === null ? '' : ` (${signal})`}: ${stderr.trim() || `exit ${code}`}`)
  const result = JSON.parse(stdout) as { inputs?: unknown }
  if (!Array.isArray(result.inputs) || result.inputs.some(input => typeof input !== 'string'))
    throw new Error(`bundle worker answered no input list: ${stdout.slice(0, 200)}`)
  return { inputs: result.inputs as string[] }
}

function bunExecutable(): string {
  // The `bun` package beside this file is the pin: its lockfile entry is the bundler version.
  const manifest = createRequire(import.meta.url).resolve('bun/package.json')
  const bin = (JSON.parse(readFileSync(manifest, 'utf8')) as { bin: { bun: string } }).bin.bun
  return join(dirname(manifest), bin)
}

/**
 * Bun writes metafile keys and path comments relative to its working directory, and across Windows
 * drives it writes broken `../../Q:/...` forms. Entries in the repository build from its root;
 * entries elsewhere (test fixtures) build from their common directory.
 */
function workingDirectory(entries: readonly string[]): string {
  if (entries.every(entry => within(repositoryRoot, entry))) return repositoryRoot
  return entries.map(entry => dirname(resolve(entry))).reduce((common, directory) => {
    let ancestor = common
    while (!within(ancestor, directory)) {
      if (dirname(ancestor) === ancestor) throw new Error(`bundle entries share no directory: ${entries.join(', ')}`)
      ancestor = dirname(ancestor)
    }
    return ancestor
  })
}

function within(parent: string, path: string): boolean {
  const relativePath = relative(parent, path)
  return relativePath === '' ||
    (relativePath !== '..' && !relativePath.startsWith(`..${sep}`) && !isAbsolute(relativePath))
}
