import { createSocket, Socket } from 'node:dgram'
import { createHmac, timingSafeEqual } from 'node:crypto'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { createServer, request } from 'node:http'
import { afterAll, afterEach, beforeAll, describe, expect, onTestFinished, test, vi } from 'vitest'
import { createWolServer, parseApiKey, parseConfig } from './server.mjs'
import { LauncherInvitations } from './pairing.mjs'

afterEach(() => vi.restoreAllMocks())

const fixture = {
  publicUrl: 'http://127.0.0.1:9009',
  broadcast: '127.0.0.1',
  computers: [
    { id: 'first', label: 'First <PC>', mac: '02:11:22:33:44:55' },
    { id: 'second', label: 'Second PC', mac: '02:66:77:88:99:aa' },
  ],
}

test('launcher status passes only known target errors while keeping old launchers readable', async () => {
  let now = Date.now()
  vi.spyOn(Date, 'now').mockImplementation(() => now)
  /** @type {string | undefined} */
  let error
  const agent = await listen(createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ state: 'failed', error }))
  }))
  const config = { ...fixture, computers: [{ ...fixture.computers[0], launcher: { url: agent, key: 'ab'.repeat(32) } }] }
  const origin = await listen(createWolServer(config, { apiKey: '0'.repeat(64) }))
  const headers = { Host: '127.0.0.1:9009', Authorization: `Bearer ${'0'.repeat(64)}` }
  for (const value of [undefined, 'target-missing', 'target-invalid', 'launch-failed', 'readiness-timeout', 'profile-unavailable', 'C:/private/path']) {
    error = value
    now += 1100
    const response = await httpCall(origin, '/api/v1/computers/first/launcher', 'GET', headers)
    expect(response.status).toBe(200)
    expect(JSON.parse(response.text)).toStrictEqual({ state: 'failed',
      ...(value && value !== 'C:/private/path' ? { error: value } : {}) })
  }
})

test('the API key is required and must be exactly 64 lowercase hex characters', () => {
  for (const key of [undefined, '', '0'.repeat(63), 'AB'.repeat(32), 'g'.repeat(64), 42])
    expect(() => parseApiKey(key)).toThrow(/JAMAT_V3_WOL_API_KEY/)
  expect(parseApiKey('0'.repeat(64))).toBe('0'.repeat(64))
})

test('keyed wake sends the selected packet once per cooldown and reports send failures', async () => {
  let now = Date.now()
  vi.spyOn(Date, 'now').mockImplementation(() => now)
  const receiver = createSocket('udp4')
  onTestFinished(() => { receiver.close() })
  receiver.bind(9, '127.0.0.1')
  await once(receiver, 'listening')
  let packets = 0
  receiver.on('message', () => packets++)
  const origin = await listen(createWolServer(parseConfig(JSON.stringify(fixture)), { apiKey: '0'.repeat(64) }))
  const headers = { Host: '127.0.0.1:9009', Authorization: `Bearer ${'0'.repeat(64)}` }
  const wake = () => httpCall(origin, '/api/v1/computers/second/wake', 'POST', headers)
  for (let i = 0; i < 2; i++) {
    const received = once(receiver, 'message', { signal: AbortSignal.timeout(2000) })
    const response = await wake()
    expect(response.status).toBe(202)
    expect(JSON.parse(response.text)).toStrictEqual({ sent: true })
    const [packet] = await received
    expect(packet.length).toBe(102)
    expect(packet.subarray(0, 6).toString('hex')).toBe('ffffffffffff')
    expect(packet.subarray(6).toString('hex')).toBe('0266778899aa'.repeat(16))
    const limited = await wake()
    expect(limited.status).toBe(429)
    expect(limited.headers['retry-after']).toBe('3')
    expect(JSON.parse(limited.text)).toStrictEqual({ error: 'rate-limited' })
    expect(packets).toBe(i + 1)
    now += 3000
  }
  vi.spyOn(Socket.prototype, 'send').mockImplementation(() => { throw new Error('synthetic UDP failure') })
  const failed = await wake()
  expect(failed.status).toBe(502)
  expect(JSON.parse(failed.text)).toStrictEqual({ error: 'wol-send-failed' })
})

