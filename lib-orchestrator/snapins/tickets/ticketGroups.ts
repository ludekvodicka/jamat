import { createHash } from 'node:crypto'
import { z } from 'zod'

import { SessionTicketFacets } from '../../sessionManager/sessionTicketFacets'
import { SessionTreeHierarchy } from '../../sessionManager/sessionTreeHierarchy'
import { PathCompare } from '../../shared/pathCompare'
import type { PassMode } from '../snapinsApi.types'
import { ticketLogEntrySchema, type TicketLogEntry } from './ticketLog'
import type { TicketBindingTarget } from './ticketsSettings'
import type { TicketRef, TicketStage, TrackerTicket } from './trackers/ticketTracker.types'
import { WorkSpecBlock, type WorkDepth, type WorkSpec } from './workSpec'

export type TicketLevel = 'implement' | 'plan' | 'plan-coop' | 'plan-coop-deep'
export interface GroupMember { ref: TicketRef; displayRef: string; url: string; number: number | null; title: string }
export type WriteState = { state: 'off' | 'pending' } | { state: 'written'; label: string } | { state: 'failed'; detail: string }
export interface TicketGroup {
  /** `tickets:` and 16 hex digits of SHA-256 over the tracker id and the sorted ticket keys. */
  key: string
  /** The project scope, `project:<h>`. */
  binding: string
  /** The catalog project the binding named when the group was made; the session belongs to it in the tree. */
  target: TicketBindingTarget
  /** The directory the worker session starts in (at or below `target.projectPath`); absent in older records means `target.projectPath`. */
  directory?: string
  title: string
  members: GroupMember[]
  /** Read for groups stored before `workStage`; it still drives triage. */
  level: TicketLevel
  /** The stage the group's next or current session works on; one group spans every stage of its tickets. */
  workStage: TicketStage
  depth: WorkDepth
  /** Work spec fields an explicit open named for its one session; never written to the ticket. */
  overrides?: WorkSpec
  /** Calling session that ran `tickets.open` for this one launch; consumed at launch like `overrides`. */
  parentSessionId?: string
  /**
   * The pre-actions of an explicit open, in order; present only while one runs or after it. A retry of
   * an open that stopped before `session` keeps them, and the launch skips an assignment already made.
   */
  openSteps?: OpenStep[]
  mode: PassMode
  position: number
  after: string[]
  origin: 'manual' | 'triage'
  proposalGroup?: string
  /** Only `work` groups are snap-in items. */
  stage: 'accepted' | 'work'
  /** Blocked or waiting members the person confirmed. */
  confirmed: string[]
  writeBack: Record<string, WriteState>
  assigned: string[]
  /** Members read closed at the last completion check. */
  closed: number
  /** The ended attempt the person released, or whose worktree was discarded; the group reads ready to start again. */
  releasedAttempt?: string
  /** The completed plan-stage attempt whose Finish moved the group to implement; the group reads ready to start again. */
  advancedAttempt?: string
  /** The pre- and post-actions of the group's attempts, newest last. */
  log?: TicketLogEntry[]
  completedAt?: number
  /**
   * `SessionTreeHierarchy.planKeyOf` of the plan its first ticket's work spec names, so the sessions
   * tree can count the plan's groups (D16): set at create when the ticket body was read, and at each
   * launch that names a plan. Absent: no work spec named a plan yet.
   */
  planKey?: string
}
export type OpenStep = 'resolved' | 'assigned' | 'session' | 'prompt'
export interface NewGroup {
  tracker: string
  binding: string
  target: TicketBindingTarget
  /** The directory the worker session starts in; absent or equal to `target.projectPath` starts in the catalog project root. */
  directory?: string
  /** `body`, when the caller read it, gives the group its `planKey` before its first launch. */
  tickets: Pick<TrackerTicket, 'ref' | 'displayRef' | 'url' | 'number' | 'title' | 'body'>[]
  title?: string
  level: TicketLevel
  /** Absent: from `level`. */
  workStage?: TicketStage
  depth?: WorkDepth
  mode: PassMode
  position?: number
  after?: string[]
  origin: TicketGroup['origin']
  proposalGroup?: string
  stage?: TicketGroup['stage']
  confirmed: string[]
}

