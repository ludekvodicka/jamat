import { access, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { AgentModels } from '../../clientApi/agentModels'
import { ErrorText } from '../../shared/errorText'
import { SessionTreeHierarchy } from '../../sessionManager/sessionTreeHierarchy'
import { PathCompare } from '../../shared/pathCompare'
import type { CommitAction } from '../../versioning/commitActions'
import type { PassMode, SnapinForm, SnapinFormField, SnapinItemView, SnapinKindValues, SnapinSection } from '../snapinsApi.types'
import { sessionOf } from '../shared/attemptState'
import type { AttemptRecord, LaunchSpec, PassBrief, SnapinContext, SnapinDefinition, SnapinItem, SnapinPressAnswer,
  SnapinPressRequest } from '../shared/snapinContract'
import { WorktreeEnding } from '../shared/worktreeEnding'
import { OverviewSections, type OverviewTracker, type SnapshotProject } from './overviewSections'
import { ProjectSections, type ProjectFilter } from './projectSections'
import { ProposalSections } from './proposalSections'
import { StageLabelMigration, type MigrationBinding, type MigrationPreview, type MigrationRunResult } from './stageLabelMigration'
import { TicketBinder, type Binding } from './ticketBinder'
import { TicketCloseAction } from './ticketCloseAction'
import { TicketGroups, type TicketGroup, type TicketLevel } from './ticketGroups'
import { TicketLog, type TicketLogEntry, type TicketLogRow } from './ticketLog'
import { TicketProposals } from './ticketProposals'
import { TicketsSettingsSchema, type TicketsSettings } from './ticketsSettings'
import { TicketStageAction } from './ticketStageAction'
import { TicketStates } from './ticketStates'
import type { LocalFacts } from './ticketStats'
import { TicketsStore, type TicketsUiState, type TrackerSnapshot } from './ticketsStore'
import type { TicketOpened, TicketOpenRequest, TicketPlanFocusResult, TicketPlanProgress, TicketRef, TicketStage, TicketTracker, TicketUrlResolutionResult, TicketUrlResult, TrackerInstance, TrackerKind, TrackerListing, TrackerProject,
  TrackerResult, TrackerTicket } from './trackers/ticketTracker.types'
import type { TrackerRegistry } from './trackers/trackerRegistry'
import { TrackersSections, type BindRow, type TrackerMigrationState } from './trackersSections'
import { TriageJob } from './triage/triageJob'
import type { ProjectDocsContent, TriageLockedGroup } from './triage/triagePrompt'
import type { TriageProfile, TriageRunner } from './triage/triageRunner'
import type { TriageProposal } from './triage/triageSchema'
import { WriteBack } from './writeBack'
import { WorkSpecBlock, WorkSpecResolution, type ResolvedWorkSpec, type WorkSpec } from './workSpec'
import { AfterCommitAction } from '../shared/afterCommitAction'

export interface TicketsSnapinDeps {
  /** The source's own state directory: `tickets.json` and the tracker snapshots. */
  directory: string
  settings: {
    read(): TicketsSettings
    save(next: TicketsSettings): { ok: true } | { ok: false; detail: string }
  }
  trackers: TrackerRegistry
  /** Optional headless triage runner (D16); absent refuses LLM triage actions. */
  triage?: TriageRunner
  /** Test seam for reading project docs during triage. */
  readDocs?: (projectPath: string) => Promise<ProjectDocsContent>
  report(message: string): void
}
interface TicketsRuntime { deps: TicketsSnapinDeps; store: TicketsStore; triage: TriageJob | null; writeBack: WriteBack }
export type TicketOpenResult = { ok: true; value: TicketOpened } | ({ ok: false; code: string; detail: string } & Record<string, unknown>)
/** One bound tracker project as its scope's tab shows it. */
interface ScopedProject { tracker: OverviewTracker; entry: SnapshotProject; binding: Extract<Binding, { state: 'bound' }> }

/**
 * Kind `tickets`: the Tickets overview over the connected trackers. Without dependencies it is a
 * metadata-only instance for the menu and the settings catalog, and it lists as unavailable.
 */
export class TicketsSnapin implements SnapinDefinition {
  readonly kind: string
  readonly title: string
  readonly colour: SnapinDefinition['colour']
  readonly menuOrder: number
  readonly settings: SnapinDefinition['settings']
  private readonly runtime: TicketsRuntime | null
  private readonly fetching: Map<string, AbortController>
  private readonly fetchPromises: Map<string, Promise<void>>
  private readonly attempted: Map<string, number>
  private readonly snapshots: Map<string, TrackerSnapshot | null>
  private readonly migration: StageLabelMigration
  private readonly effortCounts: Map<string, number>
  private readonly effortScanning: Set<string>
  private readonly migrationPreviews: Map<string, MigrationPreview>
  private readonly migrationResults: Map<string, MigrationRunResult>
  private readonly migrating: Set<string>
  private binder: TicketBinder | null
  private draft: { instance: TrackerInstance; kind: TrackerKind } | null
  private bindings: { key: string; value: Promise<Map<string, Map<string, Binding>>> } | null
  private readonly filters: Map<string, ProjectFilter>
  private readonly endedChecks: Map<string, number>
  private readonly endedSettled: Set<string>
  private readonly halt: AbortController
  private stopped: boolean

  constructor(deps?: TicketsSnapinDeps) {
    this.kind = 'tickets'
    this.title = 'Tickets'
    this.colour = 'cyan'
    this.menuOrder = 10
    this.settings = {
      fields: async () => [],
      validate: (values) => Object.keys(values).length === 0 ? null : 'Tickets has no snap-in settings; trackers are set in Settings › Snap-ins › Trackers',
    }
    if (deps) {
      const store = new TicketsStore(deps.directory, { report: deps.report })
      const triage = deps.triage ? new TriageJob({ runner: deps.triage, store, readDocs: deps.readDocs, report: deps.report }) : null
      const writeBack = new WriteBack({ store, report: deps.report })
      this.runtime = { deps, store, triage, writeBack }
    } else this.runtime = null
    this.fetching = new Map()
    this.fetchPromises = new Map()
    this.attempted = new Map()
    this.snapshots = new Map()
    this.migration = new StageLabelMigration()
    this.effortCounts = new Map()
    this.effortScanning = new Set()
    this.migrationPreviews = new Map()
    this.migrationResults = new Map()
    this.migrating = new Set()
    this.binder = null
    this.draft = null
    this.bindings = null
    this.filters = new Map()
    this.endedChecks = new Map()
    this.endedSettled = new Set()
    this.halt = new AbortController()
    this.stopped = false
  }

  /**
   * One item per group in Work. A group whose catalog project left the catalog is held without a
   * directory until it is bound again; groups completed more than 14 days ago are pruned.
   */
  async list(ctx: SnapinContext): ReturnType<SnapinDefinition['list']> {
    if (!this.runtime) return { ok: false, detail: 'The Tickets source is unavailable' }
    const { store } = this.runtime
    const read = await store.read()
    if (!read.ok) return { ok: false, detail: `Tickets state is unreadable: ${read.latched}` }
    let groups = read.document.groups
    if (TicketGroups.pruned(groups, ctx.now()).length !== groups.length) {
      await store.update((doc) => ({ ...doc, groups: TicketGroups.pruned(doc.groups, ctx.now()) }))
      groups = TicketGroups.pruned(groups, ctx.now())
    }
    await this.settleEnded(ctx, groups)
    const catalog = await ctx.projects.projects()
    return { ok: true, items: groups.filter((group) => group.stage === 'work').map((group): SnapinItem => {
      const bound = catalog.some((entry) => entry.categoryId === group.target.categoryId
        && PathCompare.comparable(entry.projectPath) === PathCompare.comparable(group.target.projectPath))
      const workDirectory = TicketGroups.directoryOf(group)
      return { key: group.key, title: group.title, group: OverviewSections.leaf(group.target.projectPath), mode: group.mode,
        projectDirectory: bound ? workDirectory : '', scope: group.binding, selectable: bound, actions: [], payload: {},
        ...(group.after.length ? { after: [...group.after] } : {}),
        ...(bound ? {} : { hold: 'binding broken: bind the project again' }) }
    }) }
  }

  /**
   * Re-reads the members first: closed ones leave the brief; all closed, a new blocker or waiting label
   * the person did not confirm, another assignee, a tracker error or a project without SVN or Git hold
   * the group. The session starts with the prompt of the group's stage and the agent its work spec resolves.
   */
  async launchSpec(ctx: SnapinContext, _values: SnapinKindValues, item: SnapinItem, attemptId: string): Promise<LaunchSpec | { hold: string }> {
    if (!this.runtime) return { hold: 'The Tickets source is unavailable' }
    if (item.hold) return { hold: item.hold }
    const group = await this.groupOf(item.key)
    if (!group) return { hold: 'This ticket group no longer exists' }
    const opened = this.trackerOf(group)
    if ('hold' in opened) return opened
    const { instance, kind, tracker } = opened
    const workDirectory = TicketGroups.directoryOf(group)
    if (!await TicketsSnapin.versioned(ctx, workDirectory, group.target.projectPath))
      return { hold: `${OverviewSections.leaf(workDirectory)} has no SVN or Git working copy` }
    const refs = group.members.map((member) => member.ref)
    const read = await tracker.read(refs, 'full', this.halt.signal)
      .catch((error: unknown): TrackerResult<TrackerTicket[]> => ({ ok: false, error: { kind: 'other', detail: ErrorText.of(error) } }))
    if (!read.ok) return { hold: `tracker ${read.error.kind}: ${read.error.detail}` }
    const open = read.value.filter((ticket) => ticket.state === 'open')
    if (open.length === 0) return { hold: 'all tickets of this group are closed' }
    const changed = open.find((ticket) => !group.confirmed.includes(TicketGroups.ticketKey(ticket.ref))
      && (ticket.waiting !== null || TicketsSnapin.blockersOutside(ticket, refs).length > 0))
    if (changed) return { hold: `needs review: ${changed.displayRef} ${TicketsSnapin.reasonOf(changed, refs)}` }
    const me = (await this.snapshotOf(instance.id))?.me ?? null
    const who: TrackerResult<{ id: string; label: string }> = me ? { ok: true, value: me } : await tracker.whoami(this.halt.signal)
      .catch((error: unknown): TrackerResult<{ id: string; label: string }> => ({ ok: false, error: { kind: 'other', detail: ErrorText.of(error) } }))
    if (!who.ok) return { hold: `tracker ${who.error.kind}: ${who.error.detail}` }
    const foreign = open.find((ticket) => ticket.assignee !== null && ticket.assignee.id !== who.value.id)
    if (foreign) return { hold: `${foreign.displayRef} is assigned to ${foreign.assignee!.label}` }
    let assigned = false
    const assignedKeys: string[] = []
    const assignedRefs: string[] = []
    if (instance.writeTriage && instance.assignOnStart && kind.capabilities.write.assign) {
      // An open that stopped after its assignment skips the step; a ticket already assigned to us is not assigned again.
      const done = group.openSteps?.includes('assigned') === true
      for (const ticket of done ? [] : open.filter((entry) => entry.assignee === null)) {
        const result = await tracker.assign(ticket.ref, who.value.id, this.halt.signal)
          .catch((error: unknown): TrackerResult<void> => ({ ok: false, error: { kind: 'other', detail: ErrorText.of(error) } }))
        if (!result.ok) {
          const failed: TicketLogEntry = { at: ctx.now(), attempt: attemptId, step: 'assigned', state: 'failed',
            detail: `could not assign ${ticket.displayRef}: ${result.error.detail}` }
          await this.runtime.store.update((doc) => ({ ...doc, groups: doc.groups.map((entry) => entry.key !== group.key ? entry
            : { ...entry, assigned: [...new Set([...entry.assigned, ...assignedKeys])], log: TicketLog.appended(entry.log, failed) }) }))
          return { hold: failed.detail }
        }
        assignedKeys.push(TicketGroups.ticketKey(ticket.ref))
        assignedRefs.push(ticket.displayRef)
      }
      assigned = true
    }
    const spec = this.workSpecOf(ctx, group, open)
    const planKey = spec.plan === null ? undefined : SessionTreeHierarchy.planKeyOf(open[0]!.ref, spec.plan.path)
    const entries: TicketLogEntry[] = [{ at: ctx.now(), attempt: attemptId, step: 'resolved', state: 'done',
      detail: open.map((ticket) => `${ticket.displayRef} ${ticket.title}`).join(', ') },
    ...assignedRefs.length ? [{ at: ctx.now(), attempt: attemptId, step: 'assigned' as const, state: 'done' as const,
      detail: `${assignedRefs.join(', ')} to ${who.value.label}` }] : []]
    // The overrides and starter parent of an explicit open apply to the session it starts and to no later one.
    await this.runtime.store.update((doc) => ({ ...doc, groups: doc.groups.map((entry) => {
      if (entry.key !== group.key) return entry
      const { overrides: _used, parentSessionId: _usedParent, ...rest } = entry
      return { ...rest, ...planKey === undefined ? {} : { planKey }, assigned: [...new Set([...entry.assigned, ...assignedKeys])],
        log: entries.reduce(TicketLog.appended, entry.log),
        ...entry.openSteps === undefined ? {} : { openSteps: [...new Set([...entry.openSteps, 'resolved' as const, ...assigned ? ['assigned' as const] : []])] } }
    }) }))
    const first = open.find((ticket) => ticket.number !== null) ?? group.members.find((member) => member.number !== null)
    const title = `${open.length > 1 ? `+${open.length - 1} ` : ''}${group.title}`
    const number = first ? `i${first.number}` : `t${parseInt(attemptId.replace(/-/g, '').slice(0, 5), 16) % 1_000_000}`
    const close = TicketsSnapin.finishRuns(instance, kind, group) ? [TicketsSnapin.finishActionOf(group, open, `${number} - ${title}`)] : []
    const finish = [...group.workStage === 'implement' ? [AfterCommitAction.seedOf(attemptId, 'ticket')] : [], ...close]
    const sameDirectory = PathCompare.comparable(workDirectory) === PathCompare.comparable(group.target.projectPath)
    const parent = group.parentSessionId !== undefined
      && ctx.sessions.snapshot().sessions.some((entry) => entry.sessionId === group.parentSessionId && entry.script === undefined)
      ? { sessionId: group.parentSessionId, kind: 'ticket' as const }
      : undefined
    return { directory: { mode: 'project', categoryId: group.target.categoryId, projectPath: group.target.projectPath,
        ...(sameDirectory ? {} : { cwd: workDirectory }) },
      title, number, ...(item.mode === 'wt' ? { worktreeSlug: attemptId.slice(0, 8) } : {}), ...(finish.length ? { finishActions: finish } : {}),
      promptTemplate: this.runtime.deps.settings.read().stagePrompts[group.workStage],
      task: { agent: spec.agent },
      session: { ticket: { tickets: open.map((ticket) => ({ ...ticket.ref })), stage: group.workStage, group: group.key, plan: spec.plan },
        ...(parent === undefined ? {} : { parent }) },
      work: TicketsSnapin.brief(group, open, instance, await this.afterTitles(group), await this.triageReason(group), assigned, spec) }
  }

  /**
   * The work spec of the group's first open ticket, resolved over the settings of the group's stage and
   * the overrides of an explicit open. The group's own depth stands; problems of the block are logged.
   */
  private workSpecOf(ctx: SnapinContext, group: TicketGroup, open: readonly TrackerTicket[]): ResolvedWorkSpec {
    const settings = this.runtime!.deps.settings.read()
    const parsed = WorkSpecBlock.parse(open[0]?.body ?? '')
    for (const problem of parsed.problems) ctx.log(`${open[0]!.displayRef}: ${problem}`)
    return WorkSpecResolution.resolve(parsed.spec, {}, settings.stageDefaults[group.workStage], group.workStage, group.overrides ?? {})
  }

  private static readonly openPhasesConst: readonly string[] = ['pending', 'working', 'waiting', 'blocked', 'review']
  /** An ended WT attempt is asked about its worktree at most this often. */
  private static readonly endedCheckMsConst = 30_000

  /**
   * An attempt whose agent exited ends before its worktree does, so the person's later Finish or
   * Discard reaches no evidence call: each listing asks the worktree results of such attempts. A
   * discard releases the tickets, a commit settles the stage; an attempt with a final result is not
   * asked again.
   */
  private async settleEnded(ctx: SnapinContext, groups: readonly TicketGroup[]): Promise<void> {
    for (const group of groups) {
      if (!TicketGroups.active(group) || group.stage !== 'work' || group.mode !== 'wt') continue
      const item = ctx.items().find((entry) => entry.key === group.key)
      const attemptId = item?.phase === 'ended' ? item.attemptId : undefined
      if (attemptId === undefined || attemptId === group.releasedAttempt || attemptId === group.advancedAttempt || this.endedSettled.has(attemptId)) continue
      const checked = this.endedChecks.get(attemptId)
      if (checked !== undefined && ctx.now() - checked < TicketsSnapin.endedCheckMsConst) continue
      this.endedChecks.set(attemptId, ctx.now())
      const results = await ctx.sessions.worktreeResults({ tag: attemptId })
      const own = results.ok ? results.value.results.filter((result) => result.tag === attemptId) : []
      if (own.some((result) => result.result === 'discarded' || result.result === 'nothing' || result.result === 'never-started')) {
        if ((await this.releaseGroup(ctx, group, attemptId)).ok) this.endedSettled.add(attemptId)
      } else if (own.some((result) => result.result === 'committed') && (await this.settled(ctx, group, attemptId)).published)
        this.endedSettled.add(attemptId)
    }
  }

  private static withoutOpenSteps(group: TicketGroup): TicketGroup {
    const { openSteps: _released, ...rest } = group
    return rest
  }

  /** An SVN working copy, or a Git checkout (`.git` at the directory or its catalog root). */
  private static async versioned(ctx: SnapinContext, workDirectory: string, projectPath: string): Promise<boolean> {
    const url = await ctx.svn.urlOf(workDirectory).catch(() => null)
    if (url?.ok) return true
    if (await access(join(workDirectory, '.git')).then(() => true, () => false)) return true
    if (PathCompare.comparable(workDirectory) === PathCompare.comparable(projectPath)) return false
    const exists = await stat(workDirectory).then((info) => info.isDirectory(), () => false)
    if (!exists) return false
    return access(join(projectPath, '.git')).then(() => true, () => false)
  }

  /**
   * Done means committed and closed: WC the worker's outcome `closed`, WT a `committed` worktree result
   * tagged with the attempt; then every member must read closed. The closed count is kept per group.
   * A plan stage is done once committed: its Finish moved the tickets on, and the group waits for its
   * implement open. A discarded worktree releases the tickets (D9).
   */
  async evidence(ctx: SnapinContext, attempt: AttemptRecord): ReturnType<SnapinDefinition['evidence']> {
    if (!this.runtime) return { published: false }
    const group = await this.groupOf(attempt.itemKey)
    if (!group) return { published: false }
    if (attempt.sessionId !== undefined) await this.noteSession(ctx, group.key, attempt.attemptId, attempt.sessionId)
    let committed: boolean
    switch (attempt.mode) {
      case 'wt': {
        const session = sessionOf(attempt, ctx.sessions.snapshot())
        if (session?.worktree?.kind === 'git' || WorktreeEnding.of(session) === 'open') return { published: false }
        const results = await ctx.sessions.worktreeResults({ tag: attempt.attemptId })
        if (!results.ok) return { published: false }
        const own = results.value.results.filter((result) => result.tag === attempt.attemptId)
        if (own.some((result) => result.result === 'discarded' || result.result === 'nothing' || result.result === 'never-started')) {
          await this.releaseGroup(ctx, group, attempt.attemptId)
          return { discarded: true }
        }
        committed = own.some((result) => result.result === 'committed')
        break
      }
      // A plan worker publishes its plan; only an implement worker closes the tickets itself.
      case 'wc': committed = attempt.outcome?.kind === 'closed' || (group.workStage !== 'implement' && attempt.outcome?.kind === 'published'); break
      default: throw new Error(`Unknown pass mode ${String(attempt.mode satisfies never)}`)
    }
    return committed ? await this.settled(ctx, group, attempt.attemptId) : { published: false }
  }

  /** A committed attempt: a plan stage moves the group on; an implement stage completes once every member reads closed. */
  private async settled(ctx: SnapinContext, group: TicketGroup, attemptId: string): Promise<{ published: true; detail: string } | { published: false }> {
    switch (group.workStage) {
      case 'implement': break
      case 'plan': case 'plan-coop': return await this.advanced(ctx, group, attemptId)
      default: throw new Error(`Unknown ticket stage ${String(group.workStage satisfies never)}`)
    }
    const opened = this.trackerOf(group)
    if ('hold' in opened) return { published: false }
    const read = await opened.tracker.read(group.members.map((member) => member.ref), 'state', this.halt.signal)
      .catch((error: unknown): TrackerResult<TrackerTicket[]> => ({ ok: false, error: { kind: 'other', detail: ErrorText.of(error) } }))
    if (!read.ok) return { published: false }
    const closed = read.value.filter((ticket) => ticket.state === 'closed').length
    const done = closed === group.members.length
    const detail = `${closed} ticket${closed === 1 ? '' : 's'} closed`
    // Written only on a change: evidence is asked every 30 s while the attempt waits for review.
    if (closed !== group.closed || (done && group.completedAt === undefined)) {
      await this.runtime!.store.update((doc) => ({ ...doc, groups: doc.groups.map((entry) => entry.key !== group.key ? entry
        : { ...entry, closed, ...(done ? { completedAt: entry.completedAt ?? ctx.now(),
          log: TicketLog.has(entry.log, attemptId, 'closed') ? entry.log
            : TicketLog.appended(entry.log, { at: ctx.now(), attempt: attemptId, step: 'closed', state: 'done', detail }) } : {}) }) }))
      ctx.changed()
    }
    return done ? { published: true, detail } : { published: false }
  }

  /**
   * A committed plan stage: the group's next session is the implement stage, opened by the person
   * (D8). The tickets keep their assignment, and the attempt reads ready to start again.
   */
  private async advanced(ctx: SnapinContext, group: TicketGroup, attemptId: string): Promise<{ published: true; detail: string }> {
    const count = group.members.length
    const detail = `${count} ticket${count === 1 ? '' : 's'} moved to implement`
    if (group.advancedAttempt === attemptId) return { published: true, detail }
    await this.runtime!.store.update((doc) => ({ ...doc, groups: doc.groups.map((entry) => entry.key !== group.key ? entry
      : { ...TicketsSnapin.withoutOpenSteps(entry), workStage: 'implement' as const, level: TicketGroups.levelOf('implement', entry.depth),
        advancedAttempt: attemptId, log: TicketLog.appended(entry.log, { at: ctx.now(), attempt: attemptId, step: 'moved', state: 'done', detail }) }) }))
    ctx.changed()
    return { published: true, detail }
  }

  /** Records once which session an attempt started, with its worktree, when the session is known. */
  private async noteSession(ctx: SnapinContext, groupKey: string, attemptId: string, sessionId: string): Promise<void> {
    const group = await this.groupOf(groupKey)
    if (!group || TicketLog.has(group.log, attemptId, 'prompt')) return
    const session = ctx.sessions.snapshot().sessions.find((entry) => entry.sessionId === sessionId)
    const worktree = session?.worktree?.worktreePath
    const entries: TicketLogEntry[] = [...worktree ? [{ at: ctx.now(), attempt: attemptId, step: 'worktree' as const, state: 'done' as const, detail: worktree }] : [],
      { at: ctx.now(), attempt: attemptId, step: 'prompt', state: 'done', detail: `${group.workStage} stage prompt`, sessionId }]
    await this.runtime!.store.update((doc) => ({ ...doc, groups: doc.groups.map((entry) => entry.key !== groupKey
      || TicketLog.has(entry.log, attemptId, 'prompt') ? entry : { ...entry, log: entries.reduce(TicketLog.appended, entry.log) }) }))
  }

  /**
   * Releases the group's tickets from an attempt (D9): undoes only the assignments Jamat recorded and
   * that still name the tracker user, and reads the group ready to start again. Releasing the same
   * attempt again does nothing; a failed unassign leaves the group as it was and logs the failure once.
   */
  private async releaseGroup(ctx: SnapinContext, group: TicketGroup, attemptId: string): Promise<{ ok: true } | { ok: false; detail: string }> {
    if (group.releasedAttempt === attemptId) return { ok: true }
    const unassigned = await this.unassign(group)
    if (!unassigned.ok) {
      const failed: TicketLogEntry = { at: ctx.now(), attempt: attemptId, step: 'released', state: 'failed', detail: unassigned.detail }
      await this.runtime!.store.update((doc) => ({ ...doc, groups: doc.groups.map((entry) => {
        const last = entry.log?.at(-1)
        return entry.key !== group.key || (last?.step === 'released' && last.attempt === attemptId && last.detail === failed.detail) ? entry
          : { ...entry, log: TicketLog.appended(entry.log, failed) }
      }) }))
      return unassigned
    }
    const detail = unassigned.refs.length ? `unassigned ${unassigned.refs.join(', ')}` : 'no assignment to undo'
    // A Release press and a listing may release the same attempt at once: the second write changes nothing.
    if (!await this.runtime!.store.update((doc) => ({ ...doc, groups: doc.groups.map((entry) => entry.key !== group.key || entry.releasedAttempt === attemptId ? entry
      : { ...TicketsSnapin.withoutOpenSteps(entry), assigned: [], releasedAttempt: attemptId,
        log: TicketLog.appended(entry.log, { at: ctx.now(), attempt: attemptId, step: 'released', state: 'done', detail }) }) })))
      return { ok: false, detail: 'Tickets state could not be saved' }
    ctx.changed()
    return { ok: true }
  }

  /** Clears the assignee of each member Jamat assigned that is still assigned to the tracker user (R8). */
  private async unassign(group: TicketGroup): Promise<{ ok: true; refs: string[] } | { ok: false; detail: string }> {
    const opened = this.trackerOf(group)
    if ('hold' in opened || !opened.kind.capabilities.write.assign || group.assigned.length === 0) return { ok: true, refs: [] }
    const { instance, tracker } = opened
    const me = (await this.snapshotOf(instance.id))?.me ?? null
    const who: TrackerResult<{ id: string; label: string }> = me ? { ok: true, value: me } : await tracker.whoami(this.halt.signal)
      .catch((error: unknown): TrackerResult<{ id: string; label: string }> => ({ ok: false, error: { kind: 'other', detail: ErrorText.of(error) } }))
    if (!who.ok) return { ok: false, detail: `tracker ${who.error.kind}: ${who.error.detail}` }
    const targets = group.members.filter((member) => group.assigned.includes(TicketGroups.ticketKey(member.ref)))
    const current = await tracker.read(targets.map((member) => member.ref), 'state', this.halt.signal)
      .catch((error: unknown): TrackerResult<TrackerTicket[]> => ({ ok: false, error: { kind: 'other', detail: ErrorText.of(error) } }))
    if (!current.ok) return { ok: false, detail: `tracker ${current.error.kind}: ${current.error.detail}` }
    const refs: string[] = []
    for (const ticket of current.value) {
      if (ticket.assignee === null || ticket.assignee.id !== who.value.id) continue
      const cleared = await tracker.assign(ticket.ref, null, this.halt.signal)
        .catch((error: unknown): TrackerResult<void> => ({ ok: false, error: { kind: 'other', detail: ErrorText.of(error) } }))
      if (!cleared.ok) return { ok: false, detail: `could not unassign ${ticket.displayRef}: ${cleared.error.detail}` }
      refs.push(ticket.displayRef)
    }
    return { ok: true, refs }
  }

  /** The action log of a ticket session: the rows of the attempts whose prompt went to it. */
  async logOf(sessionId: string, ctx: SnapinContext): Promise<TicketLogRow[]> {
    if (!this.runtime) return []
    const read = await this.runtime.store.read()
    if (!read.ok) return []
    const newest = ctx.items().find((item) => item.sessionId === sessionId)
    for (const group of read.document.groups) {
      const attempts = new Set(TicketLog.attemptsOf(group.log, sessionId))
      if (newest?.key === group.key && newest.attemptId !== undefined) attempts.add(newest.attemptId)
      if (attempts.size) return TicketLog.rowsOf(group.log, attempts)
    }
    return []
  }

  solveAllOrder(items: SnapinItem[]): SnapinItem[] { return [...items] }

  /**
   * Per plan, the closed groups over the groups this source keeps (D16), for the plan button of the
   * session toolbar. A completed group leaves the store after its retention and the count with it.
   */
  async planProgress(): Promise<TicketPlanProgress> {
    if (!this.runtime) return { plans: [] }
    const read = await this.runtime.store.read()
    if (!read.ok) return { plans: [] }
    const plans = new Map<string, { key: string; closed: number; total: number }>()
    for (const group of read.document.groups) {
      if (group.planKey === undefined) continue
      const plan = plans.get(group.planKey) ?? { key: group.planKey, closed: 0, total: 0 }
      plans.set(group.planKey, { ...plan, total: plan.total + 1, closed: plan.closed + (group.completedAt === undefined ? 0 : 1) })
    }
    return { plans: [...plans.values()].sort((a, b) => a.key.localeCompare(b.key)) }
  }

  /** The project or member directory bound to `(tracker, project)`, if the Tickets source knows one. */
  async boundProjectPath(tracker: string, project: string, ctx: SnapinContext): Promise<string | null> {
    if (!this.runtime) return null
    const scope = OverviewSections.projectScope(tracker, project)
    const trackers = await this.overviewTrackers(ctx, this.runtime.deps.settings.read())
    const found = TicketsSnapin.scoped(trackers, scope)
    if (found) return found.binding.directory
    const read = await this.runtime.store.read()
    const group = read.ok ? read.document.groups.find((entry) => entry.binding === scope) : undefined
    return group === undefined ? null : TicketGroups.directoryOf(group)
  }

  /**
   * The web address of one ticket for the session toolbar: the group member this source stored when it
   * opened the ticket, else one state read from the ticket's tracker. A session facet carries no URL.
   */
  async ticketUrl(ref: TicketRef): Promise<TicketUrlResult> {
    if (!this.runtime) return { ok: false, code: 'unavailable', detail: 'The Tickets source is unavailable' }
    const read = await this.runtime.store.read()
    const key = TicketGroups.ticketKey(ref)
    const stored = read.ok
      ? read.document.groups.flatMap((group) => group.members).find((member) => TicketGroups.ticketKey(member.ref) === key)
      : undefined
    if (stored !== undefined) return { ok: true, value: { url: stored.url } }
    const instance = this.runtime.deps.settings.read().trackers.find((tracker) => tracker.id === ref.tracker)
    if (!instance) return { ok: false, code: 'unavailable', detail: `Tracker ${ref.tracker} is not configured` }
    const tracker = this.runtime.deps.trackers.kind(instance.kind)?.open(instance)
    if (!tracker) return { ok: false, code: 'unavailable', detail: `Tracker ${ref.tracker} has the unknown kind ${instance.kind}` }
    const answer = await tracker.read([ref], 'state', this.halt.signal)
      .catch((error: unknown): TrackerResult<TrackerTicket[]> => ({ ok: false, error: { kind: 'other', detail: ErrorText.of(error) } }))
    if (!answer.ok) return { ok: false, code: answer.error.kind === 'not-found' ? 'not-found' : 'unavailable', detail: `tracker ${answer.error.kind}: ${answer.error.detail}` }
    const ticket = answer.value[0]
    return ticket === undefined
      ? { ok: false, code: 'not-found', detail: `Ticket ${ref.ticket} was not found in ${ref.project}` }
      : { ok: true, value: { url: ticket.url } }
  }

  /**
   * Prepares the Tickets snap-in tab filtered to one plan (applications/Jamat#123): sets the plan
   * filter on its bound project tab and signals a refresh, or returns the overview when unbound.
   */
  async focusPlan(request: { tracker: string; project: string; path: string }, ctx: SnapinContext): Promise<TicketPlanFocusResult> {
    if (!this.runtime) return { ok: false, code: 'unavailable', detail: 'The Tickets source is unavailable' }
    const scope = OverviewSections.projectScope(request.tracker, request.project)
    const settings = this.runtime.deps.settings.read()
    const trackers = await this.overviewTrackers(ctx, settings)
    const found = TicketsSnapin.scoped(trackers, scope)
    let projectPath = found?.binding.target.projectPath ?? null
    if (projectPath === null && settings.trackers.some((instance) => instance.id === request.tracker)) {
      const read = await this.runtime.store.read()
      if (read.ok) projectPath = read.document.groups.find((group) => group.binding === scope)?.target.projectPath ?? null
    }
    if (projectPath === null) return { ok: true, value: { title: 'Tickets' } }
    const key = SessionTreeHierarchy.planKeyOf({ tracker: request.tracker, project: request.project }, request.path)
    this.filters.set(scope, { ...ProjectSections.emptyFilter(), plan: { key, path: request.path, label: SessionTreeHierarchy.planLabelOf(request.path) } })
    ctx.changed()
    return { ok: true, value: { scope, title: `${OverviewSections.leaf(projectPath)} tickets` } }
  }

  /**
   * Opens a ticket session at once (D1, D5, D6): resolves the URL to its ticket, binds the catalog
   * project, finds the ticket's group or creates it, and starts it outside the queue. A live session of
   * the same stage is the answer; a live session of another stage refuses. Every refusal names its reason.
   */
  async open(request: TicketOpenRequest, ctx: SnapinContext): Promise<TicketOpenResult> {
    if (!this.runtime) return { ok: false, code: 'unavailable', detail: 'The Tickets source is unavailable' }
    const { deps, store } = this.runtime
    const settings = deps.settings.read()
    const located = await this.locate(request.url, settings)
    if (!located) return { ok: false, code: 'unknown-url', detail: `${request.url} is not a ticket URL of a connected tracker` }
    const { instance, tracker, ref } = located
    const read = await tracker.read([ref], 'full', this.halt.signal)
      .catch((error: unknown): TrackerResult<TrackerTicket[]> => ({ ok: false, error: { kind: 'other', detail: ErrorText.of(error) } }))
    if (!read.ok) return read.error.kind === 'not-found' ? { ok: false, code: 'ticket-not-found', detail: read.error.detail }
      : { ok: false, code: 'tracker-failed', detail: `tracker ${read.error.kind}: ${read.error.detail}` }
    const ticket = read.value[0]!
    if (ticket.state === 'closed') return { ok: false, code: 'closed', detail: `${ticket.displayRef} is closed` }
    const live = (key: string) => {
      const sessionId = ctx.items().find((item) => item.key === key)?.sessionId
      const session = sessionId === undefined ? undefined : ctx.sessions.snapshot().sessions.find((entry) => entry.sessionId === sessionId)
      return session && (session.life === 'starting' || session.life === 'live') ? session : undefined
    }
    const answer = (sessionId: string, reused: boolean, stage: TicketStage): TicketOpenResult => {
      const session = ctx.sessions.snapshot().sessions.find((entry) => entry.sessionId === sessionId)
      return { ok: true, value: { sessionId, title: session?.title ?? '', reused, stage, worktree: session?.worktree?.worktreePath ?? null,
        ticket: ticket.displayRef, url: ticket.url } }
    }
    const current = await store.read()
    const holding = current.ok ? TicketGroups.holding(TicketGroups.pruned(current.document.groups, ctx.now()), ref) : undefined
    if (holding) {
      // A live session answers an open that names no stage or its own; an attempt still open is never restarted.
      const session = live(holding.key)
      if (session && (request.stage === undefined || request.stage === holding.workStage)) return answer(session.sessionId, true, holding.workStage)
      if (session) return { ok: false, code: 'stage-open', sessionId: session.sessionId,
        detail: `${ticket.displayRef} has an open ${holding.workStage} session ${session.title}; finish it first` }
      const attempt = ctx.items().find((item) => item.key === holding.key)
      if (attempt?.phase && TicketsSnapin.openPhasesConst.includes(attempt.phase))
        return { ok: false, code: 'attempt-open', ...attempt.sessionId === undefined ? {} : { sessionId: attempt.sessionId },
          detail: attempt.phase === 'review'
            ? `${ticket.displayRef} has an attempt that waits for review; finish or release it first`
            : `${ticket.displayRef} has an attempt in phase ${attempt.phase} without a live session; open it again once it settles` }
      // An agent that exited leaves its worktree, which may still Finish: the ticket stays with it (D9).
      const left = attempt?.phase === 'ended' && attempt.attemptId !== holding.releasedAttempt && attempt.sessionId !== undefined
        ? ctx.sessions.snapshot().sessions.find((entry) => entry.sessionId === attempt.sessionId) : undefined
      if (left?.worktree && WorktreeEnding.of(left) === 'open')
        return { ok: false, code: 'worktree-open', sessionId: left.sessionId,
          detail: `${ticket.displayRef} still has the worktree of ${left.title}: Finish or Discard it first` }
    }
    const project = await this.trackerProjectOf(instance, tracker, ref.project)
    if (!project) return { ok: false, code: 'unbound', detail: `${ref.project} is not a project tracker ${instance.label} lists` }
    const binding = await (this.binder ??= new TicketBinder({ projects: ctx.projects, svn: ctx.svn })).resolve(instance.id, project, settings.bindings)
    let target: { categoryId: string; projectPath: string }
    let workDirectory: string
    switch (binding.state) {
      case 'bound':
        target = { categoryId: binding.target.categoryId, projectPath: binding.target.projectPath }
        workDirectory = binding.directory
        break
      case 'ambiguous': return { ok: false, code: 'ambiguous', detail: `${project.key} matches ${binding.candidates.length} catalog projects: `
        + 'bind it to one in Settings › Snap-ins › Trackers', candidates: binding.candidates.map((entry) => entry.projectPath) }
      case 'unbound': return { ok: false, code: 'unbound', detail: `${project.key} is not bound to a catalog project (${binding.reason}): `
        + 'bind it in Settings › Snap-ins › Trackers' }
      case 'broken': return { ok: false, code: 'unbound', detail: `${project.key} is bound to ${binding.target.projectPath}, which left the catalog: `
        + 'bind it again in Settings › Snap-ins › Trackers' }
      default: throw new Error(`Unknown binding ${JSON.stringify(binding satisfies never)}`)
    }
    if (!await TicketsSnapin.versioned(ctx, workDirectory, target.projectPath))
      return { ok: false, code: 'no-vcs', detail: `${OverviewSections.leaf(workDirectory)} has no SVN or Git working copy` }
    // The group the ticket belongs to knows the next stage (a plan Finish moves it to implement), unless the label already moved on.
    const stage = request.stage ?? (holding !== undefined && ticket.stage !== 'implement' ? holding.workStage : ticket.stage) ?? 'implement'
    const parsed = WorkSpecBlock.parse(ticket.body ?? '')
    const overrides: WorkSpec = { ...request.isolation ? { isolation: request.isolation } : {}, ...request.agent ? { agent: request.agent } : {},
      ...request.model ? { model: request.model } : {}, ...request.effort ? { effort: request.effort } : {} }
    const resolved = WorkSpecResolution.resolve(parsed.spec, {}, settings.stageDefaults[stage], stage, overrides)
    if (resolved.problems.length) return { ok: false, code: 'invalid-request', detail: resolved.problems.join('; ') }
    let outcome: { key: string } | TicketOpenResult = { ok: false, code: 'refused', detail: 'Tickets state could not be saved' }
    const saved = await store.update((doc) => {
      const groups = TicketGroups.pruned(doc.groups, ctx.now())
      const held = TicketGroups.holding(groups, ref)
      if (held) {
        const session = live(held.key)
        if (session && held.workStage === stage) { outcome = { key: held.key }; return doc }
        if (session) {
          outcome = { ok: false, code: 'stage-open', detail: `${ticket.displayRef} has an open ${held.workStage} session ${session.title}; finish it first`,
            sessionId: session.sessionId }
          return doc
        }
        outcome = { key: held.key }
        // An open that stopped before its session continues with the steps it wrote; a finished one starts over.
        const openSteps = held.openSteps !== undefined && !held.openSteps.includes('session') && held.workStage === stage ? held.openSteps : []
        const sameDirectory = PathCompare.comparable(workDirectory) === PathCompare.comparable(target.projectPath)
        return { ...doc, groups: groups.map((group) => {
          if (group.key !== held.key) return group
          const { directory: _previous, parentSessionId: _previousParent, ...rest } = group
          return { ...rest, target, ...(sameDirectory ? {} : { directory: workDirectory }), stage: 'work' as const, workStage: stage,
            depth: resolved.depth, level: TicketGroups.levelOf(stage, resolved.depth), mode: request.isolation ?? parsed.spec.isolation ?? group.mode,
            overrides, ...(request.parentSessionId === undefined ? {} : { parentSessionId: request.parentSessionId }),
            openSteps, confirmed: [...new Set([...group.confirmed, TicketGroups.ticketKey(ref)])] }
        }) }
      }
      const created = TicketGroups.create(groups, { tracker: instance.id, binding: OverviewSections.projectScope(instance.id, project.key), target,
        directory: workDirectory, tickets: [ticket], level: TicketGroups.levelOf(stage, resolved.depth), workStage: stage, depth: resolved.depth, mode: resolved.isolation,
        origin: 'manual', confirmed: [TicketGroups.ticketKey(ref)] })
      if ('refused' in created) { outcome = { ok: false, code: 'refused', detail: created.refused }; return doc }
      outcome = { key: created.key }
      return { ...doc, groups: [...groups, { ...created, overrides,
        ...(request.parentSessionId === undefined ? {} : { parentSessionId: request.parentSessionId }), openSteps: [] }] }
    })
    const decided = outcome as { key: string } | TicketOpenResult
    if ('ok' in decided) return decided
    if (!saved) return { ok: false, code: 'refused', detail: 'Tickets state could not be saved' }
    const running = live(decided.key)
    if (running) return answer(running.sessionId, true, stage)
    const started = await ctx.startNow(decided.key)
    if (!started.ok) {
      // A start that never reached the launch spec leaves its overrides and starter parent unused; no later session may take them.
      await store.update((doc) => ({ ...doc, groups: doc.groups.map((group) => {
        if (group.key !== decided.key || (group.overrides === undefined && group.parentSessionId === undefined)) return group
        const { overrides: _unused, parentSessionId: _unusedParent, ...rest } = group
        return rest
      }) }))
      // A concurrent open of the same ticket started it first.
      const other = live(decided.key)
      return other ? answer(other.sessionId, true, stage) : { ok: false, code: 'not-started', detail: started.detail }
    }
    if (started.sessionId === null)
      return { ok: false, code: 'starting', detail: `The session of ${ticket.displayRef} is being created; open the ticket again to get it` }
    await store.update((doc) => ({ ...doc, groups: doc.groups.map((group) => group.key !== decided.key ? group
      : { ...group, openSteps: [...new Set([...group.openSteps ?? [], 'session' as const, 'prompt' as const])] }) }))
    await this.noteSession(ctx, decided.key, started.attemptId, started.sessionId)
    ctx.changed()
    return answer(started.sessionId, false, stage)
  }

  /**
   * Resolves a ticket URL to the group item keys that hold or held it (active group first, falling back to
   * its single-ticket key when no group exists yet), for `tickets.attempts` and ticket wake lookups.
   */
  async resolveTicketUrl(url: string): Promise<TicketUrlResolutionResult> {
    if (!this.runtime) return { ok: false, code: 'unavailable', detail: 'The Tickets source is unavailable' }
    const { deps, store } = this.runtime
    const settings = deps.settings.read()
    const read = await store.read()
    const groups = read.ok ? read.document.groups : []
    const located = await this.locate(url, settings)
    const matched: TicketGroup[] = []
    let displayRef: string | null = null
    let canonicalUrl = url.trim()
    if (located !== null) {
      for (const group of groups) {
        const member = group.members.find((entry) => TicketGroups.sameRef(entry.ref, located.ref))
        if (!member) continue
        matched.push(group)
        displayRef ??= member.displayRef
        canonicalUrl = member.url
      }
    } else {
      const target = TicketsSnapin.normalizedUrl(url)
      for (const group of groups) {
        const member = group.members.find((entry) => TicketsSnapin.normalizedUrl(entry.url) === target)
        if (!member) continue
        matched.push(group)
        displayRef ??= member.displayRef
        canonicalUrl = member.url
      }
    }
    if (matched.length === 0 && located === null)
      return { ok: false, code: 'unknown-url', detail: `${url} is not a ticket URL of a connected tracker` }
    const active = matched.find((group) => TicketGroups.active(group))
    const fallbackKey = located === null ? matched.at(-1)!.key : TicketGroups.keyOf(located.instance.id, [located.ref])
    const primaryKey = active?.key ?? matched.at(-1)?.key ?? fallbackKey
    const itemKeys = [...new Set([primaryKey, ...matched.map((group) => group.key), fallbackKey])]
    return { ok: true, value: { itemKeys, primaryKey, ticket: displayRef, url: canonicalUrl } }
  }

  private static normalizedUrl(raw: string): string {
    const trimmed = raw.trim()
    try {
      const parsed = new URL(trimmed)
      return `${parsed.origin.toLowerCase()}${parsed.pathname}`.replace(/\/+$/, '')
    } catch { return trimmed.replace(/\/+$/, '').toLowerCase() }
  }

  /** The tracker, instance and ref a URL names: each kind is asked about its own connected instances. */
  private async locate(url: string, settings: TicketsSettings): Promise<{ instance: TrackerInstance; tracker: TicketTracker; ref: TicketRef } | null> {
    for (const kind of this.runtime!.deps.trackers.all()) {
      const instances = settings.trackers.filter((entry) => entry.kind === kind.kind)
      if (instances.length === 0) continue
      const ref = await kind.refOf(url, instances).catch(() => null)
      const instance = ref === null ? undefined : instances.find((entry) => entry.id === ref.tracker)
      if (ref && instance) return { instance, tracker: kind.open(instance), ref }
    }
    return null
  }

  /** The tracker project with its locators: from the saved snapshot, else listed once. */
  private async trackerProjectOf(instance: TrackerInstance, tracker: TicketTracker, key: string): Promise<TrackerProject | null> {
    const saved = (await this.snapshotOf(instance.id))?.projects.find((entry) => entry.project.key === key)?.project
    if (saved) return saved
    const listed = await tracker.list({ rule: { kind: 'all' }, projects: [key], signal: this.halt.signal }).catch(() => null)
    return listed?.ok ? listed.value.projects.find((entry) => entry.project.key === key)?.project ?? null : null
  }

  shown(ctx: SnapinContext, _values: SnapinKindValues, scope: string | null): void {
    if (!this.runtime) return
    if (scope === null || scope === 'trackers') {
      for (const tracker of this.runtime.deps.settings.read().trackers) {
        void this.fetch(ctx, tracker, false)
        if (scope === 'trackers') void this.refreshLabelUsage(ctx, tracker)
      }
      return
    }
    const projectScope = TicketsSnapin.projectScopeOf(scope)
    if (projectScope === null) return
    void this.scopedOf(projectScope).then((found) => { if (found) void this.fetch(ctx, found.instance, false, found.project) },
      (error: unknown) => this.runtime!.deps.report(`Tickets: ${ErrorText.of(error)}`))
  }

  async stop(): Promise<void> {
    this.stopped = true
    this.halt.abort()
    for (const controller of this.fetching.values()) controller.abort()
    await Promise.all([this.runtime?.triage?.stop(), this.runtime?.writeBack.stop()])
  }

  async press(ctx: SnapinContext, _values: SnapinKindValues, request: SnapinPressRequest): Promise<SnapinPressAnswer> {
    if (!this.runtime) return { kind: 'refused', code: 'refused', detail: 'The Tickets source is unavailable' }
    const { deps, store } = this.runtime
    const split = request.actionId.indexOf(':')
    const action = split < 0 ? request.actionId : request.actionId.slice(0, split)
    const argument = split < 0 ? (typeof request.value === 'string' ? request.value : null) : request.actionId.slice(split + 1)
    switch (action) {
      case 'tickets.refresh': {
        const trackers = deps.settings.read().trackers.filter((tracker) => argument === null || tracker.id === argument)
        if (argument !== null && trackers.length === 0) return { kind: 'refused', code: 'invalid-value', detail: `Unknown tracker ${argument}` }
        for (const tracker of trackers) void this.fetch(ctx, tracker, true)
        return { kind: 'done' }
      }
      case 'tickets.source': {
        if (argument === null || (argument !== 'all' && !deps.settings.read().trackers.some((tracker) => tracker.id === argument)))
          return { kind: 'refused', code: 'invalid-value', detail: 'Choose all sources or a connected tracker' }
        return await this.saveUi(store, (ui) => ({ ...ui, source: argument }))
      }
      case 'tickets.showEmpty': return await this.saveUi(store, (ui) => ({ ...ui, showEmpty: !ui.showEmpty }))
      case 'tickets.addDetected': return await this.addDetected(ctx, deps, argument)
      case 'tickets.select': {
        const id = request.itemKeys[0]
        if (request.itemKeys.length !== 1 || !(deps.settings.read().trackers.some((tracker) => tracker.id === id) || this.draft?.instance.id === id))
          return { kind: 'refused', code: 'invalid-items', detail: 'Choose one listed tracker' }
        return await this.saveUi(store, (ui) => ({ ...ui, tracker: id }))
      }
      case 'tickets.addTracker': return await this.addTracker(deps, store, argument)
      case 'tickets.saveTracker': return await this.saveTracker(ctx, deps, store, argument, request.value)
      case 'tickets.bind': return await this.bind(ctx, deps, argument, request)
      case 'tickets.migrateStages': return await this.migrateStages(ctx, deps, argument, request)
      case 'tickets.filterState': case 'tickets.filterType': case 'tickets.filterPriority': case 'tickets.search':
        return this.filter(action, request.scope, argument)
      case 'tickets.clearPlan': return this.clearPlan(request.scope)
      case 'tickets.solve': return await this.solve(ctx, store, request)
      case 'tickets.release': return await this.release(ctx, store, request)
      case 'tickets.triage': case 'tickets.estimate': return await this.triage(ctx, store, request, action === 'tickets.estimate')
      case 'tickets.cancelTriage': return this.cancelTriage(request.scope)
      case 'tickets.triageRaw': return await this.triageRaw(store, request.scope)
      case 'tickets.proposalLevel': return await this.proposalPick(store, request, 'level', argument)
      case 'tickets.proposalMode': return await this.proposalPick(store, request, 'mode', argument)
      case 'tickets.proposalEdit': return await this.proposalEdit(ctx, store, request)
      case 'tickets.proposalAccept': return await this.proposalAccept(ctx, store, request)
      case 'tickets.proposalAcceptAll': return await this.proposalAcceptAll(ctx, store, request)
      case 'tickets.proposalReject': return await this.proposalReject(store, request)
      case 'tickets.proposalUnaccept': return await this.proposalUnaccept(ctx, store, request)
      case 'tickets.proposalRetryWrite': return await this.proposalRetryWrite(ctx, store, request)
      case 'tickets.proposalAcceptNotReady': return await this.proposalNotReady(ctx, store, request, false)
      case 'tickets.proposalRetryNotReady': return await this.proposalNotReady(ctx, store, request, true)
      case 'tickets.proposalQueue': return await this.proposalQueue(ctx, store, request)
      case 'tickets.proposalRerun': return await this.proposalRerun(ctx, store, request)
      default: return { kind: 'refused', code: 'unknown-action', detail: `Unknown action ${request.actionId}` }
    }
  }

  async sections(ctx: SnapinContext, _values: SnapinKindValues,
    view: { scope: string | null; items: SnapinItemView[]; limit: number }): Promise<SnapinSection[]> {
    if (!this.runtime) return [{ kind: 'notice', tone: 'warning', text: 'The Tickets source is unavailable' }]
    const scope = view.scope
    const project = scope?.startsWith('project:') === true
    const proposalScope = scope?.startsWith('proposal:') === true
    if (scope !== null && scope !== 'trackers' && !project && !proposalScope)
      return [{ kind: 'notice', tone: 'error', text: `Unknown Tickets scope ${scope}` }]
    const { deps, store } = this.runtime
    const settings = deps.settings.read()
    const read = await store.read()
    const ui: TicketsUiState = read.ok ? read.document.ui : { source: 'all', showEmpty: false, tracker: null }
    const groups = read.ok ? read.document.groups : []
    const proposals = read.ok ? read.document.proposals : []
    const runs = read.ok ? read.document.runs : []
    const trackers = await this.overviewTrackers(ctx, settings)
    let sections: SnapinSection[]
    if (scope === 'trackers') {
      const draft = this.draft && !settings.trackers.some((tracker) => tracker.id === this.draft!.instance.id) ? this.draft : null
      const migration = new Map<string, TrackerMigrationState>(trackers.map((tracker) => [tracker.instance.id, {
        effortCount: this.effortCounts.get(tracker.instance.id) ?? StageLabelMigration.countInTickets(
          tracker.projects.filter(({ binding }) => binding.state === 'bound').flatMap(({ entry }) => entry.tickets)),
        running: this.migrating.has(tracker.instance.id),
        result: this.migrationResults.get(tracker.instance.id) ?? null,
      }]))
      sections = TrackersSections.of({ now: ctx.now(), trackers, kinds: deps.trackers.all(), selected: ui.tracker ?? trackers[0]?.instance.id ?? null, draft, migration })
    } else if (proposalScope) {
      const projectScope = TicketsSnapin.projectScopeOf(scope)!
      const found = TicketsSnapin.scoped(trackers, projectScope)
      // Items carry `project:<h>` as their scope, so a `proposal:<h>` view gets `view.items = []` from the manager; fall back to `ctx.items()`.
      const bindingItems = view.items.length > 0 ? view.items : ctx.items().filter((item) => item.scope === projectScope)
      sections = found ? ProposalSections.of({
        projectScope, ...found,
        proposal: proposals.find((entry) => entry.binding === projectScope) ?? null,
        groups: groups.filter((group) => group.binding === projectScope),
        items: bindingItems,
      }) : ProjectSections.gone()
    } else if (scope !== null) {
      const found = TicketsSnapin.scoped(trackers, scope)
      sections = found ? ProjectSections.of({ now: ctx.now(), scope, ...found, filter: this.filters.get(scope) ?? ProjectSections.emptyFilter(),
        groups: groups.filter((group) => group.binding === scope), items: view.items, limit: view.limit,
        triageRun: runs.find((run) => run.binding === scope) ?? null,
        proposal: proposals.find((entry) => entry.binding === scope) ?? null,
        sessionNumber: (sessionId) => ctx.sessions.snapshot().sessions.find((session) => session.sessionId === sessionId)?.titleParts.number ?? null })
        : ProjectSections.gone()
    } else sections = OverviewSections.of({ now: ctx.now(), ui, trackers, detections: trackers.length ? [] : await this.detections(deps),
      local: TicketsSnapin.localFacts(groups, view.items, proposals) })
    return read.ok ? sections : [{ kind: 'notice', tone: 'error', text: `Tickets state is unreadable: ${read.latched}` }, ...sections]
  }

  /** Per project scope: triaged tickets (from proposals and active groups) and tickets currently in a session. */
  static localFacts(groups: readonly TicketGroup[], items: readonly SnapinItemView[], proposals: readonly TriageProposal[] = []): Map<string, LocalFacts> {
    const facts = new Map<string, LocalFacts>()
    const triagedByBinding = new Map<string, Set<string>>()
    const addTriaged = (binding: string, key: string): void => {
      const set = triagedByBinding.get(binding) ?? new Set<string>()
      set.add(key)
      triagedByBinding.set(binding, set)
    }
    for (const proposal of proposals) {
      for (const group of proposal.groups)
        if (group.state !== 'rejected')
          for (const member of group.tickets) addTriaged(proposal.binding, TicketGroups.ticketKey(member.ref))
      for (const entry of proposal.notReady) addTriaged(proposal.binding, TicketGroups.ticketKey(entry.ticket.ref))
    }
    for (const group of groups) {
      if (!TicketGroups.active(group) || group.stage !== 'work') continue
      const own = facts.get(group.binding) ?? { triaged: 0, running: 0 }
      if (TicketStates.inSession(items.find((item) => item.key === group.key))) own.running += group.members.length
      facts.set(group.binding, own)
    }
    for (const [binding, set] of triagedByBinding) {
      const own = facts.get(binding) ?? { triaged: 0, running: 0 }
      own.triaged = set.size
      facts.set(binding, own)
    }
    return facts
  }

  private static scoped(trackers: readonly OverviewTracker[], scope: string): ScopedProject | null {
    for (const tracker of trackers)
      for (const { entry, binding } of tracker.projects)
        if (OverviewSections.projectScope(tracker.instance.id, entry.project.key) === scope)
          return binding.state === 'bound' ? { tracker, entry, binding } : null
    return null
  }

  /** The tracker and project key of a project scope, from the saved snapshots. */
  private async scopedOf(scope: string): Promise<{ instance: TrackerInstance; project: string } | null> {
    for (const instance of this.runtime!.deps.settings.read().trackers)
      for (const entry of (await this.snapshotOf(instance.id))?.projects ?? [])
        if (OverviewSections.projectScope(instance.id, entry.project.key) === scope) return { instance, project: entry.project.key }
    return null
  }

  private filter(action: string, scope: string | null, value: string | null): SnapinPressAnswer {
    if (scope === null || !scope.startsWith('project:')) return { kind: 'refused', code: 'refused', detail: 'Filters belong to a project tab' }
    if (value === null) return { kind: 'refused', code: 'invalid-value', detail: 'A filter needs a value' }
    const current = this.filters.get(scope) ?? ProjectSections.emptyFilter()
    switch (action) {
      case 'tickets.filterState': {
        const state = value === 'all' ? 'all' : TicketStates.filtersConst.find((filter) => filter === value)
        if (state === undefined) return { kind: 'refused', code: 'invalid-value', detail: `Unknown ticket state ${value}` }
        this.filters.set(scope, { ...current, state })
        break
      }
      case 'tickets.filterType': this.filters.set(scope, { ...current, type: value }); break
      case 'tickets.filterPriority': this.filters.set(scope, { ...current, priority: value }); break
      case 'tickets.search': this.filters.set(scope, { ...current, search: value.slice(0, 200) }); break
      default: throw new Error(`Unknown filter action ${action}`)
    }
    return { kind: 'done' }
  }

  private clearPlan(scope: string | null): SnapinPressAnswer {
    if (scope === null || !scope.startsWith('project:')) return { kind: 'refused', code: 'refused', detail: 'Filters belong to a project tab' }
    const current = this.filters.get(scope) ?? ProjectSections.emptyFilter()
    this.filters.set(scope, { ...current, plan: null })
    return { kind: 'done' }
  }

  /**
   * "Solve as one session…": without a value it answers the dialog (level, mode by D14 with its rule,
   * and a confirmation naming each blocked or waiting member); with one it creates the group in Work
   * and asks the manager to queue it.
   */
  private async solve(ctx: SnapinContext, store: TicketsStore, request: SnapinPressRequest): Promise<SnapinPressAnswer> {
    const settings = this.runtime!.deps.settings.read()
    const scope = request.scope
    const found = scope === null ? null : TicketsSnapin.scoped(await this.overviewTrackers(ctx, settings), scope)
    if (scope === null || !found) return { kind: 'refused', code: 'refused', detail: 'This project is no longer bound' }
    const read = await store.read()
    if (!read.ok) return { kind: 'refused', code: 'refused', detail: `Tickets state is unreadable: ${read.latched}` }
    const tickets = request.itemKeys.map((key) => found.entry.tickets.find((ticket) => ticket.ref.ticket === key))
    if (tickets.length === 0 || new Set(request.itemKeys).size !== request.itemKeys.length
      || tickets.some((ticket) => !ticket || TicketGroups.holding(read.document.groups, ticket.ref)))
      return { kind: 'refused', code: 'invalid-items', detail: 'The selected tickets are no longer selectable' }
    const chosen = tickets.filter((ticket): ticket is TrackerTicket => ticket !== undefined)
    const refs = chosen.map((ticket) => ticket.ref)
    const problems = chosen.flatMap((ticket) => {
      const short = ticket.number === null ? ticket.displayRef : `#${ticket.number}`
      const blockers = TicketsSnapin.blockersOutside(ticket, refs)
      return [...ticket.waiting !== null ? [{ ticket, text: `${short} is waiting/${ticket.waiting}` }] : [],
        ...blockers.length ? [{ ticket, text: `${short} is blocked by ${blockers.map((blocker) => ProjectSections.blockerText(blocker, ticket, found.tracker))
          .join(', ')}` }] : []]
    })
    const value = request.value
    if (typeof value !== 'object' || !('level' in value))
      return { kind: 'input', form: await this.solveForm(ctx, chosen, found, problems.map((problem) => problem.text)) }
    const level = value.level
    const mode = value.mode
    if (!TicketGroups.isLevel(level)) return { kind: 'refused', code: 'invalid-value', detail: 'Choose a level' }
    if (mode !== 'wt' && mode !== 'wc') return { kind: 'refused', code: 'invalid-value', detail: 'Choose WT or WC' }
    if (problems.length && value.confirm !== true)
      return { kind: 'refused', code: 'invalid-value', detail: `Confirm first: ${problems.map((problem) => problem.text).join('; ')}` }
    const created: { value: TicketGroup | { refused: string } } = { value: { refused: 'Tickets state could not be saved' } }
    const saved = await store.update((doc) => {
      const groups = TicketGroups.pruned(doc.groups, ctx.now())
      created.value = TicketGroups.create(groups, { tracker: found.tracker.instance.id, binding: scope,
        target: { categoryId: found.binding.target.categoryId, projectPath: found.binding.target.projectPath }, directory: found.binding.directory,
        tickets: chosen, level: level satisfies TicketLevel, mode: mode satisfies PassMode, origin: 'manual',
        confirmed: [...new Set(problems.map((problem) => TicketGroups.ticketKey(problem.ticket.ref)))] })
      const value = created.value
      return 'refused' in value ? doc : { ...doc, groups: [...groups, value] }
    })
    const answer = created.value
    if ('refused' in answer) return { kind: 'refused', code: 'invalid-items', detail: answer.refused }
    if (!saved) return { kind: 'refused', code: 'refused', detail: 'Tickets state could not be saved' }
    return { kind: 'done', enqueue: [answer.key] }
  }

  private async solveForm(ctx: SnapinContext, tickets: TrackerTicket[], found: ScopedProject, problems: string[]): Promise<SnapinForm> {
    const levels = [...new Set(tickets.flatMap((ticket) => TicketGroups.trackerLevel(ticket) ?? []))]
    const { mode, rule } = await TicketsSnapin.defaultMode(ctx, found.binding.directory)
    const fields: SnapinFormField[] = [
      { kind: 'note', id: 'tickets', label: 'Tickets',
        text: tickets.map((ticket) => `${ticket.number === null ? ticket.displayRef : `#${ticket.number}`} ${ticket.title}`).join('\n') },
      { kind: 'select', id: 'level', label: 'Level', value: levels.length === 1 ? levels[0] : '', required: true,
        options: TicketGroups.levelsConst.map((entry) => ({ value: entry, label: TicketGroups.levelLabel(entry) })) },
      { kind: 'select', id: 'mode', label: 'Mode', value: mode,
        options: [{ value: 'wt', label: 'WT (own worktree)' }, { value: 'wc', label: 'WC (project working copy)' }] },
      { kind: 'note', id: 'rule', label: mode.toUpperCase(), text: rule },
    ]
    if (problems.length) fields.push({ kind: 'note', id: 'problems', label: 'Needs confirmation', text: problems.join('\n'), tone: 'attention' },
      { kind: 'toggle', id: 'confirm', label: `Start anyway: ${problems.join('; ')}`, value: false })
    return { title: `Solve ${tickets.length} ticket${tickets.length === 1 ? '' : 's'} as one session`, submit: 'Solve', fields }
  }

  private static async defaultMode(ctx: SnapinContext, projectPath: string): Promise<{ mode: PassMode; rule: string }> {
    const versioning = ctx.sessions.versioningMode()
    switch (versioning) {
      case 'checkpoints': {
        const url = await ctx.svn.urlOf(projectPath).catch(() => null)
        return url?.ok
          ? { mode: 'wt', rule: 'the project is an SVN working copy, so the session gets its own worktree' }
          : { mode: 'wc', rule: 'the project answers no SVN URL, so the session works in the project itself' }
      }
      case 'git': return { mode: 'wc', rule: 'versioning mode Git has no SVN worktrees' }
      default: throw new Error(`Unknown versioning mode ${String(versioning satisfies never)}`)
    }
  }

  /**
   * "Use LLM to decide…" (header) and "Estimate level (LLM)" (selection): without a value answers
   * the triage dialog; with one validates profile/model and starts the background triage job (U16).
   */
  private async triage(ctx: SnapinContext, store: TicketsStore, request: SnapinPressRequest, fromSelection: boolean): Promise<SnapinPressAnswer> {
    const { deps, triage } = this.runtime!
    if (triage === null) return { kind: 'refused', code: 'refused', detail: 'LLM triage is not available in this client' }
    const scope = request.scope
    const settings = deps.settings.read()
    const found = scope === null ? null : TicketsSnapin.scoped(await this.overviewTrackers(ctx, settings), scope)
    if (scope === null || !found) return { kind: 'refused', code: 'refused', detail: 'This project is no longer bound' }
    if (triage.isRunning(scope)) return { kind: 'refused', code: 'refused', detail: 'a triage of this project is running' }
    const read = await store.read()
    if (!read.ok) return { kind: 'refused', code: 'refused', detail: `Tickets state is unreadable: ${read.latched}` }

    const groups = read.document.groups.filter((group) => group.binding === scope)
    const proposal = read.document.proposals.find((entry) => entry.binding === scope) ?? null
    const filter = this.filters.get(scope) ?? ProjectSections.emptyFilter()
    const rows = ProjectSections.rowsOf(found.entry.tickets, found.tracker.kind.capabilities.priority?.values ?? null, groups, ctx.items(), proposal)
    const readyTickets = rows.filter((row) => row.state === 'ready').map((row) => row.ticket)
    const filteredTickets = rows
      .filter((row) => !row.group && ProjectSections.matches(row.ticket, filter)
        && (filter.state === 'all' || TicketStates.filterOf(row.state) === filter.state))
      .map((row) => row.ticket)
    const selectedSet = new Set(request.itemKeys)
    const selectedTickets = rows.filter((row) => !row.group && selectedSet.has(row.ticket.ref.ticket)).map((row) => row.ticket)

    const value = request.value
    if (typeof value !== 'object' || !('set' in value)) {
      const previous = read.document.runs.find((run) => run.binding === scope)
      const defaultSet = fromSelection && selectedTickets.length > 0 ? 'selection' : readyTickets.length > 0 ? 'ready' : 'filtered'
      return { kind: 'input', form: TicketsSnapin.triageForm({
        title: fromSelection ? 'Estimate level (LLM)' : 'Use LLM to decide',
        defaultSet,
        defaultProfile: previous?.profile ?? 'claude',
        defaultModel: previous?.model ?? '',
        counts: { ready: readyTickets.length, filtered: filteredTickets.length, selection: selectedTickets.length },
      }) }
    }

    const setChoice = value.set
    let chosen: TrackerTicket[]
    switch (setChoice) {
      case 'ready': chosen = readyTickets; break
      case 'filtered': chosen = filteredTickets; break
      case 'selection': chosen = selectedTickets; break
      default: return { kind: 'refused', code: 'invalid-value', detail: 'Choose a ticket set' }
    }
    const profileValue = value.profile
    if (profileValue !== 'claude' && profileValue !== 'codex')
      return { kind: 'refused', code: 'invalid-value', detail: 'Choose profile Claude or Codex' }
    const profile: TriageProfile = profileValue
    const rawModel = typeof value.model === 'string' ? value.model.trim() : ''
    let model: string | null = null
    if (rawModel !== '') {
      if (AgentModels.optionOf(profile, rawModel) === undefined)
        return { kind: 'refused', code: 'invalid-value', detail: `Model ${rawModel} does not belong to profile ${ProjectSections.profileLabel(profile)}` }
      model = rawModel
    }
    const tracker = deps.trackers.open(found.tracker.instance)
    if (!tracker) return { kind: 'refused', code: 'refused', detail: `Unknown tracker kind ${found.tracker.instance.kind}` }
    const activeGroups = groups.filter((group) => TicketGroups.active(group))
    const lockedGroups: TriageLockedGroup[] = activeGroups.map((group) => ({
      title: group.title, position: group.position, level: group.level, mode: group.mode,
      members: group.members.map((member) => ({ displayRef: member.displayRef, title: member.title })),
    }))
    const lockedTicketKeys = new Set(activeGroups.flatMap((group) => group.members.map((member) => TicketGroups.ticketKey(member.ref))))
    const defaultMode = await TicketsSnapin.defaultMode(ctx, found.binding.directory)
    return await triage.start({
      scope, trackerId: found.tracker.instance.id, projectKey: found.entry.project.key,
      projectPath: found.binding.directory, tracker, defaultMode, lockedGroups, lockedTicketKeys,
    }, { tickets: chosen.map((ticket) => ticket.ref), profile, model }, ctx)
  }

  private cancelTriage(scope: string | null): SnapinPressAnswer {
    if (scope === null || !scope.startsWith('project:')) return { kind: 'refused', code: 'refused', detail: 'Triage belongs to a project tab' }
    if (this.runtime!.triage === null) return { kind: 'refused', code: 'refused', detail: 'LLM triage is not available in this client' }
    return this.runtime!.triage.cancel(scope)
  }

  private async triageRaw(store: TicketsStore, scope: string | null): Promise<SnapinPressAnswer> {
    if (scope === null || !scope.startsWith('project:')) return { kind: 'refused', code: 'refused', detail: 'Triage belongs to a project tab' }
    const read = await store.read()
    if (!read.ok) return { kind: 'refused', code: 'refused', detail: `Tickets state is unreadable: ${read.latched}` }
    const run = read.document.runs.find((entry) => entry.binding === scope)
    if (!run) return { kind: 'refused', code: 'refused', detail: 'No triage output is stored for this project' }
    return {
      kind: 'input',
      form: {
        title: 'Triage raw output',
        submit: null,
        fields: [{ kind: 'note', id: 'raw', label: 'Raw output', text: run.rawOutput || 'No raw output was captured.' }],
      },
    }
  }

  private static triageForm(input: {
    title: string
    defaultSet: 'ready' | 'filtered' | 'selection'
    defaultProfile: TriageProfile
    defaultModel: string
    counts: { ready: number; filtered: number; selection: number }
  }): SnapinForm {
    const modelOptions = [
      { value: '', label: 'profile default' },
      ...AgentModels.optionsFor('claude').map((option) => ({ value: option.id, label: `Claude · ${option.label}` })),
      ...AgentModels.optionsFor('codex').map((option) => ({ value: option.id, label: `Codex · ${option.label}` })),
    ]
    const validDefaultModel = modelOptions.some((option) => option.value === input.defaultModel) ? input.defaultModel : ''
    const fields: SnapinFormField[] = [
      {
        kind: 'select', id: 'set', label: 'Tickets', value: input.defaultSet,
        options: [
          { value: 'ready', label: `Ready, not yet triaged (${input.counts.ready})` },
          { value: 'filtered', label: `Current filter (${input.counts.filtered})` },
          { value: 'selection', label: `Current selection (${input.counts.selection})` },
        ],
      },
      {
        kind: 'select', id: 'profile', label: 'Profile', value: input.defaultProfile,
        options: [{ value: 'claude', label: 'Claude' }, { value: 'codex', label: 'Codex' }],
      },
      { kind: 'note', id: 'account', label: 'Account', text: 'account: chosen by Jamat (background)' },
      { kind: 'select', id: 'model', label: 'Model', value: validDefaultModel, options: modelOptions },
      {
        kind: 'note', id: 'inputs', label: 'Input sent',
        text: 'Text only (no tools): up to 40 tickets (title, body ≤ 3,000 chars, labels, priority, dependencies, last 5 comments ≤ 800 chars each), project CLAUDE.md and README.md (≤ 8,000 chars each), and locked groups.',
      },
    ]
    return { title: input.title, submit: 'Run triage', fields }
  }

  /**
   * Release tickets of a group whose newest attempt ended: the group reads ready to start again. A WC
   * attempt that ended without a result still holds its lease, so the manager releases that too.
   */
  private async release(ctx: SnapinContext, store: TicketsStore, request: SnapinPressRequest): Promise<SnapinPressAnswer> {
    const key = request.itemKeys[0]
    const group = request.itemKeys.length === 1 ? await this.groupOf(key) : undefined
    if (!group) return { kind: 'refused', code: 'invalid-items', detail: 'The group is no longer listed' }
    const read = await store.read()
    const items = ctx.items()
    const item = items.find((entry) => entry.key === key)
    const state = TicketStates.group(group, item, read.ok ? read.document.groups : [group], items)
    switch (state) {
      case 'ended': case 'launch-failed': break
      case 'running': case 'waiting-for-you': case 'blocked': case 'review':
        return { kind: 'refused', code: 'refused', detail: 'The worker session is still open: close the worker session first' }
      case 'ready-to-start': case 'waits-for-group': case 'queued': case 'held': case 'done':
        return { kind: 'refused', code: 'refused', detail: 'Release tickets applies to a group whose session ended' }
      default: throw new Error(`Unknown group state ${String(state satisfies never)}`)
    }
    const attemptId = item?.attemptId
    if (attemptId === undefined) return { kind: 'refused', code: 'invalid-items', detail: 'The group has no attempt to release' }
    const released = await this.releaseGroup(ctx, group, attemptId)
    if (!released.ok) return { kind: 'refused', code: 'refused', detail: released.detail }
    return { kind: 'done', ...(item?.mode === 'wc' && state === 'ended' ? { release: [key] } : {}) }
  }

  private async groupOf(key: string): Promise<TicketGroup | undefined> {
    const read = await this.runtime!.store.read()
    return read.ok ? read.document.groups.find((group) => group.key === key) : undefined
  }

  /** The tracker instance named by the group's first member; the source issued that ref with the instance id. */
  private trackerOf(group: TicketGroup): { instance: TrackerInstance; kind: TrackerKind; tracker: TicketTracker } | { hold: string } {
    const id = group.members[0].ref.tracker
    const instance = this.runtime!.deps.settings.read().trackers.find((tracker) => tracker.id === id)
    if (!instance) return { hold: `tracker ${id} is no longer connected` }
    const kind = this.runtime!.deps.trackers.kind(instance.kind)
    const tracker = kind ? kind.open(instance) : null
    return kind && tracker ? { instance, kind, tracker } : { hold: `tracker ${id} has the unknown kind ${instance.kind}` }
  }

  private static projectScopeOf(scope: string | null): string | null {
    if (scope === null) return null
    if (scope.startsWith('project:')) return scope
    if (scope.startsWith('proposal:')) return `project:${scope.slice('proposal:'.length)}`
    return null
  }

  private async proposalPick(store: TicketsStore, request: SnapinPressRequest, field: 'level' | 'mode', value: string | null): Promise<SnapinPressAnswer> {
    const projectScope = request.scope?.startsWith('proposal:') ? TicketsSnapin.projectScopeOf(request.scope) : null
    if (projectScope === null) return { kind: 'refused', code: 'refused', detail: 'Proposal actions belong to a proposal tab' }
    const groupId = request.itemKeys[0]
    if (request.itemKeys.length !== 1 || !groupId) return { kind: 'refused', code: 'invalid-items', detail: 'Choose one proposal group' }
    let refusal: SnapinPressAnswer | null = null
    const saved = await store.update((doc) => {
      const proposal = doc.proposals.find((entry) => entry.binding === projectScope)
      if (!proposal) {
        refusal = { kind: 'refused', code: 'refused', detail: 'No proposal is stored for this project' }
        return doc
      }
      const next = field === 'level' ? TicketProposals.setLevel(proposal, groupId, value) : TicketProposals.setMode(proposal, groupId, value)
      if (!next.ok) {
        refusal = { kind: 'refused', code: next.code, detail: next.detail }
        return doc
      }
      return { ...doc, proposals: doc.proposals.map((entry) => entry.binding === projectScope ? next.proposal : entry) }
    })
    if (refusal !== null) return refusal
    return saved ? { kind: 'done' } : { kind: 'refused', code: 'refused', detail: 'Tickets state could not be saved' }
  }

  private async proposalEdit(ctx: SnapinContext, store: TicketsStore, request: SnapinPressRequest): Promise<SnapinPressAnswer> {
    const projectScope = request.scope?.startsWith('proposal:') ? TicketsSnapin.projectScopeOf(request.scope) : null
    if (projectScope === null) return { kind: 'refused', code: 'refused', detail: 'Proposal actions belong to a proposal tab' }
    const groupId = request.itemKeys[0]
    if (request.itemKeys.length !== 1 || !groupId) return { kind: 'refused', code: 'invalid-items', detail: 'Choose one proposal group' }
    const found = TicketsSnapin.scoped(await this.overviewTrackers(ctx, this.runtime!.deps.settings.read()), projectScope)
    if (!found) return { kind: 'refused', code: 'refused', detail: 'This project is no longer bound' }
    const read = await store.read()
    if (!read.ok) return { kind: 'refused', code: 'refused', detail: `Tickets state is unreadable: ${read.latched}` }
    const proposal = read.document.proposals.find((entry) => entry.binding === projectScope)
    if (!proposal) return { kind: 'refused', code: 'refused', detail: 'No proposal is stored for this project' }
    const value = request.value
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      const form = TicketProposals.editForm(proposal, groupId)
      return form.ok ? { kind: 'input', form: form.form } : { kind: 'refused', code: form.code, detail: form.detail }
    }
    let refusal: SnapinPressAnswer | null = null
    const saved = await store.update((doc) => {
      const result = TicketProposals.applyEdit(doc, projectScope, groupId, value, found.entry.tickets)
      if (!result.ok) {
        refusal = { kind: 'refused', code: result.code, detail: result.detail }
        return doc
      }
      return result.doc
    })
    if (refusal !== null) return refusal
    return saved ? { kind: 'done' } : { kind: 'refused', code: 'refused', detail: 'Tickets state could not be saved' }
  }

  private async proposalAccept(ctx: SnapinContext, store: TicketsStore, request: SnapinPressRequest): Promise<SnapinPressAnswer> {
    const projectScope = request.scope?.startsWith('proposal:') ? TicketsSnapin.projectScopeOf(request.scope) : null
    if (projectScope === null) return { kind: 'refused', code: 'refused', detail: 'Proposal actions belong to a proposal tab' }
    const groupId = request.itemKeys[0]
    if (request.itemKeys.length !== 1 || !groupId) return { kind: 'refused', code: 'invalid-items', detail: 'Choose one proposal group' }
    const { deps, writeBack } = this.runtime!
    const found = TicketsSnapin.scoped(await this.overviewTrackers(ctx, deps.settings.read()), projectScope)
    if (!found) return { kind: 'refused', code: 'refused', detail: 'This project is no longer bound' }
    const target = { categoryId: found.binding.target.categoryId, projectPath: found.binding.target.projectPath }
    const writing = WriteBack.writesEnabled(found.tracker.instance, found.tracker.kind)
    let refusal: SnapinPressAnswer | null = null
    let accepted: { group: TicketGroup; proposal: TriageProposal } | null = null
    const saved = await store.update((doc) => {
      const pruned = { ...doc, groups: TicketGroups.pruned(doc.groups, ctx.now()) }
      const result = TicketProposals.accept(pruned, projectScope, groupId, target, found.tracker.instance.id, found.entry.tickets,
        writing ? 'pending' : 'off', found.binding.directory)
      if (!result.ok) {
        refusal = { kind: 'refused', code: result.code, detail: result.detail }
        return doc
      }
      accepted = { group: result.group, proposal: result.proposal }
      return result.doc
    })
    if (refusal !== null) return refusal
    if (!saved || accepted === null) return { kind: 'refused', code: 'refused', detail: 'Tickets state could not be saved' }
    if (writing) {
      const tracker = deps.trackers.open(found.tracker.instance)
      if (tracker) writeBack.scheduleGroup({ ...(accepted as { group: TicketGroup; proposal: TriageProposal }),
        instance: found.tracker.instance, kind: found.tracker.kind, tracker, ctx })
    }
    return { kind: 'done' }
  }

  private async proposalAcceptAll(ctx: SnapinContext, store: TicketsStore, request: SnapinPressRequest): Promise<SnapinPressAnswer> {
    const projectScope = request.scope?.startsWith('proposal:') ? TicketsSnapin.projectScopeOf(request.scope) : null
    if (projectScope === null) return { kind: 'refused', code: 'refused', detail: 'Proposal actions belong to a proposal tab' }
    const { deps, writeBack } = this.runtime!
    const found = TicketsSnapin.scoped(await this.overviewTrackers(ctx, deps.settings.read()), projectScope)
    if (!found) return { kind: 'refused', code: 'refused', detail: 'This project is no longer bound' }
    const target = { categoryId: found.binding.target.categoryId, projectPath: found.binding.target.projectPath }
    const writing = WriteBack.writesEnabled(found.tracker.instance, found.tracker.kind)
    let refusal: SnapinPressAnswer | null = null
    let accepted: { groups: TicketGroup[]; proposal: TriageProposal } | null = null
    const saved = await store.update((doc) => {
      const pruned = { ...doc, groups: TicketGroups.pruned(doc.groups, ctx.now()) }
      const result = TicketProposals.acceptAll(pruned, projectScope, target, found.tracker.instance.id, found.entry.tickets,
        writing ? 'pending' : 'off', found.binding.directory)
      if (!result.ok) {
        refusal = { kind: 'refused', code: result.code, detail: result.detail }
        return doc
      }
      accepted = { groups: result.accepted, proposal: result.proposal }
      return result.doc
    })
    if (refusal !== null) return refusal
    if (!saved || accepted === null) return { kind: 'refused', code: 'refused', detail: 'Tickets state could not be saved' }
    if (writing) {
      const tracker = deps.trackers.open(found.tracker.instance)
      if (tracker) {
        const done = accepted as { groups: TicketGroup[]; proposal: TriageProposal }
        for (const group of done.groups)
          writeBack.scheduleGroup({ group, proposal: done.proposal, instance: found.tracker.instance, kind: found.tracker.kind, tracker, ctx })
      }
    }
    return { kind: 'done' }
  }

  private async proposalReject(store: TicketsStore, request: SnapinPressRequest): Promise<SnapinPressAnswer> {
    const projectScope = request.scope?.startsWith('proposal:') ? TicketsSnapin.projectScopeOf(request.scope) : null
    if (projectScope === null) return { kind: 'refused', code: 'refused', detail: 'Proposal actions belong to a proposal tab' }
    const groupId = request.itemKeys[0]
    if (request.itemKeys.length !== 1 || !groupId) return { kind: 'refused', code: 'invalid-items', detail: 'Choose one proposal group' }
    let refusal: SnapinPressAnswer | null = null
    const saved = await store.update((doc) => {
      const result = TicketProposals.reject(doc, projectScope, groupId)
      if (!result.ok) {
        refusal = { kind: 'refused', code: result.code, detail: result.detail }
        return doc
      }
      return result.doc
    })
    if (refusal !== null) return refusal
    return saved ? { kind: 'done' } : { kind: 'refused', code: 'refused', detail: 'Tickets state could not be saved' }
  }

  private async proposalUnaccept(ctx: SnapinContext, store: TicketsStore, request: SnapinPressRequest): Promise<SnapinPressAnswer> {
    const projectScope = request.scope?.startsWith('proposal:') ? TicketsSnapin.projectScopeOf(request.scope) : null
    if (projectScope === null) return { kind: 'refused', code: 'refused', detail: 'Proposal actions belong to a proposal tab' }
    const groupId = request.itemKeys[0]
    if (request.itemKeys.length !== 1 || !groupId) return { kind: 'refused', code: 'invalid-items', detail: 'Choose one proposal group' }
    const { deps, writeBack } = this.runtime!
    const items = ctx.items()
    let refusal: SnapinPressAnswer | null = null
    let removed: TicketGroup | null = null
    const saved = await store.update((doc) => {
      const result = TicketProposals.unaccept(doc, projectScope, groupId, items)
      if (!result.ok) {
        refusal = { kind: 'refused', code: result.code, detail: result.detail }
        return doc
      }
      removed = result.removed
      return result.doc
    })
    if (refusal !== null) return refusal
    if (!saved) return { kind: 'refused', code: 'refused', detail: 'Tickets state could not be saved' }
    ctx.invalidate()
    if (removed !== null) {
      const group: TicketGroup = removed
      const instance = deps.settings.read().trackers.find((entry) => entry.id === group.members[0]!.ref.tracker)
      const kind = instance ? deps.trackers.kind(instance.kind) : null
      const tracker = instance ? deps.trackers.open(instance) : null
      if (instance && kind && tracker && WriteBack.writesEnabled(instance, kind))
        writeBack.scheduleWithdraw({ group, instance, kind, tracker, ctx })
    }
    return { kind: 'done' }
  }

  private async proposalRetryWrite(ctx: SnapinContext, store: TicketsStore, request: SnapinPressRequest): Promise<SnapinPressAnswer> {
    const projectScope = request.scope?.startsWith('proposal:') ? TicketsSnapin.projectScopeOf(request.scope) : null
    if (projectScope === null) return { kind: 'refused', code: 'refused', detail: 'Proposal actions belong to a proposal tab' }
    const groupId = request.itemKeys[0]
    if (request.itemKeys.length !== 1 || !groupId) return { kind: 'refused', code: 'invalid-items', detail: 'Choose one proposal group' }
    const { deps, writeBack } = this.runtime!
    const found = TicketsSnapin.scoped(await this.overviewTrackers(ctx, deps.settings.read()), projectScope)
    if (!found) return { kind: 'refused', code: 'refused', detail: 'This project is no longer bound' }
    if (!WriteBack.writesEnabled(found.tracker.instance, found.tracker.kind))
      return { kind: 'refused', code: 'refused', detail: 'Tracker writing is off for this tracker' }
    let refusal: SnapinPressAnswer | null = null
    let retried: { group: TicketGroup; proposal: TriageProposal; failedTickets: string[] } | null = null
    const saved = await store.update((doc) => {
      const result = TicketProposals.retryWrite(doc, projectScope, groupId)
      if (!result.ok) {
        refusal = { kind: 'refused', code: result.code, detail: result.detail }
        return doc
      }
      retried = { group: result.group, proposal: result.proposal, failedTickets: result.failedTickets }
      return result.doc
    })
    if (refusal !== null) return refusal
    if (!saved || retried === null) return { kind: 'refused', code: 'refused', detail: 'Tickets state could not be saved' }
    const tracker = deps.trackers.open(found.tracker.instance)
    if (tracker) {
      const item = retried as { group: TicketGroup; proposal: TriageProposal; failedTickets: string[] }
      writeBack.scheduleGroup({
        group: item.group, proposal: item.proposal, instance: found.tracker.instance, kind: found.tracker.kind, tracker, ctx,
        onlyTickets: new Set(item.failedTickets),
      })
    }
    return { kind: 'done' }
  }

  private async proposalNotReady(ctx: SnapinContext, store: TicketsStore, request: SnapinPressRequest, retryOnly: boolean): Promise<SnapinPressAnswer> {
    const projectScope = request.scope?.startsWith('proposal:') ? TicketsSnapin.projectScopeOf(request.scope) : null
    if (projectScope === null) return { kind: 'refused', code: 'refused', detail: 'Proposal actions belong to a proposal tab' }
    const ticketId = request.itemKeys[0]
    if (request.itemKeys.length !== 1 || !ticketId) return { kind: 'refused', code: 'invalid-items', detail: 'Choose one not-ready ticket' }
    const { deps, writeBack } = this.runtime!
    const found = TicketsSnapin.scoped(await this.overviewTrackers(ctx, deps.settings.read()), projectScope)
    if (!found) return { kind: 'refused', code: 'refused', detail: 'This project is no longer bound' }
    const writing = found.tracker.instance.writeTriage && found.tracker.kind.capabilities.write.comment
    if (retryOnly && !writing) return { kind: 'refused', code: 'refused', detail: 'Tracker writing is off for this tracker' }
    let refusal: SnapinPressAnswer | null = null
    let entry: TriageProposal['notReady'][number] | null = null
    const saved = await store.update((doc) => {
      const result = TicketProposals.acceptNotReady(doc, projectScope, ticketId, writing ? 'pending' : 'off', retryOnly)
      if (!result.ok) {
        refusal = { kind: 'refused', code: result.code, detail: result.detail }
        return doc
      }
      entry = result.entry
      return result.doc
    })
    if (refusal !== null) return refusal
    if (!saved || entry === null) return { kind: 'refused', code: 'refused', detail: 'Tickets state could not be saved' }
    if (writing) {
      const tracker = deps.trackers.open(found.tracker.instance)
      if (tracker)
        writeBack.scheduleNotReady({ binding: projectScope, entry, instance: found.tracker.instance, kind: found.tracker.kind, tracker, ctx })
    }
    return { kind: 'done' }
  }

  private async proposalQueue(ctx: SnapinContext, store: TicketsStore, request: SnapinPressRequest): Promise<SnapinPressAnswer> {
    const projectScope = request.scope?.startsWith('proposal:') ? TicketsSnapin.projectScopeOf(request.scope) : null
    if (projectScope === null) return { kind: 'refused', code: 'refused', detail: 'Proposal actions belong to a proposal tab' }
    let refusal: SnapinPressAnswer | null = null
    let enqueue: string[] = []
    const saved = await store.update((doc) => {
      const result = TicketProposals.queueAccepted(doc, projectScope)
      if (!result.ok) {
        refusal = { kind: 'refused', code: result.code, detail: result.detail }
        return doc
      }
      enqueue = result.enqueue
      return result.doc
    })
    if (refusal !== null) return refusal
    if (!saved) return { kind: 'refused', code: 'refused', detail: 'Tickets state could not be saved' }
    ctx.invalidate()
    return enqueue.length > 0 ? { kind: 'done', enqueue } : { kind: 'done' }
  }

  private async proposalRerun(ctx: SnapinContext, store: TicketsStore, request: SnapinPressRequest): Promise<SnapinPressAnswer> {
    const { deps, triage } = this.runtime!
    if (triage === null) return { kind: 'refused', code: 'refused', detail: 'LLM triage is not available in this client' }
    const projectScope = request.scope?.startsWith('proposal:') ? TicketsSnapin.projectScopeOf(request.scope) : null
    if (projectScope === null) return { kind: 'refused', code: 'refused', detail: 'Proposal actions belong to a proposal tab' }
    const found = TicketsSnapin.scoped(await this.overviewTrackers(ctx, deps.settings.read()), projectScope)
    if (!found) return { kind: 'refused', code: 'refused', detail: 'This project is no longer bound' }
    if (triage.isRunning(projectScope)) return { kind: 'refused', code: 'refused', detail: 'a triage of this project is running' }
    const read = await store.read()
    if (!read.ok) return { kind: 'refused', code: 'refused', detail: `Tickets state is unreadable: ${read.latched}` }
    const proposal = read.document.proposals.find((entry) => entry.binding === projectScope)
    if (!proposal) return { kind: 'refused', code: 'refused', detail: 'No proposal is stored for this project' }
    const groups = read.document.groups.filter((group) => group.binding === projectScope)
    const targetTickets = TicketProposals.unacceptedTickets(found.entry.tickets, groups)
    if (targetTickets.length === 0) return { kind: 'refused', code: 'refused', detail: 'No unaccepted or not-triaged tickets remain to triage' }
    const value = request.value
    if (typeof value !== 'object' || value === null || !('confirm' in value))
      return { kind: 'input', form: TicketProposals.rerunForm(proposal, targetTickets.length) }
    if (value.confirm !== true)
      return { kind: 'refused', code: 'invalid-value', detail: 'Confirm to discard the unaccepted proposal and re-run triage' }
    const tracker = deps.trackers.open(found.tracker.instance)
    if (!tracker) return { kind: 'refused', code: 'refused', detail: `Unknown tracker kind ${found.tracker.instance.kind}` }
    const activeGroups = groups.filter((group) => TicketGroups.active(group))
    const lockedGroups: TriageLockedGroup[] = activeGroups.map((group) => ({
      title: group.title, position: group.position, level: group.level, mode: group.mode,
      members: group.members.map((member) => ({ displayRef: member.displayRef, title: member.title })),
    }))
    const lockedTicketKeys = new Set(activeGroups.flatMap((group) => group.members.map((member) => TicketGroups.ticketKey(member.ref))))
    const defaultMode = await TicketsSnapin.defaultMode(ctx, found.binding.directory)
    return await triage.start({
      scope: projectScope, trackerId: found.tracker.instance.id, projectKey: found.entry.project.key,
      projectPath: found.binding.directory, tracker, defaultMode, lockedGroups, lockedTicketKeys,
    }, { tickets: targetTickets.map((ticket) => ticket.ref), profile: proposal.profile, model: proposal.model }, ctx)
  }

  private async afterTitles(group: TicketGroup): Promise<string[]> {
    const read = await this.runtime!.store.read()
    const groups = read.ok ? read.document.groups : []
    return group.after.flatMap((key) => groups.filter((other) => other.key === key).map((other) => other.title))
  }

  private async triageReason(group: TicketGroup): Promise<string> {
    if (group.origin === 'manual') return 'Selected by hand as one session'
    const read = await this.runtime!.store.read()
    if (!read.ok) return ''
    const proposal = read.document.proposals.find((entry) => entry.binding === group.binding)
    const found = proposal?.groups.find((entry) => entry.groupKey === group.key || entry.id === group.proposalGroup)
    return found?.originalReason ?? found?.reason ?? ''
  }

  /** The open blockers of a ticket that are not members of the same group. */
  static blockersOutside(ticket: TrackerTicket, members: readonly TicketRef[]): TicketRef[] {
    return ticket.blockedBy.filter((blocker) => !members.some((member) => TicketGroups.sameRef(member, blocker)))
  }

  private static reasonOf(ticket: TrackerTicket, members: readonly TicketRef[]): string {
    if (ticket.waiting !== null) return `is waiting/${ticket.waiting}`
    const count = TicketsSnapin.blockersOutside(ticket, members).length
    return `is blocked by ${count} open ticket${count === 1 ? '' : 's'} outside the group`
  }

  /** The stage's Finish action is seeded only where the tracker will run it: writing on and the write it needs offered. */
  private static finishRuns(instance: TrackerInstance, kind: TrackerKind, group: TicketGroup): boolean {
    if (!instance.writeTriage) return false
    switch (group.workStage) {
      case 'implement': return kind.capabilities.write.close
      case 'plan': case 'plan-coop': return kind.capabilities.write.stage
      default: throw new Error(`Unknown ticket stage ${String(group.workStage satisfies never)}`)
    }
  }

  /** The post-action of a stage's Finish (D8): an implement session closes its tickets, a plan session moves them to implement. */
  static finishActionOf(group: Pick<TicketGroup, 'workStage'>, open: readonly Pick<TrackerTicket, 'ref' | 'number' | 'displayRef'>[],
    session: string): CommitAction {
    const tickets = open.map((ticket) => ({ ...ticket.ref }))
    const names = open.map((ticket) => ticket.number === null ? ticket.displayRef : `#${ticket.number}`).join(', ')
    switch (group.workStage) {
      case 'implement': return { id: 'ticket-close', kind: TicketCloseAction.kindConst, title: `Close ${names}`,
        payload: { tickets, comment: `Done in the Jamat ticket session ${session}.` } }
      case 'plan': case 'plan-coop': return { id: 'ticket-stage', kind: TicketStageAction.kindConst, title: `Move ${names} to implement`,
        payload: { tickets, stage: 'implement' } }
      default: throw new Error(`Unknown ticket stage ${String(group.workStage satisfies never)}`)
    }
  }

  /** The tickets pass brief (`work.kind: tickets`) the worker reads; `key` is the ref a close action names. */
  static brief(group: TicketGroup, open: TrackerTicket[], instance: TrackerInstance, after: string[], reason?: string, assigned = false,
    spec?: ResolvedWorkSpec): PassBrief['work'] {
    return { kind: 'tickets', schema: 1, level: group.level, stage: group.workStage, depth: group.depth,
      ...spec ? { plan: spec.plan } : {}, title: group.title, position: group.position, after,
      reason: reason ?? (group.origin === 'manual' ? 'Selected by hand as one session' : ''),
      tracker: { id: instance.id, adapter: instance.kind, title: instance.label, assigned },
      tickets: open.map((ticket) => ({ ref: ticket.displayRef, url: ticket.url, title: ticket.title, number: ticket.number, key: ticket.ref })) }
  }

  private async overviewTrackers(ctx: SnapinContext, settings: TicketsSettings): Promise<OverviewTracker[]> {
    const { deps } = this.runtime!
    const known = settings.trackers.flatMap((instance) => {
      const kind = deps.trackers.kind(instance.kind)
      return kind ? [{ instance, kind }] : []
    })
    const snapshots = await Promise.all(known.map(({ instance }) => this.snapshotOf(instance.id)))
    const bindings = await this.bindingsOf(ctx, settings, known.map(({ instance }, index) => ({ instance, snapshot: snapshots[index] })))
    return known.map(({ instance, kind }, index) => {
      const snapshot = snapshots[index]
      const resolved = bindings.get(instance.id)
      return { instance, kind, snapshot, fetching: this.fetching.has(instance.id),
        projects: (snapshot?.projects ?? []).flatMap((entry) => {
          const binding = resolved?.get(entry.project.key)
          return binding ? [{ entry, binding }] : []
        }) }
    })
  }

  /**
   * Bindings change only with a new snapshot or new manual bindings, so they are resolved once per such
   * change; views composed meanwhile share the resolution in flight.
   */
  private bindingsOf(ctx: SnapinContext, settings: TicketsSettings,
    trackers: { instance: TrackerInstance; snapshot: TrackerSnapshot | null }[]): Promise<Map<string, Map<string, Binding>>> {
    const key = JSON.stringify([settings.bindings, trackers.map(({ instance, snapshot }) => [instance.id, snapshot?.fetchedAt ?? null,
      snapshot?.projects.map((entry) => entry.project.key) ?? []])])
    if (this.bindings?.key === key) return this.bindings.value
    const binder = this.binder ??= new TicketBinder({ projects: ctx.projects, svn: ctx.svn })
    const value = (async () => {
      const resolved = new Map<string, Map<string, Binding>>()
      // One project after another: the binder's caches are filled by the first read of each directory.
      for (const { instance, snapshot } of trackers) {
        const own = new Map<string, Binding>()
        for (const entry of snapshot?.projects ?? []) own.set(entry.project.key, await binder.resolve(instance.id, entry.project, settings.bindings))
        resolved.set(instance.id, own)
      }
      return resolved
    })()
    const entry = { key, value }
    this.bindings = entry
    // A failed resolution is not kept: the next view tries again.
    value.catch(() => { if (this.bindings === entry) this.bindings = null })
    return value
  }

  private async detections(deps: TicketsSnapinDeps): Promise<{ kind: string; title: string }[]> {
    const found = await Promise.all(deps.trackers.all().map(async (kind) => {
      try { return await kind.detect() ? [{ kind: kind.kind, title: kind.title }] : [] }
      catch (error) {
        deps.report(`Tickets: ${kind.title} detection failed: ${ErrorText.of(error)}`)
        return []
      }
    }))
    return found.flat()
  }

  private async addDetected(ctx: SnapinContext, deps: TicketsSnapinDeps, name: string | null): Promise<SnapinPressAnswer> {
    const kind = name === null ? null : deps.trackers.kind(name)
    if (!kind) return { kind: 'refused', code: 'invalid-value', detail: `Unknown tracker kind ${name ?? ''}` }
    const detected = await kind.detect()
    if (!detected) return { kind: 'refused', code: 'refused', detail: `${kind.title} settings were not found on this computer` }
    const settings = deps.settings.read()
    const instance: TrackerInstance = { ...TicketsSnapin.newTracker(kind, settings), label: detected.label,
      fields: { ...kind.defaults.fields, ...detected.fields } }
    const refused = this.saveSettings(deps, { ...settings, trackers: [...settings.trackers, instance] })
    if (refused) return refused
    void this.fetch(ctx, instance, true)
    return { kind: 'done' }
  }

  /** A tracker of the chosen kind, shown in the form until Save; a kind that finds its settings fills them in. */
  private async addTracker(deps: TicketsSnapinDeps, store: TicketsStore, name: string | null): Promise<SnapinPressAnswer> {
    const kind = name === null ? null : deps.trackers.kind(name)
    if (!kind) return { kind: 'refused', code: 'invalid-value', detail: `Unknown tracker kind ${name ?? ''}` }
    const detected = await kind.detect().catch(() => null)
    this.draft = { kind, instance: { ...TicketsSnapin.newTracker(kind, deps.settings.read()), ...(detected ? { label: detected.label } : {}),
      fields: { ...kind.defaults.fields, ...detected?.fields } } }
    const id = this.draft.instance.id
    return await this.saveUi(store, (ui) => ({ ...ui, tracker: id }))
  }

  private async saveTracker(ctx: SnapinContext, deps: TicketsSnapinDeps, store: TicketsStore, id: string | null,
    value: SnapinPressRequest['value']): Promise<SnapinPressAnswer> {
    const settings = deps.settings.read()
    const saved = settings.trackers.find((tracker) => tracker.id === id)
    const base = saved ?? (this.draft?.instance.id === id ? this.draft.instance : undefined)
    const kind = base ? deps.trackers.kind(base.kind) : null
    if (!base || !kind) return { kind: 'refused', code: 'invalid-value', detail: `Unknown tracker ${id ?? ''}` }
    const edit = TrackersSections.edited(base, kind, value)
    if (!edit.ok) return { kind: 'refused', code: edit.code, detail: edit.detail }
    const next: TicketsSettings = { ...settings, trackers: saved
      ? settings.trackers.map((tracker) => tracker.id === base.id ? edit.instance : tracker) : [...settings.trackers, edit.instance] }
    const written = this.saveSettings(deps, next)
    if (written) return written
    if (!saved) this.draft = null
    this.clearMigrationState(edit.instance.id)
    ctx.invalidate()
    void this.fetch(ctx, edit.instance, true)
    return await this.saveUi(store, (ui) => ({ ...ui, tracker: base.id }))
  }

  /**
   * Bind… of one Not bound row (its scope as the item key) or of every project of one tracker. Without
   * a value it answers the dialog; with one it saves the manual bindings.
   */
  private async bind(ctx: SnapinContext, deps: TicketsSnapinDeps, trackerId: string | null,
    request: SnapinPressRequest): Promise<SnapinPressAnswer> {
    const settings = deps.settings.read()
    const trackers = await this.overviewTrackers(ctx, settings)
    const rows: BindRow[] = trackers.filter((tracker) => trackerId === null || tracker.instance.id === trackerId).flatMap((tracker) =>
      tracker.projects.map(({ entry, binding }) => ({ tracker: tracker.instance.id, project: entry.project, binding,
        manual: settings.bindings.find((manual) => manual.tracker === tracker.instance.id && manual.project === entry.project.key) })))
      .filter((row) => trackerId !== null || request.itemKeys.includes(OverviewSections.projectScope(row.tracker, row.project.key)))
    if (trackerId !== null && rows.length === 0) return { kind: 'refused', code: 'refused', detail: 'No project of this tracker is listed yet' }
    if (rows.length === 0 || (trackerId === null && rows.length !== request.itemKeys.length))
      return { kind: 'refused', code: 'invalid-items', detail: 'The projects to bind are no longer listed' }
    const catalog = (await ctx.projects.projects()).map((project) => ({ ...project, url: null }))
    // The Trackers form presses Bind… with its own values; only the dialog's Submit carries `bindings`.
    if (typeof request.value !== 'object' || !('bindings' in request.value)) return { kind: 'input', form: TrackersSections.bindForm(rows, catalog) }
    const edit = TrackersSections.rebound(rows, catalog, settings.bindings, request.value)
    if (!edit.ok) return { kind: 'refused', code: 'invalid-value', detail: edit.detail }
    const written = this.saveSettings(deps, { ...settings, bindings: edit.bindings })
    if (written) return written
    for (const id of new Set(rows.map((row) => row.tracker))) this.clearMigrationState(id)
    ctx.invalidate()
    return { kind: 'done' }
  }

  /** Preview and execution of `effort/*` -> `stage/*` label migration for one tracker's bound projects (D14). */
  private async migrateStages(ctx: SnapinContext, deps: TicketsSnapinDeps, trackerId: string | null,
    request: SnapinPressRequest): Promise<SnapinPressAnswer> {
    const settings = deps.settings.read()
    const instance = settings.trackers.find((entry) => entry.id === trackerId)
    const kind = instance ? deps.trackers.kind(instance.kind) : null
    if (!instance || !kind) return { kind: 'refused', code: 'invalid-value', detail: `Unknown tracker ${trackerId ?? ''}` }
    if (this.migrating.has(instance.id))
      return { kind: 'refused', code: 'refused', detail: `A label migration is already running for ${instance.label}` }
    if (!instance.writeTriage) return { kind: 'refused', code: 'refused', detail: 'Turn on Write triage to migrate stage labels' }
    if (!kind.capabilities.write.stage) return { kind: 'refused', code: 'refused', detail: `${kind.title} cannot write stage labels` }
    const trackers = await this.overviewTrackers(ctx, settings)
    const entry = trackers.find((candidate) => candidate.instance.id === instance.id)
    const opened = kind.open(instance)
    const bindings: MigrationBinding[] = (entry?.projects ?? []).flatMap(({ entry: projectEntry, binding }) => binding.state === 'bound'
      ? [{ project: projectEntry.project, tracker: opened, displayName: OverviewSections.leaf(binding.target.projectPath) }] : [])
    if (request.value === undefined) {
      const preview = await this.migration.preview(bindings, this.halt.signal)
      if (this.halt.signal.aborted) return { kind: 'refused', code: 'refused', detail: 'Label migration was cancelled' }
      this.migrationPreviews.set(instance.id, preview)
      if (preview.rows.every((row) => row.error === undefined)) this.effortCounts.set(instance.id, preview.totalEffort)
      ctx.changed()
      return { kind: 'input', form: TrackersSections.migrationPreviewForm(instance.label, preview) }
    }
    if (typeof request.value !== 'object' || request.value === null || Array.isArray(request.value))
      return { kind: 'refused', code: 'invalid-value', detail: 'Migration submit sends the preview dialog' }
    const preview = this.migrationPreviews.get(instance.id) ?? await this.migration.preview(bindings, this.halt.signal)
    if (this.halt.signal.aborted) return { kind: 'refused', code: 'refused', detail: 'Label migration was cancelled' }
    this.migrating.add(instance.id)
    ctx.changed()
    try {
      const result = await this.migration.run(preview, this.halt.signal)
      this.migrationPreviews.delete(instance.id)
      this.migrationResults.set(instance.id, result)
      this.effortCounts.set(instance.id, result.failed.length)
    } finally {
      this.migrating.delete(instance.id)
      ctx.changed()
    }
    void this.fetch(ctx, instance, true)
    return { kind: 'done' }
  }

  private clearMigrationState(trackerId: string): void {
    this.effortCounts.delete(trackerId)
    this.migrationPreviews.delete(trackerId)
    this.migrationResults.delete(trackerId)
  }

  /** Refreshes the open `effort/*` ticket count across a tracker's bound projects for the Trackers page banner. */
  private async refreshLabelUsage(ctx: SnapinContext, instance: TrackerInstance): Promise<void> {
    if (this.stopped || this.effortScanning.has(instance.id) || this.migrating.has(instance.id)) return
    this.effortScanning.add(instance.id)
    try {
      const inflight = this.fetchPromises.get(instance.id)
      if (inflight) await inflight
      if (this.stopped || this.halt.signal.aborted) return
      const settings = this.runtime!.deps.settings.read()
      const current = settings.trackers.find((entry) => entry.id === instance.id)
      if (!current) return
      const kind = this.runtime!.deps.trackers.kind(current.kind)
      if (!kind) return
      const trackers = await this.overviewTrackers(ctx, settings)
      const entry = trackers.find((candidate) => candidate.instance.id === current.id)
      const opened = kind.open(current)
      const bindings: MigrationBinding[] = (entry?.projects ?? []).flatMap(({ entry: projectEntry, binding }) => binding.state === 'bound'
        ? [{ project: projectEntry.project, tracker: opened, displayName: OverviewSections.leaf(binding.target.projectPath) }] : [])
      if (bindings.length === 0) return
      const preview = await this.migration.preview(bindings, this.halt.signal)
      if (this.stopped || this.halt.signal.aborted) return
      if (preview.rows.every((row) => row.error === undefined)) {
        const previous = this.effortCounts.get(current.id)
        this.effortCounts.set(current.id, preview.totalEffort)
        if (previous !== preview.totalEffort) ctx.changed()
      }
    } catch (error) {
      this.runtime?.deps.report(`Tickets: scanning stage labels for ${instance.label} failed: ${ErrorText.of(error)}`)
    } finally {
      this.effortScanning.delete(instance.id)
    }
  }

  /** Null when saved; otherwise the refusal with the validator's text, the config left as it was. */
  private saveSettings(deps: TicketsSnapinDeps, next: TicketsSettings): SnapinPressAnswer | null {
    const checked = TicketsSettingsSchema.check(next, deps.trackers.all())
    if (!checked.ok) return { kind: 'refused', code: 'refused', detail: checked.detail }
    const saved = deps.settings.save(checked.value)
    return saved.ok ? null : { kind: 'refused', code: 'refused', detail: saved.detail }
  }

  private static newTracker(kind: TrackerKind, settings: TicketsSettings): TrackerInstance {
    let number = 1
    while (settings.trackers.some((tracker) => tracker.id === `${kind.kind}-${number}`)) number += 1
    return { id: `${kind.kind}-${number}`, kind: kind.kind, label: kind.title, fields: { ...kind.defaults.fields },
      rule: structuredClone(kind.defaults.rule), writeTriage: kind.defaults.writeTriage,
      assignOnStart: kind.defaults.writeTriage && kind.defaults.assignOnStart }
  }

  private async saveUi(store: TicketsStore, change: (ui: TicketsUiState) => TicketsUiState): Promise<SnapinPressAnswer> {
    return await store.update((doc) => ({ ...doc, ui: change(doc.ui) }))
      ? { kind: 'done' } : { kind: 'refused', code: 'refused', detail: 'Tickets state could not be saved' }
  }

  /**
   * One fetch per tracker at a time; without `force` only a tracker (with `project`, one tracker
   * project) not fetched or tried in the last 5 minutes is fetched.
   */
  private fetch(ctx: SnapinContext, instance: TrackerInstance, force: boolean, project?: string): Promise<void> {
    const { deps, store } = this.runtime!
    if (this.stopped || this.fetching.has(instance.id)) return this.fetchPromises.get(instance.id) ?? Promise.resolve()
    const controller = new AbortController()
    this.fetching.set(instance.id, controller)
    const attemptKey = project === undefined ? instance.id : `${instance.id}\n${project}`
    let fetched = false
    const work = (async () => {
      try {
        if (!force) {
          const snapshot = await this.snapshotOf(instance.id)
          const own = project === undefined ? snapshot?.fetchedAt ?? 0
            : Math.max(snapshot?.fetchedAt ?? 0, snapshot?.projects.find((entry) => entry.project.key === project)?.fetchedAt ?? 0)
          const tried = Math.max(this.attempted.get(attemptKey) ?? 0, own)
          if (ctx.now() - tried <= OverviewSections.staleMsConst) return
        }
        fetched = true
        this.attempted.set(attemptKey, ctx.now())
        ctx.changed()
        const tracker = deps.trackers.open(instance)
        const listed: TrackerResult<TrackerListing> = tracker
          ? await tracker.list({ rule: instance.rule, ...(project === undefined ? {} : { projects: [project] }), signal: controller.signal })
            .catch((error: unknown) => ({ ok: false as const, error: { kind: 'other' as const, detail: ErrorText.of(error) } }))
          : { ok: false, error: { kind: 'other', detail: `Unknown tracker kind ${instance.kind}` } }
        if (controller.signal.aborted) return
        const previous = await this.snapshotOf(instance.id)
        const next = project === undefined ? TicketsSnapin.merged(instance.id, previous, listed, ctx.now())
          : TicketsSnapin.mergedProject(instance.id, previous, listed, project, ctx.now())
        this.snapshots.set(instance.id, next)
        await store.saveSnapshot(next)
      } catch (error) {
        deps.report(`Tickets: fetching ${instance.label} failed: ${ErrorText.of(error)}`)
      } finally {
        this.fetching.delete(instance.id)
        if (fetched && !this.stopped) {
          ctx.invalidate()
          ctx.changed()
        }
      }
    })()
    this.fetchPromises.set(instance.id, work)
    void work.finally(() => { if (this.fetchPromises.get(instance.id) === work) this.fetchPromises.delete(instance.id) })
    return work
  }

  /**
   * Resolves `<owner/repo>#<N>` against configured trackers (cached snapshots, manual bindings, then
   * a 10 s on-demand read probe) and requires a single writable tracker that supports closing tickets.
   */
  async resolveTicket(rawRef: string): Promise<{ ok: true; ticket: TicketRef } | { ok: false; detail: string }> {
    const hash = rawRef.lastIndexOf('#')
    const project = hash > 0 ? rawRef.slice(0, hash) : ''
    const ticket = hash > 0 ? rawRef.slice(hash + 1) : ''
    const segments = project.split('/')
    if (hash <= 0 || segments.length < 2 || segments.some((segment) => segment === '' || segment === '.' || segment === '..')
      || !/^[1-9]\d*$/.test(ticket))
      return { ok: false, detail: `invalid ticket reference ${JSON.stringify(rawRef)}; use owner/repo#N` }
    if (!this.runtime) return { ok: false, detail: 'The Tickets source is unavailable' }
    const settings = this.runtime.deps.settings.read()
    const needle = project.toLowerCase()
    const matched: { instance: TrackerInstance; project: string }[] = []
    for (const instance of settings.trackers) {
      const snapshot = await this.snapshotOf(instance.id)
      const fromSnapshot = snapshot?.projects.find((entry) => entry.project.key.toLowerCase() === needle)?.project.key
      const fromBinding = settings.bindings.find((entry) => entry.tracker === instance.id && entry.project.toLowerCase() === needle)?.project
      const key = fromSnapshot ?? fromBinding
      if (key !== undefined) matched.push({ instance, project: key })
    }
    if (matched.length === 0) {
      const signal = AbortSignal.any([this.halt.signal, AbortSignal.timeout(10_000)])
      const probes = await Promise.all(settings.trackers.map(async (instance) => {
        const tracker = this.runtime!.deps.trackers.open(instance)
        if (!tracker) return null
        const read = await tracker.read([{ tracker: instance.id, project, ticket }], 'state', signal)
          .catch(() => ({ ok: false as const, error: { kind: 'other' as const, detail: 'probe failed' } }))
        return read.ok && read.value.length > 0 ? { instance, project: read.value[0]!.ref.project } : null
      }))
      for (const hit of probes) if (hit !== null) matched.push(hit)
    }
    if (matched.length === 0) return { ok: false, detail: `no configured tracker holds ${project}` }
    if (matched.length > 1) return { ok: false, detail: `multiple trackers hold ${project}` }
    const { instance, project: resolvedProject } = matched[0]!
    if (!instance.writeTriage) return { ok: false, detail: `writing is off for ${instance.label}` }
    if (this.runtime.deps.trackers.kind(instance.kind)?.capabilities.write.close !== true)
      return { ok: false, detail: `${instance.label} cannot close tickets` }
    return { ok: true, ticket: { tracker: instance.id, project: resolvedProject, ticket } }
  }

  private async snapshotOf(tracker: string): Promise<TrackerSnapshot | null> {
    if (!this.snapshots.has(tracker)) this.snapshots.set(tracker, await this.runtime!.store.snapshot(tracker))
    return this.snapshots.get(tracker) ?? null
  }

  /** One project's listing replaces only that project; a failed listing marks only that project. */
  static mergedProject(tracker: string, previous: TrackerSnapshot | null, listed: TrackerResult<TrackerListing>, project: string,
    now: number): TrackerSnapshot {
    const base: TrackerSnapshot = previous ?? { schemaVersion: 1, tracker, fetchedAt: 0, error: null, me: null, projects: [] }
    const before = base.projects.find((entry) => entry.project.key === project)
    if (!listed.ok) return before
      ? { ...base, projects: base.projects.map((entry) => entry === before ? { ...entry, error: listed.error } : entry) }
      : { ...base, error: listed.error }
    const fresh = listed.value.projects.find((entry) => entry.project.key === project)
    if (!fresh) return { ...base, projects: base.projects.filter((entry) => entry !== before) }
    const merged = fresh.error && before ? { ...before, project: fresh.project, error: fresh.error }
      : { project: fresh.project, fetchedAt: now, totalOpen: fresh.totalOpen, tickets: fresh.tickets, error: fresh.error ?? null }
    return { ...base, projects: before ? base.projects.map((entry) => entry === before ? merged : entry) : [...base.projects, merged] }
  }

  /** A failed listing keeps the previous projects; a project that failed alone keeps its previous tickets. */
  static merged(tracker: string, previous: TrackerSnapshot | null, listed: TrackerResult<TrackerListing>, now: number): TrackerSnapshot {
    if (!listed.ok) return previous ? { ...previous, error: listed.error }
      : { schemaVersion: 1, tracker, fetchedAt: 0, error: listed.error, me: null, projects: [] }
    return { schemaVersion: 1, tracker, fetchedAt: now, error: null, me: previous?.me ?? null,
      projects: listed.value.projects.map((entry) => {
        const before = previous?.projects.find((project) => project.project.key === entry.project.key)
        return entry.error && before ? { ...before, project: entry.project, error: entry.error }
          : { project: entry.project, fetchedAt: now, totalOpen: entry.totalOpen, tickets: entry.tickets, error: entry.error ?? null }
      }) }
  }
}
