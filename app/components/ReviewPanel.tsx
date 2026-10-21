'use client'

import { useEffect, useRef, useState } from 'react'
import type { AnalysisResponse } from '@/lib/analysis'
import {
  RECHECK_LABEL,
  RESOLUTION_LABEL,
  applyAction,
  emptyRecord,
  ingestAnalysis,
  loadReview,
  saveReview,
  summarizeAssessment,
  type AssessmentSummary,
  type ReviewAction,
  type ReviewEvent,
  type ReviewRecord,
  type ReviewStatus,
} from '@/lib/review'

export interface LatestAnalysis {
  result: AnalysisResponse
  frameCapturedAt: Date
}

interface ReviewPanelProps {
  deviceId?: string
  latest: LatestAnalysis | null
}

const STATUS_BADGE: Record<ReviewStatus, { text: string; className: string }> = {
  open: { text: 'Open', className: 'bg-red-700 text-white' },
  acknowledged: { text: 'Acknowledged', className: 'bg-amber-600 text-black' },
  resolved: { text: 'Resolved', className: 'bg-emerald-700 text-white' },
}

const ASSESSMENT_TEXT: Record<AssessmentSummary['status'], string> = {
  potential_obstruction: 'Potential obstruction',
  uncertain: 'Uncertain',
  no_visible_obstruction: 'No visible obstruction detected',
}

const ACTOR_TEXT: Record<ReviewEvent['actor'], string> = {
  user: 'You',
  camera_assessment: 'Camera assessment (Bedrock + route geometry)',
  demo_simulation: 'Demo simulation',
}

function eventText(e: ReviewEvent): string {
  switch (e.type) {
    case 'opened':
      return `Review opened: ${e.summary ? ASSESSMENT_TEXT[e.summary.status] : 'finding'}`
    case 'acknowledged':
      return 'Finding acknowledged'
    case 'resolved':
      return e.resolution ? RESOLUTION_LABEL[e.resolution] : 'Resolved'
    case 'camera_recheck':
      return e.summary ? RECHECK_LABEL[e.summary.status] : 'Camera recheck'
    case 'reopened':
      return 'Reopened: the camera recheck still shows a potential obstruction'
  }
}

function getStorage(): Storage | null {
  try {
    return window.localStorage
  } catch {
    return null
  }
}

/**
 * Review of the latest camera finding for this device. Restored from localStorage on load, so an
 * existing review never needs another Bedrock call. Stores metadata only (no images or evidence text).
 */
