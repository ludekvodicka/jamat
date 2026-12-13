import type {
  TimedSchedulePreview,
  TimedScheduleSpec,
  TimedScheduleWeekday,
} from './timedSessionsApi.types'

export interface TimedScheduleOccurrence {
  /** UTC epoch milliseconds when this slot fires. */
  atMs: number
  /** ISO 8601 UTC timestamp of `atMs`. */
  iso: string
  /**
   * Stable deduplication key for this slot. For calendar/cron schedules this is the wall-clock
   * `YYYY-MM-DDTHH:MM` in the resolved timezone so a DST fall-back repeated minute fires once.
   */
  slotKey: string
}

interface ParsedCron {
  minutes: readonly number[]
  hours: readonly number[]
  daysOfMonth: readonly number[]
  months: readonly number[]
  /** 1 = Mon .. 7 = Sun */
  daysOfWeek: readonly number[]
  domWildcard: boolean
  dowWildcard: boolean
}

interface ZonedParts {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  weekday: TimedScheduleWeekday
}

/**
 * Pure schedule validator, evaluator and formatter for Timed sessions.
 * Zero Node imports; uses standard `Intl.DateTimeFormat` for IANA and local timezones.
 */
export class TimedScheduleEvaluator {
  static readonly minIntervalMinutesConst = 1
  static readonly maxIntervalMinutesConst = 10_080
  private static readonly maxSearchDaysConst = 1_500 // > 4 years (covers Feb 29 leap years)
  private static readonly formatterCache = new Map<string, Intl.DateTimeFormat>()
  private static readonly weekdayMapConst: Readonly<Record<string, TimedScheduleWeekday>> = {
    Mon: 1,
    Tue: 2,
    Wed: 3,
    Thu: 4,
    Fri: 5,
    Sat: 6,
    Sun: 7,
  }
  private static readonly weekdayLabelConst: Readonly<Record<TimedScheduleWeekday, string>> = {
    1: 'Mo',
    2: 'Tu',
    3: 'We',
    4: 'Th',
    5: 'Fr',
    6: 'Sa',
    7: 'Su',
  }
  private static readonly monthNamesConst: Readonly<Record<string, number>> = {
    JAN: 1, FEB: 2, MAR: 3, APR: 4, MAY: 5, JUN: 6,
    JUL: 7, AUG: 8, SEP: 9, OCT: 10, NOV: 11, DEC: 12,
  }
  private static readonly dowNamesConst: Readonly<Record<string, number>> = {
    SUN: 0, MON: 1, TUE: 2, WED: 3, THU: 4, FRI: 5, SAT: 6,
  }

