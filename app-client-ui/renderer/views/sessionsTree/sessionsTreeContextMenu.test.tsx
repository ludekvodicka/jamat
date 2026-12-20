import { fireEvent, render } from "@testing-library/react"
import { useState } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"

import type {
  SessionOperation,
} from "../../../../lib-orchestrator/sessionManager/sessionManagerApi.types"
import { AppCommands, type CommandId } from "../../../shared/commands"
import { CommandRegistry } from "../../commands/commandRegistry"
import { ContextMenuReading } from "../../widgets/fixtures/contextMenuReading"
import type { TabSessionFacts } from "../../widgets/tabs/tabContextMenu"
import type { SessionAction } from "./sessionNodeState"
import { SessionsTreeContextMenu, SessionsTreeMenuItems } from "./sessionsTreeContextMenu"

function titleOf(id: CommandId): string
{
  const descriptor = AppCommands.all().find((candidate) => candidate.id === id)
  if (!descriptor)
    throw new Error(`The catalog holds no command ${JSON.stringify(id)}`)
  return descriptor.title
}

const everyOperationConst: readonly SessionOperation[] =
  ["newBeside", "fork", "restart", "compact"]

/** A claude session in a project that admits everything, which each test then narrows. */
function factsOf(over: Partial<TabSessionFacts> = {}): TabSessionFacts
{
  return {
    agentId: "claude",
    color: null,
    directoryPath: "C:/Projects/NodeJs/AppJamatV3",
    ended: false,
    live: over.ended !== true,
    admits: everyOperationConst,
    finish: false,
    hasAutomationState: false,
    ...over,
  }
}

/** The menu as the tree holds it: open until something closes it, then gone from the DOM. */
function MenuHost(props: {
  commands: CommandRegistry
  facts?: Partial<TabSessionFacts>
  actions?: readonly SessionAction[]
  onAction?: (action: SessionAction) => void
}): React.JSX.Element
{
  const [open, setOpen] = useState(true)
  if (!open)
    return <div data-testid="closed" />
  return (
    <SessionsTreeContextMenu
      position={{ x: 10, y: 20 }}
      commands={props.commands}
      sessionId="s1"
      facts={factsOf(props.facts)}
      actions={props.actions ?? []}
      onAction={props.onAction ?? vi.fn()}
      onSwitchAccount={vi.fn()}
      onClose={() => setOpen(false)}
    />
  )
}

class MenuView
{
  /** The top level only: a submenu's own rows carry the same item class. */
  static items(): HTMLElement[]
  {
    return [...document.querySelectorAll(
      ".jamat-tab-menu > .jamat-context-menu__row > .jamat-context-menu__item",
    )].filter((item): item is HTMLElement => item instanceof HTMLElement)
  }

  static titles(): string[]
  {
    return MenuView.items().map((item) =>
      item.querySelector(".jamat-context-menu__label")?.textContent ?? "")
  }

  /** The top level as section lists: each separator starts a new one. */
  static sections(): string[][]
  {
    const sections: string[][] = [[]]
    for (const entry of document.querySelectorAll(".jamat-tab-menu > *"))
      if (entry.getAttribute("role") === "separator") sections.push([])
      else
      {
        const label = entry.querySelector(":scope > .jamat-context-menu__item .jamat-context-menu__label")?.textContent
        if (label !== undefined && label !== null) sections.at(-1)!.push(label)
      }
    return sections
  }

  static separators(): HTMLElement[]
  {
    return [...document.querySelectorAll(".jamat-tab-menu > [role=\"separator\"]")]
      .filter((item): item is HTMLElement => item instanceof HTMLElement)
  }

  static isOpen(): boolean
  {
    return document.querySelector(".jamat-tab-menu") !== null
  }

  private static readonly reading = new ContextMenuReading(".jamat-tab-menu", [titleOf("session.setColor")])

  /** A row at the top level or inside a submenu, whose row is then entered. */
  static itemTitled(title: string): HTMLElement
  {
    return MenuView.reading.itemTitled(title)
  }

