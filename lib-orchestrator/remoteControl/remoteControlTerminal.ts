import { randomUUID } from 'node:crypto'
import { RemoteControlLiveTerminal } from './remoteControlLiveTerminal'

import type {
  TerminalAttachResult,
  TerminalAttachSpec,
  TerminalComposerContentResult,
  TerminalComposerReading,
  TerminalComposerResult,
  TerminalFrame,
} from '../sessionManager/sessionManagerApi.types'
import type { AgentWorkHint } from '../sessionManager/workState/agentWorkInspector.types'
import type { SessionTranscriptReading } from '../sessionTranscriptReader/sessionTranscriptReaderApi.types'
import type {
  TerminalPort,
  EditTransaction,
  TerminalInputResult,
} from '../sessionManager/terminalPort'
import { ErrorText } from '../shared/errorText'
import type { PastedFileStore } from '../pastedFiles/pastedFileStore'
import type {
  RemoteControlTerminalDeliverOptions,
  RemoteControlTerminalDeliverProofPort,
  RemoteControlTerminalPort,
} from './remoteControl'
import type {
  RemoteControlError,
  RemoteControlStepResult,
  RemoteControlTerminalDeliverComposeProof,
  RemoteControlTerminalDeliverDto,
  RemoteControlTerminalDeliverFailureData,
  RemoteControlTerminalDeliverInput,
  RemoteControlTerminalDeliverProof,
  RemoteControlTerminalDeliverSubmitKey,
  RemoteControlTerminalPeekDto,
  RemoteControlTerminalSendDto,
} from './remoteControlApi.types'
import { RemoteControlDeliverConst } from './remoteControlProtocol'

export interface RemoteControlTerminalSessionPort {
  deliveryPending?(sessionId: string, pending: boolean): void
  terminalComposer(sessionId: string): Promise<TerminalComposerResult>
  terminalComposerContent(sessionId: string): Promise<TerminalComposerContentResult>
}

export type RemoteControlTerminalKeepResult = { ok: true } | { ok: false; detail: string }
export type RemoteControlTerminalKeep = (text: string) => RemoteControlTerminalKeepResult | Promise<RemoteControlTerminalKeepResult>

export type RemoteControlTerminalTakeRefusal =
  | 'unknown-session'
  | 'not-live'
  | 'not-agent'
  | 'unreadable'
  | 'dialog'
  | 'no-prompt'
  | 'too-tall'
  | 'placeholder'
  | 'in-flight'
  | 'read-only'
  | 'keep-refused'
  | 'unavailable'
  | 'failed'

/**
 * `taken`: kept, and the prompt read empty afterwards. `partial`: kept, but the prompt was not erased
 * or still shows text, so the note holds all of it and the prompt a remainder. `refused`: nothing was
 * kept and nothing was written.
 */
export type RemoteControlTerminalTakeResult =
  | { kind: 'taken' }
  | { kind: 'partial'; reason: 'not-erased' | 'text-remains'; detail: string }
  | { kind: 'empty' }
  | { kind: 'refused'; reason: RemoteControlTerminalTakeRefusal; detail: string }

export type RemoteControlTerminalResubmitOutcome = 'delivered' | 'draft-remains' | 'gone' | 'unproven'

export interface RemoteControlTerminalResubmitOptions {
  input: RemoteControlTerminalDeliverInput
  expectedDraft: string
  submitTimeoutMs: number
  queue?: boolean
}

export interface RemoteControlTerminalDeps {
  internalAttachId?(): string
  onError(message: string): void
  timeoutMilliseconds?: number
  screenCharacterLimit?: number
  pause?(milliseconds: number): Promise<void>
  now?(): number
  /**
   * Where an image or a file pasted on another computer is kept; without it `terminal.pasteImage`
   * and `terminal.pasteFile` are refused.
   */
  files?: Pick<PastedFileStore, 'saveImage' | 'receive'>
}

export type { RemoteControlLiveTerminalAttachDto, RemoteControlLiveTerminalInputDto, RemoteControlLiveTerminalPasteImageDto, RemoteControlLiveTerminalPasteFileDto, RemoteControlLiveTerminalResizeDto } from './remoteControlLiveTerminal'

interface UserTurns {
  count: number
  latest: number
}

/** Everything one delivery has learned so far; failure `data` is read off it. */
interface DeliverState {
  pendingWrite: Promise<RemoteControlStepResult<null>> | null
  done: boolean
  attached: boolean
  started: boolean
  typed: boolean
  entered: 0 | 1 | 2
  startedAt: number
  last: TerminalComposerReading | null
}

/** The screen facts taken at ready time, before anything is written. */
interface DeliverBaseline {
  hint: AgentWorkHint
  queuedRow: boolean
  queuedCount: number
  echoHead: string | null
  pastePlaceholders: number
  turns: UserTurns | null
  submitKey: RemoteControlTerminalDeliverSubmitKey
}

type DeliverFinish = (result: RemoteControlStepResult<RemoteControlTerminalDeliverDto>) => void

/** What one import has done so far; whether a stop is a refusal or partial is read off it. */
interface TakeState {
  transaction: EditTransaction | null
  keepingWork: Promise<RemoteControlTerminalKeepResult> | null
  eraseWork: ReturnType<EditTransaction['write']> | null
  done: boolean
  started: boolean
  /** The keep was called: from here a reattach or a disconnect stops the erase. */
  keeping: boolean
  kept: boolean
  erased: boolean
}

/**
 * A step either answers outright or stops. A stop becomes a result only after the attach has
 * finished, from the state at that moment, so a stop that lands while the keep runs still counts
 * the note the keep stored.
 */
type TakeStep =
  | { kind: 'answer'; result: RemoteControlTerminalTakeResult }
  | { kind: 'stop'; reason: RemoteControlTerminalTakeRefusal; detail: string }

type TakeFinish = (result: RemoteControlStepResult<TakeStep>) => void

export class RemoteControlTerminal implements RemoteControlTerminalPort {
  private static readonly timeoutMillisecondsConst = 5_000
  private static readonly screenCharacterLimitConst = 32_768
  // Match the renderer's synthetic-submit pause: Enter inside the text burst is pasted by Codex.
  private static readonly enterDelayMillisecondsConst = 100

  private static readonly readyPollMillisecondsConst = 250
  private static readonly composePollMillisecondsConst = 200
  private static readonly transcriptPollMillisecondsConst = 1_000
  private static readonly secondEnterAtMillisecondsConst = 2_000
  private static readonly backstopMillisecondsConst = 1_000
  private static readonly headCharactersConst = 48
  private static readonly tailCharactersConst = 24
  private static readonly transcriptHeadCharactersConst = 40
  private static readonly foregroundBusyHintsConst: readonly AgentWorkHint[] = ['working', 'tool-use', 'compacting']
  private static readonly busyHintsConst: readonly AgentWorkHint[] = ['working', 'tool-use', 'compacting', 'background']
  private static readonly submitKeysConst: Record<RemoteControlTerminalDeliverSubmitKey, string> = {
    enter: '\r',
    tab: '\t',
  }
  private static readonly pasteStartConst = '\x1b[200~'
  private static readonly pasteEndConst = '\x1b[201~'
  private static readonly deleteConst = '\x7f'
  private static readonly erasePollMillisecondsConst = 200
  private static readonly eraseSettleMillisecondsConst = 1_500

