import { expect, test } from 'vitest';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import type { LauncherState, WakeServiceProblem } from '../app/miniWolClient.js';
import { cardView, footerText, problemText, invitationCountdown, invitationWarning, invitationInstructions, type WakeServiceState } from './wakeServiceModel.js';
import * as WakeServiceModel from './wakeServiceModel.js';

const ready: WakeServiceState = { state: 'ready', version: '2.0.0', computers: [
  { id: 'office', hasLauncher: true }, { id: 'plain', hasLauncher: false },
] };

test('missing target explains repair while old responses and online peers keep their behavior', () => {
  expect(cardView(false, ready, 'office', 'failed', undefined, undefined, 'target-missing').launcherText!).toMatch(/Autolauncher/);
  expect(cardView(false, ready, 'office', 'failed', undefined, undefined, 'C:/private.exe').launcherText).toBe(cardView(false, ready, 'office', 'failed').launcherText);
  expect(cardView(true, ready, 'office', 'failed', undefined, undefined, 'target-missing').launcherText).toBe('Jamat je připojený.');
});

test('online peer wins and only MiniWol computers offer wake', () => {
  expect(cardView(true, ready, 'office', 'unavailable', { kind: 'waking' })).toStrictEqual({
    launcherText: 'Jamat je připojený.', showWake: false, showStart: false, showSetup: true,
  });
  expect(cardView(false, ready, 'laptop', undefined).showWake).toBe(false);
  expect(cardView(false, ready, 'plain', undefined).showWake).toBe(true);
  expect(cardView(false, ready, 'plain', undefined).launcherText).toBe(undefined);
  expect(cardView(false, { state: 'needs-update' }, 'office', 'ready')).toStrictEqual({
    showWake: false, showStart: false, showSetup: false,
  });
  expect(footerText({ state: 'needs-update' })).toBe('Služba probouzení potřebuje aktualizaci.');
  expect(footerText(ready)).toBe('Služba probouzení 2.0.0');
});

test('invitation instructions, warning and countdown describe expiry and replacement', () => {
  for (const [seconds, text] of [[300, 'Platí ještě 5:00'], [61, 'Platí ještě 1:01'], [1, 'Platí ještě 0:01'],
    [0, 'Pozvánka vypršela. Vytvořte novou.']] as const)
    expect(invitationCountdown(seconds)).toBe(text);
  expect(invitationWarning('Local PC')).toBe('Pozvánku použijte přímo na počítači Local PC v domácí síti, ne přes VPN. Nová pozvánka zneplatní předchozí.');
  expect(invitationInstructions('Local PC')).toStrictEqual([
    'Na počítači Local PC otevřete Jamat a přejděte do Nastavení → Autolauncher.',
    'Zkopírujte celou pozvánku níže a vložte ji do pole v nastavení.',
    'Potvrďte instalaci spouštěče pro aktuální profil.',
  ]);
});

test('launcher states and wake notices retain their Czech meanings', () => {
  const texts: Record<LauncherState, string> = {
    ready: 'Jamat je připravený.', stopped: 'Jamat je vypnutý.', starting: 'Jamat se spouští. Za chvíli obnovte stav.',
    failed: 'Spuštění Jamatu selhalo. Zkontrolujte spouštěč na počítači.',
    unavailable: 'Spouštěč Jamatu není dostupný. Probuďte počítač a obnovte stav.',
  };
  for (const [state, text] of Object.entries(texts))
    expect(cardView(false, ready, 'office', state as LauncherState).launcherText).toBe(text);
  expect(cardView(false, ready, 'office', undefined, { kind: 'waking' }).notice).toBe('Paket odeslán. Probuzení zatím není ověřené.');
  expect(cardView(false, ready, 'office', undefined, { kind: 'wake-timeout' }).notice).toBe('Počítač zatím neodpovídá.');
});

test('all problems and service failures have Czech text and unknown variants throw', () => {
  const problems: WakeServiceProblem[] = ['unreachable', 'needs-update', 'key-rejected', 'unknown-computer',
    'no-launcher', 'rate-limited', 'wol-send-failed', 'launcher-unavailable', 'protocol-error'];
  for (const problem of problems) expect(problemText(problem).length > 15).toBeTruthy();
  expect(problemText('rate-limited', 3)).toBe('Příliš mnoho požadavků, zkuste to za 3 s.');
  for (const state of ['not-configured', 'unreachable', 'needs-update', 'key-rejected', 'protocol-error'] as const)
    expect(footerText({ state }).length > 15).toBeTruthy();
  expect(() => problemText('unexpected' as WakeServiceProblem)).toThrow(/Unknown/);
  expect(() => footerText({ state: 'unexpected' } as unknown as WakeServiceState)).toThrow(/Unknown/);
});

