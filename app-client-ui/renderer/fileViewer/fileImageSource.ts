import type { SessionDirectoryPorts } from "../../shared/sessionWorkspace"
import type { FileViewerDirectoryEntry } from "../../../lib-orchestrator/fileViewer/fileViewerApi.types"
import { FileViewerProtocolUrl } from "../../shared/fileViewerProtocol"
import type { ImageViewerSource } from "./imageViewer"

export class FileImageSource
{
  /** What an SVG's look can take from the page around it: inherited values and the renderer's class rules. */
  private static readonly pageStylesConst = [
    "color", "fill", "fill-opacity", "stroke", "stroke-opacity", "stroke-width", "stroke-dasharray",
    "stroke-linecap", "stroke-linejoin", "opacity", "stop-color", "stop-opacity", "flood-color",
    "font-family", "font-size", "font-style", "font-weight", "letter-spacing", "text-anchor",
    "dominant-baseline", "visibility",
  ]

  static supports(entry: FileViewerDirectoryEntry): boolean
  {
    return entry.openable && entry.targetKind === "file" && /\.(png|jpe?g|gif|webp|bmp|ico|avif|svg)$/i.test(entry.name)
  }

  static element(target: EventTarget | null, root: HTMLElement, name: string): ImageViewerSource | null
  {
    const element = target instanceof Element ? target.closest("img, svg") : null
    if (!element || !root.contains(element)) return null
    if (element instanceof HTMLImageElement)
    {
      const url = element.currentSrc || element.src
      return url ? { name: element.alt || name, load: () => Promise.resolve({ url }) } : null
    }
    if (element instanceof SVGSVGElement)
    {
      const svg = FileImageSource.standalone(element)
      const box = element.viewBox.baseVal
      if (box.width > 0 && box.height > 0)
      {
        svg.setAttribute("width", String(box.width))
        svg.setAttribute("height", String(box.height))
      }
      const url = FileImageSource.svg(new XMLSerializer().serializeToString(svg))
      return { name: element.getAttribute("aria-label") || name, load: () => Promise.resolve({ url }) }
    }
    return null
  }

  static directory(ports: SessionDirectoryPorts, directoryId: string, entry: FileViewerDirectoryEntry): ImageViewerSource
  {
    return { name: entry.name, load: async () =>
    {
      const opened = await ports.openEntry(directoryId, entry.entryId)
      if (!opened.ok) throw new Error(opened.error)
      if (!opened.value.ok) throw new Error(opened.value.detail)
      const document = opened.value.value
      const release = (): void => { void ports.release(document.documentId) }
      try
      {
        let url: string
        if (document.kind.kind === "image")
        {
          const answer = await ports.mediaResource(document.documentId)
          if (!answer.ok) throw new Error(answer.error)
          if (!answer.value.ok) throw new Error(answer.value.detail)
          url = FileViewerProtocolUrl.resource(answer.value.value.resourceId)
        }
        else if (document.kind.kind === "svg")
        {
          const answer = await ports.text(document.documentId)
          if (!answer.ok) throw new Error(answer.error)
          if (!answer.value.ok || answer.value.kind !== "text") throw new Error(answer.value.detail)
          url = FileImageSource.svg(answer.value.text)
        }
        else throw new Error("This file is not a supported image.")
        return { url, release }
      }
      catch (error) { release(); throw error }
    } }
  }

  /**
   * A copy that looks the same outside the page. An image document inherits nothing and sees no page
   * stylesheet, so `currentColor` and the theme classes would fall back to black. The page's background
   * goes with it, so a copied PNG of light ink stays readable on white paper.
   */
  private static standalone(element: SVGSVGElement): SVGSVGElement
  {
    const svg = element.cloneNode(true) as SVGSVGElement
    const copies = [svg, ...svg.querySelectorAll("*")]
    for (const [index, original] of [element, ...element.querySelectorAll("*")].entries())
    {
      const copy = copies[index]
      if (!(copy instanceof SVGElement)) continue
      const styles = getComputedStyle(original)
      for (const name of FileImageSource.pageStylesConst)
      {
        const value = styles.getPropertyValue(name)
        if (value) copy.style.setProperty(name, value)
      }
    }
    const background = FileImageSource.background(element)
    if (background !== null) svg.style.setProperty("background-color", background)
    return svg
  }

  /** The nearest solid colour behind the element; a translucent tint alone is not a background. */
  private static background(element: Element): string | null
  {
    for (let current: Element | null = element; current; current = current.parentElement)
    {
      const color = getComputedStyle(current).backgroundColor
      if (color && color !== "transparent" && !color.startsWith("rgba(") && !color.includes("/")) return color
    }
    return null
  }

  private static svg(source: string): string
  {
    // An image document cannot run SVG scripts or load external resources; never insert this as HTML.
    return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(source)}`
  }
}
