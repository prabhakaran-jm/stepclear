// Synthetic fixtures (test-only): hand-built analysis results, not real Bedrock output.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { AnalysisResponse } from './analysis.ts'
import {
  MAX_EVENTS,
  RECHECK_LABEL,
  RESOLUTION_LABEL,
  applyAction,
  emptyRecord,
  ingestAnalysis,
  loadReview,
  reviewStorageKey,
  saveReview,
  summarizeAssessment,
  type ReviewRecord,
  type ReviewStorage,
} from './review.ts'

const DEVICE = 'device-1'
const T = (min: number) => new Date(Date.UTC(2026, 9, 21, 10, min))
let ids = 0
const newId = () => `review-${++ids}`

function result(status: AnalysisResponse['status'], analysedMin = 0): AnalysisResponse {
  return {
    status,
    reasons: ['synthetic'],
    objects: [{
      label: 'cardboard box', category: 'parcel', confidence: 'high', evidence: 'A box on the doormat.',
      box: { x: 0.4, y: 0.6, w: 0.2, h: 0.2 }, overlapRatio: 0.8, routeOverlap: 'overlaps', transient: false,
    }],
    imageQuality: 'good',
    model: 'us.amazon.nova-2-lite-v1:0',
    region: 'us-east-1',
    analysedAt: T(analysedMin).toISOString(),
    latencyMs: 3000,
    disclaimer: 'Camera-based assessment only.',
  }
}

/** Analyse a frame captured at minute `frameMin`. */
function ingest(record: ReviewRecord, status: AnalysisResponse['status'], frameMin: number, analysedMin = frameMin) {
  return ingestAnalysis(record, summarizeAssessment(result(status, analysedMin), T(frameMin)), T(analysedMin), newId)
}

function act(record: ReviewRecord, action: Parameters<typeof applyAction>[1], min = 30) {
  const r = applyAction(record, action, T(min))
  assert.equal(r.ok, true, r.ok ? '' : r.error)
  return (r as { ok: true; record: ReviewRecord }).record
}

function fakeStorage(opts: { failGet?: boolean; failSet?: Error } = {}): ReviewStorage & { data: Map<string, string> } {
  const data = new Map<string, string>()
  return {
    data,
    getItem: (k) => { if (opts.failGet) throw new Error('SecurityError'); return data.get(k) ?? null },
    setItem: (k, v) => { if (opts.failSet) throw opts.failSet; data.set(k, v) },
  }
}

const opened = () => ingest(emptyRecord(DEVICE), 'potential_obstruction', 1).record

// --- summary (privacy) --------------------------------------------------------

test('summary keeps only non-image metadata', () => {
  const s = summarizeAssessment(result('potential_obstruction'), T(1))
  assert.deepEqual(Object.keys(s).sort(), ['analysedAt', 'frameCapturedAt', 'model', 'objects', 'region', 'status'])
  assert.deepEqual(s.objects[0], { label: 'cardboard box', category: 'parcel', routeOverlap: 'overlaps', overlapScore: 0.8 })
  const json = JSON.stringify(s)
  for (const banned of ['evidence', '"box"', 'dataUrl', 'base64', 'doormat']) assert.ok(!json.includes(banned), banned)
})

// --- opening ------------------------------------------------------------------

test('potential obstruction and uncertain results open a review; a clear result does not', () => {
  for (const status of ['potential_obstruction', 'uncertain'] as const) {
    const { record, outcome } = ingest(emptyRecord(DEVICE), status, 1)
    assert.equal(outcome, 'opened')
    assert.equal(record.review?.status, 'open')
    assert.equal(record.review?.events[0].type, 'opened')
    assert.equal(record.review?.events[0].actor, 'camera_assessment')
  }
  const clear = ingest(emptyRecord(DEVICE), 'no_visible_obstruction', 1)
  assert.equal(clear.outcome, 'no_review_needed')
  assert.equal(clear.record.review, null)
  assert.equal(clear.record.lastFrameCapturedAt, T(1).toISOString())
})

// --- acknowledge and resolve -----------------------------------------------------