test('start stays visible offline and its outcome yields to failure, readiness and online peer', () => {
  expect(cardView(false, ready, 'office', 'starting', { kind: 'starting' }).notice).toBe('Jamat se spouští. Za chvíli obnovte stav.');
  const failed = cardView(false, ready, 'office', 'failed', { kind: 'starting' });
  expect(failed.launcherText).toBe('Spuštění Jamatu selhalo. Zkontrolujte spouštěč na počítači.');
  expect(failed.notice).toBe(undefined);
  expect(failed.showStart).toBe(true);
  const online = cardView(true, ready, 'office', 'starting', { kind: 'starting' });
  expect(online.launcherText).toBe('Jamat je připojený.');
  expect(online.notice).toBe(undefined);
  expect(online.showStart).toBe(false);
  const expired = cardView(false, ready, 'office', 'starting', { kind: 'start-timeout' });
  expect(expired.launcherText).toBe('Jamat se spouští. Za chvíli obnovte stav.');
  expect(expired.notice).toBe('Jamat se zatím nepřipojil.');
  expect(cardView(false, ready, 'plain', undefined).showStart).toBe(false);
});

interface PageElement {
  tag: string;
  textContent: string;
  disabled: boolean;
  value?: string;
  readOnly?: boolean;
  onclick?: () => Promise<void>;
  children: PageElement[];
  append(...children: PageElement[]): void;
  appendChild(child: PageElement): void;
  replaceChildren(...children: PageElement[]): void;
  setAttribute(): void;
}

function pageHarness(send: (path: string, options?: RequestInit) => Promise<unknown>, responseStatus = 200) {
  const element = (tag: string): PageElement => ({ tag, textContent: '', disabled: false, children: [],
    append(...children) { this.children.push(...children); }, appendChild(child) { this.children.push(child); },
    replaceChildren(...children) { this.children = children; }, setAttribute() {},
  });
  const list = element('div');
  const footer = element('footer');
  const copied: string[] = [];
  const redirects: string[] = [];
  const navigations: string[] = [];
  const intervals = new Map<number, { callback: () => Promise<void>; milliseconds: number }>();
  const timeouts = new Map<number, { callback: () => void; milliseconds: number }>();
  let timer = 0;
  const html = readFileSync(new URL('./index.html', import.meta.url), 'utf8');
  const script = html.split('<script>')[1].split('// --- Init ---')[0];
  const api = runInNewContext(script + `
    ${responseStatus === 200 ? 'globalApi = send;' : ''}
    wakeService = { state: 'ready', version: '2.0.0', computers: [{ id: 'office', hasLauncher: true }] };
    allPcs = [{ id: 'office', label: 'Local PC', online: false }];
    ({ runWakeAction, startWakePoll, stopWakePoll, renderPcCards, refreshWakeService, refreshLauncher,
      action: () => wakeActions.get('office'), launcher: () => launcherStates.get('office'),
      service: () => wakeService, readProblem: () => launcherReadProblems.get('office'),
      polling: () => wakePolls.has('office'), refresh: () => renderPcCards() });`, {
    send, WakeServiceModel, document: { createElement: element,
      getElementById: (id: string) => id === 'wake-service-status' ? footer : list },
    performance: { now: () => 0 }, navigator: { clipboard: { writeText: async (text: string) => { copied.push(text); } } },
    window: { location: { replace: (path: string) => redirects.push(path), assign: (path: string) => navigations.push(path) } },
    fetch: async (path: string, options?: RequestInit) => ({ status: responseStatus, json: () => send(path, options) }),
    setInterval: (callback: () => Promise<void>, milliseconds: number) => { intervals.set(++timer, { callback, milliseconds }); return timer; },
    clearInterval: (id: number) => intervals.delete(id),
    setTimeout: (callback: () => void, milliseconds: number) => { timeouts.set(++timer, { callback, milliseconds }); return timer; },
    clearTimeout: (id: number) => timeouts.delete(id),
  }) as { runWakeAction(id: string, action: string): Promise<void>; renderPcCards(): void; refresh(): void;
    refreshWakeService(): Promise<void>; refreshLauncher(id: string): Promise<string | undefined>;
    action(): { kind: string; problem?: string }; launcher(): string; polling(): boolean;
    service(): WakeServiceState; readProblem(): { problem: string } | undefined };
  const buttons = () => list.children[0].children[3].children.filter(child => child.tag === 'button');
  return { api, buttons, intervals, timeouts, list, footer, copied, redirects, navigations };
}

