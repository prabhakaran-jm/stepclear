'use client'

import { useState, useEffect, useRef } from 'react'
import { useVideoProcessing } from '@/lib/video-processors/useVideoProcessing'
import '@/lib/video-processors' // Register built-in processors

import { Header } from './components/Header'
import { EventPanel } from './components/EventPanel'
import { ProcessorPanel } from './components/ProcessorPanel'
import { useWebRTCStream } from './hooks/useWebRTCStream'
import { useEventStream } from './hooks/useEventStream'
import { useCanvasOverlay } from './hooks/useCanvasOverlay'
import { RouteZoneEditor } from './components/RouteZoneEditor'
import { RouteAnalysisPanel } from './components/RouteAnalysisPanel'
import { ReviewPanel, type LatestAnalysis } from './components/ReviewPanel'
import { frameCheck } from '@/lib/stream-utils'
import type { CapturedFrame } from '@/lib/zone'

type RightPanelTab = 'events' | 'processors'
type AuthMode = 'access_token' | 'refresh_token' | null

export default function Dashboard() {
  const [rightPanelTab, setRightPanelTab] = useState<RightPanelTab>('events')
  const [webhookUrl, setWebhookUrl] = useState('')
  const [deviceId, setDeviceId] = useState<string | undefined>(undefined)
  const [deviceError, setDeviceError] = useState<string | null>(null)
  const [authMode, setAuthMode] = useState<AuthMode>(null)
  const [authError, setAuthError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [capturedFrame, setCapturedFrame] = useState<CapturedFrame | null>(null)
  const [captureError, setCaptureError] = useState<string | null>(null)
  const [showRouteEditor, setShowRouteEditor] = useState(false)
  const [latestAnalysis, setLatestAnalysis] = useState<LatestAnalysis | null>(null)

  const videoRef = useRef<HTMLVideoElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)

  // Fetch auth mode on mount
  useEffect(() => {
    fetch('/api/ring/config')
      .then(res => res.json())
      .then(data => {
        if (data.error) {
          setAuthError(data.error)
        } else {
          setAuthMode(data.mode)
        }
      })
      .catch(err => setAuthError(err.message))
      .finally(() => setLoading(false))
  }, [])

  // Auto-discover device on mount (after auth mode is confirmed)
  useEffect(() => {
    if (!authMode) return
    fetch('/api/ring/devices')
      .then(res => res.json())
      .then(data => {
        if (data.devices && data.devices.length > 0) {
          setDeviceId(data.devices[0].id)
        } else {
          setDeviceError(data.error || 'No devices found')
        }
      })
      .catch(err => setDeviceError(err.message))
  }, [authMode])

  // Custom hooks
  const { streamActive, starting, streamError, startStream, stopStream } = useWebRTCStream({ videoRef, deviceId })
  const { events, connected } = useEventStream({})
  const { processors, results, toggleProcessor, enabledCount } = useVideoProcessing({
    video: videoRef.current,
    canvas: canvasRef.current,
    enabled: streamActive,
    fps: 10,
  })

  // Canvas overlay rendering
  useCanvasOverlay({ videoRef, canvasRef, events, results })

  // Set webhook URL on mount
  useEffect(() => {
    setWebhookUrl(`${window.location.origin}/api/webhook`)
  }, [])

  const isSimpleMode = authMode === 'access_token'

  // Grab the current decoded video frame as a JPEG thumbnail (kept in memory only)
  const captureFrame = () => {
    const video = videoRef.current
    const problem = video ? frameCheck(video.readyState, video.videoWidth, video.videoHeight) : 'Video element not ready.'
    if (problem || !video) {
      setCaptureError(problem)
      return
    }
    try {
      const canvas = document.createElement('canvas')
      canvas.width = video.videoWidth
      canvas.height = video.videoHeight
      const ctx = canvas.getContext('2d')
      if (!ctx) throw new Error('2D canvas context unavailable')
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height)
      setCapturedFrame({
        dataUrl: canvas.toDataURL('image/jpeg', 0.85),
        width: canvas.width,
        height: canvas.height,
        capturedAt: new Date(),
      })
      setCaptureError(null)
      setShowRouteEditor(true) // reveal the next step; the editor reloads any saved route on mount
    } catch (err) {
      setCaptureError(`Frame capture failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  // Loading state
  if (loading) {
    return (
      <div className="h-screen flex items-center justify-center bg-dash-bg">
        <p className="text-slate-400">Loading...</p>
      </div>
    )
  }

  // Auth error state
  if (authError) {
    return (
      <div className="h-screen flex items-center justify-center bg-dash-bg">
        <div className="text-center max-w-md">
          <p className="text-red-400 text-lg font-medium mb-2">Configuration Error</p>
          <p className="text-slate-400">{authError}</p>
        </div>
      </div>
    )
  }

  return (
    <div className="h-screen flex flex-col">
      <Header
        connected={isSimpleMode ? false : connected}
        enabledCount={isSimpleMode ? 0 : enabledCount}
        simpleMode={isSimpleMode}
      />

      {/* Main content */}
      <div className="flex-1 flex min-h-0">
        {/* Video section — full width in simple mode, 60% in full mode */}
        <div className={`${isSimpleMode ? 'w-full flex flex-col lg:flex-row lg:gap-4 overflow-y-auto lg:overflow-hidden' : 'w-[60%] flex flex-col overflow-y-auto'} p-4`}>
          <div className={isSimpleMode ? 'flex flex-col lg:w-[42%] lg:shrink-0 lg:overflow-y-auto' : 'flex-1 flex flex-col min-h-[30vh]'}>
          <p className="mb-3 text-xs text-slate-400">
            Flags potential visible obstructions on the walking or wheelchair route to a door. A person always checks in person.{' '}
            <span className="text-slate-300">
              1 Start the Ring stream · 2 Capture a frame · 3 Mark the accessible route · 4 Analyse with Amazon Bedrock · 5 Review the finding
            </span>
          </p>
          <div className={`relative bg-black rounded-xl overflow-hidden ${isSimpleMode ? 'w-full aspect-video min-h-[30vh] lg:min-h-0' : 'flex-1 min-h-[30vh]'}`}>
            <video ref={videoRef} autoPlay playsInline muted className="w-full h-full object-contain" />
            <canvas ref={canvasRef} className="absolute inset-0 w-full h-full pointer-events-none" />

            {!streamActive && (
              <div className="absolute inset-0 flex flex-col items-center justify-center gap-2">
                <button
                  onClick={startStream}
                  disabled={!deviceId || starting}
                  className={`px-6 py-3 font-bold rounded-lg transition ${deviceId && !starting ? 'bg-dash-cyan text-black hover:bg-cyan-300' : 'bg-slate-600 text-slate-400 cursor-not-allowed'}`}
                >
                  {!deviceId ? '⏳ Discovering device...' : starting ? '⏳ Connecting...' : '▶ Start Live Stream'}
                </button>
                {starting && (
                  <button onClick={() => stopStream()} className="text-xs text-slate-400 underline hover:text-slate-200">
                    Cancel
                  </button>
                )}
                {streamError && (
                  <p className="text-red-400 text-sm">{streamError}</p>
                )}
                {deviceError && (
                  <p className="text-red-400 text-sm">{deviceError}</p>
                )}
              </div>
            )}

            {streamActive && (
              <div className="absolute top-3 right-3 flex gap-2">
                <button
                  onClick={captureFrame}
                  className="px-3 py-1 bg-dash-cyan text-black text-xs rounded hover:bg-cyan-300"
                >
                  ◉ Capture Frame
                </button>
                <button
                  onClick={() => stopStream()}
                  className="px-3 py-1 bg-red-600 text-white text-xs rounded hover:bg-red-500"
                >
                  ■ Stop
                </button>
              </div>
            )}

            {(capturedFrame || captureError) && (
              <div className="absolute bottom-3 left-3 w-60 bg-black/80 rounded p-2 text-xs">
                {capturedFrame && (
                  <>
                    <img src={capturedFrame.dataUrl} alt="Captured video frame" className="w-full rounded" />
                    <p className="mt-1 text-slate-300">
                      {capturedFrame.width}×{capturedFrame.height} · {capturedFrame.capturedAt.toLocaleTimeString()}
                    </p>
                  </>
                )}
                {captureError && <p className="mt-1 text-red-400">{captureError}</p>}
              </div>
            )}
          </div>

          </div>

          <div className={isSimpleMode ? 'lg:flex-1 lg:min-w-0 lg:overflow-y-auto' : ''}>
          {/* Accessible-route marking on the captured frame (browser-local only) */}
          <div className="mt-3 lg:mt-0">
            <button
              onClick={() => setShowRouteEditor((v) => !v)}
              aria-expanded={showRouteEditor}
              aria-controls="route-editor"
              className="px-3 py-1 text-xs rounded bg-dash-card text-slate-200 hover:bg-slate-600"
            >
              {showRouteEditor ? '▾ Hide route and analysis' : '▸ Step 3–4: Mark and analyse the accessible route'}
            </button>
            {showRouteEditor && (
              <div id="route-editor" className="mt-2 space-y-3">
                <RouteZoneEditor frame={capturedFrame} deviceId={deviceId} />
                <RouteAnalysisPanel
                  frame={capturedFrame}
                  deviceId={deviceId}
                  onResult={(result, frameCapturedAt) => setLatestAnalysis({ result, frameCapturedAt })}
                />
              </div>
            )}
          </div>

          {/* Human review of the latest finding; restored from localStorage after reload */}
          <div className="mt-3">
            <ReviewPanel deviceId={deviceId} latest={latestAnalysis} />
          </div>

          </div>

          {/* Webhook URL helper — only in full mode */}
          {!isSimpleMode && (
            <div className="mt-2 flex items-center gap-2 text-xs text-slate-500">
              <span>Webhook URL:</span>
              <code className="bg-dash-card px-2 py-1 rounded text-slate-300 flex-1 truncate">{webhookUrl}</code>
              <button
                onClick={() => navigator.clipboard.writeText(webhookUrl)}
                className="px-2 py-1 bg-dash-card rounded hover:bg-slate-600 text-slate-400"
              >
                Copy
              </button>
            </div>
          )}
        </div>

        {/* Right panel — only shown in refresh_token (full) mode */}
        {!isSimpleMode && (
          <div className="w-[40%] border-l border-slate-700 flex flex-col">
            {/* Tab switcher */}
            <div className="p-3 border-b border-slate-700 flex gap-2">
              <button
                onClick={() => setRightPanelTab('events')}
                className={`text-xs px-3 py-1 rounded-full ${rightPanelTab === 'events' ? 'bg-dash-cyan text-black font-medium' : 'bg-dash-card text-slate-400 hover:bg-slate-600'}`}
              >
                Events
              </button>
              <button
                onClick={() => setRightPanelTab('processors')}
                className={`text-xs px-3 py-1 rounded-full ${rightPanelTab === 'processors' ? 'bg-dash-cyan text-black font-medium' : 'bg-dash-card text-slate-400 hover:bg-slate-600'}`}
              >
                Processors {enabledCount > 0 && `(${enabledCount})`}
              </button>
            </div>

            {rightPanelTab === 'events' ? (
              <EventPanel events={events} webhookUrl={webhookUrl} />
            ) : (
              <ProcessorPanel processors={processors} results={results} onToggle={toggleProcessor} />
            )}
          </div>
        )}
      </div>
    </div>
  )
}
