import { lstatSync, readFileSync } from 'node:fs'
import { AtomicJsonFile } from '../../shared/atomicJsonFile'
import { ErrnoCode } from '../../shared/errnoCode'
import { JsonShape } from '../../shared/jsonShape'

interface ClaudeLogin {
  accountUuid: string
  emailAddress: string
  organizationUuid: string
  organizationName: string
}

/**
 * Claude Code asks before it continues a conversation that another account started. It offers to
 * remember the move only when the account now signed in knows the starting account in `knownAccounts`
 * of its own `.claude.json`, and each home records only its own logins there. Every Claude home Jamat
 * launches therefore learns the logins of the other homes, so a switch asks once per pair of accounts.
 */
export class ClaudeKnownAccounts {
  /** `files` are the `.claude.json` files of every Claude home; a file that is absent, linked or unreadable is skipped. */
  static sync(files: readonly string[]): void {
    const logins = files.flatMap(file => {
      const json = ClaudeKnownAccounts.read(file)
      const login = json === null ? null : ClaudeKnownAccounts.loginOf(json)
      return login === null ? [] : [login]
    })
    for (const file of files) {
      // Read again just before the write: Claude Code rewrites this file while its sessions run.
      const json = ClaudeKnownAccounts.read(file)
      if (json === null) continue
      const known = ClaudeKnownAccounts.withLogins({ ...JsonShape.record(json.knownAccounts) }, logins)
      if (known !== null) AtomicJsonFile.write(file, { ...json, knownAccounts: known })
    }
  }

  /** The entries extended by the missing logins, or null when every login is already known. Existing values are kept. */
  private static withLogins(known: Record<string, unknown>, logins: readonly ClaudeLogin[]): Record<string, unknown> | null {
    const result = { ...known }
    let changed = false
    for (const login of logins) {
      const entry = { ...JsonShape.record(result[login.accountUuid]) }
      const organizations = { ...JsonShape.record(entry.organizations) }
      if (typeof entry.emailAddress === 'string' && Object.hasOwn(organizations, login.organizationUuid)) continue
      result[login.accountUuid] = { ...entry,
        emailAddress: typeof entry.emailAddress === 'string' ? entry.emailAddress : login.emailAddress,
        organizations: { ...organizations, [login.organizationUuid]: organizations[login.organizationUuid] ?? login.organizationName } }
      changed = true
    }
    return changed ? result : null
  }

  private static loginOf(json: Record<string, unknown>): ClaudeLogin | null {
    const account = json.oauthAccount
    if (!JsonShape.isRecord(account)) return null
    const { accountUuid, emailAddress, organizationUuid, organizationName } = account
    if (typeof accountUuid !== 'string' || !accountUuid || typeof emailAddress !== 'string' || !emailAddress
      || typeof organizationUuid !== 'string' || !organizationUuid) return null
    return { accountUuid, emailAddress, organizationUuid, organizationName: typeof organizationName === 'string' ? organizationName : '' }
  }

  private static read(file: string): Record<string, unknown> | null {
    try {
      if (!lstatSync(file).isFile()) return null
      const value: unknown = JSON.parse(readFileSync(file, 'utf8'))
      return JsonShape.isRecord(value) ? value : null
    } catch (error) {
      if (ErrnoCode.of(error) === 'ENOENT' || error instanceof SyntaxError) return null
      throw error
    }
  }
}
