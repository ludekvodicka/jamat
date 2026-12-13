import { randomUUID } from 'node:crypto'

import { ErrorText } from '../../../lib-orchestrator/shared/errorText'
import { JsonDocumentStore, type JsonDocumentReading } from '../../../lib-orchestrator/shared/jsonDocumentStore'
import { JsonShape } from '../../../lib-orchestrator/shared/jsonShape'
import { PathCompare } from '../../../lib-orchestrator/shared/pathCompare'
import { CommitActions, type CommitAction, type CommitActionChoice, type CommitActionHandler, type CommitActionRunRow, type CommitActionRunState,
  type StoredCommitAction } from '../../../lib-orchestrator/versioning/commitActions'

/**
 * `choices` are the person's changes taken from the proposal; `chosen` the ids resolved once before
 * the first run, so a Retry runs the same selection.
 */
interface RunAction { action: CommitAction; state: CommitActionRunState; detail?: string; choices?: Record<string, boolean>; chosen?: string[] }
interface CommitActionRun { runId: string; sessionId: string; root: string; revisions: string[]; at: number; actions: RunAction[] }
interface RunDocument { version: 1; runs: CommitActionRun[] }
export interface CommittedScope { sessionId: string; root: string; revisions: readonly string[]; proven: boolean; defer?: string }

class CommitActionRunStore extends JsonDocumentStore<RunDocument> {
  document: RunDocument

  constructor(file: string, report: (message: string) => void) {
    super(file, report)
    this.document = this.readDocumentSync()
  }

  write(document: RunDocument): boolean {
    if (!this.writeDocumentSync(document)) return false
    this.document = document
    return true
  }

  protected get subject(): string { return 'Commit actions' }
  protected get movesUnreadableAside(): boolean { return true }
  protected get refusalConsequence(): string { return 'commit actions cannot run until the file is repaired' }
  protected get readFailureConsequence(): string { return 'the results of earlier commit actions could not be restored' }
  protected emptyDocument(): RunDocument { return { version: 1, runs: [] } }
  protected writeFailureMessage(detail: string): string { return `Commit actions could not be saved: ${detail}` }

  protected coerce(parsed: unknown): JsonDocumentReading<RunDocument> {
    if (!JsonShape.isRecord(parsed) || parsed.version !== 1 || !Array.isArray(parsed.runs)) throw new Error('Unsupported commit actions document')
    const states: readonly CommitActionRunState[] = ['pending', 'running', 'done', 'failed', 'skipped', 'unknown-kind']
    const runs = parsed.runs.map((run): CommitActionRun => {
      if (!JsonShape.isRecord(run) || typeof run.runId !== 'string' || typeof run.sessionId !== 'string' || typeof run.root !== 'string'
        || !Array.isArray(run.revisions) || !run.revisions.every((revision) => typeof revision === 'string')
        || typeof run.at !== 'number' || !Array.isArray(run.actions)) throw new Error('Invalid commit action run')
      const entries: unknown[] = run.actions
      const actions = CommitActions.parse(entries.map((entry) => JsonShape.isRecord(entry) ? entry.action : null))
      if (!actions.ok) throw new Error(`Invalid commit action run: ${actions.detail}`)
      return { runId: run.runId, sessionId: run.sessionId, root: run.root, revisions: run.revisions as string[], at: run.at,
        actions: actions.actions.map((action, index) => {
          const entry = entries[index] as Record<string, unknown>
          if (!states.includes(entry.state as CommitActionRunState)) throw new Error('Invalid commit action state')
          const choices = CommitActions.choicesIn(entry.choices)
          const chosen = Array.isArray(entry.chosen) && entry.chosen.every((id) => typeof id === 'string') ? entry.chosen as string[] : undefined
          return { action, state: entry.state as CommitActionRunState, ...(typeof entry.detail === 'string' ? { detail: entry.detail } : {}),
            ...(choices === undefined ? {} : { choices }), ...(chosen === undefined ? {} : { chosen }) }
        }) }
    })
    return { document: { version: 1, runs }, damaged: false }
  }
}

/**
 * The one owner that runs commit actions. After a proven commit the checked actions of the proposal
 * move into a run record of `commit-actions.json`, and each runs once through the handler its kind
 * registered. `running` is saved before a handler is called, so a replayed Finish step never runs an
 * action twice; a run the process lost in between reads `failed` and is retried by hand.
 */