test('keyed starts coalesce and return only starting or ready, with bounded generic failures', async () => {
  let now = Date.now()
  vi.spyOn(Date, 'now').mockImplementation(() => now)
  let state = 'starting'
  let calls = 0
  const agent = createServer((_req, res) => {
    calls++
    res.writeHead(state === 'starting' ? 202 : 200, { 'Content-Type': 'application/json' })
    setImmediate(() => res.end(JSON.stringify({ state })))
  })
  const agentUrl = await listen(agent)
  const config = parseConfig(JSON.stringify({ ...fixture, computers: [
    { ...fixture.computers[0], launcher: { url: agentUrl, key: 'ab'.repeat(32) } }, fixture.computers[1],
  ] }))
  const origin = await listen(createWolServer(config, { apiKey: '0'.repeat(64) }))
  const headers = { Host: '127.0.0.1:9009', Authorization: `Bearer ${'0'.repeat(64)}` }
  const start = () => httpCall(origin, '/api/v1/computers/first/start', 'POST', headers)
  for (const response of await Promise.all([start(), start()])) {
    expect(response.status).toBe(202)
    expect(JSON.parse(response.text)).toStrictEqual({ state: 'starting' })
  }
  expect(calls).toBe(1)
  now += 1001
  state = 'ready'
  const ready = await start()
  expect(ready.status).toBe(200)
  expect(JSON.parse(ready.text)).toStrictEqual({ state: 'ready' })
  const absent = await httpCall(origin, '/api/v1/computers/second/start', 'POST', headers)
  expect(absent.status).toBe(409)
  expect(JSON.parse(absent.text)).toStrictEqual({ error: 'no-launcher' })
  await new Promise(resolve => agent.close(resolve))
  now += 1001
  const unavailable = await start()
  expect(unavailable.status).toBe(502)
  expect(JSON.parse(unavailable.text)).toStrictEqual({ error: 'launcher-unavailable' })
})

