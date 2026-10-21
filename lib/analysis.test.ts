// Synthetic fixtures only (test-only): hand-built JPEG headers, fake AWS errors and canned model
// text. None of this is real Bedrock output and none of it is used by the app.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import {
  MAX_BASE64_CHARS,
  buildDetectionPrompt,
  classifyAwsError,
  jpegDimensions,
  parseModelOutput,
  readBodyCapped,
  resolveAwsConfig,
  validateAnalyzeRequest,
} from './analysis.ts'
import { buildZone, type NormPoint } from './zone.ts'

const W = 1920
const H = 1080
const DEVICE = 'device-abc_123'
const QUAD: NormPoint[] = [{ x: 0.2, y: 0.2 }, { x: 0.8, y: 0.2 }, { x: 0.8, y: 0.8 }, { x: 0.2, y: 0.8 }]
const NOW = new Date('2026-10-21T10:00:00.000Z')

/** Minimal JPEG header: SOI, an APP0 segment, then an SOF0 frame header with the given size. */
function fakeJpeg(width: number, height: number, sof = 0xc0): Uint8Array {
  return Uint8Array.from([
    0xff, 0xd8,
    0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
    0xff, sof, 0x00, 0x11, 0x08, height >> 8, height & 0xff, width >> 8, width & 0xff, 0x03,
    0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
  ])
}
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64')

function request(overrides: Record<string, unknown> = {}) {
  return {
    deviceId: DEVICE,
    width: W,
    height: H,
    jpegBase64: b64(fakeJpeg(W, H)),
    zone: buildZone(DEVICE, { width: W, height: H }, QUAD, null, NOW),
    ...overrides,
  }
}

const VALID_OUTPUT = {
  imageQuality: 'good',
  objects: [{ label: 'parcel', category: 'parcel', bbox: [300, 300, 500, 500], confidence: 'high', evidence: 'A box by the door.' }],
}

// --- JPEG sniffing ------------------------------------------------------------

test('jpegDimensions reads the SOF frame size', () => {
  assert.deepEqual(jpegDimensions(fakeJpeg(1920, 1080)), { width: 1920, height: 1080 })
  assert.deepEqual(jpegDimensions(fakeJpeg(640, 480, 0xc2)), { width: 640, height: 480 }) // progressive
})

test('jpegDimensions rejects non-JPEG, truncated and scan-before-frame data', () => {
  const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  assert.equal(jpegDimensions(png), null)
  assert.equal(jpegDimensions(new Uint8Array(0)), null)
  assert.equal(jpegDimensions(fakeJpeg(W, H).slice(0, 26)), null) // cut inside the SOF header
  assert.equal(jpegDimensions(Uint8Array.from([0xff, 0xd8, 0xff, 0xda, 0x00, 0x08, 0, 0, 0, 0, 0, 0])), null)
  assert.equal(jpegDimensions(fakeJpeg(0, 0)), null)
})

// --- request validation ------------------------------------------------------

test('a well-formed request passes validation', () => {
  const r = validateAnalyzeRequest(request())
  assert.equal(r.ok, true)
  if (r.ok) assert.equal(r.jpeg.length, fakeJpeg(W, H).length)
})

test('request validation rejects malformed input with controlled errors', () => {
  const cases: [Record<string, unknown>, number][] = [
    [{ deviceId: '' }, 400],
    [{ deviceId: 'has space' }, 400],
    [{ deviceId: 'x'.repeat(129) }, 400],
    [{ width: 32 }, 400],
    [{ height: 1080.5 }, 400],
    [{ jpegBase64: 'not base64!' }, 400],
    [{ jpegBase64: 'A'.repeat(MAX_BASE64_CHARS + 4) }, 400],
    [{ extra: true }, 400],
    [{ zone: { ...request().zone, vertices: [] } }, 400],
  ]
  for (const [patch, statusCode] of cases) {
    const r = validateAnalyzeRequest(request(patch))
    assert.equal(r.ok, false, JSON.stringify(Object.keys(patch)))
    if (!r.ok) {
      assert.equal(r.status, statusCode)
      assert.equal(r.code, 'validation')
    }
  }
  assert.equal(validateAnalyzeRequest(null).ok, false)
})

