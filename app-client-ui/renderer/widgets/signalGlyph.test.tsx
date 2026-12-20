import { cleanup, render } from "@testing-library/react"
import { afterEach, describe, expect, it } from "vitest"

import { SignalGlyph } from "./signalGlyph"

describe("app-client-ui/renderer/widgets/signalGlyph", () =>
{
  afterEach(cleanup)

  it("draws the linked square in idle's 6 px box, with the link as a drawing beside it", () =>
  {
    const view = render(<SignalGlyph glyph="⧉" />)
    const box = view.container.querySelector(".jamat-signal-linked")

    expect(box).not.toBeNull()
    expect(box?.querySelector("svg")?.getAttribute("viewBox")).toBe("0 0 11 6")
    expect(view.container.querySelector(".jamat-signal-square")).toBeNull()
    expect(box?.getAttribute("data-filled")).toBe("false")
    expect(box?.querySelector("rect")?.getAttribute("fill")).toBe("none")
  })

  it("fills the linked square while unread and keeps the link", () =>
  {
    const view = render(<SignalGlyph glyph="▣" />)
    const box = view.container.querySelector(".jamat-signal-linked")

    expect(box?.getAttribute("data-filled")).toBe("true")
    expect(box?.querySelector("rect")?.getAttribute("fill")).toBe("currentColor")
    expect(box?.querySelector("path")).not.toBeNull()
    expect(view.container.querySelector(".jamat-signal-square")).toBeNull()
  })
})
