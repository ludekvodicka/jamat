import { execFile } from 'node:child_process'

import type * as pty from 'node-pty'
import { spawn } from 'node-pty'

import type {
  RuntimeLaunchSpec,
  RuntimeSessionInfo,
} from '../wire/hostWire.js'
import { ProcessStartIdentity } from '../shared/processStartIdentity.js'
import { TerminalProjection } from './terminalProjection.js'
import { TerminalLaunchError } from './terminalLaunchError.js'
import { TerminalStopRefusal } from './terminalStopRefusal.js'
import type { TerminalExit, TerminalInstanceEvent } from './terminal.types.js'
import {
  WindowsJobRunner,
  type WindowsJobDrainEvent,
  type WindowsJobOwner,
} from './windowsJobRunner.js'

export class TerminalInstance {
  /**
   * The three budgets of the stop ladder. Each one is raced against the real exit, so a child that
   * dies on the interrupt pays none of them and the whole stop costs what it costs today.
   *
   * **`IPty.kill()` is not a kill on Windows.** It closes the pseudoconsole and leaves the actual
   * killing to a FORKED helper of node-pty's, whose own fallback timeout is 5 s
   * (`windowsPtyAgent.js`, `_getConsoleProcessList`). An agent running its own shutdown - Claude
   * prints its resume line there - therefore confirmed its death just PAST a single 5 s wait, and
   * `runtime.stop` answered conflict for a process that died a second later, with the tab left
   * open on a red refusal. A longer wait only moves that edge, which is why the last rung is a
   * kill of our own rather than more patience.
   */
  private static readonly gracefulStopMsConst = 250
  private static readonly killConfirmMsConst = 2_000
  private static readonly hardKillConfirmMsConst = 3_000
  private static readonly jobTerminateTimeoutMsConst = 3_000
  private static readonly jobSettleTimeoutMsConst = 500
  /**
   * How long a spawn has to expose a start identity before it is killed and refused. A process that
   * exits inside it is not refused: see `ready`.
   *
   * It is long because the answer is a real query about a real process - on Windows a PowerShell
   * one for interactive terminals - and short because whoever asked for the session is waiting on
   * it: a `sessions.create` that never answers is worse than one that says the spawn did not come up.
   */
  private static readonly readyDeadlineMsConst = 5_000
  /** Between two probes. Small enough not to be felt, large enough not to spin the loop. */
  private static readonly readyPollMsConst = 25
  readonly runtimeSessionId: string
  readonly generation: number
  readonly outputEpoch: number
  readonly projection: TerminalProjection
  private readonly launch: RuntimeLaunchSpec
  private readonly onEvent: (event: TerminalInstanceEvent) => void
  private readonly useWindowsJob: boolean
  private process: pty.IPty | null = null
  private readonly subscriptions: Array<{ dispose(): void }> = []
  private readonly exited: Promise<void>
  private resolveExit: () => void = () => {}
  private aliveValue = true
  private disposed = false
  private stopping: Promise<void> | null = null
  private jobOwner: WindowsJobOwner | null = null
  private managedPid: number | null = null
  private jobDrained = false
  private jobFailure: string | null = null
  private jobTerminateFailedOnce = false
  private released = false
  private processStartedAtValue: number | null = null
  private exitValue: TerminalExit | null = null

  constructor(
    runtimeSessionId: string,
    generation: number,
    outputEpoch: number,
    launch: RuntimeLaunchSpec,
    onEvent: (event: TerminalInstanceEvent) => void,
  ) {
    this.runtimeSessionId = runtimeSessionId
    this.generation = generation
    this.outputEpoch = outputEpoch
    this.launch = launch
    this.onEvent = onEvent
    this.useWindowsJob = process.platform === 'win32' && launch.stopDescendants === true
    this.exited = new Promise((resolveExit) => {
      this.resolveExit = resolveExit
    })
    this.projection = new TerminalProjection(
      runtimeSessionId,
      generation,
      outputEpoch,
      launch.cols,
      launch.rows,
    )
    // Interactive terminals and non-Windows runs spawn directly; Windows managed runs prepare the
    // Job Object runner and control pipe asynchronously inside ready().
    if (!this.useWindowsJob) this.spawnPty(launch)
  }

