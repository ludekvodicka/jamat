/**
 * An isolated Jamat instance with a visible window for trying Finish wait policies (Proposal 1 A / 4 A / 5 A / 6 A):
 *   - default (`--mode wait`): project declares a check (`node check.cjs`) that fails, so Finish waits on
 *     `checks-failed` where Fix with helper runs the check and fixes the failure.
 *   - `--mode policy`: worktree edits `.worktree.json` checks alongside `browser-extension/package.json`, so
 *     Finish keeps the environment wait (`Confirm checks policy…`); `--repeat` presses Read inputs again.
 *   - `--mode review`: no install and no checks, only `browser-extension/package.json` changed — shows the new
 *     Proposal 1 A outcome where Finish goes straight to review naming the unverified dependency input.
 *
 * The worktree session (`020 - i11`) is a child of a live session (`064 - parent`), so the live-children
 * question can be tried on 064 too. Both run a stand-in Claude by default (no login, no quota).
 *
 *   pnpm dev:demo-finish-wait start [--root <dir>] [--mode wait|policy|review] [--repeat] [--agent antigravity]
 *   pnpm dev:demo-finish-wait stop  [--root <dir>]
 *
 * `--agent antigravity` starts the worker as a real interactive agy on the person's one agy login (Credential
 * Manager; never switched or cleared here), so Fix with helper runs as a real agy task. It uses quota.
 * `stop` stops the private Host, the window and the stand-ins this script started, then removes the root.
 * Everything lives below the root: own config, local state, Host state, agent homes and the SVN repository.
 * It needs `app-client-ui/out` of this checkout (`pnpm -C app-client-ui run build`) and never touches the
 * person's own instance.
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { TerminalDescendants, type TerminalDescendant } from '../../app-host/app/terminal/terminalDescendants.js'
import { CommandInvoker } from '../../lib-orchestrator/shared/commandInvoker.js'
import { RemoteUiScenarios, WorkspaceCdp } from '../smoke/remoteUiScenarios.js'

interface DemoState {
  root: string
  electronPid: number
  electronStartedAt?: number
  hostFile: string
  debugPort: number
  configDir: string
  owner: string
  parentId: string
  childId: string
}

export interface DemoProcess {
  pid: number
  parent: number
  name: string
  commandLine: string
  startedAt: number
}

export interface DemoStopDependencies {
  snapshot(): Promise<DemoProcess[]>
  stopPids(targets: readonly TerminalDescendant[]): Promise<void>
  delay(milliseconds: number): Promise<void>
}

export class DemoFinishWait {
  static readonly repoConst = join(import.meta.dirname, '..', '..')
  private static readonly stopPassLimitConst = 5
  private static readonly stopRetryDelayMsConst = 250

  static defaultRoot(): string {
    return resolve(join(tmpdir(), 'jamat-demo-finish-wait'))
  }

  static stopCommand(root: string, defaultRoot = DemoFinishWait.defaultRoot()): string {
    return DemoFinishWait.normalizePath(root) === DemoFinishWait.normalizePath(defaultRoot)
      ? 'pnpm dev:demo-finish-wait stop'
      : `pnpm dev:demo-finish-wait stop --root "${root}"`
  }

  static readyMessage(root: string, defaultRoot = DemoFinishWait.defaultRoot()): string {
    const stop = DemoFinishWait.stopCommand(root, defaultRoot)
    return [
      `Demo ready. It keeps running until you run: ${stop}`,
      'While it runs, its processes hold this checkout and a worktree Finish cannot remove the worktree.',
    ].join('\n')
  }

  static startRefusalMessage(root: string, running: readonly DemoProcess[], defaultRoot = DemoFinishWait.defaultRoot()): string {
    const stop = DemoFinishWait.stopCommand(root, defaultRoot)
    if (running.length === 0) return `A demo already runs in ${root}. Run: ${stop}`
    const summary = running.map((item) => `PID ${item.pid} (${item.name})`).join(', ')
    return `Processes still reference ${root}: ${summary}. Run: ${stop}`
  }

  static formatStopped(stopped: readonly DemoProcess[]): string[] {
    if (stopped.length === 0) return ['Stopped 0 demo processes.']
    const ordered = [...stopped].sort((left, right) => left.pid - right.pid || left.startedAt - right.startedAt)
    return [
      `Stopped ${ordered.length} demo ${ordered.length === 1 ? 'process' : 'processes'}:`,
      ...ordered.map((item) => `  PID ${item.pid} (${item.name}) ${item.commandLine || '(no command line)'}`),
    ]
  }

  static normalizePath(value: string): string {
    const normalized = value.replaceAll('/', '\\').toLowerCase()
    return normalized.length > 3 ? normalized.replace(/\\+$/, '') : normalized
  }

  static rootCandidates(root: string): string[] {
    const resolved = resolve(root)
    const seen = new Set<string>([DemoFinishWait.normalizePath(resolved)])
    const candidates = [resolved]
    if (existsSync(resolved))
      try {
        const real = realpathSync.native(resolved)
        const key = DemoFinishWait.normalizePath(real)
        if (!seen.has(key)) {
          seen.add(key)
          candidates.push(real)
        }
      } catch {}
    return candidates
  }

  static commandLineNamesRoot(commandLine: string, root: string): boolean {
    const needle = DemoFinishWait.normalizePath(root)
    if (needle.length === 0) return false
    const haystack = commandLine.replaceAll('/', '\\').toLowerCase()
    const isWordChar = (char: string): boolean => /[a-z0-9_.-]/.test(char)
    for (let start = 0; ;) {
      const index = haystack.indexOf(needle, start)
      if (index === -1) return false
      const before = index === 0 ? '' : haystack[index - 1]!
      const after = index + needle.length >= haystack.length ? '' : haystack[index + needle.length]!
      const beforeOk = before === '' || !isWordChar(before)
      const afterOk = after === '' || after === '\\' || !isWordChar(after)
      if (beforeOk && afterOk) return true
      start = index + 1
    }
  }

  static selectRootProcesses(
    rows: readonly DemoProcess[],
    roots: readonly string[],
    selfPid: number,
    knownOwners: readonly TerminalDescendant[] = [],
  ): DemoProcess[] {
    const byPid = new Map<number, DemoProcess>()
    for (const row of rows) byPid.set(row.pid, row)

    // Exclude our own invocation chain (shell -> pnpm -> tsx -> node -> query child) so `--root <dir>`
    // on the CLI never matches the caller itself, while leaving sibling demo processes untouched.
    const ancestors = new Set<number>([selfPid])
    let cursor = byPid.get(selfPid)
    while (cursor !== undefined) {
      const parent = byPid.get(cursor.parent)
      if (parent === undefined || ancestors.has(parent.pid) || parent.startedAt > cursor.startedAt) break
      ancestors.add(parent.pid)
      cursor = parent
    }
    const selfTree = new Map<number, DemoProcess>()
    const selfRow = byPid.get(selfPid)
    if (selfRow !== undefined) selfTree.set(selfPid, selfRow)
    for (let changed = true; changed;) {
      changed = false
      for (const row of rows)
        if (!selfTree.has(row.pid) && selfTree.has(row.parent) && row.startedAt >= selfTree.get(row.parent)!.startedAt) {
          selfTree.set(row.pid, row)
          changed = true
        }
    }
    const excluded = new Set<number>([...ancestors, ...selfTree.keys()])

    const owned = new Map<number, DemoProcess>()
    for (const row of rows) {
      if (excluded.has(row.pid)) continue
      const namesRoot = roots.some((root) => DemoFinishWait.commandLineNamesRoot(row.commandLine, root))
      const matchesKnown = knownOwners.some((owner) => owner.pid === row.pid && Math.abs(row.startedAt - owner.startedAt) <= 1)
      if (namesRoot || matchesKnown) owned.set(row.pid, row)
    }
    // Include descendants (Electron utility/GPU/renderer, conhost, real agents) whose command line may omit root.
    for (let changed = true; changed;) {
      changed = false
      for (const row of rows)
        if (!owned.has(row.pid) && !excluded.has(row.pid) && owned.has(row.parent) && row.startedAt >= owned.get(row.parent)!.startedAt) {
          owned.set(row.pid, row)
          changed = true
        }
    }
    return [...owned.values()]
  }

  static async snapshotProcesses(): Promise<DemoProcess[]> {
    if (process.platform !== 'win32') return []
    const script = '@(Get-CimInstance Win32_Process | ForEach-Object { if ($null -ne $_.CreationDate) { '
      + '[pscustomobject]@{ pid=[int]$_.ProcessId; parent=[int]$_.ParentProcessId; name=[string]$_.Name; '
      + 'commandLine=[string]$_.CommandLine; startedAt=([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() } } }) '
      + '| ConvertTo-Json -Compress'
    const result = await new CommandInvoker().run({
      command: 'powershell.exe',
      cwd: DemoFinishWait.repoConst,
      args: ['-NoProfile', '-NonInteractive', '-Command', script],
      env: process.env,
      timeoutMs: 30_000,
    })
    if (result.failure !== null || result.code !== 0)
      throw new Error(`Cannot inspect running processes: ${result.stderr.trim() || result.stdout.trim() || result.failure}`)
    const text = result.stdout.trim()
    if (text === '') return []
    const parsed: unknown = JSON.parse(text)
    const rows = (Array.isArray(parsed) ? parsed : [parsed]) as DemoProcess[]
    if (rows.some((row) => !Number.isInteger(row?.pid) || !Number.isInteger(row?.parent) || !Number.isFinite(row?.startedAt)
      || typeof row?.name !== 'string' || typeof row?.commandLine !== 'string'))
      throw new Error('Cannot parse process snapshot')
    return rows
  }

  static async stopRootProcesses(
    roots: readonly string[],
    selfPid: number,
    knownOwners: readonly TerminalDescendant[],
    initial: readonly DemoProcess[],
    dependencies: DemoStopDependencies = {
      snapshot: () => DemoFinishWait.snapshotProcesses(),
      stopPids: (targets) => TerminalDescendants.stop(targets),
      delay: (milliseconds) => new Promise((done) => setTimeout(done, milliseconds)),
    },
  ): Promise<DemoProcess[]> {
    const stopped = new Map<string, DemoProcess>()
    for (const row of initial) stopped.set(`${row.pid}:${row.startedAt}`, row)

    let remaining: DemoProcess[] = []
    let lastError: unknown = null
    for (let pass = 0; pass < DemoFinishWait.stopPassLimitConst; pass++) {
      remaining = DemoFinishWait.selectRootProcesses(await dependencies.snapshot(), roots, selfPid, knownOwners)
      for (const row of remaining) stopped.set(`${row.pid}:${row.startedAt}`, row)
      if (remaining.length === 0) return [...stopped.values()]
      // Reverse because TerminalDescendants.stop kills in reverse order; killing parents first stops Electron from respawning utilities.
      const targets = [...remaining].reverse().map(({ pid, startedAt }) => ({ pid, startedAt }))
      try {
        await dependencies.stopPids(targets)
        lastError = null
      } catch (error) {
        lastError = error
        await dependencies.delay(DemoFinishWait.stopRetryDelayMsConst)
      }
    }
    remaining = DemoFinishWait.selectRootProcesses(await dependencies.snapshot(), roots, selfPid, knownOwners)
    if (remaining.length === 0) return [...stopped.values()]
    const detail = remaining.map((item) => `PID ${item.pid} (${item.name}) ${item.commandLine}`).join('; ')
    const suffix = lastError === null ? '' : ` (last error: ${lastError instanceof Error ? lastError.message : String(lastError)})`
    throw new Error(`Demo processes still remain after stop: ${detail}${suffix}`)
  }

  static async main(argv: readonly string[]): Promise<void> {
    const [command, ...rest] = argv
    let root = DemoFinishWait.defaultRoot(), repeat = false, realAgy = false
    let mode: 'wait' | 'policy' | 'review' = 'wait'
    for (let index = 0; index < rest.length; index++) {
      if (rest[index] === '--root' && rest[index + 1] !== undefined) root = resolve(rest[++index]!)
      else if (rest[index] === '--repeat') repeat = true
      else if (rest[index] === '--mode' && (rest[index + 1] === 'wait' || rest[index + 1] === 'policy' || rest[index + 1] === 'review'))
        mode = rest[++index] as 'wait' | 'policy' | 'review'
      else if (rest[index] === '--agent' && rest[index + 1] === 'antigravity') { realAgy = true; index++ }
      else throw new Error('Usage: demo-finish-wait.ts start|stop [--root <dir>] [--mode wait|policy|review] [--repeat] [--agent antigravity]')
    }
    switch (command) {
      case 'start': await DemoFinishWait.start(root, mode, repeat, realAgy); return
      case 'stop': await DemoFinishWait.stop(root); return
      default: throw new Error('Usage: demo-finish-wait.ts start|stop [--root <dir>] [--mode wait|policy|review] [--repeat] [--agent antigravity]')
    }
  }

  private static async start(root: string, mode: 'wait' | 'policy' | 'review', repeat: boolean, realAgy: boolean): Promise<void> {
    const stateFile = join(root, 'demo.json')
    const roots = DemoFinishWait.rootCandidates(root)
    const running = DemoFinishWait.selectRootProcesses(await DemoFinishWait.snapshotProcesses(), roots, process.pid)
    if (running.length > 0 || existsSync(stateFile))
      throw new Error(DemoFinishWait.startRefusalMessage(root, running))
    const repo = DemoFinishWait.repoConst
    const electron = join(repo, 'app-client-ui/node_modules/electron/dist/electron.exe')
    const entry = join(repo, 'app-client-ui/out/main/start.js')
    if (!existsSync(electron) || !existsSync(entry)) throw new Error('Build this checkout first: pnpm -C app-client-ui run build')
    await mkdir(root, { recursive: true })
    const side = await RemoteUiScenarios.seed(root, 'demo')
    const owner = join(root, 'AiAssistant'), repository = join(root, 'repository')
    const env: NodeJS.ProcessEnv = { ...process.env, JAMAT_V3_LOCAL_STATE_DIR: side.stateRoot, JAMAT_V3_HOST_STATE_DIR: join(side.stateRoot, 'host'),
      JAMAT_V3_CONFIG_DIR: side.configDir, JAMAT_V3_RUNTIME_CHANNEL: 'development', JAMAT_V3_SKIP_SKILL_LINKS: '1',
      CLAUDE_CONFIG_DIR: side.configDir, CODEX_HOME: side.configDir, JAMAT_V3_GEMINI_DIR: join(side.configDir, '.gemini') }
    delete env.ELECTRON_RUN_AS_NODE
    for (const name of Object.keys(env)) if (name.startsWith('JAMAT_V3_SESSION') || name.startsWith('JAMAT_V3_SVN_SHIM') || name === 'JAMAT_V3_REAL_SVN') delete env[name]
    // Started from a worktree worker, PATH begins with that worker's svn shim (svn.cmd), and the demo's own
    // worktree worker then never launches: its planner takes only an svn.exe as the first hit (2026-12-14).
    const pathName = Object.keys(env).find((key) => key.toLowerCase() === 'path') ?? 'PATH'
    env[pathName] = (env[pathName] ?? '').split(delimiter).filter((directory) => directory === '' || !existsSync(join(directory, 'svn-shim.cjs'))).join(delimiter)
    const run = async (command: string, cwd: string, args: string[]): Promise<string> => {
      const result = await new CommandInvoker().run({ command, cwd, args, env, timeoutMs: 120000 })
      assert.equal(result.failure, null, JSON.stringify(result)); assert.equal(result.code, 0, result.stderr || result.stdout)
      return result.stdout
    }

    await run('svnadmin', root, ['create', repository])
    await run('svn', root, ['checkout', pathToFileURL(repository).href, owner])
    await mkdir(join(owner, 'browser-extension'))
    await writeFile(join(owner, 'README.md'), '# AiAssistant demo\n')
    await writeFile(join(owner, 'browser-extension/package.json'), `${JSON.stringify({ name: 'browser-extension', version: '1.0.0', scripts: { build: 'node build.js' } }, null, 2)}\n`)
    const seedPaths = ['README.md', 'browser-extension']
    if (mode === 'wait') {
      await writeFile(join(owner, 'check.cjs'), "const pkg = require('./browser-extension/package.json'); if (!pkg.scripts.checkOk) { console.error('Missing scripts.checkOk in browser-extension/package.json'); process.exit(1) }\n")
      await writeFile(join(owner, '.worktree.json'), `${JSON.stringify({ scripts: { after: [{ name: 'verify-pkg', commands: ['node check.cjs'] }] } }, null, 2)}\n`)
      seedPaths.push('check.cjs', '.worktree.json')
    }
    await run('svn', owner, ['add', ...seedPaths])
    await run('svn', owner, ['propset', 'svn:global-ignores', '.worktrees', '.'])
    await run('svn', owner, ['commit', '-m', 'Demo project', '--username', 'fixture'])
    await run('svn', owner, ['update'])

    // Stand-in agents: each prints Claude's idle prompt and stays, so the sessions are live and idle.
    const agents = join(root, 'agents')
    await mkdir(agents)
    const idle = JSON.parse(await readFile(join(repo, 'lib-orchestrator/sessionManager/workState/fixtures/claude-idle-prompt.json'), 'utf8'))
    await writeFile(join(agents, 'stand-in-claude.cjs'), [
      `const prompt = ${JSON.stringify(`\x1b[2J\x1b[H${idle.frame.screenTail}\n`)}`,
      'process.stdout.write(prompt)',
      'setInterval(() => process.stdout.write(prompt), 1000)',
      '',
    ].join('\n'))
    await writeFile(join(agents, 'claude.cmd'), `@"${process.execPath}" "%~dp0stand-in-claude.cjs" %*\r\n`)
    const pathKey = Object.keys(env).find((key) => key.toLowerCase() === 'path') ?? 'PATH'
    env[pathKey] = `${agents}${delimiter}${env[pathKey] ?? ''}`

    const { name, version } = JSON.parse(await readFile(join(repo, 'app-client-ui/package.json'), 'utf8'))
    await writeFile(join(root, 'package.json'), JSON.stringify({ name, version, main: 'client.cjs' }))
    await writeFile(join(root, 'client.cjs'), [
      "const electron = require('electron')",
      `electron.app.setAppPath(${JSON.stringify(join(repo, 'app-client-ui'))})`,
      `require(${JSON.stringify(entry)})`,
      '',
    ].join('\n'))
    const child = spawn(electron, [root, `--remote-debugging-port=${side.debugPort}`, '--remote-debugging-address=127.0.0.1'],
      { env, detached: true, stdio: 'ignore', windowsHide: false })
    await new Promise<void>((resolveSpawn, reject) => { child.once('spawn', resolveSpawn); child.once('error', reject) })
    child.unref()
    const spawned = (await DemoFinishWait.snapshotProcesses()).find((row) => row.pid === child.pid)
    const state: DemoState = { root, electronPid: child.pid!, electronStartedAt: spawned?.startedAt, hostFile: side.hostFile,
      debugPort: side.debugPort, configDir: side.configDir, owner, parentId: '', childId: '' }
    await writeFile(stateFile, `${JSON.stringify(state, null, 2)}\n`)

    const ui = await WorkspaceCdp.connect(side.debugPort)
    try {
      await RemoteUiScenarios.until(async () => (await ui.bridge<any>(`window.appClient.control.call('sessions.list', {})`)).value.host.presence === 'running', 'Private demo Host ready')
      const cli = async (args: string[]): Promise<any> => {
        const answer = JSON.parse(await run(process.execPath, repo, ['--import', 'tsx', join(repo, 'app-client-cli/start.ts'), ...args,
          '--config-dir', side.configDir, '--channel', 'development']))
        assert(answer.ok, JSON.stringify(answer))
        return answer.value
      }
      const worker = await cli(['sessions', 'create', '--directory', owner, '--worktree', 'pretest-script', '--worktree-tag', 'demo', '--title', '020 - i11',
        ...realAgy ? ['--agent', 'antigravity', '--mode', 'new', '--prompt', 'Reply with the single word READY and then wait. Do not run any command.']
          : ['--agent', 'claude', '--mode', 'new', '--prompt', 'Demo worker.']])
      state.childId = worker.session.sessionId
      await writeFile(stateFile, `${JSON.stringify(state, null, 2)}\n`)
      let tree = ''
      await RemoteUiScenarios.until(async () => {
        const row = (await ui.bridge<any>(`window.appClient.control.call('sessions.list', {})`)).value.sessions.find((entry: any) => entry.sessionId === state.childId)
        tree = row?.worktree?.worktreePath ?? ''
        return tree !== '' && row.life === 'live' && row.activity === 'idle'
      }, 'Demo worker live and idle in its worktree', realAgy ? 300000 : 120000)
      // 064 and the parent link come once the worker runs.
      const parent = await cli(['sessions', 'create', '--agent', 'claude', '--mode', 'new', '--directory', owner, '--title', '064 - parent', '--prompt', 'Demo parent.'])
      state.parentId = parent.session.sessionId
      await writeFile(stateFile, `${JSON.stringify(state, null, 2)}\n`)
      await cli(['sessions', 'parent', '--session-id', state.childId, '--parent-session', state.parentId, '--parent-kind', 'worktree'])
      // Edit browser-extension/package.json; in `policy` mode also change .worktree.json checks.
      await writeFile(join(tree, 'browser-extension/package.json'), `${JSON.stringify({ name: 'browser-extension', version: '1.0.0',
        scripts: { build: 'node build.js', pretest: 'node build.js' } }, null, 2)}\n`)
      if (mode === 'policy')
        await writeFile(join(tree, '.worktree.json'), `${JSON.stringify({ scripts: { after: [{ name: 'lint', commands: ['node -e "process.exit(0)"'] }] } }, null, 2)}\n`)
      const firstFinish = await run(process.execPath, repo, ['--import', 'tsx', join(repo, 'app-client-cli/start.ts'),
        'sessions', 'finish-worktree', '--session-id', state.childId, '--choice', 'commit',
        '--config-dir', side.configDir, '--channel', 'development'])
      const firstParsed = JSON.parse(firstFinish)
      if (!firstParsed.ok && firstParsed.error?.code === 'setup-agreement-required' && firstParsed.error?.agreement?.hash)
        await cli(['sessions', 'finish-worktree', '--session-id', state.childId, '--choice', 'commit', '--acknowledge-setup', firstParsed.error.agreement.hash])
      else assert(firstParsed.ok, firstFinish)
      const waitReady = async (subject: string): Promise<void> => RemoteUiScenarios.until(async () => {
        const row = (await ui.bridge<any>(`window.appClient.control.call('sessions.list', {})`)).value.sessions.find((entry: any) => entry.sessionId === state.childId)
        if (mode === 'wait') return row?.worktreeView?.wait?.kind === 'checks-failed'
        else if (mode === 'policy') return row?.actions?.sections?.some((section: any) => section.validation?.environmentInputs !== undefined) === true
        else if (mode === 'review') return row?.actions?.sections?.some((section: any) => section.validation?.unverifiedEnvironmentInputs?.includes('browser-extension/package.json')) === true
        else throw new Error(`Unknown demo mode: ${JSON.stringify(mode satisfies never)}`)
      }, subject, 120000)
      await waitReady(mode === 'wait' ? 'Finish waits on checks-failed' : mode === 'policy' ? 'Finish waits on changed check policy' : 'Finish reaches review naming changed dependency input')
      if (repeat && mode === 'policy') {
        await cli(['sessions', 'finish-worktree', '--session-id', state.childId, '--choice', 'commit', '--refresh-preparation'])
        await waitReady('The second preparation waits again')
      }
      await ui.bridge(`window.appClient.control.call('tabs.open', { session: { kind: 'sessionId', sessionId: ${JSON.stringify(state.childId)} } })`)
      await ui.bridge(`window.appClient.control.call('sessionTasks.openWorkflow', { sessionId: ${JSON.stringify(state.childId)} })`)
      const view = await cli(['sessions', 'worktree', '--session-id', state.childId])
      console.log(JSON.stringify({ root, mode, owner, worktree: tree, parent: state.parentId, worker: state.childId, view: view.title ?? view }, null, 2))
      console.log(DemoFinishWait.readyMessage(root))
    } finally { ui.close() }
  }

  private static async stop(root: string): Promise<void> {
    const stateFile = join(root, 'demo.json')
    const state: DemoState | null = await readFile(stateFile, 'utf8').then(JSON.parse).catch(() => null)
    const descriptor = state === null ? null : await readFile(state.hostFile, 'utf8').then(JSON.parse).catch(() => null)
    const knownOwners: TerminalDescendant[] = []
    if (state !== null && Number.isSafeInteger(state.electronStartedAt))
      knownOwners.push({ pid: state.electronPid, startedAt: state.electronStartedAt! })
    if (descriptor !== null && Number.isSafeInteger(descriptor.pid) && Number.isSafeInteger(descriptor.processStartedAt))
      knownOwners.push({ pid: descriptor.pid, startedAt: descriptor.processStartedAt })

    const roots = DemoFinishWait.rootCandidates(root)
    const initial = DemoFinishWait.selectRootProcesses(await DemoFinishWait.snapshotProcesses(), roots, process.pid, knownOwners)
    if (state === null && initial.length === 0) throw new Error(`No demo runs in ${root}`)

    if (state !== null && descriptor !== null && typeof descriptor.hostInstanceId === 'string'
      && initial.some((row) => row.pid === state.electronPid)) {
      try {
        const probe = await fetch(`http://127.0.0.1:${state.debugPort}/json/list`, { signal: AbortSignal.timeout(2000) })
        if (probe.ok) {
          const ui = await WorkspaceCdp.connect(state.debugPort)
          try {
            await ui.bridge(`window.appClient.control.call('host.stop', { expectedHostInstanceId: ${JSON.stringify(descriptor.hostInstanceId)} })`)
          } finally { ui.close() }
        }
      } catch (error) { console.warn(`Host stop through the window failed: ${String(error)}`) }
    }

    const stopped = await DemoFinishWait.stopRootProcesses(roots, process.pid, knownOwners, initial)
    for (const line of DemoFinishWait.formatStopped(stopped)) console.log(line)

    if (!existsSync(root)) console.log(`Demo stopped (${root} was already absent)`)
    else if (state !== null || existsSync(join(root, 'client.cjs'))) {
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 })
      console.log(`Demo stopped and ${root} removed`)
    } else console.log(`Demo stopped (kept ${root}: no demo marker found)`)
  }
}

if (process.argv[1] && resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase())
  void DemoFinishWait.main(process.argv.slice(2)).catch((error: unknown) => {
    console.error(error instanceof Error ? error.stack ?? error.message : String(error))
    process.exitCode = 1
  })
