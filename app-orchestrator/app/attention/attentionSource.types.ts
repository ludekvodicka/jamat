import type { AttentionKind } from '../../../lib-orchestrator/clientApi/attention'

/** One currently pending item that waits for the person's action. */
export interface AttentionItem {
  key: string
  kind: AttentionKind
  sessionId: string
  /** Workspace panel currently displaying this item's session, or null when its tab is closed. */
  panelId: string | null
  title: string
  /**
   * The item ends only by the person's own click (a commit or cancel of a review, a Finish decision,
   * a setup approval), never by a state that flickers, so when it ends in its own panel the next item
   * or the return comes at once. An agent's question is answered by typing and Enter, after which
   * `AttentionQueue.afterTurnStartMillisecondsConst` lets the person see what the Enter did.
   */
  endsByPersonOnly?: true
  /** True for items belonging to an outbound remote session (projected from another computer). */
  remote?: true
  /** Worktree state card chip when this item comes from a worktree wait (D12, V7). */
  chip?: import('../../../lib-orchestrator/sessionManager/sessionManagerApi.types').WorktreeCardChip
  /** Brings this item forward: returns the panel that shows it, or null when it could not be shown. */
  show(): Promise<string | null>
}

/**
 * A live, event-driven source of pending attention items. Read only when underlying state changes,
 * never polled on a timer.
 */
export interface AttentionSource {
  read(): readonly AttentionItem[]
}
