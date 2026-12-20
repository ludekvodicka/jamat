import { randomUUID } from 'node:crypto'
import { access, realpath, stat } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

import { PathCompare } from '../../shared/pathCompare'
import { ProductGroup } from '../../shared/productGroup'
import type { SessionAgentId, SessionSourceKind } from '../../sessionManager/sessionManagerApi.types'
import type { CommitAction } from '../../versioning/commitActions'
import type { SnapinKindValues } from '../snapinsApi.types'
import { AttemptItemsRules } from '../shared/attemptItems'
import type { AttemptRecord, LaunchSpec, SnapinContext, SnapinDefinition, SnapinItem, SnapinPressAnswer, SnapinPressRequest } from '../shared/snapinContract'
import { WorktreeEnding } from '../shared/worktreeEnding'
import { CatalogOwner } from './catalogOwner'
import { PlanSources, type PlanSource, type PlanSourceTicket } from './planSources'
import type { PlansSettings } from './plansSettings'
import { AfterCommitAction } from '../shared/afterCommitAction'

export interface SourceTicketInput { ref: string; items: string[] }
export interface ResolvedPlanTicket { tracker: string; project: string; ticket: string }
export type PlanTicketResolution = { ok: true; ticket: ResolvedPlanTicket } | { ok: false; detail: string }

/** An explicit open of a plan or task file (\`plans.open\`). */
export interface SourceOpenRequest {
  kind: SessionSourceKind
  path: string
  owner?: string
  items?: string[]
  label?: string
  number?: string
  title: string
  isolation?: 'wt' | 'wc'
  caller?: string
  parentSessionId?: string
  agent?: SessionAgentId
  model?: string
  effort?: string
  tickets?: SourceTicketInput[]
}
export interface SourceOpened { sessionId: string; title: string; worktree: string | null; kind: SessionSourceKind; path: string; items: string[] }
export type SourceOpenResult = { ok: true; value: SourceOpened } | ({ ok: false; code: string; detail: string } & Record<string, unknown>)
export interface PlansSnapinDeps {
  directory: string
  settings: { read(): PlansSettings }
  report(message: string): void
  resolveTicket?(ref: string): Promise<PlanTicketResolution>
  closeTicketAction?(attemptId: string, ticket: ResolvedPlanTicket, items: readonly string[], title: string): CommitAction
}

/**
 * Kind `plans`: plan and task files a person or an agent opens in their own sessions. It owns no tab and no menu
 * entry; the sessions tree shows its sessions in the Tickets & Plans section. Jamat reads no plan: the opener names
 * the owner directory, the item ids and the number, and the session reports which items it delivered.
 */
export class PlansSnapin implements SnapinDefinition {
  readonly kind: string
  readonly title: string
  readonly colour: SnapinDefinition['colour']
  readonly menuOrder: number
  readonly inMenu: false
  readonly settings: SnapinDefinition['settings']
  private readonly deps: PlansSnapinDeps | undefined
  private readonly store: PlanSources | undefined
  private readonly openings: Map<string, Promise<unknown>>

  constructor(deps?: PlansSnapinDeps) {
    this.kind = 'plans'
    this.title = 'Plans and tasks'
    this.colour = 'teal'
    this.menuOrder = 15
    this.inMenu = false
    this.settings = { fields: async () => [], validate: (values) => Object.keys(values).length ? 'Plans and tasks have no snap-in fields' : null }
    this.deps = deps
    this.store = deps && new PlanSources(join(deps.directory, 'plans'), { report: deps.report })
    this.openings = new Map()
  }

