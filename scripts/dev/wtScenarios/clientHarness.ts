import { spawn, type ChildProcess } from 'node:child_process'
import { access, mkdir, readFile, writeFile } from 'node:fs/promises'
import { delimiter, join, resolve } from 'node:path'

import { TerminalDescendants, type TerminalDescendant } from '../../../app-host/app/terminal/terminalDescendants.js'
import { CommandInvoker } from '../../../lib-orchestrator/shared/commandInvoker.js'
import { AgentSettings, type AgentSettingsValue } from '../../../lib-orchestrator/clientApi/agentSettings.js'
import { ConfigIdentityStore } from '../../../lib-orchestrator/shared/configIdentityStore.js'
import { RemoteUiScenarios, WorkspaceCdp } from '../../smoke/remoteUiScenarios.js'
import { StateSeed, type StateSeedSource } from './stateSeed.js'

export interface WtClientLaunchOptions {
  readonly root: string
  readonly label?: string
  readonly seed?: StateSeedSource
  readonly setupTrustFile?: string
  readonly env?: Record<string, string | undefined>
  readonly prependedPath?: string
  readonly pairWith?: WtClientHarness
  readonly reuseSeeded?: Awaited<ReturnType<typeof RemoteUiScenarios.seed>>
  /** The `agents` config section of the seeded client, e.g. yolo for a real agent that must not stop at a trust prompt. */
  readonly agents?: AgentSettingsValue
}

interface OwnedProcess {
  readonly pid: number
  readonly startedAt: number | null
}

/**
 * Fixture `FU`: launches an isolated hidden AppClientUI with private Host, profile and `JAMAT_V3_*` directories,
 * driven over CDP without OS input and cleaned up by PID and birth time (U16, D5).
 */
export class WtClientHarness {
  readonly root: string
  readonly repoRoot: string
  readonly mainCopyRoot: string
  readonly configDir: string
  readonly stateRoot: string
  readonly configIdentity: string
  readonly hostFile: string
  readonly debugPort: number
  readonly cdp: WorkspaceCdp
  readonly seeded: Awaited<ReturnType<typeof RemoteUiScenarios.seed>>
  private readonly child: ChildProcess
  private readonly owned: OwnedProcess[] = []
  private readonly previousEnv: { localState?: string; hostState?: string }
  private closed = false

  private constructor(args: {
    root: string
    repoRoot: string
    mainCopyRoot: string
    seeded: Awaited<ReturnType<typeof RemoteUiScenarios.seed>>
    configIdentity: string
    cdp: WorkspaceCdp
    child: ChildProcess
    previousEnv: { localState?: string; hostState?: string }
  }) {
    this.root = args.root
    this.repoRoot = args.repoRoot
    this.mainCopyRoot = args.mainCopyRoot
    this.seeded = args.seeded
    this.configDir = args.seeded.configDir
    this.stateRoot = args.seeded.stateRoot
    this.configIdentity = args.configIdentity
    this.hostFile = args.seeded.hostFile
    this.debugPort = args.seeded.debugPort
    this.cdp = args.cdp
    this.child = args.child
    this.previousEnv = args.previousEnv
  }

  static resolveMainCopy(repoRoot: string): string {
    const normalized = repoRoot.replaceAll('\\', '/')
    const marker = '/.worktrees/'
    const idx = normalized.indexOf(marker)
    return idx === -1 ? repoRoot : resolve(normalized.slice(0, idx))
  }

