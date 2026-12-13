import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { ConfigStore } from '../../../lib-orchestrator/configStore/configStore'
import { BuiltInSnapins } from '../../../lib-orchestrator/snapins/builtInSnapinsView'
import { TicketsSettingsSection } from './ticketsSettingsSection'

const empty = BuiltInSnapins.emptyTicketsSettings()
const svntea = { id: 'svntea-1', kind: 'svntea', label: 'SvnTea', fields: { configPath: '~/.svntea/config.json' }, rule: { kind: 'all' },
  writeTriage: true, assignOnStart: true }

describe('TicketsSettingsSection', () => {
  const spec = TicketsSettingsSection.spec

  it('reads absence as no trackers and no bindings', () => {
    expect(spec.coerce(undefined, vi.fn())).toEqual({ ...empty, trackers: [], bindings: [] })
    expect(spec.damaged!(undefined)).toBe(false)
  })

  it('drops a tracker of an unknown adapter kind with a report and keeps the rest', () => {
    const report = vi.fn()
    const value = { trackers: [svntea, { ...svntea, id: 'gone-1', kind: 'gone' }], bindings: [{ tracker: 'svntea-1', project: 'o/r', target: null }] }
    expect(spec.coerce(value, report)).toEqual({ ...empty, trackers: [svntea], bindings: [{ tracker: 'svntea-1', project: 'o/r', target: null }] })
    expect(report).toHaveBeenCalledWith('Tickets tracker gone-1 has the unknown kind gone and is ignored')
    expect(spec.damaged!(value)).toBe(false)
  })

  it('reads any other invalid value as empty, reports it and holds it off a save', () => {
    for (const value of [null, 1, [], { trackers: 'x' }, { trackers: [{ ...svntea, fields: {} }], bindings: [] }]) {
      const report = vi.fn()
      expect(spec.coerce(value, report)).toEqual(empty)
      expect(report).toHaveBeenCalledOnce()
      expect(spec.damaged!(value)).toBe(true)
    }
  })

  it('loads a stored section without stage fields with the default prompts and the agy default', () => {
    const loaded = spec.coerce({ trackers: [svntea], bindings: [] }, vi.fn())
    expect(loaded.stagePrompts.implement).toContain('{pass}')
    expect(loaded.stageDefaults.implement).toEqual({ agent: 'antigravity', model: 'gemini-4-neon-high', depth: 'standard', isolation: 'wt' })
    expect(spec.damaged!({ trackers: [svntea], bindings: [] })).toBe(false)
  })

  it('ignores a legacy showTreeSection key without reporting damage', () => {
    const report = vi.fn()
    const value = { trackers: [svntea], bindings: [], showTreeSection: false }
    const loaded = spec.coerce(value, report)
    expect(loaded).toEqual({ ...empty, trackers: [svntea], bindings: [] })
    expect('showTreeSection' in loaded).toBe(false)
    expect(report).not.toHaveBeenCalled()
    expect(spec.damaged!(value)).toBe(false)
  })

  it('restores the default for an empty prompt, a prompt without {pass} and an invalid default, keeping the rest', () => {
    const report = vi.fn()
    const loaded = spec.coerce({ trackers: [], bindings: [],
      stagePrompts: { plan: '', 'plan-coop': 'Plan it without the brief', implement: 'Do {pass} now' },
      stageDefaults: { plan: { agent: 'claude', model: 'gemini-4-neon-high', depth: 'deep', isolation: 'nope' }, implement: { agent: 'robot' } } }, report)
    expect(loaded.stagePrompts).toEqual({ ...empty.stagePrompts, implement: 'Do {pass} now' })
    expect(loaded.stageDefaults.plan).toEqual({ agent: 'claude', depth: 'deep', isolation: 'wt' })
    expect(loaded.stageDefaults.implement).toEqual(empty.stageDefaults.implement)
    expect(loaded.stageDefaults['plan-coop']).toEqual(empty.stageDefaults['plan-coop'])
    expect(report).not.toHaveBeenCalled()
  })

  it('refuses to save an empty or {pass}-less prompt and a default the agent does not offer, while a load restores them', () => {
    expect(spec.validate({ ...empty, stagePrompts: { ...empty.stagePrompts, plan: '' } })).toBe('The plan prompt must contain {pass}')
    expect(spec.validate({ ...empty, stagePrompts: { ...empty.stagePrompts, implement: 'Work now' } })).toBe('The implement prompt must contain {pass}')
    expect(spec.validate({ ...empty, stageDefaults: { ...empty.stageDefaults, plan: { agent: 'claude', model: 'gemini-4-neon-high', depth: 'standard',
      isolation: 'wt' } } })).toContain('The plan defaults name')
    expect(spec.validate({ ...empty, stageDefaults: { ...empty.stageDefaults, plan: { agent: 'claude', depth: 'deep', isolation: 'wc' } } })).toBeNull()
  })

  it('validates the shape and each tracker against its kind', () => {
    expect(spec.validate({ ...empty, trackers: [svntea as never], bindings: [] })).toBeNull()
    expect(spec.validate({ ...empty, trackers: [{ ...svntea, kind: 'gone', id: 'gone-1' } as never], bindings: [] })).toContain('unknown kind gone')
    expect(spec.validate({ ...empty, trackers: [{ ...svntea, rule: { kind: 'any', mentionsMe: true } } as never], bindings: [] }))
      .toContain('mentionsMe')
  })

  it('saves through the config store and reads back what it saved', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'tickets-section-'))
    try {
      const store = ConfigStore.load(directory, { snapshotsDirectory: join(directory, 'snapshots') })
      expect(store.saveSection(spec, { ...empty, trackers: [svntea as never] })).toEqual({ ok: true })
      expect(ConfigStore.load(directory).readSection(spec)).toEqual({ ...empty, trackers: [svntea] })
    } finally { await rm(directory, { recursive: true, force: true }) }
  })
})
