import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { SvnResult } from '../../svn/svn.types'
import type { SnapinContext } from '../shared/snapinContract'
import { PlansSettingsSchema } from './plansSettings'
import { PlansSnapin } from './plansSnapin'

describe('PlansSnapin', () => {
  let directory: string
  let project: string
  let plan: string
  let ctx: SnapinContext
  let holder: ReturnType<NonNullable<SnapinContext['itemHolder']>>

  beforeEach(async () => {
    directory = await realpath(await mkdtemp(join(tmpdir(), 'plans-snapin-')))
    project = join(directory, 'Mirabia')
    await mkdir(join(project, '.aidocs', 'plans'), { recursive: true })
    await mkdir(join(project, 'SrvX'), { recursive: true })
    plan = join(project, '.aidocs', 'plans', '2026-12-08-003e-feat-x-plan.md')
    await writeFile(plan, '# plan\n')
    holder = null
    ctx = { log: vi.fn(), now: () => 1_000, changed: vi.fn(), invalidate: vi.fn(), items: () => [],
      startNow: vi.fn(async () => ({ ok: true as const, attemptId: 'a', sessionId: 's1' })),
      itemHolder: () => holder,
      sessions: { snapshot: () => ({ sessions: [{ sessionId: 's1', title: '281-p261208-003e.T2 - X', worktree: { worktreePath: 'W' } }] }) } as never,
      svn: { urlOf: async (dir: string): Promise<SvnResult<string>> => dir === project || dir === join(project, 'SrvX')
        ? { ok: true, value: dir === project ? 'http://svn/Mirabia' : 'http://svn/Mirabia/SrvX' }
        : { ok: false, code: 'not-a-working-copy', detail: dir }, listAtHead: async () => ({ ok: true, value: [] }),
      changedNames: async () => ({ ok: true, value: [] }), externals: async () => ({ ok: true, value: [] }) },
      projects: { projects: async () => [{ categoryId: 'apps', categoryPath: directory, projectPath: project }] } }
  })
  afterEach(async () => { await rm(directory, { recursive: true, force: true }) })

  const snapin = () => new PlansSnapin({ directory, settings: { read: () => PlansSettingsSchema.empty() }, report: vi.fn() })

  it('opens a catalog plan at once, lists it and launches it in the member owner directory with its facet, items, number and prompt', async () => {
    const plans = snapin()
    const member = join(project, 'SrvX')
    const opened = await plans.open({ kind: 'plan', path: plan, owner: member, items: ['U3', 'U4'], label: 'T2',
      number: 'p261208-003e.T2', title: 'X' }, ctx)
    expect(opened).toEqual({ ok: true, value: { sessionId: 's1', title: '281-p261208-003e.T2 - X', worktree: 'W', kind: 'plan', path: plan, items: ['U3', 'U4'] } })
    const listed = await plans.list(ctx, {})
    expect(listed).toMatchObject({ ok: true, items: [{ mode: 'wt', group: 'Mirabia', projectDirectory: member, selectable: true }] })
    const item = listed.ok ? listed.items[0]! : null!
    const spec = await plans.launchSpec(ctx, {}, item, '12345678-aaaa-bbbb-cccc-1234567890ab')
    expect(spec).toMatchObject({ number: 'p261208-003e.T2', title: 'X', worktreeSlug: '12345678',
      directory: { mode: 'project', categoryId: 'apps', projectPath: project, cwd: member },
      promptTemplate: PlansSettingsSchema.promptsConst.plan, task: { agent: { agentId: 'antigravity' } },
      session: { source: { kind: 'plan', path: plan, label: 'T2', caller: null } },
      items: { path: plan, set: ['U3', 'U4'] }, work: { kind: 'plan', path: plan, items: ['U3', 'U4'], label: 'T2', owner: member } })
    expect(spec).toMatchObject({ finishActions: [{ id: 'apply-items', kind: 'afterCommit.command', title: 'Apply items',
      payload: { attempt: '12345678-aaaa-bbbb-cccc-1234567890ab', source: 'plan' } }] })
  })

  it('keeps catalog root opens without cwd, resolves collection member when owner is omitted and loads legacy persisted sources', async () => {
    const plans = snapin()
    expect(await plans.open({ kind: 'plan', path: plan, owner: project, items: ['U1'], title: 'Root' }, ctx)).toMatchObject({ ok: true })
    const listed = await plans.list(ctx, {})
    const rootItem = listed.ok ? listed.items[0]! : null!
    expect(rootItem.projectDirectory).toBe(project)
    const rootSpec = await plans.launchSpec(ctx, {}, rootItem, '11111111-aaaa-bbbb-cccc-1234567890ab')
    expect(rootSpec).toMatchObject({ directory: { mode: 'project', categoryId: 'apps', projectPath: project }, work: { owner: project } })
    expect('directory' in rootSpec && 'cwd' in rootSpec.directory).toBe(false)

    // Collection member with omitted --owner resolves to the collection member from .appgroup.
    const collection = join(directory, 'KitV2')
    const member = join(collection, 'CmsTemplateWagtail')
    const memberPlan = join(member, '.aidocs', 'plans', 'p.md')
    await mkdir(join(member, '.aidocs', 'plans'), { recursive: true })
    await writeFile(join(collection, '.appgroup'), '{"kind":"collection"}\n')
    await writeFile(memberPlan, '# plan\n')
    const collectionCtx: SnapinContext = {
      ...ctx,
      projects: { projects: async () => [{ categoryId: 'apps', categoryPath: directory, projectPath: collection }] },
      svn: { ...ctx.svn, urlOf: async (dir) => dir === member ? { ok: true, value: 'http://svn/KitV2/CmsTemplateWagtail' }
        : { ok: false, code: 'not-a-working-copy', detail: dir } },
    }
    expect(await plans.open({ kind: 'plan', path: memberPlan, items: ['U2'], title: 'Member' }, collectionCtx)).toMatchObject({ ok: true })
    const afterCollection = await plans.list(collectionCtx, {})
    const memberItem = afterCollection.ok ? afterCollection.items.find((entry) => entry.title === 'Member')! : null!
    expect(memberItem).toMatchObject({ group: 'KitV2', projectDirectory: member })
    expect(await plans.launchSpec(collectionCtx, {}, memberItem, '22222222-aaaa-bbbb-cccc-1234567890ab')).toMatchObject({
      directory: { mode: 'project', categoryId: 'apps', projectPath: collection, cwd: member },
      work: { owner: member },
    })

    // Persisted legacy source without ownerDirectory still loads and launches in target.projectPath.
    const legacyDir = await realpath(await mkdtemp(join(tmpdir(), 'plans-legacy-')))
    try {
      await mkdir(join(legacyDir, 'plans'), { recursive: true })
      await writeFile(join(legacyDir, 'plans', 'plans.json'), JSON.stringify({
        schemaVersion: 1,
        sources: [{
          key: 'legacy-1', kind: 'plan', path: plan, target: { categoryId: 'apps', projectPath: project },
          items: ['U1'], label: null, number: null, title: 'Legacy', isolation: 'wt', caller: null,
          agent: null, model: null, effort: null, createdAt: 1_000,
        }],
      }))
      const legacy = new PlansSnapin({ directory: legacyDir, settings: { read: () => PlansSettingsSchema.empty() }, report: vi.fn() })
      const legacyListed = await legacy.list(ctx, {})
      expect(legacyListed).toMatchObject({ ok: true, items: [{ key: 'legacy-1', projectDirectory: project }] })
      const legacyItem = legacyListed.ok ? legacyListed.items[0]! : null!
      const legacySpec = await legacy.launchSpec(ctx, {}, legacyItem, '33333333-aaaa-bbbb-cccc-1234567890ab')
      expect(legacySpec).toMatchObject({ directory: { mode: 'project', categoryId: 'apps', projectPath: project }, work: { owner: project } })
      expect('directory' in legacySpec && 'cwd' in legacySpec.directory).toBe(false)
    } finally {
      await rm(legacyDir, { recursive: true, force: true })
    }
  })

  it('refuses a missing file, a file outside the catalog, an owner no project holds, bad items, an overlap and a WT caller', async () => {
    const plans = snapin()
    expect(await plans.open({ kind: 'plan', path: join(project, 'missing.md'), title: 'X' }, ctx)).toMatchObject({ ok: false, code: 'not-a-file' })
    const outside = join(directory, 'outside.md')
    await writeFile(outside, 'x')
    expect(await plans.open({ kind: 'plan', path: outside, title: 'X' }, ctx)).toMatchObject({ ok: false, code: 'outside-catalog' })
    expect(await plans.open({ kind: 'plan', path: plan, owner: directory, title: 'X' }, ctx)).toMatchObject({ ok: false, code: 'no-catalog-project' })
    expect(await plans.open({ kind: 'plan', path: plan, items: ['U1&calc'], title: 'X' }, ctx)).toMatchObject({ ok: false, code: 'invalid-items' })
    holder = { title: 'Other', sessionId: 's9', ids: ['U1'] }
    expect(await plans.open({ kind: 'plan', path: plan, items: ['U1'], title: 'X' }, ctx)).toMatchObject({ ok: false, code: 'overlap', sessionId: 's9' })
    holder = null
    expect(await plans.open({ kind: 'plan', path: plan, caller: 's0', title: 'X' }, ctx)).toMatchObject({ ok: false, code: 'invalid-request' })
    expect(ctx.startNow).not.toHaveBeenCalled()
  })

  it('gives a task the item done, a WC caller its exclusion and an unnamed open a number of digits', async () => {
    const plans = snapin()
    const task = join(project, '.aidocs', 'plans', 't.md')
    await writeFile(task, 'task')
    expect(await plans.open({ kind: 'task', path: task, title: 'T', isolation: 'wc', caller: 's0' }, ctx)).toMatchObject({ ok: true, value: { items: ['done'] } })
    const listed = await plans.list(ctx, {})
    const item = listed.ok ? listed.items[0]! : null!
    expect(item).toMatchObject({ mode: 'wc', excludeSession: 's0' })
    const spec = await plans.launchSpec(ctx, {}, item, '000ff000-0000-0000-0000-000000000000')
    expect(spec).toMatchObject({ number: 's255', session: { source: { kind: 'task', caller: 's0' } } })
    expect(spec).not.toHaveProperty('worktreeSlug')
  })

  it('counts a WC attempt by its outcome and a WT attempt by its tagged worktree result', async () => {
    const plans = snapin()
    const base = { attemptId: 'a1', itemKey: 'k', title: 'X', group: 'g', projectDirectory: project, agentId: 'claude' as const,
      phase: 'working' as const, createdAt: 0, appliedThrough: 0, leaseHeld: false }
    expect(await plans.evidence(ctx, { ...base, mode: 'wc', outcome: { kind: 'published', detail: 'r5', at: 1 } }))
      .toEqual({ published: true, detail: 'r5' })
    expect(await plans.evidence(ctx, { ...base, mode: 'wc' })).toEqual({ published: false })
    const results = vi.fn(async () => ({ ok: true as const, value: { results: [{ tag: 'a1', result: 'committed' }] } }))
    const wt = { ...ctx, sessions: { snapshot: () => ({ sessions: [] }), worktreeResults: results } as never }
    expect(await plans.evidence(wt, { ...base, mode: 'wt' })).toEqual({ published: true, detail: 'Worktree landed' })
    for (const kind of ['partial', 'not-committed', 'failed'] as const) {
      results.mockResolvedValueOnce({ ok: true as const, value: { results: [{ tag: 'a1', result: kind }] } })
      expect(await plans.evidence(wt, { ...base, mode: 'wt' })).toEqual({ ended: kind })
    }
    const opened = await plans.open({ kind: 'plan', path: plan, items: ['U1'], label: 'H1', number: 'p261209-002e.H1', title: 'H' }, ctx)
    expect(opened.ok).toBe(true)
    const listed = await plans.list(ctx, {})
    const key = listed.ok ? listed.items[0]!.key : ''
    expect(await plans.sourceOf(key)).toMatchObject({ number: 'p261209-002e.H1', label: 'H1' })
    expect(await plans.sourceOf('missing')).toBeNull()
  })

  it('serializes opens per file, refuses duplicate numbers, allows parallel different files and frees the queue on failure', async () => {
    const plans = snapin()
    const planB = join(project, '.aidocs', 'plans', '2026-12-09-002e-other-plan.md')
    await writeFile(planB, '# other\n')

    let releaseFirst!: () => void
    let firstEntered!: () => void
    const entered = new Promise<void>((resolve) => { firstEntered = resolve })
    const heldItems = new Map<string, { title: string; sessionId: string; ids: string[] }>()
    const heldNumbers = new Map<string, { title: string; sessionId: string }>()
    const serialCtx: SnapinContext = {
      ...ctx,
      itemHolder: (file, ids) => {
        const entry = heldItems.get(file)
        if (!entry) return null
        const shared = ids.filter((id) => entry.ids.includes(id))
        return shared.length ? { ...entry, ids: shared } : null
      },
      numberHolder: (file, num) => heldNumbers.get(`${file}:${num}`) ?? null,
      startNow: vi.fn(async (key) => {
        const source = await plans.sourceOf(key)
        if (source?.path === plan && source.items.includes('U1')) {
          firstEntered()
          await new Promise<void>((resolve) => { releaseFirst = resolve })
          heldItems.set(plan, { title: 'First', sessionId: 's1', ids: ['U1'] })
          if (source.number) heldNumbers.set(`${plan}:${source.number}`, { title: 'First', sessionId: 's1' })
          return { ok: true as const, attemptId: 'a1', sessionId: 's1' }
        }
        return { ok: true as const, attemptId: 'a2', sessionId: 's1' }
      }),
    }

    const first = plans.open({ kind: 'plan', path: plan, items: ['U1'], number: 'p261209-002e.H1', title: 'First' }, serialCtx)
    await entered
    const overlapping = plans.open({ kind: 'plan', path: plan, items: ['U1'], number: 'p261209-002e.H1', title: 'Second' }, serialCtx)
    const parallelOther = plans.open({ kind: 'plan', path: planB, items: ['U1'], title: 'Other' }, serialCtx)
    expect(await parallelOther).toMatchObject({ ok: true })
    releaseFirst()
    expect(await first).toMatchObject({ ok: true })
    expect(await overlapping).toMatchObject({ ok: false, code: 'overlap', sessionId: 's1' })

    const duplicate = await plans.open({ kind: 'plan', path: plan, items: ['U2'], number: 'p261209-002e.H1', title: 'Dup' }, serialCtx)
    expect(duplicate).toMatchObject({ ok: false, code: 'duplicate', sessionId: 's1' })

    heldNumbers.delete(`${plan}:p261209-002e.H1`)
    vi.mocked(serialCtx.startNow).mockRejectedValueOnce(new Error('boom'))
    await expect(plans.open({ kind: 'plan', path: plan, items: ['U2'], number: 'p261209-002e.H1', title: 'Boom' }, serialCtx)).rejects.toThrow('boom')
    expect(await plans.open({ kind: 'plan', path: plan, items: ['U2'], number: 'p261209-002e.H1', title: 'AfterBoom' }, serialCtx)).toMatchObject({ ok: true })
  })

  it('resolves tickets on open, seeds conditional close actions after Apply items, and refuses invalid tickets before starting', async () => {
    const resolveTicket = vi.fn(async (ref: string) => {
      if (ref === 'ai/Plugins#21') return { ok: true as const, ticket: { tracker: 'svntea-1', project: 'ai/Plugins', ticket: '21' } }
      if (ref === 'ai/Plugins#22') return { ok: true as const, ticket: { tracker: 'svntea-1', project: 'ai/Plugins', ticket: '22' } }
      return { ok: false as const, detail: `writing is off for ${ref}` }
    })
    const closeTicketAction = vi.fn((attemptId: string, ticket: { tracker: string; project: string; ticket: string }, items: readonly string[], title: string) => ({
      id: `ticket-close:${ticket.project}#${ticket.ticket}`, kind: 'ticket.close', title: `Close ${ticket.project}#${ticket.ticket}`,
      payload: { tickets: [ticket], comment: `Closed by ${title}.`, attempt: attemptId, items: [...items] },
    }))
    const plans = new PlansSnapin({ directory, settings: { read: () => PlansSettingsSchema.empty() }, report: vi.fn(), resolveTicket, closeTicketAction })

    expect(await plans.open({ kind: 'plan', path: plan, items: ['U1', 'U2'], title: 'T',
      tickets: [{ ref: 'ai/Plugins#21', items: ['U1', 'U3'] }] }, ctx)).toMatchObject({ ok: false, code: 'invalid-ticket' })
    expect(await plans.open({ kind: 'plan', path: plan, items: ['U1', 'U2'], title: 'T',
      tickets: [{ ref: 'ai/Plugins#21', items: ['U1'] }, { ref: 'ai/plugins#21', items: ['U2'] }] }, ctx)).toMatchObject({ ok: false, code: 'invalid-ticket' })
    expect(await plans.open({ kind: 'plan', path: plan, items: ['U1', 'U2'], title: 'T',
      tickets: [{ ref: 'readonly/Repo#9', items: ['U1'] }] }, ctx)).toMatchObject({ ok: false, code: 'invalid-ticket' })
    expect(ctx.startNow).not.toHaveBeenCalled()

    const opened = await plans.open({ kind: 'plan', path: plan, items: ['U1', 'U2'], title: 'H1',
      tickets: [{ ref: 'ai/Plugins#21', items: ['U1'] }, { ref: 'ai/Plugins#22', items: ['U1', 'U2'] }] }, ctx)
    expect(opened).toMatchObject({ ok: true })
    const listed = await plans.list(ctx, {})
    const item = listed.ok ? listed.items[0]! : null!
    const spec = await plans.launchSpec(ctx, {}, item, 'attempt-1')
    expect(spec).toMatchObject({
      finishActions: [
        { id: 'apply-items', kind: 'afterCommit.command' },
        { id: 'ticket-close:ai/Plugins#21', kind: 'ticket.close', payload: { attempt: 'attempt-1', items: ['U1'] } },
        { id: 'ticket-close:ai/Plugins#22', kind: 'ticket.close', payload: { attempt: 'attempt-1', items: ['U1', 'U2'] } },
      ],
    })
  })

  it('records the starter session as a parent link for WT and WC opens while keeping source.caller WC-only', async () => {
    const plans = snapin()
    const withParent: SnapinContext = {
      ...ctx,
      sessions: {
        ...ctx.sessions,
        snapshot: () => ({ sessions: [
          { sessionId: 'starter-1', title: '177 - UI', life: 'live' },
          { sessionId: 'script-1', title: 'Setup', life: 'live', script: { parentId: 'starter-1', phase: 'before', scriptId: 'setup' } },
        ] }) as never,
      },
    }
    expect(await plans.open({ kind: 'plan', path: plan, items: ['U1'], title: 'WT child', isolation: 'wt', parentSessionId: 'starter-1' }, withParent))
      .toMatchObject({ ok: true })
    expect(await plans.open({ kind: 'plan', path: plan, items: ['U2'], title: 'WC child', isolation: 'wc', caller: 'starter-1' }, withParent))
      .toMatchObject({ ok: true })
    expect(await plans.open({ kind: 'plan', path: plan, items: ['U3'], title: 'Missing parent', isolation: 'wt', parentSessionId: 'gone-9' }, withParent))
      .toMatchObject({ ok: true })
    expect(await plans.open({ kind: 'plan', path: plan, items: ['U4'], title: 'Script parent', isolation: 'wt', parentSessionId: 'script-1' }, withParent))
      .toMatchObject({ ok: true })
    const listed = await plans.list(withParent, {})
    const items = listed.ok ? listed.items : []
    const byTitle = (title: string) => items.find((item) => item.title === title)!

    const wtSpec = await plans.launchSpec(withParent, {}, byTitle('WT child'), 'a-wt')
    expect(wtSpec).toMatchObject({
      session: {
        source: { kind: 'plan', path: plan, caller: null },
        parent: { sessionId: 'starter-1', kind: 'worktree' },
      },
    })
    const wcSpec = await plans.launchSpec(withParent, {}, byTitle('WC child'), 'a-wc')
    expect(wcSpec).toMatchObject({
      session: {
        source: { kind: 'plan', path: plan, caller: 'starter-1' },
        parent: { sessionId: 'starter-1', kind: 'worker' },
      },
    })
    const goneSpec = await plans.launchSpec(withParent, {}, byTitle('Missing parent'), 'a-gone')
    expect('hold' in goneSpec ? null : goneSpec.session?.parent).toBeUndefined()
    const scriptSpec = await plans.launchSpec(withParent, {}, byTitle('Script parent'), 'a-script')
    expect('hold' in scriptSpec ? null : scriptSpec.session?.parent).toBeUndefined()
  })
})
