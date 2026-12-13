import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import type { IDockviewPanelProps } from "dockview"
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest"
import type { SnapinForm, SnapinSection, SnapinView } from "../../../lib-orchestrator/snapins/snapinsApi.types"
import { AppControl } from "../ipc/appControl"
import { SnapinDialog } from "./snapinDialog"
import { SectionViews } from "./sectionViews"
import { SnapinPanel } from "./snapinPanel"

const solveForm: SnapinForm = { title: "Solve 2 tickets as one session", submit: "Solve", fields: [
  { kind: "select", id: "level", label: "Level", value: "", required: true,
    options: [{ value: "implement", label: "implement" }, { value: "plan", label: "plan" }] },
  { kind: "select", id: "mode", label: "Mode", value: "wt", options: [{ value: "wt", label: "WT" }, { value: "wc", label: "WC" }] },
  { kind: "note", id: "rule", label: "WT", text: "the project supports SVN worktrees" },
] }

describe("SnapinPanel dialog", () =>
{
  let snapshot: SnapinView
  let callSpy: MockInstance<typeof AppControl.call>
  const accepted = { ok: true, value: { ok: true, value: { accepted: true } } }
  beforeEach(() =>
  {
    snapshot = { kind: "test", title: "Test", state: "idle", revision: 1, counts: {}, sections: [{ kind: "table", columns: [{ id: "title", label: "Title", align: "start" }],
      rows: [{ key: "t42", cells: { title: { text: "Ticket 42" } }, selectable: true, actions: [] },
        { key: "t51", cells: { title: { text: "Ticket 51" } }, selectable: true, actions: [] }],
      actions: [{ id: "source.solve", label: "Solve as one session…", scope: "selection", tone: "primary" }] }] }
    vi.spyOn(AppControl, "value").mockImplementation((operation) => Promise.resolve(({ ok: true, value: operation === "snapins.list"
      ? { kinds: [{ kind: "test", title: "Test", state: "idle" }] } : snapshot }) as never))
    callSpy = vi.spyOn(AppControl, "call").mockResolvedValue(accepted as never)
    Object.defineProperty(window, "appClient", { configurable: true, value: { onSnapinsChanged: () => vi.fn() } })
  })
  afterEach(() => { cleanup(); vi.restoreAllMocks() })
  async function mount(): Promise<void>
  {
    await act(async () =>
    {
      render(<SnapinPanel {...({ params: { kind: "test", scope: "p1" }, api: { isVisible: true, onDidVisibilityChange: () => ({ dispose: vi.fn() }) } } as unknown as IDockviewPanelProps)} />)
      await Promise.resolve()
    })
    await act(async () => { await Promise.resolve() })
  }
  async function solveSelected(): Promise<void>
  {
    for (const box of screen.getAllByRole("checkbox")) fireEvent.click(box)
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Solve as one session…" })); await Promise.resolve() })
  }

  it("opens the form of an input answer and presses the same action, scope and item keys with the chosen values", async () =>
  {
    await mount()
    callSpy.mockResolvedValueOnce({ ok: true, value: { ok: true, value: { input: solveForm } } } as never)
    await solveSelected()
    const dialog = screen.getByRole("dialog", { name: "Solve 2 tickets as one session" })
    expect(dialog.textContent).toContain("the project supports SVN worktrees")
    const submit = screen.getByRole<HTMLButtonElement>("button", { name: "Solve" })
    expect(submit.disabled).toBe(true)
    fireEvent.change(screen.getByRole("combobox", { name: "Level" }), { target: { value: "plan" } })
    expect(submit.disabled).toBe(false)
    await act(async () => { fireEvent.click(submit); await Promise.resolve() })
    expect(callSpy).toHaveBeenLastCalledWith("snapins.press", { kind: "test", scope: "p1", actionId: "source.solve", itemKeys: ["t42", "t51"],
      value: { level: "plan", mode: "wt" } })
    expect(screen.queryByRole("dialog")).toBeNull()
  })

  it("keeps the dialog with its values and shows the detail of a refusal after Submit", async () =>
  {
    await mount()
    callSpy.mockResolvedValueOnce({ ok: true, value: { ok: true, value: { input: solveForm } } } as never)
    await solveSelected()
    fireEvent.change(screen.getByRole("combobox", { name: "Level" }), { target: { value: "implement" } })
    callSpy.mockResolvedValueOnce({ ok: true, value: { ok: false, error: { detail: "Ticket 51 was closed" } } } as never)
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Solve" })); await Promise.resolve() })
    expect(screen.getByRole("dialog").textContent).toContain("Ticket 51 was closed")
    expect(screen.getByRole<HTMLSelectElement>("combobox", { name: "Level" }).value).toBe("implement")
  })

  it("closes a form without submit and presses nothing", async () =>
  {
    await mount()
    callSpy.mockResolvedValueOnce({ ok: true, value: { ok: true, value: { input: { title: "Why held", submit: null,
      fields: [{ kind: "note", id: "why", label: "Held", text: "waits for #42" }] } } } } as never)
    await solveSelected()
    const calls = callSpy.mock.calls.length
    expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull()
    fireEvent.click(screen.getByRole("button", { name: "Close" }))
    expect(screen.queryByRole("dialog")).toBeNull()
    expect(callSpy.mock.calls.length).toBe(calls)
  })
})

