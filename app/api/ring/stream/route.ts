import { randomUUID } from 'crypto'
import { NextRequest, NextResponse } from 'next/server'
import { getAccessToken, ringFetch, RingApiError } from '@/lib/auth'
import { RING_API_ORIGIN, describeLocation, maskPath, resolveRingSessionUrl, upstreamError } from '@/lib/stream-utils'

// Session URLs stay server-side; the browser only gets an opaque id. DELETE can therefore
// only target sessions this server created, never a caller-supplied URL.
// ponytail: in-process map, lost on server restart/HMR and not shared across instances;
// fine for a single local server. Ring ends sessions after 30-60 s, so stale entries are pruned.
const SESSION_TTL_MS = 10 * 60_000
const sessions = new Map<string, { url: string; createdAt: number }>()

function pruneSessions() {
  const cutoff = Date.now() - SESSION_TTL_MS
  sessions.forEach((s, id) => { if (s.createdAt < cutoff) sessions.delete(id) })
}

// Requiring a JSON content type forces a CORS preflight, so other websites cannot
// trigger these routes with a "simple" cross-site request.
function requireJson(request: NextRequest) {
  if (request.headers.get('content-type')?.split(';')[0].trim() === 'application/json') return null
  return NextResponse.json({ error: 'Content-Type must be application/json' }, { status: 415 })
}

function errorResponse(error: unknown, fallback: string) {
  if (error instanceof RingApiError) {
    return NextResponse.json(
      { error: error.message, stage: error.stage },
      { status: error.stage === 'timeout' ? 504 : 502 }
    )
  }
  return NextResponse.json({ error: error instanceof Error ? error.message : fallback }, { status: 500 })
}

export async function POST(request: NextRequest) {
  const badType = requireJson(request)
  if (badType) return badType
  try {
    const { sdpOffer, deviceId } = await request.json()

    if (!sdpOffer) {
      return NextResponse.json({ error: 'Missing sdpOffer' }, { status: 400 })
    }

    // Use deviceId from request body, fall back to env var
    const resolvedDeviceId = deviceId || process.env.NEXT_PUBLIC_RING_DEVICE_ID
    if (!resolvedDeviceId) {
      return NextResponse.json(
        { error: 'No device ID provided. Pass deviceId in request body or set NEXT_PUBLIC_RING_DEVICE_ID.' },
        { status: 400 }
      )
    }

    const token = await getAccessToken()
    const whepUrl = `${RING_API_ORIGIN}/v1/devices/${encodeURIComponent(resolvedDeviceId)}/media/streaming/whep/sessions`

    const response = await ringFetch(whepUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/sdp',
      },
      body: sdpOffer,
    })

    if (!response.ok) {
      console.warn(`event=whep_create status=${response.status}`)
      const { stage, message } = upstreamError(response.status)
      return NextResponse.json({ error: message, stage }, { status: response.status })
    }

    const sdpAnswer = await response.text()
    const location = response.headers.get('Location')
    const sessionUrl = resolveRingSessionUrl(location, whepUrl)
    if (!sessionUrl) {
      console.warn(`event=whep_location_rejected status=${response.status} ${describeLocation(location, whepUrl)}`)
      return NextResponse.json(
        { error: 'Ring returned an unexpected session location; stream not started.', stage: 'session' },
        { status: 502 }
      )
    }

    pruneSessions()
    const sessionId = randomUUID()
    sessions.set(sessionId, { url: sessionUrl, createdAt: Date.now() })
    console.info(`event=whep_create status=${response.status} location_shape=${maskPath(new URL(sessionUrl).pathname)}`)

    return NextResponse.json({ sdpAnswer, sessionId })
  } catch (error) {
    console.error(`event=whep_create_error message=${JSON.stringify(error instanceof Error ? error.message : 'unknown')}`)
    return errorResponse(error, 'Stream failed')
  }
}

export async function DELETE(request: NextRequest) {
  const badType = requireJson(request)
  if (badType) return badType
  try {
    const { sessionId } = await request.json()
    const sessionUrl = typeof sessionId === 'string' ? sessions.get(sessionId)?.url : undefined
    if (!sessionUrl) {
      console.warn('event=whep_delete status=unknown_session')
      return NextResponse.json({ error: 'Unknown or already closed session', stage: 'session' }, { status: 404 })
    }
    sessions.delete(sessionId)

    const token = await getAccessToken()
    const response = await ringFetch(sessionUrl, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    })
    console.info(`event=whep_delete status=${response.status}`)

    // 404: Ring already ended the session (it auto-terminates after its max duration)
    if (!response.ok && response.status !== 404) {
      const { stage, message } = upstreamError(response.status)
      return NextResponse.json({ error: message, stage }, { status: 502 })
    }
    return NextResponse.json({ success: true })
  } catch (error) {
    console.error(`event=whep_delete_error message=${JSON.stringify(error instanceof Error ? error.message : 'unknown')}`)
    return errorResponse(error, 'Failed to close session')
  }
}
