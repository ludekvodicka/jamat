import { resolve } from 'node:path'

import type {
  RemoteControlRequestUnion,
  RemoteControlResponse,
} from '../../lib-orchestrator/remoteControl/remoteControlApi.types'
import { RemoteControlConst } from '../../lib-orchestrator/remoteControl/remoteControlProtocol'
import { SessionColors } from '../../lib-orchestrator/sessionManager/sessionColors'
import { SessionGroups } from '../../lib-orchestrator/sessionManager/sessionGroups'
import type { SessionAgentId, SessionColorName } from '../../lib-orchestrator/sessionManager/sessionManagerApi.types'
import { JsonShape } from '../../lib-orchestrator/shared/jsonShape'
import type {
  TimedScheduleSpec,
  TimedScheduleWeekday,
  TimedSessionAccount,
  TimedSessionDraft,
  TimedSessionIsolation,
  TimedSessionOverlapPolicy,
  TimedSessionPolicies,
  TimedSessionSchedule,
  TimedSessionTarget,
} from '../../lib-orchestrator/timedSessions/timedSessionsApi.types'
import { AppClientCliError } from './appClientCliError'
import type { CliArguments } from './cliArguments'
import { SelfSession } from './selfSession'

export interface TimedSessionsCliPlan {
  kind: 'timed-sessions'
  operation:
    | 'timedSessions.list'
    | 'timedSessions.get'
    | 'timedSessions.preview'
    | 'timedSessions.create'
    | 'timedSessions.update'
    | 'timedSessions.delete'
    | 'timedSessions.setEnabled'
    | 'timedSessions.runNow'
    | 'timedSessions.close'
    | 'timedSessions.history'
  mutation: boolean
  requestId: string
  operationId: string | null
  body: Record<string, unknown>
  /** Raw `--account` value to resolve against `accounts.list` when neither `default` nor `auto`. */
  accountSelector?: string
  /** Agent/model/effort to validate against `agents.describe` before create/update. */
  validateAgent?: { agentId: SessionAgentId; model?: string; effort?: string }
  /** Partial fields for `timed-sessions update` merged onto `timedSessions.get` result. */
  updatePatch?: TimedSessionUpdatePatch
}

export interface TimedSessionUpdatePatch {
  scheduleId: string
  name?: string
  enabled?: boolean
  schedule?: TimedScheduleSpec
  timezone?: string
  target?: TimedSessionTarget
  isolation?: TimedSessionIsolation
  agentId?: SessionAgentId
  model?: string
  effort?: string
  account?: TimedSessionAccount
  accountSelector?: string
  prompt?: string
  titleTemplate?: string
  color?: SessionColorName
  groupId?: string
  automationState?: 'working' | 'none'
  openTab?: boolean
  onOverlap?: TimedSessionOverlapPolicy
  missedPolicy?: 'skip' | 'catch-up'
  missedWindowHours?: number
  autoClose?: boolean
}

export interface TimedSessionsCliRuntimeDeps {
  env: NodeJS.ProcessEnv
  cwd(): string
  readMessage(file: string): string
  requestId(): string
  operationId(): string
}

export interface TimedSessionsCliExecClient {
  execute(request: RemoteControlRequestUnion): Promise<RemoteControlResponse>
}

export class TimedSessionsCli {
  private static readonly weekdayTokensConst: Readonly<Record<string, TimedScheduleWeekday>> = {
    '1': 1, mo: 1, mon: 1, monday: 1,
    '2': 2, tu: 2, tue: 2, tuesday: 2,
    '3': 3, we: 3, wed: 3, wednesday: 3,
    '4': 4, th: 4, thu: 4, thursday: 4,
    '5': 5, fr: 5, fri: 5, friday: 5,
    '6': 6, sa: 6, sat: 6, saturday: 6,
    '7': 7, '0': 7, su: 7, sun: 7, sunday: 7,
  }

