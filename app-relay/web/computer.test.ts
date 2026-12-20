import { expect, test } from 'vitest';
import type { AgentTaskInfo } from '../../lib-orchestrator/agentTasks/agentTasksApi.types';
import { ComputerTree, type ComputerAgentTasks, type ComputerNode, type ComputerSession, type ComputerSnapshot } from './computerTree';
import { ComputerExpansion, ComputerNavigation } from './computerNavigation';

const session = (id: string, changes: Partial<ComputerSession> = {}): ComputerSession => ({
  sessionId: id, title: id, tabTitle: `Project - ${id}`, titleParts: { number: null, name: id },
  kind: 'agent', agent: { agentId: 'codex' }, directory: { mode: 'default' },
  project: { kind: 'project', categoryId: 'apps', projectName: 'Project', projectPath: 'Q:/Apps/Project' },
  life: 'live', activity: 'idle', admits: [], ...changes,
});
const snapshot = (sessions: ComputerSession[]): ComputerSnapshot => ({
  revision: 1, reconciled: true, host: { presence: 'running', hostVersion: 'fixture', hostInstanceId: 'fixture', liveCount: sessions.length, lastStartError: null },
  categories: [{ id: 'apps', label: 'Applications', path: 'Q:/Apps' }], sessions, orphans: [],
  sessionGroups: [{ id: 'waiting', title: 'Na mě' }, { id: 'none', title: 'Sessions' }, { id: 'pinned', title: 'Pinned' }],
});
function flatten(nodes: ComputerNode[]): ComputerNode[] {
  return nodes.flatMap(node => [node, ...flatten(node.children)]);
}
const sessionsOf = (nodes: ComputerNode[]) => flatten(nodes).filter(node => node.kind === 'session').map(node => node.session.sessionId);

test('source group names/order and category/project hierarchy retain each session exactly once', () => {
  const data = snapshot([session('z'), session('a', { group: 'waiting' }), session('b')]);
  const tree = ComputerTree.build(data, '', 'live');
  expect(tree.map(node => node.kind === 'group' ? node.label : null)).toStrictEqual(['Na mě', 'Sessions']);
  expect(tree.map(node => node.count)).toStrictEqual([1, 2]);
  expect(sessionsOf(tree)).toStrictEqual(['a', 'b', 'z']);
  expect(flatten(tree).flatMap(node => node.kind === 'project' ? [node.label] : [])).toStrictEqual(['Project', 'Project']);
});

test('a computer whose list holds Tickets draws category -> project with its sessions directly under the project', () => {
  const ticket = (id: string, plan: string | null) => session(id, { group: 'tickets', ticket: {
    tickets: [{ tracker: 'svntea', project: 'applications/Jamat', ticket: id }], stage: 'implement', group: `tickets:${id}`,
    plan: plan === null ? null : { path: plan, ticket: '' } } });
  const data = snapshot([ticket('117', '.aidocs/plans/p.md'), ticket('118', '.aidocs/plans/p.md'), ticket('42', null), session('filed', { group: 'tickets' }), session('b')]);
  data.sessionGroups = [{ id: 'tickets', title: 'Tickets' }, { id: 'pinned', title: 'Pinned' }, { id: 'none', title: 'Sessions' }];
  const tree = ComputerTree.build(data, '', 'all');
  const label = (node: ComputerNode) => node.kind === 'session' ? node.session.sessionId : node.label;
  expect(tree.map(label)).toStrictEqual(['Tickets', 'Sessions']);
  expect(tree[0].children.map(node => [node.kind, label(node), node.count])).toStrictEqual([['category', 'Applications', 4]]);
  const project = tree[0].children[0].children[0];
  expect([project.kind, label(project), project.count]).toStrictEqual(['project', 'Project', 4]);
  expect(project.children.map(node => [node.kind, label(node), node.count])).toStrictEqual([
    ['session', '117', 1],
    ['session', '118', 1],
    ['session', '42', 1],
    ['session', 'filed', 1],
  ]);
  expect(sessionsOf(tree)).toStrictEqual(['117', '118', '42', 'filed', 'b']);
});

test('legacy snapshots keep categories; invalid group metadata does not masquerade as legacy', () => {
  const data = snapshot([session('a')]);
  delete data.sessionGroups;
  expect(ComputerTree.build(data, '', 'all')[0].kind).toBe('category');
  data.sessionGroups = [{ id: 'none', title: 'Sessions' }];
  expect(() => ComputerTree.build(data, '', 'all')).toThrow(/neplatný/);
  data.sessionGroups = snapshot([]).sessionGroups;
  data.sessions = [session('a', { group: 'missing' })];
  expect(() => ComputerTree.build(data, '', 'all')).toThrow(/definici skupiny/);
});

