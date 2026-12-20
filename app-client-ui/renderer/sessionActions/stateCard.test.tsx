// @vitest-environment jsdom
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"

import type { WorktreeStateCard } from "../../../lib-orchestrator/sessionManager/sessionManagerApi.types"
import { StateCard, StateCardText } from "./stateCard"

afterEach(cleanup)

const checksFailedCard: WorktreeStateCard = {
  state: "checks-failed",
  who: "you",
  title: "Checks failed",
  happened: "Check lint failed.",
  why: "Finish publishes only changes whose checks pass.",
  details: { label: "Show svn output", text: "svn: E200009: raw output line" },
  primary: {
    id: "solve-with-agent",
    label: "Fix with helper",
    primary: true,
    localOnly: true,
    note: "A helper agent fixes it in the worktree.",
  },
  alternatives: [
    { id: "finish-again", label: "Run checks again", primary: false, place: "step" },
    { id: "back-to-work", label: "Back to work", primary: false },
  ],
  more: [
    { id: "override-checks", label: "Publish despite failed checks…", primary: false, overrideChecks: true, confirm: "Continue despite failed checks?" },
    { id: "open-in-vscode", label: "Open in VS Code", primary: false, localOnly: true },
    { id: "keep", label: "Keep worktree", primary: false },
    { id: "discard", label: "Discard worktree…", primary: false, confirm: "Discard this worktree?" },
  ],
  chip: { who: "you", state: "checks failed", primary: "Fix with helper" },
}

describe("StateCard", () =>
{
  it("renders checks-failed with one primary, two alternatives and four More items in order", () =>
  {
    const onPress = vi.fn()
    const { container } = render(<StateCard card={checksFailedCard} pending={null} onPress={onPress} />)

    const card = container.querySelector('[data-wt-card="checks-failed"]')!
    expect(card).not.toBeNull()
    expect(card.querySelector("[data-wt-card-who]")?.textContent).toBe("YOU")
    expect(card.querySelector("[data-wt-card-happened]")?.textContent).toBe("Check lint failed.")
    expect(card.querySelector("[data-wt-card-why]")?.textContent).toBe("Finish publishes only changes whose checks pass.")

    const primary = card.querySelector('[data-wt-press="primary"]')!
    expect(primary.textContent).toBe("Fix with helper")
    const alternatives = [...card.querySelectorAll('[data-wt-press="alternative"]')].map((el) => el.textContent)
    expect(alternatives).toEqual(["Run checks again", "Back to work"])

    // Details are collapsed by default so raw output is absent from card text.
    expect(card.textContent).not.toContain("E200009")
    fireEvent.click(screen.getByRole("button", { name: "Show svn output" }))
    expect(card.querySelector("[data-wt-card-details]")?.textContent).toContain("E200009")

    // More menu opens and lists the 4 items in exact order.
    fireEvent.click(screen.getByRole("button", { name: "More" }))
    const menu = screen.getByRole("menu")
    const items = within(menu).getAllByRole("menuitem").map((el) => el.textContent)
    expect(items).toEqual([
      "Publish despite failed checks…",
      "Open in VS Code",
      "Keep worktree",
      "Discard worktree…",
    ])
  })

  it("renders no filled primary button on a jamat card", () =>
  {
    const jamatCard: WorktreeStateCard = {
      state: "syncing",
      who: "jamat",
      title: "Syncing with HEAD",
      happened: "Bringing in 3 newer revisions (r10 to r13).",
      why: "Checks run automatically once up to date.",
      primary: null,
      alternatives: [],
      more: [{ id: "back-to-work", label: "Back to work", primary: false }],
      chip: { who: "jamat", state: "syncing" },
    }
    const { container } = render(<StateCard card={jamatCard} pending={null} onPress={vi.fn()} />)
    expect(container.querySelector("[data-wt-card-who]")?.textContent).toBe("JAMAT")
    expect(container.querySelector('[data-wt-press="primary"]')).toBeNull()
  })

  it("shows a spinner on the pressed button, disables all others, and shows refusal inline when cleared", () =>
  {
    const onPress = vi.fn()
    const pendingKey = StateCardText.pressKey(checksFailedCard.alternatives[0])
    const { container, rerender } = render(<StateCard card={checksFailedCard} pending={pendingKey} onPress={onPress} />)

    const retry = screen.getByRole("button", { name: "Run checks again" })
    expect(retry.getAttribute("aria-busy")).toBe("true")
    expect(retry.querySelector(".state-card__spinner")).not.toBeNull()
    expect(screen.getByRole("button", { name: "Fix with helper" })).toHaveProperty("disabled", true)
    expect(screen.getByRole("button", { name: "Back to work" })).toHaveProperty("disabled", true)
    expect(screen.getByRole("button", { name: "More" })).toHaveProperty("disabled", true)
    expect(container.textContent).not.toContain("sent, Jamat works on it")

    rerender(<StateCard card={checksFailedCard} pending={null} refusal="Checks are already running" onPress={onPress} />)
    expect(screen.getByRole("alert").textContent).toBe("Checks are already running")
    expect(screen.getByRole("button", { name: "Fix with helper" })).toHaveProperty("disabled", false)
  })

  it("confirms destructive More presses inline before invoking onPress and declares narrow-width wrap rules", () =>
  {
    const onPress = vi.fn()
    render(<StateCard card={checksFailedCard} pending={null} onPress={onPress} />)

    fireEvent.click(screen.getByRole("button", { name: "More" }))
    fireEvent.click(screen.getByRole("menuitem", { name: "Discard worktree…" }))
    expect(onPress).not.toHaveBeenCalled()
    expect(screen.getByRole("alert").textContent).toContain("Discard this worktree?")
    fireEvent.click(screen.getByRole("button", { name: "Confirm Discard worktree…" }))
    expect(onPress).toHaveBeenCalledOnce()
    expect(onPress.mock.calls[0][0].id).toBe("discard")

    const css = readFileSync(resolve(__dirname, "sessionActions.css"), "utf8")
    expect(css).toMatch(/@container\s*\(max-width:\s*700px\)[\s\S]*?\.state-card__alternatives\s*\{[^}]*flex-basis:\s*100%/)
  })
})