  static plan(args: CliArguments, deps: TimedSessionsCliRuntimeDeps): TimedSessionsCliPlan {
    const requestId = deps.requestId()
    const operationId = args.option('--operation-id')

    if (args.command === 'timed-sessions list')
      return { kind: 'timed-sessions', operation: 'timedSessions.list', mutation: false, requestId, operationId: null, body: {} }

    if (args.command === 'timed-sessions get') {
      const upcoming = args.integer('--upcoming', 1, 20)
      return {
        kind: 'timed-sessions',
        operation: 'timedSessions.get',
        mutation: false,
        requestId,
        operationId: null,
        body: {
          scheduleId: args.required('--id'),
          ...(upcoming === undefined ? {} : { upcomingCount: upcoming }),
        },
      }
    }

    if (args.command === 'timed-sessions preview') {
      const schedule = TimedSessionsCli.parseSchedule(args, true)!
      const timezone = args.option('--timezone')
      const count = args.integer('--count', 1, 20)
      return {
        kind: 'timed-sessions',
        operation: 'timedSessions.preview',
        mutation: false,
        requestId,
        operationId: null,
        body: {
          schedule,
          ...(timezone === null ? {} : { timezone }),
          ...(count === undefined ? {} : { count }),
        },
      }
    }

    if (args.command === 'timed-sessions delete')
      return {
        kind: 'timed-sessions',
        operation: 'timedSessions.delete',
        mutation: true,
        requestId,
        operationId,
        body: { scheduleId: args.required('--id') },
      }

    if (args.command === 'timed-sessions enable' || args.command === 'timed-sessions disable')
      return {
        kind: 'timed-sessions',
        operation: 'timedSessions.setEnabled',
        mutation: true,
        requestId,
        operationId,
        body: { scheduleId: args.required('--id'), enabled: args.command === 'timed-sessions enable' },
      }

    if (args.command === 'timed-sessions pause-all' || args.command === 'timed-sessions resume-all')
      return {
        kind: 'timed-sessions',
        operation: 'timedSessions.setEnabled',
        mutation: true,
        requestId,
        operationId,
        body: { pausedAll: args.command === 'timed-sessions pause-all' },
      }

    if (args.command === 'timed-sessions run')
      return {
        kind: 'timed-sessions',
        operation: 'timedSessions.runNow',
        mutation: true,
        requestId,
        operationId,
        body: { scheduleId: args.required('--id') },
      }

    if (args.command === 'timed-sessions close')
      return TimedSessionsCli.planClose(args, deps, requestId, operationId)

    if (args.command === 'timed-sessions history') {
      const id = args.option('--id')
      const limit = args.integer('--limit', 1, 500)
      return {
        kind: 'timed-sessions',
        operation: 'timedSessions.history',
        mutation: false,
        requestId,
        operationId: null,
        body: {
          ...(id === null ? {} : { scheduleId: id }),
          ...(limit === undefined ? {} : { limit }),
        },
      }
    }

    if (args.command === 'timed-sessions create')
      return TimedSessionsCli.planCreate(args, deps, requestId, operationId)

    if (args.command === 'timed-sessions update')
      return TimedSessionsCli.planUpdate(args, deps, requestId, operationId)

    throw new Error(`Unknown timed-sessions command: ${JSON.stringify(args.command)}`)
  }

