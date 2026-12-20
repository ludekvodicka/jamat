import { randomUUID } from 'node:crypto'
import { basename } from 'node:path'

import type { ConfigStore } from '../../../lib-orchestrator/configStore/configStore'
import type { SessionAgentId, SessionCreateSpec, SessionsOpResult, SessionCreated, SessionsSnapshot } from '../../../lib-orchestrator/sessionManager/sessionManagerApi.types'
import { SessionGroups } from '../../../lib-orchestrator/sessionManager/sessionGroups'
import { ErrorText } from '../../../lib-orchestrator/shared/errorText'
import { Slug } from '../../../lib-orchestrator/shared/slug'
import { TimedScheduleEvaluator } from '../../../lib-orchestrator/timedSessions/timedScheduleEvaluator'
import { TimedSessionsSection } from '../../../lib-orchestrator/timedSessions/timedSessionsSection'
import type { TimedSessionsStore } from '../../../lib-orchestrator/timedSessions/timedSessionsStore'
import type {
  TimedRunTrigger,
  TimedSchedulePreview,
  TimedSessionCloseResult,
  TimedSessionCreateRequest,
  TimedSessionDraft,
  TimedSessionGetRequest,
  TimedSessionHistoryRequest,
  TimedSessionHistoryResult,
  TimedSessionPreviewRequest,
  TimedSessionRunNowResult,
  TimedSessionRunRecord,
  TimedSessionSchedule,
  TimedSessionsCatchUpNotice,
  TimedSessionsConfig,
  TimedSessionSetEnabledRequest,
  TimedSessionsListView,
  TimedSessionsOpResult,
  TimedSessionTarget,
  TimedSessionUpdateRequest,
  TimedSessionView,
  TimedSessionWaiting,
} from '../../../lib-orchestrator/timedSessions/timedSessionsApi.types'

export interface DescribedAgentCatalog {
  agents: readonly {
    agentId: SessionAgentId
    models: readonly { id: string; efforts: readonly string[] }[]
  }[]
}

export interface TimedSessionsManagerDeps {
  configStore: Pick<ConfigStore, 'readSection' | 'saveSection'>
  store: TimedSessionsStore
  sessions: {
    snapshot(): SessionsSnapshot
    createSession(spec: SessionCreateSpec, origin?: { callerOperationId: string }): Promise<SessionsOpResult<SessionCreated>>
    closeSession(sessionId: string): Promise<SessionsOpResult>
  }
  assignGroup?: (sessionId: string, groupId: string) => Promise<{ ok: true } | { ok: false; detail: string }>
  openTab?: (sessionId: string, tabTitle: string) => Promise<void>
  pickAccount?: () => Promise<string>
  describeAgents?: () => DescribedAgentCatalog
  now?: () => number
  tickIntervalMs?: number
  onChanged: () => void
  report: (message: string) => void
}

/**
 * Single orchestrator authority for Timed sessions: periodic evaluation, start/wake catch-up,
 * overlap policy, template substitution, AccountBroker auto selection, session launch, and CRUD.
 */
export class TimedSessionsManager {
  static readonly defaultTickIntervalMsConst = 15_000
  /** Slots within 90 s of `now` count as on-time scheduled fires rather than wake catch-up. */
  static readonly onTimeGraceMsConst = 90_000
  /** Appended to the launched prompt (never stored in the schedule) when `policies.autoClose` is true. */
  static readonly autoClosePromptConst =
    'This scheduled run may close itself. When the task is finished and nothing needs a person, '
    + 'report the bot state `completed` with a note stating the result, then run '
    + '`timed-sessions close --self` through the `appjamat-v3` skill as the last command and end the reply. '
    + 'When something needs a person, do not run it and the session stays open.'

  private readonly deps: TimedSessionsManagerDeps
  private readonly now: () => number
  private readonly tickIntervalMs: number
  private timer: ReturnType<typeof setInterval> | null
  private stopped: boolean
  private started: boolean
  private revision: number
  private lastCatchUpNotice: TimedSessionsCatchUpNotice | null
  private queue: Promise<void>
  /** Due runs the Host could not take, by schedule id. The held `lastEvaluatedAt` is what survives a restart. */
  private waiting: ReadonlyMap<string, TimedSessionWaiting>
  /** In-memory only: sessions that asked to close once idle while still `completed`. Lost on restart by design. */
  private readonly pendingAutoClose: Map<string, { scheduleId: string; runId: string }>

  constructor(deps: TimedSessionsManagerDeps) {
    this.deps = deps
    this.now = deps.now ?? Date.now
    this.tickIntervalMs = deps.tickIntervalMs ?? TimedSessionsManager.defaultTickIntervalMsConst
    this.timer = null
    this.stopped = false
    this.started = false
    this.revision = 1
    this.lastCatchUpNotice = null
    this.queue = Promise.resolve()
    this.waiting = new Map()
    this.pendingAutoClose = new Map()
  }

  start(): void {
    if (this.started || this.stopped) return
    this.started = true
    void this.tick()
    this.timer = setInterval(() => { void this.tick() }, this.tickIntervalMs)
    this.timer.unref?.()
  }

