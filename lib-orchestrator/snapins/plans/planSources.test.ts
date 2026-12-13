import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { PlanSources, type PlanSource } from './planSources'
import { PlansSettingsSchema } from './plansSettings'

const source = (key: string): PlanSource => ({ key, kind: 'plan', path: 'Q:/p/.aidocs/plans/x-plan.md',
  target: { categoryId: 'apps', projectPath: 'Q:/p' }, items: ['U1'], label: null, number: 'p261208-001e', title: 'X',
  isolation: 'wt', caller: null, agent: null, model: null, effort: null, tickets: [], createdAt: 1 })

describe('PlanSources', () => {
  let directory: string
  beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), 'plan-sources-')) })
  afterEach(async () => { await rm(directory, { recursive: true, force: true }) })

  it('stores opens one after another and reads them back', async () => {
    const store = new PlanSources(directory, { report: vi.fn() })
    expect(await store.update((doc) => { doc.sources.push(source('a')); return doc })).toBe(true)
    expect(await store.update((doc) => { doc.sources.push(source('b')); return doc })).toBe(true)
    const again = new PlanSources(directory, { report: vi.fn() })
    expect(await again.read()).toMatchObject({ ok: true, document: { sources: [{ key: 'a' }, { key: 'b' }] } })
  })

  it('loads a 3.27.0 plans.json record without tickets as an empty ticket list', async () => {
    const legacy = { schemaVersion: 1, sources: [{ key: 'legacy', kind: 'plan', path: 'Q:/p/.aidocs/plans/x-plan.md',
      target: { categoryId: 'apps', projectPath: 'Q:/p' }, items: ['U1'], label: null, number: 'p261208-001e', title: 'X',
      isolation: 'wt', caller: null, agent: null, model: null, effort: null, createdAt: 1 }] }
    await writeFile(join(directory, 'plans.json'), JSON.stringify(legacy))
    const store = new PlanSources(directory, { report: vi.fn() })
    expect(await store.read()).toMatchObject({ ok: true, document: { sources: [{ key: 'legacy', tickets: [] }] } })
  })

  it('latches an unreadable file and refuses every write', async () => {
    await writeFile(join(directory, 'plans.json'), '{ broken')
    const report = vi.fn()
    const store = new PlanSources(directory, { report })
    expect(await store.read()).toMatchObject({ ok: false })
    expect(await store.update((doc) => doc)).toBe(false)
    expect(report).toHaveBeenCalled()
  })
})

describe('PlansSettingsSchema', () => {
  it('defaults hold {pass}, name no private workflow, and run no after-commit command', () => {
    const empty = PlansSettingsSchema.empty()
    for (const prompt of Object.values(empty.prompts)) {
      expect(prompt).toContain('{pass}')
      expect(prompt).not.toMatch(/\bpp\b|pp:work|plan-steps/)
    }
    expect(empty.afterCommit).toEqual({ plan: [], task: [] })
  })

  it('reads a damaged section as its defaults and refuses a bad save', () => {
    expect(PlansSettingsSchema.readOf({ prompts: { plan: 'no placeholder' }, afterCommit: { plan: 'node x' } }))
      .toMatchObject({ prompts: { plan: PlansSettingsSchema.promptsConst.plan }, afterCommit: { plan: [] } })
    expect(PlansSettingsSchema.problemOf({ prompts: { plan: 'no placeholder' } })).toBe('The plan prompt must contain {pass}')
    expect(PlansSettingsSchema.problemOf({ afterCommit: { task: [''] } })).toMatch(/after-commit command/)
    expect(PlansSettingsSchema.problemOf({ defaults: { plan: { agent: 'gpt' } } })).toMatch(/unknown agent/)
    expect(PlansSettingsSchema.problemOf({ afterCommit: { plan: ['node', 'tick.mjs', '{path}', '{items}'] } })).toBeNull()
  })
})
