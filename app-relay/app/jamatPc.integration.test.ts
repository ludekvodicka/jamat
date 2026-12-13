import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { WebSocketServer } from 'ws';
import { RemoteControlPeerKeys as Keys } from '../../lib-orchestrator/remoteControl/remoteControlPeerKeys.js';
import { RemoteControlPeerCodec } from '../../lib-orchestrator/remoteControl/remoteControlPeerCodec.js';
import { RemoteControlPeerConnection } from '../../lib-orchestrator/remoteControl/remoteControlPeerConnection.js';
import { RemoteControlPairing } from '../../lib-orchestrator/remoteControl/remoteControlPairing.js';
import { RemoteControlRequestValidation } from '../../lib-orchestrator/remoteControl/remoteControlRequestValidation.js';
import type { RemoteControlPeerCapability, RemoteControlPeerIdentity } from '../../lib-orchestrator/remoteControl/remoteControlPeerApi.types.js';
import type { RemoteControlRequestUnion, RemoteControlResponse } from '../../lib-orchestrator/remoteControl/remoteControlApi.types.js';
import { JamatPc } from './jamatPc.js';
import type { PcConfig } from './appConfig.js';

function identity(name: string) {
  const keys = Keys.generateSigningKeyPair();
  const identity: RemoteControlPeerIdentity = { remoteComputerId: name, remoteEndpointId: `${name}-endpoint`,
    configIdentity: `${name}-config`, runtimeChannel: 'production', displayName: name,
    signing: { algorithm: 'ed25519', publicKey: keys.publicKey, fingerprint: Keys.fingerprint(keys.publicKey) } };
  return { identity, privateKey: keys.privateKey };
}

