import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  buildZone,
  clientToNormalized,
  containRect,
  frameMismatch,
  loadZone,
  normalizedToClient,
  parseZone,
  saveZone,
  segmentsIntersect,
  toPixels,
  validatePolygon,
  zoneStorageKey,
  type NormPoint,
  type ZoneStorage,
} from './zone.ts'

const W = 1920
const H = 1080
const QUAD: NormPoint[] = [{ x: 0.2, y: 0.2 }, { x: 0.8, y: 0.2 }, { x: 0.8, y: 0.8 }, { x: 0.2, y: 0.8 }]
const NOW = new Date('2026-10-21T10:00:00.000Z')

function fakeStorage(opts: { failGet?: boolean; failSet?: Error } = {}): ZoneStorage & { data: Map<string, string> } {
  const data = new Map<string, string>()
  return {
    data,
    getItem: (k) => { if (opts.failGet) throw new Error('SecurityError'); return data.get(k) ?? null },
    setItem: (k, v) => { if (opts.failSet) throw opts.failSet; data.set(k, v) },
  }
}

// --- coordinate mapping / letterboxing -------------------------------------

test('containRect pillarboxes a 16:9 image in a wide box', () => {
  assert.deepEqual(containRect(1000, 300, W, H), { left: (1000 - 300 * 16 / 9) / 2, top: 0, width: 300 * 16 / 9, height: 300 })
})

test('containRect letterboxes a 16:9 image in a tall box', () => {
  const r = containRect(800, 800, W, H)
  assert.equal(r.left, 0)
  assert.equal(r.width, 800)
  assert.equal(r.height, 450)
  assert.equal(r.top, 175)
})

test('containRect exact fit has no offsets; invalid inputs give an empty rect', () => {
  assert.deepEqual(containRect(960, 540, W, H), { left: 0, top: 0, width: 960, height: 540 })
  for (const [bw, bh, iw, ih] of [[0, 100, W, H], [100, 100, 0, H], [-1, 100, W, H], [NaN, 100, W, H]]) {
    assert.deepEqual(containRect(bw, bh, iw, ih), { left: 0, top: 0, width: 0, height: 0 })
  }
})

test('clientToNormalized maps the content rect and rejects padding', () => {
  const rect = containRect(800, 800, W, H) // top band 0..175 is letterbox padding
  assert.deepEqual(clientToNormalized(400, 400, rect), { x: 0.5, y: 0.5 })
  assert.deepEqual(clientToNormalized(0, 175, rect), { x: 0, y: 0 })
  assert.deepEqual(clientToNormalized(800, 625, rect), { x: 1, y: 1 })
  assert.equal(clientToNormalized(400, 100, rect), null) // in the letterbox bar
  assert.equal(clientToNormalized(400, 700, rect), null)
  assert.deepEqual(clientToNormalized(400, 100, rect, true), { x: 0.5, y: 0 }) // drag clamps
  assert.equal(clientToNormalized(1, 1, { left: 0, top: 0, width: 0, height: 0 }), null)
})

test('normalised points stay on the same image feature across resizes', () => {
  const p = { x: 0.37, y: 0.81 }
  for (const [bw, bh] of [[800, 800], [1600, 400], [333, 1000], [1920, 1080]]) {
    const rect = containRect(bw, bh, W, H)
    const c = normalizedToClient(p, rect)
    const back = clientToNormalized(c.x, c.y, rect)!
    assert.ok(Math.abs(back.x - p.x) < 1e-9 && Math.abs(back.y - p.y) < 1e-9, `${bw}x${bh}`)
  }
})

test('toPixels scales with frame size', () => {
  assert.deepEqual(toPixels([{ x: 0.5, y: 0.25 }], W, H), [{ x: 960, y: 270 }])
  assert.deepEqual(toPixels([{ x: 0.5, y: 0.25 }], 1280, 720), [{ x: 640, y: 180 }])
})

test('frameMismatch reports dimension and aspect differences', () => {
  const zone = buildZone('dev', { width: W, height: H }, QUAD, null, NOW)
  assert.deepEqual(frameMismatch(zone, W, H), { dimensions: false, aspect: false })
  assert.deepEqual(frameMismatch(zone, 1280, 720), { dimensions: true, aspect: false })
  assert.deepEqual(frameMismatch(zone, 640, 480), { dimensions: true, aspect: true })
})

// --- polygon validation -----------------------------------------------------

