import type { AttentionKind } from '../../../lib-orchestrator/clientApi/attention'

/** One currently pending item that waits for the person's action. */
export interface AttentionItem {
  key: string
  kind: AttentionKind
  sessionId: string
  /** Workspace panel currently displaying this item's session, or null when its tab is closed. */
  panelId: string | null
  title: string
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
