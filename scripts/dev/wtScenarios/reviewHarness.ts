import { randomUUID } from 'node:crypto'
import { join } from 'node:path'

import { CommitActionsRunner } from '../../../app-orchestrator/app/versioning/commitActionsRunner.js'
import { ReviewInteractionAccess } from '../../../app-orchestrator/app/versioning/reviewInteractionAccess.js'
import { VersioningCommitManager } from '../../../app-orchestrator/app/versioning/versioningCommitManager.js'
import { VersioningCommitMessageStore } from '../../../app-orchestrator/app/versioning/versioningCommitMessageStore.js'
import { VersioningReviewStore } from '../../../app-orchestrator/app/versioning/versioningReviewStore.js'
import { VersioningWorkflowAccess } from '../../../app-orchestrator/app/versioning/versioningWorkflowAccess.js'
import { FileDiffComputer } from '../../../lib-orchestrator/fileChangesManager/diff/fileDiffComputer.js'
import { FileChangesManager } from '../../../lib-orchestrator/fileChangesManager/fileChangesManager.js'
import { VcsStatusView } from '../../../lib-orchestrator/fileChangesManager/vcsStatusView.js'
import { GitCommitManager } from '../../../lib-orchestrator/git/gitCommitManager.js'
import { GitInvoker } from '../../../lib-orchestrator/git/gitInvoker.js'
import { SessionWorkflows } from '../../../lib-orchestrator/sessionManager/lifecycle/sessionWorkflows.js'
import type { SessionInfo, SessionsSnapshot } from '../../../lib-orchestrator/sessionManager/sessionManagerApi.types.js'
import { PathCompare } from '../../../lib-orchestrator/shared/pathCompare.js'
import { SvnCommitManager } from '../../../lib-orchestrator/svn/svnCommitManager.js'
import type { VersioningCommitDraftDto, VersioningCommitOpenResult, VersioningCommitRunResult } from '../../../lib-orchestrator/versioning/versioningCommit.js'
import type { WtScenarioHarness } from '../../smoke/svnWorktreeHarness.js'
import type { EventLoopMonitor } from './eventLoopMonitor.js'

/**
 * Seam `review-harness` + `wc-read-failure`: composes the real `VersioningCommitManager`,
 * `VersioningCommitMessageStore`, `VersioningReviewStore` and `VersioningWorkflowAccess` over
 * `WtScenarioHarness`, with optional single-shot `workingCopyOf` failure and reload support.
 */
export class WtReviewHarness {
  readonly harness: WtScenarioHarness
  readonly reviewsFile: string
  readonly messagesFile: string
  readonly files: FileChangesManager
  readonly interactions: ReviewInteractionAccess
  messages: VersioningCommitMessageStore
  reviews: VersioningReviewStore
  manager: VersioningCommitManager
  private failNextWcRoot: string | null = null
  private snapshotRevision = 1
  private readonly monitor: EventLoopMonitor | undefined
  private readonly commitActions: CommitActionsRunner | undefined

  constructor(harness: WtScenarioHarness, monitor?: EventLoopMonitor, commitActions?: CommitActionsRunner) {
    this.harness = harness
    this.monitor = monitor
    this.commitActions = commitActions
    this.reviewsFile = join(harness.root, 'commit-reviews.json')
    this.messagesFile = join(harness.root, 'commit-messages.json')
    this.files = new FileChangesManager({ diffExecutor: new FileDiffComputer() })
    this.interactions = new ReviewInteractionAccess()
    this.messages = new VersioningCommitMessageStore(this.messagesFile, () => {})
    this.reviews = new VersioningReviewStore(this.reviewsFile, () => {})
    this.manager = this.buildManager()
  }

  failNextWorkingCopyRead(root: string): void {
    this.failNextWcRoot = root
  }

  async reload(): Promise<void> {
    await this.harness.reload()
    this.messages = new VersioningCommitMessageStore(this.messagesFile, () => {})
    this.reviews = new VersioningReviewStore(this.reviewsFile, () => {})
    this.manager = this.buildManager()
  }

