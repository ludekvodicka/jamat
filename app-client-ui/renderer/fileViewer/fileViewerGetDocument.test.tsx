import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { FileViewerDocument, FileViewerDocumentKind } from "../../../lib-orchestrator/fileViewer/fileViewerApi.types"
import { FileViewerGetDocument, FileViewerGetDocumentControl } from "./fileViewerGetDocument"

const writeText = vi.fn(), writeRich = vi.fn(), exportDocument = vi.fn(), copyPath = vi.fn()
const text = (value: string) => ({ ok: true as const, kind: "text" as const, text: value, contentVersion: "1" })
const document = (kind: FileViewerDocumentKind): FileViewerDocument => ({ documentId: "doc-1", documentKey: "key", name: "notes.md",
  path: "C:/work/notes.md", size: 7, contentVersion: "1", kind, modes: ["rendered", "raw"],
  source: { kind: "workspace", sessionId: "s", path: "notes.md" } as unknown as FileViewerDocument["source"] })
const markdown = document({ kind: "markdown", flavor: "markdown" })
const choose = (label: string): void =>
{
  fireEvent.click(screen.getByRole("button", { name: "Get document ▾" }))
  fireEvent.click(screen.getByRole("menuitem", { name: label }))
}

describe("FileViewerGetDocument", () =>
{
  beforeEach(() =>
  {
    writeText.mockReset().mockResolvedValue({ ok: true, value: undefined })
    writeRich.mockReset().mockResolvedValue({ ok: true, value: true })
    copyPath.mockReset().mockResolvedValue({ ok: true, value: true })
    exportDocument.mockReset().mockResolvedValue({ ok: true, value: { ok: true, path: "C:/work/notes.pdf", pathCopied: true } })
    vi.spyOn(console, "error").mockImplementation(() => {})
    Object.defineProperty(window, "appClient", { configurable: true,
      value: { clipboard: { writeText, writeRich }, fileViewer: { exportDocument, copyPath } } })
  })
  afterEach(cleanup)

  it("offers the text actions for Markdown, text, code and HTML only", () =>
  {
    expect(FileViewerGetDocument.textual({ kind: "markdown", flavor: "mdext" })).toBe(true)
    expect(FileViewerGetDocument.textual({ kind: "code", language: "ts" })).toBe(true)
    expect(FileViewerGetDocument.textual({ kind: "text" })).toBe(true)
    expect(FileViewerGetDocument.textual({ kind: "image", mimeType: "image/png", animated: false })).toBe(false)
    expect(FileViewerGetDocument.textual({ kind: "html" })).toBe(true)
    expect(FileViewerGetDocument.textual({ kind: "svg", mimeType: "image/svg+xml" })).toBe(false)
  })

  it("copies Markdown formatted, with its source as the text", async () =>
  {
    render(<FileViewerGetDocumentControl document={markdown} text={text("# Title")} />)
    choose("Copy rich (with formatting)")
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("Copied"))
    expect(writeRich).toHaveBeenCalledWith("# Title", expect.stringContaining("<h1>Title</h1>"))
  })

  it("copies the text alone", async () =>
  {
    render(<FileViewerGetDocumentControl document={markdown} text={text("# Title")} />)
    choose("Copy as text")
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("# Title"))
    expect(writeRich).not.toHaveBeenCalled()
  })

  it("generates a PDF from a whole page and shows the copied path", async () =>
  {
    render(<FileViewerGetDocumentControl document={markdown} text={text("# Title")} />)
    choose("Generate PDF beside the file")
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("Saved, path copied: C:/work/notes.pdf"))
    const [documentId, format, page] = exportDocument.mock.calls[0] as [string, string, string]
    expect([documentId, format]).toEqual(["doc-1", "pdf"])
    expect(page).toMatch(/^<!doctype html>/)
    expect(page).toContain("<title>notes.md</title>")
    expect(page).toContain("<h1>Title</h1>")
  })

  it("shows why generating failed", async () =>
  {
    exportDocument.mockResolvedValue({ ok: true, value: { ok: false, detail: "access denied" } })
    render(<FileViewerGetDocumentControl document={markdown} text={text("# Title")} />)
    choose("Generate HTML beside the file")
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("Generating failed: access denied"))
    expect(exportDocument.mock.calls[0][1]).toBe("html")
  })

  it("copies the path of any document, and offers only that for an image", async () =>
  {
    render(<FileViewerGetDocumentControl document={document({ kind: "image", mimeType: "image/png", animated: false })} text={null} />)
    fireEvent.click(screen.getByRole("button", { name: "Get document ▾" }))
    expect(screen.getAllByRole("menuitem").map(item => item.textContent)).toEqual(["Copy path"])
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy path" }))
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("Path copied"))
    expect(copyPath).toHaveBeenCalledWith("doc-1")
  })

  it("gives an HTML file the Markdown menu, with its own path in place of generating HTML", async () =>
  {
    render(<FileViewerGetDocumentControl document={document({ kind: "html" })} text={text("<p>Hi</p>")} />)
    fireEvent.click(screen.getByRole("button", { name: "Get document ▾" }))
    expect(screen.getAllByRole("menuitem").map(item => item.textContent)).toEqual(["Copy rich (with formatting)", "Copy as text",
      "Copy path", "Generate PDF beside the file", "Copy HTML path (the file is HTML)"])
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy HTML path (the file is HTML)" }))
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("Path copied"))
    expect(exportDocument).not.toHaveBeenCalled()
  })

  it("copies an HTML file as the text its page shows, one line per block", async () =>
  {
    const source = "<html><head><style>p{color:red}</style><title>T</title></head><body><h1>Report</h1><p>First   <b>bold</b><br>next</p>"
      + "<ul><li>one</li><li>two</li></ul><table><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2</td></tr></table>"
      + "<pre>  keep\n    indent</pre><script>alert(1)</script></body></html>"
    render(<FileViewerGetDocumentControl document={document({ kind: "html" })} text={text(source)} />)
    choose("Copy as text")
    await waitFor(() => expect(writeText).toHaveBeenCalled())
    expect(writeText.mock.calls[0][0]).toBe("Report\nFirst bold\nnext\n- one\n- two\nA\tB\n1\t2\n  keep\n    indent")
  })

  it("prints an HTML file as its own page, without scripts and with pictures beside it as their alt text", async () =>
  {
    const source = "<html><head><style>h1{color:red}</style></head><body><h1 onclick=\"x()\">Report</h1>"
      + "<img src=\"chart.png\" alt=\"Chart\"><img src=\"data:image/png;base64,AA==\"><script>alert(1)</script></body></html>"
    render(<FileViewerGetDocumentControl document={document({ kind: "html" })} text={text(source)} />)
    choose("Generate PDF beside the file")
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("Saved, path copied: C:/work/notes.pdf"))
    const [, format, page] = exportDocument.mock.calls[0] as [string, string, string]
    expect(format).toBe("pdf")
    expect(page).toMatch(/^<!doctype html>/)
    expect(page).toContain("h1{color:red}")
    expect(page).toContain("[Chart]")
    expect(page).toContain("data:image/png;base64,AA==")
    expect(page).not.toContain("chart.png")
    expect(page).not.toContain("<script")
    expect(page).not.toContain("onclick")
  })

  it("keeps the text actions disabled until the text is loaded", () =>
  {
    render(<FileViewerGetDocumentControl document={document({ kind: "text" })} text={null} />)
    fireEvent.click(screen.getByRole("button", { name: "Get document ▾" }))
    expect(screen.getByRole("menuitem", { name: "Copy as text" })).toBeDisabled()
    expect(screen.getByRole("menuitem", { name: "Copy path" })).toBeEnabled()
  })
})
