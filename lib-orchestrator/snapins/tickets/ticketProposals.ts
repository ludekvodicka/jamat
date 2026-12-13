import type { PassMode, SnapinForm, SnapinFormField, SnapinItemView, SnapinOption } from '../snapinsApi.types'
import { TicketGroups, type GroupMember, type TicketGroup, type TicketLevel, type WriteState } from './ticketGroups'
import type { TicketBindingTarget } from './ticketsSettings'
import type { TicketsStateDocument } from './ticketsStore'
import type { TrackerTicket } from './trackers/ticketTracker.types'
import { Proposals, type ProposedGroup, type ProposedNotReady, type TriageProposal } from './triage/triageSchema'

export interface ReconciledProposal {
  proposal: TriageProposal
  closed: GroupMember[]
  changed: GroupMember[]
  newTickets: TrackerTicket[]
  changedKeys: ReadonlySet<string>
  outdated: boolean
}

export type ProposalMutation<T> =
  | ({ ok: true } & T)
  | { ok: false; code: 'invalid-items' | 'invalid-value' | 'refused'; detail: string }

/**
 * Pure domain rules for reviewing, editing, accepting, rejecting, un-accepting, queuing and
 * reconciling LLM triage proposals (D13, D18, U17).
 */
export class TicketProposals {
  static shortRef(member: Pick<GroupMember, 'number' | 'displayRef'>): string {
    return member.number === null ? member.displayRef : `#${member.number}`
  }

  /**
   * Projects the stored proposal against the current open tickets without mutating storage: closed
   * tickets leave proposed groups and not-ready rows, changed fingerprints are flagged, and newly
   * opened tickets outside active groups count as not triaged.
   */
  static reconcile(
    proposal: TriageProposal,
    openTickets: readonly TrackerTicket[],
    groups: readonly TicketGroup[],
  ): ReconciledProposal {
    const openById = new Map(openTickets.map((ticket) => [ticket.ref.ticket, ticket]))
    const closed: GroupMember[] = []
    const changed: GroupMember[] = []
    const changedKeys = new Set<string>()
    const seenClosed = new Set<string>()
    const seenChanged = new Set<string>()

    const checkChanged = (member: GroupMember): void => {
      const current = openById.get(member.ref.ticket)
      if (!current) return
      const stored = proposal.fingerprints[member.ref.ticket]
      if (stored !== undefined && Proposals.fingerprint(current) !== stored && !seenChanged.has(member.ref.ticket)) {
        seenChanged.add(member.ref.ticket)
        changedKeys.add(member.ref.ticket)
        changed.push(member)
      }
    }

    const removedIds = new Set<string>()
    const nextGroups: ProposedGroup[] = []
    for (const group of proposal.groups) {
      if (group.state === 'rejected') {
        nextGroups.push(group)
        continue
      }
      if (group.state === 'accepted') {
        for (const member of group.tickets) checkChanged(member)
        nextGroups.push(group)
        continue
      }
      if (group.state !== 'proposed') throw new Error(`Unknown proposal group state ${String(group.state satisfies never)}`)
      const remaining: GroupMember[] = []
      for (const member of group.tickets) {
        if (openById.has(member.ref.ticket)) {
          remaining.push(member)
          checkChanged(member)
        } else if (!seenClosed.has(member.ref.ticket)) {
          seenClosed.add(member.ref.ticket)
          closed.push(member)
        }
      }
      if (remaining.length === 0) removedIds.add(group.id)
      else nextGroups.push({ ...group, tickets: remaining })
    }

    const cleanedGroups = removedIds.size === 0 ? nextGroups
      : nextGroups.map((group) => ({ ...group, after: group.after.filter((dep) => !removedIds.has(dep)) }))

    const nextNotReady = []
    for (const entry of proposal.notReady) {
      if (openById.has(entry.ticket.ref.ticket)) {
        nextNotReady.push(entry)
        checkChanged(entry.ticket)
      } else if (!seenClosed.has(entry.ticket.ref.ticket)) {
        seenClosed.add(entry.ticket.ref.ticket)
        closed.push(entry.ticket)
      }
    }

    const newTickets = openTickets.filter((ticket) => proposal.fingerprints[ticket.ref.ticket] === undefined
      && !TicketGroups.holding(groups, ticket.ref))

    const outdated = closed.length > 0 || changed.length > 0 || newTickets.length > 0
    return {
      proposal: { ...proposal, groups: TicketProposals.renumbered(cleanedGroups), notReady: nextNotReady },
      closed,
      changed,
      newTickets,
      changedKeys,
      outdated,
    }
  }

