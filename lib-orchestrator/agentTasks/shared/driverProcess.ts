import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { ChildProcessLifetime } from '../../shared/childProcessLifetime'
import { DriverEnvironment } from './driverEnvironment'
import type { DriverRegister } from './driverRegister'

export interface DriverSpawnRequest {
  taskId: string
  command: string
  args: readonly string[]
  cwd: string
  env: Readonly<Record<string, string | undefined>>
}

/**
 * One driver process: started hidden with piped stdio and without provider keys, entered in the
 * register before the caller gets it, and stopped as a tree when it does not end by itself (D3, D6).
 */
export class DriverProcess {
  /** A tree kill on Windows goes through `taskkill`; this is how long its end may take. */
  static readonly killWaitMillisecondsConst = 3_000
  readonly child: ChildProcessWithoutNullStreams
  /** The exit code, or null for a signal; resolves once the process is gone. */
  readonly exited: Promise<number | null>
  /** Settles once the register entry of a started process is on disk. */
  readonly registered: Promise<void>
  private readonly lifetime: ChildProcessLifetime
  private gone: boolean

  private constructor(child: ChildProcessWithoutNullStreams, spawnImpl: typeof spawn, registered: Promise<void>) {
    this.child = child
    this.registered = registered
    this.gone = false
    this.lifetime = new ChildProcessLifetime(child, spawnImpl, process.platform)
    this.exited = new Promise((resolve) => {
      child.once('exit', (code) => {
        this.gone = true
        resolve(code)
      })
      child.once('error', () => {
        if (child.pid === undefined) {
          this.gone = true
          resolve(null)
        }
      })
    })
  }

  static async spawn(request: DriverSpawnRequest, register: DriverRegister, spawnImpl: typeof spawn = spawn): Promise<DriverProcess> {
    const driver = DriverProcess.start(request, register, spawnImpl)
    if (driver.child.pid === undefined) throw await new Promise<Error>((resolve) => driver.child.once('error', resolve))
    await driver.registered
    return driver
  }

  /**
   * As `spawn`, answered at once for a runtime whose spawn hook must return the process itself (the
   * Agent SDK's `spawnClaudeCodeProcess`): the entry is in the register before this returns and is
   * written to disk behind it. A failed start reports through the child's `error` event.
   */
  static start(request: DriverSpawnRequest, register: DriverRegister, spawnImpl: typeof spawn = spawn): DriverProcess {
    const spawnedAt = Date.now()
    const child = spawnImpl(request.command, [...request.args], {
      cwd: request.cwd, env: DriverEnvironment.of(request.env), stdio: 'pipe', windowsHide: true,
    })
    const pid = child.pid
    const driver = new DriverProcess(child, spawnImpl, pid === undefined ? Promise.resolve() : register.add({ taskId: request.taskId, pid, spawnedAt }))
    if (pid !== undefined) void driver.exited.then(() => register.remove(pid))
    return driver
  }

  get running(): boolean {
    return !this.gone
  }

  /** Ends stdin, waits up to the grace, then kills the tree; true once the process is gone. */
  async stop(graceMilliseconds: number): Promise<boolean> {
    if (this.gone) return true
    this.child.stdin.end()
    if (await DriverProcess.within(this.exited, graceMilliseconds)) return true
    this.lifetime.terminate()
    return DriverProcess.within(this.exited, DriverProcess.killWaitMillisecondsConst)
  }

  private static async within(promise: Promise<unknown>, milliseconds: number): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), milliseconds) })
    try {
      return await Promise.race([promise.then(() => true as const), timeout])
    } finally {
      clearTimeout(timer)
    }
  }
}