  async stop(): Promise<void> {
    this.stopped = true
    if (this.timer !== null) {
      clearInterval(this.timer)
      this.timer = null
    }
    await this.queue.catch(() => undefined)
    await this.deps.store.flush()
  }

  /** Serialized scheduler tick (periodic, startup, or test-driven). */
  tick(): Promise<void> {
    if (this.stopped) return Promise.resolve()
    return this.enqueue(async () => {
      if (this.stopped) return
      await this.evaluateTick()
    })
  }

  async list(): Promise<TimedSessionsListView> {
    await this.deps.store.load()
    return this.buildListView()
  }

  async get(request: TimedSessionGetRequest): Promise<TimedSessionsOpResult<TimedSessionView>> {
    await this.deps.store.load()
    const config = this.readConfig()
    const schedule = config.schedules.find((entry) => entry.id === request.scheduleId)
    if (schedule === undefined)
      return { ok: false, code: 'not-found', detail: `No timed session schedule ${JSON.stringify(request.scheduleId)}` }
    const count = request.upcomingCount ?? 3
    return { ok: true, value: this.viewOf(schedule, count) }
  }

  preview(request: TimedSessionPreviewRequest): TimedSchedulePreview {
    return TimedScheduleEvaluator.preview(request.schedule, request.timezone ?? 'local', this.now(), request.count ?? 3)
  }

  create(
    request: TimedSessionCreateRequest,
    callerOriginKind: 'ui' | 'cli' = 'ui',
  ): Promise<TimedSessionsOpResult<TimedSessionView>> {
    return this.enqueue(async () => {
      await this.deps.store.load()
      const config = this.readConfig(true)
      const target = this.resolveTarget(request.schedule.target, request.fromSessionId)
      if (!target.ok) return target

      const id = this.resolveNewId(request.schedule, config.schedules)
      if (!id.ok) return id

      const nowIso = new Date(this.now()).toISOString()
      const candidate: TimedSessionSchedule = {
        id: id.value,
        name: request.schedule.name.trim(),
        enabled: request.schedule.enabled ?? true,
        schedule: request.schedule.schedule,
        timezone: request.schedule.timezone ?? 'local',
        target: target.value,
        isolation: request.schedule.isolation,
        launch: this.normalizeLaunch(request.schedule.launch),
        policies: TimedSessionsSection.normalizePolicies(request.schedule.policies),
        origin: request.schedule.origin ?? {
          kind: callerOriginKind,
          ...(request.fromSessionId === undefined ? {} : { sessionId: request.fromSessionId }),
          createdAt: nowIso,
        },
      }

      const validation = this.validateCandidate(candidate)
      if (validation !== null) return validation

      const next: TimedSessionsConfig = {
        pausedAll: config.pausedAll,
        schedules: [...config.schedules, candidate],
      }
      const saved = this.saveConfig(next)
      if (!saved.ok) return saved

      this.notifyChanged()
      return { ok: true, value: this.viewOf(candidate, 3) }
    })
  }

  update(request: TimedSessionUpdateRequest): Promise<TimedSessionsOpResult<TimedSessionView>> {
    return this.enqueue(async () => {
      await this.deps.store.load()
      const config = this.readConfig(true)
      const index = config.schedules.findIndex((entry) => entry.id === request.scheduleId)
      if (index === -1)
        return { ok: false, code: 'not-found', detail: `No timed session schedule ${JSON.stringify(request.scheduleId)}` }

      const existing = config.schedules[index]!
      const target = request.schedule.target ?? existing.target
      const candidate: TimedSessionSchedule = {
        id: existing.id,
        name: request.schedule.name.trim(),
        enabled: request.schedule.enabled ?? existing.enabled,
        schedule: request.schedule.schedule,
        timezone: request.schedule.timezone ?? existing.timezone,
        target,
        isolation: request.schedule.isolation,
        launch: this.normalizeLaunch(request.schedule.launch),
        policies: TimedSessionsSection.normalizePolicies(request.schedule.policies),
        ...(request.schedule.origin !== undefined
          ? { origin: request.schedule.origin }
          : existing.origin !== undefined
            ? { origin: existing.origin }
            : {}),
      }

      const validation = this.validateCandidate(candidate)
      if (validation !== null) return validation

      const updatedSchedules = config.schedules.map((entry, idx) => (idx === index ? candidate : entry))
      const saved = this.saveConfig({ pausedAll: config.pausedAll, schedules: updatedSchedules })
      if (!saved.ok) return saved

      this.notifyChanged()
      return { ok: true, value: this.viewOf(candidate, 3) }
    })
  }

  delete(scheduleId: string): Promise<TimedSessionsOpResult<{ scheduleId: string; deleted: true }>> {
    return this.enqueue(async () => {
      await this.deps.store.load()
      const config = this.readConfig(true)
      const remaining = config.schedules.filter((entry) => entry.id !== scheduleId)
      if (remaining.length === config.schedules.length)
        return { ok: false, code: 'not-found', detail: `No timed session schedule ${JSON.stringify(scheduleId)}` }

      const saved = this.saveConfig({ pausedAll: config.pausedAll, schedules: remaining })
      if (!saved.ok) return saved

      await this.deps.store.pruneSchedules(new Set(remaining.map((entry) => entry.id)))
      this.notifyChanged()
      return { ok: true, value: { scheduleId, deleted: true } }
    })
  }

