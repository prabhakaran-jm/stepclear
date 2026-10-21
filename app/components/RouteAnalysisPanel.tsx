'use client'

import { useEffect, useRef, useState } from 'react'
import { frameMismatch, loadZone, type AccessibleRouteZone, type CapturedFrame } from '@/lib/zone'
import type { AnalysisError, AnalysisResponse } from '@/lib/analysis'
import type { AssessedObject, AssessmentStatus, RouteOverlap } from '@/lib/obstruction'

interface RouteAnalysisPanelProps {
  frame: CapturedFrame | null
  deviceId?: string
  /** Called once per successful analysis (used by the review workflow). */
  onResult?: (result: AnalysisResponse, frameCapturedAt: Date) => void
}

type State =
  | { kind: 'idle' }
  | { kind: 'running' }
  | { kind: 'error'; message: string }
  | { kind: 'done'; result: AnalysisResponse; frame: CapturedFrame; zone: AccessibleRouteZone }

const STATUS_TEXT: Record<AssessmentStatus, { title: string; className: string }> = {
  potential_obstruction: { title: 'Potential obstruction — check in person', className: 'bg-red-900/60 border-red-500 text-red-100' },
  uncertain: { title: 'Uncertain — check in person', className: 'bg-amber-900/60 border-amber-500 text-amber-100' },
  no_visible_obstruction: {
    title: 'No visible obstruction detected in this frame — camera-based, check in person',
    className: 'bg-emerald-900/50 border-emerald-500 text-emerald-100',
  },
}

const OVERLAP_STYLE: Record<RouteOverlap, { stroke: string; text: string }> = {
  overlaps: { stroke: '#ef4444', text: 'overlaps route' },
  possible: { stroke: '#f59e0b', text: 'possibly touches route' },
  none: { stroke: '#94a3b8', text: 'not on route' },
  unknown: { stroke: '#64748b', text: 'location unreliable' },
}

const JPEG_PREFIX = 'data:image/jpeg;base64,'

/**
 * Sends the captured frame to the server for Bedrock object detection, only on an explicit click.
 * The route polygon goes to this app's server for the deterministic overlap check, never to Bedrock.
 */
export function RouteAnalysisPanel({ frame, deviceId, onResult }: RouteAnalysisPanelProps) {
  const [state, setState] = useState<State>({ kind: 'idle' })
  const abortRef = useRef<AbortController | null>(null)

  useEffect(() => () => abortRef.current?.abort(), [])

  const analyse = async () => {
    if (!frame || !deviceId) return
    let storage: Storage
    try {
      storage = window.localStorage
    } catch {
      setState({ kind: 'error', message: 'Browser storage is unavailable, so the saved route cannot be read.' })
      return
    }
    const loaded = loadZone(storage, deviceId)
    if (!loaded.ok) return setState({ kind: 'error', message: loaded.error })
    if (!loaded.zone) return setState({ kind: 'error', message: 'Save an accessible route first, then analyse.' })
    const zone = loaded.zone
    const mismatch = frameMismatch(zone, frame.width, frame.height)
    if (mismatch.dimensions) {
      return setState({ kind: 'error', message: 'The saved route was drawn on a different frame size. Redraw and save it on this frame.' })
    }
    if (!frame.dataUrl.startsWith(JPEG_PREFIX)) return setState({ kind: 'error', message: 'The captured frame is not a JPEG.' })

    const controller = new AbortController()
    abortRef.current = controller
    setState({ kind: 'running' })
    try {
      const res = await fetch('/api/analyze', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          deviceId,
          width: frame.width,
          height: frame.height,
          jpegBase64: frame.dataUrl.slice(JPEG_PREFIX.length),
          zone,
        }),
        signal: controller.signal,
      })
      const data: unknown = await res.json().catch(() => null)
      if (!res.ok) {
        const err = data as Partial<AnalysisError> | null
        setState({ kind: 'error', message: `${err?.error ?? `Analysis failed (HTTP ${res.status}).`}${err?.code ? ` [${err.code}]` : ''}` })
        return
      }
      setState({ kind: 'done', result: data as AnalysisResponse, frame, zone })
      onResult?.(data as AnalysisResponse, frame.capturedAt)
    } catch (err) {
      const aborted = err instanceof DOMException && err.name === 'AbortError'
      setState({ kind: 'error', message: aborted ? 'Analysis cancelled.' : 'Could not reach the StepClear server.' })
    } finally {
      if (abortRef.current === controller) abortRef.current = null
    }
  }

  const running = state.kind === 'running'

  return (
    <section aria-labelledby="analysis-heading" className="bg-dash-card rounded-lg p-3 text-xs text-slate-200 space-y-2">
      <h3 id="analysis-heading" className="text-sm font-semibold">Step 4 · Analyse with Amazon Bedrock</h3>
      <p className="text-slate-400">
        Analyse sends this captured image to Amazon Bedrock (us-east-1, US cross-Region inference) for object detection, where it is
        processed under AWS service terms. Your route stays on this StepClear server. StepClear does not save captured images to S3, a
        database or disk.
      </p>

      <div className="flex gap-2 items-center">
        <button
          onClick={analyse}
          disabled={!frame || !deviceId || running}
          className={`px-3 py-1 rounded font-medium ${frame && deviceId && !running ? 'bg-dash-cyan text-black hover:bg-cyan-300' : 'bg-slate-600 text-slate-400 cursor-not-allowed'}`}
        >
          {running ? 'Analysing…' : 'Analyse accessible route'}
        </button>
        {running && (
          <button onClick={() => abortRef.current?.abort()} className="underline text-slate-400 hover:text-slate-200">
            Cancel
          </button>
        )}
        {!frame && <span className="text-slate-400">Capture a frame first.</span>}
      </div>

      <div aria-live="polite" className="space-y-2">
        {running && <p className="text-slate-300">Sending the frame to Amazon Bedrock and checking the route…</p>}
        {state.kind === 'error' && <p className="text-red-400">{state.message}</p>}
        {state.kind === 'done' && <AnalysisResult result={state.result} frame={state.frame} zone={state.zone} />}
      </div>
    </section>
  )
}

