import type { TrackerCapabilities, TrackerTicket } from './trackers/ticketTracker.types'

/** What Jamat itself knows about a project's tickets. */
export interface LocalFacts { triaged: number; running: number }
/** A value is null when the tracker has no such capability; the overview draws it as an absent field. */
export interface ProjectStats {
  open: number
  high: number | null
  types: Record<string, number> | null
  waiting: number | null
  blocked: number | null
  oldestDays: number | null
  triaged: number
  running: number
}

export class TicketStats {
  private static readonly dayMsConst = 86_400_000

  /** Statistics over the tickets that concern the person. */
  static project(entry: { tickets: readonly TrackerTicket[] }, caps: TrackerCapabilities, local: LocalFacts, now: number): ProjectStats {
    const tickets = entry.tickets
    const count = (test: (ticket: TrackerTicket) => boolean): number => tickets.filter(test).length
    const priority = caps.priority
    return {
      open: tickets.length,
      high: priority ? count((ticket) => ticket.priority !== null && priority.high.includes(ticket.priority)) : null,
      types: caps.types ? Object.fromEntries(caps.types.map((type) => [type.value, count((ticket) => ticket.type === type.value)])) : null,
      waiting: caps.waiting ? count((ticket) => ticket.waiting !== null) : null,
      blocked: TicketStats.blocked(tickets, caps.dependencies),
      oldestDays: tickets.length ? Math.floor((now - Math.min(...tickets.map((ticket) => ticket.createdAt))) / TicketStats.dayMsConst) : null,
      triaged: local.triaged,
      running: local.running,
    }
  }

  /**
   * Sums across sources. A field sums the sources that answer it and is null when none does, so a
   * summary card can be hidden; `oldestDays` takes the largest value instead of a sum.
   */
  static summary(rows: readonly ProjectStats[]): ProjectStats {
    const sum = (values: (number | null)[]): number | null => {
      const known = values.filter((value): value is number => value !== null)
      return known.length ? known.reduce((total, value) => total + value, 0) : null
    }
    const typed = rows.flatMap((row) => row.types ? [row.types] : [])
    const types: Record<string, number> = {}
    for (const row of typed)
      for (const [type, value] of Object.entries(row)) types[type] = (types[type] ?? 0) + value
    const oldest = rows.flatMap((row) => row.oldestDays === null ? [] : [row.oldestDays])
    return {
      open: sum(rows.map((row) => row.open)) ?? 0,
      high: sum(rows.map((row) => row.high)),
      types: typed.length ? types : null,
      waiting: sum(rows.map((row) => row.waiting)),
      blocked: sum(rows.map((row) => row.blocked)),
      oldestDays: oldest.length ? Math.max(...oldest) : null,
      triaged: sum(rows.map((row) => row.triaged)) ?? 0,
      running: sum(rows.map((row) => row.running)) ?? 0,
    }
  }

  private static blocked(tickets: readonly TrackerTicket[], dependencies: TrackerCapabilities['dependencies']): number | null {
    switch (dependencies) {
      case 'none': return null
      case 'read': return tickets.filter((ticket) => ticket.blockedBy.length > 0).length
      default: throw new Error(`Unknown dependencies capability ${String(dependencies satisfies never)}`)
    }
  }
}
