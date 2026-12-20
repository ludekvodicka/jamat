import { describe, expect, it } from 'vitest'
import { usageSummary } from './usageSummary'

describe('usageSummary', () => {
  it('sums enabled accounts and excludes disabled accounts', () => {
    const summary = usageSummary({ revision: 0, providers: { claude: { kind: 'never-read' }, codex: { kind: 'never-read' } },
      accounts: ['main', 'work', 'off'].map((accountId, index) => ({ key: { agentId: 'claude', accountId }, label: accountId,
        state: { kind: 'ok', fetchedAt: 1, windows: [{ durationMinutes: 10080, usedPercent: [20, 25, 0][index], resetsAt: null }] },
        estimated: null, source: 'poll' })) },
    ['main', 'work', 'off'].map(accountId => ({ agentId: 'claude', accountId, label: accountId,
      state: accountId === 'off' ? 'disabled' : 'active', isMain: accountId === 'main', identity: null, profileProblem: null })), 2, { dayStart: 0, samples: [] })
    expect(summary.pools[0]).toEqual({ agentId: 'claude', weeklyRemaining: 155, weeklyCapacity: 200,
      sessionRemaining: 0, sessionCapacity: 200, weeklyKnown: 2, sessionKnown: 0, accountCount: 2, weeklyLeftPercent: 77.5, todaySpentPercent: null })
    expect(summary.accounts).toHaveLength(3)
    expect(summary.accounts[0].capacity).toEqual({ weight: 1, tier: null })
  })
  it('weighs the weekly share left by plan', () => {
    const summary = usageSummary({ revision: 0, providers: { claude: { kind: 'never-read' }, codex: { kind: 'never-read' } },
      accounts: ['main', 'work'].map((accountId, index) => ({ key: { agentId: 'claude', accountId }, label: accountId,
        state: { kind: 'ok', fetchedAt: 1, windows: [{ durationMinutes: 10080, usedPercent: [50, 100][index], resetsAt: null }] },
        estimated: null, source: 'poll' })) },
    [{ accountId: 'main', weight: 10 }, { accountId: 'work', weight: 5 }].map(({ accountId, weight }) => ({ agentId: 'claude', accountId, label: accountId,
      state: 'active', isMain: accountId === 'main', identity: null, profileProblem: null, capacity: { weight, tier: null } })), 2, { dayStart: 0, samples: [] })
    expect(summary.pools[0]).toMatchObject({ weeklyRemaining: 50, accountCount: 2, weeklyLeftPercent: 100 / 3 })
  })
  it('reports what each weekly window spent since the day start, and the pool weighted by plan', () => {
    const hour = 3_600_000
    const windows = (plain: number, fable?: number) => [{ durationMinutes: 10080, usedPercent: plain, resetsAt: null },
      ...fable === undefined ? [] : [{ durationMinutes: 10080, usedPercent: fable, resetsAt: null, model: 'fable' }]]
    const sample = (at: number, accountId: string, plain: number, fable?: number) =>
      ({ at: at * hour, agentId: 'claude' as const, accountId, source: 'poll' as const, windows: windows(plain, fable) })
    const summary = usageSummary({ revision: 0, providers: { claude: { kind: 'never-read' }, codex: { kind: 'never-read' } },
      accounts: [{ key: { agentId: 'claude', accountId: 'main' }, label: 'main', state: { kind: 'ok', fetchedAt: 1, windows: windows(30, 50) },
        estimated: null, source: 'poll' }, { key: { agentId: 'claude', accountId: 'work' }, label: 'work',
        state: { kind: 'ok', fetchedAt: 1, windows: windows(14) }, estimated: null, source: 'poll' }] },
    [{ accountId: 'main', weight: 10 }, { accountId: 'work', weight: 5 }, { accountId: 'unread', weight: 5 }].map(({ accountId, weight }) => ({ agentId: 'claude', accountId, label: accountId,
      state: 'active', isMain: accountId === 'main', identity: null, profileProblem: null, capacity: { weight, tier: null } })),
    30 * hour, { dayStart: 24 * hour, samples: [sample(20, 'main', 20, 40), sample(20, 'work', 10), sample(26, 'main', 30, 50), sample(28, 'work', 14)] })
    expect(summary.accounts.map(account => account.today)).toEqual([
      [{ model: null, spentPercent: 10 }, { model: 'fable', spentPercent: 10 }], [{ model: null, spentPercent: 4 }], []])
    expect(summary.pools[0].todaySpentPercent).toBe((10 * 10 + 5 * 4) / 15)
  })
})
