import { describe, expect, it } from "vitest"
import { AppCommands, type CommandDescriptor } from "../../../../shared/commands"
import type { SessionDocument } from "../../../../../lib-orchestrator/sessionDocuments/sessionDocumentsApi.types"
import { SessionToolbarModel } from "./sessionToolbarModel"

describe("app-client-ui/renderer/panels/terminal/toolbar/sessionToolbarModel", () =>
{
  const all = AppCommands.forSurface("contextMenu")
  const ids = (descriptors: readonly CommandDescriptor[]): string[] => descriptors.map((descriptor) => descriptor.id)

  it("sorts the tab menu's session commands into Manage, Show and Open in, leaving own buttons and Commit out", () =>
  {
    const menus = SessionToolbarModel.menusOf(all)
    expect(menus.map((menu) => menu.label)).toEqual(["Manage", "Show", "Open in"])
    const of = (id: string): readonly CommandDescriptor[] => menus.find((menu) => menu.id === id)!.descriptors
    expect(ids(of("manage"))).toEqual(expect.arrayContaining(["session.details", "session.restart", "session.resume", "session.compact", "session.fork", "session.newBeside"]))
    expect(ids(of("manage"))).not.toEqual(expect.arrayContaining(["session.finish"]))
    expect(ids(of("manage"))).not.toContain("session.setColor")
    expect(ids(of("manage"))).not.toContain("tab.close")
    // Draft is a toolbar button of its own, so Show leaves it out.
    expect(ids(of("show"))).toEqual(["session.showTodos", "session.showProcesses"])
    expect(menus.flatMap((menu) => ids(menu.descriptors))).not.toEqual(expect.arrayContaining(["session.commitGit"]))
    expect(menus.flatMap((menu) => ids(menu.descriptors))).not.toContain("session.commitSvn")
    expect(ids(of("openIn"))).toEqual(["tab.openProjectFolder", "session.openInVsCode", "tab.copyProjectFolder", "session.copyReference"])
    // Flat menus: no submenu row, and the copy block keeps a separator of its own.
    expect(of("openIn").map((descriptor) => [descriptor.contextSubmenu, descriptor.contextMenuGroup])).toEqual([[undefined, 0], [undefined, 0], [undefined, 1], [undefined, 1]])
    // `New session` stays a submenu inside Manage.
    expect(of("manage").find((descriptor) => descriptor.id === "session.fork")?.contextSubmenu?.id).toBe("new")
  })

  it("drops a menu the session admits nothing of", () =>
  {
    const shell = all.filter((descriptor) => descriptor.contextSubmenu?.id !== "show")
    expect(SessionToolbarModel.menusOf(shell).map((menu) => menu.id)).toEqual(["manage", "openIn"])
  })

  it("reads the plan of a plan source and of a ticket work spec, with progress under the plan key", () =>
  {
    const sourcePath = "Q:/Apps/Jamat/.aidocs/plans/2026-12-09-002e-plan.md"
    const progress = new Map([["source:q:/apps/jamat/.aidocs/plans/2026-12-09-002e-plan.md", { closed: 1, total: 10 }]])
    expect(SessionToolbarModel.planOf({ source: { kind: "plan", path: sourcePath, label: "T2", caller: null } }, progress)).toEqual({
      ref: { key: "source:q:/apps/jamat/.aidocs/plans/2026-12-09-002e-plan.md", path: sourcePath, label: "2026-12-09-002e-plan", tracker: "", project: "", item: "T2" },
      label: "Plan T2", title: sourcePath, progress: { closed: 1, total: 10 },
    })
    const ticket = { tickets: [{ tracker: "svntea", project: "applications/Jamat", ticket: "42" }], stage: "implement" as const, group: "tickets:42",
      plan: { path: ".aidocs/plans/p.md", ticket: "" } }
    expect(SessionToolbarModel.planOf({ ticket }, new Map())).toMatchObject({ label: "Plan", progress: null,
      ref: { key: "svntea/applications/Jamat:.aidocs/plans/p.md", tracker: "svntea", project: "applications/Jamat", item: null } })
    expect(SessionToolbarModel.planOf({ ticket: { ...ticket, plan: null } }, new Map())).toBeNull()
    expect(SessionToolbarModel.planOf({ source: { kind: "task", path: sourcePath, label: null, caller: null } }, new Map())).toBeNull()
    expect(SessionToolbarModel.planOf(null, new Map())).toBeNull()
  })

  it("names the first ticket and counts the others", () =>
  {
    const ref = (ticket: string) => ({ tracker: "svntea", project: "applications/Jamat", ticket })
    expect(SessionToolbarModel.ticketOf({ ticket: { tickets: [ref("42")], stage: "plan-coop", group: "g", plan: null } }))
      .toEqual({ tickets: [ref("42")], label: "#42", title: "svntea: applications/Jamat#42", stage: "plan coop" })
    expect(SessionToolbarModel.ticketOf({ ticket: { tickets: [ref("42"), ref("43")], stage: "implement", group: "g", plan: null } })?.label).toBe("#42 +1")
    expect(SessionToolbarModel.ticketOf({})).toBeNull()
  })

  it("lays out the Documents menu: plan, workflow folders in order, other folders, then docs", () =>
  {
    const document = (label: string, area: "aidocs" | "docs", folder: string, completed = false): SessionDocument => ({
      path: `C:/p/${label}`, label, area, folder, completed, writtenAt: 1, referencedAt: null,
    })
    const plan = document(".aidocs/completed/plans/p.md", "aidocs", "plans", true)
    const menu = SessionToolbarModel.documentsOf({
      plan: { document: plan, source: "written" },
      written: [
        document("docs/architecture/a.md", "docs", "docs/architecture"),
        document(".aidocs/features/f.md", "aidocs", "features"),
        document(".aidocs/ideas/i.md", "aidocs", "ideas"),
        plan,
      ],
      referenced: [document(".aidocs/research/r.md", "aidocs", "research")],
    })
    expect(menu.plan).toEqual({ path: "C:/p/.aidocs/completed/plans/p.md", label: "Plan: p.md (completed)",
      title: ".aidocs/completed/plans/p.md\nThe plan this session wrote last" })
    expect(menu.folders.map((folder) => [folder.label, folder.documents.map((row) => row.label)])).toEqual([
      ["Plans", ["p.md (completed)"]],
      ["Ideas", ["i.md"]],
      [".aidocs/features", ["f.md"]],
      ["docs/architecture", ["a.md"]],
    ])
    expect(menu.referenced.map((row) => row.title)).toEqual([".aidocs/research/r.md"])
  })

  it("formats active and degraded waits across all 5 trigger kinds and returns null when empty", () =>
  {
    expect(SessionToolbarModel.waitsOf(null)).toBeNull()
    expect(SessionToolbarModel.waitsOf({})).toBeNull()
    expect(SessionToolbarModel.waitsOf({ waits: [] })).toBeNull()

    const now = 1_700_000_000_000
    const view = SessionToolbarModel.waitsOf({
      waits: [
        {
          id: "w1",
          sessionId: "s1",
          trigger: { kind: "ticket", url: "https://t/o/r/issues/2", ref: { tracker: "t1", project: "o/r", ticket: "2" }, displayRef: "o/r#2" },
          note: "re-run checks",
          createdAt: now,
          expiresAt: now + 100_000,
          status: "active",
        },
        {
          id: "w2",
          sessionId: "s1",
          trigger: { kind: "session", watchedSessionId: "abcdef12-3456-7890", onEnd: true, onStates: ["completed"] },
          createdAt: now,
          expiresAt: now + 100_000,
          status: "active",
        },
        {
          id: "w3",
          sessionId: "s1",
          trigger: { kind: "svn-rev", url: "http://svn.local/svn/apps/Jamat", afterRevision: 2770 },
          createdAt: now,
          expiresAt: now + 100_000,
          status: "degraded",
          lastError: "E170000: URL not found",
        },
        {
          id: "w4",
          sessionId: "s1",
          trigger: { kind: "plan", path: "Q:/proj/.aidocs/plans/p1.md", items: ["U1", "U2"] },
          createdAt: now,
          expiresAt: now + 100_000,
          status: "active",
        },
        {
          id: "w5",
          sessionId: "s1",
          trigger: { kind: "timer", mode: "every", nextAt: now + 15 * 60_000, intervalMs: 30 * 60_000, attempt: 3, maxAttempts: 30 },
          createdAt: now,
          expiresAt: now + 100_000,
          status: "active",
        },
      ],
    }, now)
    expect(view).not.toBeNull()
    expect(view!.count).toBe(5)
    expect(view!.degraded).toBe(true)
    expect(view!.items.map((item) => item.label)).toEqual([
      "Ticket: o/r#2",
      "Session: abcdef12 (end, completed)",
      "SVN: apps/Jamat (> r2770)",
      "Plan: p1.md (U1, U2)",
      "Timer: every 30m (3/30)",
    ])
    expect(view!.items[2]?.degraded).toBe(true)
    expect(view!.items[2]?.error).toBe("E170000: URL not found")
    expect(view!.items[4]?.isTimer).toBe(true)
    expect(view!.items[4]?.detail).toContain("next in 15m")
  })
})
