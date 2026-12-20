import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import { describe, expect, it } from "vitest"

const cssConst = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "sessionsTree.css"), "utf8")

class RowCss
{
  /** The declarations of the one rule whose selector is exactly `selector`. */
  static declarationsOf(selector: string): string
  {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    const match = new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`).exec(cssConst)
    if (match === null) throw new Error(`sessionsTree.css has no rule ${selector}`)
    return match[1]
  }
}

/**
 * jsdom lays nothing out, so the row's shrink order is read off the stylesheet. A waiting row drew
 * "! C WT * Ready for validation | Open actions" without its name: the title took only the space
 * left over, and the marks beside it kept their full width.
 */
describe("app-client-ui/renderer/views/sessionsTree/row layout", () =>
{
  it("keeps the session name at its own width while the marks give way first", () =>
  {
    expect(RowCss.declarationsOf(".jamat-sessions__title")).toMatch(/flex:\s*1 1 auto;/)
    const marks = RowCss.declarationsOf(
      ".jamat-sessions__row > :not(.jamat-sessions__title, .jamat-sessions__glyph, .jamat-sessions__actions, .jamat-sessions__flash)")
    expect(marks).toMatch(/flex-shrink:\s*1000;/)
    expect(marks).toMatch(/min-width:\s*0;/)
    expect(marks).toMatch(/text-overflow:\s*ellipsis;/)
    expect(RowCss.declarationsOf(".jamat-sessions__actions")).toMatch(/flex:\s*none;/)
  })

  it("keeps the actions, ticket, waiting-children and bot chips and the worktree and agent marks whole beside a long name without fixed slots", () =>
  {
    const marks = RowCss.declarationsOf(
      ".jamat-sessions__row > :is(.jamat-sessions__actions-chip, .jamat-sessions__ticket, .jamat-sessions__waiting-children, .jamat-sessions__automation, .jamat-sessions__worktree, .jamat-sessions__agent)")
    expect(marks).toMatch(/flex:\s*none;/)
    expect(marks).toMatch(/overflow:\s*visible;/)
    expect(cssConst).not.toContain(".jamat-sessions__agent-slot")
    expect(cssConst).not.toContain(".jamat-sessions__worktree-slot")
    expect(RowCss.declarationsOf(".jamat-sessions__agent--uncommitted")).toMatch(/color:\s*var\(--color-uncommitted\);/)
  })

  it("gives the row buttons the room of the chips and right-edge marks while they show", () =>
  {
    expect(RowCss.declarationsOf(".jamat-sessions__row:is(:hover, :has(:focus-visible), .jamat-sessions__row--confirming) > "
      + ":is(.jamat-sessions__ticket, .jamat-sessions__waiting-children, .jamat-sessions__automation, .jamat-sessions__actions-chip--waiting, .jamat-sessions__worktree, .jamat-sessions__favorite, .jamat-sessions__agent)"))
      .toMatch(/display:\s*none;/)
  })

  // Measured in Electron 43 / Chromium with this stylesheet: the marks at flex-shrink 1000 still left
  // the title 0.05 px short of "001 - J05 W1", and the ellipsis then replaced "W1" with "...".
  // The inner grid carries the 8em floor while its auto column keeps the full session id whole at
  // every row width and only the name column truncates.
  it("keeps the full session id whole while truncating only the name and preserving the 8em floor", () =>
  {
    const title = RowCss.declarationsOf(".jamat-sessions__title")
    expect(title).toMatch(/display:\s*flex;/)
    expect(title).toMatch(/min-width:\s*min-content;/)
    const inner = RowCss.declarationsOf(".jamat-sessions__title-inner")
    expect(inner).toMatch(/display:\s*grid;/)
    expect(inner).toMatch(/grid-template-columns:\s*auto minmax\(0, 1fr\);/)
    expect(inner).toMatch(/min-width:\s*calc-size\(max-content, min\(size, 8em\)\);/)
    const id = RowCss.declarationsOf(".jamat-sessions__title-id")
    expect(id).toMatch(/white-space:\s*nowrap;/)
    expect(id).not.toMatch(/overflow:\s*hidden;/)
    expect(id).not.toMatch(/text-overflow:\s*ellipsis;/)
    const name = RowCss.declarationsOf(".jamat-sessions__title-name")
    expect(name).toMatch(/min-width:\s*0;/)
    expect(name).toMatch(/overflow:\s*hidden;/)
    expect(name).toMatch(/white-space:\s*pre;/)
    expect(name).toMatch(/text-overflow:\s*ellipsis;/)
    expect(cssConst).not.toContain(".jamat-sessions__title-reference")
    expect(RowCss.declarationsOf(".jamat-sessions__glyph")).toMatch(/flex:\s*none;/)
  })

  it("hides the workflow primary button before the chip in a narrow sidebar (D12)", () =>
  {
    expect(cssConst).toMatch(/@container\s*\(max-width:\s*260px\)[\s\S]*?\.jamat-sessions__workflow-primary\s*\{[^}]*display:\s*none;/)
  })
})
