/* Vendored from archify — github.com/tt-a1i/archify, MIT (renderers/shared/geometry.mjs).
 * Pure geometry helpers; no Node/DOM deps. Decoupled from archify's fs CLI for browser use.
 * See ./LICENSE. */
/* eslint-disable @typescript-eslint/no-explicit-any */

export type Point = [number, number]
export interface Rect {
  x: number
  y: number
  width: number
  height: number
  cx: number
  cy: number
}

export function asArray<T = any>(value: any): T[] {
  return Array.isArray(value) ? value : []
}

export function isFinitePoint(...coords: number[]): boolean {
  return coords.every((c) => Number.isFinite(c))
}

type RectLike = { x: number; y: number; width: number; height: number }
export function rectsOverlap(a: RectLike, b: RectLike, gap = 0): boolean {
  return !(
    a.x + a.width + gap <= b.x ||
    b.x + b.width + gap <= a.x ||
    a.y + a.height + gap <= b.y ||
    b.y + b.height + gap <= a.y
  )
}

export function anchor(rect: Rect, side: string): Point {
  switch (side) {
    case 'left':
      return [rect.x, rect.cy]
    case 'right':
      return [rect.x + rect.width, rect.cy]
    case 'top':
      return [rect.cx, rect.y]
    case 'bottom':
      return [rect.cx, rect.y + rect.height]
    default:
      return [rect.x + rect.width, rect.cy]
  }
}

export function defaultFromSide(from: Rect, to: Rect): string {
  if (to.cx < from.cx) return 'left'
  if (to.cx > from.cx) return 'right'
  if (to.cy > from.cy) return 'bottom'
  return 'top'
}

export function defaultToSide(from: Rect, to: Rect): string {
  if (to.cx < from.cx) return 'right'
  if (to.cx > from.cx) return 'left'
  if (to.cy > from.cy) return 'top'
  return 'bottom'
}

export function chosenSide(side: string | undefined, fallback: string): string {
  return side && side !== 'auto' ? side : fallback
}

export function polylinePath(points: Point[]): string {
  return points.map(([x, y], index) => `${index === 0 ? 'M' : 'L'} ${x} ${y}`).join(' ')
}

export function roundedPath(points: Point[], radius: number): string {
  if (points.length < 3 || radius <= 0) {
    return polylinePath(points)
  }
  const commands = [`M ${points[0][0]} ${points[0][1]}`]
  for (let i = 1; i < points.length - 1; i += 1) {
    const [px, py] = points[i - 1]
    const [cx, cy] = points[i]
    const [nx, ny] = points[i + 1]
    const prevLen = Math.hypot(cx - px, cy - py)
    const nextLen = Math.hypot(nx - cx, ny - cy)
    const r = Math.min(radius, prevLen / 2, nextLen / 2)
    if (r < 1) {
      commands.push(`L ${cx} ${cy}`)
      continue
    }
    const before = [cx - ((cx - px) / prevLen) * r, cy - ((cy - py) / prevLen) * r]
    const after = [cx + ((nx - cx) / nextLen) * r, cy + ((ny - cy) / nextLen) * r]
    commands.push(`L ${before[0]} ${before[1]}`)
    commands.push(`Q ${cx} ${cy} ${after[0]} ${after[1]}`)
  }
  const [endX, endY] = points[points.length - 1]
  commands.push(`L ${endX} ${endY}`)
  return commands.join(' ')
}

export function labelPoint(item: any, points: Point[]): Point {
  if (item.labelAt) return item.labelAt
  if (points.length === 2) {
    const [start, end] = points
    const midX = (start[0] + end[0]) / 2
    const dx = item.labelDx || 0
    const vertical = Math.abs(end[1] - start[1]) > Math.abs(end[0] - start[0])
    // Upstream anchors two-point routes at start[1] - 10, which puts un-offset vertical labels
    // inside the source box on downward edges. Center un-offset vertical labels in the corridor
    // (+3 centers the 14-16px mask pill on the segment midpoint); keep the start-relative anchor
    // when labelDy is explicitly authored so existing specs with labelDy workarounds stay valid.
    if (vertical && item.labelDy === undefined) return [midX + dx, (start[1] + end[1]) / 2 + 3]
    const baseY = vertical ? start[1] : (start[1] + end[1]) / 2
    return [midX + dx, baseY - 10 + (item.labelDy || 0)]
  }
  const segmentIndex = Math.min(points.length - 2, Math.max(0, item.labelSegment ?? 1))
  const a = points[segmentIndex]
  const b = points[segmentIndex + 1]
  return [(a[0] + b[0]) / 2 + (item.labelDx || 0), (a[1] + b[1]) / 2 - 10 + (item.labelDy || 0)]
}

