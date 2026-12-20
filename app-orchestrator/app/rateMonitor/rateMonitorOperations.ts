import { projectPool } from '../../../lib-orchestrator/rateMonitor/poolProjection'
import { usageSummary } from '../../../lib-orchestrator/rateMonitor/usageSummary'
import { PlanWeight } from '../../../lib-orchestrator/agentAccounts/planWeight'
import { QuotaRoutes } from '../../../lib-orchestrator/agentAccounts/quotaRoutes'
import type { AgentAccounts } from '../../../lib-orchestrator/agentAccounts/agentAccounts'
import { z } from 'zod'

import type { RateMonitor } from '../../../lib-orchestrator/rateMonitor/rateMonitor'
import type { RemoteControlRegistry } from '../../../lib-orchestrator/remoteControl/remoteControlRegistry'
import type { AppOperationMap } from '../../../lib-orchestrator/clientApi/appOperationMap'

/** How much of each provider's rate limit is spent, as the status bar and the Debug tab read it. */
export class RateMonitorOperations {
  private readonly rateMonitor: RateMonitor
  private readonly accounts: Pick<AgentAccounts, 'list' | 'routes'>

  constructor(rateMonitor: RateMonitor, accounts: Pick<AgentAccounts, 'list' | 'routes'>) {
    this.rateMonitor = rateMonitor
    this.accounts = accounts
  }

  register(registry: Pick<RemoteControlRegistry, 'registrar'>): void {
    const op = registry.registrar<AppOperationMap>()
    op('usage.history', {
      kind: 'read', description: 'Recorded weekly pool and its reset-aware projection.',
      input: z.strictObject({ agentId: z.enum(['claude', 'codex', 'antigravity']), from: z.number().finite(), to: z.number().finite(),
        burnWindow: z.enum(['1h', '3h', '6h', 'reset', '7d', '28d']) }).refine(value => value.to > value.from && value.to - value.from <= 90 * 86_400_000),
      run: async request => {
        const now = Date.now()
        const accounts = [...await this.accounts.list(), ...await this.accounts.routes()]
          .filter(account => account.agentId === request.agentId && account.state !== 'disabled')
        const recorded = await this.rateMonitor.readHistory({ from: Math.min(request.from, now - 90 * 86_400_000), to: now })
        const samples = [...recorded, ...QuotaRoutes.samplesOf(recorded)]
        const series = projectPool(samples, accounts.map(account => ({ agentId: account.agentId, accountId: account.accountId,
          weight: PlanWeight.of(account) })), now, Math.min(request.to, now + 31 * 86_400_000), request.burnWindow,
          { from: request.from, to: request.to })
        return { ok: true, value: series }
      },
    })
    op('usage.get', {
      kind: 'read', description: 'Quota pools and account cards, with what each spent since local midnight.', input: z.strictObject({}),
      run: async () => {
        const now = Date.now()
        const dayStart = new Date(now).setHours(0, 0, 0, 0)
        // A week back finds the reading the day starts from, also after a weekend with the PC off.
        const recorded = await this.rateMonitor.readHistory({ from: dayStart - 8 * 86_400_000, to: now })
        const samples = [...recorded, ...QuotaRoutes.samplesOf(recorded)].sort((a, b) => a.at - b.at)
        return { ok: true, value: usageSummary(QuotaRoutes.withRoutes(this.rateMonitor.snapshot()),
          [...await this.accounts.list(), ...await this.accounts.routes()], now, { dayStart, samples }) }
      },
    })
    op('rate.get', {
      kind: 'read',
      description: 'The latest rate-limit reading of every provider, with its revision.',
      input: z.strictObject({}),
      run: async () => ({ ok: true, value: QuotaRoutes.withRoutes(this.rateMonitor.snapshot()) }),
    })
    op('rate.refresh', {
      kind: 'read',
      description: 'Read the providers again and answer once the reads settled; the monitor keeps its own floor.',
      input: z.strictObject({}),
      run: async () => ({ ok: true, value: QuotaRoutes.withRoutes(await this.rateMonitor.refresh()) }),
    })
    op('rate.debugStatus', {
      kind: 'read',
      description: 'Every window the providers answered, both timestamps and when the OAuth token expires; never a token.',
      input: z.strictObject({}),
      run: async () => ({ ok: true, value: this.rateMonitor.debugStatus() }),
    })
  }
}
