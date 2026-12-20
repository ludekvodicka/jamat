import type { CommitMessageSource } from '../../../lib-orchestrator/svn/svnCommitMessageCheck'
import { JsonDocumentStore, type JsonDocumentReading } from '../../../lib-orchestrator/shared/jsonDocumentStore'
import { JsonShape } from '../../../lib-orchestrator/shared/jsonShape'
import { PathCompare } from '../../../lib-orchestrator/shared/pathCompare'
import { CommitActions, type CommitAction, type StoredCommitAction } from '../../../lib-orchestrator/versioning/commitActions'
import type { FinishEnding } from '../../../lib-orchestrator/worktrees/worktreeExecution'
import { VersioningCommitLimits, VersioningCommitPaths, type VersioningCommitDraftDto } from '../../../lib-orchestrator/versioning/versioningCommit'
import { VersioningDraftIdentities, type VersioningDraftIdentity } from '../../../lib-orchestrator/versioning/versioningDraftIdentity'

type CommitScope = Pick<VersioningCommitDraftDto, 'sessionId' | 'vcs' | 'scopeRoot' | 'paths'> & {
  repository?: string
  identity?: VersioningDraftIdentity
}
/** `actions` and `ending` belong to a worker's proposal, the entry of the whole working copy (no paths). */
type CommitMessage = Pick<VersioningCommitDraftDto, 'message' | 'editedByPerson' | 'proposedByAgent'> & { source: CommitMessageSource; at: number
  repository?: string; actions?: StoredCommitAction[]; ending?: FinishEnding }
type DraftMessage = Pick<VersioningCommitDraftDto, 'message' | 'editedByPerson' | 'proposedByAgent' | 'messageSource' | 'messageAt'>
/** Actions a session's Finish starts with, before any proposal: shown for the root that holds `directory`. */
interface Seed { directory: string; at: number; actions: StoredCommitAction[] }
interface MessageDocument {
  version: 1
  messages: Record<string, CommitMessage>
  /** Per session id. */
  seeds?: Record<string, Seed>
}

export class VersioningCommitMessageStore extends JsonDocumentStore<MessageDocument> {
  /** A seed whose session never committed goes after this long. */
  private static readonly seedRetentionMsConst = 30 * 86_400_000
  private document: MessageDocument

  constructor(file: string, report: (message: string) => void) {
    super(file, report)
    this.document = this.readDocumentSync()
  }

  read(scope: CommitScope): DraftMessage | undefined {
    const message = this.document.messages[VersioningCommitMessageStore.key(scope)]
    if (message === undefined) return undefined
    const expectedRepository = VersioningCommitMessageStore.repositoryOf(scope)
    if (expectedRepository !== undefined && message.repository !== undefined && message.repository !== expectedRepository)
      return undefined
    return { message: message.message, editedByPerson: message.editedByPerson,
      proposedByAgent: message.proposedByAgent, messageSource: message.source, messageAt: message.at }
  }

  /** A message edit keeps the proposal's commit actions and ending. */
  save(draft: CommitScope & DraftMessage): boolean {
    const key = VersioningCommitMessageStore.key(draft)
    const existing = this.document.messages[key]
    const actions = existing?.actions
    const ending = existing?.ending
    const repository = VersioningCommitMessageStore.repositoryOf(draft) ?? existing?.repository
    const message: CommitMessage = { message: draft.message, editedByPerson: draft.editedByPerson, proposedByAgent: draft.proposedByAgent,
      source: draft.messageSource ?? 'unknown', at: draft.messageAt ?? Date.now(), ...(repository === undefined ? {} : { repository }),
      ...(actions === undefined ? {} : { actions }), ...(ending === undefined ? {} : { ending }) }
    if (JSON.stringify(this.document.messages[key]) === JSON.stringify(message)) return true
    return this.saveDocument({ ...this.document, messages: { ...this.document.messages, [key]: message } })
  }

  /**
   * The actions of one commit of the SVN working copy at `scopeRoot`, in run order: the session's
   * seeded actions when that root holds the seed's directory, each replaced in place by a proposal
   * action of the same kind or id, then the proposal's other actions. A seed thus keeps its place
   * ahead of a worker's `ticket.close`.
   */
  actionsOf(sessionId: string, scopeRoot: string): StoredCommitAction[] {
    const proposal = this.document.messages[VersioningCommitMessageStore.proposalKey(sessionId, scopeRoot)]?.actions ?? []
    if (!this.seedShownAt(sessionId, scopeRoot)) return structuredClone(proposal)
    const used = new Set<string>()
    const seeded = this.document.seeds![sessionId]!.actions.map((entry) => {
      const own = proposal.find((candidate) => !used.has(candidate.action.id)
        && (candidate.action.kind === entry.action.kind || candidate.action.id === entry.action.id))
      if (own === undefined) return entry
      used.add(own.action.id)
      return own
    })
    return structuredClone([...seeded, ...proposal.filter((entry) => !used.has(entry.action.id))])
  }

