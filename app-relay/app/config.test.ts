import { existsSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished, test, vi } from 'vitest';
import { AppConfig } from './appConfig.js';
import { ExpiringStore } from './expiringStore.js';
import { RemoteControlPeerKeys } from '../../lib-orchestrator/remoteControl/remoteControlPeerKeys.js';
import { RemoteControlPairing } from '../../lib-orchestrator/remoteControl/remoteControlPairing.js';
import type { RemoteControlPeerIdentity } from '../../lib-orchestrator/remoteControl/remoteControlPeerApi.types.js';

test('startup fails closed for invalid authentication, origin and registry', () => {
  const directory = mkdtempSync(join(tmpdir(), 'jamat-relay-config-'));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  const registry = join(directory, 'registry.json');
  writeFileSync(registry, JSON.stringify({ pcs: [] }));
  const env = { JAMAT_V3_RELAY_AUTH_USER: 'admin', JAMAT_V3_RELAY_AUTH_PASSWORD: 'test-only-abcdefghijklmnopqrstuvwxyz',
    JAMAT_V3_RELAY_CONFIG: registry };
  const defaultEnv = { JAMAT_V3_RELAY_AUTH_USER: 'admin', JAMAT_V3_RELAY_AUTH_PASSWORD: 'test-only-abcdefghijklmnopqrstuvwxyz' };
  if (existsSync('.private/config-remote.json'))
    expect(AppConfig.read(defaultEnv).pcs.length).toBeGreaterThanOrEqual(0);
  else
    expect(() => AppConfig.read(defaultEnv)).toThrow(/\.private[\\/]config-remote\.json/);
  expect(AppConfig.read(env).origin).toBe('https://jamat.example');
  expect(AppConfig.read(env).miniWol).toBe(undefined);
  expect('wolProxy' in AppConfig.read({ ...env, JAMAT_V3_RELAY_WOL_PROXY_URL: 'invalid' })).toBe(false);
  const miniWolEnv = { ...env, JAMAT_V3_RELAY_MINIWOL_URL: 'http://127.0.0.1:9009', JAMAT_V3_RELAY_MINIWOL_API_KEY: '0'.repeat(64) };
  expect(AppConfig.read(miniWolEnv).miniWol).toStrictEqual({ origin: 'http://127.0.0.1:9009', apiKey: '0'.repeat(64) });
  for (const invalid of [
    { JAMAT_V3_RELAY_MINIWOL_URL: undefined }, { JAMAT_V3_RELAY_MINIWOL_API_KEY: undefined },
    { JAMAT_V3_RELAY_MINIWOL_URL: 'https://127.0.0.1:9009' }, { JAMAT_V3_RELAY_MINIWOL_URL: 'http://localhost:9009' },
    { JAMAT_V3_RELAY_MINIWOL_URL: 'http://127.0.0.1:9009/path' }, { JAMAT_V3_RELAY_MINIWOL_URL: 'http://127.0.0.1:9009/?x=1' },
    { JAMAT_V3_RELAY_MINIWOL_API_KEY: '0'.repeat(63) }, { JAMAT_V3_RELAY_MINIWOL_API_KEY: 'A'.repeat(64) },
  ]) {
    let caught: unknown;
    try {
      AppConfig.read({ ...miniWolEnv, ...invalid });
      expect.unreachable('expected invalid MiniWol config to throw');
    } catch (error) { caught = error; }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toMatch(/JAMAT_V3_RELAY_MINIWOL_(URL|API_KEY)/);
    expect((caught as Error).message.includes('0'.repeat(63))).toBe(false);
  }
  expect(AppConfig.read({ ...env, JAMAT_V3_RELAY_ORIGIN: 'https://CUSTOM.example:443/' }).origin).toBe('https://custom.example');
  expect(AppConfig.read({ ...env, JAMAT_V3_RELAY_ORIGIN: 'http://127.0.0.1:1234' }).origin).toBe('http://127.0.0.1:1234');
  expect(AppConfig.read({ ...env, JAMAT_V3_RELAY_ORIGIN: 'http://localhost:1234/' }).origin).toBe('http://localhost:1234');
  expect(AppConfig.read({ ...env, JAMAT_V3_RELAY_ORIGIN: 'http://[::1]:1234/' }).origin).toBe('http://[::1]:1234');
  for (const invalid of [
    { JAMAT_V3_RELAY_AUTH_PASSWORD: '' }, { JAMAT_V3_RELAY_AUTH_USER: 'bad:user' },
    { JAMAT_V3_RELAY_ORIGIN: '' }, { JAMAT_V3_RELAY_ORIGIN: 'not-an-origin' },
    { JAMAT_V3_RELAY_ORIGIN: 'http://public.test' }, { JAMAT_V3_RELAY_ORIGIN: 'https://public.test/path' },
    { JAMAT_V3_RELAY_ORIGIN: 'https://user:password@public.test' }, { JAMAT_V3_RELAY_PORT: '-1' },
    { JAMAT_V3_RELAY_GOOGLE_CLIENT_ID: 'id-only' },
    { JAMAT_V3_RELAY_GOOGLE_CLIENT_ID: 'id', JAMAT_V3_RELAY_GOOGLE_CLIENT_SECRET: 'secret' },
    { JAMAT_V3_RELAY_ALLOWED_EMAILS: '*@example.test,invalid' },
  ])
    expect(() => AppConfig.read({ ...env, ...invalid })).toThrow();
  const google = AppConfig.read({ ...env, JAMAT_V3_RELAY_GOOGLE_CLIENT_ID: 'fixture-id',
    JAMAT_V3_RELAY_GOOGLE_CLIENT_SECRET: 'fixture-secret', JAMAT_V3_RELAY_ALLOWED_EMAILS: 'FIRST@example.test,second@example.test' });
  expect(google.allowedEmails).toStrictEqual(['first@example.test', 'second@example.test']);
  writeFileSync(registry, JSON.stringify({ pcs: [{}] }));
  expect(() => AppConfig.read(env)).toThrow();
  const keys = RemoteControlPeerKeys.generateSigningKeyPair();
  const identity: RemoteControlPeerIdentity = { remoteComputerId: 'relay', remoteEndpointId: 'endpoint',
    configIdentity: 'config', runtimeChannel: 'production', displayName: 'Relay', signing: {
      algorithm: 'ed25519', publicKey: keys.publicKey, fingerprint: RemoteControlPeerKeys.fingerprint(keys.publicKey),
    } };
  const pc = { id: 'pc', label: 'PC', ip: '127.0.0.1', agentPort: 3501, mac: '', broadcast: '',
    peer: RemoteControlPairing.bundle(identity, { host: '127.0.0.1', port: 47150 }) };
  writeFileSync(registry, JSON.stringify({ pcs: [pc] }));
  expect(() => AppConfig.read(env)).toThrow(/peer identity/);
  writeFileSync(registry, JSON.stringify({ pcs: [pc], peerIdentity: { identity, privateKey: keys.privateKey } }));
  expect(AppConfig.read(env).pcs[0].peer?.identity.displayName).toBe('Relay');
  expect('mac' in AppConfig.read(env).pcs[0]).toBe(false);
  expect('broadcast' in AppConfig.read(env).pcs[0]).toBe(false);
  writeFileSync(registry, JSON.stringify({ pcs: [pc], peerIdentity: { identity,
    privateKey: RemoteControlPeerKeys.generateSigningKeyPair().privateKey } }));
  expect(() => AppConfig.read(env)).toThrow(/does not match/);
  writeFileSync(registry, JSON.stringify({ pcs: [{ ...pc, peer: false }] }));
  expect(() => AppConfig.read(env)).toThrow(/pairing bundle/);
});

test('session and login state expire and revoked tokens remain invalid', () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  onTestFinished(() => { vi.useRealTimers(); });
  const store = new ExpiringStore<string>(600_000);
  const token = store.create('user');
  expect(store.get(token)).toBe('user');
  expect(store.get('forged')).toBe(undefined);
  vi.advanceTimersByTime(600_001);
  expect(store.get(token)).toBe(undefined);
  const another = store.create('user');
  store.delete(another);
  expect(store.get(another)).toBe(undefined);
});
