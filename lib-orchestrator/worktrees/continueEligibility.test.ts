import { describe, expect, it } from 'vitest'

import type { SessionRecord } from '../sessionManager/worktreeSessionRecords'
import { ContinueEligibility } from './continueEligibility'

function baseRecord(overrides: Partial<SessionRecord> = {}): SessionRecord {
  return {
    sessionId: 's1',
    kind: 'agent',
    title: 'Work',
    directory: { mode: 'adHoc', path: 'Q:/work/app' },
    agent: { agentId: 'claude', launchMode: 'new', nativeSessionId: 'conv-1', nativeSessionIdSource: 'claude-statusline' },
    worktree: { kind: 'svn', worktreePath: 'Q:/work/app/.worktrees/wt1', repositoryRoot: 'Q:/work/app', branch: 'svn://r', baseCommit: 'r1' },
    binding: null,
    life: 'live',
    createdAt: 1,
    ...overrides,
  }
}

describe('ContinueEligibility', () => {
  it('allows local SVN worktree sessions for claude, codex and antigravity with a confirmed conversation id', () => {
    for (const [agentId, source] of [
      ['claude', 'claude-statusline'],
      ['codex', 'codex-app-server'],
      ['antigravity', 'antigravity-statusline'],
    ] as const) {
      const record = baseRecord({ agent: { agentId, launchMode: 'new', nativeSessionId: 'conv-1', nativeSessionIdSource: source } })
      expect(ContinueEligibility.of(record, 'local')).toEqual({ ok: true })
    }
  })

  it('refuses remote peers with remote-peer', () => {
    expect(ContinueEligibility.of(baseRecord(), 'remote')).toMatchObject({ ok: false, refusal: 'remote-peer' })
  })

  it('refuses git or non-worktree sessions with not-svn', () => {
    expect(ContinueEligibility.of(baseRecord({ worktree: undefined }), 'local')).toMatchObject({ ok: false, refusal: 'not-svn' })
    expect(ContinueEligibility.of(baseRecord({
      worktree: { kind: 'git', worktreePath: 'Q:/wt', repositoryRoot: 'Q:/app', branch: 'b', baseCommit: 'abc' },
    }), 'local')).toMatchObject({ ok: false, refusal: 'not-svn' })
  })

  it('refuses shell sessions with not-agent', () => {
    expect(ContinueEligibility.of(baseRecord({ kind: 'shell', agent: undefined }), 'local')).toMatchObject({ ok: false, refusal: 'not-agent' })
  })

  it('refuses unconfirmed conversation ids with unconfirmed-conversation', () => {
    expect(ContinueEligibility.of(baseRecord({
      agent: { agentId: 'claude', launchMode: 'new', nativeSessionId: 'minted-only' },
    }), 'local')).toMatchObject({ ok: false, refusal: 'unconfirmed-conversation' })
    expect(ContinueEligibility.of(baseRecord({
      agent: { agentId: 'claude', launchMode: 'new' },
    }), 'local')).toMatchObject({ ok: false, refusal: 'unconfirmed-conversation' })
  })

  it('refuses plan and plan-coop ticket stages with plan-stage, and allows implement', () => {
    const ticket = (stage: 'plan' | 'plan-coop' | 'implement') => ({
      tickets: [{ tracker: 't-1', project: 'p', ticket: '1' }],
      stage,
      group: 'g1',
      plan: null,
    })
    expect(ContinueEligibility.of(baseRecord({ ticket: ticket('plan') }), 'local')).toMatchObject({ ok: false, refusal: 'plan-stage' })
    expect(ContinueEligibility.of(baseRecord({ ticket: ticket('plan-coop') }), 'local')).toMatchObject({ ok: false, refusal: 'plan-stage' })
    expect(ContinueEligibility.of(baseRecord({ ticket: ticket('implement') }), 'local')).toEqual({ ok: true })
  })
})
