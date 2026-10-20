// Pure helpers for the Ring stream route, hook and page.
// Kept free of `@/` imports and non-erasable TS so `node --test` can run them directly.

export const RING_API_ORIGIN = 'https://api.amazonvision.com'

/**
 * Resolve a WHEP `Location` header against the sessions URL it was returned for and accept it
 * only if it is exactly `<whepUrl>/<session_id>[?location=…]` on the Ring API origin (documented
 * shape: https://api.amazonvision.com/v1/devices/{device_id}/media/streaming/whep/sessions/{session_id}).
 * The session id is opaque, so only its single-segment shape is checked. Returns the URL or null.
 */
export function resolveRingSessionUrl(location: string | null, whepUrl: string): string | null {
  if (typeof location !== 'string' || !location) return null
  let url: URL
  let base: URL
  try {
    url = new URL(location, whepUrl)
    base = new URL(whepUrl)
  } catch {
    return null
  }
  if (url.origin !== RING_API_ORIGIN || base.origin !== RING_API_ORIGIN) return null
  if (url.username || url.password || url.hash) return null
  // Observed live: Ring appends a single `location` query parameter; keep it (the DELETE targets
  // this exact URL) but allow no other or repeated parameters.
  const keys = Array.from(url.searchParams.keys())
  if (keys.length > 1 || keys.some((k) => k !== 'location')) return null
  const prefix = `${base.pathname.replace(/\/$/, '')}/`
  if (!url.pathname.startsWith(prefix)) return null
  const sessionId = url.pathname.slice(prefix.length)
  if (!/^[A-Za-z0-9._~%-]+$/.test(sessionId) || sessionId === '.' || sessionId === '..') return null
  if (/%2f|%5c/i.test(sessionId)) return null // no encoded path separators
  return url.href
}

const KNOWN_SEGMENTS = new Set(['', 'v1', 'devices', 'media', 'streaming', 'whep', 'sessions'])

/**
 * Describe a Location header's structure for logs without revealing identifiers or values:
 * unknown path segments become <len>, query values are dropped (keys kept).
 */
export function describeLocation(location: string | null, whepUrl: string): string {
  if (location === null) return 'absent'
  if (!location) return 'empty'
  let url: URL
  try {
    url = new URL(location, whepUrl)
  } catch {
    return `unparseable len=${location.length}`
  }
  const kind = /^[a-z][a-z0-9+.-]*:/i.test(location) ? 'absolute' : location.startsWith('/') ? 'root-relative' : 'relative'
  const path = url.pathname.split('/').map((s) => (KNOWN_SEGMENTS.has(s) ? s : `<${s.length}>`)).join('/')
  const queryKeys = Array.from(url.searchParams.keys()).join(',') || '-'
  return `kind=${kind} scheme=${url.protocol.replace(':', '')} ring_origin=${url.origin === RING_API_ORIGIN} userinfo=${!!(url.username || url.password)} path=${path} query_keys=${queryKeys} hash=${!!url.hash}`
}

/** Mask ID path segments so a URL shape can be logged without identifiers. */
export function maskPath(pathname: string): string {
  const parts = pathname.split('/')
  return parts.map((p, i) => (i > 0 && ['devices', 'sessions'].includes(parts[i - 1]) && p ? '<id>' : p)).join('/')
}

export interface UpstreamError {
  stage: 'auth' | 'device' | 'upstream' | 'request'
  message: string
}

/** Map a Ring API HTTP status to a user-facing error without echoing the upstream body. */
export function upstreamError(status: number): UpstreamError {
  if (status === 401 || status === 403) {
    return {
      stage: 'auth',
      message: `Ring access token expired or invalid (HTTP ${status}). Generate a new token in the Ring Developer Playground, update RING_ACCESS_TOKEN in .env.local and restart the dev server.`,
    }
  }
  if (status === 404) return { stage: 'device', message: 'Ring device or session not found (HTTP 404).' }
  if (status === 503) return { stage: 'device', message: 'Ring device is offline (HTTP 503).' }
  if (status >= 500) return { stage: 'upstream', message: `Ring API error (HTTP ${status}). Try again shortly.` }
  return { stage: 'request', message: `Ring API request failed (HTTP ${status}).` }
}

/** Return an error message if the video element has no decoded frame to capture, else null. */
export function frameCheck(readyState: number, width: number, height: number): string | null {
  // 2 = HAVE_CURRENT_DATA
  if (readyState < 2) return `No decoded frame yet (readyState ${readyState}). Wait for the video to play, then retry.`
  if (!(width > 0) || !(height > 0)) return `No decoded frame yet (${width}×${height}). Wait for the video to play, then retry.`
  return null
}
