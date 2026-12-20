import { describe, expect, it, vi } from 'vitest'
import { RemoteSessionActions } from './remoteSessionActions'

import type { SessionInfo, SessionsSnapshot } from '../../../lib-orchestrator/sessionManager/sessionManagerApi.types'
import type { RemoteSessionRevision, RemoteSessionStatePage, RemoteSessionStateRequest, RemoteSessionSummary } from '../../../lib-orchestrator/remoteControl/remoteSessionApi.types'
import { RemoteSessionSchemas } from '../../../lib-orchestrator/remoteControl/remoteSessionSchemas'
import type { SessionUncommittedSnapshot } from '../../../lib-orchestrator/sessionUncommitted/sessionUncommitted.types'
import { RemoteSessionSnapshots } from './remoteSessionSnapshots'

function session(sessionId: string): SessionInfo {
  return {
    sessionId, kind: 'shell', title: 'unicode 見える🙂'.repeat(30), titleParts: { number: null, name: 'visible' },
    tabTitle: sessionId, directory: { mode: 'adHoc', path: 'C:/source' }, project: { kind: 'none' },
    life: 'live', activity: null, admits: [],
  }
}

function snapshot(sessions: SessionInfo[]): SessionsSnapshot {
  return { revision: 1, reconciled: true, host: { presence: 'running', hostVersion: 'test', hostInstanceId: 'host', liveCount: 1, lastStartError: null }, categories: [], sessions, orphans: [] }
}