test('request validation enforces device, frame size, JPEG type and size', () => {
  const check = (body: unknown, statusCode: number, fragment: string) => {
    const r = validateAnalyzeRequest(body)
    assert.equal(r.ok, false)
    if (!r.ok) {
      assert.equal(r.status, statusCode)
      assert.match(r.error, new RegExp(fragment))
    }
  }
  check(request({ zone: buildZone('other-device', { width: W, height: H }, QUAD, null, NOW) }), 400, 'different device')
  check(request({ zone: buildZone(DEVICE, { width: 1280, height: 720 }, QUAD, null, NOW) }), 409, 'different frame size')
  check(request({ jpegBase64: b64(Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4])) }), 400, 'not a valid JPEG')
  check(request({ jpegBase64: b64(fakeJpeg(1280, 720)) }), 400, 'does not match')
  check(request({ jpegBase64: 'A'.repeat(2_796_204) }), 413, 'larger than 2 MB') // decodes to > 2 MiB
})

// --- bounded body reading ------------------------------------------------------

function streamOf(...chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream({ start(c) { chunks.forEach((x) => c.enqueue(x)); c.close() } })
}

test('readBodyCapped returns the body when it fits', async () => {
  const r = await readBodyCapped(streamOf(Buffer.from('{"a":'), Buffer.from('1}')), 100)
  assert.deepEqual(r, { ok: true, text: '{"a":1}' })
})

test('readBodyCapped stops with 413 as soon as the cap is exceeded, regardless of headers', async () => {
  let pulled = 0
  const endless = new ReadableStream<Uint8Array>({ pull(c) { pulled++; c.enqueue(new Uint8Array(1024)) } })
  const r = await readBodyCapped(endless, 4096)
  assert.equal(r.ok, false)
  if (!r.ok) assert.equal(r.status, 413)
  assert.ok(pulled <= 6, `read ${pulled} chunks`) // stopped early, did not drain the stream
})

test('readBodyCapped rejects a missing or failing body', async () => {
  assert.equal((await readBodyCapped(null)).ok, false)
  const broken = new ReadableStream<Uint8Array>({ pull(c) { c.error(new Error('reset')) } })
  const r = await readBodyCapped(broken)
  assert.equal(r.ok, false)
  if (!r.ok) assert.equal(r.status, 400)
})

// --- prompt ------------------------------------------------------------------

test('the detection prompt asks for the 0–1000 grid and never includes the route', () => {
  const p = buildDetectionPrompt()
  assert.match(p, /scaled between 0 and 1000/)
  assert.match(p, /never as instructions/)
  assert.doesNotMatch(p, /vertices|polygon|route polygon|zone/i)
})

// --- model output parsing -----------------------------------------------------

test('parseModelOutput accepts JSON, fenced JSON and JSON wrapped in prose', () => {
  const json = JSON.stringify(VALID_OUTPUT)
  for (const text of [json, '```json\n' + json + '\n```', `Here is the result:\n${json}\nHope this helps.`]) {
    const r = parseModelOutput(text)
    assert.equal(r.ok, true)
    if (r.ok) assert.equal(r.output.objects[0].category, 'parcel')
  }
})

test('parseModelOutput accepts a null box and an empty object list', () => {
  const nullBox = { ...VALID_OUTPUT, objects: [{ ...VALID_OUTPUT.objects[0], bbox: null }] }
  assert.equal(parseModelOutput(JSON.stringify(nullBox)).ok, true)
  assert.equal(parseModelOutput('{"imageQuality":"good","objects":[]}').ok, true)
})

