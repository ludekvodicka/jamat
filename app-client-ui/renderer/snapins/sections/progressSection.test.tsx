import { act, fireEvent, render, screen } from "@testing-library/react"
import { expect, it, vi } from "vitest"
import type { SnapinSection } from "../../../../lib-orchestrator/snapins/snapinsApi.types"
import { SectionViews } from "../sectionViews"

it("shows live elapsed time from startedAt, stops-at deadline, actions, and cleans up its timer on unmount", () =>
{
  vi.useFakeTimers()
  try
  {
    const now = 1_700_000_000_000
    vi.setSystemTime(now)
    const startedAt = now - 102_000
    const deadlineAt = startedAt + 10 * 60_000
    const press = vi.fn()
    const section: Extract<SnapinSection, { kind: "progress" }> = {
      kind: "progress",
      title: "Triage running · Claude · 24 tickets",
      startedAt,
      deadlineAt,
      rows: [{ label: "Note", value: "Tab may be closed" }],
      actions: [{ id: "tickets.cancelTriage", label: "Cancel", scope: "kind", tone: "danger" }],
    }
    const view = render(<SectionViews sections={[section]} onPress={press} onOpen={() => {}} />)

    expect(screen.getByRole("heading", { level: 2, name: "Triage running · Claude · 24 tickets" })).toBeTruthy()
    expect(screen.getByText("1:42 elapsed")).toBeTruthy()
    expect(screen.getByText(/stops at 10:00/)).toBeTruthy()
    expect(screen.getByText("Tab may be closed")).toBeTruthy()

    act(() => { vi.advanceTimersByTime(1_000) })
    expect(screen.getByText("1:43 elapsed")).toBeTruthy()

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }))
    expect(press).toHaveBeenCalledWith("tickets.cancelTriage", undefined)

    view.unmount()
    expect(vi.getTimerCount()).toBe(0)
  }
  finally { vi.useRealTimers() }
})

it("renders rows only without starting a timer when startedAt is absent", () =>
{
  vi.useFakeTimers()
  try
  {
    const section: Extract<SnapinSection, { kind: "progress" }> = {
      kind: "progress",
      rows: [{ label: "Queued", value: "2" }],
    }
    render(<SectionViews sections={[section]} onPress={() => {}} onOpen={() => {}} />)

    expect(screen.getByText("Queued")).toBeTruthy()
    expect(screen.getByText("2")).toBeTruthy()
    expect(screen.queryByText(/elapsed/)).toBeNull()
    expect(vi.getTimerCount()).toBe(0)
  }
  finally { vi.useRealTimers() }
})