test('actual page keeps one in-flight start across rerenders and disables its buttons', async () => {
  let finish!: (value: unknown) => void;
  let calls = 0;
  const page = pageHarness(async () => { calls++; return new Promise(resolve => { finish = resolve; }); });
  const first = page.api.runWakeAction('office', 'start');
  expect(page.buttons().every(button => button.disabled)).toBeTruthy();
  page.api.refresh();
  expect(page.buttons().every(button => button.disabled)).toBeTruthy();
  await page.api.runWakeAction('office', 'start');
  expect(calls).toBe(1);
  finish({ state: 'starting' });
  await first;
  expect(page.buttons().every(button => !button.disabled)).toBeTruthy();
  expect(page.api.action().kind).toBe('starting');
  expect([...page.intervals.values()][0].milliseconds).toBe(3000);
  expect([...page.timeouts.values()][0].milliseconds).toBe(180000);
});

test('actual page polls only status, stops on ready or failed and ends at its deadline', async () => {
  for (const end of ['ready', 'failed', 'timeout']) {
    const mutations: string[] = [];
    let state = 'starting';
    const page = pageHarness(async (path, options) => {
      if (options?.method === 'POST') mutations.push(path);
      return path.startsWith('/pc-status') ? { online: false } : { state };
    });
    await page.api.runWakeAction('office', 'start');
    state = end === 'timeout' ? 'starting' : end;
    await [...page.intervals.values()][0].callback();
    if (end === 'timeout') {
      [...page.timeouts.values()][0].callback();
      expect(page.api.action().kind).toBe('start-timeout');
    } else
      expect(page.api.launcher()).toBe(end);
    expect(page.api.polling()).toBe(false);
    expect(page.intervals.size).toBe(0);
    expect(mutations.length).toBe(1);
  }
  const wake = pageHarness(async path => path.endsWith('/wake') ? { sent: true } : { online: false });
  await wake.api.runWakeAction('office', 'wake');
  expect([...wake.timeouts.values()][0].milliseconds).toBe(90000);
  [...wake.timeouts.values()][0].callback();
  expect(wake.api.action().kind).toBe('wake-timeout');
  expect(wake.api.polling()).toBe(false);
});

test('actual invitation page warns before issuance, renders read-only text and copies exactly that text', async () => {
  const url = `http://127.0.0.1:9009/#autolauncher=${'a'.repeat(64)}`;
  let calls = 0;
  let issue!: (value: unknown) => void;
  const page = pageHarness(async () => { calls++; return new Promise(resolve => { issue = resolve; }); });
  page.api.renderPcCards();
  expect(page.list.children[0].children[3].children.find(child => child.tag === 'p')?.textContent).toBe('Pozvánku použijte přímo na počítači Local PC v domácí síti, ne přes VPN. Nová pozvánka zneplatní předchozí.');
  const first = page.api.runWakeAction('office', 'invitation');
  page.api.refresh();
  expect(page.buttons().every(button => button.disabled)).toBeTruthy();
  await page.api.runWakeAction('office', 'invitation');
  expect(calls).toBe(1);
  issue({ invitationUrl: url, expiresInSeconds: 300 });
  await first;
  const panel = page.list.children[0].children.find(child => child.tag === 'section')!;
  const field = panel.children.find(child => child.tag === 'textarea')!;
  expect(field.value === url).toBe(true);
  expect(field.readOnly).toBe(true);
  expect(panel.children.some(child => child.tag === 'a')).toBe(false);
  const copy = panel.children.find(child => child.tag === 'button')!;
  await copy.onclick!();
  expect(page.copied[0] === field.value).toBe(true);
  expect(panel.children.some(child => child.textContent === 'Platí ještě 5:00')).toBe(true);
  expect(panel.children.some(child => child.textContent === 'Po obnovení stránky pozvánka zmizí.')).toBe(true);
});

