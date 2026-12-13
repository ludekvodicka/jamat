import { describe, expect, it } from "vitest"

import type { FileViewerDocument, FileViewerTextResult } from "../../../lib-orchestrator/fileViewer/fileViewerApi.types"
import { FileViewerLimits } from "../../../lib-orchestrator/fileViewer/fileViewerLimits"
import { FileViewerEdit } from "./fileViewerEdit"
import { resolveEditorLanguage } from "./fileViewerEditor"

describe("app-client-ui/renderer/fileViewer/fileViewerEdit", () =>
{
  function doc(overrides: Partial<FileViewerDocument> = {}): FileViewerDocument
  {
    return {
      documentId: "doc-1",
      documentKey: "key-1",
      source: { kind: "workspace", sessionId: "session-1", path: "C:/work/notes.md" },
      path: "C:/work/notes.md",
      name: "notes.md",
      size: 42,
      contentVersion: "42:1",
      kind: { kind: "markdown", flavor: "markdown" },
      modes: ["rendered", "raw", "diff", "hex"],
      ...overrides,
    }
  }

  const okText: FileViewerTextResult = { ok: true, kind: "text", text: "# Hello\n", contentVersion: "42:1" }

  it("transitions viewing -> editing -> saving -> viewing on saved", () =>
  {
    const s1 = FileViewerEdit.reduce(FileViewerEdit.initialStateConst, {
      type: "start",
      returnMode: "rendered",
      baseVersion: "42:1",
      initial: "# Hello\n",
    })
    expect(s1).toEqual({
      kind: "editing",
      returnMode: "rendered",
      baseVersion: "42:1",
      initial: "# Hello\n",
      text: "# Hello\n",
      diskNote: null,
      error: null,
    })
    expect(FileViewerEdit.dirty(s1)).toBe(false)

    const s2 = FileViewerEdit.reduce(s1, { type: "change", text: "# Edited\n" })
    expect(FileViewerEdit.dirty(s2)).toBe(true)

    const s3 = FileViewerEdit.reduce(s2, { type: "saveStart" })
    expect(s3).toMatchObject({ kind: "saving", baseVersion: "42:1", text: "# Edited\n" })
    // Second saveStart while saving is ignored
    expect(FileViewerEdit.reduce(s3, { type: "saveStart" })).toBe(s3)

    const s4 = FileViewerEdit.reduce(s3, { type: "saved" })
    expect(s4).toEqual({ kind: "viewing" })
  })

  it("transitions saving -> conflict -> editing on keepEditing and keeps original baseVersion", () =>
  {
    const editing = FileViewerEdit.reduce(FileViewerEdit.initialStateConst, {
      type: "start",
      returnMode: "raw",
      baseVersion: "42:1",
      initial: "a",
    })
    const changed = FileViewerEdit.reduce(editing, { type: "change", text: "b" })
    const saving = FileViewerEdit.reduce(changed, { type: "saveStart" })
    const conflict = FileViewerEdit.reduce(saving, { type: "conflict", currentVersion: "45:2" })
    expect(conflict).toEqual({
      kind: "conflict",
      returnMode: "raw",
      baseVersion: "42:1",
      currentVersion: "45:2",
      initial: "a",
      text: "b",
      diskNote: "changed",
    })

    const kept = FileViewerEdit.reduce(conflict, { type: "keepEditing" })
    expect(kept).toEqual({
      kind: "editing",
      returnMode: "raw",
      baseVersion: "42:1",
      initial: "a",
      text: "b",
      diskNote: "changed",
      error: null,
    })
  })

  it("returns to editing with text kept on saveError and records deleted diskNote", () =>
  {
    const editing = FileViewerEdit.reduce(FileViewerEdit.initialStateConst, {
      type: "start",
      returnMode: "rendered",
      baseVersion: "42:1",
      initial: "one",
    })
    const changed = FileViewerEdit.reduce(editing, { type: "change", text: "two" })
    const saving = FileViewerEdit.reduce(changed, { type: "saveStart" })
    const errored = FileViewerEdit.reduce(saving, { type: "saveError", detail: "Read only" })
    expect(errored).toMatchObject({ kind: "editing", text: "two", error: "Read only", diskNote: null })

    const savingAgain = FileViewerEdit.reduce(errored, { type: "saveStart" })
    const deleted = FileViewerEdit.reduce(savingAgain, { type: "saveError", detail: "Missing", deleted: true })
    expect(deleted).toMatchObject({ kind: "editing", text: "two", error: "Missing", diskNote: "deleted" })
  })

  it("normalizes CRLF and leading BOM so opening a CRLF file starts clean", () =>
  {
    expect(FileViewerEdit.normalizeInitial("\uFEFFa\r\nb\r\n")).toBe("a\nb\n")
  })

  it("gates availability by mode, document kind, source, size, textReady, and text kind", () =>
  {
    expect(FileViewerEdit.availability(doc(), "rendered", okText, true, true)).toEqual({ kind: "enabled" })
    expect(FileViewerEdit.availability(doc(), "raw", okText, true, true)).toEqual({ kind: "enabled" })
    expect(FileViewerEdit.availability(doc(), "diff", okText, true, true)).toEqual({ kind: "hidden" })
    expect(FileViewerEdit.availability(doc(), "hex", okText, true, true)).toEqual({ kind: "hidden" })
    expect(FileViewerEdit.availability(doc({ kind: { kind: "image", mimeType: "image/png", animated: false } }), "preview", okText, true, true)).toEqual({ kind: "hidden" })
    expect(FileViewerEdit.availability(doc({ source: { kind: "scriptLog", sessionId: "s", runId: "r", path: "a" } }), "raw", okText, true, true)).toEqual({ kind: "hidden" })
    expect(FileViewerEdit.availability(doc({ size: FileViewerLimits.fullTextBytes + 1 }), "raw", okText, true, true)).toEqual({ kind: "hidden" })
    expect(FileViewerEdit.availability(doc(), "rendered", okText, false, true)).toEqual({ kind: "hidden" })
    expect(FileViewerEdit.availability(doc(), "rendered", { ok: true, kind: "binary", detail: "bin" }, true, true)).toEqual({ kind: "hidden" })
    expect(FileViewerEdit.availability(doc(), "rendered", { ok: true, kind: "too-large", size: 9, limit: 8, detail: "big" }, true, true)).toEqual({ kind: "hidden" })
    expect(FileViewerEdit.availability(doc(), "rendered", okText, true, false)).toEqual({ kind: "hidden" })
    expect(FileViewerEdit.availability(doc(), "rendered", okText, true, false, "Unsupported"))
      .toEqual({ kind: "disabled", reason: "Unsupported" })
  })

  it("resolves CodeMirror language descriptions from FileViewerLanguages aliases and filenames", () =>
  {
    expect(resolveEditorLanguage("typescript", "app.ts")?.name).toBe("TypeScript")
    expect(resolveEditorLanguage("tsx", "app.tsx")?.name).toBe("TSX")
    expect(resolveEditorLanguage("markdown", "README.md")?.name).toBe("Markdown")
    expect(resolveEditorLanguage("jsonc", "tsconfig.json")?.name).toBe("JSON")
    expect(resolveEditorLanguage("csharp", "Program.cs")?.name).toBe("C#")
    expect(resolveEditorLanguage("text", "notes.txt")).toBeNull()
  })

  it("keeps the original baseVersion across conflict -> saveStart -> second conflict and saveError", () =>
  {
    const editing = FileViewerEdit.reduce(FileViewerEdit.initialStateConst, {
      type: "start",
      returnMode: "raw",
      baseVersion: "v1",
      initial: "old",
    })
    const changed = FileViewerEdit.reduce(editing, { type: "change", text: "mine" })
    const conflict1 = FileViewerEdit.reduce(
      FileViewerEdit.reduce(changed, { type: "saveStart" }),
      { type: "conflict", currentVersion: "v2" },
    )
    const conflict2 = FileViewerEdit.reduce(
      FileViewerEdit.reduce(conflict1, { type: "saveStart" }),
      { type: "conflict", currentVersion: "v3" },
    )
    expect(conflict2).toMatchObject({ kind: "conflict", baseVersion: "v1", currentVersion: "v3", text: "mine" })

    const errored = FileViewerEdit.reduce(
      FileViewerEdit.reduce(conflict2, { type: "saveStart" }),
      { type: "saveError", detail: "disk full" },
    )
    expect(errored).toMatchObject({ kind: "editing", baseVersion: "v1", text: "mine", error: "disk full" })
  })
})