  setEnabled(request: TimedSessionSetEnabledRequest): Promise<TimedSessionsOpResult<TimedSessionsListView>> {
    return this.enqueue(async () => {
      await this.deps.store.load()
      const config = this.readConfig(true)
      let next: TimedSessionsConfig
      if ('pausedAll' in request) {
        next = { pausedAll: request.pausedAll, schedules: config.schedules }
      } else {
        const exists = config.schedules.some((entry) => entry.id === request.scheduleId)
        if (!exists)
          return { ok: false, code: 'not-found', detail: `No timed session schedule ${JSON.stringify(request.scheduleId)}` }
        next = {
          pausedAll: config.pausedAll,
          schedules: config.schedules.map((entry) =>
            entry.id === request.scheduleId ? { ...entry, enabled: request.enabled } : entry),
        }
      }

      const saved = this.saveConfig(next)
      if (!saved.ok) return saved
      this.notifyChanged()
      return { ok: true, value: this.buildListView() }
    })
  }

  runNow(scheduleId: string): Promise<TimedSessionsOpResult<TimedSessionRunNowResult>> {
    return this.enqueue(async () => {
      await this.deps.store.load()
      const config = this.readConfig(true)
      const schedule = config.schedules.find((entry) => entry.id === scheduleId)
      if (schedule === undefined)
        return { ok: false, code: 'not-found', detail: `No timed session schedule ${JSON.stringify(scheduleId)}` }

      const run = await this.executeSchedule(schedule, 'manual', null, null)
      if (run.status === 'failed')
        return { ok: false, code: 'launch-failed', detail: run.reason ?? 'Failed to start timed session' }
      return { ok: true, value: { run } }
    })
  }

  /**
   * Record a session's wish to close itself once idle while still `completed`. Answers immediately
   * because the caller runs inside the session that will stop on a later scheduler tick.
   */
  requestClose(sessionId: string): TimedSessionsOpResult<TimedSessionCloseResult> {
    const session = this.deps.sessions.snapshot().sessions.find((entry) => entry.sessionId === sessionId)
    if (session === undefined)
      return { ok: false, code: 'not-found', detail: `No session ${JSON.stringify(sessionId)}` }
    const timed = session.timedSession
    if (timed === undefined)
      return { ok: false, code: 'not-allowed', detail: `Session ${JSON.stringify(sessionId)} was not started by a timed session schedule` }
    const config = this.readConfig(true)
    const schedule = config.schedules.find((entry) => entry.id === timed.scheduleId)
    if (schedule === undefined)
      return { ok: false, code: 'not-found', detail: `Timed session schedule ${JSON.stringify(timed.scheduleId)} no longer exists` }
    if (schedule.policies.autoClose !== true)
      return { ok: false, code: 'not-allowed', detail: `Timed session schedule ${JSON.stringify(schedule.id)} does not allow auto close` }
    if (session.automationState !== 'completed')
      return {
        ok: false,
        code: 'conflict',
        detail: `Session ${JSON.stringify(sessionId)} must have bot state "completed" before auto close (current: ${session.automationState ?? 'none'})`,
      }
    this.pendingAutoClose.set(sessionId, {
      scheduleId: timed.scheduleId,
      runId: timed.runId,
    })
    return {
      ok: true,
      value: {
        sessionId,
        scheduleId: timed.scheduleId,
        runId: timed.runId,
        queued: true,
      },
    }
  }

  async history(request: TimedSessionHistoryRequest): Promise<TimedSessionHistoryResult> {
    await this.deps.store.load()
    const runs = await this.deps.store.readHistory({
      ...(request.scheduleId === undefined ? {} : { scheduleId: request.scheduleId }),
      ...(request.limit === undefined ? {} : { limit: request.limit }),
    })
    return { runs }
  }

