import { act, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, expect, it, vi, type MockInstance } from "vitest"
import type { PlansSettings } from "../../../../../../lib-orchestrator/snapins/builtInSnapinsView"
import { AppControl } from "../../../../ipc/appControl"
import { PlansSettingsPage } from "./plansSettingsPage"

const defaults: PlansSettings = {
  prompts: { plan: "Plan brief {pass}", task: "Task brief {pass}" },
  defaults: { plan: { agent: "antigravity", model: "gemini-4-neon-high", isolation: "wt" }, task: { agent: "antigravity", model: "gemini-4-neon-high", isolation: "wt" } },
  afterCommit: { plan: [], task: [] },
}
let saved: PlansSettings
let library: MockInstance<typeof AppControl.library>
beforeEach(() =>
{
  saved = structuredClone(defaults)
  vi.spyOn(AppControl, "value").mockImplementation(() => Promise.resolve({ ok: true, value: { settings: structuredClone(saved), defaults } }) as never)
  library = vi.spyOn(AppControl, "library").mockImplementation((_operation, body) =>
  {
    saved = structuredClone((body as { settings: PlansSettings }).settings)
    return Promise.resolve({ ok: true, value: { ok: true, value: { saved: true } } }) as never
  })
})
afterEach(() => vi.restoreAllMocks())
async function open(): Promise<void> { await act(() => { render(<PlansSettingsPage onDirtyChange={vi.fn()} />); return Promise.resolve() }) }
async function save(): Promise<void> { await act(() => { fireEvent.click(screen.getByRole("button", { name: "Save" })); return Promise.resolve() }) }

it("saves an edited prompt and an after-commit command of one argument per line, and resets a prompt", async () =>
{
  await open()
  fireEvent.change(await screen.findByRole("textbox", { name: "Plan prompt" }), { target: { value: "Run my workflow {pass}" } })
  fireEvent.change(screen.getByRole("textbox", { name: "Plan after-commit command" }), { target: { value: "node\n tick.mjs \n\n{path}\n{items}" } })
  await save()
  expect(library).toHaveBeenCalledWith("plans.settings.save", { settings: { ...defaults,
    prompts: { ...defaults.prompts, plan: "Run my workflow {pass}" }, afterCommit: { plan: ["node", "tick.mjs", "{path}", "{items}"], task: [] } } })
  fireEvent.click(screen.getByRole("button", { name: "Reset Plan prompt to default" }))
  expect(screen.getByRole("textbox", { name: "Plan prompt" })).toHaveValue("Plan brief {pass}")
})

it("refuses a prompt without {pass} and clears model and effort when the agent changes", async () =>
{
  await open()
  fireEvent.click(await screen.findByRole("tab", { name: "Task" }))
  fireEvent.change(screen.getByRole("textbox", { name: "Task prompt" }), { target: { value: "no placeholder" } })
  expect(screen.getByRole("alert")).toHaveTextContent("Task prompt must contain {pass}")
  expect(screen.getByRole("button", { name: "Save" })).toBeDisabled()
  fireEvent.change(screen.getByRole("combobox", { name: "Plan agent" }), { target: { value: "claude" } })
  expect(screen.getByRole("combobox", { name: "Plan model" })).toHaveValue("")
})
