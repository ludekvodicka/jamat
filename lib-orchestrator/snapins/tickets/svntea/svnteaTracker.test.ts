import { describe, expect, it } from 'vitest'

import type { TrackerInstance, TrackerResult } from '../trackers/ticketTracker.types'
import { SvnteaRest } from './svnteaRest'
import { SvnteaTrackerKind, type SvnteaKindDeps } from './svnteaTracker'

const token = 'svnt_0000test_secretvalue'
const home = '/home/tester'
const configFile = SvnteaRest.expand(SvnteaRest.defaultConfigPathConst, home)
const now = Date.parse('2026-12-05T10:00:00.000Z')
const svnUrl = 'http://svn.test/svn/applications/Jamat'
const json = (value: unknown, status = 200, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json', ...headers } })
const issue = (number: number, extra: Record<string, unknown> = {}) => ({
  id: 100 + number, repoId: 1, number, title: `Ticket ${number}`, body: `Body ${number}`, state: 'open', priority: 'normal',
  authorId: 9, assigneeId: null, milestoneId: null, createdAt: '2026-12-01T10:00:00.000Z', updatedAt: '2026-12-02T10:00:00.000Z',
  closedAt: null, labels: [], ...extra })
const labels = (...names: string[]) => names.map((name, index) => ({ id: index + 1, name, color: '#000000' }))
type Route = (init: RequestInit) => Response | Promise<Response>

function setup(routes: Record<string, Route>, options: { files?: Record<string, string>; fetchError?: Error } = {}) {
  const files = options.files ?? { [configFile]: JSON.stringify({ host: 'https://tracker.test/', token }) }
  const calls: { path: string; headers: Record<string, string> }[] = []
  const deps: SvnteaKindDeps = {
    fetch: async (url, init) => {
      if (options.fetchError) throw options.fetchError
      const path = url.replace('https://tracker.test/api/v1', '')
      calls.push({ path, headers: init.headers as Record<string, string> })
      const route = routes[path]
      return route ? route(init) : json({ error: 'not found' }, 404)
    },
    readText: async (path) => {
      const text = files[path]
      if (text === undefined) throw Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' })
      return text
    },
    home: () => home,
    now: () => now,
    exists: async (path) => files[path] !== undefined,
  }
  const kind = new SvnteaTrackerKind(deps)
  const instance: TrackerInstance = { id: 'svntea-1', kind: 'svntea', label: 'Forge', fields: { ...kind.defaults.fields },
    rule: { kind: 'all' }, writeTriage: true, assignOnStart: true }
  return { kind, tracker: kind.open(instance), calls }
}

const base = {
  '/user': () => json({ user: { id: 7, username: 'tester', name: 'Test Person', email: 'tester@example.test', isAdmin: false } }),
  '/repos': () => json({ repos: [
    { owner: 'applications', slug: 'Jamat', fullName: 'applications/Jamat', visibility: 'private', svnUrl, defaultPath: '' },
  ] }),
}
const signal = new AbortController().signal
const detailOf = (answer: TrackerResult<unknown>) => answer.ok ? '' : answer.error.detail

describe('SvnteaTracker list', () => {
  it('maps labels, blockers, refs and the svn locator to neutral fields', async () => {
    const { tracker, calls } = setup({ ...base,
      '/repos/applications/Jamat/issues?state=open': () => json({ issues: [
        issue(42, { labels: labels('waiting/user', 'effort/plan', 'type/bug'), priority: 'high', assigneeId: 7 }),
        issue(43, { labels: labels('effort/huge') }),
        issue(44), issue(45),
      ] }),
      '/repos/applications/Jamat/issues/plan?state=open': () => json({ plan: [
        { id: 144, number: 44, repo: 'applications/Jamat', blockedBy: [
          { id: 145, number: 45, repo: 'applications/Jamat', title: 'Ticket 45', state: 'open' },
          { id: 146, number: 46, repo: 'applications/Jamat', title: 'Ticket 46', state: 'closed' },
          { id: 300, number: 3, repo: 'web/Shared', title: 'Elsewhere', state: 'open' },
          { id: 999, hidden: true },
        ] },
        { id: 145, number: 45, repo: 'applications/Jamat', blockedBy: [] },
      ], counts: { total: 2, ready: 1, blocked: 1 } }),
    })
    const listed = await tracker.list({ rule: { kind: 'all' }, signal })
    if (!listed.ok) throw new Error(listed.error.detail)
    const [entry] = listed.value.projects
    expect(entry.project).toEqual({ key: 'applications/Jamat', name: 'applications/Jamat', url: 'https://tracker.test/applications/Jamat',
      locators: [{ kind: 'svn', url: svnUrl }] })
    expect(entry.totalOpen).toBe(4)
    const [first, huge, blocked] = entry.tickets
    expect(first).toMatchObject({ ref: { tracker: 'svntea-1', project: 'applications/Jamat', ticket: '42' }, displayRef: 'applications/Jamat#42',
      url: 'https://tracker.test/applications/Jamat/issues/42', number: 42, waiting: 'user', stage: 'plan', type: 'bug', priority: 'high',
      assignee: { id: '7', label: 'Test Person' }, authorId: '9', blockedBy: [], createdAt: Date.parse('2026-12-01T10:00:00.000Z') })
    expect(huge).toMatchObject({ stage: null, labels: ['effort/huge'] })
    expect(blocked.blockedBy).toEqual([
      { tracker: 'svntea-1', project: 'applications/Jamat', ticket: '45' },
      { tracker: 'svntea-1', project: 'web/Shared', ticket: '3' },
      { tracker: 'svntea-1', project: '', ticket: 'hidden-999' },
    ])
    expect(calls[0].headers).toEqual({ Authorization: `Bearer ${token}`, 'X-Instance-Id': 'jamat' })
  })

  it('keeps only the tickets a rule concerns, while totalOpen counts every open ticket', async () => {
    const routes = { ...base,
      '/repos/applications/Jamat/issues?state=open': () => json({ issues: [
        issue(1, { assigneeId: 7 }), issue(2, { assigneeId: 8 }), issue(3, { labels: labels('team/x') }),
      ] }),
      '/repos/applications/Jamat/issues/plan?state=open': () => json({ plan: [] }) }
    const mine = await setup(routes).tracker.list({ rule: { kind: 'any', assignedToMe: true }, signal })
    const labelled = await setup(routes).tracker.list({ rule: { kind: 'any', labels: ['team/x'] }, signal })
    if (!mine.ok || !labelled.ok) throw new Error('list failed')
    expect(mine.value.projects[0].tickets.map((ticket) => ticket.number)).toEqual([1])
    expect(mine.value.projects[0].totalOpen).toBe(3)
    expect(labelled.value.projects[0].tickets.map((ticket) => ticket.number)).toEqual([3])
  })

  it('answers auth, rate-limited, unreachable and not-installed without the token in any detail', async () => {
    const auth = await setup({ '/user': () => json({ error: `invalid key ${token}` }, 401) }).tracker.list({ rule: { kind: 'all' }, signal })
    const limited = await setup({ '/user': () => json({ error: 'slow down' }, 429, { 'Retry-After': '30' }) }).tracker.list({ rule: { kind: 'all' }, signal })
    const refused = await setup({}, { fetchError: new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } }) })
      .tracker.list({ rule: { kind: 'all' }, signal })
    const missing = await setup(base, { files: {} }).tracker.list({ rule: { kind: 'all' }, signal })
    expect(auth).toMatchObject({ ok: false, error: { kind: 'auth' } })
    expect(limited).toMatchObject({ ok: false, error: { kind: 'rate-limited', retryAt: now + 30_000 } })
    expect(refused).toMatchObject({ ok: false, error: { kind: 'unreachable' } })
    expect(detailOf(refused)).toContain('ECONNREFUSED')
    expect(missing).toMatchObject({ ok: false, error: { kind: 'not-installed' } })
    for (const answer of [auth, limited, refused, missing]) expect(detailOf(answer)).not.toContain(token)
    expect(detailOf(auth)).toContain('***')
  })

  it('answers ok with an error on the one repository whose issues could not be read', async () => {
    const { tracker } = setup({ ...base,
      '/repos': () => json({ repos: [
        { owner: 'applications', slug: 'Jamat', fullName: 'applications/Jamat', svnUrl },
        { owner: 'applications', slug: 'Broken', fullName: 'applications/Broken', svnUrl: null },
      ] }),
      '/repos/applications/Jamat/issues?state=open': () => json({ issues: [issue(1)] }),
      '/repos/applications/Jamat/issues/plan?state=open': () => json({ plan: [] }),
      '/repos/applications/Broken/issues?state=open': () => json({ error: 'upstream failed' }, 502),
    })
    const listed = await tracker.list({ rule: { kind: 'all' }, signal })
    if (!listed.ok) throw new Error(listed.error.detail)
    expect(listed.value.projects.map((entry) => [entry.project.key, entry.tickets.length, entry.error?.kind])).toEqual([
      ['applications/Jamat', 1, undefined], ['applications/Broken', 0, 'other']])
    expect(listed.value.projects[1].project.locators).toEqual([])
  })

  it('keeps the issues without blockers when the plan answers 413', async () => {
    const { tracker } = setup({ ...base,
      '/repos/applications/Jamat/issues?state=open': () => json({ issues: [issue(1), issue(2)] }),
      '/repos/applications/Jamat/issues/plan?state=open': () => json({ error: 'A repository plan supports at most 2000 open issues' }, 413),
    })
    const listed = await tracker.list({ rule: { kind: 'all' }, signal })
    if (!listed.ok) throw new Error(listed.error.detail)
    expect(listed.value.projects[0].totalOpen).toBe(2)
    expect(listed.value.projects[0]).not.toHaveProperty('error')
    expect(listed.value.projects[0].tickets.map((ticket) => ticket.blockedBy)).toEqual([[], []])
  })

  it('lists only the named projects and keeps at most 6 requests in flight', async () => {
    let active = 0
    let peak = 0
    const slow: Route = async () => {
      active++
      peak = Math.max(peak, active)
      await new Promise((resolve) => setTimeout(resolve, 5))
      active--
      return json({ issues: [] })
    }
    const names = Array.from({ length: 10 }, (_, index) => `R${index}`)
    const routes: Record<string, Route> = { ...base,
      '/repos': () => json({ repos: [...names, 'Skipped'].map((slug) => ({ owner: 'o', slug, fullName: `o/${slug}`, svnUrl: null })) }) }
    for (const name of names) {
      routes[`/repos/o/${name}/issues?state=open`] = slow
      routes[`/repos/o/${name}/issues/plan?state=open`] = async () => json({ plan: [] })
    }
    const listed = await setup(routes).tracker.list({ rule: { kind: 'all' }, projects: names.map((name) => `o/${name}`), signal })
    if (!listed.ok) throw new Error(listed.error.detail)
    expect(listed.value.projects).toHaveLength(10)
    expect(peak).toBeGreaterThan(1)
    expect(peak).toBeLessThanOrEqual(6)
  })
})

