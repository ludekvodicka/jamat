import type { ConversationMoveResult, ProviderConversationMover } from '../providerContract.types'

/** Claude resumes a conversation by id from any directory without rewriting its store (E1). */
export class ClaudeConversationMover implements ProviderConversationMover {
  readonly agentId = 'claude' as const

  async move(_conversationId: string, _fromDir: string, _toDir: string): Promise<ConversationMoveResult> {
    return { kind: 'unchanged' }
  }
}