  private readonly internalAttachId: () => string
  private readonly timeoutMilliseconds: number
  private readonly screenCharacterLimit: number
  private readonly pause: (milliseconds: number) => Promise<void>
  private readonly now: () => number
  private readonly live: RemoteControlLiveTerminal
  /**
   * Two deliveries to one session could both take one merged message as their proof. An import holds
   * the same set, so nothing types into a prompt while it is being taken.
   */
  private readonly delivering = new Set<string>()

  private readonly terminals: TerminalPort
  private readonly sessions: RemoteControlTerminalSessionPort
  private readonly deps: RemoteControlTerminalDeps

  constructor(sessions: RemoteControlTerminalSessionPort, terminals: TerminalPort, deps: RemoteControlTerminalDeps) {
    this.live = new RemoteControlLiveTerminal(terminals, deps)
    this.sessions = sessions
    this.terminals = terminals
    this.deps = deps
    this.internalAttachId = deps.internalAttachId ?? randomUUID
    this.timeoutMilliseconds = deps.timeoutMilliseconds
      ?? RemoteControlTerminal.timeoutMillisecondsConst
    this.screenCharacterLimit = deps.screenCharacterLimit
      ?? RemoteControlTerminal.screenCharacterLimitConst
    this.pause = deps.pause
      ?? ((milliseconds) => new Promise((resolve) => { setTimeout(resolve, milliseconds) }))
    this.now = deps.now ?? Date.now
  }

  peek(
    sessionId: string,
    options: { cols?: number; rows?: number; timeoutMs?: number },
  ): Promise<RemoteControlStepResult<RemoteControlTerminalPeekDto>> {
    const size = options.cols === undefined || options.rows === undefined
      ? null
      : { cols: options.cols, rows: options.rows }
    return this.once(
      'peek',
      sessionId,
      size,
      options.timeoutMs,
      (_attachId, frame, finish) => {
        if (frame.type === 'terminal.snapshot') {
          const screen = frame.projection.screen.length <= this.screenCharacterLimit
            ? frame.projection.screen
            : frame.projection.screen.slice(-this.screenCharacterLimit)
          finish(RemoteControlTerminal.success({
            sessionId,
            snapshot: {
              type: 'terminal.snapshot',
              projection: {
                runtimeSessionId: frame.projection.runtimeSessionId,
                generation: frame.projection.generation,
                outputEpoch: frame.projection.outputEpoch,
                outputSeq: frame.projection.outputSeq,
                screen,
                screenTruncated: screen.length !== frame.projection.screen.length,
                cols: frame.projection.cols,
                rows: frame.projection.rows,
                alive: frame.projection.alive,
                lastOutputAt: frame.projection.lastOutputAt,
              },
            },
            terminalOutputUntrusted: true,
          }))
        } else if (frame.type === 'terminal.status') {
          if (frame.status === 'connecting' || frame.status === 'read-only')
            return
          else if (frame.status === 'lost')
            finish(RemoteControlTerminal.statusError(frame))
          else
            throw new Error(`Unknown terminal status: ${JSON.stringify(frame)}`)
        } else if (frame.type === 'terminal.attached'
          || frame.type === 'terminal.data'
          || frame.type === 'terminal.delta'
          || frame.type === 'terminal.resize')
          return
        else if (frame.type === 'terminal.exit')
          finish(RemoteControlTerminal.error(
            'operation-failed',
            'The terminal exited before its screen was available',
          ))
        else
          throw new Error(`Unknown terminal frame: ${JSON.stringify(frame)}`)
      },
    )
  }

  send(
    sessionId: string,
    text: string,
    options: { enter: boolean; timeoutMs?: number },
  ): Promise<RemoteControlStepResult<RemoteControlTerminalSendDto>> {
    let enterTimer: ReturnType<typeof setTimeout> | null = null
    let textSent = false
    let done = false
    return this.once(
      'send',
      sessionId,
      null,
      options.timeoutMs,
      async (attachId, frame, finish) => {
        if (frame.type === 'terminal.attached') {
          if (!frame.writer) {
            finish(RemoteControlTerminal.error(
              'conflict',
              'The terminal attach is read-only',
            ))
            return
          }
          // A reconnect must never replay the text or submit a draft in a replacement runtime.
          if (textSent) {
            finish(RemoteControlTerminal.error('unavailable', 'The terminal reattached before Enter'))
            return
          }
          const complete = (): void => finish(RemoteControlTerminal.success({
            sessionId,
            accepted: true,
            characterCount: text.length,
            enter: options.enter,
          }))
          textSent = true
          const written = await this.writeInput(attachId, text)
          if (!written.ok) {
            finish(written)
            return
          }
          if (done) return
          if (!options.enter) {
            complete()
            return
          }
          enterTimer = setTimeout(async () => {
            const entered = await this.writeInput(attachId, '\r')
            if (entered.ok) complete()
            else finish(entered)
          }, RemoteControlTerminal.enterDelayMillisecondsConst)
        } else if (frame.type === 'terminal.status') {
          if (frame.status === 'connecting') {
            if (textSent)
              finish(RemoteControlTerminal.error('unavailable', 'The terminal disconnected before Enter'))
            return
          } else if (frame.status === 'read-only')
            finish(RemoteControlTerminal.error('conflict', 'The terminal attach is read-only'))
          else if (frame.status === 'lost')
            finish(RemoteControlTerminal.statusError(frame))
          else
            throw new Error(`Unknown terminal status: ${JSON.stringify(frame)}`)
        } else if (frame.type === 'terminal.snapshot'
          || frame.type === 'terminal.data'
          || frame.type === 'terminal.delta'
          || frame.type === 'terminal.resize')
          return
        else if (frame.type === 'terminal.exit')
          finish(RemoteControlTerminal.error('operation-failed', 'The terminal has exited'))
        else
          throw new Error(`Unknown terminal frame: ${JSON.stringify(frame)}`)
      },
      () => { done = true; if (enterTimer !== null) clearTimeout(enterTimer) },
    )
  }

  /**
   * One attach for the whole delivery: wait until the composer is empty, write the text, see it in
   * the composer, press Enter, and prove the submit. Nothing is written over a dialog or a draft
   * this call does not own, and the one automatic second Enter goes only over our own draft.
   */
  async deliver(
    sessionId: string,
    text: string,
    options: RemoteControlTerminalDeliverOptions,
    proof: RemoteControlTerminalDeliverProofPort,
  ): Promise<RemoteControlStepResult<RemoteControlTerminalDeliverDto>> {
    if (this.delivering.has(sessionId))
      return {
        ok: false,
        error: {
          code: 'conflict',
          detail: 'Another delivery to this session is still running',
          data: { stage: 'ready', reason: 'in-flight', typed: false, entered: 0, hint: null, composer: null },
        },
      }
    this.delivering.add(sessionId)
    this.sessions.deliveryPending?.(sessionId, true)
    try {
      return await this.deliverOnce(sessionId, text, options, proof)
    } finally {
      this.delivering.delete(sessionId)
      this.sessions.deliveryPending?.(sessionId, false)
    }
  }

