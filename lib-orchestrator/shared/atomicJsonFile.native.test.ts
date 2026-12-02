import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { AtomicJsonFile } from './atomicJsonFile'
import { WindowsFileHolder } from './fixtures/windowsFileHolder'
import { WindowsHeldFile } from './windowsHeldFile'

const skipped = process.platform === 'win32' ? null : 'Windows only: another process holding a file refuses its replacement only on Windows'

describe.skipIf(skipped !== null)(`lib-orchestrator/shared/atomicJsonFile on a real held file${skipped === null ? '' : ` (skipped: ${skipped})`}`, () => {
  const directories: string[] = []

  afterEach(() => {
    vi.restoreAllMocks()
    for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
  })

  function directory(): string {
    const created = mkdtempSync(join(tmpdir(), 'jamat-atomic-held-'))
    directories.push(created)
    return created
  }

  it('meets EPERM when it replaces a file another process holds open', async () => {
    const file = join(directory(), 'state.json')
    writeFileSync(file, '{"old":true}')
    writeFileSync(`${file}.tmp`, '{"new":true}')
    const release = await WindowsFileHolder.hold(file)
    try {
      expect(() => renameSync(`${file}.tmp`, file)).toThrow(expect.objectContaining({ code: 'EPERM' }))
    } finally { await release() }
    expect(readFileSync(file, 'utf8')).toBe('{"old":true}')
  })

  it('retries the replacement the holder refused and writes once the hold ends', async () => {
    const file = join(directory(), 'state.json')
    writeFileSync(file, '{"old":true}')
    const refusals: unknown[] = []
    let refused!: () => void
    const firstRefusal = new Promise<void>((resolve) => { refused = resolve })
    const retried = WindowsHeldFile.retried.bind(WindowsHeldFile)
    vi.spyOn(WindowsHeldFile, 'retried').mockImplementation((operation) => retried(async () => {
      try { return await operation() }
      catch (error) {
        refusals.push(error)
        refused()
        throw error
      }
    }))
    const release = await WindowsFileHolder.hold(file)
    let failure: Promise<unknown>
    try {
      failure = AtomicJsonFile.writeAsync(file, { new: true }).then(() => null, (error: unknown) => error)
      await firstRefusal
    } finally { await release() }
    expect(await failure).toBeNull()
    expect(refusals[0]).toMatchObject({ code: 'EPERM' })
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ new: true })
  })
})
