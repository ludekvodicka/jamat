import type { ConfigSectionSpec } from '../../../lib-orchestrator/configStore/configStore.types'
import { BuiltInSnapins, type TicketsSettings, type TicketsSettingsAnswer, type TicketsStageSettings } from '../../../lib-orchestrator/snapins/builtInSnapinsView'
import { JsonShape } from '../../../lib-orchestrator/shared/jsonShape'

/**
 * Config section `tickets`: the connected trackers, the manual project bindings, and the prompt and
 * work spec defaults of each ticket stage, which always load complete (the schema restores defaults). A tracker of a
 * kind this build does not have is dropped with a report; any other invalid value reads as empty and
 * is held off a save, so a hand edit survives until it is repaired.
 */
export class TicketsSettingsSection {
  static stages(value: TicketsSettings): TicketsStageSettings {
    return { stagePrompts: value.stagePrompts, stageDefaults: value.stageDefaults, afterCommit: value.afterCommit }
  }

  static readonly spec: ConfigSectionSpec<TicketsSettings> = {
    key: 'tickets',
    coerce: (value, report) => {
      if (value === undefined) return BuiltInSnapins.emptyTicketsSettings()
      const checked = TicketsSettingsSection.known(value, report)
      if (checked.ok) return checked.value
      report(`Invalid tickets settings: ${checked.detail}`)
      return BuiltInSnapins.emptyTicketsSettings()
    },
    damaged: (value) => value !== undefined && !TicketsSettingsSection.known(value, () => {}).ok,
    validate: (value) => BuiltInSnapins.ticketsSettingsProblem(value),
  }

  private static known(value: unknown, report: (message: string) => void): TicketsSettingsAnswer {
    const raw = JsonShape.record(value)
    if (!raw || !Array.isArray(raw.trackers)) return BuiltInSnapins.checkTicketsSettings(value)
    const kinds = BuiltInSnapins.trackerKinds().map((kind) => kind.kind)
    const trackers = raw.trackers.filter((entry) => {
      const tracker = JsonShape.record(entry)
      if (!tracker || typeof tracker.kind !== 'string' || kinds.includes(tracker.kind)) return true
      report(`Tickets tracker ${String(tracker.id)} has the unknown kind ${tracker.kind} and is ignored`)
      return false
    })
    return BuiltInSnapins.checkTicketsSettings({ ...raw, trackers })
  }
}