describe('SvnteaTracker read', () => {
  const ticketRoutes = (comments: number) => ({ ...base,
    '/repos/applications/Jamat/issues/42': () => json({ issue: issue(42, { assigneeId: 9, priority: 'critical' }), attachments: [] }),
    '/repos/applications/Jamat/issues/42/labels': () => json({ labels: labels('waiting/deploy', 'effort/implement') }),
    '/repos/applications/Jamat/issues/42/dependencies': () => json({ blockedBy: [
      { id: 145, number: 45, repo: 'applications/Jamat', title: 'Ticket 45', state: 'open' },
      { id: 146, number: 46, repo: 'applications/Jamat', title: 'Ticket 46', state: 'closed' },
      { id: 999, hidden: true },
    ], blocks: [], readiness: 'blocked' }),
    '/repos/applications/Jamat/issues/42/comments': () => json({ comments: Array.from({ length: comments }, (_, index) => ({
      id: index + 1, issueId: 142, authorId: index % 2 ? 7 : 9, aiIdentificationId: null, body: `Comment ${index + 1}`,
      createdAt: new Date(now - (comments - index) * 60_000).toISOString(), revision: 1, editedAt: null, aiInstance: null })) }),
  })
  const ref = { tracker: 'svntea-1', project: 'applications/Jamat', ticket: '42' }

  it('reads labels and open blockers for state, tolerating hidden blockers and naming other users by id', async () => {
    const read = await setup(ticketRoutes(0)).tracker.read([ref], 'state', signal)
    if (!read.ok) throw new Error(read.error.detail)
    expect(read.value).toHaveLength(1)
    expect(read.value[0]).toMatchObject({ ref, waiting: 'deploy', stage: 'implement', priority: 'critical',
      labels: ['waiting/deploy', 'effort/implement'], assignee: { id: '9', label: 'user #9' },
      blockedBy: [{ tracker: 'svntea-1', project: 'applications/Jamat', ticket: '45' }, { tracker: 'svntea-1', project: '', ticket: 'hidden-999' }] })
    expect(read.value[0]).not.toHaveProperty('body')
    expect(read.value[0]).not.toHaveProperty('comments')
    expect(read.value[0]).not.toHaveProperty('planPath')
  })

  it('extracts planPath from an issue work spec block without carrying the body on state reads', async () => {
    const withPlan = { ...ticketRoutes(0),
      '/repos/applications/Jamat/issues/42': () => json({
        issue: issue(42, { body: '<!-- jamat:work-spec -->\nplan: .aidocs/plans/plan-x.md#T1\n<!-- /jamat:work-spec -->' }),
        attachments: [],
      }) }
    const read = await setup(withPlan).tracker.read([ref], 'state', signal)
    if (!read.ok) throw new Error(read.error.detail)
    expect(read.value[0].planPath).toBe('.aidocs/plans/plan-x.md')
    expect(read.value[0]).not.toHaveProperty('body')
  })

  it('reads stage/* before effort/*, and an effort/* label alone as its stage (plan-coop-deep as plan-coop)', async () => {
    const stageOf = async (...names: string[]) => {
      const read = await setup({ ...ticketRoutes(0), '/repos/applications/Jamat/issues/42/labels': () => json({ labels: labels(...names) }) })
        .tracker.read([ref], 'state', signal)
      if (!read.ok) throw new Error(read.error.detail)
      return read.value[0].stage
    }
    expect(await stageOf('effort/plan-coop')).toBe('plan-coop')
    expect(await stageOf('effort/plan-coop-deep')).toBe('plan-coop')
    expect(await stageOf('effort/plan', 'stage/implement')).toBe('implement')
    expect(await stageOf('stage/plan')).toBe('plan')
    expect(await stageOf('stage/huge', 'effort/huge')).toBeNull()
    expect(await stageOf('type/bug')).toBeNull()
  })

  it('adds the body and the newest 5 comments, oldest first, for full', async () => {
    const read = await setup(ticketRoutes(7)).tracker.read([ref], 'full', signal)
    if (!read.ok) throw new Error(read.error.detail)
    expect(read.value[0].body).toBe('Body 42')
    expect(read.value[0].comments?.map((comment) => comment.body)).toEqual(['Comment 3', 'Comment 4', 'Comment 5', 'Comment 6', 'Comment 7'])
    expect(read.value[0].comments?.slice(0, 2).map((comment) => comment.author)).toEqual(['user #9', 'Test Person'])
  })

  it('addresses a path-named repository as one encoded segment', async () => {
    const repo = '/repos/applications/Mirabia%2FSrvMirabiaBackend/issues/5'
    const { tracker, calls } = setup({ ...base, [repo]: () => json({ issue: issue(5), attachments: [] }),
      [`${repo}/labels`]: () => json({ labels: [] }), [`${repo}/dependencies`]: () => json({ blockedBy: [], blocks: [], readiness: 'ready' }) })
    const pathRef = { tracker: 'svntea-1', project: 'applications/Mirabia/SrvMirabiaBackend', ticket: '5' }
    const read = await tracker.read([pathRef], 'state', signal)
    if (!read.ok) throw new Error(read.error.detail)
    expect(read.value[0]).toMatchObject({ ref: pathRef, displayRef: 'applications/Mirabia/SrvMirabiaBackend#5',
      url: 'https://tracker.test/applications/Mirabia/SrvMirabiaBackend/issues/5' })
    expect(calls.map((call) => call.path)).toContain(repo)
  })

  it('fails the read on a ref it cannot address or a ticket that is gone', async () => {
    const { tracker } = setup(ticketRoutes(0))
    expect(await tracker.read([{ tracker: 'svntea-1', project: '', ticket: 'hidden-999' }], 'state', signal))
      .toMatchObject({ ok: false, error: { kind: 'not-found' } })
    expect(await tracker.read([ref, { ...ref, ticket: '43' }], 'state', signal)).toMatchObject({ ok: false, error: { kind: 'not-found' } })
    expect(await tracker.read([], 'state', signal)).toEqual({ ok: true, value: [] })
  })
})

