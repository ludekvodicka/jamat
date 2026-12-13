import { SessionTreeHierarchy, type SessionTreePlanRef } from "../../../../../lib-orchestrator/sessionManager/sessionTreeHierarchy"
import type { SessionInfo, SessionTicketStage } from "../../../../../lib-orchestrator/sessionManager/sessionManagerApi.types"
import type { SessionDocument, SessionDocumentPlanSource, SessionDocuments } from "../../../../../lib-orchestrator/sessionDocuments/sessionDocumentsApi.types"
import type { CommandDescriptor } from "../../../../shared/commands"

export type SessionToolbarMenuId = "manage" | "show" | "openIn"

/** One text menu of the toolbar: the catalog commands it holds, flattened to its own blocks. */
export interface SessionToolbarMenu {
  id: SessionToolbarMenuId
  label: string
  descriptors: readonly CommandDescriptor[]
}

/** What the plan button shows: the plan, the item this session works and the plan's progress, if known. */
export interface SessionToolbarPlan {
  ref: SessionTreePlanRef
  label: string
  title: string
  progress: { closed: number; total: number } | null
}

/** One row of the Documents menu: the file name, its path as the tooltip, and what opens it. */
export interface SessionToolbarDocument {
  path: string
  label: string
  title: string
}

/** The Documents menu as data: the current plan, the written documents by folder, then what was only read. */
export interface SessionToolbarDocuments {
  plan: SessionToolbarDocument | null
  folders: readonly { label: string; documents: readonly SessionToolbarDocument[] }[]
  referenced: readonly SessionToolbarDocument[]
}

export interface SessionToolbarTicket {
  tickets: readonly { tracker: string; project: string; ticket: string }[]
  label: string
  title: string
  stage: string
}

/**
 * The toolbar above a session's terminal, as data: which context it shows for the session and which
 * catalog commands go into which of its menus. The catalog stays the source of every item; the tab
 * menu's own filter decides what the session admits, and this only sorts the survivors.
 */
export class SessionToolbarModel
{
  private static readonly manageGroupsConst: ReadonlySet<number> = new Set([0, 1, 2])
  /** Commands the toolbar draws as their own buttons, or leaves to `⋯` only. */
  private static readonly ownButtonsConst: ReadonlySet<string> = new Set(["session.finish", "session.showActions", "session.setColor"])
  /** The `.aidocs` workflow folders, in the order a session makes them, with their menu labels. */
  private static readonly folderOrderConst: readonly (readonly [string, string])[] = [
    ["plans", "Plans"],
    ["research", "Research"],
    ["ideas", "Ideas"],
    ["mockups", "Mockups"],
    ["test-guides", "Test guides"],
    ["review-todos", "Review todos"],
    ["solutions", "Solutions"],
    ["todo", "Todo"],
    ["sessions", "Session summaries"],
  ]

  /**
   * The three text menus, in toolbar order, without the empty ones. `Manage` keeps the `New session`
   * submenu; the others are submenus of the tab menu and open flat here. `Open in` also takes the two
   * copy items of the tab menu's fourth block, after a separator. The `commit` submenu stays in `⋯`.
   */
  static menusOf(descriptors: readonly CommandDescriptor[]): readonly SessionToolbarMenu[]
  {
    const own = (descriptor: CommandDescriptor): boolean => SessionToolbarModel.ownButtonsConst.has(descriptor.id)
    const submenuOf = (descriptor: CommandDescriptor): string | null => descriptor.contextSubmenu?.id ?? null
    const flat = (descriptor: CommandDescriptor, group: number): CommandDescriptor =>
    {
      const { contextSubmenu: _submenu, ...rest } = descriptor
      return { ...rest, contextMenuGroup: group }
    }
    const menus: SessionToolbarMenu[] = [
      {
        id: "manage",
        label: "Manage",
        descriptors: descriptors.filter((descriptor) => !own(descriptor)
          && (submenuOf(descriptor) === null || submenuOf(descriptor) === "new")
          && (SessionToolbarModel.manageGroupsConst.has(descriptor.contextMenuGroup ?? 0)
            || descriptor.id === "session.toggleFavorite")),
      },
      {
        id: "show",
        label: "Show",
        descriptors: descriptors.filter((descriptor) => !own(descriptor) && submenuOf(descriptor) === "show")
          .map((descriptor) => flat(descriptor, descriptor.contextSubmenu?.group ?? 0)),
      },
      {
        id: "openIn",
        label: "Open in",
        descriptors: [
          ...descriptors.filter((descriptor) => submenuOf(descriptor) === "open").map((descriptor) => flat(descriptor, 0)),
          ...descriptors.filter((descriptor) => submenuOf(descriptor) === null && descriptor.contextMenuGroup === 5)
            .map((descriptor) => flat(descriptor, 1)),
        ],
      },
    ]
    return menus.filter((menu) => menu.descriptors.length > 0)
  }

