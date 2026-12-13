import type { SnapinItemView } from '../snapinsApi.types'
import type { TicketGroup } from './ticketGroups'
import type { TrackerTicket } from './trackers/ticketTracker.types'

export type TicketState = 'ready' | 'blocked' | 'waiting' | 'proposed' | 'accepted' | 'queued' | 'in-session' | 'not-ready'
export type GroupState = 'ready-to-start' | 'waits-for-group' | 'queued' | 'held' | 'running' | 'waiting-for-you' | 'blocked'
  | 'review' | 'done' | 'ended' | 'launch-failed'
/** The state chips of Project tickets; each covers one or more ticket states. */
export type TicketFilter = 'ready' | 'blocked' | 'waiting' | 'session' | 'triaged'

/** The one state list both ticket panels and the Work table read; labels are composed by the sections. */
export class TicketStates {
  static readonly filtersConst: readonly TicketFilter[] = ['ready', 'blocked', 'waiting', 'session', 'triaged']

  /** A group's own state wins over the tracker's; an open blocker or a waiting label otherwise decides. */
  static ticket(ticket: TrackerTicket, local: { group?: TicketGroup; item?: SnapinItemView; proposed: boolean; notReady: boolean }): TicketState {
    if (local.group) {
      switch (local.group.stage) {
        case 'accepted': return 'accepted'
        case 'work': return TicketStates.inSession(local.item) ? 'in-session' : 'queued'
        default: throw new Error(`Unknown group stage ${String(local.group.stage satisfies never)}`)
      }
    }
    if (local.proposed) return 'proposed'
    if (local.notReady) return 'not-ready'
    if (ticket.waiting !== null) return 'waiting'
    if (ticket.blockedBy.length > 0) return 'blocked'
    return 'ready'
  }

  static filterOf(state: TicketState): TicketFilter {
    switch (state) {
      case 'ready': return 'ready'
      case 'blocked': return 'blocked'
      case 'waiting': return 'waiting'
      case 'queued': case 'in-session': return 'session'
      case 'proposed': case 'accepted': case 'not-ready': return 'triaged'
      default: throw new Error(`Unknown ticket state ${String(state satisfies never)}`)
    }
  }

  /**
   * A group's state from its item view: the manager's phase, the source's own completion and release,
   * and hard order over the binding's other groups.
   */
  static group(group: TicketGroup, item: SnapinItemView | undefined, all: readonly TicketGroup[], items: readonly SnapinItemView[]): GroupState {
    if (group.completedAt !== undefined) return 'done'
    const startable = (): GroupState => group.after.some((key) => all.some((other) => other.key === key && other.completedAt === undefined)
      && items.find((entry) => entry.key === key)?.phase !== 'completed') ? 'waits-for-group' : 'ready-to-start'
    const phase = item?.phase ?? 'ready'
    switch (phase) {
      case 'ready': return startable()
      case 'queued': return 'queued'
      case 'held': return 'held'
      case 'pending': case 'working': return 'running'
      case 'waiting': return 'waiting-for-you'
      case 'blocked': return 'blocked'
      case 'review': return 'review'
      case 'completed': return item?.attemptId !== undefined && item.attemptId === group.advancedAttempt ? startable() : 'done'
      case 'ended':
        if (item?.attemptId !== undefined && item.attemptId === group.releasedAttempt) return startable()
        return item?.endedReason === 'never-created' || item?.endedReason?.startsWith('create-refused:') ? 'launch-failed' : 'ended'
      default: throw new Error(`Unknown item phase ${String(phase satisfies never)}`)
    }
  }

  /** An attempt that is open or waits for review keeps its tickets in a session. */
  static inSession(item: SnapinItemView | undefined): boolean {
    const phase = item?.phase
    switch (phase) {
      case 'pending': case 'working': case 'waiting': case 'blocked': case 'review': return true
      case undefined: case 'ready': case 'queued': case 'held': case 'completed': case 'ended': return false
      default: throw new Error(`Unknown item phase ${String(phase satisfies never)}`)
    }
  }
}
