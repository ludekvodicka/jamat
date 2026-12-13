import { SessionLauncher } from './sessionLauncher.js';
import { ComputerTree } from './computerTree.ts';
import { ComputerExpansion, ComputerNavigation } from './computerNavigation.ts';
import { TerminalPreview } from './terminalPreview.ts';

const pcId = new URLSearchParams(location.search).get('pc');
const get = id => document.getElementById(id);
const navigation = new ComputerNavigation();
const terminalPreview = new TerminalPreview(get('content'));
let snapshot = null;
let expansion = null;
let returningScroll = 0;
let previewStamp = '';
let refreshing = null;
/** The PC's agent tasks and the operations it grants; null when it shares none (an older desktop answers 404). */
let agentTasks = null;
/** The task whose page the preview shows, instead of a session. */
let openTask = null;
let taskRevision = 0;

async function read(path, options) {
  const response = await fetch(path, options);
  if (response.status === 401) {
    navigation.close();
    snapshot = null;
    get('sessions').replaceChildren();
    terminalPreview.clear();
    location.assign('/login');
    throw new Error('Přihlaste se znovu.');
  }
  const data = await response.json();
  if (!response.ok || data.error) {
    const error = new Error(data.error || 'Počítač neodpovídá.');
    error.uncertain = data.uncertain;
    throw error;
  }
  return data;
}

const api = (path, options) => read(`/api/pc/${encodeURIComponent(pcId)}/${path}`, options);

function refresh() {
  refreshing ??= refreshSnapshot().finally(() => { refreshing = null; });
  return refreshing;
}

async function refreshSnapshot() {
  get('refresh').disabled = true;
  get('sessions').setAttribute('aria-busy', 'true');
  get('status').textContent = 'Načítám sessions…';
  navigation.invalidate();
  try {
    const [status, next, tasks] = await Promise.all([api('status'), api('sessions'), api('agent-tasks').catch(() => null)]);
    ComputerTree.build(next, '', 'all', tasks);
    snapshot = next;
    agentTasks = tasks;
    const selection = navigation.reconcile(snapshot.sessions);
    get('status').textContent = `Jamat ${status.identity.applicationVersion} online · ${snapshot.sessions.filter(s => s.life === 'live' || s.life === 'starting').length} běžících sessions · načteno ${new Date().toLocaleTimeString()}`;
    get('groups-status').textContent = snapshot.sessionGroups === undefined
      ? 'Tato verze Jamatu neposílá názvy a pořadí skupin. Zobrazuji kategorie a projekty; pro skupiny aktualizujte desktop.' : '';
    render();
    if (openTask) await showTask();
    else if (selection === 'retained') {
      previewControls();
      await preview(navigation.previewKind);
    } else if (selection === 'missing') {
      terminalPreview.clear();
      get('preview-status').textContent = 'Vybraná session už není dostupná ve vzdáleném seznamu.';
      previewControls();
    } else if (selection !== 'none')
      throw new Error('Neznámý stav výběru.');
  } catch (error) {
    get('status').textContent = `${error.message}${snapshot ? ' Zobrazený seznam je z posledního úspěšného načtení.' : ''}`;
    if (!get('preview').hidden)
      get('preview-status').textContent = 'Data se nepodařilo obnovit. Náhled nemusí být aktuální.';
  } finally {
    get('refresh').disabled = false;
    get('sessions').setAttribute('aria-busy', 'false');
  }
}

