import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { AccountBrokerProvider, AccountBrokerRequest } from '../../../lib-orchestrator/agentAccounts/accountBrokerApi.types'

/**
 * The broker commands of this instance (`docs/architecture/account-broker.md`). They run the wrapper
 * through the skill link, the one path that survives a new package, and name this instance
 * explicitly, so discovery picks it even when the link belongs to another installation.
 */
export class AccountBrokerCommand {
  /** The command a client configures; null when the wrapper is not on disk, because the skill link is missing. */
  static of(claudeSkillRoot: string, configIdentity: string, channel: string): string | null {
    const prefix = AccountBrokerCommand.prefix(claudeSkillRoot, configIdentity, channel)
    return prefix === null ? null : `${prefix} accounts pick --caller {caller} --purpose {purpose}`
  }

  /**
   * The `accounts report` line an answer carries. Caller and account id match the broker's id
   * pattern, so the line needs no quoting. Adds `--provider` only for a non-Claude answer so older
   * instances never see it.
   */
  static report(
    claudeSkillRoot: string,
    configIdentity: string,
    channel: string,
    request: AccountBrokerRequest,
    accountId: string,
    provider: AccountBrokerProvider = 'claude',
  ): string | null {
    const prefix = AccountBrokerCommand.prefix(claudeSkillRoot, configIdentity, channel)
    if (prefix === null) return null
    return `${prefix} accounts report --caller ${request.caller} --purpose ${request.purpose} --account ${accountId}${AccountBrokerCommand.providerFlag(provider)}`
  }

  private static providerFlag(provider: AccountBrokerProvider): string {
    switch (provider) {
      case 'claude': return ''
      case 'antigravity':
      case 'codex': return ` --provider ${provider}`
      default: throw new Error(`Unknown broker provider: ${JSON.stringify(provider)}`)
    }
  }

  private static prefix(claudeSkillRoot: string, configIdentity: string, channel: string): string | null {
    const wrapper = join(claudeSkillRoot, 'appjamat-v3', 'scripts', 'jamat-v3.mjs')
    if (!existsSync(wrapper)) return null
    return `node "${wrapper.replaceAll('\\', '/')}" --config-identity ${configIdentity} --channel ${channel}`
  }
}
