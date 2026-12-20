import { describe, expect, it } from 'vitest'

import type { RemoteControlStepResult, RemoteControlTerminalDeliverDto } from '../../../lib-orchestrator/remoteControl/remoteControlApi.types'
import type { RemoteControlTerminalDeliverOptions } from '../../../lib-orchestrator/remoteControl/remoteControl'
import type {
  RemoteControlTerminalKeep,
  RemoteControlTerminalResubmitOptions,
  RemoteControlTerminalResubmitOutcome,
  RemoteControlTerminalTakeResult,
} from '../../../lib-orchestrator/remoteControl/remoteControlTerminal'
import type {
  SessionInfo,
  SessionsSnapshot,
  TerminalComposerContentResult,
  TerminalComposerResult,
} from '../../../lib-orchestrator/sessionManager/sessionManagerApi.types'
import type { SessionTranscriptReading } from '../../../lib-orchestrator/sessionTranscriptReader/sessionTranscriptReaderApi.types'
import { SessionNotifyDelivery } from './sessionNotifyDelivery'

describe('app-orchestrator/app/sessions/sessionNotifyDelivery', () => {
  const none: SessionTranscriptReading = { kind: 'none', code: 'transcript-not-found', reason: 'none' }
  const turns = (...messages: { text: string; at: number }[]): SessionTranscriptReading => ({
    kind: 'messages',
    messages: messages.map((message) => ({ role: 'user', textTruncated: false, ...message })),
    bounds: { maxMessages: 50, maxCharactersPerMessage: 4_000, scannedBytes: 1 },
    earlierContentOmitted: false,
  })
  const defaultContent: TerminalComposerContentResult = {
    ok: true,
    reading: { agentId: 'claude', alive: true, hint: 'idle', content: { kind: 'text', text: 'user draft', eraseBound: 16 } },
  }
  const defaultComposer: TerminalComposerResult = {
    ok: true,
    reading: {
      agentId: 'claude',
      alive: true,
      hint: 'idle',
      composer: { state: 'empty' },
      queuedRow: false,
      queuedCount: 0,
      echoHead: null,
      pastePlaceholders: 0,
      onlyPlaceholders: false,
    },
  }

  function harness(sessions: Partial<SessionInfo>[], answer: RemoteControlStepResult<RemoteControlTerminalDeliverDto>, input: {
    transcript?: SessionTranscriptReading
    resubmit?: RemoteControlTerminalResubmitOutcome[]
    composer?: TerminalComposerResult
    content?: TerminalComposerContentResult
    take?: (sessionId: string, keep: RemoteControlTerminalKeep) => Promise<RemoteControlTerminalTakeResult>
    lastUserInputAt?: number | null
  } = {}): {
    delivery: SessionNotifyDelivery
    calls: { sessionId: string; text: string; options: RemoteControlTerminalDeliverOptions }[]
    resubmits: { sessionId: string; text: string; options: RemoteControlTerminalResubmitOptions }[]
    holds: string[]
  } {
    const calls: { sessionId: string; text: string; options: RemoteControlTerminalDeliverOptions }[] = []
    const resubmits: { sessionId: string; text: string; options: RemoteControlTerminalResubmitOptions }[] = []
    const holds: string[] = []
    const queue = [...(input.resubmit ?? [])]
    const delivery = new SessionNotifyDelivery(
      {
        snapshot: () => ({ sessions }) as unknown as SessionsSnapshot,
        deliveryPending: (sessionId, pending) => { holds.push(`${pending ? 'hold' : 'release'} ${sessionId}`) },
        terminalComposer: async () => input.composer ?? defaultComposer,
        terminalComposerContent: async () => input.content ?? defaultContent,
        lastUserInputAt: () => input.lastUserInputAt ?? null,
      },
      {
        deliver: async (sessionId, text, options) => {
          calls.push({ sessionId, text, options })
          return answer
        },
        resubmitDraft: async (sessionId, text, options) => {
          resubmits.push({ sessionId, text, options })
          return queue.shift() ?? 'unproven'
        },
        take: async (sessionId, keep) => input.take ? input.take(sessionId, keep) : { kind: 'taken' },
      },
      { read: async () => input.transcript ?? none },
    )
    return { delivery, calls, resubmits, holds }
  }

  const delivered: RemoteControlStepResult<RemoteControlTerminalDeliverDto> = {
    ok: true,
    value: {
      sessionId: 'coordinator', accepted: true, characterCount: 4, delivered: true, input: 'paste', composeProof: 'text',
      proof: 'transcript', submitKey: 'enter', readyAfterMs: 1, submittedAfterMs: 1,
    },
  }
  const refused = (
    reason: string,
    typed: boolean,
    composer: { state: 'text'; text: string } | null = null,
  ): RemoteControlStepResult<RemoteControlTerminalDeliverDto> => ({
    ok: false,
    error: { code: 'conflict', detail: reason, data: { stage: typed ? 'submit' : 'ready', reason, typed, entered: 0, hint: null, composer } },
  })
  const live = { sessionId: 'coordinator', kind: 'agent' as const, life: 'live' as const }

  it('types the line into a live agent session, queued behind a running turn', async () => {
    const it_ = harness([live], delivered)

    expect(await it_.delivery.deliver('coordinator', 'wake', 0)).toBe('delivered')
    expect(it_.calls).toEqual([{ sessionId: 'coordinator', text: 'wake', options: expect.objectContaining({ input: 'paste', queue: true }) }])
  })

  it('maps foreign-draft, dialog, not-live, shell-session, and transient failures into typed deferrals without typing over drafts', async () => {
    expect(await harness([live], refused('foreign-draft', false, { state: 'text', text: 'user draft' })).delivery.deliver('coordinator', 'wake', 0))
      .toEqual({ kind: 'deferred', reason: 'foreign-draft', draft: 'user draft', hasDraft: true, draftCopyable: true })

    expect(await harness([live], refused('foreign-draft', false, { state: 'text', text: '[Pasted text #1 +10 lines]' }), {
      content: { ok: true, reading: { agentId: 'claude', alive: true, hint: 'idle', content: { kind: 'placeholder' } } },
    }).delivery.deliver('coordinator', 'wake', 0))
      .toEqual({ kind: 'deferred', reason: 'foreign-draft', draft: '[Pasted text #1 +10 lines]', hasDraft: true, draftCopyable: false })

    expect(await harness([live], refused('foreign-draft', false, { state: 'text', text: 'clipped line' }), {
      content: { ok: true, reading: { agentId: 'claude', alive: true, hint: 'idle', content: { kind: 'clipped' } } },
    }).delivery.deliver('coordinator', 'wake', 0))
      .toEqual({ kind: 'deferred', reason: 'foreign-draft', draft: 'clipped line', hasDraft: true, draftCopyable: false })

    expect(await harness([live], refused('dialog', false)).delivery.deliver('coordinator', 'wake', 0))
      .toEqual({ kind: 'deferred', reason: 'dialog' })

    expect(await harness([live], refused('not-live', false)).delivery.deliver('coordinator', 'wake', 0))
      .toEqual({ kind: 'deferred', reason: 'not-live' })

    expect(await harness([live], refused('in-flight', false)).delivery.deliver('coordinator', 'wake', 0))
      .toEqual({ kind: 'deferred', reason: 'transient' })

    expect(await harness([live], refused('shell-session', false)).delivery.deliver('coordinator', 'wake', 0))
      .toBe('gone')

    const ended = harness([{ ...live, life: 'ended' }], delivered)
    expect(await ended.delivery.deliver('coordinator', 'wake', 0)).toEqual({ kind: 'deferred', reason: 'transient' })
    expect(ended.calls).toEqual([])
  })

  it('answers typed, not delivered, for a line that reached the composer without a proven submit (Mirabia 133)', async () => {
    expect(await harness([live], refused('unproven', true)).delivery.deliver('coordinator', 'wake', 0)).toBe('typed')
    expect(await harness([live], refused('draft-remains', true)).delivery.deliver('coordinator', 'wake', 0)).toBe('typed')
  })

  it('types nothing for a line the transcript already holds since the item was written', async () => {
    const it_ = harness([live], delivered, { transcript: turns({ text: 'wake', at: 20 }) })

    expect(await it_.delivery.deliver('coordinator', 'wake', 10)).toBe('delivered')
    expect(it_.calls).toEqual([])
    expect(await harness([live], delivered, { transcript: turns({ text: 'wake', at: 5 }) }).delivery.deliver('coordinator', 'wake', 10)).toBe('delivered')
    expect(await harness([live], refused('unproven', true), { transcript: turns({ text: 'wake', at: 5 }) }).delivery.deliver('coordinator', 'wake', 10)).toBe('typed')
  })

  it('counts a typed line taken only when the transcript holds its turn since the item, and holds the gate as pending input', async () => {
    const taken = (transcript: SessionTranscriptReading) => harness([live], delivered, { transcript }).delivery.taken('coordinator', 'wake', 10)
    expect(await taken(turns({ text: 'wake', at: 11 }))).toBe(true)
    expect(await taken(turns({ text: 'wake', at: 9 }))).toBe(false)
    expect(await taken(turns({ text: 'other', at: 11 }))).toBe(false)
    expect(await taken(none)).toBe(false)

    const it_ = harness([live], delivered)
    it_.delivery.holding('coordinator', true)
    it_.delivery.holding('coordinator', false)
    expect(it_.holds).toEqual(['hold coordinator', 'release coordinator'])
  })

  it('retries submit-only on taken() when deliver ended with draft-remains, and stops once cleared or released', async () => {
    const it_ = harness(
      [live],
      refused('draft-remains', true, { state: 'text', text: '[Pasted text #1 +122 lines]' }),
      { resubmit: ['draft-remains', 'delivered'] },
    )
    expect(await it_.delivery.deliver('coordinator', 'wake', 10)).toBe('typed')
    expect(await it_.delivery.taken('coordinator', 'wake', 10)).toBe(false)
    expect(await it_.delivery.taken('coordinator', 'wake', 10)).toBe(true)
    expect(await it_.delivery.taken('coordinator', 'wake', 10)).toBe(false)
    expect(it_.resubmits).toEqual([
      { sessionId: 'coordinator', text: 'wake', options: expect.objectContaining({ input: 'paste', expectedDraft: '[pastedtext#1+122lines]', queue: true }) },
      { sessionId: 'coordinator', text: 'wake', options: expect.objectContaining({ input: 'paste', expectedDraft: '[pastedtext#1+122lines]', queue: true }) },
    ])

    const cleared = harness(
      [live],
      refused('draft-remains', true, { state: 'text', text: 'wake' }),
      { resubmit: ['unproven'] },
    )
    expect(await cleared.delivery.deliver('coordinator', 'wake', 10)).toBe('typed')
    expect(await cleared.delivery.taken('coordinator', 'wake', 10)).toBe(false)
    expect(await cleared.delivery.taken('coordinator', 'wake', 10)).toBe(false)
    expect(cleared.resubmits).toHaveLength(1)

    const released = harness(
      [live],
      refused('draft-remains', true, { state: 'text', text: 'wake' }),
      { resubmit: ['delivered'] },
    )
    expect(await released.delivery.deliver('coordinator', 'wake', 10)).toBe('typed')
    released.delivery.holding('coordinator', false)
    expect(await released.delivery.taken('coordinator', 'wake', 10)).toBe(false)
    expect(released.resubmits).toHaveLength(0)

    const lateRender = harness(
      [live],
      refused('text-not-visible', true, null),
      { resubmit: ['delivered'] },
    )
    expect(await lateRender.delivery.deliver('coordinator', 'wake', 10)).toBe('typed')
    expect(await lateRender.delivery.taken('coordinator', 'wake', 10)).toBe(true)
    expect(lateRender.resubmits).toEqual([
      { sessionId: 'coordinator', text: 'wake', options: expect.objectContaining({ input: 'paste', expectedDraft: '', queue: true }) },
    ])
  })

  it('gives up on a session that no longer exists or has no composer', async () => {
    expect(await harness([], delivered).delivery.deliver('coordinator', 'wake', 0)).toBe('gone')
    expect(await harness([{ ...live, kind: 'shell' }], delivered).delivery.deliver('coordinator', 'wake', 0)).toBe('gone')
  })

  it('reads composerState accurately across empty, text, dialog, working, and not-live states', async () => {
    expect(await harness([live], delivered).delivery.composerState('coordinator')).toBe('empty')
    expect(await harness([live], delivered, {
      composer: { ok: true, reading: { ...defaultComposer.reading, composer: { state: 'text', text: 'abc' } } },
    }).delivery.composerState('coordinator')).toBe('text')
    expect(await harness([live], delivered, {
      composer: { ok: true, reading: { ...defaultComposer.reading, hint: 'waiting' } },
    }).delivery.composerState('coordinator')).toBe('dialog')
    expect(await harness([live], delivered, {
      composer: { ok: true, reading: { ...defaultComposer.reading, composer: { state: 'absent' } } },
    }).delivery.composerState('coordinator')).toBe('working')
    expect(await harness([live], delivered, {
      composer: { ok: true, reading: { ...defaultComposer.reading, alive: false } },
    }).delivery.composerState('coordinator')).toBe('not-live')
    expect(await harness([{ ...live, life: 'ended' }], delivered).delivery.composerState('coordinator')).toBe('not-live')
  })

  it('readDraft uses terminalComposerContent and refuses clipped or placeholder drafts', async () => {
    expect(await harness([live], delivered).delivery.readDraft('coordinator')).toEqual({ ok: true, draft: 'user draft' })
    expect(await harness([live], delivered, {
      content: { ok: true, reading: { agentId: 'claude', alive: true, hint: 'idle', content: { kind: 'empty' } } },
    }).delivery.readDraft('coordinator')).toEqual({ ok: true, draft: null })
    expect(await harness([live], delivered, {
      content: { ok: true, reading: { agentId: 'claude', alive: true, hint: 'idle', content: { kind: 'clipped' } } },
    }).delivery.readDraft('coordinator')).toMatchObject({ ok: false, code: 'conflict' })
    expect(await harness([live], delivered, {
      content: { ok: true, reading: { agentId: 'claude', alive: true, hint: 'idle', content: { kind: 'placeholder' } } },
    }).delivery.readDraft('coordinator')).toMatchObject({ ok: false, code: 'conflict' })
  })

  it('clearDraft verifies expectedDraft through RemoteControlTerminal.take and refuses with conflict when live text changed', async () => {
    const matched = harness([live], delivered, {
      take: async (_sessionId, keep) => {
        const result = await keep('hello world')
        return result.ok ? { kind: 'taken' } : { kind: 'refused', reason: 'keep-refused', detail: result.detail }
      },
    })
    expect(await matched.delivery.clearDraft('coordinator', 'hello world')).toEqual({ ok: true })

    const drifted = harness([live], delivered, {
      take: async (_sessionId, keep) => {
        const result = await keep('hello world edited')
        return result.ok ? { kind: 'taken' } : { kind: 'refused', reason: 'keep-refused', detail: result.detail }
      },
    })
    expect(await drifted.delivery.clearDraft('coordinator', 'hello world')).toEqual({
      ok: false,
      code: 'conflict',
      detail: 'The composer draft changed before it could be cleared',
    })
  })
})
