import { describe, expect, it } from "vitest"

import { TerminalSelectionPrompts } from "./terminalSelectionPrompts"

describe("TerminalSelectionPrompts", () =>
{
  const explain = TerminalSelectionPrompts.catalogConst.find((request) => request.key === "explain")!

  it("keeps a one-line selection on the request's line and adds no sentence without a language", () =>
  {
    expect(TerminalSelectionPrompts.promptOf(explain, "  ENOENT: no such file  ", undefined))
      .toBe("Explain this in more detail: ENOENT: no such file")
  })

  it("puts a multi-line selection below the request and the language sentence after it", () =>
  {
    expect(TerminalSelectionPrompts.promptOf(explain, "line one\r\nline two\u001b", "Czech")).toBe(
      "Explain this in more detail:\n\nline one\nline two\n\n"
        + "Write to the person in Czech; code, commits, tickets and documents follow the project's language rules.",
    )
  })
})
