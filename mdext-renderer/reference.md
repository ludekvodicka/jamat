# mdext-renderer - reference

Companion to [USAGE.md](./USAGE.md). Details for authoring `.md` / `.mdext` that the `MdExtRenderer`
widget renders.

## The format is plain Markdown

There is no new syntax to learn for the prose layer — it is GitHub-Flavored Markdown. The
"extensions" are:
- **Fenced code languages** drive syntax highlighting (standard Markdown, just tag them).
- **YAML frontmatter** is lifted into a metadata strip instead of being rendered as body text.
- **Diagram fences** (`mermaid` / `dot` / `vega-lite` / `archify`) route to an engine → inline SVG.
- **Typed-block directives** (`:::callout`, `::status`, `:::details`, `:::diagram`) add structured boxes.

`.mdext` vs `.md`: identical rendering. `.mdext` only advertises "this file leans on the rich view."
Both degrade to readable source in a plain viewer (graceful degradation is a hard requirement).

## Syntax highlighting (Shiki, JS engine)

Highlighted languages (current bundle): `typescript`, `tsx`, `javascript`, `jsx`, `json`, `jsonc`,
`bash`, `python`, `go`, `rust`, `java`, `c`, `cpp`, `csharp`, `sql`, `yaml`, `toml`, `html`, `css`,
`markdown`, `diff`, `dockerfile`. An unknown/missing language falls back to a plain block (no error).
Highlighting is **dual-theme** (light/dark) — the colors follow the host theme via CSS variables.

