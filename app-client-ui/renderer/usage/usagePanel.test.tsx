import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { UsagePanel } from "./usagePanel"

const { read } = vi.hoisted(() => ({ read: vi.fn() }))
vi.mock("./tokensSection", () => ({ TokensSection: () => <section>Tokens</section> }))
vi.mock("./usageChart", () => ({ usageChartTheme: () => ({ text: "", grid: "", accent: "", series: [] }),
  UsageChart: ({ label }: { label: string }) => <div role="img" aria-label={label} /> }))
vi.mock("../ipc/appControl", () => ({ AppControl: { value: read } }))

const now = Date.parse("2026-11-04T18:00:00Z")
const hour = 3_600_000
const snapshot = {
  capturedAt: now,
  pools: [
    { agentId: "claude", weeklyRemaining: 155, weeklyCapacity: 200, sessionRemaining: 0, sessionCapacity: 200, weeklyKnown: 2, sessionKnown: 0, accountCount: 2, weeklyLeftPercent: 85 },
    { agentId: "codex", weeklyRemaining: 0, weeklyCapacity: 0, sessionRemaining: 0, sessionCapacity: 0, weeklyKnown: 0, sessionKnown: 0, accountCount: 0, weeklyLeftPercent: null },
  ],
  accounts: [
    { key: { agentId: "claude", accountId: "work" }, label: "Work", enabled: true, accountState: "active", source: "poll", capacity: { weight: 5, tier: "default_claude_max_5x" },
      state: { kind: "stale", windows: [], fetchedAt: 1, reason: "old" }, estimated: { estimated: true, ageMilliseconds: 2 * hour, sampleAt: 1,
        windows: [{ durationMinutes: 10080, usedPercent: 45, resetsAt: "2026-11-08T15:00:00Z" }] } },
    { key: { agentId: "claude", accountId: "main" }, label: "Main", enabled: true, accountState: "active", source: "poll", estimated: null, capacity: { weight: 10, tier: "default_claude_max_20x" },
      state: { kind: "ok", fetchedAt: 1, windows: [{ durationMinutes: 10080, usedPercent: 0, resetsAt: null }] } },
  ],
}
const series = { recorded: [{ at: now - hour, remaining: 160 }], projected: [{ at: now, remaining: 155 }], burnPerHour: 0.7,
  poolEmptyAt: now + 46 * hour, firstEmpty: { accountId: "work", at: now + 30 * hour }, nextReset: { accountId: "main", at: now + 94 * hour, gain: 100 },
  now, until: now + 7 * 24 * hour, knownAccounts: 2, totalAccounts: 2, accounts: [] }

const callers = { capturedAt: now, windowDays: 30, command: null, recent: [],
  callers: [{ caller: "indexer", lastAt: now - hour, calls: 3, fallbacks: 1, purposes: { interactive: 0, background: 3 },
    accounts: [{ accountId: "work", label: "Work", calls: 3 }] }] }

