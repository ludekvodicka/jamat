import { SessionWorkspaceKeys } from '../../../lib-orchestrator/clientApi/sessionWorkspace'
import { TabControlTask, type TabControlTaskRef } from '../../../lib-orchestrator/clientApi/tabControl'
import type { SessionOpen } from '../../../lib-orchestrator/clientApi/sessionViewItems'
import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash, randomUUID } from 'node:crypto'

import type {
  RemoteControlStepResult,
  RemoteControlTabCommandDto,
  RemoteControlTabDto,
  RemoteControlTabOpenFileDto,
  RemoteControlTabOpenCommitDto,
  RemoteControlCommitStatusDto,
} from '../../../lib-orchestrator/remoteControl/remoteControlApi.types'
import type { RemoteControlTabRequester, RemoteControlTabsPort } from '../../../lib-orchestrator/remoteControl/remoteControl'
import type { TabControlCommand, TabControlTaskItem } from '../../../lib-orchestrator/clientApi/tabControl'
import type { VersioningCommitDraftDto, VersioningCommitPath } from '../../../lib-orchestrator/versioning/versioningCommit'
import { type TerminalTarget, TerminalTargetCodec } from '../../../lib-orchestrator/clientApi/terminalTarget'
import type { TabFileOpenResolver } from './tabFileOpenResolver'
import type { VersioningCommitManager } from '../versioning/versioningCommitManager'
import type { AttentionQueue } from '../attention/attentionQueue'
import type { LocalCommitReview, ProjectedCommitAttention } from '../attention/commitAttentionSource'

import type { TabRequestPort, TabControlTaskOpenedDto, TabControlWorkflowOpenedDto, TabControlTodosOpenedDto, TabControlProcessesOpenedDto, TabControlSnapinOpenedDto } from '../../../lib-orchestrator/shared/tabRequestPort.types'
export type { TabControlTaskOpenedDto, TabControlWorkflowOpenedDto, TabControlSnapinOpenedDto } from '../../../lib-orchestrator/shared/tabRequestPort.types'

type CommitReviewCommand = Omit<Extract<TabControlCommand, { kind: 'open-commit' }>, 'requestId' | 'activate'>

export interface TabControlBrokerDeps {
  recordOpen?(open: Omit<SessionOpen, 'sequence'>): Promise<SessionOpen>
  reportError?(message: string): void
  requestId?(): string
  activateSessionOnCommit?(): boolean
  activateSessionOnDocument?(): boolean
}

export class TabControlBroker implements RemoteControlTabsPort {
  private readonly projectedOpens: Set<string>
  private readonly projectedReviews: Map<string, RemoteControlCommitStatusDto>
  private readonly projectedCommands: Map<string, { target: TerminalTarget; command: CommitReviewCommand }>
  private readonly openingSessions: Set<string>
  private commitTurn: Promise<void>
  private stopping: boolean
  private readonly requestId: () => string
  private readonly tabs: TabRequestPort
  private readonly fileOpenResolver: Pick<TabFileOpenResolver, 'resolve'>
  private readonly commits: Pick<VersioningCommitManager, 'prepare' | 'attach' | 'releaseUnattached' | 'status' | 'cancel' | 'reviews'>
  private readonly attention: Pick<AttentionQueue, 'refresh'>
  private readonly deps: TabControlBrokerDeps | undefined
  private readonly background: AsyncLocalStorage<true>

  constructor(
    tabs: TabRequestPort,
    fileOpenResolver: Pick<TabFileOpenResolver, 'resolve'>,
    commits: Pick<VersioningCommitManager, 'prepare' | 'attach' | 'releaseUnattached' | 'status' | 'cancel' | 'reviews'>,
    attention: Pick<AttentionQueue, 'refresh'>,
    deps?: TabControlBrokerDeps,
  ) {
    this.projectedOpens = new Set()
    this.projectedReviews = new Map()
    this.projectedCommands = new Map()
    this.openingSessions = new Set()
    this.commitTurn = Promise.resolve()
    this.stopping = false
    this.tabs = tabs
    this.fileOpenResolver = fileOpenResolver
    this.commits = commits
    this.attention = attention
    this.deps = deps
    this.requestId = deps?.requestId ?? randomUUID
    this.background = new AsyncLocalStorage()
  }