The **Copy** button copies the exact code, stripped of control / bidi / zero-width characters and
trailing newlines (so a hidden command can't ride a paste into a terminal).

> Token-boundary caveat: in-file search inside a highlighted block matches within a single token; a
> query that spans two highlighted tokens may not match. Searching the raw view always works.

## Frontmatter

Leading `---` … `---` YAML parsed to a plain object → a collapsible `metadata (N)` strip. Arrays /
nested maps are flattened for display. Malformed YAML, or a non-object (e.g. a list), is left as-is
(the document is rendered untouched — a leading `---` that is really a thematic break still works).

## Theming

MUI-free; themed entirely through CSS variables (`--mdext-fg`, `--mdext-code-bg`, ...). AppJamatV3
sets them on the FileViewer scope. Diagrams recolor when the application theme changes.

## Diagram engines — overview

Engines live in `renderer/renderers/mdExtDiagramEngine.ts`; each fence language routes to one
engine, each returns an SVG string that is sanitized before injection. Adding an offline engine is one
registry entry. All are lazy-loaded (the engine's code only loads when a diagram of that kind appears).

- ` ```svg ` — **hand-authored SVG**: the model draws the visual directly; the source is validated as an
  `<svg>` then passed through `sanitizeSvg` and injected (same safety class as engine output). See
  [svg-style.md](./svg-style.md).
- ` ```mermaid ` — Mermaid, rendered client-side for existing documents. Do not author new
  Mermaid fences ([USAGE.md](./USAGE.md)).
- ` ```dot ` / ` ```gv ` / ` ```graphviz ` — Graphviz DOT via viz-js → SVG. Text, line colours and
  the transparent background follow the theme. A node or cluster label in that default text colour
  on a `fillcolor` it cannot be read on changes to dark or white text. A `fontcolor` you set stays.
- ` ```vega-lite ` (alias ` ```vegalite `) — Vega-Lite JSON spec → headless SVG.
- ` ```archify ` — vendored deterministic spec→SVG renderer, five `diagram_type`s (see below).

100% offline; every engine-produced SVG is sanitized before injection; a render error (or a ` ```svg `
fence whose content isn't an `<svg>`) falls back to a readable "show source" view; oversized inputs
(over 100 000 characters of source, 256 000 for ` ```svg `) show source instead of hanging.

### When to use which engine

See the decision table in [USAGE.md](./USAGE.md#diagrams--charts--pick-the-right-engine). In short:
**hand-authored ` ```svg ` is the default for bespoke visuals** (charts, reports, illustrations — you
draw it, full control). Reach for a typed engine when you want determinism, cheap tokens on big data,
or auto-theming: **Archify** for the architecture-family (architecture / workflow / sequence /
dataflow / lifecycle), **Vega-Lite** for data-heavy/repeatable charts, hand-SVG for flows,
**Graphviz** for custom graph layout. The roster is extensible.

### Vega-Lite (data charts)

A ` ```vega-lite ` fence holds a [Vega-Lite](https://vega.github.io/vega-lite/) JSON spec → headless
SVG (bar / line / scatter / area / heatmap …). For real data-driven charts; flows and structure
are hand-SVG or Archify. **Data must be inline** (`"data": { "values": [...] }`): remote/`file:` `data.url`s
and image marks are blocked by a rejecting loader (offline + no-exfil), so a spec that fetches a URL
renders an error rather than reaching the network. The chart recolors for light/dark; the spec's own
`config` overrides the theme defaults. Vega runs through `vega-interpreter` (`ast: true`), because the
window CSP has no `'unsafe-eval'`. The interpreter reads `datetime(ms)` as a year, so a millisecond number
in a temporal `scale.domain` or `datum` draws a wrong axis; an ISO string or a DateTime object works.

## Archify — the five diagram types

A ` ```archify ` fence holds a JSON object. **Common fields (every type):**

| Field | Meaning |
|---|---|
| `schema_version` | `1` |
| `diagram_type` | one of `architecture` / `workflow` / `sequence` / `dataflow` / `lifecycle` (selects the renderer) |
| `meta` | `{ title, subtitle?, viewBox?: [w, h] }` — `viewBox` sets the SVG canvas; omit to let the type default it |

**Semantic node `type`** (colors a box consistently via CSS): `external`, `frontend`, `backend`,
`database`, `cloud`, `security`, `messagebus`. **Connection `variant`**: `default`, `emphasis`,
`security`, `dashed` (sequence also has `return` for replies).

**Layout is explicit and validated.** Renderers place nodes where you put them and `throw`
(→ leaf shows error + source) on structural errors, overlapping boxes, negative coordinates, or
labels that still overflow after wrapping. To avoid fragile one-shot failures, the local renderers
wrap long multi-word or CamelCase box `label`s across lines (with one compact font-size step if
needed), auto-resolve colliding edge labels along the edge's segments when `labelAt` is not pinned,
auto-widen `sequence` participants and shift/grow timelines for long class names and `y` ranges,
and grow the right/bottom `viewBox` edge so content and the legend are never clipped. Prefer a
short `label` with `sublabel`/`tag`, and validate every file with diagrams using
`node "<checkout>/mdext-renderer/validate.mjs" <file>` before opening it. Routing hints
(`fromSide`/`toSide`, `route`, `via`, `labelAt`/`labelDx`/`labelDy`/`labelSegment`) let you steer
edges and place labels precisely.

> **Connection labels overlap nodes if they're too long.** A label's box is sized from its text
> length (≈ `4.8 px × chars`) and centered on the edge midpoint — a long label next to a large node
> spills over it and fails validation (`Label "…" overlaps component "…"`). **Keep connection labels
> short (≈ ≤ 12 chars)**; move the extra detail into surrounding prose. When a short label still
> collides, nudge it off the node with `labelDy` (down/up) or `labelDx` (along the edge), or pin it in
> clear space with `labelAt: [x, y]`. A layout error falls back to the readable source in the viewer.

### `architecture` — components, boundaries, connections

| Field | Shape |
|---|---|
| `components[]` | `{ id, type, label, sublabel?, pos: [x, y], size: [w, h], tag? }` |
| `boundaries[]` | `{ kind: "region" \| "security-group", label, wraps: [id, …] }` — a labeled box drawn around the wrapped components |
| `connections[]` | `{ from, to, label?, variant?, fromSide?, toSide?, labelDx?, labelDy? }` — `from`/`to` are component `id`s |

`fromSide`/`toSide` ∈ `top` / `bottom` / `left` / `right` (or `auto`). `tag` is a small corner badge.

### `workflow` — swimlanes, anchored nodes, orthogonal edges

| Field | Shape |
|---|---|
| `lanes[]` | `{ id, label }` — horizontal bands, top-to-bottom in array order |
| `nodes[]` | `{ id, lane, col, type, label, sublabel?, tag? }` — `lane` = a lane `id`; `col` = integer column (0-based) for horizontal position |
| `edges[]` | `{ from, to, label?, variant?, fromSide?, toSide?, route?, labelSegment?, labelDx?, labelDy?, labelAt? }` |

`route` hints the edge path: `drop` (vertical between lanes), `outside-right`, `bottom-channel`,
`return-left`, etc. `labelSegment` chooses which segment of a multi-bend edge carries the label;
`labelAt: [x, y]` pins it absolutely.

### `sequence` — participants, lifelines, messages, activations

| Field | Shape |
|---|---|
| `participants[]` | `{ id, type, label, sublabel? }` — columns left-to-right in array order |
| `messages[]` | `{ from, to, y, label, variant? }` — `y` is the vertical pixel position of the arrow; `variant: "return"` draws a dashed reply |
| `activations[]` | `{ participant, from, to, type }` — an activation bar on a lifeline from `y=from` to `y=to` |
| `segments[]` | `{ from, to, label }` — an optional labeled time band spanning `y=from`..`to` |

Order messages by ascending `y`; size the canvas with `meta.viewBox` so the lowest `y` fits.

### `dataflow` — staged pipeline with classification

| Field | Shape |
|---|---|
| `stages[]` | `{ label }` — vertical columns left-to-right (stage index = array position) |
| `nodes[]` | `{ id, type, label, sublabel?, stage, row, tag? }` — `stage` = stage index; `row` = vertical slot within the stage |
| `flows[]` | `{ from, to, label?, classification?, variant?, fromSide?, toSide?, route?, via?, labelAt? }` |

`classification` is a free-text data tag shown on the flow (e.g. `PII touch`, `non-PII`, `encrypted`).
`via: [[x, y], …]` gives explicit waypoints for an orthogonal route.

### `lifecycle` — state machine in bands

| Field | Shape |
|---|---|
| `lanes[]` | `{ id, label }` — bands: typically a main phase lane plus interruption / recovery / terminal lanes |
| `states[]` | `{ id, type, label, sublabel?, lane, col, step?, tag?, yOffset? }` |
| `transitions[]` | `{ from, to, variant?, fromSide?, toSide?, route?, via? }` |

State `type` drives the visual: `start`, `active`, `decision`, `waiting`, `success`, `failure`,
`neutral`, `external`. `step` is a small ordinal badge (e.g. `"01"`); `yOffset` nudges a state
vertically within its lane to avoid a collision.

Full worked specs for all five live in
[examples/archify-showcase.mdext](./examples/archify-showcase.mdext).

## Hand-authored static SVG (the ` ```svg ` fence)

For bespoke visuals the typed engines don't cover (charts, status reports, concept explainers, header
illustrations), author SVG directly in a ` ```svg ` fence — it is validated as an `<svg>`, run through
`sanitizeSvg`, and injected inline (same safety class as engine output; P1-002 stays closed). The
distilled **effective static-SVG style** guide [svg-style.md](./svg-style.md) has the tokens,
principles, **chart recipes** (bars / line+area / donut, scale mapping), and the `sanitizeSvg`-safe
element set. This is the **default for bespoke visuals**; use a typed engine for data-heavy,
deterministic, or auto-themed cases.

## Typed blocks

[remark-directive](https://github.com/remarkjs/remark-directive) syntax — still valid Markdown
(degrades to source in a plain viewer).

### Callouts (`:::type` … `:::`)

Types: `note`, `tip`, `warning`, `danger`, `important`. Optional `[Title]` after the type overrides
the default (capitalized type). The body is full Markdown (paragraphs, lists, code, links).

```
:::tip[Optional title]
Body **markdown**.
:::
```

### Status chips (`::status{…}`)

A single leaf directive whose attributes become a row of colored pills, one per `key=value`. Quote
values containing spaces or `%` (`coverage="82%"`). Tone is inferred from the value:

| Tone | Matches (case-insensitive) |
|---|---|
| green (`good`) | pass/passed/passing, ok, done, success, complete(d), active, yes, up, healthy |
| amber (`warn`) | warn/warning, partial, medium, pending, wip, in-progress, degraded, review |
| red (`bad`) | fail/failed/failing, error, danger, high, critical, blocked, down, no, stale |
| neutral | anything else (numbers, percentages, free text) |

```
::status{build=passing tests=passing coverage="82%" risk=high review=pending}
```

### Collapsible (`:::details[Title]` … `:::`)

A native `<details>`/`<summary>`, collapsed by default. Title from `[Title]` (default "Details").
Body is full Markdown. Use for alternatives-considered, raw logs, long optional context.

### Diagram (`:::diagram{src kind}` … `:::`)

An architecture diagram whose drawing is an SVG file beside the document and whose model is a
` ```dot ` fence inside the directive:

````
:::diagram{src="notes.diagrams/03-communication.svg" kind="communication"}
```dot
digraph communication { backend [label="AppBackend", kind=service]; }
```
:::
````

- **`src`** is a relative path to an `.svg` file inside the document's folder tree, conventionally
  `<document-stem>.diagrams/NN-topic.svg`. The file is drawn inline, sanitized like a ` ```svg `
  fence, so `fill="currentColor"` follows the theme. A leading XML declaration, doctype or comment
  is allowed. The file may have at most 256 000 characters.
- **`kind`** is a short name shown above the drawing (`project`, `modules`, `communication`, ...).
- **SVG | Model** above the drawing switches to the DOT model, laid out by Graphviz.
- **Without `src`** the model is the picture and there is no toggle.
- A missing file, a file that is not an `.svg`, an absolute path or a URL shows the note
  `Diagram file <src>: <reason>` and the model.
- Copy rich and the generated HTML/PDF use the SVG file; when it cannot be read, the model.

Plain Markdown viewers show the directive line and the readable DOT block.

### Graceful fallback

An unrecognized directive name (`:::whatever`) renders its content as a plain block — no styling, no
error. Author-supplied attributes/classes on a block are ignored (the widget owns its markup).
mdext has no inline (text) directive: a colon inside a line (`07:09`, `h:mm`, `/pp:work`,
`:name[label]`) renders as its source text.

## Not supported (by design)

- **Raw/embedded HTML** — stripped by default (never executed). Use Markdown or the typed blocks
  instead. (A host *can* opt into a sanitized raw-HTML hatch — see below — but don't author for it:
  it's off in the app's file viewer and always off for remote content.)
- **Scripts and forms** are not supported. Interactive task lists use the optional host capability
  described in [Interactive documents](./USAGE.md#interactive-documents); Markdown cannot run code.
- **Auto-loading external images** - FileViewer resolves only relative resources within its grant.

## Host integration (for app developers)

The maintained renderer and authoring contract live together in `AppJamatV3/mdext-renderer/`.
FileViewer imports the public exports from `renderer/index.ts` and supplies capability-bound image,
link and optional task handlers:

`<MdExtRenderer source={text} resolveImage={resolveImage} resolveText={resolveText} onLink={onLink} interaction? className? />`.
`resolveText(reference)` answers `{ ok: true, text }` or `{ ok: false, detail }`; FileViewer serves only
the text of a relative `.svg` inside the document grant.

`MdExtInteraction` carries `enabled`, `toggleTask(line, checked)` and optional `askAbout(line)`.
The renderer uses it only when frontmatter contains `jamat: interactive`; without the capability,
task lists stay read-only. Lines are absolute source lines, including frontmatter. FileViewer owns
the file write, checklist strip, selection Ask and prompt insertion. MdExt owns no filesystem or
terminal access. See the [runtime boundary](../docs/architecture/mdext-renderer.md#runtime-boundary).

Thin discovery adapters under `AppJamatV3/skills/claude` and `AppJamatV3/skills/codex` point to this
directory. `app-client-ui/app/skills/skillLinkInstaller.ts` owns both profile links. Update this
guidance in the same change whenever the renderer's authorable format changes.
