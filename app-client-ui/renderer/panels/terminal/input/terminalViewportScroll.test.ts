import { describe, expect, it } from "vitest"

import type { TerminalAgentId } from "./terminalPromptNewline"
import { TerminalViewportScroll } from "./terminalViewportScroll"

describe("app-client-ui/renderer/panels/terminal/terminalViewportScroll", () =>
{
  function keydown(key: string, modifiers?: Partial<KeyboardEventInit>): KeyboardEvent
  {
    return new KeyboardEvent("keydown", { key, ...modifiers })
  }

  it("maps Shift+PageUp and Shift+PageDown on the normal buffer to half-page line deltas for every session", () =>
  {
    for (const agentId of [null, "claude", "codex", "antigravity"] as const)
    {
      expect(TerminalViewportScroll.linesOf(keydown("PageUp", { shiftKey: true }), "normal", agentId, 30)).toBe(-15)
      expect(TerminalViewportScroll.linesOf(keydown("PageDown", { shiftKey: true }), "normal", agentId, 30)).toBe(15)
    }
  })

  it("maps bare PageUp and PageDown on the normal buffer only for antigravity and floors half-page step at 1", () =>
  {
    expect(TerminalViewportScroll.linesOf(keydown("PageUp"), "normal", "antigravity", 35)).toBe(-17)
    expect(TerminalViewportScroll.linesOf(keydown("PageDown"), "normal", "antigravity", 35)).toBe(17)
    expect(TerminalViewportScroll.linesOf(keydown("PageUp"), "normal", "antigravity", 1)).toBe(-1)
    expect(TerminalViewportScroll.linesOf(keydown("PageDown"), "normal", "antigravity", 0)).toBe(1)
    for (const agentId of [null, "claude", "codex"] as const)
    {
      expect(TerminalViewportScroll.linesOf(keydown("PageUp"), "normal", agentId, 30)).toBeNull()
      expect(TerminalViewportScroll.linesOf(keydown("PageDown"), "normal", agentId, 30)).toBeNull()
    }
  })

  it("leaves bare and Shift PageUp/PageDown to alternate-screen applications", () =>
  {
    for (const agentId of [null, "claude", "codex", "antigravity"] as const)
    {
      expect(TerminalViewportScroll.linesOf(keydown("PageUp"), "alternate", agentId, 30)).toBeNull()
      expect(TerminalViewportScroll.linesOf(keydown("PageDown"), "alternate", agentId, 30)).toBeNull()
      expect(TerminalViewportScroll.linesOf(keydown("PageUp", { shiftKey: true }), "alternate", agentId, 30)).toBeNull()
      expect(TerminalViewportScroll.linesOf(keydown("PageDown", { shiftKey: true }), "alternate", agentId, 30)).toBeNull()
    }
  })

  it("ignores extra modifiers, other keys and keyup", () =>
  {
    for (const event of [
      keydown("PageUp", { ctrlKey: true }),
      keydown("PageDown", { altKey: true }),
      keydown("PageUp", { metaKey: true }),
      keydown("PageUp", { shiftKey: true, ctrlKey: true }),
      keydown("PageUp", { shiftKey: true, altKey: true }),
      keydown("PageUp", { shiftKey: true, metaKey: true }),
      keydown("Home", { shiftKey: true }),
      keydown("Home"),
      new KeyboardEvent("keyup", { key: "PageUp" }),
      new KeyboardEvent("keyup", { key: "PageUp", shiftKey: true }),
    ])
      expect(TerminalViewportScroll.linesOf(event, "normal", "antigravity", 30)).toBeNull()
  })

  it("refuses an unknown buffer type or agent id", () =>
  {
    expect(() => TerminalViewportScroll.linesOf(
      keydown("PageUp", { shiftKey: true }),
      "other" as unknown as "normal",
      null,
      30,
    )).toThrow(/other/)
    expect(() => TerminalViewportScroll.linesOf(
      keydown("PageUp"),
      "normal",
      "unknown-agent" as unknown as TerminalAgentId,
      30,
    )).toThrow(/unknown-agent/)
  })
})