  /**
   * Re-sends the submit key for an unsubmitted draft that an earlier `deliver` left in the
   * composer (`draft-remains`), only while the composer still holds that exact draft (never a
   * foreign or edited draft), and verifies that the composer empties and submits. Never re-writes
   * the text itself.
   */
  async resubmitDraft(
    sessionId: string,
    text: string,
    options: RemoteControlTerminalResubmitOptions,
    proof: RemoteControlTerminalDeliverProofPort,
  ): Promise<RemoteControlTerminalResubmitOutcome> {
    if (this.delivering.has(sessionId)) return 'draft-remains'
    this.delivering.add(sessionId)
    this.sessions.deliveryPending?.(sessionId, true)
    try {
      return await this.resubmitOnce(sessionId, text, options, proof)
    } finally {
      this.delivering.delete(sessionId)
      this.sessions.deliveryPending?.(sessionId, false)
    }
  }

  private async deliverOnce(
    sessionId: string,
    text: string,
    options: RemoteControlTerminalDeliverOptions,
    proof: RemoteControlTerminalDeliverProofPort,
  ): Promise<RemoteControlStepResult<RemoteControlTerminalDeliverDto>> {
    const backstop = options.readyTimeoutMs + RemoteControlDeliverConst.composeTimeoutMillisecondsConst
      + options.submitTimeoutMs + RemoteControlTerminal.backstopMillisecondsConst
    return this.runDeliverySession(sessionId, backstop, (attachId, state, finish) =>
      this.deliverPhases(attachId, sessionId, text, options, proof, state, finish))
  }

  private async resubmitOnce(
    sessionId: string,
    text: string,
    options: RemoteControlTerminalResubmitOptions,
    proof: RemoteControlTerminalDeliverProofPort,
  ): Promise<RemoteControlTerminalResubmitOutcome> {
    const initial = await this.sessions.terminalComposer(sessionId)
    if (!initial.ok)
      return initial.code === 'no-projection' ? 'draft-remains' : 'gone'
    if (!initial.reading.alive) return 'gone'
    if (initial.reading.hint === 'blocked' || initial.reading.hint === 'waiting') return 'draft-remains'
    if (!RemoteControlTerminal.holdsPendingDraft(initial.reading, text, options.input, options.expectedDraft))
      return 'unproven'
    const backstop = options.submitTimeoutMs + RemoteControlTerminal.backstopMillisecondsConst
    const result = await this.runDeliverySession(sessionId, backstop, (attachId, state, finish) =>
      this.resubmitPhases(attachId, sessionId, text, options, proof, state, finish))
    if (result.ok) return 'delivered'
    const reason = result.error.data?.reason
    if (reason === 'draft-remains' || reason === 'dialog' || reason === 'read-only' || reason === 'in-flight')
      return 'draft-remains'
    if (reason === 'not-live' || reason === 'exited' || reason === 'shell-session')
      return 'gone'
    return 'unproven'
  }

  private async runDeliverySession(
    sessionId: string,
    backstop: number,
    run: (attachId: string, state: DeliverState, finish: DeliverFinish) => Promise<void>,
  ): Promise<RemoteControlStepResult<RemoteControlTerminalDeliverDto>> {
    const state: DeliverState = {
      pendingWrite: null,
      done: false,
      attached: false,
      started: false,
      typed: false,
      entered: 0,
      startedAt: this.now(),
      last: null,
    }
    const result = await this.once<RemoteControlTerminalDeliverDto>(
      'deliver',
      sessionId,
      null,
      backstop,
      (attachId, frame, finish) => {
        if (frame.type === 'terminal.attached') {
          state.attached = true
          if (!frame.writer)
            finish(RemoteControlTerminal.deliverError('conflict', 'The terminal attach is read-only', state, 'read-only'))
          else if (!state.started) {
            state.started = true
            void run(attachId, state, finish)
          } else if (state.typed || state.entered > 0 || state.pendingWrite !== null)
            finish(RemoteControlTerminal.deliverError('unavailable', 'The terminal reattached during delivery', state, 'reattached'))
        } else if (frame.type === 'terminal.status') {
          if (frame.status === 'connecting') {
            if (state.typed || state.entered > 0 || state.pendingWrite !== null)
              finish(RemoteControlTerminal.deliverError('unavailable', 'The terminal disconnected during delivery', state, 'disconnected'))
          } else if (frame.status === 'read-only')
            finish(RemoteControlTerminal.deliverError('conflict', 'The terminal attach is read-only', state, 'read-only'))
          else if (frame.status === 'lost')
            finish(RemoteControlTerminal.statusError(frame))
          else
            throw new Error(`Unknown terminal status: ${JSON.stringify(frame)}`)
        } else if (frame.type === 'terminal.exit')
          finish(RemoteControlTerminal.deliverError('unavailable', 'The terminal exited during delivery', state, 'exited'))
        else if (frame.type === 'terminal.snapshot'
          || frame.type === 'terminal.data'
          || frame.type === 'terminal.delta'
          || frame.type === 'terminal.resize')
          return
        else
          throw new Error(`Unknown terminal frame: ${JSON.stringify(frame)}`)
      },
      () => { state.done = true },
    )
    await state.pendingWrite
    if (result.ok) return result
    if (result.error.data !== undefined)
      return { ...result, error: { ...result.error, data: { ...result.error.data,
        stage: result.error.data.stage === 'validate' ? 'validate' : RemoteControlTerminal.stageOf(state),
        typed: state.typed, entered: state.entered } } }
    return RemoteControlTerminal.deliverError(
      result.error.code,
      result.error.detail,
      state,
      RemoteControlTerminal.reasonOf(result.error.code, state),
    )
  }

  private async resubmitPhases(
    attachId: string,
    sessionId: string,
    text: string,
    options: RemoteControlTerminalResubmitOptions,
    proof: RemoteControlTerminalDeliverProofPort,
    state: DeliverState,
    finish: DeliverFinish,
  ): Promise<void> {
    try {
      await this.resubmitSteps(attachId, sessionId, text, options, proof, state, finish)
    } catch (error) {
      this.deps.onError(`Remote terminal resubmit failed: ${ErrorText.of(error)}`)
      finish(RemoteControlTerminal.deliverError('operation-failed', 'The terminal resubmit operation failed', state, 'failed'))
    }
  }