describe('RemoteSessionSnapshots', () => {
  it('bounds Unicode pages, retains ended pending/results and keeps workflow bodies out of discovery', () => {
    const waiting = { ...session('waiting'), life: 'ended' as const, workflow: {
      kind: 'update-main' as const, workflowId: 'update', title: 'Update', badge: 'waits', summary: 'needs person',
      open: true, rounds: [], actions: [],
    } }
    const result = { ...session('result'), life: 'ended' as const, retiredWorktree: { worktreePath: 'C:/removed', revisions: ['r1'] } }
    const rows = [...Array.from({ length: 1000 }, (_, i) => session(`live-${i}`)), waiting, result, { ...session('history'), life: 'ended' as const }]
    const owner = new RemoteSessionSnapshots(() => snapshot(rows))
    const received: SessionInfo[] = []
    let offset = 0
    let expected: RemoteSessionRevision | null = null
    let pages = 0
    do {
      const answer = owner.page({ requestId: 'test', kind: 'sessions', expected, offset })
      expect(answer.ok).toBe(true)
      if (!answer.ok || answer.value.kind !== 'sessions') throw new Error('No session page')
      const envelope = { requestId: 'test', result: answer }
      expect(Buffer.byteLength(JSON.stringify(envelope), 'utf8')).toBeLessThanOrEqual(256 * 1024)
      expect(RemoteSessionSchemas.stateResponse(envelope)).not.toBeNull()
      received.push(...answer.value.snapshot.sessions)
      expected = answer.value
      offset = answer.value.next ?? -1
      pages++
    } while (offset !== -1)
    expect(pages).toBeGreaterThan(1)
    expect(received).toHaveLength(1002)
    expect(received.find((row) => row.sessionId === 'waiting')).toMatchObject({ pending: true })
    expect(received.find((row) => row.sessionId === 'result')).toMatchObject({ hasResult: true })
    expect(received.some((row) => row.workflow !== undefined)).toBe(false)
    expect(received.some((row) => row.sessionId === 'history')).toBe(false)
  })

  it('fills each page to exactly the bytes its framed form takes', () => {
    const rows = Array.from({ length: 1000 }, (_, i) => ({ ...session(`row-${i}`), title: 'x'.repeat(i % 97) + '見🙂'.repeat(i % 13) }))
    const owner = new RemoteSessionSnapshots(() => snapshot(rows))
    const pages: Extract<RemoteSessionStatePage, { kind: 'sessions' | 'categories' }>[] = []
    let offset = 0
    let expected: RemoteSessionRevision | null = null
    do {
      const answer = owner.page({ requestId: 'exact', kind: 'sessions', expected, offset })
      if (!answer.ok || answer.value.kind !== 'sessions') throw new Error('No session page')
      pages.push(answer.value)
      expected = answer.value
      offset = answer.value.next ?? -1
    } while (offset !== -1)
    expect(pages.length).toBeGreaterThan(1)
    for (const [index, page] of pages.entries()) {
      expect(RemoteSessionSnapshots.bytesOf('exact', page)).toBeLessThanOrEqual(RemoteSessionSchemas.maximumPageBytes)
      const following = pages[index + 1]
      if (following === undefined) continue
      const grown = structuredClone(page)
      grown.snapshot.sessions.push(following.snapshot.sessions[0]!)
      grown.next = page.next! + 1 < rows.length ? page.next! + 1 : null
      expect(RemoteSessionSnapshots.bytesOf('exact', grown)).toBeGreaterThan(RemoteSessionSchemas.maximumPageBytes)
    }
  })

  it('rejects a changed revision or epoch instead of mixing pages', () => {
    const state = snapshot([session('a')])
    const owner = new RemoteSessionSnapshots(() => state)
    const first = owner.page({ requestId: 'one', kind: 'sessions', expected: null, offset: 0 })
    if (!first.ok) throw new Error(first.error.detail)
    state.revision++
    expect(owner.page({ requestId: 'next', kind: 'categories', expected: first.value, offset: 0 }))
      .toMatchObject({ ok: false, error: { code: 'conflict' } })
    state.revision--
    expect(new RemoteSessionSnapshots(() => state).page({ requestId: 'restart', kind: 'sessions', expected: first.value, offset: 0 }))
      .toMatchObject({ ok: false, error: { code: 'conflict' } })
  })

  it('pages exact detail bytes without splitting Unicode text or accepting an invalid cursor', () => {
    const row = { ...session('a'), note: '🙂'.repeat(60_000) }
    const state = snapshot([row])
    const owner = new RemoteSessionSnapshots(() => state)
    const parts: Buffer[] = []
    let expected: RemoteSessionRevision | null = null
    let offset = 0
    do {
      const result = owner.page({ requestId: 'detail', kind: 'detail', sessionId: 'a', expected, offset })
      if (!result.ok || result.value.kind !== 'detail') throw new Error('No detail page')
      expect(RemoteSessionSchemas.stateResponse({ requestId: 'detail', result })).not.toBeNull()
      parts.push(Buffer.from(result.value.base64, 'base64'))
      expected = result.value
      offset = result.value.next ?? -1
    } while (offset !== -1)
    expect(JSON.parse(Buffer.concat(parts).toString('utf8'))).toEqual(row)
    const request: RemoteSessionStateRequest = { requestId: 'bad', kind: 'sessions', expected: null, offset: 0 }
    expect(RemoteSessionSchemas.stateRequest({ ...request, caller: 'window' })).toBeNull()
    expect(RemoteSessionSchemas.stateRequest({ ...request, offset: 1 })).toBeNull()
    expect(owner.page({ ...request, expected, offset: 99 })).toMatchObject({ ok: false, error: { code: 'invalid-request' } })
  })

  it('omits service records and service script runs for viewers without processes capability and keeps paged offsets consistent', () => {
    const parent: SessionInfo = {
      ...session('parent'),
      scripts: {
        runs: [
          { runId: 'svc-1', phase: 'inner', scriptId: 'service', name: 'dev', title: 'dev', state: 'running', summary: 'dev', startedAt: 20, commands: [], row: true, log: 'none' },
          { runId: 'req-1', phase: 'inner', scriptId: 'requested', name: 'test', title: 'test', state: 'running', summary: 'test', startedAt: 10, commands: [], row: true, log: 'none' },
        ],
      },
    }
    const serviceRow: SessionInfo = {
      ...session('svc-1'),
      script: { parentId: 'parent', phase: 'inner', scriptId: 'service' },
    }
    const fillers = Array.from({ length: 1000 }, (_, i) => session(`live-${i}`))
    const rows = [parent, serviceRow, ...fillers.slice(0, 500), { ...session('svc-2'), script: { parentId: 'parent', phase: 'inner' as const, scriptId: 'service' as const } }, ...fillers.slice(500)]
    const owner = new RemoteSessionSnapshots(() => snapshot(rows))

    const collect = (processes: boolean): SessionInfo[] => {
      const out: SessionInfo[] = []
      let offset = 0
      let expected: RemoteSessionRevision | null = null
      let pages = 0
      do {
        const answer = owner.page({ requestId: 'cap', kind: 'sessions', expected, offset }, { processes })
        expect(answer.ok).toBe(true)
        if (!answer.ok || answer.value.kind !== 'sessions') throw new Error('No session page')
        out.push(...answer.value.snapshot.sessions)
        expected = answer.value
        offset = answer.value.next ?? -1
        pages++
      } while (offset !== -1)
      expect(pages).toBeGreaterThan(1)
      return out
    }

    const withoutProcesses = collect(false)
    expect(withoutProcesses).toHaveLength(1001)
    expect(withoutProcesses.some((row) => row.script?.scriptId === 'service')).toBe(false)
    expect(new Set(withoutProcesses.map((row) => row.sessionId)).size).toBe(1001)

    const withProcesses = collect(true)
    expect(withProcesses).toHaveLength(1003)
    expect(withProcesses.filter((row) => row.script?.scriptId === 'service').map((row) => row.sessionId)).toEqual(['svc-1', 'svc-2'])

    expect(owner.page({ requestId: 'svc-detail', kind: 'detail', sessionId: 'svc-1', expected: null, offset: 0 }, { processes: false }))
      .toMatchObject({ ok: false, error: { code: 'not-found' } })
    const oldDetail = owner.page({ requestId: 'p-detail-old', kind: 'detail', sessionId: 'parent', expected: null, offset: 0 }, { processes: false })
    if (!oldDetail.ok || oldDetail.value.kind !== 'detail') throw new Error('Expected parent detail')
    const oldParsed = JSON.parse(Buffer.from(oldDetail.value.base64, 'base64').toString('utf8')) as SessionInfo
    expect(oldParsed.scripts?.runs.map((run) => run.scriptId)).toEqual(['requested'])

    const newDetail = owner.page({ requestId: 'p-detail-new', kind: 'detail', sessionId: 'parent', expected: null, offset: 0 }, { processes: true })
    if (!newDetail.ok || newDetail.value.kind !== 'detail') throw new Error('Expected parent detail')
    const newParsed = JSON.parse(Buffer.from(newDetail.value.base64, 'base64').toString('utf8')) as SessionInfo
    expect(newParsed.scripts?.runs.map((run) => run.scriptId)).toEqual(['service', 'requested'])
  })
})

