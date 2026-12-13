import type { RateAccountKey, RateAccountState, RateMonitorSnapshot, RateProviderState, RateSample, RateWindow } from '../rateMonitor/rateMonitorApi.types'
import type { AccountAgentId, AccountCapacity, AccountView } from './agentAccountsApi.types'

/**
 * A way to run the models of one agent on the quota of another agent's login. Antigravity serves
 * Claude models from its own `3p` (third-party) pool, which its status line reports beside the Gemini
 * pool as `3p-5h` and `3p-weekly`; that pool is Claude capacity that no Anthropic account holds.
 */
export interface QuotaRoute {
  /** The served agent: the route is one more of its accounts in quota cards, pools and token buckets. */
  agentId: AccountAgentId
  /** The id the route takes among the served agent's accounts. */
  accountId: string
  label: string
  /** The login whose model-scoped windows are the route's plain windows. */
  source: RateAccountKey & { model: string }
  capacity: AccountCapacity
  /** What a session started on the route runs: this agent on this model, on the source login. */
  launch: { agentId: AccountAgentId; model: string }
  /** The source agent's records and sessions whose model starts with this were spent on the route. */
  modelPrefix: string
}

/** A route as an account of its served agent; `route` says what a session started on it runs. */
export type AccountRouteView = AccountView & { route: NonNullable<AccountView['route']> }

export class QuotaRoutes {
  /**
   * The weight is the weekly capacity of `3p` against Claude plans (`PlanWeight`): one Claude Opus
   * 5.5 conversation through agy spent 9.6% of `3p-weekly` for 1.3 M cost-weighted tokens (input,
   * 1.25 cache write, 0.1 cache read, 5 output), about 135 k per percent. The same week a Max 5x
   * account spent about 2.8 M and Max 20x about 7.1 M per percent, so `3p` weighs about 0.2 where
   * Max 5x weighs 5. Measured 2026-12-06 on Google AI Ultra; `.aidocs/research/2026-12-06-001e-claude-via-antigravity-usage.md`.
   */
  static readonly allConst: readonly QuotaRoute[] = [{
    agentId: 'claude',
    accountId: 'antigravity',
    label: 'Antigravity',
    source: { agentId: 'antigravity', accountId: 'main', model: '3p' },
    capacity: { weight: 0.2, tier: 'Antigravity 3p' },
    launch: { agentId: 'antigravity', model: 'claude-opus-5-5-high' },
    modelPrefix: 'claude-',
  }]

  /** The routes whose source login is listed and active. */
  static usable(accounts: readonly AccountView[]): readonly QuotaRoute[] {
    return QuotaRoutes.allConst.filter(route => accounts.some(account => account.agentId === route.source.agentId
      && account.accountId === route.source.accountId && account.state === 'active'))
  }

  static viewOf(route: QuotaRoute): AccountRouteView {
    return { agentId: route.agentId, accountId: route.accountId, label: route.label, isMain: false, state: 'active',
      identity: null, profileProblem: null, capacity: route.capacity, route: { ...route.launch } }
  }

  /** Whether the source reported the route's pool at least once, measured or estimated. */
  static read(route: QuotaRoute, rates: readonly RateAccountState[]): boolean {
    const rate = QuotaRoutes.rateOf(route, rates)
    if (rate === undefined) return false
    return (rate.estimated?.windows.length ?? 0) > 0 || ('windows' in rate.state && rate.state.windows.length > 0)
  }

  /** The route's own reading: the source's windows of the route's model, as plain windows. */
  static rateOf(route: QuotaRoute, rates: readonly RateAccountState[]): RateAccountState | undefined {
    const source = rates.find(rate => rate.key.agentId === route.source.agentId && rate.key.accountId === route.source.accountId)
    if (source === undefined) return undefined
    return {
      key: { agentId: route.agentId, accountId: route.accountId },
      label: route.label,
      state: QuotaRoutes.stateOf(route, source.state),
      estimated: source.estimated === null ? null : { ...source.estimated, windows: QuotaRoutes.windowsOf(route, source.estimated.windows) },
      source: source.source,
    }
  }

  /** The readings of every route added to the snapshot's accounts, and the routes themselves as data. */
  static withRoutes(snapshot: RateMonitorSnapshot): RateMonitorSnapshot {
    const accounts = snapshot.accounts ?? []
    const routed = QuotaRoutes.allConst.flatMap(route => QuotaRoutes.rateOf(route, accounts) ?? [])
    return { ...snapshot, accounts: [...accounts, ...routed], routes: QuotaRoutes.allConst.map(route => ({
      key: { agentId: route.agentId, accountId: route.accountId }, source: { ...route.source }, modelPrefix: route.modelPrefix })) }
  }

  /** The route samples recorded inside the source's samples. */
  static samplesOf(samples: readonly RateSample[]): readonly RateSample[] {
    return QuotaRoutes.allConst.flatMap(route => samples
      .filter(sample => sample.agentId === route.source.agentId && sample.accountId === route.source.accountId)
      .map(sample => ({ ...sample, agentId: route.agentId, accountId: route.accountId, windows: QuotaRoutes.windowsOf(route, sample.windows) }))
      .filter(sample => sample.windows.length > 0))
  }

  /** The served agent and route account of a token record, or null when no route spent it. */
  static tokenAttributionOf(agentId: AccountAgentId, model: string): { agentId: AccountAgentId; accountId: string } | null {
    const route = QuotaRoutes.allConst.find(entry => entry.source.agentId === agentId && model.startsWith(entry.modelPrefix))
    return route === undefined ? null : { agentId: route.agentId, accountId: route.accountId }
  }

  private static stateOf(route: QuotaRoute, state: RateProviderState): RateProviderState {
    switch (state.kind) {
      case 'ok':
      case 'stale': return { ...state, windows: QuotaRoutes.windowsOf(route, state.windows) }
      case 'unconfigured':
      case 'never-read': return state
      default: throw new Error(`Unknown rate state: ${JSON.stringify(state satisfies never)}`)
    }
  }

  private static windowsOf(route: QuotaRoute, windows: readonly RateWindow[]): readonly RateWindow[] {
    return windows.filter(window => window.model === route.source.model)
      .map(window => ({ durationMinutes: window.durationMinutes, usedPercent: window.usedPercent, resetsAt: window.resetsAt }))
  }
}
