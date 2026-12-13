import { WebSocket } from 'ws'

import type { RemoteControlStepResult } from './remoteControlApi.types'
import type {
  RemoteControlPeerIdentity,
  RemoteControlPeerProfile,
  RemoteControlPeerCapability,
} from './remoteControlPeerApi.types'
import { RemoteControlPeerConst } from './remoteControlPeerProtocol'
import { RemoteControlPeerCodec } from './remoteControlPeerCodec'
import {
  RemoteControlPeerConnection,
  type RemoteControlPeerConnectionOptions,
} from './remoteControlPeerConnection'
import { RemoteControlPeerHandshakeError } from './core/remoteControlPeerHandshakeError'

export interface RemoteControlPeerClientOptions extends RemoteControlPeerConnectionOptions {
  connectTimeoutMilliseconds?: number
  capabilities?: readonly RemoteControlPeerCapability[]
  socket?(url: string): WebSocket
  now?: () => number
}

export class RemoteControlPeerClient {
  private static readonly connectTimeoutMillisecondsConst = 10_000
  private readonly identity: RemoteControlPeerIdentity
  private readonly sign: (payload: Buffer) => string
  private readonly options: RemoteControlPeerClientOptions | undefined

  constructor(
    identity: RemoteControlPeerIdentity,
    sign: (payload: Buffer) => string,
    options?: RemoteControlPeerClientOptions,
  ) {
    this.identity = identity
    this.sign = sign
    this.options = options
  }

  connect(
    profile: RemoteControlPeerProfile,
    signal?: AbortSignal,
  ): Promise<RemoteControlStepResult<RemoteControlPeerConnection>> {
    const capabilities = this.options?.capabilities ?? RemoteControlPeerConst.capabilities
    return this.attempt(structuredClone(profile), signal, capabilities, true)
  }

  private attempt(
    profile: RemoteControlPeerProfile,
    signal: AbortSignal | undefined,
    capabilities: readonly RemoteControlPeerCapability[],
    mayRetry: boolean,
  ): Promise<RemoteControlStepResult<RemoteControlPeerConnection>> {
    if (signal?.aborted)
      return Promise.resolve(RemoteControlPeerClient.error('unavailable', 'Remote connection cancelled'))
    return new Promise((resolve) => {
      const state = RemoteControlPeerCodec.createClientHello(
        this.identity,
        profile,
        this.sign,
        { now: this.options?.now?.(), capabilities },
      )
      let socket: WebSocket
      try {
        socket = this.options?.socket?.(RemoteControlPeerClient.url(profile))
          ?? new WebSocket(RemoteControlPeerClient.url(profile), {
            handshakeTimeout: this.options?.connectTimeoutMilliseconds
              ?? RemoteControlPeerClient.connectTimeoutMillisecondsConst,
            maxPayload: RemoteControlPeerConst.maximumFrameBytes,
          })
      } catch {
        resolve(RemoteControlPeerClient.error('unavailable', 'Remote AppClientUI is unavailable'))
        return
      }
      let settled = false
      let helloSent = false
      let receivedHello = false
      const finish = (result: RemoteControlStepResult<RemoteControlPeerConnection>, retryLegacy = false): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal?.removeEventListener('abort', aborted)
        socket.off('open', opened)
        socket.off('message', message)
        socket.off('close', closed)
        // Terminating a pending handshake can emit a late error after its promise has settled.
        socket.off('error', failed)
        socket.on('error', () => undefined)
        if (!result.ok) try { socket.terminate() } catch {}
        // A pre-hello 1008 can also mean server-side authentication refusal; retry changes no pin.
        const fallback = this.options?.capabilities
          ? RemoteControlPeerConst.legacyCapabilities.filter((capability) => this.options!.capabilities!.includes(capability))
          : RemoteControlPeerConst.legacyCapabilities
        resolve(retryLegacy && fallback.length > 0 && fallback.length < capabilities.length
          ? this.attempt(profile, signal, fallback, false)
          : result)
      }
      const opened = (): void => {
        try {
          helloSent = true
          socket.send(JSON.stringify(state.hello))
        }
        catch { finish(RemoteControlPeerClient.error('unavailable', 'Remote handshake could not start')) }
      }
      const message = (data: WebSocket.RawData, isBinary: boolean): void => {
        receivedHello = true
        try {
          if (isBinary) throw new Error('Remote handshake returned a binary frame')
          const codec = RemoteControlPeerCodec.acceptServerHello(
            JSON.parse(data.toString()),
            state,
            this.options?.now?.(),
          )
          finish({
            ok: true,
            value: new RemoteControlPeerConnection(socket, codec, this.options),
          })
        } catch (error) {
          finish(RemoteControlPeerClient.handshakeError(error))
        }
      }
      const failed = (): void =>
        finish(RemoteControlPeerClient.error('unavailable', 'Remote AppClientUI is unavailable'))
      const closed = (code: number): void =>
        finish(RemoteControlPeerClient.error('unavailable', 'Remote handshake was closed'),
          mayRetry && helloSent && !receivedHello && code === 1008 && !signal?.aborted)
      const aborted = (): void =>
        finish(RemoteControlPeerClient.error('unavailable', 'Remote connection cancelled'))
      socket.once('open', opened)
      socket.once('message', message)
      socket.once('error', failed)
      socket.once('close', closed)
      const timer = setTimeout(() =>
        finish(RemoteControlPeerClient.error('timeout', 'Remote handshake timed out')),
      this.options?.connectTimeoutMilliseconds
        ?? RemoteControlPeerClient.connectTimeoutMillisecondsConst)
      signal?.addEventListener('abort', aborted, { once: true })
      if (signal?.aborted) aborted()
    })
  }

  private static url(profile: RemoteControlPeerProfile): string {
    const host = profile.endpoint.host.includes(':')
      ? `[${profile.endpoint.host.replace(/^\[|\]$/g, '')}]`
      : profile.endpoint.host
    return `ws://${host}:${profile.endpoint.port}/api/v3/peer`
  }

  private static handshakeError(
    error: unknown,
  ): RemoteControlStepResult<RemoteControlPeerConnection> {
    if (error instanceof RemoteControlPeerHandshakeError) {
      if (error.code === 'protocol-mismatch')
        return RemoteControlPeerClient.error('protocol-mismatch', 'Remote peer protocol does not match')
      else if (error.code === 'wrong-peer' || error.code === 'unauthorized')
        return RemoteControlPeerClient.error('forbidden', 'Remote peer identity was refused')
      else if (error.code === 'replay' || error.code === 'invalid-handshake')
        return RemoteControlPeerClient.error('operation-failed', 'Remote peer handshake was invalid')
      else
        throw new Error(`Unknown remote peer handshake error: ${JSON.stringify(error.code)}`)
    }
    return RemoteControlPeerClient.error('operation-failed', 'Remote peer handshake failed')
  }

  private static error(
    code: 'protocol-mismatch' | 'forbidden' | 'unavailable' | 'timeout' | 'operation-failed',
    detail: string,
  ): RemoteControlStepResult<never> {
    return { ok: false, error: { code, detail } }
  }
}
