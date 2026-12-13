import { describe, expect, it } from "vitest"

import { TerminalPromptSubmit } from "./terminalPromptSubmit"

describe("app-client-ui/renderer/panels/terminal/terminalPromptSubmit", () =>
{
  function key(type: string, key: string, init?: Partial<KeyboardEventInit>): KeyboardEvent
  {
    return new KeyboardEvent(type, { key, ...init })
  }

  it("takes a plain Enter in an agent's terminal as a sent prompt, and nothing else", () =>
  {
    expect(TerminalPromptSubmit.isSubmit(key("keydown", "Enter"), "claude")).toBe(true)
    expect(TerminalPromptSubmit.isSubmit(key("keydown", "Enter"), "codex")).toBe(true)
    expect(TerminalPromptSubmit.isSubmit(key("keydown", "Enter"), null)).toBe(false)
    expect(TerminalPromptSubmit.isSubmit(key("keyup", "Enter"), "claude")).toBe(false)
    expect(TerminalPromptSubmit.isSubmit(key("keydown", "Enter", { repeat: true }), "claude")).toBe(false)
    expect(TerminalPromptSubmit.isSubmit(key("keydown", "Enter", { shiftKey: true }), "claude")).toBe(false)
    expect(TerminalPromptSubmit.isSubmit(key("keydown", "Enter", { ctrlKey: true }), "claude")).toBe(false)
    expect(TerminalPromptSubmit.isSubmit(key("keydown", "a"), "claude")).toBe(false)
  })
})
