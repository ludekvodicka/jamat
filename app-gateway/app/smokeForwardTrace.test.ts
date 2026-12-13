import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import type { ProcessMessage } from '../../lib-orchestrator/shared/processWire.types'
import { SmokeForwardTrace } from './smokeForwardTrace'

test('private file receipt contains correlation only and ignores other private messages', () => {
  const directory = mkdtempSync(join(tmpdir(), 'gateway-forward-'))
  try {
    SmokeForwardTrace.sent({ type: 'heartbeat', seq: 1 }, directory)
    SmokeForwardTrace.sent({ type: 'call', id: 1, target: 'other', method: 'execute', args: [] }, directory)
    SmokeForwardTrace.sent({ type: 'call', id: 2, target: 'peer-work', method: 'view', args: [] }, directory)
    expect(readdirSync(directory)).toStrictEqual([])
    SmokeForwardTrace.sent({ type: 'call', id: 3, target: 'peer-work', method: 'execute', args: [
      { connectionId: 'connection', remoteIdentity: { privateKey: 'NEVER-PRINT' } },
      { requestId: 'request', operation: 'projects.list', body: { token: 'NEVER-PRINT' } },
    ] } satisfies ProcessMessage, directory)
    const text = readFileSync(join(directory, 'latency-forward.jsonl'), 'utf8')
    expect(text.endsWith('\n')).toBeTruthy()
    const lines = text.trim().split('\n')
    expect(lines.length).toBe(1)
    const value = JSON.parse(lines[0]!)
    expect(Object.keys(value).sort()).toStrictEqual(['at', 'connectionId', 'kind', 'operation', 'pid', 'requestId'])
    expect(value.kind).toBe('forward')
    expect(value.connectionId).toBe('connection')
    expect(value.requestId).toBe('request')
    expect(value.operation).toBe('projects.list')
    expect(value.pid).toBe(process.pid)
    expect(Number.isFinite(value.at) && value.at > 0).toBeTruthy()
    expect(!text.includes('NEVER-PRINT')).toBeTruthy()
  } finally { rmSync(directory, { recursive: true, force: true }) }
})