test('acknowledge then user-attested resolution', () => {
  const ack = act(opened(), { type: 'acknowledge' })
  assert.equal(ack.review?.status, 'acknowledged')
  const done = act(ack, { type: 'resolve', resolution: 'user_attested_removal', attested: true })
  assert.equal(done.review?.status, 'resolved')
  assert.equal(done.review?.resolution, 'user_attested_removal')
  assert.deepEqual(done.review?.events.at(-1), { at: T(30).toISOString(), actor: 'user', type: 'resolved', resolution: 'user_attested_removal' })
})

test('user-attested resolution requires the attestation tick', () => {
  const r = applyAction(act(opened(), { type: 'acknowledge' }), { type: 'resolve', resolution: 'user_attested_removal', attested: false }, T(30))
  assert.equal(r.ok, false)
})

test('simulated demo resolution is recorded separately and never as a person or the camera', () => {
  const done = act(act(opened(), { type: 'acknowledge' }), { type: 'resolve', resolution: 'simulated_demo' })
  assert.equal(done.review?.resolution, 'simulated_demo')
  const ev = done.review?.events.at(-1)
  assert.equal(ev?.actor, 'demo_simulation')
  assert.equal(ev?.resolution, 'simulated_demo')
  assert.match(RESOLUTION_LABEL.simulated_demo, /demo only/)
  assert.match(RESOLUTION_LABEL.simulated_demo, /nothing was physically inspected or verified/)
  assert.match(RESOLUTION_LABEL.user_attested_removal, /not verified by camera/)
})

test('invalid transitions are refused', () => {
  assert.equal(applyAction(emptyRecord(DEVICE), { type: 'acknowledge' }, T(2)).ok, false) // no review
  assert.equal(applyAction(opened(), { type: 'resolve', resolution: 'simulated_demo' }, T(2)).ok, false) // not acknowledged
  const ack = act(opened(), { type: 'acknowledge' })
  assert.equal(applyAction(ack, { type: 'acknowledge' }, T(31)).ok, false)
  const done = act(ack, { type: 'resolve', resolution: 'simulated_demo' })
  assert.equal(applyAction(done, { type: 'acknowledge' }, T(32)).ok, false)
  assert.equal(applyAction(done, { type: 'resolve', resolution: 'user_attested_removal', attested: true }, T(32)).ok, false)
})

// --- rechecks need a newly captured frame ------------------------------------------

test('the same frame analysed again is ignored, even with a later analysedAt', () => {
  const rec = opened()
  const again = ingest(rec, 'potential_obstruction', 1, 20) // same frame (minute 1), analysed at minute 20
  assert.equal(again.outcome, 'duplicate_frame')
  assert.equal(again.record, rec)
  assert.equal(ingest(rec, 'no_visible_obstruction', 0, 25).outcome, 'duplicate_frame') // older frame
})

test('recheck on a new frame after resolution: clear keeps the resolution and never claims verification', () => {
  const done = act(act(opened(), { type: 'acknowledge' }), { type: 'resolve', resolution: 'simulated_demo' })
  const { record, outcome } = ingest(done, 'no_visible_obstruction', 40)
  assert.equal(outcome, 'recheck')
  assert.equal(record.review?.status, 'resolved')
  assert.equal(record.review?.resolution, 'simulated_demo')
  assert.equal(record.review?.lastRecheck, 'no_visible_obstruction')
  assert.equal(record.review?.events.at(-1)?.type, 'camera_recheck')
  assert.match(RECHECK_LABEL.no_visible_obstruction, /not proof of removal/)
})

test('recheck on a new frame that still shows the obstruction reopens the review', () => {
  const done = act(act(opened(), { type: 'acknowledge' }), { type: 'resolve', resolution: 'user_attested_removal', attested: true })
  const { record, outcome } = ingest(done, 'potential_obstruction', 40)
  assert.equal(outcome, 'reopened')
  assert.equal(record.review?.status, 'open')
  assert.equal(record.review?.resolution, null)
  assert.deepEqual(record.review?.events.slice(-2).map((e) => e.type), ['camera_recheck', 'reopened'])
})

