import { appendFileSync, existsSync, renameSync, statSync } from 'node:fs'
import { appendFile, mkdir, rename, stat } from 'node:fs/promises'
import { dirname } from 'node:path'

import type {
  RemoteControlLocalResponse,
  RemoteControlResponse,
  RemoteControlSocketRequest,
  RemoteControlSocketResponse,
} from '../../../lib-orchestrator/remoteControl/remoteControlApi.types'
import { AtomicJsonFile } from '../../../lib-orchestrator/shared/atomicJsonFile'
import { ErrorText } from '../../../lib-orchestrator/shared/errorText'
import { RemoteControlAuditRows, type RemoteControlAuditCaller, type RemoteControlAuditEntry } from '../../../lib-orchestrator/remoteControl/remoteControlAuditRows'

export class RemoteControlAudit {
  /** One generation kept beside the live file. Two files, bounded, is what a log like this needs. */
  private static readonly rotateBytesConst = 8_388_608
  private static readonly flushDelayMillisecondsConst = 50
  /** High-frequency local read-only polling ops excluded from routine audit writes. */
  private static readonly skippedLocalOpsConst = new Set([
    'tabs.commitStatus',
    'tabs.list',
    'system.hello',
    'sessions.list',
    'sessions.worktree',
    'sessions.worktreeResults',
  ])
  private readonly pending: RemoteControlAuditEntry[] = []
  private flushTimer: ReturnType<typeof setTimeout> | null = null
  private inflight: Promise<void> | null = null
  private bytes: number | null = null

  private readonly file: string
  private readonly onError: (message: string) => void
  private readonly now: () => number

  constructor(file: string, onError: (message: string) => void, now: () => number = Date.now) {
    this.file = file
    this.onError = onError
    this.now = now
  }

  http(
    request: unknown,
    response: RemoteControlResponse,
    caller: RemoteControlAuditCaller,
  ): void {
    this.control('http', request, response, caller)
  }

  localHttp(
    request: unknown,
    response: RemoteControlLocalResponse,
    caller: RemoteControlAuditCaller,
  ): void {
    this.control('http-local', request, response, caller)
  }

  remoteHttp(
    request: unknown,
    response: RemoteControlResponse,
    caller: RemoteControlAuditCaller,
    remoteEndpointId: string,
  ): void {
    this.control('http-remote', request, response, caller, { remoteEndpointId })
  }

  /**
   * One row builder for both socket transports, and `request: null` for a request that never parsed
   * - which still happened, and used to leave no trace at all, so the way to stay out of this file
   * was to send something malformed.
   */
  socket(
    transport: 'websocket' | 'peer-socket',
    request: RemoteControlSocketRequest | null,
    response: Extract<RemoteControlSocketResponse, { type: 'response' }>,
    caller: RemoteControlAuditCaller,
  ): void {
    this.append(RemoteControlAuditRows.socket(this.now(), transport, request, response, caller))
  }

  peerControl(
    request: unknown,
    response: RemoteControlResponse,
    caller: RemoteControlAuditCaller,
  ): void {
    this.control('peer-control', request, response, caller)
  }

  private control(
    transport: 'http' | 'http-local' | 'http-remote' | 'peer-control',
    request: unknown,
    response: RemoteControlResponse | RemoteControlLocalResponse,
    caller: RemoteControlAuditCaller,
    targetPrefix?: Record<string, unknown>,
  ): void {
    if ((transport === 'http' || transport === 'http-local')
      && caller.callerKind === 'local-cli'
      && response.ok
      && response.operation !== null
      && RemoteControlAudit.skippedLocalOpsConst.has(response.operation))
      return
    this.append(RemoteControlAuditRows.control(this.now(), transport, request, response, caller, targetPrefix))
  }

