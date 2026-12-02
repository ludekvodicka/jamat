/** Electron's main-process `ClipboardItem` for tests that mock the `electron` module. */
export class ClipboardItemFake
{
  readonly types: string[]
  private readonly entries: Record<string, string | Blob>

  constructor(entries: Record<string, string | Blob>)
  {
    this.entries = entries
    this.types = Object.keys(entries)
  }

  getType(type: string): Promise<Blob>
  {
    const entry = this.entries[type]
    if (entry === undefined) return Promise.reject(new Error(`The clipboard item has no ${type}`))
    return Promise.resolve(typeof entry === "string" ? new Blob([entry]) : entry)
  }
}
