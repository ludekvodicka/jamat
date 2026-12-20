import { createHash } from 'node:crypto'

/** Dependency declarations whose changes make an earlier install insufficient evidence. */
export class SetupInputs {
  private static readonly names = new Set(['package.json', 'package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml',
    'pnpm-workspace.yaml', 'yarn.lock', '.npmrc', '.yarnrc.yml', 'pyproject.toml', 'requirements.txt', 'requirements-dev.txt',
    'uv.lock', 'poetry.lock', 'Pipfile', 'Pipfile.lock', 'Cargo.toml', 'Cargo.lock', 'go.mod', 'go.sum', '.worktree.json',
    '.pnpmfile.cjs', 'bun.lock', 'bun.lockb', '.nvmrc', '.node-version', '.python-version'])

  static isInput(path: string): boolean {
    const leaf = path.replace(/\\/g, '/').split('/').at(-1) ?? ''
    return SetupInputs.names.has(leaf) || /^requirements-.+\.txt$/.test(leaf)
  }

  /** Notice naming changed dependency inputs and the install command for the main copy (WS-UPD-17). */
  static installNoticeOf(paths: readonly string[]): string | null {
    const inputs = [...new Set(paths
      .map((path) => path.replace(/\\/g, '/').replace(/^\/+/, ''))
      .filter((path) => path.length > 0 && SetupInputs.isInput(path)))]
      .sort((a, b) => a.localeCompare(b))
    if (inputs.length === 0) return null
    const leaves = new Set(inputs.map((path) => path.split('/').at(-1)!))
    let command: string
    if (leaves.has('pnpm-lock.yaml') || leaves.has('pnpm-workspace.yaml')) command = 'pnpm install'
    else if (leaves.has('yarn.lock')) command = 'yarn install'
    else if (leaves.has('bun.lock') || leaves.has('bun.lockb')) command = 'bun install'
    else if (leaves.has('package-lock.json') || leaves.has('npm-shrinkwrap.json') || leaves.has('package.json')) command = 'npm install'
    else if (leaves.has('uv.lock')) command = 'uv sync'
    else if (leaves.has('poetry.lock')) command = 'poetry install'
    else if (leaves.has('pyproject.toml') || [...leaves].some((name) => /^requirements.*\.txt$/.test(name))) command = 'pip install'
    else if (leaves.has('Cargo.toml') || leaves.has('Cargo.lock')) command = 'cargo fetch'
    else if (leaves.has('go.mod') || leaves.has('go.sum')) command = 'go mod download'
    else command = 'install dependencies'
    return `Dependency inputs changed: ${inputs.join(', ')} (run ${command} in the main copy)`
  }

  /** `hashes`: each input's content hash, so a later read can name only the inputs that changed. */
  static of(nodes: readonly { path: string; content: string }[]): { digest: string; paths: string[]; hashes: Record<string, string> } {
    const inputs = nodes.filter((node) => node.content !== '' && SetupInputs.isInput(node.path))
      .map(({ path, content }) => [path, content]).sort(([a], [b]) => a.localeCompare(b))
    return { digest: createHash('sha256').update(JSON.stringify(inputs)).digest('hex'), paths: inputs.map(([path]) => path),
      hashes: Object.fromEntries(inputs) }
  }

  /**
   * The inputs that differ from an earlier read, a removed one too; every input when the earlier read
   * kept no hashes (a record from before they were kept), so nothing changed goes unnamed.
   */
  static changed(current: { paths: readonly string[]; hashes: Readonly<Record<string, string>> }, previous: Readonly<Record<string, string>> | undefined): string[] {
    if (previous === undefined) return [...current.paths]
    return [...new Set([...current.paths, ...Object.keys(previous)])].filter((path) => current.hashes[path] !== previous[path]).sort((a, b) => a.localeCompare(b))
  }

  static commands(steps: readonly { scriptId?: string; name: string; commands: readonly { command: string; cwd: string }[] }[]): string | undefined {
    const setup = steps.filter((step) => step.scriptId !== 'svn' && step.scriptId !== 'checks')
      .map(({ name, commands }) => ({ name, commands }))
    return setup.length === 0 ? undefined : createHash('sha256').update(JSON.stringify(setup)).digest('hex')
  }
}
