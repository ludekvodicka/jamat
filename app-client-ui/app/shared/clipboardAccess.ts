import { fileURLToPath } from "node:url"

import { clipboard, ClipboardItem, nativeImage, type NativeImage } from "electron"

export type ClipboardImageRead =
  | { kind: "none" }
  | { kind: "image"; bytes: Uint8Array }
  | { kind: "too-large" }

/**
 * The clipboard, written so that it actually lands.
 *
 * The Windows clipboard is one shared OS resource, and while another process holds it open - a
 * clipboard-history tool, `rdpclip` under Remote Desktop - a write does not land: Chromium neither
 * retries nor reliably reports it. So the write is read back and repeated until it sticks, and a
 * rejected write counts as one that did not stick. V1 measured that; here it is written once rather
 * than in each of the two services that copy something.
 *
 * It is the main process's clipboard on purpose. `navigator.clipboard` is gated on a secure origin
 * and on focus, so in the packaged `file://` renderer it rejects without a sound - working in
 * development and no-opping in a release, which is the worse of the two failures.
 */
export class ClipboardAccess
{
  private static readonly attemptsConst = 8
  private static readonly backoffMillisecondsConst = 25
  private static readonly jpegQualityConst = 85
  private static readonly shrinkAttemptsConst = 4

  static readText(): Promise<string>
  {
    return clipboard.readText()
  }

  /**
   * The file Explorer's Ctrl+C put on the clipboard, or null. Electron reads the Windows `CF_HDROP`
   * list as `text/uri-list`, one `file://` URI per line; of several copied files the first is taken.
   */
  static async readFileDrop(): Promise<string | null>
  {
    const list = await ClipboardAccess.readBlob("text/uri-list")
    const first = list === null ? undefined : (await list.text()).split(/\r?\n/).find((line) => line.startsWith("file:"))
    return first === undefined ? null : fileURLToPath(first)
  }

  /**
   * The clipboard's image in at most `bytesMax` bytes: PNG where it fits, otherwise a JPEG made
   * smaller until it does. A screenshot is mostly flat colour and stays PNG; a photo or a 4K screen
   * would not cross the peer wire as one.
   */
  static async readImage(bytesMax: number): Promise<ClipboardImageRead>
  {
    const image = await ClipboardAccess.readPng()
    if (image === null || image.isEmpty()) return { kind: "none" }
    const png = image.toPNG()
    if (png.length <= bytesMax) return { kind: "image", bytes: png }
    let current: NativeImage = image
    for (let attempt = 0; attempt < ClipboardAccess.shrinkAttemptsConst; attempt++)
    {
      const jpeg = current.toJPEG(ClipboardAccess.jpegQualityConst)
      if (jpeg.length <= bytesMax) return { kind: "image", bytes: jpeg }
      const scale = Math.sqrt(bytesMax / jpeg.length) * 0.9
      current = current.resize({ width: Math.max(1, Math.floor(current.getSize().width * scale)), quality: "better" })
    }
    return { kind: "too-large" }
  }

  /** false = another process held the clipboard for the whole window and the text is not there. */
  static writeText(text: string): Promise<boolean>
  {
    return ClipboardAccess.writeUntilLanded(
      () => clipboard.writeText(text),
      async () => await clipboard.readText() === text,
    )
  }

  /** false = the PNG does not decode, or another process held the clipboard for the whole window. */
  static async writeImage(png: NativeImage): Promise<boolean>
  {
    if (png.isEmpty()) return false
    const size = png.getSize()
    const item = new ClipboardItem({ "image/png": new Blob([new Uint8Array(png.toPNG())], { type: "image/png" }) })
    return ClipboardAccess.writeUntilLanded(
      () => clipboard.write([item]),
      async () =>
      {
        const written = (await ClipboardAccess.readPng())?.getSize()
        return written?.width === size.width && written.height === size.height
      },
    )
  }

  /** Text and HTML as one clipboard entry, checked by its text the way `writeText` checks. */
  static writeRich(text: string, html: string): Promise<boolean>
  {
    return ClipboardAccess.writeUntilLanded(
      () => clipboard.write([new ClipboardItem({ "text/plain": text, "text/html": html })]),
      async () => await clipboard.readText() === text,
    )
  }

  private static async writeUntilLanded(write: () => Promise<void>, landed: () => Promise<boolean>): Promise<boolean>
  {
    for (let attempt = 0; attempt < ClipboardAccess.attemptsConst; attempt++)
    {
      if (await write().then(landed, () => false)) return true
      await new Promise((resolve) => setTimeout(resolve, ClipboardAccess.backoffMillisecondsConst))
    }
    return false
  }

  private static async readPng(): Promise<NativeImage | null>
  {
    const blob = await ClipboardAccess.readBlob("image/png")
    return blob === null ? null : nativeImage.createFromBuffer(Buffer.from(await blob.arrayBuffer()))
  }

  private static async readBlob(type: string): Promise<Blob | null>
  {
    for (const item of await clipboard.read())
    {
      if (!item.types.includes(type)) continue
      const payload = await item.getType(type)
      if (payload instanceof Blob) return payload
    }
    return null
  }
}
