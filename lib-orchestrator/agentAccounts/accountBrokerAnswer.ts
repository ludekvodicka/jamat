import type { AccountView } from './agentAccountsApi.types'
import type { AccountBrokerAnswer, AccountBrokerProvider, AccountBrokerReason, AccountUsageCounts } from './accountBrokerApi.types'

/** Main's own login facts as the orchestrator knows them; the CLI side has none. */
export interface AccountBrokerMain { configDir: string | null; identityKey: string | null; tier: string | null }

/**
 * Builds and checks broker answers. Type imports only: the CLI links this file for its fallback
 * answers and the shape check, and nothing behind it.
 */
export class AccountBrokerAnswers {
  /** Also the pattern of an account id in `accounts report`, so neither needs shell quoting. */
  static readonly callerPatternConst = /^[A-Za-z0-9._-]{1,64}$/
  static readonly modelPatternConst = /^[A-Za-z0-9._:@/-]{1,128}$/
  static readonly maxModelsConst = 16
  static readonly providersConst = ['claude', 'antigravity', 'codex'] as const
  static readonly purposesConst = ['interactive', 'background'] as const
  static readonly reuseSecondsConst = 300
  static readonly fallbackReuseSecondsConst = 60
  /** A set credential variable overrides any profile, so every answer removes the provider's credential variables. */
  private static readonly claudeCredentialVariablesConst = ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN'] as const
  private static readonly antigravityCredentialVariablesConst = [
    'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_CLOUD_API_KEY', 'GOOGLE_APPLICATION_CREDENTIALS',
  ] as const
  private static readonly codexCredentialVariablesConst = [
    'OPENAI_API_KEY', 'CODEX_API_KEY', 'CODEX_ACCESS_TOKEN',
    'OPENAI_IDENTITY_TOKEN_FILE', 'OPENAI_FEDERATION_RULE_ID', 'OPENAI_WORKLOAD_IDENTITY_CONTEXT',
  ] as const
  private static readonly claudeHomeVariableConst = 'CLAUDE_CONFIG_DIR'
  private static readonly codexHomeVariableConst = 'CODEX_HOME'
  private static readonly codexSqliteHomeVariableConst = 'CODEX_SQLITE_HOME'

  static isProvider(value: unknown): value is AccountBrokerProvider {
    return typeof value === 'string' && (AccountBrokerAnswers.providersConst as readonly string[]).includes(value)
  }

  /**
   * Main: the home variable removed, because a caller started from a Jamat session inherits that
   * session's profile; set to the orchestrator's own home when it has one, which then is its Main.
   * Antigravity sets no variable and clears only its credential variables.
   */
  static mainEnv(mainConfigDir: string | null, provider: AccountBrokerProvider = 'claude'): AccountBrokerAnswer['env'] {
    switch (provider) {
      case 'claude':
        return mainConfigDir === null
          ? { set: {}, unset: [AccountBrokerAnswers.claudeHomeVariableConst, ...AccountBrokerAnswers.claudeCredentialVariablesConst] }
          : { set: { [AccountBrokerAnswers.claudeHomeVariableConst]: mainConfigDir }, unset: [...AccountBrokerAnswers.claudeCredentialVariablesConst] }
      case 'antigravity':
        return { set: {}, unset: [...AccountBrokerAnswers.antigravityCredentialVariablesConst] }
      case 'codex':
        return mainConfigDir === null
          ? { set: {}, unset: [AccountBrokerAnswers.codexHomeVariableConst, AccountBrokerAnswers.codexSqliteHomeVariableConst, ...AccountBrokerAnswers.codexCredentialVariablesConst] }
          : { set: { [AccountBrokerAnswers.codexHomeVariableConst]: mainConfigDir }, unset: [AccountBrokerAnswers.codexSqliteHomeVariableConst, ...AccountBrokerAnswers.codexCredentialVariablesConst] }
      default: throw new Error(`Unknown broker provider: ${JSON.stringify(provider)}`)
    }
  }

