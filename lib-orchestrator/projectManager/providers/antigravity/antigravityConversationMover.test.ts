import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'

import { afterEach, describe, expect, it } from 'vitest'

import { AntigravityConversationMover } from './antigravityConversationMover'
import { ProtobufPaths } from './protobufPaths'

const fixtureDbConst = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'conversation-moved-workspace.db')

describe('AntigravityConversationMover', () => {
  const dirs: string[] = []

  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  function setup(id = 'conv-1') {
    const root = mkdtempSync(join(tmpdir(), 'jamat-v3-agy-move-'))
    dirs.push(root)
    const home = join(root, 'agy-home')
    const backups = join(root, 'agy-backups')
    mkdirSync(join(home, 'conversations'), { recursive: true })
    mkdirSync(join(home, 'presence'), { recursive: true })
    const dbFile = join(home, 'conversations', `${id}.db`)
    copyFileSync(fixtureDbConst, dbFile)
    return { root, home, backups, dbFile, id }
  }

  it('rewrites the fixture database in both tables, leaves no old URI, and passes integrity_check', async () => {
    const { home, backups, dbFile, id } = setup()
    const mover = new AntigravityConversationMover({
      antigravityHome: home,
      backupsDirectory: backups,
      isPresenceHeld: async () => false,
    })

    const res = await mover.move(id, 'Q:/probe/wt', 'Q:/probe/main')
    expect(res).toEqual({ kind: 'moved' })

    const db = new DatabaseSync(dbFile, { readOnly: true })
    try {
      const check = db.prepare('PRAGMA integrity_check').get() as Record<string, unknown>
      expect(Object.values(check)[0]).toBe('ok')
      for (const table of ['trajectory_metadata_blob', 'executor_metadata']) {
        const rows = db.prepare(`SELECT data FROM ${table}`).all() as Array<{ data: Uint8Array }>
        expect(rows.length).toBeGreaterThan(0)
        for (const row of rows) {
          expect(ProtobufPaths.containsBytes(row.data, 'file:///Q:/probe/wt')).toBe(false)
          expect(ProtobufPaths.containsBytes(row.data, 'file:///Q:/probe/main')).toBe(true)
        }
      }
    } finally { db.close() }
  })

  it('refuses before any write when the presence lock is held', async () => {
    const { home, backups, dbFile, id } = setup()
    const before = readFileSync(dbFile)
    const mover = new AntigravityConversationMover({
      antigravityHome: home,
      backupsDirectory: backups,
      isPresenceHeld: async () => true,
    })

    const res = await mover.move(id, 'Q:/probe/wt', 'Q:/probe/main')
    expect(res).toMatchObject({ kind: 'refused', fallback: 'linked-session' })
    expect(readFileSync(dbFile).equals(before)).toBe(true)
    expect(existsSync(backups)).toBe(false)
  })

  it('refuses when the old URI appears inside a longer string and leaves database bytes equal to backup', async () => {
    const { home, backups, dbFile, id } = setup()
    const db = new DatabaseSync(dbFile)
    db.prepare('INSERT INTO executor_metadata (idx, data) VALUES (?, ?)').run(
      1,
      ProtobufPaths.encodeStringField(1, 'file:///Q:/probe/wt/nested/file.ts'),
    )
    db.close()
    const before = readFileSync(dbFile)

    const mover = new AntigravityConversationMover({
      antigravityHome: home,
      backupsDirectory: backups,
      isPresenceHeld: async () => false,
    })
    const res = await mover.move(id, 'Q:/probe/wt', 'Q:/probe/main')
    expect(res).toMatchObject({ kind: 'refused', fallback: 'linked-session' })
    expect(readFileSync(dbFile).equals(before)).toBe(true)
  })

  it('restores the backup byte-for-byte when writing the second table fails', async () => {
    const { home, backups, dbFile, id } = setup()
    const before = readFileSync(dbFile)
    const mover = new AntigravityConversationMover({
      antigravityHome: home,
      backupsDirectory: backups,
      isPresenceHeld: async () => false,
      afterTableWrite: (table) => {
        if (table === 'executor_metadata') throw new Error('simulated disk error on second table')
      },
    })

    const res = await mover.move(id, 'Q:/probe/wt', 'Q:/probe/main')
    expect(res).toMatchObject({ kind: 'refused', fallback: 'linked-session' })
    if (res.kind === 'refused') expect(res.reason).toContain('simulated disk error')
    expect(readFileSync(dbFile).equals(before)).toBe(true)
  })

  it('removes backups older than 30 days on the next move', async () => {
    const { home, backups, id } = setup()
    mkdirSync(backups, { recursive: true })
    const now = 1_800_000_000_000
    const oldBackup = join(backups, 'old-1.db')
    const freshBackup = join(backups, 'fresh-1.db')
    writeFileSync(oldBackup, 'old')
    writeFileSync(freshBackup, 'fresh')
    const oldSec = (now - AntigravityConversationMover.backupRetentionMillisecondsConst - 60_000) / 1000
    const freshSec = (now - 60_000) / 1000
    utimesSync(oldBackup, oldSec, oldSec)
    utimesSync(freshBackup, freshSec, freshSec)

    const mover = new AntigravityConversationMover({
      antigravityHome: home,
      backupsDirectory: backups,
      isPresenceHeld: async () => false,
      now: () => now,
    })
    expect(await mover.move(id, 'Q:/probe/wt', 'Q:/probe/main')).toEqual({ kind: 'moved' })
    expect(existsSync(oldBackup)).toBe(false)
    expect(existsSync(freshBackup)).toBe(true)
  })
})
