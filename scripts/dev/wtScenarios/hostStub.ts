import type {
  RuntimeLaunchSpec,
  RuntimeListResult,
  RuntimeMutationAck,
  RuntimeRef,
  RuntimeResult,
  RuntimeSessionInfo,
} from '../../../app-host/app/wire/hostWire.js'
import type { HostCallResult } from '../../../lib-orchestrator/hostClient/hostClient.types.js'
import type { ScriptsHostPort } from '../../../lib-orchestrator/sessionManager/scripts/sessionScriptsManager.js'
import type { SmokeWorkState } from '../../smoke/svnWorktreeHarness.js'

export interface HostStubCall {
  method: 'runtimeInspect' | 'runtimeStop' | 'runtimeRemove'
  target: RuntimeRef
  confirmExternalStop?: boolean
}

export interface HostCreateCall {
  operationId: string
  runtimeSessionId: string
  cwd: string
}

export type HostStopDecision =
  | { kind: 'ok' }
  | { kind: 'op-rejected'; status: number; detail: string }
  | { kind: 'host-unreachable'; detail: string }

/** Outcome of a Host-backed script run for seam `host-run-end-without-code` (`T-WS-CRT-01`). */
export type HostRunScriptedOutcome =
  | { kind: 'end-without-code'; screenLines?: readonly string[] | null; missingOnInspect?: boolean }
  | { kind: 'exit'; exitCode: number; screenLines?: readonly string[] }

interface StubRuntime {
  info: RuntimeSessionInfo
  screenLines: readonly string[] | null
  missingOnInspect: boolean
}

/** Scriptable Host runtime port for hand-only scenario tests (V2: returns structured HostCallResult failures). */
export class HostRuntimeStub implements ScriptsHostPort {
  readonly calls: HostStubCall[] = []
  readonly createCalls: HostCreateCall[] = []
  private stopDecision: HostStopDecision
  private readonly hostInstanceId: string
  private readonly runtimes = new Map<string, StubRuntime>()
  private readonly queuedOutcomes: HostRunScriptedOutcome[] = []
  private nowFn: () => number
  private revision = 0

  constructor(options: { hostInstanceId?: string; stop?: HostStopDecision; now?: () => number } = {}) {
    this.hostInstanceId = options.hostInstanceId ?? 'stub-host'
    this.stopDecision = options.stop ?? { kind: 'ok' }
    this.nowFn = options.now ?? (() => Date.now())
  }

  setStop(decision: HostStopDecision): void {
    this.stopDecision = decision
  }

  /** Enqueues the scripted outcome for the next `runtimeCreate` call. */
  enqueueOutcome(outcome: HostRunScriptedOutcome): void {
    this.queuedOutcomes.push(outcome)
  }

  async runtimeCreate(request: { operationId: string; runtimeSessionId: string; launch: RuntimeLaunchSpec }): Promise<HostCallResult<RuntimeResult>> {
    this.createCalls.push({ operationId: request.operationId, runtimeSessionId: request.runtimeSessionId, cwd: request.launch.cwd })
    const outcome = this.queuedOutcomes.shift() ?? { kind: 'exit', exitCode: 0, screenLines: ['ok'] }
    const startedAt = this.nowFn()
    let exitCode: number | undefined
    let screenLines: readonly string[] | null
    let missingOnInspect = false
    switch (outcome.kind) {
      case 'end-without-code':
        exitCode = undefined
        screenLines = outcome.screenLines === undefined ? null : outcome.screenLines
        missingOnInspect = outcome.missingOnInspect === true
        break
      case 'exit':
        exitCode = outcome.exitCode
        screenLines = outcome.screenLines ?? []
        break
      default:
        throw new Error(`Unknown host run outcome: ${JSON.stringify(outcome satisfies never)}`)
    }
    const info: RuntimeSessionInfo = {
      runtimeSessionId: request.runtimeSessionId,
      generation: 1,
      alive: false,
      exitCode,
      exitedAt: startedAt + 1_000,
      startedAt,
      cols: 120,
      rows: 30,
      outputSeq: 1,
      outputEpoch: 1,
      lastOutputAt: startedAt + 500,
    }
    this.runtimes.set(request.runtimeSessionId, { info, screenLines, missingOnInspect })
    this.revision += 1
    return {
      ok: true,
      value: {
        hostInstanceId: this.hostInstanceId,
        session: { ...info, alive: true, exitCode: undefined, exitedAt: undefined },
      },
    }
  }

