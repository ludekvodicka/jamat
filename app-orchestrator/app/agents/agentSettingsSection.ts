import type { ConfigSectionSpec } from '../../../lib-orchestrator/configStore/configStore.types'
import { AgentSettings, type AgentSettingsValue } from '../../../lib-orchestrator/clientApi/agentSettings'

export class AgentSettingsSection {
  static readonly spec: ConfigSectionSpec<AgentSettingsValue> = {
    key: 'agents',
    coerce: (value, report) => AgentSettings.coerce(value, report),
    // `fileChanges` leaves this out because its fallback IS the right reading of whatever it finds.
    // Here it is not: a hand edit that names an agent and gets its shape wrong would be replaced by
    // the coerced `yolo: false`, and nobody could tell afterwards that it had been written at all.
    damaged: (value) => AgentSettings.isDamaged(value),
    validate: (value) => {
      if (AgentSettings.isValid(value)) return null
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        const language = (value as Record<string, unknown>)['agentLanguage']
        if (language !== undefined && !AgentSettings.isAgentLanguage(language))
          return `agentLanguage must be single-line text up to ${AgentSettings.agentLanguageMaxLengthConst} `
            + 'characters without control characters, quotes or < > | & ^ %'
      }
      return 'agents must hold { claude: { yolo: boolean, model?: string, effort?: string }, '
        + 'codex: the same, antigravity: the same, processPriority?: "below-normal" | "normal", '
        + 'agentLanguage?: string }'
    },
  }
}
