import { spawn, type ChildProcess } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import { createServer, connect } from 'node:net'
import { basename, dirname, join } from 'node:path'

import { TerminalDescendants } from '../../../app-host/app/terminal/terminalDescendants.js'
import { CommandInvoker } from '../../../lib-orchestrator/shared/commandInvoker.js'

export interface SvnServeAuthOptions {
  readonly users: Record<string, string>
  readonly authz?: string
  readonly anonAccess?: 'none' | 'read' | 'write'
  readonly authAccess?: 'none' | 'read' | 'write'
}

/**
 * Seam `svnserve`: runs one local `svnserve` daemon per disposable repository with stop/start,
 * optional `passwd`/`authz` auth rules, and an optional slow TCP proxy. Stopped by PID + birth time.
 */
export class SvnServeInstance {
  readonly repositoryDir: string
  readonly host = '127.0.0.1'
  readonly port: number
  readonly url: string
  private child: ChildProcess | null = null
  private startedAt: number | null = null
  private proxyServer: ReturnType<typeof createServer> | null = null
  private slowDelayMs = 0
  private readonly backendPort: number

  private constructor(repositoryDir: string, port: number, backendPort: number) {
    this.repositoryDir = repositoryDir
    this.port = port
    this.backendPort = backendPort
    this.url = `svn://${this.host}:${this.port}/${basename(repositoryDir)}`
  }

  static async create(repositoryDir: string, options?: { auth?: SvnServeAuthOptions; slowDelayMs?: number }): Promise<SvnServeInstance> {
    const port = await SvnServeInstance.freePort()
    const backendPort = options?.slowDelayMs ? await SvnServeInstance.freePort() : port
    const instance = new SvnServeInstance(repositoryDir, port, backendPort)
    instance.slowDelayMs = options?.slowDelayMs ?? 0
    if (options?.auth !== undefined) await instance.configureAuth(options.auth)
    else await instance.configureAnonymousWrite()
    await instance.start()
    return instance
  }

  async configureAnonymousWrite(): Promise<void> {
    const confDir = join(this.repositoryDir, 'conf')
    await mkdir(confDir, { recursive: true })
    await writeFile(join(confDir, 'svnserve.conf'), [
      '[general]',
      'anon-access = write',
      'auth-access = write',
      'realm = fixture',
      '',
    ].join('\n'), 'utf8')
  }

  async configureAuth(auth: SvnServeAuthOptions): Promise<void> {
    const confDir = join(this.repositoryDir, 'conf')
    await mkdir(confDir, { recursive: true })
    const passwdLines = ['[users]', ...Object.entries(auth.users).map(([user, password]) => `${user} = ${password}`), '']
    await writeFile(join(confDir, 'passwd'), passwdLines.join('\n'), 'utf8')
    const confLines = [
      '[general]',
      `anon-access = ${auth.anonAccess ?? 'none'}`,
      `auth-access = ${auth.authAccess ?? 'write'}`,
      'password-db = passwd',
      'realm = fixture',
    ]
    if (auth.authz !== undefined) {
      await writeFile(join(confDir, 'authz'), auth.authz, 'utf8')
      confLines.push('authz-db = authz')
    }
    confLines.push('')
    await writeFile(join(confDir, 'svnserve.conf'), confLines.join('\n'), 'utf8')
  }

  setSlowDelay(delayMs: number): void {
    this.slowDelayMs = Math.max(0, delayMs)
  }

  async start(): Promise<void> {
    if (this.child !== null && this.child.exitCode === null && this.child.signalCode === null) return
    const listenPort = this.backendPort
    const rootDir = dirname(this.repositoryDir)
    const child = spawn('svnserve', [
      '-d', '--foreground',
      '--listen-host', this.host,
      '--listen-port', String(listenPort),
      '-r', rootDir,
    ], { windowsHide: true, stdio: 'ignore' })
    await new Promise<void>((resolve, reject) => {
      child.once('spawn', resolve)
      child.once('error', reject)
    })
    this.child = child
    this.startedAt = child.pid === undefined ? null : await SvnServeInstance.birthTimeOf(child.pid)
    await SvnServeInstance.waitListening(this.host, listenPort)
    if (this.backendPort !== this.port && this.proxyServer === null) {
      this.proxyServer = createServer((clientSocket) => {
        const upstream = connect({ host: this.host, port: this.backendPort })
        clientSocket.on('data', (chunk) => {
          if (this.slowDelayMs > 0) setTimeout(() => { if (!upstream.destroyed) upstream.write(chunk) }, this.slowDelayMs)
          else if (!upstream.destroyed) upstream.write(chunk)
        })
        upstream.on('data', (chunk) => {
          if (this.slowDelayMs > 0) setTimeout(() => { if (!clientSocket.destroyed) clientSocket.write(chunk) }, this.slowDelayMs)
          else if (!clientSocket.destroyed) clientSocket.write(chunk)
        })
        clientSocket.on('close', () => upstream.destroy())
        upstream.on('close', () => clientSocket.destroy())
        clientSocket.on('error', () => upstream.destroy())
        upstream.on('error', () => clientSocket.destroy())
      })
      await new Promise<void>((resolve) => this.proxyServer!.listen(this.port, this.host, resolve))
    }
  }

  async stop(): Promise<void> {
    if (this.proxyServer !== null) {
      const proxy = this.proxyServer
      this.proxyServer = null
      await new Promise<void>((resolve) => proxy.close(() => resolve()))
    }
    const child = this.child
    const born = this.startedAt
    this.child = null
    this.startedAt = null
    if (child === null) return
    if (child.pid !== undefined && born !== null)
      await TerminalDescendants.stop([{ pid: child.pid, startedAt: born }]).catch(() => undefined)
    if (child.exitCode === null && child.signalCode === null) {
      child.kill()
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 3000)
        child.once('exit', () => { clearTimeout(timer); resolve() })
      })
    }
  }

  /** Routes all svn commands on `svn` through an isolated `--config-dir` so cached credentials stay inside the test root. */
  static attachConfigDir<T extends { run: (cwd: string, args: string[], options?: never) => Promise<unknown> }>(
    svn: T,
    configDir: string,
  ): void {
    const inner = svn.run.bind(svn)
    svn.run = (cwd, args, options) => {
      if (args.length === 0 || args.includes('--config-dir')) return inner(cwd, args, options)
      return inner(cwd, [args[0], '--config-dir', configDir, ...args.slice(1)], options)
    }
  }

  private static async freePort(): Promise<number> {
    const server = createServer()
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('Could not bind local port for svnserve')
    const port = address.port
    await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()))
    return port
  }

  private static async waitListening(host: string, port: number, timeoutMs = 10_000): Promise<void> {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const ok = await new Promise<boolean>((resolve) => {
        const socket = connect({ host, port })
        socket.once('connect', () => { socket.destroy(); resolve(true) })
        socket.once('error', () => { socket.destroy(); resolve(false) })
      })
      if (ok) return
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    throw new Error(`svnserve did not start listening on ${host}:${port}`)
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
}
