/** The grey mark of one session: what it changed and has not committed yet. Browser-safe: no imports. */
export interface SessionUncommittedEntry {
  /** Claimed paths currently dirty. */
  files: number
  /** At most 5, the most recently written first, relative to the session directory with forward slashes. */
  sample: readonly string[]
}

/** Per-session uncommitted claim counts exposed on `sessions.list` rows. Browser-safe: no imports. */
export interface SessionUncommittedCounts {
  /** Claimed paths currently dirty (the grey `*` count). */
  files: number
  /** Of those, claimed paths not under a `.aidocs/` directory of the session's working copy. */
  outsideAidocs: number
}

/** Result of one tracker scan: UI mark entries (dirty only) and decided counts (clean and dirty). */
export interface SessionUncommittedScanResult {
  sessions: Record<string, SessionUncommittedEntry>
  counts: Record<string, SessionUncommittedCounts>
}

export interface SessionUncommittedSnapshot {
  /** Bumped only when an entry changes. */
  revision: number
  /** Session id to its entry; an absent session has no mark. */
  sessions: Readonly<Record<string, SessionUncommittedEntry>>
}
