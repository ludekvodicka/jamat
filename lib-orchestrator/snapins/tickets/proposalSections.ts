import type { SnapinAction, SnapinCard, SnapinCardPicker, SnapinItemView, SnapinSection, SnapinTableRow, SnapinText } from '../snapinsApi.types'
import { OverviewSections, type OverviewTracker, type SnapshotProject } from './overviewSections'
import { ProjectSections } from './projectSections'
import type { Binding } from './ticketBinder'
import { TicketGroups, type TicketGroup, type WriteState } from './ticketGroups'
import { TicketProposals } from './ticketProposals'
import type { ProposedGroup, ProposedNotReady, TriageProposal } from './triage/triageSchema'

export interface ProposalInput {
  projectScope: string
  tracker: OverviewTracker
  entry: SnapshotProject
  binding: Extract<Binding, { state: 'bound' }>
  proposal: TriageProposal | null
  groups: TicketGroup[]
  items: SnapinItemView[]
}

/** Composes the `proposal:<h>` review tab as pure snap-in sections (D4, D18, U17). */
export class ProposalSections {
  static of(input: ProposalInput): SnapinSection[] {
    const name = OverviewSections.leaf(input.binding.target.projectPath)
    const back: SnapinAction = {
      id: 'tickets.openProject',
      label: `${name} tickets`,
      scope: 'kind',
      tone: 'secondary',
      opens: { scope: input.projectScope, title: `${name} tickets` },
    }
    if (input.proposal === null) {
      return [
        { kind: 'header', title: `Proposal · ${name}`, back, actions: [] },
        { kind: 'notice', tone: 'info', text: 'No triage proposal for this project yet.', actions: [back] },
      ]
    }

    const reconciled = TicketProposals.reconcile(input.proposal, input.entry.tickets, input.groups)
    const { proposal, changedKeys } = reconciled
    const activeGroups = proposal.groups.filter((group) => group.state !== 'rejected').sort((a, b) => a.position - b.position)
    const rejectedGroups = proposal.groups.filter((group) => group.state === 'rejected')
    const orderedGroups = [...activeGroups, ...rejectedGroups]
    const byId = new Map(proposal.groups.map((group) => [group.id, group]))
    const groupsByKey = new Map(input.groups.map((group) => [group.key, group]))
    const itemsByKey = new Map(input.items.map((item) => [item.key, item]))

    const timestamp = ProposalSections.formatDateTime(proposal.createdAt)
    const detail = `${ProjectSections.profileLabel(proposal.profile)} · ${timestamp} · ${proposal.inputCount} ticket${proposal.inputCount === 1 ? '' : 's'} → `
      + `${activeGroups.length} group${activeGroups.length === 1 ? '' : 's'}, ${proposal.notReady.length} not ready`

    const sections: SnapinSection[] = [{ kind: 'header', title: `Proposal · ${name}`, detail, back, actions: [] }]

    if (reconciled.outdated) {
      const parts: string[] = []
      if (reconciled.closed.length > 0) {
        const refs = ProposalSections.formatList(reconciled.closed.map((member) => TicketProposals.shortRef(member)))
        parts.push(`${refs} closed and left ${reconciled.closed.length === 1 ? 'its group' : 'their groups'}`)
      }
      if (reconciled.changed.length > 0) {
        const refs = ProposalSections.formatList(reconciled.changed.map((member) => TicketProposals.shortRef(member)))
        parts.push(`${refs} changed since ${ProposalSections.formatTime(proposal.createdAt)}`)
      }
      if (reconciled.newTickets.length > 0)
        parts.push(`${reconciled.newTickets.length} new ticket${reconciled.newTickets.length === 1 ? '' : 's'} not triaged`)
      sections.push({
        kind: 'notice',
        tone: 'warning',
        text: `Outdated: ${parts.join(' · ')}`,
        actions: [{ id: 'tickets.proposalRerun', label: 'Re-run unaccepted', scope: 'kind', tone: 'secondary' }],
      })
    }

    const cards: SnapinCard[] = orderedGroups.map((group) =>
      ProposalSections.cardOf(group, byId, changedKeys, groupsByKey, itemsByKey, input.tracker.instance.writeTriage))
    const acceptedCount = activeGroups.filter((group) => group.state === 'accepted').length
    const remainingProposed = activeGroups.filter((group) => group.state === 'proposed').length
    const readyToQueue = input.groups.filter((group) => group.binding === input.projectScope && group.stage === 'accepted').length
    const footerActions: SnapinAction[] = []
    if (remainingProposed > 0)
      footerActions.push({ id: 'tickets.proposalAcceptAll', label: 'Accept all remaining', scope: 'kind', tone: 'secondary' })
    if (readyToQueue > 0 || activeGroups.length > 0)
      footerActions.push({ id: 'tickets.proposalQueue', label: `Queue accepted (${readyToQueue})`, scope: 'kind', tone: 'primary' })

    sections.push({
      kind: 'cards',
      cards,
      footer: {
        text: `Accepted ${acceptedCount} of ${activeGroups.length} group${activeGroups.length === 1 ? '' : 's'}`,
        actions: footerActions,
      },
    })

    if (proposal.notReady.length > 0) {
      sections.push({
        kind: 'table',
        title: `Not ready · ${proposal.notReady.length} · not launchable, comment only if you accept`,
        columns: [
          { id: 'ticket', label: '#', align: 'end' },
          { id: 'title', label: 'Ticket', align: 'start' },
          { id: 'reason', label: 'Reason', align: 'start' },
          { id: 'status', label: 'Status', align: 'start' },
        ],
        rows: proposal.notReady.map((entry): SnapinTableRow => ProposalSections.notReadyRow(entry, changedKeys)),
        actions: [],
      })
    }

    return sections
  }

