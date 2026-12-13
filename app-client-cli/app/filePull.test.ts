import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { RemoteControlResponse } from '../../lib-orchestrator/remoteControl/remoteControlApi.types'
import { RemoteControlConst, RemoteControlFilesConst } from '../../lib-orchestrator/remoteControl/remoteControlProtocol'
import { FilePull } from './filePull'

describe('FilePull', () => {
  let to: string
  const sources: Record<string, Buffer> = {}
  const reads: { path: string; offset: number; length: number }[] = []

  beforeEach(() => {
    to = join(mkdtempSync(join(tmpdir(), 'jamat-v3-file-pull-')), 'target')
    reads.length = 0
  })

  afterEach(() => rmSync(join(to, '..'), { recursive: true, force: true }))

  const sha = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex')
  const entry = (name: string, content: string | Buffer, overrides?: Record<string, unknown>) => {
    const bytes = Buffer.isBuffer(content) ? content : Buffer.from(content)
    sources[`S:/src/${name}`] = bytes
    return { name, path: `S:/src/${name}`, size: bytes.length, version: `v-${name}`, sha256: sha(bytes), ...overrides }
  }
  const listing = (files: unknown[], skipped: unknown[] = []) => ({ sessionId: 'session-1', directory: 'S:/src', pattern: '*', files, skipped, totalBytes: 0 })
  const answer = (value: unknown): RemoteControlResponse =>
    ({ protocol: RemoteControlConst.protocol, requestId: 'r', operation: 'files.read', operationId: null, ok: true, value }) as unknown as RemoteControlResponse
  const source = (tamper?: (chunk: Record<string, unknown>) => Record<string, unknown>) => new FilePull({
    read: async (request) => {
      reads.push({ path: request.path, offset: request.offset, length: request.length })
      const bytes = sources[request.path].subarray(request.offset, request.offset + request.length)
      const chunk = { sessionId: 'session-1', path: request.path, version: request.version, offset: request.offset, length: bytes.length,
        totalSize: sources[request.path].length, eof: request.offset + bytes.length >= sources[request.path].length, base64: bytes.toString('base64') }
      return answer(tamper === undefined ? chunk : tamper(chunk))
    },
  })

  it('writes every listed file into the target directory in chunks and reports path, size and hash', async () => {
    const large = Buffer.alloc(RemoteControlFilesConst.chunkBytesConst + 10, 7)
    const result = await source().pull(listing([entry('a.png', 'one'), entry('large.bin', large), entry('empty.txt', '')]), to, false)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value.files.map((file) => [file.name, file.state, file.size, file.sha256])).toEqual([
      ['a.png', 'written', 3, sha(Buffer.from('one'))],
      ['large.bin', 'written', large.length, sha(large)],
      ['empty.txt', 'written', 0, sha(Buffer.alloc(0))],
    ])
    expect(readFileSync(join(to, 'large.bin')).equals(large)).toBe(true)
    expect(reads.filter((read) => read.path.endsWith('large.bin')).map((read) => read.offset)).toEqual([0, RemoteControlFilesConst.chunkBytesConst])
    expect(FilePull.outcomeOf(result.value).ok).toBe(true)
  })

  it('keeps an existing file without --overwrite and replaces it with it', async () => {
    const first = await source().pull(listing([entry('a.png', 'one')]), to, false)
    if (!first.ok) throw new Error(first.error.detail)
    writeFileSync(join(to, 'a.png'), 'local')
    const kept = await source().pull(listing([entry('a.png', 'one')]), to, false)
    expect(kept.ok && kept.value.files[0].state).toBe('exists')
    expect(readFileSync(join(to, 'a.png'), 'utf8')).toBe('local')
    expect(kept.ok && FilePull.outcomeOf(kept.value)).toMatchObject({ ok: false, error: { code: 'conflict' } })
    const replaced = await source().pull(listing([entry('a.png', 'one')]), to, true)
    expect(replaced.ok && replaced.value.files[0].state).toBe('written')
    expect(readFileSync(join(to, 'a.png'), 'utf8')).toBe('one')
    expect(readdirSync(to)).toEqual(['a.png'])
  })

  it('refuses names that could leave the target directory or address a device, and duplicates', async () => {
    const result = await source().pull(listing([entry('..', 'x'), entry('a/b.png', 'x'), entry('..\\up.png', 'x'),
      entry('nul.txt', 'x'), entry('c:evil', 'x'), entry('ok.png', 'x'), entry('OK.png', 'x')]), to, false)
    if (!result.ok) throw new Error(result.error.detail)
    expect(result.value.files.map((file) => [file.name, file.state])).toEqual([
      ['..', 'failed'], ['a/b.png', 'failed'], ['..\\up.png', 'failed'], ['nul.txt', 'failed'], ['c:evil', 'failed'],
      ['ok.png', 'written'], ['OK.png', process.platform === 'win32' ? 'failed' : 'written'],
    ])
    expect(existsSync(join(to, '..', 'up.png'))).toBe(false)
  })

  it('removes a file whose bytes do not hash to the listed value, or whose chunk does not fit the request', async () => {
    const changed = await source((chunk) => ({ ...chunk, base64: Buffer.from('two').toString('base64') })).pull(listing([entry('a.png', 'one')]), to, false)
    expect(changed.ok && changed.value.files[0]).toMatchObject({ state: 'failed', detail: expect.stringContaining('changed') })
    const shifted = await source((chunk) => ({ ...chunk, offset: 1 })).pull(listing([entry('b.png', 'one')]), to, true)
    expect(shifted.ok && shifted.value.files[0]).toMatchObject({ state: 'failed', detail: expect.stringContaining('invalid chunk') })
    expect(readdirSync(to)).toEqual([])
  })

  it('stops after a transport failure and reports the rest as not attempted', async () => {
    const pull = new FilePull({ read: async () => ({ protocol: RemoteControlConst.protocol, requestId: 'r', operation: 'files.read',
      operationId: null, ok: false, error: { code: 'unavailable', detail: 'Remote AppClientUI disconnected' } }) as RemoteControlResponse })
    const result = await pull.pull(listing([entry('a.png', 'one'), entry('b.png', 'two')]), to, false)
    if (!result.ok) throw new Error(result.error.detail)
    expect(result.value.files.map((file) => [file.state, file.detail])).toEqual([
      ['failed', 'Remote AppClientUI disconnected'],
      ['failed', 'Not attempted: Remote AppClientUI disconnected'],
    ])
    expect(readdirSync(to)).toEqual([])
    expect(FilePull.outcomeOf(result.value)).toMatchObject({ ok: false, error: { code: 'operation-failed' } })
  })

  it('reports files the source skipped and refuses a listing outside the protocol limits', async () => {
    const skipped = await source().pull(listing([], [{ name: 'big.iso', path: 'S:/src/big.iso', size: 1e9, reason: 'too-large' }]), to, false)
    expect(skipped.ok && skipped.value.files).toMatchObject([{ name: 'big.iso', state: 'too-large', path: null }])
    expect(await source().pull(listing([entry('x.png', 'x', { size: RemoteControlFilesConst.fileBytesMaxConst + 1 })]), to, false))
      .toMatchObject({ ok: false, error: { code: 'operation-failed' } })
    expect(await source().pull(listing([entry('x.png', 'x', { sha256: 'nope' })]), to, false))
      .toMatchObject({ ok: false, error: { code: 'operation-failed' } })
  })
})