const ref = z.object({ tracker: z.string(), project: z.string(), ticket: z.string() })
const writeState = z.discriminatedUnion('state', [
  z.object({ state: z.enum(['off', 'pending']) }),
  z.object({ state: z.literal('written'), label: z.string() }),
  z.object({ state: z.literal('failed'), detail: z.string() }),
])
const workSpec = z.object({ depth: z.enum(['standard', 'deep']).optional(), isolation: z.enum(['wt', 'wc']).optional(),
  agent: z.enum(['claude', 'codex', 'antigravity']).optional(), model: z.string().optional(), effort: z.string().optional(),
  plan: z.object({ path: z.string(), ticket: z.string() }).optional() })
export const ticketGroupSchema: z.ZodType<TicketGroup, unknown> = z.object({
  key: z.string().regex(/^tickets:[0-9a-f]{16}$/), binding: z.string().min(1),
  target: z.object({ categoryId: z.string().min(1), projectPath: z.string().min(1) }),
  directory: z.string().min(1).optional(),
  title: z.string(),
  members: z.array(z.object({ ref, displayRef: z.string(), url: z.string(), number: z.number().int().nullable(), title: z.string() })).min(1),
  level: z.enum(['implement', 'plan', 'plan-coop', 'plan-coop-deep']),
  workStage: z.enum(['plan', 'plan-coop', 'implement']).optional(), depth: z.enum(['standard', 'deep']).optional(),
  overrides: workSpec.optional(), parentSessionId: z.string().min(1).optional(), openSteps: z.array(z.enum(['resolved', 'assigned', 'session', 'prompt'])).optional(),
  mode: z.enum(['wc', 'wt']),
  position: z.number().int().nonnegative(), after: z.array(z.string()), origin: z.enum(['manual', 'triage']),
  proposalGroup: z.string().optional(), stage: z.enum(['accepted', 'work']), confirmed: z.array(z.string()),
  writeBack: z.record(z.string(), writeState), assigned: z.array(z.string()), closed: z.number().int().nonnegative(),
  releasedAttempt: z.string().optional(), advancedAttempt: z.string().optional(), log: z.array(ticketLogEntrySchema).optional(),
  completedAt: z.number().finite().nonnegative().optional(),
  planKey: z.string().min(1).optional(),
}).transform((group): TicketGroup => {
  // A group stored before stages reads its stage and depth from its level.
  const fromLevel = TicketGroups.stageOf(group.level)
  return { ...group, workStage: group.workStage ?? fromLevel.workStage, depth: group.depth ?? fromLevel.depth }
})

/** Ticket groups: the item of the Tickets source, one worker session each. */
export class TicketGroups {
  static readonly levelsConst: readonly TicketLevel[] = ['implement', 'plan', 'plan-coop', 'plan-coop-deep']
  /** A completed group leaves Work this long after completion, as its attempt leaves the snap-in state. */
  static readonly retentionMsConst = 14 * 86_400_000

  /** The directory the worker session starts in: the member directory when stored, else the catalog project root. */
  static directoryOf(group: Pick<TicketGroup, 'target' | 'directory'>): string {
    return group.directory ?? group.target.projectPath
  }

  static keyOf(tracker: string, refs: readonly TicketRef[]): string {
    const keys = refs.map((entry) => TicketGroups.ticketKey(entry)).sort()
    return `tickets:${createHash('sha256').update(JSON.stringify([tracker, keys])).digest('hex').slice(0, 16)}`
  }

  /** One ticket's identity inside the source; never shown and never parsed. */
  static ticketKey(entry: TicketRef): string { return JSON.stringify([entry.tracker, entry.project, entry.ticket]) }

  static sameRef(a: TicketRef, b: TicketRef): boolean { return TicketGroups.ticketKey(a) === TicketGroups.ticketKey(b) }

  /** A group still holding its tickets: not completed. */
  static active(group: TicketGroup): boolean { return group.completedAt === undefined }

  static holding(groups: readonly TicketGroup[], entry: TicketRef): TicketGroup | undefined {
    return groups.find((group) => TicketGroups.active(group) && group.members.some((member) => TicketGroups.sameRef(member.ref, entry)))
  }

  static levelLabel(level: string): string { return level.replace(/-/g, ' ') }

  static isLevel(value: unknown): value is TicketLevel { return TicketGroups.levelsConst.includes(value as TicketLevel) }

