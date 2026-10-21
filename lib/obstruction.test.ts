// Synthetic geometry fixtures (test-only). Coordinates are hand-picked so expected areas can be
// checked by hand; they are not model output and are never used by the app.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  assessObject,
  assessRoute,
  measureOverlap,
  rectPolygonIntersectionArea,
  toNormBox,
  type Confidence,
  type DetectedObject,
  type ImageQuality,
} from './obstruction.ts'
import type { NormPoint } from './zone.ts'

// On a 1000×1000 frame, grid units equal pixels, so expected areas are easy to compute.
const S = 1000
const QUAD: NormPoint[] = [{ x: 0.2, y: 0.2 }, { x: 0.8, y: 0.2 }, { x: 0.8, y: 0.8 }, { x: 0.2, y: 0.8 }] // px 200..800
// Concave L: the top-right notch (x 500..900, y 100..500) is outside the route.
const L_ROUTE: NormPoint[] = [
  { x: 0.1, y: 0.1 }, { x: 0.5, y: 0.1 }, { x: 0.5, y: 0.5 }, { x: 0.9, y: 0.5 }, { x: 0.9, y: 0.9 }, { x: 0.1, y: 0.9 },
]

const obj = (bbox: unknown, confidence: Confidence = 'high', category = 'parcel', label = category): DetectedObject => ({
  label, category, confidence, evidence: 'synthetic fixture', bbox,
})
const one = (bbox: unknown, confidence: Confidence = 'high', route = QUAD, w = S, h = S) =>
  assessObject(obj(bbox, confidence), route, w, h)
