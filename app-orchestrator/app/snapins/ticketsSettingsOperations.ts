import { z } from 'zod'
import type { AppOperationMap } from '../../../lib-orchestrator/clientApi/appOperationMap'
import type { ConfigStore } from '../../../lib-orchestrator/configStore/configStore'
import type { RemoteControlRegistry } from '../../../lib-orchestrator/remoteControl/remoteControlRegistry'
import { RemoteControlOutcome } from '../../../lib-orchestrator/remoteControl/remoteControlOutcome'
import { RemoteControlZod } from '../../../lib-orchestrator/remoteControl/remoteControlSchemas'
import { BuiltInSnapins, type TicketsStageSettings } from '../../../lib-orchestrator/snapins/builtInSnapinsView'
import type { SnapinResult } from '../../../lib-orchestrator/snapins/snapinsApi.types'
import { TicketsSettingsSection } from './ticketsSettingsSection'

export class TicketsSettingsOperations {
  private readonly config: Pick<ConfigStore, 'readSection' | 'saveSection'>
  private readonly changed: () => void

  constructor(config: Pick<ConfigStore, 'readSection' | 'saveSection'>, changed: () => void) {
    this.config = config
    this.changed = changed
  }

  register(registry: Pick<RemoteControlRegistry, 'registrar'>): void {
    const op = registry.registrar<AppOperationMap>()
    op('tickets.settings.get', { kind: 'read', description: 'Read ticket stage settings and their defaults.', input: z.strictObject({}),
      run: async () => ({ ok: true, value: {
        settings: TicketsSettingsSection.stages(this.config.readSection(TicketsSettingsSection.spec)),
        defaults: TicketsSettingsSection.stages(BuiltInSnapins.emptyTicketsSettings()),
      } }) })
    op('tickets.settings.save', { kind: 'write', description: 'Save ticket stage settings, preserving trackers and project bindings.',
      input: z.strictObject({ settings: z.strictObject({
        stagePrompts: z.strictObject({ plan: z.string(), 'plan-coop': z.string(), implement: z.string() }),
        stageDefaults: z.strictObject({ plan: RemoteControlZod.ownedObject<TicketsStageSettings['stageDefaults']['plan']>(),
          'plan-coop': RemoteControlZod.ownedObject<TicketsStageSettings['stageDefaults']['plan']>(),
          implement: RemoteControlZod.ownedObject<TicketsStageSettings['stageDefaults']['implement']>() }),
        afterCommit: z.array(z.string().min(1).max(4_096)).max(64),
      }) }), run: async (body) => RemoteControlOutcome.of(this.save(body.settings)) })
  }

  private save(settings: TicketsStageSettings): SnapinResult<{ saved: true }> {
    const defaults = BuiltInSnapins.emptyTicketsSettings()
    const stagePrompts = { ...settings.stagePrompts }
    for (const stage of ['plan', 'plan-coop', 'implement'] as const)
      if (!stagePrompts[stage].trim()) stagePrompts[stage] = defaults.stagePrompts[stage]
    const current = this.config.readSection(TicketsSettingsSection.spec, { fresh: true })
    const result = this.config.saveSection(TicketsSettingsSection.spec, { ...current, ...settings, stagePrompts })
    if (!result.ok) {
      if (result.code === 'invalid-section') return { ok: false, code: 'invalid-settings', detail: result.detail }
      else if (result.code === 'config-latched') return { ok: false, code: 'config-latched', detail: result.detail }
      else if (result.code === 'section-damaged') return { ok: false, code: 'invalid-settings', detail: result.detail }
      else throw new Error(`Unknown tickets settings result ${JSON.stringify(result)}`)
    }
    this.changed()
    return { ok: true, value: { saved: true } }
  }
}
