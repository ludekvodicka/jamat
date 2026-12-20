import { posix, resolve } from 'node:path'
import { PathPresence } from '../../shared/pathPresence'
import { PathCompare } from '../../shared/pathCompare'
import type { SvnBounds } from '../../svn/svn.types'
import type { SvnWorktreeManager } from '../../svn/svnWorktreeManager'
import type { SessionRecordsStore } from '../../sessionManager/worktreeSessionRecords'
import type { SvnLabelledRevision } from '../worktreeContracts'
import { WorktreePublication } from '../worktreePublication'
import type { WorktreeReviewSnapshot } from '../worktreeState'
import { SvnRevisionLabels } from './svnRevisionLabels'
import { WaitHelperLink } from './waitHelperLink'

type PublicationRows = Extract<Awaited<ReturnType<SvnWorktreeManager['publicationRows']>>, { ok: true }>['value']

export class VerifyStep {
  private readonly records: SessionRecordsStore
  private readonly svn: Pick<SvnWorktreeManager, 'advancePublished' | 'commitHashes' | 'publicationHashes' | 'publicationRows'>
  private readonly now: () => number

  constructor(records: SessionRecordsStore, svn: VerifyStep['svn'], now: () => number = () => Date.now()) {
    this.records = records
    this.svn = svn
    this.now = now
  }

  /**
   * A commit whose client died before it recorded the result leaves its nodes at the old BASE, the
   * published bytes standing as local changes (UA1-J09-2). Each node whose bytes and properties equal
   * the review and the published revision both takes that revision, as the finished commit would have
   * given it; any other node stays as it is, for `run` to name. Returns the rows it read when it
   * advanced no node, or null after `advancePublished`, which makes them stale (D2).
   */
  async advance(root: string, revision: number, review: WorktreeReviewSnapshot): Promise<PublicationRows | null> {
    const rows = await this.svn.publicationRows(root, review.selection, revision)
    if (!rows.ok) throw new Error(rows.detail)
    const itemsByPath = new Map(rows.value.items.map((row) => [row.path, row]))
    const changedPaths = new Set(rows.value.changed.map((row) => row.path))
    const deletedPaths = new Set(rows.value.changed.filter((row) => row.action === 'D').map((row) => row.path))
    const deletionSet = new Set(review.deletions ?? [])
    const behind = review.selection.filter((path) => {
      const status = itemsByPath.get(path)
      if (status === undefined || status.base >= revision || !changedPaths.has(path)) return false
      return !deletionSet.has(path) || status.item === 'deleted'
    })
    if (behind.length === 0) return rows.value
    const kept = behind.filter((path) => !deletionSet.has(path))
    const local = await this.svn.commitHashes(root, kept, 'node')
    if (!local.ok) throw new Error(local.detail)
    const published = await this.svn.publicationHashes(root, kept, revision)
    if (!published.ok) throw new Error(published.detail)
    const same = behind.filter((path) => deletionSet.has(path)
      ? deletedPaths.has(path)
      : local.value[path] === review.hashes[path] && published.value[path] === review.hashes[path])
    if (same.length === 0) return rows.value
    const advanced = await this.svn.advancePublished(root, same, revision)
    if (!advanced.ok) throw new Error(advanced.detail)
    return null
  }

