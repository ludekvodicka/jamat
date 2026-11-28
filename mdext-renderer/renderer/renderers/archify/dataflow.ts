/* Vendored from archify — github.com/tt-a1i/archify, MIT (renderers/dataflow/render-dataflow.mjs).
 * Ported to a pure `renderDataflow(diagram) → svg` (no fs / HTML template / theme JS / cards). See ./LICENSE. */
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
  polylinePath,
  resolveLabelPoint,
  componentFill,
  componentText,
  arrowClassMap,
  variantAccent,
  type Point,
} from './geometry'

export function renderDataflow(dataflow: any): string {
  const rawViewBox = dataflow.meta?.viewBox || [940, 720]
  const layout = {
    stageY: 46,
    stageH: 36,
    stageBottomPad: 74,
    leftX: 100,
    colGap: 215,
    stageW: 168,
    nodeW: 112,
    nodeH: 58,
    rowYs: [128, 242, 356, 470, 584],
    labelH: 16,
  }

  function stageX(index: number) {
    return layout.leftX + index * layout.colGap
  }

  function measureNode(node: any) {
    const width = node.width || layout.nodeW
    const height = node.height || layout.nodeH
    const cx = stageX(node.stage)
    const y = layout.rowYs[node.row] + (node.yOffset || 0)
    return { ...node, width, height, cx, cy: y + height / 2, x: cx - width / 2, y }
  }

  const nodes = new Map<string, any>(asArray(dataflow.nodes).map((node: any) => [node.id, measureNode(node)]))
  const lastStageX = stageX(Math.max(0, asArray(dataflow.stages).length - 1))
  let maxNodeRight = 0
  let maxNodeBottom = 0
  for (const node of nodes.values()) {
    if (Number.isFinite(node.x + node.width)) maxNodeRight = Math.max(maxNodeRight, node.x + node.width)
    if (Number.isFinite(node.y + node.height)) maxNodeBottom = Math.max(maxNodeBottom, node.y + node.height)
  }
  const viewBox = [
    Math.max(rawViewBox[0], Math.ceil(Math.max(lastStageX + layout.stageW / 2, maxNodeRight) + 24)),
    Math.max(rawViewBox[1], Math.ceil(maxNodeBottom + layout.stageBottomPad)),
  ]
  const resolvedLabels = new Map<any, Point>()

  function labelFitOf(node: any) {
    const hasSub = node.sublabel != null && node.sublabel !== ''
    return fitBoxLabel(node.label, {
      width: node.width,
      height: node.height,
      fontSize: 10,
      charWidth: 6.2,
      lineHeight: 12,
      singleLineTolerance: 6,
      padTop: 6,
      padBottom: node.tag ? 17 : 6,
      subHeight: hasSub ? 12 : 0,
    })
  }

  function routeVia(flow: any, from: any, to: any, start: Point, end: Point): Point[] {
    if (flow.via) return flow.via
    switch (flow.route || 'auto') {
      case 'straight':
        return []
      case 'vertical-channel': {
        const x = flow.channelX ?? start[0] + (end[0] > start[0] ? 44 : -44)
        return [[x, start[1]], [x, end[1]]]
      }
      case 'bottom-channel': {
        const y = flow.channelY ?? Math.max(from.y + from.height, to.y + to.height) + 26
        return [[start[0], y], [end[0], y]]
      }
      case 'top-channel': {
        const y = flow.channelY ?? Math.min(from.y, to.y) - 24
        return [[start[0], y], [end[0], y]]
      }
      case 'auto':
      default: {
        if (Math.abs(start[1] - end[1]) < 4) return []
        const midX = start[0] + (end[0] - start[0]) / 2
        return [[midX, start[1]], [midX, end[1]]]
      }
    }
  }

  const pathCache = new Map<any, { d: string; points: Point[] }>()
  function pathFor(flow: any) {
    if (pathCache.has(flow)) return pathCache.get(flow)!
    const from = nodes.get(flow.from)
    const to = nodes.get(flow.to)
    const start = anchor(from, chosenSide(flow.fromSide, defaultFromSide(from, to)))
    const end = anchor(to, chosenSide(flow.toSide, defaultToSide(from, to)))
    const points: Point[] = [start, ...routeVia(flow, from, to, start, end), end]
    const routed = { d: polylinePath(points), points }
    pathCache.set(flow, routed)
    return routed
  }

  function validateDataflow() {
    const problems: string[] = []
    if (dataflow.schema_version !== 1) problems.push('Data-flow files must set "schema_version": 1.')
    if (dataflow.diagram_type !== 'dataflow') problems.push('Data-flow files must set "diagram_type": "dataflow".')
    if (!dataflow.meta?.title) problems.push('Data-flow files must include meta.title.')
    if (!Array.isArray(dataflow.stages) || dataflow.stages.length < 2) problems.push('Data-flow diagrams need at least two stages.')
    if (!Array.isArray(dataflow.nodes) || dataflow.nodes.length < 2) problems.push('Data-flow diagrams need at least two nodes.')
    if (!Array.isArray(dataflow.flows)) problems.push('Data-flow diagrams must include a flows array.')
    if (dataflow.cards !== undefined && !Array.isArray(dataflow.cards)) problems.push('Data-flow "cards" must be an array.')
    if (nodes.size !== asArray(dataflow.nodes).length) problems.push('Node ids must be unique.')

    const stageCount = asArray(dataflow.stages).length
    for (const node of nodes.values()) {
      if (typeof node.stage !== 'number' || node.stage < 0 || node.stage >= stageCount) {
        problems.push(`Node "${node.id}" uses invalid stage ${node.stage} — valid stages are 0..${stageCount - 1}.`)
      }
      if (typeof node.row !== 'number' || node.row < 0 || node.row >= layout.rowYs.length) {
        problems.push(`Node "${node.id}" uses invalid row ${node.row} — valid rows are 0..${layout.rowYs.length - 1}.`)
      }
      if (!isFinitePoint(node.x, node.y, node.cx, node.cy)) {
        problems.push(`Node "${node.id}" produced non-finite coordinates — check stage, row, width, height, and yOffset are numbers.`)
        continue
      }
      if (node.x < 24) {
        problems.push(`Node "${node.id}" exceeds the left bound of the viewBox — reduce node.width.`)
      }
      if (node.y < layout.stageY + layout.stageH + 22) {
        problems.push(`Node "${node.id}" overlaps the stage header — increase row or yOffset.`)
      }
      if (labelFitOf(node) === null) {
        const estLabelW = textUnits(node.label) * 6.2
        problems.push(`Label "${node.label}" (~${Math.round(estLabelW)}px) does not fit node "${node.id}" (${node.width}x${node.height}px) — shorten the label, move detail to sublabel, or increase node size.`)
      }
    }

    const nodeList = asArray(dataflow.nodes)
    for (let i = 0; i < nodeList.length; i += 1) {
      for (let j = i + 1; j < nodeList.length; j += 1) {
        const a = nodes.get(nodeList[i].id)
        const b = nodes.get(nodeList[j].id)
        if (rectsOverlap(a, b, 10)) {
          problems.push(`Nodes "${a.id}" and "${b.id}" are less than 10px apart — move one to another stage/row or adjust yOffset.`)
        }
      }
    }

    for (const flow of asArray(dataflow.flows)) {
      if (!nodes.has(flow.from)) problems.push(`Flow "${flow.label || flow.from}" references unknown source "${flow.from}".`)
      if (!nodes.has(flow.to)) problems.push(`Flow "${flow.label || flow.to}" references unknown target "${flow.to}".`)
      if (!flow.label) problems.push(`Flow "${flow.from}" -> "${flow.to}" must include a short data label.`)
      if (nodes.has(flow.from) && nodes.has(flow.to)) {
        const routed = pathFor(flow)
        const [start, end] = [routed.points[0], routed.points[routed.points.length - 1]]
        const distance = Math.hypot(end[0] - start[0], end[1] - start[1])
        if (distance < 12) problems.push(`Flow "${flow.label}" is too short (${Math.round(distance)}px; minimum 12px) — route it through a channel or spread its nodes.`)
      }
    }

    const nodeValues = [...nodes.values()]
    const labelRects: any[] = []
    for (const flow of asArray(dataflow.flows)) {
      if (!flow.label || !nodes.has(flow.from) || !nodes.has(flow.to)) continue
      const longestLine = Math.max(textUnits(flow.label), textUnits(flow.classification || ''))
      const width = Math.max(34, longestLine * 4.9 + 12)
      const height = flow.classification ? 27 : layout.labelH
      const [lx, ly] = resolveLabelPoint(flow, pathFor(flow).points, width, height, nodeValues, labelRects, 11)
      resolvedLabels.set(flow, [lx, ly])
      labelRects.push({ label: flow.label, x: lx - width / 2, y: ly - 11, width, height })
    }
    for (const rect of labelRects) {
      for (const node of nodes.values()) {
        if (rectsOverlap(rect, node, -2)) {
          problems.push(`Label "${rect.label}" overlaps node "${node.id}" — adjust labelDx/labelDy/labelSegment or set labelAt.`)
        }
      }
    }
    for (let i = 0; i < labelRects.length; i += 1) {
      for (let j = i + 1; j < labelRects.length; j += 1) {
        if (rectsOverlap(labelRects[i], labelRects[j], -2)) {
          problems.push(`Labels "${labelRects[i].label}" and "${labelRects[j].label}" overlap — adjust labelDx/labelDy.`)
        }
      }
    }

    if (problems.length) throw new Error(`Data-flow layout validation failed:\n- ${problems.join('\n- ')}`)
  }

  function renderStage(stage: any, index: number) {
    const cx = stageX(index)
    const x = cx - layout.stageW / 2
    const h = viewBox[1] - layout.stageY - layout.stageBottomPad
    return `        <rect x="${x}" y="${layout.stageY}" width="${layout.stageW}" height="${h}" rx="10" class="c-lane" stroke-width="1"/>
        <text x="${cx}" y="${layout.stageY + 22}" class="t-dim" font-size="9" font-weight="600" text-anchor="middle">${String(index + 1).padStart(2, '0')} / ${esc(stage.label)}</text>`
  }

  function renderNode(node: any) {
    const fill = componentFill[node.type] || 'c-external'
    const accent = componentText[node.type] || 't-muted'
    const hasSub = node.sublabel != null && node.sublabel !== ''
    const fit = labelFitOf(node) ?? { lines: [String(node.label ?? '')], fontSize: 10, lineHeight: 12 }
    let labelY = node.y + 21
    let subY = node.y + 37
    if (fit.lines.length > 1) {
      const availBottom = node.tag ? node.y + node.height - 15 : node.y + node.height
      const contentCenter = (node.y + availBottom) / 2
      const totalH = (fit.lines.length - 1) * fit.lineHeight + fit.fontSize + (hasSub ? 12 : 0)
      labelY = contentCenter - totalH / 2 + fit.fontSize * 0.85
      subY = labelY + (fit.lines.length - 1) * fit.lineHeight + 12
    }
    const labelText = renderTextLines(fit.lines, node.cx, labelY, fit.lineHeight, `class="t-primary" font-size="${fit.fontSize}" font-weight="600" text-anchor="middle"`)
    const tag = node.tag
      ? `\n        <text x="${node.cx}" y="${node.y + node.height - 11}" class="${accent}" font-size="7" text-anchor="middle">${esc(node.tag)}</text>`
      : ''
    return `        <rect x="${node.x}" y="${node.y}" width="${node.width}" height="${node.height}" rx="6" class="c-mask"/>
        <rect x="${node.x}" y="${node.y}" width="${node.width}" height="${node.height}" rx="6" class="${fill}" stroke-width="1.5"/>
        ${labelText}
        <text x="${node.cx}" y="${subY}" class="t-muted" font-size="7" text-anchor="middle">${esc(node.sublabel || '')}</text>${tag}`
  }

  function renderFlowPath(flow: any) {
    const [cls, marker] = arrowClassMap[flow.variant || 'default'] || arrowClassMap.default
    const routed = pathFor(flow)
    const strokeWidth = flow.width || (flow.variant === 'emphasis' ? 1.8 : 1.4)
    return `        <path d="${routed.d}" class="${cls}" stroke-width="${strokeWidth}" marker-end="url(#${marker})"/>`
  }

  function renderFlowLabel(flow: any) {
    const routed = pathFor(flow)
    const longestLine = Math.max(textUnits(flow.label), textUnits(flow.classification || ''))
    const labelW = Math.max(34, longestLine * 4.9 + 12)
    const labelH = flow.classification ? 27 : layout.labelH
    const [lx, ly] = resolvedLabels.get(flow) ?? resolveLabelPoint(flow, routed.points, labelW, labelH, [], [], 11)
    const classification = flow.classification
      ? `\n        <text x="${lx}" y="${ly + 11}" class="t-dim" font-size="7" text-anchor="middle">${esc(flow.classification)}</text>`
      : ''
    return `        <rect x="${lx - labelW / 2}" y="${ly - 11}" width="${labelW}" height="${labelH}" rx="4" class="c-mask"/>
        <text x="${lx}" y="${ly}" class="${variantAccent(flow.variant)}" font-size="8" text-anchor="middle">${esc(flow.label)}</text>${classification}`
  }

  function renderLegend() {
    const y = viewBox[1] - 36
    return `        <text x="214" y="${y - 20}" class="t-primary" font-size="10" font-weight="600">Legend</text>
        <path d="M 214 ${y} L 248 ${y}" class="a-emphasis" stroke-width="1.8" marker-end="url(#arrowhead-emphasis)"/>
        <text x="257" y="${y + 3}" class="t-muted" font-size="8">primary data</text>
        <path d="M 340 ${y} L 374 ${y}" class="a-security" stroke-width="1.4" marker-end="url(#arrowhead-security)"/>
        <text x="383" y="${y + 3}" class="t-muted" font-size="8">policy / PII</text>
        <path d="M 480 ${y} L 514 ${y}" class="a-dashed" stroke-width="1.4" marker-end="url(#arrowhead-dashed)"/>
        <text x="523" y="${y + 3}" class="t-muted" font-size="8">async batch</text>
        <rect x="625" y="${y - 8}" width="14" height="9" rx="2" class="c-database" stroke-width="1"/>
        <text x="646" y="${y}" class="t-muted" font-size="8">data store</text>`
  }

  function svgRootAttrs(meta: any, kind: string) {
    const name = meta?.subtitle ? `${meta.title} — ${meta.subtitle}` : (meta?.title ?? '')
    return `role="img" aria-label="${esc(`${name} (${kind})`)}"`
  }

  function renderSvg() {
    return `      <svg viewBox="0 0 ${viewBox[0]} ${viewBox[1]}" ${svgRootAttrs(dataflow.meta, 'data-flow diagram')}>
${renderDefinitions()}

        <rect width="100%" height="100%" fill="url(#grid)" />

${dataflow.stages.map(renderStage).join('\n\n')}

${asArray(dataflow.flows).map(renderFlowPath).join('\n')}

${[...nodes.values()].map(renderNode).join('\n\n')}

${asArray(dataflow.flows).map(renderFlowLabel).join('\n')}

${renderLegend()}
      </svg>`
  }

  validateDataflow()
  return renderSvg()
}