  /** Open tickets not held by any active group (proposed, rejected, not-ready and newly opened). */
  static unacceptedTickets(openTickets: readonly TrackerTicket[], groups: readonly TicketGroup[]): TrackerTicket[] {
    return openTickets.filter((ticket) => !TicketGroups.holding(groups, ticket.ref))
  }

  static setLevel(proposal: TriageProposal, groupId: string, level: unknown): ProposalMutation<{ proposal: TriageProposal }> {
    const found = TicketProposals.editableGroup(proposal, groupId)
    if (!found.ok) return found
    if (!TicketGroups.isLevel(level)) return { ok: false, code: 'invalid-value', detail: 'Choose a valid level' }
    if (found.group.level === level) return { ok: true, proposal }
    const updated: ProposedGroup = {
      ...found.group,
      level,
      levelFrom: 'person',
      originalLevel: found.group.originalLevel ?? found.group.level,
      originalReason: found.group.originalReason ?? found.group.reason,
      edited: true,
    }
    return { ok: true, proposal: { ...proposal, groups: proposal.groups.map((entry) => entry.id === groupId ? updated : entry) } }
  }

  static modeRuleFor(mode: PassMode): string {
    switch (mode) {
      case 'wt': return 'the session gets its own worktree'
      case 'wc': return 'the session works in the project working copy'
      default: throw new Error(`Unknown pass mode ${String(mode satisfies never)}`)
    }
  }

  static setMode(proposal: TriageProposal, groupId: string, mode: unknown): ProposalMutation<{ proposal: TriageProposal }> {
    const found = TicketProposals.editableGroup(proposal, groupId)
    if (!found.ok) return found
    if (mode !== 'wt' && mode !== 'wc') return { ok: false, code: 'invalid-value', detail: 'Choose WT or WC' }
    if (found.group.mode === mode) return { ok: true, proposal }
    const updated: ProposedGroup = {
      ...found.group,
      mode,
      modeRule: TicketProposals.modeRuleFor(mode),
      originalReason: found.group.originalReason ?? found.group.reason,
      edited: true,
    }
    return { ok: true, proposal: { ...proposal, groups: proposal.groups.map((entry) => entry.id === groupId ? updated : entry) } }
  }

  static editForm(proposal: TriageProposal, groupId: string): ProposalMutation<{ form: SnapinForm }> {
    const found = TicketProposals.editableGroup(proposal, groupId)
    if (!found.ok) return found
    const { group } = found
    const active = proposal.groups.filter((entry) => entry.state !== 'rejected').sort((a, b) => a.position - b.position)
    const otherActive = active.filter((entry) => entry.id !== groupId)
    const otherUnlocked = otherActive.filter((entry) => entry.state === 'proposed')
    const memberOptions: SnapinOption[] = [
      { value: 'stay', label: 'stay in this group' },
      ...otherUnlocked.map((other) => ({ value: `group:${other.id}`, label: `move to group ${other.position}: ${other.title}` })),
      { value: 'new', label: 'new group' },
      { value: 'untriaged', label: 'not triaged' },
    ]
    const fields: SnapinFormField[] = [
      { kind: 'text', id: 'title', label: 'Title', value: group.title },
      { kind: 'select', id: 'level', label: 'Level', value: group.level, required: true,
        options: TicketGroups.levelsConst.map((entry) => ({ value: entry, label: TicketGroups.levelLabel(entry) })) },
      { kind: 'select', id: 'mode', label: 'Mode', value: group.mode,
        options: [{ value: 'wt', label: 'WT (own worktree)' }, { value: 'wc', label: 'WC (project working copy)' }] },
      { kind: 'choicePerRow', id: 'members', label: 'Members',
        rows: group.tickets.map((member) => ({ key: member.ref.ticket, label: `${TicketProposals.shortRef(member)} ${member.title}`, value: 'stay' })),
        options: memberOptions },
      { kind: 'number', id: 'position', label: 'Position', value: group.position, min: 1, max: Math.max(1, active.length) },
      { kind: 'checks', id: 'after', label: 'Start after',
        options: otherActive.map((other) => ({ value: other.id, label: `Group ${other.position}: ${other.title}` })),
        values: group.after.filter((id) => otherActive.some((other) => other.id === id)) },
    ]
    return { ok: true, form: { title: `Edit group ${group.position}`, submit: 'Save', fields } }
  }

