import { createHash } from 'node:crypto'
import { z } from 'zod'

import type { PassMode } from '../../snapinsApi.types'
import { TicketGroups, type GroupMember, type TicketLevel, type WriteState } from '../ticketGroups'
import type { TicketRef, TrackerTicket } from '../trackers/ticketTracker.types'
import type { TriageProfile } from './triageRunner'

const levelSchema = z.enum(['implement', 'plan', 'plan-coop', 'plan-coop-deep'])
const modeSchema = z.enum(['wt', 'wc'])
const profileSchema = z.enum(['claude', 'codex'])
const refSchema = z.object({ tracker: z.string(), project: z.string(), ticket: z.string() })
const memberSchema = z.object({
  ref: refSchema,
  displayRef: z.string(),
  url: z.string(),
  number: z.number().int().nullable(),
  title: z.string(),
})

/** Every object schema is strict with all keys required so Codex strict json_schema accepts it verbatim. */
const outputGroupSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  tickets: z.array(z.string().min(1)).min(1),
  level: levelSchema,
  after: z.array(z.string().min(1)),
  modeHint: modeSchema.nullable(),
  modeReason: z.string(),
  reason: z.string(),
}).strict()

const outputNotReadySchema = z.object({
  ticket: z.string().min(1),
  reason: z.string(),
}).strict()

export const triageOutputSchema = z.object({
  groups: z.array(outputGroupSchema),
  notReady: z.array(outputNotReadySchema),
}).strict()

export type TriageOutputGroup = z.infer<typeof outputGroupSchema>
export type TriageOutputNotReady = z.infer<typeof outputNotReadySchema>
export type TriageOutput = z.infer<typeof triageOutputSchema>

export interface ProposedGroup {
  id: string
  title: string
  tickets: GroupMember[]
  level: TicketLevel
  proposedLevel: TicketLevel
  trackerLevels: TicketLevel[]
  levelFrom?: 'llm' | 'tracker' | 'person'
  originalLevel?: TicketLevel
  mode: PassMode
  modeRule: string
  modeHint: PassMode | null
  modeReason: string
  position: number
  after: string[]
  reason: string
  originalReason?: string
  edited: boolean
  state: 'proposed' | 'accepted' | 'rejected'
  groupKey?: string
}

export interface ProposedNotReady {
  ticket: GroupMember
  reason: string
  accepted?: boolean
  writeBack?: WriteState
}

export interface TriageProposal {
  id: string
  /** Project scope `project:<h>`. */
  binding: string
  tracker: string
  project: string
  createdAt: number
  profile: TriageProfile
  model: string | null
  inputCount: number
  /** Per-ticket fingerprint keyed by `ticket.ref.ticket`, for stale proposal detection (D18). */
  fingerprints: Record<string, string>
  groups: ProposedGroup[]
  notReady: ProposedNotReady[]
}

export type TriageRunState = 'running' | 'done' | 'failed' | 'cancelled' | 'interrupted'

export interface TriageRun {
  id: string
  /** Project scope `project:<h>`. */
  binding: string
  tracker: string
  project: string
  profile: TriageProfile
  model: string | null
  ticketKeys: string[]
  ticketCount: number
  startedAt: number
  deadlineAt: number
  endedAt?: number
  state: TriageRunState
  error?: string
  rawOutput?: string
  proposalId?: string
}

const writeStateSchema: z.ZodType<WriteState> = z.discriminatedUnion('state', [
  z.object({ state: z.enum(['off', 'pending']) }),
  z.object({ state: z.literal('written'), label: z.string() }),
  z.object({ state: z.literal('failed'), detail: z.string() }),
])
const timeSchema = z.number().finite().nonnegative()

export const triageProposalSchema: z.ZodType<TriageProposal> = z.object({
  id: z.string().min(1),
  binding: z.string().min(1),
  tracker: z.string().min(1),
  project: z.string().min(1),
  createdAt: timeSchema,
  profile: profileSchema,
  model: z.string().nullable(),
  inputCount: z.number().int().nonnegative(),
  fingerprints: z.record(z.string(), z.string()),
  groups: z.array(z.object({
    id: z.string().min(1),
    title: z.string().min(1),
    tickets: z.array(memberSchema).min(1),
    level: levelSchema,
    proposedLevel: levelSchema,
    trackerLevels: z.array(levelSchema),
    levelFrom: z.enum(['llm', 'tracker', 'person']).optional(),
    originalLevel: levelSchema.optional(),
    mode: modeSchema,
    modeRule: z.string(),
    modeHint: modeSchema.nullable(),
    modeReason: z.string(),
    position: z.number().int().positive(),
    after: z.array(z.string().min(1)),
    reason: z.string(),
    originalReason: z.string().optional(),
    edited: z.boolean(),
    state: z.enum(['proposed', 'accepted', 'rejected']),
    groupKey: z.string().optional(),
  })),
  notReady: z.array(z.object({
    ticket: memberSchema,
    reason: z.string(),
    accepted: z.boolean().optional(),
    writeBack: writeStateSchema.optional(),
  })),
})