test('keyed invitations enforce cooldowns, replacement and per-computer isolation without logging secrets', async () => {
  let now = Date.now()
  vi.spyOn(Date, 'now').mockImplementation(() => now)
  /** @type {unknown[][]} */
  const logged = []
  /** @param {...unknown} args */
  const capture = (...args) => { logged.push(args) }
  vi.spyOn(console, 'log').mockImplementation(capture)
  vi.spyOn(console, 'error').mockImplementation(capture)
  const config = parseConfig(JSON.stringify({ ...fixture, computers: fixture.computers.map((pc, index) => ({
    ...pc, launcher: { url: `http://127.0.0.1:${index + 9010}`, key: 'ab'.repeat(32) },
  })) }))
  const origin = await listen(createWolServer(config, { apiKey: '0'.repeat(64) }))
  const headers = { Host: '127.0.0.1:9009', Authorization: `Bearer ${'0'.repeat(64)}` }
  /** @param {string} id */
  const mint = id => httpCall(origin, `/api/v1/computers/${id}/invitation`, 'POST', headers)
  /** @param {string} invitationUrl */
  const redeem = invitationUrl => httpCall(origin, '/api/launcher-pair', 'POST',
    { Host: headers.Host, 'Content-Type': 'application/json' }, JSON.stringify({ token: new URL(invitationUrl).hash.slice(14) }))
  const concurrent = await Promise.all([mint('first'), mint('first')])
  expect(concurrent.map(response => response.status).sort()).toStrictEqual([200, 429])
  const accepted = concurrent.find(response => response.status === 200)
  const refused = concurrent.find(response => response.status === 429)
  expect(accepted && refused).toBeTruthy()
  const invitation = JSON.parse(accepted.text)
  expect(invitation.invitationUrl).toMatch(/^http:\/\/127\.0\.0\.1:9009\/#autolauncher=[0-9a-f]{64}$/)
  expect(invitation.expiresInSeconds).toBe(300)
  expect(refused.headers['retry-after']).toBe('10')
  expect(JSON.parse(refused.text)).toStrictEqual({ error: 'rate-limited' })
  const paired = await redeem(invitation.invitationUrl)
  expect(paired.status).toBe(200)
  expect(JSON.parse(paired.text)).toStrictEqual({ publicUrl: 'http://127.0.0.1:9010', key: 'ab'.repeat(32), gatewayAddress: '127.0.0.1' })
  now += 10000
  const old = JSON.parse((await mint('first')).text)
  const other = JSON.parse((await mint('second')).text)
  now += 10000
  const fresh = JSON.parse((await mint('first')).text)
  expect((await redeem(old.invitationUrl)).status).toBe(403)
  expect((await redeem(other.invitationUrl)).status).toBe(200)
  expect((await redeem(fresh.invitationUrl)).status).toBe(200)
  await httpCall(origin, '/api/v1/computers/first/launcher', 'GET', headers)
  await httpCall(origin, '/api/v1/computers/first/start', 'POST', headers)
  await httpCall(origin, '/api/v1/computers/first/wake', 'POST', headers)
  expect(logged).toStrictEqual([])
})

test('keyed read API exposes only the public inventory and closed launcher states', async () => {
  let now = Date.now()
  vi.spyOn(Date, 'now').mockImplementation(() => now)
  let state = 'ready'
  let calls = 0
  const agentUrl = await listen(createServer((_req, res) => {
    calls++
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ state }))
  }))
  const config = parseConfig(JSON.stringify({ ...fixture, computers: [
    { ...fixture.computers[0], launcher: { url: agentUrl, key: 'ab'.repeat(32) } }, fixture.computers[1],
  ] }))
  const origin = await listen(createWolServer(config, { apiKey: '0'.repeat(64) }))
  const headers = { Host: '127.0.0.1:9009', Authorization: `Bearer ${'0'.repeat(64)}` }
  /** @param {string} path @param {string} [method] @param {Record<string, string>} [extra] @param {string} [body] */
  const call = async (path, method = 'GET', extra = {}, body = '') => {
    const response = await httpCall(origin, path, method, { ...headers, ...extra }, body)
    expect(response.headers['content-type']).toBe('application/json')
    expect(response.headers['cache-control']).toBe('no-store')
    return response
  }
  const list = await call('/api/v1/computers')
  expect(list.status).toBe(200)
  expect(JSON.parse(list.text)).toStrictEqual({ computers: [
    { id: 'first', label: 'First <PC>', hasLauncher: true },
    { id: 'second', label: 'Second PC', hasLauncher: false },
  ] })
  for (const privateValue of ['ab'.repeat(32), '0'.repeat(64), agentUrl, ...fixture.computers.map(pc => pc.mac)])
    expect(!list.text.includes(privateValue)).toBeTruthy()
  for (const authorization of ['', `Bearer ${'1'.repeat(64)}`, 'Bearer short', `Basic ${'0'.repeat(64)}`]) {
    const response = await call('/api/v1/computers/first/launcher', 'GET', { Authorization: authorization })
    expect(response.status).toBe(401)
    expect(JSON.parse(response.text)).toStrictEqual({ error: 'unauthorized' })
  }
  expect((await httpCall(origin, '/api/v1/computers', 'GET', { Host: headers.Host })).status).toBe(401)
  for (const [path, method, extra, body, status, error] of [
    ['/api/v1/computers', 'GET', { Origin: '' }, '', 403, 'forbidden'],
    ['/api/v1/computers', 'GET', { 'Content-Length': '1' }, 'x', 400, 'bad-request'],
    ['/api/v1/computers', 'GET', { 'Content-Encoding': 'gzip' }, '', 400, 'bad-request'],
    ['/api/v1/computers', 'POST', {}, '', 405, 'method-not-allowed'],
    ['/api/v1/computers/nope/launcher', 'GET', {}, '', 404, 'unknown-computer'],
    ['/api/v1/other', 'GET', {}, '', 404, 'not-found'],
    ['/api/v1/computers?key=x', 'GET', {}, '', 404, 'not-found'],
    ['/api/v1/computers', 'GET', { Host: 'attacker.test' }, '', 421, 'forbidden'],
  ]) {
    const response = await call(String(path), String(method), /** @type {Record<string, string>} */ (extra), String(body))
    expect(response.status).toBe(status)
    expect(JSON.parse(response.text)).toStrictEqual({ error })
  }
  expect(calls).toBe(0)
  for (state of ['ready', 'stopped', 'starting', 'failed']) {
    now += 1001
    const response = await call('/api/v1/computers/first/launcher')
    expect(response.status).toBe(200)
    expect(JSON.parse(response.text)).toStrictEqual({ state })
  }
  expect(JSON.parse((await call('/api/v1/computers/second/launcher')).text)).toStrictEqual({ error: 'no-launcher' })
  expect((await call('/api/v1/computers/second/launcher')).status).toBe(409)
  const closed = createServer()
  const closedUrl = await listen(closed)
  await new Promise(resolve => closed.close(() => resolve(undefined)))
  const offline = await listen(createWolServer({ ...config, computers: [
    { ...fixture.computers[0], launcher: { url: closedUrl, key: 'ab'.repeat(32) } },
  ] }, { apiKey: '0'.repeat(64) }))
  expect(JSON.parse((await httpCall(offline, '/api/v1/computers/first/launcher', 'GET', headers)).text)).toStrictEqual({ state: 'unavailable' })
  for (const path of ['/api/system/health', '/api/system/version'])
    expect((await httpCall(origin, path, 'GET', { Host: headers.Host })).status).toBe(200)
})

