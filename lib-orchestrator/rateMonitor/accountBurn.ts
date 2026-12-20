import type { RateAccountKey, RateSample } from './rateMonitorApi.types'

const hour = 3_600_000
const week = 7 * 24 * hour

/**
 * Percent of a weekly window still left in a sample, or null when the sample has none: the plain
 * window, or the window of one model (`fable`, `3p`) when `model` is given.
 */
export function weeklyRemaining(sample: RateSample, model?: string): number | null {
  const window = weeklyWindow(sample, model)
  return window ? Math.max(0, Math.min(100, 100 - window.usedPercent)) : null
}

/**
 * The weekly percent one account spent from `since` up to `now` in one weekly window (plain, or of
 * `model`), or null when no reading of that window exists up to `now`. The last reading before
 * `since` is the day's start value; when its window reset before `since`, the day starts full.
 * Without a reading before `since`, spend before the first reading of the day is not known.
 */
export function accountSpentSince(ordered: readonly RateSample[], key: RateAccountKey,
  since: number, now: number, model?: string): number | null {
  const clean = withoutStaleInterleaved(ordered.filter(sample => sample.agentId === key.agentId
    && sample.accountId === key.accountId && sample.at <= now && weeklyRemaining(sample, model) !== null), model)
  if (clean.length === 0) return null
  const day = clean.filter(sample => sample.at >= since)
  const before = clean.filter(sample => sample.at < since).at(-1)
  if (!before) return accountSpent(day, false, model)
  const reset = weeklyReset(before, model)
  if (!Number.isFinite(reset) || reset > since) return accountSpent([before, ...day], false, model)
  const start: RateSample = { ...before, at: since, windows: [{ durationMinutes: 10080, usedPercent: 0,
    resetsAt: new Date(reset + (Math.floor((since - reset) / week) + 1) * week).toISOString(), ...model === undefined ? {} : { model } }] }
  return accountSpent([start, ...day], false, model)
}

/**
 * The weekly percent one account spent per hour over the last `hours`, from its own samples in time
 * order; 0 with fewer than two samples in that time.
 */
export function accountBurn(ordered: readonly RateSample[], key: RateAccountKey, now: number, hours: number): number {
  const clean = withoutStaleInterleaved(ordered.filter(sample => sample.agentId === key.agentId
    && sample.accountId === key.accountId && sample.at <= now && weeklyRemaining(sample) !== null))
  const recent = clean.filter(sample => sample.at >= now - hours * hour)
  const elapsed = recent.length > 1 ? recent.at(-1)!.at - recent[0].at : 0
  return elapsed > 0 ? accountSpent(recent, false) / (elapsed / hour) : 0
}

/**
 * The weekly percent one account spent per hour from `since` up to `now`. When `cycleReset` is
 * known, samples at or after `cycleStart` carrying a different weekly reset are ignored as stale
 * readings from another cycle or login slot, and the account's 100% start at `cycleStart` counts
 * even with a single reading.
 */
export function accountBurnSince(ordered: readonly RateSample[], key: RateAccountKey,
  since: number, now: number, cycleStart: number | null, cycleReset: number | null = null): number {
  const elapsed = now - since
  if (elapsed <= 0) return 0
  const clean = withoutStaleInterleaved(ordered.filter(sample => sample.agentId === key.agentId
    && sample.accountId === key.accountId && sample.at <= now && weeklyRemaining(sample) !== null))
  const recent = clean.filter(sample => {
    if (sample.at < since) return false
    if (cycleStart !== null && cycleReset !== null && sample.at >= cycleStart) {
      const reset = weeklyReset(sample)
      if (Number.isFinite(reset) && Math.abs(reset - cycleReset) > hour) return false
    }
    return true
  })
  if (recent.length === 0) return 0
  const startFull = cycleStart !== null && recent[0].at >= cycleStart
  if (!startFull && recent.length < 2) return 0
  return accountSpent(recent, startFull) / (elapsed / hour)
}

function weeklyWindow(sample: RateSample, model: string | undefined) {
  return sample.windows.find(window => window.durationMinutes === 10080 && (model === undefined ? !window.model : window.model === model))
}

function weeklyReset(sample: RateSample, model?: string): number {
  return Date.parse(weeklyWindow(sample, model)?.resetsAt ?? '')
}

/**
 * Drops readings whose weekly `resetsAt` dips more than an hour behind a cycle that already
 * appeared earlier and appears again afterward (e.g. an older session emitting stale receipts from
 * a previous cycle or login slot).
 */
function withoutStaleInterleaved(samples: readonly RateSample[], model?: string): RateSample[] {
  const resets = samples.map(sample => weeklyReset(sample, model))
  const suffixMax = new Array<number>(samples.length).fill(NaN)
  for (let index = samples.length - 1; index >= 0; index--) {
    const next = index + 1 < samples.length ? suffixMax[index + 1] : NaN
    const current = resets[index]
    suffixMax[index] = Number.isFinite(current) && (!Number.isFinite(next) || current > next) ? current : next
  }
  const result: RateSample[] = []
  let prefixMax = NaN
  for (let index = 0; index < samples.length; index++) {
    const reset = resets[index]
    const nextMax = index + 1 < samples.length ? suffixMax[index + 1] : NaN
    const stale = Number.isFinite(reset) && Number.isFinite(prefixMax) && Number.isFinite(nextMax)
      && reset < prefixMax - hour && reset < nextMax - hour
    if (!stale) result.push(samples[index])
    if (Number.isFinite(reset) && (!Number.isFinite(prefixMax) || reset > prefixMax)) prefixMax = reset
  }
  return result
}

function isResetBetween(before: RateSample, after: RateSample, model?: string): boolean {
  const beforeReset = weeklyReset(before, model)
  if (!Number.isFinite(beforeReset)) return false
  if (beforeReset > before.at && beforeReset <= after.at) return true
  const afterReset = weeklyReset(after, model)
  // Clock skew or server rounding can land a post-reset sample seconds before `beforeReset`.
  return Number.isFinite(afterReset) && afterReset - beforeReset > hour
}

function accountSpent(samples: readonly RateSample[], startFull: boolean, model?: string): number {
  if (samples.length === 0) return 0
  // Weekly use only grows until a reset, so a reading above the lowest one since the last reset is
  // rounding or a lagging source (the status line and the poll alternate 88/89/88). Counting each
  // fall from such a reading counted the same percent again and doubled the burn.
  let spent = 0
  let lowest = startFull ? 100 : weeklyRemaining(samples[0], model)!
  if (startFull) {
    const first = weeklyRemaining(samples[0], model)!
    if (first < lowest) {
      spent += lowest - first
      lowest = first
    }
  }
  for (let index = 1; index < samples.length; index++) {
    const before = samples[index - 1], after = samples[index]
    const remaining = weeklyRemaining(after, model)!
    if (isResetBetween(before, after, model)) {
      spent += 100 - remaining
      lowest = remaining
    } else if (remaining < lowest) {
      spent += lowest - remaining
      lowest = remaining
    }
  }
  return spent
}
