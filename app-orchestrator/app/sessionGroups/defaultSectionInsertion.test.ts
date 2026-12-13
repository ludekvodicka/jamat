import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { ConfigStore } from '../../../lib-orchestrator/configStore/configStore'
import type { SessionGroupDefinition } from '../../../lib-orchestrator/clientApi/sessionsGroupsState'
import type { ShellSessionGroups } from '../../../lib-orchestrator/shared/shellPort.types'
import { SessionGroupsOperations } from './sessionGroupsOperations'
import { DefaultSectionInsertion } from './defaultSectionInsertion'

describe('app-orchestrator/app/sessionGroups/defaultSectionInsertion', () => {
  const storedConst: readonly SessionGroupDefinition[] = [
    { id: 'pinned', title: 'Pinned' }, { id: 'mine', title: 'Mine' }, { id: 'none', title: 'Sessions' },
  ]
  let root: string
  let logs: string[]
  let reports: string[]

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'jamat-v3-tickets-group-'))
    logs = []
    reports = []
  })
  afterEach(() => { rmSync(root, { recursive: true, force: true }) })

  const configFile = () => join(root, 'config.json')
  const markerFile = () => join(root, 'state', 'tickets-group-inserted.json')
  const stored = () => JSON.parse(readFileSync(configFile(), 'utf8')).sessionGroups as SessionGroupDefinition[]
  const storeList = (groups: readonly SessionGroupDefinition[]) =>
    writeFileSync(configFile(), JSON.stringify({ schemaVersion: 1, sessionGroups: groups }))

  function shellGroups(): ShellSessionGroups {
    return {
      assignments: () => [],
      onChanged: () => () => {},
      assign: async () => ({ ok: true, assignments: [] }),
    }
  }

  function insertion(section = 'tickets', configStore = ConfigStore.load(root, { snapshotsDirectory: join(root, 'snapshots'), report: (message) => reports.push(message) })): DefaultSectionInsertion {
    return new DefaultSectionInsertion({
      sections: new SessionGroupsOperations(configStore, shellGroups(), () => {}),
      section,
      markerFile: section === 'tickets' ? markerFile() : join(root, 'state', `${section}.json`),
      log: (message) => logs.push(message),
      report: (message) => reports.push(message),
    })
  }

  it('puts Tickets above Pinned in a stored list once and never again', async () => {
    storeList(storedConst)

    await insertion().start()

    expect(stored()).toEqual([{ id: 'tickets', title: 'Tickets & Plans' }, ...storedConst])
    expect(logs).toEqual(['session section tickets: added above Pinned in the stored session groups'])
    expect(reports).toEqual([])
    expect(existsSync(markerFile())).toBe(true)

    // The person hides Tickets afterwards; the next start leaves it hidden.
    storeList(storedConst)
    expect(await insertion().run()).toEqual({ ok: true, outcome: 'done-before' })
    expect(stored()).toEqual(storedConst)
  })

  it('puts Scheduled sessions between Tickets and Pinned, each section once by its own marker', async () => {
    storeList([{ id: 'tickets', title: 'Tickets & Plans' }, ...storedConst])
    await insertion().start()
    await insertion('scheduled-sessions').start()

    expect(stored()).toEqual([
      { id: 'tickets', title: 'Tickets & Plans' }, { id: 'scheduled-sessions', title: 'Scheduled sessions' }, ...storedConst,
    ])
    expect(reports).toEqual([])
    storeList(storedConst)
    expect(await insertion('scheduled-sessions').run()).toEqual({ ok: true, outcome: 'done-before' })
  })

  it('keeps a moved Tickets where it is and writes no config on the defaults', async () => {
    expect(await insertion().run()).toEqual({ ok: true, outcome: 'present' })
    expect(existsSync(configFile())).toBe(false)
    expect(existsSync(markerFile())).toBe(true)

    rmSync(markerFile())
    const moved = [{ id: 'pinned', title: 'Pinned' }, { id: 'tickets', title: 'Tickets' }, { id: 'none', title: 'Sessions' }]
    storeList(moved)
    const before = readFileSync(configFile(), 'utf8')
    expect(await insertion().run()).toEqual({ ok: true, outcome: 'present' })
    expect(readFileSync(configFile(), 'utf8')).toBe(before)
  })

  it('writes no marker and reports when the list cannot be saved, so the next start retries', async () => {
    storeList(storedConst)
    const latched = ConfigStore.load(root, { snapshotsDirectory: join(root, 'snapshots'), report: () => {} })
    latched.saveSection = () => ({ ok: false, code: 'config-latched', detail: 'config.json is latched' })

    await insertion('tickets', latched).start()

    expect(stored()).toEqual(storedConst)
    expect(existsSync(markerFile())).toBe(false)
    expect(reports).toEqual(['Session section tickets: insertion stopped, the next start tries again: config.json is latched'])
  })

  it('leaves a full list alone and marks it handled', async () => {
    const full = [...storedConst, ...Array.from({ length: 21 }, (_, index) => ({ id: `extra-${index}`, title: `Extra ${index}` }))]
    storeList(full)

    expect(await insertion().run()).toEqual({ ok: true, outcome: 'full' })
    expect(stored()).toEqual(full)
    expect(existsSync(markerFile())).toBe(true)
  })
})