describe('SvnteaTrackerKind', () => {
  it('suggests itself when the default configuration file exists', async () => {
    expect(await setup(base).kind.detect()).toEqual({ label: 'SvnTea', fields: { configPath: SvnteaRest.defaultConfigPathConst } })
    expect(await setup(base, { files: {} }).kind.detect()).toBeNull()
  })

  it('falls back to the legacy configuration file that the svntea CLI still reads', async () => {
    const legacy = SvnteaRest.expand(SvnteaRest.legacyConfigPathConst, home)
    expect(await setup(base, { files: { [legacy]: '{}' } }).kind.detect())
      .toEqual({ label: 'SvnTea', fields: { configPath: SvnteaRest.legacyConfigPathConst } })
  })

  it('describes its rules, defaults and capabilities as data and validates its one field', () => {
    const { kind } = setup(base)
    expect(kind.rules).toEqual(['all', 'assignedToMe', 'createdByMe', 'hasLabel'])
    expect(kind.defaults).toMatchObject({ rule: { kind: 'all' }, writeTriage: true, assignOnStart: true })
    expect(kind.capabilities).toMatchObject({ priority: { high: ['critical', 'high'] }, waiting: true, dependencies: 'read',
      write: { stage: true, comment: true, assign: true, close: true } })
    expect(kind.validate({ configPath: '~/.svntea/config.json' })).toBeNull()
    expect(kind.validate({ configPath: ' ' })).not.toBeNull()
    expect(kind.validate({ configPath: 'x', token: 'y' })).not.toBeNull()
  })
})

