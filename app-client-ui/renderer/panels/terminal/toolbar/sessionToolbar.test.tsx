import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { ContextMenu } from "../../../widgets/contextMenu"
import { SessionToolbar, type SessionToolbarProps } from "./sessionToolbar"

describe("app-client-ui/renderer/panels/terminal/toolbar/sessionToolbar", () =>
{
  afterEach(cleanup)

  const propsOf = (overrides: Partial<SessionToolbarProps> = {}): SessionToolbarProps => ({
    plan: null, ticket: null, documents: null, worktree: null, reviews: null,
    menus: [{ id: "manage", label: "Manage", entries: () => [{ key: "restart", label: "Restart session", onSelect: vi.fn() }] }],
    actions: { pressed: false, waiting: false, title: "", disabled: null, onOpen: vi.fn() },
    finish: null,
    more: (position, onClose, anchor) => (
      <ContextMenu position={position} ariaLabel="All session actions" anchor={anchor}
        items={[{ key: "details", label: "Session properties…", onSelect: vi.fn() }]} onClose={onClose} />
    ),
    sidebar: null,
    ...overrides,
  })

  /** A real click: the menu sees the press first, then the button gets its click. */
  const press = (element: HTMLElement): void =>
  {
    fireEvent.mouseDown(element)
    fireEvent.click(element)
  }

  it.each([
    ["Manage menu", "Restart session"],
    ["All session actions", "Session properties…"],
  ])("opens %s on the first click and closes it on the second", (name, item) =>
  {
    render(<SessionToolbar {...propsOf()} />)
    const button = screen.getByRole("button", { name })
    press(button)
    expect(screen.getByRole("menuitem", { name: item })).toBeTruthy()
    expect(button.getAttribute("aria-expanded")).toBe("true")
    press(button)
    expect(screen.queryByRole("menuitem", { name: item })).toBeNull()
    expect(button.getAttribute("aria-expanded")).toBe("false")
    press(button)
    expect(screen.getByRole("menuitem", { name: item })).toBeTruthy()
  })

  it("closes an open menu when another toolbar menu opens", () =>
  {
    render(<SessionToolbar {...propsOf()} />)
    press(screen.getByRole("button", { name: "Manage menu" }))
    press(screen.getByRole("button", { name: "All session actions" }))
    expect(screen.queryByRole("menuitem", { name: "Restart session" })).toBeNull()
    expect(screen.getByRole("menuitem", { name: "Session properties…" })).toBeTruthy()
  })

  it("draws Draft only when offered, before Actions, pressed while the split holds it", () =>
  {
    const onToggle = vi.fn()
    const { rerender } = render(<SessionToolbar {...propsOf()} />)
    expect(screen.queryByRole("button", { name: "Draft" })).toBeNull()

    rerender(<SessionToolbar {...propsOf({ draft: { pressed: true, onToggle } })} />)
    const draft = screen.getByRole("button", { name: "Draft" })
    const labels = screen.getAllByRole("button").map((button) => button.textContent)
    expect(labels.indexOf("Draft")).toBe(labels.indexOf("Actions") - 1)
    expect(draft.getAttribute("aria-pressed")).toBe("true")
    fireEvent.click(draft)
    expect(onToggle).toHaveBeenCalledTimes(1)
  })

  it("puts Documents before Manage, tells the menu it opened, and shows rows that arrive while it is open", () =>
  {
    const onOpen = vi.fn()
    let rows: { key: string; label: string; onSelect: () => void }[] = []
    const props = (): SessionToolbarProps => propsOf({ documents: { onOpen, entries: () => rows } })
    const { rerender } = render(<SessionToolbar {...props()} />)
    const buttons = screen.getAllByRole("button").map((button) => button.getAttribute("aria-label"))
    expect(buttons.indexOf("Documents menu")).toBeLessThan(buttons.indexOf("Manage menu"))
    press(screen.getByRole("button", { name: "Documents menu" }))
    expect(onOpen).toHaveBeenCalledTimes(1)
    expect(screen.getByRole("menuitem", { name: "Nothing here for this session" })).toBeTruthy()
    rows = [{ key: "plan", label: "Plan: a.md", onSelect: vi.fn() }]
    rerender(<SessionToolbar {...props()} />)
    expect(screen.getByRole("menuitem", { name: "Plan: a.md" })).toBeTruthy()
  })

  it("draws the favorite star toggle with pressed state and invokes onToggle", () =>
  {
    const onToggle = vi.fn()
    const { rerender } = render(<SessionToolbar {...propsOf({ favorite: { active: false, onToggle } })} />)
    const add = screen.getByRole("button", { name: "Add to favorites" })
    expect(add.getAttribute("aria-pressed")).toBe("false")
    fireEvent.click(add)
    expect(onToggle).toHaveBeenCalledTimes(1)

    rerender(<SessionToolbar {...propsOf({ favorite: { active: true, onToggle } })} />)
    const remove = screen.getByRole("button", { name: "Remove from favorites" })
    expect(remove.getAttribute("aria-pressed")).toBe("true")
  })

  it("hides Waiting chip when waits is absent, shows Waiting (2) with Check now on timers and Cancel actions", () =>
  {
    const { rerender } = render(<SessionToolbar {...propsOf()} />)
    expect(screen.queryByRole("button", { name: "Session waits" })).toBeNull()

    const onCheckNow = vi.fn()
    const onCancel = vi.fn()
    const onCancelAll = vi.fn()
    rerender(
      <SessionToolbar
        {...propsOf({
          waits: {
            count: 2,
            degraded: false,
            items: [
              { id: "w-ticket", label: "Ticket: o/r#2", detail: "re-run", title: "Ticket: o/r#2", isTimer: false, degraded: false, error: null },
              { id: "w-timer", label: "Timer: every 30m (1/30)", detail: "next in 14m", title: "Timer", isTimer: true, degraded: false, error: null },
            ],
            onCheckNow,
            onCancel,
            onCancelAll,
          },
        })}
      />,
    )

    const chip = screen.getByRole("button", { name: "Session waits" })
    expect(chip.textContent).toBe("Waiting (2) ▾")
    expect(chip.className).toContain("jamat-session-toolbar__button--waiting")
    expect(chip.className).not.toContain("jamat-session-toolbar__button--waiting-degraded")

    press(chip)
    const checkNowItems = screen.getAllByRole("menuitem", { name: "Check now" })
    expect(checkNowItems).toHaveLength(1)
    fireEvent.click(checkNowItems[0]!)
    expect(onCheckNow).toHaveBeenCalledWith("w-timer")

    press(chip)
    const cancelItems = screen.getAllByRole("menuitem", { name: "Cancel" })
    expect(cancelItems).toHaveLength(2)
    fireEvent.click(cancelItems[0]!)
    expect(onCancel).toHaveBeenCalledWith("w-ticket")

    press(chip)
    fireEvent.click(screen.getByRole("menuitem", { name: "Cancel all" }))
    expect(onCancelAll).toHaveBeenCalledTimes(1)
  })

  it("renders degraded waits with warning styling and error row, and keeps remote tabs read-only", () =>
  {
    render(
      <SessionToolbar
        {...propsOf({
          waits: {
            count: 1,
            degraded: true,
            items: [
              {
                id: "w-bad",
                label: "Ticket: o/r#42",
                detail: "",
                title: "Ticket: o/r#42",
                isTimer: false,
                degraded: true,
                error: "Ticket not found (404)",
              },
            ],
          },
        })}
      />,
    )

    const chip = screen.getByRole("button", { name: "Session waits" })
    expect(chip.className).toContain("jamat-session-toolbar__button--waiting-degraded")
    press(chip)
    expect(screen.getByRole("menuitem", { name: "Error: Ticket not found (404)" })).toBeTruthy()
    expect(screen.queryByRole("menuitem", { name: "Cancel" })).toBeNull()
    expect(screen.queryByRole("menuitem", { name: "Cancel all" })).toBeNull()
    expect(screen.queryByRole("menuitem", { name: "Check now" })).toBeNull()
    expect(screen.getByRole("menuitem", { name: "Read-only on remote tab" })).toBeTruthy()
  })
})