  async list(): Promise<readonly RemoteControlTabDto[]> {
    return this.tabs.snapshot().map((panel) => ({
      ...panel,
      params: { ...panel.params },
      ...(panel.sessionId === null ? {} : { commitReviews: this.commits.reviews(panel.sessionId, panel.windowId) }),
    }))
  }

  async openCommit(sessionId: string, tabTitle: string, vcs: 'svn' | 'git', scope: string | null,
    proposal: string | null, options: {
      showRefusal?: true
      intentId?: string
      paths?: readonly VersioningCommitPath[]
      fresh?: true
      /** Type the review's close line into its session (the CLI opened it). */
      wakeOnClose?: true
    }): Promise<RemoteControlStepResult<RemoteControlTabOpenCommitDto>> {
    return this.withCommitTurn(() => this.openCommitNow(sessionId, tabTitle, vcs, scope, proposal, options))
  }

  private async openCommitNow(...args: Parameters<TabControlBroker['openCommit']>): Promise<RemoteControlStepResult<RemoteControlTabOpenCommitDto>> {
    if (this.stopping) return TabControlBroker.error('unavailable', 'The AppClientUI process is stopping')
    const [sessionId, tabTitle, vcs, scope, proposal, options] = args
    this.openingSessions.add(sessionId)
    let draftId: string | null = null
    try {
      const prepared = await this.commits.prepare(sessionId, vcs, scope, proposal, options.paths,
        { ...options.fresh === undefined ? {} : { fresh: options.fresh }, ...options.wakeOnClose === undefined ? {} : { wakeOnClose: options.wakeOnClose } })
      if (!prepared.ok && !(options.showRefusal && prepared.code === 'no-working-copy'))
        return TabControlBroker.error(prepared.code === 'unknown-session' ? 'not-found' : 'operation-failed', prepared.detail)
      draftId = prepared.ok ? prepared.value.draftId : null
      if (this.stopping) return TabControlBroker.error('unavailable', 'The AppClientUI process is stopping')
      // A person's own open is in front at once. An agent's is in front of its session's split at once
      // when activation is enabled, which moves no focus, and waits in the attention coordinator.
      const activate = options.showRefusal === true
      const splitFront = !activate && (this.deps?.activateSessionOnCommit?.() ?? true)
      const existing = this.tabs.panelsOfSession(sessionId)[0]
      const opened = existing === undefined
        ? await this.openTab(sessionId, tabTitle, { activate })
        : { ok: true as const, value: { windowId: existing.windowId, panelId: existing.panel.panelId } }
      if (!opened.ok) return opened
      const command: CommitReviewCommand = {
        kind: 'open-commit', panelId: opened.value.panelId, vcs, ...(draftId ? { reviewId: draftId } : {}),
        scopeRoot: prepared.ok ? prepared.value.scopeRoot : scope ?? '.',
        ...(prepared.ok && prepared.value.paths !== undefined ? { paths: prepared.value.paths } : {}),
        title: prepared.ok ? prepared.value.title : `Commit ${vcs.toUpperCase()}`,
        messageApplied: prepared.ok && prepared.messageApplied,
      }
      const sharedOpen = draftId === null ? undefined : await this.recordOpen(sessionId, draftId, command.title, { kind: 'review', reviewId: draftId, vcs, scopeRoot: command.scopeRoot }, options.intentId)
      const result = await this.tabs.request(opened.value.windowId, { ...command, requestId: this.requestId(), activate,
        ...(splitFront ? { splitFront: true as const } : {}), ...(sharedOpen ? { sharedOpen } : {}) })
      if (result.ok && draftId !== null) {
        this.commits.attach(draftId, result.value.windowId)
        this.openingSessions.delete(sessionId)
        this.attention.refresh()
      }
      return result.ok && draftId !== null ? { ok: true, value: { ...result.value, commitSessionId: draftId } } : result
    } finally {
      this.openingSessions.delete(sessionId)
      if (draftId !== null) this.commits.releaseUnattached(draftId)
    }
  }

