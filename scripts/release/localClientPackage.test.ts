import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, test } from 'vitest'
import { setTimeout } from 'node:timers/promises'

import { LocalClientPackage } from './localClientPackage.js'
import { LocalPackageInputs } from './localPackageInputs.js'

class FixturePackage extends LocalClientPackage {
  builds = 0
  onBuild: (snapshot: string, release: string) => Promise<void>

  constructor(root: string) {
    super(root)
    this.onBuild = async () => {}
  }

  protected override async packageSnapshot(snapshot: string, release: string): Promise<void> {
    this.builds++
    await this.onBuild(snapshot, release)
    for (const path of ['Jamat.exe', 'resources/app.asar', 'resources/host/start.cjs', 'resources/codex/start.cjs', 'resources/mcp/start.cjs', 'resources/gateway/start.cjs',
      'resources/remarkable-sidecar/manifest.json', 'resources/cli/jamat-v3.cjs',
      ...['start', 'fileDiffWorker', 'tokenUsageWorker', 'svnAssemblyWorker', 'sessionUncommittedWorker'].map(name => 'resources/orchestrator/' + name + '.cjs'),
      ...['claude', 'codex', 'antigravity'].flatMap(agent => ['appjamat-v3', 'mdext-renderer', 'session-automation-groups']
        .map(skill => `resources/skills/${agent}/${skill}/SKILL.md`)),
      ...['node.exe', 'launcher.cjs', 'install-launcher.ps1', 'package.json', 'README.md',
        'LICENSE', 'NODE-LICENSE.txt', 'WS-LICENSE.txt'].map(name => `resources/launcher/${name}`)])
      write(join(release, 'win-unpacked', path), `build-${this.builds}`)
  }
}

function write(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text)
}

function fixture(): string {
  const root = mkdtempSync(join(tmpdir(), 'jamat local package '))
  for (const path of ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'tsconfig.json',
    'LICENSE', 'app-client-ui/app/app.ts', 'app-client-ui/preload/index.ts',
    'app-client-ui/renderer/index.html', 'app-client-ui/shared/types.ts',
    'app-client-ui/buildResources/icon.ico', 'app-client-ui/start.ts',
    'app-client-ui/package.json', 'app-client-ui/pnpm-lock.yaml',
    'app-client-ui/pnpm-workspace.yaml', 'app-client-ui/electron.vite.config.ts',
    'app-client-ui/tsconfig.json', 'app-client-ui/tsconfig.node.json',
    'app-client-ui/tsconfig.web.json', 'app-host/start.ts', 'app-host/pnpm-lock.yaml',
    'app-launcher/start.ts', 'app-launcher/app/app.ts', 'app-launcher/package.json',
    'app-launcher/README.md', 'app-codex/start.ts', 'app-codex/app/app.ts', 'app-codex/package.json',
    'app-mcp/start.ts', 'app-mcp/app/app.ts', 'app-mcp/package.json',
    'app-gateway/start.ts', 'app-orchestrator/app/appHub.ts', 'app-orchestrator/package.json',
    'app-orchestrator/pnpm-lock.yaml', 'app-client-ui/scripts/gatewayBuildPlugin.ts',
    'app-client-ui/scripts/restartPredecessor.ts', 'app-client-ui/scripts/devRestartQuiet.ts',
    'lib-orchestrator/index.ts', 'lib-orchestrator/pnpm-lock.yaml',
    'mdext-renderer/renderer/index.ts', 'mdext-renderer/USAGE.md', 'mdext-renderer/reference.md',
    'mdext-renderer/svg-style.md', 'mdext-renderer/validate.mjs', 'mdext-renderer/examples/example.md',
    'skills/codex/session-automation-groups/SKILL.md', 'app-client-cli/start.ts', 'configs/remarkable-sidecar/package-lock.json',
    'configs/remarkable-sidecar/manifest.json',
    'scripts/release/prepare-host-bundle.ts', 'scripts/release/prepare-launcher.ts',
    'scripts/release/start-packaged-client.ts', 'scripts/dev/validate-mdext.ts', 'scripts/smoke/finishUiScenario.ts', 'scripts/setup/prepare-remarkable-sidecar.ts',
    'scripts/setup/remarkable-sidecar-bootstrap.ts', 'scripts/setup/install-launcher.ps1'])
    write(join(root, path), path)
  for (const directory of ['', 'app-client-ui', 'app-host', 'app-orchestrator', 'lib-orchestrator'])
    write(join(root, directory, 'node_modules', 'sentinel'), 'installed dependency')
  write(join(root, 'app-client-ui', 'out', 'main', 'start.js'), 'live client')
  write(join(root, 'out', 'host-bundle', 'current', 'start.cjs'), 'live host')
  return root
}