  static async execute(
    plan: TimedSessionsCliPlan,
    client: TimedSessionsCliExecClient,
    deps: Pick<TimedSessionsCliRuntimeDeps, 'requestId' | 'operationId'>,
    checkAgentChoice: (described: unknown, agentId: SessionAgentId, model: string | undefined, effort: string | undefined) => string | null,
  ): Promise<RemoteControlResponse> {
    let body = structuredClone(plan.body)
    let validateAgent = plan.validateAgent
    let accountSelector = plan.accountSelector

    if (plan.operation === 'timedSessions.update' && plan.updatePatch !== undefined) {
      const patch = plan.updatePatch
      const existingRes = await client.execute({
        protocol: RemoteControlConst.protocol,
        requestId: deps.requestId(),
        operation: 'timedSessions.get',
        body: { scheduleId: patch.scheduleId },
      } as unknown as RemoteControlRequestUnion)
      if (!existingRes.ok) return existingRes
      const existingSchedule = (JsonShape.record(existingRes.value)?.schedule) as TimedSessionSchedule | undefined
      if (existingSchedule === undefined)
        throw new AppClientCliError('operation-failed', 'Invalid timedSessions.get response')

      const merged = TimedSessionsCli.mergePatch(existingSchedule, patch)
      body = { scheduleId: patch.scheduleId, schedule: merged }
      accountSelector = patch.accountSelector
      if (patch.model !== undefined || patch.effort !== undefined || patch.agentId !== undefined)
        validateAgent = {
          agentId: merged.launch.agentId,
          ...(merged.launch.model === undefined ? {} : { model: merged.launch.model }),
          ...(merged.launch.effort === undefined ? {} : { effort: merged.launch.effort }),
        }
    }

    // Resolve pinned account label/id against accounts.list if needed
    if (accountSelector !== undefined) {
      const schedule = body.schedule as TimedSessionDraft
      const accountsRes = await client.execute({
        protocol: RemoteControlConst.protocol,
        requestId: deps.requestId(),
        operation: 'accounts.list',
        body: {},
      })
      if (!accountsRes.ok) return accountsRes
      if (!Array.isArray(accountsRes.value))
        throw new AppClientCliError('invalid-request', 'Invalid accounts response')
      const candidates = accountsRes.value.filter((value: unknown) => JsonShape.isRecord(value)
        && value.agentId === schedule.launch.agentId
        && (value.accountId === accountSelector || value.label === accountSelector))
      const exact = candidates.filter((value) => value.accountId === accountSelector)
      const match = exact.length === 1 ? exact : candidates
      if (match.length !== 1 || typeof match[0]?.accountId !== 'string')
        throw new AppClientCliError('invalid-request', `Account not found or ambiguous: ${accountSelector}`)
      schedule.launch.account = { mode: 'pinned', accountId: match[0].accountId }
    }

    // Validate model/effort against agents.describe just like `sessions create`
    if (validateAgent !== undefined && (validateAgent.model !== undefined || validateAgent.effort !== undefined)) {
      const described = await client.execute({
        protocol: RemoteControlConst.protocol,
        requestId: deps.requestId(),
        operation: 'agents.describe',
        body: {},
      })
      if (!described.ok) return described
      const problem = checkAgentChoice(described.value, validateAgent.agentId, validateAgent.model, validateAgent.effort)
      if (problem !== null) throw new AppClientCliError('invalid-request', problem)
    }

    return await client.execute({
      protocol: RemoteControlConst.protocol,
      requestId: plan.requestId,
      operation: plan.operation,
      ...(plan.mutation ? { operationId: plan.operationId ?? deps.operationId() } : {}),
      body,
    } as unknown as RemoteControlRequestUnion)
  }

  private static planClose(
    args: CliArguments,
    deps: TimedSessionsCliRuntimeDeps,
    requestId: string,
    operationId: string | null,
  ): TimedSessionsCliPlan {
    const explicit = args.option('--session-id')
    if (args.has('--self') === (explicit !== null))
      throw new AppClientCliError('invalid-request', 'timed-sessions close requires exactly one of --self and --session-id')
    let sessionId: string
    if (explicit !== null) {
      sessionId = explicit
    } else {
      const self = SelfSession.of(deps.env)
      if (self === null)
        throw new AppClientCliError('invalid-request', '--self needs JAMAT_V3_SESSION_ID, which only a Jamat session terminal sets')
      sessionId = self.sessionId
    }
    return {
      kind: 'timed-sessions',
      operation: 'timedSessions.close',
      mutation: true,
      requestId,
      operationId,
      body: { sessionId },
    }
  }

