import { fireEvent, render, screen } from "@testing-library/react"
import { expect, it, vi } from "vitest"
import type { SnapinSection } from "../../../lib-orchestrator/snapins/snapinsApi.types"
import { SectionViews } from "./sectionViews"

export const sections: SnapinSection[] = [
  { kind: "notice", tone: "warning", text: "A warning" },
  { kind: "items", actions: [{ id: "new.action", label: "Process selected", scope: "selection", tone: "primary" }], groups: [
    { title: "Project", mode: "wt", items: [{ key: "one", title: "One", mode: "wt", state: "ready", tone: "neutral", selectable: true, actions: [] }] },
    { title: "Mixed", items: [{ key: "two", title: "Two", mode: "wc", state: "held", hold: "A hold", tone: "attention", selectable: false, actions: [] }] },
  ] },
  { kind: "progress", rows: [{ label: "Queued", value: "2" }] },
  { kind: "log", lines: [{ at: 1, level: "info", text: "A log entry" }] },
]
it("renders all kinds, group/item modes, and only selectable checkboxes", () =>
{
  render(<SectionViews sections={sections} onPress={() => {}} onOpen={() => {}} />)
  for (const text of ["A warning", "WT", "WC", "A hold", "Queued", "2", "A log entry"]) expect(screen.getByText(text)).toBeTruthy()
  expect(screen.getAllByRole("checkbox")).toHaveLength(1)
})
it("keeps selection across pushes and forwards opaque action ids", () =>
{
  const press = vi.fn()
  const view = render(<SectionViews sections={sections} onPress={press} onOpen={() => {}} />)
  fireEvent.click(screen.getByRole("checkbox"))
  view.rerender(<SectionViews sections={structuredClone(sections)} onPress={press} onOpen={() => {}} />)
  fireEvent.click(screen.getByRole("button", { name: "Process selected" }))
  expect(press).toHaveBeenCalledWith("new.action", ["one"])
})
it("throws on an unknown section kind", () =>
{
  const error = vi.spyOn(console, "error").mockImplementation(() => {})
  expect(() => render(<SectionViews sections={[{ kind: "future" } as unknown as SnapinSection]} onPress={() => {}} onOpen={() => {}} />)).toThrow("Unknown snap-in section")
  error.mockRestore()
})

it("renders projects sharing a group title without duplicate React keys", () =>
{
  const error = vi.spyOn(console, "error").mockImplementation(() => {})
  const sameTitles = structuredClone(sections)
  const items = sameTitles.find((section) => section.kind === "items")!
  items.groups[1].title = items.groups[0].title
  render(<SectionViews sections={sameTitles} onPress={() => {}} onOpen={() => {}} />)
  expect(screen.getAllByRole("region", { name: "Project" })).toHaveLength(2)
  expect(error).not.toHaveBeenCalled()
  error.mockRestore()
})

it("presses a choice with its value and a search once 250 ms after the last keystroke", () =>
{
  vi.useFakeTimers()
  try
  {
    const press = vi.fn()
    render(<SectionViews onPress={press} onOpen={() => {}} sections={[
      { kind: "choices", id: "state", label: "State", display: "chips", actionId: "source.filterState",
        options: [{ value: "all", label: "All", count: 47, selected: true }, { value: "blocked", label: "blocked", count: 3, selected: false }] },
      { kind: "search", actionId: "source.search", value: "", placeholder: "Filter tickets" }]} />)
    fireEvent.click(screen.getByRole("button", { name: "blocked 3" }))
    expect(press).toHaveBeenCalledWith("source.filterState", undefined, "blocked")
    const search = screen.getByRole("searchbox", { name: "Filter tickets" })
    for (const text of ["a", "ab", "abc"]) fireEvent.change(search, { target: { value: text } })
    vi.advanceTimersByTime(249)
    expect(press).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(1)
    expect(press).toHaveBeenCalledTimes(2)
    expect(press).toHaveBeenLastCalledWith("source.search", undefined, "abc")
  }
  finally { vi.useRealTimers() }
})

it("renders a header with back and actions, stats cards and notice actions", () =>
{
  const press = vi.fn()
  const open = vi.fn()
  render(<SectionViews onPress={press} onOpen={open} sections={[
    { kind: "header", title: "Tickets overview", detail: "Updated 0 min ago",
      back: { id: "source.back", label: "Tickets overview", scope: "kind", tone: "secondary", opens: { scope: null, title: "Tickets" } },
      actions: [{ id: "source.refresh", label: "Refresh", scope: "kind", tone: "secondary" }] },
    { kind: "stats", cards: [{ label: "Open", value: "50" }, { label: "High", value: "7", tone: "attention" }] },
    { kind: "notice", tone: "error", text: "Tracker unreachable", actions: [{ id: "source.retry", label: "Retry", scope: "kind", tone: "secondary" }] }]} />)
  expect(screen.getByRole("heading", { level: 1, name: "Tickets overview" })).toBeTruthy()
  for (const text of ["Updated 0 min ago", "Open", "50", "High", "7"]) expect(screen.getByText(text)).toBeTruthy()
  fireEvent.click(screen.getByRole("button", { name: "‹ Tickets overview" }))
  expect(open).toHaveBeenCalledWith({ scope: null, title: "Tickets" })
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }))
  fireEvent.click(screen.getByRole("button", { name: "Retry" }))
  expect(press.mock.calls).toEqual([["source.refresh", undefined], ["source.retry", undefined]])
})