  /**
   * The inbox ConPTY, not node-pty's bundled `conpty.dll`: the bundled one reports every exit about
   * 2 s later and makes Stop 2.7 s slower. The console a natural exit leaves behind is ended by
   * `ConsoleReaper`.
   */
  static ptyOptionsOf(launch: Pick<RuntimeLaunchSpec, 'cols' | 'rows' | 'cwd' | 'env'>): pty.IWindowsPtyForkOptions {
    return { name: 'xterm-256color', cols: launch.cols, rows: launch.rows, cwd: launch.cwd, env: launch.env }
  }

  get pid(): number {
    return this.managedPid ?? this.process?.pid ?? 0
  }

  get alive(): boolean {
    return this.aliveValue
  }

  get processStartedAt(): number | null {
    return this.processStartedAtValue
  }

  get exit(): TerminalExit | null {
    return this.exitValue
  }

  /**
   * A process that exits before the probe sees it alive - on Windows the probe is a PowerShell
   * process of about half a second, and a fast child can be gone before node-pty even exposes its
   * pid - is a run that happened, not a launch that failed: `git status`
   * or `exit 0` ends inside that window, and refusing it made its caller read a clean exit as a
   * failure. It resolves with `exit` set, and its caller answers a runtime that is already dead.
   * Only a process still running without a provable identity is killed and refused.
   */
  async ready(): Promise<void> {
    if (this.useWindowsJob) {
      await this.readyWindowsJob()
      return
    }
    const deadline = Date.now() + TerminalInstance.readyDeadlineMsConst
    let reason = 'PTY process ID is not assigned'
    while (this.aliveValue && Date.now() < deadline) {
      const pid = this.process?.pid ?? 0
      if (pid > 0) {
        // probeAsync, not probe: on Windows the query is a PowerShell process, and the synchronous
        // form blocks the loop for 200-400 ms per attempt while sessions.create waits on this.
        const identity = await ProcessStartIdentity.probeAsync(pid)
        if (identity.state === 'alive') {
          this.processStartedAtValue = identity.processStartedAt
          return
        } else if (identity.state === 'unknown')
          reason = identity.reason
        else if (identity.state !== 'dead')
          throw new Error(`Unknown process identity probe: ${JSON.stringify(identity)}`)
      }
      await TerminalInstance.sleep(TerminalInstance.readyPollMsConst)
    }
    if (!this.aliveValue) return
    this.release()
    throw new TerminalLaunchError(`PTY process did not expose a stable start identity: ${reason}`)
  }

  write(data: string): void {
    if (!this.aliveValue || this.process === null) return
    this.process.write(data)
  }

  resize(cols: number, rows: number): void {
    if (!this.aliveValue || this.process === null) return
    this.projection.resize(cols, rows)
    const snapshot = this.info(Date.now())
    try { this.process.resize(snapshot.cols, snapshot.rows) }
    catch { return }
    this.onEvent({
      type: 'resize',
      runtimeSessionId: this.runtimeSessionId,
      generation: this.generation,
      cols: snapshot.cols,
      rows: snapshot.rows,
    })
  }

  stop(confirmExternalStop = false): Promise<void> {
    this.stopping ??= this.stopCurrent(confirmExternalStop).finally(() => { this.stopping = null })
    return this.stopping
  }

  private async readyWindowsJob(): Promise<void> {
    if (this.disposed) throw new TerminalLaunchError('Terminal was disposed before launch')
    const owner = await WindowsJobRunner.createOwner(this.launch, {
      onDrain: (event) => this.onJobDrain(event),
    })
    if (this.disposed) {
      owner.dispose()
      throw new TerminalLaunchError('Terminal was disposed before launch')
    }
    this.jobOwner = owner
    try {
      this.spawnPty(owner.wrapperLaunch)
    } catch (error) {
      owner.dispose()
      this.jobOwner = null
      throw error
    }
    try {
      const started = await owner.awaitStarted(TerminalInstance.readyDeadlineMsConst)
      this.managedPid = started.pid
      this.processStartedAtValue = started.startedAt
    } catch (error) {
      this.release()
      owner.dispose()
      this.jobOwner = null
      throw error instanceof TerminalLaunchError
        ? error
        : new TerminalLaunchError(error instanceof Error ? error.message : String(error), error)
    }
  }

