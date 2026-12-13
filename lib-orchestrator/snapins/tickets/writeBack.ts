import { ErrorText } from '../../shared/errorText'
import type { SnapinContext } from '../shared/snapinContract'
import { TicketGroups, type TicketGroup, type WriteState } from './ticketGroups'
import { TicketProposals } from './ticketProposals'
import type { TicketsStore } from './ticketsStore'
import type { TicketTracker, TrackerInstance, TrackerKind, TrackerResult } from './trackers/ticketTracker.types'
import type { ProposedNotReady, TriageProposal } from './triage/triageSchema'

export interface WriteBackDeps {
  store: TicketsStore
  report: (message: string) => void
}

/**
 * Asynchronous tracker write-back for accepted triage groups, withdrawals on Un-accept, and
 * accepted not-ready tickets (D19, S13, U18). Never blocks Accept or Queue accepted.
 */
export class WriteBack {
  static readonly markerConst = '<!-- jamat-triage v1 -->'
  private readonly store: TicketsStore
  private readonly report: (message: string) => void
  private readonly halt: AbortController
  private readonly groupControllers: Map<string, AbortController>
  private readonly chains: Map<string, Promise<void>>
  private readonly timers: Set<ReturnType<typeof setTimeout>>
  private readonly inflight: Set<Promise<void>>

  constructor(deps: WriteBackDeps) {
    this.store = deps.store
    this.report = deps.report
    this.halt = new AbortController()
    this.groupControllers = new Map()
    this.chains = new Map()
    this.timers = new Set()
    this.inflight = new Set()
  }

  static writesEnabled(instance: TrackerInstance, kind: Pick<TrackerKind, 'capabilities'>): boolean {
    return instance.writeTriage && (kind.capabilities.write.stage || kind.capabilities.write.comment)
  }

  static comment(group: TicketGroup, proposal: TriageProposal): string {
    const active = proposal.groups.filter((entry) => entry.state !== 'rejected')
    const total = Math.max(active.length, group.position)
    const linked = proposal.groups.find((entry) => entry.groupKey === group.key || entry.id === group.proposalGroup)
    const lines = [
      'Jamat triage',
      WriteBack.markerConst,
      `Group ${group.position} of ${total}: ${group.title} (${TicketGroups.levelLabel(group.level)}, ${group.mode.toUpperCase()})`,
      `Tickets: ${group.members.map((member) => TicketProposals.shortRef(member)).join(', ')}`,
    ]
    const deps: string[] = []
    if (linked) {
      for (const depId of linked.after) {
        const dep = proposal.groups.find((entry) => entry.id === depId)
        if (dep) deps.push(`group ${dep.position}`)
      }
    }
    if (deps.length > 0) lines.push(`After: ${deps.join(', ')}`)
    const reason = (linked?.originalReason ?? linked?.reason ?? '').trim()
    if (reason) lines.push(`Reason: ${reason}`)
    return lines.join('\n')
  }

  static withdrawnComment(now: number): string {
    const date = new Date(now).toISOString().slice(0, 10)
    return `Jamat triage\n${WriteBack.markerConst}\nJamat triage withdrawn on ${date}.`
  }

  static notReadyComment(entry: ProposedNotReady): string {
    return `Jamat triage\n${WriteBack.markerConst}\nStatus: not ready\nReason: ${entry.reason}`
  }

  /** Schedules group write-back on the next turn so Accept always answers before any tracker call. */
  scheduleGroup(input: {
    group: TicketGroup
    proposal: TriageProposal
    instance: TrackerInstance
    kind: TrackerKind
    tracker: TicketTracker
    ctx: Pick<SnapinContext, 'now' | 'changed'>
    onlyTickets?: ReadonlySet<string>
  }): void {
    if (this.halt.signal.aborted || !WriteBack.writesEnabled(input.instance, input.kind)) return
    this.enqueue(input.group.key, (signal) => this.writeGroup(input, signal))
  }

