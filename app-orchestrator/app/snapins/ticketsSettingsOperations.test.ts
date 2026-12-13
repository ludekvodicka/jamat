import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { ConfigStore } from '../../../lib-orchestrator/configStore/configStore'
import { BuiltInSnapins } from '../../../lib-orchestrator/snapins/builtInSnapinsView'
import { RegistryBench } from '../remoteControl/fixtures/registryBench'
import { TicketsSettingsOperations } from './ticketsSettingsOperations'
import { TicketsSettingsSection } from './ticketsSettingsSection'

describe('TicketsSettingsOperations', () => {
  it('saves only stage fields through the real store and restores an empty prompt across reload', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'tickets-settings-ops-'))
    try {
      const config = ConfigStore.load(directory, { snapshotsDirectory: join(directory, 'snapshots') })
      const defaults = BuiltInSnapins.emptyTicketsSettings()
      const trackers = [{ id: 'svntea-1', kind: 'svntea', label: 'Tickets', fields: { configPath: '~/.svntea/config.json' },
        rule: { kind: 'all' as const }, writeTriage: true, assignOnStart: true }]
      const bindings = [{ tracker: 'svntea-1', project: 'o/r', target: null }]
      expect(config.saveSection(TicketsSettingsSection.spec, { ...defaults, trackers, bindings })).toEqual({ ok: true })
      const bench = new RegistryBench()
      const changed = vi.fn()
      new TicketsSettingsOperations(config, changed).register(bench.registry)
      const settings = TicketsSettingsSection.stages(defaults)
      expect(await bench.call('tickets.settings.get')).toEqual({ ok: true, value: { settings, defaults: settings } })
      const edited = { ...settings, stagePrompts: { ...settings.stagePrompts, plan: 'Plan custom {pass}', implement: ' ' }, afterCommit: ['node', 'apply.mjs', '{items}'] }
      expect(await bench.call('tickets.settings.save', { settings: edited })).toEqual({ ok: true, value: { saved: true } })
      expect(changed).toHaveBeenCalledOnce()
      const loaded = ConfigStore.load(directory).readSection(TicketsSettingsSection.spec)
      expect(loaded).toEqual({ ...defaults, trackers, bindings,
        stagePrompts: { ...defaults.stagePrompts, plan: 'Plan custom {pass}' }, afterCommit: ['node', 'apply.mjs', '{items}'] })
      for (const invalid of [
        { ...edited, stagePrompts: { ...edited.stagePrompts, plan: 'No brief' } },
        { ...edited, stageDefaults: { ...edited.stageDefaults, plan: { ...edited.stageDefaults.plan, agent: 'claude' } } },
        { ...edited, showTreeSection: true },
        { ...edited, trackers: [] },
        { ...edited, afterCommit: [''] },
      ]) expect(await bench.call('tickets.settings.save', { settings: invalid })).toMatchObject({ ok: false })
      expect(changed).toHaveBeenCalledOnce()
      expect(ConfigStore.load(directory).readSection(TicketsSettingsSection.spec)).toEqual(loaded)
    } finally { await rm(directory, { recursive: true, force: true }) }
  })

  it('drops a legacy showTreeSection key stored in config.json on read and save', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'tickets-settings-legacy-'))
    try {
      await writeFile(join(directory, 'config.json'), JSON.stringify({
        schemaVersion: 1,
        sections: { tickets: { trackers: [], bindings: [], showTreeSection: false } },
      }))
      const config = ConfigStore.load(directory, { snapshotsDirectory: join(directory, 'snapshots') })
      const bench = new RegistryBench()
      const changed = vi.fn()
      new TicketsSettingsOperations(config, changed).register(bench.registry)
      const defaults = TicketsSettingsSection.stages(BuiltInSnapins.emptyTicketsSettings())
      expect(await bench.call('tickets.settings.get')).toEqual({ ok: true, value: { settings: defaults, defaults } })
      expect(await bench.call('tickets.settings.save', { settings: defaults })).toEqual({ ok: true, value: { saved: true } })
      expect(ConfigStore.load(directory).readSection(TicketsSettingsSection.spec)).toEqual(BuiltInSnapins.emptyTicketsSettings())
    } finally { await rm(directory, { recursive: true, force: true }) }
  })

  it('reports a latched configuration without waking the scheduler or replacing the file', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'tickets-settings-latched-'))
    try {
      await writeFile(join(directory, 'config.json'), '{broken')
      const changed = vi.fn()
      const bench = new RegistryBench()
      new TicketsSettingsOperations(ConfigStore.load(directory, { snapshotsDirectory: join(directory, 'snapshots') }), changed).register(bench.registry)
      expect(await bench.call('tickets.settings.save', { settings: TicketsSettingsSection.stages(BuiltInSnapins.emptyTicketsSettings()) }))
        .toMatchObject({ ok: false, error: { data: { sourceCode: 'config-latched' } } })
      expect(changed).not.toHaveBeenCalled()
    } finally { await rm(directory, { recursive: true, force: true }) }
  })
})
