/* Vendored from archify — github.com/tt-a1i/archify, MIT (renderers/architecture/render-architecture.mjs).
 * Ported to a pure browser function: takes the parsed `architecture` diagram object and RETURNS the
 * `<svg>` string (no fs, no HTML template, no theme-toggle JS, no export menu, no info cards). The
 * layout math, validation, routing, and SVG markup are archify's, unchanged. Styling is via CSS
 * classes (see `renderer/mdExtRenderer.css`; upstream's archify.css is not used - see VENDOR.md). See ./LICENSE. */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { esc, fitBoxLabel, renderDefinitions, renderTextLines, textUnits } from './utils'
import {
  asArray,
  isFinitePoint,
  rectsOverlap,
  anchor,
  defaultFromSide,
  defaultToSide,
  chosenSide,
  roundedPath,
  resolveLabelPoint,
  componentFill,
  componentText,
  arrowClassMap,
  variantAccent,
  type Point,
} from './geometry'

/** Render an archify `architecture` diagram object to an `<svg>` string. Throws on layout problems
 *  (the message names the fix) — the Diagram leaf turns that into an in-pane error + show-source. */
export function renderArchitecture(arch: any): string {
  const layout = {
    defaultW: 120,
    defaultH: 60,
    margin: 40,
    boundaryPad: 30,
    boundaryExtraBottom: 20,
    legendH: 28,
  }

  // ---- Measure components from free coordinates -----------------------------
  function measureComponent(c: any) {
    const [x, y] = Array.isArray(c.pos) ? c.pos : [NaN, NaN]
    const [w, h] = Array.isArray(c.size) ? c.size : [layout.defaultW, layout.defaultH]
    return { ...c, x, y, width: w, height: h, cx: x + w / 2, cy: y + h / 2 }
  }

  const components = new Map<string, any>(asArray(arch.components).map((c: any) => [c.id, measureComponent(c)]))

  // ---- Boundaries computed from the `wraps` id list -------------------------
  function boundaryRect(boundary: any) {
    const members = asArray(boundary.wraps)
      .map((id: string) => components.get(id))
      .filter(Boolean)
    if (!members.length) return null
    const minX = Math.min(...members.map((m: any) => m.x))
    const minY = Math.min(...members.map((m: any) => m.y))
    const maxX = Math.max(...members.map((m: any) => m.x + m.width))
    const maxY = Math.max(...members.map((m: any) => m.y + m.height))
    const pad = boundary.pad ?? layout.boundaryPad
    return {
      ...boundary,
      x: minX - pad,
      y: minY - pad,
      width: maxX - minX + pad * 2,
      height: maxY - minY + pad + layout.boundaryExtraBottom,
    }
  }

  const boundaries = asArray(arch.boundaries).map(boundaryRect).filter(Boolean) as any[]

  // ---- Auto viewBox: fit all geometry + a legend row ------------------------
  function autoViewBox() {
    let maxX = 0
    let maxY = 0
    for (const c of components.values()) {
      maxX = Math.max(maxX, c.x + c.width)
      maxY = Math.max(maxY, c.y + c.height)
    }
    for (const b of boundaries) {
      maxX = Math.max(maxX, b.x + b.width)
      maxY = Math.max(maxY, b.y + b.height)
    }
    return [Math.ceil(maxX + layout.margin), Math.ceil(maxY + layout.margin + layout.legendH)]
  }

  function contentBounds() {
    let maxX = 0
    let maxY = 0
    for (const c of components.values()) {
      if (Number.isFinite(c.x + c.width)) maxX = Math.max(maxX, c.x + c.width)
      if (Number.isFinite(c.y + c.height)) maxY = Math.max(maxY, c.y + c.height)
    }
    for (const b of boundaries) {
      if (Number.isFinite(b.x + b.width)) maxX = Math.max(maxX, b.x + b.width)
      if (Number.isFinite(b.y + b.height)) maxY = Math.max(maxY, b.y + b.height)
    }
    return { maxX, maxY }
  }

  const rawViewBox = arch.meta?.viewBox || autoViewBox()
  const bounds = contentBounds()
  const viewBox = [
    Math.max(rawViewBox[0], Math.ceil(bounds.maxX + 20)),
    Math.max(rawViewBox[1], Math.ceil(bounds.maxY + layout.legendH + 20)),
  ]
  const legendY = () => viewBox[1] - 16
  const resolvedLabels = new Map<any, Point>()

  function labelFitOf(c: any) {
    const hasSub = c.sublabel != null && c.sublabel !== ''
    return fitBoxLabel(c.label, {
      width: c.width,
      height: c.height,
      fontSize: 11,
      charWidth: 6.6,
      lineHeight: 14,
      singleLineTolerance: 8,
      padTop: 6,
      padBottom: c.tag ? 18 : 6,
      subHeight: hasSub ? 15 : 0,
    })
  }

  // ---- Connection routing --------------------------------------------------
  function routeVia(conn: any, _from: any, _to: any, start: Point, end: Point): Point[] {
    if (conn.via) return conn.via
    switch (conn.route || 'auto') {
      case 'straight':
        return []
      case 'orthogonal-h': {
        const midX = (start[0] + end[0]) / 2
        return [[midX, start[1]], [midX, end[1]]]
      }
      case 'orthogonal-v': {
        const midY = (start[1] + end[1]) / 2
        return [[start[0], midY], [end[0], midY]]
      }
      case 'auto':
      default: {
        if (Math.abs(start[0] - end[0]) < 4 || Math.abs(start[1] - end[1]) < 4) return []
        const midX = (start[0] + end[0]) / 2
        return [[midX, start[1]], [midX, end[1]]]
      }
    }
  }

  const pathCache = new Map<any, { d: string; points: Point[] }>()
  function pathFor(conn: any) {
    if (pathCache.has(conn)) return pathCache.get(conn)!
    const from = components.get(conn.from)
    const to = components.get(conn.to)
    const start = anchor(from, chosenSide(conn.fromSide, defaultFromSide(from, to)))
    const end = anchor(to, chosenSide(conn.toSide, defaultToSide(from, to)))
    const points: Point[] = [start, ...routeVia(conn, from, to, start, end), end]
    const routed = { d: roundedPath(points, 8), points }
    pathCache.set(conn, routed)
    return routed
  }

  // ---- Validation: mechanical correctness, never layout taste --------------
  function validateArchitecture() {
    const problems: string[] = []
    if (arch.schema_version !== 1) problems.push('Architecture files must set "schema_version": 1.')
    if (arch.diagram_type !== 'architecture') problems.push('Architecture files must set "diagram_type": "architecture".')
    if (!arch.meta?.title) problems.push('Architecture files must include meta.title.')
    if (!Array.isArray(arch.components) || arch.components.length < 1) {
      problems.push('Architecture diagrams need at least one component.')
    }
    if (arch.connections !== undefined && !Array.isArray(arch.connections)) problems.push('Architecture "connections" must be an array.')
    if (arch.boundaries !== undefined && !Array.isArray(arch.boundaries)) problems.push('Architecture "boundaries" must be an array.')
    if (components.size !== asArray(arch.components).length) problems.push('Component ids must be unique.')
    if (problems.length) {
      throw new Error(`Architecture layout validation failed:\n- ${problems.join('\n- ')}`)
    }

    for (const c of components.values()) {
      if (!isFinitePoint(c.x, c.y, c.width, c.height)) {
        problems.push(`Component "${c.id}" has non-finite pos/size — pos and size must be [number, number].`)
        continue
      }
      if (c.x < 0 || c.y < 0) {
        problems.push(`Component "${c.id}" has negative coordinates — keep pos >= [0, 0].`)
      }
      if (labelFitOf(c) === null) {
        const estLabelW = textUnits(c.label) * 6.6
        problems.push(`Label "${c.label}" (~${Math.round(estLabelW)}px) does not fit component "${c.id}" (${c.width}x${c.height}px) — shorten the label, move detail to sublabel, or enlarge size.`)
      }
    }

    const list = [...components.values()]
    for (let i = 0; i < list.length; i += 1) {
      for (let j = i + 1; j < list.length; j += 1) {
        if (rectsOverlap(list[i], list[j], 8)) {
          problems.push(`Components "${list[i].id}" and "${list[j].id}" are less than 8px apart — move one or shrink its size.`)
        }
      }
    }

    for (const boundary of asArray(arch.boundaries)) {
      for (const id of asArray(boundary.wraps)) {
        if (!components.has(id)) problems.push(`Boundary "${boundary.label}" wraps unknown component "${id}".`)
      }
    }
    for (const b of boundaries) {
      if (b.x < 0 || b.y < 0) {
        problems.push(`Boundary "${b.label}" extends past the top/left canvas edge — move its members right/down.`)
      }
    }

    for (const conn of asArray(arch.connections)) {
      if (!components.has(conn.from)) problems.push(`Connection "${conn.label || conn.from}" references unknown source "${conn.from}".`)
      if (!components.has(conn.to)) problems.push(`Connection "${conn.label || conn.to}" references unknown target "${conn.to}".`)
      if (components.has(conn.from) && components.has(conn.to)) {
        const routed = pathFor(conn)
        const [start, end] = [routed.points[0], routed.points[routed.points.length - 1]]
        const distance = Math.hypot(end[0] - start[0], end[1] - start[1])
        if (distance < 12) problems.push(`Connection "${conn.label || `${conn.from}->${conn.to}`}" is too short (${Math.round(distance)}px; minimum 12px) — place its components farther apart.`)
      }
    }

    const labelRects: any[] = []
    for (const conn of asArray(arch.connections)) {
      if (!conn.label || !components.has(conn.from) || !components.has(conn.to)) continue
      const w = Math.max(30, textUnits(conn.label) * 4.8 + 10)
      const [lx, ly] = resolveLabelPoint(conn, pathFor(conn).points, w, 14, list, labelRects)
      resolvedLabels.set(conn, [lx, ly])
      labelRects.push({ label: conn.label, x: lx - w / 2, y: ly - 10, width: w, height: 14 })
    }
    for (const rect of labelRects) {
      for (const c of components.values()) {
        if (rectsOverlap(rect, c, -2)) {
          problems.push(`Label "${rect.label}" overlaps component "${c.id}" — adjust labelDx/labelDy/labelSegment or set labelAt.`)
        }
      }
    }

    if (problems.length) {
      throw new Error(`Architecture layout validation failed:\n- ${problems.join('\n- ')}`)
    }
  }

  // ---- Rendering -----------------------------------------------------------
  function renderBoundary(b: any) {
    const cls = b.kind === 'security-group' ? 'c-security-group' : 'c-region'
    const labelCls = b.kind === 'security-group' ? 't-security' : 't-cloud'
    const rx = b.kind === 'security-group' ? 8 : 12
    return `        <rect x="${b.x}" y="${b.y}" width="${b.width}" height="${b.height}" rx="${rx}" class="${cls}" stroke-width="1"/>
        <text x="${b.x + 8}" y="${b.y + 18}" class="${labelCls}" font-size="9" font-weight="600">${esc(b.label)}</text>`
  }

  function renderConnectionPath(conn: any) {
    const [cls, marker] = arrowClassMap[conn.variant || 'default'] || arrowClassMap.default
    const routed = pathFor(conn)
    const strokeWidth = conn.width || (conn.variant === 'emphasis' ? 1.8 : 1.5)
    return `        <path d="${routed.d}" class="${cls}" stroke-width="${strokeWidth}" marker-end="url(#${marker})"/>`
  }

  function renderConnectionLabel(conn: any) {
    if (!conn.label) return ''
    const w = Math.max(30, textUnits(conn.label) * 4.8 + 10)
    const [lx, ly] = resolvedLabels.get(conn) ?? resolveLabelPoint(conn, pathFor(conn).points, w, 14, [], [])
    return `        <rect x="${lx - w / 2}" y="${ly - 10}" width="${w}" height="14" rx="3" class="c-mask"/>
        <text x="${lx}" y="${ly}" class="${variantAccent(conn.variant)}" font-size="8" text-anchor="middle">${esc(conn.label)}</text>`
  }

  function renderComponent(c: any) {
    const fill = componentFill[c.type] || 'c-external'
    const accent = componentText[c.type] || 't-muted'
    const cx = c.cx
    const hasSub = c.sublabel != null && c.sublabel !== ''
    const fit = labelFitOf(c) ?? { lines: [String(c.label ?? '')], fontSize: 11, lineHeight: 14 }
    let labelY: number
    let subY: number
    if (fit.lines.length <= 1) {
      labelY = hasSub ? c.y + c.height / 2 - 2 : c.y + c.height / 2 + 4
      subY = c.y + c.height / 2 + 14
    }
    else {
      const availBottom = c.tag ? c.y + c.height - 14 : c.y + c.height
      const contentCenter = (c.y + availBottom) / 2
      const labelBlockH = (fit.lines.length - 1) * fit.lineHeight + fit.fontSize
      const totalH = labelBlockH + (hasSub ? 15 : 0)
      labelY = contentCenter - totalH / 2 + fit.fontSize * 0.86
      subY = labelY + (fit.lines.length - 1) * fit.lineHeight + 15
    }
    const sub = hasSub
      ? `\n        <text x="${cx}" y="${subY}" class="t-muted" font-size="9" text-anchor="middle">${esc(c.sublabel)}</text>`
      : ''
    const tag = c.tag
      ? `\n        <text x="${cx}" y="${c.y + c.height - 8}" class="${accent}" font-size="7" text-anchor="middle">${esc(c.tag)}</text>`
      : ''
    const labelText = renderTextLines(fit.lines, cx, labelY, fit.lineHeight, `class="t-primary" font-size="${fit.fontSize}" font-weight="600" text-anchor="middle"`)
    return `        <rect x="${c.x}" y="${c.y}" width="${c.width}" height="${c.height}" rx="6" class="c-mask"/>
        <rect x="${c.x}" y="${c.y}" width="${c.width}" height="${c.height}" rx="6" class="${fill}" stroke-width="1.5"/>
        ${labelText}${sub}${tag}`
  }

  const TYPE_LABELS: Record<string, string> = {
    frontend: 'Frontend',
    backend: 'Backend',
    database: 'Database',
    cloud: 'Cloud',
    security: 'Security',
    messagebus: 'Message bus',
    external: 'External',
  }
  function renderLegend() {
    const used: string[] = []
    const seen = new Set<string>()
    for (const c of components.values()) {
      if (!seen.has(c.type)) {
        seen.add(c.type)
        used.push(c.type)
      }
    }
    const y = legendY()
    let x = layout.margin
    const parts = [`        <text x="${x}" y="${y - 13}" class="t-primary" font-size="9" font-weight="600">Legend</text>`]
    for (const type of used) {
      parts.push(`        <rect x="${x}" y="${y - 8}" width="14" height="9" rx="2" class="${componentFill[type] || 'c-external'}" stroke-width="1"/>`)
      parts.push(`        <text x="${x + 20}" y="${y}" class="t-muted" font-size="8">${TYPE_LABELS[type] || type}</text>`)
      x += 30 + (textUnits(TYPE_LABELS[type] || type) * 5 + 28)
    }
    return parts.join('\n')
  }

  function svgRootAttrs(meta: any, kind: string) {
    const name = meta?.subtitle ? `${meta.title} — ${meta.subtitle}` : (meta?.title ?? '')
    return `role="img" aria-label="${esc(`${name} (${kind})`)}"`
  }

  function renderSvg() {
    return `      <svg viewBox="0 0 ${viewBox[0]} ${viewBox[1]}" ${svgRootAttrs(arch.meta, 'architecture diagram')}>
${renderDefinitions()}

        <rect width="100%" height="100%" fill="url(#grid)" />

${boundaries.map(renderBoundary).join('\n\n')}

${asArray(arch.connections).map(renderConnectionPath).join('\n')}

${[...components.values()].map(renderComponent).join('\n\n')}

${asArray(arch.connections).map(renderConnectionLabel).join('\n')}

${renderLegend()}
      </svg>`
  }

  validateArchitecture()
  return renderSvg()
}
