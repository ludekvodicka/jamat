/**
 * Identity of a Finish review draft (D15, S6). Contains zero Node imports so both main and web
 * renderers may import it cleanly as a type or pure value helper.
 */
export interface VersioningDraftIdentity {
  worktree: string
  /** The Finish actionId (or review version fallback). */
  attempt: string
  /** Base revision of the synced worktree (`facts.syncedAt.revision` or `rootBase`). */
  base: number
  /** SHA-256 over canonical sorted `review.selection` and sorted `[path, hash]` entries. */
  fingerprint: string
  repositories: readonly { mount: string; repository: string }[]
}

export class VersioningDraftIdentities {
  static same(left: VersioningDraftIdentity | undefined, right: VersioningDraftIdentity): boolean {
    if (left === undefined) return false
    if (left.worktree !== right.worktree || left.attempt !== right.attempt
      || left.base !== right.base || left.fingerprint !== right.fingerprint) return false
    if (left.repositories.length !== right.repositories.length) return false
    const a = VersioningDraftIdentities.normalizeRepositories(left.repositories)
    const b = VersioningDraftIdentities.normalizeRepositories(right.repositories)
    return a.every((entry, index) => entry === b[index])
  }

  static repositoryFor(identity: VersioningDraftIdentity | undefined, mount: string): string | undefined {
    if (identity === undefined) return undefined
    const target = VersioningDraftIdentities.normalizeMount(mount)
    return identity.repositories.find((row) => VersioningDraftIdentities.normalizeMount(row.mount) === target)?.repository
  }

  private static normalizeRepositories(rows: readonly { mount: string; repository: string }[]): string[] {
    return rows
      .map((row) => `${VersioningDraftIdentities.normalizeMount(row.mount)}\t${row.repository.replace(/\/+$/, '')}`)
      .sort()
  }

  private static normalizeMount(mount: string): string {
    return mount.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').toLowerCase()
  }
}
