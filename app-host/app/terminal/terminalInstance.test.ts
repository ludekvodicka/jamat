import { afterEach, describe, expect, it, vi } from 'vitest'

import { ProcessStartIdentity } from '../shared/processStartIdentity.js'
import type { RuntimeLaunchSpec } from '../wire/hostWire.js'
import { TerminalInstance } from './terminalInstance.js'
import { TerminalLaunchError } from './terminalLaunchError.js'
import { TerminalStopRefusal } from './terminalStopRefusal.js'
import {
  WindowsJobRunner,
  type WindowsJobDrainEvent,
  type WindowsJobOwner,
  type WindowsJobTerminateResult,
} from './windowsJobRunner.js'

const fakePty = vi.hoisted(() => ({
  killed: false,
  kills: 0,
  /** Whether `IPty.kill()` reports the death, which on Windows it frequently does not. */
  killEndsIt: false,
  reportExit: (exitCode: number): void => { void exitCode },
  hardKills: [] as string[][],
  writes: [] as string[],
  spawnedCommands: [] as Array<{ command: string; args: string[] }>,
}))

vi.mock('node-pty', () => ({
  spawn: (command: string, args: string[]) => {
    fakePty.spawnedCommands.push({ command, args })
    return {
      pid: 424_242,
      onData: () => ({ dispose: () => undefined }),
      onExit: (listener: (event: { exitCode: number }) => void) => {
        fakePty.reportExit = (exitCode) => listener({ exitCode })
        return { dispose: () => undefined }
      },
      write: (data: string) => { fakePty.writes.push(data) },
      resize: () => undefined,
      kill: () => {
        fakePty.killed = true
        fakePty.kills += 1
        if (fakePty.killEndsIt) fakePty.reportExit(0)
      },
    }
  },
}))

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return {
    ...actual,
    execFile: (file: string, args: string[], _options: unknown, done: () => void) => {
      fakePty.hardKills.push([file, ...args])
      done()
    },
  }
})

