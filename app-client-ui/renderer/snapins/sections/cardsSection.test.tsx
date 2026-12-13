import { fireEvent, render, screen } from "@testing-library/react"
import { expect, it, vi } from "vitest"
import type { SnapinSection } from "../../../../lib-orchestrator/snapins/snapinsApi.types"
import { SectionViews } from "../sectionViews"

const cards: Extract<SnapinSection, { kind: "cards" }> = {
  kind: "cards",
  title: "Proposed groups",
  cards: [
    {
      key: "g1",
      index: 1,
      title: "Auth cleanup",
      tone: "active",
      badges: [{ text: "WT", tone: "done" }, { text: "after group 0", tone: "neutral" }],
      members: [{ text: "#42" }, { text: "#48", tone: "attention" }],
      pickers: [
        {
          id: "level",
          value: "implement",
          actionId: "tickets.setLevel",
          options: [{ value: "implement", label: "implement" }, { value: "plan", label: "plan" }],
        },
      ],
      lines: [{ text: "Shared auth middleware", tone: "neutral" }],
      actions: [
        { id: "tickets.accept", label: "Accept", scope: "item", tone: "primary" },
        { id: "tickets.reject", label: "Reject", scope: "item", tone: "danger" },
      ],
    },
  ],
  footer: {
    text: "1 of 2 groups accepted",
    actions: [{ id: "tickets.acceptAll", label: "Accept all", scope: "kind", tone: "primary" }],
  },
}

it("renders card index, title, badges, member chips, lines, actions and footer, and presses pickers with the card key", () =>
{
  const press = vi.fn()
  render(<SectionViews sections={[cards]} onPress={press} onOpen={() => {}} />)

  expect(screen.getByRole("heading", { level: 2, name: "Proposed groups" })).toBeTruthy()
  expect(screen.getByRole("heading", { level: 3, name: "Auth cleanup" })).toBeTruthy()
  for (const text of ["1", "WT", "after group 0", "#42", "#48", "Shared auth middleware", "1 of 2 groups accepted"])
    expect(screen.getByText(text)).toBeTruthy()

  fireEvent.change(screen.getByRole("combobox", { name: "level" }), { target: { value: "plan" } })
  expect(press).toHaveBeenCalledWith("tickets.setLevel", ["g1"], "plan")

  fireEvent.click(screen.getByRole("button", { name: "Accept" }))
  expect(press).toHaveBeenCalledWith("tickets.accept", ["g1"])

  fireEvent.click(screen.getByRole("button", { name: "Accept all" }))
  expect(press).toHaveBeenCalledWith("tickets.acceptAll", undefined)
})
