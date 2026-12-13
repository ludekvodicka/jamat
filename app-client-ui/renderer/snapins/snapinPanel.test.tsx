import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import type { IDockviewPanelProps } from "dockview"
import { afterEach, beforeEach, expect, it, vi, type MockInstance } from "vitest"
import type { SnapinView } from "../../../lib-orchestrator/snapins/snapinsApi.types"
import { AppControl } from "../ipc/appControl"
import { SnapinPanel } from "./snapinPanel"

let visibility: (event: { isVisible: boolean }) => void
let push: (event: { kind: string }) => void
let snapshot: SnapinView
function props(kind: string, scope?: string): IDockviewPanelProps
{
  return { params: scope === undefined ? { kind } : { kind, scope }, api: { isVisible: true, onDidVisibilityChange: (callback: typeof visibility) =>
  {
    visibility = callback
    return { dispose: vi.fn() }
  } } } as unknown as IDockviewPanelProps
}
let valueSpy: MockInstance<typeof AppControl.value>
let callSpy: MockInstance<typeof AppControl.call>
beforeEach(() =>
{
  vi.useFakeTimers()
  snapshot = { kind: "test", title: "Test snap-in", state: "idle", revision: 1, counts: {}, sections: [{ kind: "items",
    groups: [{ title: "Project", items: [{ key: "one", title: "One", state: "ready", tone: "neutral", selectable: true, actions: [] }] }],
    actions: [{ id: "future.action", label: "Process", scope: "selection", tone: "primary" }] }] }
  valueSpy = vi.spyOn(AppControl, "value").mockImplementation((operation) => Promise.resolve(({ ok: true, value: operation === "snapins.list"
    ? { kinds: [{ kind: "test", title: "Test snap-in", state: "idle" }] } : snapshot }) as never))
  callSpy = vi.spyOn(AppControl, "call").mockResolvedValue({ ok: true, value: { ok: true, value: { accepted: true } } } as never)
  Object.defineProperty(window, "appClient", { configurable: true, value: { onSnapinsChanged: (callback: typeof push) => { push = callback; return vi.fn() } } })
})
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks() })
async function mount(kind: string, scope?: string) { await act(() => { render(<SnapinPanel {...props(kind, scope)} />); return Promise.resolve() }) }