export class CommitActionsRunner {
  private static readonly retentionMsConst = 30 * 86_400_000
  private readonly store: CommitActionRunStore
  private readonly handlers: Map<string, CommitActionHandler>
  private readonly now: () => number
  private readonly changed: () => void
  private readonly report: (message: string) => void
  private readonly halt: AbortController
  private chain: Promise<void>

  constructor(file: string, deps: { now?: () => number; changed?: () => void; report: (message: string) => void }) {
    this.store = new CommitActionRunStore(file, deps.report)
    this.handlers = new Map()
    this.now = deps.now ?? Date.now
    this.changed = deps.changed ?? (() => undefined)
    this.report = deps.report
    this.halt = new AbortController()
    this.chain = Promise.resolve()
    const lost = this.store.document.runs.some((run) => run.actions.some((action) => action.state === 'running' || action.state === 'pending'))
    if (lost) this.save((document) => ({ ...document, runs: document.runs.map((run) => ({ ...run, actions: run.actions.map((action) =>
      action.state === 'running' || action.state === 'pending' ? { ...action, state: 'failed' as const,
        detail: 'Jamat stopped before the action reported its result; check it and retry' } : action) })) }))
  }

  register(handler: CommitActionHandler): void {
    if (this.handlers.has(handler.kind)) throw new Error(`Commit action kind ${handler.kind} is registered twice`)
    this.handlers.set(handler.kind, handler)
  }

  /** The sub-choices of an action with the person's changes; undefined for a kind that offers none. */
  async choicesOf(entry: StoredCommitAction): Promise<CommitActionChoice[] | undefined> {
    const handler = this.handlers.get(entry.action.kind)
    if (!handler?.choices) return undefined
    return CommitActions.applied(await handler.choices(structuredClone(entry.action.payload)), entry.choices)
  }

  /** At propose time: the list's shape, then each action against the handler of its kind. */
  validate(value: unknown): { ok: true; actions: CommitAction[] } | { ok: false; detail: string } {
    const parsed = CommitActions.parse(value)
    if (!parsed.ok) return parsed
    for (const action of parsed.actions) {
      const handler = this.handlers.get(action.kind)
      if (!handler) return { ok: false, detail: `unknown commit action kind ${action.kind}` }
      const refused = handler.validate(action.payload)
      if (refused !== null) return { ok: false, detail: `${action.title}: ${refused}` }
    }
    return parsed
  }

  /**
   * The commit of `root` is over: its checked actions get a run record, and run when the commit is
   * proven by a revision and not deferred; otherwise they read `skipped` with the reason and wait
   * for Run. A second call for the same proven commit finds its record and runs nothing again.
   */
  committed(scope: CommittedScope, actions: readonly StoredCommitAction[]): void {
    const checked = actions.filter((entry) => entry.checked)
    if (checked.length === 0) return
    const proven = scope.proven && scope.revisions.length > 0
    const deferred = proven && scope.defer !== undefined
    if (proven && this.store.document.runs.some((run) => run.sessionId === scope.sessionId
      && PathCompare.comparable(run.root) === PathCompare.comparable(scope.root) && JSON.stringify(run.revisions) === JSON.stringify(scope.revisions)
      && checked.every((entry) => run.actions.some((action) => action.action.id === entry.action.id)))) return
    const run: CommitActionRun = { runId: randomUUID(), sessionId: scope.sessionId, root: scope.root, revisions: [...scope.revisions], at: this.now(),
      actions: checked.map((entry): RunAction => ({ ...(deferred ? { action: entry.action, state: 'skipped' as const, detail: scope.defer }
        : proven ? { action: entry.action, state: 'pending' as const }
        : { action: entry.action, state: 'skipped' as const, detail: 'commit not proven' }), ...(entry.choices === undefined ? {} : { choices: entry.choices }) })) }
    if (!this.save((document) => ({ ...document, runs: [...document.runs.filter((entry) => this.now() - entry.at <= CommitActionsRunner.retentionMsConst), run] })))
      throw new Error('The commit actions could not be saved')
    if (proven && !deferred) void this.execute(run.runId, null)
  }

  /** Moves recorded runs of a continued worktree session onto its main-copy root (D11). */
  reroot(sessionId: string, fromRoot: string, toRoot: string): number {
    let moved = 0
    const next = this.store.document.runs.map((run) => {
      if (run.sessionId !== sessionId || !PathCompare.isInside(fromRoot, run.root)) return run
      if (PathCompare.comparable(run.root) === PathCompare.comparable(toRoot)) return run
      moved += 1
      return { ...run, root: toRoot }
    })
    if (moved === 0) return 0
    if (!this.save((document) => ({ ...document, runs: next })))
      throw new Error('The commit actions could not be saved')
    return moved
  }