  /**
   * Everything queued, on disk before this returns. For synchronous callers when no async flush is
   * in flight; async shutdowns should await `flushAsync()` so an in-flight batch also settles.
   */
  flush(): void {
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer)
      this.flushTimer = null
    }
    this.appendPendingSync()
  }

  /**
   * Awaits any in-flight async flush and writes remaining queued rows before resolving, so shutdown
   * cannot return while `drainAsync()` still holds a spliced batch before `appendFile` completes.
   */
  async flushAsync(): Promise<void> {
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer)
      this.flushTimer = null
    }
    while (this.inflight !== null || this.pending.length > 0) {
      if (this.inflight !== null) await this.inflight
      if (this.pending.length > 0 && this.inflight === null) this.appendPendingSync()
    }
  }

  /**
   * Queued, not written. Consecutive successful `terminal.input` rows for the same attach in one
   * pending batch coalesce into one row summing `characterCount`, and routine batches flush
   * asynchronously off the event loop; `flush()` remains synchronous for shutdown.
   */
  append(record: RemoteControlAuditEntry): void {
    const previous = this.pending.at(-1)
    if (previous !== undefined && RemoteControlAudit.canCoalesceTerminalInput(previous, record)) {
      const previousCount = previous.target!.characterCount as number
      const nextCount = record.target!.characterCount as number
      const priorCoalesced = typeof previous.target!.coalescedCount === 'number' ? previous.target!.coalescedCount : 1
      this.pending[this.pending.length - 1] = {
        ...previous,
        at: record.at,
        operationId: record.operationId,
        target: { ...previous.target, characterCount: previousCount + nextCount, coalescedCount: priorCoalesced + 1 },
      }
    } else this.pending.push(record)
    if (this.flushTimer !== null) return
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null
      this.startAsyncFlush()
    }, RemoteControlAudit.flushDelayMillisecondsConst)
    this.flushTimer.unref?.()
  }

  private static canCoalesceTerminalInput(previous: RemoteControlAuditEntry, next: RemoteControlAuditEntry): boolean {
    return previous.operation === 'terminal.input'
      && next.operation === 'terminal.input'
      && previous.ok
      && next.ok
      && !(previous.operationId !== null && previous.operationId === next.operationId)
      && previous.transport === next.transport
      && previous.callerId === next.callerId
      && previous.callerKind === next.callerKind
      && typeof previous.target?.attachId === 'string'
      && previous.target.attachId === next.target?.attachId
      && typeof previous.target.characterCount === 'number'
      && typeof next.target?.characterCount === 'number'
  }

  private startAsyncFlush(): void {
    if (this.inflight !== null || this.pending.length === 0) return
    const run = this.drainAsync().finally(() => {
      if (this.inflight === run) this.inflight = null
      if (this.pending.length > 0 && this.flushTimer === null) this.startAsyncFlush()
    })
    this.inflight = run
  }

  private async drainAsync(): Promise<void> {
    while (this.pending.length > 0) {
      const batch = this.pending.splice(0).map((entry) => JSON.stringify(entry) + '\n').join('')
      const size = Buffer.byteLength(batch)
      try {
        await mkdir(dirname(this.file), { recursive: true })
        await this.rotateAsync(size)
        await appendFile(this.file, batch, { encoding: 'utf8', mode: 0o600 })
        this.bytes = (this.bytes ?? 0) + size
      } catch (error) {
        try {
          this.onError(`Remote control audit write failed: ${ErrorText.of(error)}`)
        } catch {}
      }
    }
  }

  private appendPendingSync(): void {
    if (this.pending.length === 0) return
    const batch = this.pending.splice(0).map((entry) => JSON.stringify(entry) + '\n').join('')
    const size = Buffer.byteLength(batch)
    try {
      AtomicJsonFile.ensureDirectory(dirname(this.file))
      this.rotateSync(size)
      appendFileSync(this.file, batch, { encoding: 'utf8', mode: 0o600 })
      this.bytes = (this.bytes ?? 0) + size
    } catch (error) {
      try {
        this.onError(`Remote control audit write failed: ${ErrorText.of(error)}`)
      } catch {}
    }
  }

  private rotateSync(incoming: number): void {
    if (this.bytes === null) this.bytes = RemoteControlAudit.sizeOfSync(this.file)
    if (this.bytes + incoming <= RemoteControlAudit.rotateBytesConst) return
    this.bytes = RemoteControlAudit.sizeOfSync(this.file)
    if (this.bytes + incoming <= RemoteControlAudit.rotateBytesConst) return
    renameSync(this.file, `${this.file}.1`)
    this.bytes = 0
  }

  private async rotateAsync(incoming: number): Promise<void> {
    if (this.bytes === null) this.bytes = await RemoteControlAudit.sizeOfAsync(this.file)
    if (this.bytes + incoming <= RemoteControlAudit.rotateBytesConst) return
    this.bytes = await RemoteControlAudit.sizeOfAsync(this.file)
    if (this.bytes + incoming <= RemoteControlAudit.rotateBytesConst) return
    await rename(this.file, `${this.file}.1`)
    this.bytes = 0
  }

  private static sizeOfSync(file: string): number {
    return existsSync(file) ? statSync(file).size : 0
  }

  private static async sizeOfAsync(file: string): Promise<number> {
    try { return (await stat(file)).size }
    catch { return 0 }
  }
}