it('retains ended standalone reviews and keeps workflow action revision separate from review-only discovery edits', async () => {
  const state = snapshot([{ ...session('pending'), life: 'ended' }, { ...session('settled'), life: 'ended' }])
  state.revision = 30
  let revision = 1
  const owner = new RemoteSessionSnapshots(() => state, () => ({ revision, pending: ['pending'], results: ['settled'] }))
  const first = owner.page({ requestId: 'first', kind: 'sessions', offset: 0, expected: null })
  expect(first).toMatchObject({ ok: true, value: { snapshot: { sessions: [
    { sessionId: 'pending', reviewPending: true, pending: true }, { sessionId: 'settled', hasResult: true },
  ] } } })
  revision++
  const second = owner.page({ requestId: 'second', kind: 'sessions', offset: 0, expected: null })
  if (!first.ok || !second.ok) throw new Error('Discovery failed')
  expect(second.value.revision).toBeGreaterThan(first.value.revision)
  const detail = owner.page({ requestId: 'detail', kind: 'detail', sessionId: 'pending', offset: 0, expected: second.value })
  expect(detail).toMatchObject({ ok: true, value: { sourceRevision: 30 } })
  if (!detail.ok || detail.value.kind !== 'detail') throw new Error('No detail')
  const execute = vi.fn(async () => ({ ok: true as const, value: {} }))
  state.sessions[0].workflow = { workflowId: 'workflow', actions: [{ id: 'keep', command: { operation: 'sessions.finishWorktree', body: { choice: 'keep' } } }] } as never
  const actions = new RemoteSessionActions(() => state, { execute: execute as never }, () => false)
  expect(await actions.press({ peerId: 'peer', viewId: 'view', viewerId: 'viewer', epoch: 'epoch', sessionId: 'pending' },
    { revision: detail.value.sourceRevision!, workflowId: 'workflow', actionId: 'keep', agreement: {} }, 'operation')).toEqual({ ok: true, value: null })
  expect(execute).toHaveBeenCalledTimes(1)
})