test('valid triangle, quad, concave L and 8-gon pass', () => {
  assert.deepEqual(validatePolygon(QUAD.slice(0, 3), W, H), [])
  assert.deepEqual(validatePolygon(QUAD, W, H), [])
  const L = [{ x: 0.1, y: 0.1 }, { x: 0.4, y: 0.1 }, { x: 0.4, y: 0.6 }, { x: 0.9, y: 0.6 }, { x: 0.9, y: 0.9 }, { x: 0.1, y: 0.9 }]
  assert.deepEqual(validatePolygon(L, W, H), [])
  const oct = Array.from({ length: 8 }, (_, i) => ({ x: 0.5 + 0.4 * Math.cos(i * Math.PI / 4), y: 0.5 + 0.4 * Math.sin(i * Math.PI / 4) }))
  assert.deepEqual(validatePolygon(oct, W, H), [])
})

test('wrong vertex counts are rejected', () => {
  assert.match(validatePolygon(QUAD.slice(0, 2), W, H)[0], /3–8 points \(it has 2\)/)
  const nine = Array.from({ length: 9 }, (_, i) => ({ x: 0.5 + 0.4 * Math.cos(i), y: 0.5 + 0.4 * Math.sin(i) }))
  assert.match(validatePolygon(nine, W, H)[0], /it has 9/)
})

test('invalid coordinates are rejected', () => {
  for (const bad of [{ x: NaN, y: 0.5 }, { x: -0.1, y: 0.5 }, { x: 0.5, y: 1.1 }, { x: Infinity, y: 0 }]) {
    assert.deepEqual(validatePolygon([QUAD[0], QUAD[1], bad], W, H), ['Point 3 is outside the image.'])
  }
  assert.match(validatePolygon(QUAD, 0, H)[0], /no size/)
})

test('duplicate and near-duplicate vertices are rejected', () => {
  assert.match(validatePolygon([QUAD[0], QUAD[1], QUAD[2], { ...QUAD[2] }], W, H)[0], /Points 3 and 4 are too close/)
  assert.match(validatePolygon([QUAD[0], QUAD[1], { x: 0.8, y: 0.205 }, QUAD[3]], W, H)[0], /Points 2 and 3 are too close/)
})

test('collinear and near-zero-area polygons are rejected', () => {
  assert.match(validatePolygon([{ x: 0.1, y: 0.5 }, { x: 0.5, y: 0.5 }, { x: 0.9, y: 0.5 }], W, H)[0], /too small or its points are in a line/)
  assert.match(validatePolygon([{ x: 0.1, y: 0.5 }, { x: 0.9, y: 0.5 }, { x: 0.5, y: 0.502 }], W, H)[0], /too small/)
})

test('self-intersecting polygons are rejected', () => {
  const bowtie = [{ x: 0.2, y: 0.2 }, { x: 0.8, y: 0.8 }, { x: 0.8, y: 0.2 }, { x: 0.2, y: 0.8 }]
  assert.match(validatePolygon(bowtie, W, H)[0], /Edges 1–2 and 3–4 cross/)
  // Point 5 lies on edge 1–2: a non-adjacent edge touches it
  const touching = [{ x: 0.2, y: 0.2 }, { x: 0.8, y: 0.2 }, { x: 0.8, y: 0.8 }, { x: 0.5, y: 0.5 }, { x: 0.5, y: 0.2 }, { x: 0.2, y: 0.8 }]
  assert.ok(validatePolygon(touching, W, H).some((e) => /cross/.test(e)))
})

test('segmentsIntersect handles crossing, touching, collinear and disjoint cases', () => {
  const p = (x: number, y: number) => ({ x, y })
  assert.equal(segmentsIntersect(p(0, 0), p(2, 2), p(0, 2), p(2, 0)), true)
  assert.equal(segmentsIntersect(p(0, 0), p(2, 0), p(1, 0), p(1, 5)), true)
  assert.equal(segmentsIntersect(p(0, 0), p(2, 0), p(1, 0), p(3, 0)), true)
  assert.equal(segmentsIntersect(p(0, 0), p(1, 0), p(2, 0), p(3, 0)), false)
  assert.equal(segmentsIntersect(p(0, 0), p(1, 1), p(0, 1), p(0.4, 0.6)), false)
})

// --- schema, export and storage --------------------------------------------