  static applyEdit(
    doc: TicketsStateDocument,
    binding: string,
    groupId: string,
    value: Record<string, unknown>,
    openTickets: readonly TrackerTicket[],
  ): ProposalMutation<{ doc: TicketsStateDocument }> {
    const proposal = doc.proposals.find((entry) => entry.binding === binding)
    if (!proposal) return { ok: false, code: 'refused', detail: 'No proposal is stored for this project' }
    const found = TicketProposals.editableGroup(proposal, groupId)
    if (!found.ok) return found
    const { group } = found

    const title = typeof value.title === 'string' ? value.title.trim() : group.title
    if (title === '') return { ok: false, code: 'invalid-value', detail: 'Group title is required' }

    const level: TicketLevel = value.level === undefined ? group.level
      : TicketGroups.isLevel(value.level) ? value.level : (null as unknown as TicketLevel)
    if (level === null) return { ok: false, code: 'invalid-value', detail: 'Choose a valid level' }

    const mode: PassMode = value.mode === undefined ? group.mode
      : value.mode === 'wt' || value.mode === 'wc' ? value.mode : (null as unknown as PassMode)
    if (mode === null) return { ok: false, code: 'invalid-value', detail: 'Choose WT or WC' }

    const position = value.position === undefined ? group.position : Number(value.position)
    if (!Number.isInteger(position) || position < 1) return { ok: false, code: 'invalid-value', detail: 'Position must be a positive integer' }

    const activeIds = new Set(proposal.groups.filter((entry) => entry.state !== 'rejected').map((entry) => entry.id))
    let after = group.after
    if (value.after !== undefined) {
      if (!Array.isArray(value.after) || value.after.some((entry) => typeof entry !== 'string'))
        return { ok: false, code: 'invalid-value', detail: 'Invalid Start after selection' }
      const chosen = [...new Set(value.after as string[])]
      if (chosen.some((dep) => dep === groupId || !activeIds.has(dep)))
        return { ok: false, code: 'invalid-value', detail: 'Start after must name other active groups' }
      after = chosen
    }

    const moves = value.members
    if (moves !== undefined && (typeof moves !== 'object' || moves === null || Array.isArray(moves)))
      return { ok: false, code: 'invalid-value', detail: 'Invalid members assignment' }
    const moveMap = (moves ?? {}) as Record<string, unknown>

    const stay: GroupMember[] = []
    const toGroup = new Map<string, GroupMember[]>()
    const toNew: GroupMember[] = []
    for (const member of group.tickets) {
      const dest = moveMap[member.ref.ticket] ?? 'stay'
      if (dest === 'stay') stay.push(member)
      else if (dest === 'new') toNew.push(member)
      else if (dest === 'untriaged') continue
      else if (typeof dest === 'string' && dest.startsWith('group:')) {
        const targetId = dest.slice('group:'.length)
        const target = proposal.groups.find((entry) => entry.id === targetId)
        if (!target || target.id === groupId || target.state !== 'proposed')
          return { ok: false, code: 'invalid-value', detail: `Cannot move ${TicketProposals.shortRef(member)} to ${dest}` }
        const list = toGroup.get(targetId) ?? []
        list.push(member)
        toGroup.set(targetId, list)
      } else return { ok: false, code: 'invalid-value', detail: `Unknown member destination ${String(dest)}` }
    }

    const openById = new Map(openTickets.map((ticket) => [ticket.ref.ticket, ticket]))
    const levelOfMember = (member: GroupMember): TicketLevel | null => {
      const open = openById.get(member.ref.ticket)
      return open === undefined ? null : TicketGroups.trackerLevel(open)
    }
    const trackerLevelsOf = (members: readonly GroupMember[]): TicketLevel[] => [...new Set(members.flatMap((member) => levelOfMember(member) ?? []))]

    let nextGroups: ProposedGroup[] = []
    for (const entry of proposal.groups) {
      if (entry.id === groupId) {
        if (stay.length === 0) continue
        const levelChanged = level !== group.level
        nextGroups.push({
          ...entry,
          title,
          tickets: stay,
          level,
          trackerLevels: openTickets.length > 0 ? trackerLevelsOf(stay) : entry.trackerLevels,
          levelFrom: levelChanged ? 'person' : entry.levelFrom,
          originalLevel: levelChanged ? (entry.originalLevel ?? group.level) : entry.originalLevel,
          mode,
          modeRule: mode === entry.mode ? entry.modeRule : TicketProposals.modeRuleFor(mode),
          after,
          originalReason: entry.originalReason ?? entry.reason,
          edited: true,
        })
        continue
      }
      const added = toGroup.get(entry.id)
      if (added && added.length > 0) {
        const merged = [...entry.tickets, ...added]
        nextGroups.push({
          ...entry,
          tickets: merged,
          trackerLevels: openTickets.length > 0 ? trackerLevelsOf(merged) : entry.trackerLevels,
          originalReason: entry.originalReason ?? entry.reason,
          edited: true,
        })
      } else nextGroups.push(entry)
    }

    if (stay.length === 0)
      nextGroups = nextGroups.map((entry) => ({ ...entry, after: entry.after.filter((dep) => dep !== groupId) }))

    if (toNew.length > 0) {
      const existingIds = new Set(nextGroups.map((entry) => entry.id))
      let n = nextGroups.length + 1
      while (existingIds.has(`g${n}`)) n += 1
      const newLevels = openTickets.length > 0 ? trackerLevelsOf(toNew) : []
      const allSame = openTickets.length > 0 && toNew.every((member) => levelOfMember(member) !== null)
        && newLevels.length === 1
      const newLevel = allSame ? newLevels[0]! : group.level
      nextGroups.push({
        id: `g${n}`,
        title: toNew[0]!.title,
        tickets: toNew,
        level: newLevel,
        proposedLevel: group.level,
        trackerLevels: newLevels,
        levelFrom: allSame ? 'tracker' : 'person',
        originalLevel: newLevel,
        mode: group.mode,
        modeRule: group.modeRule,
        modeHint: null,
        modeReason: '',
        position: nextGroups.length + 1,
        after: [],
        reason: 'Created by you',
        originalReason: 'Created by you',
        edited: true,
        state: 'proposed',
      })
    }

    if (TicketProposals.hasCycle(nextGroups.filter((entry) => entry.state !== 'rejected')))
      return { ok: false, code: 'invalid-value', detail: 'Start after dependencies cannot form a cycle' }

    // Apply requested position among active (non-rejected) groups when the edited group remains.
    if (stay.length > 0 && position !== group.position) {
      const activeList = nextGroups.filter((entry) => entry.state !== 'rejected').sort((a, b) => a.position - b.position)
      const rejectedList = nextGroups.filter((entry) => entry.state === 'rejected')
      const idx = activeList.findIndex((entry) => entry.id === groupId)
      if (idx >= 0) {
        const [moved] = activeList.splice(idx, 1)
        const targetIdx = Math.min(activeList.length, Math.max(0, position - 1))
        activeList.splice(targetIdx, 0, moved!)
      }
      nextGroups = [...activeList.map((entry, index) => ({ ...entry, position: index + 1 })), ...rejectedList]
    } else nextGroups = TicketProposals.renumbered(nextGroups)

    const nextProposal: TriageProposal = { ...proposal, groups: nextGroups }
    const nextDoc = TicketProposals.syncGroupsWithProposal({
      ...doc,
      proposals: doc.proposals.map((entry) => entry.binding === binding ? nextProposal : entry),
    }, nextProposal)
    return { ok: true, doc: nextDoc }
  }