  /** The stage and depth a level stands for: `plan-coop-deep` is the stage `plan-coop` at depth `deep`. */
  static stageOf(level: TicketLevel): { workStage: TicketStage; depth: WorkDepth } {
    switch (level) {
      case 'implement': return { workStage: 'implement', depth: 'standard' }
      case 'plan': return { workStage: 'plan', depth: 'standard' }
      case 'plan-coop': return { workStage: 'plan-coop', depth: 'standard' }
      case 'plan-coop-deep': return { workStage: 'plan-coop', depth: 'deep' }
      default: throw new Error(`Unknown ticket level ${String(level satisfies never)}`)
    }
  }

  /** The level a ticket's stage label stands for, at the standard depth; no stage label is no level. */
  static trackerLevel(ticket: Pick<TrackerTicket, 'stage'>): TicketLevel | null {
    return ticket.stage === null ? null : TicketGroups.levelOf(ticket.stage, 'standard')
  }

  /** The level that stands for a stage and depth; a deep `plan` has no level of its own and reads `plan`. */
  static levelOf(workStage: TicketStage, depth: WorkDepth): TicketLevel {
    switch (workStage) {
      case 'implement': return 'implement'
      case 'plan': return 'plan'
      case 'plan-coop': return depth === 'deep' ? 'plan-coop-deep' : 'plan-coop'
      default: throw new Error(`Unknown ticket stage ${String(workStage satisfies never)}`)
    }
  }

  /** Members in ticket-number order; the first one names the group and its session. */
  static create(groups: readonly TicketGroup[], input: NewGroup): TicketGroup | { refused: string } {
    if (input.tickets.length === 0) return { refused: 'Select at least one ticket' }
    // The session's ticket facet holds at most this many tickets, so a larger group could never start.
    if (input.tickets.length > SessionTicketFacets.ticketsMaxConst)
      return { refused: `A ticket group holds at most ${SessionTicketFacets.ticketsMaxConst} tickets` }
    const taken = input.tickets.find((ticket) => TicketGroups.holding(groups, ticket.ref))
    if (taken) return { refused: `${taken.displayRef} already belongs to a ticket group` }
    const key = TicketGroups.keyOf(input.tracker, input.tickets.map((ticket) => ticket.ref))
    if (groups.some((group) => group.key === key)) return { refused: 'This set of tickets was already completed as one group' }
    const sorted = [...input.tickets].sort((a, b) => (a.number ?? Number.MAX_SAFE_INTEGER) - (b.number ?? Number.MAX_SAFE_INTEGER)
      || a.displayRef.localeCompare(b.displayRef))
    const members = sorted
      .map((ticket): GroupMember => ({ ref: ticket.ref, displayRef: ticket.displayRef, url: ticket.url, number: ticket.number, title: ticket.title }))
    // The launch reads the first open ticket's work spec; at create every member is open, so it is the first.
    const plan = sorted[0]!.body === undefined ? null : WorkSpecBlock.parse(sorted[0]!.body).spec.plan ?? null
    const fromLevel = TicketGroups.stageOf(input.level)
    const member = input.directory !== undefined && PathCompare.comparable(input.directory) !== PathCompare.comparable(input.target.projectPath)
    return { key, binding: input.binding, target: input.target, ...(member ? { directory: input.directory } : {}),
      title: input.title?.trim() || members[0].title, members, level: input.level,
      workStage: input.workStage ?? fromLevel.workStage, depth: input.depth ?? fromLevel.depth, mode: input.mode,
      position: input.position ?? (Math.max(0, ...groups.filter((group) => group.binding === input.binding).map((group) => group.position)) + 1),
      after: [...(input.after ?? [])], origin: input.origin,
      ...(input.proposalGroup === undefined ? {} : { proposalGroup: input.proposalGroup }),
      stage: input.stage ?? 'work', confirmed: [...input.confirmed], writeBack: {}, assigned: [], closed: 0,
      ...plan === null ? {} : { planKey: SessionTreeHierarchy.planKeyOf(members[0]!.ref, plan.path) } }
  }

  /** Drops groups completed longer ago than the retention. */
  static pruned(groups: readonly TicketGroup[], now: number): TicketGroup[] {
    return groups.filter((group) => group.completedAt === undefined || now - group.completedAt <= TicketGroups.retentionMsConst)
  }
}
