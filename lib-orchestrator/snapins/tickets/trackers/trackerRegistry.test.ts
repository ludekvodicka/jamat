import { describe, expect, it, vi } from 'vitest'

import type { TicketTracker, TrackerInstance, TrackerKind } from './ticketTracker.types'
import { TrackerRegistry } from './trackerRegistry'

const tracker: TicketTracker = {
  whoami: async () => ({ ok: true, value: { id: '1', label: 'Me' } }),
  list: async () => ({ ok: true, value: { projects: [] } }),
  read: async () => ({ ok: true, value: [] }),
  setStage: async () => ({ ok: true, value: { label: '' } }),
  upsertMarkedComment: async () => ({ ok: true, value: undefined }),
  assign: async () => ({ ok: true, value: undefined }),
  close: async () => ({ ok: true, value: { alreadyClosed: false } }),
  labelUsage: async () => ({ ok: true, value: [] }),
  relabel: async () => ({ ok: true, value: undefined }),
}
const kindOf = (kind: string): TrackerKind => ({
  kind, title: kind, rules: ['all'], fields: [],
  capabilities: { priority: null, types: null, waiting: false, dependencies: 'none', write: { stage: false, comment: false, assign: false, close: false } },
  defaults: { rule: { kind: 'all' }, writeTriage: false, assignOnStart: false, fields: {} },
  validate: () => null, detect: async () => null, refOf: async () => null, open: vi.fn(() => tracker),
})
const instance = (kind: string): TrackerInstance => ({ id: `${kind}-1`, kind, label: kind, fields: {}, rule: { kind: 'all' },
  writeTriage: false, assignOnStart: false })

describe('TrackerRegistry', () => {
  it('refuses a kind registered twice', () => {
    expect(() => new TrackerRegistry([kindOf('fake'), kindOf('fake')])).toThrow('fake')
  })

  it('finds kinds and opens an instance through its own kind', () => {
    const fake = kindOf('fake')
    const other = kindOf('other')
    const registry = new TrackerRegistry([fake, other])
    expect(registry.all()).toEqual([fake, other])
    expect(registry.kind('other')).toBe(other)
    expect(registry.kind('missing')).toBeNull()
    expect(registry.open(instance('fake'))).toBe(tracker)
    expect(fake.open).toHaveBeenCalledWith(instance('fake'))
    expect(other.open).not.toHaveBeenCalled()
    expect(registry.open(instance('missing'))).toBeNull()
  })
})