const near = (actual: number, expected: number) => assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} ≉ ${expected}`)
const status = (imageQuality: ImageQuality, objects: DetectedObject[], route = QUAD) =>
  assessRoute({ imageQuality, objects }, route, S, S)

// --- rect ∩ polygon area -----------------------------------------------------

test('rectPolygonIntersectionArea matches hand-computed areas', () => {
  const tri: NormPoint[] = [{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 0, y: 100 }]
  assert.equal(rectPolygonIntersectionArea({ x0: 0, y0: 0, x1: 50, y1: 50 }, tri), 2500) // square fully inside
  assert.equal(rectPolygonIntersectionArea({ x0: 25, y0: 25, x1: 75, y1: 75 }, tri), 1250) // diagonal halves it
  assert.equal(rectPolygonIntersectionArea({ x0: 200, y0: 200, x1: 300, y1: 300 }, tri), 0) // disjoint
})

test('concave route is clipped correctly (notch area excluded)', () => {
  const r = measureOverlap({ x: 0.4, y: 0.4, w: 0.2, h: 0.2 }, L_ROUTE, S, S)
  near(r.overlapRatio, 0.75) // 40000 box − 10000 in the notch = 30000
})

// --- box validation (invalid localisation) ------------------------------------

test('toNormBox converts the 0–1000 grid to normalised coordinates', () => {
  assert.deepEqual(toNormBox([100, 200, 300, 600]), { ok: true, box: { x: 0.1, y: 0.2, w: 0.2, h: 0.4 } })
})

test('invalid boxes are rejected, never repaired', () => {
  const bad: unknown[] = [
    null, undefined, 'box', [1, 2, 3], [1, 2, 3, 4, 5],
    [500, 300, 400, 500], // x1 > x2 (not swapped)
    [400, 300, 400, 500], // zero width
    [300, 500, 400, 500], // zero height
    [-10, 300, 400, 500], [300, 300, 1001, 500],
    [Number.NaN, 300, 400, 500], [Infinity, 300, 400, 500], [300.5, 300, 400, 500], ['300', 300, 400, 500],
    [300, 300, 303, 500], // narrower than 5 units
    [0, 0, 1000, 950], // 95% of the frame
  ]
  for (const b of bad) assert.equal(toNormBox(b).ok, false, `expected rejection: ${JSON.stringify(b)}`)
})

test('an object with an invalid box is unknown, not none', () => {
  const r = one([500, 300, 400, 500])
  assert.equal(r.routeOverlap, 'unknown')
  assert.equal(r.box, null)
  assert.ok(r.boxIssue)
})

// --- per-object overlap ------------------------------------------------------

test('box fully inside the route overlaps', () => {
  const r = one([300, 300, 500, 500])
  assert.equal(r.overlapRatio, 1)
  assert.equal(r.routeOverlap, 'overlaps')
})

test('box far outside the route is none', () => {
  assert.equal(one([0, 0, 100, 100]).routeOverlap, 'none')
})

test('partial overlap reports the exact ratio', () => {
  const r = one([700, 300, 900, 500]) // 100×200 of a 200×200 box inside
  near(r.overlapRatio, 0.5)
  assert.equal(r.routeOverlap, 'overlaps')
})

test('a thin sliver of overlap is only possible', () => {
  const r = one([795, 300, 995, 500]) // 5×200 of 200×200 = 0.025 < 0.05
  near(r.overlapRatio, 0.025)
  assert.equal(r.routeOverlap, 'possible')
})

test('a box touching the route edge is possible, not none', () => {
  const r = one([800, 300, 1000, 500])
  assert.equal(r.overlapRatio, 0)
  assert.equal(r.routeOverlap, 'possible')
})

test('edge margin: within 2% of the diagonal is possible, beyond it is none', () => {
  // margin = 0.02 × hypot(1000, 1000) ≈ 28.3 px
  assert.equal(one([820, 300, 1000, 500]).routeOverlap, 'possible') // 20 px gap
  assert.equal(one([830, 300, 1000, 500]).routeOverlap, 'none') // 30 px gap
})

test('box inside the notch of a concave route is none; near the notch edge is possible', () => {
  assert.equal(one([620, 150, 860, 380], 'high', L_ROUTE).routeOverlap, 'none')
  assert.equal(one([510, 150, 700, 380], 'high', L_ROUTE).routeOverlap, 'possible') // 10 px from the notch wall
})

test('a box covering the whole route overlaps fully', () => {
  const r = one([100, 100, 900, 900])
  assert.equal(r.overlapRatio, 1)
  assert.equal(r.routeOverlap, 'overlaps')
})

test('low confidence with real overlap is possible, never overlaps', () => {
  assert.equal(one([300, 300, 500, 500], 'low').routeOverlap, 'possible')
  assert.equal(one([300, 300, 500, 500], 'medium').routeOverlap, 'overlaps')
})

test('margin is measured in pixels, so frame aspect matters', () => {
  // 25-unit gap: 48 px on a 1920-wide frame (> 44 px margin), 27 px on a 1080-wide frame (< 44 px margin)
  assert.equal(one([825, 300, 1000, 500], 'high', QUAD, 1920, 1080).routeOverlap, 'none')
  assert.equal(one([825, 300, 1000, 500], 'high', QUAD, 1080, 1920).routeOverlap, 'possible')
  // Area ratios are unchanged by per-axis scaling.
  near(one([700, 300, 900, 500], 'high', QUAD, 1920, 1080).overlapRatio, 0.5)
})

test('people and animals are counted, with a transient note', () => {
  const r = assessObject(obj([300, 300, 500, 500], 'high', 'person'), QUAD, S, S)
  assert.equal(r.routeOverlap, 'overlaps')
  assert.equal(r.transient, true)
  assert.equal(one([300, 300, 500, 500]).transient, false)
})

// --- overall status (Rev 3 priority) ----------------------------------------

const INSIDE = obj([300, 300, 500, 500])
const FAR = obj([0, 0, 100, 100], 'high', 'bin')

test('poor or unusable image is uncertain even when objects overlap the route', () => {
  for (const q of ['poor', 'unusable'] as const) {
    const a = status(q, [INSIDE])
    assert.equal(a.status, 'uncertain', q)
    assert.equal(a.objects[0].routeOverlap, 'overlaps') // still reported
    assert.ok(a.reasons.some((r) => r.includes('over the route')), q)
  }
})

test('poor or unusable image with no objects is uncertain', () => {
  assert.equal(status('poor', []).status, 'uncertain')
  assert.equal(status('unusable', []).status, 'uncertain')
})

test('good image with a reliable overlap is a potential obstruction', () => {
  assert.equal(status('good', [INSIDE]).status, 'potential_obstruction')
  assert.equal(status('good', [INSIDE, obj(null), obj([800, 300, 1000, 500])]).status, 'potential_obstruction')
})

test('good image with a person over the route is a potential obstruction with a note', () => {
  const a = status('good', [obj([300, 300, 500, 500], 'high', 'person')])
  assert.equal(a.status, 'potential_obstruction')
  assert.ok(a.reasons.some((r) => r.includes('may move')))
})

test('good image with only possible or unknown objects is uncertain', () => {
  assert.equal(status('good', [obj([300, 300, 500, 500], 'low')]).status, 'uncertain') // low confidence overlap
  assert.equal(status('good', [obj([795, 300, 995, 500])]).status, 'uncertain') // sliver
  assert.equal(status('good', [obj([800, 300, 1000, 500])]).status, 'uncertain') // edge contact
  assert.equal(status('good', [obj([500, 300, 400, 500])]).status, 'uncertain') // invalid box
  assert.equal(status('good', [obj(null), FAR]).status, 'uncertain') // unlocalised object
})

test('good image with no objects, or only far objects, has no visible obstruction', () => {
  assert.equal(status('good', []).status, 'no_visible_obstruction')
  const a = status('good', [FAR, obj([0, 900, 100, 1000], 'low', 'bag')])
  assert.equal(a.status, 'no_visible_obstruction')
  assert.deepEqual(a.objects.map((o) => o.routeOverlap), ['none', 'none'])
})
