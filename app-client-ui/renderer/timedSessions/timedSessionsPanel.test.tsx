import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import type {
  TimedSessionRunRecord,
  TimedSessionsListView,
  TimedSessionView,
} from "../../../lib-orchestrator/timedSessions/timedSessionsApi.types"
import { TimedSessionsPanel } from "./timedSessionsPanel"
import { TimedSessionsSelectionStore } from "./timedSessionsSelectionStore"

function makeView(overrides: Partial<TimedSessionView> = {}): TimedSessionView
{
  return {
    schedule: {
      id: "mhc-morning-scan",
      name: "Morning MHC security scan",
      enabled: true,
      schedule: { kind: "weekly", days: [1, 2, 3, 4, 5], hour: 7, minute: 30 },
      timezone: "local",
      target: { mode: "project", categoryId: "ai", projectPath: "D:/Work/Ai/SecurityAudits" },
      isolation: { mode: "wc" },
      launch: {
        agentId: "claude",
        model: "opus",
        effort: "high",
        account: { mode: "default" },
        prompt: "Run morning MHC report.",
        titleTemplate: "Morning MHC scan {date}",
        color: "teal",
        groupId: "pinned",
        automationState: "working",
        openTab: false,
      },
      policies: { onOverlap: "skip", onMissed: { mode: "catch-up", maxWindowMinutes: 720 } },
      origin: { kind: "cli", sessionId: "341", createdAt: "2026-12-11T06:00:00.000Z" },
    },
    summary: "Every weekday (Mo-Fr) at 07:30",
    normalizedCron: "30 7 * * 1-5",
    resolvedTimezone: "Europe/Prague",
    nextRunAt: "2026-12-14T06:30:00.000Z",
    upcoming: ["2026-12-14T06:30:00.000Z", "2026-12-15T06:30:00.000Z", "2026-12-16T06:30:00.000Z"],
    lastRun: {
      runId: "r1",
      scheduleId: "mhc-morning-scan",
      scheduleName: "Morning MHC security scan",
      trigger: "schedule",
      scheduledFor: "2026-12-11T06:30:00.000Z",
      at: "2026-12-11T06:30:02.000Z",
      status: "started",
      sessionId: "sess-168",
      sessionTitle: "168 - Morning MHC scan 12-11",
    },
    waiting: null,
    activeSessionIds: ["sess-168"],
    scheduleError: null,
    ...overrides,
  }
}

