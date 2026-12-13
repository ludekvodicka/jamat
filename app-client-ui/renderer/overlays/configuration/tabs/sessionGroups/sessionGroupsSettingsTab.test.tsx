import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"

import type { AppClientUiBridge } from "../../../../../shared/appClientUiIpc"
import { SessionsGroupsState, type SessionGroupDefinition } from "../../../../../shared/sessionsGroupsState"
import { SessionGroupsSettingsTab } from "./sessionGroupsSettingsTab"
import { ControlBridgeFixture } from "../../../../ipc/fixtures/controlBridgeFixture"

describe("app-client-ui/renderer/overlays/configuration/tabs/sessionGroups/sessionGroupsSettingsTab", () =>
{
  type BridgeStub = Pick<AppClientUiBridge, "control">
  /** The defaults plus two sections of a person's own. */
  const storedConst: readonly SessionGroupDefinition[] = [
    ...SessionsGroupsState.defaultsConst, { id: "review", title: "Review" }, { id: "shipped", title: "Shipped" },
  ]

  afterEach(() =>
  {
    cleanup()
    delete (window as unknown as { appClient?: unknown }).appClient
  })

  async function mount(stored: readonly SessionGroupDefinition[] = storedConst)
  {
    const saved: unknown[] = []
    ;(window as unknown as { appClient: BridgeStub }).appClient = {
      control: ControlBridgeFixture.routes({
        "sessionGroups.list": { value: () => Promise.resolve({ ok: true, value: stored }) },
        "sessionGroups.save": {
          library: (body: { groups: unknown }) =>
          {
            saved.push(body.groups)
            return Promise.resolve({ ok: true, value: { ok: true } })
          },
        },
      }),
    }
    const onDirtyChange = vi.fn()
    const view = render(<SessionGroupsSettingsTab onDirtyChange={onDirtyChange} />)
    await act(() => Promise.resolve(Promise.resolve()))
    return { onDirtyChange, saved, view }
  }

  /** The order of the rows IS the order of the sections, so it is read off the DOM in order. */
  function rows(): string[]
  {
    return [...document.querySelectorAll(".jamat-configuration-session-groups__entry")]
      .map((row) => row.querySelector("input")!.value)
  }

  it("draws the stored sections in order", async () =>
  {
    await mount()

    expect(rows()).toEqual(["Tickets & Plans", "Scheduled sessions", "Pinned", "Priority", "Sessions", "Review", "Shipped"])
  })

  /*
   * Every row draws the same five cells, editable or not, which is what keeps the fields one length
   * and the buttons in one line. A fixed row differs in what its cells DO: the field is disabled and
   * the last cell holds no button.
   */
  it("gives every row the same cells and disables the two it may not rename", async () =>
  {
    const { view } = await mount()
    const cellsOf = (id: string): number =>
      view.container.querySelector(`input[aria-label="Name of ${id}"]`)!.parentElement!.children.length

    for (const id of ["pinned", "none", "review"]) expect(cellsOf(id)).toBe(5)
    for (const id of ["none", "pinned"])
      expect(view.container.querySelector(`input[aria-label="Name of ${id}"]`)).toBeDisabled()
    expect(view.container.querySelector("input[aria-label=\"Name of review\"]")).toBeEnabled()
    expect(screen.queryByRole("button", { name: "Remove Sessions" })).toBeNull()
    expect(screen.queryByRole("button", { name: "Remove Pinned" })).toBeNull()
  })

  /*
   * Moving them is what decides which sections a person reads above their own work and which below,
   * and it is the whole reason the two are listed rather than implied around the list.
   */
  it("lets the fixed rows move", async () =>
  {
    const { saved, view } = await mount()

    fireEvent.click(screen.getByRole("button", { name: "Move Sessions up" }))
    await act(() => { fireEvent.click(view.getByText("Save")); return Promise.resolve() })
    expect((saved[0] as readonly SessionGroupDefinition[]).map((one) => one.id).slice(0, 5))
      .toEqual(["tickets", "scheduled-sessions", "pinned", "none", "priority"])
  })

  it("adds a section under the name typed, and clears the field", async () =>
  {
    const { saved, view } = await mount()
    const field = screen.getByLabelText("Name of the new group")

    expect(screen.getByRole("button", { name: "Add group" })).toBeDisabled()
    fireEvent.change(field, { target: { value: "Needs review" } })
    fireEvent.click(screen.getByRole("button", { name: "Add group" }))
    expect((field as HTMLInputElement).value).toBe("")
    expect(rows()).toContain("Needs review")
    await act(() => { fireEvent.click(view.getByText("Save")); return Promise.resolve() })

    expect((saved[0] as readonly SessionGroupDefinition[]).at(-1))
      .toEqual({ id: "needs-review", title: "Needs review" })
  })

  /*
   * Removing a section takes every assignment to it with it, which the file cannot show afterwards,
   * so the first click only arms the second one.
   */
  it("takes two clicks to remove a section", async () =>
  {
    await mount()

    fireEvent.click(screen.getByRole("button", { name: "Remove Shipped" }))
    expect(rows()).toContain("Shipped")
    const armed = screen.getByRole("button", { name: "Remove Shipped and unfile its sessions" })
    expect(armed).toHaveTextContent("Confirm")
    fireEvent.click(armed)
    expect(rows()).not.toContain("Shipped")
  })

  it("refuses a save whose name is empty and says which rule it breaks", async () =>
  {
    const { saved, view } = await mount()

    fireEvent.change(screen.getByLabelText("Name of review"), { target: { value: "" } })
    expect(view.getByText(/every session group needs an id/)).toBeInTheDocument()
    expect(view.getByText("Save")).toBeDisabled()
    fireEvent.change(screen.getByLabelText("Name of review"), { target: { value: "Parked" } })
    await act(() => { fireEvent.click(view.getByText("Save")); return Promise.resolve() })
    expect((saved[0] as readonly SessionGroupDefinition[])
      .find((one) => one.id === "review")).toEqual({ id: "review", title: "Parked" })
  })

  it("tells the window there is something to lose, and that there is not once it lands", async () =>
  {
    const { onDirtyChange, view } = await mount()

    fireEvent.click(screen.getByRole("button", { name: "Move Shipped up" }))
    expect(onDirtyChange).toHaveBeenCalledWith(true)
    await act(() => { fireEvent.click(view.getByText("Save")); return Promise.resolve() })
    expect(onDirtyChange.mock.calls).toEqual([[true], [false]])
  })
})