  private async evaluateTick(): Promise<void> {
    const nowMs = this.now()
    const nowIso = new Date(nowMs).toISOString()
    const state = await this.deps.store.load()
    const config = this.readConfig()

    await this.processPendingAutoCloses(config, nowIso)

    if (state.lastEvaluatedAt === null) {
      await this.deps.store.updateState((draft) => { draft.lastEvaluatedAt = nowIso })
      return
    }

    const lastEvalMs = Date.parse(state.lastEvaluatedAt)
    if (!Number.isFinite(lastEvalMs) || nowMs <= lastEvalMs) {
      await this.deps.store.updateState((draft) => { draft.lastEvaluatedAt = nowIso })
      return
    }

    if (config.pausedAll) {
      this.showWaiting(new Map())
      await this.deps.store.updateState((draft) => { draft.lastEvaluatedAt = nowIso })
      return
    }

    const enabled = [...config.schedules]
      .filter((entry) => entry.enabled)
      .sort((a, b) => a.id.localeCompare(b.id))

    const catchUpRuns: TimedSessionRunRecord[] = []
    const waiting = new Map<string, TimedSessionWaiting>()

    for (const schedule of enabled) {
      if (this.stopped) break
      const schedState = this.deps.store.scheduleStateOf(schedule.id)
      const createdAtMs = schedule.origin?.createdAt !== undefined ? Date.parse(schedule.origin.createdAt) : NaN
      const fromMs = schedState.lastFiredSlot === null && Number.isFinite(createdAtMs) && createdAtMs > lastEvalMs
        ? createdAtMs
        : lastEvalMs

      if (nowMs <= fromMs) continue
      const due = TimedScheduleEvaluator.occurrencesBetween(schedule.schedule, schedule.timezone, fromMs, nowMs)
      // Everything up to the last handled slot is done: a held `lastEvaluatedAt` reads those slots again.
      const handled = due.map((occurrence) => occurrence.slotKey).lastIndexOf(schedState.lastFiredSlot ?? '')
      const unfired = due.slice(handled + 1)
      if (unfired.length === 0) continue

      const latest = unfired[unfired.length - 1]!
      const lagMs = nowMs - latest.atMs

      const hold = (reason: string): void => {
        waiting.set(schedule.id, {
          scheduledFor: latest.iso,
          since: this.waiting.get(schedule.id)?.since ?? nowIso,
          reason,
        })
      }

      if (lagMs <= TimedSessionsManager.onTimeGraceMsConst) {
        const outcome = await this.launchDue(schedule, 'schedule', latest.iso, latest.slotKey)
        if ('held' in outcome) hold(outcome.held)
      } else if (schedule.policies.onMissed.mode === 'skip') {
        await this.recordOutcome(schedule, {
          runId: randomUUID(),
          scheduleId: schedule.id,
          scheduleName: schedule.name,
          trigger: 'schedule',
          scheduledFor: latest.iso,
          at: nowIso,
          status: 'skipped',
          reason: this.waiting.has(schedule.id)
            ? 'Missed while the Host could not be reached (policy: skip)'
            : 'Missed while offline (policy: skip)',
        }, latest.slotKey)
      } else if (schedule.policies.onMissed.mode === 'catch-up') {
        const maxWindowMs = schedule.policies.onMissed.maxWindowMinutes * 60_000
        if (lagMs <= maxWindowMs) {
          const outcome = await this.launchDue(schedule, 'catch-up', latest.iso, latest.slotKey)
          if ('held' in outcome) hold(outcome.held)
          else if (outcome.run.status === 'started') catchUpRuns.push(outcome.run)
        } else {
          await this.recordOutcome(schedule, {
            runId: randomUUID(),
            scheduleId: schedule.id,
            scheduleName: schedule.name,
            trigger: 'catch-up',
            scheduledFor: latest.iso,
            at: nowIso,
            status: 'skipped',
            reason: `Missed outside ${schedule.policies.onMissed.maxWindowMinutes}m catch-up window`,
          }, latest.slotKey)
        }
      } else {
        throw new Error(`Unknown missed policy: ${JSON.stringify(schedule.policies.onMissed satisfies never)}`)
      }
    }

    if (catchUpRuns.length > 0) {
      this.lastCatchUpNotice = { at: nowIso, runs: catchUpRuns }
      this.notifyChanged()
    }

    this.showWaiting(waiting)
    // Holding the mark keeps the waiting slots due, across a restart of Jamat too. The missed policy
    // still ends the wait: a slot past its catch-up window is recorded as skipped above.
    if (waiting.size > 0) return
    await this.deps.store.updateState((draft) => { draft.lastEvaluatedAt = nowIso })
  }

  private showWaiting(next: ReadonlyMap<string, TimedSessionWaiting>): void {
    const changed = JSON.stringify([...this.waiting]) !== JSON.stringify([...next])
    for (const [scheduleId, entry] of next)
      if (!this.waiting.has(scheduleId))
        this.deps.report(`Timed session ${scheduleId} waits to launch and is retried: ${entry.reason}`)
    this.waiting = next
    if (changed) this.notifyChanged()
  }

  /**
   * A due slot is spent only by a launch the Host could judge. Right after a computer starts the
   * scheduler runs seconds before the Host listens, and the session list before the first reconcile
   * still names yesterday's sessions live, which the overlap policy would read as a reason to skip.
   */
  private async launchDue(
    schedule: TimedSessionSchedule,
    trigger: 'schedule' | 'catch-up',
    scheduledFor: string,
    slotKey: string,
  ): Promise<{ run: TimedSessionRunRecord } | { held: string }> {
    const problem = this.hostProblem()
    if (problem !== null) return { held: problem }
    const run = await this.executeSchedule(schedule, trigger, scheduledFor, slotKey)
    return 'held' in run ? run : { run }
  }

  private hostProblem(): string | null {
    const { host, reconciled } = this.deps.sessions.snapshot()
    switch (host.presence) {
      case 'running': return reconciled ? null : 'The Host has not listed its sessions yet'
      case 'starting': return 'The Host is starting'
      case 'unreachable': return host.lastStartError ?? 'The Host cannot be reached'
      default: throw new Error(`Unknown Host presence: ${JSON.stringify(host.presence satisfies never)}`)
    }
  }

