// Deterministic route-obstruction assessment. The vision model only localises objects;
// this module alone decides whether a box touches the saved route polygon.
// Pure (no React, no `@/` imports, erasable TS only) so `node --test` can run it directly.

import { polygonArea, toPixels, type NormPoint } from './zone.ts'

export const BBOX_SCALE = 1000 // Nova grounding grid: [x1, y1, x2, y2] in 0..1000, origin top-left
export const MIN_BOX_SIDE = 5 // grid units; smaller boxes are treated as unreliable localisation
export const MAX_BOX_AREA = 0.9 // fraction of the frame; near full-frame boxes localise nothing
export const OVERLAP_MIN = 0.05 // overlap ratio needed for a reliable overlap
export const EDGE_MARGIN = 0.02 // fraction of the frame diagonal; closer than this counts as ambiguous

export const DISCLAIMER = 'Camera-based assessment only. A person must check the route before relying on it.'

export type Confidence = 'high' | 'medium' | 'low'
export type ImageQuality = 'good' | 'poor' | 'unusable'
export type RouteOverlap = 'overlaps' | 'possible' | 'none' | 'unknown'
export type AssessmentStatus = 'potential_obstruction' | 'no_visible_obstruction' | 'uncertain'

/** Axis-aligned box in normalised image coordinates (0..1, origin top-left). */
export interface NormBox {
  x: number
  y: number
  w: number
  h: number
}

export interface DetectedObject {
  label: string
  category: string
  confidence: Confidence
  evidence: string
  bbox: unknown // untrusted model output; validated by toNormBox
}

export interface AssessedObject {
  label: string
  category: string
  confidence: Confidence
  evidence: string
  box: NormBox | null
  boxIssue?: string
  overlapRatio: number
  routeOverlap: RouteOverlap
  transient: boolean
}

export interface Assessment {
  status: AssessmentStatus
  reasons: string[]
  objects: AssessedObject[]
}

const TRANSIENT = new Set(['person', 'animal'])

// ---------------------------------------------------------------------------
// Box validation: never repair or reorder model coordinates
// ---------------------------------------------------------------------------

export type BoxResult = { ok: true; box: NormBox } | { ok: false; issue: string }

export function toNormBox(bbox: unknown): BoxResult {
  if (bbox === null || bbox === undefined) return { ok: false, issue: 'No bounding box was given.' }
  if (!Array.isArray(bbox) || bbox.length !== 4) return { ok: false, issue: 'Bounding box must have exactly 4 values.' }
  if (!bbox.every((v) => Number.isInteger(v) && v >= 0 && v <= BBOX_SCALE)) {
    return { ok: false, issue: `Bounding box values must be whole numbers from 0 to ${BBOX_SCALE}.` }
  }
  const [x1, y1, x2, y2] = bbox as number[]
  if (x1 >= x2 || y1 >= y2) return { ok: false, issue: 'Bounding box corners are reversed or collapsed.' }
  if (x2 - x1 < MIN_BOX_SIDE || y2 - y1 < MIN_BOX_SIDE) return { ok: false, issue: 'Bounding box is too small to localise reliably.' }
  if ((x2 - x1) * (y2 - y1) > MAX_BOX_AREA * BBOX_SCALE * BBOX_SCALE) {
    return { ok: false, issue: 'Bounding box covers almost the whole frame, so it does not localise the object.' }
  }
  return { ok: true, box: { x: x1 / BBOX_SCALE, y: y1 / BBOX_SCALE, w: (x2 - x1) / BBOX_SCALE, h: (y2 - y1) / BBOX_SCALE } }
}

// ---------------------------------------------------------------------------
// Geometry (pixel space, so non-square frames are measured correctly)
// ---------------------------------------------------------------------------

export interface PixelRect {
  x0: number
  y0: number
  x1: number
  y1: number
}

/**
 * Area of (polygon ∩ axis-aligned rect) via Sutherland–Hodgman. The clip window is convex, so a
 * concave route polygon is still clipped correctly (degenerate zero-width bridges add no area).
 */
export function rectPolygonIntersectionArea(rect: PixelRect, polygon: NormPoint[]): number {
  type Edge = { inside: (p: NormPoint) => boolean; cross: (a: NormPoint, b: NormPoint) => NormPoint }
  const atX = (x: number) => (a: NormPoint, b: NormPoint) => ({ x, y: a.y + ((b.y - a.y) * (x - a.x)) / (b.x - a.x) })
  const atY = (y: number) => (a: NormPoint, b: NormPoint) => ({ x: a.x + ((b.x - a.x) * (y - a.y)) / (b.y - a.y), y })
  const edges: Edge[] = [
    { inside: (p) => p.x >= rect.x0, cross: atX(rect.x0) },
    { inside: (p) => p.x <= rect.x1, cross: atX(rect.x1) },
    { inside: (p) => p.y >= rect.y0, cross: atY(rect.y0) },
    { inside: (p) => p.y <= rect.y1, cross: atY(rect.y1) },
  ]
  let out = polygon
  for (const edge of edges) {
    const input = out
    out = []
    for (let i = 0; i < input.length; i++) {
      const cur = input[i]
      const prev = input[(i + input.length - 1) % input.length]
      if (edge.inside(cur)) {
        if (!edge.inside(prev)) out.push(edge.cross(prev, cur))
        out.push(cur)
      } else if (edge.inside(prev)) {
        out.push(edge.cross(prev, cur))
      }
    }
    if (out.length < 3) return 0
  }
  return polygonArea(out)
}

