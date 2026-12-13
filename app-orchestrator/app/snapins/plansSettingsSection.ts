import type { ConfigSectionSpec } from '../../../lib-orchestrator/configStore/configStore.types'
import { BuiltInSnapins, type PlansSettings } from '../../../lib-orchestrator/snapins/builtInSnapinsView'

/**
 * Config section `plans`: per source kind (plan, task) the first prompt, the work defaults and the after-commit argv
 * template. It always loads complete: a missing or invalid field reads as its default, and a save refuses it.
 */
export class PlansSettingsSection {
  static readonly spec: ConfigSectionSpec<PlansSettings> = {
    key: 'plans',
    coerce: (value) => value === undefined ? BuiltInSnapins.emptyPlansSettings() : BuiltInSnapins.readPlansSettings(value),
    damaged: (value) => value !== undefined && BuiltInSnapins.plansSettingsProblem(value) !== null,
    validate: (value) => BuiltInSnapins.plansSettingsProblem(value),
  }
}
