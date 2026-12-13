import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync, truncateSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, parse } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { RemoteControlFiles } from './remoteControlFiles'
import { RemoteControlFilesConst } from './remoteControlProtocol'

describe('RemoteControlFiles', () => {
  let root: string
  let files: RemoteControlFiles

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'jamat-v3-remote-files-'))
    mkdirSync(join(root, 'work', 'shots', 'nested'), { recursive: true })
    writeFileSync(join(root, 'work', 'shots', 'navod-1.png'), 'one')
    writeFileSync(join(root, 'work', 'shots', 'navod-2.png'), 'second')
    writeFileSync(join(root, 'work', 'shots', 'other.txt'), 'other')
    files = new RemoteControlFiles({
      workingContext: async (sessionId) => sessionId === 'session-1'
        ? { ok: true, value: { cwd: join(root, 'work') } }
        : { ok: false, detail: `Unknown session ${sessionId}` },
    })
  })

  afterEach(() => rmSync(root, { recursive: true, force: true }))

  const sha = (text: string): string => createHash('sha256').update(text).digest('hex')

  it('lists the files a last-segment pattern matches, sorted, with size and hash', async () => {
    const listed = await files.list('session-1', join(root, 'work', 'shots', 'navod-*.png'))
    expect(listed.ok).toBe(true)
    if (!listed.ok) return
    expect(listed.value.pattern).toBe('navod-*.png')
    expect(listed.value.files.map((file) => [file.name, file.size, file.sha256])).toEqual([
      ['navod-1.png', 3, sha('one')],
      ['navod-2.png', 6, sha('second')],
    ])
    expect(listed.value.totalBytes).toBe(9)
    expect(listed.value.skipped).toEqual([])
  })

  it('resolves a relative path against the session working directory and lists a directory without its subdirectories', async () => {
    const listed = await files.list('session-1', 'shots')
    expect(listed.ok && listed.value.files.map((file) => file.name)).toEqual(['navod-1.png', 'navod-2.png', 'other.txt'])
  })

  it('lists one named file', async () => {
    const listed = await files.list('session-1', 'shots/other.txt')
    expect(listed.ok && listed.value.files.map((file) => file.name)).toEqual(['other.txt'])
  })

  it('treats only * and ? as special in a pattern', async () => {
    writeFileSync(join(root, 'work', 'shots', 'a+b(1).txt'), 'x')
    writeFileSync(join(root, 'work', 'shots', 'aab(1).txt'), 'x')
    const listed = await files.list('session-1', 'shots/a+b(?).txt')
    expect(listed.ok && listed.value.files.map((file) => file.name)).toEqual(['a+b(1).txt'])
  })

  it('refuses a pattern outside the last segment, an unknown session and a pattern that matches nothing', async () => {
    expect(await files.list('session-1', 'sho*/navod-1.png')).toMatchObject({ ok: false, error: { code: 'invalid-request' } })
    expect(await files.list('session-2', 'shots')).toMatchObject({ ok: false, error: { code: 'not-found' } })
    expect(await files.list('session-1', 'shots/*.jpg')).toMatchObject({ ok: false, error: { code: 'not-found' } })
  })

  it('lists a file over the per-file limit as skipped and never reads it', async () => {
    const large = join(root, 'work', 'shots', 'large.bin')
    writeFileSync(large, '')
    truncateSync(large, RemoteControlFilesConst.fileBytesMaxConst + 1)
    const listed = await files.list('session-1', 'shots/large.bin')
    expect(listed).toMatchObject({ ok: true, value: { files: [], skipped: [{ name: 'large.bin', reason: 'too-large' }] } })
    expect(await files.read('session-1', { path: large, version: 'any', offset: 0, length: 1 }))
      .toMatchObject({ ok: false, error: { code: 'invalid-request' } })
  })

  it('refuses a listing of more files than one pull takes', async () => {
    mkdirSync(join(root, 'work', 'many'))
    for (let index = 0; index <= RemoteControlFilesConst.filesMaxConst; index++)
      writeFileSync(join(root, 'work', 'many', `f${index}.txt`), '')
    expect(await files.list('session-1', 'many')).toMatchObject({ ok: false, error: { code: 'invalid-request' } })
  })

  it('reads a listed file in chunks and refuses a changed version and an offset past the end', async () => {
    const listed = await files.list('session-1', 'shots/navod-2.png')
    if (!listed.ok) throw new Error(listed.error.detail)
    const [file] = listed.value.files
    const first = await files.read('session-1', { path: file.path, version: file.version, offset: 0, length: 4 })
    expect(first).toMatchObject({ ok: true, value: { offset: 0, length: 4, totalSize: 6, eof: false } })
    const rest = await files.read('session-1', { path: file.path, version: file.version, offset: 4, length: 4 })
    expect(rest).toMatchObject({ ok: true, value: { offset: 4, length: 2, eof: true } })
    if (!first.ok || !rest.ok) return
    expect(Buffer.concat([Buffer.from(first.value.base64, 'base64'), Buffer.from(rest.value.base64, 'base64')]).toString()).toBe('second')
    expect(await files.read('session-1', { path: file.path, version: file.version, offset: 6, length: 1 }))
      .toMatchObject({ ok: false, error: { code: 'invalid-request' } })
    writeFileSync(file.path, 'changed!')
    utimesSync(file.path, new Date(), new Date(Date.now() + 5_000))
    expect(await files.read('session-1', { path: file.path, version: file.version, offset: 0, length: 4 }))
      .toMatchObject({ ok: false, error: { code: 'conflict', data: { sourceCode: 'changed' } } })
  })

  const otherRoot = ['C:\\', 'D:\\', 'Q:\\', 'Z:\\'].find((candidate) => process.platform === 'win32'
    && existsSync(candidate) && candidate.toLowerCase() !== parse(tmpdir()).root.toLowerCase())

  it.skipIf(otherRoot === undefined)('refuses a path outside the filesystem root of the session', async () => {
    expect(await files.list('session-1', otherRoot!)).toMatchObject({ ok: false, error: { code: 'forbidden' } })
    expect(await files.read('session-1', { path: otherRoot!, version: 'v', offset: 0, length: 1 }))
      .toMatchObject({ ok: false, error: { code: 'forbidden' } })
  })
})
