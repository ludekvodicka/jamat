import type { ConcernOption, ConcernRule, TrackerTicket } from './ticketTracker.types'

export class ConcernRules {
  /**
   * Whether a ticket concerns the person under a rule. An `any` rule matches when one of its terms does.
   * Neutral ticket fields carry no mentions, so `mentionsMe` never matches here.
   */
  static matches(ticket: TrackerTicket, rule: ConcernRule, me: { id: string } | null): boolean {
    switch (rule.kind) {
      case 'all': return true
      case 'any':
        return (rule.assignedToMe === true && me !== null && ticket.assignee?.id === me.id)
          || (rule.createdByMe === true && me !== null && ticket.authorId === me.id)
          || (rule.labels ?? []).some((label) => ticket.labels.includes(label))
      default: throw new Error(`Unknown concern rule ${JSON.stringify(rule satisfies never)}`)
    }
  }

  /** The options a rule uses, to check it against the options of its tracker kind. */
  static options(rule: ConcernRule): ConcernOption[] {
    switch (rule.kind) {
      case 'all': return ['all']
      case 'any': {
        const used: ConcernOption[] = []
        if (rule.assignedToMe) used.push('assignedToMe')
        if (rule.createdByMe) used.push('createdByMe')
        if (rule.mentionsMe) used.push('mentionsMe')
        if (rule.labels?.length) used.push('hasLabel')
        return used
      }
      default: throw new Error(`Unknown concern rule ${JSON.stringify(rule satisfies never)}`)
    }
  }
}
