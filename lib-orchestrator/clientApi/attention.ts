/**
 * What waits for the person, as the status bar reads it. A name rather than text: the bar words it,
 * and the queue never branches on it.
 */
export type AttentionKind = 'commit-review' | 'merge-wait' | 'setup-approval' | 'agent-waiting' | 'wake-blocked'

export interface AttentionItemView {
  key: string
  kind: AttentionKind
  sessionId: string
  title: string
  /** Worktree state card chip for `merge-wait` items, naming who acts and the state (D12, V7). */
  chip?: import('../sessionManager/sessionManagerApi.types').WorktreeCardChip
}

/**
 * Why the next pending item comes forward when it does, or why it does not:
 * `quiet` counts down the quiet time, `cooldown` waits for a visited item's revisit cooldown,
 * `holding` keeps the person in the panel of a pending item, `unfocused` means no workspace window
 * has the focus and the one item allowed to come forward meanwhile did (or none is eligible), `off` means auto-switch is disabled, `nothing-waiting` means `! N` is empty.
 */
export type AttentionSwitchReason = 'quiet' | 'cooldown' | 'holding' | 'unfocused' | 'off' | 'nothing-waiting'

/** The queue's own view of the person's activity, so the status bar can show what auto-switch waits for. */
export interface AttentionTiming {
  /** Epoch milliseconds of the last key, click, scroll or window focus the queue counted (an agent turn start moves it back). */
  lastInputAt: number
  /** Epoch milliseconds when the next pending item comes forward by itself, or null when nothing will. */
  switchAt: number | null
  reason: AttentionSwitchReason
}

/** The currently pending items in arrival order, as a status bar click cycles through them. */
export interface AttentionSnapshot {
  /** Moves whenever the items or the timing do (timing at whole-second steps), so a reader redraws only for a change. */
  revision: number
  items: readonly AttentionItemView[]
  timing: AttentionTiming
}

/** One input or decision of the attention queue; a repeat of the last one only moves `at` and raises `count`. */
export interface AttentionDebugEntry {
  /** Grows by one per new entry; a repeat keeps its entry's `seq`. */
  seq: number
  at: number
  /** Local wall-clock time of `at` (HH:MM:SS.mmm), for reading. */
  time: string
  event: string
  detail: string
  count: number
}

export interface AttentionDebugItem {
  key: string
  kind: AttentionKind
  sessionId: string
  panelId: string | null
  title: string
  /** When the person last left it unfinished; auto-switch skips it for 10 min after that. */
  visitedAt: number | null
  /** When it last refused to come forward. */
  failedAt: number | null
  /** Auto-switch would bring it forward next (`nextAutoCandidate`). */
  next: boolean
}

/**
 * The attention queue's whole state and its recent decisions, for debugging auto-switch from the
 * CLI (`call --operation attention.debugStatus`). Times are epoch milliseconds, null when unset.
 */
export interface AttentionDebugStatus {
  now: number
  settings: { autoSwitch: boolean; idleMilliseconds: number; returnEnabled: boolean; returnWindowMilliseconds: number | null }
  /** The focused workspace window's active panel; `focused: false` when no workspace window has the focus. */
  front: { focused: boolean; panelId: string | null }
  lastActivePanel: string | null
  items: readonly AttentionDebugItem[]
  /** `endsByPersonOnly`: its end counts as the person's answer (a commit review). */
  holding: { key: string; panelId: string; endsByPersonOnly: boolean } | null
  /** Where the sequence returns to, and when its latest item came forward. */
  origin: { panelId: string; at: number } | null
  finishedIn: string | null
  /** The return destination of an item the person left unfinished; coming back to that item restores it. */
  left: { key: string; origin: { panelId: string; at: number } } | null
  shownUnfocused: boolean
  lastInputAt: number
  lastShownAt: number | null
  promptSentAt: number | null
  quietEnd: number
  timerAt: number | null
  timing: AttentionTiming
  /** Oldest first, at most `AttentionQueue.debugLogLimitConst` entries. */
  log: readonly AttentionDebugEntry[]
}