  private async resubmitSteps(
    attachId: string,
    sessionId: string,
    text: string,
    options: RemoteControlTerminalResubmitOptions,
    proof: RemoteControlTerminalDeliverProofPort,
    state: DeliverState,
    finish: DeliverFinish,
  ): Promise<void> {
    const read = await this.sessions.terminalComposer(sessionId)
    if (state.done) return
    if (!read.ok) {
      const reason = read.code === 'not-agent' ? 'shell-session'
        : read.code === 'no-projection' ? 'draft-remains' : 'not-live'
      finish(RemoteControlTerminal.deliverError('not-found', 'The session is not live', state, reason))
      return
    }
    state.last = read.reading
    if (!read.reading.alive) {
      finish(RemoteControlTerminal.deliverError('not-found', 'The session is not alive', state, 'not-live'))
      return
    }
    if (read.reading.hint === 'blocked' || read.reading.hint === 'waiting') {
      finish(RemoteControlTerminal.deliverError('conflict', 'The agent is showing a dialog', state, 'dialog'))
      return
    }
    if (!RemoteControlTerminal.holdsPendingDraft(read.reading, text, options.input, options.expectedDraft)) {
      finish(RemoteControlTerminal.deliverError('operation-failed', 'The pending draft is no longer in the composer', state, 'unproven'))
      return
    }
    const turns = RemoteControlTerminal.userTurnsOf(await proof.transcript())
    if (state.done) return
    const baseline: DeliverBaseline = {
      hint: read.reading.hint,
      queuedRow: read.reading.queuedRow,
      queuedCount: read.reading.queuedCount,
      echoHead: read.reading.echoHead,
      pastePlaceholders: 0,
      turns,
      submitKey: RemoteControlTerminal.submitKeyOf(options, read.reading),
    }
    const composeProof: RemoteControlTerminalDeliverComposeProof = RemoteControlTerminal.holdsOurText(read.reading, text, options.input)
      ? 'text'
      : 'placeholder'
    const composedDraft = read.reading.composer.state === 'text'
      ? RemoteControlTerminal.normalized(read.reading.composer.text)
      : options.expectedDraft
    const readyAt = this.now()
    const entered = await this.writeDelivery(attachId, RemoteControlTerminal.submitKeysConst[baseline.submitKey], state, 'first-enter')
    if (!entered.ok) {
      finish(RemoteControlTerminal.deliverError(entered.error.code, entered.error.detail, state, RemoteControlTerminal.reasonOf(entered.error.code, state)))
      return
    }
    if (state.done) return
    const submittedProof = await this.awaitSubmitted(
      attachId, sessionId, text, { ...options, readyTimeoutMs: 0 }, proof, baseline, composedDraft, state, finish,
    )
    if (submittedProof === null) return
    finish(RemoteControlTerminal.success({
      sessionId,
      accepted: true,
      characterCount: text.length,
      delivered: true,
      input: options.input,
      composeProof,
      proof: submittedProof,
      submitKey: baseline.submitKey,
      readyAfterMs: 0,
      submittedAfterMs: this.now() - readyAt,
    }))
  }

  private async deliverPhases(
    attachId: string,
    sessionId: string,
    text: string,
    options: RemoteControlTerminalDeliverOptions,
    proof: RemoteControlTerminalDeliverProofPort,
    state: DeliverState,
    finish: DeliverFinish,
  ): Promise<void> {
    try {
      await this.deliverSteps(attachId, sessionId, text, options, proof, state, finish)
    } catch (error) {
      this.deps.onError(`Remote terminal deliver failed: ${ErrorText.of(error)}`)
      finish(RemoteControlTerminal.deliverError('operation-failed', 'The terminal deliver operation failed', state, 'failed'))
    }
  }

  private async deliverSteps(
    attachId: string,
    sessionId: string,
    text: string,
    options: RemoteControlTerminalDeliverOptions,
    proof: RemoteControlTerminalDeliverProofPort,
    state: DeliverState,
    finish: DeliverFinish,
  ): Promise<void> {
    const ready = await this.awaitReady(sessionId, options, state, finish)
    if (ready === null) return
    const turns = RemoteControlTerminal.userTurnsOf(await proof.transcript())
    if (state.done) return
    const baseline: DeliverBaseline = {
      hint: ready.hint,
      queuedRow: ready.queuedRow,
      queuedCount: ready.queuedCount,
      echoHead: ready.echoHead,
      pastePlaceholders: ready.pastePlaceholders,
      turns,
      submitKey: RemoteControlTerminal.submitKeyOf(options, ready),
    }
    const readyAt = this.now()
    const payload = options.input === 'paste'
      ? `${RemoteControlTerminal.pasteStartConst}${text}${RemoteControlTerminal.pasteEndConst}`
      : text
    const written = await this.writeDelivery(attachId, payload, state, 'text')
    if (!written.ok) {
      finish(RemoteControlTerminal.deliverError(written.error.code, written.error.detail, state, RemoteControlTerminal.reasonOf(written.error.code, state)))
      return
    }
    if (state.done) return
    const composed = await this.awaitComposed(sessionId, text, options, baseline, readyAt, state, finish)
    if (composed === null) return
    const entered = await this.writeDelivery(attachId, RemoteControlTerminal.submitKeysConst[baseline.submitKey], state, 'first-enter')
    if (!entered.ok) {
      finish(RemoteControlTerminal.deliverError(entered.error.code, entered.error.detail, state, RemoteControlTerminal.reasonOf(entered.error.code, state)))
      return
    }
    if (state.done) return
    const submittedProof = await this.awaitSubmitted(attachId, sessionId, text, options, proof, baseline, composed.draft, state, finish)
    if (submittedProof === null) return
    finish(RemoteControlTerminal.success({
      sessionId,
      accepted: true,
      characterCount: text.length,
      delivered: true,
      input: options.input,
      composeProof: composed.proof,
      proof: submittedProof,
      submitKey: baseline.submitKey,
      readyAfterMs: readyAt - state.startedAt,
      submittedAfterMs: this.now() - readyAt,
    }))
  }

  /** Polls until the composer is empty; null once `finish` has been called or the call ended. */
  private async awaitReady(
    sessionId: string,
    options: RemoteControlTerminalDeliverOptions,
    state: DeliverState,
    finish: DeliverFinish,
  ): Promise<TerminalComposerReading | null> {
    for (;;) {
      const read = await this.sessions.terminalComposer(sessionId)
      if (state.done) return null
      if (read.ok) {
        state.last = read.reading
        const reading = read.reading
        if (!reading.alive) {
          finish(RemoteControlTerminal.deliverError('not-found', 'The session is not alive', state, 'not-live'))
          return null
        }
        if (reading.hint === 'blocked' || reading.hint === 'waiting') {
          finish(RemoteControlTerminal.deliverError('conflict', 'The agent is showing a dialog', state, 'dialog'))
          return null
        }
        if (reading.composer.state === 'text') {
          finish(RemoteControlTerminal.deliverError('conflict', 'The composer holds a draft this call does not own', state, 'foreign-draft'))
          return null
        }
        if (reading.composer.state === 'empty') return reading
        if (reading.composer.state !== 'absent')
          throw new Error(`Unknown composer state: ${JSON.stringify(reading.composer)}`)
      } else if (read.code === 'unknown-session' || read.code === 'not-live') {
        finish(RemoteControlTerminal.deliverError('not-found', 'The session is not live', state, 'not-live'))
        return null
      } else if (read.code === 'not-agent') {
        finish(RemoteControlTerminal.deliverError('invalid-request', 'terminal.deliver needs an agent session', state, 'shell-session'))
        return null
      } else if (read.code !== 'no-projection')
        throw new Error(`Unknown composer refusal: ${JSON.stringify(read)}`)
      if (this.now() - state.startedAt >= options.readyTimeoutMs) {
        finish(RemoteControlTerminal.deliverError('timeout', 'The composer never became ready', state, 'not-ready'))
        return null
      }
      await this.pause(RemoteControlTerminal.readyPollMillisecondsConst)
      if (state.done) return null
    }
  }