export const triageRunSchema: z.ZodType<TriageRun> = z.object({
  id: z.string().min(1),
  binding: z.string().min(1),
  tracker: z.string().min(1),
  project: z.string().min(1),
  profile: profileSchema,
  model: z.string().nullable(),
  ticketKeys: z.array(z.string()),
  ticketCount: z.number().int().nonnegative(),
  startedAt: timeSchema,
  deadlineAt: timeSchema,
  endedAt: timeSchema.optional(),
  state: z.enum(['running', 'done', 'failed', 'cancelled', 'interrupted']),
  error: z.string().optional(),
  rawOutput: z.string().optional(),
  proposalId: z.string().optional(),
})

/**
 * Validates the LLM triage output against the schema shape and all set, ordering and readiness
 * rules (D17, S12). Never substitutes defaults for invalid values.
 */
export class TriageSchema {
  static readonly zod = triageOutputSchema

  static check(
    value: unknown,
    ids: ReadonlySet<string>,
    tickets: readonly TrackerTicket[],
    lockedTicketKeys: ReadonlySet<string> = new Set(),
  ): { ok: true; value: TriageOutput } | { ok: false; errors: string[] } {
    const parsed = TriageSchema.zod.safeParse(value)
    if (!parsed.success)
      return { ok: false, errors: parsed.error.issues.map((issue) => `${issue.path.join('.') || 'root'}: ${issue.message}`) }
    const output = parsed.data
    const errors: string[] = []
    const byId = new Map(tickets.map((ticket) => [ticket.ref.ticket, ticket]))
    const groupIds = new Set<string>()
    for (const group of output.groups) {
      if (groupIds.has(group.id)) errors.push(`Duplicate group id ${group.id}`)
      groupIds.add(group.id)
    }

    const seen = new Set<string>()
    const groupByTicketKey = new Map<string, string>()
    const recordTicket = (id: string, where: string, groupId?: string): void => {
      if (!ids.has(id)) {
        errors.push(`Unknown ticket id ${id} in ${where}`)
        return
      }
      if (seen.has(id)) {
        errors.push(`Ticket ${id} is placed more than once`)
        return
      }
      seen.add(id)
      const ticket = byId.get(id)
      if (ticket !== undefined && groupId !== undefined) groupByTicketKey.set(TicketGroups.ticketKey(ticket.ref), groupId)
    }

    for (const group of output.groups)
      for (const id of group.tickets) recordTicket(id, `group ${group.id}`, group.id)
    for (const entry of output.notReady) recordTicket(entry.ticket, 'notReady')
    for (const id of ids)
      if (!seen.has(id)) errors.push(`Ticket ${id} is missing from groups and notReady`)

    const edges = new Map<string, Set<string>>()
    for (const group of output.groups) {
      const deps = new Set<string>()
      for (const dep of group.after) {
        if (!groupIds.has(dep)) errors.push(`Group ${group.id} references unknown group ${dep} in after`)
        else deps.add(dep)
      }
      edges.set(group.id, deps)
    }

    for (const group of output.groups) {
      for (const id of group.tickets) {
        const ticket = byId.get(id)
        if (ticket === undefined) continue
        if (ticket.waiting !== null)
          errors.push(`Ticket ${id} (${ticket.displayRef}) is waiting/${ticket.waiting} and cannot be placed in launchable group ${group.id}`)
        for (const blocker of ticket.blockedBy) {
          const blockerKey = TicketGroups.ticketKey(blocker)
          if (lockedTicketKeys.has(blockerKey)) continue
          const blockerGroup = groupByTicketKey.get(blockerKey)
          if (blockerGroup === undefined)
            errors.push(`Ticket ${id} (${ticket.displayRef}) is blocked by open ticket ${blocker.ticket} outside launchable groups`)
          else if (blockerGroup !== group.id) edges.get(group.id)?.add(blockerGroup)
        }
      }
    }

    if (TriageSchema.hasCycle(output.groups.map((group) => group.id), edges))
      errors.push('Group after dependencies contain a cycle')

    return errors.length === 0 ? { ok: true, value: output } : { ok: false, errors }
  }

  private static hasCycle(nodes: readonly string[], edges: ReadonlyMap<string, ReadonlySet<string>>): boolean {
    const color = new Map<string, 'visiting' | 'visited'>()
    const visit = (node: string): boolean => {
      color.set(node, 'visiting')
      for (const next of edges.get(node) ?? []) {
        const state = color.get(next)
        if (state === 'visiting') return true
        if (state === undefined && visit(next)) return true
      }
      color.set(node, 'visited')
      return false
    }
    for (const node of nodes)
      if (color.get(node) === undefined && visit(node)) return true
    return false
  }
}