  projectReview(target: TerminalTarget, draft: VersioningCommitDraftDto, itemKey: string, openId: string): Promise<void> {
    return this.withCommitTurn(async () => {
      const id = SessionWorkspaceKeys.of(target, draft.draftId)
      const intent = SessionWorkspaceKeys.of(target, openId)
      if (this.projectedOpens.has(intent) || this.stopping) return
      const owner = this.tabs.panelsOfTerminalTarget(TerminalTargetCodec.key(target))[0]
      if (!owner) return
      this.projectedOpens.add(intent)
      this.updateProjectedReview(target, draft, false)
      const command: CommitReviewCommand = { kind: 'open-commit', panelId: owner.panel.panelId,
        target, reviewId: draft.draftId, openId, itemKey, vcs: draft.vcs, scopeRoot: draft.scopeRoot, paths: draft.paths,
        title: `Commit ${draft.vcs.toUpperCase()}`, messageApplied: false }
      const splitFront = this.deps?.activateSessionOnCommit?.() ?? true
      const answer = await this.tabs.request(owner.windowId, { ...command, requestId: this.requestId(), activate: false,
        ...(splitFront ? { splitFront: true as const } : {}) })
      if (!answer.ok) { this.projectedReviews.delete(id); this.projectedCommands.delete(id); return }
      this.projectedCommands.set(id, { target, command })
      this.commitsChanged()
    })
  }

  updateProjectedReview(target: TerminalTarget, draft: VersioningCommitDraftDto, closed: boolean): void {
    const phase = draft.phase
    let state: RemoteControlCommitStatusDto['state']
    if (draft.externalReview === 'running') state = 'running'
    else if (phase.kind === 'done') state = 'committed'
    else if (phase.kind === 'cancelled') state = 'cancelled'
    else if (phase.kind === 'failed') state = 'failed'
    else if (phase.kind === 'running') state = 'running'
    else if (phase.kind === 'editing') state = 'editing'
    else throw new Error(`Unknown review phase: ${JSON.stringify(phase satisfies never)}`)
    const id = SessionWorkspaceKeys.of(target, draft.draftId)
    const status: RemoteControlCommitStatusDto = { kind: 'commit-status', commitSessionId: id, sessionId: draft.sessionId,
      vcs: draft.vcs, scopeRoot: draft.scopeRoot, state, closed, revision: phase.kind === 'done' ? phase.revision : null,
      detail: phase.kind === 'failed' ? phase.detail : null }
    this.projectedReviews.set(id, status)
    if (TabControlBroker.reviewFinished(status)) this.projectedCommands.delete(id)
    this.commitsChanged()
  }

  commitStatus(commitSessionId: string): RemoteControlStepResult<RemoteControlCommitStatusDto> {
    const value = this.commits.status(commitSessionId)
    return value === null ? TabControlBroker.error('not-found', 'The commit session is unknown or expired; its outcome is unknown') : { ok: true, value }
  }

  cancelCommit(commitSessionId: string): Promise<RemoteControlStepResult<RemoteControlCommitStatusDto>> {
    return this.withCommitTurn(() => this.stopping
      ? Promise.resolve(TabControlBroker.error('unavailable', 'The AppClientUI process is stopping'))
      : this.commits.cancel(commitSessionId))
  }

  /** True while `openCommitNow` is preparing/opening a split for `sessionId`, preventing concurrent activation. */
  isOpeningCommit(sessionId: string): boolean {
    return this.openingSessions.has(sessionId)
  }

  /** A review changed: the attention coordinator re-reads live sources and reconciles. */
  commitsChanged(): void {
    if (!this.stopping) this.attention.refresh()
  }

  /** Live pending remote reviews that still have an open terminal panel in this client. */
  pendingProjectedReviews(): readonly ProjectedCommitAttention[] {
    const pending: ProjectedCommitAttention[] = []
    for (const [id, status] of this.projectedReviews) {
      if (TabControlBroker.reviewFinished(status)) continue
      const entry = this.projectedCommands.get(id)
      if (entry === undefined) continue
      const owner = this.tabs.panelsOfTerminalTarget(TerminalTargetCodec.key(entry.target))[0]
      if (owner === undefined) continue
      pending.push({ id, sessionId: entry.target.sessionId, panelId: owner.panel.panelId, title: owner.panel.title })
    }
    return pending
  }

  /** Brings a local pending commit review forward, reopening its session tab or split if needed. */
  async showCommitReview(review: LocalCommitReview, tabTitle: string): Promise<string | null> {
    if (this.stopping) return null
    const existing = this.tabs.panelsOfSession(review.sessionId)[0]
    const opened = existing === undefined
      ? await this.openTab(review.sessionId, tabTitle, { activate: true })
      : { ok: true as const, value: { windowId: existing.windowId, panelId: existing.panel.panelId } }
    if (!opened.ok) return null
    const result = await this.tabs.request(opened.value.windowId, {
      kind: 'open-commit', requestId: this.requestId(), panelId: opened.value.panelId,
      reviewId: review.draftId, vcs: review.vcs, scopeRoot: review.scopeRoot,
      ...(review.paths === undefined ? {} : { paths: review.paths }),
      title: `Commit ${review.vcs.toUpperCase()}`, messageApplied: false, activate: true, ...this.raise(),
    })
    if (!result.ok) return null
    this.commits.attach(review.draftId, result.value.windowId)
    return result.value.panelId
  }

