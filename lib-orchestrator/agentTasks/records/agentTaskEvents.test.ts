import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { AgentTaskEventLog } from './agentTaskEvents'

function logIn(): { log: AgentTaskEventLog; file: string } {
  const file = join(mkdtempSync(join(tmpdir(), 'agent-task-events-')), 't1', 'events.jsonl')
  return { log: new AgentTaskEventLog(file, () => undefined), file }
}

describe('AgentTaskEventLog', () => {
  it('keeps the newest 2,000 of 2,100 events behind one truncated event, on disk too', async () => {
    const { log, file } = logIn()
    for (let index = 0; index < 2_100; index += 1) log.append({ kind: 'text', text: `line ${index}` }, index)
    const all = log.read(0, 5_000)
    expect(all).toHaveLength(2_001)
    expect(all[0]).toEqual({ seq: 100, at: 99, kind: 'truncated', dropped: 100 })
    expect(all[1]?.seq).toBe(101)
    await log.flush()
    const reopened = await AgentTaskEventLog.open(file, () => undefined)
    expect(reopened.read(0, 5_000)).toEqual(all)
    expect(reopened.lastSequence).toBe(2_100)
  })

  it('reads a page after a sequence number', () => {
    const { log } = logIn()
    for (let index = 0; index < 100; index += 1) log.append({ kind: 'text', text: `${index}` }, index)
    const page = log.read(40, 256)
    expect(page[0]?.seq).toBe(41)
    expect(page).toHaveLength(60)
    expect(log.read(40, 10)).toHaveLength(10)
  })

  it('drops the oldest past 4 MiB', () => {
    const { log } = logIn()
    const big = 'x'.repeat(1024 * 1024)
    for (let index = 0; index < 5; index += 1) log.append({ kind: 'text', text: big }, index)
    const all = log.read(0, 100)
    expect(all[0]).toMatchObject({ kind: 'truncated', dropped: 2 })
    expect(all).toHaveLength(4)
  })

  it('appends in batches and skips a torn last line when it opens', async () => {
    const { log, file } = logIn()
    log.append({ kind: 'text', text: 'a' }, 1)
    log.append({ kind: 'thinking', text: 'b' }, 2)
    await log.flush()
    log.append({ kind: 'state', state: 'completed' }, 3)
    await log.flush()
    expect(readFileSync(file, 'utf8').trim().split('\n')).toHaveLength(3)
    const { appendFileSync } = await import('node:fs')
    appendFileSync(file, '{"seq":4,"at"')
    const recovered = await AgentTaskEventLog.open(file, () => undefined)
    expect(recovered.read(0, 10).map((event) => event.seq)).toEqual([1, 2, 3])
    recovered.append({ kind: 'state', state: 'interrupted' }, 4)
    await recovered.flush()
    const reloaded = await AgentTaskEventLog.open(file, () => undefined)
    expect(reloaded.read(0, 10).map((event) => event.seq)).toEqual([1, 2, 3, 4])
    expect(reloaded.read(0, 10)[3]).toEqual({ seq: 4, at: 4, kind: 'state', state: 'interrupted' })
    expect(reloaded.lastSequence).toBe(4)
  })

  it('rewrites cleanly when a recovered log lacks a trailing newline', async () => {
    const { log, file } = logIn()
    log.append({ kind: 'text', text: 'first' }, 1)
    await log.flush()
    const { writeFileSync } = await import('node:fs')
    writeFileSync(file, readFileSync(file, 'utf8').trimEnd())
    const recovered = await AgentTaskEventLog.open(file, () => undefined)
    recovered.append({ kind: 'state', state: 'interrupted' }, 2)
    await recovered.flush()
    const reloaded = await AgentTaskEventLog.open(file, () => undefined)
    expect(reloaded.read(0, 10).map((event) => event.seq)).toEqual([1, 2])
    expect(reloaded.lastSequence).toBe(2)
  })
})