function AnalysisResult({ result, frame, zone }: { result: AnalysisResponse; frame: CapturedFrame; zone: AccessibleRouteZone }) {
  const W = frame.width
  const H = frame.height
  const status = STATUS_TEXT[result.status]
  const routePoints = zone.vertices.map((p) => `${p.x * W},${p.y * H}`).join(' ')
  const stroke = Math.max(2, Math.round(W / 400))

  return (
    <div className="space-y-2">
      <div className={`border rounded p-2 ${status.className}`}>
        <p className="font-semibold">{status.title}</p>
        <ul className="list-disc ml-4">
          {result.reasons.map((r, i) => <li key={i}>{r}</li>)}
        </ul>
      </div>

      <div className="relative w-full max-w-3xl bg-black rounded overflow-hidden" style={{ aspectRatio: `${W} / ${H}` }}>
        <img src={frame.dataUrl} alt="Analysed frame" className="absolute inset-0 w-full h-full" />
        <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" className="absolute inset-0 w-full h-full" aria-hidden="true">
          <polygon points={routePoints} fill="rgba(34,211,238,0.18)" stroke="#22d3ee" strokeWidth={stroke} />
          {result.objects.map((o, i) =>
            o.box ? (
              <g key={i}>
                <rect
                  x={o.box.x * W}
                  y={o.box.y * H}
                  width={o.box.w * W}
                  height={o.box.h * H}
                  fill="none"
                  stroke={OVERLAP_STYLE[o.routeOverlap].stroke}
                  strokeWidth={stroke}
                  strokeDasharray={o.routeOverlap === 'possible' ? `${stroke * 4} ${stroke * 3}` : undefined}
                />
                <text x={o.box.x * W + stroke * 2} y={o.box.y * H + stroke * 10} fill={OVERLAP_STYLE[o.routeOverlap].stroke} fontSize={stroke * 9}>
                  {i + 1}. {o.label}
                </text>
              </g>
            ) : null
          )}
        </svg>
      </div>

      <ol className="space-y-1">
        {result.objects.length === 0 && <li className="text-slate-400">No objects detected.</li>}
        {result.objects.map((o, i) => <ObjectRow key={i} index={i + 1} object={o} />)}
      </ol>

      <p className="text-slate-400">
        Model {result.model} · Region {result.region} · image quality {result.imageQuality} · {result.latencyMs} ms ·{' '}
        frame captured {frame.capturedAt.toLocaleTimeString()}
      </p>
      <p className="text-slate-300 font-medium">{result.disclaimer}</p>
    </div>
  )
}

function ObjectRow({ index, object: o }: { index: number; object: AssessedObject }) {
  return (
    <li className="border-l-2 pl-2" style={{ borderColor: OVERLAP_STYLE[o.routeOverlap].stroke }}>
      <span className="font-medium">
        {index}. {o.label}
      </span>{' '}
      <span className="text-slate-400">
        ({o.category}, {o.confidence} confidence) — {OVERLAP_STYLE[o.routeOverlap].text}
        {o.box && o.overlapRatio > 0 ? `, overlap score ${Math.round(o.overlapRatio * 100)}%` : ''}
      </span>
      {o.evidence && <p className="text-slate-300">Evidence: {o.evidence}</p>}
      {o.boxIssue && <p className="text-amber-300">{o.boxIssue}</p>}
      {o.transient && <p className="text-slate-400">People and animals may move.</p>}
    </li>
  )
}
