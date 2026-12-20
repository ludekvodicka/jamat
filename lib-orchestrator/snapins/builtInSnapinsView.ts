import { randomUUID } from 'node:crypto'
import { mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import type { AgentTaskResults } from '../agentTasks/agentTaskResults'
import type { CommitActionHandler } from '../versioning/commitActions'
import type { AttemptPhase, PlanWatchPhase } from './snapinsApi.types'
import type { SnapinContext, SnapinDefinition } from './shared/snapinContract'
import { ReviewTodosSnapin } from './reviewTodos/reviewTodosSnapin'
import { PerfStallsSnapin } from './perfStalls/perfStallsSnapin'
import { PlansSnapin, type PlansSnapinDeps, type SourceOpened, type SourceOpenRequest, type SourceOpenResult } from './plans/plansSnapin'
import { PlanWatches, type PlanWakeEvent, type PlanWatch, type PlanWatchesDeps } from './plans/planWatches'
import { PlanWatchNotices, type PlanWatchAttemptState, type PlanWatchNoticesDeps } from './plans/planWatchNotices'
import { PlansSettingsSchema, type PlansSettings, type SourceDefaults } from './plans/plansSettings'
import type { NotifySource } from '../sessionManager/notifies/sessionNotifier'
import type { SessionWaitTicketRef, TicketWaitReader, TicketWaitReadOutcome, TicketWaitResolveResult } from '../sessionManager/notifies/sessionWaits.types'
import { TicketWaitPoller } from '../sessionManager/notifies/ticketWaitPoller'
import { TicketsSnapin, type TicketOpenResult, type TicketsSnapinDeps } from './tickets/ticketsSnapin'
import { TicketsSettingsSchema, type TicketsSettings, type TicketsSettingsAnswer } from './tickets/ticketsSettings'
import { TrackerRegistry } from './tickets/trackers/trackerRegistry'
import type { TicketOpened, TicketOpenRequest, TicketOpenWake, TicketPlanFocusResult, TicketPlanProgress, TicketPlanSnapinTarget, TicketRef, TicketUrlResolutionResult, TicketUrlResult, TrackerKind } from './tickets/trackers/ticketTracker.types'
import { SvnteaTrackerKind } from './tickets/svntea/svnteaTracker'
import { TicketCloseAction, type TicketCloseActionDeps } from './tickets/ticketCloseAction'
import type { TicketLogRow } from './tickets/ticketLog'
import { TicketStageAction } from './tickets/ticketStageAction'
import { AgentTaskTriageRunner, type TriageTaskPort } from './tickets/triage/agentTaskTriageRunner'
import type { TriageRunner } from './tickets/triage/triageRunner'
import { TriageSchema } from './tickets/triage/triageSchema'
import { CommandInvoker } from '../shared/commandInvoker'
import { AfterCommitAction, type AfterCommitActionDeps, type AfterCommitSource } from './shared/afterCommitAction'

export type { TicketsSettings, TicketsSettingsAnswer, TicketOpenResult, TicketOpened, TicketOpenRequest, TicketOpenWake, TicketPlanFocusResult, TicketPlanProgress, TicketPlanSnapinTarget, TicketLogRow, TicketRef, TicketUrlResolutionResult, TicketUrlResult }
export type { TicketsStageSettings } from './tickets/ticketsSettings'
export type { AfterCommitSource }
export type { PlansSettings, SourceDefaults, SourceOpened, SourceOpenRequest, SourceOpenResult, PlanWakeEvent, PlanWatch, PlanWatchesDeps, PlanWatchAttemptState, PlanWatchPhase }
/** The per-file plan watch notify source wired into `SessionNotifier` and `plans.watch`. */
export interface PlanWatchNoticesPort extends NotifySource {
  keysOf(path: string): string[]
  phasesOf(path: string): Record<string, AttemptPhase>
}
/** The per-file watch store of plan and task files (`plans.watch`, `plans.attempts`, `PlanWatchNotices`). */
export interface PlanWatchesPort {
  set(
    path: string,
    target: { sessionId: string; text: string; onPhases?: readonly PlanWatchPhase[] },
    seen: readonly string[],
    seenPhases?: Readonly<Record<string, AttemptPhase>>,
  ): { watch: PlanWatch; replaced: PlanWatch | null }
  clear(path: string): PlanWatch | null
  get(path: string): PlanWatch | null
  all(): readonly PlanWatch[]
  addEvent(path: string, eventKey: string, at: number): boolean
  observePhases(path: string, phases: Readonly<Record<string, AttemptPhase>>, at: number): boolean
  note(ids: readonly string[], state: 'delivered' | 'attempted' | 'expired', at: number): Promise<void>
}
/** The plans source's explicit open, for the operation the composition root registers. */
export interface SourceOpener { open(request: SourceOpenRequest): Promise<SourceOpenResult> }
/** The stored metadata of a plans open, for `plans.attempts` after a session is removed. */
export interface PlanSourceSummary {
  number: string | null
  label: string | null
  tickets?: readonly { ref: string; items: readonly string[] }[]
}
export interface PlanSourceLookup { sourceOf(itemKey: string): Promise<PlanSourceSummary | null> }
/** The Tickets source's explicit open, for the operation the composition root registers. */
export interface TicketOpener {
  open(request: TicketOpenRequest): Promise<TicketOpenResult>
  planProgress(): Promise<TicketPlanProgress>
  boundProjectPath?(tracker: string, project: string): Promise<string | null>
  focusPlan?(request: { tracker: string; project: string; path: string }): Promise<TicketPlanFocusResult>
  ticketUrl?(ref: TicketRef): Promise<TicketUrlResult>
  resolveTicketUrl?(url: string): Promise<TicketUrlResolutionResult>
}
/** The action log of a ticket session, for the operation the composition root registers. */
export interface TicketLogReader { rows(sessionId: string): Promise<TicketLogRow[]> }
/** What the composition root gives the Tickets source; the registry adds the tracker kinds. */
export type BuiltInTicketsDeps = Omit<TicketsSnapinDeps, 'trackers'>

export class BuiltInSnapins {
  static all(deps: { perf?: ConstructorParameters<typeof PerfStallsSnapin>[0]; tickets?: BuiltInTicketsDeps; plans?: PlansSnapinDeps } = {}): SnapinDefinition[] {
    const tickets = new TicketsSnapin(deps.tickets && { ...deps.tickets, trackers: new TrackerRegistry(BuiltInSnapins.trackerKinds()) })
    const plansDeps: PlansSnapinDeps | undefined = deps.plans && {
      resolveTicket: (ref) => tickets.resolveTicket(ref),
      closeTicketAction: (attemptId, ticket, items, title) => TicketCloseAction.whenApplied(attemptId, ticket, items, title),
      ...deps.plans,
    }
    return [tickets, new PlansSnapin(plansDeps), new ReviewTodosSnapin(), new PerfStallsSnapin(deps.perf)]
  }

  /** The open of the plans source among `definitions`, in the context the manager gives that source. */
  static sourceOpener(definitions: readonly SnapinDefinition[], context: () => SnapinContext | null): SourceOpener {
    const plans = definitions.find((definition): definition is PlansSnapin => definition instanceof PlansSnapin)
    return { open: async (request) => {
      const ctx = context()
      return plans && ctx ? plans.open(request, ctx) : { ok: false, code: 'unavailable', detail: 'The plans source is unavailable' }
    } }
  }

  /** Reads the stored metadata of a plans open by its item key (`plans.attempts`). */
  static planSourceLookup(definitions: readonly SnapinDefinition[]): PlanSourceLookup {
    const plans = definitions.find((definition): definition is PlansSnapin => definition instanceof PlansSnapin)
    return { sourceOf: async (itemKey) => {
      const source = plans ? await plans.sourceOf(itemKey) : null
      return source ? { number: source.number, label: source.label, tickets: source.tickets.map((ticket) => ({ ref: ticket.ref, items: [...ticket.items] })) } : null
    } }
  }

  /** A watch store (`<snapins>/plans/watches.json`, or `<snapins>/tickets/watches.json` with exact item keys). */
  static planWatches(directory: string, deps: PlanWatchesDeps): PlanWatchesPort {
    return new PlanWatches(directory, deps)
  }

  /** The `NotifySource` that turns ended commit-action runs and released attempts into plan watch wakes. */
  static planWatchNotices(deps: PlanWatchNoticesDeps): PlanWatchNoticesPort {
    return new PlanWatchNotices(deps)
  }

  /** The built-in sources that have a Tools menu entry and a tab, in menu order. */
  static menu(): SnapinDefinition[] { return BuiltInSnapins.all().filter((entry) => entry.inMenu !== false) }

  static emptyPlansSettings(): PlansSettings { return PlansSettingsSchema.empty() }
  static readPlansSettings(value: unknown): PlansSettings { return PlansSettingsSchema.readOf(value) }
  static plansSettingsProblem(value: unknown): string | null { return PlansSettingsSchema.problemOf(value) }

  /** The open of the Tickets source among `definitions`, in the context the manager gives that source. */
  static ticketOpener(definitions: readonly SnapinDefinition[], context: () => SnapinContext | null): TicketOpener {
    const tickets = definitions.find((definition): definition is TicketsSnapin => definition instanceof TicketsSnapin)
    return {
      open: async (request) => {
        const ctx = context()
        return tickets && ctx ? tickets.open(request, ctx) : { ok: false, code: 'unavailable', detail: 'The Tickets source is unavailable' }
      },
      planProgress: async () => tickets ? tickets.planProgress() : { plans: [] },
      boundProjectPath: async (tracker, project) => {
        const ctx = context()
        return tickets && ctx ? tickets.boundProjectPath(tracker, project, ctx) : null
      },
      focusPlan: async (request) => {
        const ctx = context()
        return tickets && ctx ? tickets.focusPlan(request, ctx) : { ok: false, code: 'unavailable', detail: 'The Tickets source is unavailable' }
      },
      ticketUrl: async (ref) => tickets ? tickets.ticketUrl(ref) : { ok: false, code: 'unavailable', detail: 'The Tickets source is unavailable' },
      resolveTicketUrl: async (url) => tickets ? tickets.resolveTicketUrl(url) : { ok: false, code: 'unavailable', detail: 'The Tickets source is unavailable' },
    }
  }

  /** The action log of the Tickets source among `definitions`; no source or context answers no rows. */
  static ticketLog(definitions: readonly SnapinDefinition[], context: () => SnapinContext | null): TicketLogReader {
    const tickets = definitions.find((definition): definition is TicketsSnapin => definition instanceof TicketsSnapin)
    return { rows: async (sessionId) => {
      const ctx = context()
      return tickets && ctx ? tickets.logOf(sessionId, ctx) : []
    } }
  }

  static trackerKinds(): TrackerKind[] { return [new SvnteaTrackerKind(SvnteaTrackerKind.nodeDeps())] }

  static emptyTicketsSettings(): TicketsSettings { return TicketsSettingsSchema.empty() }

  /** The commit action that closes a proposal's tickets after the commit; the composition root registers it. */
  static ticketCloseAction(settings: { read(): TicketsSettings }, deps?: TicketCloseActionDeps): CommitActionHandler {
    return new TicketCloseAction(new TrackerRegistry(BuiltInSnapins.trackerKinds()), settings, deps)
  }

  /**
   * Neutral ticket wait reader over the registered tracker kinds (`sessionManager/notifies` never imports `snapins/`).
   * Reads each ref independently so one 404/deleted ticket never poisons sibling waits.
   */
  static ticketWaitReader(settings: { read(): TicketsSettings }, registry?: TrackerRegistry): TicketWaitReader {
    const trackers = registry ?? new TrackerRegistry(BuiltInSnapins.trackerKinds())
    return {
      resolve: async (url: string, signal?: AbortSignal): Promise<TicketWaitResolveResult> => {
        const configured = settings.read().trackers
        const effectiveSignal = signal ?? new AbortController().signal
        for (const kind of trackers.all()) {
          const matching = configured.filter((instance) => instance.kind === kind.kind)
          if (matching.length === 0) continue
          const ref = await kind.refOf(url, matching)
          if (ref === null) continue
          const instance = matching.find((entry) => entry.id === ref.tracker)
          if (instance === undefined) return { ok: false, detail: `Tracker ${ref.tracker} is not configured` }
          const tracker = trackers.open(instance)
          if (tracker === null) return { ok: false, detail: `Tracker kind ${instance.kind} is unavailable` }
          const read = await tracker.read([ref], 'state', effectiveSignal)
          if (!read.ok) return { ok: false, detail: read.error.detail }
          const ticket = read.value[0]
          if (ticket === undefined) return { ok: false, detail: `Ticket ${ref.project}#${ref.ticket} was not found` }
          return {
            ok: true,
            ref: ticket.ref,
            displayRef: ticket.displayRef,
            canonicalUrl: ticket.url,
            state: ticket.state,
          }
        }
        return { ok: false, detail: 'Ticket URL does not match any configured tracker' }
      },
      readStates: async (refs: readonly SessionWaitTicketRef[], signal: AbortSignal): Promise<ReadonlyMap<string, TicketWaitReadOutcome>> => {
        const configured = settings.read().trackers
        const byId = new Map(configured.map((instance) => [instance.id, instance]))
        const opened = new Map<string, ReturnType<TrackerRegistry['open']>>()
        const results = new Map<string, TicketWaitReadOutcome>()
        for (const ref of refs) {
          if (signal.aborted) break
          const key = TicketWaitPoller.refKey(ref)
          const instance = byId.get(ref.tracker)
          if (instance === undefined) {
            results.set(key, { error: `Tracker ${ref.tracker} is not configured`, permanent: true })
            continue
          }
          let tracker = opened.get(instance.id)
          if (tracker === undefined) {
            tracker = trackers.open(instance)
            opened.set(instance.id, tracker)
          }
          if (tracker === null) {
            results.set(key, { error: `Tracker kind ${instance.kind} is unavailable`, permanent: true })
            continue
          }
          const read = await tracker.read([ref], 'state', signal)
          if (!read.ok) {
            const kind = read.error.kind
            let permanent: boolean
            if (kind === 'not-found' || kind === 'not-installed') permanent = true
            else if (kind === 'unreachable' || kind === 'auth' || kind === 'rate-limited' || kind === 'conflict' || kind === 'other') permanent = false
            else throw new Error(`Unknown tracker error kind: ${JSON.stringify(kind satisfies never)}`)
            results.set(key, { error: read.error.detail, permanent })
            continue
          }
          const ticket = read.value[0]
          if (ticket === undefined) {
            results.set(key, { error: `Ticket ${ref.project}#${ref.ticket} was not found`, permanent: true })
            continue
          }
          results.set(key, {
            ref: ticket.ref,
            displayRef: ticket.displayRef,
            url: ticket.url,
            state: ticket.state,
          })
        }
        return results
      },
    }
  }

  /** The commit action that moves a plan session's tickets to the next stage after the commit; the composition root registers it. */
  static ticketStageAction(settings: { read(): TicketsSettings }): CommitActionHandler {
    return new TicketStageAction(new TrackerRegistry(BuiltInSnapins.trackerKinds()), settings)
  }

  /** `afterCommit.command`: the person's command of a source kind with the checked items, after a proven commit. */
  static afterCommitAction(deps: Omit<AfterCommitActionDeps, 'invoke'>): CommitActionHandler {
    const invoker = new CommandInvoker()
    return new AfterCommitAction({ ...deps, invoke: (invocation) => invoker.run(invocation) })
  }

  /** Why a `tickets` section may not be saved, or null: the stage fields strictly, then the checked shape. */
  static ticketsSettingsProblem(value: unknown): string | null {
    const stage = TicketsSettingsSchema.stageProblem(value)
    if (stage !== null) return stage
    const checked = BuiltInSnapins.checkTicketsSettings(value)
    return checked.ok ? null : checked.detail
  }

  /** The `tickets` config section: its shape, then each tracker against its built-in kind. */
  static checkTicketsSettings(value: unknown): TicketsSettingsAnswer {
    return TicketsSettingsSchema.check(value, BuiltInSnapins.trackerKinds())
  }

  /** Headless LLM triage runner over the agent task layer; creates and removes one empty folder per run (D16, S18). */
  static triageRunner(port: TriageTaskPort, triageDirectory: string): TriageRunner {
    return new AgentTaskTriageRunner(
      port,
      async () => {
        const dir = join(triageDirectory, randomUUID())
        await mkdir(dir, { recursive: true })
        return dir
      },
      async (dir) => { await rm(dir, { recursive: true, force: true }).catch(() => undefined) },
    )
  }

  /** Registers the `ticket-triage` result schema with the agent task layer (D16, S18). */
  static registerTriageResult(results: Pick<AgentTaskResults, 'register'>): void {
    results.register(AgentTaskTriageRunner.kindConst, TriageSchema.zod)
  }
}
