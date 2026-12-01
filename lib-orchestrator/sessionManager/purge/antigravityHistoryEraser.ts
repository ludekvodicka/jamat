import { AntigravityConfigHome } from '../../shared/antigravityConfigHome'
import type { AgentConversation, AgentHistoryEraser, ErasureReport } from './agentHistoryEraser.types'
import { ErasureLedger } from './erasureLedger'

export interface AntigravityHistoryEraserOptions {
  /** Antigravity CLI home directory (`~/.gemini/antigravity-cli`). */
  home?: string
  /** Returns depth-1/depth-2 sub-agent conversation ids spawned by a conversation. */
  childrenOf?: (conversationId: string) => readonly string[] | Promise<readonly string[]>
}

/**
 * What Antigravity CLI (`agy`) keeps of one conversation by its id: its brain directory
 * (`<home>/brain/<conversationId>`), its SQLite conversation store
 * (`<home>/conversations/<conversationId>.db`, plus `-wal`/`-shm`), its annotation file
 * (`<home>/annotations/<conversationId>.pbtxt`), and the same artifacts for its sub-agent children.
 */
export class AntigravityHistoryEraser implements AgentHistoryEraser {
  private readonly home: string
  private readonly childrenOf: AntigravityHistoryEraserOptions['childrenOf']

  constructor(options?: AntigravityHistoryEraserOptions) {
    this.home = AntigravityConfigHome.resolve(options?.home)
    this.childrenOf = options?.childrenOf
  }

  async erase(conversation: AgentConversation): Promise<ErasureReport> {
    const ledger = new ErasureLedger()
    const ids = conversation.nativeSessionIds.filter((id) => {
      if (ErasureLedger.conversationId(id)) return true
      ledger.report.leftovers.push(`Antigravity conversation ${JSON.stringify(id)}: not a conversation id, so nothing was searched for it`)
      return false
    })
    const allIds = new Set<string>(ids)
    if (this.childrenOf !== undefined) {
      for (const id of ids) {
        try {
          for (const childId of await this.childrenOf(id))
            if (ErasureLedger.conversationId(childId)) allIds.add(childId)
        } catch { /* Best effort: still erase the parent conversation ids. */ }
      }
    }
    for (const id of allIds) {
      await ledger.remove(AntigravityConfigHome.conversationDirectory(this.home, id))
      const db = AntigravityConfigHome.conversationDbFile(this.home, id)
      await ledger.remove(db)
      await ledger.remove(`${db}-wal`)
      await ledger.remove(`${db}-shm`)
      await ledger.remove(AntigravityConfigHome.annotationFile(this.home, id))
    }
    return ledger.report
  }
}