test('project identity distinguishes equal labels and POSIX case but folds Windows case and worktree directories', () => {
  const data = snapshot([
    session('a'), session('b', { project: { kind: 'project', categoryId: 'apps', projectName: 'Project', projectPath: 'q:\\apps\\project\\' }, directory: { mode: 'adHoc', path: 'Q:/Apps/Project/.worktrees/b' } }),
    session('c', { project: { kind: 'project', categoryId: 'apps', projectName: 'Project', projectPath: 'Q:/Elsewhere/Project' } }),
    session('d', { project: { kind: 'adHoc', path: '/src/One' } }),
    session('e', { project: { kind: 'adHoc', path: '/src/one' } }),
    session('f', { project: { kind: 'none' } }),
  ]);
  const tree = flatten(ComputerTree.build(data, '', 'all'));
  expect(tree.filter(node => node.kind === 'project').map(node => node.count)).toStrictEqual([2, 1, 1, 1]);
  expect(tree.some(node => node.kind === 'category' && node.label === 'NO PROJECT')).toBeTruthy();
  expect(new Set(sessionsOf(ComputerTree.build(data, '', 'all'))).size).toBe(6);
});

test('children follow the parent group and remain findable when the parent is filtered out', () => {
  const data = snapshot([session('parent', { group: 'waiting', life: 'ended' }),
    session('child', { parent: { sessionId: 'parent', kind: 'worker', sameProject: true } })]);
  const all = ComputerTree.build(data, '', 'all');
  const parent = flatten(all).find(node => node.kind === 'session' && node.session.sessionId === 'parent')!;
  expect(sessionsOf(parent.children)).toStrictEqual(['child']);
  expect(sessionsOf(ComputerTree.build(data, '', 'live'))).toStrictEqual(['child']);
  expect(sessionsOf(ComputerTree.build(data, 'child', 'all'))).toStrictEqual(['child']);
  expect(ComputerTree.build(data, 'child', 'all')[0].key).toBe('group:waiting');
});

test('a plan or ticket child stays in Tickets even when linked to a parent in Sessions', () => {
  const data = snapshot([
    session('parent', { group: 'none' }),
    session('plan-child', {
      group: 'tickets',
      parent: { sessionId: 'parent', kind: 'worktree', sameProject: true },
      source: { kind: 'plan', path: 'Q:/Apps/Project/.aidocs/plans/p.md', label: null, caller: null },
    }),
  ]);
  data.sessionGroups = [{ id: 'tickets', title: 'Tickets & Plans' }, { id: 'pinned', title: 'Pinned' }, { id: 'none', title: 'Sessions' }];
  const tree = ComputerTree.build(data, '', 'all');
  expect(tree.map(node => node.key)).toStrictEqual(['group:tickets', 'group:none']);
  expect(sessionsOf(tree[0].children)).toStrictEqual(['plan-child']);
  expect(sessionsOf(tree[1].children)).toStrictEqual(['parent']);
});

test('cycles, cross-project links and missing parents never hide sessions', () => {
  const data = snapshot([
    session('a', { parent: { sessionId: 'b', kind: 'worker', sameProject: true } }),
    session('b', { parent: { sessionId: 'a', kind: 'worker', sameProject: true } }),
    session('c', { parent: { sessionId: 'a', kind: 'worker', sameProject: false } }),
    session('d', { parent: { sessionId: 'missing', kind: 'ticket', sameProject: true } }),
  ]);
  const rows = flatten(ComputerTree.build(data, '', 'all')).filter(node => node.kind === 'session');
  expect(rows.length).toBe(4);
  expect(rows.every(row => row.children.length === 0)).toBeTruthy();
});

test('search matches project metadata rather than relying on tab titles, and lifecycle controls status', () => {
  const data = snapshot([session('a', { tabTitle: 'Unrelated', activity: 'waiting' }), session('b', { life: 'ended', activity: 'working' })]);
  expect(sessionsOf(ComputerTree.build(data, 'q:/apps/project', 'live'))).toStrictEqual(['a']);
  expect(ComputerTree.status(data.sessions[0])).toBe('Čeká na odpověď');
  expect(ComputerTree.status(data.sessions[1])).toBe('Ukončená');
  expect(ComputerTree.status(session('svc', { activity: 'idle', shellsRunning: true }))).toBe('Nečinná, běží služba');
  expect(ComputerTree.build(data, 'absent', 'all')).toStrictEqual([]);
});

test('a bot state is a read-only chip in the row and never a section', () => {
  const data = snapshot([
    session('done', { automationState: 'completed', note: 'Review r4599' }),
    session('wait', { automationState: 'waiting' }),
    session('plain'),
    session('newer', { automationState: 'paused' as never }),
  ]);
  const rows = flatten(ComputerTree.build(data, '', 'all')).flatMap(node => node.kind === 'session' ? [node] : []);
  const chipOf = (id: string) => rows.find(row => row.session.sessionId === id)!.automation;
  expect(chipOf('done')).toStrictEqual({ state: 'completed', text: 'done', title: 'Review r4599' });
  expect(chipOf('wait')).toStrictEqual({ state: 'waiting', text: 'wait', title: 'wait' });
  expect(chipOf('plain')).toBe(null);
  expect(chipOf('newer')).toBe(null);
  expect(ComputerTree.build(data, '', 'all').map(node => node.key)).toStrictEqual(['group:none']);
});