test('rejects invalid configuration before opening a listener', () => {
  for (const config of [
    { ...fixture, broadcast: 'example.com' },
    { ...fixture, publicUrl: 'http://example.com:9009' },
    { ...fixture, publicUrl: 'http://127.0.0.1:9009/path' },
    { ...fixture, computers: [] },
    { ...fixture, computers: [fixture.computers[0], fixture.computers[0]] },
    { ...fixture, computers: [{ ...fixture.computers[0], mac: 'invalid' }] },
    { ...fixture, computers: [{ ...fixture.computers[0], id: '../other' }] },
  ]) expect(() => parseConfig(JSON.stringify(config))).toThrow()
})

test('validates optional fixed PC launcher configuration without exposing its values', () => {
  const launcher = { url: 'http://127.0.0.1:9010', key: 'ab'.repeat(32) }
  expect(() => parseConfig(`{"key":"${launcher.key}" broken}`)).toThrow(/^Config must contain valid JSON$/)
  expect(parseConfig(JSON.stringify(fixture)).computers[0].launcher).toBe(undefined)
  const parsed = parseConfig(JSON.stringify({ ...fixture, computers: [{ ...fixture.computers[0], launcher }] }))
  expect(parsed.computers[0].launcher).toStrictEqual(launcher)
  for (const invalid of [
    null, [], {}, { ...launcher, key: 'a'.repeat(63) }, { ...launcher, key: 'g'.repeat(64) },
    { ...launcher, key: 42 }, { ...launcher, url: 'not a URL' },
    { ...launcher, url: 'http://example.com:9010' }, { ...launcher, url: 'https://127.0.0.1:9010' },
    { ...launcher, url: 'http://127.0.0.1:9010/api' }, { ...launcher, url: 'http://127.0.0.1:9010/?key=x' },
    { ...launcher, url: 'http://127.0.0.1:9010/#x' }, { ...launcher, url: 'http://user:pass@127.0.0.1:9010' },
    { ...launcher, profile: 'another' },
  ]) expect(() => parseConfig(JSON.stringify({ ...fixture, computers: [{ ...fixture.computers[0], launcher: invalid }] }))).toThrow()
})

/** @param {import('node:http').Server} server @param {boolean} [autoClose] */
async function listen(server, autoClose = true) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  if (autoClose)
    onTestFinished(() => new Promise(resolve => {
      server.close(() => resolve(undefined))
      server.closeAllConnections()
    }))
  const address = server.address()
  expect(address && typeof address !== 'string').toBeTruthy()
  if (!address || typeof address === 'string') throw new Error('Expected TCP address')
  return `http://127.0.0.1:${address.port}`
}

/** @param {string} origin @param {string} path @param {string} [method] @param {Record<string, string>} [headers] @param {string} [body] */
function httpCall(origin, path, method = 'GET', headers = {}, body = '') {
  return new Promise((resolve, reject) => {
    const req = request(new URL(path, origin), { method, headers, agent: false }, response => {
      expect(response.headers['content-type'] ?? '').not.toMatch(/text\/html/i)
      let text = ''
      response.setEncoding('utf8')
      response.on('data', chunk => { text += chunk })
      response.on('error', reject)
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, text }))
    })
    req.on('error', reject)
    req.end(body)
  })
}

