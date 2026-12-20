import { act, fireEvent, render, screen, within } from "@testing-library/react"
import { afterEach, beforeEach, expect, it, vi, type MockInstance } from "vitest"
import type { TicketsStageSettings } from "../../../../../../lib-orchestrator/snapins/builtInSnapinsView"
import { AppControl } from "../../../../ipc/appControl"
import { TicketsSettingsPage } from "./ticketsSettingsPage"

const defaults: TicketsStageSettings = {
  stagePrompts: { plan: "Plan {pass}", "plan-coop": "Plan together {pass}", implement: "Implement {pass}" },
  stageDefaults: {
    plan: { agent: "antigravity", model: "gemini-4-neon-high", depth: "standard", isolation: "wt" },
    "plan-coop": { agent: "antigravity", model: "gemini-4-neon-high", depth: "standard", isolation: "wt" },
    implement: { agent: "antigravity", model: "gemini-4-neon-high", depth: "standard", isolation: "wt" },
  },
  afterCommit: [],
}
let saved: TicketsStageSettings
let valueSpy: MockInstance<typeof AppControl.value>
let library: MockInstance<typeof AppControl.library>
beforeEach(() =>
{
  saved = structuredClone(defaults)
  valueSpy = vi.spyOn(AppControl, "value").mockImplementation(() => Promise.resolve({ ok: true, value: { settings: structuredClone(saved), defaults } }) as never)
  library = vi.spyOn(AppControl, "library").mockImplementation((_operation, body) =>
  {
    saved = structuredClone((body as { settings: TicketsStageSettings }).settings)
    return Promise.resolve({ ok: true, value: { ok: true, value: { saved: true } } }) as never
  })
})
afterEach(() => vi.restoreAllMocks())
async function open(dirty = vi.fn()): Promise<ReturnType<typeof render>>
{
  let mounted!: ReturnType<typeof render>
  await act(() => { mounted = render(<TicketsSettingsPage onDirtyChange={dirty} />); return Promise.resolve() })
  return mounted
}
async function save(): Promise<void>
{
  await act(() => { fireEvent.click(screen.getByRole("button", { name: "Save" })); return Promise.resolve() })
}

it("keeps an edited prompt after reopen and resets each stage to its supplied default", async () =>
{
  let mounted = await open()
  expect(screen.getByLabelText("Session name preview")).toHaveTextContent("281 - i42 - Update project settings")
  for (const label of ["Plan", "Plan coop", "Implement"])
  {
    fireEvent.click(screen.getByRole("tab", { name: label }))
    fireEvent.change(screen.getByLabelText(`${label} prompt`), { target: { value: `Custom ${label} {pass}` } })
  }
  await save()
  mounted.unmount()
  mounted = await open()
  expect(screen.getByLabelText("Plan prompt")).toHaveValue("Custom Plan {pass}")
  for (const label of ["Plan", "Plan coop", "Implement"])
  {
    fireEvent.click(screen.getByRole("tab", { name: label }))
    fireEvent.click(screen.getByRole("button", { name: `Reset ${label} prompt to default` }))
  }
  await save()
  expect(saved).toEqual(defaults)
  mounted.unmount()
})

it("normalizes an empty prompt on save and refuses a nonempty prompt without the brief placeholder", async () =>
{
  await open()
  fireEvent.change(screen.getByLabelText("Plan prompt"), { target: { value: " " } })
  await save()
  expect(screen.getByLabelText("Plan prompt")).toHaveValue(defaults.stagePrompts.plan)
  expect(saved.stagePrompts.plan).toBe(defaults.stagePrompts.plan)
  fireEvent.change(screen.getByLabelText("Plan prompt"), { target: { value: "No brief" } })
  expect(screen.getByRole("alert")).toHaveTextContent("Plan prompt must contain {pass}")
  expect(screen.getByRole("button", { name: "Save" })).toBeDisabled()
  expect(library).toHaveBeenCalledTimes(1)
})

it("offers only the selected agent's models and clears model and effort when the agent changes", async () =>
{
  await open()
  fireEvent.change(screen.getByLabelText("Implement effort"), { target: { value: "high" } })
  fireEvent.change(screen.getByLabelText("Implement agent"), { target: { value: "claude" } })
  const model = screen.getByLabelText("Implement model")
  expect(model).toHaveValue("")
  expect(within(model).queryByRole("option", { name: /Gemini/ })).toBeNull()
  expect(within(model).getByRole("option", { name: "Opus (newest)" })).toBeInTheDocument()
  expect(screen.getByLabelText("Implement effort")).toHaveValue("")
  fireEvent.change(model, { target: { value: "haiku" } })
  expect(screen.getByLabelText("Implement effort")).toBeDisabled()
  fireEvent.change(screen.getByLabelText("Implement isolation"), { target: { value: "wc" } })
  expect(screen.queryByLabelText("Show the Tickets section")).toBeNull()
  await save()
  expect(saved.stageDefaults.implement).toEqual({ agent: "claude", model: "haiku", depth: "standard", isolation: "wc" })
})

it("keeps a failed save dirty and ignores a late load after unmount", async () =>
{
  library.mockResolvedValueOnce({ ok: true, value: { ok: false, code: "config-latched", detail: "Config is latched" } } as never)
  const dirty = vi.fn()
  const mounted = await open(dirty)
  fireEvent.change(screen.getByLabelText("Plan prompt"), { target: { value: "Custom {pass}" } })
  await save()
  expect(screen.getByRole("alert")).toHaveTextContent("Config is latched")
  expect(dirty).toHaveBeenLastCalledWith(true)
  mounted.unmount()
  let resolve!: (value: never) => void
  valueSpy.mockReturnValueOnce(new Promise((done) => { resolve = done }) as never)
  const late = await open(dirty)
  late.unmount()
  dirty.mockClear()
  await act(() => { resolve({ ok: true, value: { settings: defaults, defaults } } as never); return Promise.resolve() })
  expect(dirty).not.toHaveBeenCalled()
})

it("keeps edits made during an in-flight save dirty", async () =>
{
  let resolve!: (value: never) => void
  library.mockReturnValueOnce(new Promise((done) => { resolve = done }) as never)
  const dirty = vi.fn()
  await open(dirty)
  fireEvent.change(screen.getByLabelText("Plan prompt"), { target: { value: "First {pass}" } })
  await save()
  fireEvent.change(screen.getByLabelText("Plan prompt"), { target: { value: "Second {pass}" } })
  await act(() => { resolve({ ok: true, value: { ok: true, value: { saved: true } } } as never); return Promise.resolve() })
  expect(screen.getByLabelText("Plan prompt")).toHaveValue("Second {pass}")
  expect(dirty).toHaveBeenLastCalledWith(true)
})

it("saves the implement after-commit command one argument per line", async () =>
{
  const mounted = await open()
  fireEvent.change(screen.getByLabelText("Implement after-commit command"), { target: { value: "node\n  apply.mjs \n\n{path}\n{items}" } })
  await save()
  expect(saved.afterCommit).toEqual(["node", "apply.mjs", "{path}", "{items}"])
  mounted.unmount()
})
