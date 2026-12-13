import type { AgentSettingsAgentId } from './agentSettings'

/**
 * One line of the model picker. Every field is a label on a value the CLI already understands;
 * nothing here is computed with, which is why a number in it can be wrong without anything
 * misbehaving. What a session actually runs on is read off that session's own transcript by
 * `SessionModelReader`, and that is the surface to believe.
 */
export interface AgentModelOption {
  /** Exactly what goes to `--model` / `-m`, and exactly what the picker stores in config.json. */
  id: string
  label: string
  /** An `alias` follows the newest model of its family; a `version` names one release. */
  kind: 'alias' | 'version'
  /** The window a session gets. For Claude the `[1m]` suffix is the only source of the million. */
  context: number
  /** Empty means the model takes no effort, and the select over it is disabled. */
  efforts: readonly string[]
  note?: string
}

/**
 * The models the settings tab offers, written down rather than enumerated.
 *
 * Both CLIs can list their models - Codex with `codex debug models`, Claude only over
 * `GET /v1/models` with the OAuth token Claude Code keeps for itself - and the product does neither.
 * A live catalog was planned and dropped on 2026-08-24, because the ids do not move: the Codex
 * catalog is identical across three CLI releases, and no Claude id changed while the effort lists
 * did. `pnpm dev:models` prints this list in the shape below, so a refresh is a paste.
 *
 * **The list is an OFFER, never a rule.** The field beside it stays free text: a model released
 * this morning is typeable today, and an id that leaves this list stays in config.json and keeps
 * working. Nothing validates a stored value against these entries.
 *
 * The two halves are not symmetric, and that is measured, not stylistic. Claude takes aliases
 * (`opus` resolves to the newest Opus) and warns without stopping when it does not recognise a
 * value. Codex has no aliases at all - `-m gpt-5.6` ends the run with a 400 - so every Codex entry
 * is an exact slug, and its efforts are the ones that model supports, because an unsupported level
 * is a 400 there too.
 */
