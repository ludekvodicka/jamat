import type { CategoryInfo, ProjectEntry } from "../../../../../lib-orchestrator/projectManager/projectManagerApi.types"
import type { SessionErasure, SessionHistoryOpenSpec } from "../../../../../lib-orchestrator/sessionManager/sessionManagerApi.types"
import type { TerminalTarget } from "../../../../shared/terminalTarget"
import { ErrorText } from "../../../../shared/errorText"
import { AppClientUiReport } from "../../../../shared/appClientUiReport"
import { SessionsGroupsState } from "../../../../shared/sessionsGroupsState"
import type { PanelOpenOutcome } from "../../../shell/appShell.types"
import { SessionTabOpener } from "../../../shell/sessionTabOpener"
import { HistoricSessionsModel, type HistoricSessionRow } from "./historicSessionsModel"
import { AppControl } from "../../../ipc/appControl"

export class HistoricSessionsEffects
{
  private started: { sessionId: string; tabTitle: string } | null = null

  hasStarted(): boolean { return this.started !== null }

  static async load(
    source: typeof HistoricSessionsModel.sourcesConst[number],
    lastUsedSince: number | null,
    active: () => boolean,
    report: (detail: string) => void,
    progress: (completed: number, total: number) => void,
  ): Promise<HistoricSessionRow[]>
  {
    if (source === "AppJamat")
    {
      const answer = await AppControl.value("historicSessions.appJamat", { lastUsedSince: lastUsedSince })
      if (!active()) return []
      if (!answer.ok) throw new Error(answer.error)
      return HistoricSessionsModel.sorted(answer.value.flatMap((group) => HistoricSessionsModel.rows(group.root, group.project, group.sessions)))
    }
    else if (source === "All") return this.loadAll(lastUsedSince, active, report, progress)
    else if (source === "Favorites")
    {
      const saved = await window.appClient.state.loadSessionFavorites()
      if (!active()) return []
      if (!saved.ok) throw new Error(saved.error)
      const sessionIds = saved.value
        .map((key) => SessionsGroupsState.sessionIdOf(key))
        .filter((id): id is string => id !== null)
      if (sessionIds.length === 0) return []
      const answer = await AppControl.value("historicSessions.favorites", { sessionIds })
      if (!active()) return []
      if (!answer.ok) throw new Error(answer.error)
      return HistoricSessionsModel.sorted(HistoricSessionsModel.fromFavorites(answer.value))
    }
    else throw new Error(`Unknown history source: ${String(source)}`)
  }

  private static async loadAll(
    lastUsedSince: number | null,
    active: () => boolean,
    report: (detail: string) => void,
    progress: (completed: number, total: number) => void,
  ): Promise<HistoricSessionRow[]>
  {
    const categories = await AppControl.value("projects.categories", {})
    if (!active()) return []
    if (!categories.ok) throw new Error(categories.error)
    const jobs: { root: CategoryInfo; project: ProjectEntry }[] = []
    const seen = new Set<string>()
    for (const root of categories.value)
    {
      if (!active()) return []
      if (!root.available)
      {
        report(`${root.label}: root is unavailable (${root.path}).`)
        continue
      }
      const listed = await AppControl.projects("projects.listing", { categoryId: root.id, sort: "alpha" })
      if (!active()) return []
      if (!listed.ok) { report(`${root.label}: ${listed.error}`); continue }
      if (!listed.value.ok) { report(`${root.label}: ${listed.value.detail}`); continue }
      if (!listed.value.value.available) report(`${root.label}: root is unavailable.`)
      if (listed.value.value.truncated) report(`${root.label}: project listing is incomplete.`)
      for (const project of listed.value.value.projects)
      {
        if (seen.has(project.path)) continue
        seen.add(project.path)
        jobs.push({ root, project })
      }
    }
    let next = 0
    let completed = 0
    const rows: HistoricSessionRow[] = []
    progress(completed, jobs.length)
    await Promise.all(Array.from({ length: 3 }, async () =>
    {
      while (active())
      {
        const job = jobs[next++]
        if (!job) return
        try
        {
          const answer = await AppControl.projects("historicSessions.project", { categoryId: job.root.id, projectName: job.project.name, lastUsedSince: lastUsedSince })
          if (!active()) return
          if (!answer.ok) report(`${job.project.name}: ${answer.error}`)
          else if (!answer.value.ok) report(`${job.project.name}: ${answer.value.detail}`)
          else rows.push(...HistoricSessionsModel.rows(job.root, job.project, answer.value.value))
        }
        catch (error)
        {
          if (active()) report(`${job.project.name}: ${ErrorText.of(error)}`)
        }
        finally
        {
          if (active()) progress(++completed, jobs.length)
        }
      }
    }))
    return active() ? HistoricSessionsModel.sorted(rows) : []
  }