test('exported zone has exactly the documented structure', () => {
  const zone = buildZone('ava1.ring.device.X', { width: W, height: H }, QUAD, null, NOW)
  assert.deepEqual(Object.keys(zone).sort(), ['createdAt', 'deviceId', 'image', 'kind', 'schemaVersion', 'updatedAt', 'vertices'])
  assert.equal(zone.schemaVersion, 1)
  assert.equal(zone.kind, 'accessible_route')
  assert.deepEqual(zone.image, { width: W, height: H })
  assert.equal(zone.createdAt, NOW.toISOString())
  assert.equal(parseZone(zone).ok, true)
  const later = buildZone('ava1.ring.device.X', { width: W, height: H }, QUAD, zone, new Date('2026-10-22T00:00:00Z'))
  assert.equal(later.createdAt, zone.createdAt)
  assert.notEqual(later.updatedAt, zone.updatedAt)
})

test('parseZone rejects malformed structures', () => {
  const good = buildZone('dev', { width: W, height: H }, QUAD, null, NOW)
  const cases: unknown[] = [
    null,
    'zone',
    { ...good, schemaVersion: 2 },
    { ...good, kind: 'other' },
    { ...good, deviceId: '' },
    { ...good, image: { width: 0, height: H } },
    { ...good, image: { width: 1.5, height: H } },
    { ...good, image: { ...good.image, dataUrl: 'data:image/jpeg;base64,AAAA' } }, // frames must never be stored
    { ...good, frame: 'data:image/jpeg;base64,AAAA' },
    { ...good, vertices: QUAD.slice(0, 2) },
    { ...good, vertices: [{ x: '0.2', y: 0.2 }, ...QUAD.slice(1)] },
    { ...good, vertices: [{ x: 0.2, y: 0.8 }, { x: 0.8, y: 0.2 }, { x: 0.8, y: 0.8 }, { x: 0.2, y: 0.2 }] }, // bowtie
    { ...good, createdAt: 'yesterday' },
    (({ updatedAt, ...rest }) => rest)(good),
  ]
  for (const c of cases) {
    const r = parseZone(c)
    assert.equal(r.ok, false, JSON.stringify(c))
    assert.ok(!r.ok && r.error.length > 0)
  }
})

test('save then load round-trips for the same device', () => {
  const storage = fakeStorage()
  const zone = buildZone('dev-1', { width: W, height: H }, QUAD, null, NOW)
  assert.deepEqual(saveZone(storage, zone), { ok: true })
  assert.deepEqual(loadZone(storage, 'dev-1'), { ok: true, zone })
  assert.deepEqual(loadZone(storage, 'dev-2'), { ok: true, zone: null })
  assert.equal(Array.from(storage.data.values()).some((v) => v.includes('data:image')), false)
})

test('malformed localStorage data produces a clear error, never a throw', () => {
  const storage = fakeStorage()
  const key = zoneStorageKey('dev-1')
  const zone = buildZone('dev-1', { width: W, height: H }, QUAD, null, NOW)
  const bad: Array<[string, RegExp]> = [
    ['{not json', /not valid JSON/],
    ['null', /invalid/],
    ['[]', /invalid/],
    [JSON.stringify({ ...zone, schemaVersion: 99 }), /invalid/],
    [JSON.stringify({ ...zone, vertices: [] }), /invalid/],
    [JSON.stringify({ ...zone, deviceId: 'someone-else' }), /different device/],
  ]
  for (const [raw, msg] of bad) {
    storage.data.set(key, raw)
    const r = loadZone(storage, 'dev-1')
    assert.equal(r.ok, false, raw)
    assert.match(!r.ok ? r.error : '', msg)
  }
})

test('storage failures are reported, and invalid zones are never written', () => {
  const zone = buildZone('dev-1', { width: W, height: H }, QUAD, null, NOW)
  const quota = Object.assign(new Error('exceeded'), { name: 'QuotaExceededError' })
  assert.match((saveZone(fakeStorage({ failSet: quota }), zone) as { error: string }).error, /full/)
  assert.match((saveZone(fakeStorage({ failSet: new Error('denied') }), zone) as { error: string }).error, /unavailable/)
  assert.match((loadZone(fakeStorage({ failGet: true }), 'dev-1') as { error: string }).error, /unavailable/)
  const storage = fakeStorage()
  const invalid = buildZone('dev-1', { width: W, height: H }, QUAD.slice(0, 2), null, NOW)
  assert.equal(saveZone(storage, invalid).ok, false)
  assert.equal(storage.data.size, 0)
})
