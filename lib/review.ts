// Human review of a camera-based route assessment: a pure state machine plus browser-storage helpers.
// Pure (no React, no `@/` imports, erasable TS only) so `node --test` can run it directly.
// It never records or implies AI-verified physical removal: resolutions are either attested by a
// person or explicitly simulated for a demo. Only non-image metadata is stored.

import { z } from 'zod'
import type { AnalysisResponse } from './analysis.ts'

export const REVIEW_SCHEMA_VERSION = 1
export const MAX_EVENTS = 50

const isoDate = z.string().refine((s) => !Number.isNaN(Date.parse(s)), 'must be an ISO 8601 date')

const AssessmentStatusSchema = z.enum(['potential_obstruction', 'uncertain', 'no_visible_obstruction'])

/** What is kept from an analysis: no image, data URL, boxes, evidence text or raw model reply. */
export const AssessmentSummarySchema = z
  .object({
    status: AssessmentStatusSchema,
    frameCapturedAt: isoDate,
    analysedAt: isoDate,
    model: z.string().max(128),
    region: z.string().max(32),
    objects: z
      .array(
        z
          .object({
            label: z.string().max(40),
            category: z.string().max(20),
            routeOverlap: z.enum(['overlaps', 'possible', 'none', 'unknown']),
            overlapScore: z.number().min(0).max(1),
          })
          .strict()
      )
      .max(20),
  })
  .strict()

export type AssessmentSummary = z.infer<typeof AssessmentSummarySchema>

const ResolutionSchema = z.enum(['user_attested_removal', 'simulated_demo'])
export type Resolution = z.infer<typeof ResolutionSchema>

const ReviewEventSchema = z
  .object({
    at: isoDate,
    actor: z.enum(['user', 'camera_assessment', 'demo_simulation']),
    type: z.enum(['opened', 'acknowledged', 'resolved', 'camera_recheck', 'reopened']),
    resolution: ResolutionSchema.optional(),
    summary: AssessmentSummarySchema.optional(),
  })
  .strict()

export type ReviewEvent = z.infer<typeof ReviewEventSchema>

const ReviewSchema = z
  .object({
    id: z.string().min(1).max(64),
    status: z.enum(['open', 'acknowledged', 'resolved']),
    resolution: ResolutionSchema.nullable(),
    lastRecheck: AssessmentStatusSchema.nullable(),
    createdAt: isoDate,
    updatedAt: isoDate,
    events: z.array(ReviewEventSchema).max(MAX_EVENTS),
  })
  .strict()

export type Review = z.infer<typeof ReviewSchema>
export type ReviewStatus = Review['status']

/**
 * Everything stored for one device. `lastFrameCapturedAt` is the capture time of the newest frame
 * already applied; it survives Close so the analysis still on screen cannot recreate a closed review,
 * and a recheck must come from a newly captured frame.
 */
export const ReviewRecordSchema = z
  .object({
    schemaVersion: z.literal(REVIEW_SCHEMA_VERSION),
    deviceId: z.string().min(1).max(512),
    lastFrameCapturedAt: isoDate.nullable(),
    review: ReviewSchema.nullable(),
  })
  .strict()

export type ReviewRecord = z.infer<typeof ReviewRecordSchema>

export const emptyRecord = (deviceId: string): ReviewRecord => ({
  schemaVersion: REVIEW_SCHEMA_VERSION,
  deviceId,
  lastFrameCapturedAt: null,
  review: null,
})

// ---------------------------------------------------------------------------
// Labels (the only wording the UI uses for resolutions)
// ---------------------------------------------------------------------------

export const RESOLUTION_LABEL: Record<Resolution, string> = {
  user_attested_removal: 'Resolved: a person attested they inspected the route and removed the obstruction (not verified by camera)',
  simulated_demo: 'Resolved: simulated resident-confirmed removal (demo only; nothing was physically inspected or verified)',
}

export const RECHECK_LABEL: Record<AssessmentSummary['status'], string> = {
  potential_obstruction: 'Camera recheck: potential obstruction',
  uncertain: 'Camera recheck: uncertain',
  no_visible_obstruction: 'Camera recheck: no visible obstruction detected (camera-based assessment, not proof of removal)',
}

// ---------------------------------------------------------------------------
// State machine
// ---------------------------------------------------------------------------

export function summarizeAssessment(result: AnalysisResponse, frameCapturedAt: Date): AssessmentSummary {
  return {
    status: result.status,
    frameCapturedAt: frameCapturedAt.toISOString(),
    analysedAt: result.analysedAt,
    model: result.model.slice(0, 128),
    region: result.region.slice(0, 32),
    objects: result.objects.slice(0, 20).map((o) => ({
      label: o.label.slice(0, 40),
      category: o.category.slice(0, 20),
      routeOverlap: o.routeOverlap,
      overlapScore: Math.min(1, Math.max(0, o.overlapRatio)),
    })),
  }
}

function withEvent(review: Review, event: ReviewEvent): Review {
  return { ...review, updatedAt: event.at, events: [...review.events, event].slice(-MAX_EVENTS) }
}

export type IngestOutcome = 'opened' | 'recheck' | 'reopened' | 'no_review_needed' | 'duplicate_frame'