  static accept(
    doc: TicketsStateDocument,
    binding: string,
    groupId: string,
    target: TicketBindingTarget,
    trackerId: string,
    openTickets: readonly TrackerTicket[],
    initialWriteState: 'off' | 'pending' = 'off',
    directory?: string,
  ): ProposalMutation<{ doc: TicketsStateDocument; group: TicketGroup; proposal: TriageProposal }> {
    const proposal = doc.proposals.find((entry) => entry.binding === binding)
    if (!proposal) return { ok: false, code: 'refused', detail: 'No proposal is stored for this project' }
    const found = TicketProposals.editableGroup(proposal, groupId)
    if (!found.ok) return found
    const openSet = openTickets.length > 0 ? new Set(openTickets.map((ticket) => ticket.ref.ticket)) : null
    const openMembers = openSet ? found.group.tickets.filter((member) => openSet.has(member.ref.ticket)) : found.group.tickets
    if (openMembers.length === 0) return { ok: false, code: 'refused', detail: 'All tickets of this group are closed' }

    const mappedAfter = TicketProposals.afterKeysOf(found.group, proposal, doc.groups)
    const created = TicketGroups.create(doc.groups, {
      tracker: trackerId,
      binding,
      target,
      ...(directory === undefined ? {} : { directory }),
      tickets: openMembers,
      title: found.group.title,
      level: found.group.level,
      mode: found.group.mode,
      position: found.group.position,
      after: mappedAfter,
      origin: 'triage',
      proposalGroup: found.group.id,
      stage: 'accepted',
      confirmed: [],
    })
    if ('refused' in created) return { ok: false, code: 'invalid-items', detail: created.refused }

    const writeBack: Record<string, WriteState> = Object.fromEntries(
      created.members.map((member) => [member.ref.ticket, { state: initialWriteState }]),
    )
    const withWriteBack: TicketGroup = { ...created, writeBack }

    const nextProposal: TriageProposal = {
      ...proposal,
      groups: proposal.groups.map((entry) => entry.id === groupId
        ? { ...entry, tickets: openMembers, state: 'accepted' as const, groupKey: withWriteBack.key } : entry),
    }
    const nextDoc = TicketProposals.syncGroupsWithProposal({
      ...doc,
      groups: [...doc.groups, withWriteBack],
      proposals: doc.proposals.map((entry) => entry.binding === binding ? nextProposal : entry),
    }, nextProposal)
    const synced = nextDoc.groups.find((entry) => entry.key === withWriteBack.key) ?? withWriteBack
    return { ok: true, doc: nextDoc, group: synced, proposal: nextProposal }
  }

