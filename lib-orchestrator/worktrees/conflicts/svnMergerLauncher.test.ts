import { describe, expect, it } from 'vitest'

import { join, resolve } from 'node:path'

import type { SvnActionConflictEntry, SvnActionConflictSet } from '../../sessionManager/worktreeSessionRecords'
import { SvnMergerLauncher } from './svnMergerLauncher'
import type { WorktreeLifecycle } from '../worktreeState'

/** The testbed `diverged` scenario after Jamat's keep-both, as the person gets it. */
const engines: SvnActionConflictEntry = {
  path: '.aidocs/engines', kind: 'tree', shape: 'obstructed-dir', state: 'settled', options: ['keep-both', 'take-incoming', 'keep-mine'],
  rule: 'keep-both', by: 'jamat', settledWith: 'keep-both', saved: 'R:/results/a1/saved/.aidocs/engines',
  facts: { reason: 'unversioned', action: 'added', localKind: 'dir', incomingKind: 'dir', incomingRevision: 2,
    files: { local: 1, incoming: 1, same: 1, differing: 1 } },
}
const brief: SvnActionConflictEntry = {
  path: '.aidocs/engines/t1/brief.md', kind: 'diverged', shape: 'diverged', state: 'person', options: ['merged', 'take-incoming', 'keep-mine'],
  facts: { incomingRevision: 2 }, saved: 'R:/results/a1/saved/.aidocs/engines/t1/brief.md',
}
const catalog: SvnActionConflictEntry = {
  path: 'src/catalog.ts', kind: 'text', shape: 'text-overlap', state: 'person', options: ['merged', 'take-incoming', 'keep-mine'],
  facts: { incomingRevision: 2 },
}
const unsafe: SvnActionConflictEntry = {
  path: 'docs/přehled.md', kind: 'text', shape: 'name-unsafe', state: 'person', options: [], facts: { incomingRevision: 2, unsafe: true },
}
const set = (entries: SvnActionConflictEntry[]): SvnActionConflictSet => ({ readAt: 5, baseRevision: 1, revision: 2, entries, more: 0, waited: true })

