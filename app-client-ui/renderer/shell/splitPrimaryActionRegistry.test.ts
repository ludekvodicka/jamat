import { describe, expect, it, vi } from "vitest"

import { SplitPrimaryActionRegistry } from "./splitPrimaryActionRegistry"

describe("app-client-ui/renderer/shell/splitPrimaryActionRegistry", () =>
{
  it("publishes snapshot views on metadata changes, skips redundant notifications, and runs the latest callback", () =>
  {
    const registry = new SplitPrimaryActionRegistry()
    const listener = vi.fn()
    const stop = registry.subscribe(listener)
    const firstRun = vi.fn()
    const secondRun = vi.fn()

    registry.set("s-1", { key: "commit:k1", label: "Commit files", title: "Q:/app", disabled: false, run: firstRun })
    expect(listener).toHaveBeenCalledTimes(1)
    expect(registry.current().get("s-1")).toEqual({
      key: "commit:k1", label: "Commit files", title: "Q:/app", disabled: false,
    })

    // Updating only the callback keeps the snapshot identity and notifies nobody.
    const before = registry.current()
    registry.set("s-1", { key: "commit:k1", label: "Commit files", title: "Q:/app", disabled: false, run: secondRun })
    expect(listener).toHaveBeenCalledTimes(1)
    expect(registry.current()).toBe(before)

    expect(registry.run("s-1", "commit:other")).toBe(false)
    expect(registry.run("s-1", "commit:k1")).toBe(true)
    expect(firstRun).not.toHaveBeenCalled()
    expect(secondRun).toHaveBeenCalledTimes(1)

    // Disabled entries refuse execution and notify subscribers of the metadata change.
    registry.set("s-1", { key: "commit:k1", label: "Commit files", title: "Q:/app", disabled: true, run: secondRun })
    expect(listener).toHaveBeenCalledTimes(2)
    expect(registry.run("s-1", "commit:k1")).toBe(false)
    expect(secondRun).toHaveBeenCalledTimes(1)

    // Key-guarded delete ignores stale keys and removes matching entries.
    registry.delete("s-1", "commit:other")
    expect(registry.current().has("s-1")).toBe(true)
    registry.delete("s-1", "commit:k1")
    expect(registry.current().has("s-1")).toBe(false)
    expect(listener).toHaveBeenCalledTimes(3)
    stop()
  })
})