/**
 * Apply a finished analysis. Ignored unless its frame was captured after the newest frame already
 * applied, so re-rendering, re-analysing the same frame or a closed review never replay it.
 */
export function ingestAnalysis(
  record: ReviewRecord,
  summary: AssessmentSummary,
  now: Date,
  newId: () => string
): { record: ReviewRecord; outcome: IngestOutcome } {
  const frameAt = Date.parse(summary.frameCapturedAt)
  if (record.lastFrameCapturedAt !== null && frameAt <= Date.parse(record.lastFrameCapturedAt)) {
    return { record, outcome: 'duplicate_frame' }
  }
  const at = now.toISOString()
  const base = { ...record, lastFrameCapturedAt: summary.frameCapturedAt }
  const review = record.review

  if (!review) {
    if (summary.status === 'no_visible_obstruction') return { record: base, outcome: 'no_review_needed' }
    const opened: Review = {
      id: newId(),
      status: 'open',
      resolution: null,
      lastRecheck: null,
      createdAt: at,
      updatedAt: at,
      events: [{ at, actor: 'camera_assessment', type: 'opened', summary }],
    }
    return { record: { ...base, review: opened }, outcome: 'opened' }
  }

  let next = withEvent({ ...review, lastRecheck: summary.status }, { at, actor: 'camera_assessment', type: 'camera_recheck', summary })
  if (summary.status === 'potential_obstruction' && review.status !== 'open') {
    next = withEvent({ ...next, status: 'open', resolution: null }, { at, actor: 'camera_assessment', type: 'reopened' })
    return { record: { ...base, review: next }, outcome: 'reopened' }
  }
  return { record: { ...base, review: next }, outcome: 'recheck' }
}

export type ReviewAction =
  | { type: 'acknowledge' }
  | { type: 'resolve'; resolution: 'user_attested_removal'; attested: boolean }
  | { type: 'resolve'; resolution: 'simulated_demo' }
  | { type: 'close' }

export type ActionResult = { ok: true; record: ReviewRecord } | { ok: false; error: string }

export function applyAction(record: ReviewRecord, action: ReviewAction, now: Date): ActionResult {
  const review = record.review
  if (!review) return { ok: false, error: 'There is no open review.' }
  if (action.type === 'close') return { ok: true, record: { ...record, review: null } }
  const at = now.toISOString()

  if (action.type === 'acknowledge') {
    if (review.status !== 'open') return { ok: false, error: `The review is already ${review.status}.` }
    return { ok: true, record: { ...record, review: withEvent({ ...review, status: 'acknowledged' }, { at, actor: 'user', type: 'acknowledged' }) } }
  }

  if (review.status === 'resolved') return { ok: false, error: 'The review is already resolved.' }
  if (review.status !== 'acknowledged') return { ok: false, error: 'Acknowledge the finding first.' }
  if (action.resolution === 'user_attested_removal' && !action.attested) {
    return { ok: false, error: 'Tick the box to confirm you personally inspected the route and removed the obstruction.' }
  }
  const actor = action.resolution === 'simulated_demo' ? 'demo_simulation' : 'user'
  const resolved = withEvent(
    { ...review, status: 'resolved', resolution: action.resolution },
    { at, actor, type: 'resolved', resolution: action.resolution }
  )
  return { ok: true, record: { ...record, review: resolved } }
}

// ---------------------------------------------------------------------------
// Browser storage (injected so tests can use a fake)
// ---------------------------------------------------------------------------

export type ReviewStorage = Pick<Storage, 'getItem' | 'setItem'>

export const reviewStorageKey = (deviceId: string) => `stepclear.review.v1:${deviceId}`

export type LoadReviewResult = { ok: true; record: ReviewRecord } | { ok: false; error: string }

export function loadReview(storage: ReviewStorage, deviceId: string): LoadReviewResult {
  let raw: string | null
  try {
    raw = storage.getItem(reviewStorageKey(deviceId))
  } catch {
    return { ok: false, error: 'Browser storage is unavailable, so the saved review could not be loaded.' }
  }
  if (raw === null) return { ok: true, record: emptyRecord(deviceId) }
  let json: unknown
  try {
    json = JSON.parse(raw)
  } catch {
    return { ok: false, error: 'The saved review is corrupt (not valid JSON).' }
  }
  const parsed = ReviewRecordSchema.safeParse(json)
  if (!parsed.success) return { ok: false, error: 'The saved review is invalid.' }
  if (parsed.data.deviceId !== deviceId) return { ok: false, error: 'The saved review belongs to a different device.' }
  return { ok: true, record: parsed.data }
}

export function saveReview(storage: ReviewStorage, record: ReviewRecord): { ok: true } | { ok: false; error: string } {
  const parsed = ReviewRecordSchema.safeParse(record)
  if (!parsed.success) return { ok: false, error: 'Review not saved: invalid data.' }
  try {
    storage.setItem(reviewStorageKey(record.deviceId), JSON.stringify(parsed.data))
    return { ok: true }
  } catch (err) {
    const quota = err instanceof Error && /quota/i.test(err.name + err.message)
    return { ok: false, error: quota ? 'Browser storage is full; the review was not saved.' : 'Browser storage is unavailable; the review was not saved.' }
  }
}