describe('RemoteSessionSnapshots uncommitted files', () => {
  const first = (owner: RemoteSessionSnapshots): Extract<RemoteSessionStatePage, { kind: 'sessions' | 'categories' }> => {
    const answer = owner.page({ requestId: 'uncommitted', kind: 'sessions', expected: null, offset: 0 })
    if (!answer.ok || answer.value.kind !== 'sessions') throw new Error('No session page')
    return answer.value
  }

  it('sends the count of a marked session, keeps an ended marked row and moves discovery with the uncommitted revision', () => {
    const state = snapshot([session('live'), { ...session('ended'), life: 'ended' }, { ...session('history'), life: 'ended' }])
    let uncommitted: SessionUncommittedSnapshot = { revision: 1, sessions: { live: { files: 3, sample: ['a.ts'] }, ended: { files: 1, sample: ['b.ts'] } } }
    const owner = new RemoteSessionSnapshots(() => state, undefined, () => uncommitted)
    const page = first(owner)
    expect(page.snapshot.sessions.map((row) => [row.sessionId, (row as RemoteSessionSummary).uncommittedFiles]))
      .toEqual([['live', 3], ['ended', 1]])
    expect(JSON.stringify(page)).not.toContain('a.ts')
    expect(RemoteSessionSchemas.stateResponse({ requestId: 'uncommitted', result: { ok: true, value: page } })).not.toBeNull()
    uncommitted = { revision: 2, sessions: { live: { files: 3, sample: ['a.ts'] }, ended: { files: 1, sample: ['b.ts'] } } }
    const moved = first(owner)
    expect(moved.revision).toBeGreaterThan(page.revision)
    expect(owner.page({ requestId: 'stale', kind: 'sessions', expected: page, offset: 0 })).toMatchObject({ ok: false, error: { code: 'conflict' } })
    uncommitted = { revision: 3, sessions: {} }
    const cleared = first(owner)
    expect(cleared.snapshot.sessions.map((row) => row.sessionId)).toEqual(['live'])
    expect('uncommittedFiles' in cleared.snapshot.sessions[0]!).toBe(false)
  })

  it('sends no field without an uncommitted source, as an older peer does, and that page stays valid', () => {
    const page = first(new RemoteSessionSnapshots(() => snapshot([session('a')])))
    expect('uncommittedFiles' in page.snapshot.sessions[0]!).toBe(false)
    expect(RemoteSessionSchemas.stateResponse({ requestId: 'uncommitted', result: { ok: true, value: page } })).not.toBeNull()
  })

  it.each([0, -1, 1.5, '3'])('refuses a page whose row says uncommittedFiles %j, like a bad reviewPending', (value) => {
    const page = first(new RemoteSessionSnapshots(() => snapshot([session('a')])))
    const valid = structuredClone(page)
    ;(valid.snapshot.sessions[0] as unknown as Record<string, unknown>).uncommittedFiles = 3
    expect(RemoteSessionSchemas.stateResponse({ requestId: 'uncommitted', result: { ok: true, value: valid } })).not.toBeNull()
    const bad = structuredClone(page)
    ;(bad.snapshot.sessions[0] as unknown as Record<string, unknown>).uncommittedFiles = value
    expect(RemoteSessionSchemas.stateResponse({ requestId: 'uncommitted', result: { ok: true, value: bad } })).toBeNull()
    const review = structuredClone(page)
    ;(review.snapshot.sessions[0] as unknown as Record<string, unknown>).reviewPending = 'yes'
    expect(RemoteSessionSchemas.stateResponse({ requestId: 'uncommitted', result: { ok: true, value: review } })).toBeNull()
  })
})

