/* Vendored from archify — github.com/tt-a1i/archify, MIT (renderers/sequence/render-sequence.mjs).
 * Ported to a pure `renderSequence(diagram) → svg` (no fs / HTML template / theme JS / cards). See ./LICENSE. */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { esc, fitBoxLabel, renderDefinitions, renderTextLines, textUnits } from './utils'
import { componentFill, arrowClassMap, rectsOverlap, asArray } from './geometry'

export function renderSequence(sequence: any): string {
  const rawParticipants = asArray(sequence.participants)
  const rawMessages = asArray(sequence.messages)
  const rawSegments = asArray(sequence.segments)
  const rawActivations = asArray(sequence.activations)

  // Keep upstream 86px/108px when every label already fits; widen cleanly for longer identifiers.
  const maxLabelW = rawParticipants.reduce(
    (max, p) => Math.max(max, Math.ceil(textUnits(p?.label) * 6.8 + 10)),
    86,
  )
  const participantW = Math.min(168, Math.max(86, maxLabelW))
  const colGap = Math.max(108, participantW + 22)
  const leftX = Math.max(62, Math.ceil(participantW / 2 + 20))
  const lifelineTop = 142
  const numericYs = rawMessages
    .map((m: any) => m?.y)
    .filter((y: any): y is number => typeof y === 'number' && Number.isFinite(y))
  const minMsgY = numericYs.length ? Math.min(...numericYs) : Infinity
  const yShift = minMsgY < lifelineTop + 18 ? lifelineTop + 18 - minMsgY : 0
  const maxMsgY = numericYs.length ? Math.max(...numericYs) + yShift : 0
  const maxActY = rawActivations.reduce(
    (max, a) => (typeof a?.to === 'number' && Number.isFinite(a.to) ? Math.max(max, a.to + yShift) : max),
    0,
  )
  const maxSegY = rawSegments.reduce(
    (max, s) => (typeof s?.to === 'number' && Number.isFinite(s.to) ? Math.max(max, s.to + yShift) : max),
    0,
  )
  const lastIdx = Math.max(0, rawParticipants.length - 1)
  const requiredW = Math.ceil(leftX + lastIdx * colGap + participantW / 2 + 40)
  const requiredH = Math.max(lifelineTop + 120 + 65, Math.ceil(Math.max(maxMsgY + 24, maxActY + 12, maxSegY + 12) + 65))
  const rawViewBox = sequence.meta?.viewBox || [920, 760]
  const viewBox = [Math.max(rawViewBox[0], requiredW), Math.max(rawViewBox[1], requiredH)]
  const layout = {
    topY: 72,
    participantW,
    participantH: 54,
    lifelineTop,
    lifelineBottom: viewBox[1] - 65,
    legendY: viewBox[1] - 54,
    leftX,
    colGap,
    labelH: 16,
  }
  const shiftedY = (y: number): number => y + yShift

  const arrowClass: Record<string, [string, string]> = {
    ...arrowClassMap,
    return: ['a-default', 'arrowhead'],
  }

  function participantX(index: number) {
    return layout.leftX + index * layout.colGap
  }

  const participants = new Map<string, any>(
    rawParticipants.map((participant: any, index: number) => [
      participant.id,
      { ...participant, index, cx: participantX(index), x: participantX(index) - layout.participantW / 2 },
    ]),
  )

  function labelFitOf(participant: any) {
    const hasSub = participant.sublabel != null && participant.sublabel !== ''
    return fitBoxLabel(participant.label, {
      width: layout.participantW,
      height: layout.participantH,
      fontSize: 11,
      charWidth: 6.8,
      lineHeight: 13,
      singleLineTolerance: 6,
      padTop: 6,
      padBottom: 6,
      subHeight: hasSub ? 12 : 0,
    })
  }

  function validateSequence() {
    const problems: string[] = []
    if (sequence.schema_version !== 1) problems.push('Sequence files must set "schema_version": 1.')
    if (sequence.diagram_type !== 'sequence') problems.push('Sequence files must set "diagram_type": "sequence".')
    if (!sequence.meta?.title) problems.push('Sequence files must include meta.title.')
    if (!Array.isArray(sequence.participants) || sequence.participants.length < 2) {
      problems.push('Sequence diagrams need at least two participants.')
    }
    if (participants.size !== rawParticipants.length) problems.push('Participant ids must be unique.')
    if (!Array.isArray(sequence.messages) || sequence.messages.length < 1) {
      problems.push('Sequence diagrams need at least one message.')
    }
    if (sequence.cards !== undefined && !Array.isArray(sequence.cards)) problems.push('Sequence "cards" must be an array.')
    for (const arr of ['segments', 'activations']) {
      if (sequence[arr] !== undefined && !Array.isArray(sequence[arr])) problems.push(`Sequence "${arr}" must be an array.`)
    }

    for (const participant of participants.values()) {
      if (labelFitOf(participant) === null) {
        const estLabelW = textUnits(participant.label) * 6.8
        problems.push(`Label "${participant.label}" (~${Math.round(estLabelW)}px) does not fit the ${layout.participantW}x${layout.participantH}px participant box — shorten it or move detail to sublabel.`)
      }
    }

    for (const message of rawMessages) {
      if (!participants.has(message.from)) problems.push(`Message "${message.label}" references unknown source "${message.from}".`)
      if (!participants.has(message.to)) problems.push(`Message "${message.label}" references unknown target "${message.to}".`)
      if (typeof message.y !== 'number' || !Number.isFinite(message.y)) problems.push(`Message "${message.label}" must provide a numeric y.`)
      if (participants.has(message.from) && participants.has(message.to)) {
        const distance = Math.abs(participants.get(message.to).cx - participants.get(message.from).cx)
        if (distance < 60) problems.push(`Message "${message.label}" spans ${Math.round(distance)}px (minimum 60px) — give its participants more column distance.`)
      }
    }

    const placed = rawMessages
      .filter((m: any) => participants.has(m.from) && participants.has(m.to) && typeof m.y === 'number')
      .map((m: any) => ({
        label: m.label,
        y: shiftedY(m.y),
        x1: Math.min(participants.get(m.from).cx, participants.get(m.to).cx),
        x2: Math.max(participants.get(m.from).cx, participants.get(m.to).cx),
      }))
      .sort((a: any, b: any) => a.y - b.y)
    for (let i = 0; i < placed.length; i += 1) {
      for (let j = i + 1; j < placed.length && placed[j].y - placed[i].y < 20; j += 1) {
        if (placed[i].x1 < placed[j].x2 && placed[j].x1 < placed[i].x2) {
          problems.push(`Messages "${placed[i].label}" and "${placed[j].label}" are less than 20px apart and share horizontal space — spread their y values.`)
        }
      }
    }

    const labelRects = rawMessages
      .filter((m: any) => participants.has(m.from) && participants.has(m.to) && typeof m.y === 'number')
      .map((m: any) => {
        const x1 = participants.get(m.from).cx
        const x2 = participants.get(m.to).cx
        const width = Math.max(34, textUnits(m.label) * 5.2 + 12)
        return { label: m.label, x: (x1 + x2) / 2 - width / 2, y: shiftedY(m.y) - 20, width, height: layout.labelH }
      })
    for (let i = 0; i < labelRects.length; i += 1) {
      for (let j = i + 1; j < labelRects.length; j += 1) {
        if (rectsOverlap(labelRects[i], labelRects[j], -2)) {
          problems.push(`Labels "${labelRects[i].label}" and "${labelRects[j].label}" overlap — spread their message y values or shorten the labels.`)
        }
      }
    }

    for (const segment of rawSegments) {
      if (segment.to <= segment.from) {
        problems.push(`Segment "${segment.label}" has invalid y range (from ${segment.from} to ${segment.to}) — "to" must be greater than "from".`)
      }
      if (shiftedY(segment.from) < layout.topY) {
        problems.push(`Segment "${segment.label}" extends above the timeline — increase segment.from.`)
      }
    }

    for (const activation of rawActivations) {
      if (!participants.has(activation.participant)) problems.push(`Activation references unknown participant "${activation.participant}".`)
      if (activation.to <= activation.from) problems.push(`Activation for "${activation.participant}" has invalid time range — "to" must be greater than "from".`)
    }

    if (problems.length) throw new Error(`Sequence layout validation failed:\n- ${problems.join('\n- ')}`)
  }

  function renderParticipant(participant: any) {
    const fill = componentFill[participant.type] || 'c-external'
    const hasSub = participant.sublabel != null && participant.sublabel !== ''
    const fit = labelFitOf(participant) ?? { lines: [String(participant.label ?? '')], fontSize: 11, lineHeight: 13 }
    let labelY = layout.topY + 22
    let subY = layout.topY + 39
    if (fit.lines.length > 1) {
      const contentCenter = layout.topY + layout.participantH / 2
      const totalH = (fit.lines.length - 1) * fit.lineHeight + fit.fontSize + (hasSub ? 12 : 0)
      labelY = contentCenter - totalH / 2 + fit.fontSize * 0.86
      subY = labelY + (fit.lines.length - 1) * fit.lineHeight + 12
    }
    const labelText = renderTextLines(fit.lines, participant.cx, labelY, fit.lineHeight, `class="t-primary" font-size="${fit.fontSize}" font-weight="600" text-anchor="middle"`)
    return `        <rect x="${participant.x}" y="${layout.topY}" width="${layout.participantW}" height="${layout.participantH}" rx="6" class="c-mask"/>
        <rect x="${participant.x}" y="${layout.topY}" width="${layout.participantW}" height="${layout.participantH}" rx="6" class="${fill}" stroke-width="1.5"/>
        ${labelText}
        <text x="${participant.cx}" y="${subY}" class="t-muted" font-size="7" text-anchor="middle">${esc(participant.sublabel)}</text>`
  }

  function renderLifeline(participant: any) {
    return `        <path d="M ${participant.cx} ${layout.lifelineTop} L ${participant.cx} ${layout.lifelineBottom}" class="a-default" stroke-width="0.8" stroke-dasharray="3,7"/>`
  }

  function renderSegment(segment: any) {
    const from = shiftedY(segment.from)
    const to = shiftedY(segment.to)
    return `        <rect x="48" y="${from}" width="${viewBox[0] - 96}" height="${to - from}" rx="10" class="c-lane" stroke-width="1"/>
        <text x="62" y="${from + 18}" class="t-dim" font-size="9" font-weight="600">${esc(segment.label)}</text>`
  }

  function renderActivation(activation: any) {
    const participant = participants.get(activation.participant)
    const fill = componentFill[activation.type] || componentFill[participant.type] || 'c-external'
    const x = participant.cx - 5
    const from = shiftedY(activation.from)
    const height = activation.to - activation.from
    return `        <rect x="${x}" y="${from}" width="10" height="${height}" rx="3" class="c-mask"/>
        <rect x="${x}" y="${from}" width="10" height="${height}" rx="3" class="${fill}" stroke-width="1"/>`
  }

  function messageLabel(message: any, x1: number, x2: number, yPos: number) {
    const center = (x1 + x2) / 2
    const y = yPos - 10
    const labelW = Math.max(34, textUnits(message.label) * 5.2 + 12)
    const accent =
      message.variant === 'security'
        ? 't-security'
        : message.variant === 'dashed'
          ? 't-messagebus'
          : message.variant === 'return'
            ? 't-muted'
            : 't-backend'
    return `        <rect x="${center - labelW / 2}" y="${y - 10}" width="${labelW}" height="${layout.labelH}" rx="3" class="c-mask"/>
        <text x="${center}" y="${y}" class="${accent}" font-size="9" text-anchor="middle">${esc(message.label)}</text>`
  }

  function renderMessage(message: any) {
    const from = participants.get(message.from)
    const to = participants.get(message.to)
    const yPos = shiftedY(message.y)
    const direction = to.cx > from.cx ? 1 : -1
    const start = from.cx + direction * 7
    const end = to.cx - direction * 7
    const [cls, marker] = arrowClass[message.variant || 'default'] || arrowClass.default
    const strokeWidth = message.variant === 'emphasis' ? 1.8 : 1.4
    const dash = message.variant === 'return' ? ' stroke-dasharray="3,5"' : ''
    const note = message.note
      ? `\n        <text x="${Math.min(start, end) + 12}" y="${yPos + 18}" class="t-dim" font-size="7">${esc(message.note)}</text>`
      : ''
    return `        <path d="M ${start} ${yPos} L ${end} ${yPos}" class="${cls}" stroke-width="${strokeWidth}"${dash} marker-end="url(#${marker})"/>
${messageLabel(message, start, end, yPos)}${note}`
  }

  function renderLegend() {
    const y = layout.legendY
    return `        <text x="150" y="${y - 20}" class="t-primary" font-size="10" font-weight="600">Legend</text>
        <path d="M 150 ${y} L 184 ${y}" class="a-emphasis" stroke-width="1.8" marker-end="url(#arrowhead-emphasis)"/>
        <text x="193" y="${y + 3}" class="t-muted" font-size="8">request</text>
        <path d="M 270 ${y} L 304 ${y}" class="a-default" stroke-width="1.4" stroke-dasharray="3,5" marker-end="url(#arrowhead)"/>
        <text x="313" y="${y + 3}" class="t-muted" font-size="8">return</text>
        <path d="M 385 ${y} L 419 ${y}" class="a-security" stroke-width="1.4" marker-end="url(#arrowhead-security)"/>
        <text x="428" y="${y + 3}" class="t-muted" font-size="8">security</text>
        <path d="M 530 ${y} L 564 ${y}" class="a-dashed" stroke-width="1.4" marker-end="url(#arrowhead-dashed)"/>
        <text x="573" y="${y + 3}" class="t-muted" font-size="8">async trace</text>`
  }

  function svgRootAttrs(meta: any, kind: string) {
    const name = meta?.subtitle ? `${meta.title} — ${meta.subtitle}` : (meta?.title ?? '')
    return `role="img" aria-label="${esc(`${name} (${kind})`)}"`
  }

  function renderSvg() {
    const participantList = [...participants.values()]
    return `      <svg viewBox="0 0 ${viewBox[0]} ${viewBox[1]}" ${svgRootAttrs(sequence.meta, 'sequence diagram')}>
${renderDefinitions()}

        <rect width="100%" height="100%" fill="url(#grid)" />

${asArray(sequence.segments).map(renderSegment).join('\n\n')}

${participantList.map(renderLifeline).join('\n')}

${asArray(sequence.messages).map(renderMessage).join('\n\n')}

${asArray(sequence.activations).map(renderActivation).join('\n')}

${participantList.map(renderParticipant).join('\n\n')}

${renderLegend()}
      </svg>`
  }

  validateSequence()
  return renderSvg()
}