describe('lib-orchestrator/sessionManager/lifecycle/svnMergerLauncher', () => {
  it('counts only fresh idle worker time but bounds the merger by wall time without settlement', () => {
    let state: WorktreeLifecycle = { version: 0, actionId: 'a', phase: 'finishing', step: 'worker-resolving', outOfDate: 0, journal: [],
      facts: { worker: { liveness: 'alive', resumeFailures: 0 } }, syncConflictSet: set([brief, catalog]) }
    state.conflictProgress = SvnMergerLauncher.fallback(state, false, 0).progress
    let next = SvnMergerLauncher.fallback(state, false, 20 * 60_000)
    expect(next.action).toBe('wait')
    expect(next.progress.milliseconds).toBe(0)
    state = { ...state, conflictProgress: next.progress, wait: { kind: 'worker-lost', at: 0, reason: 'lost' } }
    next = SvnMergerLauncher.fallback(state, false, 20 * 60_000)
    expect(next.action).toBe('merger')
    state.conflictProgress = next.progress
    next = SvnMergerLauncher.fallback(state, false, 40 * 60_000)
    expect(next.action).toBe('limit')
    expect(next.limit).toEqual({ role: 'merger', startedAt: 20 * 60_000, reachedAt: 40 * 60_000 })
    // Once reachedAt is persisted, fallback does not re-trigger until Keep waiting extends keptUntil.
    state = { ...state, execution: { root: 'r', startedAt: 0, checks: [], checkCursor: 0, rootCursor: 0, evidence: [], requestedBy: 'window', limit: next.limit } }
    expect(SvnMergerLauncher.fallback(state, false, 45 * 60_000).action).toBe('wait')
    state = { ...state, execution: { ...state.execution!, limit: { role: 'merger', startedAt: 20 * 60_000, keptUntil: 60 * 60_000 } } }
    expect(SvnMergerLauncher.fallback(state, false, 59 * 60_000).action).toBe('wait')
    expect(SvnMergerLauncher.fallback(state, false, 60 * 60_000)).toMatchObject({ action: 'limit', limit: { role: 'merger', reachedAt: 60 * 60_000 } })
    state.syncConflictSet = { ...set([{ ...brief, state: 'settled' }, catalog]), readAt: 6 }
    expect(SvnMergerLauncher.fallback(state, false, 40 * 60_000)).toMatchObject({ action: 'wait', progress: { owner: 'merger', milliseconds: 0 } })
  })

  it('starts the merger after twenty accumulated fresh idle minutes', () => {
    const state: WorktreeLifecycle = { version: 0, actionId: 'a', phase: 'finishing', step: 'worker-resolving', outOfDate: 0, journal: [],
      facts: { worker: { liveness: 'alive', resumeFailures: 0 } }, syncConflictSet: set([brief]) }
    for (let at = 0; at < 20 * 60_000; at += 5000) {
      const next = SvnMergerLauncher.fallback(state, true, at, at === 0 ? undefined : at - 5000)
      expect(next.action).toBe('wait')
      state.conflictProgress = next.progress
    }
    expect(SvnMergerLauncher.fallback(state, true, 20 * 60_000, 20 * 60_000 - 5000).action).toBe('merger')
  })

  // A hidden window looks every 15 s; the 10 s bound never let its worker time reach the merger.
  it('reaches the merger with looks 15 s apart and writes the progress only when it changes', () => {
    const state: WorktreeLifecycle = { version: 0, actionId: 'a', phase: 'finishing', step: 'worker-resolving', outOfDate: 0, journal: [],
      facts: { worker: { liveness: 'alive', resumeFailures: 0 } }, syncConflictSet: set([brief]) }
    let writes = 0
    for (let at = 0; at < 20 * 60_000; at += 15_000) {
      const next = SvnMergerLauncher.fallback(state, true, at, at === 0 ? undefined : at - 15_000)
      expect(next.action).toBe('wait')
      if (next.changed) { writes++; state.conflictProgress = next.progress }
    }
    expect(writes).toBe(1)
    expect(SvnMergerLauncher.fallback(state, true, 20 * 60_000, 20 * 60_000 - 15_000).action).toBe('merger')
  })

  it('does not rewrite conflict progress while a busy worker stays non-idle, and starts the merger at once when workerLost is true (D6)', () => {
    const state: WorktreeLifecycle = { version: 0, actionId: 'a', phase: 'finishing', step: 'worker-resolving', outOfDate: 0, journal: [],
      facts: { worker: { liveness: 'alive', resumeFailures: 0 } }, syncConflictSet: set([brief]) }
    const first = SvnMergerLauncher.fallback(state, false, 1_000)
    expect(first.changed).toBe(true)
    expect(first.action).toBe('wait')
    state.conflictProgress = first.progress
    for (let at = 3_000; at <= 60_000; at += 2_000) {
      const next = SvnMergerLauncher.fallback(state, false, at, at - 2_000)
      expect(next.action).toBe('wait')
      expect(next.changed).toBe(false)
    }
    const lost = SvnMergerLauncher.fallback(state, false, 62_000, 60_000, true)
    expect(lost).toMatchObject({ action: 'merger', changed: true, progress: { owner: 'merger', milliseconds: 0 } })
  })

  it('keeps the worker time across a busy spell and starts a new stretch after a gap or a new client process', () => {
    const state: WorktreeLifecycle = { version: 0, actionId: 'a', phase: 'finishing', step: 'worker-resolving', outOfDate: 0, journal: [],
      facts: { worker: { liveness: 'alive', resumeFailures: 0 } }, syncConflictSet: set([brief]) }
    const look = (idle: boolean, at: number, last?: number) => {
      const next = SvnMergerLauncher.fallback(state, idle, at, last)
      if (next.changed) state.conflictProgress = next.progress
      return next
    }
    look(true, 0)
    look(false, 10 * 60_000, 10 * 60_000 - 15_000)
    expect(state.conflictProgress).toMatchObject({ milliseconds: 10 * 60_000, idle: false })
    look(true, 11 * 60_000, 11 * 60_000 - 15_000)
    // A client restart: no last look, so neither the downtime nor the unproven stretch before it counts.
    expect(look(true, 60 * 60_000).action).toBe('wait')
    expect(state.conflictProgress).toMatchObject({ milliseconds: 10 * 60_000, observedAt: 60 * 60_000 })
    expect(look(true, 69 * 60_000, 69 * 60_000 - 15_000).action).toBe('wait')
    expect(look(true, 70 * 60_000, 70 * 60_000 - 15_000).action).toBe('merger')
  })

  it('keeps a live merger as the owner when a settlement adds a path', () => {
    const state: WorktreeLifecycle = { version: 0, actionId: 'a', phase: 'finishing', step: 'worker-resolving', outOfDate: 0, journal: [],
      facts: { worker: { liveness: 'alive', resumeFailures: 0 } }, syncConflictSet: set([catalog]),
      execution: { root: 'R:/w', checks: [], checkCursor: 0, rootCursor: 0, evidence: [], requestedBy: 'window', startedAt: 0,
        runId: 'm', merger: { runId: 'm', setAt: 5, startedAt: 0 } } }
    state.conflictProgress = { generation: 'old', owner: 'merger', settled: 0, observedAt: 0, idle: false, milliseconds: 0 }
    state.syncConflictSet = set([catalog, brief])
    expect(SvnMergerLauncher.fallback(state, true, 60_000)).toMatchObject({ action: 'wait', progress: { owner: 'merger' } })
  })

  it('stops a live merger with no agent path left, and one that never confirmed its start within five minutes', () => {
    const agent: SvnActionConflictEntry = { ...catalog, state: 'agent' }
    expect(SvnMergerLauncher.supervise(set([{ ...catalog, state: 'settled' }]), { startedAt: 0 }, true, 1)).toBe('spent')
    expect(SvnMergerLauncher.supervise(set([catalog]), { startedAt: 0 }, true, 1)).toBe('spent')
    expect(SvnMergerLauncher.supervise(set([agent]), { startedAt: 0 }, false, 5 * 60_000 - 1)).toBeNull()
    expect(SvnMergerLauncher.supervise(set([agent]), { startedAt: 0 }, false, 5 * 60_000)).toBe('unstarted')
    expect(SvnMergerLauncher.supervise(set([agent]), { startedAt: 0 }, true, 60 * 60_000)).toBeNull()
  })

  it('resets the timer and merger owner for a new action or conflict generation', () => {
    const state: WorktreeLifecycle = { version: 0, actionId: 'a', phase: 'finishing', step: 'worker-resolving', outOfDate: 0, journal: [],
      facts: { worker: { liveness: 'alive', resumeFailures: 0 } }, syncConflictSet: set([brief]),
      wait: { kind: 'worker-lost', at: 0, reason: 'lost' } }
    state.conflictProgress = SvnMergerLauncher.fallback(state, true, 0).progress
    state.wait = undefined
    expect(SvnMergerLauncher.fallback({ ...state, actionId: 'b' }, true, 20 * 60_000)).toMatchObject({ action: 'wait', progress: { owner: 'worker', milliseconds: 0 } })
    expect(SvnMergerLauncher.fallback({ ...state, syncConflictSet: { ...state.syncConflictSet!, revision: 3 } }, true, 20 * 60_000))
      .toMatchObject({ action: 'wait', progress: { owner: 'worker', milliseconds: 0 } })
  })
  it('names both copies of a diverged file and the exact conflict_decide per path, with what Jamat did and saved (U19)', () => {
    const text = SvnMergerLauncher.briefOf({
      title: '014 - trail', root: 'Q:/work/.worktrees/014', set: set([engines, brief, catalog]),
      log: [{ revision: 2, author: 'ana', message: 'Add the t1 trail\nwith its brief' }],
    })
    expect(text).toContain('`.aidocs/engines` (tree): Your session added this folder with 1 file; r2 added it with 1 file. 1 file with the same name differs. '
      + "Jamat's rule settled with keep both; what it replaced or moved aside is saved at `R:/results/a1/saved/.aidocs/engines`.")
    expect(text).toContain('Left: brief.md exists on both sides: r2\'s in the working copy, yours at `R:/results/a1/saved/.aidocs/engines/t1/brief.md`. '
      + 'Merge yours into the working-copy file, then settle it as merged.')
    expect(text).toContain('  conflict_decide {"path":".aidocs/engines/t1/brief.md","option":"merged","reason":"<why>"}')
    expect(text).toContain('  conflict_decide {"path":"src/catalog.ts","option":"merged","reason":"<why>"}')
    expect(text).toContain('  conflict_decide {"path":"src/catalog.ts","option":"take-incoming","reason":"<why>"}')
    // Every admitted option is the merger's, Keep mine too (2026-12-04).
    expect(text).toContain('  conflict_decide {"path":"src/catalog.ts","option":"keep-mine","reason":"<why>"}')
    expect(text).toContain('  > Add the t1 trail')
    expect(text).toContain('- r2 by ana:')
    expect(text).toContain('You cannot run commands')
    expect(text).not.toContain('resolve-conflict')
  })

  it('lists a name svn cannot take for the person, with the fix outside Jamat and no call', () => {
    const text = SvnMergerLauncher.briefOf({ title: 't', root: 'Q:/w', set: set([catalog, unsafe]), log: [] })
    expect(text).toContain('## Left for the person')
    expect(text).toMatch(/- `docs\/přehled\.md` \(text\): svn cannot take this name .* It is fixed outside Jamat, in an SVN client; no call settles it here\./)
    expect(text).not.toContain('"path":"docs/přehled.md"')
    expect(SvnMergerLauncher.forAgent(unsafe)).toBe(false)
    expect(SvnMergerLauncher.forAgent(catalog)).toBe(true)
    expect(SvnMergerLauncher.forAgent({ ...catalog, state: 'settled' })).toBe(false)
  })

  it('writes a path with a space or a quote as JSON, which no shell reads', () => {
    expect(SvnMergerLauncher.decideOf('src/a b.ts', 'merged')).toBe('conflict_decide {"path":"src/a b.ts","option":"merged","reason":"<why>"}')
    expect(SvnMergerLauncher.decideOf('it"s.ts', 'keep-both')).toBe('conflict_decide {"path":"it\\"s.ts","option":"keep-both","reason":"<why>"}')
  })

  it('names the kind in the call of a path that holds a text and a property conflict (UA1-J05-1)', () => {
    const text: SvnActionConflictEntry = { ...catalog, path: 'src/both.txt' }
    const property: SvnActionConflictEntry = { ...catalog, path: 'src/both.txt', kind: 'property', shape: 'property-value', facts: { incomingRevision: 2, properties: ['jamat:test'] } }
    const brief = SvnMergerLauncher.briefOf({ title: 't', root: 'W:/tree', set: set([text, property, catalog]), log: [] })
    expect(brief).toContain('conflict_decide {"path":"src/both.txt","kind":"text","option":"merged","reason":"<why>"}')
    expect(brief).toContain('conflict_decide {"path":"src/both.txt","kind":"property","option":"take-incoming","reason":"<why>"}')
    expect(brief).toContain('conflict_decide {"path":"src/catalog.ts","option":"merged","reason":"<why>"}')
  })

  it('drafts a merger task with shell deny, writes on the open paths only, conflict_decide and the brief and saved copies readable (U19)', () => {
    const root = process.platform === 'win32' ? 'Q:\\work\\.worktrees\\014' : '/work/.worktrees/014'
    const draft = SvnMergerLauncher.draftOf({ parentId: 'p', root, set: set([engines, brief, { ...catalog, state: 'agent' }, unsafe]),
      briefFile: join(root, '..', 'logs', 'a1-merge.md'), savedDir: join(root, '..', 'results', 'a1', 'saved') })
    expect(draft).toEqual({
      kind: 'svn-merger', title: 'Merge conflicts 014', cwd: root,
      readableDirs: [join(root, '..', 'logs'), join(root, '..', 'results', 'a1', 'saved')],
      prompt: SvnMergerLauncher.promptOf(join(root, '..', 'logs', 'a1-merge.md')),
      questions: true, tools: ['conflict_decide'],
      policy: { shell: 'deny', writes: { paths: [resolve(root, '.aidocs/engines/t1/brief.md'), resolve(root, 'src/catalog.ts')] }, approvals: 'ask' },
      result: { kind: 'svn-merge-summary' }, input: 'trusted',
      link: { parentSessionId: 'p', terminal: { permission: 'merger', scriptOf: { sessionId: 'p', phase: 'after', scriptId: 'svn-merge', name: 'merger' } } },
    })
    expect(draft.prompt).toContain('conflict_decide')
  })

  it('excludes property conflicts and the root from merger write policy and uses writes none when only properties conflict (WS-CNF-07)', () => {
    const root = process.platform === 'win32' ? 'Q:\\work\\.worktrees\\014' : '/work/.worktrees/014'
    const rootProp: SvnActionConflictEntry = {
      path: '.', kind: 'property', shape: 'property-value', state: 'person',
      options: ['keep-mine', 'take-incoming'], facts: { incomingRevision: 2, properties: ['svn:ignore'] },
    }
    const fileProp: SvnActionConflictEntry = {
      path: 'a.txt', kind: 'property', shape: 'property-value', state: 'person',
      options: ['keep-mine', 'take-incoming'], facts: { incomingRevision: 2, properties: ['custom:tag'] },
    }
    const onlyProps = SvnMergerLauncher.draftOf({
      parentId: 'p', root, set: set([rootProp, fileProp]),
      briefFile: join(root, '..', 'logs', 'a1-merge.md'), savedDir: join(root, '..', 'results', 'a1', 'saved'),
    })
    expect(onlyProps.policy.writes).toBe('none')

    const mixed = SvnMergerLauncher.draftOf({
      parentId: 'p', root, set: set([rootProp, fileProp, catalog]),
      briefFile: join(root, '..', 'logs', 'a1-merge.md'), savedDir: join(root, '..', 'results', 'a1', 'saved'),
    })
    expect(mixed.policy.writes).toEqual({ paths: [resolve(root, 'src/catalog.ts')] })
  })
})
