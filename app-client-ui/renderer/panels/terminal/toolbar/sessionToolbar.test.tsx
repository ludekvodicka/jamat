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
})