  private spawnPty(launch: RuntimeLaunchSpec): void {
    // launch.env is the complete final child environment; nothing of this process leaks into it.
    let child: pty.IPty
    try {
      child = spawn(launch.command, launch.args, TerminalInstance.ptyOptionsOf(launch))
    } catch (error) {
      this.projection.dispose()
      throw new TerminalLaunchError(
        `could not spawn ${launch.command}: ${TerminalLaunchError.describe(error)}`,
        error,
      )
    }
    this.process = child
    this.subscriptions.push(child.onData((data) => this.onData(data)))
    this.subscriptions.push(child.onExit(({ exitCode }) => this.onExit(exitCode)))
  }

  private onJobDrain(event: WindowsJobDrainEvent): void {
    if (event.drained) {
      this.jobDrained = true
      this.jobFailure = null
    } else {
      this.jobDrained = false
      this.jobFailure = event.error
        ?? `Managed job for PID ${this.pid} failed to confirm all child processes exited; stop them, then confirm the stop manually`
    }
  }

  private async stopCurrent(confirmExternalStop: boolean): Promise<void> {
    if (this.useWindowsJob) {
      await this.stopWindowsJob(confirmExternalStop)
      return
    }
    if (!this.aliveValue) return
    try { this.process?.write('\x03') } catch {}
    await TerminalInstance.sleep(50)
    try { this.process?.write('\x03') } catch {}
    await this.awaitExit(TerminalInstance.gracefulStopMsConst)
    if (this.aliveValue) {
      this.release()
      await this.awaitExit(TerminalInstance.killConfirmMsConst)
    }
    if (this.aliveValue) {
      this.hardKill()
      await this.awaitExit(TerminalInstance.hardKillConfirmMsConst)
    }
  }

  private async stopWindowsJob(confirmExternalStop: boolean): Promise<void> {
    if (!this.aliveValue) {
      if (this.jobOwner !== null)
        await this.jobOwner.awaitSettled(TerminalInstance.jobSettleTimeoutMsConst)
      if (this.jobDrained || this.jobOwner?.drained === true) {
        this.jobDrained = true
        this.jobFailure = null
        return
      }
      this.jobFailure ??= this.jobOwner?.drainFailure
        ?? `Managed job owner for PID ${this.pid} exited without confirming all child processes stopped; stop any remaining processes, then confirm the stop manually`
      if (confirmExternalStop) {
        this.jobFailure = null
        this.jobDrained = true
        return
      }
      throw new TerminalStopRefusal(this.jobFailure)
    }

    if (this.jobOwner === null) {
      this.aliveValue = false
      this.resolveExit()
      return
    }

    if (!this.jobTerminateFailedOnce) {
      try { this.process?.write('\x03') } catch {}
      await TerminalInstance.sleep(50)
      try { this.process?.write('\x03') } catch {}
      await this.awaitExit(TerminalInstance.gracefulStopMsConst)
      if (!this.aliveValue) {
        await this.jobOwner.awaitSettled(TerminalInstance.jobSettleTimeoutMsConst)
        if (this.jobDrained || this.jobOwner.drained) {
          this.jobDrained = true
          this.jobFailure = null
          return
        }
        this.jobFailure ??= this.jobOwner.drainFailure
          ?? `Managed job owner for PID ${this.pid} exited without confirming all child processes stopped; stop any remaining processes, then confirm the stop manually`
        throw new TerminalStopRefusal(this.jobFailure)
      }
    }

    const result = await this.jobOwner.terminate(TerminalInstance.jobTerminateTimeoutMsConst)
    if (result.ok) {
      this.jobDrained = true
      this.jobFailure = null
      this.jobTerminateFailedOnce = false
      await this.awaitExit(TerminalInstance.killConfirmMsConst)
      if (this.aliveValue) {
        this.release()
        await this.awaitExit(TerminalInstance.killConfirmMsConst)
      }
      if (this.aliveValue) {
        this.hardKill()
        await this.awaitExit(TerminalInstance.hardKillConfirmMsConst)
      }
      return
    }

    if (!result.unproven) {
      // Wrapper is still alive holding the Job Object handle; keep it open so a retry Stop can re-check or kill.
      this.jobTerminateFailedOnce = true
      const detail = result.error ?? `active processes remain (${result.activeProcesses})`
      throw new TerminalStopRefusal(`Managed job processes did not stop; retry Stop: ${detail}`)
    }

    // Wrapper disconnected or timed out before proving ActiveProcesses == 0: close the control pipe
    // and kill the wrapper to trigger KILL_ON_JOB_CLOSE, but never count unproven termination as success.
    this.jobOwner.dispose()
    this.jobOwner = null
    this.jobDrained = false
    this.release()
    await this.awaitExit(TerminalInstance.killConfirmMsConst)
    if (this.aliveValue) {
      this.hardKill()
      await this.awaitExit(TerminalInstance.hardKillConfirmMsConst)
    }
    this.jobFailure = `Managed job termination could not be confirmed for PID ${this.pid}: `
      + `${result.error ?? 'unknown failure'}; stop any remaining processes, then confirm the stop manually`
    throw new TerminalStopRefusal(this.jobFailure)
  }

