import { cleanup, fireEvent, render } from "@testing-library/react"
import { useState } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"

import type {
  SessionOperation,
} from "../../../../lib-orchestrator/sessionManager/sessionManagerApi.types"
import { AppCommands, type CommandId } from "../../../shared/commands"
import { CommandRegistry } from "../../commands/commandRegistry"
import { ContextMenuReading } from "../fixtures/contextMenuReading"
import { TabContextMenu, type TabSessionFacts } from "./tabContextMenu"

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

/**
 * Records every listener the menu adds to window and to document and pairs it with its removal, so
 * "the menu is gone" is asserted about the listener table rather than about the DOM only.
 */
class ListenerLedger
{
  private readonly spies = [
    vi.spyOn(window, "addEventListener"),
    vi.spyOn(window, "removeEventListener"),
    vi.spyOn(document, "addEventListener"),
    vi.spyOn(document, "removeEventListener"),
  ] as const

  /** Event types added and never removed with the same listener reference. */
  pending(): string[]
  {
    return [
      ...ListenerLedger.unmatched(this.spies[0], this.spies[1]),
      ...ListenerLedger.unmatched(this.spies[2], this.spies[3]),
    ]
  }

  private static unmatched(
    added: { mock: { calls: unknown[][] } },
    removed: { mock: { calls: unknown[][] } },
  ): string[]
  {
    const open: unknown[][] = []
    for (const call of added.mock.calls)
      open.push(call)
    for (const call of removed.mock.calls)
    {
      const index = open.findIndex((other) => other[0] === call[0] && other[1] === call[1])
      if (index >= 0)
        open.splice(index, 1)
    }
    return open.map((call) => String(call[0]))
  }
}

