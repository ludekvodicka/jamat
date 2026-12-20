import assert from 'node:assert/strict'
import { mkdtemp, realpath, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { TerminalInstance } from '../../app-host/app/terminal/terminalInstance.js'
import { WindowsJobRunner, type WindowsJobOwner } from '../../app-host/app/terminal/windowsJobRunner.js'
import { SessionManager } from '../../app-host/app/sessions/sessionManager.js'
import { SessionStore } from '../../app-host/app/sessions/sessionStore.js'
import { EventHub } from '../../app-host/app/events/eventHub.js'

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function killQuietly(pids: readonly number[]): void {
  for (const pid of pids)
    try { process.kill(pid, 'SIGKILL') } catch {}
}

async function run(): Promise<void> {
  if (process.platform !== 'win32') { console.log('[managed-run-stop] Windows process-tree scenario skipped'); return }
  const args = process.argv.slice(2)
  assert(args.length === 2 && args[0] === '--test-root', 'Usage: managedRunStop.ts --test-root <directory>')
  const parent = await realpath(resolve(args[1]))
  const root = await mkdtemp(join(parent, 'managed-stop-'))
  const source = join(root, 'parent.cjs')
  await writeFile(source, `const { spawn } = require('node:child_process');
const worker = "process.on('SIGINT', () => {}); setInterval(() => {}, 1000)";
const children = Array.from({ length: 3 }, () => spawn(process.execPath, ['-e', worker], { detached: true, stdio: 'ignore', windowsHide: true }));
console.log('OWNED:' + children.map((child) => child.pid).join(','));
setInterval(() => {}, 1000);
`)
  const env = Object.fromEntries(Object.entries(process.env).flatMap(([key, value]) => value === undefined ? [] : [[key, value]]))
  const realCreateOwner = WindowsJobRunner.createOwner

  for (const failure of ['none', 'live-refusal', 'unproven-refusal'] as const) {
    let output = ''
    let tracked: number[] = []
    let failOnce = failure !== 'none'
    if (failure !== 'none') {
      WindowsJobRunner.createOwner = async (launch, options): Promise<WindowsJobOwner> => {
        const inner = await realCreateOwner(launch, options)
        return {
          get wrapperLaunch() { return inner.wrapperLaunch },
          get drained() { return inner.drained },
          get drainFailure() { return inner.drainFailure },
          awaitStarted: (timeoutMs) => inner.awaitStarted(timeoutMs),
          awaitSettled: (timeoutMs) => inner.awaitSettled(timeoutMs),
          terminate: async (timeoutMs) => {
            if (failOnce) {
              failOnce = false
              if (failure === 'live-refusal')
                return { ok: false, unproven: false, activeProcesses: 3, pids: tracked, error: 'Fixture TerminateJobObject access denied' }
              return { ok: false, unproven: true, activeProcesses: -1, pids: [], error: 'Fixture job owner disconnected' }
            }
            return inner.terminate(timeoutMs)
          },
          dispose: () => inner.dispose(),
        }
      }
    }
    const terminal = new TerminalInstance('managed-stop-fixture', 1, 1, {
      command: process.env.ComSpec ?? 'cmd.exe',
      args: ['/d', '/q', '/c', `cd /d ${root} || exit /b & node ${source} || exit /b`],
      cwd: root,
      env,
      cols: 100,
      rows: 30,
      stopDescendants: true,
    }, (event) => { if (event.type === 'data') output += event.delta })
    try {
      await terminal.ready()
      const deadline = Date.now() + 10_000
      while (!/OWNED:(\d+),(\d+),(\d+)/.test(output) && Date.now() < deadline) await setTimeout(25)
      const match = output.match(/OWNED:(\d+),(\d+),(\d+)/)
      assert(match, output)
      tracked = match.slice(1).map(Number)
      assert(tracked.every((pid) => isAlive(pid)), 'The three detached workers must be running before Stop')
      const started = Date.now()
      if (failure === 'live-refusal') {
        await assert.rejects(terminal.stop(), /retry Stop.*access denied/)
        assert.equal(terminal.alive, true, 'Live job termination refusal must leave the Job Object open for retry')
        console.log('[managed-run-stop] Live Job Object refusal keeps owner open for retry')
        await terminal.stop()
      } else if (failure === 'unproven-refusal') {
        await assert.rejects(terminal.stop(), /confirm the stop manually/)
        assert.equal(terminal.alive, false)
        await assert.rejects(terminal.stop(), /confirm the stop manually/)
        await terminal.stop(true)
        console.log('[managed-run-stop] Unproven termination requires explicit manual confirmation')
      } else if (failure === 'none') {
        await terminal.stop()
      } else
        throw new Error(`Unexpected fixture: ${failure satisfies never}`)
      const elapsed = Date.now() - started
      assert(elapsed < 15_000, `Stop exceeded the client timeout: ${elapsed} ms`)
      assert.equal(terminal.alive, false)
      // Wait briefly in unproven-refusal case where KILL_ON_JOB_CLOSE ran asynchronously via wrapper kill.
      const deathDeadline = Date.now() + 5_000
      while (tracked.some((pid) => isAlive(pid)) && Date.now() < deathDeadline) await setTimeout(25)
      for (const pid of tracked) assert.equal(isAlive(pid), false, `Managed child PID ${pid} survived Stop`)
      console.log(`[managed-run-stop] Root and three detached managed children exited in ${elapsed} ms (${failure}); fixture ${root}`)
    } finally {
      WindowsJobRunner.createOwner = realCreateOwner
      if (terminal.alive) await terminal.stop().catch(() => {})
      terminal.dispose()
      killQuietly(tracked)
    }
  }

  const events = new EventHub()
  const host = new SessionManager(new SessionStore(join(root, 'host-state.json'), () => {}), events, 'stop-fixture')
  let managedOutput = ''
  const unsub = host.subscribeTerminal((event) => {
    if (event.type === 'data' && event.runtimeSessionId === 'managed') managedOutput += event.delta
  })
  let tracked: number[] = []
  const activeOwners: WindowsJobOwner[] = []
  try {
    WindowsJobRunner.createOwner = async (launch, options): Promise<WindowsJobOwner> => {
      const inner = await realCreateOwner(launch, options)
      activeOwners.push(inner)
      return {
        get wrapperLaunch() { return inner.wrapperLaunch },
        get drained() { return inner.drained },
        get drainFailure() { return inner.drainFailure },
        awaitStarted: (timeoutMs) => inner.awaitStarted(timeoutMs),
        awaitSettled: (timeoutMs) => inner.awaitSettled(timeoutMs),
        terminate: async () => ({ ok: false, unproven: false, activeProcesses: 3, pids: tracked, error: 'Fixture owned job refusal' }),
        dispose: () => inner.dispose(),
      }
    }
    await host.create({
      controllerLeaseId: 'fixture',
      operationId: 'managed',
      runtimeSessionId: 'managed',
      launch: { command: process.env.ComSpec ?? 'cmd.exe', args: ['/d', '/q', '/c', `node ${source}`], cwd: root, env, cols: 100, rows: 30, stopDescendants: true },
    })
    WindowsJobRunner.createOwner = realCreateOwner
    const deadline = Date.now() + 10_000
    while (!/OWNED:(\d+),(\d+),(\d+)/.test(managedOutput) && Date.now() < deadline) await setTimeout(25)
    const match = managedOutput.match(/OWNED:(\d+),(\d+),(\d+)/)
    assert(match, managedOutput)
    tracked = match.slice(1).map(Number)
    await host.create({
      controllerLeaseId: 'fixture',
      operationId: 'interactive',
      runtimeSessionId: 'interactive',
      launch: { command: process.env.ComSpec ?? 'cmd.exe', args: ['/d', '/q', '/k'], cwd: root, env, cols: 100, rows: 30, stopDescendants: false },
    })
    await assert.rejects(host.stop({ hostInstanceId: 'stop-fixture', runtimeSessionId: 'managed', generation: 1 }), /owned job refusal/)
    const warnings = await host.stopAll()
    assert(warnings.some((line) => line.includes('owned job refusal')))
    assert.equal(host.get('interactive')?.alive, false)
    await assert.rejects(host.create({
      controllerLeaseId: 'fixture',
      operationId: 'late',
      runtimeSessionId: 'late',
      launch: { command: 'cmd.exe', args: [], cwd: root, env, cols: 80, rows: 24, stopDescendants: false },
    }), /Host is stopping/)
    console.log('[managed-run-stop] Real Host shutdown drains interactive terminals and reports a refused managed job without aborting shutdown')
  } finally {
    WindowsJobRunner.createOwner = realCreateOwner
    unsub()
    for (const owner of activeOwners) await owner.terminate(3_000).catch(() => {})
    await host.stopAll()
    host.destroy()
    killQuietly(tracked)
  }
}

void run().catch((error: unknown) => { console.error(error); process.exitCode = 1 })