  /** The session's seeded actions that the review of `scopeRoot` lists. */
  seedsShownAt(sessionId: string, scopeRoot: string): StoredCommitAction[] {
    const proposal = this.document.messages[VersioningCommitMessageStore.proposalKey(sessionId, scopeRoot)]?.actions ?? []
    return structuredClone(this.seededOf(sessionId, scopeRoot, proposal))
  }

  /** Replaces the session's seeded actions, each checked. */
  seed(sessionId: string, directory: string, actions: readonly CommitAction[], at: number): boolean {
    const seeds = Object.fromEntries(Object.entries(this.document.seeds ?? {})
      .filter(([, entry]) => at - entry.at <= VersioningCommitMessageStore.seedRetentionMsConst))
    seeds[sessionId] = { directory, at, actions: actions.map((action) => ({ action: structuredClone(action), checked: true })) }
    return this.saveDocument({ ...this.document, seeds })
  }

  /** The commit of `scopeRoot` has taken its actions: the proposal's and the seed shown there both leave. */
  clearActions(sessionId: string, scopeRoot: string): boolean {
    const key = VersioningCommitMessageStore.proposalKey(sessionId, scopeRoot)
    const entry = this.document.messages[key]
    const messages = { ...this.document.messages }
    if (entry?.actions !== undefined) {
      const { actions: _settled, ...rest } = entry
      messages[key] = rest
    }
    const seeds = { ...this.document.seeds }
    if (this.seedShownAt(sessionId, scopeRoot)) delete seeds[sessionId]
    return this.saveDocument({ version: 1, messages, ...Object.keys(seeds).length ? { seeds } : {} })
  }

  /** Replaces the proposal's actions, each checked; the proposal's message must be stored first. */
  setActions(sessionId: string, scopeRoot: string, actions: readonly StoredCommitAction[]): boolean {
    const key = VersioningCommitMessageStore.proposalKey(sessionId, scopeRoot)
    const entry = this.document.messages[key]
    if (entry === undefined) return false
    const next: CommitMessage = { ...entry }
    if (actions.length === 0) delete next.actions
    else next.actions = structuredClone([...actions])
    return this.saveDocument({ ...this.document, messages: { ...this.document.messages, [key]: next } })
  }

  /** Stores or clears the proposal's preferred Finish ending (`commit propose --ending`). */
  setEnding(sessionId: string, scopeRoot: string, ending: FinishEnding): boolean {
    const key = VersioningCommitMessageStore.proposalKey(sessionId, scopeRoot)
    const entry = this.document.messages[key]
    if (entry === undefined) return false
    const next: CommitMessage = { ...entry, ending }
    return this.saveDocument({ ...this.document, messages: { ...this.document.messages, [key]: next } })
  }

  endingOf(sessionId: string, scopeRoot: string): FinishEnding | null {
    return this.document.messages[VersioningCommitMessageStore.proposalKey(sessionId, scopeRoot)]?.ending ?? null
  }

  /** The person's checkbox of one action; false when the proposal no longer has that action. */
  setChecked(sessionId: string, scopeRoot: string, actionId: string, checked: boolean): boolean {
    return this.change(sessionId, scopeRoot, actionId, (entry) => ({ ...entry, checked }))
  }

  /** The person's checkbox of one sub-choice of an action, kept until the commit takes the action. */
  setChoice(sessionId: string, scopeRoot: string, actionId: string, choiceId: string, checked: boolean): boolean {
    return this.change(sessionId, scopeRoot, actionId, (entry) => {
      const choices = { ...entry.choices, [choiceId]: checked }
      return Object.keys(choices).length > CommitActions.choicesMaxConst ? entry : { ...entry, choices }
    })
  }

  private change(sessionId: string, scopeRoot: string, actionId: string, next: (entry: StoredCommitAction) => StoredCommitAction): boolean {
    const proposal = this.document.messages[VersioningCommitMessageStore.proposalKey(sessionId, scopeRoot)]?.actions ?? []
    if (proposal.some((entry) => entry.action.id === actionId))
      return this.setActions(sessionId, scopeRoot, proposal.map((entry) => entry.action.id === actionId ? next(entry) : entry))
    const seed = this.document.seeds?.[sessionId]
    if (seed === undefined || !this.seededOf(sessionId, scopeRoot, proposal).some((entry) => entry.action.id === actionId)) return false
    return this.saveDocument({ ...this.document, seeds: { ...this.document.seeds, [sessionId]: { ...seed,
      actions: seed.actions.map((entry) => entry.action.id === actionId ? next(entry) : entry) } } })
  }

  private seedShownAt(sessionId: string, scopeRoot: string): boolean {
    const seed = this.document.seeds?.[sessionId]
    return seed !== undefined && PathCompare.isInside(scopeRoot, seed.directory)
  }

  private seededOf(sessionId: string, scopeRoot: string, proposal: readonly StoredCommitAction[]): StoredCommitAction[] {
    if (!this.seedShownAt(sessionId, scopeRoot)) return []
    return this.document.seeds![sessionId]!.actions.filter((entry) => !proposal.some((own) => own.action.kind === entry.action.kind
      || own.action.id === entry.action.id))
  }

