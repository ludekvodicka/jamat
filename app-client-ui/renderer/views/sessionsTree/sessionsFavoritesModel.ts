import type { ProjectBinding } from "../../../../lib-orchestrator/projectManager/projectManagerApi.types"
import type {
  SessionAgentId,
  SessionColorName,
  SessionFavoriteRecord,
  SessionHistoryOpenSpec,
  SessionInfo,
  SessionsSnapshot,
} from "../../../../lib-orchestrator/sessionManager/sessionManagerApi.types"
import {
  SessionTreeHierarchy,
  type SessionTreeCategory,
  type SessionTreeEntry,
} from "../../../../lib-orchestrator/sessionManager/sessionTreeHierarchy"
import { TerminalTargetCodec } from "../../../shared/terminalTarget"
import { type SessionGlyph, SessionNodeState } from "./sessionNodeState"

export interface FavoriteSessionItem {
  sessionId: string
  title: string
  tabTitle: string
  project: ProjectBinding
  category: SessionsSnapshot["categories"][number] | null
  agentId: SessionAgentId
  nativeSessionId: string | null
  color: SessionColorName | null
  running: boolean
  glyph: SessionGlyph | null
  marked: boolean
  accountLabel?: string
  endedAt: number | null
  lastActivity: number | null
  createdAt: number
  retiredWorktree: boolean
  searchText: string
}

export interface FavoriteTreeEntry extends SessionTreeEntry {
  item: FavoriteSessionItem
}

/** Pure composition, filtering, ordering and relative age formatting for the Favorites sheet. */
export class SessionsFavoritesModel
{
  static compose(
    favoriteIds: ReadonlySet<string>,
    snapshot: SessionsSnapshot | null,
    records: readonly SessionFavoriteRecord[],
    marks: ReadonlySet<string>,
  ): FavoriteSessionItem[]
  {
    const liveById = new Map<string, SessionInfo>()
    const waited = new Set<string>()
    for (const session of snapshot?.sessions ?? [])
    {
      liveById.set(session.sessionId, session)
      for (const parentId of SessionNodeState.waitedForBy(session)) waited.add(parentId)
    }
    const recordById = new Map<string, SessionFavoriteRecord>()
    for (const record of records)
      recordById.set(record.sessionId, record)
    const categories = snapshot?.categories ?? []
    const items: FavoriteSessionItem[] = []
    for (const sessionId of favoriteIds)
    {
      const live = liveById.get(sessionId)
      const record = recordById.get(sessionId)
      if (live !== undefined && live.kind === "agent" && live.script === undefined && live.agent !== undefined)
      {
        const running = live.life === "live" || live.life === "starting"
        const targetKey = TerminalTargetCodec.key({ kind: "local", sessionId })
        const marked = marks.has(targetKey)
        const project = live.project
        const category = project.kind === "project"
          ? categories.find((entry) => entry.id === project.categoryId) ?? record?.category ?? null
          : null
        items.push({
          sessionId,
          title: live.title,
          tabTitle: live.tabTitle,
          project: live.project,
          category,
          agentId: live.agent.agentId,
          nativeSessionId: live.agent.nativeSessionId ?? record?.nativeSessionId ?? null,
          color: live.color ?? null,
          running,
          glyph: running
            ? SessionNodeState.glyphOf(
                live.life,
                live.kind,
                live.activity,
                live.activityDetail,
                live.compacting,
                live.shellsRunning,
                undefined,
                waited.has(sessionId),
              )
            : null,
          marked,
          accountLabel: live.agent.accountLabel,
          endedAt: running ? null : (live.endedAt ?? record?.endedAt ?? null),
          lastActivity: record?.lastActivity ?? null,
          createdAt: record?.createdAt ?? 0,
          retiredWorktree: live.retiredWorktree !== undefined || record?.retiredWorktree === true,
          searchText: SessionsFavoritesModel.searchTextOf(category?.label ?? null, live.project, live.title, live.agent.agentId),
        })
      }
      else if (record !== undefined)
      {
        items.push({
          sessionId: record.sessionId,
          title: record.title,
          tabTitle: record.tabTitle,
          project: record.project,
          category: record.category,
          agentId: record.agentId,
          nativeSessionId: record.nativeSessionId,
          color: record.color,
          running: false,
          glyph: null,
          marked: false,
          endedAt: record.endedAt,
          lastActivity: record.lastActivity,
          createdAt: record.createdAt,
          retiredWorktree: record.retiredWorktree,
          searchText: SessionsFavoritesModel.searchTextOf(record.category?.label ?? null, record.project, record.title, record.agentId),
        })
      }
    }
    return items
  }