  async runtimeList(): Promise<HostCallResult<RuntimeListResult>> {
    return {
      ok: true,
      value: {
        hostInstanceId: this.hostInstanceId,
        throughRevision: this.revision,
        sessions: [...this.runtimes.values()].map((entry) => entry.info),
      },
    }
  }

  async runtimeInspect(target: RuntimeRef): ReturnType<ScriptsHostPort['runtimeInspect']> {
    this.calls.push({ method: 'runtimeInspect', target })
    const found = this.runtimes.get(target.runtimeSessionId)
    if (found === undefined)
      return { ok: false, code: 'host-unreachable', detail: 'HostRuntimeStub does not implement runtimeInspect' }
    if (found.missingOnInspect)
      return { ok: false, code: 'op-rejected', status: 404, detail: 'Runtime output not retained' }
    return {
      ok: true,
      value: {
        session: found.info,
        projection: found.screenLines === null ? null : {
          runtimeSessionId: target.runtimeSessionId,
          generation: found.info.generation,
          outputEpoch: 1,
          outputSeq: 1,
          screen: found.screenLines.join('\n'),
          screenLines: [...found.screenLines],
          screenLinesStyled: true,
          cols: 120,
          rows: 30,
          alive: found.info.alive,
          lastOutputAt: found.info.lastOutputAt,
        },
      },
    }
  }

  async runtimeStop(target: RuntimeRef, confirmExternalStop = false): Promise<HostCallResult<RuntimeMutationAck>> {
    this.calls.push({ method: 'runtimeStop', target, confirmExternalStop })
    const decision = this.stopDecision
    switch (decision.kind) {
      case 'ok':
        return { ok: true, value: { servedByHostInstanceId: this.hostInstanceId, target, diagnostic: 'already-removed' } }
      case 'op-rejected':
        return { ok: false, code: 'op-rejected', status: decision.status, detail: decision.detail }
      case 'host-unreachable':
        return { ok: false, code: 'host-unreachable', detail: decision.detail }
      default:
        throw new Error(`Unknown host stop decision: ${JSON.stringify(decision satisfies never)}`)
    }
  }

  async runtimeRemove(target: RuntimeRef): Promise<HostCallResult<RuntimeMutationAck>> {
    this.calls.push({ method: 'runtimeRemove', target })
    this.runtimes.delete(target.runtimeSessionId)
    return { ok: true, value: { servedByHostInstanceId: this.hostInstanceId, target, diagnostic: 'already-removed' } }
  }
}

/**
 * Seam `host-inhibit` (`T-WS-SYN-10`): holds `terminals.inhibit()` indefinitely until the test
 * releases it or `SyncStep.stopHold` aborts the wait.
 */
export class HostInhibitStub implements SmokeWorkState {
  readonly acquired: Promise<void>
  private resolveAcquired: (() => void) | null = null
  private pendingResolvers: (() => void)[] = []
  private releasedCount = 0

  constructor() {
    this.acquired = new Promise<void>((resolve) => { this.resolveAcquired = resolve })
  }

  idle(): boolean { return true }
  busyReason(): string | null { return null }
  async readyCurrent(): Promise<boolean> { return true }
  async pendingInput(): Promise<number> { return 0 }

  inhibit(): Promise<{ release(): void }> {
    this.resolveAcquired?.()
    this.resolveAcquired = null
    return new Promise<{ release(): void }>((resolve) => {
      this.pendingResolvers.push(() => resolve({
        release: () => { this.releasedCount += 1 },
      }))
    })
  }

  get releases(): number { return this.releasedCount }

  releaseAll(): void {
    for (const resolve of this.pendingResolvers.splice(0)) resolve()
  }
}