describe('real HTTP launcher calls authenticate the fixed target and preserve the API boundary', () => {
  let now = Date.now()
  const key = 'ab'.repeat(32)
  const nonces = new Set()
  /** @type {{method: string | undefined, path: string | undefined, body: string}[]} */
  const calls = []
  /** @type {(request: import('node:http').IncomingMessage, response: import('node:http').ServerResponse) => void} */
  let reply = (_request, response) => { response.end(JSON.stringify({ state: 'stopped' })) }
  /** @type {import('node:http').Server} */
  let agent
  /** @type {import('node:http').Server} */
  let webServer
  let agentUrl = ''
  /** @type {typeof fixture & { computers: any[] }} */
  let configured
  let webUrl = ''
  /** @param {string} path @param {string} [method] @param {Record<string, string>} [headers] @param {string} [body] */
  const call = (path, method = 'GET', headers = {}, body = '') => {
    // Independent fake replies must be read outside the previous call's cache window.
    now += 1001
    return httpCall(webUrl, path, method, { Host: '127.0.0.1:9009', Authorization: `Bearer ${'0'.repeat(64)}`, ...headers }, body)
  }

  beforeAll(async () => {
    agent = createServer((req, res) => {
      const timestamp = req.headers['x-jamat-timestamp']
      const nonce = req.headers['x-jamat-nonce']
      const signature = req.headers['x-jamat-signature']
      if (req.headers.origin !== undefined || req.headers.host !== new URL(agentUrl).host
        || typeof timestamp !== 'string' || !/^\d+$/.test(timestamp) || Math.abs(Date.now() - Number(timestamp)) > 30000
        || typeof nonce !== 'string' || !/^[a-f0-9]{32}$/.test(nonce) || nonces.has(nonce)
        || typeof signature !== 'string' || !/^[a-f0-9]{64}$/.test(signature)) {
        res.writeHead(403)
        return res.end()
      }
      const expected = createHmac('sha256', Buffer.from(key, 'hex')).update(`${req.method}\n${req.url}\n${timestamp}\n${nonce}`).digest()
      if (!timingSafeEqual(Buffer.from(signature, 'hex'), expected)) {
        res.writeHead(403)
        return res.end()
      }
      nonces.add(nonce)
      let body = ''
      req.setEncoding('utf8')
      req.on('data', chunk => { body += chunk })
      req.on('end', () => {
        calls.push({ method: req.method, path: req.url, body })
        if (body || !((req.method === 'GET' && req.url === '/api/status') || (req.method === 'POST' && req.url === '/api/start'))) {
          res.writeHead(400)
          return res.end()
        }
        res.setHeader('Content-Type', 'application/json')
        reply(req, res)
      })
    })
    agentUrl = await listen(agent, false)
    configured = { ...fixture, computers: [{ ...fixture.computers[0], launcher: { url: agentUrl, key } }, fixture.computers[1]] }
    webServer = createWolServer(parseConfig(JSON.stringify(configured)), { apiKey: '0'.repeat(64) })
    webUrl = await listen(webServer, false)
  })

  afterAll(async () => {
    await new Promise(resolve => { webServer.close(() => resolve(undefined)); webServer.closeAllConnections() })
    await new Promise(resolve => { agent.close(() => resolve(undefined)); agent.closeAllConnections() })
  })

  test('returns launcher state and keeps the key and agent address private', async () => {
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const response = await call('/api/v1/computers/first/launcher')
    expect(response.status).toBe(200)
    expect(JSON.parse(response.text)).toStrictEqual({ state: 'stopped' })
    expect(!response.text.includes(key) && !response.text.includes(agentUrl)).toBeTruthy()
    expect(response.headers['content-security-policy']).toBe("default-src 'none'; frame-ancestors 'none'")
    expect(calls).toStrictEqual([{ method: 'GET', path: '/api/status', body: '' }])
  })
  test('rejects unconfigured targets, GET, wrong Host/Origin, query and bodies before the PC call', async () => {
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const before = calls.length
    expect((await call('/api/v1/computers/first/start')).status).toBe(405)
    expect((await call('/api/v1/computers/second/start', 'POST')).status).toBe(409)
    expect((await call('/api/v1/computers/other/start', 'POST')).status).toBe(404)
    expect((await call('/api/v1/computers/first/start?profile=other', 'POST')).status).toBe(404)
    expect((await call('/api/v1/computers/first/start', 'POST', { Host: 'attacker.test' })).status).toBe(421)
    expect((await call('/api/v1/computers/first/start', 'POST', { Origin: 'http://attacker.test' })).status).toBe(403)
    expect((await call('/api/v1/computers/first/start', 'POST', { Origin: '' })).status).toBe(403)
    expect((await call('/api/v1/computers/first/start', 'POST', { 'Content-Length': '1' }, 'x')).status).toBe(400)
    expect((await call('/api/v1/computers/first/start', 'POST', { 'Transfer-Encoding': 'chunked' })).status).toBe(400)
    expect(calls.length).toBe(before)
  })
  test('posts an empty signed start and returns starting or already ready', async () => {
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    for (const [status, state] of [[202, 'starting'], [200, 'ready']]) {
      reply = (req, response) => {
        response.statusCode = req.method === 'POST' ? Number(status) : 200
        response.end(JSON.stringify({ state }))
      }
      const response = await call('/api/v1/computers/first/start', 'POST')
      expect(response.status).toBe(status)
      expect(response.headers.location).toBe(undefined)
      expect(JSON.parse(response.text)).toStrictEqual({ state })
      expect(calls.at(-1)).toStrictEqual({ method: 'POST', path: '/api/start', body: '' })
      const responseState = await call('/api/v1/computers/first/launcher')
      expect(JSON.parse(responseState.text)).toStrictEqual({ state })
    }
    expect(nonces.size).toBe(calls.length)
  })
  test('returns a closed failure state without reflecting PC diagnostics or keys', async () => {
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    reply = (_req, response) => response.end(JSON.stringify({ state: 'failed', error: `<script>${key}</script>` }))
    const page = await call('/api/v1/computers/first/launcher')
    expect(JSON.parse(page.text)).toStrictEqual({ state: 'failed' })
    expect(!page.text.includes(key)).toBeTruthy()
    expect(page.text).not.toMatch(/<script>/)
  })
  test('rejects malformed JSON, shapes, state/status mismatches and oversized replies', async () => {
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    for (const [status, body] of [
      [200, '{'], [200, 'null'], [200, '[]'], [200, '{"state":"unknown"}'],
      [200, '{"state":"ready","extra":true}'], [200, '{"state":"ready","error":42}'],
      [202, '{"state":"ready"}'], [200, '{"state":"starting"}'], [200, '{"state":"stopped"}'],
      [500, '{"state":"failed"}'], [200, JSON.stringify({ state: 'ready', error: 'x'.repeat(16384) })],
    ]) {
      reply = (_req, response) => {
        response.statusCode = Number(status)
        response.end(body)
      }
      const response = await call('/api/v1/computers/first/start', 'POST')
      expect(response.status).toBe(502)
      expect(JSON.parse(response.text)).toStrictEqual({ error: 'launcher-unavailable' })
    }
    reply = (_req, response) => {
      response.setHeader('Content-Type', 'text/html')
      response.end('{"state":"ready"}')
    }
    expect((await call('/api/v1/computers/first/start', 'POST')).status).toBe(502)
    reply = (_req, response) => response.end(Buffer.concat([Buffer.from('{"state":"ready","error":"'), Buffer.from([0xff]), Buffer.from('"}')]))
    expect((await call('/api/v1/computers/first/start', 'POST')).status).toBe(502)
    reply = (_req, response) => response.end('{"state":"unknown"}')
    expect(JSON.parse((await call('/api/v1/computers/first/launcher')).text)).toStrictEqual({ state: 'unavailable' })
  })
  test('does not follow redirects or accept the wrong launcher key', async () => {
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const before = calls.length
    reply = (_req, response) => {
      response.writeHead(302, { Location: `${agentUrl}/redirected` })
      response.end()
    }
    expect((await call('/api/v1/computers/first/start', 'POST')).status).toBe(502)
    expect(calls.length).toBe(before + 1)
    const wrong = { ...configured, computers: [{ ...fixture.computers[0], launcher: { url: agentUrl, key: 'cd'.repeat(32) } }] }
    const wrongUrl = await listen(createWolServer(parseConfig(JSON.stringify(wrong)), { apiKey: '0'.repeat(64) }))
    const page = await httpCall(wrongUrl, '/api/v1/computers/first/launcher', 'GET', { Host: '127.0.0.1:9009', Authorization: `Bearer ${'0'.repeat(64)}` })
    expect(JSON.parse(page.text)).toStrictEqual({ state: 'unavailable' })
    expect(calls.length).toBe(before + 1)
  })
})