function dispose(root: string): void {
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
}

test('content hashes detect backdated edits, additions, deletions and dependency locks', () => {
  const root = fixture()
  try {
    const initial = LocalPackageInputs.read(root).hash
    const input = join(root, 'app-client-ui', 'app', 'app.ts')
    writeFileSync(input, 'edited source')
    utimesSync(input, 1, 1)
    expect(LocalPackageInputs.read(root).hash).not.toBe(initial)
    writeFileSync(input, 'app-client-ui/app/app.ts')
    expect(LocalPackageInputs.read(root).hash).toBe(initial)
    const added = join(root, 'lib-orchestrator', 'added.ts')
    write(added, 'new module')
    const withAdded = LocalPackageInputs.read(root).hash
    expect(withAdded).not.toBe(initial)
    rmSync(added)
    expect(LocalPackageInputs.read(root).hash).toBe(initial)
    for (const path of ['pnpm-lock.yaml', 'app-client-ui/pnpm-lock.yaml',
      'app-host/pnpm-lock.yaml', 'app-orchestrator/pnpm-lock.yaml', 'lib-orchestrator/pnpm-lock.yaml',
      'configs/remarkable-sidecar/package-lock.json']) {
      write(join(root, path), 'changed lock')
      expect(LocalPackageInputs.read(root).hash, path).not.toBe(initial)
      write(join(root, path), path)
    }
    write(join(root, 'app-client-ui/app/app.test.ts'), 'test only')
    write(join(root, 'app-host/out/generated.js'), 'generated')
    write(join(root, 'app-client-ui/dist/local-releases/old/Jamat.exe'), 'older artifact')
    expect(LocalPackageInputs.read(root).hash).toBe(initial)
  } finally { dispose(root) }
})

test('launcher source, runtime recipe, setup and documentation invalidate captured inputs', () => {
  const root = fixture()
  try {
    const initial = LocalPackageInputs.read(root).hash
    for (const path of ['app-launcher/start.ts', 'app-launcher/app/app.ts', 'app-launcher/package.json',
      'app-launcher/README.md', 'scripts/setup/install-launcher.ps1',
      'scripts/release/prepare-launcher.ts', 'scripts/release/start-packaged-client.ts',
      'configs/remarkable-sidecar/manifest.json', 'scripts/setup/remarkable-sidecar-bootstrap.ts']) {
      write(join(root, path), 'changed launcher input')
      expect(LocalPackageInputs.read(root).hash, path).not.toBe(initial)
      write(join(root, path), path)
      expect(LocalPackageInputs.read(root).hash, path).toBe(initial)
    }
    write(join(root, 'app-launcher/app/app.test.ts'), 'test only')
    expect(LocalPackageInputs.read(root).hash).toBe(initial)
  } finally { dispose(root) }
})

