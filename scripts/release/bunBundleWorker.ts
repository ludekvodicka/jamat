// The one place that builds a Bun configuration. bunBundle starts it under the pinned Bun with the
// spec on stdin; it answers the bundle inputs as JSON on stdout or exits 1 with the reason on stderr.
// Bun accepts unknown options and inlines build-machine values without a log, so the guards below
// stand in for the errors esbuild gave. Contract: docs/architecture/build-pipeline.md.
import { existsSync, mkdirSync } from 'node:fs'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

import type { BundleSpec } from './bunBundle.js'

interface BuildMessage {
  readonly level: 'error' | 'warning' | 'info' | 'debug' | 'verbose'
  readonly message: string
  readonly position?: { readonly file: string; readonly line: number; readonly column: number } | null
}

interface BuildArtifact {
  readonly path: string
  readonly kind: string
  text(): Promise<string>
}

interface BuildOutput {
  readonly success: boolean
  readonly outputs: readonly BuildArtifact[]
  readonly logs: readonly BuildMessage[]
  readonly metafile: {
    readonly inputs: Readonly<Record<string, unknown>>
    readonly outputs: Readonly<Record<string, { readonly entryPoint?: string }>>
  }
}

// @types/bun would add Bun's globals to every script of the root program, which keeps types: ["node"].
declare const Bun: {
  readonly stdin: { text(): Promise<string> }
  readonly stdout: object
  build(config: {
    entrypoints: string[]; target: 'node'; format: 'cjs'; metafile: true
    external: string[]; define: Record<string, string>; banner: string
  }): Promise<BuildOutput>
  write(destination: string | object, input: string): Promise<number>
}

const windows = process.platform === 'win32'
// Bun inlines the build machine path of each source for __dirname and __filename in CommonJS output.
// esbuild left them as the bundle's own run-time names, which the orchestrator needs to find its
// workers; the aliases restore that.
const runtimePathsConst = 'var __bunBundleDirname = __dirname, __bunBundleFilename = __filename;'

try {
  const spec = JSON.parse(await Bun.stdin.text()) as BundleSpec
  const files = Object.keys(spec.outputs)
  const entries = Object.values(spec.outputs).map(entry => resolve(entry))
  if (files.length === 0) throw new Error('the spec describes no output')
  for (const path of [...files, ...entries])
    if (!isAbsolute(path)) throw new Error(`path is not absolute: ${path}`)
  if (new Set(entries.map(key)).size !== entries.length) throw new Error('two outputs name the same entry')

  const result = await Bun.build({
    entrypoints: entries, target: 'node', format: 'cjs', metafile: true,
    external: [...(spec.external ?? [])],
    // Bun inlines "development" by default; a bundle for Node reads the variable at run time.
    define: { 'process.env.NODE_ENV': 'process.env.NODE_ENV',
      __dirname: '__bunBundleDirname', __filename: '__bunBundleFilename', ...spec.define },
    banner: spec.banner === undefined ? runtimePathsConst : `${spec.banner}\n${runtimePathsConst}`,
  })
  const problems = result.logs.filter(log => log.level === 'error' || log.level === 'warning')
  if (!result.success || problems.length > 0)
    throw new Error(`Bun build ${result.success ? 'warned' : 'failed'}: ${problems.map(text).join('; ')}`)

  const artifactOf = new Map<string, BuildArtifact>()
  for (const artifact of result.outputs) {
    if (artifact.kind !== 'entry-point') throw new Error(`unexpected ${artifact.kind} output ${artifact.path}`)
    const entryPoint = result.metafile.outputs[artifact.path]?.entryPoint
    if (entryPoint === undefined) throw new Error(`output ${artifact.path} names no entry point`)
    const entry = key(resolve(entryPoint))
    if (artifactOf.has(entry)) throw new Error(`two outputs come from ${entryPoint}`)
    artifactOf.set(entry, artifact)
  }
  const artifacts = entries.map(entry => artifactOf.get(key(entry)))
  if (result.outputs.length !== entries.length || artifacts.some(artifact => artifact === undefined))
    throw new Error(`Bun built ${result.outputs.length} outputs for ${entries.length} entries`)

  const inputs = Object.keys(result.metafile.inputs).map(path => resolve(path))
  const missing = inputs.filter(input => !existsSync(input))
  if (missing.length > 0) throw new Error(`bundle inputs do not exist: ${missing.slice(0, 5).join(', ')}`)

  const texts = await Promise.all(artifacts.map(artifact => artifact!.text()))
  assertNoMachinePath(files, texts, inputs)
  for (const [index, file] of files.entries()) {
    mkdirSync(dirname(file), { recursive: true })
    await Bun.write(file, texts[index]!)
  }
  await Bun.write(Bun.stdout, JSON.stringify({ inputs }))
} catch (error) {
  const reasons = error instanceof AggregateError
    ? error.errors.map(item => typeof item === 'object' && item !== null && 'message' in item ? text(item as BuildMessage) : String(item))
    : []
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}${reasons.length > 0 ? `: ${reasons.join('; ')}` : ''}\n`)
  process.exit(1)
}

function text(log: BuildMessage): string {
  const position = log.position
  return position ? `${position.file}:${position.line}:${position.column}: ${log.message}` : log.message
}

function key(path: string): string {
  return windows ? path.toLowerCase() : path
}

/** An inlined import.meta.url or a virtual entry carries the checkout path into the bundle. */
function assertNoMachinePath(files: readonly string[], texts: readonly string[], inputs: readonly string[]): void {
  const sources = inputs.filter(input => !input.split(/[\\/]/).includes('node_modules'))
  const directories = [process.cwd(), ...(sources.length > 0 ? [sources.map(dirname).reduce(commonDirectory)] : [])]
    .filter(directory => dirname(directory) !== directory)
  // Native, forward-slash, JavaScript-escaped (a string literal) and file URL forms.
  const needles = [...new Set(directories.flatMap(directory => [
    directory, directory.replaceAll('\\', '/'), directory.replaceAll('\\', '\\\\'), pathToFileURL(directory).href,
  ]).map(key))]
  for (const [index, file] of files.entries()) {
    const haystack = key(texts[index]!)
    const found = needles.find(needle => haystack.includes(needle))
    if (found !== undefined) throw new Error(`output ${file} holds the machine path ${found}`)
  }
}

function commonDirectory(first: string, second: string): string {
  let common = first
  while (!within(common, second) && dirname(common) !== common) common = dirname(common)
  return common
}

function within(parent: string, path: string): boolean {
  const relativePath = relative(parent, path)
  return relativePath === '' ||
    (relativePath !== '..' && !relativePath.startsWith(`..${sep}`) && !isAbsolute(relativePath))
}
