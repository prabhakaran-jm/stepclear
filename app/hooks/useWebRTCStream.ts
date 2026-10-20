'use client'

import { useState, useRef, useCallback, useEffect, RefObject } from 'react'

interface UseWebRTCStreamOptions {
  videoRef: RefObject<HTMLVideoElement>
  deviceId?: string
}

interface UseWebRTCStreamReturn {
  streamActive: boolean
  starting: boolean
  streamError: string | null
  startStream: () => Promise<void>
  stopStream: () => Promise<void>
}

function deleteSession(sessionId: string, keepalive = false) {
  return fetch('/api/ring/stream', {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId }),
    keepalive,
  })
}

/**
 * Manages WebRTC connection to Ring camera stream.
 * Handles ICE gathering, SDP negotiation, and cleanup.
 */
export function useWebRTCStream({ videoRef, deviceId }: UseWebRTCStreamOptions): UseWebRTCStreamReturn {
  const [streamActive, setStreamActive] = useState(false)
  const [starting, setStarting] = useState(false)
  const [streamError, setStreamError] = useState<string | null>(null)
  const pcRef = useRef<RTCPeerConnection | null>(null)
  const sessionIdRef = useRef<string | null>(null)
  // Synchronous guard against concurrent starts; generation invalidates in-flight starts on stop.
  const startingRef = useRef(false)
  const genRef = useRef(0)

  const teardown = useCallback(async (keepalive: boolean) => {
    genRef.current++
    startingRef.current = false
    setStarting(false)
    pcRef.current?.close()
    pcRef.current = null
    const sessionId = sessionIdRef.current
    sessionIdRef.current = null
    if (videoRef.current) videoRef.current.srcObject = null
    setStreamActive(false)
    setStreamError(null)
    if (!sessionId) return
    try {
      const res = await deleteSession(sessionId, keepalive)
      if (!res.ok) {
        const err = await res.json().catch(() => ({}))
        setStreamError(`Session cleanup failed (HTTP ${res.status})${err.error ? `: ${err.error}` : ''}`)
      }
    } catch {
      setStreamError('Session cleanup failed (network error)')
    }
  }, [videoRef])

  const stopStream = useCallback(() => teardown(false), [teardown])

  const startStream = useCallback(async () => {
    if (startingRef.current) return
    // teardown() resets the guard synchronously, so re-arm it before awaiting the old session's DELETE
    const previous = pcRef.current || sessionIdRef.current ? teardown(false) : null
    startingRef.current = true
    setStarting(true)
    setStreamError(null)
    const gen = ++genRef.current
    if (previous) {
      await previous
      if (genRef.current !== gen) return // cancelled while the previous session was closing
    }
    try {
      const pc = new RTCPeerConnection({
        iceServers: [
          { urls: 'stun:stun.l.google.com:19302' },
          { urls: 'stun:stun1.l.google.com:19302' },
        ],
      })
      pcRef.current = pc

      pc.addTransceiver('audio', { direction: 'sendrecv' })
      pc.addTransceiver('video', { direction: 'recvonly' })

      pc.ontrack = (e) => {
        if (videoRef.current && e.streams[0]) {
          videoRef.current.srcObject = e.streams[0]
          setStreamActive(true)
        }
      }

      pc.onconnectionstatechange = () => {
        if (pc.connectionState === 'failed' && genRef.current === gen) {
          setStreamActive(false)
          setStreamError('Connection failed. Press Start to retry; if it repeats, generate a new Playground token.')
        }
      }

      const offer = await pc.createOffer({ offerToReceiveVideo: true, offerToReceiveAudio: true })
      await pc.setLocalDescription(offer)

      // Wait for ICE gathering
      await new Promise<void>((resolve) => {
        if (pc.iceGatheringState === 'complete') return resolve()
        const timeout = setTimeout(() => resolve(), 3000)
        pc.onicegatheringstatechange = () => {
          if (pc.iceGatheringState === 'complete') {
            clearTimeout(timeout)
            resolve()
          }
        }
      })
      if (genRef.current !== gen) return

      const res = await fetch('/api/ring/stream', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sdpOffer: pc.localDescription!.sdp, deviceId }),
      })

      if (!res.ok) {
        const err = await res.json().catch(() => ({}))
        throw new Error(err.error || `Stream start failed (HTTP ${res.status})`)
      }

      const { sdpAnswer, sessionId } = await res.json()
      if (genRef.current !== gen) {
        // Stopped while the session was being created: close the late session.
        if (sessionId) deleteSession(sessionId).catch(() => {})
        return
      }
      sessionIdRef.current = sessionId
      await pc.setRemoteDescription({ type: 'answer', sdp: sdpAnswer })
    } catch (err) {
      if (genRef.current !== gen) return
      const message = err instanceof Error ? err.message : 'Stream failed'
      console.error('Stream error:', message)
      void teardown(false) // close the pc and any session created before the failure
      setStreamError(message)
    } finally {
      if (genRef.current === gen) {
        startingRef.current = false
        setStarting(false)
      }
    }
  }, [videoRef, deviceId, teardown])

  // Best-effort cleanup on tab close and unmount
  useEffect(() => {
    const onPageHide = () => { void teardown(true) }
    window.addEventListener('pagehide', onPageHide)
    return () => {
      window.removeEventListener('pagehide', onPageHide)
      onPageHide()
    }
  }, [teardown])

  return { streamActive, starting, streamError, startStream, stopStream }
}
