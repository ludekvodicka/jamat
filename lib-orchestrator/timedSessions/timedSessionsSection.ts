import { z } from 'zod'

import type { ConfigSectionSpec } from '../configStore/configStore.types'
import { SessionColors } from '../sessionManager/sessionColors'
import { SessionGroups } from '../sessionManager/sessionGroups'
import { JsonShape } from '../shared/jsonShape'
import { TimedScheduleEvaluator } from './timedScheduleEvaluator'
import type {
  TimedScheduleSpec,
  TimedSessionPolicies,
  TimedSessionSchedule,
  TimedSessionsConfig,
} from './timedSessionsApi.types'

const weekdaySchema = z.union([
  z.literal(1),
  z.literal(2),
  z.literal(3),
  z.literal(4),
  z.literal(5),
  z.literal(6),
  z.literal(7),
])

const scheduleSpecSchema: z.ZodType<TimedScheduleSpec> = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('daily'),
    hour: z.number().int().min(0).max(23),
    minute: z.number().int().min(0).max(59),
  }),
  z.strictObject({
    kind: z.literal('weekly'),
    days: z.array(weekdaySchema).min(1).max(7),
    hour: z.number().int().min(0).max(23),
    minute: z.number().int().min(0).max(59),
  }),
  z.strictObject({
    kind: z.literal('monthly'),
    dayOfMonth: z.union([z.number().int().min(1).max(31), z.literal('last')]),
    hour: z.number().int().min(0).max(23),
    minute: z.number().int().min(0).max(59),
  }),
  z.strictObject({
    kind: z.literal('interval'),
    everyMinutes: z.number().int().min(1).max(10_080),
    anchorAt: z.string().min(1).max(64).optional(),
  }),
  z.strictObject({
    kind: z.literal('once'),
    runAt: z.string().min(1).max(64),
  }),
  z.strictObject({
    kind: z.literal('cron'),
    expression: z.string().min(1).max(200),
  }),
])

const targetSchema = z.discriminatedUnion('mode', [
  z.strictObject({
    mode: z.literal('project'),
    categoryId: z.string().min(1).max(128),
    projectPath: z.string().min(1).max(4_096),
    cwd: z.string().min(1).max(4_096).optional(),
  }),
  z.strictObject({
    mode: z.literal('adHoc'),
    path: z.string().min(1).max(4_096),
  }),
])

const isolationSchema = z.discriminatedUnion('mode', [
  z.strictObject({ mode: z.literal('wc') }),
  z.strictObject({ mode: z.literal('wt'), slugPrefix: z.string().min(1).max(64) }),
])

const accountSchema = z.discriminatedUnion('mode', [
  z.strictObject({ mode: z.literal('default') }),
  z.strictObject({ mode: z.literal('auto') }),
  z.strictObject({ mode: z.literal('pinned'), accountId: z.string().min(1).max(128) }),
])

const maxPromptCharactersConst = 32_768

const launchSchema = z.strictObject({
  agentId: z.enum(['claude', 'codex', 'antigravity']),
  model: z.string().min(1).max(128).optional(),
  effort: z.string().min(1).max(64).optional(),
  account: accountSchema.optional(),
  prompt: z.string().min(1).max(maxPromptCharactersConst),
  titleTemplate: z.string().min(1).max(160).optional(),
  color: z.string().refine((value) => SessionColors.isName(value), { message: 'Unknown session color' }).optional(),
  groupId: z.string().min(1).max(64).refine((value) => SessionGroups.isId(value), { message: 'Invalid session group id' }).optional(),
  automationState: z.enum(['working', 'none']).optional(),
  openTab: z.boolean(),
})

const policiesSchema = z.strictObject({
  onOverlap: z.enum(['skip', 'allow', 'replace-completed']),
  onMissed: z.discriminatedUnion('mode', [
    z.strictObject({ mode: z.literal('skip') }),
    z.strictObject({ mode: z.literal('catch-up'), maxWindowMinutes: z.number().int().min(1).max(10_080) }),
  ]),
  autoClose: z.boolean().optional(),
})

const originSchema = z.strictObject({
  kind: z.enum(['ui', 'cli']),
  sessionId: z.string().min(1).max(128).optional(),
  createdAt: z.string().min(1).max(64),
})

const scheduleSchema = z.strictObject({
  id: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/, 'Schedule id must be 1 to 64 characters of A-Z a-z 0-9 . _ -'),
  name: z.string().trim().min(1).max(120),
  enabled: z.boolean(),
  schedule: scheduleSpecSchema,
  timezone: z.string().min(1).max(100),
  target: targetSchema,
  isolation: isolationSchema,
  launch: launchSchema,
  policies: policiesSchema,
  origin: originSchema.optional(),
})