export interface ProposalBuildInput {
  id: string
  binding: string
  tracker: string
  project: string
  createdAt: number
  profile: TriageProfile
  model: string | null
  output: TriageOutput
  tickets: readonly TrackerTicket[]
  defaultMode: { mode: PassMode; rule: string }
}

/** Builds a stored `TriageProposal` from validated LLM output, applying D14, D17 and D18 rules. */
export class Proposals {
  static fingerprint(ticket: TrackerTicket): string {
    // State-level fields only: snapshots from list() omit body and comments, so hashing them would falsely flag unchanged proposals as stale.
    const payload = [
      ticket.state,
      ticket.title,
      [...ticket.labels].sort(),
      // Hashed as the level was before stages, so a stored proposal of an unchanged ticket stays current.
      ticket.stage,
      ticket.waiting,
      ticket.blockedBy.map((ref: TicketRef) => TicketGroups.ticketKey(ref)).sort(),
      ticket.updatedAt,
    ]
    return createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 16)
  }

  static of(input: ProposalBuildInput): TriageProposal {
    const byId = new Map(input.tickets.map((ticket) => [ticket.ref.ticket, ticket]))
    const fingerprints: Record<string, string> = {}
    for (const ticket of input.tickets) fingerprints[ticket.ref.ticket] = Proposals.fingerprint(ticket)

    const groupByTicketKey = new Map<string, string>()
    for (const group of input.output.groups)
      for (const id of group.tickets) {
        const ticket = byId.get(id)
        if (ticket !== undefined) groupByTicketKey.set(TicketGroups.ticketKey(ticket.ref), group.id)
      }

    const withEdges = input.output.groups.map((group) => {
      const members = group.tickets.map((id) => byId.get(id)!).filter((ticket): ticket is TrackerTicket => ticket !== undefined)
      const after = new Set(group.after)
      for (const ticket of members)
        for (const blocker of ticket.blockedBy) {
          const blockerGroup = groupByTicketKey.get(TicketGroups.ticketKey(blocker))
          if (blockerGroup !== undefined && blockerGroup !== group.id) after.add(blockerGroup)
        }
      return { group, members, after: [...after] }
    })

    const ordered = Proposals.topologicalOrder(withEdges)
    const groups: ProposedGroup[] = ordered.map(({ group, members, after }, index) => {
      const trackerLevels = [...new Set(members.flatMap((ticket) => TicketGroups.trackerLevel(ticket) ?? []))]
      const allCarrySameLevel = members.length > 0
        && members.every((ticket) => TicketGroups.trackerLevel(ticket) !== null)
        && trackerLevels.length === 1
      const chosenLevel = allCarrySameLevel ? trackerLevels[0]! : group.level
      return {
        id: group.id,
        title: group.title,
        tickets: members.map((ticket): GroupMember => ({
          ref: ticket.ref, displayRef: ticket.displayRef, url: ticket.url, number: ticket.number, title: ticket.title,
        })),
        level: chosenLevel,
        proposedLevel: group.level,
        trackerLevels,
        levelFrom: allCarrySameLevel ? 'tracker' : 'llm',
        originalLevel: chosenLevel,
        mode: input.defaultMode.mode,
        modeRule: input.defaultMode.rule,
        modeHint: group.modeHint,
        modeReason: group.modeReason,
        position: index + 1,
        after,
        reason: group.reason,
        originalReason: group.reason,
        edited: false,
        state: 'proposed',
      }
    })

    const notReady: ProposedNotReady[] = input.output.notReady.map((entry) => {
      const ticket = byId.get(entry.ticket)!
      return {
        ticket: { ref: ticket.ref, displayRef: ticket.displayRef, url: ticket.url, number: ticket.number, title: ticket.title },
        reason: entry.reason,
      }
    })

    return {
      id: input.id,
      binding: input.binding,
      tracker: input.tracker,
      project: input.project,
      createdAt: input.createdAt,
      profile: input.profile,
      model: input.model,
      inputCount: input.tickets.length,
      fingerprints,
      groups,
      notReady,
    }
  }

  private static topologicalOrder<T extends { group: { id: string }; after: string[] }>(entries: readonly T[]): T[] {
    const byId = new Map(entries.map((entry, index) => [entry.group.id, { entry, index }]))
    const visited = new Set<string>()
    const result: T[] = []
    const visit = (id: string): void => {
      if (visited.has(id)) return
      visited.add(id)
      const item = byId.get(id)
      if (item === undefined) return
      for (const dep of item.entry.after) visit(dep)
      result.push(item.entry)
    }
    for (const entry of entries) visit(entry.group.id)
    return result
  }
}
