import { describe, expect, it } from "vitest"

import { TerminalSlashCommand } from "./terminalSlashCommand"

describe("TerminalSlashCommand", () =>
{
  it("recognizes a command and a plugin command, without sentence punctuation", () =>
  {
    expect(TerminalSlashCommand.of("/commit-svn")).toBe("/commit-svn")
    expect(TerminalSlashCommand.of("/pp:work.")).toBe("/pp:work")
    expect(TerminalSlashCommand.of("/commit-svn,")).toBe("/commit-svn")
  })

  it("refuses paths, relative runs and nothing at all", () =>
  {
    expect(TerminalSlashCommand.of("/usr/bin")).toBeNull()
    expect(TerminalSlashCommand.of("Q:/notes")).toBeNull()
    expect(TerminalSlashCommand.of("./run")).toBeNull()
    expect(TerminalSlashCommand.of("/")).toBeNull()
    expect(TerminalSlashCommand.of("/1st")).toBeNull()
    expect(TerminalSlashCommand.of(null)).toBeNull()
  })

  it("ends the prompt with a space that closes the completion list", () =>
  {
    expect(TerminalSlashCommand.promptOf("/commit-svn")).toBe("/commit-svn ")
  })
})
