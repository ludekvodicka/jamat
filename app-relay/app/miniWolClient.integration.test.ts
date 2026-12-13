import { once } from 'node:events';
import { createServer, type RequestListener } from 'node:http';
import { expect, onTestFinished, test, type TestContext } from 'vitest';
import { MiniWolClient } from './miniWolClient.js';

async function fixture(_t: TestContext, handler: RequestListener) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  onTestFinished(() => { server.closeAllConnections(); server.close(); });
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return { server, origin, client: new MiniWolClient({ origin, apiKey: '0'.repeat(64) }) };
}

test('MiniWol list and version validate and strip non-public fields with bodyless bearer requests', async t => {
  const { client, origin } = await fixture(t, async (req, res) => {
    expect(req.headers.authorization === `Bearer ${'0'.repeat(64)}`).toBe(true);
    expect(req.headers.host).toBe(new URL(origin).host);
    expect(req.headers.origin).toBe(undefined);
    expect(req.method).toBe('GET');
    let size = 0;
    for await (const chunk of req) size += chunk.length;
    expect(size).toBe(0);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(req.url === '/api/v1/computers'
      ? { computers: [{ id: 'office', label: 'Local', hasLauncher: true, mac: 'private', launcher: 'private' }] }
      : { version: '2.0.0', buildTime: 'fixture' }));
  });
  expect(await client.computers()).toStrictEqual({ ok: true, value: [{ id: 'office', hasLauncher: true }] });
  expect(await client.version()).toStrictEqual({ ok: true, value: { version: '2.0.0' } });
});

test('MiniWol rejects incompatible HTTP and schema responses', async t => {
  let status = 200;
  let type = 'application/json';
  let body = '{}';
  const { client } = await fixture(t, (_req, res) => {
    res.writeHead(status, { 'Content-Type': type, Location: '/redirected' });
    res.end(body);
  });
  for (const entry of [
    [401, 'application/json', '{"error":"unauthorized"}', 'key-rejected'],
    [404, 'text/plain', 'Not found', 'needs-update'],
    [302, 'application/json', '{}', 'protocol-error'],
    [200, 'application/json', ' '.repeat(17 * 1024), 'protocol-error'],
    [200, 'text/plain', '{"computers":[]}', 'protocol-error'],
    [502, 'application/json', '{"error":"new-error"}', 'protocol-error'],
    [200, 'application/json', '{"computers":[{"id":"office"}]}', 'protocol-error'],
    [200, 'application/json', 'invalid json', 'protocol-error'],
  ] as const) {
    [status, type, body] = entry;
    expect(await client.computers()).toStrictEqual({ ok: false, problem: entry[3] });
  }
});

test('MiniWol connection refusal and six-second timeout are unreachable', async t => {
  const { client, server } = await fixture(t, () => {});
  const start = Date.now();
  expect(await client.computers()).toStrictEqual({ ok: false, problem: 'unreachable' });
  expect(Date.now() - start >= 5900).toBeTruthy();
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
  expect(await client.computers()).toStrictEqual({ ok: false, problem: 'unreachable' });
});

test('launcher detail is optional, allowlisted and compatible with the old state-only API', async t => {
  let error: string | undefined;
  const { client } = await fixture(t, (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ state: 'failed', error }));
  });
  expect(await client.launcherStatus('office')).toStrictEqual({ ok: true, value: { state: 'failed' } });
  error = 'target-missing';
  expect(await client.launcherStatus('office')).toStrictEqual({ ok: true, value: { state: 'failed', error } });
  expect(await client.launcher('office')).toStrictEqual({ ok: true, value: 'failed' });
  error = 'Private path C:/Users/test/key.txt';
  expect(await client.launcherStatus('office')).toStrictEqual({ ok: true, value: { state: 'failed' } });
});
