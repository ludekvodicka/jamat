import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
} from 'node:fs'
import { spawn, type ChildProcess } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { AtomicJsonFile } from './atomicJsonFile'

describe('lib-orchestrator/shared/atomicJsonFile', () => {
  const roots: string[] = []

  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
  })

  it.skipIf(process.platform !== 'win32')('replaces a document another program holds without delete sharing once it is released', async () => {
    const root = AtomicJsonFileHoldTest.root(roots), file = join(root, 'document.json'), ready = join(root, 'held.ready')
    AtomicJsonFile.write(file, { value: 'old' })
    const holder = AtomicJsonFileHoldTest.hold(file, ready, 400)
    try {
      await vi.waitFor(() => expect(existsSync(ready)).toBe(true), { timeout: 15_000, interval: 20 })
      const started = Date.now()
      AtomicJsonFile.write(file, { value: 'new' })
      expect(Date.now() - started).toBeGreaterThanOrEqual(100)
      expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ value: 'new' })
      expect(readdirSync(root).sort()).toEqual(['document.json', 'held.ready'])
    } finally { await AtomicJsonFileHoldTest.exited(holder) }
  }, 30_000)
})

class AtomicJsonFileHoldTest {
  /** A second process opens the file for reading without delete sharing, as a real-time scanner does. */
  static hold(file: string, ready: string, milliseconds: number): ChildProcess {
    const script = `$f = [IO.File]::Open('${file}', 'Open', 'Read', 'Read'); [IO.File]::WriteAllText('${ready}', ''); Start-Sleep -Milliseconds ${milliseconds}; $f.Dispose()`
    return spawn(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe'),
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { windowsHide: true, stdio: 'ignore' })
  }

  static async exited(child: ChildProcess): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) return
    await new Promise((resolve) => child.once('exit', resolve))
  }

  static root(roots: string[]): string {
    const root = mkdtempSync(join(tmpdir(), 'jamat-v3-atomic-json-'))
    roots.push(root)
    return root
  }
}