describe('SvnteaTracker close', () => {
  const ref = { tracker: 'svntea-1', project: 'applications/Jamat', ticket: '42' }
  const path = '/repos/applications/Jamat/issues/42'

  it('reads the state, comments, then closes, and answers an already closed ticket without a second comment', async () => {
    let state = 'open'
    const writes: { method: string; path: string; body: unknown }[] = []
    const { tracker, calls } = setup({
      [path]: (init) => {
        if (init.method === 'PATCH') {
          writes.push({ method: 'PATCH', path, body: JSON.parse(String(init.body)) })
          state = 'closed'
          return json({ ok: true, unblocked: [] })
        }
        return json({ issue: issue(42, { state }), attachments: [] })
      },
      [`${path}/comments`]: (init) => {
        if (init.method !== 'POST') return json({ comments: [] })
        writes.push({ method: String(init.method), path: `${path}/comments`, body: JSON.parse(String(init.body)) })
        return json({ comment: { id: 5, body: 'x' } }, 201)
      },
    })
    expect(await tracker.close(ref, 'Fixed.\n\nClosed against r1234.', signal)).toEqual({ ok: true, value: { alreadyClosed: false } })
    expect(writes).toEqual([{ method: 'POST', path: `${path}/comments`, body: { body: 'Fixed.\n\nClosed against r1234.' } },
      { method: 'PATCH', path, body: { state: 'closed' } }])
    expect(calls.filter((call) => call.path === `${path}/comments`).at(-1)?.headers).toMatchObject({ 'Content-Type': 'application/json' })
    expect(await tracker.close(ref, 'Fixed.', signal)).toEqual({ ok: true, value: { alreadyClosed: true } })
    expect(writes).toHaveLength(2)
  })

  it('answers a failed write with its status and never the token, and refuses a ref of another tracker', async () => {
    const { tracker } = setup({
      [path]: () => json({ issue: issue(42), attachments: [] }),
      [`${path}/comments`]: (init) => init.method === 'POST' ? json({ error: `service unavailable ${token}` }, 503) : json({ comments: [] }),
    })
    const answer = await tracker.close(ref, 'Fixed.', signal)
    expect(answer).toMatchObject({ ok: false, error: { kind: 'other' } })
    expect(detailOf(answer)).toContain('POST /repos/applications/Jamat/issues/42/comments answered 503')
    expect(detailOf(answer)).not.toContain(token)
    expect(await tracker.close({ ...ref, tracker: 'other-1' }, 'Fixed.', signal)).toMatchObject({ ok: false, error: { kind: 'not-found' } })
  })

  it('does not post the closing comment again when a retry follows a failed close', async () => {
    const posted: string[] = []
    let patches = 0
    const { tracker } = setup({
      [path]: (init) => {
        if (init.method !== 'PATCH') return json({ issue: issue(42), attachments: [] })
        patches += 1
        return patches === 1 ? json({ error: 'busy' }, 503) : json({ ok: true, unblocked: [] })
      },
      [`${path}/comments`]: (init) => {
        if (init.method === 'POST') {
          posted.push((JSON.parse(String(init.body)) as { body: string }).body)
          return json({ comment: { id: 5, body: 'x' } }, 201)
        }
        return json({ comments: posted.map((body) => ({ authorId: 1, body, createdAt: '2026-12-05T10:00:00Z' })) })
      },
    })
    expect(await tracker.close(ref, 'Fixed.', signal)).toMatchObject({ ok: false })
    expect(await tracker.close(ref, 'Fixed.', signal)).toEqual({ ok: true, value: { alreadyClosed: false } })
    expect(posted).toEqual(['Fixed.'])
  })
})

