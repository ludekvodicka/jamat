import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { JsonRpcError, JsonRpcLines, type JsonRpcLinesBreak } from './jsonRpcLines'

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 10))

/** Both ends of one connection: what the client wrote, and a way to write as the peer. */
function connection(): {
  lines: JsonRpcLines; sent: Record<string, unknown>[]; peer(message: unknown): void; raw(text: string | Buffer): void
  notifications: { method: string; params: unknown }[]; breaks: JsonRpcLinesBreak[]; stdout: PassThrough
} {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const sent: Record<string, unknown>[] = []
  let pending = ''
  stdin.on('data', (chunk: Buffer) => {
    pending += chunk.toString('utf8')
    for (let newline = pending.indexOf('\n'); newline !== -1; newline = pending.indexOf('\n')) {
      sent.push(JSON.parse(pending.slice(0, newline)) as Record<string, unknown>)
      pending = pending.slice(newline + 1)
    }
  })
  const notifications: { method: string; params: unknown }[] = []
  const breaks: JsonRpcLinesBreak[] = []
  const lines = JsonRpcLines.start({ stdin, stdout }, {
    notification: (method, params) => notifications.push({ method, params }),
    broken: (problem) => breaks.push(problem),
  })
  return { lines, sent, notifications, breaks, stdout, peer: (message) => stdout.write(`${JSON.stringify(message)}\n`), raw: (text) => stdout.write(text) }
}

describe('JsonRpcLines', () => {
  it('numbers its requests and settles each by its own id, also across split chunks', async () => {
    const it_ = connection()
    const first = it_.lines.request('initialize', { a: 1 })
    const second = it_.lines.request('thread/start', {})
    await flush()
    expect(it_.sent).toEqual([{ jsonrpc: '2.0', id: 1, method: 'initialize', params: { a: 1 } }, { jsonrpc: '2.0', id: 2, method: 'thread/start', params: {} }])
    const answer = JSON.stringify({ jsonrpc: '2.0', id: 2, result: { thread: 't' } })
    it_.raw(answer.slice(0, 10))
    it_.raw(`${answer.slice(10)}\r\n${JSON.stringify({ id: 1, result: 'ok' })}\n`)
    expect(await second).toEqual({ thread: 't' })
    expect(await first).toBe('ok')
  })

  it('rejects an error answer with its code and names the method', async () => {
    const it_ = connection()
    const request = it_.lines.request('getAuthStatus', {})
    it_.peer({ id: 1, error: { code: -32600, message: 'bad' } })
    const error = await request.catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(JsonRpcError)
    expect(error).toMatchObject({ code: -32600, message: 'getAuthStatus: bad' })
  })

  it('times a request out after its limit, and a null limit waits', async () => {
    const it_ = connection()
    const timed = it_.lines.request('thread/start', {}, 20).catch((caught: unknown) => caught)
    const waiting = it_.lines.request('session/prompt', {}, null)
    expect(await timed).toMatchObject({ code: null, message: 'thread/start got no answer within 20 ms' })
    it_.peer({ id: 2, result: { stopReason: 'end_turn' } })
    expect(await waiting).toEqual({ stopReason: 'end_turn' })
  })

  it('answers the peer through a handler, and method-not-found or the error without one', async () => {
    const it_ = connection()
    it_.lines.onRequest('item/commandExecution/requestApproval', async (params) => ({ decision: (params as { command: string }).command === 'ls' ? 'accept' : 'decline' }))
    it_.lines.onRequest('fails', () => { throw new Error('no') })
    it_.peer({ jsonrpc: '2.0', id: 'a1', method: 'item/commandExecution/requestApproval', params: { command: 'ls' } })
    it_.peer({ jsonrpc: '2.0', id: 7, method: 'item/tool/requestUserInput', params: {} })
    it_.peer({ jsonrpc: '2.0', id: 8, method: 'fails', params: {} })
    await flush()
    expect(it_.sent).toHaveLength(3)
    expect(it_.sent).toEqual(expect.arrayContaining([
      { jsonrpc: '2.0', id: 'a1', result: { decision: 'accept' } },
      { jsonrpc: '2.0', id: 7, error: { code: JsonRpcLines.methodNotFoundConst, message: 'Method not found: item/tool/requestUserInput' } },
      { jsonrpc: '2.0', id: 8, error: { code: JsonRpcLines.internalErrorConst, message: 'no' } },
    ]))
  })

  it('hands every notification on and skips a line that is not JSON', async () => {
    const it_ = connection()
    it_.raw('WARNING: not a message\n')
    it_.peer({ jsonrpc: '2.0', method: 'turn/completed', params: { turn: { status: 'completed' } } })
    it_.peer({ jsonrpc: '2.0', method: 'some/unknown', params: null })
    await flush()
    expect(it_.notifications).toEqual([{ method: 'turn/completed', params: { turn: { status: 'completed' } } }, { method: 'some/unknown', params: null }])
    expect(it_.breaks).toEqual([])
  })

  it('breaks on a line over 1 MiB and rejects what was open', async () => {
    const it_ = connection()
    const request = it_.lines.request('turn/start', {}, null).catch((caught: unknown) => caught)
    it_.raw(Buffer.alloc(JsonRpcLines.lineBytesConst / 2, 0x61))
    it_.raw(Buffer.alloc(JsonRpcLines.lineBytesConst / 2 + 1, 0x61))
    expect(await request).toMatchObject({ code: null, message: `turn/start: The process wrote a line longer than ${JsonRpcLines.lineBytesConst} bytes` })
    expect(it_.breaks).toEqual([{ kind: 'line-too-long', detail: `The process wrote a line longer than ${JsonRpcLines.lineBytesConst} bytes` }])
    it_.peer({ jsonrpc: '2.0', method: 'turn/completed', params: {} })
    await flush()
    expect(it_.notifications).toEqual([])
  })

  it('reports the end of the output once and refuses a request after it', async () => {
    const it_ = connection()
    const open = it_.lines.request('initialize', {}).catch((caught: unknown) => caught)
    it_.stdout.end()
    expect(await open).toMatchObject({ code: null, message: 'initialize: The output of the process ended' })
    expect(it_.breaks).toEqual([{ kind: 'closed', detail: 'The output of the process ended' }])
    expect(await it_.lines.request('initialize', {}).catch((caught: unknown) => caught)).toMatchObject({ message: 'initialize: the process no longer answers' })
  })
})
