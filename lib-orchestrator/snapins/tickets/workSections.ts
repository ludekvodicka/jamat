import type { SnapinAction, SnapinItemView, SnapinSection, SnapinTableRow, SnapinTone } from '../snapinsApi.types'
import { TicketGroups, type TicketGroup } from './ticketGroups'
import { TicketStates, type GroupState } from './ticketStates'

export interface WorkInput {
  name: string
  groups: TicketGroup[]
  items: SnapinItemView[]
  limit: number
  sessionNumber(sessionId: string): string | null
}

/** The Work table of one project tab: its groups in Work, their state and the actions that apply to it. */
export class WorkSections {
  static of(input: WorkInput): SnapinSection[] {
    const groups = input.groups.filter((group) => group.stage === 'work').sort((a, b) => a.position - b.position)
    if (groups.length === 0) return []
    const states = groups.map((group) => TicketStates.group(group, input.items.find((item) => item.key === group.key), input.groups, input.items))
    const running = states.filter((state) => state === 'running').length
    const waiting = states.filter((state) => state === 'waiting-for-you').length
    return [{ kind: 'table', title: `Work · ${input.name}`, detail: `limit ${input.limit} · ${running} running · ${waiting} waiting for you`,
      columns: [{ id: 'position', label: '#', align: 'end' }, { id: 'group', label: 'Group', align: 'start' },
        { id: 'tickets', label: 'Tickets', align: 'start' }, { id: 'level', label: 'Level', align: 'start' },
        { id: 'mode', label: 'Mode', align: 'start' }, { id: 'state', label: 'State', align: 'start' }],
      rows: groups.map((group, index): SnapinTableRow => {
        const item = input.items.find((view) => view.key === group.key)
        const state = states[index]
        return { key: group.key, selectable: false, actions: WorkSections.actions(state, item),
          cells: { position: { text: String(group.position) }, group: { text: group.title },
            tickets: { text: group.members.map((member) => member.number === null ? member.displayRef : `#${member.number}`).join(', ') },
            level: { text: TicketGroups.levelLabel(group.level), chip: true }, mode: { text: group.mode.toUpperCase(), tag: true },
            state: { text: WorkSections.text(state, group, item, input), chip: true, tone: WorkSections.tone(state) } } }
      }),
      actions: [], footnote: 'implement groups start from the queue by themselves; plan levels wait for Start. '
        + 'Done = the result is committed and every ticket of the group is closed in the tracker.' }]
  }

  static text(state: GroupState, group: TicketGroup, item: SnapinItemView | undefined, input: Pick<WorkInput, 'groups' | 'items' | 'sessionNumber'>): string {
    const closed = `${group.closed} of ${group.members.length} closed`
    switch (state) {
      case 'ready-to-start': case 'queued': case 'ended': case 'launch-failed': return WorkSections.shortText(state)
      case 'waits-for-group': {
        const first = group.after.map((key) => input.groups.find((other) => other.key === key))
          .find((other) => other !== undefined && other.completedAt === undefined
            && input.items.find((entry) => entry.key === other.key)?.phase !== 'completed')
        return first ? `waits for group ${first.position}` : WorkSections.shortText(state)
      }
      case 'held': return item?.hold ? `held · ${item.hold.split('\n')[0]}` : 'held'
      case 'running': {
        const number = item?.sessionId ? input.sessionNumber(item.sessionId) : null
        return number ? `running · ${number}` : 'running'
      }
      case 'waiting-for-you': return item?.detail ? `waiting for you · ${item.detail}` : 'waiting for you'
      case 'blocked': return item?.detail ? `blocked · ${item.detail}` : 'blocked'
      case 'review': return `waits for review · ${closed}`
      case 'done': return `done · ${closed}`
      default: throw new Error(`Unknown group state ${String(state satisfies never)}`)
    }
  }

  static shortText(state: GroupState): string {
    switch (state) {
      case 'ready-to-start': return 'ready to start'
      case 'waits-for-group': return 'waits for an earlier group'
      case 'queued': return 'queued'
      case 'held': return 'held'
      case 'running': return 'running'
      case 'waiting-for-you': return 'waiting for you'
      case 'blocked': return 'blocked'
      case 'review': return 'waits for review'
      case 'done': return 'done'
      case 'ended': return 'ended without a result'
      case 'launch-failed': return 'launch failed'
      default: throw new Error(`Unknown group state ${String(state satisfies never)}`)
    }
  }

  static tone(state: GroupState): SnapinTone {
    switch (state) {
      case 'ready-to-start': case 'waits-for-group': case 'queued': return 'neutral'
      case 'running': return 'active'
      case 'held': case 'waiting-for-you': case 'blocked': case 'review': return 'attention'
      case 'done': return 'done'
      case 'ended': case 'launch-failed': return 'error'
      default: throw new Error(`Unknown group state ${String(state satisfies never)}`)
    }
  }

  /**
   * The manager's item actions, except where the group's own state decides: Start for a group that is
   * ready to start, Retry and Release tickets for an ended one.
   */
  private static actions(state: GroupState, item: SnapinItemView | undefined): SnapinAction[] {
    const managed = item?.actions ?? []
    const start: SnapinAction = { id: 'shared.solveSelected', label: 'Start', scope: 'item', tone: 'primary' }
    switch (state) {
      case 'ready-to-start':
        return [start, ...managed.filter((action) => action.id !== 'shared.restart' && action.id !== 'shared.release')]
      case 'ended': case 'launch-failed':
        return [{ id: 'shared.restart', label: 'Retry', scope: 'item', tone: 'primary' },
          { id: 'tickets.release', label: 'Release tickets', scope: 'item', tone: 'secondary' },
          ...managed.filter((action) => action.id !== 'shared.restart' && action.id !== 'shared.release')]
      case 'waits-for-group': case 'queued': case 'held': case 'running': case 'waiting-for-you': case 'blocked': case 'review': case 'done':
        return managed
      default: throw new Error(`Unknown group state ${String(state satisfies never)}`)
    }
  }
}