  /** Selects a projected remote review already in its tab, in whichever window holds that tab now. */
  async showProjectedReview(id: string): Promise<string | null> {
    const entry = this.projectedCommands.get(id)
    if (this.stopping || entry === undefined) return null
    const owner = this.tabs.panelsOfTerminalTarget(TerminalTargetCodec.key(entry.target))[0]
    if (owner === undefined) return null
    const result = await this.tabs.request(owner.windowId, { ...entry.command, panelId: owner.panel.panelId,
      requestId: this.requestId(), activate: true, existingOnly: true, messageApplied: false, ...this.raise() })
    return result.ok ? result.value.panelId : null
  }

  private static reviewFinished(status: RemoteControlCommitStatusDto): boolean {
    if (status.state === 'committed') return true
    else if (status.state === 'running') return false
    else if (status.state === 'editing' || status.state === 'cancelled' || status.state === 'failed' || status.state === 'external-closed') return status.closed
    else throw new Error(`Unknown commit state: ${JSON.stringify(status.state)}`)
  }

  private withCommitTurn<T>(operation: () => Promise<T>): Promise<T> {
    // Keep arrival order through async prepare and renderer acknowledgements.
    const next = this.commitTurn.then(operation, operation)
    this.commitTurn = next.then(() => undefined, () => undefined)
    return next
  }

  /**
   * The port's open. A person's click is in front at once. An agent's tab opens behind the one in
   * front and stays there: the person switches to it when they want it. Bringing it forward after
   * the quiet time took the person out of their own session for work they had not asked to see.
   */
  async open(sessionId: string, tabTitle: string, requestedBy: RemoteControlTabRequester): Promise<RemoteControlStepResult<RemoteControlTabCommandDto>> {
    if (requestedBy === 'person') return this.openTab(sessionId, tabTitle)
    else if (requestedBy === 'agent') return this.openTab(sessionId, tabTitle, { activate: false })
    else throw new Error(`Unknown tab requester: ${JSON.stringify(requestedBy satisfies never)}`)
  }

  /** The session's tab in front, opened first when it has none: the panel that shows it, or null. */
  async showSession(sessionId: string, tabTitle: string): Promise<string | null> {
    if (this.stopping) return null
    const existing = this.tabs.panelsOfSession(sessionId)[0]
    const shown = existing === undefined ? await this.openTab(sessionId, tabTitle) : await this.focus(existing.panel.panelId)
    return shown.ok ? shown.value.panelId : null
  }

  async openTab(
    sessionId: string,
    tabTitle: string,
    options?: { activate?: boolean },
  ): Promise<RemoteControlStepResult<RemoteControlTabCommandDto>> {
    return this.tabs.request('main', {
      kind: 'open-session',
      requestId: this.requestId(),
      sessionId,
      tabTitle,
      ...(options?.activate === undefined ? {} : { activate: options.activate }),
      ...this.raise(),
    })
  }

  async focus(panelId: string, options?: { caret?: true }): Promise<RemoteControlStepResult<RemoteControlTabCommandDto>> {
    const windowId = this.tabs.ownerOf(panelId)
    if (windowId === null)
      return TabControlBroker.error('not-found', `No tab ${JSON.stringify(panelId)}`)
    return this.tabs.request(windowId, {
      kind: 'focus-panel',
      requestId: this.requestId(),
      panelId,
      ...this.raise(),
      ...(options?.caret === true ? { caret: true as const } : {}),
    })
  }

  async openSnapin(kind: string, title: string, scope?: string): Promise<RemoteControlStepResult<TabControlSnapinOpenedDto>> {
    if (this.stopping) return TabControlBroker.error('unavailable', 'The AppClientUI process is stopping')
    const panelId = scope === undefined ? `snapin:${kind}` : `snapin:${kind}:${scope}`
    const windowId = this.tabs.ownerOf(panelId) ?? this.tabs.lastFocusedWindowId() ?? 'main'
    return this.tabs.request(windowId, { kind: 'open-snapin', requestId: this.requestId(), panelId, snapinKind: kind, title,
      ...(scope === undefined ? {} : { scope }) })
  }

