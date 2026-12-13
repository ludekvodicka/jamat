# mdext-renderer — the format the app's markdown viewer renders

`MdExtRenderer` renders Markdown with optional host-provided checklist controls. You (the LLM)
author plain-text Markdown; Jamat supplies file writes and prompt insertion. Everything here is
**valid Markdown**: open
the same file in GitHub or a plain editor and it degrades gracefully to source / fenced blocks. The
`.mdext` extension is just a signal "uses the extensions"; a `.md` file is rendered identically.

## What renders

| You write | The viewer shows |
|---|---|
| GitHub-Flavored Markdown (headings, **bold**, lists, tables, task lists, blockquotes, `inline code`) | Styled, themed (light/dark via the host) |
| A fenced code block with a language tag — ` ```ts `, ` ```python `, ` ```bash `, … | **Syntax-highlighted** code (Shiki) with a hover **Copy** button |
| A fenced code block with **no** language | A plain (unhighlighted) code block — still a block, not inline |
| Leading YAML frontmatter (`---` … `---`) | A compact **collapsible metadata strip** (not body text) |
| Links / images | Relative links and images render through FileViewer capabilities; HTTP(S) links open only after a click. Unsafe schemes are dropped. |
| Diagram / chart fences (see below) | Inline, sanitized, theme-reactive SVG |
| Typed blocks (`:::warning`, `::status`, `:::details`) | Callout boxes / status pills / collapsibles |

## What is inert / stripped (security — always on)

- **Raw HTML is not rendered.** `<script>`, `<img onerror=…>`, any embedded HTML → shown as text or
  dropped, never executed. Do **not** inject HTML for layout; use Markdown / typed blocks / diagrams.
- **Unsafe URLs are neutralized** (`javascript:`, `data:`, `file:`, protocol-relative `//host`).
- **External images never auto-load.** Images must be relative resources allowed by FileViewer.

The renderer treats all content as untrusted by design — you cannot "escape" into code execution, so
HTML tricks silently do not render. The same is true of every diagram engine: each emits a static
SVG that is sanitized (no scripts, no foreign objects) before it is shown.

## Diagrams & charts — pick the right engine

All fences render to inline, sanitized SVG, 100% offline. **Hand-authored ` ```svg ` is the default
for bespoke visuals** — charts, reports, illustrations, anything custom: you draw the SVG directly,
full control, best-looking. Reach for a **typed engine** only when you want determinism, cheap tokens
on a big dataset, or automatic light/dark.

| Your job | Use | Fence | Notes |
|---|---|---|---|
| How three or more parts of a system relate (project, modules, communication, change, ...) | **`:::diagram`**: free SVG file beside the document + DOT model | `:::diagram{src kind}` around ` ```dot ` | read `Q:/Tooling/agent_extensions/instructions/architecture-diagrams.md` first |
| Bespoke chart / report / illustration / **anything custom** | **Hand-SVG** | ` ```svg ` | you draw it — see [svg-style.md](./svg-style.md) |
| Cloud infrastructure with VPC or security-group boundaries | **Archify** `architecture` | ` ```archify ` | deterministic + themed |
| Interaction / messages over time | **Archify** `sequence` | ` ```archify ` | |
| Multi-actor process across swimlanes | **Archify** `workflow` | ` ```archify ` | |
| Data pipeline / movement, PII / classification | **Archify** `dataflow` | ` ```archify ` | |
| State machine / lifecycle | **Archify** `lifecycle` | ` ```archify ` | |
| Quantitative data — **big or repeatable** | **Vega-Lite** | ` ```vega-lite ` | compact data, auto-theme |
| Flow, pipeline, graph of boxes and arrows | **Hand-SVG** | ` ```svg ` | wrap long chains into rows, see below |
| Custom graph layout / a Graphviz feature | **Graphviz** | ` ```dot ` | |

**Never write a ` ```mermaid ` fence.** Existing ones still render, but their labels can come out
unreadable in Jamat (dark text on dark nodes). Draw a flow as hand-SVG instead.

### Hand-authored SVG (` ```svg `)

Put an `<svg>` element straight into a ` ```svg ` fence; it is sanitized (`sanitizeSvg` — `script`,
`on*`, `foreignObject`, `use`, `image`, external URLs stripped) and injected inline. **Same safety
class as engine output — this is NOT the raw-HTML hatch; P1-002 stays closed.** Content that isn't an
`<svg>` shows an error + source. Full style + chart recipes (bars / line+area / donut, scale mapping,
the sanitize-safe element set): [svg-style.md](./svg-style.md).

The picture is scaled down to the reading column, about 1000 px wide. Keep the `viewBox` width close
to that, so 12 to 14 px text stays readable: put a chain of more than about five boxes into two or
more rows instead of one long line.

````
```svg
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 80" width="240" height="80" font-family="system-ui">
  <rect x="1" y="1" width="238" height="78" rx="12" fill="#0d1117" stroke="#2d333b"/>
  <text x="20" y="34" fill="#e6edf3" font-size="13" font-weight="700">Uptime</text>
  <text x="20" y="62" fill="#4ade80" font-size="22" font-weight="700" font-family="ui-monospace,monospace">99.98%</text>