test('in-process orchestration source and dependencies participate in the client build identity', () => {
  const root = fixture()
  try {
    const initial = LocalPackageInputs.read(root).hash
    for (const path of ['app-orchestrator/app/appHub.ts', 'app-orchestrator/package.json', 'app-orchestrator/pnpm-lock.yaml']) {
      write(join(root, path), 'changed orchestration input')
      expect(LocalPackageInputs.read(root).hash, path).not.toBe(initial)
      write(join(root, path), path)
      expect(LocalPackageInputs.read(root).hash, path).toBe(initial)
    }
    write(join(root, 'app-orchestrator/app/appHub.test.ts'), 'test only')
    expect(LocalPackageInputs.read(root).hash).toBe(initial)
  } finally { dispose(root) }
})

test('builds from captured bytes and keeps live output and successful releases unchanged', async () => {
  const root = fixture()
  try {
    const builder = new FixturePackage(root)
    builder.onBuild = async (snapshot) => {
      expect(readFileSync(join(snapshot, 'app-client-ui/app/app.ts'), 'utf8')).toBe(readFileSync(join(root, 'app-client-ui/app/app.ts'), 'utf8'))
      expect(readFileSync(join(snapshot, 'scripts/setup/install-launcher.ps1'), 'utf8')).toBe(readFileSync(join(root, 'scripts/setup/install-launcher.ps1'), 'utf8'))
      expect(readFileSync(join(snapshot, 'app-launcher/start.ts'), 'utf8')).toBe(readFileSync(join(root, 'app-launcher/start.ts'), 'utf8'))
      expect(readFileSync(join(snapshot, 'app-orchestrator/app/appHub.ts'), 'utf8')).toBe(readFileSync(join(root, 'app-orchestrator/app/appHub.ts'), 'utf8'))
      expect(readFileSync(join(snapshot, 'app-orchestrator/node_modules/sentinel'), 'utf8')).toBe('installed dependency')
      write(join(snapshot, 'app-client-ui/out/main/start.js'), 'new client')
      write(join(snapshot, 'out/host-bundle/current/start.cjs'), 'new host')
    }
    const first = await builder.ensure()
    expect(await builder.ensure()).toStrictEqual(first)
    expect(builder.builds).toBe(1)
    write(join(root, 'app-client-ui/app/app.ts'), 'new source')
    const second = await builder.ensure()
    expect(second.executablePath).not.toBe(first.executablePath)
    expect(readFileSync(first.executablePath, 'utf8')).toBe('build-1')
    expect(readFileSync(second.executablePath, 'utf8')).toBe('build-2')
    expect(readFileSync(join(root, 'app-client-ui/out/main/start.js'), 'utf8')).toBe('live client')
    expect(readFileSync(join(root, 'out/host-bundle/current/start.cjs'), 'utf8')).toBe('live host')
    for (const directory of ['', 'app-client-ui', 'app-host', 'app-orchestrator', 'lib-orchestrator'])
      expect(readFileSync(join(root, directory, 'node_modules/sentinel'), 'utf8')).toBe('installed dependency')
    expect(readdirSync(join(root, 'out')).filter((name) => name.startsWith('.pkg-'))).toStrictEqual([])
  } finally { dispose(root) }
})

test('a failed build preserves the previous manifest and artifact and reports failure', async () => {
  const root = fixture()
  try {
    const builder = new FixturePackage(root)
    const first = await builder.ensure()
    const currentFile = join(root, 'app-client-ui/dist/local-releases/current.json')
    const current = readFileSync(currentFile, 'utf8')
    write(join(root, 'app-client-ui/start.ts'), 'changed')
    builder.onBuild = async () => { throw new Error('compiler failed') }
    await expect(builder.ensure()).rejects.toThrow(/compiler failed/)
    expect(readFileSync(currentFile, 'utf8')).toBe(current)
    expect(readFileSync(first.executablePath, 'utf8')).toBe('build-1')
    expect(existsSync(join(root, 'app-client-ui/dist/local-releases/build.lock'))).toBe(false)
    expect(readdirSync(join(root, 'out')).filter((name) => name.startsWith('.pkg-'))).toStrictEqual([])
  } finally { dispose(root) }
})

