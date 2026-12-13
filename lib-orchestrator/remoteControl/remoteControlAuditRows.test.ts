import { describe, expect, it } from 'vitest'
import type { RemoteControlResponse } from './remoteControlApi.types'
import { RemoteControlAuditRows } from './remoteControlAuditRows'
import { RemoteControlConst } from './remoteControlProtocol'

describe('RemoteControlAuditRows', () => {
  const caller = { callerId: 'peer', callerKind: 'remote-peer' as const }
  const session = { kind: 'sessionId', sessionId: 'session-1' }

  it('records the proven directory and sizes of a file listing, never the hashes', () => {
    const response = { protocol: RemoteControlConst.protocol, requestId: 'r1', operation: 'files.list', operationId: null, ok: true,
      value: { sessionId: 'session-1', directory: 'Q:/shots', pattern: '*.png', totalBytes: 9, skipped: [],
        files: [{ name: 'a.png', path: 'Q:/shots/a.png', size: 9, version: 'v', sha256: 'f'.repeat(64) }] } } as unknown as RemoteControlResponse
    const row = RemoteControlAuditRows.control(1, 'peer-control', { body: { session, path: 'shots/*.png' } }, response, caller)
    expect(row.target).toEqual({ sessionId: 'session-1', path: 'Q:/shots', pattern: '*.png', fileCount: 1, totalBytes: 9 })
    expect(JSON.stringify(row)).not.toContain('f'.repeat(64))
  })

  it('records the proven path and range of a read, never its bytes', () => {
    const response = { protocol: RemoteControlConst.protocol, requestId: 'r2', operation: 'files.read', operationId: null, ok: true,
      value: { sessionId: 'session-1', path: 'Q:/shots/a.png', version: 'v', offset: 0, length: 6, totalSize: 6, eof: true,
        base64: Buffer.from('SECRET').toString('base64') } } as unknown as RemoteControlResponse
    const row = RemoteControlAuditRows.control(1, 'peer-control', { body: { session, path: 'shots/a.png' } }, response, caller)
    expect(row.target).toEqual({ sessionId: 'session-1', path: 'Q:/shots/a.png', offset: 0, length: 6 })
    expect(JSON.stringify(row)).not.toContain(Buffer.from('SECRET').toString('base64'))
  })
})