  private executeSchedule(
    schedule: TimedSessionSchedule, trigger: 'manual', scheduledFor: null, slotKey: null,
  ): Promise<TimedSessionRunRecord>
  private executeSchedule(
    schedule: TimedSessionSchedule, trigger: 'schedule' | 'catch-up', scheduledFor: string, slotKey: string,
  ): Promise<TimedSessionRunRecord | { held: string }>
  private async executeSchedule(
    schedule: TimedSessionSchedule,
    trigger: TimedRunTrigger,
    scheduledFor: string | null,
    slotKey: string | null,
  ): Promise<TimedSessionRunRecord | { held: string }> {
    const runId = randomUUID()
    const nowMs = this.now()
    const nowIso = new Date(nowMs).toISOString()

    // Overlap guard applies to scheduled and catch-up triggers; manual Run now always proceeds.
    if (trigger !== 'manual') {
      const onOverlap = schedule.policies.onOverlap
      if (onOverlap === 'allow') {
        // Parallel sessions are permitted.
      } else if (onOverlap === 'skip') {
        const active = this.activeSessionsOf(schedule.id)
        if (active.length > 0) {
          const blocker = active[0]!
          const record: TimedSessionRunRecord = {
            runId,
            scheduleId: schedule.id,
            scheduleName: schedule.name,
            trigger,
            scheduledFor,
            at: nowIso,
            status: 'skipped',
            sessionId: blocker.sessionId,
            sessionTitle: blocker.tabTitle,
            reason: `session ${blocker.tabTitle} still active`,
          }
          await this.recordOutcome(schedule, record, slotKey)
          return record
        }
      } else if (onOverlap === 'replace-completed') {
        const active = this.activeSessionsOf(schedule.id)
        if (active.length > 0) {
          const blocker = active.find((session) => session.automationState !== 'completed')
          if (blocker !== undefined) {
            const stateLabel = blocker.automationState ?? 'no bot state'
            const record: TimedSessionRunRecord = {
              runId,
              scheduleId: schedule.id,
              scheduleName: schedule.name,
              trigger,
              scheduledFor,
              at: nowIso,
              status: 'skipped',
              sessionId: blocker.sessionId,
              sessionTitle: blocker.tabTitle,
              reason: `session ${blocker.tabTitle} still active (${stateLabel})`,
            }
            await this.recordOutcome(schedule, record, slotKey)
            return record
          }
          for (const completed of active) {
            let closed: SessionsOpResult
            try { closed = await this.deps.sessions.closeSession(completed.sessionId) }
            catch (error) { closed = { ok: false, code: 'host-unreachable', detail: ErrorText.of(error) } }
            if (!closed.ok) {
              const record: TimedSessionRunRecord = {
                runId,
                scheduleId: schedule.id,
                scheduleName: schedule.name,
                trigger,
                scheduledFor,
                at: nowIso,
                status: 'skipped',
                sessionId: completed.sessionId,
                sessionTitle: completed.tabTitle,
                reason: `could not close completed session ${completed.tabTitle}: ${closed.detail}`,
              }
              await this.recordOutcome(schedule, record, slotKey)
              return record
            }
          }
        }
      } else {
        throw new Error(`Unknown overlap policy: ${JSON.stringify(onOverlap satisfies never)}`)
      }
    }

    // Re-check model/effort against current catalog at launch time.
    const agentProblem = this.agentCatalogProblem(schedule.launch.agentId, schedule.launch.model, schedule.launch.effort)
    if (agentProblem !== null) {
      const record: TimedSessionRunRecord = {
        runId,
        scheduleId: schedule.id,
        scheduleName: schedule.name,
        trigger,
        scheduledFor,
        at: nowIso,
        status: 'failed',
        reason: agentProblem,
      }
      await this.recordOutcome(schedule, record, slotKey)
      return record
    }

    // Resolve account (including AccountBroker auto selection for Claude).
    let accountId: string | undefined
    const account = schedule.launch.account
    if (account === undefined || account.mode === 'default')
      accountId = undefined
    else if (account.mode === 'pinned')
      accountId = account.accountId
    else if (account.mode === 'auto') {
      if (this.deps.pickAccount !== undefined) {
        try { accountId = await this.deps.pickAccount() }
        catch { accountId = 'main' }
      }
    } else
      throw new Error(`Unknown account mode: ${JSON.stringify(account satisfies never)}`)

    const tokens = TimedScheduleEvaluator.templateTokensOf(nowMs, schedule.timezone)
    const projectLabel = schedule.target.mode === 'project'
      ? basename(schedule.target.projectPath)
      : basename(schedule.target.path)
    const substitute = (template: string): string => template
      .replaceAll('{date}', tokens.date)
      .replaceAll('{time}', tokens.time)
      .replaceAll('{weekday}', tokens.weekday)
      .replaceAll('{project}', projectLabel)

    const title = substitute(schedule.launch.titleTemplate ?? `${schedule.name} {date}`)
    const prompt = TimedSessionsManager.launchedPromptOf(substitute(schedule.launch.prompt), schedule.policies.autoClose)

    const spec: SessionCreateSpec = {
      kind: 'agent',
      directory: schedule.target.mode === 'project'
        ? {
            mode: 'project',
            categoryId: schedule.target.categoryId,
            projectPath: schedule.target.projectPath,
            ...(schedule.target.cwd === undefined ? {} : { cwd: schedule.target.cwd }),
          }
        : { mode: 'adHoc', path: schedule.target.path },
      agent: {
        agentId: schedule.launch.agentId,
        mode: 'new',
        initialPrompt: prompt,
        ...(schedule.launch.model === undefined ? {} : { model: schedule.launch.model }),
        ...(schedule.launch.effort === undefined ? {} : { effort: schedule.launch.effort }),
        ...(accountId === undefined ? {} : { accountId }),
      },
      title,
      ...(schedule.launch.color === undefined ? {} : { color: schedule.launch.color }),
      ...(schedule.launch.automationState === 'working' ? { automationState: 'working' } : {}),
      timedSession: {
        scheduleId: schedule.id,
        runId,
        scheduleName: schedule.name,
      },
      ...(schedule.isolation.mode === 'wt'
        ? {
            worktree: {
              slug: `${Slug.of(schedule.isolation.slugPrefix) || 'timed'}-${tokens.date.slice(5)}-${runId.slice(0, 4)}`,
            },
            deferSetupAgreement: true as const,
          }
        : {}),
    }

    let created: { ok: true; value: Pick<SessionCreated, 'sessionId' | 'tabTitle'>; pending?: string } | { ok: false; detail: string }
    try {
      const answer = await this.deps.sessions.createSession(spec, { callerOperationId: `timed:${runId}` })
      if (answer.ok) created = answer
      else if (answer.recordedSessionId !== undefined && answer.code !== 'invalid-spec')
        // The session exists and the session manager replays its launch; another create would double it.
        created = {
          ok: true,
          value: { sessionId: answer.recordedSessionId, tabTitle: this.tabTitleOf(answer.recordedSessionId) ?? title },
          pending: answer.detail,
        }
      else if (answer.code === 'host-unreachable' && trigger !== 'manual')
        return { held: answer.detail }
      else created = { ok: false, detail: answer.detail }
    } catch (error) {
      created = { ok: false, detail: ErrorText.of(error) }
    }

    if (!created.ok) {
      const record: TimedSessionRunRecord = {
        runId,
        scheduleId: schedule.id,
        scheduleName: schedule.name,
        trigger,
        scheduledFor,
        at: nowIso,
        status: 'failed',
        reason: created.detail,
      }
      await this.recordOutcome(schedule, record, slotKey)
      return record
    }

    const groupId = schedule.launch.groupId ?? SessionGroups.scheduledConst
    if (groupId !== SessionGroups.noneConst && this.deps.assignGroup !== undefined) {
      try {
        const assigned = await this.deps.assignGroup(created.value.sessionId, groupId)
        if (!assigned.ok)
          this.deps.report(`Timed session ${schedule.id} could not assign group ${groupId}: ${assigned.detail}`)
      } catch (error) {
        this.deps.report(`Timed session ${schedule.id} group assignment failed: ${ErrorText.of(error)}`)
      }
    }

    if (schedule.launch.openTab && this.deps.openTab !== undefined) {
      try {
        await this.deps.openTab(created.value.sessionId, created.value.tabTitle)
      } catch (error) {
        this.deps.report(`Timed session ${schedule.id} could not open tab: ${ErrorText.of(error)}`)
      }
    }

    const record: TimedSessionRunRecord = {
      runId,
      scheduleId: schedule.id,
      scheduleName: schedule.name,
      trigger,
      scheduledFor,
      at: nowIso,
      status: 'started',
      sessionId: created.value.sessionId,
      sessionTitle: created.value.tabTitle,
      ...(created.pending === undefined ? {} : { reason: created.pending }),
    }
    await this.recordOutcome(schedule, record, slotKey)

    // Auto-disable one-shot schedule after a successful scheduled/catch-up fire.
    if (schedule.schedule.kind === 'once' && trigger !== 'manual') {
      const current = this.readConfig(true)
      const disabled: TimedSessionsConfig = {
        pausedAll: current.pausedAll,
        schedules: current.schedules.map((entry) =>
          entry.id === schedule.id ? { ...entry, enabled: false } : entry),
      }
      this.saveConfig(disabled)
      this.notifyChanged()
    }

    return record
  }