/** The menu as the tab holds it: open until something closes it, then gone from the DOM. */
function MenuHost(props: {
  commands: CommandRegistry
  panelKey?: string
  params?: Record<string, unknown>
  facts?: TabSessionFacts | null
  preview?: boolean
}): React.JSX.Element
{
  const [open, setOpen] = useState(true)
  if (!open)
    return <div data-testid="closed" />
  return (
    <TabContextMenu
      position={{ x: 10, y: 20 }}
      commands={props.commands}
      panelKey={props.panelKey ?? "probe"}
      params={props.params ?? {}}
      facts={props.facts ?? null}
      preview={props.preview ?? false}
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

  /** Opens the appearance submenu and answers with the labels it holds. */
  static colours(): string[]
  {
    fireEvent.mouseEnter(MenuView.itemTitled(titleOf("session.setColor")).parentElement as HTMLElement)
    const submenu = document.querySelector(".jamat-context-menu__flyout")
    if (submenu === null)
      throw new Error("The appearance submenu did not open")
    return [...submenu.querySelectorAll(".jamat-context-menu__label")]
      .map((label) => label.textContent ?? "")
  }
}

describe("app-client-ui/renderer/widgets/tabs/tabContextMenu", () =>
{
  afterEach(() => vi.restoreAllMocks())

  it("shows Session actions, Todo list and Processes under Show, the local panes for local sessions only", () =>
  {
    const commands = new CommandRegistry()
    const opened = vi.fn()
    const todos = vi.fn()
    const processes = vi.fn()
    commands.register("session.showActions", opened)
    commands.register("session.showTodos", todos)
    commands.register("session.showProcesses", processes)
    const view = render(<MenuHost commands={commands} panelKey="terminal" params={{ sessionId: "clicked" }} facts={factsOf()} />)
    expect(MenuView.childrenOf("Show")).toEqual(["Session actions", "Todo list", "Processes", "Draft"])
    fireEvent.click(MenuView.itemTitled("Session actions"))
    expect(opened).toHaveBeenCalledWith({ sessionId: "clicked" })
    view.unmount()
    const local = render(<MenuHost commands={commands} panelKey="terminal" params={{ sessionId: "clicked" }} facts={factsOf()} />)
    fireEvent.click(MenuView.itemTitled("Todo list"))
    expect(todos).toHaveBeenCalledWith({ sessionId: "clicked" })
    local.unmount()
    const localProcesses = render(<MenuHost commands={commands} panelKey="terminal" params={{ sessionId: "clicked" }} facts={factsOf()} />)
    fireEvent.click(MenuView.itemTitled("Processes"))
    expect(processes).toHaveBeenCalledWith({ sessionId: "clicked" })
    localProcesses.unmount()
    const ended = render(<MenuHost commands={commands} panelKey="terminal" params={{ sessionId: "ended" }} facts={factsOf({ ended: true, admits: [], directoryPath: null })} />)
    expect(MenuView.childrenOf("Show")).toEqual(["Session actions", "Todo list", "Processes", "Draft"])
    ended.unmount()
    render(<MenuHost commands={commands} panelKey="terminal" params={{ target: { kind: "remote", sessionId: "remote", remoteEndpointId: "peer" } }} facts={factsOf()} />)
    expect(MenuView.childrenOf("Show")).toEqual(["Session actions"])
    fireEvent.click(MenuView.itemTitled("Session actions"))
    expect(opened).toHaveBeenLastCalledWith({ sessionId: "remote", remoteEndpointId: "peer" })
  })

  // UI01: Finish is reachable from the tab as well as the tree row, and runs the row's own Finish.
  it("offers Finish where the tree row offers it, aimed at the clicked local session", () =>
  {
    const commands = new CommandRegistry()
    const finish = vi.fn()
    commands.register("session.finish", finish)
    const view = render(<MenuHost commands={commands} panelKey="terminal" params={{ sessionId: "clicked" }} facts={factsOf({ finish: true })} />)
    const titles = MenuView.titles()
    expect(titles[titles.indexOf("Compact session") + 1]).toBe("Finish…")
    fireEvent.click(MenuView.itemTitled("Finish…"))
    expect(finish).toHaveBeenCalledWith({ sessionId: "clicked" })
    view.unmount()
    for (const options of [
      { facts: factsOf({ finish: false }) },
      { facts: factsOf({ finish: true }), params: { target: { kind: "remote", sessionId: "clicked", remoteEndpointId: "peer" } } },
      { facts: factsOf({ finish: true }), panelKey: "fileViewer" },
    ])
    {
      const other = render(<MenuHost commands={commands} panelKey="terminal" params={{ sessionId: "clicked" }} {...options} />)
      expect(MenuView.all()).not.toContain("Finish…")
      other.unmount()
    }
  })

  it("offers Clear bot state on a session tab only while that session carries a bot state", () =>
  {
    const commands = new CommandRegistry()
    const clear = vi.fn()
    commands.register("session.clearAutomationState", clear)
    const view = render(<MenuHost commands={commands} panelKey="terminal" params={{ sessionId: "clicked" }} facts={factsOf({ hasAutomationState: true })} />)
    fireEvent.click(MenuView.itemTitled("Clear bot state"))
    expect(clear).toHaveBeenCalledWith({ sessionId: "clicked" })
    view.unmount()
    const plain = render(<MenuHost commands={commands} panelKey="terminal" params={{ sessionId: "clicked" }} facts={factsOf()} />)
    expect(MenuView.all()).not.toContain("Clear bot state")
    plain.unmount()
  })

  it("routes commit to the clicked local or remote session and hides it for ended tabs", () =>
  {
    const commands = new CommandRegistry()
    const run = vi.fn()
    commands.register("session.commitSvn", run)
    const view = render(<MenuHost commands={commands} panelKey="terminal" params={{ sessionId: "clicked" }} facts={factsOf()} />)
    expect(MenuView.childrenOf("Commit")).toEqual(["Git…", "SVN…"])
    fireEvent.click(MenuView.itemTitled("SVN…"))
    expect(run).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "clicked" }))
    view.unmount()
    const remote = render(<MenuHost commands={commands} panelKey="terminal" params={{ target: { kind: "remote", sessionId: "clicked", remoteEndpointId: "peer" } }} facts={factsOf()} />)
    fireEvent.click(MenuView.itemTitled("SVN…"))
    expect(run).toHaveBeenLastCalledWith({ sessionId: "clicked", remoteEndpointId: "peer" })
    remote.unmount()
    for (const options of [{ facts: factsOf({ ended: true }) }])
    {
      const other = render(<MenuHost commands={commands} panelKey="terminal" params={{ sessionId: "clicked" }} {...options} />)
      expect(MenuView.titles()).not.toContain("Commit")
      other.unmount()
    }
  })

  // The catalog is the menu: a command declaring the surface arrives here without a code change.
  it("shows the catalog commands that apply to this tab, in catalog order", () =>
  {
    render(
      <MenuHost
        commands={new CommandRegistry()}
        panelKey="terminal"
        params={{ sessionId: "s1" }}
        facts={factsOf()}
      />,
    )

    expect(MenuView.outline()).toEqual([
      // The catalog's order, so the colour opens this menu exactly as it opens the tree's.
      "Session Appearance",
      "Session properties…",
      // This tab's own agent first, then the others, then reference sessions, then fork.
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
      "Close Tab",
      "Close Other Tabs",
      "Split Right",
      "Split Down",
      "Move to New Window",
    ])
    expect(MenuView.all()).not.toContain(titleOf("tab.resetLayout"))
  })

  it("offers the other agent, whichever this one is, and gates fork on admits for Antigravity too", () =>
  {
    const codex = render(
      <MenuHost
        commands={new CommandRegistry()}
        panelKey="terminal"
        params={{ sessionId: "s1" }}
        facts={factsOf({ agentId: "codex" })}
      />,
    )

    // `New session` keeps this tab's agent first in both blocks; fork names the same agent.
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

    const antigravity = render(
      <MenuHost
        commands={new CommandRegistry()}
        panelKey="terminal"
        params={{ sessionId: "s2" }}
        facts={factsOf({ agentId: "antigravity" })}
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
      "---",
      "Fork session (Antigravity)",
    ])
    antigravity.unmount()

    render(
      <MenuHost
        commands={new CommandRegistry()}
        panelKey="terminal"
        params={{ sessionId: "s3" }}
        facts={factsOf({ agentId: "antigravity", admits: ["newBeside", "restart", "compact"] })}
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
   * The pre-bound launcher needs a project to bind TO, and a tab whose session runs in an ad-hoc
   * directory belongs to none. It is the one gate that is about the binding rather than `admits`.
   */
  it("leaves the project row’s pre-bound launcher out of a session tab’s menu", () =>
  {
    render(
      <MenuHost
        commands={new CommandRegistry()}
        panelKey="terminal"
        params={{ sessionId: "s1" }}
        facts={factsOf()}
      />,
    )

    expect(MenuView.all()).not.toContain(titleOf("session.newHere"))
    expect(MenuView.all()).toContain(titleOf("session.newBeside"))
  })

  /**
   * The library decides which operations a session admits, and an item it does not admit is absent
   * rather than greyed out - a menu of dead rows says less than a short menu.
   */
  it("leaves out every session action the session does not admit", () =>
  {
    render(
      <MenuHost
        commands={new CommandRegistry()}
        panelKey="terminal"
        params={{ sessionId: "s1" }}
        facts={factsOf({ admits: ["newBeside"] })}
      />,
    )

    expect(MenuView.all()).toContain(titleOf("session.newBeside"))
    expect(MenuView.all()).toContain("New Claude reference session")
    expect(MenuView.all()).not.toContain("Fork session (Claude)")
    expect(MenuView.all()).not.toContain(titleOf("session.restart"))
    expect(MenuView.all()).not.toContain(titleOf("session.compact"))
  })

  it("offers no session action at all on a tab that is not a session panel", () =>
  {
    render(
      <MenuHost
        commands={new CommandRegistry()}
        panelKey="fileViewer"
        params={{ sessionId: "s1" }}
        facts={factsOf()}
      />,
    )

    expect(MenuView.all()).not.toContain(titleOf("session.details"))
    expect(MenuView.all()).not.toContain(titleOf("session.setColor"))
    expect(MenuView.all()).not.toContain(titleOf("session.fork"))
    expect(MenuView.all()).not.toContain(titleOf("session.copyReference"))
    // What the file viewer's own tab still offers is unaffected.
    expect(MenuView.all()).toContain(titleOf("tab.openProjectFolder"))
  })

  /**
   * Renaming asks nothing of the runtime, so it takes no admits gate: an ended session's record is
   * exactly as renameable as a live one's. What it does need is a session at all.
   */
  it("offers the details dialog on any session panel, whatever the session admits", () =>
  {
    render(
      <MenuHost
        commands={new CommandRegistry()}
        panelKey="terminal"
        params={{ sessionId: "s1" }}
        facts={factsOf({ admits: [] })}
      />,
    )
    expect(MenuView.all()).toContain(titleOf("session.details"))

    cleanup()
    render(
      <MenuHost
        commands={new CommandRegistry()}
        panelKey="terminal"
        params={{ sessionId: "s1" }}
        facts={null}
      />,
    )
    expect(MenuView.all()).not.toContain(titleOf("session.details"))
  })

  it("offers copying the folder only where there is a path to copy", () =>
  {
    render(
      <MenuHost
        commands={new CommandRegistry()}
        panelKey="terminal"
        params={{ sessionId: "s1" }}
        facts={factsOf({ directoryPath: null })}
      />,
    )

    expect(MenuView.all()).not.toContain(titleOf("tab.copyProjectFolder"))
  })

  it("offers VS Code only on a local session tab that has a directory", () =>
  {
    const vsCode = titleOf("session.openInVsCode")
    const view = render(<MenuHost commands={new CommandRegistry()} panelKey="terminal" params={{ sessionId: "s1" }} facts={factsOf()} />)
    expect(MenuView.all()).toContain(vsCode)
    view.unmount()
    for (const options of [
      { facts: factsOf({ directoryPath: null }) },
      { facts: factsOf(), params: { target: { kind: "remote", sessionId: "s1", remoteEndpointId: "peer" } } },
      { facts: factsOf(), panelKey: "fileViewer" },
    ])
    {
      const other = render(<MenuHost commands={new CommandRegistry()} panelKey="terminal" params={{ sessionId: "s1" }} {...options} />)
      expect(MenuView.all()).not.toContain(vsCode)
      other.unmount()
    }
  })

  it("offers the project folder only on a tab bound to a session", () =>
  {
    render(<MenuHost commands={new CommandRegistry()} params={{ sessionId: "s1" }} />)
    expect(MenuView.all()).toContain(titleOf("tab.openProjectFolder"))

    cleanup()
    render(<MenuHost commands={new CommandRegistry()} params={{}} />)
    expect(MenuView.all()).not.toContain(titleOf("tab.openProjectFolder"))

    cleanup()
    render(<MenuHost commands={new CommandRegistry()} params={{ sessionId: "" }} />)
    expect(MenuView.all()).not.toContain(titleOf("tab.openProjectFolder"))
  })

  it("does not offer moving Home to a new window", () =>
  {
    render(<MenuHost commands={new CommandRegistry()} panelKey="welcome" />)
    expect(MenuView.all()).not.toContain(titleOf("tab.moveToNewWindow"))

    cleanup()
    render(<MenuHost commands={new CommandRegistry()} panelKey="probe" />)
    expect(MenuView.all()).toContain(titleOf("tab.moveToNewWindow"))
  })

  it("separates the blocks, and only where both sides have something in them", () =>
  {
    render(
      <MenuHost
        commands={new CommandRegistry()}
        panelKey="terminal"
        params={{ sessionId: "s1" }}
        facts={factsOf()}
      />,
    )
    expect(MenuView.separators()).toHaveLength(5)

    cleanup()
    // A probe tab has no session block and no folder to copy, so only one line is left.
    render(<MenuHost commands={new CommandRegistry()} panelKey="probe" params={{}} />)
    expect(MenuView.separators()).toHaveLength(0)
  })

  it("runs the clicked command once and closes", () =>
  {
    const commands = new CommandRegistry()
    const execute = vi.spyOn(commands, "execute")
    render(<MenuHost commands={commands} />)

    fireEvent.click(MenuView.itemTitled(titleOf("tab.closeOthers")))

    // The id alone: a command without a value is called the way it always was.
    expect(execute.mock.calls).toEqual([["tab.closeOthers"]])
    expect(MenuView.isOpen()).toBe(false)
  })

  it("offers None and the twelve colours, and sends the chosen one as the command value", () =>
  {
    const commands = new CommandRegistry()
    const execute = vi.spyOn(commands, "execute")
    render(
      <MenuHost
        commands={commands}
        panelKey="terminal"
        params={{ sessionId: "s1" }}
        facts={factsOf()}
      />,
    )

    // None first, then Green: the menu is ordered by what is reached for, not by hue, and the
    // remaining eleven keep the wheel from red so the set still reads as a spectrum.
    expect(MenuView.colours()).toEqual([
      "None", "Green", "Red", "Orange", "Amber", "Teal", "Cyan",
      "Sky", "Blue", "Indigo", "Violet", "Magenta", "Rose",
    ])

    const teal = [...document.querySelectorAll(".jamat-context-menu__flyout .jamat-context-menu__item")]
      .find((item) => item.textContent?.includes("Teal"))
    fireEvent.click(teal as HTMLElement)

    // Named, like every other item this menu runs: the colour lands on the tab's own session
    // rather than on whatever a remote controller made active while the menu stood open.
    expect(execute.mock.calls)
      .toEqual([["session.setColor", { color: "teal", sessionId: "s1" }]])
    expect(MenuView.isOpen()).toBe(false)
  })

  it("marks the colour the session already has", () =>
  {
    render(
      <MenuHost
        commands={new CommandRegistry()}
        panelKey="terminal"
        params={{ sessionId: "s1" }}
        facts={factsOf({ color: "rose" })}
      />,
    )
    MenuView.colours()

    const current = document.querySelectorAll(".jamat-context-menu__flyout .is-current")
    expect(current).toHaveLength(1)
    expect(current[0].textContent).toContain("Rose")
  })

  it("marks None as current when the session has no colour", () =>
  {
    render(
      <MenuHost
        commands={new CommandRegistry()}
        panelKey="terminal"
        params={{ sessionId: "s1" }}
        facts={factsOf()}
      />,
    )
    MenuView.colours()

    const current = document.querySelectorAll(".jamat-context-menu__flyout .is-current")
    expect(current).toHaveLength(1)
    expect(current[0].textContent).toBe("None")
  })

  it("closes on Escape", () =>
  {
    render(<MenuHost commands={new CommandRegistry()} />)

    fireEvent.keyDown(window, { key: "Escape" })

    expect(MenuView.isOpen()).toBe(false)
  })

  it("closes on a press outside itself and stays open on a press inside", () =>
  {
    render(<MenuHost commands={new CommandRegistry()} />)

    fireEvent.mouseDown(MenuView.items()[0])
    expect(MenuView.isOpen()).toBe(true)

    fireEvent.mouseDown(document.body)
    expect(MenuView.isOpen()).toBe(false)
  })

  it("closes when the window loses focus", () =>
  {
    render(<MenuHost commands={new CommandRegistry()} />)

    fireEvent.blur(window)

    expect(MenuView.isOpen()).toBe(false)
  })

  // The V1 splitter lesson: a listener that outlives its surface keeps calling into a dead closure.
  it("leaves no listener behind once it is closed", () =>
  {
    const ledger = new ListenerLedger()
    render(<MenuHost commands={new CommandRegistry()} />)
    expect(ledger.pending().sort()).toEqual(["blur", "keydown", "mousedown"])

    fireEvent.keyDown(window, { key: "Escape" })

    expect(MenuView.isOpen()).toBe(false)
    expect(ledger.pending()).toEqual([])
  })

  // A menu opened at the edge belongs on screen; the flip is what keeps its last item reachable.
  it("flips onto the other side of the cursor when it would not fit", () =>
  {
    const box = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockReturnValue({ width: 200, height: 120 } as DOMRect)
    window.innerWidth = 300
    window.innerHeight = 200
    const commands = new CommandRegistry()

    render(
      <TabContextMenu
        position={{ x: 260, y: 190 }}
        commands={commands}
        panelKey="probe"
        params={{}}
        facts={null}
        preview={false}
        onClose={() => undefined}
      />,
    )

    const menu = document.querySelector(".jamat-tab-menu")
    expect(menu).toBeInstanceOf(HTMLElement)
    expect((menu as HTMLElement).style.left).toBe("60px")
    expect((menu as HTMLElement).style.top).toBe("70px")
    box.mockRestore()
  })

  describe("Keep Open", () =>
  {
    it("is offered on the provisional tab", () =>
    {
      render(
        <MenuHost
          commands={new CommandRegistry()}
          panelKey="terminal"
          params={{ sessionId: "s1" }}
          facts={factsOf()}
          preview
        />,
      )

      expect(MenuView.all()).toContain("Keep Open")
    })

    it("is not offered on a tab that already stays", () =>
    {
      render(
        <MenuHost
          commands={new CommandRegistry()}
          panelKey="terminal"
          params={{ sessionId: "s1" }}
          facts={factsOf()}
        />,
      )

      expect(MenuView.all()).not.toContain("Keep Open")
    })

    // A plain tab can never be the preview, so the item cannot reach the one tab whose close ends
    // its session. The controller refuses that pairing too; this is the surface saying the same.
    it("is not offered on a plain tab", () =>
    {
      render(
        <MenuHost
          commands={new CommandRegistry()}
          panelKey="terminal"
          params={{ sessionId: "s1", presentation: "tab" }}
          facts={factsOf()}
        />,
      )

      expect(MenuView.all()).not.toContain("Keep Open")
    })

    it("runs the command with no argument, on the tab the menu made active", () =>
    {
      const commands = new CommandRegistry()
      const executed = vi.fn()
      commands.register("tab.keepOpen", executed)
      render(
        <MenuHost
          commands={commands}
          panelKey="terminal"
          params={{ sessionId: "s1" }}
          facts={factsOf()}
          preview
        />,
      )

      fireEvent.click(MenuView.itemTitled("Keep Open"))

      expect(executed.mock.calls).toEqual([[undefined]])
    })
  })

  /*
   * The menu freezes what it DRAWS when it opens - the items are session A's, filtered against A's
   * `admits`. What it ran was late-bound: `execute(id)` with no argument falls back to the active
   * panel, read at the click. A remote controller does not click, so the window's `blur` listener
   * never fires: `open-session` from `app-client-cli` or a peer activates B's tab with no focus
   * change, the menu stays open, and Restart restarts B while the confirm dialog names no session.
   */
  it("aims every session item at the tab it was opened on", () =>
  {
    const commands = new CommandRegistry()
    const execute = vi.spyOn(commands, "execute")
    const ids: CommandId[] = [
      "session.details",
      "session.restart",
      "session.newReferenceBeside",
      "session.newReferenceInCodex",
      "session.fork",
      "session.compact",
      "session.showActions",
      "tab.copyProjectFolder",
      "session.openInVsCode",
    ]
    const labelOf = (id: CommandId): string => id === "session.fork"
      ? "Fork session (Claude)"
      : id === "session.newReferenceBeside"
        ? "New Claude reference session"
        : titleOf(id)
    for (const id of ids)
    {
      execute.mockClear()
      const view = render(
        <MenuHost
          commands={commands}
          panelKey="terminal"
          params={{ sessionId: "s1", presentation: "tab" }}
          facts={factsOf()}
        />,
      )
      fireEvent.click(MenuView.itemTitled(labelOf(id)))

      expect(execute.mock.calls, id).toEqual([[id, { sessionId: "s1" }]])
      view.unmount()
    }
  })
})
