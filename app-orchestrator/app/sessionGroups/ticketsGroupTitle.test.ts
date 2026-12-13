import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { ConfigStore } from '../../../lib-orchestrator/configStore/configStore'
import type { SessionGroupDefinition } from '../../../lib-orchestrator/clientApi/sessionsGroupsState'
import { SessionGroupsOperations } from './sessionGroupsOperations'
import { TicketsGroupTitle } from './ticketsGroupTitle'

describe('app-orchestrator/app/sessionGroups/ticketsGroupTitle', () => {
  let root: string
  let logs: string[]
  let reports: string[]
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'jamat-v3-tickets-title-')); logs = []; reports = [] })
  afterEach(() => { rmSync(root, { recursive: true, force: true }) })

  const configFile = () => join(root, 'config.json')
  const markerFile = () => join(root, 'state', 'tickets-group-titled.json')
  const stored = () => JSON.parse(readFileSync(configFile(), 'utf8')).sessionGroups as SessionGroupDefinition[]
  const storeList = (groups: readonly SessionGroupDefinition[]) => writeFileSync(configFile(), JSON.stringify({ schemaVersion: 1, sessionGroups: groups }))
  const title = () => new TicketsGroupTitle({
    sections: new SessionGroupsOperations(ConfigStore.load(root, { snapshotsDirectory: join(root, 'snapshots'), report: (m) => reports.push(m) }),
      { assignments: () => [], onChanged: () => () => {}, assign: async () => ({ ok: true, assignments: [] }) }, () => {}),
    markerFile: markerFile(), log: (m) => logs.push(m), report: (m) => reports.push(m) })

  it('renames a stored Tickets once and writes the marker', async () => {
    storeList([{ id: 'tickets', title: 'Tickets' }, { id: 'pinned', title: 'Pinned' }, { id: 'none', title: 'Sessions' }])
    await title().start()
    expect(stored()[0]).toEqual({ id: 'tickets', title: 'Tickets & Plans' })
    expect(logs).toEqual(['tickets section title: renamed Tickets to Tickets & Plans in the stored session groups'])
    expect(existsSync(markerFile())).toBe(true)
    storeList([{ id: 'tickets', title: 'Tickets' }, { id: 'none', title: 'Sessions' }])
    expect(await title().run()).toEqual({ ok: true, outcome: 'done-before' })
    expect(stored()[0]).toEqual({ id: 'tickets', title: 'Tickets' })
  })

  it('keeps a title the person chose and a removed section, and writes the marker', async () => {
    storeList([{ id: 'tickets', title: 'My queue' }, { id: 'none', title: 'Sessions' }])
    expect(await title().run()).toEqual({ ok: true, outcome: 'kept' })
    expect(stored()[0]).toEqual({ id: 'tickets', title: 'My queue' })
    rmSync(markerFile())
    storeList([{ id: 'none', title: 'Sessions' }])
    expect((await title().run()).ok).toBe(true)
    expect(stored()).toEqual([{ id: 'none', title: 'Sessions' }])
    expect(existsSync(markerFile())).toBe(true)
  })
})
