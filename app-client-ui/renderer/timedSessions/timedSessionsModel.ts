import { SessionGroups } from "../../../lib-orchestrator/sessionManager/sessionGroups"
import type { SessionGroupDefinition } from "../../shared/sessionsGroupsState"
import { SessionsGroupsState } from "../../shared/sessionsGroupsState"
import type {
  SessionAgentId,
  SessionColorName,
} from "../../../lib-orchestrator/sessionManager/sessionManagerApi.types"
import type {
  TimedScheduleSpec,
  TimedScheduleWeekday,
  TimedSessionDraft,
  TimedSessionOverlapPolicy,
  TimedSessionSchedule,
  TimedSessionTarget,
  TimedSessionView,
} from "../../../lib-orchestrator/timedSessions/timedSessionsApi.types"

export interface TimedEditorState {
  mode: "create" | "edit"
  editingScheduleId: string | null
  name: string
  enabled: boolean
  targetMode: "project" | "adHoc"
  projectKey: string
  categoryId: string
  projectPath: string
  adHocPath: string
  isolationMode: "wc" | "wt"
  slugPrefix: string
  agentId: SessionAgentId
  model: string
  effort: string
  accountMode: "default" | "auto" | "pinned"
  accountId: string
  prompt: string
  titleTemplate: string
  color: SessionColorName | ""
  groupId: string
  openTab: boolean
  automationWorking: boolean
  scheduleKind: TimedScheduleSpec["kind"]
  hour: number
  minute: number
  weeklyDays: readonly TimedScheduleWeekday[]
  monthlyDay: number | "last"
  intervalValue: number
  intervalUnit: "minutes" | "hours"
  onceDateTime: string
  cronExpression: string
  timezone: string
  onOverlap: TimedSessionOverlapPolicy
  autoClose: boolean
  onMissedMode: "skip" | "catch-up"
  missedWindowMinutes: number
}

export class TimedSessionsModel
{
  static readonly colorsConst: readonly SessionColorName[] = [
    "red", "orange", "amber", "green", "teal", "cyan",
    "sky", "blue", "indigo", "violet", "magenta", "rose",
  ]
  static readonly weekdaysConst: readonly { day: TimedScheduleWeekday; label: string }[] = [
    { day: 1, label: "Mo" },
    { day: 2, label: "Tu" },
    { day: 3, label: "We" },
    { day: 4, label: "Th" },
    { day: 5, label: "Fr" },
    { day: 6, label: "Sa" },
    { day: 7, label: "Su" },
  ]
  static readonly missedWindowOptionsConst: readonly { minutes: number; label: string }[] = [
    { minutes: 60, label: "within 1 h" },
    { minutes: 240, label: "within 4 h" },
    { minutes: 720, label: "within 12 h" },
    { minutes: 1_440, label: "within 24 h" },
    { minutes: 2_880, label: "within 48 h" },
    { minutes: 10_080, label: "within 7 d" },
  ]
  static readonly commonTimezonesConst: readonly string[] = [
    "local",
    "UTC",
    "Europe/Prague",
    "Europe/London",
    "America/New_York",
    "America/Los_Angeles",
    "Asia/Tokyo",
  ]

  static projectKeyOf(categoryId: string, projectPath: string): string
  {
    return `${categoryId}::${projectPath}`
  }

  static targetDisplayOf(target: TimedSessionTarget): string
  {
    if (target.mode === "project")
    {
      const parts = target.projectPath.replaceAll("\\", "/").split("/").filter(Boolean)
      const tail = parts.slice(-2).join(" / ")
      return tail || target.projectPath
    }
    return target.path
  }

