import { describe, expect, it, vi } from 'vitest'

import { WorktreeSettings } from '../../../lib-orchestrator/clientApi/worktreeSettings'
import type { RemoteControlTerminalDeliverDto } from '../../../lib-orchestrator/remoteControl/remoteControlApi.types'
import type { SessionRecordContinuation } from '../../../lib-orchestrator/sessionManager/records/sessionRecord.types'
import type { SessionTranscriptAccess } from '../sessionTranscript/sessionTranscriptAccess'
import { ContinuationDelivery } from './continuationDelivery'

describe('ContinuationDelivery', () => {
  const noneReading: Awaited<ReturnType<SessionTranscriptAccess['read']>> = { kind: 'none', code: 'transcript-not-found', reason: 'none' }
  const okDto = {
    sessionId: 's1',
    accepted: true,
    characterCount: 10,
    input: 'paste',
    composeProof: 'screen',
    submitProof: 'transcript',
    readyWaitMs: 10,
    submitWaitMs: 10,
  } as unknown as RemoteControlTerminalDeliverDto

  const baseContinuation = (overrides: Partial<SessionRecordContinuation> = {}): SessionRecordContinuation => ({
    actionId: 'act-1',
    revisions: [101, 102],
    mainDir: 'Q:/work/A&B %TEMP%/$1',
    step: 'delivering',
    ...overrides,
  })

  it('fills revisions, preserves paths with & and %, and appends the configured agent language', async () => {
    const deliver = vi.fn(async () => ({ ok: true as const, value: okDto }))
    const delivery = new ContinuationDelivery({
      terminal: { deliver },
      transcripts: { read: vi.fn(async () => noneReading) },
      worktreeSettings: () => ({ continuePrompt: WorktreeSettings.defaultContinuePromptConst }),
      agentLanguage: () => 'Czech',
    })

    const res = await delivery.deliver('s1', baseContinuation())
    expect(res).toEqual({ ok: true })
    expect(deliver).toHaveBeenCalledTimes(1)
    const sentText = (deliver.mock.calls[0] as unknown[])[1] as string
    expect(sentText).toContain('r101, r102')
    expect(sentText).toContain('Q:/work/A&B %TEMP%/$1')
    expect(sentText).toContain('Czech')
  })

  it('sends nothing when delivered is already stamped', async () => {
    const deliver = vi.fn()
    const delivery = new ContinuationDelivery({
      terminal: { deliver },
      transcripts: { read: vi.fn(async () => noneReading) },
      worktreeSettings: () => ({ continuePrompt: 'Committed {revisions} at {path}' }),
      agentLanguage: () => undefined,
    })

    expect(await delivery.deliver('s1', baseContinuation({ delivered: true }))).toEqual({ ok: true })
    expect(deliver).not.toHaveBeenCalled()
  })

  it('reports exited: true when the resumed session exits before becoming ready', async () => {
    const deliver = vi.fn(async () => ({
      ok: false as const,
      error: { code: 'conflict' as const, detail: 'Session is not live', data: { reason: 'not-live' } },
    }))
    const delivery = new ContinuationDelivery({
      terminal: { deliver },
      transcripts: { read: vi.fn(async () => noneReading) },
      worktreeSettings: () => ({ continuePrompt: 'Committed {revisions} at {path}' }),
      agentLanguage: () => undefined,
      sessionOf: () => ({ life: 'ended', endedReason: 'Claude binary not found', exitCode: 1 }),
    })

    expect(await delivery.deliver('s1', baseContinuation())).toEqual({
      ok: false,
      reason: 'Claude binary not found',
      exited: true,
    })
  })
})