export class AgentModels {
  /**
   * Measured 2026-08-24 against claude-code/2.1.241 and codex-cli 0.149.0. `pnpm dev:models`
   * reprints this block; the date and both versions come from the same run, the way
   * `agentPresets.ts` carries the versions its flags were measured against.
   */
  private static readonly claudeConst: readonly AgentModelOption[] = [
    { id: 'opus', label: 'Opus (newest)',
      kind: 'alias', context: 200_000,
      efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
      note: 'always the newest Opus' },
    { id: 'opus[1m]', label: 'Opus (newest, 1M context)',
      kind: 'alias', context: 1_000_000,
      efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { id: 'sonnet', label: 'Sonnet (newest)',
      kind: 'alias', context: 200_000,
      efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
      note: 'always the newest Sonnet' },
    { id: 'sonnet[1m]', label: 'Sonnet (newest, 1M context)',
      kind: 'alias', context: 1_000_000,
      efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { id: 'haiku', label: 'Haiku (newest)',
      kind: 'alias', context: 200_000,
      efforts: [],
      note: 'always the newest Haiku' },
    { id: 'fable', label: 'Fable (newest)',
      kind: 'alias', context: 200_000,
      efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
      note: 'always the newest Fable' },
    { id: 'fable[1m]', label: 'Fable (newest, 1M context)',
      kind: 'alias', context: 1_000_000,
      efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { id: 'claude-opus-5', label: 'Claude Opus 5',
      kind: 'version', context: 200_000,
      efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { id: 'claude-opus-5[1m]', label: 'Claude Opus 5 (1M context)',
      kind: 'version', context: 1_000_000,
      efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { id: 'claude-sonnet-5', label: 'Claude Sonnet 5',
      kind: 'version', context: 200_000,
      efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { id: 'claude-sonnet-5[1m]', label: 'Claude Sonnet 5 (1M context)',
      kind: 'version', context: 1_000_000,
      efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { id: 'claude-fable-5', label: 'Claude Fable 5',
      kind: 'version', context: 200_000,
      efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { id: 'claude-fable-5[1m]', label: 'Claude Fable 5 (1M context)',
      kind: 'version', context: 1_000_000,
      efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { id: 'claude-opus-4-8', label: 'Claude Opus 4.8',
      kind: 'version', context: 200_000,
      efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { id: 'claude-opus-4-8[1m]', label: 'Claude Opus 4.8 (1M context)',
      kind: 'version', context: 1_000_000,
      efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { id: 'claude-opus-4-7', label: 'Claude Opus 4.7',
      kind: 'version', context: 200_000,
      efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { id: 'claude-opus-4-7[1m]', label: 'Claude Opus 4.7 (1M context)',
      kind: 'version', context: 1_000_000,
      efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6',
      kind: 'version', context: 200_000,
      efforts: ['low', 'medium', 'high', 'max'] },
    { id: 'claude-sonnet-4-6[1m]', label: 'Claude Sonnet 4.6 (1M context)',
      kind: 'version', context: 1_000_000,
      efforts: ['low', 'medium', 'high', 'max'] },
    { id: 'claude-opus-4-6', label: 'Claude Opus 4.6',
      kind: 'version', context: 200_000,
      efforts: ['low', 'medium', 'high', 'max'] },
    { id: 'claude-opus-4-6[1m]', label: 'Claude Opus 4.6 (1M context)',
      kind: 'version', context: 1_000_000,
      efforts: ['low', 'medium', 'high', 'max'] },
    { id: 'claude-opus-4-5-20251101', label: 'Claude Opus 4.5',
      kind: 'version', context: 200_000,
      efforts: ['low', 'medium', 'high'] },
    { id: 'claude-haiku-4-5-20251001', label: 'Claude Haiku 4.5',
      kind: 'version', context: 200_000,
      efforts: [] },
    { id: 'claude-sonnet-4-5-20250929', label: 'Claude Sonnet 4.5',
      kind: 'version', context: 200_000,
      efforts: [] },
    { id: 'claude-sonnet-4-5-20250929[1m]', label: 'Claude Sonnet 4.5 (1M context)',
      kind: 'version', context: 1_000_000,
      efforts: [] },
  ]

  /**
   * Measured 2026-12-11 against codex-cli 0.177.1 (`pnpm dev:models`).
   * `codex-auto-review` answers `visibility: hide` and is not a model anybody chooses.
   */
  private static readonly codexConst: readonly AgentModelOption[] = [
    { id: 'gpt-6.2-sol', label: 'GPT-6.2-Sol',
      kind: 'version', context: 500_000,
      efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
      note: 'Fast, go-to model for coding and everyday work.' },
    { id: 'gpt-6.2-astra', label: 'GPT-6.2-Astra',
      kind: 'version', context: 272_000,
      efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
      note: 'Our most capable model for complex coding and professional work.' },
    { id: 'gpt-6.1-terra', label: 'GPT-6.1 Terra',
      kind: 'version', context: 500_000,
      efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
      note: 'Efficient model that excels at visual understanding and computer use.' },
    { id: 'gpt-6.1-sol', label: 'GPT-6.1-Sol',
      kind: 'version', context: 500_000,
      efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
      note: 'Previous generation model for coding and everyday work.' },
    { id: 'gpt-6-astra', label: 'GPT-6-Astra',
      kind: 'version', context: 272_000,
      efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
      note: 'Previous generation model for complex coding and professional work.' },
    { id: 'gpt-6-sol', label: 'GPT-6-Sol',
      kind: 'version', context: 272_000,
      efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
      note: 'Legacy model for coding and everyday work.' },
    { id: 'gpt-6-luna', label: 'GPT-6-Luna',
      kind: 'version', context: 272_000,
      efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
      note: 'Fast and affordable model for easier tasks.' },
    { id: 'gpt-5.6-luna', label: 'GPT-5.6-Luna',
      kind: 'version', context: 272_000,
      efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
      note: 'Legacy fast model for simpler tasks.' },
  ]

  /**
   * Measured 2026-11-21 against `agy models` (Antigravity CLI 1.5.14). `pnpm dev:models` reprints
   * this block; the free-text field beside the picker still accepts any custom or newly released id.
   */
  private static readonly antigravityConst: readonly AgentModelOption[] = [
    { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)', kind: 'version', context: 1_048_576, efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { id: 'gemini-4-neon-xhigh', label: 'Gemini 4 Neon (XHigh)', kind: 'version', context: 1_048_576, efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { id: 'gemini-4-neon-medium', label: 'Gemini 4 Neon (Medium)', kind: 'version', context: 1_048_576, efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { id: 'gemini-4-neon-low', label: 'Gemini 4 Neon (Low)', kind: 'version', context: 1_048_576, efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { id: 'gemini-4-argon-high', label: 'Gemini 4 Argon (High)', kind: 'version', context: 1_048_576, efforts: ['low', 'medium', 'high'] },
    { id: 'gemini-4-argon-medium', label: 'Gemini 4 Argon (Medium)', kind: 'version', context: 1_048_576, efforts: ['low', 'medium', 'high'] },
    { id: 'gemini-4-argon-low', label: 'Gemini 4 Argon (Low)', kind: 'version', context: 1_048_576, efforts: ['low', 'medium', 'high'] },
    { id: 'gemini-4-hydrogen-high', label: 'Gemini 4 Hydrogen (High)', kind: 'version', context: 1_048_576, efforts: ['low', 'medium', 'high', 'xhigh'] },
    { id: 'gemini-4-hydrogen-xhigh', label: 'Gemini 4 Hydrogen (XHigh)', kind: 'version', context: 1_048_576, efforts: ['low', 'medium', 'high', 'xhigh'] },
    { id: 'gemini-4-hydrogen-medium', label: 'Gemini 4 Hydrogen (Medium)', kind: 'version', context: 1_048_576, efforts: ['low', 'medium', 'high', 'xhigh'] },
    { id: 'gemini-4-hydrogen-low', label: 'Gemini 4 Hydrogen (Low)', kind: 'version', context: 1_048_576, efforts: ['low', 'medium', 'high', 'xhigh'] },
    { id: 'gemini-pro-orchestrator-neon', label: 'Orchestrator (Neon)', kind: 'version', context: 1_048_576, efforts: [] },
    { id: 'gemini-pro-orchestrator-g1-pro', label: 'Orchestrator (Argon)', kind: 'version', context: 1_048_576, efforts: [] },
    { id: 'gemini-3.8-flash-high', label: 'Gemini 3.8 Flash (High)', kind: 'version', context: 1_048_576, efforts: ['low', 'medium', 'high'] },
    { id: 'gemini-3.8-flash-medium', label: 'Gemini 3.8 Flash (Medium)', kind: 'version', context: 1_048_576, efforts: ['low', 'medium', 'high'] },
    { id: 'gemini-3.8-flash-low', label: 'Gemini 3.8 Flash (Low)', kind: 'version', context: 1_048_576, efforts: ['low', 'medium', 'high'] },
    { id: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 (High)', kind: 'version', context: 200_000, efforts: ['low', 'medium', 'high'] },
    { id: 'claude-opus-5-5-medium', label: 'Claude Opus 5.5 (Medium)', kind: 'version', context: 200_000, efforts: ['low', 'medium', 'high'] },
    { id: 'claude-opus-5-5-low', label: 'Claude Opus 5.5 (Low)', kind: 'version', context: 200_000, efforts: ['low', 'medium', 'high'] },
    { id: 'claude-sonnet-5-5-high', label: 'Claude Sonnet 5.5 (High)', kind: 'version', context: 200_000, efforts: ['low', 'medium', 'high'] },
    { id: 'claude-sonnet-5-5-medium', label: 'Claude Sonnet 5.5 (Medium)', kind: 'version', context: 200_000, efforts: ['low', 'medium', 'high'] },
    { id: 'claude-sonnet-5-5-low', label: 'Claude Sonnet 5.5 (Low)', kind: 'version', context: 200_000, efforts: ['low', 'medium', 'high'] },
    { id: 'gpt-oss-120b-medium', label: 'GPT-OSS 120B (Medium)', kind: 'version', context: 128_000, efforts: ['medium'] },
  ]
  private static readonly antigravityEffortsConst: readonly string[] = ['low', 'medium', 'high', 'xhigh', 'max']
  /**
   * Claude Code stores the last model picked inside it (`/model`) in `~/.claude/settings.json`
   * (`"model": "fable"`) and starts every later conversation on it when launched without `--model`,
   * so one Fable session turned every following Jamat Claude launch into Fable (measured 2026-12-11
   * against Claude Code 2.1.345).
   */
  private static readonly claudeLaunchDefaultConst = 'opus'
  /**
   * Codex stores the last model picked inside it (`/model`) in `~/.codex/config.toml` (`model = "..."`)
   * and starts every later conversation on it when launched without `-m` (measured 2026-12-11 against
   * codex-cli 0.177.1).
   */
  private static readonly codexLaunchDefaultConst = 'gpt-6.2-astra'
  /**
   * `agy` stores the last model a person picked inside it (`/model`) in its global `settings.json`
   * and starts every later conversation on it, so one Claude conversation turned every following
   * Jamat launch into Claude (measured 2026-12-06, CLI settings `"model": "Claude Opus 5.5 (High)"`).
   */
  private static readonly antigravityLaunchDefaultConst = 'gemini-4-neon-high'

  static optionsFor(agentId: AgentSettingsAgentId): readonly AgentModelOption[] {
    if (agentId === 'claude') return AgentModels.claudeConst
    else if (agentId === 'codex') return AgentModels.codexConst
    else if (agentId === 'antigravity') return AgentModels.antigravityConst
    else
      throw new Error(`Unknown agent: ${JSON.stringify(agentId satisfies never)}`)
  }

  /**
   * The model a new conversation starts on when neither the launch nor the settings name one.
   * Every agent CLI persists an in-session `/model` choice into its own global config file, so
   * Jamat always passes an explicit model flag on a founding launch.
   */
  static launchDefaultOf(agentId: AgentSettingsAgentId): string {
    if (agentId === 'claude') return AgentModels.claudeLaunchDefaultConst
    else if (agentId === 'codex') return AgentModels.codexLaunchDefaultConst
    else if (agentId === 'antigravity') return AgentModels.antigravityLaunchDefaultConst
    else
      throw new Error(`Unknown agent: ${JSON.stringify(agentId satisfies never)}`)
  }

  /** An exact id or nothing: a model that left the list simply shows no detail line. */
  static optionOf(agentId: AgentSettingsAgentId, id: string): AgentModelOption | undefined {
    return AgentModels.optionsFor(agentId).find((option) => option.id === id)
  }

  /**
   * What to offer when no model is chosen: the levels of this agent, in the order its own models
   * name them. The default the agent starts on is one of those models, and which one is its answer.
   */
  static effortsFor(agentId: AgentSettingsAgentId): readonly string[] {
    if (agentId === 'antigravity') return AgentModels.antigravityEffortsConst
    const levels: string[] = []
    for (const option of AgentModels.optionsFor(agentId))
      for (const effort of option.efforts)
        if (!levels.includes(effort)) levels.push(effort)
    return levels
  }
}