/** Pick the default `labelPoint` when clear, or search deterministic nearby points along the edge's
 *  segments to avoid colliding with boxes and earlier edge labels. Explicit `labelAt` is respected. */
export function resolveLabelPoint(
  item: any,
  points: Point[],
  width: number,
  height: number,
  obstacles: readonly RectLike[],
  placedLabels: readonly RectLike[],
  rectTopOffset = 10,
): Point {
  const defaultPt = labelPoint(item, points)
  const rectOf = (pt: Point): RectLike => ({ x: pt[0] - width / 2, y: pt[1] - rectTopOffset, width, height })
  const isClear = (pt: Point): boolean => {
    const rect = rectOf(pt)
    if (rect.x < 4 || rect.y < 4) return false
    for (const box of obstacles) if (rectsOverlap(rect, box, -2)) return false
    for (const placed of placedLabels) if (rectsOverlap(rect, placed, -2)) return false
    return true
  }
  if (item.labelAt || isClear(defaultPt)) return defaultPt

  const segOrder: number[] = []
  const preferred = points.length === 2 ? 0 : Math.min(points.length - 2, Math.max(0, item.labelSegment ?? 1))
  segOrder.push(preferred)
  for (let i = 0; i < points.length - 1; i += 1) if (i !== preferred) segOrder.push(i)

  const candidates: Point[] = []
  for (const idx of segOrder) {
    const a = points[idx]
    const b = points[idx + 1]
    const dx = b[0] - a[0]
    const dy = b[1] - a[1]
    const mx = (a[0] + b[0]) / 2
    const my = (a[1] + b[1]) / 2
    if (Math.abs(dy) >= Math.abs(dx)) {
      const sideX = width / 2 + 10
      candidates.push(
        [mx, my + 3],
        [mx, my - 12],
        [mx, my + 18],
        [mx + sideX, my + 3],
        [mx - sideX, my + 3],
        [a[0] + dx * 0.35, a[1] + dy * 0.35 + 3],
        [a[0] + dx * 0.65, a[1] + dy * 0.65 + 3],
        [mx + sideX, a[1] + dy * 0.35 + 3],
        [mx - sideX, a[1] + dy * 0.35 + 3],
      )
    }
    else {
      candidates.push(
        [mx, my - 10],
        [mx, my + 16],
        [mx, my - 22],
        [mx, my + 28],
        [a[0] + dx * 0.35, my - 10],
        [a[0] + dx * 0.65, my - 10],
        [a[0] + dx * 0.35, my + 16],
        [a[0] + dx * 0.65, my + 16],
        [mx, my - 36],
        [mx, my + 44],
        [mx, my - 48],
        [mx, my + 56],
      )
    }
  }
  for (const candidate of candidates) if (isClear(candidate)) return candidate
  return defaultPt
}

export const componentFill: Record<string, string> = {
  frontend: 'c-frontend',
  backend: 'c-backend',
  database: 'c-database',
  cloud: 'c-cloud',
  security: 'c-security',
  messagebus: 'c-messagebus',
  external: 'c-external',
}

export const componentText: Record<string, string> = {
  frontend: 't-frontend',
  backend: 't-backend',
  database: 't-database',
  cloud: 't-cloud',
  security: 't-security',
  messagebus: 't-messagebus',
  external: 't-external',
}

export const arrowClassMap: Record<string, [string, string]> = {
  default: ['a-default', 'arrowhead'],
  emphasis: ['a-emphasis', 'arrowhead-emphasis'],
  security: ['a-security', 'arrowhead-security'],
  dashed: ['a-dashed', 'arrowhead-dashed'],
}

export function variantAccent(variant: string | undefined, { dashed = 't-messagebus' }: { dashed?: string } = {}): string {
  return variant === 'security'
    ? 't-security'
    : variant === 'emphasis'
      ? 't-backend'
      : variant === 'dashed'
        ? dashed
        : 't-muted'
}

