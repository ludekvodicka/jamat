import { createServer, request as httpRequest } from 'node:http';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { generateKeyPairSync, sign } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, onTestFinished, test, vi } from 'vitest';
import { OAuth2Client } from 'google-auth-library';
import { App } from './app.js';
import { AppContext } from './appContext.js';
import { AppHub } from './appHub.js';
import type { RelayConfig } from './appConfig.js';
import { GoogleLogin } from './googleLogin.js';
import { RelayLogin } from './relayLogin.js';

const origin = 'https://jamat.example.test';
const password = 'test-password-only-abcdefghijklmnopqrstuvwxyz';
const allowed = ['first@example.test', 'second@example.test', 'third@example.test'];
const web = new URL('../dist/web/', import.meta.url);

function requestFixture(base: string, path: string, options: RequestInit = {}): Promise<Response> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(base + path, { method: options.method ?? 'GET',
      headers: { host: new URL(origin).host, ...Object.fromEntries(new Headers(options.headers)) } }, response => {
      const chunks: Buffer[] = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('error', reject);
      response.on('end', () => {
        const headers = new Headers();
        for (const [name, values] of Object.entries(response.headers))
          for (const value of Array.isArray(values) ? values : values ? [values] : [])
            headers.append(name, value);
        resolve(new Response(Buffer.concat(chunks), { status: response.statusCode, headers }));
      });
    });
    request.on('error', reject);
    request.end(options.body?.toString());
  });
}

