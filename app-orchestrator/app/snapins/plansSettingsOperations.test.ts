import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'

import { ConfigStore } from '../../../lib-orchestrator/configStore/configStore'
import { BuiltInSnapins } from '../../../lib-orchestrator/snapins/builtInSnapinsView'
import { RegistryBench } from '../remoteControl/fixtures/registryBench'
import { PlansSettingsOperations } from './plansSettingsOperations'

describe('PlansSettingsOperations', () => {
  it('reads defaults, saves an edited command, fills an empty prompt, refuses a prompt without {pass} and wakes', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'plans-settings-'))
    try {
      const config = ConfigStore.load(directory, { snapshotsDirectory: join(directory, 'snapshots') })
      const changed = vi.fn()
      const bench = new RegistryBench()
      new PlansSettingsOperations(config, changed).register(bench.registry)
      const defaults = BuiltInSnapins.emptyPlansSettings()
      expect(await bench.call('plans.settings.get', {})).toEqual({ ok: true, value: { settings: defaults, defaults } })
      const settings = { ...defaults, prompts: { plan: '', task: 'Mine {pass}' }, afterCommit: { plan: ['node', 'tick.mjs', '{path}'], task: [] } }
      expect(await bench.call('plans.settings.save', { settings })).toEqual({ ok: true, value: { saved: true } })
      expect(changed).toHaveBeenCalledOnce()
      expect(await bench.call('plans.settings.get', {})).toMatchObject({ ok: true, value: { settings: {
        prompts: { plan: defaults.prompts.plan, task: 'Mine {pass}' }, afterCommit: { plan: ['node', 'tick.mjs', '{path}'] } } } })
      expect(await bench.call('plans.settings.save', { settings: { ...settings, prompts: { plan: 'x', task: 'y' } } }))
        .toMatchObject({ ok: false, error: { data: { sourceCode: 'invalid-settings' } } })
    } finally { await rm(directory, { recursive: true, force: true }) }
  })
})
