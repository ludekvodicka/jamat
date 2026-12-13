/**
 * The environment of a driver process: the consumer's launch environment without any provider
 * credential, so a vendor runtime can only use the profile's subscription login (D3). The Claude
 * spawn hook applies it again, because an SDK may merge `process.env` back in.
 */
export class DriverEnvironment {
  /**
   * Compared case-folded. `CLAUDE_CODE_OAUTH_TOKEN` is here too, so the profile's own login decides
   * which subscription runs; the three `OPENAI_*` identity names are the ones
   * `CodexProfileConfiguration.inspect` already removes for Codex.
   */
  static readonly providerKeysConst = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'OPENAI_API_KEY',
    'CODEX_API_KEY', 'CODEX_ACCESS_TOKEN', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_CLOUD_API_KEY',
    'GOOGLE_APPLICATION_CREDENTIALS', 'OPENAI_IDENTITY_TOKEN_FILE', 'OPENAI_FEDERATION_RULE_ID',
    'OPENAI_WORKLOAD_IDENTITY_CONTEXT'] as const

  static of(env: Readonly<Record<string, string | undefined>>): Record<string, string> {
    const removed = new Set<string>(DriverEnvironment.providerKeysConst)
    const kept: Record<string, string> = {}
    for (const [name, value] of Object.entries(env))
      if (value !== undefined && !removed.has(name.toUpperCase())) kept[name] = value
    return kept
  }
}
