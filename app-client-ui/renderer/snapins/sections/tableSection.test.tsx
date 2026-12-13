import { fireEvent, render, screen } from "@testing-library/react"
import { expect, it, vi } from "vitest"
import type { SnapinSection } from "../../../../lib-orchestrator/snapins/snapinsApi.types"
import { SectionViews } from "../sectionViews"

const table: Extract<SnapinSection, { kind: "table" }> = { kind: "table", title: "Projects", selectionLabel: "number",
  columns: [{ id: "number", label: "#", align: "start" }, { id: "open", label: "OPEN", align: "end" }, { id: "session", label: "SESSION", align: "start" }],
  actions: [{ id: "source.solve", label: "Solve as one session…", scope: "selection", tone: "primary" }],
  rows: [
    { key: "t42", selectable: true, actions: [], cells: { number: { text: "#42" }, open: { text: "50", bar: 0.4 }, session: { text: "—" } },
      open: { id: "source.openProject", label: "Open", scope: "item", tone: "secondary", opens: { scope: "project:abc", title: "Jamat tickets" } } },
    { key: "t48", selectable: true, actions: [], cells: { number: { text: "#48" }, open: { text: "3" },
      session: { text: "running", chip: true, press: { actionId: "shared.openWorker", itemKeys: ["g1"] } } } },
  ] }

it("renders cells in column order, a bar at its fraction and a dash cell as given", () =>
{
  render(<SectionViews sections={[table]} onPress={() => {}} onOpen={() => {}} />)
  const cells = screen.getAllByRole("row")[1].querySelectorAll("td")
  expect([...cells].slice(1).map((cell) => cell.textContent)).toEqual(["#42", "50", "—"])
  expect(screen.getAllByRole("row")[1].querySelector<HTMLElement>(".snapins__bar-fill")?.style.width).toBe("40%")
})

it("opens the scope of a row with open and presses the action of a cell with press", () =>
{
  const press = vi.fn()
  const open = vi.fn()
  render(<SectionViews sections={[table]} onPress={press} onOpen={open} />)
  fireEvent.click(screen.getByRole("button", { name: "#42" }))
  expect(open).toHaveBeenCalledWith({ scope: "project:abc", title: "Jamat tickets" })
  expect(press).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole("button", { name: "running" }))
  expect(press).toHaveBeenCalledWith("shared.openWorker", ["g1"])
})

it("sends both selected keys with a selection action, labels the selection and drops a row that leaves", () =>
{
  const press = vi.fn()
  const view = render(<SectionViews sections={[table]} onPress={press} onOpen={() => {}} />)
  fireEvent.click(screen.getByRole("checkbox", { name: "Select t42" }))
  fireEvent.click(screen.getByRole("checkbox", { name: "Select t48" }))
  expect(screen.getByText("2 selected: #42, #48")).toBeTruthy()
  fireEvent.click(screen.getByRole("button", { name: "Solve as one session…" }))
  expect(press).toHaveBeenCalledWith("source.solve", ["t42", "t48"])
  view.rerender(<SectionViews sections={[{ ...table, rows: [table.rows[1]] }]} onPress={press} onOpen={() => {}} />)
  expect(screen.getByText("1 selected: #48")).toBeTruthy()
  fireEvent.click(screen.getByRole("button", { name: "Clear" }))
  expect(screen.queryByText(/selected/)).toBeNull()
})
