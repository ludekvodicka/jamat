import { describe, expect, it } from 'vitest'
import { accountSpentSince } from './accountBurn'
import type { RateSample } from './rateMonitorApi.types'

const hour = 3_600_000
const week = 7 * 24 * hour
const key = { agentId: 'claude' as const, accountId: 'main' }
function sample(at: number, usedPercent: number, reset: number | null = null, model?: string): RateSample {
  return { at, agentId: 'claude', accountId: 'main', source: 'poll',
    windows: [{ durationMinutes: 10080, usedPercent, resetsAt: reset === null ? null : new Date(reset).toISOString(), ...model ? { model } : {} }] }
}

describe('accountSpentSince', () => {
  it('starts the day from the last reading before it', () => {
    expect(accountSpentSince([sample(-5 * hour, 40), sample(2 * hour, 45), sample(3 * hour, 52)], key, 0, 4 * hour)).toBe(12)
  })
  it('is null without any reading and zero when nothing moved', () => {
    expect(accountSpentSince([], key, 0, hour)).toBeNull()
    expect(accountSpentSince([sample(-hour, 40)], key, 0, hour)).toBe(0)
  })
  it('counts only what the day shows when no reading precedes it', () => {
    expect(accountSpentSince([sample(hour, 40), sample(2 * hour, 43)], key, 0, 3 * hour)).toBe(3)
  })
  it('starts full when the window reset between the last reading and the day start', () => {
    expect(accountSpentSince([sample(-30 * hour, 90, -2 * hour), sample(hour, 6, week - 2 * hour)], key, 0, 2 * hour)).toBe(6)
  })
  it('counts use on both sides of a reset during the day', () => {
    expect(accountSpentSince([sample(-hour, 90, 2 * hour), sample(hour, 95, 2 * hour), sample(3 * hour, 4, 2 * hour + week)], key, 0, 4 * hour)).toBe(9)
  })
  it('counts a percent once when sources round it differently', () => {
    expect(accountSpentSince([sample(-hour, 10), sample(hour, 12), sample(2 * hour, 11), sample(3 * hour, 12), sample(4 * hour, 13)], key, 0, 5 * hour)).toBe(3)
  })
  it('reads one model window apart from the plain one', () => {
    const samples = [sample(-hour, 10), sample(-hour, 30, null, 'fable'), sample(hour, 12), sample(hour, 37, null, 'fable')]
      .map((value, index, all) => index % 2 === 1 ? { ...value, windows: [...all[index - 1].windows, ...value.windows] } : value)
      .filter((_, index) => index % 2 === 1)
    expect(accountSpentSince(samples, key, 0, 2 * hour)).toBe(2)
    expect(accountSpentSince(samples, key, 0, 2 * hour, 'fable')).toBe(7)
    expect(accountSpentSince(samples, key, 0, 2 * hour, 'opus')).toBeNull()
  })
})