describe('app-host/app/terminal/terminalInstance', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    TerminalInstanceTest.reset()
  })

  describe('managed Windows Job Object ownership', () => {
    it('starts a managed Windows run through WindowsJobRunner and exposes the child identity', async () => {
      const restorePlatform = TerminalInstanceTest.pinPlatform('win32')
      const owner = TerminalInstanceTest.jobOwner({ pid: 9_876, startedAt: 1_700_000_001_000 })
      const create = vi.spyOn(WindowsJobRunner, 'createOwner').mockResolvedValue(owner.driver)
      const instance = new TerminalInstance('managed', 1, 1, { ...TerminalInstanceTest.launch(), stopDescendants: true }, () => {})

      await instance.ready()

      expect(create).toHaveBeenCalledOnce()
      expect(fakePty.spawnedCommands).toEqual([{ command: 'JamatJobRunner.exe', args: ['--pipe', 'pipe-1', '--host-pid', '1'] }])
      expect(instance.pid).toBe(9_876)
      expect(instance.processStartedAt).toBe(1_700_000_001_000)
      instance.dispose()
      expect(owner.disposed).toBe(true)
      restorePlatform()
    })

    it('fails closed with TerminalLaunchError when Job Object assignment or privilege setup fails', async () => {
      const restorePlatform = TerminalInstanceTest.pinPlatform('win32')
      const owner = TerminalInstanceTest.jobOwner({
        startError: new TerminalLaunchError('AssignProcessToJobObject failed: Access is denied'),
      })
      vi.spyOn(WindowsJobRunner, 'createOwner').mockResolvedValue(owner.driver)
      const instance = new TerminalInstance('managed', 1, 1, { ...TerminalInstanceTest.launch(), stopDescendants: true }, () => {})

      await expect(instance.ready()).rejects.toThrow(/AssignProcessToJobObject failed/)
      expect(fakePty.killed).toBe(true)
      expect(owner.disposed).toBe(true)
      instance.dispose()
      restorePlatform()
    })

    it('terminates the Job Object on Stop after graceful Ctrl+C budget expires', async () => {
      const restorePlatform = TerminalInstanceTest.pinPlatform('win32')
      vi.useFakeTimers()
      const owner = TerminalInstanceTest.jobOwner({
        onTerminate: async () => {
          owner.setDrained(true)
          fakePty.reportExit(1)
          return { ok: true, unproven: false, activeProcesses: 0, pids: [], error: null }
        },
      })
      vi.spyOn(WindowsJobRunner, 'createOwner').mockResolvedValue(owner.driver)
      const instance = new TerminalInstance('managed', 1, 1, { ...TerminalInstanceTest.launch(), stopDescendants: true }, () => {})
      await instance.ready()

      const stopping = instance.stop()
      await vi.advanceTimersByTimeAsync(400)
      await stopping

      expect(fakePty.writes).toEqual(['\x03', '\x03'])
      expect(owner.terminateCalls).toBe(1)
      expect(instance.alive).toBe(false)
      instance.dispose()
      restorePlatform()
    })

    it('deduplicates concurrent Stop calls on a live managed Job Object', async () => {
      const restorePlatform = TerminalInstanceTest.pinPlatform('win32')
      vi.useFakeTimers()
      const owner = TerminalInstanceTest.jobOwner({
        onTerminate: async () => {
          owner.setDrained(true)
          fakePty.reportExit(1)
          return { ok: true, unproven: false, activeProcesses: 0, pids: [], error: null }
        },
      })
      vi.spyOn(WindowsJobRunner, 'createOwner').mockResolvedValue(owner.driver)
      const instance = new TerminalInstance('managed', 1, 1, { ...TerminalInstanceTest.launch(), stopDescendants: true }, () => {})
      await instance.ready()

      const first = instance.stop()
      const second = instance.stop()
      await vi.advanceTimersByTimeAsync(400)
      await Promise.all([first, second])

      expect(owner.terminateCalls).toBe(1)
      expect(instance.alive).toBe(false)
      instance.dispose()
      restorePlatform()
    })

    it('retains a live job refusal on privilege/terminate failure, refuses manual override while live, and succeeds on retry', async () => {
      const restorePlatform = TerminalInstanceTest.pinPlatform('win32')
      vi.useFakeTimers()
      let attempts = 0
      const owner = TerminalInstanceTest.jobOwner({
        onTerminate: async () => {
          attempts += 1
          if (attempts < 3) {
            return {
              ok: false,
              unproven: false,
              activeProcesses: 2,
              pids: [111, 222],
              error: 'TerminateJobObject failed (win32 error 5): Access is denied',
            }
          }
          owner.setDrained(true)
          fakePty.reportExit(1)
          return { ok: true, unproven: false, activeProcesses: 0, pids: [], error: null }
        },
      })
      vi.spyOn(WindowsJobRunner, 'createOwner').mockResolvedValue(owner.driver)
      const instance = new TerminalInstance('managed', 1, 1, { ...TerminalInstanceTest.launch(), stopDescendants: true }, () => {})
      await instance.ready()

      const firstPromise = instance.stop().catch((error: unknown) => error)
      await vi.advanceTimersByTimeAsync(400)
      const first = await firstPromise
      expect(first).toBeInstanceOf(TerminalStopRefusal)
      expect(String(first)).toContain('retry Stop')
      expect(String(first)).toContain('Access is denied')
      expect(instance.alive).toBe(true)
      expect(fakePty.killed).toBe(false)

      // Even confirmExternalStop=true cannot waive a live Job Object with known active processes.
      const override = await instance.stop(true).catch((error: unknown) => error)
      expect(override).toBeInstanceOf(TerminalStopRefusal)
      expect(instance.alive).toBe(true)

      await instance.stop()
      expect(attempts).toBe(3)
      expect(instance.alive).toBe(false)
      instance.dispose()
      restorePlatform()
    })

    it('never counts unproven job termination as success and requires explicit manual confirmation once dead', async () => {
      const restorePlatform = TerminalInstanceTest.pinPlatform('win32')
      vi.useFakeTimers()
      fakePty.killEndsIt = true
      const owner = TerminalInstanceTest.jobOwner({
        onTerminate: async () => ({
          ok: false,
          unproven: true,
          activeProcesses: -1,
          pids: [],
          error: 'Windows Job Object runner disconnected before confirming all processes exited',
        }),
      })
      vi.spyOn(WindowsJobRunner, 'createOwner').mockResolvedValue(owner.driver)
      const instance = new TerminalInstance('managed', 1, 1, { ...TerminalInstanceTest.launch(), stopDescendants: true }, () => {})
      await instance.ready()

      const firstPromise = instance.stop().catch((error: unknown) => error)
      await vi.advanceTimersByTimeAsync(400)
      const first = await firstPromise
      expect(first).toBeInstanceOf(TerminalStopRefusal)
      expect(String(first)).toContain('confirm the stop manually')
      expect(instance.alive).toBe(false)

      await expect(instance.stop()).rejects.toBeInstanceOf(TerminalStopRefusal)
      await expect(instance.stop(true)).resolves.toBeUndefined()
      await expect(instance.stop()).resolves.toBeUndefined()
      instance.dispose()
      restorePlatform()
    })

    it('requires manual confirmation when the job wrapper exits naturally without confirming job-drained', async () => {
      const restorePlatform = TerminalInstanceTest.pinPlatform('win32')
      const owner = TerminalInstanceTest.jobOwner()
      vi.spyOn(WindowsJobRunner, 'createOwner').mockResolvedValue(owner.driver)
      const instance = new TerminalInstance('managed', 1, 1, { ...TerminalInstanceTest.launch(), stopDescendants: true }, () => {})
      await instance.ready()

      // Wrapper died externally without sending job-drained.
      fakePty.reportExit(1)

      const refusal = await instance.stop().catch((error: unknown) => error)
      expect(refusal).toBeInstanceOf(TerminalStopRefusal)
      expect(String(refusal)).toContain('confirm the stop manually')
      await expect(instance.stop(true)).resolves.toBeUndefined()
      instance.dispose()
      restorePlatform()
    })

    it('accepts Stop on a naturally exited managed run when the job drained cleanly', async () => {
      const restorePlatform = TerminalInstanceTest.pinPlatform('win32')
      let drainSink: ((event: WindowsJobDrainEvent) => void) | undefined
      const owner = TerminalInstanceTest.jobOwner()
      vi.spyOn(WindowsJobRunner, 'createOwner').mockImplementation(async (_launch, options) => {
        drainSink = options?.onDrain
        return owner.driver
      })
      const instance = new TerminalInstance('managed', 1, 1, { ...TerminalInstanceTest.launch(), stopDescendants: true }, () => {})
      await instance.ready()

      owner.setDrained(true)
      drainSink?.({ drained: true, exitCode: 0, activeProcesses: 0, pids: [], error: null })
      fakePty.reportExit(0)

      await expect(instance.stop()).resolves.toBeUndefined()
      expect(instance.exit?.exitCode).toBe(0)
      instance.dispose()
      restorePlatform()
    })

    it('does not use WindowsJobRunner for interactive terminals or non-Windows runs', async () => {
      const restoreWin = TerminalInstanceTest.pinPlatform('win32')
      const create = vi.spyOn(WindowsJobRunner, 'createOwner')
      vi.useFakeTimers()
      fakePty.killEndsIt = true
      const interactive = new TerminalInstance('interactive', 1, 1, { ...TerminalInstanceTest.launch(), stopDescendants: false }, () => {})
      const stopping = interactive.stop()
      await vi.advanceTimersByTimeAsync(1_000)
      await stopping
      expect(create).not.toHaveBeenCalled()
      expect(fakePty.spawnedCommands).toEqual([{ command: 'fake', args: [] }])
      interactive.dispose()
      restoreWin()

      const restoreLinux = TerminalInstanceTest.pinPlatform('linux')
      const posixManaged = new TerminalInstance('posix', 1, 1, { ...TerminalInstanceTest.launch(), stopDescendants: true }, () => {})
      const posixStopping = posixManaged.stop()
      await vi.advanceTimersByTimeAsync(1_000)
      await posixStopping
      expect(create).not.toHaveBeenCalled()
      posixManaged.dispose()
      restoreLinux()
    })
  })

  it('waits for the start identity off the event loop', async () => {
    let attempts = 0
    const probe = vi.spyOn(ProcessStartIdentity, 'probeAsync')
      .mockImplementation(async () => {
        attempts += 1
        await new Promise((resolve) => { setImmediate(resolve) })
        return attempts < 2
          ? { state: 'unknown', reason: 'the process has no start time yet' }
          : { state: 'alive', processStartedAt: 1_700_000_000_000 }
      })
    const meanwhile: string[] = []
    const timer = setTimeout(() => meanwhile.push('the loop kept running'), 0)
    const instance = new TerminalInstance(
      'runtime-1',
      1,
      1,
      TerminalInstanceTest.launch(),
      () => undefined,
    )

    await instance.ready()

    expect(instance.processStartedAt).toBe(1_700_000_000_000)
    expect(attempts).toBe(2)
    expect(meanwhile).toEqual(['the loop kept running'])
    clearTimeout(timer)
    probe.mockRestore()
    instance.dispose()
  })

  describe('a spawn that never comes up', () => {
    it('kills the process and refuses, naming what the probe kept answering', async () => {
      vi.useFakeTimers()
      const probe = vi.spyOn(ProcessStartIdentity, 'probeAsync')
        .mockResolvedValue({ state: 'unknown', reason: 'the process has no start time yet' })
      const instance = TerminalInstanceTest.instance()

      const ready = instance.ready()
      const settled = ready.then(() => 'resolved').catch((error: unknown) => error)
      await vi.advanceTimersByTimeAsync(6_000)
      const outcome = await settled

      expect(outcome).toBeInstanceOf(Error)
      expect((outcome as Error).message).toContain('did not expose a stable start identity')
      expect((outcome as Error).message).toContain('no start time yet')
      expect(fakePty.killed).toBe(true)
      expect(instance.exit).toBeNull()
      probe.mockRestore()
      instance.dispose()
    })

    it('refuses a process the probe reports as dead when no exit is reported', async () => {
      vi.useFakeTimers()
      const probe = vi.spyOn(ProcessStartIdentity, 'probeAsync')
        .mockResolvedValue({ state: 'dead' })
      const instance = TerminalInstanceTest.instance()

      const settled = instance.ready().then(() => 'resolved').catch((error: unknown) => error)
      await vi.advanceTimersByTimeAsync(6_000)

      expect(await settled).toBeInstanceOf(Error)
      expect(fakePty.killed).toBe(true)
      probe.mockRestore()
      instance.dispose()
    })

    it('resolves with the exit of a process that ends before the probe sees it', async () => {
      vi.useFakeTimers()
      const probe = vi.spyOn(ProcessStartIdentity, 'probeAsync')
        .mockResolvedValue({ state: 'dead' })
      const instance = TerminalInstanceTest.instance()

      const settled = instance.ready().then(() => 'resolved').catch((error: unknown) => error)
      await vi.advanceTimersByTimeAsync(100)
      fakePty.reportExit(3)
      await vi.advanceTimersByTimeAsync(100)

      expect(await settled).toBe('resolved')
      expect(instance.alive).toBe(false)
      expect(instance.exit?.exitCode).toBe(3)
      expect(instance.info(1)).not.toHaveProperty('processStartedAt')
      expect(fakePty.kills).toBe(1)
      probe.mockRestore()
      instance.dispose()
    })

    it('resolves with the exit that lands while a probe still answers alive', async () => {
      const probe = vi.spyOn(ProcessStartIdentity, 'probeAsync')
        .mockImplementation(async () => {
          fakePty.reportExit(0)
          return { state: 'alive', processStartedAt: 1_700_000_000_000 }
        })
      const instance = TerminalInstanceTest.instance()

      await instance.ready()

      expect(instance.alive).toBe(false)
      expect(instance.exit?.exitCode).toBe(0)
      expect(instance.info(1)).not.toHaveProperty('pid')
      probe.mockRestore()
      instance.dispose()
    })

    it('throws on a probe state it does not know instead of reading it as alive', async () => {
      vi.useFakeTimers()
      const probe = vi.spyOn(ProcessStartIdentity, 'probeAsync')
        .mockResolvedValue({ state: 'confused' } as unknown as { state: 'dead' })
      const instance = TerminalInstanceTest.instance()

      const settled = instance.ready().then(() => 'resolved').catch((error: unknown) => error)
      await vi.advanceTimersByTimeAsync(100)

      const outcome = await settled
      expect(outcome).toBeInstanceOf(Error)
      expect((outcome as Error).message).toContain('Unknown process identity probe')
      probe.mockRestore()
      instance.dispose()
    })
  })

  describe('releasing the pty', () => {
    it('releases a process that ends by itself, once, also through a later dispose', () => {
      const instance = TerminalInstanceTest.instance()

      fakePty.reportExit(0)
      instance.dispose()

      expect(instance.exit?.exitCode).toBe(0)
      expect(fakePty.kills).toBe(1)
    })

    it('sends no second kill when the stop kill is what ends the process', async () => {
      vi.useFakeTimers()
      fakePty.killEndsIt = true
      const instance = TerminalInstanceTest.instance()

      const stopping = instance.stop()
      await vi.advanceTimersByTimeAsync(400)
      await stopping
      instance.dispose()

      expect(instance.alive).toBe(false)
      expect(fakePty.kills).toBe(1)
    })

    it('releases a live process on dispose', () => {
      const instance = TerminalInstanceTest.instance()

      instance.dispose()

      expect(fakePty.kills).toBe(1)
    })
  })

  it('kills the process tree when the pty kill does not confirm the death', async () => {
    const restorePlatform = TerminalInstanceTest.pinPlatform('win32')
    vi.useFakeTimers()
    const instance = TerminalInstanceTest.instance()

    const stopping = instance.stop()
    await vi.advanceTimersByTimeAsync(2_400)

    expect(fakePty.killed).toBe(true)
    expect(fakePty.hardKills).toEqual([['taskkill', '/PID', '424242', '/F']])
    fakePty.reportExit(1)
    await stopping
    expect(instance.alive).toBe(false)
    restorePlatform()
  })

  it('leaves the tree alone when the pty kill confirms the death', async () => {
    const restorePlatform = TerminalInstanceTest.pinPlatform('win32')
    vi.useFakeTimers()
    fakePty.killEndsIt = true
    const instance = TerminalInstanceTest.instance()

    const stopping = instance.stop()
    await vi.advanceTimersByTimeAsync(400)
    await stopping

    expect(instance.alive).toBe(false)
    expect(fakePty.hardKills).toEqual([])
    restorePlatform()
  })

  it('escalates with SIGKILL where there is no taskkill', async () => {
    const restorePlatform = TerminalInstanceTest.pinPlatform('linux')
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true)
    vi.useFakeTimers()
    const instance = TerminalInstanceTest.instance()

    const stopping = instance.stop()
    await vi.advanceTimersByTimeAsync(2_400)

    expect(kill).toHaveBeenCalledWith(424_242, 'SIGKILL')
    expect(fakePty.hardKills).toEqual([])
    fakePty.reportExit(1)
    await stopping
    restorePlatform()
  })

  it('stays alive and retryable when the process outlives every rung', async () => {
    const restorePlatform = TerminalInstanceTest.pinPlatform('win32')
    vi.useFakeTimers()
    const instance = TerminalInstanceTest.instance()

    const stopping = instance.stop()
    await vi.advanceTimersByTimeAsync(5_400)
    await stopping

    expect(instance.alive).toBe(true)
    const retry = instance.stop()
    await vi.advanceTimersByTimeAsync(5_400)
    await retry

    expect(fakePty.hardKills).toHaveLength(2)
    restorePlatform()
  })
})