  private static planCreate(
    args: CliArguments,
    deps: TimedSessionsCliRuntimeDeps,
    requestId: string,
    operationId: string | null,
  ): TimedSessionsCliPlan {
    const fromSelf = args.has('--from-self')
    const target = TimedSessionsCli.parseTarget(args, deps)
    let fromSessionId: string | undefined
    if (fromSelf) {
      if (target !== undefined)
        throw new AppClientCliError('invalid-request', '--from-self cannot be combined with --category-id, --project-path or --directory')
      const self = SelfSession.of(deps.env)
      if (self === null)
        throw new AppClientCliError('invalid-request', '--from-self needs JAMAT_V3_SESSION_ID, which only a Jamat session terminal sets')
      fromSessionId = self.sessionId
    } else if (target === undefined) {
      throw new AppClientCliError('invalid-request', 'timed-sessions create requires --from-self, --category-id + --project-path, or --directory')
    }

    const name = args.required('--name')
    const id = args.option('--id')
    const schedule = TimedSessionsCli.parseSchedule(args, true)!
    const timezone = args.option('--timezone') ?? 'local'
    const agentId = TimedSessionsCli.parseAgent(args.required('--agent'))
    const prompt = TimedSessionsCli.parsePrompt(args, deps, true)!
    const model = args.option('--model') ?? undefined
    const effort = args.option('--effort') ?? undefined
    const titleTemplate = args.option('--title') ?? undefined
    const color = TimedSessionsCli.parseColor(args.option('--color'))
    const groupId = TimedSessionsCli.parseGroup(args.option('--group'))
    const automationState = TimedSessionsCli.parseAutomationState(args.option('--automation-state'))
    const accountParsed = TimedSessionsCli.parseAccount(args.option('--account'))
    const worktree = args.option('--worktree')
    const isolation: TimedSessionIsolation = worktree === null ? { mode: 'wc' } : { mode: 'wt', slugPrefix: worktree }
    const policies = TimedSessionsCli.parsePolicies(args)

    const draft: TimedSessionDraft = {
      ...(id === null ? {} : { id }),
      name,
      enabled: !args.has('--disabled'),
      schedule,
      timezone,
      ...(target === undefined ? {} : { target }),
      isolation,
      launch: {
        agentId,
        ...(model === undefined ? {} : { model }),
        ...(effort === undefined ? {} : { effort }),
        ...(accountParsed.account === undefined ? {} : { account: accountParsed.account }),
        prompt,
        ...(titleTemplate === undefined ? {} : { titleTemplate }),
        ...(color === undefined ? {} : { color }),
        ...(groupId === undefined ? {} : { groupId }),
        automationState: automationState ?? 'working',
        openTab: args.has('--open-tab'),
      },
      policies,
    }

    return {
      kind: 'timed-sessions',
      operation: 'timedSessions.create',
      mutation: true,
      requestId,
      operationId,
      body: {
        schedule: draft,
        ...(fromSessionId === undefined ? {} : { fromSessionId }),
      },
      ...(accountParsed.selector === undefined ? {} : { accountSelector: accountParsed.selector }),
      ...(model !== undefined || effort !== undefined ? { validateAgent: { agentId, model, effort } } : {}),
    }
  }

