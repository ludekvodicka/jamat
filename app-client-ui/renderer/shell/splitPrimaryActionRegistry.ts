export interface SplitPrimaryAction {
  /** Stable identity for the split item and action so confirmation disarms if it changes. */
  key: string
  label: string
  title: string | null
  disabled: boolean
  run: () => void
}

/**
 * Snapshot-safe metadata of a session's active split-pane primary action (without callbacks),
 * so `SessionsTreeModel` can fingerprint rows cleanly.
 */
export interface SplitPrimaryActionView {
  key: string
  label: string
  title: string | null
  disabled: boolean
}

/**
 * Window-local registry of the primary action button shown by each mounted terminal tab's active
 * split pane (such as `Commit files` in `CommitPane` or `Publish verified changes` in the full
 * Session actions review). Keyed by `TerminalTargetCodec.key(target)`.
 */
export class SplitPrimaryActionRegistry
{
  private readonly entries = new Map<string, SplitPrimaryAction>()
  private readonly listeners = new Set<() => void>()
  private snapshot: ReadonlyMap<string, SplitPrimaryActionView> = new Map()

  set(targetKey: string, action: SplitPrimaryAction | null): void
  {
    const previous = this.entries.get(targetKey)
    if (action === null)
    {
      if (previous === undefined) return
      this.entries.delete(targetKey)
      this.publish()
      return
    }
    this.entries.set(targetKey, action)
    if (previous !== undefined && SplitPrimaryActionRegistry.sameView(previous, action)) return
    this.publish()
  }

  delete(targetKey: string, key?: string): void
  {
    const previous = this.entries.get(targetKey)
    if (previous === undefined) return
    if (key !== undefined && previous.key !== key) return
    this.entries.delete(targetKey)
    this.publish()
  }

  run(targetKey: string, key: string): boolean
  {
    const entry = this.entries.get(targetKey)
    if (entry === undefined || entry.key !== key || entry.disabled) return false
    entry.run()
    return true
  }

  current(): ReadonlyMap<string, SplitPrimaryActionView>
  {
    return this.snapshot
  }

  subscribe(listener: () => void): () => void
  {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private publish(): void
  {
    const next = new Map<string, SplitPrimaryActionView>()
    for (const [targetKey, entry] of this.entries)
      next.set(targetKey, { key: entry.key, label: entry.label, title: entry.title, disabled: entry.disabled })
    this.snapshot = next
    for (const listener of this.listeners) listener()
  }

  private static sameView(left: SplitPrimaryActionView, right: SplitPrimaryActionView): boolean
  {
    return left.key === right.key && left.label === right.label
      && left.title === right.title && left.disabled === right.disabled
  }
}