test('actual page redirects on 401 without retrying a mutation or keeping its poll', async () => {
  const calls: string[] = [];
  const page = pageHarness(async path => { calls.push(path); return { loginUrl: '/login' }; }, 401);
  await page.api.runWakeAction('office', 'start');
  await page.api.runWakeAction('office', 'start');
  expect(page.redirects).toStrictEqual(['/login']);
  expect(calls).toStrictEqual(['/api/wake-service/office/start']);
  expect(page.intervals.size).toBe(0);
  expect(page.api.polling()).toBe(false);
});

test('accepted wake follows every launcher state until peer connection and automatically selects the PC', async () => {
  let online = false;
  let state = 'unavailable';
  let mutations = 0;
  const page = pageHarness(async (path, options) => {
    if (options?.method === 'POST') { mutations++; return { sent: true }; }
    return path.startsWith('/pc-status') ? { online, href: '/computer.html?pc=office' } : { state };
  });
  await page.api.runWakeAction('office', 'wake');
  const poll = [...page.intervals.values()][0];
  const deadline = [...page.timeouts.keys()][0];
  expect(page.timeouts.get(deadline)!.milliseconds).toBe(90000);
  for (state of ['unavailable', 'stopped', 'starting', 'failed', 'ready']) {
    await poll.callback();
    expect(page.api.launcher()).toBe(state);
    expect(page.api.polling()).toBe(true);
    expect(page.api.action().kind).toBe('waking');
    expect(page.timeouts.has(deadline)).toBe(true);
    expect(page.navigations.length).toBe(0);
  }
  online = true;
  await poll.callback();
  expect(page.api.polling()).toBe(false);
  expect(page.intervals.size).toBe(0);
  expect(page.timeouts.has(deadline)).toBe(false);
  const selection = [...page.timeouts.values()].find(timer => timer.milliseconds === 500)!;
  selection.callback();
  expect(page.navigations).toStrictEqual(['/computer.html?pc=office']);
  expect(mutations).toBe(1);
});

test('wake still expires at 90 seconds when its launcher answers but the peer never connects', async () => {
  const page = pageHarness(async path => path.endsWith('/wake') ? { sent: true }
    : path.startsWith('/pc-status') ? { online: false } : { state: 'ready' });
  await page.api.runWakeAction('office', 'wake');
  await [...page.intervals.values()][0].callback();
  expect(page.api.polling()).toBe(true);
  const deadline = [...page.timeouts.values()][0];
  expect(deadline.milliseconds).toBe(90000);
  deadline.callback();
  expect(page.api.polling()).toBe(false);
  expect(page.api.action().kind).toBe('wake-timeout');
  expect(page.api.launcher()).toBe('ready');
  expect(page.navigations.length).toBe(0);
});

test('older service and launcher refreshes cannot replace a newer healthy state', async () => {
  const serviceReplies: ((result: unknown) => void)[] = [];
  const launcherReplies: ((result: unknown) => void)[] = [];
  const page = pageHarness(async path => new Promise(resolve => {
    if (path === '/wake-service') serviceReplies.push(resolve);
    else launcherReplies.push(resolve);
  }));
  const olderService = page.api.refreshWakeService();
  const newerService = page.api.refreshWakeService();
  serviceReplies[1]({ state: 'ready', version: '2.0.1', computers: [{ id: 'office', hasLauncher: true }] });
  await newerService;
  launcherReplies[0]({ state: 'stopped' });
  await Promise.resolve();
  serviceReplies[0]({ state: 'unreachable' });
  await olderService;
  expect(page.api.service().state).toBe('ready');
  expect(page.footer.textContent).toBe('Služba probouzení 2.0.1');
  expect(page.buttons().map(button => button.textContent)).toStrictEqual(['Probudit', 'Spustit Jamat', 'Nastavit spouštění Jamatu']);
  expect(launcherReplies.length).toBe(1);
  const olderLauncher = page.api.refreshLauncher('office');
  const newerLauncher = page.api.refreshLauncher('office');
  launcherReplies[2]({ state: 'ready' });
  await newerLauncher;
  launcherReplies[1]({ problem: 'unreachable' });
  await olderLauncher;
  expect(page.api.launcher()).toBe('ready');
  expect(page.api.readProblem()).toBe(undefined);
  expect(page.list.children[0].children[2].textContent).toBe('Jamat je připravený.');
});