describe('SvnteaTracker setStage and upsertMarkedComment', () => {
  const ref = { tracker: 'svntea-1', project: 'applications/Jamat', ticket: '42' }
  const repoLabelsPath = '/repos/applications/Jamat/labels'
  const issueLabelsPath = '/repos/applications/Jamat/issues/42/labels'
  const commentsPath = '/repos/applications/Jamat/issues/42/comments'
  type Label = { id: number; name: string; exclusive: boolean }

  function labelled(repoLabels: Label[], attachedAtStart: Label[]) {
    let attached = [...attachedAtStart]
    const ops: { method: string; path: string; body?: unknown }[] = []
    let nextId = 20
    const routes: Record<string, Route> = {
      [repoLabelsPath]: (init) => {
        if (init.method === 'POST') {
          const parsed = JSON.parse(String(init.body)) as { name: string; exclusive: boolean }
          ops.push({ method: 'POST', path: repoLabelsPath, body: parsed })
          const created = { id: nextId++, name: parsed.name, exclusive: parsed.exclusive }
          repoLabels.push(created)
          return json({ label: created }, 201)
        }
        return json({ labels: repoLabels })
      },
      [issueLabelsPath]: (init) => {
        if (init.method === 'POST') {
          const parsed = JSON.parse(String(init.body)) as { labelId: number }
          ops.push({ method: 'POST', path: issueLabelsPath, body: parsed })
          const found = repoLabels.find((entry) => entry.id === parsed.labelId)!
          attached = [...attached.filter((entry) => entry.id !== found.id), found]
          return json({ labels: attached })
        }
        return json({ labels: attached })
      },
    }
    for (let id = 1; id < 40; id++)
      routes[`${issueLabelsPath}?labelId=${id}`] = () => {
        ops.push({ method: 'DELETE', path: `${issueLabelsPath}?labelId=${id}` })
        attached = attached.filter((entry) => entry.id !== id)
        return json({ labels: attached })
      }
    return { ...setup(routes), ops, attached: () => attached.map((entry) => entry.name) }
  }

  it('creates a missing stage/plan-coop label exclusive, dropping effort/*, then switches to stage/implement', async () => {
    const { tracker, ops, attached } = labelled([{ id: 10, name: 'effort/plan', exclusive: false }], [{ id: 10, name: 'effort/plan', exclusive: false }])

    expect(await tracker.setStage(ref, 'plan-coop', signal)).toEqual({ ok: true, value: { label: 'stage/plan-coop' } })
    expect(ops).toEqual([
      { method: 'DELETE', path: `${issueLabelsPath}?labelId=10` },
      { method: 'POST', path: repoLabelsPath, body: { name: 'stage/plan-coop', color: '#6f42c1', exclusive: true } },
      { method: 'POST', path: issueLabelsPath, body: { labelId: 20 } },
    ])

    ops.length = 0
    expect(await tracker.setStage(ref, 'implement', signal)).toEqual({ ok: true, value: { label: 'stage/implement' } })
    expect(ops[0]).toEqual({ method: 'DELETE', path: `${issueLabelsPath}?labelId=20` })
    expect(ops[1]).toMatchObject({ method: 'POST', path: repoLabelsPath, body: { name: 'stage/implement', exclusive: true } })
    expect(ops[2]).toEqual({ method: 'POST', path: issueLabelsPath, body: { labelId: 21 } })
    expect(attached()).toEqual(['stage/implement'])
  })

  it('leaves only stage/implement on a ticket that carries effort/plan and stage/plan, and null removes both families', async () => {
    const repo = [{ id: 10, name: 'effort/plan', exclusive: true }, { id: 11, name: 'stage/plan', exclusive: true },
      { id: 12, name: 'stage/implement', exclusive: true }, { id: 13, name: 'type/bug', exclusive: true }]
    const { tracker, ops, attached } = labelled(repo, [repo[0], repo[1], repo[3]])

    expect(await tracker.setStage(ref, 'implement', signal)).toEqual({ ok: true, value: { label: 'stage/implement' } })
    expect(ops.filter((op) => op.method === 'POST' && op.path === repoLabelsPath)).toEqual([])
    expect(attached()).toEqual(['type/bug', 'stage/implement'])

    expect(await tracker.setStage(ref, null, signal)).toEqual({ ok: true, value: { label: '' } })
    expect(attached()).toEqual(['type/bug'])
  })

  it('refuses an unknown stage and a ref of another tracker before any call', async () => {
    const { tracker, ops } = labelled([], [])
    expect(detailOf(await tracker.setStage(ref, 'huge' as never, signal))).toBe('Unknown stage huge')
    expect(detailOf(await tracker.setStage({ ...ref, tracker: 'svntea-2' }, 'plan', signal))).toContain('is not a writable ticket')
    expect(ops).toEqual([])
  })

  it('posts a marked comment, skips an unchanged body, edits in place and retries once on a 409 revision conflict', async () => {
    const marker = '<!-- jamat-triage v1 -->'
    const comments: { id: number; authorId: number; body: string; createdAt: string; revision: number }[] = []
    let conflictsLeft = 0
    let patches = 0
    let posts = 0

    const { tracker } = setup({
      [commentsPath]: (init) => {
        if (init.method === 'POST') {
          posts += 1
          const parsed = JSON.parse(String(init.body)) as { body: string }
          const created = { id: 77, authorId: 7, body: parsed.body, createdAt: '2026-12-05T10:00:00Z', revision: 1 }
          comments.push(created)
          return json({ comment: created }, 201)
        }
        return json({ comments })
      },
      [`${commentsPath}/77`]: (init) => {
        patches += 1
        const parsed = JSON.parse(String(init.body)) as { body: string; expectedRevision: number }
        if (conflictsLeft > 0) {
          conflictsLeft -= 1
          comments[0]!.revision += 1
          return json({ error: 'revision conflict' }, 409)
        }
        if (parsed.expectedRevision !== comments[0]!.revision) return json({ error: 'stale revision' }, 409)
        comments[0]!.body = parsed.body
        comments[0]!.revision += 1
        return json({ comment: comments[0]! })
      },
    })

    const first = `Jamat triage\n${marker}\nGroup 1 of 1`
    expect(await tracker.upsertMarkedComment(ref, marker, first, signal)).toEqual({ ok: true, value: undefined })
    expect(posts).toBe(1)
    expect(patches).toBe(0)

    // Unchanged body skips writing completely.
    expect(await tracker.upsertMarkedComment(ref, marker, first, signal)).toEqual({ ok: true, value: undefined })
    expect(posts).toBe(1)
    expect(patches).toBe(0)

    // Changed body edits in place; one 409 conflict triggers one re-read and succeeds.
    conflictsLeft = 1
    const second = `Jamat triage\n${marker}\nGroup 1 of 1 updated`
    expect(await tracker.upsertMarkedComment(ref, marker, second, signal)).toEqual({ ok: true, value: undefined })
    expect(posts).toBe(1)
    expect(patches).toBe(2)
    expect(comments).toHaveLength(1)
    expect(comments[0]!.body).toBe(second)
    expect(comments[0]!.revision).toBe(3)
  })
})

