import { describe, expect, it, vi } from "vitest"
import type { SessionDirectoryPorts } from "../../shared/sessionWorkspace"
import type { FileViewerDirectoryEntry, FileViewerDocumentKind } from "../../../lib-orchestrator/fileViewer/fileViewerApi.types"
import { FileImageSource } from "./fileImageSource"

const entry: FileViewerDirectoryEntry = { entryId: "entry", name: "photo.png", path: "remote/photo.png",
  nodeKind: "file", targetKind: "file", size: 10, modifiedAt: 1, openable: true, detail: null }

function ports(kind: FileViewerDocumentKind)
{
  return {
    openEntry: vi.fn(() => Promise.resolve({ ok: true, value: { ok: true, value: { documentId: "document", kind } } })),
    mediaResource: vi.fn(() => Promise.resolve({ ok: true, value: { ok: true, value: { resourceId: "grant" } } })),
    text: vi.fn(() => Promise.resolve({ ok: true, value: { ok: true, kind: "text", text: "<svg xmlns=\"http://www.w3.org/2000/svg\"/>" } })),
    release: vi.fn(() => Promise.resolve({ ok: true, value: undefined })),
  }
}

describe("fullscreen file sources", () =>
{
  it.each(["png", "JPG", "jpeg", "gif", "webp", "bmp", "ico", "avif", "svg"])("offers the image action for .%s", (extension) =>
  {
    expect(FileImageSource.supports({ ...entry, name: `a.${extension}` })).toBe(true)
  })
  it("does not offer image viewing for folders, unavailable files or unrelated extensions", () =>
  {
    expect(FileImageSource.supports({ ...entry, targetKind: "directory" })).toBe(false)
    expect(FileImageSource.supports({ ...entry, openable: false })).toBe(false)
    for (const name of ["a.png.txt", "a.md", "a.mp4", "a.tiff", "png"])
      expect(FileImageSource.supports({ ...entry, name })).toBe(false)
  })
  it("uses the provided local or remote grants and retains them until the popup closes", async () =>
  {
    const api = ports({ kind: "image", mimeType: "image/png", animated: false })
    const resource = await FileImageSource.directory(api as unknown as SessionDirectoryPorts, "directory", entry).load()
    expect(api.openEntry).toHaveBeenCalledExactlyOnceWith("directory", "entry")
    expect(api.mediaResource).toHaveBeenCalledExactlyOnceWith("document")
    expect(resource.url).toBe("jamat-v3-file://resource/grant")
    expect(api.release).not.toHaveBeenCalled()
    resource.release!()
    expect(api.release).toHaveBeenCalledExactlyOnceWith("document")
  })
  it("renders SVG as image data without inserting its document into the application", async () =>
  {
    const api = ports({ kind: "svg", mimeType: "image/svg+xml" })
    const resource = await FileImageSource.directory(api as unknown as SessionDirectoryPorts, "directory", entry).load()
    expect(resource.url).toBe("data:image/svg+xml;charset=utf-8,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%2F%3E")
    expect(api.mediaResource).not.toHaveBeenCalled()
    resource.release!()
    expect(api.release).toHaveBeenCalledOnce()
  })
  it("checks the actual file kind after an extension-based menu hint", async () =>
  {
    const api = ports({ kind: "text" })
    await expect(FileImageSource.directory(api as unknown as SessionDirectoryPorts, "directory", entry).load()).rejects.toThrow("not a supported image")
    expect(api.release).toHaveBeenCalledOnce()
  })
  it("releases the document when resource loading fails", async () =>
  {
    const api = ports({ kind: "image", mimeType: "image/png", animated: false })
    api.mediaResource.mockRejectedValueOnce(new Error("Remote disconnected"))
    await expect(FileImageSource.directory(api as unknown as SessionDirectoryPorts, "directory", entry).load()).rejects.toThrow("Remote disconnected")
    expect(api.release).toHaveBeenCalledOnce()
  })
  it("carries the page's colours and background into the image of an inline SVG", async () =>
  {
    const root = document.createElement("div")
    root.innerHTML = `<style>.page { color: rgb(230, 230, 230); background-color: rgb(10, 12, 16) } .tint { background-color: rgba(255, 0, 0, 0.1) }
      .page .t-primary { fill: rgb(1, 2, 3) }</style>
      <div class="page"><div class="tint"><svg viewBox="0 0 40 20" fill="currentColor"><text class="t-primary">A</text><rect opacity="0.5"/></svg></div></div>`
    document.body.append(root)
    try
    {
      const original = root.querySelector("svg")!
      Object.defineProperty(original, "viewBox", { value: { baseVal: { width: 40, height: 20 } } })
      const before = original.outerHTML
      const resource = await FileImageSource.element(root.querySelector("rect"), root, "plan.md")!.load()
      const image = new DOMParser().parseFromString(decodeURIComponent(resource.url.slice(resource.url.indexOf(",") + 1)), "image/svg+xml")
      const svg = image.documentElement as unknown as SVGSVGElement
      expect(svg.getAttribute("width")).toBe("40")
      expect(svg.style.color).toBe("rgb(230, 230, 230)")
      expect(svg.style.backgroundColor).toBe("rgb(10, 12, 16)")
      expect(svg.querySelector("rect")!.style.color).toBe("rgb(230, 230, 230)")
      expect(svg.querySelector("text")!.style.getPropertyValue("fill")).toBe("rgb(1, 2, 3)")
      expect(original.outerHTML).toBe(before)
    }
    finally { root.remove() }
  })
})