  /** Cancels any in-flight write for the group, removes its level label and edits its triage comment to withdrawn. */
  scheduleWithdraw(input: {
    group: TicketGroup
    instance: TrackerInstance
    kind: TrackerKind
    tracker: TicketTracker
    ctx: Pick<SnapinContext, 'now' | 'changed'>
  }): void {
    if (this.halt.signal.aborted || !WriteBack.writesEnabled(input.instance, input.kind)) return
    this.groupControllers.get(input.group.key)?.abort()
    this.enqueue(input.group.key, (signal) => this.withdrawGroup(input, signal))
  }

  /** Schedules a marked comment-only write for an accepted not-ready ticket (never sets a level). */
  scheduleNotReady(input: {
    binding: string
    entry: ProposedNotReady
    instance: TrackerInstance
    kind: TrackerKind
    tracker: TicketTracker
    ctx: Pick<SnapinContext, 'now' | 'changed'>
  }): void {
    if (this.halt.signal.aborted || !input.instance.writeTriage || !input.kind.capabilities.write.comment) return
    const key = `notReady:${input.binding}:${input.entry.ticket.ref.ticket}`
    this.enqueue(key, (signal) => this.writeNotReady(input, signal))
  }

  async whenIdle(): Promise<void> {
    while (this.inflight.size > 0) await Promise.allSettled([...this.inflight])
  }

  async stop(): Promise<void> {
    this.halt.abort()
    for (const controller of this.groupControllers.values()) controller.abort()
    for (const timer of this.timers) clearTimeout(timer)
    this.timers.clear()
    await this.whenIdle()
  }

  private enqueue(key: string, work: (signal: AbortSignal) => Promise<void>): void {
    const previous = this.chains.get(key) ?? Promise.resolve()
    const run = previous.catch(() => undefined).then(() => new Promise<void>((resolve) => {
      if (this.halt.signal.aborted) { resolve(); return }
      const timer = setTimeout(() => {
        this.timers.delete(timer)
        if (this.halt.signal.aborted) { resolve(); return }
        const controller = new AbortController()
        this.groupControllers.set(key, controller)
        const signal = AbortSignal.any([this.halt.signal, controller.signal])
        void work(signal)
          .catch((error: unknown) => this.report(`Tickets write-back failed: ${ErrorText.of(error)}`))
          .finally(() => {
            if (this.groupControllers.get(key) === controller) this.groupControllers.delete(key)
            resolve()
          })
      }, 0)
      this.timers.add(timer)
    }))
    this.chains.set(key, run)
    this.inflight.add(run)
    void run.finally(() => {
      this.inflight.delete(run)
      if (this.chains.get(key) === run) this.chains.delete(key)
    })
  }

  private async writeGroup(
    input: {
      group: TicketGroup
      proposal: TriageProposal
      kind: TrackerKind
      tracker: TicketTracker
      ctx: Pick<SnapinContext, 'now' | 'changed'>
      onlyTickets?: ReadonlySet<string>
    },
    signal: AbortSignal,
  ): Promise<void> {
    const { group, proposal, kind, tracker, ctx, onlyTickets } = input
    const comment = WriteBack.comment(group, proposal)
    const members = onlyTickets ? group.members.filter((member) => onlyTickets.has(member.ref.ticket)) : group.members
    for (const member of members) {
      if (signal.aborted) return
      const current = await this.store.read()
      if (!current.ok || !current.document.groups.some((entry) => entry.key === group.key)) return
      await this.setGroupWriteState(group.key, member.ref.ticket, { state: 'pending' })
      ctx.changed()
      const levelResult: TrackerResult<{ label: string }> = kind.capabilities.write.stage
        ? await tracker.setStage(member.ref, TicketGroups.stageOf(group.level).workStage, signal)
          .catch((error: unknown): TrackerResult<{ label: string }> => ({ ok: false, error: { kind: 'other', detail: ErrorText.of(error) } }))
        : { ok: true, value: { label: '' } }
      if (signal.aborted) return
      const commentResult: TrackerResult<void> = levelResult.ok && kind.capabilities.write.comment
        ? await tracker.upsertMarkedComment(member.ref, WriteBack.markerConst, comment, signal)
          .catch((error: unknown): TrackerResult<void> => ({ ok: false, error: { kind: 'other', detail: ErrorText.of(error) } }))
        : levelResult.ok ? { ok: true, value: undefined } : levelResult
      if (signal.aborted) return
      const nextState: WriteState = levelResult.ok && commentResult.ok
        ? { state: 'written', label: levelResult.value.label }
        : { state: 'failed', detail: (!levelResult.ok ? levelResult.error.detail : !commentResult.ok ? commentResult.error.detail : 'write failed') }
      await this.setGroupWriteState(group.key, member.ref.ticket, nextState)
      ctx.changed()
    }
  }