  private async awaitComposed(
    sessionId: string,
    text: string,
    options: RemoteControlTerminalDeliverOptions,
    baseline: DeliverBaseline,
    readyAt: number,
    state: DeliverState,
    finish: DeliverFinish,
  ): Promise<{ proof: RemoteControlTerminalDeliverComposeProof; draft: string } | null> {
    for (;;) {
      await this.pause(RemoteControlTerminal.composePollMillisecondsConst)
      if (state.done) return null
      const read = await this.sessions.terminalComposer(sessionId)
      if (state.done) return null
      if (read.ok) {
        state.last = read.reading
        const draft = read.reading.composer.state === 'text'
          ? RemoteControlTerminal.normalized(read.reading.composer.text)
          : ''
        if (RemoteControlTerminal.holdsOurText(read.reading, text, options.input))
          return { proof: 'text', draft }
        if (RemoteControlTerminal.holdsOurPlaceholder(read.reading, options, baseline))
          return { proof: 'placeholder', draft }
      }
      if (this.now() - readyAt >= RemoteControlDeliverConst.composeTimeoutMillisecondsConst) {
        finish(RemoteControlTerminal.deliverError('operation-failed', 'The text never appeared in the composer', state, 'text-not-visible'))
        return null
      }
    }
  }

  private async awaitSubmitted(
    attachId: string,
    sessionId: string,
    text: string,
    options: RemoteControlTerminalDeliverOptions,
    proof: RemoteControlTerminalDeliverProofPort,
    baseline: DeliverBaseline,
    composedDraft: string,
    state: DeliverState,
    finish: DeliverFinish,
  ): Promise<RemoteControlTerminalDeliverProof | null> {
    const submitStartedAt = this.now()
    let transcriptReadAt = submitStartedAt
    for (;;) {
      await this.pause(RemoteControlTerminal.composePollMillisecondsConst)
      if (state.done) return null
      const read = await this.sessions.terminalComposer(sessionId)
      if (state.done) return null
      if (read.ok) state.last = read.reading
      const holds = read.ok && RemoteControlTerminal.holdsComposed(read.reading, text, options, baseline, composedDraft)
      const elapsed = this.now() - submitStartedAt
      if (!holds) {
        let transcriptProof = false
        if (this.now() - transcriptReadAt >= RemoteControlTerminal.transcriptPollMillisecondsConst) {
          transcriptReadAt = this.now()
          transcriptProof = RemoteControlTerminal.newerUserTurn(baseline.turns, await proof.transcript(), text)
          if (state.done) return null
        }
        const proven = RemoteControlTerminal.proofOf(baseline, read.ok ? read.reading : null, text, transcriptProof)
        if (proven !== null) return proven
      } else if (state.entered === 1 && elapsed >= RemoteControlTerminal.secondEnterAtMillisecondsConst) {
        const again = await this.writeDelivery(attachId, RemoteControlTerminal.submitKeysConst[baseline.submitKey], state, 'second-enter')
        if (!again.ok) {
          finish(RemoteControlTerminal.deliverError(again.error.code, again.error.detail, state, RemoteControlTerminal.reasonOf(again.error.code, state)))
          return null
        }
        if (state.done) return null
      }
      if (elapsed >= options.submitTimeoutMs) {
        finish(holds
          ? RemoteControlTerminal.deliverError('operation-failed', 'The draft is still in the composer', state, 'draft-remains')
          : RemoteControlTerminal.deliverError('operation-failed', 'The composer cleared but nothing proves a submit', state, 'unproven'))
        return null
      }
    }
  }

  /**
   * `queued` and `echo` count only when they differ from the ready-time screen: the queued row and
   * Claude's echo head also show a message queued before this call. `working` counts only when the
   * target was not already busy at ready time.
   */
  private static proofOf(
    baseline: DeliverBaseline,
    reading: TerminalComposerReading | null,
    text: string,
    transcriptProof: boolean,
  ): RemoteControlTerminalDeliverProof | null {
    if (transcriptProof) return 'transcript'
    if (reading === null) return null
    if ((reading.queuedRow && !baseline.queuedRow) || reading.queuedCount > baseline.queuedCount) return 'queued'
    // A Tab queues behind a turn that is already running, so neither an echo nor that busy hint says
    // anything about THIS message: only a new queued row or the transcript does.
    if (baseline.submitKey === 'tab') return null
    if (reading.echoHead !== null
      && reading.echoHead.length > 0
      && reading.echoHead !== baseline.echoHead
      && RemoteControlTerminal.normalized(text).startsWith(reading.echoHead))
      return 'echo'
    if (!RemoteControlTerminal.busyHintsConst.includes(baseline.hint)
      && RemoteControlTerminal.busyHintsConst.includes(reading.hint))
      return 'working'
    // A background task leaves the foreground idle; starting a foreground turn proves the submit.
    if (baseline.hint === 'background'
      && RemoteControlTerminal.foregroundBusyHintsConst.includes(reading.hint))
      return 'working'
    return null
  }

  /**
   * Tab only where it queues: Codex (0.155.1) steers a running turn on Enter and queues on Tab, while
   * Claude queues on Enter and an idle Codex would take Tab as something else. Decided on the ready
   * reading, the last one before anything is written.
   */
  private static submitKeyOf(
    options: Pick<RemoteControlTerminalDeliverOptions, 'queue'>,
    ready: TerminalComposerReading,
  ): RemoteControlTerminalDeliverSubmitKey {
    return options.queue === true
      && ready.agentId === 'codex'
      && RemoteControlTerminal.busyHintsConst.includes(ready.hint)
      ? 'tab'
      : 'enter'
  }

  /**
   * Whitespace-free, so a draft the terminal wrapped compares equal to the text we wrote.
   * For a paste that scrolled or clipped inside a bounded composer box (Claude, Codex or
   * Antigravity), also matches a long exact suffix or prefix of the text we wrote.
   */
  private static holdsOurText(
    reading: TerminalComposerReading,
    text: string,
    input: RemoteControlTerminalDeliverInput,
  ): boolean {
    if (reading.composer.state !== 'text') return false
    const draft = RemoteControlTerminal.normalized(reading.composer.text)
    const own = RemoteControlTerminal.normalized(text)
    if (draft.startsWith(own.slice(0, RemoteControlTerminal.headCharactersConst))
      && draft.endsWith(own.slice(-RemoteControlTerminal.tailCharactersConst)))
      return true
    if (input !== 'paste') return false
    return (draft.length >= RemoteControlTerminal.tailCharactersConst && own.endsWith(draft))
      || (draft.length >= RemoteControlTerminal.headCharactersConst && own.startsWith(draft))
  }

  /**
   * A paste the agent collapsed: one more placeholder than the empty composer showed at ready time,
   * and nothing else in the draft, so a foreign draft typed around our paste is never submitted.
   */
  private static holdsOurPlaceholder(
    reading: TerminalComposerReading,
    options: Pick<RemoteControlTerminalDeliverOptions, 'input'>,
    baseline: Pick<DeliverBaseline, 'pastePlaceholders'>,
  ): boolean {
    return options.input === 'paste'
      && reading.onlyPlaceholders
      && reading.pastePlaceholders > baseline.pastePlaceholders
  }

