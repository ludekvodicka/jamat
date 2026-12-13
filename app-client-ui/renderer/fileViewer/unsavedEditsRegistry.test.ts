import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { createElement } from "react"
import { describe, expect, it, vi } from "vitest"

import { UnsavedChangesDialog } from "./unsavedChangesDialog"
import { UnsavedEditsRegistry } from "./unsavedEditsRegistry"

describe("app-client-ui/renderer/fileViewer/unsavedEditsRegistry", () =>
{
  it("proceeds immediately when no dirty editor matches the scope", async () =>
  {
    const ask = vi.fn()
    const registry = new UnsavedEditsRegistry({ ask })
    registry.register("p2:k2", { panelId: "p2", documentKey: "k2", title: "other.md", save: () => Promise.resolve(true) })

    expect(await registry.settle({ panelId: "p1" })).toBe(true)
    expect(ask).not.toHaveBeenCalled()
  })

  it("asks once per dirty editor in order, stops on Stay or failed Save, and runs discard on Discard", async () =>
  {
    const choices: ("save" | "discard" | "stay")[] = ["save", "discard"]
    const ask = vi.fn(() => Promise.resolve(choices.shift()!))
    const registry = new UnsavedEditsRegistry({ ask })
    const save1 = vi.fn(() => Promise.resolve(true))
    const discard2 = vi.fn()
    registry.register("p1:a", { panelId: "p1", documentKey: "a", title: "first.md", save: save1 })
    registry.register("p1:b", { panelId: "p1", documentKey: "b", title: "second.md", save: () => Promise.resolve(true), discard: discard2 })

    expect(await registry.settle({ panelId: "p1" })).toBe(true)
    expect(ask.mock.calls).toEqual([["first.md"], ["second.md"]])
    expect(save1).toHaveBeenCalledTimes(1)
    expect(discard2).toHaveBeenCalledTimes(1)

    // Failed Save (e.g. conflict) cancels exit and does not prompt second editor
    const saveFail = vi.fn(() => Promise.resolve(false))
    const ask2 = vi.fn(() => Promise.resolve("save" as const))
    const registry2 = new UnsavedEditsRegistry({ ask: ask2 })
    registry2.register("p1:a", { panelId: "p1", documentKey: "a", title: "conflict.md", save: saveFail })
    registry2.register("p1:b", { panelId: "p1", documentKey: "b", title: "later.md", save: () => Promise.resolve(true) })
    expect(await registry2.settle({ panelId: "p1" })).toBe(false)
    expect(ask2).toHaveBeenCalledTimes(1)
  })

  it("prevents re-entrant stacked dialogs and notifies dirty listeners", async () =>
  {
    let answer!: (choice: "save" | "discard" | "stay") => void
    const ask = vi.fn(() => new Promise<"save" | "discard" | "stay">((resolve) => { answer = resolve }))
    const registry = new UnsavedEditsRegistry({ ask })
    const dirtyEvents: boolean[] = []
    registry.subscribeDirty((dirty) => dirtyEvents.push(dirty))

    const unregister = registry.register("p1:a", { panelId: "p1", documentKey: "a", title: "a.md", save: () => Promise.resolve(true) })
    expect(dirtyEvents).toEqual([true])

    const first = registry.settle({ panelId: "p1" })
    const second = registry.settle({ panelId: "p1" })
    expect(await second).toBe(false)
    expect(ask).toHaveBeenCalledTimes(1)

    answer("stay")
    expect(await first).toBe(false)

    unregister()
    expect(dirtyEvents).toEqual([true, false])
  })

  it("renders UnsavedChangesDialog with Save, Discard, and Stay (including Escape)", async () =>
  {
    const registry = new UnsavedEditsRegistry()
    const save = vi.fn(() => Promise.resolve(true))
    const discard = vi.fn()
    registry.register("p1:doc", { panelId: "p1", documentKey: "doc", title: "readme.md", save, discard })

    render(createElement(UnsavedChangesDialog, { registry }))

    let settled = false
    const pendingStay = registry.settle({ panelId: "p1" }).then((ok) => { settled = ok; return ok })
    const dialog = await screen.findByRole("dialog", { name: "Unsaved changes" })
    expect(dialog).toHaveTextContent("readme.md")
    fireEvent.keyDown(dialog, { key: "Escape" })
    expect(await pendingStay).toBe(false)
    expect(settled).toBe(false)

    const pendingSave = registry.settle({ panelId: "p1" })
    await screen.findByRole("dialog", { name: "Unsaved changes" })
    await act(async () =>
    {
      fireEvent.click(screen.getByRole("button", { name: "Save" }))
      await Promise.resolve()
    })
    expect(await pendingSave).toBe(true)
    expect(save).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Unsaved changes" })).toBeNull())
  })
})