function mockClient(options: {
  list: TimedSessionsListView
  history?: readonly TimedSessionRunRecord[]
})
{
  const calls: { operation: string; body: unknown }[] = []
  let currentList = options.list
  let subscriber: (() => void) | null = null
  const confirm = vi.fn(async () => ({ ok: true as const, value: true }))

  const call = vi.fn(async (operation: string, body: unknown) =>
  {
    calls.push({ operation, body })
    if (operation === "timedSessions.list")
      return { ok: true as const, value: { ok: true as const, value: currentList } }
    if (operation === "timedSessions.history")
      return { ok: true as const, value: { ok: true as const, value: { runs: options.history ?? [] } } }
    if (operation === "timedSessions.preview")
      return {
        ok: true as const,
        value: {
          ok: true as const,
          value: {
            valid: true,
            error: null,
            normalizedCron: "30 7 * * 1-5",
            summary: "Every weekday (Mo-Fr) at 07:30",
            resolvedTimezone: "Europe/Prague",
            upcoming: ["2026-12-14T06:30:00.000Z"],
          },
        },
      }
    if (operation === "timedSessions.setEnabled")
    {
      const req = body as { pausedAll?: boolean; scheduleId?: string; enabled?: boolean }
      if (req.pausedAll !== undefined)
        currentList = { ...currentList, pausedAll: req.pausedAll }
      else if (req.scheduleId !== undefined)
        currentList = {
          ...currentList,
          schedules: currentList.schedules.map((entry) =>
            entry.schedule.id === req.scheduleId
              ? { ...entry, schedule: { ...entry.schedule, enabled: Boolean(req.enabled) } }
              : entry),
        }
      return { ok: true as const, value: { ok: true as const, value: currentList } }
    }
    if (operation === "timedSessions.runNow")
      return {
        ok: true as const,
        value: {
          ok: true as const,
          value: {
            run: {
              runId: "r-manual",
              scheduleId: "mhc-morning-scan",
              scheduleName: "Morning MHC security scan",
              trigger: "manual",
              scheduledFor: null,
              at: "2026-12-11T10:00:00.000Z",
              status: "started",
              sessionId: "sess-169",
              sessionTitle: "169 - Morning MHC scan 12-11",
            },
          },
        },
      }
    if (operation === "timedSessions.create" || operation === "timedSessions.update")
      return { ok: true as const, value: { ok: true as const, value: makeView() } }
    if (operation === "timedSessions.delete")
      return { ok: true as const, value: { ok: true as const, value: { scheduleId: "mhc-morning-scan", deleted: true } } }
    if (operation === "tabs.open")
      return { ok: true as const, value: { ok: true as const, value: { panelId: "p1" } } }
    if (operation === "projects.list")
      return {
        ok: true as const,
        value: {
          ok: true as const,
          value: {
            categories: [{
              category: { id: "ai", label: "Ai", path: "D:/Work/Ai", available: true },
              listing: {
                ok: true as const,
                value: {
                  entries: [],
                  projects: [{ name: "SecurityAudits", path: "D:/Work/Ai/SecurityAudits", lastActivity: null }],
                  virtualFolders: [],
                },
              },
            }],
          },
        },
      }
    if (operation === "agents.describe")
      return {
        ok: true as const,
        value: {
          ok: true as const,
          value: {
            agents: [{
              agentId: "claude",
              configuredModel: "opus",
              models: [{ id: "opus", label: "Opus (newest)", kind: "alias", context: 200_000, efforts: ["low", "medium", "high"] }],
            }],
          },
        },
      }
    if (operation === "accounts.list")
      return { ok: true as const, value: { ok: true as const, value: [] } }
    if (operation === "sessionGroups.list")
      return { ok: true as const, value: { ok: true as const, value: [{ id: "scheduled-sessions", title: "Scheduled sessions" }, { id: "pinned", title: "Pinned" }, { id: "none", title: "Sessions" }] } }
    return { ok: true as const, value: { ok: true as const, value: {} } }
  })

  ;(window as unknown as { appClient: unknown }).appClient = {
    control: { call },
    dialog: { confirm, pickDirectory: vi.fn(async () => ({ ok: true as const, value: null })) },
    onTimedSessionsChanged: (cb: () => void) => { subscriber = cb; return () => { subscriber = null } },
  }

  return { calls, confirm, notify: () => subscriber?.() }
}

