import { act, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, expect, it, vi, type MockInstance } from "vitest"
import type { SnapinsSettingsView } from "../../../../../../lib-orchestrator/snapins/snapinsApi.types"
import { AppControl } from "../../../../ipc/appControl"
import { SnapinsSettingsTab } from "./snapinsSettingsTab"
import { ConfigurationTabs } from "../../configurationTabs"

const view: SnapinsSettingsView = { settings: { limit: 4, agents: ["claude"], workerPrompts: { claude: "Read {pass}" }, kinds: { future: { value: "keep" } } },
  kinds: [{ kind: "review-todos", title: "Review todos", fields: [{ kind: "choicePerRow", id: "modes", label: "Project mode",
    rows: [{ key: "project", label: "Project", value: "wt" }], options: [{ value: "wt", label: "WT" }, { value: "wc", label: "WC" }] }] }] }
let librarySpy: MockInstance<typeof AppControl.library>
beforeEach(() =>
{
  vi.spyOn(AppControl, "value").mockResolvedValue({ ok: true, value: structuredClone(view) } as never)
  librarySpy = vi.spyOn(AppControl, "library").mockResolvedValue({ ok: true, value: { ok: true, value: { saved: true } } } as never)
})
afterEach(() => { vi.restoreAllMocks() })

it("opens General first and offers one page per snap-in", () =>
{
  const group = ConfigurationTabs.ordered().find((tab) => tab.id === "snapins")!
  expect(group.children?.map((page) => page.title)).toEqual(["General", "Tickets", "Trackers", "Plans and tasks", "Review todos", "Perf stalls"])
  expect(ConfigurationTabs.screenOf("snapins")?.title).toBe("General")
})

it("warns when an enabled worker has no usable prompt", async () =>
{
  await act(() => { render(<SnapinsSettingsTab onDirtyChange={vi.fn()} />); return Promise.resolve() })
  fireEvent.change(screen.getByLabelText("Claude worker prompt"), { target: { value: "" } })
  expect(screen.getByRole("alert")).toHaveTextContent("Claude cannot start")
})

it("marks edits dirty, saves explicitly, and keeps unknown kind values", async () =>
{
  const dirty = vi.fn()
  await act(() => { render(<SnapinsSettingsTab onDirtyChange={dirty} />); return Promise.resolve() })
  fireEvent.change(screen.getByLabelText("Concurrent worker limit"), { target: { value: "2" } })
  fireEvent.change(screen.getByLabelText("Claude worker prompt"), { target: { value: "work --pass {pass}" } })
  expect(dirty).toHaveBeenLastCalledWith(true)
  expect(librarySpy).not.toHaveBeenCalled()
  await act(() => { fireEvent.click(screen.getByRole("button", { name: "Save" })); return Promise.resolve() })
  expect(librarySpy).toHaveBeenCalledWith("snapins.settings.save", { settings: { ...view.settings, limit: 2,
    workerPrompts: { claude: "work --pass {pass}" }, kinds: view.settings.kinds }, scope: { type: "general" } })
  expect(dirty).toHaveBeenLastCalledWith(false)
})
it("discards local edits when leaving the tab", async () =>
{
  let mounted!: ReturnType<typeof render>
  await act(() => { mounted = render(<SnapinsSettingsTab onDirtyChange={vi.fn()} />); return Promise.resolve() })
  fireEvent.change(screen.getByLabelText("Concurrent worker limit"), { target: { value: "2" } })
  mounted.unmount()
  await act(() => { render(<SnapinsSettingsTab onDirtyChange={vi.fn()} />); return Promise.resolve() })
  expect(screen.getByLabelText("Concurrent worker limit")).toHaveValue(4)
  expect(librarySpy).not.toHaveBeenCalled()
})
it("keeps a refused save dirty and displays its reason", async () =>
{
  librarySpy.mockResolvedValueOnce({ ok: true, value: { ok: false, code: "invalid-settings", detail: "Limit must be 1 to 32" } } as never)
  const dirty = vi.fn()
  await act(() => { render(<SnapinsSettingsTab onDirtyChange={dirty} />); return Promise.resolve() })
  fireEvent.change(screen.getByLabelText("Concurrent worker limit"), { target: { value: "0" } })
  await act(() => { fireEvent.click(screen.getByRole("button", { name: "Save" })); return Promise.resolve() })
  expect(screen.getByRole("alert")).toHaveTextContent("Limit must be 1 to 32")
  expect(dirty).toHaveBeenLastCalledWith(true)
})

it("edits one kind without showing or changing capacity and worker fields", async () =>
{
  await act(() => { render(<SnapinsSettingsTab kind="review-todos" onDirtyChange={vi.fn()} />); return Promise.resolve() })
  expect(screen.queryByLabelText("Concurrent worker limit")).toBeNull()
  expect(screen.queryByLabelText("Claude worker prompt")).toBeNull()
  fireEvent.change(screen.getByLabelText("Project"), { target: { value: "wc" } })
  await act(() => { fireEvent.click(screen.getByRole("button", { name: "Save" })); return Promise.resolve() })
  expect(librarySpy).toHaveBeenCalledWith("snapins.settings.save", { settings: { ...view.settings,
    kinds: { ...view.settings.kinds, "review-todos": { modes: { project: "wc" } } } }, scope: { type: "kind", kind: "review-todos" } })
})