  static async launch(options: WtClientLaunchOptions): Promise<WtClientHarness> {
    if (options.seed !== undefined) await StateSeed.validate(options.seed)

    const repoRoot = resolve(import.meta.dirname, '..', '..', '..')
    const mainCopyRoot = WtClientHarness.resolveMainCopy(repoRoot)
    const electron = join(repoRoot, 'app-client-ui', 'node_modules', 'electron', 'dist', 'electron.exe')
    await access(electron).catch(() => { throw new Error(`Electron is not installed in app-client-ui: ${electron}`) })

    const label = options.label ?? 'client'
    const previousEnv = {
      localState: process.env.JAMAT_V3_LOCAL_STATE_DIR,
      hostState: process.env.JAMAT_V3_HOST_STATE_DIR,
    }
    const seeded = options.reuseSeeded ?? await RemoteUiScenarios.seed(options.root, label)
    if (options.pairWith !== undefined && options.reuseSeeded === undefined) RemoteUiScenarios.pair(options.pairWith.seeded, seeded)
    const { configIdentity } = ConfigIdentityStore.loadOrCreate(seeded.configDir, 'development')

    if (options.agents !== undefined) {
      const saved = seeded.config.saveSection({ key: 'agents', coerce: (value, report) => AgentSettings.coerce(value, report),
        validate: (value) => AgentSettings.isValid(value) ? null : 'invalid agents section' }, options.agents)
      if (!saved.ok) throw new Error(`Could not seed the agents section: ${JSON.stringify(saved)}`)
    }
    if (options.seed !== undefined)
      await StateSeed.install(options.seed, seeded.stateRoot, configIdentity, 'development')
    if (options.setupTrustFile !== undefined)
      await StateSeed.installSetupTrust(options.setupTrustFile, seeded.stateRoot, configIdentity, 'development')

    const launcherDir = join(options.root, `${label}-electron`)
    await mkdir(launcherDir, { recursive: true })
    const entry = join(launcherDir, 'hidden-client.cjs')
    const { name, version } = JSON.parse(await readFile(join(repoRoot, 'app-client-ui', 'package.json'), 'utf8')) as { name: string; version: string }
    await writeFile(join(launcherDir, 'package.json'), JSON.stringify({ name, version, main: 'hidden-client.cjs' }), 'utf8')
    await writeFile(entry, [
      "process.on('uncaughtException', error => { console.error(error); process.exit(1) })",
      "const electron = require('electron')",
      "const Module = require('node:module')",
      'const BrowserWindow = electron.BrowserWindow',
      'class HiddenWindow extends BrowserWindow {',
      '  constructor(opts) { super({ ...opts, show: false, focusable: false, webPreferences: { ...opts.webPreferences, backgroundThrottling: false } }) }',
      '  show() {}',
      '  showInactive() {}',
      '  focus() {}',
      '  restore() {}',
      '  maximize() {}',
      '}',
      "const isolatedElectron = Object.create(electron, { BrowserWindow: { value: HiddenWindow } })",
      'const load = Module._load',
      "Module._load = function(id, ...args) { return id === 'electron' ? isolatedElectron : load.call(this, id, ...args) }",
      'electron.Notification.prototype.show = () => {}',
      `electron.app.setAppPath(${JSON.stringify(join(repoRoot, 'app-client-ui'))})`,
      `require(${JSON.stringify(join(repoRoot, 'app-client-ui', 'out', 'main', 'start.js'))})`,
    ].join('\n'), 'utf8')

    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      JAMAT_V3_LOCAL_STATE_DIR: seeded.stateRoot,
      JAMAT_V3_HOST_STATE_DIR: join(seeded.stateRoot, 'host'),
      JAMAT_V3_CONFIG_DIR: seeded.configDir,
      JAMAT_V3_RUNTIME_CHANNEL: 'development',
      JAMAT_V3_SKIP_SKILL_LINKS: '1',
      CLAUDE_CONFIG_DIR: seeded.configDir,
      CODEX_HOME: seeded.configDir,
      JAMAT_V3_GEMINI_DIR: join(seeded.configDir, '.gemini'),
      ...options.env,
    }
    delete childEnv.ELECTRON_RUN_AS_NODE
    if (options.prependedPath !== undefined) {
      const pathKey = Object.keys(childEnv).find((key) => key.toLowerCase() === 'path') ?? 'PATH'
      childEnv[pathKey] = `${options.prependedPath}${delimiter}${childEnv[pathKey] ?? ''}`
    }