  /** Erases the row's conversation from this computer; throws the refusal. */
  static async prune(row: HistoricSessionRow): Promise<SessionErasure>
  {
    const answer = await AppControl.value("historicSessions.prune", {
      agentId: row.agentId, nativeSessionId: row.nativeSessionId, projectPath: row.project.path, createdAt: row.createdAt,
    })
    if (!answer.ok) throw new Error(answer.error)
    return answer.value
  }

  async open(
    spec: SessionHistoryOpenSpec,
    openTerminal: (target: TerminalTarget, title: string) => Promise<PanelOpenOutcome>,
  ): Promise<void>
  {
    if (this.started === null)
    {
      const answer = await AppControl.sessions("sessions.openHistory", { spec: spec })
      if (!answer.ok) throw new Error(answer.error)
      if (!answer.value.ok) throw new Error(answer.value.detail)
      this.started = answer.value.value
    }
    const { sessionId, tabTitle } = this.started
    const published = await window.appClient.tabs.publishTerminalRestarted(sessionId)
    if (!published.ok) AppClientUiReport.error(`terminal restart not published: ${published.error}`)
    const failure = await SessionTabOpener.open(
      (id, title) => openTerminal({ kind: "local", sessionId: id }, title),
      sessionId, tabTitle,
    )
    if (failure !== null) throw new Error(failure)
  }

  async openRow(
    row: HistoricSessionRow,
    action: NonNullable<SessionHistoryOpenSpec["action"]>,
    openTerminal: (target: TerminalTarget, title: string) => Promise<PanelOpenOutcome>,
  ): Promise<void>
  {
    if ((row.directoryKind === undefined || row.directoryKind === "project") && row.nativeSessionId.length > 0)
      return this.open(HistoricSessionsModel.spec(row, action), openTerminal)
    if (row.sessionId === undefined)
      throw new Error("This favorite session cannot be reopened: its session id is missing.")
    if (this.started === null)
    {
      if (action === "rerun")
      {
        const answer = await AppControl.sessionsDone("sessions.reopen", { session: AppControl.sessionOf(row.sessionId) })
        if (!answer.ok) throw new Error(answer.error)
        if (!answer.value.ok) throw new Error(answer.value.detail)
        this.started = { sessionId: row.sessionId, tabTitle: row.tabTitle ?? row.label }
      }
      else if (action === "fork")
      {
        const answer = await AppControl.sessions("sessions.fork", { session: AppControl.sessionOf(row.sessionId) })
        if (!answer.ok) throw new Error(answer.error)
        if (!answer.value.ok) throw new Error(answer.value.detail)
        this.started = answer.value.value
      }
      else
        throw new Error(`Unknown history action: ${JSON.stringify(action satisfies never)}`)
    }
    const { sessionId, tabTitle } = this.started
    const published = await window.appClient.tabs.publishTerminalRestarted(sessionId)
    if (!published.ok) AppClientUiReport.error(`terminal restart not published: ${published.error}`)
    const failure = await SessionTabOpener.open(
      (id, title) => openTerminal({ kind: "local", sessionId: id }, title),
      sessionId, tabTitle,
    )
    if (failure !== null) throw new Error(failure)
  }
}
