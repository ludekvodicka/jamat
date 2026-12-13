import { once } from 'node:events';
import { createServer, request } from 'node:http';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { App } from './app.js';
import { AppContext } from './appContext.js';
import type { RelayConfig } from './appConfig.js';

describe('wake service is authenticated, optional and independent of the PC registry', () => {
  let upstreamStatus = 200;
  let launcherState = 'stopped';
  let launcherError: string | undefined;
  let wakeLimited = false;
  let startStatus = 202;
  let startBody = { state: 'starting' } as { state?: string; error?: string };
  let invitationUrl = '';
  let invitationLimited = false;
  const calls: string[] = [];
  let upstream!: ReturnType<typeof createServer>;
  let config!: RelayConfig;
  let app!: App;
  let base = '';
  let cookie = '';
  const send = (path: string, authCookie = '', body?: string, withOrigin = true) => new Promise<{ status: number; headers: import('node:http').IncomingHttpHeaders; body: string }>((resolve, reject) => {
    const req = request(base + path, { method: body === undefined ? 'GET' : 'POST',
      headers: { host: new URL(config.origin).host, cookie: authCookie, ...(withOrigin ? { origin: config.origin } : {}), 'content-type': 'application/x-www-form-urlencoded' } }, res => {
      let text = '';
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body: text }));
    });
    req.on('error', reject);
    req.end(body);
  });

  beforeAll(async () => {
    upstream = createServer((req, res) => {
      calls.push(req.url!);
      expect(req.headers.authorization === `Bearer ${'0'.repeat(64)}`).toBe(true);
      expect(req.headers.origin).toBe(undefined);
      if (req.url === '/api/v1/computers/office/invitation') {
        expect(req.method).toBe('POST');
        res.writeHead(invitationLimited ? 429 : 200, { 'Content-Type': 'application/json', 'Retry-After': '10' });
        res.end(JSON.stringify(invitationLimited ? { error: 'rate-limited' } : { invitationUrl, expiresInSeconds: 300 }));
        return;
      }
      if (req.url === '/api/v1/computers/office/start') {
        expect(req.method).toBe('POST');
        res.writeHead(startStatus, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(startBody));
        return;
      }
      if (req.url === '/api/v1/computers/laptop/wake') {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'unknown-computer' }));
        return;
      }
      if (req.url === '/api/v1/computers/office/wake') {
        expect(req.method).toBe('POST');
        res.writeHead(wakeLimited ? 429 : 202, { 'Content-Type': 'application/json', 'Retry-After': '3' });
        res.end(JSON.stringify(wakeLimited ? { error: 'rate-limited' } : { sent: true }));
        return;
      }
      if (req.url === '/api/v1/computers/office/launcher') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ state: launcherState, error: launcherError }));
        return;
      }
      res.writeHead(upstreamStatus, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(upstreamStatus === 401 ? { error: 'unauthorized' } : req.url === '/api/v1/computers'
        ? { computers: [{ id: 'office', label: 'Local', hasLauncher: true }, { id: 'extra', hasLauncher: false }] }
        : { version: '2.0.0' }));
    });
    upstream.listen(0, '127.0.0.1');
    await once(upstream, 'listening');
    config = { origin: 'http://127.0.0.1', port: 0, username: 'admin',
      password: 'synthetic-password-for-local-tests-only', allowedEmails: [], buildTime: 'test',
      miniWol: { origin: `http://127.0.0.1:${(upstream.address() as { port: number }).port}`, apiKey: '0'.repeat(64) },
      pcs: [{ id: 'office', label: 'Local PC', ip: '127.0.0.1', agentPort: 1 },
        { id: 'laptop', label: 'Other PC', ip: '127.0.0.1', agentPort: 1 }] };
    app = new App(config, new AppContext(new URL('../web/', import.meta.url)));
    app.server.listen(0, '127.0.0.1');
    await once(app.server, 'listening');
    base = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
  });

  afterAll(() => {
    app.server.closeAllConnections();
    app.server.close();
    upstream.closeAllConnections();
    upstream.close();
  });

  test('requires authentication, checks readiness and rejects unauthorized upstream', async () => {
    const anonymous = await send('/api/wake-service');
    expect(anonymous.status).toBe(401);
    expect(JSON.parse(anonymous.body)).toStrictEqual({ error: 'Authentication required', loginUrl: '/login' });
    expect(calls.length).toBe(0);
    const form = await send('/login');
    const csrf = form.body.match(/name="csrf" value="([^"]+)"/)![1];
    const login = await send('/auth/password', form.headers['set-cookie']![0].split(';')[0],
      new URLSearchParams({ username: config.username, password: config.password, csrf }).toString());
    expect(login.status).toBe(303);
    cookie = login.headers['set-cookie']![0].split(';')[0];
    const state = await send('/api/wake-service', cookie);
    expect(JSON.parse(state.body)).toStrictEqual({ state: 'ready', version: '2.0.0', computers: [{ id: 'office', hasLauncher: true }] });
    expect(state.body.includes('0'.repeat(64))).toBe(false);
    upstreamStatus = 401;
    expect(JSON.parse((await send('/api/wake-service', cookie)).body)).toStrictEqual({ state: 'key-rejected' });
    expect(JSON.parse((await send('/api/pcs', cookie)).body)).toStrictEqual({ pcs: [{ id: 'office', label: 'Local PC' }, { id: 'laptop', label: 'Other PC' }] });
    upstreamStatus = 200;
  });
  test('wake passes POST, requires Origin, scopes relay IDs and maps upstream failures', async () => {
    const before = calls.length;
    expect((await send('/api/wake-service/office/wake', cookie, '', false)).status).toBe(403);
    expect((await send('/api/wake-service/nope/wake', cookie, '')).status).toBe(404);
    expect(calls.length).toBe(before);
    const wake = await send('/api/wake-service/office/wake', cookie, '');
    expect(wake.status).toBe(202);
    expect(JSON.parse(wake.body)).toStrictEqual({ sent: true });
    expect(calls.at(-1)).toBe('/api/v1/computers/office/wake');
    const absent = await send('/api/wake-service/laptop/wake', cookie, '');
    expect(absent.status).toBe(404);
    expect(JSON.parse(absent.body)).toStrictEqual({ problem: 'unknown-computer' });
    wakeLimited = true;
    const limited = await send('/api/wake-service/office/wake', cookie, '');
    expect(limited.status).toBe(429);
    expect(limited.headers['retry-after']).toBe('3');
    expect(JSON.parse(limited.body)).toStrictEqual({ problem: 'rate-limited', retryAfter: 3 });
  });
  test('launcher passes every closed state', async () => {
    for (const state of ['ready', 'stopped', 'starting', 'failed', 'unavailable']) {
      launcherState = state;
      const response = await send('/api/wake-service/office/launcher', cookie);
      expect(response.status).toBe(200);
      expect(JSON.parse(response.body)).toStrictEqual({ state });
    }
  });
  test('launcher forwards safe failure detail and strips private upstream text', async () => {
    launcherState = 'failed';
    launcherError = 'target-missing';
    expect(JSON.parse((await send('/api/wake-service/office/launcher', cookie)).body)).toStrictEqual({ state: 'failed', error: 'target-missing' });
    launcherError = 'C:/private/secret.exe';
    expect(JSON.parse((await send('/api/wake-service/office/launcher', cookie)).body)).toStrictEqual({ state: 'failed' });
    launcherError = undefined;
  });
  test('start passes 202 starting and 200 ready, protects Origin and maps failures', async () => {
    const before = calls.length;
    expect((await send('/api/wake-service/office/start', cookie, '', false)).status).toBe(403);
    expect(calls.length).toBe(before);
    for (const [status, state] of [[202, 'starting'], [200, 'ready']] as const) {
      startStatus = status;
      startBody = { state };
      const response = await send('/api/wake-service/office/start', cookie, '');
      expect(response.status).toBe(status);
      expect(JSON.parse(response.body)).toStrictEqual({ state });
    }
    for (const [status, error] of [[502, 'launcher-unavailable'], [409, 'no-launcher']] as const) {
      startStatus = status;
      startBody = { error };
      const response = await send('/api/wake-service/office/start', cookie, '');
      expect(response.status).toBe(status);
      expect(JSON.parse(response.body)).toStrictEqual({ problem: error });
    }
    startStatus = 202;
    startBody = { state: 'ready' };
    expect(JSON.parse((await send('/api/wake-service/office/start', cookie, '')).body)).toStrictEqual({ problem: 'protocol-error' });
  });
  test('invitation passes unchanged with no-store, validates its origin and rate limit', async () => {
    const before = calls.length;
    expect((await send('/api/wake-service/office/invitation', cookie, '', false)).status).toBe(403);
    expect(calls.length).toBe(before);
    const valid = `${config.miniWol!.origin}/#autolauncher=${'a'.repeat(64)}`;
    invitationUrl = valid;
    const response = await send('/api/wake-service/office/invitation', cookie, '');
    expect(response.status).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    const invitation = JSON.parse(response.body);
    expect(invitation.invitationUrl === valid).toBe(true);
    expect(invitation.expiresInSeconds).toBe(300);
    expect(calls.at(-1)).toBe('/api/v1/computers/office/invitation');
    for (const invalid of [valid.replace(config.miniWol!.origin, 'https://relay.invalid'),
      valid.replace('/#', '/?token=x#'), valid.replace('/#', '/path#'), valid + 'x', valid.replace(/a$/, 'A')]) {
      invitationUrl = invalid;
      const rejected = await send('/api/wake-service/office/invitation', cookie, '');
      expect(rejected.status).toBe(502);
      expect(JSON.parse(rejected.body)).toStrictEqual({ problem: 'protocol-error' });
    }
    invitationLimited = true;
    const limited = await send('/api/wake-service/office/invitation', cookie, '');
    expect(limited.status).toBe(429);
    expect(limited.headers['retry-after']).toBe('10');
    expect(JSON.parse(limited.body)).toStrictEqual({ problem: 'rate-limited', retryAfter: 10 });
  });
});