  private static cardOf(
    group: ProposedGroup,
    byId: ReadonlyMap<string, ProposedGroup>,
    changedKeys: ReadonlySet<string>,
    groupsByKey: ReadonlyMap<string, TicketGroup>,
    itemsByKey: ReadonlyMap<string, SnapinItemView>,
    writeTriage: boolean,
  ): SnapinCard {
    const badges: SnapinText[] = []
    for (const depId of group.after) {
      const dep = byId.get(depId)
      badges.push({ text: `after ${dep ? dep.position : depId}`, tone: 'active' })
    }
    if (group.edited) badges.push({ text: 'edited by you', tone: 'attention' })
    if (group.state !== 'proposed') {
      badges.push({ text: TicketGroups.levelLabel(group.level), tone: 'neutral' })
      badges.push({ text: group.mode.toUpperCase(), tone: 'neutral' })
    }
    let stateTone: SnapinCard['tone']
    switch (group.state) {
      case 'proposed': stateTone = 'neutral'; badges.push({ text: 'proposed', tone: 'neutral' }); break
      case 'accepted': stateTone = 'done'; badges.push({ text: 'accepted', tone: 'done' }); break
      case 'rejected': stateTone = 'neutral'; badges.push({ text: 'rejected', tone: 'neutral' }); break
      default: throw new Error(`Unknown proposal group state ${String(group.state satisfies never)}`)
    }

    const members: SnapinText[] = group.tickets.map((member) => {
      const short = TicketProposals.shortRef(member)
      return changedKeys.has(member.ref.ticket) ? { text: `${short} (changed)`, tone: 'attention' } : { text: short }
    })

    const pickers: SnapinCardPicker[] = group.state !== 'proposed' ? [] : [
      {
        id: 'level',
        value: group.level,
        options: TicketGroups.levelsConst.map((entry) => ({ value: entry, label: TicketGroups.levelLabel(entry) })),
        actionId: 'tickets.proposalLevel',
      },
      {
        id: 'mode',
        value: group.mode,
        options: [{ value: 'wt', label: 'WT' }, { value: 'wc', label: 'WC' }],
        actionId: 'tickets.proposalMode',
      },
    ]

    const lines: SnapinText[] = []
    const reasonText = group.originalReason ?? group.reason
    if (reasonText) lines.push({ text: reasonText })

    const levelLine = ProposalSections.levelLine(group)
    if (levelLine !== null) lines.push(levelLine)

    const hint = group.modeHint === null ? 'none'
      : group.modeReason ? `${group.modeHint.toUpperCase()} (${group.modeReason})` : group.modeHint.toUpperCase()
    lines.push({ text: `${group.mode.toUpperCase()}: ${ProposalSections.modeRuleOf(group)} · LLM hint: ${hint}` })

    if (group.after.length > 0) {
      const deps = group.after.map((depId) => {
        const dep = byId.get(depId)
        return dep ? `group ${dep.position}` : depId
      })
      lines.push({ text: `Order: starts after ${deps.join(', ')}` })
    }

    const actions: SnapinAction[] = []
    switch (group.state) {
      case 'proposed':
        actions.push(
          { id: 'tickets.proposalReject', label: 'Reject', scope: 'item', tone: 'secondary' },
          { id: 'tickets.proposalEdit', label: 'Edit', scope: 'item', tone: 'secondary' },
          { id: 'tickets.proposalAccept', label: 'Accept', scope: 'item', tone: 'primary' },
        )
        break
      case 'accepted': {
        const key = group.groupKey
        const item = key ? itemsByKey.get(key) : undefined
        const stored = key ? groupsByKey.get(key) : undefined
        const writeStatus = ProposalSections.writeBackLines(stored, writeTriage)
        lines.push(...writeStatus.lines)
        if (writeStatus.hasFailed)
          actions.push({ id: 'tickets.proposalRetryWrite', label: 'Retry', scope: 'item', tone: 'secondary' })
        const hasAttempt = item?.attemptId !== undefined || stored?.completedAt !== undefined
        if (!hasAttempt) actions.push({ id: 'tickets.proposalUnaccept', label: 'Un-accept', scope: 'item', tone: 'secondary' })
        break
      }
      case 'rejected':
        break
      default: throw new Error(`Unknown proposal group state ${String(group.state satisfies never)}`)
    }

    return {
      key: group.id,
      ...(group.state === 'rejected' ? {} : { index: group.position }),
      title: group.title,
      tone: stateTone,
      badges,
      members,
      pickers,
      lines,
      actions,
    }
  }

