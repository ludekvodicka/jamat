import { once } from 'node:events'
import { createServer, request } from 'node:http'
import { afterEach, expect, onTestFinished, test, vi } from 'vitest'
import { createWolServer, parseConfig } from './server.mjs'

afterEach(() => vi.restoreAllMocks())

const key = 'ab'.repeat(32)
const publicUrl = 'http://127.0.0.1:9009'

/** @param {import('node:http').Server} server @param {string} [host] */
async function listen(server, host = '127.0.0.1') {
  server.listen(0, host)
  await once(server, 'listening')
  onTestFinished(() => new Promise(resolve => {
    server.close(() => resolve(undefined))
    server.closeAllConnections()
  }))
  const address = server.address()
  expect(address && typeof address !== 'string').toBeTruthy()
  if (!address || typeof address === 'string') throw new Error('Expected TCP address')
  return `http://127.0.0.1:${address.port}`
}

/** @param {string} origin @param {string} path @param {string} method @param {import('node:http').OutgoingHttpHeaders} headers @param {string | Buffer} [body] @param {string} [localAddress] */
function call(origin, path, method, headers, body = '', localAddress = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const url = new URL(origin)
    const req = request({ hostname: url.hostname, port: url.port, path, method, localAddress, agent: false,
      headers: { Host: new URL(publicUrl).host, ...headers } }, response => {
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

/** @param {string} [host] */
async function setup(host) {
  const launcher = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end('{"state":"stopped"}')
  })
  const launcherUrl = await listen(launcher)
  const config = parseConfig(JSON.stringify({ publicUrl, broadcast: '127.0.0.1', computers: [
    { id: 'first', label: 'First <PC>', mac: '02:11:22:33:44:55', launcher: { url: launcherUrl, key } },
    { id: 'wake-only', label: 'Wake only', mac: '02:11:22:33:44:56' },
  ] }))
  const server = createWolServer(config, { apiKey: '0'.repeat(64) })
  const webUrl = await listen(server, host)
  const mint = async () => {
    const response = await call(webUrl, '/api/v1/computers/first/invitation', 'POST', { Authorization: `Bearer ${'0'.repeat(64)}` })
    expect(response.status).toBe(200)
    expect(response.headers['cache-control']).toBe('no-store')
    expect(response.headers.location).toBe(undefined)
    expect(response.headers['content-type']).toBe('application/json')
    const invitation = JSON.parse(response.text)
    const match = invitation.invitationUrl.match(/^http:\/\/127\.0\.0\.1:9009\/#autolauncher=([0-9a-f]{64})$/)
    expect(match, 'The API must return an opaque invitation URL').toBeTruthy()
    expect(!response.text.includes(key) && !response.text.includes(launcherUrl)).toBeTruthy()
    expect(Object.keys(invitation).sort()).toStrictEqual(['expiresInSeconds', 'invitationUrl'])
    expect(invitation.expiresInSeconds).toBe(300)
    return match[1]
  }
  /** @param {string} token @param {import('node:http').OutgoingHttpHeaders} [headers] @param {string} [localAddress] */
  const redeem = (token, headers = {}, localAddress) => call(webUrl, '/api/launcher-pair', 'POST',
    { 'Content-Type': 'application/json', ...headers }, JSON.stringify({ token }), localAddress)
  return { webUrl, launcherUrl, server, mint, redeem }
}

test('an invitation returns only the fixed launcher once to the matching PC over real HTTP', async () => {
  const { webUrl, launcherUrl, mint, redeem } = await setup()
  const token = await mint()
  for (const path of ['/', '/api/system/health', '/api/system/version']) {
    const page = await call(webUrl, path, 'GET', {})
    expect(page.status).toBe(path === '/' ? 404 : 200)
    expect(!page.text.includes(key) && !page.text.includes(token) && !page.text.includes(launcherUrl)).toBeTruthy()
  }
  const response = await redeem(token)
  expect(response.status).toBe(200)
  expect(response.headers['cache-control']).toBe('no-store')
  expect(response.headers['content-type']).toBe('application/json')
  expect(response.headers.location).toBe(undefined)
  expect(JSON.parse(response.text)).toStrictEqual({ publicUrl: launcherUrl, key, gatewayAddress: '127.0.0.1' })
  const replay = await redeem(token)
  expect(replay.status).toBe(403)
  expect(!replay.text.includes(key) && !replay.text.includes(token) && !replay.text.includes(launcherUrl)).toBeTruthy()
})

test('wrong source, token, expiry and replay deny identically without consuming a valid invitation', async () => {
  let now = Date.now()
  vi.spyOn(Date, 'now').mockImplementation(() => now)
  const { mint, redeem } = await setup()
  const token = await mint()
  const unknown = await redeem('cd'.repeat(32))
  expect(unknown.status).toBe(403)
  const wrongSource = await redeem(token, { 'X-Forwarded-For': '127.0.0.1', Forwarded: 'for=127.0.0.1' }, '127.0.0.2')
  expect(wrongSource.status).toBe(403)
  expect(wrongSource.text).toBe(unknown.text)
  expect((await redeem(token)).status).toBe(200)
  expect((await redeem(token)).text).toBe(unknown.text)
  now += 10000
  const expiring = await mint()
  now += 5 * 60 * 1000
  const expired = await redeem(expiring)
  expect(expired.status).toBe(403)
  expect(expired.text).toBe(unknown.text)
  const valid = await mint()
  now += 5 * 60 * 1000 - 1
  expect((await redeem(valid)).status).toBe(200)
})

test('new invitations replace old ones and concurrent redeems succeed exactly once', async () => {
  let now = Date.now()
  vi.spyOn(Date, 'now').mockImplementation(() => now)
  const { mint, redeem } = await setup()
  const old = await mint()
  now += 10000
  const fresh = await mint()
  expect(old).not.toBe(fresh)
  expect((await redeem(old)).status).toBe(403)
  const responses = await Promise.all(Array.from({ length: 24 }, () => redeem(fresh)))
  expect(responses.filter(response => response.status === 200).length).toBe(1)
  expect(responses.filter(response => response.status === 403).length).toBe(23)
})

test('IPv4-mapped socket addresses redeem the configured IPv4 launcher', async () => {
  const { mint, redeem } = await setup('::')
  expect((await redeem(await mint())).status).toBe(200)
})

test('replacing one PC invitation leaves another PC invitation usable', async () => {
  let now = Date.now()
  vi.spyOn(Date, 'now').mockImplementation(() => now)
  const secondKey = 'cd'.repeat(32)
  const config = parseConfig(JSON.stringify({ publicUrl, broadcast: '127.0.0.1', computers: [
    { id: 'first', label: 'First PC', mac: '02:11:22:33:44:55', launcher: { url: 'http://127.0.0.1:3511', key } },
    { id: 'second', label: 'Second PC', mac: '02:11:22:33:44:56', launcher: { url: 'http://127.0.0.2:3511', key: secondKey } },
  ] }))
  const webUrl = await listen(createWolServer(config, { apiKey: '0'.repeat(64) }))
  /** @param {string} id */
  const mint = async id => {
    const page = await call(webUrl, `/api/v1/computers/${id}/invitation`, 'POST', { Authorization: `Bearer ${'0'.repeat(64)}` })
    const match = page.text.match(/#autolauncher=([0-9a-f]{64})/)
    expect(page.status).toBe(200)
    expect(match).toBeTruthy()
    expect(!page.text.includes(key) && !page.text.includes(secondKey)).toBeTruthy()
    return match[1]
  }
  const old = await mint('first')
  const other = await mint('second')
  now += 10000
  await mint('first')
  const headers = { 'Content-Type': 'application/json' }
  expect((await call(webUrl, '/api/launcher-pair', 'POST', headers, JSON.stringify({ token: old }))).status).toBe(403)
  const response = await call(webUrl, '/api/launcher-pair', 'POST', headers, JSON.stringify({ token: other }), '127.0.0.2')
  expect(response.status).toBe(200)
  expect(JSON.parse(response.text)).toStrictEqual({ publicUrl: 'http://127.0.0.2:3511', key: secondKey, gatewayAddress: '127.0.0.1' })
})

test('only a keyed empty API request can issue a fixed-target invitation', async () => {
  const { webUrl, mint, redeem } = await setup()
  const token = await mint()
  const authorization = { Authorization: `Bearer ${'0'.repeat(64)}` }
  for (const [path, status] of [
    ['/api/v1/computers/unknown/invitation', 404], ['/api/v1/computers/wake-only/invitation', 409],
    ['/api/v1/computers/first/invitation?target=other', 404], ['/api/v1/../v1/computers/first/invitation', 404],
  ]) expect((await call(webUrl, String(path), 'POST', authorization)).status).toBe(status)
  const path = '/api/v1/computers/first/invitation'
  expect((await call(webUrl, path, 'GET', authorization)).status).toBe(405)
  for (const origin of ['', publicUrl, 'http://attacker.test'])
    expect((await call(webUrl, path, 'POST', { ...authorization, Origin: origin })).status).toBe(403)
  expect((await call(webUrl, path, 'POST', {})).status).toBe(401)
  expect((await call(webUrl, path, 'POST', { ...authorization, Host: 'attacker.test' })).status).toBe(421)
  for (const headers of [
    { 'Content-Length': '1' }, { 'Transfer-Encoding': 'chunked' }, { 'Content-Encoding': 'gzip' },
  ]) expect((await call(webUrl, path, 'POST', { ...authorization, ...headers }, 'x')).status).toBe(400)
  expect((await redeem(token)).status, 'Rejected mint requests must not invalidate the outstanding invitation').toBe(200)
})

test('redemption rejects Host, Origin, malformed bodies, compression and nonexact targets', async () => {
  const { webUrl, mint, redeem } = await setup()
  const token = await mint()
  expect((await redeem(token, { Host: 'attacker.test' })).status).toBe(421)
  for (const origin of ['', publicUrl, 'null', 'http://attacker.test'])
    expect((await redeem(token, { Origin: origin })).status).toBe(403)
  for (const headers of [
    { 'Content-Type': '' }, { 'Content-Type': 'text/plain' }, { 'Content-Type': 'application/json; charset=utf-16' },
    { 'Content-Encoding': 'gzip' }, { 'Content-Encoding': 'identity' },
  ]) expect((await redeem(token, headers)).status).toBe(400)
  for (const body of [
    '', '{', 'null', '[]', '{}', '{"token":42}', JSON.stringify({ token: 'AB'.repeat(32) }),
    JSON.stringify({ token: token.slice(1) }), JSON.stringify({ token, url: 'http://127.0.0.2:3511' }),
    JSON.stringify({ token, key }), Buffer.concat([Buffer.from('{"token":"'), Buffer.from([0xff]), Buffer.from('"}')]),
  ]) {
    const response = await call(webUrl, '/api/launcher-pair', 'POST', { 'Content-Type': 'application/json' }, body)
    expect(response.status).toBe(400)
    expect(!response.text.includes(key) && !response.text.includes(token)).toBeTruthy()
  }
  for (const path of ['/api/launcher-pair?redirect=/other', '/api/launcher-pair/', '/api/../api/launcher-pair'])
    expect((await call(webUrl, path, 'POST', { 'Content-Type': 'application/json' }, JSON.stringify({ token }))).status).toBe(404)
  for (const path of [`${publicUrl}/api/launcher-pair`, 'http://attacker.test/api/launcher-pair', '//attacker.test/api/launcher-pair', '/api/launcher-pair#fragment'])
    expect((await call(webUrl, path, 'POST', { 'Content-Type': 'application/json' }, JSON.stringify({ token }))).status).toBe(400)
  expect((await call(webUrl, '/api/launcher-pair', 'GET', {})).status).toBe(404)
  expect((await redeem(token, { 'Content-Type': 'application/json; charset=utf-8' })).status).toBe(200)
})

test('body limits apply to both declared and streamed lengths without consuming the invitation', async () => {
  const { webUrl, mint, redeem } = await setup()
  const token = await mint()
  const body = JSON.stringify({ token }).padEnd(1025)
  for (const headers of [{ 'Content-Length': String(Buffer.byteLength(body)) }, { 'Transfer-Encoding': 'chunked' }])
    expect((await call(webUrl, '/api/launcher-pair', 'POST', { 'Content-Type': 'application/json', ...headers }, body)).status).toBe(400)
  const exact = await call(webUrl, '/api/launcher-pair', 'POST', { 'Content-Type': 'application/json' }, JSON.stringify({ token }).padEnd(1024))
  expect(exact.status).toBe(200)
  expect((await redeem(token)).status).toBe(403)
})

test('slow body readers have a deadline and bounded concurrency while health remains available', { timeout: 10000 }, async () => {
  const { webUrl, server, mint, redeem } = await setup()
  const token = await mint()
  const target = new URL(webUrl)
  /** @type {import('node:http').ClientRequest[]} */
  const stalled = []
  onTestFinished(() => stalled.forEach(req => req.destroy()))
  const started = Date.now()
  const accepted = new Promise(resolve => {
    let count = 0
    server.on('request', () => {
      if (++count === 16)
        resolve(undefined)
    })
  })
  const pending = Array.from({ length: 16 }, () => new Promise((resolve, reject) => {
    const req = request({ hostname: target.hostname, port: target.port, path: '/api/launcher-pair', method: 'POST', agent: false,
      headers: { Host: new URL(publicUrl).host, 'Content-Type': 'application/json', 'Transfer-Encoding': 'chunked' } }, response => {
      response.resume()
      response.on('end', () => resolve(response.statusCode))
    })
    req.on('error', reject)
    req.write('{')
    stalled.push(req)
  }))
  await accepted
  expect((await redeem(token)).status).toBe(503)
  expect((await call(webUrl, '/api/system/health', 'GET', {})).status).toBe(200)
  expect(await Promise.all(pending)).toStrictEqual(Array(16).fill(400))
  expect(Date.now() - started >= 2900).toBeTruthy()
  expect(Date.now() - started < 4500).toBeTruthy()
  expect((await redeem(token)).status).toBe(200)
})