  static acceptAll(
    doc: TicketsStateDocument,
    binding: string,
    target: TicketBindingTarget,
    trackerId: string,
    openTickets: readonly TrackerTicket[],
    initialWriteState: 'off' | 'pending' = 'off',
    directory?: string,
  ): ProposalMutation<{ doc: TicketsStateDocument; accepted: TicketGroup[]; proposal: TriageProposal }> {
    const proposal = doc.proposals.find((entry) => entry.binding === binding)
    if (!proposal) return { ok: false, code: 'refused', detail: 'No proposal is stored for this project' }
    const pending = proposal.groups.filter((entry) => entry.state === 'proposed').sort((a, b) => a.position - b.position)
    if (pending.length === 0) return { ok: false, code: 'refused', detail: 'No proposed groups remain to accept' }
    let currentDoc = doc
    const accepted: TicketGroup[] = []
    for (const candidate of pending) {
      const result = TicketProposals.accept(currentDoc, binding, candidate.id, target, trackerId, openTickets, initialWriteState, directory)
      if (!result.ok) return result
      currentDoc = result.doc
      accepted.push(result.group)
    }
    const finalProposal = currentDoc.proposals.find((entry) => entry.binding === binding)!
    return { ok: true, doc: currentDoc, accepted, proposal: finalProposal }
  }