  static localTimezone(): string {
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
    } catch {
      return 'UTC'
    }
  }

  static resolveTimezone(timezone: string | undefined): { ok: true; value: string } | { ok: false; detail: string } {
    const requested = timezone === undefined || timezone === '' || timezone === 'local'
      ? TimedScheduleEvaluator.localTimezone()
      : timezone.trim()
    try {
      TimedScheduleEvaluator.formatterOf(requested)
      return { ok: true, value: requested }
    } catch {
      return { ok: false, detail: `Invalid timezone ${JSON.stringify(requested)}` }
    }
  }

  static validate(spec: TimedScheduleSpec, timezone = 'local'): string | null {
    const tz = TimedScheduleEvaluator.resolveTimezone(timezone)
    if (!tz.ok) return tz.detail
    if (spec.kind === 'daily')
      return TimedScheduleEvaluator.validateHourMinute(spec.hour, spec.minute)
    else if (spec.kind === 'weekly') {
      const hm = TimedScheduleEvaluator.validateHourMinute(spec.hour, spec.minute)
      if (hm !== null) return hm
      if (!Array.isArray(spec.days) || spec.days.length === 0) return 'Weekly schedule requires at least one day of week'
      for (const day of spec.days)
        if (!Number.isInteger(day) || day < 1 || day > 7)
          return `Invalid weekday ${JSON.stringify(day)}: expected integer 1..7`
      return null
    } else if (spec.kind === 'monthly') {
      const hm = TimedScheduleEvaluator.validateHourMinute(spec.hour, spec.minute)
      if (hm !== null) return hm
      if (spec.dayOfMonth !== 'last' && (!Number.isInteger(spec.dayOfMonth) || spec.dayOfMonth < 1 || spec.dayOfMonth > 31))
        return `Invalid monthly day ${JSON.stringify(spec.dayOfMonth)}: expected 1..31 or "last"`
      return null
    } else if (spec.kind === 'interval') {
      if (!Number.isInteger(spec.everyMinutes)
        || spec.everyMinutes < TimedScheduleEvaluator.minIntervalMinutesConst
        || spec.everyMinutes > TimedScheduleEvaluator.maxIntervalMinutesConst)
        return `Interval everyMinutes must be an integer between ${TimedScheduleEvaluator.minIntervalMinutesConst} and ${TimedScheduleEvaluator.maxIntervalMinutesConst}`
      if (spec.anchorAt !== undefined) {
        const parsed = Date.parse(spec.anchorAt)
        if (!Number.isFinite(parsed)) return `Invalid interval anchorAt timestamp ${JSON.stringify(spec.anchorAt)}`
      }
      return null
    } else if (spec.kind === 'once') {
      const parsed = Date.parse(spec.runAt)
      if (!Number.isFinite(parsed)) return `Invalid once runAt timestamp ${JSON.stringify(spec.runAt)}`
      return null
    } else if (spec.kind === 'cron') {
      const parsed = TimedScheduleEvaluator.parseCron(spec.expression)
      return parsed.ok ? null : parsed.detail
    } else
      throw new Error(`Unknown schedule kind: ${JSON.stringify(spec satisfies never)}`)
  }

  static normalizedCronOf(spec: TimedScheduleSpec): string | null {
    if (spec.kind === 'daily')
      return `${spec.minute} ${spec.hour} * * *`
    else if (spec.kind === 'weekly') {
      const unique = TimedScheduleEvaluator.sortedUniqueDays(spec.days)
      if (unique.length === 0) return null
      return `${spec.minute} ${spec.hour} * * ${TimedScheduleEvaluator.formatCronDays(unique)}`
    } else if (spec.kind === 'monthly') {
      if (spec.dayOfMonth === 'last') return null
      return `${spec.minute} ${spec.hour} ${spec.dayOfMonth} * *`
    } else if (spec.kind === 'interval') {
      if (spec.anchorAt !== undefined) return null
      if (spec.everyMinutes < 60 && 60 % spec.everyMinutes === 0)
        return spec.everyMinutes === 1 ? '* * * * *' : `*/${spec.everyMinutes} * * * *`
      if (spec.everyMinutes >= 60 && spec.everyMinutes % 60 === 0) {
        const hours = spec.everyMinutes / 60
        if (hours < 24 && 24 % hours === 0) return hours === 1 ? '0 * * * *' : `0 */${hours} * * *`
      }
      return null
    } else if (spec.kind === 'once')
      return null
    else if (spec.kind === 'cron') {
      const parsed = TimedScheduleEvaluator.parseCron(spec.expression)
      return parsed.ok ? spec.expression.trim().replace(/\s+/g, ' ') : null
    } else
      throw new Error(`Unknown schedule kind: ${JSON.stringify(spec satisfies never)}`)
  }

  static summarize(spec: TimedScheduleSpec): string {
    if (spec.kind === 'daily')
      return `Every day at ${TimedScheduleEvaluator.pad2(spec.hour)}:${TimedScheduleEvaluator.pad2(spec.minute)}`
    else if (spec.kind === 'weekly') {
      const days = TimedScheduleEvaluator.sortedUniqueDays(spec.days)
      const time = `${TimedScheduleEvaluator.pad2(spec.hour)}:${TimedScheduleEvaluator.pad2(spec.minute)}`
      const joined = days.join(',')
      if (joined === '1,2,3,4,5,6,7') return `Every day at ${time}`
      if (joined === '1,2,3,4,5') return `Every weekday (Mo-Fr) at ${time}`
      if (joined === '6,7') return `Weekends (Sa-Su) at ${time}`
      return `Every ${days.map((d) => TimedScheduleEvaluator.weekdayLabelConst[d]).join(', ')} at ${time}`
    } else if (spec.kind === 'monthly') {
      const time = `${TimedScheduleEvaluator.pad2(spec.hour)}:${TimedScheduleEvaluator.pad2(spec.minute)}`
      return spec.dayOfMonth === 'last'
        ? `Monthly on last day at ${time}`
        : `Monthly on day ${spec.dayOfMonth} at ${time}`
    } else if (spec.kind === 'interval') {
      if (spec.everyMinutes % 60 === 0) {
        const hours = spec.everyMinutes / 60
        return hours === 1 ? 'Every hour' : `Every ${hours} hours`
      }
      if (spec.everyMinutes > 60) {
        const hours = Math.floor(spec.everyMinutes / 60)
        const mins = spec.everyMinutes % 60
        return `Every ${hours}h ${mins}m`
      }
      return spec.everyMinutes === 1 ? 'Every minute' : `Every ${spec.everyMinutes} minutes`
    } else if (spec.kind === 'once')
      return `Once at ${spec.runAt}`
    else if (spec.kind === 'cron')
      return `Cron: ${spec.expression.trim().replace(/\s+/g, ' ')}`
    else
      throw new Error(`Unknown schedule kind: ${JSON.stringify(spec satisfies never)}`)
  }

  static preview(spec: TimedScheduleSpec, timezone = 'local', nowMs = Date.now(), count = 3): TimedSchedulePreview {
    const resolved = TimedScheduleEvaluator.resolveTimezone(timezone)
    const error = TimedScheduleEvaluator.validate(spec, timezone)
    const resolvedTimezone = resolved.ok ? resolved.value : TimedScheduleEvaluator.localTimezone()
    if (error !== null)
      return {
        valid: false,
        error,
        normalizedCron: null,
        summary: TimedScheduleEvaluator.summarize(spec),
        resolvedTimezone,
        upcoming: [],
      }
    const clamped = Math.max(1, Math.min(20, Math.floor(count)))
    const upcoming = TimedScheduleEvaluator.nextOccurrences(spec, resolvedTimezone, nowMs, clamped).map((item) => item.iso)
    return {
      valid: true,
      error: null,
      normalizedCron: TimedScheduleEvaluator.normalizedCronOf(spec),
      summary: TimedScheduleEvaluator.summarize(spec),
      resolvedTimezone,
      upcoming,
    }
  }

  /**
   * Returns the next `count` occurrences strictly after `afterMs`.
   */
  static nextOccurrences(
    spec: TimedScheduleSpec,
    timezone: string,
    afterMs: number,
    count: number,
  ): TimedScheduleOccurrence[] {
    if (count <= 0) return []
    const tz = TimedScheduleEvaluator.resolveTimezone(timezone)
    if (!tz.ok) return []
    const invalid = TimedScheduleEvaluator.validate(spec, tz.value)
    if (invalid !== null) return []

    if (spec.kind === 'once') {
      const runMs = Date.parse(spec.runAt)
      if (!Number.isFinite(runMs) || runMs <= afterMs) return []
      return [{ atMs: runMs, iso: new Date(runMs).toISOString(), slotKey: `once:${runMs}` }]
    }

    if (spec.kind === 'interval') {
      const stepMs = spec.everyMinutes * 60_000
      const anchorMs = spec.anchorAt !== undefined ? Date.parse(spec.anchorAt) : 0
      const k = Math.floor((afterMs - anchorMs) / stepMs) + 1
      let nextMs = anchorMs + k * stepMs
      if (nextMs <= afterMs) nextMs += stepMs
      const results: TimedScheduleOccurrence[] = []
      for (let i = 0; i < count; i += 1) {
        const atMs = nextMs + i * stepMs
        results.push({ atMs, iso: new Date(atMs).toISOString(), slotKey: `interval:${atMs}` })
      }
      return results
    }

    return TimedScheduleEvaluator.searchCalendarOccurrences(spec, tz.value, afterMs, null, count)
  }

  /**
   * Returns all occurrences in the half-open interval `(afterMs, upToMs]`, sorted ascending.
   */
  static occurrencesBetween(
    spec: TimedScheduleSpec,
    timezone: string,
    afterMs: number,
    upToMs: number,
    maxCount = 500,
  ): TimedScheduleOccurrence[] {
    if (upToMs <= afterMs || maxCount <= 0) return []
    const tz = TimedScheduleEvaluator.resolveTimezone(timezone)
    if (!tz.ok) return []
    const invalid = TimedScheduleEvaluator.validate(spec, tz.value)
    if (invalid !== null) return []

    if (spec.kind === 'once') {
      const runMs = Date.parse(spec.runAt)
      if (!Number.isFinite(runMs) || runMs <= afterMs || runMs > upToMs) return []
      return [{ atMs: runMs, iso: new Date(runMs).toISOString(), slotKey: `once:${runMs}` }]
    }

    if (spec.kind === 'interval') {
      const stepMs = spec.everyMinutes * 60_000
      const anchorMs = spec.anchorAt !== undefined ? Date.parse(spec.anchorAt) : 0
      const firstK = Math.floor((afterMs - anchorMs) / stepMs) + 1
      let current = anchorMs + firstK * stepMs
      if (current <= afterMs) current += stepMs
      // If there are more than maxCount ticks in the window, keep only the newest maxCount
      const total = current > upToMs ? 0 : Math.floor((upToMs - current) / stepMs) + 1
      if (total > maxCount)
        current += (total - maxCount) * stepMs
      const results: TimedScheduleOccurrence[] = []
      while (current <= upToMs && results.length < maxCount) {
        results.push({ atMs: current, iso: new Date(current).toISOString(), slotKey: `interval:${current}` })
        current += stepMs
      }
      return results
    }

    return TimedScheduleEvaluator.searchCalendarOccurrences(spec, tz.value, afterMs, upToMs, maxCount)
  }

  /**
   * Unified calendar + wall-clock search for `daily`, `weekly`, `monthly` and `cron`.
   * Handles DST spring-forward (fires on first valid minute) and fall-back (fires once on first occurrence).
   */
  private static searchCalendarOccurrences(
    spec: Exclude<TimedScheduleSpec, { kind: 'interval' } | { kind: 'once' }>,
    tz: string,
    afterMs: number,
    upToMs: number | null,
    limit: number,
  ): TimedScheduleOccurrence[] {
    const cron = spec.kind === 'cron' ? TimedScheduleEvaluator.parseCron(spec.expression) : null
    if (cron !== null && !cron.ok) return []
    const parsedCron = cron !== null && cron.ok ? cron.value : null

    // Start one day earlier than `afterMs` in `tz` to safely cover timezone/DST boundaries.
    const startParts = TimedScheduleEvaluator.zonedPartsOf(afterMs - 86_400_000, tz)
    const endParts = upToMs === null ? null : TimedScheduleEvaluator.zonedPartsOf(upToMs + 86_400_000, tz)

    let year = startParts.year
    let month = startParts.month
    let day = startParts.day
    const results: TimedScheduleOccurrence[] = []
    const seenSlots = new Set<string>()

    for (let dayOffset = 0; dayOffset < TimedScheduleEvaluator.maxSearchDaysConst; dayOffset += 1) {
      if (endParts !== null && TimedScheduleEvaluator.compareYmd(year, month, day, endParts.year, endParts.month, endParts.day) > 0)
        break

      const weekday = TimedScheduleEvaluator.calendarWeekday(year, month, day)
      const dayTimes = TimedScheduleEvaluator.matchingTimesForDay(spec, parsedCron, year, month, day, weekday)
      if (dayTimes.length > 0) {
        const resolvedDay: TimedScheduleOccurrence[] = []
        for (const [hour, minute] of dayTimes) {
          const atMs = TimedScheduleEvaluator.resolveWallTimeUtc(year, month, day, hour, minute, tz)
          const slotKey = `${year}-${TimedScheduleEvaluator.pad2(month)}-${TimedScheduleEvaluator.pad2(day)}T${TimedScheduleEvaluator.pad2(hour)}:${TimedScheduleEvaluator.pad2(minute)}`
          if (seenSlots.has(slotKey)) continue
          seenSlots.add(slotKey)
          if (atMs <= afterMs) continue
          if (upToMs !== null && atMs > upToMs) continue
          resolvedDay.push({ atMs, iso: new Date(atMs).toISOString(), slotKey })
        }
        resolvedDay.sort((a, b) => a.atMs - b.atMs || a.slotKey.localeCompare(b.slotKey))
        for (const item of resolvedDay) {
          results.push(item)
          if (upToMs === null && results.length >= limit) return results
        }
      }

      const next = TimedScheduleEvaluator.addOneDay(year, month, day)
      year = next.year
      month = next.month
      day = next.day
    }

    if (results.length > limit) return results.slice(-limit)
    return results
  }

  private static matchingTimesForDay(
    spec: Exclude<TimedScheduleSpec, { kind: 'interval' } | { kind: 'once' }>,
    parsedCron: ParsedCron | null,
    year: number,
    month: number,
    day: number,
    weekday: TimedScheduleWeekday,
  ): readonly (readonly [number, number])[] {
    if (spec.kind === 'daily') return [[spec.hour, spec.minute]]
    else if (spec.kind === 'weekly')
      return spec.days.includes(weekday) ? [[spec.hour, spec.minute]] : []
    else if (spec.kind === 'monthly') {
      const targetDay = spec.dayOfMonth === 'last'
        ? TimedScheduleEvaluator.daysInMonth(year, month)
        : spec.dayOfMonth
      return day === targetDay ? [[spec.hour, spec.minute]] : []
    } else if (spec.kind === 'cron') {
      if (parsedCron === null) return []
      if (!parsedCron.months.includes(month)) return []
      const domMatch = parsedCron.daysOfMonth.includes(day)
      const dowMatch = parsedCron.daysOfWeek.includes(weekday)
      const dayMatches = parsedCron.domWildcard && parsedCron.dowWildcard
        ? true
        : parsedCron.domWildcard
          ? dowMatch
          : parsedCron.dowWildcard
            ? domMatch
            : domMatch || dowMatch
      if (!dayMatches) return []
      const pairs: [number, number][] = []
      for (const hour of parsedCron.hours)
        for (const minute of parsedCron.minutes)
          pairs.push([hour, minute])
      return pairs
    } else
      throw new Error(`Unknown schedule kind: ${JSON.stringify(spec satisfies never)}`)
  }

  /**
   * Resolves wall-clock `(year, month, day, hour, minute)` in IANA timezone `tz` to UTC epoch ms.
   * - Normal time: exact instant.
   * - DST fall-back (ambiguous): earliest matching instant (first occurrence).
   * - DST spring-forward (non-existent gap): first valid minute after the gap.
   */
  static resolveWallTimeUtc(
    year: number,
    month: number,
    day: number,
    hour: number,
    minute: number,
    tz: string,
  ): number {
    const wallAsUtc = Date.UTC(year, month - 1, day, hour, minute, 0, 0)
    const offsetAt = (utcMs: number): number => {
      const parts = TimedScheduleEvaluator.zonedPartsOf(utcMs, tz)
      const floored = Math.floor(utcMs / 60_000) * 60_000
      return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, 0, 0) - floored
    }

    // Probe offsets around the wall time (handles 30m, 45m, 60m, 120m DST transitions).
    const probeOffsets = new Set<number>()
    for (const deltaHours of [-3, -2, -1, 0, 1, 2, 3])
      probeOffsets.add(offsetAt(wallAsUtc + deltaHours * 3_600_000))

    const exactMatches: number[] = []
    for (const offset of probeOffsets) {
      const candidate = wallAsUtc - offset
      const parts = TimedScheduleEvaluator.zonedPartsOf(candidate, tz)
      if (parts.year === year && parts.month === month && parts.day === day
        && parts.hour === hour && parts.minute === minute)
        exactMatches.push(candidate)
    }
    if (exactMatches.length > 0) {
      exactMatches.sort((a, b) => a - b)
      return exactMatches[0]!
    }

    // Non-existent wall time (DST spring-forward gap): find the first valid minute >= target wall time.
    const beforeOffset = offsetAt(wallAsUtc - 3 * 3_600_000)
    let cursor = wallAsUtc - beforeOffset
    // Walk forward minute by minute until local wall clock is >= target wall clock (at most 3 hours).
    for (let step = 0; step <= 180; step += 1) {
      const candidate = cursor + step * 60_000
      const parts = TimedScheduleEvaluator.zonedPartsOf(candidate, tz)
      const cmp = TimedScheduleEvaluator.compareYmdHm(
        parts.year, parts.month, parts.day, parts.hour, parts.minute,
        year, month, day, hour, minute,
      )
      if (cmp >= 0) {
        // Walk back one minute at a time just in case cursor started inside the post-gap side.
        let earliest = candidate
        while (step === 0) {
          const prev = earliest - 60_000
          const prevParts = TimedScheduleEvaluator.zonedPartsOf(prev, tz)
          if (TimedScheduleEvaluator.compareYmdHm(
            prevParts.year, prevParts.month, prevParts.day, prevParts.hour, prevParts.minute,
            year, month, day, hour, minute,
          ) >= 0) earliest = prev
          else break
        }
        return earliest
      }
    }
    return wallAsUtc - offsetAt(wallAsUtc)
  }

  static zonedPartsOf(utcMs: number, tz: string): ZonedParts {
    const parts = TimedScheduleEvaluator.formatterOf(tz).formatToParts(new Date(utcMs))
    let year = 0
    let month = 0
    let day = 0
    let hour = 0
    let minute = 0
    let weekday: TimedScheduleWeekday = 1
    for (const part of parts) {
      if (part.type === 'year') year = Number(part.value)
      else if (part.type === 'month') month = Number(part.value)
      else if (part.type === 'day') day = Number(part.value)
      else if (part.type === 'hour') hour = Number(part.value) === 24 ? 0 : Number(part.value)
      else if (part.type === 'minute') minute = Number(part.value)
      else if (part.type === 'weekday') weekday = TimedScheduleEvaluator.weekdayMapConst[part.value] ?? 1
    }
    return { year, month, day, hour, minute, weekday }
  }

  /** Format a UTC timestamp in the target timezone as `YYYY-MM-DD`, `HH:MM`, and short weekday name. */
  static templateTokensOf(utcMs: number, timezone: string): { date: string; time: string; weekday: string } {
    const resolved = TimedScheduleEvaluator.resolveTimezone(timezone)
    const tz = resolved.ok ? resolved.value : TimedScheduleEvaluator.localTimezone()
    const parts = TimedScheduleEvaluator.zonedPartsOf(utcMs, tz)
    const date = `${parts.year}-${TimedScheduleEvaluator.pad2(parts.month)}-${TimedScheduleEvaluator.pad2(parts.day)}`
    const time = `${TimedScheduleEvaluator.pad2(parts.hour)}:${TimedScheduleEvaluator.pad2(parts.minute)}`
    const names: Readonly<Record<TimedScheduleWeekday, string>> = {
      1: 'Mon', 2: 'Tue', 3: 'Wed', 4: 'Thu', 5: 'Fri', 6: 'Sat', 7: 'Sun',
    }
    return { date, time, weekday: names[parts.weekday] }
  }

  static parseCron(expression: string): { ok: true; value: ParsedCron } | { ok: false; detail: string } {
    const trimmed = expression.trim()
    if (trimmed.length === 0) return { ok: false, detail: 'Cron expression cannot be empty' }
    const fields = trimmed.split(/\s+/)
    if (fields.length !== 5)
      return { ok: false, detail: `Cron expression must have 5 fields (minute hour day-of-month month day-of-week), got ${fields.length}` }

    const minuteField = TimedScheduleEvaluator.parseCronField(fields[0]!, 0, 59, undefined, 'minute')
    if (!minuteField.ok) return minuteField
    const hourField = TimedScheduleEvaluator.parseCronField(fields[1]!, 0, 23, undefined, 'hour')
    if (!hourField.ok) return hourField
    const domField = TimedScheduleEvaluator.parseCronField(fields[2]!, 1, 31, undefined, 'day-of-month')
    if (!domField.ok) return domField
    const monthField = TimedScheduleEvaluator.parseCronField(fields[3]!, 1, 12, TimedScheduleEvaluator.monthNamesConst, 'month')
    if (!monthField.ok) return monthField
    const dowField = TimedScheduleEvaluator.parseCronField(fields[4]!, 0, 7, TimedScheduleEvaluator.dowNamesConst, 'day-of-week')
    if (!dowField.ok) return dowField

    // Normalize 0 and 7 both to ISO weekday 7 (Sunday)
    const normalizedDow = [...new Set(dowField.values.map((v) => (v === 0 ? 7 : v)))].sort((a, b) => a - b)

    return {
      ok: true,
      value: {
        minutes: minuteField.values,
        hours: hourField.values,
        daysOfMonth: domField.values,
        months: monthField.values,
        daysOfWeek: normalizedDow,
        domWildcard: fields[2] === '*',
        dowWildcard: fields[4] === '*',
      },
    }
  }

  private static parseCronField(
    raw: string,
    min: number,
    max: number,
    names: Readonly<Record<string, number>> | undefined,
    label: string,
  ): { ok: true; values: number[] } | { ok: false; detail: string } {
    const set = new Set<number>()
    const parts = raw.split(',')
    for (const part of parts) {
      if (part.length === 0) return { ok: false, detail: `Invalid empty item in cron ${label} field ${JSON.stringify(raw)}` }
      const slashParts = part.split('/')
      if (slashParts.length > 2) return { ok: false, detail: `Invalid step in cron ${label} field ${JSON.stringify(part)}` }
      const rangePart = slashParts[0]!
      let step = 1
      if (slashParts.length === 2) {
        if (!/^\d+$/.test(slashParts[1]!)) return { ok: false, detail: `Invalid step ${JSON.stringify(slashParts[1])} in cron ${label}` }
        step = Number(slashParts[1]!)
        if (!Number.isInteger(step) || step <= 0)
          return { ok: false, detail: `Step must be positive in cron ${label} field ${JSON.stringify(part)}` }
      }
      let start: number
      let end: number
      if (rangePart === '*') {
        start = min
        end = max
      } else if (rangePart.includes('-')) {
        const bounds = rangePart.split('-')
        if (bounds.length !== 2) return { ok: false, detail: `Invalid range ${JSON.stringify(rangePart)} in cron ${label}` }
        const parsedStart = TimedScheduleEvaluator.parseCronAtom(bounds[0]!, min, max, names)
        const parsedEnd = TimedScheduleEvaluator.parseCronAtom(bounds[1]!, min, max, names)
        if (parsedStart === null || parsedEnd === null)
          return { ok: false, detail: `Out-of-range value in cron ${label} field ${JSON.stringify(part)}` }
        if (parsedStart > parsedEnd)
          return { ok: false, detail: `Reverse range ${JSON.stringify(rangePart)} in cron ${label}` }
        start = parsedStart
        end = parsedEnd
      } else {
        const single = TimedScheduleEvaluator.parseCronAtom(rangePart, min, max, names)
        if (single === null)
          return { ok: false, detail: `Invalid value ${JSON.stringify(rangePart)} in cron ${label} (expected ${min}..${max})` }
        start = single
        end = slashParts.length === 2 ? max : single
      }
      for (let v = start; v <= end; v += step) set.add(v)
    }
    if (set.size === 0) return { ok: false, detail: `Cron ${label} field matched no values` }
    return { ok: true, values: [...set].sort((a, b) => a - b) }
  }

  private static parseCronAtom(
    token: string,
    min: number,
    max: number,
    names: Readonly<Record<string, number>> | undefined,
  ): number | null {
    if (/^\d+$/.test(token)) {
      const value = Number(token)
      return value >= min && value <= max ? value : null
    }
    if (names !== undefined) {
      const upper = token.toUpperCase()
      if (Object.hasOwn(names, upper)) return names[upper]!
    }
    return null
  }

  private static validateHourMinute(hour: number, minute: number): string | null {
    if (!Number.isInteger(hour) || hour < 0 || hour > 23)
      return `Hour must be an integer 0..23, got ${JSON.stringify(hour)}`
    if (!Number.isInteger(minute) || minute < 0 || minute > 59)
      return `Minute must be an integer 0..59, got ${JSON.stringify(minute)}`
    return null
  }

  private static sortedUniqueDays(days: readonly TimedScheduleWeekday[]): TimedScheduleWeekday[] {
    return [...new Set(days)].sort((a, b) => a - b)
  }

  private static formatCronDays(days: readonly TimedScheduleWeekday[]): string {
    if (days.length === 7) return '*'
    // Convert ISO 7 (Sunday) to 0 only if standalone or keep 1-7 ranges cleanly
    const segments: string[] = []
    let index = 0
    while (index < days.length) {
      const start = days[index]!
      let end = start
      while (index + 1 < days.length && days[index + 1] === end + 1) {
        index += 1
        end = days[index]!
      }
      if (end - start >= 2) segments.push(`${start}-${end}`)
      else if (end === start + 1) segments.push(`${start}`, `${end}`)
      else segments.push(`${start === 7 ? 0 : start}`)
      index += 1
    }
    return segments.join(',')
  }

  private static formatterOf(tz: string): Intl.DateTimeFormat {
    let cached = TimedScheduleEvaluator.formatterCache.get(tz)
    if (cached === undefined) {
      cached = new Intl.DateTimeFormat('en-US', {
        timeZone: tz,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
        weekday: 'short',
      })
      TimedScheduleEvaluator.formatterCache.set(tz, cached)
    }
    return cached
  }

  private static daysInMonth(year: number, month: number): number {
    return new Date(Date.UTC(year, month, 0)).getUTCDate()
  }

  private static calendarWeekday(year: number, month: number, day: number): TimedScheduleWeekday {
    const jsDay = new Date(Date.UTC(year, month - 1, day)).getUTCDay()
    return (jsDay === 0 ? 7 : jsDay) as TimedScheduleWeekday
  }

  private static addOneDay(year: number, month: number, day: number): { year: number; month: number; day: number } {
    const next = new Date(Date.UTC(year, month - 1, day + 1))
    return { year: next.getUTCFullYear(), month: next.getUTCMonth() + 1, day: next.getUTCDate() }
  }

  private static compareYmd(y1: number, m1: number, d1: number, y2: number, m2: number, d2: number): number {
    return y1 !== y2 ? y1 - y2 : m1 !== m2 ? m1 - m2 : d1 - d2
  }

  private static compareYmdHm(
    y1: number, m1: number, d1: number, h1: number, min1: number,
    y2: number, m2: number, d2: number, h2: number, min2: number,
  ): number {
    return y1 !== y2 ? y1 - y2 : m1 !== m2 ? m1 - m2 : d1 !== d2 ? d1 - d2 : h1 !== h2 ? h1 - h2 : min1 - min2
  }

  private static pad2(value: number): string {
    return String(value).padStart(2, '0')
  }
}