  remove(scope: CommitScope): boolean {
    const key = VersioningCommitMessageStore.key(scope)
    if (!Object.hasOwn(this.document.messages, key)) return true
    const messages = { ...this.document.messages }
    delete messages[key]
    return this.saveDocument({ ...this.document, messages })
  }

  protected get subject(): string { return 'Commit messages' }
  protected get movesUnreadableAside(): boolean { return true }
  protected get refusalConsequence(): string { return 'commit messages cannot be saved until the file is repaired' }
  protected get readFailureConsequence(): string { return 'saved commit messages could not be restored' }
  protected emptyDocument(): MessageDocument { return { version: 1, messages: {} } }
  protected writeFailureMessage(detail: string): string { return `Commit messages could not be saved: ${detail}` }

  protected coerce(parsed: unknown): JsonDocumentReading<MessageDocument> {
    if (!JsonShape.isRecord(parsed) || parsed.version !== 1 || !JsonShape.isRecord(parsed.messages))
      throw new Error('Unsupported commit message document')
    const messages: Record<string, CommitMessage> = {}
    for (const [key, value] of Object.entries(parsed.messages)) {
      if (!JsonShape.isRecord(value) || typeof value.message !== 'string'
        || value.message.length > VersioningCommitLimits.messageMaxCharactersConst
        || typeof value.editedByPerson !== 'boolean' || typeof value.proposedByAgent !== 'boolean')
        throw new Error('Invalid saved commit message')
      const actions = VersioningCommitMessageStore.actionsIn(value.actions)
      const ending = value.ending === 'remove' || value.ending === 'keep' || value.ending === 'continue' ? value.ending : undefined
      const repository = typeof value.repository === 'string' && value.repository.length > 0 ? value.repository : undefined
      messages[key] = { message: value.message, editedByPerson: value.editedByPerson, proposedByAgent: value.proposedByAgent,
        source: ['agent-proposal', 'person-local', 'person-remote', 'restored-draft', 'kept-attempt', 'unknown'].includes(String(value.source))
          ? value.source as CommitMessageSource : 'unknown', at: typeof value.at === 'number' && Number.isFinite(value.at) ? value.at : 0,
        ...(repository === undefined ? {} : { repository }),
        ...(actions === undefined ? {} : { actions }), ...(ending === undefined ? {} : { ending }) }
    }
    return { document: { version: 1, messages, ...VersioningCommitMessageStore.seedsIn(parsed.seeds) }, damaged: false }
  }

  /** A seed that no longer reads is dropped alone; the messages stay. */
  private static seedsIn(value: unknown): Pick<MessageDocument, 'seeds'> {
    if (!JsonShape.isRecord(value)) return {}
    const seeds: Record<string, Seed> = {}
    for (const [sessionId, seed] of Object.entries(value)) {
      if (!JsonShape.isRecord(seed) || typeof seed.directory !== 'string' || typeof seed.at !== 'number' || !Number.isFinite(seed.at)) continue
      const actions = VersioningCommitMessageStore.actionsIn(seed.actions)
      if (actions !== undefined) seeds[sessionId] = { directory: seed.directory, at: seed.at, actions }
    }
    return Object.keys(seeds).length ? { seeds } : {}
  }

  private saveDocument(document: MessageDocument): boolean {
    if (!this.writeDocumentSync(document)) return false
    this.document = document
    return true
  }

  /** Saved actions that no longer read as a proposal's list are dropped; the message they rode on stays. */
  private static actionsIn(value: unknown): StoredCommitAction[] | undefined {
    if (!Array.isArray(value) || value.length === 0) return undefined
    if (!value.every((entry) => JsonShape.isRecord(entry) && typeof entry.checked === 'boolean')) return undefined
    const parsed = CommitActions.parse(value.map((entry) => entry.action))
    return parsed.ok ? parsed.actions.map((action, index) => {
      const choices = CommitActions.choicesIn(value[index].choices)
      return { action, checked: value[index].checked as boolean, ...(choices === undefined ? {} : { choices }) }
    }) : undefined
  }

  private static repositoryOf(scope: CommitScope): string | undefined {
    const raw = scope.repository ?? VersioningDraftIdentities.repositoryFor(scope.identity, '')
    return raw === undefined ? undefined : raw.replace(/\/+$/, '')
  }

  private static proposalKey(sessionId: string, scopeRoot: string): string {
    return VersioningCommitMessageStore.key({ sessionId, vcs: 'svn', scopeRoot })
  }

  private static key(scope: CommitScope): string {
    return JSON.stringify([scope.sessionId, scope.vcs, PathCompare.comparable(scope.scopeRoot),
      // A node-only or shown-only directory keys apart from the same directory with its subtree; files keep their old key.
      scope.paths === undefined ? null : [...new Set(scope.paths.map((path) => `${PathCompare.comparable(VersioningCommitPaths.pathOf(path))}${
        !VersioningCommitPaths.checked(path) ? '\u0000unchecked' : VersioningCommitPaths.nodeOnly(path) ? '\u0000empty' : ''}`))].sort()])
  }
}
