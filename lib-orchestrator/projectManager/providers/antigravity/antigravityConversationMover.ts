import { closeSync, existsSync, openSync, readSync } from 'node:fs'
import { copyFile, mkdir, readdir, stat, unlink } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'

import { AntigravityConfigHome } from '../../../shared/antigravityConfigHome'
import { ErrnoCode } from '../../../shared/errnoCode'
import { ErrorText } from '../../../shared/errorText'
import type { ConversationMoveResult, ProviderConversationMover } from '../providerContract.types'
import { ProtobufPaths } from './protobufPaths'

export interface AntigravityConversationMoverOptions {
  /** Override `~/.gemini/antigravity-cli` for tests. */
  antigravityHome?: string
  /** Where pre-rewrite database backups are stored for 30 days. */
  backupsDirectory: string
  /** Test seam for presence lock probing. */
  isPresenceHeld?: (conversationId: string, lockFile: string) => Promise<boolean>
  /** Test seam invoked after rewriting each table inside the transaction. */
  afterTableWrite?: (table: string) => void
  now?: () => number
}

/**
 * Rewrites the workspace URI in an Antigravity (`agy`) conversation database (`conversations/<id>.db`)
 * so resuming with `agy --conversation <id>` runs in the main copy with the same history (D12).
 *
 * Safety contract:
 * 1. Refuses if `presence/<id>.lock` is held by a live `agy` process.
 * 2. Keeps a 30-day backup under `backupsDirectory` before touching the database.
 * 3. Rewrites only exact protobuf leaves in `trajectory_metadata_blob` and `executor_metadata` in one SQLite transaction.
 * 4. Verifies `PRAGMA integrity_check`, zero remaining old URI occurrences and at least one new URI occurrence.
 * 5. Restores the backup byte-for-byte on any failure and returns a refusal offering the linked-session fallback.
 */
export class AntigravityConversationMover implements ProviderConversationMover {
  static readonly backupRetentionMillisecondsConst = 30 * 24 * 60 * 60 * 1000
  private static readonly tablesConst = [
    { table: 'trajectory_metadata_blob', keyColumn: 'id' },
    { table: 'executor_metadata', keyColumn: 'idx' },
  ] as const

  readonly agentId = 'antigravity' as const
  private readonly antigravityHome: string | undefined
  private readonly backupsDirectory: string
  private readonly isPresenceHeld: (conversationId: string, lockFile: string) => Promise<boolean>
  private readonly afterTableWrite: ((table: string) => void) | undefined
  private readonly now: () => number

  constructor(options: AntigravityConversationMoverOptions) {
    this.antigravityHome = options.antigravityHome
    this.backupsDirectory = options.backupsDirectory
    this.isPresenceHeld = options.isPresenceHeld ?? AntigravityConversationMover.defaultPresenceHeld
    this.afterTableWrite = options.afterTableWrite
    this.now = options.now ?? Date.now
  }

  async move(conversationId: string, fromDir: string, toDir: string): Promise<ConversationMoveResult> {
    const lockFile = AntigravityConfigHome.presenceLockFile(this.antigravityHome, conversationId)
    if (await this.isPresenceHeld(conversationId, lockFile))
      return AntigravityConversationMover.refused('The agy conversation is still open (presence lock is held)')
    const dbFile = AntigravityConfigHome.conversationDbFile(this.antigravityHome, conversationId)
    if (!existsSync(dbFile))
      return AntigravityConversationMover.refused(`agy conversation database does not exist: ${dbFile}`)

    const fromUri = AntigravityConversationMover.fileUri(fromDir)
    const toUri = AntigravityConversationMover.fileUri(toDir)
    if (fromUri === toUri) return { kind: 'unchanged' }

    await this.pruneOldBackups()
    const backupFile = await this.createBackup(conversationId, dbFile)

    let db: DatabaseSync | null = null
    try {
      db = new DatabaseSync(dbFile)
      db.exec('BEGIN IMMEDIATE')
      try {
        for (const { table, keyColumn } of AntigravityConversationMover.tablesConst) {
          const rows = db.prepare(`SELECT ${keyColumn} AS row_key, data FROM ${table}`).all() as Array<{ row_key: string | number; data: Uint8Array | null }>
          const update = db.prepare(`UPDATE ${table} SET data = ? WHERE ${keyColumn} = ?`)
          for (const row of rows) {
            if (!(row.data instanceof Uint8Array)) continue
            const rewritten = ProtobufPaths.replaceLeaf(row.data, fromUri, toUri)
            if (rewritten.replaced > 0) update.run(rewritten.blob, row.row_key)
          }
          this.afterTableWrite?.(table)
        }
        db.exec('COMMIT')
      } catch (inner) {
        try { db.exec('ROLLBACK') } catch {}
        throw inner
      }
      db.close()
      db = null

      AntigravityConversationMover.verifyDatabase(dbFile, fromUri, toUri)
      return { kind: 'moved' }
    } catch (error: unknown) {
      if (db !== null) try { db.close() } catch {}
      await copyFile(backupFile, dbFile)
      return AntigravityConversationMover.refused(`agy conversation move refused: ${ErrorText.of(error)}`)
    }
  }