describe("UsagePanel", () =>
{
  beforeEach(() =>
  {
    read.mockReset()
    read.mockImplementation((operation: string) => Promise.resolve({ ok: true, value: operation === "usage.get" ? snapshot : operation === "usage.callers" ? callers : series }))
    Object.defineProperty(window, "appClient", { configurable: true, value: { onUsageChanged: () => () => undefined, onUsageCallersChanged: () => () => undefined } })
  })
  afterEach(cleanup)

  it("draws the pool as figures, one row per account and no card for an agent without accounts", async () =>
  {
    render(<UsagePanel />)
    expect(await screen.findByText("85%")).toBeTruthy()
    expect(screen.getByText("weighted by plan")).toBeTruthy()
    expect(screen.getByText("×10")).toHaveAttribute("title", "default_claude_max_20x: weight 10 in the weekly pool and the account choice")
    expect(screen.getByText("×5")).toBeTruthy()
    expect(await screen.findByText("0.7%/h")).toBeTruthy()
    expect(screen.getByText("in 1d 22h")).toBeTruthy()
    expect(screen.getByText("Runs out").closest(".jamat-usage__tile")).toHaveAttribute(
      "title", `Runs out before the next reset (${new Date(series.poolEmptyAt).toLocaleString()})`,
    )
    expect(screen.getByText("Next reset").closest(".jamat-usage__tile")).toHaveAttribute(
      "title", new Date(series.nextReset.at).toLocaleString(),
    )
    expect(screen.getByText(/Work · in 1d 6h/)).toBeTruthy()
    expect(screen.getByText(/Main · in 3d 22h · \+100%/)).toBeTruthy()
    expect(screen.getByText("estimate, 2h old")).toBeTruthy()
    expect(screen.getByRole("progressbar", { name: "Work weekly used" })).toHaveAttribute("aria-valuenow", "45")
    expect(screen.getByRole("img", { name: /Claude recorded and projected/ })).toBeTruthy()
    expect(screen.queryByRole("region", { name: "Codex quota" })).toBeNull()
  })

  it("reads nothing while its tab is hidden and reads once when it is shown", async () =>
  {
    let shown: ((event: { isVisible: boolean }) => void) | null = null
    const api = { isVisible: false, onDidVisibilityChange: (listener: (event: { isVisible: boolean }) => void) => { shown = listener; return { dispose: () => { shown = null } } } }
    render(<UsagePanel api={api as never} />)
    await act(async () => { await Promise.resolve() })
    expect(read).not.toHaveBeenCalled()
    act(() => shown?.({ isVisible: true }))
    expect(await screen.findByText("85%")).toBeTruthy()
    expect(read.mock.calls.filter(([operation]) => operation === "usage.get")).toHaveLength(1)
  })
  it("leaves out figures it has no reading for", async () =>
  {
    render(<UsagePanel />)
    await screen.findByText("0.7%/h")
    expect(screen.queryByText("5-hour left")).toBeNull()
    expect(screen.queryByRole("progressbar", { name: /5-hour/ })).toBeNull()
    expect(screen.queryByText(/Unknown|No reading|measured/)).toBeNull()
  })

  it("opens on Quota with the three tabs in the strip, keeps tokens on Consumption and switches to Callers on a click", async () =>
  {
    render(<UsagePanel />)
    expect(await screen.findByText("85%")).toBeTruthy()
    const strip = screen.getByRole("tablist", { name: "Usage" })
    expect([...strip.querySelectorAll("[role=\"tab\"]")].map(tab => [tab.textContent, tab.getAttribute("aria-selected")]))
      .toEqual([["Quota", "true"], ["Consumption", "false"], ["Callers", "false"]])
    expect(screen.queryByText("Tokens")).toBeNull()
    fireEvent.click(screen.getByRole("tab", { name: "Consumption" }))
    expect(screen.getByText("Tokens")).toBeTruthy()
    expect(screen.queryByText("85%")).toBeNull()
    expect(read).not.toHaveBeenCalledWith("usage.callers", {})
    fireEvent.click(screen.getByRole("tab", { name: "Callers" }))
    expect(screen.getByRole("tab", { name: "Callers" })).toHaveAttribute("aria-selected", "true")
    expect(await screen.findByText("indexer")).toBeTruthy()
    expect(screen.queryByText("85%")).toBeNull()
    expect(screen.queryByText("Tokens")).toBeNull()
    await waitFor(() => expect(read.mock.calls.filter(([operation]) => operation === "usage.callers")).toHaveLength(1))
    fireEvent.click(screen.getByRole("tab", { name: "Quota" }))
    expect(await screen.findByText("85%")).toBeTruthy()
  })

  it("defaults every quota card to the 28d burn window and switches across short, last-reset and multi-cycle ranges", async () =>
  {
    render(<UsagePanel />)
    expect(await screen.findByText("last 28d")).toBeTruthy()
    expect(read).toHaveBeenCalledWith("usage.history", expect.objectContaining({ agentId: "claude", burnWindow: "28d" }))
    fireEvent.click(screen.getByRole("button", { name: "3h" }))
    expect(await screen.findByText("last 3h")).toBeTruthy()
    expect(read).toHaveBeenCalledWith("usage.history", expect.objectContaining({ agentId: "claude", burnWindow: "3h" }))
    fireEvent.click(screen.getByRole("button", { name: "Last reset" }))
    expect(await screen.findByText("since last reset")).toBeTruthy()
    expect(read).toHaveBeenCalledWith("usage.history", expect.objectContaining({ agentId: "claude", burnWindow: "reset" }))
    fireEvent.click(screen.getByRole("button", { name: "7d" }))
    expect(await screen.findByText("last 7d")).toBeTruthy()
    expect(read).toHaveBeenCalledWith("usage.history", expect.objectContaining({ agentId: "claude", burnWindow: "7d" }))
  })

  it("defaults the 28d burn window across all enabled agent cards", async () =>
  {
    const multiAgentSnapshot = {
      ...snapshot,
      pools: [
        snapshot.pools[0],
        { agentId: "codex", weeklyRemaining: 60, weeklyCapacity: 100, sessionRemaining: 0, sessionCapacity: 100, weeklyKnown: 1, sessionKnown: 0, accountCount: 1, weeklyLeftPercent: 60 },
        { agentId: "antigravity", weeklyRemaining: 80, weeklyCapacity: 100, sessionRemaining: 0, sessionCapacity: 100, weeklyKnown: 1, sessionKnown: 0, accountCount: 1, weeklyLeftPercent: 80 },
      ],
      accounts: [
        ...snapshot.accounts,
        { key: { agentId: "codex", accountId: "main" }, label: "Main", enabled: true, accountState: "active", source: "poll", estimated: null, capacity: { weight: 1, tier: null },
          state: { kind: "ok", fetchedAt: 1, windows: [{ durationMinutes: 10080, usedPercent: 40, resetsAt: null }] } },
        { key: { agentId: "antigravity", accountId: "main" }, label: "Main", enabled: true, accountState: "active", source: "poll", estimated: null, capacity: { weight: 1, tier: null },
          state: { kind: "ok", fetchedAt: 1, windows: [{ durationMinutes: 10080, usedPercent: 20, resetsAt: null }] } },
      ],
    }
    read.mockImplementation((operation: string) => Promise.resolve({ ok: true, value: operation === "usage.get" ? multiAgentSnapshot : operation === "usage.callers" ? callers : series }))
    render(<UsagePanel />)
    expect(await screen.findAllByText("last 28d")).toHaveLength(3)
    expect(read).toHaveBeenCalledWith("usage.history", expect.objectContaining({ agentId: "claude", burnWindow: "28d" }))
    expect(read).toHaveBeenCalledWith("usage.history", expect.objectContaining({ agentId: "codex", burnWindow: "28d" }))
    expect(read).toHaveBeenCalledWith("usage.history", expect.objectContaining({ agentId: "antigravity", burnWindow: "28d" }))
  })

  it("shows the account table on every card, with what each account spent today and the pool figure only beside several accounts", async () =>
  {
    const todaySnapshot = {
      ...snapshot,
      pools: [{ ...snapshot.pools[0], todaySpentPercent: 4.25 },
        { agentId: "codex", weeklyRemaining: 60, weeklyCapacity: 100, sessionRemaining: 0, sessionCapacity: 100, weeklyKnown: 1, sessionKnown: 0, accountCount: 1, weeklyLeftPercent: 60, todaySpentPercent: 12 }],
      accounts: [
        { ...snapshot.accounts[0], today: [{ model: null, spentPercent: 3 }] },
        { ...snapshot.accounts[1], today: [{ model: null, spentPercent: 5 }, { model: "fable", spentPercent: 7 }] },
        { key: { agentId: "codex", accountId: "main" }, label: "Main", enabled: true, accountState: "active", source: "poll", estimated: null, capacity: { weight: 1, tier: null },
          state: { kind: "ok", fetchedAt: 1, windows: [{ durationMinutes: 10080, usedPercent: 40, resetsAt: null }] }, today: [{ model: null, spentPercent: 12 }, { model: "spark", spentPercent: 2 }] },
      ],
    }
    read.mockImplementation((operation: string) => Promise.resolve({ ok: true, value: operation === "usage.get" ? todaySnapshot : operation === "usage.callers" ? callers : series }))
    render(<UsagePanel />)
    const claude = await screen.findByRole("region", { name: "Claude quota" })
    expect(within(claude).getByText("Used today").closest(".jamat-usage__tile")?.textContent).toBe("Used today4.3%weighted by plan · since midnight")
    expect(within(claude).getByLabelText("Work used today").textContent).toBe("3.0%")
    expect(within(claude).getByLabelText("Main used today").textContent).toBe("5.0%")
    expect(within(claude).getByText("fable 7.0%")).toBeTruthy()
    expect(within(claude).getAllByRole("row").at(-1)?.textContent).toContain("All together")
    expect(within(claude).getByRole("progressbar", { name: "All together weekly used" })).toHaveAttribute("aria-valuenow", "15")
    expect(within(claude).getByLabelText("All together used today").textContent).toBe("4.3%")
    const codex = screen.getByRole("region", { name: "Codex quota" })
    expect(within(codex).queryByText("Used today")).toBeNull()
    expect(within(codex).getAllByRole("row")).toHaveLength(1)
    expect(within(codex).queryByText("All together")).toBeNull()
    expect(within(codex).getByLabelText("Main used today").textContent).toBe("12%")
    expect(within(codex).getByText("spark 2.0%")).toBeTruthy()
    expect(within(codex).getByRole("progressbar", { name: "Main weekly used" })).toHaveAttribute("aria-valuenow", "40")
  })
})