test('launcher read recovery clears only the read problem and preserves wake progress and mutation errors', async () => {
  let readFailure = true;
  let mutationFailure = false;
  const page = pageHarness(async (path, options) => {
    if (options?.method === 'POST') return mutationFailure ? { problem: 'rate-limited', retryAfter: 3 } : { sent: true };
    return path.startsWith('/pc-status') ? { online: false }
      : readFailure ? { problem: 'unreachable' } : { state: 'starting' };
  });
  await page.api.runWakeAction('office', 'wake');
  const poll = [...page.intervals.values()][0];
  await poll.callback();
  expect(page.api.readProblem()?.problem).toBe('unreachable');
  expect(page.api.action().kind).toBe('waking');
  expect(page.list.children[0].children[4].textContent).toBe('Paket odeslán. Probuzení zatím není ověřené.');
  expect(page.list.children[0].children[5].textContent).toBe('Služba probouzení není dostupná.');
  readFailure = false;
  await page.api.refreshLauncher('office');
  expect(page.api.readProblem()).toBe(undefined);
  expect(page.api.action().kind).toBe('waking');
  expect(page.list.children[0].children.length).toBe(5);
  mutationFailure = true;
  await page.api.runWakeAction('office', 'wake');
  readFailure = true;
  await page.api.refreshLauncher('office');
  expect(page.api.readProblem()?.problem).toBe('unreachable');
  readFailure = false;
  await poll.callback();
  expect(page.api.readProblem()).toBe(undefined);
  expect(page.api.action().problem).toBe('rate-limited');
  expect(page.api.polling()).toBe(true);
  expect(page.list.children[0].children[4].textContent).toBe('Příliš mnoho požadavků, zkuste to za 3 s.');
  expect(page.list.children[0].children.length).toBe(5);
});

test('rejected repeat actions preserve the accepted wake poll and its original deadline', async () => {
  for (const repeat of ['wake', 'start']) {
    let online = false;
    let posts = 0;
    let rejectRepeat!: (result: unknown) => void;
    const page = pageHarness(async (path, options) => {
      if (options?.method === 'POST') {
        if (++posts === 1) return { sent: true };
        return new Promise(resolve => { rejectRepeat = resolve; });
      }
      return path.startsWith('/pc-status') ? { online, href: '/computer.html?pc=office' } : { state: 'starting' };
    });
    await page.api.runWakeAction('office', 'wake');
    const [pollId, poll] = [...page.intervals.entries()][0];
    const deadlineId = [...page.timeouts.keys()][0];
    const repeated = page.api.runWakeAction('office', repeat);
    expect(page.api.polling()).toBe(true);
    await page.api.runWakeAction('office', repeat);
    expect(posts).toBe(2);
    rejectRepeat({ problem: 'rate-limited', retryAfter: 3 });
    await repeated;
    expect(page.intervals.get(pollId)).toBe(poll);
    expect(page.timeouts.has(deadlineId)).toBe(true);
    await poll.callback();
    expect(page.api.polling()).toBe(true);
    expect(page.api.action().problem).toBe('rate-limited');
    online = true;
    await poll.callback();
    expect(page.api.polling()).toBe(false);
    [...page.timeouts.values()].find(timer => timer.milliseconds === 500)!.callback();
    expect(page.navigations).toStrictEqual(['/computer.html?pc=office']);
    expect(posts).toBe(2);
  }
});

test('a launcher read begun during a mutation cannot overwrite its accepted starting result', async () => {
  let accept!: (result: unknown) => void;
  let finishRead!: (result: unknown) => void;
  const page = pageHarness(async (_path, options) => new Promise(resolve => {
    if (options?.method === 'POST') accept = resolve;
    else finishRead = resolve;
  }));
  const start = page.api.runWakeAction('office', 'start');
  const staleRead = page.api.refreshLauncher('office');
  accept({ state: 'starting' });
  await start;
  finishRead({ state: 'stopped' });
  await staleRead;
  expect(page.api.launcher()).toBe('starting');
  expect(page.api.action().kind).toBe('starting');
  expect(page.api.polling()).toBe(true);
});

test('built wakeServiceModel.js defines the WakeServiceModel global of a classic script', () => {
  const context: { WakeServiceModel?: Record<string, unknown> } = {};
  runInNewContext(readFileSync(new URL('../dist/web/wakeServiceModel.js', import.meta.url), 'utf8'), context);
  for (const name of ['footerText', 'cardView', 'invitationWarning', 'invitationInstructions', 'invitationCountdown'])
    expect(typeof context.WakeServiceModel?.[name], name).toBe('function');
  expect((context.WakeServiceModel!.footerText as typeof footerText)(ready)).toBe('Služba probouzení 2.0.0');
});