  async run(sessionId: string, root: string, revision: number, review: WorktreeReviewSnapshot,
    next: 'verifying' | 'disposing', read: PublicationRows | null = null): Promise<{ verified: boolean; differences: string[] }> {
    let data = read
    if (data === null) {
      const rows = await this.svn.publicationRows(root, review.selection, revision)
      if (!rows.ok) throw new Error(rows.detail)
      data = rows.value
    }
    const differences: string[] = []
    const existing: string[] = []
    const retainedDeletions: string[] = []
    const missing = await PathPresence.missing(root, review.selection)
    const changedByPath = new Map(data.changed.map((row) => [row.path, row]))
    const itemsByPath = new Map(data.items.map((row) => [row.path, row]))
    const deletionSet = new Set(review.deletions ?? [])
    for (const path of review.selection) {
      const absolute = resolve(root, path)
      if (!PathCompare.isInside(root, absolute)) throw new Error(`Verification path leaves the worktree: ${path}`)
      const absent = missing.has(path)
      const changed = changedByPath.get(path)
      const status = itemsByPath.get(path)
      if (deletionSet.has(path)) {
        if (!VerifyStep.deletedIn(data.changed, path) || status !== undefined && !['none', 'unversioned', 'ignored'].includes(status.item)) differences.push(path)
        if (!absent) retainedDeletions.push(path)
        continue
      }
      if (absent || changed === undefined || status?.item !== 'normal' || status.props !== 'none' && status.props !== 'normal'
        || status.base !== revision || status.changed !== revision) differences.push(path)
      if (!absent) existing.push(path)
    }
    const hashes = await this.svn.commitHashes(root, existing, 'node')
    if (!hashes.ok) throw new Error(hashes.detail)
    differences.push(...existing.filter((path) => hashes.value[path] !== review.hashes[path]))
    const leftovers = await this.svn.commitHashes(root, retainedDeletions, 'node')
    if (!leftovers.ok) throw new Error(leftovers.detail)
    differences.push(...retainedDeletions.filter((path) => leftovers.value[path] !== review.hashes[path]))
    const published = await this.svn.publicationHashes(root, existing, revision)
    if (!published.ok) throw new Error(published.detail)
    differences.push(...existing.filter((path) => published.value[path] !== review.hashes[path]))
    const unique = [...new Set(differences)]
    const uniqueSet = new Set(unique)
    if (!await this.records.update(sessionId, (record) => {
      const state = record.worktreeLifecycle
      if (state === undefined) return null
      const bounds = state.execution?.roots?.find((candidate) => PathCompare.comparable(candidate.path) === PathCompare.comparable(root))?.bounds
      const updated = { ...state, version: state.version + 1, differences: unique,
        phase: unique.length === 0 ? 'finishing' as const : 'waiting' as const, step: unique.length === 0 ? next : 'verifying' as const,
        wait: unique.length === 0 ? undefined : { kind: 'published-with-differences' as const, at: this.now(), reason: `Published r${revision} with differences: ${unique.join(', ')}` },
        verified: [...(state.verified ?? []).filter((row) => row.root !== root || row.revision !== revision || row.repository !== bounds?.repository || row.base !== bounds?.base),
          { root, revision, ...bounds === undefined ? {} : { repository: bounds.repository, base: bounds.base },
            paths: review.selection.filter((path) => !uniqueSet.has(path)), at: this.now() }] }
      return { ...record, worktreeLifecycle: WaitHelperLink.relinkLifecycle(state, updated, (id) => WaitHelperLink.isLive(this.records, id)) }
    })) throw new Error('Publication verification could not be saved')
    return { verified: unique.length === 0, differences: unique }
  }