  /** Whether the composer still holds our composed text, placeholder, or exact pre-submit draft. */
  private static holdsComposed(
    reading: TerminalComposerReading,
    text: string,
    options: Pick<RemoteControlTerminalDeliverOptions, 'input'>,
    baseline: Pick<DeliverBaseline, 'pastePlaceholders'>,
    composedDraft: string,
  ): boolean {
    if (RemoteControlTerminal.holdsOurText(reading, text, options.input)) return true
    if (RemoteControlTerminal.holdsOurPlaceholder(reading, options, baseline)) return true
    return composedDraft !== ''
      && reading.composer.state === 'text'
      && RemoteControlTerminal.normalized(reading.composer.text) === composedDraft
  }

  /** Whether the composer still holds our unsubmitted draft for a safe submit-only retry. */
  private static holdsPendingDraft(
    reading: TerminalComposerReading,
    text: string,
    input: RemoteControlTerminalDeliverInput,
    expectedDraft: string,
  ): boolean {
    if (reading.composer.state !== 'text') return false
    if (RemoteControlTerminal.holdsOurText(reading, text, input)) return true
    return input === 'paste'
      && reading.onlyPlaceholders
      && reading.pastePlaceholders > 0
      && RemoteControlTerminal.normalized(reading.composer.text) === expectedDraft
  }

  /** The same normalization as `ScreenTail.normalizeTty`, which `echoHead` is already in. */
  static normalized(text: string): string {
    return text.toLowerCase().replace(/\s+/g, '')
  }

  /** The transcript is a sliding tail, so the newest `at` decides and the count only breaks a tie. */
  private static userTurnsOf(reading: SessionTranscriptReading): UserTurns | null {
    if (reading.kind === 'none') return null
    else if (reading.kind === 'messages') {
      const users = reading.messages.filter((message) => message.role === 'user')
      return {
        count: users.length,
        latest: users.reduce((latest, message) => Math.max(latest, message.at ?? -1), -1),
      }
    } else
      throw new Error(`Unknown transcript reading: ${JSON.stringify(reading)}`)
  }

  /** A user turn newer than the baseline whose normalized head matches the head of our text. */
  private static newerUserTurn(
    baseline: UserTurns | null,
    reading: SessionTranscriptReading,
    text: string,
  ): boolean {
    if (reading.kind === 'none') return false
    else if (reading.kind !== 'messages')
      throw new Error(`Unknown transcript reading: ${JSON.stringify(reading)}`)
    const users = reading.messages.filter((message) => message.role === 'user')
    const current = RemoteControlTerminal.userTurnsOf(reading)
    if (current === null) return false
    let newer: typeof users
    if (baseline === null) newer = users
    else if (current.latest > baseline.latest) newer = users.filter((message) => (message.at ?? -1) > baseline.latest)
    else if (current.latest === baseline.latest && current.count > baseline.count) newer = users.slice(baseline.count)
    else newer = []
    const head = RemoteControlTerminal.normalized(text).slice(0, RemoteControlTerminal.transcriptHeadCharactersConst)
    return newer.some((message) => RemoteControlTerminal.normalized(message.text)
      .slice(0, RemoteControlTerminal.transcriptHeadCharactersConst).startsWith(head))
  }

  /** A user turn written after `since` whose head matches the head of `text`: the agent took the line. */
  static userTurnSince(reading: SessionTranscriptReading, text: string, since: number): boolean {
    if (reading.kind === 'none') return false
    else if (reading.kind !== 'messages')
      throw new Error(`Unknown transcript reading: ${JSON.stringify(reading)}`)
    const head = RemoteControlTerminal.normalized(text).slice(0, RemoteControlTerminal.transcriptHeadCharactersConst)
    return reading.messages.some((message) => message.role === 'user' && message.at !== null && message.at >= since
      && RemoteControlTerminal.normalized(message.text).slice(0, RemoteControlTerminal.transcriptHeadCharactersConst).startsWith(head))
  }

  private static reasonOf(
    code: RemoteControlError['code'],
    state: DeliverState,
  ): RemoteControlTerminalDeliverFailureData['reason'] {
    if (code === 'not-found') return 'not-live'
    else if (code === 'unavailable') return 'disconnected'
    else if (code === 'conflict') return 'read-only'
    else if (code === 'timeout') return state.typed ? 'unproven' : 'not-ready'
    else if (code === 'invalid-request'
      || code === 'protocol-mismatch'
      || code === 'forbidden'
      || code === 'operation-failed')
      return 'failed'
    else
      throw new Error(`Unknown remote control error code: ${JSON.stringify(code)}`)
  }

  private static stageOf(state: DeliverState): RemoteControlTerminalDeliverFailureData['stage'] {
    if (state.entered > 0) return 'submit'
    if (state.typed) return 'compose'
    if (state.attached) return 'ready'
    return 'attach'
  }

  private static deliverError(
    code: RemoteControlError['code'],
    detail: string,
    state: DeliverState,
    reason: RemoteControlTerminalDeliverFailureData['reason'],
  ): RemoteControlStepResult<RemoteControlTerminalDeliverDto> {
    const data: RemoteControlTerminalDeliverFailureData = {
      stage: reason === 'shell-session' ? 'validate' : RemoteControlTerminal.stageOf(state),
      reason,
      typed: state.typed,
      entered: state.entered,
      hint: state.last?.hint ?? null,
      composer: state.last?.composer ?? null,
    }
    return { ok: false, error: { code, detail, data: { ...data } } }
  }

  /**
   * Imports the prompt over one attach: read the whole draft, hand it to `keep`, and only after the
   * keep stored it erase it with DEL and watch the prompt read empty. Never Enter, nothing over a
   * dialog, and not one byte when the keep refuses.
   */
  async take(sessionId: string, keep: RemoteControlTerminalKeep): Promise<RemoteControlTerminalTakeResult> {
    if (this.delivering.has(sessionId))
      return { kind: 'refused', reason: 'in-flight', detail: 'Another delivery to this session is still running' }
    this.delivering.add(sessionId)
    this.sessions.deliveryPending?.(sessionId, true)
    try {
      return await this.takeOnce(sessionId, keep)
    } finally {
      this.delivering.delete(sessionId)
      this.sessions.deliveryPending?.(sessionId, false)
    }
  }

