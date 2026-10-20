// Ring API authentication — supports two modes:
// 1. Access token (RING_ACCESS_TOKEN) — use directly, no other credentials needed
// 2. Refresh token (RING_REFRESH_TOKEN) — auto-renewing, requires client credentials

export type AuthMode = 'access_token' | 'refresh_token'

let cachedToken: { token: string; expiresAt: number } | null = null

export class RingApiError extends Error {
  stage: 'timeout' | 'unexpected_redirect' | 'network'
  constructor(stage: RingApiError['stage'], message: string) {
    super(message)
    this.stage = stage
  }
}

/**
 * fetch for credentialed Ring calls: never follows redirects (so the Authorization header
 * or client secret cannot be forwarded elsewhere) and is bounded by a timeout.
 */
export async function ringFetch(url: string, init: RequestInit = {}, timeoutMs = 10_000): Promise<Response> {
  let res: Response
  try {
    res = await fetch(url, { ...init, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) })
  } catch (err) {
    if (err instanceof Error && err.name === 'TimeoutError') {
      throw new RingApiError('timeout', `Ring API did not respond within ${timeoutMs / 1000}s.`)
    }
    throw new RingApiError('network', 'Could not reach the Ring API.')
  }
  if (res.status >= 300 && res.status < 400) {
    throw new RingApiError('unexpected_redirect', `Ring API returned an unexpected redirect (HTTP ${res.status}).`)
  }
  return res
}

export function getAuthMode(): AuthMode | null {
  if (process.env.RING_ACCESS_TOKEN && process.env.RING_REFRESH_TOKEN) {
    return null // conflict
  }
  if (process.env.RING_ACCESS_TOKEN) return 'access_token'
  if (process.env.RING_REFRESH_TOKEN) return 'refresh_token'
  return null
}

export async function getAccessToken(): Promise<string> {
  // Conflict check
  if (process.env.RING_ACCESS_TOKEN && process.env.RING_REFRESH_TOKEN) {
    throw new Error(
      'Both RING_ACCESS_TOKEN and RING_REFRESH_TOKEN are set. Please use only one.'
    )
  }

  // Mode 1: Direct access token
  if (process.env.RING_ACCESS_TOKEN) {
    return process.env.RING_ACCESS_TOKEN
  }

  // Mode 2: Refresh token flow (requires client credentials)
  if (process.env.RING_REFRESH_TOKEN) {
    if (!process.env.RING_CLIENT_ID || !process.env.RING_CLIENT_SECRET) {
      throw new Error(
        'RING_CLIENT_ID and RING_CLIENT_SECRET are required when using RING_REFRESH_TOKEN'
      )
    }

    if (cachedToken && Date.now() < cachedToken.expiresAt) {
      return cachedToken.token
    }

    const params = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: process.env.RING_REFRESH_TOKEN,
      client_id: process.env.RING_CLIENT_ID,
      client_secret: process.env.RING_CLIENT_SECRET,
    })

    const res = await ringFetch('https://oauth.ring.com/oauth/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
    })

    if (!res.ok) {
      throw new Error(`Token refresh failed (HTTP ${res.status})`)
    }

    const data = await res.json()
    cachedToken = {
      token: data.access_token,
      expiresAt: Date.now() + data.expires_in * 1000 - 60000,
    }
    return data.access_token
  }

  throw new Error(
    'Authentication not configured. Set RING_ACCESS_TOKEN or RING_REFRESH_TOKEN in .env.local'
  )
}
