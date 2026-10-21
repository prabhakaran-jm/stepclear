// Accessible-route zone: geometry, validation, schema and browser-storage helpers.
// Pure (no React, no `@/` imports, erasable TS only) so `node --test` can run it directly.

import { z } from 'zod'

export const ZONE_SCHEMA_VERSION = 1
export const MIN_VERTICES = 3
export const MAX_VERTICES = 8

/** A frame grabbed from the live video; kept in browser memory only. */
export interface CapturedFrame {
  dataUrl: string
  width: number
  height: number
  capturedAt: Date
}

/** Normalised image coordinate: 0..1, origin top-left. */
export interface NormPoint {
  x: number
  y: number
}

export interface Rect {
  left: number
  top: number
  width: number
  height: number
}

const EMPTY_RECT: Rect = { left: 0, top: 0, width: 0, height: 0 }

// ---------------------------------------------------------------------------
// Coordinate mapping
// ---------------------------------------------------------------------------

/** Rect occupied by an image drawn with `object-fit: contain` inside a box (letterbox/pillarbox aware). */
export function containRect(boxW: number, boxH: number, imgW: number, imgH: number): Rect {
  if (![boxW, boxH, imgW, imgH].every((n) => Number.isFinite(n) && n > 0)) return EMPTY_RECT
  const scale = Math.min(boxW / imgW, boxH / imgH)
  const width = imgW * scale
  const height = imgH * scale
  return { left: (boxW - width) / 2, top: (boxH - height) / 2, width, height }
}

export const clamp01 = (n: number) => Math.min(1, Math.max(0, n))

/**
 * Map a client (pointer) position to normalised image coordinates, where `rect` is the image's
 * on-screen content rect. Returns null outside the image unless `clamp` is set (used while dragging).
 */
export function clientToNormalized(clientX: number, clientY: number, rect: Rect, clamp = false): NormPoint | null {
  if (!(rect.width > 0 && rect.height > 0)) return null
  const x = (clientX - rect.left) / rect.width
  const y = (clientY - rect.top) / rect.height
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null
  if (clamp) return { x: clamp01(x), y: clamp01(y) }
  if (x < 0 || x > 1 || y < 0 || y > 1) return null
  return { x, y }
}

export function normalizedToClient(p: NormPoint, rect: Rect): { x: number; y: number } {
  return { x: rect.left + p.x * rect.width, y: rect.top + p.y * rect.height }
}

export function toPixels(points: NormPoint[], width: number, height: number): NormPoint[] {
  return points.map((p) => ({ x: p.x * width, y: p.y * height }))
}

// ---------------------------------------------------------------------------
// Polygon validation (computed in pixel space so non-square frames are measured correctly)
// ---------------------------------------------------------------------------

const MIN_VERTEX_GAP = 0.01 // fraction of the image diagonal
const MIN_AREA = 0.001 // fraction of the image area

function orient(a: NormPoint, b: NormPoint, c: NormPoint): number {
  return (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x)
}

function onSegment(a: NormPoint, b: NormPoint, p: NormPoint): boolean {
  return Math.min(a.x, b.x) <= p.x && p.x <= Math.max(a.x, b.x) && Math.min(a.y, b.y) <= p.y && p.y <= Math.max(a.y, b.y)
}

/** True if segments ab and cd share any point (crossing, touching or collinear overlap). */
export function segmentsIntersect(a: NormPoint, b: NormPoint, c: NormPoint, d: NormPoint): boolean {
  const o1 = orient(a, b, c)
  const o2 = orient(a, b, d)
  const o3 = orient(c, d, a)
  const o4 = orient(c, d, b)
  if (((o1 > 0 && o2 < 0) || (o1 < 0 && o2 > 0)) && ((o3 > 0 && o4 < 0) || (o3 < 0 && o4 > 0))) return true
  return (
    (o1 === 0 && onSegment(a, b, c)) ||
    (o2 === 0 && onSegment(a, b, d)) ||
    (o3 === 0 && onSegment(c, d, a)) ||
    (o4 === 0 && onSegment(c, d, b))
  )
}

export function polygonArea(points: NormPoint[]): number {
  let sum = 0
  for (let i = 0; i < points.length; i++) {
    const a = points[i]
    const b = points[(i + 1) % points.length]
    sum += a.x * b.y - b.x * a.y
  }
  return Math.abs(sum) / 2
}

/** Validate a closed route polygon. Returns user-facing error messages; empty means valid. */
export function validatePolygon(points: NormPoint[], width: number, height: number): string[] {
  if (!(width > 0 && height > 0)) return ['The captured frame has no size; capture a new frame.']
  const n = points.length
  if (n < MIN_VERTICES || n > MAX_VERTICES) return [`A route needs ${MIN_VERTICES}–${MAX_VERTICES} points (it has ${n}).`]

  const outside = points
    .map((p, i) => (Number.isFinite(p.x) && Number.isFinite(p.y) && p.x >= 0 && p.x <= 1 && p.y >= 0 && p.y <= 1 ? -1 : i))
    .filter((i) => i >= 0)
  if (outside.length) return outside.map((i) => `Point ${i + 1} is outside the image.`)

  const px = toPixels(points, width, height)
  const minGap = MIN_VERTEX_GAP * Math.hypot(width, height)
  const close: string[] = []
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      if (Math.hypot(px[i].x - px[j].x, px[i].y - px[j].y) < minGap) close.push(`Points ${i + 1} and ${j + 1} are too close together.`)
    }
  }
  if (close.length) return close

  // Crossings before area: a symmetric bowtie's signed area cancels to ~0 and would be misreported.
  const crossings: string[] = []
  const label = (i: number) => `${i + 1}–${((i + 1) % n) + 1}`
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      if (j === i + 1 || (i === 0 && j === n - 1)) continue // adjacent edges share a vertex
      if (segmentsIntersect(px[i], px[(i + 1) % n], px[j], px[(j + 1) % n])) {
        crossings.push(`Edges ${label(i)} and ${label(j)} cross; the route must not cross itself.`)
      }
    }
  }
  if (crossings.length) return crossings

  if (polygonArea(px) < MIN_AREA * width * height) return ['The route area is too small or its points are in a line.']
  return []
}