  async openWorkflowReview(sessionId: string, ownerId = 'window'): Promise<VersioningCommitOpenResult> {
    const record = this.harness.record(sessionId)
    const root = record?.worktree?.worktreePath
    if (root === undefined) return { ok: false, code: 'unknown-session', detail: `Session ${sessionId} has no worktree` }
    return this.manager.openWorkflow(sessionId, 'svn', root, ownerId)
  }

  async approveDraft(
    ownerId: string,
    draftId: string,
    opts: { message?: string; ending?: 'remove' | 'keep' | 'continue'; reviewVersion?: number } = {},
  ): Promise<VersioningCommitRunResult> {
    const draft = this.manager.read(ownerId, draftId)
    if (draft === null) return { ok: false, code: 'unknown-draft', detail: `Draft ${draftId} not owned by ${ownerId}` }
    const context = { sessionId: draft.sessionId, cwd: draft.scopeRoot, agent: null, worktree: null }
    const tree = await this.files.workingTree(context, 'svn', true)
    if (!tree.ok) return { ok: false, code: 'vcs-failed', detail: tree.detail }
    const filesSnap = this.manager.files(ownerId, draftId, tree.value)
    const current = this.manager.read(ownerId, draftId)
    if (current === null) return { ok: false, code: 'unknown-draft', detail: `Draft ${draftId} closed after files()` }
    const fileIds = filesSnap.entries.map((entry) => entry.fileId)
    const nextMessage = opts.message ?? current.message
    const edited = this.manager.edit(ownerId, {
      draftId,
      expectedRevision: current.revision,
      epoch: current.epoch ?? '',
      selection: { snapshotId: filesSnap.snapshotId, fileIds },
      message: nextMessage,
    }, 'person-local')
    if (!edited.ok) return { ok: false, code: edited.code, detail: edited.detail }
    const record = this.harness.record(draft.sessionId)
    const version = opts.reviewVersion ?? record?.worktreeLifecycle?.version ?? 0
    const workflow = record === null ? null : SessionWorkflows.of(record, (id) => this.harness.records.get(id))
    const ending = opts.ending ?? 'remove'
    const workflowId = workflow?.workflowId ?? record?.worktreeLifecycle?.actionId ?? ''
    const interaction = this.interactions.local(ownerId, draft.sessionId, () => true)
    return this.manager.decide(interaction, {
      kind: 'finish',
      operationId: randomUUID(),
      draftId,
      snapshotId: filesSnap.snapshotId,
      fileIds,
      message: edited.value.message,
      expectedRevision: edited.value.revision,
      epoch: edited.value.epoch ?? '',
      workflow: {
        revision: this.snapshotRevision,
        workflowId,
        actionId: 'finish-again',
        reviewVersion: version,
        agreement: { ending },
      },
    })
  }

  readDraft(ownerId: string, draftId: string): VersioningCommitDraftDto | null {
    return this.manager.read(ownerId, draftId)
  }

  private snapshot(): SessionsSnapshot {
    this.snapshotRevision += 1
    const sessions: SessionInfo[] = this.harness.records.list().map((record) => {
      const workflow = SessionWorkflows.of(record, (id) => this.harness.records.get(id))
      const sections = SessionWorkflows.sectionsOf(record, (id) => this.harness.records.get(id))
      const lifecycle = record.worktreeLifecycle
      const worktreeView = lifecycle === undefined ? undefined : {
        title: lifecycle.phase,
        tone: lifecycle.wait ? 'waiting' as const : 'running' as const,
        actions: [],
        version: lifecycle.version,
        phase: lifecycle.phase,
        outOfDate: lifecycle.outOfDate,
        conflicts: lifecycle.syncConflictSet?.entries.length ?? 0,
        summary: `${lifecycle.phase} v${lifecycle.version}`,
      }
      const base = {
        sessionId: record.sessionId,
        kind: record.kind,
        title: record.title,
        titleParts: { number: null, sessionNumber: null, reference: null, name: record.title },
        tabTitle: record.title,
        directory: record.directory,
        project: { kind: 'adHoc' as const, path: this.harness.owner },
        life: record.life,
        activity: 'idle' as const,
        admits: [],
        ...(record.worktree === undefined ? {} : {
          worktree: {
            worktreePath: record.worktree.worktreePath,
            branch: record.worktree.branch,
            baseCommit: record.worktree.baseCommit,
            kind: record.worktree.kind,
            choices: ['commit' as const, 'keep' as const, 'discard' as const],
            diff: null,
          },
        }),
        ...(record.retiredWorktree === undefined ? {} : {
          retiredWorktree: {
            worktreePath: record.retiredWorktree.worktreePath,
            revisions: record.retiredWorktree.revisions,
          },
        }),
        ...(record.worktreeOutcome === undefined ? {} : { worktreeOutcome: record.worktreeOutcome }),
        ...(worktreeView === undefined ? {} : { worktreeView }),
        ...(workflow === null ? {} : { workflow }),
        ...(sections.length === 0 ? {} : { actions: { sections } }),
      }
      return base as unknown as SessionInfo
    })
    return {
      revision: this.snapshotRevision,
      reconciled: true,
      host: { presence: 'running', status: 'connected' },
      sessions,
      orphans: [],
    } as unknown as SessionsSnapshot
  }