  async openFile(
    sessionId: string,
    tabTitle: string,
    path: string,
    intentId?: string,
  ): Promise<RemoteControlStepResult<RemoteControlTabOpenFileDto>> {
    const proven = await this.fileOpenResolver.resolve(sessionId, path)
    if (!proven.ok)
      return TabControlBroker.error(proven.code, proven.detail)
    const activate = this.deps?.activateSessionOnDocument?.() ?? false
    const opened = await this.openTab(sessionId, tabTitle, { activate })
    if (!opened.ok)
      return { ok: false, error: opened.error }
    const sharedOpen = await this.recordOpen(sessionId, proven.documentKey, proven.title, { kind: 'file', source: proven.source }, intentId)
    return this.tabs.request(opened.value.windowId, {
      ...(sharedOpen ? { sharedOpen } : {}),
      kind: 'open-file',
      requestId: this.requestId(),
      panelId: opened.value.panelId,
      source: proven.source,
      documentKey: proven.documentKey,
      title: proven.title,
    })
  }

  /**
   * A sub-agent's view in its parent's split, in whichever window holds the parent's tab. Asked for
   * by a click, so the tab comes forward and its window takes the focus, unlike a document an agent
   * opens in the background.
   */
  async openTask(
    tabTitle: string,
    item: TabControlTaskItem,
    intentId?: string,
  ): Promise<RemoteControlStepResult<TabControlTaskOpenedDto>> {
    if (this.stopping) return TabControlBroker.error('unavailable', 'The AppClientUI process is stopping')
    const existing = this.tabs.panelsOfSession(item.sessionId)[0]
    const opened = existing === undefined
      ? await this.openTab(item.sessionId, tabTitle, { activate: true })
      : { ok: true as const, value: { windowId: existing.windowId, panelId: existing.panel.panelId } }
    if (!opened.ok) return opened
    // An agent task belongs to this computer's window; it never enters the shared session-open page (D18).
    const sharedOpen = item.task.kind === 'agent-task' ? undefined
      : await this.recordOpen(item.sessionId, item.key, item.title, { kind: 'task', task: item.task }, intentId)
    return this.tabs.request(opened.value.windowId, {
      ...(sharedOpen ? { sharedOpen } : {}),
      kind: 'open-task',
      requestId: this.requestId(),
      panelId: opened.value.panelId,
      item,
      ...this.raise(),
    })
  }

  /**
   * The session's workflow item in its own tab, the path `openTask` takes: the tab is found or
   * opened, its window takes the focus, and the window makes the item active.
   */
  async openWorkflow(sessionId: string, tabTitle: string, intentId?: string): Promise<RemoteControlStepResult<TabControlWorkflowOpenedDto>> {
    if (this.stopping) return TabControlBroker.error('unavailable', 'The AppClientUI process is stopping')
    const existing = this.tabs.panelsOfSession(sessionId)[0]
    const opened = existing === undefined
      ? await this.openTab(sessionId, tabTitle, { activate: true })
      : { ok: true as const, value: { windowId: existing.windowId, panelId: existing.panel.panelId } }
    if (!opened.ok) return opened
    const sharedOpen = await this.recordOpen(sessionId, `workflow:${sessionId}`, 'Session actions', { kind: 'workflow' }, intentId)
    return this.tabs.request(opened.value.windowId, {
      ...(sharedOpen ? { sharedOpen } : {}),
      kind: 'open-workflow',
      requestId: this.requestId(),
      panelId: opened.value.panelId,
      sessionId,
      ...this.raise(),
    })
  }

  /** The project todo list in the split of the session's local tab, opening the tab first when it is closed. */
  async openTodos(sessionId: string, tabTitle: string, view: 'split' | 'sidebar'): Promise<RemoteControlStepResult<TabControlTodosOpenedDto>> {
    if (this.stopping) return TabControlBroker.error('unavailable', 'The AppClientUI process is stopping')
    const existing = this.tabs.panelsOfTerminalTarget(TerminalTargetCodec.key({ kind: 'local', sessionId }))[0]
    const opened = existing === undefined
      ? await this.openTab(sessionId, tabTitle, { activate: true })
      : { ok: true as const, value: { windowId: existing.windowId, panelId: existing.panel.panelId } }
    if (!opened.ok) return opened
    return this.tabs.request(opened.value.windowId, { kind: 'open-todos', requestId: this.requestId(), panelId: opened.value.panelId, sessionId, view })
  }

