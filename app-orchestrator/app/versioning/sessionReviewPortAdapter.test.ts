import { describe, expect, it } from 'vitest'

import { SessionReviewPortAdapter } from './sessionReviewPortAdapter'
import type { VersioningCommitProposeResult } from './versioningCommitManager'

describe('app-client-ui/app/versioning/sessionReviewPortAdapter', () => {
  const scopeConst = 'Q:/Work/App/.worktrees/014-fix'

  function adapterOf(answer: VersioningCommitProposeResult = { ok: true, scopeRoot: scopeConst }) {
    const calls: unknown[][] = []
    const adapter = new SessionReviewPortAdapter({
      propose: async (...args) => { calls.push(['propose', ...args]); return answer },
      seed: (...args) => {
        calls.push(['seed', ...args])
        return args[2].length > 0 ? { ok: true, seeded: args[2].length } : { ok: false, code: 'invalid-actions', detail: 'name an action' }
      },
      forgetProposal: (...args) => { calls.push(['forget', ...args]) },
      proposalUnproven: (...args) => { calls.push(['unproven', ...args]) },
      proposalOf: (...args) => { calls.push(['read', ...args]); return '[library] Fix parsing' },
      proposalEndingOf: (...args) => { calls.push(['readEnding', ...args]); return 'continue' },
    })
    return { adapter, calls }
  }

  it('stores and forgets a proposal without a dialog or tab broker', async () => {
    const { adapter, calls } = adapterOf()
    expect(await adapter.propose({ sessionId: 's1', directory: scopeConst, message: 'Fix login' }))
      .toEqual({ ok: true, value: { scopeRoot: scopeConst } })
    adapter.forgetProposal('s1', scopeConst)
    expect(adapter.proposalOf('s1', scopeConst)).toBe('[library] Fix parsing')
    expect(calls).toEqual([['propose', 's1', scopeConst, 'Fix login', undefined], ['forget', 's1', scopeConst, undefined], ['read', 's1', scopeConst]])
  })

  it('passes commit actions on, the revisions a Finish committed, and an unproven Finish', async () => {
    const { adapter, calls } = adapterOf()
    const actions = [{ id: 'a', kind: 'k', title: 't', payload: {} }]
    await adapter.propose({ sessionId: 's1', directory: scopeConst, message: 'Fix login', actions })
    adapter.forgetProposal('s1', scopeConst, { revisions: ['1235'] })
    adapter.proposalUnproven('s1', scopeConst)
    expect(calls).toEqual([['propose', 's1', scopeConst, 'Fix login', actions], ['forget', 's1', scopeConst, { revisions: ['1235'] }],
      ['unproven', 's1', scopeConst]])
  })

  it('seeds commit actions for a directory and names a refused seed invalid-spec', async () => {
    const { adapter, calls } = adapterOf()
    const actions = [{ id: 'a', kind: 'k', title: 't', payload: {} }]
    expect(await adapter.seed({ sessionId: 's1', directory: scopeConst, actions })).toEqual({ ok: true, value: { seeded: 1 } })
    expect(await adapter.seed({ sessionId: 's1', directory: scopeConst, actions: [] })).toEqual({ ok: false, code: 'invalid-spec', detail: 'name an action' })
    expect(calls).toEqual([['seed', 's1', scopeConst, actions], ['seed', 's1', scopeConst, []]])
  })

  it('passes an explicit Finish ending through propose and reads proposalEndingOf', async () => {
    const { adapter, calls } = adapterOf()
    await adapter.propose({ sessionId: 's1', directory: scopeConst, message: 'Fix login', ending: 'continue' })
    expect(adapter.proposalEndingOf('s1', scopeConst)).toBe('continue')
    expect(calls).toEqual([['propose', 's1', scopeConst, 'Fix login', undefined, 'continue'], ['readEnding', 's1', scopeConst]])
  })

  it('hands the hints on a stored proposal to its proposer', async () => {
    const { adapter } = adapterOf({ ok: true, scopeRoot: scopeConst, findings: ['No [Project] prefix'] })
    expect(await adapter.propose({ sessionId: 's1', directory: scopeConst, message: 'Fix login' }))
      .toEqual({ ok: true, value: { scopeRoot: scopeConst, findings: ['No [Project] prefix'] } })
  })

  it.each([
    ['message-empty', 'invalid-spec'], ['message-too-long', 'invalid-spec'], ['no-working-copy', 'not-a-repo'],
    ['message-edited', 'message-edited'], ['message-prefix', 'message-unchecked'], ['busy', 'already-running'], ['invalid-actions', 'invalid-spec'],
  ] as const)('names a %s proposal as %s', async (code, expected) => {
    const { adapter } = adapterOf({ ok: false, code, detail: 'refused' })
    expect(await adapter.propose({ sessionId: 's1', directory: scopeConst, message: 'x' }))
      .toEqual({ ok: false, code: expected, detail: 'refused' })
  })
})
