import { NextRequest, NextResponse } from 'next/server'
import { BedrockRuntimeClient, ConverseCommand } from '@aws-sdk/client-bedrock-runtime'
import { fromIni } from '@aws-sdk/credential-providers'
import {
  buildDetectionPrompt,
  classifyAwsError,
  MAX_BODY_BYTES,
  parseModelOutput,
  readBodyCapped,
  resolveAwsConfig,
  validateAnalyzeRequest,
  type AnalysisResponse,
  type Failure,
} from '@/lib/analysis'
import { assessRoute, DISCLAIMER } from '@/lib/obstruction'

// Node runtime: the AWS credential providers read ~/.aws files.
export const runtime = 'nodejs'

const DEADLINE_MS = 30_000
const COOLDOWN_MS = 10_000

// ponytail: process-wide single-flight + cooldown caps spend for one local user; not shared across
// instances. Per-user limits need authentication, which this local-only app does not have yet.
let inFlight = false
let lastStartedAt = 0

// One client per profile/Region; credentials are resolved (and cached) by the SDK on first use.
let cached: { key: string; client: BedrockRuntimeClient } | null = null
function clientFor(profile: string, region: string) {
  const key = `${profile}|${region}`
  if (cached?.key !== key) {
    cached = {
      key,
      client: new BedrockRuntimeClient({
        region,
        // Explicit profile only: fromIni never reads env keys and throws instead of falling back.
        credentials: fromIni({ profile }),
        maxAttempts: 2,
        requestHandler: { connectionTimeout: 5_000, requestTimeout: 25_000 },
      }),
    }
  }
  return cached.client
}

function reply(f: Pick<Failure, 'status' | 'code' | 'error'>, extra: Record<string, string> = {}) {
  return NextResponse.json({ error: f.error, code: f.code }, { status: f.status, headers: extra })
}

export async function POST(request: NextRequest) {
  // Requiring a JSON content type forces a CORS preflight, so other websites cannot trigger this route.
  if (request.headers.get('content-type')?.split(';')[0].trim() !== 'application/json') {
    return reply({ status: 415, code: 'validation', error: 'Content-Type must be application/json' })
  }
  if (Number(request.headers.get('content-length') ?? 0) > MAX_BODY_BYTES) {
    return reply({ status: 413, code: 'validation', error: 'The request is too large.' })
  }

  const config = resolveAwsConfig(process.env)
  if (!config.ok) {
    console.error(`event=bedrock_analyze status=${config.status} code=${config.code}`)
    return reply(config)
  }

  if (inFlight) return reply({ status: 409, code: 'throttled', error: 'An analysis is already running.' })
  const wait = lastStartedAt + COOLDOWN_MS - Date.now()
  if (wait > 0) {
    return reply(
      { status: 429, code: 'throttled', error: `Please wait ${Math.ceil(wait / 1000)} s before analysing again.` },
      { 'Retry-After': String(Math.ceil(wait / 1000)) }
    )
  }

  inFlight = true
  const started = Date.now()
  try {
    const body = await readBodyCapped(request.body)
    if (!body.ok) return reply(body)
    let json: unknown
    try {
      json = JSON.parse(body.text)
    } catch {
      return reply({ status: 400, code: 'validation', error: 'The request body is not valid JSON.' })
    }
    const req = validateAnalyzeRequest(json)
    if (!req.ok) {
      console.warn(`event=bedrock_analyze status=${req.status} code=${req.code}`)
      return reply(req)
    }

    // Only validated requests count towards the cooldown.
    lastStartedAt = started
    let text: string | undefined
    let stopReason: string | undefined
    // Abort on the overall deadline or when the browser cancels.
    const abort = new AbortController()
    const timer = setTimeout(() => abort.abort(), DEADLINE_MS)
    const onClientAbort = () => abort.abort()
    request.signal.addEventListener('abort', onClientAbort)
    try {
      const out = await clientFor(config.profile, config.region).send(
        new ConverseCommand({
          modelId: config.modelId,
          // The route polygon is never sent: the model only localises objects in the image.
          messages: [{ role: 'user', content: [{ image: { format: 'jpeg', source: { bytes: req.jpeg } } }, { text: buildDetectionPrompt() }] }],
          inferenceConfig: { temperature: 0, maxTokens: 1200 },
        }),
        { abortSignal: abort.signal }
      )
      stopReason = out.stopReason
      text = out.output?.message?.content?.map((c) => c.text ?? '').join('')
    } catch (err) {
      const f = classifyAwsError(err)
      const name = err instanceof Error ? err.name : 'unknown'
      console.error(`event=bedrock_analyze status=${f.status} code=${f.code} error_name=${name} latency_ms=${Date.now() - started}`)
      return reply(f)
    } finally {
      clearTimeout(timer)
      request.signal.removeEventListener('abort', onClientAbort)
    }

    if (stopReason !== 'end_turn' && stopReason !== 'stop_sequence') {
      console.warn(`event=bedrock_analyze status=502 code=model_output_invalid stop_reason=${stopReason}`)
      return reply({ status: 502, code: 'model_output_invalid', error: `The model stopped early (${stopReason ?? 'unknown'}). Try again.` })
    }
    const parsed = parseModelOutput(text)
    if (!parsed.ok) {
      console.warn(`event=bedrock_analyze status=502 code=model_output_invalid latency_ms=${Date.now() - started}`)
      return reply(parsed)
    }

    const assessment = assessRoute(parsed.output, req.zone.vertices, req.width, req.height)
    const result: AnalysisResponse = {
      ...assessment,
      imageQuality: parsed.output.imageQuality,
      model: config.modelId,
      region: config.region,
      analysedAt: new Date().toISOString(),
      latencyMs: Date.now() - started,
      disclaimer: DISCLAIMER,
    }
    console.info(
      `event=bedrock_analyze status=200 result=${result.status} objects=${result.objects.length} ` +
        `image_quality=${result.imageQuality} latency_ms=${result.latencyMs}`
    )
    return NextResponse.json(result)
  } finally {
    inFlight = false
  }
}
