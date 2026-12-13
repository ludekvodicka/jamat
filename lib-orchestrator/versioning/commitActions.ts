/**
 * Commit actions: work a worker's commit proposal carries beside its message, which the reviews list
 * and the client runs once after the commit is proven. This module names no action kind; the
 * composition root registers a handler per kind.
 */
export interface CommitAction { id: string; kind: string; title: string; payload: Record<string, unknown> }
/** An action of a stored proposal, whether the person left it checked, and the sub-choices the person changed. */
export interface StoredCommitAction { action: CommitAction; checked: boolean; choices?: Record<string, boolean> }
/** One sub-choice a handler offers for its action, such as an item id; `checked` is the handler's default. */
export interface CommitActionChoice { id: string; label: string; checked: boolean }
export type CommitActionRunState = 'pending' | 'running' | 'done' | 'failed' | 'skipped' | 'unknown-kind'
export interface CommitActionHandler {
  kind: string
  /** At propose time: a refusal text for a malformed payload, or null. */
  validate(payload: unknown): string | null
  /** The sub-choices Finish lists under the action; the run receives the ids left checked as `chosen`. */
  choices?(payload: Record<string, unknown>): Promise<CommitActionChoice[]>
  /**
   * After the commit; `revisions` is empty when the person runs an action whose commit was not proven.
   * `chosen` is present only for a handler with `choices`, resolved once before the first run.
   */
  run(payload: Record<string, unknown>, committed: { root: string; revisions: readonly string[]; chosen?: readonly string[] }, signal: AbortSignal)
    : Promise<{ ok: true; detail?: string; skipped?: true } | { ok: false; detail: string }>
}
export interface CommitActionProposalRow { id: string; kind: string; title: string; checked: boolean; choices?: CommitActionChoice[] }
export interface CommitActionRunRow {
  runId: string
  root: string
  revisions: string[]
  at: number
  actions: { id: string; kind: string; title: string; state: CommitActionRunState; detail?: string }[]
}
/** What a review and the session history show: the proposal's actions of one root, and the runs. */
export interface CommitActionsView { proposal: CommitActionProposalRow[]; runs: CommitActionRunRow[] }

export class CommitActions {
  static readonly countMaxConst = 20
  static readonly choicesMaxConst = 200

  /** The handler's choices with the person's changes applied. */
  static applied(choices: readonly CommitActionChoice[], changes: Record<string, boolean> | undefined): CommitActionChoice[] {
    return choices.map((choice) => ({ ...choice, checked: changes?.[choice.id] ?? choice.checked }))
  }

  /** A stored record of changed sub-choices, or undefined when it does not read as one. */
  static choicesIn(value: unknown): Record<string, boolean> | undefined {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
    const entries = Object.entries(value)
    if (entries.length > CommitActions.choicesMaxConst || !entries.every(([id, checked]) => id.length > 0 && id.length <= 64 && typeof checked === 'boolean'))
      return undefined
    return Object.fromEntries(entries) as Record<string, boolean>
  }
  static readonly bytesMaxConst = 16_384
  private static readonly textMaxConst = 512

  /** The shape and limits of a proposal's action list; each kind's own payload check comes after. */
  static parse(value: unknown): { ok: true; actions: CommitAction[] } | { ok: false; detail: string } {
    if (!Array.isArray(value)) return { ok: false, detail: 'Commit actions must be a JSON array' }
    if (value.length > CommitActions.countMaxConst) return { ok: false, detail: `A proposal carries at most ${CommitActions.countMaxConst} commit actions` }
    if (new TextEncoder().encode(JSON.stringify(value)).length > CommitActions.bytesMaxConst)
      return { ok: false, detail: `Commit actions are limited to ${CommitActions.bytesMaxConst / 1024} KiB` }
    const actions: CommitAction[] = []
    for (const [index, entry] of value.entries()) {
      if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return { ok: false, detail: `Commit action ${index + 1} must be an object` }
      const keys = Object.keys(entry)
      if (keys.some((key) => !['id', 'kind', 'title', 'payload'].includes(key))) return { ok: false, detail: `Commit action ${index + 1} has an unknown field` }
      const { id, kind, title, payload } = entry as Record<string, unknown>
      for (const [name, text] of [['id', id], ['kind', kind], ['title', title]] as const)
        if (typeof text !== 'string' || !text.trim() || text.length > CommitActions.textMaxConst)
          return { ok: false, detail: `Commit action ${index + 1} needs a ${name} of 1 to ${CommitActions.textMaxConst} characters` }
      if (typeof payload !== 'object' || payload === null || Array.isArray(payload))
        return { ok: false, detail: `Commit action ${index + 1} needs an object payload` }
      if (actions.some((action) => action.id === id)) return { ok: false, detail: `Commit action id ${String(id)} is used twice` }
      actions.push({ id: id as string, kind: kind as string, title: title as string, payload: payload as Record<string, unknown> })
    }
    return { ok: true, actions }
  }
}