it("reads the catalog once and never reads an unknown kind", async () =>
{
  await mount("gone")
  expect(screen.getByText("This snap-in is no longer available")).toBeTruthy()
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
  expect(valueSpy).toHaveBeenCalledTimes(1)
  expect(valueSpy).toHaveBeenCalledWith("snapins.list", {})
})
it("forwards an unseen action with kind and selected item keys, keeping selection across pushes", async () =>
{
  await mount("test")
  fireEvent.click(screen.getByRole("checkbox"))
  snapshot = { ...snapshot, revision: 2 }
  await act(async () => { push({ kind: "test" }); await vi.advanceTimersByTimeAsync(100) })
  await act(() => { fireEvent.click(screen.getByRole("button", { name: "Process" })); return Promise.resolve() })
  expect(callSpy).toHaveBeenCalledWith("snapins.press", { kind: "test", actionId: "future.action", itemKeys: ["one"] })
})
it("asks for a listing each time the panel is shown and never on a timer", async () =>
{
  const refresh = ["snapins.press", { kind: "test", actionId: "shared.refresh" }]
  await mount("test")
  expect(callSpy).toHaveBeenCalledTimes(1)
  expect(callSpy).toHaveBeenCalledWith(...refresh)
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
  expect(callSpy).toHaveBeenCalledTimes(1)
  expect(valueSpy).toHaveBeenCalledTimes(2)
  act(() => visibility({ isVisible: false }))
  act(() => visibility({ isVisible: true }))
  expect(callSpy).toHaveBeenCalledTimes(2)
  expect(callSpy).toHaveBeenLastCalledWith(...refresh)
})
it("reads the unscoped view for a restored layout entry without scope", async () =>
{
  await mount("test")
  expect(valueSpy).toHaveBeenCalledWith("snapins.view", { kind: "test" })
})
it("reads and refreshes a scoped panel with its scope and presses its actions with that scope", async () =>
{
  await mount("test", "p1")
  expect(valueSpy).toHaveBeenCalledWith("snapins.view", { kind: "test", scope: "p1" })
  expect(callSpy).toHaveBeenCalledWith("snapins.press", { kind: "test", scope: "p1", actionId: "shared.refresh" })
  fireEvent.click(screen.getByRole("checkbox"))
  await act(() => { fireEvent.click(screen.getByRole("button", { name: "Process" })); return Promise.resolve() })
  expect(callSpy).toHaveBeenLastCalledWith("snapins.press", { kind: "test", scope: "p1", actionId: "future.action", itemKeys: ["one"] })
})
it("does not read the panel again on a push for another kind", async () =>
{
  await mount("test")
  const reads = valueSpy.mock.calls.length
  await act(async () => { push({ kind: "other" }); await vi.advanceTimersByTimeAsync(100) })
  expect(valueSpy).toHaveBeenCalledTimes(reads)
})
it("shows a header section instead of the default title and opens another scope through snapins.open", async () =>
{
  snapshot = { ...snapshot, sections: [{ kind: "header", title: "Tickets overview", actions: [
    { id: "source.trackers", label: "Trackers", scope: "kind", tone: "secondary", opens: { scope: "trackers", title: "Trackers" } }] }] }
  await mount("test")
  expect(screen.queryByRole("heading", { level: 1, name: "Test snap-in" })).toBeNull()
  expect(screen.getByRole("heading", { level: 1, name: "Tickets overview" })).toBeTruthy()
  await act(() => { fireEvent.click(screen.getByRole("button", { name: "Trackers" })); return Promise.resolve() })
  expect(callSpy).toHaveBeenLastCalledWith("snapins.open", { kind: "test", scope: "trackers", title: "Trackers" })
})
it("clears the selection of a table when the panel shows another scope", async () =>
{
  snapshot = { ...snapshot, sections: [{ kind: "table", columns: [{ id: "n", label: "#", align: "start" }], actions: [],
    rows: [{ key: "t1", selectable: true, actions: [], cells: { n: { text: "#1" } } }] }] }
  const view = render(<SnapinPanel {...props("test", "p1")} />)
  await act(async () => { await vi.advanceTimersByTimeAsync(10) })
  fireEvent.click(screen.getByRole("checkbox", { name: "Select t1" }))
  expect(screen.getByRole<HTMLInputElement>("checkbox", { name: "Select t1" }).checked).toBe(true)
  view.rerender(<SnapinPanel {...props("test", "p2")} />)
  await act(async () => { await vi.advanceTimersByTimeAsync(10) })
  expect(screen.getByRole<HTMLInputElement>("checkbox", { name: "Select t1" }).checked).toBe(false)
})
it("opens a Settings page instead of snapins.open when an action carries opens.settings", async () =>
{
  const onOpenSettings = vi.fn()
  snapshot = { ...snapshot, sections: [{ kind: "header", title: "Tickets overview", actions: [
    { id: "tickets.trackers", label: "Trackers", scope: "kind", tone: "secondary", opens: { settings: "snapins-trackers" } }] }] }
  await act(() => { render(<SnapinPanel {...props("test")} onOpenSettings={onOpenSettings} />); return Promise.resolve() })
  callSpy.mockClear()
  await act(() => { fireEvent.click(screen.getByRole("button", { name: "Trackers" })); return Promise.resolve() })
  expect(onOpenSettings).toHaveBeenCalledWith("snapins-trackers")
  expect(callSpy).not.toHaveBeenCalledWith("snapins.open", expect.anything())
})
