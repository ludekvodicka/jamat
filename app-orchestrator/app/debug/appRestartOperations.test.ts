import { describe, expect, it } from 'vitest'

import { RegistryBench } from '../remoteControl/fixtures/registryBench'
import { AppRestartOperations } from './appRestartOperations'

describe('app-orchestrator/app/debug/appRestartOperations', () => {
  function bench(started: boolean) {
    const reasons: string[] = []
    const registry = new RegistryBench()
    new AppRestartOperations({ restart: async (reason) => { reasons.push(reason); return started } }).register(registry.registry)
    return { registry, reasons }
  }

  it('registers one write that asks the shell for the restart', async () => {
    const { registry, reasons } = bench(true)
    expect(registry.registry.names()).toEqual(['app.restart'])
    expect(registry.registry.isWrite('app.restart')).toBe(true)
    expect(await registry.call('app.restart', {})).toEqual({ ok: true, value: {} })
    expect(reasons).toEqual(['control'])
  })

  it('answers a restart that did not start as a failed operation and refuses a body', async () => {
    const { registry, reasons } = bench(false)
    expect(await registry.call('app.restart', {})).toMatchObject({ ok: false, error: { code: 'operation-failed' } })
    expect((await registry.call('app.restart', { now: true })).ok).toBe(false)
    expect(reasons).toEqual(['control'])
  })
})