  static formatDateTime(iso: string | null | undefined): string
  {
    if (!iso) return "—"
    const parsed = new Date(iso)
    if (Number.isNaN(parsed.getTime())) return iso
    const year = parsed.getFullYear()
    const month = String(parsed.getMonth() + 1).padStart(2, "0")
    const day = String(parsed.getDate()).padStart(2, "0")
    const hour = String(parsed.getHours()).padStart(2, "0")
    const minute = String(parsed.getMinutes()).padStart(2, "0")
    const weekday = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][parsed.getDay()] ?? ""
    return `${weekday} ${year}-${month}-${day} ${hour}:${minute}`
  }

  static formatCompactTime(iso: string | null | undefined): string
  {
    if (!iso) return "—"
    const parsed = new Date(iso)
    if (Number.isNaN(parsed.getTime())) return iso
    const year = parsed.getFullYear()
    const month = String(parsed.getMonth() + 1).padStart(2, "0")
    const day = String(parsed.getDate()).padStart(2, "0")
    const hour = String(parsed.getHours()).padStart(2, "0")
    const minute = String(parsed.getMinutes()).padStart(2, "0")
    return `${year}-${month}-${day} ${hour}:${minute}`
  }

  static formatRelativeCountdown(iso: string, nowMs = Date.now()): string
  {
    const targetMs = Date.parse(iso)
    if (!Number.isFinite(targetMs)) return ""
    const diffMinutes = Math.max(0, Math.round((targetMs - nowMs) / 60_000))
    if (diffMinutes < 1) return "in <1m"
    if (diffMinutes < 60) return `in ${diffMinutes}m`
    const hours = Math.floor(diffMinutes / 60)
    const remMinutes = diffMinutes % 60
    if (hours < 24) return remMinutes > 0 ? `in ${hours}h ${remMinutes}m` : `in ${hours}h`
    const days = Math.floor(hours / 24)
    const remHours = hours % 24
    return remHours > 0 ? `in ${days}d ${remHours}h` : `in ${days}d`
  }

  static nextGlobalFire(views: readonly TimedSessionView[], pausedAll: boolean): { iso: string; name: string } | null
  {
    if (pausedAll) return null
    let best: { ms: number; iso: string; name: string } | null = null
    for (const view of views)
    {
      if (!view.schedule.enabled || view.nextRunAt === null) continue
      const ms = Date.parse(view.nextRunAt)
      if (!Number.isFinite(ms)) continue
      if (best === null || ms < best.ms)
        best = { ms, iso: view.nextRunAt, name: view.schedule.name }
    }
    return best === null ? null : { iso: best.iso, name: best.name }
  }

  static filterViews(
    views: readonly TimedSessionView[],
    query: string,
    projectFilter: string,
  ): readonly TimedSessionView[]
  {
    const needle = query.trim().toLowerCase()
    return views.filter((view) =>
    {
      if (projectFilter !== "" && TimedSessionsModel.projectFilterKeyOf(view.schedule.target) !== projectFilter)
        return false
      if (needle.length === 0) return true
      const haystack = [
        view.schedule.name,
        view.schedule.id,
        view.schedule.launch.agentId,
        view.schedule.launch.model ?? "",
        TimedSessionsModel.targetDisplayOf(view.schedule.target),
        view.summary,
      ].join(" ").toLowerCase()
      return haystack.includes(needle)
    })
  }

  static projectFilterKeyOf(target: TimedSessionTarget): string
  {
    return target.mode === "project"
      ? TimedSessionsModel.projectKeyOf(target.categoryId, target.projectPath)
      : `adHoc::${target.path}`
  }

  static emptyEditor(defaultProject?: { categoryId: string; projectPath: string }): TimedEditorState
  {
    const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1_000)
    tomorrow.setMinutes(0, 0, 0)
    return {
      mode: "create",
      editingScheduleId: null,
      name: "",
      enabled: true,
      targetMode: defaultProject ? "project" : "adHoc",
      projectKey: defaultProject ? TimedSessionsModel.projectKeyOf(defaultProject.categoryId, defaultProject.projectPath) : "",
      categoryId: defaultProject?.categoryId ?? "",
      projectPath: defaultProject?.projectPath ?? "",
      adHocPath: "",
      isolationMode: "wc",
      slugPrefix: "timed-task",
      agentId: "claude",
      model: "",
      effort: "",
      accountMode: "default",
      accountId: "",
      prompt: "",
      titleTemplate: "",
      color: "",
      groupId: SessionGroups.scheduledConst,
      openTab: false,
      automationWorking: true,
      scheduleKind: "weekly",
      hour: 7,
      minute: 30,
      weeklyDays: [1, 2, 3, 4, 5],
      monthlyDay: 1,
      intervalValue: 60,
      intervalUnit: "minutes",
      onceDateTime: TimedSessionsModel.toDateTimeLocal(tomorrow.toISOString()),
      cronExpression: "30 7 * * 1-5",
      timezone: "local",
      onOverlap: "skip",
      autoClose: false,
      onMissedMode: "catch-up",
      missedWindowMinutes: 720,
    }
  }

  static editorFromSchedule(schedule: TimedSessionSchedule, mode: "edit" | "clone"): TimedEditorState
  {
    const base = TimedSessionsModel.emptyEditor()
    const spec = schedule.schedule
    let hour = 7
    let minute = 30
    let weeklyDays: readonly TimedScheduleWeekday[] = [1, 2, 3, 4, 5]
    let monthlyDay: number | "last" = 1
    let intervalValue = 60
    let intervalUnit: "minutes" | "hours" = "minutes"
    let onceDateTime = base.onceDateTime
    let cronExpression = base.cronExpression

    if (spec.kind === "daily")
    {
      hour = spec.hour
      minute = spec.minute
    }
    else if (spec.kind === "weekly")
    {
      hour = spec.hour
      minute = spec.minute
      weeklyDays = [...spec.days]
    }
    else if (spec.kind === "monthly")
    {
      hour = spec.hour
      minute = spec.minute
      monthlyDay = spec.dayOfMonth
    }
    else if (spec.kind === "interval")
    {
      if (spec.everyMinutes >= 60 && spec.everyMinutes % 60 === 0)
      {
        intervalValue = spec.everyMinutes / 60
        intervalUnit = "hours"
      }
      else
      {
        intervalValue = spec.everyMinutes
        intervalUnit = "minutes"
      }
    }
    else if (spec.kind === "once")
      onceDateTime = TimedSessionsModel.toDateTimeLocal(spec.runAt)
    else if (spec.kind === "cron")
      cronExpression = spec.expression
    else
      throw new Error(`Unknown schedule kind: ${JSON.stringify(spec satisfies never)}`)

    const account = schedule.launch.account
    const accountMode = account === undefined ? "default" : account.mode
    const accountId = account?.mode === "pinned" ? account.accountId : ""

    return {
      mode: mode === "edit" ? "edit" : "create",
      editingScheduleId: mode === "edit" ? schedule.id : null,
      name: mode === "clone" ? `${schedule.name} (copy)` : schedule.name,
      enabled: mode === "clone" ? true : schedule.enabled,
      targetMode: schedule.target.mode,
      projectKey: schedule.target.mode === "project"
        ? TimedSessionsModel.projectKeyOf(schedule.target.categoryId, schedule.target.projectPath)
        : "",
      categoryId: schedule.target.mode === "project" ? schedule.target.categoryId : "",
      projectPath: schedule.target.mode === "project" ? schedule.target.projectPath : "",
      adHocPath: schedule.target.mode === "adHoc" ? schedule.target.path : "",
      isolationMode: schedule.isolation.mode,
      slugPrefix: schedule.isolation.mode === "wt" ? schedule.isolation.slugPrefix : "timed-task",
      agentId: schedule.launch.agentId,
      model: schedule.launch.model ?? "",
      effort: schedule.launch.effort ?? "",
      accountMode,
      accountId,
      prompt: schedule.launch.prompt,
      titleTemplate: schedule.launch.titleTemplate ?? "",
      color: schedule.launch.color ?? "",
      groupId: schedule.launch.groupId ?? SessionGroups.scheduledConst,
      openTab: schedule.launch.openTab,
      automationWorking: schedule.launch.automationState === "working",
      scheduleKind: spec.kind,
      hour,
      minute,
      weeklyDays,
      monthlyDay,
      intervalValue,
      intervalUnit,
      onceDateTime,
      cronExpression,
      timezone: schedule.timezone || "local",
      onOverlap: schedule.policies.onOverlap,
      autoClose: schedule.policies.autoClose === true,
      onMissedMode: schedule.policies.onMissed.mode,
      missedWindowMinutes: schedule.policies.onMissed.mode === "catch-up" ? schedule.policies.onMissed.maxWindowMinutes : 720,
    }
  }

  static scheduleSpecOf(editor: TimedEditorState): TimedScheduleSpec
  {
    if (editor.scheduleKind === "daily")
      return { kind: "daily", hour: editor.hour, minute: editor.minute }
    else if (editor.scheduleKind === "weekly")
      return { kind: "weekly", days: editor.weeklyDays, hour: editor.hour, minute: editor.minute }
    else if (editor.scheduleKind === "monthly")
      return { kind: "monthly", dayOfMonth: editor.monthlyDay, hour: editor.hour, minute: editor.minute }
    else if (editor.scheduleKind === "interval")
    {
      const multiplier = editor.intervalUnit === "hours" ? 60 : 1
      return { kind: "interval", everyMinutes: Math.max(1, Math.floor(editor.intervalValue) * multiplier) }
    }
    else if (editor.scheduleKind === "once")
    {
      const parsed = new Date(editor.onceDateTime)
      return { kind: "once", runAt: Number.isNaN(parsed.getTime()) ? editor.onceDateTime : parsed.toISOString() }
    }
    else if (editor.scheduleKind === "cron")
      return { kind: "cron", expression: editor.cronExpression.trim() }
    else
      throw new Error(`Unknown schedule kind: ${JSON.stringify(editor.scheduleKind satisfies never)}`)
  }

  static draftOf(editor: TimedEditorState): { ok: true; draft: TimedSessionDraft } | { ok: false; error: string }
  {
    const name = editor.name.trim()
    if (name.length === 0) return { ok: false, error: "Schedule name is required" }
    const prompt = editor.prompt.trim()
    if (prompt.length === 0) return { ok: false, error: "Initial prompt is required" }

    let target: TimedSessionTarget
    if (editor.targetMode === "project")
    {
      if (!editor.categoryId || !editor.projectPath)
        return { ok: false, error: "Select a project or switch to Ad-hoc folder" }
      target = { mode: "project", categoryId: editor.categoryId, projectPath: editor.projectPath }
    }
    else
    {
      const path = editor.adHocPath.trim()
      if (!path) return { ok: false, error: "Folder path is required for Ad-hoc target" }
      target = { mode: "adHoc", path }
    }

    const isolation = editor.isolationMode === "wc"
      ? { mode: "wc" as const }
      : { mode: "wt" as const, slugPrefix: editor.slugPrefix.trim() || "timed-task" }

    let account: TimedSessionDraft["launch"]["account"]
    if (editor.accountMode === "default") account = { mode: "default" }
    else if (editor.accountMode === "auto") account = { mode: "auto" }
    else if (editor.accountMode === "pinned")
    {
      if (!editor.accountId) return { ok: false, error: "Select an account for Pinned mode" }
      account = { mode: "pinned", accountId: editor.accountId }
    }
    else throw new Error(`Unknown account mode: ${JSON.stringify(editor.accountMode satisfies never)}`)

    const draft: TimedSessionDraft = {
      name,
      enabled: editor.enabled,
      schedule: TimedSessionsModel.scheduleSpecOf(editor),
      timezone: editor.timezone.trim() || "local",
      target,
      isolation,
      launch: {
        agentId: editor.agentId,
        ...(editor.model.trim() !== "" ? { model: editor.model.trim() } : {}),
        ...(editor.effort.trim() !== "" ? { effort: editor.effort.trim() } : {}),
        account,
        prompt,
        ...(editor.titleTemplate.trim() !== "" ? { titleTemplate: editor.titleTemplate.trim() } : {}),
        ...(editor.color !== "" ? { color: editor.color } : {}),
        groupId: editor.groupId,
        automationState: editor.automationWorking ? "working" : "none",
        openTab: editor.openTab,
      },
      policies: {
        onOverlap: editor.onOverlap,
        onMissed: editor.onMissedMode === "skip"
          ? { mode: "skip" }
          : { mode: "catch-up", maxWindowMinutes: editor.missedWindowMinutes },
        ...(editor.autoClose ? { autoClose: true } : {}),
      },
    }
    return { ok: true, draft }
  }

  /** None first, as in the Groups submenu of the tree. A stored group this computer lost stays visible. */
  static groupOptionsOf(
    groups: readonly SessionGroupDefinition[],
    selectedId: string,
  ): readonly { id: string; label: string }[]
  {
    const options = groups.map((group) => ({ id: group.id, label: SessionsGroupsState.labelOf(group) }))
    const none = options.filter((option) => option.id === SessionGroups.noneConst)
    const named = options.filter((option) => option.id !== SessionGroups.noneConst)
    const missing = options.some((option) => option.id === selectedId) ? [] : [{ id: selectedId, label: `${selectedId} (missing)` }]
    return [...none, ...named, ...missing]
  }

  static groupLabelOf(groups: readonly SessionGroupDefinition[], groupId: string | undefined): string
  {
    const id = groupId ?? SessionGroups.scheduledConst
    const found = groups.find((entry) => entry.id === id)
    return found === undefined ? id : SessionsGroupsState.labelOf(found)
  }

  static overlapLabelOf(policy: TimedSessionOverlapPolicy): string
  {
    if (policy === "skip") return "Skip"
    else if (policy === "allow") return "Allow"
    else if (policy === "replace-completed") return "Replace completed"
    else throw new Error(`Unknown overlap policy: ${JSON.stringify(policy satisfies never)}`)
  }

  static toDateTimeLocal(iso: string): string
  {
    const parsed = new Date(iso)
    if (Number.isNaN(parsed.getTime())) return ""
    const year = parsed.getFullYear()
    const month = String(parsed.getMonth() + 1).padStart(2, "0")
    const day = String(parsed.getDate()).padStart(2, "0")
    const hour = String(parsed.getHours()).padStart(2, "0")
    const minute = String(parsed.getMinutes()).padStart(2, "0")
    return `${year}-${month}-${day}T${hour}:${minute}`
  }

  static formatTimeInput(hour: number, minute: number): string
  {
    return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`
  }
}
