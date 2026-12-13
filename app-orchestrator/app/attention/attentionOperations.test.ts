import { describe, expect, it } from 'vitest'

import type { AttentionDebugStatus } from '../../../lib-orchestrator/clientApi/attention'
import { RegistryBench } from '../remoteControl/fixtures/registryBench'
import { AttentionOperations } from './attentionOperations'

describe('app-orchestrator/app/attention/attentionOperations', () => {
  it('answers attention.debugStatus with the queue debug status', async () => {
    const status = { now: 1, items: [], log: [] } as unknown as AttentionDebugStatus
    const bench = new RegistryBench()
    new AttentionOperations({ debugStatus: () => status }).register(bench.registry)
    expect(await bench.call('attention.debugStatus', {})).toEqual({ ok: true, value: status })
    expect(bench.registry.isWrite('attention.debugStatus')).toBe(false)
  })
})
