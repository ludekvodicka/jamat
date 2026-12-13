import { randomUUID } from 'node:crypto'

import { ErrorText } from '../../../shared/errorText'
import type { PassMode } from '../../snapinsApi.types'
import type { SnapinContext, SnapinPressAnswer } from '../../shared/snapinContract'
import { TicketProposals } from '../ticketProposals'
import type { TicketsStore } from '../ticketsStore'
import type { TicketRef, TicketTracker, TrackerResult, TrackerTicket } from '../trackers/ticketTracker.types'
import { ProjectDocs, TriagePrompt, type ProjectDocsContent, type TriageLockedGroup } from './triagePrompt'
import type { TriageProfile, TriageRunner } from './triageRunner'
import { Proposals, TriageSchema, type TriageProposal, type TriageRun } from './triageSchema'

export interface TriageBindingContext {
  scope: string
  trackerId: string
  projectKey: string
  projectPath: string
  tracker: TicketTracker
  defaultMode: { mode: PassMode; rule: string }
  lockedGroups: readonly TriageLockedGroup[]
  lockedTicketKeys: ReadonlySet<string>
}

export interface TriageJobRequest {
  tickets: TicketRef[]
  profile: TriageProfile
  model: string | null
}

export interface TriageJobDeps {
  runner: TriageRunner
  store: TicketsStore
  readDocs?: (projectPath: string) => Promise<ProjectDocsContent>
  report: (message: string) => void
  newId?: () => string
}

interface ActiveRun {
  runId: string
  controller: AbortController
  timer: ReturnType<typeof setTimeout>
  done: Promise<void>
}

/**
 * Coordinates headless LLM triage runs per project binding (D16, D17, S12): enforces the 1..40
 * ticket bound and single-run-per-project lock, manages the 10-minute deadline and Cancel, retries
 * once on set-rule validation errors, and persists runs and proposals in `TicketsStore`.
 */
export class TriageJob {
  static readonly deadlineMsConst = 10 * 60_000
  static readonly maxTicketsConst = TriagePrompt.maxTicketsConst
  static readonly callerConst = 'jamat-tickets-triage' as const
  static readonly deadlineMessageConst = 'Triage stopped at its 10-minute deadline.'
  static readonly schemaFailureMessageConst = 'The answer did not match the schema, also after one retry.'
  private readonly runner: TriageRunner
  private readonly store: TicketsStore
  private readonly readDocs: (projectPath: string) => Promise<ProjectDocsContent>
  private readonly report: (message: string) => void
  private readonly newId: () => string
  private readonly running: Map<string, ActiveRun>

  constructor(deps: TriageJobDeps) {
    this.runner = deps.runner
    this.store = deps.store
    this.readDocs = deps.readDocs ?? ((projectPath) => ProjectDocs.read(projectPath))
    this.report = deps.report
    this.newId = deps.newId ?? randomUUID
    this.running = new Map()
  }

  isRunning(scope: string): boolean {
    return this.running.has(scope)
  }

  async start(binding: TriageBindingContext, request: TriageJobRequest, ctx: Pick<SnapinContext, 'now' | 'changed'>): Promise<SnapinPressAnswer> {
    if (this.running.has(binding.scope)) return { kind: 'refused', code: 'refused', detail: 'a triage of this project is running' }
    if (request.tickets.length === 0 || request.tickets.length > TriageJob.maxTicketsConst)
      return { kind: 'refused', code: 'invalid-value', detail: 'select 1 to 40 tickets per run' }
    const now = ctx.now()
    const run: TriageRun = {
      id: this.newId(),
      binding: binding.scope,
      tracker: binding.trackerId,
      project: binding.projectKey,
      profile: request.profile,
      model: request.model,
      ticketKeys: request.tickets.map((ref) => ref.ticket),
      ticketCount: request.tickets.length,
      startedAt: now,
      deadlineAt: now + TriageJob.deadlineMsConst,
      state: 'running',
    }
    const controller = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, TriageJob.deadlineMsConst)
    let resolveDone = (): void => undefined
    const done = new Promise<void>((resolve) => { resolveDone = resolve })
    const active: ActiveRun = { runId: run.id, controller, timer, done }
    this.running.set(binding.scope, active)