  /** Retry of a failed action, or Run of one whose commit was not proven or whose kind was unknown. */
  retry(runId: string, actionId: string): { ok: true } | { ok: false; detail: string } {
    const run = this.store.document.runs.find((entry) => entry.runId === runId)
    const action = run?.actions.find((entry) => entry.action.id === actionId)
    if (!run || !action) return { ok: false, detail: 'The commit action is no longer recorded' }
    if (action.state !== 'failed' && action.state !== 'skipped' && action.state !== 'unknown-kind')
      return { ok: false, detail: `The commit action is ${action.state}` }
    if (!this.setState(runId, actionId, { state: 'pending' })) return { ok: false, detail: 'The commit action could not be saved' }
    void this.execute(runId, actionId)
    return { ok: true }
  }

  runs(sessionId: string, root?: string): CommitActionRunRow[] {
    return this.store.document.runs.filter((run) => run.sessionId === sessionId
      && (root === undefined || PathCompare.comparable(run.root) === PathCompare.comparable(root)))
      .map((run) => ({ runId: run.runId, root: run.root, revisions: [...run.revisions], at: run.at,
        actions: run.actions.map((entry) => ({ id: entry.action.id, kind: entry.action.kind, title: entry.action.title, state: entry.state,
          ...(entry.detail === undefined ? {} : { detail: entry.detail }) })) }))
  }

  /** Whether a run of the session still has an action waiting, running or failed. */
  unsettled(sessionId: string): boolean {
    return this.store.document.runs.some((run) => run.sessionId === sessionId
      && run.actions.some((action) => action.state === 'pending' || action.state === 'running' || action.state === 'failed'))
  }

  /** Resolves once every action started so far has reported. */
  settled(): Promise<void> { return this.chain }

  stop(): void { this.halt.abort() }

  private execute(runId: string, only: string | null): Promise<void> {
    this.chain = this.chain.then(async () => {
      const run = this.store.document.runs.find((entry) => entry.runId === runId)
      for (const entry of run?.actions ?? []) {
        if (this.halt.signal.aborted) return
        if (entry.state !== 'pending' || (only !== null && entry.action.id !== only)) continue
        const handler = this.handlers.get(entry.action.kind)
        if (!handler) { this.setState(runId, entry.action.id, { state: 'unknown-kind' }); continue }
        let answer: { ok: true; detail?: string; skipped?: true } | { ok: false; detail: string }
        try {
          const chosen = handler.choices === undefined ? undefined : entry.chosen ?? (await this.choicesOf({ action: entry.action, checked: true, ...(entry.choices === undefined ? {} : { choices: entry.choices }) }))!
            .filter((choice) => choice.checked).map((choice) => choice.id)
          if (!this.setState(runId, entry.action.id, { state: 'running', ...(chosen === undefined ? {} : { chosen }) })) continue
          answer = await handler.run(structuredClone(entry.action.payload), { root: run!.root, revisions: [...run!.revisions],
            ...(chosen === undefined ? {} : { chosen }) }, this.halt.signal)
        } catch (error) { answer = { ok: false, detail: ErrorText.of(error) } }
        this.setState(runId, entry.action.id, answer.ok
          ? { state: answer.skipped ? 'skipped' : 'done', ...(answer.detail === undefined ? {} : { detail: answer.detail }) }
          : { state: 'failed', detail: answer.detail })
      }
    }).catch((error: unknown) => this.report(`Commit actions: ${ErrorText.of(error)}`))
    return this.chain
  }

  /** A new state keeps the action's choices and resolved selection; `chosen` is set once. */
  private setState(runId: string, actionId: string, next: { state: CommitActionRunState; detail?: string; chosen?: string[] }): boolean {
    return this.save((document) => ({ ...document, runs: document.runs.map((run) => run.runId !== runId ? run : { ...run,
      actions: run.actions.map((entry) => {
        if (entry.action.id !== actionId) return entry
        const chosen = entry.chosen ?? next.chosen
        return { action: entry.action, state: next.state, ...(next.detail === undefined ? {} : { detail: next.detail }),
          ...(entry.choices === undefined ? {} : { choices: entry.choices }), ...(chosen === undefined ? {} : { chosen }) }
      }) }) }))
  }

  private save(change: (document: RunDocument) => RunDocument): boolean {
    const saved = this.store.write(change(structuredClone(this.store.document)))
    if (saved) this.changed()
    return saved
  }
}