describe('SvnteaTracker assign', () => {
  const ref = { tracker: 'svntea-1', project: 'applications/Jamat', ticket: '42' }
  const path = '/repos/applications/Jamat/issues/42'

  it('patches assigneeId with a numeric user id or null and refuses invalid refs or ids', async () => {
    const patches: unknown[] = []
    const { tracker } = setup({
      [path]: (init) => {
        patches.push(JSON.parse(String(init.body)))
        return json({ ok: true })
      },
    })
    expect(await tracker.assign(ref, '7', signal)).toEqual({ ok: true, value: undefined })
    expect(await tracker.assign(ref, null, signal)).toEqual({ ok: true, value: undefined })
    expect(patches).toEqual([{ assigneeId: 7 }, { assigneeId: null }])
    expect(await tracker.assign(ref, 'not-a-number', signal)).toMatchObject({ ok: false, error: { kind: 'other' } })
    expect(await tracker.assign({ ...ref, tracker: 'other-1' }, '7', signal)).toMatchObject({ ok: false, error: { kind: 'not-found' } })
  })

  it('lists open issues carrying effort/* or stage/* labels in labelUsage', async () => {
    const { tracker } = setup({
      '/repos/applications/Jamat/issues?state=open': () => json({
        issues: [
          issue(1, { labels: labels('effort/plan', 'type/bug') }),
          issue(2, { labels: labels('type/bug') }),
          issue(3, { labels: labels('effort/plan', 'stage/implement') }),
        ],
      }),
    })
    const result = await tracker.labelUsage({ key: 'applications/Jamat', name: 'applications/Jamat', url: 'https://tracker.test/applications/Jamat', locators: [] }, signal)
    expect(result).toEqual({
      ok: true,
      value: [
        { ref: { tracker: 'svntea-1', project: 'applications/Jamat', ticket: '1' }, displayRef: 'applications/Jamat#1', labels: ['effort/plan', 'type/bug'] },
        { ref: { tracker: 'svntea-1', project: 'applications/Jamat', ticket: '3' }, displayRef: 'applications/Jamat#3', labels: ['effort/plan', 'stage/implement'] },
      ],
    })
  })

  it('attaches stage/* before detaching effort/* in relabel, keeping effort/* intact on attach failure', async () => {
    const calls: string[] = []
    let repoLabels = [{ id: 1, name: 'effort/plan', exclusive: true }]
    let issueLabels = [{ id: 1, name: 'effort/plan', exclusive: true }, { id: 2, name: 'type/bug' }]
    let failAttach = false
    const kind = new SvnteaTrackerKind({
      fetch: async (url, init) => {
        const method = init?.method ?? 'GET'
        const path = url.replace('https://tracker.test/api/v1', '')
        calls.push(`${method} ${path}`)
        if (method === 'GET' && path === '/repos/o/a/issues/5/labels') return json({ labels: issueLabels })
        if (method === 'GET' && path === '/repos/o/a/labels') return json({ labels: repoLabels })
        if (method === 'POST' && path === '/repos/o/a/labels') {
          const body = JSON.parse(String(init?.body)) as { name: string; exclusive?: boolean }
          const created = { id: 10, name: body.name, exclusive: body.exclusive ?? false }
          repoLabels = [...repoLabels, created]
          return json({ label: created }, 201)
        }
        if (method === 'POST' && path === '/repos/o/a/issues/5/labels') {
          if (failAttach) return json({ error: 'network error' }, 503)
          const body = JSON.parse(String(init?.body)) as { labelId: number }
          const label = repoLabels.find((entry) => entry.id === body.labelId)!
          issueLabels = [...issueLabels, label]
          return json({ labels: issueLabels })
        }
        if (method === 'DELETE' && path.startsWith('/repos/o/a/issues/5/labels?labelId=')) {
          const id = Number(path.split('labelId=')[1])
          issueLabels = issueLabels.filter((entry) => entry.id !== id)
          return json({ labels: issueLabels })
        }
        return json({ error: `unexpected ${method} ${path}` }, 404)
      },
      readText: async () => JSON.stringify({ host: 'https://tracker.test', token }),
      home: () => home,
      now: () => 0,
      exists: async () => true,
    })
    const instance: TrackerInstance = { id: 'svntea-1', kind: 'svntea', label: 'SvnTea', fields: {}, rule: { kind: 'all' }, writeTriage: true, assignOnStart: false }
    const tracker = kind.open(instance)
    const ref = { tracker: 'svntea-1', project: 'o/a', ticket: '5' }

    failAttach = true
    const failed = await tracker.relabel(ref, { ref, displayRef: 'o/a#5', add: 'plan', remove: ['effort/plan'] }, signal)
    expect(failed).toMatchObject({ ok: false, error: { kind: 'other' } })
    expect(calls.some((line) => line.startsWith('DELETE'))).toBe(false)
    expect(issueLabels.map((entry) => entry.name)).toEqual(['effort/plan', 'type/bug'])

    failAttach = false
    calls.length = 0
    const succeeded = await tracker.relabel(ref, { ref, displayRef: 'o/a#5', add: 'plan', remove: ['effort/plan'] }, signal)
    expect(succeeded).toEqual({ ok: true, value: undefined })
    const postIdx = calls.indexOf('POST /repos/o/a/issues/5/labels')
    const delIdx = calls.indexOf('DELETE /repos/o/a/issues/5/labels?labelId=1')
    expect(postIdx).toBeGreaterThan(-1)
    expect(delIdx).toBeGreaterThan(postIdx)
    expect(issueLabels.map((entry) => entry.name)).toEqual(['type/bug', 'stage/plan'])
  })
})

