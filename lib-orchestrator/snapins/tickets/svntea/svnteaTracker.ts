import { access, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { z } from 'zod'

import { ConcernRules } from '../trackers/concernRules'
import { WorkSpecBlock } from '../workSpec'
import type { ConcernOption, ConcernRule, LabelUsage, RelabelStep, TicketRef, TicketStage, TicketTracker, TrackerCapabilities, TrackerInstance, TrackerKind,
  TrackerListing, TrackerProject, TrackerResult, TrackerTicket } from '../trackers/ticketTracker.types'
import { SvnteaRest, type SvnteaRestDeps } from './svnteaRest'

export interface SvnteaKindDeps extends SvnteaRestDeps { exists(path: string): Promise<boolean> }

const labelSchema = z.object({ id: z.number().int().positive(), name: z.string(), exclusive: z.boolean().optional() })
const labelsSchema = z.array(labelSchema)
const issueSchema = z.object({
  number: z.number().int().positive(), title: z.string(), body: z.string().nullish(), state: z.enum(['open', 'closed']),
  priority: z.string().nullish(), authorId: z.number().nullish(), assigneeId: z.number().nullish(),
  createdAt: z.string(), updatedAt: z.string(), labels: z.array(z.object({ name: z.string() })).optional(),
})
// A blocker in a repository the caller cannot see has an id only and counts as open.
const blockerSchema = z.union([
  z.object({ id: z.number(), hidden: z.literal(true) }),
  z.object({ id: z.number(), number: z.number().int().positive(), repo: z.string(), state: z.enum(['open', 'closed']) }),
])
const userSchema = z.object({ user: z.object({ id: z.number(), username: z.string(), name: z.string().nullish() }) })
const repoSchema = z.object({ owner: z.string().min(1), slug: z.string().min(1) })
const reposSchema = z.object({ repos: z.array(z.object({ owner: z.string(), slug: z.string(), fullName: z.string(), svnUrl: z.string().nullish() })) })
const issuesSchema = z.object({ issues: z.array(issueSchema) })
const planSchema = z.object({ plan: z.array(z.object({ number: z.number(), blockedBy: z.array(blockerSchema) })) })
const detailSchema = z.object({ issue: issueSchema })
const issueLabelsSchema = z.object({ labels: labelsSchema })
const createdLabelSchema = z.object({ label: labelSchema })
const dependenciesSchema = z.object({ blockedBy: z.array(blockerSchema) })
const commentsSchema = z.object({
  comments: z.array(z.object({
    id: z.number().int().positive().optional(),
    authorId: z.number().nullish(),
    body: z.string(),
    createdAt: z.string(),
    revision: z.number().int().positive().optional(),
  })),
})
const commentedSchema = z.object({ comment: z.object({ id: z.number() }) })
const updatedSchema = z.object({ ok: z.literal(true) })

type Issue = z.infer<typeof issueSchema>
type Blocker = z.infer<typeof blockerSchema>
type Repo = z.infer<typeof reposSchema>['repos'][number]
type Me = { id: string; label: string }

export class SvnteaTrackerKind implements TrackerKind {
  /** How long `refOf` waits for the repository's current name before it keeps the name of the URL. */
  static readonly refReadMsConst = 10_000
  readonly kind: string
  readonly title: string
  readonly capabilities: TrackerCapabilities
  readonly rules: ConcernOption[]
  readonly fields: TrackerKind['fields']
  readonly defaults: TrackerKind['defaults']
  private readonly deps: SvnteaKindDeps

  constructor(deps: SvnteaKindDeps) {
    this.kind = 'svntea'
    this.title = 'SvnTea'
    this.capabilities = {
      priority: { values: ['critical', 'high', 'normal', 'low'], high: ['critical', 'high'] },
      types: [{ value: 'bug', label: 'Bug', summary: true }, { value: 'improvement', label: 'Improve', summary: true }],
      waiting: true,
      dependencies: 'read',
      write: { stage: true, comment: true, assign: true, close: true },
    }
    this.rules = ['all', 'assignedToMe', 'createdByMe', 'hasLabel']
    this.fields = [{ id: 'configPath', label: 'Configuration file', kind: 'text', required: true,
      hint: 'the host and token file of the svntea CLI' }]
    this.defaults = { rule: { kind: 'all' }, writeTriage: true, assignOnStart: true, fields: { configPath: SvnteaRest.defaultConfigPathConst } }
    this.deps = deps
  }

  static nodeDeps(): SvnteaKindDeps {
    return {
      fetch: (url, init) => fetch(url, init),
      readText: (path) => readFile(path, 'utf8'),
      home: () => homedir(),
      now: () => Date.now(),
      exists: async (path) => {
        try {
          await access(path)
          return true
        } catch { return false }
      },
    }
  }

  validate(fields: Record<string, string>): string | null {
    if (Object.keys(fields).some((key) => key !== 'configPath')) return 'Only the configuration file can be set'
    return fields.configPath?.trim() ? null : 'The configuration file is required'
  }

  async detect(): Promise<{ label: string; fields: Record<string, string> } | null> {
    for (const path of [SvnteaRest.defaultConfigPathConst, SvnteaRest.legacyConfigPathConst])
      if (await this.deps.exists(SvnteaRest.expand(path, this.deps.home()))) return { label: this.title, fields: { configPath: path } }
    return null
  }

  /**
   * An issue page `<host>/<owner>/<repo>/issues/<N>` of the host an instance's configuration names; the repository
   * may be a path (`applications/Mirabia/SrvMirabiaBackend`). The project is the repository's current name when the
   * forge answers it, so an old name still opens; a failed read keeps the name of the URL.
   * A pull request, another page, another host or an unreadable configuration answers no ref.
   */
  async refOf(url: string, instances: readonly TrackerInstance[]): Promise<TicketRef | null> {
    let parsed: URL
    try { parsed = new URL(url.trim()) } catch { return null }
    const page = `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '')
    for (const instance of instances) {
      if (instance.kind !== this.kind) continue
      const config = await SvnteaRest.of(instance.fields.configPath, this.deps).config()
      if (!config.ok) continue
      let host: URL
      try { host = new URL(config.value.host) } catch { continue }
      const base = `${host.origin}${host.pathname}`.replace(/\/+$/, '')
      if (page.toLowerCase().slice(0, base.length + 1) !== `${base.toLowerCase()}/`) continue
      const match = /^([^/]+)\/(.+)\/issues\/([1-9]\d*)$/.exec(page.slice(base.length + 1))
      if (!match) continue
      const [owner, ...path] = [match[1], ...match[2].split('/')].map((part) => { try { return decodeURIComponent(part) } catch { return '' } })
      if (!owner || path.some((part) => part === '')) continue
      const parsed = `${owner}/${path.join('/')}`
      const repo = SvnteaTracker.repoPathOf(parsed)
      const current = repo === null ? null
        : await SvnteaRest.of(instance.fields.configPath, this.deps).get(repo, repoSchema, AbortSignal.timeout(SvnteaTrackerKind.refReadMsConst))
      return { tracker: instance.id, project: current?.ok ? `${current.value.owner}/${current.value.slug}` : parsed, ticket: match[3] }
    }
    return null
  }

  open(instance: TrackerInstance): TicketTracker {
    return new SvnteaTracker(instance.id, SvnteaRest.of(instance.fields.configPath, this.deps))
  }
}

export class SvnteaTracker implements TicketTracker {
  private static readonly stagesConst: readonly TicketStage[] = ['plan', 'plan-coop', 'implement']
  /** The label family written before stages (D7); read as the stage, removed by every stage write. */
  private static readonly effortStagesConst: Readonly<Record<string, TicketStage>> = {
    implement: 'implement', plan: 'plan', 'plan-coop': 'plan-coop', 'plan-coop-deep': 'plan-coop' }
  private static readonly stageColorConst = '#6f42c1'
  private static readonly commentsConst = 5
  private readonly id: string
  private readonly rest: SvnteaRest

  constructor(id: string, rest: SvnteaRest) {
    this.id = id
    this.rest = rest
  }

  async whoami(signal: AbortSignal): Promise<TrackerResult<Me>> {
    const answer = await this.rest.get('/user', userSchema, signal)
    if (!answer.ok) return answer
    const { user } = answer.value
    return { ok: true, value: { id: String(user.id), label: user.name || user.username } }
  }

  async list(request: { rule: ConcernRule; projects?: string[]; signal: AbortSignal }): Promise<TrackerResult<TrackerListing>> {
    const config = await this.rest.config()
    if (!config.ok) return config
    const me = await this.whoami(request.signal)
    if (!me.ok) return me
    const repos = await this.rest.get('/repos', reposSchema, request.signal)
    if (!repos.ok) return repos
    const wanted = repos.value.repos.filter((repo) => !request.projects || request.projects.includes(repo.fullName))
    const projects = await Promise.all(wanted.map((repo) => this.listRepo(config.value.host, repo, request.rule, me.value, request.signal)))
    return { ok: true, value: { projects } }
  }

  async read(refs: TicketRef[], depth: 'state' | 'full', signal: AbortSignal): Promise<TrackerResult<TrackerTicket[]>> {
    if (refs.length === 0) return { ok: true, value: [] }
    const config = await this.rest.config()
    if (!config.ok) return config
    const me = await this.whoami(signal)
    if (!me.ok) return me
    const read = await Promise.all(refs.map((ref) => this.readOne(config.value.host, ref, depth, me.value, signal)))
    const tickets: TrackerTicket[] = []
    for (const answer of read) {
      if (!answer.ok) return answer
      tickets.push(answer.value)
    }
    return { ok: true, value: tickets }
  }

  /**
   * Sets or clears the exclusive `stage/*` label on an issue (D7): detaches every other `stage/*` and
   * every `effort/*` label, creates a missing `stage/<stage>` label as exclusive, attaches it and
   * confirms presence on the response's label list.
   */
  async setStage(ref: TicketRef, stage: TicketStage | null, signal: AbortSignal): Promise<TrackerResult<{ label: string }>> {
    const paths = this.pathsOf(ref)
    if (paths === null) return { ok: false, error: { kind: 'not-found', detail: `${ref.project}#${ref.ticket} is not a writable ticket` } }
    if (stage !== null && !SvnteaTracker.stagesConst.includes(stage))
      return { ok: false, error: { kind: 'other', detail: `Unknown stage ${String(stage)}` } }
    const attached = await this.rest.get(`${paths.issue}/labels`, issueLabelsSchema, signal)
    if (!attached.ok) return attached
    const targetName = stage === null ? null : `stage/${stage}`
    const toRemove = attached.value.labels.filter((entry) => (entry.name.startsWith('stage/') || entry.name.startsWith('effort/')) && entry.name !== targetName)
    for (const stale of toRemove) {
      const removed = await this.rest.delete(`${paths.issue}/labels?labelId=${stale.id}`, issueLabelsSchema, signal)
      if (!removed.ok) return removed
    }
    if (targetName === null) return { ok: true, value: { label: '' } }
    if (attached.value.labels.some((entry) => entry.name === targetName)) return { ok: true, value: { label: targetName } }

    const ensured = await this.ensureStageLabel(paths.repo, targetName, signal)
    if (!ensured.ok) return ensured
    const added = await this.rest.send('POST', `${paths.issue}/labels`, { labelId: ensured.value.id }, issueLabelsSchema, signal)
    if (!added.ok) return added
    if (!added.value.labels.some((entry) => entry.name === targetName))
      return { ok: false, error: { kind: 'other', detail: `${ref.project}#${ref.ticket} labels do not show ${targetName}` } }
    return { ok: true, value: { label: targetName } }
  }

  /** Open issues of `project` that carry any `stage/*` or `effort/*` label. */
  async labelUsage(project: TrackerProject, signal: AbortSignal): Promise<TrackerResult<LabelUsage[]>> {
    const repo = SvnteaTracker.repoPathOf(project.key)
    if (repo === null) return { ok: false, error: { kind: 'not-found', detail: `${project.key} is not a readable project` } }
    const issues = await this.rest.get(`${repo}/issues?state=open`, issuesSchema, signal)
    if (!issues.ok) return issues
    const usages: LabelUsage[] = []
    for (const issue of issues.value.issues) {
      const labels = (issue.labels ?? []).map((label) => label.name)
      if (!labels.some((name) => name.startsWith('effort/') || name.startsWith('stage/'))) continue
      usages.push({
        ref: { tracker: this.id, project: project.key, ticket: String(issue.number) },
        displayRef: `${project.key}#${issue.number}`,
        labels,
      })
    }
    return { ok: true, value: usages }
  }

  /**
   * Applies one migration relabel step: ensures and attaches `stage/<add>` first (confirming it in
   * the response), and only then detaches the `remove` labels. This order guarantees that a partial
   * network failure leaves `effort/*` attached so a rerun retries cleanly.
   */
  async relabel(ref: TicketRef, plan: RelabelStep, signal: AbortSignal): Promise<TrackerResult<void>> {
    const paths = this.pathsOf(ref)
    if (paths === null) return { ok: false, error: { kind: 'not-found', detail: `${ref.project}#${ref.ticket} is not a writable ticket` } }
    if (plan.add !== null && !SvnteaTracker.stagesConst.includes(plan.add))
      return { ok: false, error: { kind: 'other', detail: `Unknown stage ${String(plan.add)}` } }
    const attached = await this.rest.get(`${paths.issue}/labels`, issueLabelsSchema, signal)
    if (!attached.ok) return attached
    let current = attached.value.labels
    if (plan.add !== null) {
      const targetName = `stage/${plan.add}`
      if (!current.some((entry) => entry.name === targetName)) {
        const ensured = await this.ensureStageLabel(paths.repo, targetName, signal)
        if (!ensured.ok) return ensured
        const added = await this.rest.send('POST', `${paths.issue}/labels`, { labelId: ensured.value.id }, issueLabelsSchema, signal)
        if (!added.ok) return added
        if (!added.value.labels.some((entry) => entry.name === targetName))
          return { ok: false, error: { kind: 'other', detail: `${ref.project}#${ref.ticket} labels do not show ${targetName}` } }
        current = added.value.labels
      }
    }
    const toRemove = new Set(plan.remove)
    for (const stale of current.filter((entry) => toRemove.has(entry.name))) {
      const removed = await this.rest.delete(`${paths.issue}/labels?labelId=${stale.id}`, issueLabelsSchema, signal)
      if (!removed.ok) return removed
    }
    return { ok: true, value: undefined }
  }

  private async ensureStageLabel(repoPath: string, targetName: string, signal: AbortSignal): Promise<TrackerResult<{ id: number; name: string }>> {
    const repoLabels = await this.rest.get(`${repoPath}/labels`, issueLabelsSchema, signal)
    if (!repoLabels.ok) return repoLabels
    let target = repoLabels.value.labels.find((entry) => entry.name === targetName)
    if (!target) {
      const created = await this.rest.send('POST', `${repoPath}/labels`,
        { name: targetName, color: SvnteaTracker.stageColorConst, exclusive: true }, createdLabelSchema, signal)
      if (created.ok) target = created.value.label
      else {
        // Another concurrent write may have created the label first; re-read once before failing.
        const retry = await this.rest.get(`${repoPath}/labels`, issueLabelsSchema, signal)
        if (!retry.ok) return created
        target = retry.value.labels.find((entry) => entry.name === targetName)
        if (!target) return created
      }
    }
    return { ok: true, value: target }
  }

  /**
   * Edits an existing comment containing `marker` in place using `expectedRevision` (re-reading and
   * retrying once on 409 conflict), skips an unchanged body, or posts a new comment.
   */
  async upsertMarkedComment(ref: TicketRef, marker: string, body: string, signal: AbortSignal): Promise<TrackerResult<void>> {
    const base = this.issuePath(ref)
    if (base === null) return { ok: false, error: { kind: 'not-found', detail: `${ref.project}#${ref.ticket} is not a writable ticket` } }
    const trimmed = body.trim()
    for (let attempt = 0; attempt < 2; attempt++) {
      const list = await this.rest.get(`${base}/comments`, commentsSchema, signal)
      if (!list.ok) return list
      const existing = [...list.value.comments].reverse().find((comment) => comment.body.includes(marker))
      if (!existing) {
        const posted = await this.rest.send('POST', `${base}/comments`, { body: trimmed }, commentedSchema, signal)
        return posted.ok ? { ok: true, value: undefined } : posted
      }
      if (existing.body.trim() === trimmed) return { ok: true, value: undefined }
      if (existing.id === undefined)
        return { ok: false, error: { kind: 'other', detail: `Marked comment on ${ref.project}#${ref.ticket} has no id` } }
      const edited = await this.rest.send('PATCH', `${base}/comments/${existing.id}`,
        { body: trimmed, expectedRevision: existing.revision ?? 1 }, commentedSchema, signal)
      if (edited.ok) return { ok: true, value: undefined }
      if (edited.error.kind === 'conflict' && attempt === 0) continue
      return edited
    }
    return { ok: false, error: { kind: 'conflict', detail: `Comment edit on ${ref.project}#${ref.ticket} conflicted` } }
  }

  /** Assigns the issue to `userId` (positive integer string), or clears the assignee when null. */
  async assign(ref: TicketRef, userId: string | null, signal: AbortSignal): Promise<TrackerResult<void>> {
    const base = this.issuePath(ref)
    if (base === null) return { ok: false, error: { kind: 'not-found', detail: `${ref.project}#${ref.ticket} is not a writable ticket` } }
    let assigneeId: number | null
    if (userId === null) assigneeId = null
    else if (/^[1-9]\d*$/.test(userId)) assigneeId = Number(userId)
    else return { ok: false, error: { kind: 'other', detail: `Invalid assignee id ${userId}` } }
    const patched = await this.rest.send('PATCH', base, { assigneeId }, updatedSchema, signal)
    return patched.ok ? { ok: true, value: undefined } : patched
  }

  /**
   * Reads the state first: an issue the API already reports closed gets no comment, because closing
   * a closed issue answers the same as closing an open one and a retry would post the comment twice.
   */
  async close(ref: TicketRef, comment: string, signal: AbortSignal): Promise<TrackerResult<{ alreadyClosed: boolean }>> {
    const base = this.issuePath(ref)
    if (base === null) return { ok: false, error: { kind: 'not-found', detail: `${ref.project}#${ref.ticket} is not a closable ticket` } }
    const detail = await this.rest.get(base, detailSchema, signal)
    if (!detail.ok) return detail
    if (detail.value.issue.state === 'closed') return { ok: true, value: { alreadyClosed: true } }
    // A retry after a failed close finds its own comment already posted and does not post it twice.
    const comments = await this.rest.get(`${base}/comments`, commentsSchema, signal)
    if (!comments.ok) return comments
    if (comments.value.comments.at(-1)?.body !== comment) {
      const commented = await this.rest.send('POST', `${base}/comments`, { body: comment }, commentedSchema, signal)
      if (!commented.ok) return commented
    }
    const closed = await this.rest.send('PATCH', base, { state: 'closed' }, updatedSchema, signal)
    return closed.ok ? { ok: true, value: { alreadyClosed: false } } : closed
  }

  /** `owner/repo` or `owner/a/b`: the repository name after the owner is one encoded path segment. */
  static repoPathOf(projectKey: string): string | null {
    const [owner, ...path] = projectKey.split('/')
    if (!owner || !path.length || path.some((part) => part === '')) return null
    return `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(path.join('/'))}`
  }

  /** The REST paths of a repo and issue this tracker issued the ref for, or null. */
  private pathsOf(ref: TicketRef): { repo: string; issue: string } | null {
    const repo = SvnteaTracker.repoPathOf(ref.project)
    if (ref.tracker !== this.id || repo === null || !/^[1-9]\d*$/.test(ref.ticket)) return null
    return { repo, issue: `${repo}/issues/${ref.ticket}` }
  }

  private issuePath(ref: TicketRef): string | null {
    return this.pathsOf(ref)?.issue ?? null
  }

  private async listRepo(host: string, repo: Repo, rule: ConcernRule, me: Me, signal: AbortSignal): Promise<TrackerListing['projects'][number]> {
    const project: TrackerProject = { key: repo.fullName, name: repo.fullName, url: `${host}/${repo.fullName}`,
      locators: repo.svnUrl ? [{ kind: 'svn', url: repo.svnUrl }] : [] }
    const base = `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.slug)}/issues`
    const issues = await this.rest.get(`${base}?state=open`, issuesSchema, signal)
    if (!issues.ok) return { project, totalOpen: 0, tickets: [], error: issues.error }
    // Without a plan (413 above 2000 open issues, or any failure) the tickets still list, without blockers.
    const plan = await this.rest.get(`${base}/plan?state=open`, planSchema, signal)
    const blockers = new Map(plan.ok ? plan.value.plan.map((entry) => [entry.number, entry.blockedBy]) : [])
    const tickets = issues.value.issues.map((issue) =>
      this.ticketOf(host, repo.fullName, issue, (issue.labels ?? []).map((label) => label.name), blockers.get(issue.number) ?? [], me))
    return { project, totalOpen: tickets.length, tickets: tickets.filter((ticket) => ConcernRules.matches(ticket, rule, me)) }
  }

  private async readOne(host: string, ref: TicketRef, depth: 'state' | 'full', me: Me, signal: AbortSignal): Promise<TrackerResult<TrackerTicket>> {
    const base = this.issuePath(ref)
    if (base === null) return { ok: false, error: { kind: 'not-found', detail: `${ref.project}#${ref.ticket} is not a readable ticket` } }
    const [detail, labels, dependencies, comments] = await Promise.all([
      this.rest.get(base, detailSchema, signal),
      this.rest.get(`${base}/labels`, issueLabelsSchema, signal),
      this.rest.get(`${base}/dependencies`, dependenciesSchema, signal),
      depth === 'full' ? this.rest.get(`${base}/comments`, commentsSchema, signal) : null,
    ])
    if (!detail.ok) return detail
    if (!labels.ok) return labels
    if (!dependencies.ok) return dependencies
    if (comments !== null && !comments.ok) return comments
    const ticket = this.ticketOf(host, ref.project, detail.value.issue, labels.value.labels.map((label) => label.name), dependencies.value.blockedBy, me)
    switch (depth) {
      case 'state': return { ok: true, value: ticket }
      case 'full': return { ok: true, value: { ...ticket, body: detail.value.issue.body ?? '',
        comments: (comments?.ok ? comments.value.comments : []).slice(-SvnteaTracker.commentsConst).map((comment) => ({
          author: SvnteaTracker.userLabel(comment.authorId ?? null, me), at: SvnteaTracker.time(comment.createdAt), body: comment.body })) } }
      default: throw new Error(`Unknown read depth ${String(depth satisfies never)}`)
    }
  }

  private ticketOf(host: string, fullName: string, issue: Issue, labels: string[], blockers: Blocker[], me: Me): TrackerTicket {
    const named = (prefix: string): string | null => labels.find((label) => label.startsWith(prefix))?.slice(prefix.length) ?? null
    const staged = SvnteaTracker.stagesConst.find((entry) => entry === named('stage/'))
    const effort = named('effort/')
    const planPath = issue.body ? WorkSpecBlock.parse(issue.body).spec.plan?.path : undefined
    return {
      ref: { tracker: this.id, project: fullName, ticket: String(issue.number) },
      displayRef: `${fullName}#${issue.number}`,
      url: `${host}/${fullName}/issues/${issue.number}`,
      number: issue.number,
      title: issue.title,
      state: issue.state,
      priority: issue.priority ?? null,
      type: named('type/'),
      labels,
      waiting: named('waiting/'),
      stage: staged ?? (effort !== null && Object.hasOwn(SvnteaTracker.effortStagesConst, effort) ? SvnteaTracker.effortStagesConst[effort]! : null),
      blockedBy: blockers.filter((blocker) => 'hidden' in blocker || blocker.state === 'open').map((blocker) => 'hidden' in blocker
        ? { tracker: this.id, project: '', ticket: `hidden-${blocker.id}` }
        : { tracker: this.id, project: blocker.repo, ticket: String(blocker.number) }),
      assignee: issue.assigneeId == null ? null : { id: String(issue.assigneeId), label: SvnteaTracker.userLabel(issue.assigneeId, me) },
      authorId: issue.authorId == null ? null : String(issue.authorId),
      createdAt: SvnteaTracker.time(issue.createdAt),
      updatedAt: SvnteaTracker.time(issue.updatedAt),
      ...(planPath === undefined ? {} : { planPath }),
    }
  }

  private static userLabel(id: number | null, me: Me): string {
    if (id === null) return 'unknown'
    return String(id) === me.id ? me.label : `user #${id}`
  }

  private static time(value: string): number {
    const parsed = Date.parse(value)
    return Number.isFinite(parsed) ? parsed : 0
  }
}