test('an uncertain recheck leaves the status unchanged', () => {
  const ack = act(opened(), { type: 'acknowledge' })
  const { record } = ingest(ack, 'uncertain', 40)
  assert.equal(record.review?.status, 'acknowledged')
  assert.equal(record.review?.lastRecheck, 'uncertain')
})

// --- close and persistence ---------------------------------------------------------

test('closing does not let the analysis still on screen recreate the review', () => {
  const rec = opened()
  const closed = act(rec, { type: 'close' })
  assert.equal(closed.review, null)
  assert.equal(closed.lastFrameCapturedAt, T(1).toISOString())
  const replay = ingest(closed, 'potential_obstruction', 1, 50)
  assert.equal(replay.outcome, 'duplicate_frame')
  assert.equal(replay.record.review, null)
  assert.equal(ingest(closed, 'potential_obstruction', 60).outcome, 'opened') // a new frame can open a new review
})

test('a saved review is restored after reload without any analysis', () => {
  const storage = fakeStorage()
  const rec = act(opened(), { type: 'acknowledge' })
  assert.deepEqual(saveReview(storage, rec), { ok: true })
  const loaded = loadReview(storage, DEVICE) // simulated reload: only storage, no analysis in memory
  assert.equal(loaded.ok, true)
  if (loaded.ok) assert.deepEqual(loaded.record, rec)
  assert.deepEqual(loadReview(fakeStorage(), DEVICE), { ok: true, record: emptyRecord(DEVICE) })
})

test('a closed review stays closed after reload', () => {
  const storage = fakeStorage()
  saveReview(storage, act(opened(), { type: 'close' }))
  const loaded = loadReview(storage, DEVICE)
  assert.equal(loaded.ok && loaded.record.review, null)
  if (loaded.ok) assert.equal(ingest(loaded.record, 'potential_obstruction', 1, 99).outcome, 'duplicate_frame')
})

test('stored data contains no image or model evidence', () => {
  const storage = fakeStorage()
  saveReview(storage, act(opened(), { type: 'acknowledge' }))
  const raw = storage.data.get(reviewStorageKey(DEVICE)) ?? ''
  for (const banned of ['evidence', 'dataUrl', 'base64', 'doormat', '"box"']) assert.ok(!raw.includes(banned), banned)
})

test('malformed saved data gives a clear error, never a throw', () => {
  const storage = fakeStorage()
  const key = reviewStorageKey(DEVICE)
  for (const raw of ['{not json', 'null', '[]', '{"schemaVersion":2}']) {
    storage.data.set(key, raw)
    const r = loadReview(storage, DEVICE)
    assert.equal(r.ok, false, raw)
  }
  const withImage = { ...opened(), dataUrl: 'data:image/jpeg;base64,AAAA' }
  storage.data.set(key, JSON.stringify(withImage))
  assert.equal(loadReview(storage, DEVICE).ok, false) // strict schema rejects image fields
  storage.data.set(key, JSON.stringify({ ...opened(), deviceId: 'other' }))
  assert.equal(loadReview(storage, DEVICE).ok, false)
})

test('storage failures are reported', () => {
  assert.equal(loadReview(fakeStorage({ failGet: true }), DEVICE).ok, false)
  const quota = Object.assign(new Error('exceeded'), { name: 'QuotaExceededError' })
  const r = saveReview(fakeStorage({ failSet: quota }), opened())
  assert.equal(r.ok, false)
  if (!r.ok) assert.match(r.error, /full/)
  assert.equal(saveReview(fakeStorage(), { ...opened(), lastFrameCapturedAt: 'yesterday' }).ok, false)
})

test('the timeline keeps at most the newest events', () => {
  let rec = opened()
  for (let i = 0; i < MAX_EVENTS + 10; i++) rec = ingest(rec, 'uncertain', 100 + i).record
  assert.equal(rec.review?.events.length, MAX_EVENTS)
  assert.equal(rec.review?.events.at(-1)?.type, 'camera_recheck')
})