describe('RemoteSessionSnapshots state cards capability gating (D14, U15, V11)', () => {
  const cardSession = (): SessionInfo => ({
    ...session('wt-1'),
    actions: {
      sections: [{
        kind: 'finish',
        workflowId: 'finish:wt-1:1',
        title: 'Finish of 312',
        badge: 'Checks failed',
        summary: 'Checks failed',
        open: true,
        rounds: [{
          title: 'Finish',
          steps: [{
            key: '1:review',
            title: 'Review',
            detail: '',
            state: 'waits',
            startedAt: null,
            endedAt: null,
            target: { kind: 'none' },
            body: {
              kind: 'commit',
              vcs: 'svn',
              scopeRoot: 'Q:/wt',
              identity: { worktree: '312', attempt: 'a1', base: 2704, fingerprint: 'fp', repositories: [] },
            },
          }],
        }],
        actions: [
          { id: 'finish-again', label: 'Run checks again', primary: true, place: 'step' },
          { id: 'finish-again', label: 'Publish, continue in main copy', primary: false, place: 'step', requiresCommit: true, ending: 'continue', disabledReason: 'Main copy dirty' },
          { id: 'open-folder', label: 'Open folder', primary: false },
        ],
        card: {
          state: 'checks-failed',
          who: 'you',
          title: 'Checks failed',
          happened: 'Check lint failed.',
          why: 'Finish publishes only changes whose checks pass.',
          primary: { id: 'solve-with-agent', label: 'Fix with helper', primary: true, localOnly: true },
          alternatives: [
            { id: 'finish-again', label: 'Run checks again', primary: false },
            { id: 'back-to-work', label: 'Back to work', primary: false },
          ],
          more: [
            { id: 'open-in-vscode', label: 'Open in VS Code', primary: false, localOnly: true },
            { id: 'keep', label: 'Keep worktree', primary: false },
          ],
          chip: { who: 'you', state: 'checks failed', primary: 'Fix with helper' },
        },
      }],
    },
  })

  it('sends filtered remote card and summary chip to a peer with state-cards capability', () => {
    const owner = new RemoteSessionSnapshots(() => snapshot([cardSession()]))
    const listPage = owner.page({ requestId: 'cards-list', kind: 'sessions', expected: null, offset: 0 }, { processes: true, stateCards: true, conflicts: false })
    expect(listPage.ok).toBe(true)
    if (!listPage.ok || listPage.value.kind !== 'sessions') throw new Error('No sessions page')
    expect(RemoteSessionSchemas.stateResponse({ requestId: 'cards-list', result: listPage })).not.toBeNull()
    const summary = listPage.value.snapshot.sessions[0] as RemoteSessionSummary
    // Local-only primary 'Fix with helper' was replaced by promoted alternative 'Run checks again'.
    expect(summary.chip).toEqual({ who: 'you', state: 'checks failed', primary: 'Run checks again' })

    const detailPage = owner.page({ requestId: 'cards-detail', kind: 'detail', sessionId: 'wt-1', expected: null, offset: 0 }, { processes: true, stateCards: true, conflicts: false })
    expect(detailPage.ok).toBe(true)
    if (!detailPage.ok || detailPage.value.kind !== 'detail') throw new Error('No detail page')
    const detail = JSON.parse(Buffer.from(detailPage.value.base64, 'base64').toString('utf8')) as SessionInfo
    const card = detail.actions?.sections[0]?.card
    expect(card?.primary?.id).toBe('finish-again')
    expect(card?.primary?.label).toBe('Run checks again')
    expect(card?.alternatives.map((press) => press.id)).toEqual(['back-to-work'])
    expect(card?.more.map((press) => press.id)).toEqual(['keep'])
    expect(detail.actions?.sections[0]?.rounds[0]?.steps[0]?.body).toMatchObject({ kind: 'commit', identity: { worktree: '312' } })
  })

  it('strips card, chip, non-legacy action IDs, disabledReason actions and commit identity for an older peer without state-cards', () => {
    const owner = new RemoteSessionSnapshots(() => snapshot([cardSession()]))
    const listPage = owner.page({ requestId: 'legacy-list', kind: 'sessions', expected: null, offset: 0 }, { processes: true, stateCards: false })
    expect(listPage.ok).toBe(true)
    if (!listPage.ok || listPage.value.kind !== 'sessions') throw new Error('No sessions page')
    expect('chip' in listPage.value.snapshot.sessions[0]!).toBe(false)

    const detailPage = owner.page({ requestId: 'legacy-detail', kind: 'detail', sessionId: 'wt-1', expected: null, offset: 0 }, { processes: true, stateCards: false })
    expect(detailPage.ok).toBe(true)
    if (!detailPage.ok || detailPage.value.kind !== 'detail') throw new Error('No detail page')
    const detail = JSON.parse(Buffer.from(detailPage.value.base64, 'base64').toString('utf8')) as SessionInfo
    const section = detail.actions?.sections[0]
    expect(section?.card).toBeUndefined()
    expect(section?.actions.map((action) => action.id)).toEqual(['finish-again'])
    const body = section?.rounds[0]?.steps[0]?.body
    expect(body?.kind).toBe('commit')
    if (body?.kind === 'commit') expect('identity' in body).toBe(false)
  })

  it('rejects a malformed summary chip in RemoteSessionSchemas.stateResponse', () => {
    const owner = new RemoteSessionSnapshots(() => snapshot([cardSession()]))
    const listPage = owner.page({ requestId: 'bad-chip', kind: 'sessions', expected: null, offset: 0 }, { processes: true, stateCards: true })
    if (!listPage.ok || listPage.value.kind !== 'sessions') throw new Error('No sessions page')
    const bad = structuredClone(listPage.value)
    ;(bad.snapshot.sessions[0] as unknown as Record<string, unknown>).chip = { who: 'robot', state: 'x' }
    expect(RemoteSessionSchemas.stateResponse({ requestId: 'bad-chip', result: { ok: true, value: bad } })).toBeNull()
  })
})