class TerminalInstanceTest {
  static launch(): RuntimeLaunchSpec {
    return {
      command: 'fake',
      args: [],
      cwd: process.cwd(),
      env: {},
      cols: 80,
      rows: 24,
    }
  }

  static instance(): TerminalInstance {
    return new TerminalInstance('runtime-1', 1, 1, TerminalInstanceTest.launch(), () => undefined)
  }

  static jobOwner(options: {
    pid?: number
    startedAt?: number
    startError?: Error
    onTerminate?: () => Promise<WindowsJobTerminateResult>
  } = {}): {
    driver: WindowsJobOwner
    terminateCalls: number
    disposed: boolean
    setDrained(value: boolean): void
  } {
    const state = {
      drained: false,
      drainFailure: null as string | null,
      terminateCalls: 0,
      disposed: false,
    }
    const driver: WindowsJobOwner = {
      wrapperLaunch: {
        command: 'JamatJobRunner.exe',
        args: ['--pipe', 'pipe-1', '--host-pid', '1'],
        cwd: process.cwd(),
        env: {},
        cols: 80,
        rows: 24,
        stopDescendants: false,
      },
      get drained() { return state.drained },
      get drainFailure() { return state.drainFailure },
      awaitStarted: async () => {
        if (options.startError) throw options.startError
        return { pid: options.pid ?? 55_555, startedAt: options.startedAt ?? 1_700_000_000_000 }
      },
      awaitSettled: async () => {},
      terminate: async () => {
        state.terminateCalls += 1
        if (options.onTerminate) return options.onTerminate()
        state.drained = true
        return { ok: true, unproven: false, activeProcesses: 0, pids: [], error: null }
      },
      dispose: () => { state.disposed = true },
    }
    return {
      driver,
      get terminateCalls() { return state.terminateCalls },
      get disposed() { return state.disposed },
      setDrained(value: boolean) { state.drained = value },
    }
  }

  /** The escalation is one branch per platform, so each is tested where it actually runs. */
  static pinPlatform(value: NodeJS.Platform): () => void {
    const original = Object.getOwnPropertyDescriptor(process, 'platform')
    Object.defineProperty(process, 'platform', { value, configurable: true })
    return () => {
      if (original) Object.defineProperty(process, 'platform', original)
    }
  }

  static reset(): void {
    fakePty.killed = false
    fakePty.kills = 0
    fakePty.killEndsIt = false
    fakePty.reportExit = () => undefined
    fakePty.hardKills.length = 0
    fakePty.writes.length = 0
    fakePty.spawnedCommands.length = 0
  }
}