  /** Marks failed write-back tickets on an accepted group as pending again and returns their ids. */
  static retryWrite(
    doc: TicketsStateDocument,
    binding: string,
    groupId: string,
  ): ProposalMutation<{ doc: TicketsStateDocument; group: TicketGroup; proposal: TriageProposal; failedTickets: string[] }> {
    const proposal = doc.proposals.find((entry) => entry.binding === binding)
    if (!proposal) return { ok: false, code: 'refused', detail: 'No proposal is stored for this project' }
    const linked = proposal.groups.find((entry) => entry.id === groupId)
    if (!linked) return { ok: false, code: 'invalid-items', detail: `Unknown proposal group ${groupId}` }
    if (linked.state !== 'accepted' || !linked.groupKey)
      return { ok: false, code: 'refused', detail: 'Only an accepted group can retry tracker writes' }
    const group = doc.groups.find((entry) => entry.key === linked.groupKey)
    if (!group) return { ok: false, code: 'refused', detail: 'The accepted ticket group no longer exists' }
    const failedTickets = group.members
      .filter((member) => group.writeBack[member.ref.ticket]?.state === 'failed')
      .map((member) => member.ref.ticket)
    if (failedTickets.length === 0) return { ok: false, code: 'refused', detail: 'No failed tracker writes to retry' }
    const failedSet = new Set(failedTickets)
    const nextWriteBack: Record<string, WriteState> = { ...group.writeBack }
    for (const id of failedSet) nextWriteBack[id] = { state: 'pending' }
    const updatedGroup: TicketGroup = { ...group, writeBack: nextWriteBack }
    return {
      ok: true,
      doc: { ...doc, groups: doc.groups.map((entry) => entry.key === updatedGroup.key ? updatedGroup : entry) },
      group: updatedGroup,
      proposal,
      failedTickets,
    }
  }

  /** Accepts a not-ready row (or retries a failed comment write) and sets its write-back state. */
  static acceptNotReady(
    doc: TicketsStateDocument,
    binding: string,
    ticketId: string,
    initialWriteState: 'off' | 'pending',
    retryOnly: boolean,
  ): ProposalMutation<{ doc: TicketsStateDocument; entry: ProposedNotReady }> {
    const proposal = doc.proposals.find((entry) => entry.binding === binding)
    if (!proposal) return { ok: false, code: 'refused', detail: 'No proposal is stored for this project' }
    const entry = proposal.notReady.find((item) => item.ticket.ref.ticket === ticketId)
    if (!entry) return { ok: false, code: 'invalid-items', detail: `Unknown not-ready ticket ${ticketId}` }
    if (retryOnly) {
      if (!entry.accepted || entry.writeBack?.state !== 'failed')
        return { ok: false, code: 'refused', detail: 'No failed tracker write to retry for this ticket' }
    } else if (entry.accepted) return { ok: false, code: 'refused', detail: 'This not-ready ticket is already accepted' }
    const updated: ProposedNotReady = { ...entry, accepted: true, writeBack: { state: initialWriteState } }
    const nextProposal: TriageProposal = {
      ...proposal,
      notReady: proposal.notReady.map((item) => item.ticket.ref.ticket === ticketId ? updated : item),
    }
    return {
      ok: true,
      doc: { ...doc, proposals: doc.proposals.map((item) => item.binding === binding ? nextProposal : item) },
      entry: updated,
    }
  }

  static reject(doc: TicketsStateDocument, binding: string, groupId: string): ProposalMutation<{ doc: TicketsStateDocument }> {
    const proposal = doc.proposals.find((entry) => entry.binding === binding)
    if (!proposal) return { ok: false, code: 'refused', detail: 'No proposal is stored for this project' }
    const found = TicketProposals.editableGroup(proposal, groupId)
    if (!found.ok) return found
    const nextProposal: TriageProposal = {
      ...proposal,
      groups: proposal.groups.map((entry) => entry.id === groupId
        ? { ...entry, state: 'rejected' as const }
        : { ...entry, after: entry.after.filter((dep) => dep !== groupId) }),
    }
    return {
      ok: true,
      doc: { ...doc, proposals: doc.proposals.map((entry) => entry.binding === binding ? nextProposal : entry) },
    }
  }