  async open(request: SourceOpenRequest, ctx: SnapinContext): Promise<SourceOpenResult> {
    if (!this.store || !this.deps) return { ok: false, code: 'unavailable', detail: 'The plans source is unavailable' }
    const file = await PlansSnapin.realFile(request.path)
    if (file === null) return { ok: false, code: 'not-a-file', detail: `${request.path} is no file` }
    return this.serial(PathCompare.comparable(file), async () => {
      const catalog = await ctx.projects.projects()
      if (!CatalogOwner.of(catalog, file)) return { ok: false, code: 'outside-catalog', detail: `${file} lies in no catalog project` }
      const ownerPath = request.owner === undefined ? dirname(file) : await realpath(request.owner).catch(() => request.owner!)
      const owner = CatalogOwner.of(catalog, ownerPath)
      if (!owner) return { ok: false, code: 'no-catalog-project', detail: `No catalog project holds ${ownerPath}` }
      const ownerDirectory = PlansSnapin.ownerDirectoryOf(request.owner === undefined ? null : ownerPath, dirname(file), owner.projectPath)
      if (!await PlansSnapin.versioned(ctx, ownerDirectory, owner.projectPath))
        return { ok: false, code: 'no-vcs', detail: `${basename(ownerDirectory)} has no SVN or Git working copy` }
      const items = request.items ?? (request.kind === 'task' ? ['done'] : [])
      const problem = AttemptItemsRules.problemOf(items)
      if (problem !== null) return { ok: false, code: 'invalid-items', detail: problem }
      const holder = items.length ? ctx.itemHolder?.(file, items) ?? null : null
      if (holder) return { ok: false, code: 'overlap', detail: `${holder.title} holds ${holder.ids.join(', ')} of ${file}`,
        ...(holder.sessionId === null ? {} : { sessionId: holder.sessionId }) }
      const twin = request.number === undefined ? null : ctx.numberHolder?.(file, request.number) ?? null
      if (twin) return { ok: false, code: 'duplicate', detail: `${twin.title} already works ${request.number}`,
        ...(twin.sessionId === null ? {} : { sessionId: twin.sessionId }) }
      const isolation = request.isolation ?? this.deps!.settings.read().defaults[request.kind].isolation
      if (request.caller !== undefined && isolation !== 'wc')
        return { ok: false, code: 'invalid-request', detail: 'A caller is excluded only from a WC start' }
      const tickets = await this.ticketsOf(request.tickets ?? [], items)
      if (!tickets.ok) return { ok: false, code: 'invalid-ticket', detail: tickets.detail }
      const sameOwner = PathCompare.comparable(ownerDirectory) === PathCompare.comparable(owner.projectPath)
      const parentSessionId = request.parentSessionId ?? request.caller
      const source: PlanSource = { key: randomUUID(), kind: request.kind, path: file,
        target: { categoryId: owner.categoryId, projectPath: owner.projectPath },
        ...(sameOwner ? {} : { ownerDirectory }), items, label: request.label ?? null,
        number: request.number ?? null, title: request.title, isolation, caller: request.caller ?? null,
        ...(parentSessionId === undefined ? {} : { parentSessionId }), agent: request.agent ?? null,
        model: request.model ?? null, effort: request.effort ?? null, tickets: tickets.value, createdAt: ctx.now() }
      const now = ctx.now()
      if (!await this.store!.update((doc) => ({ ...doc, sources: [...doc.sources.filter((entry) => now - entry.createdAt < PlanSources.keepMsConst), source] })))
        return { ok: false, code: 'unavailable', detail: 'The plan and task sources could not be saved' }
      const started = await ctx.startNow(source.key)
      if (!started.ok) return { ok: false, code: 'not-started', detail: started.detail }
      if (started.sessionId === null) return { ok: false, code: 'starting', detail: `The session of ${file} is being created; list the sessions to get it` }
      const session = ctx.sessions.snapshot().sessions.find((entry) => entry.sessionId === started.sessionId)
      return { ok: true, value: { sessionId: started.sessionId, title: session?.title ?? source.title,
        worktree: session?.worktree?.worktreePath ?? null, kind: source.kind, path: file, items } }
    })
  }

  async list(_ctx: SnapinContext, _values: SnapinKindValues): ReturnType<SnapinDefinition['list']> {
    if (!this.store) return { ok: false, detail: 'The plans source is unavailable' }
    const read = await this.store.read()
    if (!read.ok) return { ok: false, detail: read.latched }
    return { ok: true, items: read.document.sources.map((source): SnapinItem => ({ key: source.key, title: source.title,
      group: basename(source.target.projectPath), mode: source.isolation, projectDirectory: PlanSources.directoryOf(source),
      selectable: true, actions: [], payload: { kind: source.kind, path: source.path },
      ...(source.caller === null ? {} : { excludeSession: source.caller }) })) }
  }

