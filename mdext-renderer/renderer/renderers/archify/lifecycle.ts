/* Vendored from archify — github.com/tt-a1i/archify, MIT (renderers/lifecycle/render-lifecycle.mjs).
 * Ported to a pure `renderLifecycle(diagram) → svg` (no fs / HTML template / theme JS / cards). See ./LICENSE. */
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
  arrowClassMap,
  variantAccent,
  type Point,
} from './geometry'

export function renderLifecycle(lifecycle: any): string {
  const rawViewBox = lifecycle.meta?.viewBox || [980, 660]
  const layout = {
    phaseY: 126,
    eventY: 278,
    outcomeY: 450,
    phaseW: 118,
    phaseH: 62,
    eventW: 126,
    eventH: 58,
    outcomeW: 118,
    outcomeH: 58,
    phaseXs: [94, 248, 402, 556, 710],
    eventXs: [402, 556, 710],
    outcomeXs: [402, 556, 710],
  }

  const typeClass: Record<string, string> = {
    start: 'c-frontend',
    active: 'c-backend',
    waiting: 'c-cloud',
    decision: 'c-security',
    success: 'c-database',
    failure: 'c-security',
    neutral: 'c-external',
    external: 'c-external',
  }
  const textClass: Record<string, string> = {
    start: 't-frontend',
    active: 't-backend',
    waiting: 't-cloud',
    decision: 't-security',
    success: 't-database',
    failure: 't-security',
    neutral: 't-muted',
    external: 't-muted',
  }

  function legendY() {
    return viewBox[1] - 98
  }

  function bandFor(lane: string) {
    if (lane === 'main') return 'phase'
    if (lane === 'terminal') return 'outcome'
    return 'event'
  }

  function measureState(state: any) {
    const isPhase = bandFor(state.lane) === 'phase'
    const isOutcome = bandFor(state.lane) === 'outcome'
    const width = state.width || (isPhase ? layout.phaseW : isOutcome ? layout.outcomeW : layout.eventW)
    const height = state.height || (isPhase ? layout.phaseH : isOutcome ? layout.outcomeH : layout.eventH)
    const xs = isPhase ? layout.phaseXs : isOutcome ? layout.outcomeXs : layout.eventXs
    const cx = xs[state.col] ?? xs[xs.length - 1]
    const y = (isPhase ? layout.phaseY : isOutcome ? layout.outcomeY : layout.eventY) + (state.yOffset || 0)
    return { ...state, width, height, x: cx - width / 2, y, cx, cy: y + height / 2 }
  }

  const states = new Map<string, any>(asArray(lifecycle.states).map((state: any) => [state.id, measureState(state)]))
  let maxStateRight = 0
  let maxStateBottom = 0
  for (const state of states.values()) {
    if (Number.isFinite(state.x + state.width)) maxStateRight = Math.max(maxStateRight, state.x + state.width)
    if (Number.isFinite(state.y + state.height)) maxStateBottom = Math.max(maxStateBottom, state.y + state.height)
  }
  const viewBox = [
    Math.max(rawViewBox[0], Math.ceil(maxStateRight + 32)),
    Math.max(rawViewBox[1], 566, Math.ceil(maxStateBottom + 124)),
  ]
  const resolvedLabels = new Map<any, Point>()

  function labelFitOf(state: any) {
    const hasSub = state.sublabel != null && state.sublabel !== ''
    return fitBoxLabel(state.label, {
      width: state.width,
      height: state.height,
      fontSize: 10,
      charWidth: 6.2,
      lineHeight: 12,
      singleLineTolerance: 6,
      padTop: state.step ? 16 : 6,
      padBottom: state.tag ? 17 : 6,
      subHeight: hasSub ? 12 : 0,
    })
  }

  function routeVia(transition: any, from: any, to: any, start: Point, end: Point): Point[] {
    if (transition.via) return transition.via
    switch (transition.route || 'auto') {
      case 'straight':
        return []
      case 'drop': {
        const y = transition.channelY ?? (start[1] + end[1]) / 2
        return [[start[0], y], [end[0], y]]
      }
      case 'bottom-channel': {
        const y = transition.channelY ?? Math.max(from.y + from.height, to.y + to.height) + 34
        return [[start[0], y], [end[0], y]]
      }
      case 'top-channel': {
        const y = transition.channelY ?? Math.min(from.y, to.y) - 28
        return [[start[0], y], [end[0], y]]
      }
      case 'right-channel': {
        const x = transition.channelX ?? Math.max(from.x + from.width, to.x + to.width) + 36
        return [[x, start[1]], [x, end[1]]]
      }
      case 'left-channel': {
        const x = transition.channelX ?? Math.min(from.x, to.x) - 36
        return [[x, start[1]], [x, end[1]]]
      }
      case 'auto':
      default: {
        if (from.lane === to.lane) return []
        const y = transition.channelY ?? (start[1] + end[1]) / 2
        return [[start[0], y], [end[0], y]]
      }
    }
  }

  const pathCache = new Map<any, { d: string; points: Point[] }>()
  function pathFor(transition: any) {
    if (pathCache.has(transition)) return pathCache.get(transition)!
    const from = states.get(transition.from)
    const to = states.get(transition.to)
    const start = anchor(from, chosenSide(transition.fromSide, defaultFromSide(from, to)))
    const end = anchor(to, chosenSide(transition.toSide, defaultToSide(from, to)))
    const points: Point[] = [start, ...routeVia(transition, from, to, start, end), end]
    const routed = { d: roundedPath(points, transition.cornerRadius ?? 10), points }
    pathCache.set(transition, routed)
    return routed
  }

  function validateLifecycle() {
    const problems: string[] = []
    if (lifecycle.schema_version !== 1) problems.push('Lifecycle files must set "schema_version": 1.')
    if (lifecycle.diagram_type !== 'lifecycle') problems.push('Lifecycle files must set "diagram_type": "lifecycle".')
    if (!lifecycle.meta?.title) problems.push('Lifecycle files must include meta.title.')
    if (!Array.isArray(lifecycle.lanes) || lifecycle.lanes.length < 1) problems.push('Lifecycle diagrams need at least one lane.')
    if (!Array.isArray(lifecycle.states) || lifecycle.states.length < 2) problems.push('Lifecycle diagrams need at least two states.')
    if (!Array.isArray(lifecycle.transitions)) problems.push('Lifecycle diagrams must include a transitions array.')
    if (lifecycle.cards !== undefined && !Array.isArray(lifecycle.cards)) problems.push('Lifecycle "cards" must be an array.')
    if (states.size !== asArray(lifecycle.states).length) problems.push('State ids must be unique.')

    const laneIds = new Set(asArray(lifecycle.lanes).map((lane: any) => lane.id))
    if (laneIds.size !== asArray(lifecycle.lanes).length) problems.push('Lane ids must be unique.')
    if (!laneIds.has('main')) {
      problems.push('Lifecycle diagrams need a lane with id "main" (the phase rail). Lane ids "main" and "terminal" are reserved: "main" maps to the top phase band, "terminal" to the bottom outcome band, and all other lanes share the middle event band.')
    }

    for (const state of states.values()) {
      if (!laneIds.has(state.lane)) {
        problems.push(`State "${state.id}" uses unknown lane "${state.lane}".`)
        continue
      }
      const band = bandFor(state.lane)
      const maxCol = band === 'phase' ? layout.phaseXs.length : band === 'outcome' ? layout.outcomeXs.length : layout.eventXs.length
      if (!Number.isInteger(state.col) || state.col < 0 || state.col >= maxCol) {
        problems.push(`State "${state.id}" uses invalid column ${state.col} — the ${band} band has integer columns 0..${maxCol - 1}.`)
        continue
      }
      if (!isFinitePoint(state.x, state.y, state.cx, state.cy)) {
        problems.push(`State "${state.id}" produced non-finite coordinates — check col, width, height, and yOffset are numbers.`)
        continue
      }
      if (state.x < 32) {
        problems.push(`State "${state.id}" exceeds the left bound of the diagram — reduce state.width.`)
      }
      if (state.y < 64) {
        problems.push(`State "${state.id}" overlaps the top header — increase yOffset.`)
      }
      if (labelFitOf(state) === null) {
        const estLabelW = textUnits(state.label) * 6.2
        problems.push(`Label "${state.label}" (~${Math.round(estLabelW)}px) does not fit state "${state.id}" (${state.width}x${state.height}px) — shorten the label, move detail to sublabel, or increase state size.`)
      }
    }

    const allStates = [...states.values()]
    for (let i = 0; i < allStates.length; i += 1) {
      for (let j = i + 1; j < allStates.length; j += 1) {
        if (rectsOverlap(allStates[i], allStates[j], 10)) {
          problems.push(`States "${allStates[i].id}" and "${allStates[j].id}" are less than 10px apart — move one to another col or separate them with yOffset (lanes other than "main"/"terminal" share one band).`)
        }
      }
    }

    for (const transition of asArray(lifecycle.transitions)) {
      if (!states.has(transition.from)) problems.push(`Transition "${transition.label || transition.from}" references unknown source "${transition.from}".`)
      if (!states.has(transition.to)) problems.push(`Transition "${transition.label || transition.to}" references unknown target "${transition.to}".`)
      if (states.has(transition.from) && states.has(transition.to)) {
        const routed = pathFor(transition)
        const [start, end] = [routed.points[0], routed.points[routed.points.length - 1]]
        const distance = Math.hypot(end[0] - start[0], end[1] - start[1])
        if (distance < 12) problems.push(`Transition "${transition.label || `${transition.from}->${transition.to}`}" is too short (${Math.round(distance)}px; minimum 12px) — route it through a channel or drop its label.`)
      }
    }

    const labelRects: any[] = []
    for (const transition of asArray(lifecycle.transitions)) {
      if (!transition.label || !states.has(transition.from) || !states.has(transition.to)) continue
      const longestLine = Math.max(textUnits(transition.label), textUnits(transition.note || ''))
      const width = Math.max(32, longestLine * 4.9 + 12)
      const height = transition.note ? 27 : 16
      const [lx, ly] = resolveLabelPoint(transition, pathFor(transition).points, width, height, allStates, labelRects, 11)
      resolvedLabels.set(transition, [lx, ly])
      labelRects.push({ label: transition.label, x: lx - width / 2, y: ly - 11, width, height })
    }
    for (const rect of labelRects) {
      for (const state of states.values()) {
        if (rectsOverlap(rect, state, -2)) {
          problems.push(`Label "${rect.label}" overlaps state "${state.id}" — adjust labelDx/labelDy/labelSegment or set labelAt.`)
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

    if (problems.length) throw new Error(`Lifecycle layout validation failed:\n- ${problems.join('\n- ')}`)
  }

  function bandTitles() {
    const lanes = asArray(lifecycle.lanes)
    const mainLane = lanes.find((lane: any) => lane.id === 'main')
    const terminalLane = lanes.find((lane: any) => lane.id === 'terminal')
    const eventLanes = lanes.filter((lane: any) => lane.id !== 'main' && lane.id !== 'terminal')
    return [
      mainLane?.label || 'Lifecycle phases',
      eventLanes.length ? eventLanes.map((lane: any) => lane.label).join(' + ') : 'Interruptions + recovery',
      terminalLane?.label || 'Outcomes',
    ]
  }

  function renderBands() {
    const right = viewBox[0] - 72
    const titles = bandTitles()
    return `        <path d="M 72 112 L ${right} 112" class="a-default" stroke-width="0.8" stroke-dasharray="3,8"/>
        <text x="72" y="100" class="t-dim" font-size="10" font-weight="600">01 / ${esc(titles[0])}</text>
        <path d="M 72 264 L ${right} 264" class="a-default" stroke-width="0.8" stroke-dasharray="3,8"/>
        <text x="72" y="252" class="t-dim" font-size="10" font-weight="600">02 / ${esc(titles[1])}</text>
        <path d="M 72 436 L ${right} 436" class="a-default" stroke-width="0.8" stroke-dasharray="3,8"/>
        <text x="72" y="424" class="t-dim" font-size="10" font-weight="600">03 / ${esc(titles[2])}</text>`
  }

  function renderState(state: any) {
    const fill = typeClass[state.type] || typeClass.neutral
    const accent = textClass[state.type] || 't-muted'
    const hasSub = state.sublabel != null && state.sublabel !== ''
    const fit = labelFitOf(state) ?? { lines: [String(state.label ?? '')], fontSize: 10, lineHeight: 12 }
    let labelY = state.y + 21
    let subY = state.y + 37
    if (fit.lines.length > 1) {
      const availTop = state.step ? state.y + 12 : state.y
      const availBottom = state.tag ? state.y + state.height - 15 : state.y + state.height
      const contentCenter = (availTop + availBottom) / 2
      const totalH = (fit.lines.length - 1) * fit.lineHeight + fit.fontSize + (hasSub ? 12 : 0)
      labelY = contentCenter - totalH / 2 + fit.fontSize * 0.85
      subY = labelY + (fit.lines.length - 1) * fit.lineHeight + 12
    }
    const labelText = renderTextLines(fit.lines, state.cx, labelY, fit.lineHeight, `class="t-primary" font-size="${fit.fontSize}" font-weight="600" text-anchor="middle"`)
    const tag = state.tag
      ? `\n        <text x="${state.cx}" y="${state.y + state.height - 11}" class="${accent}" font-size="7" text-anchor="middle">${esc(state.tag)}</text>`
      : ''
    const step = state.step
      ? `\n        <text x="${state.x + 10}" y="${state.y + 14}" class="${accent}" font-size="7" font-weight="700">${esc(state.step)}</text>`
      : ''
    return `        <rect x="${state.x}" y="${state.y}" width="${state.width}" height="${state.height}" rx="7" class="c-mask"/>
        <rect x="${state.x}" y="${state.y}" width="${state.width}" height="${state.height}" rx="7" class="${fill}" stroke-width="1.5"/>${step}
        ${labelText}
        <text x="${state.cx}" y="${subY}" class="t-muted" font-size="7" text-anchor="middle">${esc(state.sublabel || '')}</text>${tag}`
  }

  function renderTransitionPath(transition: any) {
    const [cls, marker] = arrowClassMap[transition.variant || 'default'] || arrowClassMap.default
    const routed = pathFor(transition)
    const strokeWidth = transition.width || (transition.variant === 'emphasis' ? 2 : 1.1)
    return `        <path d="${routed.d}" class="${cls}" stroke-width="${strokeWidth}" marker-end="url(#${marker})"/>`
  }

  function renderTransitionLabel(transition: any) {
    if (!transition.label) return ''
    const routed = pathFor(transition)
    const longestLine = Math.max(textUnits(transition.label), textUnits(transition.note || ''))
    const labelW = Math.max(32, longestLine * 4.9 + 12)
    const labelH = transition.note ? 27 : 16
    const [lx, ly] = resolvedLabels.get(transition) ?? resolveLabelPoint(transition, routed.points, labelW, labelH, [], [], 11)
    const note = transition.note
      ? `\n        <text x="${lx}" y="${ly + 11}" class="t-dim" font-size="7" text-anchor="middle">${esc(transition.note)}</text>`
      : ''
    return `        <rect x="${lx - labelW / 2}" y="${ly - 11}" width="${labelW}" height="${labelH}" rx="4" class="c-mask"/>
        <text x="${lx}" y="${ly}" class="${variantAccent(transition.variant)}" font-size="8" text-anchor="middle">${esc(transition.label)}</text>${note}`
  }

  function renderLegend() {
    const y = legendY()
    return `        <text x="220" y="${y - 20}" class="t-primary" font-size="10" font-weight="600">Legend</text>
        <rect x="220" y="${y - 8}" width="14" height="9" rx="2" class="c-backend" stroke-width="1"/>
        <text x="240" y="${y}" class="t-muted" font-size="7">active state</text>
        <rect x="325" y="${y - 8}" width="14" height="9" rx="2" class="c-cloud" stroke-width="1"/>
        <text x="345" y="${y}" class="t-muted" font-size="7">waiting</text>
        <rect x="415" y="${y - 8}" width="14" height="9" rx="2" class="c-database" stroke-width="1"/>
        <text x="435" y="${y}" class="t-muted" font-size="7">terminal success</text>
        <rect x="560" y="${y - 8}" width="14" height="9" rx="2" class="c-security" stroke-width="1"/>
        <text x="580" y="${y}" class="t-muted" font-size="7">failure / exit</text>`
  }

  function renderLifecycleRail() {
    const mainCols = [...states.values()].filter((state: any) => bandFor(state.lane) === 'phase').map((state: any) => state.col)
    if (!mainCols.length) return ''
    const railEnd = layout.phaseXs[Math.max(...mainCols)] + 38
    return `        <path d="M 154 ${layout.phaseY + 31} L ${railEnd} ${layout.phaseY + 31}" class="a-emphasis" stroke-width="2.2" marker-end="url(#arrowhead-emphasis)"/>`
  }

  function svgRootAttrs(meta: any, kind: string) {
    const name = meta?.subtitle ? `${meta.title} — ${meta.subtitle}` : (meta?.title ?? '')
    return `role="img" aria-label="${esc(`${name} (${kind})`)}"`
  }

  function renderSvg() {
    return `      <svg viewBox="0 0 ${viewBox[0]} ${viewBox[1]}" ${svgRootAttrs(lifecycle.meta, 'lifecycle diagram')}>
${renderDefinitions()}

        <rect width="100%" height="100%" fill="url(#grid)" />

${renderBands()}

${renderLifecycleRail()}

${asArray(lifecycle.transitions).map(renderTransitionPath).join('\n')}

${[...states.values()].map(renderState).join('\n\n')}

${asArray(lifecycle.transitions).map(renderTransitionLabel).join('\n')}

${renderLegend()}
      </svg>`
  }

  validateLifecycle()
  return renderSvg()
}

