import { AntigravityConversationMover, type AntigravityConversationMoverOptions } from './providers/antigravity/antigravityConversationMover'
import { ClaudeConversationMover } from './providers/claude/claudeConversationMover'
import { CodexConversationMover } from './providers/codex/codexConversationMover'
import type { ConversationMoveResult, ProviderAgentId, ProviderConversationMover } from './providers/providerContract.types'

export type { ConversationMoveResult, ProviderConversationMover }

/**
 * The one registry view over concrete conversation movers (D5): generic continuation logic depends
 * only on `ProviderConversationMover` and looks up the mover here by agent id.
 */
export class ConversationMoversView {
  static of(agentId: ProviderAgentId, antigravityOptions: AntigravityConversationMoverOptions): ProviderConversationMover {
    switch (agentId) {
      case 'claude': return new ClaudeConversationMover()
      case 'codex': return new CodexConversationMover()
      case 'antigravity': return new AntigravityConversationMover(antigravityOptions)
      default: throw new Error(`Unknown provider agent for conversation move: ${JSON.stringify(agentId satisfies never)}`)
    }
  }
}
