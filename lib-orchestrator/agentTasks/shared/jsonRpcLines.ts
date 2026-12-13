import type { Readable, Writable } from 'node:stream'
import { ErrorText } from '../../shared/errorText'
import { JsonShape } from '../../shared/jsonShape'

export type JsonRpcId = number | string

/** A refused or unanswered request: `code` is the peer's error code, null when no answer came. */
export class JsonRpcError extends Error {
  readonly code: number | null
  readonly data: unknown

  constructor(code: number | null, message: string, data?: unknown) {
    super(message)
    this.name = 'JsonRpcError'
    this.code = code
    this.data = data
  }
}

/** Why the stream stopped carrying messages; every open request is rejected before it is reported. */
export type JsonRpcLinesBreak = { kind: 'line-too-long' | 'closed'; detail: string }

export interface JsonRpcLinesOptions {
  /** Every notification, by method; a method the caller does not know is the caller's to skip. */
  notification(method: string, params: unknown): void
  /** Called once, when the stream broke or ended. */
  broken(problem: JsonRpcLinesBreak): void
}

export type JsonRpcRequestHandler = (params: unknown) => unknown

interface JsonRpcPending {
  method: string
  resolve(result: unknown): void
  reject(error: JsonRpcError): void
  timer: ReturnType<typeof setTimeout> | null
}

/**
 * Newline-delimited JSON-RPC 2.0 over a child's stdio, the protocol of `codex app-server` and of
 * `agy acp` (D5). It numbers the requests it sends, answers the peer's requests through the
 * handlers the driver registers, and hands every notification on. A line is bounded: `readline`
 * would grow one string without limit in the orchestrator, so the bytes are split here and a line
 * past the cap breaks the stream. A line that is not JSON is skipped.
 */
export class JsonRpcLines {
  static readonly lineBytesConst = 1_048_576
  static readonly timeoutMillisecondsConst = 10_000
  static readonly methodNotFoundConst = -32601
  static readonly internalErrorConst = -32603
  private readonly stdin: Writable
  private readonly options: JsonRpcLinesOptions
  private readonly pending: Map<JsonRpcId, JsonRpcPending>
  private readonly handlers: Map<string, JsonRpcRequestHandler>
  private chunks: Buffer[]
  private buffered: number
  private nextId: number
  private ended: boolean

  private constructor(stdin: Writable, options: JsonRpcLinesOptions) {
    this.stdin = stdin
    this.options = options
    this.pending = new Map()
    this.handlers = new Map()
    this.chunks = []
    this.buffered = 0
    this.nextId = 1
    this.ended = false
  }

  static start(streams: { stdin: Writable; stdout: Readable }, options: JsonRpcLinesOptions): JsonRpcLines {
    const lines = new JsonRpcLines(streams.stdin, options)
    streams.stdout.on('data', (chunk: Buffer | string) => lines.receive(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk))
    streams.stdout.once('end', () => lines.end({ kind: 'closed', detail: 'The output of the process ended' }))
    streams.stdout.once('close', () => lines.end({ kind: 'closed', detail: 'The output of the process closed' }))
    // A write into a pipe the process closed surfaces here; the request it belonged to is rejected by the break.
    streams.stdin.on('error', (error) => lines.end({ kind: 'closed', detail: `The input of the process failed: ${ErrorText.of(error)}` }))
    return lines
  }

  /** Resolves with the result, rejects with a `JsonRpcError`; `timeoutMilliseconds: null` waits for as long as the turn takes. */
  request(method: string, params: unknown, timeoutMilliseconds: number | null = JsonRpcLines.timeoutMillisecondsConst): Promise<unknown> {
    if (this.ended) return Promise.reject(new JsonRpcError(null, `${method}: the process no longer answers`))
    const id = this.nextId++
    return new Promise<unknown>((resolve, reject) => {
      const timer = timeoutMilliseconds === null ? null : setTimeout(() => {
        this.pending.delete(id)
        reject(new JsonRpcError(null, `${method} got no answer within ${timeoutMilliseconds} ms`))
      }, timeoutMilliseconds)
      // Registered before the write: a peer on a fast pipe answers inside it.
      this.pending.set(id, { method, resolve, reject, timer })
      this.write({ jsonrpc: '2.0', id, method, params })
    })
  }