  async launchSpec(ctx: SnapinContext, _values: SnapinKindValues, item: SnapinItem, attemptId: string): Promise<LaunchSpec | { hold: string }> {
    if (!this.store || !this.deps) return { hold: 'The plans source is unavailable' }
    const read = await this.store.read()
    const source = read.ok ? read.document.sources.find((entry) => entry.key === item.key) : undefined
    if (!source) return { hold: 'This plan or task open no longer exists' }
    const settings = this.deps.settings.read()
    const defaults = settings.defaults[source.kind]
    const agent = source.agent === null ? { agentId: defaults.agent, ...defaults.model === undefined ? {} : { model: defaults.model },
      ...defaults.effort === undefined ? {} : { effort: defaults.effort } }
      : { agentId: source.agent, ...source.model === null ? {} : { model: source.model }, ...source.effort === null ? {} : { effort: source.effort } }
    const ownerDirectory = PlanSources.directoryOf(source)
    const sameOwner = PathCompare.comparable(ownerDirectory) === PathCompare.comparable(source.target.projectPath)
    const parentId = source.parentSessionId ?? source.caller
    const parent = parentId !== null && parentId !== undefined
      && ctx.sessions.snapshot().sessions.some((entry) => entry.sessionId === parentId && entry.script === undefined)
      ? { sessionId: parentId, kind: source.isolation === 'wt' ? 'worktree' as const : 'worker' as const }
      : undefined
    return { directory: { mode: 'project', categoryId: source.target.categoryId, projectPath: source.target.projectPath,
        ...(sameOwner ? {} : { cwd: ownerDirectory }) },
      title: source.title, number: source.number ?? PlansSnapin.numberOf(attemptId),
      ...(source.isolation === 'wt' ? { worktreeSlug: attemptId.slice(0, 8) } : {}),
      promptTemplate: settings.prompts[source.kind], task: { agent },
      session: { source: { kind: source.kind, path: source.path, label: source.label, caller: source.caller },
        ...(parent === undefined ? {} : { parent }) },
      ...(source.items.length ? { items: { path: source.path, set: [...source.items] } } : {}),
      finishActions: [
        AfterCommitAction.seedOf(attemptId, source.kind),
        ...(this.deps.closeTicketAction
          ? source.tickets.map((ticket) => this.deps!.closeTicketAction!(attemptId,
            { tracker: ticket.tracker, project: ticket.project, ticket: ticket.ticket }, ticket.items, source.title))
          : []),
      ],
      work: { kind: source.kind, path: source.path, items: [...source.items], label: source.label, owner: ownerDirectory,
        caller: source.caller } }
  }

  private async ticketsOf(requested: readonly SourceTicketInput[], items: readonly string[])
    : Promise<{ ok: true; value: PlanSourceTicket[] } | { ok: false; detail: string }> {
    if (requested.length === 0) return { ok: true, value: [] }
    if (!this.deps?.resolveTicket) return { ok: false, detail: 'Ticket resolution is unavailable' }
    const seenRefs = new Set<string>()
    const seenResolved = new Set<string>()
    const resolved: PlanSourceTicket[] = []
    for (const entry of requested) {
      const key = entry.ref.trim().toLowerCase()
      if (!key) return { ok: false, detail: 'ticket reference cannot be empty' }
      if (seenRefs.has(key)) return { ok: false, detail: `ticket ${entry.ref} is named twice` }
      seenRefs.add(key)
      if (entry.items.length === 0) return { ok: false, detail: `${entry.ref} must name at least one item` }
      const problem = AttemptItemsRules.problemOf(entry.items)
      if (problem !== null) return { ok: false, detail: `${entry.ref}: ${problem}` }
      const outside = entry.items.filter((id) => !items.includes(id))
      if (outside.length > 0) return { ok: false, detail: `${entry.ref}: ${outside.join(', ')} are not items of this open` }
      const answer = await this.deps.resolveTicket(entry.ref.trim())
      if (!answer.ok) return { ok: false, detail: answer.detail }
      const resolvedKey = `${answer.ticket.tracker}:${answer.ticket.project.toLowerCase()}#${answer.ticket.ticket}`
      if (seenResolved.has(resolvedKey)) return { ok: false, detail: `ticket ${entry.ref} is named twice` }
      seenResolved.add(resolvedKey)
      resolved.push({
        ref: `${answer.ticket.project}#${answer.ticket.ticket}`,
        tracker: answer.ticket.tracker,
        project: answer.ticket.project,
        ticket: answer.ticket.ticket,
        items: [...entry.items],
      })
    }
    return { ok: true, value: resolved }
  }

