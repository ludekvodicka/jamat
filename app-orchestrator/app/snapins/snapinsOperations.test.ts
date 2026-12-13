import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { SnapinsManager } from '../../../lib-orchestrator/snapins/snapinsManager'
import { RegistryBench } from '../remoteControl/fixtures/registryBench'
import { SnapinsOperations, type SnapinOpener } from './snapinsOperations'
import { ConfigStore } from '../../../lib-orchestrator/configStore/configStore'
import { BuiltInSnapins } from '../../../lib-orchestrator/snapins/builtInSnapinsView'
import { SnapinsSettingsSection } from './snapinsSettingsSection'
import { PathCompare } from '../../../lib-orchestrator/shared/pathCompare'

describe('SnapinsOperations', () => {
  it('registers local reads and writes and returns the empty catalog and unknown-kind refusal', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'snapins-ops-'))
    const manager = new SnapinsManager({ definitions: [], directory, onChanged: vi.fn(), report: vi.fn(),
      settings: () => ({ limit: 4, agents: ['claude'], workerPrompts: {}, kinds: {} }),
      ports: {} as ConstructorParameters<typeof SnapinsManager>[0]['ports'] })
    try {
      const bench = new RegistryBench()
      new SnapinsOperations(manager, ConfigStore.load(directory), async () => { throw new Error('must not open') }).register(bench.registry)
      expect(await bench.call('snapins.list')).toEqual({ ok: true, value: { kinds: [] } })
      expect(await bench.call('snapins.view', { kind: 'gone' })).toMatchObject({ ok: false, error: { data: { sourceCode: 'unknown-kind' } } })
      expect(bench.registry.isWrite('snapins.press')).toBe(true)
      expect(await bench.call('snapins.press', { kind: 'gone', actionId: 'shared.refresh', extra: true })).toMatchObject({ ok: false })
      const wake = vi.spyOn(manager, 'wake').mockImplementation(() => {})
      expect(await bench.call('snapins.passWake', {})).toMatchObject({ ok: false })
      expect(await bench.call('snapins.passWake', { passDirectory: directory })).toEqual({ ok: true, value: { woken: true } })
      expect(wake).toHaveBeenCalledOnce()
      expect(bench.registry.isWrite('sessions.items')).toBe(true)
      expect(bench.registry.isWrite('sessions.deliver')).toBe(true)
      const itemsOf = vi.spyOn(manager, 'itemsOf').mockReturnValue({ ok: false, code: 'no-attempt', detail: 'none' })
      expect(await bench.call('sessions.items', { sessionId: 's1' })).toMatchObject({ ok: false, error: { data: { sourceCode: 'no-attempt' } } })
      itemsOf.mockReturnValue({ ok: true, value: null })
      expect(await bench.call('sessions.items', { sessionId: 's1' })).toEqual({ ok: true, value: { items: null } })
      const items = { path: 'p', set: ['U1'], delivered: ['U1'], applied: [] }
      const deliver = vi.spyOn(manager, 'deliver').mockResolvedValue({ ok: true, value: items })
      expect(await bench.call('sessions.deliver', { sessionId: 's1', items: ['U1'] })).toEqual({ ok: true, value: { items } })
      expect(deliver).toHaveBeenCalledWith('s1', ['U1'])
      const setItems = vi.spyOn(manager, 'setItems').mockResolvedValue({ ok: true, value: items })
      await bench.call('sessions.items', { sessionId: 's1', set: { ids: ['U1'], path: 'Q:/p.md' } })
      expect(setItems).toHaveBeenCalledWith('s1', { ids: ['U1'], path: 'Q:/p.md' })
    } finally {
      await manager.stop()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('reads defaults and built-in project fields, validates saves, preserves unknown values and wakes', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'snapins-settings-'))
    const projectPath = join(directory, 'project')
    await mkdir(join(projectPath, '.aidocs/review-todos'), { recursive: true })
    const config = ConfigStore.load(directory, { snapshotsDirectory: join(directory, 'snapshots') })
    const manager = new SnapinsManager({ definitions: BuiltInSnapins.all(), directory, onChanged: vi.fn(), report: vi.fn(),
      settings: () => config.readSection(SnapinsSettingsSection.spec),
      ports: { projects: { projects: async () => [{ categoryId: 'code', categoryPath: directory, projectPath }] } } as ConstructorParameters<typeof SnapinsManager>[0]['ports'] })
    const wake = vi.spyOn(manager, 'wake').mockImplementation(() => {})
    const bench = new RegistryBench()
    new SnapinsOperations(manager, config, async () => { throw new Error('must not open') }).register(bench.registry)
    try {
      const defaults = config.readSection(SnapinsSettingsSection.spec)
      expect(await bench.call('snapins.settings.get')).toMatchObject({ ok: true, value: { settings: defaults,
        kinds: [{ kind: 'tickets', title: 'Tickets', fields: [] }, { kind: 'plans', title: 'Plans and tasks', fields: [] }, { kind: 'review-todos', fields: [{ kind: 'choicePerRow', id: 'modes', rows: [{ key: PathCompare.comparable(projectPath), value: 'wt' }] }] },
          { kind: 'perfStalls', fields: [
            { kind: 'text', id: 'targetProjectDirectory', value: '' },
            { kind: 'number', id: 'selfMsPerActiveHour', value: 1_000, min: 0, max: 1_000_000_000 },
            { kind: 'number', id: 'maxSpanMs', value: 2_000, min: 0, max: 1_000_000_000 },
          ] }] } })
      for (const limit of [0, 33]) {
        expect(await bench.call('snapins.settings.save', { settings: { ...defaults, limit } })).toMatchObject({ ok: false, error: { data: { sourceCode: 'invalid-settings' } } })
        expect(config.readSection(SnapinsSettingsSection.spec).limit).toBe(4)
      }
      expect(await bench.call('snapins.settings.save', { settings: { ...defaults, workerPrompts: { claude: 'work' } } }))
        .toMatchObject({ ok: false, error: { detail: expect.stringContaining('claude'), data: { sourceCode: 'invalid-settings' } } })
      expect(await bench.call('snapins.settings.save', { settings: { ...defaults, agents: ['claude', 'claude'] } })).toMatchObject({ ok: false })
      expect(await bench.call('snapins.settings.save', { settings: { ...defaults, kinds: { 'review-todos': { modes: { project: 'other' } } } } })).toMatchObject({ ok: false })
      expect(wake).not.toHaveBeenCalled()
      config.saveSection(SnapinsSettingsSection.spec, { ...defaults, kinds: { future: { answer: 'keep' } } })
      expect(await bench.call('snapins.settings.save', { settings: { ...defaults, limit: 2, workerPrompts: { claude: ' ' } } })).toEqual({ ok: true, value: { saved: true } })
      expect(wake).toHaveBeenCalledOnce()
      const reloaded = ConfigStore.load(directory).readSection(SnapinsSettingsSection.spec)
      expect(reloaded).toMatchObject({ limit: 2, workerPrompts: { claude: SnapinsSettingsSection.workerPromptConst }, kinds: { future: { answer: 'keep' } } })
      expect(reloaded.agents.filter((id) => reloaded.workerPrompts[id]?.trim())).toEqual(['claude'])
      const scoped = { ...defaults, limit: 3, kinds: { perfStalls: { maxSpanMs: 5_000 } } }
      expect(await bench.call('snapins.settings.save', { settings: scoped, scope: { type: 'kind', kind: 'perfStalls' } }))
        .toEqual({ ok: true, value: { saved: true } })
      expect(config.readSection(SnapinsSettingsSection.spec)).toMatchObject({ limit: 2,
        kinds: { perfStalls: { maxSpanMs: 5_000 }, future: { answer: 'keep' } } })
      expect(await bench.call('snapins.settings.save', { settings: { ...defaults, limit: 3 }, scope: { type: 'general' } }))
        .toEqual({ ok: true, value: { saved: true } })
      expect(config.readSection(SnapinsSettingsSection.spec)).toMatchObject({ limit: 3,
        kinds: { perfStalls: { maxSpanMs: 5_000 }, future: { answer: 'keep' } } })
    } finally { await manager.stop(); await rm(directory, { recursive: true, force: true }) }
  })

  it('opens a scoped tab through the opener, refuses an unknown kind, and checks scope and value sizes', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'snapins-open-'))
    const manager = new SnapinsManager({ definitions: BuiltInSnapins.all(), directory, onChanged: vi.fn(), report: vi.fn(),
      settings: () => ({ limit: 4, agents: ['claude'], workerPrompts: {}, kinds: {} }),
      ports: {} as ConstructorParameters<typeof SnapinsManager>[0]['ports'] })
    const open = vi.fn<SnapinOpener>(async (kind, scope) => ({ ok: true, value: { panelId: scope ? `snapin:${kind}:${scope}` : `snapin:${kind}` } }))
    const press = vi.spyOn(manager, 'press').mockResolvedValue({ ok: true, value: { accepted: true } })
    const bench = new RegistryBench()
    new SnapinsOperations(manager, ConfigStore.load(directory), open).register(bench.registry)
    try {
      expect(await bench.call('snapins.open', { kind: 'review-todos', title: 'Review todos' })).toEqual({ ok: true, value: { panelId: 'snapin:review-todos' } })
      expect(await bench.call('snapins.open', { kind: 'review-todos', scope: 'p1', title: 'P1' })).toEqual({ ok: true, value: { panelId: 'snapin:review-todos:p1' } })
      expect(open.mock.calls).toEqual([['review-todos', undefined, 'Review todos'], ['review-todos', 'p1', 'P1']])
      expect(await bench.call('snapins.open', { kind: 'gone', title: 'Gone' })).toMatchObject({ ok: false, error: { data: { sourceCode: 'unknown-kind' } } })
      expect(open).toHaveBeenCalledTimes(2)
      expect(await bench.call('snapins.view', { kind: 'review-todos', scope: 'x'.repeat(201) })).toMatchObject({ ok: false })
      expect(await bench.call('snapins.press', { kind: 'review-todos', actionId: 'source.solve', value: 'x'.repeat(70 * 1024) }))
        .toMatchObject({ ok: false, error: { data: { sourceCode: 'invalid-value' } } })
      expect(press).not.toHaveBeenCalled()
      expect(await bench.call('snapins.press', { kind: 'review-todos', scope: 'p1', actionId: 'source.solve', itemKeys: ['a'], value: 'plan' })).toMatchObject({ ok: true })
      expect(await bench.call('snapins.press', { kind: 'review-todos', actionId: 'source.solve', value: { level: 'plan', mode: 'wt', rows: { a: 'b' } } })).toMatchObject({ ok: true })
      expect(press.mock.calls).toEqual([['review-todos', 'source.solve', ['a'], { scope: 'p1', value: 'plan' }],
        ['review-todos', 'source.solve', undefined, { value: { level: 'plan', mode: 'wt', rows: { a: 'b' } } }]])
      expect(await bench.call('snapins.view', { kind: 'review-todos', scope: 'p1' })).toMatchObject({ ok: false, error: { data: { sourceCode: 'unknown-scope' } } })
    } finally {
      await manager.stop()
      await rm(directory, { recursive: true, force: true })
    }
  })
})