  private async recordOutcome(
    schedule: TimedSessionSchedule,
    record: TimedSessionRunRecord,
    slotKey: string | null,
  ): Promise<void> {
    await this.deps.store.appendRun(record)
    await this.deps.store.updateState((state) => {
      const prev = state.schedules[schedule.id] ?? { lastFiredSlot: null, lastRun: null }
      state.schedules[schedule.id] = {
        lastFiredSlot: slotKey ?? prev.lastFiredSlot,
        lastRun: record,
      }
    })
    this.notifyChanged()
  }

  private buildListView(): TimedSessionsListView {
    const config = this.readConfig()
    const sorted = [...config.schedules].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
    return {
      revision: this.revision,
      pausedAll: config.pausedAll,
      localTimezone: TimedScheduleEvaluator.localTimezone(),
      lastCatchUpNotice: this.lastCatchUpNotice === null ? null : structuredClone(this.lastCatchUpNotice),
      schedules: sorted.map((entry) => this.viewOf(entry, 3)),
    }
  }

  private viewOf(schedule: TimedSessionSchedule, upcomingCount: number): TimedSessionView {
    const preview = TimedScheduleEvaluator.preview(schedule.schedule, schedule.timezone, this.now(), upcomingCount)
    const state = this.deps.store.scheduleStateOf(schedule.id)
    const active = this.activeSessionsOf(schedule.id).map((session) => session.sessionId)
    return {
      schedule: structuredClone(schedule),
      summary: preview.summary,
      normalizedCron: preview.normalizedCron,
      resolvedTimezone: preview.resolvedTimezone,
      nextRunAt: schedule.enabled && preview.valid && preview.upcoming.length > 0 ? preview.upcoming[0]! : null,
      upcoming: preview.upcoming,
      lastRun: state.lastRun,
      waiting: schedule.enabled ? this.waiting.get(schedule.id) ?? null : null,
      activeSessionIds: active,
      scheduleError: preview.error,
    }
  }