  private static levelLine(group: ProposedGroup): SnapinText | null {
    if (group.levelFrom === 'person') {
      const from = group.originalLevel ?? group.proposedLevel
      if (from !== group.level)
        return { text: `Level changed by you: ${TicketGroups.levelLabel(from)} → ${TicketGroups.levelLabel(group.level)}`, tone: 'attention' }
      return null
    }
    if (group.trackerLevels.length === 1 && group.level !== group.proposedLevel)
      return { text: `tracker: ${TicketGroups.levelLabel(group.trackerLevels[0]!)}, proposal: ${TicketGroups.levelLabel(group.proposedLevel)}`,
        tone: 'attention' }
    if (group.trackerLevels.length > 1)
      return { text: `tracker levels: ${group.trackerLevels.map((level) => TicketGroups.levelLabel(level)).join(', ')}, `
        + `proposal: ${TicketGroups.levelLabel(group.proposedLevel)}`, tone: 'attention' }
    return null
  }

  private static modeRuleOf(group: ProposedGroup): string {
    if (group.mode === 'wc' && /worktree/i.test(group.modeRule) && !/no SVN worktrees/i.test(group.modeRule))
      return TicketProposals.modeRuleFor('wc')
    if (group.mode === 'wt' && /works in the project|no SVN worktrees/i.test(group.modeRule))
      return TicketProposals.modeRuleFor('wt')
    return group.modeRule
  }

