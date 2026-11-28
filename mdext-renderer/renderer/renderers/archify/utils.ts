/* Vendored from archify — github.com/tt-a1i/archify, MIT (subset of renderers/shared/utils.mjs).
 * Only the SVG-building helpers are kept (esc / renderDefinitions / textUnits); archify's HTML
 * template, theme-toggle JS, export menu, and card rendering are dropped — our widget owns theming
 * (CSS vars) and injects the sanitized SVG inline. See ./LICENSE. */
/* eslint-disable @typescript-eslint/no-explicit-any */

const ESCAPE_MAP: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }

export function esc(value: any): string {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ESCAPE_MAP[c])
}

/** The shared `<defs>` (arrowhead markers per variant + the background grid pattern). The classes
 *  (m-default/grid/…) are styled by `renderer/mdExtRenderer.css`; the marker/pattern ids are referenced from the SVG. */
export function renderDefinitions(): string {
  return `        <defs>
          <marker id="arrowhead" markerWidth="10" markerHeight="7" refX="9" refY="3.5" orient="auto">
            <polygon points="0 0, 10 3.5, 0 7" class="m-default" />
          </marker>
          <marker id="arrowhead-emphasis" markerWidth="10" markerHeight="7" refX="9" refY="3.5" orient="auto">
            <polygon points="0 0, 10 3.5, 0 7" class="m-emphasis" />
          </marker>
          <marker id="arrowhead-security" markerWidth="10" markerHeight="7" refX="9" refY="3.5" orient="auto">
            <polygon points="0 0, 10 3.5, 0 7" class="m-security" />
          </marker>
          <marker id="arrowhead-dashed" markerWidth="10" markerHeight="7" refX="9" refY="3.5" orient="auto">
            <polygon points="0 0, 10 3.5, 0 7" class="m-dashed" />
          </marker>
          <pattern id="grid" width="40" height="40" patternUnits="userSpaceOnUse">
            <path d="M 40 0 L 0 0 0 40" class="c-grid" stroke-width="0.5"/>
          </pattern>
        </defs>`
}

// CJK / fullwidth glyphs render at ~2x the advance width of ASCII in monospace. Archify's ranges,
// written as explicit \u escapes (Hangul Jamo, CJK radicals→ext, Hangul syllables, CJK compat
// ideographs, compat forms, fullwidth/halfwidth forms, fullwidth signs, CJK symbols, emoji, CJK ext-B+).
const FULLWIDTH_RE =
  /[ᄀ-ᅟ⺀-꓏가-힣豈-﫿︰-﹏＀-｠￠-￦　-〿]|[\u{1F000}-\u{1FAFF}]|[\u{20000}-\u{3FFFD}]/u

export function textUnits(text: any): number {
  let units = 0
  for (const ch of String(text ?? '')) units += FULLWIDTH_RE.test(ch) ? 2 : 1
  return units
}

interface LabelPiece {
  text: string
  units: number
  joinBefore: string
}

function splitLongWord(word: string, maxUnits: number): LabelPiece[] {
  const parts = word.split(/(?<=[/_\-])|(?<=[a-z0-9])(?=[A-Z])/).filter(Boolean)
  if (parts.length <= 1) return [{ text: word, units: textUnits(word), joinBefore: ' ' }]
  const pieces: LabelPiece[] = []
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i]
    const units = textUnits(part)
    if (pieces.length > 0 && pieces[pieces.length - 1].units + units <= maxUnits) {
      pieces[pieces.length - 1].text += part
      pieces[pieces.length - 1].units += units
    }
    else pieces.push({ text: part, units, joinBefore: i === 0 ? ' ' : '' })
  }
  return pieces
}

function pieceSpanUnits(pieces: readonly LabelPiece[], start: number, end: number): number {
  let units = pieces[start].units
  for (let i = start + 1; i < end; i += 1) units += pieces[i].joinBefore.length + pieces[i].units
  return units
}

function pieceSpanText(pieces: readonly LabelPiece[], start: number, end: number): string {
  let text = pieces[start].text
  for (let i = start + 1; i < end; i += 1) text += pieces[i].joinBefore + pieces[i].text
  return text
}