  private tabTitleOf(sessionId: string): string | null {
    return this.deps.sessions.snapshot().sessions.find((session) => session.sessionId === sessionId)?.tabTitle ?? null
  }

  private activeSessionsOf(scheduleId: string) {
    return this.deps.sessions.snapshot().sessions.filter((session) =>
      session.timedSession?.scheduleId === scheduleId && (session.life === 'live' || session.life === 'starting'))
  }

  private resolveTarget(
    explicit: TimedSessionTarget | undefined,
    fromSessionId: string | undefined,
  ): TimedSessionsOpResult<TimedSessionTarget> {
    if (explicit !== undefined) return { ok: true, value: explicit }
    if (fromSessionId === undefined)
      return { ok: false, code: 'invalid-target', detail: 'Specify target or fromSessionId' }
    const session = this.deps.sessions.snapshot().sessions.find((entry) => entry.sessionId === fromSessionId)
    if (session === undefined)
      return { ok: false, code: 'invalid-target', detail: `Calling session ${JSON.stringify(fromSessionId)} was not found` }
    if (session.project.kind === 'project')
      return {
        ok: true,
        value: {
          mode: 'project',
          categoryId: session.project.categoryId,
          projectPath: session.project.projectPath,
        },
      }
    else if (session.project.kind === 'adHoc')
      return { ok: true, value: { mode: 'adHoc', path: session.project.path } }
    else
      return { ok: false, code: 'invalid-target', detail: `Session ${JSON.stringify(fromSessionId)} has no project directory` }
  }

  private resolveNewId(
    draft: TimedSessionDraft,
    existing: readonly TimedSessionSchedule[],
  ): TimedSessionsOpResult<string> {
    const taken = new Set(existing.map((entry) => entry.id))
    if (draft.id !== undefined) {
      const trimmed = draft.id.trim()
      if (!TimedSessionsSection.idPatternConst.test(trimmed))
        return { ok: false, code: 'invalid-schedule', detail: `Invalid schedule id ${JSON.stringify(trimmed)}` }
      if (taken.has(trimmed))
        return { ok: false, code: 'conflict', detail: `Schedule id ${JSON.stringify(trimmed)} already exists` }
      return { ok: true, value: trimmed }
    }
    const base = (Slug.of(draft.name) || 'timed-session').slice(0, 56)
    if (!taken.has(base)) return { ok: true, value: base }
    for (let suffix = 2; suffix < 10_000; suffix += 1) {
      const candidate = `${base}-${suffix}`
      if (!taken.has(candidate)) return { ok: true, value: candidate }
    }
    return { ok: true, value: `timed-${randomUUID().slice(0, 8)}` }
  }

  private normalizeLaunch(launch: TimedSessionSchedule['launch']): TimedSessionSchedule['launch'] {
    return {
      agentId: launch.agentId,
      ...(launch.model !== undefined && launch.model.trim() !== '' ? { model: launch.model.trim() } : {}),
      ...(launch.effort !== undefined && launch.effort.trim() !== '' ? { effort: launch.effort.trim() } : {}),
      ...(launch.account !== undefined ? { account: launch.account } : {}),
      prompt: launch.prompt,
      ...(launch.titleTemplate !== undefined && launch.titleTemplate.trim() !== '' ? { titleTemplate: launch.titleTemplate.trim() } : {}),
      ...(launch.color !== undefined ? { color: launch.color } : {}),
      ...(launch.groupId !== undefined && launch.groupId.trim() !== '' ? { groupId: launch.groupId.trim() } : {}),
      ...(launch.automationState !== undefined ? { automationState: launch.automationState } : {}),
      openTab: launch.openTab,
    }
  }