describe('relay login and protected HTTP routes', () => {
  const calls: { url?: string; authorization?: string; cookie?: string }[] = [];
  let upstream!: ReturnType<typeof createServer>;
  let app!: App;
  let base = '';
  const request = (path: string, options: RequestInit = {}) => requestFixture(base, path, options);
  let cookie = '';
  let csrf = '';
  const form = async () => {
    const response = await request('/login');
    cookie = response.headers.getSetCookie()[0].split(';')[0];
    csrf = (await response.text()).match(/name="csrf" value="([^"]+)"/)![1];
  };
  const post = (path: string, body: Record<string, string>, extra: Record<string, string> = {}) => request(path, {
    method: 'POST', headers: { cookie, origin, 'content-type': 'application/x-www-form-urlencoded', ...extra }, body: new URLSearchParams(body),
  });

  beforeAll(async () => {
    upstream = createServer((req, res) => {
      calls.push({ url: req.url, authorization: req.headers.authorization, cookie: req.headers.cookie });
      res.writeHead(200, { 'Content-Type': 'application/json', 'Set-Cookie': 'evil=upstream', 'WWW-Authenticate': 'Basic' });
      res.end(JSON.stringify({ ok: true }));
    });
    upstream.listen(0, '127.0.0.1');
    await once(upstream, 'listening');
    const config: RelayConfig = { origin, port: 0, username: 'admin', password, allowedEmails: allowed, buildTime: 'test-build',
      pcs: [{ id: 'fixture', label: 'Fixture PC', ip: '127.0.0.1', agentPort: (upstream.address() as { port: number }).port,
        token: 'fixture-machine-key' }] };
    app = new App(config, new AppContext(web));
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
  test('anonymous entry is a form redirect without a browser challenge', async () => {
    const response = await request('/', { headers: { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate' } });
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe('/login');
    expect(response.headers.get('www-authenticate')).toBe(null);
    const login = await request('/login', { headers: { 'sec-fetch-site': 'cross-site' } });
    const html = await login.text();
    expect(login.status).toBe(200);
    expect(html).toMatch(/autocomplete="current-password"/);
    expect(html).toMatch(/action="\/auth\/google"/);
    expect(html).not.toMatch(/fixture-machine-key|test-password-only/);
    expect(calls.length).toBe(0);
  });
  test('only exact health is anonymous and read-only', async () => {
    for (const method of ['GET', 'HEAD']) {
      const response = await request('/api/system/health?probe=1', { method });
      expect(response.status).toBe(200);
      expect(await response.text()).toBe(method === 'HEAD' ? '' : '{"status":"ok"}');
    }
    expect((await request('/api/system/health', { method: 'POST' })).status).toBe(405);
    for (const path of ['/api/system/health/', '/api/system/%68ealth', '/api/pcs', '/api/wake-service', '/api/pc/fixture/sessions', '/api/pc/fixture/transcript', '/api/system/version', '/relay/version'])
      expect((await request(path)).status).toBe(401);
    expect((await request('/computer.html?pc=fixture')).status).toBe(303);
    expect(calls.length).toBe(0);
  });
  test('Basic credentials no longer authenticate and never cause a challenge', async () => {
    const response = await request('/api/pcs', { headers: { authorization: `Basic ${Buffer.from('admin:' + password).toString('base64')}` } });
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toBe(null);
  });
  test('wrong credentials, foreign origin and missing CSRF fail', async () => {
    await form();
    expect((await post('/auth/password', { username: 'admin', password, csrf }, { origin: 'https://evil.test' })).status).toBe(403);
    expect((await post('/auth/password', { username: 'admin', password })).status).toBe(403);
    await form();
    const wrong = await post('/auth/password', { username: 'admin', password: 'wrong', csrf });
    expect(wrong.status).toBe(401);
    expect(await wrong.text()).toMatch(/Nesprávné/);
    expect(wrong.headers.get('www-authenticate')).toBe(null);
  });
  test('valid form rotates into a secure session and one-time form cannot replay', async () => {
    await form();
    const oldCookie = cookie;
    const response = await post('/auth/password', { username: 'admin', password, csrf });
    expect(response.status).toBe(303);
    const setCookie = response.headers.getSetCookie()[0];
    expect(setCookie).toMatch(/^__Host-jamat_session=/);
    expect(setCookie).toMatch(/HttpOnly/);
    expect(setCookie).toMatch(/Secure/);
    expect(setCookie).toMatch(/SameSite=Lax/);
    expect(setCookie).not.toMatch(/Domain=/);
    expect((await post('/auth/password', { username: 'admin', password, csrf }, { cookie: oldCookie })).status).toBe(403);
    cookie = setCookie.split(';')[0];
    const session = await request('/api/auth/session', { headers: { cookie } });
    expect(await session.json()).toStrictEqual({ user: 'admin' });
  });
  test('menu, identity, metadata and PC registry require and accept session', async () => {
    const response = await request('/', { headers: { cookie, 'sec-fetch-site': 'same-site', 'sec-fetch-mode': 'navigate' } });
    expect(response.status).toBe(200);
    expect(await response.text()).toMatch(/Odhlásit se/);
    const pcs = await request('/api/pcs', { headers: { cookie } });
    expect(await pcs.json()).toStrictEqual({ pcs: [{ id: 'fixture', label: 'Fixture PC' }] });
    const version = await request('/api/system/version', { headers: { cookie } });
    expect(await version.json()).toStrictEqual({ version: '1.6.2', buildTime: 'test-build' });
    expect((await request('/.private/config-remote.json', { headers: { cookie } })).status).toBe(404);
    for (const path of ['/computer.html', '/computer.js', '/computer.css'])
      expect((await request(path, { headers: { cookie } })).status).toBe(200);
  });
  test('proxy preserves queries and injects machine credentials without forwarding cookies', async () => {
    const response = await request('/api/pc/fixture/sessions?project=a%20b', { headers: { cookie } });
    expect(response.status).toBe(200);
    expect(response.headers.get('set-cookie')).toBe(null);
    expect(response.headers.get('www-authenticate')).toBe(null);
    expect(calls.at(-1)).toStrictEqual({ url: '/api/sessions?project=a%20b', authorization: 'Bearer fixture-machine-key', cookie: undefined });
    const before = calls.length;
    expect((await request('/api/pc/fixture/launch', { method: 'POST', headers: { cookie, origin: 'https://evil.test' } })).status).toBe(403);
    expect((await request('/api/wake-service', { method: 'POST', headers: { cookie } })).status).toBe(403);
    expect(calls.length).toBe(before);
    expect(await (await request('/api/wake-service', { headers: { cookie } })).json()).toStrictEqual({ state: 'not-configured' });
    expect((await request('/api/wol', { method: 'POST', headers: { cookie, origin } })).status).toBe(404);
    expect(calls.length).toBe(before);
  });
  test('session creation requires authentication and the exact same origin', async () => {
    const path = '/api/pc/fixture/sessions';
    const before = calls.length;
    expect((await request(path, { method: 'POST', headers: { origin } })).status).toBe(401);
    expect((await request(path, { method: 'POST', headers: { cookie } })).status).toBe(403);
    expect((await request(path, { method: 'POST', headers: { cookie, origin: 'https://evil.test' } })).status).toBe(403);
    expect((await request(path, { method: 'POST', headers: { cookie, origin, 'sec-fetch-site': 'cross-site' } })).status).toBe(403);
    expect(calls.length).toBe(before);
    expect((await request(path, { method: 'POST', headers: { cookie, origin, 'content-type': 'application/json' }, body: '{}' })).status).toBe(200);
    expect(calls.length).toBe(before + 1);
  });
  test('logout revokes server-side session, cannot be triggered from a foreign form', async () => {
    expect((await request('/auth/logout', { method: 'POST', headers: { cookie, origin: 'https://evil.test' } })).status).toBe(403);
    expect((await request('/api/pcs', { headers: { cookie } })).status).toBe(200);
    const response = await request('/auth/logout', { method: 'POST', headers: { cookie, origin } });
    expect(response.status).toBe(303);
    expect(response.headers.getSetCookie()[0]).toMatch(/Max-Age=0/);
    expect((await request('/api/pcs', { headers: { cookie } })).status).toBe(401);
  });
  test('forged host, malformed forms and unavailable Google cannot bypass authentication', async () => {
    expect((await request('/login', { headers: { host: 'evil.test' } })).status).toBe(400);
    expect((await request('/auth/password', { method: 'POST', headers: { origin }, body: '{}' })).status).toBe(400);
    await form();
    expect((await post('/auth/google', { csrf })).status).toBe(503);
    expect((await request('/auth/google/callback?code=forged&state=forged')).status).toBe(400);
  });
  test('password attempts are bounded', async () => {
    let response: Response | undefined;
    for (let i = 0; i < 21; i++)
      response = await post('/auth/password', {}, { 'x-real-ip': 'fixture-throttle' });
    expect(response?.status).toBe(429);
    expect(response?.headers.get('retry-after')).toBe('600');
  });
});

describe('Google OAuth verifies signed identities and browser-bound flow', () => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const otherKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
  const client = new OAuth2Client({ clientId: 'fixture-client', clientSecret: 'fixture-secret' });
  const google = new GoogleLogin(client, 'fixture-client', origin, allowed);
  let claims: Record<string, unknown> = {};
  let invalidSignature = false;
  let lastVerifier: string | undefined;
  const signedToken = () => {
    const now = Math.floor(Date.now() / 1000);
    const header = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'fixture' })).toString('base64url');
    const body = Buffer.from(JSON.stringify({ iss: 'https://accounts.google.com', aud: 'fixture-client', sub: 'fixture-user',
      email: allowed[0], email_verified: true, iat: now, exp: now + 3600, ...claims })).toString('base64url');
    const data = `${header}.${body}`;
    return `${data}.${sign('RSA-SHA256', Buffer.from(data), invalidSignature ? otherKey : privateKey).toString('base64url')}`;
  };
  let certsSpy!: ReturnType<typeof vi.spyOn>;
  let tokenSpy!: ReturnType<typeof vi.spyOn>;
  beforeAll(() => {
    certsSpy = vi.spyOn(client, 'getFederatedSignonCertsAsync').mockImplementation(async () => ({ certs: { fixture: publicKey.export({ type: 'spki', format: 'pem' }) }, format: 'PEM' }) as never);
    tokenSpy = vi.spyOn(client, 'getToken').mockImplementation((async (options: { codeVerifier: string; redirect_uri: string }) => {
      lastVerifier = options.codeVerifier;
      expect(options.redirect_uri).toBe(`${origin}/auth/google/callback`);
      return { tokens: { id_token: signedToken() } };
    }) as never);
  });
  afterAll(() => {
    certsSpy.mockRestore();
    tokenSpy.mockRestore();
  });
  test('authorization uses exact callback, state, nonce, minimal scopes and PKCE', async () => {
    const { url, flow } = await google.start('fixture-state');
    const parsed = new URL(url);
    expect(parsed.origin).toBe('https://accounts.google.com');
    expect(parsed.searchParams.get('redirect_uri')).toBe(`${origin}/auth/google/callback`);
    expect(parsed.searchParams.get('state')).toBe('fixture-state');
    expect(parsed.searchParams.get('nonce')).toBe(flow.nonce);
    expect(parsed.searchParams.get('scope')).toBe('openid email');
    expect(parsed.searchParams.get('code_challenge_method')).toBe('S256');
    expect(flow.verifier.length >= 43).toBeTruthy();
    claims = { nonce: flow.nonce };
    expect(await google.finish('code', flow)).toBe(allowed[0]);
    expect(lastVerifier).toBe(flow.verifier);
  });
  for (const [name, override] of Object.entries({ unknown: { email: 'unknown@example.test' }, unverified: { email_verified: false },
    audience: { aud: 'other-client' }, issuer: { iss: 'https://evil.test' }, expired: { exp: 1 }, nonce: { nonce: 'wrong' } }))
    test(`rejects ${name} identity`, async () => {
      const { flow } = await google.start('state');
      claims = { nonce: flow.nonce, ...override };
      await expect(google.finish('code', flow)).rejects.toThrow();
    });
  test('rejects invalid signature and accepts each exact allowed account', async () => {
    const { flow } = await google.start('state');
    claims = { nonce: flow.nonce };
    invalidSignature = true;
    await expect(google.finish('code', flow)).rejects.toThrow();
    invalidSignature = false;
    for (const email of allowed) {
      claims = { nonce: flow.nonce, email };
      expect(await google.finish('code', flow)).toBe(email);
    }
  });
  test('callback requires its browser cookie and one-time state, then creates a real session', async () => {
    const config: RelayConfig = { origin, port: 0, username: 'admin', password, pcs: [], allowedEmails: allowed, buildTime: 'test' };
    const context = new AppContext(web);
    const hub = new AppHub(config, context);
    const login = new RelayLogin(origin, 'admin', password, readFileSync(new URL('login.html', web), 'utf8'), google);
    const authSpy = vi.spyOn(hub.login, 'authorize').mockImplementation(login.authorize.bind(login));
    onTestFinished(() => authSpy.mockRestore());
    const app = new App(config, context, hub);
    app.server.listen(0, '127.0.0.1');
    await once(app.server, 'listening');
    onTestFinished(() => { app.server.closeAllConnections(); app.server.close(); });
    const base = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
    const request = (path: string, options: RequestInit = {}) => requestFixture(base, path, options);
    const begin = async () => {
      const form = await request('/login');
      const csrf = (await form.text()).match(/name="csrf" value="([^"]+)"/)![1];
      const response = await request('/auth/google', { method: 'POST', headers: { origin,
        cookie: form.headers.getSetCookie()[0].split(';')[0], 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ csrf }) });
      expect(response.status).toBe(303);
      return { url: new URL(response.headers.get('location')!), cookie: response.headers.getSetCookie()[0].split(';')[0] };
    };
    const stolen = await begin();
    expect((await request('/auth/google/callback?code=code&state=' + stolen.url.searchParams.get('state'))).status).toBe(400);
    const flow = await begin();
    claims = { nonce: flow.url.searchParams.get('nonce'), email: allowed[2] };
    const callback = '/auth/google/callback?code=code&state=' + flow.url.searchParams.get('state');
    const response = await request(callback, { headers: { cookie: flow.cookie, 'sec-fetch-site': 'cross-site' } });
    expect(response.status).toBe(303);
    const sessionCookie = response.headers.getSetCookie()[0].split(';')[0];
    expect(await (await request('/api/auth/session', { headers: { cookie: sessionCookie } })).json()).toStrictEqual({ user: allowed[2] });
    expect((await request(callback, { headers: { cookie: flow.cookie } })).status).toBe(400);
  });
});
