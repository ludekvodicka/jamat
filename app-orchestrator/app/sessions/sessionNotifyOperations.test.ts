import { describe, expect, it, vi } from 'vitest'

import { RemoteControlPeerConst } from '../../../lib-orchestrator/remoteControl/remoteControlPeerProtocol'
import type { SessionBlockedNotifyInfo } from '../../../lib-orchestrator/sessionManager/sessionManagerApi.types'
import type {
  SessionNotifyClearDraftResult,
  SessionNotifyDeliverNowOutcome,
  SessionNotifyReadDraftResult,
} from '../../../lib-orchestrator/sessionManager/sessionManager'
import { RegistryBench } from '../remoteControl/fixtures/registryBench'
import { SessionNotifyOperations } from './sessionNotifyOperations'

describe('app-orchestrator/app/sessions/sessionNotifyOperations', () => {
  const sampleEntry: SessionBlockedNotifyInfo = {
    id: 'wake-1',
    reason: 'foreign-draft',
    text: 'Ticket #2 closed. Continue.',
    since: 1_000,
    deferredAt: 1_050,
    hasDraft: true,
  }

  function harness(input: {
    blocked?: readonly SessionBlockedNotifyInfo[]
    readDraft?: () => Promise<SessionNotifyReadDraftResult>
    clearDraft?: (sessionId: string, expectedDraft: string) => Promise<SessionNotifyClearDraftResult>
    deliverNow?: (sessionId: string, id: string) => Promise<SessionNotifyDeliverNowOutcome>
    dismiss?: (sessionId: string, id: string) => Promise<'dismissed' | 'not-found'>
  } = {}) {
    const blocked = input.blocked ?? [sampleEntry]
    const readDraft = vi.fn(input.readDraft ?? (async () => ({ ok: true as const, draft: 'unsent draft' })))
    const clearDraft = vi.fn(input.clearDraft ?? (async () => ({ ok: true as const })))
    const deliverNow = vi.fn(input.deliverNow ?? (async () => 'delivered' as const))
    const dismiss = vi.fn(input.dismiss ?? (async () => 'dismissed' as const))
    const bench = new RegistryBench()
    new SessionNotifyOperations(
      { blockedOf: (sessionId) => sessionId === 's1' ? blocked : [], dismiss, deliverNow },
      { readDraft, clearDraft },
    ).register(bench.registry)
    const call = (body: unknown) => bench.call('sessions.notifyAction', body, 'window')
    return { call, readDraft, clearDraft, deliverNow, dismiss }
  }

  it('keeps sessions.notifyAction local-only and excluded from RemoteControlPeerConst.controlOperations', () => {
    expect((RemoteControlPeerConst.controlOperations as readonly string[]).includes('sessions.notifyAction')).toBe(false)
  })

  it('reads the live draft and returns conflict when the prompt is clipped or placeholder', async () => {
    const ok = harness()
    expect(await ok.call({ sessionId: 's1', id: 'wake-1', action: 'read-draft' }))
      .toEqual({ ok: true, value: { ok: true, draft: 'unsent draft' } })

    const clipped = harness({
      readDraft: async () => ({ ok: false, code: 'conflict', detail: 'The prompt is taller than the window shows' }),
    })
    expect(await clipped.call({ sessionId: 's1', id: 'wake-1', action: 'read-draft' }))
      .toEqual({ ok: false, error: { code: 'conflict', detail: 'The prompt is taller than the window shows' } })
  })

  it('delivers send-now with and without clearDraft and rejects mismatched clearDraft with conflict', async () => {
    const plain = harness()
    expect(await plain.call({ sessionId: 's1', id: 'wake-1', action: 'send-now' }))
      .toEqual({ ok: true, value: { ok: true, outcome: 'delivered' } })
    expect(plain.clearDraft).not.toHaveBeenCalled()
    expect(plain.deliverNow).toHaveBeenCalledWith('s1', 'wake-1')

    const withClear = harness()
    expect(await withClear.call({ sessionId: 's1', id: 'wake-1', action: 'send-now', clearDraft: 'unsent draft' }))
      .toEqual({ ok: true, value: { ok: true, outcome: 'delivered' } })
    expect(withClear.clearDraft).toHaveBeenCalledWith('s1', 'unsent draft')
    expect(withClear.deliverNow).toHaveBeenCalledWith('s1', 'wake-1')

    const drifted = harness({
      clearDraft: async () => ({ ok: false, code: 'conflict', detail: 'The composer draft changed before it could be cleared' }),
    })
    expect(await drifted.call({ sessionId: 's1', id: 'wake-1', action: 'send-now', clearDraft: 'old draft' }))
      .toEqual({ ok: false, error: { code: 'conflict', detail: 'The composer draft changed before it could be cleared' } })
    expect(drifted.deliverNow).not.toHaveBeenCalled()
  })

  it('rejects stale ids with not-found before clearing any draft and handles dismiss', async () => {
    const stale = harness({
      blocked: [],
      dismiss: async () => 'not-found',
    })
    expect(await stale.call({ sessionId: 's1', id: 'stale-id', action: 'send-now', clearDraft: 'keep me' }))
      .toEqual({ ok: false, error: { code: 'not-found', detail: 'Blocked wake not found' } })
    expect(stale.clearDraft).not.toHaveBeenCalled()
    expect(await stale.call({ sessionId: 's1', id: 'stale-id', action: 'dismiss' }))
      .toEqual({ ok: false, error: { code: 'not-found', detail: 'Blocked wake not found' } })

    const active = harness()
    expect(await active.call({ sessionId: 's1', id: 'wake-1', action: 'dismiss' }))
      .toEqual({ ok: true, value: { ok: true, outcome: 'dismissed' } })
    expect(active.dismiss).toHaveBeenCalledWith('s1', 'wake-1')
  })
})
