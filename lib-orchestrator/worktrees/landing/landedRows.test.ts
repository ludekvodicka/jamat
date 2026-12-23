import { describe, expect, it } from 'vitest'

import type { SvnBehindRoot, SvnLandingProof, SvnResult } from '../../svn/svn.types'
import type { SessionRecord } from '../../sessionManager/worktreeSessionRecords'
import type { SessionWorkflowInfo, SvnLabelledRevision } from '../../sessionManager/sessionManagerApi.types'
import { LandedRows, type LandedRowsPort } from './landedRows'

describe('lib-orchestrator/sessionManager/lifecycle/landedRows', () => {
  const ownerConst = 'Q:\\Work\\App'
  const appConst = 'https://svn.test/repos/app'
  const sharedConst = 'https://svn.test/repos/shared'
  const revision = (repository: string, number: number, label: SvnLabelledRevision['label'] = 'receipt'): SvnLabelledRevision =>
    ({ repository, revision: number, label })

  /** Root revisions by path, mount paths of the main copy, and the server distance; every read is logged. */
  function world() {
    const log: string[] = []
    const state = {
      proof: { ok: true, value: { holds: false, reason: 'app/a.ts still at r480 (conflict)' } } as SvnResult<SvnLandingProof>,
      behind: { ok: true, value: [{ own: '', behind: 3 }] } as SvnResult<SvnBehindRoot[]>,
      now: 1_000,
      /** The stamps of the main copy's working copies, one per read; the last one repeats. */
      stamps: [null] as (string | null)[],
      blocker: null as string | null,
      blockerCalls: [] as { main: string; local: string }[],
    }
    const svn: LandedRowsPort = {
      landingProof: async (path, receipts) => { log.push(JSON.stringify({ path, receipts })); return state.proof },
      landingStamp: async () => state.stamps.length > 1 ? state.stamps.shift()! : state.stamps[0],
      behind: async (path) => {
        log.push(`behind ${path}`)
        return state.behind
      },
      leftoverBlocker: async (main, local) => {
        state.blockerCalls.push({ main, local })
        return state.blocker
      },
    }
    return { rows: new LandedRows({ svn, now: () => state.now }), log, state }
  }

  it('closes a proven row by itself only when it leaves the person nothing to read or do', () => {
    const proven = { mainCopy: ownerConst, behind: null, newest: ['r5'], provenAt: 2_000 }
    const outcome = { result: 'committed' as const, revisions: ['r5'], main: 'none' as const, worktree: 'removed' as const, lines: [], at: 1 }
    expect(LandedRows.closesItself(proven, undefined)).toBe(true)
    expect(LandedRows.closesItself(proven, outcome)).toBe(true)
    expect(LandedRows.closesItself({ ...proven, leftover: { path: 'App/.aidocs', removable: false } }, outcome)).toBe(true)

    expect(LandedRows.closesItself({ ...proven, provenAt: undefined }, outcome)).toBe(false)
    expect(LandedRows.closesItself({ ...proven, leftover: { path: 'App/.aidocs', removable: true } }, outcome)).toBe(false)
    expect(LandedRows.closesItself({ ...proven, keptMine: ['a.ts'] }, outcome)).toBe(false)
    expect(LandedRows.closesItself(proven, { ...outcome, keptMine: ['a.ts'] })).toBe(false)
    expect(LandedRows.closesItself(proven, { ...outcome, backup: { directory: 'B', files: [{ path: 'a.ts', after: 'B/a.ts' }] } })).toBe(false)
    expect(LandedRows.closesItself(proven, { ...outcome, backup: { directory: 'B', files: [] } })).toBe(true)
    expect(LandedRows.closesItself({ ...proven, reason: 'app/a.ts still at r4' }, outcome)).toBe(false)
  })

  function retiredRecord(): SessionRecord {
    return {
      sessionId: 's1', kind: 'agent', title: '014 - fix', createdAt: 0, life: 'ended', binding: null, completed: true,
      directory: { mode: 'project', categoryId: 'work', projectPath: ownerConst },
      retiredWorktree: { worktreePath: `${ownerConst}\\.worktrees\\014-fix`, kind: 'svn', revisions: [], removedAt: 5, ownerDir: ownerConst },
    }
  }

  it('turns the tombstone of a committed ending into a landed row that is not completed', () => {
    const landed = LandedRows.retiredOf(retiredRecord(), ownerConst, [revision(appConst, 52), revision(appConst, 51, 'base-proof'), revision(appConst, 52, 'inferred')])

    expect(landed.completed).toBeUndefined()
    expect(landed.retiredWorktree).toMatchObject({ ownerDir: ownerConst, landed: [revision(appConst, 51, 'base-proof'), revision(appConst, 52)] })
    expect(LandedRows.landingOf(landed)).toEqual({ mainCopy: ownerConst, landed: landed.retiredWorktree?.landed })
    expect(LandedRows.landingOf(retiredRecord())).toBeNull()
    expect(() => LandedRows.retiredOf({ ...retiredRecord(), retiredWorktree: undefined }, ownerConst, [])).toThrow(/no removed worktree/)
  })

  it('waits for the newest revision of each repository only', () => {
    expect(LandedRows.newestOf([revision(appConst, 51), revision(sharedConst, 9), revision(appConst, 53, 'inferred'), revision(sharedConst, 8)]))
      .toEqual([revision(appConst, 53, 'inferred'), revision(sharedConst, 9)])
  })

  it('retains every older path obligation and the skipped-node diagnosis until all paths land', async () => {
    const h = world()
    const receipts = [{ ...revision(appConst, 49), paths: ['/trunk/older'] }, { ...revision(appConst, 51), paths: ['/trunk/newer'] }]
    expect(await h.rows.holds(ownerConst, receipts)).toBe(false)
    expect(JSON.parse(h.log[0]).receipts).toEqual(receipts)
    expect(h.rows.infoOf(ownerConst, receipts).reason).toBe('app/a.ts still at r480 (conflict)')
    h.state.proof = { ok: true, value: { holds: true } }
    expect(await h.rows.holds(ownerConst, receipts)).toBe(true)
    expect(h.rows.infoOf(ownerConst, receipts).reason).toBeUndefined()
    expect(await h.rows.holds(ownerConst, [])).toBe(true)
    expect(LandedRows.proofKey(ownerConst, receipts)).not.toBe(LandedRows.proofKey(ownerConst, receipts.slice(1)))
  })

  it('says which local state of the main copy keeps the landing unproven, what the person can do, and forgets it once proven', async () => {
    const h = world()
    const receipts = [revision(appConst, 51)]
    h.state.proof = { ok: true, value: { holds: false, reason: 'docs/gone.txt is locally deleted', local: { path: 'docs/gone.txt', item: 'deleted' } } }
    expect(await h.rows.holds(ownerConst, receipts)).toBe(false)
    expect(h.rows.infoOf(ownerConst, receipts).local).toEqual({ path: 'docs/gone.txt', item: 'deleted',
      summary: 'docs/gone.txt is locally deleted in the main copy, and an update does not change that, so the landing cannot be proven. '
        + 'Revert or commit the local delete in an SVN client. To accept it, choose Accept as landed; the worktree result stays.' })
    h.state.proof = { ok: true, value: { holds: false, reason: 'docs/gone.txt still at r40 (normal)' } }
    expect(await h.rows.holds(ownerConst, receipts)).toBe(false)
    expect(h.rows.infoOf(ownerConst, receipts).local).toBeUndefined()
    h.state.proof = { ok: true, value: { holds: false, reason: 'x', local: { path: 'x', item: 'conflicted' } } }
    await h.rows.holds(ownerConst, receipts)
    h.rows.markStale(ownerConst)
    expect(h.rows.infoOf(ownerConst, receipts).local).toBeUndefined()
  })

  it('puts the local state on the summary of the UPDATE offer only while the offer waits', () => {
    const section = (kind: SessionWorkflowInfo['kind'], open = true): SessionWorkflowInfo =>
      ({ kind, workflowId: kind, title: kind, badge: 'update main copy', summary: 'Update the main copy now or leave this step for later', open, rounds: [], actions: [] })
    const local = { path: 'docs/gone.txt', item: 'deleted' as const, summary: 'docs/gone.txt is locally deleted in the main copy.' }
    const landing = { mainCopy: ownerConst, behind: 0, newest: [], local }
    const sections = [section('update-main', false), section('script'), section('update-main')]
    const offered = LandedRows.offerOf(sections, landing, 'main-update')
    expect(offered.map((entry) => entry.summary))
      .toEqual(['Update the main copy now or leave this step for later', 'Update the main copy now or leave this step for later', local.summary])
    expect(offered[2]?.card).toMatchObject({ state: 'landing-blocked', who: 'you', happened: local.summary })
    expect(offered[0]?.card).toBeUndefined()
    expect(LandedRows.offerOf(sections, landing, 'updating')).toBe(sections)
    expect(LandedRows.offerOf(sections, { ...landing, local: undefined }, 'main-update')).toBe(sections)
    expect(LandedRows.offerOf(sections, undefined, undefined)).toBe(sections)
  })

  it.each([
    ['added', 'is locally added', 'Revert or commit the local add'],
    ['replaced', 'is locally replaced', 'Revert or commit the local replace'],
    ['conflicted', 'is in conflict', 'Resolve the conflict'],
    ['obstructed', 'is obstructed', 'Move what is in its place away'],
    ['unversioned', 'is unversioned', 'Move the unversioned'],
    ['ignored', 'is unversioned and ignored', 'Move the unversioned'],
    ['external', 'is an external definition', 'svn:externals'],
    ['merged', 'is locally merged', 'Revert or commit the local merge'],
  ] as const)('words the local state %s', (item, state, advice) => {
    const summary = LandedRows.localSummaryOf({ path: 'a', item })
    expect(summary).toContain(`a ${state} in the main copy`)
    expect(summary).toContain(advice)
    expect(summary).not.toMatch(/[–—]/)
  })

  it('names the blocking entry for an unversioned or ignored leftover and keeps the update wording when blocker is absent', () => {
    const nested = LandedRows.localSummaryOf({ path: 'App/.aidocs', item: 'unversioned', blocker: 'App/.aidocs/notes.md' })
    expect(nested).toContain('App/.aidocs is unversioned in the main copy and holds App/.aidocs/notes.md, which no backup exclude covers')
    expect(nested).toContain('Jamat checks the landing again by itself')
    expect(nested).not.toContain('then update the main copy')
    expect(nested).not.toMatch(/[–—]/)

    const ignored = LandedRows.localSummaryOf({ path: 'App/.aidocs', item: 'ignored', blocker: 'App/.aidocs/notes.md' })
    expect(ignored).toContain('App/.aidocs is unversioned and ignored in the main copy and holds App/.aidocs/notes.md, which no backup exclude covers')
    expect(ignored).toContain('Jamat checks the landing again by itself')

    const selfBlocker = LandedRows.localSummaryOf({ path: 'App/left.txt', item: 'unversioned', blocker: 'App/left.txt' })
    expect(selfBlocker).toContain('App/left.txt is unversioned in the main copy, and no backup exclude covers it')
    expect(selfBlocker).not.toContain('holds App/left.txt')
    expect(selfBlocker).toContain('Jamat checks the landing again by itself')

    const nonDelete = LandedRows.localSummaryOf({ path: 'App/.aidocs', item: 'unversioned' })
    expect(nonDelete).toContain('App/.aidocs is unversioned in the main copy')
    expect(nonDelete).toContain('Move the unversioned node away, then update the main copy.')
    expect(nonDelete).not.toContain('backup exclude')
  })

  it('proves again only after an svn write moved the stamp of the working copies', async () => {
    const h = world()
    const receipts = [revision(appConst, 51)]
    h.state.stamps = ['s1']
    expect(await h.rows.holds(ownerConst, receipts)).toBe(false)
    expect(await h.rows.holds(ownerConst, receipts)).toBe(false)
    expect(h.log).toHaveLength(1)
    expect(h.rows.infoOf(ownerConst, receipts).reason).toBe('app/a.ts still at r480 (conflict)')
    h.state.proof = { ok: true, value: { holds: true } }
    h.state.stamps = ['s2']
    expect(await h.rows.holds(ownerConst, receipts)).toBe(true)
    expect(await h.rows.holds(ownerConst, receipts)).toBe(true)
    expect(h.log).toHaveLength(2)
    h.rows.markStale(ownerConst)
    expect(await h.rows.holds(ownerConst, receipts)).toBe(true)
    expect(h.log).toHaveLength(3)
  })

  it('re-proves a cached blocked leftover when its blocker changes or clears, without re-proving other local states', async () => {
    const h = world()
    const receipts = [revision(appConst, 51)]
    h.state.stamps = ['s1']
    h.state.blocker = 'App/.aidocs/notes.md'
    h.state.proof = { ok: true, value: { holds: false, reason: 'App/.aidocs still at r0 (unversioned)', local: { path: 'App/.aidocs', item: 'unversioned', blocker: 'App/.aidocs/notes.md' } } }

    expect(await h.rows.holds(ownerConst, receipts)).toBe(false)
    expect(h.log).toHaveLength(1)
    expect(h.state.blockerCalls).toHaveLength(0)

    // Same blocker on disk: cached negative answer is reused with no second landingProof call.
    expect(await h.rows.holds(ownerConst, receipts)).toBe(false)
    expect(h.log).toHaveLength(1)
    expect(h.state.blockerCalls).toEqual([{ main: ownerConst, local: 'App/.aidocs' }])

    // Another entry is now first: re-proves and stores the new blocker and reason.
    h.state.blocker = 'App/.aidocs/other.md'
    h.state.proof = { ok: true, value: { holds: false, reason: 'App/.aidocs still at r0 (unversioned) #2', local: { path: 'App/.aidocs', item: 'unversioned', blocker: 'App/.aidocs/other.md' } } }
    expect(await h.rows.holds(ownerConst, receipts)).toBe(false)
    expect(h.log).toHaveLength(2)
    expect(h.rows.infoOf(ownerConst, receipts)).toMatchObject({
      reason: 'App/.aidocs still at r0 (unversioned) #2',
      local: { path: 'App/.aidocs', item: 'unversioned', blocker: 'App/.aidocs/other.md' },
    })

    // Leftover cleared on disk: re-proves and returns holds: true.
    h.state.blocker = null
    h.state.proof = { ok: true, value: { holds: true } }
    expect(await h.rows.holds(ownerConst, receipts)).toBe(true)
    expect(h.log).toHaveLength(3)
    expect(h.rows.infoOf(ownerConst, receipts).local).toBeUndefined()

    // Other local states (`added`) and non-D unversioned paths (no `blocker`) never call leftoverBlocker.
    const addedReceipts = [revision(appConst, 52)]
    h.state.blockerCalls.length = 0
    h.state.proof = { ok: true, value: { holds: false, reason: 'a', local: { path: 'App/a.ts', item: 'added' } } }
    expect(await h.rows.holds(ownerConst, addedReceipts)).toBe(false)
    expect(await h.rows.holds(ownerConst, addedReceipts)).toBe(false)
    expect(h.state.blockerCalls).toEqual([])
    expect(h.log).toHaveLength(4)

    const nonDeleteReceipts = [revision(appConst, 53)]
    h.state.proof = { ok: true, value: { holds: false, reason: 'b', local: { path: 'App/foo.ts', item: 'unversioned' } } }
    expect(await h.rows.holds(ownerConst, nonDeleteReceipts)).toBe(false)
    expect(await h.rows.holds(ownerConst, nonDeleteReceipts)).toBe(false)
    expect(h.state.blockerCalls).toEqual([])
    expect(h.log).toHaveLength(5)
  })

  it('keeps no answer proven while svn wrote, outside a working copy, or that failed', async () => {
    const h = world()
    const receipts = [revision(appConst, 51)]
    h.state.stamps = ['before', 'after', 'after']
    expect(await h.rows.holds(ownerConst, receipts)).toBe(false)
    expect(await h.rows.holds(ownerConst, receipts)).toBe(false)
    expect(h.log).toHaveLength(2)
    expect(await h.rows.holds(ownerConst, receipts)).toBe(false)
    expect(h.log).toHaveLength(2)

    h.state.stamps = [null]
    h.rows.markStale(ownerConst)
    for (let read = 0; read < 2; read++) await h.rows.holds(ownerConst, receipts)
    expect(h.log).toHaveLength(4)

    h.state.stamps = ['s3']
    h.state.proof = { ok: false, code: 'locked', detail: 'E155004: Working copy locked' }
    for (let read = 0; read < 2; read++) expect(await h.rows.holds(ownerConst, receipts)).toBeNull()
    expect(h.log).toHaveLength(6)
  })

  it('lets callers that ask while a proof runs share it', async () => {
    const receipts = [revision(appConst, 51)]
    const proofs: string[] = []
    let release = () => {}
    const blocked = new Promise<void>((done) => { release = done })
    const rows = new LandedRows({ now: () => 1_000, svn: {
      landingProof: async () => { proofs.push('proof'); await blocked; return { ok: true, value: { holds: false } } },
      landingStamp: async () => null,
      behind: async () => ({ ok: true, value: [] }),
      leftoverBlocker: async () => null,
    } })
    const asks = [rows.holds(ownerConst, receipts), rows.holds(ownerConst, receipts)]
    release()
    expect(await Promise.all(asks)).toEqual([false, false])
    expect(proofs).toHaveLength(1)
    expect(await rows.holds(ownerConst, receipts)).toBe(false)
    expect(proofs).toHaveLength(2)
  })

  it('answers unknown while per-path evidence cannot be read', async () => {
    const h = world()
    h.state.proof = { ok: false, code: 'svn-failed', detail: 'offline' }
    expect(await h.rows.holds(ownerConst, [revision(appConst, 51)])).toBeNull()
  })

  it('asks the poll for the local check at most every 10 s per main copy, and at once after an ending moved it', () => {
    const it_ = world()
    expect(it_.rows.claimHolds(ownerConst)).toBe(true)
    expect(it_.rows.claimHolds(ownerConst.toLowerCase())).toBe(false)
    it_.state.now += LandedRows.holdsRefreshMillisecondsConst
    expect(it_.rows.claimHolds(ownerConst)).toBe(true)
    it_.rows.markStale(ownerConst)
    expect(it_.rows.claimHolds(ownerConst)).toBe(true)
  })

  it('reads how far behind HEAD a main copy is once, again after an ending, and retries only a refused read', async () => {
    const it_ = world()
    const landed = [revision(appConst, 52), revision(appConst, 51)]
    expect(it_.rows.infoOf(ownerConst, landed)).toEqual({ mainCopy: ownerConst, behind: null, newest: [`${appConst}:r52`] })
    expect(it_.rows.behindDue(ownerConst)).toBe(true)
    expect(await it_.rows.refreshBehind(ownerConst)).toBe(true)
    expect(it_.rows.infoOf(ownerConst, landed).behind).toBe(3)
    expect(it_.rows.behindDue(ownerConst)).toBe(false)
    it_.state.now += 10 * LandedRows.behindRefreshMillisecondsConst
    expect(it_.rows.behindDue(ownerConst)).toBe(false)

    it_.rows.markStale(ownerConst)
    expect(it_.rows.behindDue(ownerConst)).toBe(true)
    it_.state.behind = { ok: false, code: 'svn-failed', detail: 'E170013: Unable to connect' }
    expect(await it_.rows.refreshBehind(ownerConst)).toBe(true)
    expect(it_.rows.infoOf(ownerConst, landed).behind).toBeNull()
    expect(it_.rows.behindDue(ownerConst)).toBe(false)
    it_.state.now += LandedRows.behindRefreshMillisecondsConst
    expect(it_.rows.behindDue(ownerConst)).toBe(true)

    it_.rows.retain([])
    expect(it_.rows.behindDue(ownerConst)).toBe(true)
  })

  it('counts the external working copies of a main copy too, and names each root that is behind', async () => {
    const it_ = world()
    const landed = [revision(sharedConst, 4)]
    it_.state.behind = { ok: true, value: [{ own: '', behind: 0 }, { own: 'lib/ea', behind: 1 }, { own: 'lib/eb', behind: 2 }] }
    expect(await it_.rows.refreshBehind(ownerConst)).toBe(true)
    expect(it_.rows.infoOf(ownerConst, landed)).toEqual({ mainCopy: ownerConst, behind: 3, newest: [`${sharedConst}:r4`],
      behindRoots: [{ root: 'lib/ea', behind: 1 }, { root: 'lib/eb', behind: 2 }] })

    it_.state.behind = { ok: true, value: [{ own: '', behind: 0 }, { own: 'lib/ea', behind: 2 }, { own: 'lib/eb', behind: 1 }] }
    expect(await it_.rows.refreshBehind(ownerConst)).toBe(true)
    it_.state.behind = { ok: true, value: [{ own: '', behind: 2 }, { own: 'lib/ea', behind: 0 }] }
    expect(await it_.rows.refreshBehind(ownerConst)).toBe(true)
    expect(it_.rows.infoOf(ownerConst, landed).behindRoots).toEqual([{ root: '.', behind: 2 }])
    it_.state.behind = { ok: true, value: [{ own: '', behind: 0 }, { own: 'lib/ea', behind: 0 }] }
    expect(await it_.rows.refreshBehind(ownerConst)).toBe(true)
    expect(it_.rows.infoOf(ownerConst, landed)).toEqual({ mainCopy: ownerConst, behind: 0, newest: [`${sharedConst}:r4`] })
  })

  it('surfaces sparse, pin, keptMine, and leftover details and builds an idle landing-blocked card naming Accept as landed', async () => {
    const h = world()
    const receipts = [revision(appConst, 51)]
    h.state.proof = {
      ok: true,
      value: {
        holds: false,
        reason: 'dir/x.txt is missing under a sparse main-copy directory (dir)',
        sparse: 'dir/x.txt',
      },
    }
    expect(await h.rows.holds(ownerConst, receipts)).toBe(false)
    const sparseInfo = h.rows.infoOf(ownerConst, receipts)
    expect(sparseInfo.sparse).toBe('dir/x.txt')
    const sparseOffered = LandedRows.offerOf([], sparseInfo, undefined)
    expect(sparseOffered).toHaveLength(1)
    expect(sparseOffered[0]?.card).toMatchObject({
      state: 'landing-blocked',
      who: 'you',
      primary: { id: 'open-in-vscode', label: 'Open in VS Code' },
      alternatives: [{ id: 'accept-landed', label: 'Accept as landed' }],
    })

    h.state.proof = {
      ok: true,
      value: {
        holds: false,
        reason: 'front is pinned at r1 in the main copy (published r2)',
        pin: { mount: 'front', pinned: 1, published: 2 },
      },
    }
    expect(await h.rows.holds(ownerConst, receipts)).toBe(false)
    const pinInfo = h.rows.infoOf(ownerConst, receipts)
    expect(pinInfo.pin).toEqual({ mount: 'front', pinned: 1, published: 2 })
    const pinOffered = LandedRows.offerOf([], pinInfo, undefined)
    expect(pinOffered[0]?.card?.happened).toContain('front is pinned at r1')
    expect(pinOffered[0]?.card?.alternatives).toContainEqual(expect.objectContaining({ id: 'accept-landed', label: 'Accept as landed' }))

    h.state.proof = {
      ok: true,
      value: { holds: true, keptMine: ['a.txt'], leftover: { path: 'X', removable: true } },
    }
    expect(await h.rows.holds(ownerConst, receipts)).toBe(true)
    const keptInfo = h.rows.infoOf(ownerConst, receipts)
    expect(keptInfo.keptMine).toEqual(['a.txt'])
    expect(keptInfo.leftover).toEqual({ path: 'X', removable: true })
  })
})