  private static writeBackLines(group: TicketGroup | undefined, writeTriage: boolean): { lines: SnapinText[]; hasFailed: boolean } {
    if (!group) return { lines: [], hasFailed: false }
    const states = group.members.map((member) => ({ member, entry: group.writeBack[member.ref.ticket] as WriteState | undefined }))
    const total = group.members.length
    const written = states.filter((item): item is { member: typeof states[number]['member']; entry: Extract<WriteState, { state: 'written' }> } =>
      item.entry?.state === 'written')
    const failed = states.filter((item): item is { member: typeof states[number]['member']; entry: Extract<WriteState, { state: 'failed' }> } =>
      item.entry?.state === 'failed')
    const pending = states.filter(({ entry }) => entry?.state === 'pending')
    // Keep recorded write-back lines even after `writeTriage` is later turned off; only cards without writes show Jamat-only.
    if (written.length === 0 && failed.length === 0 && pending.length === 0) {
      if (!writeTriage || (states.length > 0 && states.every(({ entry }) => entry?.state === 'off')))
        return { lines: [{ text: 'Tracker: triage kept in Jamat only', tone: 'neutral' }], hasFailed: false }
      return { lines: [], hasFailed: false }
    }
    const lines: SnapinText[] = []
    if (written.length > 0) {
      const label = written[0]!.entry.label
      const subject = label ? `${label} + triage comment` : 'triage comment'
      lines.push({ text: `Tracker: ${subject} written on ${written.length} of ${total} ticket${total === 1 ? '' : 's'}`, tone: 'done' })
    }
    if (pending.length > 0)
      lines.push({ text: `Tracker: writing triage (${written.length} of ${total} ticket${total === 1 ? '' : 's'})…`, tone: 'active' })
    for (const { member, entry } of failed)
      lines.push({ text: `Tracker write failed on ${TicketProposals.shortRef(member)}: ${entry.detail}`, tone: 'error' })
    return { lines, hasFailed: writeTriage && failed.length > 0 }
  }

  private static notReadyRow(entry: ProposedNotReady, changedKeys: ReadonlySet<string>): SnapinTableRow {
    const actions: SnapinAction[] = []
    let status: SnapinText
    if (!entry.accepted) {
      status = { text: 'not accepted', tone: 'neutral' }
      actions.push({ id: 'tickets.proposalAcceptNotReady', label: 'Accept', scope: 'item', tone: 'secondary' })
    } else if (entry.writeBack === undefined) status = { text: 'triage kept in Jamat only', tone: 'neutral' }
    else {
      const wb = entry.writeBack
      switch (wb.state) {
        case 'off': status = { text: 'triage kept in Jamat only', tone: 'neutral' }; break
        case 'pending': status = { text: 'writing comment…', tone: 'active' }; break
        case 'written': status = { text: 'comment written', tone: 'done' }; break
        case 'failed':
          status = { text: `write failed: ${wb.detail}`, tone: 'error' }
          actions.push({ id: 'tickets.proposalRetryNotReady', label: 'Retry', scope: 'item', tone: 'secondary' })
          break
        default: throw new Error(`Unknown write state ${String(wb satisfies never)}`)
      }
    }
    return {
      key: entry.ticket.ref.ticket,
      selectable: false,
      actions,
      cells: {
        ticket: {
          text: TicketProposals.shortRef(entry.ticket),
          ...(changedKeys.has(entry.ticket.ref.ticket) ? { tone: 'attention' as const } : {}),
        },
        title: { text: entry.ticket.title },
        reason: { text: entry.reason },
        status,
      },
    }
  }

  private static formatDateTime(ms: number): string {
    const d = new Date(ms)
    const pad = (n: number) => String(n).padStart(2, '0')
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
  }

  private static formatTime(ms: number): string {
    const d = new Date(ms)
    const pad = (n: number) => String(n).padStart(2, '0')
    return `${pad(d.getHours())}:${pad(d.getMinutes())}`
  }

  private static formatList(items: readonly string[]): string {
    if (items.length <= 1) return items[0] ?? ''
    if (items.length === 2) return `${items[0]} and ${items[1]}`
    return `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`
  }
}
