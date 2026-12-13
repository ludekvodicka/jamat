import { describe, expect, it } from 'vitest'

import { TimedScheduleEvaluator } from './timedScheduleEvaluator'

describe('TimedScheduleEvaluator', () => {
  it('computes daily schedules in an explicit IANA timezone', () => {
    const afterMs = Date.parse('2026-12-11T06:00:00Z') // 07:00 CET in Europe/Prague (+01:00)
    const runs = TimedScheduleEvaluator.nextOccurrences(
      { kind: 'daily', hour: 7, minute: 30 },
      'Europe/Prague',
      afterMs,
      3,
    )
    expect(runs.map((r) => r.iso)).toEqual([
      '2026-12-11T06:30:00.000Z',
      '2026-12-12T06:30:00.000Z',
      '2026-12-13T06:30:00.000Z',
    ])
    expect(runs[0]?.slotKey).toBe('2026-12-11T07:30')
    expect(TimedScheduleEvaluator.normalizedCronOf({ kind: 'daily', hour: 7, minute: 30 })).toBe('30 7 * * *')
    expect(TimedScheduleEvaluator.summarize({ kind: 'daily', hour: 7, minute: 30 })).toBe('Every day at 07:30')
  })

  it('computes weekly weekday schedules skipping weekends', () => {
    // 2026-12-11 is Friday
    const afterMs = Date.parse('2026-12-11T08:00:00Z')
    const runs = TimedScheduleEvaluator.nextOccurrences(
      { kind: 'weekly', days: [1, 2, 3, 4, 5], hour: 7, minute: 30 },
      'Europe/Prague',
      afterMs,
      3,
    )
    expect(runs.map((r) => r.iso)).toEqual([
      '2026-12-14T06:30:00.000Z', // Mon
      '2026-12-15T06:30:00.000Z', // Tue
      '2026-12-16T06:30:00.000Z', // Wed
    ])
    expect(TimedScheduleEvaluator.normalizedCronOf({ kind: 'weekly', days: [1, 2, 3, 4, 5], hour: 7, minute: 30 }))
      .toBe('30 7 * * 1-5')
    expect(TimedScheduleEvaluator.summarize({ kind: 'weekly', days: [1, 2, 3, 4, 5], hour: 7, minute: 30 }))
      .toBe('Every weekday (Mo-Fr) at 07:30')
  })

  it('computes monthly fixed day and last day of month including leap years', () => {
    const afterMs = Date.parse('2028-01-15T00:00:00Z')
    const lastDays = TimedScheduleEvaluator.nextOccurrences(
      { kind: 'monthly', dayOfMonth: 'last', hour: 9, minute: 0 },
      'UTC',
      afterMs,
      3,
    )
    expect(lastDays.map((r) => r.iso)).toEqual([
      '2028-01-31T09:00:00.000Z',
      '2028-02-29T09:00:00.000Z', // 2028 is leap year
      '2028-03-31T09:00:00.000Z',
    ])
    expect(TimedScheduleEvaluator.normalizedCronOf({ kind: 'monthly', dayOfMonth: 'last', hour: 9, minute: 0 })).toBeNull()

    const day31 = TimedScheduleEvaluator.nextOccurrences(
      { kind: 'monthly', dayOfMonth: 31, hour: 8, minute: 15 },
      'UTC',
      Date.parse('2026-01-31T09:00:00Z'),
      2,
    )
    expect(day31.map((r) => r.iso)).toEqual([
      '2026-03-31T08:15:00.000Z',
      '2026-05-31T08:15:00.000Z',
    ])
    expect(TimedScheduleEvaluator.normalizedCronOf({ kind: 'monthly', dayOfMonth: 31, hour: 8, minute: 15 }))
      .toBe('15 8 31 * *')
  })

  it('computes interval schedules with and without anchorAt', () => {
    const anchor = '2026-12-11T00:05:00.000Z'
    const afterMs = Date.parse('2026-12-11T00:20:00.000Z')
    const anchored = TimedScheduleEvaluator.nextOccurrences(
      { kind: 'interval', everyMinutes: 30, anchorAt: anchor },
      'UTC',
      afterMs,
      3,
    )
    expect(anchored.map((r) => r.iso)).toEqual([
      '2026-12-11T00:35:00.000Z',
      '2026-12-11T01:05:00.000Z',
      '2026-12-11T01:35:00.000Z',
    ])
    expect(TimedScheduleEvaluator.normalizedCronOf({ kind: 'interval', everyMinutes: 15 })).toBe('*/15 * * * *')
    expect(TimedScheduleEvaluator.normalizedCronOf({ kind: 'interval', everyMinutes: 120 })).toBe('0 */2 * * *')
    expect(TimedScheduleEvaluator.normalizedCronOf({ kind: 'interval', everyMinutes: 45 })).toBeNull()
  })

  it('computes once schedules in the future and returns empty once passed', () => {
    const future = TimedScheduleEvaluator.nextOccurrences(
      { kind: 'once', runAt: '2026-12-15T06:00:00Z' },
      'UTC',
      Date.parse('2026-12-11T06:00:00Z'),
      3,
    )
    expect(future.map((r) => r.iso)).toEqual(['2026-12-15T06:00:00.000Z'])

    const past = TimedScheduleEvaluator.nextOccurrences(
      { kind: 'once', runAt: '2026-12-10T06:00:00Z' },
      'UTC',
      Date.parse('2026-12-11T06:00:00Z'),
      3,
    )
    expect(past).toEqual([])
  })

  it('parses and evaluates standard 5-field cron expressions including names, steps and Vixie DOM/DOW OR semantics', () => {
    const runs = TimedScheduleEvaluator.nextOccurrences(
      { kind: 'cron', expression: '0 8 * * MON' },
      'Europe/Prague',
      Date.parse('2026-12-11T08:00:00Z'),
      2,
    )
    expect(runs.map((r) => r.iso)).toEqual([
      '2026-12-14T07:00:00.000Z',
      '2026-12-21T07:00:00.000Z',
    ])

    // Both DOM (15) and DOW (MON) restricted: fires on either the 15th OR any Monday.
    const vixie = TimedScheduleEvaluator.nextOccurrences(
      { kind: 'cron', expression: '0 9 15 * 1' },
      'UTC',
      Date.parse('2026-12-13T00:00:00Z'),
      3,
    )
    expect(vixie.map((r) => r.iso)).toEqual([
      '2026-12-14T09:00:00.000Z', // Monday
      '2026-12-15T09:00:00.000Z', // 15th (Tuesday)
      '2026-12-21T09:00:00.000Z', // next Monday
    ])

    // Step syntax */20 in minutes
    const stepped = TimedScheduleEvaluator.nextOccurrences(
      { kind: 'cron', expression: '*/20 10 * * *' },
      'UTC',
      Date.parse('2026-12-11T09:59:00Z'),
      3,
    )
    expect(stepped.map((r) => r.iso)).toEqual([
      '2026-12-11T10:00:00.000Z',
      '2026-12-11T10:20:00.000Z',
      '2026-12-11T10:40:00.000Z',
    ])
  })

  it('handles DST spring-forward by firing at the first valid minute after the gap', () => {
    // Europe/Prague springs forward on Sunday 2026-03-29: 02:00 CET -> 03:00 CEST (01:00 UTC)
    // 02:30 local does not exist; must fire at 03:00 CEST = 2026-03-29T01:00:00.000Z
    const runs = TimedScheduleEvaluator.nextOccurrences(
      { kind: 'daily', hour: 2, minute: 30 },
      'Europe/Prague',
      Date.parse('2026-03-28T23:00:00Z'),
      2,
    )
    expect(runs[0]?.iso).toBe('2026-03-29T01:00:00.000Z')
    expect(runs[0]?.slotKey).toBe('2026-03-29T02:30')
    // Next day (CEST, +02:00): 02:30 CEST = 00:30 UTC
    expect(runs[1]?.iso).toBe('2026-03-30T00:30:00.000Z')
  })

  it('handles DST fall-back by firing exactly once per wall-clock slot on the first occurrence', () => {
    // Europe/Prague falls back on Sunday 2026-10-25: 03:00 CEST -> 02:00 CET.
    // 02:30 occurs twice: 00:30 UTC (CEST) and 01:30 UTC (CET). Must fire once at 00:30 UTC.
    const between = TimedScheduleEvaluator.occurrencesBetween(
      { kind: 'daily', hour: 2, minute: 30 },
      'Europe/Prague',
      Date.parse('2026-10-24T23:00:00Z'),
      Date.parse('2026-10-25T23:00:00Z'),
    )
    expect(between).toHaveLength(1)
    expect(between[0]?.iso).toBe('2026-10-25T00:30:00.000Z')
    expect(between[0]?.slotKey).toBe('2026-10-25T02:30')
  })

  it('rejects invalid expressions, fields and timezones', () => {
    expect(TimedScheduleEvaluator.validate({ kind: 'cron', expression: '0 8 * *' })).not.toBeNull()
    expect(TimedScheduleEvaluator.validate({ kind: 'cron', expression: '60 8 * * *' })).not.toBeNull()
    expect(TimedScheduleEvaluator.validate({ kind: 'cron', expression: '0 24 * * *' })).not.toBeNull()
    expect(TimedScheduleEvaluator.validate({ kind: 'cron', expression: '0 8 * * 5-2' })).not.toBeNull()
    expect(TimedScheduleEvaluator.validate({ kind: 'cron', expression: '*/0 8 * * *' })).not.toBeNull()
    expect(TimedScheduleEvaluator.validate({ kind: 'daily', hour: 7, minute: 30 }, 'Mars/Olympus')).not.toBeNull()
    expect(TimedScheduleEvaluator.validate({ kind: 'once', runAt: 'not-a-date' })).not.toBeNull()
    expect(TimedScheduleEvaluator.validate({ kind: 'interval', everyMinutes: 0 })).not.toBeNull()
    expect(TimedScheduleEvaluator.validate({ kind: 'weekly', days: [], hour: 7, minute: 30 })).not.toBeNull()

    const invalidPreview = TimedScheduleEvaluator.preview({ kind: 'cron', expression: 'bad' }, 'UTC')
    expect(invalidPreview.valid).toBe(false)
    expect(invalidPreview.upcoming).toEqual([])
    expect(invalidPreview.error).toBeTruthy()
  })
})
