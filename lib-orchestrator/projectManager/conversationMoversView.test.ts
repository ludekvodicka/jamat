import { describe, expect, it } from 'vitest'

import { ConversationMoversView } from './conversationMoversView'

describe('ConversationMoversView', () => {
  it('returns the mover for claude, codex and antigravity and throws for an unknown agent id', async () => {
    const opts = { backupsDirectory: 'Q:/tmp/backups' }
    const claude = ConversationMoversView.of('claude', opts)
    expect(claude.agentId).toBe('claude')
    expect(await claude.move('c1', 'Q:/wt', 'Q:/main')).toEqual({ kind: 'unchanged' })

    const codex = ConversationMoversView.of('codex', opts)
    expect(codex.agentId).toBe('codex')
    expect(await codex.move('c2', 'Q:/wt', 'Q:/main')).toEqual({ kind: 'unchanged' })

    const agy = ConversationMoversView.of('antigravity', opts)
    expect(agy.agentId).toBe('antigravity')

    expect(() => ConversationMoversView.of('unknown' as never, opts)).toThrow(/Unknown provider agent/)
  })
})