/**
 * Overlap between a box and the route. `overlapRatio` is the intersection divided by the smaller of
 * the two areas, so a small object inside the route and a large object covering the whole route both
 * score 1. `nearEdge` is true when there is no overlap but the box lies within EDGE_MARGIN of the route.
 */
export function measureOverlap(box: NormBox, route: NormPoint[], width: number, height: number) {
  const poly = toPixels(route, width, height)
  const rect = { x0: box.x * width, y0: box.y * height, x1: (box.x + box.w) * width, y1: (box.y + box.h) * height }
  const inter = rectPolygonIntersectionArea(rect, poly)
  const boxArea = (rect.x1 - rect.x0) * (rect.y1 - rect.y0)
  const denom = Math.min(boxArea, polygonArea(poly))
  const overlapRatio = denom > 0 ? Math.min(1, inter / denom) : 0
  if (inter > 0) return { overlapRatio, nearEdge: false }
  const m = EDGE_MARGIN * Math.hypot(width, height)
  const grown = { x0: rect.x0 - m, y0: rect.y0 - m, x1: rect.x1 + m, y1: rect.y1 + m }
  return { overlapRatio: 0, nearEdge: rectPolygonIntersectionArea(grown, poly) > 0 }
}

// ---------------------------------------------------------------------------
// Assessment
// ---------------------------------------------------------------------------

export function assessObject(obj: DetectedObject, route: NormPoint[], width: number, height: number): AssessedObject {
  const base = {
    label: obj.label,
    category: obj.category,
    confidence: obj.confidence,
    evidence: obj.evidence,
    transient: TRANSIENT.has(obj.category),
  }
  const parsed = toNormBox(obj.bbox)
  if (!parsed.ok) return { ...base, box: null, boxIssue: parsed.issue, overlapRatio: 0, routeOverlap: 'unknown' }
  const { overlapRatio, nearEdge } = measureOverlap(parsed.box, route, width, height)
  let routeOverlap: RouteOverlap = 'none'
  if (overlapRatio >= OVERLAP_MIN && obj.confidence !== 'low') routeOverlap = 'overlaps'
  else if (overlapRatio > 0 || nearEdge) routeOverlap = 'possible'
  return { ...base, box: parsed.box, overlapRatio, routeOverlap }
}

/**
 * Overall status, first match wins:
 *   1. poor or unusable image            → uncertain (overlaps are still listed)
 *   2. good image, any reliable overlap  → potential_obstruction
 *   3. good image, any possible/unknown  → uncertain
 *   4. good image otherwise              → no_visible_obstruction
 */
export function assessRoute(
  detection: { imageQuality: ImageQuality; objects: DetectedObject[] },
  route: NormPoint[],
  width: number,
  height: number
): Assessment {
  const objects = detection.objects.map((o) => assessObject(o, route, width, height))
  const named = (kind: RouteOverlap) => objects.filter((o) => o.routeOverlap === kind).map((o) => o.label)
  const overlapping = named('overlaps')
  const possible = named('possible')
  const unknown = named('unknown')
  const reasons: string[] = []

  if (detection.imageQuality !== 'good') {
    reasons.push(`Image quality is ${detection.imageQuality}, so the frame cannot support a reliable assessment.`)
    if (overlapping.length) reasons.push(`Objects reported over the route: ${overlapping.join(', ')}.`)
    if (possible.length) reasons.push(`Objects possibly touching the route: ${possible.join(', ')}.`)
    return { status: 'uncertain', reasons, objects }
  }
  if (overlapping.length) {
    reasons.push(`Objects over the route: ${overlapping.join(', ')}.`)
    if (objects.some((o) => o.routeOverlap === 'overlaps' && o.transient)) reasons.push('People or animals may move away.')
    return { status: 'potential_obstruction', reasons, objects }
  }
  if (possible.length || unknown.length) {
    if (possible.length) reasons.push(`Objects possibly touching the route (low confidence or near its edge): ${possible.join(', ')}.`)
    if (unknown.length) reasons.push(`Objects that could not be located reliably: ${unknown.join(', ')}.`)
    return { status: 'uncertain', reasons, objects }
  }
  reasons.push(objects.length ? 'No detected object overlaps or is near the route.' : 'No objects were detected.')
  return { status: 'no_visible_obstruction', reasons, objects }
}