// ---------------------------------------------------------------------------
// Zone schema (exported structure for later analysis)
// ---------------------------------------------------------------------------

const isoDate = z.string().refine((s) => !Number.isNaN(Date.parse(s)), 'must be an ISO 8601 date')

export const ZoneSchema = z
  .object({
    schemaVersion: z.literal(ZONE_SCHEMA_VERSION),
    kind: z.literal('accessible_route'),
    deviceId: z.string().min(1).max(512),
    image: z.object({ width: z.number().int().positive(), height: z.number().int().positive() }).strict(),
    vertices: z.array(z.object({ x: z.number(), y: z.number() }).strict()).min(MIN_VERTICES).max(MAX_VERTICES),
    createdAt: isoDate,
    updatedAt: isoDate,
  })
  .strict()
  .superRefine((zone, ctx) => {
    for (const message of validatePolygon(zone.vertices, zone.image.width, zone.image.height)) {
      ctx.addIssue({ code: 'custom', path: ['vertices'], message })
    }
  })

export type AccessibleRouteZone = z.infer<typeof ZoneSchema>

export type ParseResult = { ok: true; zone: AccessibleRouteZone } | { ok: false; error: string }

/** Validate an unknown value as a zone. Never throws. */
export function parseZone(input: unknown): ParseResult {
  const result = ZoneSchema.safeParse(input)
  if (result.success) return { ok: true, zone: result.data }
  const error = result.error.issues
    .slice(0, 3)
    .map((i) => (i.path.length ? `${i.path.join('.')}: ${i.message}` : i.message))
    .join('; ')
  return { ok: false, error }
}

export function buildZone(
  deviceId: string,
  image: { width: number; height: number },
  vertices: NormPoint[],
  previous?: AccessibleRouteZone | null,
  now: Date = new Date()
): AccessibleRouteZone {
  return {
    schemaVersion: ZONE_SCHEMA_VERSION,
    kind: 'accessible_route',
    deviceId,
    image: { width: image.width, height: image.height },
    vertices: vertices.map((p) => ({ x: p.x, y: p.y })),
    createdAt: previous?.createdAt ?? now.toISOString(),
    updatedAt: now.toISOString(),
  }
}

/** How the current frame differs from the frame a zone was drawn on (cannot detect camera moves). */
export function frameMismatch(zone: AccessibleRouteZone, width: number, height: number) {
  const savedAspect = zone.image.width / zone.image.height
  return {
    dimensions: zone.image.width !== width || zone.image.height !== height,
    aspect: Math.abs(savedAspect - width / height) / savedAspect > 0.01,
  }
}

export function sameVertices(a: NormPoint[], b: NormPoint[]): boolean {
  return a.length === b.length && a.every((p, i) => p.x === b[i].x && p.y === b[i].y)
}

// ---------------------------------------------------------------------------
// Browser storage (injected so tests can use a fake)
// ---------------------------------------------------------------------------

export type ZoneStorage = Pick<Storage, 'getItem' | 'setItem'>

export const zoneStorageKey = (deviceId: string) => `stepclear.zone.v1:${deviceId}`

export type LoadResult = { ok: true; zone: AccessibleRouteZone | null } | { ok: false; error: string }

export function loadZone(storage: ZoneStorage, deviceId: string): LoadResult {
  let raw: string | null
  try {
    raw = storage.getItem(zoneStorageKey(deviceId))
  } catch {
    return { ok: false, error: 'Browser storage is unavailable, so the saved route could not be loaded.' }
  }
  if (raw === null) return { ok: true, zone: null }
  let json: unknown
  try {
    json = JSON.parse(raw)
  } catch {
    return { ok: false, error: 'The saved route is corrupt (not valid JSON). Draw and save it again.' }
  }
  const parsed = parseZone(json)
  if (!parsed.ok) return { ok: false, error: `The saved route is invalid (${parsed.error}). Draw and save it again.` }
  if (parsed.zone.deviceId !== deviceId) return { ok: false, error: 'The saved route belongs to a different device.' }
  return { ok: true, zone: parsed.zone }
}

export type SaveResult = { ok: true } | { ok: false; error: string }

export function saveZone(storage: ZoneStorage, zone: AccessibleRouteZone): SaveResult {
  const parsed = parseZone(zone)
  if (!parsed.ok) return { ok: false, error: `Route not saved: ${parsed.error}` }
  try {
    storage.setItem(zoneStorageKey(zone.deviceId), JSON.stringify(parsed.zone))
    return { ok: true }
  } catch (err) {
    const quota = err instanceof Error && /quota/i.test(err.name + err.message)
    return { ok: false, error: quota ? 'Browser storage is full; the route was not saved.' : 'Browser storage is unavailable; the route was not saved.' }
  }
}
