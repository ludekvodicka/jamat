import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterEach, describe, expect, it } from 'vitest'

import { AtomicJsonFile } from './atomicJsonFile.js'

describe('app-host/app/shared/atomicJsonFile', () => {
  const directories: string[] = []

  afterEach(() => {
    for (const directory of directories.splice(0))
      rmSync(directory, { recursive: true, force: true })
  })

  function workspace(): string {
    const root = mkdtempSync(join(tmpdir(), 'jamat-v3-atomic-'))
    directories.push(root)
    return root
  }

  it('creates a missing directory tree and rewrites a document', () => {
    const directory = join(workspace(), 'nested', 'deeper')
    const file = join(directory, 'host-state.json')

    AtomicJsonFile.ensureDirectory(directory)
    AtomicJsonFile.write(file, { schemaVersion: 1 })
    AtomicJsonFile.write(file, { schemaVersion: 2 })

    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ schemaVersion: 2 })
  })

  // The rename is what makes the write atomic, and it is also what must leave nothing behind: a
  // `.tmp` sibling per write would accumulate beside a document written on every resize.
  it('leaves no temporary sibling behind', () => {
    const directory = workspace()
    const file = join(directory, 'host-state.json')

    AtomicJsonFile.write(file, { schemaVersion: 1 })

    expect(readdirSync(directory)).toEqual(['host-state.json'])
  })

  /*
   * The whole point of writing through a temporary file. A write that dies part way must leave the
   * document that was there, because the alternative - a half-written file where a whole one was -
   * is what a reader would take for damage.
   */
  it('leaves the previous document whole when a write cannot finish', () => {
    const directory = workspace()
    const file = join(directory, 'host-state.json')
    AtomicJsonFile.write(file, { schemaVersion: 1 })
    // A directory at the temporary path: the write into it fails where a full disk would.
    mkdirSync(`${file}.tmp`)

    expect(() => AtomicJsonFile.write(file, { schemaVersion: 2 })).toThrow()

    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ schemaVersion: 1 })
  })

  /**
   * `file` opened by a second process without delete sharing, as a scanner opens it; with `holdMs` the
   * holder lets go by itself, because a synchronous write blocks the thread that would release it.
   */
  async function held(file: string, holdMs?: number): Promise<{ release: () => Promise<void> }> {
    const keep = holdMs === undefined ? '[Console]::ReadLine() | Out-Null' : `Start-Sleep -Milliseconds ${holdMs}`
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      `$f=[System.IO.File]::Open($env:JAMAT_V3_HELD_FILE,'Open','Read','Read'); try { [Console]::WriteLine('HELD'); ${keep} } finally { $f.Dispose() }`],
    { windowsHide: true, env: { ...process.env, JAMAT_V3_HELD_FILE: file }, stdio: ['pipe', 'pipe', 'pipe'] })
    const closed = new Promise<void>((resolve) => child.once('close', () => resolve()))
    await new Promise<void>((resolve, reject) => {
      child.once('error', reject)
      child.once('close', () => reject(new Error('File holder ended before becoming ready')))
      child.stdout.on('data', (data) => { if (String(data).includes('HELD')) resolve() })
    })
    return { release: async () => {
      if (holdMs === undefined) child.stdin.end('\n')
      await closed
    } }
  }

  const windowsOnly = process.platform === 'win32' ? '' : ' (skipped: Windows only, a held file refuses its replacement only there)'

  it.runIf(process.platform === 'win32')(`meets EPERM when it replaces a file another process holds open${windowsOnly}`, async () => {
    const file = join(workspace(), 'host-state.json')
    writeFileSync(file, '{"schemaVersion":1}')
    writeFileSync(`${file}.tmp`, '{"schemaVersion":2}')
    const holder = await held(file)
    try {
      expect(() => renameSync(`${file}.tmp`, file)).toThrow(expect.objectContaining({ code: 'EPERM' }))
    } finally { await holder.release() }
  })

  // The Host's boot write of its descriptor had no retry, so one scanner read at boot failed the Host.
  it.runIf(process.platform === 'win32')(`replaces a file another process holds once the hold ends${windowsOnly}`, async () => {
    const file = join(workspace(), 'host-state.json')
    AtomicJsonFile.write(file, { schemaVersion: 1 })
    const holder = await held(file, 500)
    try {
      AtomicJsonFile.write(file, { schemaVersion: 2 })
    } finally { await holder.release() }
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ schemaVersion: 2 })
  })

  /*
   * Writing a document used to end in two `icacls.exe` runs per call, on the main thread, on every
   * resize and every operation. This says it cannot come back - in this module or in ANY of the
   * five that write through it.
   *
   * Read off the source rather than mocked. A `vi.mock('node:child_process')` here applies to this
   * file's module graph, which is `atomicJsonFile.js` alone: the guard that stood here asserted
   * nothing, and stayed green with an `icacls` call re-introduced in any of the writers below.
   */
  it('spawns no process, in this module or in the five that write through it', () => {
    const appRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
    const writers = [
      'shared/atomicJsonFile.ts',
      'sessions/sessionStore.ts',
      'config/configIdentityStore.ts',
      'hostRuntime/hostLog.ts',
      'hostRuntime/hostProcessLock.ts',
      'hostRuntime/hostDescriptorStore.ts',
    ]

    for (const writer of writers) {
      const path = join(appRoot, writer)
      expect(existsSync(path), writer).toBe(true)
      const source = readFileSync(path, 'utf8')
      expect(source, writer).not.toContain('child_process')
      expect(source, writer).not.toContain('icacls')
    }
  })
})
