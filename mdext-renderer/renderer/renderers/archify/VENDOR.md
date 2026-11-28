# archify, vendored

Upstream: <https://github.com/tt-a1i/archify>, MIT (`LICENSE` beside this file).

**No upstream revision was recorded when this was imported**, which is the gap this file closes going
forward: nobody could tell what a rebase would land on. The import predates 2026-08-24 and the
V3 history does not name a commit, so the honest answer for what is here today is "an unknown
revision of `renderers/`". The next refresh records the commit it took, in the table below.

| Refreshed | Upstream commit | Taken |
|---|---|---|
| (unknown, before 2026-08-24) | not recorded | `renderers/{architecture,workflow,sequence,dataflow,lifecycle}` + a subset of `renderers/shared/utils.mjs` |

## What was changed on the way in

- **Ported to browser TypeScript.** Each renderer is a pure function taking the parsed diagram
  object and returning the `<svg>` string. Upstream's `fs`, HTML template, theme-toggle script,
  export menu and info cards are dropped.
- **Styling is ours.** Upstream ships `archify.css`; here the classes are styled from
  `renderer/mdExtRenderer.css`, which is what the comments in these files point at.
- **The layout maths, the validation, the routing and the SVG markup are archify's, unchanged**,
  with four local patches:
  - `geometry.ts` (`labelPoint`, `resolveLabelPoint`): for a two-point vertical segment with no
    authored `labelDy`, the label is centered at `(start[1] + end[1]) / 2 + 3` instead of
    `start[1] - 10`, which otherwise placed labels inside the source box on downward edges
    (upstream `tt-a1i/archify#544` / `#545` patched only workflow v2 and left shared
    `geometry.mjs` unchanged). Authored `labelDy` keeps the `start[1] - 10` anchor so existing
    specs remain valid. When a non-pinned edge label still collides with a box or an earlier edge
    label, `resolveLabelPoint` picks the first clear candidate along the edge's segments.
  - `utils.ts` (`wrapLabel`, `fitBoxLabel`, `renderTextLines`) and all five renderers: box `label`
    text that exceeds one line wraps into balanced `<tspan>` lines (splitting on whitespace,
    `/`, `_`, `-`, and CamelCase) with one compact font-size step-down when needed; single-line
    labels stay unchanged, and labels that still overflow fail validation.
  - `sequence.ts`: widens `participantW`/`colGap` dynamically up to `168px` for longer participant
    labels (keeping `86px`/`108px` when all fit), shifts message/activation/segment `y` down if
    any message starts above `lifelineTop + 18`, and relaxes the same-span message gap floor from
    `28px` to `20px`.
  - All five renderers: grow right/bottom `viewBox` dimensions when an explicit `meta.viewBox` is
    too tight for finite components, lanes, stages, participants, timelines, or the legend, while
    still rejecting negative coordinates, overlapping boxes, and structural errors.

## What was deliberately NOT changed

- **`svgRootAttrs` is byte-identical in all five renderers** and `utils.ts` exists for exactly that
  kind of sharing. It stays duplicated: folding it in would be a local edit to five files that a
  rebase then has to unpick, and it is six lines each. The place to fix it is upstream.
- **The layout validators compare every pair of items**, which is quadratic, and an item with no
  `pos` has NaN coordinates where the overlap test answers true. Rather than edit five validators,
  the two ceilings that make that bounded live in `MdExtDiagramEngine.archify`:
  `FileViewerLimits.diagramItemsMax` refuses a spec before any validator runs, and
  `diagramProblemCharacters` shortens the complaint before it becomes DOM text.

## Refresh trigger

Refresh when upstream fixes a layout bug this tree hits, or when a new `diagram_type` is wanted.
A refresh re-applies the three changes above and records the commit it took in the table.