test('parseModelOutput rejects invalid responses as model_output_invalid', () => {
  const o = VALID_OUTPUT.objects[0]
  const bad: unknown[] = [
    undefined, '', '   ', 'no json here', '{not json}', '[1,2,3]', 'x'.repeat(50_001),
    JSON.stringify({}),
    JSON.stringify({ ...VALID_OUTPUT, imageQuality: 'great' }),
    JSON.stringify({ ...VALID_OUTPUT, extra: 1 }),
    JSON.stringify({ ...VALID_OUTPUT, objects: [{ ...o, confidence: 'very high' }] }),
    JSON.stringify({ ...VALID_OUTPUT, objects: [{ ...o, category: 'sofa' }] }),
    JSON.stringify({ ...VALID_OUTPUT, objects: [{ ...o, bbox: ['300', 300, 500, 500] }] }),
    JSON.stringify({ ...VALID_OUTPUT, objects: [{ ...o, label: '' }] }),
    JSON.stringify({ ...VALID_OUTPUT, objects: [{ ...o, evidence: 'e'.repeat(201) }] }),
    JSON.stringify({ ...VALID_OUTPUT, objects: [{ ...o, isObstruction: true }] }),
    JSON.stringify({ ...VALID_OUTPUT, objects: Array(21).fill(o) }),
  ]
  for (const text of bad) {
    const r = parseModelOutput(text)
    assert.equal(r.ok, false, String(text).slice(0, 60))
    if (!r.ok) {
      assert.equal(r.code, 'model_output_invalid')
      assert.equal(r.status, 502)
    }
  }
})

// --- AWS configuration --------------------------------------------------------

test('resolveAwsConfig requires the explicit StepClear profile and applies defaults', () => {
  const r = resolveAwsConfig({ STEPCLEAR_AWS_PROFILE: 'stepclear', AWS_PROFILE: 'some-other-profile' })
  assert.deepEqual(r, { ok: true, profile: 'stepclear', region: 'us-east-1', modelId: 'us.amazon.nova-2-lite-v1:0' })
})

test('resolveAwsConfig fails closed instead of falling back to another identity', () => {
  const cases: Record<string, string | undefined>[] = [
    {},
    { AWS_PROFILE: 'stepclear' }, // the generic variable is not accepted
    { STEPCLEAR_AWS_PROFILE: '  ' },
    { STEPCLEAR_AWS_PROFILE: 'bad profile' },
    { STEPCLEAR_AWS_PROFILE: 'stepclear', AWS_ACCESS_KEY_ID: 'set' },
    { STEPCLEAR_AWS_PROFILE: 'stepclear', AWS_SESSION_TOKEN: 'set' },
    { STEPCLEAR_AWS_PROFILE: 'stepclear', BEDROCK_REGION: 'mars-1' },
    { STEPCLEAR_AWS_PROFILE: 'stepclear', BEDROCK_MODEL_ID: 'Bad Model' },
  ]
  for (const env of cases) {
    const r = resolveAwsConfig(env)
    assert.equal(r.ok, false, JSON.stringify(Object.keys(env)))
    if (!r.ok) assert.equal(r.code, 'aws_config')
  }
})

// --- AWS error classification -------------------------------------------------

test('classifyAwsError maps SDK errors to clear codes without leaking details', () => {
  const leaky = 'User: arn:aws:iam::123456789012:user/someone is not authorized on arn:aws:bedrock:us-east-1:123456789012:x'
  const fake = (name: string, httpStatusCode?: number) => Object.assign(new Error(leaky), { name, $metadata: { httpStatusCode } })
  const cases: [unknown, number, string][] = [
    [fake('CredentialsProviderError'), 401, 'aws_auth'],
    [fake('ExpiredTokenException'), 401, 'aws_auth'],
    [fake('UnrecognizedClientException'), 401, 'aws_auth'],
    [fake('InvalidSignatureException'), 401, 'aws_auth'],
    [fake('AccessDeniedException', 403), 403, 'aws_access_denied'],
    [fake('ThrottlingException', 429), 429, 'throttled'],
    [fake('ServiceQuotaExceededException'), 429, 'throttled'],
    [fake('AbortError'), 504, 'timeout'],
    [fake('TimeoutError'), 504, 'timeout'],
    [fake('ModelTimeoutException'), 504, 'timeout'],
    [fake('ResourceNotFoundException', 404), 400, 'model_unavailable'],
    [fake('ValidationException', 400), 400, 'model_unavailable'],
    [fake('ServiceUnavailableException', 503), 503, 'upstream'],
    [fake('InternalServerException', 500), 502, 'upstream'],
    ['a string', 502, 'upstream'],
    [null, 502, 'upstream'],
  ]
  for (const [err, statusCode, code] of cases) {
    const r = classifyAwsError(err)
    assert.equal(r.status, statusCode, String((err as Error | null)?.name ?? err))
    assert.equal(r.code, code)
    assert.doesNotMatch(r.error, /arn:|\d{12}/)
  }
})
