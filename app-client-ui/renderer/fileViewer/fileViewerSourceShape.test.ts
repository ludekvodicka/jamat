import { describe, expect, it } from "vitest"

import { FileViewerSourceShape } from "./fileViewerSourceShape"

describe("app-client-ui/renderer/fileViewer/fileViewerSourceShape", () =>
{
  it("reads each of the five source kinds", () =>
  {
    expect(FileViewerSourceShape.read({ kind: "workspace", sessionId: "s1", path: "a.md" }))
      .toEqual({ kind: "workspace", sessionId: "s1", path: "a.md" })
    expect(FileViewerSourceShape.read({
      kind: "external", sessionId: "s1", path: "a.md", anchorPath: "root",
    })).toEqual({ kind: "external", sessionId: "s1", path: "a.md", anchorPath: "root" })
    expect(FileViewerSourceShape.read({ kind: "filesystem", sessionId: "s1", path: "a.md" }))
      .toEqual({ kind: "filesystem", sessionId: "s1", path: "a.md" })
    expect(FileViewerSourceShape.read({ kind: "detected", sessionId: "s1", path: "a.md" }))
      .toEqual({ kind: "detected", sessionId: "s1", path: "a.md" })
    expect(FileViewerSourceShape.read({ kind: "scriptLog", sessionId: "s1", runId: "r1", path: "" }))
      .toEqual({ kind: "scriptLog", sessionId: "s1", runId: "r1", path: "" })
  })

  it("refuses a script log source without the run it names, which is what main proves", () =>
  {
    expect(FileViewerSourceShape.read({ kind: "scriptLog", sessionId: "s1", path: "" })).toBe(null)
    expect(FileViewerSourceShape.read({ kind: "scriptLog", sessionId: "s1", runId: "", path: "" })).toBe(null)
    expect(FileViewerSourceShape.read({ kind: "scriptLog", sessionId: "s1", runId: 7, path: "" })).toBe(null)
  })

  it("refuses what a layout file could hold and this build cannot read", () =>
  {
    expect(FileViewerSourceShape.read(null)).toBe(null)
    expect(FileViewerSourceShape.read("a.md")).toBe(null)
    expect(FileViewerSourceShape.read([])).toBe(null)
    expect(FileViewerSourceShape.read({ kind: "archive", sessionId: "s1", path: "a.md" })).toBe(null)
    expect(FileViewerSourceShape.read({ kind: "workspace", path: "a.md" })).toBe(null)
    expect(FileViewerSourceShape.read({ kind: "workspace", sessionId: "s1" })).toBe(null)
  })

  it("preserves scoped commit sources in a saved layout and refuses damaged metadata", () =>
  {
    const source = { kind: "workspace", sessionId: "session", path: "Q:/outside/file.txt", workingTree: { scopeRoot: "Q:/outside", source: "svn" } }
    expect(FileViewerSourceShape.read(JSON.parse(JSON.stringify(source)))).toEqual(source)
    for (const workingTree of [null, {}, { scopeRoot: "", source: "svn" }, { scopeRoot: "Q:/outside", source: "checkpoint" }])
      expect(FileViewerSourceShape.read({ ...source, workingTree })).toBeNull()
  })

  it("refuses an external source without its anchor, which is the field that bounds it", () =>
  {
    expect(FileViewerSourceShape.read({ kind: "external", sessionId: "s1", path: "a.md" }))
      .toBe(null)
  })

  it("reads a baseline hint of every kind the file changes manager can name", () =>
  {
    for (const kind of ["git-head", "svn-base", "git-commit", "svn-revision", "chat-message"])
    {
      expect(FileViewerSourceShape.hint({ kind, revision: null })).toEqual({ kind, revision: null })
    }
    expect(FileViewerSourceShape.hint({ kind: "git-commit", revision: "abc" }))
      .toEqual({ kind: "git-commit", revision: "abc" })
    expect(FileViewerSourceShape.hint({
      kind: "git-head", revision: "HEAD", workingTreeSource: "checkpoint",
    })).toEqual({ kind: "git-head", revision: "HEAD", workingTreeSource: "checkpoint" })
  })

  it("drops a hint it cannot read rather than carrying half of one", () =>
  {
    expect(FileViewerSourceShape.hint(undefined)).toBe(undefined)
    expect(FileViewerSourceShape.hint({ kind: "hg-parent", revision: null })).toBe(undefined)
    expect(FileViewerSourceShape.hint({ kind: "git-head", revision: 7 })).toBe(undefined)
    expect(FileViewerSourceShape.hint({
      kind: "git-head", revision: "HEAD", workingTreeSource: "archive",
    })).toBe(undefined)
  })

  it("reads only positive safe one-based locations and optional end lines", () =>
  {
    expect(FileViewerSourceShape.location({ line: 1571 })).toEqual({ line: 1571 })
    expect(FileViewerSourceShape.location({ line: 68, endLine: 74 })).toEqual({ line: 68, endLine: 74 })
    expect(FileViewerSourceShape.location({ line: 68, endLine: 68 })).toEqual({ line: 68 })
    for (const line of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, "12"])
      expect(FileViewerSourceShape.location({ line }), String(line)).toBe(undefined)
    for (const endLine of [67, 0, -1, 70.5, Number.MAX_SAFE_INTEGER + 1, "74"])
      expect(FileViewerSourceShape.location({ line: 68, endLine }), String(endLine)).toBe(undefined)
    expect(FileViewerSourceShape.location(null)).toBe(undefined)
  })
})