test('concurrent status reads and starts share bounded PC calls, including failed replies', async () => {
  let now = Date.now()
  vi.spyOn(Date, 'now').mockImplementation(() => now)
  let statusCalls = 0
  let startCalls = 0
  let state = 'stopped'
  let fail = false
  const nonces = new Set()
  const agent = createServer((req, res) => {
    nonces.add(req.headers['x-jamat-nonce'])
    if (req.url === '/api/status')
      statusCalls++
    else if (req.url === '/api/start') {
      startCalls++
      state = 'starting'
    } else throw new Error('Unexpected PC endpoint')
    res.writeHead(fail ? 503 : req.method === 'POST' ? 202 : 200, { 'Content-Type': 'application/json' })
    setImmediate(() => res.end(JSON.stringify({ state })))
  })
  const agentUrl = await listen(agent)
  const config = parseConfig(JSON.stringify({ ...fixture,
    computers: [{ ...fixture.computers[0], launcher: { url: agentUrl, key: 'ab'.repeat(32) } }],
  }))
  const webUrl = await listen(createWolServer(config, { apiKey: '0'.repeat(64) }))
  const headers = { Host: '127.0.0.1:9009', Authorization: `Bearer ${'0'.repeat(64)}` }
  /** @param {string} path @param {string} method */
  const burst = (path, method) => Promise.all(Array.from({ length: 40 }, () => httpCall(webUrl, path, method, headers)))

  for (const response of await burst('/api/v1/computers/first/launcher', 'GET'))
    expect(JSON.parse(response.text)).toStrictEqual({ state: 'stopped' })
  await burst('/api/v1/computers/first/launcher', 'GET')
  expect(statusCalls).toBe(1)
  for (const response of await burst('/api/v1/computers/first/start', 'POST'))
    expect(response.status).toBe(202)
  await burst('/api/v1/computers/first/start', 'POST')
  expect(startCalls).toBe(1)
  for (const response of await burst('/api/v1/computers/first/launcher', 'GET'))
    expect(JSON.parse(response.text)).toStrictEqual({ state: 'starting' })
  expect(statusCalls, 'Start must invalidate the cached stopped state').toBe(2)
  await burst('/api/v1/computers/first/launcher', 'GET')
  expect(statusCalls).toBe(2)

  now += 1001
  await burst('/api/v1/computers/first/launcher', 'GET')
  expect(statusCalls).toBe(3)
  await burst('/api/v1/computers/first/start', 'POST')
  expect(startCalls).toBe(2)

  fail = true
  for (const response of await burst('/api/v1/computers/first/launcher', 'GET'))
    expect(JSON.parse(response.text)).toStrictEqual({ state: 'unavailable' })
  await burst('/api/v1/computers/first/launcher', 'GET')
  expect(statusCalls).toBe(4)
  now += 1001
  fail = false
  for (const response of await burst('/api/v1/computers/first/launcher', 'GET'))
    expect(JSON.parse(response.text)).toStrictEqual({ state: 'starting' })
  expect(statusCalls, 'Failed status calls must be retried after one second').toBe(5)

  fail = true
  for (const response of await burst('/api/v1/computers/first/start', 'POST'))
    expect(response.status).toBe(502)
  await burst('/api/v1/computers/first/start', 'POST')
  expect(startCalls).toBe(3)
  now += 1001
  fail = false
  for (const response of await burst('/api/v1/computers/first/start', 'POST'))
    expect(response.status).toBe(202)
  expect(startCalls, 'Failed start calls must be retried after one second').toBe(4)
  expect(nonces.size).toBe(statusCalls + startCalls)
})

