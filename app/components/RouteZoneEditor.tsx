'use client'

import { useEffect, useMemo, useRef, useState, KeyboardEvent, PointerEvent } from 'react'
import {
  AccessibleRouteZone,
  CapturedFrame,
  MAX_VERTICES,
  MIN_VERTICES,
  NormPoint,
  Rect,
  buildZone,
  clamp01,
  clientToNormalized,
  containRect,
  frameMismatch,
  loadZone,
  sameVertices,
  saveZone,
  validatePolygon,
  ZoneStorage,
} from '@/lib/zone'

interface RouteZoneEditorProps {
  frame: CapturedFrame | null
  deviceId?: string
}

interface Snapshot {
  vertices: NormPoint[]
  closed: boolean
}

const HISTORY_LIMIT = 50
const HANDLE_PX = 9

function getStorage(): ZoneStorage | null {
  try {
    return window.localStorage
  } catch {
    return null
  }
}

/**
 * Draw, edit, validate and save an accessible-route polygon over a captured frame.
 * The editor itself makes no network calls and never stores the frame. RouteAnalysisPanel sends the
 * frame to the server (and on to Bedrock) only when the user clicks Analyse.
 */
export function RouteZoneEditor({ frame, deviceId }: RouteZoneEditorProps) {
  const [vertices, setVertices] = useState<NormPoint[]>([])
  const [closed, setClosed] = useState(false)
  const [history, setHistory] = useState<Snapshot[]>([])
  const [saved, setSaved] = useState<AccessibleRouteZone | null>(null)
  const [storageError, setStorageError] = useState<string | null>(null)
  const [status, setStatus] = useState('')
  const [rect, setRect] = useState<Rect>({ left: 0, top: 0, width: 0, height: 0 })
  const containerRef = useRef<HTMLDivElement>(null)
  const svgRef = useRef<SVGSVGElement>(null)
  const dragRef = useRef<{ index: number; moved: boolean } | null>(null)

  // Keep the SVG pinned to the image's object-contain rect (letterbox aware)
  useEffect(() => {
    const el = containerRef.current
    if (!el || !frame) return
    const update = () => setRect(containRect(el.clientWidth, el.clientHeight, frame.width, frame.height))
    update()
    const observer = new ResizeObserver(update)
    observer.observe(el)
    return () => observer.disconnect()
  }, [frame])

  // Restore the saved route for this device
  useEffect(() => {
    setSaved(null)
    setStorageError(null)
    if (!deviceId) return
    const storage = getStorage()
    if (!storage) {
      setStorageError('Browser storage is unavailable; routes cannot be saved in this browser.')
      return
    }
    const result = loadZone(storage, deviceId)
    if (!result.ok) {
      setStorageError(result.error)
      return
    }
    if (result.zone) {
      setSaved(result.zone)
      setVertices(result.zone.vertices)
      setClosed(true)
      setHistory([])
    }
  }, [deviceId])

  const errors = useMemo(
    () => (frame && closed ? validatePolygon(vertices, frame.width, frame.height) : []),
    [frame, closed, vertices]
  )
  const valid = closed && errors.length === 0
  const dirty =
    vertices.length > 0 &&
    (!saved || !sameVertices(saved.vertices, vertices) || !frame || saved.image.width !== frame.width || saved.image.height !== frame.height)
  const mismatch = saved && frame ? frameMismatch(saved, frame.width, frame.height) : null

  const pushHistory = () => setHistory((h) => [...h.slice(-(HISTORY_LIMIT - 1)), { vertices, closed }])

  const commit = (next: NormPoint[], nextClosed: boolean, message = '') => {
    pushHistory()
    setVertices(next)
    setClosed(nextClosed)
    setStatus(message)
  }

  const undo = () => {
    const last = history[history.length - 1]
    if (!last) return
    setHistory(history.slice(0, -1))
    setVertices(last.vertices)
    setClosed(last.closed)
    setStatus('Undone.')
  }

  const addVertex = (p: NormPoint) => {
    if (closed || vertices.length >= MAX_VERTICES) return
    const next = [...vertices, p]
    commit(next, false, `Point ${next.length} added.`)
  }

  const closeRoute = () => {
    if (closed || vertices.length < MIN_VERTICES) return
    commit(vertices, true, 'Route closed.')
  }

  const removeVertex = (index: number) => {
    if (closed && vertices.length <= MIN_VERTICES) {
      setStatus(`A closed route needs at least ${MIN_VERTICES} points.`)
      return
    }
    commit(vertices.filter((_, i) => i !== index), closed, `Point ${index + 1} removed.`)
  }

  const svgPoint = (e: PointerEvent, clamp: boolean) => {
    const box = svgRef.current?.getBoundingClientRect()
    return box ? clientToNormalized(e.clientX, e.clientY, box, clamp) : null
  }

  const onBackgroundPointerDown = (e: PointerEvent<SVGSVGElement>) => {
    if (e.button !== 0) return
    const p = svgPoint(e, false)
    if (p) addVertex(p)
  }

  const onVertexPointerDown = (index: number) => (e: PointerEvent<SVGCircleElement>) => {
    if (e.button !== 0) return
    e.stopPropagation()
    if (!closed && index === 0 && vertices.length >= MIN_VERTICES) {
      closeRoute()
      return
    }
    dragRef.current = { index, moved: false }
    e.currentTarget.setPointerCapture(e.pointerId)
  }

  const onVertexPointerMove = (e: PointerEvent<SVGCircleElement>) => {
    const drag = dragRef.current
    if (!drag) return
    const p = svgPoint(e, true)
    if (!p) return
    if (!drag.moved) {
      pushHistory()
      drag.moved = true
    }
    setVertices((v) => v.map((q, i) => (i === drag.index ? p : q)))
  }

  const onVertexPointerUp = () => {
    dragRef.current = null
  }

  const onVertexKeyDown = (index: number) => (e: KeyboardEvent<SVGCircleElement>) => {
    const step = e.shiftKey ? 0.05 : 0.005
    const delta: Record<string, [number, number]> = {
      ArrowLeft: [-step, 0],
      ArrowRight: [step, 0],
      ArrowUp: [0, -step],
      ArrowDown: [0, step],
    }
    if (delta[e.key]) {
      e.preventDefault()
      const [dx, dy] = delta[e.key]
      const v = vertices[index]
      commit(vertices.map((q, i) => (i === index ? { x: clamp01(v.x + dx), y: clamp01(v.y + dy) } : q)), closed)
    } else if (e.key === 'Delete' || e.key === 'Backspace') {
      e.preventDefault()
      removeVertex(index)
    } else if ((e.key === 'Enter' || e.key === ' ') && index === 0 && !closed) {
      e.preventDefault()
      closeRoute()
    }
  }

  const onEditorKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
      e.preventDefault()
      undo()
    }
  }

  const currentZone = () => (deviceId && frame ? buildZone(deviceId, frame, vertices, saved) : null)

  const save = () => {
    const zone = currentZone()
    const storage = getStorage()
    if (!zone || !valid) return
    if (!storage) {
      setStatus('Browser storage is unavailable; the route was not saved.')
      return
    }
    const result = saveZone(storage, zone)
    if (result.ok) {
      setSaved(zone)
      setStorageError(null)
      setStatus('Route saved for this device.')
    } else {
      setStatus(result.error)
    }
  }

  const exportJson = () => {
    const zone = currentZone()
    if (!zone || !valid) return
    const url = URL.createObjectURL(new Blob([JSON.stringify(zone, null, 2)], { type: 'application/json' }))
    const a = document.createElement('a')
    a.href = url
    a.download = `stepclear-zone-${zone.updatedAt.replace(/[:.]/g, '-')}.json`
    a.click()
    URL.revokeObjectURL(url)
    setStatus('Route exported as JSON.')
  }

  const copyJson = async () => {
    const zone = currentZone()
    if (!zone || !valid) return
    try {
      await navigator.clipboard.writeText(JSON.stringify(zone, null, 2))
      setStatus('Route JSON copied to the clipboard.')
    } catch {
      setStatus('Could not copy to the clipboard; use Export JSON instead.')
    }
  }

  if (!frame) {
    return (
      <div className="p-3 text-sm text-slate-400">
        {saved
          ? `Saved route found (${saved.vertices.length} points, drawn on a ${saved.image.width}×${saved.image.height} frame). Start the stream and capture a frame to view or edit it.`
          : 'Start the stream and click Capture Frame, then mark the accessible route on the captured image.'}
        {storageError && <p className="mt-1 text-red-400">{storageError}</p>}
      </div>
    )
  }

  const W = frame.width
  const H = frame.height
  const handleR = rect.width > 0 ? (HANDLE_PX * W) / rect.width : 0
  const pts = vertices.map((p) => `${p.x * W},${p.y * H}`).join(' ')
  const btn = 'px-2 py-1 text-xs rounded bg-dash-card text-slate-200 hover:bg-slate-600 disabled:opacity-40 disabled:cursor-not-allowed'

  return (
    <div className="flex flex-col gap-2" onKeyDown={onEditorKeyDown}>
      <div className="flex flex-wrap items-center gap-2">
        <button className={btn} onClick={() => addVertex({ x: 0.5, y: 0.5 })} disabled={closed || vertices.length >= MAX_VERTICES}>
          + Point at centre
        </button>
        <button className={btn} onClick={closeRoute} disabled={closed || vertices.length < MIN_VERTICES}>
          Close route
        </button>
        <button className={btn} onClick={undo} disabled={history.length === 0} title="Ctrl+Z">
          Undo
        </button>
        <button
          className={btn}
          onClick={() => commit([], false, 'Route cleared.')}
          disabled={vertices.length === 0}
        >
          Reset
        </button>
        <button
          className={`${btn} !bg-dash-cyan !text-black`}
          onClick={save}
          disabled={!valid || !dirty || !deviceId}
          title={deviceId ? undefined : 'Waiting for device discovery'}
        >
          Save
        </button>
        <button className={btn} onClick={exportJson} disabled={!valid || !deviceId}>
          Export JSON
        </button>
        <button className={btn} onClick={copyJson} disabled={!valid || !deviceId}>
          Copy JSON
        </button>
        <span className={`text-xs ${dirty ? 'text-amber-400' : 'text-emerald-400'}`}>
          {vertices.length === 0 ? '' : dirty ? '● Unsaved changes' : '✓ Saved'}
        </span>
      </div>

      <div ref={containerRef} className="relative w-full h-[45vh] bg-black rounded-lg overflow-hidden">
        <img
          src={frame.dataUrl}
          alt="Captured Ring frame for marking the accessible route"
          className="absolute inset-0 w-full h-full object-contain select-none"
          draggable={false}
        />
        {rect.width > 0 && (
          <svg
            ref={svgRef}
            role="application"
            aria-label={`Route editor: ${vertices.length} of ${MAX_VERTICES} points${closed ? ', closed' : ''}`}
            viewBox={`0 0 ${W} ${H}`}
            preserveAspectRatio="none"
            className={`absolute touch-none ${closed ? '' : 'cursor-crosshair'}`}
            style={{ left: rect.left, top: rect.top, width: rect.width, height: rect.height }}
            onPointerDown={onBackgroundPointerDown}
          >
            {closed ? (
              <polygon
                points={pts}
                fill={valid ? 'rgba(34,197,94,0.25)' : 'rgba(239,68,68,0.25)'}
                stroke={valid ? '#22C55E' : '#EF4444'}
                strokeWidth={2}
                vectorEffect="non-scaling-stroke"
              />
            ) : (
              <polyline points={pts} fill="none" stroke="#22D3EE" strokeWidth={2} strokeDasharray="6 4" vectorEffect="non-scaling-stroke" />
            )}
            {vertices.map((p, i) => (
              <circle
                key={i}
                cx={p.x * W}
                cy={p.y * H}
                r={handleR}
                tabIndex={0}
                role="button"
                aria-label={`Point ${i + 1} of ${vertices.length}, x ${Math.round(p.x * 100)}%, y ${Math.round(p.y * 100)}%${!closed && i === 0 && vertices.length >= MIN_VERTICES ? '. Press Enter to close the route' : ''}`}
                fill={i === 0 && !closed ? '#22D3EE' : '#FFFFFF'}
                stroke="#000000"
                strokeWidth={1.5}
                vectorEffect="non-scaling-stroke"
                className="cursor-move"
                onPointerDown={onVertexPointerDown(i)}
                onPointerMove={onVertexPointerMove}
                onPointerUp={onVertexPointerUp}
                onPointerCancel={onVertexPointerUp}
                onKeyDown={onVertexKeyDown(i)}
              />
            ))}
          </svg>
        )}
      </div>

      <div aria-live="polite" className="text-xs space-y-1">
        {!closed && (
          <p className="text-slate-400">
            Click the image to add points ({vertices.length}/{MAX_VERTICES}). Close the route by clicking the first point or
            pressing Close route. Keyboard: Tab to a point, arrows move it (Shift for larger steps), Delete removes it, Ctrl+Z undoes.
          </p>
        )}
        {errors.map((err) => (
          <p key={err} className="text-red-400">{err}</p>
        ))}
        {mismatch && (mismatch.aspect || mismatch.dimensions) && (
          <p className="text-amber-400">
            The saved route was drawn on a {saved!.image.width}×{saved!.image.height} frame; this frame is {W}×{H}
            {mismatch.aspect ? ' with a different aspect ratio' : ''}, so the route may not align. Check it before saving.
          </p>
        )}
        {storageError && <p className="text-red-400">{storageError}</p>}
        {status && <p className="text-slate-300">{status}</p>}
      </div>
    </div>
  )
}