  private async takeOnce(sessionId: string, keep: RemoteControlTerminalKeep): Promise<RemoteControlTerminalTakeResult> {
    const state: TakeState = { done: false, started: false, keeping: false, kept: false, erased: false, transaction: null, keepingWork: null, eraseWork: null }
    const result = await this.once<TakeStep>(
      'take',
      sessionId,
      null,
      undefined,
      (attachId, frame, finish) => {
        const stop = (reason: RemoteControlTerminalTakeRefusal, detail: string): void =>
          finish(RemoteControlTerminal.success({ kind: 'stop', reason, detail }))
        if (frame.type === 'terminal.attached') {
          if (!frame.writer) stop('read-only', 'The terminal attach is read-only')
          else if (state.keeping) stop('unavailable', 'The terminal reattached during the import')
          else if (!state.started) {
            state.started = true
            void this.takePhases(attachId, sessionId, keep, state, finish)
          }
        } else if (frame.type === 'terminal.status') {
          if (frame.status === 'connecting') {
            if (state.keeping) stop('unavailable', 'The terminal disconnected during the import')
          } else if (frame.status === 'read-only')
            stop('read-only', 'The terminal attach is read-only')
          else if (frame.status === 'lost')
            stop(
              frame.code === 'not-live' || frame.code === 'unknown-session' ? 'not-live' : 'unavailable',
              frame.detail ?? 'The terminal was lost',
            )
          else
            throw new Error(`Unknown terminal status: ${JSON.stringify(frame)}`)
        } else if (frame.type === 'terminal.exit')
          stop('not-live', 'The terminal exited during the import')
        else if (frame.type === 'terminal.snapshot'
          || frame.type === 'terminal.data'
          || frame.type === 'terminal.delta'
          || frame.type === 'terminal.resize')
          return
        else
          throw new Error(`Unknown terminal frame: ${JSON.stringify(frame)}`)
      },
      () => { state.done = true; state.transaction?.end() },
    )
    // A store already in flight decides whether a stopped take kept the text.
    await state.keepingWork?.catch(() => {})
    await state.eraseWork?.catch(() => {})
    if (!result.ok)
      return RemoteControlTerminal.takeStopped(state, RemoteControlTerminal.takeReasonOf(result.error.code), result.error.detail)
    const step = result.value
    if (step.kind === 'answer') return step.result
    else if (step.kind === 'stop') return RemoteControlTerminal.takeStopped(state, step.reason, step.detail)
    else
      throw new Error(`Unknown take step: ${JSON.stringify(step)}`)
  }

  /** Shaped like `deliverPhases`: an exception still answers, refused before the keep and partial after it. */
  private async takePhases(
    attachId: string,
    sessionId: string,
    keep: RemoteControlTerminalKeep,
    state: TakeState,
    finish: TakeFinish,
  ): Promise<void> {
    let transaction: EditTransaction | null = null
    try {
      const acquired = await this.terminals.transaction(attachId)
      if ('refused' in acquired) {
        if (acquired.refused === 'busy')
          finish(RemoteControlTerminal.success({ kind: 'stop', reason: 'in-flight', detail: 'Another terminal edit is running' }))
        else if (acquired.refused === 'not-writer')
          finish(RemoteControlTerminal.success({ kind: 'stop', reason: 'read-only', detail: 'The terminal attach is read-only' }))
        else throw new Error(`Unknown transaction refusal: ${JSON.stringify(acquired)}`)
        return
      }
      transaction = acquired
      state.transaction = transaction
      if (state.done) return
      await this.takeSteps(transaction, sessionId, keep, state, finish)
    } catch (error) {
      this.deps.onError(`Remote terminal take failed: ${ErrorText.of(error)}`)
      finish(RemoteControlTerminal.success({ kind: 'stop', reason: 'failed', detail: 'The terminal import operation failed' }))
    } finally {
      transaction?.end()
      state.transaction = null
    }
  }

  private async takeSteps(
    transaction: EditTransaction,
    sessionId: string,
    keep: RemoteControlTerminalKeep,
    state: TakeState,
    finish: TakeFinish,
  ): Promise<void> {
    const answer = (result: RemoteControlTerminalTakeResult): void =>
      finish(RemoteControlTerminal.success({ kind: 'answer', result }))
    const read = await this.sessions.terminalComposerContent(sessionId)
    if (state.done) return
    if (!read.ok) {
      answer({ kind: 'refused', ...RemoteControlTerminal.takeRefusalOf(read.code) })
      return
    }
    const reading = read.reading
    if (!reading.alive) {
      answer({ kind: 'refused', reason: 'not-live', detail: 'The session is not alive' })
      return
    }
    if (reading.hint === 'blocked' || reading.hint === 'waiting') {
      answer({ kind: 'refused', reason: 'dialog', detail: 'The agent is showing a dialog' })
      return
    }
    const content = reading.content
    if (content.kind === 'empty') answer({ kind: 'empty' })
    else if (content.kind === 'absent')
      answer({ kind: 'refused', reason: 'no-prompt', detail: 'No whole prompt box was recognized' })
    else if (content.kind === 'clipped')
      answer({ kind: 'refused', reason: 'too-tall', detail: 'The prompt is taller than the window shows' })
    else if (content.kind === 'placeholder')
      answer({ kind: 'refused', reason: 'placeholder', detail: 'The prompt holds a collapsed paste or an image' })
    else if (content.kind === 'text') {
      state.keeping = true
      state.keepingWork = Promise.resolve(keep(content.text)).then(result => {
        if (result.ok) state.kept = true
        return result
      })
      const kept = await state.keepingWork
      if (!kept.ok) {
        answer({ kind: 'refused', reason: 'keep-refused', detail: kept.detail })
        return
      }
      state.kept = true
      // A stop that arrived while the keep ran has already ended the attach: the note holds the text
      // and the prompt stays as it was.
      if (state.done) return
      state.eraseWork = transaction.write(RemoteControlTerminal.deleteConst.repeat(content.eraseBound)).then(input => {
        if (!('refused' in input) && input.kind === 'sent') state.erased = true
        return input
      })
      const input = await state.eraseWork
      const written = 'refused' in input
        ? RemoteControlTerminal.error<null>('unavailable', 'The terminal attach disconnected')
        : RemoteControlTerminal.inputResult(input)
      if (!written.ok) {
        finish(RemoteControlTerminal.success({
          kind: 'stop',
          reason: RemoteControlTerminal.takeReasonOf(written.error.code),
          detail: written.error.detail,
        }))
        return
      }
      if (state.done) return
      answer(await this.awaitErased(sessionId, state))
    } else
      throw new Error(`Unknown composer content: ${JSON.stringify(content)}`)
  }

  /** The bound can leave DEL over; only a prompt that reads empty proves the draft is gone. */
  private async awaitErased(sessionId: string, state: TakeState): Promise<RemoteControlTerminalTakeResult> {
    const startedAt = this.now()
    for (;;) {
      await this.pause(RemoteControlTerminal.erasePollMillisecondsConst)
      if (!state.done) {
        const read = await this.sessions.terminalComposerContent(sessionId)
        if (read.ok && read.reading.content.kind === 'empty') return { kind: 'taken' }
      }
      if (state.done || this.now() - startedAt >= RemoteControlTerminal.eraseSettleMillisecondsConst)
        return { kind: 'partial', reason: 'text-remains', detail: 'Text is still in the prompt; the note holds all of it' }
    }
  }

  /** Before the keep a stop is a refusal; after it the note already holds the text, so it is partial. */
  private static takeStopped(
    state: TakeState,
    reason: RemoteControlTerminalTakeRefusal,
    detail: string,
  ): RemoteControlTerminalTakeResult {
    if (!state.kept) return { kind: 'refused', reason, detail }
    return { kind: 'partial', reason: state.erased ? 'text-remains' : 'not-erased', detail }
  }

  private static takeReasonOf(code: RemoteControlError['code']): RemoteControlTerminalTakeRefusal {
    if (code === 'not-found') return 'not-live'
    else if (code === 'unavailable' || code === 'timeout') return 'unavailable'
    else if (code === 'conflict') return 'read-only'
    else if (code === 'invalid-request'
      || code === 'protocol-mismatch'
      || code === 'forbidden'
      || code === 'operation-failed')
      return 'failed'
    else
      throw new Error(`Unknown remote control error code: ${JSON.stringify(code)}`)
  }