test('offline launcher deadlines run in parallel and never gate wake packets or health', async () => {
  const stalled = createServer(() => {})
  const agentUrl = await listen(stalled)
  const config = parseConfig(JSON.stringify({ ...fixture,
    computers: fixture.computers.map(computer => ({ ...computer, launcher: { url: agentUrl, key: 'ab'.repeat(32) } })),
  }))
  const webUrl = await listen(createWolServer(config, { apiKey: '0'.repeat(64) }))
  const headers = { Host: '127.0.0.1:9009', Authorization: `Bearer ${'0'.repeat(64)}` }
  const receiver = createSocket('udp4')
  onTestFinished(() => { receiver.close() })
  receiver.bind(9, '127.0.0.1')
  await once(receiver, 'listening')
  const started = Date.now()
  const loadingStates = Promise.all(config.computers.map(pc => httpCall(webUrl, `/api/v1/computers/${pc.id}/launcher`, 'GET', headers)))
  const received = once(receiver, 'message', { signal: AbortSignal.timeout(2000) })
  expect((await httpCall(webUrl, '/api/v1/computers/first/wake', 'POST', headers)).status).toBe(202)
  const [packet] = await received
  expect(packet.subarray(6).toString('hex')).toBe('021122334455'.repeat(16))
  expect((await httpCall(webUrl, '/api/system/health', 'GET', headers)).status).toBe(200)
  expect(Date.now() - started < 2500).toBeTruthy()
  const responses = await loadingStates
  expect(responses.map(response => response.status)).toStrictEqual([200, 200])
  expect(responses.map(response => JSON.parse(response.text))).toStrictEqual([{ state: 'unavailable' }, { state: 'unavailable' }])
  expect(Date.now() - started >= 2900).toBeTruthy()
  expect(Date.now() - started < 5500, 'Two unavailable PCs must share one three-second status window').toBeTruthy()
  const startRequested = Date.now()
  expect((await httpCall(webUrl, '/api/v1/computers/first/start', 'POST', headers)).status).toBe(502)
  expect(Date.now() - startRequested >= 2900).toBeTruthy()
  expect(Date.now() - startRequested < 4500).toBeTruthy()
})