    const child = spawn(electron, [launcherDir, `--remote-debugging-port=${seeded.debugPort}`, '--remote-debugging-address=127.0.0.1'], {
      env: childEnv,
      windowsHide: true,
    })
    await new Promise<void>((res, rej) => { child.once('spawn', res); child.once('error', rej) })

    const electronBirth = child.pid === undefined ? null : await WtClientHarness.birthTimeOf(child.pid)
    let cdp: WorkspaceCdp
    try {
      cdp = await WorkspaceCdp.connect(seeded.debugPort)
    } catch (error) {
      if (child.pid !== undefined) await WtClientHarness.stopByIdentity([{ pid: child.pid, startedAt: electronBirth }])
      throw error
    }

    const harness = new WtClientHarness({
      root: options.root,
      repoRoot,
      mainCopyRoot,
      seeded,
      configIdentity,
      cdp,
      child,
      previousEnv,
    })
    if (child.pid !== undefined) harness.owned.push({ pid: child.pid, startedAt: electronBirth })

    await RemoteUiScenarios.until(async () => {
      const answer = await cdp.bridge<{ ok?: boolean; value?: { host?: { presence?: string } } }>(`window.appClient.control.call('sessions.list', {})`).catch(() => null)
      return answer?.value?.host?.presence === 'running'
    }, 'Private fixture Host ready', 60_000)