  static unaccept(
    doc: TicketsStateDocument,
    binding: string,
    groupId: string,
    items: readonly SnapinItemView[],
  ): ProposalMutation<{ doc: TicketsStateDocument; removed: TicketGroup | null }> {
    const proposal = doc.proposals.find((entry) => entry.binding === binding)
    if (!proposal) return { ok: false, code: 'refused', detail: 'No proposal is stored for this project' }
    const group = proposal.groups.find((entry) => entry.id === groupId)
    if (!group) return { ok: false, code: 'invalid-items', detail: `Unknown proposal group ${groupId}` }
    if (group.state !== 'accepted' || !group.groupKey)
      return { ok: false, code: 'refused', detail: 'Only an accepted group can be un-accepted' }
    const key = group.groupKey
    const ticketGroup = doc.groups.find((entry) => entry.key === key) ?? null
    const item = items.find((entry) => entry.key === key)
    if (item?.attemptId !== undefined || ticketGroup?.completedAt !== undefined)
      return { ok: false, code: 'refused', detail: 'This group already has a session attempt and cannot be un-accepted' }

    const nextGroups = doc.groups
      .filter((entry) => entry.key !== key)
      .map((entry) => entry.after.includes(key) ? { ...entry, after: entry.after.filter((dep) => dep !== key) } : entry)
    const nextProposal: TriageProposal = {
      ...proposal,
      groups: proposal.groups.map((entry) => {
        if (entry.id !== groupId) return entry
        const { groupKey: _removed, ...rest } = entry
        return { ...rest, state: 'proposed' as const }
      }),
    }
    return {
      ok: true,
      doc: { ...doc, groups: nextGroups, proposals: doc.proposals.map((entry) => entry.binding === binding ? nextProposal : entry) },
      removed: ticketGroup,
    }
  }

  /**
   * Moves every `accepted` group of this binding into `work` and returns the `implement` keys in
   * position order for immediate enqueue; plan levels stay in Work waiting for Start (D13).
   */
  static queueAccepted(doc: TicketsStateDocument, binding: string): ProposalMutation<{ doc: TicketsStateDocument; queued: TicketGroup[]; enqueue: string[] }> {
    const proposal = doc.proposals.find((entry) => entry.binding === binding) ?? null
    const synced = proposal ? TicketProposals.syncGroupsWithProposal(doc, proposal) : doc
    const accepted = synced.groups
      .filter((entry) => entry.binding === binding && entry.stage === 'accepted')
      .sort((a, b) => a.position - b.position)
    if (accepted.length === 0) return { ok: false, code: 'refused', detail: 'No accepted groups to queue' }
    const keys = new Set(accepted.map((entry) => entry.key))
    const nextGroups = synced.groups.map((entry) => keys.has(entry.key) ? { ...entry, stage: 'work' as const } : entry)
    const queued = nextGroups.filter((entry) => keys.has(entry.key)).sort((a, b) => a.position - b.position)
    const enqueue = queued.filter((entry) => entry.level === 'implement').map((entry) => entry.key)
    return { ok: true, doc: { ...synced, groups: nextGroups }, queued, enqueue }
  }

  static rerunForm(proposal: TriageProposal, ticketCount: number): SnapinForm {
    const edited = proposal.groups.filter((entry) => entry.state === 'proposed' && entry.edited).sort((a, b) => a.position - b.position)
    const fields: SnapinFormField[] = [
      { kind: 'note', id: 'scope', label: 'Tickets',
        text: `${ticketCount} unaccepted and not-triaged ticket${ticketCount === 1 ? '' : 's'} will be triaged. Accepted groups stay locked.` },
      edited.length > 0
        ? { kind: 'note', id: 'edits', label: 'Edits that will be lost',
          text: edited.map((group) => `Group ${group.position}: ${group.title}`).join('\n'), tone: 'attention' }
        : { kind: 'note', id: 'edits', label: 'Edits', text: 'No unaccepted group edits will be lost.' },
      { kind: 'toggle', id: 'confirm', label: 'Discard unaccepted proposal and re-run triage', value: false },
    ]
    return { title: 'Re-run triage on unaccepted tickets', submit: 'Re-run triage', fields }
  }