test('a session row carries its agent tasks only when the PC shares them, and the session of a handed-off task stands for it (U24)', () => {
  const task = (taskId: string, changes: Partial<AgentTaskInfo> = {}): AgentTaskInfo => ({ taskId, kind: 'svn-resolver', title: taskId,
    parentSessionId: 'parent', agentId: 'claude', accountId: 'main', model: null, effort: null, cwd: 'Q:/Apps/Project', state: 'waiting-person',
    nativeSessionId: 'native', cliVersion: null, createdAt: 1, updatedAt: 2, endedAt: null, decisions: [], outcome: null,
    pending: [{ kind: 'question', requestId: 'q1', at: 2, text: 'Keep mine?' }], actions: ['answer', 'cancel', 'open-in-terminal', 'continue', 'override'], ...changes });
  const data = snapshot([session('parent'), session('handed')]);
  const tasksOf = (shared: ComputerAgentTasks | null, filter: 'live' | 'all') =>
    flatten(ComputerTree.build(data, '', filter, shared)).flatMap(node => node.kind === 'session' && node.session.sessionId === 'parent' ? node.tasks.map(one => one.taskId) : []);
  const shared = { tasks: [task('waiting'), task('done', { state: 'completed', endedAt: 3 }), task('handed'), task('bg', { parentSessionId: null })],
    operations: ['agentTasks.list', 'agentTasks.read'] };
  expect(tasksOf(null, 'all')).toStrictEqual([]);
  expect(tasksOf(shared, 'all')).toStrictEqual(['waiting', 'done']);
  expect(tasksOf(shared, 'live')).toStrictEqual(['waiting']);
  expect(ComputerTree.taskStatus('waiting-person')).toBe('Čeká na vás');
  expect(ComputerTree.taskActions(task('t'), shared.operations)).toStrictEqual([]);
  expect(ComputerTree.taskActions(task('t'), ['agentTasks.answer', 'agentTasks.cancel'])).toStrictEqual(['answer', 'cancel']);
  expect(ComputerTree.taskActions(task('t'), ['agentTasks.answer', 'agentTasks.permission', 'agentTasks.cancel', 'agentTasks.openInTerminal'])).toStrictEqual(['answer', 'cancel', 'open-in-terminal']);
  expect(ComputerTree.taskEventText({ seq: 1, at: 1, kind: 'thinking', text: 'hidden' })).toBe(null);
  expect(ComputerTree.taskEventText({ seq: 2, at: 2, kind: 'question', requestId: 'q1', text: 'Keep mine?', answer: { text: 'Yes', by: 'peer' } })).toBe('Odpověď (peer): Yes');
});

test('a refresh retains selection and preview mode but invalidates pending responses', () => {
  const state = new ComputerNavigation();
  state.select(session('a'));
  const old = state.begin('transcript');
  expect(state.reconcile([session('a', { title: 'Renamed', life: 'ended' })])).toBe('retained');
  expect(state.previewKind).toBe('transcript');
  expect(state.selected?.title).toBe('Renamed');
  expect(state.accepts(old)).toBe(false);
  const current = state.begin('transcript');
  expect(state.accepts(current)).toBe(true);
  expect(state.reconcile([])).toBe('missing');
  expect(state.selected).toBe(null);
  expect(state.accepts(current)).toBe(false);
});

test('switching sessions, preview tabs, and closing refuse late answers', () => {
  const state = new ComputerNavigation();
  state.select(session('a'));
  const a = state.begin('terminal');
  state.select(session('b'));
  expect(state.accepts(a)).toBe(false);
  const terminal = state.begin('terminal');
  const transcript = state.begin('transcript');
  expect(state.accepts(terminal)).toBe(false);
  expect(state.accepts(transcript)).toBe(true);
  state.close();
  expect(state.accepts(transcript)).toBe(false);
});

test('expansion is isolated by account and PC; searching never overwrites collapsed choices', () => {
  const values = new Map<string, string>();
  const storage = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); } };
  const first = new ComputerExpansion(storage, 'one', 'pc');
  expect(first.expanded('project', 'project', false)).toBe(false);
  expect(first.expanded('category', 'category', false)).toBe(true);
  first.set('project', true);
  first.set('category', false);
  expect(first.expanded('category', 'category', true)).toBe(true);
  expect(first.expanded('category', 'category', false)).toBe(false);
  expect(new ComputerExpansion(storage, 'one', 'pc').expanded('project', 'project', false)).toBe(true);
  expect(new ComputerExpansion(storage, 'two', 'pc').expanded('project', 'project', false)).toBe(false);
  expect(new ComputerExpansion(storage, 'one', 'other').expanded('project', 'project', false)).toBe(false);
});

test('disabled and malformed browser storage do not prevent in-page navigation', () => {
  const disabled = new ComputerExpansion(null, 'one', 'pc');
  expect(disabled.set('project', true)).toBe(false);
  expect(disabled.expanded('project', 'project', false)).toBe(true);
  const malformed = new ComputerExpansion({ getItem: () => '{bad', setItem: () => { throw new Error('Quota'); } }, 'one', 'pc');
  expect(malformed.set('project', true)).toBe(false);
  expect(malformed.expanded('project', 'project', false)).toBe(true);
});