    const hostDescriptor = await readFile(seeded.hostFile, 'utf8').then((raw) => JSON.parse(raw) as { pid?: number }).catch(() => null)
    if (typeof hostDescriptor?.pid === 'number') {
      const hostBirth = await WtClientHarness.birthTimeOf(hostDescriptor.pid)
      harness.owned.push({ pid: hostDescriptor.pid, startedAt: hostBirth })
    }
    return harness
  }

  async trackPid(pid: number): Promise<void> {
    const startedAt = await WtClientHarness.birthTimeOf(pid)
    this.owned.push({ pid, startedAt })
  }

  async capture(testId: string, suffix?: string): Promise<string> {
    const dir = join(this.mainCopyRoot, '.aidocs', 'screenshots')
    await mkdir(dir, { recursive: true })
    const fileName = suffix === undefined ? `wt-${testId}-1440x900.png` : `wt-${testId}-${suffix}-1440x900.png`
    const target = join(dir, fileName)
    await this.cdp.capture(target)
    return target
  }

  async cli<T = unknown>(args: readonly string[]): Promise<T> {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      JAMAT_V3_LOCAL_STATE_DIR: this.stateRoot,
      JAMAT_V3_HOST_STATE_DIR: join(this.stateRoot, 'host'),
      JAMAT_V3_CONFIG_DIR: this.configDir,
      JAMAT_V3_RUNTIME_CHANNEL: 'development',
    }
    const result = await new CommandInvoker().run({
      command: process.execPath,
      cwd: this.repoRoot,
      args: ['--import', 'tsx', join(this.repoRoot, 'app-client-cli', 'start.ts'), ...args, '--config-dir', this.configDir, '--channel', 'development'],
      env,
      timeoutMs: 60_000,
    })
    if (result.failure !== null || result.code !== 0)
      throw new Error(`CLI ${args.join(' ')} failed (${result.code}): ${result.stderr || result.stdout}`)
    return JSON.parse(result.stdout) as T
  }

  async close(options?: { keepHost?: boolean }): Promise<void> {
    if (this.closed) return
    this.closed = true
    const keepHost = options?.keepHost === true
    let hostPid: number | null = null
    try {
      const descriptor = await readFile(this.hostFile, 'utf8').then((raw) => JSON.parse(raw) as { hostInstanceId?: string; pid?: number }).catch(() => null)
      hostPid = typeof descriptor?.pid === 'number' ? descriptor.pid : null
      if (!keepHost && descriptor?.hostInstanceId !== undefined) {
        const status = await this.cdp.bridge<{ ok?: boolean; value?: { presence?: string; descriptor?: { hostInstanceId?: string } } }>(`window.appClient.control.call('host.status', {})`).catch(() => null)
        if (status?.value?.presence === 'running' && status.value.descriptor?.hostInstanceId === descriptor.hostInstanceId)
          await this.cdp.bridge(`window.appClient.control.call('host.stop', { expectedHostInstanceId: ${JSON.stringify(descriptor.hostInstanceId)} })`).catch(() => undefined)
      }
      if (!keepHost && hostPid !== null && !this.owned.some((entry) => entry.pid === hostPid)) {
        const born = await WtClientHarness.birthTimeOf(hostPid)
        this.owned.push({ pid: hostPid, startedAt: born })
      }
    } finally {
      this.cdp.close()
      const protectedPids = new Set<number>()
      if (keepHost && hostPid !== null) {
        protectedPids.add(hostPid)
        const hostProc = this.owned.find((entry) => entry.pid === hostPid)
        const hostBirth = hostProc?.startedAt ?? await WtClientHarness.birthTimeOf(hostPid)
        if (hostBirth !== null) {
          const hostChildren = await TerminalDescendants.capture(hostPid, hostBirth).catch(() => [])
          for (const child of hostChildren) protectedPids.add(child.pid)
        }
      }
      const descendants: TerminalDescendant[] = []
      for (const proc of this.owned) {
        if (proc.startedAt === null) continue
        if (protectedPids.has(proc.pid)) continue
        const children = await TerminalDescendants.capture(proc.pid, proc.startedAt).catch(() => [])
        for (const child of children)
          if (!protectedPids.has(child.pid)) descendants.push(child)
        descendants.push({ pid: proc.pid, startedAt: proc.startedAt })
      }
      await WtClientHarness.stopByIdentity(descendants)
      if (this.child.exitCode === null && this.child.signalCode === null) {
        this.child.kill()
        await RemoteUiScenarios.until(async () => this.child.exitCode !== null || this.child.signalCode !== null, 'Client stopped', 10_000).catch(() => undefined)
      }
      if (this.previousEnv.localState === undefined) delete process.env.JAMAT_V3_LOCAL_STATE_DIR
      else process.env.JAMAT_V3_LOCAL_STATE_DIR = this.previousEnv.localState
      if (this.previousEnv.hostState === undefined) delete process.env.JAMAT_V3_HOST_STATE_DIR
      else process.env.JAMAT_V3_HOST_STATE_DIR = this.previousEnv.hostState
    }
  }

  private static async birthTimeOf(pid: number): Promise<number | null> {
    if (process.platform !== 'win32' || pid <= 0) return null
    const result = await new CommandInvoker().run({
      command: 'powershell.exe',
      cwd: process.cwd(),
      args: ['-NoProfile', '-NonInteractive', '-Command',
        `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}"; if ($null -ne $p) { ([DateTimeOffset]$p.CreationDate).ToUnixTimeMilliseconds() }`],
      env: process.env,
      timeoutMs: 10_000,
    })
    if (result.failure !== null || result.code !== 0) return null
    const parsed = Number(result.stdout.trim())
    return Number.isSafeInteger(parsed) ? parsed : null
  }

  private static async stopByIdentity(targets: readonly OwnedProcess[]): Promise<void> {
    const valid: TerminalDescendant[] = []
    const seen = new Set<number>()
    for (const item of targets) {
      if (item.startedAt === null || seen.has(item.pid)) continue
      seen.add(item.pid)
      valid.push({ pid: item.pid, startedAt: item.startedAt })
    }
    if (valid.length === 0) return
    await TerminalDescendants.stop(valid).catch(() => undefined)
  }
}
