import { resolve } from 'node:path'
import { PathCompare } from '../../shared/pathCompare'
import { SvnCommitMessageCheck } from '../../svn/svnCommitMessageCheck'
import { WorktreeWords } from '../view/worktreeWords'
import type { ReviewCandidates } from './reviewCandidates'
import type { FinishDriverDeps } from './finishDriver.types'
import type { WorktreeLifecycle, WorktreePublishRow } from '../worktreeState'
import type { FinishState } from './finishState'
import type { VerifyStep } from './verifyStep'

export class ReviewStep {
  private readonly deps: Pick<FinishDriverDeps, 'now' | 'records' | 'svn' | 'handoffs'>
  private readonly state: Pick<FinishState, 'write' | 'wait'>
  private readonly reviews: Pick<ReviewCandidates, 'create' | 'approve'>
  private readonly verify: Pick<VerifyStep, 'verifyRestored'>

  constructor(deps: ReviewStep['deps'], state: ReviewStep['state'], reviews: ReviewStep['reviews'], verify: ReviewStep['verify']) {
    this.deps = deps
    this.state = state
    this.reviews = reviews
    this.verify = verify
  }

  async run(sessionId: string, state: WorktreeLifecycle): Promise<boolean> {
    if (state.review === undefined) await this.review(sessionId)
    else if (!state.hasWindow && state.wait === undefined)
      await this.state.wait(sessionId, 'waiting-for-review', 'Review the synced changes in Session actions')
    return this.deps.records.get(sessionId)?.worktreeLifecycle?.step !== 'reviewing'
  }

  async review(sessionId: string): Promise<void> {
    const state = this.deps.records.get(sessionId)!.worktreeLifecycle!
    const created = await this.reviews.create(sessionId, state.review?.message ?? state.execution?.commit?.message ?? '', state.review?.source ?? state.execution?.commit?.messageSource ?? 'unknown')
    // Nothing to commit: auto-approve only when not corrective (WS-LND-15, #54) and no agent conflict decision dropped local work (WS-CNF-02, #108).
    if (created.rows.length === 0 && state.corrective !== true && (created.review.droppedDecisions?.length ?? 0) === 0) {
      const { message, source, version } = created.review
      const approved = await this.reviews.approve(sessionId, { selection: [], message, source, acknowledged: [], repositories: undefined, reviewVersion: version })
      if (!approved.ok) throw new Error(approved.detail)
      await this.prepareRoots(sessionId)
      return
    }
    // A preparation that found nothing to publish read no assembly and ran no checks.
    if (state.preparation === undefined) {
      await this.state.write(sessionId, (current) => ({ ...current, phase: 'finishing', step: 'checking', wait: undefined, review: undefined }))
      return
    }
    const unwritten = created.review.repositories?.filter((repository) => SvnCommitMessageCheck.empty(repository.message)) ?? []
    if (unwritten.length > 0) await this.deps.handoffs.messageWanted(sessionId, unwritten)
    if (this.deps.records.get(sessionId)?.worktreeLifecycle?.waitHelper?.repeating === true)
      await this.state.write(sessionId, (current) => current.waitHelper === undefined ? current : {
        ...current, waitHelper: { ...current.waitHelper, repeating: undefined },
      }, false)
    if (!state.hasWindow) await this.state.wait(sessionId, 'waiting-for-review', 'Review the synced changes in Session actions')
  }