  static main(
    reason: AccountBrokerReason,
    main: AccountBrokerMain = { configDir: null, identityKey: null, tier: null },
    provider: AccountBrokerProvider = 'claude',
    providers?: readonly AccountBrokerProvider[],
  ): AccountBrokerAnswer {
    const fallback = reason !== 'chosen'
    return { brokerVersion: 1, provider, ...(providers === undefined ? {} : { providers: [...providers] }),
      account: { id: 'main', label: 'Main', identityKey: main.identityKey, tier: main.tier },
      env: AccountBrokerAnswers.mainEnv(main.configDir, provider), fallback, reason,
      reuseSeconds: fallback ? AccountBrokerAnswers.fallbackReuseSecondsConst : AccountBrokerAnswers.reuseSecondsConst }
  }

  static account(
    view: Pick<AccountView, 'accountId' | 'label' | 'identity' | 'capacity'>,
    set: Record<string, string>,
    provider: AccountBrokerProvider = 'claude',
    providers?: readonly AccountBrokerProvider[],
  ): AccountBrokerAnswer {
    return { brokerVersion: 1, provider, ...(providers === undefined ? {} : { providers: [...providers] }),
      account: { id: view.accountId, label: view.label, identityKey: view.identity?.key ?? null, tier: view.capacity?.tier ?? null },
      env: { set: { ...set }, unset: [...AccountBrokerAnswers.credentialVariablesOf(provider)] },
      fallback: false, reason: 'chosen', reuseSeconds: AccountBrokerAnswers.reuseSecondsConst }
  }

  /** A version 1 answer; members it does not know are allowed, any other version is no answer. */
  static is(value: unknown): value is AccountBrokerAnswer {
    if (!AccountBrokerAnswers.record(value) || value.brokerVersion !== 1 || !AccountBrokerAnswers.isProvider(value.provider)) return false
    if (value.providers !== undefined && (!Array.isArray(value.providers) || value.providers.length === 0
      || !value.providers.every(AccountBrokerAnswers.isProvider) || new Set(value.providers).size !== value.providers.length))
      return false
    const { account, env } = value
    if (!AccountBrokerAnswers.record(account) || typeof account.id !== 'string' || typeof account.label !== 'string'
      || !AccountBrokerAnswers.nullableString(account.identityKey) || !AccountBrokerAnswers.nullableString(account.tier)) return false
    if (!AccountBrokerAnswers.record(env) || !AccountBrokerAnswers.record(env.set)
      || !Object.values(env.set).every(item => typeof item === 'string')
      || !Array.isArray(env.unset) || !env.unset.every(item => typeof item === 'string')) return false
    return typeof value.fallback === 'boolean' && typeof value.reason === 'string'
      && typeof value.reuseSeconds === 'number' && Number.isFinite(value.reuseSeconds) && value.reuseSeconds >= 0
      && (value.reportCommand === undefined || typeof value.reportCommand === 'string')
  }

  private static credentialVariablesOf(provider: AccountBrokerProvider): readonly string[] {
    switch (provider) {
      case 'claude': return AccountBrokerAnswers.claudeCredentialVariablesConst
      case 'antigravity': return AccountBrokerAnswers.antigravityCredentialVariablesConst
      case 'codex': return AccountBrokerAnswers.codexCredentialVariablesConst
      default: throw new Error(`Unknown broker provider: ${JSON.stringify(provider)}`)
    }
  }

  /**
   * The per-model counters of Claude's result JSON (`modelUsage`, the same shape from `claude -p
   * --output-format json` and from the Agent SDK result); null when it holds no valid model.
   */
  static usageModels(result: unknown): Record<string, AccountUsageCounts> | null {
    if (!AccountBrokerAnswers.record(result) || !AccountBrokerAnswers.record(result.modelUsage)) return null
    const entries = Object.entries(result.modelUsage)
    if (entries.length === 0 || entries.length > AccountBrokerAnswers.maxModelsConst) return null
    const models: Record<string, AccountUsageCounts> = {}
    for (const [model, usage] of entries) {
      if (!AccountBrokerAnswers.modelPatternConst.test(model) || !AccountBrokerAnswers.record(usage)) return null
      const counts = [usage.inputTokens, usage.outputTokens, usage.cacheReadInputTokens, usage.cacheCreationInputTokens]
      if (!counts.every(AccountBrokerAnswers.count)) return null
      const [input, output, cacheRead, cacheWrite] = counts as number[]
      models[model] = { input: input!, output: output!, cacheRead: cacheRead!, cacheWrite: cacheWrite! }
    }
    return models
  }

  static count(value: unknown): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
  }

  private static record(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
  }

  private static nullableString(value: unknown): boolean {
    return value === null || typeof value === 'string'
  }
}