    const saved = await this.store.update((doc) => ({
      ...doc,
      runs: [...doc.runs.filter((entry) => entry.binding !== binding.scope), run],
    }))
    if (!saved) {
      clearTimeout(timer)
      this.running.delete(binding.scope)
      resolveDone()
      return { kind: 'refused', code: 'refused', detail: 'Tickets state could not be saved' }
    }
    ctx.changed()
    void this.execute(run, binding, request, ctx, controller.signal, () => timedOut).finally(() => {
      clearTimeout(timer)
      if (this.running.get(binding.scope) === active) this.running.delete(binding.scope)
      resolveDone()
      ctx.changed()
    })
    return { kind: 'done' }
  }

  cancel(scope: string): SnapinPressAnswer {
    const active = this.running.get(scope)
    if (active === undefined) return { kind: 'refused', code: 'refused', detail: 'No triage run is running for this project' }
    active.controller.abort()
    return { kind: 'done' }
  }

  async stop(): Promise<void> {
    const entries = [...this.running.values()]
    for (const active of entries) {
      clearTimeout(active.timer)
      active.controller.abort()
    }
    await Promise.allSettled(entries.map((active) => active.done))
  }

  async whenIdle(scope?: string): Promise<void> {
    if (scope !== undefined) {
      await this.running.get(scope)?.done
      return
    }
    await Promise.allSettled([...this.running.values()].map((active) => active.done))
  }

  private async execute(
    run: TriageRun,
    binding: TriageBindingContext,
    request: TriageJobRequest,
    ctx: Pick<SnapinContext, 'now' | 'changed'>,
    signal: AbortSignal,
    timedOut: () => boolean,
  ): Promise<void> {
    try {
      const read: TrackerResult<TrackerTicket[]> = await binding.tracker.read(request.tickets, 'full', signal)
        .catch((error: unknown) => ({ ok: false as const, error: { kind: 'other' as const, detail: ErrorText.of(error) } }))
      if (signal.aborted) {
        if (timedOut() || ctx.now() >= run.deadlineAt) await this.finish(run, 'failed', ctx.now(), TriageJob.deadlineMessageConst, '')
        else await this.finish(run, 'cancelled', ctx.now())
        return
      }
      if (!read.ok) {
        await this.finish(run, 'failed', ctx.now(), `tracker ${read.error.kind}: ${read.error.detail}`, '')
        return
      }
      const docs = await this.readDocs(binding.projectPath)
      const input = TriagePrompt.of(read.value, docs, binding.lockedGroups)
      let answer = await this.runner.run({
        profile: request.profile,
        model: request.model,
        instructions: input.instructions,
        prompt: input.prompt,
        signal,
        caller: TriageJob.callerConst,
      })
      let checked = answer.kind === 'ok' ? TriageSchema.check(answer.value, input.ids, read.value, binding.lockedTicketKeys) : null
      if (checked !== null && !checked.ok && !signal.aborted && ctx.now() < run.deadlineAt) {
        answer = await this.runner.run({
          profile: request.profile,
          model: request.model,
          instructions: input.instructions,
          prompt: TriagePrompt.retry(input.prompt, checked.errors),
          signal,
          caller: TriageJob.callerConst,
        })
        checked = answer.kind === 'ok' ? TriageSchema.check(answer.value, input.ids, read.value, binding.lockedTicketKeys) : null
      }
      switch (answer.kind) {
        case 'cancelled':
          if (timedOut() || ctx.now() >= run.deadlineAt) await this.finish(run, 'failed', ctx.now(), TriageJob.deadlineMessageConst, '')
          else await this.finish(run, 'cancelled', ctx.now())
          return
        case 'failed':
          if (timedOut() || ctx.now() >= run.deadlineAt) await this.finish(run, 'failed', ctx.now(), TriageJob.deadlineMessageConst, answer.raw)
          else await this.finish(run, 'failed', ctx.now(), answer.reason, answer.raw)
          return
        case 'ok':
          if (checked !== null && checked.ok) {
            const proposal = Proposals.of({
              id: this.newId(),
              binding: binding.scope,
              tracker: binding.trackerId,
              project: binding.projectKey,
              createdAt: ctx.now(),
              profile: request.profile,
              model: request.model,
              output: checked.value,
              tickets: read.value,
              defaultMode: binding.defaultMode,
            })
            await this.finish(run, 'done', ctx.now(), undefined, undefined, proposal)
          } else await this.finish(run, 'failed', ctx.now(), TriageJob.schemaFailureMessageConst, answer.raw)
          return
        default: throw new Error(`Unknown triage answer ${JSON.stringify(answer satisfies never)}`)
      }
    } catch (error) {
      this.report(`Tickets triage failed: ${ErrorText.of(error)}`)
      await this.finish(run, 'failed', ctx.now(), ErrorText.of(error), '')
    }
  }

  private async finish(
    run: TriageRun,
    state: 'done' | 'failed' | 'cancelled',
    endedAt: number,
    error?: string,
    rawOutput?: string,
    proposal?: TriageProposal,
  ): Promise<void> {
    const finished: TriageRun = {
      ...run,
      state,
      endedAt,
      ...(error === undefined ? {} : { error }),
      ...(rawOutput === undefined ? {} : { rawOutput }),
      ...(proposal === undefined ? {} : { proposalId: proposal.id }),
    }
    await this.store.update((doc) => ({
      ...doc,
      runs: [...doc.runs.filter((entry) => entry.binding !== run.binding), finished],
      proposals: proposal === undefined ? doc.proposals
        : [...doc.proposals.filter((entry) => entry.binding !== proposal.binding),
          TicketProposals.mergePreservingAccepted(doc.proposals.find((entry) => entry.binding === proposal.binding), proposal, doc.groups)],
    }))
  }
}
