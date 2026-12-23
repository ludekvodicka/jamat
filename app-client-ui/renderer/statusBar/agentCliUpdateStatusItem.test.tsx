import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import type { AgentCliUpdatesSnapshot } from "../../../lib-orchestrator/agentCliUpdates/agentCliUpdatesApi.types"
import { AgentCliUpdateStatusItem, type AgentCliUpdatePorts } from "./agentCliUpdateStatusItem"

function fixture()
{
  let snapshot: AgentCliUpdatesSnapshot = { revision: 1, agents: [{
    id: "codex", label: "Codex", activity: "idle", installedVersion: "1.0.0", latestVersion: "1.1.0",
    channel: "latest", path: "/bin/codex", available: true, canUpdate: true, detail: null,
    error: null, output: "", checkedAt: 1000,
  }] }
  let changed: () => void = () => {}
  const ports: AgentCliUpdatePorts = {
    read: () => Promise.resolve({ ok: true, value: snapshot }),
    subscribe: callback => { changed = callback; return () => { changed = () => {} } },
    reportError: vi.fn(), check: vi.fn(() => Promise.resolve({ ok: true as const, value: undefined })),
    install: vi.fn(() => Promise.resolve({ ok: true as const, value: undefined })),
    restartableCount: vi.fn((agentId: string) => agentId === "codex" ? 2 : 0),
    restartSessions: vi.fn(() => Promise.resolve()),
  }
  return { ports, push: async (row: Partial<AgentCliUpdatesSnapshot["agents"][number]>) =>
  {
    snapshot = { revision: snapshot.revision + 1, agents: [{ ...snapshot.agents[0], ...row }] }
    await act(() => Promise.resolve(changed()))
  } }
}

describe("AgentCliUpdateStatusItem", () =>
{
  it("opens a focused panel from the status bar and installs only the selected CLI on click", async () =>
  {
    const { ports } = fixture()
    render(<AgentCliUpdateStatusItem ports={ports} />)
    const trigger = await screen.findByRole("button", { name: "CLI: 1 update" })
    expect(ports.install).not.toHaveBeenCalled()
    trigger.focus()
    fireEvent.click(trigger)
    const dialog = screen.getByRole("dialog", { name: "Agent CLI updates" })
    expect(dialog).toHaveFocus()
    expect(dialog).toHaveTextContent("Installed: 1.0.0 · Available: 1.1.0")
    await act(() => Promise.resolve(fireEvent.click(within(dialog).getByRole("button", { name: "Update Codex" }))))
    expect(ports.install).toHaveBeenCalledExactlyOnceWith("codex")
    fireEvent.keyDown(dialog, { key: "Escape" })
    expect(screen.queryByRole("dialog")).toBeNull()
    expect(trigger).toHaveFocus()
  })

  it("offers a restart of every running session per agent from the context menu", async () =>
  {
    const { ports } = fixture()
    render(<AgentCliUpdateStatusItem ports={ports} />)
    fireEvent.contextMenu(await screen.findByRole("button", { name: "CLI: 1 update" }))
    expect(screen.queryByRole("dialog")).toBeNull()
    expect(screen.getByRole("menuitem", { name: "Restart all Claude" })).toBeDisabled()
    expect(screen.getByRole("menuitem", { name: "Restart all agy" })).toBeDisabled()
    await act(() => Promise.resolve(fireEvent.click(screen.getByRole("menuitem", { name: "Restart all Codex (2)" }))))
    expect(ports.restartSessions).toHaveBeenCalledExactlyOnceWith("codex", "Codex")
  })

  it("offers no restart of an agent whose CLI is updating", async () =>
  {
    const { ports, push } = fixture()
    render(<AgentCliUpdateStatusItem ports={ports} />)
    await screen.findByRole("button", { name: "CLI: 1 update" })
    await push({ activity: "updating" })
    fireEvent.contextMenu(await screen.findByRole("button", { name: "CLI updating…" }))
    const codex = screen.getByRole("menuitem", { name: "Restart all Codex (2)" })
    expect(codex).toBeDisabled()
    fireEvent.click(codex)
    expect(ports.restartSessions).not.toHaveBeenCalled()
  })

  it("shows live output, disables duplicate actions, and keeps failures visible for retry", async () =>
  {
    const { ports, push } = fixture()
    render(<AgentCliUpdateStatusItem ports={ports} />)
    fireEvent.click(await screen.findByRole("button", { name: "CLI: 1 update" }))
    await push({ activity: "updating", output: "Downloading…" })
    await waitFor(() => expect(screen.getByRole("button", { name: "Updating…" })).toBeDisabled())
    expect(screen.getByRole("button", { name: "Check now" })).toBeDisabled()
    expect(screen.getByText("Downloading…")).toBeInTheDocument()
    await push({ activity: "idle", error: "Executable is locked" })
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Executable is locked"))
    expect(screen.getByRole("button", { name: "Update Codex" })).toBeEnabled()
    await act(() => Promise.resolve(fireEvent.click(screen.getByRole("button", { name: "Check now" }))))
    expect(ports.check).toHaveBeenCalledTimes(1)
  })
})