  /**
   * Verifies every unverified published receipt path against the current worktree bytes after an
   * empty corrective review (WS-LND-15, #54). Never infers verification from clean status alone:
   * reads repository log/status rows and compares local node hashes against the published revision.
   */
  async verifyRestored(sessionId: string, roots: readonly { path: string; own: string }[], bounds: SvnBounds): Promise<{ verified: boolean; differences: string[] }> {
    const state = this.records.get(sessionId)?.worktreeLifecycle
    if (state === undefined) throw new Error('The Finish lifecycle is unavailable')
    const retained = WorktreePublication.retain(state)
    const publication = retained.publication
    if (publication === undefined || publication.revisions.length === 0) return { verified: true, differences: [] }

    const differences: string[] = []
    const passedByProof = new Map<string, { root: string; revision: number; repository: string; base: string; paths: Set<string> }>()
    const passedByRevision = new Map<string, { revision: SvnLabelledRevision; paths: Set<string> }>()

    for (const revision of publication.revisions) {
      if (revision.paths === undefined || revision.paths.length === 0) continue
      const unverified = revision.paths.filter((repoPath) => !publication.verified.some((proof) =>
        proof.repository === revision.repository && proof.revision >= revision.revision && proof.paths?.includes(repoPath)))
      if (unverified.length === 0) continue

      const grouped = new Map<string, { root: { path: string; own: string }; bound: SvnBounds[string]; items: { repoPath: string; relPath: string }[] }>()
      for (const repoPath of unverified) {
        const matched = VerifyStep.matchRoot(roots, bounds, revision.repository, repoPath)
        if (matched === null) { differences.push(repoPath); continue }
        const key = PathCompare.comparable(matched.root.path)
        const bucket = grouped.get(key)
        if (bucket === undefined) grouped.set(key, { root: matched.root, bound: matched.bound, items: [{ repoPath, relPath: matched.relPath }] })
        else bucket.items.push({ repoPath, relPath: matched.relPath })
      }

      for (const { root, bound, items } of grouped.values()) {
        const relPaths = items.map((item) => item.relPath)
        const rows = await this.svn.publicationRows(root.path, relPaths, revision.revision)
        if (!rows.ok) throw new Error(rows.detail)
        const missing = await PathPresence.missing(root.path, relPaths)
        const existing: string[] = []
        const failed = new Set<string>()
        for (const { relPath } of items) {
          const absolute = resolve(root.path, relPath)
          if (!PathCompare.isInside(root.path, absolute)) throw new Error(`Verification path leaves the worktree: ${relPath}`)
          const absent = missing.has(relPath)
          const status = rows.value.items.find((row) => row.path === relPath)
          if (VerifyStep.deletedIn(rows.value.changed, relPath)) {
            if (!absent || status !== undefined && !['none', 'unversioned', 'ignored'].includes(status.item)) failed.add(relPath)
            continue
          }
          const changed = rows.value.changed.find((row) => row.path === relPath)
          if (absent || changed === undefined || status?.item !== 'normal'
            || status.props !== 'none' && status.props !== 'normal'
            || status.base < revision.revision || status.changed < revision.revision) failed.add(relPath)
          if (!absent) existing.push(relPath)
        }
        if (existing.length > 0) {
          const local = await this.svn.commitHashes(root.path, existing, 'node')
          if (!local.ok) throw new Error(local.detail)
          const published = await this.svn.publicationHashes(root.path, existing, revision.revision)
          if (!published.ok) throw new Error(published.detail)
          for (const relPath of existing)
            if (local.value[relPath] === undefined || local.value[relPath] !== published.value[relPath]) failed.add(relPath)
        }
        for (const { repoPath, relPath } of items) {
          if (failed.has(relPath)) { differences.push(relPath); continue }
          const proofKey = JSON.stringify([PathCompare.comparable(root.path), bound.repository, bound.base, revision.revision])
          const proof = passedByProof.get(proofKey)
          if (proof === undefined) passedByProof.set(proofKey, { root: root.path, revision: revision.revision, repository: bound.repository, base: bound.base, paths: new Set([relPath]) })
          else proof.paths.add(relPath)
          const revKey = `${revision.repository}\t${revision.revision}`
          const entry = passedByRevision.get(revKey)
          if (entry === undefined) passedByRevision.set(revKey, { revision, paths: new Set([repoPath]) })
          else entry.paths.add(repoPath)
        }
      }
    }

    const unique = [...new Set(differences)]
    const at = this.now()
    if (!await this.records.update(sessionId, (record) => {
      const current = record.worktreeLifecycle
      if (current === undefined) return null
      const latestRetained = WorktreePublication.retain(current)
      const existingProofs = [...latestRetained.publication?.proofs ?? current.verified ?? []]
      for (const gained of passedByProof.values()) {
        const idx = existingProofs.findIndex((row) => PathCompare.comparable(row.root) === PathCompare.comparable(gained.root)
          && row.revision === gained.revision && row.repository === gained.repository && row.base === gained.base)
        if (idx >= 0)
          existingProofs[idx] = { ...existingProofs[idx], paths: [...new Set([...existingProofs[idx].paths, ...gained.paths])].sort(), at }
        else
          existingProofs.push({ root: gained.root, revision: gained.revision, repository: gained.repository, base: gained.base, paths: [...gained.paths].sort(), at })
      }
      const gainedVerified = [...passedByRevision.values()].map(({ revision, paths }) => ({ ...revision, paths: [...paths].sort() }))
      const mergedVerified = SvnRevisionLabels.merged(latestRetained.publication?.verified ?? [], gainedVerified)
      const nextPublication = latestRetained.publication === undefined ? undefined : {
        ...latestRetained.publication,
        proofs: existingProofs,
        verified: mergedVerified,
      }
      const updated = {
        ...current,
        version: current.version + 1,
        differences: unique,
        verified: existingProofs,
        ...(nextPublication === undefined ? {} : { publication: nextPublication }),
        ...(unique.length === 0 ? {} : {
          phase: 'waiting' as const,
          step: 'verifying' as const,
          wait: { kind: 'published-with-differences' as const, at, reason: `Published revision still has differences: ${unique.join(', ')}` },
        }),
      }
      return { ...record, worktreeLifecycle: WaitHelperLink.relinkLifecycle(current, updated, (id) => WaitHelperLink.isLive(this.records, id)) }
    })) throw new Error('Restored publication verification could not be saved')
    return { verified: unique.length === 0, differences: unique }
  }

  private static matchRoot(roots: readonly { path: string; own: string }[], bounds: SvnBounds, repository: string, repoPath: string):
    { root: { path: string; own: string }; bound: SvnBounds[string]; relPath: string } | null {
    let best: { root: { path: string; own: string }; bound: SvnBounds[string]; relPath: string; baseLength: number } | null = null
    for (const root of roots) {
      const bound = bounds[root.own]
      if (bound === undefined || bound.repository !== repository) continue
      const normalizedBase = bound.base === '' ? '' : posix.normalize(bound.base).replace(/\/+$/, '')
      const normalizedPath = posix.normalize(repoPath).replace(/\/+$/, '') || '/'
      let relPath: string | null = null
      if (normalizedBase === '' || normalizedBase === '/') relPath = normalizedPath.replace(/^\/+/, '') || '.'
      else if (normalizedPath === normalizedBase) relPath = '.'
      else if (normalizedPath.startsWith(`${normalizedBase}/`)) relPath = normalizedPath.slice(normalizedBase.length + 1)
      if (relPath === null) continue
      if (best === null || normalizedBase.length > best.baseLength)
        best = { root, bound, relPath, baseLength: normalizedBase.length }
    }
    return best === null ? null : { root: best.root, bound: best.bound, relPath: best.relPath }
  }

  // `svn log -v` collapses deleted children (such as an `svn move` source) under their deleted parent directory.
  private static deletedIn(changed: readonly { path: string; action: string }[], path: string): boolean {
    return changed.some((row) => row.action === 'D' && (row.path === path || row.path === '.' || path.startsWith(`${row.path}/`)))
  }
}