function wrapParagraph(paragraph: string, maxUnits: number, hardUnits: number): string[] | null {
  const words = paragraph.trim().split(/\s+/).filter(Boolean)
  if (!words.length) return ['']
  const pieces: LabelPiece[] = []
  for (const word of words) {
    const units = textUnits(word)
    if (units <= maxUnits) pieces.push({ text: word, units, joinBefore: ' ' })
    else pieces.push(...splitLongWord(word, maxUnits))
  }
  for (const piece of pieces) if (piece.units > hardUnits) return null

  const greedy: string[] = []
  let lineStart = 0
  let lineUnits = pieces[0].units
  for (let i = 1; i < pieces.length; i += 1) {
    const nextUnits = lineUnits + pieces[i].joinBefore.length + pieces[i].units
    if (nextUnits <= maxUnits) lineUnits = nextUnits
    else {
      greedy.push(pieceSpanText(pieces, lineStart, i))
      lineStart = i
      lineUnits = pieces[i].units
    }
  }
  greedy.push(pieceSpanText(pieces, lineStart, pieces.length))

  const lineCount = greedy.length
  const n = pieces.length
  if (lineCount <= 1 || n > 80) return greedy

  const target = pieceSpanUnits(pieces, 0, n) / lineCount
  const dp = Array.from({ length: lineCount + 1 }, () => new Array<number>(n + 1).fill(Infinity))
  const prev = Array.from({ length: lineCount + 1 }, () => new Array<number>(n + 1).fill(-1))
  dp[0][0] = 0

  for (let k = 1; k <= lineCount; k += 1) {
    for (let end = k; end <= n; end += 1) {
      for (let start = k - 1; start < end; start += 1) {
        if (!Number.isFinite(dp[k - 1][start])) continue
        const width = pieceSpanUnits(pieces, start, end)
        const fits = end - start === 1 ? width <= hardUnits : width <= maxUnits
        if (!fits) continue
        const cost = dp[k - 1][start] + (width - target) ** 2
        if (cost < dp[k][end]) {
          dp[k][end] = cost
          prev[k][end] = start
        }
      }
    }
  }

  if (!Number.isFinite(dp[lineCount][n])) return greedy
  const balanced: string[] = []
  let cursor = n
  for (let k = lineCount; k >= 1; k -= 1) {
    const start = prev[k][cursor]
    balanced.push(pieceSpanText(pieces, start, cursor))
    cursor = start
  }
  balanced.reverse()
  return balanced
}

/** Wrap a box label into balanced lines that fit `maxWidth`. Keeps single-line labels unchanged
 *  when they already satisfy upstream's width tolerance; returns `null` when an atomic token cannot
 *  fit the box width at all. */
export function wrapLabel(
  text: any,
  maxWidth: number,
  charWidth: number,
  singleLineTolerance: number,
): string[] | null {
  const raw = String(text ?? '')
  const paragraphs = raw.split(/\r?\n/)
  if (paragraphs.length === 1 && textUnits(raw) * charWidth <= maxWidth + singleLineTolerance)
    return [raw]
  const maxUnits = Math.floor((maxWidth - 10) / charWidth)
  const hardUnits = (maxWidth + singleLineTolerance) / charWidth
  if (maxUnits < 1) return null
  const lines: string[] = []
  for (const paragraph of paragraphs) {
    const wrapped = wrapParagraph(paragraph, maxUnits, hardUnits)
    if (wrapped === null) return null
    lines.push(...wrapped)
  }
  return lines
}

/** Render one-line `<text>` unchanged from upstream, or multi-line `<text>` using `<tspan>` rows. */
export function renderTextLines(
  lines: readonly string[],
  x: number,
  firstY: number,
  lineHeight: number,
  attrs: string,
): string {
  if (lines.length <= 1) return `<text x="${x}" y="${firstY}" ${attrs}>${esc(lines[0] ?? '')}</text>`
  const spans = lines
    .map((line, index) => `<tspan x="${x}" dy="${index === 0 ? 0 : lineHeight}">${esc(line)}</tspan>`)
    .join('')
  return `<text x="${x}" y="${firstY}" ${attrs}>${spans}</text>`
}

export interface FittedLabel {
  lines: string[]
  fontSize: number
  lineHeight: number
  neededHeight: number
}

export interface FitBoxLabelOptions {
  width: number
  height: number
  fontSize: number
  charWidth: number
  lineHeight: number
  singleLineTolerance: number
  padTop: number
  padBottom: number
  subHeight: number
}

/** Fit `text` into a box, keeping single-line labels at normal size, wrapping when needed, and
 *  stepping font size down once before reporting overflow. */
export function fitBoxLabel(text: any, opts: FitBoxLabelOptions): FittedLabel | null {
  const attempts: [number, number, number][] = [
    [opts.fontSize, opts.charWidth, opts.lineHeight],
    [Math.max(8, opts.fontSize - 1.5), opts.charWidth * (Math.max(8, opts.fontSize - 1.5) / opts.fontSize), Math.max(10, opts.lineHeight - 2)],
  ]
  for (const [fontSize, charWidth, lineHeight] of attempts) {
    const lines = wrapLabel(text, opts.width, charWidth, opts.singleLineTolerance)
    if (lines === null) continue
    const neededHeight = lines.length <= 1
      ? opts.padTop + fontSize + opts.subHeight + opts.padBottom
      : opts.padTop + ((lines.length - 1) * lineHeight + fontSize) + opts.subHeight + opts.padBottom
    if (lines.length <= 1 || neededHeight <= opts.height)
      return { lines, fontSize, lineHeight, neededHeight }
  }
  return null
}