  notify(method: string, params: unknown): void {
    if (!this.ended) this.write({ jsonrpc: '2.0', method, params })
  }

  /** The peer's requests of `method`; a request without a handler is answered method-not-found. */
  onRequest(method: string, handler: JsonRpcRequestHandler): void {
    this.handlers.set(method, handler)
  }

  /** Stops reading and rejects every open request; the process itself is the caller's. */
  close(): void {
    this.end({ kind: 'closed', detail: 'The connection was closed' })
  }

  private receive(chunk: Buffer): void {
    if (this.ended) return
    let start = 0
    for (let newline = chunk.indexOf(0x0a); newline !== -1; newline = chunk.indexOf(0x0a, start)) {
      const part = chunk.subarray(start, newline)
      if (this.buffered + part.length > JsonRpcLines.lineBytesConst) return this.tooLong()
      const line = this.chunks.length === 0 ? part : Buffer.concat([...this.chunks, part])
      this.chunks = []
      this.buffered = 0
      this.line(line.toString('utf8').trim())
      if (this.ended) return
      start = newline + 1
    }
    const rest = chunk.subarray(start)
    if (rest.length === 0) return
    if (this.buffered + rest.length > JsonRpcLines.lineBytesConst) return this.tooLong()
    this.chunks.push(rest)
    this.buffered += rest.length
  }

  private tooLong(): void {
    this.end({ kind: 'line-too-long', detail: `The process wrote a line longer than ${JsonRpcLines.lineBytesConst} bytes` })
  }

  private line(text: string): void {
    if (text === '') return
    let parsed: unknown
    try { parsed = JSON.parse(text) }
    catch { return }
    const message = JsonShape.record(parsed)
    if (message === null) return
    const id = message.id
    const method = message.method
    const hasId = typeof id === 'number' || typeof id === 'string'
    if (typeof method === 'string') {
      if (hasId) void this.answer(id, method, message.params)
      else this.options.notification(method, message.params)
    } else if (hasId) this.settle(id, message)
  }

  private settle(id: JsonRpcId, message: Record<string, unknown>): void {
    const request = this.pending.get(id)
    if (request === undefined) return
    this.pending.delete(id)
    if (request.timer !== null) clearTimeout(request.timer)
    const error = JsonShape.record(message.error)
    if (error === null) request.resolve(message.result)
    else request.reject(new JsonRpcError(typeof error.code === 'number' ? error.code : null,
      `${request.method}: ${typeof error.message === 'string' && error.message !== '' ? error.message : 'the peer refused it'}`, error.data))
  }

  private async answer(id: JsonRpcId, method: string, params: unknown): Promise<void> {
    const handler = this.handlers.get(method)
    if (handler === undefined) {
      this.write({ jsonrpc: '2.0', id, error: { code: JsonRpcLines.methodNotFoundConst, message: `Method not found: ${method}` } })
      return
    }
    try {
      const result = await handler(params)
      if (!this.ended) this.write({ jsonrpc: '2.0', id, result })
    } catch (error) {
      if (!this.ended) this.write({ jsonrpc: '2.0', id, error: { code: JsonRpcLines.internalErrorConst, message: ErrorText.of(error) } })
    }
  }

  private write(message: unknown): void {
    if (this.stdin.destroyed || this.stdin.writableEnded) {
      this.end({ kind: 'closed', detail: 'The input of the process is closed' })
      return
    }
    this.stdin.write(`${JSON.stringify(message)}\n`)
  }

  private end(problem: JsonRpcLinesBreak): void {
    if (this.ended) return
    this.ended = true
    this.chunks = []
    this.buffered = 0
    for (const request of this.pending.values()) {
      if (request.timer !== null) clearTimeout(request.timer)
      request.reject(new JsonRpcError(null, `${request.method}: ${problem.detail}`))
    }
    this.pending.clear()
    this.options.broken(problem)
  }
}
