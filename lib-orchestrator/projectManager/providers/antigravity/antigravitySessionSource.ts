import { existsSync } from 'node:fs'

import { AntigravityConfigHome } from '../../../shared/antigravityConfigHome'
import { PathCompare } from '../../../shared/pathCompare'
import type { ProviderSessionSummary } from '../../projectManagerApi.types'
import type { ProviderSessionSource } from '../providerContract.types'
import { type AntigravityConversationSummary, AntigravitySummariesDb } from './antigravitySummariesDb'

export interface AntigravitySessionSourceOptions {
  antigravityHome?: string
}

/**
 * Lists top-level Antigravity CLI conversations for a project and reports its latest activity from
 * `<antigravityHome>/conversation_summaries.db`.
 */
export class AntigravitySessionSource implements ProviderSessionSource {
  readonly agentId = 'antigravity' as const

  private readonly antigravityHome: string
  private cachedKey: string | null = null
  private cachedRows: readonly AntigravityConversationSummary[] = []

  constructor(options?: AntigravitySessionSourceOptions) {
    this.antigravityHome = AntigravityConfigHome.resolve(options?.antigravityHome)
  }

  async listProjectSessions(
    projectDir: string,
    options: { limit: number; signal?: AbortSignal },
  ): Promise<ProviderSessionSummary[]> {
    if (options.signal?.aborted) return []
    const target = PathCompare.comparable(projectDir)
    const rows = this.rows()
    const matching: ProviderSessionSummary[] = []
    for (const row of rows) {
      if (options.signal?.aborted) break
      if (row.parentConversationId !== null || row.nestingDepth > 0) continue
      if (!row.workspacePaths.some((path) => PathCompare.comparable(path) === target)) continue
      // Checked outside the DB cache because Purge removes disk files without modifying the read-only summaries DB (V22).
      if (!this.hasArtifacts(row.conversationId)) continue
      matching.push({
        agentId: 'antigravity',
        nativeSessionId: row.conversationId,
        title: row.title,
        firstUserMessage: row.preview,
        createdAt: row.createdAt,
        lastActivity: row.lastModifiedAt,
        active: row.active,
      })
    }
    return matching
      .sort((left, right) => right.lastActivity - left.lastActivity)
      .slice(0, options.limit)
  }

  async latestActivity(projectDir: string): Promise<number | null> {
    const target = PathCompare.comparable(projectDir)
    let latest: number | null = null
    for (const row of this.rows()) {
      if (row.parentConversationId !== null || row.nestingDepth > 0) continue
      if (!row.workspacePaths.some((path) => PathCompare.comparable(path) === target)) continue
      if (!this.hasArtifacts(row.conversationId)) continue
      if (latest === null || row.lastModifiedAt > latest) latest = row.lastModifiedAt
    }
    return latest
  }

  invalidate(): void {
    this.cachedKey = null
    this.cachedRows = []
  }

  private hasArtifacts(conversationId: string): boolean {
    return existsSync(AntigravityConfigHome.conversationDirectory(this.antigravityHome, conversationId))
      || existsSync(AntigravityConfigHome.conversationDbFile(this.antigravityHome, conversationId))
  }

  private rows(): readonly AntigravityConversationSummary[] {
    const key = AntigravitySummariesDb.statKey(this.antigravityHome)
    if (key === null) {
      this.cachedKey = null
      this.cachedRows = []
      return this.cachedRows
    }
    if (key === this.cachedKey) return this.cachedRows
    const rows = AntigravitySummariesDb.readAll(this.antigravityHome)
    this.cachedKey = key
    this.cachedRows = rows
    return rows
  }
}