  /** The plan of the session with its progress under the plan's key, or null when it works no plan. */
  static planOf(
    info: Pick<SessionInfo, "ticket" | "source"> | null,
    progress: ReadonlyMap<string, { closed: number; total: number }>,
  ): SessionToolbarPlan | null
  {
    const ref = info === null ? null : SessionTreeHierarchy.planOf(info)
    if (ref === null) return null
    return {
      ref,
      label: ref.item === null ? "Plan" : `Plan ${ref.item}`,
      title: ref.path,
      progress: progress.get(ref.key) ?? null,
    }
  }

  /** The tickets of a ticket session; the first one names the button, the others go into its menu. */
  static ticketOf(info: Pick<SessionInfo, "ticket"> | null): SessionToolbarTicket | null
  {
    const facet = info?.ticket
    const first = facet?.tickets[0]
    if (facet === undefined || first === undefined) return null
    const more = facet.tickets.length - 1
    return {
      tickets: facet.tickets,
      label: more > 0 ? `#${first.ticket} +${more}` : `#${first.ticket}`,
      title: facet.tickets.map((ticket) => `${ticket.tracker}: ${ticket.project}#${ticket.ticket}`).join("\n"),
      stage: SessionToolbarModel.stageTextOf(facet.stage),
    }
  }

  static stageTextOf(stage: SessionTicketStage): string
  {
    if (stage === "implement") return "implement"
    else if (stage === "plan") return "plan"
    else if (stage === "plan-coop") return "plan coop"
    else
      throw new Error(`Unknown ticket stage: ${JSON.stringify(stage satisfies never)}`)
  }

  /**
   * The Documents menu of a session's document list: the plan first, then one submenu per folder in
   * the order of `.aidocs` workflow folders, other `.aidocs` folders by name, then `docs` folders.
   */
  static documentsOf(documents: SessionDocuments): SessionToolbarDocuments
  {
    const rowOf = (document: SessionDocument): SessionToolbarDocument => ({
      path: document.path,
      label: `${document.label.split("/").at(-1) ?? document.label}${document.completed ? " (completed)" : ""}`,
      title: document.label,
    })
    const byFolder = new Map<string, SessionDocument[]>()
    for (const document of documents.written)
    {
      const key = `${document.area}:${document.folder}`
      byFolder.set(key, [...byFolder.get(key) ?? [], document])
    }
    const rank = (key: string): number =>
    {
      const at = SessionToolbarModel.folderOrderConst.findIndex(([folder]) => `aidocs:${folder}` === key)
      return at >= 0 ? at : key.startsWith("aidocs:") ? SessionToolbarModel.folderOrderConst.length : SessionToolbarModel.folderOrderConst.length + 1
    }
    const folders = [...byFolder.entries()]
      .sort(([left], [right]) => rank(left) - rank(right) || left.localeCompare(right))
      .map(([key, members]) => ({
        label: SessionToolbarModel.folderLabelOf(key),
        documents: members.map(rowOf),
      }))
    const plan = documents.plan
    return {
      plan: plan === null ? null : {
        ...rowOf(plan.document),
        label: `Plan: ${rowOf(plan.document).label}`,
        title: `${plan.document.label}\n${SessionToolbarModel.planSourceTextOf(plan.source)}`,
      },
      folders,
      referenced: documents.referenced.map(rowOf),
    }
  }

  static planSourceTextOf(source: SessionDocumentPlanSource): string
  {
    if (source === "session") return "The plan this session was started on"
    else if (source === "written") return "The plan this session wrote last"
    else if (source === "referenced") return "The plan this session read or was told about last"
    else
      throw new Error(`Unknown plan source: ${JSON.stringify(source satisfies never)}`)
  }

  private static folderLabelOf(key: string): string
  {
    const known = SessionToolbarModel.folderOrderConst.find(([folder]) => `aidocs:${folder}` === key)
    if (known !== undefined) return known[1]
    const folder = key.slice(key.indexOf(":") + 1)
    return key.startsWith("aidocs:") && folder !== ".aidocs" ? `.aidocs/${folder}` : folder
  }

  /** The Tickets and plans sources' counts by plan key; an answer that failed draws no count. */
  static progressOf(
    tickets: readonly { key: string; closed: number; total: number }[],
    plans: readonly { key: string; closed: number; total: number }[],
  ): ReadonlyMap<string, { closed: number; total: number }>
  {
    return new Map([...tickets, ...plans].map(({ key, closed, total }) => [key, { closed, total }]))
  }
}