  private static planUpdate(
    args: CliArguments,
    deps: TimedSessionsCliRuntimeDeps,
    requestId: string,
    operationId: string | null,
  ): TimedSessionsCliPlan {
    const scheduleId = args.required('--id')
    const schedule = TimedSessionsCli.parseSchedule(args, false)
    const target = TimedSessionsCli.parseTarget(args, deps)
    const prompt = TimedSessionsCli.parsePrompt(args, deps, false)
    const rawAgent = args.option('--agent')
    const agentId = rawAgent === null ? undefined : TimedSessionsCli.parseAgent(rawAgent)
    const model = args.option('--model') ?? undefined
    const effort = args.option('--effort') ?? undefined
    const accountParsed = TimedSessionsCli.parseAccount(args.option('--account'))
    const color = TimedSessionsCli.parseColor(args.option('--color'))
    const groupId = TimedSessionsCli.parseGroup(args.option('--group'))
    const automationState = TimedSessionsCli.parseAutomationState(args.option('--automation-state'))
    const worktree = args.option('--worktree')
    const onOverlapRaw = TimedSessionsCli.parseOverlap(args.option('--on-overlap'))
    const missedRaw = args.option('--missed-policy')
    if (missedRaw !== null && missedRaw !== 'skip' && missedRaw !== 'catch-up')
      throw new AppClientCliError('invalid-request', '--missed-policy must be skip or catch-up')
    const missedHours = args.integer('--missed-window-hours', 1, 168)
    const autoClose = TimedSessionsCli.parseAutoClose(args)

    const patch: TimedSessionUpdatePatch = {
      scheduleId,
      ...(args.option('--name') === null ? {} : { name: args.option('--name')! }),
      ...(args.has('--disabled') ? { enabled: false } : {}),
      ...(schedule === undefined ? {} : { schedule }),
      ...(args.option('--timezone') === null ? {} : { timezone: args.option('--timezone')! }),
      ...(target === undefined ? {} : { target }),
      ...(worktree === null ? {} : { isolation: { mode: 'wt', slugPrefix: worktree } }),
      ...(agentId === undefined ? {} : { agentId }),
      ...(model === undefined ? {} : { model }),
      ...(effort === undefined ? {} : { effort }),
      ...(accountParsed.account === undefined ? {} : { account: accountParsed.account }),
      ...(accountParsed.selector === undefined ? {} : { accountSelector: accountParsed.selector }),
      ...(prompt === undefined ? {} : { prompt }),
      ...(args.option('--title') === null ? {} : { titleTemplate: args.option('--title')! }),
      ...(color === undefined ? {} : { color }),
      ...(groupId === undefined ? {} : { groupId }),
      ...(automationState === undefined ? {} : { automationState }),
      ...(args.has('--open-tab') ? { openTab: true } : {}),
      ...(onOverlapRaw === undefined ? {} : { onOverlap: onOverlapRaw }),
      ...(missedRaw === null ? {} : { missedPolicy: missedRaw }),
      ...(missedHours === undefined ? {} : { missedWindowHours: missedHours }),
      ...(autoClose === undefined ? {} : { autoClose }),
    }

    return {
      kind: 'timed-sessions',
      operation: 'timedSessions.update',
      mutation: true,
      requestId,
      operationId,
      body: { scheduleId },
      updatePatch: patch,
    }
  }

  private static mergePatch(existing: TimedSessionSchedule, patch: TimedSessionUpdatePatch): TimedSessionDraft {
    let onMissed = existing.policies.onMissed
    if (patch.missedPolicy === 'skip') onMissed = { mode: 'skip' }
    else if (patch.missedPolicy === 'catch-up' || patch.missedWindowHours !== undefined) {
      const currentMinutes = existing.policies.onMissed.mode === 'catch-up' ? existing.policies.onMissed.maxWindowMinutes : 720
      const minutes = patch.missedWindowHours !== undefined ? patch.missedWindowHours * 60 : currentMinutes
      onMissed = { mode: 'catch-up', maxWindowMinutes: minutes }
    }
    return {
      name: patch.name ?? existing.name,
      enabled: patch.enabled ?? existing.enabled,
      schedule: patch.schedule ?? existing.schedule,
      timezone: patch.timezone ?? existing.timezone,
      target: patch.target ?? existing.target,
      isolation: patch.isolation ?? existing.isolation,
      launch: {
        ...existing.launch,
        ...(patch.agentId === undefined ? {} : { agentId: patch.agentId }),
        ...(patch.model === undefined ? {} : { model: patch.model }),
        ...(patch.effort === undefined ? {} : { effort: patch.effort }),
        ...(patch.account === undefined ? {} : { account: patch.account }),
        ...(patch.prompt === undefined ? {} : { prompt: patch.prompt }),
        ...(patch.titleTemplate === undefined ? {} : { titleTemplate: patch.titleTemplate }),
        ...(patch.color === undefined ? {} : { color: patch.color }),
        ...(patch.groupId === undefined ? {} : { groupId: patch.groupId }),
        ...(patch.automationState === undefined ? {} : { automationState: patch.automationState }),
        ...(patch.openTab === undefined ? {} : { openTab: patch.openTab }),
      },
      policies: {
        onOverlap: patch.onOverlap ?? existing.policies.onOverlap,
        onMissed,
        ...((patch.autoClose ?? existing.policies.autoClose) === true ? { autoClose: true } : {}),
      },
      ...(existing.origin === undefined ? {} : { origin: existing.origin }),
    }
  }

