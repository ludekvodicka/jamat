import { describe, expect, it } from 'vitest'

import { AgentSettings } from '../../../lib-orchestrator/clientApi/agentSettings'
import { AgentSettingsSection } from './agentSettingsSection'

describe('app-client-ui/app/agents/agentSettingsSection', () => {
  it('owns agents and accepts exactly the shared model', () => {
    expect(AgentSettingsSection.spec.key).toBe('agents')
    expect(AgentSettingsSection.spec.validate(AgentSettings.defaultValue())).toBeNull()
    expect(AgentSettingsSection.spec.validate({ claude: { yolo: true } } as never))
      .toContain('codex')
  })

  it('latches its own save over a present hand edit it cannot read, and over nothing else', () => {
    expect(AgentSettingsSection.spec.damaged?.(undefined)).toBe(false)
    expect(AgentSettingsSection.spec.damaged?.({ claude: { yolo: true } })).toBe(false)
    expect(AgentSettingsSection.spec.damaged?.({ claude: 7 })).toBe(true)
  })

  it('names the model in the refusal a caller gets for an offered value it cannot store', () => {
    const refusal = AgentSettingsSection.spec.validate(
      { claude: { yolo: true, model: '--model' }, codex: { yolo: false } } as never,
    )
    expect(refusal).toContain('model')
    expect(AgentSettingsSection.spec.validate(
      {
        claude: { yolo: true, model: 'claude-fable-5[1m]' },
        codex: { yolo: false, model: 'o3' },
        antigravity: { yolo: false, model: 'gemini-3-pro' },
      },
    )).toBeNull()
  })

  it('names the effort in the refusal and latches a hand-written one it cannot read', () => {
    const refusal = AgentSettingsSection.spec.validate?.(
      { claude: { yolo: true, effort: '--effort' }, codex: { yolo: false }, antigravity: { yolo: false } } as never,
    )
    expect(refusal).toContain('effort')
    expect(AgentSettingsSection.spec.validate?.(
      {
        claude: { yolo: true, effort: 'ultra' },
        codex: { yolo: false, effort: 'max' },
        antigravity: { yolo: false, effort: 'high' },
      },
    )).toBeNull()
    expect(AgentSettingsSection.spec.damaged?.(
      { claude: { yolo: true, effort: 'hi gh' } },
    )).toBe(true)
  })

  it('latches its own save over a hand-written model it cannot read', () => {
    expect(AgentSettingsSection.spec.damaged?.({ claude: { yolo: true, model: 'opus' } })).toBe(false)
    expect(AgentSettingsSection.spec.damaged?.({ claude: { yolo: true, model: 'rm -rf' } })).toBe(true)
  })

  it('round-trips valid agentLanguage, refuses invalid values naming it, and latches damaged values', () => {
    const valid = AgentSettings.withAgentLanguage(AgentSettings.defaultValue(), 'Czech')
    expect(AgentSettingsSection.spec.validate(valid)).toBeNull()
    expect(AgentSettingsSection.spec.coerce(valid, () => undefined)).toEqual(valid)
    expect(AgentSettingsSection.spec.damaged?.(valid)).toBe(false)

    const invalid = { ...AgentSettings.defaultValue(), agentLanguage: 'Czech<script>' }
    const refusal = AgentSettingsSection.spec.validate(invalid as never)
    expect(refusal).toContain('agentLanguage')
    expect(AgentSettingsSection.spec.damaged?.(invalid)).toBe(true)
  })
})
