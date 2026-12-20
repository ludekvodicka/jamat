import { AppControl } from "../../ipc/appControl"
import {
  SessionsGroupsState,
  type SessionGroup,
  type SessionGroupAssignment,
  type SessionGroupDefinition,
} from "../../../shared/sessionsGroupsState"
import { CommitOpenStore } from "../../versioning/commitOpenStore"
import { UncommittedStore } from "../../versioning/uncommittedStore"
import type { SessionUncommittedEntry } from "../../../../lib-orchestrator/sessionUncommitted/sessionUncommitted.types"
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"

import type {
  SessionActivity,
  SessionInfo,
  SessionMainFinishOutcome,
  SessionsOpResult,
  SessionsSnapshot,
} from "../../../../lib-orchestrator/sessionManager/sessionManagerApi.types"
import type {
  RemoteConnectionsSnapshot,
} from "../../../../lib-orchestrator/remoteControl/remoteConnectionsApi.types"
import type { RemoteControlResponse } from "../../../../lib-orchestrator/remoteControl/remoteControlApi.types"
import type { AgentTaskInfo } from "../../../../lib-orchestrator/agentTasks/agentTasksApi.types"
import type { SessionTaskListing } from "../../../../lib-orchestrator/sessionTasks/sessionTasksApi.types"
import type { IpcResult, LoadSessionsViewResult } from "../../../shared/appClientUiIpc"
import type { SessionsTabsView } from "../../../shared/sessionsViewState"
import type { SavedSessionsFilter } from "../../../shared/sessionsFilterState"
import { type TerminalTarget, TerminalTargetCodec } from "../../../shared/terminalTarget"
import { CommandRegistry } from "../../commands/commandRegistry"
import { SnapshotStore, type SnapshotStorePorts } from "../../ipc/snapshotStore"
import { ControlBridgeFixture } from "../../ipc/fixtures/controlBridgeFixture"
import { SessionFinishRequests } from "../../sessions/sessionFinishRequests"
import { SessionDrag } from "../../sessions/sessionDrag"
import { SessionsMarksStore } from "../../sessions/sessionsMarksStore"
import { SessionTasksStore } from "../../sessions/sessionTasksStore"
import { ActiveTerminalStore } from "../../shell/activeTerminalStore"
import { SplitPrimaryActionRegistry } from "../../shell/splitPrimaryActionRegistry"
import { ContextMenuReading } from "../../widgets/fixtures/contextMenuReading"
import type { TabSessionFacts } from "../../widgets/tabs/tabContextMenu"
import { SessionsFixtures } from "../../sessions/fixtures/sessionsFixtures"
import { SessionAskView, sessionAsks } from "../../sessionActions/sessionAsks"
import { SessionNodeState } from "./sessionNodeState"
import { type SessionsNesting, SessionsTreeModel } from "./sessionsTreeModel"
import {
  type SessionsTreePorts,
  type SessionsTreeRemotePorts,
  SessionsTreeView,
} from "./sessionsTreeView"