  private static verifyDatabase(dbFile: string, fromUri: string, toUri: string): void {
    const db = new DatabaseSync(dbFile, { readOnly: true })
    try {
      const check = db.prepare('PRAGMA integrity_check').get() as Record<string, unknown> | undefined
      const integrity = check ? Object.values(check)[0] : undefined
      if (integrity !== 'ok') throw new Error(`SQLite integrity_check failed: ${String(integrity)}`)
      let foundNew = false
      for (const { table } of AntigravityConversationMover.tablesConst) {
        const rows = db.prepare(`SELECT data FROM ${table}`).all() as Array<{ data: Uint8Array | null }>
        for (const row of rows) {
          if (!(row.data instanceof Uint8Array)) continue
          if (ProtobufPaths.containsBytes(row.data, fromUri))
            throw new Error(`Old workspace URI remained in ${table} after rewrite`)
          if (ProtobufPaths.containsBytes(row.data, toUri)) foundNew = true
        }
      }
      if (!foundNew) throw new Error('Rewritten agy database contains no reference to the main copy workspace URI')
    } finally {
      db.close()
    }
  }

  private async createBackup(conversationId: string, dbFile: string): Promise<string> {
    await mkdir(this.backupsDirectory, { recursive: true })
    const safeId = conversationId.replace(/[^A-Za-z0-9_-]/g, '_')
    const backupFile = join(this.backupsDirectory, `${safeId}-${this.now()}.db`)
    await copyFile(dbFile, backupFile)
    return backupFile
  }

  private async pruneOldBackups(): Promise<void> {
    if (!existsSync(this.backupsDirectory)) return
    const cutoff = this.now() - AntigravityConversationMover.backupRetentionMillisecondsConst
    const entries = await readdir(this.backupsDirectory).catch(() => [] as string[])
    for (const entry of entries) {
      if (!entry.endsWith('.db')) continue
      const fullPath = join(this.backupsDirectory, entry)
      const info = await stat(fullPath).catch(() => null)
      if (info !== null && info.isFile() && info.mtimeMs < cutoff)
        await unlink(fullPath).catch(() => undefined)
    }
  }

  static fileUri(dir: string): string {
    return pathToFileURL(resolve(dir)).href.replace(/\/+$/, '')
  }

  /**
   * Probes whether `agy` still holds an OS lock on `presence/<id>.lock` (E4).
   * On Windows, the 0-byte lock file stays on disk after exit, while a live `agy` holds a byte-range
   * lock that makes reading the opened descriptor fail with `EBUSY`.
   */
  private static async defaultPresenceHeld(_conversationId: string, lockFile: string): Promise<boolean> {
    let fd: number | null = null
    try {
      fd = openSync(lockFile, 'r+')
      const probe = Buffer.alloc(1)
      readSync(fd, probe, 0, 1, 0)
      return false
    } catch (error: unknown) {
      const code = ErrnoCode.of(error)
      if (code === 'ENOENT') return false
      if (code === 'EBUSY' || code === 'EACCES' || code === 'EPERM' || code === 'EAGAIN' || code === 'EWOULDBLOCK')
        return true
      return true
    } finally {
      if (fd !== null) try { closeSync(fd) } catch {}
    }
  }

  private static refused(reason: string): ConversationMoveResult {
    return { kind: 'refused', reason, fallback: 'linked-session' }
  }
}
