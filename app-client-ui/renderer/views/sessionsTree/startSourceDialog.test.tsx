import { act, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, expect, it, vi } from "vitest"
import { AppControl } from "../../ipc/appControl"
import { StartSourceDialog } from "./startSourceDialog"

afterEach(() => vi.restoreAllMocks())

it("prefills a plan row's file, sends no items and closes on a start", async () =>
{
  const value = vi.spyOn(AppControl, "value").mockResolvedValue({ ok: true, value: { sessionId: "s1" } } as never)
  const onClose = vi.fn()
  render(<StartSourceDialog target={{ path: "Q:/Apps/Mirabia/.aidocs/plans/x-plan.md", owner: null, title: "x-plan" }} onClose={onClose} />)
  expect(screen.getByRole("textbox", { name: "File" })).toHaveValue("Q:/Apps/Mirabia/.aidocs/plans/x-plan.md")
  fireEvent.change(screen.getByRole("textbox", { name: "Reference" }), { target: { value: "p261208-003e.T2" } })
  fireEvent.change(screen.getByRole("combobox", { name: "Mode" }), { target: { value: "wt" } })
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Start" })) })
  expect(value).toHaveBeenCalledWith("plans.open", { kind: "plan", path: "Q:/Apps/Mirabia/.aidocs/plans/x-plan.md", title: "x-plan",
    number: "p261208-003e.T2", isolation: "wt" })
  expect(onClose).toHaveBeenCalledOnce()
})

it("keeps the dialog open with the refusal word for word, and names the project as owner from a project row", async () =>
{
  const value = vi.spyOn(AppControl, "value").mockResolvedValue({ ok: false, error: "U1 of x are held by Other (attempt 12345678)" } as never)
  const onClose = vi.fn()
  render(<StartSourceDialog target={{ path: "", owner: "Q:/Apps/Mirabia", title: "" }} onClose={onClose} />)
  expect(screen.getByRole("button", { name: "Start" })).toBeDisabled()
  fireEvent.change(screen.getByRole("textbox", { name: "File" }), { target: { value: "Q:/Apps/Mirabia/.aidocs/temp/tasks/t.md" } })
  fireEvent.change(screen.getByRole("textbox", { name: "Title" }), { target: { value: "Fix the footer" } })
  fireEvent.change(screen.getByRole("combobox", { name: "Kind" }), { target: { value: "task" } })
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Start" })) })
  expect(value).toHaveBeenCalledWith("plans.open", { kind: "task", path: "Q:/Apps/Mirabia/.aidocs/temp/tasks/t.md", title: "Fix the footer", owner: "Q:/Apps/Mirabia" })
  expect(screen.getByRole("alert")).toHaveTextContent("U1 of x are held by Other (attempt 12345678)")
  expect(onClose).not.toHaveBeenCalled()
})