describe("TimedSessionsPanel", () =>
{
  afterEach(() => { cleanup() })

  it("renders empty state when no schedules exist", async () =>
  {
    mockClient({
      list: { revision: 1, pausedAll: false, localTimezone: "Europe/Prague", lastCatchUpNotice: null, schedules: [] },
    })
    render(<TimedSessionsPanel />)
    expect(await screen.findByText("No timed sessions yet")).toBeTruthy()
  })

  it("renders master-detail view, toggles enable/pause-all, runs now and opens session links", async () =>
  {
    const view = makeView()
    const env = mockClient({
      list: { revision: 1, pausedAll: false, localTimezone: "Europe/Prague", lastCatchUpNotice: null, schedules: [view] },
      history: [view.lastRun!],
    })

    render(<TimedSessionsPanel />)
    expect(await screen.findByRole("heading", { name: "Morning MHC security scan" })).toBeTruthy()
    expect(screen.getByText("CLI")).toBeTruthy()

    // Click session link in recent runs table
    const sessionLink = await screen.findByRole("button", { name: /^168 - Morning MHC scan 12-11 →$/ })
    fireEvent.click(sessionLink)
    await waitFor(() => expect(env.calls.some((c) => c.operation === "tabs.open")).toBe(true))

    // Run now
    fireEvent.click(screen.getByRole("button", { name: /Run now/ }))
    await waitFor(() => expect(env.calls.some((c) => c.operation === "timedSessions.runNow")).toBe(true))

    // Toggle individual switch
    fireEvent.click(screen.getByRole("switch", { name: /Toggle Morning MHC security scan/ }))
    await waitFor(() => expect(env.calls.some((c) => c.operation === "timedSessions.setEnabled")).toBe(true))

    // Pause all
    fireEvent.click(screen.getByRole("button", { name: "Pause all" }))
    expect(await screen.findByText("All paused")).toBeTruthy()
  })

  it("opens editor on + New schedule, shows live preview, and submits timedSessions.create", async () =>
  {
    const env = mockClient({
      list: { revision: 1, pausedAll: false, localTimezone: "Europe/Prague", lastCatchUpNotice: null, schedules: [] },
    })

    render(<TimedSessionsPanel />)
    await screen.findByText("No timed sessions yet")

    fireEvent.click(screen.getByRole("button", { name: "+ New schedule" }))
    expect(await screen.findByText(/VALID SCHEDULE/)).toBeTruthy()

    fireEvent.change(screen.getByPlaceholderText("Morning MHC security scan"), { target: { value: "Nightly audit" } })
    fireEvent.change(screen.getByLabelText("Initial prompt"), { target: { value: "Run nightly audit" } })
    const group = screen.getByLabelText<HTMLSelectElement>("Group")
    expect([...group.options].map((option) => option.textContent)).toEqual(["None", "Scheduled sessions", "Pinned"])
    expect(group.value).toBe("scheduled-sessions")
    fireEvent.click(screen.getByRole("button", { name: "Save schedule" }))

    await waitFor(() => expect(env.calls.some((c) => c.operation === "timedSessions.create")).toBe(true))
    const created = env.calls.find((c) => c.operation === "timedSessions.create")!.body as { schedule: { launch: { groupId?: string } } }
    expect(created.schedule.launch.groupId).toBe("scheduled-sessions")
  })

  it("saves None as a choice of its own and reads a schedule without a group as Scheduled sessions", async () =>
  {
    const { groupId: _group, ...launch } = makeView().schedule.launch
    const env = mockClient({
      list: { revision: 1, pausedAll: false, localTimezone: "Europe/Prague", lastCatchUpNotice: null,
        schedules: [makeView({ schedule: { ...makeView().schedule, launch } })] },
    })

    render(<TimedSessionsPanel />)
    expect(await screen.findByText(/teal · Scheduled sessions/)).toBeTruthy()
    fireEvent.click(screen.getByRole("button", { name: "Edit" }))
    expect(screen.getByLabelText<HTMLSelectElement>("Group").value).toBe("scheduled-sessions")
    fireEvent.change(screen.getByLabelText("Group"), { target: { value: "none" } })
    fireEvent.click(screen.getByRole("button", { name: "Save schedule" }))

    await waitFor(() => expect(env.calls.some((c) => c.operation === "timedSessions.update")).toBe(true))
    const updated = env.calls.find((c) => c.operation === "timedSessions.update")!.body as { schedule: { launch: { groupId?: string } } }
    expect(updated.schedule.launch.groupId).toBe("none")
  })

  it("says that a due run waits for the Host instead of showing the previous failure", async () =>
  {
    const failed = { ...makeView().lastRun!, status: "failed" as const, reason: "Old failure" }
    mockClient({
      list: { revision: 1, pausedAll: false, localTimezone: "Europe/Prague", lastCatchUpNotice: null, schedules: [makeView({
        lastRun: failed,
        waiting: { scheduledFor: "2026-12-14T06:30:00.000Z", since: "2026-12-14T06:30:05.000Z", reason: "The Host is starting" },
      })] },
    })

    render(<TimedSessionsPanel />)
    expect(await screen.findByText("⏳ Waiting for the Host: The Host is starting")).toBeTruthy()
    expect(screen.getByText(/waits for the Host and is\s+retried automatically: The Host is starting/)).toBeTruthy()
    expect(screen.queryByText("LAUNCH FAILED")).toBeNull()
  })

  it("honors TimedSessionsSelectionStore to jump to a requested schedule", async () =>
  {
    const s1 = makeView({ schedule: { ...makeView().schedule, id: "first", name: "First rule" } })
    const s2 = makeView({ schedule: { ...makeView().schedule, id: "second", name: "Second rule" } })
    mockClient({
      list: { revision: 1, pausedAll: false, localTimezone: "Europe/Prague", lastCatchUpNotice: null, schedules: [s1, s2] },
    })
    const store = new TimedSessionsSelectionStore()
    store.request("second")
    render(<TimedSessionsPanel selectionStore={store} />)
    expect(await screen.findByRole("heading", { name: "Second rule" })).toBeTruthy()
  })

  it("offers Replace a completed run in the editor and displays Overlap: Replace completed in detail view", async () =>
  {
    const view = makeView({
      schedule: {
        ...makeView().schedule,
        policies: { onOverlap: "replace-completed", onMissed: { mode: "catch-up", maxWindowMinutes: 240 } },
      },
    })
    const env = mockClient({
      list: { revision: 1, pausedAll: false, localTimezone: "Europe/Prague", lastCatchUpNotice: null, schedules: [view] },
    })

    render(<TimedSessionsPanel />)
    expect(await screen.findByText(/Overlap: Replace completed/)).toBeTruthy()

    fireEvent.click(screen.getByRole("button", { name: "Edit" }))
    const overlap = screen.getByLabelText<HTMLSelectElement>("Overlap policy")
    expect([...overlap.options].map((option) => option.textContent)).toContain("Replace a completed run")
    expect(overlap.value).toBe("replace-completed")
    fireEvent.click(screen.getByRole("button", { name: "Save schedule" }))

    await waitFor(() => expect(env.calls.some((c) => c.operation === "timedSessions.update")).toBe(true))
    const updated = env.calls.find((c) => c.operation === "timedSessions.update")!.body as { schedule: { policies: { onOverlap: string } } }
    expect(updated.schedule.policies.onOverlap).toBe("replace-completed")
  })

  it("round-trips Allow auto close in editor, shows it in detail, and renders auto-closed history row with note", async () =>
  {
    const base = makeView()
    const view = makeView({
      schedule: {
        ...base.schedule,
        policies: { ...base.schedule.policies, autoClose: true },
      },
    })
    const closedRun: TimedSessionRunRecord = {
      ...base.lastRun!,
      runId: "r-closed",
      autoClosed: {
        at: "2026-12-11T06:34:00.000Z",
        note: "Checked Jenkins: all green, nothing needs a person.",
      },
    }
    const env = mockClient({
      list: { revision: 1, pausedAll: false, localTimezone: "Europe/Prague", lastCatchUpNotice: null, schedules: [view] },
      history: [closedRun],
    })

    render(<TimedSessionsPanel />)
    expect(await screen.findByText(/Auto close: Allowed/)).toBeTruthy()
    expect(await screen.findByText("auto-closed")).toBeTruthy()
    expect(screen.getByText("Checked Jenkins: all green, nothing needs a person.")).toBeTruthy()

    fireEvent.click(screen.getByRole("button", { name: "Edit" }))
    const checkbox = screen.getByLabelText<HTMLInputElement>("Allow auto close")
    expect(checkbox.checked).toBe(true)

    fireEvent.click(checkbox)
    expect(checkbox.checked).toBe(false)
    fireEvent.click(screen.getByRole("button", { name: "Save schedule" }))

    await waitFor(() => expect(env.calls.some((c) => c.operation === "timedSessions.update")).toBe(true))
    const updatedOff = env.calls.find((c) => c.operation === "timedSessions.update")!.body as { schedule: { policies: Record<string, unknown> } }
    expect("autoClose" in updatedOff.schedule.policies).toBe(false)

    // Re-open editor on a schedule without autoClose, turn it on, and save.
    cleanup()
    const envOn = mockClient({
      list: { revision: 2, pausedAll: false, localTimezone: "Europe/Prague", lastCatchUpNotice: null, schedules: [base] },
    })
    render(<TimedSessionsPanel />)
    expect(await screen.findByText(/Auto close: Off/)).toBeTruthy()
    fireEvent.click(screen.getByRole("button", { name: "Edit" }))
    const checkboxOff = screen.getByLabelText<HTMLInputElement>("Allow auto close")
    expect(checkboxOff.checked).toBe(false)
    fireEvent.click(checkboxOff)
    fireEvent.click(screen.getByRole("button", { name: "Save schedule" }))

    await waitFor(() => expect(envOn.calls.some((c) => c.operation === "timedSessions.update")).toBe(true))
    const updatedOn = envOn.calls.find((c) => c.operation === "timedSessions.update")!.body as { schedule: { policies: Record<string, unknown> } }
    expect(updatedOn.schedule.policies.autoClose).toBe(true)
  })
})