  /**
   * Keeps still-accepted proposal groups from a previous proposal ahead of a re-run's new groups,
   * remapping any colliding group ids so cards and `after` edges stay unambiguous.
   */
  static mergePreservingAccepted(
    previous: TriageProposal | undefined,
    next: TriageProposal,
    groups: readonly TicketGroup[],
  ): TriageProposal {
    if (!previous) return next
    const activeKeys = new Set(groups.filter((group) => TicketGroups.active(group)).map((group) => group.key))
    const kept = previous.groups
      .filter((group) => group.state === 'accepted' && group.groupKey !== undefined && activeKeys.has(group.groupKey))
      .sort((a, b) => a.position - b.position)
    if (kept.length === 0) return next
    const usedIds = new Set(kept.map((group) => group.id))
    const idMap = new Map<string, string>()
    let suffix = 1
    for (const group of next.groups) {
      let id = group.id
      while (usedIds.has(id)) {
        id = `${group.id}-${suffix}`
        suffix += 1
      }
      usedIds.add(id)
      idMap.set(group.id, id)
    }
    const keptIds = new Set(kept.map((group) => group.id))
    const normalizedKept = kept.map((group, index) => ({
      ...group,
      position: index + 1,
      after: group.after.filter((dep) => keptIds.has(dep)),
    }))
    const shiftedNext = next.groups.map((group, index) => ({
      ...group,
      id: idMap.get(group.id) ?? group.id,
      position: normalizedKept.length + index + 1,
      after: group.after.map((dep) => idMap.get(dep) ?? dep),
    }))
    return {
      ...next,
      fingerprints: { ...previous.fingerprints, ...next.fingerprints },
      groups: [...normalizedKept, ...shiftedNext],
    }
  }

  private static editableGroup(proposal: TriageProposal, groupId: string): ProposalMutation<{ group: ProposedGroup }> {
    const group = proposal.groups.find((entry) => entry.id === groupId)
    if (!group) return { ok: false, code: 'invalid-items', detail: `Unknown proposal group ${groupId}` }
    if (group.state !== 'proposed') return { ok: false, code: 'refused', detail: 'Only a proposed group can be changed' }
    return { ok: true, group }
  }

  private static renumbered(groups: readonly ProposedGroup[]): ProposedGroup[] {
    const active = groups.filter((entry) => entry.state !== 'rejected').sort((a, b) => a.position - b.position)
      .map((entry, index) => ({ ...entry, position: index + 1 }))
    const rejected = groups.filter((entry) => entry.state === 'rejected')
    return [...active, ...rejected]
  }

  private static afterKeysOf(group: ProposedGroup, proposal: TriageProposal, groups: readonly TicketGroup[]): string[] {
    const existing = new Set(groups.map((entry) => entry.key))
    const keys: string[] = []
    for (const depId of group.after) {
      const dep = proposal.groups.find((entry) => entry.id === depId)
      if (dep?.groupKey && existing.has(dep.groupKey) && !keys.includes(dep.groupKey)) keys.push(dep.groupKey)
    }
    return keys
  }

  private static syncGroupsWithProposal(doc: TicketsStateDocument, proposal: TriageProposal): TicketsStateDocument {
    const byProposalGroup = new Map(proposal.groups.filter((entry) => entry.groupKey !== undefined).map((entry) => [entry.groupKey!, entry]))
    if (byProposalGroup.size === 0) return doc
    return {
      ...doc,
      groups: doc.groups.map((entry) => {
        const linked = byProposalGroup.get(entry.key)
        if (!linked) return entry
        const after = TicketProposals.afterKeysOf(linked, proposal, doc.groups)
        return { ...entry, position: linked.position, after }
      }),
    }
  }

  private static hasCycle(groups: readonly ProposedGroup[]): boolean {
    const edges = new Map(groups.map((group) => [group.id, new Set(group.after)]))
    const color = new Map<string, 'visiting' | 'visited'>()
    const visit = (id: string): boolean => {
      color.set(id, 'visiting')
      for (const next of edges.get(id) ?? []) {
        const state = color.get(next)
        if (state === 'visiting') return true
        if (state === undefined && visit(next)) return true
      }
      color.set(id, 'visited')
      return false
    }
    for (const group of groups)
      if (color.get(group.id) === undefined && visit(group.id)) return true
    return false
  }
}
