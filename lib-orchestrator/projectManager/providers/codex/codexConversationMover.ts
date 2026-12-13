import type { ConversationMoveResult, ProviderConversationMover } from '../providerContract.types'

/** Codex takes its new cwd through `-C` or the relayed `thread/resume` params (D5, D6). */
export class CodexConversationMover implements ProviderConversationMover {
  readonly agentId = 'codex' as const

  async move(_conversationId: string, _fromDir: string, _toDir: string): Promise<ConversationMoveResult> {
    return { kind: 'unchanged' }
  }
}