describe('paired V3 endpoint uses authenticated encrypted calls, reconnects and allows only bounded session creation', () => {
  const relay = identity('relay');
  const target = identity('target');
  let sockets!: WebSocketServer;
  const connections: RemoteControlPeerConnection[] = [];
  const requests: RemoteControlRequestUnion[] = [];
  const sessionGroups = [{ id: 'waiting', title: 'My queue' }, { id: 'none', title: 'Sessions' }, { id: 'pinned', title: 'Pinned' }];
  let allowedCapabilities: readonly RemoteControlPeerCapability[] | undefined;
  const created: { sessionId: string; tabTitle: string; callerOperationId: string }[] = [];
  const launch = { operationId: randomUUID(), categoryId: 'apps', projectPath: 'Q:/Apps/Jamat', title: 'Task', agentId: 'codex', model: null, worktree: false };
  let trusted = false;
  let dials = 0;
  const answered = new Set<string>();
  let config!: PcConfig;
  let pc!: JamatPc;
  let http!: ReturnType<typeof createServer>;
  let url = '';
  const post = (value: unknown, contentType = 'application/json') => fetch(url + '/api/sessions', {
    method: 'POST', headers: { 'content-type': contentType }, body: typeof value === 'string' ? value : JSON.stringify(value),
  });

  beforeAll(async () => {
    sockets = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await once(sockets, 'listening');
    sockets.on('connection', socket => {
      dials++;
      socket.once('message', data => {
        try {
          const codec = RemoteControlPeerCodec.acceptClientHello(JSON.parse(data.toString()), {
            identity: target.identity, allowedCapabilities, trustedInbound: () => trusted ? relay.identity : null,
            sign: payload => Keys.sign(target.privateKey, payload), acceptNonce: () => true,
          });
          socket.send(JSON.stringify(codec.hello));
          const connection = new RemoteControlPeerConnection(socket, codec);
          connections.push(connection);
          connection.onMessage(message => {
            if (message.type !== 'control-request')
              throw new Error('Unexpected message');
            const parsed = RemoteControlRequestValidation.parse(message.request);
            expect(parsed.ok).toBe(true);
            if (!parsed.ok) throw new Error('Expected valid request');
            const request = parsed.request;
            requests.push(request);
            if (request.operation === 'sessions.create') {
              expect(request.operationId).toBeTruthy();
              if (!request.operationId) throw new Error('Expected operationId');
              if (request.body.spec.title === 'Reject') {
                connection.send({ type: 'control-response', response: { protocol: request.protocol,
                  requestId: request.requestId, operation: request.operation, operationId: request.operationId, ok: false,
                  error: { code: 'invalid-request', detail: 'Project no longer exists' } } });
                return;
              }
              created.push({ sessionId: randomUUID(), tabTitle: request.body.spec.title!, callerOperationId: request.operationId });
              if (request.body.spec.title === 'Lose reply') { connection.close(); return; }
            }
            if (request.operation === 'agentTasks.answer' && answered.has(request.body.requestId)) {
              connection.send({ type: 'control-response', response: { protocol: request.protocol, requestId: request.requestId,
                operation: request.operation, operationId: request.operationId ?? null, ok: false,
                error: { code: 'conflict', detail: 'Already answered by peer' } } });
              return;
            }
            if (request.operation === 'agentTasks.answer') answered.add(request.body.requestId);
            const value = request.operation === 'sessions.transcript'
              ? { sessionId: '00000000-0000-4000-8000-000000000001', transcriptContentUntrusted: true,
                  reading: { kind: 'none', code: 'not-agent', reason: 'Shell fixture' } }
              : request.operation === 'sessions.list' ? { fixture: request.operation, sessionGroups, sessions: created }
              : request.operation === 'projects.list' ? { categories: [] }
              : request.operation === 'agents.describe' ? { agents: [] }
              : request.operation === 'sessions.create' ? { session: created.at(-1), tabOpen: null, groupAssign: null }
              : request.operation === 'agentTasks.list' ? { tasks: [{ taskId: 'task-1', parentSessionId: 'parent', state: 'waiting-person' }] }
              : request.operation === 'agentTasks.answer' ? { state: 'running' }
              : { fixture: request.operation };
            connection.send({ type: 'control-response', response: { protocol: request.protocol,
              requestId: request.requestId, operation: request.operation, operationId: request.operationId ?? null, ok: true, value } as RemoteControlResponse });
          });
        } catch {
          socket.close(1008);
        }
      });
    });
    config = { id: 'fixture', label: 'Fixture', ip: '127.0.0.1', agentPort: 3501,
      peer: RemoteControlPairing.bundle(target.identity, { host: '127.0.0.1', port: (sockets.address() as { port: number }).port }) };
    pc = new JamatPc(config, relay);
    http = createServer((req, res) => { void pc.handle(req, res, req.url!); });
    http.listen(0, '127.0.0.1');
    await once(http, 'listening');
    url = `http://127.0.0.1:${(http.address() as { port: number }).port}`;
  });

  afterAll(() => {
    pc.close();
    for (const connection of connections)
      connection.close();
    for (const socket of sockets.clients)
      socket.terminate();
    sockets.close();
    http.closeAllConnections();
    http.close();
  });
  test('unpaired is unavailable, never sleeping, and executes no operations', async () => {
    const status = await pc.status();
    expect(status.online).toBe(false);
    expect(status.detail).toMatch(/Jamat web/);
    expect(requests.length).toBe(0);
  });
  test('approval enables one shared connection for concurrent calls', async () => {
    trusted = true;
    const before = dials;
    const statuses = await Promise.all([pc.status(), pc.status()]);
    expect(dials).toBe(before + 1);
    expect(statuses[0]).toStrictEqual({ online: true, detail: 'Jamat online', href: '/computer.html?pc=fixture' });
    const negotiated = connections.at(-1)!.capabilities;
    expect(!negotiated.some(capability => capability.startsWith('session-workspace.'))).toBeTruthy();
    expect(!negotiated.includes('session-workspace.edit')).toBeTruthy();
    const response = await fetch(url + '/api/sessions');
    expect(response.status).toBe(200);
    expect((await response.json() as { sessionGroups: unknown }).sessionGroups).toStrictEqual(sessionGroups);
    expect(requests.at(-1)?.operation).toBe('sessions.list');
  });
  test('preview uses the selected canonical session ID and validates it', async () => {
    const sessionId = '00000000-0000-4000-8000-000000000001';
    expect((await fetch(url + '/api/transcript?sessionId=' + sessionId)).status).toBe(200);
    expect(requests.at(-1)?.body).toStrictEqual({ session: { kind: 'sessionId', sessionId } });
    expect((await fetch(url + '/api/terminal?sessionId=' + sessionId)).status).toBe(200);
    expect(requests.at(-1)?.body).toStrictEqual({ session: { kind: 'sessionId', sessionId }, cols: 120, rows: 40 });
    const count = requests.length;
    expect((await fetch(url + '/api/terminal?sessionId=bad')).status).toBe(400);
    expect((await fetch(url + '/api/launch', { method: 'POST' })).status).toBe(405);
    expect((await fetch(url + '/api/update')).status).toBe(404);
    expect(requests.length).toBe(count);
  });
  test('launcher reads target projects and models, then forwards all agent choices with worktree and model', async () => {
    expect(await (await fetch(url + '/api/launch-options')).json()).toStrictEqual({ projects: { categories: [] }, agents: { agents: [] }, createAvailable: true });
    for (const agentId of ['codex', 'claude', 'antigravity']) {
      const model = agentId === 'claude' ? 'opus' : agentId === 'antigravity' ? 'gemini-4-neon-high' : 'gpt-5';
      const input = { ...launch, operationId: randomUUID(), agentId, model, worktree: agentId === 'claude' };
      const response = await post(input);
      expect(response.status).toBe(201);
      expect((await response.json() as { session: { callerOperationId: string } }).session.callerOperationId).toBe(input.operationId);
      const request = requests.at(-1)!;
      expect(request.operation).toBe('sessions.create');
      if (request.operation !== 'sessions.create') throw new Error('Expected create');
      expect(request.body.spec.agent).toStrictEqual({ agentId, mode: 'new', model: input.model });
      expect(request.body.spec.worktree).toStrictEqual(input.worktree ? { slug: input.title } : undefined);
      expect(request.body.spec.acknowledgeSetup).toBe(undefined);
      expect(request.body.openTab).toBe(undefined);
    }
  });
  test('malformed, oversized and unrestricted requests never reach the peer', async () => {
    const before = requests.length;
    for (const value of ['{broken', ' '.repeat(9000), { ...launch, command: 'anything' }, { ...launch, agentId: 'shell' }]) {
      const response = await post(value);
      expect(response.status).toBe(400);
      expect((await response.json() as { uncertain: boolean }).uncertain).toBe(false);
    }
    expect((await post(launch, 'text/plain')).status).toBe(400);
    expect(requests.length).toBe(before);
  });
  test('a source rejection is final; a lost reply stays uncertain and can be found by operation ID', async () => {
    const rejected = await post({ ...launch, operationId: randomUUID(), title: 'Reject' });
    expect(rejected.status).toBe(400);
    expect((await rejected.json() as { uncertain: boolean }).uncertain).toBe(false);
    const operationId = randomUUID();
    const lost = await post({ ...launch, operationId, title: 'Lose reply' });
    expect(lost.status).toBe(503);
    expect((await lost.json() as { uncertain: boolean }).uncertain).toBe(true);
    const response = await fetch(url + '/api/sessions');
    const snapshot = await response.json() as { sessions: typeof created };
    expect(snapshot.sessions.filter(session => session.callerOperationId === operationId).length).toBe(1);
    expect(requests.filter(request => request.operationId === operationId).length).toBe(1);
  });
  test('older peers use target defaults and cannot silently ignore an explicit model', async () => {
    allowedCapabilities = ['control:system.status', 'control:projects.list', 'control:sessions.list', 'control:sessions.create'];
    const closed = once([...sockets.clients][0], 'close');
    connections.at(-1)!.close();
    await closed;
    expect(await (await fetch(url + '/api/launch-options')).json()).toStrictEqual({ projects: { categories: [] }, agents: null, createAvailable: true });
    const before = requests.length;
    expect((await post({ ...launch, model: 'gpt-5' })).status).toBe(409);
    expect(requests.length).toBe(before);
    expect((await post({ ...launch, operationId: randomUUID() })).status).toBe(201);
  });
  test('peers without create capability never receive a mutation', async () => {
    allowedCapabilities = ['control:system.status', 'control:projects.list', 'control:sessions.list'];
    const closed = once([...sockets.clients][0], 'close');
    connections.at(-1)!.close();
    await closed;
    expect((await (await fetch(url + '/api/launch-options')).json() as { createAvailable: boolean }).createAvailable).toBe(false);
    const before = requests.length;
    expect((await post(launch)).status).toBe(409);
    expect(requests.length).toBe(before);
    allowedCapabilities = undefined;
  });
  test('agent task routes reach the channel as the operation they name, and a second answer is already answered (U24)', async () => {
    const closed = once([...sockets.clients][0], 'close');
    connections.at(-1)!.close();
    await closed;
    const listed = await fetch(url + '/api/agent-tasks');
    expect(listed.status).toBe(200);
    expect(await listed.json()).toStrictEqual({ tasks: [{ taskId: 'task-1', parentSessionId: 'parent', state: 'waiting-person' }],
      operations: ['agentTasks.list', 'agentTasks.read', 'agentTasks.answer', 'agentTasks.permission', 'agentTasks.cancel', 'agentTasks.openInTerminal'] });
    const answer = () => fetch(url + '/api/agent-task/answer', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ taskId: 'task-1', requestId: 'q1', text: 'Keep mine' }) });
    const first = await answer();
    expect(first.status).toBe(200);
    expect(await first.json()).toStrictEqual({ state: 'running' });
    const sent = requests.at(-1)!;
    expect(sent.operation).toBe('agentTasks.answer');
    expect(sent.body).toStrictEqual({ taskId: 'task-1', requestId: 'q1', text: 'Keep mine' });
    expect(sent.operationId).toBeTruthy();
    const second = await answer();
    expect(second.status).toBe(409);
    expect((await second.json() as { error: string }).error).toMatch(/already answered/i);
    const before = requests.length;
    expect((await fetch(url + '/api/agent-task?taskId=task-1&afterSeq=bad')).status).toBe(400);
    expect((await fetch(url + '/api/agent-task/permission', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ taskId: 'task-1', requestId: 'p1', allow: 'yes' }) })).status).toBe(400);
    expect((await fetch(url + '/api/agent-task/override', { method: 'POST' })).status).toBe(405);
    expect(requests.length).toBe(before);
  });
  test('a PC without the agent task operations answers 404 and receives no task call', async () => {
    allowedCapabilities = ['control:system.status', 'control:projects.list', 'control:sessions.list', 'control:sessions.create'];
    const closed = once([...sockets.clients][0], 'close');
    connections.at(-1)!.close();
    await closed;
    const before = requests.length;
    expect((await fetch(url + '/api/agent-tasks')).status).toBe(404);
    expect((await fetch(url + '/api/agent-task/answer', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ taskId: 'task-1', requestId: 'q2', text: 'Keep mine' }) })).status).toBe(404);
    expect(requests.length).toBe(before);
    allowedCapabilities = undefined;
  });
  test('disconnect does not reuse a dead channel', async () => {
    const closed = once([...sockets.clients][0], 'close');
    connections.at(-1)!.close();
    await closed;
    const before = dials;
    expect((await pc.status()).online).toBe(true);
    expect(dials).toBe(before + 1);
  });
  test('wrong pinned target identity is refused', async () => {
    const wrong = new JamatPc({ ...config, peer: RemoteControlPairing.bundle(identity('impostor').identity, config.peer!.endpoint) }, relay);
    try {
      const count = requests.length;
      expect((await wrong.status()).online).toBe(false);
      expect(requests.length).toBe(count);
    } finally {
      wrong.close();
    }
  });
});