  private validateCandidate(schedule: TimedSessionSchedule): { ok: false; code: 'invalid-schedule' | 'invalid-agent'; detail: string } | null {
    const problem = TimedSessionsSection.validateSchedule(schedule)
    if (problem !== null) return { ok: false, code: 'invalid-schedule', detail: problem }
    const agentProblem = this.agentCatalogProblem(schedule.launch.agentId, schedule.launch.model, schedule.launch.effort)
    if (agentProblem !== null) return { ok: false, code: 'invalid-agent', detail: agentProblem }
    return null
  }

  private agentCatalogProblem(agentId: SessionAgentId, model?: string, effort?: string): string | null {
    if (this.deps.describeAgents === undefined) return null
    if (model === undefined && effort === undefined) return null
    const catalog = this.deps.describeAgents().agents.find((entry) => entry.agentId === agentId)
    if (catalog === undefined) return `Unknown agent ${JSON.stringify(agentId)}`
    if (model !== undefined) {
      const foundModel = catalog.models.find((entry) => entry.id === model)
      if (foundModel === undefined)
        return `Model ${JSON.stringify(model)} not offered by ${agentId} catalog`
      if (effort !== undefined && foundModel.efforts.length > 0 && !foundModel.efforts.includes(effort))
        return `Effort ${JSON.stringify(effort)} is not offered for ${agentId} model ${JSON.stringify(model)}`
      if (effort !== undefined && foundModel.efforts.length === 0)
        return `Model ${JSON.stringify(model)} does not accept an effort level`
    } else if (effort !== undefined) {
      const offered = new Set(catalog.models.flatMap((entry) => entry.efforts))
      if (!offered.has(effort))
        return `Effort ${JSON.stringify(effort)} is not offered by ${agentId} catalog`
    }
    return null
  }

  private readConfig(fresh = false): TimedSessionsConfig {
    return this.deps.configStore.readSection(TimedSessionsSection.spec, fresh ? { fresh: true } : undefined)
  }

  private saveConfig(config: TimedSessionsConfig): TimedSessionsOpResult {
    const result = this.deps.configStore.saveSection(TimedSessionsSection.spec, config)
    if (result.ok) return { ok: true, value: undefined }
    if (result.code === 'config-latched') return { ok: false, code: 'config-latched', detail: result.detail }
    else if (result.code === 'invalid-section') return { ok: false, code: 'invalid-schedule', detail: result.detail }
    else throw new Error(`Unexpected config save result: ${JSON.stringify(result)}`)
  }

  private async processPendingAutoCloses(config: TimedSessionsConfig, nowIso: string): Promise<void> {
    if (this.pendingAutoClose.size === 0) return
    const schedulesById = new Map(config.schedules.map((schedule) => [schedule.id, schedule]))
    for (const [sessionId, wish] of [...this.pendingAutoClose.entries()]) {
      if (this.stopped) break
      const session = this.deps.sessions.snapshot().sessions.find((entry) => entry.sessionId === sessionId)
      if (session === undefined || session.timedSession?.scheduleId !== wish.scheduleId) {
        this.pendingAutoClose.delete(sessionId)
        continue
      }
      const schedule = schedulesById.get(wish.scheduleId)
      if (schedule === undefined || schedule.policies.autoClose !== true) {
        this.pendingAutoClose.delete(sessionId)
        continue
      }
      if (session.automationState !== 'completed') {
        this.pendingAutoClose.delete(sessionId)
        continue
      }
      if (session.activity !== 'idle') continue

      // Drop the wish before awaiting close so a refused close is reported once and never retried forever.
      this.pendingAutoClose.delete(sessionId)
      const note = session.note
      let closed: SessionsOpResult
      try { closed = await this.deps.sessions.closeSession(sessionId) }
      catch (error) { closed = { ok: false, code: 'host-unreachable', detail: ErrorText.of(error) } }
      if (!closed.ok) {
        this.deps.report(`Timed session ${schedule.id} could not auto-close session ${session.tabTitle}: ${closed.detail}`)
        continue
      }
      await this.deps.store.appendRunAutoClose({
        runId: wish.runId,
        scheduleId: wish.scheduleId,
        at: nowIso,
        ...(note === undefined ? {} : { note }),
      })
      this.notifyChanged()
    }
  }

  private static launchedPromptOf(substitutedPrompt: string, autoClose: boolean | undefined): string {
    if (autoClose !== true) return substitutedPrompt
    const suffix = `\n\n${TimedSessionsManager.autoClosePromptConst}`
    const limit = TimedSessionsSection.maxPromptCharactersConst
    if (substitutedPrompt.length + suffix.length <= limit)
      return `${substitutedPrompt}${suffix}`
    const bodyLimit = Math.max(0, limit - suffix.length)
    return `${substitutedPrompt.slice(0, bodyLimit)}${suffix}`
  }

  private notifyChanged(): void {
    this.revision += 1
    this.deps.onChanged()
  }

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work, work)
    this.queue = next.then(() => undefined, () => undefined)
    return next
  }
}