  private async withdrawGroup(
    input: {
      group: TicketGroup
      kind: TrackerKind
      tracker: TicketTracker
      ctx: Pick<SnapinContext, 'now' | 'changed'>
    },
    signal: AbortSignal,
  ): Promise<void> {
    const { group, kind, tracker, ctx } = input
    const comment = WriteBack.withdrawnComment(ctx.now())
    for (const member of group.members) {
      if (signal.aborted) return
      if (kind.capabilities.write.stage) {
        const cleared = await tracker.setStage(member.ref, null, signal)
          .catch((error: unknown): TrackerResult<{ label: string }> => ({ ok: false, error: { kind: 'other', detail: ErrorText.of(error) } }))
        if (!cleared.ok) this.report(`Tickets withdraw stage on ${member.displayRef}: ${cleared.error.detail}`)
      }
      if (signal.aborted) return
      if (kind.capabilities.write.comment) {
        const edited = await tracker.upsertMarkedComment(member.ref, WriteBack.markerConst, comment, signal)
          .catch((error: unknown): TrackerResult<void> => ({ ok: false, error: { kind: 'other', detail: ErrorText.of(error) } }))
        if (!edited.ok) this.report(`Tickets withdraw comment on ${member.displayRef}: ${edited.error.detail}`)
      }
    }
  }

  private async writeNotReady(
    input: {
      binding: string
      entry: ProposedNotReady
      tracker: TicketTracker
      ctx: Pick<SnapinContext, 'now' | 'changed'>
    },
    signal: AbortSignal,
  ): Promise<void> {
    const { binding, entry, tracker, ctx } = input
    const ticketId = entry.ticket.ref.ticket
    if (signal.aborted) return
    await this.setNotReadyWriteState(binding, ticketId, { state: 'pending' })
    ctx.changed()
    const posted: TrackerResult<void> = await tracker.upsertMarkedComment(entry.ticket.ref, WriteBack.markerConst,
      WriteBack.notReadyComment(entry), signal)
      .catch((error: unknown): TrackerResult<void> => ({ ok: false, error: { kind: 'other', detail: ErrorText.of(error) } }))
    if (signal.aborted) return
    const nextState: WriteState = posted.ok ? { state: 'written', label: '' } : { state: 'failed', detail: posted.error.detail }
    await this.setNotReadyWriteState(binding, ticketId, nextState)
    ctx.changed()
  }

  private async setGroupWriteState(groupKey: string, ticketId: string, state: WriteState): Promise<void> {
    await this.store.update((doc) => ({
      ...doc,
      groups: doc.groups.map((entry) => entry.key !== groupKey ? entry
        : { ...entry, writeBack: { ...entry.writeBack, [ticketId]: state } }),
    }))
  }

  private async setNotReadyWriteState(binding: string, ticketId: string, state: WriteState): Promise<void> {
    await this.store.update((doc) => ({
      ...doc,
      proposals: doc.proposals.map((proposal) => proposal.binding !== binding ? proposal
        : {
          ...proposal,
          notReady: proposal.notReady.map((entry) => entry.ticket.ref.ticket !== ticketId ? entry
            : { ...entry, accepted: true, writeBack: state }),
        }),
    }))
  }
}