function render() {
  if (!snapshot || !expansion) return;
  const host = get('sessions');
  const focused = host.contains(document.activeElement) ? document.activeElement.dataset.key : null;
  const top = host.scrollTop;
  const query = get('search').value;
  const nodes = ComputerTree.build(snapshot, query, get('filter').value, agentTasks);
  let id = 0;
  function list(items) {
    const ul = document.createElement('ul');
    for (const node of items) {
      const li = document.createElement('li');
      li.className = `tree-${node.kind}`;
      const button = document.createElement('button');
      button.type = 'button';
      button.dataset.key = node.key;
      const label = document.createElement('span');
      label.className = 'row-title';
      if (node.kind === 'session') {
        const session = node.session;
        button.className = 'session';
        button.dataset.color = session.color ?? 'none';
        button.setAttribute('aria-pressed', String(navigation.selected?.sessionId === session.sessionId));
        label.textContent = session.title;
        button.title = session.tabTitle;
        const detail = document.createElement('small');
        detail.textContent = `${session.agent?.agentId || 'Terminal'} · ${ComputerTree.status(session)}`;
        button.append(label);
        if (node.automation !== null) {
          const chip = document.createElement('span');
          chip.className = 'automation';
          chip.dataset.automation = node.automation.state;
          chip.textContent = node.automation.text;
          chip.title = node.automation.title;
          button.append(chip);
        }
        button.append(detail);
        button.addEventListener('click', () => openSession(session));
        li.append(button);
        if (node.tasks.length) li.append(taskRows(node.tasks));
        if (node.children.length) li.append(list(node.children));
      } else if (node.kind === 'group' || node.kind === 'category' || node.kind === 'project' || node.kind === 'plan') {
        const expanded = expansion.expanded(node.collapseKey, node.kind, query.trim() !== '');
        button.className = 'branch';
        button.setAttribute('aria-expanded', String(expanded));
        const childId = `branch-${++id}`;
        button.setAttribute('aria-controls', childId);
        label.textContent = node.label;
        const count = document.createElement('span');
        count.className = 'count';
        count.textContent = String(node.count);
        count.setAttribute('aria-label', `${node.count} sessions`);
        button.append(label, count);
        button.disabled = query.trim() !== '';
        const toggle = value => {
          if (!expansion.set(node.collapseKey, value))
            get('preferences-status').textContent = 'Prohlížeč neumožňuje uložit rozbalení. Platí jen pro tuto stránku.';
          render();
        };
        button.addEventListener('click', () => toggle(!expanded));
        button.addEventListener('keydown', event => {
          if (event.key === 'ArrowRight' && !expanded) { event.preventDefault(); toggle(true); }
          else if (event.key === 'ArrowLeft' && expanded) { event.preventDefault(); toggle(false); }
        });
        const children = list(node.children);
        children.id = childId;
        children.hidden = !expanded;
        li.append(button, children);
      } else
        throw new Error('Neznámý druh řádku.');
      ul.append(li);
    }
    return ul;
  }
  host.replaceChildren(list(nodes));
  if (!nodes.length) {
    const empty = document.createElement('p');
    empty.className = 'empty';
    empty.textContent = snapshot.sessions.length ? 'Žádné sessions pro tento filtr.' : 'Počítač nemá dostupné sessions.';
    host.append(empty);
  }
  host.scrollTop = top;
  if (focused)
    [...host.querySelectorAll('button')].find(button => button.dataset.key === focused)?.focus({ preventScroll: true });
}

function taskRows(tasks) {
  const ul = document.createElement('ul');
  ul.className = 'agent-tasks';
  for (const task of tasks) {
    const li = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'agent-task';
    button.dataset.key = `agent-task:${task.taskId}`;
    button.dataset.state = task.state;
    button.setAttribute('aria-pressed', String(openTask?.taskId === task.taskId));
    const label = document.createElement('span');
    label.className = 'row-title';
    label.textContent = task.title;
    const detail = document.createElement('small');
    detail.textContent = `${task.agentId} · ${ComputerTree.taskStatus(task.state)}`;
    button.append(label, detail);
    button.addEventListener('click', () => openAgentTask(task));
    li.append(button);
    ul.append(li);
  }
  return ul;
}

function openAgentTask(task) {
  returningScroll = window.scrollY;
  navigation.close();
  terminalPreview.clear();
  previewStamp = '';
  openTask = { taskId: task.taskId };
  get('session-title').textContent = task.title;
  document.querySelector('.preview-actions').hidden = true;
  get('preview').hidden = false;
  document.body.dataset.view = 'detail';
  render();
  if (matchMedia('(max-width:720px)').matches) {
    window.scrollTo(0, 0);
    get('close-preview').focus({ preventScroll: true });
  }
  void showTask();
}

/** Reads the task from its first event in pages of 256, at most 20, as the desktop pane does. */
async function readTask(taskId) {
  let afterSeq = 0;
  let info = null;
  const events = [];
  for (let page = 0; page < 20; page++) {
    const data = await api(`agent-task?taskId=${encodeURIComponent(taskId)}&afterSeq=${afterSeq}`);
    info = data.info;
    events.push(...data.events);
    if (data.events.length < 256) break;
    afterSeq = data.events.at(-1).seq;
  }
  return { info, events };
}