  static filter(items: readonly FavoriteSessionItem[], query: string): FavoriteSessionItem[]
  {
    const words = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean)
    if (words.length === 0) return [...items]
    return items.filter((item) => words.every((word) => item.searchText.includes(word)))
  }

  static tree(
    items: readonly FavoriteSessionItem[],
    categories: SessionsSnapshot["categories"],
  ): readonly SessionTreeCategory<FavoriteTreeEntry>[]
  {
    const entries: FavoriteTreeEntry[] = items.map((item) => ({
      item,
      info: {
        sessionId: item.sessionId,
        title: item.title,
        project: item.project,
      },
    }))
    const built = SessionTreeHierarchy.categories(entries, categories)
    return built.map((category) => ({
      ...category,
      projects: category.projects.map((project) => ({
        ...project,
        entries: [...SessionTreeHierarchy.sorted(project.entries)],
      })),
      sessions: [...SessionTreeHierarchy.sorted(category.sessions)],
    }))
  }

  static flatOrder(
    categories: readonly SessionTreeCategory<FavoriteTreeEntry>[],
    collapsed: ReadonlySet<string>,
  ): FavoriteSessionItem[]
  {
    const ordered: FavoriteSessionItem[] = []
    for (const category of categories)
    {
      if (category.projects.length === 1 && category.sessions.length === 0)
      {
        const only = category.projects[0]
        if (!collapsed.has(only.id))
          for (const entry of only.entries) ordered.push(entry.item)
        continue
      }
      if (collapsed.has(category.id)) continue
      for (const project of category.projects)
      {
        if (collapsed.has(project.id)) continue
        for (const entry of project.entries) ordered.push(entry.item)
      }
      for (const entry of category.sessions) ordered.push(entry.item)
    }
    return ordered
  }

  static ageLabel(endedAt: number | null, lastActivity: number | null, createdAt: number, now = Date.now()): string
  {
    const instant = endedAt ?? lastActivity ?? createdAt
    const diff = Math.max(0, now - instant)
    const minutes = Math.floor(diff / 60_000)
    if (minutes < 60) return minutes <= 1 ? "<1m" : `${minutes}m`
    const hours = Math.floor(minutes / 60)
    if (hours < 24) return `${hours}h`
    const days = Math.floor(hours / 24)
    if (days < 14) return `${days}d`
    const weeks = Math.floor(days / 7)
    if (weeks < 9) return `${weeks}w`
    const months = Math.max(2, Math.floor(days / 30))
    return `${months}mo`
  }

  static openSpecOf(item: FavoriteSessionItem, action: "rerun" | "fork"): SessionHistoryOpenSpec | null
  {
    if (item.project.kind !== "project" || item.nativeSessionId === null) return null
    return {
      directory: { mode: "project", categoryId: item.project.categoryId, projectPath: item.project.projectPath },
      agentId: item.agentId,
      nativeSessionId: item.nativeSessionId,
      providerName: item.title,
      providerActive: false,
      action,
    }
  }

  private static searchTextOf(
    categoryLabel: string | null,
    project: ProjectBinding,
    title: string,
    agentId: SessionAgentId,
  ): string
  {
    const rootLabel = categoryLabel ?? (project.kind === "adHoc" ? "AD-HOC" : project.kind === "none" ? "NO PROJECT" : "")
    return [rootLabel, SessionTreeHierarchy.projectTextOf(project), title, agentId].join(" ").toLocaleLowerCase()
  }
}