test('removed page and form paths return JSON without any side effect', async () => {
  let launcherCalls = 0
  const launcherUrl = await listen(createServer((_req, res) => {
    launcherCalls++
    res.end()
  }))
  const issue = vi.spyOn(LauncherInvitations.prototype, 'issue').mockImplementation(() => { throw new Error('Unexpected invitation') })
  const send = vi.spyOn(Socket.prototype, 'send').mockImplementation(() => { throw new Error('Unexpected packet') })
  const config = parseConfig(JSON.stringify({ ...fixture, computers: [
    { ...fixture.computers[0], launcher: { url: launcherUrl, key: 'ab'.repeat(32) } },
  ] }))
  const origin = await listen(createWolServer(config, { apiKey: '0'.repeat(64), buildTime: '2026-09-30T00:00:00Z' }))
  const headers = { Host: '127.0.0.1:9009' }
  /** @type {Record<string, string>[]} */
  const callerHeaders = [{}, { Origin: fixture.publicUrl }, { Authorization: `Bearer ${'0'.repeat(64)}` }]
  for (const [path, method] of [['/', 'GET'], ['/web.css', 'GET'], ['/wake/first', 'POST'], ['/start/first', 'POST'], ['/setup/first', 'POST']]) {
    for (const extra of callerHeaders) {
      const response = await httpCall(origin, path, method, { ...headers, ...extra })
      expect(response.status).toBe(404)
      expect(response.headers['content-type']).toBe('application/json')
      expect(response.headers['cache-control']).toBe('no-store')
      expect(JSON.parse(response.text)).toStrictEqual({ error: 'not-found' })
    }
  }
  expect(JSON.parse((await httpCall(origin, '/api/system/health', 'GET', headers)).text)).toStrictEqual({ ok: true })
  const { version } = JSON.parse(await readFile(new URL('./package.json', import.meta.url), 'utf8'))
  expect(version).toBe('2.0.1')
  expect(JSON.parse((await httpCall(origin, '/api/system/version', 'GET', headers)).text)).toStrictEqual({
    version: '2.0.1', buildTime: '2026-09-30T00:00:00Z',
  })
  expect(launcherCalls).toBe(0)
  expect(issue).toHaveBeenCalledTimes(0)
  expect(send).toHaveBeenCalledTimes(0)
})