</svg>
```
````

### Vega-Lite

**Data charts** — a ` ```vega-lite ` fence holds a [Vega-Lite](https://vega.github.io/vega-lite/) JSON
spec (bar / line / scatter / area / heatmap …). For real data-driven charts; flows and structure
are hand-SVG or Archify. **Data must be inline** (`"data": { "values": [...] }`) — remote/`file:` `data.url`s
and image marks are blocked (offline + no-exfil), so a spec that fetches a URL renders an error.
**Write a fixed time as an ISO string**, for example `"2026-11-09T06:00:00"`, or a DateTime object, in a
temporal `scale.domain` or `datum`. A millisecond number there draws a wrong time axis, because the chart
runs without JavaScript `eval`. Millisecond numbers in `data.values` are fine.

````
```vega-lite
{ "mark": "bar",
  "data": { "values": [{"q":"Q1","rev":42},{"q":"Q2","rev":58},{"q":"Q3","rev":51}] },
  "encoding": { "x": {"field":"q","type":"nominal"}, "y": {"field":"rev","type":"quantitative"} } }
```
````

### Archify — typed architecture-family diagrams

A ` ```archify ` fence holds an [archify](https://github.com/tt-a1i/archify) JSON spec. One required
field, `diagram_type`, selects one of five renderers: `architecture`, `workflow`, `sequence`,
`dataflow`, `lifecycle`. Common shape: every spec has `schema_version: 1`, `diagram_type`, a `meta`
(`title`, optional `subtitle`, optional `viewBox: [w, h]`), then the per-type body.

Nodes/components/participants/states carry a **semantic `type`** that colors them consistently:
`external`, `frontend`, `backend`, `database`, `cloud`, `security`, `messagebus`. Connections carry a
**`variant`**: `default`, `emphasis`, `security`, `dashed` (and `return` for sequence replies).

Minimal `architecture` example:

````
```archify
{
  "schema_version": 1,
  "diagram_type": "architecture",
  "meta": { "title": "3-tier web app" },
  "components": [
    { "id": "web",  "type": "frontend", "label": "Web",  "sublabel": "Next.js",  "pos": [40, 60],  "size": [120, 60] },
    { "id": "api",  "type": "backend",  "label": "API",  "sublabel": "Node.js",  "pos": [260, 60], "size": [120, 60] },
    { "id": "db",   "type": "database", "label": "DB",   "sublabel": "MongoDB",  "pos": [480, 60], "size": [120, 60] }
  ],
  "connections": [
    { "from": "web", "to": "api", "label": "HTTPS", "variant": "emphasis" },
    { "from": "api", "to": "db",  "label": "SQL" }
  ]
}
```
````

Keep each box `label` a short title and put detail in `sublabel` (and optional `tag`); long labels
wrap across lines when the box has height, and fail validation only if they still overflow. Omit
`meta.viewBox` on `architecture` diagrams so the canvas auto-sizes to fit all boxes and the legend.

The other four types and their exact fields are in [reference.md](./reference.md); full worked specs
for all five are in [examples/archify-showcase.mdext](./examples/archify-showcase.mdext).

## Typed blocks

Three block types extend Markdown with structure it can't express natively. They use
[remark-directive](https://github.com/remarkjs/remark-directive) syntax and still degrade to readable
source in a plain viewer.

**Callouts** — colored boxes. Types: `note`, `tip`, `warning`, `danger`, `important`. Body is full
Markdown; an optional `[Title]` overrides the default heading.

```
:::warning[Heads up]
Body is **markdown** — lists, `code`, [links](https://example.com) all work.
:::
```

**Status chips** — one `::status` line → a row of pills, colored by value (`passing`/`done`/`ok` →
green; `pending`/`partial`/`medium` → amber; `fail`/`high`/`blocked` → red; anything else → neutral).
Quote a key or value containing spaces or `%`. In a key, `_` also shows as a space, so
`"PDF po stránkách"=ok` and `PDF_po_stránkách=ok` both draw "PDF po stránkách: ok".

```
::status{build=passing coverage="82%" risk=high text_layer=partial}
```

**Collapsible** — `:::details[Title]` hides long optional content (alternatives, raw logs) behind a
click.

```
:::details[Alternatives considered]
Long content here.
:::
```

An **unrecognized** directive name renders its content as a plain block (no styling, no error) — so
authoring an unknown block never breaks the view. A colon inside a line (`07:09`, `h:mm`, `/pp:work`)
is never a directive: it renders as written, so there is no need to escape it.

## Interactive documents

For a checklist the person should complete in Jamat, put the exact line `jamat: interactive` in
leading YAML frontmatter. Use normal task lists with one observable check per `- [ ]` item:

```markdown
---
title: Settings - test guide
jamat: interactive
---

# Settings - test guide

## Save a setting

Open Settings, change the display name, then click Save.

- [ ] The saved display name appears in the header.
- [ ] Reopening Settings shows the saved display name.
```

- **Write checks in ordinary lists**, outside tables and code blocks. Put setup instructions before
  the list and use descriptive `#` headings so questions and results identify the relevant section.
  Use `:::warning` for warnings; `> [!WARNING]` is not a supported callout.
- **A tick means the person confirmed the check.** An unchecked item means unconfirmed, either
  failed or not tried. Do not infer a failure from `[ ]`. Clicking a checkbox saves its marker in
  the local file; no Save action is needed.
- **Keep the person's `[x]` markers when editing.** Read the latest file before editing and preserve
  completed checks. Store project test guides, including their ticks, in versioned
  `.aidocs/test-guides/YYYY-MM-DD-<topic>.md`.
- **Controls require local Rendered mode.** Documents without the opt-in, remote documents, Raw and
  Diff modes, script logs and size-limited views do not offer writable checkboxes. A changed file
  reloads instead of accepting a toggle against an older version.
- **The `?` button prepares a question** with the absolute file path, source line, nearest heading
  and item text. Selecting text and choosing **Ask** in its context menu also works in local
  rendered Markdown without the opt-in.
- **`Send to agent N/M` counts confirmed items.** In the viewer's toolbar of an opted-in
  document with tasks, that button sends the confirmed count and unconfirmed items grouped by heading to the agent. Its arrow menu
  holds **Insert into terminal (no Enter)**, which prepares the same text without Enter so the person can add
  failure details first. Both wait for a pending checkbox save; long summaries point to the file for
  remaining items.
- **Ask inserts without Enter** into the owning session's Claude or Codex prompt, activates that
  terminal and gives it the keyboard, so the person types the question straight after the prefix.
  A missing local terminal makes these actions unavailable; a session that is not live, has no agent
  or is waiting for a choice or permission refuses them with a reason.

See [the interactive checklist example](./examples/interactive-checklist.md).

## How to author for it

1. Write normal GFM. Prefer the typed structure (headings, tables, task lists) over hand-formatted text.
2. **Always tag code fences with a language** so they highlight — ` ```ts ` not ` ``` `.
3. Put document metadata in YAML frontmatter (title, status, date, …) — it becomes the collapsible strip.
4. For a visual, **pick from the table above** — hand-author a ` ```svg ` for bespoke charts / reports /
   illustrations / simple box diagrams (default); use a typed engine (Archify / Vega-Lite) for
   deterministic, data-heavy, or auto-themed cases. Never Mermaid. Keep SVG inside the sanitize-safe
   set (no `<foreignObject>`/scripts, escape `&` as `&amp;` and `<` as `&lt;`); for Archify, place
   nodes deliberately without overlaps.
5. **Validate every file with diagrams before handing it back:**
   ```powershell
   node "<checkout>/mdext-renderer/validate.mjs" <path-to-file.mdext>
   ```
   It runs the real Archify renderers, strict SVG XML + sanitizer checks, Vega-Lite offline checks,
   and Graphviz checks in under a second. Fix every reported error and re-run until exit code `0`.
6. Use **callouts** (`:::warning` …) for asides/constraints, **`::status{…}`** for status/metrics,
   **`:::details[…]`** for long optional content — instead of hand-formatting them.
7. Never embed raw HTML — it won't render.

## Self-check before emitting

- **Ran `node "<checkout>/mdext-renderer/validate.mjs" <file>` and got exit code `0`** for every
  file that contains a diagram fence (`svg`, `archify`, `dot`, `vega-lite`).
- Every multi-line code sample is in a fenced block **with a language tag**.
- Each visual uses the right tool (hand-SVG for bespoke; a typed engine for data-heavy/deterministic).
- A ` ```svg ` fence holds a valid `<svg>` that fits its `viewBox` and stays in the sanitize-safe set.
- No ` ```mermaid ` fence; a flow is a ` ```svg ` whose text stays readable at the column width.
- Archify specs are valid JSON, set `diagram_type`, place nodes without overlaps / negative coords,
  keep box `label` concise (put detail in `sublabel`/`tag`), and keep connection labels short. A
  failed layout renders its source instead of a broken diagram.
- No raw HTML used for layout (use Markdown / tables / typed blocks).
- Metadata is in frontmatter, not a hand-drawn table at the top.
- Links/images use `http(s)` / relative URLs only.

See [reference.md](./reference.md) for supported languages, theming, every Archify type's fields, the
full typed-block reference, and graceful degradation. Examples in [examples/](./examples/).
