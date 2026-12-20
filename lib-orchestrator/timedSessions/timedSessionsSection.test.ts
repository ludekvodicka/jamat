import { describe, expect, it } from 'vitest'

import { TimedSessionsSection } from './timedSessionsSection'
import type { TimedSessionSchedule } from './timedSessionsApi.types'

function sampleSchedule(overrides: Partial<TimedSessionSchedule> = {}): TimedSessionSchedule {
  return {
    id: 'mhc-morning-scan',
    name: 'Morning MHC security scan',
    enabled: true,
    schedule: { kind: 'weekly', days: [1, 2, 3, 4, 5], hour: 7, minute: 30 },
    timezone: 'local',
    target: { mode: 'project', categoryId: 'ai', projectPath: 'D:/Work/Ai/SecurityAudits' },
    isolation: { mode: 'wc' },
    launch: {
      agentId: 'claude',
      model: 'opus',
      effort: 'high',
      account: { mode: 'auto' },
      prompt: 'Run morning MHC report.',
      titleTemplate: 'Morning MHC scan {date}',
      color: 'teal',
      groupId: 'pinned',
      automationState: 'working',
      openTab: false,
    },
    policies: {
      onOverlap: 'skip',
      onMissed: { mode: 'catch-up', maxWindowMinutes: 720 },
    },
    ...overrides,
  }
}

describe('TimedSessionsSection', () => {
  it('defaults cleanly when absent and validates a well-formed config', () => {
    const reports: string[] = []
    expect(TimedSessionsSection.spec.coerce(undefined, (m) => reports.push(m))).toEqual({
      pausedAll: false,
      schedules: [],
    })
    expect(reports).toEqual([])

    const config = {
      pausedAll: false,
      schedules: [
        sampleSchedule(),
        sampleSchedule({
          id: 'jenkins-tickets',
          policies: { onOverlap: 'replace-completed', onMissed: { mode: 'catch-up', maxWindowMinutes: 240 } },
        }),
      ],
    }
    expect(TimedSessionsSection.spec.validate(config)).toBeNull()
    expect(TimedSessionsSection.spec.coerce(config, (m) => reports.push(m))).toEqual(config)
    expect(reports).toEqual([])
  })

  it('drops invalid and duplicate schedule entries during coerce while preserving valid ones', () => {
    const reports: string[] = []
    const valid = sampleSchedule({ id: 'ok-1' })
    const dup = sampleSchedule({ id: 'ok-1', name: 'Duplicate' })
    const badCron = sampleSchedule({ id: 'bad-cron', schedule: { kind: 'cron', expression: 'invalid' } })
    const malformed = { id: 'missing-fields' }

    const coerced = TimedSessionsSection.spec.coerce(
      { pausedAll: true, schedules: [valid, dup, badCron, malformed] },
      (m) => reports.push(m),
    )
    expect(coerced.pausedAll).toBe(true)
    expect(coerced.schedules).toEqual([valid])
    expect(reports).toHaveLength(3)
  })

  it('rejects duplicate ids, bad colors, bad cron, and auto account for non-claude agents in strict validate', () => {
    expect(TimedSessionsSection.spec.validate({
      pausedAll: false,
      schedules: [sampleSchedule({ id: 'same' }), sampleSchedule({ id: 'same' })],
    })).toContain('Duplicate schedule id')

    expect(TimedSessionsSection.validateSchedule(sampleSchedule({
      launch: { ...sampleSchedule().launch, agentId: 'codex', account: { mode: 'auto' } },
    }))).toContain('claude only')

    expect(TimedSessionsSection.validateSchedule(sampleSchedule({
      launch: { ...sampleSchedule().launch, color: 'neon-pink' as never },
    }))).toContain('Unknown session color')

    expect(TimedSessionsSection.validateSchedule(sampleSchedule({
      schedule: { kind: 'cron', expression: '99 * * * *' },
    }))).not.toBeNull()
  })

  it('round-trips policies.autoClose only when true and omits it when absent or false', () => {
    const reports: string[] = []
    const enabled = sampleSchedule({
      id: 'auto-close-on',
      policies: { onOverlap: 'skip', onMissed: { mode: 'skip' }, autoClose: true },
    })
    const explicitFalse = sampleSchedule({
      id: 'auto-close-false',
      policies: { onOverlap: 'skip', onMissed: { mode: 'skip' }, autoClose: false },
    })
    const absent = sampleSchedule({ id: 'auto-close-absent' })

    expect(TimedSessionsSection.spec.validate({ pausedAll: false, schedules: [enabled, absent] })).toBeNull()
    const coerced = TimedSessionsSection.spec.coerce(
      { pausedAll: false, schedules: [enabled, explicitFalse, absent] },
      (m) => reports.push(m),
    )
    expect(reports).toEqual([])
    expect(coerced.schedules[0]?.policies.autoClose).toBe(true)
    expect('autoClose' in (coerced.schedules[1]?.policies ?? {})).toBe(false)
    expect('autoClose' in (coerced.schedules[2]?.policies ?? {})).toBe(false)

    expect(TimedSessionsSection.validateSchedule(sampleSchedule({
      policies: { onOverlap: 'skip', onMissed: { mode: 'skip' }, autoClose: 'yes' as never },
    }))).not.toBeNull()
  })
})