  info(startedAt: number): RuntimeSessionInfo {
    const snapshot = this.projectionSnapshot()
    return {
      runtimeSessionId: this.runtimeSessionId,
      generation: this.generation,
      alive: this.aliveValue,
      ...(this.aliveValue && this.pid > 0 && this.processStartedAtValue !== null
        ? {
            pid: this.pid,
            processStartedAt: this.processStartedAtValue,
          }
        : {}),
      cols: snapshot.cols,
      rows: snapshot.rows,
      outputSeq: snapshot.outputSeq,
      outputEpoch: this.outputEpoch,
      lastOutputAt: snapshot.lastOutputAt,
      startedAt,
    }
  }

  dispose(): void {
    this.disposed = true
    this.release()
    this.jobOwner?.dispose()
    this.jobOwner = null
    this.aliveValue = false
    this.resolveExit()
    for (const subscription of this.subscriptions.splice(0))
      try { subscription.dispose() } catch {}
    this.projection.dispose()
  }

  /**
   * `IPty.kill()`, at most once per instance, and also after a process that ended by itself. On
   * Windows node-pty starts one worker thread per PTY and ends it only in `kill()`; a natural exit
   * keeps it. Each ended run then held a worker isolate until the Host could start no new one
   * (`ERR_WORKER_OUT_OF_MEMORY`) and every create died at once. After a natural exit `kill()` no
   * longer reaches the console process; `ConsoleReaper` ends it. A second kill of a closed
   * pseudoconsole is never sent.
   */
  private release(): void {
    if (this.released || this.process === null) return
    this.released = true
    try { this.process.kill() } catch {}
  }

  private awaitExit(budgetMs: number): Promise<void> {
    return Promise.race([this.exited, TerminalInstance.sleep(budgetMs)])
  }

  private hardKill(): void {
    const pid = this.process?.pid ?? 0
    if (pid <= 0) return
    if (process.platform === 'win32')
      execFile('taskkill', ['/PID', String(pid), '/F'], { windowsHide: true }, () => undefined)
    else
      try { process.kill(pid, 'SIGKILL') } catch {}
  }

  private onData(delta: string): void {
    if (!this.aliveValue) return
    const lastOutputAt = Date.now()
    const outputSeq = this.projection.append(delta, lastOutputAt)
    this.onEvent({
      type: 'data',
      runtimeSessionId: this.runtimeSessionId,
      generation: this.generation,
      outputEpoch: this.outputEpoch,
      delta,
      outputSeq,
      lastOutputAt,
    })
  }

  private onExit(exitCode: number): void {
    if (!this.aliveValue) return
    this.aliveValue = false
    this.exitValue = { exitCode, exitedAt: Date.now() }
    this.resolveExit()
    this.onEvent({
      type: 'exit',
      runtimeSessionId: this.runtimeSessionId,
      generation: this.generation,
      exitCode,
    })
    this.release()
  }

  private projectionSnapshot(): {
    cols: number
    rows: number
    outputSeq: number
    lastOutputAt: number | null
  } {
    return {
      cols: this.projection.cols,
      rows: this.projection.rows,
      outputSeq: this.projection.outputSeq,
      lastOutputAt: this.projection.lastOutputAt,
    }
  }

  private static sleep(milliseconds: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, milliseconds))
  }
}