  /** Every label, the rows of the command submenus included. */
  static all(): string[]
  {
    return MenuView.reading.all()
  }

  static outline(): string[]
  {
    return MenuView.reading.outline()
  }

  static childrenOf(title: string): string[]
  {
    return MenuView.reading.childrenOf(title)
  }

  /** Opens the appearance submenu and answers with the item that reads the given label. */
  static colour(label: string): HTMLElement
  {
    fireEvent.mouseEnter(
      MenuView.itemTitled(titleOf("session.setColor")).parentElement as HTMLElement,
    )
    const found = [...document.querySelectorAll(
      ".jamat-context-menu__flyout .jamat-context-menu__item",
    )].find((item) => item.textContent?.includes(label))
    if (!(found instanceof HTMLElement))
      throw new Error(`The appearance submenu shows no ${JSON.stringify(label)}`)
    return found
  }
}

describe("app-client-ui/renderer/views/sessionsTree/sessionsTreeContextMenu", () =>
{
  afterEach(() => vi.restoreAllMocks())

  // The catalog is the menu: the sessionsTree surface holds the session commands and nothing that
  // manipulates a tab, because a row is not a tab.
  it("shows the session commands that apply to a live claude row, in catalog order", () =>
  {
    render(<MenuHost commands={new CommandRegistry()} />)

    expect(MenuView.outline()).toEqual([
      // The colour first: it is the one row of this menu a person reaches for again and again.
      "Session Appearance",
      "Session properties…",
      // This session's own agent first, then the others, then reference sessions, then fork.
      "New session ›",
      "  Claude",
      "  Codex",
      "  Antigravity",
      "  ---",
      "  New Claude reference session",
      "  New Codex reference session",
      "  New Antigravity reference session",
      "  New linked session",
      "  ---",
      "  Fork session (Claude)",
      "Restart session",
      "Compact session",
      "Show ›",
      "  Session actions",
      "  Todo list",
      "  Processes",
      "  Draft",
      "Commit ›",
      "  Git…",
      "  SVN…",
      "Open in ›",
      "  Project folder",
      "  VS Code",
      "Copy project folder",
      "Copy unique session id",
    ])
    expect(MenuView.all()).not.toContain(titleOf("tab.close"))
    expect(MenuView.all()).not.toContain(titleOf("tab.closeOthers"))
    expect(MenuView.all()).not.toContain(titleOf("tab.splitRight"))
    expect(MenuView.all()).not.toContain(titleOf("tab.moveToNewWindow"))
    expect(MenuView.sections()).toEqual([
      ["Session Appearance", "Session properties…"],
      ["New session"],
      ["Restart session", "Compact session"],
      ["Show", "Commit", "Open in"],
      ["Copy project folder", "Copy unique session id"],
    ])
  })

  it("prints the key of every item that has one at the row's end", () =>
  {
    render(<MenuHost commands={new CommandRegistry()} />)
    const keyOf = (title: string): string | null =>
      MenuView.itemTitled(title).querySelector(".jamat-context-menu__shortcut")?.textContent ?? null

    expect(keyOf("Session properties…")).toBe("F2")
    expect(keyOf("Claude")).toBe("F3")
    expect(keyOf("New linked session")).toBe("Shift+F3")
    expect(keyOf("Codex")).toBeNull()
  })

  it("offers the other agent, whichever this one is, and gates fork on admits for Antigravity too", () =>
  {
    const codex = render(<MenuHost commands={new CommandRegistry()} facts={{ agentId: "codex" }} />)

    expect(MenuView.childrenOf("New session")).toEqual([
      "Codex",
      "Claude",
      "Antigravity",
      "---",
      "New Codex reference session",
      "New Claude reference session",
      "New Antigravity reference session",
      "New linked session",
      "---",
      "Fork session (Codex)",
    ])
    codex.unmount()

    const antigravity = render(<MenuHost commands={new CommandRegistry()} facts={{ agentId: "antigravity" }} />)
    expect(MenuView.childrenOf("New session")).toEqual([
      "Antigravity",
      "Claude",
      "Codex",
      "---",
      "New Antigravity reference session",
      "New Claude reference session",
      "New Codex reference session",
      "New linked session",
      "---",
      "Fork session (Antigravity)",
    ])
    antigravity.unmount()

    render(
      <MenuHost
        commands={new CommandRegistry()}
        facts={{ agentId: "antigravity", admits: ["newBeside", "restart", "compact"] }}
      />,
    )
    expect(MenuView.childrenOf("New session")).toEqual([
      "Antigravity",
      "Claude",
      "Codex",
      "---",
      "New Antigravity reference session",
      "New Claude reference session",
      "New Codex reference session",
      "New linked session",
    ])
  })

  /**
   * An ended or lost session admits nothing, and its row still has a menu: the record commands ask
   * nothing of the runtime, and the folder is where the session ran regardless of whether it runs.
   */
  it("keeps the record and folder commands on a row whose session admits nothing", () =>
  {
    render(<MenuHost commands={new CommandRegistry()} facts={{ admits: [] }} />)

    expect(MenuView.outline()).toEqual([
      "Session Appearance",
      "Session properties…",
      // Not gated on `admits` either: the launcher creates from scratch rather than beside this one.
      "Show ›",
      "  Session actions",
      "  Todo list",
      "  Processes",
      "  Draft",
      "Commit ›",
      "  Git…",
      "  SVN…",
      "Open in ›",
      "  Project folder",
      "  VS Code",
      "Copy project folder",
      // Gated on nothing either, and the one item on this row a SECOND agent is meant to read: an
      // ended session is exactly the one somebody hands over.
      "Copy unique session id",
    ])
  })

  it("leaves out every session action the session does not admit, and keeps the rest", () =>
  {
    render(<MenuHost commands={new CommandRegistry()} facts={{ admits: ["newBeside"] }} />)

    expect(MenuView.all()).toContain(titleOf("session.newBeside"))
    expect(MenuView.all()).toContain(titleOf("session.newInCodex"))
    expect(MenuView.all()).toContain("New Claude reference session")
    expect(MenuView.all()).not.toContain("Fork session (Claude)")
    expect(MenuView.all()).not.toContain(titleOf("session.restart"))
    expect(MenuView.all()).not.toContain(titleOf("session.compact"))
  })

  it("moves the secondary tree operations into final sections and keeps Finish on the row", () =>
  {
    const onAction = vi.fn()
    // A row that offers a rerun is a row whose session has stopped, which is the same fact the
    // catalog block reads to draw `Resume session` there instead of `Restart session`.
    render(<MenuHost
      commands={new CommandRegistry()}
      facts={{ ended: true }}
      actions={["finalize", "close", "retrySetup", "reopen", "remove"]}
      onAction={onAction}
    />)

    expect(MenuView.all()).not.toContain("Finish")
    // Close is the row's own button too, for the same reason Finish is: one click, no question.
    expect(MenuView.all()).not.toContain("Close")
    expect(MenuView.all()).not.toContain("Restart session")
    // Rerun left this block on 2026-09-10: bringing a stopped session back is `Resume session` in
    // the catalog block above, and one operation under two names on one menu is what that block's
    // own rule already forbade.
    expect(MenuView.all()).not.toContain("Rerun")
    expect(MenuView.sections().slice(-2)).toEqual([["Retry setup"], ["End session…"]])

    fireEvent.click(MenuView.itemTitled("End session…"))

    expect(onAction).toHaveBeenCalledWith("remove")
    expect(MenuView.isOpen()).toBe(false)
  })

  it("shows Session actions, Todo list and Processes under Show and offers them for ended sessions with an empty history", () =>
  {
    const commands = new CommandRegistry()
    const opened = vi.fn()
    const processes = vi.fn()
    commands.register("session.showActions", opened)
    commands.register("session.showProcesses", processes)
    const view = render(<MenuHost commands={commands} />)
    expect(MenuView.childrenOf("Show")).toEqual(["Session actions", "Todo list", "Processes", "Draft"])
    fireEvent.click(MenuView.itemTitled("Session actions"))
    expect(opened).toHaveBeenCalledWith({ sessionId: "s1" })
    view.unmount()

    const local = render(<MenuHost commands={commands} />)
    fireEvent.click(MenuView.itemTitled("Processes"))
    expect(processes).toHaveBeenCalledWith({ sessionId: "s1" })
    local.unmount()

    render(<MenuHost commands={commands} facts={{ ended: true, admits: [], directoryPath: null }} />)
    expect(MenuView.all()).toContain("Session actions")
    expect(MenuView.all()).toContain("Processes")
  })

  it("omits Processes from a paired remote session row menu", () =>
  {
    const items = SessionsTreeMenuItems.forNode(
      new CommandRegistry(),
      "s1",
      factsOf(),
      [],
      vi.fn(),
      "peer-1",
    )
    const labels = items.flatMap((item) => "kind" in item
      ? []
      : item.children !== undefined
        ? [item.label, ...item.children.flatMap((child) => "kind" in child ? [] : [child.label])]
        : [item.label])
    expect(labels).toContain("Restart session")
    expect(labels).not.toContain("Processes")
    expect(labels).not.toContain("Todo list")
    expect(labels).not.toContain("Draft")
  })

  it("puts Finish session and Finish and purge session in a section under Restart session of a running row", () =>
  {
    const onAction = vi.fn()
    render(<MenuHost commands={new CommandRegistry()} actions={["finalize", "erase"]} onAction={onAction} />)

    const sections = MenuView.sections()
    const restart = sections.findIndex((section) => section.includes("Restart session"))
    expect(sections[restart + 1]).toEqual(["Finish session", "Finish and purge session…"])
    expect(MenuView.all()).not.toContain("Purge session…")
    fireEvent.click(MenuView.itemTitled("Finish session"))

    expect(onAction).toHaveBeenCalledWith("finalize")
  })

  // Memory files moved to Tools > Memory files on 2026-11-07: it is a project's and an agent's, not a row's.
  it("leaves Memory files out of the row menu", () =>
  {
    render(<MenuHost commands={new CommandRegistry()} facts={{ ended: true }} actions={["remove"]} />)

    expect(MenuView.all()).not.toContain("Memory files…")
    expect(MenuView.sections().at(-1)).toEqual(["End session…"])
  })

  it("offers Purge session after End session on an ended row and arms it on the clicked row", () =>
  {
    const onAction = vi.fn()
    render(<MenuHost
      commands={new CommandRegistry()}
      facts={{ ended: true }}
      actions={["remove", "erase"]}
      onAction={onAction}
    />)

    expect(MenuView.sections().at(-1)).toEqual(["End session…", "Purge session…"])
    expect(MenuView.itemTitled("End session…").getAttribute("title")).toContain("History (Ctrl+H)")
    expect(MenuView.itemTitled("Purge session…").getAttribute("title")).toContain("permanently deletes")
    fireEvent.click(MenuView.itemTitled("Purge session…"))

    expect(onAction).toHaveBeenCalledWith("erase")
    expect(MenuView.isOpen()).toBe(false)
  })

  it("offers Update main copy on a landed row beside End session, and runs it on the clicked row", () =>
  {
    const onAction = vi.fn()
    render(<MenuHost
      commands={new CommandRegistry()}
      facts={{ ended: true }}
      actions={["updateMain", "remove"]}
      onAction={onAction}
    />)

    expect(MenuView.sections().slice(-2)).toEqual([["Update main copy"], ["End session…"]])
    fireEvent.click(MenuView.itemTitled("Update main copy"))

    expect(onAction).toHaveBeenCalledWith("updateMain")
    expect(MenuView.isOpen()).toBe(false)
  })

  it("offers copying the folder only where there is a path to copy, and opening it regardless", () =>
  {
    render(<MenuHost commands={new CommandRegistry()} facts={{ directoryPath: null }} />)

    expect(MenuView.all()).not.toContain(titleOf("tab.copyProjectFolder"))
    expect(MenuView.all()).not.toContain(titleOf("session.openInVsCode"))
    // The open needs only the session, exactly as the tab menu asks only for a session's tab.
    expect(MenuView.all()).toContain(titleOf("tab.openProjectFolder"))
  })

  /*
   * The four that open the create card need a place to open it ON. A session founded with no
   * directory at all - which only the control API can do - has none, so the block is absent rather
   * than drawn to refuse a moment later.
   */
  it("leaves out the whole start-beside block on a row with no directory", () =>
  {
    render(<MenuHost commands={new CommandRegistry()} facts={{ directoryPath: null }} />)

    expect(MenuView.all()).not.toContain(titleOf("session.newBeside"))
    expect(MenuView.all()).not.toContain(titleOf("session.fork"))
    // Still the whole point of the row: naming it and reading it ask nothing of a directory.
    expect(MenuView.all()).toContain(titleOf("session.details"))
  })

  /*
   * `session.newHere` belongs to a PROJECT row now. This menu's own "New session" knows the same
   * project and the row's name and agent besides, so the two drawn together were one item twice.
   */
  it("leaves the project row’s pre-bound launcher out of a session row’s menu", () =>
  {
    render(<MenuHost commands={new CommandRegistry()} />)

    expect(MenuView.all()).not.toContain(titleOf("session.newHere"))
    expect(MenuView.all()).toContain(titleOf("session.newBeside"))
  })

  // The whole reason this menu exists: the command acts on the CLICKED row's session, which may
  // have no tab open in this window, so the active-tab fallback would aim at the wrong session.
  it("runs the clicked command on the clicked session and closes", () =>
  {
    const commands = new CommandRegistry()
    const execute = vi.spyOn(commands, "execute")
    render(<MenuHost commands={commands} />)

    fireEvent.click(MenuView.itemTitled("Fork session (Claude)"))

    expect(execute.mock.calls).toEqual([["session.fork", { sessionId: "s1" }]])
    expect(MenuView.isOpen()).toBe(false)
  })

  it("sends the chosen colour and the clicked session as the command value", () =>
  {
    const commands = new CommandRegistry()
    const execute = vi.spyOn(commands, "execute")
    render(<MenuHost commands={commands} />)

    fireEvent.click(MenuView.colour("Teal"))

    expect(execute.mock.calls).toEqual([["session.setColor", { color: "teal", sessionId: "s1" }]])
    expect(MenuView.isOpen()).toBe(false)
  })

  it("offers Clear bot state only on a row with a bot state, and runs it on the clicked session", () =>
  {
    const commands = new CommandRegistry()
    const execute = vi.spyOn(commands, "execute")
    const plain = render(<MenuHost commands={commands} />)
    expect(MenuView.all()).not.toContain("Clear bot state")
    plain.unmount()

    render(<MenuHost commands={commands} facts={{ hasAutomationState: true }} />)
    expect(MenuView.sections()[0]).toEqual(["Session Appearance", "Clear bot state", "Session properties…"])
    fireEvent.click(MenuView.itemTitled("Clear bot state"))
    expect(execute.mock.calls).toEqual([["session.clearAutomationState", { sessionId: "s1" }]])
    expect(MenuView.isOpen()).toBe(false)
  })

  it("marks the colour the session already has", () =>
  {
    render(<MenuHost commands={new CommandRegistry()} facts={{ color: "rose" }} />)

    expect(MenuView.colour("Rose").className).toContain("is-current")

    const current = document.querySelectorAll(".jamat-context-menu__flyout .is-current")
    expect(current).toHaveLength(1)
  })

})