  async sourceOf(itemKey: string): Promise<PlanSource | null> {
    if (!this.store) return null
    const read = await this.store.read()
    return read.ok ? read.document.sources.find((entry) => entry.key === itemKey) ?? null : null
  }

  /** Done means committed: WT a \`committed\` worktree result tagged with the attempt, WC the worker's outcome. */
  async evidence(ctx: SnapinContext, attempt: AttemptRecord): ReturnType<SnapinDefinition['evidence']> {
    if (attempt.mode === 'wc')
      return attempt.outcome?.kind === 'closed' || attempt.outcome?.kind === 'published' ? { published: true, detail: attempt.outcome.detail } : { published: false }
    const session = ctx.sessions.snapshot().sessions.find((row) => row.sessionId === attempt.sessionId || row.callerOperationId === attempt.attemptId)
    if (WorktreeEnding.of(session) === 'open') return { published: false }
    const results = await ctx.sessions.worktreeResults({ tag: attempt.attemptId })
    if (!results.ok) return { published: false }
    const own = results.value.results.filter((row) => row.tag === attempt.attemptId)
    if (own.some((row) => row.result === 'committed')) return { published: true, detail: 'Worktree landed' }
    if (own.some((row) => row.result === 'discarded' || row.result === 'nothing' || row.result === 'never-started')) return { discarded: true }
    const ended = [...own].reverse().find((row) => row.result === 'partial' || row.result === 'not-committed' || row.result === 'failed')
    if (ended) return { ended: ended.result }
    return { published: false }
  }

  solveAllOrder(items: SnapinItem[]): SnapinItem[] { return [...items] }

  async press(_ctx: SnapinContext, _values: SnapinKindValues, request: SnapinPressRequest): Promise<SnapinPressAnswer> {
    return { kind: 'refused', code: 'unknown-action', detail: `Unknown action ${request.actionId}` }
  }

  /** A session number of digits for an open that named none, as the other sources make one. */
  static numberOf(attemptId: string): string { return `s${parseInt(attemptId.replace(/-/g, '').slice(0, 5), 16) % 1_000_000}` }

  private serial<T>(key: string, work: () => Promise<T>): Promise<T> {
    const next = (this.openings.get(key) ?? Promise.resolve()).catch(() => undefined).then(work)
    this.openings.set(key, next)
    void next.finally(() => { if (this.openings.get(key) === next) this.openings.delete(key) }).catch(() => undefined)
    return next
  }

  private static async realFile(path: string): Promise<string | null> {
    try {
      const real = await realpath(path)
      return (await stat(real)).isFile() ? real : null
    } catch { return null }
  }

  private static ownerDirectoryOf(explicitOwner: string | null, fileDirectory: string, projectPath: string): string {
    if (explicitOwner !== null) return explicitOwner
    const scope = ProductGroup.scopeOf(fileDirectory)
    if (scope.ok && scope.ownerDir !== null && PathCompare.isInside(projectPath, scope.ownerDir)) return scope.ownerDir
    return projectPath
  }

  private static async versioned(ctx: SnapinContext, ownerDirectory: string, projectPath: string): Promise<boolean> {
    const url = await ctx.svn.urlOf(ownerDirectory).catch(() => null)
    if (url?.ok) return true
    if (await access(join(ownerDirectory, '.git')).then(() => true, () => false)) return true
    if (PathCompare.comparable(ownerDirectory) === PathCompare.comparable(projectPath)) return false
    const exists = await stat(ownerDirectory).then((info) => info.isDirectory(), () => false)
    if (!exists) return false
    return access(join(projectPath, '.git')).then(() => true, () => false)
  }
}