  private static takeRefusalOf(
    code: Extract<TerminalComposerContentResult, { ok: false }>['code'],
  ): { reason: RemoteControlTerminalTakeRefusal; detail: string } {
    if (code === 'unknown-session') return { reason: 'unknown-session', detail: 'The session is not known' }
    else if (code === 'not-live') return { reason: 'not-live', detail: 'The session is not live' }
    else if (code === 'not-agent') return { reason: 'not-agent', detail: 'Only an agent session has a prompt to import' }
    else if (code === 'no-projection')
      return { reason: 'unavailable', detail: 'The Host did not return the terminal screen' }
    // A Host older than styled rows cannot show a dim placeholder, which would then read as a draft.
    else if (code === 'no-viewport')
      return { reason: 'unreadable', detail: 'The Host sends no styled screen rows; restart it to import' }
    else
      throw new Error(`Unknown composer content refusal: ${JSON.stringify(code)}`)
  }

  private async writeDelivery(attachId: string, data: string, state: DeliverState,
    phase: 'text' | 'first-enter' | 'second-enter'): Promise<RemoteControlStepResult<null>> {
    const pending = this.writeInput(attachId, data).then(result => {
      if (result.ok) {
        if (phase === 'text') state.typed = true
        else if (phase === 'first-enter') state.entered = 1
        else if (phase === 'second-enter') state.entered = 2
        else throw new Error(`Unknown delivery write: ${phase satisfies never}`)
      }
      return result
    })
    state.pendingWrite = pending
    try { return await pending }
    finally { if (state.pendingWrite === pending) state.pendingWrite = null }
  }

  private async writeInput(attachId: string, data: string): Promise<RemoteControlStepResult<null>> {
    try {
      const input = await this.terminals.input(attachId, data)
      return RemoteControlTerminal.inputResult(input)
    } catch (error) {
      this.deps.onError(`Remote terminal send failed: ${ErrorText.of(error)}`)
      return RemoteControlTerminal.error('operation-failed', 'The terminal send operation failed')
    }
  }

  private static inputResult(input: TerminalInputResult): RemoteControlStepResult<null> {
    if (input.kind === 'sent') return RemoteControlTerminal.success(null)
    else if (input.kind === 'not-writer') return RemoteControlTerminal.error('conflict', 'The terminal attach is read-only')
    else if (input.kind === 'unknown-attach') return RemoteControlTerminal.error('unavailable', 'The terminal attach disappeared')
    else throw new Error(`Unknown terminal input result: ${JSON.stringify(input)}`)
  }

  attachLive(...args: Parameters<RemoteControlLiveTerminal['attachLive']>): ReturnType<RemoteControlLiveTerminal['attachLive']> {
    return this.live.attachLive(...args)
  }

  inputLive(...args: Parameters<RemoteControlLiveTerminal['inputLive']>): ReturnType<RemoteControlLiveTerminal['inputLive']> {
    return this.live.inputLive(...args)
  }

  resizeLive(...args: Parameters<RemoteControlLiveTerminal['resizeLive']>): ReturnType<RemoteControlLiveTerminal['resizeLive']> {
    return this.live.resizeLive(...args)
  }

  setLiveActive(...args: Parameters<RemoteControlLiveTerminal['setLiveActive']>): ReturnType<RemoteControlLiveTerminal['setLiveActive']> {
    return this.live.setLiveActive(...args)
  }

  pasteImageLive(...args: Parameters<RemoteControlLiveTerminal['pasteImageLive']>): ReturnType<RemoteControlLiveTerminal['pasteImageLive']> {
    return this.live.pasteImageLive(...args)
  }

  pasteFileLive(...args: Parameters<RemoteControlLiveTerminal['pasteFileLive']>): ReturnType<RemoteControlLiveTerminal['pasteFileLive']> {
    return this.live.pasteFileLive(...args)
  }

  detachLive(...args: Parameters<RemoteControlLiveTerminal['detachLive']>): ReturnType<RemoteControlLiveTerminal['detachLive']> {
    return this.live.detachLive(...args)
  }

  detachOwner(...args: Parameters<RemoteControlLiveTerminal['detachOwner']>): ReturnType<RemoteControlLiveTerminal['detachOwner']> {
    return this.live.detachOwner(...args)
  }

  private once<T>(
    kind: 'peek' | 'send' | 'deliver' | 'take',
    sessionId: string,
    size: TerminalAttachSpec['size'],
    timeoutMilliseconds: number | undefined,
    onFrame: (
      attachId: string,
      frame: TerminalFrame,
      finish: (result: RemoteControlStepResult<T>) => void,
    ) => void | Promise<void>,
    onFinish: () => void = () => {},
  ): Promise<RemoteControlStepResult<T>> {
    const attachId = `control-${kind}:${this.internalAttachId()}`
    return new Promise((resolve) => {
      let settled = false
      let attached = false
      let attachComplete = false
      const timer = setTimeout(() => finish(RemoteControlTerminal.error(
        'timeout',
        `The terminal ${kind} operation timed out`,
      )), timeoutMilliseconds ?? this.timeoutMilliseconds)
      const finish = (result: RemoteControlStepResult<T>): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        onFinish()
        if (attached || !attachComplete)
          this.terminals.detach(attachId)
        resolve(result)
      }
      const failed = (error: unknown): void => {
        this.deps.onError(`Remote terminal ${kind} failed: ${ErrorText.of(error)}`)
        finish(RemoteControlTerminal.error('operation-failed', `The terminal ${kind} operation failed`))
      }
      void this.terminals.attach(attachId, { sessionId, size }, {
        source: 'remote',
        onFrame: frame => {
          if (settled) return
          try { void Promise.resolve(onFrame(attachId, frame, finish)).catch(failed) }
          catch (error) { failed(error) }
        },
      }).then(answer => {
        attachComplete = true
        if (answer.ok) attached = true
        else finish(RemoteControlTerminal.attachError(answer))
      }, error => {
        attachComplete = true
        this.terminals.detach(attachId)
        failed(error)
      })
    })
  }

  private static attachError<T>(
    answer: Exclude<TerminalAttachResult, { ok: true }>,
  ): RemoteControlStepResult<T> {
    if (answer.code === 'host-unreachable')
      return RemoteControlTerminal.error('unavailable', answer.detail)
    else if (answer.code === 'not-live' || answer.code === 'unknown-session')
      return RemoteControlTerminal.error('not-found', answer.detail)
    else
      throw new Error(`Unknown terminal attach refusal: ${JSON.stringify(answer)}`)
  }

  private static statusError<T>(
    frame: Extract<TerminalFrame, { type: 'terminal.status' }>,
  ): RemoteControlStepResult<T> {
    if (frame.status !== 'lost')
      throw new Error(`Terminal status is not lost: ${JSON.stringify(frame)}`)
    return frame.code === 'not-live' || frame.code === 'unknown-session'
      ? RemoteControlTerminal.error('not-found', frame.detail ?? 'The terminal was lost')
      : RemoteControlTerminal.error('unavailable', frame.detail ?? 'The terminal was lost')
  }

  private static success<T>(value: T): RemoteControlStepResult<T> {
    return { ok: true, value }
  }

  private static error<T>(
    code: RemoteControlError['code'],
    detail: string,
  ): RemoteControlStepResult<T> {
    return { ok: false, error: { code, detail } }
  }
}