async function showTask(note = null) {
  if (!openTask) return;
  const taskId = openTask.taskId;
  const revision = ++taskRevision;
  get('preview-status').textContent = 'Načítám úlohu…';
  try {
    const page = await readTask(taskId);
    if (revision !== taskRevision || openTask?.taskId !== taskId) return;
    get('session-title').textContent = page.info.title;
    renderTask(page.info, page.events);
    get('preview-status').textContent = note ?? `${page.info.agentId} · ${ComputerTree.taskStatus(page.info.state)}`;
  } catch (error) {
    if (revision === taskRevision) get('preview-status').textContent = note === null ? error.message : `${note} ${error.message}`;
  }
}

function renderTask(info, events) {
  const content = get('content');
  content.replaceChildren();
  const actions = ComputerTree.taskActions(info, agentTasks?.operations ?? []);
  const taskId = info.taskId;
  const button = (text, onClick) => {
    const element = document.createElement('button');
    element.type = 'button';
    element.textContent = text;
    element.addEventListener('click', () => onClick(element));
    return element;
  };
  for (const request of info.pending) {
    const box = document.createElement('div');
    box.className = 'task-request';
    const label = document.createElement('p');
    if (request.kind === 'question') {
      label.textContent = `Agent se ptá: ${request.text}`;
      box.append(label);
      if (actions.includes('answer')) {
        const text = document.createElement('textarea');
        text.setAttribute('aria-label', 'Odpověď');
        const send = button('Odeslat', () => taskCommand('answer', { taskId, requestId: request.requestId, text: text.value }));
        send.disabled = true;
        text.addEventListener('input', () => { send.disabled = text.value.trim() === ''; });
        box.append(text, send);
      }
    } else if (request.kind === 'permission') {
      label.textContent = `Agent chce spustit ${request.tool}: ${request.summary}`;
      box.append(label);
      if (actions.includes('permission')) {
        const choices = document.createElement('div');
        choices.className = 'task-choices';
        choices.append(button('Povolit', () => taskCommand('permission', { taskId, requestId: request.requestId, allow: true })),
          button('Zamítnout', () => taskCommand('permission', { taskId, requestId: request.requestId, allow: false })));
        box.append(choices);
      }
    } else
      throw new Error('Neznámý druh požadavku.');
    content.append(box);
  }
  const commands = document.createElement('div');
  commands.className = 'task-choices';
  if (actions.includes('cancel')) commands.append(button('Zrušit', () => taskCommand('cancel', { taskId })));
  if (actions.includes('open-in-terminal')) commands.append(button('Otevřít v terminálu', () => taskCommand('open-in-terminal', { taskId })));
  if (commands.childElementCount) content.append(commands);
  const log = document.createElement('pre');
  log.textContent = [...events.map(event => ComputerTree.taskEventText(event)).filter(line => line !== null),
    ...info.outcome === null ? [] : [ComputerTree.taskOutcomeText(info.outcome)]].join('\n\n');
  content.append(log);
}

