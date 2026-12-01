/**
 * What waits for the person, as the status bar reads it. A name rather than text: the bar words it,
 * and the queue never branches on it.
 */
export type AttentionKind = 'commit-review' | 'merge-wait' | 'setup-approval' | 'agent-waiting'

export interface AttentionItemView {
  key: string
  kind: AttentionKind
  sessionId: string
  title: string
}

/** The currently pending items in arrival order, as a status bar click cycles through them. */
export interface AttentionSnapshot {
  /** Moves whenever the items do, so a reader redraws only for a list that changed. */
  revision: number
  items: readonly AttentionItemView[]
}
