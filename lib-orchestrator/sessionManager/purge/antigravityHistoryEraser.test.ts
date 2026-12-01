import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { afterEach, describe, expect, it } from 'vitest'

import { ProviderTranscriptView } from '../../projectManager/providerTranscriptView'
import { AntigravityHistoryEraser } from './antigravityHistoryEraser'

describe('lib-orchestrator/sessionManager/purge/antigravityHistoryEraser', () => {
  const roots: string[] = []

  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
  })

  function seedSummariesDb(home: string, rows: Array<{ id: string; parent?: string; depth?: number }>): void {
    const db = new DatabaseSync(join(home, 'conversation_summaries.db'))
    db.exec(`CREATE TABLE conversation_summaries (
      conversation_id text PRIMARY KEY,
      title text NOT NULL DEFAULT '',
      preview text NOT NULL DEFAULT '',
      last_modified_time datetime NOT NULL,
      last_user_input_time datetime NOT NULL,
      workspace_uris text NOT NULL,
      status text NOT NULL DEFAULT '',
      not_fully_idle numeric NOT NULL DEFAULT 0,
      parent_conversation_id text NOT NULL DEFAULT '',
      nesting_depth integer NOT NULL DEFAULT 0,
      agent_name text NOT NULL DEFAULT ''
    )`)
    const insert = db.prepare(`INSERT INTO conversation_summaries
      (conversation_id, last_modified_time, last_user_input_time, workspace_uris, parent_conversation_id, nesting_depth)
      VALUES (?, '2026-11-29T10:00:00Z', '2026-11-29T10:00:00Z', '[]', ?, ?)`)
    for (const row of rows) insert.run(row.id, row.parent ?? '', row.depth ?? 0)
    db.close()
  }

  it('removes brain, conversation db (+ wal/shm), annotations, and depth-1/depth-2 children via injected summaries view while rejecting unsafe ids', async () => {
    const root = mkdtempSync(join(tmpdir(), 'jamat-agy-erase-'))
    roots.push(root)
    const parentId = '452a5365-fc15-4ac0-8947-f76a56cbf194'
    const child1Id = '11111111-1111-4111-8111-111111111111'
    const child2Id = '22222222-2222-4222-8222-222222222222'
    const unrelatedId = '33333333-3333-4333-8333-333333333333'

    seedSummariesDb(root, [
      { id: parentId },
      { id: child1Id, parent: parentId, depth: 1 },
      { id: child2Id, parent: child1Id, depth: 2 },
      { id: unrelatedId },
    ])

    mkdirSync(join(root, 'brain', parentId, '.system_generated', 'logs'), { recursive: true })
    writeFileSync(join(root, 'brain', parentId, '.system_generated', 'logs', 'transcript.jsonl'), '{}\n')
    mkdirSync(join(root, 'brain', child1Id), { recursive: true })
    // child2 has ONLY a conversation db and annotation (no brain/transcript.jsonl) - V5 requires erasing it too.
    mkdirSync(join(root, 'brain', unrelatedId), { recursive: true })
    mkdirSync(join(root, 'conversations'), { recursive: true })
    mkdirSync(join(root, 'annotations'), { recursive: true })
    writeFileSync(join(root, 'conversations', `${parentId}.db`), 'db')
    writeFileSync(join(root, 'conversations', `${parentId}.db-wal`), 'wal')
    writeFileSync(join(root, 'conversations', `${parentId}.db-shm`), 'shm')
    writeFileSync(join(root, 'conversations', `${child1Id}.db`), 'db')
    writeFileSync(join(root, 'conversations', `${child2Id}.db`), 'db')
    writeFileSync(join(root, 'conversations', `${unrelatedId}.db`), 'db')
    writeFileSync(join(root, 'annotations', `${parentId}.pbtxt`), 'ann')
    writeFileSync(join(root, 'annotations', `${child1Id}.pbtxt`), 'ann')
    writeFileSync(join(root, 'annotations', `${child2Id}.pbtxt`), 'ann')
    writeFileSync(join(root, 'annotations', `${unrelatedId}.pbtxt`), 'ann')

    const transcripts = new ProviderTranscriptView({ antigravityHome: root })
    const eraser = new AntigravityHistoryEraser({
      home: root,
      childrenOf: (id) => transcripts.antigravityChildIds(id),
    })
    const report = await eraser.erase({
      nativeSessionIds: [parentId, '../escape'],
      cwd: root,
      since: 0,
    })

    for (const id of [parentId, child1Id, child2Id]) {
      expect(existsSync(join(root, 'brain', id))).toBe(false)
      expect(existsSync(join(root, 'conversations', `${id}.db`))).toBe(false)
      expect(existsSync(join(root, 'conversations', `${id}.db-wal`))).toBe(false)
      expect(existsSync(join(root, 'conversations', `${id}.db-shm`))).toBe(false)
      expect(existsSync(join(root, 'annotations', `${id}.pbtxt`))).toBe(false)
    }
    // Unrelated conversation and read-only conversation_summaries.db stay intact.
    expect(existsSync(join(root, 'brain', unrelatedId))).toBe(true)
    expect(existsSync(join(root, 'conversations', `${unrelatedId}.db`))).toBe(true)
    expect(existsSync(join(root, 'annotations', `${unrelatedId}.pbtxt`))).toBe(true)
    expect(existsSync(join(root, 'conversation_summaries.db'))).toBe(true)

    expect(report.erased).toContain(join(root, 'brain', parentId))
    expect(report.erased).toContain(join(root, 'conversations', `${parentId}.db`))
    expect(report.erased).toContain(join(root, 'annotations', `${parentId}.pbtxt`))
    expect(report.erased).toContain(join(root, 'conversations', `${child2Id}.db`))
    expect(report.leftovers).toHaveLength(1)
    expect(report.leftovers[0]).toContain('../escape')
  })
})
