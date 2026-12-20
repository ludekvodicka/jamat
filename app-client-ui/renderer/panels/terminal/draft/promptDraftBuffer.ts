/**
 * The text of a session's prompt draft, kept in this computer's renderer storage like the unsent
 * commit message (`CommitDraftBuffer`): a closed Draft item, a reload and a restart give it back.
 * An empty draft removes its key, so a sent draft leaves nothing behind.
 */
export class PromptDraftBuffer
{
  static readonly charactersMaxConst = 100_000

  static read(sessionId: string, storage: Pick<Storage, "getItem"> = localStorage): string
  {
    return storage.getItem(PromptDraftBuffer.keyOf(sessionId))?.slice(0, PromptDraftBuffer.charactersMaxConst) ?? ""
  }

  /** Throws what the storage throws (a full quota), for the caller to show. */
  static write(sessionId: string, text: string, storage: Pick<Storage, "setItem" | "removeItem"> = localStorage): void
  {
    if (text === "") storage.removeItem(PromptDraftBuffer.keyOf(sessionId))
    else storage.setItem(PromptDraftBuffer.keyOf(sessionId), text)
  }

  private static keyOf(sessionId: string): string
  {
    return `prompt-draft:${sessionId}`
  }
}