test('an edit during a build cannot publish a stale snapshot as current', async () => {
  const root = fixture()
  try {
    const builder = new FixturePackage(root)
    const first = await builder.ensure()
    write(join(root, 'app-client-ui/start.ts'), 'before build')
    builder.onBuild = async (snapshot) => {
      write(join(root, 'app-client-ui/start.ts'), 'during build')
      expect(readFileSync(join(snapshot, 'app-client-ui/start.ts'), 'utf8')).toBe('before build')
    }
    await expect(builder.ensure()).rejects.toThrow(/inputs changed during the build/)
    expect(JSON.parse(readFileSync(join(root, 'app-client-ui/dist/local-releases/current.json'), 'utf8'))).toStrictEqual(first)
    builder.onBuild = async () => {}
    const current = await builder.ensure()
    expect(current.inputHash).toBe(LocalPackageInputs.read(root).hash)
  } finally { dispose(root) }
})

test('concurrent callers share the filesystem lock and only build once', async () => {
  const root = fixture()
  try {
    const first = new FixturePackage(root)
    const second = new FixturePackage(root)
    first.onBuild = async () => { await setTimeout(350) }
    const [left, right] = await Promise.all([first.ensure(), second.ensure()])
    expect(left).toStrictEqual(right)
    expect(first.builds + second.builds).toBe(1)
    expect(existsSync(join(root, 'app-client-ui/dist/local-releases/build.lock'))).toBe(false)
  } finally { dispose(root) }
})

test('missing packaged resources trigger a new immutable release', async () => {
  const root = fixture()
  try {
    const builder = new FixturePackage(root)
    const first = await builder.ensure()
    rmSync(join(dirname(first.executablePath), 'resources/host/start.cjs'))
    const second = await builder.ensure()
    expect(second.executablePath).not.toBe(first.executablePath)
    expect(builder.builds).toBe(2)
    rmSync(join(dirname(second.executablePath), 'resources/codex/start.cjs'))
    const third = await builder.ensure()
    expect(third.executablePath).not.toBe(second.executablePath)
    expect(builder.builds).toBe(3)
    rmSync(join(dirname(third.executablePath), 'resources/gateway/start.cjs'))
    const fourth = await builder.ensure()
    expect(fourth.executablePath).not.toBe(third.executablePath)
    expect(builder.builds).toBe(4)
  } finally { dispose(root) }
})

test('every missing launcher resource forces a new immutable release', async () => {
  const root = fixture()
  try {
    const builder = new FixturePackage(root)
    let current = await builder.ensure()
    for (const name of ['node.exe', 'launcher.cjs', 'install-launcher.ps1', 'package.json',
      'README.md', 'LICENSE', 'NODE-LICENSE.txt', 'WS-LICENSE.txt']) {
      rmSync(join(dirname(current.executablePath), 'resources/launcher', name))
      const next = await builder.ensure()
      expect(next.executablePath, name).not.toBe(current.executablePath)
      expect(existsSync(join(dirname(next.executablePath), 'resources/launcher', name)), name).toBe(true)
      current = next
    }
    expect(builder.builds).toBe(9)
  } finally { dispose(root) }
})

test('every orchestration utility and worker artifact is required for package reuse', async () => {
  const root = fixture()
  try {
    const builder = new FixturePackage(root)
    let current = await builder.ensure()
    for (const name of ['start', 'fileDiffWorker', 'tokenUsageWorker', 'svnAssemblyWorker', 'sessionUncommittedWorker']) {
      rmSync(join(dirname(current.executablePath), 'resources/orchestrator', name + '.cjs'))
      const next = await builder.ensure()
      expect(next.executablePath).not.toBe(current.executablePath)
      expect(existsSync(join(dirname(next.executablePath), 'resources/orchestrator', name + '.cjs'))).toBe(true)
      current = next
    }
    expect(builder.builds).toBe(6)
  } finally { dispose(root) }
})