  private static parseSchedule(args: CliArguments, required: boolean): TimedScheduleSpec | undefined {
    const daily = args.has('--daily')
    const weekly = args.option('--weekly')
    const monthly = args.option('--monthly')
    const interval = args.option('--interval')
    const once = args.option('--once')
    const cron = args.option('--cron')

    const count = [daily, weekly !== null, monthly !== null, interval !== null, once !== null, cron !== null].filter(Boolean).length
    if (count === 0) {
      if (required)
        throw new AppClientCliError('invalid-request', 'Specify one schedule mode: --daily, --weekly, --monthly, --interval, --once or --cron')
      return undefined
    }
    if (count > 1)
      throw new AppClientCliError('invalid-request', 'Specify only one of --daily, --weekly, --monthly, --interval, --once or --cron')

    if (daily) {
      const hm = TimedSessionsCli.parseAt(args.required('--at'))
      return { kind: 'daily', hour: hm.hour, minute: hm.minute }
    }
    if (weekly !== null) {
      const hm = TimedSessionsCli.parseAt(args.required('--at'))
      const days = TimedSessionsCli.parseWeekdays(weekly)
      return { kind: 'weekly', days, hour: hm.hour, minute: hm.minute }
    }
    if (monthly !== null) {
      const hm = TimedSessionsCli.parseAt(args.required('--at'))
      const trimmed = monthly.trim().toLowerCase()
      if (trimmed === 'last') return { kind: 'monthly', dayOfMonth: 'last', hour: hm.hour, minute: hm.minute }
      if (!/^\d+$/.test(trimmed)) throw new AppClientCliError('invalid-request', '--monthly must be 1..31 or "last"')
      const day = Number(trimmed)
      if (!Number.isInteger(day) || day < 1 || day > 31)
        throw new AppClientCliError('invalid-request', '--monthly must be 1..31 or "last"')
      return { kind: 'monthly', dayOfMonth: day, hour: hm.hour, minute: hm.minute }
    }
    if (interval !== null) {
      const minutes = args.integer('--interval', 1, 10_080)
      if (minutes === undefined) throw new AppClientCliError('invalid-request', '--interval must be an integer 1..10080 (minutes)')
      const anchorAt = args.option('--anchor-at')
      return { kind: 'interval', everyMinutes: minutes, ...(anchorAt === null ? {} : { anchorAt }) }
    }
    if (once !== null)
      return { kind: 'once', runAt: once }
    return { kind: 'cron', expression: cron! }
  }

  private static parseAt(raw: string): { hour: number; minute: number } {
    const match = /^(\d{1,2}):(\d{2})$/.exec(raw.trim())
    if (!match) throw new AppClientCliError('invalid-request', '--at must be HH:MM (24-hour)')
    const hour = Number(match[1])
    const minute = Number(match[2])
    if (hour < 0 || hour > 23 || minute < 0 || minute > 59)
      throw new AppClientCliError('invalid-request', '--at must be a valid 24-hour time 00:00..23:59')
    return { hour, minute }
  }

  private static parseWeekdays(raw: string): TimedScheduleWeekday[] {
    const parts = raw.split(',').map((item) => item.trim().toLowerCase()).filter(Boolean)
    if (parts.length === 0) throw new AppClientCliError('invalid-request', '--weekly requires at least one weekday (e.g. mo,tu,we,th,fr)')
    const result = new Set<TimedScheduleWeekday>()
    for (const part of parts) {
      const mapped = TimedSessionsCli.weekdayTokensConst[part]
      if (mapped === undefined)
        throw new AppClientCliError('invalid-request', `Unknown weekday ${JSON.stringify(part)} in --weekly`)
      result.add(mapped)
    }
    return [...result].sort((a, b) => a - b)
  }