export function ReviewPanel({ deviceId, latest }: ReviewPanelProps) {
  const [record, setRecord] = useState<ReviewRecord | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [message, setMessage] = useState<string | null>(null)
  const [attested, setAttested] = useState(false)
  const [confirmClose, setConfirmClose] = useState(false)
  const applied = useRef<LatestAnalysis | null>(null)

  // Restore the saved review for this device.
  useEffect(() => {
    setRecord(null)
    setLoadError(null)
    setMessage(null)
    if (!deviceId) return
    const storage = getStorage()
    if (!storage) return setLoadError('Browser storage is unavailable, so reviews cannot be kept.')
    const loaded = loadReview(storage, deviceId)
    if (loaded.ok) setRecord(loaded.record)
    else setLoadError(loaded.error)
  }, [deviceId])

  const persist = (next: ReviewRecord) => {
    setRecord(next)
    const storage = getStorage()
    const saved = storage ? saveReview(storage, next) : { ok: false as const, error: 'Browser storage is unavailable; the review was not saved.' }
    if (!saved.ok) setMessage(saved.error)
  }

  // Apply each new analysis once. The frame cursor in the record ignores repeats of the same frame.
  useEffect(() => {
    if (!latest || !deviceId || latest === applied.current) return
    applied.current = latest
    const storage = getStorage()
    const loaded = storage ? loadReview(storage, deviceId) : null
    if (!loaded?.ok) return // load error is already shown; do not overwrite unreadable data
    const summary = summarizeAssessment(latest.result, latest.frameCapturedAt)
    const { record: next, outcome } = ingestAnalysis(loaded.record, summary, new Date(), () => crypto.randomUUID())
    if (outcome === 'duplicate_frame') {
      if (loaded.record.review) setMessage('That analysis used a frame already applied to this review. Capture a new frame to recheck.')
      return
    }
    setMessage(null)
    setAttested(false)
    setConfirmClose(false)
    persist(next)
  }, [latest, deviceId])

  const act = (action: ReviewAction) => {
    if (!record) return
    const r = applyAction(record, action, new Date())
    if (!r.ok) return setMessage(r.error)
    setMessage(null)
    setAttested(false)
    setConfirmClose(false)
    persist(r.record)
  }

  if (!deviceId) return null

  if (loadError) {
    return (
      <section className="bg-dash-card rounded-lg p-3 text-xs text-slate-200 space-y-2">
        <h3 className="text-sm font-semibold">Step 5 · Human review</h3>
        <p className="text-red-400">{loadError}</p>
        {getStorage() && (
          <button onClick={() => { setLoadError(null); persist(emptyRecord(deviceId)) }} className="underline text-slate-300">
            Discard the unreadable saved review
          </button>
        )}
      </section>
    )
  }

  const review = record?.review
  if (!review) {
    return message ? <p className="text-xs text-slate-400" aria-live="polite">{message}</p> : null
  }

  const badge = STATUS_BADGE[review.status]
  const lastSummary = [...review.events].reverse().find((e) => e.summary)?.summary

  return (
    <section aria-labelledby="review-heading" className="bg-dash-card rounded-lg p-3 text-xs text-slate-200 space-y-2">
      <div className="flex items-center gap-2">
        <h3 id="review-heading" className="text-sm font-semibold">Step 5 · Human review</h3>
        <span className={`px-2 py-0.5 rounded-full font-medium ${badge.className}`}>{badge.text}</span>
      </div>

      {review.resolution && <p className="font-medium">{RESOLUTION_LABEL[review.resolution]}</p>}
      {review.lastRecheck && <p className="text-slate-300">{RECHECK_LABEL[review.lastRecheck]}</p>}

      {lastSummary && (
        <div className="text-slate-300">
          <p>
            Latest camera assessment: <span className="font-medium">{ASSESSMENT_TEXT[lastSummary.status]}</span> · frame captured{' '}
            {new Date(lastSummary.frameCapturedAt).toLocaleTimeString()} · {lastSummary.model} ({lastSummary.region})
          </p>
          <ul className="list-disc ml-4">
            {lastSummary.objects.map((o, i) => (
              <li key={i}>
                {o.label} ({o.category}) — {o.routeOverlap}
                {o.overlapScore > 0 ? `, overlap score ${Math.round(o.overlapScore * 100)}%` : ''}
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className="space-y-2">
        {review.status === 'open' && (
          <button onClick={() => act({ type: 'acknowledge' })} className="px-3 py-1 rounded bg-dash-cyan text-black font-medium hover:bg-cyan-300">
            Acknowledge finding
          </button>
        )}
        {review.status === 'acknowledged' && (
          <>
            <label className="flex items-start gap-2">
              <input type="checkbox" checked={attested} onChange={(e) => setAttested(e.target.checked)} className="mt-0.5" />
              <span>I personally inspected the route and removed the obstruction.</span>
            </label>
            <div className="flex flex-wrap gap-2">
              <button
                onClick={() => act({ type: 'resolve', resolution: 'user_attested_removal', attested })}
                disabled={!attested}
                className={`px-3 py-1 rounded font-medium ${attested ? 'bg-emerald-600 text-white hover:bg-emerald-500' : 'bg-slate-600 text-slate-400 cursor-not-allowed'}`}
              >
                Record my resolution
              </button>
              <button
                onClick={() => act({ type: 'resolve', resolution: 'simulated_demo' })}
                className="px-3 py-1 rounded border border-dashed border-slate-400 text-slate-200 hover:bg-slate-600"
              >
                Simulate resident-confirmed removal (demo only)
              </button>
            </div>
          </>
        )}
        <p className="text-slate-400">To recheck, capture a new frame and click Analyse. Re-analysing the same frame does not count.</p>
      </div>

      <div aria-live="polite">{message && <p className="text-amber-300">{message}</p>}</div>

      <div>
        <h4 className="font-semibold mt-2">Timeline</h4>
        <ol className="space-y-0.5">
          {review.events.map((e, i) => (
            <li key={i} className="flex gap-2">
              <time dateTime={e.at} className="text-slate-400 shrink-0">{new Date(e.at).toLocaleTimeString()}</time>
              <span className="text-slate-400 shrink-0">{ACTOR_TEXT[e.actor]}:</span>
              <span>{eventText(e)}</span>
            </li>
          ))}
        </ol>
      </div>

      <div className="flex gap-2 items-center">
        {!confirmClose ? (
          <button onClick={() => setConfirmClose(true)} className="underline text-slate-400 hover:text-slate-200">
            Close review
          </button>
        ) : (
          <>
            <span>Close and delete this review from this browser?</span>
            <button onClick={() => act({ type: 'close' })} className="px-2 py-0.5 rounded bg-red-600 text-white hover:bg-red-500">
              Confirm close
            </button>
            <button onClick={() => setConfirmClose(false)} className="underline text-slate-400">
              Cancel
            </button>
          </>
        )}
      </div>
    </section>
  )
}