  private buildManager(): VersioningCommitManager {
    const baseVcs = new VcsStatusView()
    const vcsStatus = {
      detect: async (cwd: string, vcs: 'svn' | 'git') => {
        if (this.failNextWcRoot !== null && PathCompare.comparable(cwd) === PathCompare.comparable(this.failNextWcRoot)) {
          this.failNextWcRoot = null
          return null
        }
        return baseVcs.detect(cwd, vcs)
      },
    }
    const reviewsPort = {
      read: () => this.reviews.read(),
      save: (records: Parameters<VersioningReviewStore['save']>[0]) => {
        this.monitor?.recordReviewWrite()
        return this.reviews.save(records)
      },
    }
    const sessionsAdapter = {
      snapshot: () => this.snapshot(),
      finishWorktreeSession: async (sessionId: string, press: Parameters<WtScenarioHarness['actions']['flow']['start']>[1]) => {
        const res = await this.harness.actions.flow.start(sessionId, press)
        await this.harness.actions.settled()
        return res.ok ? { ok: true as const, value: { sessionId, actionId: res.value.actionId } } : res
      },
      workingContext: async (sessionId: string) => {
        const record = this.harness.record(sessionId)
        if (record === null) return { ok: false as const, code: 'unknown-session' as const, detail: `Session ${sessionId} not found` }
        const cwd = record.worktree?.worktreePath ?? (record.directory.mode === 'adHoc' ? record.directory.path : this.harness.owner)
        return {
          ok: true as const,
          value: {
            sessionId,
            cwd,
            agent: null,
            worktree: record.worktree === undefined ? null : {
              kind: record.worktree.kind ?? 'svn',
              worktreePath: record.worktree.worktreePath,
              repositoryRoot: record.worktree.repositoryRoot,
              baseCommit: record.worktree.baseCommit,
            },
          },
        }
      },
      worktreeAt: async (dir: string) => {
        const found = this.harness.records.list().find((rec) =>
          rec.worktree !== undefined && PathCompare.isInside(rec.worktree.worktreePath, dir))
        return found?.worktree === undefined ? null : {
          sessionId: found.sessionId,
          kind: found.worktree.kind ?? 'svn',
          path: found.worktree.worktreePath,
          repositoryRoot: found.worktree.repositoryRoot,
        }
      },
    }
    const workflow = new VersioningWorkflowAccess(sessionsAdapter, this.harness.actions.results)
    const unreachable = async (): Promise<never> => { throw new Error('Tortoise not used in review harness') }
    return new VersioningCommitManager({
      workflow,
      interactions: this.interactions,
      reviews: reviewsPort,
      messages: this.messages,
      ...(this.commitActions === undefined ? {} : { actions: this.commitActions }),
      sessions: sessionsAdapter,
      vcsStatus,
      fileAccess: (_owner, snapshotId, fileId) => this.files.fileAccess(snapshotId, fileId),
      snapshotOf: (_owner, snapshotId) => this.files.workingSnapshot(snapshotId),
      git: new GitCommitManager(new GitInvoker()),
      svn: new SvnCommitManager(this.harness.actions.commands, (scope, _paths, work) => this.harness.actions.commands.lease.within(scope, 'commit', work)),
      tortoise: { open: unreachable },
      now: this.harness.actions.now,
      onChanged: () => {},
    })
  }
}