  private static parseTarget(args: CliArguments, deps: TimedSessionsCliRuntimeDeps): TimedSessionTarget | undefined {
    const categoryId = args.option('--category-id')
    const projectPath = args.option('--project-path')
    const cwd = args.option('--cwd')
    const directory = args.option('--directory')

    if (directory !== null) {
      if (categoryId !== null || projectPath !== null || cwd !== null)
        throw new AppClientCliError('invalid-request', '--directory cannot be combined with --category-id, --project-path or --cwd')
      return { mode: 'adHoc', path: resolve(deps.cwd(), directory) }
    }
    if (categoryId !== null || projectPath !== null) {
      if (categoryId === null || projectPath === null)
        throw new AppClientCliError('invalid-request', '--category-id and --project-path must be provided together')
      return {
        mode: 'project',
        categoryId,
        projectPath: resolve(deps.cwd(), projectPath),
        ...(cwd === null ? {} : { cwd: resolve(deps.cwd(), cwd) }),
      }
    }
    return undefined
  }

  private static parseAgent(raw: string): SessionAgentId {
    if (raw === 'claude' || raw === 'codex' || raw === 'antigravity') return raw
    throw new AppClientCliError('invalid-request', '--agent must be claude, codex or antigravity')
  }

  private static parsePrompt(args: CliArguments, deps: TimedSessionsCliRuntimeDeps, required: boolean): string | undefined {
    const inline = args.option('--prompt')
    const file = args.option('--prompt-file')
    if (inline !== null && file !== null)
      throw new AppClientCliError('invalid-request', '--prompt and --prompt-file cannot be used together')
    if (inline !== null) return inline
    if (file !== null) return deps.readMessage(resolve(deps.cwd(), file))
    if (required) throw new AppClientCliError('invalid-request', 'Provide --prompt or --prompt-file')
    return undefined
  }

  private static parseAccount(raw: string | null): { account?: TimedSessionAccount; selector?: string } {
    if (raw === null) return {}
    if (raw === 'default') return { account: { mode: 'default' } }
    if (raw === 'auto') return { account: { mode: 'auto' } }
    return { selector: raw }
  }

  private static parseColor(raw: string | null): SessionColorName | undefined {
    if (raw === null) return undefined
    if (!SessionColors.isName(raw))
      throw new AppClientCliError('invalid-request', `--color must be one of ${SessionColors.namesConst.join(', ')}`)
    return raw
  }

  private static parseGroup(raw: string | null): string | undefined {
    if (raw === null) return undefined
    if (!SessionGroups.isId(raw))
      throw new AppClientCliError('invalid-request', `--group ${JSON.stringify(raw)} is invalid: ${SessionGroups.idRuleConst}`)
    return raw
  }

  private static parseAutomationState(raw: string | null): 'working' | 'none' | undefined {
    if (raw === null) return undefined
    if (raw === 'working' || raw === 'none') return raw
    throw new AppClientCliError('invalid-request', '--automation-state must be working or none')
  }

  private static parseOverlap(raw: string | null): TimedSessionOverlapPolicy | undefined {
    if (raw === null) return undefined
    if (raw === 'skip' || raw === 'allow' || raw === 'replace-completed') return raw
    throw new AppClientCliError('invalid-request', '--on-overlap must be skip, allow or replace-completed')
  }

  private static parseAutoClose(args: CliArguments): boolean | undefined {
    const enable = args.has('--auto-close')
    const disable = args.has('--no-auto-close')
    if (enable && disable)
      throw new AppClientCliError('invalid-request', '--auto-close and --no-auto-close cannot be used together')
    if (enable) return true
    if (disable) return false
    return undefined
  }

  private static parsePolicies(args: CliArguments): TimedSessionPolicies {
    const onOverlap = TimedSessionsCli.parseOverlap(args.option('--on-overlap')) ?? 'skip'
    const missedPolicy = args.option('--missed-policy') ?? 'catch-up'
    if (missedPolicy !== 'skip' && missedPolicy !== 'catch-up')
      throw new AppClientCliError('invalid-request', '--missed-policy must be skip or catch-up')
    const hours = args.integer('--missed-window-hours', 1, 168) ?? 12
    const autoClose = TimedSessionsCli.parseAutoClose(args)
    return {
      onOverlap,
      onMissed: missedPolicy === 'skip' ? { mode: 'skip' } : { mode: 'catch-up', maxWindowMinutes: hours * 60 },
      ...(autoClose === true ? { autoClose: true } : {}),
    }
  }
}
