import { describe, expect, it } from 'vitest';
import { SessionTreeHierarchy as Hierarchy, type SessionTreeEntry } from './sessionTreeHierarchy';

function entry(id: string, changes: Partial<SessionTreeEntry['info']> = {}): SessionTreeEntry {
  return { info: { sessionId: id, title: id, project: { kind: 'none' }, ...changes } };
}

describe('shared session hierarchy', () => {
  it('keeps the catalog order and separate reserved roots even when category ids coincide', () => {
    const tree = Hierarchy.categories([
      entry('z', { project: { kind: 'project', categoryId: 'adhoc', projectPath: 'Q:/z', projectName: 'Z' } }),
      entry('b', { project: { kind: 'project', categoryId: 'b', projectPath: 'Q:/b', projectName: 'B' } }),
      entry('a', { project: { kind: 'adHoc', path: 'Q:/loose/' } }), entry('none'),
    ], [{ id: 'b', label: 'First', path: 'Q:/' }, { id: 'adhoc', label: 'Second', path: 'Q:/' }]);
    expect(tree.map(row => row.id)).toEqual(['category:b', 'category:adhoc', 'root:adhoc', 'root:none']);
    expect(tree[2].projects[0].label).toBe('loose');
  });

  it('nests sessions several levels deep and files each under the top of its family', () => {
    const parent = entry('parent');
    const child = entry('child', { parent: { sessionId: 'parent', kind: 'worktree', sameProject: true } });
    const grandchild = entry('grandchild', { parent: { sessionId: 'child', kind: 'worker', sameProject: true } });
    const great = entry('great', { parent: { sessionId: 'grandchild', kind: 'worker', sameProject: true } });
    const links = Hierarchy.linksOf([parent, child, grandchild, great]);
    expect([...links.keys()]).toEqual(['child', 'grandchild', 'great']);
    expect(Hierarchy.sectionOf(child, links)).toBe(parent);
    expect(Hierarchy.sectionOf(great, links)).toBe(parent);
    expect(Hierarchy.childrenByParent([child, grandchild], links).get('child')).toEqual([grandchild]);
    expect(Hierarchy.linksOf([parent, child], { subagents: true, worktrees: false, tickets: true }).size).toBe(0);
    const sub = entry('sub', { parent: { sessionId: 'parent', kind: 'subsession', sameProject: true } });
    expect([...Hierarchy.linksOf([parent, sub]).keys()]).toEqual(['sub']);
    expect(Hierarchy.linksOf([parent, sub], { subagents: false, worktrees: true, tickets: true }).size).toBe(0);
  });

  it('compares project bindings consistently for sameProject checks', () => {
    const p1 = { kind: 'project' as const, categoryId: 'c1', projectPath: 'Q:\\Apps\\One\\', projectName: 'One' };
    const p1Same = { kind: 'project' as const, categoryId: 'c1', projectPath: 'q:/apps/one', projectName: 'One' };
    const p2 = { kind: 'project' as const, categoryId: 'c1', projectPath: 'Q:/Apps/Two', projectName: 'Two' };
    const adHoc1 = { kind: 'adHoc' as const, path: 'Q:\\Loose\\' };
    const adHoc1Same = { kind: 'adHoc' as const, path: 'q:/loose' };
    expect(Hierarchy.sameProject(p1, p1Same)).toBe(true);
    expect(Hierarchy.sameProject(p1, p2)).toBe(false);
    expect(Hierarchy.sameProject(adHoc1, adHoc1Same)).toBe(true);
    expect(Hierarchy.sameProject(p1, adHoc1)).toBe(false);
    expect(Hierarchy.sameProject({ kind: 'none' }, { kind: 'none' })).toBe(false);
  });

  it('keeps ticket and source sessions unnested from a parent outside Tickets & Plans when separateTickets is on', () => {
    const parent = entry('parent');
    const planChild = entry('plan-child', {
      parent: { sessionId: 'parent', kind: 'worktree', sameProject: true },
      source: { kind: 'plan', path: 'Q:/Apps/p.md', label: null, caller: null },
    });
    const ticketChild = entry('ticket-child', {
      parent: { sessionId: 'parent', kind: 'ticket', sameProject: true },
      ticket: { tickets: [{ tracker: 't1', project: 'o/r', ticket: '1' }], stage: 'implement', group: 'g', plan: null },
    });
    const plainChild = entry('plain-child', {
      parent: { sessionId: 'parent', kind: 'worktree', sameProject: true },
    });
    const separated = Hierarchy.linksOf([parent, planChild, ticketChild, plainChild],
      { ...Hierarchy.nestedConst, separateTickets: true });
    expect([...separated.keys()]).toEqual(['plain-child']);
    const together = Hierarchy.linksOf([parent, planChild, ticketChild, plainChild],
      { ...Hierarchy.nestedConst, separateTickets: false });
    expect([...together.keys()].sort()).toEqual(['plain-child', 'plan-child', 'ticket-child']);
  });

  it('leaves the sessions of a parent cycle as roots and still nests a child hanging off it', () => {
    const a = entry('a', { parent: { sessionId: 'b', kind: 'worker', sameProject: true } });
    const b = entry('b', { parent: { sessionId: 'a', kind: 'worker', sameProject: true } });
    const c = entry('c', { parent: { sessionId: 'a', kind: 'worker', sameProject: true } });
    const links = Hierarchy.linksOf([a, b, c]);
    expect([...links.keys()]).toEqual(['c']);
    expect(Hierarchy.sectionOf(c, links)).toBe(a);
  });

  it('sorts titles with an id tie-break and preserves absolute path semantics across platforms', () => {
    expect(Hierarchy.sorted([entry('z', { title: 'A' }), entry('a', { title: 'A' }), entry('b', { title: 'B' })])
      .map(row => row.info.sessionId)).toEqual(['a', 'z', 'b']);
    expect(Hierarchy.projectKeyOf('c', 'Q:\\Apps\\One\\')).toBe(Hierarchy.projectKeyOf('c', 'q:/apps/one'));
    expect(Hierarchy.projectKeyOf('c', '/apps/One')).not.toBe(Hierarchy.projectKeyOf('c', '/apps/one'));
  });
});

