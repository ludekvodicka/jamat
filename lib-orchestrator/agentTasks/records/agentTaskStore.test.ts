import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { AgentTaskSpecCheck } from '../agentTaskSpecCheck'
import { FakeDriver } from '../fixtures/fakeDriver'
import { AgentTaskStore, type AgentTaskRecord } from './agentTaskStore'

const day = 86_400_000
const now = 100 * day

function recordOf(taskId: string, overrides: Partial<AgentTaskRecord> = {}): AgentTaskRecord {
  return {
    schemaVersion: 1, taskId, spec: FakeDriver.spec(), token: 'a'.repeat(64), state: 'completed', nativeSessionId: 'n1', cliVersion: '2.1.337',
    createdAt: now - day, updatedAt: now - day, endedAt: now - day, pending: [], decisions: [], outcome: { kind: 'completed', result: null },
    answered: {}, ...overrides,
  }
}

function place(directory: string, taskId: string, content: string): void {
  mkdirSync(join(directory, taskId), { recursive: true })
  writeFileSync(join(directory, taskId, 'task.json'), content)
}

describe('AgentTaskStore', () => {
  it('loads a running record with a pending question as interrupted and keeps the question', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'agent-task-store-'))
    const question = { kind: 'question' as const, requestId: 'q1', at: now - 10, text: 'Keep mine?' }
    place(directory, 't1', JSON.stringify(recordOf('t1', { state: 'running', endedAt: null, outcome: null, pending: [question] })))
    const store = new AgentTaskStore(directory, () => undefined, () => now)
    const loaded = await store.load()
    expect(loaded.interrupted).toEqual(['t1'])
    expect(loaded.records[0]).toMatchObject({ state: 'interrupted', outcome: { kind: 'interrupted' }, endedAt: now, pending: [question] })
    expect(JSON.parse(readFileSync(join(directory, 't1', 'task.json'), 'utf8'))).toMatchObject({ state: 'interrupted' })
  })

  it('removes ended records of 31 days with their folder and keeps those of 29', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'agent-task-store-'))
    place(directory, 'old', JSON.stringify(recordOf('old', { endedAt: now - 31 * day })))
    writeFileSync(join(directory, 'old', 'events.jsonl'), '{}\n')
    place(directory, 'young', JSON.stringify(recordOf('young', { endedAt: now - 29 * day })))
    const loaded = await new AgentTaskStore(directory, () => undefined, () => now).load()
    expect(loaded.records.map((record) => record.taskId)).toEqual(['young'])
    expect(loaded.removed).toBe(1)
    expect(existsSync(join(directory, 'old'))).toBe(false)
  })

  it('moves an unreadable record aside, leaves an unknown version unread, and loads the rest', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'agent-task-store-'))
    place(directory, 'broken', '{ "taskId": ')
    place(directory, 'future', JSON.stringify({ ...recordOf('future'), schemaVersion: 2 }))
    place(directory, 'fine', JSON.stringify(recordOf('fine')))
    const said: string[] = []
    const loaded = await new AgentTaskStore(directory, (message) => said.push(message), () => now).load()
    expect(loaded.records.map((record) => record.taskId)).toEqual(['fine'])
    expect(readdirSync(join(directory, 'broken'))).toEqual(['task.json.damaged-1970-04-11'])
    expect(existsSync(join(directory, 'future', 'task.json'))).toBe(true)
    expect(said.join('\n')).toContain('schemaVersion 2')
    expect(said.join('\n')).toContain('kept as')
  })

  it('writes the records of one task in order', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'agent-task-store-'))
    const store = new AgentTaskStore(directory, () => undefined, () => now)
    void store.write(recordOf('t1', { state: 'running', endedAt: null }))
    void store.write(recordOf('t1', { state: 'completed' }))
    await store.flush()
    expect(JSON.parse(readFileSync(join(directory, 't1', 'task.json'), 'utf8')).state).toBe('completed')
  })

  it('loads nothing from a directory that does not exist', async () => {
    const loaded = await new AgentTaskStore(join(tmpdir(), 'agent-task-store-none', String(Math.random())), () => undefined).load()
    expect(loaded).toEqual({ records: [], interrupted: [], removed: 0 })
  })

  it('loads legacy solve-wait records written with a shell allowList and refuses starting new solve-wait tasks', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'agent-task-store-legacy-'))
    const legacy = recordOf('legacy-solve', {
      spec: {
        ...FakeDriver.spec(),
        kind: 'solve-wait',
        policy: { shell: { allowList: { declaredCommands: ['pnpm test'] } } as unknown as 'ask', writes: 'any', approvals: 'ask' },
      },
    })
    place(directory, 'legacy-solve', JSON.stringify(legacy))
    const loaded = await new AgentTaskStore(directory, () => undefined, () => now).load()
    expect(loaded.records).toHaveLength(1)
    expect(loaded.records[0]?.spec.kind).toBe('solve-wait')
    expect(AgentTaskSpecCheck.problemOf(loaded.records[0]!.spec, FakeDriver.allCapabilitiesConst))
      .toMatchObject({ error: 'invalid-spec', detail: expect.stringContaining('visible terminal') })
  })
})
