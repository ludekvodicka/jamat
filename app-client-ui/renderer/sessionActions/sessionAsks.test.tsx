import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { SessionAsks, SessionAskView } from "./sessionAsks"

describe("app-client-ui/renderer/sessionActions/sessionAsks", () =>
{
  afterEach(() => cleanup())

  it("draws only its own session's ask, runs the confirmation once and takes the ask away", () =>
  {
    const asks = new SessionAsks()
    const run = vi.fn()
    render(<SessionAskView sessionId="s1" asks={asks} />)
    act(() => asks.post("s2", { key: "k2", label: "Other", sentence: "Not mine" }))
    expect(screen.queryByText("Not mine")).toBeNull()
    act(() => asks.post("s1", { key: "k1", label: "Live child sessions", sentence: "064 is waiting for 020. Finish anyway?", confirm: { label: "Finish anyway", run } }))
    expect(screen.getByRole("group", { name: "Live child sessions" })).toHaveTextContent("064 is waiting for 020. Finish anyway?")
    fireEvent.click(screen.getByRole("button", { name: "Finish anyway" }))
    expect(run).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole("group", { name: "Live child sessions" })).toBeNull()
  })

  it("keeps a newer ask when an older key is cleared, and dismisses an ask without a confirmation", () =>
  {
    const asks = new SessionAsks()
    render(<SessionAskView sessionId="s1" asks={asks} />)
    act(() => asks.post("s1", { key: "old", label: "Old", sentence: "old" }))
    act(() => asks.post("s1", { key: "new", label: "New", sentence: "new", commands: ["pnpm install"] }))
    act(() => asks.clear("s1", "old"))
    expect(screen.getByRole("group", { name: "New" })).toHaveTextContent("pnpm install")
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }))
    expect(asks.of("s1")).toBeNull()
  })
})
