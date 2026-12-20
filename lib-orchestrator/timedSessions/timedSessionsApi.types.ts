import type { SessionAgentId, SessionColorName } from '../sessionManager/sessionManagerApi.types'

/**
 * Browser-safe wire contracts for Timed sessions.
 * Must contain type imports only (no Node runtime imports), because `app-client-ui` renderer
 * and `clientApi` import these types.
 */

export type TimedScheduleWeekday = 1 | 2 | 3 | 4 | 5 | 6 | 7

export type TimedScheduleSpec =
  | { kind: 'daily'; hour: number; minute: number }
  | { kind: 'weekly'; days: readonly TimedScheduleWeekday[]; hour: number; minute: number }
  | { kind: 'monthly'; dayOfMonth: number | 'last'; hour: number; minute: number }
  | { kind: 'interval'; everyMinutes: number; anchorAt?: string }
  | { kind: 'once'; runAt: string }
  | { kind: 'cron'; expression: string }

export type TimedSessionTarget =
  | { mode: 'project'; categoryId: string; projectPath: string; cwd?: string }
  | { mode: 'adHoc'; path: string }

export type TimedSessionIsolation =
  | { mode: 'wc' }
  | { mode: 'wt'; slugPrefix: string }

export type TimedSessionAccount =
  | { mode: 'default' }
  | { mode: 'auto' }
  | { mode: 'pinned'; accountId: string }

export type TimedSessionAutomationState = 'working' | 'none'

export interface TimedSessionLaunch {
  agentId: SessionAgentId
  model?: string
  effort?: string
  account?: TimedSessionAccount
  prompt: string
  titleTemplate?: string
  color?: SessionColorName
  groupId?: string
  automationState?: TimedSessionAutomationState
  openTab: boolean
}

export type TimedSessionOverlapPolicy = 'skip' | 'allow' | 'replace-completed'

export type TimedSessionMissedPolicy =
  | { mode: 'skip' }
  | { mode: 'catch-up'; maxWindowMinutes: number }

export interface TimedSessionPolicies {
  onOverlap: TimedSessionOverlapPolicy
  onMissed: TimedSessionMissedPolicy
  autoClose?: boolean
}

export interface TimedSessionOrigin {
  kind: 'ui' | 'cli'
  sessionId?: string
  createdAt: string
}

export interface TimedSessionSchedule {
  id: string
  name: string
  enabled: boolean
  schedule: TimedScheduleSpec
  timezone: string
  target: TimedSessionTarget
  isolation: TimedSessionIsolation
  launch: TimedSessionLaunch
  policies: TimedSessionPolicies
  origin?: TimedSessionOrigin
}

export interface TimedSessionsConfig {
  pausedAll: boolean
  schedules: TimedSessionSchedule[]
}

export type TimedRunTrigger = 'schedule' | 'catch-up' | 'manual'
export type TimedRunStatus = 'started' | 'skipped' | 'failed'

export interface TimedSessionRunAutoClose {
  at: string
  note?: string
}

export interface TimedSessionRunRecord {
  runId: string
  scheduleId: string
  scheduleName: string
  trigger: TimedRunTrigger
  scheduledFor: string | null
  at: string
  status: TimedRunStatus
  sessionId?: string
  sessionTitle?: string
  reason?: string
  autoClosed?: TimedSessionRunAutoClose
}

export interface TimedSessionScheduleState {
  lastFiredSlot: string | null
  lastRun: TimedSessionRunRecord | null
}

export interface TimedSessionsRuntimeState {
  lastEvaluatedAt: string | null
  schedules: Record<string, TimedSessionScheduleState>
}

export interface TimedSchedulePreview {
  valid: boolean
  error: string | null
  normalizedCron: string | null
  summary: string
  resolvedTimezone: string
  upcoming: readonly string[]
}

export interface TimedSessionWaiting {
  scheduledFor: string
  since: string
  reason: string
}

export interface TimedSessionView {
  schedule: TimedSessionSchedule
  summary: string
  normalizedCron: string | null
  resolvedTimezone: string
  nextRunAt: string | null
  upcoming: readonly string[]
  lastRun: TimedSessionRunRecord | null
  /** A due run that has not launched because the Host cannot take it; the scheduler retries it on every tick. */
  waiting: TimedSessionWaiting | null
  activeSessionIds: readonly string[]
  scheduleError: string | null
}

export interface TimedSessionsCatchUpNotice {
  at: string
  runs: readonly TimedSessionRunRecord[]
}

export interface TimedSessionsListView {
  revision: number
  pausedAll: boolean
  localTimezone: string
  lastCatchUpNotice: TimedSessionsCatchUpNotice | null
  schedules: readonly TimedSessionView[]
}

export interface TimedSessionDraft {
  id?: string
  name: string
  enabled?: boolean
  schedule: TimedScheduleSpec
  timezone?: string
  target?: TimedSessionTarget
  isolation: TimedSessionIsolation
  launch: TimedSessionLaunch
  policies: TimedSessionPolicies
  origin?: TimedSessionOrigin
}

export interface TimedSessionCreateRequest {
  schedule: TimedSessionDraft
  fromSessionId?: string
}

export interface TimedSessionUpdateRequest {
  scheduleId: string
  schedule: TimedSessionDraft
}

export interface TimedSessionDeleteRequest {
  scheduleId: string
}

export type TimedSessionSetEnabledRequest =
  | { scheduleId: string; enabled: boolean }
  | { pausedAll: boolean }

export interface TimedSessionRunNowRequest {
  scheduleId: string
}

export interface TimedSessionCloseRequest {
  sessionId: string
}

export interface TimedSessionCloseResult {
  sessionId: string
  scheduleId: string
  runId: string
  queued: true
}

export interface TimedSessionPreviewRequest {
  schedule: TimedScheduleSpec
  timezone?: string
  count?: number
}

export interface TimedSessionGetRequest {
  scheduleId: string
  upcomingCount?: number
}

export interface TimedSessionHistoryRequest {
  scheduleId?: string
  limit?: number
}

export interface TimedSessionHistoryResult {
  runs: readonly TimedSessionRunRecord[]
}

export interface TimedSessionRunNowResult {
  run: TimedSessionRunRecord
}

export type TimedSessionsRefusalCode =
  | 'not-found'
  | 'conflict'
  | 'not-allowed'
  | 'invalid-schedule'
  | 'invalid-target'
  | 'invalid-agent'
  | 'config-latched'
  | 'launch-failed'

export type TimedSessionsOpResult<T = void> =
  | { ok: true; value: T }
  | { ok: false; code: TimedSessionsRefusalCode; detail: string }