describe("app-client-ui/renderer/views/sessionsTree/sessionsTreeView", () =>
{
  /** The defaults plus four sections of a person's own; the bot sections left the defaults. */
  const customSectionsConst: readonly SessionGroupDefinition[] = [...SessionsGroupsState.defaultsConst,
    { id: "review", title: "Review" }, { id: "parked", title: "Parked" }, { id: "shipped", title: "Shipped" }, { id: "later", title: "Later" }]

  it("keeps a pending account dialog and its later error when the Active filter removes the session", async () =>
  {
    const source = SessionsFixtures.mixed()
    const base = { ...sessionOf(source, "s-working"), openInWindowIds: [], worktree: undefined }
    const snapshot = { ...source, sessions: [base] }
    const { container, ports, control } = await mount(snapshot)
    control.on("accounts.list", { ok: true, value: [{ agentId: "claude", accountId: "b", label: "B",
      isMain: false, state: "active", identity: null, profileProblem: null }] })
    let finish!: () => void
    const pending = new Promise<void>(resolve => { finish = resolve })
    control.on("sessions.switchAccount", async () =>
    {
      await pending
      return { ok: false, error: { code: "operation-failed", detail: "replacement launch refused" } }
    })
    fireEvent.contextMenu(rowOf(container, base.sessionId))
    fireEvent.click(await screen.findByRole("menuitem", { name: "Continue on another account…" }))
    fireEvent.click(screen.getByRole("button", { name: "Continue" }))
    await act(() => { ports.push({ ...snapshot, revision: snapshot.revision + 1, sessions: [{ ...base, completed: true }] }); return Promise.resolve() })
    await waitFor(() => expect(container.querySelector(`[data-session="${base.sessionId}"]`)).toBeNull())
    expect(screen.getByRole("dialog", { name: "Continue on another account" })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Continue" })).toBeDisabled()
    await act(async () => { finish(); await pending })
    expect(await screen.findByRole("alert")).toHaveTextContent("replacement launch refused")
    expect(screen.getByRole("combobox", { name: "Account" })).toHaveValue("b")
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }))
    expect(screen.queryByRole("dialog")).toBeNull()
  })

  it("draws exhaustion only on the account marked by the session snapshot", async () =>
  {
    const source = SessionsFixtures.mixed()
    const base = sessionOf(source, "s-working")
    const { container } = await mount({ ...source, sessions: [
      { ...base, sessionId: "exhausted", agent: { agentId: "claude", accountId: "b", accountExhausted: true } },
      { ...base, sessionId: "available", agent: { agentId: "claude", accountId: "main" } },
    ] })
    expect(rowOf(container, "exhausted")).toHaveTextContent("Account exhausted")
    expect(rowOf(container, "available")).not.toHaveTextContent("Account exhausted")
  })

  it("shows the added account label and leaves main and legacy rows without an account badge", async () =>
  {
    const source = SessionsFixtures.mixed()
    const base = sessionOf(source, "s-working")
    const { container } = await mount({ ...source, sessions: [
      { ...base, sessionId: "second", agent: { agentId: "claude", accountId: "work", accountLabel: "Work subscription" } },
      { ...base, sessionId: "main", agent: { agentId: "claude", accountId: "main", accountLabel: "Main" } },
      { ...base, sessionId: "legacy", agent: { agentId: "claude" } },
    ] })
    expect(rowOf(container, "second").querySelector("[data-account-badge]")?.textContent).toBe("Work subscription")
    expect(rowOf(container, "main").querySelector("[data-account-badge]")).toBeNull()
    expect(rowOf(container, "legacy").querySelector("[data-account-badge]")).toBeNull()
    // A long name squeezes the pill out of the row, so the agent mark names the account as well.
    expect(rowOf(container, "second").querySelector(".jamat-sessions__agent")?.getAttribute("title")).toBe("claude · Work subscription")
    expect(rowOf(container, "main").querySelector(".jamat-sessions__agent")?.getAttribute("title")).toBe("claude")
  })

  it.each(["together", "states"] as const)("orders assigned groups and puts None first in the submenu in %s", async (view) =>
  {
    const source = SessionsFixtures.mixed()
    const base = sessionOf(source, "s-working")
    const seeded = customSectionsConst.map((section) => section.id)
    const snapshot = { ...source, sessions: seeded.map((key) => ({ ...base, sessionId: key, title: key })) }
    const groups: SessionGroupAssignment[] = seeded.filter((key) => key !== "none")
      .map((key) => ({ key: `session:${key}`, group: key }))
    const { container, ports } = await mount(snapshot, view, { revision: 1, outbound: [], inbound: [] }, [], [], groups, customSectionsConst)
    const sections = (): string[] => [...container.querySelectorAll(".jamat-sessions__stack > section")]
      .map((node) => node.getAttribute("aria-label")!)
    const titles = ["Tickets & Plans", "Scheduled sessions", "Pinned", "Priority", "Sessions", "Review", "Parked", "Shipped", "Later"]
    expect(sections()).toEqual(titles)
    for (const title of titles)
      expect(container.querySelector(`.jamat-sessions__stack > section[aria-label="${title}"]`)!.querySelector(`[data-session="${title === "Sessions" ? "none" : title === "Tickets & Plans" ? "tickets" : title === "Scheduled sessions" ? "scheduled-sessions" : title.toLowerCase()}"]`)).not.toBeNull()
    fireEvent.contextMenu(rowOf(container, "none"))
    expect(menuTitles().slice(0, 3)).toEqual(["Session Appearance", "Groups", "Session properties…"])
    fireEvent.click(screen.getByRole("menuitem", { name: "Groups" }))
    expect(screen.getAllByRole("menuitemcheckbox").map((item) => item.textContent?.replace("✓", "")))
      .toEqual(["None", "Tickets & Plans", "Scheduled sessions", "Pinned", "Priority", "Review", "Parked", "Shipped", "Later", "Hidden when remote"])
    expect(screen.getByRole("menuitemcheckbox", { name: "None" })).toHaveAttribute("aria-checked", "true")
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "Later" }))
    await waitFor(() => expect(screen.getByRole("region", { name: "Later" }).querySelector("[data-session=\"none\"]")).not.toBeNull())
    expect(ports.savedGroups).toContainEqual({ key: "session:none", group: "later" })
    fireEvent.contextMenu(rowOf(container, "priority"))
    chooseGroup("None")
    await waitFor(() => expect(sections())
      .toEqual(["Tickets & Plans", "Scheduled sessions", "Pinned", "Sessions", "Review", "Parked", "Shipped", "Later"]))
  })

  /*
   * D15 and D16 (applications/Jamat issue 129) in the window: ticket sessions fill the Tickets section
   * directly under category -> project, with or without a plan (the plan moved to the session toolbar),
   * and the stage chip and WC mark on the rows.
   */
  it("draws ticket sessions in Tickets directly under category -> project with no plan row", async () =>
  {
    const source = SessionsFixtures.mixed()
    const base = sessionOf(source, "s-working")
    const plan = { path: ".aidocs/plans/2026-12-07-002e-feat-ticket-sessions-plan.md", ticket: "" }
    const ticket = (sessionId: string, number: string, withPlan: boolean): SessionInfo => ({ ...base, sessionId, title: sessionId, worktree: undefined,
      ticket: { tickets: [{ tracker: "svntea", project: "applications/Jamat", ticket: number }], stage: "plan-coop", group: `tickets:${number}`, plan: withPlan ? plan : null } })
    const snapshot = { ...source, sessions: [ticket("T117", "117", true), ticket("T118", "118", true), ticket("T125", "125", false), { ...base, sessionId: "plain", title: "plain" }] }
    const { container } = await mount(snapshot)
    const tickets = (): Element => container.querySelector(".jamat-sessions__stack > section[aria-label=\"Tickets & Plans\"]")!

    await waitFor(() => expect(tickets()).not.toBeNull())
    expect(tickets().querySelector("[data-session=\"T117\"]")).not.toBeNull()
    expect(tickets().querySelector("[data-session=\"T125\"]")).not.toBeNull()
    expect(tickets().querySelector("[data-session=\"plain\"]")).toBeNull()
    const groupLabels = [...tickets().querySelectorAll(".jamat-sessions__group-row .jamat-sessions__label")].map((node) => node.textContent)
    expect(groupLabels).toEqual(["NodeJs", "AppJamatV3"])
    expect(tickets().querySelector("[data-ticket-stage=\"plan-coop\"]")!.textContent).toBe("plan coop")
    expect(tickets().querySelector("[data-ticket-copy]")!.textContent).toBe("WC")
  })

  /*
   * The sections are the person's own list, not a literal in this file. What is pinned here is that
   * ONE list decides both surfaces: an order they chose stacks the panel that way and orders the
   * named groups in the submenu beneath None, and a section they invented takes a session like any other.
   */
  it("stacks the panel in stored order and places None first in the submenu, invented sections included", async () =>
  {
    const source = SessionsFixtures.mixed()
    const base = sessionOf(source, "s-working")
    const snapshot = { ...source, sessions: [{ ...base, sessionId: "one", title: "one" }] }
    const { container, ports } = await mount(
      snapshot, "together", { revision: 1, outbound: [], inbound: [] }, [], [],
      [{ key: "session:one", group: "ship-it" }],
      [
        { id: "ship-it", title: "Ship it" },
        { id: "none", title: "Sessions" },
        { id: "pinned", title: "Kept" },
      ],
    )
    const sections = (): string[] => [...container.querySelectorAll(".jamat-sessions__stack > section")]
      .map((node) => node.getAttribute("aria-label")!)

    expect(sections()).toEqual(["Ship it", "Sessions"])
    expect(container.querySelector("section[aria-label=\"Ship it\"] [data-session=\"one\"]")).not.toBeNull()
    fireEvent.contextMenu(rowOf(container, "one"))
    fireEvent.click(screen.getByRole("menuitem", { name: "Groups" }))
    expect(screen.getAllByRole("menuitemcheckbox").map((item) => item.textContent?.replace("✓", "")))
      .toEqual(["None", "Ship it", "Kept", "Hidden when remote"])
    expect(screen.getByRole("menuitemcheckbox", { name: "Ship it" })).toHaveAttribute("aria-checked", "true")
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "Kept" }))
    await waitFor(() => expect(sections()).toEqual(["Sessions", "Kept"]))
    expect(ports.savedGroups).toContainEqual({ key: "session:one", group: "pinned" })
  })

  /*
   * A section somebody removed leaves keys naming it. The tree drops them as it reads, because the
   * two files are written apart: a session left filed under a section nothing draws would be
   * filtered out of every section, including the one it falls back to, and simply not appear.
   */
  it("draws a session whose section was removed under Sessions again", async () =>
  {
    const source = SessionsFixtures.mixed()
    const base = sessionOf(source, "s-working")
    const snapshot = { ...source, sessions: [{ ...base, sessionId: "one", title: "one" }] }
    const { container } = await mount(
      snapshot, "together", { revision: 1, outbound: [], inbound: [] }, [], [],
      [{ key: "session:one", group: "gone-yesterday" }],
      [{ id: "none", title: "Sessions" }, { id: "pinned", title: "Pinned" }],
    )

    expect([...container.querySelectorAll(".jamat-sessions__stack > section")]
      .map((node) => node.getAttribute("aria-label")!)).toEqual(["Sessions"])
    expect(container.querySelector("section[aria-label=\"Sessions\"] [data-session=\"one\"]")).not.toBeNull()
  })

  it("collapses and expands both assigned groups and Sessions, persists the state, and skips hidden task polling", async () =>
  {
    const source = SessionsFixtures.mixed()
    const base = sessionOf(source, "s-working")
    const snapshot = {
      ...source,
      sessions: [
        { ...base, sessionId: "main-s", title: "main-s" },
        { ...base, sessionId: "side-s", title: "side-s" },
        { ...base, sessionId: "later-s", title: "later-s" },
      ],
    }
    const { container, ports, taskCalls } = await mount(
      snapshot, "together", { revision: 1, outbound: [], inbound: [] }, [], [],
      [
        { key: "session:side-s", group: "sidequests" },
        { key: "session:later-s", group: "not-now" },
      ],
      [
        { id: "pinned", title: "Pinned" },
        { id: "none", title: "Sessions" },
        { id: "sidequests", title: "Sidequests" },
        { id: "not-now", title: "Not now" },
      ],
    )

    expect(container.querySelector("[data-session=\"main-s\"]")).not.toBeNull()
    expect(container.querySelector("[data-session=\"side-s\"]")).not.toBeNull()
    expect(container.querySelector("[data-session=\"later-s\"]")).not.toBeNull()

    fireEvent.click(screen.getByRole("button", { name: "Collapse Sidequests" }))
    expect(container.querySelector("[data-session=\"side-s\"]")).toBeNull()
    expect(container.querySelector("[data-session=\"later-s\"]")).not.toBeNull()
    expect(screen.getByRole("button", { name: "Expand Sidequests" }).getAttribute("aria-expanded")).toBe("false")

    fireEvent.click(screen.getByRole("button", { name: "Collapse Not now" }))
    expect(container.querySelector("[data-session=\"later-s\"]")).toBeNull()
    fireEvent.click(screen.getByRole("button", { name: "Collapse Sessions" }))
    expect(container.querySelector("[data-session=\"main-s\"]")).toBeNull()

    expect(ports.savedCollapsedGroups).toEqual([
      ["sidequests"],
      ["sidequests", "not-now"],
      ["sidequests", "not-now", "none"],
    ])
    expect(taskCalls.at(-1) ?? []).not.toContain("side-s")
    expect(taskCalls.at(-1) ?? []).not.toContain("later-s")
    expect(taskCalls.at(-1) ?? []).not.toContain("main-s")

    fireEvent.click(screen.getByRole("button", { name: "Expand Sidequests" }))
    expect(container.querySelector("[data-session=\"side-s\"]")).not.toBeNull()
    expect(ports.savedCollapsedGroups.at(-1)).toEqual(["not-now", "none"])
  })

  it("restores collapsed groups without writing them back, and opens a collapsed group when a session asks a question", async () =>
  {
    const source = SessionsFixtures.mixed()
    const base = sessionOf(source, "s-working")
    const snapshot = {
      ...source,
      sessions: [
        { ...base, sessionId: "main-s", title: "main-s" },
        { ...base, sessionId: "side-s", title: "side-s" },
      ],
    }
    const { container, ports } = await mount(
      snapshot, "together", { revision: 1, outbound: [], inbound: [] }, [], [],
      [{ key: "session:side-s", group: "sidequests" }],
      [
        { id: "pinned", title: "Pinned" },
        { id: "none", title: "Sessions" },
        { id: "sidequests", title: "Sidequests" },
      ],
      {}, undefined, {},
      ["sidequests"],
    )

    await waitFor(() => expect(container.querySelector("[data-session=\"side-s\"]")).toBeNull())
    expect(container.querySelector("[data-session=\"main-s\"]")).not.toBeNull()
    expect(ports.savedCollapsedGroups).toEqual([])

    await act(() =>
    {
      ports.push(withActivity(snapshot, ["side-s"], "waiting"))
      return Promise.resolve()
    })
    await waitFor(() => expect(container.querySelector("[data-session=\"side-s\"]")).not.toBeNull())
    expect(ports.savedCollapsedGroups).toEqual([[]])

    fireEvent.click(screen.getByRole("button", { name: "Collapse Sidequests" }))
    expect(container.querySelector("[data-session=\"side-s\"]")).toBeNull()
    await act(() =>
    {
      ports.push(withActivity({ ...snapshot, revision: snapshot.revision + 2 }, ["side-s"], "waiting"))
      return Promise.resolve()
    })
    expect(container.querySelector("[data-session=\"side-s\"]")).toBeNull()
  })

  it("draws an attached session only under Remote connections until it is unmarked Hidden when remote", async () =>
  {
    const { container, ports } = await mount(SessionsFixtures.mixed(), "together",
      remoteSnapshot([], [inboundConnection(["s-working"])]))
    const own = container.querySelector<HTMLElement>(".jamat-sessions__default-group")!
    const toggle = (): HTMLElement =>
    {
      fireEvent.click(screen.getByRole("menuitem", { name: "Groups" }))
      return screen.getByRole("menuitemcheckbox", { name: "Hidden when remote" })
    }
    expect(own.querySelector("[data-session=\"s-working\"]")).toBeNull()
    expect(container.querySelectorAll("[data-session=\"s-working\"]")).toHaveLength(1)

    fireEvent.contextMenu(rowOf(container, "s-working"))
    expect(toggle()).toHaveAttribute("aria-checked", "true")
    fireEvent.click(toggle())
    await waitFor(() => expect(own.querySelector("[data-session=\"s-working\"]")).not.toBeNull())
    expect(container.querySelectorAll("[data-session=\"s-working\"]")).toHaveLength(2)
    expect(ports.shownWhenRemote).toEqual(["session:s-working"])

    fireEvent.contextMenu(rowOf(own, "s-working"))
    expect(toggle()).toHaveAttribute("aria-checked", "false")
    fireEvent.click(toggle())
    await waitFor(() => expect(own.querySelector("[data-session=\"s-working\"]")).toBeNull())
    expect(ports.shownWhenRemote).toEqual([])
  })

  it("offers Hidden when remote on a session row only", async () =>
  {
    const { container } = await mount(SessionsFixtures.mixed())
    showAll(container)
    fireEvent.contextMenu(groupRowLabelled(container, "AD-HOC"))
    fireEvent.click(screen.getByRole("menuitem", { name: "Groups" }))
    expect(screen.queryByRole("menuitemcheckbox", { name: "Hidden when remote" })).toBeNull()
  })

  it("shows inherited selection and returns a session to its root group with None", async () =>
  {
    const { container, ports } = await mount(SessionsFixtures.mixed(), "together",
      { revision: 1, outbound: [], inbound: [] }, [], [], [
        { key: "category:nodejs", group: "priority" }, { key: "session:s-working", group: "parked" },
      ], customSectionsConst)
    const priority = await screen.findByRole("region", { name: "Priority" })
    expect(priority.querySelector("[data-session=\"s-waiting\"]")).not.toBeNull()
    fireEvent.contextMenu(rowOf(container, "s-waiting"))
    fireEvent.click(screen.getByRole("menuitem", { name: "Groups" }))
    expect(screen.getByRole("menuitemcheckbox", { name: "Priority" })).toHaveAttribute("aria-checked", "true")
    fireEvent.keyDown(document, { key: "Escape" })
    expect(priority.querySelector("[data-session=\"s-working\"]")).toBeNull()
    fireEvent.contextMenu(rowOf(container, "s-working"))
    chooseGroup("None")
    await waitFor(() => expect(priority.querySelector("[data-session=\"s-working\"]")).not.toBeNull())
    expect(ports.savedGroups).toEqual([{ key: "category:nodejs", group: "priority" }])
    fireEvent.contextMenu(groupRowLabelled(priority, "NodeJs"))
    chooseGroup("Later")
    const later = await screen.findByRole("region", { name: "Later" })
    expect(later.querySelector("[data-session=\"s-waiting\"]")).not.toBeNull()
    expect(later.querySelector("[data-session=\"s-working\"]")).not.toBeNull()
  })

  it.each(["together", "states"] as const)("pins a session above the other groups in %s and removes the empty heading on unpin", async (view) =>
  {
    const { container, ports } = await mount(SessionsFixtures.mixed(), view)
    expect(screen.queryByRole("region", { name: "Pinned" })).toBeNull()
    fireEvent.contextMenu(rowOf(container, "s-working"))
    chooseGroup("Pinned")
    const pinned = await screen.findByRole("region", { name: "Pinned" })
    expect(pinned.querySelector("[data-session=\"s-working\"]")).not.toBeNull()
    expect(pinned.querySelector("[data-session=\"s-waiting\"]")).toBeNull()
    expect(container.querySelectorAll("[data-session=\"s-working\"]")).toHaveLength(1)
    expect(container.querySelector(".jamat-sessions__stack")?.firstElementChild).toBe(pinned)
    expect(ports.savedGroups.filter((entry) => entry.group === "pinned")).toEqual([{ key: "session:s-working", group: "pinned" }])
    fireEvent.contextMenu(rowOf(container, "s-working"))
    chooseGroup("None")
    await waitFor(() => expect(screen.queryByRole("region", { name: "Pinned" })).toBeNull())
    expect(ports.savedGroups).toEqual([])
    expect(container.querySelector("[data-session=\"s-working\"]")).not.toBeNull()
  })

  it.each(["AppJamatV3", "NodeJs"])("pins the whole %s group and preserves an individual pin after unpinning the group", async (label) =>
  {
    const { container, ports } = await mount(SessionsFixtures.mixed(), "together",
      { revision: 1, outbound: [], inbound: [] }, [], [], [{ key: "session:s-working", group: "pinned" }])
    const pinned = await screen.findByRole("region", { name: "Pinned" })
    fireEvent.contextMenu(groupRowLabelled(pinned, label))
    chooseGroup("Pinned")
    await waitFor(() => expect(pinned.querySelector("[data-session=\"s-waiting\"]")).not.toBeNull())
    expect(pinned.querySelector("[data-session=\"s-tab\"]")).not.toBeNull()
    expect(container.querySelectorAll("[data-session=\"s-waiting\"]")).toHaveLength(1)
    fireEvent.contextMenu(groupRowLabelled(pinned, label))
    chooseGroup("None")
    await waitFor(() => expect(pinned.querySelector("[data-session=\"s-waiting\"]")).toBeNull())
    expect(pinned.querySelector("[data-session=\"s-working\"]")).not.toBeNull()
    expect(ports.savedGroups.filter((entry) => entry.group === "pinned")).toEqual([{ key: "session:s-working", group: "pinned" }])
  })

  it("retains the current tree when storing a pin is refused and permits retry", async () =>
  {
    const { container, ports } = await mount(SessionsFixtures.mixed())
    ports.groupsAnswer = { ok: true, value: false }
    fireEvent.contextMenu(rowOf(container, "s-working"))
    chooseGroup("Pinned")
    expect(await screen.findByRole("alert")).toHaveTextContent("Groups could not be stored")
    expect(screen.queryByRole("region", { name: "Pinned" })).toBeNull()
    ports.groupsAnswer = { ok: true, value: true }
    fireEvent.contextMenu(rowOf(container, "s-working"))
    chooseGroup("Pinned")
    await screen.findByRole("region", { name: "Pinned" })
    expect(screen.queryByRole("alert")).toBeNull()
  })

  it("draws a red commit star for a clean session", async () =>
  {
    const snapshot = SessionsFixtures.mixed()
    const sessionId = snapshot.sessions[0].sessionId
    await mount({ ...snapshot, sessions: snapshot.sessions.map((info) => ({ ...info, vcs: undefined })) }, null,
      { revision: 1, outbound: [], inbound: [] }, [], [sessionId])
    const star = await screen.findByLabelText("Commit review pending")
    expect(star).toHaveClass("is-commit-open")
    expect(star).toHaveTextContent("*")
    const marker = screen.getByLabelText("Commit review required")
    expect(marker).toHaveAttribute("data-paint", "danger")
    expect(marker).toHaveTextContent("!")
  })

  it("marks the agent glyph as uncommitted with the file count and paths for a session with uncommitted changes", async () =>
  {
    const snapshot = SessionsFixtures.mixed()
    const sessionId = snapshot.sessions[0].sessionId
    const { container } = await mount(snapshot, null, { revision: 1, outbound: [], inbound: [] }, [], [], [], undefined, {}, undefined,
      { [sessionId]: { files: 2, sample: ["app/a.ts", "docs/b.md"] } })
    const agent = await screen.findByLabelText("Uncommitted session changes")
    expect(agent).toHaveClass("jamat-sessions__agent", "jamat-sessions__agent--uncommitted")
    expect(agent).toHaveAttribute("data-uncommitted", "")
    expect(agent).toHaveTextContent("C")
    expect(agent).toHaveAttribute("title", "claude\nUncommitted session changes: 2 files\napp/a.ts\ndocs/b.md")
    expect(rowOf(container, sessionId).querySelector(".jamat-sessions__vcs")).toBeNull()
    expect(screen.queryByLabelText("Commit review pending")).toBeNull()
  })

  it("draws only the red star when the session with uncommitted changes has a commit review open", async () =>
  {
    const snapshot = SessionsFixtures.mixed()
    const sessionId = snapshot.sessions[0].sessionId
    const { container } = await mount(snapshot, null, { revision: 1, outbound: [], inbound: [] }, [], [sessionId], [], undefined, {}, undefined,
      { [sessionId]: { files: 1, sample: ["a.ts"] } })
    const star = await screen.findByLabelText("Commit review pending")
    expect(star).toHaveClass("is-commit-open")
    expect(screen.queryByLabelText("Uncommitted session changes")).toBeNull()
    const agent = rowOf(container, sessionId).querySelector(".jamat-sessions__agent")
    expect(agent).not.toHaveClass("jamat-sessions__agent--uncommitted")
    expect(agent?.hasAttribute("data-uncommitted")).toBe(false)
  })

  it("redraws only the row whose uncommitted entry changed", async () =>
  {
    const mixed = SessionsFixtures.mixed()
    const { container, pushUncommitted } = await mount(mixed)
    showAll(container)
    const [first, second] = mixed.sessions
    pushUncommitted({ [first.sessionId]: { files: 1, sample: ["a.ts"] } })
    await waitFor(() => expect(rowOf(container, first.sessionId).querySelector("[data-uncommitted]")).not.toBeNull())

    const drawn = vi.spyOn(SessionNodeState, "characterOf")
    pushUncommitted({ [first.sessionId]: { files: 2, sample: ["a.ts", "b.ts"] } })
    await waitFor(() => expect(rowOf(container, first.sessionId).querySelector("[data-uncommitted]"))
      .toHaveAttribute("title", "claude\nUncommitted session changes: 2 files\na.ts\nb.ts"))
    expect(rowOf(container, second.sessionId).querySelector("[data-uncommitted]")).toBeNull()
    expect(drawn.mock.calls.length).toBeLessThanOrEqual(1)
    drawn.mockRestore()
  })

  /** Every operation is recorded rather than performed, and every one answers the same way. */
  class Ports implements SessionsTreePorts, SnapshotStorePorts<SessionsSnapshot>
  {
    readonly calls: string[] = []
    readonly errors: string[] = []
    readonly savedViews: SessionsTabsView[] = []
    savedFilters: readonly SavedSessionsFilter[] = []
    savedGroups: readonly SessionGroupAssignment[] = []
    /** The seeded sections, so a test that says nothing draws the panel a fresh install draws. */
    sections: readonly SessionGroupDefinition[] = SessionsGroupsState.defaultsConst
    groupsAnswer: IpcResult<boolean> = { ok: true, value: true }

    loadGroupDefinitions(): Promise<IpcResult<readonly SessionGroupDefinition[]>>
    {
      return Promise.resolve({ ok: true, value: this.sections })
    }

    loadGroups(): Promise<IpcResult<readonly SessionGroupAssignment[]>>
    {
      return Promise.resolve({ ok: true, value: this.savedGroups })
    }

    assignGroup(key: string, group: SessionGroup): Promise<IpcResult<boolean>>
    {
      if (this.groupsAnswer.ok && this.groupsAnswer.value)
        this.savedGroups = SessionsGroupsState.assigned(this.savedGroups, key, group)
      return Promise.resolve(this.groupsAnswer)
    }

    subscribeGroups(): () => void
    {
      return () => {}
    }

    shownWhenRemote: readonly string[] = []

    loadShownWhenRemote(): Promise<IpcResult<readonly string[]>>
    {
      return Promise.resolve({ ok: true, value: this.shownWhenRemote })
    }

    setShownWhenRemote(key: string, shown: boolean): Promise<IpcResult<boolean>>
    {
      this.shownWhenRemote = SessionsGroupsState.withShownWhenRemote(this.shownWhenRemote, key, shown)
      return Promise.resolve({ ok: true, value: true })
    }
    filtersAnswer: IpcResult<boolean> = { ok: true, value: true }

    loadFilters(): Promise<IpcResult<readonly SavedSessionsFilter[]>>
    {
      return Promise.resolve({ ok: true, value: this.savedFilters })
    }

    saveFilters(filters: readonly SavedSessionsFilter[]): Promise<IpcResult<boolean>>
    {
      if (this.filtersAnswer.ok && this.filtersAnswer.value) this.savedFilters = filters
      return Promise.resolve(this.filtersAnswer)
    }
    answer: IpcResult<SessionsOpResult> = { ok: true, value: { ok: true, value: undefined } }
    /** Per call, where one answer for all of them is not enough. Keyed as `verb:sessionId`. */
    readonly answers = new Map<string, IpcResult<SessionsOpResult>>()
    /** What the store holds before this panel is drawn; null is a client that never stored one. */
    storedView: SessionsTabsView | null = null
    storedCollapsedGroups: readonly SessionGroup[] = []
    readonly savedCollapsedGroups: (readonly SessionGroup[])[] = []
    private changed: (() => void) | null = null
    /** Held answers, for the tests that are about the window while a call is still out. */
    private held: (() => void)[] | null = null

        private snapshot: SessionsSnapshot
constructor(snapshot: SessionsSnapshot)
{
      this.snapshot = snapshot
    }

    loadView(): Promise<IpcResult<LoadSessionsViewResult>>
    {
      return Promise.resolve({ ok: true, value: { sessionsView: this.storedView } })
    }

    saveView(view: SessionsTabsView): Promise<IpcResult<boolean>>
    {
      this.savedViews.push(view)
      return Promise.resolve({ ok: true, value: true })
    }

    loadCollapsedGroups(): Promise<IpcResult<readonly SessionGroup[]>>
    {
      return Promise.resolve({ ok: true, value: this.storedCollapsedGroups })
    }

    saveCollapsedGroups(groups: readonly SessionGroup[]): Promise<IpcResult<boolean>>
    {
      this.savedCollapsedGroups.push(groups)
      this.storedCollapsedGroups = groups
      return Promise.resolve({ ok: true, value: true })
    }

    loadNesting(): SessionsNesting
    {
      return SessionsTreeModel.nestedConst
    }

    subscribeNesting(): () => void
    {
      return () => {}
    }

    showHelperProcesses = false
    private showHelperProcessesListener: ((show: boolean) => void) | null = null

    loadShowHelperProcesses(): boolean
    {
      return this.showHelperProcesses
    }

    subscribeShowHelperProcesses(onChanged: (show: boolean) => void): () => void
    {
      this.showHelperProcessesListener = onChanged
      return () =>
      {
        if (this.showHelperProcessesListener === onChanged) this.showHelperProcessesListener = null
      }
    }

    pushShowHelperProcesses(show: boolean): void
    {
      this.showHelperProcesses = show
      this.showHelperProcessesListener?.(show)
    }

    read(): Promise<IpcResult<SessionsSnapshot>>
    {
      return Promise.resolve({ ok: true, value: SessionsFixtures.present(this.snapshot) })
    }

    subscribe(onChanged: () => void): () => void
    {
      this.changed = onChanged
      return () =>
      {
        this.changed = null
      }
    }

    /** What the main process does: swap the document, then say that something moved. */
    push(next: SessionsSnapshot): void
    {
      this.snapshot = next
      this.changed?.()
    }

    reportError(message: string): void
    {
      this.errors.push(message)
    }

    finalize(sessionId: string): Promise<IpcResult<SessionsOpResult>>
    {
      return this.record(`finalize:${sessionId}`)
    }

    /** What the library answers a Finish of a running session; `stopped` unless a test says otherwise. */
    mainOutcome: SessionMainFinishOutcome = "stopped"

    async finishMain(sessionId: string): Promise<IpcResult<SessionsOpResult<{ sessionId: string; outcome: SessionMainFinishOutcome }>>>
    {
      const answer = await this.record(`finishMain:${sessionId}`)
      if (!answer.ok || !answer.value.ok) return answer as IpcResult<SessionsOpResult<{ sessionId: string; outcome: SessionMainFinishOutcome }>>
      return { ok: true, value: { ok: true, value: { sessionId, outcome: this.mainOutcome } } }
    }

    remove(sessionId: string): Promise<IpcResult<SessionsOpResult>>
    {
      return this.record(`remove:${sessionId}`)
    }

    erase(sessionId: string): Promise<IpcResult<SessionsOpResult>>
    {
      return this.record(`erase:${sessionId}`)
    }

    retrySetup(sessionId: string, acknowledgeSetup?: string): Promise<IpcResult<SessionsOpResult>>
    {
      // The hash is IN the call name: whether the answer was carried back is the whole test.
      return this.record(acknowledgeSetup === undefined
        ? `retrySetup:${sessionId}`
        : `retrySetup:${sessionId}:${acknowledgeSetup}`)
    }

    adoptOrphan(runtimeSessionId: string): Promise<IpcResult<SessionsOpResult>>
    {
      return this.record(`adoptOrphan:${runtimeSessionId}`)
    }

    parentCalls: { sessionId: string; parent: { sessionId: string; kind: SessionInfo["parent"] extends { kind: infer K } | undefined ? K : never } | null }[] = []
    parentAnswer: IpcResult<SessionsOpResult> = { ok: true, value: { ok: true, value: undefined } }

    setSessionParent(
      sessionId: string,
      parent: { sessionId: string; kind: NonNullable<SessionInfo["parent"]>["kind"] } | null,
    ): Promise<IpcResult<SessionsOpResult>>
    {
      this.parentCalls.push({ sessionId, parent })
      this.calls.push(parent === null ? `setSessionParent:${sessionId}:clear` : `setSessionParent:${sessionId}:${parent.sessionId}:${parent.kind}`)
      return Promise.resolve(this.parentAnswer)
    }

    /** What an UPDATE answers; a test sets a `live-sessions` refusal here. */
    updateAnswer: IpcResult<SessionsOpResult<{ sessionId: string; actionId: string }>> =
      { ok: true, value: { ok: true, value: { sessionId: "test-session", actionId: "update-1" } } }

    updateMain(sessionId: string, confirmLive?: readonly string[]): Promise<IpcResult<SessionsOpResult<{ sessionId: string; actionId: string }>>>
    {
      this.calls.push(confirmLive === undefined ? `updateMain:${sessionId}` : `updateMain:${sessionId}:${confirmLive.join(",")}`)
      return Promise.resolve(this.updateAnswer)
    }

    /** Nothing answers until `release` is called: the window a second click would land in. */
    hold(): void
    {
      this.held = []
    }

    release(): void
    {
      const waiting = this.held ?? []
      this.held = null
      for (const resolve of waiting) resolve()
    }

    private record(call: string): Promise<IpcResult<SessionsOpResult>>
    {
      this.calls.push(call)
      const answer = this.answers.get(call) ?? this.answer
      const held = this.held
      if (held === null) return Promise.resolve(answer)
      return new Promise((resolve) => held.push(() => resolve(answer)))
    }
  }

  const stops: (() => void)[] = []

  afterEach(() =>
  {
    cleanup()
    for (const sessionId of ["s-failed", "s-landed", "p-177", "p-svn"]) sessionAsks.clear(sessionId)
    localStorage.clear()
    vi.restoreAllMocks()
    for (const stop of stops.splice(0))
      stop()
    vi.useRealTimers()
  })

  async function mount(
    snapshot: SessionsSnapshot,
    storedView: SessionsTabsView | null = null,
    initialRemote: RemoteConnectionsSnapshot = { revision: 1, outbound: [], inbound: [] },
    storedFilters: readonly SavedSessionsFilter[] = [],
    commitSessionIds: string[] = [],
    storedGroups: readonly SessionGroupAssignment[] = [],
    sections: readonly SessionGroupDefinition[] = SessionsGroupsState.defaultsConst,
    taskListings: Readonly<Record<string, SessionTaskListing>> = {},
    taskNavigation?: React.ComponentProps<typeof SessionsTreeView>["onOpenTask"],
    uncommittedSessions: Readonly<Record<string, SessionUncommittedEntry>> = {},
    storedCollapsedGroups: readonly SessionGroup[] = [],
    initialAgentTasks?: ReadonlyMap<string, readonly AgentTaskInfo[]>,
  )
  {
    const ports = new Ports(snapshot)
    ports.storedView = storedView
    ports.storedCollapsedGroups = storedCollapsedGroups
    ports.savedFilters = storedFilters
    ports.savedGroups = storedGroups
    ports.sections = sections
    const onLaunch = vi.fn()
    const onOpenSettings = vi.fn()
    const onOpenTerminal = vi.fn()
    const control = new ControlBridgeFixture().on("sessionTasks.open", { ok: true, value: { panelId: "parent" } })
    ;(window as unknown as { appClient: unknown }).appClient = { control: control.bridge() }
    const onCloseTerminal = vi.fn()
    const onRerunTerminal = vi.fn()
    const onFinalizeAsk = vi.fn()
    const onFocusTerminal = vi.fn()
    const commands = new CommandRegistry()
    /**
     * What the shell would answer about any session: canned facts that admit everything, with the
     * one thing the menu branches on read off the snapshot itself - a stopped session gets `Resume
     * session` where a live one gets `Restart session`, and a canned `false` drew the wrong one.
     */
    const sessionFacts = (sessionId: string): TabSessionFacts | null =>
    {
      const found = snapshot.sessions.find((one) => one.sessionId === sessionId)
      const life = found?.life
      return {
        agentId: "claude",
        color: null,
        directoryPath: "C:/Projects/NodeJs/AppJamatV3",
        live: life === "live",
        ended: life === "ended" || life === "lost",
        admits: ["newBeside", "fork", "restart", "compact"],
        finish: false,
        hasAutomationState: found?.automationState !== undefined,
      }
    }
    const finishRequests = new SessionFinishRequests()
    const snapshotStore = new SnapshotStore<SessionsSnapshot>("The sessions snapshot", ports)
    stops.push(snapshotStore.start())
    let remote = initialRemote
    let remoteChanged: (() => void) | null = null
    const remoteCalls: string[] = []
    const remoteAnswer = (
      operation: "sessions.reopen" | "sessions.finalize",
    ): IpcResult<RemoteControlResponse> => ({
      ok: true,
      value: {
        // The literal rather than the class: this is the web program, which takes nothing
        // out of the library but types (`CLAUDE.md` rule 1). `RemoteControlResponse`
        // types the field as that exact literal, so a wrong one here is a compile error.
        protocol: "appjamat-v3-control.v1",
        requestId: "test-request",
        operation,
        operationId: "test-operation",
        ok: true,
        value: { sessionId: "test-session" },
      },
    })
    const remotePorts: SessionsTreeRemotePorts & SnapshotStorePorts<RemoteConnectionsSnapshot> = {
      disconnect: (endpointId, sessionIds) =>
      {
        remoteCalls.push(`disconnect:${endpointId}:${sessionIds?.join(",") ?? "all"}`)
        return Promise.resolve({ ok: true, value: undefined })
      },
      read: () =>
      {
        for (const endpoint of remote.outbound) if (endpoint.sessions !== null) SessionsFixtures.present(endpoint.sessions)
        return Promise.resolve({ ok: true, value: remote })
      },
      subscribe: (onChanged) =>
      {
        remoteChanged = onChanged
        return () => { remoteChanged = null }
      },
      reportError: (message) => ports.reportError(message),
      reopen: (remoteEndpointId, sessionId) =>
      {
        remoteCalls.push(`reopen:${remoteEndpointId}:${sessionId}`)
        return Promise.resolve(remoteAnswer("sessions.reopen"))
      },
      finalize: (remoteEndpointId, sessionId) =>
      {
        remoteCalls.push(`finalize:${remoteEndpointId}:${sessionId}`)
        return Promise.resolve(remoteAnswer("sessions.finalize"))
      },
    }
    const remoteSnapshotStore = new SnapshotStore<RemoteConnectionsSnapshot>(
      "The remote connections snapshot",
      remotePorts,
    )
    stops.push(remoteSnapshotStore.start())
    const marks = new SessionsMarksStore(snapshotStore, remoteSnapshotStore)
    stops.push(marks.start())
    const commitOpen = new CommitOpenStore({ read: () => Promise.resolve({ ok: true, value: { revision: 1, sessionIds: commitSessionIds } }), subscribe: () => () => undefined, reportError: vi.fn() })
    stops.push(commitOpen.start())
    let uncommittedSnapshot = { revision: 1, sessions: uncommittedSessions }
    let uncommittedChanged: (() => void) | null = null
    const uncommitted = new UncommittedStore({ read: () => Promise.resolve({ ok: true, value: uncommittedSnapshot }),
      subscribe: (onChanged) =>
      {
        uncommittedChanged = onChanged
        return () => { uncommittedChanged = null }
      },
      reportError: vi.fn() })
    stops.push(uncommitted.start())
    const activeTerminal = new ActiveTerminalStore()
    const taskCalls: string[][] = []
    const tasks = new SessionTasksStore(snapshotStore, {
      list: (sessionIds) =>
      {
        taskCalls.push([...sessionIds])
        return Promise.resolve({ ok: true, value: { ok: true, value: Object.fromEntries(sessionIds
          .filter((sessionId) => taskListings[sessionId] !== undefined)
          .map((sessionId) => [sessionId, taskListings[sessionId]])) } })
      },
      reportError: (message) => ports.reportError(message),
    })
    stops.push(tasks.start())
    let taskKeys: ReadonlySet<string> = new Set()
    const taskKeyListeners = new Set<() => void>()
    const openTasks = {
      read: () => taskKeys,
      subscribe: (listener: () => void) =>
      {
        taskKeyListeners.add(listener)
        return () => { taskKeyListeners.delete(listener) }
      },
    }
    let workflowIds: ReadonlySet<string> = new Set()
    const workflowIdListeners = new Set<() => void>()
    const openWorkflows = {
      read: () => workflowIds,
      subscribe: (listener: () => void) =>
      {
        workflowIdListeners.add(listener)
        return () => { workflowIdListeners.delete(listener) }
      },
    }
    const splitPrimaryActions = new SplitPrimaryActionRegistry()
    const agentTasksStore = initialAgentTasks === undefined
      ? undefined
      : { current: () => initialAgentTasks, subscribe: () => () => undefined }
    const tree = (
      <SessionsTreeView
        side="left"
        viewKey="sessionsTree"
        width={260}
        ports={ports}
        snapshotStore={snapshotStore}
        remotePorts={remotePorts}
        remoteSnapshotStore={remoteSnapshotStore}
        commands={commands}
        sessionFacts={sessionFacts}
        marks={marks}
          commitOpen={commitOpen}
        uncommitted={uncommitted}
        tasks={tasks}
        agentTasks={agentTasksStore}
        onOpenTask={taskNavigation ?? ((target, task, title) =>
        {
          if (target.kind !== "local") throw new Error("Test requires explicit remote task navigation")
          void AppControl.call("sessionTasks.open", { sessionId: target.sessionId, task, title })
        })}
        openTasks={openTasks}
        openWorkflows={openWorkflows}
        splitPrimaryActions={splitPrimaryActions}
        activeTerminal={activeTerminal}
        onLaunch={onLaunch}
        onOpenSettings={onOpenSettings}
        onOpenTerminal={onOpenTerminal}
        onCloseTerminal={onCloseTerminal}
        onRerunTerminal={onRerunTerminal}
        onFinalizeAsk={onFinalizeAsk}
        onFocusTerminal={onFocusTerminal}
        finishRequests={finishRequests}
      />
    )
    const view = render(tree)
    await waitFor(() =>
      expect(view.container.querySelector(".jamat-sessions__session")).toBeTruthy())
    return {
      ports,
      commands,
      finishRequests,
      onLaunch,
      onOpenSettings,
      onOpenTerminal,
      control,
      onCloseTerminal,
      onRerunTerminal,
      onFinalizeAsk,
      onFocusTerminal,
      remoteCalls,
      taskCalls,
      setOpenTasks: (keys: readonly string[]) => act(() =>
      {
        taskKeys = new Set(keys)
        for (const listener of taskKeyListeners) listener()
      }),
      setOpenWorkflows: (sessionIds: readonly string[]) => act(() =>
      {
        workflowIds = new Set(sessionIds)
        for (const listener of workflowIdListeners) listener()
      }),
      splitPrimaryActions,
      container: view.container,
      lookAt: (activeSessionId: string | null) => act(() => activeTerminal.set(
        activeSessionId === null
          ? null
          : {
              panelId: `terminal:${JSON.stringify({ sessionId: activeSessionId })}`,
              target: { kind: "local", sessionId: activeSessionId },
            },
      )),
      lookAtTarget: (target: TerminalTarget | null) => act(() => activeTerminal.set(
        target === null
          ? null
          : {
              panelId: `terminal:${JSON.stringify(TerminalTargetCodec.params(target))}`,
              target,
            },
      )),
      setVisibleTargets: (targetKeys: readonly string[]) => act(() =>
        marks.setActiveTargets(new Set(targetKeys))),
      setOpenTargets: (targetKeys: readonly string[]) => act(() =>
        marks.setOpenTargets(new Set(targetKeys))),
      pushRemote: (next: RemoteConnectionsSnapshot) =>
      {
        remote = next
        remoteChanged?.()
      },
      pushUncommitted: (sessions: Readonly<Record<string, SessionUncommittedEntry>>) =>
      {
        uncommittedSnapshot = { revision: uncommittedSnapshot.revision + 1, sessions }
        uncommittedChanged?.()
      },
      unmount: view.unmount,
    }
  }

  function sessionOf(snapshot: SessionsSnapshot, sessionId: string): SessionInfo
  {
    const found = snapshot.sessions.find((session) => session.sessionId === sessionId)
    if (!found)
      throw new Error(`No fixture session ${sessionId}`)
    return found
  }

  function settled(
    snapshot: SessionsSnapshot,
    sessionId: string,
    life: "ended" | "lost",
    outcome: "finished" | "failed" | "interrupted",
  ): SessionsSnapshot
  {
    return {
      ...snapshot,
      revision: snapshot.revision + 1,
      sessions: snapshot.sessions.map((session) => session.sessionId !== sessionId
        ? session
        : {
            ...session,
            life,
            outcome,
            activity: session.kind === "agent" ? "unknown" as const : null,
            admits: session.worktree === undefined
              ? session.admits
              : [...session.admits, "discardWorktree" as const],
            endedAt: Date.now(),
            exitCode: outcome === "failed" ? 1 : 0,
          }),
    }
  }

  function confirmFinish(container: HTMLElement, sessionId: string): void
  {
    fireEvent.click(actionNamed(container, sessionId, "Finish"))
    fireEvent.click(actionNamed(container, sessionId, "Finish?"))
  }

  function outboundEndpoint(
    sessions: SessionsSnapshot,
    remoteEndpointId: string,
    over: Partial<RemoteConnectionsSnapshot["outbound"][number]> = {},
  ): RemoteConnectionsSnapshot["outbound"][number]
  {
    return {
      profileId: `profile-${remoteEndpointId}`,
      remoteComputerId: "computer-one",
      remoteEndpointId,
      configIdentity: `config-${remoteEndpointId}`,
      runtimeChannel: "development",
      displayName: "Office PC",
      endpoint: { host: "127.0.0.1", port: 47_150 },
      status: "connected",
      error: null,
      lastConnectedAt: null,
      nextRetryAt: null,
      applicationVersion: null,
      optionalOperations: null,
      connectionId: `connection-${remoteEndpointId}`,
      sessions,
      selectedSessionIds: sessions.sessions.map((session) => session.sessionId),
      ...over,
    }
  }

  function inboundConnection(
    activeSessionIds: readonly string[] = [],
  ): RemoteConnectionsSnapshot["inbound"][number]
  {
    return {
      connectionId: "inbound-connection",
      connectedAt: 1,
      identity: {
        remoteComputerId: "controller-one",
        remoteEndpointId: "controller-endpoint",
        configIdentity: "controller-config",
        runtimeChannel: "development",
        displayName: "Controller PC",
      },
      activeSessionIds,
    }
  }

  function remoteSnapshot(
    outbound: RemoteConnectionsSnapshot["outbound"],
    inbound: RemoteConnectionsSnapshot["inbound"] = [],
    revision = 1,
  ): RemoteConnectionsSnapshot
  {
    return { revision, outbound, inbound }
  }

  function buttonNamed(root: ParentNode, label: string): HTMLElement
  {
    const found = [...root.querySelectorAll("button")].find((node) => node.textContent === label)
    if (!found)
      throw new Error(`No button reads ${JSON.stringify(label)} in ${root.textContent}`)
    return found
  }

  /**
   * By accessible name, which is what tells the project rows apart: their visible words are the
   * header buttons' words, and only the name says which project they would start in.
   */
  function labelled(root: ParentNode, label: string): HTMLElement
  {
    const found = namesIn(root).find(([name]) => name === label)
    if (!found)
      throw new Error(`No button is named ${JSON.stringify(label)} among ${
        JSON.stringify(namesIn(root).map(([name]) => name))}`)
    return found[1]
  }

  /**
   * Read by iteration rather than by an attribute selector: jsdom's selector engine does not match a
   * value that opens with `+`, and every launch button's name does.
   */
  function namesIn(root: ParentNode): [string, HTMLElement][]
  {
    return [...root.querySelectorAll("button")]
      .flatMap((node) =>
      {
        const name = node.getAttribute("aria-label")
        // The twisties carry one too, naming the group they fold. They are not what anything in
        // here looks up by name, and listing them would bury the actions that are.
        if (name === null || node.classList.contains("jamat-sessions__twisty")) return []
        return [[name, node] as [string, HTMLElement]]
      })
  }

  /**
   * The group row a label reads, the first of it: the tabs tree below draws the same project rows
   * again, and the sessions tree is the one above.
   */
  function groupRowLabelled(container: HTMLElement, label: string): HTMLElement
  {
    const found = [...container.querySelectorAll(".jamat-sessions__group-row .jamat-sessions__label")]
      .find((node) => node.textContent === label)
    if (!(found instanceof HTMLElement))
      throw new Error(`The tree drew no group row labelled ${JSON.stringify(label)}`)
    return found
  }

  function menuTitles(): string[]
  {
    return [...document.querySelectorAll(
      ".jamat-tab-menu > .jamat-context-menu__row > .jamat-context-menu__item",
    )].map((item) => item.querySelector(".jamat-context-menu__label")?.textContent ?? "")
  }

  /** A row at the top level or inside a submenu, whose row is entered first. */
  function clickMenuItem(title: string): void
  {
    fireEvent.click(new ContextMenuReading(".jamat-tab-menu", ["Session Appearance", "Groups"]).itemTitled(title))
  }

  function chooseSessionMenuAction(container: HTMLElement, sessionId: string, title: string): void
  {
    fireEvent.contextMenu(rowOf(container, sessionId))
    clickMenuItem(title)
  }

  /** The row's OWN actions: a child combinator, so an install's buttons stay the install's. */
  function actionNamed(container: HTMLElement, sessionId: string, label: string): HTMLElement
  {
    const actions = rowOf(container, sessionId).querySelector(".jamat-sessions__actions")
    if (!actions)
      throw new Error(`No session row ${sessionId} in ${container.textContent}`)
    return buttonNamed(actions, label)
  }

  /** Every inline action a row draws, in order. */
  function labelsOf(container: HTMLElement, sessionId: string): string[]
  {
    const actions = rowOf(container, sessionId).querySelector(".jamat-sessions__actions")
    if (!actions)
      throw new Error(`No session row ${sessionId} in ${container.textContent}`)
    return [...actions.querySelectorAll("button")].map((node) => node.textContent ?? "")
  }

  function showAll(container: HTMLElement): void
  {
    fireEvent.click(buttonNamed(container, "Filter"))
    fireEvent.click(screen.getByRole("menuitem", { name: "All" }))
  }

  function filterBy(container: HTMLElement, group: string, choice: string): void
  {
    fireEvent.click(buttonNamed(container, "Filter"))
    fireEvent.click(screen.getByRole("menuitem", { name: group }))
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: choice }))
    fireEvent.keyDown(window, { key: "Escape" })
  }

  it("combines multiple colors and states with type, and clears every condition on right-click All", async () =>
  {
    const mixed = SessionsFixtures.mixed()
    const { container } = await mount({ ...mixed, sessions: mixed.sessions.map((session) => ({
      ...session, color: session.sessionId === "s-working" ? "red" : "blue",
    })) })
    expect(screen.queryByRole("group", { name: "Saved session filters" })).toBeNull()
    expect(container.querySelector("[data-session=\"s-done\"]")).toBeNull()
    filterBy(container, "Filter by color", "Red")
    expect(container.querySelectorAll("[data-session]")).toHaveLength(1)
    fireEvent.click(buttonNamed(container, "Filter"))
    fireEvent.click(screen.getByRole("menuitem", { name: "Filter by color" }))
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "Blue" }))
    expect(screen.getByRole("menuitemcheckbox", { name: "Red" }).getAttribute("aria-checked")).toBe("true")
    expect(screen.getByRole("menuitemcheckbox", { name: "Blue" }).getAttribute("aria-checked")).toBe("true")
    fireEvent.keyDown(window, { key: "Escape" })
    filterBy(container, "Filter by state", "Running")
    filterBy(container, "Filter by state", "Question")
    filterBy(container, "Filter by type", "Codex")
    expect(container.querySelectorAll("[data-session]")).toHaveLength(1)
    expect(container.querySelector("[data-session=\"s-waiting\"]")).toBeTruthy()
    fireEvent.change(screen.getByRole("textbox", { name: "Filter sessions" }), { target: { value: "no match" } })
    expect(container.querySelectorAll("[data-session]")).toHaveLength(0)
    fireEvent.click(buttonNamed(container, "Filter"))
    fireEvent.click(screen.getByRole("menuitem", { name: "Filter by color" }))
    fireEvent.contextMenu(screen.getByRole("menuitemcheckbox", { name: "All" }))
    expect(screen.getByRole("textbox", { name: "Filter sessions" }).getAttribute("value")).toBe("")
    expect(container.querySelectorAll("[data-session]")).toHaveLength(mixed.sessions.length)
  })

  it("opens on the conditions and keeps the two shortcuts below them", async () =>
  {
    const hour = 60 * 60 * 1_000
    const mixed = SessionsFixtures.mixed()
    // The one session that closed just now. Every other end time in the fixtures is long past, so
    // the window is what decides this row rather than the filter simply showing everything ended.
    const sessions = mixed.sessions.map((session) => session.sessionId === "s-done"
      ? { ...session, endedAt: Date.now() - hour }
      : session)
    const { container } = await mount({ ...mixed, sessions })
    // `s-done` is finished, which is what the default filter hides.
    expect(container.querySelector("[data-session=\"s-done\"]")).toBeNull()

    fireEvent.click(buttonNamed(container, "Filter"))
    const menu = screen.getByRole("menu", { name: "Session filters" })
    expect([...menu.querySelectorAll(":scope > .jamat-context-menu__row > button")]
      .map((item) => item.querySelector(".jamat-context-menu__label")?.textContent))
      .toEqual(["Filter by color", "Filter by state", "Filter by type", "Filter by bot state", "All", "Save filter…"])

    // V26: top-level "Last 6h closed" shortcut is gone, while state filter keeps compatibility.
    fireEvent.click(screen.getByRole("menuitem", { name: "Filter by state" }))
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "Last 6h closed" }))
    expect(container.querySelector("[data-session=\"s-done\"]")).toBeTruthy()
  })

  it("hides done rows with the bot state shortcut and keeps the state filter", async () =>
  {
    const mixed = SessionsFixtures.mixed()
    const base = sessionOf(mixed, "s-working")
    const rows = [
      { ...base, sessionId: "auto", title: "auto row", automationState: "working" as const },
      { ...base, sessionId: "wait", title: "wait row", automationState: "waiting" as const },
      { ...base, sessionId: "done", title: "done row", automationState: "completed" as const },
      { ...base, sessionId: "plain", title: "plain row" },
    ]
    const { container, ports } = await mount({ ...mixed, sessions: rows })
    const shown = (): string[] => [...container.querySelectorAll("[data-session]")]
      .map((node) => node.getAttribute("data-session") ?? "").sort()
    expect(shown()).toEqual(["auto", "done", "plain", "wait"])

    fireEvent.click(buttonNamed(container, "Filter"))
    fireEvent.click(screen.getByRole("menuitem", { name: "Filter by bot state" }))
    fireEvent.click(screen.getByRole("menuitem", { name: "Hide done" }))
    fireEvent.keyDown(window, { key: "Escape" })
    expect(shown()).toEqual(["auto", "plain", "wait"])

    filterBy(container, "Filter by bot state", "wait")
    expect(shown()).toEqual(["auto", "plain"])

    fireEvent.click(buttonNamed(container, "Filter"))
    fireEvent.click(screen.getByRole("menuitem", { name: "Save filter…" }))
    fireEvent.change(screen.getByRole("textbox", { name: "Filter name" }), { target: { value: "Bots" } })
    fireEvent.click(screen.getByRole("button", { name: "Save" }))
    await waitFor(() => expect(ports.savedFilters).toHaveLength(1))
    expect(ports.savedFilters[0]).toMatchObject({ name: "Bots",
      filters: { states: ["active"], automation: ["working", "blocked", "none"] } })
  })

  it("saves the current search, restores its chip after remount, and deletes it from either menu", async () =>
  {
    const first = await mount(SessionsFixtures.mixed())
    filterBy(first.container, "Filter by state", "Question")
    fireEvent.change(screen.getByRole("textbox", { name: "Filter sessions" }), { target: { value: "Beta" } })
    fireEvent.click(buttonNamed(first.container, "Filter"))
    fireEvent.click(screen.getByRole("menuitem", { name: "Save filter…" }))
    expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Filter name" }))
    fireEvent.change(screen.getByRole("textbox", { name: "Filter name" }), { target: { value: "Questions" } })
    fireEvent.click(screen.getByRole("button", { name: "Save" }))
    await waitFor(() => expect(first.ports.savedFilters).toHaveLength(1))
    expect(first.ports.savedFilters[0]).toMatchObject({ name: "Questions", filterText: "Beta", filters: { states: ["question"] } })
    first.unmount()

    const second = await mount(SessionsFixtures.mixed(), null, undefined, first.ports.savedFilters)
    expect(buttonNamed(second.container, "All").getAttribute("aria-pressed")).toBe("false")
    expect(second.container.querySelector("[data-session=\"s-done\"]")).toBeNull()
    fireEvent.click(buttonNamed(second.container, "Questions"))
    expect(second.container.querySelectorAll("[data-session]")).toHaveLength(1)
    expect(second.container.querySelector("[data-session=\"s-waiting\"]")).toBeTruthy()
    expect(screen.getByRole("textbox", { name: "Filter sessions" }).getAttribute("value")).toBe("Beta")
    fireEvent.contextMenu(buttonNamed(second.container, "All"))
    expect(second.container.querySelectorAll("[data-session]")).toHaveLength(SessionsFixtures.mixed().sessions.length)
    fireEvent.contextMenu(buttonNamed(second.container, "Questions"))
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete filter" }))
    await waitFor(() => expect(screen.queryByRole("group", { name: "Saved session filters" })).toBeNull())
    expect(second.ports.savedFilters).toHaveLength(0)
    second.unmount()

    const third = await mount(SessionsFixtures.mixed(), null, undefined, first.ports.savedFilters)
    fireEvent.click(buttonNamed(third.container, "Filter"))
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete saved filter" }))
    fireEvent.click(screen.getByRole("menuitem", { name: "Questions" }))
    await waitFor(() => expect(third.ports.savedFilters).toHaveLength(0))
    expect(screen.queryByRole("group", { name: "Saved session filters" })).toBeNull()
  })

  it("keeps the save form and existing chips when storing is refused", async () =>
  {
    const { ports, container } = await mount(SessionsFixtures.mixed())
    ports.filtersAnswer = { ok: true, value: false }
    fireEvent.click(buttonNamed(container, "Filter"))
    fireEvent.click(screen.getByRole("menuitem", { name: "Save filter…" }))
    fireEvent.change(screen.getByRole("textbox", { name: "Filter name" }), { target: { value: "Mine" } })
    fireEvent.click(screen.getByRole("button", { name: "Save" }))
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("could not be stored"))
    expect(screen.getByRole("textbox", { name: "Filter name" })).toBeTruthy()
    expect(screen.queryByRole("group", { name: "Saved session filters" })).toBeNull()
    expect(ports.savedFilters).toHaveLength(0)
    ports.filtersAnswer = { ok: true, value: true }
    fireEvent.click(screen.getByRole("button", { name: "Save" }))
    await waitFor(() => expect(buttonNamed(container, "Mine")).toBeTruthy())
  })

  /** What the panel put in its body, by tag: one tree, or a tree, a heading and a second tree. */
  function chooseGroup(label: string): void
  {
    fireEvent.click(screen.getByRole("menuitem", { name: "Groups" }))
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: label }))
  }

  function bodyPartsOf(container: HTMLElement): string[]
  {
    return [...partsHostOf(container).children].filter((node) => node.tagName !== "H3").map((node) => node.tagName.toLowerCase())
  }

  function partOf(container: HTMLElement, index: number): HTMLElement
  {
    const part = [...partsHostOf(container).children].filter((node) => node.tagName !== "H3")[index]
    if (!(part instanceof HTMLElement))
      throw new Error(`The panel drew no part ${index} in ${bodyOf(container).innerHTML}`)
    return part
  }

  /** Separated puts its three parts in a column inside the body; together has none, and draws one. */
  function partsHostOf(container: HTMLElement): HTMLElement
  {
    const stack = bodyOf(container).querySelector(".jamat-sessions__default-group")
    return stack instanceof HTMLElement ? stack : bodyOf(container)
  }

  function bodyOf(container: HTMLElement): HTMLElement
  {
    const body = container.querySelector(".jamat-sessions__body")
    if (!(body instanceof HTMLElement))
      throw new Error("The panel drew no body")
    return body
  }

  function sectionAfter(container: HTMLElement, title: string): HTMLElement
  {
    const heading = [...container.querySelectorAll(".jamat-sessions__section")]
      .find((node) => node.textContent === title)
    const section = heading?.nextElementSibling
    if (!(section instanceof HTMLElement))
      throw new Error(`The sessions tree drew no section after ${JSON.stringify(title)}`)
    return section
  }

  function sectionNames(container: HTMLElement): string[]
  {
    return [...container.querySelectorAll(".jamat-sessions__section")]
      .map((heading) => heading.textContent ?? "")
  }

  /** A group row by the label it draws: the live count beside it is not part of its name. */
  function groupNamed(root: ParentNode, label: string): HTMLElement
  {
    const found = [...root.querySelectorAll(".jamat-sessions__group")]
      .find((node) => [...node.querySelectorAll(".jamat-sessions__label")].some((el) => el.textContent === label))
    if (!(found instanceof HTMLElement))
      throw new Error(`No group row reads ${JSON.stringify(label)} in ${root.textContent}`)
    return found
  }

  /** The only thing on that row that folds it: the arrow, never the name beside it. */
  function twistyNamed(root: ParentNode, label: string): HTMLElement
  {
    const found = groupNamed(root, label).parentElement
      ?.querySelector(".jamat-sessions__twisty")
    if (!(found instanceof HTMLElement))
      throw new Error(`The row named ${JSON.stringify(label)} carries no twisty`)
    return found
  }

  /** The same sessions again, with output nobody has been shown on each of the named ones. */
  /**
   * The mark's only source: a turn that CHANGED STATE. Output moving raises nothing any more - an
   * agent TUI repaints its own status row, so a mark measured on arriving bytes was lit on every
   * session nobody was looking at.
   */
  function withActivity(
    snapshot: SessionsSnapshot,
    sessionIds: readonly string[],
    activity: SessionActivity,
  ): SessionsSnapshot
  {
    return {
      ...snapshot,
      revision: snapshot.revision + 1,
      sessions: snapshot.sessions.map((session) => sessionIds.includes(session.sessionId)
        ? { ...session, activity }
        : session),
    }
  }

  /** The row's OWN character, so one belonging to something drawn under it is not read as this row's. */
  function glyphOf(container: HTMLElement, sessionId: string): Element | null
  {
    return container.querySelector(
      `[data-session="${sessionId}"] > .jamat-sessions__row .jamat-sessions__glyph`,
    )
  }

  /**
   * There is no dot any more: what a session carries that nobody has seen is said by its state
   * character. For a working or a waiting session the character's COLOUR is spoken for by what that
   * session is doing, so the tooltip is where the unseen half stays readable, and that is what this
   * asks.
   */
  function markedOf(container: HTMLElement, sessionId: string): boolean
  {
    const title = glyphOf(container, sessionId)?.getAttribute("title")
    return typeof title === "string" && title.includes("not seen")
  }

  /** The one-shot tint that says this row's state just moved, or null while nothing has. */
  function flashOf(container: HTMLElement, sessionId: string): Element | null
  {
    return rowOf(container, sessionId).querySelector(".jamat-sessions__flash")
  }

  /** The row's own line, so the tint on a session's install is never read as the session's. */
  function rowOf(container: HTMLElement, sessionId: string): Element
  {
    const session = [...container.querySelectorAll(".jamat-sessions__session")]
      .find((node) => node.getAttribute("data-session") === sessionId)
    const row = session?.querySelector(":scope > .jamat-sessions__row")
    if (!row)
      throw new Error(`No session row ${sessionId} in ${container.textContent}`)
    return row
  }

  function inFront(container: HTMLElement, sessionId: string): boolean
  {
    return rowOf(container, sessionId).classList.contains("jamat-sessions__row--in-front")
  }

  /** Whatever the row says about how it ended, as the one element that says it. */
  function exitPillOf(container: HTMLElement, sessionId: string): Element | null
  {
    return container.querySelector(
      `[data-session="${sessionId}"] > .jamat-sessions__row [class*="pill--exit"]`,
    )
  }

  it("draws a glyph for every state a session can be in", async () =>
  {
    const mixed = SessionsFixtures.mixed()
    const live = sessionOf(mixed, "s-working")
    const everyState: SessionsSnapshot = {
      ...mixed,
      sessions: [
        ...mixed.sessions,
        ...SessionsFixtures.setupOutcomes().sessions,
        // A live agent nothing classifies. It is the one state no recorded fixture holds, and
        // drawing it as idle is exactly how a waiting agent goes unnoticed.
        { ...live, sessionId: "s-unclassified", title: "Unclassified", activity: "unknown" },
        { ...live, sessionId: "s-compacting", title: "Compacting", compacting: true },
      ],
    }
    const { container } = await mount(everyState)

    showAll(container)

    const glyphs = [...container.querySelectorAll("[data-glyph]")]
      .map((node) => node.getAttribute("data-glyph"))
    expect([...new Set(glyphs)].sort()).toEqual([
      "compacting", "ended", "idle", "lost", "shell", "starting", "unknown", "waiting", "working",
    ])
    const compacting = glyphOf(container, "s-compacting")
    expect(compacting).toHaveAttribute("aria-label", "compacting context")
    expect(compacting).toHaveAttribute("data-paint", "ok")
    expect(compacting?.querySelector(".jamat-signal-broom svg")).not.toBeNull()
  })

  /**
   * The colour follows the session, so the row and the tab both carry it. A NAME on an attribute,
   * the same way a glyph is a character: the stylesheet decides what either one looks like.
   */
  it("carries a session colour onto its row, and leaves an uncoloured row bare", async () =>
  {
    const mixed = SessionsFixtures.mixed()
    const { container } = await mount({
      ...mixed,
      sessions: mixed.sessions.map((session) =>
        session.sessionId === "s-working" ? { ...session, color: "teal" as const } : session),
    })

    const painted = container.querySelector("[data-session=\"s-working\"] > .jamat-sessions__row")
    expect(painted?.getAttribute("data-session-color")).toBe("teal")
    const bare = container.querySelector("[data-session=\"s-waiting\"] > .jamat-sessions__row")
    expect(bare?.hasAttribute("data-session-color")).toBe(false)
  })

  /**
   * Movement is what somebody looking elsewhere catches, so a row whose state moved says so for a
   * moment and then stops. It is about the CHANGE and never about the state, which is why a row
   * this window has only just drawn carries nothing.
   */
  it("tints a row whose state changed, once per change and on that row alone", async () =>
  {
    const snapshot = SessionsFixtures.mixed()
    const { ports, container } = await mount(snapshot)
    expect(flashOf(container, "s-working")).toBeNull()

    const waiting = withActivity(snapshot, ["s-working"], "waiting")
    ports.push(waiting)

    await waitFor(() => expect(flashOf(container, "s-working")).toBeTruthy())
    const first = flashOf(container, "s-working")
    // Nothing about the row below it moved, so nothing about it blinks.
    expect(flashOf(container, "s-waiting")).toBeNull()

    ports.push(withActivity(waiting, ["s-working"], "working"))

    // A NEW element, which is the whole point: a tint still fading has to start over rather than
    // carry on where it was.
    await waitFor(() => expect(flashOf(container, "s-working")).not.toBe(first))
    expect(flashOf(container, "s-working")).toBeTruthy()
  })

  // The note is never a label (that is the V2 anti-pattern): the row offers it in its own hover
  // card, and a row without one says just its title there. The native `title` is gone from the
  // row, or Chromium would draw its own grey box on top of the card a moment later.
  it("offers title and note as the row tooltip, and just the title without a note", async () =>
  {
    const mixed = SessionsFixtures.mixed()
    const { container } = await mount({
      ...mixed,
      sessions: mixed.sessions.map((session) => session.sessionId === "s-working"
        ? { ...session, note: "Waiting for the review" }
        : session),
    })

    const noted = container.querySelector("[data-session=\"s-working\"] .jamat-sessions__title")!
    expect(noted.hasAttribute("title")).toBe(false)
    expect(noted.textContent).toBe("Alpha worktree")
    fireEvent.pointerEnter(noted)
    const card = await screen.findByRole("tooltip")
    expect(card.querySelector(".jamat-sessions__tooltip-title")?.textContent).toBe("Alpha worktree")
    expect(card.querySelector(".jamat-sessions__tooltip-note")?.textContent).toBe("Waiting for the review")
    fireEvent.pointerLeave(noted)
    expect(screen.queryByRole("tooltip")).toBeNull()

    const bare = container.querySelector("[data-session=\"s-waiting\"] .jamat-sessions__title")!
    expect(bare.hasAttribute("title")).toBe(false)
    fireEvent.pointerEnter(bare)
    const plain = await screen.findByRole("tooltip")
    expect(plain.querySelector(".jamat-sessions__tooltip-title")?.textContent).toBe("Beta worktree")
    expect(plain.querySelector(".jamat-sessions__tooltip-note")).toBeNull()
  })

  // What the daily view leaves out is what somebody has finished with, not what stopped running.
  it("keeps a finished session out of the tree until the filter asks for it", async () =>
  {
    const { container } = await mount(SessionsFixtures.mixed())
    expect(buttonNamed(container, "Filter").getAttribute("data-active")).toBe("false")
    fireEvent.click(buttonNamed(container, "Filter"))
    fireEvent.click(screen.getByRole("menuitem", { name: "Filter by state" }))
    expect(screen.getByRole("menuitemcheckbox", { name: "Active (unfinished)" }).getAttribute("aria-checked")).toBe("true")
    fireEvent.keyDown(window, { key: "Escape" })
    expect(container.querySelector("[data-session=\"s-done\"]")).toBeNull()
    // A session that ended on its own is unfinished business, so it is in the daily view.
    expect(container.querySelector("[data-session=\"s-ended\"]")).toBeTruthy()

    showAll(container)

    expect(buttonNamed(container, "Filter").getAttribute("data-active")).toBe("true")
    expect(container.querySelector("[data-session=\"s-done\"]")).toBeTruthy()
    filterBy(container, "Filter by state", "Active (unfinished)")
    expect(container.querySelector("[data-session=\"s-done\"]")).toBeNull()
    expect(buttonNamed(container, "Filter").getAttribute("data-active")).toBe("false")
  })

  it("highlights Filter only while any choice or search text differs from the default", async () =>
  {
    const { container } = await mount(SessionsFixtures.mixed())
    for (const [group, choice] of [
      ["Filter by color", "Red"], ["Filter by state", "Question"], ["Filter by type", "Claude"],
    ])
    {
      filterBy(container, group, choice)
      expect(buttonNamed(container, "Filter").getAttribute("data-active")).toBe("true")
      fireEvent.contextMenu(buttonNamed(container, "Filter"))
      expect(buttonNamed(container, "Filter").getAttribute("data-active")).toBe("false")
      expect(container.querySelector("[data-session=\"s-done\"]")).toBeNull()
    }
    const text = screen.getByRole("textbox", { name: "Filter sessions" })
    fireEvent.change(text, { target: { value: "work" } })
    expect(buttonNamed(container, "Filter").getAttribute("data-active")).toBe("true")
    fireEvent.contextMenu(buttonNamed(container, "Filter"))
    expect(text.getAttribute("value")).toBe("")
    expect(buttonNamed(container, "Filter").getAttribute("data-active")).toBe("false")
  })

  /**
   * The verdict decides, and the number never does. A session somebody finished is killed to end it,
   * so its code is whatever the platform gives a killed process; reading the number here is what put
   * a red exit code beside a `completed` pill on one row, two statements contradicting each other.
   */
  it("names how a session ended, and marks only the bad one as bad", async () =>
  {
    const { container } = await mount(SessionsFixtures.mixed())
    showAll(container)

    // `s-ended` in the fixture failed with 1; `s-adhoc-cased` finished, `s-lost` was interrupted.
    expect(exitPillOf(container, "s-ended")?.textContent).toBe("exit 1")
    expect(exitPillOf(container, "s-ended")?.className)
      .toContain("jamat-sessions__pill--exit")
    expect(exitPillOf(container, "s-adhoc-cased")?.textContent).toBe("finished")
    expect(exitPillOf(container, "s-adhoc-cased")?.className)
      .toContain("jamat-sessions__pill--exit-clean")
    // The code is still there for whoever wants it, out of the way of the answer.
    expect(exitPillOf(container, "s-adhoc-cased")?.getAttribute("title")).toBe("exit 0")
    // The class the stylesheet takes it away by while the row is hovered, where the buttons land.
    for (const sessionId of ["s-ended", "s-adhoc-cased"])
      expect(exitPillOf(container, sessionId)?.className).toContain("jamat-sessions__exit")
    // Lost is not ended: `interrupted` is what that row says, and no code was ever part of it.
    expect(exitPillOf(container, "s-lost")).toBeNull()
    expect(container.querySelector("[data-session=\"s-lost\"]")?.textContent).not.toContain("exit")
  })

  /**
   * A session that ended badly with no code at all is still a failure, and the row says the one true
   * thing it can: that nothing was recorded. The verdict is what put it in that column, not the
   * absent number.
   */
  it("says when a session ended with no code recorded at all", async () =>
  {
    const { container } = await mount(SessionsFixtures.setupOutcomes())
    showAll(container)

    expect(exitPillOf(container, "s-failed")?.textContent).toBe("no exit code")
    // Its install session did record one, so the row underneath keeps saying what it was.
    expect(exitPillOf(container, "s-failed-install")?.textContent).toBe("exit 1")
  })

  it("draws every session of the panel in one tree", async () =>
  {
    const { container } = await mount(SessionsFixtures.mixed())

    expect(bodyPartsOf(container)).toEqual(["div"])
    expect(partOf(container, 0).querySelector("[data-session=\"s-working\"]")).toBeTruthy()
    expect(partOf(container, 0).querySelector("[data-session=\"s-tab\"]")).toBeTruthy()
  })

  it.each([
    ["neither direction", false, false, []],
    ["outbound only", true, false, ["Remote"]],
    ["inbound only", false, true, ["Remote connections"]],
    ["both directions", true, true, ["Remote", "Remote connections"]],
  ] as const)(
    "shows remote sections only for connected peers: %s",
    async (_name, outbound, inbound, expected) =>
    {
      const mixed = SessionsFixtures.mixed()
      const { container } = await mount(
        mixed,
        null,
        remoteSnapshot(
          outbound ? [outboundEndpoint(mixed, "endpoint-a")] : [],
          inbound ? [inboundConnection(["s-working"])] : [],
        ),
      )

      expect(sectionNames(container)).toEqual(["Sessions", ...expected])
    },
  )

  /*
   * A remote computer is a PLACE, not a stage of this person's work, so it belongs after every
   * section they composed. Drawn at the end of Sessions it sat above each one of them instead.
   */
  it("draws the remote sections below every section the person composed", async () =>
  {
    const mixed = SessionsFixtures.mixed()
    const { container } = await mount(
      mixed,
      "together",
      remoteSnapshot([outboundEndpoint(mixed, "endpoint-a")]),
      [],
      [],
      [{ key: "session:s-working", group: "automation" }],
      [
        { id: "none", title: "Sessions" },
        { id: "automation", title: "Automation" },
        { id: "pinned", title: "Pinned" },
      ],
    )
    expect(sectionNames(container)).toEqual(["Sessions", "Automation", "Remote"])
  })

  it("draws connected remote computers after the local tree and omits the only endpoint level", async () =>
  {
    const mixed = SessionsFixtures.mixed()
    const { container, onOpenTerminal } = await mount(
      mixed,
      null,
      remoteSnapshot([outboundEndpoint(mixed, "endpoint-a")]),
    )
    expect(sectionNames(container)).toEqual(["Sessions", "Remote"])
    const remote = sectionAfter(container, "Remote")
    expect(remote.textContent).toContain("Office PC")
    expect(remote.textContent).not.toContain("config-endpoint-a")

    fireEvent.click(buttonNamed(remote, "Alpha worktree"))
    expect(onOpenTerminal).toHaveBeenCalledWith(
      { kind: "remote", remoteEndpointId: "endpoint-a", sessionId: "s-working" },
      sessionOf(mixed, "s-working").tabTitle,
      "preview",
    )
  })

  it("draws endpoint rows only when one computer exposes more than one endpoint", async () =>
  {
    const mixed = SessionsFixtures.mixed()
    const { container } = await mount(
      mixed,
      null,
      remoteSnapshot([
        outboundEndpoint(mixed, "endpoint-a"),
        outboundEndpoint(mixed, "endpoint-b"),
      ]),
    )
    const remote = sectionAfter(container, "Remote")
    expect(remote.textContent).toContain("config-endpoint-a (development)")
    expect(remote.textContent).toContain("config-endpoint-b (development)")
  })

  /**
   * The row of a computer this one is connected to. Both items are about that computer and neither
   * is about a session, which is why it is a menu of its own: starting work over there, and the
   * settings card where everything this row cannot say - offline, still dialling, switched off - is
   * read instead.
   */
  it("offers a connected computer a new session and the settings card", async () =>
  {
    const mixed = SessionsFixtures.mixed()
    const { container, onLaunch, onOpenSettings } = await mount(
      mixed,
      null,
      remoteSnapshot([outboundEndpoint(mixed, "endpoint-a")]),
    )

    fireEvent.contextMenu(groupRowLabelled(container, "Office PC"))
    expect(menuTitles()).toEqual(["New session…", "Disconnect", "Connect session…", "Open Remote connections settings"])
    clickMenuItem("New session…")

    // The intent and nothing else: what the launcher makes of it is the launcher's own business.
    expect(onLaunch).toHaveBeenCalledWith({
      purpose: "remote",
      remote: { remoteEndpointId: "endpoint-a", displayName: "Office PC" },
    })

    fireEvent.contextMenu(groupRowLabelled(container, "Office PC"))
    clickMenuItem("Open Remote connections settings")

    // The screen where an offline or switched-off computer is drawn, which the tree never draws.
    expect(onOpenSettings.mock.calls).toEqual([["remoteControlConnections"]])
  })

  /** With two endpoints the computer row names neither, so each endpoint row carries its own. */
  it("names the endpoint the row belongs to when a computer has several", async () =>
  {
    const mixed = SessionsFixtures.mixed()
    const { container, onLaunch } = await mount(
      mixed,
      null,
      remoteSnapshot([
        outboundEndpoint(mixed, "endpoint-a"),
        outboundEndpoint(mixed, "endpoint-b"),
      ]),
    )

    fireEvent.contextMenu(groupRowLabelled(container, "Office PC"))
    expect(document.querySelector(".jamat-tab-menu")).toBeNull()

    fireEvent.contextMenu(groupRowLabelled(container, "config-endpoint-b (development)"))
    clickMenuItem("New session…")

    expect(onLaunch).toHaveBeenCalledWith({
      purpose: "remote",
      remote: { remoteEndpointId: "endpoint-b", displayName: "Office PC" },
    })
  })

  /** An inbound row is another computer's connection TO this one; nothing here starts work on it. */
  it("opens no computer menu on an inbound connection", async () =>
  {
    const mixed = SessionsFixtures.mixed()
    const { container } = await mount(
      mixed,
      null,
      remoteSnapshot([], [inboundConnection(["s-working"])]),
    )

    fireEvent.contextMenu(groupRowLabelled(container, "Controller PC"))

    expect(document.querySelector(".jamat-tab-menu")).toBeNull()
  })

  it("keeps selected sessions visible after a connection drops", async () =>
  {
    const mixed = SessionsFixtures.mixed()
    const offline = outboundEndpoint(mixed, "endpoint-a", {
      status: "offline",
      connectionId: null,
      error: { code: "unavailable", detail: "offline" },
    })
    const { container } = await mount(mixed, null, remoteSnapshot([offline]))

    expect(sectionNames(container)).toEqual(["Sessions", "Remote"])
  })

  it("disconnects one remote session without running its finish action", async () =>
  {
    const mixed = SessionsFixtures.mixed()
    const { container, remoteCalls, onCloseTerminal } = await mount(mixed, null, remoteSnapshot([outboundEndpoint(mixed, "endpoint-a")]))
    showAll(container)
    const remote = sectionAfter(container, "Remote")
    const target = { kind: "remote" as const, remoteEndpointId: "endpoint-a", sessionId: "s-working" }
    const row = remote.querySelector(`[data-session='${TerminalTargetCodec.key(target)}']`)
    if (!row) throw new Error("Remote session row missing")
    fireEvent.contextMenu(row.querySelector(".jamat-sessions__row") ?? row)
    clickMenuItem("Disconnect")
    await waitFor(() => expect(remoteCalls).toEqual(["disconnect:endpoint-a:s-working"]))
    expect(onCloseTerminal).toHaveBeenCalledWith(target)
  })

  it("routes remote rerun and finish through their endpoint and target key", async () =>
  {
    const mixed = SessionsFixtures.mixed()
    const { container, remoteCalls, onCloseTerminal, onRerunTerminal } = await mount(
      mixed,
      null,
      remoteSnapshot([outboundEndpoint(mixed, "endpoint-a")]),
    )
    showAll(container)
    const remote = sectionAfter(container, "Remote")
    const lostKey = TerminalTargetCodec.key({
      kind: "remote", remoteEndpointId: "endpoint-a", sessionId: "s-lost",
    })
    chooseSessionMenuAction(remote, lostKey, "Rerun")
    await waitFor(() => expect(remoteCalls).toContain("reopen:endpoint-a:s-lost"))
    expect(onRerunTerminal).toHaveBeenCalledWith({
      kind: "remote", remoteEndpointId: "endpoint-a", sessionId: "s-lost",
    })

    const workingKey = TerminalTargetCodec.key({
      kind: "remote", remoteEndpointId: "endpoint-a", sessionId: "s-working",
    })
    fireEvent.click(actionNamed(remote, workingKey, "Finish"))
    fireEvent.click(actionNamed(remote, workingKey, "Finish?"))
    await waitFor(() => expect(remoteCalls).toContain("finalize:endpoint-a:s-working"))
    expect(onCloseTerminal).toHaveBeenCalledWith({
      kind: "remote", remoteEndpointId: "endpoint-a", sessionId: "s-working",
    })
  })

  /*
   * The two trees scroll separately, and that is the whole of this view working: sharing the body's
   * one scroller pushed the heading below the fold once the sessions list was long enough, and the
   * only way to the tabs was scrolling past every session.
   */
  /*
   * One scroller, and the column inside it is what holds the tabs at the foot of the panel: the
   * stylesheet gives that column `min-height: 100%` and the heading `margin-top: auto`, so the free
   * space lands between the two lists and runs out exactly when the sessions fill the panel. jsdom
   * lays nothing out, so what is asserted here is the structure those two rules need.
   */
  it("draws one tree as one column", async () =>
  {
    const { container } = await mount(SessionsFixtures.mixed())

    const stack = bodyOf(container).querySelector(".jamat-sessions__stack")
    expect(stack).toBeTruthy()
    expect(bodyOf(container).children).toHaveLength(1)
    expect(bodyPartsOf(container)).toEqual(["div"])
    expect(partOf(container, 0).querySelector("[data-session=\"s-tab\"]")).toBeTruthy()
    expect(partOf(container, 0).querySelector("[data-session=\"s-working\"]")).toBeTruthy()
    expect(buttonNamed(container, "Grouping").getAttribute("title")).toBe("All together")
  })

  it("opens in the arrangement the last run was left in", async () =>
  {
    const { ports, container } = await mount(SessionsFixtures.mixed(), "together")

    await waitFor(() => expect(bodyPartsOf(container))
      .toEqual(["div"]))
    expect(buttonNamed(container, "Grouping").getAttribute("title")).toBe("All together")
    // Restoring is not a change: reading a stored value must not write it straight back.
    expect(ports.savedViews).toEqual([])
  })

  it("groups local and remote sessions by state, keeps filters, and moves a session when its work changes", async () =>
  {
    const source = SessionsFixtures.mixed()
    const remote = { ...source, sessions: [sessionOf(source, "s-waiting")] }
    const { ports, container } = await mount(source, null, remoteSnapshot([outboundEndpoint(remote, "office")]))
    fireEvent.click(buttonNamed(container, "Grouping"))
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "States separated" }))
    expect(ports.savedViews).toEqual(["states"])
    const groups = [...container.querySelectorAll(".jamat-sessions__default-group > section")]
    expect(groups.map((group) => group.getAttribute("aria-label"))).toEqual(["Needs attention", "Idle unread", "Running", "Read"])
    expect(groups[0].querySelectorAll("[data-glyph=\"waiting\"]")).toHaveLength(2)
    expect(groups[0].textContent).toContain("Office PC")
    expect(groups[1].textContent).not.toContain("Office PC")
    expect(groups[2].querySelector("[data-session=\"s-working\"]")).toBeTruthy()
    expect(groups[3].querySelector("[data-session=\"s-tab\"]")).toBeTruthy()
    expect(container.querySelector("[data-session=\"s-done\"]")).toBeNull()

    ports.push({ ...source, revision: source.revision + 1, sessions: source.sessions.map((session) =>
      session.sessionId === "s-working" ? { ...session, activity: "idle" } : session) })
    await waitFor(() => expect(groups[2].querySelector("[data-session=\"s-working\"]")).toBeNull())
    expect(groups[1].querySelector("[data-session=\"s-working\"]")).toBeTruthy()
    filterBy(container, "Filter by type", "Codex")
    expect(container.querySelector("[data-session=\"s-working\"]")).toBeNull()
    expect(groups[0].querySelectorAll("[data-glyph=\"waiting\"]")).toHaveLength(2)
    fireEvent.click(buttonNamed(container, "Grouping"))
    fireEvent.contextMenu(buttonNamed(container, "Grouping"))
    expect(screen.queryByRole("menu", { name: "Session grouping" })).toBeNull()
    expect(bodyPartsOf(container)).toEqual(["div"])
    expect(container.querySelector("[data-session=\"s-working\"]")).toBeNull()
    expect(ports.savedViews).toEqual(["states", "together"])
  })

  it("restores state grouping without writing it back", async () =>
  {
    const { ports, container } = await mount(SessionsFixtures.mixed(), "states")
    expect([...container.querySelectorAll(".jamat-sessions__default-group > section")]
      .map((group) => group.getAttribute("aria-label"))).toEqual(["Needs attention", "Idle unread", "Running", "Read"])
    expect(buttonNamed(container, "Grouping").getAttribute("title")).toBe("States separated")
    expect(ports.savedViews).toEqual([])
  })

  it("moves local and remote idle results from unread to read independently", async () =>
  {
    const source = SessionsFixtures.mixed()
    const working = sessionOf(source, "s-working")
    const initial = { ...source, sessions: [working] }
    const { ports, container, pushRemote, setVisibleTargets } = await mount(initial, "states",
      remoteSnapshot([outboundEndpoint(initial, "office")]))
    const groups = [...container.querySelectorAll(".jamat-sessions__default-group > section")]
    const idle = { ...initial, revision: source.revision + 1, sessions: [{ ...working, activity: "idle" as const }] }
    ports.push(idle)
    pushRemote(remoteSnapshot([outboundEndpoint(idle, "office")], [], 2))
    await waitFor(() => expect(groups[1].querySelectorAll("[data-glyph=\"idle\"]")).toHaveLength(2))
    expect(groups[2].querySelectorAll("[data-session]")).toHaveLength(0)
    expect(groups[3].querySelectorAll("[data-session]")).toHaveLength(0)

    setVisibleTargets(["s-working"])
    expect(groups[1].querySelectorAll("[data-glyph=\"idle\"]")).toHaveLength(1)
    expect(groups[1].textContent).toContain("Office PC")
    expect(groups[3].querySelector("[data-session=\"s-working\"]")).toBeTruthy()

    setVisibleTargets([TerminalTargetCodec.key({ kind: "remote", remoteEndpointId: "office", sessionId: "s-working" })])
    expect(groups[1].querySelectorAll("[data-session]")).toHaveLength(0)
    expect(groups[3].querySelectorAll("[data-glyph=\"idle\"]")).toHaveLength(2)
  })

  /**
   * A project node keeps its id wherever it is drawn, because it is the same project: folding it
   * away is a statement about that project rather than about the section it happens to be in.
   */
  it("folds a project away, and takes every session of it with it", async () =>
  {
    const { container } = await mount(SessionsFixtures.mixed())
    expect(partOf(container, 0).querySelector("[data-session=\"s-tab\"]")).toBeTruthy()

    fireEvent.click(twistyNamed(partOf(container, 0), "AppJamatV3"))

    expect(container.querySelector("[data-session=\"s-working\"]")).toBeNull()
    expect(container.querySelector("[data-session=\"s-tab\"]")).toBeNull()
    // And nothing else folded with it: this is one project, not the whole tree.
    expect(container.querySelector("[data-session=\"s-ended\"]")).toBeTruthy()
  })

  /**
   * A folded group is where a question goes unanswered for an hour. The session that starts waiting
   * opens whatever it is folded inside, and only then: the person may fold it straight back while
   * the question stands, and the next tick leaves it folded.
   */
  it("opens a folded project when a session inside it starts waiting for an answer", async () =>
  {
    const { container, ports } = await mount(SessionsFixtures.mixed())
    fireEvent.click(twistyNamed(partOf(container, 0), "AppJamatV3"))
    expect(container.querySelector("[data-session=\"s-working\"]")).toBeNull()

    await act(() =>
    {
      ports.push(withActivity(SessionsFixtures.mixed(), ["s-working"], "waiting"))
return Promise.resolve()
    })

    await waitFor(() => expect(container.querySelector("[data-session=\"s-working\"]")).toBeTruthy())
    fireEvent.click(twistyNamed(partOf(container, 0), "AppJamatV3"))
    await act(() =>
    {
      ports.push(withActivity(SessionsFixtures.mixed(), ["s-working"], "waiting"))
return Promise.resolve()
    })
    expect(container.querySelector("[data-session=\"s-working\"]")).toBeNull()
  })

  /**
   * A project name is read far more often than it is folded away, and the two used to be the same
   * control: a click aimed at the row, or one pixel wide of the launch button, took the sessions
   * under it off the screen. The arrow folds; everything beside it is text.
   */
  it("leaves a project open when its name is clicked", async () =>
  {
    const { container } = await mount(SessionsFixtures.mixed())

    fireEvent.click(groupNamed(partOf(container, 0), "AppJamatV3"))

    expect(container.querySelector("[data-session=\"s-working\"]")).toBeTruthy()
    expect(twistyNamed(partOf(container, 0), "AppJamatV3").getAttribute("aria-expanded"))
      .toBe("true")
  })

  /** Secondary operations belong to the row menu; the row itself carries only its primary Finish. */
  it("draws only Finish inline and leaves a dead session with no finalize action clean", async () =>
  {
    const { container } = await mount(SessionsFixtures.mixed())

    expect(labelsOf(container, "s-working")).toEqual(["Finish"])
    expect(labelsOf(container, "s-lost")).toEqual([])
    expect(labelsOf(container, "s-ended")).toEqual([])
  })

  /**
   * What Finish is to a running session, Close is to a finished one: the row it is read from is the
   * row it is put away from. It closes the TAB and nothing else - the record stays where the
   * archive can find it, which is what Remove in the menu is for.
   */
  it("closes the tab of a completed session from its own row", async () =>
  {
    const { container, onCloseTerminal, setOpenTargets } = await mount(SessionsFixtures.mixed())
    setOpenTargets(["s-done"])

    await waitFor(() => expect(labelsOf(container, "s-done")).toEqual(["Close", "End session"]))
    fireEvent.click(actionNamed(container, "s-done", "Close"))

    expect(onCloseTerminal).toHaveBeenCalledWith({ kind: "local", sessionId: "s-done" })
    // One click, unlike Finish: nothing is stopped and nothing is lost, so nothing is asked twice.
    expect(onCloseTerminal).toHaveBeenCalledTimes(1)
  })

  /**
   * Drawn on every completed row rather than only on the ones with a tab, so the buttons beside it
   * do not move under the pointer as tabs come and go. A dead button says what it is waiting for.
   */
  it("keeps a dead Close on a completed session whose tab is already gone", async () =>
  {
    const { container, onCloseTerminal } = await mount(SessionsFixtures.mixed())
    showAll(container)

    const close = actionNamed(container, "s-done", "Close") as HTMLButtonElement
    expect(close.disabled).toBe(true)
    expect(close.title).toBe("This session has no tab open")

    fireEvent.click(close)

    expect(onCloseTerminal).not.toHaveBeenCalled()
    // And no row the person has not finished grows one.
    expect(labelsOf(container, "s-ended")).toEqual([])
  })

  it("needs a second click before it finishes a session", async () =>
  {
    const snapshot = SessionsFixtures.mixed()
    delete sessionOf(snapshot, "s-working").worktree
    const { ports, container } = await mount(snapshot)

    fireEvent.click(actionNamed(container, "s-working", "Finish"))
    expect(ports.calls).toEqual([])

    fireEvent.click(actionNamed(container, "s-working", "Finish?"))

    expect(ports.calls).toEqual(["finishMain:s-working"])
  })

  it("keeps a running session with changes of its own and opens its Session actions", async () =>
  {
    const opened = vi.spyOn(AppControl, "call").mockResolvedValue({ ok: true, value: { ok: true, value: {} } } as never)
    const snapshot = SessionsFixtures.mixed()
    delete sessionOf(snapshot, "s-working").worktree
    const { ports, container, onCloseTerminal } = await mount(snapshot)
    ports.mainOutcome = "choose"

    fireEvent.click(actionNamed(container, "s-working", "Finish"))
    fireEvent.click(actionNamed(container, "s-working", "Finish?"))

    await waitFor(() => expect(opened).toHaveBeenCalledWith("sessionTasks.openWorkflow", { sessionId: "s-working" }))
    expect(ports.calls).toEqual(["finishMain:s-working"])
    expect(onCloseTerminal).not.toHaveBeenCalled()
  })

  it("offers Remove inline for a finished session without a completed mark or open tab", async () =>
  {
    const snapshot = SessionsFixtures.mixed()
    const finished = sessionOf(snapshot, "s-done")
    delete finished.completed
    finished.project = { kind: "adHoc", path: "C:/Projects/ApplicationsAi" }
    const { ports, container, onCloseTerminal } = await mount({ ...snapshot, sessions: [finished] })

    expect(labelsOf(container, "s-done")).toEqual(["End session"])
    fireEvent.click(actionNamed(container, "s-done", "End session"))
    expect(ports.calls).toEqual([])
    fireEvent.click(actionNamed(container, "s-done", "End session?"))

    await waitFor(() => expect(ports.calls).toEqual(["remove:s-done"]))
    expect(onCloseTerminal).toHaveBeenCalledWith({ kind: "local", sessionId: "s-done" })
  })

  it("names the worktree on the armed End session of an SVN worktree session", async () =>
  {
    const snapshot = SessionsFixtures.mixed()
    const finished = sessionOf(snapshot, "s-done")
    delete finished.completed
    finished.worktree = {
      worktreePath: "C:/Projects/App/.worktrees/014-fix",
      branch: "http://svn.local/applications/App",
      baseCommit: "r41",
      kind: "svn",
      choices: ["keep", "discard"],
      diff: null,
      baseMoved: false,
    }
    const { ports, container } = await mount({ ...snapshot, sessions: [finished] })

    fireEvent.click(actionNamed(container, "s-done", "End session"))
    fireEvent.click(actionNamed(container, "s-done", "End & clean worktree?"))

    await waitFor(() => expect(ports.calls).toEqual(["remove:s-done"]))
  })

  it("drops an armed live Finish when the committed session stops", async () =>
  {
    const snapshot = SessionsFixtures.mixed()
    delete sessionOf(snapshot, "s-working").worktree
    const { ports, container } = await mount(snapshot)

    fireEvent.click(actionNamed(container, "s-working", "Finish"))
    expect(actionNamed(container, "s-working", "Finish?").textContent).toBe("Finish?")

    const ended = settled(snapshot, "s-working", "ended", "finished")
    ports.push(ended)
    await waitFor(() => expect(labelsOf(container, "s-working")).toEqual([]))

    ports.push({ ...snapshot, revision: ended.revision + 1 })
    await waitFor(() => expect(labelsOf(container, "s-working")[0]).toBe("Finish"))
    fireEvent.click(actionNamed(container, "s-working", "Finish"))

    expect(ports.calls).toEqual([])
    expect(actionNamed(container, "s-working", "Finish?").textContent).toBe("Finish?")
  })

  it("drops an armed Remove across a full rerun lifecycle", async () =>
  {
    const snapshot = SessionsFixtures.stoppedWorktree()
    const { ports, container } = await mount(snapshot)
    showAll(container)

    chooseSessionMenuAction(container, "s-dirty", "End session…")
    expect(actionNamed(container, "s-dirty", "End session?").textContent).toBe("End session?")

    const rerun: SessionsSnapshot = {
      ...snapshot,
      revision: snapshot.revision + 1,
      sessions: snapshot.sessions.map((session) => session.sessionId !== "s-dirty"
        ? session
        : {
            ...session,
            life: "live",
            outcome: undefined,
            activity: "working",
            admits: ["finalize", "restart", "remove"],
            endedAt: undefined,
            exitCode: undefined,
          }),
    }
    ports.push(rerun)
    await waitFor(() => expect(labelsOf(container, "s-dirty")).toEqual(["Finish"]))

    ports.push(settled(rerun, "s-dirty", "ended", "finished"))
    await waitFor(() => expect(labelsOf(container, "s-dirty"))
      .toEqual(["Finish…"]))

    chooseSessionMenuAction(container, "s-dirty", "End session…")
    expect(ports.calls).toEqual([])
    expect(actionNamed(container, "s-dirty", "End session?").textContent).toBe("End session?")
  })

  // The tab was the only place that session was visible, and there is nothing left in it to read.
  it("takes the session terminal with the stop, and only when the stop was accepted", async () =>
  {
    const snapshot = SessionsFixtures.mixed()
    delete sessionOf(snapshot, "s-working").worktree
    const { ports, onCloseTerminal, container } = await mount(snapshot)

    fireEvent.click(actionNamed(container, "s-working", "Finish"))
    fireEvent.click(actionNamed(container, "s-working", "Finish?"))

    await waitFor(() => expect(onCloseTerminal)
      .toHaveBeenCalledWith({ kind: "local", sessionId: "s-working" }))

    ports.answer = { ok: true, value: { ok: false, code: "op-rejected", detail: "already gone" } }
    fireEvent.click(actionNamed(container, "s-shell", "Finish"))
    fireEvent.click(actionNamed(container, "s-shell", "Finish?"))

    await waitFor(() => expect(container.textContent).toContain("already gone"))
    expect(onCloseTerminal).toHaveBeenCalledTimes(1)
  })

  it("opens Session actions for a Git worktree without a Finish dialog", async () =>
  {
    const sent = vi.spyOn(AppControl, "sessionsDone").mockResolvedValue({ ok: true, value: { ok: true, value: {} } } as never)
    const opened = vi.spyOn(AppControl, "call").mockResolvedValue({ ok: true, value: { ok: true, value: {} } } as never)
    const { ports, onCloseTerminal, onFinalizeAsk, container } = await mount(SessionsFixtures.stoppedWorktree())
    showAll(container)
    fireEvent.click(actionNamed(container, "s-dirty", "Finish…"))
    // A stray click starts no commit: the first click only arms the button.
    expect(sent).not.toHaveBeenCalled()
    expect(opened).not.toHaveBeenCalled()
    fireEvent.click(actionNamed(container, "s-dirty", "Finish?"))
    expect(onFinalizeAsk).not.toHaveBeenCalled()
    expect(sent).toHaveBeenCalledWith("sessions.finishWorktree", { session: AppControl.sessionOf("s-dirty"), choice: "commit" })
    await waitFor(() => expect(opened).toHaveBeenCalledWith("sessionTasks.openWorkflow", { sessionId: "s-dirty" }))
    expect(ports.calls).toEqual([])
    expect(onCloseTerminal).not.toHaveBeenCalled()
  })

  // UI01: the tab's Finish is handed to the row, so both start the very same Finish.
  it("starts the row Finish when a tab asks for it", async () =>
  {
    const sent = vi.spyOn(AppControl, "sessionsDone").mockResolvedValue({ ok: true, value: { ok: true, value: {} } } as never)
    const opened = vi.spyOn(AppControl, "call").mockResolvedValue({ ok: true, value: { ok: true, value: {} } } as never)
    const { finishRequests, onFinalizeAsk } = await mount(SessionsFixtures.stoppedWorktree())
    let taken = false
    act(() => { taken = finishRequests.request("s-dirty") })

    expect(taken).toBe(true)
    expect(onFinalizeAsk).not.toHaveBeenCalled()
    expect(sent).toHaveBeenCalledWith("sessions.finishWorktree", { session: AppControl.sessionOf("s-dirty"), choice: "commit" })
    await waitFor(() => expect(opened).toHaveBeenCalledWith("sessionTasks.openWorkflow", { sessionId: "s-dirty" }))
    // A session the tree draws no row for is not taken, so the tab can say so.
    expect(finishRequests.request("no-such-session")).toBe(false)
  })

  // AiAssistant #11: "064 ... is waiting for 020 (i11). Finish anyway?" stood above the tree, though Finish only opened Session actions.
  it("asks nothing about live children when Finish only opens the Session actions of a live SVN worktree", async () =>
  {
    const opened = vi.spyOn(AppControl, "call").mockResolvedValue({ ok: true, value: { ok: true, value: {} } } as never)
    const source = SessionsFixtures.svnWorktrees()
    const svn = source.sessions.find((session) => session.sessionId === "s-svn" && session.worktree !== undefined)!
    const parent: SessionInfo = { ...svn, sessionId: "p-svn", title: "064 - parent", life: "live", activity: "waiting", outcome: undefined,
      endedAt: undefined, exitCode: undefined, admits: ["newBeside", "fork", "restart", "compact", "finalize"], worktree: { ...svn.worktree!, liveFinish: true } }
    const child: SessionInfo = { ...parent, sessionId: "c-020", title: "020-i11 - child", worktree: undefined,
      parent: { sessionId: "p-svn", kind: "worktree", sameProject: true } }
    const { container, onFinalizeAsk } = await mount({ ...source, sessions: [parent, child] })
    render(<SessionAskView sessionId="p-svn" />)
    showAll(container)

    fireEvent.click(actionNamed(container, "p-svn", "Finish…"))
    expect(opened).toHaveBeenCalledWith("sessionTasks.openWorkflow", { sessionId: "p-svn" })
    expect(document.querySelector("[aria-label=\"Live child sessions\"]")).toBeNull()
    expect(onFinalizeAsk).not.toHaveBeenCalled()
  })

  it("opens Session actions for an SVN worktree without a Finish dialog", async () =>
  {
    const sent = vi.spyOn(AppControl, "sessionsDone").mockResolvedValue({ ok: true, value: { ok: true, value: {} } } as never)
    const opened = vi.spyOn(AppControl, "call").mockResolvedValue({ ok: true, value: { ok: true, value: {} } } as never)
    const snapshot = SessionsFixtures.svnWorktrees()
    snapshot.sessions = snapshot.sessions.map((session) => session.sessionId !== "s-svn" || session.worktree === undefined ? session : {
      ...session, life: "live", activity: "waiting", outcome: undefined, endedAt: undefined, exitCode: undefined,
      admits: ["newBeside", "fork", "restart", "compact", "finalize"],
      worktree: { ...session.worktree, liveFinish: true },
    })
    const automation = [{ key: SessionsGroupsState.sessionKeyOf({ kind: "local", sessionId: "s-svn" }), group: "automation" }]
    const { ports, onCloseTerminal, onFinalizeAsk, container } = await mount(snapshot, null, undefined, [], [], automation)
    showAll(container)

    expect(labelsOf(container, "s-svn")[0]).toBe("Finish…")
    // Session actions offer Commit & merge and Discard; Finish… itself starts nothing.
    fireEvent.click(actionNamed(container, "s-svn", "Finish…"))

    expect(onFinalizeAsk).not.toHaveBeenCalled()
    expect(sent).not.toHaveBeenCalled()
    expect(opened).toHaveBeenCalledWith("sessionTasks.openWorkflow", { sessionId: "s-svn" })
    expect(labelsOf(container, "s-svn")).not.toContain("Finish?")
    expect(ports.savedGroups).toEqual(automation)
    expect(ports.calls).toEqual([])
    expect(onCloseTerminal).not.toHaveBeenCalled()
  })

  // Worker-agent 032: the Finish answer waits for its first step, and Session actions opened only after it.
  it("opens Session actions of an SVN worktree at once, without starting a Finish", async () =>
  {
    const sent = vi.spyOn(AppControl, "sessionsDone").mockReturnValue(new Promise(() => {}))
    const opened = vi.spyOn(AppControl, "call").mockResolvedValue({ ok: true, value: { ok: true, value: {} } } as never)
    const snapshot = SessionsFixtures.svnWorktrees()
    snapshot.sessions = snapshot.sessions.map((session) => session.sessionId !== "s-svn" || session.worktree === undefined ? session : {
      ...session, life: "live", activity: "waiting", outcome: undefined, endedAt: undefined, exitCode: undefined,
      admits: ["newBeside", "fork", "restart", "compact", "finalize"],
      worktree: { ...session.worktree, liveFinish: true },
    })
    const { container } = await mount(snapshot)
    showAll(container)

    fireEvent.click(actionNamed(container, "s-svn", "Finish…"))

    expect(opened).toHaveBeenCalledWith("sessionTasks.openWorkflow", { sessionId: "s-svn" })
    expect(sent).not.toHaveBeenCalled()
  })

  // UA1-J07-1: an application still running from the last validation of a kept worktree held Finish… silently.
  it("brings Session actions of a kept SVN worktree forward while a requested run still runs, preparing nothing itself", async () =>
  {
    const sent = vi.spyOn(AppControl, "sessionsDone").mockResolvedValue({ ok: true, value: { ok: true, value: {} } } as never)
    const opened = vi.spyOn(AppControl, "call").mockResolvedValue({ ok: true, value: { ok: true, value: {} } } as never)
    const snapshot = SessionsFixtures.svnWorktrees()
    snapshot.sessions = snapshot.sessions.map((session) => session.sessionId !== "s-svn" || session.worktree === undefined ? session : {
      ...session, life: "live", activity: "waiting", outcome: undefined, endedAt: undefined, exitCode: undefined,
      admits: ["newBeside", "fork", "restart", "compact", "finalize"],
      worktree: { ...session.worktree, liveFinish: true },
      actions: { sections: [
        { kind: "finish", workflowId: "ended:5", title: "Finish of Svn worktree", badge: "partial", summary: "partial", open: false, rounds: [], actions: [] },
        { kind: "script", workflowId: "script:v1", title: "Worktree validation", badge: "running", summary: "Worktree validation", open: true, rounds: [],
          actions: [{ id: "stop-run", label: "Stop", primary: false, runId: "v1" }] },
      ] },
    })
    const { onFinalizeAsk, container } = await mount(snapshot)
    showAll(container)

    fireEvent.click(actionNamed(container, "s-svn", "Finish…"))

    expect(onFinalizeAsk).not.toHaveBeenCalled()
    expect(sent).not.toHaveBeenCalled()
    expect(opened).toHaveBeenCalledWith("sessionTasks.openWorkflow", { sessionId: "s-svn" })
  })

  it.each(["shell", "agent"] as const)("opens Keep and Discard without a Prepare press when an ended %s worktree cannot prepare", async (kind) =>
  {
    const sent = vi.spyOn(AppControl, "sessionsDone").mockResolvedValue({ ok: true, value: { ok: true, value: {} } } as never)
    const opened = vi.spyOn(AppControl, "call").mockResolvedValue({ ok: true, value: { ok: true, value: {} } } as never)
    const snapshot = SessionsFixtures.svnWorktrees()
    const session = sessionOf(snapshot, "s-svn")
    session.kind = kind
    session.life = "ended"
    session.admits = ["restart", "finalize", "remove", "discardWorktree"]
    session.worktree = { ...session.worktree!, choices: ["keep", "discard"] }
    if (kind === "shell") delete session.agent
    const { container, onFinalizeAsk, onCloseTerminal } = await mount(SessionsFixtures.present(snapshot))
    showAll(container)

    fireEvent.click(actionNamed(container, "s-svn", "Finish…"))

    await waitFor(() => expect(onFinalizeAsk).toHaveBeenCalledOnce())
    expect((onFinalizeAsk.mock.calls[0][0] as { questions: { question: { choices: { id: string }[] } }[] }).questions[0].question.choices.map((choice) => choice.id))
      .toEqual(["keep", "discard"])
    expect(sent).not.toHaveBeenCalled()
    expect(opened).not.toHaveBeenCalled()
    expect(onCloseTerminal).not.toHaveBeenCalled()
    expect(container.querySelector(".jamat-sessions__error")).toBeNull()
    fireEvent.contextMenu(rowOf(container, "s-svn"))
    expect(new ContextMenuReading(".jamat-tab-menu").childrenOf("Show")).toContain("Session actions")
  })

  it("answers a never-started refusal to a stale Prepare with the dialog and leaves no notice behind", async () =>
  {
    const sent = vi.spyOn(AppControl, "sessionsDone").mockResolvedValue({
      ok: true, value: { ok: false, code: "never-started", detail: "No agent start was recorded. Nothing to land." },
    } as never)
    const opened = vi.spyOn(AppControl, "call").mockResolvedValue({ ok: true, value: { ok: true, value: {} } } as never)
    const snapshot = SessionsFixtures.svnWorktrees()
    const session = sessionOf(snapshot, "s-svn")
    session.kind = "shell"
    session.admits = ["restart", "finalize", "remove", "discardWorktree"]
    delete session.agent
    const { container, onFinalizeAsk } = await mount(SessionsFixtures.present(snapshot))
    showAll(container)

    fireEvent.click(actionNamed(container, "s-svn", "Finish…"))
    fireEvent.click(actionNamed(container, "s-svn", "Finish?"))

    await waitFor(() => expect(onFinalizeAsk).toHaveBeenCalledOnce())
    await waitFor(() => expect(labelsOf(container, "s-svn")).toContain("Finish…"))
    expect(sent).toHaveBeenCalledOnce()
    // Session actions open with the press, before the refusal is known; the dialog then asks over them.
    expect(opened).toHaveBeenCalledWith("sessionTasks.openWorkflow", { sessionId: "s-svn" })
    expect(container.textContent).not.toContain("No agent start was recorded")
  })

  it("says on the row that a Finish waits for the person, and why", async () =>
  {
    const snapshot = SessionsFixtures.svnWorktrees()
    snapshot.sessions = snapshot.sessions.map((session) => session.sessionId !== "s-svn" ? session : {
      ...session,
      svnAction: { kind: "finish", stage: "checks", needs: "the check tests failed (exit 1)", needsKind: "check-failed", review: null },
    })
    const { container } = await mount(snapshot)
    showAll(container)

    const mark = rowOf(container, "s-svn").querySelector("[data-finish-needs=\"true\"]")
    expect(mark?.textContent).toBe("finish waits for you")
    expect(mark?.getAttribute("title")).toBe("the check tests failed (exit 1)")
  })

  it("reads the workflow badge on the mark of a waiting action, and its click and Finish… open the workflow", async () =>
  {
    const snapshot = SessionsFixtures.svnWorktrees()
    snapshot.sessions = snapshot.sessions.map((session) => session.sessionId !== "s-svn" ? session : {
      ...session,
      svnAction: { kind: "finish", stage: "updating", needs: "tree or property conflicts after the update: docs", needsKind: "conflict", review: null },
      workflow: { kind: "finish", workflowId: "a1", title: "Finish of Svn worktree", badge: "conflicts need you",
        summary: "Waits for you: tree or property conflicts after the update: docs", open: true, rounds: [], actions: [] },
    })
    const { container, onFinalizeAsk, control } = await mount(snapshot)
    control.on("sessionTasks.openWorkflow", { ok: true, value: { panelId: "terminal:s-svn" } })
    showAll(container)

    const mark = rowOf(container, "s-svn").querySelector("[data-finish-needs=\"true\"]")
    expect(mark?.textContent).toBe("conflicts need you")
    expect(mark?.getAttribute("title")).toBe("tree or property conflicts after the update: docs")
    fireEvent.click(mark!)
    await waitFor(() => expect(control.bodiesOf("sessionTasks.openWorkflow")).toEqual([{ sessionId: "s-svn" }]))

    expect(labelsOf(container, "s-svn")).toContain("Finish…")
    fireEvent.click(actionNamed(container, "s-svn", "Finish…"))
    await waitFor(() => expect(control.bodiesOf("sessionTasks.openWorkflow")).toHaveLength(2))
    expect(onFinalizeAsk).not.toHaveBeenCalled()
  })

  it("restores stopped Finish after an armed Remove is cancelled", async () =>
  {
    const sent = vi.spyOn(AppControl, "sessionsDone").mockResolvedValue({ ok: true, value: { ok: true, value: {} } } as never)
    const { ports, onFinalizeAsk, container } = await mount(SessionsFixtures.stoppedWorktree())
    showAll(container)

    chooseSessionMenuAction(container, "s-dirty", "End session…")
    expect(actionNamed(container, "s-dirty", "End session?").textContent).toBe("End session?")

    fireEvent.click(rowOf(container, "s-dirty"))
    expect(labelsOf(container, "s-dirty")).toEqual(["Finish…"])
    fireEvent.click(actionNamed(container, "s-dirty", "Finish…"))
    fireEvent.click(actionNamed(container, "s-dirty", "Finish?"))

    expect(onFinalizeAsk).not.toHaveBeenCalled()
    expect(sent).toHaveBeenCalledWith("sessions.finishWorktree", { session: AppControl.sessionOf("s-dirty"), choice: "commit" })
    expect(labelsOf(container, "s-dirty")).toEqual(["Finish…"])
    expect(ports.calls).toEqual([])
  })

  it("offers failed-install discard through Finish only on the local tree", async () =>
  {
    const sent = vi.spyOn(AppControl, "sessionsDone").mockResolvedValue({ ok: true, value: { ok: true, value: {} } } as never)
    const snapshot = SessionsFixtures.setupOutcomes()
    const { container, onFinalizeAsk } = await mount(
      snapshot,
      null,
      remoteSnapshot([outboundEndpoint(snapshot, "endpoint-a")]),
    )
    showAll(container)

    expect(labelsOf(container, "s-failed")).toEqual(["Finish…"])
    fireEvent.click(actionNamed(container, "s-failed", "Finish…"))
    fireEvent.click(actionNamed(container, "s-failed", "Finish?"))
    expect(onFinalizeAsk).not.toHaveBeenCalled()
    expect(sent).toHaveBeenCalledWith("sessions.finishWorktree", { session: AppControl.sessionOf("s-failed"), choice: "commit" })

    const remote = sectionAfter(container, "Remote")
    const remoteKey = TerminalTargetCodec.key({
      kind: "remote", remoteEndpointId: "endpoint-a", sessionId: "s-failed",
    })
    expect(labelsOf(remote, remoteKey)).toEqual([])
  })

  it("opens a remote merge dialog without a discard choice or remote operation", async () =>
  {
    const snapshot = SessionsFixtures.stoppedWorktree()
    const { container, onFinalizeAsk, remoteCalls } = await mount(
      snapshot,
      null,
      remoteSnapshot([outboundEndpoint(snapshot, "endpoint-a")]),
    )
    showAll(container)
    const remote = sectionAfter(container, "Remote")
    const remoteKey = TerminalTargetCodec.key({
      kind: "remote", remoteEndpointId: "endpoint-a", sessionId: "s-dirty",
    })

    expect(labelsOf(remote, remoteKey)).toEqual(["Finish…"])
    fireEvent.click(actionNamed(remote, remoteKey, "Finish…"))

    expect(onFinalizeAsk).toHaveBeenCalledTimes(1)
    const ask = onFinalizeAsk.mock.calls[0]?.[0] as { questions: { question: { choices: { id: string }[] } }[] }
    expect(ask).toMatchObject({
      target: { kind: "remote", remoteEndpointId: "endpoint-a", sessionId: "s-dirty" },
      scope: "remote",
    })
    expect(ask.questions[0].question.choices.map((choice) => choice.id))
      .toEqual(["merge", "keep"])
    expect(remoteCalls).toEqual([])
  })

  it("routes Finish from an open remote menu through the current ended snapshot", async () =>
  {
    const snapshot = SessionsFixtures.mixed()
    const { container, onFinalizeAsk, remoteCalls, pushRemote } = await mount(
      snapshot,
      null,
      remoteSnapshot([outboundEndpoint(snapshot, "endpoint-a")]),
    )
    showAll(container)
    const remote = sectionAfter(container, "Remote")
    const targetKey = TerminalTargetCodec.key({
      kind: "remote", remoteEndpointId: "endpoint-a", sessionId: "s-working",
    })
    fireEvent.contextMenu(rowOf(remote, targetKey))

    const ended = settled(snapshot, "s-working", "ended", "finished")
    pushRemote(remoteSnapshot([outboundEndpoint(ended, "endpoint-a")], [], 2))
    await waitFor(() => expect(labelsOf(remote, targetKey)[0]).toBe("Finish…"))
    clickMenuItem("Finish")

    expect(onFinalizeAsk).toHaveBeenCalledOnce()
    expect(onFinalizeAsk).toHaveBeenCalledWith(expect.objectContaining({
      target: { kind: "remote", remoteEndpointId: "endpoint-a", sessionId: "s-working" },
      scope: "remote",
    }))
    expect(remoteCalls).toEqual([])
  })

  describe("peer stop then ask", () =>
  {
    it("blocks a remote menu duplicate without reopening its terminal while waiting", async () =>
    {
      const snapshot = SessionsFixtures.mixed()
      const { container, remoteCalls, onOpenTerminal } = await mount(
        snapshot,
        null,
        remoteSnapshot([outboundEndpoint(snapshot, "endpoint-a")]),
      )
      showAll(container)
      const remote = sectionAfter(container, "Remote")
      const targetKey = TerminalTargetCodec.key({
        kind: "remote", remoteEndpointId: "endpoint-a", sessionId: "s-working",
      })

      confirmFinish(remote, targetKey)
      await waitFor(() => expect(remoteCalls).toEqual(["finalize:endpoint-a:s-working"]))
      await waitFor(() => expect((actionNamed(
        remote,
        targetKey,
        "Finish",
      ) as HTMLButtonElement).disabled).toBe(true))
      const openCalls = onOpenTerminal.mock.calls.length

      fireEvent.contextMenu(rowOf(remote, targetKey))
      clickMenuItem("Finish")

      expect(remoteCalls).toEqual(["finalize:endpoint-a:s-working"])
      expect(onOpenTerminal).toHaveBeenCalledTimes(openCalls)
    })

    it("clears a settled wait whose fresh catalog has no question", async () =>
    {
      const snapshot = SessionsFixtures.mixed()
      const { ports, container, onFinalizeAsk } = await mount(snapshot)
      confirmFinish(container, "s-shell")
      await waitFor(() => expect((actionNamed(
        container,
        "s-shell",
        "Finish",
      ) as HTMLButtonElement).disabled).toBe(true))

      const ended = settled(snapshot, "s-shell", "ended", "finished")
      ports.push(ended)
      await waitFor(() => expect(labelsOf(container, "s-shell")).toEqual([]))
      const worktree = sessionOf(snapshot, "s-working").worktree
      if (worktree === undefined) throw new Error("The fixture has no worktree to add")
      ports.push({
        ...ended,
        revision: ended.revision + 1,
        sessions: ended.sessions.map((session) => session.sessionId !== "s-shell"
          ? session
          : { ...session, worktree, admits: [...session.admits, "discardWorktree"] }),
      })
      await waitFor(() => expect(labelsOf(container, "s-shell")[0]).toBe("Finish…"))

      expect(onFinalizeAsk).not.toHaveBeenCalled()
    })

    it("keeps a remote wait through a null payload and opens a remote ask when it settles", async () =>
    {
      const snapshot = SessionsFixtures.mixed()
      const initialRemote = remoteSnapshot([outboundEndpoint(snapshot, "endpoint-a")])
      const { container, remoteCalls, onCloseTerminal, onFinalizeAsk, pushRemote } =
        await mount(snapshot, null, initialRemote)
      showAll(container)
      const remote = sectionAfter(container, "Remote")
      const target = {
        kind: "remote" as const,
        remoteEndpointId: "endpoint-a",
        sessionId: "s-working",
      }
      const targetKey = TerminalTargetCodec.key(target)

      confirmFinish(remote, targetKey)
      await waitFor(() => expect(remoteCalls).toEqual(["finalize:endpoint-a:s-working"]))
      await waitFor(() => expect(onCloseTerminal).toHaveBeenCalledWith(target))
      await waitFor(() => expect((actionNamed(
        remote,
        targetKey,
        "Finish",
      ) as HTMLButtonElement).disabled).toBe(true))
      pushRemote(remoteSnapshot(
        [outboundEndpoint(snapshot, "endpoint-a", { sessions: null })],
        [],
        2,
      ))
      expect(onFinalizeAsk).not.toHaveBeenCalled()

      const ended = settled(snapshot, "s-working", "ended", "finished")
      pushRemote(remoteSnapshot([outboundEndpoint(ended, "endpoint-a")], [], 3))

      await waitFor(() => expect(onFinalizeAsk).toHaveBeenCalledTimes(1))
      const ask = onFinalizeAsk.mock.calls[0]?.[0] as { questions: { question: { choices: { id: string }[] } }[] }
      expect(ask).toMatchObject({ target, scope: "remote" })
      expect(ask.questions[0].question.choices.map((choice) => choice.id))
        .toEqual(["merge", "keep"])
    })

    it("drops a remote wait when its endpoint disconnects", async () =>
    {
      const snapshot = SessionsFixtures.mixed()
      const { container, onFinalizeAsk, pushRemote } = await mount(
        snapshot,
        null,
        remoteSnapshot([outboundEndpoint(snapshot, "endpoint-a")]),
      )
      showAll(container)
      const remote = sectionAfter(container, "Remote")
      const targetKey = TerminalTargetCodec.key({
        kind: "remote", remoteEndpointId: "endpoint-a", sessionId: "s-working",
      })
      confirmFinish(remote, targetKey)
      await waitFor(() => expect((actionNamed(
        remote,
        targetKey,
        "Finish",
      ) as HTMLButtonElement).disabled).toBe(true))

      pushRemote(remoteSnapshot([outboundEndpoint(snapshot, "endpoint-a", {
        status: "offline",
        connectionId: null,
      })], [], 2))
      await waitFor(() => expect(container.querySelector(".jamat-sessions__remote-status--offline")).not.toBeNull())
      const ended = settled(snapshot, "s-working", "ended", "finished")
      pushRemote(remoteSnapshot([outboundEndpoint(ended, "endpoint-a")], [], 3))
      await waitFor(() => expect(sectionNames(container)).toEqual(["Sessions", "Remote"]))

      expect(onFinalizeAsk).not.toHaveBeenCalled()
    })

    it("owns no wait after the tree unmounts", async () =>
    {
      const snapshot = SessionsFixtures.mixed()
      const { ports, container, onCloseTerminal, onFinalizeAsk, unmount } = await mount(snapshot)
      confirmFinish(container, "s-shell")
      await waitFor(() => expect(ports.calls).toEqual(["finishMain:s-shell"]))
      await waitFor(() => expect(onCloseTerminal).toHaveBeenCalledWith({
        kind: "local", sessionId: "s-shell",
      }))

      unmount()
      ports.push(settled(snapshot, "s-shell", "ended", "finished"))
      await Promise.resolve()

      expect(onFinalizeAsk).not.toHaveBeenCalled()
    })
  })

  /** A stopped session is not a crashed one, whatever code the kill left behind. */
  it("draws no failure on a session somebody finished", async () =>
  {
    const { container } = await mount(SessionsFixtures.stoppedWorktree())
    showAll(container)

    expect(exitPillOf(container, "s-dirty")?.textContent).toBe("finished")
    // The class list, not a substring of it: `--exit-clean` contains `--exit`, so a substring check
    // here passes for the red pill as readily as for the quiet one.
    expect(exitPillOf(container, "s-dirty")?.className.split(" "))
      .toContain("jamat-sessions__pill--exit-clean")
    expect(exitPillOf(container, "s-dirty")?.className.split(" "))
      .not.toContain("jamat-sessions__pill--exit")
    expect(exitPillOf(container, "s-dirty")?.getAttribute("title")).toBe("exit -1073741510")
  })

  /**
   * The question is asked ABOUT a session, so it is asked over that session: the first of the two
   * clicks puts the terminal on screen, before the confirmation rather than after it.
   */
  it("opens the row terminal on the first click of an action that confirms", async () =>
  {
    const { ports, onOpenTerminal, container } = await mount(SessionsFixtures.mixed())
    showAll(container)

    chooseSessionMenuAction(container, "s-ended", "End session…")

    expect(onOpenTerminal.mock.calls).toEqual([[
      { kind: "local", sessionId: "s-ended" },
      "WebJamatAdmin - Ended codex",
      "preview",
    ]])
    expect(ports.calls).toEqual([])
    expect(actionNamed(container, "s-ended", "End session?").textContent).toBe("End session?")
  })

  it("arms Purge session from the menu and purges on the second click", async () =>
  {
    const snapshot = SessionsFixtures.mixed()
    const { ports, container } = await mount({
      ...snapshot,
      sessions: snapshot.sessions.map((session) => session.sessionId === "s-ended"
        ? { ...session, admits: [...session.admits, "erase"] } : session),
    })
    showAll(container)

    chooseSessionMenuAction(container, "s-ended", "Purge session…")
    expect(ports.calls).toEqual([])
    fireEvent.click(actionNamed(container, "s-ended", "Purge?"))

    await waitFor(() => expect(ports.calls).toEqual(["erase:s-ended"]))
  })

  // Every action, not only the confirmed ones: one that acts at once loses nothing by first showing
  // the session it is acting on.
  it("opens it for an action that acts on the first click too", async () =>
  {
    const { onOpenTerminal, container } = await mount(SessionsFixtures.setupOutcomes())
    showAll(container)

    chooseSessionMenuAction(container, "s-failed", "Retry setup")

    expect(onOpenTerminal.mock.calls).toEqual([[
      { kind: "local", sessionId: "s-failed" },
      "AppJamatV3 - Beta worktree",
      "preview",
    ]])
  })

  /**
   * The consumer `SessionsTreeModel.withIdentity` was written for, and did not have until
   * 2026-08-21: it keeps the previous node object for every row a tick did not move, which changes
   * nothing unless something compares that identity. Every row was a plain function, and `chrome`
   * was a fresh literal on every render, so the whole tree re-rendered on every poll while the
   * fingerprint pass serialized every node for nothing.
   *
   * Counted through `characterOf`, which each session row calls once as it draws its glyph.
   */
  it("re-renders only the rows a tick moved", async () =>
  {
    const mixed = SessionsFixtures.mixed()
    const { ports, container } = await mount(mixed)
    showAll(container)
    const working = withActivity(mixed, ["s-working", "s-waiting"], "working")
    ports.push(working)
    await waitFor(() =>
      expect(glyphOf(container, "s-waiting")?.getAttribute("data-glyph")).toBe("working"))

    const drawn = vi.spyOn(SessionNodeState, "characterOf")
    ports.push(withActivity(working, ["s-waiting"], "idle"))
    await waitFor(() =>
      expect(glyphOf(container, "s-waiting")?.getAttribute("data-glyph")).toBe("idle"))

    // One session moved. Without the memo every drawn row was redrawn, and this fixture has far
    // more than two of them.
    expect(drawn.mock.calls.length).toBeLessThanOrEqual(2)
    drawn.mockRestore()
  })

  /**
   * The merge word is the only thing on the row that says Finish did not get home, and until
   * 2026-08-21 no fixture carried a `merge` field at all: `SessionsTreeGlyphs.mergeTextOf` had one
   * call site and no test ever reached it. Deleting the whole block left the suite green.
   */
  it("draws what a merge is doing on the row, and nests the resolver under it", async () =>
  {
    const { container } = await mount(SessionsFixtures.merging())
    showAll(container)

    const wordOf = (sessionId: string): HTMLElement =>
    {
      const row = container.querySelector(
        `[data-session="${sessionId}"] > .jamat-sessions__row .jamat-sessions__merge`,
      )
      if (!(row instanceof HTMLElement))
        throw new Error(`No merge word on ${sessionId} in ${container.textContent}`)
      return row
    }

    expect(wordOf("s-merging").textContent).toBe("merging…")
    expect(wordOf("s-merging").dataset.merge).toBe("merging")
    expect(wordOf("s-merging").title).toBe("Merging the worktree back to its base")

    expect(wordOf("s-conflicted").textContent).toBe("conflict")
    expect(wordOf("s-conflicted").dataset.merge).toBe("conflict")

    // A failure outranks the phase: both of these are `resolving`, and only one says so.
    expect(wordOf("s-merge-failed").textContent).toBe("merge failed")
    expect(wordOf("s-merge-failed").dataset.merge).toBe("merge-failed")
    expect(wordOf("s-merge-failed").title)
      .toBe("the resolver finished and the conflict is still there")

    // And the resolver is a child of the session it is resolving for, not a row beside it.
    expect(container.querySelector("[data-session=\"s-conflicted\"] [data-session=\"s-resolver\"]"))
      .not.toBeNull()
  })

  /**
   * Rerun, Retry setup and Adopt act on the FIRST click, so a second one used to fire a second call.
   * The library runs one operation at a time: the second reaches a record the first has already
   * moved and answers `launch-pending`, in red, under the filter, for an action that worked.
   */
  it("fires one call per action while its own answer is still out", async () =>
  {
    const { ports, container } = await mount(SessionsFixtures.setupOutcomes())
    showAll(container)
    ports.hold()

    chooseSessionMenuAction(container, "s-failed", "Retry setup")
    await waitFor(() => expect(ports.calls).toEqual(["retrySetup:s-failed"]))
    chooseSessionMenuAction(container, "s-failed", "Retry setup")

    expect(ports.calls).toEqual(["retrySetup:s-failed"])

    ports.release()
  })

  /**
   * One line per operation, not one line for the panel. The failure of one used to be wiped by the
   * NEXT operation answering ok - including an operation on another session - so a reason could be
   * gone before anybody read it.
   */
  it("keeps one operation failure while another one succeeds", async () =>
  {
    const { ports, container } = await mount(SessionsFixtures.mixed())
    showAll(container)
    ports.answers.set("remove:s-lost", {
      ok: true,
      value: { ok: false, code: "launch-pending", detail: "a launch is already waiting" },
    })

    chooseSessionMenuAction(container, "s-lost", "End session…")
    fireEvent.click(actionNamed(container, "s-lost", "End session?"))
    await waitFor(() =>
      expect(container.querySelector(".jamat-sessions__error")?.textContent)
        .toContain("a launch is already waiting"))

    chooseSessionMenuAction(container, "s-ended", "End session…")
    fireEvent.click(actionNamed(container, "s-ended", "End session?"))
    await waitFor(() => expect(ports.calls).toContain("remove:s-ended"))

    expect(container.querySelector(".jamat-sessions__error")?.textContent)
      .toContain("a launch is already waiting")
  })

  /**
   * A mark says "this happened while you were elsewhere", so the row being looked at is the one row
   * that must never carry one. Only a new snapshot used to answer this, and the id of the session on
   * screen was not even asked for - so an open and read session kept its dot until something else
   * produced output.
   */
  it("draws a session name bright only while it waits or carries an unseen mark, and every project name bright", async () =>
  {
    const mixed = SessionsFixtures.mixed()
    const { ports, container } = await mount(mixed)
    const attentionOf = (sessionId: string): string | null =>
      container.querySelector(`[data-session="${sessionId}"] > .jamat-sessions__row .jamat-sessions__title`)
        ?.getAttribute("data-attention") ?? null

    expect(attentionOf("s-waiting")).toBe("true")
    expect(attentionOf("s-working")).toBe("false")
    expect(container.querySelectorAll(".jamat-sessions__label[data-attention]")).toHaveLength(0)

    ports.push(withActivity(mixed, ["s-working"], "idle"))
    await waitFor(() => expect(markedOf(container, "s-working")).toBe(true))
    expect(attentionOf("s-working")).toBe("true")
  })

  it("takes the mark off the session being looked at and leaves the others theirs", async () =>
  {
    const mixed = SessionsFixtures.mixed()
    const { ports, container, setVisibleTargets } = await mount(mixed)
    // The first snapshot is a baseline and raises nothing; a mark needs a turn to settle, so both
    // sessions are put to work first and then allowed to finish.
    const working = withActivity(mixed, ["s-working", "s-waiting"], "working")
    ports.push(working)
    // Awaited rather than pushed back to back: two snapshots in one tick reach the model as one,
    // and a settle is a transition BETWEEN two of them.
    await waitFor(() =>
      expect(glyphOf(container, "s-waiting")?.getAttribute("data-glyph")).toBe("working"))
    ports.push(withActivity(working, ["s-working", "s-waiting"], "idle"))
    await waitFor(() => expect(markedOf(container, "s-working")).toBe(true))
    expect(markedOf(container, "s-waiting")).toBe(true)

    setVisibleTargets(["s-working"])

    expect(markedOf(container, "s-working")).toBe(false)
    expect(markedOf(container, "s-waiting")).toBe(true)

    // And a switch to the other tab puts that one out without lighting the one just left.
    setVisibleTargets(["s-waiting"])

    expect(markedOf(container, "s-waiting")).toBe(false)
    expect(markedOf(container, "s-working")).toBe(false)
  })

  /**
   * The tint says where this window is. The marks answer the separate cross-window question of
   * whether a session is visible anywhere, so their last payload may name another target.
   */
  it("tints the row of the session whose tab is in front", async () =>
  {
    const { container, lookAt, setVisibleTargets } = await mount(SessionsFixtures.mixed())
    expect(inFront(container, "s-working")).toBe(false)

    // This is the cross-window answer that used to drive the tint. Leave it stale on purpose:
    // switching tabs in this window must move the current row without waiting for that round trip.
    setVisibleTargets(["s-working"])
    lookAt("s-working")

    expect(inFront(container, "s-working")).toBe(true)
    expect(rowOf(container, "s-working").getAttribute("aria-current")).toBe("true")
    expect(inFront(container, "s-waiting")).toBe(false)

    // One row at a time: the one left goes back to being listed, not to being a second current row.
    lookAt("s-waiting")

    expect(inFront(container, "s-working")).toBe(false)
    expect(inFront(container, "s-waiting")).toBe(true)

    // And a window with no terminal in front leaves the panel with nothing tinted at all.
    lookAt(null)

    expect(inFront(container, "s-waiting")).toBe(false)
    expect(rowOf(container, "s-waiting").getAttribute("aria-current")).toBeNull()
  })

  it("tints a remote row without tinting the local session with the same id", async () =>
  {
    const mixed = SessionsFixtures.mixed()
    const target = {
      kind: "remote" as const,
      remoteEndpointId: "endpoint-a",
      sessionId: "s-working",
    }
    const { container, lookAtTarget } = await mount(
      mixed,
      null,
      remoteSnapshot([outboundEndpoint(mixed, target.remoteEndpointId)]),
    )

    lookAtTarget(target)

    expect(inFront(container, "s-working")).toBe(false)
    expect(inFront(container, TerminalTargetCodec.key(target))).toBe(true)
  })

  it("needs a second click before it removes a record", async () =>
  {
    const { ports, container } = await mount(SessionsFixtures.mixed())
    showAll(container)

    chooseSessionMenuAction(container, "s-ended", "End session…")
    expect(ports.calls).toEqual([])
    const row = rowOf(container, "s-ended")
    expect(row).toHaveClass("jamat-sessions__row--confirming")

    fireEvent.click(actionNamed(container, "s-ended", "End session?"))

    expect(ports.calls).toEqual(["remove:s-ended"])
  })

  // An armed question that survived a click elsewhere would be answered by whatever the user does
  // next, which is the accident the second click exists to prevent.
  it("takes the question back when the next click lands somewhere else", async () =>
  {
    const { ports, container } = await mount(SessionsFixtures.mixed())
    fireEvent.click(actionNamed(container, "s-working", "Finish"))

    const elsewhere = container.querySelector("[data-session=\"s-shell\"] .jamat-sessions__title")
    if (!(elsewhere instanceof HTMLElement))
      throw new Error("The tree drew no second session to click on")
    fireEvent.click(elsewhere)

    expect(actionNamed(container, "s-working", "Finish").textContent).toBe("Finish")
    expect(ports.calls).toEqual([])
  })

  /*
   * Bringing a stopped session back is `Resume session` since 2026-09-10, and it is a CATALOG
   * command: this row names the session and the shell calls the library and tells its tab to
   * attach again. The row's own operations - Finish, Remove,
   * Retry setup - still act from here, which is why the tests above use one of those.
   */
  it("hands a stopped row to the resume command and calls the library for none of it", async () =>
  {
    const { ports, commands, container, onRerunTerminal } = await mount(SessionsFixtures.mixed())
    const execute = vi.spyOn(commands, "execute").mockReturnValue("handled")

    showAll(container)
    chooseSessionMenuAction(container, "s-lost", "Resume session")

    expect(execute.mock.calls).toEqual([["session.resume", { sessionId: "s-lost" }]])
    expect(ports.calls).toEqual([])
    expect(onRerunTerminal.mock.calls).toEqual([])
  })

  it("says what the library refused, in the words it refused with", async () =>
  {
    const { ports, container } = await mount(SessionsFixtures.mixed())
    ports.answer = { ok: true, value: { ok: false, code: "live-refused", detail: "it is running" } }
    showAll(container)

    chooseSessionMenuAction(container, "s-ended", "End session…")
    fireEvent.click(actionNamed(container, "s-ended", "End session?"))

    await waitFor(() => expect(container.querySelector(".jamat-sessions__error")?.textContent)
      .toBe("End session failed: live-refused: it is running"))
  })

  it("counts the orphans and adopts the one it lists", async () =>
  {
    const { ports, container } = await mount(SessionsFixtures.mixed())

    fireEvent.click(buttonNamed(container, "Orphans (1)"))
    expect(container.textContent).toContain("orphan-1")
    fireEvent.click(buttonNamed(container, "Adopt"))

    expect(ports.calls).toEqual(["adoptOrphan:orphan-1"])
  })

  /**
   * What the Host is doing is the status bar's line, and the panel drew a second copy of it that had
   * to be kept in step with the first. What the panel still owes the reader is its own rows.
   */
  it("keeps the sessions it knows while nobody can reach the Host, and says nothing about it", async () =>
  {
    const { container } = await mount(SessionsFixtures.hostUnreachable())

    // Unreachable is the HOST's state: a session drawn as lost here would be a session this client
    // decided about while it could not ask anybody.
    expect(container.querySelector("[data-session=\"s-working\"] [data-glyph]")
      ?.getAttribute("data-glyph")).toBe("working")
    expect(container.textContent).not.toContain("Host")
  })

  it("writes the project into the intent when the launch comes from a project row", async () =>
  {
    const { onLaunch, container } = await mount(SessionsFixtures.mixed())
    showAll(container)

    fireEvent.click(labelled(container, "+ Session in AppJamatV3"))

    const binding = {
      mode: "project",
      categoryId: "nodejs",
      projectName: "AppJamatV3",
      projectPath: "C:/Projects/NodeJs/AppJamatV3",
    }
    expect(onLaunch.mock.calls).toEqual([[{ prefill: { binding } }]])
  })

  it("names only the category when the launch comes from a category row", async () =>
  {
    const source = SessionsFixtures.mixed()
    const base = sessionOf(source, "s-working")
    const secondProject: SessionInfo = {
      ...base,
      sessionId: "s-second-node",
      title: "Second project session",
      project: { kind: "project", categoryId: "nodejs", projectName: "OtherNode", projectPath: "C:/Projects/NodeJs/OtherNode" },
    }
    const { onLaunch, container } = await mount({ ...source, sessions: [...source.sessions, secondProject] })
    showAll(container)

    fireEvent.click(labelled(container, "+ Session in NodeJs"))

    expect(onLaunch.mock.calls).toEqual([[{ category: "nodejs" }]])
  })

  /**
   * The row is how a session that is already running is looked at, and a tab is the only place it
   * can be seen at all. The row reads `Alpha worktree` because it hangs under its project already;
   * the tab it opens carries the project too, because a tab hangs under nothing.
   */
  it("opens the terminal of the session whose title was clicked", async () =>
  {
    const { onOpenTerminal, container } = await mount(SessionsFixtures.mixed())
    showAll(container)

    const title = container.querySelector("[data-session=\"s-working\"] .jamat-sessions__title")
    if (!title) throw new Error("the working session has no title")
    expect(title.textContent).toBe("Alpha worktree")
    fireEvent.click(title)

    expect(onOpenTerminal.mock.calls).toEqual([[
      { kind: "local", sessionId: "s-working" },
      "AppJamatV3 - Alpha worktree",
      "preview",
    ]])
  })

  it.each([".jamat-sessions__row", ".jamat-sessions__glyph", ".jamat-sessions__agent"])(
    "activates from the whole session row, including %s", async (selector) =>
    {
      const { onOpenTerminal, container } = await mount(SessionsFixtures.mixed())
      showAll(container)
      const target = container.querySelector(`[data-session="s-working"] ${selector}`)
      if (!target) throw new Error(`Missing session target: ${selector}`)
      fireEvent.click(target)
      expect(onOpenTerminal.mock.calls).toEqual([[
        { kind: "local", sessionId: "s-working" }, "AppJamatV3 - Alpha worktree", "preview",
      ]])
      fireEvent.doubleClick(target)
      expect(onOpenTerminal.mock.calls.at(-1)).toEqual([
        { kind: "local", sessionId: "s-working" }, "AppJamatV3 - Alpha worktree", "permanent",
      ])
    },
  )

  it("does not double-open the session or pin it when an inline action is clicked", async () =>
  {
    const snapshot = SessionsFixtures.mixed()
    delete sessionOf(snapshot, "s-working").worktree
    const { onOpenTerminal, container } = await mount(snapshot)
    showAll(container)
    const action = actionNamed(container, "s-working", "Finish")
    fireEvent.click(action)
    expect(onOpenTerminal).toHaveBeenCalledTimes(1)
    fireEvent.doubleClick(action)
    expect(onOpenTerminal).toHaveBeenCalledTimes(1)
  })

  /**
   * The gesture that says "keep this one". The browser sends both clicks of a double-click first,
   * so the tab is opened provisionally twice and then asked for permanently; each step is right on
   * its own, which is why no debounce sits between them.
   */
  it("opens the terminal permanently when the title is double-clicked", async () =>
  {
    const { onOpenTerminal, container } = await mount(SessionsFixtures.mixed())
    showAll(container)

    const title = container.querySelector("[data-session=\"s-working\"] .jamat-sessions__title")
    if (!title) throw new Error("the working session has no title")
    fireEvent.doubleClick(title)

    expect(onOpenTerminal.mock.calls.at(-1))
      .toEqual([
        { kind: "local", sessionId: "s-working" },
        "AppJamatV3 - Alpha worktree",
        "permanent",
      ])
  })

  /**
   * The tree is a surface for the mouse. Whatever was clicked - a row, a twisty, a chip, the padding
   * between them - the keyboard goes back to the terminal in front, so a person who came here to
   * look at a session can type into it without clicking a second time.
   */
  it("hands the keyboard back to the terminal on a click anywhere in it", async () =>
  {
    const { onFocusTerminal, container } = await mount(SessionsFixtures.mixed())
    // The filter chip `showAll` presses is a click in here too, and hands the keyboard over exactly
    // like the row below does. Counted from after it, so this asserts about the row alone.
    showAll(container)
    onFocusTerminal.mockClear()

    const title = container.querySelector("[data-session=\"s-working\"] .jamat-sessions__title")
    if (!title) throw new Error("the working session has no title")
    fireEvent.click(title)

    expect(onFocusTerminal).toHaveBeenCalledOnce()
  })

  /**
   * The row menu is a portal, so React bubbles its clicks through the tree while the DOM does not.
   * An item that opens another panel would otherwise leave the caret in a terminal nobody is
   * looking at.
   */
  it("leaves the caret alone when a row menu item is clicked", async () =>
  {
    const { onFocusTerminal, container } = await mount(SessionsFixtures.mixed())
    showAll(container)
    const row = container.querySelector("[data-session=\"s-working\"] > .jamat-sessions__row")
    if (!(row instanceof HTMLElement))
      throw new Error("The tree drew no working session row")
    fireEvent.contextMenu(row)
    onFocusTerminal.mockClear()

    clickMenuItem("Fork session (Claude)")

    expect(onFocusTerminal).not.toHaveBeenCalled()
  })

  // The one thing in here that IS typed into keeps what the click just gave it.
  it("leaves the filter box the caret it was clicked for", async () =>
  {
    const { onFocusTerminal, container } = await mount(SessionsFixtures.mixed())

    const filter = container.querySelector(".jamat-sessions__filter")
    if (!filter) throw new Error("the tree has no filter box")
    fireEvent.click(filter)

    expect(onFocusTerminal).not.toHaveBeenCalled()
  })

  it("leaves the project open when its launch button is pressed", async () =>
  {
    const { container } = await mount(SessionsFixtures.mixed())
    showAll(container)
    const launch = labelled(container, "+ Session in AppJamatV3")
    const twisty = launch.closest(".jamat-sessions__group-row")
      ?.querySelector(".jamat-sessions__twisty")

    fireEvent.click(launch)

    // The launch buttons sit BESIDE the twisty rather than inside it, so pressing one is not also a
    // press on the row that folds it away - and a button inside a button is not markup a browser keeps.
    expect(twisty?.getAttribute("aria-expanded")).toBe("true")
  })

  it("offers no launch on an ad-hoc row, which has no category to start in", async () =>
  {
    const { container } = await mount(SessionsFixtures.mixed())
    showAll(container)

    expect(container.textContent).toContain("Scratch")
    // The sessions tree alone: the tabs tree below it draws the same project rows again, for the
    // projects whose tabs are in it.
    expect(namesIn(partOf(container, 0)).map(([name]) => name))
      .toEqual([
        "+ Session in AppJamatV3",
        "+ Session in WebJamatAdmin",
      ])
  })

  it("draws no aggregate number on a project row", async () =>
  {
    const { container } = await mount(SessionsFixtures.setupPending())

    expect(container.querySelector(".jamat-sessions__count")).toBeNull()
  })

  it("says a session is waiting on its install and draws the install underneath it", async () =>
  {
    const { container } = await mount(SessionsFixtures.setupPending())

    const badge = rowOf(container, "s-primary").querySelector("[data-script-badge]")
    expect(badge?.textContent).toBe("installing dependencies")
    expect(badge?.getAttribute("title")).toBe("Installing dependencies:\npnpm install")
    expect(badge?.classList.contains("jamat-sessions__script--running")).toBe(true)
    expect(container.querySelector("[data-session=\"s-primary\"] [data-session=\"s-install\"]"))
      .toBeTruthy()
    // The waiting session is still `starting`: what the install is doing is a second sentence.
    expect(container.querySelector("[data-session=\"s-primary\"] > .jamat-sessions__row [data-glyph]")
      ?.getAttribute("data-glyph")).toBe("starting")
  })

  describe("a retry the project can refuse", () =>
  {
    /*
     * `setup-not-acknowledged` is the one refusal on this panel a person can ANSWER, and until this
     * block existed there was nowhere to answer it: the create path's agreement blocks live in the
     * launcher, and a failed install lives here. The only way out was starting an unrelated worktree
     * session to re-agree to the same commands.
     */
    function refusing(ports: { answers: Map<string, IpcResult<SessionsOpResult>> }): void
    {
      ports.answers.set("retrySetup:s-failed", {
        ok: true,
        value: {
          ok: false,
          code: "setup-not-acknowledged",
          detail: "this project asks to run its own setup",
          setup: { commands: ["pnpm install", "pnpm build"], hash: "hash-9" },
        },
      })
    }

    it("shows the commands it is asking about instead of a failure line", async () =>
    {
      const { ports, container } = await mount(SessionsFixtures.setupOutcomes())
      render(<SessionAskView sessionId="s-failed" />)
      showAll(container)
      refusing(ports)

      chooseSessionMenuAction(container, "s-failed", "Retry setup")

      await waitFor(() =>
        expect(document.querySelector(".session-actions__ask")).not.toBeNull())
      const asking = document.querySelector(".session-actions__ask")
      expect(asking?.textContent).toContain("pnpm install")
      expect(asking?.textContent).toContain("pnpm build")
      // Asked in the session's Session actions, not above the tree (AiAssistant #11).
      expect(container.querySelector(".session-actions__ask")).toBeNull()
      // A question is not a failure, and the red line is what a failure looks like here.
      expect(container.querySelector(".jamat-sessions__error")).toBeNull()
    })

    it("answers with the hash it was given, and only with that one", async () =>
    {
      const { ports, container } = await mount(SessionsFixtures.setupOutcomes())
      render(<SessionAskView sessionId="s-failed" />)
      showAll(container)
      refusing(ports)

      chooseSessionMenuAction(container, "s-failed", "Retry setup")
      await waitFor(() =>
        expect(document.querySelector(".session-actions__ask")).not.toBeNull())
      fireEvent.click(screen.getByText("Run these commands"))

      await waitFor(() => expect(ports.calls).toContain("retrySetup:s-failed:hash-9"))
      expect(ports.calls).toEqual(["retrySetup:s-failed", "retrySetup:s-failed:hash-9"])
      expect(document.querySelector(".session-actions__ask")).toBeNull()
    })

    it("takes the question away again when it is cancelled", async () =>
    {
      const { ports, container } = await mount(SessionsFixtures.setupOutcomes())
      render(<SessionAskView sessionId="s-failed" />)
      showAll(container)
      refusing(ports)

      chooseSessionMenuAction(container, "s-failed", "Retry setup")
      await waitFor(() =>
        expect(document.querySelector(".session-actions__ask")).not.toBeNull())
      fireEvent.click(screen.getByText("Cancel"))

      expect(document.querySelector(".session-actions__ask")).toBeNull()
      expect(ports.calls).toEqual(["retrySetup:s-failed"])
    })

    /*
     * The payload is data off the wire, and the CODE is what says it is a question. A refusal that
     * carries a setup block under any other code is still a failure: this panel does not decide
     * that something is answerable by finding a field it recognises.
     */
    it("reads only that one code as a question, however the payload looks", async () =>
    {
      const { ports, container } = await mount(SessionsFixtures.setupOutcomes())
      showAll(container)
      ports.answers.set("retrySetup:s-failed", {
        ok: true,
        value: {
          ok: false,
          code: "launch-pending",
          detail: "a launch is already waiting",
          setup: { commands: ["pnpm install"], hash: "hash-9" },
        } as SessionsOpResult,
      })

      chooseSessionMenuAction(container, "s-failed", "Retry setup")

      await waitFor(() =>
        expect(container.querySelector(".jamat-sessions__error")?.textContent)
          .toContain("a launch is already waiting"))
      expect(container.querySelector(".jamat-sessions__setup-ask")).toBeNull()
    })

    /** Every other refusal is still a failure line: only this one code is a question. */
    it("writes an ordinary refusal into the error line as before", async () =>
    {
      const { ports, container } = await mount(SessionsFixtures.setupOutcomes())
      showAll(container)
      ports.answers.set("retrySetup:s-failed", {
        ok: true,
        value: { ok: false, code: "launch-pending", detail: "a launch is already waiting" },
      })

      chooseSessionMenuAction(container, "s-failed", "Retry setup")

      await waitFor(() =>
        expect(container.querySelector(".jamat-sessions__error")?.textContent)
          .toContain("a launch is already waiting"))
      expect(container.querySelector(".jamat-sessions__setup-ask")).toBeNull()
    })
  })

  it("names both outcomes an install can leave behind", async () =>
  {
    const { container } = await mount(SessionsFixtures.setupOutcomes())

    showAll(container)

    expect(rowOf(container, "s-failed").querySelector("[data-script-badge=\"failed\"]")?.textContent)
      .toBe("setup failed")
    const skipped = rowOf(container, "s-skipped").querySelector("[data-script-badge=\"skipped\"]")
    expect(skipped?.textContent).toBe("setup skipped")
    expect(skipped?.tagName).toBe("SPAN")
    expect(container.querySelector("[data-session=\"s-failed\"] [data-session=\"s-failed-install\"]"))
      .toBeTruthy()
  })

  it("keeps waiting-parent badge terminals and opens failed or succeeded badges in the parent split", async () =>
  {
    const pending = await mount(SessionsFixtures.setupPending())
    fireEvent.click(rowOf(pending.container, "s-primary").querySelector("[data-script-badge]")!)
    expect(pending.onOpenTerminal).toHaveBeenLastCalledWith(
      { kind: "local", sessionId: "s-install" }, "AppJamatV3 - Setup alpha", "preview")
    pending.unmount()

    const outcomes = await mount(SessionsFixtures.setupOutcomes())
    showAll(outcomes.container)
    fireEvent.click(rowOf(outcomes.container, "s-failed").querySelector("[data-script-badge]")!)
    expect(outcomes.control.bodiesOf("sessionTasks.open")).toEqual([{
      sessionId: "s-failed", task: { kind: "script", runId: "s-failed-install" }, title: "AppJamatV3 - Setup beta",
    }])
    expect(outcomes.onOpenTerminal).not.toHaveBeenCalled()
    outcomes.unmount()

    const collapsed = await mount(SessionsFixtures.setupCollapsed())
    const succeeded = rowOf(collapsed.container, "s-installed").querySelector("[data-script-badge]")!
    expect(succeeded.textContent).toBe("setup ✓ 23.6 s")
    expect(succeeded.getAttribute("title")).toBe("Setup succeeded in 23.6 s")
    expect(succeeded.classList.contains("jamat-sessions__script--succeeded")).toBe(true)
    expect(succeeded.tagName).toBe("BUTTON")
    fireEvent.click(succeeded)
    expect(collapsed.control.bodiesOf("sessionTasks.open")).toEqual([{
      sessionId: "s-installed", task: { kind: "script", runId: "r-second" }, title: "setup ✓ 23.6 s",
    }])
    expect(collapsed.onOpenTerminal).not.toHaveBeenCalled()
  })

  it("opens the run terminal from a row whose launch waits on it, in the row mode", async () =>
  {
    const { container, onOpenTerminal } = await mount(SessionsFixtures.setupPending())

    fireEvent.click(buttonNamed(rowOf(container, "s-primary"), "Alpha worktree"))
    expect(onOpenTerminal).toHaveBeenLastCalledWith(
      { kind: "local", sessionId: "s-install" }, "AppJamatV3 - Setup alpha", "preview")
    fireEvent.doubleClick(rowOf(container, "s-primary"))
    expect(onOpenTerminal).toHaveBeenLastCalledWith(
      { kind: "local", sessionId: "s-install" }, "AppJamatV3 - Setup alpha", "permanent")
    showAll(container)
    fireEvent.click(buttonNamed(rowOf(container, "s-neighbour"), "Zulu shell"))
    expect(onOpenTerminal).toHaveBeenLastCalledWith(
      { kind: "local", sessionId: "s-neighbour" }, "AppJamatV3 - Zulu shell", "preview")
  })

  it("opens a local script row and its badge in the parent split when the parent is no longer waiting", async () =>
  {
    const pending = SessionsFixtures.setupPending()
    const snapshot = { ...pending, sessions: pending.sessions.map((session) => session.sessionId !== "s-primary"
      ? session : { ...session, life: "live" as const, scripts: { ...session.scripts!, waitingOn: undefined } }) }
    const { container, control, onOpenTerminal } = await mount(snapshot)
    fireEvent.click(buttonNamed(rowOf(container, "s-install"), "Setup alpha"))
    expect(control.bodiesOf("sessionTasks.open")).toEqual([{
      sessionId: "s-primary", task: { kind: "script", runId: "s-install" }, title: "Setup alpha",
    }])
    fireEvent.click(rowOf(container, "s-primary").querySelector("[data-script-badge]")!)
    expect(control.bodiesOf("sessionTasks.open")).toHaveLength(2)
    expect(control.bodiesOf("sessionTasks.open")[1]).toMatchObject({
      sessionId: "s-primary", task: { kind: "script", runId: "s-install" },
    })
    expect(onOpenTerminal).not.toHaveBeenCalled()
  })

  it("keeps a script row in its run terminal while the parent is waiting", async () =>
  {
    const { container, control, onOpenTerminal } = await mount(SessionsFixtures.setupPending())
    fireEvent.click(buttonNamed(rowOf(container, "s-install"), "Setup alpha"))
    expect(onOpenTerminal).toHaveBeenLastCalledWith(
      { kind: "local", sessionId: "s-install" }, "AppJamatV3 - Setup alpha", "preview")
    expect(control.bodiesOf("sessionTasks.open")).toEqual([])
  })

  it.each([
    ["s-primary", () => SessionsFixtures.setupPending()],
    ["s-installed", () => SessionsFixtures.setupCollapsed()],
  ] as const)("omits Scripts for local session %s", async (sessionId, snapshot) =>
  {
    const { container } = await mount(snapshot())
    fireEvent.contextMenu(rowOf(container, sessionId))
    expect(menuTitles()).not.toContain("Scripts")
  })

  function recentScriptSnapshot(endedAt = Date.now()): SessionsSnapshot
  {
    const source = SessionsFixtures.setupCollapsed()
    return { ...source, sessions: source.sessions.map((info) => info.scripts === undefined ? info : {
      ...info, scripts: { ...info.scripts, runs: info.scripts.runs.map((run) => ({ ...run, endedAt })) },
    }) }
  }

  it("draws recent script history directly and opens saved or unavailable logs in the split", async () =>
  {
    const { container, control } = await mount(recentScriptSnapshot())
    const finishedRows = [...container.querySelectorAll("[data-session=\"s-installed\"] [data-script-run]")]
    expect(finishedRows.map((row) => row.textContent)).toEqual([
      "✓Setup gamma · succeeded · 23.6 s",
      "×Setup gamma · failed · exit 1 · 4.1 s",
    ])
    for (const row of finishedRows) fireEvent.click(row.querySelector("button")!)
    expect(control.bodiesOf("sessionTasks.open")).toEqual([
      { sessionId: "s-installed", task: { kind: "script", runId: "r-second" }, title: "Setup gamma" },
      { sessionId: "s-installed", task: { kind: "script", runId: "r-first" }, title: "Setup gamma" },
    ])
  })

  it("expires script history at 5 seconds without a snapshot and keeps an open run until its view closes", async () =>
  {
    const endedAt = Date.now()
    const { container, setOpenTasks } = await mount(recentScriptSnapshot(endedAt))
    vi.useFakeTimers()
    vi.setSystemTime(endedAt)
    setOpenTasks(["task:s-installed:script:r-first"])
    await act(async () => { await vi.advanceTimersByTimeAsync(4_999) })
    expect(container.querySelectorAll("[data-script-run]")).toHaveLength(2)
    await act(async () => { await vi.advanceTimersByTimeAsync(1) })
    expect(container.querySelector("[data-script-run=\"r-second\"]")).toBeNull()
    expect(container.querySelector("[data-script-run=\"r-first\"]")).toBeTruthy()
    setOpenTasks([])
    expect(container.querySelectorAll("[data-script-run]")).toHaveLength(0)
    setOpenTasks(["task:s-installed:script:r-second"])
    expect(container.querySelector("[data-script-run=\"r-second\"]")).toBeTruthy()
  })

  it("closes the menu of a run row that went into its parent", async () =>
  {
    const pending = SessionsFixtures.setupPending()
    const { container, ports } = await mount(pending)
    fireEvent.contextMenu(rowOf(container, "s-install"))
    expect(screen.queryByRole("menu")).toBeTruthy()

    ports.push({
      ...pending,
      revision: pending.revision + 1,
      sessions: pending.sessions.filter((session) => session.sessionId !== "s-install"),
    })

    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull())
  })

  it("offers a run no group of its own: it is filed where its parent is", async () =>
  {
    const { container } = await mount(SessionsFixtures.setupPending())

    fireEvent.contextMenu(rowOf(container, "s-install"))
    expect(menuTitles()).not.toContain("Groups")
    fireEvent.keyDown(document, { key: "Escape" })
    fireEvent.contextMenu(rowOf(container, "s-primary"))
    expect(menuTitles()).toContain("Groups")
  })

  it("removes a failed run through its own row", async () =>
  {
    const { ports, container } = await mount(SessionsFixtures.setupOutcomes())
    showAll(container)

    chooseSessionMenuAction(container, "s-failed-install", "End session…")
    fireEvent.click(actionNamed(container, "s-failed-install", "End session?"))
    await waitFor(() => expect(ports.calls).toContain("remove:s-failed-install"))
  })

  it("omits Scripts for remote sessions with running and retained script runs", async () =>
  {
    const collapsed = SessionsFixtures.setupCollapsed()
    const pending = SessionsFixtures.setupPending()
    const onOpenTask = vi.fn()
    const { container, control } = await mount(
      SessionsFixtures.mixed(),
      null,
      remoteSnapshot([
        outboundEndpoint(collapsed, "endpoint-a"),
        outboundEndpoint(pending, "endpoint-b", { selectedSessionIds: ["s-primary"] }),
      ]), [], [], [], SessionsGroupsState.defaultsConst, {}, onOpenTask,
    )
    const remote = sectionAfter(container, "Remote")

    // The install was never selected on its own; it comes with the session it installs for.
    expect(remote.querySelector("[data-session*=\"s-primary\"] [data-session*=\"s-install\"]")).not.toBeNull()
    const badge = remote.querySelector("[data-session*=\"s-installed\"] [data-script-badge=\"succeeded\"]")!
    expect(badge.tagName).toBe("BUTTON")
    fireEvent.click(badge)
    expect(onOpenTask).toHaveBeenLastCalledWith({ kind: "remote", remoteEndpointId: "endpoint-a", sessionId: "s-installed" },
      { kind: "script", runId: expect.any(String) as unknown }, expect.any(String))
    fireEvent.contextMenu(remote.querySelector("[data-session*=\"s-installed\"] > .jamat-sessions__row")!)
    expect(menuTitles()).not.toContain("Scripts")
    expect(onOpenTask).toHaveBeenCalledTimes(1)
    expect(control.bodiesOf("sessionTasks.open")).toEqual([])
    fireEvent.contextMenu(remote.querySelector("[data-session*=\"s-primary\"] > .jamat-sessions__row")!)
    expect(menuTitles()).not.toContain("Scripts")
  })

  it("marks an SVN worktree row by kind and draws its finish phase or last outcome", async () =>
  {
    const { container } = await mount(SessionsFixtures.svnWorktrees())
    const rowOf = (sessionId: string): Element | null =>
      container.querySelector(`[data-session="${sessionId}"] > .jamat-sessions__row`)

    const mark = rowOf("s-svn")?.querySelector(".jamat-sessions__worktree")
    expect(mark?.getAttribute("data-worktree-kind")).toBe("svn")
    expect(mark?.getAttribute("title")).toBe(
      "SVN worktree C:/Projects/NodeJs/AppJamatV3/.worktrees/014-svn-worktree, a checkout of "
        + "http://svn.local/applications/AppJamatV3",
    )
    expect(rowOf("s-svn")?.querySelector(".jamat-sessions__finish")).toBeNull()

    const reviewing = rowOf("s-reviewing")?.querySelector("[data-finish=\"reviewing\"]")
    expect(reviewing?.textContent).toBe("reviewing…")
    expect(reviewing?.getAttribute("title"))
      .toBe("Waiting for the commit review of C:/Projects/NodeJs/AppJamatV3/.worktrees/015-reviewing")

    const partial = rowOf("s-partial")?.querySelector("[data-finish-outcome=\"partial\"]")
    expect(partial?.textContent).toBe("partly committed")
    expect(partial?.getAttribute("title")).toContain("left 2 change(s)")

    const updated = rowOf("s-updated")?.querySelector("[data-finish-outcome=\"updated\"]")
    expect(updated?.getAttribute("title"))
      .toContain("Reopen the session to rerun the tests, or press Finish again")
  })

  it("says beside the outcome why a worktree outlived its session", async () =>
  {
    const fixture = SessionsFixtures.svnWorktrees()
    const { container } = await mount({
      ...fixture,
      sessions: fixture.sessions.map((session) => session.sessionId === "s-partial" && session.worktree
        ? { ...session, worktree: { ...session.worktree, cleanup: { phase: "kept" as const, reason: "2 changes", summary: "kept: 2 changes" } } }
        : session),
    })
    const row = container.querySelector("[data-session=\"s-partial\"] > .jamat-sessions__row")

    const kept = row?.querySelector("[data-cleanup=\"kept\"]")
    expect(kept?.textContent).toBe("kept")
    expect(kept?.getAttribute("title")).toBe("kept: 2 changes")
    expect(row?.querySelector("[data-finish-outcome=\"partial\"]")).toBeTruthy()
    expect(container.querySelector("[data-session=\"s-svn\"] [data-cleanup]")).toBeNull()
  })

  it("draws the step the library sent as a child row with its text, muted detail and a bar for a counted total", async () =>
  {
    const { container } = await mount(SessionsFixtures.svnWorktrees())
    const stepOf = (sessionId: string): HTMLElement | null => container.querySelector<HTMLElement>(
      `[data-session="${sessionId}"] > .jamat-sessions__children > .jamat-sessions__step`)

    const reading = stepOf("s-finishing")!
    expect(reading.querySelector(".jamat-sessions__step-text")?.textContent).toBe("Reading what the update brought in")
    expect(reading.querySelector(".jamat-sessions__step-detail")?.textContent).toBe("svn log -v --xml -r4513:HEAD")
    expect(reading.getAttribute("title")).toBe("Reading what the update brought in\nsvn log -v --xml -r4513:HEAD")
    expect(reading.querySelector(".jamat-sessions__step-bar")).toBeNull()

    const removing = stepOf("s-removing")!
    expect(removing.querySelector(".jamat-sessions__step-detail")?.textContent).toBe("12,000 of 48,000 files")
    expect(removing.querySelector<HTMLElement>(".jamat-sessions__step-fill")?.style.getPropertyValue("--step-fraction"))
      .toBe("0.25")
    // The row mark of the stage stays on the session row itself.
    expect(container.querySelector("[data-session=\"s-removing\"] > .jamat-sessions__row")).toBeTruthy()

    // Nothing nested and no step: no children container at all.
    expect(container.querySelector("[data-session=\"s-svn\"] > .jamat-sessions__children")).toBeNull()
  })

  it("draws the step row first, before the task rows and the finished runs", async () =>
  {
    const fixture = recentScriptSnapshot()
    const listing: SessionTaskListing = {
      kind: "tasks",
      rows: [
        { kind: "subagent", subagentId: "a1", agentType: "Explore", description: "List the docs", depth: 1,
          parentSubagentId: null, state: "running", startedAt: 1, endedAt: null, model: null, step: null },
      ],
      olderFinished: 0,
      catchingUp: false,
    }
    const snapshot: SessionsSnapshot = {
      ...fixture,
      sessions: fixture.sessions.map((session) => ({
        ...session,
        step: { text: "Checking the svn lock", detail: "svn status --xml", progress: null, startedAt: 1 },
      })),
    }
    const { container } = await mount(snapshot, null, undefined, [], [], [], undefined, { "s-installed": listing })
    const children = (): Element[] =>
      [...container.querySelectorAll("[data-session=\"s-installed\"] > .jamat-sessions__children > *")]

    await waitFor(() => expect(container.querySelector("[data-session=\"s-installed\"] .jamat-sessions__task")).toBeTruthy())
    await waitFor(() => expect(container.querySelectorAll("[data-session=\"s-installed\"] [data-script-run]")).toHaveLength(2))
    expect(children().map((child) => child.classList.contains("jamat-sessions__step")
      ? "step"
      : child.classList.contains("jamat-sessions__tasks") ? "tasks" : child.hasAttribute("data-script-run") ? "run" : "other"))
      .toEqual(["step", "tasks", "run", "run"])
  })

  it("draws the same step row on a remote row", async () =>
  {
    const fixture = SessionsFixtures.svnWorktrees()
    const { container } = await mount(
      SessionsFixtures.mixed(),
      null,
      remoteSnapshot([outboundEndpoint(fixture, "endpoint-a")]),
    )
    const remote = sectionAfter(container, "Remote")
    const session = [...remote.querySelectorAll(".jamat-sessions__session")]
      .find((node) => node.querySelector(":scope > .jamat-sessions__row")?.textContent?.includes("Removing worktree"))

    const step = session?.querySelector(":scope > .jamat-sessions__children > .jamat-sessions__step")
    expect(step?.querySelector(".jamat-sessions__step-text")?.textContent).toBe("Removing the worktree")
    expect(step?.querySelector(".jamat-sessions__step-detail")?.textContent).toBe("12,000 of 48,000 files")
    expect(step?.querySelector<HTMLElement>(".jamat-sessions__step-fill")?.style.getPropertyValue("--step-fraction"))
      .toBe("0.25")
  })

  it("draws a landed row with how far its main copy is behind and Update main copy in place of Finish", async () =>
  {
    const { container, ports } = await mount(SessionsFixtures.svnWorktrees())
    const rowOf = (sessionId: string): Element | null =>
      container.querySelector(`[data-session="${sessionId}"] > .jamat-sessions__row`)

    const landing = rowOf("s-landed")?.querySelector("[data-landing]")
    expect(landing?.textContent).toBe("main copy 3 behind")
    expect(landing?.getAttribute("title")).toContain("does not hold r4131 yet")
    expect(labelsOf(container, "s-landed")).toEqual(["Update main copy (3)", "End session"])
    expect(rowOf("s-landed-offline")?.querySelector("[data-landing]")?.textContent).toBe("main copy behind (unknown)")
    // An UPDATE that runs says so instead, and the row offers nothing beside it.
    const updating = rowOf("s-landed-updating")?.querySelector("[data-main-update=\"running\"]")
    expect(updating?.textContent).toBe("updating main…")
    expect(updating?.getAttribute("title")).toBe("Updating the main copy")
    expect(rowOf("s-landed-updating")?.querySelector("[data-landing]")).toBeNull()
    expect(labelsOf(container, "s-landed-updating")).toEqual([])

    // Clicking the landing chip sends no command (D12, V34b); clicking the button opens the UPDATE card.
    fireEvent.click(landing!)
    expect(ports.calls).toEqual([])

    fireEvent.click(actionNamed(container, "s-landed", "Update main copy (3)"))
    await waitFor(() => expect(ports.calls).toEqual(["updateMain:s-landed"]))
    expect(container.querySelector("[role=dialog]")).toBeNull()

    // Any other refusal is the row's error line.
    ports.updateAnswer = { ok: true, value: { ok: false, code: "merge-pending", detail: "An UPDATE of C:/w runs" } }
    chooseSessionMenuAction(container, "s-landed", "Update main copy")
    await waitFor(() => expect(container.textContent).toContain("Update main copy failed: merge-pending: An UPDATE of C:/w runs"))
  })

  it("collapses a root and takes its sessions off the screen with it", async () =>
  {
    const { container } = await mount(SessionsFixtures.mixed())
    const root = twistyNamed(container, "AD-HOC")

    fireEvent.click(root)

    expect(container.querySelector("[data-session=\"s-adhoc\"]")).toBeNull()
    expect(container.querySelector("[data-session=\"s-working\"]")).toBeTruthy()
  })

  it("says so when a filter matches nothing at all", async () =>
  {
    const { container } = await mount(SessionsFixtures.mixed())
    const filter = container.querySelector(".jamat-sessions__filter")
    if (!(filter instanceof HTMLInputElement))
      throw new Error("The tree drew no filter field")

    fireEvent.change(filter, { target: { value: "nothing matches this" } })

    expect(container.querySelector(".jamat-sessions__empty")?.textContent)
      .toBe("No session matches this filter.")
  })

  /**
   * The row's menu, aimed at the CLICKED session - which needs no open tab in this window. Which
   * items it holds is the menu component's own test; what this holds is the wiring: right-click
   * opens it, and what runs from it names the row's session.
   */
  it("opens a menu on right-click and runs the clicked command on that row session", async () =>
  {
    const { container, commands } = await mount(SessionsFixtures.mixed())
    const execute = vi.spyOn(commands, "execute")
    const row = container.querySelector("[data-session=\"s-working\"] > .jamat-sessions__row")
    if (!(row instanceof HTMLElement))
      throw new Error("The tree drew no working session row")

    fireEvent.contextMenu(row)
    expect(document.querySelector(".jamat-tab-menu")).toBeTruthy()

    fireEvent.click(new ContextMenuReading(".jamat-tab-menu", ["Session Appearance", "Groups"]).itemTitled("Fork session (Claude)"))

    expect(execute.mock.calls).toEqual([["session.fork", { sessionId: "s-working" }]])
    expect(document.querySelector(".jamat-tab-menu")).toBeNull()
  })

  /**
   * A paired computer's row runs the SAME catalog command a local row does, with the endpoint beside
   * the session: what is copied is composed from the snapshot this computer already holds, so there
   * is nothing a second command would do differently.
   */
  it("runs the one shared command from a remote row, naming the endpoint beside the session", async () =>
  {
    const mixed = SessionsFixtures.mixed()
    const { container, commands } = await mount(
      mixed,
      null,
      remoteSnapshot([outboundEndpoint(mixed, "endpoint-a")]),
    )
    const execute = vi.spyOn(commands, "execute")
    showAll(container)
    const remote = sectionAfter(container, "Remote")
    const row = rowOf(remote, TerminalTargetCodec.key({
      kind: "remote", remoteEndpointId: "endpoint-a", sessionId: "s-working",
    }))

    fireEvent.contextMenu(row)
    clickMenuItem("Copy unique session id")

    expect(execute.mock.calls).toEqual([["session.copyReference", {
      sessionId: "s-working",
      remoteEndpointId: "endpoint-a",
    }]])
  })

  it("carries a remote row in a drag as its target, for a terminal to paste the reference of", async () =>
  {
    const mixed = SessionsFixtures.mixed()
    const { container } = await mount(mixed, null, remoteSnapshot([outboundEndpoint(mixed, "endpoint-a")]))
    showAll(container)
    const target = { kind: "remote" as const, remoteEndpointId: "endpoint-a", sessionId: "s-working" }
    const row = rowOf(sectionAfter(container, "Remote"), TerminalTargetCodec.key(target))
    const data = new Map<string, string>()
    const dataTransfer = { setData: (format: string, value: string) => data.set(format, value), effectAllowed: "none" }

    fireEvent.dragStart(row, { dataTransfer })

    expect([...data.keys()]).not.toContain("text/plain")
    expect(SessionDrag.targetOf({ getData: (format) => data.get(format) ?? "" })).toEqual(target)
    expect(dataTransfer.effectAllowed).toBe("copy")
  })

  /**
   * The rows ABOVE a session answer a right-click too, and with what that row knows: a project names
   * both halves of a place, a category only its own. Which items each holds is the group menu's own
   * test; what these hold is the wiring - which row opens which menu, and what it sends.
   */
  it("opens a menu on a project row and sends that project as the place", async () =>
  {
    const { container, commands } = await mount(SessionsFixtures.mixed())
    const execute = vi.spyOn(commands, "execute")

    fireEvent.contextMenu(groupRowLabelled(container, "AppJamatV3"))
    clickMenuItem("New session…")

    expect(execute.mock.calls).toEqual([["session.newHere", {
      place: {
        kind: "project",
        project: {
          kind: "project",
          categoryId: "nodejs",
          projectName: "AppJamatV3",
          projectPath: "C:/Projects/NodeJs/AppJamatV3",
        },
      },
    }]])
    expect(document.querySelector(".jamat-tab-menu")).toBeNull()
  })

  it("opens a menu on a category row and sends the category alone", async () =>
  {
    const { container, commands } = await mount(SessionsFixtures.mixed())
    const execute = vi.spyOn(commands, "execute")

    fireEvent.contextMenu(groupRowLabelled(container, "NodeJs"))
    clickMenuItem("New session…")

    expect(execute.mock.calls)
      .toEqual([["session.newHere", { place: { kind: "category", categoryId: "nodejs" } }]])
  })

  // The path is the row's own; the session is only what the directory grant is proved against.
  it("sends the project row path with one of its sessions to open the folder with", async () =>
  {
    const { container, commands } = await mount(SessionsFixtures.mixed())
    const execute = vi.spyOn(commands, "execute")

    fireEvent.contextMenu(groupRowLabelled(container, "AppJamatV3"))
    clickMenuItem("Open project folder")

    expect(execute.mock.calls).toEqual([["project.openFolder", {
      path: "C:/Projects/NodeJs/AppJamatV3",
      sessionId: "s-working",
    }]])
  })

  it("offers Groups on the AD-HOC root", async () =>
  {
    const { container } = await mount(SessionsFixtures.mixed())
    showAll(container)

    fireEvent.contextMenu(groupRowLabelled(container, "AD-HOC"))

    expect(menuTitles()).toEqual(["Groups"])
  })

  // An ad-hoc directory belongs to no category, so there is nothing for the launcher to pre-bind to.
  it("offers a project row of no category its folder and no new session", async () =>
  {
    const { container } = await mount(SessionsFixtures.mixed())
    showAll(container)

    fireEvent.contextMenu(groupRowLabelled(container, "Scratch"))

    expect(menuTitles()).toEqual(["Open project folder", "Copy project folder", "Groups"])
  })

  /**
   * The row gained no symbol for any of this: the two dots are gone and what they said is in the
   * character before the name. A dot left anywhere would be the redundancy this change removed.
   */
  it("draws no dot on any row", async () =>
  {
    const mixed = SessionsFixtures.mixed()
    const { ports, container } = await mount(mixed)
    const working = withActivity(mixed, ["s-working"], "working")
    ports.push(working)
    await waitFor(() =>
      expect(glyphOf(container, "s-working")?.getAttribute("data-glyph")).toBe("working"))
    ports.push(withActivity(working, ["s-working"], "idle"))
    await waitFor(() => expect(markedOf(container, "s-working")).toBe(true))

    expect(container.querySelector(".jamat-sessions__dot")).toBeNull()
  })

  /**
   * The one place the unseen mark is not on the character. A lost runtime is drawn in danger, which
   * outranks everything, so the pill that row already carries says whether anybody has looked yet.
   */
  it("dims the interrupted pill once the lost session has been seen", async () =>
  {
    const mixed = SessionsFixtures.mixed()
    const { container } = await mount(mixed)
    showAll(container)

    // Lost at its first sighting raises nothing - a baseline is not news - so this one reads as seen.
    const pill = container.querySelector(
      "[data-session=\"s-lost\"] > .jamat-sessions__row .jamat-sessions__pill--interrupted",
    )
    expect(pill?.className).toContain("jamat-sessions__pill--interrupted-seen")
    expect(pill?.getAttribute("title"))
      .toBe("The session's runtime disappeared without exiting")
  })

  it("leaves the interrupted pill loud on a runtime that died while nobody looked", async () =>
  {
    const mixed = SessionsFixtures.mixed()
    const { ports, container } = await mount(mixed)
    ports.push({
      ...mixed,
      revision: mixed.revision + 1,
      sessions: mixed.sessions.map((session) => session.sessionId === "s-working"
        ? { ...session, life: "lost" as const }
        : session),
    })
    await waitFor(() => expect(
      container.querySelector("[data-session=\"s-working\"] .jamat-sessions__pill--interrupted"),
    ).toBeTruthy())
    showAll(container)

    const pill = container.querySelector(
      "[data-session=\"s-working\"] > .jamat-sessions__row .jamat-sessions__pill--interrupted",
    )
    expect(pill?.className).not.toContain("jamat-sessions__pill--interrupted-seen")
    expect(pill?.getAttribute("title"))
      .toBe("The session's runtime disappeared without exiting - not seen since")
  })

  /**
   * Every mark says what it means when it is pointed at. Several of these carried nothing at all,
   * which on a row that is mostly one-word chips is the difference between a legend and a guess.
   */
  it("gives every mark on the row something to say", async () =>
  {
    const { container } = await mount(SessionsFixtures.stoppedWorktree())
    const titleOf = (sessionId: string, selector: string): string | null | undefined =>
      container.querySelector(`[data-session="${sessionId}"] > .jamat-sessions__row ${selector}`)
        ?.getAttribute("title")

    expect(titleOf("s-dirty", ".jamat-sessions__worktree"))
      .toBe("Git worktree C:/Projects/NodeJs/AppJamatV3/.worktrees/dirty, branch jamat/dirty")
    expect(titleOf("s-dirty", ".jamat-sessions__glyph")).toBe("ended")
  })

  describe("the bot state chip", () =>
  {
    const lastThree = (row: Element): string[] =>
    {
      const children = [...row.children]
      const actions = children.findIndex((child) => child.classList.contains("jamat-sessions__actions"))
      return children.slice(actions - 3, actions).map((child) => child.className.split(" ")[0])
    }

    it("draws each state as its text, outlined, with the note or the text as its title", async () =>
    {
      const source = SessionsFixtures.mixed()
      const base = sessionOf(source, "s-working")
      const states = ["working", "waiting", "blocked", "completed"] as const
      const { container } = await mount({ ...source, sessions: [
        ...states.map((state) => ({ ...base, sessionId: state, title: state, automationState: state })),
        { ...base, sessionId: "noted", title: "noted", automationState: "waiting" as const, note: "Waiting for the SVN review." },
      ] })
      showAll(container)
      const texts = { working: "auto", waiting: "wait", blocked: "block", completed: "done" }
      for (const state of states)
      {
        const chip = rowOf(container, state).querySelector(".jamat-sessions__automation")
        expect(chip?.textContent).toBe(texts[state])
        expect(chip?.getAttribute("data-automation")).toBe(state)
        expect(chip?.getAttribute("title")).toBe(texts[state])
        expect(chip?.className).toContain(`jamat-sessions__automation--${state}`)
      }
      expect(rowOf(container, "noted").querySelector(".jamat-sessions__automation")?.getAttribute("title"))
        .toBe("Waiting for the SVN review.")
    })

    it("puts the chip, the worktree mark and the agent mark last before the actions, without empty slots", async () =>
    {
      const mixed = SessionsFixtures.mixed()
      const base = sessionOf(mixed, "s-working")
      const ended = { ...base, sessionId: "ended", title: "ended", life: "ended" as const, exitCode: 3,
        outcome: "failed" as const, automationState: "blocked" as const,
        agent: { agentId: "claude" as const, accountId: "work", accountLabel: "Work" } }
      const plain = { ...base, sessionId: "plain", title: "plain", worktree: undefined }
      const shell = { ...base, sessionId: "shell", title: "shell", kind: "shell" as const, agent: undefined, worktree: undefined }
      const { container } = await mount({ ...mixed, sessions: [ended, plain, shell] }, null, undefined, [], ["ended"])
      showAll(container)
      expect(lastThree(rowOf(container, "ended")))
        .toEqual(["jamat-sessions__automation", "jamat-sessions__worktree", "jamat-sessions__agent"])
      expect(rowOf(container, "ended").querySelector("[data-account-badge]")).not.toBeNull()
      expect(rowOf(container, "ended").querySelector(".jamat-sessions__exit")).not.toBeNull()
      expect(rowOf(container, "plain").querySelector(".jamat-sessions__automation")).toBeNull()
      expect(rowOf(container, "plain").querySelector(".jamat-sessions__worktree")).toBeNull()
      expect(lastThree(rowOf(container, "plain")).slice(1))
        .toEqual(["jamat-sessions__title", "jamat-sessions__agent"])
      expect(rowOf(container, "shell").querySelector(".jamat-sessions__agent")).toBeNull()
      expect(rowOf(container, "shell").querySelector(".jamat-sessions__worktree")).toBeNull()
    })

    it("draws the completed pill and the done chip side by side with their own classes", async () =>
    {
      const source = SessionsFixtures.mixed()
      const base = sessionOf(source, "s-working")
      const { container } = await mount({ ...source, sessions: [
        { ...base, sessionId: "visible", title: "visible" },
        { ...base, sessionId: "both", title: "both", completed: true, automationState: "completed" },
      ] })
      showAll(container)
      const row = rowOf(container, "both")
      expect(row.querySelector(".jamat-sessions__pill--completed")?.textContent).toBe("completed")
      expect(row.querySelector(".jamat-sessions__automation--completed")?.textContent).toBe("done")
    })

    it("draws the chip on a remote row too", async () =>
    {
      const mixed = SessionsFixtures.mixed()
      const remoteSessions = { ...mixed, sessions: mixed.sessions.map((session) =>
        session.sessionId === "s-working" ? { ...session, automationState: "waiting" as const } : session) }
      const { container } = await mount(mixed, null, remoteSnapshot([outboundEndpoint(remoteSessions, "endpoint-a")]))
      const remote = sectionAfter(container, "Remote")
      const chips = [...remote.querySelectorAll(".jamat-sessions__automation")]
      expect(chips.map((chip) => chip.textContent)).toEqual(["wait"])
    })
  })

  it("explains the completed pill", async () =>
  {
    const { container } = await mount(SessionsFixtures.mixed())
    showAll(container)
    const titlesOf = (selector: string): (string | null)[] =>
      [...container.querySelectorAll(selector)].map((mark) => mark.getAttribute("title"))

    // Counted, not just iterated: an empty result would pass a loop over nothing.
    const completed = titlesOf(".jamat-sessions__pill--completed")
    expect(completed.length).toBeGreaterThan(0)
    for (const title of completed)
      expect(title).toBe("Marked completed by you")
  })

  it("expires tasks using one next-expiry timer without another listing, retaining open rows until close", async () =>
  {
    const endedAt = Date.now()
    const row = { kind: "subagent" as const, agentType: "Explore", description: "Recent work", depth: 1 as const,
      parentSubagentId: null, state: "done" as const, startedAt: endedAt - 1_000, endedAt, model: null, step: null }
    const listing: SessionTaskListing = { kind: "tasks", olderFinished: 9, catchingUp: false, rows: [
      { ...row, subagentId: "first" },
      { ...row, subagentId: "later", endedAt: endedAt + 5_000 },
      { ...row, subagentId: "open", endedAt: endedAt - 40_000 },
    ] }
    const { container, setOpenTasks, taskCalls, unmount } = await mount(
      SessionsFixtures.mixed(), null, undefined, [], [], [], undefined, { "s-working": listing })
    await waitFor(() => expect(container.querySelectorAll("[data-task]")).toHaveLength(2))
    vi.useFakeTimers()
    vi.setSystemTime(endedAt)
    setOpenTasks(["task:s-working:subagent:open"])
    const calls = taskCalls.length
    expect(vi.getTimerCount()).toBe(1)
    await act(async () => { await vi.advanceTimersByTimeAsync(4_999) })
    expect(container.querySelectorAll("[data-task]")).toHaveLength(3)
    await act(async () => { await vi.advanceTimersByTimeAsync(1) })
    expect(container.querySelector("[data-task=\"task:s-working:subagent:first\"]")).toBeNull()
    expect(container.querySelectorAll("[data-task]")).toHaveLength(2)
    expect(vi.getTimerCount()).toBe(1)
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000) })
    expect(container.querySelectorAll("[data-task]")).toHaveLength(1)
    expect(taskCalls).toHaveLength(calls)
    expect(vi.getTimerCount()).toBe(0)
    setOpenTasks([])
    expect(container.querySelectorAll("[data-task]")).toHaveLength(0)
    vi.setSystemTime(endedAt)
    setOpenTasks(["task:s-working:subagent:open"])
    expect(vi.getTimerCount()).toBe(1)
    unmount()
    expect(vi.getTimerCount()).toBe(0)
  })

  it("draws recent finished sub-agents directly without a finished grouping row", async () =>
  {
    const listing: SessionTaskListing = {
      kind: "tasks",
      rows: [
        { kind: "subagent", subagentId: "a1", agentType: "Explore", description: "List the docs", depth: 1,
          parentSubagentId: null, state: "running", startedAt: 1, endedAt: null, model: null, step: "Bash ls docs" },
        { kind: "subagent", subagentId: "a0", agentType: "Explore", description: "Earlier look", depth: 1,
          parentSubagentId: null, state: "done", startedAt: 0, endedAt: Date.now() - 1_000, model: null, step: null },
      ],
      olderFinished: 0,
      catchingUp: false,
    }
    const { container, taskCalls } = await mount(
      SessionsFixtures.mixed(), null, undefined, [], [], [], undefined, { "s-working": listing })

    await waitFor(() => expect(container.querySelector("[data-session=\"s-working\"] .jamat-sessions__task")).toBeTruthy())
    const session = container.querySelector("[data-session=\"s-working\"]")!
    expect([...session.querySelectorAll(".jamat-sessions__task")].map((row) => row.textContent))
      .toEqual(["●ExploreList the docsBash ls docs", "✓ExploreEarlier look"])

    expect(within(session as HTMLElement).queryByRole("button", { name: /finished/ })).toBeNull()
    expect(session.querySelectorAll(".jamat-sessions__task")).toHaveLength(2)
    // `s-done` is completed, so the default `active` filter does not draw it: the poll never asks it.
    expect(container.querySelector("[data-session=\"s-done\"]")).toBeNull()
    expect(taskCalls.flat()).not.toContain("s-done")
  })

  it("draws running requested runs and services as plain child rows with confirmed Stop and failed requested runs with inline Remove", async () =>
  {
    const source = SessionsFixtures.mixed()
    const parent = { ...sessionOf(source, "s-working"), sessionId: "p-1", title: "Parent", worktree: undefined, actions: undefined }
    const baseShell = sessionOf(source, "s-shell")
    const runningReq: SessionInfo = {
      ...baseShell, sessionId: "req-run", title: "ping30", tabTitle: "AppJamatV3 - ping30", life: "live",
      admits: ["finalize"], script: { parentId: "p-1", phase: "inner", scriptId: "requested" },
    }
    const failedReq: SessionInfo = {
      ...baseShell, sessionId: "req-fail", title: "fail2", tabTitle: "AppJamatV3 - fail2", life: "ended",
      outcome: "failed", exitCode: 2, endedAt: Date.now() - 1_000, admits: ["remove"],
      script: { parentId: "p-1", phase: "inner", scriptId: "requested" },
    }
    const service: SessionInfo = {
      ...baseShell, sessionId: "svc-1", title: "dev", tabTitle: "AppJamatV3 - dev", life: "live",
      admits: ["finalize"], script: { parentId: "p-1", phase: "inner", scriptId: "service" },
    }
    const { container, ports } = await mount({ ...source, sessions: [parent, runningReq, failedReq, service] })

    // By default, services appear while requested runs stay hidden until helper processes are enabled.
    expect(rowOf(container, "p-1").querySelector(".jamat-sessions__actions-chip")).toBeNull()
    expect(container.querySelector("[data-session=\"req-run\"]")).toBeNull()
    expect(container.querySelector("[data-session=\"req-fail\"]")).toBeNull()
    expect(labelsOf(container, "svc-1")).toEqual(["Stop"])

    act(() => ports.pushShowHelperProcesses(true))
    expect(labelsOf(container, "req-run")).toEqual(["Stop"])
    expect(labelsOf(container, "svc-1")).toEqual(["Stop"])
    expect(labelsOf(container, "req-fail")).toEqual(["End session"])

    // Stop on a running requested run requires a second click, then stops it.
    fireEvent.click(actionNamed(container, "req-run", "Stop"))
    expect(ports.calls).toEqual([])
    expect(labelsOf(container, "req-run")).toEqual(["Stop?"])
    fireEvent.click(actionNamed(container, "req-run", "Stop?"))
    await waitFor(() => expect(ports.calls).toEqual(["finishMain:req-run"]))

    // Stop on a running service also requires a second click.
    fireEvent.click(actionNamed(container, "svc-1", "Stop"))
    expect(labelsOf(container, "svc-1")).toEqual(["Stop?"])
    fireEvent.click(actionNamed(container, "svc-1", "Stop?"))
    await waitFor(() => expect(ports.calls).toEqual(["finishMain:req-run", "finishMain:svc-1"]))

    // Remove on a failed requested run is offered inline and removes it after confirmation.
    fireEvent.click(actionNamed(container, "req-fail", "End session"))
    expect(labelsOf(container, "req-fail")).toEqual(["End session?"])
    fireEvent.click(actionNamed(container, "req-fail", "End session?"))
    await waitFor(() => expect(ports.calls).toEqual(["finishMain:req-run", "finishMain:svc-1", "remove:req-fail"]))
  })

  it("draws at most three process rows in order, opens Processes on Enter on the more row, and omits the link on remote sessions", async () =>
  {
    const source = SessionsFixtures.mixed()
    const baseShell = sessionOf(source, "s-shell")
    const makeRun = (runId: string, startedAt: number) => ({
      runId, phase: "inner" as const, scriptId: "service" as const, name: runId, title: runId,
      commands: [], state: "running" as const, startedAt, row: true, summary: `${runId} · running`, log: "saved" as const,
    })
    const makeRunSession = (runId: string): SessionInfo => ({
      ...baseShell, sessionId: runId, title: runId, tabTitle: `AppJamatV3 - ${runId}`, life: "live",
      admits: ["finalize"], script: { parentId: "p-1", phase: "inner", scriptId: "service" },
    })
    const parent: SessionInfo = {
      ...sessionOf(source, "s-working"),
      sessionId: "p-1",
      title: "Parent",
      worktree: undefined,
      actions: undefined,
      scripts: { runs: [makeRun("svc-1", 1_000), makeRun("svc-2", 4_000), makeRun("svc-3", 5_000)] },
    }
    const snapshot: SessionsSnapshot = {
      ...source,
      sessions: [parent, makeRunSession("svc-1"), makeRunSession("svc-2"), makeRunSession("svc-3")],
    }
    const listing: SessionTaskListing = {
      kind: "tasks",
      olderFinished: 0,
      catchingUp: false,
      rows: [
        { kind: "shell", shellId: "sh-1", command: "codex exec a", description: null, state: "running", startedAt: 2_000, endedAt: null, runs: "agent" },
        { kind: "shell", shellId: "sh-2", command: "codex exec b", description: null, state: "running", startedAt: 3_000, endedAt: null, runs: "agent" },
        { kind: "shell", shellId: "sh-cmd", command: "Get-ChildItem", description: null, state: "running", startedAt: 6_000, endedAt: null, runs: "command" },
      ],
    }
    const remoteParent: SessionInfo = {
      ...parent,
      scripts: { runs: [makeRun("r-1", 1_000), makeRun("r-2", 2_000), makeRun("r-3", 3_000), makeRun("r-4", 4_000)] },
    }
    const remoteSessions: SessionsSnapshot = {
      ...source,
      sessions: [remoteParent, makeRunSession("r-1"), makeRunSession("r-2"), makeRunSession("r-3"), makeRunSession("r-4")],
    }
    const { container, commands, finishRequests } = await mount(
      snapshot,
      null,
      remoteSnapshot([outboundEndpoint(remoteSessions, "endpoint-a")]),
      [], [], [], SessionsGroupsState.defaultsConst,
      { "p-1": listing },
    )
    const execute = vi.spyOn(commands, "execute").mockReturnValue("handled")

    await waitFor(() => expect(container.querySelector("[data-session=\"p-1\"] [data-processes-more=\"3\"]")).toBeTruthy())
    const localParent = container.querySelector("[data-session=\"p-1\"]")!
    const drawnChildren = [...localParent.querySelectorAll(".jamat-sessions__tasks > *")]
    expect(drawnChildren.map((el) => el.getAttribute("data-session") ?? el.getAttribute("data-processes-more")))
      .toEqual(["svc-3", "svc-2", "3"])
    expect(localParent.querySelector("[data-session=\"svc-1\"]")).toBeNull()

    // Shown run is found by SessionsTreeChoices.sessionNodeOf; hidden run is absent.
    let shownFound = false
    let hiddenFound = true
    act(() =>
    {
      shownFound = finishRequests.request("svc-3")
      hiddenFound = finishRequests.request("svc-1")
    })
    expect(shownFound).toBe(true)
    expect(hiddenFound).toBe(false)

    const more = localParent.querySelector<HTMLElement>("[data-processes-more=\"3\"]")!
    expect(more.textContent).toContain("and 3 more…")
    expect(more.textContent).toContain("open processes")
    fireEvent.keyDown(more, { key: "Enter" })
    expect(execute.mock.calls).toEqual([["session.showProcesses", { sessionId: "p-1" }]])

    const remote = sectionAfter(container, "Remote")
    const remoteMore = remote.querySelector<HTMLElement>("[data-processes-more=\"2\"]")!
    expect(remoteMore.textContent).toBe("and 2 more…")
    expect(remoteMore.getAttribute("role")).toBeNull()
    expect(remoteMore.querySelector(".jamat-sessions__task-more-link")).toBeNull()
  })

  it("replaces the row button with the primary workflow action and confirms it once Session actions is open", async () =>
  {
    const snapshot = SessionsFixtures.mixed()
    const working = sessionOf(snapshot, "s-working")
    delete working.worktree
    working.actions = { sections: [{
      kind: "main-finish",
      workflowId: "main-finish:s-working:1",
      title: "Finish of s-working",
      badge: "changes to commit",
      summary: "2 changed files (SVN)",
      open: true,
      rounds: [{ title: "Finish", steps: [{ key: "changes", title: "Changes of this session", detail: "2 changed files", state: "waits", startedAt: 1, endedAt: null, target: { kind: "none" } }] }],
      actions: [
        { id: "commit-close", label: "Commit & close", primary: true, place: "step",
          command: { operation: "sessions.finishMain", body: { mainChoice: "commit-close" } } },
        { id: "cancel-finish", label: "Back to work", primary: false },
      ],
    }] }
    const { container, control, setOpenWorkflows } = await mount(snapshot)
    control.on("sessionTasks.openWorkflow", ControlBridgeFixture.done())
    control.on("sessions.finishMain", ControlBridgeFixture.done())

    // Before Session actions is active in split view, the row only offers Open actions.
    expect(labelsOf(container, "s-working")).toEqual(["Open actions"])

    setOpenWorkflows(["s-working"])
    expect(labelsOf(container, "s-working")).toEqual(["Commit & close"])

    // First click arms confirmation and keeps Session actions focused without executing yet.
    fireEvent.click(actionNamed(container, "s-working", "Commit & close"))
    expect(labelsOf(container, "s-working")).toEqual(["Commit & close?"])
    expect(rowOf(container, "s-working").className).toContain("jamat-sessions__row--confirming")
    expect(control.bodiesOf("sessions.finishMain")).toEqual([])
    await waitFor(() => expect(control.bodiesOf("sessionTasks.openWorkflow")).toEqual([{ sessionId: "s-working" }]))

    // Second click executes the same operation as the primary button in Session actions.
    fireEvent.click(actionNamed(container, "s-working", "Commit & close?"))
    await waitFor(() => expect(control.bodiesOf("sessions.finishMain")).toEqual([
      { session: AppControl.sessionOf("s-working"), mainChoice: "commit-close" },
    ]))
    expect(labelsOf(container, "s-working")).toEqual(["Commit & close"])
  })

  it("switches a live SVN worktree row from Finish… to Commit & merge once Session actions is open, and executes prepare on confirm", async () =>
  {
    const snapshot = SessionsFixtures.svnWorktrees()
    const svn = sessionOf(snapshot, "s-svn")
    svn.life = "live"
    svn.admits = ["finalize"]
    svn.worktree = { ...svn.worktree!, liveFinish: true }
    svn.actions = { sections: [{
      kind: "finish",
      workflowId: "choose:s-svn",
      title: "Finish of s-svn",
      badge: "not started",
      summary: "Commit & merge updates the worktree.",
      open: false,
      rounds: [],
      actions: [
        { id: "prepare-worktree", label: "Commit & merge", primary: true,
          command: { operation: "sessions.finishWorktree", body: { choice: "commit" } } },
        { id: "discard", label: "Discard", primary: false, confirm: "Discard this worktree?" },
      ],
    }] }
    const { container, control, setOpenWorkflows } = await mount(snapshot)
    control.on("sessionTasks.openWorkflow", ControlBridgeFixture.done())
    control.on("sessions.finishWorktree", ControlBridgeFixture.done())

    expect(labelsOf(container, "s-svn")).toEqual(["Finish…"])
    fireEvent.click(actionNamed(container, "s-svn", "Finish…"))
    await waitFor(() => expect(control.bodiesOf("sessionTasks.openWorkflow")).toEqual([{ sessionId: "s-svn" }]))

    setOpenWorkflows(["s-svn"])
    expect(labelsOf(container, "s-svn")).toEqual(["Commit & merge"])

    fireEvent.click(actionNamed(container, "s-svn", "Commit & merge"))
    expect(labelsOf(container, "s-svn")).toEqual(["Commit & merge?"])
    expect(control.bodiesOf("sessions.finishWorktree")).toEqual([])

    fireEvent.click(actionNamed(container, "s-svn", "Commit & merge?"))
    await waitFor(() => expect(control.bodiesOf("sessions.finishWorktree")).toEqual([
      { session: AppControl.sessionOf("s-svn"), choice: "commit" },
    ]))
  })

  it("keeps Open actions for requiresCommit reviews, disarms when the workflow split closes, and handles working confirmations", async () =>
  {
    const snapshot = SessionsFixtures.svnWorktrees()
    const svn = sessionOf(snapshot, "s-svn")
    svn.actions = { sections: [{
      kind: "finish",
      workflowId: "finish-1",
      title: "Finish",
      badge: "Ready for validation",
      summary: "Review and publish",
      open: true,
      rounds: [{ title: "Finish", steps: [{ key: "review", title: "Review", detail: "", state: "waits", startedAt: 1, endedAt: null, target: { kind: "none" } }] }],
      actions: [{ id: "finish-again", label: "Publish verified changes", primary: true, place: "step", requiresCommit: true,
        command: { operation: "sessions.finishWorktree", body: { choice: "commit" } } }],
    }] }
    const landed = sessionOf(snapshot, "s-landed")
    landed.actions = { sections: [{
      kind: "finish",
      workflowId: "finish-2",
      title: "Finish",
      badge: "Checks failed",
      summary: "Tests failed",
      open: true,
      rounds: [{ title: "Finish", steps: [{ key: "checks", title: "Check test", detail: "failed", state: "waits", startedAt: 1, endedAt: null, target: { kind: "none" } }] }],
      actions: [{ id: "finish-again", label: "Retry checks", primary: true, place: "step",
        command: { operation: "sessions.finishWorktree", body: { choice: "commit" } } }],
    }] }
    const { container, control, setOpenWorkflows } = await mount(snapshot)
    control.on("sessionTasks.openWorkflow", ControlBridgeFixture.done())
    setOpenWorkflows(["s-svn", "s-landed"])

    // requiresCommit stays Open actions even while Session actions is open.
    expect(labelsOf(container, "s-svn")).toEqual(["Open actions"])
    expect(labelsOf(container, "s-landed")).toEqual(["Retry checks"])

    // Arming disarms automatically if Session actions is closed in the split view.
    fireEvent.click(actionNamed(container, "s-landed", "Retry checks"))
    expect(labelsOf(container, "s-landed")).toEqual(["Retry checks?"])
    setOpenWorkflows(["s-svn"])
    expect(labelsOf(container, "s-landed")).toEqual(["Open actions"])

    // Reopen and verify a session-working refusal surfaces Finish anyway.
    setOpenWorkflows(["s-svn", "s-landed"])
    let calls = 0
    control.on("sessions.finishWorktree", () =>
    {
      calls += 1
      return calls === 1
        ? ControlBridgeFixture.library({ ok: false, code: "session-working", detail: "Still working" })
        : ControlBridgeFixture.done()
    })
    fireEvent.click(actionNamed(container, "s-landed", "Retry checks"))
    render(<SessionAskView sessionId="s-landed" />)
    fireEvent.click(actionNamed(container, "s-landed", "Retry checks?"))
    await waitFor(() => expect(document.querySelector("[aria-label=\"Session still works\"]")).toBeTruthy())
    expect(container.querySelector("[aria-label=\"Session still works\"]")).toBeNull()
    const anyway = [...document.querySelectorAll("button")].find((button) => button.textContent === "Finish anyway")!
    fireEvent.click(anyway)
    await waitFor(() => expect(control.bodiesOf("sessions.finishWorktree")).toEqual([
      { session: AppControl.sessionOf("s-landed"), choice: "commit" },
      { session: AppControl.sessionOf("s-landed"), choice: "commit", confirmWorking: true },
    ]))
  })

  it("exposes an active split pane primary button such as Commit files with two-click confirmation and disarms when disabled or cleared", async () =>
  {
    const snapshot = SessionsFixtures.mixed()
    const working = sessionOf(snapshot, "s-working")
    delete working.worktree
    // Even while main-finish is running in committing phase, an active CommitPane exposes Commit files.
    working.actions = { sections: [{
      kind: "main-finish",
      workflowId: "main-finish:s-working:1",
      title: "Finish of s-working",
      badge: "committing",
      summary: "The session commits its changes.",
      open: true,
      rounds: [{ title: "Finish", steps: [{ key: "commit", title: "Commit in the session", detail: "/commit-svn", state: "running", startedAt: 1, endedAt: null, target: { kind: "none" } }] }],
      actions: [{ id: "cancel-finish", label: "Keep the session", primary: false }],
    }] }
    const { container, onOpenTerminal, splitPrimaryActions } = await mount(snapshot)
    expect(labelsOf(container, "s-working")).toEqual([])

    const run = vi.fn()
    act(() => splitPrimaryActions.set("s-working", {
      key: "commit:commit:svn:Q:/app",
      label: "Commit files",
      title: "Q:/app",
      disabled: false,
      run,
    }))
    expect(labelsOf(container, "s-working")).toEqual(["Commit files"])

    // First click opens/focuses the terminal tab without switching split tabs, and arms Commit files?.
    fireEvent.click(actionNamed(container, "s-working", "Commit files"))
    expect(labelsOf(container, "s-working")).toEqual(["Commit files?"])
    expect(rowOf(container, "s-working").className).toContain("jamat-sessions__row--confirming")
    expect(onOpenTerminal).toHaveBeenCalledWith({ kind: "local", sessionId: "s-working" }, working.tabTitle, "preview")
    expect(run).not.toHaveBeenCalled()

    // Becoming disabled disarms automatically.
    act(() => splitPrimaryActions.set("s-working", {
      key: "commit:commit:svn:Q:/app",
      label: "Commit files",
      title: "Q:/app",
      disabled: true,
      run,
    }))
    expect(labelsOf(container, "s-working")).toEqual(["Commit files"])
    expect((actionNamed(container, "s-working", "Commit files") as HTMLButtonElement).disabled).toBe(true)

    // Re-enabling lets two-click confirm invoke the pane's commit callback directly.
    act(() => splitPrimaryActions.set("s-working", {
      key: "commit:commit:svn:Q:/app",
      label: "Commit files",
      title: "Q:/app",
      disabled: false,
      run,
    }))
    fireEvent.click(actionNamed(container, "s-working", "Commit files"))
    fireEvent.click(actionNamed(container, "s-working", "Commit files?"))
    expect(run).toHaveBeenCalledTimes(1)

    // Clearing removes the row button again.
    act(() => splitPrimaryActions.set("s-working", null))
    expect(labelsOf(container, "s-working")).toEqual([])
  })

  it("keeps interrupted and failed agent task rows past 5 s until Close is pressed, without opening their pane", async () =>
  {
    const now = Date.now()
    const oldEnd = now - 60_000
    const taskOf = (taskId: string, title: string, state: AgentTaskInfo["state"], endedAt: number): AgentTaskInfo => ({
      taskId, kind: "git-merge-resolver", title, parentSessionId: "s-working", agentId: "claude", accountId: "main", model: null, effort: null,
      cwd: "C:\\work", state, nativeSessionId: "native-1", cliVersion: null, createdAt: endedAt - 1_000, updatedAt: endedAt,
      endedAt, pending: [], decisions: [], outcome: null, actions: [] })
    const onOpenTask = vi.fn()
    const agentTasks = new Map<string, readonly AgentTaskInfo[]>([["s-working", [
      taskOf("t-int", "Interrupted merge", "interrupted", oldEnd),
      taskOf("t-fail", "Failed merge", "failed", oldEnd + 1),
      taskOf("t-done", "Completed merge", "completed", oldEnd + 2),
    ]]])
    const { container } = await mount(SessionsFixtures.mixed(), null, undefined, [], [], [], undefined, {}, onOpenTask, {}, [], agentTasks)

    expect(container.querySelector("[data-task=\"task:s-working:agent-task:t-int\"]")).toBeTruthy()
    expect(container.querySelector("[data-task=\"task:s-working:agent-task:t-fail\"]")).toBeTruthy()
    expect(container.querySelector("[data-task=\"task:s-working:agent-task:t-done\"]")).toBeNull()

    fireEvent.click(screen.getByRole("button", { name: "Close Interrupted merge" }))
    expect(container.querySelector("[data-task=\"task:s-working:agent-task:t-int\"]")).toBeNull()
    expect(container.querySelector("[data-task=\"task:s-working:agent-task:t-fail\"]")).toBeTruthy()
    expect(onOpenTask).not.toHaveBeenCalled()
  })

  it("shows section session counts and signals unread or waiting rows when a section is folded (T1)", async () =>
  {
    const base = withActivity(SessionsFixtures.mixed(), ["s-working"], "waiting")
    await mount(
      base,
      "together",
      { revision: 1, outbound: [], inbound: [] },
      [],
      [],
      [{ key: "session:s-working", group: "pinned" }],
      undefined,
      {},
      undefined,
      {},
      ["pinned"],
    )
    const pinnedToggle = screen.getByRole("button", { name: "Expand Pinned" })
    expect(pinnedToggle.querySelector(".jamat-sessions__section-count")?.textContent).toBe("1")
    expect(pinnedToggle.className).toContain("jamat-sessions__section-toggle--attention")
    expect(pinnedToggle.querySelector(".jamat-sessions__section-attention")?.textContent).toBe("1")

    fireEvent.click(pinnedToggle)
    const expandedToggle = screen.getByRole("button", { name: "Collapse Pinned" })
    expect(expandedToggle.querySelector(".jamat-sessions__section-attention")).toBeNull()
    expect(expandedToggle.querySelector(".jamat-sessions__section-count")?.textContent).toBe("1")
  })

  it("compacts a single-project category onto one row while keeping two levels for multi-project categories (T2)", async () =>
  {
    const source = SessionsFixtures.mixed()
    const base = sessionOf(source, "s-working")
    const secondNode: SessionInfo = {
      ...base,
      sessionId: "s-second-node",
      title: "Second project",
      project: { kind: "project", categoryId: "nodejs", projectName: "SecondNode", projectPath: "C:/Projects/NodeJs/SecondNode" },
    }
    const { container } = await mount({ ...source, sessions: [...source.sessions, secondNode] })

    // Web has one project -> compact row `Web › WebJamatAdmin`.
    const compactRows = [...container.querySelectorAll(".jamat-sessions__group-row--compact")]
    expect(compactRows.some((row) =>
      row.querySelector(".jamat-sessions__compact-category")?.textContent === "Web"
      && row.querySelector(".jamat-sessions__compact-project")?.textContent === "WebJamatAdmin")).toBe(true)
    // NodeJs has two projects -> separate category row, not compact.
    expect(compactRows.some((row) =>
      row.querySelector(".jamat-sessions__compact-category")?.textContent === "NodeJs")).toBe(false)
  })

  it("draws the waiting-children chip beside bot state, clears it when the child ends, and guards Finish on a parent with live children", async () =>
  {
    const source = SessionsFixtures.mixed()
    const base = { ...sessionOf(source, "s-working"), worktree: undefined }
    const parent: SessionInfo = {
      ...base,
      sessionId: "p-177",
      title: "177 - UI - screen toolbars",
      titleParts: { number: "177", sessionNumber: "177", reference: null, name: "UI - screen toolbars" },
      tabTitle: "AppJamatV3 - 177 - UI - screen toolbars",
      automationState: "working",
      note: "Parent note stays independent",
      admits: ["finalize"],
    }
    const child: SessionInfo = {
      ...base,
      sessionId: "c-182",
      title: "182-p261214-001e - Item actions in the screen",
      titleParts: { number: "182-p261214-001e", sessionNumber: "182", reference: "p261214-001e", name: "Item actions in the screen" },
      tabTitle: "AppJamatV3 - 182-p261214-001e - Item actions in the screen",
      parent: { sessionId: "p-177", kind: "worktree", sameProject: true },
      source: { kind: "plan", path: "C:/Projects/NodeJs/AppJamatV3/.aidocs/plans/2026-12-14-001e-plan.md", label: null, caller: null },
    }
    const snapshot: SessionsSnapshot = { ...source, sessions: [parent, child] }
    const { container, ports, onOpenTerminal } = await mount(snapshot)
    render(<SessionAskView sessionId="p-177" />)

    const parentRow = rowOf(container, "p-177")
    const chip = parentRow.querySelector(".jamat-sessions__waiting-children")
    expect(chip?.textContent).toBe("\u29d7 182")
    expect(chip?.getAttribute("data-waiting-children")).toBe("182")
    expect(chip?.getAttribute("title")).toBe("Waiting for 182 (p261214-001e). Do not close.")
    // The hidden chip's child opens from the first button of the strip, with Finish still the last.
    const labels = labelsOf(container, "p-177")
    expect(labels[0]).toBe("\u29d7 182")
    expect(labels.at(-1)).toBe("Finish")
    expect(actionNamed(container, "p-177", "⧗ 182").classList.contains("jamat-sessions__action--accent")).toBe(true)
    expect(actionNamed(container, "p-177", "Finish").classList.contains("jamat-sessions__action--accent")).toBe(false)
    fireEvent.click(actionNamed(container, "p-177", "\u29d7 182"))
    expect(onOpenTerminal).toHaveBeenCalledWith({ kind: "local", sessionId: "c-182" }, child.tabTitle, "preview")
    fireEvent.doubleClick(actionNamed(container, "p-177", "\u29d7 182"))
    expect(onOpenTerminal).toHaveBeenCalledWith({ kind: "local", sessionId: "c-182" }, child.tabTitle, "permanent")
    expect(ports.calls).toEqual([])
    // Bot state chip and note remain independent.
    expect(parentRow.querySelector(".jamat-sessions__automation")?.textContent).toBe("auto")
    expect(parentRow.querySelector(".jamat-sessions__automation")?.getAttribute("title")).toBe("Parent note stays independent")

    // Clicking Finish asks in the parent's Session actions, never above the tree; Cancel keeps the parent running.
    fireEvent.click(actionNamed(container, "p-177", "Finish"))
    expect(container.querySelector("[aria-label=\"Live child sessions\"]")).toBeNull()
    const guard = await waitFor(() =>
    {
      const el = document.querySelector("[aria-label=\"Live child sessions\"]")
      expect(el).toBeTruthy()
      return el!
    })
    expect(guard.textContent).toContain("177 - UI - screen toolbars is waiting for 182 (p261214-001e). Finish anyway?")
    expect(ports.calls).toEqual([])
    fireEvent.click(within(guard as HTMLElement).getByRole("button", { name: "Cancel" }))
    expect(document.querySelector("[aria-label=\"Live child sessions\"]")).toBeNull()
    expect(ports.calls).toEqual([])

    // Confirming "Finish anyway" proceeds to finishMain.
    fireEvent.click(actionNamed(container, "p-177", "Finish"))
    const guard2 = await waitFor(() =>
    {
      const el = document.querySelector("[aria-label=\"Live child sessions\"]")
      expect(el).toBeTruthy()
      return el!
    })
    fireEvent.click(within(guard2 as HTMLElement).getByRole("button", { name: "Finish anyway" }))
    await waitFor(() => expect(ports.calls).toEqual(["finishMain:p-177"]))

    // Once the child ends, the waiting-children chip disappears automatically.
    await act(() =>
    {
      ports.push({
        ...snapshot,
        revision: snapshot.revision + 1,
        sessions: [parent, { ...child, life: "ended", endedAt: Date.now() }],
      })
      return Promise.resolve()
    })
    await waitFor(() =>
      expect(rowOf(container, "p-177").querySelector(".jamat-sessions__waiting-children")).toBeNull())
  })

  it("moves a session under another via context menu, detaches it, supports drag-drop, and updates tree and waiting chip", async () =>
  {
    const source = SessionsFixtures.mixed()
    const base = sessionOf(source, "s-working")
    const p1: SessionInfo = {
      ...base,
      sessionId: "p-157",
      title: "157 - Coordinator",
      titleParts: { number: "157", sessionNumber: "157", reference: null, name: "Coordinator" },
      tabTitle: "AppJamatV3 - 157 - Coordinator",
    }
    const p2: SessionInfo = {
      ...base,
      sessionId: "p-158",
      title: "158 - Other coordinator",
      titleParts: { number: "158", sessionNumber: "158", reference: null, name: "Other coordinator" },
      tabTitle: "AppJamatV3 - 158 - Other coordinator",
    }
    const child: SessionInfo = {
      ...base,
      sessionId: "c-186",
      title: "186 - Planning A",
      titleParts: { number: "186", sessionNumber: "186", reference: null, name: "Planning A" },
      tabTitle: "AppJamatV3 - 186 - Planning A",
    }
    const snapshot: SessionsSnapshot = { ...source, sessions: [p1, p2, child] }
    const { container, ports } = await mount(snapshot)

    // Context menu on unlinked child shows Move under session… but not Detach.
    fireEvent.contextMenu(rowOf(container, "c-186"))
    expect(menuTitles()).toContain("Move under session…")
    expect(menuTitles()).not.toContain("Detach")
    clickMenuItem("Move under session…")

    const dialog = screen.getByRole("dialog", { name: "Move under session" })
    fireEvent.change(within(dialog).getByLabelText("Parent session"), { target: { value: "p-157" } })
    fireEvent.click(within(dialog).getByRole("button", { name: "Move" }))
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Move under session" })).toBeNull())
    expect(ports.parentCalls).toEqual([{ sessionId: "c-186", parent: { sessionId: "p-157", kind: "subsession" } }])

    // Snapshot update nests c-186 under p-157 and puts the waiting chip on p-157.
    const linked: SessionsSnapshot = {
      ...snapshot,
      revision: snapshot.revision + 1,
      sessions: [p1, p2, { ...child, parent: { sessionId: "p-157", kind: "subsession", sameProject: true } }],
    }
    await act(() => { ports.push(linked); return Promise.resolve() })
    await waitFor(() =>
      expect(rowOf(container, "p-157").querySelector(".jamat-sessions__waiting-children")?.textContent).toBe("\u29d7 186"))
    expect(rowOf(container, "p-158").querySelector(".jamat-sessions__waiting-children")).toBeNull()

    // Dragging c-186 onto p-158 moves it under p-158 as a subsession.
    const data = new Map<string, string>()
    const dataTransfer = {
      types: [] as string[],
      setData: (format: string, value: string) => { data.set(format, value); dataTransfer.types = [...data.keys()] },
      getData: (format: string) => data.get(format) ?? "",
      effectAllowed: "none",
      dropEffect: "none",
    }
    fireEvent.dragStart(rowOf(container, "c-186"), { dataTransfer })
    expect(dataTransfer.effectAllowed).toBe("copyMove")
    fireEvent.dragOver(rowOf(container, "p-158"), { dataTransfer })
    fireEvent.drop(rowOf(container, "p-158"), { dataTransfer })
    await waitFor(() => expect(ports.parentCalls).toHaveLength(2))
    expect(ports.parentCalls[1]).toEqual({ sessionId: "c-186", parent: { sessionId: "p-158", kind: "subsession" } })

    // Context menu on linked child offers Detach and clears the parent link.
    fireEvent.contextMenu(rowOf(container, "c-186"))
    expect(menuTitles()).toContain("Detach")
    clickMenuItem("Detach")
    await waitFor(() => expect(ports.parentCalls).toHaveLength(3))
    expect(ports.parentCalls[2]).toEqual({ sessionId: "c-186", parent: null })
  })

  it("renders a dual-id session with its full id first and outside the truncated name span", async () =>
  {
    const source = SessionsFixtures.mixed()
    const base = sessionOf(source, "s-working")
    const ticket: SessionInfo = {
      ...base,
      sessionId: "s-ticket",
      title: "364-i144 - Finish counts a file another session wrote",
      titleParts: { number: "364-i144", sessionNumber: "364", reference: "i144", name: "Finish counts a file another session wrote" },
      tabTitle: "AppJamatV3 - 364-i144 - Finish counts a file another session wrote",
    }
    const plan: SessionInfo = {
      ...base,
      sessionId: "s-plan",
      title: "332-t261210-001e - Plan and ticket sessions start in the owner member directory",
      titleParts: { number: "332-t261210-001e", sessionNumber: "332", reference: "t261210-001e", name: "Plan and ticket sessions start in the owner member directory" },
      tabTitle: "AppJamatV3 - 332-t261210-001e - Plan and ticket sessions start in the owner member directory",
    }
    const unnumbered: SessionInfo = {
      ...base,
      sessionId: "s-plain",
      title: "Alpha worktree",
      titleParts: { number: null, sessionNumber: null, reference: null, name: "Alpha worktree" },
      tabTitle: "AppJamatV3 - Alpha worktree",
    }
    const { container } = await mount({ ...source, sessions: [ticket, plan, unnumbered] })

    for (const item of [
      { id: "s-ticket", prefix: "364 - i144", rest: " - Finish counts a file another session wrote" },
      { id: "s-plan", prefix: "332 - t261210-001e", rest: " - Plan and ticket sessions start in the owner member directory" },
    ])
    {
      const button = rowOf(container, item.id).querySelector(".jamat-sessions__title")!
      const inner = button.querySelector(".jamat-sessions__title-inner")!
      const children = [...inner.children]
      expect(children.map((el) => el.className)).toEqual(["jamat-sessions__title-id", "jamat-sessions__title-name"])
      expect(children[0].textContent).toBe(item.prefix)
      expect(children[1].textContent).toBe(item.rest)
      expect(children[1].textContent).not.toContain(item.prefix)
      expect(button.textContent).toBe(`${item.prefix}${item.rest}`)
      expect(button.querySelector(".jamat-sessions__title-reference")).toBeNull()
    }

    const plainButton = rowOf(container, "s-plain").querySelector(".jamat-sessions__title")!
    expect(plainButton.querySelector(".jamat-sessions__title-id")).toBeNull()
    expect(plainButton.querySelector(".jamat-sessions__title-name")?.textContent).toBe("Alpha worktree")
    expect(plainButton.textContent).toBe("Alpha worktree")
  })

  it("renders YOU and JAMAT state-card chips with primary arming and keeps changed worktree notice on End session (D12, WS-RMV-15)", async () =>
  {
    const base = SessionsFixtures.svnWorktrees()
    const waitingSession: SessionInfo = {
      ...base.sessions[0],
      sessionId: "s-card-you",
      title: "014 - fix",
      actions: {
        sections: [{
          kind: "finish",
          workflowId: "wf-you",
          title: "Finish",
          badge: "checks failed",
          summary: "Check lint failed",
          open: true,
          rounds: [],
          actions: [],
          card: {
            state: "checks-failed",
            who: "you",
            title: "Checks failed",
            happened: "Check lint failed.",
            why: "Finish publishes only changes whose checks pass.",
            primary: { id: "solve-with-agent", label: "Fix with helper", primary: true, localOnly: true },
            alternatives: [],
            more: [],
            chip: { who: "you", state: "checks failed", primary: "Fix with helper" },
          },
        }],
      },
    }
    const runningSession: SessionInfo = {
      ...base.sessions[0],
      sessionId: "s-card-jamat",
      title: "015 - sync",
      actions: {
        sections: [{
          kind: "finish",
          workflowId: "wf-jamat",
          title: "Finish",
          badge: "syncing",
          summary: "Syncing",
          open: true,
          rounds: [],
          actions: [],
          card: {
            state: "syncing",
            who: "jamat",
            title: "Syncing with HEAD",
            happened: "Bringing in 2 revisions.",
            why: "Checks run next.",
            primary: null,
            alternatives: [],
            more: [],
            chip: { who: "jamat", state: "syncing" },
          },
        }],
      },
    }
    const changedEnded: SessionInfo = {
      ...base.sessions[0],
      sessionId: "s-changed-wt",
      title: "016 - changed",
      life: "ended",
      completed: undefined,
      admits: ["remove"],
      worktree: {
        ...base.sessions[0].worktree!,
        kind: "svn",
        diff: { added: 1, removed: 0, changedFiles: 2, capturedAt: 10 },
      },
    }
    const { container } = await mount({ ...base, sessions: [waitingSession, runningSession, changedEnded] })

    const youRow = rowOf(container, "s-card-you")
    expect(youRow.querySelector(".jamat-sessions__actions-chip")?.textContent).toBe("YOU · checks failed")
    expect(labelsOf(container, "s-card-you")).toEqual(["Fix with helper"])
    fireEvent.click(actionNamed(container, "s-card-you", "Fix with helper"))
    expect(labelsOf(container, "s-card-you")).toEqual(["Fix with helper?"])

    const jamatRow = rowOf(container, "s-card-jamat")
    expect(jamatRow.querySelector(".jamat-sessions__actions-chip")?.textContent).toBe("JAMAT · syncing")
    expect(labelsOf(container, "s-card-jamat")).toEqual([])

    fireEvent.click(actionNamed(container, "s-changed-wt", "End session"))
    expect(labelsOf(container, "s-changed-wt")).toEqual(["End session (worktree kept)?"])
  })
})
