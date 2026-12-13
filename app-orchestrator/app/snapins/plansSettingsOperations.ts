import { z } from 'zod'
import type { AppOperationMap } from '../../../lib-orchestrator/clientApi/appOperationMap'
import type { ConfigStore } from '../../../lib-orchestrator/configStore/configStore'
import type { RemoteControlRegistry } from '../../../lib-orchestrator/remoteControl/remoteControlRegistry'
import { RemoteControlOutcome } from '../../../lib-orchestrator/remoteControl/remoteControlOutcome'
import { RemoteControlZod } from '../../../lib-orchestrator/remoteControl/remoteControlSchemas'
import { BuiltInSnapins, type PlansSettings } from '../../../lib-orchestrator/snapins/builtInSnapinsView'
import type { SnapinResult } from '../../../lib-orchestrator/snapins/snapinsApi.types'
import { PlansSettingsSection } from './plansSettingsSection'

/** `plans.settings.get` and `.save`: the prompts, work defaults and after-commit commands of plan and task sessions. */
export class PlansSettingsOperations {
  private readonly config: Pick<ConfigStore, 'readSection' | 'saveSection'>
  private readonly changed: () => void

  constructor(config: Pick<ConfigStore, 'readSection' | 'saveSection'>, changed: () => void) {
    this.config = config
    this.changed = changed
  }

  register(registry: Pick<RemoteControlRegistry, 'registrar'>): void {
    const op = registry.registrar<AppOperationMap>()
    const kinds = <T extends z.ZodType>(value: T) => z.strictObject({ plan: value, task: value })
    op('plans.settings.get', { kind: 'read', description: 'Read the plan and task source settings and their defaults.', input: z.strictObject({}),
      run: async () => ({ ok: true, value: { settings: this.config.readSection(PlansSettingsSection.spec), defaults: BuiltInSnapins.emptyPlansSettings() } }) })
    op('plans.settings.save', { kind: 'write', description: 'Save the plan and task source settings; an empty prompt takes its default.',
      input: z.strictObject({ settings: z.strictObject({
        prompts: kinds(z.string().max(20_000)),
        defaults: kinds(RemoteControlZod.ownedObject<PlansSettings['defaults']['plan']>()),
        afterCommit: kinds(z.array(z.string().max(4_096)).max(64)),
      }) }), run: async (body) => RemoteControlOutcome.of(this.save(body.settings)) })
  }

  private save(settings: PlansSettings): SnapinResult<{ saved: true }> {
    const defaults = BuiltInSnapins.emptyPlansSettings()
    const prompts = { ...settings.prompts }
    for (const kind of ['plan', 'task'] as const)
      if (!prompts[kind].trim()) prompts[kind] = defaults.prompts[kind]
    const result = this.config.saveSection(PlansSettingsSection.spec, { ...settings, prompts })
    if (!result.ok) {
      if (result.code === 'invalid-section') return { ok: false, code: 'invalid-settings', detail: result.detail }
      else if (result.code === 'config-latched') return { ok: false, code: 'config-latched', detail: result.detail }
      else if (result.code === 'section-damaged') return { ok: false, code: 'invalid-settings', detail: result.detail }
      else throw new Error(`Unknown plans settings result ${JSON.stringify(result)}`)
    }
    this.changed()
    return { ok: true, value: { saved: true } }
  }
}