async function taskCommand(path, body) {
  for (const element of get('content').querySelectorAll('button, textarea')) element.disabled = true;
  try {
    const answer = await api(`agent-task/${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    if (path === 'open-in-terminal') {
      await refresh();
      const session = snapshot?.sessions.find(one => one.sessionId === answer.sessionId);
      if (session) { openTask = null; openSession(session); return; }
      await showTask('Terminál běží na počítači; v seznamu se objeví po obnovení.');
      return;
    }
    await showTask();
  } catch (error) {
    await showTask(`Nepřijato: ${error.message}`);
  }
}

function openSession(session) {
  returningScroll = window.scrollY;
  openTask = null;
  document.querySelector('.preview-actions').hidden = false;
  navigation.select(session);
  get('session-title').textContent = session.tabTitle;
  get('preview').hidden = false;
  document.body.dataset.view = 'detail';
  previewControls();
  render();
  if (matchMedia('(max-width:720px)').matches) {
    window.scrollTo(0, 0);
    get('close-preview').focus({ preventScroll: true });
  }
  void preview(navigation.previewKind);
}

function previewControls() {
  const session = navigation.selected;
  if (session) get('session-title').textContent = session.tabTitle;
  get('terminal').disabled = !session || session.life !== 'live';
  get('transcript').disabled = !session;
  get('terminal').setAttribute('aria-pressed', String(navigation.previewKind === 'terminal'));
  get('transcript').setAttribute('aria-pressed', String(navigation.previewKind === 'transcript'));
}

async function preview(kind) {
  const session = navigation.selected;
  if (!session) return;
  const sequence = navigation.begin(kind);
  previewControls();
  const stamp = `${session.sessionId}/${kind}`;
  const scroll = stamp === previewStamp ? get('content').scrollTop : 0;
  const scrollLeft = stamp === previewStamp ? get('content').scrollLeft : 0;
  previewStamp = stamp;
  terminalPreview.clear();
  if (kind === 'terminal' && session.life !== 'live') {
    get('preview-status').textContent = 'Tato session už nemá běžící terminál. Otevřete konverzaci.';
    return;
  }
  get('preview-status').textContent = 'Načítám náhled…';
  try {
    const data = await api(`${kind}?sessionId=${encodeURIComponent(session.sessionId)}`);
    if (!navigation.accepts(sequence)) return;
    if (kind === 'terminal') {
      terminalPreview.show(data.snapshot.projection, () => {
        if (!navigation.accepts(sequence)) return;
        get('content').scrollTop = scroll;
        get('content').scrollLeft = scrollLeft;
      });
      get('preview-status').textContent = data.snapshot.projection.screenTruncated ? 'Aktuální obrazovka, zkrácený náhled.' : 'Aktuální obrazovka terminálu.';
    } else if (kind === 'transcript') {
      const reading = data.reading;
      if (reading.kind === 'messages') {
        const transcript = document.createElement('pre');
        transcript.textContent = reading.messages.map(message => `${message.role === 'user' ? 'Vy' : 'Asistent'}${message.at ? ` · ${new Date(message.at).toLocaleString()}` : ''}\n${message.text}${message.textTruncated ? '\n[Zpráva zkrácena]' : ''}`).join('\n\n');
        get('content').append(transcript);
        get('preview-status').textContent = reading.earlierContentOmitted ? 'Poslední zprávy, starší část není v náhledu.' : 'Náhled konverzace.';
      } else if (reading.kind === 'none')
        get('preview-status').textContent = reading.reason;
      else
        throw new Error('Neznámý formát konverzace.');
    } else
      throw new Error('Neznámý náhled.');
    get('content').scrollTop = scroll;
  } catch (error) {
    if (navigation.accepts(sequence)) get('preview-status').textContent = error.message;
  }
}

get('refresh').addEventListener('click', refresh);
get('search').addEventListener('input', render);
get('filter').addEventListener('change', render);
get('terminal').addEventListener('click', () => preview('terminal'));
get('transcript').addEventListener('click', () => preview('transcript'));
get('close-preview').addEventListener('click', () => {
  const selected = openTask === null ? `session:${navigation.selected?.sessionId}` : `agent-task:${openTask.taskId}`;
  openTask = null;
  document.querySelector('.preview-actions').hidden = false;
  navigation.close();
  get('preview').hidden = true;
  terminalPreview.clear();
  document.body.dataset.view = 'list';
  render();
  window.scrollTo(0, returningScroll);
  [...get('sessions').querySelectorAll('button')].find(button => button.dataset.key === selected)?.focus({ preventScroll: true });
});

async function initialize() {
  if (!pcId || !/^[\w-]+$/.test(pcId)) {
    get('status').textContent = 'Vyberte počítač na úvodní stránce.';
    return;
  }
  try {
    const [auth, pcs] = await Promise.all([read('/api/auth/session'), read('/api/pcs')]);
    let storage = null;
    try { storage = window.localStorage; } catch { /* Storage can be disabled by the browser. */ }
    expansion = new ComputerExpansion(storage, auth.user, pcId);
    new SessionLauncher(api, async sessionId => {
      await refresh();
      if (!snapshot?.sessions.some(session => session.sessionId === sessionId)) await refresh();
      const session = snapshot?.sessions.find(session => session.sessionId === sessionId);
      if (!session) throw new Error('Session není v seznamu.');
      openSession(session);
    }, () => navigation.selected?.project, storage, auth.user, pcId);
    get('account').textContent = auth.user;
    get('computer-name').textContent = pcs.pcs?.find(pc => pc.id === pcId)?.label || 'Jamat';
    await refresh();
  } catch (error) {
    get('status').textContent = error.message;
  }
}
void initialize();