  /** The session's processes list in the split of its local tab, opening the tab first when it is closed. */
  async openProcesses(sessionId: string, tabTitle: string): Promise<RemoteControlStepResult<TabControlProcessesOpenedDto>> {
    if (this.stopping) return TabControlBroker.error('unavailable', 'The AppClientUI process is stopping')
    const existing = this.tabs.panelsOfTerminalTarget(TerminalTargetCodec.key({ kind: 'local', sessionId }))[0]
    const opened = existing === undefined
      ? await this.openTab(sessionId, tabTitle, { activate: true })
      : { ok: true as const, value: { windowId: existing.windowId, panelId: existing.panel.panelId } }
    if (!opened.ok) return opened
    return this.tabs.request(opened.value.windowId, { kind: 'open-processes', requestId: this.requestId(), panelId: opened.value.panelId, sessionId })
  }

  async openSessionTask(target: TerminalTarget, task: TabControlTaskRef, title: string): Promise<RemoteControlStepResult<TabControlTaskOpenedDto>> {
    if (this.stopping) return TabControlBroker.error('unavailable', 'The AppClientUI process is stopping')
    const owner = this.tabs.panelsOfTerminalTarget(TerminalTargetCodec.key(target))[0]
    if (!owner) return TabControlBroker.error('not-found', 'The session terminal is no longer open')
    const localKey = TabControlTask.keyOf(target.sessionId, task)
    let key: string
    if (target.kind === 'remote') key = SessionWorkspaceKeys.of(target, localKey)
    else if (target.kind === 'local') key = localKey
    else throw new Error(`Unknown terminal target: ${JSON.stringify(target satisfies never)}`)
    return this.tabs.request(owner.windowId, { kind: 'open-task', requestId: this.requestId(), panelId: owner.panel.panelId,
      target, item: { key, sessionId: target.sessionId, task, title } })
  }

  async openSessionActions(target: TerminalTarget): Promise<RemoteControlStepResult<TabControlWorkflowOpenedDto>> {
    if (this.stopping) return TabControlBroker.error('unavailable', 'The AppClientUI process is stopping')
    const owner = this.tabs.panelsOfTerminalTarget(TerminalTargetCodec.key(target))[0]
    if (owner === undefined) return TabControlBroker.error('not-found', 'The session terminal is no longer open')
    return this.tabs.request(owner.windowId, { kind: 'open-workflow', requestId: this.requestId(),
      panelId: owner.panel.panelId, sessionId: target.sessionId, target })
  }

  private async recordOpen(sessionId: string, key: string, title: string, item: SessionOpen['item'], intentId?: string): Promise<SessionOpen | undefined> {
    try { return await this.deps?.recordOpen?.({ sessionId, key, title, item, openId: intentId === undefined ? randomUUID() : createHash('sha256').update(JSON.stringify([sessionId, intentId])).digest('hex') }) }
    catch (error) { this.deps?.reportError?.(String(error)); return undefined }
  }

  async close(panelId: string): Promise<RemoteControlStepResult<RemoteControlTabCommandDto>> {
    const windowId = this.tabs.ownerOf(panelId)
    if (windowId === null)
      return TabControlBroker.error('not-found', `No tab ${JSON.stringify(panelId)}`)
    return this.tabs.request(windowId, {
      kind: 'close-panel',
      requestId: this.requestId(),
      panelId,
    })
  }

  /**
   * Runs `operation` so that every tab it opens or selects stays behind the window in front: the
   * attention queue's show while no Jamat window has the focus. The flag follows the operation's
   * awaits, so a person's or an agent's request that interleaves is not affected.
   */
  inBackground<T>(operation: () => Promise<T>): Promise<T> {
    return this.background.run(true, operation)
  }

  private raise(): { raise?: false } {
    return this.background.getStore() === true ? { raise: false } : {}
  }

  cancelAll(): void { this.stopping = true }

  private static error<T = never>(code: 'not-found' | 'unavailable' | 'timeout' | 'operation-failed', detail: string): RemoteControlStepResult<T> {
    return { ok: false, error: { code, detail } }
  }
}