describe("SnapinDialog fields", () =>
{
  afterEach(() => cleanup())

  it("renders a secret as a password, adds and removes tags, returns checked values and gates a toggle on another", async () =>
  {
    const submit = vi.fn(() => Promise.resolve(null))
    render(<SnapinDialog onClose={vi.fn()} onSubmit={submit} form={{ title: "Tracker", submit: "Save", fields: [
      { kind: "secret", id: "token", label: "Token", value: "glpat" },
      { kind: "checks", id: "rule", label: "Which tickets concern us", values: ["assignedToMe"],
        options: [{ value: "assignedToMe", label: "assigned to me" }, { value: "createdByMe", label: "created by me" }] },
      { kind: "tags", id: "labels", label: "Labels", values: ["team/x"] },
      { kind: "toggle", id: "writeTriage", label: "Write triage", value: false },
      { kind: "toggle", id: "assignOnStart", label: "Assign on start", value: false, disabledUnless: "writeTriage" },
      { kind: "note", id: "preview", label: "Preview", text: "6 of 42 open tickets concern us" },
    ] }} />)
    expect(screen.getByLabelText<HTMLInputElement>("Token").type).toBe("password")
    expect(screen.getByText("6 of 42 open tickets concern us").tagName).toBe("P")
    fireEvent.click(screen.getByRole("checkbox", { name: "created by me" }))
    fireEvent.click(screen.getByRole("checkbox", { name: "assigned to me" }))
    fireEvent.change(screen.getByRole("textbox", { name: "Add Labels" }), { target: { value: "team/y" } })
    fireEvent.click(screen.getByRole("button", { name: "Add" }))
    fireEvent.click(screen.getByRole("button", { name: "Remove team/x" }))
    const assign = screen.getByRole<HTMLInputElement>("checkbox", { name: "Assign on start" })
    expect(assign.disabled).toBe(true)
    fireEvent.click(screen.getByRole("checkbox", { name: "Write triage" }))
    expect(assign.disabled).toBe(false)
    fireEvent.click(assign)
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Save" })); await Promise.resolve() })
    expect(submit).toHaveBeenCalledWith({ token: "glpat", rule: ["createdByMe"], labels: ["team/y"], writeTriage: true, assignOnStart: true })
  })

  it("offers a row its own options in a per-row choice and sends every row's value", async () =>
  {
    const submit = vi.fn(() => Promise.resolve(null))
    render(<SnapinDialog onClose={vi.fn()} onSubmit={submit} form={{ title: "Bind", submit: "Bind", fields: [
      { kind: "choicePerRow", id: "bindings", label: "Projects", options: [{ value: "auto", label: "automatic" }],
        rows: [{ key: "a", label: "o/a", value: "auto", options: [{ value: "auto", label: "automatic" }, { value: "x", label: "X first" }] },
          { key: "b", label: "o/b", value: "auto" }] },
    ] }} />)
    const selects = screen.getAllByRole<HTMLSelectElement>("combobox")
    expect([...selects[0].options].map((option) => option.text)).toEqual(["automatic", "X first"])
    expect([...selects[1].options].map((option) => option.text)).toEqual(["automatic"])
    fireEvent.change(selects[0], { target: { value: "x" } })
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Bind" })); await Promise.resolve() })
    expect(submit).toHaveBeenCalledWith({ bindings: { a: "x", b: "auto" } })
  })
})

describe("FormSection", () =>
{
  afterEach(() => cleanup())

  it("sends the current values with each of its actions", () =>
  {
    const onPress = vi.fn()
    const sections: SnapinSection[] = [{ kind: "form", title: "Tracker", fields: [{ kind: "text", id: "url", label: "Server URL", value: "https://a.test" },
      { kind: "toggle", id: "writeTriage", label: "Write triage", value: true }],
      actions: [{ id: "source.save", label: "Save", scope: "kind", tone: "primary" }, { id: "source.remove", label: "Remove", scope: "kind", tone: "danger" }] }]
    render(<SectionViews sections={sections} onPress={onPress} onOpen={vi.fn()} />)
    fireEvent.change(screen.getByRole("textbox", { name: "Server URL" }), { target: { value: "https://b.test" } })
    fireEvent.click(screen.getByRole("button", { name: "Save" }))
    fireEvent.click(screen.getByRole("checkbox", { name: "Write triage" }))
    fireEvent.click(screen.getByRole("button", { name: "Remove" }))
    expect(onPress.mock.calls).toEqual([["source.save", undefined, { url: "https://b.test", writeTriage: true }],
      ["source.remove", undefined, { url: "https://b.test", writeTriage: false }]])
  })
})
