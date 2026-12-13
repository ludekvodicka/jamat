import { describe, expect, it } from 'vitest'

import type { RateAccountState, RateSample } from '../rateMonitor/rateMonitorApi.types'
import { QuotaRoutes } from './quotaRoutes'

describe('lib-orchestrator/agentAccounts/quotaRoutes', () => {
  const agyWindows = [
    { durationMinutes: 300, usedPercent: 1, resetsAt: 'g5' },
    { durationMinutes: 10080, usedPercent: 2, resetsAt: 'gW' },
    { durationMinutes: 300, usedPercent: 19, resetsAt: 'p5', model: '3p' },
    { durationMinutes: 10080, usedPercent: 9.6, resetsAt: 'pW', model: '3p' },
  ]
  const agy: RateAccountState = { key: { agentId: 'antigravity', accountId: 'main' }, label: 'Main', source: 'statusline',
    state: { kind: 'ok', fetchedAt: 5, windows: agyWindows },
    estimated: { estimated: true, windows: agyWindows, sampleAt: 5, ageMilliseconds: 1 } }
  const route = QuotaRoutes.allConst[0]!

  it('reads the route from the 3p windows of the Antigravity login, as plain Claude windows', () => {
    const plain = [{ durationMinutes: 300, usedPercent: 19, resetsAt: 'p5' }, { durationMinutes: 10080, usedPercent: 9.6, resetsAt: 'pW' }]
    expect(QuotaRoutes.rateOf(route, [agy])).toEqual({ key: { agentId: 'claude', accountId: 'antigravity' }, label: 'Antigravity',
      source: 'statusline', state: { kind: 'ok', fetchedAt: 5, windows: plain },
      estimated: { estimated: true, windows: plain, sampleAt: 5, ageMilliseconds: 1 } })
    expect(QuotaRoutes.rateOf(route, [])).toBeUndefined()
    expect(QuotaRoutes.rateOf(route, [{ ...agy, state: { kind: 'never-read' }, estimated: null }])?.state).toEqual({ kind: 'never-read' })
    expect(QuotaRoutes.read(route, [agy])).toBe(true)
    expect(QuotaRoutes.read(route, [{ ...agy, state: { kind: 'never-read' }, estimated: null }])).toBe(false)
    expect(QuotaRoutes.read(route, [{ ...agy, state: { kind: 'ok', fetchedAt: 5, windows: agyWindows.slice(0, 2) }, estimated: null }])).toBe(false)
  })

  it('adds route readings and route samples beside the source ones, skipping samples without the pool', () => {
    expect(QuotaRoutes.withRoutes({ revision: 1, providers: { claude: { kind: 'never-read' }, codex: { kind: 'never-read' } }, accounts: [agy] })
      .accounts?.map(rate => rate.key)).toEqual([{ agentId: 'antigravity', accountId: 'main' }, { agentId: 'claude', accountId: 'antigravity' }])
    const samples: RateSample[] = [
      { at: 1, agentId: 'antigravity', accountId: 'main', source: 'statusline', windows: agyWindows },
      { at: 2, agentId: 'antigravity', accountId: 'main', source: 'statusline', windows: agyWindows.slice(0, 2) },
      { at: 3, agentId: 'claude', accountId: 'main', source: 'poll', windows: agyWindows },
    ]
    expect(QuotaRoutes.samplesOf(samples)).toEqual([{ at: 1, agentId: 'claude', accountId: 'antigravity', source: 'statusline',
      windows: [{ durationMinutes: 300, usedPercent: 19, resetsAt: 'p5' }, { durationMinutes: 10080, usedPercent: 9.6, resetsAt: 'pW' }] }])
  })

  it('offers the route only while its source login is active, and attributes only routed models', () => {
    const view = { agentId: 'antigravity' as const, accountId: 'main', label: 'Main', isMain: true, identity: null, profileProblem: null }
    expect(QuotaRoutes.usable([{ ...view, state: 'active' }])).toEqual([route])
    expect(QuotaRoutes.usable([{ ...view, state: 'needs-login' }])).toEqual([])
    expect(QuotaRoutes.viewOf(route)).toMatchObject({ agentId: 'claude', accountId: 'antigravity', state: 'active',
      capacity: route.capacity, route: { agentId: 'antigravity', model: 'claude-opus-5-5-high' } })
    expect(QuotaRoutes.tokenAttributionOf('antigravity', 'claude-sonnet-5-5-low')).toEqual({ agentId: 'claude', accountId: 'antigravity' })
    expect(QuotaRoutes.tokenAttributionOf('antigravity', 'gemini-4-neon-high')).toBeNull()
    expect(QuotaRoutes.tokenAttributionOf('claude', 'claude-opus-5-5')).toBeNull()
  })
})