describe('SvnteaTrackerKind refOf', () => {
  const other = SvnteaRest.expand('~/other.json', home)
  const files = { [configFile]: JSON.stringify({ host: 'https://tracker.test/', token }), [other]: JSON.stringify({ host: 'https://second.test', token }) }

  it('answers the ticket of an issue URL on the host its instance configuration names', async () => {
    const { kind } = setup({}, { files })
    const first: TrackerInstance = { id: 'svntea-1', kind: 'svntea', label: 'One', fields: {}, rule: { kind: 'all' }, writeTriage: true, assignOnStart: true }
    const second: TrackerInstance = { ...first, id: 'svntea-2', fields: { configPath: '~/other.json' } }
    expect(await kind.refOf('https://tracker.test/applications/Jamat/issues/114', [first, second]))
      .toEqual({ tracker: 'svntea-1', project: 'applications/Jamat', ticket: '114' })
    expect(await kind.refOf(' https://SECOND.test/applications/Jamat/issues/7/?tab=comments#c1 ', [first, second]))
      .toEqual({ tracker: 'svntea-2', project: 'applications/Jamat', ticket: '7' })
  })

  it('reads a path-named repository and answers its current name, keeping the URL name when the read fails', async () => {
    const path = '/repos/applications/Mirabia%2FSrvMirabiaBackend'
    const { kind, calls } = setup({ [path]: () => json({ owner: 'applications', slug: 'Mirabia/SrvMirabiaBackend', visibility: 'private' }) }, { files })
    const instance: TrackerInstance = { id: 'svntea-1', kind: 'svntea', label: 'One', fields: {}, rule: { kind: 'all' }, writeTriage: true, assignOnStart: true }
    expect(await kind.refOf('https://tracker.test/applications/Mirabia/SrvMirabiaBackend/issues/5', [instance]))
      .toEqual({ tracker: 'svntea-1', project: 'applications/Mirabia/SrvMirabiaBackend', ticket: '5' })
    expect(calls.map((call) => call.path)).toEqual([path])
    const renamed = setup({ '/repos/applications/SrvMirabiaBackend': () => json({ owner: 'applications', slug: 'Mirabia/SrvMirabiaBackend' }) }, { files })
    expect(await renamed.kind.refOf('https://tracker.test/applications/SrvMirabiaBackend/issues/5', [instance]))
      .toEqual({ tracker: 'svntea-1', project: 'applications/Mirabia/SrvMirabiaBackend', ticket: '5' })
    const failing = setup({ [path]: () => json({ error: 'boom' }, 500) }, { files })
    expect(await failing.kind.refOf('https://tracker.test/applications/Mirabia/SrvMirabiaBackend/issues/5', [instance]))
      .toEqual({ tracker: 'svntea-1', project: 'applications/Mirabia/SrvMirabiaBackend', ticket: '5' })
  })

  it('answers null for a pull request, another page, another host, another kind or a bad URL', async () => {
    const { kind } = setup({}, { files })
    const instance: TrackerInstance = { id: 'svntea-1', kind: 'svntea', label: 'One', fields: {}, rule: { kind: 'all' }, writeTriage: true, assignOnStart: true }
    for (const url of ['https://tracker.test/applications/Jamat/pulls/114', 'https://tracker.test/applications/Jamat/issues',
      'https://tracker.test/applications/Jamat/issues/0', 'https://elsewhere.test/applications/Jamat/issues/114', 'not a url',
      'https://tracker.test/applications/issues/114', 'https://tracker.test/applications//Jamat/issues/114'])
      expect(await kind.refOf(url, [instance])).toBeNull()
    expect(await kind.refOf('https://tracker.test/applications/Jamat/issues/114', [{ ...instance, id: 'gitlab-1', kind: 'gitlab' }])).toBeNull()
    expect(await kind.refOf('https://tracker.test/applications/Jamat/issues/114', [{ ...instance, fields: { configPath: '~/missing.json' } }])).toBeNull()
  })
})
