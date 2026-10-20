import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { describeLocation, frameCheck, maskPath, resolveRingSessionUrl, upstreamError } from './stream-utils.ts'
import { ringFetch, RingApiError } from './auth.ts'

const WHEP = 'https://api.amazonvision.com/v1/devices/dev1/media/streaming/whep/sessions'

test('resolveRingSessionUrl accepts Ring-origin locations', () => {
  assert.equal(resolveRingSessionUrl(`${WHEP}/abc`, WHEP), `${WHEP}/abc`)
  assert.equal(resolveRingSessionUrl('/v1/devices/dev1/media/streaming/whep/sessions/abc', WHEP), `${WHEP}/abc`)
  assert.equal(resolveRingSessionUrl('sessions/abc', WHEP), 'https://api.amazonvision.com/v1/devices/dev1/media/streaming/whep/sessions/abc')
  // Shape observed from the live Playground: single `location` query parameter, preserved as-is
  assert.equal(resolveRingSessionUrl(`${WHEP}/abc?location=opaque%2Fvalue`, WHEP), `${WHEP}/abc?location=opaque%2Fvalue`)
})

test('resolveRingSessionUrl rejects anything but <whepUrl>/<session_id>', () => {
  for (const bad of [
    `${WHEP}`,
    `${WHEP}/`,
    `${WHEP}/abc/extra`,
    `${WHEP}/abc%2Fextra`,
    `${WHEP}/..`,
    `${WHEP}/abc?location=a&location=b`,
    `${WHEP}/abc?location=a&x=1`,
    `${WHEP}/abc?other=1`,
    `${WHEP}?location=a`,
    'https://api.amazonvision.com/v1/devices/OTHER/media/streaming/whep/sessions/abc',
    'https://api.amazonvision.com/v1/devices/dev1/media/streaming/whep/sessionsabc',
    'https://api.amazonvision.com/v1/x',
    null,
    '',
    'http://api.amazonvision.com/v1/x',
    'https://api.amazonvision.com:8443/v1/x',
    'https://api.amazonvision.com.evil.com/v1/x',
    'https://evil.com/api.amazonvision.com/v1/x',
    'https://user:pw@api.amazonvision.com/v1/x',
    'https://api.amazonvision.com@evil.com/v1/x',
    '//evil.com/v1/x',
    'https://api.amazonvision.com/v1/x?redirect=evil',
    'https://api.amazonvision.com/v1/x#frag',
    'https://api.amazonvision.com/other/x',
    '/v1/../../other',
    'javascript:alert(1)',
  ]) {
    assert.equal(resolveRingSessionUrl(bad as string | null, WHEP), null, String(bad))
  }
  assert.equal(resolveRingSessionUrl(42 as unknown as string, WHEP), null)
})

test('describeLocation reveals structure but no identifiers or query values', () => {
  assert.equal(describeLocation(null, WHEP), 'absent')
  assert.equal(describeLocation('', WHEP), 'empty')
  const d = describeLocation('https://other.example/v1/whep/sessions/secret-session-id?token=SECRETVALUE&x=1', WHEP)
  assert.equal(d, 'kind=absolute scheme=https ring_origin=false userinfo=false path=/v1/whep/sessions/<17> query_keys=token,x hash=false')
  assert.ok(!d.includes('secret') && !d.includes('SECRETVALUE') && !d.includes('other.example'))
  assert.match(describeLocation('/v1/devices/ava1.ring.device.X/media/streaming/whep/sessions/abc', WHEP),
    /kind=root-relative .*ring_origin=true .*path=\/v1\/devices\/<18>\/media\/streaming\/whep\/sessions\/<3> /)
})

test('maskPath hides device and session ids', () => {
  assert.equal(
    maskPath('/v1/devices/ava1.ring.device.X/media/streaming/whep/sessions/s-123'),
    '/v1/devices/<id>/media/streaming/whep/sessions/<id>'
  )
})

test('upstreamError classifies statuses without leaking bodies', () => {
  assert.equal(upstreamError(401).stage, 'auth')
  assert.equal(upstreamError(403).stage, 'auth')
  assert.match(upstreamError(401).message, /expired or invalid/)
  assert.equal(upstreamError(404).stage, 'device')
  assert.equal(upstreamError(500).stage, 'upstream')
  assert.equal(upstreamError(502).stage, 'upstream')
  assert.match(upstreamError(503).message, /offline/)
  assert.equal(upstreamError(418).stage, 'request')
})

test('frameCheck requires decoded data and nonzero dimensions', () => {
  assert.match(frameCheck(0, 0, 0)!, /readyState 0/)
  assert.match(frameCheck(1, 1280, 720)!, /readyState 1/)
  assert.match(frameCheck(2, 0, 0)!, /0×0/)
  assert.match(frameCheck(4, 640, 0)!, /640×0/)
  assert.match(frameCheck(4, 0, 480)!, /0×480/)
  assert.equal(frameCheck(2, 1280, 720), null)
  assert.equal(frameCheck(4, 1, 1), null)
})

async function withServer(handler: Parameters<typeof createServer>[1], fn: (base: string) => Promise<void>) {
  const server: Server = createServer(handler)
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  try {
    await fn(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)
  } finally {
    server.closeAllConnections()
    await new Promise((r) => server.close(r))
  }
}

test('ringFetch refuses redirects and does not follow them', async () => {
  let followed = false
  await withServer((req, res) => {
    if (req.url === '/target') { followed = true; res.end('x'); return }
    res.writeHead(302, { Location: '/target' }).end()
  }, async (base) => {
    await assert.rejects(ringFetch(`${base}/start`, { headers: { Authorization: 'Bearer test' } }), (e: unknown) =>
      e instanceof RingApiError && e.stage === 'unexpected_redirect')
  })
  assert.equal(followed, false)
})

test('ringFetch times out', async () => {
  await withServer(() => { /* never respond */ }, async (base) => {
    await assert.rejects(ringFetch(`${base}/slow`, {}, 100), (e: unknown) =>
      e instanceof RingApiError && e.stage === 'timeout')
  })
})

test('ringFetch passes through non-redirect responses', async () => {
  await withServer((_req, res) => { res.writeHead(401).end() }, async (base) => {
    const res = await ringFetch(`${base}/x`)
    assert.equal(res.status, 401)
  })
})
