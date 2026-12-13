import { existsSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { lstat, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { WindowsFileHolder } from './fixtures/windowsFileHolder'
import { TreeRemoval, type TreeRemovalHeld } from './treeRemoval'

const skipped = process.platform === 'win32' ? null : 'Windows only: another process holding a file refuses its deletion only on Windows'

describe.skipIf(skipped !== null)(`lib-orchestrator/shared/treeRemoval on a real held file${skipped === null ? '' : ` (skipped: ${skipped})`}`, () => {
  const directories: string[] = []

  afterEach(() => {
    for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
  })

  /** `<root>/tree/deep/held.txt` beside `<root>/tree/free.txt`. */
  function tree(): { root: string; held: string } {
    const root = mkdtempSync(join(tmpdir(), 'jamat-tree-held-'))
    directories.push(root)
    mkdirSync(join(root, 'tree', 'deep'), { recursive: true })
    writeFileSync(join(root, 'tree', 'free.txt'), 'free\n')
    writeFileSync(join(root, 'tree', 'deep', 'held.txt'), 'held\n')
    return { root, held: join(root, 'tree', 'deep', 'held.txt') }
  }

  it('meets EBUSY when it unlinks or removes a file another process holds open', async () => {
    const { root, held } = tree()
    const release = await WindowsFileHolder.hold(held)
    try {
      expect(() => unlinkSync(held)).toThrow(expect.objectContaining({ code: 'EBUSY' }))
      await expect(rm(join(root, 'tree'), { recursive: true, force: true })).rejects.toMatchObject({ code: 'EBUSY' })
    } finally { await release() }
    expect(existsSync(held)).toBe(true)
  })

  it('names the held file while it retries the directory, and removes the tree once the hold ends', async () => {
    const { root, held } = tree()
    const refusals: TreeRemovalHeld[] = []
    let refused!: () => void
    const firstRefusal = new Promise<void>((resolve) => { refused = resolve })
    const release = await WindowsFileHolder.hold(held)
    let failure: Promise<unknown>
    try {
      failure = TreeRemoval.over({ rm, readdir, lstat }, { attempts: 40, delayMilliseconds: 50 })(join(root, 'tree'), (progress) => {
        if (progress.held === undefined) return
        refusals.push(progress.held)
        refused()
      }).then(() => null, (error: unknown) => error)
      await firstRefusal
    } finally { await release() }
    expect(await failure).toBeNull()
    expect(refusals[0]).toMatchObject({ path: held, code: 'EBUSY', attempt: 1 })
    expect(existsSync(join(root, 'tree'))).toBe(false)
  })
})
