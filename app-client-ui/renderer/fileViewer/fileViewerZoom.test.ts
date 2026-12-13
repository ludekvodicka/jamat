import { describe, expect, it } from "vitest"

import { FileViewerZoom } from "./fileViewerZoom"

describe("app-client-ui/renderer/fileViewer/fileViewerZoom", () =>
{
  it("walks the ladder and stops at both ends", () =>
  {
    expect(FileViewerZoom.larger(100)).toBe(110)
    expect(FileViewerZoom.smaller(100)).toBe(90)
    expect(FileViewerZoom.larger(300)).toBe(300)
    expect(FileViewerZoom.smaller(50)).toBe(50)
    expect(FileViewerZoom.isLargest(300)).toBe(true)
    expect(FileViewerZoom.isSmallest(50)).toBe(true)
    expect(FileViewerZoom.isLargest(100)).toBe(false)
  })

  it("snaps a value between two rungs instead of dropping it to the default", () =>
  {
    // A layout may be edited by hand, and someone who wrote 130 asked for a bigger document, not
    // for the size they already had.
    expect(FileViewerZoom.read(130)).toBe(125)
    expect(FileViewerZoom.read(1000)).toBe(300)
    expect(FileViewerZoom.larger(130)).toBe(150)
    expect(FileViewerZoom.smaller(130)).toBe(110)
  })

  it("reads anything that is not a number as the configured size", () =>
  {
    expect(FileViewerZoom.read(undefined)).toBe(100)
    expect(FileViewerZoom.read("150")).toBe(100)
    expect(FileViewerZoom.read(Number.NaN)).toBe(100)
    expect(FileViewerZoom.scaleOf(100)).toBe("1")
    expect(FileViewerZoom.scaleOf(150)).toBe("1.5")
  })
})
