import { join } from 'node:path'
import { z } from 'zod'

import { ErrnoCode } from '../../../shared/errnoCode'
import { ErrorText } from '../../../shared/errorText'
import type { TrackerErrorKind, TrackerResult } from '../trackers/ticketTracker.types'

export interface SvnteaRestDeps {
  fetch(url: string, init: RequestInit): Promise<Response>
  readText(path: string): Promise<string>
  home(): string
  now(): number
}
export interface SvnteaConfig { host: string; token: string }

const configSchema = z.object({ host: z.string().min(1), token: z.string().min(1) })
const errorSchema = z.object({ error: z.string() })

/**
 * The SvnTea REST API with the credentials of the svntea CLI. The file is read on every call, so a
 * key minted or rotated through the CLI is used at once and Jamat keeps no copy of the token.
 */
export class SvnteaRest {
  static readonly defaultConfigPathConst = '~/.svntea/config.json'
  /** The svntea CLI still reads this file when the default one is missing. */
  static readonly legacyConfigPathConst = '~/.claude/svntea.config.json'
  private static readonly timeoutMsConst = 15_000
  private static readonly inFlightConst = 6
  private static readonly retryFallbackMsConst = 60_000
  private readonly configPath: string
  private readonly deps: SvnteaRestDeps
  private active: number
  private readonly waiting: (() => void)[]

  constructor(configPath: string, deps: SvnteaRestDeps) {
    this.configPath = configPath
    this.deps = deps
    this.active = 0
    this.waiting = []
  }

  /** The REST client of an instance's `configPath` field; an empty one reads the CLI's default file. */
  static of(configPath: string | undefined, deps: SvnteaRestDeps): SvnteaRest {
    return new SvnteaRest(configPath?.trim() || SvnteaRest.defaultConfigPathConst, deps)
  }

  static expand(path: string, home: string): string {
    return path === '~' ? home : /^~[\\/]/.test(path) ? join(home, path.slice(2)) : path
  }

  async config(): Promise<TrackerResult<SvnteaConfig>> {
    const path = SvnteaRest.expand(this.configPath, this.deps.home())
    let raw: string
    try { raw = await this.deps.readText(path) }
    catch (error) {
      return ErrnoCode.of(error) === 'ENOENT' ? SvnteaRest.failure('not-installed', `no configuration at ${path}`)
        : SvnteaRest.failure('other', `configuration ${path} cannot be read: ${ErrnoCode.of(error) ?? 'read failed'}`)
    }
    let parsed: unknown
    // The parse error is not reported: Node quotes the text around the fault, which may be the token.
    try { parsed = JSON.parse(raw) } catch { return SvnteaRest.failure('other', `configuration ${path} is not JSON`) }
    const shape = configSchema.safeParse(parsed)
    if (!shape.success) return SvnteaRest.failure('other', `configuration ${path} must contain host and token`)
    return { ok: true, value: { host: shape.data.host.replace(/\/+$/, ''), token: shape.data.token } }
  }

  get<T>(path: string, schema: z.ZodType<T>, signal: AbortSignal): Promise<TrackerResult<T>> {
    return this.call('GET', path, undefined, schema, signal)
  }

  /** A write: the JSON `body`, and the answer checked against `schema`. */
  send<T>(method: 'POST' | 'PATCH', path: string, body: Record<string, unknown>, schema: z.ZodType<T>, signal: AbortSignal): Promise<TrackerResult<T>> {
    return this.call(method, path, body, schema, signal)
  }

  delete<T>(path: string, schema: z.ZodType<T>, signal: AbortSignal): Promise<TrackerResult<T>> {
    return this.call('DELETE', path, undefined, schema, signal)
  }

  private async call<T>(method: 'GET' | 'POST' | 'PATCH' | 'DELETE', path: string, body: Record<string, unknown> | undefined, schema: z.ZodType<T>,
    signal: AbortSignal): Promise<TrackerResult<T>> {
    const config = await this.config()
    if (!config.ok) return config
    const answer = await this.limited(() => this.request(config.value, method, path, body, signal))
    if (!answer.ok) return { ok: false, error: { ...answer.error, detail: SvnteaRest.scrub(answer.error.detail, config.value.token) } }
    const shape = schema.safeParse(answer.value)
    return shape.success ? { ok: true, value: shape.data } : SvnteaRest.failure('other', `unexpected answer from ${method} ${path}`)
  }

  private async request(config: SvnteaConfig, method: 'GET' | 'POST' | 'PATCH' | 'DELETE', path: string, body: Record<string, unknown> | undefined,
    signal: AbortSignal): Promise<TrackerResult<unknown>> {
    const timeout = AbortSignal.timeout(SvnteaRest.timeoutMsConst)
    let status: number
    let headers: Headers
    let text: string
    try {
      const response = await this.deps.fetch(`${config.host}/api/v1${path}`, {
        method,
        headers: { Authorization: `Bearer ${config.token}`, 'X-Instance-Id': 'jamat', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.any([signal, timeout]),
      })
      status = response.status
      headers = response.headers
      text = await response.text()
    } catch (error) {
      if (signal.aborted) return SvnteaRest.failure('other', 'cancelled')
      if (timeout.aborted) return SvnteaRest.failure('unreachable', `${config.host} did not answer within ${SvnteaRest.timeoutMsConst / 1000} s`)
      const code = error instanceof Error ? ErrnoCode.of(error.cause) : null
      return SvnteaRest.failure('unreachable', `cannot reach ${config.host}: ${ErrorText.of(error)}${code ? ` (${code})` : ''}`)
    }
    let json: unknown = null
    try { json = text ? JSON.parse(text) : {} } catch { json = null }
    if (status >= 200 && status < 300)
      return json === null ? SvnteaRest.failure('other', `${method} ${path} answered no JSON`) : { ok: true, value: json }
    const said = errorSchema.safeParse(json)
    const detail = `${method} ${path} answered ${status}${said.success ? `: ${said.data.error}` : ''}`
    if (status === 401 || status === 403) return SvnteaRest.failure('auth', detail)
    if (status === 404) return SvnteaRest.failure('not-found', detail)
    if (status === 409) return SvnteaRest.failure('conflict', detail)
    if (status === 429) return { ok: false, error: { kind: 'rate-limited', detail, retryAt: this.retryAt(headers.get('retry-after')) } }
    return SvnteaRest.failure('other', detail)
  }

  private retryAt(header: string | null): number {
    const now = this.deps.now()
    if (header !== null && /^\d+$/.test(header.trim())) return now + Number(header.trim()) * 1000
    const date = header === null ? Number.NaN : Date.parse(header)
    return Number.isFinite(date) ? date : now + SvnteaRest.retryFallbackMsConst
  }

  private async limited<T>(run: () => Promise<T>): Promise<T> {
    while (this.active >= SvnteaRest.inFlightConst) await new Promise<void>((resolve) => this.waiting.push(resolve))
    this.active++
    try { return await run() }
    finally {
      this.active--
      this.waiting.shift()?.()
    }
  }

  private static scrub(detail: string, token: string): string { return detail.split(token).join('***') }

  private static failure(kind: TrackerErrorKind, detail: string): { ok: false; error: { kind: TrackerErrorKind; detail: string } } {
    return { ok: false, error: { kind, detail } }
  }
}
