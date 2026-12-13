import { createContext, useCallback, useContext, useSyncExternalStore } from "react"

export type UnsavedEditChoice = "save" | "discard" | "stay"

export interface UnsavedEditScope {
  panelId?: string
  documentKey?: string
}

export interface UnsavedEditEntry {
  panelId?: string
  documentKey?: string
  title: string
  save: () => Promise<boolean>
  discard?: () => void
}

export interface UnsavedPromptRequest {
  title: string
  saving: boolean
  choose: (choice: UnsavedEditChoice) => void
}

export class UnsavedEditsRegistry
{
  private readonly entries = new Map<string, UnsavedEditEntry>()
  private readonly promptListeners = new Set<() => void>()
  private readonly dirtyListeners = new Set<(dirty: boolean) => void>()
  private readonly changeListeners = new Set<() => void>()
  private prompt: UnsavedPromptRequest | null = null
  private settling: Promise<boolean> | null = null
  private readonly askOverride?: (title: string) => Promise<UnsavedEditChoice>

  constructor(options?: { ask?: (title: string) => Promise<UnsavedEditChoice> })
  {
    this.askOverride = options?.ask
  }

  register(key: string, entry: UnsavedEditEntry): () => void
  {
    const wasDirty = this.entries.size > 0
    this.entries.set(key, entry)
    this.emitChange()
    if (!wasDirty) this.emitDirty(true)
    return () =>
    {
      if (this.entries.get(key) !== entry) return
      this.entries.delete(key)
      this.emitChange()
      if (this.entries.size === 0) this.emitDirty(false)
    }
  }

  hasDirty(scope: UnsavedEditScope = {}): boolean
  {
    for (const entry of this.entries.values())
      if (UnsavedEditsRegistry.matches(entry, scope)) return true
    return false
  }

  subscribePrompt(listener: () => void): () => void
  {
    this.promptListeners.add(listener)
    return () => { this.promptListeners.delete(listener) }
  }

  currentPrompt(): UnsavedPromptRequest | null
  {
    return this.prompt
  }

  subscribeDirty(listener: (dirty: boolean) => void): () => void
  {
    this.dirtyListeners.add(listener)
    return () => { this.dirtyListeners.delete(listener) }
  }

  subscribeChanges(listener: () => void): () => void
  {
    this.changeListeners.add(listener)
    return () => { this.changeListeners.delete(listener) }
  }

  /** Asks Save / Discard / Stay for the dirty editors under `scope`; true when the exit may go on. */
  async settle(scope: UnsavedEditScope = {}): Promise<boolean>
  {
    const matching = [...this.entries.entries()].filter(([, entry]) => UnsavedEditsRegistry.matches(entry, scope))
    if (matching.length === 0) return true
    // Re-entrancy guard: a second close/quit trigger while a prompt is open never stacks dialogs.
    if (this.settling !== null) return false

    const run = this.runSettle(matching)
    this.settling = run
    try { return await run }
    finally
    {
      if (this.settling === run) this.settling = null
      this.setPrompt(null)
    }
  }

  private async runSettle(matching: readonly [string, UnsavedEditEntry][]): Promise<boolean>
  {
    for (const [key, entry] of matching)
    {
      if (this.entries.get(key) !== entry) continue
      const choice = await this.ask(entry.title)
      if (choice === "stay")
      {
        this.setPrompt(null)
        return false
      }
      else if (choice === "discard")
      {
        this.setPrompt(null)
        entry.discard?.()
      }
      else if (choice === "save")
      {
        if (this.prompt !== null) this.setPrompt({ ...this.prompt, saving: true })
        const saved = await entry.save().catch(() => false)
        this.setPrompt(null)
        if (!saved) return false
      }
      else throw new Error(`Unknown unsaved edit choice: ${JSON.stringify(choice satisfies never)}`)
    }
    return true
  }

  private ask(title: string): Promise<UnsavedEditChoice>
  {
    if (this.askOverride !== undefined) return this.askOverride(title)
    return new Promise<UnsavedEditChoice>((resolve) =>
    {
      let answered = false
      this.setPrompt({
        title,
        saving: false,
        choose: (choice) =>
        {
          if (answered) return
          answered = true
          resolve(choice)
        },
      })
    })
  }

  private setPrompt(next: UnsavedPromptRequest | null): void
  {
    this.prompt = next
    for (const listener of this.promptListeners) listener()
  }

  private emitDirty(dirty: boolean): void
  {
    for (const listener of this.dirtyListeners) listener(dirty)
  }

  private emitChange(): void
  {
    for (const listener of this.changeListeners) listener()
  }

  private static matches(entry: UnsavedEditEntry, scope: UnsavedEditScope): boolean
  {
    if (scope.panelId !== undefined && entry.panelId !== scope.panelId) return false
    if (scope.documentKey !== undefined && entry.documentKey !== scope.documentKey) return false
    return true
  }
}

export const UnsavedEditsContext = createContext<UnsavedEditsRegistry | null>(null)

export function useUnsavedEditsRegistry(): UnsavedEditsRegistry | null
{
  return useContext(UnsavedEditsContext)
}

export function useHasDirtyEdits(scope: UnsavedEditScope): boolean
{
  const registry = useUnsavedEditsRegistry()
  const panelId = scope.panelId
  const documentKey = scope.documentKey
  return useSyncExternalStore(
    useCallback((listener) => registry?.subscribeChanges(listener) ?? (() => {}), [registry]),
    useCallback(() => registry?.hasDirty({ panelId, documentKey }) ?? false, [registry, panelId, documentKey]),
  )
}