describe('SessionTreeHierarchy plans of a session', () => {
  const plan = 'Q:/Apps/Mirabia/.aidocs/plans/2026-12-08-003e-feat-x-plan.md'
  const facet = { tickets: [{ tracker: 'svntea-1', project: 'applications/Mirabia', ticket: '5' }], stage: 'implement' as const,
    group: 'g', plan: { path: '.aidocs\\plans\\2026-12-08-003e-feat-x-plan.md', ticket: 'T1' } }

  it('reads a plan source with its absolute path and item, keyed like the plans progress', () => {
    expect(Hierarchy.planOf({ source: { kind: 'plan', path: plan, label: 'T2', caller: null } })).toEqual({
      key: Hierarchy.sourceKeyOf(plan), path: plan, label: '2026-12-08-003e-feat-x-plan', tracker: '', project: '', item: 'T2' })
    expect(Hierarchy.sourceKeyOf(plan)).toBe(Hierarchy.sourceKeyOf(plan.toUpperCase().replaceAll('/', '\\')))
  })

  it('reads the plan a ticket work spec names, keyed by tracker, project and path', () => {
    expect(Hierarchy.planOf({ ticket: facet })).toEqual({
      key: Hierarchy.planKeyOf(facet.tickets[0]!, '.aidocs/plans/2026-12-08-003e-feat-x-plan.md'), path: facet.plan.path,
      label: '2026-12-08-003e-feat-x-plan', tracker: 'svntea-1', project: 'applications/Mirabia', item: 'T1' })
    expect(Hierarchy.planKeyOf({ tracker: 's', project: 'a' }, 'p.md')).not.toBe(Hierarchy.planKeyOf({ tracker: 's', project: 'b' }, 'p.md'))
  })

  it('gives no plan for a task source, a plan-less ticket or a plain session', () => {
    expect(Hierarchy.planOf({ source: { kind: 'task', path: 'Q:/Apps/t.md', label: null, caller: null } })).toBeNull()
    expect(Hierarchy.planOf({ ticket: { ...facet, plan: null } })).toBeNull()
    expect(Hierarchy.planOf({})).toBeNull()
  })
})
