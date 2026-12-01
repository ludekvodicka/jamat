import fs, { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { FlushedFile } from './flushedFile'

describe('lib-orchestrator/shared/flushedFile', () => {
  const roots: string[] = []

  afterEach(() => {
    vi.restoreAllMocks()
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
  })

  it('flushes a UTF-8 text to the disk before it returns', () => {
    const root = mkdtempSync(join(tmpdir(), 'jamat-v3-flushed-file-'))
    roots.push(root)
    const file = join(root, 'document.json')
    const fsync = vi.spyOn(fs, 'fsyncSync')

    FlushedFile.writeSync(file, '{"název":"žluťoučký"}')

    expect(fsync).toHaveBeenCalledOnce()
    expect(readFileSync(file, 'utf8')).toBe('{"název":"žluťoučký"}')
  })
})