const configSchema = z.strictObject({
  pausedAll: z.boolean(),
  schedules: z.array(scheduleSchema).max(200),
})

/**
 * `ConfigStore` section for `timedSessions` in `config.json`.
 * Keeps definitions separate from runtime state (`state.json` and `history.jsonl`).
 */
export class TimedSessionsSection {
  static readonly keyConst = 'timedSessions' as const
  static readonly idPatternConst = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/
  static readonly maxSchedulesConst = 200
  static readonly maxPromptCharactersConst = maxPromptCharactersConst

  static defaults(): TimedSessionsConfig {
    return { pausedAll: false, schedules: [] }
  }

  /** Store `autoClose` only when true so schedules without it keep their strict pre-flag shape. */
  static normalizePolicies(policies: TimedSessionPolicies): TimedSessionPolicies {
    return {
      onOverlap: policies.onOverlap,
      onMissed: policies.onMissed,
      ...(policies.autoClose === true ? { autoClose: true } : {}),
    }
  }

  static validateSchedule(schedule: unknown): string | null {
    const parsed = scheduleSchema.safeParse(schedule)
    if (!parsed.success) return parsed.error.issues.map((issue) => `${issue.path.join('.') || 'schedule'}: ${issue.message}`).join('; ')
    const value = parsed.data
    const evalError = TimedScheduleEvaluator.validate(value.schedule, value.timezone)
    if (evalError !== null) return evalError
    if (value.launch.account?.mode === 'auto' && value.launch.agentId !== 'claude')
      return 'Account mode "auto" (Account broker) is supported for claude only'
    return null
  }

  static readonly spec: ConfigSectionSpec<TimedSessionsConfig> = {
    key: TimedSessionsSection.keyConst,
    coerce: (value, report) => {
      if (value === undefined) return TimedSessionsSection.defaults()
      const raw = JsonShape.record(value)
      if (raw === null) {
        report('Invalid timedSessions config: expected an object; resetting to defaults')
        return TimedSessionsSection.defaults()
      }
      const pausedAll = typeof raw.pausedAll === 'boolean' ? raw.pausedAll : false
      if (raw.pausedAll !== undefined && typeof raw.pausedAll !== 'boolean')
        report('Invalid timedSessions.pausedAll: expected boolean; defaulting to false')
      const rawSchedules = Array.isArray(raw.schedules) ? raw.schedules : []
      if (raw.schedules !== undefined && !Array.isArray(raw.schedules))
        report('Invalid timedSessions.schedules: expected array; ignoring')

      const schedules: TimedSessionSchedule[] = []
      const seenIds = new Set<string>()
      for (let index = 0; index < rawSchedules.length; index += 1) {
        const entry = rawSchedules[index]
        const parsed = scheduleSchema.safeParse(entry)
        if (!parsed.success) {
          report(`Dropping invalid timedSessions.schedules[${index}]: ${parsed.error.issues[0]?.message ?? 'invalid shape'}`)
          continue
        }
        const parsedSchedule = parsed.data as TimedSessionSchedule
        const candidate: TimedSessionSchedule = {
          ...parsedSchedule,
          policies: TimedSessionsSection.normalizePolicies(parsedSchedule.policies),
        }
        if (seenIds.has(candidate.id)) {
          report(`Dropping duplicate timedSessions schedule id ${JSON.stringify(candidate.id)}`)
          continue
        }
        const scheduleProblem = TimedScheduleEvaluator.validate(candidate.schedule, candidate.timezone)
        if (scheduleProblem !== null) {
          report(`Dropping timedSessions schedule ${JSON.stringify(candidate.id)}: ${scheduleProblem}`)
          continue
        }
        seenIds.add(candidate.id)
        schedules.push(candidate)
        if (schedules.length >= TimedSessionsSection.maxSchedulesConst) break
      }
      return { pausedAll, schedules }
    },
    validate: (value) => {
      const parsed = configSchema.safeParse(value)
      if (!parsed.success) return parsed.error.issues.map((issue) => `${issue.path.join('.') || 'timedSessions'}: ${issue.message}`).join('; ')
      const seen = new Set<string>()
      for (const item of parsed.data.schedules) {
        if (seen.has(item.id)) return `Duplicate schedule id ${JSON.stringify(item.id)}`
        seen.add(item.id)
        const problem = TimedSessionsSection.validateSchedule(item)
        if (problem !== null) return `Schedule ${item.id}: ${problem}`
      }
      return null
    },
  }
}
