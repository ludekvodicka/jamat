import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { RateMonitor } from '../../../lib-orchestrator/rateMonitor/rateMonitor'
import type {
  RateMonitorDebugStatus,
  RateMonitorSnapshot,
} from '../../../lib-orchestrator/rateMonitor/rateMonitorApi.types'
import { RegistryBench } from '../remoteControl/fixtures/registryBench'
import { QuotaRoutes } from '../../../lib-orchestrator/agentAccounts/quotaRoutes'
import { RateMonitorOperations } from './rateMonitorOperations'

describe('app-client-ui/app/rateMonitor/rateMonitorOperations', () => {
  const snapshotConst: RateMonitorSnapshot = {
    revision: 4,
    providers: {
      claude: { kind: 'ok', fetchedAt: 1_000, windows: [
        { durationMinutes: 300, usedPercent: 42, resetsAt: null },
      ] },
      codex: { kind: 'unconfigured', reason: 'Codex is not installed' },
    },
  }
  const refreshedConst: RateMonitorSnapshot = {
    revision: 5,
    providers: {
      claude: { kind: 'ok', fetchedAt: 2_000, windows: [] },
      codex: { kind: 'unconfigured', reason: 'Codex is not installed' },
    },
  }
  const debugStatusConst: RateMonitorDebugStatus = {
    capturedAt: 3_000,
    poll: { windowVisible: true, cadenceMilliseconds: 600_000, claudeFloorMilliseconds: 180_000 },
    providers: {
      claude: {
        state: snapshotConst.providers.claude,
        lastAttemptAt: 2_000,
        lastSuccessAt: 1_000,
        lastReason: null,
        oauthExpiresAt: 9_999,
        extras: [{ label: 'extra usage', detail: '3 of 10 credits' }],
        raw: { five_hour: { utilization: 42 } },
      },
      codex: {
        state: snapshotConst.providers.codex,
        lastAttemptAt: 2_000,
        lastSuccessAt: null,
        lastReason: 'Codex is not installed',
        oauthExpiresAt: null,
        extras: [],
        raw: null,
      },
    },
  }
  let refreshes: number
  let bench: RegistryBench

  /** What the facade answers is fixed here; that it holds a floor and a revision is its own tests. */
  function monitorUnderTest(): RateMonitor {
    return {
      snapshot: () => snapshotConst,
      refresh: async () => {
        refreshes += 1
        return refreshedConst
      },
      debugStatus: () => debugStatusConst,
    } as unknown as RateMonitor
  }

  beforeEach(() => {
    bench = new RegistryBench()
    refreshes = 0
    new RateMonitorOperations(monitorUnderTest(), { list: async () => [], routes: async () => [] }).register(bench.registry)
  })

  /** Each channel the window used to call, by the operation it is now. */
  async function invoke(channel: string): Promise<unknown> {
    if (channel === 'rate:get') return bench.call('rate.get', {})
    if (channel === 'rate:refresh') return bench.call('rate.refresh', {})
    if (channel === 'rate:debug-status') return bench.call('rate.debugStatus', {})
    throw new Error(`No operation for ${channel}`)
  }

  it('registers its operations', () => {
    expect(bench.registry.names().sort()).toEqual(['rate.debugStatus', 'rate.get', 'rate.refresh', 'usage.get', 'usage.history'])
  })

  it('answers the read with the snapshot the monitor holds', async () => {
    expect(await invoke('rate:get')).toEqual({ ok: true, value: QuotaRoutes.withRoutes(snapshotConst) })
  })

  /*
   * The manual read answers the snapshot the reads settled on, not the one from before them: a
   * caller then never has to race the event it would otherwise wait for.
   */
  it('answers the manual read with the snapshot after it settled', async () => {
    expect(await invoke('rate:refresh')).toEqual({ ok: true, value: QuotaRoutes.withRoutes(refreshedConst) })
    expect(refreshes).toBe(1)
  })

  /*
   * The name used to promise "and no credential can be in it" and the body could not have caught
   * one: its closing assertion read the LITERAL this file declares, so no change to the service
   * could make it fail. Where that promise is actually kept is `rateMonitor.test.ts`, over the
   * value the library composes, and `scripts/smoke/rate-monitor.ts` over a real read.
   *
   * What this seam owns is narrower and is what is asserted now: it hands the view over whole, off
   * the wire, reshaping nothing on the way.
   */
  it('hands the Debug tab the unreduced view whole', async () => {
    const answer = await invoke('rate:debug-status') as
      { ok: true; value: RateMonitorDebugStatus } | { ok: false; error: string }

    expect(answer).toEqual({ ok: true, value: debugStatusConst })
    if (!answer.ok) throw new Error(`The debug status was refused: ${answer.error}`)
    expect(Object.keys(answer.value.providers.claude).sort()).toEqual([
      'extras',
      'lastAttemptAt',
      'lastReason',
      'lastSuccessAt',
      'oauthExpiresAt',
      'raw',
      'state',
    ])
  })
  it('returns the selected historical bounds without projecting through the present', async () => {
    const hour = 3_600_000, now = 10 * hour
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    try {
      const registry = new RegistryBench()
      const monitor = { readHistory: async () => [2, 3, 9].map(at => ({ at: at * hour, agentId: 'claude' as const,
        accountId: 'main', source: 'poll' as const, windows: [{ durationMinutes: 10080, usedPercent: at * 10, resetsAt: null }] })) } as unknown as RateMonitor
      new RateMonitorOperations(monitor, { list: async () => [{ accountId: 'main', agentId: 'claude', label: 'Main',
        state: 'active', isMain: true, identity: null, profileProblem: null }], routes: async () => [] }).register(registry.registry)
      expect(await registry.call('usage.history', { agentId: 'claude', from: 2 * hour, to: 3 * hour, burnWindow: '3h' })).toMatchObject({
        ok: true, value: { displayRange: { from: 2 * hour, to: 3 * hour }, until: 3 * hour,
          recorded: [{ at: 2 * hour, remaining: 80 }, { at: 3 * hour, remaining: 70 }], projected: [],
          poolEmptyAt: null, firstEmpty: null, nextReset: null },
      })
      expect(await registry.call('usage.history', { agentId: 'claude', from: 2 * hour, to: 12 * hour, burnWindow: '7d' })).toMatchObject({
        ok: true, value: { burnPerHour: 10 },
      })
      expect(await registry.call('usage.history', { agentId: 'claude', from: 2 * hour, to: 12 * hour, burnWindow: 'reset' })).toMatchObject({
        ok: true, value: { burnPerHour: 0 },
      })
    } finally { clock.mockRestore() }
  })

  it('counts a quota route as an account of the agent it serves, read from its source windows', async () => {
    const hour = 3_600_000, now = 10 * hour
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    try {
      const registry = new RegistryBench()
      const agy = (used: number) => [{ durationMinutes: 10080, usedPercent: 1, resetsAt: null },
        { durationMinutes: 10080, usedPercent: used, resetsAt: null, model: '3p' }]
      const monitor = {
        snapshot: () => ({ revision: 1, providers: snapshotConst.providers, accounts: [{ key: { agentId: 'antigravity', accountId: 'main' },
          label: 'Main', state: { kind: 'ok', fetchedAt: now, windows: agy(40) }, estimated: null, source: 'statusline' }] }),
        readHistory: async () => [2, 3].map(at => ({ at: at * hour, agentId: 'antigravity' as const, accountId: 'main',
          source: 'statusline' as const, windows: agy(at * 10) })),
      } as unknown as RateMonitor
      const route = { accountId: 'antigravity', agentId: 'claude' as const, label: 'Antigravity', state: 'active' as const, isMain: false,
        identity: null, profileProblem: null, capacity: { weight: 0.2, tier: 'Antigravity 3p' }, route: { agentId: 'antigravity' as const, model: 'm' } }
      new RateMonitorOperations(monitor, { list: async () => [], routes: async () => [route] }).register(registry.registry)
      const usage = await registry.call('usage.get', {}) as { ok: true; value: { accounts: { key: unknown; state: unknown }[]; pools: { agentId: string; weeklyLeftPercent: number | null }[] } }
      expect(usage.value.accounts).toContainEqual(expect.objectContaining({ key: { agentId: 'claude', accountId: 'antigravity' },
        state: { kind: 'ok', fetchedAt: now, windows: [{ durationMinutes: 10080, usedPercent: 40, resetsAt: null }] } }))
      expect(usage.value.pools.find(pool => pool.agentId === 'claude')?.weeklyLeftPercent).toBe(60)
      expect(await registry.call('usage.history', { agentId: 'claude', from: 2 * hour, to: 3 * hour, burnWindow: '3h' })).toMatchObject({
        ok: true, value: { recorded: [{ at: 2 * hour, remaining: 80 }, { at: 3 * hour, remaining: 70 }] },
      })
    } finally { clock.mockRestore() }
  })
})