  async prepareRoots(sessionId: string): Promise<void> {
    const state = this.deps.records.get(sessionId)!.worktreeLifecycle!
    const root = state.execution!.root
    const review = state.review!
    const read = await this.deps.svn.reviewRoots(root)
    if (!read.ok) throw new Error(read.detail)
    const selection = review.selection.map((path) => resolve(root, path))
    const committedInAction = (path: string): boolean => {
      if (state.publishRows !== undefined)
        return state.publishRows.some((row) => PathCompare.comparable(row.root) === PathCompare.comparable(path) && row.state === 'committed')
      const priorRoots = state.execution?.roots
      if (priorRoots === undefined) return false
      return priorRoots.some((entry, index) => index < state.execution!.rootCursor
        && PathCompare.comparable(entry.path) === PathCompare.comparable(path))
    }
    const roots = read.value.map((candidate) => ({ path: candidate.path, own: candidate.own, pinned: candidate.pinned,
      selection: selection.filter((path) => PathCompare.isInside(candidate.path, path)
        && !read.value.some((other) => other.path !== candidate.path && PathCompare.isInside(candidate.path, other.path) && PathCompare.isInside(other.path, path))) }))
      .filter((candidate) => candidate.selection.length > 0 && !committedInAction(candidate.path))
    const pinnedMount = roots.find((candidate) => candidate.pinned)
    if (pinnedMount !== undefined) {
      const mountRow = read.value.find((row) => row.path === pinnedMount.path)
      const mountName = pinnedMount.own || pinnedMount.path
      const pinRevision = mountRow?.pinRevision
      const paths = mountRow?.changed.map((row) => row.path) ?? []
      await this.state.write(sessionId, (current) => ({
        ...current,
        execution: current.execution === undefined ? undefined : {
          ...current.execution,
          pinnedExternal: {
            mount: mountName,
            ...pinRevision === undefined ? {} : { pinRevision },
            paths,
          },
        },
      }), false)
      await this.state.wait(sessionId, 'pinned-external', WorktreeWords.pinnedExternalReason(mountName, pinRevision))
      return
    }
    if (roots.length === 0 && state.corrective === true) {
      const allBounds = await this.deps.svn.lowerBounds(read.value)
      if (!allBounds.ok) throw new Error(allBounds.detail)
      const restored = await this.verify.verifyRestored(sessionId, read.value, allBounds.value)
      if (!restored.verified) return
      const latest = this.deps.records.get(sessionId)!.worktreeLifecycle!
      const published = latest.execution!.roots?.filter((candidate) =>
        latest.verified?.some((row) => PathCompare.comparable(row.root) === PathCompare.comparable(candidate.path))) ?? []
      await this.state.write(sessionId, (current) => ({ ...current, phase: 'finishing', step: 'disposing', wait: undefined,
        execution: { ...current.execution!, commit: undefined, roots: published, rootCursor: published.length } }))
      return
    }
    const bounds = await this.deps.svn.lowerBounds(read.value.filter((candidate) => roots.some((root) => root.path === candidate.path)))
    if (!bounds.ok) throw new Error(bounds.detail)
    const published = state.execution!.roots?.filter((candidate) => !roots.some((root) => root.path === candidate.path)
      && committedInAction(candidate.path)) ?? []
    const selected = roots.map((candidate) => ({ ...candidate, changed: read.value.find((row) => row.path === candidate.path)!.changed.map((row) => row.path), bounds: bounds.value[candidate.own] }))
    const allRoots = [...published, ...selected]
    const publishRows: WorktreePublishRow[] = allRoots.map((entry) => {
      const prev = state.publishRows?.find((row) => PathCompare.comparable(row.root) === PathCompare.comparable(entry.path))
      const ev = entry.bounds === undefined ? undefined : state.execution?.evidence.find((row) => row.repository === entry.bounds!.repository)
      const repository = entry.bounds?.repository ?? prev?.repository ?? ''
      if (prev?.state === 'committed' || committedInAction(entry.path))
        return {
          root: entry.path,
          repository,
          mount: entry.own,
          state: 'committed',
          revision: prev?.revision ?? ev?.revision,
          ...prev?.warning === undefined ? {} : { warning: prev.warning },
        }
      return { root: entry.path, repository, mount: entry.own, state: 'pending' }
    })
    await this.state.write(sessionId, (current) => ({ ...current, step: roots.length === 0 ? 'disposing' : 'awaiting-idle', publishRows,
      execution: { ...current.execution!, commit: undefined, roots: allRoots, rootCursor: published.length } }))
  }
}
