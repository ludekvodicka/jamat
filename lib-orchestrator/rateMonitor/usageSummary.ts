import type { AccountView } from '../agentAccounts/agentAccountsApi.types'
import { PlanWeight } from '../agentAccounts/planWeight'
import { accountSpentSince } from './accountBurn'
import type { RateAccountKey, RateAccountState, RateMonitorSnapshot, RateSample, RateWindow } from './rateMonitorApi.types'
import type { DaySpend, UsageSnapshot } from './usageApi.types'

/**
 * Account cards and pools. `history` holds the recorded samples, in time order, from before
 * `dayStart` up to `now`; they give each account's spend since local midnight.
 */
export function usageSummary(snapshot: RateMonitorSnapshot, accounts: readonly AccountView[], now: number,
  history: { dayStart: number; samples: readonly RateSample[] }): UsageSnapshot {
  const windowsOf = (card: Pick<RateAccountState, 'estimated' | 'state'>): readonly RateWindow[] =>
    card.estimated?.windows ?? ('windows' in card.state ? card.state.windows : [])
  const today = (key: RateAccountKey, windows: readonly RateWindow[]): readonly DaySpend[] => {
    const models = [...new Set(windows.flatMap(window => window.durationMinutes === 10080 && window.model ? [window.model] : []))].sort()
    return [undefined, ...models].flatMap(model => {
      const spent = accountSpentSince(history.samples, key, history.dayStart, now, model)
      return spent === null ? [] : [{ model: model ?? null, spentPercent: spent }]
    })
  }
  const rated = accounts.map(account => ({
    key: { agentId: account.agentId, accountId: account.accountId },
    label: account.label,
    state: { kind: 'never-read' as const },
    estimated: null,
    source: null,
    ...snapshot.accounts?.find(rate => rate.key.agentId === account.agentId && rate.key.accountId === account.accountId),
    enabled: account.state !== 'disabled',
    accountState: account.state,
    capacity: account.capacity ?? PlanWeight.capacity(null),
  }))
  const cards = rated.map(card => ({ ...card, today: today(card.key, windowsOf(card)) }))
  return {
    capturedAt: now,
    accounts: cards,
    pools: (['claude', 'codex', 'antigravity'] as const).map(agentId => {
      const enabled = cards.filter(card => card.key.agentId === agentId && card.enabled)
      const values = (duration: number): { remaining: number; weight: number }[] => enabled.flatMap(card => {
        const window = windowsOf(card).find(item => item.durationMinutes === duration && !item.model)
        return window ? [{ remaining: Math.max(0, 100 - window.usedPercent), weight: card.capacity.weight }] : []
      })
      const weekly = values(10080), session = values(300)
      const weight = weekly.reduce((sum, value) => sum + value.weight, 0)
      const spent = enabled.flatMap(card => card.today.filter(day => day.model === null).map(day => ({ spent: day.spentPercent, weight: card.capacity.weight })))
      const spentWeight = spent.reduce((sum, value) => sum + value.weight, 0)
      return { agentId, weeklyRemaining: weekly.reduce((sum, value) => sum + value.remaining, 0), weeklyKnown: weekly.length, weeklyCapacity: enabled.length * 100,
        sessionRemaining: session.reduce((sum, value) => sum + value.remaining, 0), sessionKnown: session.length, sessionCapacity: enabled.length * 100,
        accountCount: enabled.length, weeklyLeftPercent: weight > 0 ? weekly.reduce((sum, value) => sum + value.weight * value.remaining, 0) / weight : null,
        todaySpentPercent: spentWeight > 0 ? spent.reduce((sum, value) => sum + value.weight * value.spent, 0) / spentWeight : null }
    }),
  }
}
